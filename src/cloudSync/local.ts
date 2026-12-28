/**
 * 云同步：本机同步文件 / 设置 / 备份 / 快照导入导出。
 *
 * 同步白名单（原样字节，只包含本机存在的文件）：
 *   profiles.jsonc / habits.jsonc / dangerRules.jsonc / menuHints.jsonc /
 *   quickCommands.jsonc / forwardRules.jsonc / deploy-tasks/*.json(c)
 *   以及虚拟文件 settings.json（只含用户显式设置过、且不在排除表里的 bastion.*）
 *
 * 不同步：密码/私钥/令牌/凭据、transferHistory、deploy-reports、mcp、日志、下载、备份、报告。
 *
 * `settings.json` 的特殊性：
 *   - 不是共享目录里的真实文件，而是从 VS Code Global 设置生成；
 *   - `put` → `config.update(..., Global)`；`del` → 不删除本机任何设置；`backup` 仍写成文件。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as vscode from 'vscode'
import { configDir } from '../core/config'
import {
  SYNC_ROOT_FILES,
  SYNC_SETTINGS_FILE,
  SYNC_DEPLOY_DIR,
  filterSyncableSettings,
  parseSettingsSnapshot,
  exportSnapshot,
  readSnapshot,
  type CloudLocal
} from '../core/cloudSync'
import { localBackupDir, uniqueStamp } from './config'
import { log } from '../log'

// ───────────────────────── 路径/白名单工具 ─────────────────────────

/** 是否是可同步的相对路径：6 个根文件、settings.json、或 deploy-tasks/<名字>.json(c)（不递归） */
export function isSyncRelPath(rel: string): boolean {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) return false
  if (rel === SYNC_SETTINGS_FILE) return true
  if ((SYNC_ROOT_FILES as readonly string[]).includes(rel)) return true
  const m = /^deploy-tasks\/([^/]+)$/.exec(rel)
  if (!m) return false
  const name = m[1]
  if (name === '.' || name === '..') return false
  return /\.(json|jsonc)$/i.test(name)
}

/** 本机同步文件（非 settings）在共享目录里的绝对路径；非法 rel 抛错 */
export function localSyncFilePath(rel: string): string {
  if (!isSyncRelPath(rel) || rel === SYNC_SETTINGS_FILE) throw new Error(`不是可同步的本机文件：${rel}`)
  return path.join(configDir(), ...rel.split('/'))
}

function ensureParent(fp: string): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true })
}

/** 二进制安全的原子写：同目录临时文件 + rename（失败时退避重试，最后 unlink+rename 兜底） */
export function writeBufferAtomic(fp: string, data: Buffer): void {
  ensureParent(fp)
  const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, data)
  let lastErr: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, fp)
      return
    } catch (e) {
      lastErr = e
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
      } catch {
        /* ignore */
      }
    }
  }
  try {
    // 目标被占用/不允许覆盖时：先删再 rename（备份已由调用方在此之前完成）
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
    fs.renameSync(tmp, fp)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw lastErr ?? e
  }
}

// ───────────────────────── VS Code 设置 <-> settings.json ─────────────────────────

interface RawPackageJson {
  contributes?: {
    configuration?: { properties?: Record<string, unknown> } | Array<{ properties?: Record<string, unknown> }>
  }
}

/** 取 package.json 的 contributes.configuration 里的全部 `bastion.*` 配置键 */
export function getBastionSettingKeys(ctx: vscode.ExtensionContext): string[] {
  let pkg: RawPackageJson | undefined
  const fromCtx = (ctx as unknown as { extension?: { packageJSON?: RawPackageJson } }).extension?.packageJSON
  if (fromCtx && fromCtx.contributes) pkg = fromCtx
  else {
    try {
      const fp = path.join(ctx.extensionPath, 'package.json')
      pkg = JSON.parse(fs.readFileSync(fp, 'utf8')) as RawPackageJson
    } catch (e) {
      log(`读取 package.json 配置键失败：${(e as Error).message}`)
      return []
    }
  }
  const conf = pkg?.contributes?.configuration
  const props = Array.isArray(conf) ? conf.reduce<Record<string, unknown>>((a, c) => Object.assign(a, c?.properties ?? {}), {}) : conf?.properties ?? {}
  return Object.keys(props)
    .filter((k) => k.startsWith('bastion.'))
    .sort()
}

/** 读 VS Code Global 里用户显式设置过的 `bastion.*` 值（`inspect(key).globalValue !== undefined`） */
export function readGlobalBastionSettings(ctx: vscode.ExtensionContext): Record<string, unknown> {
  const all: Record<string, unknown> = {}
  let cfg: vscode.WorkspaceConfiguration
  try {
    cfg = vscode.workspace.getConfiguration('bastion')
  } catch (e) {
    log(`读取 VS Code 设置失败：${(e as Error).message}`)
    return all
  }
  const inspectFn = (cfg as unknown as { inspect?: (key: string) => { globalValue?: unknown } | undefined }).inspect
  if (typeof inspectFn !== 'function') {
    // 老宿主/极简桩没有 inspect：不导出任何设置（宁可漏，也不要把默认值当用户设置同步出去）
    return all
  }
  for (const key of getBastionSettingKeys(ctx)) {
    const short = key.slice('bastion.'.length)
    try {
      const insp = inspectFn.call(cfg, short)
      if (insp && insp.globalValue !== undefined) all[key] = insp.globalValue
    } catch (e) {
      log(`inspect 设置 ${key} 失败：${(e as Error).message}`)
    }
  }
  return all
}

/** 读用户显式设置过且可同步的 bastion.*（已过排除表） */
export function collectUserBastionSettings(ctx: vscode.ExtensionContext): Record<string, unknown> {
  const filtered = filterSyncableSettings(readGlobalBastionSettings(ctx))
  // 按 key 排序输出：同一组设置在 A/B 两台机器上生成的 settings.json 字节一致（否则 key 插入顺序不同会被当成"改过"）
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(filtered).sort()) sorted[key] = filtered[key]
  return sorted
}

export interface ApplySettingsResult {
  applied: number
  /** 被跳过的键（非 bastion.* 或在排除表里） */
  skipped: string[]
  errors: Array<{ key: string; message: string }>
}

/**
 * 把 `settings.json` 快照应用到 VS Code Global 设置。
 * 只写 `bastion.*` 且不在排除表的 key；不删除未列出的设置；失败的 key 记入 errors。
 * 快照不是合法 JSON / 不是对象 → 抛错。
 */
export async function applySettingsSnapshot(
  ctx: vscode.ExtensionContext,
  snapshot: Buffer | string
): Promise<ApplySettingsResult> {
  const parsed = parseSettingsSnapshot(snapshot)
  if (!parsed.ok) throw new Error(`settings.json 解析失败：${parsed.error}`)
  const raw = parsed.settings ?? {}
  const filtered = filterSyncableSettings(raw)
  const skipped = Object.keys(raw).filter((k) => !Object.prototype.hasOwnProperty.call(filtered, k))
  const errors: Array<{ key: string; message: string }> = []
  let applied = 0
  let cfg: vscode.WorkspaceConfiguration
  try {
    cfg = vscode.workspace.getConfiguration('bastion')
  } catch (e) {
    return { applied: 0, skipped, errors: Object.keys(filtered).map((key) => ({ key, message: (e as Error).message })) }
  }
  const target = (vscode as unknown as { ConfigurationTarget?: { Global?: number } }).ConfigurationTarget?.Global ?? 1
  for (const [key, value] of Object.entries(filtered)) {
    if (!key.startsWith('bastion.')) {
      skipped.push(key)
      continue
    }
    const short = key.slice('bastion.'.length)
    try {
      await cfg.update(short, value, target as vscode.ConfigurationTarget)
      applied += 1
    } catch (e) {
      errors.push({ key, message: (e as Error).message })
    }
  }
  return { applied, skipped, errors }
}

// ───────────────────────── 本机同步文件收集 ─────────────────────────

/**
 * 收集本机要同步的文件：白名单里存在的根文件 + deploy-tasks/*.json(c) + settings.json（虚拟）。
 * 返回 `relPath -> 原样 Buffer`；没有的文件不在映射里（没有任何可同步设置时也不产生 settings.json）。
 */
export async function collectLocalSyncFiles(ctx: vscode.ExtensionContext): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {}
  const base = configDir()
  for (const name of SYNC_ROOT_FILES) {
    const fp = path.join(base, name)
    try {
      const st = fs.statSync(fp)
      if (st.isFile()) out[name] = fs.readFileSync(fp)
    } catch {
      /* 不存在 → 不同步 */
    }
  }
  // deploy-tasks/*.json(c)（只文件名，不递归子目录；目录可能不存在）
  try {
    const dir = path.join(base, SYNC_DEPLOY_DIR)
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isFile()) continue
      if (!/\.(json|jsonc)$/i.test(e.name)) continue
      const rel = `${SYNC_DEPLOY_DIR}/${e.name}`
      if (!isSyncRelPath(rel)) continue
      try {
        out[rel] = fs.readFileSync(path.join(dir, e.name))
      } catch (err) {
        log(`读取部署任务 ${e.name} 失败：${(err as Error).message}`)
      }
    }
  } catch {
    /* deploy-tasks 目录不存在 → 没有任务文件 */
  }
  // settings.json（虚拟）：只有用户显式设置过可同步的 bastion.* 才产生
  try {
    const settings = collectUserBastionSettings(ctx)
    if (Object.keys(settings).length > 0) {
      out[SYNC_SETTINGS_FILE] = Buffer.from(JSON.stringify(settings, null, 2) + '\n', 'utf8')
    }
  } catch (e) {
    log(`收集 VS Code 设置失败：${(e as Error).message}`)
  }
  return out
}

/** 本机是否已有某个同步文件（settings.json 看是否有可同步设置） */
export function localSyncFileExists(ctx: vscode.ExtensionContext, rel: string): boolean {
  if (rel === SYNC_SETTINGS_FILE) return Object.keys(collectUserBastionSettings(ctx)).length > 0
  try {
    return fs.statSync(localSyncFilePath(rel)).isFile()
  } catch {
    return false
  }
}

// ───────────────────────── CloudLocal 实现 ─────────────────────────

export interface BastionCloudLocal extends CloudLocal {
  /** 本次 put(settings.json) 成功应用的设置项数 */
  settingsApplied: number
  /** 本次 put(settings.json) 失败的 key */
  settingsErrors: Array<{ key: string; message: string }>
}

/** 构造本机 CloudLocal（普通文件写/删共享目录；settings.json 写 VS Code 设置；备份写 backups/cloud-sync） */
export function createLocalCloud(ctx: vscode.ExtensionContext): BastionCloudLocal {
  const local: BastionCloudLocal = {
    settingsApplied: 0,
    settingsErrors: [],
    async list(): Promise<Record<string, Buffer>> {
      return await collectLocalSyncFiles(ctx)
    },
    async put(relPath: string, data: Buffer): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝写入非白名单的同步文件：${relPath}`)
      if (relPath === SYNC_SETTINGS_FILE) {
        const r = await applySettingsSnapshot(ctx, data)
        local.settingsApplied += r.applied
        for (const e of r.errors) local.settingsErrors.push(e)
        if (r.errors.length > 0) {
          log(`应用设置时有 ${r.errors.length} 项失败：${r.errors.map((e) => `${e.key}（${e.message}）`).join('、')}`)
          // 一项都没应用成功 → 让引擎把它记为错误（state 不推进）；部分成功则只记录，继续同步
          if (r.applied === 0) throw new Error(`应用设置失败：${r.errors.map((e) => `${e.key}（${e.message}）`).join('；')}`)
        }
        return
      }
      writeBufferAtomic(localSyncFilePath(relPath), data)
    },
    async del(relPath: string): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝删除非白名单的同步文件：${relPath}`)
      // settings.json：不删除本机任何 VS Code 设置（只是不同步了）；其它文件删本地副本
      if (relPath === SYNC_SETTINGS_FILE) return
      const fp = localSyncFilePath(relPath)
      try {
        fs.unlinkSync(fp)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
        throw e
      }
    },
    async backup(relPath: string, data: Buffer, stamp: string): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝备份非白名单的同步文件：${relPath}`)
      if (!/^[A-Za-z0-9._-]+$/.test(stamp) || stamp === '.' || stamp === '..') throw new Error(`非法备份戳：${stamp}`)
      writeBufferAtomic(path.join(localBackupDir(stamp), ...relPath.split('/')), data)
    }
  }
  return local
}

// ───────────────────────── 快照导出 / 导入 ─────────────────────────

/** 导出快照时写入的 README.txt 文案 */
export function buildSnapshotReadme(): string {
  return [
    'BastionShell 配置快照（由 VS Code 扩展「云同步」导出）',
    '============================================================',
    '',
    '这个 bastion-sync/ 文件夹里是 BastionShell 创建的配置文件与用户设置的原样副本：',
    '  profiles.jsonc / habits.jsonc / dangerRules.jsonc / menuHints.jsonc',
    '  quickCommands.jsonc / forwardRules.jsonc / deploy-tasks/*.json(c)',
    '  settings.json —— 只含用户显式设置过、且不属于 4 个本机相关项（downloadDir / proxy /',
    '                  sshConfigPath / mcpPort）的 bastion.* 设置',
    '',
    '不含任何密码、私钥、令牌、凭据、日志、传输历史或部署报告；连接时仍需要输入/保存你的密码。',
    '',
    '如何恢复：',
    '  1. 在 VS Code 命令面板运行「BastionShell: 云同步（WebDAV / S3 / SFTP / 导出导入）…」',
    '  2. 选「从文件夹导入（快照）…」，再选择本文件夹（或本文件夹的上一级，会自动识别 bastion-sync/）',
    '  3. 选「覆盖本机」或「只补缺」',
    '  导入前会先把本机现有的同步文件备份到 ~/.bastionshell/backups/cloud-sync/<时间戳>/。',
    '',
    '也可以把这套文件原样交给 WebDAV / S3 / SFTP 同步（远端根目录下就是同样的布局）。',
    ''
  ].join('\n')
}

export interface ExportSnapshotOutcome {
  dir: string
  backedUpOld?: string
  files: string[]
}

/** 导出本机同步文件（白名单原样 + settings.json）到 `<destDir>/bastion-sync/`（旧目录自动改名为 .bak-<stamp>） */
export async function exportLocalSnapshot(ctx: vscode.ExtensionContext, destDir: string): Promise<ExportSnapshotOutcome> {
  const files = await collectLocalSyncFiles(ctx)
  const stamp = uniqueStamp()
  const r = await exportSnapshot(destDir, files, { stamp, readme: buildSnapshotReadme() })
  log(`已导出快照到 ${r.dir}（${Object.keys(files).length} 个文件${r.backedUpOld ? `；旧快照备份为 ${r.backedUpOld}` : ''}）`)
  return { dir: r.dir, backedUpOld: r.backedUpOld, files: Object.keys(files).sort() }
}

export interface ImportSummary {
  mode: 'overwrite' | 'missing'
  /** 覆盖模式实际使用的备份戳（只补缺模式不备份 → undefined） */
  stamp?: string
  /** 本机备份目录（覆盖模式且确实备份了文件时） */
  backupDir?: string
  /** 本机原来没有、本次新写入的同步文件 */
  added: string[]
  /** 本机原来已有、本次被快照覆盖的文件 */
  overwritten: string[]
  /** 覆盖模式删除的本机多出同步文件（不含 settings.json） */
  deleted: string[]
  /** 只补缺模式：本机已有、保持不动的文件 */
  skippedExisting: string[]
  /** 已应用的设置项数 */
  settingsApplied: number
  /** 只补缺模式下快照里有 settings.json 但按规则未导入 */
  settingsSkipped: boolean
  settingsErrors: Array<{ key: string; message: string }>
  /** 读取/备份失败而跳过的设置类错误 */
  errors: Array<{ relPath: string; message: string }>
}

/**
 * 把快照文件应用到本机。
 *  - overwrite：先把本机现有同步文件全部备份到 `backups/cloud-sync/<stamp>/`，再写入快照文件、
 *    删除本机多出的同步文件（备份失败的那一项不覆盖/不删除，记 errors）；最后应用 settings.json
 *    （只写 bastion.* 且非排除项；不删除未列出的设置）。
 *  - missing：只写本机没有的文件；已有的一律不动；不应用 settings、不删除任何东西、不备份。
 */
export async function applySnapshotImport(
  ctx: vscode.ExtensionContext,
  files: Record<string, Buffer>,
  mode: 'overwrite' | 'missing'
): Promise<ImportSummary> {
  const local = createLocalCloud(ctx)
  // 只接受白名单里的 rel（快照读取端已过滤，这里再兜一层）
  const snapshot: Record<string, Buffer> = {}
  for (const [rel, buf] of Object.entries(files)) {
    if (!isSyncRelPath(rel)) continue
    snapshot[rel] = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  }
  const summary: ImportSummary = {
    mode,
    added: [],
    overwritten: [],
    deleted: [],
    skippedExisting: [],
    settingsApplied: 0,
    settingsSkipped: false,
    settingsErrors: [],
    errors: []
  }
  const sortedRels = Object.keys(snapshot).sort()
  const existing = await collectLocalSyncFiles(ctx)

  if (mode === 'missing') {
    for (const rel of sortedRels) {
      if (rel === SYNC_SETTINGS_FILE) {
        // 只补缺不应用设置（契约 §2.3）：提示设置未导入
        summary.settingsSkipped = true
        continue
      }
      if (Object.prototype.hasOwnProperty.call(existing, rel)) {
        summary.skippedExisting.push(rel)
        continue
      }
      try {
        await local.put(rel, snapshot[rel])
        summary.added.push(rel)
      } catch (e) {
        summary.errors.push({ relPath: rel, message: (e as Error).message })
      }
    }
    log(`快照导入（只补缺）：新增 ${summary.added.length}，已存在未动 ${summary.skippedExisting.length}，设置未导入`)
    return summary
  }

  // ── overwrite ──
  const stamp = uniqueStamp()
  summary.stamp = stamp
  const backupFailed = new Set<string>()
  const backedUp: string[] = []
  for (const [rel, buf] of Object.entries(existing)) {
    try {
      await local.backup(rel, buf, stamp)
      backedUp.push(rel)
    } catch (e) {
      backupFailed.add(rel)
      summary.errors.push({ relPath: rel, message: `备份本机文件失败，未覆盖/未删除：${(e as Error).message}` })
    }
  }
  if (backedUp.length > 0) summary.backupDir = localBackupDir(stamp)

  // 写快照里的普通文件（settings.json 稍后统一应用）
  for (const rel of sortedRels) {
    if (rel === SYNC_SETTINGS_FILE) continue
    if (backupFailed.has(rel)) continue
    const existed = Object.prototype.hasOwnProperty.call(existing, rel)
    try {
      await local.put(rel, snapshot[rel])
      if (existed) summary.overwritten.push(rel)
      else summary.added.push(rel)
    } catch (e) {
      summary.errors.push({ relPath: rel, message: (e as Error).message })
    }
  }
  // 删掉本机多出的同步文件（deploy-tasks 以快照为准）；settings.json 不在此列（不删本机设置）
  for (const rel of Object.keys(existing).sort()) {
    if (rel === SYNC_SETTINGS_FILE) continue
    if (Object.prototype.hasOwnProperty.call(snapshot, rel)) continue
    if (backupFailed.has(rel)) continue
    try {
      await local.del(rel)
      summary.deleted.push(rel)
    } catch (e) {
      summary.errors.push({ relPath: rel, message: `删除本机多出的同步文件失败：${(e as Error).message}` })
    }
  }
  // 应用 settings.json（只有快照里带了才应用；不删除未列出的设置）
  if (Object.prototype.hasOwnProperty.call(snapshot, SYNC_SETTINGS_FILE)) {
    if (backupFailed.has(SYNC_SETTINGS_FILE)) {
      summary.errors.push({ relPath: SYNC_SETTINGS_FILE, message: '本机现有设置备份失败，未应用快照设置' })
    } else {
      try {
        const r = await applySettingsSnapshot(ctx, snapshot[SYNC_SETTINGS_FILE])
        summary.settingsApplied = r.applied
        summary.settingsErrors = r.errors
        for (const e of r.errors) summary.errors.push({ relPath: SYNC_SETTINGS_FILE, message: `${e.key}：${e.message}` })
      } catch (e) {
        summary.errors.push({ relPath: SYNC_SETTINGS_FILE, message: (e as Error).message })
      }
    }
  }
  log(
    `快照导入（覆盖本机）：新增 ${summary.added.length}，覆盖 ${summary.overwritten.length}，删除 ${summary.deleted.length}，` +
      `应用设置 ${summary.settingsApplied} 项${summary.errors.length ? `，错误 ${summary.errors.length}` : ''}；备份戳 ${stamp}`
  )
  return summary
}

/** 从用户选的文件夹读取快照并应用到本机（`readSnapshot` 自动识别 pickedDir 或 pickedDir/bastion-sync） */
export async function importLocalSnapshot(
  ctx: vscode.ExtensionContext,
  pickedDir: string,
  mode: 'overwrite' | 'missing'
): Promise<ImportSummary & { snapshotDir: string }> {
  const snap = await readSnapshot(pickedDir)
  const summary = await applySnapshotImport(ctx, snap.files, mode)
  return { ...summary, snapshotDir: snap.dir }
}

/** 供 UI 判断快照是否“有有效文件”（空快照提示无文件） */
export function snapshotFileCount(files: Record<string, Buffer>): number {
  return Object.keys(files).filter((r) => isSyncRelPath(r)).length
}

/** 给日志/测试用：确保共享目录存在（不创建同步文件） */
export function ensureSharedDir(): void {
  fs.mkdirSync(configDir(), { recursive: true })
}
