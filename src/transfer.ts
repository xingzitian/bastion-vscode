import * as vscode from 'vscode'
import * as path from 'path'
import { ZmodemEventPayload } from './core/zmodem'
import { readJsonFile, writeJsonFile } from './core/config'
import { setSlot, flashSlot, clearSlot, fmtBytes, fmtDuration, fmtSpeed, progressBar } from './status'
import { log } from './log'

/**
 * 传输追踪：把 zmodem 的进度事件接成人能看的东西。
 *
 * 之前 zmodem.ts 一直在发 start/progress/end/error（带 direction、name、bytesSent、
 * bytesTotal），但 terminal.ts 只用了 end/error，进度被直接丢掉。这里把它接起来：
 *   - 进行中 → 状态栏实时进度（百分比 + 速率 + 剩余时间）
 *   - 结束   → 状态栏回执 + 写进历史文件
 *   - 失败   → 可在「传输历史」视图里右键重试（仅上传；下载重试需要远端原始命令，不做）
 */

export interface TransferRecord {
  id: string
  direction: 'send' | 'receive'
  name: string
  bytesSent: number
  bytesTotal: number
  /** 本地文件绝对路径：上传是源文件，下载是落盘目标（AI 写入/读取的临时文件不记，见 note） */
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
  /** 备注（例如「AI 写入：本机无源文件」「远端已有同大小文件，跳过」） */
  note?: string
}

export const TRANSFER_FILE = 'transferHistory.jsonc'

export const TRANSFER_HEADER = [
  '// ============================================================',
  '// BastionShell 传输历史',
  '// ------------------------------------------------------------',
  '// 这个文件由扩展自动维护（每次上传/下载结束后写入一条），',
  '// 一般不用手改；删掉整个文件等于清空历史。',
  '// ------------------------------------------------------------',
  '// 字段说明：',
  '//   direction  "send"=上传  "receive"=下载',
  '//   name       文件名',
  '//   bytesSent  实际传输字节数',
  '//   bytesTotal 文件总字节数',
  '//   localPath  本地路径（上传是源文件，下载是落盘位置；AI 写入/读取的临时文件不记）',
  '//   remotePath 远端路径（SFTP 会记；旧记录可能没有）',
  '//   method     通道：sftp / rz / sz（旧记录没有这个字段 = zmodem）',
  '//   note       备注（AI 写入/读取、跳过同大小文件等）',
  '//   ok         true=成功 false=失败',
  '//   error      失败原因（成功时没有这个字段）',
  '//   startedAt / endedAt  起止时间（毫秒时间戳）',
  '//   speed      平均速率（字节/秒）',
  '// ============================================================'
].join('\n')

/** 历史条数上限：只保留最近这些条，避免文件无限长 */
const MAX_HISTORY = 200
/** 进度首次上报前至少要有这点数据，否则速率/剩余时间会乱跳 */
const MIN_SAMPLE_MS = 400

let history: TransferRecord[] = []
let loaded = false
/** 进行中的传输：transferId -> 记录 */
const active = new Map<string, TransferRecord>()
/** 当前这批上传的本地文件路径（zmodem 的 start 事件只给文件名，要靠它反查完整路径） */
let pendingUploadPaths: string[] = []

let treeProvider: TransferHistoryProvider | null = null

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  history = readJsonFile<TransferRecord[]>(
    TRANSFER_FILE,
    [],
    (v): v is TransferRecord[] => Array.isArray(v) && v.every((x) => !!x && typeof x === 'object' && typeof (x as TransferRecord).name === 'string')
  )
}

/** 上传前登记这批文件，供 start 事件反查本地路径（上传是顺序的，所以一个变量就够） */
export function beginUpload(paths: string[]): void {
  pendingUploadPaths = paths.slice()
}

function takeLocalPath(name: string): string | undefined {
  const hit = pendingUploadPaths.find((p) => path.basename(p) === name)
  return hit
}

/** 速率统一按「已传字节 / 已用时」算平均速率：不会像瞬时速率那样疯跳，剩余时间也稳 */
function speedOf(r: TransferRecord, now: number): number {
  const elapsed = now - r.startedAt
  if (elapsed < MIN_SAMPLE_MS || r.bytesSent <= 0) return 0
  return r.bytesSent / (elapsed / 1000)
}

function renderTooltip(r: TransferRecord, now: number): vscode.MarkdownString {
  const total = r.bytesTotal > 0 ? r.bytesTotal : r.bytesSent
  const ratio = total > 0 ? r.bytesSent / total : 0
  const md = new vscode.MarkdownString()
  md.appendMarkdown(`**${r.direction === 'send' ? '上传' : '下载'}：${r.name}**\n\n`)
  md.appendMarkdown(`\`${progressBar(ratio)}\` ${(ratio * 100).toFixed(0)}%\n\n`)
  md.appendMarkdown(`- 进度：${fmtBytes(r.bytesSent)} / ${fmtBytes(total)}\n`)
  const sp = speedOf(r, now)
  if (sp > 0) {
    md.appendMarkdown(`- 速率：${fmtSpeed(sp)}（平均）\n`)
    const remain = total - r.bytesSent
    if (remain > 0) md.appendMarkdown(`- 剩余：约 ${fmtDuration((remain / sp) * 1000)}\n`)
  }
  md.appendMarkdown(`- 已用：${fmtDuration(now - r.startedAt)}`)
  return md
}

/** 刷新状态栏上的传输槽位（进行中显示进度，空闲则清掉） */
function renderSlot(): void {
  const now = Date.now()
  if (active.size === 0) {
    clearSlot('transfer')
    return
  }
  // 同时多个时显示最近开始的那个，前缀标出第几个
  const list = [...active.values()].sort((a, b) => a.startedAt - b.startedAt)
  const r = list[list.length - 1]
  const total = r.bytesTotal > 0 ? r.bytesTotal : r.bytesSent
  const pct = total > 0 ? Math.floor((r.bytesSent / total) * 100) : 0
  const icon = r.direction === 'send' ? '$(cloud-upload)' : '$(cloud-download)'
  const arrow = r.direction === 'send' ? '↑' : '↓'
  const multi = list.length > 1 ? `(${list.length} 个) ` : ''
  const sp = speedOf(r, now)
  let text = `${icon} ${multi}${arrow} ${r.name} ${pct}%`
  if (sp > 0) {
    text += ` · ${fmtSpeed(sp)}`
    const remain = total - r.bytesSent
    if (remain > 0) text += ` · 剩 ${fmtDuration((remain / sp) * 1000)}`
  }
  setSlot('transfer', { text, tooltip: renderTooltip(r, now), command: 'bastion.showOverview' })
}

function persist(): void {
  ensureLoaded()
  if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY)
  try {
    writeJsonFile(TRANSFER_FILE, history, TRANSFER_HEADER)
  } catch (e) {
    log(`写入传输历史失败: ${(e as Error).message}`)
  }
}

function finish(r: TransferRecord, ok: boolean, error?: string): void {
  const now = Date.now()
  r.ok = ok
  r.error = error
  r.endedAt = now
  // 小文件几毫秒就传完，样本太短算不出有意义的速率 —— 存 0 会让历史里出现
  // 没意义的「0 B/s」。直接不写这个字段（JSON.stringify 会丢掉 undefined）。
  const sp = speedOf(r, now)
  r.speed = sp > 0 ? sp : undefined
  active.delete(r.id)
  renderSlot()

  history.unshift(r)
  persist()
  treeProvider?.refresh()

  const verb = r.direction === 'send' ? '上传' : '下载'
  if (ok) {
    flashSlot(
      'transfer',
      {
        text: `$(check) ${r.name} ${verb}完成 · ${fmtBytes(r.bytesSent)} · ${fmtDuration(now - r.startedAt)}`,
        tooltip: `${verb}完成\n${r.name}\n${fmtBytes(r.bytesSent)}\n平均 ${fmtSpeed(r.speed)}`,
        command: 'bastion.showTransferHistory'
      },
      5000
    )
  } else {
    flashSlot(
      'transfer',
      {
        text: `$(error) ${r.name} ${verb}失败`,
        tooltip: `${verb}失败：${error ?? '未知原因'}\n点开传输历史可重试`,
        command: 'bastion.showTransferHistory',
        backgroundColor: new vscode.ThemeColor('statusBarItem.errorBackground')
      },
      8000
    )
  }
}

/** terminal.ts 收到 zmodem 事件后转发到这里 */
export function trackTransfer(p: ZmodemEventPayload): void {
  const now = Date.now()
  const direction = p.direction ?? 'send'
  const name = p.name ?? '未命名文件'

  if (p.type === 'start') {
    // 优先用事件自带的 localPath（zmodem 现在会带上），拿不到再按文件名反查
    // pendingUploadPaths —— 只靠反查太脆：任何没走 beginUpload 的发送路径都会丢重试能力。
    const local = p.localPath ?? (direction === 'send' ? takeLocalPath(name) : undefined)
    const r: TransferRecord = {
      id: p.transferId || `${direction}-${now}-${Math.random().toString(36).slice(2, 8)}`,
      direction,
      name,
      bytesSent: 0,
      bytesTotal: p.bytesTotal ?? 0,
      localPath: local,
      retryPaths: direction === 'send' && local ? [local] : undefined,
      ok: null,
      startedAt: now,
      method: direction === 'send' ? 'rz' : 'sz'
    }
    active.set(r.id, r)
    renderSlot()
    return
  }

  if (p.type === 'progress') {
    const r = active.get(p.transferId)
    if (!r) return
    r.bytesSent = p.bytesSent ?? r.bytesSent
    if (p.bytesTotal) r.bytesTotal = p.bytesTotal
    renderSlot()
    return
  }

  if (p.type === 'end') {
    const r = active.get(p.transferId)
    const local = p.localPath ?? (direction === 'send' ? takeLocalPath(name) : undefined)
    const done: TransferRecord = r ?? {
      id: p.transferId || `x-${now}`,
      direction,
      name,
      bytesSent: p.bytesSent ?? 0,
      bytesTotal: p.bytesTotal ?? p.bytesSent ?? 0,
      localPath: local,
      retryPaths: undefined,
      ok: null,
      startedAt: now,
      method: direction === 'send' ? 'rz' : 'sz'
    }
    if (direction === 'send' && done.localPath) done.retryPaths = [done.localPath]
    done.bytesSent = p.bytesSent ?? done.bytesSent
    if (p.bytesTotal) done.bytesTotal = p.bytesTotal
    finish(done, true)
    return
  }

  if (p.type === 'error') {
    const r = p.transferId ? active.get(p.transferId) : undefined
    const local = p.localPath ?? (direction === 'send' ? takeLocalPath(name) : undefined)
    const target: TransferRecord = r ?? {
      id: p.transferId || `e-${now}`,
      direction,
      name,
      bytesSent: 0,
      bytesTotal: p.bytesTotal ?? 0,
      localPath: local,
      ok: null,
      startedAt: now,
      method: direction === 'send' ? 'rz' : 'sz'
    }
    finish(target, false, p.message)
  }
  // 'info' 不入历史（只是会话级的提示）
}

/** SFTP 通道的传输记录输入（人类拖拽上传 / AI 的 push/write/read/pull 都走这里） */
export interface SftpTransferInput {
  direction: 'send' | 'receive'
  name: string
  ok: boolean
  /** 已传字节（成功时的文件大小） */
  bytes?: number
  bytesTotal?: number
  /** 本地路径；AI 写入/读取的临时文件请传 undefined（别在历史里留一个马上就被删掉的路径） */
  localPath?: string
  remotePath?: string
  error?: string
  note?: string
  /** 开始/结束时间（不传按 now）。传了才能算平均速率 / 用时 */
  startedAt?: number
  endedAt?: number
  /** 上传失败且本机源文件还在 → 给重试菜单；AI 写入的临时文件不要给 */
  retryPaths?: string[]
}

/**
 * 记一次 **SFTP** 传输到传输历史（`trackTransfer` 只管 zmodem 事件）。
 *
 * 为什么需要它（2026-12-22 反馈）：直连会话的传输默认走 SFTP（不经过终端 zmodem 事件流），
 * 所以 `bastion_write` / `bastion_push` / 人工拖拽上传这些**从来没进过传输历史** ——
 * 历史上最后一条还是 11-20 走 rz 的那批。现在 SFTP 的成功/失败也统一记一条。
 *
 * 不闪状态栏（SFTP 很快，且 AI 写入可能很频繁）；只进历史 + 刷新视图 + 落盘。
 */
export function recordSftpTransfer(i: SftpTransferInput): void {
  ensureLoaded()
  const now = Date.now()
  const startedAt = i.startedAt ?? now
  const endedAt = i.endedAt ?? now
  const bytes = Math.max(0, Math.round(i.bytes ?? 0))
  const r: TransferRecord = {
    id: `sftp-${i.direction}-${now}-${Math.random().toString(36).slice(2, 8)}`,
    direction: i.direction,
    name: i.name || '未命名文件',
    bytesSent: bytes,
    bytesTotal: Math.max(bytes, Math.round(i.bytesTotal ?? bytes)),
    ...(i.localPath ? { localPath: i.localPath } : {}),
    ...(i.remotePath ? { remotePath: i.remotePath } : {}),
    ...(i.retryPaths && i.retryPaths.length > 0 ? { retryPaths: i.retryPaths } : {}),
    ok: i.ok,
    ...(i.ok ? {} : { error: i.error ?? '未知原因' }),
    startedAt,
    endedAt,
    method: 'sftp',
    ...(i.note ? { note: i.note } : {})
  }
  const sp = speedOf(r, endedAt)
  if (sp > 0) r.speed = sp
  history.unshift(r)
  persist()
  treeProvider?.refresh()
}

export function getTransferHistory(): TransferRecord[] {
  ensureLoaded()
  return history.slice()
}

/** 进行中的传输（总览面板要显示实时进度条） */
export function getActiveTransfers(): TransferRecord[] {
  return [...active.values()].sort((a, b) => a.startedAt - b.startedAt)
}

export function clearTransferHistory(): void {
  history = []
  active.clear()
  persist()
  treeProvider?.refresh()
  clearSlot('transfer')
}

export function setTransferTreeProvider(p: TransferHistoryProvider): void {
  treeProvider = p
}

// ---- 树视图 ----

export class TransferItem extends vscode.TreeItem {
  constructor(public readonly rec: TransferRecord) {
    super(rec.name, vscode.TreeItemCollapsibleState.None)
    const verb = rec.direction === 'send' ? '↑' : '↓'
    const secs = rec.endedAt ? (rec.endedAt - rec.startedAt) / 1000 : 0
    const speedTxt = rec.speed && rec.ok ? ` · ${fmtSpeed(rec.speed)}` : ''
    const state = rec.ok === null ? '进行中' : rec.ok ? `${secs.toFixed(1)}s` : '失败'
    const methodTxt = rec.method === 'sftp' ? ' · SFTP' : rec.method === 'rz' ? ' · rz' : rec.method === 'sz' ? ' · sz' : ''
    this.description = `${verb} ${fmtBytes(rec.bytesSent)} · ${state}${speedTxt}${methodTxt}`
    const channelTxt =
      rec.method === 'sftp'
        ? 'SFTP（直连优先：复用连接、不占终端）'
        : rec.method === 'rz'
          ? 'rz（ZMODEM）'
          : rec.method === 'sz'
            ? 'sz（ZMODEM）'
            : 'zmodem（旧记录没写通道）'
    this.tooltip = new vscode.MarkdownString(
      [
        `**单击：不执行任何操作**（传输历史是只读记录）`,
        '',
        `**${rec.direction === 'send' ? '上传' : '下载'}：${rec.name}**`,
        '',
        `- 大小：${fmtBytes(rec.bytesSent)}${rec.bytesTotal && rec.bytesTotal !== rec.bytesSent ? ` / ${fmtBytes(rec.bytesTotal)}` : ''}`,
        `- 通道：${channelTxt}`,
        `- 开始：${new Date(rec.startedAt).toLocaleString()}`,
        rec.endedAt ? `- 用时：${fmtDuration(rec.endedAt - rec.startedAt)}` : '- 状态：进行中',
        rec.speed ? `- 平均速率：${fmtSpeed(rec.speed)}` : '',
        rec.localPath ? `- 本地：\`${rec.localPath}\`` : '',
        rec.remotePath ? `- 远端：\`${rec.remotePath}\`` : '',
        rec.note ? `- 备注：${rec.note}` : '',
        rec.error ? `- 失败原因：${rec.error}` : '',
        '',
        rec.ok === false && rec.retryPaths?.length
          ? '右键可：重试这次上传 / 在文件夹中显示 / 复制路径'
          : rec.localPath
            ? '右键可：在文件夹中显示 / 复制路径'
            : '右键可：在文件夹中显示 / 复制路径（这条没有本地文件，点了会提示）'
      ]
        .filter(Boolean)
        .join('\n')
    )
    this.iconPath = new vscode.ThemeIcon(
      rec.ok === null ? 'sync~spin' : rec.ok ? (rec.direction === 'send' ? 'cloud-upload' : 'cloud-download') : 'error'
    )
    // 只有失败的上传才给重试菜单（下载重试需要远端原始命令，不做）
    this.contextValue = rec.ok === false && rec.retryPaths?.length ? 'transferFailed' : 'transfer'
  }
}

export class TransferHistoryProvider implements vscode.TreeDataProvider<TransferItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<TransferItem | undefined>()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  constructor(private readonly load: () => TransferRecord[]) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined)
  }

  getTreeItem(e: TransferItem): vscode.TreeItem {
    return e
  }

  getChildren(): TransferItem[] {
    return this.load().map((r) => new TransferItem(r))
  }
}
