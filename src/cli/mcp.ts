/**
 * CLI 宿主的 MCP 端点。
 *
 * 复用 `core/mcpServer`（HTTP + 双代际协议）与 `core/mcpTools`（工具语义），
 * 这里只做三件事：起服务、写端点文件、退出时收尾。
 *
 * 两种端点文件：
 *   - 默认 `mcp-cli.json`（CLI 自己的一份，和扩展的 `mcp.json` 互不覆盖）；
 *   - `--mcp-file …\mcp.json --port 39311`：**接管旧身份**（桌面版以前写的那份，
 *     schema 也按旧格式写），这样现有客户端配置一个字都不用改 —— B 阶段落地前必须走这条。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  newMcpToken,
  startMcpHttpServer,
  type McpClientToken,
  type McpHttpHandle,
  type McpScope,
  type McpTlsOptions
} from '../core/mcpServer'
import { MCP_TOOL_DEFS } from '../core/mcpTools'
import { loadActionRecords } from '../core/actionLedgerIo'
import type { CliHost } from './host'

export interface CliMcp {
  url: string
  port: number
  token: string
  portFallback: boolean
  file: string
  /** true = 这个文件是旧桌面版的 mcp.json（schema 也按旧的写） */
  legacy: boolean
  close(): Promise<void>
}

export function cliMcpFile(): string {
  const override = (process.env.BASTIONSHELL_SHARED_DIR ?? '').trim()
  const dir = override || path.join(os.homedir(), '.bastionshell')
  return path.join(dir, 'mcp-cli.json')
}

/** 读旧端点文件里的 token（接管身份时复用，客户端配置才不用改） */
function reusedToken(file: string): string | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown }
    return typeof j.token === 'string' && j.token.length > 0 ? j.token : undefined
  } catch {
    return undefined
  }
}

export interface CliTlsFiles {
  certFile: string
  keyFile: string
  caFile?: string
}

/**
 * 解析环境变量 / 参数传入的额外客户端令牌（支持两种格式）：
 *   1. JSON 数组：`[{"label":"readonly-ci","scope":"observer","token":"..."}]`
 *   2. 逗号分隔简写：`readonly-ci:observer:<token>,ops:operator:<token2>`
 */
export function parseCliMcpClients(raw: string | undefined): McpClientToken[] {
  const text = (raw ?? '').trim()
  if (!text) return []
  const validScope = (s: unknown): McpScope | undefined =>
    s === 'observer' || s === 'operator' || s === 'full' ? s : undefined
  if (text.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      throw new Error(`BASTIONSHELL_MCP_CLIENTS / --clients 不是合法 JSON：${(e as Error).message}`)
    }
    if (!Array.isArray(parsed)) throw new Error('BASTIONSHELL_MCP_CLIENTS / --clients 必须是 JSON 数组')
    const out: McpClientToken[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const label = typeof o.label === 'string' ? o.label.trim() : ''
      const token = typeof o.token === 'string' ? o.token.trim() : ''
      const scope = validScope(o.scope)
      if (!label || !token || !scope) {
        throw new Error(`无效的客户端令牌项（需要 label / token 与 scope=observer|operator|full）：${JSON.stringify(item)}`)
      }
      out.push({ label, scope, token })
    }
    return out
  }
  const out: McpClientToken[] = []
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const segs = part.split(':')
    if (segs.length < 3) {
      throw new Error(`无效的客户端令牌简写「${part}」（格式：label:observer|operator|full:token）`)
    }
    const label = segs[0].trim()
    const scope = validScope(segs[1].trim())
    const token = segs.slice(2).join(':').trim()
    if (!label || !scope || !token) {
      throw new Error(`无效的客户端令牌简写「${part}」（scope 必须为 observer / operator / full）`)
    }
    out.push({ label, scope, token })
  }
  return out
}

export interface StartCliMcpOptions {
  host: CliHost
  version: string
  profileName: string
  sessionId: string
  log?: (msg: string) => void
  /** 监听地址（默认 127.0.0.1；Docker 对外暴露时设为 0.0.0.0） */
  bindHost?: string
  /** 0/省略 = 系统分配 */
  port?: number
  /** 严格端口：被占直接报错，不退回随机端口（容器固定端口用） */
  strictPort?: boolean
  /** 显式固定主令牌（如 BASTIONSHELL_MCP_TOKEN）；未传时复用端点文件或随机生成 */
  token?: string
  /** 额外签发的多客户端受限令牌（observer / operator / full） */
  clients?: McpClientToken[]
  /** 原生 TLS 证书文件（cert + key）；不传则走 HTTP（或由前端 Caddy/Nginx 反代 TLS） */
  tls?: CliTlsFiles
  /** 对外域名地址（如 https://mcp.example.com）；用于端点文件与日志打印 */
  publicUrl?: string
  /** /healthz 附带状态 */
  healthInfo?: () => Record<string, unknown>
  /** 端点文件（默认 mcp-cli.json） */
  endpointFile?: string
  /** 强制新 token（默认会复用已有文件里的 token） */
  freshToken?: boolean
  /**
   * false = **不写端点文件**，由宿主自己写。
   *
   * 为什么需要：桌面 exe spawn 出来的 CLI，写这个文件会 `EPERM`（父进程上下文差异，
   * 2026-11-23 实测；从 pwsh 启动则正常）。与其赌权限，不如让 CLI 只报告事实
   * （`--print-endpoint` 打一行 JSON），由宿主决定写哪儿。
   */
  writeEndpoint?: boolean
}

export async function startCliMcp(opts: StartCliMcpOptions): Promise<CliMcp> {
  const log = opts.log ?? (() => undefined)
  const file = opts.endpointFile?.trim() || cliMcpFile()
  const legacy = path.basename(file).toLowerCase() === 'mcp.json'
  const explicitToken = (opts.token ?? '').trim()
  const token = explicitToken || (!opts.freshToken && reusedToken(file)) || newMcpToken()
  const bindHost = (opts.bindHost ?? '').trim() || '127.0.0.1'

  let tls: McpTlsOptions | undefined
  if (opts.tls) {
    const cert = fs.readFileSync(opts.tls.certFile)
    const key = fs.readFileSync(opts.tls.keyFile)
    const ca = opts.tls.caFile ? fs.readFileSync(opts.tls.caFile) : undefined
    tls = { cert, key, ...(ca ? { ca } : {}) }
  }

  const handle: McpHttpHandle = await startMcpHttpServer({
    api: opts.host.api(),
    defs: MCP_TOOL_DEFS,
    token,
    clients: opts.clients,
    port: opts.port ?? 0,
    strictPort: opts.strictPort,
    host: bindHost,
    tls,
    publicUrl: opts.publicUrl,
    healthInfo: opts.healthInfo,
    serverName: 'bastionshell-cli',
    serverVersion: opts.version,
    log,
    // 账本已经是同一份 JSONL，直接喂给 /ui 的只读接口
    ui: { listActions: () => loadActionRecords(300) }
  })

  const writeEndpoint = opts.writeEndpoint !== false
  if (writeEndpoint) fs.mkdirSync(path.dirname(file), { recursive: true })
  const note = handle.portFallback
    ? '默认端口被占用，已退到随机端口（本机可能还开着另一个 BastionShell 或 VS Code 扩展）'
    : undefined
  const payload = legacy
    ? {
        // 旧桌面版的 schema：老客户端可能只看这几个字段
        url: handle.url,
        // 旧字段 port = 请求的端口；请求 0（让系统分配）时写实际端口更有用
        port: opts.port && opts.port > 0 ? opts.port : handle.port,
        actualPort: handle.port,
        token,
        updatedAt: new Date().toLocaleString('zh-CN'),
        ...(note ? { note } : {}),
        // 额外字段（新客户端可读，旧客户端忽略）
        host: 'cli',
        profile: opts.profileName,
        sessionId: opts.sessionId,
        version: opts.version
      }
    : {
        url: handle.url,
        port: handle.port,
        token,
        pid: process.pid,
        profile: opts.profileName,
        sessionId: opts.sessionId,
        version: opts.version,
        startedAt: new Date().toISOString(),
        ...(note ? { note } : {}),
        note2: '此文件由 CLI 宿主写入；VS Code 扩展用 ~/.bastionshell/mcp.json（互不覆盖）'
      }
  if (writeEndpoint) fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')

  return {
    url: handle.url,
    port: handle.port,
    token,
    portFallback: handle.portFallback,
    file,
    legacy,
    async close() {
      try {
        await handle.close()
      } catch {
        /* 忽略 */
      }
      // 只删自己写的（token 对得上才删，避免删掉后来者的文件）
      try {
        const cur = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: string; pid?: number }
        if (!writeEndpoint) return
        if (cur.token === token && (legacy || cur.pid === process.pid)) fs.unlinkSync(file)
      } catch {
        /* 文件可能已被覆盖/删除 */
      }
    }
  }
}

/** 网页终端起好之后，把它的地址补进端点文件（壳子/launcher 靠这个字段） */
export function addTermUrlToEndpoint(termUrl: string, endpointFile?: string): void {
  const file = endpointFile?.trim() || cliMcpFile()
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    cur.termUrl = termUrl
    fs.writeFileSync(file, JSON.stringify(cur, null, 2), 'utf8')
  } catch {
    /* 文件不在（比如换了进程）就算了 */
  }
}
