/**
 * 性能监控（底栏）：对**直连 Linux 会话**定时读 /proc，画成文本折线放在状态栏。
 *
 * 为什么只在底栏：VS Code 状态栏只能放「文字 + codicon」，放不了图片/SVG，
 * 所以「折线图」用 8 级方块字符（▁▂▃▄▅▆▇█）画最近 N 个采样点；详情（负载/网络/磁盘/每核）
 * 放在悬停 tooltip 与点击后的 QuickPick 里（不另开 webview）。
 *
 * 采样走 `SharedConnection.execReadOnly`（独立 exec 通道、同一条已认证连接）：
 * 不占 PTY、不碰终端，不会打断用户或 AI 正在跑的命令；只对**直连**会话有效
 * （堡垒机会话的 exec 落在堡垒机上，不是菜单选的目标机 → 不显示）。
 */
import * as vscode from 'vscode'
import { log } from './log'
import { activeSession, terminals } from './state'
import { clearSlot, setSlot } from './status'
import { isStatusSlotEnabled } from './slots'
import {
  MONITOR_COMMAND,
  computeMetrics,
  formatPct,
  formatRate,
  formatShortBytes,
  parseMonitorOutput,
  sparkline,
  type MonitorMetrics,
  type SysSnapshot
} from './core/sysMonitor'
import type { SharedConnection } from './connection'

/** 折线保留的采样点数（2 秒间隔 ≈ 60 秒） */
const HISTORY_MAX = 30
/** CPU 折线在底栏显示几个点（状态栏地方小） */
const SPARK_WIDTH = 10
/** 采样失败几次后认为这个会话采不了（避免每 2 秒敲一次） */
const MAX_FAILURES = 3

interface TargetMeta {
  /** 档案名 */
  name: string
  /** 终端标签名 */
  terminal: string
  host: string
  user: string
}

let timer: NodeJS.Timeout | undefined
let timerMs = 0
let sampling = false
let paused = false

let targetConn: SharedConnection | undefined
let targetMeta: TargetMeta | undefined
let prev: SysSnapshot | null = null
let metrics: MonitorMetrics | null = null
let cpuHistory: number[] = []
let memHistory: number[] = []
let samples = 0
let failures = 0
/** 明确采不了的会话（非 Linux / 连续失败）→ 原因；不再尝试 */
const unsupported = new WeakMap<object, string>()

function enabled(): boolean {
  return vscode.workspace.getConfiguration('bastion').get<boolean>('monitor.enabled', true) !== false
}

function intervalMs(): number {
  const raw = vscode.workspace.getConfiguration('bastion').get<number>('monitor.interval', 2000)
  const n = Number(raw)
  if (!Number.isFinite(n)) return 2000
  return Math.max(1000, Math.min(10000, Math.round(n)))
}

function flags(): { show: boolean } {
  return { show: isStatusSlotEnabled('monitor') }
}

function clearSlotsOnly(): void {
  clearSlot('monitor')
  clearSlot('monitorMem')
}

function resetTargetData(): void {
  prev = null
  metrics = null
  cpuHistory = []
  memHistory = []
  samples = 0
  failures = 0
}

function clearMonitor(): void {
  clearSlotsOnly()
  targetConn = undefined
  targetMeta = undefined
  resetTargetData()
}

function colorFor(pct: number | undefined, warnAt: number, errorAt: number): vscode.ThemeColor | undefined {
  if (typeof pct !== 'number') return undefined
  if (pct >= errorAt) return new vscode.ThemeColor('statusBarItem.errorForeground')
  if (pct >= warnAt) return new vscode.ThemeColor('statusBarItem.warningForeground')
  return undefined
}

function buildTooltip(m: MonitorMetrics): vscode.MarkdownString {
  const md = new vscode.MarkdownString()
  const who = targetMeta ? `\`${targetMeta.user}@${targetMeta.host}\`（${targetMeta.name}）` : ''
  md.appendMarkdown(`**性能监控** · ${who} · 直连 Linux\n\n`)
  if (m.cpuPct === undefined) {
    md.appendMarkdown('CPU：采样中…\n\n')
  } else {
    md.appendMarkdown(`CPU：**${m.cpuPct.toFixed(1)}%**（${m.coreCount} 核）\n\n`)
    md.appendMarkdown(`\`${sparkline(cpuHistory, HISTORY_MAX)}\`（最近 ${Math.min(cpuHistory.length, HISTORY_MAX)} 次采样）\n\n`)
  }
  md.appendMarkdown(
    `内存：**${formatShortBytes(m.memUsed)} / ${formatShortBytes(m.memTotal)}（${formatPct(m.memPct)}）**` +
      (m.swapTotal > 0 ? ` · Swap ${formatShortBytes(m.swapUsed)} / ${formatShortBytes(m.swapTotal)}` : '') +
      '\n\n'
  )
  md.appendMarkdown(`负载：${m.load.map((x) => x.toFixed(2)).join(' / ')}\n\n`)
  if (m.netRxPerSec !== undefined) {
    md.appendMarkdown(
      `网络：↓ ${formatRate(m.netRxPerSec)} · ↑ ${formatRate(m.netTxPerSec ?? 0)}${m.netIface ? `（${m.netIface}，不含 lo）` : ''}\n\n`
    )
  } else {
    md.appendMarkdown('网络：采样中…\n\n')
  }
  if (m.disk) {
    md.appendMarkdown(
      `磁盘 /：**${m.disk.usedPct}%**（${formatShortBytes(m.disk.used)} / ${formatShortBytes(m.disk.total)}）\n\n`
    )
  }
  md.appendMarkdown('_点击：查看详情 / 暂停 / 采样间隔_')
  return md
}

function render(m: MonitorMetrics): void {
  if (!flags().show) {
    clearSlotsOnly()
    return
  }
  const tip = buildTooltip(m)
  const cpuPct = formatPct(m.cpuPct)
  const spark = sparkline(cpuHistory, SPARK_WIDTH)
  setSlot('monitor', {
    text: `$(pulse) CPU ${cpuPct} ${spark}`,
    tooltip: tip,
    command: 'bastion.monitorDetails',
    color: colorFor(m.cpuPct, 70, 85)
  })
  setSlot('monitorMem', {
    text: `$(server) 内存 ${formatPct(m.memPct)} ${formatShortBytes(m.memUsed)}/${formatShortBytes(m.memTotal)}`,
    tooltip: tip,
    command: 'bastion.monitorDetails',
    color: colorFor(m.memPct, 80, 90)
  })
}

function renderPaused(): void {
  if (!flags().show) {
    clearSlotsOnly()
    return
  }
  clearSlot('monitorMem')
  setSlot('monitor', {
    text: '$(debug-pause) 监控已暂停',
    tooltip: new vscode.MarkdownString('**性能监控已暂停** —— 点击继续或查看详情'),
    command: 'bastion.monitorDetails'
  })
}

/** 当前该监控哪个会话：活动（或最近）会话，且必须是**直连**、已认证 */
function pickTarget(): { vt: vscode.Terminal; term: NonNullable<ReturnType<typeof activeSession>>['term'] } | undefined {
  const a = activeSession()
  if (!a) return undefined
  if (a.term.profile.mode !== 'direct') return undefined
  if (!a.term.conn.isAlive || !(a.term.conn.connectedAt > 0)) return undefined
  return a
}

function syncTarget(term: NonNullable<ReturnType<typeof activeSession>>['term'], vt: vscode.Terminal): void {
  if (targetConn !== term.conn) {
    targetConn = term.conn
    resetTargetData()
  }
  targetMeta = {
    name: term.profile.name,
    terminal: vt.name.replace(/^#\d+\s*/, ''),
    host: term.profile.host,
    user: term.profile.username
  }
}

function handleFailure(reason: string): void {
  failures += 1
  if (failures === 1) log(`性能监控采样失败：${reason}`)
  if (failures >= MAX_FAILURES && targetMeta && targetConn) {
    // 标记这条连接（按当前活动会话的 term 记；用连接对象做 key 的最稳做法是记在 term 上）
    const a = activeSession()
    if (a && a.term.conn === targetConn) {
      unsupported.set(a.term, reason)
      log(`性能监控：会话「${targetMeta.name}」连续 ${MAX_FAILURES} 次采样失败（${reason}），本会话不再尝试`)
      clearSlotsOnly()
    }
  }
}

async function tick(): Promise<void> {
  if (!enabled()) return
  const a = pickTarget()
  if (!a) {
    clearMonitor()
    return
  }
  const { vt, term } = a
  syncTarget(term, vt)
  if (!flags().show) {
    clearSlotsOnly()
    return
  }
  if (paused) {
    renderPaused()
    return
  }
  const blocked = unsupported.get(term)
  if (blocked) {
    clearSlotsOnly()
    return
  }
  if (sampling) return
  sampling = true
  try {
    const r = await term.conn.execReadOnly(MONITOR_COMMAND, 4500)
    // 采样期间会话可能被关 / 换了目标：只在它还活着时继续
    if (!terminals.has(vt) || !term.conn.isAlive) return
    if (r.exitCode === 3 || /(^|\n)::nosys[ \t]*(\n|$)/.test(r.output)) {
      unsupported.set(term, '非 Linux（没有 /proc）')
      log(`性能监控：会话「${term.profile.name}」不是 Linux，不显示监控`)
      clearSlotsOnly()
      return
    }
    const snap = parseMonitorOutput(r.output)
    if (!snap) {
      handleFailure(r.error ?? `采样输出解析失败（退出码 ${r.exitCode ?? '?'}）`)
      return
    }
    failures = 0
    const m = computeMetrics(prev, snap)
    prev = snap
    metrics = m
    samples += 1
    if (m.cpuPct !== undefined) {
      cpuHistory.push(m.cpuPct)
      if (cpuHistory.length > HISTORY_MAX) cpuHistory.splice(0, cpuHistory.length - HISTORY_MAX)
    }
    memHistory.push(m.memPct)
    if (memHistory.length > HISTORY_MAX) memHistory.splice(0, memHistory.length - HISTORY_MAX)
    render(m)
  } catch (e) {
    if (term.conn.isAlive) handleFailure((e as Error).message)
  } finally {
    sampling = false
  }
}

function stopTimer(): void {
  if (timer) {
    clearInterval(timer)
    timer = undefined
    timerMs = 0
  }
}

function startTimer(): void {
  stopTimer()
  if (!enabled()) return
  timerMs = intervalMs()
  timer = setInterval(() => {
    void tick()
  }, timerMs)
  // 不阻止进程退出（测试里 activate 之后没 dispose 也不会挂住）
  timer.unref?.()
}

/** 启动监控（扩展激活时调用）；返回的 Disposable 负责停定时器与清槽位 */
export function initMonitor(): vscode.Disposable {
  const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('bastion.monitor.enabled') || e.affectsConfiguration('bastion.monitor.interval')) {
      if (!enabled()) {
        stopTimer()
        clearMonitor()
        return
      }
      paused = false
      startTimer()
      return
    }
    if (e.affectsConfiguration('bastion.statusBarItems')) {
      if (!enabled()) {
        clearSlotsOnly()
        return
      }
      if (paused) renderPaused()
      else if (metrics && pickTarget()) render(metrics)
      else clearSlotsOnly()
    }
  })
  startTimer()
  return {
    dispose(): void {
      stopTimer()
      clearMonitor()
      cfgSub.dispose()
    }
  }
}

interface DetailItem extends vscode.QuickPickItem {
  action?: 'pause' | 'resume' | 'settings'
}

/**
 * 命令：性能监控详情（点底栏 CPU/内存那两格也会进这里）。
 * 原生 QuickPick：指标明细 + 暂停/继续 + 采样间隔入口 —— 不另开 webview。
 */
export async function monitorDetails(): Promise<void> {
  const a = pickTarget()
  const items: DetailItem[] = []
  if (a) {
    if (paused) items.push({ label: '$(play) 继续监控', action: 'resume' })
    else items.push({ label: '$(debug-pause) 暂停监控', action: 'pause' })
  }
  if (a && metrics) {
    const m = metrics
    items.push(
      {
        label: '$(pulse) CPU',
        description: m.cpuPct === undefined ? '采样中…' : `${m.cpuPct.toFixed(1)}%（${m.coreCount} 核）`,
        detail: m.cpuCorePct && m.cpuCorePct.length > 0 ? `每核：${m.cpuCorePct.map((v, i) => `cpu${i} ${v.toFixed(0)}%`).join(' · ')}` : undefined
      },
      {
        label: '$(server) 内存',
        description: `${formatShortBytes(m.memUsed)} / ${formatShortBytes(m.memTotal)}（${formatPct(m.memPct)}）`,
        detail: m.swapTotal > 0 ? `Swap ${formatShortBytes(m.swapUsed)} / ${formatShortBytes(m.swapTotal)}` : undefined
      },
      { label: '$(graph) 负载', description: m.load.map((x) => x.toFixed(2)).join(' / ') },
      {
        label: '$(cloud) 网络',
        description:
          m.netRxPerSec !== undefined
            ? `↓ ${formatRate(m.netRxPerSec)} · ↑ ${formatRate(m.netTxPerSec ?? 0)}`
            : '采样中…',
        detail: m.netIface ? `${m.netIface}（界面里流量最大的那块非 lo 网卡）` : undefined
      },
      ...(m.disk
        ? [
            {
              label: '$(database) 磁盘 /',
              description: `${m.disk.usedPct}%（${formatShortBytes(m.disk.used)} / ${formatShortBytes(m.disk.total)}）`
            }
          ]
        : []),
      {
        label: '$(watch) 会话',
        description: targetMeta ? `${targetMeta.user}@${targetMeta.host} · ${targetMeta.name}` : '—',
        detail: `已采样 ${samples} 次 · 每 ${(timerMs || intervalMs()) / 1000} 秒 · 最近 CPU 折线 ${sparkline(cpuHistory, HISTORY_MAX)}`
      }
    )
  } else if (a) {
    items.push({ label: '$(pulse) CPU', description: '第一次采样中，稍等 2 秒再点' })
  } else {
    items.push({
      label: '$(info) 没有可监控的会话',
      description: '只对「直连」且已连上的 Linux 会话生效',
      detail: '堡垒机会话暂不支持；先连一台直连 Linux 机器'
    })
  }
  items.push({
    label: '$(gear) 采样间隔 / 监控开关…',
    description: `当前每 ${(timerMs || intervalMs()) / 1000} 秒`,
    action: 'settings'
  })
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '性能监控详情（点击底部「CPU / 内存」两格也会到这里）', title: '性能监控' })
  if (!picked) return
  if (picked.action === 'pause') {
    paused = true
    renderPaused()
    return
  }
  if (picked.action === 'resume') {
    paused = false
    void tick()
    return
  }
  if (picked.action === 'settings') {
    void vscode.commands.executeCommand('workbench.action.openSettings', 'bastion.monitor')
  }
}
