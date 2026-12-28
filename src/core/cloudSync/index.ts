/**
 * 云同步核心统一出口（`src/core/cloudSync`；纯 Node，无 vscode、无反向 import）。
 * 契约：shell_tools/CLOUD-SYNC-0.4.26-CONTRACT.md §2.4 —— 下列名字固定，扩展胶水（src/cloudSync）依赖它。
 *
 *   // 常量与类型
 *   SYNC_ROOT_FILES, SYNC_SETTINGS_FILE, SYNC_DEPLOY_DIR, SYNC_REMOTE_ROOT, SYNC_BACKUP_DIR,
 *   SETTINGS_EXCLUDED_KEYS, SYNC_TOP_LEVEL_FILES,
 *   CloudRemote, CloudLocal, SyncDirection, SyncConflict, SyncResult, SyncTargetState, SyncStateFile,
 *   SyncPlan, SyncPlanAction, SyncOperation, SyncConflictReason,
 *   WebDavConfig, S3Config
 *
 *   // 引擎 / 规划
 *   runCloudSync({ local, remote, state?, direction, stamp?, onProgress? }) → { result, state }
 *   planCloudSync({ localHashes, remoteHashes, stateFiles?, direction }) → SyncPlan
 *
 *   // 状态 / 设置
 *   parseSyncState, serializeSyncState, targetKeyFor, emptySyncState
 *   filterSyncableSettings, parseSettingsSnapshot
 *
 *   // 快照
 *   exportSnapshot(destDir, files, { stamp?, readme? }) → { dir, backedUpOld? }
 *   readSnapshot(pickedDir) → { dir, files }
 *
 *   // 远端
 *   createWebDavRemote(WebDavConfig) / testWebDavConnection(WebDavConfig)
 *   createS3Remote(S3Config) / testS3Connection(S3Config)
 *
 * 语义备注（实现与契约对齐）：
 * - `SyncResult.skipped` = 未改动项（两边已一致 + 冲突 + 仅残留在 state 的陈旧条目）；失败项只进 `errors`。
 * - both 的首次/新文件（state 里没有该 rel）：仅本机有 → 上传；仅远端有 → 下载；两边都有且相同 → 一致并记 state；
 *   两边都有且不同 → `'first-sync'` 冲突。删除传播与 `'delete-vs-change'` 只适用于 state 里有该 rel 的情况：
 *   一边缺失且另一边 == state → 先备份再删；一边缺失且另一边 != state → `'delete-vs-change'` 冲突（保持旧 state）。
 *   两边都有且不同、state 有但都变/都没变却不同 → `'both-changed'` 冲突（保持旧 state）。
 * - 冲突一律跳过、两边都不动、不自动合并；upload/download 镜像不产生冲突。
 * - 引擎对 local/remote 的 list 结果再做一次白名单过滤（只认 6 个根文件 + settings.json + deploy-tasks/*.json(c)），
 *   防止任何非同步文件被上传/下载/删除。
 * - 备份 stamp：不传 `stamp` 时 `YYYYMMDD-HHmmss`，同一进程同一秒重复自动 `-2`/`-3`…；显式传入则原样使用。
 * - `lastSyncAt`：无 errors 时更新为当前时间；有 errors 时保持旧值（旧值无则 0）。
 */
export * from './types'
export * from './util'
export * from './plan'
export * from './engine'
export * from './settings'
export * from './state'
export * from './snapshot'
export * from './http'
export * from './webdav'
export * from './s3'
