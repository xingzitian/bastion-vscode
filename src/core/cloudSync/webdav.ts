/**
 * WebDAV 远端（纯 Node：http/https；无 vscode / 无新依赖）。
 *
 * - 同步根 = 规范化 base（补尾斜杠）+ `bastion-sync/`；
 * - Basic Auth；PROPFIND Depth: 1（解析 href / URL decode / 忽略目录自身与 backup/）；
 * - GET / PUT / DELETE / MKCOL；MKCOL 405/409 容忍（先尽量建父目录，也兼容 PUT 自动建目录的服务）；
 * - 中文 / 空格路径逐段 encodeURIComponent；
 * - list 不存在 → 空 map；put 时自动建目录；putBackup → `<root>/backup/<stamp>/<rel>`；
 * - 非 2xx 给可读错误（含状态码 / 路径；401/403 提示账号密码 / 权限）；超时 20s；
 * - HTTPS 默认校验证书，`insecureTls: true` 时才 `rejectUnauthorized:false`。
 */
import { httpRequest, type SyncHttpResponse } from './http'
import {
  SYNC_BACKUP_DIR,
  SYNC_DEPLOY_DIR,
  SYNC_REMOTE_ROOT,
  SYNC_TOP_LEVEL_FILES,
  isDeployTaskRelPath,
  isSafeRelPath,
  type CloudRemote
} from './types'
import {
  assertSafeStamp,
  errorMessage,
  safeDecodeURIComponent,
  xmlUnescape
} from './util'

export interface WebDavConfig {
  url: string
  username: string
  password: string
  insecureTls?: boolean
}

export interface WebDavLocation {
  /** 规范化 base（带尾斜杠；不含内嵌凭据 / 查询串 / hash） */
  baseUrl: string
  /** 同步根 URL：`base + 'bastion-sync/'` */
  rootUrl: string
  /** 同步根的路径段（已解码），例如 `['dav', 'bastion-sync']` */
  rootSegments: string[]
}

const PROPFIND_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/></D:prop></D:propfind>',
  'utf8'
)

function isOk(status: number): boolean {
  return status >= 200 && status < 300
}

function decodePathSegments(pathname: string): string[] {
  const out: string[] = []
  for (const raw of pathname.split('/')) {
    const seg = safeDecodeURIComponent(raw)
    if (seg === '') continue
    out.push(seg)
  }
  return out
}

function encodeRelPath(rel: string): string {
  return rel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

/**
 * 规范化 WebDAV base：要求 http/https；路径补尾斜杠；丢弃查询串/hash/内嵌凭据。
 * 同步根 = `baseUrl + 'bastion-sync/'`。不合法时抛可读错误。
 */
export function resolveWebDavLocation(url: string): WebDavLocation {
  const raw = (url ?? '').trim()
  if (!raw) throw new Error('WebDAV 地址不能为空（示例：https://dav.example.com/dav/）')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error(`WebDAV 地址不合法：${raw}（示例：https://dav.example.com/dav/）`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`WebDAV 地址必须以 http:// 或 https:// 开头（收到 ${u.protocol}）`)
  }
  if (!u.hostname) throw new Error(`WebDAV 地址缺少主机名：${raw}`)
  let pathname = u.pathname || '/'
  if (!pathname.endsWith('/')) pathname += '/'
  const baseUrl = `${u.origin}${pathname}`
  const rootUrl = `${baseUrl}${SYNC_REMOTE_ROOT}/`
  const rootSegments = decodePathSegments(new URL(rootUrl).pathname)
  return { baseUrl, rootUrl, rootSegments }
}

function displayPath(url: string): string {
  try {
    const u = new URL(url)
    return safeDecodeURIComponent(u.pathname)
  } catch {
    return url
  }
}

function responseDetail(body: Buffer): string {
  const text = body
    .toString('utf8')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, 160)
}

function davError(method: string, url: string, res: { status: number; body: Buffer }): Error {
  const p = displayPath(url)
  const detail = responseDetail(res.body)
  const suffix = detail ? `：${detail}` : ''
  if (res.status === 401) {
    return new Error(`WebDAV 认证失败（HTTP 401，${method} ${p}）：请检查用户名和密码${suffix}`)
  }
  if (res.status === 403) {
    return new Error(`WebDAV 没有权限（HTTP 403，${method} ${p}）：请检查该账号对目录的读写权限${suffix}`)
  }
  if (res.status === 404) {
    return new Error(`WebDAV 路径不存在（HTTP 404，${method} ${p}）${suffix}`)
  }
  if (res.status === 409) {
    return new Error(
      `WebDAV 请求冲突（HTTP 409，${method} ${p}）：父目录不存在或与现有资源冲突；请检查 WebDAV 地址里的目录是否存在${suffix}`
    )
  }
  if (res.status >= 300 && res.status < 400) {
    return new Error(
      `WebDAV 地址被重定向（HTTP ${res.status}，${method} ${p}）：请检查地址是否需要改成 https 或补/去子目录${suffix}`
    )
  }
  return new Error(`WebDAV 请求失败（HTTP ${res.status}，${method} ${p}）${suffix}`)
}

interface DavEntry {
  href: string
  isCollection: boolean
}

/** 极简 WebDAV multistatus 解析（不引 XML 库）：抽出每个 response 的 href 与是否 collection */
function parsePropfindXml(xml: string): DavEntry[] {
  const entries: DavEntry[] = []
  const responseRe = /<(?:[A-Za-z_][\w.-]*:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?response>/gi
  let m: RegExpExecArray | null
  while ((m = responseRe.exec(xml)) !== null) {
    const block = m[1]
    const hrefM = /<(?:[A-Za-z_][\w.-]*:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?href>/i.exec(block)
    if (!hrefM) continue
    const href = xmlUnescape(hrefM[1].trim())
    if (!href) continue
    // 只看 resourcetype（或任何 <...collection> 标签）；文件不会有 collection 标签
    const isCollection = /<(?:[A-Za-z_][\w.-]*:)?collection\b/i.test(block)
    entries.push({ href, isCollection })
  }
  return entries
}

function hasMultistatus(body: Buffer): boolean {
  return /multistatus/i.test(body.toString('utf8'))
}

function sortRecord<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {}
  for (const k of Object.keys(map).sort()) out[k] = map[k]
  return out
}

function assertRel(relPath: string): void {
  if (!isSafeRelPath(relPath)) throw new Error(`WebDAV 同步路径不合法：${relPath}`)
}

interface DavClient {
  loc: WebDavLocation
  list(): Promise<Record<string, Buffer>>
  put(relPath: string, data: Buffer): Promise<void>
  del(relPath: string): Promise<void>
  putBackup(relPath: string, data: Buffer, stamp: string): Promise<void>
  /** 测试连接用：确保 root 存在 + 写/删一个探针文件（验证可读写） */
  probe(): Promise<void>
}

function makeDavClient(cfg: WebDavConfig): DavClient {
  const loc = resolveWebDavLocation(cfg.url)
  const auth =
    'Basic ' + Buffer.from(`${cfg.username ?? ''}:${cfg.password ?? ''}`, 'utf8').toString('base64')
  const insecureTls = cfg.insecureTls === true
  // 已知存在的目录（rel 目录，'' = 同步根）；服务端目录被外部删掉时 PUT 404/409 会清空重试
  const createdDirs = new Set<string>()
  // 记录尚未确认是否存在（可能被外部删）的目录缓存属于同一 remote 实例；实例生命周期 = 一次同步/一次探测

  async function request(
    method: string,
    url: string,
    extra: { headers?: Record<string, string>; body?: Buffer } = {}
  ): Promise<SyncHttpResponse> {
    return httpRequest(url, {
      method,
      headers: { Authorization: auth, ...(extra.headers ?? {}) },
      body: extra.body,
      insecureTls,
      label: `WebDAV ${method}`
    })
  }

  const dirUrl = (dirRel: string): string => (dirRel ? loc.rootUrl + encodeRelPath(dirRel) + '/' : loc.rootUrl)
  const fileUrl = (rel: string): string => loc.rootUrl + encodeRelPath(rel)

  async function mkcol(dirRel: string): Promise<void> {
    const url = dirUrl(dirRel)
    const res = await request('MKCOL', url)
    if (isOk(res.status) || res.status === 405 || res.status === 409) return
    throw davError('MKCOL', url, res)
  }

  /** 逐级确保目录存在（root → root/a → root/a/b）；405/409 容忍，真正的错误交给后续 PUT 或 MKCOL 4xx 暴露 */
  async function ensureDir(dirRel: string): Promise<void> {
    if (!createdDirs.has('')) {
      await mkcol('')
      createdDirs.add('')
    }
    let current = ''
    for (const part of dirRel ? dirRel.split('/') : []) {
      current = current ? `${current}/${part}` : part
      if (createdDirs.has(current)) continue
      await mkcol(current)
      createdDirs.add(current)
    }
  }

  async function putAbsolute(absRel: string, data: Buffer): Promise<void> {
    assertRel(absRel)
    const url = fileUrl(absRel)
    const slash = absRel.lastIndexOf('/')
    const parent = slash < 0 ? '' : absRel.slice(0, slash)
    const headers = { 'Content-Type': 'application/octet-stream' }
    await ensureDir(parent)
    let res = await request('PUT', url, { headers, body: data })
    if (!isOk(res.status) && (res.status === 404 || res.status === 409)) {
      // 目录缓存可能过期（或服务端要求先 MKCOL）：清缓存重试一次
      createdDirs.clear()
      await ensureDir(parent)
      res = await request('PUT', url, { headers, body: data })
    }
    if (!isOk(res.status)) throw davError('PUT', url, res)
  }

  async function delAbsolute(absRel: string): Promise<void> {
    assertRel(absRel)
    const url = fileUrl(absRel)
    const res = await request('DELETE', url)
    if (isOk(res.status) || res.status === 404 || res.status === 410) return
    throw davError('DELETE', url, res)
  }

  async function getAbsolute(rel: string): Promise<Buffer | null> {
    const url = fileUrl(rel)
    const res = await request('GET', url)
    if (isOk(res.status)) return res.body
    if (res.status === 404) return null
    throw davError('GET', url, res)
  }

  async function propfind(url: string, depth: '0' | '1'): Promise<{ res: SyncHttpResponse; entries: DavEntry[] }> {
    const res = await request('PROPFIND', url, {
      headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY
    })
    if (!isOk(res.status)) return { res, entries: [] }
    if (!hasMultistatus(res.body)) {
      throw new Error(
        `WebDAV 服务返回了非 WebDAV 响应（PROPFIND ${displayPath(url)} 没有 multistatus）：请确认地址是 WebDAV 服务`
      )
    }
    return { res, entries: parsePropfindXml(res.body.toString('utf8')) }
  }

  /** 把 PROPFIND 的 href 解析成相对同步根的 rel（尝试以请求 URL / base URL 为相对基准，兼容相对 href） */
  function relCandidates(href: string, requestUrl: string): string[] {
    const out: string[] = []
    for (const base of [requestUrl, loc.baseUrl]) {
      let u: URL
      try {
        u = new URL(href, base)
      } catch {
        continue
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      const segs = decodedSegments(u.pathname)
      if (segs.length <= loc.rootSegments.length) continue
      let match = true
      for (let i = 0; i < loc.rootSegments.length; i++) {
        if (segs[i] !== loc.rootSegments[i]) {
          match = false
          break
        }
      }
      if (!match) continue
      const rel = segs.slice(loc.rootSegments.length).join('/')
      if (rel && !out.includes(rel)) out.push(rel)
    }
    return out
  }

  function decodedSegments(pathname: string): string[] {
    return decodePathSegments(pathname)
  }

  function pickRel(href: string, requestUrl: string, accept: (rel: string) => boolean): string | null {
    for (const rel of relCandidates(href, requestUrl)) {
      if (accept(rel)) return rel
    }
    return null
  }

  async function list(): Promise<Record<string, Buffer>> {
    const out: Record<string, Buffer> = {}
    const root = await propfind(loc.rootUrl, '1')
    if (!isOk(root.res.status)) {
      // 同步根还不存在 → 空（首次 put 时再建）
      if (root.res.status === 404 || root.res.status === 409) return out
      throw davError('PROPFIND', loc.rootUrl, root.res)
    }

    let hasDeployDir = false
    for (const ent of root.entries) {
      const rel = pickRel(ent.href, loc.rootUrl, (r) => SYNC_TOP_LEVEL_FILES.includes(r) || r === SYNC_DEPLOY_DIR)
      if (rel === null) continue
      if (rel === SYNC_DEPLOY_DIR) {
        hasDeployDir = true
        continue
      }
      if (ent.isCollection) continue
      const buf = await getAbsolute(rel)
      if (buf !== null) out[rel] = buf
    }

    if (hasDeployDir) {
      const deployUrl = `${loc.rootUrl}${SYNC_DEPLOY_DIR}/`
      const dep = await propfind(deployUrl, '1')
      if (!isOk(dep.res.status)) {
        if (dep.res.status !== 404 && dep.res.status !== 409) throw davError('PROPFIND', deployUrl, dep.res)
      } else {
        const rels: string[] = []
        for (const ent of dep.entries) {
          if (ent.isCollection) continue
          const rel = pickRel(ent.href, deployUrl, (r) => isDeployTaskRelPath(r))
          if (rel !== null) rels.push(rel)
        }
        for (const rel of [...new Set(rels)].sort()) {
          const buf = await getAbsolute(rel)
          if (buf !== null) out[rel] = buf
        }
      }
    }
    return sortRecord(out)
  }

  async function probe(): Promise<void> {
    const root = await propfind(loc.rootUrl, '0')
    if (!isOk(root.res.status)) {
      if (root.res.status === 404 || root.res.status === 409) {
        // 同步根不存在：MKCOL 探测（创建它）
        const res = await request('MKCOL', loc.rootUrl)
        if (!isOk(res.status) && res.status !== 405) {
          if (res.status === 409) {
            throw new Error(
              `WebDAV 同步目录无法创建（HTTP 409）：请检查地址 ${displayPath(loc.baseUrl)} 下的目录是否存在，或地址是否写错`
            )
          }
          throw davError('MKCOL', loc.rootUrl, res)
        }
        createdDirs.add('')
      } else {
        throw davError('PROPFIND', loc.rootUrl, root.res)
      }
    } else {
      createdDirs.add('')
    }

    // 写一个探针文件并删掉：验证「可写」而不只是「可读/可列目录」
    const probeName = `.bastion-sync-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const probeUrl = loc.rootUrl + encodeURIComponent(probeName)
    const put = await request('PUT', probeUrl, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: Buffer.from('bastion-sync probe', 'utf8')
    })
    if (!isOk(put.status)) throw davError('PUT', probeUrl, put)
    try {
      await request('DELETE', probeUrl)
    } catch {
      // 清理探针失败不影响「可读写」判断（该文件名不在白名单，list 会忽略）
    }
  }

  return {
    loc,
    list,
    put: (relPath, data) => putAbsolute(relPath, data),
    del: (relPath) => delAbsolute(relPath),
    async putBackup(relPath, data, stamp) {
      assertRel(relPath)
      assertSafeStamp(stamp)
      await putAbsolute(`${SYNC_BACKUP_DIR}/${stamp}/${relPath}`, data)
    },
    probe
  }
}

/** 创建 WebDAV 远端（配置不合法时同步抛出可读错误；网络/认证错误在 list/put/del 时抛出） */
export function createWebDavRemote(cfg: WebDavConfig): CloudRemote {
  const c = makeDavClient(cfg)
  return {
    list: () => c.list(),
    put: (relPath, data) => c.put(relPath, data),
    del: (relPath) => c.del(relPath),
    putBackup: (relPath, data, stamp) => c.putBackup(relPath, data, stamp)
  }
}

/**
 * 测试 WebDAV 连接：PROPFIND 同步根（不存在则 MKCOL 创建）+ PUT/DELETE 探针文件（验证可读写）。
 * 永远不抛：返回 `{ ok, message }`。
 */
export async function testWebDavConnection(cfg: WebDavConfig): Promise<{ ok: boolean; message: string }> {
  try {
    const c = makeDavClient(cfg)
    await c.probe()
    return { ok: true, message: `连接成功：WebDAV 可读写，同步目录 ${displayPath(c.loc.rootUrl)}` }
  } catch (e) {
    return { ok: false, message: errorMessage(e) }
  }
}
