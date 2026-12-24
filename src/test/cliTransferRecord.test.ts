// CLI 宿主（host.ts）的传输记录：push/pull/read/write 走 SFTP 时也进共享传输历史。
//
// 与扩展 0.4.19 同一套规则（由 core/transferHistory.recordSftpOutcome 统一判定）：
//   - write/read 的临时文件：不记 localPath、不给 retryPaths、备注 AI 写入/读取；
//   - push 失败：记 localPath + retryPaths（可重试）；成功不记 retryPaths；跳过同大小给备注；
//   - pull/read 失败：记 error，不给重试；
//   - 每条都带 profile（档案名）与 method='sftp'。
//
// 用假 ssh2 Client + 假 SFTP（内存文件表），不连真机。
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Client } from 'ssh2'
import { CliHost, type CliSessionEntry } from '../cli/host'
import { EngineSession, type ShellChannel } from '../engine/session'
import type { EngineProfile } from '../engine/profiles'
import { clearTransferHistory, readTransferHistory } from '../core/transferHistory'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cli-xfer-'))
const sharedDir = path.join(dir, 'shared')
process.env.BASTIONSHELL_SHARED_DIR = sharedDir

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

beforeEach(() => {
  clearTransferHistory()
  fs.rmSync(path.join(dir, 'pull-out'), { recursive: true, force: true })
})

function fakeChannel(): ShellChannel {
  return { write: () => undefined, on: () => undefined, setWindow: () => undefined }
}

function entry(name: string, client?: Client): CliSessionEntry {
  const profile: EngineProfile = {
    name,
    host: '127.0.0.1',
    port: 22,
    username: 'root',
    authMethod: 'key',
    mode: 'direct'
  }
  return { id: `s-${name}`, profile, session: new EngineSession(name, fakeChannel()), client }
}

/** 内存里的假远端（目录集合 + 文件表） */
interface RemoteState {
  dirs: Set<string>
  files: Map<string, Buffer>
  failPut?: string
  failGet?: string
  putCalls: number
  getCalls: number
  sftpClosed: number
}

function makeRemote(): RemoteState {
  return {
    dirs: new Set(['/root', '/opt/app', '/etc/app', '/etc/nginx', '/var/log']),
    files: new Map(),
    putCalls: 0,
    getCalls: 0,
    sftpClosed: 0
  }
}

/** 假 ssh2 Client：client.sftp(cb) 返回 callback 风格的 SFTP 假实现（openSftp 会包成 Promise） */
function fakeSftpClient(remote: RemoteState): Client {
  const err = (code: string, msg: string): Error => Object.assign(new Error(msg), { code })
  const raw = {
    realpath(p: string, cb: (e: Error | null, r?: string) => void): void {
      const want = !p || p === '.' ? '/root' : p
      if (remote.dirs.has(want) || remote.files.has(want)) cb(null, want)
      else cb(err('ENOENT', `No such file: ${want}`))
    },
    stat(p: string, cb: (e: Error | null, s?: { size: number; isDirectory: () => boolean }) => void): void {
      if (remote.files.has(p)) {
        cb(null, { size: remote.files.get(p)!.length, isDirectory: () => false })
        return
      }
      if (remote.dirs.has(p)) {
        cb(null, { size: 0, isDirectory: () => true })
        return
      }
      cb(err('ENOENT', `No such file: ${p}`))
    },
    fastPut(local: string, remotePath: string, _opts: unknown, cb: (e: Error | null) => void): void {
      remote.putCalls += 1
      if (remote.failPut) {
        cb(new Error(remote.failPut))
        return
      }
      try {
        remote.files.set(remotePath, fs.readFileSync(local))
        cb(null)
      } catch (e) {
        cb(e as Error)
      }
    },
    fastGet(remotePath: string, local: string, _opts: unknown, cb: (e: Error | null) => void): void {
      remote.getCalls += 1
      if (remote.failGet) {
        cb(new Error(remote.failGet))
        return
      }
      const buf = remote.files.get(remotePath)
      if (!buf) {
        cb(err('ENOENT', `No such file: ${remotePath}`))
        return
      }
      try {
        fs.writeFileSync(local, buf)
        cb(null)
      } catch (e) {
        cb(e as Error)
      }
    },
    end(): void {
      remote.sftpClosed += 1
    }
  }
  return {
    sftp(cb: (e: Error | null, sftp: unknown) => void): void {
      cb(null, raw)
    }
  } as unknown as Client
}

function makeApi(remote: RemoteState, name = 'test-direct'): ReturnType<CliHost['api']> {
  return new CliHost({ sessions: [entry(name, fakeSftpClient(remote))], version: 't' }).api()
}

test('bastion_write（CLI）：走 SFTP 记一条；临时 localPath 不落历史、不给重试、备注 AI 写入 + profile', async () => {
  const remote = makeRemote()
  const api = makeApi(remote)
  const out = await api.write({ path: '/etc/app/app.conf', content: 'hello=1\n' })
  assert.match(out, /已写入 app\.conf/)
  assert.equal(remote.files.get('/etc/app/app.conf')?.toString('utf8'), 'hello=1\n')

  const h = readTransferHistory()
  assert.equal(h.length, 1)
  const r = h[0]
  assert.equal(r.direction, 'send')
  assert.equal(r.name, 'app.conf')
  assert.equal(r.ok, true)
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'test-direct')
  assert.equal(r.remotePath, '/etc/app/app.conf')
  assert.equal(r.localPath, undefined, 'write 的临时文件用完即删 → 不记 localPath')
  assert.equal(r.retryPaths, undefined, '临时文件没得重试')
  assert.equal(r.bytesSent, 8)
  assert.match(r.note ?? '', /AI 写入/)
  assert.ok(r.startedAt > 0 && (r.endedAt ?? 0) >= r.startedAt)
  // 落盘到共享目录（桌面 GET /api/transfer-history 读同一份）
  assert.ok(fs.existsSync(path.join(sharedDir, 'transferHistory.jsonc')))
  assert.equal(remote.sftpClosed, 1, '传完要关掉 sftp 通道')
})

test('bastion_push（CLI）：真实本地文件记 localPath/remotePath；跳过同大小给备注；失败记 error + retryPaths', async () => {
  const remote = makeRemote()
  const api = makeApi(remote)
  const local = path.join(dir, 'deploy.sh')
  fs.writeFileSync(local, 'echo hi')

  const okOut = await api.push({ localPath: local, remoteDir: '/opt/app' })
  assert.match(okOut, /已上传/)
  let r = readTransferHistory()[0]
  assert.equal(r.ok, true)
  assert.equal(r.name, 'deploy.sh')
  assert.equal(r.localPath, local)
  assert.equal(r.remotePath, '/opt/app/deploy.sh')
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'test-direct')
  assert.equal(r.retryPaths, undefined, '成功不给 retryPaths')
  assert.equal(r.note, undefined)
  assert.equal(remote.files.get('/opt/app/deploy.sh')?.toString('utf8'), 'echo hi')

  // 再传一次同内容：putFile 判定远端已有同大小 → skipped（仍算成功），历史备注要写清
  const again = await api.push({ localPath: local, remoteDir: '/opt/app' })
  assert.match(again, /已上传/)
  r = readTransferHistory()[0]
  assert.equal(r.ok, true)
  assert.equal(r.localPath, local)
  assert.match(r.note ?? '', /跳过/)

  // 失败：远端拒收 → 记 error + localPath + retryPaths（可重试）
  const badLocal = path.join(dir, 'bad.sh')
  fs.writeFileSync(badLocal, 'echo bad')
  remote.failPut = 'Permission denied'
  const badOut = await api.push({ localPath: badLocal, remoteDir: '/opt/app' })
  assert.match(badOut, /上传失败/)
  r = readTransferHistory()[0]
  assert.equal(r.ok, false)
  assert.equal(r.name, 'bad.sh')
  assert.equal(r.localPath, badLocal)
  assert.equal(r.remotePath, undefined, '失败时不记远端路径（避免指向半截文件）')
  assert.match(r.error ?? '', /Permission denied/)
  assert.deepEqual(r.retryPaths, [badLocal], '失败且源文件还在 → 历史里可重试')
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'test-direct')
})

test('bastion_read（CLI）：临时目录不记 localPath/不给重试；bastion_pull 记 localPath/remotePath（下载不给重试）', async () => {
  const remote = makeRemote()
  remote.files.set('/var/log/app.log', Buffer.from('remote-content'))
  remote.files.set('/etc/nginx/nginx.conf', Buffer.from('server {}'))
  const api = makeApi(remote)

  const readOut = await api.read({ path: '/var/log/app.log' })
  assert.match(readOut, /remote-content/)
  let r = readTransferHistory()[0]
  assert.equal(r.direction, 'receive')
  assert.equal(r.name, 'app.log')
  assert.equal(r.ok, true)
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'test-direct')
  assert.equal(r.remotePath, '/var/log/app.log')
  assert.equal(r.localPath, undefined, 'read 的临时落盘文件不留路径')
  assert.equal(r.retryPaths, undefined)
  assert.match(r.note ?? '', /AI 读取/)

  const pullDir = path.join(dir, 'pull-out')
  const pullOut = await api.pull({ remotePath: '/etc/nginx/nginx.conf', localDir: pullDir })
  assert.match(pullOut, /已下载/)
  r = readTransferHistory()[0]
  assert.equal(r.direction, 'receive')
  assert.equal(r.name, 'nginx.conf')
  assert.equal(r.ok, true)
  assert.equal(r.localPath, path.join(pullDir, 'nginx.conf'))
  assert.equal(r.remotePath, '/etc/nginx/nginx.conf')
  assert.equal(r.retryPaths, undefined, '下载重试需要远端原始命令，不做')
  assert.equal(r.note, undefined)
  assert.equal(fs.readFileSync(path.join(pullDir, 'nginx.conf'), 'utf8'), 'server {}')
  assert.equal(remote.files.size, 2, 'pull 不应改远端')
})

test('CLI 传输失败也记一条：pull 失败 error 不给重试；read 失败不记临时 localPath', async () => {
  const remote = makeRemote()
  remote.files.set('/var/log/app.log', Buffer.from('x'))
  const api = makeApi(remote)

  const pullOut = await api.pull({ remotePath: '/etc/nope.conf', localDir: path.join(dir, 'pull-out') })
  assert.match(pullOut, /下载失败/)
  const r = readTransferHistory()[0]
  assert.equal(r.direction, 'receive')
  assert.equal(r.ok, false)
  assert.equal(r.name, 'nope.conf')
  assert.match(r.error ?? '', /远端文件读不到|No such file|远端路径不存在/)
  assert.equal(r.localPath, undefined)
  assert.equal(r.retryPaths, undefined, '下载失败不给重试')
  assert.equal(r.profile, 'test-direct')

  remote.failGet = 'disk error'
  const readOut = await api.read({ path: '/var/log/app.log' })
  assert.match(readOut, /disk error/)
  const r2 = readTransferHistory()[0]
  assert.equal(r2.direction, 'receive')
  assert.equal(r2.ok, false)
  assert.equal(r2.remotePath, '/var/log/app.log')
  assert.equal(r2.localPath, undefined, '失败也不能把 bastion-read-* 临时路径写进历史')
  assert.equal(r2.retryPaths, undefined)
  assert.match(r2.error ?? '', /disk error/)
})
