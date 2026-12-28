/**
 * 命令：从 `~/.ssh/config` 导入连接档案（只读、单向）。
 *
 * 流程：找 config → 解析（core/sshConfig，0.4.25 起解析 ProxyJump → 档案 jump）→ 预览多选（同名默认不勾）→
 * 跳板依赖规划（同 config 的跳板候选自动连带加入；现有档案当跳板不改它）→ 冲突选覆盖/跳过 →
 * 写盘前安全网（jump 链必须都解析到直连档案）→ 合并写 profiles.jsonc → 刷新档案树 + 汇总提示。
 * 未解析的 ProxyJump / ProxyCommand 的主机默认跳过并列出具体原因。
 *
 * 只读：绝不写回 ~/.ssh/config；不复制私钥；不把密码落盘；不修改现有跳板档案。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { log } from './log'
import { getProfiles, saveProfiles, type ConnectionProfile } from './profiles'
import { ctx, profilesProvider } from './state'
import {
  MAX_PROXY_JUMP_HOPS,
  mergeImportedProfiles,
  parseSshConfigFile,
  summarizeImport,
  type SshConfigImportHost
} from './core/sshConfig'

/** 默认路径：`~/.ssh/config`（设置 `bastion.sshConfigPath` 可改） */
export function defaultSshConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'config')
}

function expandHome(p: string): string {
  const s = p.trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

function authSummary(h: SshConfigImportHost): string {
  if (h.profile.privateKeyPath) return `私钥 ${h.profile.privateKeyPath}`
  if (h.profile.authMethod === 'key') return '系统 SSH agent'
  return '密码（连接时输入）'
}

// ───────────────────────── 跳板依赖规划（纯函数，可单测） ─────────────────────────

export interface JumpImportPlanInput {
  /** parse 出来的可导入候选（不含 skip） */
  importable: SshConfigImportHost[]
  /** 现有档案（完整、已归一化：mode 缺省会被归一成 bastion） */
  existing: ConnectionProfile[]
  /** 用户勾选的候选 name */
  pickedNames: string[]
  /** 冲突时是否覆盖同名 */
  overwrite: boolean
  maxHops?: number
}

export interface JumpImportPlan {
  /** 交给 mergeImportedProfiles 作为普通草稿的候选名（勾选顺序 + 连带加入顺序）；同名冲突的勾选项仍在此（由 merge 按同名跳过/覆盖） */
  draftNames: string[]
  /** 因跳板依赖无法导入的目标：name → 原因（带 skip 交给 merge，会进 merged.skipped） */
  skipped: Array<{ name: string; reason: string }>
  /** 自动连带加入的跳板候选（按加入顺序） */
  autoIncluded: string[]
  /** 本次涉及（勾选 + 连带）的全部候选 name */
  involvedNames: string[]
  /** involved 中与现有档案同名者（含连带加入的跳板候选）→ 用于覆盖/跳过弹窗 */
  conflicts: string[]
  /** 提示（如连带导入的跳板候选会覆盖现有同名档案） */
  warnings: string[]
  /** 最终会带跳板导入的候选：jump + 完整链（根 → … → 紧邻跳板） */
  jumps: Array<{ name: string; jump: string; chain: string[] }>
}

/**
 * 规划一次导入里「勾选的目标 + 它们依赖的跳板候选」：
 *   - 目标带 jump 且跳板是「同 config 的另一个候选」且没勾 → 自动连带加入（递归）；
 *   - 跳板候选与现有档案同名：覆盖=false（跳过同名）→ 依赖它的目标不能导入（跳过并说明）；
 *     覆盖=true → 该跳板候选随本次一并覆盖；
 *   - 跳板是现有档案 → 无依赖问题（现有档案不动，其 jump 链由 parse 阶段校验）；
 *   - 链断 / 环 / 过深 / 跳板是 bastion → 目标跳过并说明。
 * 不修改入参；不写盘。
 */
export function planJumpImport(input: JumpImportPlanInput): JumpImportPlan {
  const maxHops = input.maxHops && input.maxHops > 0 ? input.maxHops : MAX_PROXY_JUMP_HOPS
  const existing = input.existing
  const importable = input.importable
  const existingNames = new Set(existing.map((p) => p.name.trim().toLowerCase()))

  const candByName = new Map<string, SshConfigImportHost>()
  const candByAlias = new Map<string, SshConfigImportHost>()
  for (const h of importable) {
    candByName.set(h.profile.name.trim().toLowerCase(), h)
    for (const a of h.profile.aliases ?? []) {
      const k = String(a).trim().toLowerCase()
      if (k && !candByAlias.has(k)) candByAlias.set(k, h)
    }
  }
  const exByName = new Map<string, ConnectionProfile>()
  const exByAlias = new Map<string, ConnectionProfile[]>()
  for (const p of existing) {
    exByName.set(p.name.trim().toLowerCase(), p)
    for (const a of p.aliases ?? []) {
      const k = String(a).trim().toLowerCase()
      if (k) exByAlias.set(k, [...(exByAlias.get(k) ?? []), p])
    }
  }

  type PlanTarget = { kind: 'config'; host: SshConfigImportHost } | { kind: 'existing'; profile: ConnectionProfile }

  /** 按最终档案集合的规则解析 jump：候选 name → 现有 name → 候选 alias → 现有 alias */
  function resolveJump(jump: string): PlanTarget | undefined {
    const key = jump.trim().toLowerCase()
    const cName = candByName.get(key)
    if (cName) return { kind: 'config', host: cName }
    const eName = exByName.get(key)
    if (eName) return { kind: 'existing', profile: eName }
    const cAlias = candByAlias.get(key)
    if (cAlias) return { kind: 'config', host: cAlias }
    const hits = exByAlias.get(key) ?? []
    const uniq: ConnectionProfile[] = []
    const seen = new Set<string>()
    for (const p of hits) {
      const k = p.name.trim().toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      uniq.push(p)
    }
    if (uniq.length === 1) return { kind: 'existing', profile: uniq[0] }
    return undefined
  }

  type WalkResult = { ok: true } | { ok: false; reason: string }

  /** 从 path 最后一项的 jump 开始沿链走；把链上需要的 config 候选加入 selected/autoOrder */
  function walk(
    jump: string | undefined,
    path: string[],
    overwrite: boolean,
    ignoreConflicts: boolean,
    selected: Set<string>,
    autoOrder: string[]
  ): WalkResult {
    const j = (jump ?? '').trim()
    if (!j) return { ok: true }
    if (path.length > maxHops) return { ok: false, reason: `跳板链超过 ${maxHops} 跳：${path.join(' → ')}` }
    const target = resolveJump(j)
    if (!target) {
      return { ok: false, reason: `跳板机档案「${j}」不存在（档案「${path[path.length - 1]}」的 jump 指向它）` }
    }
    if (target.kind === 'config') {
      const name = target.host.profile.name
      const key = name.trim().toLowerCase()
      if (!ignoreConflicts && existingNames.has(key) && !overwrite) {
        return {
          ok: false,
          reason: `跳板机候选「${name}」与现有档案同名，未覆盖，无法连带导入（不会自动改现有档案的跳板链）`
        }
      }
      if (path.some((p) => p.trim().toLowerCase() === key)) {
        return { ok: false, reason: `跳板链成环：${[...path, name].join(' → ')}` }
      }
      if (!selected.has(key)) {
        selected.add(key)
        autoOrder.push(name)
      }
      return walk(target.host.profile.jump, [...path, name], overwrite, ignoreConflicts, selected, autoOrder)
    }
    const e = target.profile
    if (e.mode !== 'direct') {
      return { ok: false, reason: `跳板机「${e.name}」是堡垒机档案（mode=${e.mode ?? 'bastion'}）—— 只支持直连档案当跳板` }
    }
    if (path.some((p) => p.trim().toLowerCase() === e.name.trim().toLowerCase())) {
      return { ok: false, reason: `跳板链成环：${[...path, e.name].join(' → ')}` }
    }
    return walk(e.jump, [...path, e.name], overwrite, ignoreConflicts, selected, autoOrder)
  }

  const picked = input.pickedNames
    .map((n) => candByName.get(String(n).trim().toLowerCase()))
    .filter((h): h is SshConfigImportHost => !!h)
  const pickedLower = new Set(picked.map((h) => h.profile.name.trim().toLowerCase()))

  // 1) 不考虑同名冲突时，「勾选 + 连带」会涉及哪些候选（给覆盖/跳过弹窗列名单用）
  const involvedSet = new Set<string>(pickedLower)
  const involvedAuto: string[] = []
  for (const h of picked) {
    walk(h.profile.jump, [h.profile.name], true, true, involvedSet, involvedAuto)
  }
  const involvedNames: string[] = picked.map((h) => h.profile.name)
  for (const n of involvedAuto) {
    const key = n.trim().toLowerCase()
    if (!involvedNames.some((x) => x.trim().toLowerCase() === key)) involvedNames.push(n)
  }
  const conflicts = involvedNames.filter((n) => existingNames.has(n.trim().toLowerCase()))

  // 2) 按实际 overwrite 做可行性闭包：跳板候选同名且不覆盖 → 依赖它的目标跳过（迭代到稳定）
  const blocked = new Map<string, string>()
  let autoIncluded: string[] = []
  for (let round = 0; round <= picked.length + 2; round++) {
    const selected = new Set<string>(pickedLower)
    const auto: string[] = []
    let changed = false
    for (const h of picked) {
      const name = h.profile.name
      const key = name.trim().toLowerCase()
      if (blocked.has(name)) continue
      // 勾选了同名且选「跳过同名」：merge 会按同名跳过它本身；它的链不导入，也不连带拉跳板
      if (existingNames.has(key) && !input.overwrite) continue
      const r = walk(h.profile.jump, [name], input.overwrite, false, selected, auto)
      if (!r.ok) {
        blocked.set(name, r.reason)
        changed = true
      }
    }
    autoIncluded = auto
    if (!changed) break
  }

  const draftNames: string[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  for (const h of picked) {
    const name = h.profile.name
    if (blocked.has(name)) {
      skipped.push({ name, reason: blocked.get(name)! })
      continue
    }
    draftNames.push(name)
  }
  for (const n of autoIncluded) draftNames.push(n)

  // 3) 最终会真正带跳板导入的候选（排除会被 merge 按同名跳过的勾选项）
  const expectedKeys = new Set<string>()
  for (const n of draftNames) {
    const key = n.trim().toLowerCase()
    if (existingNames.has(key) && !input.overwrite) continue
    expectedKeys.add(key)
  }
  const warnings: string[] = []
  for (const n of autoIncluded) {
    if (existingNames.has(n.trim().toLowerCase()) && input.overwrite) {
      warnings.push(`跳板候选「${n}」与现有档案同名，已按「覆盖同名」一并覆盖`)
    }
  }

  function chainInPlan(start: SshConfigImportHost): string[] {
    const rev: string[] = []
    const seen = new Set<string>([start.profile.name.trim().toLowerCase()])
    let jump = (start.profile.jump ?? '').trim()
    let guard = 0
    while (jump && guard++ <= maxHops) {
      const t = resolveJump(jump)
      if (!t) break
      const nm = t.kind === 'config' ? t.host.profile.name : t.profile.name
      const k = nm.trim().toLowerCase()
      if (t.kind === 'config' && !expectedKeys.has(k)) break
      if (seen.has(k)) break
      seen.add(k)
      rev.push(nm)
      jump = t.kind === 'config' ? (t.host.profile.jump ?? '').trim() : (t.profile.jump ?? '').trim()
    }
    return rev.reverse()
  }

  const jumps: Array<{ name: string; jump: string; chain: string[] }> = []
  const candidatesForJumps: SshConfigImportHost[] = [...picked]
  for (const n of autoIncluded) {
    const h = candByName.get(n.trim().toLowerCase())
    if (h) candidatesForJumps.push(h)
  }
  for (const h of candidatesForJumps) {
    const key = h.profile.name.trim().toLowerCase()
    if (!expectedKeys.has(key)) continue
    const jump = (h.profile.jump ?? '').trim()
    if (!jump) continue
    const chain = chainInPlan(h)
    if (chain.length === 0) continue
    jumps.push({ name: h.profile.name, jump, chain })
  }

  return { draftNames, skipped, autoIncluded, involvedNames, conflicts, warnings, jumps }
}

// ───────────────────────── 写盘前安全网（纯函数，可单测） ─────────────────────────

export interface ImportedJumpValidationResult {
  profiles: ConnectionProfile[]
  /** 从本次导入里剔除的档案（被覆盖的现有档案会恢复原样） */
  removed: Array<{ name: string; reason: string }>
  warnings: string[]
}

/** 在给定档案集合里校验一个档案的 jump 链（不修改入参） */
function checkJumpChainInProfiles(
  profiles: ConnectionProfile[],
  profile: ConnectionProfile,
  maxHops: number
): { ok: boolean; chain: string[]; error?: string } {
  const chain: string[] = []
  const path: string[] = [profile.name]
  const seen = new Set<string>([profile.name.trim().toLowerCase()])
  let jump = (profile.jump ?? '').trim()
  while (jump) {
    if (chain.length >= maxHops) {
      return { ok: false, chain, error: `跳板链超过 ${maxHops} 跳：${[...path, jump].join(' → ')}` }
    }
    const key = jump.trim().toLowerCase()
    let target = profiles.find((p) => p.name.trim().toLowerCase() === key)
    if (!target) {
      const hits: ConnectionProfile[] = []
      const seenNames = new Set<string>()
      for (const p of profiles) {
        if (!(p.aliases ?? []).some((a) => String(a).trim().toLowerCase() === key)) continue
        const k = p.name.trim().toLowerCase()
        if (seenNames.has(k)) continue
        seenNames.add(k)
        hits.push(p)
      }
      if (hits.length === 0) return { ok: false, chain, error: `跳板机档案「${jump}」不存在` }
      if (hits.length > 1) {
        return { ok: false, chain, error: `跳板机别名「${jump}」命中多个档案（${hits.map((p) => p.name).join('、')}），有歧义` }
      }
      target = hits[0]
    }
    if (target.mode !== 'direct') {
      return {
        ok: false,
        chain,
        error: `跳板机「${target.name}」不是直连档案（mode=${target.mode ?? 'bastion'}）—— 只支持直连档案当跳板`
      }
    }
    const tk = target.name.trim().toLowerCase()
    if (seen.has(tk)) return { ok: false, chain, error: `跳板链成环：${[...path, target.name].join(' → ')}` }
    seen.add(tk)
    path.push(target.name)
    chain.push(target.name)
    jump = (target.jump ?? '').trim()
  }
  return { ok: true, chain }
}

/**
 * 写盘前安全网：对本次导入的档案（added + overwritten）逐条校验 jump 链——
 * 每个 jump 都必须按 name → alias 解析到 mode='direct' 的档案，且不成环 / 不超过 maxHops。
 * 校验不过的从本次导入里剔除并 warning；若它覆盖了现有同名档案，则恢复成原现有档案（不丢旧档案）。
 * 其它现有档案原样保留。不修改入参（返回新数组）。
 */
export function validateImportedJumpChains(
  profiles: ConnectionProfile[],
  importedNames: string[],
  existing: ConnectionProfile[] = [],
  maxHops: number = MAX_PROXY_JUMP_HOPS
): ImportedJumpValidationResult {
  const current = profiles.slice()
  const pending = new Set(importedNames.map((n) => n.trim().toLowerCase()))
  const existingByName = new Map<string, ConnectionProfile>()
  for (const p of existing) existingByName.set(p.name.trim().toLowerCase(), p)
  const removed: Array<{ name: string; reason: string }> = []
  const warnings: string[] = []
  let changed = true
  while (changed) {
    changed = false
    for (const name of importedNames) {
      const key = name.trim().toLowerCase()
      if (!pending.has(key)) continue
      const idx = current.findIndex((p) => p.name.trim().toLowerCase() === key)
      if (idx < 0) {
        pending.delete(key)
        continue
      }
      const check = checkJumpChainInProfiles(current, current[idx], maxHops)
      if (check.ok) continue
      const badName = current[idx].name
      pending.delete(key)
      removed.push({ name: badName, reason: check.error ?? '跳板链无效' })
      const old = existingByName.get(key)
      if (old) {
        current[idx] = old
        warnings.push(`未导入「${badName}」：跳板链校验未通过（${check.error ?? '跳板链无效'}）；已保留原同名档案`)
      } else {
        current.splice(idx, 1)
        warnings.push(`未导入「${badName}」：跳板链校验未通过（${check.error ?? '跳板链无效'}）`)
      }
      changed = true
    }
  }
  return { profiles: current, removed, warnings }
}

// ───────────────────────── 命令 ─────────────────────────

interface PickItem extends vscode.QuickPickItem {
  host: SshConfigImportHost
  conflict: boolean
}

export async function importSshConfig(): Promise<void> {
  try {
    // 1) 找文件：设置里的路径 → 默认 ~/.ssh/config；没有就提供"选择文件"
    const configured = (vscode.workspace.getConfiguration('bastion').get<string>('sshConfigPath', '') ?? '').trim()
    let filePath = expandHome(configured || defaultSshConfigPath())
    if (!fs.existsSync(filePath)) {
      const pick = await vscode.window.showWarningMessage(
        `没找到 SSH 配置文件：${filePath}`,
        '选择文件…',
        '取消'
      )
      if (pick !== '选择文件…') return
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectMany: false,
        openLabel: '选择 ssh config',
        title: '选择 OpenSSH 配置文件'
      })
      if (!uris || uris.length === 0) return
      filePath = uris[0].fsPath
    }

    // 2) 解析（扩展导入：ProxyJump 解析成 jump；现有档案只读，用来命中跳板目标 / 校验链）
    const existing = getProfiles(ctx)
    const parsed = parseSshConfigFile(filePath, { resolveProxyJump: true, existingProfiles: existing })
    if (!parsed.ok) {
      log(`SSH config 导入失败（${filePath}）：${parsed.error ?? '未知错误'}`)
      void vscode.window.showWarningMessage(`解析 SSH 配置失败：${parsed.error ?? '未知错误'}`)
      return
    }
    log(
      `SSH config 解析：${filePath}` +
        `（Host 候选 ${parsed.hosts.length} 个；Include ${parsed.includedFiles.length} 个；提示 ${parsed.warnings.length} 条）`
    )
    for (const w of parsed.warnings) log(`  SSH config 提示：${w}`)

    if (parsed.hosts.length === 0) {
      void vscode.window.showInformationMessage(
        `在 ${filePath} 里没找到可导入的 Host 档案${parsed.warnings.length > 0 ? `（有 ${parsed.warnings.length} 条提示，见输出日志）` : ''}。`
      )
      return
    }

    // 3) 预览多选（可导入的；ProxyJump 未解析 / ProxyCommand 的单独列出来，不放进可勾选列表）
    const existingNames = new Set(existing.map((p) => p.name.trim().toLowerCase()))
    const importable = parsed.hosts.filter((h) => !h.skip)
    const proxySkipped = parsed.hosts.filter((h) => h.skip)

    if (importable.length === 0) {
      const list = proxySkipped.map((h) => `${h.profile.name}（${h.skip?.detail ?? '未知原因'}）`).join('；')
      log(`SSH config 没有可导入的档案；跳过：${list}`)
      void vscode.window.showWarningMessage(
        `没有可导入的档案：${proxySkipped.length} 个 Host 的 ProxyJump 未解析或用了 ProxyCommand，已跳过：${list}`
      )
      return
    }

    const items: PickItem[] = importable.map((h) => {
      const conflict = existingNames.has(h.profile.name.trim().toLowerCase())
      const detailParts = [authSummary(h)]
      if (h.profile.aliases && h.profile.aliases.length > 0) detailParts.push(`别名 ${h.profile.aliases.join('、')}`)
      detailParts.push(...h.notes)
      return {
        label: h.profile.name,
        description:
          `${h.profile.username}@${h.profile.host}:${h.profile.port}` + (conflict ? ' · 同名档案已存在' : ''),
        detail: detailParts.join(' · '),
        picked: !conflict,
        host: h,
        conflict
      }
    })

    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: `从 ${filePath} 导入连接档案`,
      placeHolder: '勾选要导入的档案（同名档案默认不勾；带跳板的目标会自动连带导入同 config 的跳板机；取消按 Esc）'
    })
    if (!picked || picked.length === 0) return
    const pickedNames = picked.map((i) => i.host.profile.name)

    // 4) 冲突：覆盖还是跳过（勾选的同名 + 自动连带加入的同名跳板候选；其它档案一个不动）
    let overwrite = false
    const trial = planJumpImport({ importable, existing, pickedNames, overwrite: true })
    if (trial.conflicts.length > 0) {
      const pickedConflicts = trial.conflicts.filter((n) => pickedNames.some((p) => p.trim().toLowerCase() === n.trim().toLowerCase()))
      const autoConflicts = trial.conflicts.filter((n) => !pickedNames.some((p) => p.trim().toLowerCase() === n.trim().toLowerCase()))
      const parts: string[] = []
      if (pickedConflicts.length > 0) {
        parts.push(`选中的档案里有 ${pickedConflicts.length} 个同名档案已存在：${pickedConflicts.join('、')}`)
      }
      if (autoConflicts.length > 0) {
        parts.push(`自动连带导入的跳板机里有 ${autoConflicts.length} 个与现有档案同名：${autoConflicts.join('、')}`)
      }
      const ans = await vscode.window.showWarningMessage(`${parts.join('；')}。要覆盖它们吗？`, { modal: true }, '覆盖同名', '跳过同名')
      if (!ans) return
      overwrite = ans === '覆盖同名'
    }

    // 5) 跳板依赖规划 + 合并
    const plan = planJumpImport({ importable, existing, pickedNames, overwrite })
    const hostByName = new Map(importable.map((h) => [h.profile.name.trim().toLowerCase(), h]))
    const draftItems: Array<{ profile: ConnectionProfile; skip?: { reason: string; detail: string } }> = []
    for (const name of plan.draftNames) {
      const h = hostByName.get(name.trim().toLowerCase())
      if (h) draftItems.push({ profile: h.profile })
    }
    for (const s of plan.skipped) {
      const h = hostByName.get(s.name.trim().toLowerCase())
      if (h) draftItems.push({ profile: h.profile, skip: { reason: 'jump', detail: s.reason } })
    }
    const merged = mergeImportedProfiles<ConnectionProfile>(existing, draftItems, overwrite)

    // 6) 写盘前安全网：最终 profiles 里每个 jump 都要能解析到 direct 档案；否则从本次导入剔除 + warning
    const expectedImported = [...merged.added, ...merged.overwritten]
    const safety = validateImportedJumpChains(merged.profiles, expectedImported, existing)
    const removedKeys = new Set(safety.removed.map((r) => r.name.trim().toLowerCase()))
    const addedFinal = merged.added.filter((n) => !removedKeys.has(n.trim().toLowerCase()))
    const overwrittenFinal = merged.overwritten.filter((n) => !removedKeys.has(n.trim().toLowerCase()))
    const skippedFinal = [
      ...merged.skipped,
      ...safety.removed.map((r) => ({ name: r.name, reason: `跳板链校验失败：${r.reason}` }))
    ]
    const allWarnings = [...plan.warnings, ...merged.warnings, ...safety.warnings]
    const finalProfiles = safety.profiles
    const changed = addedFinal.length + overwrittenFinal.length
    if (changed > 0) {
      saveProfiles(ctx, finalProfiles)
      profilesProvider.refresh()
    }

    // 7) 汇总：跳板明细 / 连带导入说明
    const importedKeys = new Set([...addedFinal, ...overwrittenFinal].map((n) => n.trim().toLowerCase()))
    const autoImported = plan.autoIncluded.filter((n) => importedKeys.has(n.trim().toLowerCase()))
    const jumpTexts: string[] = []
    for (const n of [...addedFinal, ...overwrittenFinal]) {
      const p = finalProfiles.find((x) => x.name.trim().toLowerCase() === n.trim().toLowerCase())
      if (!p || !p.jump) continue
      const j = plan.jumps.find((x) => x.name.trim().toLowerCase() === n.trim().toLowerCase())
      jumpTexts.push(`${p.name}（经跳板机 ${j && j.chain.length > 0 ? j.chain.join(' → ') : p.jump}）`)
    }
    const extraParts: string[] = []
    if (autoImported.length > 0) extraParts.push(`已连带导入跳板机 ${autoImported.join('、')}`)
    if (jumpTexts.length > 0) extraParts.push(`${jumpTexts.length} 个经跳板机：${jumpTexts.join('；')}`)
    const summaryText = `${summarizeImport({ added: addedFinal, overwritten: overwrittenFinal, skipped: skippedFinal })}${
      extraParts.length > 0 ? `；${extraParts.join('；')}` : ''
    }`

    // 8) 明细日志
    log(`SSH config 导入结果（${filePath}）：${summaryText}`)
    for (const n of addedFinal) {
      const p = finalProfiles.find((x) => x.name.trim().toLowerCase() === n.trim().toLowerCase())
      log(`  + 新增：${n}${p?.jump ? `（经跳板机 ${p.jump}）` : ''}`)
    }
    for (const n of overwrittenFinal) {
      const p = finalProfiles.find((x) => x.name.trim().toLowerCase() === n.trim().toLowerCase())
      log(`  ~ 覆盖：${n}${p?.jump ? `（经跳板机 ${p.jump}）` : ''}`)
    }
    for (const a of autoImported) log(`  ↳ 已连带导入跳板机 ${a}`)
    for (const s of skippedFinal) log(`  - 跳过：${s.name}（${s.reason}）`)
    for (const w of allWarnings) log(`  ! ${w}`)

    // 9) 汇总提示：有跳过/警告就一条 warning（列出被跳过的主机与原因），否则 info
    const warns: string[] = []
    if (proxySkipped.length > 0) {
      warns.push(
        `ProxyJump 未解析或 ProxyCommand，已跳过 ${proxySkipped.length} 个：${proxySkipped
          .map((h) => `${h.profile.name}（${h.skip?.detail ?? '未知原因'}）`)
          .join('；')}`
      )
    }
    if (skippedFinal.length > 0) {
      warns.push(`跳过：${skippedFinal.map((s) => `${s.name}（${s.reason}）`).join('；')}`)
    }
    for (const w of [...parsed.warnings, ...allWarnings]) warns.push(w)

    if (warns.length === 0) {
      const names = [...addedFinal, ...overwrittenFinal]
      void vscode.window.showInformationMessage(
        `已从 SSH config 导入：${summaryText}${names.length > 0 ? `（${names.join('、')}）` : ''}。`
      )
    } else {
      const brief = warns.slice(0, 4).join('；') + (warns.length > 4 ? `；…其余 ${warns.length - 4} 条见输出日志` : '')
      void vscode.window.showWarningMessage(`已从 SSH config 导入：${summaryText}。${brief}`)
    }
  } catch (e) {
    const msg = (e as Error).message
    log(`SSH config 导入出错：${msg}`)
    void vscode.window.showWarningMessage(`从 SSH config 导入出错：${msg}`)
  }
}
