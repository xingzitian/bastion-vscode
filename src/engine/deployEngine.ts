/**
 * 部署执行引擎（无头版）：把「任务 → 阶段 → 主机」跑成 `DeployRun`。
 *
 * 语义对齐扩展 0.4.22 的 `deployRun.ts`（但**不 import** 它，也不碰 vscode）：
 *   - 阶段严格顺序；阶段内逐台主机；默认阶段失败拦后续（`continueOnError:true` 才继续）；
 *   - 同一 `(档案, 主机)` 跨阶段复用会话（`cd` / `export` / `sudo -i` 状态保留）；
 *   - 停止：跑完当前这台，剩余主机 + 后续阶段标 `skipped`（`用户手动停止，未执行`）；
 *   - 失败判定复用 `core/deployPlan` 的纯函数（pending / 退出码非 0 / 上传拒收）；
 *   - 报告结构复用 `core/deployReport` 的 `HostResult/StepResult/DeployRun`。
 *
 * 为了能**不连真机**就测完整状态机，这里把「传输」抽象成 `StageHost`（write/exec/upload/close）：
 *   - 真实实现见 `engine/deployTransport.ts`（直连 SFTP / 堡垒机 bastionNav + zmodem）；
 *   - 单测用假 `StageHost` 直接驱动阶段门控、停止、跳过、会话复用、失败判定。
 */

import * as path from 'node:path'
import {
  buildDeployPlan,
  filterPlanForHosts,
  judgeDeployFailure,
  judgeUploadFailure,
  shouldStopAfterStage,
  stageTargets,
  type DeployPlan,
  type DeployStage,
  type PlanSourceTask
} from '../core/deployPlan'
import type { DeployRun, HostResult, RunStageInfo, StepResult } from '../core/deployReport'
import { buildDangerRules, describeDanger, findDangerousIn, type DangerHit, type DangerRule, type DangerRulesOverride } from '../core/danger'
import { readJsonFile } from '../core/config'
import { detectPrompt, resolveMenuHints, type MenuHints } from '../core/menu'
import { resolveJumpChain } from '../core/jumpChain'
import { isMarkerSafe } from '../core/screen'
import type { OverwriteMode } from '../core/zmodem'
import type { EngineProfile } from './profiles'
import { resolveUploadMode } from './zmodemUpload'

// ───────────────────────── 任务展开 / 校验（开跑前一次性报清） ─────────────────────────

export interface ResolvedStage {
  stage: DeployStage
  profile: EngineProfile
  targets: string[]
}

export interface PreparedDeployTask {
  task: PlanSourceTask & { path?: string }
  plan: DeployPlan
  /** 展开 + 档案/目标机校验后的可执行阶段（阶段与 plan.stages 一一对应，除非 onlyHosts 过滤） */
  resolved: ResolvedStage[]
  /** 致命问题：有错就不要开跑（一次性报清） */
  errors: string[]
  warnings: string[]
}

/** 在 CLI 档案表里按名字（或别名）找档案：精确 name → 忽略大小写 name → 别名（忽略大小写） */
export function findEngineProfile(profiles: readonly EngineProfile[], name: string | undefined): EngineProfile | undefined {
  const raw = (name ?? '').trim()
  const key = raw.toLowerCase()
  if (!key) return undefined
  return (
    profiles.find((p) => p.name.trim() === raw) ??
    profiles.find((p) => p.name.trim().toLowerCase() === key) ??
    profiles.find((p) => (p.aliases ?? []).some((a) => a.trim().toLowerCase() === key))
  )
}

/**
 * 展开任务并校验每个阶段（档案存在、堡垒机阶段有目标机、引用已展开）。
 * 与扩展 `runDeployTaskCore` 第 1~2 步一致；`onlyHosts` 用于「重跑这台」。
 */
export function prepareDeployTask(
  task: PlanSourceTask,
  allTasks: readonly PlanSourceTask[],
  profiles: readonly EngineProfile[],
  opts: { onlyHosts?: readonly string[] } = {}
): PreparedDeployTask {
  const plan = buildDeployPlan(task, allTasks)
  const errors = [...plan.errors]
  const warnings = [...plan.warnings]
  const resolved: ResolvedStage[] = []
  for (const stage of plan.stages) {
    const profile = findEngineProfile(profiles, stage.profileId)
    if (!profile) {
      errors.push(`阶段 ${stage.no}「${stage.name}」：找不到连接档案「${stage.profileId}」`)
      continue
    }
    if (profile.jump?.trim()) {
      const jumpRes = resolveJumpChain(profile, profiles)
      if (jumpRes.error) {
        errors.push(`阶段 ${stage.no}「${stage.name}」：${jumpRes.error}`)
        continue
      }
    }
    const targets = stageTargets(stage, profile)
    if (targets.length === 0) {
      errors.push(
        `阶段 ${stage.no}「${stage.name}」没有目标机：档案「${profile.name}」是堡垒机模式，请在阶段 hosts 里填目标机 IP`
      )
      continue
    }
    resolved.push({ stage, profile, targets })
  }
  // 「重跑这台」：只保留目标机里含该主机的阶段（直连档案看档案自己的 host）
  const only = (opts.onlyHosts ?? []).map((h) => h.trim()).filter(Boolean)
  if (errors.length === 0 && only.length > 0) {
    const filtered = filterPlanForHosts(plan.stages, (id) => findEngineProfile(profiles, id), only)
    const next: ResolvedStage[] = []
    for (const f of filtered) {
      if (f.targets.length === 0) continue
      const profile = findEngineProfile(profiles, f.stage.profileId)
      if (profile) next.push({ stage: f.stage, profile, targets: f.targets })
    }
    if (next.length === 0) {
      errors.push(`要重跑的主机（${only.join('、')}）不在这个任务的任何阶段目标里`)
    }
    return { task, plan, resolved: next, errors, warnings }
  }
  return { task, plan, resolved, errors, warnings }
}

// ───────────────────────── 高危命令（开跑前确认） ─────────────────────────

/**
 * 读取 CLI 侧生效的高危规则：内置 + 共享 `~/.bastionshell/dangerRules.jsonc` 的用户覆盖
 * （与扩展 `dangerConfig.getDangerRules()` 同一份文件、同一套 `buildDangerRules` 语义；
 *  这里不创建模板文件，只读）。
 */
export function loadDangerRules(): DangerRule[] {
  try {
    const override = readJsonFile<DangerRulesOverride>(
      'dangerRules.jsonc',
      {},
      (v): v is DangerRulesOverride => !!v && typeof v === 'object' && !Array.isArray(v)
    )
    return buildDangerRules(override)
  } catch {
    return buildDangerRules()
  }
}

/** 高危确认项（`/api/deploy/run` 的 `dangerous[]` 直接返回它） */
export interface DangerEntry {
  /** 阶段序号（1-based；旧单阶段任务 = 1） */
  stage: number
  stageName: string
  /** 完整可读标签：`阶段 1「名」· 前置命令` / `前置命令` / `执行脚本` */
  label: string
  hits: Array<{ id: string; why: string; matched: string }>
  /** 已格式化的多行说明（`describeDanger`） */
  detail: string
}

/**
 * 汇总所有阶段（含引用展开后的阶段）里的高危操作。
 * 与扩展 `confirmDangerousDeploy` 一致：staged 按阶段列；旧单阶段用「前置命令 / 执行脚本」标签。
 */
export function collectDangerous(plan: DeployPlan, rules: DangerRule[] = loadDangerRules()): DangerEntry[] {
  const out: DangerEntry[] = []
  for (const s of plan.stages) {
    const parts: Array<{ label: string; text: string }> = []
    if (s.preCommand.length > 0) {
      parts.push({
        label: plan.staged ? `阶段 ${s.no}「${s.name}」· 前置命令` : '前置命令',
        text: s.preCommand.join('\n')
      })
    }
    if (s.script.length > 0) {
      parts.push({
        label: plan.staged ? `阶段 ${s.no}「${s.name}」· 脚本` : '执行脚本',
        text: s.script.join('\n')
      })
    }
    for (const f of findDangerousIn(parts, rules)) {
      out.push({
        stage: s.no,
        stageName: s.name,
        label: f.label,
        hits: f.hits.map((h: DangerHit) => ({ id: h.id, why: h.why, matched: h.matched })),
        detail: describeDanger(f.hits)
      })
    }
  }
  return out
}

// ───────────────────────── 传输抽象（真实实现见 deployTransport.ts） ─────────────────────────

export interface ExecOutcomeLike {
  text: string
  exitCode?: number
  markerSeen: boolean
  timedOut?: boolean
  elapsedMs?: number
}

export interface UploadOutcome {
  /** 被跳过 / 对端拒收的文件名（basename） */
  skipped: string[]
  mode: OverwriteMode
  error?: string
  /** 实际走的通道（报告里如实写；缺省按 rz 写覆盖模式） */
  via?: 'sftp' | 'rz'
  /** SFTP 路径下「远端已有同大小文件、没重传」的文件名（不算失败） */
  sftpSkipped?: string[]
}

/**
 * 一条「(档案, 主机) 会话」在部署引擎眼里的样子。
 * 真实实现包 `EngineSession` + SFTP / zmodem；单测用假对象即可。
 */
export interface StageHost {
  readonly host: string
  readonly profileName: string
  readonly direct: boolean
  /** 会话是否还活着（断了/关了 → 需要重开） */
  isAlive(): boolean
  write(data: string | Buffer): void
  exec(command: string, opts?: { maxMs?: number; quietMs?: number; allowPlainSudo?: boolean }): Promise<ExecOutcomeLike>
  tail(maxLines?: number): string
  upload(localPaths: string[], opts?: { overwrite?: OverwriteMode }): Promise<UploadOutcome>
  close(): void
}

// ───────────────────────── 命令 / 阶段步骤 ─────────────────────────

export interface RunStepOptions {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (msg: string) => void
  /** 交互式/后台命令写进去之后等多久（扩展 1500ms；测试可设 0） */
  unsafeWaitMs?: number
  /** 覆盖模式（默认按 BASTIONSHELL_OVERWRITE / skip；由宿主/传输解析） */
  uploadOverwrite?: OverwriteMode
  /** 菜单识别规则（清洗输出时认 shell 提示符行；默认读共享 menuHints.jsonc） */
  hints?: MenuHints
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 哨兵前缀（`EngineSession` 生成的哨兵形如 `__BASTION_DONE_xxx__`） */
const MARKER_PREFIX = '__BASTION_DONE_'

/**
 * 常见 shell 提示符的「前缀」形态（提示符后面紧跟输出在同一行时，把提示符部分剥掉）。
 * 只用于**首行**；提示符整行用 `core/menu#detectPrompt(shellPrompt)` 判定（尊重 menuHints 覆盖）。
 * 写窄一点：避免把 `price$ 10` 这类正常输出当成提示符前缀。覆盖 `user@host:dir$ `、`[user@host dir]# `、
 * `bash-4.2$ `、`root# ` 这几种常见写法。
 */
const PROMPT_PREFIX_RES: RegExp[] = [
  /^[\w.\-]{1,32}@[\w.\-]{1,64}[:~][^\n]{0,80}?[$#]\s+/,
  /^\[[^\]\n]{1,60}\][$#]\s+/,
  /^(?:bash|sh|zsh|dash|ksh)[\w.\-]*[$#]\s+/,
  /^[\w.\-]{1,24}#\s+/
]

function stripLeadingPromptPrefix(line: string): string {
  for (const re of PROMPT_PREFIX_RES) {
    const m = re.exec(line)
    if (m) return line.slice(m[0].length)
  }
  return line
}

/**
 * 清洗一次命令捕获的输出（部署报告里给人看的那份）。
 *
 * 关掉 pty 回显后（见 `deployTransport#disableEcho`），命令之间的 shell 提示符可能落在
 * 下一条命令的输出开头/结尾（有时整行，有时和输出粘在同一行：`user@host:/tmp$ 65536`）；
 * 另外长命令折行时回显碎片（哨兵被切开）可能躲过 `stripMarker` 的整行过滤。这里做三件事：
 *   1. 去掉含哨兵碎片 / 以 `:$ec` 结尾的回显残行；
 *   2. 去掉开头/结尾的 shell 提示符（首行还处理「提示符前缀 + 输出同一行」）；只去首尾，
 *      中间保留 —— `cat` 一个含提示符的日志不该被改；
 *   3. 去掉首尾空行，统一换行。
 * 不清洗 `pending` 场景（输出不可信，原样交给人判断）。
 */
export function cleanCommandOutput(raw: string, hints: MenuHints): string {
  if (!raw) return ''
  let lines = raw.replace(/\r\n/g, '\n').split('\n')
  lines = lines.filter((l) => !l.includes(MARKER_PREFIX) && !/:\$ec\s*$/.test(l))
  const isPromptLine = (l: string): boolean => {
    const t = l.trim()
    if (!t) return false
    return detectPrompt(t, 'shellPrompt', hints)
  }
  // 开头的空行 + 提示符行（可能有多行：上一轮提示符 + 空行）
  for (;;) {
    if (lines.length === 0) break
    if (lines[0].trim() === '' || isPromptLine(lines[0])) {
      lines.shift()
      continue
    }
    // 提示符与输出粘在首行：`user@host:/tmp$ 65536` → 剥掉前缀
    const stripped = stripLeadingPromptPrefix(lines[0])
    if (stripped !== lines[0]) lines[0] = stripped
    break
  }
  while (lines.length > 0 && (lines[lines.length - 1].trim() === '' || isPromptLine(lines[lines.length - 1]))) lines.pop()
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

/**
 * 从 `pwd` 输出里取绝对路径（容忍：提示符单独成行；提示符与路径粘在同一行；提示符里带 cwd）。
 * 传输层 SFTP 上传前用它确定「会话当前目录」。
 */
export function parsePwdOutput(text: string, hints: MenuHints): string {
  let cwd = ''
  for (const rawLine of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (detectPrompt(line, 'shellPrompt', hints)) continue // 纯提示符行（哪怕里面带 cwd 路径）不算
    if (/^\/[^\s$#]*$/.test(line)) {
      cwd = line
      continue
    }
    // 提示符与输出粘在同一行：`user@host:/tmp$ /tmp`
    const m = /[$#]\s+(\/[^\s]+)\s*$/.exec(line)
    if (m) {
      const cand = m[1].replace(/[$#]+$/, '')
      if (cand.startsWith('/')) cwd = cand
    }
  }
  return cwd
}

/** 拆出要执行的命令行：去空行、去首尾空白（兼容 \n / \r\n / 裸 \r） */
export function splitCommandLines(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

/**
 * 逐行执行命令并把**输出**带回来（与扩展 `runCommandLines` 同语义）：
 *   - 能挂哨兵的单行命令：只认哨兵（`pending = !markerSeen`），非 0 退出码记进 `exitCode`；
 *   - 交互式/后台命令（`sudo -i`、`su`、`&`、`exec`）：写进去等一会，`captured:false`，
 *     不算失败（没有退出码）；
 *   - 一条 pending 之后，后面的命令绝不继续发（补一行「（已中止后续步骤）」）。
 */
export async function runCommandLines(
  host: StageHost,
  label: string,
  commands: readonly string[],
  allowPlainSudo: boolean,
  opts: RunStepOptions = {}
): Promise<StepResult[]> {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? defaultSleep
  const log = opts.log ?? (() => undefined)
  const hints = opts.hints ?? resolveMenuHints(() => undefined)
  const out: StepResult[] = []
  const list = commands.flatMap((c) => splitCommandLines(c))
  for (const cmd of list) {
    if (!cmd.trim()) continue
    const t0 = now()
    if (isMarkerSafe(cmd, allowPlainSudo)) {
      const r = await host.exec(cmd, { maxMs: 15 * 60_000, quietMs: 3000, allowPlainSudo })
      const done = r.markerSeen
      const exitCode = r.exitCode
      out.push({
        label,
        command: cmd,
        // pending（没等到哨兵）时输出不可信，原样保留；正常完成才做回显/提示符清洗
        output: done ? cleanCommandOutput(r.text ?? '', hints) : r.text ?? '',
        captured: true,
        pending: !done,
        ...(typeof exitCode === 'number' ? { exitCode } : {}),
        ms: Math.max(0, now() - t0)
      })
      if (!done) {
        out.push({
          label,
          command: '（已中止后续步骤）',
          output:
            '上一条命令没有确认完成（15 分钟没等到结束标记）。后面的步骤没有执行 —— 免得把命令塞进还在运行的进程里。',
          captured: true,
          pending: true,
          ms: 0
        })
        log(`「${label}」命令未确认完成，中止本机后续步骤：${cmd}`)
        break
      }
    } else {
      log(`「${label}」这句是交互式/后台命令，输出无法可靠捕获：${cmd}`)
      host.write(cmd + '\r')
      const waitMs = opts.unsafeWaitMs ?? 1500
      if (waitMs > 0) await sleep(waitMs)
      out.push({ label, command: cmd, output: '', captured: false, ms: Math.max(0, now() - t0) })
    }
  }
  return out
}

/**
 * 在一条已就绪的会话上跑**一个阶段**（preCommand → uploads → script），步骤累加进 steps。
 * 返回失败原因（undefined = 成功）：pending / 退出码非 0 / 上传报错或拒收。
 */
export async function runStageSteps(
  host: StageHost,
  stage: DeployStage,
  allowPlainSudo: boolean,
  steps: StepResult[],
  opts: RunStepOptions = {}
): Promise<string | undefined> {
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => undefined)

  if (stage.preCommand.length > 0) {
    steps.push(...(await runCommandLines(host, '前置命令', stage.preCommand, allowPlainSudo, opts)))
  }

  let uploadFailure: string | undefined
  if (stage.uploads.length > 0) {
    const up0 = now()
    const fallbackMode = opts.uploadOverwrite ?? resolveUploadMode()
    let up: UploadOutcome
    try {
      up = await host.upload(stage.uploads, { overwrite: opts.uploadOverwrite })
    } catch (e) {
      up = { skipped: [], mode: fallbackMode, error: (e as Error)?.message ?? String(e) }
    }
    // 上报要诚实：跳过时不能看起来像传成功了；rz 模式要写清实际发出去的参数
    const names = stage.uploads.map((p) => path.basename(p))
    const uploaded = names.filter((n) => !up.skipped.includes(n))
    const modeLabel = { skip: '跳过', overwrite: '覆盖', rename: '改名' }[up.mode]
    const lines: string[] = []
    if (up.via === 'sftp') {
      lines.push('上传方式：SFTP（直连档案优先；不占 pty，按文件大小续传/跳过）')
    } else {
      lines.push(`覆盖模式：${up.mode}（${modeLabel}${up.mode === 'skip' ? '' : `，rz${up.mode === 'overwrite' ? ' -y' : ' -E'}`}）`)
    }
    if (up.error) lines.push(`→ 上传报错：${up.error}`)
    if (uploaded.length > 0) lines.push(`已上传：${uploaded.join('、')}`)
    if (up.sftpSkipped && up.sftpSkipped.length > 0) {
      lines.push(`远端已有同大小文件（按 SFTP 续传规则跳过，未重传）：${up.sftpSkipped.join('、')}`)
    }
    if (up.skipped.length > 0) {
      lines.push(`未上传（对端没接受这次传输）：${up.skipped.join('、')}`)
      if (up.mode === 'skip') {
        lines.push('→ 远端已存在同名文件，按当前设置跳过。想覆盖就把 BASTIONSHELL_OVERWRITE 设为 overwrite。')
      } else {
        lines.push(
          `→ 我方发出的是 \`rz${up.mode === 'overwrite' ? ' -y' : ' -E'}\`（覆盖模式=${up.mode}），对端没有接受。` +
            `具体原因看下面的远端输出 —— rz 自己会写「不可写 / 参数不认 / 被打断」，这三种处理方式完全不同。`
        )
      }
    }
    uploadFailure = judgeUploadFailure({
      uploads: stage.uploads.length,
      uploaded,
      skipped: up.skipped,
      mode: up.mode,
      error: up.error
    })
    steps.push({
      label: up.skipped.length > 0 && uploaded.length === 0 ? '上传文件（全部未上传）' : '上传文件',
      command: names.join('、'),
      output: lines.join('\n'),
      captured: true,
      ms: Math.max(0, now() - up0)
    })
    if (uploadFailure) log(`上传失败：${uploadFailure}`)
  }

  if (stage.script.length > 0) {
    steps.push(...(await runCommandLines(host, '脚本', stage.script, allowPlainSudo, opts)))
  }

  const judge = judgeDeployFailure(steps, uploadFailure)
  return judge.failed ? judge.reasons.join('；') : undefined
}

// ───────────────────────── 编排：阶段 / 会话复用 / 停止 / 跳过 ─────────────────────────

export interface DeployProgressInfo {
  /** 1-based */
  stageNo: number
  stageCount: number
  stageName: string
  currentHost: string
  /** 本任务内已完成（非 skipped）的「阶段 × 主机」数 */
  done: number
  /** 本任务的总「阶段 × 主机」数 */
  total: number
  ok: number
  failed: number
  skipped: number
}

export interface DeployRunDeps {
  /** 打开（或复用由调用方管理的）主机会话；抛错 = 这台失败 */
  openSession: (
    stage: DeployStage,
    profile: EngineProfile,
    host: string,
    info: { stageIndex: number; isLastUse: boolean }
  ) => Promise<StageHost>
  /**
   * 连接档案（每个阶段开始时调一次；失败 → 本阶段剩余主机全部失败，不再逐台重试）。
   * 不传 = 由 openSession 内部负责连接。
   */
  ensureProfile?: (profile: EngineProfile) => Promise<void>
  /** 关闭一条会话（最后一次出现之后 / 运行结束回收）；不传就只从复用表移除 */
  closeSession?: (host: StageHost) => void
  allowPlainSudo?: (profile: EngineProfile) => boolean
  isAborted?: () => boolean
  onProgress?: (p: DeployProgressInfo) => void
  log?: (msg: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  unsafeWaitMs?: number
  uploadOverwrite?: OverwriteMode
  /** 菜单识别规则（清洗输出用；默认共享 menuHints.jsonc） */
  hints?: MenuHints
  /** 测试断言用：开了几次/复用了几次/关了几次 */
  stats?: { opened: number; reused: number; closed: number }
}

export interface DeployRunOutcome {
  run: DeployRun
  /** 用户手动停止（不是阶段失败拦后续） */
  stopped: boolean
  ok: number
  failed: number
  skipped: number
  total: number
}

const sessionKey = (profileName: string, host: string): string => `${profileName}\u0000${host}`

/**
 * 跑一个已校验通过的任务（多阶段 / 跨档案 / 引用已展开）。
 *
 * 注意：调用方负责先做 `prepareDeployTask`（errors 为空）与高危确认；这里只管执行。
 */
export async function executeDeployRun(
  prepared: PreparedDeployTask,
  deps: DeployRunDeps
): Promise<DeployRunOutcome> {
  const { plan, resolved } = prepared
  const task = prepared.task
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => undefined)
  const t0 = now()
  const results: HostResult[] = []
  const totalTargets = resolved.reduce((a, r) => a + r.targets.length, 0)
  const staged = plan.staged
  const unit = staged ? '项' : '台'
  const stats = deps.stats ?? { opened: 0, reused: 0, closed: 0 }

  // 同一 (档案, 主机) 跨阶段复用会话：算出每个 key 最后一次出现的阶段（到那时才回收）
  const lastUse = new Map<string, number>()
  for (let si = 0; si < resolved.length; si++) {
    for (const host of resolved[si].targets) lastUse.set(sessionKey(resolved[si].profile.name, host), si)
  }
  const sessions = new Map<string, StageHost>()

  const counts = (): { done: number; ok: number; failed: number; skipped: number } => {
    const ok = results.filter((r) => r.ok).length
    const skipped = results.filter((r) => r.skipped).length
    return { done: results.length - skipped, ok, failed: results.length - ok - skipped, skipped }
  }
  const notify = (si: number, host: string): void => {
    if (!deps.onProgress || resolved.length === 0) return
    const c = counts()
    deps.onProgress({
      stageNo: si + 1,
      stageCount: resolved.length,
      stageName: resolved[si].stage.name,
      currentHost: host,
      done: c.done,
      total: totalTargets,
      ok: c.ok,
      failed: c.failed,
      skipped: c.skipped
    })
  }

  // 把还没跑的目标记成 skipped（计入总数）：用户停止 / 上一阶段失败
  const skipTargets = (fromStage: number, fromHost: number, reason: string): void => {
    for (let s = fromStage; s < resolved.length; s++) {
      const r = resolved[s]
      for (let h = s === fromStage ? fromHost : 0; h < r.targets.length; h++) {
        results.push({
          host: r.targets[h],
          ok: false,
          ms: 0,
          error: reason,
          skipped: true,
          direct: r.profile.mode === 'direct',
          ...(staged ? { stageIndex: s } : {}),
          profileId: r.profile.name
        })
      }
    }
  }

  const closeSession = (key: string, sess: StageHost): void => {
    sessions.delete(key)
    stats.closed += 1
    try {
      if (deps.closeSession) deps.closeSession(sess)
      else sess.close()
    } catch {
      /* ignore */
    }
  }

  /** 阶段内一台主机：开/复用会话 → 跑阶段步骤 → 按「是否最后一次出现」回收 */
  const runHostStage = async (si: number, host: string): Promise<HostResult> => {
    const { stage, profile } = resolved[si]
    const direct = profile.mode === 'direct'
    const key = sessionKey(profile.name, host)
    const t0h = now()
    const base: HostResult = {
      host,
      ok: false,
      ms: 0,
      direct,
      ...(staged ? { stageIndex: si } : {}),
      profileId: profile.name
    }
    const steps: StepResult[] = []
    let sess = sessions.get(key)
    if (sess && !sess.isAlive()) {
      // 旧会话已断：清掉，重开
      closeSession(key, sess)
      sess = undefined
    }
    try {
      if (!sess) {
        sess = await deps.openSession(stage, profile, host, { stageIndex: si, isLastUse: lastUse.get(key) === si })
        sessions.set(key, sess)
        stats.opened += 1
      } else {
        stats.reused += 1
      }
      const allowPlainSudo = deps.allowPlainSudo ? deps.allowPlainSudo(profile) : false
      const failure = await runStageSteps(sess, stage, allowPlainSudo, steps, {
        now,
        sleep: deps.sleep,
        log,
        unsafeWaitMs: deps.unsafeWaitMs,
        uploadOverwrite: deps.uploadOverwrite,
        hints: deps.hints
      })
      const ok = failure === undefined
      const res: HostResult = {
        ...base,
        ok,
        ms: Math.max(0, now() - t0h),
        ...(failure ? { error: failure } : {}),
        steps
      }
      // 最后一次出现 → 回收；失败且不是最后一次 → 保留给后续阶段复用（与扩展 closeSuccess 默认一致）
      if (lastUse.get(key) === si) {
        closeSession(key, sess)
        log(`部署 ${host} ${ok ? '成功' : '失败'}，已回收该会话（${profile.name}）`)
      }
      return res
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e)
      log(`部署 ${host} 失败: ${msg}`)
      // 会话如果是开了一半 / 已断，回收掉；已建立的会话留给后续阶段（若 continueOnError）
      if (sess && !sess.isAlive()) closeSession(key, sess)
      return { ...base, ok: false, ms: Math.max(0, now() - t0h), error: msg, steps }
    }
  }

  let stoppedByUser = false
  try {
    outer: for (let si = 0; si < resolved.length; si++) {
      const { stage, profile, targets } = resolved[si]
      const direct = profile.mode === 'direct'
      // 记下本阶段结果的起点：阶段失败判定只看本阶段的结果（不依赖 stageIndex 是否存在 ——
      // 旧单阶段任务的 results 不带 stageIndex，不能靠 r.stageIndex === si 过滤）
      const stageStart = results.length
      log(
        `阶段 ${si + 1}/${resolved.length}「${stage.name}」：档案 ${profile.name}（${direct ? '直连' : '堡垒机'}）· ${targets.length} 台`
      )
      // 连接档案（失败 → 本阶段剩余主机全部失败；默认拦后续阶段）
      if (deps.ensureProfile) {
        let connErr: string | undefined
        try {
          await deps.ensureProfile(profile)
        } catch (e) {
          connErr = `没有获取到档案「${profile.name}」的连接：${(e as Error)?.message ?? String(e)}`
        }
        if (connErr) {
          log(`部署阶段 ${si + 1} 失败: ${connErr}`)
          for (const host of targets) {
            results.push({
              host,
              ok: false,
              ms: 0,
              error: connErr,
              direct,
              ...(staged ? { stageIndex: si } : {}),
              profileId: profile.name
            })
          }
          notify(si, targets[0] ?? '')
          // 交给阶段失败判定（continueOnError 才继续）
          const stageResults = results.slice(stageStart).filter((r) => !r.skipped)
          const failed = stageResults.some((r) => !r.ok)
          if (shouldStopAfterStage(failed, stage.continueOnError)) {
            const reason = `上一阶段（阶段 ${si + 1}「${stage.name}」）失败，未执行`
            log(`部署任务「${task.name}」：${reason}`)
            if (si + 1 < resolved.length) {
              skipTargets(si + 1, 0, reason)
              notify(si, targets[targets.length - 1] ?? '')
            }
            break
          }
          continue
        }
      }
      for (let hi = 0; hi < targets.length; hi++) {
        if (deps.isAborted?.()) {
          log(
            `部署任务「${task.name}」已停止：阶段 ${si + 1} 还剩 ${targets.length - hi} 台、后续 ${resolved.length - si - 1} 个阶段未执行`
          )
          skipTargets(si, hi, '用户手动停止，未执行')
          stoppedByUser = true
          notify(si, targets[hi] ?? '')
          break outer
        }
        const host = targets[hi]
        notify(si, host)
        const res = await runHostStage(si, host)
        results.push(res)
        notify(si, host)
      }
      // 阶段失败 → 默认拦后续阶段；阶段 continueOnError=true 才继续
      const stageResults = results.slice(stageStart).filter((r) => !r.skipped)
      const failed = stageResults.some((r) => !r.ok)
      if (shouldStopAfterStage(failed, stage.continueOnError)) {
        const reason = `上一阶段（阶段 ${si + 1}「${stage.name}」）失败，未执行`
        log(`部署任务「${task.name}」：${reason}`)
        if (si + 1 < resolved.length) {
          skipTargets(si + 1, 0, reason)
          notify(si, targets[targets.length - 1] ?? '')
        }
        break
      }
    }
  } finally {
    // 运行结束（正常/失败/停止）：把还留着的会话全部回收，连接也由 transport 收尾
    for (const [key, sess] of [...sessions.entries()]) {
      closeSession(key, sess)
    }
  }

  const ms = Math.max(0, now() - t0)
  const c = counts()
  const runStages: RunStageInfo[] | undefined = staged
    ? resolved.map((r) => ({
        name: r.stage.name,
        profileId: r.profile.name,
        direct: r.profile.mode === 'direct',
        ...(r.stage.sourceTaskName ? { fromTask: r.stage.sourceTaskName } : {}),
        uploads: r.stage.uploads
      }))
    : undefined
  const run: DeployRun = {
    // DeployReportTask 只用到这几个字段；共享任务对象结构上满足
    task: {
      name: task.name,
      profileId: task.profileId ?? '',
      uploads: task.uploads ?? [],
      userChoice: task.userChoice ?? '1'
    },
    results,
    ms,
    ...(runStages ? { stages: runStages } : {})
  }
  log(
    `部署任务「${task.name}」结束：${c.ok}/${results.length} ${unit}成功` +
      (c.failed ? `，${c.failed} ${unit}失败` : '') +
      (c.skipped ? `，${c.skipped} ${unit}未执行` : '') +
      `（${(ms / 1000).toFixed(1)}s）`
  )
  return { run, stopped: stoppedByUser, ok: c.ok, failed: c.failed, skipped: c.skipped, total: results.length }
}
