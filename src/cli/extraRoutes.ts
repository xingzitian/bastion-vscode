/**
 * 组装 `ui` 的额外路由。
 *
 * 顺序：部署（/api/deploy/*）→ 云同步（/api/cloud-sync/*）→ 杂项（/api/ssh-config、/api/transfer-history、/api/monitor）。
 * 任一返回 true 视为已处理；抛错统一回 500 JSON（不让一个坏请求拖垮 ui 后端）。
 */

import type { ExtraRouteCtx, ExtraRouteHandler } from './routeCtx'
import { handleDeployRoute } from './deployRoutes'
import { handleCloudSyncRoute } from './cloudSyncRoutes'
import { handleMiscRoute } from './miscRoutes'

export function buildExtraRoutes(): ExtraRouteHandler {
  return async (req, res, url, ctx: ExtraRouteCtx) => {
    try {
      if (await handleDeployRoute(req, res, url, ctx)) return true
      if (await handleCloudSyncRoute(req, res, url, ctx)) return true
      if (await handleMiscRoute(req, res, url, ctx)) return true
      return false
    } catch (e) {
      const msg = (e as Error).message
      ctx.log(`额外路由失败 ${req.method ?? ''} ${url.pathname}: ${msg}`)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: msg }))
      } else {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
      return true
    }
  }
}

export type { ExtraRouteCtx, ExtraRouteHandler }
