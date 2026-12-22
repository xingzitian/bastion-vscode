// SFTP 传输进传输历史（2026-12-22 修）：AI 的 write / push / read / pull 走 SFTP 时也要记；
// 临时文件（write/read）不记 localPath、不给重试；push 失败给重试；unsupported 不记（让 rz 回退去记）。
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BastionTerminal } from '../terminal'
import { useTempHome, cleanupTempHome } from '../testkit/env'

const home = useTempHome()
after(() => cleanupTempHome(home))

import { clearTransferHistory, getTransferHistory, TransferItem } from '../transfer'
import { transferSessionOf } from '../aiBridge'
import { pullPath, pushPath, readTextRemote, writeTextRemote } from '../core/transferPath'
import { disposeSlots } from '../status'

type PutResult = { ok: boolean; remotePath?: string; message: string; bytes?: number; skipped?: boolean; resumed?: boolean; unsupported?: boolean }
type GetResult = { ok: boolean; localPath?: string; message: string; bytes?: number; resumed?: boolean; unsupported?: boolean }

/** 假终端：sftpPut/sftpGet 用内存里的假实现，其余字段够 transferSessionOf 用即可 */
function fakeTerm(over: { sftpPut?: (localPath: string, remoteDir?: string) => Promise<PutResult>; sftpGet?: (remotePath: string, localDir: string) => Promise<GetResult> } = {}) {
  const term = {
    sftpAllowed: () => true,
    sftpPut: async (localPath: string, remoteDir?: string): Promise<PutResult> => {
      const base = path.basename(localPath)
      return { ok: true, remotePath: `${(remoteDir || '/root').replace(/\/+$/, '')}/${base}`, bytes: fs.statSync(localPath).size, message: 'ok' }
    },
    sftpGet: async (remotePath: string, localDir: string): Promise<GetResult> => {
      fs.mkdirSync(localDir, { recursive: true })
      const dest = path.join(localDir, path.basename(remotePath))
      fs.writeFileSync(dest, 'remote-content')
      return { ok: true, localPath: dest, bytes: Buffer.byteLength('remote-content'), message: 'ok' }
    },
    exec: async () => '',
    lastExitCode: 0,
    ...over
  }
  return term
}

function session(term = fakeTerm()) {
  return transferSessionOf(term as unknown as BastionTerminal, '测试会话')
}

test('bastion_write（临时文件）：进历史，但不留临时 localPath、不给重试、备注说明是 AI 写入', async () => {
  clearTransferHistory()
  const out = await writeTextRemote({ session: session(), remotePath: '/etc/app/app.conf', content: 'hello=1\n' })
  assert.equal(out.ok, true)
  const h = getTransferHistory()
  assert.equal(h.length, 1, 'write 走 SFTP 也得记一条')
  const r = h[0]
  assert.equal(r.direction, 'send')
  assert.equal(r.name, 'app.conf')
  assert.equal(r.ok, true)
  assert.equal(r.method, 'sftp')
  assert.equal(r.remotePath, '/etc/app/app.conf')
  assert.equal(r.localPath, undefined, '临时文件用完即删，不能把临时路径写进历史')
  assert.equal(r.retryPaths, undefined, '临时文件没得重试')
  assert.equal(r.bytesSent, 8)
  assert.match(r.note ?? '', /AI 写入/)
  // 树里要能看出是 SFTP、能看备注
  const item = new TransferItem(r)
  assert.match(String(item.description), /SFTP/)
  assert.match(String((item.tooltip as { value?: string }).value ?? ''), /通道：SFTP/)
  assert.match(String((item.tooltip as { value?: string }).value ?? ''), /AI 写入/)
  assert.equal(item.contextValue, 'transfer', '没有 retryPaths → 不给重试菜单')
})

test('bastion_push（真实本地文件）：记 localPath 和 remotePath；失败记 error + retryPaths（可重试）', async () => {
  clearTransferHistory()
  const local = path.join(home, 'deploy.sh')
  fs.writeFileSync(local, 'echo hi')
  const okOut = await pushPath({ localPath: local, remoteDir: '/opt/app', session: session() })
  assert.equal(okOut.ok, true)
  let r = getTransferHistory()[0]
  assert.equal(r.name, 'deploy.sh')
  assert.equal(r.localPath, local, '真实本地文件要记下来（可定位/可重试）')
  assert.equal(r.remotePath, '/opt/app/deploy.sh')
  assert.equal(r.method, 'sftp')
  assert.equal(r.ok, true)

  const failTerm = fakeTerm({ sftpPut: async () => ({ ok: false, message: 'Permission denied', unsupported: false }) })
  const bad = await pushPath({ localPath: local, remoteDir: '/opt/app', session: session(failTerm) })
  assert.equal(bad.ok, false)
  r = getTransferHistory()[0]
  assert.equal(r.ok, false)
  assert.equal(r.direction, 'send')
  assert.equal(r.name, 'deploy.sh')
  assert.equal(r.localPath, local)
  assert.match(r.error ?? '', /Permission denied/)
  assert.equal(r.remotePath, undefined)
  assert.deepEqual(r.retryPaths, [local], '失败且源文件还在 → 历史里可重试')
  assert.equal(new TransferItem(r).contextValue, 'transferFailed')
})

test('SFTP 通道打不开（unsupported）不记：让回退的 rz 那一路去记，避免一次上传两条', async () => {
  clearTransferHistory()
  const local = path.join(home, 'fallback.bin')
  fs.writeFileSync(local, 'x')
  const term = fakeTerm({ sftpPut: async () => ({ ok: false, message: 'Channel open failure', unsupported: true }) })
  const out = await pushPath({ localPath: local, remoteDir: '/tmp', session: session(term) })
  assert.equal(out.ok, false, '假终端没有 rz 通道 → 最终失败')
  assert.equal(getTransferHistory().length, 0, 'unsupported 这一步不该单独记一条（否则回退成功后会有两条）')
})

test('bastion_read（临时下载目录）：进历史，但临时路径不留、备注说明是 AI 读取', async () => {
  clearTransferHistory()
  const out = await readTextRemote({ session: session(), remotePath: '/var/log/app.log' })
  assert.equal(out.ok, true)
  assert.equal(out.content, 'remote-content')
  const r = getTransferHistory()[0]
  assert.equal(r.direction, 'receive')
  assert.equal(r.name, 'app.log')
  assert.equal(r.method, 'sftp')
  assert.equal(r.remotePath, '/var/log/app.log')
  assert.equal(r.localPath, undefined, 'read 的临时落盘文件用完即删')
  assert.equal(r.ok, true)
  assert.match(r.note ?? '', /AI 读取/)
})

test('bastion_pull（落到下载目录）：记 localPath；SFTP 失败也记一条（error，不给重试）', async () => {
  clearTransferHistory()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-pull-'))
  const out = await pullPath({ remotePath: '/etc/nginx/nginx.conf', localDir: dir, session: session() })
  assert.equal(out.ok, true)
  let r = getTransferHistory()[0]
  assert.equal(r.direction, 'receive')
  assert.equal(r.name, 'nginx.conf')
  assert.equal(r.localPath, path.join(dir, 'nginx.conf'))
  assert.equal(r.remotePath, '/etc/nginx/nginx.conf')
  assert.equal(r.note, undefined)
  assert.equal(r.retryPaths, undefined, '下载不提供重试')

  const failTerm = fakeTerm({ sftpGet: async () => ({ ok: false, message: 'No such file', unsupported: false }) })
  const bad = await pullPath({ remotePath: '/etc/nope.conf', localDir: dir, session: session(failTerm) })
  assert.equal(bad.ok, false)
  r = getTransferHistory()[0]
  assert.equal(r.ok, false)
  assert.equal(r.direction, 'receive')
  assert.match(r.error ?? '', /No such file/)
  assert.equal(r.method, 'sftp')
  fs.rmSync(dir, { recursive: true, force: true })
})

after(() => {
  disposeSlots()
})
