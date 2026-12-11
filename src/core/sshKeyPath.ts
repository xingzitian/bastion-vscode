/**
 * 判断"用户给的是不是公钥"（纯逻辑）。
 *
 * 为什么需要：1Password / OpenSSH 的 agent 用户常常把 `xxx.pub` 填进「私钥路径」，
 * 而我们傻乎乎地把它当私钥喂给 ssh2 —— 报的是
 * `privateKey value does not contain a (valid) private key`，
 * 完全看不出"你填错文件了"。更常见的是：他们本来**不该填**（agent 模式就是留空）。
 */

/** 路径看起来是公钥（.pub，或 known_hosts 那种） */
export function isPublicKeyPath(p: string | undefined): boolean {
  const v = (p ?? '').trim().toLowerCase()
  if (!v) return false
  return v.endsWith('.pub') || v.endsWith('.pub.txt')
}

/** 内容看起来是 OpenSSH 公钥（`ssh-ed25519 AAAA… comment` / `ssh-rsa AAAA…` / ecdsa-*） */
export function looksLikePublicKey(data: string | Buffer): boolean {
  const head = Buffer.isBuffer(data) ? data.subarray(0, 64).toString('utf8') : String(data).slice(0, 64)
  return /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-[a-z0-9-]+|sk-(ssh-ed25519|ecdsa-sha2-[a-z0-9-]+)@openssh\.com)\s+AAAA/.test(
    head.trim()
  )
}

/**
 * 这个"私钥路径"该怎么用：
 *   - 空 → 交给 agent
 *   - 公钥（后缀或内容）→ **不能当私钥**，交给 agent，并告诉用户为什么
 *   - 真的私钥 → 读文件
 */
export function classifyKeyPath(
  keyPath: string | undefined,
  readHead?: (p: string) => string | undefined
): { kind: 'none' } | { kind: 'public'; path: string } | { kind: 'private'; path: string } {
  const p = (keyPath ?? '').trim()
  if (!p) return { kind: 'none' }
  if (isPublicKeyPath(p)) return { kind: 'public', path: p }
  if (readHead) {
    const head = readHead(p)
    if (head !== undefined && looksLikePublicKey(head)) return { kind: 'public', path: p }
  }
  return { kind: 'private', path: p }
}
