/**
 * 云同步（CLI / 桌面后端共享服务层；纯 Node，无 vscode）。
 *
 * 与 VS Code 扩展 0.4.26 共用同一套核心引擎（`src/core/cloudSync`）与同一份共享目录（`~/.bastionshell`）：
 *   - 同步白名单：6 个根文件（profiles/habits/dangerRules/menuHints/quickCommands/forwardRules.jsonc）
 *     + `deploy-tasks/*.json(c)`；
 *   - **不碰 `settings.json`**：CLI/桌面没有 VS Code 设置，远端 list 时忽略 `settings.json`，
 *     确保与 VS Code 扩展共用同一 WebDAV / S3 / SFTP 目标时不会把扩展同步上去的编辑器设置删掉或报冲突；
 *   - **不落盘密码 / Secret**：`~/.bastionshell/cloud-sync/config.json` 只存非密字段；
 *     WebDAV 密码与 S3 Secret Access Key 从调用方/DPAPI/环境变量/stdin/TTY 现取；SFTP 复用档案与跳板链；
 *   - 本机备份：`<sharedDir>/backups/cloud-sync/<stamp>/<rel>`（与扩展完全一致）；
 *   - 同步状态：`<storageDir>/state.json`（默认 `~/.bastionshell/cloud-sync/state.json`，不在同步白名单内）。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { configDir } from '../core/config'
import {
  SYNC_DEPLOY_DIR,
  SYNC_ROOT_FILES,
  SYNC_SETTINGS_FILE,
  createS3Remote,
  createWebDavRemote,
  exportSnapshot,
  isSyncRelPath,
  parseSyncState,
  planCloudSync,
  readSnapshot,
  runCloudSync as runCoreSync,
  serializeSyncState,
  targetKeyFor,
  testS3Connection,
  testWebDavConnection,
  type CloudLocal,
  type CloudRemote,
  type SyncConflict,
  type SyncDirection,
  type SyncPlan,
  type SyncResult,
  type SyncStateFile,
  type SyncTargetState
} from '../core/cloudSync'
import type { HostKeyPolicy } from './knownHosts'
import { loadProfiles, type EngineProfile } from './profiles'
import {
  createEngineSftpRemote,
  probeEngineSftpConnection,
  type EngineSftpCloudRemote,
  type EngineSftpRemoteOptions
} from './cloudSyncSftp'

export type CliSyncMethod = 'webdav' | 's3' | 'sftp'
export const CLI_SYNC_METHODS: readonly CliSyncMethod[] = ['webdav', 's3', 'sftp']

export const CLI_SECRET_WEBDAV_KEY = 'bastion.sync.webdav.password'
export const CLI_SECRET_S3_KEY = 'bastion.sync.s3.secretKey'

export const ENV_WEBDAV_PASSWORD = 'BASTIONSHELL_SYNC_WEBDAV_PASSWORD'
export const ENV_S3_SECRET_KEY = 'BASTIONSHELL_SYNC_S3_SECRET_KEY'

export interface CliSavedWebDavConfig {
  url: string
  username: string
  insecureTls?: boolean
}

export interface CliSavedS3Config {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  pathStyle?: boolean
}

export interface CliSavedSftpConfig {
  profile: string
  remoteDir: string
}

export interface CliSavedCloudSyncConfig {
  webdav?: CliSavedWebDavConfig
  s3?: CliSavedS3Config
  sftp?: CliSavedSftpConfig
}

export type AnyCliSavedConfig = CliSavedWebDavConfig | CliSavedS3Config | CliSavedSftpConfig

export interface CliSyncStoragePaths {
  sharedDir: string
  storageDir: string
  configFile: string
  stateFile: string
  backupsRoot: string
}

export interface CliSyncPathOptions {
  sharedDir?: string
  storageDir?: string
}

export const CLI_METHOD_LABEL: Record<CliSyncMethod, string> = {
  webdav: 'WebDAV',
  s3: 'S3 兼容对象存储',
  sftp: 'SFTP / SSH 服务器'
}

export const CLI_DIRECTION_LABEL: Record<SyncDirection, string> = {
  upload: '上传（本机 → 远端）',
  download: '下载（远端 → 本机）',
  both: '双向同步'
}

/** 计算本机共享目录、配置/状态目录与备份目录（均不在同步白名单内） */
export function resolveCliSyncPaths(opts: CliSyncPathOptions = {}): CliSyncStoragePaths {
  const sharedDir = (opts.sharedDir ?? '').trim() || configDir()
  const envStorage = (process.env.BASTIONSHELL_CLOUD_SYNC_DIR ?? '').trim()
  const storageDir = (opts.storageDir ?? '').trim() || envStorage || path.join(sharedDir, 'cloud-sync')
  return {
    sharedDir,
    storageDir,
    configFile: path.join(storageDir, 'config.json'),
    stateFile: path.join(storageDir, 'state.json'),
    backupsRoot: path.join(sharedDir, 'backups', 'cloud-sync')
  }
}

/** CLI/桌面可同步的相对路径（6 个根文件 + deploy-tasks/*.json(c)；排除 settings.json） */
export function isCliSyncRelPath(rel: string): boolean {
  return isSyncRelPath(rel) && rel !== SYNC_SETTINGS_FILE
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

export function makeCliStamp(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  )
}

export function uniqueCliStamp(backupsRoot: string, base: string = makeCliStamp()): string {
  let stamp = base
  let n = 2
  while (fs.existsSync(path.join(backupsRoot, stamp))) {
    stamp = `${base}-${n}`
    n += 1
    if (n > 999) break
  }
  return stamp
}

function writeBufferAtomic(fp: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true })
  const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, data)
  try {
    fs.renameSync(tmp, fp)
  } catch (first) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp)
      fs.renameSync(tmp, fp)
    } catch (second) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw first ?? second
    }
  }
}

function writeTextAtomic(fp: string, text: string): void {
  writeBufferAtomic(fp, Buffer.from(text, 'utf8'))
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function normalizeSavedConfig(raw: unknown): CliSavedCloudSyncConfig {
  if (!isRecord(raw)) return {}
  const out: CliSavedCloudSyncConfig = {}
  if (isRecord(raw.webdav)) {
    const url = nonEmpty(raw.webdav.url)
    if (url) {
      out.webdav = {
        url,
        username: typeof raw.webdav.username === 'string' ? raw.webdav.username : '',
        ...(raw.webdav.insecureTls === true ? { insecureTls: true } : {})
      }
    }
  }
  if (isRecord(raw.s3)) {
    const endpoint = nonEmpty(raw.s3.endpoint)
    const bucket = nonEmpty(raw.s3.bucket)
    if (endpoint && bucket) {
      out.s3 = {
        endpoint,
        region: nonEmpty(raw.s3.region) ?? 'us-east-1',
        bucket,
        prefix: (nonEmpty(raw.s3.prefix) ?? 'bastion-sync').replace(/^\/+|\/+$/g, '') || 'bastion-sync',
        accessKeyId: typeof raw.s3.accessKeyId === 'string' ? raw.s3.accessKeyId.trim() : '',
        ...(typeof raw.s3.pathStyle === 'boolean' ? { pathStyle: raw.s3.pathStyle } : {})
      }
    }
  }
  if (isRecord(raw.sftp)) {
    const profile = nonEmpty(raw.sftp.profile)
    const remoteDir = nonEmpty(raw.sftp.remoteDir)
    if (profile) out.sftp = { profile, remoteDir: remoteDir ?? '' }
  }
  return out
}

// ───────────────────────── 非密配置 / 状态读写 ─────────────────────────

export function readCliSyncConfig(opts?: CliSyncPathOptions): CliSavedCloudSyncConfig {
  const { configFile } = resolveCliSyncPaths(opts)
  try {
    if (!fs.existsSync(configFile)) return {}
    return normalizeSavedConfig(JSON.parse(fs.readFileSync(configFile, 'utf8')))
  } catch {
    return {}
  }
}

export function writeCliSyncConfig(cfg: CliSavedCloudSyncConfig, opts?: CliSyncPathOptions): void {
  const { configFile } = resolveCliSyncPaths(opts)
  const normalized = normalizeSavedConfig(cfg)
  if (Object.keys(normalized).length === 0) {
    try {
      if (fs.existsSync(configFile)) fs.unlinkSync(configFile)
    } catch {
      /* ignore */
    }
    return
  }
  writeTextAtomic(configFile, JSON.stringify(normalized, null, 2) + '\n')
}

export function saveCliSyncMethodConfig(
  method: CliSyncMethod,
  raw: Record<string, unknown>,
  opts?: CliSyncPathOptions
): AnyCliSavedConfig {
  const cur = readCliSyncConfig(opts)
  if (method === 'webdav') {
    const url = nonEmpty(raw.url)
    if (!url) throw new Error('WebDAV 配置需要 url（例如 https://dav.example.com/dav）')
    const saved: CliSavedWebDavConfig = {
      url,
      username: typeof raw.username === 'string' ? raw.username : '',
      ...(raw.insecureTls === true ? { insecureTls: true } : {})
    }
    cur.webdav = saved
    writeCliSyncConfig(cur, opts)
    return saved
  }
  if (method === 's3') {
    const endpoint = nonEmpty(raw.endpoint)
    const bucket = nonEmpty(raw.bucket)
    if (!endpoint) throw new Error('S3 配置需要 endpoint（例如 https://s3.amazonaws.com）')
    if (!bucket) throw new Error('S3 配置需要 bucket 名称')
    const saved: CliSavedS3Config = {
      endpoint,
      region: nonEmpty(raw.region) ?? 'us-east-1',
      bucket,
      prefix: (nonEmpty(raw.prefix) ?? 'bastion-sync').replace(/^\/+|\/+$/g, '') || 'bastion-sync',
      accessKeyId: typeof raw.accessKeyId === 'string' ? raw.accessKeyId.trim() : '',
      ...(typeof raw.pathStyle === 'boolean' ? { pathStyle: raw.pathStyle } : {})
    }
    cur.s3 = saved
    writeCliSyncConfig(cur, opts)
    return saved
  }
  const profile = nonEmpty(raw.profile)
  if (!profile) throw new Error('SFTP 配置需要 profile（直连档案名或别名）')
  const saved: CliSavedSftpConfig = {
    profile,
    remoteDir: typeof raw.remoteDir === 'string' ? raw.remoteDir.trim() : ''
  }
  cur.sftp = saved
  writeCliSyncConfig(cur, opts)
  return saved
}

export function readCliSyncState(opts?: CliSyncPathOptions): SyncStateFile {
  const { stateFile } = resolveCliSyncPaths(opts)
  try {
    if (!fs.existsSync(stateFile)) return parseSyncState(undefined)
    return parseSyncState(fs.readFileSync(stateFile, 'utf8'))
  } catch {
    return parseSyncState(undefined)
  }
}

export function writeCliSyncState(state: SyncStateFile, opts?: CliSyncPathOptions): void {
  const { stateFile } = resolveCliSyncPaths(opts)
  writeTextAtomic(stateFile, serializeSyncState(state))
}

export function clearCliSyncMethodConfig(
  method: CliSyncMethod,
  opts?: CliSyncPathOptions
): { removedTargets: string[] } {
  const cur = readCliSyncConfig(opts)
  const saved = cur[method]
  const keys = new Set<string>()
  if (saved) keys.add(targetKeyFor(method, saved as unknown as Record<string, string | undefined>))
  delete cur[method]
  writeCliSyncConfig(cur, opts)

  const st = readCliSyncState(opts)
  const removedTargets: string[] = []
  for (const k of Object.keys(st.targets)) {
    if (keys.has(k) || k.startsWith(`${method}:`)) {
      delete st.targets[k]
      removedTargets.push(k)
    }
  }
  if (removedTargets.length > 0) writeCliSyncState(st, opts)
  return { removedTargets }
}

// ───────────────────────── 本机同步文件 / CloudLocal ─────────────────────────

/** 收集 CLI/桌面共享目录下的同步文件（6 个根文件 + deploy-tasks/*.json(c)；不含 settings.json） */
export function collectCliLocalSyncFiles(opts?: CliSyncPathOptions): Record<string, Buffer> {
  const { sharedDir } = resolveCliSyncPaths(opts)
  const out: Record<string, Buffer> = {}
  for (const name of SYNC_ROOT_FILES) {
    const fp = path.join(sharedDir, name)
    try {
      if (fs.statSync(fp).isFile()) out[name] = fs.readFileSync(fp)
    } catch {
      /* 不存在 → 不同步 */
    }
  }
  try {
    const dir = path.join(sharedDir, SYNC_DEPLOY_DIR)
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isFile() || !/\.jsonc?$/i.test(e.name)) continue
      const rel = `${SYNC_DEPLOY_DIR}/${e.name}`
      if (!isCliSyncRelPath(rel)) continue
      try {
        out[rel] = fs.readFileSync(path.join(dir, e.name))
      } catch {
        /* 跳过不可读项 */
      }
    }
  } catch {
    /* deploy-tasks 目录不存在 */
  }
  return out
}

export function createCliLocalCloud(opts?: CliSyncPathOptions): CloudLocal {
  const paths = resolveCliSyncPaths(opts)
  const filePathOf = (rel: string): string => {
    if (!isCliSyncRelPath(rel)) throw new Error(`拒绝访问非白名单同步文件：${rel}`)
    return path.join(paths.sharedDir, ...rel.split('/'))
  }
  return {
    async list(): Promise<Record<string, Buffer>> {
      return collectCliLocalSyncFiles(opts)
    },
    async put(relPath: string, data: Buffer): Promise<void> {
      writeBufferAtomic(filePathOf(relPath), data)
    },
    async del(relPath: string): Promise<void> {
      const fp = filePathOf(relPath)
      try {
        fs.unlinkSync(fp)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
        throw e
      }
    },
    async backup(relPath: string, data: Buffer, stamp: string): Promise<void> {
      if (!isCliSyncRelPath(relPath)) throw new Error(`拒绝备份非白名单同步文件：${relPath}`)
      if (!/^[A-Za-z0-9._-]+$/.test(stamp) || stamp === '.' || stamp === '..') throw new Error(`非法备份戳：${stamp}`)
      writeBufferAtomic(path.join(paths.backupsRoot, stamp, ...relPath.split('/')), data)
    }
  }
}

/**
 * 包装远端 CloudRemote：屏蔽 `settings.json`，防止 CLI/桌面与 VS Code 扩展共用同一远端时
 * 把扩展同步上去的编辑器设置删掉或报虚假冲突。
 */
export function stripSettingsFromRemote(remote: CloudRemote): CloudRemote {
  return {
    async list(): Promise<Record<string, Buffer>> {
      const all = await remote.list()
      const out: Record<string, Buffer> = {}
      for (const [k, v] of Object.entries(all)) {
        if (k === SYNC_SETTINGS_FILE) continue
        out[k] = v
      }
      return out
    },
    put: (rel, data) => remote.put(rel, data),
    del: (rel) => remote.del(rel),
    putBackup: (rel, data, stamp) => remote.putBackup(rel, data, stamp)
  }
}

// ───────────────────────── 快照导出 / 导入 ─────────────────────────

export function buildCliSnapshotReadme(): string {
  return [
    'BastionShell 配置快照（由 CLI / 桌面后端「云同步」导出）',
    '============================================================',
    '',
    '这个 bastion-sync/ 文件夹里是 BastionShell 共享目录配置文件的原样副本：',
    '  profiles.jsonc / habits.jsonc / dangerRules.jsonc / menuHints.jsonc',
    '  quickCommands.jsonc / forwardRules.jsonc / deploy-tasks/*.json(c)',
    '',
    '不含任何密码、私钥、令牌、凭据、日志、传输历史或部署报告；连接时仍需提供你的凭据。',
    '',
    '如何恢复：',
    '  CLI：bastionshell sync import <此目录或上级目录> --mode overwrite|missing',
    '  扩展：「BastionShell: 云同步」→「从文件夹导入（快照）」',
    '  覆盖模式会先把本机现有同步文件备份到 ~/.bastionshell/backups/cloud-sync/<时间戳>/。',
    ''
  ].join('\n')
}

export interface CliExportSnapshotResult {
  dir: string
  backedUpOld?: string
  files: string[]
}

export async function exportCliSnapshot(destDir: string, opts?: CliSyncPathOptions): Promise<CliExportSnapshotResult> {
  const paths = resolveCliSyncPaths(opts)
  const files = collectCliLocalSyncFiles(opts)
  const stamp = uniqueCliStamp(paths.backupsRoot)
  const r = await exportSnapshot(destDir, files, { stamp, readme: buildCliSnapshotReadme() })
  return { dir: r.dir, backedUpOld: r.backedUpOld, files: Object.keys(files).sort() }
}

export interface CliImportSnapshotResult {
  snapshotDir: string
  mode: 'overwrite' | 'missing'
  stamp?: string
  backupDir?: string
  added: string[]
  overwritten: string[]
  deleted: string[]
  skippedExisting: string[]
  settingsSkipped: boolean
  errors: Array<{ relPath: string; message: string }>
}

export async function importCliSnapshot(
  pickedDir: string,
  mode: 'overwrite' | 'missing',
  opts?: CliSyncPathOptions
): Promise<CliImportSnapshotResult> {
  const snap = await readSnapshot(pickedDir)
  const paths = resolveCliSyncPaths(opts)
  const local = createCliLocalCloud(opts)
  const existing = collectCliLocalSyncFiles(opts)

  const summary: CliImportSnapshotResult = {
    snapshotDir: snap.dir,
    mode,
    added: [],
    overwritten: [],
    deleted: [],
    skippedExisting: [],
    settingsSkipped: Object.prototype.hasOwnProperty.call(snap.files, SYNC_SETTINGS_FILE),
    errors: []
  }

  const snapshot: Record<string, Buffer> = {}
  for (const [rel, buf] of Object.entries(snap.files)) {
    if (!isCliSyncRelPath(rel)) continue
    snapshot[rel] = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  }
  const sortedRels = Object.keys(snapshot).sort()

  if (mode === 'missing') {
    for (const rel of sortedRels) {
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
    return summary
  }

  // overwrite：先备份本机所有现有同步文件 → 写快照 → 删除本机多出的同步文件
  const stamp = uniqueCliStamp(paths.backupsRoot)
  summary.stamp = stamp
  const backupFailed = new Set<string>()
  let backedUpCount = 0
  for (const [rel, buf] of Object.entries(existing)) {
    try {
      await local.backup(rel, buf, stamp)
      backedUpCount += 1
    } catch (e) {
      backupFailed.add(rel)
      summary.errors.push({ relPath: rel, message: `备份本机文件失败，未覆盖/未删除：${(e as Error).message}` })
    }
  }
  if (backedUpCount > 0) summary.backupDir = path.join(paths.backupsRoot, stamp)

  for (const rel of sortedRels) {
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

  for (const rel of Object.keys(existing).sort()) {
    if (Object.prototype.hasOwnProperty.call(snapshot, rel)) continue
    if (backupFailed.has(rel)) continue
    try {
      await local.del(rel)
      summary.deleted.push(rel)
    } catch (e) {
      summary.errors.push({ relPath: rel, message: `删除本机多出同步文件失败：${(e as Error).message}` })
    }
  }
  return summary
}

// ───────────────────────── 远端构建 / 测试 / 预检 / 执行 ─────────────────────────

export interface CliCloudSyncRequest {
  method: CliSyncMethod
  /** 临时覆盖非密配置（不传则使用已保存的 config.json） */
  config?: Record<string, unknown>
  /** WebDAV 密码（可选；未传则走 resolveSecret / 环境变量） */
  password?: string
  /** S3 Secret Access Key（可选；未传则走 resolveSecret / 环境变量） */
  secretAccessKey?: string
  /** 通用密钥回调（WebDAV: bastion.sync.webdav.password / S3: bastion.sync.s3.secretKey / SFTP: 档案名） */
  resolveSecret?: (key: string, hop?: EngineProfile) => Promise<string | undefined> | string | undefined
  /** SFTP 档案全集（缺省现读 profiles.jsonc） */
  profiles?: readonly EngineProfile[]
  /** CLI `--proxy`（SFTP 用） */
  proxy?: string
  hostKey?: HostKeyPolicy
  knownHostsFile?: string
  /** 共享目录 / 状态目录覆写 */
  paths?: CliSyncPathOptions
  log?: (msg: string) => void
  onProgress?: (msg: string) => void
  /** 测试注入（SFTP provider 依赖） */
  sftpTestDeps?: Pick<EngineSftpRemoteOptions, 'connectClient' | 'openSftpFn'>
}

interface ResolvedRemoteHandle {
  remote: CloudRemote
  saved: AnyCliSavedConfig
  targetKey: string
  end(): Promise<void>
}

async function resolveRuntimeSecret(
  inline: string | undefined,
  key: string,
  envName: string,
  resolver?: CliCloudSyncRequest['resolveSecret']
): Promise<string> {
  if (typeof inline === 'string' && inline !== '') return inline
  if (resolver) {
    const fromFn = await resolver(key)
    if (typeof fromFn === 'string' && fromFn !== '') return fromFn
  }
  const fromEnv = process.env[envName]
  return typeof fromEnv === 'string' ? fromEnv : ''
}

function mergeMethodConfig(
  method: CliSyncMethod,
  savedAll: CliSavedCloudSyncConfig,
  override?: Record<string, unknown>
): AnyCliSavedConfig {
  const base = (savedAll[method] ?? {}) as Record<string, unknown>
  const merged = override ? { ...base, ...override } : base
  if (method === 'webdav') {
    const url = nonEmpty(merged.url)
    if (!url) throw new Error('尚未配置 WebDAV 同步连接（需要 --url 或先运行 sync config webdav）')
    return {
      url,
      username: typeof merged.username === 'string' ? merged.username : '',
      ...(merged.insecureTls === true ? { insecureTls: true } : {})
    }
  }
  if (method === 's3') {
    const endpoint = nonEmpty(merged.endpoint)
    const bucket = nonEmpty(merged.bucket)
    if (!endpoint || !bucket) {
      throw new Error('尚未配置 S3 同步连接（需要 --endpoint 与 --bucket，或先运行 sync config s3）')
    }
    return {
      endpoint,
      region: nonEmpty(merged.region) ?? 'us-east-1',
      bucket,
      prefix: (nonEmpty(merged.prefix) ?? 'bastion-sync').replace(/^\/+|\/+$/g, '') || 'bastion-sync',
      accessKeyId: typeof merged.accessKeyId === 'string' ? merged.accessKeyId.trim() : '',
      ...(typeof merged.pathStyle === 'boolean' ? { pathStyle: merged.pathStyle } : {})
    }
  }
  const profile = nonEmpty(merged.profile)
  if (!profile) throw new Error('尚未配置 SFTP 同步连接（需要 --profile 或先运行 sync config sftp）')
  return {
    profile,
    remoteDir: typeof merged.remoteDir === 'string' ? merged.remoteDir.trim() : ''
  }
}

async function openRemoteFor(req: CliCloudSyncRequest): Promise<ResolvedRemoteHandle> {
  const savedAll = readCliSyncConfig(req.paths)
  const saved = mergeMethodConfig(req.method, savedAll, req.config)
  if (req.method === 'webdav') {
    const c = saved as CliSavedWebDavConfig
    const password = await resolveRuntimeSecret(req.password, CLI_SECRET_WEBDAV_KEY, ENV_WEBDAV_PASSWORD, req.resolveSecret)
    const raw = createWebDavRemote({
      url: c.url,
      username: c.username,
      password,
      ...(c.insecureTls === true ? { insecureTls: true } : {})
    })
    return {
      remote: stripSettingsFromRemote(raw),
      saved: c,
      targetKey: targetKeyFor('webdav', c as unknown as Record<string, string | undefined>),
      end: async () => undefined
    }
  }
  if (req.method === 's3') {
    const c = saved as CliSavedS3Config
    const secretAccessKey = await resolveRuntimeSecret(
      req.secretAccessKey,
      CLI_SECRET_S3_KEY,
      ENV_S3_SECRET_KEY,
      req.resolveSecret
    )
    const raw = createS3Remote({
      endpoint: c.endpoint,
      region: c.region,
      bucket: c.bucket,
      prefix: c.prefix,
      accessKeyId: c.accessKeyId,
      secretAccessKey,
      ...(typeof c.pathStyle === 'boolean' ? { pathStyle: c.pathStyle } : {})
    })
    return {
      remote: stripSettingsFromRemote(raw),
      saved: c,
      targetKey: targetKeyFor('s3', c as unknown as Record<string, string | undefined>),
      end: async () => undefined
    }
  }
  const c = saved as CliSavedSftpConfig
  const sftpRemote: EngineSftpCloudRemote = createEngineSftpRemote({
    profile: c.profile,
    remoteDir: c.remoteDir || undefined,
    profiles: req.profiles ?? loadProfiles(),
    secrets: req.resolveSecret,
    proxy: req.proxy,
    hostKey: req.hostKey,
    knownHostsFile: req.knownHostsFile,
    includeSettings: false,
    log: req.log,
    ...req.sftpTestDeps
  })
  const normalizedSaved: CliSavedSftpConfig = { profile: sftpRemote.profileName, remoteDir: sftpRemote.remoteDir }
  return {
    remote: sftpRemote,
    saved: normalizedSaved,
    targetKey: targetKeyFor('sftp', normalizedSaved as unknown as Record<string, string | undefined>),
    end: () => sftpRemote.end()
  }
}

export async function testCliCloudSync(req: CliCloudSyncRequest): Promise<{ ok: boolean; message: string }> {
  const savedAll = readCliSyncConfig(req.paths)
  let saved: AnyCliSavedConfig
  try {
    saved = mergeMethodConfig(req.method, savedAll, req.config)
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
  if (req.method === 'webdav') {
    const c = saved as CliSavedWebDavConfig
    const password = await resolveRuntimeSecret(req.password, CLI_SECRET_WEBDAV_KEY, ENV_WEBDAV_PASSWORD, req.resolveSecret)
    return await testWebDavConnection({
      url: c.url,
      username: c.username,
      password,
      ...(c.insecureTls === true ? { insecureTls: true } : {})
    })
  }
  if (req.method === 's3') {
    const c = saved as CliSavedS3Config
    const secretAccessKey = await resolveRuntimeSecret(
      req.secretAccessKey,
      CLI_SECRET_S3_KEY,
      ENV_S3_SECRET_KEY,
      req.resolveSecret
    )
    return await testS3Connection({
      endpoint: c.endpoint,
      region: c.region,
      bucket: c.bucket,
      prefix: c.prefix,
      accessKeyId: c.accessKeyId,
      secretAccessKey,
      ...(typeof c.pathStyle === 'boolean' ? { pathStyle: c.pathStyle } : {})
    })
  }
  const c = saved as CliSavedSftpConfig
  return await probeEngineSftpConnection({
    profile: c.profile,
    remoteDir: c.remoteDir || undefined,
    profiles: req.profiles ?? loadProfiles(),
    secrets: req.resolveSecret,
    proxy: req.proxy,
    hostKey: req.hostKey,
    knownHostsFile: req.knownHostsFile,
    includeSettings: false,
    log: req.log,
    ...req.sftpTestDeps
  })
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export async function planCliCloudSync(
  req: CliCloudSyncRequest & { direction: SyncDirection }
): Promise<{ plan: SyncPlan; targetKey: string; config: AnyCliSavedConfig }> {
  const handle = await openRemoteFor(req)
  try {
    const localFiles = collectCliLocalSyncFiles(req.paths)
    const remoteFiles = await handle.remote.list()
    const localHashes: Record<string, string> = {}
    for (const [k, v] of Object.entries(localFiles)) localHashes[k] = sha256Hex(v)
    const remoteHashes: Record<string, string> = {}
    for (const [k, v] of Object.entries(remoteFiles)) remoteHashes[k] = sha256Hex(v)
    const prev = readCliSyncState(req.paths).targets[handle.targetKey]?.files
    const plan = planCloudSync({ localHashes, remoteHashes, stateFiles: prev, direction: req.direction })
    return { plan, targetKey: handle.targetKey, config: handle.saved }
  } finally {
    await handle.end()
  }
}

export interface CliCloudSyncOutcome {
  method: CliSyncMethod
  direction: SyncDirection
  result: SyncResult
  state: SyncTargetState
  targetKey: string
  stamp: string
  localBackupDir: string
  localBackupExists: boolean
  remoteBackupLocation: string
  stateFile: string
  stateError?: string
  config: AnyCliSavedConfig
}

function trimSlashes(s: string): string {
  return s.replace(/\/+$/, '')
}

export function cliRemoteBackupLocation(method: CliSyncMethod, cfg: AnyCliSavedConfig, stamp: string): string {
  if (method === 'webdav') {
    const c = cfg as CliSavedWebDavConfig
    return `${trimSlashes(c.url)}/bastion-sync/backup/${stamp}/`
  }
  if (method === 's3') {
    const c = cfg as CliSavedS3Config
    return `${trimSlashes(c.endpoint)}/${c.bucket}/${c.prefix || 'bastion-sync'}/backup/${stamp}/`
  }
  const c = cfg as CliSavedSftpConfig
  return `${trimSlashes(c.remoteDir)}/backup/${stamp}/`
}

export async function runCliCloudSync(
  req: CliCloudSyncRequest & { direction: SyncDirection; stamp?: string }
): Promise<CliCloudSyncOutcome> {
  const paths = resolveCliSyncPaths(req.paths)
  const handle = await openRemoteFor(req)
  try {
    const local = createCliLocalCloud(req.paths)
    const prev = readCliSyncState(req.paths).targets[handle.targetKey]
    const stamp = req.stamp ?? uniqueCliStamp(paths.backupsRoot)
    const { result, state: nextState } = await runCoreSync({
      local,
      remote: handle.remote,
      state: prev,
      direction: req.direction,
      stamp,
      onProgress: req.onProgress
    })
    const actualStamp = result.backupStamp || stamp
    let stateError: string | undefined
    try {
      const st = readCliSyncState(req.paths)
      st.targets[handle.targetKey] = nextState
      writeCliSyncState(st, req.paths)
    } catch (e) {
      stateError = (e as Error).message
    }
    const bdir = path.join(paths.backupsRoot, actualStamp)
    return {
      method: req.method,
      direction: req.direction,
      result,
      state: nextState,
      targetKey: handle.targetKey,
      stamp: actualStamp,
      localBackupDir: bdir,
      localBackupExists: fs.existsSync(bdir),
      remoteBackupLocation: cliRemoteBackupLocation(req.method, handle.saved, actualStamp),
      stateFile: paths.stateFile,
      ...(stateError ? { stateError } : {}),
      config: handle.saved
    }
  } finally {
    await handle.end()
  }
}

export function cliConflictReasonLabel(reason: SyncConflict['reason']): string {
  switch (reason) {
    case 'both-changed':
      return '两边都改了'
    case 'first-sync':
      return '首次同步两边内容不同'
    case 'delete-vs-change':
      return '一边删了、另一边改了'
    default:
      return String(reason)
  }
}

export function formatCliSyncSummary(o: CliCloudSyncOutcome): string {
  const r = o.result
  const head =
    `${CLI_METHOD_LABEL[o.method]} ${CLI_DIRECTION_LABEL[o.direction]}完成：` +
    `上传 ${r.uploaded.length}、下载 ${r.downloaded.length}、` +
    `删除远端 ${r.deletedRemote.length}、删除本机 ${r.deletedLocal.length}、未变/跳过 ${r.skipped.length}` +
    `${r.conflicts.length ? `、冲突 ${r.conflicts.length}` : ''}` +
    `${r.errors.length ? `、错误 ${r.errors.length}` : ''}`
  const lines = [head]
  if (r.uploaded.length) lines.push(`  上传：${r.uploaded.join('、')}`)
  if (r.downloaded.length) lines.push(`  下载：${r.downloaded.join('、')}`)
  if (r.deletedRemote.length) lines.push(`  删除远端：${r.deletedRemote.join('、')}`)
  if (r.deletedLocal.length) lines.push(`  删除本机：${r.deletedLocal.join('、')}`)
  if (r.conflicts.length) {
    lines.push(
      `  冲突（未改动，请用 upload 或 download 决定覆盖方向）：` +
        r.conflicts.map((c) => `${c.relPath}（${cliConflictReasonLabel(c.reason)}）`).join('、')
    )
  }
  if (r.errors.length) {
    for (const e of r.errors) lines.push(`  错误：${e.relPath}：${e.message}`)
  }
  lines.push(`  备份戳：${o.stamp}（本机 ${o.localBackupDir}${o.localBackupExists ? ' [已生成]' : ''}；远端 ${o.remoteBackupLocation}）`)
  if (o.stateError) lines.push(`  ⚠ 同步状态写入失败：${o.stateError}`)
  return lines.join('\n')
}
