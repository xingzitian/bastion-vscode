/**
 * 命令：从 `~/.ssh/config` 导入连接档案（只读、单向）。
 *
 * 流程：找 config → 解析（core/sshConfig）→ 预览多选（同名默认不勾）→ 冲突选覆盖/跳过 →
 * 合并写 profiles.jsonc → 刷新档案树 + 汇总提示。ProxyJump/ProxyCommand 的主机默认跳过并列出。
 *
 * 只读：绝不写回 ~/.ssh/config；不复制私钥；不把密码落盘。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { log } from './log'
import { getProfiles, saveProfiles, type ConnectionProfile } from './profiles'
import { ctx, profilesProvider } from './state'
import {
  mergeImportedProfiles,
  parseSshConfigFile,
  summarizeImport,
  type SshConfigImportHost
} from './core/sshConfig'

/** 默认路径：`~/.ssh/config`（设置 `bastion.sshConfigPath` 可改） */
export function defaultSshConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'config')
}

function expandHome(p: string): string {
  const s = p.trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

function authSummary(h: SshConfigImportHost): string {
  if (h.profile.privateKeyPath) return `私钥 ${h.profile.privateKeyPath}`
  if (h.profile.authMethod === 'key') return '系统 SSH agent'
  return '密码（连接时输入）'
}

interface PickItem extends vscode.QuickPickItem {
  host: SshConfigImportHost
  conflict: boolean
}

export async function importSshConfig(): Promise<void> {
  try {
    // 1) 找文件：设置里的路径 → 默认 ~/.ssh/config；没有就提供"选择文件"
    const configured = (vscode.workspace.getConfiguration('bastion').get<string>('sshConfigPath', '') ?? '').trim()
    let filePath = expandHome(configured || defaultSshConfigPath())
    if (!fs.existsSync(filePath)) {
      const pick = await vscode.window.showWarningMessage(
        `没找到 SSH 配置文件：${filePath}`,
        '选择文件…',
        '取消'
      )
      if (pick !== '选择文件…') return
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectMany: false,
        openLabel: '选择 ssh config',
        title: '选择 OpenSSH 配置文件'
      })
      if (!uris || uris.length === 0) return
      filePath = uris[0].fsPath
    }

    // 2) 解析
    const parsed = parseSshConfigFile(filePath)
    if (!parsed.ok) {
      log(`SSH config 导入失败（${filePath}）：${parsed.error ?? '未知错误'}`)
      void vscode.window.showWarningMessage(`解析 SSH 配置失败：${parsed.error ?? '未知错误'}`)
      return
    }
    log(
      `SSH config 解析：${filePath}` +
        `（Host 候选 ${parsed.hosts.length} 个；Include ${parsed.includedFiles.length} 个；提示 ${parsed.warnings.length} 条）`
    )
    for (const w of parsed.warnings) log(`  SSH config 提示：${w}`)

    if (parsed.hosts.length === 0) {
      void vscode.window.showInformationMessage(
        `在 ${filePath} 里没找到可导入的 Host 档案${parsed.warnings.length > 0 ? `（有 ${parsed.warnings.length} 条提示，见输出日志）` : ''}。`
      )
      return
    }

    // 3) 预览多选（可导入的；Proxy* 的单独列出来，不放进可勾选列表）
    const existing = getProfiles(ctx)
    const existingNames = new Set(existing.map((p) => p.name.toLowerCase()))
    const importable = parsed.hosts.filter((h) => !h.skip)
    const proxySkipped = parsed.hosts.filter((h) => h.skip)

    if (importable.length === 0) {
      const list = proxySkipped.map((h) => `${h.profile.name}（${h.skip!.detail}）`).join('；')
      log(`SSH config 没有可导入的档案；跳过：${list}`)
      void vscode.window.showWarningMessage(
        `没有可导入的档案：${proxySkipped.length} 个 Host 用了 ProxyJump/ProxyCommand（暂不支持，已跳过）：${proxySkipped
          .map((h) => h.profile.name)
          .join('、')}`
      )
      return
    }

    const items: PickItem[] = importable.map((h) => {
      const conflict = existingNames.has(h.profile.name.toLowerCase())
      const detailParts = [authSummary(h)]
      if (h.profile.aliases && h.profile.aliases.length > 0) detailParts.push(`别名 ${h.profile.aliases.join('、')}`)
      detailParts.push(...h.notes)
      return {
        label: h.profile.name,
        description:
          `${h.profile.username}@${h.profile.host}:${h.profile.port}` + (conflict ? ' · 同名档案已存在' : ''),
        detail: detailParts.join(' · '),
        picked: !conflict,
        host: h,
        conflict
      }
    })

    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: `从 ${filePath} 导入连接档案`,
      placeHolder: '勾选要导入的档案（同名档案默认不勾；取消按 Esc）'
    })
    if (!picked || picked.length === 0) return

    // 4) 冲突：覆盖还是跳过（只影响被勾选的同名档案；其它档案一个不动）
    const conflicts = picked.filter((i) => i.conflict)
    let overwrite = false
    if (conflicts.length > 0) {
      const ans = await vscode.window.showWarningMessage(
        `选中的档案里有 ${conflicts.length} 个同名档案已存在：${conflicts.map((i) => i.label).join('、')}。要覆盖它们吗？`,
        { modal: true },
        '覆盖同名',
        '跳过同名'
      )
      if (!ans) return
      overwrite = ans === '覆盖同名'
    }

    // 5) 合并 + 写盘
    const merged = mergeImportedProfiles<ConnectionProfile>(
      existing,
      picked.map((i) => ({ profile: i.host.profile, skip: i.host.skip })),
      overwrite
    )
    const changed = merged.added.length + merged.overwritten.length
    if (changed > 0) {
      saveProfiles(ctx, merged.profiles)
      profilesProvider.refresh()
    }

    // 6) 明细日志
    log(`SSH config 导入结果（${filePath}）：${summarizeImport(merged)}`)
    for (const n of merged.added) log(`  + 新增：${n}`)
    for (const n of merged.overwritten) log(`  ~ 覆盖：${n}`)
    for (const s of merged.skipped) log(`  - 跳过：${s.name}（${s.reason}）`)
    for (const w of merged.warnings) log(`  ! ${w}`)

    // 7) 汇总提示：有跳过/警告就一条 warning（列出被跳过的主机），否则 info
    const warns: string[] = []
    if (proxySkipped.length > 0) {
      warns.push(
        `ProxyJump/ProxyCommand 暂不支持，跳过 ${proxySkipped.length} 个：${proxySkipped.map((h) => h.profile.name).join('、')}`
      )
    }
    if (merged.skipped.length > 0) {
      warns.push(
        `跳过：${merged.skipped.map((s) => `${s.name}（${s.reason}）`).join('；')}`
      )
    }
    for (const w of [...parsed.warnings, ...merged.warnings]) warns.push(w)

    if (warns.length === 0) {
      const names = [...merged.added, ...merged.overwritten]
      void vscode.window.showInformationMessage(
        `已从 SSH config 导入：${summarizeImport(merged)}${names.length > 0 ? `（${names.join('、')}）` : ''}。`
      )
    } else {
      const brief = warns.slice(0, 4).join('；') + (warns.length > 4 ? `；…其余 ${warns.length - 4} 条见输出日志` : '')
      void vscode.window.showWarningMessage(
        `已从 SSH config 导入：${summarizeImport(merged)}。${brief}`
      )
    }
  } catch (e) {
    const msg = (e as Error).message
    log(`SSH config 导入出错：${msg}`)
    void vscode.window.showWarningMessage(`从 SSH config 导入出错：${msg}`)
  }
}
