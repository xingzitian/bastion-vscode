// Docker 常驻 MCP 模式测试：
//   - /healthz（GET/HEAD 免鉴权、POST 405、healthInfo、不暴露 token）；
//   - 原生 HTTPS（tls cert/key）+ publicUrl 域名输出；
//   - parseCliMcpClients 与多客户端权限档（observer / operator / full）；
//   - CliHost.exec 高危命令拦截（内置规则 + dangerRules.jsonc 自定义规则 + 0 会话安全）；
//   - 真实 CLI 子进程 `serve --daemon --no-term`（0 档案启动、/healthz、鉴权、SIGTERM 优雅退出）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as https from 'node:https'
import * as path from 'node:path'
import { CliHost } from '../cli/host'
import { parseHostKeyPolicy, parseKnownHostsFile } from '../cli/main'
import { parseCliMcpClients, startCliMcp } from '../cli/mcp'
import type { EngineProfile } from '../engine/profiles'
import { EngineSession, type ShellChannel } from '../engine/session'
import { cleanupTempHome, useTempHome } from '../testkit/env'

const home = useTempHome()
const sharedDir = path.join(home, '.bastionshell')
process.env.BASTIONSHELL_SHARED_DIR = sharedDir

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  cleanupTempHome(home)
})

function makeFakeSession(written: string[]): EngineSession {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = { data: [], close: [] }
  const ch: ShellChannel = {
    write(d) {
      written.push(Buffer.isBuffer(d) ? d.toString('utf8') : d)
    },
    on(ev, cb) {
      listeners[ev].push(cb as (...args: unknown[]) => void)
    },
    setWindow() {
      /* noop */
    }
  }
  return new EngineSession('demo', ch)
}

function generateSelfSignedCert(dir: string): { certFile: string; keyFile: string } {
  const certFile = path.join(dir, 'fullchain.pem')
  const keyFile = path.join(dir, 'privkey.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-subj',
      '/CN=mcp.test.local',
      '-addext',
      'subjectAltName=DNS:mcp.test.local,IP:127.0.0.1'
    ],
    { stdio: 'pipe' }
  )
  return { certFile, keyFile }
}

function httpsRequest(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
        rejectUnauthorized: false
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

// ───────────────────────── parseCliMcpClients ─────────────────────────

test('parseCliMcpClients：支持 JSON 数组与逗号简写（含 token 带冒号），拒绝非法 scope', () => {
  assert.deepEqual(parseCliMcpClients(''), [])
  assert.deepEqual(parseCliMcpClients('ro:observer:tok-1,ops:operator:a:b:c'), [
    { label: 'ro', scope: 'observer', token: 'tok-1' },
    { label: 'ops', scope: 'operator', token: 'a:b:c' }
  ])
  assert.deepEqual(
    parseCliMcpClients(JSON.stringify([{ label: 'ci', scope: 'full', token: 'tok-json' }])),
    [{ label: 'ci', scope: 'full', token: 'tok-json' }]
  )
  assert.throws(() => parseCliMcpClients('bad:admin:tok'), /observer \/ operator \/ full/)
  assert.throws(() => parseCliMcpClients('[{"label":"x","scope":"bad","token":"t"}]'), /无效的客户端令牌项/)
})

test('parseKnownHostsFile / parseHostKeyPolicy：支持环境变量兜底，CLI 参数优先', () => {
  assert.equal(parseKnownHostsFile([], { BASTIONSHELL_KNOWN_HOSTS: '/home/bastion/.bastionshell/known_hosts' }), '/home/bastion/.bastionshell/known_hosts')
  assert.equal(parseKnownHostsFile(['--known-hosts', '/tmp/kh'], { BASTIONSHELL_KNOWN_HOSTS: '/other' }), '/tmp/kh')
  assert.equal(parseHostKeyPolicy([], { BASTIONSHELL_HOST_KEY: 'strict' }), 'strict')
  assert.equal(parseHostKeyPolicy(['--host-key', 'off'], { BASTIONSHELL_HOST_KEY: 'strict' }), 'off')
})

// ───────────────────────── CliHost 高危拦截 & 0 会话 ─────────────────────────

test('CliHost：bastion_exec 拦截内置高危命令与 dangerRules.jsonc 自定义规则；0 会话不崩溃', async () => {
  fs.mkdirSync(sharedDir, { recursive: true })
  fs.writeFileSync(
    path.join(sharedDir, 'dangerRules.jsonc'),
    JSON.stringify({ extra: [{ id: 'no-drop', pattern: 'DROP\\s+DATABASE', why: '禁止删库' }] }),
    'utf8'
  )

  const written: string[] = []
  const session = makeFakeSession(written)
  const prof: EngineProfile = {
    name: 'prod',
    host: '10.0.0.1',
    port: 22,
    username: 'ops',
    authMethod: 'key',
    mode: 'direct'
  }
  const host = new CliHost({
    sessions: [{ id: 's-1', profile: prof, session }],
    version: '0.4.26-cli'
  })
  const api = host.api()

  // 内置高危：rm -rf /
  const r1 = await api.exec({ command: 'rm -rf /', session: 's-1' })
  assert.equal(r1.isError, true)
  assert.match(r1.text, /已拦截高危命令/)
  assert.match(r1.text, /删除根目录/)
  assert.equal(written.length, 0, '被拦截的命令绝不能发给远端会话')

  // 自定义高危：DROP DATABASE
  const r2 = await api.exec({ command: 'mysql -e "DROP DATABASE prod"', session: 's-1' })
  assert.equal(r2.isError, true)
  assert.match(r2.text, /禁止删库/)
  assert.equal(written.length, 0)

  // interactive 模式也必须过拦截
  const r3 = await api.exec({ command: 'reboot', mode: 'interactive', session: 's-1' })
  assert.equal(r3.isError, true)
  assert.equal(written.length, 0)

  // 0 会话 daemon 场景：habits 不崩、activeSessionCount 为 0
  const emptyHost = new CliHost({ sessions: [], version: '0.4.26-cli' })
  assert.equal(emptyHost.activeSessionCount(), 0)
  const h = await emptyHost.api().habits({ action: 'read' })
  assert.match(h, /请传 profile/)
})

// ───────────────────────── 原生 HTTPS + /healthz + publicUrl + 多令牌权限 ─────────────────────────

test('startCliMcp：原生 HTTPS（TLS 证书）、/healthz、publicUrl 域名与多令牌权限档', async () => {
  const certsDir = path.join(home, 'tls-certs')
  fs.mkdirSync(certsDir, { recursive: true })
  const { certFile, keyFile } = generateSelfSignedCert(certsDir)

  const host = new CliHost({ sessions: [], version: '0.4.26-cli' })
  const clients = parseCliMcpClients('ro:observer:ro-secret,ops:operator:ops-secret')
  const mcp = await startCliMcp({
    host,
    version: '0.4.26-cli',
    profileName: '(daemon)',
    sessionId: '(none)',
    bindHost: '127.0.0.1',
    port: 0,
    token: 'main-fixed-token',
    clients,
    tls: { certFile, keyFile },
    publicUrl: 'https://mcp.test.local',
    healthInfo: () => ({ mode: 'daemon', activeSessions: host.activeSessionCount() }),
    endpointFile: path.join(home, 'mcp-tls.json')
  })

  try {
    assert.equal(mcp.url, 'https://mcp.test.local/mcp', 'publicUrl 自动规范为 /mcp')
    assert.equal(mcp.token, 'main-fixed-token', '显式 token 固定生效')

    // 1) /healthz 免鉴权，返回 tls:true 与 mode:daemon，且绝不泄露 token
    const hz = await httpsRequest({ port: mcp.port, method: 'GET', path: '/healthz' })
    assert.equal(hz.status, 200)
    const hzJson = JSON.parse(hz.text) as Record<string, unknown>
    assert.equal(hzJson.ok, true)
    assert.equal(hzJson.tls, true)
    assert.equal(hzJson.mode, 'daemon')
    assert.equal(hz.text.includes('main-fixed-token'), false)

    const headHz = await httpsRequest({ port: mcp.port, method: 'HEAD', path: '/healthz' })
    assert.equal(headHz.status, 200)

    const badHz = await httpsRequest({ port: mcp.port, method: 'POST', path: '/healthz' })
    assert.equal(badHz.status, 405)

    // 2) 未鉴权 POST /mcp → 401
    const unauth = await httpsRequest({
      port: mcp.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    assert.equal(unauth.status, 401)

    // 3) observer 只读令牌：能调 bastion_listSessions，不能调 bastion_exec
    const roList = await httpsRequest({
      port: mcp.port,
      method: 'POST',
      path: '/mcp',
      headers: { authorization: 'Bearer ro-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bastion_listSessions', arguments: {} }
      })
    })
    assert.equal(roList.status, 200)
    const roListJson = JSON.parse(roList.text) as { result: { isError?: boolean } }
    assert.notEqual(roListJson.result.isError, true)

    const roExec = await httpsRequest({
      port: mcp.port,
      method: 'POST',
      path: '/mcp',
      headers: { authorization: 'Bearer ro-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'bastion_exec', arguments: { command: 'whoami' } }
      })
    })
    assert.equal(roExec.status, 200)
    const roExecJson = JSON.parse(roExec.text) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(roExecJson.result.isError, true, 'observer 令牌禁止 exec')
    assert.match(roExecJson.result.content[0].text, /只读|权限/)

    // 4) operator 令牌：禁止 bastion_connect
    const opsConn = await httpsRequest({
      port: mcp.port,
      method: 'POST',
      path: '/mcp',
      headers: { authorization: 'Bearer ops-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'bastion_connect', arguments: { profile: 'prod' } }
      })
    })
    assert.equal(opsConn.status, 200)
    const opsConnJson = JSON.parse(opsConn.text) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(opsConnJson.result.isError, true, 'operator 令牌禁止 connect')
  } finally {
    await mcp.close()
  }
})

// ───────────────────────── 真实子进程 `serve --daemon --no-term` ─────────────────────────

test('CLI 子进程 serve --daemon --no-term：0 档案常驻启动、/healthz 与 /mcp 鉴权、SIGTERM 优雅退出', async () => {
  const cliJs = path.resolve(__dirname, '../cli/main.js')
  const epFile = path.join(home, 'daemon-mcp.json')
  const child = spawn(
    process.execPath,
    [
      cliJs,
      'serve',
      '--daemon',
      '--no-term',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--token',
      'daemon-tok-123',
      '--public-url',
      'https://mcp.demo.example',
      '--mcp-file',
      epFile
    ],
    {
      env: { ...process.env, BASTIONSHELL_SHARED_DIR: sharedDir },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  let stderr = ''
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8')
  })

  try {
    // 等待端点文件写出（最多 5s）
    const deadline = Date.now() + 5000
    while (!fs.existsSync(epFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(fs.existsSync(epFile), `daemon 应写出端点文件；stderr=${stderr}`)
    const ep = JSON.parse(fs.readFileSync(epFile, 'utf8')) as { url: string; port: number; token: string }
    assert.equal(ep.url, 'https://mcp.demo.example/mcp')
    assert.equal(ep.token, 'daemon-tok-123')
    assert.ok(ep.port > 0)

    const hz = await fetch(`http://127.0.0.1:${ep.port}/healthz`)
    assert.equal(hz.status, 200)
    const hzBody = (await hz.json()) as { ok: boolean; mode: string; activeSessions: number }
    assert.equal(hzBody.ok, true)
    assert.equal(hzBody.mode, 'daemon')
    assert.equal(hzBody.activeSessions, 0)

    const mcpRes = await fetch(`http://127.0.0.1:${ep.port}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer daemon-tok-123', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    assert.equal(mcpRes.status, 200)
    const mcpJson = (await mcpRes.json()) as { result: { tools: Array<{ name: string }> } }
    assert.ok(mcpJson.result.tools.length >= 15)

    // SIGTERM 优雅退出
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code))
      child.kill('SIGTERM')
    })
    assert.equal(exitCode, 0)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
})
