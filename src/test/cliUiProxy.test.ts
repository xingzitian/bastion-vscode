// CLI `ui` 的两个「代理」不再撞名（0.4.23）：
//   --shell-base <url>  = Go 壳反向代理地址（secret/upload/... 转给它）
//   --proxy <url>       = 本地 SSH 代理（界面开的会话也走它）
//
// 背景（2026-12-24 实测）：0.4.13 给所有命令加 `--proxy` 本地代理后，桌面薄壳仍用
// `ui --proxy http://127.0.0.1:18091` 传 Go 壳地址 → core 把这个地址当成了本地代理，
// 桌面 UI 开的所有会话都去 Go 壳端口做 CONNECT → 全部连不上（HTTP 502）。
// 这里用真 CLI 子进程 + 假 Go 壳/假代理端口把三条语义钉住（不连任何真实机器）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import WebSocket from 'ws'

const cli = path.join(__dirname, '..', 'cli', 'main.js')
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

interface Hits {
  requests: Array<{ method: string; url: string }>
  connects: string[]
}

/** 假 Go 壳：接收 core 反向代理过来的普通 HTTP 请求 */
function fakeShell(): Promise<{ url: string; port: number; hits: Hits; close: () => Promise<void> }> {
  const hits: Hits = { requests: [], connects: [] }
  const srv = http.createServer((req, res) => {
    hits.requests.push({ method: req.method ?? '', url: req.url ?? '' })
    if ((req.url ?? '').startsWith('/api/secret')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, secret: 'from-shell' }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('shell')
  })
  srv.on('connect', (req, socket) => {
    hits.connects.push(req.url ?? '')
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        hits,
        close: () => new Promise<void>((r) => srv.close(() => r()))
      })
    })
  })
}

/** 假本地 HTTP 代理：收到 CONNECT 就记录并回 502（不连真实机器） */
function fakeProxy(): Promise<{ url: string; port: number; hits: Hits; close: () => Promise<void> }> {
  const hits: Hits = { requests: [], connects: [] }
  const srv = http.createServer((req, res) => {
    hits.requests.push({ method: req.method ?? '', url: req.url ?? '' })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('proxy')
  })
  srv.on('connect', (req, socket) => {
    hits.connects.push(req.url ?? '')
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        hits,
        close: () => new Promise<void>((r) => srv.close(() => r()))
      })
    })
  })
}

interface UiProc {
  home: string
  corePort: number
  log: () => string
  stop: () => Promise<void>
}

async function startUi(extraArgs: string[]): Promise<UiProc> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cli-ui-proxy-'))
  const shared = path.join(home, 'shared')
  fs.mkdirSync(shared, { recursive: true })
  fs.writeFileSync(
    path.join(shared, 'profiles.jsonc'),
    JSON.stringify([{ name: 'probe', host: '127.0.0.1', port: 1, username: 'x', authMethod: 'password', mode: 'direct' }]),
    'utf8'
  )
  const corePort = await freePort()
  const mcpPort = await freePort()
  const proc: ChildProcess = spawn(
    process.execPath,
    [cli, 'ui', '--port', String(corePort), '--mcp-port', String(mcpPort), ...extraArgs],
    { env: { ...process.env, BASTIONSHELL_SHARED_DIR: shared }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  )
  let log = ''
  proc.stdout?.on('data', (d: Buffer) => (log += d.toString('utf8')))
  proc.stderr?.on('data', (d: Buffer) => (log += d.toString('utf8')))
  const t0 = Date.now()
  let up = false
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${corePort}/api/profiles`)
      if (r.ok) {
        up = true
        break
      }
    } catch {
      /* retry */
    }
    await sleep(150)
  }
  if (!up) {
    proc.kill()
    throw new Error(`ui 后端起不来：\n${log.slice(-800)}`)
  }
  return {
    home,
    corePort,
    log: () => log,
    stop: async () => {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      await sleep(300)
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

/** 发一条 WS control（桌面 shim 的报文形状），等 error / 超时，返回收到的消息文本 */
function wsControl(
  corePort: number,
  host: string,
  port: number,
  waitMs = 9000,
  extra: Record<string, unknown> = {}
): Promise<{ messages: string[] }> {
  return new Promise((resolve) => {
    const messages: string[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${corePort}/ws`)
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      resolve({ messages })
    }
    const timer = setTimeout(finish, waitMs)
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'control',
          connId: 'c1',
          host,
          port,
          user: 'x',
          password: 'x',
          key: '',
          passphrase: '',
          ...extra
        })
      )
    })
    ws.on('message', (raw: Buffer | string) => {
      const m = JSON.parse(String(raw)) as { type?: string; message?: string }
      messages.push(`${m.type ?? ''}${m.message ? ':' + m.message : ''}`)
      if (m.type === 'error') {
        clearTimeout(timer)
        finish()
      }
    })
    ws.on('error', (e: Error) => {
      messages.push(`ws-error:${e.message}`)
      clearTimeout(timer)
      finish()
    })
  })
}

test('ui：--shell-base 走 Go 壳（secret 等），--proxy 才是本地 SSH 代理（界面会话走它）', { timeout: 30000 }, async () => {
  const shell = await fakeShell()
  const proxy = await fakeProxy()
  const ui = await startUi(['--shell-base', shell.url, '--proxy', proxy.url])
  try {
    // ① 壳能力接口 → 去 shell-base
    const r = await fetch(`http://127.0.0.1:${ui.corePort}/api/secret?key=probe`)
    assert.equal(r.status, 200)
    const body = (await r.json()) as { secret?: string }
    assert.equal(body.secret, 'from-shell', 'GET /api/secret 应转发给 --shell-base')
    assert.ok(
      shell.hits.requests.some((x) => x.url.startsWith('/api/secret')),
      `shell-base 应收到 /api/secret；实际=${JSON.stringify(shell.hits)}`
    )
    assert.equal(proxy.hits.requests.length, 0, '壳能力请求不该走本地代理')

    // ② 界面开的会话 → 走 --proxy（本地 SSH 代理），绝不能被送去 shell-base
    const ws = await wsControl(ui.corePort, '127.0.0.1', 1)
    const text = ws.messages.join(' | ')
    assert.ok(proxy.hits.connects.includes('127.0.0.1:1'), `本地代理应收到 CONNECT 127.0.0.1:1；实际=${JSON.stringify(proxy.hits)}；ws=${text}`)
    assert.equal(shell.hits.connects.length, 0, `shell-base 不该收到 CONNECT（旧 bug：被当成本地代理）；实际=${JSON.stringify(shell.hits)}`)
    assert.match(text, /拒绝 CONNECT|502|代理/, `应报代理失败（不是直连被拒）：${text}`)
  } finally {
    await ui.stop()
    await shell.close()
    await proxy.close()
  }
})

test('ui：只传 --shell-base 不传 --proxy → 会话直连（不再被 Go 壳地址劫持）', { timeout: 30000 }, async () => {
  const shell = await fakeShell()
  const ui = await startUi(['--shell-base', shell.url])
  try {
    const ws = await wsControl(ui.corePort, '127.0.0.1', 1)
    const text = ws.messages.join(' | ')
    assert.equal(shell.hits.connects.length, 0, `shell-base 不该收到 CONNECT；实际=${JSON.stringify(shell.hits)}`)
    assert.doesNotMatch(text, /经代理|拒绝 CONNECT/, `没传 --proxy 时不该走代理：${text}`)
    assert.match(text, /ECONNREFUSED|连接失败|连接被拒绝|error/i, `应报直连失败：${text}`)
  } finally {
    await ui.stop()
    await shell.close()
  }
})

test('ui：旧写法 `--proxy <Go壳地址>` 不再被当壳地址（--proxy 只表示本地代理；桌面必须改用 --shell-base）', { timeout: 30000 }, async () => {
  const shell = await fakeShell()
  const ui = await startUi(['--proxy', shell.url])
  try {
    // 没有 --shell-base → 壳能力接口明确 501（不会偷偷把 --proxy 当壳地址）
    const r = await fetch(`http://127.0.0.1:${ui.corePort}/api/secret?key=probe`)
    assert.equal(r.status, 501)
    assert.ok(
      !shell.hits.requests.some((x) => x.url.startsWith('/api/secret')),
      '旧写法不应把 --proxy 当壳地址去转发'
    )
    // 会话则按新语义把 --proxy 当本地代理
    const ws = await wsControl(ui.corePort, '127.0.0.1', 1)
    assert.ok(shell.hits.connects.includes('127.0.0.1:1'), `--proxy 应作为本地代理收到 CONNECT；实际=${JSON.stringify(shell.hits)}；ws=${ws.messages.join(' | ')}`)
  } finally {
    await ui.stop()
    await shell.close()
  }
})

test('ui：档案代理（control 报文带 proxy）生效；proxy=direct 强制直连（0.4.23 桌面档案代理接通）', { timeout: 30000 }, async () => {
  const shell = await fakeShell()
  const proxy = await fakeProxy()
  // 不传 CLI --proxy：只靠 control 报文里的档案 proxy
  const ui = await startUi(['--shell-base', shell.url])
  try {
    // ① 档案 proxy → 走本地代理
    const ws1 = await wsControl(ui.corePort, '127.0.0.1', 1, 9000, { proxy: proxy.url, authMethod: 'password' })
    assert.ok(
      proxy.hits.connects.includes('127.0.0.1:1'),
      `档案 proxy 应生效（本地代理收到 CONNECT）；实际=${JSON.stringify(proxy.hits)}；ws=${ws1.messages.join(' | ')}`
    )
    assert.equal(shell.hits.connects.length, 0, 'shell-base 不该收到 CONNECT')
    assert.match(ws1.messages.join(' '), /拒绝 CONNECT|502|代理/, ws1.messages.join(' | '))

    // ② 档案 proxy=direct → 强制直连，不走代理（也不该被 shell-base 劫持）
    const before = proxy.hits.connects.length
    const ws2 = await wsControl(ui.corePort, '127.0.0.1', 1, 9000, { proxy: 'direct' })
    assert.equal(proxy.hits.connects.length, before, 'proxy=direct 不该走本地代理')
    assert.equal(shell.hits.connects.length, 0, 'shell-base 不该收到 CONNECT')
    assert.doesNotMatch(ws2.messages.join(' '), /经代理|拒绝 CONNECT/, `direct 应直接连目标：${ws2.messages.join(' | ')}`)
  } finally {
    await ui.stop()
    await shell.close()
    await proxy.close()
  }
})
