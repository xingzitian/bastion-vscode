#!/usr/bin/env node
/**
 * BastionShell CLI（A1：终端 + 单条执行；MCP 在 A2 接）。
 *
 * 用法：
 *   bastionshell list                       列出档案
 *   bastionshell run <档案> --exec "命令"    连一次、跑一条、打印输出与退出码（给测试/脚本用）
 *   bastionshell connect <档案>             交互式：裸模式直通本地终端
 *
 * 退出：`Ctrl-]`（telnet 习惯）。日志一律写 stderr —— stdout 是终端字节流，不能混。
 */

import * as fs from 'node:fs'
import { connectProfile, type EngineJumpHop } from '../engine/connect'
import { EngineSession } from '../engine/session'
import { findProfile, loadProfiles, profilesFilePath, type EngineProfile } from '../engine/profiles'
import { resolveJumpChain } from '../core/jumpChain'
import type { CliSessionEntry } from './host'
import type { Client } from 'ssh2'
import { CliHost } from './host'
import { addTermUrlToEndpoint, parseCliMcpClients, startCliMcp, type CliTlsFiles } from './mcp'
import { groupByIntent } from '../core/actionLedger'
import { renderActionsHtml } from '../core/actionPanelHtml'
import { fetchSecret } from '../core/secretLookup'
import { parseDebugLevelFromArgv, setDefaultDebugLevel, stripDebugFlags } from '../core/connectionDebug'
import { startTermServer } from './termServer'
import { startUiServer } from './uiServer'
import { buildExtraRoutes } from './extraRoutes'
import { runSyncCommand } from './syncCmd'
import { configDir } from '../core/config'

/** CLI 版本：跟扩展同号（同一份 core），先硬编码，发版时一起改 */
const VERSION = '0.4.26-cli'

/** 父进程还活着吗（Windows 上 signal 0 也能用） */
export function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 父进程死了就退出。
 *
 * 为什么必须要有：桌面（Wails）spawn 了我们。如果它被强杀（更新、崩溃、任务管理器结束任务），
 * 我们会变成**孤儿 node 进程**，继续占着 SSH 连接和端口 —— 2026-11-23 用户就是看到一堆
 * `node out/cli/main.js serve` 在跑。这里每 5 秒看一眼父进程，没了就收摊。
 */
export function exitWhenParentDies(parentPid: number, logFn: (m: string) => void = () => undefined): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (isAlive(parentPid)) return
    logFn(`父进程 ${parentPid} 已退出，跟着收尾`)
    clearInterval(timer)
    process.exit(0)
  }, 5000)
  timer.unref?.()
  return timer
}

/** 取 --host-key 策略（off / known_hosts / strict；CLI 参数优先于 BASTIONSHELL_HOST_KEY） */
export function parseHostKeyPolicy(argv: string[], env: NodeJS.ProcessEnv = process.env): 'off' | 'known_hosts' | 'strict' {
  const i = argv.indexOf('--host-key')
  const raw = i >= 0 ? argv[i + 1] ?? '' : env.BASTIONSHELL_HOST_KEY ?? ''
  const v = raw.trim().toLowerCase()
  return v === 'off' || v === 'strict' ? v : 'known_hosts'
}

/**
 * 本地 SSH 代理（SOCKS5 / HTTP CONNECT）：`--proxy socks5://127.0.0.1:7890` 或 `BASTIONSHELL_PROXY`。
 * 所有命令（run / connect / serve / ui）都认，优先级高于档案 proxy 与全局设置。
 *
 * ⚠️ 0.4.23 起 `ui` 的 `--proxy` 也按这个定义（本地 SSH 代理，界面开的会话也走它）；
 * 桌面 Go 壳那条「反向代理地址」改用 `--shell-base`（见 `cmdUi`）。
 */
function parseProxyArg(argv: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const i = argv.indexOf('--proxy')
  const v = (i >= 0 ? argv[i + 1] ?? '' : env.BASTIONSHELL_PROXY ?? '').trim()
  return v || undefined
}

/** 取 --known-hosts 路径（CLI 参数优先于 BASTIONSHELL_KNOWN_HOSTS） */
export function parseKnownHostsFile(argv: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const i = argv.indexOf('--known-hosts')
  const v = (i >= 0 ? argv[i + 1] ?? '' : env.BASTIONSHELL_KNOWN_HOSTS ?? '').trim()
  return v || undefined
}

/** 从 argv 里取 --parent-pid */
export function parseParentPid(argv: string[]): number | undefined {
  const i = argv.indexOf('--parent-pid')
  if (i < 0 || i + 1 >= argv.length) return undefined
  const n = Number(argv[i + 1])
  return Number.isFinite(n) && n > 0 ? n : undefined
}

const log = (msg: string): void => {
  process.stderr.write(`[bastion] ${msg}\n`)
}

function usage(): void {
  process.stderr.write(
    [
      '用法：',
      '  bastionshell list',
      '  bastionshell run <档案> --exec "命令"   （非交互，打印输出与退出码）',
      '  bastionshell connect <档案>            （交互式终端 + MCP；Ctrl-] 退出）',
      '  bastionshell serve [档案…]            （非交互：起会话 + MCP；支持 Docker 常驻模式）',
      '                                        --daemon：常驻模式（允许 0 档案启动、单会话断线不退出进程；环境变量 BASTIONSHELL_DAEMON=1）',
      '                                        --no-term：不启动网页终端端口（纯 MCP 容器推荐；BASTIONSHELL_NO_TERM=1）',
      '                                        --host <地址>：监听地址（默认 127.0.0.1；容器内对外设为 0.0.0.0；BASTIONSHELL_HOST）',
      '                                        --port <端口> / --strict-port：固定 MCP 端口（BASTIONSHELL_MCP_PORT / BASTIONSHELL_STRICT_PORT=1）',
      '                                        --token <令牌> / --clients <配置>：固定主令牌与多客户端权限令牌（BASTIONSHELL_MCP_TOKEN / BASTIONSHELL_MCP_CLIENTS）',
      '                                        --public-url <URL>：对外域名地址，如 https://mcp.example.com（BASTIONSHELL_PUBLIC_URL）',
      '                                        --tls-cert <PEM> --tls-key <PEM> [--tls-ca <PEM>]：原生 HTTPS（BASTIONSHELL_TLS_CERT/KEY/CA）',
      '                                        --passwords-stdin / --passwords-file <JSON>：密码表注入内存（Docker Secrets 可用）',
      '                                        --print-endpoint：打印机器可读端点行（宿主写端点文件）',
      '                                        --host-key=known_hosts|strict|off（默认 known_hosts：首次记录、之后必须一致）',
      '                                        --known-hosts <路径>（默认 ~/.ssh/known_hosts）',
      '  bastionshell ui [--port 18090] [--shell-base http://127.0.0.1:18091]   （桌面薄壳的界面后端）',
      '                                        --shell-base：Go 壳反向代理地址（桌面内部用，不是本地 SSH 代理）',
      '                                        --proxy：本地 SSH 代理（所有命令通用；界面开的会话也走它）',
      '  bastionshell sync <status|config|test|both|upload|download|export|import> …',
      '                                        云同步（WebDAV / S3 / SFTP / 快照导出导入；详情见 bastionshell sync --help）',
      '',
      '连接调试（所有命令都认；只加日志，不改超时与连接流程）：',
      '  -v / -vv / -vvv                       等价 ssh -v/-vv/-vvv；可叠加（-v -v -v = -vvv）',
      '                                        -v   阶段时间线：卡在哪一步、在等什么；等 >5s 打「⏳ 仍在等 …（已 Ns）」心跳',
      '                                        -vv  再加细节：代理/认证方式/主机密钥/重试',
      '                                        -vvv 再加 ssh2 协议级日志（KEX/算法/认证协商；ssh2> 前缀）',
      '                                        （也可以写环境变量 BASTIONSHELL_DEBUG=1|2|3|v|vv|vvv；与旗标取较大）',
      '  例：bastionshell run test --exec "hostname" -vvv    /    bastionshell connect test -vv',
      ''
    ].join('\n')
  )
}

/** 交互式读一次密码（不回显）：只在内存里用，不落盘 */
function readPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin
    process.stderr.write(prompt)
    const wasRaw = stdin.isTTY ? stdin.isRaw : false
    if (stdin.isTTY) stdin.setRawMode(true)
    stdin.resume()
    let buf = ''
    const onData = (d: Buffer): void => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          cleanup()
          process.stderr.write('\n')
          resolve(buf)
          return
        }
        if (ch === '\u0003') {
          cleanup()
          process.stderr.write('\n')
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1)
          continue
        }
        buf += ch
      }
    }
    const cleanup = (): void => {
      stdin.removeListener('data', onData)
      if (stdin.isTTY) stdin.setRawMode(wasRaw)
      stdin.pause()
    }
    stdin.on('data', onData)
  })
}

/**
 * 一次性密码表：桌面 spawn 时通过 **stdin** 传进来。
 *
 * 为什么不能走命令行参数：argv 会出现在进程列表里（`ps`/任务管理器），密码就泄漏了。
 * 格式是一行 JSON：`{"xzt":"密码","生产堡垒机":"密码"}`；只在内存，进程退出即丢。
 */
let passwordTable: Record<string, string> | undefined

async function loadPasswordTableFromStdin(enabled: boolean): Promise<void> {
  if (!enabled) return
  const chunks: Buffer[] = []
  await new Promise<void>((resolve) => {
    const stdin = process.stdin
    const done = (): void => resolve()
    stdin.on('data', (d: Buffer | string) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))))
    stdin.on('end', done)
    stdin.on('error', done)
    // 桌面写完就会关 stdin；万一没关，10s 后也继续（不能永远等）
    setTimeout(done, 10_000).unref?.()
  })
  const text = Buffer.concat(chunks).toString('utf8').trim()
  log(`stdin 收到 ${text.length} 字节（--passwords-stdin）`)
  if (!text) return
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    const table: Record<string, string> = {}
    for (const [k, v] of Object.entries(j)) if (typeof v === 'string') table[k] = v
    passwordTable = table
    log(`已收到 ${Object.keys(table).length} 个档案的密码（只在内存）`)
  } catch {
    log('stdin 里的密码表不是合法 JSON，忽略')
  }
}

async function ensurePassword(profileName: string, needPassword: boolean, promptLabel?: string): Promise<string | undefined> {
  if (!needPassword) return undefined
  const fromTable = passwordTable?.[profileName]
  if (fromTable) return fromTable
  return readPassword(promptLabel ?? `档案「${profileName}」的密码（只留在内存）：`)
}

/**
 * 解析并收集一条档案的跳板链及每跳密码（在询问目标密码前先校验链合法性，防止半路报错）。
 * - `allowPrompt=false`（AI bastion_connect 非交互路径）：缺密码直接抛可读错误；
 * - `secretLookup`：可选现取凭据回调（ui 模式的 DPAPI）。
 */
async function prepareJumpHops(
  profile: EngineProfile,
  allProfiles: readonly EngineProfile[],
  opts: { allowPrompt: boolean; secretLookup?: (name: string) => Promise<string | undefined> }
): Promise<EngineJumpHop[]> {
  if (!profile.jump?.trim()) return []
  const chain = resolveJumpChain(profile, allProfiles)
  if (chain.error) throw new Error(chain.error)
  const hops: EngineJumpHop[] = []
  for (const rawHop of chain.hops) {
    const hop = rawHop as EngineProfile
    let pw: string | undefined
    if (hop.authMethod !== 'key') {
      const live = opts.secretLookup ? await opts.secretLookup(hop.name) : undefined
      pw = live || passwordTable?.[hop.name]
      if (!pw) {
        if (!opts.allowPrompt) {
          throw new Error(
            `跳板机「${hop.name}」是密码认证：当前没有可用密码（请先保存该跳板机密码或通过 --passwords-stdin 提供）`
          )
        }
        pw = await readPassword(`跳板机「${hop.name}」的密码（${hop.username}@${hop.host}，只留在内存）：`)
      }
    }
    hops.push({ profile: hop, password: pw })
  }
  return hops
}

async function cmdList(): Promise<number> {
  const list = loadProfiles()
  if (list.length === 0) {
    process.stderr.write(`没有档案：${profilesFilePath()}\n`)
    return 1
  }
  for (const p of list) {
    const extras: string[] = []
    if (p.jump) extras.push(`jump:${p.jump}`)
    if (p.aliases && p.aliases.length > 0) extras.push(`别名:${p.aliases.join(',')}`)
    const suffix = extras.length > 0 ? `\t${extras.join(' ')}` : ''
    process.stdout.write(
      `${p.name}\t${p.username}@${p.host}:${p.port}\t${p.mode}\t${p.authMethod === 'key' ? '密钥' : '密码'}${suffix}\n`
    )
  }
  return 0
}

async function cmdRun(name: string, command: string): Promise<number> {
  await loadPasswordTableFromStdin(process.argv.includes('--passwords-stdin'))
  const allProfiles = loadProfiles()
  const profile = findProfile(name)
  if (!profile) {
    process.stderr.write(`找不到档案「${name}」（文件：${profilesFilePath()}）\n`)
    return 2
  }
  const jumpHops = await prepareJumpHops(profile, allProfiles, { allowPrompt: true })
  const password = await ensurePassword(profile.name, profile.authMethod !== 'key')
  const conn = await connectProfile(profile, {
    password,
    jumpHops,
    log,
    proxy: parseProxyArg(process.argv),
    hostKey: parseHostKeyPolicy(process.argv),
    knownHostsFile: parseKnownHostsFile(process.argv)
  })
  const session = new EngineSession(profile.name, conn.channel, { log })
  try {
    // 先等 shell 就绪：否则登录 banner 会被算进这次命令的输出
    await session.waitShellReady()
    const r = await session.exec(command, { maxMs: 5 * 60_000 })
    process.stdout.write(r.text + (r.text.endsWith('\n') ? '' : '\n'))
    if (!r.markerSeen) log('没等到结束哨兵（命令可能仍在跑）')
    log(`退出码=${r.exitCode ?? '未知'}｜耗时 ${Math.round(r.elapsedMs / 1000)}s`)
    return r.exitCode ?? (r.markerSeen ? 0 : 1)
  } finally {
    session.close()
    conn.client.end()
  }
}

async function cmdConnect(name: string): Promise<number> {
  await loadPasswordTableFromStdin(process.argv.includes('--passwords-stdin'))
  const allProfiles = loadProfiles()
  const profile = findProfile(name)
  if (!profile) {
    process.stderr.write(`找不到档案「${name}」（文件：${profilesFilePath()}）\n`)
    return 2
  }
  if (!process.stdin.isTTY) {
    process.stderr.write('connect 需要交互式终端（stdin 不是 TTY）。脚本里请用 run。\n')
    return 2
  }
  const jumpHops = await prepareJumpHops(profile, allProfiles, { allowPrompt: true })
  const password = await ensurePassword(profile.name, profile.authMethod !== 'key')
  log(`连接 ${profile.username}@${profile.host}:${profile.port} …`)
  const cols = process.stdout.columns || 120
  const rows = process.stdout.rows || 30
  const conn = await connectProfile(profile, {
    password,
    jumpHops,
    log,
    cols,
    rows,
    proxy: parseProxyArg(process.argv),
    hostKey: parseHostKeyPolicy(process.argv),
    knownHostsFile: parseKnownHostsFile(process.argv)
  })
  const session = new EngineSession(profile.name, conn.channel, { log })
  // 先把登录 banner 收完再进交互（否则它会刷在用户第一屏的最上面，还会被当成输出）
  await session.waitShellReady()

  // MCP：一进程一条会话；端口随机（不抢扩展的 39311），端点写 ~/.bastionshell/mcp-cli.json
  const sessionId = `s-${process.pid.toString(16)}`
  const host = new CliHost({
    sessions: [{ id: sessionId, profile, session, client: conn.client }],
    version: VERSION,
    log: (m) => log(m)
  })
  let mcp: Awaited<ReturnType<typeof startCliMcp>> | undefined
  try {
    mcp = await startCliMcp({ host, version: VERSION, profileName: profile.name, sessionId, log })
    log(`MCP 已启动：${mcp.url}（token 在 ${mcp.file}）`)
    log('AI 客户端配置：{"url":"' + mcp.url + '","headers":{"Authorization":"Bearer <token>"}}')
  } catch (e) {
    log(`MCP 启动失败（终端仍可用）：${(e as Error).message}`)
  }
  log(`已连上（${conn.readyMs}ms）。Ctrl-] 退出。`)

  const stdout = process.stdout
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()

  // 远端 → 本地（原始字节，不加工）
  session.onData((d) => stdout.write(d))

  // 本地 → 远端；Ctrl-] 退出
  const onStdin = (d: Buffer): void => {
    if (d.length === 1 && d[0] === 0x1d) {
      void mcp?.close()
      session.close()
      conn.client.end()
      restore()
      log('已退出')
      process.exit(0)
    }
    session.write(d)
  }
  stdin.on('data', onStdin)

  const onResize = (): void => session.resize(stdout.columns || 120, stdout.rows || 30)
  process.on('SIGWINCH', onResize)
  onResize()

  const restore = (): void => {
    process.removeListener('SIGWINCH', onResize)
    stdin.removeListener('data', onStdin)
    if (stdin.isTTY) stdin.setRawMode(false)
    stdin.pause()
  }

  session.onClose(() => {
    void mcp?.close()
    restore()
    log('远端会话已关闭')
    conn.client.end()
    process.exit(0)
  })

  return await new Promise<number>(() => {
    /* 直到 Ctrl-] / 远端关闭 */
  })
}

function loadPasswordTableFromFile(filePath: string | undefined): void {
  const fp = (filePath ?? '').trim()
  if (!fp) return
  try {
    const text = fs.readFileSync(fp, 'utf8').trim()
    if (!text) return
    const j = JSON.parse(text) as Record<string, unknown>
    const table: Record<string, string> = { ...(passwordTable ?? {}) }
    for (const [k, v] of Object.entries(j)) if (typeof v === 'string') table[k] = v
    passwordTable = table
    log(`已从 ${fp} 读取 ${Object.keys(table).length} 个档案密码（只在内存）`)
  } catch (e) {
    throw new Error(`读取密码表文件失败（${fp}）：${(e as Error).message}`)
  }
}

function isTruthyEnv(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? '').trim())
}

interface ServeOptions {
  names: string[]
  mcpFile?: string
  mcpPort?: number
  termPort?: number
  bindHost?: string
  strictPort?: boolean
  token?: string
  clientsRaw?: string
  publicUrl?: string
  tlsCert?: string
  tlsKey?: string
  tlsCa?: string
  passwordsFile?: string
  daemon?: boolean
  noTerm?: boolean
}

/**
 * `serve`：非交互的"守护进程"模式 —— 起会话 + MCP，把远端输出实时打到当前终端。
 *
 * 加上 `--daemon`（或 `BASTIONSHELL_DAEMON=1`）时进入持久容器模式：
 *   - 允许 0 个初始档案启动（AI 按需用 `bastion_connect` 建立会话）；
 *   - 单条 SSH 会话断开只记录日志、不退出进程；
 *   - 支持 `--host 0.0.0.0`、`--port 39311 --strict-port`、`--token`、`--clients`、
 *     `--tls-cert/--tls-key`（原生 HTTPS）、`--public-url`（域名）与 `--no-term`。
 */
async function cmdServe(opts: ServeOptions): Promise<number> {
  await loadPasswordTableFromStdin(process.argv.includes('--passwords-stdin'))
  loadPasswordTableFromFile(opts.passwordsFile ?? process.env.BASTIONSHELL_PASSWORDS_FILE)
  const parentPid = parseParentPid(process.argv)
  if (parentPid) exitWhenParentDies(parentPid, log)

  const daemon = opts.daemon || isTruthyEnv(process.env.BASTIONSHELL_DAEMON)
  const noTerm = opts.noTerm || isTruthyEnv(process.env.BASTIONSHELL_NO_TERM)
  const bindHost = (opts.bindHost ?? process.env.BASTIONSHELL_HOST ?? '').trim() || '127.0.0.1'
  const envPort = Number(process.env.BASTIONSHELL_MCP_PORT)
  const mcpPort = opts.mcpPort ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : undefined)
  const envTermPort = Number(process.env.BASTIONSHELL_TERM_PORT)
  const termPort = opts.termPort ?? (Number.isFinite(envTermPort) && envTermPort > 0 ? envTermPort : undefined)
  const strictPort = opts.strictPort || isTruthyEnv(process.env.BASTIONSHELL_STRICT_PORT)
  const explicitToken = (opts.token ?? process.env.BASTIONSHELL_MCP_TOKEN ?? '').trim() || undefined
  const clients = parseCliMcpClients(opts.clientsRaw ?? process.env.BASTIONSHELL_MCP_CLIENTS)
  const publicUrl = (opts.publicUrl ?? process.env.BASTIONSHELL_PUBLIC_URL ?? '').trim() || undefined
  const mcpFile = opts.mcpFile ?? ((process.env.BASTIONSHELL_MCP_FILE ?? '').trim() || undefined)

  const certFile = (opts.tlsCert ?? process.env.BASTIONSHELL_TLS_CERT ?? '').trim()
  const keyFile = (opts.tlsKey ?? process.env.BASTIONSHELL_TLS_KEY ?? '').trim()
  const caFile = (opts.tlsCa ?? process.env.BASTIONSHELL_TLS_CA ?? '').trim() || undefined
  if ((certFile && !keyFile) || (!certFile && keyFile)) {
    process.stderr.write('启用原生 HTTPS 需要同时提供 --tls-cert 与 --tls-key（或 BASTIONSHELL_TLS_CERT 与 BASTIONSHELL_TLS_KEY）\n')
    return 2
  }
  const tls: CliTlsFiles | undefined = certFile && keyFile ? { certFile, keyFile, caFile } : undefined

  if (!daemon && opts.names.length === 0) {
    process.stderr.write('serve 需要至少一个档案名（可多个：serve a b c；无初始会话常驻请加 --daemon）\n')
    return 2
  }
  // 逐条连接：口令认证的档案会各问一次（不落盘）；密钥认证直接连；支持跳板链
  const allProfiles = loadProfiles()
  const entries: Array<{ id: string; profile: EngineProfile; session: EngineSession; client: Client }> = []
  for (const name of opts.names) {
    const profile = findProfile(name)
    if (!profile) {
      if (daemon) {
        log(`⚠ 找不到初始档案「${name}」（常驻模式继续运行，请检查 ${profilesFilePath()}）`)
        continue
      }
      process.stderr.write(`找不到档案「${name}」（文件：${profilesFilePath()}）\n`)
      return 2
    }
    try {
      const jumpHops = await prepareJumpHops(profile, allProfiles, { allowPrompt: !daemon && process.stdin.isTTY })
      const password = daemon
        ? profile.authMethod !== 'key'
          ? passwordTable?.[profile.name]
          : undefined
        : await ensurePassword(profile.name, profile.authMethod !== 'key')
      log(`连接 ${profile.name}（${profile.username}@${profile.host}:${profile.port}）…`)
      const conn = await connectProfile(profile, {
        password,
        jumpHops,
        log,
        proxy: parseProxyArg(process.argv),
        hostKey: parseHostKeyPolicy(process.argv),
        knownHostsFile: parseKnownHostsFile(process.argv)
      })
      const session = new EngineSession(profile.name, conn.channel, { log })
      await session.waitShellReady()
      session.onData((d) => process.stdout.write(d))
      entries.push({ id: `s-${process.pid.toString(16)}-${entries.length + 1}`, profile, session, client: conn.client })
      log(`  ✅ ${profile.name} 已连上（${conn.readyMs}ms）`)
    } catch (e) {
      if (!daemon) throw e
      log(`⚠ 初始档案「${profile.name}」连接失败（常驻模式继续运行）：${(e as Error).message}`)
    }
  }

  const sessionId = entries[0]?.id ?? '(none)'
  // AI 新建连接（bastion_connect）：连上后追加到会话表里
  let extraSeq = 0
  const connectSession = async (profileName: string): Promise<CliSessionEntry> => {
    const latestProfiles = loadProfiles()
    const p2 = findProfile(profileName)
    if (!p2) throw new Error(`找不到档案「${profileName}」（${profilesFilePath()}）`)
    const jumpHops = await prepareJumpHops(p2, latestProfiles, { allowPrompt: false })
    if (p2.authMethod !== 'key' && !passwordTable?.[p2.name]) {
      throw new Error(
        `档案「${p2.name}」是密码认证：AI 这条路没有密码可用。` +
          `请改用密钥认证，或在启动时通过 --passwords-stdin / --passwords-file 注入密码（只在内存，不落盘）`
      )
    }
    const pw = p2.authMethod !== 'key' ? passwordTable?.[p2.name] : undefined
    const conn = await connectProfile(p2, {
      password: pw,
      jumpHops,
      log,
      proxy: parseProxyArg(process.argv),
      hostKey: parseHostKeyPolicy(process.argv),
      knownHostsFile: parseKnownHostsFile(process.argv)
    })
    const s2 = new EngineSession(p2.name, conn.channel, { log })
    await s2.waitShellReady()
    if (!daemon) s2.onData((d) => process.stdout.write(d))
    extraSeq += 1
    const id = `s-${process.pid.toString(16)}-${entries.length + extraSeq}`
    if (daemon) {
      s2.onClose(() => {
        log(`会话 ${id}（${p2.name}）已断开（常驻模式保持运行，可通过 bastion_connect 重连）`)
        try {
          conn.client.end()
        } catch {
          /* ignore */
        }
      })
    }
    return { id, profile: p2, session: s2, client: conn.client }
  }
  const host = new CliHost({
    sessions: entries,
    version: VERSION,
    log: (m) => log(m),
    connectSession
  })
  const mcp = await startCliMcp({
    host,
    version: VERSION,
    profileName: entries.length > 0 ? entries.map((e) => e.profile.name).join('+') : '(daemon)',
    sessionId,
    log,
    bindHost,
    port: mcpPort,
    strictPort,
    token: explicitToken,
    clients,
    tls,
    publicUrl,
    healthInfo: () => ({
      mode: daemon ? 'daemon' : 'serve',
      activeSessions: host.activeSessionCount(),
      totalSessions: host.totalSessionCount(),
      workingJobs: host.workingCount()
    }),
    endpointFile: mcpFile,
    // 桌面 spawn 时用 --print-endpoint：CLI 不写文件，宿主自己写（子进程写文件会 EPERM）
    writeEndpoint: !process.argv.includes('--print-endpoint')
  })
  log(`MCP 已启动：${mcp.url}（监听 ${bindHost}:${mcp.port}${tls ? '，原生 HTTPS' : ''}；健康检查 /healthz）`)
  if (clients.length > 0) {
    log(`已加载 ${clients.length} 个客户端权限令牌：${clients.map((c) => `${c.label}(${c.scope})`).join('、')}`)
  }
  log(`端点文件：${mcp.file}`)

  // 网页终端 + 只读面板：纯 MCP 常驻（--no-term 或 0 初始会话 daemon）时不开额外端口
  let term: Awaited<ReturnType<typeof startTermServer>> | undefined
  if (!noTerm && entries.length > 0) {
    term = await startTermServer({
      sessions: entries.map((e) => ({ id: e.id, name: e.profile.name, session: e.session })),
      token: mcp.token,
      port: termPort,
      bindHost,
      title: entries.map((e) => e.profile.name).join('+'),
      log: (m) => log(m),
      // 行动面板的实时数据：账本 + 在跑数量 + 取消 + 变更推送
      panel: {
        async actions(sid, limit) {
          const records = await host.ledgerRecords(sid, limit)
          const groups = groupByIntent(records)
          return { html: renderActionsHtml(groups), groupsTotal: groups.length }
        },
        working: () => host.workingCount(),
        cancel: (jobId) => host.cancelJob(jobId),
        subscribe: (cb) => host.subscribe(cb)
      }
    })
  }
  if (process.argv.includes('--print-endpoint')) {
    // 机器可读：桌面据此自己写 mcp.json
    log('端点：' + JSON.stringify({ url: mcp.url, token: mcp.token, termUrl: term?.url ?? '', port: mcp.port, actualPort: mcp.port, legacy: mcp.legacy }))
  } else if (term) {
    addTermUrlToEndpoint(term.url, mcp.file)
  }

  if (term) log(`浏览器打开：${term.url}`)
  log(
    daemon
      ? '常驻 MCP 模式已就绪（会话断开不退出；AI 可随时通过 bastion_connect 按需建连；SIGTERM/SIGINT 优雅退出）。'
      : 'serve 模式：远端输出会实时打在这里；Ctrl-C 退出。'
  )

  const shutdown = async (): Promise<void> => {
    try {
      await term?.close()
      await mcp.close()
    } catch {
      /* ignore */
    }
    for (const e of entries) {
      e.session.close()
      e.client.end()
    }
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  for (const e of entries) {
    e.session.onClose(() => {
      if (daemon) {
        log(`会话 ${e.id}（${e.profile.name}）已断开（常驻模式保持运行）`)
        try {
          e.client.end()
        } catch {
          /* ignore */
        }
      } else {
        void shutdown()
      }
    })
  }
  return await new Promise<number>(() => {
    /* 长驻 */
  })
}

/**
 * `ui`：只跑「界面后端」—— 把桌面 React 界面要的 HTTP + WS 协议实现在这个进程里。
 *
 * 用法：bastionshell ui [--port 18090] [--shell-base http://127.0.0.1:18091] [--proxy socks5://…]
 * 然后把桌面界面的 API 地址指到它（默认就是 18090，所以界面不用改）。
 *
 * 两个「代理」别混：
 *   - `--shell-base`：Go 壳反向代理地址（secret/upload/pick-files/credentials/verify-user/shell/
 *     快捷命令/转发规则等壳能力转发给它）。桌面 `shell_cli.go` 启动时传它。
 *     ⚠️ 0.4.23 前这个地址也叫 `--proxy` —— 和 0.4.13 的本地 SSH 代理撞名，导致桌面 UI 连不上机器。
 *   - `--proxy`：本地 SSH 代理（SOCKS5 / HTTP CONNECT），界面开的会话也走它（与 run/connect/serve 一致）。
 */
async function cmdUi(port: number | undefined, proxyBase?: string, mcpPort?: number, mcpFile?: string): Promise<number> {
  // 会话表 + MCP 都在这个进程里：界面开的会话对 AI 可见（统一核心：一份会话、一份语义）
  // 父进程（桌面 exe）被强杀时跟着收摊 —— 否则会变成占着 18090 的孤儿：
  // 下一个 exe 起不来（端口被占），界面连上去却是个不响应的后端（2026-11-23 踩到）。
  const uiParentPid = parseParentPid(process.argv)
  if (uiParentPid) exitWhenParentDies(uiParentPid, log)
  // 档案密码：桌面经 stdin 交过来（DPAPI 解密后的明文，只在内存里）。
  // 有它，AI 的 bastion_connect 才能连密码认证的档案 —— 与 serve 模式同一套机制。
  await loadPasswordTableFromStdin(process.argv.includes('--passwords-stdin'))
  let seq = 0
  // AI 新建连接（bastion_connect）：和 serve 模式同一份实现，区别只是新会话也注册进宿主，
  // 而且它的远端输出会经 WS 推给界面（不写 stdout，免得和日志混在一起）。
  //
  // 密码优先**现取**（proxyBase → Go 的 DPAPI 接口），stdin 那份表只当兜底：
  // 启动快照会过时 —— 用户在界面里"清除已保存的密码"之后，快照里那份旧密码
  // 还能被 AI 拿去连（2026-11-27 报的"清理不掉"桌面版就是这个）。
  const liveSecret = proxyBase ? (name: string) => fetchSecret(proxyBase, name) : undefined
  const resolveUiSecret = async (name: string): Promise<string> => {
    const live = liveSecret ? await liveSecret(name) : undefined
    return live || passwordTable?.[name] || ''
  }
  const connectSession = async (profileName: string): Promise<CliSessionEntry> => {
    const latestProfiles = loadProfiles()
    const p = findProfile(profileName)
    if (!p) throw new Error(`找不到档案「${profileName}」（${profilesFilePath()}）`)
    const jumpHops = await prepareJumpHops(p, latestProfiles, { allowPrompt: false, secretLookup: liveSecret })
    const needPw = p.authMethod !== 'key'
    let pw = ''
    if (needPw) {
      const live = liveSecret ? await liveSecret(p.name) : undefined
      pw = live ?? passwordTable?.[p.name] ?? ''
      if (!pw) {
        throw new Error(
          `档案「${p.name}」是密码认证，但本机没有它的密码（DPAPI 里没存过，网络也不好到这里去现问）。` +
            `请先在桌面里用 ⚡ 连一次并勾选保存密码，或在界面上新建连接。`
        )
      }
      if (live) log(`已从 DPAPI 现取「${p.name}」的密码（${live.length} 字符，只在内存里）`)
    }
    const conn = await connectProfile(p, {
      password: pw,
      jumpHops,
      log,
      proxy: parseProxyArg(process.argv),
      hostKey: parseHostKeyPolicy(process.argv),
      knownHostsFile: parseKnownHostsFile(process.argv)
    })
    const s = new EngineSession(p.name, conn.channel, { log })
    const shellReady = await s.waitShellReady()
    if (!shellReady) {
      // 堡垒机档案登录后停在菜单上（选资产/选用户/输动态码），AI 走不下去。
      // 宁可如实报错，也不要返回"已连接"让 AI 对着菜单发命令。
      s.close()
      conn.client.end()
      throw new Error(
        `档案「${p.name}」登录后没有到达 shell 提示符（${p.mode === 'bastion' ? '堡垒机菜单需要人选择资产/用户' : '可能还需要交互认证'}）。` +
          `请在界面里手动连它，再用 listSessions 拿会话 id。`
      )
    }
    seq += 1
    const id = `s-${process.pid.toString(16)}-${seq}`
    // 注意：**不要**在这里 host.addSession —— CliHost.connect() 拿到 entry 后自己会 add，
    // 两边都加会撞 id（"会话 id 冲突：s-xxxx-1"，2026-11-23 实测）。
    log(`AI 新建连接：${p.name}（${p.username}@${p.host}:${p.port}）→ ${id}`)
    return { id, profile: p, session: s, client: conn.client }
  }
  const host = new CliHost({ sessions: [], version: VERSION, log: (m) => log(m), connectSession })
  let mcp: Awaited<ReturnType<typeof startCliMcp>> | undefined
  try {
    mcp = await startCliMcp({
      host,
      version: VERSION,
      profileName: '(界面)',
      sessionId: '(none)',
      port: mcpPort ?? 0,
      endpointFile: mcpFile,
      // --print-endpoint：由宿主（Go）自己写端点文件 —— 子进程写 %APPDATA% 可能被拒
      writeEndpoint: !process.argv.includes('--print-endpoint'),
      log
    })
    log(`MCP 已启动：${mcp.url}（会话由界面 / bastion_connect 提供）`)
    if (process.argv.includes('--print-endpoint')) {
      log('端点：' + JSON.stringify({ url: mcp.url, token: mcp.token, termUrl: '', port: mcp.port, actualPort: mcp.port, legacy: mcp.legacy }))
    }
  } catch (e) {
    log(`MCP 启动失败（界面仍可用）：${(e as Error).message}`)
  }
  const srv = await startUiServer({
    port,
    proxyBase,
    proxy: parseProxyArg(process.argv),
    secrets: resolveUiSecret,
    hostKey: parseHostKeyPolicy(process.argv),
    knownHostsFile: parseKnownHostsFile(process.argv),
    log,
    mcp: mcp ? { url: mcp.url, token: mcp.token, port: mcp.port, portFallback: mcp.portFallback, file: mcp.file } : undefined,
    // 额外路由：部署（多阶段/报告/重跑）、云同步、传输历史、ssh-config 候选、监控
    extraRoutes: (() => {
      const extra = buildExtraRoutes()
      return (req, res, url) =>
        extra(req, res, url, {
          profiles: loadProfiles(),
          secrets: resolveUiSecret,
          proxy: parseProxyArg(process.argv),
          hostKey: parseHostKeyPolicy(process.argv),
          knownHostsFile: parseKnownHostsFile(process.argv),
          log,
          host,
          sharedDir: configDir()
        })
    })(),
    hostSessions: () => host.sessionList(),
    onSession: ({ profile, session, client }) => {
      seq += 1
      const id = `s-${process.pid.toString(16)}-${seq}`
      host.addSession({ id, profile: { ...profile, name: `${profile.name}（界面）` }, session, client })
      return id
    }
  })
  log(`界面后端：http://127.0.0.1:${srv.port}/  （/api/profiles、/api/mcp-info、WS /ws）`)
  log(
    proxyBase
      ? `壳能力（secret/upload/pick-files/credentials/verify-user/shell、快捷命令与转发规则）由 Go 壳后端 ${proxyBase} 提供，其余全在这一个进程里。Ctrl-C 退出。`
      : '未配置 --shell-base：壳能力（/api/secret、/api/upload 等）会返回 501。Ctrl-C 退出。'
  )
  const shutdown = async (): Promise<void> => {
    try {
      await mcp?.close()
      await srv.close()
    } catch {
      /* ignore */
    }
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  return await new Promise<number>(() => {
    /* 长驻 */
  })
}

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2)
  // 连接调试级别：-v / -vv / -vvv（或环境变量 BASTIONSHELL_DEBUG）。只加日志，不改流程。
  // 先把调试旗标从 argv 里摘掉 —— 它们放在命令前/后都行，且不能被当成档案名。
  setDefaultDebugLevel(parseDebugLevelFromArgv(rawArgs, process.env))
  // 摘掉调试旗标（放在命令前/后都行）——但 `--exec` 的值可能是任意命令（甚至 "-v"），要原样保留。
  const [cmd, ...rest] = stripDebugFlags(rawArgs)
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage()
    return cmd ? 0 : 1
  }
  if (cmd === 'list') return cmdList()
  if (cmd === 'sync') {
    await loadPasswordTableFromStdin(process.argv.includes('--passwords-stdin'))
    return runSyncCommand(rest, {
      readSecret: readPassword,
      passwordTable,
      proxy: parseProxyArg(process.argv),
      hostKey: parseHostKeyPolicy(process.argv),
      knownHostsFile: parseKnownHostsFile(process.argv)
    })
  }
  if (cmd === 'run') {
    const name = rest[0]
    const i = rest.indexOf('--exec')
    const command = i >= 0 ? rest[i + 1] : ''
    if (!name || !command) {
      usage()
      return 2
    }
    return cmdRun(name, command)
  }
  if (cmd === 'connect') {
    const name = rest[0]
    if (!name) {
      usage()
      return 2
    }
    return cmdConnect(name)
  }
  if (cmd === 'ui') {
    let port: number | undefined
    let proxyBase: string | undefined
    let mcpPort: number | undefined
    let mcpFile: string | undefined
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--port') {
        const n = Number(rest[++i])
        port = Number.isFinite(n) ? n : undefined
      } else if (rest[i] === '--shell-base') {
        // Go 壳反向代理地址（secret/upload/pick-files/forwards/credentials/verify-user 转给它）。
        // ⚠️ 以前这里叫 `--proxy`，0.4.13 起 `--proxy` 归「本地 SSH 代理」，两者语义冲突；
        // 0.4.23 起分开：`--proxy` = 本地代理（界面开的会话也走它），`--shell-base` = Go 壳地址。
        proxyBase = rest[++i]
      } else if (rest[i] === '--mcp-port') {
        const n = Number(rest[++i])
        mcpPort = Number.isFinite(n) ? n : undefined
      } else if (rest[i] === '--mcp-file') {
        mcpFile = rest[++i]
      }
    }
    return cmdUi(port, proxyBase, mcpPort, mcpFile)
  }
  if (cmd === 'serve') {
    const opts: ServeOptions = { names: [] }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if (a === '--mcp-file') {
        opts.mcpFile = rest[++i]
        continue
      }
      if (a === '--port') {
        const n = Number(rest[++i])
        opts.mcpPort = Number.isFinite(n) ? n : undefined
        continue
      }
      if (a === '--term-port') {
        const n = Number(rest[++i])
        opts.termPort = Number.isFinite(n) ? n : undefined
        continue
      }
      if (a === '--host') {
        opts.bindHost = rest[++i]
        continue
      }
      if (a === '--token') {
        opts.token = rest[++i]
        continue
      }
      if (a === '--clients') {
        opts.clientsRaw = rest[++i]
        continue
      }
      if (a === '--public-url') {
        opts.publicUrl = rest[++i]
        continue
      }
      if (a === '--tls-cert') {
        opts.tlsCert = rest[++i]
        continue
      }
      if (a === '--tls-key') {
        opts.tlsKey = rest[++i]
        continue
      }
      if (a === '--tls-ca') {
        opts.tlsCa = rest[++i]
        continue
      }
      if (a === '--passwords-file') {
        opts.passwordsFile = rest[++i]
        continue
      }
      if (a === '--daemon') {
        opts.daemon = true
        continue
      }
      if (a === '--no-term') {
        opts.noTerm = true
        continue
      }
      if (a === '--strict-port') {
        opts.strictPort = true
        continue
      }
      if (a === '--parent-pid') {
        i++ // 值不能当档案名
        continue
      }
      // 带值的全局参数（本地代理 / 主机指纹策略）：值不能当档案名
      // （桌面 ⚡/🗂 启动 serve 时会追加 `--proxy <url>`；漏了这行会把 socks5://… 当成档案名 → 起不来）
      if (a === '--proxy' || a === '--host-key' || a === '--known-hosts') {
        i++
        continue
      }
      if (a.startsWith('--')) continue
      opts.names.push(a)
    }
    return cmdServe(opts)
  }
  usage()
  return 2
}

// 入口守卫：只有**直接运行**这个文件时才执行 main()。
// 否则任何 require 它的检查（scripts/check-load.mjs 会把 out/ 里每个模块都加载一遍）
// 都会把 CLI 真跑起来 → 打印用法 → process.exit(1)，把检查本身弄挂。
if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`[bastion] 失败：${e instanceof Error ? e.message : String(e)}\n`)
      process.exit(1)
    })
}
