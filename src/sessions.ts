/**
 * 连接与会话：建立/复用 SSH 连接、过堡垒机菜单落到目标机、多会话管理、只读模式、连接档案的增删。
 *
 * 「一次 MFA + 连接复用」的入口都在这：ensureConnection 拿共享连接，
 * openTerminal 在同一条连接上开新 shell。
 */

import * as vscode from 'vscode'
import { isDirectProxy, parseProxyUrl, redactProxyUrl } from './core/proxyTunnel'
import { isPublicKeyPath } from './core/sshKeyPath'
import { findJumpProfile, resolveJumpChain } from './core/jumpChain'
import { BastionTerminal, stripAnsi, shQuote, type ScreenMark } from './terminal'
import { ConnectionManager, SharedConnection, type JumpHop } from './connection'
import type { ConnectionProfile } from './profiles'
import {
  getProfiles,
  saveProfiles,
  getPassword,
  savePassword,
  getPassphrase,
  savePassphrase,
  deletePassword
} from './profiles'
import type { BastionTreeItem } from './profilesTree'
import { stopForwardsOfConn } from './forward'
import {
  HOST_STEP, SHELL_STEP, AFTER_HOST_TIMING, AFTER_HOST_ORDER,
  planAfterHost, shouldSelectUser, resolveMenuHints, hintsToRegexes, detectPrompt,
  judgeAfterHost,
  parseAssetTable,
  decideAsset,
  describeAssets,
  assetOptions,
  assetPickCancelledMessage,
  type AssetCandidate, type MenuHints, type MenuHintKey, type MenuStep
} from './core/menu'
import { log } from './log'
import { DebugTracer } from './core/connectionDebug'
import { sleep, nextSessionId, nextSessionNo, setLastBastionTerminal, setLastBastionProfile, setLastUnrecognizedScreen } from './state'
import {
  ctx,
  terminals,
  manager,
  lastBastionTerminal,
  lastBastionProfile,
  reconnectNotified,
  activeIsBastion,
  profilesProvider,
  forwardProvider,
  activeSession
} from './state'
import { updateStatusBar, updateForwardSlot, updateReadOnlySlot } from './slots'
import { refreshOverview } from './overview'

/** 连接调试（-v/-vv/-vvv）用：卡在「等密码 / 等菜单提示 / 等选资产」时能看出在等谁、等了多久 */
const menuDbg = new DebugTracer({ emit: (m) => log(m) })

export interface ProfilePickItem extends vscode.QuickPickItem {
  profile?: ConnectionProfile
}

/**
 * 取一个档案的密码：先读 SecretStorage；没存过就问（password 输入框 + 是否保存）。
 * 主档案与跳板机共用（`isJump` 只改提示文案/日志标签；主档案的弹窗顺序与文案保持不变）。
 * 用户取消 → undefined。
 */
async function resolvePasswordFor(profile: ConnectionProfile, isJump: boolean): Promise<string | undefined> {
  const saved = await getPassword(ctx, profile.name)
  if (saved) return saved
  const prompt = isJump
    ? `跳板机「${profile.name}」的密码（${profile.username}@${profile.host}）`
    : `密码（${profile.username}@${profile.host}）`
  const w = menuDbg.wait(1, isJump ? '用户输入跳板机密码（弹窗）' : '用户输入密码（弹窗）', {
    detail: `档案 ${profile.name}；密码只留在内存`
  })
  const p = await vscode.window.showInputBox({
    prompt,
    password: true,
    ignoreFocusOut: true
  })
  if (p === undefined) {
    w.fail('用户取消')
    return undefined
  }
  w.ok('已输入')
  const sw = menuDbg.wait(1, '用户选择是否保存密码（弹窗）', { detail: '保存到本机（加密）/ 不保存' })
  const save = await vscode.window.showQuickPick(['不保存', '保存到本机（加密）'], {
    placeHolder: isJump ? '是否保存跳板机密码（保存后不再问）？' : '是否保存密码？'
  })
  sw.ok(save ?? '取消（不保存）')
  if (save === '保存到本机（加密）') {
    await savePassword(ctx, profile.name, p)
  }
  return p
}

/**
 * 取一个档案的私钥口令：`undefined` = 没存过（要问）；`''` = 存过且这把私钥本来就不需要口令。
 * 主档案与跳板机共用（`isJump` 只改提示文案/日志标签；主档案的弹窗顺序与文案保持不变）。
 * 用户取消 → undefined。
 */
async function resolvePassphraseFor(profile: ConnectionProfile, isJump: boolean): Promise<string | undefined> {
  const savedPass = await getPassphrase(ctx, profile.name)
  if (savedPass !== undefined) return savedPass
  const w = menuDbg.wait(1, isJump ? '用户输入跳板机私钥口令（弹窗）' : '用户输入私钥口令（弹窗）', {
    detail: `档案 ${profile.name}；无口令直接回车`
  })
  const p = await vscode.window.showInputBox({
    prompt: isJump
      ? `跳板机「${profile.name}」的私钥口令（无则直接回车）`
      : '私钥口令（无则直接回车）',
    password: true,
    ignoreFocusOut: true
  })
  if (p === undefined) {
    w.fail('用户取消')
    return undefined
  }
  w.ok(p ? '已输入口令' : '空口令（无口令私钥）')
  const sw = menuDbg.wait(1, '用户选择是否保存私钥口令（弹窗）', { detail: '保存到本机（加密）/ 不保存' })
  const saveIt = await vscode.window.showQuickPick(['不保存', '保存到本机（加密）'], {
    placeHolder: isJump ? '是否保存跳板机私钥口令（保存后不再问）？' : '是否保存私钥口令？（保存后不再问）'
  })
  sw.ok(saveIt ?? '取消（不保存）')
  if (saveIt === '保存到本机（加密）') await savePassphrase(ctx, profile.name, p)
  return p
}

/** 获取或新建该档案的已认证连接（复用免 MFA；首次会提示密码/MFA） */
export async function ensureConnection(profile: ConnectionProfile): Promise<SharedConnection | undefined> {
  const existing = manager.get(profile)
  if (existing) {
    menuDbg.info(2, `复用已有连接：${profile.name}（免 MFA）`)
    setLastBastionProfile(profile)
    attachReconnectNotice(existing, profile)
    return existing
  }

  // 跳板链先解析（纯逻辑）：缺失 / 成环 / 过深 / 跳板是堡垒机 → 弹任何凭据框之前就报清并放弃。
  const profiles = getProfiles(ctx)
  const chain = resolveJumpChain(profile, profiles)
  if (chain.error) {
    log(`跳板链配置错误（${profile.name}）：${chain.error}`)
    void vscode.window.showErrorMessage(`无法连接「${profile.name}」：${chain.error}`)
    return undefined
  }

  let password = ''
  let passphrase = ''
  if (profile.authMethod === 'password') {
    const p = await resolvePasswordFor(profile, false)
    if (p === undefined) return undefined
    password = p
  } else if (profile.authMethod === 'key') {
    // 口令也要记住：以前每次都问、而且不给保存选项 —— AI 走档案连接时会被这个弹窗卡住。
    // 区分「没存过」(undefined) 与「存过但是空口令」('')：后者说明这把私钥本来就不需要口令。
    const p = await resolvePassphraseFor(profile, false)
    if (p === undefined) return undefined
    passphrase = p
  }

  // 跳板凭据：根跳板 → … → 紧邻目标的跳板，逐跳解析（按跳板档案名存钥匙串；用户取消 → 放弃连接）
  const jumpHops: JumpHop[] = []
  for (const hopLike of chain.hops) {
    const hop = hopLike as ConnectionProfile
    let hopPassword = ''
    let hopPassphrase = ''
    if (hop.authMethod === 'password') {
      const p = await resolvePasswordFor(hop, true)
      if (p === undefined) {
        log(`用户取消：跳板机「${hop.name}」密码输入（${profile.name}）`)
        return undefined
      }
      hopPassword = p
    } else if (hop.authMethod === 'key') {
      const p = await resolvePassphraseFor(hop, true)
      if (p === undefined) {
        log(`用户取消：跳板机「${hop.name}」私钥口令输入（${profile.name}）`)
        return undefined
      }
      hopPassphrase = p
    }
    jumpHops.push({ profile: hop, password: hopPassword, passphrase: hopPassphrase })
  }

  log(`新建连接（${profile.name}）${jumpHops.length > 0 ? `（经跳板 ${jumpHops.map((h) => h.profile.name).join(' → ')}）` : ''}`)
  const conn = manager.getOrCreate(profile, password, passphrase, jumpHops)
  setLastBastionProfile(profile)
  attachReconnectNotice(conn, profile)
  return conn
}

/**
 * 云同步「临时借用」连接用：池子里现在有没有这个档案的活连接。
 *
 * 只读查询；不改变 ensureConnection 的复用/跳板逻辑。调用方在 ensureConnection **之前**记下结果：
 * 之前没有 → 这条连接是本次新建的，用完后应 `dropPooledConnection` 收尾（避免同步完残留连接）；
 * 之前就有（多半是用户已开的终端）→ 结束后不要关，留给用户继续用。
 */
export function hasPooledConnection(profile: ConnectionProfile): boolean {
  return !!manager.get(profile)
}

/**
 * 释放云同步临时新建的连接：从池子摘掉；没有活着的 shell 通道时一并 `end()`（含跳板链清理）。
 * 池里已有 / 用户终端还挂在上面时，`forgetConnection` 只摘池不硬关，不会打断用户的终端
 * （见 core/connectionPool.ts 的规则）。
 */
export function dropPooledConnection(profile: ConnectionProfile): void {
  let r: { dropped: boolean; ended: boolean } = { dropped: false, ended: false }
  try {
    r = manager.forget(profile.name)
  } catch (e) {
    log(`释放临时同步连接失败（${profile.name}）：${(e as Error).message}`)
    return
  }
  if (r.dropped) {
    log(`已释放临时同步连接（${profile.name}）${r.ended ? '' : '（仍有终端在使用，保留连接）'}`)
  }
}

/**
 * 连接断了以后，把它上面的会话全部收尾。
 *
 * 为什么必须主动做：断线时 shell 通道不一定发 `close`（TCP reset 时 ssh2 常常只发 client 级 close），
 * 通道 close 不到 → `finish()` 不跑 → 终端不关 → `onDidCloseTerminal` 不触发 →
 * `terminals` 表里永远留着一条"已断开"的记录，面板上就是一张点不动的卡片。
 */
export function closeSessionsOfConn(conn: SharedConnection): void {
  // 界面刷新不能挡住收尾：状态栏/面板还没建好（启动早期、或测试环境）时不能因此漏掉清理
  const safeUi = (what: string, fn: () => void): void => {
    try {
      fn()
    } catch (e) {
      log(`${what} 失败（不影响会话收尾）：${(e as Error).message}`)
    }
  }
  const mine = [...terminals.entries()].filter(([, t]) => t.conn === conn)
  if (mine.length === 0) return
  log(`连接断开：收尾 ${mine.length} 条会话（${mine.map(([, t]) => `#${t.sessionNo}`).join(' ')}）`)
  for (const [vt, t] of mine) {
    try {
      t.close() // 现在 close() 会兜底重发关闭事件，终端能真正关掉
    } catch (e) {
      log(`收尾会话 #${t.sessionNo} 失败：${(e as Error).message}`)
    }
    // 双保险：300ms 后若还在表里（VS Code 没兑现 close），强制摘掉
    setTimeout(() => {
      if (terminals.delete(vt)) {
        log(`兜底：已从会话表移除 #${t.sessionNo}（终端窗口可能是残留）`)
        safeUi('刷新状态栏', updateStatusBar)
        safeUi('刷新总览面板', refreshOverview)
      }
    }, 300)
  }
  safeUi('刷新状态栏', updateStatusBar)
  safeUi('刷新总览面板', refreshOverview)
}

/**
 * 把"用户选的资产"记进档案（`assetPolicy: id:<n>`），下次不再问。
 *
 * 只在档案里**没有** assetPolicy 时调用 —— 用户手写的策略优先级最高，不能被自动覆盖。
 * 写失败不影响连接（记日志即可）。
 */
function rememberAssetChoice(profileName: string, assetId: string): void {
  try {
    const list = getProfiles(ctx)
    const hit = list.find((p) => p.name === profileName)
    if (!hit || hit.assetPolicy) return
    hit.assetPolicy = `id:${assetId}`
    void saveProfiles(ctx, list)
    log(`已记住「${profileName}」的资产选择：assetPolicy=id:${assetId}（下次不再问）`)
  } catch (e) {
    log(`记住资产选择失败（不影响连接）：${(e as Error).message}`)
  }
}

/** 断连时弹一次提示（带「重连」按钮），每个连接只挂一次避免多会话重复弹 */
export function attachReconnectNotice(conn: SharedConnection, profile: ConnectionProfile): void {
  if (reconnectNotified.has(conn)) return
  reconnectNotified.add(conn)
  conn.onClose(() => {
    reconnectNotified.delete(conn)
    // 连接没了，挂在它上面的端口转发也已经失效：必须清掉，
    // 否则状态栏会一直显示一堆早就断了的隧道（原来的 stopForwardsOfConn 导入了却没人调）
    stopForwardsOfConn(conn)
    forwardProvider.refresh()
    updateForwardSlot()
    updateReadOnlySlot()
    // ★ 会话也要收尾：以前这里只收拾了转发和状态栏，终端全留着 ——
    // 只要 shell 通道没走到 close（TCP reset 时常见），终端就永远挂着，
    // 面板上留一堆点不动的「已断开」卡片。现在主动关掉，300ms 后再兜底清表。
    closeSessionsOfConn(conn)
    void vscode.window
      .showWarningMessage(`连接已断开（${profile.name} · ${profile.username}@${profile.host}）`, '重连')
      .then((sel) => {
        if (sel === '重连') void reconnect()
      })
  })
}

/** 一键重连最近使用的档案（复用 SecretStorage 里存的密码，免重新输入） */
export async function reconnect(): Promise<void> {
  const profile = lastBastionProfile
  if (!profile) {
    vscode.window.showWarningMessage('没有可重连的档案')
    return
  }
  await connectToProfile(profile)
}

/** 在共享连接上开一个 shell 终端（复用免 MFA） */
export function openTerminal(conn: SharedConnection, profile: ConnectionProfile, title: string): { term: BastionTerminal; vt: vscode.Terminal } {
  const term = new BastionTerminal(conn, profile)
  term.sessionNo = nextSessionNo()
  term.sessionId = nextSessionId()
  // 会话号前缀便于人区分、也便于 AI 用 bastion_exec 的 terminal 参数精确指定
  // （AI 那边是按 includes 匹配的，加了前缀仍能匹配 user@host）
  const numbered = vscode.workspace.getConfiguration('bastion').get<boolean>('sessionNumber', true)
  const location =
    vscode.workspace.getConfiguration('bastion').get<string>('terminalLocation', 'editor') === 'panel'
      ? vscode.TerminalLocation.Panel
      : vscode.TerminalLocation.Editor
  const vt = vscode.window.createTerminal({
    name: numbered ? `#${term.sessionNo} ${title}` : title,
    pty: term,
    location
  })
  term.attachTerminal(vt)
  terminals.set(vt, term)
  setLastBastionTerminal(term)
  log(`已创建会话 #${term.sessionNo}：${vt.name}（档案 ${profile.name}）`)
  void vscode.commands.executeCommand('setContext', 'bastion.hasSession', true)
  updateStatusBar()
  return { term, vt }
}

export async function connectToProfile(profile: ConnectionProfile): Promise<void> {
  const conn = await ensureConnection(profile)
  if (!conn) return
  // 手动连接：直接开 shell，堡垒机自己的选机/选用户菜单原样出现在终端里，由用户自己操作（不拦截）
  const { vt } = openTerminal(conn, profile, `${profile.username}@${profile.host}`)
  vt.show()
}

// ---- 部署任务 ----

/** 命令面板入口：先选档案再连接 */
export async function connect(): Promise<void> {
  const profile = await pickOrCreateProfile()
  if (!profile) return
  await connectToProfile(profile)
}

/** 侧边栏点击 / 右键「连接」 */
export function connectProfile(item?: BastionTreeItem): void {
  if (item && item.profile) {
    void connectToProfile(item.profile)
  } else {
    void connect()
  }
}

/**
 * menuStep / awaitScreen 只用到终端这几个方法。
 * 用**结构化类型**而不是直接写 BastionTerminal，测试里就能塞一个假终端
 * （否则要为了测「认不认得出菜单」去搭 SSH 连接，实际上永远测不到）。
 */
export interface ScreenReader {
  markOutput(): ScreenMark
  readSince(mark: ScreenMark, maxLines?: number): string
  settleScreen(mark: ScreenMark, opts?: { firstMs?: number; quietMs?: number; maxMs?: number }): Promise<boolean>
  getTail(maxLines?: number): string
}

/**
 * 等「这次操作之后画出来的画面」里出现某一类提示，返回匹配到的东西（null = 没等到）。
 *
 * 为什么要**循环**：堡垒机查完资产库之后常常**分几段画**屏（先表头、再表格、再提示），
 * 段与段之间有短暂停顿。只等一次静止就可能在「画了一半」时被判成没认出来 ——
 * 这正是用户反复遇到的「菜单明明出来了，日志里也看得见，就是没捕获到」。
 *
 * 所以：等一段静止 → 拿**从头累积**的画面去匹配 → 没认出来就再等下一段，最多 4 轮。
 * 匹配用的是累积画面（从 mark 起），所以第 2 段的表头不会把第 1 段的提示挤掉。
 */
export async function awaitScreen<T>(
  term: ScreenReader,
  mark: ScreenMark,
  match: (screen: string) => T | null,
  budgetMs: number,
  quietMs = 900
): Promise<{ hit: T | null; screen: string }> {
  let waitMark = mark
  let screen = ''
  for (let round = 0; round < 4; round++) {
    const left = budgetMs - (Date.now() - mark.at)
    if (left <= 0) break
    const got = await term.settleScreen(waitMark, { firstMs: left, quietMs, maxMs: left })
    screen = term.readSince(mark, 40)
    const hit = match(screen)
    if (hit) return { hit, screen }
    if (!got) break // 一直没有新数据 → 别再空转
    waitMark = term.markOutput() // 又画了一段还没认出来 → 接着等下一段
  }
  return { hit: null, screen: screen || term.readSince(mark, 40) }
}

/**
 * 走一步菜单导航：等这一屏画完，读屏幕，看认不认得出来；认不出来就退回固定等待。
 * 返回 true = 认出来了（快且不怕慢），false = 走的兜底等待。
 *
 * 实现要点（这是第 N 版，前几版都栽在同一件事上）：
 * **不在数据流里找提示文本，而是等屏幕静止后读「这次的整屏」。**
 *
 * 数据流里的文字不可信：
 *   - 逐块剥离 ANSI 会把被 TCP 分块的转义序列切碎（`输\x1b[32m入`）；
 *   - 堡垒机画菜单是「一屏一屏刷」，夹着 `\r` 回行覆盖和光标移动，
 *     同一处在数据流里叠了好几遍，跟屏幕上真正显示的不是一回事。
 * 而 readSince() 拿到的是「去 ANSI + `\r` 只留最后一段」的整段文字，
 * 正好等于日志里那份 dump 出来的干净原文 —— 那份原文是能被规则匹配上的，
 * 所以这条路是对的。
 *
 * sourcesOf 可以覆盖「这一步用哪些规则」，用来区分强/弱特征：
 * 第一次等主菜单时裸提示符（Opt>）也算数；但判断「IP 被拒绝、又回到输 IP」
 * 只能用强特征 —— 见 menu.ts 里 hostPromptLoose 的说明。
 *
 * @param mark 可选：从这一刻开始等。传了就用它 —— 提示可能在本函数被调用前就到了
 *             （比如刚写完 userChoice，shell 提示符紧跟着出来），
 *             这时再打一个新标记会傻等一个「永远不会来的新数据」。
 */
export async function menuStep(
  term: ScreenReader,
  step: MenuStep,
  hints: MenuHints,
  sourcesOf?: (h: MenuHints) => string[],
  mark?: ScreenMark
): Promise<boolean> {
  const t0 = Date.now()
  // 调试（-v）：卡在菜单这一步时，日志里能看出「正在等哪个提示、等了多久」；
  // 等待超过 5 秒会打「⏳ 仍在等 等菜单提示「…」（已 Ns）」心跳（与连接阶段同一套）。
  const w = menuDbg.wait(1, `菜单提示「${step.label}」`, {
    detail: `规则 ${step.key}；认出提示后立刻继续`,
    timeoutMs: step.timeoutMs
  })
  if (step.settleMs > 0) await sleep(step.settleMs) // 先静置，避免把刚敲进去的回显误当提示
  const sources = sourcesOf ? sourcesOf(hints) : hints[step.key]
  const re = hintsToRegexes(sources)
  const matched = (text: string): boolean => re.some((r) => r.test(text))

  const m = mark ?? term.markOutput()

  // 先看**手上已经有的画面**：菜单/提示符很可能在我们开始等之前就画好了 ——
  // 实测这是最常见的情况（主菜单 400ms 就命中，靠的就是这里）。
  //   有 mark  → 看标记之后的部分（就是这次操作画出来的）
  //   没有 mark → 只有 includeBuffered 这一步允许看全部（第一次等主菜单）
  const first = mark ? term.readSince(m, 40) : step.includeBuffered ? term.getTail(40) : ''
  if (first && matched(first)) {
    log(`菜单导航「${step.label}」命中提示文本（${Date.now() - t0}ms，画面已经在手上）`)
    w.ok('画面已经在手上')
    return true
  }

  const firstMs = step.timeoutMs
  await term.settleScreen(m, { firstMs, quietMs: 700, maxMs: firstMs + 6000 })
  if (matched(term.readSince(m, 40))) {
    log(`菜单导航「${step.label}」命中提示文本（${Date.now() - t0}ms）`)
    w.ok()
    return true
  }
  // 认不出来：退回固定等待，等价于改造前的行为 —— 最坏情况不会更差
  w.fail(`没认出提示；退回固定等待 ${step.fallbackMs}ms`, { timedOut: true })
  log(`菜单导航「${step.label}」未识别到提示，退回固定等待 ${step.fallbackMs}ms`)
  dumpScreenForHints(term, step.key, term.readSince(m, 25))
  if (step.fallbackMs > 0) await sleep(step.fallbackMs)
  return false
}

/**
 * 把未识别那一步的终端原文打到日志，并指出该改哪个设置。
 *
 * 没有这段文字，用户只能看着「未识别到提示」发愣 —— 既不知道自己的菜单长什么样，
 * 也没法把规则填进设置，这就成了死路。有了它，用户复制粘贴到 bastion.menuHints.*
 * 就能自己修好，不用等作者改代码。
 */
function dumpScreenForHints(term: ScreenReader, hintKey: MenuHintKey, screen = term.getTail(25)): void {
  const key = `bastion.menuHints.${hintKey}`
  // 存一份：命令「从屏幕原文生成菜单规则」会用它，用户不用去日志里翻
  setLastUnrecognizedScreen(screen)
  log(`——— 这一步没认出来的终端原文（对照它改 ${key}）———`)
  for (const line of screen.split('\n')) {
    if (line.trim()) log(`| ${line}`)
  }
  log(`——— 原文结束 ———`)
  // 分清两种「没认出来」，否则用户不知道该改配置还是该留空 userChoice：
  //   屏幕上有菜单特征 → 是我们的规则没覆盖到，补一条正则就行
  //   屏幕上没有菜单特征 → 很可能压根没这一步（已经进目标机了），留空 userChoice 最省事
  const plain = stripAnsi(screen)
  const looksLikeMenu = /^\s*\d+\s*[).、]\s+\S/m.test(plain) || /[A-Za-z\u4e00-\u9fa5]{1,10}>\s*$/m.test(plain)
  log(
    looksLikeMenu
      ? `判断：屏幕上有「编号列表 / xxx> 提示符」—— **是菜单，只是规则没认出来**。把上面那句提示写成正则填进 ${key} 即可。`
      : `判断：屏幕上没有菜单特征 —— **很可能压根没有这一步**（已经直接进目标机了）。把该任务/档案的 userChoice 留空可省掉这段等待。`
  )
}

/**
 * 过堡垒机菜单落到目标机。**这一步是有分支的：**
 *
 * - 普通账号：输完 IP → 弹「选登录用户」菜单 → 选完才进目标机
 * - 管理员账号：输完 IP → **没有选用户这一步，直接进 shell**
 * - **一个 IP 匹配到多条资产**：先弹一张资产表，要你输**资产 ID**，选完才轮到选用户
 *   （两张表长得像、语义完全不同，见 menu.ts 的 assetPrompt 说明）
 *
 * 所以输完 IP 之后同时等这几类界面，按先到的那个走。老实现是傻等选用户菜单，
 * 超时后还会把用户序号打进已经进去的 shell 里（执行了一条叫 `1` 的命令），既慢又错位。
 *
 * @param assetId 明确指定用哪条资产（AI 传的 / 任务文件里写的）。
 *                不传时：只有一条候选就自动用；多条就问人（**绝不盲发数字**）。
 */
/**
 * 「需要人/AI 选一条资产」时抛这个 —— 带上**结构化选项**，而不是只有一段自然语言。
 *
 * 为什么要专门一个错误类型：AI 侧不能弹 QuickPick（它在另一个客户端里，弹窗会卡死在那台机器上），
 * 所以要能把它作为"问题"返回给调用方：`{ options: [{id,label,hint}] }`，
 * AI 照着念给用户，用户答 id，AI 带 `assetId` 重试。
 */
export class AssetChoiceError extends Error {
  constructor(
    readonly host: string,
    readonly why: string,
    readonly options: Array<{ id: string; label: string; hint: string }>
  ) {
    super(`需要选择资产（${why}）`)
    this.name = 'AssetChoiceError'
  }
}

export async function openSessionToHost(
  conn: SharedConnection,
  profile: ConnectionProfile,
  host: string,
  userChoice: string,
  assetId?: string,
  /** 遇到"多资产要选"时：`ui` 弹窗（人点的命令）/ `fail` 抛 AssetChoiceError（AI 走的路径） */
  ask: 'ui' | 'fail' = 'ui',
  /** 档案级默认策略（`assetPolicy`：first / id:3 / name:研发 / ask） */
  assetPolicy?: string
): Promise<{ term: BastionTerminal; vt: vscode.Terminal; asset?: AssetPicked }> {
  const { term, vt } = openTerminal(conn, profile, `${profile.username}@${host}`)
  vt.show()

  const cfg = vscode.workspace.getConfiguration('bastion')
  const hints = resolveMenuHints((k) => cfg.get(`menuHints.${k}`))
  const selectUser = shouldSelectUser(userChoice)

  // 1) 等主菜单出现（菜单可能在我们开始等之前就画好了，所以允许看已有缓冲）
  //    这一步可以把「弱特征」（裸提示符 Opt>）也算上 —— 第一次识别，宽松点没坏处
  await menuStep(term, HOST_STEP, hints, (h) => [...h.hostPrompt, ...h.hostPromptLoose])

  // 2) 输目标机。
  //    **先打屏幕标记再写** —— 后面只认标记之后画出来的画面，
  //    否则滚动缓冲里那份旧主菜单会让「又回到输 IP」误命中。
  let mark = term.markOutput()
  await term.write(`${host}\r`)

  // 3) 分支：等「资产列表 / 选用户菜单 / shell 提示符 / 又回到输 IP」里先到的那个。
  //    分几段画的屏由 awaitScreen 负责多等几轮（见它的注释）。
  //
  //    为什么是**循环**：选资产和选用户可能连着来（先选资产 ID，再选账号）。
  let matchedKey: MenuHintKey | null = null
  let explicitAssetId = assetId
  let asset: AssetPicked | undefined

  for (let round = 0; round < 3; round++) {
    const tWait = Date.now()
    const judge = (text: string): MenuHintKey | null => judgeAfterHost(text, hints, selectUser)
    const wAfter = menuDbg.wait(1, '「输目标机后」的菜单/提示符', {
      detail: '资产列表 / 选用户 / shell 提示符 / 又回到输 IP',
      timeoutMs: AFTER_HOST_TIMING.timeoutMs
    })
    const { hit, screen } = await awaitScreen(term, mark, judge, AFTER_HOST_TIMING.timeoutMs)
    if (hit) wAfter.ok(`命中「${hit}」`)
    else wAfter.fail('没认出提示；按兜底继续', { timedOut: true })
    matchedKey = hit
    if (hit) {
      // 打出耗时：有些堡垒机查资产库很慢，这个数字能直接说明「菜单到底多久才出来」
      log(`菜单导航「输目标机后」命中「${hit}」（${Date.now() - tWait}ms）`)
    }
    if (hit !== 'assetPrompt') break

    // 一个 IP 匹配到多条资产：先选出资产 ID 再继续
    const candidates = parseAssetTable(screen)
    let pick = decideAsset(candidates, explicitAssetId, assetPolicy)
    if (pick.kind === 'ask') {
      // AI 那条路不能弹窗（它在别的客户端里，弹窗会把人卡在 VS Code 上）
      if (ask === 'fail') throw new AssetChoiceError(host, pick.why, assetOptions(candidates))
      const chosen = await askAssetId(host, candidates, pick.why)
      if (!chosen) {
        throw new Error(assetPickCancelledMessage(host, candidates, pick.why))
      }
      // 人选的答案记进档案（下次不再问）；只在档案没写过策略时写，避免覆盖用户手写的
      if (!assetPolicy) rememberAssetChoice(profile.name, chosen)
      pick = { kind: 'use', id: chosen, candidate: candidates.find((c) => c.id === chosen), why: `${pick.why} → 选了 ${chosen}` }
    }
    log(`菜单导航「选资产」：${pick.why}`)
    if (candidates.length > 1) {
      log(`菜单导航「选资产」候选：\n${describeAssets(candidates, host)}`)
    }
    asset = { id: pick.id, candidates, candidate: pick.candidate }
    explicitAssetId = undefined // 只认第一轮：资产 ID 不能拿去当用户序号
    mark = term.markOutput()
    await term.write(`${pick.id}\r`)
  }

  const plan = planAfterHost(matchedKey, selectUser)
  log(`菜单导航「输目标机后」：${plan.reason}`)

  if (plan.fail) {
    throw new Error(`连接 ${host} 失败：${plan.fail}`)
  }

  // 4) 需要的话选用户，然后等 shell。
  //    选用户之前打标记：shell 提示符可能在 menuStep 被调用前就到了，
  //    那样它能立刻命中，而不是白等一个「不会来的新数据」。
  let shellMark: ScreenMark = mark
  if (plan.sendUserChoice) {
    if (!matchedKey) {
      // 兜底路径：先按老行为等一会，再发 userChoice
      // 但**发之前**先把屏幕打出来 —— 否则日志里看不出「到底有没有选用户菜单」，
      // 用户就没法判断该不该把 userChoice 留空。
      await sleep(AFTER_HOST_TIMING.fallbackSleepMs)
      log('菜单导航「输目标机后」兜底前，先看一眼屏幕上有没有选用户菜单：')
      dumpScreenForHints(term, 'userPrompt', term.readSince(mark, 25))
    }
    shellMark = term.markOutput()
    await term.write(`${userChoice || '1'}\r`)
  }

  // 5) 等目标机 shell 提示符
  if (plan.waitShell) {
    await menuStep(term, SHELL_STEP, hints, undefined, shellMark)
  }
  return { term, vt, asset }
}

/** 这次连接里选中的资产（回传给 AI / 写进日志，让人知道连的是哪一条） */
export interface AssetPicked {
  id: string
  candidates: AssetCandidate[]
  candidate?: AssetCandidate
}

/**
 * 问用户选哪条资产。
 *
 * 为什么是**弹窗问人**而不是"随便挑一条"：一个 IP 匹配到多条时，那几条
 * 可能是完全不同的机器（比如一台 Linux 本体、一台网关）。随便发一个数字
 * 就可能把命令执行到**错的机器**上 —— 这是不能赌的事。
 */
async function askAssetId(host: string, candidates: AssetCandidate[], why: string): Promise<string | undefined> {
  log(`菜单导航「选资产」：${why} —— 弹窗让用户选`)
  const wAsk = menuDbg.wait(1, '用户在弹窗里选资产', {
    detail: '人选弹窗（QuickPick / 输入框）；拿不准可按 Esc，然后在终端里手动选'
  })
  if (candidates.length > 0) {
    const items = candidates.map((a) => {
      const desc: string[] = []
      for (const v of [a.address, a.platform, a.org]) {
        if (v && !desc.includes(v)) desc.push(v)
      }
      return {
        label: `$(server) ${a.id} · ${a.name || a.address}`,
        description: desc.join(' · '),
        detail: a.note || undefined,
        assetId: a.id
      }
    })
    const pick = await vscode.window.showQuickPick(items, {
      title: `选择要登录的资产（${host} 匹配到 ${candidates.length} 条）`,
      placeHolder: '选哪一条？拿不准就按 Esc，然后自己在终端里选',
      ignoreFocusOut: true
    })
    wAsk.ok(pick ? `选了 ${pick.assetId}` : '取消（Esc）')
    return pick?.assetId
  }
  const typed = await vscode.window.showInputBox({
    prompt: `这台堡垒机要求输入资产 ID（${host}）：请对照终端里的资产列表`,
    placeHolder: '例如 2',
    ignoreFocusOut: true,
    validateInput: (v) => (/^\s*\d+\s*$/.test(v) ? undefined : '资产 ID 一般是数字')
  })
  wAsk.ok(typed ? `输入了 ${typed.trim()}` : '取消（Esc）')
  return typed?.trim()
}

/**
 * 命令：多会话快速切换（点状态栏触发）。
 *
 * 注意：以前「只有 1 个会话」时这里直接 show() 就返回了 —— 如果那个终端本来就可见，
 * 点了等于没反应，看起来就像「按钮点不动」。所以现在无论几个会话都弹列表，
 * 并额外带上「新建连接」，保证点了一定有可见反馈。
 */
export async function pickSession(): Promise<void> {
  const entries = [...terminals.entries()]
  log(`状态栏点击：切换会话（当前 ${entries.length} 个会话）`)
  if (entries.length === 0) {
    await connect()
    return
  }
  const items: Array<{ label: string; description: string; action: 'show' | 'new'; vt?: vscode.Terminal }> = entries.map(
    ([vt, t]) => ({
      label: `${t.isReadOnly ? '$(lock)' : '$(terminal)'} #${t.sessionNo} ${vt.name.replace(/^#\d+\s*/, '')}`,
      description: vscode.window.activeTerminal === vt ? '当前活动' : `${t.conn.profile.name} · 点击聚焦`,
      action: 'show' as const,
      vt
    })
  )
  items.push({ label: '$(add) 新建连接…', description: '再开一个会话', action: 'new' })

  const pick = await vscode.window.showQuickPick(items, { placeHolder: '切换到会话' })
  if (!pick) return
  if (pick.action === 'new') {
    await connect()
    return
  }
  if (pick.vt) {
    pick.vt.show()
    log(`已切到会话 ${pick.vt.name}`)
  }
}

/** 命令：切换当前会话的只读模式（生产防手滑） */
export function toggleReadOnly(): void {
  const s = activeSession()
  log(`状态栏/命令面板：切换只读模式（活动会话 ${s ? s.vt.name : '无'}）`)
  if (!s) {
    vscode.window.showWarningMessage('没有活动的会话')
    return
  }
  const on = s.term.setReadOnly(!s.term.isReadOnly)
  updateStatusBar() // 会话 tooltip 里也带只读状态，一起刷新
  log(`${on ? '开启' : '关闭'}只读模式：${s.vt.name}`)
  vscode.window.setStatusBarMessage(
    on ? `$(lock) 已开启只读：${s.vt.name}（键盘输入被拦截）` : `$(unlock) 已关闭只读：${s.vt.name}`,
    4000
  )
}

export async function addProfile(): Promise<void> {
  const p = await createProfile()
  if (p) profilesProvider.refresh()
}

/**
 * 右键某个档案 →「设置这个档案的代理」。
 *
 * 语义：
 *   - 留空        → 跟随全局 bastion.proxy
 *   - direct      → 强制直连（无视全局）
 *   - socks5://… / http://… → 这个档案单独走这个代理
 */
export async function setProfileProxy(item?: BastionTreeItem): Promise<void> {
  let target: ConnectionProfile | undefined = item?.profile
  if (!target) {
    const list = getProfiles(ctx)
    if (list.length === 0) {
      void vscode.window.showInformationMessage('还没有连接档案')
      return
    }
    const picked = await vscode.window.showQuickPick(
      list.map((p) => ({
        label: p.name,
        description: `${p.username}@${p.host}`,
        detail: p.proxy ? `代理：${redactProxyUrl(p.proxy)}` : '代理：跟随全局设置',
        profile: p
      })),
      { placeHolder: '选择要设置代理的档案' }
    )
    if (!picked) return
    target = picked.profile as ConnectionProfile
  }
  const cur = (target.proxy ?? '').trim()
  const globalProxy = (vscode.workspace.getConfiguration('bastion').get<string>('proxy', '') ?? '').trim()
  const res = await vscode.window.showInputBox({
    prompt:
      `档案「${target.name}」的本地代理：留空 = 跟随全局` +
      (globalProxy ? `（当前全局：${redactProxyUrl(globalProxy)}）` : '（当前没设全局）') +
      '；direct = 强制直连；或填 socks5://127.0.0.1:7890 / http://127.0.0.1:7891',
    value: cur,
    ignoreFocusOut: true,
    validateInput: (v) => {
      const x = v.trim()
      if (!x || isDirectProxy(x)) return undefined
      return parseProxyUrl(x) ? undefined : '格式不对：socks5://主机:端口 或 http://主机:端口；强制直连写 direct'
    }
  })
  if (res === undefined) return
  const next = res.trim()
  const profiles = getProfiles(ctx)
  const idx = profiles.findIndex(
    (p) => p.name === target!.name && p.host === target!.host && p.username === target!.username
  )
  if (idx < 0) {
    void vscode.window.showWarningMessage(`找不到档案「${target.name}」（可能刚被删了）`)
    return
  }
  if (!next) {
    delete profiles[idx].proxy
  } else if (isDirectProxy(next)) {
    profiles[idx].proxy = 'direct'
  } else {
    const parsed = parseProxyUrl(next)
    if (!parsed) return
    profiles[idx].proxy = parsed.display
  }
  saveProfiles(ctx, profiles)
  profilesProvider.refresh()
  void vscode.window.showInformationMessage(
    `已更新档案「${target.name}」的代理：${next ? (isDirectProxy(next) ? '强制直连' : redactProxyUrl(next)) : '跟随全局'}`
  )
}

/**
 * 命令 / 右键：设置这个档案的跳板机（0.4.25）。
 *
 * 交互仿 setProfileProxy：先选目标档案（右键进来则已定），再选跳板：
 *   - `不使用跳板机` → 清掉 jump（直连 / 走自己的代理）；
 *   - 直连档案（排除自己）→ 写 `jump = 对方 name`；
 *   - 用 `resolveJumpChain` 先算一遍：会成环 / 链本身有问题的候选标「不可选」并给出原因，选了不落盘。
 */
export async function setProfileJump(item?: BastionTreeItem): Promise<void> {
  let pickedTarget: ConnectionProfile | undefined = item?.profile
  if (!pickedTarget) {
    const list = getProfiles(ctx)
    if (list.length === 0) {
      void vscode.window.showInformationMessage('还没有连接档案')
      return
    }
    const picked = await vscode.window.showQuickPick(
      list.map((p) => ({
        label: p.name,
        description: `${p.username}@${p.host}`,
        detail: p.jump ? `跳板机：${p.jump}` : '跳板机：不使用',
        profile: p
      })),
      { placeHolder: '选择要设置跳板机的档案' }
    )
    if (!picked) return
    pickedTarget = picked.profile as ConnectionProfile
  }
  const profiles = getProfiles(ctx)
  const target = profiles.find(
    (p) => p.name === pickedTarget!.name && p.host === pickedTarget!.host && p.username === pickedTarget!.username
  )
  if (!target) {
    void vscode.window.showWarningMessage(`找不到档案「${pickedTarget.name}」（可能刚被删了）`)
    return
  }

  type JumpPickItem = vscode.QuickPickItem & { jump?: string; blocked?: boolean }
  const items: JumpPickItem[] = [
    {
      label: '不使用跳板机',
      description: target.jump ? `当前：经 ${target.jump} 跳转` : '直接连接（默认）',
      jump: ''
    }
  ]
  const candidates = profiles.filter((p) => p.mode === 'direct' && p.name !== target.name)
  for (const p of candidates) {
    // 试算：若把 p 设为 target 的跳板，整条链还能不能解析（成环 / 链断 / 过深 都在这里拦）
    const probe = resolveJumpChain({ ...target, jump: p.name }, profiles)
    if (probe.error) {
      items.push({
        label: `${p.name}（${p.username}@${p.host}）`,
        description: '不可选',
        detail: probe.error,
        jump: p.name,
        blocked: true
      })
    } else {
      const chainText = [...probe.hops.map((h) => h.name), target.name].join(' → ')
      items.push({
        label: `${p.name}（${p.username}@${p.host}）`,
        description: probe.hops.length > 1 ? `经 ${probe.hops.length} 跳：${chainText}` : '直连档案，可作跳板机',
        detail: p.proxy ? `提示：非根跳板会忽略它自己的 proxy 设置` : undefined,
        jump: p.name
      })
    }
  }
  // 当前 jump 写的是别名/或被手改成指向不存在档案：给一行说明（不擅自改）
  if (target.jump && !items.some((it) => it.jump === target.jump)) {
    items.splice(1, 0, {
      label: `当前设置：${target.jump}`,
      description: '保持当前 jump 引用不变',
      jump: target.jump
    })
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: `设置档案「${target.name}」的跳板机`,
    placeHolder: target.jump ? `当前跳板机：${target.jump}；选择新的跳板机（或改为不使用）` : '选择跳板机（可选；先 SSH 到它，再由它转发到本档案）'
  })
  if (!picked) return
  if (picked.blocked) {
    const why = typeof picked.detail === 'string' ? picked.detail : '跳板链无效'
    void vscode.window.showWarningMessage(`不能把「${picked.jump}」设为「${target.name}」的跳板机：${why}`)
    return
  }
  const next = (picked.jump ?? '').trim()
  if (next) {
    // 落盘前再校验一次（防止选完之后档案被别处改了）
    const check = resolveJumpChain({ ...target, jump: next }, profiles)
    if (check.error) {
      void vscode.window.showWarningMessage(`不能把「${next}」设为「${target.name}」的跳板机：${check.error}`)
      return
    }
    target.jump = next
  } else {
    delete target.jump
  }
  saveProfiles(ctx, profiles)
  profilesProvider.refresh()
  if (!next) {
    void vscode.window.showInformationMessage(`已更新档案「${target.name}」的跳板机：不使用跳板机`)
    return
  }
  const after = resolveJumpChain(target, profiles)
  const chainText = [...after.hops.map((h) => h.name), target.name].join(' → ')
  void vscode.window.showInformationMessage(`已更新档案「${target.name}」的跳板机：${chainText}`)
}

export async function deleteProfile(item: BastionTreeItem): Promise<void> {
  if (!item || !item.profile) return
  const profilesBefore = getProfiles(ctx)
  // 谁把这个档案当跳板（按 name 或 alias 解析到它）—— 删除前明说，且**不**自动改别人的 jump
  const dependents = profilesBefore.filter(
    (p) =>
      p.name !== item.profile!.name &&
      !!p.jump &&
      findJumpProfile(p.jump, profilesBefore).profile?.name === item.profile!.name
  )
  const baseMsg = `删除档案「${item.profile.name}」（${item.profile.username}@${item.profile.host}）？`
  const jumpNote =
    dependents.length > 0
      ? `\n\n注意：有 ${dependents.length} 个档案把它当跳板（${dependents.map((p) => p.name).join('、')}）—— 删除后这些档案会连不上（请先改它们的 jump）`
      : ''
  const confirm = await vscode.window.showWarningMessage(
    baseMsg + jumpNote,
    { modal: true },
    '删除'
  )
  if (confirm !== '删除') return
  const profiles = profilesBefore
  const idx = profiles.findIndex(
    (p) => p.name === item.profile!.name && p.host === item.profile!.host && p.username === item.profile!.username
  )
  if (idx >= 0) profiles.splice(idx, 1)
  saveProfiles(ctx, profiles)
  await deletePassword(ctx, item.profile!.name)
  profilesProvider.refresh()
}

export async function pickOrCreateProfile(): Promise<ConnectionProfile | undefined> {
  const profiles = getProfiles(ctx)
  const items: ProfilePickItem[] = [
    ...profiles.map((p) => ({ label: `${p.name}  (${p.username}@${p.host})`, profile: p })),
    { label: '$(add) 新建连接档案…' }
  ]
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '选择连接档案或新建' })
  if (!picked) return undefined
  if (picked.profile) return picked.profile
  return createProfile()
}

export async function createProfile(): Promise<ConnectionProfile | undefined> {
  const name = await vscode.window.showInputBox({ prompt: '档案名', placeHolder: '生产堡垒机', ignoreFocusOut: true })
  if (!name) return undefined
  const host = await vscode.window.showInputBox({ prompt: '主机', ignoreFocusOut: true })
  if (!host) return undefined
  const portStr = await vscode.window.showInputBox({ prompt: '端口', value: '22', ignoreFocusOut: true })
  const username = await vscode.window.showInputBox({ prompt: '用户名', value: 'root', ignoreFocusOut: true })
  if (!username) return undefined
  const modePick = await vscode.window.showQuickPick(
    [
      { label: '直接 SSH', description: '普通服务器：登录后直接进 shell', mode: 'direct' as const },
      { label: '堡垒机', description: '登录后需过菜单选目标机/用户', mode: 'bastion' as const }
    ],
    { placeHolder: '连接模式' }
  )
  const authMethod = await vscode.window.showQuickPick(['password', 'key'], { placeHolder: '认证方式' })

  const profile: ConnectionProfile = {
    name,
    host,
    port: parseInt(portStr || '22', 10) || 22,
    username,
    authMethod: authMethod === 'key' ? 'key' : 'password',
    mode: modePick?.mode === 'direct' ? 'direct' : 'bastion'
  }
  if (authMethod === 'key') {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: '选择私钥'
    })
    if (uris && uris.length > 0) {
      const picked = uris[0].fsPath
      if (isPublicKeyPath(picked)) {
        // 选到 .pub 是常见错误：ssh2 会报「privateKey value does not contain a (valid) private key」
        // 而用户完全看不出原因。这里直接拦下，并说明 agent 模式的正确做法。
        const pick = await vscode.window.showWarningMessage(
          `这是公钥（${picked.split(/[\\/]/).pop()}），不能用来登录。` +
            '如果用 1Password / OpenSSH 的 agent，请点「跳过」——把私钥路径留空就是 agent 模式。',
          '重新选私钥',
          '留空（用 agent）'
        )
        if (pick === '重新选私钥') {
          const again = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectMany: false, openLabel: '选择私钥' })
          if (again && again.length > 0 && !isPublicKeyPath(again[0].fsPath)) {
            profile.privateKeyPath = again[0].fsPath
          }
        }
        // 选"留空（用 agent）"或取消 → privateKeyPath 保持不设置
      } else {
        profile.privateKeyPath = picked
      }
    }
  }

  // 跳板机（可选）：只在「直连档案」里选（排除自己）；取消该步 = 不使用跳板机（不算取消整个向导）
  type NewJumpItem = { label: string; description?: string; detail?: string; jump: string }
  const jumpCandidates = getProfiles(ctx).filter((p) => p.mode === 'direct' && p.name !== name)
  const jumpItems: NewJumpItem[] = [
    { label: '不使用跳板机', description: '直接连接（默认）', jump: '' },
    ...jumpCandidates.map((p) => ({
      label: `${p.name}（${p.username}@${p.host}）`,
      description: p.jump ? `自身经 ${p.jump} 跳转` : '直连档案，可作跳板机',
      detail: `jump = ${p.name}`,
      jump: p.name
    }))
  ]
  const jumpPick = await vscode.window.showQuickPick(jumpItems, {
    placeHolder: '跳板机（可选）：先 SSH 到它，再由它转发到本档案'
  })
  if (jumpPick && jumpPick.jump) profile.jump = jumpPick.jump

  const globalProxy = (vscode.workspace.getConfiguration('bastion').get<string>('proxy', '') ?? '').trim()
  const proxy = await vscode.window.showInputBox({
    prompt: globalProxy
      ? `本地代理（留空 = 跟随全局设置 ${redactProxyUrl(globalProxy)}；填 direct = 强制直连；或填 socks5://127.0.0.1:7890）`
      : '本地代理（可选；留空 = 直连。例：socks5://127.0.0.1:7890 或 http://127.0.0.1:7891；要强制直连可写 direct）',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const x = v.trim()
      if (!x || isDirectProxy(x)) return undefined
      return parseProxyUrl(x) ? undefined : '格式不对：socks5://主机:端口 或 http://主机:端口；强制直连写 direct'
    }
  })
  if (proxy && proxy.trim()) {
    const trimmed = proxy.trim()
    if (isDirectProxy(trimmed)) profile.proxy = 'direct'
    else {
      const parsed = parseProxyUrl(trimmed)
      if (parsed) profile.proxy = parsed.display
    }
  }

  const profiles = getProfiles(ctx)
  profiles.push(profile)
  saveProfiles(ctx, profiles)
  return profile
}
