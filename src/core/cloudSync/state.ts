/**
 * 本机同步状态（`cloud-sync-state.json`）：解析 / 序列化 / target key。
 *
 * 状态文件形状：`{ version: 1, targets: { [targetKey]: { lastSyncAt: number, files: Record<rel, sha256> } } }`
 * 解析宽松：坏文件、坏字段一律当空/丢弃坏项，绝不因为状态文件损坏让同步崩掉。
 */
import {
  isDangerousKey,
  isSafeRelPath,
  type SyncStateFile,
  type SyncTargetState
} from './types'
import { isRecord, normalizeRemoteDir, normalizeS3Endpoint, normalizeS3Prefix, stripBom } from './util'

export function emptySyncState(): SyncStateFile {
  return { version: 1, targets: {} }
}

function sanitizeFiles(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isRecord(raw)) return out
  for (const [rel, hash] of Object.entries(raw)) {
    if (isDangerousKey(rel)) continue
    if (!isSafeRelPath(rel)) continue
    if (typeof hash !== 'string' || hash.length === 0) continue
    out[rel] = hash
  }
  return out
}

/**
 * 宽松解析 state 文本：
 * - `undefined` / 空 / 坏 JSON / 非对象 / version 不是 1 → `{ version: 1, targets: {} }`；
 * - 坏 target（非对象）丢弃；`lastSyncAt` 非有限数字 → 0；`files` 里非字符串 hash 或非法 rel 丢弃。
 * 不修改入参，总是返回新对象。
 */
export function parseSyncState(text: string | undefined): SyncStateFile {
  if (typeof text !== 'string') return emptySyncState()
  const trimmed = stripBom(text).trim()
  if (!trimmed) return emptySyncState()

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return emptySyncState()
  }
  if (!isRecord(parsed)) return emptySyncState()
  if (parsed.version !== 1) return emptySyncState()
  if (!isRecord(parsed.targets)) return emptySyncState()

  const targets: Record<string, SyncTargetState> = {}
  for (const [key, val] of Object.entries(parsed.targets)) {
    if (!key || isDangerousKey(key)) continue
    if (!isRecord(val)) continue
    const rawAt = val.lastSyncAt
    const lastSyncAt = typeof rawAt === 'number' && Number.isFinite(rawAt) ? rawAt : 0
    targets[key] = { lastSyncAt, files: sanitizeFiles(val.files) }
  }
  return { version: 1, targets }
}

/** 稳定序列化（targets / files 的 key 排序；2 空格缩进 + 结尾换行）。总是写 `version: 1`。 */
export function serializeSyncState(s: SyncStateFile): string {
  const srcTargets = isRecord(s) && isRecord(s.targets) ? s.targets : {}
  const targets: Record<string, SyncTargetState> = {}
  for (const key of Object.keys(srcTargets).sort()) {
    if (!key || isDangerousKey(key)) continue
    const t = srcTargets[key]
    if (!isRecord(t)) continue
    const files: Record<string, string> = {}
    const rawFiles = isRecord(t.files) ? t.files : {}
    for (const rel of Object.keys(rawFiles).sort()) {
      if (isDangerousKey(rel)) continue
      const hash = rawFiles[rel]
      if (typeof hash !== 'string' || hash.length === 0) continue
      files[rel] = hash
    }
    const rawAt = t.lastSyncAt
    const lastSyncAt = typeof rawAt === 'number' && Number.isFinite(rawAt) ? rawAt : 0
    targets[key] = { lastSyncAt, files }
  }
  return JSON.stringify({ version: 1, targets }, null, 2) + '\n'
}

export type SyncTargetKind = 'webdav' | 's3' | 'sftp'

/**
 * 计算 state 里某个同步目标的 key（契约 §2.4）：
 * - webdav: `webdav:${url}`（url 去首尾空白后原样；不自动改写路径/尾斜杠）
 * - s3:     `s3:${endpoint}|${bucket}|${prefix}`（endpoint 去尾部 `/`；prefix 默认 `bastion-sync`、去首尾 `/`）
 * - sftp:   `sftp:${profile}|${remoteDir}`（remoteDir 去尾部 `/`，根 `/` 保留）
 */
export function targetKeyFor(kind: SyncTargetKind, cfg: Record<string, string | undefined>): string {
  const c = cfg ?? {}
  const str = (k: string): string => (typeof c[k] === 'string' ? c[k]!.trim() : '')
  switch (kind) {
    case 'webdav':
      return `webdav:${str('url')}`
    case 's3':
      return `s3:${normalizeS3Endpoint(c.endpoint)}|${str('bucket')}|${normalizeS3Prefix(c.prefix)}`
    case 'sftp':
      return `sftp:${str('profile')}|${normalizeRemoteDir(c.remoteDir)}`
    default: {
      const never: never = kind
      throw new Error(`未知的同步方式：${String(never)}`)
    }
  }
}
