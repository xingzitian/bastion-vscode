/**
 * 部署引擎的**真实传输层**：把 `StageHost` 接在 SSH / SFTP / 堡垒机菜单 / ZMODEM 上。
 *
 * 职责：
 *   - 每个档案一条已认证连接（同档案多阶段/多主机复用，不重复登录）；连接在最后一个会话
 *     关闭后回收（`closeSession` 发现该档案没有会话了就 `client.end()`），运行结束 `closeAll()` 兜底；
 *   - 直连档案：开 shell（等提示符，认不出就记录后继续 —— 与扩展 deployToDirect 一致）；
 *     上传优先 SFTP（落到**会话当前目录**，与 rz 落点一致），SFTP 通道打不开时回退 rz；
 *   - 堡垒机档案：`navigateBastion` 过菜单（多资产无 assetId → 可读错误，不盲选）；上传走 `rz`；
 *   - 命令执行复用 `EngineSession.exec`（与扩展同一套哨兵判定，`core/screen.ts`）；
 *   - `BASTIONSHELL_DEPLOY_FORCE_RZ=1`：直连也强制走 rz（e2e 验证 zmodem 用，不影响默认行为）。
 *
 * 连接安全：`knownHostsFile` / `hostKey` 优先取调用方传入（ui 的 `--host-key` / `--known-hosts`
 * 经 ExtraRouteCtx 透传，见 `deployService`），其次环境变量 `BASTIONSHELL_HOST_KEY` /
 * `BASTIONSHELL_KNOWN_HOSTS`，最后才用默认（known_hosts + `~/.ssh/known_hosts`）。
 */

import * as path from 'node:path'
import type { Client, ClientChannel } from 'ssh2'
import { connectProfile } from './connect'
import type { HostKeyPolicy } from './knownHosts'
import { EngineSession, type ShellChannel } from './session'
import { navigateBastion, waitForShellPrompt, type NavTiming } from './bastionNav'
import { SwitchableChannel, resolveUploadMode, uploadViaZmodem } from './zmodemUpload'
import { openSftp } from './sftp'
import { putFile, resolveRemoteDir } from '../core/sftpTransfer'
import { resolveMenuHints, type MenuHints } from '../core/menu'
import type { OverwriteMode } from '../core/zmodem'
import type { DeployStage } from '../core/deployPlan'
import { loadProfiles, type EngineProfile } from './profiles'
import { parsePwdOutput, type StageHost, type UploadOutcome } from './deployEngine'

// ── 本地 sftp 不可用判定（与扩展 terminal.ts 同一套：只有「通道打不开」才回退 rz） ──
function isSftpUnavailableError(msg: string): boolean {
  return /打不开 SFTP 子系统|Channel open failure|open failed|超时|timed out|ECONNRESET|EPIPE/i.test(msg)
}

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

/** 在同一条已认证连接上再开一条 shell 通道（第一条由 connectProfile 开好，见 pendingChannel） */
function openShellChannel(client: Client, cols = 120, rows = 30, timeoutMs = 30_000): Promise<ShellChannel> {
  return new Promise<ShellChannel>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`打开 shell 通道超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    try {
      client.shell({ term: 'xterm-256color', cols, rows }, (err, chan) => {
        if (settled) {
          try {
            chan?.close()
          } catch {
            /* ignore */
          }
          return
        }
        settled = true
        clearTimeout(timer)
        if (err || !chan) {
          reject(err ?? new Error('打开 shell 通道失败'))
          return
        }
        resolve(wrapChannel(chan))
      })
    } catch (e) {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(e as Error)
      }
    }
  })
}

/** 会话当前工作目录（与 uiServer 的 shellCwd 同一做法：pwd 输出里的绝对路径；容忍提示符粘在同一行） */
async function shellCwd(session: EngineSession, hints: MenuHints): Promise<string> {
  try {
    const r = await session.exec('pwd', { maxMs: 8000, quietMs: 1500 })
    return parsePwdOutput(r.text, hints)
  } catch {
    return ''
  }
}

/**
 * 关掉目标 shell 的 pty 回显（部署命令不需要回显）。
 *
 * 为什么：回显行 = 提示符 + 命令 + `; ec=$?; echo 哨兵:$ec`。命令/提示符一长就超过 pty 宽度
 * （默认 120 列）被折行，哨兵被切成两段 —— `stripMarker`（按「整行含哨兵」过滤）就漏掉回显行，
 * 命令原文/回显碎片会混进部署报告的输出里（真机 e2e 实测：长 cwd 下 md5/pwd 输出被回显污染）。
 * 关掉回显后输出只剩真正的 stdout/stderr；命令之间的提示符由 `cleanCommandOutput` 在首尾去掉。
 */
async function disableEcho(session: EngineSession, tag: string, log: (m: string) => void): Promise<void> {
  try {
    const r = await session.exec('stty -echo', { maxMs: 5000, quietMs: 1200 })
    if (!r.markerSeen) log(`${tag} stty -echo 未确认（继续；输出里可能混入命令回显）`)
  } catch {
    /* 非 POSIX 目标机 / 没有 tty：退回带回显模式，输出清洗会尽量去掉回显碎片 */
  }
}

export interface DeployTransportOptions {
  /** 取档案密码/私钥口令（由路由 ctx 注入；空串=没有） */
  secrets: (profileName: string) => Promise<string>
  /** 全部连接档案（用于解析跳板机 `profile.jump`；缺省在需要跳板时现读 profiles.jsonc） */
  profiles?: readonly EngineProfile[]
  /** CLI `--proxy`（本地 SSH 代理）：覆盖档案 proxy */
  proxy?: string
  log?: (msg: string) => void
  /** 主机指纹策略（ui 的 --host-key 透传；缺省读 env / known_hosts） */
  hostKey?: HostKeyPolicy
  /** known_hosts 文件（ui 的 --known-hosts 透传；缺省读 env / ~/.ssh/known_hosts） */
  knownHostsFile?: string
  /** 菜单识别规则；默认读共享 menuHints.jsonc */
  hints?: MenuHints
  /** 注入菜单导航时间参数（测试用短时间） */
  navTiming?: Partial<NavTiming>
  /** 直连等 shell 提示符的超时（默认 8000ms） */
  shellReadyTimeoutMs?: number
  /** 上传覆盖模式覆盖；缺省按 BASTIONSHELL_OVERWRITE（每次上传时解析） */
  overwrite?: OverwriteMode
  /** 直连也强制走 rz（env BASTIONSHELL_DEPLOY_FORCE_RZ=1 等价） */
  forceRz?: boolean
  /** 直连禁用 SFTP（只走 rz；排障/测试用） */
  noSftp?: boolean
  /** 测试注入 */
  connect?: typeof connectProfile
  connectSftp?: typeof openSftp
  env?: NodeJS.ProcessEnv
}

/** 部署执行需要的最小传输接口（`createDeployTransport` 返回它；单测可替身） */
export interface DeployTransport {
  /** 连接档案（已有活连接就复用）；失败抛可读错误 */
  ensureProfile(profile: EngineProfile): Promise<void>
  /** 打开一条「档案 × 主机」会话（直连：等提示符；堡垒机：过菜单落到 shell） */
  openSession(stage: DeployStage, profile: EngineProfile, host: string, info?: { isLastUse?: boolean }): Promise<StageHost>
  /** 回收一条会话（最后一个会话关闭时顺带回收该档案的连接） */
  closeSession(host: StageHost): void
  /** 收尾：关闭所有会话与连接 */
  closeAll(): void
}

interface PoolConn {
  client: Client
  /** connectProfile 预开的第一条 shell 通道（给第一台主机会话用；用掉即清） */
  pendingChannel?: ShellChannel
  closed: boolean
}

interface HostRecord {
  profile: EngineProfile
  session: EngineSession
  tap: SwitchableChannel
  client: Client
  closed: boolean
}

function isTruthyEnv(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? '').trim())
}

export function createDeployTransport(opts: DeployTransportOptions): DeployTransport {
  const env = opts.env ?? process.env
  const log = opts.log ?? (() => undefined)
  const connectFn = opts.connect ?? connectProfile
  const connectSftpFn = opts.connectSftp ?? openSftp
  const hints = opts.hints ?? resolveMenuHints(() => undefined)
  const forceRz = opts.forceRz ?? isTruthyEnv(env.BASTIONSHELL_DEPLOY_FORCE_RZ)
  const noSftp = opts.noSftp ?? isTruthyEnv(env.BASTIONSHELL_DEPLOY_NO_SFTP)

  const hostKey: HostKeyPolicy = opts.hostKey ?? (env.BASTIONSHELL_HOST_KEY === 'off' || env.BASTIONSHELL_HOST_KEY === 'strict' ? env.BASTIONSHELL_HOST_KEY : 'known_hosts')
  const knownHostsFile = (opts.knownHostsFile ?? env.BASTIONSHELL_KNOWN_HOSTS ?? '').trim() || undefined

  const conns = new Map<string, PoolConn>()
  /** profile.name → 还开着的主机会话 */
  const hostsByProfile = new Map<string, Set<HostRecord>>()
  const openHosts = new Set<HostRecord>()

  async function ensureConnection(profile: EngineProfile): Promise<PoolConn> {
    const hit = conns.get(profile.name)
    if (hit && !hit.closed) return hit
    if (hit) conns.delete(profile.name)
    const secret = await opts.secrets(profile.name)
    if (profile.authMethod !== 'key' && !secret) {
      throw new Error(
        `没有获取到档案「${profile.name}」的密码：请在桌面「凭据」里保存该档案密码，或用 --passwords-stdin 提供（部署不会弹窗要密码）`
      )
    }
    const connected = await connectFn(profile, {
      password: secret || undefined,
      proxy: opts.proxy,
      log: (m) => log(`[${profile.name}] ${m}`),
      hostKey,
      knownHostsFile,
      profiles: opts.profiles ?? (profile.jump?.trim() ? loadProfiles() : undefined),
      hopSecret: async (hop) => {
        const s = await opts.secrets(hop.name)
        if (hop.authMethod !== 'key' && !s) {
          throw new Error(
            `没有获取到跳板机「${hop.name}」的密码：请在桌面「凭据」里保存该档案密码，或用 --passwords-stdin 提供（部署不会弹窗要密码）`
          )
        }
        return s || undefined
      }
    })
    const entry: PoolConn = { client: connected.client, pendingChannel: connected.channel, closed: false }
    connected.client.on('close', () => {
      entry.closed = true
    })
    connected.client.on('error', () => {
      entry.closed = true
    })
    conns.set(profile.name, entry)
    log(`[${profile.name}] 连接已建立：${profile.username}@${profile.host}:${profile.port}（${connected.readyMs}ms，${profile.mode === 'direct' ? '直连' : '堡垒机'}）`)
    return entry
  }

  /** 关掉某档案的连接（最后一个会话关闭时） */
  function endConnection(profileName: string): void {
    const c = conns.get(profileName)
    if (!c) return
    conns.delete(profileName)
    c.closed = true
    try {
      c.client.end()
    } catch {
      /* ignore */
    }
    log(`[${profileName}] 连接已回收`)
  }

  async function uploadSftp(
    rec: HostRecord,
    host: string,
    localPaths: string[],
    overwrite: OverwriteMode
  ): Promise<UploadOutcome | null> {
    let handle: Awaited<ReturnType<typeof openSftp>>
    try {
      handle = await connectSftpFn(rec.client)
    } catch (e) {
      // 通道打不开 → 回退 rz（真实业务错误不会走到这里）
      log(`[${rec.profile.name}@${host}] SFTP 通道打不开（${(e as Error).message}）→ 回退 rz`)
      return null
    }
    try {
      // 落点 = 会话当前目录（preCommand 里 cd 过也落对地方；与 rz 的落点一致）
      const cwd = await shellCwd(rec.session, hints)
      let dir: string
      try {
        dir = await resolveRemoteDir(handle.sftp, cwd || undefined)
      } catch (e) {
        return { skipped: [], mode: overwrite, via: 'sftp', error: (e as Error).message }
      }
      const errors: string[] = []
      const sftpSkipped: string[] = []
      for (const one of localPaths) {
        const name = path.basename(one)
        try {
          const r = await putFile(handle.sftp, one, dir, {
            onProgress: (p) => {
              if (p.ratio < 1 && p.total > 0) {
                log(`[${rec.profile.name}@${host}] SFTP 上传 ${name}：${Math.round(p.ratio * 100)}%`)
              }
            }
          })
          if (r.ok) {
            if (r.skipped) sftpSkipped.push(name)
            log(
              `[${rec.profile.name}@${host}] SFTP 上传完成：${r.remotePath}（${r.bytes} 字节${r.skipped ? '，远端同大小文件已存在，未重传' : ''}${r.resumed ? '，断点续传' : ''}）`
            )
          } else {
            errors.push(`${name}：${r.error ?? '未知原因'}`)
          }
        } catch (e) {
          const msg = (e as Error).message
          log(`[${rec.profile.name}@${host}] SFTP 上传失败（${name}）：${msg}`)
          errors.push(`${name}：${msg}`)
        }
      }
      return {
        skipped: [],
        mode: overwrite,
        via: 'sftp',
        ...(sftpSkipped.length ? { sftpSkipped } : {}),
        ...(errors.length ? { error: errors.join('；') } : {})
      }
    } finally {
      handle.close()
    }
  }

  /** 真实 StageHost：EngineSession + SwitchableChannel + 上传（SFTP / rz） */
  function makeHost(stage: DeployStage, profile: EngineProfile, host: string, rec: HostRecord): StageHost {
    const direct = profile.mode === 'direct'
    const tag = `[${profile.name}@${host}]`
    const close = (): void => {
      if (rec.closed) return
      rec.closed = true
      openHosts.delete(rec)
      const set = hostsByProfile.get(profile.name)
      if (set) {
        set.delete(rec)
        if (set.size === 0) {
          hostsByProfile.delete(profile.name)
          endConnection(profile.name)
        }
      }
      try {
        rec.tap.release()
      } catch {
        /* ignore */
      }
      try {
        rec.session.close()
      } catch {
        /* ignore */
      }
    }
    const stageHost: StageHost = {
      host,
      profileName: profile.name,
      direct,
      isAlive: () => !rec.closed && !rec.session.isClosed && !rec.tap.isClosed,
      write: (d) => rec.session.write(d),
      exec: (cmd, o) => rec.session.exec(cmd, o),
      tail: (n) => rec.session.tail(n),
      close,
      upload: async (localPaths, o = {}) => {
        const overwrite = o.overwrite ?? resolveUploadMode(opts.overwrite, env)
        if (direct && !forceRz && !noSftp) {
          const viaSftp = await uploadSftp(rec, host, localPaths, overwrite)
          if (viaSftp) return viaSftp
        }
        // rz：堡垒机唯一通道；直连 SFTP 打不开时回退；forceRz 时直连也走它
        const r = await uploadViaZmodem(rec.tap, rec.session, localPaths, {
          overwrite,
          log: (m) => log(`${tag} ${m}`),
          hints,
          screenTail: () => rec.session.tail(12),
          shellWaitMs: direct ? 5000 : 8000,
          pollMs: 60
        })
        return {
          skipped: r.skipped,
          mode: r.mode,
          via: 'rz',
          ...(r.error ? { error: r.error } : {})
        }
      }
    }
    return stageHost
  }

  return {
    async ensureProfile(profile) {
      await ensureConnection(profile)
    },

    async openSession(stage, profile, host) {
      const conn = await ensureConnection(profile)
      let raw: ShellChannel | undefined
      if (conn.pendingChannel) {
        raw = conn.pendingChannel
        conn.pendingChannel = undefined
      }
      if (!raw) raw = await openShellChannel(conn.client)
      const tap = new SwitchableChannel(raw)
      const session = new EngineSession(`${profile.name}@${host}`, tap, { log: (m) => log(`[${profile.name}@${host}] ${m}`) })
      const rec: HostRecord = { profile, session, tap, client: conn.client, closed: false }
      try {
        if (profile.mode === 'direct') {
          // 直连没有菜单：等 shell 提示符（认不出只记录、继续 —— 与扩展 deployToDirect 一致；
          // 命令仍靠哨兵判定，不会把 banner 当成命令输出）
          const ok = await waitForShellPrompt(session, {
            hints,
            timeoutMs: opts.shellReadyTimeoutMs ?? 8000,
            pollMs: 60
          })
          if (!ok) {
            log(`[${profile.name}@${host}] 没认出 shell 提示符（继续执行，输出里可能混入登录 banner）`)
          } else {
            await disableEcho(session, `[${profile.name}@${host}]`, log)
          }
        } else {
          const nav = await navigateBastion(session, {
            host,
            userChoice: stage.userChoice,
            assetId: stage.assetId,
            assetPolicy: profile.assetPolicy,
            hints,
            timing: opts.navTiming,
            log: (m) => log(`[${profile.name}@${host}] ${m}`)
          })
          if (nav.asset) {
            log(
              `[${profile.name}] 资产选择（${host}）：ID ${nav.asset.id}` +
                (nav.asset.candidate ? ` · ${nav.asset.candidate.name}` : '') +
                `（${nav.asset.candidates.length} 条候选）`
            )
          }
          // 已经落到目标机 shell（navigateBastion 确认过提示符）→ 关回显
          await disableEcho(session, `[${profile.name}@${host}]`, log)
        }
      } catch (e) {
        // 菜单/提示符失败：这条通道没用成 → 关掉；连接留给后面的主机/阶段
        rec.closed = true
        try {
          tap.release()
        } catch {
          /* ignore */
        }
        try {
          session.close()
        } catch {
          /* ignore */
        }
        throw e
      }
      openHosts.add(rec)
      let set = hostsByProfile.get(profile.name)
      if (!set) {
        set = new Set()
        hostsByProfile.set(profile.name, set)
      }
      set.add(rec)
      return makeHost(stage, profile, host, rec)
    },

    closeSession(host) {
      try {
        host.close()
      } catch {
        /* ignore */
      }
    },

    closeAll() {
      for (const rec of [...openHosts]) {
        rec.closed = true
        try {
          rec.tap.release()
        } catch {
          /* ignore */
        }
        try {
          rec.session.close()
        } catch {
          /* ignore */
        }
      }
      openHosts.clear()
      hostsByProfile.clear()
      for (const name of [...conns.keys()]) endConnection(name)
    }
  }
}

/** 导出给单测/工具用：判断这个上传结果是否走了 SFTP */
export function uploadViaOf(u: UploadOutcome): 'sftp' | 'rz' {
  return u.via ?? 'rz'
}
