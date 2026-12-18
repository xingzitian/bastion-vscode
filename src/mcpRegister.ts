/**
 * 把 MCP 服务接进 VS Code。
 *
 * 三件事：
 *   1. 启动一个只监听 127.0.0.1 的 MCP 端点（token 鉴权，见 `mcpServer.ts`）；
 *   2. 通过 `contributes.mcpServerDefinitionProviders` + `lm.registerMcpServerDefinitionProvider`
 *      把它**注册给 VS Code** —— 用户装完扩展就能在 Copilot（agent 模式）里直接用，
 *      不用手写任何 JSON。这是本扩展相对「纯 MCP 服务器」的结构性优势：
 *      我们已经有市场安装和自动更新，MCP 的配置门槛就被抹平了。
 *   3. 给一条 `BastionShell: 查看 MCP 端点` 命令：把 URL/token 和各种客户端要的
 *      配置片段**直接复制出来**，这样即使不用 VS Code 的注册（CodeBuddy / Trae /
 *      Cline 那种外部客户端），用户也能自己接上。
 *
 * 端点信息（token + 端口）持久化在 `~/.bastionshell/mcp.json`：
 * 端口固定、token 固定，用户粘一次配置就一直有效（VS Code 关掉端点就没了，
 * 下次启动还是同一对 —— 不然每次重启都要重配，等于不可用）。
 */

import * as fs from 'fs'
import * as vscode from 'vscode'
import { configFilePath, readJsonFile, writeJsonFile } from './core/config'
import { log } from './log'
import { sessionApi } from './aiSessionApi'
import { MCP_TOOL_DEFS } from './core/mcpTools'
import { newMcpToken, PortInUseError, portInUse, startMcpHttpServer, toMcpTool, type McpHttpHandle } from './core/mcpServer'
import { clearSlot, setSlot } from './status'
import { isStatusSlotEnabled } from './slots'
import { CLAIM_TTL_MS, OWNER_TICK_MS, claimIsFresh, decideOwnerTick, type ClaimSignal } from './core/mcpOwner'

export { CLAIM_TTL_MS, OWNER_TICK_MS, claimIsFresh, decideOwnerTick } from './core/mcpOwner'
export type { ClaimSignal } from './core/mcpOwner'
import { setMcpEndpointInfo, terminals } from './state'
import { loadActionRecords } from './core/actionLedgerIo'
import { cancelExecJob } from './aiBridge'
import { normalizeClientId } from './core/sessionBindings'
import { normalizeAiScope, SCOPE_INFO } from './core/aiAccess'
import type { McpClientToken, McpScope } from './core/mcpServer'

/** 必须和 package.json 里 `contributes.mcpServerDefinitionProviders[0].id` 一致 */
export const MCP_PROVIDER_ID = 'bastion'

export const MCP_STATE_FILE = 'mcp.json'
export const MCP_DEFAULT_PORT = 39311

interface McpState {
  /** 主访问令牌（持久，重启不变）= default 客户端，full 权限 */
  token: string
  /** P0b：为不同 AI 客户端单独签发的令牌（真隔离 + 权限分档） */
  clients?: McpClientToken[]
  /** **配置里要求的**端口（设置 bastion.mcpPort；也是下次启动要绑的端口） */
  port: number
  /** 这次实际绑上的端口（端口被占回退时会和上面不同）；纯诊断 + 给人看 */
  actualPort?: number
  /** 这次实际可用的端点地址 */
  url?: string
  /** 主导窗口：占着固定端口的那个 VS Code 窗口的扩展宿主 pid 与窗口名（只有主导窗口写） */
  ownerPid?: number
  ownerName?: string
  /** 交接请求：别的窗口请求"让 AI 连到我"时写进来；主导窗口看到 pid≠自己就让出固定端口 */
  claim?: ClaimSignal
  updatedAt?: string
}

const MCP_STATE_HEADER = [
  '// BastionShell 的 MCP 端点信息（自动生成，一般不用手改）',
  '//',
  '// 这个文件给两件事用：',
  '//   1. 让 token 在 VS Code 重启后保持不变 —— 这样你在别的 AI 客户端',
  '//      （CodeBuddy / Trae / Cline 等）里粘一次的 MCP 配置一直有效；',
  '//   2. 出问题时能直接看到 token 和实际端口（401 / 连不上时排查用）。',
  '//',
  '// port       = 设置 bastion.mcpPort 里要求的端口（下次启动就绑它）',
  '// actualPort = 这次实际绑上的端口。**端口被占用时会和 port 不同**，',
  '//              那就以 actualPort / url 为准（日志里也会说明）。',
  '// ownerPid / ownerName = 当前「AI 端点主导窗口」（占着固定端口的那个 VS Code 窗口）；',
  '//              只有主导窗口会写 url / actualPort / owner——副窗口退到随机端口，不覆盖这里。',
  '// claim      = 另一个窗口请求接管的临时信号（交接完成会自动清掉）。',
  '//',
  '// ⚠️ token 等于「能在你的会话里执行命令」的钥匙，别贴给别人。',
  '//    想换一把：删掉本文件，下次启动会重新生成。'
].join('\n')

let handle: McpHttpHandle | undefined
/** 正在交接/接管固定端口（watchdog 此时不插手） */
let claiming = false
let starting: Promise<McpHttpHandle | undefined> | undefined
let changeEmitter: vscode.EventEmitter<void> | undefined
let lastError = ''
/** serverInfo.version：用扩展自己的版本（工具变了版本必然也变，客户端会提示刷新工具） */
let serverVersion = '0.0.0'

function cfg<T>(key: string, fallback: T): T {
  const v = vscode.workspace.getConfiguration('bastion').get<T>(key)
  return v === undefined || v === null ? fallback : v
}

export function mcpEnabled(): boolean {
  return cfg<boolean>('mcpEnabled', true)
}

function readState(): McpState | undefined {
  return readJsonFile<McpState | undefined>(MCP_STATE_FILE, undefined, (v): v is McpState => {
    if (!v || typeof v !== 'object') return false
    const o = v as Record<string, unknown>
    return typeof o.token === 'string' && o.token.length >= 16 && typeof o.port === 'number'
  })
}

/** 写回状态（导出仅为测试：这里必须保留文件里已有的字段） */

export function writeState(state: McpState): void {
  try {
    // ⚠️ 必须**合并**文件里已有的字段，不能"只写自己知道的那几个"：
    //    端点启动成功后写回状态时曾经把 clients（签发的令牌）整个丢掉 ——
    //    用户签发令牌后一重启端点就"看不见了"（2026-10-21 真机反馈）。
    const prev = readState()
    const merged: McpState = { ...(prev ?? { token: '', port: 0 }), ...state }
    if (!merged.clients) merged.clients = prev?.clients
    writeJsonFile(MCP_STATE_FILE, merged, MCP_STATE_HEADER)
    // 这文件里有 token：类 Unix 上是 0600，Windows 上 chmod 基本无意义但无害
    try {
      fs.chmodSync(configFilePath(MCP_STATE_FILE), 0o600)
    } catch {
      /* ignore */
    }
  } catch (e) {
    log(`写入 MCP 状态文件失败（不影响使用，只是重启后 token 会变）: ${(e as Error).message}`)
  }
}

/**
 * 读已有的 token（没有就生成一份并落盘）。
 *
 * ⚠️ 端口**只认设置里的值**，不认文件里上次实际绑的那个：否则「端口被占 → 回退到
 * 随机端口」会被写回文件，下次启动又拿这个随机端口当目标端口 —— 端口就再也不固定了
 * （这条是测试抓出来的）。文件里的 `actualPort` 只是给人看/排查用的。
 */
export function loadOrCreateState(): McpState {
  const wantPort = cfg<number>('mcpPort', MCP_DEFAULT_PORT)
  const existing = readState()
  const token = existing?.token && existing.token.length >= 16 ? existing.token : newMcpToken()
  // ⚠️ clients（P0b 签发的令牌）必须**原样带回来**：这里以前只返回 {token, port}，
  // 结果一读写就把客户端令牌丢了（签了等于没签）。改端口重写文件时也要保留它们。
  const clients = existing?.clients ?? []
  if (!existing || existing.token !== token || existing.port !== wantPort) {
    writeState({
      token,
      port: wantPort,
      clients: clients.length > 0 ? clients : undefined,
      updatedAt: new Date().toISOString()
    })
  }
  return { token, port: wantPort, clients: clients.length > 0 ? clients : undefined }
}

/**
 * 保证端点在跑（幂等）。失败不抛给调用方 —— 返回 undefined，并把原因记在日志里。
 * MCP 服务起不来不该影响堡垒机本身的任何功能。
 */
/** 窗口名（给状态栏/交接提示用）：工作区名，没有就"未命名窗口" */
function windowLabel(): string {
  try {
    const name = vscode.workspace.name
    if (name) return name
    const folders = vscode.workspace.workspaceFolders
    if (folders && folders.length > 0) return folders.map((f) => f.name).join('+')
  } catch {
    /* ignore */
  }
  return '未命名窗口'
}

/** 这个 handle 是不是"占着固定端口的主导窗口" */
function isPrimaryHandle(h: McpHttpHandle, state: McpState): boolean {
  return state.port !== 0 && h.port === state.port
}

function endpointStateFor(h: McpHttpHandle, state: McpState): McpState {
  return {
    token: h.token,
    port: state.port,
    actualPort: h.port,
    url: h.url,
    ownerPid: process.pid,
    ownerName: windowLabel(),
    claim: undefined,
    clients: state.clients,
    updatedAt: new Date().toISOString()
  }
}

/**
 * 真正启动端点并把状态落好。
 *  - strict: 固定端口抢不到就失败（交接/接管用）
 *  - forceRandom: 直接用随机端口（让出固定端口后用）
 *
 * 只有"占着固定端口的主导窗口"才写 mcp.json 的 url / actualPort / owner*；
 * 退到随机端口的副窗口**不写** —— 否则面板/外部客户端会指向副窗口（或死端口）。
 */
async function startMcp(
  state: McpState,
  opts: { strict?: boolean; forceRandom?: boolean } = {}
): Promise<McpHttpHandle> {
  const h = await startMcpHttpServer({
    api: sessionApi,
    token: state.token,
    clients: state.clients ?? [],
    port: opts.forceRandom ? 0 : state.port,
    strictPort: opts.strict === true,
    serverName: 'bastionshell',
    serverVersion,
    // 网页版行动面板的数据源（读 JSONL 账本）—— 协议层不 import vscode，所以在这里注入
    ui: {
      listActions: () => loadActionRecords(300)
    },
    // 作业的宿主能力由这边注入（协议层不 import vscode）：Tasks 的 tasks/cancel 与 cursorMoved 要用
    jobs: {
      cursorOf: (sessionId) => {
        for (const [, term] of terminals) if (term.sessionId === sessionId) return term.screenCursor
        return undefined
      },
      cancel: async (jobId) => {
        await cancelExecJob({ jobId })
      }
    },
    log: (m) => log(m)
  })
  handle = h
  lastError = ''
  setMcpEndpointInfo({ url: h.url, port: h.port, portFallback: h.portFallback, version: serverVersion })
  const primary = isPrimaryHandle(h, state)
  log(
    `MCP 端点已启动：${h.url}（工具 ${MCP_TOOL_DEFS.length} 个` +
      (h.portFallback ? `；端口 ${state.port} 被占，已退到随机端口` : primary ? '；本窗口是 AI 端点主导' : '') +
      '）'
  )
  if (primary) writeState(endpointStateFor(h, state))
  // ⚠️ 端口回退过 / 换了端点就必须让 VS Code **重新问一次**：它手里缓存的是上一次的 URL，
  // 不刷新的话工具调用会打到错的端口（表现为「工具出错 / 连不上」）。
  if (h.portFallback || primary) changeEmitter?.fire()
  updateOwnerIndicator()
  return h
}

/**
 * 保证端点在跑（幂等）。失败不抛给调用方 —— 返回 undefined，并把原因记在日志里。
 * MCP 服务起不来不该影响堡垒机本身的任何功能。
 */
export async function ensureMcpServer(): Promise<McpHttpHandle | undefined> {
  if (handle) return handle
  if (starting) return starting
  if (!mcpEnabled()) return undefined

  starting = (async () => {
    try {
      return await startMcp(loadOrCreateState())
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      log(`MCP 端点启动失败：${lastError}`)
      return undefined
    } finally {
      starting = undefined
    }
  })()
  return starting
}

/** 让出固定端口：停掉自己 → 直接用随机端口重启（不写 mcp.json 的主导字段） */
async function yieldPrimary(): Promise<void> {
  const before = handle
  if (!before) return
  log(`MCP：窗口「${windowLabel()}」让出固定端口（另一个窗口请求交接）`)
  await stopMcp()
  try {
    await startMcp(loadOrCreateState(), { forceRandom: true })
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    log(`MCP：让出后重启随机端点失败：${lastError}`)
  }
  changeEmitter?.fire()
  updateOwnerIndicator()
}

/** 自动接管固定端口：我本来是副窗口（随机端口），固定端口空出来了 → 停掉自己，改绑固定端口 */
async function takeoverFixedPort(): Promise<void> {
  if (claiming) return
  claiming = true
  try {
    const state = loadOrCreateState()
    log(`MCP：固定端口 ${state.port} 空出来了 —— 接管它（本窗口成为 AI 端点主导）`)
    await stopMcp()
    await startMcp(state, { strict: true })
    changeEmitter?.fire()
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    log(`MCP：接管固定端口失败：${lastError}`)
    // 恢复一个自己能用的端点（随机端口）
    await ensureMcpServer()
  } finally {
    claiming = false
    updateOwnerIndicator()
  }
}

/** 当前是不是本窗口占着固定端口（给面板/命令用） */
export function amPrimaryWindow(): boolean {
  const state = readState()
  return !!handle && !!state && isPrimaryHandle(handle, state)
}

/** 刷新"AI 端点"状态栏：让用户一眼看出 DSH 现在连的是哪个窗口，点一下可切过来 */
function updateOwnerIndicator(): void {
  if (!mcpEnabled() || !handle || !isStatusSlotEnabled('mcp')) {
    clearSlot('mcp')
    return
  }
  const state = readState()
  const primary = !!state && isPrimaryHandle(handle, state)
  if (primary) {
    setSlot('mcp', {
      text: '$(radio-tower) AI: 本窗口',
      tooltip: '外部 AI（DSH）现在连的是本窗口（固定端口）。点一下可以查看/切换。',
      command: 'bastion.claimAiEndpoint'
    })
    return
  }
  const ownerName = state?.ownerName || ''
  const pid = state?.ownerPid ? `（pid ${state.ownerPid}）` : ''
  // 两个窗口开了同一个工作区时名字一样 —— 显示「另一个窗口」比显示同名更不容易看糊涂
  const label = ownerName && ownerName !== windowLabel() ? ownerName : '另一个窗口'
  setSlot('mcp', {
    text: `$(radio-tower) AI: ${label}`,
    tooltip: `外部 AI（DSH）现在连的是另一个窗口：${ownerName || '未命名窗口'}${pid}。点击把 AI 切到本窗口。`,
    command: 'bastion.claimAiEndpoint'
  })
}

/**
 * 命令：让 AI 连到这个窗口（切换 MCP 固定端口的主导权）。
 *
 * 流程：写 claim 信号 → 旧主导窗口（watchdog）看到后让出固定端口 → 本窗口严格绑定固定端口、
 * 更新 mcp.json → 固定 URL 的 AI 客户端（DSH）立刻落到本窗口，面板读 mcp.json 也一致。
 */
export async function claimAiEndpoint(): Promise<void> {
  if (!mcpEnabled()) {
    void vscode.window.showWarningMessage('MCP 端点是关的（bastion.mcpEnabled）—— 开了才能让 AI 连过来。')
    return
  }
  if (claiming) return
  const state0 = loadOrCreateState()
  if (handle && isPrimaryHandle(handle, state0)) {
    void vscode.window.showInformationMessage(`已经是本窗口了：AI（DSH）连的就是这里（${handle.url}）。`)
    return
  }
  if (!handle) await ensureMcpServer()
  const st = loadOrCreateState()
  const me = process.pid
  const myName = windowLabel()
  writeState({
    token: st.token,
    port: st.port,
    clients: st.clients,
    claim: { pid: me, name: myName, at: new Date().toISOString() },
    updatedAt: new Date().toISOString()
  })
  log(`MCP：本窗口（${myName}，pid ${me}）请求接管 AI 端点…`)
  claiming = true
  let ok = false
  try {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      try {
        await stopMcp()
        await startMcp(st, { strict: true })
        ok = true
        break
      } catch (e) {
        if (!(e instanceof PortInUseError)) throw e
        await new Promise<void>((r) => setTimeout(r, 250))
      }
    }
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    log(`MCP：切换失败：${lastError}`)
  } finally {
    claiming = false
    if (!ok) {
      // 清掉自己的 claim，并恢复本窗口自己的端点（通常是随机端口）
      const st2 = readState()
      if (st2?.claim && st2.claim.pid === me) {
        writeState({
          token: st2.token,
          port: st2.port,
          clients: st2.clients,
          claim: undefined,
          updatedAt: new Date().toISOString()
        })
      }
      await ensureMcpServer()
      updateOwnerIndicator()
    }
  }
  if (ok) {
    updateOwnerIndicator()
    void vscode.window.showInformationMessage(`已切到本窗口（${myName}）：DSH 再发指令，终端/AI 会话就会开在这里。`)
    return
  }
  const cur = readState()
  const blocker = cur?.ownerName || '另一个窗口'
  const pid = cur?.ownerPid ? `（pid ${cur.ownerPid}）` : ''
  void vscode.window.showWarningMessage(
    `没能切到本窗口：固定端口 ${st.port} 还被「${blocker}」${pid}占着（它没让出，可能卡了）。先关掉或重载那个窗口再试。`
  )
}

/** watchdog：每 ~1.2s 看一眼交接/接管/自我修复 */
async function ownerTick(): Promise<void> {
  // ⚠️ 没有活端点（刚 stop / 交接循环里）时不行动：否则会在 stop 的间隙把端口抢回来
  if (!mcpEnabled() || claiming || !handle) return
  try {
    const state = readState()
    if (!state || !state.port) return
    const h = handle
    const primary = !!h && isPrimaryHandle(h, state)
    const free = !primary && !(await portInUse('127.0.0.1', state.port))
    const action = decideOwnerTick({
      selfPid: process.pid,
      isPrimary: primary,
      fixedPortFree: free,
      state: { ownerPid: state.ownerPid, claim: state.claim },
      now: Date.now()
    })
    if (action === 'yield') {
      await yieldPrimary()
      return
    }
    if (action === 'takeover') {
      await takeoverFixedPort()
      return
    }
    if (primary && h) {
      // 自我修复：我占着固定端口，但 mcp.json 的 owner/url 不是我的（被旧版本窗口覆盖 / 文件被删）→ 重写
      if (state.ownerPid !== process.pid || state.url !== h.url || state.ownerName !== windowLabel()) {
        writeState(endpointStateFor(h, state))
        log('MCP：修正 mcp.json 的主导信息（应为当前固定端口占用者）')
      }
    }
    updateOwnerIndicator()
  } catch (e) {
    log(`MCP 主导检查出错：${(e as Error).message}`)
  }
}

export async function stopMcp(): Promise<void> {
  const h = handle
  handle = undefined
  setMcpEndpointInfo(undefined)
  if (!h) return
  try {
    await h.close()
    log('MCP 端点已停止')
  } catch (e) {
    log(`MCP 端点停止出错：${(e as Error).message}`)
  }
}

/** 当前端点（没起来时返回 undefined） */
/** 给别的模块（右侧面板的「复制 MCP 配置」）用的 streamableHttp 片段 */
export function mcpStreamableHttpConfig(): { ok: true; json: string } | { ok: false; error: string } {
  const h = mcpEndpoint()
  if (!h) return { ok: false, error: 'MCP 端点没起来（先打开设置里的 bastion.mcpEnabled）' }
  return { ok: true, json: streamableHttpSnippet(h.url, h.token) }
}

export function mcpEndpoint(): { url: string; token: string; port: number } | undefined {
  return handle ? { url: handle.url, token: handle.token, port: handle.port } : undefined
}

export function mcpLastError(): string {
  return lastError
}

function vsCodeConfigSnippet(url: string, token: string): string {
  return JSON.stringify(
    { servers: { bastion: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2
  )
}

function otherClientSnippet(url: string, token: string): string {
  return JSON.stringify(
    { mcpServers: { bastion: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2
  )
}

/**
 * 给「类型下拉里写的是 streamableHttp」的客户端用。
 *
 * 有些客户端（例如某些「快速创建」面板）把传输类型枚举成 `streamableHttp`，只认这个字面量，
 * `http` 会被当成未知类型。内容与 otherClientSnippet 完全一样，只是 type 的写法不同。
 * 我们就是 POST /mcp + application/json，属于 Streamable HTTP 的合法子集
 * （GET 回 405 是规范允许的，我们不做服务端主动推送）。
 */
function streamableHttpSnippet(url: string, token: string): string {
  return JSON.stringify(
    { mcpServers: { bastion: { type: 'streamableHttp', url, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2
  )
}

async function copy(text: string, what: string): Promise<void> {
  await vscode.env.clipboard.writeText(text)
  vscode.window.setStatusBarMessage(`$(clippy) 已复制${what}`, 3000)
}

/** 命令：查看 / 复制 MCP 端点信息 */
// ───────────────── P0b：每个 AI 一把令牌（真隔离 + 权限分档）─────────────────

/** 已签发的客户端令牌（不含主令牌） */
export function mcpClientTokens(): McpClientToken[] {
  return loadOrCreateState().clients ?? []
}

async function restartAfterTokenChange(): Promise<void> {
  await stopMcp()
  await ensureMcpServer()
  changeEmitter?.fire()
}

/** 主令牌（给 UI 显示掩码用；不要直接打印完整值） */
export function mcpMainToken(): string {
  return loadOrCreateState().token
}

/** 只改权限档、不重启（测试用） */
export function setClientScopeState(label: string, scope: McpScope): boolean {
  const state = loadOrCreateState()
  const clients = state.clients ?? []
  let hit = false
  const next = clients.map((c) => {
    if (normalizeClientId(c.label) !== normalizeClientId(label)) return c
    hit = true
    return { ...c, scope }
  })
  if (!hit) return false
  writeState({ ...state, clients: next, updatedAt: new Date().toISOString() })
  log(`已把客户端 ${label} 的权限改成 ${scope}`)
  return true
}

export async function setClientScope(label: string, scope: McpScope): Promise<boolean> {
  const ok = setClientScopeState(label, scope)
  if (ok) await restartAfterTokenChange()
  return ok
}

/** 只写状态、不重启端点（测试用；生产走 issueClientToken） */
export function writeClientToken(label: string, scope: McpScope): McpClientToken | { error: string } {
  const clean = label.trim().slice(0, 32)
  if (!clean) return { error: '标签不能为空（例如 claude / trae / 排障-AI）' }
  const state = loadOrCreateState()
  const clients = state.clients ?? []
  if (clients.some((c) => normalizeClientId(c.label) === normalizeClientId(clean))) {
    return { error: `已经有标签「${clean}」的令牌了 —— 先吊销再签发` }
  }
  const created: McpClientToken = { token: newMcpToken(), label: clean, scope }
  writeState({ ...state, clients: [...clients, created], updatedAt: new Date().toISOString() })
  log(`已为客户端 ${clean} 签发令牌（权限 ${scope}）`)
  return created
}

/** 签发令牌并让端点立刻生效（重启一次） */
export async function issueClientToken(label: string, scope: McpScope): Promise<McpClientToken | { error: string }> {
  const created = writeClientToken(label, scope)
  if (!('error' in created)) await restartAfterTokenChange()
  return created
}

/** 只改状态、不重启端点（测试用） */
export function removeClientToken(label: string): boolean {
  const state = loadOrCreateState()
  const clients = state.clients ?? []
  const next = clients.filter((c) => normalizeClientId(c.label) !== normalizeClientId(label))
  if (next.length === clients.length) return false
  writeState({ ...state, clients: next, updatedAt: new Date().toISOString() })
  log(`已吊销客户端 ${label} 的令牌`)
  return true
}

export async function revokeClientToken(label: string): Promise<boolean> {
  const removed = removeClientToken(label)
  if (removed) await restartAfterTokenChange()
  return removed
}

/** 签发流程：权限档用**人话**讲清能做什么 / 不能做什么（树和命令面板都调它） */
export async function issueTokenFlow(prefillLabel?: string): Promise<void> {
  if (!mcpEnabled()) {
    void vscode.window.showWarningMessage('MCP 端点是关的（bastion.mcpEnabled），签了令牌也连不上。')
    return
  }
  const scope = await vscode.window.showQuickPick(
    (['observer', 'operator', 'full'] as McpScope[]).map((s) => ({
      label: `${SCOPE_INFO[s].label}（${s}）`,
      description: SCOPE_INFO[s].plain,
      detail: `能：${SCOPE_INFO[s].can.join('・')}　不能：${SCOPE_INFO[s].cannot.join('・') || '（没有限制）'}`,
      s
    })),
    { placeHolder: '这个 AI 客户端能做什么？' }
  )
  if (!scope) return
  const label = await vscode.window.showInputBox({
    prompt:
      '给它起个标签（会出现在左侧「AI 访问」和 listSessions 的 owners 里）' +
      (prefillLabel ? '。要限制' + prefillLabel + ' 就填它本身：同名令牌会接管那个客户端已有的绑定' : ''),
    value: prefillLabel ?? '',
    placeHolder: 'claude / trae / 排障-AI',
    ignoreFocusOut: true
  })
  if (!label) return
  const created = await issueClientToken(label, scope.s)
  if ('error' in created) {
    void vscode.window.showWarningMessage(created.error)
    return
  }
  const copy = await vscode.window.showInformationMessage(
    `已签发：${created.label}（${SCOPE_INFO[scope.s].label}）\n` +
      `能：${SCOPE_INFO[scope.s].can.join('・')}` +
      (SCOPE_INFO[scope.s].cannot.length ? `\n不能：${SCOPE_INFO[scope.s].cannot.join('・')}` : '') +
      `\n\n令牌：${created.token}\n\n⚠️ 只显示这一次，现在粘到那个 AI 客户端的配置里。`,
    '复制令牌'
  )
  if (copy) await vscode.env.clipboard.writeText(created.token)
}

/** 吊销流程（树右键 / 命令面板共用） */
export async function revokeTokenFlow(label?: string): Promise<void> {
  const clients = mcpClientTokens()
  if (clients.length === 0) {
    void vscode.window.showInformationMessage('还没有单独签发的令牌（所有人都在用主令牌）。')
    return
  }
  const target =
    label ??
    (await vscode.window.showQuickPick(
      clients.map((c) => ({ label: c.label, description: `${SCOPE_INFO[normalizeAiScope(c.scope)].label} · ${c.token.slice(0, 6)}…` })),
      { placeHolder: '吊销哪个客户端的令牌？' }
    ))?.label
  if (!target) return
  const ok = await vscode.window.showWarningMessage(`吊销「${target}」的令牌？它那个 AI 会立刻连不上。`, '吊销', '取消')
  if (ok !== '吊销') return
  const done = await revokeClientToken(target)
  void vscode.window.showInformationMessage(done ? `已吊销 ${target}` : `没找到 ${target}`)
}

/** 改权限流程（树右键） */
export async function changeTokenScopeFlow(label: string): Promise<void> {
  const cur = mcpClientTokens().find((c) => normalizeClientId(c.label) === normalizeClientId(label))
  const pick = await vscode.window.showQuickPick(
    (['observer', 'operator', 'full'] as McpScope[]).map((s) => ({
      label: `${SCOPE_INFO[s].label}（${s}）${cur && normalizeAiScope(cur.scope) === s ? ' ← 当前' : ''}`,
      description: SCOPE_INFO[s].plain,
      detail: `能：${SCOPE_INFO[s].can.join('・')}　不能：${SCOPE_INFO[s].cannot.join('・') || '（没有限制）'}`,
      s
    })),
    { placeHolder: `把「${label}」改成哪一档？` }
  )
  if (!pick) return
  const ok = await setClientScope(label, pick.s)
  void vscode.window.showInformationMessage(
    ok ? `${label} 的权限已改为 ${SCOPE_INFO[pick.s].label}（${SCOPE_INFO[pick.s].plain}）` : `没找到 ${label}`
  )
}

/** 命令：管理外部 AI 的令牌（签发 / 查看 / 吊销） */
export async function manageAiTokens(): Promise<void> {
  if (!mcpEnabled()) {
    const pick = await vscode.window.showWarningMessage(
      'MCP 端点是关的（bastion.mcpEnabled），签了令牌也连不上。',
      '打开设置并启用'
    )
    if (pick) {
      await vscode.workspace.getConfiguration('bastion').update('mcpEnabled', true, vscode.ConfigurationTarget.Global)
      changeEmitter?.fire()
    }
    return
  }
  const clients = mcpClientTokens()
  const items: (vscode.QuickPickItem & { act: 'issue' | 'revoke'; label?: string })[] = [
    {
      label: '$(add) 签发新令牌（给一个 AI 客户端）',
      description: 'observer 只读 / operator 可写 / full 还能连新机器',
      act: 'issue'
    }
  ]
  for (const c of clients) {
    items.push({
      label: `$(key) ${c.label}`,
      description: `${c.scope} · ${c.token.slice(0, 6)}…`,
      act: 'revoke',
      label2: c.label
    } as never)
  }
  if (clients.length === 0) {
    items.push({ label: '（还没有单独签发的令牌，所有人都用主令牌 default）', description: '', act: 'revoke' })
  }
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '外部 AI 令牌：签发 / 吊销' })
  if (!picked) return
  if (picked.act === 'issue') {
    const scope = await vscode.window.showQuickPick(
      [
        { label: 'observer（只读）', description: '只能 list / tail / health —— 给"只许看"的第二个 AI' },
        { label: 'operator（可写）', description: '可以 exec / push / pull，但不能连新机器' },
        { label: 'full（全权）', description: '和主令牌一样，谨慎签发' }
      ],
      { placeHolder: '这个客户端能做什么？' }
    )
    if (!scope) return
    const label = await vscode.window.showInputBox({
      prompt: '给它起个标签（会出现在 listSessions 的 owners 里）',
      placeHolder: 'claude / trae / 排障-AI',
      ignoreFocusOut: true
    })
    if (!label) return
    const s = scope.label.startsWith('observer') ? 'observer' : scope.label.startsWith('operator') ? 'operator' : 'full'
    const created = await issueClientToken(label, s)
    if ('error' in created) {
      void vscode.window.showWarningMessage(created.error)
      return
    }
    const copy = await vscode.window.showInformationMessage(
      `已签发：${created.label}（权限 ${created.scope}）\n令牌：${created.token}\n\n⚠️ 这串令牌只显示这一次，请现在粘到那个 AI 客户端的配置里。`,
      '复制令牌'
    )
    if (copy) await vscode.env.clipboard.writeText(created.token)
    return
  }
  if (!picked.label) return
  const ok = await vscode.window.showWarningMessage(`吊销「${picked.label}」的令牌？它那个 AI 会立刻连不上。`, '吊销', '取消')
  if (ok !== '吊销') return
  const done = await revokeClientToken(picked.label)
  void vscode.window.showInformationMessage(done ? `已吊销 ${picked.label}` : `没找到 ${picked.label}`)
}

export async function showMcpInfo(): Promise<void> {
  if (!mcpEnabled()) {
    const pick = await vscode.window.showWarningMessage(
      'BastionShell 的 MCP 端点当前是关闭的（设置 bastion.mcpEnabled）。',
      '打开设置并启用'
    )
    if (pick) {
      await vscode.workspace.getConfiguration('bastion').update('mcpEnabled', true, vscode.ConfigurationTarget.Global)
      changeEmitter?.fire()
    }
    return
  }

  const h = await ensureMcpServer()
  if (!h) {
    const pick = await vscode.window.showErrorMessage(
      `MCP 端点没起来：${lastError || '未知原因'}（详见「输出 → BastionShell」）`,
      '打开日志'
    )
    if (pick) void vscode.commands.executeCommand('bastion.showLog')
    return
  }

  const tools = MCP_TOOL_DEFS.map((d) => d.name).join('、')
  const items: (vscode.QuickPickItem & { act: () => Promise<void> | void })[] = [
    {
      label: '$(clippy) 复制端点 URL 和 token',
      description: h.url,
      act: () => copy(`${h.url}\n${h.token}`, '端点 URL 和 token')
    },
    {
      label: '$(clippy) 复制 VS Code 手动配置',
      description: '.vscode/mcp.json 或用户 mcp.json 里的 servers 段',
      detail: 'VS Code 已经自动注册了，这一条是备用：想在别的窗口/别的机器上手配时用',
      act: () => copy(vsCodeConfigSnippet(h.url, h.token), 'VS Code 配置片段')
    },
    {
      label: '$(clippy) 复制其它 AI 客户端的配置',
      description: 'CodeBuddy / Trae / Cline / Claude Code 等（mcpServers 段，HTTP 传输）',
      detail: '粘一次就一直有效（端口和 token 固定）；前提是本机 VS Code 开着、扩展已激活',
      act: () => copy(otherClientSnippet(h.url, h.token), '其它客户端配置片段')
    },
    {
      label: '$(clippy) 复制「streamableHttp」类型配置',
      description: '给类型下拉里写 streamableHttp 的客户端（内容与上一条相同，只是 type 的写法）',
      detail: '我们是 POST /mcp + application/json；GET /mcp 回 405 是规范允许的（不做服务端推送）',
      act: () => copy(streamableHttpSnippet(h.url, h.token), 'streamableHttp 配置片段')
    },
    {
      label: '$(list-unordered) 查看已注册的工具',
      description: `${MCP_TOOL_DEFS.length} 个：${tools}`,
      act: () => {
        void vscode.window.showInformationMessage(
          `BastionShell MCP 工具（${MCP_TOOL_DEFS.length} 个）：\n` + MCP_TOOL_DEFS.map((d) => `• ${d.name}${d.readOnly ? '（只读）' : ''}`).join('\n'),
          { modal: true }
        )
      }
    },
    {
      label: '$(output) 打开日志',
      description: '端点地址、请求错误都记在这里',
      act: () => void vscode.commands.executeCommand('bastion.showLog')
    }
  ]

  const picked = await vscode.window.showQuickPick(items, {
    title: `BastionShell MCP 端点（${h.url}）`,
    placeHolder: `状态：运行中 · 端口 ${h.port} · ${MCP_TOOL_DEFS.length} 个工具`
  })
  if (picked) await picked.act()
}

/**
 * 在 activate() 里调用：启动端点 + 注册 provider + 注册命令。
 *
 * 注册 provider 必须是激活时同步完成的（VS Code 的约定），所以这里只做注册，
 * 真正启动 HTTP 监听放在 `provideMcpServerDefinitions` / 命令行里做。
 */
/**
 * 装完之后**主动告诉用户一次**：这个扩展也是个 MCP 服务端，外部 AI（Claude Desktop / Trae /
 * CodeBuddy / 任何支持 HTTP MCP 的客户端）可以直接连上你**已经登录好的**堡垒机会话 ——
 * 不用装 node、不用 npm、不用再跑一个转发器，VS Code 开着就够了。
 *
 * 为什么值得主动弹一次（2026-09-15 维护者反馈）：这个能力一直有，但**藏得太深** ——
 * 我们自己都忘了它在哪，用户更不可能发现。所以：只在**第一次**激活时弹一次，
 * 按钮直接跳到那条一键复制配置的命令。
 */
async function announceExternalMcpOnce(context: vscode.ExtensionContext, h: McpHttpHandle): Promise<void> {
  const KEY = 'bastion.mcpAnnounced';
  try {
    if (context.globalState.get<boolean>(KEY)) return;
    await context.globalState.update(KEY, true);
  } catch {
    return; // 读不到状态就别弹，免得每次激活都打扰
  }
  const pick = await vscode.window.showInformationMessage(
    `BastionShell 也是一个 MCP 服务端：外部 AI 可以直接连上它（${h.url}），操作你已经登录好的会话 —— 不用装 node、不用 npm，VS Code 开着就行。`,
    '一键复制客户端配置',
    '看能干什么'
  );
  if (pick === '一键复制客户端配置') void showMcpInfo();
  else if (pick === '看能干什么') void vscode.env.openExternal(vscode.Uri.parse('https://github.com/xingzitian/bastion-vscode#让外部-ai-直接用你的堡垒机会话mcp'));
}

export function registerMcp(context: vscode.ExtensionContext): void {
  changeEmitter = new vscode.EventEmitter<void>()
  serverVersion = (context.extension?.packageJSON?.version as string) ?? '0.0.0'

  // 注意：命令本身统一在 extension.ts 里注册（那边是唯一的「装配」处，
  // manifest 测试也据此对账「清单里的命令都真的注册了」）。这里只负责
  // provider、监听和启动。

  // 设置里改了开关/端口 → 让 VS Code 重新问一遍，并（必要时）停掉端点
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      // 底栏格子开关动了 → 刷新「AI 端点」那格是否显示
      if (e.affectsConfiguration('bastion.statusBarItems')) updateOwnerIndicator()
      if (!e.affectsConfiguration('bastion.mcpEnabled') && !e.affectsConfiguration('bastion.mcpPort')) return
      changeEmitter?.fire()
      if (!mcpEnabled()) {
        void stopMcp()
        clearSlot('mcp')
      } else void ensureMcpServer()
    })
  )

  // 主导权 watchdog：负责「另一个窗口请求交接时让出」「主导窗口关掉后自动接管」「修正 mcp.json」
  const ownerTimer = setInterval(() => {
    void ownerTick()
  }, OWNER_TICK_MS)
  ownerTimer.unref?.()
  context.subscriptions.push({ dispose: () => clearInterval(ownerTimer) })
  updateOwnerIndicator()

  // 端点随扩展激活就起来：这样外部客户端（CodeBuddy / Trae）不必等你在 VS Code 里发一次提问
  if (mcpEnabled()) {
    void ensureMcpServer().then((h) => {
      // 起来之后主动让 VS Code 重新取一次定义：扩展重载（比如刚装完新版本）后，
      // 客户端手里那张定义可能是上一轮的 URL —— 不刷新就会表现成「工具调用出错」。
      changeEmitter?.fire()
      if (h) void announceExternalMcpOnce(context, h)
    })
  }

  // 老版本 VS Code：这两个 MCP API 是 1.101 才有的，缺了也不能让激活失败
  const lm = (vscode as unknown as {
    lm?: {
      registerMcpServerDefinitionProvider?: (
        id: string,
        provider: vscode.McpServerDefinitionProvider
      ) => vscode.Disposable
    }
  }).lm
  const Ctor = (vscode as unknown as { McpHttpServerDefinition?: new (...args: unknown[]) => vscode.McpServerDefinition })
    .McpHttpServerDefinition

  if (typeof lm?.registerMcpServerDefinitionProvider !== 'function' || typeof Ctor !== 'function') {
    log(
      '当前 VS Code 版本不支持扩展注册 MCP 服务器（需要 1.101+）——已跳过自动注册；' +
        '仍然可以用「BastionShell: 查看 MCP 端点」拿到 URL/token 手动配置'
    )
    return
  }

  context.subscriptions.push(
    lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: changeEmitter.event,
      /**
       * VS Code 真要**启动**这个服务时会调这里（文档明确说：此时可以做事，包括需要用户交互的事）。
       *
       * 我们用它做两件事：
       *   1. 端点可能还没起（刚改过设置 / 刚重载扩展）→ 这里确保它起来；
       *   2. 交回**当前**的 URL 和 token —— 不复用它手里那份可能过期的定义，
       *      否则端点重启后客户端拿着旧 token，工具调用一水 401，还很难看出原因。
       */
      resolveMcpServerDefinition: async () => {
        if (!mcpEnabled()) return undefined
        const live = await ensureMcpServer()
        if (!live) {
          log(`MCP：resolve 时端点没起（${lastError || '未知原因'}）—— 不启动`)
          return undefined
        }
        return new Ctor('BastionShell', vscode.Uri.parse(live.url), { Authorization: `Bearer ${live.token}` }, serverVersion)
      },
      provideMcpServerDefinitions: async () => {
        if (!mcpEnabled()) return []
        const h = await ensureMcpServer()
        if (!h) return []
        return [
          new Ctor('BastionShell', vscode.Uri.parse(h.url), { Authorization: `Bearer ${h.token}` }, serverVersion)
        ]
      }
    })
  )

  log(`MCP：已向 VS Code 注册 provider「${MCP_PROVIDER_ID}」（工具 ${MCP_TOOL_DEFS.length} 个）`)
}

/** 给「查看已注册工具」用的展示（测试与文档引用） */
export function mcpToolSummary(): string[] {
  return MCP_TOOL_DEFS.map((d) => {
    const t = toMcpTool(d) as { name: string; annotations?: { readOnlyHint?: boolean } }
    return `${t.name}${t.annotations?.readOnlyHint ? '（只读）' : ''}`
  })
}

/** 当前 mcp.json 里的 token（网页版面板要用它拼地址；读不到就返回空串） */
export function currentMcpToken(): string {
  try {
    const j = readJsonFile<{ token?: string }>(MCP_STATE_FILE, {}, (v): v is { token?: string } => typeof v === 'object' && v !== null)
    return typeof j.token === 'string' ? j.token : ''
  } catch {
    return ''
  }
}