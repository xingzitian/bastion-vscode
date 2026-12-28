/**
 * 跳板机链解析（0.4.25，纯逻辑，不依赖 vscode）。
 *
 * `profile.jump` 填的是**另一个档案的 name（或别名）**，语义同 OpenSSH 的 ProxyJump：
 * 先 SSH 到跳板机，再从跳板机转发到目标 host:port。
 *
 * 这里只做「要经过哪些跳板、按什么顺序」的静态解析：
 *   - 根跳板 → … → 紧邻目标的跳板（不含目标自己）；无跳板 = []；
 *   - 跳板必须是直连档案（`mode === 'direct'`）；目标 direct / bastion 均可；
 *   - 找不到 / 成环 / 过深 / 跳板是堡垒机 → 返回可读的 `error`（调用方展示，不抛异常）。
 *
 * 真正的连接（forwardOut 隧道、认证、生命周期）在 `connection.ts`，凭据解析在 `sessions.ts`。
 */

export interface JumpProfileLike {
  name: string
  host: string
  port?: number
  username?: string
  mode?: 'direct' | 'bastion'
  jump?: string
  aliases?: string[]
  authMethod?: 'password' | 'key'
  privateKeyPath?: string
  proxy?: string
}

export interface JumpChainResult {
  /** 根跳板 → … → 紧邻目标的跳板（不含目标本身）；无跳板 = [] */
  hops: JumpProfileLike[]
  error?: string
}

/** 最多允许几跳（不含目标本身）—— 防止手滑写出超长链，也兜底环检测 */
export const MAX_JUMP_HOPS = 8

/** 改名对账用：旧档案名 → 新档案名 */
export interface JumpRename {
  from: string
  to: string
}

/**
 * 按 jump 引用找档案：**name 精确匹配优先**，其次 aliases（忽略大小写）。
 *
 * - 同名多个 / 同一别名命中多个 → 返回 `error`（明确报错，不悄悄取第一个：跳板走错机器比连不上更糟）；
 * - 找不到 → `error` 为空（由调用方拼带上下文的文案）；
 * - 空引用 → `{}`。
 */
export function findJumpProfile(
  want: string,
  profiles: readonly JumpProfileLike[]
): { profile?: JumpProfileLike; error?: string } {
  const key = (want ?? '').trim()
  if (!key) return {}
  const byName = profiles.filter((p) => (p.name ?? '').trim() === key)
  if (byName.length === 1) return { profile: byName[0] }
  if (byName.length > 1) {
    return { error: `跳板机档案名「${key}」重复（${byName.map((p) => p.name).join('、')}），无法确定用哪一个` }
  }
  const lower = key.toLowerCase()
  const byAlias = profiles.filter((p) => (p.aliases ?? []).some((a) => String(a).trim().toLowerCase() === lower))
  if (byAlias.length === 1) return { profile: byAlias[0] }
  if (byAlias.length > 1) {
    return { error: `跳板机别名「${key}」有歧义：同时匹配档案 ${byAlias.map((p) => p.name).join('、')}` }
  }
  return {}
}

/**
 * 解析 target 的跳板链。纯函数，不修改 target / profiles。
 *
 * 返回的 `hops` 永远是**从根到离目标最近的跳板**的顺序（连接时按这个顺序逐跳拨号，
 * 最后从 `hops[hops.length - 1]` 转发到目标）。
 */
export function resolveJumpChain(
  target: JumpProfileLike,
  profiles: readonly JumpProfileLike[]
): JumpChainResult {
  // 沿 jump 字段从目标往外找：先找到的是「紧邻目标的跳板」，最后才是根跳板。
  // 返回给调用方的顺序是**根 → … → 紧邻目标**（连接顺序），所以出口处 reverse。
  const found: JumpProfileLike[] = []
  const done = (error?: string): JumpChainResult => {
    const hops = found.slice().reverse()
    return error ? { hops, error } : { hops }
  }
  // 链文本（含目标自己），报错时用：`A → B → A`
  const chain: string[] = [target.name]
  const visited = new Set<string>([target.name])
  let current: JumpProfileLike = target

  for (;;) {
    const want = typeof current.jump === 'string' ? current.jump.trim() : ''
    if (!want) return done()

    const hit = findJumpProfile(want, profiles)
    if (!hit.profile) {
      const head = hit.error ?? `找不到跳板机档案「${want}」（档案 ${current.name} 的 jump 指向它）`
      // 歧义/重复名字也补上上下文（谁在引用它）
      const withCtx = hit.error ? `${hit.error}（档案 ${current.name} 的 jump 指向它）` : head
      return done(`${withCtx}；跳板链：${[...chain, want].join(' → ')}`)
    }

    const next = hit.profile
    const chainNext = [...chain, next.name]

    if (visited.has(next.name)) {
      return done(`跳板链成环：${chainNext.join(' → ')}`)
    }
    if (next.mode !== 'direct') {
      return done(
        `跳板机「${next.name}」是堡垒机档案（mode=${next.mode ?? 'bastion'}）—— 0.4.25 只支持直连档案当跳板`
      )
    }
    if (next === target || next.name === target.name) {
      // 兜底（正常已被 visited 拦下）：目标自己当跳板也是环
      return done(`跳板链成环：${chainNext.join(' → ')}`)
    }
    if (found.length >= MAX_JUMP_HOPS) {
      return done(
        `跳板链超过最大深度 ${MAX_JUMP_HOPS} 跳：${chainNext.join(' → ')}（请精简链或拆分档案）`
      )
    }

    found.push(next)
    visited.add(next.name)
    chain.push(next.name)
    current = next
  }
}

/**
 * 改名对账（纯逻辑）：本次保存把档案 `renames.from` 改名为 `renames.to` 时，
 * 把其它档案的 `jump` 跟着改到新名字。
 *
 * - 旧引用按 `before` 列表解析（name 精确优先，其次别名）——所以既处理「jump 写旧 name」，
 *   也处理「jump 写旧 alias、但它指向的档案被改名」；
 * - 指向没改名档案的 jump 原样保留；指向已删除档案的也保留（连接时报清晰错误）；
 * - 不修改入参，返回新数组（没改动时数组元素保持原对象）。
 */
export function remapJumpAfterRename<T extends JumpProfileLike>(
  before: readonly JumpProfileLike[],
  after: readonly T[],
  renames: ReadonlyArray<JumpRename>
): T[] {
  if (renames.length === 0) return after.slice()
  const byFrom = new Map<string, string>()
  for (const r of renames) byFrom.set(r.from, r.to)
  return after.map((p) => {
    const want = typeof p.jump === 'string' ? p.jump.trim() : ''
    if (!want) return p
    const oldHit = findJumpProfile(want, before).profile
    const oldName = oldHit?.name ?? want
    const renamedTo = byFrom.get(oldName)
    if (!renamedTo || renamedTo === p.jump) return p
    return { ...p, jump: renamedTo }
  })
}
