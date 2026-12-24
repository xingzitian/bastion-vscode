/**
 * 传输历史（纯 Node，不 import vscode）—— 扩展 / CLI / 桌面共用的那一份。
 *
 * 文件：`<共享目录>/transferHistory.jsonc`（共享目录 = `core/config` 的 `configDir()`，
 * 即 `~/.bastionshell`；`BASTIONSHELL_SHARED_DIR` 可覆盖）。
 *
 * 为什么下沉到 core（0.4.23，桌面 0.9.8 对齐）：
 *   - 以前只有 VS Code 扩展 `src/transfer.ts` 会写这份历史，桌面/CLI 的传输（SFTP 上传、
 *     bastion_push/write/read/pull）完全不进历史 —— 桌面「传输历史」面板永远是空的。
 *   - 现在记录/读取/清空只有这一份实现；扩展 `transfer.ts` 只保留状态栏、树视图与 zmodem 进度。
 *
 * 格式与扩展 0.4.19 完全兼容：
 *   - JSON 数组（最新在最前），文件顶部带中文说明注释（`TRANSFER_HEADER`）；
 *   - 字段：id / direction / name / bytesSent / bytesTotal / localPath / remotePath /
 *     retryPaths / ok / error / startedAt / endedAt / speed / method / note；
 *   - 0.4.23 起可多一个 `profile`（记录来自哪个档案；旧记录没有这个字段，读取照常）；
 *   - 上限 200 条；坏文件备份为 `.bak` 后按空历史处理；
 *   - 旧版 `.json` 文件（如果存在）自动迁移为 `.jsonc`（`core/config.migrateJsonExtension`）。
 *
 * 记录规则（与扩展 0.4.19 逐条一致，见 `recordSftpOutcome`）：
 *   - `bastion_write` / `bastion_read` 的临时文件（`bastion-write-*` / `bastion-read-*`）
 *     用完即删：**不记 localPath、不给 retryPaths**，只留备注说明是 AI 写入/读取；
 *   - `bastion_push`（真实本地文件）失败且源文件还在 → 记 `localPath` + `retryPaths`（可重试）；
 *   - 下载（`pull` / `read`）不给 retryPaths（重试需要远端原始命令，不做）；
 *   - SFTP 通道打不开（`unsupported`，pushPath 会回退 rz）**不记**，避免一次上传两条。
 */

import * as path from 'node:path'
import { configDir, migrateJsonExtension, readJsonFile, writeJsonFile } from './config'

/** 历史条数上限：只保留最近这些条，避免文件无限长 */
export const MAX_HISTORY = 200
/** 进度/平均速率样本太短（< 400ms）不记 speed —— 小文件秒传的「0 B/s」没有意义 */
export const MIN_SPEED_SAMPLE_MS = 400

/** 共享目录下的文件名 */
export const TRANSFER_FILE = 'transferHistory.jsonc'
/** 早期只用过 `.json` 的名字（防旧数据丢失；现在默认就是 `.jsonc`） */
export const LEGACY_TRANSFER_FILE = 'transferHistory.json'

export const TRANSFER_HEADER = [
  '// ============================================================',
  '// BastionShell 传输历史',
  '// ------------------------------------------------------------',
  '// 这个文件由 BastionShell 自动维护（每次上传/下载结束后写入一条），',
  '// 扩展 / 命令行 / 桌面版共用同一份；一般不用手改；删掉整个文件等于清空历史。',
  '// ------------------------------------------------------------',
  '// 字段说明：',
  '//   direction  "send"=上传  "receive"=下载',
  '//   name       文件名',
  '//   bytesSent  实际传输字节数',
  '//   bytesTotal 文件总字节数',
  '//   localPath  本地路径（上传是源文件，下载是落盘位置；AI 写入/读取的临时文件不记）',
  '//   remotePath 远端路径（SFTP 会记；旧记录可能没有）',
  '//   method     通道：sftp / rz / sz（旧记录没有这个字段 = zmodem）',
  '//   profile    档案名（0.4.23 起记录；旧记录可能没有）',
  '//   note       备注（AI 写入/读取、跳过同大小文件等）',
  '//   ok         true=成功 false=失败',
  '//   error      失败原因（成功时没有这个字段）',
  '//   startedAt / endedAt  起止时间（毫秒时间戳）',
  '//   speed      平均速率（字节/秒）',
  '// ============================================================'
].join('\n')

export interface TransferRecord {
  id: string
  direction: 'send' | 'receive'
  name: string
  bytesSent: number
  bytesTotal: number
  /** 本地文件绝对路径：上传是源文件，下载是落盘目标（AI 写入/读取的临时文件不记） */
  localPath?: string
  /** 远端文件绝对路径（SFTP 传输会记；zmodem 的旧记录可能没有） */
  remotePath?: string
  /** 上传用：要重试就把这批文件再传一次（只有本地源文件还在的才给） */
  retryPaths?: string[]
  ok: boolean | null
  error?: string
  startedAt: number
  endedAt?: number
  /** 平均速率（字节/秒） */
  speed?: number
  /** 走哪条通道：sftp / rz / sz（旧版只记 zmodem 的记录没有这个字段） */
  method?: 'sftp' | 'rz' | 'sz'
  /** 来自哪个连接档案（0.4.23 起记录；扩展 zmodem 旧记录没有） */
  profile?: string
  /** 备注（例如「AI 写入：本机无源文件」「远端已有同大小文件，跳过」） */
  note?: string
}

/**
 * 写一条历史用的输入（比 `TransferRecord` 宽松：id/大小/时间可省，由这里补齐）。
 * `ok` 允许 null 是为了兼容类型；真正落盘的完成记录都是 true/false。
 */
export interface TransferHistoryEntry {
  id?: string
  direction: 'send' | 'receive'
  name: string
  ok: boolean | null
  /** 已传字节（`bytes` 是别名，SFTP 输入用） */
  bytesSent?: number
  bytes?: number
  bytesTotal?: number
  localPath?: string
  remotePath?: string
  retryPaths?: string[]
  error?: string
  note?: string
  method?: 'sftp' | 'rz' | 'sz'
  profile?: string
  startedAt?: number
  endedAt?: number
  /** 显式给平均速率（传 0 / undefined 表示按 bytesSent 与耗时自动算） */
  speed?: number
}

/**
 * 一次 SFTP 传输的结果（`recordSftpOutcome` 的输入）—— 宿主（扩展终端 / AI 桥 / CLI / 界面后端）
 * 只需要把 sftpPut / sftpGet 的结果套进来，记录规则（临时文件、重试路径、备注）统一在这里。
 */
export interface SftpOutcomeInput {
  /** 档案名（桌面历史面板展示用；取不到可不传） */
  profile?: string
  direction: 'send' | 'receive'
  /** 本机路径：上传是源文件；下载是落盘目标。AI 临时目录会被自动识别并隐藏 */
  localPath?: string
  remotePath?: string
  bytes?: number
  ok: boolean
  error?: string
  /** 远端已有同大小文件、没重传（会自动加备注） */
  skipped?: boolean
  /** 额外备注（例如「断点续传」） */
  note?: string
  /** 显式给重试路径（不传则按 0.4.19 规则自动推导） */
  retryPaths?: string[]
  startedAt?: number
  endedAt?: number
}

// ───────────────────────── 路径 / 迁移 ─────────────────────────

/** 传输历史文件的绝对路径（`<共享目录>/transferHistory.jsonc`） */
export function transferHistoryPath(): string {
  return path.join(configDir(), TRANSFER_FILE)
}

/**
 * 旧 `.json` → `.jsonc` 一次性迁移（不破坏原数据；失败只记日志，不影响读取）。
 * `migrateJsonExtension` 自己会先判断「新文件在不在 / 旧文件有没有」，所以每次读都调也只是一次
 * `existsSync` 的成本 —— 不做进程内布尔缓存，避免「第一次读之后才出现的旧文件」永远迁不过来。
 */
function ensureMigrated(): void {
  try {
    migrateJsonExtension(TRANSFER_FILE, LEGACY_TRANSFER_FILE, TRANSFER_HEADER)
  } catch {
    /* migrateJsonExtension 自己会记日志；这里不让迁移失败拖垮读取 */
  }
}

// ───────────────────────── 读 / 写 / 清空 ─────────────────────────

function isTransferRecordList(v: unknown): v is TransferRecord[] {
  return Array.isArray(v) && v.every((x) => !!x && typeof x === 'object' && typeof (x as TransferRecord).name === 'string')
}

/**
 * 读全部传输历史（最新在前）。
 *
 * 每次调用都读盘：扩展/CLI/桌面三个进程可能同时写同一份文件，进程内缓存会看到旧数据
 * （读 200 条 JSON 的开销可以忽略）。文件不存在 → `[]`；坏文件 → 备份 `.bak` 后 `[]`
 * （沿用 `core/config.readJsonFile` 的既有语义）。
 */
export function readTransferHistory(): TransferRecord[] {
  ensureMigrated()
  return readJsonFile<TransferRecord[]>(TRANSFER_FILE, [], isTransferRecordList)
}

function persist(list: TransferRecord[]): void {
  try {
    writeJsonFile(TRANSFER_FILE, list, TRANSFER_HEADER)
  } catch {
    /* writeJsonFile 已通过 coreLog 记日志；传输本身不该因为历史写失败而报错 */
  }
}

/** 清空传输历史（写回 `[]`，保留说明头） */
export function clearTransferHistory(): void {
  ensureMigrated()
  persist([])
  notifyChange()
}

/** 语义化别名：清空的是历史 *文件*（扩展 `transfer.ts` 的 `clearTransferHistory` 还负责清状态栏） */
export const clearTransferHistoryFile = clearTransferHistory

/**
 * 追加一条传输记录（最新在前），超过 `MAX_HISTORY` 截断；返回落盘的那条记录。
 *
 * 写盘失败不抛错（只记日志）—— 记录历史是副作用，不能让一次已经成功的传输变成失败。
 * 用同步读改写：单进程内没有竞态；跨进程同一时刻写两条历史极罕见（最多丢一条），
 * 比引入锁文件/重试简单可靠。
 */
export function recordTransferHistory(entry: TransferHistoryEntry): TransferRecord {
  ensureMigrated()
  const now = Date.now()
  const direction: 'send' | 'receive' = entry.direction === 'receive' ? 'receive' : 'send'
  const startedAt = typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : now
  const endedAt = typeof entry.endedAt === 'number' && Number.isFinite(entry.endedAt) ? entry.endedAt : now
  const bytesSent = Math.max(0, Math.round(entry.bytesSent ?? entry.bytes ?? 0))
  const bytesTotal = Math.max(bytesSent, Math.round(entry.bytesTotal ?? bytesSent))
  const name = (entry.name ?? '').trim() || '未命名文件'
  const speed =
    entry.speed !== undefined && Number.isFinite(entry.speed)
      ? entry.speed > 0
        ? entry.speed
        : undefined
      : computeSpeed(bytesSent, startedAt, endedAt)

  const record: TransferRecord = {
    id: entry.id || `xfer-${direction}-${now}-${Math.random().toString(36).slice(2, 8)}`,
    direction,
    name,
    bytesSent,
    bytesTotal,
    ...(entry.localPath ? { localPath: entry.localPath } : {}),
    ...(entry.remotePath ? { remotePath: entry.remotePath } : {}),
    ...(entry.retryPaths && entry.retryPaths.length > 0 ? { retryPaths: entry.retryPaths.slice() } : {}),
    ok: entry.ok,
    ...(entry.ok === true ? {} : entry.error ? { error: entry.error } : {}),
    startedAt,
    endedAt,
    ...(speed !== undefined ? { speed } : {}),
    ...(entry.method ? { method: entry.method } : {}),
    ...(entry.profile ? { profile: entry.profile } : {}),
    ...(entry.note ? { note: entry.note } : {})
  }

  const list = readTransferHistory()
  list.unshift(record)
  persist(list.slice(0, MAX_HISTORY))
  notifyChange()
  return record
}

// ───────────────────────── SFTP 记录规则（0.4.19 语义） ─────────────────────────

/** 平均速率：已传字节 / 已用时（样本太短不算，返回 undefined） */
export function computeSpeed(bytes: number, startedAt: number, endedAt: number): number | undefined {
  const elapsed = endedAt - startedAt
  if (!(elapsed >= MIN_SPEED_SAMPLE_MS) || !(bytes > 0)) return undefined
  const sp = bytes / (elapsed / 1000)
  return Number.isFinite(sp) && sp > 0 ? sp : undefined
}

/** AI 的临时文件目录（`writeTextRemote` / `readTextRemote` 用 mkdtemp 建的，用完即删） */
export function aiTempKind(localPath: string | undefined): 'write' | 'read' | null {
  if (!localPath) return null
  // 路径可能是 Windows 反斜杠（扩展在 Windows 上记、或单测在 Linux 上跑）——统一成 posix 再取目录名
  const norm = localPath.replace(/\\/g, '/')
  const dir = path.posix.basename(path.posix.dirname(norm))
  if (dir.startsWith('bastion-write-')) return 'write'
  if (dir.startsWith('bastion-read-')) return 'read'
  return null
}

/** 从远端/本地路径推显示用的文件名（远端优先） */
function fileNameOf(remotePath: string | undefined, localPath: string | undefined): string {
  if (remotePath) return path.posix.basename(remotePath.replace(/\\/g, '/')) || '未命名文件'
  if (localPath) return path.posix.basename(localPath.replace(/\\/g, '/')) || '未命名文件'
  return '未命名文件'
}

/**
 * 记一次 **SFTP** 传输（0.4.19 语义，扩展/CLI/桌面共用）。
 *
 * 规则：
 *   - `bastion_write` / `bastion_read` 的临时文件（`bastion-write-*` / `bastion-read-*`）：
 *     不记 `localPath`、不给 `retryPaths`，只留 `note` 说明是 AI 写入/读取；
 *   - 上传（真实本地文件）失败且源文件还在 → 记 `localPath` + `retryPaths`；
 *   - 下载不给 `retryPaths`；
 *   - `skipped`（远端已有同大小文件）自动加备注；
 *   - `method` 固定 `'sftp'`；失败没给 error 时记「未知原因」。
 *
 * 不闪状态栏（SFTP 很快，且 AI 写入可能很频繁）；只进历史（变更通知由宿主订阅）。
 */
export function recordSftpOutcome(input: SftpOutcomeInput): TransferRecord {
  const kind = aiTempKind(input.localPath)
  const notes: string[] = []
  if (kind === 'write') notes.push('AI 写入（bastion_write）：内容走传输通道写入，本机无源文件，不能重试')
  if (kind === 'read') notes.push('AI 读取（bastion_read）：先落到临时文件再读出，已清理')
  if (input.skipped) notes.push('远端已有同大小文件，跳过（未重传）')
  if (input.note) notes.push(input.note)
  const hideLocal = kind === 'write' || kind === 'read'
  const retryPaths =
    input.retryPaths !== undefined
      ? input.retryPaths
      : input.direction === 'send' && !input.ok && input.localPath && !hideLocal
        ? [input.localPath]
        : undefined
  return recordTransferHistory({
    direction: input.direction,
    name: fileNameOf(input.remotePath, input.localPath),
    ok: input.ok,
    bytes: input.bytes,
    ...(input.remotePath ? { remotePath: input.remotePath } : {}),
    ...(hideLocal || !input.localPath ? {} : { localPath: input.localPath }),
    ...(retryPaths && retryPaths.length > 0 ? { retryPaths } : {}),
    ...(input.ok ? {} : { error: input.error ?? '未知原因' }),
    ...(notes.length > 0 ? { note: notes.join('；') } : {}),
    method: 'sftp',
    ...(input.profile ? { profile: input.profile } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
    ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {})
  })
}

// ───────────────────────── 变更通知（扩展树视图 / 宿主刷新用） ─────────────────────────

type ChangeListener = () => void
const listeners = new Set<ChangeListener>()

/** 订阅历史变更（写入/清空后同步回调）；返回取消订阅函数 */
export function onTransferHistoryChange(cb: ChangeListener): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

function notifyChange(): void {
  for (const cb of listeners) {
    try {
      cb()
    } catch {
      /* 某个订阅者炸了不影响其它订阅者与写入 */
    }
  }
}
