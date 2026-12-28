/**
 * 云同步：把「保存的配置 + SecretStorage + 本机文件 + 核心引擎 + state 落盘」串起来。
 *
 * 这里导出的 `runMethodSync(ctx, method, direction)` 不弹任何窗口，e2e/单测可直接调用；
 * 界面层（ui.ts）负责确认弹窗、进度、结果汇总与冲突后的方向选择。
 */

import * as fs from 'fs'
import * as crypto from 'crypto'
import * as vscode from 'vscode'
import {
  runCloudSync as runCoreSync,
  createWebDavRemote,
  createS3Remote,
  planCloudSync,
  type CloudRemote,
  type SyncDirection,
  type SyncPlan,
  type SyncResult,
  type SyncTargetState,
  type SyncConflict
} from '../core/cloudSync'
import { log } from '../log'
import {
  getSavedMethodConfig,
  getS3RuntimeConfig,
  getWebDavPassword,
  getWebDavRuntimeConfig,
  localBackupDir,
  readSyncState,
  targetKeyOfSaved,
  uniqueStamp,
  writeSyncState,
  type AnySavedConfig,
  type SavedS3Config,
  type SavedSftpConfig,
  type SavedWebDavConfig,
  type SyncMethod
} from './config'
import { collectLocalSyncFiles, createLocalCloud, type BastionCloudLocal } from './local'
import { createSftpRemote, type SftpCloudRemote } from './sftp'

export const METHOD_LABEL: Record<SyncMethod, string> = {
  webdav: 'WebDAV',
  s3: 'S3 兼容对象存储',
  sftp: 'SFTP / SSH 服务器'
}

export const DIRECTION_LABEL: Record<SyncDirection, string> = {
  upload: '上传（本机 → 远端）',
  download: '下载（远端 → 本机）',
  both: '双向同步'
}

export interface MethodSyncOutcome {
  method: SyncMethod
  direction: SyncDirection
  result: SyncResult
  /** 同步后写回的 target 状态（本 target 的 state） */
  state: SyncTargetState
  targetKey: string
  /** 本次备份戳（= result.backupStamp；本机/远端备份目录都用它） */
  stamp: string
  /** 本机备份目录（`<sharedDir>/backups/cloud-sync/<stamp>/`） */
  localBackupDir: string
  /** 本机备份目录是否真的生成了（本次有覆盖/删除本机旧文件才会生成） */
  localBackupExists: boolean
  /** 远端备份位置（如本次有覆盖/删除远端旧文件，旧值在这里） */
  remoteBackupLocation: string
  /** settings.json 本次成功应用的设置项数 */
  settingsApplied: number
  settingsErrors: Array<{ key: string; message: string }>
  /** state 文件路径 */
  stateFile: string
  /** 写 state 失败时的可读错误（同步本身已完成） */
  stateError?: string
  config: AnySavedConfig
}

export interface RunMethodSyncOptions {
  stamp?: string
  onProgress?: (msg: string) => void
}

function trimSlashes(s: string): string {
  return s.replace(/\/+$/, '')
}

/** 远端备份位置（给人看的路径，便于手动去远端找旧值） */
export function remoteBackupLocation(method: SyncMethod, cfg: AnySavedConfig, stamp: string): string {
  if (method === 'webdav') {
    const c = cfg as SavedWebDavConfig
    return `${trimSlashes(c.url)}/bastion-sync/backup/${stamp}/`
  }
  if (method === 's3') {
    const c = cfg as SavedS3Config
    return `${trimSlashes(c.endpoint)}/${c.bucket}/${c.prefix || 'bastion-sync'}/backup/${stamp}/`
  }
  const c = cfg as SavedSftpConfig
  return `${trimSlashes(c.remoteDir)}/backup/${stamp}/`
}

/** 当前目标的简短描述（操作菜单 placeholder / 日志用） */
export function describeTarget(method: SyncMethod, cfg: AnySavedConfig): string {
  if (method === 'webdav') {
    const c = cfg as SavedWebDavConfig
    return `WebDAV：${c.url}（用户 ${c.username || '匿名'}）`
  }
  if (method === 's3') {
    const c = cfg as SavedS3Config
    return `S3：${c.endpoint} / ${c.bucket} / 前缀 ${c.prefix || 'bastion-sync'}`
  }
  const c = cfg as SavedSftpConfig
  return `SFTP：${c.profile} → ${c.remoteDir}`
}

/**
 * 执行一次同步（upload / download / both）：
 *   保存的配置 + SecretStorage → 远端 provider（WebDAV/S3/SFTP）→ local provider → 读旧 state →
 *   `runCloudSync` → 写回 state → 返回结果（不弹窗）。
 * SFTP 无论成功失败都会 `end()`（新建连接会被释放；用户已开的连接不动）。
 */
export async function runMethodSync(
  ctx: vscode.ExtensionContext,
  method: SyncMethod,
  direction: SyncDirection,
  opts: RunMethodSyncOptions = {}
): Promise<MethodSyncOutcome> {
  const saved = getSavedMethodConfig(ctx, method) as AnySavedConfig | undefined
  if (!saved) throw new Error(`尚未配置 ${METHOD_LABEL[method]} 同步连接，请先完成配置向导`)

  let remote: CloudRemote | undefined
  let sftpRemote: SftpCloudRemote | undefined
  let local: BastionCloudLocal | undefined
  try {
    if (method === 'webdav') {
      const runtime = await getWebDavRuntimeConfig(ctx)
      const c = runtime
      if (!c) throw new Error('尚未配置 WebDAV 同步连接')
      if (!c.password) {
        const stored = await getWebDavPassword(ctx)
        if (stored === undefined && c.username) {
          throw new Error('未找到已保存的 WebDAV 密码（可能被清除或系统钥匙串不可用）；请选「修改连接设置」重新填写密码')
        }
      }
      remote = createWebDavRemote({ url: c.url, username: c.username, password: c.password, ...(c.insecureTls ? { insecureTls: true } : {}) })
    } else if (method === 's3') {
      const c = await getS3RuntimeConfig(ctx)
      if (!c) throw new Error('尚未配置 S3 兼容对象存储同步连接')
      if (!c.secretAccessKey && c.accessKeyId) {
        throw new Error('未找到已保存的 S3 Secret Access Key（可能被清除或系统钥匙串不可用）；请选「修改连接设置」重新填写')
      }
      remote = createS3Remote({
        endpoint: c.endpoint,
        region: c.region,
        bucket: c.bucket,
        prefix: c.prefix,
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        ...(typeof c.pathStyle === 'boolean' ? { pathStyle: c.pathStyle } : {})
      })
    } else {
      const c = saved as SavedSftpConfig
      sftpRemote = createSftpRemote(ctx, { profile: c.profile, remoteDir: c.remoteDir })
      remote = sftpRemote
    }

    local = createLocalCloud(ctx)
    const targetKey = targetKeyOfSaved(method, saved)
    const st = readSyncState(ctx)
    const prev = st.targets[targetKey]
    const stamp = opts.stamp ?? uniqueStamp()
    const targetDesc = describeTarget(method, saved)
    log(`云同步开始：${DIRECTION_LABEL[direction]}｜${targetDesc}｜${prev ? '有历史状态' : '首次同步（无 state）'}`)
    opts.onProgress?.(`${DIRECTION_LABEL[direction]}：${targetDesc}`)

    const { result, state: nextState } = await runCoreSync({
      local,
      remote,
      state: prev,
      direction,
      stamp,
      onProgress: opts.onProgress
    })
    const actualStamp = result.backupStamp || stamp
    log(
      `云同步完成：${METHOD_LABEL[method]} ${DIRECTION_LABEL[direction]}｜上传 ${result.uploaded.length}、下载 ${result.downloaded.length}、` +
        `删除远端 ${result.deletedRemote.length}、删除本机 ${result.deletedLocal.length}、跳过 ${result.skipped.length}、` +
        `冲突 ${result.conflicts.length}、错误 ${result.errors.length}｜备份戳 ${actualStamp}`
    )
    if (result.errors.length > 0) {
      for (const er of result.errors) log(`云同步错误：${er.relPath}：${er.message}`)
    }
    if (result.conflicts.length > 0) {
      log(`云同步冲突（本次未改动）：${result.conflicts.map((c) => `${c.relPath}（${c.reason}）`).join('、')}`)
    }
    if (local.settingsApplied > 0 || local.settingsErrors.length > 0) {
      log(`设置应用：成功 ${local.settingsApplied} 项${local.settingsErrors.length ? `，失败 ${local.settingsErrors.length} 项` : ''}`)
    }

    // 写回 state：冲突/失败文件由引擎保持旧值；成功项更新。写失败不影响本次同步，但要让用户知道。
    let stateError: string | undefined
    try {
      const cur = readSyncState(ctx)
      cur.targets[targetKey] = nextState
      writeSyncState(ctx, cur)
    } catch (e) {
      stateError = (e as Error).message
      log(`写入云同步状态失败：${stateError}`)
    }

    const bdir = localBackupDir(actualStamp)
    return {
      method,
      direction,
      result,
      state: nextState,
      targetKey,
      stamp: actualStamp,
      localBackupDir: bdir,
      localBackupExists: fs.existsSync(bdir),
      remoteBackupLocation: remoteBackupLocation(method, saved, actualStamp),
      settingsApplied: local.settingsApplied,
      settingsErrors: local.settingsErrors.slice(),
      stateFile: `${ctx.globalStorageUri.fsPath}/cloud-sync-state.json`,
      stateError,
      config: saved
    }
  } finally {
    if (sftpRemote) {
      try {
        await sftpRemote.end()
      } catch (e) {
        log(`结束 SFTP 同步连接失败：${(e as Error).message}`)
      }
    }
  }
}

// ───────────────────────── 结果文案 ─────────────────────────

export function conflictReasonLabel(reason: SyncConflict['reason']): string {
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

export function formatConflictList(conflicts: SyncConflict[]): string {
  return conflicts.map((c) => `${c.relPath}（${conflictReasonLabel(c.reason)}）`).join('、')
}

function listBrief(items: string[], max = 20): string {
  if (items.length === 0) return '无'
  const shown = items.slice(0, max).join('、')
  return items.length > max ? `${shown} 等 ${items.length} 个` : shown
}

export interface SyncSummary {
  /** 给 info/warning 的主文案（含数量、备份位置） */
  text: string
  /** 详细信息（文件清单、设置、错误详情） */
  details: string
  hasErrors: boolean
  hasConflicts: boolean
}

/** 把一次同步结果拼成人能看懂的中文汇总（info/warning 弹窗 + 日志用） */
export function formatSyncSummary(o: MethodSyncOutcome): SyncSummary {
  const r = o.result
  const dirLabel = o.direction === 'both' ? '双向同步' : o.direction === 'upload' ? '上传' : '下载'
  const head =
    `${METHOD_LABEL[o.method]} ${dirLabel}完成：上传 ${r.uploaded.length} 个、下载 ${r.downloaded.length} 个、` +
    `删除远端 ${r.deletedRemote.length} 个、删除本机 ${r.deletedLocal.length} 个、未变/跳过 ${r.skipped.length} 个` +
    `${r.conflicts.length ? `、冲突 ${r.conflicts.length} 个` : ''}${r.errors.length ? `、错误 ${r.errors.length} 个` : ''}。`
  const lines: string[] = []
  if (r.uploaded.length) lines.push(`上传：${listBrief(r.uploaded)}`)
  if (r.downloaded.length) lines.push(`下载：${listBrief(r.downloaded)}`)
  if (r.deletedRemote.length) lines.push(`删除远端：${listBrief(r.deletedRemote)}`)
  if (r.deletedLocal.length) lines.push(`删除本机：${listBrief(r.deletedLocal)}`)
  if (r.conflicts.length) lines.push(`冲突（本次未改动，两边保持原样）：${formatConflictList(r.conflicts)}`)
  if (o.settingsApplied > 0) lines.push(`VS Code 设置：已应用 ${o.settingsApplied} 项（写入用户 Global 设置）`)
  if (o.settingsErrors.length) lines.push(`VS Code 设置失败：${o.settingsErrors.map((e) => `${e.key}（${e.message}）`).join('、')}`)
  if (r.errors.length) {
    lines.push(`错误：\n${r.errors.map((e) => `  • ${e.relPath}：${e.message}`).join('\n')}`)
  }
  lines.push(
    `备份戳 ${o.stamp}：本机备份（如有覆盖/删除本机旧文件）${o.localBackupDir}${o.localBackupExists ? '（本次已生成）' : '（本次未产生）'}；` +
      `远端备份（如有覆盖/删除远端旧文件）${o.remoteBackupLocation}`
  )
  lines.push(`同步状态文件：${o.stateFile}`)
  if (o.stateError) lines.push(`⚠ 同步状态写入失败（下次可能重复提示）：${o.stateError}`)
  const details = lines.join('\n')
  const text = `${head}\n${details}`
  return { text, details, hasErrors: r.errors.length > 0 || !!o.stateError, hasConflicts: r.conflicts.length > 0 }
}

/** 冲突弹窗后的选择 */
export type ConflictChoice = 'upload' | 'download' | 'skip'

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

/**
 * 双向同步前的只读预检：列两侧 + 算 hash + `planCloudSync`，用来在真正执行前把「将删除哪些文件」
 * 列给用户确认（契约 §4.4：双向有删除计划时先 modal 确认）。不写任何文件、不改 state。
 * SFTP 预检连接会在结束时关闭/释放。
 */
export async function planBothSync(ctx: vscode.ExtensionContext, method: SyncMethod): Promise<{ plan: SyncPlan; targetKey: string }> {
  const saved = getSavedMethodConfig(ctx, method) as AnySavedConfig | undefined
  if (!saved) throw new Error(`尚未配置 ${METHOD_LABEL[method]} 同步连接，请先完成配置向导`)
  let remote: CloudRemote | undefined
  let sftpRemote: SftpCloudRemote | undefined
  try {
    if (method === 'webdav') {
      const c = await getWebDavRuntimeConfig(ctx)
      if (!c) throw new Error('尚未配置 WebDAV 同步连接')
      remote = createWebDavRemote({ url: c.url, username: c.username, password: c.password, ...(c.insecureTls ? { insecureTls: true } : {}) })
    } else if (method === 's3') {
      const c = await getS3RuntimeConfig(ctx)
      if (!c) throw new Error('尚未配置 S3 兼容对象存储同步连接')
      remote = createS3Remote({
        endpoint: c.endpoint,
        region: c.region,
        bucket: c.bucket,
        prefix: c.prefix,
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        ...(typeof c.pathStyle === 'boolean' ? { pathStyle: c.pathStyle } : {})
      })
    } else {
      const c = saved as SavedSftpConfig
      sftpRemote = createSftpRemote(ctx, { profile: c.profile, remoteDir: c.remoteDir })
      remote = sftpRemote
    }
    const localFiles = await collectLocalSyncFiles(ctx)
    const remoteFiles = await remote.list()
    const localHashes: Record<string, string> = {}
    for (const [rel, buf] of Object.entries(localFiles)) localHashes[rel] = sha256Hex(buf)
    const remoteHashes: Record<string, string> = {}
    for (const [rel, buf] of Object.entries(remoteFiles)) remoteHashes[rel] = sha256Hex(buf)
    const targetKey = targetKeyOfSaved(method, saved)
    const prev = readSyncState(ctx).targets[targetKey]?.files
    const plan = planCloudSync({ localHashes, remoteHashes, stateFiles: prev, direction: 'both' })
    return { plan, targetKey }
  } finally {
    if (sftpRemote) {
      try {
        await sftpRemote.end()
      } catch (e) {
        log(`结束 SFTP 预检连接失败：${(e as Error).message}`)
      }
    }
  }
}
