// 「shell 停在续行提示 `>`」的识别 + 写远端文件 + 新工具的接线。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { looksLikeContinuationPrompt } from '../core/ps2'
import { writeTextRemote, type TransferSession } from '../core/transferPath'

test('续行提示：最后一行是 `>` 才算（不能把 diff 里的 `>` 当续行）', () => {
  assert.equal(looksLikeContinuationPrompt('[deploy@h ~]$ echo "abc\n>'), true)
  assert.equal(looksLikeContinuationPrompt('> '), true)
  assert.equal(looksLikeContinuationPrompt('[deploy@h ~]$ cat <<EOF\n> '), true)
  // 正常输出里带 `>` 的：不算
  assert.equal(looksLikeContinuationPrompt('> /etc/passwd 权限 644'), false)
  assert.equal(looksLikeContinuationPrompt('[deploy@h ~]$ '), false)
  assert.equal(looksLikeContinuationPrompt(''), false)
  assert.equal(looksLikeContinuationPrompt('\r\n'), false)
})

function fakeSession(): TransferSession & { written: string[] } {
  const written: string[] = []
  return {
    written,
    name: `write-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    exec: async (cmd: string) => {
      written.push(cmd)
      return ''
    },
    exitCode: () => 0,
    overwriteMode: () => 'overwrite',
    log: () => undefined,
    sftpAllowed: () => false
  }
}

test('写远端文件：相对路径直接拒绝（会落到不可预料的位置）', async () => {
  const s = fakeSession()
  const out = await writeTextRemote({ session: s, remotePath: 'x.sh', content: 'x' })
  assert.equal(out.ok, false)
  assert.match(out.message, /绝对路径/)
})

test('写远端文件：没有 path / 文件名不合法都拒绝，不会去动传输通道', async () => {
  const s = fakeSession()
  assert.equal((await writeTextRemote({ session: s, remotePath: '   ', content: 'x' })).ok, false)
  assert.equal((await writeTextRemote({ session: s, remotePath: '/tmp/', content: 'x' })).ok, false)
  assert.equal(s.written.length, 0, '校验失败时不该发任何命令')
})

test('写远端文件：内容里有引号/多行也不会走 shell 拼接（临时文件 + 传输通道）', async () => {
  const s = fakeSession()
  const content = '#!/bin/bash\necho "it\'s fine"\ncat <<EOF\n嵌套\nEOF\n'
  const out = await writeTextRemote({ session: s, remotePath: '/tmp/bastion-write-check.sh', content })
  // 没有 SFTP、没装 rz → 应该明确失败，但**不能**把内容拼进任何 exec 命令里
  assert.equal(out.ok, false, out.message)
  for (const cmd of s.written) {
    assert.ok(!cmd.includes("it's fine"), `内容不该出现在 shell 命令里：${cmd}`)
  }
})
