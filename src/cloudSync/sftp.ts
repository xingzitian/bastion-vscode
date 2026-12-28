/**
 * 云同步：SFTP / SSH 服务器 provider。
 *
 * 直接复用现有连接能力：`getProfiles(ctx)` 找档案 → `ensureConnection(profile)`（复用凭据/agent/代理/
 * 跳板/MFA 现有逻辑）→ `conn.rawClient.sftp()` 开一条 SFTP 子系统通道，用完 `end()`。
 *
 * 只支持 `mode === 'direct'` 的直连档案（允许带 `jump` 跳板）。密码/私钥/口令/agent/跳板凭据全部走
 * 现有档案机制，不在云同步配置里另存任何东西。
 *
 * 结束时：SFTP 通道关掉；**如果这条 SSH 连接是本次同步新建的**（开始前连接池里没有这个档案的活连接），
 * 用 `dropPooledConnection` 从池里摘掉并关闭，避免同步完残留连接；池里已有（例如用户开着终端）则不动它。
 */

import * as path from 'path'
import * as vscode from 'vscode'
import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import {
  SYNC_BACKUP_DIR,
  SYNC_DEPLOY_DIR,
  SYNC_TOP_LEVEL_FILES,
  type CloudRemote
} from '../core/cloudSync'
import { getProfiles, type ConnectionProfile } from '../profiles'
import { dropPooledConnection, ensureConnection, hasPooledConnection } from '../sessions'
import { log } from '../log'
import { isSyncRelPath } from './local'

export interface SftpRemoteConfig {
  /** 档案名（或别名） */
  profile: string
  /** 远端同步根目录（绝对路径；`~` 会展开为 `/home/<档案 username>/`）；留空 = `/home/<username>/bastion-sync` */
  remoteDir?: string
}

export interface SftpCloudRemote extends CloudRemote {
  /** 实际使用的远端根目录（规范化后的绝对路径） */
  readonly remoteDir: string
  readonly profileName: string
  /** 关闭 SFTP 通道；若 SSH 连接是本次新建的，一并释放（幂等） */
  end(): Promise<void>
}

const SFTP_OP_TIMEOUT_MS = 30000
const SFTP_OPEN_TIMEOUT_MS = 20000

// ───────────────────────── 纯辅助（可单测） ─────────────────────────

/** 档案默认远端目录：`/home/<username>/bastion-sync` */
export function defaultRemoteDir(profile: Pick<ConnectionProfile, 'username'>): string {
  return `/home/${profile.username}/bastion-sync`
}

/**
 * 展开/规范化远端目录：
 *  - 空/只有空白 → 默认 `/home/<username>/bastion-sync`
 *  - `~` / `~/xxx` → `/home/<username>` / `/home/<username>/xxx`
 *  - 必须是绝对路径（`/` 开头）；相对路径抛可读错误
 *  - 去掉末尾多余的 `/`（根 `/` 保留）
 */
export function normalizeRemoteDir(raw: string | undefined, username: string, fallback = defaultRemoteDir({ username })): string {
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

/** 把 SSH/SFTP 的原始错误翻成可读中文（保留原始信息便于排查） */
export function friendlySftpError(e: unknown, profile: Pick<ConnectionProfile, 'name' | 'username' | 'host' | 'port'>, action = '操作'): string {
  const raw = rawMessage(e)
  const lower = raw.toLowerCase()
  const target = `${profile.host}:${profile.port}`
  let hint: string
  if (/all configured authentication methods failed|no supported authentication|authentication methods failed|authentication failed|privatekey|private key|passphrase|parse privatekey|encrypted private key/.test(lower)) {
    hint = `认证失败（${profile.username}@${target}）：请检查档案「${profile.name}」的密码/私钥路径/私钥口令（key 认证需要私钥文件可读，或系统 SSH agent 可用）`
  } else if (/econnrefused|connection refused/.test(lower)) {
    hint = `无法连接到 ${target}：连接被拒绝（请检查档案的主机/端口是否正确、sshd 是否在运行）`
  } else if (/etimedout|timed out|timeout|timed out while waiting/.test(lower)) {
    hint = `连接 ${target} 超时：请检查网络/防火墙/端口，或跳板机是否可用`
  } else if (/enotfound|getaddrinfo|eai_again|unknown host/.test(lower)) {
    hint = `无法解析主机 ${profile.host}：请检查档案的主机名`
  } else if (/econnreset|connection lost|not connected|no response from server|channel closed|连接被远端关闭/.test(lower)) {
    hint = `与 ${target} 的连接中断：${raw}`
  } else if (isPermissionDenied(e) || /permission denied|access denied/.test(lower)) {
    hint = `远端目录权限不足：请检查档案用户「${profile.username}」对同步目录的读写权限`
  } else if (isNoSuchFile(e)) {
    hint = `远端路径不存在：请检查同步目录/父目录是否存在`
  } else {
    hint = `SFTP ${action}失败`
  }
  return `SFTP ${action}失败：${hint}${raw && !hint.includes(raw) ? `（${raw}）` : ''}`
}

/** 按 name 或 alias 找档案；要求直连（`mode === 'direct'`，可带 jump） */
export function resolveSftpProfile(ctx: vscode.ExtensionContext, nameOrAlias: string): ConnectionProfile {
  const want = (nameOrAlias ?? '').trim()
  if (!want) throw new Error('未指定连接档案（请选择要用于 SFTP 同步的直连档案）')
  const profiles = getProfiles(ctx)
  const profile = profiles.find((p) => p.name === want) ?? profiles.find((p) => Array.isArray(p.aliases) && p.aliases.includes(want))
  if (!profile) {
    throw new Error(`找不到连接档案「${want}」：请先在侧边栏新建该直连档案（SFTP 同步复用现有档案的密码/私钥/代理/跳板）`)
  }
  if (profile.mode !== 'direct') {
    throw new Error(
      `档案「${profile.name}」是堡垒机模式（mode=bastion）；SFTP 同步只支持直连档案（mode=direct，可带 jump 跳板机）。` +
        `请另建一个 mode=direct 的档案指向这台服务器（或给现有档案设置 jump 跳板机）`
    )
  }
  return profile
}

// ───────────────────────── ssh2 调用小工具 ─────────────────────────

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

// ───────────────────────── provider ─────────────────────────

/**
 * 创建 SFTP 远端 provider（惰性连接：第一次 list/put/del 才 ensureConnection）。
 * 结束务必 `await remote.end()`（runMethodSync 的 finally 会调）。
 */
export function createSftpRemote(ctx: vscode.ExtensionContext, cfg: SftpRemoteConfig): SftpCloudRemote {
  const profile = resolveSftpProfile(ctx, cfg.profile)
  const remoteDir = normalizeRemoteDir(cfg.remoteDir, profile.username)
  let sftp: SFTPWrapper | undefined
  let opening: Promise<SFTPWrapper> | undefined
  /** 这条 SSH 连接是不是本次新建的（结束时需要释放） */
  let createdByUs = false
  let ended = false

  const fail = (e: unknown, action: string): Error => new Error(friendlySftpError(e, profile, action))

  async function releaseIfOurs(force = false): Promise<void> {
    if (!(createdByUs || force)) return
    createdByUs = false
    try {
      dropPooledConnection(profile)
    } catch (e) {
      log(`释放 SFTP 临时连接失败（${profile.name}）：${rawMessage(e)}`)
    }
  }

  async function doOpen(): Promise<SFTPWrapper> {
    // 先记下连接池现状：之前没有 → 这次 ensureConnection 新建的连接用完后要释放
    const existedBefore = hasPooledConnection(profile)
    let conn: Awaited<ReturnType<typeof ensureConnection>>
    try {
      conn = await ensureConnection(profile)
    } catch (e) {
      throw fail(e, '连接')
    }
    if (!conn) {
      throw new Error(
        `无法建立到「${profile.name}」（${profile.username}@${profile.host}:${profile.port}）的连接：已取消凭据/MFA 输入，或跳板链配置有误`
      )
    }
    if (!existedBefore) createdByUs = true
    try {
      await conn.waitReady()
    } catch (e) {
      // 新建的连接认证/握手失败：清掉，别在池里留一条坏连接（用户终端还在用则 forget 只摘池不关）
      await releaseIfOurs(conn.channelCount === 0)
      throw fail(e, '连接')
    }
    if (!conn.isAlive) {
      await releaseIfOurs(conn.channelCount === 0)
      throw new Error(`SFTP 连接失败：到 ${profile.host}:${profile.port} 的连接已断开（请重试；若反复失败请检查档案与网络）`)
    }
    try {
      const opened = await withTimeout(
        new Promise<SFTPWrapper>((resolve, reject) => {
          try {
            conn!.rawClient.sftp((err, s) => {
              if (err || !s) reject(err ?? new Error('服务端未返回 SFTP 通道'))
              else resolve(s as SFTPWrapper)
            })
          } catch (e) {
            reject(e as Error)
          }
        }),
        SFTP_OPEN_TIMEOUT_MS,
        '打开 SFTP 子系统'
      )
      createdByUs = createdByUs || !existedBefore
      return opened
    } catch (e) {
      await releaseIfOurs(conn.channelCount === 0)
      const msg = rawMessage(e)
      const hint = /subsystem|sftp/i.test(msg) ? '服务端可能未启用 SFTP 子系统，或档案用户没有登录 shell' : ''
      throw new Error(
        `SFTP 打开失败（${profile.username}@${profile.host}:${profile.port}）：${hint}${msg}${hint ? '' : ''}`
      )
    }
  }

  async function open(): Promise<SFTPWrapper> {
    if (ended) throw new Error('SFTP 连接已关闭')
    if (sftp) return sftp
    if (!opening) {
      opening = doOpen().then(
        (s) => {
          sftp = s
          opening = undefined
          log(`SFTP 已连接：${profile.name}（${profile.username}@${profile.host}:${profile.port}），远端目录 ${remoteDir}${createdByUs ? '（临时连接，结束后释放）' : '（复用已有连接）'}`)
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
        // 已存在？用 stat 确认是目录就继续；否则把原始错误抛出去
        try {
          const st = await withTimeout(call<Stats>((cb) => s.stat(cur, cb)), SFTP_OP_TIMEOUT_MS, `查看远端目录 ${cur}`)
          if (st && typeof st.isDirectory === 'function' && st.isDirectory()) continue
        } catch {
          /* stat 也失败 → 用 mkdir 的原始错误报 */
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
    const tmp = path.posix.join(parent, `.${path.posix.basename(target)}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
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
      // 某些服务端 rename 不覆盖已存在目标：先删目标再 rename（旧内容已由引擎 putBackup 备份）
      try {
        await withTimeout(call<void>((cb) => s.unlink(target, cb)), SFTP_OP_TIMEOUT_MS, action)
      } catch (e) {
        if (!isNoSuchFile(e)) {
          /* 删不掉目标就继续试 rename，让下面的错误带出真实原因 */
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

  const remote: SftpCloudRemote = {
    remoteDir,
    profileName: profile.name,

    async list(): Promise<Record<string, Buffer>> {
      const out: Record<string, Buffer> = {}
      const entries = await readdirSafe(remoteDir, '读取远端目录')
      if (entries === null) return out // 远端目录还不存在 → 空（首次上传会建）
      const s = await open()
      // 根白名单 = 6 个 jsonc + 虚拟文件 settings.json（settings.json 在远端是真实文件，readdir 能看到）
      const roots = new Set<string>(SYNC_TOP_LEVEL_FILES)
      for (const e of entries) {
        if (!e || typeof e.filename !== 'string') continue
        if (isDirEntry(e)) continue
        if (!roots.has(e.filename)) continue
        try {
          const data = await withTimeout(call<Buffer>((cb) => s.readFile(fullPath(e.filename), cb)), SFTP_OP_TIMEOUT_MS, '读取远端文件')
          out[e.filename] = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string)
        } catch (err) {
          throw fail(err, `读取远端文件 ${e.filename}`)
        }
      }
      // deploy-tasks/*.json(c)（只一层，忽略 backup/ 与其它目录）
      const deployDir = fullPath(SYNC_DEPLOY_DIR)
      const tasks = await readdirSafe(deployDir, '读取远端 deploy-tasks 目录')
      if (tasks) {
        for (const e of tasks) {
          if (!e || typeof e.filename !== 'string') continue
          if (isDirEntry(e)) continue
          const rel = `${SYNC_DEPLOY_DIR}/${e.filename}`
          if (!isSyncRelPath(rel)) continue
          try {
            const data = await withTimeout(call<Buffer>((cb) => s.readFile(fullPath(rel), cb)), SFTP_OP_TIMEOUT_MS, '读取远端文件')
            out[rel] = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string)
          } catch (err) {
            throw fail(err, `读取远端文件 ${rel}`)
          }
        }
      }
      return out
    },

    async put(relPath: string, data: Buffer): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝写入非白名单的远端文件：${relPath}`)
      await writeAtomic(fullPath(relPath), data, `写入远端文件 ${relPath}`)
    },

    async del(relPath: string): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝删除非白名单的远端文件：${relPath}`)
      const s = await open()
      try {
        await withTimeout(call<void>((cb) => s.unlink(fullPath(relPath), cb)), SFTP_OP_TIMEOUT_MS, `删除远端文件 ${relPath}`)
      } catch (e) {
        if (isNoSuchFile(e)) return
        throw fail(e, `删除远端文件 ${relPath}`)
      }
    },

    async putBackup(relPath: string, data: Buffer, stamp: string): Promise<void> {
      if (!isSyncRelPath(relPath)) throw new Error(`拒绝备份非白名单的远端文件：${relPath}`)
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
      await releaseIfOurs()
    }
  }
  return remote
}

export interface SftpProbeResult {
  ok: boolean
  message: string
}

/** 探测 SFTP 连接 + 远端目录可读（首次上传会创建目录；不存在不算失败）；结束一定收尾 */
export async function probeSftpConnection(ctx: vscode.ExtensionContext, cfg: SftpRemoteConfig): Promise<SftpProbeResult> {
  let remote: SftpCloudRemote | undefined
  try {
    remote = createSftpRemote(ctx, cfg)
    const files = await remote.list()
    return { ok: true, message: `SFTP 连接正常：${remote.profileName}，远端目录 ${remote.remoteDir}（已有 ${Object.keys(files).length} 个同步文件）` }
  } catch (e) {
    return { ok: false, message: rawMessage(e) }
  } finally {
    if (remote) {
      try {
        await remote.end()
      } catch (e) {
        log(`结束 SFTP 探测连接失败：${rawMessage(e)}`)
      }
    }
  }
}
