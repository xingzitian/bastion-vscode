// SSH agent（1Password / OpenSSH / Pageant）的探测逻辑
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentCandidates, isNamedPipe, pickAgent, shouldTryAgent } from '../core/sshAgent'

test('Windows：默认指向 OpenSSH 兼容命名管道（1Password 也用它），再退 Pageant', () => {
  const list = agentCandidates('win32', {}, 'C:\\Users\\x')
  assert.equal(list[0].path, '\\\\.\\pipe\\openssh-ssh-agent')
  assert.ok(list.some((c) => c.path === 'pageant'), '要保留 Pageant 兜底')
})

test('macOS / Linux：1Password 的 socket 路径各自正确（不串平台）', () => {
  const mac = agentCandidates('darwin', {}, '/Users/x').map((c) => c.path)
  assert.ok(mac.includes('/Users/x/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'))
  assert.ok(!mac.some((p) => p.includes('.1password/agent.sock')), 'macOS 不该列 Linux 的路径')

  const linux = agentCandidates('linux', {}, '/home/x').map((c) => c.path)
  assert.ok(linux.includes('/home/x/.1password/agent.sock'))
  assert.ok(!linux.some((p) => p.includes('Group Containers')), 'Linux 不该列 macOS 的路径')
})

test('SSH_AUTH_SOCK / BASTIONSHELL_SSH_AGENT 显式指定的最优先', () => {
  const list = agentCandidates('linux', { SSH_AUTH_SOCK: '/tmp/my.sock', BASTIONSHELL_SSH_AGENT: '/tmp/env.sock' }, '/home/x')
  assert.equal(list[0].path, '/tmp/env.sock', 'BASTIONSHELL_SSH_AGENT 第一')
  assert.equal(list[1].path, '/tmp/my.sock', 'SSH_AUTH_SOCK 第二')
})

test('pickAgent：跳过不存在的 socket；命名管道无法预检，保守认为可用', () => {
  const list = agentCandidates('linux', {}, '/home/x')
  // 全都不存在 → null
  assert.equal(pickAgent(list, () => false), null)
  // 只有 systemd 那个存在 → 选它
  const only = pickAgent(list, (p) => p.endsWith('openssh_agent'))
  assert.ok(only && only.path.endsWith('openssh_agent'))

  const win = agentCandidates('win32', {}, 'C:\\')
  const picked = pickAgent(win, () => false)
  assert.equal(picked?.path, '\\\\.\\pipe\\openssh-ssh-agent', '管道没法 existsSync，必须仍然尝试')
})

test('isNamedPipe 认得 Windows 管道写法', () => {
  assert.equal(isNamedPipe('\\\\.\\pipe\\openssh-ssh-agent'), true)
  assert.equal(isNamedPipe('/tmp/a.sock'), false)
  assert.equal(isNamedPipe('pageant'), false)
})

test('只有「密钥认证但没填私钥路径」才自动用 agent（密码档案不许偷偷弹密码管理器）', () => {
  assert.equal(shouldTryAgent({ authMethod: 'key' }), true)
  assert.equal(shouldTryAgent({ authMethod: 'key', privateKeyPath: '  ' }), true, '空白也算没填')
  assert.equal(shouldTryAgent({ authMethod: 'key', privateKeyPath: 'C:\\k' }), false)
  assert.equal(shouldTryAgent({ authMethod: 'password' }), false, '密码档案不自动用 agent')
})
