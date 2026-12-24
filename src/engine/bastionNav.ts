/**
 * 无头堡垒机菜单导航（CLI / 部署引擎用）。
 *
 * 和扩展 `sessions.ts#openSessionToHost` 是**同一套流程与同一套判定**：
 *   等主菜单 → 输目标机 → （资产列表：一个 IP 搜出多条）→ 选用户 → 等 shell 提示符
 * 区别只在宿主：
 *   - 扩展跑在 VS Code 终端 + 弹窗（QuickPick 选资产）；
 *   - 这里跑在 `EngineSession` 上，**不弹任何 UI** —— 需要人做的选择（多条资产）直接抛
 *     带候选列表的可读错误，让部署任务写 `assetId` / `assetPolicy` 或让调用方重试。
 *
 * 判定逻辑全部复用 `core/menu` 的纯函数（`HOST_STEP` / `SHELL_STEP` /
 * `detectPrompt` / `judgeAfterHost` / `decideAsset` / `parseAssetTable` / `planAfterHost` …），
 * 这里**不复制任何正则**；区别只在于读屏方式：
 *   - 扩展用 `BastionTerminal.markOutput/readSince/settleScreen`；
 *   - 这里在无头会话上自己攒一份原始字节流，语义相同（去 ANSI + `\r` 只留最后一段）。
 *
 * 超时/未识别一律给**可读错误**：说明卡在哪一步、附上屏幕最后几行、并指出该把规则
 * 补进 `menuHints.jsonc` 的哪一组（`hostPrompt` / `assetPrompt` / `userPrompt` / `shellPrompt`）。
 * 这一点和扩展不同：扩展认不出来会退回固定 sleep 继续硬闯（人盯着屏幕能补救），
 * 无头部署里「把 IP / 用户序号打进未知界面」的代价太大 —— 宁可报错让人补规则。
 */

import {
  AFTER_HOST_TIMING,
  HOST_STEP,
  SHELL_STEP,
  assetOptions,
  decideAsset,
  describeAssets,
  detectPrompt,
  hintsToRegexes,
  judgeAfterHost,
  parseAssetTable,
  planAfterHost,
  resolveMenuHints,
  shouldSelectUser,
  type AssetCandidate,
  type MenuHintKey,
  type MenuHints,
  type MenuStep
} from '../core/menu'
import { safeReadStart, tailText } from '../core/screen'

// ───────────────────────── 会话 / 读屏的最小接口 ─────────────────────────

/**
 * 导航需要会话提供的东西。`EngineSession` 结构上满足它；单测可以塞假会话。
 *
 * 注意不直接 import `EngineSession`：为了能用假会话测「分块/分屏/旧画面」，
 * 也避免 engine 内部模块互相拉扯（类型上仍是同一个结构）。
 */
export interface NavSession {
  write(data: string | Buffer): void
  tail(maxLines?: number): string
  onData(cb: (d: Buffer) => void): void
  onClose(cb: () => void): void
  readonly isClosed?: boolean
}

/** 屏幕标记：从这一刻起画的画面才算「这次操作的新画面」 */
export interface NavMark {
  at: number
  len: number
}

export interface NavTiming {
  /** 等主菜单（提示输目标机） */
  hostStep: MenuStep
  /** 等目标机 shell 提示符 */
  shellStep: MenuStep
  /** 输完目标机后，等「资产列表 / 选用户 / shell / 回主菜单」的总预算 */
  afterHostTimeoutMs: number
  /** 认不出任何提示时，按老行为先等多久再发 userChoice（仅 fallbackOnUnknown 时） */
  fallbackSleepMs: number
  /** awaitScreen 里每一段画面的静置时间 */
  quietMs: number
  /** 分屏最多等几轮（与 sessions.ts 的 awaitScreen 一致） */
  maxRounds: number
}

/**
 * 默认时间参数：与扩展一致（HOST_STEP / SHELL_STEP / AFTER_HOST_TIMING），
 * 测试里可以整体或逐项注入短时间。
 */
export const DEFAULT_NAV_TIMING: NavTiming = {
  hostStep: { ...HOST_STEP },
  shellStep: { ...SHELL_STEP },
  afterHostTimeoutMs: AFTER_HOST_TIMING.timeoutMs,
  fallbackSleepMs: AFTER_HOST_TIMING.fallbackSleepMs,
  quietMs: 900,
  maxRounds: 4
}

export type BastionNavErrorCode =
  | 'bad-host'
  | 'main-menu'
  | 'asset-choice'
  | 'ip-rejected'
  | 'after-host'
  | 'shell-timeout'
  | 'closed'

export interface BastionNavErrorExtra {
  /** 资产列表里解析出来的候选（asset-choice 时给调用方展示/重试） */
  candidates?: AssetCandidate[]
  /** 结构化选项（`{id,label,hint}`，与 `assetOptions` 一致） */
  options?: Array<{ id: string; label: string; hint: string }>
  /** 建议补充规则的 hints 组（`hostPrompt` / `userPrompt` / `shellPrompt` …） */
  hintKeys?: MenuHintKey[]
  /** 屏幕最后几行原文（已去 ANSI） */
  screenTail?: string
}

/** 堡垒机导航失败。`message` 本身已经是给人/给日志看的完整说明（含屏幕尾部与提示） */
export class BastionNavError extends Error {
  readonly code: BastionNavErrorCode
  readonly screenTail: string
  readonly extra: BastionNavErrorExtra

  constructor(code: BastionNavErrorCode, message: string, extra: BastionNavErrorExtra = {}) {
    super(message)
    this.name = 'BastionNavError'
    this.code = code
    this.screenTail = extra.screenTail ?? ''
    this.extra = extra
  }
}

export interface BastionNavResult {
  host: string
  /** 是否真的发了 userChoice（管理员账号直接进 shell 时为 false） */
  userSelected: boolean
  /** 走资产列表时实际选的资产 */
  asset?: { id: string; candidates: AssetCandidate[]; candidate?: AssetCandidate }
  /** 总耗时（ms） */
  ms: number
  /** 走了哪些分支（日志/单测断言用） */
  trace: {
    hostMenu: boolean
    afterHost: MenuHintKey | null
    assetRounds: number
    shell: boolean
    fallbackUser: boolean
    fallbackHost: boolean
  }
}

export interface BastionNavOptions {
  /** 目标机（IP / 主机名），会原样写进堡垒机提示 */
  host: string
  /**
   * 选用户序号：`undefined` = 没指定（按默认选 1）；`''` / `-` / `skip` / `none` = 明确不选用户。
   * 语义与扩展一致（`core/menu#shouldSelectUser`）。
   */
  userChoice?: string
  /** 明确指定资产 ID（一个 IP 匹配多条资产时用）；优先于 assetPolicy */
  assetId?: string
  /** 档案级资产策略：`first` / `id:3` / `name:关键词` / `ask`；复用 `core/menu#decideAsset` */
  assetPolicy?: string
  /** 菜单识别规则；默认 `resolveMenuHints(() => undefined)`（读共享 `~/.bastionshell/menuHints.jsonc`） */
  hints?: MenuHints
  /** 注入时间参数（测试用短时间）；逐项覆盖 */
  timing?: Partial<NavTiming> & { hostStep?: Partial<MenuStep>; shellStep?: Partial<MenuStep> }
  log?: (msg: string) => void
  /**
   * 主菜单没认出来时是否按扩展旧行为兜底继续（默认 false：无头下直接报错，
   * 避免把目标机地址打进一个不认识的界面）。
   */
  allowHostFallback?: boolean
  /**
   * 输目标机后什么都没认出来（超时）时，是否按扩展旧行为兜底发 userChoice（默认 false：报错）。
   * 默认报错更安全：认不出「选用户菜单」时盲发数字可能进到错的会话或把数字敲进 shell。
   */
  fallbackOnUnknown?: boolean
}

// ───────────────────────── 读屏（与 sessions.ts#ScreenReader 同语义） ─────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 无头读屏：把会话收到的原始字节攒起来，提供与 `BastionTerminal` 相同的
 * `markOutput / readSince / settleScreen / getTail` 语义。
 *
 * 初始内容取自 `session.tail()` —— 菜单很可能在我们开始等之前就画好了（实测最常见），
 * 不先看一眼已有画面就会去等一段「永远不会来的新数据」。
 */
export class NavScreen {
  private raw: string
  private closed = false
  private waiters: Array<() => void> = []

  constructor(private readonly session: NavSession) {
    // 已有画面（可能包含刚连上时刷出来的主菜单）；后续字节按原始流追加
    this.raw = ''
    try {
      this.raw = session.tail(200) || ''
    } catch {
      this.raw = ''
    }
    session.onData((d) => {
      this.raw += d.toString('utf8')
      this.wake()
    })
    session.onClose(() => {
      this.closed = true
      this.wake()
    })
    if (session.isClosed) this.closed = true
  }

  get isClosed(): boolean {
    return this.closed
  }

  markOutput(): NavMark {
    return { at: Date.now(), len: this.raw.length }
  }

  readSince(mark: NavMark, maxLines = 40): string {
    return tailText(this.raw.slice(safeReadStart(this.raw, mark.len)), maxLines)
  }

  getTail(maxLines = 80): string {
    return tailText(this.raw, maxLines)
  }

  private wake(): void {
    const ws = this.waiters.splice(0)
    for (const w of ws) w()
  }

  /**
   * 等「sinceLen 之后又来了新数据」；返回是否真的来了。
   * 等待发生在事件唤醒上（不是忙轮询）：假会话同步 `push` 也能立刻醒来。
   */
  private waitMore(sinceLen: number, timeoutMs: number): Promise<boolean> {
    if (this.raw.length > sinceLen) return Promise.resolve(true)
    if (this.closed || timeoutMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let done = false
      let timer: NodeJS.Timeout | undefined
      const finish = (v: boolean): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        this.waiters = this.waiters.filter((w) => w !== onWake)
        resolve(v)
      }
      const onWake = (): void => finish(this.raw.length > sinceLen)
      this.waiters.push(onWake)
      timer = setTimeout(() => finish(this.raw.length > sinceLen), timeoutMs)
    })
  }

  /**
   * 等这一段画面「画完」：先等第一笔新数据（最多 firstMs），来了之后再等它静止
   * （quietMs 内没有新数据），总时长不超过 maxMs。返回这段时间里有没有新数据。
   *
   * 语义与 `BastionTerminal.settleScreen` 一致（sessions.ts 的 menuStep / awaitScreen 依赖它）。
   */
  async settle(mark: NavMark, opts: { firstMs: number; quietMs?: number; maxMs?: number }): Promise<boolean> {
    const quiet = opts.quietMs ?? 700
    const start = Date.now()
    const deadline = start + (opts.maxMs ?? opts.firstMs + 6000)
    const firstBudget = Math.max(0, Math.min(opts.firstMs, deadline - start))
    const changed = await this.waitMore(mark.len, firstBudget)
    if (!changed) return false
    // 有新数据 → 等它静止（每来一笔就重新计时）
    while (Date.now() < deadline) {
      const len = this.raw.length
      const left = deadline - Date.now()
      const more = await this.waitMore(len, Math.min(quiet, left))
      if (!more) break
    }
    return true
  }
}

// ───────────────────────── 步骤（与 sessions.ts#menuStep / awaitScreen 同语义） ─────────────────────────

/**
 * 等一步菜单：画面已经在手上就立刻命中；否则等新画面静止后读整屏匹配；
 * 认不出来返回 false（由调用方决定报错还是兜底）。
 *
 * 与扩展 `menuStep` 的差别：认不出时**不**在这里 sleep fallbackMs（无头路径由调用方决定语义）。
 */
async function waitStep(
  screen: NavScreen,
  step: MenuStep,
  hints: MenuHints,
  sourcesOf?: (h: MenuHints) => string[],
  mark?: NavMark
): Promise<boolean> {
  if (step.settleMs > 0) await sleep(step.settleMs)
  const re = hintsToRegexes(sourcesOf ? sourcesOf(hints) : hints[step.key])
  const matched = (text: string): boolean => re.some((r) => r.test(text))

  const m = mark ?? screen.markOutput()
  // 先看手上已有的画面：菜单/提示符很可能在我们开始等之前就画好了
  //   - 传了 mark → 看标记之后的部分（就是这次操作画出来的）
  //   - 没传 mark → 只有 includeBuffered 这一步允许看全部（第一次等主菜单）
  const first = mark ? screen.readSince(m, 40) : step.includeBuffered ? screen.getTail(40) : ''
  if (first && matched(first)) return true

  const firstMs = step.timeoutMs
  await screen.settle(m, { firstMs, quietMs: 700, maxMs: firstMs + 6000 })
  return matched(screen.readSince(m, 40))
}

/**
 * 等「这次操作之后画出来的画面」里出现某类提示；堡垒机常分几段画屏，
 * 所以多等几轮、每轮用**从头累积**的画面去匹配（与 sessions.ts#awaitScreen 一致）。
 */
async function awaitAfterHost<T>(
  screen: NavScreen,
  mark: NavMark,
  match: (s: string) => T | null,
  budgetMs: number,
  quietMs: number,
  maxRounds: number
): Promise<{ hit: T | null; screen: string }> {
  let waitMark = mark
  let text = ''
  for (let round = 0; round < Math.max(1, maxRounds); round++) {
    const left = budgetMs - (Date.now() - mark.at)
    if (left <= 0) break
    const got = await screen.settle(waitMark, { firstMs: left, quietMs, maxMs: left })
    text = screen.readSince(mark, 40)
    const hit = match(text)
    if (hit) return { hit, screen: text }
    if (!got) break
    waitMark = screen.markOutput()
  }
  return { hit: null, screen: text || screen.readSince(mark, 40) }
}

// ───────────────────────── 可读错误 ─────────────────────────

const HINT_FILE = '~/.bastionshell/menuHints.jsonc'

/** 把屏幕尾部 + 该补哪组规则拼进错误信息（没有屏幕内容就不附） */
function readableFailure(head: string, screenTail: string, hintKeys: MenuHintKey[]): string {
  const lines = [head]
  const tail = (screenTail || '').trim()
  if (tail) {
    lines.push('—— 屏幕最后几行 ——')
    for (const l of tail.split('\n')) {
      if (l.trim()) lines.push(`| ${l}`)
    }
    lines.push('—— 屏幕原文结束 ——')
  }
  if (hintKeys.length > 0) {
    lines.push(
      `如果这台堡垒机的菜单文案/提示符不一样：把上面屏幕原文对应成正则，补进 ${HINT_FILE} 的 ` +
        hintKeys.map((k) => `extra: [{ "key": "${k}", "pattern": "…" }]`).join(' 或 ') +
        `（该文件与 VS Code 扩展共用；也支持 useBuiltin/disabled 按原文开关内置规则）。`
    )
  }
  return lines.join('\n')
}

/**
 * 直连档案用：等 shell 提示符出现（没有菜单可走）。
 *
 * 和 `EngineSession.waitShellReady` 的区别：提示符规则用调用方传入的 `hints`（默认共享
 * `menuHints.jsonc`），并且直接看会话**已有画面**（提示符可能比我们更早到）。
 * 等不到返回 false —— 由调用方决定是报错还是记录后继续（扩展的直连部署是继续：
 * 命令仍靠哨兵判定完成，不会把登录 banner 当成命令输出）。
 */
export async function waitForShellPrompt(
  session: Pick<NavSession, 'tail' | 'isClosed'>,
  opts: { hints?: MenuHints; timeoutMs?: number; pollMs?: number } = {}
): Promise<boolean> {
  const hints = opts.hints ?? resolveMenuHints(() => undefined)
  const timeoutMs = opts.timeoutMs ?? SHELL_STEP.timeoutMs
  const pollMs = Math.max(5, opts.pollMs ?? 100)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (detectPrompt(session.tail(20), 'shellPrompt', hints)) return true
    if (session.isClosed || Date.now() >= deadline) return false
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
}

/** 把任意异常折成「带屏幕尾部」的可读文本（部署报告里用） */
export function describeNavError(e: unknown, screen?: NavScreen): string {
  if (e instanceof BastionNavError) return e.message
  const msg = (e as Error)?.message ?? String(e)
  if (screen) {
    const tail = screen.getTail(12).trim()
    if (tail) return `${msg}\n—— 屏幕最后几行 ——\n${tail}`
  }
  return msg
}

// ───────────────────────── 主流程 ─────────────────────────

/**
 * 过堡垒机菜单落到目标机 shell。
 *
 * 流程（与 `openSessionToHost` 一致）：
 *   1. 等主菜单（输目标机）；认不出 → 可读错误（或 allowHostFallback 兜底继续）
 *   2. 写目标机
 *   3. 同时等「资产列表 / 选用户菜单 / shell 提示符 / 又回到输 IP」里先到的那个
 *      - 资产列表：有 assetId 用；assetPolicy 按 first/id:x/name:x；只有一条候选自动用；
 *        多条且无策略/策略为 ask → **绝不盲发数字**，抛 `asset-choice` 错误（列候选 + 怎么重试）
 *      - 又回到输 IP → 报「IP 没被接受」
 *      - 什么都没认出来 → 默认报错（fallbackOnUnknown 才按旧行为兜底发 userChoice）
 *   4. 需要时写 userChoice（空 = 不选用户）
 *   5. 等目标机 shell 提示符；等不到 → 可读错误
 *
 * 失败时抛 `BastionNavError`（`code` 区分原因，`screenTail` 是屏幕尾部原文，`message` 已含说明）。
 */
export async function navigateBastion(session: NavSession, opts: BastionNavOptions): Promise<BastionNavResult> {
  const t0 = Date.now()
  const log = opts.log ?? (() => undefined)
  const host = (opts.host ?? '').trim()
  if (!host) {
    throw new BastionNavError('bad-host', '连接堡垒机失败：目标机地址为空（阶段 hosts 里请填目标机 IP 或主机名）')
  }
  const hints = opts.hints ?? resolveMenuHints(() => undefined)
  const timing: NavTiming = {
    ...DEFAULT_NAV_TIMING,
    ...(opts.timing ?? {}),
    hostStep: { ...DEFAULT_NAV_TIMING.hostStep, ...(opts.timing?.hostStep ?? {}) },
    shellStep: { ...DEFAULT_NAV_TIMING.shellStep, ...(opts.timing?.shellStep ?? {}) }
  }
  const selectUser = shouldSelectUser(opts.userChoice)
  const screen = new NavScreen(session)
  const trace: BastionNavResult['trace'] = {
    hostMenu: false,
    afterHost: null,
    assetRounds: 0,
    shell: false,
    fallbackUser: false,
    fallbackHost: false
  }

  // ── 1) 等主菜单 ──
  // 第一次识别允许弱特征（裸提示符 Opt> / [Host]>）：见 core/menu#hostPromptLoose 说明
  const gotHostMenu = await waitStep(screen, timing.hostStep, hints, (h) => [...h.hostPrompt, ...h.hostPromptLoose])
  trace.hostMenu = gotHostMenu
  if (!gotHostMenu) {
    if (!opts.allowHostFallback) {
      throw new BastionNavError(
        'main-menu',
        readableFailure(
          `连接 ${host} 失败：没认出堡垒机主菜单（等「输入目标机」提示超时）。`,
          screen.getTail(16),
          ['hostPrompt', 'hostPromptLoose']
        ) +
          `\n提示：如果这台堡垒机是管理员账号直接进 shell（没有菜单），请确认档案 mode 是否为 bastion、或改用直连档案。`,
        { screenTail: screen.getTail(16), hintKeys: ['hostPrompt', 'hostPromptLoose'] }
      )
    }
    trace.fallbackHost = true
    log(`菜单导航：主菜单未识别，按 allowHostFallback 兜底继续（${host}）`)
  } else {
    log(`菜单导航「主菜单（输目标机）」命中（${Date.now() - t0}ms）`)
  }

  // ── 2) 输目标机（先打标记：后面只认标记之后画出来的画面）──
  let mark = screen.markOutput()
  session.write(`${host}\r`)

  // ── 3) 分支循环：资产列表可能连着选用户菜单 ──
  const judge = (text: string): MenuHintKey | null => judgeAfterHost(text, hints, selectUser)
  let matchedKey: MenuHintKey | null = null
  let screenText = ''
  let asset: BastionNavResult['asset']
  let explicitAssetId = (opts.assetId ?? '').trim() || undefined

  for (let round = 0; round < 3; round++) {
    const r = await awaitAfterHost(screen, mark, judge, timing.afterHostTimeoutMs, timing.quietMs, timing.maxRounds)
    matchedKey = r.hit
    screenText = r.screen
    if (matchedKey && matchedKey !== 'assetPrompt') {
      log(`菜单导航「输目标机后」命中「${matchedKey}」（${host}）`)
    }
    if (matchedKey !== 'assetPrompt') break

    // 一个 IP 匹配到多条资产：先选资产 ID 再继续（选完可能还要选用户）
    trace.assetRounds += 1
    const candidates = parseAssetTable(screenText)
    let pick = decideAsset(candidates, explicitAssetId, opts.assetPolicy)
    if (pick.kind === 'ask') {
      // 无头路径绝不盲发一个数字：可能登到完全不同的机器上
      const options = assetOptions(candidates)
      const lines = [
        `连接 ${host} 失败：${pick.why}。当前是无头部署/CLI 会话，无法弹窗询问要选哪条资产，也不会猜一个数字发出去。`,
        candidates.length > 0 ? describeAssets(candidates, host) : '（屏幕要求输入资产 ID，但没能解析出候选列表）',
        `怎么重试：在任务对应阶段里写 "assetId": "<ID>"（例如 "assetId": "${candidates[0]?.id ?? '1'}"）；` +
          `或给档案写 "assetPolicy": "first" / "id:<ID>" / "name:<关键词>"。`,
        `如果屏幕其实是「选用户」而不是「选资产」：把原文补进 ${HINT_FILE} 的 userPrompt，或调整内置规则（见 core/menu.ts）。`
      ]
      throw new BastionNavError('asset-choice', lines.join('\n'), {
        candidates,
        options,
        hintKeys: ['assetPrompt'],
        screenTail: screen.getTail(16)
      })
    }
    log(`菜单导航「选资产」：${pick.why}`)
    if (candidates.length > 1) log(`菜单导航「选资产」候选：\n${describeAssets(candidates, host)}`)
    asset = { id: pick.id, candidates, candidate: pick.candidate }
    // 资产 ID 只认第一轮：不能拿它去当用户序号
    explicitAssetId = undefined
    mark = screen.markOutput()
    session.write(`${pick.id}\r`)
  }
  trace.afterHost = matchedKey

  // ── 4) 判分支 ──
  // 又回到输 IP 一定是失败：IP 没被堡垒机接受（即使 userChoice 为空也要报，
  // 不能因为「不选用户」就当成功去等 shell —— planAfterHost 对 !selectUser 会先返回 waitShell）
  if (matchedKey === 'hostPrompt') {
    throw new BastionNavError(
      'ip-rejected',
      readableFailure(
        `连接 ${host} 失败：又回到「输入目标机」那一步，说明这个 IP 没被堡垒机接受（可能不存在、无权限或拼写有误）。请核对目标机地址后重试。`,
        screen.getTail(16),
        ['hostPrompt']
      ),
      { screenTail: screen.getTail(16), hintKeys: ['hostPrompt'] }
    )
  }

  let sendUserChoice = false
  let waitShell = true
  let fallbackUser = false
  if (matchedKey === null) {
    // 输完目标机后什么都没认出来（超时）
    if (!opts.fallbackOnUnknown) {
      throw new BastionNavError(
        'after-host',
        readableFailure(
          `连接 ${host} 失败：输完目标机后没认出任何界面（资产列表 / 选用户菜单 / shell 提示符 / 回到主菜单都没等到）。`,
          screen.getTail(16),
          ['userPrompt', 'shellPrompt', 'assetPrompt']
        ) +
          `\n提示：如果这台机器确实没有选用户这一步（管理员账号直接进 shell），但提示符规则没覆盖，也请补 ${HINT_FILE} 的 shellPrompt；` +
          `或把该阶段的 userChoice 写成空字符串 ""。`,
        { screenTail: screen.getTail(16), hintKeys: ['userPrompt', 'shellPrompt', 'assetPrompt'] }
      )
    }
    // 兜底（与扩展旧行为一致）：等一会，按「要选用户」发 userChoice 再等 shell
    fallbackUser = true
    sendUserChoice = selectUser
    waitShell = true
    log('菜单导航「输目标机后」没认出任何提示，按 fallbackOnUnknown 兜底发送 userChoice')
  } else {
    const plan = planAfterHost(matchedKey, selectUser)
    log(`菜单导航「输目标机后」：${plan.reason}`)
    if (plan.fail) {
      throw new BastionNavError('ip-rejected', readableFailure(`连接 ${host} 失败：${plan.fail}`, screen.getTail(16), ['hostPrompt']), {
        screenTail: screen.getTail(16),
        hintKeys: ['hostPrompt']
      })
    }
    sendUserChoice = plan.sendUserChoice
    waitShell = plan.waitShell
  }

  // ── 5) 选用户（可选）+ 等 shell ──
  let shellMark: NavMark = mark
  let userSelected = false
  if (sendUserChoice) {
    if (fallbackUser) await sleep(timing.fallbackSleepMs)
    // 选用户之前打标记：shell 提示符可能在本步之前就到了，传进去能立刻命中
    shellMark = screen.markOutput()
    const choice = (opts.userChoice ?? '').trim() || '1'
    session.write(`${choice}\r`)
    userSelected = true
    trace.fallbackUser = fallbackUser
    log(`菜单导航「选用户」：发送 ${choice}`)
  }

  if (waitShell) {
    const gotShell = await waitStep(screen, timing.shellStep, hints, undefined, shellMark)
    trace.shell = gotShell
    if (!gotShell) {
      const hintKeys: MenuHintKey[] = ['shellPrompt']
      if (userSelected) hintKeys.unshift('userPrompt')
      const closedNote = screen.isClosed ? '（会话已关闭）' : ''
      throw new BastionNavError(
        'shell-timeout',
        readableFailure(
          `连接 ${host} 失败：没等到目标机 shell 提示符${closedNote}。` +
            (userSelected ? '可能是选用户序号不对、账号被拒，或提示符规则没覆盖。' : '可能是目标机登录失败，或提示符规则没覆盖。'),
          screen.getTail(16),
          hintKeys
        ) +
          (userSelected
            ? `\n提示：有些管理员账号输完 IP 会直接进 shell（没有选用户这一步）—— 这种情况把 userChoice 写成空字符串 ""，就不会多发一个用户序号。`
            : ''),
        { screenTail: screen.getTail(16), hintKeys }
      )
    }
    log(`菜单导航「目标机 shell 提示符」命中（${host}，${Date.now() - t0}ms）`)
  }

  return {
    host,
    userSelected,
    ...(asset ? { asset } : {}),
    ms: Date.now() - t0,
    trace
  }
}
