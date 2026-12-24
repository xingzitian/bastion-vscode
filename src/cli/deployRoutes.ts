/**
 * `/api/deploy/*` 路由（HTTP 层；业务逻辑在 `deployService.ts`）。
 *
 * 接线方式（Lead 的 `extraRoutes.ts`）：
 *   `handleDeployRoute(req, res, url, ctx)` —— 只处理 `/api/deploy/*`，其它路径返回 `false`。
 * 契约见 `shell_tools/DESKTOP-0.9.8-CONTRACT.md` §4.1；所有响应都是 JSON：
 *   - 成功 `{ok:true,...}`；
 *   - 失败 `{ok:false,error}` / `{ok:false,errors:[...]}` + 合适 HTTP 码（400/404/409/405/500）；
 *   - 高危未确认：**200** `{ok:false,needConfirm:true,dangerous:[...]}`（桌面端按 `res.ok/needConfirm` 判断，不靠状态码）。
 *
 * 路由清单：
 *   GET    /api/deploy/tasks
 *   GET    /api/deploy/task?id=
 *   POST   /api/deploy/task            {id?, text}
 *   DELETE /api/deploy/task?id=
 *   GET    /api/deploy/template?profile=
 *   POST   /api/deploy/run             {ids, confirm?}
 *   GET    /api/deploy/status
 *   POST   /api/deploy/stop
 *   GET    /api/deploy/report/latest
 *   POST   /api/deploy/rerun           {host, confirm?}
 */

import type * as http from 'node:http'
import type { ExtraRouteCtx, ExtraRouteHandler } from './routeCtx'
import { DeployService, defaultDeployService, type DeployCtxLike, type DeployResponse } from './deployService'

/** 任务文本最大 4MB（任务文件是文本，4MB 已经非常宽松） */
const MAX_BODY_BYTES = 4 * 1024 * 1024

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      /* ignore */
    }
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  })
  res.end(text)
}

function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (c: Buffer) => {
      if (failed) return
      size += c.length
      if (size > maxBytes) {
        failed = true
        reject(new Error(`请求体太大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB）`))
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (e) => {
      if (!failed) {
        failed = true
        reject(e)
      }
    })
  })
}

type BodyResult = { ok: true; value: unknown } | { ok: false; error: string }

async function readJsonBody(req: http.IncomingMessage): Promise<BodyResult> {
  let text: string
  try {
    text = await readBody(req)
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
  if (!text.trim()) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (e) {
    return { ok: false, error: `请求体不是合法 JSON：${(e as Error).message}` }
  }
}

const methodNotAllowed = (method: string, pathname: string): DeployResponse => ({
  status: 405,
  body: { ok: false, error: `不支持的方法：${method} ${pathname}` }
})

/** 路由分发（导出给单测：传自己的 DeployService 与假 req/res 或起 http） */
async function routeDeploy(
  service: DeployService,
  req: http.IncomingMessage,
  url: URL,
  ctx: DeployCtxLike
): Promise<DeployResponse> {
  const method = (req.method ?? 'GET').toUpperCase()
  const pathname = url.pathname

  if (pathname === '/api/deploy/tasks') {
    if (method !== 'GET') return methodNotAllowed(method, pathname)
    return service.getTasks(ctx)
  }

  if (pathname === '/api/deploy/task') {
    const id = (url.searchParams.get('id') ?? '').trim()
    if (method === 'GET') return service.getTask(id, ctx)
    if (method === 'DELETE') return service.deleteTask(id, ctx)
    if (method === 'POST') {
      const b = await readJsonBody(req)
      if (!b.ok) return { status: 400, body: { ok: false, error: b.error } }
      return service.saveTask(b.value, ctx)
    }
    return methodNotAllowed(method, pathname)
  }

  if (pathname === '/api/deploy/template') {
    if (method !== 'GET') return methodNotAllowed(method, pathname)
    return service.getTemplate(url.searchParams.get('profile') ?? '')
  }

  if (pathname === '/api/deploy/run') {
    if (method !== 'POST') return methodNotAllowed(method, pathname)
    const b = await readJsonBody(req)
    if (!b.ok) return { status: 400, body: { ok: false, error: b.error } }
    return service.startRun(b.value, ctx)
  }

  if (pathname === '/api/deploy/status') {
    if (method !== 'GET') return methodNotAllowed(method, pathname)
    return service.status()
  }

  if (pathname === '/api/deploy/stop') {
    if (method !== 'POST') return methodNotAllowed(method, pathname)
    // body 可能是 `{}`（桌面 shim 会发）；不需要内容，排空即可
    req.resume()
    return service.stop(ctx)
  }

  if (pathname === '/api/deploy/report/latest') {
    if (method !== 'GET') return methodNotAllowed(method, pathname)
    return service.getLatestReport()
  }

  if (pathname === '/api/deploy/rerun') {
    if (method !== 'POST') return methodNotAllowed(method, pathname)
    const b = await readJsonBody(req)
    if (!b.ok) return { status: 400, body: { ok: false, error: b.error } }
    return service.startRerun(b.value, ctx)
  }

  return { status: 404, body: { ok: false, error: `没有这个接口：${method} ${pathname}` } }
}

/**
 * 用指定 `DeployService` 创建一个路由处理器（测试注入用）。
 * 非 `/api/deploy/*` 路径返回 `false`（不写响应），交给后面的路由。
 */
export function createDeployHandler(service: DeployService): ExtraRouteHandler {
  return async (req, res, url, ctx): Promise<boolean> => {
    const pathname = url.pathname
    if (pathname !== '/api/deploy' && !pathname.startsWith('/api/deploy/')) return false
    // ExtraRouteCtx 结构上满足 DeployCtxLike（含可选的 hostKey / knownHostsFile）
    const ctxLike = ctx as ExtraRouteCtx & DeployCtxLike
    try {
      const r = await routeDeploy(service, req, url, ctxLike)
      sendJson(res, r.status, r.body)
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e)
      try {
        ctx.log(`部署路由失败 ${req.method ?? 'GET'} ${pathname}: ${msg}`)
      } catch {
        /* ignore */
      }
      sendJson(res, 500, { ok: false, error: msg })
    }
    return true
  }
}

/** 默认处理器（`extraRoutes.ts` 直接 `await handleDeployRoute(req,res,url,ctx)`） */
export const handleDeployRoute: ExtraRouteHandler = createDeployHandler(defaultDeployService)

/** 导出给单测/工具：直接拿默认服务或新建服务 */
export { DeployService, defaultDeployService }
export type { DeployResponse }
