// 0.4.3 的读文件测试：默认 32KB / tail / offset / UTF-8 边界
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { readTextRemote, utf8SafeSlice, type TransferSession } from '../core/transferPath'

function sftpSession(content: string | Buffer): TransferSession {
  return {
    name: `read2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    exec: async () => '',
    exitCode: () => 0,
    overwriteMode: () => 'overwrite',
    log: () => undefined,
    sftpAllowed: () => true,
    sftpGet: async (remotePath: string, localDir: string) => {
      const localPath = path.join(localDir, path.basename(remotePath))
      fs.writeFileSync(localPath, content)
      return { ok: true, localPath, bytes: Buffer.byteLength(content), message: 'ok' }
    }
  }
}

test('默认上限 32KB（不是 256KB）：大日志不会一次塞满上下文', async () => {
  const big = 'a'.repeat(200 * 1024)
  const out = await readTextRemote({ session: sftpSession(big), remotePath: '/var/log/big.log' })
  assert.equal(out.ok, true, out.message)
  assert.equal(out.returnedBytes, 32 * 1024, '默认应当只回 32KB')
  assert.equal(out.bytes, 200 * 1024, '原始大小仍要如实报')
  assert.equal(out.truncated, true)
  assert.match(out.message, /只回了前/)
})

test('tail: true 回的是**尾部**（看日志 90% 的场景）', async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join('\n')
  const out = await readTextRemote({ session: sftpSession(lines), remotePath: '/var/log/x.log', tail: true, maxBytes: 1024 })
  assert.equal(out.ok, true, out.message)
  assert.match(out.content ?? '', /line-4999$/, '最后一行必须包含（说明取的是尾部）')
  assert.ok(!(out.content ?? '').includes('line-0\n'), '不该从文件头开始')
  assert.equal(out.returnedBytes, 1024)
})

test('offset：从中间分段读', async () => {
  // 文件 3000 字节；maxBytes 有 1024 的下限（防呆），所以从 100 往后读 1024 字节
  const content = '0123456789'.repeat(300)
  const out = await readTextRemote({ session: sftpSession(content), remotePath: '/tmp/n.txt', offset: 100, maxBytes: 1024 })
  assert.equal(out.ok, true, out.message)
  assert.equal(out.content, content.slice(100, 1124))
  assert.equal(out.from, 100)
  assert.equal(out.returnedBytes, 1024)
})

test('UTF-8 边界：截断点落在汉字中间时不会出乱码（退到字符边界）', async () => {
  const content = '中'.repeat(100) // 每个汉字 3 字节
  // 取 4 字节 → 会在第一个汉字（0..3）之后的第二个汉字（3..6）里切开
  const slice = utf8SafeSlice(Buffer.from(content, 'utf8'), 0, 4)
  assert.equal(slice.length, 3, '应当退到整字符边界')
  assert.equal(slice.toString('utf8'), '中')
})

test('读不存在的文件：给出可读原因（不冒内部错误）', async () => {
  const s: TransferSession = {
    name: `read-missing-${Date.now()}`,
    exec: async () => '',
    exitCode: () => 0,
    overwriteMode: () => 'overwrite',
    log: () => undefined,
    sftpAllowed: () => true,
    sftpGet: async () => ({ ok: false, message: '远端文件读不到：No such file', unsupported: false })
  }
  const out = await readTextRemote({ session: s, remotePath: '/tmp/none.txt' })
  assert.equal(out.ok, false)
  assert.match(out.message, /No such file|读不到/)
})

test('tail 与 offset 同时给：直接报错（不静默选一个）', async () => {
  const out = await readTextRemote({ session: sftpSession('x'.repeat(5000)), remotePath: '/tmp/x', tail: true, offset: 10 })
  assert.equal(out.ok, false)
  assert.match(out.message, /只能二选一/)
})

test('maxBytes 小于 1024：按 1024 处理，并在返回里当面说清（不再静默抬高）', async () => {
  const out = await readTextRemote({ session: sftpSession('y'.repeat(5000)), remotePath: '/tmp/y', maxBytes: 200 })
  assert.equal(out.ok, true, out.message)
  assert.equal(out.returnedBytes, 1024)
  assert.match(out.message, /maxBytes=200 小于下限/)
})

test('大小显示：人类可读 + 精确字节都给（避免"上面 211 KB、下面 1023 B"的割裂）', async () => {
  const out = await readTextRemote({ session: sftpSession('z'.repeat(5000)), remotePath: '/tmp/z', maxBytes: 2048 })
  assert.equal(out.ok, true, out.message)
  assert.match(out.message, /字节/, '要带精确字节')
  assert.match(out.message, /4\.9 KB|5000 字节/, '总大小要能看出来')
})
