/**
 * 部署计划：把任务文件里的 `stages`（阶段）与 `{ task: "..." }` 引用**展开**成有序的执行阶段；
 * 外加失败判定、上传判定等纯函数（不碰 vscode / fs，方便单测）。
 *
 * 模型（0.4.22 起）：
 *   一个任务 = 有序的阶段列表；每个阶段可以：
 *     - 内联：自己的 `profile` + `hosts`（+ `preCommand`/`uploads`/`script`）；
 *     - 引用：`{ "task": "另一个任务" }`（把那个任务展开成阶段插到这里；可嵌套，禁止循环）。
 *   - **没有 `stages` 的旧任务 = 单个隐式阶段**（顶层 profile/hosts/preCommand/uploads/script），行为不变；
 *   - **阶段间严格按顺序**；某阶段有失败时**默认拦后续阶段**（后续全部标「未执行」），
 *     阶段上写 `continueOnError: true` 才继续（引用阶段上写 → 引用里任何阶段失败都不拦后续）；
 *   - 阶段内仍是「逐台主机：preCommand → uploads → script」；
 *   - **不同阶段可以用不同档案**（A 机档案做完再去 B 机档案）；同一 `(档案, 主机)` 跨阶段复用会话。
 */

import type { HostResult, StepResult } from './deployReport'

// ── 任务文件里的原始阶段（解析后、还没展开引用/继承） ──────────────────────

export interface RawDeployStage {
  name?: string
  /** 引用另一个任务（按文件名 id 优先，其次任务名） */
  task?: string
  profile?: string
  hosts?: string[]
  uploads?: string[]
  preCommand?: string[]
  script?: string[]
  userChoice?: string
  assetId?: string
  keepTerminal?: boolean
  /** 本阶段失败后是否继续后续阶段；默认 false（拦后续） */
  continueOnError?: boolean
}

/** 计划器需要从任务里读到的东西（`deploy.ts` 的 `DeployTask` 满足它） */
export interface PlanSourceTask {
  id: string
  name: string
  profileId: string
  hosts: string[]
  uploads: string[]
  preCommand: string[]
  script: string[]
  userChoice: string
  assetId?: string
  keepTerminal?: boolean
  stages?: RawDeployStage[]
  /** 解析阶段发现的问题（未知字段/类型不对…）；开跑前会并进 `errors` 报出来 */
  parseErrors?: string[]
}

/** 展开后的一个执行阶段（引用已展开、继承已落定） */
export interface DeployStage {
  /** 1-based 序号（展示用；执行完之后由计划器按顺序重排） */
  no: number
  name: string
  profileId: string
  /** 堡垒机档案：目标机列表（直连档案运行时忽略它，目标机 = 档案自己的 host） */
  hosts: string[]
  uploads: string[]
  preCommand: string[]
  script: string[]
  userChoice: string
  assetId?: string
  /** 该主机最后一次出现时按这个决定终端回收；不写 = 跟随全局设置 */
  keepTerminal?: boolean
  /** 本阶段失败后是否继续后续阶段（默认 false = 拦后续） */
  continueOnError: boolean
  /** 引用来源（内联阶段没有） */
  sourceTaskId?: string
  sourceTaskName?: string
}

export interface DeployPlan {
  taskId: string
  taskName: string
  /** 是否使用 stages 写法（false = 旧单阶段任务） */
  staged: boolean
  stages: DeployStage[]
  /** 致命问题：有错时**不要开跑**（一次性报清，别跑到一半才发现第 2 阶段档案写错） */
  errors: string[]
  warnings: string[]
  /** 计划里引用到的其它任务（单飞锁 + 停止传播用；不含自己） */
  referenced: Array<{ id: string; name: string }>
}

const REF_STAGE_KEYS = ['name', 'task', 'continueOnError']

function uniq<T>(list: T[]): T[] {
  return [...new Set(list)]
}

/**
 * 展开任务 → 有序执行阶段。
 *
 * @param task     当前任务（可以是任意路径读出来的外部任务文件）
 * @param allTasks 任务目录里的所有任务（用于解析 `{ task: "..." }` 引用；会自动把 task 自己也放进去）
 */
export function buildDeployPlan(task: PlanSourceTask, allTasks: readonly PlanSourceTask[] = []): DeployPlan {
  const errors: string[] = []
  const warnings: string[] = []
  const referenced: Array<{ id: string; name: string }> = []
  const staged = Array.isArray(task.stages)

  // 解析问题先摆出来（stages 里未知字段/类型错）
  for (const e of task.parseErrors ?? []) errors.push(e)

  // 查找表：文件名 id 唯一；任务名可能重名（重名时报错让人改，不猜）
  const byId = new Map<string, PlanSourceTask>()
  for (const t of allTasks) byId.set(t.id, t)
  byId.set(task.id, task) // 当前任务以传入的为准（可能刚编辑过）
  const allForName = [...allTasks.filter((t) => t.id !== task.id), task]
  const resolveRef = (ref: string): { task?: PlanSourceTask; error?: string } => {
    const key = ref.trim()
    if (!key) return { error: 'task 引用为空' }
    const byIdHit = byId.get(key)
    if (byIdHit) return { task: byIdHit }
    const matches = allForName.filter((t) => t.name === key)
    if (matches.length === 1) return { task: matches[0] }
    if (matches.length > 1) {
      return {
        error: `引用了任务名「${key}」，但有 ${matches.length} 个同名任务（${matches.map((t) => `id=${t.id}`).join('、')}）—— 请改成按文件名 id 引用`
      }
    }
    const ids = [...byId.values()].map((t) => t.id)
    return { error: `找不到被引用的任务「${key}」（按文件名 id 或任务名查；现有任务：${ids.length ? ids.join('、') : '无'}）` }
  }

  const expand = (
    cur: PlanSourceTask,
    chain: string[],
    /** 引用链上的名字前缀（例如「备份 A」→ 里面阶段叫「备份 A · 阶段 1」） */
    prefix: string,
    inheritContinue: boolean,
    source: { id: string; name: string } | undefined,
    out: DeployStage[],
    isTop: boolean
  ): void => {
    for (const e of cur.parseErrors ?? []) {
      const msg = isTop ? e : `（来自任务「${cur.name}」）${e}`
      if (!errors.includes(msg)) errors.push(msg)
    }
    const curStaged = Array.isArray(cur.stages)
    if (curStaged && cur.stages!.length === 0) {
      errors.push(`任务「${cur.name}」的 stages 是空数组 —— 至少写一个阶段，或删掉 stages 用旧的单阶段写法`)
      return
    }

    // ── 旧写法：单隐式阶段 ──
    if (!curStaged) {
      const profileId = (cur.profileId ?? '').trim()
      if (!profileId) {
        errors.push(`任务「${cur.name}」没有指定 profile（单阶段任务必填；多阶段/跨档案请用 stages）`)
      }
      const stage: DeployStage = {
        no: out.length + 1,
        // 顶层旧任务：名字就是任务名；被引用时有前缀就用前缀（避免「备份A · 备份A」）
        name: prefix || cur.name || cur.id,
        profileId,
        hosts: (cur.hosts ?? []).slice(),
        uploads: (cur.uploads ?? []).slice(),
        preCommand: (cur.preCommand ?? []).slice(),
        script: (cur.script ?? []).slice(),
        userChoice: cur.userChoice ?? '1',
        assetId: cur.assetId,
        keepTerminal: cur.keepTerminal,
        continueOnError: inheritContinue,
        sourceTaskId: source?.id,
        sourceTaskName: source?.name
      }
      out.push(stage)
      return
    }

    // ── stages 写法 ──
    // 顶层命令字段不与 stages 混用：静默忽略最容易坑人，直接报错
    const topCommands: string[] = []
    if ((cur.preCommand ?? []).length > 0) topCommands.push('preCommand')
    if ((cur.uploads ?? []).length > 0) topCommands.push('uploads')
    if ((cur.script ?? []).length > 0) topCommands.push('script')
    if (topCommands.length > 0) {
      errors.push(
        `任务「${cur.name}」用了 stages：${topCommands.join(' / ')} 要写进各个阶段里，顶层这几项不再生效（请删掉顶层它们，或不用 stages 写单阶段任务）`
      )
    }
    // 顶层 profile/hosts/userChoice/assetId/keepTerminal 作为阶段缺省值（可被阶段覆盖）
    for (let ri = 0; ri < cur.stages!.length; ri++) {
      const raw = cur.stages![ri]
      if (!raw || typeof raw !== 'object') {
        errors.push(`任务「${cur.name}」的 stages[${ri + 1}] 不是对象`)
        continue
      }
      const rawTag = `stages[${ri + 1}]`

      // 引用另一个任务
      if (raw.task !== undefined && String(raw.task).trim()) {
        const extraKeys = Object.keys(raw as Record<string, unknown>).filter(
          (k) => k !== 'task' && REF_STAGE_KEYS.includes(k) === false && (raw as Record<string, unknown>)[k] !== undefined
        )
        if (extraKeys.length > 0) {
          errors.push(
            `任务「${cur.name}」的 ${rawTag} 引用了任务「${raw.task}」：引用阶段只能写 name / task / continueOnError（不能在引用阶段写 ${extraKeys.join(' / ')} —— 写在被引用的任务里；targets/命令等请内联写阶段）`
          )
          continue
        }
        const r = resolveRef(String(raw.task))
        if (!r.task) {
          errors.push(`任务「${cur.name}」的 ${rawTag}：${r.error}`)
          continue
        }
        const refTask = r.task
        if (chain.includes(refTask.id)) {
          errors.push(`循环引用：${[...chain, refTask.id].join(' → ')}（任务不能直接或间接调用自己）`)
          continue
        }
        if (!referenced.some((x) => x.id === refTask.id)) referenced.push({ id: refTask.id, name: refTask.name || refTask.id })
        const token = (raw.name ?? '').trim() || refTask.name || refTask.id
        const nextPrefix = prefix ? `${prefix} · ${token}` : token
        const nextContinue = inheritContinue || raw.continueOnError === true
        expand(refTask, [...chain, refTask.id], nextPrefix, nextContinue, { id: refTask.id, name: refTask.name || refTask.id }, out, false)
        continue
      }

      // 内联阶段
      const explicit = (raw.name ?? '').trim()
      const profileId = (raw.profile ?? cur.profileId ?? '').trim()
      const stageNo = out.length + 1
      const stageName = explicit
        ? prefix
          ? `${prefix} · ${explicit}`
          : explicit
        : prefix
          ? `${prefix} · 阶段 ${ri + 1}`
          : ''
      if (!profileId) {
        errors.push(`任务「${cur.name}」的 ${rawTag}${explicit ? `「${explicit}」` : ''}：没有指定档案 profile（阶段里写，或给任务顶层写个默认 profile）`)
      }
      const stage: DeployStage = {
        no: stageNo,
        name: stageName, // 空名最后统一补「阶段 N」
        profileId,
        hosts: (raw.hosts ?? cur.hosts ?? []).slice(),
        uploads: (raw.uploads ?? []).slice(),
        preCommand: (raw.preCommand ?? []).slice(),
        script: (raw.script ?? []).slice(),
        userChoice: raw.userChoice ?? cur.userChoice ?? '1',
        assetId: raw.assetId ?? cur.assetId,
        keepTerminal: raw.keepTerminal ?? cur.keepTerminal,
        continueOnError: inheritContinue || raw.continueOnError === true,
        sourceTaskId: source?.id,
        sourceTaskName: source?.name
      }
      if (stage.uploads.length === 0 && stage.preCommand.length === 0 && stage.script.length === 0) {
        warnings.push(`阶段「${stageName || `第 ${ri + 1} 个`}」没有任何命令或上传（只会连接 / 开终端，空跑）`)
      }
      out.push(stage)
    }
  }

  const out: DeployStage[] = []
  expand(task, [task.id], '', false, undefined, out, true)

  // 收尾：空名补序号；没有任何阶段 → 报错
  if (out.length === 0 && errors.length === 0) {
    errors.push(`任务「${task.name}」没有可执行的阶段（检查 stages / profile）`)
  }
  for (let i = 0; i < out.length; i++) {
    out[i].no = i + 1
    if (!out[i].name) out[i].name = `阶段 ${i + 1}`
  }
  // 阶段名重复只提示（报告里还有序号，不会混）
  const seen = new Map<string, number>()
  for (const s of out) seen.set(s.name, (seen.get(s.name) ?? 0) + 1)
  for (const [n, c] of seen) {
    if (c > 1) warnings.push(`阶段名「${n}」出现了 ${c} 次（报告里按「阶段 序号」区分，建议改成不重名）`)
  }

  return {
    taskId: task.id,
    taskName: task.name || task.id,
    staged,
    stages: out,
    errors: uniq(errors),
    warnings: uniq(warnings),
    referenced
  }
}

// ── 目标机 / 失败判定（纯函数；执行器与单测共用） ──────────────────────────

/**
 * 一个阶段实际要跑哪些目标机：
 * - 直连档案：**目标机就是档案自己那台**，忽略阶段 hosts（与旧行为一致）；
 * - 堡垒机档案：阶段 hosts。
 */
export function stageTargets(
  stage: Pick<DeployStage, 'hosts'>,
  profile: { mode?: 'direct' | 'bastion'; host: string }
): string[] {
  return profile.mode === 'direct' ? [profile.host] : stage.hosts
}

/** 阶段失败后是否该拦后续阶段：默认拦（失败即停）；只有 continueOnError=true 才继续 */
export function shouldStopAfterStage(failed: boolean, continueOnError: boolean): boolean {
  return failed && !continueOnError
}

/** 阶段是否成功：只要有一台（阶段 × 主机）不是 ok 就算失败（失败原因已折进 HostResult.error） */
export function stageSucceeded(results: Array<Pick<HostResult, 'ok'>>): boolean {
  return results.every((r) => r.ok)
}

export interface DeployFailure {
  failed: boolean
  reasons: string[]
}

/**
 * 判断一次「阶段×主机」的执行算不算失败（决定 HostResult.ok 以及是否拦后续阶段）：
 *   - 命令没等到结束标记（pending，哨兵没等到）→ 失败；
 *   - 命令退出码非 0（只对能加哨兵的命令；`sudo -i`/后台命令没有退出码，不算失败）；
 *   - 上传问题（见 judgeUploadFailure）。
 * 连接/菜单/会话层的异常由调用方 catch → 同样折成 ok=false。
 */
export function judgeDeployFailure(steps: readonly StepResult[], uploadFailure?: string): DeployFailure {
  const reasons: string[] = []
  if (uploadFailure) reasons.push(uploadFailure)
  for (const s of steps) {
    if (s.pending) {
      // 「（已中止后续步骤）」是 runCommandLines 在 pending 后补的说明行，不重复算
      if (s.command.startsWith('（已中止')) continue
      reasons.push(`命令未确认完成（没等到结束标记）：${s.command}`)
    } else if (typeof s.exitCode === 'number' && s.exitCode !== 0) {
      reasons.push(`命令退出码非 0（${s.exitCode}）：${s.command}`)
    }
  }
  return { failed: reasons.length > 0, reasons: uniq(reasons) }
}

/**
 * 上传算不算失败（纯函数）：
 *   - 上传过程报错 → 失败；
 *   - **覆盖/改名**模式下一个都没传上 / 有文件被对端拒收 → 失败（脚本会跑在不完整的文件上）；
 *   - **跳过**模式（`uploadOverwrite: skip`）下按设置跳过同名文件 → **不算失败**（那是用户选的行为）。
 */
export function judgeUploadFailure(info: {
  uploads: number
  uploaded: string[]
  skipped: string[]
  mode: string
  error?: string
}): string | undefined {
  if (info.uploads === 0) return undefined
  if (info.error) return `上传报错：${info.error}`
  if (info.mode !== 'skip' && info.skipped.length > 0) {
    return `上传未全部成功（覆盖模式=${info.mode}，未上传：${info.skipped.join('、')}）`
  }
  return undefined
}

/**
 * 「重跑这台」时筛阶段：只保留目标机里含该主机的阶段（直连档案看档案自己的 host）。
 * 返回每个阶段实际要跑的目标机（可能为空 → 该阶段不参与重跑）。
 */
export function filterPlanForHosts(
  stages: readonly DeployStage[],
  profileOf: (profileId: string) => { mode?: 'direct' | 'bastion'; host: string } | undefined,
  onlyHosts: readonly string[] | undefined
): Array<{ stage: DeployStage; targets: string[] }> {
  const want = onlyHosts && onlyHosts.length > 0 ? new Set(onlyHosts) : undefined
  const out: Array<{ stage: DeployStage; targets: string[] }> = []
  for (const stage of stages) {
    const profile = profileOf(stage.profileId)
    if (!profile) {
      // 档案不存在：留给调用方统一报错（这里按空目标处理）
      out.push({ stage, targets: [] })
      continue
    }
    const all = stageTargets(stage, profile)
    if (!want) {
      out.push({ stage, targets: all })
      continue
    }
    const picked = all.filter((h) => want.has(h))
    if (picked.length > 0) out.push({ stage, targets: picked })
  }
  return out
}
