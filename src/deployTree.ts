import * as vscode from 'vscode'
import type { DeployTask } from './deploy'
import { getRunningDeploy, type RunningInfo } from './deployRunning'
import { buildDeployPlan, stageTargets, type DeployPlan } from './core/deployPlan'
import { resolveProfile, type ConnectionProfile } from './profiles'

/**
 * 部署任务树。
 *
 * 运行中的任务会：
 * - 把图标换成旋转的同步符号（一眼看出哪个在跑）
 * - description 里带上进度（3/8 台）
 * - contextValue 变成 deployTaskRunning → 行内按钮从 ▶ 变成 ■
 *
 * 0.4.22 起支持多阶段 / 跨档案 / 引用任务：description 显示「2 阶段 · 3 台次」，
 * tooltip 列出每个阶段的档案与目标机；配置有问题（循环引用、阶段档案写错…）会标 ⚠️ 并把原因写进 tooltip。
 *
 * 这里通过 getRunningDeploy 回调读运行时状态，而不是直接 import deployRun ——
 * 后者会拉进整个执行链路（终端、SSH、会话），树视图不该依赖那些。
 */
export class DeployTaskItem extends vscode.TreeItem {
  constructor(
    public readonly task: DeployTask,
    private readonly loadRunning: (taskId: string) => RunningInfo | undefined,
    private readonly plan?: DeployPlan,
    private readonly profiles: ConnectionProfile[] = []
  ) {
    super(task.name || '（未命名）', vscode.TreeItemCollapsibleState.None)
    const run = loadRunning(task.id)
    const staged = plan?.staged === true
    const stages = plan?.stages ?? []
    const errors = [...(plan?.errors ?? [])]
    const warnings = plan?.warnings ?? []

    // 每个阶段实际要跑几台（直连档案 = 1 台，目标机就是档案自己那台）；
    // 顺手把「档案不存在 / 堡垒机阶段没填目标机」也标成配置错误 —— 与开跑前的校验保持同一套口径，
    // 别等用户点了 ▶ 才弹错。
    let totalTargets = 0
    let targetsKnown = true
    if (staged) {
      for (const s of stages) {
        const p = resolveProfile(this.profiles, s.profileId)
        if (!p) {
          targetsKnown = false
          const msg = `阶段 ${s.no}「${s.name}」：找不到连接档案「${s.profileId || '（未填）'}」`
          if (!errors.includes(msg)) errors.push(msg)
          continue
        }
        const t = stageTargets(s, p)
        if (p.mode !== 'direct' && t.length === 0) {
          const msg = `阶段 ${s.no}「${s.name}」没有目标机：档案「${p.name}」是堡垒机模式，请在阶段 hosts 里填目标机 IP`
          if (!errors.includes(msg)) errors.push(msg)
        }
        totalTargets += t.length
      }
    }

    const legacyTargets = task.hosts.length > 0 ? `${task.hosts.length} 台` : '（未填目标机）'
    let base = task.profileId ? `${task.profileId} · ${legacyTargets}` : legacyTargets
    if (staged) {
      const count = targetsKnown ? `${totalTargets} 台次` : '目标机待定'
      base = `${errors.length > 0 ? '⚠️ 配置有误 · ' : ''}${stages.length} 阶段 · ${count}`
      if (errors.length === 0 && stages.length > 0) {
        const profs = [...new Set(stages.map((s) => s.profileId))].filter(Boolean)
        if (profs.length > 1) base += ` · ${profs.join(' → ')}`
      }
    }
    this.description = run ? `运行中 ${run.done}/${run.total} · ${base}` : base

    const stageLines: string[] = []
    if (staged) {
      for (const s of stages) {
        const p = resolveProfile(this.profiles, s.profileId)
        const where = p
          ? p.mode === 'direct'
            ? '直连（目标机就是档案本身）'
            : `${stageTargets(s, p).length} 台${stageTargets(s, p).length ? `（${stageTargets(s, p).join('、')}）` : '（未填目标机）'}`
          : '档案缺失'
        const up = s.uploads.length > 0 ? `；上传：${s.uploads.map((x) => x.split(/[\\/]/).pop()).join('、')}` : ''
        const cont = s.continueOnError ? '；失败继续' : ''
        const from = s.sourceTaskName ? `；来自任务「${s.sourceTaskName}」` : ''
        stageLines.push(`- 阶段 ${s.no}/${stages.length}「${s.name}」：档案 \`${s.profileId || '（未填）'}\` · ${where}${up}${cont}${from}`)
      }
    }

    this.tooltip = new vscode.MarkdownString(
      [
        // 第一行就把「点一下会发生什么」说清楚 ——
        // 各视图的单击语义本来就不一样（档案=连接、快捷命令=发送、任务=打开文件），
        // 与其偷偷改成语义统一（改错会误触发部署），不如把差异写在最显眼的地方。
        run ? `**单击：打开任务文件编辑**（正在运行中；点行尾 ■ 停止）` : `**单击：打开任务文件编辑**（点行尾 ▶ 运行）`,
        '',
        `**${task.name || '（未命名）'}**`,
        '',
        ...(staged
          ? [`- 类型：**多阶段任务**（${stages.length} 个阶段${plan?.referenced.length ? `，引用 ${plan.referenced.length} 个任务` : ''}）`, ...stageLines]
          : [
              `- 档案：\`${task.profileId || '（未填）'}\``,
              `- 目标机：${task.hosts.length > 0 ? task.hosts.join('、') : '_（直连档案不用填；堡垒机档案必须填）_'}`,
              `- 选用户序号：${task.userChoice === '' ? '_（不选用户）_' : task.userChoice}`,
              task.uploads.length > 0 ? `- 上传：${task.uploads.map((p) => p.split(/[\\/]/).pop()).join('、')}` : ''
            ]),
        ...(errors.length > 0 ? ['', '**⚠️ 配置有误（开跑前会报出来）**', ...errors.map((e) => `- ${e}`)] : []),
        ...(warnings.length > 0 ? ['', '提示：', ...warnings.map((w) => `- ${w}`)] : []),
        run ? `- **运行中**：已完成 ${run.done}/${run.total} 台次` : '',
        '',
        staged
          ? '同一 (档案, 主机) 在多个阶段出现时复用同一个会话；阶段失败默认拦后续阶段（阶段写 continueOnError 可继续）。'
          : '',
        run ? '右键可：停止 / 打开编辑 / 删除' : '右键可：运行 / 打开编辑 / 删除',
        '',
        `\`${task.uri.fsPath}\``
      ]
        .filter(Boolean)
        .join('\n')
    )

    this.contextValue = run ? 'deployTaskRunning' : 'deployTask'
    this.iconPath = new vscode.ThemeIcon(run ? 'sync~spin' : 'json')
    // 单击 = 打开 JSON 文件编辑；运行/停止走行内按钮和右键菜单
    this.command = { command: 'bastion.openDeployTask', title: '打开编辑', arguments: [this] }
  }
}

export class DeployTasksProvider implements vscode.TreeDataProvider<DeployTaskItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<DeployTaskItem | undefined>()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  constructor(
    private readonly loadTasks: () => DeployTask[],
    /** 档案列表（只用于把直连/堡垒机的目标机算准；不传也能显示，只是台次可能不准） */
    private readonly loadProfiles: () => ConnectionProfile[] = () => []
  ) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined)
  }

  getTreeItem(e: DeployTaskItem): vscode.TreeItem {
    return e
  }

  getChildren(): DeployTaskItem[] {
    const tasks = this.loadTasks()
    const profiles = this.loadProfiles()
    return tasks.map((t) => new DeployTaskItem(t, getRunningDeploy, buildDeployPlan(t, tasks), profiles))
  }
}
