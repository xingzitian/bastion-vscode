/**
 * 只读解析 OpenSSH 客户端配置（`~/.ssh/config`），供「从 .ssh/config 导入档案」用。
 *
 * 不 import vscode —— 纯逻辑，可单测。
 *
 * 语义对齐 OpenSSH 的几个关键点：
 *   - 选项**按文件出现顺序、先到先得**（`Host *` 放末尾才是兜底；放开头反而"赢"）；
 *   - `Host` 可多个模式、可含 `*` `?` `!`；**只有纯字面量**才会生成档案，通配块只贡献默认值；
 *   - `Include` 按出现位置就地展开（`~`、相对路径按 `~/.ssh`、通配、防环）；
 *   - 没写 `IdentityFile` 时按 OpenSSH 的默认顺序：`~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa` → 系统 agent → 密码；
 *   - `ProxyCommand` 仍**不支持** → 标记跳过，不导成直连；
 *   - `ProxyJump`：默认（不传 `resolveProxyJump`）仍标记跳过（桌面 / CLI / 旧行为）；扩展导入传
 *     `resolveProxyJump: true` 时解析成档案的 `jump`（可多跳、可命中本 config 的 Host 或现有档案、
 *     支持 `none` 与 `[user@]host[:port]`）→ 见 `resolveProxyJumpTargets`；
 *   - `Match` 块不支持 → 跳过 + 提示；`IdentityFile` 多个只取第一个（我们模型只有一条路径）。
 *
 * 只读：不写 `~/.ssh/config`、不复制私钥、不改 known_hosts。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pickAgent } from './sshAgent'

export interface SshConfigImportOptions {
  /** 覆盖 home 目录（测试用） */
  home?: string
  /** 覆盖"当前系统用户名"（User 缺省时用） */
  osUser?: string
  /** 覆盖"有没有可用 agent"（测试用） */
  agentAvailable?: () => boolean
  /** 覆盖文件存在判断（测试用） */
  exists?: (p: string) => boolean
  /**
   * 是否解析 `ProxyJump`（0.4.25 扩展导入用）。默认 false = 保持旧行为：
   * ProxyJump / ProxyCommand 一律标 `skip`（reason `'proxy'`）。
   */
  resolveProxyJump?: boolean
  /**
   * 解析 ProxyJump 目标时可命中的现有档案（name → aliases → host[+user/port]）。
   * 只读：绝不修改现有档案；其 `jump` 链不满足多跳要求时目标跳过并说明。
   */
  existingProfiles?: SshConfigExistingProfile[]
}

/** 解析 ProxyJump 目标时对现有档案的最小视图（不修改现有档案） */
export interface SshConfigExistingProfile {
  name: string
  aliases?: string[]
  host?: string
  port?: number
  username?: string
  jump?: string
  /** 只有显式 'bastion' 会被拒绝当跳板（真实调用传 getProfiles() 的完整档案，已归一化） */
  mode?: 'direct' | 'bastion'
}

export interface SshConfigImportProfile {
  name: string
  host: string
  port: number
  username: string
  authMethod: 'password' | 'key'
  privateKeyPath?: string
  aliases?: string[]
  mode: 'direct'
  /** 经跳板机（0.4.25+，由 ProxyJump 解析得到）：指向另一个档案的 name；无跳板时省略 */
  jump?: string
}

export type SshConfigSkipReason = 'proxy' | 'wildcard' | 'duplicate'

export interface SshConfigImportHost {
  profile: SshConfigImportProfile
  /** 备注（预览/结果里给人看） */
  notes: string[]
  /** ProxyJump 原始值（没写就省略；`none` 也原样保留，方便 notes/排查） */
  proxyJump?: string
  /** 非空 = 不能导入的原因（ProxyJump / ProxyCommand 等） */
  skip?: { reason: SshConfigSkipReason; detail: string }
}

export interface SshConfigParseResult {
  ok: boolean
  error?: string
  filePath: string
  /** 可导入（或标记了跳过原因）的候选档案，按 config 里出现顺序 */
  hosts: SshConfigImportHost[]
  warnings: string[]
  includedFiles: string[]
}

// ───────────────────────── 解析（行 → 块） ─────────────────────────

interface RawOption {
  key: string
  args: string[]
}

interface RawBlock {
  kind: 'host' | 'match'
  /** Host 模式（含 `!`）；Match 块为空 */
  patterns: string[]
  options: RawOption[]
  file: string
}

interface ParseState {
  blocks: RawBlock[]
  current: RawBlock | null
  warnings: string[]
  includedFiles: string[]
  visited: Set<string>
  matchBlocks: number
  home: string
  osUser: string
}

/** 拆参数：支持双引号、`#` 注释（只在 token 开头时算注释）。 */
export function splitConfigArgs(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let has = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        cur += text[i + 1]
        i++
        continue
      }
      if (c === '"') {
        quoted = false
        continue
      }
      cur += c
      continue
    }
    if (c === '"') {
      quoted = true
      has = true
      continue
    }
    if (c === '#' && !has) break // 注释：从 token 开头的 # 到行尾
    if (/\s/.test(c)) {
      if (has) {
        out.push(cur)
        cur = ''
        has = false
      }
      continue
    }
    cur += c
    has = true
  }
  if (has) out.push(cur)
  return out
}

function isConcrete(pattern: string): boolean {
  return !!pattern && !/[*?]/.test(pattern) && !pattern.startsWith('!') && !pattern.startsWith('^')
}

/** 轻量 fnmatch：`*` = 任意串、`?` = 单字符；大小写不敏感（OpenSSH 对主机名做小写处理）。 */
function hostPatternMatches(pattern: string, alias: string): boolean {
  const p = pattern.toLowerCase()
  const h = alias.toLowerCase()
  let re = '^'
  for (const c of p) {
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  re += '$'
  return new RegExp(re).test(h)
}

/** 一个 Host 块是否匹配这个别名（含 `!` 否定） */
export function blockMatchesHost(patterns: string[], alias: string): boolean {
  let positive = false
  for (const raw of patterns) {
    const neg = raw.startsWith('!')
    const body = neg ? raw.slice(1) : raw
    const hit = hostPatternMatches(body, alias)
    if (neg) {
      if (hit) return false
    } else if (hit) {
      positive = true
    }
  }
  return positive
}

function expandTokens(
  value: string,
  vars: { alias: string; host: string; port: number; user: string; home: string; osUser: string }
): string {
  const sshDir = path.join(vars.home, '.ssh')
  return value
    .replace(/%%/g, '\u0000')
    .replace(/%d/g, sshDir)
    .replace(/%u/g, vars.osUser)
    .replace(/%h/g, vars.alias)
    .replace(/%p/g, String(vars.port))
    .replace(/%r/g, vars.user)
    .replace(/\u0000/g, '%')
}

function expandSshPath(
  value: string,
  vars: { alias: string; host: string; port: number; user: string; home: string; osUser: string }
): string {
  let s = expandTokens(value, vars)
  if (s === '~') s = vars.home
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(vars.home, s.slice(2))
  if (!path.isAbsolute(s)) s = path.resolve(path.join(vars.home, '.ssh'), s) // 相对路径按 ~/.ssh
  return s
}

function expandGlob(pattern: string, state: ParseState, baseDir: string): string[] {
  const vars = { alias: '', host: '', port: 22, user: state.osUser, home: state.home, osUser: state.osUser }
  let abs = expandTokens(pattern, vars)
  if (abs === '~') abs = state.home
  else if (abs.startsWith('~/') || abs.startsWith('~\\')) abs = path.join(state.home, abs.slice(2))
  // 相对路径按「当前 config 文件所在目录」解析（实测 OpenSSH：-F 时如此；~/.ssh/config 时 = ~/.ssh）
  if (!path.isAbsolute(abs)) abs = path.resolve(baseDir, abs)
  if (!/[*?]/.test(abs)) {
    try {
      return fs.existsSync(abs) ? [abs] : []
    } catch {
      return []
    }
  }
  const dir = path.dirname(abs)
  const base = path.basename(abs)
  let re = '^'
  for (const c of base) {
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  re += '$'
  const matcher = new RegExp(re)
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => matcher.test(n))
      .sort()
      .map((n) => path.join(dir, n))
  } catch {
    return []
  }
}

const MAX_INCLUDE_DEPTH = 8

function parseFileInto(filePath: string, depth: number, state: ParseState): void {
  const abs = path.resolve(filePath)
  if (state.visited.has(abs)) {
    state.warnings.push(`Include 出现循环引用，已跳过：${abs}`)
    return
  }
  state.visited.add(abs)
  if (depth > 0 && !state.includedFiles.includes(abs)) state.includedFiles.push(abs)

  let text: string
  try {
    text = fs.readFileSync(abs, 'utf8')
  } catch (e) {
    if (depth === 0) throw new Error(`读不了 ${abs}：${(e as Error).message}`)
    state.warnings.push(`Include 的文件读不了，已跳过：${abs}`)
    return
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const lines = text.split(/\r?\n/)

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    // `Keyword value` 或 `Keyword=value`（OpenSSH 也接受 `=` 分隔）
    const m = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/.exec(line)
    let key: string
    let rest: string
    if (m) {
      key = m[1].toLowerCase()
      rest = m[2]
    } else {
      const bare = /^([A-Za-z][A-Za-z0-9]*)$/.exec(line)
      if (!bare) {
        state.warnings.push(`${path.basename(abs)}：看不懂这一行，已跳过 —— ${line.slice(0, 80)}`)
        continue
      }
      key = bare[1].toLowerCase()
      rest = ''
    }

    if (key === 'host') {
      const patterns = splitConfigArgs(rest)
      state.current = { kind: 'host', patterns, options: [], file: abs }
      state.blocks.push(state.current)
      continue
    }
    if (key === 'match') {
      state.matchBlocks += 1
      state.current = { kind: 'match', patterns: [], options: [], file: abs }
      state.blocks.push(state.current)
      continue
    }
    if (key === 'include') {
      if (depth >= MAX_INCLUDE_DEPTH) {
        state.warnings.push(`Include 嵌套太深（>${MAX_INCLUDE_DEPTH}），已跳过：${rest}`)
        continue
      }
      const files: string[] = []
      const baseDir = path.dirname(abs)
      for (const pat of splitConfigArgs(rest)) for (const f of expandGlob(pat, state, baseDir)) files.push(f)
      if (files.length === 0) state.warnings.push(`Include 没匹配到文件：${rest}`)
      for (const f of files) parseFileInto(f, depth + 1, state)
      continue
    }

    // 普通选项：第一个 Host 之前出现的选项 = 对所有主机生效的默认值（隐式 Host *）
    if (!state.current) {
      state.current = { kind: 'host', patterns: ['*'], options: [], file: abs }
      state.blocks.push(state.current)
    }
    state.current.options.push({ key, args: splitConfigArgs(rest) })
  }
}

// ───────────────────────── 解析（块 → 档案） ─────────────────────────

function defaultKeys(homeSsh: string): string[] {
  return ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => path.join(homeSsh, n))
}

/**
 * 把一份解析结果（+ 现有档案）合并成最终档案列表。纯函数，好测。
 *
 * 规则：同名（忽略大小写）默认跳过；`overwrite` 为真时原位覆盖；
 * 别名与已有档案（名字或别名）冲突时丢掉该别名并给出提示，绝不制造歧义。
 */
export function mergeImportedProfiles<T extends { name: string; aliases?: string[] }>(
  existing: T[],
  drafts: Array<{ profile: T; skip?: { reason: string; detail: string } }>,
  overwrite: boolean
): {
  profiles: T[]
  added: string[]
  overwritten: string[]
  skipped: Array<{ name: string; reason: string }>
  warnings: string[]
} {
  const result = existing.slice()
  const added: string[] = []
  const overwritten: string[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  const warnings: string[] = []

  const ownerOf = new Map<string, string>() // lower name/alias → profile name
  for (const p of existing) {
    ownerOf.set(p.name.toLowerCase(), p.name)
    for (const a of p.aliases ?? []) ownerOf.set(a.toLowerCase(), p.name)
  }

  for (const d of drafts) {
    const draft = d.profile
    const lower = draft.name.toLowerCase()
    const idx = result.findIndex((p) => p.name.toLowerCase() === lower)
    if (d.skip) {
      skipped.push({ name: draft.name, reason: d.skip.detail })
      continue
    }
    if (idx >= 0 && !overwrite) {
      skipped.push({ name: draft.name, reason: '同名档案已存在' })
      continue
    }
    // 覆盖时，旧档案占着的位置/别名先释放
    if (idx >= 0) {
      const old = result[idx]
      if (ownerOf.get(old.name.toLowerCase()) === old.name) ownerOf.delete(old.name.toLowerCase())
      for (const a of old.aliases ?? []) if (ownerOf.get(a.toLowerCase()) === old.name) ownerOf.delete(a.toLowerCase())
    }
    const keptAliases: string[] = []
    for (const raw of draft.aliases ?? []) {
      const a = String(raw).trim()
      if (!a) continue
      const k = a.toLowerCase()
      if (k === lower) continue
      const owner = ownerOf.get(k)
      if (owner) {
        warnings.push(`档案「${draft.name}」的别名「${a}」已被「${owner}」占用，没带进来`)
        continue
      }
      if (keptAliases.some((x) => x.toLowerCase() === k)) continue
      keptAliases.push(a)
      ownerOf.set(k, draft.name)
    }
    ownerOf.set(lower, draft.name)
    const clean = { ...draft, aliases: keptAliases.length > 0 ? keptAliases : undefined } as T
    if (idx >= 0) {
      result[idx] = clean
      overwritten.push(draft.name)
    } else {
      result.push(clean)
      added.push(draft.name)
    }
  }
  return { profiles: result, added, overwritten, skipped, warnings }
}

// ───────────────────────── ProxyJump 解析（0.4.25） ─────────────────────────

/** 跳板链最大跳数（与连接侧 `MAX_JUMP_HOPS` 对齐；超过就跳过并说明） */
export const MAX_PROXY_JUMP_HOPS = 8

/** ProxyJump 里的一跳：`[user@]host[:port]` */
export interface ProxyJumpRef {
  /** 原始文本（如 `ops@jump:2222`） */
  raw: string
  user?: string
  host: string
  port?: number
}

/**
 * 拆 `ProxyJump` 原始值：`none`/空 → `[]`；逗号分隔的每一跳 → `{ user?, host, port?, raw }`。
 * 支持 `alias`、`user@alias`、`alias:port`、`user@host:port`、`[::1]:22`。
 */
export function parseProxyJumpRefs(raw: string | undefined): ProxyJumpRef[] {
  const text = (raw ?? '').trim()
  if (!text || text.toLowerCase() === 'none') return []
  const out: ProxyJumpRef[] = []
  for (const part of text.split(',')) {
    const rawHop = part.trim()
    if (!rawHop) continue
    let rest = rawHop
    let user: string | undefined
    const at = rest.indexOf('@')
    if (at > 0) {
      user = rest.slice(0, at).trim() || undefined
      rest = rest.slice(at + 1).trim()
    }
    if (!rest) continue
    let host = rest
    let port: number | undefined
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']')
      if (close > 0) {
        host = rest.slice(1, close)
        const tail = rest.slice(close + 1)
        if (/^:\d+$/.test(tail)) port = Number(tail.slice(1))
      }
    } else {
      const colon = rest.lastIndexOf(':')
      if (colon > 0 && /^\d+$/.test(rest.slice(colon + 1))) {
        port = Number(rest.slice(colon + 1))
        host = rest.slice(0, colon)
      }
    }
    host = host.trim()
    if (!host) continue
    out.push({ raw: rawHop, host, ...(user !== undefined ? { user } : {}), ...(port !== undefined ? { port } : {}) })
  }
  return out
}

/** 交给 `resolveProxyJumpTargets` 的候选（parse 内部的中间结构，导出方便单测） */
export interface ProxyJumpResolveHostInput {
  name: string
  aliases?: string[]
  host: string
  port: number
  username: string
  /** ProxyJump 原始值（未解析；可含 none / 逗号多跳 / user@host:port） */
  proxyJump?: string
  /** 该候选本身已有的跳过原因（如 ProxyCommand）；带 skip 的候选不解析跳板，也不能当跳板 */
  skip?: { reason: SshConfigSkipReason; detail: string }
}

export interface ProxyJumpResolveOptions {
  existingProfiles?: SshConfigExistingProfile[]
  /** 最大跳数（默认 MAX_PROXY_JUMP_HOPS = 8） */
  maxHops?: number
}

export interface ProxyJumpResolveHostResult {
  /** 解析出的紧邻跳板档案 name；无跳板 = 省略 */
  jump?: string
  /** 完整跳板链（根 → … → 紧邻本候选的跳板）；无跳板 = [] */
  chain: string[]
  /** ProxyJump 原始值（原样；没写就省略） */
  proxyJump?: string
  /** 要追加到候选 notes 的说明（如 `经跳板机 A → B`） */
  notes: string[]
  /** 未解析成功时：reason 固定 'proxy'，detail 说明具体原因 */
  skip?: { reason: SshConfigSkipReason; detail: string }
}

interface ProxyJumpConfigNode {
  input: ProxyJumpResolveHostInput
  name: string
  key: string
  refs: ProxyJumpRef[]
  /** 作为别人的 hop 且自身没有 ProxyJump 时，由父链指定的 jump（指向更靠近客户端的一跳） */
  impliedJump?: string
  impliedBy?: string
  /** 自身 ProxyJump 解析成功的结果（hops = 根 → … → 紧邻自己的跳板） */
  own?: { hops: string[]; jump: string }
}

type ProxyJumpIdentity =
  | { kind: 'config'; node: ProxyJumpConfigNode }
  | { kind: 'existing'; profile: SshConfigExistingProfile }

interface ChainOk {
  ok: true
  hops: string[]
  inclusive: string[]
}
type ChainRes = ChainOk | { ok: false; error: string }

interface FinalOk {
  ok: true
  hops: string[]
  inclusive: string[]
  jump?: string
}
type FinalRes = FinalOk | { ok: false; error: string }

function uniqueExistingProfiles(list: SshConfigExistingProfile[]): SshConfigExistingProfile[] {
  const seen = new Set<string>()
  const out: SshConfigExistingProfile[] = []
  for (const e of list) {
    const k = e.name.trim().toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(e)
  }
  return out
}

/** 判断 needle 是否按顺序出现在 haystack 里（子序列；名字忽略大小写） */
function isNameSubsequence(needle: string[], haystack: string[]): boolean {
  if (needle.length === 0) return true
  let j = 0
  for (const s of haystack) {
    if (j < needle.length && s.toLowerCase() === needle[j].toLowerCase()) j++
  }
  return j === needle.length
}

/**
 * 把一组 Host 候选的 `ProxyJump` 解析成 `jump`（纯函数，不读文件、不碰现有档案）。
 *
 * 规则（0.4.25 契约 §4）：
 *   - `none`/空 → 无跳板，正常导入；
 *   - `A,B` = 客户端 → A → B → 目标 ⇒ 目标 jump = B，B jump = A（每 hop 指向更靠近客户端的一跳）；
 *     自身有 ProxyJump 的 hop 递归解析（其链必须覆盖父链要求的前置跳，否则目标跳过）；
 *   - 每个目标 `[user@]host[:port]`：① 本 config 的 Host 候选（名字/别名 → HostName；给了 user/port 要一致）
 *     → ② 现有档案（name → aliases → host[+user/port]）→ ③ 找不到 → 目标跳过；
 *   - 现有档案绝不修改：多跳里现有 hop 的现有 jump 链不覆盖前置跳 → 目标跳过并说明；
 *   - 成环 / 超过 maxHops / 跳板是 bastion 档案 / 跳板候选自身被跳过（ProxyCommand）→ 目标跳过；
 *   - 不合成 config 里不存在的新 host。
 */
export function resolveProxyJumpTargets(
  hosts: ProxyJumpResolveHostInput[],
  opts: ProxyJumpResolveOptions = {}
): Map<string, ProxyJumpResolveHostResult> {
  const maxHops = opts.maxHops && opts.maxHops > 0 ? opts.maxHops : MAX_PROXY_JUMP_HOPS
  const existing = opts.existingProfiles ?? []

  const nodes: ProxyJumpConfigNode[] = hosts.map((input) => ({
    input,
    name: input.name,
    key: 'c:' + input.name.trim().toLowerCase(),
    refs: parseProxyJumpRefs(input.proxyJump)
  }))
  const nodeByName = new Map<string, ProxyJumpConfigNode>()
  const nodeByAlias = new Map<string, ProxyJumpConfigNode>()
  const configByHost = new Map<string, ProxyJumpConfigNode[]>()
  const exByName = new Map<string, SshConfigExistingProfile>()
  const exByAlias = new Map<string, SshConfigExistingProfile[]>()
  const exByHost = new Map<string, SshConfigExistingProfile[]>()
  const keyName = new Map<string, string>()

  for (const n of nodes) {
    keyName.set(n.key, n.name)
    nodeByName.set(n.name.trim().toLowerCase(), n)
    nodeByAlias.set(n.name.trim().toLowerCase(), n)
    for (const a of n.input.aliases ?? []) {
      const k = String(a).trim().toLowerCase()
      if (k) nodeByAlias.set(k, n)
    }
    const hk = n.input.host.trim().toLowerCase()
    if (hk) configByHost.set(hk, [...(configByHost.get(hk) ?? []), n])
  }
  for (const e of existing) {
    const ek = 'e:' + e.name.trim().toLowerCase()
    keyName.set(ek, e.name)
    exByName.set(e.name.trim().toLowerCase(), e)
    for (const a of e.aliases ?? []) {
      const k = String(a).trim().toLowerCase()
      if (k) exByAlias.set(k, [...(exByAlias.get(k) ?? []), e])
    }
    if (e.host) {
      const k = e.host.trim().toLowerCase()
      if (k) exByHost.set(k, [...(exByHost.get(k) ?? []), e])
    }
  }

  const describe = (username: string | undefined, host: string | undefined, port: number | undefined): string =>
    `${username ?? '?'}@${host ?? '?'}:${port ?? 22}`

  /** 引用里给了 user/port 时，候选/现有档案的账号与端口必须一致（不能悄悄覆盖） */
  function refMatches(ref: ProxyJumpRef, username: string | undefined, port: number | undefined): boolean {
    if (ref.user !== undefined) {
      if (!username || username.trim().toLowerCase() !== ref.user.trim().toLowerCase()) return false
    }
    if (ref.port !== undefined) {
      if ((port ?? 22) !== ref.port) return false
    }
    return true
  }

  /** 解析 ProxyJump 里的一跳（config 候选 → 现有档案 → 找不到） */
  function resolveRef(ref: ProxyJumpRef): { id?: ProxyJumpIdentity; error?: string } {
    const key = ref.host.trim().toLowerCase()
    let mismatch = ''

    // ① 本 config 的 Host 候选：名字/别名精确命中优先，其次 HostName
    let pool: ProxyJumpConfigNode[] = []
    const byAlias = nodeByAlias.get(key)
    if (byAlias) pool = [byAlias]
    else {
      const byHost = configByHost.get(key)
      if (byHost) pool = byHost
    }
    if (pool.length > 0) {
      const hit = pool.filter((n) => refMatches(ref, n.input.username, n.input.port))
      if (hit.length === 1) {
        if (hit[0].input.skip) {
          return { error: `ProxyJump 目标不可导入：${hit[0].name}（${hit[0].input.skip.detail}）` }
        }
        return { id: { kind: 'config', node: hit[0] } }
      }
      if (hit.length > 1) {
        return {
          error: `ProxyJump 目标「${ref.raw}」匹配到多个 Host 候选（${hit.map((n) => n.name).join('、')}），无法确定用哪个`
        }
      }
      const p = pool[0].input
      mismatch = `配置里的 Host「${pool[0].name}」是 ${describe(p.username, p.host, p.port)}，与引用不一致`
    }

    // ② 现有档案：name → aliases → host（给了 user/port 时一并匹配）
    const exName = exByName.get(key)
    if (exName && refMatches(ref, exName.username, exName.port)) return { id: { kind: 'existing', profile: exName } }
    if (exName && !mismatch) {
      mismatch = `现有档案「${exName.name}」是 ${describe(exName.username, exName.host, exName.port)}，与引用不一致`
    }
    const aliasHits = uniqueExistingProfiles(exByAlias.get(key) ?? [])
    if (aliasHits.length > 0) {
      const hit = aliasHits.filter((e) => refMatches(ref, e.username, e.port))
      if (hit.length === 1) return { id: { kind: 'existing', profile: hit[0] } }
      if (hit.length > 1) {
        return {
          error: `ProxyJump 目标「${ref.raw}」匹配到多个现有档案（${hit.map((e) => e.name).join('、')}），无法确定用哪个`
        }
      }
      if (!mismatch) {
        mismatch = `现有档案「${aliasHits[0].name}」是 ${describe(aliasHits[0].username, aliasHits[0].host, aliasHits[0].port)}，与引用不一致`
      }
    }
    const hostHits = uniqueExistingProfiles(exByHost.get(key) ?? [])
    if (hostHits.length > 0) {
      const hit = hostHits.filter((e) => refMatches(ref, e.username, e.port))
      if (hit.length === 1) return { id: { kind: 'existing', profile: hit[0] } }
      if (hit.length > 1) {
        return {
          error: `ProxyJump 目标「${ref.raw}」匹配到多个现有档案（${hit.map((e) => e.name).join('、')}），无法确定用哪个`
        }
      }
      if (!mismatch) {
        mismatch = `现有档案「${hostHits[0].name}」是 ${describe(hostHits[0].username, hostHits[0].host, hostHits[0].port)}，与引用不一致`
      }
    }
    return { error: `ProxyJump 目标找不到：${ref.raw}${mismatch ? `（${mismatch}）` : ''}` }
  }

  /** 沿已生成的 jump 指针（或现有档案的 jump）找最终档案；name 优先、再 aliases */
  function resolveFinal(jump: string): { id?: ProxyJumpIdentity; error?: string } {
    const key = jump.trim().toLowerCase()
    const cn = nodeByName.get(key)
    if (cn) return { id: { kind: 'config', node: cn } }
    const en = exByName.get(key)
    if (en) return { id: { kind: 'existing', profile: en } }
    const ca = nodeByAlias.get(key)
    if (ca) return { id: { kind: 'config', node: ca } }
    const aliasHits = uniqueExistingProfiles(exByAlias.get(key) ?? [])
    if (aliasHits.length === 1) return { id: { kind: 'existing', profile: aliasHits[0] } }
    if (aliasHits.length > 1) {
      return { error: `跳板机别名「${jump}」命中多个现有档案（${aliasHits.map((e) => e.name).join('、')}），有歧义` }
    }
    return { error: `ProxyJump 目标找不到：${jump}` }
  }

  // ── 链计算（inclusive：根 → … → 该 hop 本身；hops：根 → … → 紧邻该 hop 的跳板） ──
  const visiting = new Set<string>()
  const stack: string[] = []
  function cycleRes(key: string): { ok: false; error: string } {
    const idx = stack.indexOf(key)
    const names = [...stack.slice(idx >= 0 ? idx : 0).map((k) => keyName.get(k) ?? k), keyName.get(key) ?? key]
    return { ok: false, error: `ProxyJump 链成环：${names.join(' → ')}` }
  }

  /** 现有档案作为 hop 时的完整链（只读：绝不改现有档案；其 jump 链不完整/成环/不是直连 → 报错） */
  function existingInclusive(ex: SshConfigExistingProfile): ChainRes {
    if (ex.mode === 'bastion') {
      return { ok: false, error: `跳板机「${ex.name}」是堡垒机档案（mode=bastion）—— 只支持直连档案当跳板` }
    }
    const key = 'e:' + ex.name.trim().toLowerCase()
    if (visiting.has(key)) return cycleRes(key)
    visiting.add(key)
    stack.push(key)
    try {
      const jump = (ex.jump ?? '').trim()
      if (!jump) return { ok: true, hops: [], inclusive: [ex.name] }
      const r = resolveFinal(jump)
      if (!r.id) {
        if (r.error && r.error.startsWith('ProxyJump 目标找不到')) {
          return { ok: false, error: `现有档案「${ex.name}」的 jump 指向的档案「${jump}」不存在（无法自动改现有档案的 jump）` }
        }
        return { ok: false, error: r.error ?? `现有档案「${ex.name}」的 jump 指向的档案「${jump}」不存在` }
      }
      const prev = inclusiveOf(r.id)
      if (!prev.ok) return prev
      const hops = prev.inclusive
      if (hops.length > maxHops) {
        return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${hops.concat(ex.name).join(' → ')}` }
      }
      return { ok: true, hops, inclusive: hops.concat(ex.name) }
    } finally {
      visiting.delete(key)
      stack.pop()
    }
  }

  function inclusiveOf(id: ProxyJumpIdentity): ChainRes {
    if (id.kind === 'existing') return existingInclusive(id.profile)
    return configInclusive(id.node)
  }

  /** 候选作为 hop 时的完整链：自身有 ProxyJump 用自身链，没有则用父链隐含的 jump */
  function configInclusive(node: ProxyJumpConfigNode): ChainRes {
    if (node.input.skip) {
      return { ok: false, error: `ProxyJump 目标不可导入：${node.name}（${node.input.skip.detail}）` }
    }
    if (visiting.has(node.key)) return cycleRes(node.key)
    visiting.add(node.key)
    stack.push(node.key)
    try {
      if (node.refs.length > 0) {
        const own = configOwn(node)
        if (!own.ok) return own
        return { ok: true, hops: own.hops, inclusive: own.hops.concat(node.name) }
      }
      if (node.impliedJump) {
        const r = resolveFinal(node.impliedJump)
        if (!r.id) return { ok: false, error: r.error ?? `ProxyJump 目标找不到：${node.impliedJump}` }
        const prev = inclusiveOf(r.id)
        if (!prev.ok) return prev
        const hops = prev.inclusive
        if (hops.length > maxHops) {
          return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${hops.concat(node.name).join(' → ')}` }
        }
        return { ok: true, hops, inclusive: hops.concat(node.name) }
      }
      return { ok: true, hops: [], inclusive: [node.name] }
    } finally {
      visiting.delete(node.key)
      stack.pop()
    }
  }

  // ── 候选自身 ProxyJump 的解析（带事务：失败则回滚本次设下的 implied jump / 子结果） ──
  let txDepth = 0
  let txNodes: Array<{ node: ProxyJumpConfigNode; impliedJump?: string; impliedBy?: string; own?: { hops: string[]; jump: string } }> = []
  function txRollback(): void {
    for (const s of txNodes) {
      s.node.impliedJump = s.impliedJump
      s.node.impliedBy = s.impliedBy
      s.node.own = s.own
    }
    txNodes = []
  }

  function configOwn(node: ProxyJumpConfigNode): { ok: true; hops: string[]; jump: string } | { ok: false; error: string } {
    if (node.own) return { ok: true, hops: node.own.hops, jump: node.own.jump }
    if (node.input.skip) return { ok: false, error: `ProxyJump 目标不可导入：${node.name}（${node.input.skip.detail}）` }
    const root = txDepth === 0
    if (root) {
      txNodes = nodes.map((n) => ({ node: n, impliedJump: n.impliedJump, impliedBy: n.impliedBy, own: n.own }))
    }
    txDepth++
    let res: { ok: true; hops: string[]; jump: string } | { ok: false; error: string }
    try {
      res = processChain(node)
    } finally {
      txDepth--
    }
    if (res.ok) {
      node.own = { hops: res.hops, jump: res.jump }
      if (root) txNodes = []
      return res
    }
    if (root) txRollback()
    return res
  }

  /** 把自己 ProxyJump 的 refs 依次接成链；hop 没有自身 ProxyJump 时给它设 implied jump */
  function processChain(owner: ProxyJumpConfigNode): { ok: true; hops: string[]; jump: string } | { ok: false; error: string } {
    const rawFull = (owner.input.proxyJump ?? '').trim()
    const refs = owner.refs
    const names: string[] = []
    let prevInc: string[] | undefined
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i]
      const resolved = resolveRef(ref)
      if (!resolved.id) {
        const ctx = refs.length > 1 && rawFull !== ref.raw ? `（ProxyJump ${rawFull}）` : ''
        return { ok: false, error: `${resolved.error ?? `ProxyJump 目标找不到：${ref.raw}`}${ctx}` }
      }
      const id = resolved.id
      if (i === 0) {
        const inc = inclusiveOf(id)
        if (!inc.ok) return inc
        if (inc.inclusive.length > maxHops) {
          return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${inc.inclusive.join(' → ')}` }
        }
        prevInc = inc.inclusive
        names.push(idName(id))
        continue
      }
      const required = names.slice()
      if (id.kind === 'existing') {
        const inc = existingInclusive(id.profile)
        if (!inc.ok) return inc
        if (!isNameSubsequence(required, inc.hops)) {
          return {
            ok: false,
            error: `无法自动改现有档案的跳板链：现有档案「${id.profile.name}」的 jump 链（${inc.hops.length > 0 ? inc.hops.join(' → ') : '无'}）不覆盖 ${required.join(' → ')}（ProxyJump ${rawFull}）`
          }
        }
        prevInc = inc.inclusive
        names.push(idName(id))
        continue
      }
      const target = id.node
      if (target.input.skip) return { ok: false, error: `ProxyJump 目标不可导入：${target.name}（${target.input.skip.detail}）` }
      if (target.refs.length > 0) {
        const own = configOwn(target)
        if (!own.ok) return own
        if (!isNameSubsequence(required, own.hops)) {
          return {
            ok: false,
            error: `ProxyJump 链冲突：跳板机「${target.name}」自身的 ProxyJump 链（${own.hops.length > 0 ? own.hops.join(' → ') : '无'}）不覆盖 ${required.join(' → ')}（ProxyJump ${rawFull}）；无法自动调整`
          }
        }
        const inc = configInclusive(target)
        if (!inc.ok) return inc
        prevInc = inc.inclusive
        names.push(idName(id))
        continue
      }
      const want = required[required.length - 1]
      if (target.impliedJump && target.impliedJump.toLowerCase() !== want.toLowerCase()) {
        return {
          ok: false,
          error: `ProxyJump 链冲突：跳板机「${target.name}」需要同时指向「${target.impliedJump}」和「${want}」，无法同时满足（ProxyJump ${rawFull}）`
        }
      }
      if (!target.impliedJump) {
        target.impliedJump = want
        target.impliedBy = owner.name
      }
      if (!prevInc) return { ok: false, error: `ProxyJump 目标找不到：${ref.raw}` }
      prevInc = prevInc.concat(target.name)
      names.push(idName(id))
      if (prevInc.length > maxHops) {
        return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${prevInc.join(' → ')}` }
      }
    }
    const hops = prevInc ?? []
    if (hops.length > maxHops) {
      return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${hops.join(' → ')}` }
    }
    const jump = names[names.length - 1]
    if (!jump) return { ok: false, error: `ProxyJump 无法解析：${rawFull}` }
    return { ok: true, hops, jump }
  }

  function idName(id: ProxyJumpIdentity): string {
    return id.kind === 'config' ? id.node.name : id.profile.name
  }

  // 先把所有自带 ProxyJump 的候选解析一遍（建立隐含 jump），再做最终指针校验
  for (const n of nodes) {
    if (n.refs.length > 0) configOwn(n)
  }

  // ── 最终校验：沿最终 jump 指针逐跳走，检查缺失 / 成环 / 过深 / bastion；同时得出根→… 的完整链 ──
  const finalCache = new Map<string, FinalOk>()
  const finalVisiting = new Set<string>()
  const finalStack: string[] = []
  function finalCycleRes(key: string): { ok: false; error: string } {
    const idx = finalStack.indexOf(key)
    const names = [...finalStack.slice(idx >= 0 ? idx : 0).map((k) => keyName.get(k) ?? k), keyName.get(key) ?? key]
    return { ok: false, error: `ProxyJump 链成环：${names.join(' → ')}` }
  }

  function computeFinalConfig(node: ProxyJumpConfigNode): FinalRes {
    if (node.input.skip) return { ok: false, error: node.input.skip.detail }
    const cached = finalCache.get(node.key)
    if (cached) return cached
    if (finalVisiting.has(node.key)) return finalCycleRes(node.key)
    finalVisiting.add(node.key)
    finalStack.push(node.key)
    try {
      let jump: string | undefined
      if (node.refs.length > 0) {
        const own = configOwn(node)
        if (!own.ok) return own
        jump = own.jump
      } else if (node.impliedJump) {
        jump = node.impliedJump
      } else {
        const direct: FinalOk = { ok: true, hops: [], inclusive: [node.name] }
        finalCache.set(node.key, direct)
        return direct
      }
      const r = resolveFinal(jump)
      if (!r.id) return { ok: false, error: r.error ?? `ProxyJump 目标找不到：${jump}` }
      let inc: string[]
      if (r.id.kind === 'existing') {
        const t = computeFinalExisting(r.id.profile)
        if (!t.ok) return t
        inc = t.inclusive
      } else {
        const t = computeFinalConfig(r.id.node)
        if (!t.ok) return t
        inc = t.inclusive
      }
      const hops = inc
      if (hops.length > maxHops) {
        return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${hops.concat(node.name).join(' → ')}` }
      }
      const res: FinalOk = { ok: true, hops, inclusive: hops.concat(node.name), jump }
      finalCache.set(node.key, res)
      return res
    } finally {
      finalVisiting.delete(node.key)
      finalStack.pop()
    }
  }

  function computeFinalExisting(ex: SshConfigExistingProfile): FinalRes {
    if (ex.mode === 'bastion') {
      return { ok: false, error: `跳板机「${ex.name}」是堡垒机档案（mode=bastion）—— 只支持直连档案当跳板` }
    }
    const key = 'e:' + ex.name.trim().toLowerCase()
    const cached = finalCache.get(key)
    if (cached) return cached
    if (finalVisiting.has(key)) return finalCycleRes(key)
    finalVisiting.add(key)
    finalStack.push(key)
    try {
      const jump = (ex.jump ?? '').trim()
      if (!jump) {
        const direct: FinalOk = { ok: true, hops: [], inclusive: [ex.name] }
        finalCache.set(key, direct)
        return direct
      }
      const r = resolveFinal(jump)
      if (!r.id) {
        if (r.error && r.error.startsWith('ProxyJump 目标找不到')) {
          return { ok: false, error: `现有档案「${ex.name}」的 jump 指向的档案「${jump}」不存在（无法自动改现有档案的 jump）` }
        }
        return { ok: false, error: r.error ?? `现有档案「${ex.name}」的 jump 指向的档案「${jump}」不存在` }
      }
      let inc: string[]
      if (r.id.kind === 'existing') {
        const t = computeFinalExisting(r.id.profile)
        if (!t.ok) return t
        inc = t.inclusive
      } else {
        const t = computeFinalConfig(r.id.node)
        if (!t.ok) return t
        inc = t.inclusive
      }
      const hops = inc
      if (hops.length > maxHops) {
        return { ok: false, error: `ProxyJump 链过长（超过 ${maxHops} 跳）：${hops.concat(ex.name).join(' → ')}` }
      }
      const res: FinalOk = { ok: true, hops, inclusive: hops.concat(ex.name) }
      finalCache.set(key, res)
      return res
    } finally {
      finalVisiting.delete(key)
      finalStack.pop()
    }
  }

  // ── 产出 ──
  const out = new Map<string, ProxyJumpResolveHostResult>()
  for (const node of nodes) {
    const raw = (node.input.proxyJump ?? '').trim()
    const base: ProxyJumpResolveHostResult = { chain: [], notes: [], ...(raw ? { proxyJump: raw } : {}) }
    if (node.input.skip) {
      out.set(node.name, { ...base, skip: node.input.skip })
      continue
    }
    const fin = computeFinalConfig(node)
    if (!fin.ok) {
      out.set(node.name, { ...base, skip: { reason: 'proxy', detail: fin.error } })
      continue
    }
    const result: ProxyJumpResolveHostResult = { ...base, chain: fin.hops.slice() }
    if (fin.hops.length > 0) {
      result.jump = fin.hops[fin.hops.length - 1]
      result.notes.push(`经跳板机 ${fin.hops.join(' → ')}`)
    }
    out.set(node.name, result)
  }
  return out
}

/**
 * 解析一个 ssh config 文件，产出"可导入的候选档案"。
 * 文件不存在 / 读不了 → `{ ok:false, error }`，不抛异常（调用方直接展示 error）。
 */
export function parseSshConfigFile(filePath: string, opts: SshConfigImportOptions = {}): SshConfigParseResult {
  const home = opts.home ?? os.homedir()
  const osUser = opts.osUser ?? os.userInfo().username
  const homeSsh = path.join(home, '.ssh')
  const exists = opts.exists ?? fs.existsSync
  const agentAvailable = opts.agentAvailable ?? (() => pickAgent() !== null)

  const base: SshConfigParseResult = {
    ok: false,
    filePath,
    hosts: [],
    warnings: [],
    includedFiles: []
  }

  const state: ParseState = {
    blocks: [],
    current: null,
    warnings: [],
    includedFiles: [],
    visited: new Set(),
    matchBlocks: 0,
    home,
    osUser
  }
  try {
    parseFileInto(filePath, 0, state)
  } catch (e) {
    return { ...base, error: (e as Error).message }
  }

  const warnings = state.warnings
  if (state.matchBlocks > 0) {
    warnings.push(`有 ${state.matchBlocks} 个 Match 块不支持，已跳过（里面的设置不会生效）`)
  }

  // 1) 收集具体别名分组：Host a b → 档案 a，别名 b（同一个 Host 行里的字面量）
  const seenAlias = new Map<string, string>() // lower → 首次所在的主名
  const groups: Array<{ name: string; aliases: string[] }> = []
  for (const b of state.blocks) {
    if (b.kind !== 'host') continue
    const fresh: string[] = []
    for (const pat of b.patterns) {
      if (!isConcrete(pat)) continue
      const k = pat.toLowerCase()
      if (seenAlias.has(k)) {
        warnings.push(`别名「${pat}」在多个 Host 块里出现，按第一次出现的导入（后续块只补它的默认值）`)
        continue
      }
      fresh.push(pat)
    }
    if (fresh.length === 0) continue
    const primary = fresh[0]
    for (const a of fresh) seenAlias.set(a.toLowerCase(), primary)
    groups.push({ name: primary, aliases: fresh.slice(1) })
  }

  // 2) 逐个解析最终生效值（顺序扫描、先到先得）
  interface ParseDraft {
    profile: SshConfigImportProfile
    notes: string[]
    proxyJumpRaw: string
    proxyJumpActive: boolean
    proxyCommandRaw: string
    proxyCommandActive: boolean
  }
  const drafts: ParseDraft[] = []
  for (const group of groups) {
    const alias = group.name
    const notes: string[] = []
    let hostname: string | undefined
    let userRaw: string | undefined
    let portRaw: string | undefined
    let proxyJump: string | undefined
    let proxyCommand: string | undefined
    const identityFiles: string[] = []
    let forwardCount = 0
    let strictHostKey: string | undefined
    let userKnownHosts: string | undefined

    for (const b of state.blocks) {
      if (b.kind !== 'host') continue
      if (!blockMatchesHost(b.patterns, alias)) continue
      for (const o of b.options) {
        const first = o.args.length > 0 ? o.args[0] : ''
        switch (o.key) {
          case 'hostname':
            if (hostname === undefined && first) hostname = first
            break
          case 'user':
            if (userRaw === undefined && first) userRaw = first
            break
          case 'port':
            if (portRaw === undefined && first) portRaw = first
            break
          case 'identityfile':
            for (const a of o.args) if (a) identityFiles.push(a)
            break
          case 'proxyjump':
            if (proxyJump === undefined) proxyJump = o.args.join(' ').trim()
            break
          case 'proxycommand':
            if (proxyCommand === undefined) proxyCommand = o.args.join(' ').trim()
            break
          case 'localforward':
          case 'remoteforward':
          case 'dynamicforward':
            forwardCount += 1
            break
          case 'stricthostkeychecking':
            if (strictHostKey === undefined && first) strictHostKey = first.toLowerCase()
            break
          case 'userknownhostsfile':
            if (userKnownHosts === undefined && first) userKnownHosts = first
            break
          default:
            break
        }
      }
    }

    // 端口先定（%p 展开要用）
    let port = 22
    if (portRaw !== undefined) {
      const n = Number(portRaw)
      if (Number.isInteger(n) && n > 0 && n < 65536) port = n
      else notes.push(`Port 值无效（${portRaw}），按 22 处理`)
    }
    const username = (userRaw ?? osUser).trim() || osUser
    const vars = { alias, host: hostname ?? alias, port, user: username, home, osUser }
    const host = (hostname ? expandTokens(hostname, vars) : alias).trim() || alias

    // 认证方式：IdentityFile → 默认密钥 → agent → 密码（对齐 OpenSSH 的兜底顺序）
    const expandedIds = identityFiles.map((p) => expandSshPath(p, vars))
    let privateKeyPath: string | undefined
    let authMethod: 'key' | 'password' = 'key'
    if (expandedIds.length > 0) {
      privateKeyPath = expandedIds.find((p) => exists(p)) ?? expandedIds[0]
      if (!exists(privateKeyPath)) notes.push(`私钥文件不存在：${privateKeyPath}`)
      if (expandedIds.length > 1) notes.push(`有 ${expandedIds.length} 个 IdentityFile，只取第一个：${privateKeyPath}`)
      authMethod = 'key'
    } else {
      const def = defaultKeys(homeSsh).find((p) => exists(p))
      if (def) {
        privateKeyPath = def
        authMethod = 'key'
        notes.push(`没写 IdentityFile，用默认密钥：${def}`)
      } else if (agentAvailable()) {
        authMethod = 'key'
        notes.push('没写 IdentityFile，用系统 SSH agent')
      } else {
        authMethod = 'password'
        notes.push('没写 IdentityFile，也没有默认密钥/agent → 按密码认证导入（连接时输密码）')
      }
    }

    if (forwardCount > 0) notes.push(`配置里有 ${forwardCount} 条端口转发（LocalForward 等），未导入；要用的请手动加转发规则`)
    if (strictHostKey && strictHostKey !== 'ask' && strictHostKey !== 'yes') {
      notes.push(`StrictHostKeyChecking=${strictHostKey} 不跟随；本工具用自己的 known_hosts 策略（默认 ~/.ssh/known_hosts）`)
    }
    if (userKnownHosts) {
      const uk = expandSshPath(userKnownHosts, vars)
      if (path.resolve(uk) !== path.resolve(path.join(homeSsh, 'known_hosts'))) {
        notes.push(`UserKnownHostsFile=${userKnownHosts} 不跟随；本工具固定用 ~/.ssh/known_hosts`)
      }
    }

    const profile: SshConfigImportProfile = {
      name: group.name,
      host,
      port,
      username,
      authMethod,
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(group.aliases.length > 0 ? { aliases: group.aliases } : {}),
      mode: 'direct'
    }

    // 代理类：默认一律跳过；扩展导入（resolveProxyJump）时 ProxyJump 走下面的解析器，ProxyCommand 仍跳过
    const pj = (proxyJump ?? '').trim()
    const pc = (proxyCommand ?? '').trim()
    drafts.push({
      profile,
      notes,
      proxyJumpRaw: pj,
      proxyJumpActive: !!pj && pj.toLowerCase() !== 'none',
      proxyCommandRaw: pc,
      proxyCommandActive: !!pc && pc.toLowerCase() !== 'none'
    })
  }

  const hosts: SshConfigImportHost[] = []
  const trunc = (s: string): string => (s.length > 60 ? s.slice(0, 60) + '…' : s)

  if (!opts.resolveProxyJump) {
    // 默认行为（桌面 / CLI / 旧测试）：ProxyJump / ProxyCommand 一律标 skip，保持原样
    for (const d of drafts) {
      let skip: SshConfigImportHost['skip']
      if (d.proxyJumpActive || d.proxyCommandActive) {
        const detail = d.proxyJumpActive
          ? `ProxyJump ${trunc(d.proxyJumpRaw)}`
          : `ProxyCommand ${trunc(d.proxyCommandRaw)}`
        skip = { reason: 'proxy', detail: `${detail}（暂不支持，导入会变成直连；已跳过）` }
      }
      hosts.push({
        profile: d.profile,
        notes: d.notes,
        ...(d.proxyJumpRaw ? { proxyJump: d.proxyJumpRaw } : {}),
        ...(skip ? { skip } : {})
      })
    }
  } else {
    // 扩展导入：ProxyJump 解析成 jump；ProxyCommand 仍跳过（不受影响）
    const inputs: ProxyJumpResolveHostInput[] = drafts.map((d) => {
      const baseSkip: SshConfigImportHost['skip'] = d.proxyCommandActive
        ? { reason: 'proxy', detail: `ProxyCommand ${trunc(d.proxyCommandRaw)}（暂不支持，导入会变成直连；已跳过）` }
        : undefined
      return {
        name: d.profile.name,
        ...(d.profile.aliases ? { aliases: d.profile.aliases } : {}),
        host: d.profile.host,
        port: d.profile.port,
        username: d.profile.username,
        ...(d.proxyJumpRaw ? { proxyJump: d.proxyJumpRaw } : {}),
        ...(baseSkip ? { skip: baseSkip } : {})
      }
    })
    const resolved = resolveProxyJumpTargets(inputs, { existingProfiles: opts.existingProfiles ?? [] })
    for (const d of drafts) {
      const r = resolved.get(d.profile.name) ?? { chain: [], notes: [] }
      const notes = [...d.notes, ...r.notes]
      const skip = r.skip
      const profile: SshConfigImportProfile = r.jump ? { ...d.profile, jump: r.jump } : d.profile
      hosts.push({
        profile,
        notes,
        ...(d.proxyJumpRaw ? { proxyJump: d.proxyJumpRaw } : {}),
        ...(skip ? { skip } : {})
      })
    }
  }

  return { ok: true, filePath, hosts, warnings, includedFiles: state.includedFiles }
}

/** 导入结果的一句话摘要（给日志/提示复用） */
export function summarizeImport(m: {
  added: string[]
  overwritten: string[]
  skipped: Array<{ name: string; reason: string }>
}): string {
  const parts: string[] = []
  parts.push(`新增 ${m.added.length} 个`)
  if (m.overwritten.length > 0) parts.push(`覆盖 ${m.overwritten.length} 个`)
  if (m.skipped.length > 0) parts.push(`跳过 ${m.skipped.length} 个`)
  return parts.join('，')
}
