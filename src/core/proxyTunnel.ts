/**
 * 本地代理隧道（纯逻辑 + Node 网络，不 import vscode）。
 *
 * 解决什么问题：直连国外机器慢/不稳时，让 **SSH 的 TCP 连接先走本地代理**
 * （Clash / v2ray 的混合端口之类），再由代理去连目标。
 *
 * 实现关键是 ssh2 的 `ConnectConfig.sock`：给它一条**已经连通的流**，它就不再自己 net.connect。
 * 所以流程是：连代理 → 握手（SOCKS5 / HTTP CONNECT）→ 得到到 target:port 的隧道 → 交给 ssh2。
 *
 * 支持：
 *   - socks5:// / socks5h:// / socks://   （域名交给代理解析 —— 等价 socks5h）
 *   - http://                              （CONNECT 方法，支持 Basic 认证）
 * 不支持（明确报错，别假装支持）：socks4://、https://（到代理本身 TLS）、telnet 代理。
 */
import * as net from 'node:net'

export type ProxyType = 'socks5' | 'http'

export interface ProxyConfig {
  type: ProxyType
  host: string
  port: number
  username?: string
  password?: string
  /** 原始 URL（日志/错误里用，已去掉密码） */
  display: string
}

/** 解析 `socks5://127.0.0.1:7890` / `http://user:pass@host:8080`；不合法返回 null */
export function parseProxyUrl(raw: string | undefined): ProxyConfig | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return null
  }
  const proto = u.protocol.replace(/:$/, '').toLowerCase()
  let type: ProxyType
  if (proto === 'socks5' || proto === 'socks5h' || proto === 'socks') type = 'socks5'
  else if (proto === 'http') type = 'http'
  else if (proto === 'https') return null
  else return null
  const host = u.hostname
  const port = Number(u.port)
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null
  const username = u.username ? decodeURIComponent(u.username) : undefined
  const password = u.password ? decodeURIComponent(u.password) : undefined
  const display = `${type}://${host}:${port}` // 不把 user:pass 写进日志
  return { type, host, port, username, password, display }
}

/** 直连哨兵：档案里写 `proxy: "direct"`（也认 none / off / 直连）= 这个档案强制直连，无视全局设置 */
export function isDirectProxy(v: string | undefined): boolean {
  const x = (v ?? '').trim().toLowerCase()
  return x === 'direct' || x === 'none' || x === 'off' || x === '直连'
}

export type ProxyResolution =
  | { mode: 'direct'; reason: 'none' | 'direct' }
  | { mode: 'proxy'; config: ProxyConfig; source: 'cli' | 'profile' | 'global' }
  | { mode: 'invalid'; raw: string; source: 'cli' | 'profile' | 'global' }

/**
 * 决定这次连接到底走不走代理。
 *
 * 优先级：**CLI --proxy > 档案 proxy > 全局 bastion.proxy > 直连**。
 * 任意一层写 `direct` / `none` / `off` 就表示"强制直连"，**不再往下一层看**
 * —— 这样全局开了代理时，个别档案能明确说"我直连"。
 */
export function resolveEffectiveProxy(opts: {
  cliProxy?: string
  profileProxy?: string
  globalProxy?: string
}): ProxyResolution {
  const pick = (raw: string | undefined, source: 'cli' | 'profile' | 'global'): ProxyResolution | null => {
    const v = (raw ?? '').trim()
    if (!v) return null
    if (isDirectProxy(v)) return { mode: 'direct', reason: 'direct' }
    const cfg = parseProxyUrl(v)
    if (!cfg) return { mode: 'invalid', raw: v, source }
    return { mode: 'proxy', config: cfg, source }
  }
  return (
    pick(opts.cliProxy, 'cli') ??
    pick(opts.profileProxy, 'profile') ??
    pick(opts.globalProxy, 'global') ?? { mode: 'direct', reason: 'none' }
  )
}

/** 错误里带上"是代理这一层出的问题"，方便和 SSH 认证失败区分 */
export class ProxyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyError'
  }
}

/** 在已连接的 socket 上按字节读 —— 解决"一次 data 可能给多给少" */
class SocketReader {
  private buf: Buffer = Buffer.alloc(0)
  private waiters: Array<() => void> = []
  private err: Error | null = null
  private closed = false
  private onData = (chunk: Buffer): void => {
    this.buf = Buffer.concat([this.buf, chunk])
    this.wake()
  }
  private onErr = (e: Error): void => {
    this.err = e
    this.wake()
  }
  private onClose = (): void => {
    this.closed = true
    this.wake()
  }
  constructor(private readonly sock: net.Socket) {
    sock.on('data', this.onData)
    sock.on('error', this.onErr)
    sock.on('close', this.onClose)
  }
  private wake(): void {
    const w = this.waiters.splice(0)
    for (const f of w) f()
  }
  async readExactly(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.err) throw this.err
      if (this.closed) throw new ProxyError('代理在握手过程中关闭了连接')
      await new Promise<void>((res) => this.waiters.push(res))
    }
    const out = this.buf.subarray(0, n)
    this.buf = this.buf.subarray(n)
    return out
  }
  async readUntil(needle: string, cap = 16384): Promise<Buffer> {
    const idx = (): number => this.buf.indexOf(needle, 0, 'latin1')
    for (;;) {
      const i = idx()
      if (i >= 0) {
        const out = this.buf.subarray(0, i + needle.length)
        this.buf = this.buf.subarray(i + needle.length)
        return out
      }
      if (this.buf.length > cap) throw new ProxyError('代理的应答头太长（可能不是我们以为的代理协议）')
      if (this.err) throw this.err
      if (this.closed) throw new ProxyError('代理在握手过程中关闭了连接')
      await new Promise<void>((res) => this.waiters.push(res))
    }
  }
  /** 把多读的字节还回 socket（否则会丢掉目标的开头数据） */
  release(): Buffer {
    this.sock.off('data', this.onData)
    this.sock.off('error', this.onErr)
    this.sock.off('close', this.onClose)
    const rest = this.buf
    this.buf = Buffer.alloc(0)
    return rest
  }
}

function connectToProxy(proxy: ProxyConfig, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: proxy.host, port: proxy.port })
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      sock.destroy()
      reject(new ProxyError(`连代理超时（${proxy.display}，${timeoutMs}ms）`))
    }, timeoutMs)
    sock.once('connect', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      sock.setNoDelay(true)
      resolve(sock)
    })
    sock.once('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(new ProxyError(`连不上代理 ${proxy.display}：${e.message}`))
    })
  })
}

function socks5ReplyText(code: number): string {
  const map: Record<number, string> = {
    1: '代理服务器错误',
    2: '代理规则不允许这个连接',
    3: '网络不可达',
    4: '主机不可达',
    5: '连接被拒绝',
    6: 'TTL 过期',
    7: '不支持的命令',
    8: '不支持的地址类型'
  }
  return map[code] ?? `未知错误码 ${code}`
}

/** 拼 SOCKS5 的地址字段：域名交给代理解析（ATYP=3） */
function socksAddr(host: string): Buffer {
  // IPv4 字面量 → ATYP=1（有些代理对"域名形式的 IP"不买账）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const b = Buffer.from(host.split('.').map((x) => Number(x)))
    return Buffer.concat([Buffer.from([0x01]), b])
  }
  const name = Buffer.from(host, 'utf8')
  return Buffer.concat([Buffer.from([0x03, name.length]), name])
}

async function socks5Tunnel(proxy: ProxyConfig, targetHost: string, targetPort: number): Promise<net.Socket> {
  const sock = await connectToProxy(proxy, 15_000)
  const reader = new SocketReader(sock)
  const haveAuth = !!proxy.username

  // 1) 问候：给出我们支持的方法
  sock.write(Buffer.from(haveAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
  const hello = await reader.readExactly(2)
  if (hello[0] !== 0x05) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 不是 SOCKS5 代理（版本字节 ${hello[0]}）`)
  }
  if (hello[1] === 0xff) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 不接受任何认证方式（可能需要用户名/密码）`)
  }
  if (hello[1] === 0x02) {
    if (!proxy.username) {
      sock.destroy()
      throw new ProxyError(`${proxy.display} 要求用户名/密码，但代理 URL 里没给`)
    }
    const u = Buffer.from(proxy.username, 'utf8')
    const p = Buffer.from(proxy.password ?? '', 'utf8')
    sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]))
    const auth = await reader.readExactly(2)
    if (auth[1] !== 0x00) {
      sock.destroy()
      throw new ProxyError(`${proxy.display} 的用户名或密码不对（SOCKS5 认证失败）`)
    }
  } else if (hello[1] !== 0x00) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 选了我们不支持的认证方式（${hello[1]}）`)
  }

  // 2) CONNECT 目标
  const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), socksAddr(targetHost), portBytes]))
  const rep = await reader.readExactly(4)
  if (rep[1] !== 0x00) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 连 ${targetHost}:${targetPort} 失败：${socks5ReplyText(rep[1])}`)
  }
  // 跳过 BND.ADDR + BND.PORT
  if (rep[3] === 0x01) await reader.readExactly(4 + 2)
  else if (rep[3] === 0x04) await reader.readExactly(16 + 2)
  else if (rep[3] === 0x03) {
    const len = (await reader.readExactly(1))[0]
    await reader.readExactly(len + 2)
  } else {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 的应答地址类型不认识（${rep[3]}）`)
  }
  const rest = reader.release()
  if (rest.length) sock.unshift(rest)
  return sock
}

async function httpConnectTunnel(proxy: ProxyConfig, targetHost: string, targetPort: number): Promise<net.Socket> {
  const sock = await connectToProxy(proxy, 15_000)
  const reader = new SocketReader(sock)
  const auth = proxy.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString('base64')}\r\n`
    : ''
  sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`)
  let head: Buffer
  try {
    head = await reader.readUntil('\r\n\r\n')
  } catch (e) {
    sock.destroy()
    throw e instanceof ProxyError ? e : new ProxyError(`${proxy.display} 的 HTTP 应答异常：${(e as Error).message}`)
  }
  const text = head.toString('latin1')
  const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(text)
  if (!m) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 返回的不是 HTTP 应答（可能不是 HTTP 代理）`)
  }
  const code = Number(m[1])
  if (code === 407) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 需要代理认证（407）—— 检查用户名/密码`)
  }
  if (code !== 200) {
    sock.destroy()
    throw new ProxyError(`${proxy.display} 拒绝 CONNECT ${targetHost}:${targetPort}（HTTP ${code}）`)
  }
  const rest = reader.release()
  if (rest.length) sock.unshift(rest)
  return sock
}

/** 建一条经代理到 target 的 TCP 隧道。失败抛 ProxyError（消息可直接给人看） */
export async function openProxyTunnel(
  proxy: ProxyConfig,
  targetHost: string,
  targetPort: number
): Promise<net.Socket> {
  const tunnel = proxy.type === 'socks5' ? socks5Tunnel(proxy, targetHost, targetPort) : httpConnectTunnel(proxy, targetHost, targetPort)
  // 握手阶段任何异常都归成 ProxyError
  const timer = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new ProxyError(`经代理 ${proxy.display} 握手超时（15s）`)), 15_000).unref?.()
  )
  try {
    return await Promise.race([tunnel, timer])
  } catch (e) {
    if (e instanceof ProxyError) throw e
    throw new ProxyError(`经代理 ${proxy.display} 建立隧道失败：${(e as Error).message}`)
  }
}

/** 日志用：把 proxy URL 里的密码抹掉 */
export function redactProxyUrl(raw: string): string {
  const p = parseProxyUrl(raw)
  if (p) return p.display
  return (raw ?? '').replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@')
}
