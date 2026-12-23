/**
 * 连接调试（`-v` / `-vv` / `-vvv`）—— 卡住时能看出「卡在哪一步、在等什么、等了多久」。
 *
 * 为什么单独一套（而不是继续用 `bastion.verboseLog` 布尔）：
 *   - 原来的 `verboseLog` 只 gate 了 zmodem 的几行 hex；连接阶段（代理/TCP/KEX/认证/MFA/菜单）
 *     只有成功/失败几句，卡住时是**静默**的，看不出在等谁；
 *   - `ssh -vvv` 的包级日志（ssh2 的 `debug` 回调）只在最深层有用，平时太吵；
 *   - 这里统一放 core：扩展（`src/connection.ts` / `sessions.ts`）与 CLI/桌面（`engine/connect.ts`）
 *     共用同一套级别、时间线格式、心跳与脱敏，避免两边说法不一致。
 *
 * 级别（与 ssh 对齐，可叠加：`-v -v -v` = `-vvv`）：
 *   0 = off（默认，什么都不打；原有日志行保持原样）
 *   1 = -v：阶段时间线（▶ 等 X / ✔ 完成 / ✘ 失败 / ⏳ 仍在等 X（已 Ns））
 *   2 = -vv：再加细节（`·` 开头的行：代理/认证方式/菜单/重试/主机密钥…）
 *   3 = -vvv：再加 ssh2 协议级日志（`ssh2>` 前缀）
 *
 * ⚠️ 只加日志，不改任何超时/流程/行为；等待心跳只是定时打印「还在等」。
 */

export type DebugLevel = 0 | 1 | 2 | 3

/** 把任意输入宽松归一成级别（数字 / off / v / vv / vvv / verbose / debug / 布尔…） */
export function parseDebugLevel(raw: unknown, fallback: DebugLevel = 0): DebugLevel {
  if (typeof raw === 'number') return Number.isFinite(raw) ? clampLevel(Math.trunc(raw)) : fallback
  if (typeof raw === 'boolean') return raw ? 2 : 0
  if (typeof raw !== 'string') return fallback
  const s = raw.trim().toLowerCase()
  if (!s) return fallback
  if (['off', 'none', 'no', 'false', '0'].includes(s)) return 0
  if (['v', '1', 'on', 'true', 'verbose', 'info'].includes(s)) return 1
  if (['vv', '2'].includes(s)) return 2
  if (['vvv', '3', 'debug', 'trace', 'all'].includes(s)) return 3
  if (/^-v+$/.test(s)) return clampLevel(s.length - 1) // "-v" / "-vv" / "-vvv"（字符串形态）
  if (s === '--verbose') return 1
  if (s === '--debug') return 3
  return fallback
}

function clampLevel(n: number): DebugLevel {
  return n >= 3 ? 3 : n <= 0 ? 0 : (n as DebugLevel)
}

/** 命令行里是不是调试旗标：`-v` / `-vv` / `-vvv`（以及 `--verbose`、`--debug`） */
export function isDebugFlag(arg: string): boolean {
  return /^-v+$/.test(arg) || arg === '--verbose' || arg === '--debug'
}

/**
 * 从 argv + 环境变量（`BASTIONSHELL_DEBUG`）取级别。
 *
 * 旗标可叠加（`-v -v -v` 等价 `-vvv`）；命令行和 env 同时给了取**较大**的。
 * `--verbose` 算 `-v`，`--debug` 算 `-vvv`。
 */
export function parseDebugLevelFromArgv(
  argv: readonly string[],
  env: Record<string, string | undefined> = {}
): DebugLevel {
  let n = 0
  for (const a of argv) {
    if (/^-v+$/.test(a)) n = Math.min(3, n + (a.length - 1))
    else if (a === '--verbose') n = Math.min(3, n + 1)
    else if (a === '--debug') n = 3
  }
  const fromEnv = parseDebugLevel(env.BASTIONSHELL_DEBUG)
  return clampLevel(Math.max(n, fromEnv))
}

/**
 * 扩展设置合成：新的 `bastion.debugLevel`（off/v/vv/vvv）与旧的 `bastion.verboseLog`（true 等价 `-vv`）。
 * 两者同时给取较大；`verboseLog` 是 boolean，非法值按关闭处理。
 */
export function effectiveDebugLevel(debugLevel: unknown, verboseLog: unknown): DebugLevel {
  const explicit = parseDebugLevel(debugLevel)
  return clampLevel(Math.max(explicit, verboseLog === true ? 2 : 0))
}

/**
 * 把 argv 里的调试旗标摘掉（放在命令前/后都行）；但 `--exec` 后面的值原样保留 ——
 * 要执行的命令本身就可能是 `-v`（例如 `run x --exec "-v"`），不能当旗标吞了。
 */
export function stripDebugFlags(argv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (isDebugFlag(a)) continue
    out.push(a)
    if (a === '--exec' && i + 1 < argv.length) out.push(argv[++i])
  }
  return out
}

/**
 * 脱敏：把已知敏感值（密码 / 口令 / 动态码…）抹成 `***`。
 *
 * 只抹长度 ≥ 3 的：太短的值（比如密码是 `ab`）硬抹会把正常日志毁掉；
 * 真实的密码/动态码不会那么短。宁可少抹也不要把日志弄得没法看。
 * （ssh2 自己的 debug 不会打印密码/密钥；这里主要防「服务器 debug 原文」与以后误加日志。）
 */
export function maskSecrets(text: string, secrets: Iterable<string | null | undefined>): string {
  let out = text
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < 3) continue
    if (out.includes(s)) out = out.split(s).join('***')
  }
  return out
}

// ── 全局默认级别 ────────────────────────────────────────────────────────────
// 扩展（log.ts）与 CLI（cli/main.ts）各自在启动/改设置时设置；tracer 默认动态读它 ——
// 扩展里「卡住时中途打开调试」也能立刻出心跳（tracer 一直读当前级别，不需要重连）。
let defaultLevel: DebugLevel = 0

export function setDefaultDebugLevel(level: DebugLevel): void {
  defaultLevel = level
}

export function getDefaultDebugLevel(): DebugLevel {
  return defaultLevel
}

/** 把毫秒格式化成给人看的：1234 → "1234ms"；超过 10s 用「12.3s」 */
export function fmtElapsed(ms: number): string {
  if (ms < 10_000) return `${Math.max(0, Math.round(ms))}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// ── Tracer ─────────────────────────────────────────────────────────────────

export interface DebugTracerOptions {
  /** 输出一行（扩展 → OutputChannel+文件；CLI → stderr；测试 → 数组）。行内不含时间戳。 */
  emit: (line: string) => void
  /** 动态读级别（默认读全局级别）。给了就优先用它。 */
  getLevel?: () => DebugLevel
  /** 时间源（测试可注入假时钟）；默认 Date.now */
  now?: () => number
  /** 等待心跳间隔（毫秒）；默认 5000 */
  heartbeatMs?: number
  /** 已知敏感值（每行输出前过一遍 maskSecrets） */
  secrets?: () => Iterable<string | null | undefined>
}

/** 一个「正在等」的阶段：`ok`/`fail` 谁先调谁生效（幂等） */
export interface DebugWait {
  /** 完成：`✔ X（123ms）`（detail 可选） */
  ok(detail?: string): void
  /** 失败/超时：`✘ X 失败/超时（123ms）：reason` */
  fail(reason?: string, opts?: { timedOut?: boolean }): void
  /** 已等多久（ms） */
  elapsed(): number
  /** 还在等吗 */
  readonly pending: boolean
}

interface WaitState {
  name: string
  startedAt: number
  timeoutMs?: number
  done: boolean
}

export class DebugTracer {
  private readonly emit: (line: string) => void
  private readonly getLevel: () => DebugLevel
  private readonly now: () => number
  private readonly heartbeatMs: number
  private readonly secrets: () => Iterable<string | null | undefined>
  private readonly startedAt: number
  private readonly waits: WaitState[] = []
  private hb: NodeJS.Timeout | null = null
  private disposed = false

  constructor(opts: DebugTracerOptions) {
    this.emit = opts.emit
    this.getLevel = opts.getLevel ?? getDefaultDebugLevel
    this.now = opts.now ?? Date.now
    this.heartbeatMs = Math.max(10, opts.heartbeatMs ?? 5000)
    this.secrets = opts.secrets ?? (() => [])
    this.startedAt = this.now()
  }

  /** 当前级别 */
  get level(): DebugLevel {
    return this.getLevel()
  }

  /** 是否达到某级别 */
  at(level: DebugLevel): boolean {
    return this.level >= level
  }

  /** 输出一行：`[+1234ms] msg`（带脱敏）；低于 level 不输出 */
  log(level: DebugLevel, msg: string): void {
    if (this.level < level) return
    const rel = this.now() - this.startedAt
    this.emit(`[+${Math.max(0, Math.round(rel))}ms] ${maskSecrets(msg, this.secrets())}`)
  }

  /** 一次性事实（`· ...`），默认级别 2（-vv） */
  info(level: DebugLevel, msg: string): void {
    this.log(level, `  · ${msg}`)
  }

  /**
   * 开始等一个阶段：立刻打 `▶ 等 X（detail；上限 Ns）`，之后每 heartbeatMs 打
   * `⏳ 仍在等 X（已 Ns）`；`ok`/`fail` 结束并停心跳。
   *
   * ⚠️ 即便当前级别是 0 也会登记 + 起心跳定时器（unref）：扩展里用户可能**卡住之后**才打开
   * 调试级别 —— 那时心跳已经在跑，最多 5 秒就能看到「⏳ 仍在等 X（已 Ns）」。级别 0 时不会输出任何行。
   * 多个 wait 嵌套时（例：等认证里的 MFA 输入），心跳只打**最内层**那个。
   */
  wait(level: DebugLevel, name: string, opts: { detail?: string; timeoutMs?: number } = {}): DebugWait {
    const st: WaitState = { name, startedAt: this.now(), timeoutMs: opts.timeoutMs, done: false }
    this.waits.push(st)
    const detailParts: string[] = []
    if (opts.detail) detailParts.push(opts.detail)
    if (opts.timeoutMs && opts.timeoutMs > 0) detailParts.push(`上限 ${Math.round(opts.timeoutMs / 1000)}s`)
    this.log(level, `▶ 等 ${name}${detailParts.length ? `（${detailParts.join('；')}）` : ''}`)
    this.ensureHeartbeat()
    const finish = (kind: 'ok' | 'fail', detail?: string, timedOut?: boolean): void => {
      if (st.done) return
      st.done = true
      const i = this.waits.indexOf(st)
      if (i >= 0) this.waits.splice(i, 1)
      const dur = fmtElapsed(this.now() - st.startedAt)
      if (kind === 'ok') {
        this.log(level, `✔ ${name}（${dur}）${detail ? `：${detail}` : ''}`)
      } else {
        const word = timedOut ? '超时' : '失败'
        this.log(level, `✘ ${name} ${word}（${dur}）${detail ? `：${detail}` : ''}`)
      }
      if (this.waits.length === 0) this.stopHeartbeat()
    }
    return {
      ok: (detail?: string) => finish('ok', detail),
      fail: (reason?: string, o?: { timedOut?: boolean }) => finish('fail', reason, o?.timedOut),
      elapsed: () => this.now() - st.startedAt,
      get pending() {
        return !st.done
      }
    }
  }

  /** 一次立即失败（用于没有先 wait 的意外错误）：`✘ msg` */
  fail(level: DebugLevel, msg: string): void {
    this.log(level, `✘ ${msg}`)
  }

  /** 把当前还挂着的 wait 全部按失败结束（error / close 时用） */
  failActive(reason?: string, opts: { timedOut?: boolean } = {}): void {
    for (const w of this.waits.slice()) w.done = true
    const active = this.waits.splice(0, this.waits.length)
    for (const st of active) {
      const dur = fmtElapsed(this.now() - st.startedAt)
      const word = opts.timedOut ? '超时' : '失败'
      this.log(1, `✘ ${st.name} ${word}（${dur}）${reason ? `：${reason}` : ''}`)
    }
    this.stopHeartbeat()
  }

  /** ssh2 的 debug 回调：级别 ≥3 时逐行打 `ssh2> ...` */
  ssh(msg: string): void {
    if (this.level < 3) return
    for (const raw of String(msg).split('\n')) {
      const line = raw.replace(/\r$/, '')
      if (!line.trim()) continue
      // ssh2 的 debug 可能多行；逐行加前缀，别把整个多行块塞成一行
      this.log(3, `ssh2> ${line}`)
    }
  }

  /** 停掉心跳并清空等待（连接收尾时调用） */
  dispose(): void {
    this.disposed = true
    this.waits.length = 0
    this.stopHeartbeat()
  }

  private ensureHeartbeat(): void {
    if (this.hb || this.disposed) return
    this.hb = setInterval(() => {
      if (this.waits.length === 0 || this.disposed) {
        this.stopHeartbeat()
        return
      }
      if (this.level < 1) return
      const w = this.waits[this.waits.length - 1]
      const sec = Math.max(1, Math.round((this.now() - w.startedAt) / 1000))
      const cap = w.timeoutMs && w.timeoutMs > 0 ? ` / 上限 ${Math.round(w.timeoutMs / 1000)}s` : ''
      this.log(1, `⏳ 仍在等 ${w.name}（已 ${sec}s${cap}）`)
    }, this.heartbeatMs)
    // 别让心跳定时器拖住进程退出（CLI 失败退出 / 测试进程）
    this.hb.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.hb) {
      clearInterval(this.hb)
      this.hb = null
    }
  }
}
