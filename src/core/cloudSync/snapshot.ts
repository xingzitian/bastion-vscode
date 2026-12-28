/**
 * 手动导出 / 导入（文件夹快照）：纯本机 fs，不联网。
 *
 * 导出：`<destDir>/bastion-sync/` ← 白名单文件原样 + settings.json + README.txt；
 *       若 `<destDir>/bastion-sync/` 已存在 → 先整体改名成 `bastion-sync.bak-<stamp>`（不直接删）。
 * 导入：`readSnapshot(pickedDir)` 自动识别 pickedDir 本身或 `<pickedDir>/bastion-sync/`；
 *       只读白名单文件 + settings.json（忽略 README / backup / 其它 / deploy-tasks 子目录）。
 * 快照不更新也不读取 sync state（快照 ≠ 远端同步）；导入后的应用/备份由扩展胶水做。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  SYNC_DEPLOY_DIR,
  SYNC_REMOTE_ROOT,
  SYNC_TOP_LEVEL_FILES,
  isDeployTaskFileName,
  isSyncRelPath
} from './types'
import { assertSafeStamp, errorMessage, formatStamp } from './util'

/** 快照里 README.txt 的默认文案 */
export const SNAPSHOT_README = [
  'BastionShell 云同步快照',
  '========================',
  '',
  '这个文件夹是 BastionShell（VS Code 扩展）的同步文件快照，由「云同步 → 导出到文件夹」生成。',
  '里面的文件就是扩展在共享配置目录里创建的原样 JSON 文件（注释、缩进都保留），外加一份 VS Code 设置快照：',
  '',
  '  profiles.jsonc       连接档案（不含密码 / 私钥口令；凭据存在系统加密存储里）',
  '  habits.jsonc         个人习惯',
  '  dangerRules.jsonc    高危命令规则',
  '  menuHints.jsonc      堡垒机菜单识别',
  '  quickCommands.jsonc  快捷命令',
  '  forwardRules.jsonc   端口转发规则',
  '  deploy-tasks/        部署任务（*.jsonc / *.json）',
  '  settings.json        只包含你显式设置过的 bastion.* 设置（已排除下载目录、代理、ssh config 路径、MCP 端口这 4 个本机相关项）',
  '',
  '这里不包含任何密码、凭据、token、日志、传输历史或部署报告；同步过程也不会把它们传上去。',
  '',
  '怎么导入：',
  '  在 VS Code 里运行命令「BastionShell: 云同步（WebDAV / S3 / SFTP / 导出导入）…」',
  '  → 选「从文件夹导入（快照）…」→ 选中包含本文件夹的目录（或直接选 bastion-sync 文件夹）',
  '  → 选择「覆盖本机」或「只补缺」。覆盖前会先把本机现有同步文件备份到共享配置目录的 backups/cloud-sync/ 下。',
  '',
  '可以手动编辑 / 复制这里的 JSON 文件；导入时只按白名单读取，README.txt、backup/ 等其它内容会被忽略。',
  ''
].join('\n')

export interface ExportSnapshotOptions {
  /** 旧快照备份名 / README 用；不传 = 本地当前时间 `YYYYMMDD-HHmmss` */
  stamp?: string
  /** 自定义 README.txt 文案；不传用 `SNAPSHOT_README` */
  readme?: string
}

export interface ExportSnapshotResult {
  /** 写出的快照目录（绝对路径，`<destDir>/bastion-sync`） */
  dir: string
  /** 若原来已有 `bastion-sync/`，它被整体改名到的备份目录（绝对路径） */
  backedUpOld?: string
}

export interface ReadSnapshotResult {
  /** 实际读取的快照目录（绝对路径） */
  dir: string
  /** relPath -> 原样字节（只含白名单文件 + settings.json） */
  files: Record<string, Buffer>
}

async function statOrNull(p: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.stat(p)
  } catch {
    return null
  }
}

async function pathExists(p: string): Promise<boolean> {
  return (await statOrNull(p)) !== null
}

/**
 * 导出快照到 `destDir/bastion-sync/`。
 * - 只写白名单内文件（6 个根文件 / settings.json / deploy-tasks/<name>.json(c)），其它 `files` 项忽略；
 * - 已存在旧 `bastion-sync/` → 先整体改名 `bastion-sync.bak-<stamp>`（同名已存在时自动 `-2`/`-3`…）；
 * - 写 README.txt（默认文案，或 `opts.readme`）。
 */
export async function exportSnapshot(
  destDir: string,
  files: Record<string, Buffer>,
  opts: ExportSnapshotOptions = {}
): Promise<ExportSnapshotResult> {
  if (typeof destDir !== 'string' || !destDir.trim()) throw new Error('导出目标文件夹不能为空')
  const dest = path.resolve(destDir)
  const root = path.join(dest, SYNC_REMOTE_ROOT)

  const stamp = (opts.stamp ?? '').trim() || formatStamp(new Date())
  assertSafeStamp(stamp)

  await fs.mkdir(dest, { recursive: true })

  // 旧快照整体改名备份（不直接删）；`.bak-<stamp>` 已存在则 -2/-3…
  let backedUpOld: string | undefined
  if (await pathExists(root)) {
    let bak = path.join(dest, `${SYNC_REMOTE_ROOT}.bak-${stamp}`)
    let n = 1
    while (await pathExists(bak)) {
      n += 1
      bak = path.join(dest, `${SYNC_REMOTE_ROOT}.bak-${stamp}-${n}`)
    }
    await fs.rename(root, bak)
    backedUpOld = bak
  }

  await fs.mkdir(root, { recursive: true })

  const entries = Object.keys(files ?? {})
    .filter((rel) => isSyncRelPath(rel) && Buffer.isBuffer(files[rel]))
    .sort()

  for (const rel of entries) {
    const target = path.join(root, ...rel.split('/'))
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, files[rel])
  }

  const readme = typeof opts.readme === 'string' ? opts.readme : SNAPSHOT_README
  await fs.writeFile(path.join(root, 'README.txt'), readme, 'utf8')

  return backedUpOld ? { dir: root, backedUpOld } : { dir: root }
}

async function readSnapshotDir(dir: string): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = {}
  const st = await statOrNull(dir)
  if (!st || !st.isDirectory()) return files

  // 根白名单 + settings.json：存在才读，原样字节
  for (const rel of SYNC_TOP_LEVEL_FILES) {
    const fp = path.join(dir, rel)
    const fst = await statOrNull(fp)
    if (!fst || !fst.isFile()) continue
    files[rel] = await fs.readFile(fp)
  }

  // deploy-tasks/*.json(c)：只直接子文件，不递归；目录/软链/其它后缀忽略
  const deployDir = path.join(dir, SYNC_DEPLOY_DIR)
  const dst = await statOrNull(deployDir)
  if (dst && dst.isDirectory()) {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(deployDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      if (!ent.isFile()) continue
      if (!isDeployTaskFileName(ent.name)) continue
      try {
        files[`${SYNC_DEPLOY_DIR}/${ent.name}`] = await fs.readFile(path.join(deployDir, ent.name))
      } catch (e) {
        throw new Error(`读取快照文件失败（deploy-tasks/${ent.name}）：${errorMessage(e)}`)
      }
    }
  }
  return files
}

/**
 * 读取快照：
 * - 若 `pickedDir/bastion-sync/` 存在 → 读它（优先）；否则读 `pickedDir` 本身（用户直接选了快照目录）；
 * - 只读白名单文件 + settings.json；README.txt / backup/ / 其它文件 / 子目录全部忽略；
 * - 找不到目录或没有有效文件时返回 `{ dir, files: {} }`（不抛；由 UI 提示「没有可导入的同步文件」）。
 */
export async function readSnapshot(pickedDir: string): Promise<ReadSnapshotResult> {
  if (typeof pickedDir !== 'string' || !pickedDir.trim()) throw new Error('导入源文件夹不能为空')
  const picked = path.resolve(pickedDir)
  const nested = path.join(picked, SYNC_REMOTE_ROOT)

  const candidates: string[] = []
  const nestedStat = await statOrNull(nested)
  if (nestedStat && nestedStat.isDirectory()) candidates.push(nested)
  candidates.push(picked)

  let fallback: { dir: string; files: Record<string, Buffer> } | null = null
  for (const dir of candidates) {
    const st = await statOrNull(dir)
    if (!st || !st.isDirectory()) continue
    const files = await readSnapshotDir(dir)
    const result = { dir, files }
    if (Object.keys(files).length > 0) return result
    if (!fallback) fallback = result
  }
  return fallback ?? { dir: picked, files: {} }
}
