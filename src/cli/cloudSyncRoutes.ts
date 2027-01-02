/**
 * CLI `ui` 的云同步路由（`/api/cloud-sync/*`）：
 *
 *   GET    /api/cloud-sync/config                  查看已保存非密配置、各 target 状态摘要与本机可同步文件列表
 *   POST   /api/cloud-sync/config                  保存某方式的非密配置 { method, config }（绝不落盘密码/secretKey）
 *   DELETE /api/cloud-sync/config?method=<m>       清除某方式的非密配置与对应同步状态
 *   POST   /api/cloud-sync/test                    测试连接 { method, config?, password?, secretAccessKey? }
 *   POST   /api/cloud-sync/plan                    只读预检 { method, direction?, config?, password?, secretAccessKey? }
 *   POST   /api/cloud-sync/run                     执行同步 { method, direction, config?, password?, secretAccessKey? }
 *   POST   /api/cloud-sync/export                  导出快照 { destDir }
 *   POST   /api/cloud-sync/import                  导入快照 { pickedDir, mode: 'overwrite'|'missing' }
 *
 * 密码 / Secret 来源优先级：请求体显式传 → `ctx.secrets(key)`（DPAPI / stdin 表）→ 环境变量。
 * 只处理 `/api/cloud-sync` 及子路径并返回 `true`；其余路径返回 `false`。
 */

import * as http from 'node:http'
import type { ExtraRouteCtx, ExtraRouteHandler } from './routeCtx'
import {
  CLI_SYNC_METHODS,
  clearCliSyncMethodConfig,
  collectCliLocalSyncFiles,
  exportCliSnapshot,
  formatCliSyncSummary,
  importCliSnapshot,
  planCliCloudSync,
  readCliSyncConfig,
  readCliSyncState,
  resolveCliSyncPaths,
  runCliCloudSync,
  saveCliSyncMethodConfig,
  testCliCloudSync,
  type CliSyncMethod,
  type CliSyncPathOptions
} from '../engine/cloudSync'
import type { SyncDirection } from '../core/cloudSync'
import type { EngineSftpRemoteOptions } from '../engine/cloudSyncSftp'

export interface CloudSyncRouteDeps {
  paths?: CliSyncPathOptions
  sftpTestDeps?: Pick<EngineSftpRemoteOptions, 'connectClient' | 'openSftpFn'>
}

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.writableEnded || res.headersSent) return
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function readJsonBody(req: http.IncomingMessage): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    const MAX = 1024 * 1024
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total <= MAX) chunks.push(c)
    })
    req.on('end', () => {
      if (total > MAX) {
        resolve({ ok: false, error: '请求体过大（超过 1MB）' })
        return
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        resolve({ ok: true, data: {} })
        return
      }
      try {
        const parsed = JSON.parse(text) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve({ ok: false, error: '请求体必须是 JSON 对象' })
          return
        }
        resolve({ ok: true, data: parsed as Record<string, unknown> })
      } catch {
        resolve({ ok: false, error: '请求体不是合法 JSON' })
      }
    })
    req.on('error', (e) => resolve({ ok: false, error: e.message }))
  })
}

function parseMethod(raw: unknown): CliSyncMethod | undefined {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return (CLI_SYNC_METHODS as readonly string[]).includes(s) ? (s as CliSyncMethod) : undefined
}

function parseDirection(raw: unknown): SyncDirection | undefined {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'both' || s === 'upload' || s === 'download') return s
  return undefined
}

function strOpt(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function objOpt(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function pathsFrom(deps: CloudSyncRouteDeps, ctx: ExtraRouteCtx): CliSyncPathOptions {
  return {
    ...(ctx.sharedDir ? { sharedDir: ctx.sharedDir } : {}),
    ...deps.paths
  }
}

export function createCloudSyncRoutes(deps: CloudSyncRouteDeps = {}): ExtraRouteHandler {
  return async (req, res, url, ctx: ExtraRouteCtx) => {
    const p = url.pathname
    if (p !== '/api/cloud-sync' && !p.startsWith('/api/cloud-sync/')) return false

    const method = (req.method ?? 'GET').toUpperCase()
    const paths = pathsFrom(deps, ctx)

    // ── /api/cloud-sync/config ──
    if (p === '/api/cloud-sync/config') {
      if (method === 'GET') {
        const config = readCliSyncConfig(paths)
        const state = readCliSyncState(paths)
        const localFiles = Object.keys(collectCliLocalSyncFiles(paths)).sort()
        const resolvedPaths = resolveCliSyncPaths(paths)
        const targets: Record<string, { lastSyncAt: number; fileCount: number }> = {}
        for (const [k, v] of Object.entries(state.targets)) {
          targets[k] = { lastSyncAt: v.lastSyncAt, fileCount: Object.keys(v.files).length }
        }
        sendJson(res, 200, {
          ok: true,
          config,
          targets,
          localFiles,
          paths: {
            configFile: resolvedPaths.configFile,
            stateFile: resolvedPaths.stateFile,
            backupsRoot: resolvedPaths.backupsRoot
          }
        })
        return true
      }

      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (!body.ok) {
          sendJson(res, 400, { ok: false, error: body.error })
          return true
        }
        const m = parseMethod(body.data.method)
        if (!m) {
          sendJson(res, 400, { ok: false, error: 'method 必须是 webdav / s3 / sftp' })
          return true
        }
        const cfgObj = objOpt(body.data.config) ?? body.data
        try {
          const saved = saveCliSyncMethodConfig(m, cfgObj, paths)
          ctx.log(`云同步配置已保存：${m}`)
          sendJson(res, 200, { ok: true, method: m, config: saved })
        } catch (e) {
          sendJson(res, 400, { ok: false, error: (e as Error).message })
        }
        return true
      }

      if (method === 'DELETE') {
        const m = parseMethod(url.searchParams.get('method'))
        if (!m) {
          sendJson(res, 400, { ok: false, error: '缺少或非法的 method 参数（webdav / s3 / sftp）' })
          return true
        }
        const { removedTargets } = clearCliSyncMethodConfig(m, paths)
        ctx.log(`云同步配置已清除：${m}（移除 state ${removedTargets.length} 项）`)
        sendJson(res, 200, { ok: true, method: m, removedTargets })
        return true
      }

      sendJson(res, 405, { ok: false, error: `不支持的方法：${method}` })
      return true
    }

    // ── /api/cloud-sync/test ──
    if (p === '/api/cloud-sync/test') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
        return true
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, 400, { ok: false, error: body.error })
        return true
      }
      const m = parseMethod(body.data.method)
      if (!m) {
        sendJson(res, 400, { ok: false, error: 'method 必须是 webdav / s3 / sftp' })
        return true
      }
      const r = await testCliCloudSync({
        method: m,
        config: objOpt(body.data.config),
        password: strOpt(body.data.password),
        secretAccessKey: strOpt(body.data.secretAccessKey),
        resolveSecret: (k) => ctx.secrets(k),
        profiles: ctx.profiles,
        proxy: ctx.proxy,
        hostKey: ctx.hostKey,
        knownHostsFile: ctx.knownHostsFile,
        paths,
        log: ctx.log,
        sftpTestDeps: deps.sftpTestDeps
      })
      sendJson(res, 200, r)
      return true
    }

    // ── /api/cloud-sync/plan ──
    if (p === '/api/cloud-sync/plan') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
        return true
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, 400, { ok: false, error: body.error })
        return true
      }
      const m = parseMethod(body.data.method)
      if (!m) {
        sendJson(res, 400, { ok: false, error: 'method 必须是 webdav / s3 / sftp' })
        return true
      }
      const direction = body.data.direction === undefined ? 'both' : parseDirection(body.data.direction)
      if (!direction) {
        sendJson(res, 400, { ok: false, error: 'direction 必须是 both / upload / download' })
        return true
      }
      try {
        const out = await planCliCloudSync({
          method: m,
          direction,
          config: objOpt(body.data.config),
          password: strOpt(body.data.password),
          secretAccessKey: strOpt(body.data.secretAccessKey),
          resolveSecret: (k) => ctx.secrets(k),
          profiles: ctx.profiles,
          proxy: ctx.proxy,
          hostKey: ctx.hostKey,
          knownHostsFile: ctx.knownHostsFile,
          paths,
          log: ctx.log,
          sftpTestDeps: deps.sftpTestDeps
        })
        sendJson(res, 200, { ok: true, method: m, direction, ...out })
      } catch (e) {
        sendJson(res, 400, { ok: false, error: (e as Error).message })
      }
      return true
    }

    // ── /api/cloud-sync/run ──
    if (p === '/api/cloud-sync/run') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
        return true
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, 400, { ok: false, error: body.error })
        return true
      }
      const m = parseMethod(body.data.method)
      if (!m) {
        sendJson(res, 400, { ok: false, error: 'method 必须是 webdav / s3 / sftp' })
        return true
      }
      const direction = parseDirection(body.data.direction)
      if (!direction) {
        sendJson(res, 400, { ok: false, error: 'direction 必须是 both / upload / download' })
        return true
      }
      try {
        const outcome = await runCliCloudSync({
          method: m,
          direction,
          config: objOpt(body.data.config),
          password: strOpt(body.data.password),
          secretAccessKey: strOpt(body.data.secretAccessKey),
          resolveSecret: (k) => ctx.secrets(k),
          profiles: ctx.profiles,
          proxy: ctx.proxy,
          hostKey: ctx.hostKey,
          knownHostsFile: ctx.knownHostsFile,
          paths,
          log: ctx.log,
          sftpTestDeps: deps.sftpTestDeps
        })
        const summary = formatCliSyncSummary(outcome)
        ctx.log(summary)
        sendJson(res, 200, { ok: true, ...outcome, summary })
      } catch (e) {
        const msg = (e as Error).message
        ctx.log(`云同步失败（${m} ${direction}）：${msg}`)
        sendJson(res, 400, { ok: false, error: msg })
      }
      return true
    }

    // ── /api/cloud-sync/export ──
    if (p === '/api/cloud-sync/export') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
        return true
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, 400, { ok: false, error: body.error })
        return true
      }
      const destDir = (strOpt(body.data.destDir) ?? '').trim()
      if (!destDir) {
        sendJson(res, 400, { ok: false, error: '缺少 destDir（导出目标文件夹路径）' })
        return true
      }
      try {
        const r = await exportCliSnapshot(destDir, paths)
        ctx.log(`已导出配置快照到 ${r.dir}（${r.files.length} 个文件）`)
        sendJson(res, 200, { ok: true, ...r })
      } catch (e) {
        sendJson(res, 400, { ok: false, error: (e as Error).message })
      }
      return true
    }

    // ── /api/cloud-sync/import ──
    if (p === '/api/cloud-sync/import') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `只支持 POST（收到 ${method}）` })
        return true
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, 400, { ok: false, error: body.error })
        return true
      }
      const pickedDir = (strOpt(body.data.pickedDir) ?? '').trim()
      if (!pickedDir) {
        sendJson(res, 400, { ok: false, error: '缺少 pickedDir（快照目录或父目录路径）' })
        return true
      }
      const rawMode = (strOpt(body.data.mode) ?? 'missing').trim().toLowerCase()
      if (rawMode !== 'overwrite' && rawMode !== 'missing') {
        sendJson(res, 400, { ok: false, error: 'mode 必须是 overwrite 或 missing' })
        return true
      }
      try {
        const r = await importCliSnapshot(pickedDir, rawMode, paths)
        ctx.log(`已导入配置快照（${rawMode}）：新增 ${r.added.length}、覆盖 ${r.overwritten.length}、删除 ${r.deleted.length}`)
        sendJson(res, 200, { ok: true, ...r })
      } catch (e) {
        sendJson(res, 400, { ok: false, error: (e as Error).message })
      }
      return true
    }

    sendJson(res, 404, { ok: false, error: `没有这个接口：${p}` })
    return true
  }
}

let defaultHandler: ExtraRouteHandler | undefined

export async function handleCloudSyncRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ExtraRouteCtx
): Promise<boolean> {
  if (!defaultHandler) defaultHandler = createCloudSyncRoutes()
  return defaultHandler(req, res, url, ctx)
}
