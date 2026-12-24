/**
 * 无头会话上的 ZMODEM（rz）上传。
 *
 * 对应扩展 `terminal.ts#upload` 的 rz 分支：同一个 `ZmodemSessionController` +
 * `NodeFsZmodemIo`，覆盖模式语义一致（`skip` → `rz` / `overwrite` → `rz -y` /
 * `rename` → `rz -E`）；返回 `{skipped, mode, error?}`，直接喂给
 * `core/deployPlan#judgeUploadFailure` 判定「跳过不算失败 / 覆盖模式有拒收算失败」。
 *
 * 和扩展的差别只在「数据流怎么接管」：
 *   - 扩展的 `BastionTerminal` 自己就是唯一的数据出口，zmodem 控制器直接接在它前面；
 *   - `EngineSession` 的 `onData` 是**只增不减**的旁路监听，没法把原始字节从它手里抢走。
 *     所以这里用一个 `SwitchableChannel` 包住 `ShellChannel` 再交给 `EngineSession`：
 *     上传期间通道的数据改道给 zmodem 控制器，结束/失败后立刻还原；
 *     控制器认为「不是 ZMODEM 协议」的字节（rz 自己打印的报错、退出后的 shell 提示符）
 *     仍然透传给 `EngineSession`（`screenTail()` 才看得到远端原文，上传后也能等回提示符）。
 *
 * 生命周期：每个 `(档案, 主机)` 会话建一个 `SwitchableChannel`，`EngineSession` 用它构造；
 * 每次上传调用 `uploadViaZmodem(tap, session, paths, opts)`。
 */

import { ZmodemSessionController, type OverwriteMode, type ZmodemEventPayload } from '../core/zmodem'
import { NodeFsZmodemIo } from '../core/zmodemIo'
import { detectPrompt, resolveMenuHints, type MenuHints } from '../core/menu'
import { tailText } from '../core/screen'
import type { EngineSession, ShellChannel } from './session'

/** 与扩展 `terminal.upload()` 对齐的返回值（`judgeUploadFailure` 直接吃这个形状） */
export interface ZmodemUploadResult {
  /** 被跳过 / 对端拒收的文件名（basename） */
  skipped: string[]
  mode: OverwriteMode
  /** 上传过程报错（抛出来的异常）；跳过/拒收不写这里，由 judgeUploadFailure 按 mode 判定 */
  error?: string
}

/**
 * 覆盖模式：显式参数 > `BASTIONSHELL_OVERWRITE` > `skip`（与 CLI 其它传输一致）。
 * 非法值一律按 `skip`，不猜。
 */
export function resolveUploadMode(override?: string | null, env: NodeJS.ProcessEnv = process.env): OverwriteMode {
  const raw = (override ?? env.BASTIONSHELL_OVERWRITE ?? 'skip').trim().toLowerCase()
  return raw === 'overwrite' || raw === 'rename' ? raw : 'skip'
}

const RZ_FLAG: Record<OverwriteMode, string> = { skip: '', overwrite: ' -y', rename: ' -E' }

/** 给日志/报告看的人话：`覆盖模式：overwrite（覆盖，rz -y）` */
export function describeUploadMode(mode: OverwriteMode): string {
  const label = { skip: '跳过', overwrite: '覆盖', rename: '改名' }[mode]
  return `覆盖模式：${mode}（${label}${mode === 'skip' ? '' : `，rz${RZ_FLAG[mode]}`}）`
}

/**
 * 可切换数据出口的 `ShellChannel` 包装。
 *
 * - 正常状态：底层通道的 `data` 原样交给注册在它上面的回调（`EngineSession` 的缓冲区/exec）；
 * - `takeOver(sink)` 之后：`data` 只给 sink（zmodem 控制器），`EngineSession` 收不到协议字节；
 * - `passThrough(d)`：控制器判定「不是 ZMODEM 协议」的字节仍然喂给 `EngineSession`；
 * - `release()`：还原，之后的数据照常给 `EngineSession`（上传后等提示符/执行命令）。
 *
 * 必须**先**用 `new EngineSession(name, tap)` 构造会话，再在需要时 `takeOver`。
 * 同一个会话可以反复 takeOver/release（多次上传）。
 */
export class SwitchableChannel implements ShellChannel {
  private readonly dataCbs: Array<(d: Buffer) => void> = []
  private readonly closeCbs: Array<() => void> = []
  private sink: ((d: Buffer) => void) | null = null
  private closed = false

  constructor(private readonly inner: ShellChannel) {
    inner.on('data', (d: Buffer) => {
      if (this.closed) return
      if (this.sink) {
        this.sink(d)
        return
      }
      for (const cb of this.dataCbs) cb(d)
    })
    inner.on('close', () => {
      this.closed = true
      for (const cb of this.closeCbs) cb()
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 当前是否处于 zmodem 接管状态 */
  get isTakenOver(): boolean {
    return this.sink !== null
  }

  write(d: string | Buffer): boolean | void {
    return this.inner.write(d)
  }

  on(ev: 'data', cb: (d: Buffer) => void): unknown
  on(ev: 'close', cb: () => void): unknown
  on(ev: 'data' | 'close', cb: ((d: Buffer) => void) | (() => void)): unknown {
    if (ev === 'data') this.dataCbs.push(cb as (d: Buffer) => void)
    else this.closeCbs.push(cb as () => void)
    return this
  }

  setWindow?(rows: number, cols: number, height: number, width: number): void {
    try {
      this.inner.setWindow?.(rows, cols, height, width)
    } catch {
      /* 通道已关就算了 */
    }
  }

  /** 开始接管：之后通道的原始字节只给 sink（zmodem 控制器） */
  takeOver(sink: (d: Buffer) => void): void {
    this.sink = sink
  }

  /** 还原：之后的数据照常交给 EngineSession */
  release(): void {
    this.sink = null
  }

  /** 控制器确认「不是 ZMODEM 协议」的字节：绕过 sink 原样喂给 EngineSession（屏显/提示符） */
  passThrough(d: Buffer): void {
    if (this.closed) return
    for (const cb of this.dataCbs) cb(d)
  }
}

export interface ZmodemUploadOptions {
  /** 覆盖模式；不传读 `BASTIONSHELL_OVERWRITE`（默认 skip） */
  overwrite?: OverwriteMode
  /** 取远端屏幕尾部（对端拒收时报原因用）；默认 `session.tail(12)` */
  screenTail?: () => string
  log?: (msg: string) => void
  /** 等 rz 就绪的超时（默认 10s，与 controller 默认一致） */
  rzTimeoutMs?: number
  /** 上传结束后等 shell 提示符回来（默认 5000ms；等不到不报错，只记日志 —— 与扩展一致） */
  shellWaitMs?: number
  /** 等提示符时的轮询间隔（默认 50ms；测试可调小） */
  pollMs?: number
  /** 菜单识别规则（提示符判定用）；默认读共享 `menuHints.jsonc` */
  hints?: MenuHints
  /** 不等待提示符（测试/特殊场景）；默认 false */
  skipShellWait?: boolean
  /**
   * @internal 测试注入：替换真实的 `ZmodemSessionController`
   * （单测用假控制器验证「接管 → 发文件 → 事件/报错 → 还原 → 等提示符」这条管线；
   *  真实协议由真机 e2e 覆盖，见 C:/Temp/zmodem-upload-e2e.cjs）。
   */
  createController?: (hooks: {
    writeToSession: (d: Buffer) => void
    forwardToTerminal: (d: Buffer) => void
    screenTail: () => string
  }) => ZmodemControllerLike
}

/** `uploadViaZmodem` 用到的控制器最小接口（`ZmodemSessionController` 满足它） */
export interface ZmodemControllerLike {
  on(ev: 'event', cb: (p: ZmodemEventPayload) => void): unknown
  consume(d: Buffer): void
  sendFiles(paths: string[], opts: { overwrite?: OverwriteMode; screenTail?: () => string }): Promise<void>
  destroy(): void
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 上传结束后等「shell 又接管了」的信号（提示符回来）。
 *
 * 为什么必须等：zmodem 协议在本地 `close()` 返回 ≠ 远端 `rz` 已经退出。那个窗口里
 * 发过去的命令会被 `rz` 当成协议数据吃掉（扩展真机实测 10 次里 5 次，且正好表现为
 * exec 的静止兜底）。等不到也不报错 —— 只是慢一点，跟扩展 `waitShellBackAfterTransfer` 一致。
 */
async function waitShellBack(
  session: EngineSession,
  hints: MenuHints,
  timeoutMs: number,
  pollMs: number
): Promise<boolean> {
  if (timeoutMs <= 0) return false
  let fresh = ''
  // 注意：这里的回调在上传期间也会收到「非协议字节」（rz 报错/退出后的提示符，
  // 由 SwitchableChannel.passThrough 透传进来），所以从上传开始就累积，而不是等 release 之后。
  session.onData((d) => {
    if (fresh.length < 512 * 1024) fresh += d.toString('utf8')
  })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const tail = tailText(fresh, 20)
    if (tail && detectPrompt(tail, 'shellPrompt', hints)) return true
    if (session.isClosed) return false
    if (Date.now() >= deadline) return false
    await sleep(Math.max(5, Math.min(pollMs, deadline - Date.now())))
  }
}

/**
 * 在无头会话上用 `rz` 上传文件（ZMODEM）。
 *
 * - `tap` 必须是构造该 `EngineSession` 时传入的 `SwitchableChannel`（否则接管不到数据）；
 * - 返回 `{skipped, mode, error?}`，语义与 `terminal.upload` 对齐：
 *   - 上传抛错 → `error` 有值；
 *   - 对端跳过/拒收 → 文件名进 `skipped`（skip 模式为正常跳过，overwrite/rename 模式由
 *     `judgeUploadFailure` 判失败）；
 * - 失败也会还原数据通道（不会把会话永久卡在 zmodem 接管状态）。
 */
export async function uploadViaZmodem(
  tap: SwitchableChannel,
  session: EngineSession,
  paths: string[],
  opts: ZmodemUploadOptions = {}
): Promise<ZmodemUploadResult> {
  const log = opts.log ?? (() => undefined)
  const mode = resolveUploadMode(opts.overwrite)
  const skipped: string[] = []
  const eventErrors: string[] = []
  let error: string | undefined
  if (paths.length === 0) return { skipped: [], mode }

  log(`ZMODEM 上传 ${paths.length} 个文件：${describeUploadMode(mode)}`)
  const hints = opts.hints ?? resolveMenuHints(() => undefined)
  const screenTail = opts.screenTail ?? (() => session.tail(12))
  const writeToSession = (d: Buffer): void => session.write(d)
  // 非协议字节（rz 的提示/报错、退出后的 shell 提示符）照常喂给会话屏显
  const forwardToTerminal = (d: Buffer): void => tap.passThrough(d)
  const zc: ZmodemControllerLike = opts.createController
    ? opts.createController({ writeToSession, forwardToTerminal, screenTail })
    : new ZmodemSessionController(
        `deploy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        writeToSession,
        forwardToTerminal,
        new NodeFsZmodemIo(
          () => null,
          () => ''
        ),
        { rzTimeoutMs: opts.rzTimeoutMs }
      )
  const onEvent = (p: ZmodemEventPayload): void => {
    if (p.type === 'skip' && p.name) {
      skipped.push(p.name)
      log(`ZMODEM 跳过 ${p.name}：${p.message ?? ''}`)
    } else if (p.type === 'error' && p.message) {
      eventErrors.push(p.message)
      log(`ZMODEM 错误：${p.message}`)
    } else if (p.type === 'info' && p.message) {
      log(`ZMODEM：${p.message}`)
    }
  }
  zc.on('event', onEvent)

  tap.takeOver((d) => zc.consume(d))
  try {
    await zc.sendFiles(paths, { overwrite: mode, screenTail })
  } catch (e) {
    error = (e as Error)?.message ?? String(e)
    log(`ZMODEM 上传失败：${error}`)
  } finally {
    // 先还原数据通道，再销毁控制器：顺序不能反（反了会把 release 之后到的字节喂给已销毁的控制器）
    tap.release()
    try {
      zc.destroy()
    } catch {
      /* ignore */
    }
  }

  // 上传失败也可能已经有一部分文件传过去了；skipped 事件照实保留。
  // 出错时如果上层只给了 error（没有异常），把事件里的错误也捎上，避免「有报错但 error 为空」。
  if (!error && eventErrors.length > 0) error = eventErrors.join('；')

  if (!opts.skipShellWait) {
    const backed = await waitShellBack(session, hints, opts.shellWaitMs ?? 5000, opts.pollMs ?? 50)
    if (!backed) {
      log('上传后没等到 shell 提示符（远端 rz 可能收尾较慢）—— 后面的命令可能不会被接受')
    }
  }

  return { skipped: skipped.slice(), mode, ...(error ? { error } : {}) }
}

/** 测试/工具用：判断一段文本里有没有 shell 提示符（复用 core/menu 的规则） */
export function hasShellPrompt(text: string, hints?: MenuHints): boolean {
  return detectPrompt(text, 'shellPrompt', hints ?? resolveMenuHints(() => undefined))
}
