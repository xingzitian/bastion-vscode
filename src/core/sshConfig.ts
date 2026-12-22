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
 *   - `ProxyJump` / `ProxyCommand` 我们**暂不支持**（我们只有本地 socks5/http 代理）→ 标记跳过，不导成直连；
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
}

export type SshConfigSkipReason = 'proxy' | 'wildcard' | 'duplicate'

export interface SshConfigImportHost {
  profile: SshConfigImportProfile
  /** 备注（预览/结果里给人看） */
  notes: string[]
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
  const hosts: SshConfigImportHost[] = []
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

    // 代理类：我们暂不支持 → 标记跳过（不导成直连，免得绕过必需跳板或连不上）
    const pj = (proxyJump ?? '').trim()
    const pc = (proxyCommand ?? '').trim()
    const pjActive = !!pj && pj.toLowerCase() !== 'none'
    const pcActive = !!pc && pc.toLowerCase() !== 'none'
    let skip: SshConfigImportHost['skip']
    if (pjActive || pcActive) {
      const detail = pjActive
        ? `ProxyJump ${pj.length > 60 ? pj.slice(0, 60) + '…' : pj}`
        : `ProxyCommand ${pc.length > 60 ? pc.slice(0, 60) + '…' : pc}`
      skip = { reason: 'proxy', detail: `${detail}（暂不支持，导入会变成直连；已跳过）` }
    }

    hosts.push({ profile, notes, ...(skip ? { skip } : {}) })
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
