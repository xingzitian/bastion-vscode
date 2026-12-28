// 云同步远端（不联网）：WebDAV / S3 对本地假 HTTP 服务器 + SigV4 签名向量 / canonical 编码单测。
// 真实 rclone serve webdav / serve s3 的验证在 e2e/手测里（见汇报），这里不依赖任何外部服务。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as path from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  awsUriEncode,
  buildCanonicalQuery,
  createS3Remote,
  createWebDavRemote,
  encodeS3Path,
  parseListObjectsV2Xml,
  resolveS3Target,
  resolveWebDavLocation,
  sha256Hex,
  signAwsV4,
  testS3Connection,
  testWebDavConnection,
  type S3Config,
  type WebDavConfig
} from '../core/cloudSync'

// ───────────────────────────── 通用：本地假 HTTP 服务器 ─────────────────────────────

interface CapturedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

interface RawServer {
  url: string
  port: number
  requests: CapturedRequest[]
  close: () => Promise<void>
}

function startRawServer(handler: (req: CapturedRequest, res: http.ServerResponse) => void): Promise<RawServer> {
  const requests: CapturedRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const cap: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks)
      }
      requests.push(cap)
      try {
        handler(cap, res)
      } catch (e) {
        res.statusCode = 500
        res.end(String(e))
      }
    })
  })
  return new Promise<RawServer>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        requests,
        close: async () => {
          server.closeAllConnections?.()
          await new Promise<void>((r) => server.close(() => r()))
        }
      })
    })
  })
}

function xmlEsc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function xmlUnescapeTest(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function encodePathForHref(p: string): string {
  return p
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

async function waitTick(ms = 10): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

// ───────────────────────────── 假 WebDAV 服务器 ─────────────────────────────

const DAV_USER = 'syncuser'
const DAV_PASS = 'syncpass'
const DAV_BASE = '/dav'

interface FakeDavOptions {
  /** 用相对 href（有些服务端这么返回）；默认绝对路径 href */
  relativeHrefs?: boolean
  basePath?: string
  user?: string
  pass?: string
  /** 强制某些方法返回指定状态码（不执行实际操作） */
  statusOverride?: Record<string, number>
}

interface FakeDav {
  url: string
  rootUrl: string
  port: number
  dirs: Set<string>
  files: Map<string, Buffer>
  requests: Array<{ method: string; rawUrl: string; path: string; depth: string }>
  close: () => Promise<void>
}

function decodeRawPath(rawPath: string): string {
  const joined = rawPath
    .split('/')
    .map((s) => safeDecode(s))
    .join('/')
  const trimmed = joined.replace(/\/+$/, '')
  return trimmed || '/'
}

async function startFakeDav(opts: FakeDavOptions = {}): Promise<FakeDav> {
  const basePath = opts.basePath ?? DAV_BASE
  const user = opts.user ?? DAV_USER
  const pass = opts.pass ?? DAV_PASS
  const expectedAuth = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')
  const dirs = new Set<string>([basePath])
  const files = new Map<string, Buffer>()
  const requests: Array<{ method: string; rawUrl: string; path: string; depth: string }> = []

  const raw = await startRawServer((req, res) => {
    const u = new URL(req.url, 'http://fake.local')
    const p = decodeRawPath(u.pathname)
    const method = req.method
    requests.push({ method, rawUrl: req.url, path: p, depth: String(req.headers.depth ?? '') })

    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}): void => {
      res.statusCode = status
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
      res.end(body)
    }

    if (req.headers.authorization !== expectedAuth) {
      send(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="fake-dav"' })
      return
    }
    const forced = opts.statusOverride?.[method]
    if (forced) {
      send(forced, `forced ${method} ${forced}`)
      return
    }

    if (method === 'PROPFIND') {
      if (!dirs.has(p)) {
        send(404, 'Not Found')
        return
      }
      const depth = String(req.headers.depth ?? '1')
      const entries: Array<{ p: string; isDir: boolean }> = [{ p, isDir: true }]
      if (depth !== '0') {
        for (const d of dirs) {
          if (d !== p && path.posix.dirname(d) === p) entries.push({ p: d, isDir: true })
        }
        for (const f of files.keys()) {
          if (path.posix.dirname(f) === p) entries.push({ p: f, isDir: false })
        }
      }
      const relHref = (e: { p: string; isDir: boolean }): string => {
        if (opts.relativeHrefs) {
          if (e.p === p) return './'
          return encodeURIComponent(path.posix.basename(e.p)) + (e.isDir ? '/' : '')
        }
        return encodePathForHref(e.p) + (e.isDir && e.p !== '/' ? '/' : '')
      }
      const rows = entries.map((e) => {
        const props = e.isDir
          ? '<D:resourcetype><D:collection/></D:resourcetype>'
          : `<D:resourcetype/><D:getcontentlength>${files.get(e.p)?.length ?? 0}</D:getcontentlength>`
        return (
          `<D:response><D:href>${xmlEsc(relHref(e))}</D:href>` +
          `<D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
        )
      })
      const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${rows.join('\n')}\n</D:multistatus>\n`
      send(207, xml, { 'Content-Type': 'application/xml; charset=utf-8' })
      return
    }

    if (method === 'MKCOL') {
      if (dirs.has(p) || files.has(p)) {
        send(405, 'Method Not Allowed')
        return
      }
      if (!dirs.has(path.posix.dirname(p))) {
        send(409, 'Conflict')
        return
      }
      dirs.add(p)
      send(201, '')
      return
    }

    if (method === 'PUT') {
      if (!dirs.has(path.posix.dirname(p))) {
        send(409, 'Conflict')
        return
      }
      const existed = files.has(p)
      files.set(p, Buffer.from(req.body))
      send(existed ? 204 : 201, '')
      return
    }

    if (method === 'GET') {
      const f = files.get(p)
      if (!f) {
        send(404, 'Not Found')
        return
      }
      send(200, f, { 'Content-Type': 'application/octet-stream' })
      return
    }

    if (method === 'DELETE') {
      if (files.delete(p)) {
        send(204, '')
        return
      }
      if (dirs.has(p)) {
        dirs.delete(p)
        send(204, '')
        return
      }
      send(404, 'Not Found')
      return
    }

    send(405, 'Method Not Allowed')
  })

  return {
    // 注意：url 带上 basePath（fake 服务的 WebDAV 根是 basePath），rootUrl = url + '/bastion-sync/'
    url: `${raw.url}${basePath}`,
    rootUrl: `${raw.url}${basePath}/bastion-sync/`,
    port: raw.port,
    dirs,
    files,
    requests,
    close: raw.close
  }
}

function davCfg(url: string, over: Partial<WebDavConfig> = {}): WebDavConfig {
  return { url, username: DAV_USER, password: DAV_PASS, ...over }
}

// ───────────────────────────── WebDAV 测试 ─────────────────────────────

test('WebDAV：resolveWebDavLocation 规范化 base（尾斜杠/子目录/去 query 与内嵌凭据）+ bastion-sync/', () => {
  const a = resolveWebDavLocation('http://127.0.0.1:18081')
  assert.equal(a.baseUrl, 'http://127.0.0.1:18081/')
  assert.equal(a.rootUrl, 'http://127.0.0.1:18081/bastion-sync/')
  assert.deepEqual(a.rootSegments, ['bastion-sync'])

  const b = resolveWebDavLocation('  https://dav.example.com/dav  ')
  assert.equal(b.baseUrl, 'https://dav.example.com/dav/')
  assert.equal(b.rootUrl, 'https://dav.example.com/dav/bastion-sync/')
  assert.deepEqual(b.rootSegments, ['dav', 'bastion-sync'])

  const c = resolveWebDavLocation('https://user:pass@dav.example.com:8443/团队/同步/?x=1#frag')
  assert.equal(c.baseUrl, 'https://dav.example.com:8443/%E5%9B%A2%E9%98%9F/%E5%90%8C%E6%AD%A5/')
  assert.equal(c.rootUrl, `${c.baseUrl}bastion-sync/`)
  assert.deepEqual(c.rootSegments, ['团队', '同步', 'bastion-sync'])

  assert.throws(() => resolveWebDavLocation(''), /不能为空/)
  assert.throws(() => resolveWebDavLocation('ftp://x/'), /http:\/\/ 或 https:\/\//)
  assert.throws(() => resolveWebDavLocation('not a url'), /不合法/)
  assert.throws(() => createWebDavRemote(davCfg('ftp://x')), /http:\/\/ 或 https:\/\//)
})

test('WebDAV：list 同步根不存在 → 空 map（不创建目录）', async () => {
  const dav = await startFakeDav()
  try {
    const remote = createWebDavRemote(davCfg(dav.url))
    assert.deepEqual(await remote.list(), {})
    assert.equal(dav.dirs.has('/dav/bastion-sync'), false, 'list 不应创建同步根')
    const propfind = dav.requests.filter((r) => r.method === 'PROPFIND')
    assert.equal(propfind.length, 1)
    assert.equal(propfind[0].path, '/dav/bastion-sync')
    assert.equal(propfind[0].depth, '1')
  } finally {
    await dav.close()
  }
})

test('WebDAV：testWebDavConnection 错误密码 → ok:false（含 401 / 账号密码提示），不创建目录', async () => {
  const dav = await startFakeDav()
  try {
    const wrong = await testWebDavConnection(davCfg(dav.url, { password: 'wrong-pass' }))
    assert.equal(wrong.ok, false)
    assert.match(wrong.message, /HTTP 401/)
    assert.match(wrong.message, /用户名和密码/)
    assert.match(wrong.message, /\/dav\/bastion-sync\//)
    assert.equal(dav.dirs.has('/dav/bastion-sync'), false)

    const wrongUser = await testWebDavConnection(davCfg(dav.url, { username: 'nobody' }))
    assert.equal(wrongUser.ok, false)
    assert.match(wrongUser.message, /HTTP 401/)
  } finally {
    await dav.close()
  }
})

test('WebDAV：testWebDavConnection 成功 → MKCOL 创建同步根 + 写/删探针；ok:true 含目录；根已存在时也能过', async () => {
  const dav = await startFakeDav()
  try {
    const first = await testWebDavConnection(davCfg(dav.url))
    assert.equal(first.ok, true, first.message)
    assert.match(first.message, /连接成功/)
    assert.match(first.message, /\/dav\/bastion-sync\//)
    assert.equal(dav.dirs.has('/dav/bastion-sync'), true)
    // 探针已清理：同步根下没有残留文件
    assert.deepEqual([...dav.files.keys()], [])
    const methods = dav.requests.map((r) => r.method)
    assert.ok(methods.includes('PROPFIND'))
    assert.ok(methods.includes('MKCOL'))
    assert.ok(methods.includes('PUT'))
    assert.ok(methods.includes('DELETE'))

    // 第二次：根已存在（PROPFIND 200/207，不需要 MKCOL）→ 仍成功
    const second = await testWebDavConnection(davCfg(dav.url))
    assert.equal(second.ok, true, second.message)
    assert.deepEqual([...dav.files.keys()], [])
  } finally {
    await dav.close()
  }
})

test('WebDAV：put（中文/空格/& 文件名、settings.json）自动 MKCOL 父目录；请求路径逐段编码；list 原样读回', async () => {
  const dav = await startFakeDav()
  try {
    const remote = createWebDavRemote(davCfg(dav.url))
    const task1 = Buffer.from('{\n  // 注释保留\n  "name": "中文 任务"\n}\n', 'utf8')
    const task2 = Buffer.from('{"name":"A&B"}', 'utf8')
    const profiles = Buffer.from('{"profiles":[{"name":"档案A"}]}', 'utf8')
    const settings = Buffer.from('{"bastion.debugLevel":"vv"}', 'utf8')

    await remote.put('profiles.jsonc', profiles)
    await remote.put('settings.json', settings)
    await remote.put('deploy-tasks/中文 任务.jsonc', task1)
    await remote.put('deploy-tasks/A&B 任务.json', task2)

    // 服务端解码后的落盘路径正确
    assert.equal(dav.files.get('/dav/bastion-sync/profiles.jsonc')!.equals(profiles), true)
    assert.equal(dav.files.get('/dav/bastion-sync/settings.json')!.equals(settings), true)
    assert.equal(dav.files.get('/dav/bastion-sync/deploy-tasks/中文 任务.jsonc')!.equals(task1), true)
    assert.equal(dav.files.get('/dav/bastion-sync/deploy-tasks/A&B 任务.json')!.equals(task2), true)
    assert.equal(dav.dirs.has('/dav/bastion-sync/deploy-tasks'), true)
    // 原始请求行里是逐段 percent-encode（中文/空格/&）
    const rawUrls = dav.requests.map((r) => r.rawUrl)
    assert.ok(
      rawUrls.includes('/dav/bastion-sync/deploy-tasks/%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1.jsonc'),
      `应逐段编码中文与空格：${rawUrls.filter((u) => u.includes('deploy-tasks')).join(' , ')}`
    )
    assert.ok(rawUrls.some((u) => u.includes('A%26B%20%E4%BB%BB%E5%8A%A1.json')))
    // 目录是 MKCOL 出来的（不是靠 PUT 自动建）
    assert.ok(dav.requests.some((r) => r.method === 'MKCOL' && r.path === '/dav/bastion-sync/deploy-tasks'))

    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), [
      'deploy-tasks/A&B 任务.json',
      'deploy-tasks/中文 任务.jsonc',
      'profiles.jsonc',
      'settings.json'
    ])
    assert.equal(listed['deploy-tasks/中文 任务.jsonc'].equals(task1), true)
    assert.equal(listed['deploy-tasks/A&B 任务.json'].equals(task2), true)
    assert.equal(listed['profiles.jsonc'].equals(profiles), true)
    assert.equal(listed['settings.json'].equals(settings), true)

    // 除白名单/deploy-tasks 外的远端杂项一律忽略
    dav.files.set('/dav/bastion-sync/credentials.json', Buffer.from('SECRET'))
    dav.files.set('/dav/bastion-sync/transferHistory.jsonc', Buffer.from('[]'))
    dav.files.set('/dav/bastion-sync/deploy-tasks/notes.txt', Buffer.from('x'))
    dav.dirs.add('/dav/bastion-sync/deploy-tasks/sub')
    dav.files.set('/dav/bastion-sync/deploy-tasks/sub/deep.jsonc', Buffer.from('{}'))
    const listed2 = await remote.list()
    assert.deepEqual(Object.keys(listed2), [
      'deploy-tasks/A&B 任务.json',
      'deploy-tasks/中文 任务.jsonc',
      'profiles.jsonc',
      'settings.json'
    ])
  } finally {
    await dav.close()
  }
})

test('WebDAV：putBackup 写 <root>/backup/<stamp>/<rel>（含嵌套 deploy-tasks）；list 忽略 backup/；stamp 非法被拒', async () => {
  const dav = await startFakeDav()
  try {
    const remote = createWebDavRemote(davCfg(dav.url))
    await remote.put('profiles.jsonc', Buffer.from('NEW'))
    await remote.put('deploy-tasks/中文 任务.jsonc', Buffer.from('NEW-TASK'))
    await remote.putBackup('profiles.jsonc', Buffer.from('OLD'), '20261228-120000')
    await remote.putBackup('deploy-tasks/中文 任务.jsonc', Buffer.from('OLD-TASK'), '20261228-120000')

    assert.equal(dav.files.get('/dav/bastion-sync/backup/20261228-120000/profiles.jsonc')!.toString(), 'OLD')
    assert.equal(
      dav.files.get('/dav/bastion-sync/backup/20261228-120000/deploy-tasks/中文 任务.jsonc')!.toString(),
      'OLD-TASK'
    )
    assert.equal(dav.dirs.has('/dav/bastion-sync/backup/20261228-120000/deploy-tasks'), true)

    // backup 目录被 list 忽略（备份里有同名 profiles 也不返回）
    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
    assert.equal(listed['profiles.jsonc'].toString(), 'NEW')

    await assert.rejects(() => remote.putBackup('profiles.jsonc', Buffer.from('x'), '../evil'), /时间戳不合法/)
    await assert.rejects(() => remote.putBackup('profiles.jsonc', Buffer.from('x'), 'a/b'), /时间戳不合法/)
    await assert.rejects(() => remote.put('../escape.jsonc', Buffer.from('x')), /路径不合法/)
    await assert.rejects(() => remote.del('../escape.jsonc'), /路径不合法/)
  } finally {
    await dav.close()
  }
})

test('WebDAV：del 删除文件、不存在不报错（404 容忍）；del 后 list 不再返回', async () => {
  const dav = await startFakeDav()
  try {
    const remote = createWebDavRemote(davCfg(dav.url))
    await remote.put('profiles.jsonc', Buffer.from('P'))
    await remote.put('habits.jsonc', Buffer.from('H'))
    await remote.del('profiles.jsonc')
    assert.equal(dav.files.has('/dav/bastion-sync/profiles.jsonc'), false)
    assert.deepEqual(Object.keys(await remote.list()), ['habits.jsonc'])
    // 不存在不报错
    await remote.del('profiles.jsonc')
    await remote.del('deploy-tasks/不存在.jsonc')
    assert.deepEqual(Object.keys(await remote.list()), ['habits.jsonc'])
  } finally {
    await dav.close()
  }
})

test('WebDAV：相对 href 的 PROPFIND 也能 list（兼容相对路径 href）', async () => {
  const dav = await startFakeDav({ relativeHrefs: true })
  try {
    const remote = createWebDavRemote(davCfg(dav.url))
    await remote.put('profiles.jsonc', Buffer.from('P'))
    await remote.put('deploy-tasks/中文 任务.jsonc', Buffer.from('T'))
    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
    assert.equal(listed['profiles.jsonc'].toString(), 'P')
    assert.equal(listed['deploy-tasks/中文 任务.jsonc'].toString(), 'T')
  } finally {
    await dav.close()
  }
})

test('WebDAV：base URL 带子目录且无尾斜杠 / 带 query → 规范化到 <base>/bastion-sync/ 并在子目录下读写', async () => {
  const dav = await startFakeDav({ basePath: '/dav/team' })
  try {
    // dav.url = http://127.0.0.1:<port>/dav/team（无尾斜杠）；再带 query 验证被规范化丢弃
    const remote = createWebDavRemote(davCfg(`${dav.url}?ignored=1`))
    await remote.put('profiles.jsonc', Buffer.from('P'))
    assert.equal(dav.files.get('/dav/team/bastion-sync/profiles.jsonc')!.toString(), 'P')
    assert.deepEqual(Object.keys(await remote.list()), ['profiles.jsonc'])
    // 同步根是 /dav/team/bastion-sync（不是 /dav/bastion-sync）
    assert.equal(dav.dirs.has('/dav/team/bastion-sync'), true)
    assert.equal(dav.dirs.has('/dav/bastion-sync'), false)
  } finally {
    await dav.close()
  }
})

test('WebDAV：PROPFIND 403 → 权限提示；401/500 → 可读错误含状态码与路径；PUT 非 2xx 含方法/路径', async () => {
  // 403
  const forb = await startFakeDav({ statusOverride: { PROPFIND: 403 } })
  try {
    const remote = createWebDavRemote(davCfg(forb.url))
    await assert.rejects(() => remote.list(), (e: Error) => {
      assert.match(e.message, /HTTP 403/)
      assert.match(e.message, /权限/)
      assert.match(e.message, /\/dav\/bastion-sync\//)
      return true
    })
  } finally {
    await forb.close()
  }
  // 500 带响应体细节
  const err = await startFakeDav({ statusOverride: { PROPFIND: 500, PUT: 507 } })
  try {
    const remote = createWebDavRemote(davCfg(err.url))
    await assert.rejects(() => remote.list(), (e: Error) => {
      assert.match(e.message, /HTTP 500/)
      assert.match(e.message, /PROPFIND/)
      assert.match(e.message, /forced PROPFIND 500/)
      return true
    })
    await assert.rejects(() => remote.put('profiles.jsonc', Buffer.from('P')), (e: Error) => {
      assert.match(e.message, /HTTP 507/)
      assert.match(e.message, /PUT/)
      assert.match(e.message, /\/dav\/bastion-sync\/profiles\.jsonc/)
      return true
    })
  } finally {
    await err.close()
  }
  // 401
  const unauth = await startFakeDav({ statusOverride: { PROPFIND: 401 } })
  try {
    const remote = createWebDavRemote(davCfg(unauth.url))
    await assert.rejects(() => remote.list(), /WebDAV 认证失败（HTTP 401/)
  } finally {
    await unauth.close()
  }
})

test('WebDAV：PUT 409/404 时清缓存重建目录并重试一次；仍失败报可读 409（含父目录提示）', async () => {
  // 1) MKCOL 全被容忍（409），PUT 第一次 409、重试成功 → 兼容「PUT 自动建目录 / 对 MKCOL 返回 409」的服务
  let putCount = 0
  const lenient = await startRawServer((req, res) => {
    if (req.method === 'MKCOL') {
      res.statusCode = 409
      res.end('Conflict')
      return
    }
    if (req.method === 'PUT') {
      putCount += 1
      res.statusCode = putCount === 1 ? 409 : 201
      res.end('')
      return
    }
    res.statusCode = 404
    res.end('')
  })
  try {
    const remote = createWebDavRemote(davCfg(lenient.url))
    await remote.put('profiles.jsonc', Buffer.from('P'))
    assert.equal(putCount, 2, '第一次 PUT 409 → 重建目录后应重试一次')
    const methodOrder = lenient.requests.map((r) => r.method)
    assert.ok(methodOrder.includes('MKCOL'))
    assert.equal(methodOrder.filter((m) => m === 'PUT').length, 2)
  } finally {
    await lenient.close()
  }

  // 2) 持续 409 → 重试一次后抛可读错误（含 409 / 父目录提示 / 路径）
  const strict = await startRawServer((req, res) => {
    if (req.method === 'MKCOL') {
      res.statusCode = 201
      res.end('')
      return
    }
    res.statusCode = 409
    res.end('Conflict')
  })
  try {
    const remote = createWebDavRemote(davCfg(strict.url))
    await assert.rejects(() => remote.put('deploy-tasks/中文 任务.jsonc', Buffer.from('T')), (e: Error) => {
      assert.match(e.message, /HTTP 409/)
      assert.match(e.message, /父目录不存在或与现有资源冲突/)
      assert.match(e.message, /\/bastion-sync\/deploy-tasks\//)
      return true
    })
    assert.equal(strict.requests.filter((r) => r.method === 'PUT').length, 2)
  } finally {
    await strict.close()
  }
})

test('WebDAV：非 WebDAV 服务（PROPFIND 返回 200 但没有 multistatus）→ 可读错误', async () => {
  const raw = await startRawServer((req, res) => {
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/html')
    res.end('<html><body>hello, not webdav</body></html>')
  })
  try {
    const remote = createWebDavRemote(davCfg(raw.url))
    await assert.rejects(() => remote.list(), /非 WebDAV 响应/)
    const t = await testWebDavConnection(davCfg(raw.url))
    assert.equal(t.ok, false)
    assert.match(t.message, /非 WebDAV 响应/)
  } finally {
    await raw.close()
  }
})

test('WebDAV：连接被拒 / 超时 → testWebDavConnection 返回 ok:false 可读原因；超时默认 20s 可由环境变量调小（仅测试用）', async () => {
  // 先拿一个空闲端口再关掉 → 连接被拒
  const tmp = await startRawServer((_req, res) => res.end(''))
  const closedPort = tmp.port
  await tmp.close()
  const refused = await testWebDavConnection(davCfg(`http://127.0.0.1:${closedPort}/`))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /无法连接|连接被拒绝/)

  // 永不响应的服务端 + 调小超时
  const hang = await startRawServer(() => {
    // 故意不响应
  })
  const prev = process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS
  process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS = '120'
  try {
    const started = Date.now()
    const t = await testWebDavConnection(davCfg(hang.url))
    const elapsed = Date.now() - started
    assert.equal(t.ok, false)
    assert.match(t.message, /超时/)
    assert.match(t.message, /0\.12 秒/)
    assert.ok(elapsed >= 100 && elapsed < 5000, `超时应较快返回，实际 ${elapsed}ms`)
  } finally {
    if (prev === undefined) delete process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS
    else process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS = prev
    await hang.close()
  }
})

// ───────────────────────────── S3：纯函数 / SigV4 向量 ─────────────────────────────

test('S3：awsUriEncode / encodeS3Path / buildCanonicalQuery 的 RFC3986 与排序规则', () => {
  assert.equal(awsUriEncode('AZaz09-_.~'), 'AZaz09-_.~')
  assert.equal(awsUriEncode("a b!'()*"), 'a%20b%21%27%28%29%2A')
  assert.equal(awsUriEncode('中文 任务'), '%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1')
  assert.equal(encodeS3Path('/bastion-test/bastion-sync/deploy-tasks/中文 任务.jsonc'), '/bastion-test/bastion-sync/deploy-tasks/%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1.jsonc')
  assert.equal(encodeS3Path('/a/b c/d+e=f'), '/a/b%20c/d%2Be%3Df')
  // 保留 / 与空段；不重复编码（输入是原始路径）
  assert.equal(encodeS3Path('/'), '/')
  // query：按编码后的 key 排序；value 也 RFC3986 编码；空值 = `k=`
  assert.equal(
    buildCanonicalQuery({ prefix: 'bastion-sync/', 'list-type': '2', 'continuation-token': 'cursor/2+x==', 'max-keys': '1', empty: '' }),
    'continuation-token=cursor%2F2%2Bx%3D%3D&empty=&list-type=2&max-keys=1&prefix=bastion-sync%2F'
  )
  assert.equal(buildCanonicalQuery({}), '')
  assert.equal(buildCanonicalQuery({ b: undefined, a: '1' }), 'a=1')
})

test('S3：SigV4 已知向量（AWS 文档 GET Object 示例）→ 签名/Authorization 完全一致', () => {
  const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const res = signAwsV4({
    method: 'GET',
    canonicalUri: '/test.txt',
    canonicalQuery: '',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': emptyHash,
      'x-amz-date': '20130524T000000Z'
    },
    payloadHash: emptyHash,
    region: 'us-east-1',
    service: 's3',
    amzDate: '20130524T000000Z',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
  })
  assert.equal(res.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date')
  assert.equal(res.scope, '20130524/us-east-1/s3/aws4_request')
  assert.equal(
    res.signature,
    'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
  )
  assert.equal(
    res.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
  )
  // canonical request 结构：方法/URI/空 query/头（每行带 \n）/空行/签名头/payload hash
  const lines = res.canonicalRequest.split('\n')
  assert.equal(lines[0], 'GET')
  assert.equal(lines[1], '/test.txt')
  assert.equal(lines[2], '')
  assert.equal(lines[3], 'host:examplebucket.s3.amazonaws.com')
  assert.equal(lines[4], 'range:bytes=0-9')
  assert.equal(lines[5], `x-amz-content-sha256:${emptyHash}`)
  assert.equal(lines[6], 'x-amz-date:20130524T000000Z')
  assert.equal(lines[7], '')
  assert.equal(lines[8], 'host;range;x-amz-content-sha256;x-amz-date')
  assert.equal(lines[9], emptyHash)
  assert.match(res.stringToSign, /^AWS4-HMAC-SHA256\n20130524T000000Z\n20130524\/us-east-1\/s3\/aws4_request\n[0-9a-f]{64}$/)
})

test('S3：SigV4 PUT 示例（key 含 $ → %24；非空 payload + x-amz-storage-class；canonicalRequest 锁定）', () => {
  // 说明：外部独立校验以上面的 GET Object 向量为准（与 AWS 文档示例签名逐字符一致）。
  // 这个 PUT 用例锁定「非空 payload + 额外签名头 + key 编码」的 canonicalRequest 文本与确定性签名；
  // 它对应 AWS 文档 PUT Object 示例的 canonical request（/test%24file.text + REDUCED_REDUNDANCY）。
  const payload = Buffer.from('Welcome to Amazon S3.', 'utf8')
  const payloadHash = sha256Hex(payload)
  assert.equal(payloadHash, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072')
  const res = signAwsV4({
    method: 'PUT',
    canonicalUri: '/test%24file.text',
    canonicalQuery: '',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': '20130524T000000Z',
      'x-amz-storage-class': 'REDUCED_REDUNDANCY'
    },
    payloadHash,
    region: 'us-east-1',
    service: 's3',
    amzDate: '20130524T000000Z',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
  })
  assert.equal(res.signedHeaders, 'host;x-amz-content-sha256;x-amz-date;x-amz-storage-class')
  assert.equal(
    res.canonicalRequest,
    [
      'PUT',
      '/test%24file.text',
      '',
      'host:examplebucket.s3.amazonaws.com',
      `x-amz-content-sha256:${payloadHash}`,
      'x-amz-date:20130524T000000Z',
      'x-amz-storage-class:REDUCED_REDUNDANCY',
      '',
      'host;x-amz-content-sha256;x-amz-date;x-amz-storage-class',
      payloadHash
    ].join('\n')
  )
  // 确定性签名（payload hash / canonical 文本 / 密钥链任一改动都会变）
  assert.equal(res.signature, '1ee3a9a719bf9cd67d34043a52b3d1f8b674e378dc99c0748019b43f49b5b9bb')
  assert.equal(
    res.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=1ee3a9a719bf9cd67d34043a52b3d1f8b674e378dc99c0748019b43f49b5b9bb'
  )
})

test('S3：resolveS3Target —— path-style 默认；amazonaws.com / aliyuncs.com → virtual-hosted；显式 pathStyle 优先；prefix/endpoint 规范化', () => {
  const local = resolveS3Target({
    endpoint: 'http://127.0.0.1:18082/',
    region: 'us-east-1',
    bucket: 'bastion-test',
    prefix: 'bastion-sync',
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST'
  })
  assert.equal(local.pathStyle, true)
  assert.equal(local.host, '127.0.0.1:18082')
  assert.equal(local.origin, 'http://127.0.0.1:18082')
  assert.equal(local.basePath, '')
  assert.equal(local.prefix, 'bastion-sync')
  assert.equal(local.scheme, 'http')

  const aws = resolveS3Target({
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'a',
    secretAccessKey: 'b'
  })
  assert.equal(aws.pathStyle, false)
  assert.equal(aws.host, 'my-bucket.s3.us-east-1.amazonaws.com')
  assert.equal(aws.origin, 'https://my-bucket.s3.us-east-1.amazonaws.com')
  assert.equal(aws.prefix, 'bastion-sync', 'prefix 缺省 = bastion-sync')

  const oss = resolveS3Target({
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com/',
    region: 'cn-hangzhou',
    bucket: 'my-bucket',
    prefix: '/team/sync/',
    accessKeyId: 'a',
    secretAccessKey: 'b'
  })
  assert.equal(oss.pathStyle, false)
  assert.equal(oss.host, 'my-bucket.oss-cn-hangzhou.aliyuncs.com')
  assert.equal(oss.prefix, 'team/sync')

  // 显式 pathStyle 覆盖自动判定
  const awsPath = resolveS3Target({
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'a',
    secretAccessKey: 'b',
    pathStyle: true
  })
  assert.equal(awsPath.pathStyle, true)
  assert.equal(awsPath.host, 's3.us-east-1.amazonaws.com')

  const customVirtual = resolveS3Target({
    endpoint: 'https://minio.example.com:9000',
    region: 'us-east-1',
    bucket: 'bkt',
    accessKeyId: 'a',
    secretAccessKey: 'b',
    pathStyle: false
  })
  assert.equal(customVirtual.pathStyle, false)
  assert.equal(customVirtual.host, 'bkt.minio.example.com:9000')

  // 配置校验
  assert.throws(() => resolveS3Target({ endpoint: '', region: 'r', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }), /Endpoint 不能为空/)
  assert.throws(() => resolveS3Target({ endpoint: 'ftp://x', region: 'r', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }), /http:\/\/ 或 https:\/\//)
  assert.throws(() => resolveS3Target({ endpoint: 'http://x', region: 'r', bucket: '', accessKeyId: 'a', secretAccessKey: 's' }), /Bucket 不能为空/)
  assert.throws(() => resolveS3Target({ endpoint: 'http://x', region: 'r', bucket: 'b', accessKeyId: '', secretAccessKey: 's' }), /Access Key ID 不能为空/)
  assert.throws(() => resolveS3Target({ endpoint: 'http://x', region: 'r', bucket: 'b', accessKeyId: 'a', secretAccessKey: '' }), /Secret Access Key 不能为空/)
  assert.throws(() => createS3Remote({ endpoint: 'http://x', region: 'r', bucket: '../evil', accessKeyId: 'a', secretAccessKey: 's' }), /Bucket 名称不合法/)
})

test('S3：parseListObjectsV2Xml 解析 Key/Size/IsTruncated/NextContinuationToken（含 XML 实体、命名空间前缀）', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>bastion-test</Name>
  <Prefix>bastion-sync/</Prefix>
  <KeyCount>3</KeyCount>
  <MaxKeys>2</MaxKeys>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>cursor/2+x==</NextContinuationToken>
  <Contents><Key>bastion-sync/deploy-tasks/A&amp;B 任务.jsonc</Key><Size>12</Size></Contents>
  <Contents><Key>bastion-sync/profiles.jsonc</Key><Size>34</Size></Contents>
</ListBucketResult>`
  const page = parseListObjectsV2Xml(xml)
  assert.deepEqual(page.contents, [
    { key: 'bastion-sync/deploy-tasks/A&B 任务.jsonc', size: 12 },
    { key: 'bastion-sync/profiles.jsonc', size: 34 }
  ])
  assert.equal(page.isTruncated, true)
  assert.equal(page.nextToken, 'cursor/2+x==')

  const prefixed = `<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">
    <s3:IsTruncated>false</s3:IsTruncated>
    <s3:Contents><s3:Key>k/中文.jsonc</s3:Key><s3:Size>5</s3:Size></s3:Contents>
  </s3:ListBucketResult>`
  assert.deepEqual(parseListObjectsV2Xml(prefixed), { contents: [{ key: 'k/中文.jsonc', size: 5 }], isTruncated: false, nextToken: undefined })
  assert.deepEqual(parseListObjectsV2Xml('<ListBucketResult></ListBucketResult>'), { contents: [], isTruncated: false, nextToken: undefined })
})

// ───────────────────────────── 假 S3 服务器 ─────────────────────────────

const S3_BUCKET = 'bastion-test'
const S3_AK = 'AKIA_TEST'
const S3_SK = 'SECRET_TEST'
const S3_REGION = 'us-east-1'

interface FakeS3Options {
  bucket?: string
  accessKeyId?: string
  secretAccessKey?: string
  region?: string
  /** 未带 max-keys 时每页条数（默认 2，强制分页） */
  pageSize?: number
  /** 这些 key 在 GET 时返回 404 NoSuchKey（模拟列出后被删） */
  vanishKeys?: string[]
}

interface FakeS3 {
  url: string
  port: number
  objects: Map<string, Buffer>
  requests: CapturedRequest[]
  close: () => Promise<void>
}

function s3ErrorXml(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xmlEsc(code)}</Code><Message>${xmlEsc(message)}</Message></Error>`
}

async function startFakeS3(opts: FakeS3Options = {}): Promise<FakeS3> {
  const bucket = opts.bucket ?? S3_BUCKET
  const accessKeyId = opts.accessKeyId ?? S3_AK
  const secretAccessKey = opts.secretAccessKey ?? S3_SK
  const region = opts.region ?? S3_REGION
  const defaultPageSize = opts.pageSize ?? 2
  const vanish = new Set(opts.vanishKeys ?? [])
  const objects = new Map<string, Buffer>()

  const raw = await startRawServer((req, res) => {
    const qIdx = req.url.indexOf('?')
    const rawPath = qIdx < 0 ? req.url : req.url.slice(0, qIdx)
    const rawQuery = qIdx < 0 ? '' : req.url.slice(qIdx + 1)
    const query = new URLSearchParams(rawQuery)
    const send = (status: number, body: string | Buffer, contentType = 'application/xml'): void => {
      res.statusCode = status
      res.setHeader('Content-Type', contentType)
      res.end(body)
    }
    const fail = (status: number, code: string, message: string): void => send(status, s3ErrorXml(code, message))

    // ── 校验 SigV4（用服务端实际收到的 rawPath / rawQuery / 头 / body 重算）──
    const auth = String(req.headers.authorization ?? '')
    const m = /^AWS4-HMAC-SHA256 Credential=([^/\s]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(auth)
    if (!m) {
      fail(403, 'AuthorizationHeaderMalformed', 'The authorization header is malformed.')
      return
    }
    const [, ak, date, reqRegion, signedHeaders, signature] = m
    if (ak !== accessKeyId) {
      fail(403, 'InvalidAccessKeyId', 'The AWS Access Key Id you provided does not exist in our records.')
      return
    }
    if (reqRegion !== region) {
      fail(400, 'AuthorizationHeaderMalformed', `the region '${reqRegion}' is wrong; expecting '${region}'`)
      return
    }
    const amzDate = String(req.headers['x-amz-date'] ?? '')
    if (!/^\d{8}T\d{6}Z$/.test(amzDate) || !amzDate.startsWith(date)) {
      fail(403, 'AccessDenied', 'invalid x-amz-date')
      return
    }
    const payloadHash = sha256Hex(req.body)
    if (String(req.headers['x-amz-content-sha256'] ?? '') !== payloadHash) {
      fail(400, 'XAmzContentSHA256Mismatch', 'The provided x-amz-content-sha256 does not match the payload.')
      return
    }
    if (signedHeaders !== 'host;x-amz-content-sha256;x-amz-date') {
      fail(403, 'AccessDenied', `unexpected signed headers: ${signedHeaders}`)
      return
    }
    const headersToSign: Record<string, string> = {}
    for (const h of signedHeaders.split(';')) headersToSign[h] = String(req.headers[h] ?? '')
    const expected = signAwsV4({
      method: req.method,
      canonicalUri: rawPath,
      canonicalQuery: rawQuery,
      headers: headersToSign,
      payloadHash,
      region,
      service: 's3',
      amzDate,
      accessKeyId,
      secretAccessKey
    })
    if (expected.signature !== signature) {
      fail(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.')
      return
    }

    // ── 路由 ──
    const segs = rawPath.split('/').slice(1).map((s) => safeDecode(s))
    const reqBucket = segs[0] ?? ''
    const key = segs.slice(1).join('/')
    if (reqBucket !== bucket) {
      fail(404, 'NoSuchBucket', 'The specified bucket does not exist')
      return
    }

    if (req.method === 'GET' && key === '') {
      if (query.get('list-type') !== '2') {
        fail(400, 'InvalidArgument', 'only ListObjectsV2 (list-type=2) is supported')
        return
      }
      const prefix = query.get('prefix') ?? ''
      const token = query.get('continuation-token')
      const maxKeysRaw = query.get('max-keys')
      const pageSize = maxKeysRaw !== null ? Math.max(0, Math.floor(Number(maxKeysRaw))) : defaultPageSize
      let start = 0
      if (token !== null) {
        const tm = /^cursor\/(\d+)\+x==$/.exec(token)
        if (!tm) {
          fail(400, 'InvalidArgument', `invalid continuation token: ${token}`)
          return
        }
        start = Number(tm[1])
      }
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
      const page = all.slice(start, start + pageSize)
      const end = start + page.length
      const truncated = end < all.length
      const nextToken = truncated ? `cursor/${end}+x==` : ''
      const body =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Name>${xmlEsc(bucket)}</Name><Prefix>${xmlEsc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
        `<MaxKeys>${pageSize}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
        (truncated ? `<NextContinuationToken>${xmlEsc(nextToken)}</NextContinuationToken>` : '') +
        page.map((k) => `<Contents><Key>${xmlEsc(k)}</Key><Size>${objects.get(k)!.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('') +
        `</ListBucketResult>`
      send(200, body)
      return
    }

    if (req.method === 'GET' && key) {
      if (vanish.has(key)) {
        fail(404, 'NoSuchKey', 'The specified key does not exist.')
        return
      }
      const obj = objects.get(key)
      if (!obj) {
        fail(404, 'NoSuchKey', 'The specified key does not exist.')
        return
      }
      send(200, obj, 'application/octet-stream')
      return
    }

    if (req.method === 'PUT' && key) {
      objects.set(key, Buffer.from(req.body))
      res.statusCode = 200
      res.setHeader('ETag', '"fake-etag"')
      res.end('')
      return
    }

    if (req.method === 'DELETE' && key) {
      objects.delete(key)
      res.statusCode = 204
      res.end('')
      return
    }

    fail(400, 'InvalidRequest', `unsupported request: ${req.method} ${rawPath}`)
  })

  return { url: raw.url, port: raw.port, objects, requests: raw.requests, close: raw.close }
}

function s3Cfg(url: string, over: Partial<S3Config> = {}): S3Config {
  return {
    endpoint: url,
    region: S3_REGION,
    bucket: S3_BUCKET,
    prefix: 'bastion-sync',
    accessKeyId: S3_AK,
    secretAccessKey: S3_SK,
    pathStyle: true,
    ...over
  }
}

// ───────────────────────────── S3 测试（对假服务器） ─────────────────────────────

test('S3：testS3Connection 成功 = ListObjectsV2 max-keys=1 + prefix（签名校验在服务端通过）；返回可读成功文案', async () => {
  const s3 = await startFakeS3()
  try {
    const r = await testS3Connection(s3Cfg(s3.url))
    assert.equal(r.ok, true, r.message)
    assert.match(r.message, /连接成功/)
    assert.match(r.message, /bastion-test/)
    assert.match(r.message, /bastion-sync\//)
    assert.equal(s3.requests.length, 1)
    const req = s3.requests[0]
    assert.equal(req.method, 'GET')
    const [rawPath, rawQuery] = req.url.split('?')
    assert.equal(rawPath, '/bastion-test')
    // 排序后的 canonical query：list-type=2 → max-keys=1 → prefix=...
    assert.equal(rawQuery, 'list-type=2&max-keys=1&prefix=bastion-sync%2F')
    assert.match(String(req.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    assert.match(String(req.headers['x-amz-date']), /^\d{8}T\d{6}Z$/)
    assert.equal(req.headers['x-amz-content-sha256'], sha256Hex(Buffer.alloc(0)))
    assert.equal(req.headers.host, `127.0.0.1:${s3.port}`)
  } finally {
    await s3.close()
  }
})

test('S3：testS3Connection 失败路径 —— 错 Secret → 403 SignatureDoesNotMatch；错 AK → InvalidAccessKeyId；错 Bucket → 404 NoSuchBucket；均 ok:false 可读', async () => {
  const s3 = await startFakeS3()
  try {
    const badSecret = await testS3Connection(s3Cfg(s3.url, { secretAccessKey: 'WRONG' }))
    assert.equal(badSecret.ok, false)
    assert.match(badSecret.message, /S3 认证或权限失败/)
    assert.match(badSecret.message, /HTTP 403/)
    assert.match(badSecret.message, /SignatureDoesNotMatch/)
    assert.match(badSecret.message, /Access Key ID \/ Secret Access Key/)

    const badAk = await testS3Connection(s3Cfg(s3.url, { accessKeyId: 'AKIA_WRONG' }))
    assert.equal(badAk.ok, false)
    assert.match(badAk.message, /InvalidAccessKeyId/)
    assert.match(badAk.message, /HTTP 403/)

    const badBucket = await testS3Connection(s3Cfg(s3.url, { bucket: 'nope-bucket' }))
    assert.equal(badBucket.ok, false)
    assert.match(badBucket.message, /S3 桶不存在或无权限/)
    assert.match(badBucket.message, /HTTP 404/)
    assert.match(badBucket.message, /NoSuchBucket/)
    assert.match(badBucket.message, /nope-bucket/)
  } finally {
    await s3.close()
  }
})

test('S3：put 的 canonical URI 逐段 RFC3986 编码（中文/空格/&）、真实 payload sha256、Host 含端口、Authorization 结构正确', async () => {
  const s3 = await startFakeS3()
  try {
    const remote = createS3Remote(s3Cfg(s3.url))
    const task = Buffer.from('{\n  // 注释\n  "name": "中文 任务"\n}\n', 'utf8')
    const profiles = Buffer.from('{"profiles":[]}', 'utf8')
    await remote.put('profiles.jsonc', profiles)
    await remote.put('deploy-tasks/中文 任务.jsonc', task)
    await remote.put('deploy-tasks/A&B 任务.json', Buffer.from('{}', 'utf8'))

    assert.equal(s3.objects.get('bastion-sync/profiles.jsonc')!.equals(profiles), true)
    assert.equal(s3.objects.get('bastion-sync/deploy-tasks/中文 任务.jsonc')!.equals(task), true)
    assert.equal(s3.objects.get('bastion-sync/deploy-tasks/A&B 任务.json')!.toString(), '{}')

    const putReqs = s3.requests.filter((r) => r.method === 'PUT')
    assert.equal(putReqs.length, 3)
    const taskReq = putReqs.find((r) => r.url.includes('deploy-tasks'))!
    const [rawPath, rawQuery] = taskReq.url.split('?')
    assert.equal(rawQuery, undefined)
    assert.equal(rawPath, '/bastion-test/bastion-sync/deploy-tasks/%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1.jsonc')
    assert.equal(taskReq.headers['x-amz-content-sha256'], sha256Hex(task))
    assert.equal(taskReq.headers['content-type'], 'application/octet-stream')
    assert.equal(taskReq.headers['content-length'], String(task.length))
    assert.equal(taskReq.headers.host, `127.0.0.1:${s3.port}`)
    assert.equal(taskReq.headers['x-amz-content-sha256'], sha256Hex(taskReq.body))
    assert.equal(taskReq.body.equals(task), true)
    const auth = String(taskReq.headers.authorization)
    assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    // & 编码成 %26（不是被当成 query 分隔符）
    const ampReq = putReqs.find((r) => r.url.includes('A%26B'))!
    assert.ok(ampReq, `应有一个 PUT 的路径把 & 编码成 %26：${putReqs.map((r) => r.url).join(' | ')}`)
    assert.ok(ampReq.url.startsWith('/bastion-test/bastion-sync/deploy-tasks/A%26B%20'))
  } finally {
    await s3.close()
  }
})

test('S3：list = ListObjectsV2 分页（continuation-token 编码 + 排序）+ 只取白名单（忽略 backup/、非同步 key、子目录）+ 逐个 GET 原样内容', async () => {
  const s3 = await startFakeS3({ pageSize: 2 })
  try {
    const remote = createS3Remote(s3Cfg(s3.url))
    // 直接往假服务端塞对象（绕过 put 白名单校验，验证 list 自己的过滤）
    const seed: Record<string, string> = {
      'bastion-sync/profiles.jsonc': 'P',
      'bastion-sync/settings.json': 'S',
      'bastion-sync/deploy-tasks/中文 任务.jsonc': 'T1',
      'bastion-sync/deploy-tasks/plain.json': 'T2',
      'bastion-sync/credentials.json': 'SECRET-NOT-SYNC',
      'bastion-sync/transferHistory.jsonc': '[]',
      'bastion-sync/backup/20260101-000000/profiles.jsonc': 'OLD-BACKUP',
      'bastion-sync/notes.txt': 'junk',
      'bastion-sync/deploy-tasks/sub/deep.jsonc': 'nested',
      'bastion-sync/deploy-tasks/notes.txt': 'txt',
      'other/profiles.jsonc': 'other-prefix',
      'bastion-sync-other/profiles.jsonc': 'prefix-lookalike'
    }
    for (const [k, v] of Object.entries(seed)) s3.objects.set(k, Buffer.from(v, 'utf8'))

    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), [
      'deploy-tasks/plain.json',
      'deploy-tasks/中文 任务.jsonc',
      'profiles.jsonc',
      'settings.json'
    ])
    assert.equal(listed['profiles.jsonc'].toString(), 'P')
    assert.equal(listed['settings.json'].toString(), 'S')
    assert.equal(listed['deploy-tasks/中文 任务.jsonc'].toString(), 'T1')
    assert.equal(listed['deploy-tasks/plain.json'].toString(), 'T2')
    // 非同步内容一个都没混进来
    for (const k of Object.keys(listed)) {
      assert.equal(k.includes('credentials'), false)
      assert.equal(k.includes('backup'), false)
      assert.equal(k.includes('transferHistory'), false)
    }

    // 分页：prefix 下共 10 个 key（含 junk/backup），pageSize=2 → 5 页 List；continuation-token 逐段编码
    const listReqs = s3.requests.filter((r) => r.method === 'GET' && r.url.split('?')[0] === '/bastion-test')
    assert.equal(listReqs.length, 5, `分页次数应覆盖全部 prefix 下 key：${listReqs.map((r) => r.url).join(' | ')}`)
    assert.equal(listReqs[0].url, '/bastion-test?list-type=2&prefix=bastion-sync%2F')
    // 第二页带 continuation-token（`/`→%2F、`+`→%2B、`=`→%3D），且键排序：continuation-token < list-type < prefix
    assert.equal(
      listReqs[1].url,
      '/bastion-test?continuation-token=cursor%2F2%2Bx%3D%3D&list-type=2&prefix=bastion-sync%2F'
    )
    assert.equal(
      listReqs[2].url,
      '/bastion-test?continuation-token=cursor%2F4%2Bx%3D%3D&list-type=2&prefix=bastion-sync%2F'
    )
    // 只对白名单 key 发 GET（4 次），不会去 GET credentials/backup/junk
    const getReqs = s3.requests.filter((r) => r.method === 'GET' && r.url.split('?')[0] !== '/bastion-test')
    assert.equal(getReqs.length, 4)
    assert.deepEqual(
      getReqs.map((r) => r.url).sort(),
      [
        '/bastion-test/bastion-sync/deploy-tasks/plain.json',
        '/bastion-test/bastion-sync/deploy-tasks/%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1.jsonc',
        '/bastion-test/bastion-sync/profiles.jsonc',
        '/bastion-test/bastion-sync/settings.json'
      ].sort()
    )
    // 每次请求都被服务端验签通过（否则会抛错）；再抽查 GET 的 payload hash 为空串 sha256
    for (const r of getReqs) assert.equal(r.headers['x-amz-content-sha256'], sha256Hex(Buffer.alloc(0)))
  } finally {
    await s3.close()
  }
})

test('S3：list 空前缀 → {}；列出后 GET 404（对象被并发删除）→ 跳过不报错', async () => {
  const empty = await startFakeS3()
  try {
    const remote = createS3Remote(s3Cfg(empty.url))
    assert.deepEqual(await remote.list(), {})
    assert.equal(empty.requests.length, 1)
  } finally {
    await empty.close()
  }

  const s3 = await startFakeS3({ pageSize: 10, vanishKeys: ['bastion-sync/habits.jsonc'] })
  try {
    const remote = createS3Remote(s3Cfg(s3.url))
    s3.objects.set('bastion-sync/profiles.jsonc', Buffer.from('P'))
    s3.objects.set('bastion-sync/habits.jsonc', Buffer.from('H-vanished'))
    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), ['profiles.jsonc'])
    assert.equal(listed['profiles.jsonc'].toString(), 'P')
  } finally {
    await s3.close()
  }
})

test('S3：putBackup 写 <prefix>/backup/<stamp>/<rel>；list 忽略；del 删除 + 不存在不报错；非法 stamp/路径被拒', async () => {
  const s3 = await startFakeS3()
  try {
    const remote = createS3Remote(s3Cfg(s3.url))
    await remote.put('profiles.jsonc', Buffer.from('NEW'))
    await remote.put('deploy-tasks/中文 任务.jsonc', Buffer.from('NEW-TASK'))
    await remote.putBackup('profiles.jsonc', Buffer.from('OLD'), '20261228-120000')
    await remote.putBackup('deploy-tasks/中文 任务.jsonc', Buffer.from('OLD-TASK'), '20261228-120000')

    assert.equal(s3.objects.get('bastion-sync/backup/20261228-120000/profiles.jsonc')!.toString(), 'OLD')
    assert.equal(s3.objects.get('bastion-sync/backup/20261228-120000/deploy-tasks/中文 任务.jsonc')!.toString(), 'OLD-TASK')
    // backup key 的请求路径也是逐段编码
    const backupPut = s3.requests.filter((r) => r.method === 'PUT').find((r) => r.url.includes('/backup/'))!
    assert.ok(backupPut.url.startsWith('/bastion-test/bastion-sync/backup/20261228-120000/'))

    // list 不返回 backup 里的旧值
    const listed = await remote.list()
    assert.deepEqual(Object.keys(listed), ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
    assert.equal(listed['profiles.jsonc'].toString(), 'NEW')

    await remote.del('profiles.jsonc')
    assert.equal(s3.objects.has('bastion-sync/profiles.jsonc'), false)
    assert.deepEqual(Object.keys(await remote.list()), ['deploy-tasks/中文 任务.jsonc'])
    // 不存在不报错（再删一次）
    await remote.del('profiles.jsonc')
    await remote.del('deploy-tasks/不存在.jsonc')

    await assert.rejects(() => remote.putBackup('profiles.jsonc', Buffer.from('x'), '../evil'), /时间戳不合法/)
    await assert.rejects(() => remote.putBackup('profiles.jsonc', Buffer.from('x'), 'a/b'), /时间戳不合法/)
    await assert.rejects(() => remote.put('../escape.jsonc', Buffer.from('x')), /路径不合法/)
    await assert.rejects(() => remote.del('../escape.jsonc'), /路径不合法/)
  } finally {
    await s3.close()
  }
})

test('S3：PUT/GET 遇到 403（错 Secret）→ 可读错误含 403/SignatureDoesNotMatch/对象 key；错 bucket list → NoSuchBucket', async () => {
  const s3 = await startFakeS3()
  try {
    const remote = createS3Remote(s3Cfg(s3.url, { secretAccessKey: 'WRONG' }))
    await assert.rejects(() => remote.put('deploy-tasks/中文 任务.jsonc', Buffer.from('T')), (e: Error) => {
      assert.match(e.message, /S3 认证或权限失败/)
      assert.match(e.message, /HTTP 403/)
      assert.match(e.message, /SignatureDoesNotMatch/)
      assert.match(e.message, /PUT/)
      assert.match(e.message, /bastion-sync\/deploy-tasks\/中文 任务\.jsonc/)
      return true
    })
    assert.equal(s3.objects.size, 0, '签名失败不应写入任何对象')

    const wrongBucket = createS3Remote(s3Cfg(s3.url, { bucket: 'missing-bucket' }))
    await assert.rejects(() => wrongBucket.list(), (e: Error) => {
      assert.match(e.message, /S3 桶不存在或无权限/)
      assert.match(e.message, /HTTP 404/)
      assert.match(e.message, /NoSuchBucket/)
      assert.match(e.message, /missing-bucket/)
      return true
    })
  } finally {
    await s3.close()
  }
})

test('S3：服务端 500 + <Code>/<Message> → 可读错误含状态码/Code/Message；连接被拒/超时 → testS3Connection ok:false', async () => {
  const raw = await startRawServer((_req, res) => {
    res.statusCode = 500
    res.setHeader('Content-Type', 'application/xml')
    res.end('<Error><Code>InternalError</Code><Message>something exploded</Message></Error>')
  })
  try {
    const remote = createS3Remote(s3Cfg(raw.url))
    await assert.rejects(() => remote.list(), (e: Error) => {
      assert.match(e.message, /S3 请求失败/)
      assert.match(e.message, /HTTP 500/)
      assert.match(e.message, /InternalError/)
      assert.match(e.message, /something exploded/)
      return true
    })
    const t = await testS3Connection(s3Cfg(raw.url))
    assert.equal(t.ok, false)
    assert.match(t.message, /InternalError/)
  } finally {
    await raw.close()
  }

  // 连接被拒
  const tmp = await startRawServer((_req, res) => res.end(''))
  const closedPort = tmp.port
  await tmp.close()
  const refused = await testS3Connection(s3Cfg(`http://127.0.0.1:${closedPort}`))
  assert.equal(refused.ok, false)
  assert.match(refused.message, /无法连接|连接被拒绝/)

  // 超时（环境变量调小，仅测试）
  const hang = await startRawServer(() => {
    // 不响应
  })
  const prev = process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS
  process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS = '120'
  try {
    const started = Date.now()
    const t = await testS3Connection(s3Cfg(hang.url))
    const elapsed = Date.now() - started
    assert.equal(t.ok, false)
    assert.match(t.message, /超时/)
    assert.ok(elapsed < 5000, `超时应较快返回，实际 ${elapsed}ms`)
  } finally {
    if (prev === undefined) delete process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS
    else process.env.BASTIONSHELL_SYNC_HTTP_TIMEOUT_MS = prev
    await hang.close()
  }
})

test('S3：非法配置 createS3Remote 同步抛可读错误；testS3Connection 转 ok:false', async () => {
  assert.throws(() => createS3Remote(s3Cfg('ftp://bad')), /Endpoint 必须以 http:\/\/ 或 https:\/\//)
  assert.throws(() => createS3Remote(s3Cfg('http://127.0.0.1:1', { bucket: '' })), /Bucket 不能为空/)
  const t = await testS3Connection(s3Cfg('', { bucket: '' }))
  assert.equal(t.ok, false)
  assert.match(t.message, /Endpoint 不能为空/)
  // 确保没有遗留的服务器/句柄（本测试纯配置校验，不发请求）
  await waitTick(1)
})
