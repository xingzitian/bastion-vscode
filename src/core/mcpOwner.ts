/**
 * MCP 端点主导权（多 VS Code 窗口）的纯逻辑：claim 新鲜度 + watchdog 该做什么。
 *
 * 不 import vscode / 网络 —— 好单测。
 *
 * 背景：每个 VS Code 窗口一个扩展宿主、一个 MCP HTTP 服务端。固定端口只有第一个窗口能绑上
 * 并写 `~/.bastionshell/mcp.json` 的 owner 字段（主导窗口）。用户用「让 AI 连到这个窗口」
 * 切换时，本窗口写一个 claim 信号；旧主导窗口的 watchdog 看到后让出端口。
 */

/** 交接请求多久算"新鲜"（毫秒）—— 太旧的 claim 不算数（防窗口崩了留下脏 claim） */
export const CLAIM_TTL_MS = 20_000
/** 主导权 watchdog 的间隔 */
export const OWNER_TICK_MS = 1_200

export interface ClaimSignal {
  pid: number
  name?: string
  at?: string
}

/** claim 是否还新鲜（有效） */
export function claimIsFresh(claim: ClaimSignal | undefined, now: number): boolean {
  if (!claim || typeof claim.pid !== 'number' || !Number.isFinite(claim.pid)) return false
  const at = claim.at ? Date.parse(claim.at) : NaN
  if (!Number.isFinite(at)) return false
  const age = now - at
  return age >= 0 && age <= CLAIM_TTL_MS
}

/**
 * 定时器每个 tick 该做什么（纯函数，好测）。
 *  - 'yield'    我是主导，但有别的窗口请求交接 → 让出固定端口
 *  - 'takeover' 我是副窗口，固定端口空着、也没人正在交接 → 自动接管
 *  - 'idle'     什么都不做
 */
export function decideOwnerTick(input: {
  selfPid: number
  isPrimary: boolean
  fixedPortFree: boolean
  state: { ownerPid?: number; claim?: ClaimSignal }
  now: number
}): 'yield' | 'takeover' | 'idle' {
  const claim = input.state.claim
  const fresh = claimIsFresh(claim, input.now)
  const claimedByOther = fresh && claim!.pid !== input.selfPid
  if (input.isPrimary) return claimedByOther ? 'yield' : 'idle'
  if (claimedByOther) return 'idle' // 别人正在交接：让他先来
  if (fresh && claim!.pid === input.selfPid) return 'idle' // 自己发起的交接由命令流程处理
  return input.fixedPortFree ? 'takeover' : 'idle'
}
