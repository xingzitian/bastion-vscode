/**
 * 云同步远端（WebDAV / S3）共用的最小 HTTP 客户端：只用 Node 内置 http/https，不引新依赖。
 *
 * - 每个请求独立连接（不开 keep-alive 连接池），请求结束/超时即释放，不残留 socket；
 * - 默认超时 20 秒；测试可用环境变量 `BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS` 覆盖（仅供单测，不是对外配置）；
 * - 不跟随重定向（3xx 作为非 2xx 交给调用方报可读错误）；
 * - `insecureTls: true` 仅显式开启时 `rejectUnauthorized: false`；默认严格校验证书。
 */
import * as http from 'node:http'
import * as https from 'node:https'

/** 远端请求默认超时：20 秒 */
export const CLOUD_HTTP_TIMEOUT_MS = 20_000

/** 实际使用的超时（默认 20s；单测可用 `BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS` 调小） */
export function httpTimeoutMs(): number {
  const raw = (process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS ?? '').trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 20 && n <= 600_000) return Math.floor(n)
  }
  return CLOUD_HTTP_TIMEOUT_MS
}

export interface SyncHttpRequest {
  method: string
  headers?: Record<string, string>
  body?: Buffer
  timeoutMs?: number
  insecureTls?: boolean
  /** 错误信息里用的操作名，例如 `WebDAV PROPFIND` / `S3 GET` */
  label?: string
}

export interface SyncHttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

function redact(u: URL): string {
  // 去掉内嵌凭据（如果用户把 user:pass 写进了 URL）；查询串可能含签名/令牌，不显示
  return `${u.origin}${u.pathname}`
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some((k) => k.toLowerCase() === lower)
}

function seconds(ms: number): string {
  if (ms % 1000 === 0) return String(ms / 1000)
  return (ms / 1000).toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function friendlyNetworkError(e: unknown, label: string, u: URL, timeoutMs: number): string {
  const err = e as NodeJS.ErrnoException & { code?: string }
  const code = String(err?.code ?? '')
  const host = u.host
  if (code === 'ECONNREFUSED') {
    return `${label}：无法连接 ${host}（连接被拒绝，请检查地址/端口以及服务是否已启动）`
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `${label}：找不到主机 ${u.hostname}（请检查地址或网络）`
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return `${label}：连接 ${host} 超时（${seconds(timeoutMs)} 秒内未建立连接）`
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return `${label}：与 ${host} 的连接被重置（${code}）`
  }
  if (/CERT|SELF_SIGNED|TLS|DEPTH_ZERO|UNABLE_TO_VERIFY|ERR_SSL/i.test(code) || /certificate|self.signed|TLS/i.test(String(err?.message ?? ''))) {
    return `${label}：TLS 证书校验失败（${code || String(err?.message ?? e)}）；如为自签证书，请在连接设置里显式开启「忽略证书校验」（insecureTls）`
  }
  return `${label}：请求 ${redact(u)} 失败：${String(err?.message ?? e)}`
}

/**
 * 发一个 HTTP(S) 请求并读完响应体。
 * 网络层错误（连不上 / 超时 / TLS）→ reject 带可读中文的 Error；HTTP 非 2xx 不 reject，由调用方按状态码处理。
 */
export function httpRequest(urlStr: string, opts: SyncHttpRequest): Promise<SyncHttpResponse> {
  return new Promise<SyncHttpResponse>((resolve, reject) => {
    const label = opts.label ?? `${opts.method} ${urlStr}`
    let u: URL
    try {
      u = new URL(urlStr)
    } catch {
      reject(new Error(`${label}：地址不合法（${urlStr}）`))
      return
    }
    const isHttps = u.protocol === 'https:'
    if (!isHttps && u.protocol !== 'http:') {
      reject(new Error(`${label}：只支持 http:// 或 https:// 地址（收到 ${u.protocol}）`))
      return
    }
    const timeoutMs = opts.timeoutMs ?? httpTimeoutMs()
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    const body = opts.body
    if (body && body.length > 0 && !hasHeader(headers, 'content-length')) {
      headers['Content-Length'] = String(body.length)
    }

    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
    }

    let req: http.ClientRequest
    try {
      const agent = isHttps
        ? new https.Agent({ rejectUnauthorized: opts.insecureTls !== true, keepAlive: false, maxSockets: 1 })
        : new http.Agent({ keepAlive: false, maxSockets: 1 })
      req = (isHttps ? https : http).request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: opts.method,
          headers,
          agent
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          })
          res.on('end', () => {
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks)
              })
            )
          })
          res.on('error', (e) => {
            finish(() => reject(new Error(friendlyNetworkError(e, label, u, timeoutMs))))
          })
        }
      )
    } catch (e) {
      reject(new Error(`${label}：请求 ${redact(u)} 失败：${String((e as Error)?.message ?? e)}`))
      return
    }

    timer = setTimeout(() => {
      finish(() => reject(new Error(`${label}：请求超时（${seconds(timeoutMs)} 秒无响应）${redact(u)}`)))
      try {
        req.destroy()
      } catch {
        // ignore
      }
    }, timeoutMs)

    req.on('error', (e) => {
      finish(() => reject(new Error(friendlyNetworkError(e, label, u, timeoutMs))))
    })

    if (body && body.length > 0) req.write(body)
    req.end()
  })
}
