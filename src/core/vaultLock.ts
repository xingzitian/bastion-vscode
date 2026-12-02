/**
 * 本地 PIN 锁 —— 系统认证不可用时的兜底（Windows 服务器没有 Hello、Mac 没装 helper 都会走到这里）。
 *
 * 存什么：**只存 scrypt 哈希 + 盐**（`~/.bastionshell/vault-lock.json`），不存 PIN 本身，也不存任何密码。
 * 用途：在「查看 / 替换 / 删除凭据」这类动作前要一次本人确认；挡的是"坐到这台电脑前的人"。
 *
 * 它**不是**加密层：密码仍然在系统钥匙串/DPAPI 里，这一层只是门禁。
 * 要"没凭证连文件都解不开"，得走自加密 vault（另一个决定）。
 *
 * 防爆破：失败次数与冷却时间写进同一个文件，重启也算数（不然重启即清零）。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { configDir } from './config'

export const LOCK_FILE = 'vault-lock.json'
/** 验证通过后多久内不再重复问 */
export const UNLOCK_TTL_MS = 5 * 60_000
const MAX_FAILS = 5
const COOLDOWN_MS = 30_000

export interface LockFile {
  version: number
  algo: 'scrypt'
  salt: string
  hash: string
  /** scrypt 参数（写进文件，将来调强了老文件还能验） */
  n: number
  r: number
  p: number
  /** 连续失败次数与冷却截止（时间戳毫秒） */
  fails: number
  lockedUntil: number
  updatedAt: string
}

export function lockFilePath(): string {
  return path.join(configDir(), LOCK_FILE)
}

function scrypt(pin: string, salt: string, n: number, r: number, p: number): Buffer {
  return crypto.scryptSync(pin, Buffer.from(salt, 'base64'), 32, { N: n, r, p, maxmem: 64 * 1024 * 1024 })
}

function readLockFile(): LockFile | undefined {
  try {
    const raw = fs.readFileSync(lockFilePath(), 'utf8')
    const j = JSON.parse(raw) as Partial<LockFile>
    if (!j || typeof j.hash !== 'string' || typeof j.salt !== 'string') return undefined
    return {
      version: 1,
      algo: 'scrypt',
      salt: j.salt,
      hash: j.hash,
      n: typeof j.n === 'number' && j.n > 0 ? j.n : 8192,
      r: typeof j.r === 'number' && j.r > 0 ? j.r : 8,
      p: typeof j.p === 'number' && j.p > 0 ? j.p : 1,
      fails: typeof j.fails === 'number' ? j.fails : 0,
      lockedUntil: typeof j.lockedUntil === 'number' ? j.lockedUntil : 0,
      updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : ''
    }
  } catch {
    return undefined
  }
}

function writeLockFile(f: LockFile): void {
  const file = lockFilePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** 设过 PIN 没有 */
export function hasPin(): boolean {
  return readLockFile() !== undefined
}

/** 设置/重设 PIN（4–64 个字符）。会清掉失败计数。 */
export function setPin(pin: string, now = Date.now()): void {
  const v = (pin ?? '').trim()
  if (v.length < 4) throw new Error('PIN 至少 4 位')
  if (v.length > 64) throw new Error('PIN 太长了（最多 64 位）')
  const salt = crypto.randomBytes(16).toString('base64')
  // N=8192：PIN 只是门禁（不是加密层），够用且解锁快；文件里记了参数，改大也能兼容老文件
  const n = 8192
  const r = 8
  const p = 1
  const hash = scrypt(v, salt, n, r, p).toString('base64')
  writeLockFile({
    version: 1,
    algo: 'scrypt',
    salt,
    hash,
    n,
    r,
    p,
    fails: 0,
    lockedUntil: 0,
    updatedAt: new Date(now).toISOString()
  })
  unlockedUntil = now + UNLOCK_TTL_MS
}

export interface PinCheck {
  ok: boolean
  /** 给用户看的一句话（失败时必有） */
  reason?: string
  /** 还在冷却里：还有多少毫秒 */
  cooldownMs?: number
}

/** 验 PIN（带冷却）。成功会顺手把解锁态延长 TTL。 */
export function verifyPin(pin: string, now = Date.now()): PinCheck {
  const f = readLockFile()
  if (!f) return { ok: false, reason: '本机还没设置 PIN' }
  if (f.lockedUntil > now) {
    return { ok: false, reason: `失败次数太多，请等 ${Math.ceil((f.lockedUntil - now) / 1000)} 秒`, cooldownMs: f.lockedUntil - now }
  }
  const got = scrypt((pin ?? '').trim(), f.salt, f.n, f.r, f.p)
  const want = Buffer.from(f.hash, 'base64')
  const ok = got.length === want.length && crypto.timingSafeEqual(got, want)
  if (ok) {
    if (f.fails !== 0 || f.lockedUntil !== 0) writeLockFile({ ...f, fails: 0, lockedUntil: 0, updatedAt: new Date(now).toISOString() })
    unlockedUntil = now + UNLOCK_TTL_MS
    return { ok: true }
  }
  const fails = f.fails + 1
  const lockedUntil = fails >= MAX_FAILS ? now + COOLDOWN_MS : 0
  writeLockFile({ ...f, fails: lockedUntil ? 0 : fails, lockedUntil, updatedAt: new Date(now).toISOString() })
  if (lockedUntil) return { ok: false, reason: `PIN 错太多次，先等 ${Math.round(COOLDOWN_MS / 1000)} 秒`, cooldownMs: COOLDOWN_MS }
  const left = MAX_FAILS - fails
  return { ok: false, reason: `PIN 不对（还能试 ${left} 次）` }
}

// ── 进程内的"已解锁"记忆（5 分钟）──
let unlockedUntil = 0

/** 最近一次验证是否还在有效期内 */
export function isUnlocked(now = Date.now()): boolean {
  return unlockedUntil > now
}

/** 手动锁上（面板关闭 / 切走窗口时调） */
export function lockNow(): void {
  unlockedUntil = 0
}
