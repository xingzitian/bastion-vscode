/**
 * 系统 SSH agent 的发现与描述（纯逻辑，不 import vscode）。
 *
 * 为什么值得做：1Password / OpenSSH / Pageant 都对外提供**标准 SSH agent**，
 * 私钥留在密码管理器里，用的时候由它弹一次授权（1Password 那个「允许 Windows Terminal 使用 SSH key」
 * 就是这个）。对我们是零成本 —— ssh2 支持 `agent: <路径>`，Windows 的命名管道也能直连。
 *
 * 支持的环境变量/路径（按优先级）：
 *   - `SSH_AUTH_SOCK`（macOS/Linux/WSL，以及用户自己配的）
 *   - macOS 的 1Password：`~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock`
 *   - Linux 的 1Password：`~/.1password/agent.sock`
 *   - Windows：`\\.\pipe\openssh-ssh-agent`（1Password 和 Windows OpenSSH 都用这个管道）
 *   - Windows 老牌 Pageant：ssh2 认特殊值 `pageant`
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface AgentCandidate {
  /** 传给 ssh2 的 agent 值（socket 路径 / 命名管道 / 'pageant'） */
  path: string
  /** 给人看的名字 */
  label: string
}

/** Windows 命名管道没法用 fs.existsSync 判断，只能交给连接时试 */
export function isNamedPipe(p: string): boolean {
  return /^\\\\\.\\pipe\\/i.test(p) || /^\/\/\.\/pipe\//i.test(p)
}

export function agentCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): AgentCandidate[] {
  // 路径分隔符要跟着**目标平台**走（测试里会用别的平台调进来），不能直接用当前进程的 path.join
  const P = platform === 'win32' ? path.win32 : path.posix
  const out: AgentCandidate[] = []
  const push = (p: string | undefined, label: string): void => {
    const v = (p ?? '').trim()
    if (!v) return
    if (out.some((c) => c.path === v)) return
    out.push({ path: v, label })
  }

  // 用户显式指定的永远最优先
  push(env.BASTIONSHELL_SSH_AGENT, 'BASTIONSHELL_SSH_AGENT 指定的 agent')

  if (platform === 'win32') {
    push(env.SSH_AUTH_SOCK, 'SSH_AUTH_SOCK 指定的 agent')
    push('\\\\.\\pipe\\openssh-ssh-agent', 'Windows OpenSSH / 1Password SSH agent（命名管道）')
    push('pageant', 'Pageant（PuTTY 的 SSH agent）')
    return out
  }

  push(env.SSH_AUTH_SOCK, 'SSH_AUTH_SOCK 指定的 agent')
  if (platform === 'darwin') {
    push(
      P.join(home, 'Library', 'Group Containers', '2BUA8C4S2C.com.1password', 't', 'agent.sock'),
      '1Password SSH agent（macOS）'
    )
  } else {
    push(P.join(home, '.1password', 'agent.sock'), '1Password SSH agent（Linux）')
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    push('/run/user/' + String(uid) + '/openssh_agent', 'OpenSSH agent（systemd）')
  }
  return out
}

/**
 * 挑第一个"看起来存在"的 agent。
 * 命名管道和 pageant 无法预检（Windows 上 existsSync 对管道返回 false），
 * 所以保守地认为它们可用 —— 真连不上时由 ssh2 报错，不会误伤。
 */
export function pickAgent(
  candidates: AgentCandidate[] = agentCandidates(),
  exists: (p: string) => boolean = fs.existsSync
): AgentCandidate | null {
  for (const c of candidates) {
    if (c.path === 'pageant' || isNamedPipe(c.path) || exists(c.path)) return c
  }
  return null
}

/**
 * 这个档案该不该自动用 agent。
 *
 * **只有「密钥认证但没填私钥路径」才自动用**：密钥在 1Password / OpenSSH agent 里，
 * 我们只要说"用 agent"，密码管理器就会自己弹授权。
 *
 * 密码档案**不**自动用 agent —— 否则在该问密码的时候会突然冒一个 1Password 授权框，
 * 用户根本不知道它在问什么。
 */
export function shouldTryAgent(profile: {
  authMethod?: string
  privateKeyPath?: string
}): boolean {
  const key = (profile.privateKeyPath ?? '').trim()
  return profile.authMethod === 'key' && !key
}
