/**
 * 部署服务：`/api/deploy/*` 的状态机与业务逻辑（路由层见 `deployRoutes.ts`）。
 *
 * 负责（契约 §4.1）：
 *   - 共享任务的列表/详情/保存/删除/模板（走 `core/deployStore`）；
 *   - 单飞（同一进程只跑一批；被引用的任务也标运行中）、进度、停止（跑完当前这台）；
 *   - 开跑前校验（plan + 档案 + 目标机 + 引用）与高危确认（needConfirm）；
 *   - 异步串行执行 ids（走 `engine/deployEngine` + `engine/deployTransport`）；
 *   - 报告落盘（`engine/deployReportStore`：md + sidecar + last.json）与最近报告读取（desktop html）；
 *   - 重跑（按最近报告 taskUri 读任务文件，`onlyHosts:[host]`）。
 *
 * 为了能在单测里不连真机就跑完整状态机，`DeployService` 可注入：
 *   - `runPrepared`：替换真实执行（默认 = 真实传输 + 引擎）；
 *   - `reportsDir`：报告目录（默认共享 `deploy-reports`）；
 *   - `dangerRules`：高危规则（默认读共享 dangerRules.jsonc + 内置）。
 */

import * as fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEPLOY_TASK_HEADER,
  DEPLOY_TASK_TEMPLATE,
  checkTaskJsonSyntax,
  deleteTaskFile,
  listTaskFiles,
  parseTaskText,
  readTaskById,
  readTaskFile,
  taskPathForId,
  uniqueTaskId,
  validateTaskId,
  writeTaskText,
  type SharedTaskData
} from '../core/deployStore'
import type { DangerRule } from '../core/danger'
import { getHabits, resolvePrivilege } from '../core/habits'
import type { HostKeyPolicy } from '../engine/knownHosts'
import type { EngineProfile } from '../engine/profiles'
import {
  collectDangerous,
  executeDeployRun,
  findEngineProfile,
  loadDangerRules,
  prepareDeployTask,
  type DangerEntry,
  type DeployRunDeps,
  type DeployProgressInfo,
  type PreparedDeployTask
} from '../engine/deployEngine'
import { createDeployTransport, type DeployTransport } from '../engine/deployTransport'
import {
  readLastReportPointer,
  readLatestReport,
  writeDeployReportFiles,
  type LatestReport,
  type WrittenReport
} from '../engine/deployReportStore'
import type { DeployRun } from '../core/deployReport'

// ───────────────────────── 上下文 / 响应类型 ─────────────────────────

/**
 * 部署服务需要的路由上下文（`ExtraRouteCtx` 结构上满足它）。
 * `hostKey` / `knownHostsFile` 是可选扩展：ui 的 `--host-key` / `--known-hosts` 透传；
 * 没传时由 transport 退回 env / 默认。
 */
export interface DeployCtxLike {
  profiles: EngineProfile[]
  secrets: (profileName: string) => Promise<string>
  proxy?: string
  log: (msg: string) => void
  sharedDir?: string
  hostKey?: HostKeyPolicy
  knownHostsFile?: string
}

export interface DeployResponse {
  status: number
  body: Record<string, unknown>
}

export type DeployUnit = '台' | '项'

export interface RunningDeployInfo {
  ids: string[]
  taskId: string
  taskName: string
  /** 1-based */
  stageNo: number
  stageCount: number
  stageName: string
  currentHost: string
  done: number
  total: number
  ok: number
  failed: number
  skipped: number
  startedAt: number
  /** 已收到停止请求（跑完当前这台后停） */
  stopping: boolean
}

export interface FinishedDeployInfo {
  /** 毫秒时间戳 */
  at: number
  ids: string[]
  okCount: number
  total: number
  unit: DeployUnit
  taskName: string
  stopped: boolean
  error?: string
}

export interface TaskStageSummary {
  no: number
  name: string
  profileId: string
  fromTask?: string
  hosts: string[]
}

export interface TaskSummary {
  id: string
  name: string
  path: string
  staged: boolean
  stages: TaskStageSummary[]
  profileIds: string[]
  /** 去重后的目标机（直连档案=档案自己的 host） */
  targets: string[]
  targetCount: number
  errors: string[]
  warnings: string[]
  running: boolean
}

export interface PlanForApi {
  staged: boolean
  stages: unknown[]
  errors: string[]
  warnings: string[]
  referenced: Array<{ id: string; name: string }>
}

// ───────────────────────── 可注入的执行器 ─────────────────────────

export interface RunProgressEvent extends DeployProgressInfo {
  taskIndex: number
  taskId: string
  taskName: string
  base: { done: number; ok: number; failed: number; skipped: number }
  totalAll: number
}

export interface RunPreparedArgs {
  prepared: PreparedDeployTask[]
  metas: Array<{ id: string; name: string; path: string }>
  ctx: DeployCtxLike
  onlyHosts?: string[]
  isAborted: () => boolean
  onProgress: (ev: RunProgressEvent) => void
  log: (msg: string) => void
}

export type RunPreparedFn = (args: RunPreparedArgs) => Promise<{ runs: DeployRun[]; stopped: boolean; error?: string }>

export interface DeployServiceOptions {
  /** 报告目录（缺省 sharedDeployReportsDir()） */
  reportsDir?: string | (() => string)
  /** 测试注入：替换「真实传输 + 引擎」执行 */
  runPrepared?: RunPreparedFn
  /** 测试注入：高危规则（缺省 loadDangerRules()） */
  dangerRules?: () => DangerRule[]
  /** 真实执行时的交互式命令等待（测试可调小；默认 1500ms，与扩展一致） */
  unsafeWaitMs?: number
  /** 测试注入：真实执行时的传输（默认 createDeployTransport） */
  transport?: (ctx: DeployCtxLike) => DeployTransport
}

interface RunningState {
  info: RunningDeployInfo
  aborted: boolean
  /** 运行中（含被引用）的任务 id：列表标 running、删任务 409 */
  taskIds: Set<string>
  startedAt: number
}

// ───────────────────────── 小工具 ─────────────────────────

function uniq<T>(list: readonly T[]): T[] {
  return [...new Set(list)]
}

const okBody = (extra: Record<string, unknown> = {}): DeployResponse => ({ status: 200, body: { ok: true, ...extra } })
const errBody = (status: number, error: string, extra: Record<string, unknown> = {}): DeployResponse => ({
  status,
  body: { ok: false, error, ...extra }
})
const errorsBody = (status: number, errors: string[], extra: Record<string, unknown> = {}): DeployResponse => ({
  status,
  body: { ok: false, errors, error: errors.join('\n'), ...extra }
})

/** `file:///` URI ←→ 本地路径（重跑用；只接受 file: 协议） */
export function taskUriOf(taskPath: string): string {
  return pathToFileURL(taskPath).href
}
export function taskPathOfUri(uri: string): string {
  if (!/^file:/i.test(uri)) throw new Error(`不是 file:// 任务地址：${uri}`)
  return fileURLToPath(uri)
}

// ───────────────────────── 默认执行器（真实传输 + 引擎） ─────────────────────────

/**
 * 真实执行：逐个任务跑 `executeDeployRun`（`createDeployTransport` 提供 SSH/SFTP/rz/菜单导航）。
 * 停止：`isAborted()` 置位后当前任务跑完当前这台就停；**剩余 ids 不再执行**（finished.stopped=true）。
 * 一个任务的 run 结果（哪怕全是 skipped）都会进 runs → 报告照实记录。
 */
export async function runPreparedTasks(
  args: RunPreparedArgs,
  deps: {
    transport?: DeployTransport
    unsafeWaitMs?: number
  } = {}
): Promise<{ runs: DeployRun[]; stopped: boolean; error?: string }> {
  const { prepared, metas, ctx, isAborted, onProgress, log } = args
  const transport =
    deps.transport ??
    createDeployTransport({
      secrets: ctx.secrets,
      profiles: ctx.profiles,
      proxy: ctx.proxy,
      log: (m) => log(m),
      hostKey: ctx.hostKey,
      knownHostsFile: ctx.knownHostsFile
    })
  const runs: DeployRun[] = []
  let stopped = false
  let error: string | undefined
  let base = { done: 0, ok: 0, failed: 0, skipped: 0 }
  const totalAll = prepared.reduce((a, p) => a + p.resolved.reduce((x, r) => x + r.targets.length, 0), 0)
  try {
    for (let ti = 0; ti < prepared.length; ti++) {
      const one = prepared[ti]
      const meta = metas[ti]
      const runDeps: DeployRunDeps = {
        openSession: (stage, profile, host, info) => transport.openSession(stage, profile, host, info),
        ensureProfile: (profile) => transport.ensureProfile(profile),
        closeSession: (h) => transport.closeSession(h),
        allowPlainSudo: (profile) => resolvePrivilege(getHabits(), profile.name) === 'sudo',
        isAborted,
        onProgress: (p) => {
          onProgress({
            ...p,
            taskIndex: ti,
            taskId: meta.id,
            taskName: meta.name,
            base: { ...base },
            totalAll
          })
        },
        log: (m) => log(`[deploy] ${m}`),
        unsafeWaitMs: deps.unsafeWaitMs ?? 1500
      }
      const outcome = await executeDeployRun(one, runDeps)
      runs.push(outcome.run)
      base = {
        done: base.done + outcome.ok + outcome.failed,
        ok: base.ok + outcome.ok,
        failed: base.failed + outcome.failed,
        skipped: base.skipped + outcome.skipped
      }
      if (outcome.stopped) {
        stopped = true
        log(`已停止：剩余任务（${metas.slice(ti + 1).map((m) => m.name).join('、') || '无'}）不再执行`)
        break
      }
    }
  } catch (e) {
    error = (e as Error)?.message ?? String(e)
    log(`部署执行异常：${error}`)
  } finally {
    try {
      transport.closeAll()
    } catch {
      /* ignore */
    }
  }
  return { runs, stopped, error }
}

// ───────────────────────── DeployService ─────────────────────────

export class DeployService {
  private running: RunningState | null = null
  private finished: FinishedDeployInfo | null = null
  private readonly opts: DeployServiceOptions

  constructor(opts: DeployServiceOptions = {}) {
    this.opts = opts
  }

  private reportsDir(): string {
    const d = this.opts.reportsDir
    return typeof d === 'function' ? d() : d ?? ''
  }

  private dangerRules(): DangerRule[] {
    return this.opts.dangerRules ? this.opts.dangerRules() : loadDangerRules()
  }

  /**
   * 高危检查只覆盖**这次真要跑的阶段**（重跑某台主机时，其它阶段的命令不会被跑，
   * 不该拿它们来拦确认框）。`prepared.resolved` 是 onlyHosts 过滤后的阶段。
   */
  private dangerEntries(prepared: PreparedDeployTask): DangerEntry[] {
    const plan = { ...prepared.plan, stages: prepared.resolved.map((r) => r.stage) }
    return collectDangerous(plan, this.dangerRules())
  }

  private runPreparedFn(): RunPreparedFn {
    if (this.opts.runPrepared) return this.opts.runPrepared
    return (args) => runPreparedTasks(args, { transport: this.opts.transport?.(args.ctx), unsafeWaitMs: this.opts.unsafeWaitMs })
  }

  // ── 运行状态 ──

  /** 当前运行中的进度（给 GET /tasks 的 running 用；内部形状） */
  private publicRunning(): RunningDeployInfo | null {
    return this.running ? { ...this.running.info, ids: [...this.running.info.ids] } : null
  }

  getRunning(): RunningDeployInfo | null {
    return this.publicRunning()
  }

  getFinished(): FinishedDeployInfo | null {
    return this.finished ? { ...this.finished } : null
  }

  private applyProgress(ev: RunProgressEvent): void {
    if (!this.running) return
    const r = this.running.info
    r.taskId = ev.taskId
    r.taskName = ev.taskName
    r.stageNo = ev.stageNo
    r.stageCount = ev.stageCount
    r.stageName = ev.stageName
    r.currentHost = ev.currentHost
    r.total = ev.totalAll
    r.done = ev.base.done + ev.done
    r.ok = ev.base.ok + ev.ok
    r.failed = ev.base.failed + ev.failed
    r.skipped = ev.base.skipped + ev.skipped
  }

  // ── 任务 CRUD ──

  getTasks(ctx: DeployCtxLike): DeployResponse {
    const all = listTaskFiles()
    const runningIds = this.running?.taskIds ?? new Set<string>()
    const tasks: TaskSummary[] = []
    for (const task of all) {
      const prepared = prepareDeployTask(task, all, ctx.profiles)
      const plan = prepared.plan
      const profileIds = uniq(plan.stages.map((s) => s.profileId).filter(Boolean))
      const targets = uniq(
        plan.stages.flatMap((s) => {
          const p = findEngineProfile(ctx.profiles, s.profileId)
          if (!p) return s.hosts
          return p.mode === 'direct' ? [p.host] : s.hosts
        })
      )
      tasks.push({
        id: task.id,
        name: task.name,
        path: task.path,
        staged: plan.staged,
        stages: plan.stages.map((s) => ({
          no: s.no,
          name: s.name,
          profileId: s.profileId,
          ...(s.sourceTaskName ? { fromTask: s.sourceTaskName } : {}),
          hosts: s.hosts
        })),
        profileIds,
        targets,
        targetCount: targets.length,
        errors: prepared.errors,
        warnings: prepared.warnings,
        running: runningIds.has(task.id)
      })
    }
    let lastReport: { name: string; okCount: number; total: number; unit: DeployUnit; at: number; mdPath: string } | null = null
    // ⚠️ reportsDir() 默认返回 ''（空串），必须转成 undefined 才回落到共享 deploy-reports/；
    // 直接传 '' 会变成相对路径 './last.json'，导致列表的 lastReport 恒为 null（T5 联调发现）。
    const ptr = readLastReportPointer(this.reportsDir() || undefined)
    if (ptr) {
      lastReport = { name: ptr.name, okCount: ptr.okCount, total: ptr.total, unit: ptr.unit, at: ptr.at, mdPath: ptr.md }
    }
    return okBody({ tasks, running: this.publicRunning(), lastReport })
  }

  getTask(id: string, ctx: DeployCtxLike): DeployResponse {
    const taskId = (id ?? '').trim()
    if (!validateTaskId(taskId)) return errBody(404, `找不到任务「${taskId}」（任务 id 不合法或不存在）`)
    const task = readTaskById(taskId)
    if (!task) return errBody(404, `找不到任务「${taskId}」`)
    let text: string
    try {
      text = fs.readFileSync(task.path, 'utf8')
    } catch (e) {
      return errBody(404, `读取任务文件失败（${task.path}）：${(e as Error).message}`)
    }
    const all = listTaskFiles()
    const prepared = prepareDeployTask(task, all, ctx.profiles)
    const plan: PlanForApi = {
      staged: prepared.plan.staged,
      stages: prepared.plan.stages,
      errors: prepared.errors,
      warnings: prepared.warnings,
      referenced: prepared.plan.referenced
    }
    return okBody({
      id: task.id,
      path: task.path,
      text,
      plan,
      errors: prepared.errors,
      warnings: prepared.warnings
    })
  }

  /** 新建/覆盖保存任务。JSONC 语法错 → 400 不写；语义错照写（errors 返回给 UI 展示） */
  saveTask(body: unknown, ctx: DeployCtxLike): DeployResponse {
    const b = (body && typeof body === 'object' ? body : {}) as { id?: unknown; text?: unknown }
    const text = typeof b.text === 'string' ? b.text : ''
    if (typeof b.text !== 'string') return errBody(400, '保存任务需要 text 字段（任务文件全文）')
    if (!text.trim()) return errBody(400, '任务文件内容是空的')
    const rawId = typeof b.id === 'string' ? b.id.trim() : ''
    if (rawId && !validateTaskId(rawId)) {
      return errBody(
        400,
        `任务 id 不合法：${JSON.stringify(rawId)}（只允许字母、数字、下划线、横线、中文；不能含路径分隔符/点/空白；最长 80 字符）`
      )
    }
    // 1) JSONC 语法错 → 400，绝不写文件
    const syntax = checkTaskJsonSyntax(text)
    if (syntax) return errBody(400, `${syntax}（任务未保存）`)
    // 2) 语法对：定 id（缺省由 text 的 name 生成 / task-<ts>）
    let id = rawId
    if (!id) {
      const parsed = parseTaskText(text, '__tmp_id__', '')
      const name = parsed && parsed.name && parsed.name !== '__tmp_id__' ? parsed.name : ''
      id = uniqueTaskId(name)
    }
    const taskPath = taskPathForId(id)
    try {
      writeTaskText(taskPath, text)
    } catch (e) {
      return errBody(500, `写任务文件失败（${taskPath}）：${(e as Error).message}`)
    }
    const task = readTaskById(id)
    const all = listTaskFiles()
    const prepared: PreparedDeployTask = task
      ? prepareDeployTask(task, all, ctx.profiles)
      : {
          task: { id, name: id, profileId: '', hosts: [], uploads: [], preCommand: [], script: [], userChoice: '1' },
          plan: { taskId: id, taskName: id, staged: false, stages: [], errors: [], warnings: [], referenced: [] },
          resolved: [],
          errors: [],
          warnings: []
        }
    const plan: PlanForApi = {
      staged: prepared.plan.staged,
      stages: prepared.plan.stages,
      errors: prepared.errors,
      warnings: prepared.warnings,
      referenced: prepared.plan.referenced
    }
    return okBody({ id, path: taskPath, plan, errors: prepared.errors, warnings: prepared.warnings })
  }

  deleteTask(id: string, ctx: DeployCtxLike): DeployResponse {
    const taskId = (id ?? '').trim()
    if (!validateTaskId(taskId)) return errBody(404, `找不到任务「${taskId}」`)
    if (this.running?.taskIds.has(taskId)) {
      return errBody(409, `任务「${taskId}」正在运行中，不能删除（等它结束或先停止）`)
    }
    const task = readTaskById(taskId)
    if (!task) return errBody(404, `找不到任务「${taskId}」`)
    deleteTaskFile(task.path)
    ctx.log(`已删除部署任务「${task.name}」（${task.id}）`)
    return okBody({ id: taskId })
  }

  getTemplate(profile: string): DeployResponse {
    const p = (profile ?? '').trim()
    const data = { ...DEPLOY_TASK_TEMPLATE, profile: p }
    const text = `${DEPLOY_TASK_HEADER}\n${JSON.stringify(data, null, 2)}\n`
    return okBody({ text })
  }

  // ── 运行 / 停止 / 状态 ──

  status(): DeployResponse {
    return okBody({
      running: this.publicRunning(),
      ...(this.finished ? { finished: { ...this.finished } } : {})
    })
  }

  stop(ctx: DeployCtxLike): DeployResponse {
    if (!this.running) return errBody(409, '当前没有正在运行的部署任务')
    this.running.aborted = true
    this.running.info.stopping = true
    const info = { ...this.running.info, ids: [...this.running.info.ids] }
    ctx.log(`收到停止请求：部署「${info.taskName}」（跑完当前这台后停止）`)
    return okBody({ stopping: true, running: info })
  }

  /**
   * 开跑一批任务（`POST /api/deploy/run`）。
   * 校验失败 400（`{ok:false, errors}`）；运行中 409；高危未确认 200 `needConfirm`；成功 200 `{ok:true,started:true,ids}`。
   * 异步执行：`executeRun` 在后台跑，状态经 `/api/deploy/status` 查。
   */
  startRun(body: unknown, ctx: DeployCtxLike): DeployResponse {
    const b = (body && typeof body === 'object' ? body : {}) as { ids?: unknown; confirm?: unknown }
    const requested = Array.isArray(b.ids)
      ? b.ids.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean)
      : []
    if (requested.length === 0) return errorsBody(400, ['没有指定要运行的部署任务（ids 为空或格式不对）'])
    if (this.running) {
      return errBody(409, `已有部署任务在运行中（${this.running.info.taskName} · ${this.running.info.done}/${this.running.info.total}），请等它结束或先停止`)
    }
    const all = listTaskFiles()
    const multi = requested.length > 1
    const preparedList: PreparedDeployTask[] = []
    const metas: Array<{ id: string; name: string; path: string }> = []
    const errors: string[] = []
    for (const id of uniq(requested)) {
      const task = readTaskById(id)
      if (!task) {
        errors.push(multi ? `任务「${id}」：找不到这个任务` : `找不到任务「${id}」`)
        continue
      }
      const prepared = prepareDeployTask(task, all, ctx.profiles)
      for (const e of prepared.errors) errors.push(multi ? `任务「${task.name || id}」：${e}` : e)
      preparedList.push(prepared)
      metas.push({ id, name: task.name || id, path: task.path })
    }
    if (errors.length > 0) return errorsBody(400, uniq(errors))
    // 高危确认（覆盖所有阶段；引用任务展开后的阶段也算）
    const dangerous = preparedList.flatMap((p) => this.dangerEntries(p))
    if (dangerous.length > 0 && b.confirm !== true) {
      // 注意：200 但 ok:false（桌面端按 res.needConfirm 判断，不靠状态码）
      return { status: 200, body: { ok: false, needConfirm: true, dangerous } }
    }
    const ids = metas.map((m) => m.id)
    // 单任务报告带 taskUri（供「重跑这台」读任务文件）；批量不写
    const taskUri = metas.length === 1 ? taskUriOf(metas[0].path) : undefined
    return this.launch({ ctx, preparedList, metas, ids, onlyHosts: undefined, taskUri })
  }

  /**
   * 重跑上次报告里的某台主机（`POST /api/deploy/rerun`）：读报告 `taskUri` 对应任务文件，
   * `onlyHosts:[host]` 只跑该主机所在的所有阶段；报告/任务文件不可用给 404/400。
   */
  startRerun(body: unknown, ctx: DeployCtxLike): DeployResponse {
    const b = (body && typeof body === 'object' ? body : {}) as { host?: unknown; confirm?: unknown }
    const host = typeof b.host === 'string' ? b.host.trim() : ''
    if (!host) return errBody(400, '缺少要重跑的主机（host）')
    if (this.running) {
      return errBody(409, `已有部署任务在运行中（${this.running.info.taskName} · ${this.running.info.done}/${this.running.info.total}），请等它结束或先停止`)
    }
    let latest: LatestReport | undefined
    try {
      latest = readLatestReport(this.reportsDir() || undefined)
    } catch (e) {
      return errBody(404, `读取最近一次部署报告失败：${(e as Error).message}`)
    }
    if (!latest) return errBody(404, '还没有部署报告，没有可重跑的主机')
    const taskUri = latest.taskUri
    if (!taskUri) {
      return errBody(404, '最近一次部署报告不是部署任务产生的（没有任务文件），无法单独重跑。')
    }
    let taskPath: string
    try {
      taskPath = taskPathOfUri(taskUri)
    } catch (e) {
      return errBody(400, `报告里的任务地址不可用（${taskUri}）：${(e as Error).message}`)
    }
    const all = listTaskFiles()
    const task = readTaskFile(taskPath) ?? all.find((t) => t.path === taskPath)
    if (!task) return errBody(404, `重跑失败：任务文件已不存在或解析失败（${taskPath}）。请运行「部署任务」重新生成一份报告。`)
    const allForPlan = [...all.filter((t) => t.path !== task.path), task]
    // 不强制要求 host 在「最近一次报告」里：上一次重跑会把最近报告覆盖成只有那一台，
    // 但任务文件里的其它主机仍可按「重跑这台」重跑（host 是否存在于任务由 onlyHosts 校验兜底）。
    const prepared = prepareDeployTask(task, allForPlan, ctx.profiles, { onlyHosts: [host] })
    if (prepared.errors.length > 0) return errorsBody(400, prepared.errors)
    const dangerous = this.dangerEntries(prepared)
    if (dangerous.length > 0 && b.confirm !== true) {
      return { status: 200, body: { ok: false, needConfirm: true, dangerous } }
    }
    const meta = { id: task.id, name: task.name || task.id, path: task.path }
    return this.launch({
      ctx,
      preparedList: [prepared],
      metas: [meta],
      ids: [task.id],
      onlyHosts: [host],
      taskUri: taskUriOf(task.path),
      rerunHost: host
    })
  }

  /** 启动后台执行：建 running 状态、清 finished、异步跑；立刻返回 `{ok:true,started:true,ids}` */
  private launch(args: {
    ctx: DeployCtxLike
    preparedList: PreparedDeployTask[]
    metas: Array<{ id: string; name: string; path: string }>
    ids: string[]
    onlyHosts?: string[]
    taskUri?: string
    rerunHost?: string
  }): DeployResponse {
    const { ctx, preparedList, metas, ids } = args
    const taskIds = new Set(ids)
    for (const p of preparedList) for (const r of p.plan.referenced) taskIds.add(r.id)
    const totalAll = preparedList.reduce((a, p) => a + p.resolved.reduce((x, r) => x + r.targets.length, 0), 0)
    const now = Date.now()
    const first = preparedList[0]
    const info: RunningDeployInfo = {
      ids: [...ids],
      taskId: metas[0].id,
      taskName: metas[0].name,
      stageNo: 1,
      stageCount: first?.resolved.length ?? 0,
      stageName: first?.resolved[0]?.stage.name ?? '',
      currentHost: first?.resolved[0]?.targets[0] ?? '',
      done: 0,
      total: totalAll,
      ok: 0,
      failed: 0,
      skipped: 0,
      startedAt: now,
      stopping: false
    }
    this.running = { info, aborted: false, taskIds, startedAt: now }
    this.finished = null
    ctx.log(
      `开始部署：${metas.map((m) => `「${m.name}」`).join('、')}（${totalAll} 个「阶段 × 主机」${args.rerunHost ? `；重跑主机 ${args.rerunHost}` : ''}）`
    )
    // 后台执行：不 await；错误/报告落盘都在 executeRun 内部收尾成 finished.error
    void this.executeRun({ ctx, preparedList, metas, ids, onlyHosts: args.onlyHosts, taskUri: args.taskUri })
    return okBody({ started: true, ids, ...(args.rerunHost ? { host: args.rerunHost } : {}) })
  }

  /** 后台执行体：跑 → 写报告 → 记 finished → 清 running（顺序保证轮询方看到 running=null 时 finished 已就绪） */
  private async executeRun(args: {
    ctx: DeployCtxLike
    preparedList: PreparedDeployTask[]
    metas: Array<{ id: string; name: string; path: string }>
    ids: string[]
    onlyHosts?: string[]
    taskUri?: string
  }): Promise<void> {
    const { ctx, preparedList, metas, ids } = args
    let runs: DeployRun[] = []
    let stopped = false
    let runError: string | undefined
    let reportError: string | undefined
    let written: WrittenReport | undefined
    try {
      const fn = this.runPreparedFn()
      const res = await fn({
        prepared: preparedList,
        metas,
        ctx,
        onlyHosts: args.onlyHosts,
        isAborted: () => this.running?.aborted === true,
        onProgress: (ev) => this.applyProgress(ev),
        log: (m) => ctx.log(m)
      })
      runs = res.runs
      stopped = res.stopped
      runError = res.error
    } catch (e) {
      runError = (e as Error)?.message ?? String(e)
      ctx.log(`部署执行异常：${runError}`)
    }
    try {
      // 单任务报告才带 taskUri（重跑要靠它读任务文件）；批量/无任务不写
      const taskUri = runs.length === 1 ? args.taskUri : undefined
      written = writeDeployReportFiles(runs, {
        ...(this.reportsDir() ? { dir: this.reportsDir() } : {}),
        ...(taskUri ? { taskUri } : {})
      })
    } catch (e) {
      reportError = (e as Error)?.message ?? String(e)
      ctx.log(`写部署报告失败：${reportError}`)
    }
    const all = runs.flatMap((r) => r.results)
    const okCount = written?.okCount ?? all.filter((r) => r.ok).length
    const total = written?.total ?? all.length
    const unit: DeployUnit = written?.unit ?? (runs.some((r) => (r.stages?.length ?? 0) > 0) ? '项' : '台')
    const taskName = metas.map((m) => m.name).join('、')
    const errors = [runError, reportError ? `写部署报告失败：${reportError}` : undefined].filter(
      (x): x is string => typeof x === 'string' && x.length > 0
    )
    this.finished = {
      at: written?.at ?? Date.now(),
      ids: [...ids],
      okCount,
      total,
      unit,
      taskName,
      stopped,
      ...(errors.length > 0 ? { error: errors.join('；') } : {})
    }
    ctx.log(
      `部署结束：${taskName} → ${okCount}/${total} ${unit}成功` +
        (stopped ? '（已停止）' : '') +
        (written ? `；报告 ${written.mdPath}` : '') +
        (errors.length ? `；错误：${errors.join('；')}` : '')
    )
    // 最后清 running：轮询方看到 running=null 时 finished 已经就绪
    this.running = null
  }

  // ── 最近报告 ──

  getLatestReport(): DeployResponse {
    let latest: LatestReport | undefined
    try {
      latest = readLatestReport(this.reportsDir() || undefined)
    } catch (e) {
      return errBody(404, `最近一次部署报告不可读：${(e as Error).message}`)
    }
    if (!latest) return errBody(404, '还没有部署报告（跑一次部署任务后就有了）')
    return okBody({
      view: latest.view,
      html: latest.html,
      markdown: latest.markdown,
      mdPath: latest.mdPath,
      jsonPath: latest.jsonPath,
      name: latest.name,
      taskName: latest.view.taskName,
      okCount: latest.okCount,
      total: latest.total,
      unit: latest.unit,
      at: latest.at,
      ...(latest.taskUri ? { taskUri: latest.taskUri } : {})
    })
  }
}

/** 默认服务实例（`deployRoutes` 用；单测自己 new DeployService()） */
export const defaultDeployService = new DeployService()
