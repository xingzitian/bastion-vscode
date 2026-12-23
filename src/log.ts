import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vscode from 'vscode';
import { configureCore } from './core/ports'
import { configDir } from './core/config'
import { getDefaultDebugLevel, setDefaultDebugLevel, type DebugLevel } from './core/connectionDebug'

let _out: vscode.OutputChannel | null = null;
export function outChannel(): vscode.OutputChannel {
  if (!_out) _out = vscode.window.createOutputChannel('BastionShell');
  return _out;
}

/**
 * 连接调试日志级别（`off` / `v` / `vv` / `vvv`，等价 `ssh -v/-vv/-vvv`）。
 *
 * 真正的状态放在 core 的 `connectionDebug`（全局默认级别），这样 `connection.ts` /
 * `sessions.ts` 里 `new DebugTracer(...)` 能**动态**读到当前级别 —— 连接卡住时中途打开也能立刻看到心跳。
 * extension.ts 按设置（`bastion.debugLevel` + 旧的 `bastion.verboseLog` 兼容）算好后调 `setDebugLevel`。
 */
export function setDebugLevel(level: DebugLevel): void {
  const changed = getDebugLevel() !== level
  setDefaultDebugLevel(level)
  if (changed) {
    log(
      `连接调试日志级别：${debugLevelLabel(level)}` +
        (level >= 1 ? `（输出 → BastionShell；同时写 ${debugLogFile()}）` : '')
    )
  }
}

export function getDebugLevel(): DebugLevel {
  return getDefaultDebugLevel()
}

/** 给人看的级别名（日志/提示用） */
export function debugLevelLabel(level: DebugLevel): string {
  if (level <= 0) return '关闭'
  if (level === 1) return '-v（阶段时间线）'
  if (level === 2) return '-vv（+ 细节）'
  return '-vvv（+ ssh2 协议日志）'
}

/** 调试日志落盘位置（只在级别 ≥ -v 时写；超过 5MB 轮转成 .1，只留一份旧文件） */
export function debugLogFile(): string {
  return path.join(configDir(), 'logs', 'bastion-debug.log')
}

const DEBUG_FILE_MAX_BYTES = 5 * 1024 * 1024

function appendDebugFile(msg: string): void {
  if (getDebugLevel() < 1) return
  try {
    const file = debugLogFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > DEBUG_FILE_MAX_BYTES) fs.renameSync(file, `${file}.1`)
    } catch {
      /* 文件还不存在 / 轮转失败都继续写 */
    }
    const d = new Date()
    const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
    const stamp =
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    fs.appendFileSync(file, `[${stamp}] ${msg}\n`, 'utf8')
  } catch {
    /* 写调试文件失败不能影响正常流程（比如磁盘满/没权限） */
  }
}

export function log(msg: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`
  outChannel().appendLine(line)
  appendDebugFile(msg)
}

/** 只在 -vv 及以上打的日志（旧的 `bastion.verboseLog: true` 也等价 -vv） */
export function logVerbose(msg: string): void {
  if (getDebugLevel() >= 2) log(msg)
}

/** 连接调试用的一行（低于级别忽略）；普通日志与它区分开，方便 grep `[连接调试]` */
export function logDebug(level: DebugLevel, msg: string): void {
  if (getDebugLevel() >= level) log(`[连接调试] ${msg}`)
}

// ── core 的 Logger 端口接在这里 ─────────────────────────────────────────
// core 不能 import vscode，所以它在启动时通过 configureCore 拿到 logger；
// 这里把 vscode 的 OutputChannel 适配成那个接口（verbose 走 -vv 及以上）。
let coreConfigured = false
export function wireCoreLogger(): void {
  if (coreConfigured) return
  coreConfigured = true
  configureCore({
    logger: {
      info: (m) => log(m),
      error: (m) => log(`[error] ${m}`),
      verbose: (m) => logVerbose(m)
    }
  })
}
