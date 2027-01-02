// T2 杂项路由（/api/ssh-config/candidates、/api/transfer-history*、/api/monitor）单测：
//   - ssh-config：临时 HOME fixture（只读、不写档案）、候选/跳过原因/existingNames、默认路径/不存在 404；
//   - transfer-history：共享文件读写/清空；
//   - monitor：纯函数解析 + 假连接（不连真机）/失败/非直连/2s 缓存/空闲释放。
//
// 不启动 uiServer / 不连测试机：用真实 http server 包一层 handler 调（验证路由与 JSON 形状）。
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ExtraRouteCtx, ExtraRouteHandler } from '../cli/routeCtx'
import type { EngineProfile } from '../engine/profiles'
import { createMiscRoutes, handleMiscRoute } from '../cli/miscRoutes'
import {
  createMonitorService,
  findMonitorProfile,
  isNoSysResult,
  metricsToSample,
  MONITOR_CACHE_MS,
  MONITOR_IDLE_MS,
  type MonitorClient,
  type MonitorConnectOptions,
  type MonitorConnector,
  type MonitorExecStream
} from '../cli/monitor'
import type { MonitorMetrics } from '../core/sysMonitor'
import { clearTransferHistory, readTransferHistory, recordSftpOutcome } from '../core/transferHistory'
import { cleanupTempHome, useTempHome } from '../testkit/env'

// 临时 HOME：~/.ssh/config 默认路径、~ 展开、默认密钥检测都落在临时目录，不碰真实用户目录
const home = useTempHome()
const sharedDir = path.join(home, '.bastionshell')
process.env.BASTIONSHELL_SHARED_DIR = sharedDir
const sshDir = path.join(home, '.ssh')
const cfgFile = path.join(sshDir, 'config')

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  cleanupTempHome(home)
})

beforeEach(() => {
  fs.rmSync(sshDir, { recursive: true, force: true })
  clearTransferHistory()
})

// ───────────────────────── 测试小工具 ─────────────────────────

function profile(name: string, over: Partial<EngineProfile> = {}): EngineProfile {
  return { name, host: '10.0.0.5', port: 22, username: 'root', authMethod: 'password', mode: 'direct', ...over }
}

function makeCtx(profiles: EngineProfile[], over: Partial<ExtraRouteCtx> = {}): ExtraRouteCtx {
  return {
    profiles,
    secrets: async () => '',
    proxy: undefined,
    log: () => undefined,
    host: null as unknown as ExtraRouteCtx['host'],
    sharedDir,
    ...over
  }
}

/** 起一个临时 http server 调 handler（返回 false 时回 418，便于断言「交回 uiServer」） */
async function withServer(handler: ExtraRouteHandler, ctx: ExtraRouteCtx, run: (base: string) => Promise<void>): Promise<void> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    Promise.resolve(handler(req, res, url, ctx))
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(418, { 'content-type': 'text/plain' })
          res.end('unhandled')
        }
      })
      .catch((e: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(String(e))
        }
      })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as net.AddressInfo
  try {
    await run(`http://127.0.0.1:${addr.port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function request(base: string, p: string, method = 'GET'): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(base + p, { method })
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    /* 非 JSON（例如 unhandled 418）；body 保持文本 */
  }
  return { status: res.status, body, text }
}

// ───────────────────────── 假监控连接（不连真机） ─────────────────────────

interface FakeOut {
  text: string
  code?: number
}

/** 生成一份 `core/sysMonitor` 能解析的采样输出（字段含义与 /proc 一致） */
function snapText(o: { uptime: number; user: number; system: number; idle: number; rx: number; tx: number }): string {
  return [
    '::stat',
    `cpu  ${o.user} 0 ${o.system} ${o.idle} 0 0 0 0`,
    `cpu0 ${o.user} 0 ${o.system} ${o.idle} 0 0 0 0`,
    '::meminfo',
    'MemTotal:        1048576 kB',
    'MemAvailable:    524288 kB',
    'SwapTotal:       0 kB',
    'SwapFree:        0 kB',
    '::loadavg',
    '0.50 0.40 0.30 1/100 1234',
    '::netdev',
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0',
    `  eth0: ${o.rx} 10 0 0 0 0 0 0 ${o.tx} 10 0 0 0 0 0 0`,
    '::uptime',
    `${o.uptime} 100.0`,
    '::df',
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '/dev/vda1 1000000 400000 600000 40% /',
    ''
  ].join('\n')
}

function fakeMonitorStream(out: FakeOut): MonitorExecStream {
  const code = out.code ?? 0
  const stream = {
    on(ev: string, cb: (...args: unknown[]) => void) {
      if (ev === 'data') queueMicrotask(() => cb(Buffer.from(out.text, 'utf8')))
      else if (ev === 'close') queueMicrotask(() => cb(code))
      return stream
    },
    stderr: { on: () => undefined }
  }
  return stream as unknown as MonitorExecStream
}

interface FakeConnectStats {
  connectCalls: Array<{ profile: EngineProfile; opts: MonitorConnectOptions }>
  execCalls: number
  ended: number
}

/** 假连接器：按顺序吐出预设采样输出（用完后重复最后一份）；记录连接/exec/end 次数 */
function makeFakeConnect(outputs: FakeOut[]): { connect: MonitorConnector; stats: FakeConnectStats } {
  const stats: FakeConnectStats = { connectCalls: [], execCalls: 0, ended: 0 }
  let idx = 0
  const connect: MonitorConnector = async (p, opts) => {
    stats.connectCalls.push({ profile: p, opts })
    const client: MonitorClient = {
      exec(_cmd, cb) {
        stats.execCalls += 1
        const out = outputs[Math.min(idx, outputs.length - 1)]
        idx += 1
        cb(null, fakeMonitorStream(out))
      },
      end() {
        stats.ended += 1
      }
    }
    return { client }
  }
  return { connect, stats }
}

// ───────────────────────── 纯函数 ─────────────────────────

test('monitor 纯函数：findMonitorProfile（name/忽略大小写/host/缺失）', () => {
  const ps = [profile('alpha', { host: '10.0.0.1' }), profile('Beta', { host: '10.0.0.2', mode: 'bastion' })]
  assert.equal(findMonitorProfile(ps, 'alpha')?.name, 'alpha')
  assert.equal(findMonitorProfile(ps, 'BETA')?.name, 'Beta')
  assert.equal(findMonitorProfile(ps, '10.0.0.1')?.name, 'alpha')
  assert.equal(findMonitorProfile(ps, 'nope'), undefined)
  assert.equal(findMonitorProfile(ps, '   '), undefined)
  assert.equal(findMonitorProfile([], 'alpha'), undefined)
})

test('monitor 纯函数：metricsToSample（百分比 0–100、MB、bytes/s、缺省字段不写 undefined）', () => {
  const m: MonitorMetrics = {
    cpuPct: 12.3,
    cpuCorePct: [10, 15],
    coreCount: 4,
    memTotal: 1024 * 1024 * 1024,
    memUsed: 512 * 1024 * 1024,
    memPct: 50,
    swapTotal: 0,
    swapUsed: 0,
    swapPct: 0,
    load: [0.1, 0.2, 0.3],
    netRxPerSec: 2048,
    netTxPerSec: 1024,
    netIface: 'eth0',
    disk: { total: 1000 * 1024 * 1024, used: 400 * 1024 * 1024, avail: 0, usedPct: 40, mount: '/' },
    uptimeSec: 123
  }
  const s = metricsToSample(m, 999)
  assert.equal(s.at, 999)
  assert.equal(s.cpuPct, 12.3)
  assert.equal(s.coreCount, 4)
  assert.deepEqual(s.cpuCorePct, [10, 15])
  assert.equal(s.memPct, 50)
  assert.equal(s.memUsedMB, 512)
  assert.equal(s.memTotalMB, 1024)
  assert.equal(s.memUsed, 512 * 1024 * 1024)
  assert.equal(s.memTotal, 1024 * 1024 * 1024)
  assert.equal(s.netRxBps, 2048)
  assert.equal(s.netTxBps, 1024)
  assert.equal(s.netIface, 'eth0')
  assert.equal(s.disk?.mount, '/')
  assert.equal(s.disk?.usedPct, 40)
  assert.equal(s.disk?.usedMB, 400)
  assert.equal(s.disk?.totalMB, 1000)
  assert.equal(s.uptimeSec, 123)
  assert.ok(s.cpuPct! >= 0 && s.cpuPct! <= 100, '百分比是 0–100，不是 0–1')

  const m2: MonitorMetrics = { coreCount: 1, memTotal: 100, memUsed: 50, memPct: 50, swapTotal: 0, swapUsed: 0, swapPct: 0, load: [0, 0, 0], uptimeSec: 1 }
  const s2 = metricsToSample(m2, 1)
  assert.equal('cpuPct' in s2, false, '没有 CPU 差值时不写这个字段（不是 undefined 值）')
  assert.equal('netRxBps' in s2, false)
  assert.equal('disk' in s2, false)
})

test('monitor 纯函数：isNoSysResult（exit 3 / ::nosys）与常量', () => {
  assert.equal(isNoSysResult({ output: '::nosys\n', exitCode: 3 }), true)
  assert.equal(isNoSysResult({ output: 'junk\n::nosys\n' }), true)
  assert.equal(isNoSysResult({ output: '::stat\ncpu 1 2 3 4', exitCode: 0 }), false)
  assert.equal(MONITOR_CACHE_MS, 2000)
  assert.equal(MONITOR_IDLE_MS, 30_000)
})

// ───────────────────────── monitor 采样服务（假连接） ─────────────────────────

test('monitor 采样：独立连接/密码/代理、首次双快照出 CPU+网络、2s 缓存、后续单快照差值、closeAll', async () => {
  let clock = 1_700_000_000_000
  const outputs: FakeOut[] = [
    { text: snapText({ uptime: 100, user: 1000, system: 300, idle: 600, rx: 1000, tx: 2000 }) },
    { text: snapText({ uptime: 102, user: 1100, system: 300, idle: 700, rx: 5096, tx: 4048 }) },
    { text: snapText({ uptime: 104, user: 1300, system: 300, idle: 800, rx: 11096, tx: 7048 }) }
  ]
  const fake = makeFakeConnect(outputs)
  const svc = createMonitorService({ connect: fake.connect, now: () => clock, cacheMs: 2000, idleMs: 30_000, gapMs: 0 })
  try {
    const prof = profile('demo', { host: '10.0.0.9' })
    const r1 = await svc.sample(prof, { secrets: async () => 's3cret', proxy: 'socks5://127.0.0.1:7890' })
    assert.equal(r1.ok, true)
    assert.equal(r1.supported, true)
    assert.equal(r1.profile, 'demo')
    assert.equal(fake.stats.connectCalls.length, 1, '只建一条独立连接')
    const call = fake.stats.connectCalls[0]
    assert.equal(call.profile.name, 'demo')
    assert.equal(call.opts.password, 's3cret')
    assert.equal(call.opts.proxy, 'socks5://127.0.0.1:7890')
    assert.equal(call.opts.hostKey, 'known_hosts', '默认 known_hosts 策略')
    assert.equal(fake.stats.execCalls, 2, '首次采样取两次快照算差值')

    const s1 = r1.sample!
    assert.equal(s1.at, clock)
    assert.equal(s1.cpuPct, 50, 'cpu: (2100-1900) total delta 200、idle delta 100 → 50%')
    assert.equal(s1.coreCount, 1)
    assert.equal(s1.memPct, 50)
    assert.equal(s1.memUsedMB, 512)
    assert.equal(s1.memTotalMB, 1024)
    assert.equal(s1.load[0], 0.5)
    assert.equal(s1.netRxBps, 2048, '4096 字节 / 2s')
    assert.equal(s1.netTxBps, 1024, '2048 字节 / 2s')
    assert.equal(s1.netIface, 'eth0', 'lo 不计入')
    assert.equal(s1.disk?.usedPct, 40)
    assert.equal(s1.disk?.usedMB, 390.6)
    assert.equal(s1.disk?.totalMB, 976.6)
    assert.equal(s1.uptimeSec, 102)
    assert.equal(svc.activeCount(), 1)

    // 2s 内重复请求 → 缓存命中，不再 connect/exec
    const r2 = await svc.sample(prof, { secrets: async () => 's3cret' })
    assert.equal(r2.supported, true)
    assert.equal(r2.cached, true)
    assert.deepEqual(r2.sample, s1)
    assert.equal(fake.stats.execCalls, 2)
    assert.equal(fake.stats.connectCalls.length, 1)

    // 2s 后 → 过期，复用连接 + 上一次快照做基线（只 exec 一次）
    clock += 2500
    const r3 = await svc.sample(prof, { secrets: async () => 's3cret' })
    assert.equal(r3.supported, true)
    assert.equal(r3.cached, undefined)
    assert.equal(fake.stats.execCalls, 3, '复用连接 + 上一次快照 → 单次采样')
    assert.equal(fake.stats.connectCalls.length, 1)
    assert.equal(r3.sample!.cpuPct, 66.7, '(2400-2100)=300、idle delta 100 → 200/300 = 66.7%')
    assert.equal(r3.sample!.netRxBps, 3000)
    assert.equal(r3.sample!.netTxBps, 1500)
    assert.equal(r3.sample!.at, clock)
  } finally {
    svc.closeAll()
  }
  assert.equal(fake.stats.ended, 1, 'closeAll 断开独立连接')
  assert.equal(svc.activeCount(), 0)
})

test('monitor 空闲释放：无请求后自动断连/清状态；之后再请求会新建连接', async () => {
  let clock = 1_000_000
  const mk = (): FakeOut => ({ text: snapText({ uptime: 100, user: 1000, system: 300, idle: 600, rx: 1000, tx: 2000 }) })
  const fake = makeFakeConnect([mk(), mk(), mk(), mk()])
  const svc = createMonitorService({ connect: fake.connect, now: () => clock, gapMs: 0, cacheMs: 0, idleMs: 40 })
  const prof = profile('idle-demo')
  const r1 = await svc.sample(prof, { secrets: async () => '' })
  assert.equal(r1.supported, true)
  assert.equal(svc.activeCount(), 1)
  assert.equal(fake.stats.connectCalls.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(svc.activeCount(), 0, '空闲后状态被清掉')
  assert.equal(fake.stats.ended, 1, '空闲后 end() 断开连接')

  clock += 100
  const r2 = await svc.sample(prof, { secrets: async () => '' })
  assert.equal(r2.supported, true)
  assert.equal(fake.stats.connectCalls.length, 2, '释放后重新连接')
  svc.closeAll()
  assert.equal(fake.stats.ended, 2)
  assert.equal(svc.activeCount(), 0)
})

test('monitor 连接失败：{ok:true,supported:false,error}（不抛）；2s 内复用失败缓存；过期后重试', async () => {
  let clock = 1_000_000
  let calls = 0
  const connect: MonitorConnector = async () => {
    calls += 1
    throw new Error('connect ECONNREFUSED 10.0.0.9:22')
  }
  const svc = createMonitorService({ connect, now: () => clock, cacheMs: 2000, idleMs: 30_000, gapMs: 0 })
  const prof = profile('down')
  const r1 = await svc.sample(prof, { secrets: async () => 'pw' })
  assert.equal(r1.ok, true)
  assert.equal(r1.supported, false)
  assert.equal(r1.profile, 'down')
  assert.match(r1.error ?? '', /ECONNREFUSED/)
  assert.equal(calls, 1)
  assert.equal(svc.activeCount(), 0, '连不上不保留状态')

  const r2 = await svc.sample(prof, { secrets: async () => 'pw' })
  assert.equal(r2.supported, false)
  assert.equal(r2.cached, true)
  assert.equal(calls, 1, '2s 内不重复连')

  clock += 2500
  const r3 = await svc.sample(prof, { secrets: async () => 'pw' })
  assert.equal(r3.supported, false)
  assert.equal(calls, 2, '过期后重试连接')
  svc.closeAll()
})

test('monitor 非 Linux（::nosys/exit 3）→ supported:false；非直连不建连接', async () => {
  const fake = makeFakeConnect([{ text: '::nosys\n', code: 3 }])
  const svc = createMonitorService({ connect: fake.connect, now: () => 1234, gapMs: 0, cacheMs: 0 })
  try {
    const r = await svc.sample(profile('win'), { secrets: async () => '' })
    assert.equal(r.ok, true)
    assert.equal(r.supported, false)
    assert.match(r.error ?? '', /非 Linux/)
    assert.equal(fake.stats.connectCalls.length, 1)
    assert.equal(svc.activeCount(), 0, '非 Linux 不保留连接')
    assert.equal(fake.stats.ended, 1)

    const before = fake.stats.connectCalls.length
    const rb = await svc.sample(profile('jump', { mode: 'bastion' }), { secrets: async () => '' })
    assert.equal(rb.ok, true)
    assert.equal(rb.supported, false)
    assert.match(rb.error ?? '', /直连/)
    assert.equal(fake.stats.connectCalls.length, before, '堡垒机档案绝不能去建连接')
  } finally {
    svc.closeAll()
  }
})

test('monitor 取密码失败/空密码：仍按空串尝试（key 认证不需要密码），不崩', async () => {
  const fake = makeFakeConnect([
    { text: snapText({ uptime: 100, user: 1000, system: 300, idle: 600, rx: 1000, tx: 2000 }) },
    { text: snapText({ uptime: 102, user: 1100, system: 300, idle: 700, rx: 5096, tx: 4048 }) }
  ])
  const svc = createMonitorService({ connect: fake.connect, now: () => 1, gapMs: 0, cacheMs: 0 })
  try {
    const r = await svc.sample(profile('keyprof', { authMethod: 'key' }), {
      secrets: async () => {
        throw new Error('DPAPI 不可用')
      }
    })
    assert.equal(r.supported, true)
    assert.equal(fake.stats.connectCalls[0].opts.password, undefined, '密码取不到 → 不传 password（key 认证走 agent/私钥）')
  } finally {
    svc.closeAll()
  }
})

// ───────────────────────── /api/monitor 路由 ─────────────────────────

test('GET /api/monitor：直连返回 sample；未知/非直连 200 supported:false；缺参数 400；连接失败 200；其它路由交回', async () => {
  let clock = 1_700_000_000_000
  const fake = makeFakeConnect([
    { text: snapText({ uptime: 100, user: 1000, system: 300, idle: 600, rx: 1000, tx: 2000 }) },
    { text: snapText({ uptime: 102, user: 1100, system: 300, idle: 700, rx: 5096, tx: 4048 }) }
  ])
  const svc = createMonitorService({ connect: fake.connect, now: () => clock, gapMs: 0, cacheMs: 2000, idleMs: 30_000 })
  const profiles = [profile('demo', { host: '10.0.0.9' }), profile('jump', { mode: 'bastion' })]
  const ctx = makeCtx(profiles, {
    secrets: async () => 'pw',
    proxy: 'socks5://127.0.0.1:7890',
    hostKey: 'strict',
    knownHostsFile: path.join(home, '.ssh', 'known_hosts_test')
  })
  const handler = createMiscRoutes({ monitor: svc })
  try {
    await withServer(handler, ctx, async (base) => {
      const okRes = await request(base, '/api/monitor?profile=demo')
      assert.equal(okRes.status, 200)
      assert.equal(okRes.body.ok, true)
      assert.equal(okRes.body.supported, true)
      assert.equal(okRes.body.profile, 'demo')
      assert.equal(okRes.body.sample.cpuPct, 50)
      assert.equal(okRes.body.sample.memPct, 50)
      assert.equal(okRes.body.sample.memUsedMB, 512)
      assert.equal(okRes.body.sample.memTotalMB, 1024)
      assert.equal(okRes.body.sample.netRxBps, 2048)
      assert.equal(okRes.body.sample.netTxBps, 1024)
      assert.equal(fake.stats.connectCalls.length, 1)
      assert.equal(fake.stats.connectCalls[0].opts.proxy, 'socks5://127.0.0.1:7890')
      assert.equal(fake.stats.connectCalls[0].opts.hostKey, 'strict', '透传 CLI --host-key')
      assert.equal(fake.stats.connectCalls[0].opts.knownHostsFile, path.join(home, '.ssh', 'known_hosts_test'), '透传 CLI --known-hosts')

      const again = await request(base, '/api/monitor?profile=demo')
      assert.equal(again.status, 200)
      assert.equal(again.body.cached, true, '2s 内走缓存')
      assert.equal(fake.stats.execCalls, 2, '缓存命中不重新 exec')

      const unknown = await request(base, '/api/monitor?profile=nope')
      assert.equal(unknown.status, 200)
      assert.equal(unknown.body.ok, true)
      assert.equal(unknown.body.supported, false)
      assert.match(unknown.body.error, /找不到档案/)

      const bastion = await request(base, '/api/monitor?profile=jump')
      assert.equal(bastion.status, 200)
      assert.equal(bastion.body.ok, true)
      assert.equal(bastion.body.supported, false)
      assert.match(bastion.body.error, /直连/)

      const missing = await request(base, '/api/monitor')
      assert.equal(missing.status, 400)
      assert.equal(missing.body.ok, false)
      assert.match(missing.body.error, /profile/)

      const post = await request(base, '/api/monitor?profile=demo', 'POST')
      assert.equal(post.status, 405)
      assert.equal(post.body.ok, false)

      const sub = await request(base, '/api/monitor/other')
      assert.equal(sub.status, 404)

      const unhandled = await request(base, '/api/not-misc')
      assert.equal(unhandled.status, 418, '非杂项路径返回 false 交回 uiServer')
    })
  } finally {
    svc.closeAll()
  }
})

test('GET /api/monitor：连接失败仍回 200 {ok:true,supported:false,error}（不给 UI 500）', async () => {
  const connect: MonitorConnector = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  const svc = createMonitorService({ connect, cacheMs: 0, idleMs: 30_000, gapMs: 0 })
  const ctx = makeCtx([profile('down')])
  try {
    await withServer(createMiscRoutes({ monitor: svc }), ctx, async (base) => {
      const r = await request(base, '/api/monitor?profile=down')
      assert.equal(r.status, 200)
      assert.equal(r.body.ok, true)
      assert.equal(r.body.supported, false)
      assert.equal(r.body.profile, 'down')
      assert.match(r.body.error, /ECONNREFUSED/)
    })
  } finally {
    svc.closeAll()
  }
})

test('handleMiscRoute 单例入口：只处理杂项路径，其它返回 false', async () => {
  await withServer(handleMiscRoute, makeCtx([]), async (base) => {
    const un = await request(base, '/api/deploy/tasks')
    assert.equal(un.status, 418, '部署路由不归杂项管（交回 extraRoutes/uiServer）')
    const th = await request(base, '/api/transfer-history')
    assert.equal(th.status, 200)
    assert.equal(th.body.ok, true)
    assert.deepEqual(th.body.records, [])
  })
})

// ───────────────────────── transfer-history 路由 ─────────────────────────

test('传输历史路由：GET 读共享文件（最新在前）→ POST clear 清空；方法/子路径错误', async () => {
  const local = path.join(home, 'real.txt')
  fs.writeFileSync(local, 'hello')
  recordSftpOutcome({ profile: 'demo', direction: 'send', localPath: local, remotePath: '/tmp/real.txt', bytes: 5, ok: true, startedAt: 1000, endedAt: 2000 })
  recordSftpOutcome({
    profile: 'demo',
    direction: 'send',
    localPath: path.join(os.tmpdir(), 'bastion-write-x', 'secret.conf'),
    remotePath: '/etc/secret.conf',
    bytes: 3,
    ok: true,
    startedAt: 3000,
    endedAt: 4000
  })

  await withServer(handleMiscRoute, makeCtx([]), async (base) => {
    const r = await request(base, '/api/transfer-history')
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.records.length, 2)
    assert.deepEqual(
      r.body.records.map((x: { name: string }) => x.name),
      ['secret.conf', 'real.txt'],
      '最新在前'
    )
    const newest = r.body.records[0]
    assert.equal(newest.profile, 'demo')
    assert.equal(newest.method, 'sftp')
    assert.equal(newest.remotePath, '/etc/secret.conf')
    assert.equal(newest.localPath, undefined, 'AI 临时文件不记 localPath')
    assert.equal(newest.retryPaths, undefined)
    assert.match(newest.note ?? '', /AI 写入/)
    const older = r.body.records[1]
    assert.equal(older.localPath, local)
    assert.equal(older.retryPaths, undefined, '成功不给 retryPaths')
    assert.equal(older.speed, 5)
    // 与共享文件一致（CLI/桌面/扩展读的是同一份）
    assert.deepEqual(readTransferHistory(), r.body.records)
    assert.ok(fs.existsSync(path.join(sharedDir, 'transferHistory.jsonc')))

    const c = await request(base, '/api/transfer-history/clear', 'POST')
    assert.equal(c.status, 200)
    assert.deepEqual(c.body, { ok: true })
    assert.deepEqual(readTransferHistory(), [])

    const afterClear = await request(base, '/api/transfer-history')
    assert.equal(afterClear.status, 200)
    assert.deepEqual(afterClear.body.records, [])

    const badClear = await request(base, '/api/transfer-history/clear')
    assert.equal(badClear.status, 405)
    assert.equal(badClear.body.ok, false)
    const postList = await request(base, '/api/transfer-history', 'POST')
    assert.equal(postList.status, 405)
    const sub = await request(base, '/api/transfer-history/other')
    assert.equal(sub.status, 404)
  })
})

// ───────────────────────── ssh-config 候选路由 ─────────────────────────

const CONFIG_TEXT = [
  'Host prod-web',
  '  HostName 10.0.0.5',
  '  User deploy',
  '  Port 2222',
  '  IdentityFile ~/.ssh/id_ed25519',
  '',
  'Host via-jump',
  '  HostName 10.0.0.6',
  '  ProxyJump jumphost',
  '',
  'Host db',
  '  HostName db.internal',
  ''
].join('\n')

function writeSshFixture(): void {
  fs.mkdirSync(sshDir, { recursive: true })
  fs.writeFileSync(cfgFile, CONFIG_TEXT)
  fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'FAKE-KEY')
}

test('GET /api/ssh-config/candidates：候选字段/跳过原因/existingNames；只读不写档案', async () => {
  writeSshFixture()
  const ctx = makeCtx([profile('db'), profile('existing-one')])
  await withServer(handleMiscRoute, ctx, async (base) => {
    const r = await request(base, '/api/ssh-config/candidates?path=' + encodeURIComponent(cfgFile))
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(path.resolve(r.body.path), path.resolve(cfgFile))
    assert.deepEqual(
      r.body.candidates.map((c: { name: string }) => c.name),
      ['prod-web', 'db'],
      'ProxyJump 主机不进候选、按 config 顺序'
    )

    const web = r.body.candidates.find((c: { name: string }) => c.name === 'prod-web')
    assert.equal(web.host, '10.0.0.5')
    assert.equal(web.port, 2222)
    assert.equal(web.username, 'deploy')
    assert.equal(web.authMethod, 'key')
    assert.equal(web.privateKeyPath, path.join(sshDir, 'id_ed25519'))
    assert.equal(web.mode, 'direct')
    assert.equal(web.existing, false)
    assert.ok(web.notes.some((n: string) => /私钥/.test(n)), 'notes 给预览用')

    const db = r.body.candidates.find((c: { name: string }) => c.name === 'db')
    assert.equal(db.host, 'db.internal')
    assert.equal(db.port, 22)
    assert.equal(db.authMethod, 'key', '没写 IdentityFile → 用默认密钥 id_ed25519')
    assert.equal(db.privateKeyPath, path.join(sshDir, 'id_ed25519'))
    assert.equal(db.existing, true, '与现有档案同名 → existing:true（UI 默认不勾）')
    assert.deepEqual(r.body.existingNames, ['db', 'existing-one'], 'existingNames = 档案名原样数组')

    assert.equal(r.body.skipped.length, 1)
    assert.equal(r.body.skipped[0].name, 'via-jump')
    assert.equal(r.body.skipped[0].alias, 'via-jump')
    assert.equal(r.body.skipped[0].reason, 'proxy')
    assert.match(r.body.skipped[0].detail, /ProxyJump.*jumphost/)
    assert.ok(Array.isArray(r.body.warnings))

    // 只读：不写 profiles.jsonc、不改 ~/.ssh/config
    assert.equal(fs.existsSync(path.join(sharedDir, 'profiles.jsonc')), false, '候选路由绝不能写档案')
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), CONFIG_TEXT)
  })
})

test('GET /api/ssh-config/candidates：解析 ProxyJump（同文件多跳 + 现有档案跳板），ProxyCommand 仍跳过', async () => {
  const jumpCfg = [
    'Host bastion-hop',
    '  HostName 10.0.0.1',
    '  User ops',
    '',
    'Host mid-hop',
    '  HostName 10.0.0.2',
    '  User ops',
    '  ProxyJump bastion-hop',
    '',
    'Host app-intranet',
    '  HostName 10.0.0.99',
    '  User deploy',
    '  ProxyJump mid-hop',
    '',
    'Host via-existing',
    '  HostName 10.0.0.88',
    '  User deploy',
    '  ProxyJump saved-jump',
    '',
    'Host cmd-proxy',
    '  HostName 10.0.0.77',
    '  ProxyCommand ssh -W %h:%p gateway',
    ''
  ].join('\n')
  fs.mkdirSync(sshDir, { recursive: true })
  fs.writeFileSync(cfgFile, jumpCfg)
  const ctx = makeCtx([profile('saved-jump', { host: '192.168.1.1', username: 'jump' })])
  await withServer(handleMiscRoute, ctx, async (base) => {
    const r = await request(base, '/api/ssh-config/candidates?path=' + encodeURIComponent(cfgFile))
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    const byName = new Map<string, any>(r.body.candidates.map((c: any) => [c.name, c]))
    assert.equal(byName.get('bastion-hop')?.jump, undefined)
    assert.equal(byName.get('mid-hop')?.jump, 'bastion-hop')
    assert.equal(byName.get('app-intranet')?.jump, 'mid-hop')
    assert.ok(byName.get('app-intranet')?.notes.some((n: string) => /经跳板机 bastion-hop → mid-hop/.test(n)))
    assert.equal(byName.get('via-existing')?.jump, 'saved-jump')
    assert.ok(byName.get('via-existing')?.notes.some((n: string) => /经跳板机 saved-jump/.test(n)))
    assert.equal(r.body.skipped.length, 1)
    assert.equal(r.body.skipped[0].name, 'cmd-proxy')
    assert.equal(r.body.skipped[0].reason, 'proxy')
    assert.match(r.body.skipped[0].detail, /ProxyCommand/)
  })
})

test('GET /api/ssh-config/candidates：不传 path 默认 ~/.ssh/config；?path=~/... 也展开', async () => {
  writeSshFixture()
  await withServer(handleMiscRoute, makeCtx([]), async (base) => {
    const r = await request(base, '/api/ssh-config/candidates')
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(path.resolve(r.body.path), path.resolve(cfgFile), '默认路径 = ~/.ssh/config')
    assert.deepEqual(
      r.body.candidates.map((c: { name: string }) => c.name),
      ['prod-web', 'db']
    )
    assert.deepEqual(r.body.existingNames, [])

    const tilde = await request(base, '/api/ssh-config/candidates?path=' + encodeURIComponent('~/.ssh/config'))
    assert.equal(tilde.status, 200)
    assert.equal(tilde.body.ok, true)
    assert.equal(path.resolve(tilde.body.path), path.resolve(cfgFile), '~ 展开到当前用户 home')
  })
})

test('ssh-config：文件不存在 → 404 {ok:false,error}；方法不对 405；未知子路径 404', async () => {
  await withServer(handleMiscRoute, makeCtx([profile('a')]), async (base) => {
    const missingPath = path.join(sshDir, 'does-not-exist')
    const r = await request(base, '/api/ssh-config/candidates?path=' + encodeURIComponent(missingPath))
    assert.equal(r.status, 404)
    assert.equal(r.body.ok, false)
    assert.ok(typeof r.body.error === 'string' && r.body.error.length > 0, '要有可读 error')
    assert.equal(path.resolve(r.body.path), path.resolve(missingPath))
    assert.deepEqual(r.body.candidates, [])
    assert.deepEqual(r.body.skipped, [])
    assert.deepEqual(r.body.existingNames, ['a'])
    assert.ok(Array.isArray(r.body.warnings))

    const post = await request(base, '/api/ssh-config/candidates', 'POST')
    assert.equal(post.status, 405)
    assert.equal(post.body.ok, false)

    const sub = await request(base, '/api/ssh-config/other')
    assert.equal(sub.status, 404)
    assert.equal(sub.body.ok, false)
  })
})
