/**
 * 直连 Linux 会话的性能监控（读完 /proc 后解析 + 差值计算）—— 不 import vscode，可单测。
 *
 * 数据来源：一条固定只读命令（`MONITOR_COMMAND`）在**独立 exec 通道**里跑（不占 PTY、不碰终端），
 * 输出用 `::stat` / `::meminfo` / … 分节。这样不依赖 awk/python，BusyBox 也能跑。
 *
 * 指标：CPU%（两次采样差值）、每核（详情里）、内存/Swap、负载、网络 rx/tx 速率（不含 lo）、磁盘 `/`。
 * 第一次采样只有累积值 → CPU 和网络速率要等第二次采样（`cpuPct`/`netRxPerSec` 为 undefined）。
 */

/** 固定只读采样命令（不含任何用户输入；非 Linux 直接 exit 3 + `::nosys`） */
export const MONITOR_COMMAND = [
  'if [ ! -d /proc ]; then echo "::nosys"; exit 3; fi;',
  'echo "::stat"; cat /proc/stat 2>/dev/null;',
  'echo "::meminfo"; cat /proc/meminfo 2>/dev/null;',
  'echo "::loadavg"; cat /proc/loadavg 2>/dev/null;',
  'echo "::netdev"; cat /proc/net/dev 2>/dev/null;',
  'echo "::uptime"; cat /proc/uptime 2>/dev/null;',
  'echo "::df"; df -Pk / 2>/dev/null;'
].join(' ')

export interface CpuTimes {
  /** 所有时间片之和（前 8 项：user nice system idle iowait irq softirq steal） */
  total: number
  /** idle + iowait */
  idle: number
}

export interface ProcStat {
  cpu: CpuTimes
  cores: CpuTimes[]
}

export interface MemInfo {
  /** 字节 */
  total: number
  available: number
  swapTotal: number
  swapFree: number
}

export interface NetIface {
  name: string
  rx: number
  tx: number
}

export interface DiskInfo {
  total: number
  used: number
  avail: number
  usedPct: number
  mount: string
}

export interface SysSnapshot {
  stat: ProcStat
  mem: MemInfo
  load: [number, number, number]
  net: NetIface[]
  uptimeSec: number
  disk?: DiskInfo
}

export interface MonitorMetrics {
  cpuPct?: number
  cpuCorePct?: number[]
  coreCount: number
  memTotal: number
  memUsed: number
  memPct: number
  swapTotal: number
  swapUsed: number
  swapPct: number
  load: [number, number, number]
  netRxPerSec?: number
  netTxPerSec?: number
  netIface?: string
  disk?: DiskInfo
  uptimeSec: number
}

// ───────────────────────── 解析 ─────────────────────────

/** 把输出按 `::name` 分成节；同时能看出 `::nosys` */
function splitSections(output: string): Map<string, string> {
  const map = new Map<string, string>()
  const parts = output.split(/^::([a-z]+)[ \t]*$/m)
  for (let i = 1; i + 1 < parts.length; i += 2) map.set(parts[i], parts[i + 1])
  return map
}

export function parseProcStat(text: string): ProcStat | null {
  let cpu: CpuTimes | undefined
  const cores: CpuTimes[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = /^(cpu\d*)\s+(.+)$/.exec(raw.trim())
    if (!m) continue
    const fields = m[2]
      .trim()
      .split(/\s+/)
      .map((x) => Number(x))
    if (fields.length < 4 || fields.some((x) => !Number.isFinite(x))) continue
    const vals = fields.slice(0, 8)
    const total = vals.reduce((a, b) => a + b, 0)
    const idle = (vals[3] ?? 0) + (vals[4] ?? 0)
    if (m[1] === 'cpu') cpu = { total, idle }
    else cores.push({ total, idle })
  }
  return cpu ? { cpu, cores } : null
}

export function parseMeminfo(text: string): MemInfo | null {
  const kv = new Map<string, number>()
  for (const raw of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_()]+):\s+(\d+)(?:\s+kB)?/.exec(raw.trim())
    if (m) kv.set(m[1], Number(m[2]) * 1024) // kB → 字节
  }
  const total = kv.get('MemTotal') ?? 0
  if (total <= 0) return null
  const free = kv.get('MemFree') ?? 0
  const buffers = kv.get('Buffers') ?? 0
  const cached = kv.get('Cached') ?? 0
  const available = kv.get('MemAvailable') ?? free + buffers + cached // 老内核没有 MemAvailable
  return {
    total,
    available: Math.min(total, Math.max(0, available)),
    swapTotal: kv.get('SwapTotal') ?? 0,
    swapFree: kv.get('SwapFree') ?? 0
  }
}

export function parseLoadavg(text: string): [number, number, number] {
  const nums = text
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .map((x) => Number(x))
  if (nums.length < 3 || nums.some((x) => !Number.isFinite(x))) return [0, 0, 0]
  return [nums[0], nums[1], nums[2]]
}

/** `/proc/net/dev`：跳过 lo；字段 0 = rx bytes，8 = tx bytes */
export function parseNetDev(text: string): NetIface[] {
  const out: NetIface[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([^:]+):\s*(.+)$/.exec(raw)
    if (!m) continue
    const name = m[1].trim()
    if (!name || name === 'lo') continue
    const f = m[2]
      .trim()
      .split(/\s+/)
      .map((x) => Number(x))
    if (f.length < 9 || !Number.isFinite(f[0]) || !Number.isFinite(f[8])) continue
    out.push({ name, rx: f[0], tx: f[8] })
  }
  return out
}

/** `df -Pk /` → 最后一行数据；字段从右往左：mount / capacity / avail / used / total */
export function parseDf(text: string): DiskInfo | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const f = lines[i].split(/\s+/)
    if (f.length < 6) continue
    const mount = f.slice(f.length - 1).join(' ')
    const pctRaw = f[f.length - 2]
    const avail = Number(f[f.length - 3])
    const used = Number(f[f.length - 4])
    const total = Number(f[f.length - 5])
    if (!/^\d+%$/.test(pctRaw) || ![total, used, avail].every((x) => Number.isFinite(x))) continue
    if (total <= 0) continue
    return { total: total * 1024, used: used * 1024, avail: avail * 1024, usedPct: Number(pctRaw.replace('%', '')), mount }
  }
  return undefined
}

/** 解析一次采样输出；非 Linux（`::nosys`）或关键节缺失 → null */
export function parseMonitorOutput(output: string): SysSnapshot | null {
  const map = splitSections(output)
  if (map.has('nosys')) return null
  const stat = parseProcStat(map.get('stat') ?? '')
  const mem = parseMeminfo(map.get('meminfo') ?? '')
  if (!stat || !mem) return null
  const load = parseLoadavg(map.get('loadavg') ?? '')
  const net = parseNetDev(map.get('netdev') ?? '')
  const upRaw = (map.get('uptime') ?? '').trim().split(/\s+/)[0]
  const uptimeSec = Number(upRaw)
  const disk = parseDf(map.get('df') ?? '')
  return { stat, mem, load, net, uptimeSec: Number.isFinite(uptimeSec) ? uptimeSec : 0, disk }
}

// ───────────────────────── 差值计算 ─────────────────────────

export function pctBetween(prev: CpuTimes, cur: CpuTimes): number | undefined {
  const dTotal = cur.total - prev.total
  const dIdle = cur.idle - prev.idle
  if (!(dTotal > 0) || dIdle < 0) return undefined
  const busy = Math.max(0, dTotal - dIdle)
  const pct = (busy / dTotal) * 100
  if (!Number.isFinite(pct)) return undefined
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10
}

/** 采样间隔超过这么久就把上次快照当"太旧"（CPU 会变成长时间平均值，不如等下一次） */
export const STALE_GAP_SEC = 30

export function computeMetrics(prev: SysSnapshot | null, cur: SysSnapshot): MonitorMetrics {
  const fresh = !!prev && cur.uptimeSec >= prev.uptimeSec && cur.uptimeSec - prev.uptimeSec <= STALE_GAP_SEC
  const cpuPct = fresh && prev ? pctBetween(prev.stat.cpu, cur.stat.cpu) : undefined

  let cpuCorePct: number[] | undefined
  if (fresh && prev) {
    const n = Math.min(prev.stat.cores.length, cur.stat.cores.length)
    const list: number[] = []
    for (let i = 0; i < n; i++) {
      const p = pctBetween(prev.stat.cores[i], cur.stat.cores[i])
      if (p !== undefined) list.push(p)
    }
    if (list.length > 0) cpuCorePct = list
  }

  const memUsed = Math.max(0, cur.mem.total - cur.mem.available)
  const memPct = cur.mem.total > 0 ? Math.round((memUsed / cur.mem.total) * 1000) / 10 : 0
  const swapUsed = Math.max(0, cur.mem.swapTotal - cur.mem.swapFree)
  const swapPct = cur.mem.swapTotal > 0 ? Math.round((swapUsed / cur.mem.swapTotal) * 1000) / 10 : 0

  // 网络：找这段时间里流量最大的那块非 lo 网卡（多网卡时比合计更有信息量）
  let netRxPerSec: number | undefined
  let netTxPerSec: number | undefined
  let netIface: string | undefined
  if (fresh && prev) {
    const dt = cur.uptimeSec - prev.uptimeSec
    if (dt > 0) {
      const before = new Map(prev.net.map((n) => [n.name, n]))
      let best: { name: string; rx: number; tx: number; sum: number } | undefined
      for (const n of cur.net) {
        const p = before.get(n.name)
        if (!p) continue
        const rx = Math.max(0, n.rx - p.rx)
        const tx = Math.max(0, n.tx - p.tx)
        const sum = rx + tx
        if (!best || sum > best.sum) best = { name: n.name, rx, tx, sum }
      }
      if (best) {
        netRxPerSec = Math.round((best.rx / dt) * 10) / 10
        netTxPerSec = Math.round((best.tx / dt) * 10) / 10
        netIface = best.name
      }
    }
  }

  return {
    ...(cpuPct !== undefined ? { cpuPct } : {}),
    ...(cpuCorePct ? { cpuCorePct } : {}),
    coreCount: cur.stat.cores.length,
    memTotal: cur.mem.total,
    memUsed,
    memPct,
    swapTotal: cur.mem.swapTotal,
    swapUsed,
    swapPct,
    load: cur.load,
    ...(netRxPerSec !== undefined ? { netRxPerSec, netTxPerSec: netTxPerSec ?? 0, netIface } : {}),
    ...(cur.disk ? { disk: cur.disk } : {}),
    uptimeSec: cur.uptimeSec
  }
}

// ───────────────────────── 文本折线（状态栏用） ─────────────────────────

/** 8 级方块：▁▂▃▄▅▆▇█（0% → 100%） */
export const SPARK_BLOCKS = '▁▂▃▄▅▆▇█'
/** 没数据的占位（保持宽度不跳） */
export const SPARK_EMPTY = '·'

/**
 * 把 0–100 的数值序列画成一条**文本折线**（状态栏只能放文字 + codicon，没法放图片/SVG）。
 * 取最近 `width` 个点；不足的左侧补 `·`；undefined/NaN 记 `·`。
 */
export function sparkline(values: Array<number | undefined>, width = 10): string {
  const w = Math.max(1, Math.floor(width))
  const slice = values.slice(-w)
  let out = SPARK_EMPTY.repeat(Math.max(0, w - slice.length))
  for (const v of slice) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      out += SPARK_EMPTY
      continue
    }
    const clamped = Math.max(0, Math.min(100, v))
    const idx = Math.round((clamped / 100) * (SPARK_BLOCKS.length - 1))
    out += SPARK_BLOCKS[idx]
  }
  return out
}

// ───────────────────────── 显示格式 ─────────────────────────

/** 数值去尾：>=100 取整；否则保留 1 位小数并去掉尾随 .0（34.0 → 34、1.2 → 1.2） */
function trimNum(v: number): string {
  if (v >= 100) return v.toFixed(0)
  return v.toFixed(1).replace(/\.0$/, '')
}

/** 紧凑字节：3.1G / 512M / 12K（状态栏省地方） */
export function formatShortBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  const units = ['B', 'K', 'M', 'G', 'T']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  const text = i === 0 ? String(Math.round(v)) : trimNum(v)
  return text + units[i]
}

/** 速率：1.2 MB/s / 34 KB/s */
export function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s'
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let v = bytesPerSec
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  const text = i === 0 ? String(Math.round(v)) : trimNum(v)
  return `${text} ${units[i]}`
}

/** 百分比显示成整数：12.3 → 12% */
export function formatPct(p: number | undefined): string {
  if (typeof p !== 'number' || !Number.isFinite(p)) return '…'
  return `${Math.round(Math.max(0, Math.min(100, p)))}%`
}

// ───────────────────────── 阈值（变黄/变红） ─────────────────────────

export type AlertLevel = 'normal' | 'warn' | 'error'

/** 底栏变黄/变红的默认阈值：CPU 70/85；内存 65/70（按"内存 70% 要红"的反馈定的） */
export const MONITOR_THRESHOLD_DEFAULTS = { cpuWarn: 70, cpuError: 85, memWarn: 65, memError: 70 } as const

/** 按阈值判等级：≥errorAt 红、≥warnAt 黄、否则正常 */
export function severityLevel(pct: number | undefined, warnAt: number, errorAt: number): AlertLevel {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'normal'
  if (pct >= errorAt) return 'error'
  if (pct >= warnAt) return 'warn'
  return 'normal'
}

/**
 * 规范化阈值：夹到 1–100，且保证 error > warn（用户在设置里写反了也不出怪行为）。
 * 返回 `[warnAt, errorAt]`。
 */
export function normalizeThresholds(warnAt: number, errorAt: number, fallbackWarn = 70, fallbackError = 85): [number, number] {
  const wRaw = Number.isFinite(warnAt) ? warnAt : fallbackWarn
  const w = Math.max(1, Math.min(99, Math.round(wRaw)))
  const eRaw = Number.isFinite(errorAt) ? errorAt : fallbackError
  const e = Math.max(w + 1, Math.min(100, Math.round(eRaw)))
  return [w, e]
}
