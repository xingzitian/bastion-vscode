// 0.4.2 的补充测试：读远端文件（截断 + sha256）、write 的 chmod 参数校验
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { chmodCommand, readTextRemote, writeTextRemote, type TransferSession } from '../core/transferPath'

/** 假的 SFTP：read 时把指定内容"下载"到 localDir */
function sftpSession(content: string): TransferSession & { chmodCalls: string[] } {
  const chmodCalls: string[] = []
  return {
    chmodCalls,
    name: `read-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    exec: async (cmd: string) => {
      if (cmd.startsWith('chmod')) chmodCalls.push(cmd)
      return ''
    },
    exitCode: () => 0,
    overwriteMode: () => 'overwrite',
    log: () => undefined,
    sftpAllowed: () => true,
    sftpGet: async (remotePath: string, localDir: string) => {
      const localPath = path.join(localDir, path.basename(remotePath))
      fs.writeFileSync(localPath, content, 'utf8')
      return { ok: true, localPath, bytes: Buffer.byteLength(content, 'utf8'), message: 'ok' }
    }
  }
}

test('读远端文件：内容原样回来 + 带 sha256', async () => {
  const s = sftpSession('hello\nworld\n')
  const out = await readTextRemote({ session: s, remotePath: '/etc/x.conf' })
  assert.equal(out.ok, true, out.message)
  assert.equal(out.content, 'hello\nworld\n', '内容必须一个字符都不改（不能带提示符/回显）')
  assert.match(out.message, /sha256: [0-9a-f]{64}/)
  assert.equal(out.truncated, false)
})

test('读远端文件：超过 maxBytes 时截断并明确说明（不静默截）', async () => {
  const big = 'x'.repeat(5000)
  const s = sftpSession(big)
  const out = await readTextRemote({ session: s, remotePath: '/var/log/big.log', maxBytes: 1024 })
  assert.equal(out.ok, true, out.message)
  assert.equal(out.truncated, true)
  assert.equal(out.content?.length, 1024)
  assert.match(out.message, /只回了前/)
  assert.equal(out.bytes, 5000, '原始大小要如实报')
})

test('读远端文件：相对路径拒绝', async () => {
  const s = sftpSession('x')
  const out = await readTextRemote({ session: s, remotePath: 'etc/x' })
  assert.equal(out.ok, false)
  assert.match(out.message, /绝对路径/)
})

test('chmod 参数：合法模式拼出安全命令，非法模式一律拒绝（绝不拼进 shell）', () => {
  assert.equal(chmodCommand('+x', '/tmp/a.sh'), "chmod +x '/tmp/a.sh'")
  assert.equal(chmodCommand('755', '/tmp/a.sh'), "chmod 755 '/tmp/a.sh'")
  assert.equal(chmodCommand('u+x', '/tmp/a.sh'), "chmod u+x '/tmp/a.sh'")
  assert.equal(chmodCommand('$(rm -rf /)', '/tmp/a.sh'), null)
  assert.equal(chmodCommand('755; rm -rf /', '/tmp/a.sh'), null)
  assert.equal(chmodCommand('', '/tmp/a.sh'), null)
})