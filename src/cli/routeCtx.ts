/**
 * `ui` 额外路由（部署 / 传输历史 / ssh-config / 监控…）的上下文与处理器类型。
 *
 * 这些路由由 `src/cli/extraRoutes.ts` 组装、`uiServer` 在自身路由之前调用；
 * 单独放这个文件是为了让 `deployRoutes.ts` / `miscRoutes.ts` 只依赖类型，不反向 import uiServer。
 */

import type * as http from 'node:http'
import type { EngineProfile } from '../engine/profiles'
import type { CliHost } from './host'

export interface ExtraRouteCtx {
  /** 当前共享 profiles.jsonc 里的档案（每次请求现读，保存新档案后立刻生效） */
  profiles: EngineProfile[]
  /** 取档案密码/私钥口令：优先 DPAPI 现取（proxyBase），其次 `--passwords-stdin` 的表；没有就空串 */
  secrets: (profileName: string) => Promise<string>
  /** CLI `--proxy`（本地 SSH 代理）：覆盖档案 proxy；没传则按档案 proxy */
  proxy?: string
  /** CLI `--host-key`（主机指纹策略；部署/监控自己连档案时用；默认 known_hosts） */
  hostKey?: 'known_hosts' | 'strict' | 'off'
  /** CLI `--known-hosts`（默认 ~/.ssh/known_hosts；e2e/测试用临时文件避免写用户真实文件） */
  knownHostsFile?: string
  log: (msg: string) => void
  /** 界面宿主（会话/执行/发送文件…）；仅部分路由需要 */
  host: CliHost
  /** 共享目录（`~/.bastionshell` 或 BASTIONSHELL_SHARED_DIR） */
  sharedDir: string
}

export type ExtraRouteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ExtraRouteCtx
) => Promise<boolean> | boolean
