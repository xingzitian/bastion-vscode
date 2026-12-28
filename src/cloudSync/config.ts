/**
 * 云同步：本机配置 / 密钥 / 同步状态（不同步，全部放在 `globalStorageUri`）。
 *
 *   - `cloud-sync.json`：三种连接方式的**非密**字段（见契约 §3）
 *   - SecretStorage：`bastion.sync.webdav.password`、`bastion.sync.s3.secretKey`
 *     （SFTP 的密码/密钥/口令/agent/跳板全部走现有档案 + ensureConnection，不另存）
 *   - `cloud-sync-state.json`：每个远端 target 上次同步后的 `{ rel: sha256 }`
 *   - 备份目录：`<sharedDir>/backups/cloud-sync/<stamp>/`
 *
 * 这个模块只碰本机文件系统与 `ctx.secrets`，不做网络 I/O。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as vscode from 'vscode'
import { configDir } from '../core/config'
import {
  parseSyncState,
  serializeSyncState,
  targetKeyFor,
  type SyncStateFile,
  type SyncTargetState
} from '../core/cloudSync'
import { log } from '../log'

export type SyncMethod = 'webdav' | 's3' | 'sftp'
export const SYNC_METHODS: readonly SyncMethod[] = ['webdav', 's3', 'sftp']

export const CLOUD_SYNC_CONFIG_FILE = 'cloud-sync.json'
export const CLOUD_SYNC_STATE_FILE = 'cloud-sync-state.json'
export const SECRET_WEBDAV_PASSWORD = 'bastion.sync.webdav.password'
export const SECRET_S3_SECRET_KEY = 'bastion.sync.s3.secretKey'

/** 保存到 `cloud-sync.json` 的 WebDAV 非密字段 */
export interface SavedWebDavConfig {
  url: string
  username: string
  insecureTls?: boolean
}

/** 保存到 `cloud-sync.json` 的 S3 非密字段（Secret Access Key 在 SecretStorage） */
export interface SavedS3Config {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  pathStyle?: boolean
}

/** 保存到 `cloud-sync.json` 的 SFTP 非密字段（凭据走现有档案/ensureConnection） */
export interface SavedSftpConfig {
  profile: string
  remoteDir: string
}

export interface SavedCloudSyncConfig {
  webdav?: SavedWebDavConfig
  s3?: SavedS3Config
  sftp?: SavedSftpConfig
}

export type AnySavedConfig = SavedWebDavConfig | SavedS3Config | SavedSftpConfig

/** `cloud-sync.json` 的绝对路径（`globalStorageUri` 目录） */
export function cloudSyncConfigPath(ctx: vscode.ExtensionContext): string {
  return path.join(ctx.globalStorageUri.fsPath, CLOUD_SYNC_CONFIG_FILE)
}

/** `cloud-sync-state.json` 的绝对路径（`globalStorageUri` 目录） */
export function cloudSyncStatePath(ctx: vscode.ExtensionContext): string {
  return path.join(ctx.globalStorageUri.fsPath, CLOUD_SYNC_STATE_FILE)
}

/** 本机备份根目录：`<sharedDir>/backups/cloud-sync/`（不在同步白名单内） */
export function localBackupsRoot(): string {
  return path.join(configDir(), 'backups', 'cloud-sync')
}

/** 某个备份戳对应的本机备份目录 */
export function localBackupDir(stamp: string): string {
  return path.join(localBackupsRoot(), stamp)
}

function ensureParent(fp: string): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true })
}

/** 原子写文本：同目录临时文件 + rename（Windows 被短暂占用时重试几次） */
export function writeTextFileAtomic(fp: string, text: string): void {
  ensureParent(fp)
  const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    let lastErr: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmp, fp)
        return
      } catch (e) {
        lastErr = e
        // 目标被短暂占用：忙等几十毫秒再试（同步写入路径，没有别的好等法）
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
        } catch {
          /* ignore */
        }
      }
    }
    throw lastErr
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function normalizeSavedConfig(raw: unknown): SavedCloudSyncConfig {
  if (!isRecord(raw)) return {}
  const out: SavedCloudSyncConfig = {}
  if (isRecord(raw.webdav)) {
    const url = nonEmptyString(raw.webdav.url)
    if (url) {
      out.webdav = {
        url,
        username: typeof raw.webdav.username === 'string' ? raw.webdav.username : '',
        insecureTls: raw.webdav.insecureTls === true
      }
    }
  }
  if (isRecord(raw.s3)) {
    const endpoint = nonEmptyString(raw.s3.endpoint)
    const bucket = nonEmptyString(raw.s3.bucket)
    if (endpoint && bucket) {
      out.s3 = {
        endpoint,
        region: nonEmptyString(raw.s3.region) ?? 'us-east-1',
        bucket,
        prefix: nonEmptyString(raw.s3.prefix) ?? 'bastion-sync',
        accessKeyId: typeof raw.s3.accessKeyId === 'string' ? raw.s3.accessKeyId : '',
        ...(typeof raw.s3.pathStyle === 'boolean' ? { pathStyle: raw.s3.pathStyle } : {})
      }
    }
  }
  if (isRecord(raw.sftp)) {
    const profile = nonEmptyString(raw.sftp.profile)
    const remoteDir = nonEmptyString(raw.sftp.remoteDir)
    if (profile && remoteDir) out.sftp = { profile, remoteDir }
  }
  return out
}

/** 读 `cloud-sync.json`；不存在/坏文件 → `{}`（坏文件只记日志，不抛异常） */
export function readSavedConfig(ctx: vscode.ExtensionContext): SavedCloudSyncConfig {
  const fp = cloudSyncConfigPath(ctx)
  try {
    if (!fs.existsSync(fp)) return {}
    const raw: unknown = JSON.parse(fs.readFileSync(fp, 'utf8'))
    return normalizeSavedConfig(raw)
  } catch (e) {
    log(`读取云同步配置失败（${fp}）：${(e as Error).message}`)
    return {}
  }
}

/** 写 `cloud-sync.json`（只写非密字段；没有任何方式时删除该文件） */
export function writeSavedConfig(ctx: vscode.ExtensionContext, cfg: SavedCloudSyncConfig): void {
  const fp = cloudSyncConfigPath(ctx)
  const normalized = normalizeSavedConfig(cfg)
  if (Object.keys(normalized).length === 0) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp)
    } catch (e) {
      log(`删除云同步配置失败（${fp}）：${(e as Error).message}`)
    }
    return
  }
  try {
    writeTextFileAtomic(fp, JSON.stringify(normalized, null, 2) + '\n')
  } catch (e) {
    log(`写入云同步配置失败（${fp}）：${(e as Error).message}`)
    throw new Error(`保存同步配置失败：${(e as Error).message}`)
  }
}

/** 读全部已保存配置（含三种方式；未配置的方式是 undefined） */
export function getSavedConfig(ctx: vscode.ExtensionContext): SavedCloudSyncConfig {
  return readSavedConfig(ctx)
}

/** 取某个方式已保存的非密配置（未配置 → undefined） */
export function getSavedMethodConfig<M extends SyncMethod>(
  ctx: vscode.ExtensionContext,
  method: M
): M extends 'webdav' ? SavedWebDavConfig | undefined : M extends 's3' ? SavedS3Config | undefined : SavedSftpConfig | undefined {
  const cfg = readSavedConfig(ctx)
  return cfg[method] as never
}

export function isMethodConfigured(ctx: vscode.ExtensionContext, method: SyncMethod): boolean {
  return !!readSavedConfig(ctx)[method]
}

// ───────────────────────── Secrets ─────────────────────────

export async function getWebDavPassword(ctx: vscode.ExtensionContext): Promise<string | undefined> {
  try {
    return await ctx.secrets.get(SECRET_WEBDAV_PASSWORD)
  } catch (e) {
    log(`读取 WebDAV 密码失败：${(e as Error).message}`)
    return undefined
  }
}

export async function getS3SecretKey(ctx: vscode.ExtensionContext): Promise<string | undefined> {
  try {
    return await ctx.secrets.get(SECRET_S3_SECRET_KEY)
  } catch (e) {
    log(`读取 S3 Secret Access Key 失败：${(e as Error).message}`)
    return undefined
  }
}

async function storeSecret(ctx: vscode.ExtensionContext, key: string, value: string | undefined): Promise<void> {
  try {
    if (value === undefined || value === '') await ctx.secrets.delete(key)
    else await ctx.secrets.store(key, value)
  } catch (e) {
    throw new Error(`保存密钥失败（系统钥匙串不可用？）：${(e as Error).message}`)
  }
}

/** 写入一种连接的非密配置（不动 secret；secret 由 save*Connection 负责） */
export function setSavedMethodConfig(ctx: vscode.ExtensionContext, method: SyncMethod, cfg: AnySavedConfig | undefined): void {
  const cur = readSavedConfig(ctx)
  if (cfg === undefined) delete cur[method]
  else (cur as Record<string, unknown>)[method] = cfg
  writeSavedConfig(ctx, cur)
}

// ───────────────────── 保存连接（配置 + secret） ─────────────────────

export interface SaveWebDavInput {
  url: string
  username: string
  /** 新密码；留空/undefined = 保留已保存的密码（修改连接时用） */
  password?: string
  insecureTls?: boolean
}

export async function saveWebDavConnection(ctx: vscode.ExtensionContext, input: SaveWebDavInput): Promise<SavedWebDavConfig> {
  const saved: SavedWebDavConfig = {
    url: input.url.trim(),
    username: input.username,
    insecureTls: input.insecureTls === true
  }
  if (input.password !== undefined && input.password !== '') {
    await storeSecret(ctx, SECRET_WEBDAV_PASSWORD, input.password)
  }
  setSavedMethodConfig(ctx, 'webdav', saved)
  log(`已保存 WebDAV 同步连接：${saved.url}（用户 ${saved.username || '（空）'}）`)
  return saved
}

export interface SaveS3Input {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  /** 新 Secret；留空/undefined = 保留已保存的 Secret（修改连接时用） */
  secretAccessKey?: string
  pathStyle?: boolean
}

export async function saveS3Connection(ctx: vscode.ExtensionContext, input: SaveS3Input): Promise<SavedS3Config> {
  const saved: SavedS3Config = {
    endpoint: input.endpoint.trim(),
    region: input.region.trim() || 'us-east-1',
    bucket: input.bucket.trim(),
    prefix: (input.prefix || 'bastion-sync').trim().replace(/^\/+|\/+$/g, '') || 'bastion-sync',
    accessKeyId: input.accessKeyId.trim(),
    ...(typeof input.pathStyle === 'boolean' ? { pathStyle: input.pathStyle } : {})
  }
  if (input.secretAccessKey !== undefined && input.secretAccessKey !== '') {
    await storeSecret(ctx, SECRET_S3_SECRET_KEY, input.secretAccessKey)
  }
  setSavedMethodConfig(ctx, 's3', saved)
  log(`已保存 S3 兼容对象存储同步连接：${saved.endpoint} / ${saved.bucket} / ${saved.prefix}`)
  return saved
}

export interface SaveSftpInput {
  profile: string
  remoteDir: string
}

export function saveSftpConnection(ctx: vscode.ExtensionContext, input: SaveSftpInput): SavedSftpConfig {
  const saved: SavedSftpConfig = { profile: input.profile.trim(), remoteDir: input.remoteDir.trim() }
  setSavedMethodConfig(ctx, 'sftp', saved)
  log(`已保存 SFTP 同步连接：${saved.profile} → ${saved.remoteDir}`)
  return saved
}

// ───────────────────── 运行时配置（含 secret） ─────────────────────

export interface WebDavRuntimeConfig {
  url: string
  username: string
  password: string
  insecureTls?: boolean
}

/** 合并保存的非密配置 + SecretStorage 密码；未配置 → undefined（密码缺失时 password 为 ''，由调用方报可读错误） */
export async function getWebDavRuntimeConfig(ctx: vscode.ExtensionContext): Promise<WebDavRuntimeConfig | undefined> {
  const saved = readSavedConfig(ctx).webdav
  if (!saved) return undefined
  const password = (await getWebDavPassword(ctx)) ?? ''
  return { url: saved.url, username: saved.username, password, ...(saved.insecureTls === true ? { insecureTls: true } : {}) }
}

export interface S3RuntimeConfig {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  secretAccessKey: string
  pathStyle?: boolean
}

export async function getS3RuntimeConfig(ctx: vscode.ExtensionContext): Promise<S3RuntimeConfig | undefined> {
  const saved = readSavedConfig(ctx).s3
  if (!saved) return undefined
  const secretAccessKey = (await getS3SecretKey(ctx)) ?? ''
  return {
    endpoint: saved.endpoint,
    region: saved.region,
    bucket: saved.bucket,
    prefix: saved.prefix,
    accessKeyId: saved.accessKeyId,
    secretAccessKey,
    ...(typeof saved.pathStyle === 'boolean' ? { pathStyle: saved.pathStyle } : {})
  }
}

export function getSftpRuntimeConfig(ctx: vscode.ExtensionContext): { profile: string; remoteDir: string } | undefined {
  const saved = readSavedConfig(ctx).sftp
  if (!saved) return undefined
  return { profile: saved.profile, remoteDir: saved.remoteDir }
}

// ───────────────────────── 同步状态 ─────────────────────────

/** 某个方式当前对应的 state target key（按 `targetKeyFor` 规范化） */
export function targetKeyOfSaved(method: SyncMethod, cfg: AnySavedConfig): string {
  const c = cfg as unknown as Record<string, string | undefined>
  return targetKeyFor(method, c)
}

/** 读 `cloud-sync-state.json`；不存在/坏文件 → 空 state（`{ version: 1, targets: {} }`） */
export function readSyncState(ctx: vscode.ExtensionContext): SyncStateFile {
  const fp = cloudSyncStatePath(ctx)
  try {
    if (!fs.existsSync(fp)) return parseSyncState(undefined)
    return parseSyncState(fs.readFileSync(fp, 'utf8'))
  } catch (e) {
    log(`读取云同步状态失败（${fp}）：${(e as Error).message}；按空状态处理`)
    return parseSyncState(undefined)
  }
}

/** 写回 `cloud-sync-state.json` */
export function writeSyncState(ctx: vscode.ExtensionContext, state: SyncStateFile): void {
  const fp = cloudSyncStatePath(ctx)
  writeTextFileAtomic(fp, serializeSyncState(state))
}

/** 取某 target 上次同步状态（没有 → undefined = 首次/新目标） */
export function getTargetState(ctx: vscode.ExtensionContext, targetKey: string): SyncTargetState | undefined {
  const st = readSyncState(ctx)
  return st.targets[targetKey]
}

/** 写回某 target 的同步状态（保留其它 target） */
export function saveTargetState(ctx: vscode.ExtensionContext, targetKey: string, targetState: SyncTargetState): void {
  const st = readSyncState(ctx)
  st.targets[targetKey] = targetState
  writeSyncState(ctx, st)
}

/** 删除状态里的某些 target，返回被删的 key 列表 */
export function removeTargetStates(ctx: vscode.ExtensionContext, predicate: (key: string) => boolean): string[] {
  const st = readSyncState(ctx)
  const removed: string[] = []
  for (const k of Object.keys(st.targets)) {
    if (predicate(k)) {
      delete st.targets[k]
      removed.push(k)
    }
  }
  if (removed.length > 0) writeSyncState(ctx, st)
  return removed
}

/**
 * 清除某个方式已保存的配置：`cloud-sync.json` 对应项 + 对应 secret + 该方式的状态 target。
 * 不会删除远端/云端文件，也不会删除本机同步文件或备份。
 */
export async function clearMethodConfig(ctx: vscode.ExtensionContext, method: SyncMethod): Promise<{ removedTargets: string[] }> {
  const cur = readSavedConfig(ctx)
  const saved = cur[method]
  const keys = new Set<string>()
  if (saved) keys.add(targetKeyOfSaved(method, saved))
  // 也清掉同方式但目标已变的旧 state（避免以后改回同一目标时误用旧状态）
  const removedTargets = removeTargetStates(ctx, (k) => keys.has(k) || k.startsWith(`${method}:`))
  delete cur[method]
  writeSavedConfig(ctx, cur)
  try {
    if (method === 'webdav') await ctx.secrets.delete(SECRET_WEBDAV_PASSWORD)
    else if (method === 's3') await ctx.secrets.delete(SECRET_S3_SECRET_KEY)
  } catch (e) {
    log(`清除 ${method} 密钥失败：${(e as Error).message}`)
  }
  log(`已清除 ${method} 同步连接设置（state：${removedTargets.length} 个 target）`)
  return { removedTargets }
}

// ───────────────────────── 备份戳 ─────────────────────────

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

/** 本地时间 `YYYYMMDD-HHmmss` */
export function makeStamp(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  )
}

/**
 * 生成一个本机备份目录尚不存在的 stamp：同秒重复自动 `-2` / `-3` …
 * （远端 backup/<stamp> 是否已存在由引擎的备份语义兜底：备份是额外副本，不覆盖任何东西）
 */
export function uniqueStamp(base: string = makeStamp()): string {
  const root = localBackupsRoot()
  let stamp = base
  let n = 2
  while (fs.existsSync(path.join(root, stamp))) {
    stamp = `${base}-${n}`
    n += 1
    if (n > 999) break
  }
  return stamp
}
