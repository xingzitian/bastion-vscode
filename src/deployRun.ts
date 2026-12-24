/**
 * 部署任务的执行：逐台推进、进度、会话回收、结果报告，以及任务文件的增删改查命令。
 */

import * as vscode from 'vscode'
import { resolveProfile } from './profiles'
import * as fs from 'fs'
import * as path from 'path'
import { BastionTerminal, isMarkerSafe, stripAnsi } from './terminal'
import type { SharedConnection } from './connection'
import type { ConnectionProfile } from './profiles'
import { getProfiles } from './profiles'
import type { DeployTaskItem } from './deployTree'
import {
  DeployTask,
  listDeployTasks,
  createDeployTask,
  deleteDeployTaskFile,
  readDeployTaskByUri,
  resolveTerminalPolicy,
  addUploadToTaskText,
  sharedDeployReportsDir,
  migrateReportsFrom,
  type TerminalPolicy
} from './deploy'
import { findDangerousIn, describeDanger } from './core/danger'
import { getDangerRules } from './dangerConfig'
import { getHabits, resolvePrivilege } from './core/habits'
import { SHELL_STEP, resolveMenuHints, detectPrompt } from './core/menu'
import { setSlot, flashSlot, clearSlot, fmtDuration } from './status'
import { log } from './log'
import { sleep, ctx, terminals, activeIsBastion, deployProvider } from './state'
import { updateStatusBar, updateKeepTerminalSlot } from './slots'
import { ensureConnection, openSessionToHost, openTerminal } from './sessions'
import { HostResult, DeployRun, renderDeployReport, capForAi, type StepResult } from './core/deployReport'
import {
  buildDeployPlan,
  filterPlanForHosts,
  judgeDeployFailure,
  judgeUploadFailure,
  shouldStopAfterStage,
  stageTargets,
  type DeployPlan,
  type DeployStage
} from './core/deployPlan'
import { sendTextToAIChat } from './aiChat'
import { toReportView, showReportPanel, type ReportView } from './deployReportView'
import {
  registerDeploy,
  unregisterDeploy,
  aliasDeploy,
  getRunningDeploy,
  abortDeploy,
  isDeployRunning
} from './deployRunning'

// ---------------------------------------------------------------- 运行中的任务

/** 停止一个正在跑的部署任务（粒度：跑完当前这台就停） */
export function abortDeployTask(taskId: string): boolean {
  const info = getRunningDeploy(taskId)
  if (!info) return false
  if (!abortDeploy(taskId)) return false
  // 中途硬中断会把目标机留在半执行状态（文件传了一半、脚本跑了一半），
  // 比多等一台危险得多，所以粒度是「跑完当前这台」。
  log(`收到停止请求：部署任务「${info.taskName}」（跑完当前这台后停止）`)
  return true
}

/**
 * 拆出要执行的命令行：去空行、去首尾空白。
 *
 * 三种换行都要认（\n / \r\n / 裸 \r）：裸 \r 不是洁癖 —— 它会被终端当成回车，
 * 把半条命令提前提交掉；留在「一行」里反而是隐患，必须拆开。
 */
export function splitCommandLines(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

/**
 * 逐行执行命令并把**输出**带回来。
 *
 * 为什么拆成一行一行而不是整段 write：
 * 1. 只有一行一个命令，才能把「哪条命令产生了什么输出」对应起来写进报告 ——
 *    整段 write 只能看到一坨混在一起的输出，事后没法复盘。
 * 2. 哨兵标记（命令结束打个唯一标记）是按行判断安全性的：`sudo -i` 不能加标记
 *    （会变成交互式 shell，标记永远打不出来），但它下一行的 `cd /etc` 可以。
 *    所以 `sudo -i\ncd /etc` 这种常见写法，第一行走兜底、第二行能精确捕获输出。
 */
export async function runCommandLines(
  term: BastionTerminal,
  label: string,
  commands: string[],
  allowPlainSudo: boolean
): Promise<StepResult[]> {
  const out: StepResult[] = []
  for (const cmd of commands) {
    if (!cmd.trim()) continue
    const t0 = Date.now()
    if (isMarkerSafe(cmd, allowPlainSudo)) {
      // 捕获到的原始输出带 ANSI/括号粘贴等控制序列（报告里会出现 `[?2004hroot@...` 这种），
      // 报告是给人看的，先清干净再存。
      //
      // maxMs：哨兵安全的命令**只靠哨兵判定完成**（静默不再算完成，见 terminal.execDetailed），
      // 所以给足时间；15 分钟还没等到就当它卡住，别再把下一条命令塞进去。
      const output = stripAnsi(await term.exec(cmd, { maxMs: 15 * 60_000 }))
      const done = term.lastExecMarkerSeen
      // 退出码（0.4.22+）：能加哨兵的命令才有；非 0 → 这一台按失败处理（默认拦后续阶段）
      const exitCode = term.lastExitCode
      out.push({ label, command: cmd, output, captured: true, pending: !done, exitCode, ms: Date.now() - t0 })
      if (!done) {
        // 这条没确认完成 → 后面的命令绝不能继续发：会把新输入搅进还在跑的命令里
        // （真机：`sleep 10` 期间下一条命令被塞进去，报告还写"很可能没执行"）。
        out.push({
          label,
          command: '（已中止后续步骤）',
          output: '上一条命令没有确认完成（15 分钟没等到结束标记）。后面的步骤没有执行 —— 免得把命令塞进还在运行的进程里。',
          captured: true,
          pending: true,
          ms: 0
        })
        log(`「${label}」命令未确认完成，中止本机后续步骤：${cmd}`)
        break
      }
    } else {
      // 交互式命令（sudo -i / su）、后台任务、exec 换 shell：哨兵打不出来，
      // 只能写进去等一会。输出无法可靠归属，报告里会标出来让人自己去看窗口。
      log(`「${label}」这句是交互式/后台命令，输出无法可靠捕获：${cmd}`)
      await term.write(cmd + '\r')
      await sleep(1500)
      out.push({ label, command: cmd, output: '', captured: false, ms: Date.now() - t0 })
    }
  }
  return out
}

/** 部署结束后怎么处理那些会话终端（类型定义在 deploy.ts，那里也有任务级覆盖的纯函数） */
export type DeployTerminalPolicy = TerminalPolicy

export function getDeployTerminalPolicy(): DeployTerminalPolicy {
  const v = vscode.workspace.getConfiguration('bastion').get<string>('deployTerminalPolicy', 'closeSuccess')
  return v === 'keep' || v === 'closeAll' || v === 'ask' ? v : 'closeSuccess'
}

/**
 * 这次任务到底用哪个策略：**任务里写了 keepTerminal 就以任务为准**，没写才看全局设置。
 * 打一行日志说清来源，否则「为什么这次没保留终端」很难查。
 */
export function policyForTask(task: DeployTask): DeployTerminalPolicy {
  const { policy, from } = resolveTerminalPolicy(task.keepTerminal, getDeployTerminalPolicy())
  if (from === 'task') {
    log(`终端处理策略：${policy}（来自任务设置 keepTerminal=${task.keepTerminal}）`)
  }
  return policy
}

/**
 * 命令：一键开关「部署结束后保留终端窗口」。
 *
 * 为什么要有这个开关（而不是只留一个设置项）：跑完自动关窗口时，你手上就只剩一份报告；
 * 而排查问题最需要的恰恰是那个窗口里的原始输出。藏在设置里等于没有 ——
 * 底栏会常驻一格「保留终端」告诉你它是开着的，点一下就能关。
 */
export async function toggleKeepDeployTerminal(): Promise<void> {
  const cur = getDeployTerminalPolicy()
  const next: DeployTerminalPolicy = cur === 'keep' ? 'closeSuccess' : 'keep'
  await vscode.workspace.getConfiguration('bastion').update('deployTerminalPolicy', next, vscode.ConfigurationTarget.Global)
  updateKeepTerminalSlot()
  log(`部署完保留终端：${next === 'keep' ? '已开启' : '已关闭'}`)
  if (next === 'keep') {
    vscode.window.showInformationMessage(
      '已开启：部署结束后保留会话窗口（底栏会出现「保留终端」，点它可关闭）'
    )
  } else {
    vscode.window.showInformationMessage('已关闭：部署成功后会回收会话窗口（失败的仍然保留）')
  }
}

/**
 * 部署任务开跑前检查所有阶段（含引用的任务）里的高危操作。
 * 返回 true = 可以继续（没命中，或用户确认要跑）。
 *
 * 这里用「确认」而不是像 AI 那样直接拦：命令是你自己写的，你有权执行，
 * 但如果里面藏着 `rm -rf /`，至少让你先看一眼（多阶段会按阶段列出）。
 */
export async function confirmDangerousDeploy(task: DeployTask, plan?: DeployPlan): Promise<boolean> {
  const entries: Array<{ label: string; text: string }> = []
  if (plan && plan.staged) {
    for (const s of plan.stages) {
      if (s.preCommand.length > 0) {
        entries.push({ label: `阶段 ${s.no}「${s.name}」· 前置命令`, text: s.preCommand.join('\n') })
      }
      if (s.script.length > 0) {
        entries.push({ label: `阶段 ${s.no}「${s.name}」· 脚本`, text: s.script.join('\n') })
      }
    }
  } else {
    entries.push({ label: '前置命令', text: task.preCommand.join('\n') }, { label: '执行脚本', text: task.script.join('\n') })
  }
  const found = findDangerousIn(entries, getDangerRules())
  if (found.length === 0) return true

  const detail = found.map((f) => `【${f.label}】\n${describeDanger(f.hits)}`).join('\n\n')
  log(`部署任务「${task.name}」命中高危命令：\n${detail}`)
  const pick = await vscode.window.showWarningMessage(
    `部署任务「${task.name}」里有高危操作，确认要继续吗？\n\n${detail}`,
    { modal: true },
    '仍然执行'
  )
  return pick === '仍然执行'
}

// ── 多阶段执行：会话复用 + 阶段步骤 ────────────────────────────────────────

/** 一条「阶段 × 主机」的会话（同一 (档案, 主机) 跨阶段复用同一个终端/会话） */
interface StageSession {
  term: BastionTerminal
  vt: vscode.Terminal
  profile: ConnectionProfile
  direct: boolean
}

function sessionKey(profileName: string, host: string): string {
  return `${profileName}\u0000${host}`
}

function stagePolicy(stage: DeployStage): DeployTerminalPolicy {
  // 阶段的 keepTerminal 已在计划里继承任务/顶层；这里再落到全局设置
  return resolveTerminalPolicy(stage.keepTerminal, getDeployTerminalPolicy()).policy
}

/**
 * 在一条已就绪的会话上跑**一个阶段**（preCommand → uploads → script），步骤累加进 steps。
 * 返回失败原因（undefined = 成功）：
 *   - 命令没等到结束标记（pending）；
 *   - 命令退出码非 0（只有能加哨兵的命令才有退出码；sudo -i 这类交互式命令不算）；
 *   - 上传报错 / 覆盖·改名模式下有文件没传上（按设置 skip 同名不算）。
 * 连接/菜单/会话层的异常由调用方 catch（同样折算成失败）。
 */
async function runStageSteps(
  term: BastionTerminal,
  stage: DeployStage,
  allowPlainSudo: boolean,
  steps: StepResult[]
): Promise<string | undefined> {
  if (stage.preCommand.length > 0) {
    steps.push(...(await runCommandLines(term, '前置命令', stage.preCommand, allowPlainSudo)))
  }
  let uploadFailure: string | undefined
  if (stage.uploads.length > 0) {
    const up0 = Date.now()
    const { skipped, mode, error: uploadError } = await term.upload(stage.uploads)
    // 上报要诚实：以前只写「上传文件 README.md · 0.3s」，跳过时看起来像传成功了；
    // 而且不写实际模式，用户分不清「设置没生效」和「对端拒绝了覆盖」。
    const names = stage.uploads.map((p) => path.basename(p))
    const uploaded = names.filter((n) => !skipped.includes(n))
    const modeLabel = { skip: '跳过', overwrite: '覆盖', rename: '改名' }[mode]
    const lines: string[] = [`覆盖模式：${mode}（${modeLabel}${mode === 'skip' ? '' : `，rz${mode === 'overwrite' ? ' -y' : ' -E'}`}）`]
    if (uploadError) lines.push(`→ 上传报错：${uploadError}`)
    if (uploaded.length > 0) lines.push(`已上传：${uploaded.join('、')}`)
    if (skipped.length > 0) {
      lines.push(`未上传（对端没接受这次传输）：${skipped.join('、')}`)
      if (mode === 'skip') {
        lines.push('→ 远端已存在同名文件，按当前设置跳过。想覆盖就把 bastion.uploadOverwrite 设为 overwrite。')
      } else {
        lines.push(
          `→ 我方发出的是 \`rz${mode === 'overwrite' ? ' -y' : ' -E'}\`（覆盖模式=${mode}），对端没有接受。` +
            `具体原因看下面的远端输出 —— rz 自己会写「不可写 / 参数不认 / 被打断」，这三种处理方式完全不同。`
        )
      }
    }
    uploadFailure = judgeUploadFailure({ uploads: stage.uploads.length, uploaded, skipped, mode, error: uploadError })
    steps.push({
      label: skipped.length > 0 && uploaded.length === 0 ? '上传文件（全部未上传）' : '上传文件',
      command: names.join('、'),
      output: lines.join('\n'),
      captured: true,
      ms: Date.now() - up0
    })
  }
  if (stage.script.length > 0) {
    steps.push(...(await runCommandLines(term, '脚本', stage.script, allowPlainSudo)))
  }
  const judge = judgeDeployFailure(steps, uploadFailure)
  return judge.failed ? judge.reasons.join('；') : undefined
}

/**
 * 开一条阶段的会话（堡垒机：过菜单选机/选用户；直连：直接开并等 shell 提示符）。
 * 复用逻辑在调用方：已经在 sessions 里且活着就不重开（同一 (档案, 主机) 跨阶段保留 cd/sudo -i 状态）。
 */
async function openStageSession(
  conn: SharedConnection,
  profile: ConnectionProfile,
  stage: DeployStage,
  host: string
): Promise<StageSession> {
  if (profile.mode === 'direct') {
    // 直连档案：目标机就是档案自己那台（host 在这里就是 profile.host，忽略阶段 hosts）
    const opened = openTerminal(conn, profile, `${profile.username}@${profile.host}`)
    opened.vt.show()
    // 直连没有菜单，但 shell 提示符要等一下才出来（和旧 deployToDirect 一致）
    const hints = resolveMenuHints((k) => vscode.workspace.getConfiguration('bastion').get(`menuHints.${k}`))
    const mark = opened.term.markOutput()
    await opened.term.settleScreen(mark, { firstMs: SHELL_STEP.timeoutMs, quietMs: 700, maxMs: SHELL_STEP.timeoutMs + 4000 })
    if (!detectPrompt(opened.term.readSince(mark, 20), 'shellPrompt', hints)) await sleep(800)
    return { term: opened.term, vt: opened.vt, profile, direct: true }
  }
  const opened = await openSessionToHost(conn, profile, host, stage.userChoice, stage.assetId)
  return { term: opened.term, vt: opened.vt, profile, direct: false }
}

/** 批量连接：选档案 + 主机列表，一次性开多个会话（过堡垒机菜单选机/选用户） */
export async function batchConnect(): Promise<void> {
  const profiles = getProfiles(ctx)
  if (profiles.length === 0) {
    vscode.window.showWarningMessage('请先创建连接档案')
    return
  }
  const profilePick = await vscode.window.showQuickPick(
    profiles.map((p) => ({
      label: p.name,
      description: `${p.username}@${p.host} · ${p.mode === 'direct' ? '直连' : '堡垒机'}`,
      profile: p
    })),
    { placeHolder: '选择连接档案' }
  )
  if (!profilePick) return

  // 直连档案只对应一台机器，没有选机/选用户这两步：直接开一个会话就完事
  if (profilePick.profile.mode === 'direct') {
    const conn = await ensureConnection(profilePick.profile)
    if (!conn) return
    const { vt } = openTerminal(conn, profilePick.profile, `${profilePick.profile.username}@${profilePick.profile.host}`)
    vt.show()
    log(`直连档案「${profilePick.profile.name}」无需选机/选用户，已直接开会话`)
    return
  }

  const hostsText = await vscode.window.showInputBox({ prompt: '目标机器（空格或逗号分隔）', placeHolder: '10.0.0.1 10.0.0.2' })
  if (!hostsText) return
  const hosts = hostsText.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
  if (hosts.length === 0) return
  const userChoice =
    (await vscode.window.showInputBox({
      prompt: '选择用户序号（有些管理员账号输完 IP 直接进 shell，没有这一步——那就清空直接回车）',
      value: '1'
    })) ?? '1'
  const conn = await ensureConnection(profilePick.profile)
  if (!conn) return
  for (let i = 0; i < hosts.length; i++) {
    // 复用「长任务进度」槽位显示批量连接进度
    setSlot('deploy', {
      text: `$(sync~spin) 连接 ${i + 1}/${hosts.length}`,
      tooltip: `批量连接：${profilePick.profile.name}\n正在：${hosts[i]}`
    })
    await openSessionToHost(conn, profilePick.profile, hosts[i], userChoice)
    await sleep(400)
  }
  clearSlot('deploy')
  flashSlot('deploy', { text: `$(check) 已连接 ${hosts.length} 台`, tooltip: hosts.join('\n') }, 5000)
}

/**
 * 跑一个部署任务（支持多阶段 / 跨档案 / 引用任务），逐台推进并实时显示进度，最后汇总成报告。
 *
 * 执行模型（0.4.22+）：
 *   - 任务先**展开成阶段列表**（`stages` / `{ task: "..." }` 引用 / 旧单阶段任务 = 1 个隐式阶段）；
 *     **开跑前先校验所有阶段**（档案存在、堡垒机阶段有目标机、引用无环…），有错一次性报出来，不开跑；
 *   - 目标机：直连档案 = 档案自己那台（忽略阶段 hosts，跳过选机/选用户）；堡垒机档案 = 阶段 hosts，逐台过菜单；
 *   - 阶段间严格按顺序；阶段内逐台主机；同一 `(档案, 主机)` 跨阶段**复用会话**（保留 cd / sudo -i 状态）；
 *   - **某阶段有失败默认拦后续阶段**（后面全部标「未执行」）；阶段的 `continueOnError: true` 才继续；
 *   - 失败判定：连接/菜单/会话异常、命令没等到结束标记、**命令退出码非 0**、上传报错/拒收；
 *   - 停止：沿用「跑完当前这台再停」；剩下的主机 + 后续阶段标未执行；被引用任务的停止按钮会传到父任务。
 *   - 单台失败不中断本阶段其余主机（旧行为）；本阶段全部跑完后才决定是否拦后续阶段。
 */
export async function runDeployTaskCore(
  task: DeployTask,
  opts: { label?: string; openReport?: boolean; onlyHosts?: string[] } = {}
): Promise<DeployRun> {
  // ── 1) 展开阶段计划（stages / 引用 / 旧写法兼容） ──
  const profiles = getProfiles(ctx)
  const listed = listDeployTasks(ctx)
  const allTasks = [...listed.filter((t) => t.id !== task.id), task]
  const plan = buildDeployPlan(task, allTasks)
  const errors = [...plan.errors]
  for (const w of plan.warnings) log(`部署任务「${task.name}」提示：${w}`)

  // ── 2) 解析每个阶段的档案 & 目标机（**先校验全部阶段**：别跑到第 2 阶段才发现档案名写错） ──
  interface ResolvedStage {
    stage: DeployStage
    profile: ConnectionProfile
    targets: string[]
  }
  let resolved: ResolvedStage[] = []
  for (const stage of plan.stages) {
    const profile = resolveProfile(profiles, stage.profileId)
    if (!profile) {
      errors.push(`阶段 ${stage.no}「${stage.name}」：找不到连接档案「${stage.profileId}」`)
      continue
    }
    const targets = stageTargets(stage, profile)
    if (targets.length === 0) {
      errors.push(`阶段 ${stage.no}「${stage.name}」没有目标机：档案「${profile.name}」是堡垒机模式，请在阶段 hosts 里填目标机 IP`)
      continue
    }
    resolved.push({ stage, profile, targets })
  }
  // 「重跑这台」（报告面板）：只保留目标机里含该主机的阶段（直连档案看档案自己的 host）
  if (errors.length === 0 && opts.onlyHosts && opts.onlyHosts.length > 0) {
    const filtered = filterPlanForHosts(plan.stages, (id) => resolveProfile(profiles, id), opts.onlyHosts)
    const next: ResolvedStage[] = []
    for (const f of filtered) {
      if (f.targets.length === 0) continue
      const profile = resolveProfile(profiles, f.stage.profileId)
      if (profile) next.push({ stage: f.stage, profile, targets: f.targets })
    }
    resolved = next
    if (resolved.length === 0) {
      errors.push(`要重跑的主机（${opts.onlyHosts.join('、')}）不在这个任务的任何阶段目标里`)
    }
  }
  if (errors.length > 0) {
    const msg = `部署任务「${task.name}」配置有误：\n${errors.map((e) => `· ${e}`).join('\n')}`
    log(msg)
    void vscode.window.showErrorMessage(msg)
    return { task, results: [], ms: 0 }
  }

  // ── 3) 单飞锁：自己 / 被引用的任务都不能正在跑 ──
  if (isDeployRunning(task.id)) {
    vscode.window.showWarningMessage(`部署任务「${task.name}」正在执行中`)
    return { task, results: [], ms: 0 }
  }
  const refIds = plan.referenced.map((r) => r.id).filter((id) => id !== task.id)
  for (const r of plan.referenced) {
    if (r.id !== task.id && isDeployRunning(r.id)) {
      const msg = `被引用的任务「${r.name}」正在运行中 —— 不能同时被「${task.name}」调用`
      log(msg)
      vscode.window.showWarningMessage(msg)
      return { task, results: [], ms: 0 }
    }
  }

  // ── 4) 高危确认（覆盖所有阶段的 preCommand / script） ──
  if (!(await confirmDangerousDeploy(task, plan))) {
    log(`部署任务「${task.name}」被用户取消（高危操作未确认）`)
    return { task, results: [], ms: 0 }
  }

  const prefix = opts.label ? `${opts.label} ` : ''
  const t0 = Date.now()
  const results: HostResult[] = []
  const totalTargets = resolved.reduce((a, r) => a + r.targets.length, 0)
  const unit = plan.staged ? '项' : '台'
  const state = registerDeploy(task.id, task.name, totalTargets)
  // 被引用任务挂到同一份运行状态：树里显示运行中；点它的 ■ 停止 → 置同一个 abort → 父任务在下一台前停（停止传播）
  for (const id of refIds) aliasDeploy(id, state)
  deployProvider?.refresh()

  // 同一 (档案, 主机) 跨阶段复用会话：算出每个 key 最后一次出现的阶段（到那时才按策略回收终端）
  const lastUse = new Map<string, number>()
  for (let si = 0; si < resolved.length; si++) {
    for (const host of resolved[si].targets) lastUse.set(sessionKey(resolved[si].profile.name, host), si)
  }
  const sessions = new Map<string, StageSession>()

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
          ...(plan.staged ? { stageIndex: s } : {}),
          profileId: r.profile.name
        })
      }
    }
  }

  const closeSession = (key: string, sess: StageSession): void => {
    sessions.delete(key)
    try {
      sess.vt.dispose()
    } catch {
      /* ignore */
    }
  }

  /** 阶段内一台主机：开/复用会话 → 跑阶段步骤 → 按策略处理终端 */
  const runHostStage = async (si: number, host: string, conn: SharedConnection): Promise<HostResult> => {
    const { stage, profile } = resolved[si]
    const direct = profile.mode === 'direct'
    const key = sessionKey(profile.name, host)
    const t0h = Date.now()
    const base: HostResult = {
      host,
      ok: false,
      ms: 0,
      direct,
      // 旧单阶段任务不带 stageIndex（报告仍按「台」计数/旧排版）；多阶段才带（按「阶段 × 主机」计「项」）
      ...(plan.staged ? { stageIndex: si } : {}),
      profileId: profile.name
    }
    const policy = stagePolicy(stage)
    const steps: StepResult[] = []
    let sess = sessions.get(key)
    try {
      if (!sess || sess.term.isClosed || !terminals.has(sess.vt)) {
        // 没有可复用的会话（第一次出现 / 之前被关掉了 / 连接断了）→ 新开
        sess = await openStageSession(conn, profile, stage, host)
        sessions.set(key, sess)
      }
      const allowPlainSudo = resolvePrivilege(getHabits(), profile.name) === 'sudo'
      const failure = await runStageSteps(sess.term, stage, allowPlainSudo, steps)
      const ok = failure === undefined
      const res: HostResult = { ...base, ok, ms: Date.now() - t0h, steps, error: failure }

      // 终端收尾：
      //   - 这台在后续阶段还会出现 → 先留着复用（closeAll 且失败除外）；
      //   - 最后一次出现 → 与旧行为一致：成功按 closeSuccess/closeAll 回收；失败只有 closeAll 才回收（默认保留现场）。
      const isLast = lastUse.get(key) === si
      if (isLast) {
        if (ok) {
          if (policy === 'closeSuccess' || policy === 'closeAll') {
            closeSession(key, sess)
            log(`部署 ${host} 成功，已回收该会话终端`)
          }
        } else if (policy === 'closeAll') {
          closeSession(key, sess)
          log(`部署 ${host} 失败，按 closeAll 策略回收了会话终端（现场已丢失）`)
        } else {
          log(`部署 ${host} 失败，保留会话终端以便查看出错现场：${sess.vt.name}`)
        }
      } else if (!ok && policy === 'closeAll') {
        closeSession(key, sess)
        log(`部署 ${host} 阶段 ${si + 1} 失败，按 closeAll 策略回收会话终端（后面阶段若再连到它会重开）`)
      }
      return res
    } catch (e) {
      const msg = (e as Error).message
      log(`部署 ${host} 失败: ${msg}`)
      const policyC = stagePolicy(stage)
      if (sess) {
        if (policyC === 'closeAll') {
          closeSession(key, sess)
          log(`部署 ${host} 失败，按 closeAll 策略回收了会话终端（现场已丢失）`)
        } else {
          log(`部署 ${host} 失败，保留会话终端以便查看出错现场：${sess.vt.name}`)
        }
      }
      return { ...base, ok: false, ms: Date.now() - t0h, error: msg, steps }
    }
  }

  let stoppedByUser = false
  try {
    outer: for (let si = 0; si < resolved.length; si++) {
      const { stage, profile, targets } = resolved[si]
      const direct = profile.mode === 'direct'
      log(
        `阶段 ${si + 1}/${resolved.length}「${stage.name}」：档案 ${profile.name}（${direct ? '直连' : '堡垒机'}）· ${targets.length} 台`
      )
      let conn: SharedConnection | undefined
      let connTried = false
      for (let hi = 0; hi < targets.length; hi++) {
        if (state.abort) {
          log(
            `部署任务「${task.name}」已停止：阶段 ${si + 1} 还剩 ${targets.length - hi} 台、后续 ${resolved.length - si - 1} 个阶段未执行`
          )
          skipTargets(si, hi, '用户手动停止，未执行')
          stoppedByUser = true
          break outer
        }
        if (!connTried) {
          connTried = true
          // 同一档案的连接在池子里复用：同档案多阶段不会重复 MFA；不同档案各自登录一次
          conn = await ensureConnection(profile)
        }
        const host = targets[hi]
        const doneBefore = results.filter((r) => !r.skipped).length
        state.done = doneBefore
        setSlot('deploy', {
          text:
            resolved.length > 1
              ? `$(sync~spin) ${prefix}部署 ${doneBefore + 1}/${totalTargets} · 阶段 ${si + 1}/${resolved.length}`
              : `$(sync~spin) ${prefix}${direct ? '直连' : '部署'} ${doneBefore + 1}/${totalTargets}`,
          tooltip:
            `${task.name}\n阶段 ${si + 1}/${resolved.length}「${stage.name}」· 档案 ${profile.name}\n正在：${host}\n` +
            `已完成 ${results.filter((r) => r.ok).length} ${unit}成功、${results.filter((r) => !r.ok).length} ${unit}失败\n（命令面板搜「停止部署任务」可中断）`
        })
        if (!conn) {
          // 拿不到连接（取消密码/口令输入、授权弹窗被取消）→ 本阶段整阶段失败；默认拦后续
          const msg = `没有获取到档案「${profile.name}」的连接（可能取消了密码/口令输入）`
          log(`部署 ${host} 失败: ${msg}`)
          for (let k = hi; k < targets.length; k++) {
            results.push({
              host: targets[k],
              ok: false,
              ms: 0,
              error: msg,
              direct,
              ...(plan.staged ? { stageIndex: si } : {}),
              profileId: profile.name
            })
          }
          break
        }
        results.push(await runHostStage(si, host, conn))
        state.done = results.filter((r) => !r.skipped).length
      }
      // 阶段失败 → 默认拦后续阶段；阶段 continueOnError=true 才继续
      const stageResults = results.filter((r) => r.stageIndex === si && !r.skipped)
      const failed = stageResults.some((r) => !r.ok)
      if (shouldStopAfterStage(failed, stage.continueOnError)) {
        const reason = `上一阶段（阶段 ${si + 1}「${stage.name}」）失败，未执行`
        log(`部署任务「${task.name}」：${reason}`)
        if (si + 1 < resolved.length) skipTargets(si + 1, 0, reason)
        break
      }
    }
  } finally {
    unregisterDeploy(task.id)
    for (const id of refIds) unregisterDeploy(id)
    deployProvider?.refresh()
  }

  const ms = Date.now() - t0
  const okCount = results.filter((r) => r.ok).length
  const skipped = results.filter((r) => r.skipped).length
  const failed = results.length - okCount - skipped
  const allDirect = resolved.every((r) => r.profile.mode === 'direct')
  if (failed === 0 && skipped === 0) {
    flashSlot(
      'deploy',
      {
        text: `$(check) ${prefix}部署完成 ${okCount}/${results.length}`,
        tooltip:
          `${task.name}\n${plan.staged ? `${resolved.length} 个阶段 · ` : ''}总耗时 ${fmtDuration(ms)}` +
          (allDirect ? '\n（直连模式，已跳过选机/选用户）' : '')
      },
      6000
    )
  } else {
    flashSlot(
      'deploy',
      {
        text: `$(warning) ${prefix}部署 ${okCount}/${results.length}${skipped ? (stoppedByUser ? '（已停止）' : '（后续阶段未执行）') : ''}`,
        tooltip:
          `${task.name}\n失败 ${failed} ${unit}` +
          (skipped ? `、未执行 ${skipped} ${unit}` : '') +
          `：\n${results.filter((r) => !r.ok).map((r) => `  ${r.host}：${r.error}`).join('\n')}`,
        backgroundColor: new vscode.ThemeColor('statusBarItem.warningBackground')
      },
      12000
    )
  }

  // 策略为 ask：跑完让用户决定窗口留不留（报告里已经有命令输出了，但有人就是想自己去翻）
  if (resolved.some((r) => stagePolicy(r.stage) === 'ask')) await askKeepTerminals(results, sessions, unit)

  const run: DeployRun = {
    task,
    results,
    ms,
    ...(plan.staged
      ? {
          stages: resolved.map((r) => ({
            name: r.stage.name,
            profileId: r.profile.name,
            direct: r.profile.mode === 'direct',
            fromTask: r.stage.sourceTaskName,
            uploads: r.stage.uploads
          }))
        }
      : {})
  }
  if (opts.openReport !== false) await finishDeployReport([run])
  return run
}

/** 问一次要不要保留窗口，不保留就关掉成功的那些（失败的永远保留） */
async function askKeepTerminals(results: HostResult[], sessions: Map<string, StageSession>, unit: string): Promise<void> {
  // 只问成功且终端还开着的（按 (档案, 主机) 精确匹配 —— 跨档案时同一个 IP 可能有两个会话）
  const okKeys = new Set(results.filter((r) => r.ok && r.profileId).map((r) => sessionKey(r.profileId!, r.host)))
  const okEntries = [...sessions.entries()].filter(([k, s]) => okKeys.has(k) && !s.term.isClosed)
  if (okEntries.length === 0) return
  const pick = await vscode.window.showInformationMessage(
    `部署结束。要保留这 ${okEntries.length} 台机器的会话窗口吗？（报告里已记录每条命令的输出）`,
    { modal: true },
    '保留窗口',
    '关掉窗口'
  )
  if (pick !== '关掉窗口') {
    log(`按用户选择保留 ${okEntries.length} 个会话窗口`)
    return
  }
  for (const [k, sess] of okEntries) {
    sessions.delete(k)
    try {
      sess.vt.dispose()
    } catch {
      /* ignore */
    }
  }
  log(`按用户选择关掉 ${okEntries.length} 个会话窗口（${unit}）`)
}

/** 把报告写到扩展目录（不混进用户项目），返回文件路径 */
export async function writeDeployReport(markdown: string, name: string): Promise<vscode.Uri> {
  // 0.4.23：报告放共享目录 `~/.bastionshell/deploy-reports/`（桌面版与扩展看同一份）
  const dir = sharedDeployReportsDir()
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = path.join(dir, `deploy-${name}-${stamp}.md`)
  fs.writeFileSync(file, markdown, 'utf8')
  return vscode.Uri.file(file)
}

/**
 * 最近一次部署报告。
 *
 * 为什么要记它：报告写进扩展目录后，如果只靠一条几秒就消失的提示给「打开报告」按钮，
 * 用户没点到就**再也找不回来了**（报告埋在 globalStorage 里，没有任何入口）。
 * 所以记下最近一份，并提供命令/按钮随时打开。
 */
interface LastReport {
  uri: vscode.Uri
  name: string
  okCount: number
  total: number
  at: number
  /** 计数单位：旧任务「台」；多阶段任务按「阶段 × 主机」算「项」 */
  unit: '台' | '项'
}
let lastReport: LastReport | null = null

export function getLastDeployReport(): LastReport | null {
  return lastReport
}

/** 内存里最近一次的结构化结果（面板用；进程重启后从 .json 副本恢复） */
let lastView: ReportView | null = null
let lastReportPaths: { md: string; json: string } | null = null

/** 报告旁的派生文件路径：<同一目录>/<同名>.json（结构化副本，供面板跨重启恢复） */
function sidecarPaths(mdPath: string): { md: string; json: string } {
  return { md: mdPath, json: mdPath.replace(/\.md$/i, '.json') }
}

/** 打开报告面板；拿不到结构化数据就退回打开 Markdown（老行为，不会更差） */
export async function openLastDeployReport(): Promise<void> {
  if (!lastView) await restoreLastReport(ctx)
  if (lastView) {
    showReportPanel(lastView, {
      rerunHost: rerunHostFromReport,
      openMarkdown: openReportMarkdown,
      markdown: readReportMarkdown
    })
    return
  }
  await openReportMarkdown()
}

/** 打开 Markdown 原文（面板里的「打开 Markdown」按钮也走这里） */
async function openReportMarkdown(): Promise<void> {
  const uri = lastReport?.uri ?? (lastReportPaths ? vscode.Uri.file(lastReportPaths.md) : undefined)
  if (!uri) {
    void vscode.window.showInformationMessage('还没有生成过部署报告（跑一次部署任务后就有了）')
    return
  }
  try {
    await vscode.window.showTextDocument(uri, { preview: false })
  } catch (e) {
    // 报告文件可能被用户删了
    log(`打开最近部署报告失败: ${(e as Error).message}`)
    void vscode.window.showWarningMessage(`打不开报告（可能已被删除）：${uri.fsPath}`)
  }
}

/** 读报告 Markdown 文本（发给 AI 用） */
async function readReportMarkdown(): Promise<string> {
  const uri = lastReport?.uri ?? (lastReportPaths ? vscode.Uri.file(lastReportPaths.md) : undefined)
  if (!uri) return ''
  try {
    return fs.readFileSync(uri.fsPath, 'utf8')
  } catch (e) {
    log(`读取报告失败: ${(e as Error).message}`)
    return ''
  }
}

/**
 * 从报告面板重跑某一台：重读任务文件（拿最新配置），只跑这一台。
 * 直连/批量连接产生的报告没有任务文件，这时明确告诉用户跑不了。
 */
export async function rerunHostFromReport(host: string): Promise<void> {
  const uriStr = lastView?.taskUri
  if (!uriStr) {
    void vscode.window.showWarningMessage('这份报告不是部署任务产生的（没有任务文件），无法单独重跑。')
    return
  }
  const task = readDeployTaskByUri(vscode.Uri.parse(uriStr))
  if (!task) {
    void vscode.window.showErrorMessage('任务文件解析失败，无法重跑。请打开任务文件检查格式。')
    return
  }
  log(`从报告重跑单台：${host}（任务 ${task.name}）`)
  await runDeployTaskCore(task, { label: `[单台 ${host}]`, onlyHosts: [host] })
}

/**
 * 启动时恢复「最近一次报告」。
 * 以前 lastReport 只在内存里 —— 重启 VS Code 之后报告就**再也找不回来了**
 * （命令只会说「还没有生成过部署报告」），而报告正是批量部署唯一的产物。
 * 所以落一个指针文件（`~/.bastionshell/deploy-reports/last.json`）指向 .md 和 .json 副本。
 * 0.4.23 起报告目录与桌面版共享；旧版 `<globalStorage>/reports` 在共享目录还没有 last.json 时非破坏复制过来。
 */
export async function restoreLastReport(context: vscode.ExtensionContext): Promise<void> {
  try {
    migrateReportsFrom(vscode.Uri.joinPath(context.globalStorageUri, 'reports').fsPath, (m) => log(m))
  } catch (e) {
    log(`迁移旧部署报告失败: ${(e as Error).message}`)
  }
  const dir = sharedDeployReportsDir()
  const ptr = path.join(dir, 'last.json')
  try {
    if (!fs.existsSync(ptr)) return
    const info = JSON.parse(fs.readFileSync(ptr, 'utf8')) as {
      md: string
      json: string
      name?: string
      okCount?: number
      total?: number
      at?: number
      unit?: string
    }
    lastReportPaths = { md: info.md, json: info.json }
    lastReport = {
      uri: vscode.Uri.file(info.md),
      name: info.name ?? '部署',
      okCount: info.okCount ?? 0,
      total: info.total ?? 0,
      at: info.at ?? 0,
      unit: info.unit === '项' ? '项' : '台'
    }
    if (info.json && fs.existsSync(info.json)) {
      // ⚠️ 这份 sidecar 里装着**每条命令、每台机器的输出**，几 MB 很正常。
      //    这个函数跑在 `activate()` 里 —— 同步读 + JSON.parse 会把"第一个命令"
      //    （也就是用户感觉到的冷启动）明显拖慢。所以改成异步、后台填。
      void fs.promises
        .readFile(info.json, 'utf8')
        .then((text) => {
          lastView = JSON.parse(text) as ReportView
        })
        .catch((e) => log(`读取部署报告副本失败：${(e as Error).message}`))
    }
    log(`已恢复最近一次部署报告：${info.md}`)
  } catch (e) {
    log(`恢复最近部署报告失败: ${(e as Error).message}`)
  }
}

/**
 * 写报告文件，并决定怎么呈现：
 * 有失败 → 直接打开报告（要看失败原因）；全成功 → 只弹一条带「打开报告」按钮的提示，不打断。
 * 无论哪种，都把路径写进日志，并记成「最近一次报告」供随时回看。
 */
export async function finishDeployReport(runs: DeployRun[]): Promise<void> {
  if (runs.length === 0 || runs.every((r) => r.results.length === 0)) return
  const { markdown, okCount, total } = renderDeployReport(runs)
  // 计数单位：旧任务「台」；多阶段任务按「阶段 × 主机」算「项」
  const unit: '台' | '项' = runs.some((r) => (r.stages?.length ?? 0) > 0) ? '项' : '台'
  let file: vscode.Uri
  try {
    file = await writeDeployReport(markdown, runs.length === 1 ? runs[0].task.name || 'task' : 'batch')
  } catch (e) {
    log(`写部署报告失败: ${(e as Error).message}`)
    vscode.window.showWarningMessage(`部署结束（${okCount}/${total} ${unit}成功），但报告写入失败：${(e as Error).message}`)
    return
  }
  lastReport = { uri: file, name: runs.map((r) => r.task.name).join('、'), okCount, total, at: Date.now(), unit }
  // 结构化副本（.json）：面板重启后还能打开；再落一个指针文件指向这两份
  try {
    const paths = sidecarPaths(file.fsPath)
    lastReportPaths = paths
    // 报告视图只依赖窄类型（DeployReportTask）；要 uri 时显式回到宿主类型（它带 vscode.Uri）
    lastView = toReportView(
      runs,
      runs.length === 1 ? (runs[0].task as DeployTask).uri?.toString() : undefined
    )
    fs.writeFileSync(paths.json, JSON.stringify(lastView, null, 2), 'utf8')
    const ptr = path.join(sharedDeployReportsDir(), 'last.json')
    fs.writeFileSync(
      ptr,
      JSON.stringify({ md: paths.md, json: paths.json, name: lastReport.name, okCount, total, at: lastReport.at, unit }, null, 2),
      'utf8'
    )
  } catch (e) {
    // 写副本失败不影响主流程（Markdown 报告已经写好了）
    log(`写报告副本失败（面板可能无法跨重启恢复）: ${(e as Error).message}`)
  }
  // 路径也写进日志：万一提示错过了，日志里还能找到文件
  // （总览面板也会显示「最近一次部署」，它自己会读到 lastReport，所以这里不需要反向通知 ——
  //   反向 import overview 会形成 deployRun ↔ overview 循环依赖）
  log(`部署报告已保存：${file.fsPath}（可在命令面板搜「打开最近一次部署报告」再打开）`)

  if (okCount === total) {
    const pick = await vscode.window.showInformationMessage(
      `部署完成：${okCount}/${total} ${unit}成功`,
      '打开报告',
      '保留窗口'
    )
    if (pick === '打开报告') await openLastDeployReport()
  } else {
    // 有失败时给「发给 AI」：报告里每条命令的输出都在，正好让 AI 直接分析失败原因
    const pick = await vscode.window.showWarningMessage(
      `部署结束：${okCount}/${total} ${unit}成功，${total - okCount} ${unit}失败（已打开报告）`,
      '发给 AI 分析'
    )
    await openLastDeployReport()
    if (pick === '发给 AI 分析') await sendLastReportToAI()
  }
}

/** 命令：把最近一次部署报告发给 AI 分析（失败原因、下一步怎么办） */
export async function sendLastReportToAI(): Promise<void> {
  if (!lastReport) {
    vscode.window.showInformationMessage('还没有生成过部署报告（跑一次部署任务后就有了）')
    return
  }
  let text: string
  try {
    const raw = fs.readFileSync(lastReport.uri.fsPath, 'utf8')
    const capped = capForAi(raw)
    text = capped.text
    if (capped.omitted > 0) {
      // 只让 AI 知道被截断是不够的：用户以为整份都发出去了，而切掉的可能是失败那台
      log(`报告过长，发给 AI 前截断：省略 ${capped.omitted} 字符（原文 ${raw.length}）`)
      void vscode.window.showInformationMessage(
        `报告较长（${raw.length} 字符），已截断到 ${capForAi(raw).text.length} 字符再发给 AI —— 后面的内容没发出去。`
      )
    }
  } catch (e) {
    log(`读取最近部署报告失败: ${(e as Error).message}`)
    vscode.window.showWarningMessage(`读不到报告文件（可能已被删除）：${lastReport.uri.fsPath}`)
    return
  }
  await sendTextToAIChat(
    text,
    `以下是我刚才那次部署的报告（${lastReport.name}，${lastReport.okCount}/${lastReport.total} ${lastReport.unit}成功）。` +
      `请帮我分析失败原因，并给出下一步该怎么排查：`
  )
}

export function runDeployTask(item?: DeployTaskItem): void {
  if (!item?.task?.uri) return
  // 运行前重读文件，避免编辑后用到过期数据
  const fresh = readDeployTaskByUri(item.task.uri)
  if (!fresh) {
    vscode.window.showErrorMessage(`任务「${item.task.name}」JSON 解析失败，请检查文件格式`)
    return
  }
  void runDeployTaskCore(fresh)
}

/** 命令：停止一个正在跑的部署任务（树上的 ■ 按钮 / 命令面板） */
export function stopDeployTask(item?: DeployTaskItem): void {
  const task = item?.task
  if (!task) return
  if (!abortDeployTask(task.id)) {
    vscode.window.showInformationMessage(`任务「${task.name}」当前没有在运行`)
    return
  }
  // 被引用任务与父任务共享运行状态：点被引用任务的 ■ 时，提示里说清实际在停的是哪个任务
  const running = getRunningDeploy(task.id)
  const shown = running?.taskName && running.taskName !== task.name ? `${running.taskName}（含引用的「${task.name}」）` : task.name
  vscode.window.setStatusBarMessage(`$(debug-stop) 正在停止「${shown}」（跑完当前这台后停下）`, 5000)
}

/** 批量执行：勾选多个任务逐个跑，最后出一份合并报告 */
export async function batchRunDeployTasks(): Promise<void> {
  const tasks = listDeployTasks(ctx)
  if (tasks.length === 0) {
    vscode.window.showWarningMessage('还没有部署任务，请先新建')
    return
  }
  const picks = await vscode.window.showQuickPick(
    tasks.map((t) => {
      const p = resolveProfile(getProfiles(ctx), t.profileId)
      const where = p?.mode === 'direct' ? '直连 · 1 台' : `${t.hosts.length} 台`
      return { label: t.name || '（未命名）', description: `${t.profileId || '（未填档案）'} · ${where}`, task: t }
    }),
    { canPickMany: true, placeHolder: '勾选要批量执行的任务' }
  )
  if (!picks || picks.length === 0) return
  const runs: DeployRun[] = []
  for (let i = 0; i < picks.length; i++) {
    runs.push(await runDeployTaskCore(picks[i].task, { label: `[${i + 1}/${picks.length}]`, openReport: false }))
  }
  await finishDeployReport(runs)
}

/** 新建任务：生成 JSON 模板文件并打开编辑器，自由编辑 */
export async function addDeployTask(): Promise<void> {
  const profiles = getProfiles(ctx)
  let profileName = ''
  if (profiles.length === 1) {
    profileName = profiles[0].name
  } else if (profiles.length > 1) {
    const pick = await vscode.window.showQuickPick(
      profiles.map((p) => ({ label: p.name, description: `${p.username}@${p.host}`, profile: p })),
      { placeHolder: '选择堡垒机档案（之后可在 JSON 里改 profile 字段）' }
    )
    profileName = pick?.profile?.name ?? ''
  }
  const uri = createDeployTask(ctx, profileName)
  deployProvider.refresh()
  await vscode.window.showTextDocument(uri)
}

/** 单击树节点：打开 JSON 文件编辑 */
export async function openDeployTask(item?: DeployTaskItem): Promise<void> {
  if (!item?.task?.uri) return
  await vscode.window.showTextDocument(item.task.uri)
}

export async function deleteDeployTask(item?: DeployTaskItem): Promise<void> {
  if (!item?.task) return
  const confirm = await vscode.window.showWarningMessage(`删除部署任务「${item.task.name}」？`, { modal: true }, '删除')
  if (confirm !== '删除') return
  deleteDeployTaskFile(ctx, item.task)
  deployProvider.refresh()
}

/** 右键文件 → 加入部署任务（往 JSON 文件的 uploads 数组追加绝对路径） */
export async function addFileToDeployTask(uri?: vscode.Uri): Promise<void> {
  if (!uri) return
  const tasks = listDeployTasks(ctx)
  if (tasks.length === 0) {
    vscode.window.showWarningMessage('还没有部署任务，请先在「部署任务」视图新建')
    return
  }
  const pick = await vscode.window.showQuickPick(
    tasks.map((t) => ({ label: t.name || '（未命名）', description: `${t.profileId} · ${t.hosts.length} 台`, task: t })),
    { placeHolder: '添加到哪个部署任务' }
  )
  if (!pick) return
  try {
    const text = fs.readFileSync(pick.task.uri.fsPath, 'utf8')
    let target = addUploadToTaskText(text, uri.fsPath)
    if (target.ok && target.choices) {
      // 多阶段任务：问加到哪个内联阶段（引用阶段不能加，去被引用的任务里加）
      const stagePick = await vscode.window.showQuickPick(
        target.choices.map((c) => ({ label: c.label, description: c.description, index: c.index })),
        { placeHolder: `加到「${pick.task.name}」的哪个阶段？` }
      )
      if (!stagePick) return
      target = addUploadToTaskText(text, uri.fsPath, stagePick.index)
    }
    if (!target.ok || target.text === undefined) {
      vscode.window.showErrorMessage(target.error ?? '修改任务文件失败')
      return
    }
    // 用 jsonc-parser 的 modify/applyEdits 只改 uploads，保留文件里的中文注释和格式
    fs.writeFileSync(pick.task.uri.fsPath, target.text, 'utf8')
    deployProvider.refresh()
    const base = uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath
    vscode.window.showInformationMessage(`已把 ${base} 加入任务「${pick.task.name}」的 ${target.target}`)
  } catch (e) {
    vscode.window.showErrorMessage(`修改任务文件失败: ${(e as Error).message}`)
    return
  }
}

// ---- 快捷命令 ----

