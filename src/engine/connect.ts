/**
 * 无头 SSH 连接（CLI / 桌面后端共用）。
 *
 * 支持直连与多跳跳板机（`profile.jump` → `resolveJumpChain`）：
 *   - 单跳/直连：建一条 ssh2 连接（可选走本地代理 SOCKS5 / HTTP CONNECT）+ known_hosts 校验；
 *   - 跳板链（根跳板 → … → 紧邻跳板 → 目标）：每跳各自认证（密码/私钥/口令/agent）与 known_hosts
 *     校验，上一跳 `forwardOut` 拿流作为下一跳的 `sock`；仅根跳板走代理，非根跳板与目标的 `proxy`
 *     忽略并记日志；
 *   - 生命周期：目标连接关闭时自动清理全部跳板 client 与隧道流；目标就绪后任一跳板断开会立即
 *     收尾并关闭目标连接，防止悬挂会话与连接泄漏。
 */

import * as fs from 'node:fs'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { pickAgent } from '../core/sshAgent'
import { openProxyTunnel, resolveEffectiveProxy, redactProxyUrl, type ProxyConfig } from '../core/proxyTunnel'
import { classifyKeyPath } from '../core/sshKeyPath'
import { describeDisconnect } from '../core/disconnect'
import { resolveJumpChain } from '../core/jumpChain'
import {
  DebugTracer,
  getDefaultDebugLevel,
  type DebugLevel,
  type DebugWait
} from '../core/connectionDebug'
import {
  appendKnownHost,
  defaultKnownHostsFile,
  sha256Fingerprint,
  verifyHostKey,
  type HostKeyPolicy
} from './knownHosts'
import { loadProfiles, type EngineProfile } from './profiles'
import type { ShellChannel } from './session'

/** 跳板机的一跳：档案 + 本次连接凭据（密码认证=密码；密钥认证=私钥口令，可空） */
export interface EngineJumpHop {
  profile: EngineProfile
  password?: string
}

export interface ConnectOptions {
  /** 密码：只在内存里用（CLI 交互输入 / DPAPI / stdin 表）；密钥认证时为私钥口令（可空） */
  password?: string
  /** 系统 SSH agent 路径（默认自动探测；传空串 = 不要用 agent） */
  agent?: string
  /** 本地代理 URL（socks5://… / http://…）；不填用档案（或根跳板）里的 proxy */
  proxy?: string
  /** 主机指纹策略（默认 known_hosts：首次记录，之后必须一致） */
  hostKey?: HostKeyPolicy
  /** known_hosts 文件路径（默认 ~/.ssh/known_hosts） */
  knownHostsFile?: string
  /**
   * 显式传入的跳板链（根跳板 → … → 紧邻目标，不含目标本身）。
   * 未传且 `profile.jump` 非空时，会自动用 `profiles`（或现读 `loadProfiles()`）按 `resolveJumpChain` 解析。
   */
  jumpHops?: EngineJumpHop[]
  /** 解析 `profile.jump` 时使用的档案全集（未传时在需要跳板时调用 `loadProfiles()`） */
  profiles?: readonly EngineProfile[]
  /** 自动解析跳板链时取每跳密码/私钥口令的回调 */
  hopSecret?: (hop: EngineProfile) => Promise<string | undefined> | string | undefined
  /** 日志（写 stderr，不能污染 stdout 的终端流） */
  log?: (msg: string) => void
  /** 连接调试级别（-v/-vv/-vvv）；不传 = 全局默认级别（CLI 启动时由 -v/-vv/-vvv 或 BASTIONSHELL_DEBUG 设定） */
  debugLevel?: DebugLevel
  cols?: number
  rows?: number
}

export interface ConnectedClient {
  client: Client
  /** 经跳板链建立时保留的中间跳板 client（随目标 client 关闭自动回收；无跳板为空数组） */
  jumpClients: Client[]
  /** 握手耗时（给人看） */
  readyMs: number
}

export interface ConnectedSession extends ConnectedClient {
  channel: ShellChannel
}

/** ssh2 的 ClientChannel → ShellChannel（只暴露我们需要的部分） */
function wrapChannel(chan: ClientChannel): ShellChannel {
  return {
    write: (d) => chan.write(d),
    on: (ev: 'data' | 'close', cb: (...args: never[]) => void) => chan.on(ev, cb as never),
    setWindow: (rows, cols) => {
      try {
        chan.setWindow(rows, cols, 0, 0)
      } catch {
        /* 通道可能已关 */
      }
    }
  }
}

/** 从公钥 blob 猜算法名（known_hosts 的第二列） */
function keyTypeOf(key: Buffer): string {
  const len = key.length >= 4 ? key.readUInt32BE(0) : 0
  const name = len > 0 && len < 64 ? key.subarray(4, 4 + len).toString('ascii') : ''
  return name || 'ssh-ed25519'
}

function buildHostVerifier(
  profile: EngineProfile,
  policy: HostKeyPolicy,
  file: string,
  log: (msg: string) => void,
  prefix = ''
): (key: Buffer) => boolean {
  const tag = prefix ? `${prefix} ` : ''
  return (key: Buffer) => {
    if (policy === 'off') {
      log(`${tag}主机指纹（sha256）：${sha256Fingerprint(key)} —— --host-key=off，不校验`)
      return true
    }
    let text = ''
    try {
      text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    } catch (e) {
      log(`${tag}读 known_hosts 失败（${file}）：${(e as Error).message}`)
    }
    const r = verifyHostKey(text, profile.host, profile.port, key)
    if (r.status === 'match') {
      log(`${tag}主机指纹匹配 known_hosts（sha256:${r.fingerprint}）`)
      return true
    }
    if (r.status === 'unknown') {
      if (policy === 'strict') {
        log(`${tag}主机不在 known_hosts 里（sha256:${r.fingerprint}）—— --host-key=strict 拒绝连接`)
        return false
      }
      log(
        `${tag}首次见到这台主机（sha256:${r.fingerprint}）。已按 TOFU 记录到 ${file}；` +
          `如果你没核对过指纹，请先人工确认`
      )
      const w = appendKnownHost(file, profile.host, profile.port, keyTypeOf(key), key)
      if (!w.ok) log(`${tag}记录 known_hosts 失败（不影响本次连接）：${w.error}`)
      return true
    }
    // mismatch / unsupported
    log(
      `${tag}⚠️ 主机指纹**不一致**！文件里记的是 ${(r.expectedTypes ?? []).join('/')}，` +
        `现在给的是 sha256:${r.fingerprint}。可能是中间人，也可能是对方换过 key —— 已拒绝连接。` +
        `确认无误后请手工删除 ${file} 里那台机器的记录再连。`
    )
    return false
  }
}

function applyAuth(
  cfg: ConnectConfig,
  profile: EngineProfile,
  password: string | undefined,
  optsAgent: string | undefined,
  log: (msg: string) => void,
  label = ''
): string {
  const prefix = label ? `${label}：` : ''
  const keyKind = profile.authMethod === 'key' ? classifyKeyPath(profile.privateKeyPath).kind : 'none'
  if (keyKind === 'private' && profile.privateKeyPath) {
    cfg.privateKey = fs.readFileSync(profile.privateKeyPath)
    if (password) cfg.passphrase = password
  } else if (profile.authMethod === 'key') {
    if (keyKind === 'public') {
      log(`${prefix}私钥路径指向的是公钥（${profile.privateKeyPath}）—— 改用系统 SSH agent`)
    }
    // 密钥认证但没填私钥路径：密钥在系统 agent 里（1Password / OpenSSH / Pageant）。
    const agent = optsAgent === '' ? null : optsAgent ? { path: optsAgent, label: optsAgent } : pickAgent()
    if (!agent) {
      throw new Error(
        keyKind === 'public'
          ? `${prefix}私钥路径填的是公钥（${profile.privateKeyPath}）—— .pub 不能当私钥用；如果用 1Password / OpenSSH agent，请把 privateKeyPath 清空`
          : `${prefix}这个档案是密钥认证，但没写 privateKeyPath；也没找到可用的 SSH agent（1Password / OpenSSH / Pageant）`
      )
    }
    cfg.agent = agent.path
    log(`${prefix}用系统 SSH agent 认证：${agent.label}`)
  } else {
    if (!password) {
      throw new Error(`${prefix}这个档案是密码认证：CLI 需要一次密码（不会落盘）`)
    }
    cfg.password = password
  }
  return cfg.privateKey ? '公钥认证（私钥）' : cfg.agent ? '公钥认证（SSH agent）' : '密码认证'
}

function forwardOutVia(client: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    try {
      client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
        if (err || !stream) reject(err ?? new Error('forwardOut 未返回隧道流'))
        else resolve(stream)
      })
    } catch (e) {
      reject(e as Error)
    }
  })
}

/**
 * 解析目标档案的跳板链并按跳收集凭据（供 connectProfile / connectSshClient / CLI 复用）。
 * - `opts.jumpHops` 显式提供时原样使用；
 * - 否则若 `profile.jump` 非空，用 `opts.profiles ?? loadProfiles()` 调 `resolveJumpChain`，
 *   链有错立即抛可读错误；每跳凭据通过 `opts.hopSecret` 取。
 */
export async function resolveEngineJumpHops(
  profile: EngineProfile,
  opts: Pick<ConnectOptions, 'jumpHops' | 'profiles' | 'hopSecret'> = {}
): Promise<EngineJumpHop[]> {
  if (opts.jumpHops !== undefined) return opts.jumpHops
  const want = (profile.jump ?? '').trim()
  if (!want) return []
  const all = opts.profiles ?? loadProfiles()
  const chain = resolveJumpChain(profile, all)
  if (chain.error) throw new Error(chain.error)
  const hops: EngineJumpHop[] = []
  for (const h of chain.hops) {
    const hopProfile = h as EngineProfile
    const secret = opts.hopSecret ? await opts.hopSecret(hopProfile) : undefined
    hops.push({ profile: hopProfile, password: secret || undefined })
  }
  return hops
}

function resolveProxyOrThrow(cliProxy: string | undefined, profileProxy: string | undefined): { config: ProxyConfig | null; source?: string } {
  const resolved = resolveEffectiveProxy({ cliProxy, profileProxy })
  if (resolved.mode === 'invalid') {
    throw new Error(
      `代理地址不合法：${redactProxyUrl(resolved.raw)}（形如 socks5://127.0.0.1:7890 或 http://127.0.0.1:7891；写 direct 表示强制直连）`
    )
  }
  if (resolved.mode === 'proxy') return { config: resolved.config, source: resolved.source }
  return { config: null }
}

/** 拨一跳跳板机，返回已 ready 的 ssh2 Client */
function dialSingleHop(args: {
  hop: EngineJumpHop
  index: number
  total: number
  sock?: ClientChannel
  proxyCfg: ProxyConfig | null
  proxySource?: string
  agent?: string
  hostKey: HostKeyPolicy
  knownHostsFile: string
  level: DebugLevel
  dbg: DebugTracer
  log: (msg: string) => void
}): Promise<Client> {
  const { hop, index, total, sock, proxyCfg, proxySource, agent, hostKey, knownHostsFile, level, dbg, log } = args
  const hp = hop.profile
  const hopLabel = `跳板机「${hp.name}」`
  dbg.log(1, `▶ 跳板 ${index + 1}/${total}：${hp.username}@${hp.host}:${hp.port}（档案 ${hp.name}）`)

  const cfg: ConnectConfig = {
    host: hp.host,
    port: hp.port,
    username: hp.username,
    readyTimeout: 60_000,
    keepaliveInterval: 30_000,
    hostVerifier: buildHostVerifier(hp, hostKey, knownHostsFile, log, `[${hopLabel}]`)
  }
  if (level >= 3) cfg.debug = (msg: string) => dbg.ssh(`[${hp.name}] ${msg}`)

  let authLabel: string
  try {
    authLabel = applyAuth(cfg, hp, hop.password, agent, log, hopLabel)
  } catch (e) {
    return Promise.reject(new Error(`${hopLabel}连接失败：${(e as Error).message}`))
  }
  dbg.info(2, `${hopLabel}认证方式：${authLabel}`)

  return new Promise<Client>((resolve, reject) => {
    const hopClient = new Client()
    let settled = false
    let proxyWait: DebugWait | undefined
    let hopWait: DebugWait | undefined

    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      const errLevel = (e as { level?: string }).level ?? ''
      const timedOut = errLevel === 'client-timeout'
      const why = `${describeDisconnect(e)}｜${e.message}`
      proxyWait?.fail(why, { timedOut })
      hopWait?.fail(why, { timedOut })
      try {
        hopClient.end()
      } catch {
        /* ignore */
      }
      reject(new Error(`${hopLabel}连接失败：${why}`))
    }

    hopClient.on('error', fail)
    hopClient.on('close', () => {
      if (!settled) fail(new Error('连接在建立过程中被关闭'))
    })
    hopClient.on('keyboard-interactive', () => {
      dbg.info(1, `${hopLabel}要求 keyboard-interactive（CLI 不会自动应答；请确认跳板档案用密码/密钥方式）`)
    })
    hopClient.on('ready', () => {
      if (settled) return
      settled = true
      proxyWait?.ok()
      hopWait?.ok(`${hopLabel}认证成功`)
      log(`${hopLabel}已连上（${hp.username}@${hp.host}:${hp.port}）`)
      resolve(hopClient)
    })

    if (sock) {
      cfg.sock = sock
      hopWait = dbg.wait(1, `${hopLabel} SSH 握手/认证（经上一跳隧道）`, {
        detail: `${hp.username}@${hp.host}:${hp.port}`,
        timeoutMs: 60_000
      })
      try {
        hopClient.connect(cfg)
      } catch (e) {
        fail(e as Error)
      }
      return
    }

    if (proxyCfg) {
      log(`${hopLabel}经代理 ${proxyCfg.display} 连接 ${hp.host}:${hp.port}`)
      dbg.info(2, `${hopLabel}代理来源：${proxySource ?? ''}；隧道 → ${hp.host}:${hp.port}`)
      proxyWait = dbg.wait(1, `${hopLabel}经代理建立隧道`, {
        detail: `${proxyCfg.display} → ${hp.host}:${hp.port}；连代理与握手各 15s 上限`,
        timeoutMs: 30_000
      })
      void openProxyTunnel(proxyCfg, hp.host, hp.port).then(
        (tunnelSock) => {
          if (settled) {
            proxyWait?.fail('已超时/已关闭')
            tunnelSock.destroy()
            return
          }
          proxyWait?.ok()
          cfg.sock = tunnelSock
          hopWait = dbg.wait(1, `${hopLabel} SSH 握手/认证（经代理隧道）`, {
            detail: `${hp.username}@${hp.host}:${hp.port}`,
            timeoutMs: 60_000
          })
          try {
            hopClient.connect(cfg)
          } catch (e) {
            fail(e as Error)
          }
        },
        (e) => {
          proxyWait?.fail((e as Error).message, { timedOut: /超时/.test((e as Error).message) })
          fail(e as Error)
        }
      )
      return
    }

    hopWait = dbg.wait(1, `${hopLabel} SSH 握手/认证`, {
      detail: `${hp.username}@${hp.host}:${hp.port}`,
      timeoutMs: 60_000
    })
    try {
      hopClient.connect(cfg)
    } catch (e) {
      fail(e as Error)
    }
  })
}

/**
 * 仅建立已认证的 SSH Client（不打开 shell 通道；供 SFTP 云同步 / 只读 exec 等复用，也支持跳板链）。
 * 调用方关闭 `client.end()` 时会自动清理全部跳板连接。
 */
export async function connectSshClient(profile: EngineProfile, opts: ConnectOptions = {}): Promise<ConnectedClient> {
  const log = opts.log ?? (() => undefined)
  const level = opts.debugLevel ?? getDefaultDebugLevel()
  const hostKey = opts.hostKey ?? 'known_hosts'
  const knownHostsFile = opts.knownHostsFile ?? defaultKnownHostsFile()

  // 1) 解析跳板链（在发起任何网络动作前拦截环/缺失/bastion 跳板等配置错误）
  const hops = await resolveEngineJumpHops(profile, opts)

  let proxyPw = ''
  const dbg = new DebugTracer({
    emit: log,
    getLevel: () => level,
    secrets: () => [opts.password, proxyPw, ...hops.map((h) => h.password)]
  })

  dbg.log(1, `▶ 连接 ${profile.username}@${profile.host}:${profile.port}（档案 ${profile.name}）`)

  const cfg: ConnectConfig = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: 60_000,
    keepaliveInterval: 30_000,
    hostVerifier: buildHostVerifier(profile, hostKey, knownHostsFile, log)
  }
  if (level >= 3) cfg.debug = (msg: string) => dbg.ssh(msg)

  let authLabel: string
  try {
    authLabel = applyAuth(cfg, profile, opts.password, opts.agent, log)
  } catch (e) {
    dbg.dispose()
    throw e
  }
  dbg.info(2, `认证方式：${authLabel}`)

  // 2) 代理规划：无跳板时看目标档案；有跳板时只看根跳板（非根跳板与目标 proxy 忽略并记日志）
  let rootProxyCfg: ProxyConfig | null = null
  let rootProxySource: string | undefined
  try {
    if (hops.length === 0) {
      const p = resolveProxyOrThrow(opts.proxy, profile.proxy)
      rootProxyCfg = p.config
      rootProxySource = p.source
      if (rootProxyCfg?.password) proxyPw = rootProxyCfg.password
    } else {
      const targetProxy = (profile.proxy ?? '').trim()
      if (targetProxy) {
        log(
          `目标档案「${profile.name}」的 proxy 设置（${redactProxyUrl(targetProxy)}）在跳板链下忽略 —— 隧道已由根跳板建立`
        )
      }
      const p = resolveProxyOrThrow(opts.proxy, hops[0].profile.proxy)
      rootProxyCfg = p.config
      rootProxySource = p.source
      if (rootProxyCfg?.password) proxyPw = rootProxyCfg.password
    }
  } catch (e) {
    dbg.dispose()
    throw e
  }

  const t0 = Date.now()
  const jumpClients: Client[] = []
  const jumpSocks: ClientChannel[] = []
  let jumpsTornDown = false
  const teardownJumps = (): void => {
    if (jumpsTornDown) return
    jumpsTornDown = true
    for (const c of jumpClients) {
      try {
        c.removeAllListeners()
        c.end()
      } catch {
        /* ignore */
      }
    }
    for (const s of jumpSocks) {
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  // 3) 若有跳板链：逐跳拨号 + forwardOut，最终拿一条给目标的隧道流
  let targetSock: ClientChannel | undefined
  if (hops.length > 0) {
    try {
      let prevClient: Client | undefined
      for (let i = 0; i < hops.length; i++) {
        const hop = hops[i]
        const isRoot = i === 0
        if (!isRoot && hop.profile.proxy?.trim()) {
          log(
            `跳板机「${hop.profile.name}」的 proxy 设置（${redactProxyUrl(hop.profile.proxy.trim())}）在非根跳板下忽略`
          )
        }
        let hopSock: ClientChannel | undefined
        if (!isRoot) {
          try {
            hopSock = await forwardOutVia(prevClient!, hop.profile.host, hop.profile.port)
            jumpSocks.push(hopSock)
          } catch (e) {
            throw new Error(
              `跳板机「${hop.profile.name}」连接失败：上一跳转发到 ${hop.profile.host}:${hop.profile.port} 失败：${(e as Error).message}`
            )
          }
        }
        const hopClient = await dialSingleHop({
          hop,
          index: i,
          total: hops.length,
          sock: hopSock,
          proxyCfg: isRoot ? rootProxyCfg : null,
          proxySource: isRoot ? rootProxySource : undefined,
          agent: opts.agent,
          hostKey,
          knownHostsFile,
          level,
          dbg,
          log
        })
        jumpClients.push(hopClient)
        prevClient = hopClient
      }
      const lastHop = hops[hops.length - 1]
      try {
        targetSock = await forwardOutVia(prevClient!, profile.host, profile.port)
        jumpSocks.push(targetSock)
      } catch (e) {
        throw new Error(
          `经跳板机「${lastHop.profile.name}」转发到目标 ${profile.host}:${profile.port} 失败：${(e as Error).message}`
        )
      }
      dbg.info(
        1,
        `跳板链隧道已就绪（${hops.map((h) => h.profile.name).join(' → ')}）→ 目标 ${profile.username}@${profile.host}:${profile.port}`
      )
      log(
        `已通过跳板链 ${[...hops.map((h) => h.profile.name), profile.name].join(' → ')} 建立隧道 → ${profile.host}:${profile.port}`
      )
    } catch (e) {
      dbg.dispose()
      teardownJumps()
      throw e
    }
  } else if (rootProxyCfg) {
    log(`经代理 ${rootProxyCfg.display} 连接 ${profile.host}:${profile.port}`)
    dbg.info(2, `代理来源：${rootProxySource ?? ''}；隧道 → ${profile.host}:${profile.port}`)
  } else {
    dbg.info(2, '代理：直连（未配置 proxy）')
  }

  // 4) 连接目标 SSH server
  return await new Promise<ConnectedClient>((resolve, reject) => {
    const client = new Client()
    let settled = false
    let proxyWait: DebugWait | undefined
    let tcpWait: DebugWait | undefined
    let kexWait: DebugWait | undefined
    let authWait: DebugWait | undefined

    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      const errLevel = (e as { level?: string }).level ?? ''
      const timedOut = errLevel === 'client-timeout'
      const why = `${describeDisconnect(e)}｜${e.message}`
      tcpWait?.fail(why, { timedOut })
      kexWait?.fail(why, { timedOut })
      authWait?.fail(why, { timedOut })
      proxyWait?.fail(why, { timedOut })
      if (errLevel) dbg.info(2, `错误级别：${errLevel}`)
      dbg.dispose()
      teardownJumps()
      try {
        client.end()
      } catch {
        /* ignore */
      }
      reject(new Error(`${describeDisconnect(e)}｜${e.message}`))
    }

    // 任意一跳在目标建连期间提前断了 → 立即失败；目标就绪后断了 → 收尾并断开目标连接
    for (let i = 0; i < jumpClients.length; i++) {
      const hc = jumpClients[i]
      const hopName = hops[i].profile.name
      const onHopLost = (why: string): void => {
        if (!settled) {
          fail(new Error(`跳板机「${hopName}」连接中断（${why}）`))
          return
        }
        if (jumpsTornDown) return
        log(`跳板机「${hopName}」连接断开（${why}）—— 关闭目标连接（${profile.name}）`)
        teardownJumps()
        try {
          client.end()
        } catch {
          /* ignore */
        }
      }
      hc.on('error', (err) => onHopLost(err.message))
      hc.on('close', () => onHopLost('连接已关闭'))
    }

    client.on('connect', () => {
      tcpWait?.ok()
      kexWait = dbg.wait(1, 'SSH 握手（KEX / 算法协商）', {
        detail: '等服务器标识 → 交换算法 → 主机密钥',
        timeoutMs: 60_000
      })
    })
    client.on('greeting', (g: unknown) => {
      dbg.info(2, `服务器 greeting：${String(g).slice(0, 200)}`)
    })
    client.on('banner', (msg: unknown) => {
      dbg.info(2, `服务器 banner：${String(msg).trim().slice(0, 300)}`)
    })
    client.on('handshake', () => {
      kexWait?.ok()
      authWait = dbg.wait(1, 'SSH 认证', { detail: authLabel, timeoutMs: 60_000 })
    })
    client.on('keyboard-interactive', () => {
      dbg.info(1, '服务器要求 keyboard-interactive（CLI 不会自动应答；请确认档案用密码/密钥证书方式）')
    })
    client.on('timeout', () => {
      dbg.info(2, '收到 ssh2 timeout 事件（socket 空闲超时；readyTimeout 走 error）')
    })

    client.on('error', fail)
    client.on('close', () => {
      if (!settled) fail(new Error('连接在建立过程中被关闭'))
      else teardownJumps()
    })
    client.on('ready', () => {
      if (settled) return
      settled = true
      tcpWait?.ok()
      kexWait?.ok()
      authWait?.ok('认证成功')
      dbg.dispose()
      resolve({ client, jumpClients, readyMs: Date.now() - t0 })
    })

    if (targetSock) {
      cfg.sock = targetSock
      tcpWait = dbg.wait(1, 'SSH 建连（经跳板链隧道）', {
        detail: `${profile.host}:${profile.port}`,
        timeoutMs: 60_000
      })
      try {
        client.connect(cfg)
      } catch (e) {
        fail(e as Error)
      }
      return
    }

    if (rootProxyCfg) {
      proxyWait = dbg.wait(1, '经代理建立隧道', {
        detail: `${rootProxyCfg.display} → ${profile.host}:${profile.port}；连代理与握手各 15s 上限`,
        timeoutMs: 30_000
      })
      void openProxyTunnel(rootProxyCfg, profile.host, profile.port).then(
        (sock) => {
          if (settled) {
            proxyWait?.fail('已超时/已关闭')
            sock.destroy()
            return
          }
          proxyWait?.ok()
          cfg.sock = sock
          tcpWait = dbg.wait(1, 'SSH 建连（经代理隧道）', {
            detail: `${profile.host}:${profile.port}`,
            timeoutMs: 60_000
          })
          try {
            client.connect(cfg)
          } catch (e) {
            fail(e as Error)
          }
        },
        (e) => {
          proxyWait?.fail((e as Error).message, { timedOut: /超时/.test((e as Error).message) })
          fail(e as Error)
        }
      )
      return
    }

    tcpWait = dbg.wait(1, 'TCP 建连', { detail: `${profile.host}:${profile.port}`, timeoutMs: 60_000 })
    try {
      client.connect(cfg)
    } catch (e) {
      fail(e as Error)
    }
  })
}

/** 建立已认证 SSH 连接并打开一条 PTY shell 通道（支持直连、代理、多跳跳板链） */
export async function connectProfile(profile: EngineProfile, opts: ConnectOptions = {}): Promise<ConnectedSession> {
  const log = opts.log ?? (() => undefined)
  const level = opts.debugLevel ?? getDefaultDebugLevel()
  const t0 = Date.now()
  const connected = await connectSshClient(profile, opts)
  const dbg = new DebugTracer({
    emit: log,
    getLevel: () => level,
    secrets: () => [opts.password]
  })
  const shellWait = dbg.wait(1, '打开 shell 通道（PTY）', {
    detail: `${opts.cols ?? 120}×${opts.rows ?? 30}`,
    timeoutMs: 30_000
  })
  try {
    const channel = await new Promise<ShellChannel>((resolve, reject) => {
      connected.client.shell({ term: 'xterm-256color', cols: opts.cols ?? 120, rows: opts.rows ?? 30 }, (err, chan) => {
        if (err || !chan) {
          reject(err ?? new Error('开了 shell 通道失败'))
          return
        }
        resolve(wrapChannel(chan))
      })
    })
    shellWait.ok()
    dbg.dispose()
    return {
      client: connected.client,
      jumpClients: connected.jumpClients,
      channel,
      readyMs: Date.now() - t0
    }
  } catch (e) {
    shellWait.fail((e as Error).message)
    dbg.dispose()
    try {
      connected.client.end()
    } catch {
      /* ignore */
    }
    throw e
  }
}
