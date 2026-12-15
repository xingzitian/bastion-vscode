// 本地代理隧道（SOCKS5 / HTTP CONNECT）：用假代理服务器做真网络测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as net from 'node:net'
import { openProxyTunnel, parseProxyUrl, ProxyError, redactProxyUrl } from '../core/proxyTunnel'

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

/** 回显服务器：收到什么回什么 */
async function echoServer(): Promise<{ port: number; stop: () => Promise<void> }> {
  const s = net.createServer((sock) => sock.on('data', (d) => sock.write(d)))
  const port = await listen(s)
  return { port, stop: () => close(s) }
}

interface FakeSocksOpts {
  user?: string
  pass?: string
  /** 目标地址的改写（默认 127.0.0.1:target） */
  targetHost?: string
  targetPort?: number
  /** 故意在应答后多带几个字节，测 unshift 不丢数据 */
  extraAfterReply?: string
}

/** 一个极简 SOCKS5 服务器（只支持 CONNECT） */
async function fakeSocks5(o: FakeSocksOpts): Promise<{ port: number; stop: () => Promise<void>; gotAuth?: string }> {
  const info: { gotAuth?: string } = {}
  const s = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    let state: 'hello' | 'auth' | 'req' | 'pipe' = 'hello'
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (state === 'hello') {
          if (buf.length < 2) return
          const n = buf[1]
          if (buf.length < 2 + n) return
          const methods = [...buf.subarray(2, 2 + n)]
          buf = buf.subarray(2 + n)
          if (o.user) {
            if (!methods.includes(2)) {
              sock.end(Buffer.from([5, 0xff]))
              return
            }
            sock.write(Buffer.from([5, 2]))
            state = 'auth'
          } else {
            if (!methods.includes(0)) {
              sock.end(Buffer.from([5, 0xff]))
              return
            }
            sock.write(Buffer.from([5, 0]))
            state = 'req'
          }
        } else if (state === 'auth') {
          if (buf.length < 2) return
          const ulen = buf[1]
          if (buf.length < 2 + ulen + 1) return
          const user = buf.subarray(2, 2 + ulen).toString()
          const plen = buf[2 + ulen]
          if (buf.length < 2 + ulen + 1 + plen) return
          const pass = buf.subarray(2 + ulen + 1, 2 + ulen + 1 + plen).toString()
          buf = buf.subarray(2 + ulen + 1 + plen)
          info.gotAuth = `${user}:${pass}`
          sock.write(Buffer.from([1, user === o.user && pass === o.pass ? 0 : 1]))
          if (user !== o.user || pass !== o.pass) {
            sock.end()
            return
          }
          state = 'req'
        } else if (state === 'req') {
          if (buf.length < 4) return
          const atyp = buf[3]
          let addrLen = 0
          if (atyp === 1) addrLen = 4
          else if (atyp === 4) addrLen = 16
          else if (atyp === 3) addrLen = 1 + buf[4]
          else {
            sock.end()
            return
          }
          if (buf.length < 4 + addrLen + 2) return
          buf = buf.subarray(4 + addrLen + 2)
          // 回成功 + BND 0.0.0.0:0
          sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          if (o.extraAfterReply) sock.write(Buffer.from(o.extraAfterReply, 'utf8'))
          sock.off('data', onData)
          state = 'pipe'
          const up = net.connect(o.targetPort!, o.targetHost ?? '127.0.0.1')
          sock.pipe(up)
          up.pipe(sock)
          if (buf.length) up.write(buf)
          return
        }
      }
    }
    sock.on('data', onData)
  })
  const port = await listen(s)
  return { port, stop: () => close(s), gotAuth: info.gotAuth }
}

/** 一个极简 HTTP CONNECT 代理 */
async function fakeHttpProxy(o: {
  user?: string
  pass?: string
  targetHost?: string
  targetPort?: number
  extraAfterReply?: string
}): Promise<{ port: number; stop: () => Promise<void> }> {
  const s = net.createServer((sock) => {
    let buf = ''
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1')
      const i = buf.indexOf('\r\n\r\n')
      if (i < 0) return
      const head = buf.slice(0, i)
      buf = ''
      sock.off('data', onData)
      const needAuth = o.user ? `Basic ${Buffer.from(`${o.user}:${o.pass ?? ''}`).toString('base64')}` : ''
      if (needAuth && !head.includes(`Proxy-Authorization: ${needAuth}`)) {
        sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
      if (!/^CONNECT /.test(head)) {
        sock.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      sock.write(`HTTP/1.1 200 Connection established\r\n\r\n${o.extraAfterReply ?? ''}`)
      const up = net.connect(o.targetPort!, o.targetHost ?? '127.0.0.1')
      sock.pipe(up)
      up.pipe(sock)
    }
    sock.on('data', onData)
  })
  const port = await listen(s)
  return { port, stop: () => close(s) }
}

test('parseProxyUrl：socks5 / socks5h / http 认，https 与垃圾拒绝；display 不带密码', () => {
  const s = parseProxyUrl('socks5h://u:p%40ss@127.0.0.1:7890')!
  assert.equal(s.type, 'socks5')
  assert.equal(s.host, '127.0.0.1')
  assert.equal(s.port, 7890)
  assert.equal(s.username, 'u')
  assert.equal(s.password, 'p@ss')
  assert.equal(s.display, 'socks5://127.0.0.1:7890', '日志里不能有密码')
  assert.equal(redactProxyUrl('socks5://u:secret@1.2.3.4:1080'), 'socks5://1.2.3.4:1080')

  assert.equal(parseProxyUrl('http://127.0.0.1:7891')!.type, 'http')
  assert.equal(parseProxyUrl('socks://127.0.0.1:7890')!.type, 'socks5')
  assert.equal(parseProxyUrl('https://127.0.0.1:7890'), null)
  assert.equal(parseProxyUrl('socks4://127.0.0.1:7890'), null)
  assert.equal(parseProxyUrl(''), null)
  assert.equal(parseProxyUrl('不是 URL'), null)
})

test('SOCKS5（无认证）：隧道通了，数据双向走', async () => {
  const echo = await echoServer()
  const proxy = await fakeSocks5({ targetPort: echo.port })
  try {
    const cfg = parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`)!
    const sock = await openProxyTunnel(cfg, 'example.invalid', 22)
    const got = await new Promise<string>((resolve, reject) => {
      sock.once('data', (d) => resolve(d.toString()))
      sock.once('error', reject)
      sock.write('ping-socks')
    })
    assert.equal(got, 'ping-socks', '经 SOCKS5 的往返必须原样')
    sock.destroy()
  } finally {
    await proxy.stop()
    await echo.stop()
  }
})

test('SOCKS5（用户名/密码）：认证正确才放行；密码错给明确错误', async () => {
  const echo = await echoServer()
  const proxy = await fakeSocks5({ targetPort: echo.port, user: 'alice', pass: 's3cret' })
  try {
    const ok = parseProxyUrl(`socks5://alice:s3cret@127.0.0.1:${proxy.port}`)!
    const sock = await openProxyTunnel(ok, 'example.invalid', 22)
    sock.destroy()

    const bad = parseProxyUrl(`socks5://alice:wrong@127.0.0.1:${proxy.port}`)!
    await assert.rejects(
      () => openProxyTunnel(bad, 'example.invalid', 22),
      (e: unknown) => e instanceof ProxyError && /用户名或密码不对/.test((e as Error).message),
      '错误要说清是代理认证失败，而不是 SSH 认证失败'
    )
  } finally {
    await proxy.stop()
    await echo.stop()
  }
})

test('HTTP CONNECT（无认证）：隧道通了；多读的字节不能丢（unshift）', async () => {
  const echo = await echoServer()
  const proxy = await fakeHttpProxy({ targetPort: echo.port, extraAfterReply: 'EARLY' })
  try {
    const cfg = parseProxyUrl(`http://127.0.0.1:${proxy.port}`)!
    const sock = await openProxyTunnel(cfg, 'example.invalid', 22)
    const got = await new Promise<string>((resolve, reject) => {
      sock.once('data', (d) => resolve(d.toString()))
      sock.once('error', reject)
    })
    assert.equal(got, 'EARLY', 'CONNECT 应答包里紧跟的字节必须还回 socket，不能丢')
    sock.destroy()
  } finally {
    await proxy.stop()
    await echo.stop()
  }
})

test('HTTP CONNECT（Basic 认证）：密码错时是 407 的明确错误', async () => {
  const echo = await echoServer()
  const proxy = await fakeHttpProxy({ targetPort: echo.port, user: 'bob', pass: 'pw' })
  try {
    const ok = parseProxyUrl(`http://bob:pw@127.0.0.1:${proxy.port}`)!
    const sock = await openProxyTunnel(ok, 'example.invalid', 22)
    sock.destroy()

    const bad = parseProxyUrl(`http://bob:nope@127.0.0.1:${proxy.port}`)!
    await assert.rejects(
      () => openProxyTunnel(bad, 'example.invalid', 22),
      (e: unknown) => e instanceof ProxyError && /407|认证/.test((e as Error).message)
    )
  } finally {
    await proxy.stop()
    await echo.stop()
  }
})

test('代理连不上：给出「连不上代理」而不是含糊的 SSH 错误', async () => {
  // 先占一个端口再关掉，保证它没人监听
  const s = net.createServer()
  const p = await listen(s)
  await close(s)
  const cfg = parseProxyUrl(`socks5://127.0.0.1:${p}`)!
  await assert.rejects(
    () => openProxyTunnel(cfg, 'example.invalid', 22),
    (e: unknown) => e instanceof ProxyError && /连不上代理/.test((e as Error).message)
  )
})
