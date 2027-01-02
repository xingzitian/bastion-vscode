/**
 * 云同步（CLI / 桌面后端）：SFTP / SSH 服务器 provider（纯 Node，无 vscode）。
 *
 * 复用 `engine/connect.connectSshClient`（支持密钥/口令/密码/SSH agent/代理/known_hosts/多跳跳板链）
 * 与 `engine/sftp.openSftp`；只支持 `mode === 'direct'` 的直连档案（允许带 `jump` 跳板）。
 * 结束时务必调用 `await remote.end()`，关闭 SFTP 通道并回收本次新建的 SSH 连接（含跳板链）。
 */

import * as path from 'node:path'
import type { Client, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import {
  SYNC_BACKUP_DIR,
  SYNC_DEPLOY_DIR,
  SYNC_ROOT_FILES,
  SYNC_SETTINGS_FILE,
  SYNC_TOP_LEVEL_FILES,
  isSyncRelPath,
  type CloudRemote
} from '../core/cloudSync'
import { connectSshClient, type ConnectOptions } from './connect'
import type { HostKeyPolicy } from './knownHosts'
import { loadProfiles, type EngineProfile } from './profiles'

export interface EngineSftpRemoteOptions {
  /** 档案名（或别名） */
  profile: string
  /** 远端同步根目录（绝对路径；`~` 展开为 `/home/<username>`；留空 = `/home/<username>/bastion-sync`） */
  remoteDir?: string
  /** 全部连接档案（缺省现读 profiles.jsonc） */
  profiles?: readonly EngineProfile[]
  /** 取档案（含跳板机）密码 / 私钥口令 */
  secrets?: (profileName: string, hop?: EngineProfile) => Promise<string | undefined> | string | undefined
  /** CLI `--proxy`（本地 SSH 代理） */
  proxy?: string
  /** 主机指纹策略（默认 known_hosts） */
  hostKey?: HostKeyPolicy
  /** known_hosts 文件路径 */
  knownHostsFile?: string
  /** 是否在 list() 中包含 settings.json（CLI/桌面默认 false，避免误删扩展的 VS Code 设置） */
  includeSettings?: boolean
  log?: (msg: string) => void
  /** 测试注入：替换真实 SSH 连接与 SFTP 打开 */
  connectClient?: (profile: EngineProfile, opts: ConnectOptions) => Promise<{ client: Client }>
  openSftpFn?: (client: Client) => Promise<SFTPWrapper>
}

export interface EngineSftpCloudRemote extends CloudRemote {
  readonly remoteDir: string
  readonly profileName: string
  end(): Promise<void>
}

const SFTP_OP_TIMEOUT_MS = 30_000
const SFTP_OPEN_TIMEOUT_MS = 20_000

function defaultOpenSftp(client: Client): Promise<SFTPWrapper> {
  return withTimeout(
    new Promise<SFTPWrapper>((resolve, reject) => {
      try {
        client.sftp((err, s) => {
          if (err || !s) reject(err ?? new Error('服务端未返回 SFTP 通道'))
          else resolve(s)
        })
      } catch (e) {
        reject(e as Error)
      }
    }),
    SFTP_OPEN_TIMEOUT_MS,
    '打开 SFTP 子系统'
  )
}

/** 档案默认远端目录：`/home/<username>/bastion-sync` */
export function defaultEngineRemoteDir(profile: Pick<EngineProfile, 'username'>): string {
  return `/home/${profile.username}/bastion-sync`
}

/** 展开并规范化远端目录（与扩展 `src/cloudSync/sftp.ts` 同语义） */
export function normalizeEngineRemoteDir(
  raw: string | undefined,
  username: string,
  fallback = defaultEngineRemoteDir({ username })
): string {
  let s = (raw ?? '').trim().replace(/\\/g, '/')
  if (!s) return fallback
  const home = `/home/${username}`
  if (s === '~') s = home
  else if (s.startsWith('~/')) s = home + s.slice(1)
  else if (s.startsWith('~')) throw new Error('远端目录不支持 ~用户名 写法；请用绝对路径（或 ~/ 开头）')
  if (!s.startsWith('/')) throw new Error('远端目录必须是绝对路径（以 / 开头），例如 /home/你的用户名/bastion-sync')
  s = s.replace(/\/+/g, '/')
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return s || '/'
}

function isNoSuchFile(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | undefined
  const code = err?.code
  const msg = typeof err?.message === 'string' ? err.message : ''
  return code === 2 || code === 'ENOENT' || code === 'SSH_FX_NO_SUCH_FILE' || /no such file|not exist/i.test(msg)
}

function isPermissionDenied(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | undefined
  const code = err?.code
  const msg = typeof err?.message === 'string' ? err.message : ''
  return code === 3 || code === 'EACCES' || /permission denied/i.test(msg)
}

function rawMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e ?? '未知错误')
}

export function friendlyEngineSftpError(
  e: unknown,
  profile: Pick<EngineProfile, 'name' | 'username' | 'host' | 'port'>,
  action = '操作'
): string {
  const raw = rawMessage(e)
  const lower = raw.toLowerCase()
  const target = `${profile.host}:${profile.port}`
  let hint: string
  if (
    /all configured authentication methods failed|no supported authentication|authentication failed|privatekey|private key|passphrase|encrypted private key|需要一次密码/.test(
      lower
    )
  ) {
    hint = `认证失败（${profile.username}@${target}）：请检查档案「${profile.name}」的密码/私钥路径/私钥口令或系统 SSH agent`
  } else if (/econnrefused|connection refused/.test(lower)) {
    hint = `无法连接到 ${target}：连接被拒绝（请检查档案的主机/端口是否正确、sshd 是否在运行）`
  } else if (/etimedout|timed out|timeout/.test(lower)) {
    hint = `连接 ${target} 超时：请检查网络/防火墙/端口，或跳板机是否可用`
  } else if (/enotfound|getaddrinfo|eai_again|unknown host/.test(lower)) {
    hint = `无法解析主机 ${profile.host}：请检查档案的主机名`
  } else if (isPermissionDenied(e) || /permission denied|access denied/.test(lower)) {
    hint = `远端目录权限不足：请检查档案用户「${profile.username}」对同步目录的读写权限`
  } else if (isNoSuchFile(e)) {
    hint = `远端路径不存在：请检查同步目录/父目录是否存在`
  } else {
    hint = `SFTP ${action}失败`
  }
  return `SFTP ${action}失败：${hint}${raw && !hint.includes(raw) ? `（${raw}）` : ''}`
}

/** 按 name 或 alias 查找直连档案（允许带 jump 跳板） */
export function resolveEngineSftpProfile(profiles: readonly EngineProfile[], nameOrAlias: string): EngineProfile {
  const want = (nameOrAlias ?? '').trim()
  if (!want) throw new Error('未指定连接档案（请选择要用于 SFTP 同步的直连档案）')
  const lower = want.toLowerCase()
  const profile =
    profiles.find((p) => p.name === want) ??
    profiles.find((p) => p.name.toLowerCase() === lower) ??
    profiles.find((p) => (p.aliases ?? []).some((a) => a.toLowerCase() === lower))
  if (!profile) {
    throw new Error(`找不到连接档案「${want}」：请先在 profiles.jsonc 配置该直连档案`)
  }
  if (profile.mode !== 'direct') {
    throw new Error(
      `档案「${profile.name}」是堡垒机模式（mode=bastion）；SFTP 同步只支持直连档案（mode=direct，可带 jump 跳板机）`
    )
  }
  return profile
}

function call<T>(fn: (cb: (err?: Error | null, res?: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((err, res) => {
      if (err) reject(err)
      else resolve(res as T)
    })
  })
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}超时（${Math.round(ms / 1000)} 秒）`)), ms)
    timer.unref?.()
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}

function isDirEntry(e: FileEntryWithStats): boolean {
  try {
    return typeof e.attrs?.isDirectory === 'function' ? e.attrs.isDirectory() : false
  } catch {
    return false
  }
}

export function createEngineSftpRemote(opts: EngineSftpRemoteOptions): EngineSftpCloudRemote {
  const allProfiles = opts.profiles ?? loadProfiles()
  const profile = resolveEngineSftpProfile(allProfiles, opts.profile)
  const remoteDir = normalizeEngineRemoteDir(opts.remoteDir, profile.username)
  const log = opts.log ?? (() => undefined)
  const includeSettings = opts.includeSettings === true
  const connectClient = opts.connectClient ?? connectSshClient
  const openSftpFn = opts.openSftpFn ?? defaultOpenSftp

  let client: Client | undefined
  let sftp: SFTPWrapper | undefined
  let opening: Promise<SFTPWrapper> | undefined
  let ended = false

  const fail = (e: unknown, action: string): Error => new Error(friendlyEngineSftpError(e, profile, action))

  async function doOpen(): Promise<SFTPWrapper> {
    let secret: string | undefined
    try {
      secret = opts.secrets ? (await opts.secrets(profile.name, profile)) || undefined : undefined
    } catch (e) {
      throw fail(e, '取凭据')
    }
    let connected: { client: Client }
    try {
      connected = await connectClient(profile, {
        password: secret,
        proxy: opts.proxy,
        hostKey: opts.hostKey ?? 'known_hosts',
        knownHostsFile: opts.knownHostsFile,
        profiles: allProfiles,
        hopSecret: async (hop) => (opts.secrets ? (await opts.secrets(hop.name, hop)) || undefined : undefined),
        log
      })
    } catch (e) {
      throw fail(e, '连接')
    }
    client = connected.client
    try {
      sftp = await openSftpFn(client)
      log(`SFTP 云同步已连接：${profile.name}（${profile.username}@${profile.host}:${profile.port}）→ ${remoteDir}`)
      return sftp
    } catch (e) {
      try {
        client.end()
      } catch {
        /* ignore */
      }
      client = undefined
      throw fail(e, '打开子系统')
    }
  }

  async function open(): Promise<SFTPWrapper> {
    if (ended) throw new Error('SFTP 连接已关闭')
    if (sftp) return sftp
    if (!opening) {
      opening = doOpen().then(
        (s) => {
          opening = undefined
          return s
        },
        (e) => {
          opening = undefined
          throw e
        }
      )
    }
    return await opening
  }

  function fullPath(rel: string): string {
    return remoteDir === '/' ? `/${rel}` : `${remoteDir}/${rel}`
  }

  async function readdirSafe(dir: string, action: string): Promise<FileEntryWithStats[] | null> {
    const s = await open()
    try {
      const list = await withTimeout(call<FileEntryWithStats[]>((cb) => s.readdir(dir, cb)), SFTP_OP_TIMEOUT_MS, action)
      return list ?? []
    } catch (e) {
      if (isNoSuchFile(e)) return null
      throw fail(e, action)
    }
  }

  async function mkdirp(s: SFTPWrapper, dir: string): Promise<void> {
    const abs = dir.startsWith('/')
    const parts = dir.split('/').filter((p) => p.length > 0)
    let cur = ''
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : abs ? `/${part}` : part
      try {
        await withTimeout(call<void>((cb) => s.mkdir(cur, cb)), SFTP_OP_TIMEOUT_MS, `创建远端目录 ${cur}`)
      } catch (e) {
        try {
          const st = await withTimeout(call<Stats>((cb) => s.stat(cur, cb)), SFTP_OP_TIMEOUT_MS, `查看远端目录 ${cur}`)
          if (st && typeof st.isDirectory === 'function' && st.isDirectory()) continue
        } catch {
          /* ignore */
        }
        throw e
      }
    }
  }

  async function writeAtomic(target: string, data: Buffer, action: string): Promise<void> {
    const s = await open()
    const parent = path.posix.dirname(target)
    await mkdirp(s, parent).catch((e) => {
      throw fail(e, action)
    })
    const tmp = path.posix.join(
      parent,
      `.${path.posix.basename(target)}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    )
    try {
      await withTimeout(call<void>((cb) => s.writeFile(tmp, data, cb)), SFTP_OP_TIMEOUT_MS, action)
    } catch (e) {
      try {
        await call<void>((cb) => s.unlink(tmp, cb))
      } catch {
        /* ignore */
      }
      throw fail(e, action)
    }
    try {
      await withTimeout(call<void>((cb) => s.rename(tmp, target, cb)), SFTP_OP_TIMEOUT_MS, action)
    } catch (first) {
      try {
        await withTimeout(call<void>((cb) => s.unlink(target, cb)), SFTP_OP_TIMEOUT_MS, action)
      } catch (e) {
        if (!isNoSuchFile(e)) {
          /* continue to retry rename */
        }
      }
      try {
        await withTimeout(call<void>((cb) => s.rename(tmp, target, cb)), SFTP_OP_TIMEOUT_MS, action)
      } catch (second) {
        try {
          await call<void>((cb) => s.unlink(tmp, cb))
        } catch {
          /* ignore */
        }
        throw fail(second ?? first, action)
      }
    }
  }

  return {
    remoteDir,
    profileName: profile.name,

    async list(): Promise<Record<string, Buffer>> {
      const out: Record<string, Buffer> = {}
      const entries = await readdirSafe(remoteDir, '读取远端目录')
      if (entries === null) return out
      const s = await open()
      const roots = new Set<string>(includeSettings ? SYNC_TOP_LEVEL_FILES : SYNC_ROOT_FILES)
      for (const e of entries) {
        if (!e || typeof e.filename !== 'string') continue
        if (isDirEntry(e)) continue
        if (!roots.has(e.filename)) continue
        try {
          const data = await withTimeout(
            call<Buffer>((cb) => s.readFile(fullPath(e.filename), cb)),
            SFTP_OP_TIMEOUT_MS,
            `读取远端文件 ${e.filename}`
          )
          out[e.filename] = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string)
        } catch (err) {
          throw fail(err, `读取远端文件 ${e.filename}`)
        }
      }
      const deployDir = fullPath(SYNC_DEPLOY_DIR)
      const tasks = await readdirSafe(deployDir, '读取远端 deploy-tasks 目录')
      if (tasks) {
        for (const e of tasks) {
          if (!e || typeof e.filename !== 'string') continue
          if (isDirEntry(e)) continue
          const rel = `${SYNC_DEPLOY_DIR}/${e.filename}`
          if (!isSyncRelPath(rel)) continue
          try {
            const data = await withTimeout(
              call<Buffer>((cb) => s.readFile(fullPath(rel), cb)),
              SFTP_OP_TIMEOUT_MS,
              `读取远端文件 ${rel}`
            )
            out[rel] = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string)
          } catch (err) {
            throw fail(err, `读取远端文件 ${rel}`)
          }
        }
      }
      return out
    },

    async put(relPath: string, data: Buffer): Promise<void> {
      if (!isSyncRelPath(relPath) || (!includeSettings && relPath === SYNC_SETTINGS_FILE)) {
        throw new Error(`拒绝写入非白名单的远端文件：${relPath}`)
      }
      await writeAtomic(fullPath(relPath), data, `写入远端文件 ${relPath}`)
    },

    async del(relPath: string): Promise<void> {
      if (!isSyncRelPath(relPath) || (!includeSettings && relPath === SYNC_SETTINGS_FILE)) {
        throw new Error(`拒绝删除非白名单的远端文件：${relPath}`)
      }
      const s = await open()
      try {
        await withTimeout(call<void>((cb) => s.unlink(fullPath(relPath), cb)), SFTP_OP_TIMEOUT_MS, `删除远端文件 ${relPath}`)
      } catch (e) {
        if (isNoSuchFile(e)) return
        throw fail(e, `删除远端文件 ${relPath}`)
      }
    },

    async putBackup(relPath: string, data: Buffer, stamp: string): Promise<void> {
      if (!isSyncRelPath(relPath) || (!includeSettings && relPath === SYNC_SETTINGS_FILE)) {
        throw new Error(`拒绝备份非白名单的远端文件：${relPath}`)
      }
      if (!/^[A-Za-z0-9._-]+$/.test(stamp) || stamp === '.' || stamp === '..') throw new Error(`非法备份戳：${stamp}`)
      const target = path.posix.join(remoteDir, SYNC_BACKUP_DIR, stamp, ...relPath.split('/'))
      await writeAtomic(target, data, `备份远端文件 ${relPath}`)
    },

    async end(): Promise<void> {
      if (ended) return
      ended = true
      const s = sftp
      sftp = undefined
      if (s) {
        try {
          s.end()
        } catch {
          /* ignore */
        }
      }
      const c = client
      client = undefined
      if (c) {
        try {
          c.end()
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export async function probeEngineSftpConnection(opts: EngineSftpRemoteOptions): Promise<{ ok: boolean; message: string }> {
  let remote: EngineSftpCloudRemote | undefined
  try {
    remote = createEngineSftpRemote(opts)
    const files = await remote.list()
    return {
      ok: true,
      message: `SFTP 连接正常：${remote.profileName}，远端目录 ${remote.remoteDir}（已有 ${Object.keys(files).length} 个同步文件）`
    }
  } catch (e) {
    return { ok: false, message: rawMessage(e) }
  } finally {
    if (remote) {
      try {
        await remote.end()
      } catch {
        /* ignore */
      }
    }
  }
}
