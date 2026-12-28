/**
 * 云同步核心的小工具：sha256、stamp、错误文案、XML 反转义、路径/前缀规范化。
 * 纯 Node，无 vscode。
 */
import * as crypto from 'node:crypto'
import { SYNC_REMOTE_ROOT } from './types'

/** Buffer / 字符串的 sha256（小写 hex） */
export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

/** 把任意异常转成可读 message */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  if (typeof e === 'string') return e
  try {
    return JSON.stringify(e)
  } catch {
    return String(e)
  }
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 本地时间 `YYYYMMDD-HHmmss`（备份 stamp 格式） */
export function formatStamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 校验 stamp 可安全用作单段目录名（防路径穿越）；不合法直接抛可读错误 */
export function assertSafeStamp(stamp: string): void {
  if (typeof stamp !== 'string' || !stamp) throw new Error('备份时间戳不能为空')
  if (stamp.length > 80 || stamp === '.' || stamp === '..' || stamp.includes('..')) {
    throw new Error(`备份时间戳不合法：${stamp}`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stamp)) {
    throw new Error(`备份时间戳不合法：${stamp}（只能包含字母/数字/.-_，且不能含路径分隔符）`)
  }
}

// 自动生成的 stamp：同一进程内同一秒重复使用 → 自动加 -2 / -3 …（显式传入的 stamp 原样使用，由调用方负责去重）
const autoStampUse = new Map<string, number>()

/**
 * 生成备份 stamp：
 * - 显式传入 `requested`：校验后原样返回（调用方负责不覆盖已有备份；engine 的 `opts.stamp` 语义）；
 * - 不传：取本地时间 `YYYYMMDD-HHmmss`，同一进程内同一秒重复调用自动变成 `<base>-2`、`<base>-3`…
 */
export function nextBackupStamp(requested?: string, now: Date = new Date()): string {
  const explicit = (requested ?? '').trim()
  if (explicit) {
    assertSafeStamp(explicit)
    return explicit
  }
  const base = formatStamp(now)
  const n = (autoStampUse.get(base) ?? 0) + 1
  autoStampUse.set(base, n)
  return n === 1 ? base : `${base}-${n}`
}

/** 只用于测试：重置自动 stamp 计数（不影响显式 stamp） */
export function __resetAutoStampForTest(): void {
  autoStampUse.clear()
}

/** XML 文本反转义（&amp; &lt; &gt; &quot; &apos; &#NN; &#xHH;） */
export function xmlUnescape(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, ent: string) => {
    switch (ent) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const code = ent.startsWith('#x') || ent.startsWith('#X') ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code)
          } catch {
            return m
          }
        }
        return m
      }
    }
  })
}

/** decodeURIComponent 的容错版本（坏转义按原文返回，不抛） */
export function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** S3 prefix 规范化：去首尾 `/` 与空白；空 = 默认 `bastion-sync` */
export function normalizeS3Prefix(prefix?: string): string {
  const raw = (prefix ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '')
  return raw || SYNC_REMOTE_ROOT
}

/** S3 endpoint 规范化：去首尾空白与尾部 `/` */
export function normalizeS3Endpoint(endpoint?: string): string {
  return (endpoint ?? '').trim().replace(/\/+$/, '')
}

/** SFTP 远端目录规范化：去空白；去掉尾部 `/`（根 `/` 保留） */
export function normalizeRemoteDir(dir?: string): string {
  let s = (dir ?? '').trim()
  if (!s) return ''
  if (s === '/') return '/'
  s = s.replace(/\/+$/, '')
  return s || '/'
}
