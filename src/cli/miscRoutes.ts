/**
 * CLI `ui` 的杂项只读/小 API（T2；契约见 DESKTOP-0.9.8-CONTRACT.md §3.3 / §4.2）：
 *
 *   GET  /api/ssh-config/candidates?path=   只读解析 ~/.ssh/config（或指定路径）→ 候选档案/跳过原因
 *   GET  /api/transfer-history              共享传输历史（`~/.bastionshell/transferHistory.jsonc`，最新在前）
 *   POST /api/transfer-history/clear        清空传输历史
 *   GET  /api/monitor?profile=<name>        直连档案的 Linux 性能采样（独立 SSH 连接，2s 缓存 / 30s 空闲释放）
 *
 * 只处理这四类路径并返回 `true`；其它路径返回 `false` 交回 `uiServer` 自己的路由。
 * 通过 `extraRoutes.ts` 接线（`buildExtraRoutes()` 先调 deployRoutes 再调本模块）。
 *
 * 所有失败都回 JSON（不抛 500 给 UI）：
 *   - ssh-config 文件不存在/读不了 → 404 `{ok:false,error,...}`（只读，不写任何文件）；
 *   - 传输历史读/写失败 → `core/transferHistory` 内部按空/跳过处理，路由照常 `{ok:true}`；
 *   - monitor 找不到档案/非直连/非 Linux/连接失败 → **200** `{ok:true,supported:false,profile,error}`。
 */

import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ExtraRouteCtx, ExtraRouteHandler } from './routeCtx'
import type { EngineProfile } from '../engine/profiles'
import { parseSshConfigFile, type SshConfigImportHost, type SshConfigParseResult } from '../core/sshConfig'
import { clearTransferHistory, readTransferHistory } from '../core/transferHistory'
import { createMonitorService, findMonitorProfile, type MonitorService } from './monitor'

export interface MiscRouteDeps {
  log?: (msg: string) => void
  /** 测试注入假采样服务；正常用 `createMonitorService`（惰性创建，进程内单例） */
  monitor?: MonitorService
  /** 测试覆盖默认 ssh config 路径；默认 `~/.ssh/config` */
  defaultSshConfigPath?: () => string
}

// ───────────────────────── 小工具 ─────────────────────────

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.writableEnded || res.headersSent) return
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function defaultSshConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'config')
}

/** `~` / `~/x` 展开（与扩展 `sshConfigImport.ts` 的 expandHome 同款） */
function expandHome(p: string): string {
  const s = p.trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

/** 解析查询参数里的路径：空 → 默认 `~/.ssh/config`；支持 `~`；相对路径按 cwd resolve */
export function resolveSshConfigPath(raw: string | null | undefined, fallback: () => string = defaultSshConfigPath): string {
  const v = (raw ?? '').trim()
  return path.resolve(expandHome(v || fallback()))
}

// ───────────────────────── ssh-config 候选 ─────────────────────────

export interface SshConfigCandidate {
  name: string
  host: string
  port: number
  username: string
  authMethod: 'password' | 'key'
  privateKeyPath?: string
  aliases?: string[]
  /** ProxyJump 解析得到的跳板机档案名（0.4.27 与扩展 0.4.25 对齐） */
  jump?: string
  mode: 'direct'
  /** 与现有档案同名（忽略大小写）→ 桌面导入预览默认不勾 */
  existing: boolean
  notes: string[]
}

export interface SshConfigSkipped {
  /** 与 alias 同值（Host 名）；两种取法都兼容 */
  name: string
  alias: string
  reason: 'proxy' | 'wildcard' | 'duplicate'
  detail: string
}

export interface SshConfigCandidatesResponse {
  ok: boolean
  error?: string
  path: string
  candidates: SshConfigCandidate[]
  skipped: SshConfigSkipped[]
  existingNames: string[]
  warnings: string[]
  includedFiles?: string[]
}

/** 把 `core/sshConfig` 的解析结果整理成桌面 API 形状（纯函数，可单测） */
export function buildSshConfigCandidates(
  parsed: SshConfigParseResult,
  profiles: Array<Pick<EngineProfile, 'name'>>,
  requestedPath: string
): SshConfigCandidatesResponse {
  const existingNames = profiles.map((p) => p.name)
  const existingLower = new Set(existingNames.map((n) => n.toLowerCase()))
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error ?? `读不了 SSH 配置文件：${requestedPath}`,
      path: parsed.filePath || requestedPath,
      candidates: [],
      skipped: [],
      existingNames,
      warnings: parsed.warnings,
      includedFiles: parsed.includedFiles
    }
  }
  const toCandidate = (h: SshConfigImportHost): SshConfigCandidate => {
    // 与扩展导入预览（sshConfigImport.ts 的 authSummary）同一套说明：认证方式 + 别名 + 解析提示
    const authNote = h.profile.privateKeyPath
      ? `私钥 ${h.profile.privateKeyPath}`
      : h.profile.authMethod === 'key'
        ? '系统 SSH agent'
        : '密码（连接时输入）'
    const aliasNote = h.profile.aliases && h.profile.aliases.length > 0 ? `别名 ${h.profile.aliases.join('、')}` : ''
    return {
      name: h.profile.name,
      host: h.profile.host,
      port: h.profile.port,
      username: h.profile.username,
      authMethod: h.profile.authMethod,
      ...(h.profile.privateKeyPath ? { privateKeyPath: h.profile.privateKeyPath } : {}),
      ...(h.profile.aliases && h.profile.aliases.length > 0 ? { aliases: h.profile.aliases } : {}),
      ...(h.profile.jump ? { jump: h.profile.jump } : {}),
      mode: 'direct',
      existing: existingLower.has(h.profile.name.toLowerCase()),
      notes: [authNote, ...(aliasNote ? [aliasNote] : []), ...h.notes]
    }
  }
  const candidates = parsed.hosts.filter((h) => !h.skip).map(toCandidate)
  const skipped: SshConfigSkipped[] = parsed.hosts
    .filter((h) => !!h.skip)
    .map((h) => ({
      name: h.profile.name,
      alias: h.profile.name,
      reason: h.skip!.reason,
      detail: h.skip!.detail
    }))
  return {
    ok: true,
    path: parsed.filePath || requestedPath,
    candidates,
    skipped,
    existingNames,
    warnings: parsed.warnings,
    includedFiles: parsed.includedFiles
  }
}

/** 处理 `GET /api/ssh-config/candidates?path=`（只读；返回 [HTTP 状态码, body]；开启 ProxyJump 解析） */
export function handleSshConfigCandidates(
  rawPath: string | null | undefined,
  profiles: Array<Pick<EngineProfile, 'name'> & Partial<Pick<EngineProfile, 'host' | 'port' | 'username' | 'mode' | 'jump' | 'aliases'>>>,
  defaultPath: () => string = defaultSshConfigPath
): { status: number; body: SshConfigCandidatesResponse } {
  const filePath = resolveSshConfigPath(rawPath, defaultPath)
  // 只读解析：不写 ~/.ssh/config、不复制私钥、不改 known_hosts（home 用当前用户目录展开 ~）
  const parsed = parseSshConfigFile(filePath, {
    home: os.homedir(),
    resolveProxyJump: true,
    existingProfiles: profiles.map((p) => ({
      name: p.name,
      host: p.host ?? '',
      port: p.port ?? 22,
      username: p.username ?? 'root',
      mode: p.mode ?? 'direct',
      ...(p.jump ? { jump: p.jump } : {}),
      ...(p.aliases && p.aliases.length > 0 ? { aliases: p.aliases } : {})
    }))
  })
  const body = buildSshConfigCandidates(parsed, profiles, filePath)
  return { status: body.ok ? 200 : 404, body }
}

// ───────────────────────── 路由 ─────────────────────────

function makeHandler(deps: MiscRouteDeps): ExtraRouteHandler {
  let monitor: MonitorService | undefined = deps.monitor
  const getMonitor = (): MonitorService => {
    if (!monitor) monitor = createMonitorService({ log: deps.log })
    return monitor
  }
  const defaultPath = deps.defaultSshConfigPath ?? defaultSshConfigPath

  return async (req, res, url, ctx: ExtraRouteCtx) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    // ── /api/ssh-config* ──
    if (p === '/api/ssh-config' || p.startsWith('/api/ssh-config/')) {
      if (p !== '/api/ssh-config/candidates') {
        sendJson(res, 404, { ok: false, error: `没有这个接口：${p}` })
        return true
      }
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: `只支持 GET（收到 ${method}）` })
        return true
      }
      try {
        const { status, body } = handleSshConfigCandidates(url.searchParams.get('path'), ctx.profiles, defaultPath)
        if (!body.ok) ctx.log?.(`ssh-config 候选解析失败（${body.path}）：${body.error ?? '未知错误'}`)
        sendJson(res, status, body)
      } catch (e) {
        // 解析器本身不抛（文件不存在会回 ok:false）；这里兜底，仍按 404 语义回 JSON
        sendJson(res, 404, {
          ok: false,
          error: (e as Error).message,
          path: resolveSshConfigPath(url.searchParams.get('path'), defaultPath),
          candidates: [],
          skipped: [],
          existingNames: ctx.profiles.map((x) => x.name),
          warnings: []
        })
      }
      return true
    }

    // ── /api/transfer-history* ──
    if (p === '/api/transfer-history' || p.startsWith('/api/transfer-history/')) {
      if (p === '/api/transfer-history') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: `只支持 GET（收到 ${method}）` })
          return true
        }
        sendJson(res, 200, { ok: true, records: readTransferHistory() })
        return true
      }
      if (p === '/api/transfer-history/clear') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
          return true
        }
        // shim 会带一个空 `{}` body：读掉再回包，避免 keep-alive 连接里残留 body 影响下一个请求
        req.resume()
        clearTransferHistory()
        ctx.log?.('传输历史已清空（界面请求）')
        sendJson(res, 200, { ok: true })
        return true
      }
      sendJson(res, 404, { ok: false, error: `没有这个接口：${p}` })
      return true
    }

    // ── /api/monitor* ──
    if (p === '/api/monitor' || p.startsWith('/api/monitor/')) {
      if (p !== '/api/monitor') {
        sendJson(res, 404, { ok: false, error: `没有这个接口：${p}` })
        return true
      }
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: `只支持 GET（收到 ${method}）` })
        return true
      }
      const rawName = (url.searchParams.get('profile') ?? '').trim()
      if (!rawName) {
        sendJson(res, 400, { ok: false, error: '缺少 profile 参数（?profile=<档案名>）' })
        return true
      }
      const profile = findMonitorProfile(ctx.profiles, rawName)
      if (!profile) {
        const names = ctx.profiles.map((x) => x.name)
        sendJson(res, 200, {
          ok: true,
          supported: false,
          profile: rawName,
          error: `找不到档案「${rawName}」${names.length > 0 ? `（可用：${names.join('、')}）` : '（当前没有任何档案）'}`
        })
        return true
      }
      if (profile.mode !== 'direct') {
        sendJson(res, 200, {
          ok: true,
          supported: false,
          profile: profile.name,
          error: '仅直连档案支持性能监控（堡垒机档案不提供）'
        })
        return true
      }
      try {
        const r = await getMonitor().sample(profile, {
          secrets: ctx.secrets,
          profiles: ctx.profiles,
          proxy: ctx.proxy,
          hostKey: ctx.hostKey,
          knownHostsFile: ctx.knownHostsFile,
          log: ctx.log
        })
        // 采样服务本身不抛；这里再兜一层，保证永远 200 + supported:false（不给 UI 500）
        sendJson(res, 200, r)
      } catch (e) {
        const msg = (e as Error).message
        ctx.log?.(`监控采样异常（${profile.name}）：${msg}`)
        sendJson(res, 200, { ok: true, supported: false, profile: profile.name, error: msg })
      }
      return true
    }

    // 不是杂项路由 → 交回 uiServer
    return false
  }
}

/** 工厂（测试/自定义依赖用）；`extraRoutes.ts` 用的是下面的 `handleMiscRoute` 单例 */
export function createMiscRoutes(deps: MiscRouteDeps = {}): ExtraRouteHandler {
  return makeHandler(deps)
}

let defaultHandler: ExtraRouteHandler | undefined

/**
 * 默认入口（`extraRoutes.ts` import 它）：模块级单例，保证监控的 2s 缓存 / 30s 空闲释放
 * 在多次请求之间生效。
 */
export async function handleMiscRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ExtraRouteCtx
): Promise<boolean> {
  if (!defaultHandler) defaultHandler = makeHandler({})
  return defaultHandler(req, res, url, ctx)
}
