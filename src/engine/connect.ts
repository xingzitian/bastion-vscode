/**
 * 无头 SSH 连接（CLI 用）。
 *
 * 只做三件事：连上、开一条 shell 通道、把 ssh2 的通道包成 `ShellChannel`。
 * 不做堡垒机菜单自动化（那是下一步）、不做凭据持久化。
 *
 * ⚠️ 已知缺口（见 docs/cli-host.md §10）：**host key 不校验** ——
 * 目前只打印指纹并接受。这是安全债，正式发布前必须换成 known_hosts 校验。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { pickAgent } from '../core/sshAgent'
import { openProxyTunnel, resolveEffectiveProxy, redactProxyUrl } from '../core/proxyTunnel'
import { classifyKeyPath } from '../core/sshKeyPath'
import { describeDisconnect } from '../core/disconnect'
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
import type { EngineProfile } from './profiles'
import type { ShellChannel } from './session'

export interface ConnectOptions {
  /** 密码：只在内存里用（CLI 交互输入）；密钥认证时不需要 */
  password?: string
  /** 系统 SSH agent 路径（默认自动探测；传空串 = 不要用 agent） */
  agent?: string
  /** 本地代理 URL（socks5://… / http://…）；不填用档案里的 proxy */
  proxy?: string
  /** 主机指纹策略（默认 known_hosts：首次记录，之后必须一致） */
  hostKey?: HostKeyPolicy
  /** known_hosts 文件路径（默认 ~/.ssh/known_hosts） */
  knownHostsFile?: string
  /** 日志（写 stderr，不能污染 stdout 的终端流） */
  log?: (msg: string) => void
  /** 连接调试级别（-v/-vv/-vvv）；不传 = 全局默认级别（CLI 启动时由 -v/-vv/-vvv 或 BASTIONSHELL_DEBUG 设定） */
  debugLevel?: DebugLevel
  cols?: number
  rows?: number
}

export interface ConnectedSession {
  client: Client
  channel: ShellChannel
  /** 握手耗时（给人看） */
  readyMs: number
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

export function connectProfile(profile: EngineProfile, opts: ConnectOptions = {}): Promise<ConnectedSession> {
  const log = opts.log ?? (() => undefined)
  const level = opts.debugLevel ?? getDefaultDebugLevel()
  // 连接调试（-v/-vv/-vvv）：与扩展同一套时间线 / 等待心跳 / 脱敏。
  // ⚠️ ssh2 的协议级 debug（-vvv）只在连接开始时就 ≥-vvv 才挂上（否则每个协议事件都要拼字符串，白耗性能）。
  const dbg = new DebugTracer({
    emit: log,
    getLevel: () => level,
    secrets: () => [opts.password, proxyPw]
  })
  let authLabel = '密码认证'
  let proxyPw = ''
  let proxyWait: DebugWait | undefined
  dbg.log(1, `▶ 连接 ${profile.username}@${profile.host}:${profile.port}（档案 ${profile.name}）`)
  const cfg: ConnectConfig = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: 60_000,
    keepaliveInterval: 30_000,
    hostVerifier: (key: Buffer) => {
      const policy = opts.hostKey ?? 'known_hosts'
      const file = opts.knownHostsFile ?? defaultKnownHostsFile()
      if (policy === 'off') {
        log(`主机指纹（sha256）：${sha256Fingerprint(key)} —— --host-key=off，不校验`)
        return true
      }
      let text = ''
      try {
        text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
      } catch (e) {
        log(`读 known_hosts 失败（${file}）：${(e as Error).message}`)
      }
      const r = verifyHostKey(text, profile.host, profile.port, key)
      if (r.status === 'match') {
        log(`主机指纹匹配 known_hosts（sha256:${r.fingerprint}）`)
        return true
      }
      if (r.status === 'unknown') {
        if (policy === 'strict') {
          log(`主机不在 known_hosts 里（sha256:${r.fingerprint}）—— --host-key=strict 拒绝连接`)
          return false
        }
        log(
          `首次见到这台主机（sha256:${r.fingerprint}）。已按 TOFU 记录到 ${file}；` +
            `如果你没核对过指纹，请先人工确认`
        )
        const w = appendKnownHost(file, profile.host, profile.port, keyTypeOf(key), key)
        if (!w.ok) log(`记录 known_hosts 失败（不影响本次连接）：${w.error}`)
        return true
      }
      // mismatch / unsupported
      log(
        `⚠️ 主机指纹**不一致**！文件里记的是 ${(r.expectedTypes ?? []).join('/')}，` +
          `现在给的是 sha256:${r.fingerprint}。可能是中间人，也可能是对方换过 key —— 已拒绝连接。` +
          `确认无误后请手工删除 ${file} 里那台机器的记录再连。`
      )
      return false
    }
  }
  // -vvv：挂上 ssh2 的协议级 debug（KEX/算法协商/认证尝试/服务端 debug 原文…）。
  // 只在连接开始就是 -vvv 才挂：ssh2 在 260 处调 debug 回调，平时挂上等于白拼字符串。
  if (level >= 3) cfg.debug = (msg: string) => dbg.ssh(msg)
  const keyKind = profile.authMethod === 'key' ? classifyKeyPath(profile.privateKeyPath).kind : 'none'
  if (keyKind === 'private' && profile.privateKeyPath) {
    cfg.privateKey = fs.readFileSync(profile.privateKeyPath)
    if (opts.password) cfg.passphrase = opts.password
  } else if (profile.authMethod === 'key') {
    if (keyKind === 'public') {
      log(`私钥路径指向的是公钥（${profile.privateKeyPath}）—— 改用系统 SSH agent`)
    }
    // 密钥认证但没填私钥路径：密钥在系统 agent 里（1Password / OpenSSH / Pageant）。
    const agent = opts.agent === '' ? null : opts.agent ? { path: opts.agent, label: opts.agent } : pickAgent()
    if (!agent) {
      throw new Error(
        keyKind === 'public'
          ? `私钥路径填的是公钥（${profile.privateKeyPath}）—— .pub 不能当私钥用；如果用 1Password / OpenSSH agent，请把 privateKeyPath 清空`
          : '这个档案是密钥认证，但没写 privateKeyPath；也没找到可用的 SSH agent（1Password / OpenSSH / Pageant）'
      )
    }
    cfg.agent = agent.path
    log(`用系统 SSH agent 认证：${agent.label}`)
  } else {
    if (!opts.password) {
      throw new Error('这个档案是密码认证：CLI 需要一次密码（不会落盘）')
    }
    cfg.password = opts.password
  }

  authLabel = cfg.privateKey ? '公钥认证（私钥）' : cfg.agent ? '公钥认证（SSH agent）' : '密码认证'
  dbg.info(2, `认证方式：${authLabel}`)

  // 代理：CLI --proxy 优先，其次档案 proxy（写 direct = 强制直连）
  const resolved = resolveEffectiveProxy({ cliProxy: opts.proxy, profileProxy: profile.proxy })
  if (resolved.mode === 'invalid') {
    throw new Error(
      `代理地址不合法：${redactProxyUrl(resolved.raw)}（形如 socks5://127.0.0.1:7890 或 http://127.0.0.1:7891；写 direct 表示强制直连）`
    )
  }
  const proxyCfg = resolved.mode === 'proxy' ? resolved.config : null
  if (proxyCfg) {
    log(`经代理 ${proxyCfg.display} 连接 ${profile.host}:${profile.port}`)
    if (proxyCfg.password) proxyPw = proxyCfg.password
    dbg.info(2, `代理来源：${resolved.mode === 'proxy' ? resolved.source : ''}；隧道 → ${profile.host}:${profile.port}`)
  } else {
    dbg.info(2, '代理：直连（未配置 proxy）')
  }

  return new Promise<ConnectedSession>((resolve, reject) => {
    const t0 = Date.now()
    const client = new Client()
    let settled = false
    let tcpWait: DebugWait | undefined
    let kexWait: DebugWait | undefined
    let authWait: DebugWait | undefined
    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      // 收尾所有还没结束的阶段（「⏳ 仍在等 X」不会再出现），并停心跳
      const errLevel = (e as { level?: string }).level ?? ''
      const timedOut = errLevel === 'client-timeout' // ssh2 readyTimeout（60s 等不到握手/认证）
      const why = `${describeDisconnect(e)}｜${e.message}`
      tcpWait?.fail(why, { timedOut })
      kexWait?.fail(why, { timedOut })
      authWait?.fail(why, { timedOut })
      proxyWait?.fail(why, { timedOut })
      if (errLevel) dbg.info(2, `错误级别：${errLevel}`)
      dbg.dispose()
      try {
        client.end()
      } catch {
        /* ignore */
      }
      reject(new Error(`${describeDisconnect(e)}｜${e.message}`))
    }

    // ssh2 事件 → 阶段时间线（与扩展侧同一套措辞：TCP 建连 / KEX / 认证 / shell 通道）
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
      // CLI 没配 keyboard-interactive 应答（run/serve 要非交互）；真遇到时在 -v 里明确说一句
      dbg.info(1, '服务器要求 keyboard-interactive（CLI 不会自动应答；请确认档案用密码/密钥证书方式）')
    })
    client.on('timeout', () => {
      dbg.info(2, '收到 ssh2 timeout 事件（socket 空闲超时；readyTimeout 走 error）')
    })

    client.on('error', fail)
    client.on('close', () => {
      if (!settled) fail(new Error('连接在建立过程中被关闭'))
    })
    client.on('ready', () => {
      tcpWait?.ok()
      kexWait?.ok()
      authWait?.ok('认证成功')
      const shellWait = dbg.wait(1, '打开 shell 通道（PTY）', {
        detail: `${opts.cols ?? 120}×${opts.rows ?? 30}`,
        timeoutMs: 30_000
      })
      client.shell({ term: 'xterm-256color', cols: opts.cols ?? 120, rows: opts.rows ?? 30 }, (err, chan) => {
        if (err || !chan) {
          shellWait.fail(err?.message ?? '开了 shell 通道失败')
          fail(err ?? new Error('开了 shell 通道失败'))
          return
        }
        shellWait.ok()
        settled = true
        dbg.dispose() // 握手阶段结束：停掉心跳（连接后的等待——提示符/菜单——由 EngineSession 单独打点）
        resolve({ client, channel: wrapChannel(chan), readyMs: Date.now() - t0 })
      })
    })
    if (proxyCfg) {
      proxyWait = dbg.wait(1, '经代理建立隧道', {
        detail: `${proxyCfg.display} → ${profile.host}:${profile.port}；连代理与握手各 15s 上限`,
        timeoutMs: 30_000
      })
      void openProxyTunnel(proxyCfg, profile.host, profile.port).then(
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
    } else {
      tcpWait = dbg.wait(1, 'TCP 建连', { detail: `${profile.host}:${profile.port}`, timeoutMs: 60_000 })
      try {
        client.connect(cfg)
      } catch (e) {
        fail(e as Error)
      }
    }
  })
}

/** 从公钥 blob 猜算法名（known_hosts 的第二列） */
function keyTypeOf(key: Buffer): string {
  const len = key.length >= 4 ? key.readUInt32BE(0) : 0
  const name = len > 0 && len < 64 ? key.subarray(4, 4 + len).toString('ascii') : ''
  return name || 'ssh-ed25519'
}