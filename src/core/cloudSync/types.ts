/**
 * 云同步核心：常量 / 类型 / 白名单判定。
 *
 * 纯 Node（无 vscode、无反向 import）—— 扩展胶水（src/cloudSync）与 CLI 都可复用。
 * 契约：shell_tools/CLOUD-SYNC-0.4.26-CONTRACT.md §1、§2.4。
 *
 * 只同步「我们创建的东西」的原样 JSON 文件 + 一份虚拟 settings.json：
 * 不传任何密码 / 凭据 / token / 日志 / 历史 / 报告。
 */

/** 根目录白名单（会同步的共享目录文件；原样字节） */
export const SYNC_ROOT_FILES: readonly string[] = [
  'profiles.jsonc',
  'habits.jsonc',
  'dangerRules.jsonc',
  'menuHints.jsonc',
  'quickCommands.jsonc',
  'forwardRules.jsonc'
]

/** 虚拟文件：由 VS Code 设置生成的扁平 `{ "bastion.xxx": 值 }`（不在共享目录落盘） */
export const SYNC_SETTINGS_FILE = 'settings.json'

/** 部署任务目录（只文件名，不递归子目录；`*.jsonc` / `*.json`） */
export const SYNC_DEPLOY_DIR = 'deploy-tasks'

/** 各方式同步根目录名（WebDAV/S3/手动快照；SFTP 的远端目录就是根） */
export const SYNC_REMOTE_ROOT = 'bastion-sync'

/** 备份目录名：`<root>/backup/<stamp>/<rel>`（list() 必须忽略） */
export const SYNC_BACKUP_DIR = 'backup'

/** 本机相关、不参与同步的 4 个设置项 */
export const SETTINGS_EXCLUDED_KEYS: readonly string[] = [
  'bastion.downloadDir',
  'bastion.proxy',
  'bastion.sshConfigPath',
  'bastion.mcpPort'
]

/** 根目录下参与同步的全部文件名：6 个白名单 + 虚拟 settings.json */
export const SYNC_TOP_LEVEL_FILES: readonly string[] = [...SYNC_ROOT_FILES, SYNC_SETTINGS_FILE]

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key)
}

/**
 * 安全的相对路径（与平台无关，用 `/` 分段）：非空、非绝对、不含 `..`/`.`/空段、不含 `\` 或 NUL。
 * 用于 state 校验 / 备份路径防穿越。注意：它只保证「不越界」，不等于白名单。
 */
export function isSafeRelPath(rel: unknown): rel is string {
  if (typeof rel !== 'string') return false
  if (rel.length === 0 || rel.length > 512) return false
  if (rel.includes('\\') || rel.includes('\0')) return false
  if (rel.startsWith('/')) return false
  if (/^[A-Za-z]:/.test(rel)) return false
  const segs = rel.split('/')
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return false
  }
  return true
}

/** deploy-tasks 下的文件名是否合法：单段文件名、`*.jsonc` 或 `*.json` */
export function isDeployTaskFileName(name: unknown): name is string {
  if (typeof name !== 'string' || !name) return false
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false
  if (name === '.' || name === '..') return false
  return /\.jsonc?$/i.test(name)
}

/** 是否一个参与同步的 relPath（6 个根文件 / settings.json / deploy-tasks/<name>.json(c)） */
export function isSyncRelPath(rel: unknown): rel is string {
  if (!isSafeRelPath(rel)) return false
  if (SYNC_TOP_LEVEL_FILES.includes(rel)) return true
  const segs = rel.split('/')
  if (segs.length === 2 && segs[0] === SYNC_DEPLOY_DIR) return isDeployTaskFileName(segs[1])
  return false
}

/** 是否 deploy-tasks/<name>.json(c) 形式 */
export function isDeployTaskRelPath(rel: unknown): rel is string {
  if (!isSafeRelPath(rel)) return false
  const segs = rel.split('/')
  return segs.length === 2 && segs[0] === SYNC_DEPLOY_DIR && isDeployTaskFileName(segs[1])
}

/** 远端抽象（WebDAV / S3 / SFTP……） */
export interface CloudRemote {
  /** 列出同步文件（根白名单 + deploy-tasks/*；忽略 backup/；返回 relPath -> 内容） */
  list(): Promise<Record<string, Buffer>>
  /** 写文件（自动建父目录；尽量原子；覆盖旧值由引擎负责先 putBackup） */
  put(relPath: string, data: Buffer): Promise<void>
  /** 删除（不存在不报错） */
  del(relPath: string): Promise<void>
  /** 把旧内容备份到远端 <root>/backup/<stamp>/<relPath>（自动建目录） */
  putBackup(relPath: string, data: Buffer, stamp: string): Promise<void>
}

/** 本机抽象（共享目录 + VS Code 设置；由扩展胶水实现） */
export interface CloudLocal {
  list(): Promise<Record<string, Buffer>>
  put(relPath: string, data: Buffer): Promise<void>
  del(relPath: string): Promise<void>
  backup(relPath: string, data: Buffer, stamp: string): Promise<void>
}

export type SyncDirection = 'upload' | 'download' | 'both'

export type SyncConflictReason = 'both-changed' | 'first-sync' | 'delete-vs-change'

export interface SyncConflict {
  relPath: string
  /**
   * 冲突原因（只出现在 both；upload/download 镜像不产生冲突）：
   * - `first-sync`：state 里没有该 rel（首次/新文件），两边都有且内容不同 → 不猜，跳过；
   *   注意：state 无该 rel 时「仅一边存在」不算冲突 —— 仅本机有 → 上传，仅远端有 → 下载（见 SyncPlanAction）。
   * - `both-changed`：state 有该 rel，两边都有且不同，且两边都改过（或两边都没变却与 state 不同——异常）；
   * - `delete-vs-change`：state 有该 rel，一边缺失、另一边 != state（删除 vs 修改）；另一边 == state 则是删除传播（先备份再删）。
   */
  reason: SyncConflictReason
}

export interface SyncResult {
  uploaded: string[]
  downloaded: string[]
  deletedLocal: string[]
  deletedRemote: string[]
  /** 未改动项：两边已一致（unchanged）+ 冲突项 + 仅残留在 state 里的陈旧条目（失败项只进 errors，不算 skipped） */
  skipped: string[]
  conflicts: SyncConflict[]
  errors: Array<{ relPath: string; message: string }>
  /** 本次备份实际使用的 stamp（`YYYYMMDD-HHmmss`，同秒重复自动 `-2`/`-3`…） */
  backupStamp: string
}

/** 单个 target 的上次同步状态：files = 上次成功同步后两侧一致的 `{ rel: sha256 }` */
export interface SyncTargetState {
  lastSyncAt: number
  files: Record<string, string>
}

/** 本机 state 文件：`{ version: 1, targets: { [targetKey]: { lastSyncAt, files } } }` */
export interface SyncStateFile {
  version: 1
  targets: Record<string, SyncTargetState>
}

export type SyncOperation = 'upload' | 'download' | 'delete-remote' | 'delete-local'

/** 计划里的单个动作（纯数据；engine 负责 I/O 与备份） */
export interface SyncPlanAction {
  relPath: string
  op: SyncOperation
  /** 覆盖/删除前，目标侧旧内容是否需要先备份（上传看远端是否已有；下载看本机是否已有；删除恒为 true） */
  backup: boolean
  /** 成功后 state.files[relPath] 的新值；null = 从 state 移除 */
  nextHash: string | null
  /** 覆盖/删除前目标侧的旧 hash（backup=true 时必有） */
  prevHash?: string
}

/** `planCloudSync` 的纯规划结果（不碰 I/O） */
export interface SyncPlan {
  direction: SyncDirection
  /** 需要执行的动作（按 relPath 升序；同一 rel 最多一个动作） */
  actions: SyncPlanAction[]
  /** 两边都存在且 hash 相同 → 无需操作 */
  unchanged: string[]
  /** 未改动项：unchanged + conflicts + 仅 state 里残留的陈旧条目 */
  skipped: string[]
  conflicts: SyncConflict[]
  /**
   * 假设所有 action 都成功执行后 state.files 的值（纯规划结果）。
   * engine 对执行失败的 action 会把该项回退成旧 state；冲突项保持旧 state。
   * 注：both 的 first-sync 冲突没有旧 state → 不写入；delete-vs-change 冲突有旧 state → 保留旧值。
   */
  nextFiles: Record<string, string>
}
