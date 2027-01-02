/**
 * 桌面版性能监控采样服务（CLI `ui` 的 `GET /api/monitor?profile=` 用）。
 *
 * 与扩展底栏监控（`src/monitor.ts`）同一套语义：
 *   - **只支持直连档案**（堡垒机会话的 exec 落在堡垒机上，不是目标机 → supported:false）；
 *   - 采样命令 / 解析 / 差值计算复用 `core/sysMonitor`（CPU 两次采样差值、内存/Swap、负载、
 *     网络 rx/tx 速率、磁盘 `/`）—— 这里不重新实现解析；
 *   - 桌面 React 每 2s 轮询；同一 profile **2s 内复用上一次结果**（缓存），
 *     **30s 无请求自动断连/清理定时器**（`timer.unref()`，不阻止进程退出）；
 *   - 用 `engine/connect.connectProfile` 建**独立** SSH 连接（不复用界面会话的连接，不占 PTY，
 *     密码来自 `ExtraRouteCtx.secrets(name)`，代理 `--proxy` 优先于档案 proxy）；
 *   - 失败一律 `{ ok:true, supported:false, profile, error }`，不抛 500 给 UI。
 *
 * 第一次采样（或上次快照太旧）会自动取**两次**快照（间隔约 300ms），这样首次请求也能拿到
 * `cpuPct` / `netRxBps`（否则第一次只有累积值，UI 要等 4 秒才有 CPU 数字）。
 */

import { connectProfile } from '../engine/connect'
import type { EngineProfile } from '../engine/profiles'
import {
  MONITOR_COMMAND,
  STALE_GAP_SEC,
  computeMetrics,
  parseMonitorOutput,
  type MonitorMetrics,
  type SysSnapshot
} from '../core/sysMonitor'

/** 同一 profile 的采样缓存时间（React 轮询间隔也是 2s） */
export const MONITOR_CACHE_MS = 2000
/** 无请求多久后断开独立连接 / 清理状态（30s） */
export const MONITOR_IDLE_MS = 30_000
/** 首次采样两次快照的间隔（算 CPU/网络差值用） */
export const MONITOR_SAMPLE_GAP_MS = 300
/** 单次 exec 采样上限（超时按失败处理，避免挂死） */
export const MONITOR_EXEC_TIMEOUT_MS = 8000

export interface MonitorSample {
  /** 采样时刻（毫秒时间戳） */
  at: number
  /** CPU 使用率 0–100（两次采样的差值；1 位小数） */
  cpuPct?: number
  /** 每核 CPU%（详情用） */
  cpuCorePct?: number[]
  coreCount: number
  /** 内存使用率 0–100（1 位小数） */
  memPct: number
  /** 已用 / 总内存（MB，1 位小数；桌面顶栏显示用） */
  memUsedMB: number
  memTotalMB: number
  /** 原始字节数（给需要精确值的调用方） */
  memUsed: number
  memTotal: number
  swapPct: number
  swapUsedMB: number
  swapTotalMB: number
  load: [number, number, number]
  /** 网络速率（字节/秒）；首次采样也能拿到（自动双快照） */
  netRxBps?: number
  netTxBps?: number
  netIface?: string
  disk?: { mount: string; usedPct: number; usedMB: number; totalMB: number }
  uptimeSec: number
}

export interface MonitorResult {
  ok: true
  supported: boolean
  profile: string
  sample?: MonitorSample
  error?: string
  /** true = 这次是 2s 缓存命中（没重新连/没重新采样） */
  cached?: boolean
}

// ───────────────────────── 依赖注入（测试用假连接） ─────────────────────────

/** 采样只需要 ssh2 Client 的 exec/end（结构最小化，测试可塞假的） */
export interface MonitorExecStream {
  on(ev: 'data', cb: (d: Buffer | string) => void): unknown
  on(ev: 'close', cb: (code?: number) => void): unknown
  stderr?: { on(ev: 'data', cb: (d: Buffer | string) => void): unknown }
}

export interface MonitorClient {
  exec(command: string, cb: (err: Error | null | undefined, stream: MonitorExecStream) => void): void
  end(): void
}

export interface MonitorConnectOptions {
  password?: string
  proxy?: string
  log?: (msg: string) => void
  hostKey?: 'known_hosts' | 'strict' | 'off'
  knownHostsFile?: string
  profiles?: readonly EngineProfile[]
  hopSecret?: (hop: EngineProfile) => Promise<string | undefined> | string | undefined
}

/** 建独立连接（默认 `connectProfile`；测试注入假实现） */
export type MonitorConnector = (
  profile: EngineProfile,
  opts: MonitorConnectOptions
) => Promise<{ client: MonitorClient }>

/** 默认连接器：与 CLI 其它命令同一套（known_hosts 默认；--proxy 覆盖档案 proxy；支持跳板机） */
const defaultConnector: MonitorConnector = async (profile, opts) => {
  const conn = await connectProfile(profile, {
    password: opts.password,
    proxy: opts.proxy,
    log: opts.log,
    hostKey: opts.hostKey ?? 'known_hosts',
    knownHostsFile: opts.knownHostsFile,
    profiles: opts.profiles,
    hopSecret: opts.hopSecret
  })
  return { client: conn.client as unknown as MonitorClient }
}

export interface MonitorRequestCtx {
  /** 取档案密码/口令（ExtraRouteCtx.secrets） */
  secrets: (profileName: string) => Promise<string>
  /** 全部连接档案（用于解析跳板机 `profile.jump`） */
  profiles?: readonly EngineProfile[]
  /** CLI `--proxy`（覆盖档案 proxy；没传按档案 proxy） */
  proxy?: string
  /** CLI `--host-key`（默认 known_hosts：首次记录、之后必须一致） */
  hostKey?: 'known_hosts' | 'strict' | 'off'
  /** CLI `--known-hosts`（默认 ~/.ssh/known_hosts；e2e 用临时文件避免写用户真实文件） */
  knownHostsFile?: string
  log?: (msg: string) => void
}

export interface MonitorServiceDeps {
  connect?: MonitorConnector
  now?: () => number
  /** 默认 2000ms */
  cacheMs?: number
  /** 默认 30000ms */
  idleMs?: number
  /** 首次双快照间隔；默认 300ms（0 = 不等，测试用） */
  gapMs?: number
  execTimeoutMs?: number
  log?: (msg: string) => void
}

export interface MonitorService {
  sample(profile: EngineProfile, ctx: MonitorRequestCtx): Promise<MonitorResult>
  /** 立即断开所有独立连接并清掉定时器（测试/收尾用；平时靠 30s 空闲自动释放） */
  closeAll(): void
  /** 当前活跃的独立连接数（测试/诊断） */
  activeCount(): number
}

// ───────────────────────── 纯函数（可单测） ─────────────────────────

/** 按档案名找档案：精确 name → 忽略大小写 name → 别名 → host（与 engine/profiles.findProfile 同款） */
export function findMonitorProfile(profiles: EngineProfile[], name: string): EngineProfile | undefined {
  const raw = (name ?? '').trim()
  const want = raw.toLowerCase()
  if (!want) return undefined
  return (
    profiles.find((p) => p.name === raw) ??
    profiles.find((p) => p.name.toLowerCase() === want) ??
    profiles.find((p) => (p.aliases ?? []).some((a) => a.toLowerCase() === want)) ??
    profiles.find((p) => p.host.toLowerCase() === want)
  )
}

function toMB(bytes: number): number {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round((n / (1024 * 1024)) * 10) / 10
}

/** `core/sysMonitor` 的指标 → 桌面 API 的 sample 形状（纯函数） */
export function metricsToSample(m: MonitorMetrics, at: number): MonitorSample {
  const sample: MonitorSample = {
    at,
    ...(m.cpuPct !== undefined ? { cpuPct: m.cpuPct } : {}),
    ...(m.cpuCorePct && m.cpuCorePct.length > 0 ? { cpuCorePct: m.cpuCorePct } : {}),
    coreCount: m.coreCount,
    memPct: m.memPct,
    memUsedMB: toMB(m.memUsed),
    memTotalMB: toMB(m.memTotal),
    memUsed: m.memUsed,
    memTotal: m.memTotal,
    swapPct: m.swapPct,
    swapUsedMB: toMB(m.swapUsed),
    swapTotalMB: toMB(m.swapTotal),
    load: m.load,
    ...(m.netRxPerSec !== undefined ? { netRxBps: m.netRxPerSec, netTxBps: m.netTxPerSec ?? 0 } : {}),
    ...(m.netIface ? { netIface: m.netIface } : {}),
    ...(m.disk
      ? { disk: { mount: m.disk.mount, usedPct: m.disk.usedPct, usedMB: toMB(m.disk.used), totalMB: toMB(m.disk.total) } }
      : {}),
    uptimeSec: m.uptimeSec
  }
  return sample
}

/** 非 Linux（没有 /proc）判定：命令 exit 3 或输出 `::nosys` */
export function isNoSysResult(r: { output: string; exitCode?: number }): boolean {
  return r.exitCode === 3 || /(^|\n)::nosys[ \t]*(\n|$)/.test(r.output)
}

// ───────────────────────── 采样服务 ─────────────────────────

interface ExecSample {
  output: string
  exitCode?: number
  error?: string
}

/** 在独立连接上跑一次只读采样命令（`client.exec`，不占 PTY） */
function runMonitorExec(client: MonitorClient, timeoutMs: number): Promise<ExecSample> {
  return new Promise<ExecSample>((resolve) => {
    let output = ''
    let settled = false
    const finish = (r: ExecSample): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => finish({ output, error: `采样超时（${Math.round(timeoutMs / 1000)}s 没返回）` }), timeoutMs)
    timer.unref?.()
    try {
      client.exec(MONITOR_COMMAND, (err, stream) => {
        if (err || !stream) {
          finish({ output, error: err?.message ?? '打开 exec 通道失败' })
          return
        }
        try {
          stream.on('data', (d: Buffer | string) => {
            output += typeof d === 'string' ? d : d.toString('utf8')
          })
          stream.stderr?.on('data', (d: Buffer | string) => {
            output += typeof d === 'string' ? d : d.toString('utf8')
          })
          stream.on('close', (code?: number) => {
            finish({ output, exitCode: typeof code === 'number' ? code : undefined })
          })
        } catch (e) {
          finish({ output, error: (e as Error).message })
        }
      })
    } catch (e) {
      finish({ output, error: (e as Error).message })
    }
  })
}

function sleep(ms: number): Promise<void> {
  // 不 unref：首次双快照只等 ~300ms，保持可预期（30s 空闲定时器与 exec 超时才 unref）
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function createMonitorService(deps: MonitorServiceDeps = {}): MonitorService {
  const now = deps.now ?? Date.now
  const cacheMs = Math.max(0, deps.cacheMs ?? MONITOR_CACHE_MS)
  const idleMs = Math.max(0, deps.idleMs ?? MONITOR_IDLE_MS)
  const gapMs = Math.max(0, deps.gapMs ?? MONITOR_SAMPLE_GAP_MS)
  const execTimeoutMs = Math.max(100, deps.execTimeoutMs ?? MONITOR_EXEC_TIMEOUT_MS)
  const connect: MonitorConnector = deps.connect ?? defaultConnector
  const baseLog = deps.log ?? (() => undefined)

  interface State {
    client: MonitorClient
    prev: SysSnapshot | null
    prevAt: number
    idleTimer?: NodeJS.Timeout
    released: boolean
  }

  const states = new Map<string, State>()
  /** 采样结果缓存（成功/失败都缓存 cacheMs，避免 2s 内重复连接/重复采） */
  const cache = new Map<string, { at: number; result: MonitorResult }>()
  /** 同一 profile 正在采的请求（并发轮询合并成一次） */
  const pending = new Map<string, Promise<MonitorResult>>()

  const release = (key: string, why?: string): void => {
    const st = states.get(key)
    if (!st) return
    states.delete(key)
    st.released = true
    if (st.idleTimer) clearTimeout(st.idleTimer)
    st.idleTimer = undefined
    try {
      st.client.end()
    } catch {
      /* 已经断了 */
    }
    if (why) baseLog(`监控连接已释放（${key}）：${why}`)
  }

  const touchIdle = (key: string, st: State): void => {
    if (st.released) return
    if (st.idleTimer) clearTimeout(st.idleTimer)
    st.idleTimer = setTimeout(() => release(key, `${Math.round(idleMs / 1000)}s 无轮询`), idleMs)
    st.idleTimer.unref?.()
  }

  const unsupported = (profile: string, error: string, at: number, key: string): MonitorResult => {
    const result: MonitorResult = { ok: true, supported: false, profile, error }
    cache.set(key, { at, result })
    return result
  }

  const doSample = async (
    profile: EngineProfile,
    ctx: MonitorRequestCtx,
    key: string
  ): Promise<MonitorResult> => {
    const log = ctx.log ?? baseLog
    let st = states.get(key)
    try {
      if (!st) {
        // 密码/口令：优先现取（DPAPI）；key 认证没有口令也行（空串）。
        let password = ''
        try {
          password = (await ctx.secrets(profile.name)) || ''
        } catch (e) {
          log(`监控取密码失败（${profile.name}）：${(e as Error).message}`)
        }
        const conn = await connect(profile, {
          password: password || undefined,
          proxy: ctx.proxy,
          log,
          hostKey: ctx.hostKey ?? 'known_hosts',
          knownHostsFile: ctx.knownHostsFile,
          ...(ctx.profiles ? { profiles: ctx.profiles } : {}),
          ...(profile.jump?.trim()
            ? {
                hopSecret: async (hop) => {
                  try {
                    return (await ctx.secrets(hop.name)) || undefined
                  } catch {
                    return undefined
                  }
                }
              }
            : {})
        })
        st = { client: conn.client, prev: null, prevAt: 0, released: false }
        states.set(key, st)
      }
      touchIdle(key, st)

      // 上次快照太旧（>30s；正常会被空闲释放清掉，这里是兜底）→ 当没有基线，重新双采样
      let baseline: SysSnapshot | null = st.prev
      if (baseline && now() - st.prevAt > STALE_GAP_SEC * 1000) baseline = null

      let first: SysSnapshot | null = null
      if (!baseline) {
        const r0 = await runMonitorExec(st.client, execTimeoutMs)
        if (isNoSysResult(r0)) {
          release(key, '非 Linux（没有 /proc）')
          return unsupported(profile.name, '非 Linux（没有 /proc，不支持性能监控）', now(), key)
        }
        const snap0 = parseMonitorOutput(r0.output)
        if (!snap0) {
          const why = r0.error ?? `采样输出解析失败（退出码 ${r0.exitCode ?? '?'}）`
          release(key, '首次采样失败')
          return unsupported(profile.name, why, now(), key)
        }
        first = snap0
        if (gapMs > 0) await sleep(gapMs)
        if (st.released) {
          return { ok: true, supported: false, profile: profile.name, error: '监控连接已释放' }
        }
      }

      const r1 = await runMonitorExec(st.client, execTimeoutMs)
      if (isNoSysResult(r1)) {
        release(key, '非 Linux（没有 /proc）')
        return unsupported(profile.name, '非 Linux（没有 /proc，不支持性能监控）', now(), key)
      }
      const cur = parseMonitorOutput(r1.output)
      if (!cur) {
        const why = r1.error ?? `采样输出解析失败（退出码 ${r1.exitCode ?? '?'}）`
        release(key, '采样失败')
        return unsupported(profile.name, why, now(), key)
      }
      if (st.released) {
        return { ok: true, supported: false, profile: profile.name, error: '监控连接已释放' }
      }

      const m = computeMetrics(baseline ?? first, cur)
      st.prev = cur
      st.prevAt = now()
      const at = now()
      const result: MonitorResult = { ok: true, supported: true, profile: profile.name, sample: metricsToSample(m, at) }
      cache.set(key, { at, result })
      touchIdle(key, st)
      return result
    } catch (e) {
      const why = (e as Error).message || '连接失败'
      release(key, `采样/连接失败：${why}`)
      log(`监控采样失败（${profile.name}）：${why}`)
      return unsupported(profile.name, why, now(), key)
    }
  }

  return {
    async sample(profile, ctx) {
      const key = profile.name
      if (profile.mode !== 'direct') {
        return { ok: true, supported: false, profile: key, error: '仅直连档案支持性能监控（堡垒机档案不提供）' }
      }
      const cached = cache.get(key)
      if (cached && now() - cached.at < cacheMs) {
        return { ...cached.result, cached: true }
      }
      const flight = pending.get(key)
      if (flight) return flight
      const p = doSample(profile, ctx, key)
      pending.set(key, p)
      try {
        return await p
      } finally {
        if (pending.get(key) === p) pending.delete(key)
      }
    },
    closeAll() {
      for (const key of [...states.keys()]) release(key)
      cache.clear()
      pending.clear()
    },
    activeCount() {
      return states.size
    }
  }
}
