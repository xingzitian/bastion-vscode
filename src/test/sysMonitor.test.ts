// 性能监控：/proc 解析 + 差值计算 + 文本折线
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MONITOR_COMMAND,
  MONITOR_THRESHOLD_DEFAULTS,
  computeMetrics,
  formatPct,
  formatRate,
  formatShortBytes,
  normalizeThresholds,
  parseDf,
  parseLoadavg,
  parseMeminfo,
  parseMonitorOutput,
  parseNetDev,
  parseProcStat,
  severityLevel,
  sparkline,
  type SysSnapshot
} from '../core/sysMonitor'

const GIB = 1024 * 1024 * 1024

function output(parts: { stat?: string; mem?: string; load?: string; net?: string; up?: string; df?: string }): string {
  return [
    '::stat',
    parts.stat ?? '',
    '::meminfo',
    parts.mem ?? '',
    '::loadavg',
    parts.load ?? '',
    '::netdev',
    parts.net ?? '',
    '::uptime',
    parts.up ?? '',
    '::df',
    parts.df ?? ''
  ].join('\n')
}

const STAT1 = [
  'cpu  100 0 20 800 10 0 0 0 0 0',
  'cpu0 60 0 10 400 5 0 0 0 0 0',
  'cpu1 40 0 10 400 5 0 0 0 0 0',
  'intr 12345 0 0',
  'ctxt 99999'
].join('\n')

const STAT2 = [
  'cpu  140 0 30 830 10 0 0 0 0 0', // total 1000→1010? 见下：1: 100+0+20+800+10=930；2: 140+0+30+830+10=1010
  'cpu0 90 0 15 410 5 0 0 0 0 0',
  'cpu1 50 0 15 420 5 0 0 0 0 0'
].join('\n')

const MEM1 = [
  'MemTotal:        8000000 kB',
  'MemFree:         2000000 kB',
  'MemAvailable:    3000000 kB',
  'Buffers:          100000 kB',
  'Cached:           500000 kB',
  'SwapTotal:       2000000 kB',
  'SwapFree:        1500000 kB'
].join('\n')

const NET1 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 1000000 100 0 0 0 0 0 0 1000000 100 0 0 0 0 0 0',
  '  eth0: 5000000 500 0 0 0 0 0 0 2000000 200 0 0 0 0 0 0',
  'docker0: 300 3 0 0 0 0 0 0 400 4 0 0 0 0 0 0'
].join('\n')

const NET2 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 9999999 999 0 0 0 0 0 0 9999999 999 0 0 0 0 0 0',
  '  eth0: 5010000 600 0 0 0 0 0 0 2002000 201 0 0 0 0 0 0',
  'docker0: 300 3 0 0 0 0 0 0 400 4 0 0 0 0 0 0'
].join('\n')

const DF = ['Filesystem     1024-blocks     Used Available Capacity Mounted on', '/dev/sda1        41152736 18000000  21000000      47% /'].join('\n')

test('MONITOR_COMMAND：固定只读、有 /proc 检查与分节标记', () => {
  assert.match(MONITOR_COMMAND, /if \[ ! -d \/proc \]/)
  assert.match(MONITOR_COMMAND, /::stat/)
  assert.match(MONITOR_COMMAND, /::meminfo/)
  assert.match(MONITOR_COMMAND, /::netdev/)
  assert.match(MONITOR_COMMAND, /::df/)
  assert.doesNotMatch(MONITOR_COMMAND, /(^|[;&|]\s*)rm\s|\s>\s*\/(?!dev)|>>\s*\//, '不能有写操作/重定向到文件')
})

test('解析一次采样：CPU 聚合+每核、内存、负载、网络（不含 lo）、磁盘、uptime', () => {
  const snap = parseMonitorOutput(output({ stat: STAT1, mem: MEM1, load: '0.42 0.38 0.31 1/234 5678', net: NET1, up: '12345.67 45678.90', df: DF }))!
  assert.ok(snap)
  assert.equal(snap.stat.cpu.total, 930, 'user+nice+sys+idle+iowait')
  assert.equal(snap.stat.cpu.idle, 810, 'idle+iowait')
  assert.equal(snap.stat.cores.length, 2)
  assert.equal(snap.mem.total, 8000000 * 1024)
  assert.equal(snap.mem.available, 3000000 * 1024)
  assert.equal(snap.mem.swapTotal, 2000000 * 1024)
  assert.equal(snap.mem.swapFree, 1500000 * 1024)
  assert.deepEqual(snap.load, [0.42, 0.38, 0.31])
  assert.deepEqual(
    snap.net.map((n) => n.name),
    ['eth0', 'docker0'],
    'lo 必须排除'
  )
  assert.equal(snap.net[0].rx, 5000000)
  assert.equal(snap.net[0].tx, 2000000)
  assert.ok(Math.abs(snap.uptimeSec - 12345.67) < 0.01)
  assert.equal(snap.disk!.total, 41152736 * 1024)
  assert.equal(snap.disk!.used, 18000000 * 1024)
  assert.equal(snap.disk!.usedPct, 47)
  assert.equal(snap.disk!.mount, '/')
})

test('非 Linux（::nosys）/ 垃圾输出 → null', () => {
  assert.equal(parseMonitorOutput('::nosys\n'), null)
  assert.equal(parseMonitorOutput(''), null)
  assert.equal(parseMonitorOutput('bash: cat: command not found\n'), null)
})

test('meminfo 老内核没有 MemAvailable → 回退 MemFree+Buffers+Cached', () => {
  const m = parseMeminfo(['MemTotal: 1000 kB', 'MemFree: 100 kB', 'Buffers: 50 kB', 'Cached: 150 kB'].join('\n'))!
  assert.equal(m.available, 300 * 1024)
})

test('computeMetrics：第一次采样只有内存/负载；第二次出 CPU% 与网络速率（找流量最大的网卡）', () => {
  const a: SysSnapshot = parseMonitorOutput(output({ stat: STAT1, mem: MEM1, load: '1.00 0.50 0.25', net: NET1, up: '1000.0 0', df: DF }))!
  const b: SysSnapshot = parseMonitorOutput(output({ stat: STAT2, mem: MEM1, load: '1.00 0.50 0.25', net: NET2, up: '1002.0 0', df: DF }))!

  const m1 = computeMetrics(null, a)
  assert.equal(m1.cpuPct, undefined, '第一次没有差值')
  assert.equal(m1.netRxPerSec, undefined)
  assert.equal(m1.memUsed, 5000000 * 1024)
  assert.equal(m1.memPct, 62.5)
  assert.equal(m1.swapUsed, 500000 * 1024)
  assert.equal(m1.coreCount, 2)

  const m2 = computeMetrics(a, b)
  // STAT1: total 930 idle 810；STAT2: total 1010 idle 840 → busy 增 70 / total 增 80
  assert.equal(m2.cpuPct, 62.5, 'busy 增 50 / total 增 80')
  assert.deepEqual(m2.cpuCorePct, [77.8, 42.9], '每核：cpu0 35/45、cpu1 15/35')
  // eth0: rx +10000, tx +2000，dt=2s → 5000 / 1000 B/s
  assert.equal(m2.netIface, 'eth0', 'docker0 没流量 → 选 eth0')
  assert.equal(m2.netRxPerSec, 5000)
  assert.equal(m2.netTxPerSec, 1000)
})

test('computeMetrics：间隔太久（>30s）不拿旧快照算 CPU/速率；计数器回绕也安全', () => {
  const a: SysSnapshot = parseMonitorOutput(output({ stat: STAT1, mem: MEM1, load: '0 0 0', net: NET1, up: '1000.0 0' }))!
  const late: SysSnapshot = parseMonitorOutput(output({ stat: STAT2, mem: MEM1, load: '0 0 0', net: NET2, up: '1100.0 0' }))!
  const mLate = computeMetrics(a, late)
  assert.equal(mLate.cpuPct, undefined, '隔了 100 秒 → CPU 当平均没意义，跳过')
  assert.equal(mLate.netRxPerSec, undefined)

  const reset: SysSnapshot = parseMonitorOutput(output({ stat: STAT1, mem: MEM1, load: '0 0 0', net: NET1, up: '900.0 0' }))!
  assert.equal(computeMetrics(a, reset).cpuPct, undefined, 'uptime 倒退（重启/换机）→ 不算')
})

test('parseProcStat 容忍缺字段/坏行；parseDf 容忍长文件系统名、多行；parseNetDev 跳过坏行', () => {
  const st = parseProcStat('cpu0 1 2 3 4\ncpu  1 2 3 4 5 6 7 8 9 10\nbad line\n')!
  assert.equal(st.cores.length, 1)
  assert.equal(st.cpu.total, 36)
  assert.equal(st.cpu.idle, 9)
  assert.equal(parseProcStat('nope'), null)

  const df = parseDf(['Filesystem 1024-blocks Used Available Capacity Mounted on', '//server/share/very/long/path 1000 400 600 40% /mnt/data'].join('\n'))!
  assert.equal(df.total, 1000 * 1024)
  assert.equal(df.usedPct, 40)
  assert.equal(df.mount, '/mnt/data')
  assert.equal(parseDf('Filesystem\n'), undefined)

  assert.deepEqual(parseNetDev('  badline\n  eth0: 1 2 3\n  eth0: 10 2 0 0 0 0 0 0 20 5 0 0 0 0 0 0\n').map((n) => n.name), ['eth0'])
})

test('sparkline：8 级方块、宽度固定、缺数据补 ·、越界夹紧', () => {
  assert.equal(sparkline([0, 100, 50], 5), '··▁█▅')
  assert.equal(sparkline([], 4), '····')
  assert.equal(sparkline([undefined, 12.5], 4), '···▂')
  assert.equal(sparkline([200, -5], 2), '█▁', '越界要夹紧')
  assert.equal(sparkline(Array.from({ length: 20 }, () => 100), 10), '██████████', '只取最近 width 个')
  assert.equal(sparkline([50]).length, 10, '默认宽度 10')
})

test('显示格式：字节/速率/百分比', () => {
  assert.equal(formatShortBytes(3.1 * GIB), '3.1G')
  assert.equal(formatShortBytes(7.8 * GIB), '7.8G')
  assert.equal(formatShortBytes(512 * 1024), '512K')
  assert.equal(formatShortBytes(0), '0')
  assert.equal(formatRate(0), '0 B/s')
  assert.equal(formatRate(1258291), '1.2 MB/s')
  assert.equal(formatRate(34 * 1024), '34 KB/s')
  assert.equal(formatRate(150 * 1024 * 1024), '150 MB/s')
  assert.equal(formatPct(12.3), '12%')
  assert.equal(formatPct(undefined), '…')
  assert.equal(formatPct(150), '100%')
})

test('阈值：默认值（内存 70% 红）+ 等级判定 + 写反/越界自动纠正', () => {
  assert.deepEqual(MONITOR_THRESHOLD_DEFAULTS, { cpuWarn: 70, cpuError: 85, memWarn: 65, memError: 70 })

  // 默认内存阈值：69% 黄、70% 红（用户反馈"内存 70% 也没红"）
  assert.equal(severityLevel(69, MONITOR_THRESHOLD_DEFAULTS.memWarn, MONITOR_THRESHOLD_DEFAULTS.memError), 'warn')
  assert.equal(severityLevel(70, MONITOR_THRESHOLD_DEFAULTS.memWarn, MONITOR_THRESHOLD_DEFAULTS.memError), 'error')
  assert.equal(severityLevel(64.9, 65, 70), 'normal')
  // 默认 CPU 阈值：70 黄、85 红
  assert.equal(severityLevel(9, 70, 85), 'normal')
  assert.equal(severityLevel(70, 70, 85), 'warn')
  assert.equal(severityLevel(85, 70, 85), 'error')
  // 边界/异常
  assert.equal(severityLevel(undefined, 70, 85), 'normal')
  assert.equal(severityLevel(NaN, 70, 85), 'normal')
  assert.equal(severityLevel(100, 70, 85), 'error')
  assert.equal(severityLevel(0, 70, 85), 'normal')

  assert.deepEqual(normalizeThresholds(70, 85), [70, 85])
  assert.deepEqual(normalizeThresholds(80, 70), [80, 81], 'error 必须大于 warn（写反了自动 +1）')
  assert.deepEqual(normalizeThresholds(0, 200), [1, 100], '越界夹到 1–100')
  assert.deepEqual(normalizeThresholds(100, 100), [99, 100], 'warn 最多 99，给 error 留位')
  assert.deepEqual(normalizeThresholds(NaN, NaN, 65, 70), [65, 70], '非数字回退到默认')
})
