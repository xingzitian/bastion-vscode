/** 配置文件入口与其它零散命令：打开习惯/快捷命令/高危规则文件、打开日志、切换上传覆盖方式。 */


import * as vscode from 'vscode'
import * as fs from 'node:fs'
import * as path from 'path'
import { configDir, ensureJsonFile } from './core/config'
import { HABITS_FILE, HABITS_HEADER, HABITS_TEMPLATE } from './core/habits'
import { ensureQuickCommandsFile, QUICK_COMMANDS_FILE } from './quickCommands'
import { openDangerRulesFile } from './dangerConfig'
import { debugLevelLabel, debugLogFile, log, outChannel } from './log'
import { effectiveDebugLevel, parseDebugLevel } from './core/connectionDebug'
import { updateOverwriteSlot, getOverwriteMode, OVERWRITE_LABEL } from './slots'

/** 打开一个配置文件（不存在则用带中文说明的模板创建） */
export function openConfigFile(file: string, header: string, initial: unknown = []): void {
  ensureJsonFile(file, header, initial)
  void vscode.window.showTextDocument(vscode.Uri.file(path.join(configDir(), file)))
}

/** 打开个人习惯配置文件（提权方式 / 常用目录 / 口头习惯） */
export function openHabitsFile(): void {
  openConfigFile(HABITS_FILE, HABITS_HEADER, HABITS_TEMPLATE)
}

/** 打开高危命令规则文件（内置规则能关、也能加自己那套） */
export function openDangerRules(): void {
  void openDangerRulesFile()
}

/** 命令：打开 BastionShell 日志通道（诊断菜单导航、部署、传输时最常用） */
export function showLog(): void {
  outChannel().show()
  log('—— 打开了日志通道 ——')
}

/**
 * 命令：连接调试日志（-v / -vv / -vvv）—— 等价 `ssh -v/-vv/-vvv`。
 *
 * 卡在连不上 / 认证 / MFA / 堡垒机菜单时打开，看「卡在哪一步、在等什么、等了多久」：
 *   -v   阶段时间线 + 等待心跳（`⏳ 仍在等 X（已 12s）`）
 *   -vv  再加细节（代理/认证方式/主机密钥/菜单识别/重试）
 *   -vvv 再加 ssh2 协议级日志（`ssh2>` 前缀；排查 KEX/算法/认证协商）
 * 连接进行中改也即时生效（卡住时打开，最多 5 秒就看到心跳）；日志同时写 ~/.bastionshell/logs/bastion-debug.log。
 * 旧设置 `bastion.verboseLog=true` 等价 -vv；选「关闭」时若它开着也一并关掉（否则会以为没关掉）。
 */
export async function pickConnectionDebug(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('bastion')
  const verbose = cfg.get<boolean>('verboseLog', false)
  const cur = effectiveDebugLevel(cfg.get<string>('debugLevel', 'off'), verbose)
  const items: Array<vscode.QuickPickItem & { value: string }> = [
    { label: '$(circle-slash) 关闭调试日志', description: '只保留原有日志（默认）', value: 'off' },
    {
      label: '-v：阶段时间线',
      description: '连到哪一步、正在等什么；等待超过 5 秒会打「⏳ 仍在等 …（已 Ns）」心跳',
      value: 'v'
    },
    { label: '-vv：再加细节', description: '代理 / 认证方式 / 主机密钥 / 菜单识别 / 重试次数', value: 'vv' },
    {
      label: '-vvv：再加 ssh2 协议级日志',
      description: 'KEX / 算法协商 / 认证尝试（排查握手问题；输出较多）',
      value: 'vvv'
    },
    { label: '打开输出面板（BastionShell）', description: '实时查看日志', value: 'open-panel' },
    { label: '打开调试日志文件', description: debugLogFile(), value: 'open-file' }
  ]
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `连接调试日志（当前：${debugLevelLabel(cur)}）—— 卡住时也可以现在打开，5 秒内会出等待心跳`,
    ignoreFocusOut: true
  })
  if (!picked) return
  const value = picked.value
  if (value === 'open-panel') {
    showLog()
    return
  }
  if (value === 'open-file') {
    const file = debugLogFile()
    if (!fs.existsSync(file)) {
      void vscode.window.showInformationMessage(`还没有调试日志文件（${file}）—— 先选一个级别，再连一次。`)
      return
    }
    void vscode.window.showTextDocument(vscode.Uri.file(file))
    return
  }
  const level = parseDebugLevel(value)
  await cfg.update('debugLevel', value, vscode.ConfigurationTarget.Global)
  if (level === 0 && verbose) {
    // 旧开关还开着会让「关闭」名不副实（verboseLog=true 等价 -vv）
    await cfg.update('verboseLog', false, vscode.ConfigurationTarget.Global)
  }
  if (level === 0) {
    void vscode.window.showInformationMessage('连接调试日志已关闭。')
    return
  }
  log(`连接调试日志：${debugLevelLabel(level)}（命令开启；文件 → ${debugLogFile()}）`)
  const btn = await vscode.window.showInformationMessage(
    `连接调试日志已开启：${debugLevelLabel(level)}（输出 → BastionShell；文件：${debugLogFile()}）`,
    '打开输出面板'
  )
  if (btn) outChannel().show()
}

/** 命令：点状态栏切换上传覆盖方式 */
export async function pickOverwriteMode(): Promise<void> {
  log('状态栏点击：切换上传覆盖方式')
  const cur = getOverwriteMode()
  const options = [
    { mode: 'skip', name: '跳过', desc: '远端有同名文件就不传（最安全，默认）' },
    { mode: 'overwrite', name: '覆盖', desc: '直接覆盖远端同名文件（rz -y）' },
    { mode: 'rename', name: '改名', desc: '远端自动改名保留旧文件（rz -E）' }
  ]
  const pick = await vscode.window.showQuickPick(
    options.map((o) => ({
      label: `${o.mode === cur ? '$(check) ' : ''}${o.name}`,
      description: o.desc,
      mode: o.mode
    })),
    { placeHolder: `上传遇到远端同名文件时怎么办（当前：${OVERWRITE_LABEL[cur]}）` }
  )
  if (!pick) return
  await vscode.workspace
    .getConfiguration('bastion')
    .update('uploadOverwrite', pick.mode, vscode.ConfigurationTarget.Global)
  updateOverwriteSlot()
  log(`上传覆盖方式已改为 ${pick.mode}`)
  vscode.window.setStatusBarMessage(`$(cloud-upload) 上传同名文件：${OVERWRITE_LABEL[pick.mode]}`, 4000)
}

