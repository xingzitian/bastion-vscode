// CLI / ui 后端云同步（engine/cloudSync + cloudSyncSftp + syncCmd + cloudSyncRoutes）测试：
//   - 配置非密存储 / state / 清除 / 白名单过滤；
//   - settings.json 隔离（绝不删扩展同步上去的 VS Code settings.json、不报冲突）；
//   - 快照导出（.bak-）与导入（missing / overwrite + 本机备份 + settingsSkipped）；
//   - 本地假 WebDAV 真走 test / plan / upload / both / conflict(退出码 3) / download；
//   - SFTP provider 路径规范化 / 仅直连校验 / 假 SFTPWrapper 全生命周期（含 end 清理）；
//   - HTTP 路由 `/api/cloud-sync/*` 全接口测试。
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as path from 'node:path'
import type { Client, FileEntryWithStats, SFTPWrapper } from 'ssh2'
import {
  CLI_SECRET_WEBDAV_KEY,
  clearCliSyncMethodConfig,
  collectCliLocalSyncFiles,
  exportCliSnapshot,
  importCliSnapshot,
  planCliCloudSync,
  readCliSyncConfig,
  readCliSyncState,
  resolveCliSyncPaths,
  runCliCloudSync,
  saveCliSyncMethodConfig,
  testCliCloudSync
} from '../engine/cloudSync'
import {
  createEngineSftpRemote,
  defaultEngineRemoteDir,
  normalizeEngineRemoteDir,
  probeEngineSftpConnection,
  resolveEngineSftpProfile
} from '../engine/cloudSyncSftp'
import type { EngineProfile } from '../engine/profiles'
import { runSyncCommand } from '../cli/syncCmd'
import { createCloudSyncRoutes } from '../cli/cloudSyncRoutes'
import type { ExtraRouteCtx, ExtraRouteHandler } from '../cli/routeCtx'
import { cleanupTempHome, useTempHome } from '../testkit/env'

const home = useTempHome()
const sharedDir = path.join(home, '.bastionshell')
const storageDir = path.join(home, 'cloud-sync-store')
process.env.BASTIONSHELL_SHARED_DIR = sharedDir
process.env.BASTIONSHELL_CLOUD_SYNC_DIR = storageDir

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  delete process.env.BASTIONSHELL_CLOUD_SYNC_DIR
  cleanupTempHome(home)
})

beforeEach(() => {
  fs.rmSync(sharedDir, { recursive: true, force: true })
  fs.rmSync(storageDir, { recursive: true, force: true })
  fs.mkdirSync(sharedDir, { recursive: true })
})

// ───────────────────────── 本地假 WebDAV 服务（内存） ─────────────────────────

interface FakeWebDav {
  url: string
  files: Map<string, Buffer>
  close(): Promise<void>
}

async function startFakeWebDav(opts: { username: string; password: string }): Promise<FakeWebDav> {
  const files = new Map<string, Buffer>()
  const dirs = new Set<string>(['/dav', '/dav/bastion-sync'])
  const expectedAuth = 'Basic ' + Buffer.from(`${opts.username}:${opts.password}`).toString('base64')

  const norm = (p: string): string => {
    const dec = decodeURIComponent(p).replace(/\/+/g, '/')
    return dec.length > 1 ? dec.replace(/\/+$/, '') : dec
  }

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end('Unauthorized')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const p = norm(url.pathname)
    const method = (req.method ?? 'GET').toUpperCase()

    if (method === 'MKCOL') {
      dirs.add(p)
      res.writeHead(201).end()
      return
    }
    if (method === 'PUT') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        files.set(p, Buffer.concat(chunks))
        // 自动记录父目录
        let cur = path.posix.dirname(p)
        while (cur && cur !== '/') {
          dirs.add(cur)
          cur = path.posix.dirname(cur)
        }
        res.writeHead(201).end()
      })
      return
    }
    if (method === 'GET') {
      const buf = files.get(p)
      if (!buf) {
        res.writeHead(404).end('Not Found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(buf)
      return
    }
    if (method === 'DELETE') {
      files.delete(p)
      res.writeHead(204).end()
      return
    }
    if (method === 'PROPFIND') {
      if (!dirs.has(p) && !files.has(p)) {
        res.writeHead(404).end('Not Found')
        return
      }
      const prefix = p + '/'
      const entries: Array<{ href: string; isDir: boolean }> = [{ href: p + '/', isDir: true }]
      const seenChild = new Set<string>()
      for (const d of dirs) {
        if (!d.startsWith(prefix)) continue
        const rest = d.slice(prefix.length)
        if (!rest || rest.includes('/')) continue
        if (seenChild.has(d)) continue
        seenChild.add(d)
        entries.push({ href: d + '/', isDir: true })
      }
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const rest = f.slice(prefix.length)
        if (!rest || rest.includes('/')) continue
        entries.push({ href: f, isDir: false })
      }
      const xml =
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">` +
        entries
          .map(
            (e) =>
              `<d:response><d:href>${e.href
                .split('/')
                .map((s) => encodeURIComponent(s))
                .join('/')}</d:href><d:propstat><d:prop>${
                e.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>'
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          )
          .join('') +
        `</d:multistatus>`
      res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' }).end(xml)
      return
    }
    res.writeHead(405).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/dav`,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

// ───────────────────────── 假 SFTPWrapper（内存） ─────────────────────────

function createFakeSftp(): {
  sftp: SFTPWrapper
  files: Map<string, Buffer>
  ended: () => boolean
} {
  const files = new Map<string, Buffer>()
  const dirs = new Set<string>(['/'])
  let isEnded = false

  const mkDir = (d: string): void => {
    const parts = d.split('/').filter(Boolean)
    let cur = ''
    for (const p of parts) {
      cur += '/' + p
      dirs.add(cur)
    }
  }

  const sftp = {
    readdir(dir: string, cb: (err?: Error | null, list?: FileEntryWithStats[]) => void) {
      if (!dirs.has(dir)) {
        const e = Object.assign(new Error('No such file'), { code: 2 })
        cb(e)
        return
      }
      const prefix = dir === '/' ? '/' : dir + '/'
      const out: FileEntryWithStats[] = []
      const seen = new Set<string>()
      for (const d of dirs) {
        if (!d.startsWith(prefix)) continue
        const rest = d.slice(prefix.length)
        if (!rest || rest.includes('/') || seen.has(rest)) continue
        seen.add(rest)
        out.push({ filename: rest, longname: rest, attrs: { isDirectory: () => true } } as unknown as FileEntryWithStats)
      }
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const rest = f.slice(prefix.length)
        if (!rest || rest.includes('/') || seen.has(rest)) continue
        seen.add(rest)
        out.push({ filename: rest, longname: rest, attrs: { isDirectory: () => false } } as unknown as FileEntryWithStats)
      }
      cb(null, out)
    },
    mkdir(dir: string, cb: (err?: Error | null) => void) {
      if (dirs.has(dir)) {
        cb(new Error('Failure'))
        return
      }
      mkDir(dir)
      cb(null)
    },
    stat(dir: string, cb: (err?: Error | null, st?: { isDirectory(): boolean }) => void) {
      if (dirs.has(dir)) cb(null, { isDirectory: () => true })
      else if (files.has(dir)) cb(null, { isDirectory: () => false })
      else cb(Object.assign(new Error('No such file'), { code: 2 }))
    },
    readFile(fp: string, cb: (err?: Error | null, data?: Buffer) => void) {
      const b = files.get(fp)
      if (!b) cb(Object.assign(new Error('No such file'), { code: 2 }))
      else cb(null, Buffer.from(b))
    },
    writeFile(fp: string, data: Buffer, cb: (err?: Error | null) => void) {
      mkDir(path.posix.dirname(fp))
      files.set(fp, Buffer.from(data))
      cb(null)
    },
    rename(from: string, to: string, cb: (err?: Error | null) => void) {
      const b = files.get(from)
      if (!b) {
        cb(Object.assign(new Error('No such file'), { code: 2 }))
        return
      }
      files.delete(from)
      files.set(to, b)
      cb(null)
    },
    unlink(fp: string, cb: (err?: Error | null) => void) {
      if (!files.has(fp)) {
        cb(Object.assign(new Error('No such file'), { code: 2 }))
        return
      }
      files.delete(fp)
      cb(null)
    },
    end() {
      isEnded = true
    }
  } as unknown as SFTPWrapper

  return { sftp, files, ended: () => isEnded }
}

// ───────────────────────── 测试：配置 / 白名单 / 快照 ─────────────────────────

test('CLI 云同步配置只存非密字段；白名单排除非同步文件（含凭据/历史/cloud-sync/backups）', () => {
  const saved = saveCliSyncMethodConfig('webdav', { url: 'https://dav.example.com/dav', username: 'alice', password: 'SECRET' })
  assert.deepEqual(saved, { url: 'https://dav.example.com/dav', username: 'alice' })
  const raw = fs.readFileSync(resolveCliSyncPaths().configFile, 'utf8')
  assert.equal(raw.includes('SECRET'), false, '密码绝不落入 config.json')
  assert.equal(readCliSyncConfig().webdav?.url, 'https://dav.example.com/dav')

  // 写入同步文件 + 哨兵非同步文件
  fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), '[{"name":"a"}]')
  fs.writeFileSync(path.join(sharedDir, 'transferHistory.jsonc'), 'DO-NOT-SYNC')
  fs.writeFileSync(path.join(sharedDir, 'mcp-cli.json'), '{"token":"SECRET-TOKEN"}')
  fs.mkdirSync(path.join(sharedDir, 'deploy-tasks'), { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'deploy-tasks', '上线.jsonc'), '{"name":"上线"}')
  fs.writeFileSync(path.join(sharedDir, 'deploy-tasks', 'readme.txt'), 'IGNORE')

  const collected = collectCliLocalSyncFiles()
  assert.deepEqual(Object.keys(collected).sort(), ['deploy-tasks/上线.jsonc', 'profiles.jsonc'])

  const cleared = clearCliSyncMethodConfig('webdav')
  assert.deepEqual(cleared.removedTargets, [])
  assert.equal(readCliSyncConfig().webdav, undefined)
})

test('CLI 快照导出与导入：重复导出改名 .bak-；missing/overwrite 与 settings.json 跳过提示', async () => {
  fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), 'v1')
  fs.mkdirSync(path.join(sharedDir, 'deploy-tasks'), { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'deploy-tasks', 'a.jsonc'), 'taskA')

  const exportRoot = path.join(home, 'snap-out')
  const e1 = await exportCliSnapshot(exportRoot)
  assert.deepEqual(e1.files, ['deploy-tasks/a.jsonc', 'profiles.jsonc'])
  assert.equal(e1.backedUpOld, undefined)

  // 再次导出：旧目录自动改名 .bak-
  fs.writeFileSync(path.join(sharedDir, 'habits.jsonc'), 'h1')
  const e2 = await exportCliSnapshot(exportRoot)
  assert.ok(e2.backedUpOld && fs.existsSync(e2.backedUpOld))

  // 往快照里塞一份扩展导出的 settings.json（验证 CLI 导入会安全跳过并告知）
  fs.writeFileSync(path.join(e2.dir, 'settings.json'), JSON.stringify({ 'bastion.tailLines': 120 }))

  // 修改本机：profiles 改成 local-v2，删 habits，新增一个多出的 task b.jsonc
  fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), 'local-v2')
  fs.unlinkSync(path.join(sharedDir, 'habits.jsonc'))
  fs.writeFileSync(path.join(sharedDir, 'deploy-tasks', 'b.jsonc'), 'extra')

  // 1) missing 模式：只补缺（补回 habits，不动 profiles/b.jsonc，跳过 settings.json）
  const impMissing = await importCliSnapshot(exportRoot, 'missing')
  assert.deepEqual(impMissing.added, ['habits.jsonc'])
  assert.deepEqual(impMissing.skippedExisting, ['deploy-tasks/a.jsonc', 'profiles.jsonc'])
  assert.equal(impMissing.settingsSkipped, true)
  assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), 'local-v2')
  assert.equal(fs.existsSync(path.join(sharedDir, 'deploy-tasks', 'b.jsonc')), true)

  // 2) overwrite 模式：先备份本机旧值 → 覆盖 profiles → 删多出的 b.jsonc → 跳过 settings.json
  const impOver = await importCliSnapshot(exportRoot, 'overwrite')
  assert.ok(impOver.backupDir && fs.existsSync(path.join(impOver.backupDir, 'profiles.jsonc')))
  assert.equal(fs.readFileSync(path.join(impOver.backupDir!, 'profiles.jsonc'), 'utf8'), 'local-v2')
  assert.deepEqual(impOver.overwritten, ['deploy-tasks/a.jsonc', 'habits.jsonc', 'profiles.jsonc'])
  assert.deepEqual(impOver.deleted, ['deploy-tasks/b.jsonc'])
  assert.equal(impOver.settingsSkipped, true)
  assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), 'v1')
  assert.equal(fs.existsSync(path.join(sharedDir, 'deploy-tasks', 'b.jsonc')), false)
})

// ───────────────────────── 测试：WebDAV 真流转 + settings.json 隔离 ─────────────────────────

test('WebDAV 全流程 + settings.json 隔离：test / upload / both / 冲突跳过 / download，绝不误删扩展 settings.json', async () => {
  const dav = await startFakeWebDav({ username: 'u', password: 'pw' })
  try {
    // 模拟 VS Code 扩展之前已经把 settings.json 同步到了同一个 WebDAV 目录
    dav.files.set('/dav/bastion-sync/settings.json', Buffer.from('{"bastion.tailLines":200}\n'))
    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), '[{"name":"s1"}]')

    saveCliSyncMethodConfig('webdav', { url: dav.url, username: 'u' })
    const t = await testCliCloudSync({ method: 'webdav', password: 'pw' })
    assert.equal(t.ok, true)

    // 1) upload：把 profiles.jsonc 传上去；远端的 settings.json 必须原样保留！
    const up = await runCliCloudSync({ method: 'webdav', direction: 'upload', password: 'pw' })
    assert.deepEqual(up.result.uploaded, ['profiles.jsonc'])
    assert.deepEqual(up.result.deletedRemote, [])
    assert.equal(dav.files.has('/dav/bastion-sync/settings.json'), true, 'CLI upload 绝不能删除扩展的 settings.json')
    assert.equal(dav.files.get('/dav/bastion-sync/profiles.jsonc')?.toString('utf8'), '[{"name":"s1"}]')

    // 2) 双方都改 profiles.jsonc → plan 与 both 检出 both-changed 冲突，两边不动
    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), '[{"name":"local-edit"}]')
    dav.files.set('/dav/bastion-sync/profiles.jsonc', Buffer.from('[{"name":"remote-edit"}]'))

    const planned = await planCliCloudSync({ method: 'webdav', direction: 'both', password: 'pw' })
    assert.equal(planned.plan.conflicts.length, 1)
    assert.equal(planned.plan.conflicts[0].reason, 'both-changed')

    const both = await runCliCloudSync({ method: 'webdav', direction: 'both', password: 'pw' })
    assert.equal(both.result.conflicts.length, 1)
    assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), '[{"name":"local-edit"}]')
    assert.equal(dav.files.get('/dav/bastion-sync/profiles.jsonc')?.toString('utf8'), '[{"name":"remote-edit"}]')

    // 3) 用 download 解决冲突：本机旧值先备份，拉下远端版本，state 更新
    const dl = await runCliCloudSync({ method: 'webdav', direction: 'download', password: 'pw' })
    assert.deepEqual(dl.result.downloaded, ['profiles.jsonc'])
    assert.equal(dl.localBackupExists, true)
    assert.equal(fs.readFileSync(path.join(dl.localBackupDir, 'profiles.jsonc'), 'utf8'), '[{"name":"local-edit"}]')
    assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), '[{"name":"remote-edit"}]')
    assert.ok(readCliSyncState().targets[dl.targetKey]?.files['profiles.jsonc'])
  } finally {
    await dav.close()
  }
})

// ───────────────────────── 测试：SFTP provider ─────────────────────────

test('engine/cloudSyncSftp：路径规范化、仅直连档案校验、假 SFTP 读写删备份与 end() 清理', async () => {
  assert.equal(defaultEngineRemoteDir({ username: 'alice' }), '/home/alice/bastion-sync')
  assert.equal(normalizeEngineRemoteDir('~/my-sync/', 'alice'), '/home/alice/my-sync')
  assert.throws(() => normalizeEngineRemoteDir('relative/path', 'alice'), /绝对路径/)
  assert.throws(() => normalizeEngineRemoteDir('~bob/sync', 'alice'), /不支持 ~用户名/)

  const profiles: EngineProfile[] = [
    { name: 'direct-srv', host: '10.0.0.1', port: 22, username: 'alice', authMethod: 'key', mode: 'direct', jump: 'gw', aliases: ['ds'] },
    { name: 'bastion-srv', host: '10.0.0.2', port: 22, username: 'alice', authMethod: 'key', mode: 'bastion' }
  ]
  assert.equal(resolveEngineSftpProfile(profiles, 'ds').name, 'direct-srv')
  assert.throws(() => resolveEngineSftpProfile(profiles, 'bastion-srv'), /只支持直连档案/)
  assert.throws(() => resolveEngineSftpProfile(profiles, 'nope'), /找不到连接档案/)

  const fake = createFakeSftp()
  let clientEnded = false
  const fakeClient = {
    end() {
      clientEnded = true
    }
  } as unknown as Client

  const probe = await probeEngineSftpConnection({
    profile: 'ds',
    remoteDir: '~/sync-box',
    profiles,
    connectClient: async () => ({ client: fakeClient }),
    openSftpFn: async () => fake.sftp
  })
  assert.equal(probe.ok, true)
  assert.equal(fake.ended(), true)
  assert.equal(clientEnded, true)

  // 用 SFTP 跑真实 upload + download + settings.json 保护
  const fake2 = createFakeSftp()
  fake2.files.set('/home/alice/sync-box/settings.json', Buffer.from('{"bastion.tailLines":99}'))
  fs.writeFileSync(path.join(sharedDir, 'habits.jsonc'), '{"x":1}')
  saveCliSyncMethodConfig('sftp', { profile: 'ds', remoteDir: '~/sync-box' })
  const r = await runCliCloudSync({
    method: 'sftp',
    direction: 'upload',
    profiles,
    sftpTestDeps: {
      connectClient: async () => ({ client: { end: () => undefined } as unknown as Client }),
      openSftpFn: async () => fake2.sftp
    }
  })
  assert.deepEqual(r.result.uploaded, ['habits.jsonc'])
  assert.equal(fake2.files.get('/home/alice/sync-box/habits.jsonc')?.toString('utf8'), '{"x":1}')
  assert.equal(fake2.files.has('/home/alice/sync-box/settings.json'), true, 'SFTP 上传也不删扩展的 settings.json')
  assert.equal(fake2.ended(), true)

  // 确保 createEngineSftpRemote 拒绝非白名单写入
  const rem = createEngineSftpRemote({
    profile: 'ds',
    profiles,
    connectClient: async () => ({ client: { end: () => undefined } as unknown as Client }),
    openSftpFn: async () => fake2.sftp
  })
  await assert.rejects(() => rem.put('mcp.json', Buffer.from('bad')), /拒绝写入非白名单/)
  await rem.end()
})

// ───────────────────────── 测试：CLI `sync` 子命令 ─────────────────────────

test('CLI sync 子命令：config / status / test / upload / dry-run / 冲突退出码 3 / export / import', async () => {
  const dav = await startFakeWebDav({ username: 'cli', password: 'secret' })
  try {
    const execCli = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
      let out = ''
      let err = ''
      const code = await runSyncCommand(args, {
        readSecret: async () => '',
        passwordTable: { [CLI_SECRET_WEBDAV_KEY]: 'secret' },
        stdout: (s) => {
          out += s
        },
        stderr: (s) => {
          err += s
        }
      })
      return { code, out, err }
    }

    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), '[{"name":"cli-p1"}]')

    const c1 = await execCli(['config', 'webdav', '--url', dav.url, '--username', 'cli', '--json'])
    assert.equal(c1.code, 0)
    assert.equal(JSON.parse(c1.out).ok, true)

    const st = await execCli(['status', '--json'])
    assert.equal(st.code, 0)
    assert.deepEqual(JSON.parse(st.out).localFiles, ['profiles.jsonc'])

    const t = await execCli(['test', 'webdav', '--json'])
    assert.equal(t.code, 0)
    assert.equal(JSON.parse(t.out).ok, true)

    const dry = await execCli(['upload', 'webdav', '--dry-run', '--json'])
    assert.equal(dry.code, 0)
    assert.equal(JSON.parse(dry.out).plan.actions[0].op, 'upload')

    const up = await execCli(['upload', 'webdav', '--json'])
    assert.equal(up.code, 0)
    assert.deepEqual(JSON.parse(up.out).result.uploaded, ['profiles.jsonc'])

    // 制造冲突 → both 返回退出码 3
    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), 'local-chg')
    dav.files.set('/dav/bastion-sync/profiles.jsonc', Buffer.from('remote-chg'))
    const conflict = await execCli(['both', 'webdav', '--json'])
    assert.equal(conflict.code, 3, '冲突退出码应为 3')
    assert.equal(JSON.parse(conflict.out).result.conflicts.length, 1)

    // export / import 子命令
    const snapDir = path.join(home, 'cli-snap')
    const ex = await execCli(['export', snapDir, '--json'])
    assert.equal(ex.code, 0)
    assert.deepEqual(JSON.parse(ex.out).files, ['profiles.jsonc'])

    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), 'before-import')
    const im = await execCli(['import', snapDir, '--mode', 'overwrite', '--json'])
    assert.equal(im.code, 0)
    assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), 'local-chg')

    // 清除配置
    const clr = await execCli(['config', 'webdav', '--clear'])
    assert.equal(clr.code, 0)
    assert.equal(readCliSyncConfig().webdav, undefined)
  } finally {
    await dav.close()
  }
})

// ───────────────────────── 测试：ui 后端 `/api/cloud-sync/*` 路由 ─────────────────────────

async function withRouteServer(
  handler: ExtraRouteHandler,
  ctx: ExtraRouteCtx,
  run: (base: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    Promise.resolve(handler(req, res, url, ctx)).then((handled) => {
      if (!handled && !res.headersSent) res.writeHead(418).end('unhandled')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('ui 后端路由 /api/cloud-sync/*：config CRUD / test / plan / run / export / import 与错误处理', async () => {
  const dav = await startFakeWebDav({ username: 'ui', password: 'uipw' })
  const handler = createCloudSyncRoutes()
  const ctx: ExtraRouteCtx = {
    profiles: [],
    secrets: async (k) => (k === CLI_SECRET_WEBDAV_KEY ? 'uipw' : ''),
    log: () => undefined,
    host: null as unknown as ExtraRouteCtx['host'],
    sharedDir
  }

  try {
    fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), '[{"name":"ui-p"}]')
    await withRouteServer(handler, ctx, async (base) => {
      // 非 cloud-sync 路由返回 false（418）
      const pass = await fetch(base + '/api/other')
      assert.equal(pass.status, 418)

      // POST /api/cloud-sync/config
      const saveRes = await fetch(base + '/api/cloud-sync/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'webdav', config: { url: dav.url, username: 'ui' } })
      })
      assert.equal(saveRes.status, 200)
      assert.equal(((await saveRes.json()) as any).ok, true)

      // GET /api/cloud-sync/config
      const cfgRes = await fetch(base + '/api/cloud-sync/config')
      const cfgBody = (await cfgRes.json()) as any
      assert.equal(cfgRes.status, 200)
      assert.equal(cfgBody.config.webdav.url, dav.url)
      assert.deepEqual(cfgBody.localFiles, ['profiles.jsonc'])

      // POST /api/cloud-sync/test（走 ctx.secrets 取 uipw）
      const testRes = await fetch(base + '/api/cloud-sync/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'webdav' })
      })
      assert.equal(((await testRes.json()) as any).ok, true)

      // POST /api/cloud-sync/plan
      const planRes = await fetch(base + '/api/cloud-sync/plan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'webdav', direction: 'upload' })
      })
      const planBody = (await planRes.json()) as any
      assert.equal(planBody.ok, true)
      assert.equal(planBody.plan.actions[0].op, 'upload')

      // POST /api/cloud-sync/run
      const runRes = await fetch(base + '/api/cloud-sync/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'webdav', direction: 'upload' })
      })
      const runBody = (await runRes.json()) as any
      assert.equal(runBody.ok, true)
      assert.deepEqual(runBody.result.uploaded, ['profiles.jsonc'])
      assert.match(runBody.summary, /WebDAV/)

      // POST /api/cloud-sync/export & import
      const snapOut = path.join(home, 'route-snap')
      const expRes = await fetch(base + '/api/cloud-sync/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destDir: snapOut })
      })
      assert.equal(((await expRes.json()) as any).ok, true)

      fs.writeFileSync(path.join(sharedDir, 'profiles.jsonc'), 'changed')
      const impRes = await fetch(base + '/api/cloud-sync/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pickedDir: snapOut, mode: 'overwrite' })
      })
      assert.equal(((await impRes.json()) as any).ok, true)
      assert.equal(fs.readFileSync(path.join(sharedDir, 'profiles.jsonc'), 'utf8'), '[{"name":"ui-p"}]')

      // DELETE /api/cloud-sync/config?method=webdav
      const delRes = await fetch(base + '/api/cloud-sync/config?method=webdav', { method: 'DELETE' })
      const delBody = (await delRes.json()) as any
      assert.equal(delBody.ok, true)
      assert.equal(delBody.removedTargets.length, 1)

      // 错误分支：非法 method / 405 / 404
      const badMethod = await fetch(base + '/api/cloud-sync/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'ftp', direction: 'both' })
      })
      assert.equal(badMethod.status, 400)

      const wrongVerb = await fetch(base + '/api/cloud-sync/run', { method: 'GET' })
      assert.equal(wrongVerb.status, 405)

      const notFound = await fetch(base + '/api/cloud-sync/unknown')
      assert.equal(notFound.status, 404)
    })
  } finally {
    await dav.close()
  }
})
