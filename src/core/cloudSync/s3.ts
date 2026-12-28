/**
 * S3 兼容对象存储远端（纯 Node：crypto + http/https；无 vscode / 无新依赖）。
 *
 * - 手写 AWS Signature Version 4（`AWS4-HMAC-SHA256`，service `s3`，region 配置）；
 *   `x-amz-content-sha256` = payload 的真实 sha256 hex；Host 头含端口；
 *   canonical URI 逐段 RFC3986 编码（保留 `/`）；canonical query 按编码后的 key/value 排序；
 * - path-style 默认；`pathStyle` 未指定时 endpoint 主机以 `amazonaws.com` / `aliyuncs.com` 结尾 → virtual-hosted
 *   （`bucket.` 前缀），否则 path-style；显式 `pathStyle` 优先；
 * - 同步根 = key 前缀 `<prefix>/`（prefix 默认 `bastion-sync`）：根白名单 + settings.json + deploy-tasks/*；
 *   backup 写 `<prefix>/backup/<stamp>/<rel>`；`list()` 忽略 `backup/` 与白名单之外的一切 key；
 * - `list` = ListObjectsV2（分页 `continuation-token`，解析 `<Key>`/`<Size>`，再逐个 GET）；
 * - 错误解析 `<Code>/<Message>` 给可读文案（403/401 提示签名/权限；404 提示桶不存在）；超时 20s。
 */
import * as crypto from 'node:crypto'
import { httpRequest, type SyncHttpResponse } from './http'
import {
  SYNC_BACKUP_DIR,
  isSafeRelPath,
  isSyncRelPath,
  type CloudRemote
} from './types'
import {
  assertSafeStamp,
  errorMessage,
  normalizeS3Endpoint,
  normalizeS3Prefix,
  sha256Hex,
  xmlUnescape
} from './util'

export interface S3Config {
  endpoint: string
  region: string
  bucket: string
  /** key 前缀；默认 `bastion-sync`（去首尾 `/`） */
  prefix?: string
  accessKeyId: string
  secretAccessKey: string
  /** 不指定时：endpoint 主机以 amazonaws.com / aliyuncs.com 结尾 → virtual-hosted，否则 path-style */
  pathStyle?: boolean
}

export interface S3Target {
  scheme: 'http' | 'https'
  /** Host 头（含端口；virtual-hosted 时含 `bucket.` 前缀） */
  host: string
  origin: string
  /** endpoint 自带的路径前缀（无尾部 `/`；通常为空） */
  basePath: string
  bucket: string
  prefix: string
  pathStyle: boolean
  region: string
  accessKeyId: string
  secretAccessKey: string
}

interface SigV4Input {
  method: string
  /** 已按 RFC3986 编码的路径（保留 `/`） */
  canonicalUri: string
  /** 已规范化的 query（不含 `?`；无查询串时为空字符串） */
  canonicalQuery: string
  /** 参与签名的头：name → 值（大小写不敏感；会按小写名排序、值 trim + 合并空白） */
  headers: Record<string, string>
  /** payload 的 sha256 hex（空 body = 空串的 sha256） */
  payloadHash: string
  region: string
  /** 默认 `s3` */
  service?: string
  /** `YYYYMMDDTHHmmssZ`（UTC） */
  amzDate: string
  accessKeyId: string
  secretAccessKey: string
}

interface SigV4Result {
  authorization: string
  signature: string
  canonicalRequest: string
  stringToSign: string
  signedHeaders: string
  scope: string
}

/** RFC3986 编码（encodeURIComponent + 额外编码 `!'()*`；`~` 保持不编码）—— SigV4 的 URI 编码规则 */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

/** 把原始路径（未编码，可含中文/空格）逐段 RFC3986 编码，保留 `/`；空段保留 */
export function encodeS3Path(rawPath: string): string {
  return rawPath
    .split('/')
    .map((seg) => awsUriEncode(seg))
    .join('/')
}

/** canonical query：按编码后的 key（再按 value）排序，`k=v` 用 `&` 连接；空值写成 `k=` */
export function buildCanonicalQuery(params: Record<string, string | undefined>): string {
  const pairs: Array<[string, string]> = []
  for (const key of Object.keys(params ?? {})) {
    const value = params[key]
    if (value === undefined) continue
    pairs.push([awsUriEncode(key), awsUriEncode(value)])
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest()
}

function hmacHex(key: Buffer | string, data: string): string {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex')
}

/** `YYYYMMDDTHHmmssZ`（UTC） */
export function formatAmzDate(d: Date = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/**
 * 手写 SigV4 签名（导出供单测用固定向量校验）。
 * 返回 Authorization 头、签名、canonicalRequest、stringToSign 等中间值（便于排查 / 单测）。
 */
export function signAwsV4(input: SigV4Input): SigV4Result {
  const service = input.service ?? 's3'
  const amzDate = input.amzDate
  const date = amzDate.slice(0, 8)
  const scope = `${date}/${input.region}/${service}/aws4_request`

  // 参与签名的头：名小写、排序、值 trim + 合并连续空白（含换行）
  const lowered = new Map<string, string>()
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    lowered.set(name.toLowerCase(), String(value).trim().replace(/\s+/g, ' '))
  }
  const names = [...lowered.keys()].sort()
  const canonicalHeaders = names.map((n) => `${n}:${lowered.get(n)}\n`).join('')
  const signedHeaders = names.join(';')

  const method = String(input.method ?? 'GET').toUpperCase()
  const canonicalRequest = [
    method,
    input.canonicalUri,
    input.canonicalQuery ?? '',
    canonicalHeaders,
    signedHeaders,
    input.payloadHash
  ].join('\n')

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacSha256('AWS4' + input.secretAccessKey, date)
  const kRegion = hmacSha256(kDate, input.region)
  const kService = hmacSha256(kRegion, service)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = hmacHex(kSigning, stringToSign)
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return { authorization, signature, canonicalRequest, stringToSign, signedHeaders, scope }
}

/**
 * 解析并校验 S3 配置，算出实际请求目标（path-style / virtual-hosted）。
 * 配置不合法 → 抛可读错误。
 */
export function resolveS3Target(cfg: S3Config): S3Target {
  const endpoint = normalizeS3Endpoint(cfg?.endpoint)
  if (!endpoint) throw new Error('S3 Endpoint 不能为空（例如 http://127.0.0.1:9000 或 https://s3.amazonaws.com）')
  let u: URL
  try {
    u = new URL(endpoint)
  } catch {
    throw new Error(`S3 Endpoint 不合法：${endpoint}（例如 http://127.0.0.1:9000 或 https://s3.amazonaws.com）`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`S3 Endpoint 必须以 http:// 或 https:// 开头（收到 ${u.protocol}）`)
  }
  if (!u.hostname) throw new Error(`S3 Endpoint 缺少主机名：${endpoint}`)

  const bucket = (cfg?.bucket ?? '').trim()
  if (!bucket) throw new Error('S3 Bucket 不能为空')
  if (/[\/\\\s]/.test(bucket) || bucket.includes('..') || bucket.startsWith('.')) {
    throw new Error(`S3 Bucket 名称不合法：${bucket}`)
  }
  const region = (cfg?.region ?? '').trim() || 'us-east-1'
  const accessKeyId = (cfg?.accessKeyId ?? '').trim()
  const secretAccessKey = cfg?.secretAccessKey ?? ''
  if (!accessKeyId) throw new Error('S3 Access Key ID 不能为空')
  if (!secretAccessKey) throw new Error('S3 Secret Access Key 不能为空')

  const prefix = normalizeS3Prefix(cfg?.prefix)
  const hostname = u.hostname.toLowerCase()
  const autoVirtual = hostname.endsWith('amazonaws.com') || hostname.endsWith('aliyuncs.com')
  const pathStyle = typeof cfg?.pathStyle === 'boolean' ? cfg.pathStyle : !autoVirtual
  const port = u.port ? `:${u.port}` : ''
  const host = pathStyle ? `${u.hostname}${port}` : `${bucket}.${u.hostname}${port}`
  let basePath = u.pathname.replace(/\/+$/, '')
  if (basePath === '/') basePath = ''

  return {
    scheme: u.protocol === 'https:' ? 'https' : 'http',
    host,
    origin: `${u.protocol}//${host}`,
    basePath,
    bucket,
    prefix,
    pathStyle,
    region,
    accessKeyId,
    secretAccessKey
  }
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300
}

export interface S3ListPage {
  contents: Array<{ key: string; size: number }>
  isTruncated: boolean
  nextToken?: string
}

/** 解析 ListObjectsV2 响应 XML（不引 XML 库；命名空间前缀可选） */
export function parseListObjectsV2Xml(xml: string): S3ListPage {
  const contents: Array<{ key: string; size: number }> = []
  const blockRe = /<(?:[A-Za-z_][\w.-]*:)?Contents\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Contents>/gi
  let m: RegExpExecArray | null
  while ((m = blockRe.exec(xml)) !== null) {
    const block = m[1]
    const keyM = /<(?:[A-Za-z_][\w.-]*:)?Key>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Key>/i.exec(block)
    if (!keyM) continue
    const key = xmlUnescape(keyM[1].trim())
    const sizeM = /<(?:[A-Za-z_][\w.-]*:)?Size>(\d+)<\/(?:[A-Za-z_][\w.-]*:)?Size>/i.exec(block)
    contents.push({ key, size: sizeM ? Number(sizeM[1]) : 0 })
  }
  const truncM = /<(?:[A-Za-z_][\w.-]*:)?IsTruncated>\s*(true|false)\s*<\/(?:[A-Za-z_][\w.-]*:)?IsTruncated>/i.exec(xml)
  const isTruncated = !!truncM && truncM[1].toLowerCase() === 'true'
  const tokenM = /<(?:[A-Za-z_][\w.-]*:)?NextContinuationToken>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?NextContinuationToken>/i.exec(xml)
  const nextToken = tokenM ? xmlUnescape(tokenM[1].trim()) : undefined
  return { contents, isTruncated, nextToken: nextToken || undefined }
}

function parseS3ErrorXml(body: Buffer): { code: string; message: string } {
  const xml = body.toString('utf8')
  const codeM = /<(?:[A-Za-z_][\w.-]*:)?Code>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Code>/i.exec(xml)
  const msgM = /<(?:[A-Za-z_][\w.-]*:)?Message>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Message>/i.exec(xml)
  return {
    code: codeM ? xmlUnescape(codeM[1].trim()) : '',
    message: msgM ? xmlUnescape(msgM[1].trim()) : ''
  }
}

function s3Error(method: string, target: S3Target, key: string | null, res: { status: number; body: Buffer }): Error {
  const err = parseS3ErrorXml(res.body)
  const where = key === null ? `桶 ${target.bucket}（前缀 ${target.prefix}/）` : `桶 ${target.bucket} 的对象 ${key}`
  const code = err.code ? ` ${err.code}` : ''
  const detail = err.message ? `：${err.message}` : ''
  if (
    res.status === 401 ||
    res.status === 403 ||
    /^(InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|InvalidToken|ExpiredToken|RequestTimeTooSkewed|AuthorizationHeaderMalformed)$/i.test(err.code)
  ) {
    return new Error(
      `S3 认证或权限失败（HTTP ${res.status}${code}，${method} ${where}）：请检查 Access Key ID / Secret Access Key、Region 与桶权限${detail}`
    )
  }
  if (res.status === 404 || /^NoSuchBucket$/i.test(err.code)) {
    return new Error(
      `S3 桶不存在或无权限（HTTP ${res.status}${code}，${method} ${where}）：请检查 Endpoint、Bucket 名称与 Region${detail}`
    )
  }
  return new Error(`S3 请求失败（HTTP ${res.status}${code}，${method} ${where}）${detail}`)
}

interface S3Client {
  target: S3Target
  request(method: string, key: string | null, query?: Record<string, string>, body?: Buffer): Promise<SyncHttpResponse>
  list(): Promise<Record<string, Buffer>>
  put(relPath: string, data: Buffer): Promise<void>
  del(relPath: string): Promise<void>
  putBackup(relPath: string, data: Buffer, stamp: string): Promise<void>
  probe(): Promise<void>
}

function makeS3Client(cfg: S3Config): S3Client {
  const target = resolveS3Target(cfg)

  /** 原始（未编码）请求路径：path-style `/bucket/key`；virtual-hosted `/key`；桶级请求无 key */
  function rawPathFor(key: string | null): string {
    if (target.pathStyle) {
      return `${target.basePath}/${target.bucket}${key === null ? '' : `/${key}`}`
    }
    return key === null ? `${target.basePath}/` : `${target.basePath}/${key}`
  }

  async function request(
    method: string,
    key: string | null,
    query?: Record<string, string>,
    body?: Buffer
  ): Promise<SyncHttpResponse> {
    const canonicalUri = encodeS3Path(rawPathFor(key))
    const canonicalQuery = buildCanonicalQuery(query ?? {})
    const payload = body ?? Buffer.alloc(0)
    const payloadHash = sha256Hex(payload)
    const amzDate = formatAmzDate(new Date())
    const signed = signAwsV4({
      method,
      canonicalUri,
      canonicalQuery,
      headers: {
        host: target.host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate
      },
      payloadHash,
      region: target.region,
      service: 's3',
      amzDate,
      accessKeyId: target.accessKeyId,
      secretAccessKey: target.secretAccessKey
    })
    const headers: Record<string, string> = {
      Host: target.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: signed.authorization
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/octet-stream'
      headers['Content-Length'] = String(body.length)
    }
    const url = `${target.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`
    return httpRequest(url, {
      method,
      headers,
      body: body !== undefined && body.length > 0 ? body : undefined,
      label: `S3 ${method}`
    })
  }

  function assertRel(relPath: string): void {
    if (!isSafeRelPath(relPath)) throw new Error(`S3 同步路径不合法：${relPath}`)
  }

  async function list(): Promise<Record<string, Buffer>> {
    const prefixBase = `${target.prefix}/`
    const rels: string[] = []
    let token: string | undefined
    // 分页：continuation-token；加页数上限防御异常服务端
    for (let page = 0; page < 10_000; page++) {
      const query: Record<string, string> = { 'list-type': '2', prefix: prefixBase }
      if (token) query['continuation-token'] = token
      const res = await request('GET', null, query)
      if (!isOk(res.status)) throw s3Error('GET', target, null, res)
      const parsed = parseListObjectsV2Xml(res.body.toString('utf8'))
      for (const obj of parsed.contents) {
        if (!obj.key.startsWith(prefixBase)) continue
        const rel = obj.key.slice(prefixBase.length)
        // 只取同步文件：顶层白名单 + settings.json + deploy-tasks/*；backup/ 等一律忽略
        if (!isSyncRelPath(rel)) continue
        rels.push(rel)
      }
      if (!parsed.isTruncated) break
      if (!parsed.nextToken || parsed.nextToken === token) break
      token = parsed.nextToken
    }

    const out: Record<string, Buffer> = {}
    for (const rel of [...new Set(rels)].sort()) {
      const key = `${target.prefix}/${rel}`
      const res = await request('GET', key)
      if (isOk(res.status)) {
        out[rel] = res.body
        continue
      }
      // 列出后被删（并发场景）：跳过
      if (res.status === 404) continue
      throw s3Error('GET', target, key, res)
    }
    return out
  }

  async function put(relPath: string, data: Buffer): Promise<void> {
    assertRel(relPath)
    const key = `${target.prefix}/${relPath}`
    const res = await request('PUT', key, undefined, Buffer.isBuffer(data) ? data : Buffer.from(data))
    if (!isOk(res.status)) throw s3Error('PUT', target, key, res)
  }

  async function del(relPath: string): Promise<void> {
    assertRel(relPath)
    const key = `${target.prefix}/${relPath}`
    const res = await request('DELETE', key)
    if (isOk(res.status) || res.status === 404) return
    throw s3Error('DELETE', target, key, res)
  }

  async function putBackup(relPath: string, data: Buffer, stamp: string): Promise<void> {
    assertRel(relPath)
    assertSafeStamp(stamp)
    const key = `${target.prefix}/${SYNC_BACKUP_DIR}/${stamp}/${relPath}`
    const res = await request('PUT', key, undefined, Buffer.isBuffer(data) ? data : Buffer.from(data))
    if (!isOk(res.status)) throw s3Error('PUT', target, key, res)
  }

  async function probe(): Promise<void> {
    // ListObjectsV2 max-keys=1 + prefix：只读探测（连通性 / 签名 / 权限 / 桶是否存在）
    const query: Record<string, string> = { 'list-type': '2', 'max-keys': '1', prefix: `${target.prefix}/` }
    const res = await request('GET', null, query)
    if (!isOk(res.status)) throw s3Error('GET', target, null, res)
  }

  return { target, request, list, put, del, putBackup, probe }
}

/** 创建 S3 远端（配置不合法时同步抛出可读错误；网络/认证错误在 list/put/del 时抛出） */
export function createS3Remote(cfg: S3Config): CloudRemote {
  const c = makeS3Client(cfg)
  return {
    list: () => c.list(),
    put: (relPath, data) => c.put(relPath, data),
    del: (relPath) => c.del(relPath),
    putBackup: (relPath, data, stamp) => c.putBackup(relPath, data, stamp)
  }
}

/**
 * 测试 S3 连接：ListObjectsV2 `max-keys=1` + `prefix=<prefix>/`（只读，不写任何东西）。
 * 永远不抛：返回 `{ ok, message }`（403 → 签名/权限；404 → 桶不存在；连不上 → 网络错误）。
 */
export async function testS3Connection(cfg: S3Config): Promise<{ ok: boolean; message: string }> {
  try {
    const c = makeS3Client(cfg)
    await c.probe()
    return {
      ok: true,
      message: `连接成功：S3 桶 ${c.target.bucket} 可访问（Endpoint ${c.target.origin}，Region ${c.target.region}，前缀 ${c.target.prefix}/，${c.target.pathStyle ? 'path-style' : 'virtual-hosted' }）`
    }
  } catch (e) {
    return { ok: false, message: errorMessage(e) }
  }
}
