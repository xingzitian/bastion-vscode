/**
 * 云同步引擎：调用纯规划 `planCloudSync`，然后按计划做 I/O。
 *
 * 关键保证（契约 §2.2）：
 * - 覆盖/删除前必须备份：upload 覆盖先 remote.putBackup；upload 删远端先 remote.putBackup；
 *   download 覆盖先 local.backup；download 删本机先 local.backup；both 同理（按动作目标侧）。
 * - 备份失败 → 不覆盖/不删除那一项，记入 errors 并继续其它文件。
 * - 文件内容一律 sha256（hex）；state 只在成功项更新；冲突保持旧 state；删除成功后从 state 移除；
 *   失败项回退为旧 state。
 * - both 里「state 没有该 rel」的首次/新文件（契约 §2.2 修订）：仅本机有 → 上传；仅远端有 → 下载
 *   （目标侧无旧值，不备份、不冲突）；两边都有且相同 → 一致并记 state；两边都有且不同 → `first-sync` 冲突。
 *   删除传播与 `delete-vs-change` 只针对 state 里有该 rel 的情况（一边缺失且另一边 == state → 先备份再删；
 *   另一边 != state → 冲突保持旧 state）。所以新电脑本机为空时直接点「双向同步」会把远端文件拉下来。
 * - 只处理白名单文件（对 local/remote 的 list 结果再做一次白名单过滤，防止误传非同步文件）。
 * - 不做自动合并、不静默丢任何一边（冲突跳过 + 覆盖/删除前备份）。
 */
import { planCloudSync } from './plan'
import {
  isSyncRelPath,
  type CloudLocal,
  type CloudRemote,
  type SyncDirection,
  type SyncResult,
  type SyncTargetState
} from './types'
import { errorMessage, nextBackupStamp, sha256Hex } from './util'

export interface RunCloudSyncOptions {
  local: CloudLocal
  remote: CloudRemote
  /** 这个 target 上次成功同步后的状态（`SyncTargetState`）；首次不传或 `{lastSyncAt:0,files:{}}` */
  state?: SyncTargetState
  direction: SyncDirection
  /**
   * 备份 stamp（`YYYYMMDD-HHmmss`）。不传 = 本地当前时间，同一进程同一秒重复自动 `-2`/`-3`…；
   * 显式传入则原样使用（调用方负责不与已有备份目录冲突）。
   */
  stamp?: string
  onProgress?: (msg: string) => void
}

export interface RunCloudSyncResult {
  result: SyncResult
  state: SyncTargetState
}

function filterSyncFiles(files: Record<string, Buffer>): Record<string, Buffer> {
  const out: Record<string, Buffer> = {}
  for (const rel of Object.keys(files ?? {}).sort()) {
    if (!isSyncRelPath(rel)) continue
    const buf = files[rel]
    if (!Buffer.isBuffer(buf)) continue
    out[rel] = buf
  }
  return out
}

function hasOwn(map: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key)
}

/**
 * 执行一次同步。
 *
 * 注意：`local.list()` / `remote.list()` 失败（例如认证失败、连不上、桶不存在）会**抛出**可读错误，
 * 由调用方（UI）提示；进入逐文件阶段后的单文件失败（含备份失败）不抛出，记入 `result.errors` 并继续。
 */
export async function runCloudSync(opts: RunCloudSyncOptions): Promise<RunCloudSyncResult> {
  const { local, remote, direction } = opts
  const prevFiles: Record<string, string> = { ...(opts.state?.files ?? {}) }
  const prevLastSyncAt =
    typeof opts.state?.lastSyncAt === 'number' && Number.isFinite(opts.state.lastSyncAt) ? opts.state.lastSyncAt : 0

  // 备份 stamp 在开始前定好：本次所有 putBackup / local.backup 用同一个（结果里返回给 UI 显示备份位置）
  const stamp = nextBackupStamp(opts.stamp)
  const progress = (msg: string): void => {
    try {
      opts.onProgress?.(msg)
    } catch {
      // 进度回调自己的异常不影响同步
    }
  }

  progress('读取本机同步文件…')
  const localFiles = filterSyncFiles(await local.list())
  progress('读取远端同步文件…')
  const remoteFiles = filterSyncFiles(await remote.list())

  const localHashes: Record<string, string> = {}
  for (const rel of Object.keys(localFiles)) localHashes[rel] = sha256Hex(localFiles[rel])
  const remoteHashes: Record<string, string> = {}
  for (const rel of Object.keys(remoteFiles)) remoteHashes[rel] = sha256Hex(remoteFiles[rel])

  const plan = planCloudSync({ localHashes, remoteHashes, stateFiles: prevFiles, direction })

  // 先假设全部动作成功；单项失败时回退该 rel 的 state
  const nextFiles: Record<string, string> = { ...plan.nextFiles }
  const result: SyncResult = {
    uploaded: [],
    downloaded: [],
    deletedLocal: [],
    deletedRemote: [],
    skipped: [...plan.skipped],
    conflicts: plan.conflicts.map((c) => ({ ...c })),
    errors: [],
    backupStamp: stamp
  }

  const fail = (rel: string, e: unknown): void => {
    const message = errorMessage(e)
    result.errors.push({ relPath: rel, message })
    if (hasOwn(prevFiles, rel)) nextFiles[rel] = prevFiles[rel]
    else delete nextFiles[rel]
    progress(`失败：${rel}（${message}）`)
  }

  for (const action of plan.actions) {
    const rel = action.relPath
    try {
      switch (action.op) {
        case 'upload': {
          // 本机 → 远端
          const data = localFiles[rel]
          if (!data) throw new Error('本机文件在同步过程中消失，已跳过上传')
          if (action.backup) {
            const old = remoteFiles[rel]
            if (!old) throw new Error('远端旧文件在同步过程中消失，已放弃覆盖（未备份前不覆盖）')
            progress(`备份远端旧版本：${rel}`)
            await remote.putBackup(rel, old, stamp)
          }
          progress(`上传：${rel}`)
          await remote.put(rel, data)
          result.uploaded.push(rel)
          break
        }
        case 'download': {
          // 远端 → 本机
          const data = remoteFiles[rel]
          if (!data) throw new Error('远端文件在同步过程中消失，已跳过下载')
          if (action.backup) {
            const old = localFiles[rel]
            if (!old) throw new Error('本机旧文件在同步过程中消失，已放弃覆盖（未备份前不覆盖）')
            progress(`备份本机旧版本：${rel}`)
            await local.backup(rel, old, stamp)
          }
          progress(`下载：${rel}`)
          await local.put(rel, data)
          result.downloaded.push(rel)
          break
        }
        case 'delete-remote': {
          const old = remoteFiles[rel]
          if (!old) throw new Error('远端文件在同步过程中消失，已放弃删除')
          progress(`备份远端旧版本：${rel}`)
          await remote.putBackup(rel, old, stamp)
          progress(`删除远端：${rel}`)
          await remote.del(rel)
          result.deletedRemote.push(rel)
          break
        }
        case 'delete-local': {
          const old = localFiles[rel]
          if (!old) throw new Error('本机文件在同步过程中消失，已放弃删除')
          progress(`备份本机旧版本：${rel}`)
          await local.backup(rel, old, stamp)
          progress(`删除本机：${rel}`)
          await local.del(rel)
          result.deletedLocal.push(rel)
          break
        }
        default: {
          // 穷尽检查；理论上到不了这里
          const never: never = action.op
          throw new Error(`未知的同步动作：${String(never)}`)
        }
      }
    } catch (e) {
      fail(rel, e)
    }
  }

  // 有 errors 时保留旧的 lastSyncAt（这轮不算一次完整成功的同步）；仅冲突/无错误时更新时间戳
  const state: SyncTargetState = {
    lastSyncAt: result.errors.length > 0 ? prevLastSyncAt : Date.now(),
    files: nextFiles
  }
  return { result, state }
}
