// 云同步扩展胶水（src/cloudSync/**）单测：本机文件/设置/备份/状态/配置密钥/快照导入导出/SFTP 纯辅助。
// 真机 WebDAV/S3/SFTP + UI 流程由 `C:/Temp/cloud-sync-e2e.cjs` 覆盖；这里不联网、不起连接。
import '../testkit/vscode-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { configDir } from '../core/config'
import { SYNC_SETTINGS_FILE, readSnapshot } from '../core/cloudSync'
import * as cs from '../cloudSync'

const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, unknown> } }
}

interface TestEnv {
  root: string
  shared: string
  storage: string
  secrets: Map<string, string>
  settings: Map<string, unknown>
  updates: Array<{ key: string; value: unknown; target: unknown }>
  ctx: vscode.ExtensionContext
  cleanup(): void
}

/** 每台“机器”：独立临时 shared / globalStorage / secrets / settings；并把全局 getConfiguration 指到它 */
function makeEnv(): TestEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-sync-ext-test-'))
  const shared = path.join(root, 'shared')
  const storage = path.join(root, 'storage')
  fs.mkdirSync(shared, { recursive: true })
  fs.mkdirSync(storage, { recursive: true })
  process.env.BASTIONSHELL_SHARED_DIR = shared
  const secrets = new Map<string, string>()
  const settings = new Map<string, unknown>()
  const updates: Array<{ key: string; value: unknown; target: unknown }> = []
  const ctx = {
    subscriptions: [],
    extensionPath: path.join(__dirname, '..', '..'),
    extensionUri: { fsPath: path.join(__dirname, '..', '..'), scheme: 'file' },
    globalStorageUri: { fsPath: storage, scheme: 'file' },
    storageUri: { fsPath: storage, scheme: 'file' },
    globalState: { get: () => undefined, update: async () => {}, keys: () => [] },
    workspaceState: { get: () => undefined, update: async () => {}, keys: () => [] },
    secrets: {
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => {
        secrets.set(k, v)
      },
      delete: async (k: string) => {
        secrets.delete(k)
      },
      onDidChange: () => ({ dispose() {} })
    },
    extension: { packageJSON: PKG }
  } as unknown as vscode.ExtensionContext
  ;(vscode.workspace as unknown as { getConfiguration: unknown }).getConfiguration = (section?: string) => ({
    get: (k: string, def?: unknown) => {
      const full = section ? `${section}.${k}` : k
      return settings.has(full) ? settings.get(full) : def
    },
    inspect: (k: string) => {
      const full = section ? `${section}.${k}` : k
      return { key: full, globalValue: settings.get(full), defaultValue: undefined }
    },
    update: async (k: string, v: unknown, target?: unknown) => {
      const full = section ? `${section}.${k}` : k
      updates.push({ key: full, value: v, target })
      if (v === undefined) settings.delete(full)
      else settings.set(full, v)
    }
  })
  return { root, shared, storage, secrets, settings, updates, ctx, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function putShared(env: TestEnv, rel: string, text: string | Buffer): void {
  const fp = path.join(env.shared, ...rel.split('/'))
  fs.mkdirSync(path.dirname(fp), { recursive: true })
  fs.writeFileSync(fp, text)
}

const PROFILES_RAW = '// 原样注释 + 中文 + jump\n[\n  { "name": "e2e", "host": "127.0.0.1", "port": 22, "username": "u", "authMethod": "key", "mode": "direct", "jump": "跳板" }\n]\n'
const HABITS_RAW = '// 习惯\n[{"id":"h","note":"中文"}]\n'

test('makeStamp 格式 YYYYMMDD-HHmmss；uniqueStamp 同一秒重复自动 -2/-3', () => {
  assert.equal(cs.makeStamp(new Date(2026, 11, 28, 9, 5, 7)), '20261228-090507')
  const env = makeEnv()
  try {
    const base = '20261228-090507'
    assert.equal(cs.uniqueStamp(base), base)
    fs.mkdirSync(path.join(cs.localBackupsRoot(), base), { recursive: true })
    assert.equal(cs.uniqueStamp(base), `${base}-2`)
    fs.mkdirSync(path.join(cs.localBackupsRoot(), `${base}-2`), { recursive: true })
    assert.equal(cs.uniqueStamp(base), `${base}-3`)
    assert.equal(cs.localBackupsRoot(), path.join(configDir(), 'backups', 'cloud-sync'))
  } finally {
    env.cleanup()
  }
})

test('normalizeRemoteDir：默认 /home/<user>/bastion-sync、~ 展开、去尾斜杠、相对路径报错', () => {
  assert.equal(cs.defaultRemoteDir({ username: 'bob' }), '/home/bob/bastion-sync')
  assert.equal(cs.normalizeRemoteDir('', 'bob'), '/home/bob/bastion-sync')
  assert.equal(cs.normalizeRemoteDir('   ', 'bob'), '/home/bob/bastion-sync')
  assert.equal(cs.normalizeRemoteDir('~', 'bob'), '/home/bob')
  assert.equal(cs.normalizeRemoteDir('~/sync/', 'bob'), '/home/bob/sync')
  assert.equal(cs.normalizeRemoteDir('/tmp//a/b/', 'bob'), '/tmp/a/b')
  assert.throws(() => cs.normalizeRemoteDir('relative/dir', 'bob'), /绝对路径/)
  assert.throws(() => cs.normalizeRemoteDir('~other/x', 'bob'), /~用户名/)
  assert.equal(cs.normalizeRemoteDir(undefined, 'bob'), '/home/bob/bastion-sync')
})

test('inferS3PathStyle：AWS/阿里云默认 virtual-hosted；rclone/R2/自建用 path-style', () => {
  assert.equal(cs.inferS3PathStyle('http://127.0.0.1:18082'), true)
  assert.equal(cs.inferS3PathStyle('https://s3.us-east-1.amazonaws.com'), false)
  assert.equal(cs.inferS3PathStyle('https://oss-cn-hangzhou.aliyuncs.com'), false)
  assert.equal(cs.inferS3PathStyle('https://acc.r2.cloudflarestorage.com'), true)
})

test('isSyncRelPath：只认 6 根文件 + settings.json + deploy-tasks/*.json(c)（不递归/不认 backup/哨兵）', () => {
  for (const rel of ['profiles.jsonc', 'habits.jsonc', 'dangerRules.jsonc', 'menuHints.jsonc', 'quickCommands.jsonc', 'forwardRules.jsonc', 'settings.json', 'deploy-tasks/中文 任务-部署.jsonc', 'deploy-tasks/a.json', 'deploy-tasks/b.JSONC']) {
    assert.equal(cs.isSyncRelPath(rel), true, rel)
  }
  for (const rel of ['transferHistory.jsonc', 'credentials.json', 'vault-lock.json', 'mcp.json', 'backup/20260101/x/profiles.jsonc', 'deploy-tasks/sub/x.jsonc', 'deploy-tasks/notes.txt', 'deploy-tasks/../x.jsonc', '../profiles.jsonc', 'logs/a.log', 'other.json']) {
    assert.equal(cs.isSyncRelPath(rel), false, rel)
  }
})

test('collectLocalSyncFiles：白名单原样字节 + 虚拟 settings.json（仅显式设置且非排除）+ 不收集哨兵', async () => {
  const env = makeEnv()
  try {
    putShared(env, 'profiles.jsonc', PROFILES_RAW)
    putShared(env, 'habits.jsonc', HABITS_RAW)
    putShared(env, 'deploy-tasks/中文 任务-部署.jsonc', '// 中文任务名\n{"name":"中文 任务"}\n')
    putShared(env, 'deploy-tasks/notes.txt', 'NOT_SYNC')
    putShared(env, 'deploy-tasks/sub/嵌套.jsonc', 'NOT_SYNC')
    putShared(env, 'credentials.json', '{"password":"CRED_SENTINEL"}')
    putShared(env, 'transferHistory.jsonc', '[]')
    putShared(env, 'menuHints.jsonc.bak', 'NOT_SYNC')
    env.settings.set('bastion.debugLevel', 'vv')
    env.settings.set('bastion.tailLines', 500)
    env.settings.set('bastion.uploadOverwrite', 'overwrite')
    env.settings.set('bastion.downloadDir', 'C:/Temp/dl') // 排除
    env.settings.set('bastion.proxy', 'socks5://127.0.0.1:7890') // 排除
    env.settings.set('bastion.sshConfigPath', 'C:/Temp/ssh_config') // 排除
    env.settings.set('bastion.mcpPort', 4567) // 排除
    env.settings.set('other.thing', '非 bastion，不在 package.json 配置键里')
    const files = await cs.collectLocalSyncFiles(env.ctx)
    assert.deepEqual(Object.keys(files).sort(), ['deploy-tasks/中文 任务-部署.jsonc', 'habits.jsonc', 'profiles.jsonc', 'settings.json'])
    assert.equal(files['profiles.jsonc'].toString('utf8'), PROFILES_RAW, '原样字节（含注释/缩进/中文/jump）')
    assert.equal(files['habits.jsonc'].toString('utf8'), HABITS_RAW)
    assert.equal(files['deploy-tasks/中文 任务-部署.jsonc'].toString('utf8'), '// 中文任务名\n{"name":"中文 任务"}\n')
    assert.deepEqual(JSON.parse(files['settings.json'].toString('utf8')), {
      'bastion.debugLevel': 'vv',
      'bastion.tailLines': 500,
      'bastion.uploadOverwrite': 'overwrite'
    })
    // 没有用户显式设置（只有排除项）→ 不产生 settings.json（避免空 settings 覆盖远端）
    env.settings.clear()
    env.settings.set('bastion.proxy', 'socks5://127.0.0.1:7890')
    const onlyExcluded = await cs.collectLocalSyncFiles(env.ctx)
    assert.equal(onlyExcluded['settings.json'], undefined)
    assert.equal(onlyExcluded['credentials.json'], undefined)
    assert.equal(onlyExcluded['transferHistory.jsonc'], undefined)
  } finally {
    env.cleanup()
  }
})

test('createLocalCloud：普通文件写/删、settings.json 应用 Global（不落盘/不删设置）、备份进 backups/cloud-sync', async () => {
  const env = makeEnv()
  try {
    const local = cs.createLocalCloud(env.ctx)
    // 普通文件：写（含 deploy-tasks 中文名）/ 删除
    await local.put('deploy-tasks/中文 任务.jsonc', Buffer.from('// 原样\n{"a":1}\n'))
    assert.equal(fs.readFileSync(path.join(env.shared, 'deploy-tasks', '中文 任务.jsonc'), 'utf8'), '// 原样\n{"a":1}\n')
    await local.put('habits.jsonc', Buffer.from(HABITS_RAW))
    await local.del('habits.jsonc')
    assert.equal(fs.existsSync(path.join(env.shared, 'habits.jsonc')), false)
    await local.del('habits.jsonc') // 不存在不报错
    await assert.rejects(() => local.put('../evil.jsonc', Buffer.from('x')), /非白名单/)
    await assert.rejects(() => local.put('credentials.json', Buffer.from('x')), /非白名单/)
    await assert.rejects(() => local.del('backup/x'), /非白名单/)

    // settings.json：put → config.update(Global)；不落共享目录
    await local.put(SYNC_SETTINGS_FILE, Buffer.from(JSON.stringify({ 'bastion.debugLevel': 'vv', 'bastion.tailLines': 321, 'bastion.proxy': 'socks5://x:1', 'evil.key': 1 })))
    assert.equal(fs.existsSync(path.join(env.shared, 'settings.json')), false, 'settings.json 不落盘')
    assert.equal(local.settingsApplied, 2)
    assert.equal(env.settings.get('bastion.debugLevel'), 'vv')
    assert.equal(env.settings.get('bastion.tailLines'), 321)
    assert.equal(env.settings.has('bastion.proxy'), false, '排除项不写入')
    assert.equal(env.settings.has('evil.key'), false, '非 bastion.* 不写入')
    assert.deepEqual(env.updates.map((u) => u.target), [1, 1], '写 ConfigurationTarget.Global')
    // 部分键失败也继续：把 update 改成对指定 key 抛错
    const orig = (vscode.workspace as unknown as { getConfiguration: (s?: string) => { update: unknown } }).getConfiguration
    ;(vscode.workspace as unknown as { getConfiguration: unknown }).getConfiguration = (section?: string) => {
      const c = (orig as (s?: string) => { update: (k: string, v: unknown, t: unknown) => Promise<void> })(section)
      return {
        ...c,
        update: async (k: string, v: unknown, t: unknown) => {
          if (k === 'tailLines') throw new Error('设置被策略锁定')
          return await c.update(k, v, t)
        }
      }
    }
    await local.put(SYNC_SETTINGS_FILE, Buffer.from(JSON.stringify({ 'bastion.debugLevel': 'v', 'bastion.tailLines': 999 })))
    assert.equal(local.settingsApplied, 3, '部分成功：debugLevel 应用成功计入')
    assert.equal(local.settingsErrors.length, 1)
    assert.match(local.settingsErrors[0].message, /设置被策略锁定/)
    ;(vscode.workspace as unknown as { getConfiguration: unknown }).getConfiguration = orig
    // 全部失败 → 抛错（引擎记 errors，state 不推进）
    ;(vscode.workspace as unknown as { getConfiguration: unknown }).getConfiguration = () => ({ get: () => undefined, inspect: () => ({}), update: async () => { throw new Error('钥匙串不可用') } })
    await assert.rejects(() => local.put(SYNC_SETTINGS_FILE, Buffer.from(JSON.stringify({ 'bastion.debugLevel': 'vv' }))), /应用设置失败/)
    ;(vscode.workspace as unknown as { getConfiguration: unknown }).getConfiguration = orig

    // del(settings.json) → 不删除本机设置（只是不再同步）
    await local.del(SYNC_SETTINGS_FILE)
    assert.equal(env.settings.get('bastion.debugLevel'), 'v')

    // backup：普通文件 + settings.json 都按 rel 写进 backups/cloud-sync/<stamp>/（原样字节）
    await local.backup('habits.jsonc', Buffer.from(HABITS_RAW), '20261228-101010')
    await local.backup(SYNC_SETTINGS_FILE, Buffer.from('{"bastion.debugLevel":"old"}\n'), '20261228-101010')
    await local.backup('deploy-tasks/中文 任务.jsonc', Buffer.from('旧值'), '20261228-101010')
    const bk = path.join(env.shared, 'backups', 'cloud-sync', '20261228-101010')
    assert.equal(fs.readFileSync(path.join(bk, 'habits.jsonc'), 'utf8'), HABITS_RAW)
    assert.equal(fs.readFileSync(path.join(bk, 'settings.json'), 'utf8'), '{"bastion.debugLevel":"old"}\n')
    assert.equal(fs.readFileSync(path.join(bk, 'deploy-tasks', '中文 任务.jsonc'), 'utf8'), '旧值')
    await assert.rejects(() => local.backup('habits.jsonc', Buffer.from('x'), '../evil'), /非法备份戳/)
  } finally {
    env.cleanup()
  }
})

test('配置/密钥/状态：cloud-sync.json 只存非密字段；SecretStorage 两个 secret；state 按 targetKeyFor 各存一份', async () => {
  const env = makeEnv()
  try {
    // 初始：无配置/无 state/坏文件容错
    assert.deepEqual(cs.readSavedConfig(env.ctx), {})
    assert.equal(cs.isMethodConfigured(env.ctx, 'webdav'), false)
    fs.writeFileSync(path.join(env.storage, 'cloud-sync.json'), '{坏 json')
    assert.deepEqual(cs.readSavedConfig(env.ctx), {}, '坏配置按未配置处理，不抛')
    fs.unlinkSync(path.join(env.storage, 'cloud-sync.json'))
    assert.deepEqual(cs.readSyncState(env.ctx).targets, {})

    await cs.saveWebDavConnection(env.ctx, { url: 'http://127.0.0.1:18081/', username: 'syncuser', password: 'syncpass' })
    await cs.saveS3Connection(env.ctx, { endpoint: 'http://127.0.0.1:18082/', region: '', bucket: 'bastion-test', prefix: '/bastion-sync/', accessKeyId: 'AKIA_TEST', secretAccessKey: 'SECRET_TEST', pathStyle: true })
    cs.saveSftpConnection(env.ctx, { profile: 'e2e-sftp', remoteDir: '/tmp/cloud-sync-e2e/' })

    const raw = fs.readFileSync(path.join(env.storage, 'cloud-sync.json'), 'utf8')
    assert.equal(raw.includes('syncpass'), false, '密码不进 cloud-sync.json')
    assert.equal(raw.includes('SECRET_TEST'), false, 'S3 Secret 不进 cloud-sync.json')
    assert.equal(/password|secretAccessKey|privateKey/i.test(raw), false)
    assert.deepEqual(JSON.parse(raw), {
      webdav: { url: 'http://127.0.0.1:18081/', username: 'syncuser', insecureTls: false },
      s3: { endpoint: 'http://127.0.0.1:18082/', region: 'us-east-1', bucket: 'bastion-test', prefix: 'bastion-sync', accessKeyId: 'AKIA_TEST', pathStyle: true },
      sftp: { profile: 'e2e-sftp', remoteDir: '/tmp/cloud-sync-e2e/' }
    })
    assert.equal(env.secrets.get(cs.SECRET_WEBDAV_PASSWORD), 'syncpass')
    assert.equal(env.secrets.get(cs.SECRET_S3_SECRET_KEY), 'SECRET_TEST')
    assert.equal([...env.secrets.keys()].filter((k) => k.startsWith('bastion.sync.sftp')).length, 0, 'SFTP 不另存 secret')

    // 运行时配置合并 secret
    const wd = await cs.getWebDavRuntimeConfig(env.ctx)
    assert.deepEqual(wd, { url: 'http://127.0.0.1:18081/', username: 'syncuser', password: 'syncpass' })
    const s3 = await cs.getS3RuntimeConfig(env.ctx)
    assert.equal(s3?.secretAccessKey, 'SECRET_TEST')
    assert.equal(s3?.prefix, 'bastion-sync')

    // 修改连接：密码留空（undefined）= 保留旧 secret
    await cs.saveWebDavConnection(env.ctx, { url: 'http://127.0.0.1:18081/', username: 'syncuser2', insecureTls: true })
    assert.equal(env.secrets.get(cs.SECRET_WEBDAV_PASSWORD), 'syncpass')
    assert.equal(cs.readSavedConfig(env.ctx).webdav?.insecureTls, true)

    // target keys（与 core targetKeyFor 同口径）
    const wkey = cs.targetKeyOfSaved('webdav', cs.readSavedConfig(env.ctx).webdav!)
    const skey = cs.targetKeyOfSaved('s3', cs.readSavedConfig(env.ctx).s3!)
    const fkey = cs.targetKeyOfSaved('sftp', cs.readSavedConfig(env.ctx).sftp!)
    assert.equal(wkey, 'webdav:http://127.0.0.1:18081/')
    assert.equal(skey, 's3:http://127.0.0.1:18082|bastion-test|bastion-sync', 'endpoint 去尾斜杠、prefix 规范化')
    assert.equal(fkey, 'sftp:e2e-sftp|/tmp/cloud-sync-e2e', 'remoteDir 去尾斜杠')
    cs.saveTargetState(env.ctx, wkey, { lastSyncAt: 100, files: { 'profiles.jsonc': 'h1' } })
    cs.saveTargetState(env.ctx, skey, { lastSyncAt: 200, files: { 'habits.jsonc': 'h2' } })
    cs.saveTargetState(env.ctx, fkey, { lastSyncAt: 300, files: {} })
    const st = cs.readSyncState(env.ctx)
    assert.equal(st.version, 1)
    assert.deepEqual(st.targets[wkey], { lastSyncAt: 100, files: { 'profiles.jsonc': 'h1' } })
    assert.equal(st.targets[skey].lastSyncAt, 200)
    assert.deepEqual(cs.getTargetState(env.ctx, fkey), { lastSyncAt: 300, files: {} })

    // 清除单个方式：删 config 项 + 对应 secret + 该方式全部 state；不动其它方式
    const removed = await cs.clearMethodConfig(env.ctx, 'webdav')
    assert.deepEqual(removed.removedTargets, [wkey])
    assert.equal(cs.readSavedConfig(env.ctx).webdav, undefined)
    assert.equal(env.secrets.has(cs.SECRET_WEBDAV_PASSWORD), false)
    assert.equal(env.secrets.get(cs.SECRET_S3_SECRET_KEY), 'SECRET_TEST')
    assert.deepEqual(Object.keys(cs.readSyncState(env.ctx).targets).sort(), [fkey, skey].sort())
    // 清除剩余：配置删空后 cloud-sync.json 文件删除
    await cs.clearMethodConfig(env.ctx, 's3')
    await cs.clearMethodConfig(env.ctx, 'sftp')
    assert.equal(fs.existsSync(path.join(env.storage, 'cloud-sync.json')), false)
    assert.equal(env.secrets.size, 0)
    assert.deepEqual(cs.readSyncState(env.ctx).targets, {})
  } finally {
    env.cleanup()
  }
})

test('快照导出/导入：export 原样+README+旧目录 .bak-；覆盖本机（先备份/删多出/应用设置）；只补缺（不动已有/不应用设置/不删）', async () => {
  // ── 源机器：导出 ──
  const src = makeEnv()
  let exported: { dir: string; files: Record<string, Buffer>; backedUpOld?: string }
  try {
    putShared(src, 'profiles.jsonc', PROFILES_RAW)
    putShared(src, 'habits.jsonc', HABITS_RAW)
    putShared(src, 'deploy-tasks/中文 任务.jsonc', '// 部署\n{"name":"中文 任务"}\n')
    putShared(src, 'transferHistory.jsonc', '[]')
    src.settings.set('bastion.debugLevel', 'vv')
    src.settings.set('bastion.tailLines', 500)
    src.settings.set('bastion.proxy', 'socks5://127.0.0.1:7890')
    const dest = path.join(src.root, 'export-dest')
    const r1 = await cs.exportLocalSnapshot(src.ctx, dest)
    assert.deepEqual(r1.files, ['deploy-tasks/中文 任务.jsonc', 'habits.jsonc', 'profiles.jsonc', 'settings.json'])
    assert.equal(r1.backedUpOld, undefined)
    const outDir = path.join(dest, 'bastion-sync')
    assert.equal(r1.dir, outDir)
    assert.equal(fs.readFileSync(path.join(outDir, 'profiles.jsonc'), 'utf8'), PROFILES_RAW)
    assert.equal(fs.readFileSync(path.join(outDir, 'habits.jsonc'), 'utf8'), HABITS_RAW)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'settings.json'), 'utf8')), { 'bastion.debugLevel': 'vv', 'bastion.tailLines': 500 })
    const readme = fs.readFileSync(path.join(outDir, 'README.txt'), 'utf8')
    assert.match(readme, /不含任何密码/)
    assert.match(readme, /从文件夹导入/)
    assert.equal(fs.existsSync(path.join(outDir, 'transferHistory.jsonc')), false)
    // 再导出 → 旧目录整体改名 .bak-<stamp>，不是删
    const r2 = await cs.exportLocalSnapshot(src.ctx, dest)
    assert.ok(r2.backedUpOld)
    assert.ok(path.basename(r2.backedUpOld!).startsWith('bastion-sync.bak-'))
    assert.equal(fs.readFileSync(path.join(r2.backedUpOld!, 'profiles.jsonc'), 'utf8'), PROFILES_RAW)
    assert.equal(fs.readFileSync(path.join(outDir, 'profiles.jsonc'), 'utf8'), PROFILES_RAW)
    exported = { dir: r2.dir, files: (await readSnapshot(dest)).files, backedUpOld: r2.backedUpOld }
  } finally {
    src.cleanup()
  }

  // ── 目标C：覆盖本机 ──
  const c = makeEnv()
  try {
    putShared(c, 'profiles.jsonc', '// C 的旧 profiles\n[]\n')
    putShared(c, 'menuHints.jsonc', '// C 独有的 menuHints（快照没有 → 删除并备份）\n[]\n')
    putShared(c, 'deploy-tasks/旧任务.jsonc', '{"name":"旧任务"}\n')
    putShared(c, 'transferHistory.jsonc', '// 非同步文件，导入不应碰到\n[]\n')
    c.settings.set('bastion.debugLevel', 'info')
    c.settings.set('bastion.uploadOverwrite', 'rename')
    c.settings.set('bastion.proxy', 'socks5://127.0.0.1:7777')

    const s = await cs.applySnapshotImport(c.ctx, exported.files, 'overwrite')
    assert.equal(s.mode, 'overwrite')
    assert.deepEqual(s.added.sort(), ['deploy-tasks/中文 任务.jsonc', 'habits.jsonc'])
    assert.deepEqual(s.overwritten, ['profiles.jsonc'])
    assert.deepEqual(s.deleted.sort(), ['deploy-tasks/旧任务.jsonc', 'menuHints.jsonc'])
    assert.equal(s.settingsApplied, 2)
    assert.equal(s.errors.length, 0)
    assert.ok(s.backupDir && fs.existsSync(s.backupDir))
    assert.ok(s.backupDir!.startsWith(path.join(c.shared, 'backups', 'cloud-sync')))
    // 本机旧值全部进备份（含旧 settings.json）
    assert.equal(fs.readFileSync(path.join(s.backupDir!, 'profiles.jsonc'), 'utf8'), '// C 的旧 profiles\n[]\n')
    assert.equal(fs.readFileSync(path.join(s.backupDir!, 'menuHints.jsonc'), 'utf8'), '// C 独有的 menuHints（快照没有 → 删除并备份）\n[]\n')
    assert.equal(fs.readFileSync(path.join(s.backupDir!, 'deploy-tasks', '旧任务.jsonc'), 'utf8'), '{"name":"旧任务"}\n')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.backupDir!, 'settings.json'), 'utf8')), { 'bastion.debugLevel': 'info', 'bastion.uploadOverwrite': 'rename' })
    // 本机结果
    assert.equal(fs.readFileSync(path.join(c.shared, 'profiles.jsonc'), 'utf8'), PROFILES_RAW)
    assert.equal(fs.readFileSync(path.join(c.shared, 'habits.jsonc'), 'utf8'), HABITS_RAW)
    assert.equal(fs.readFileSync(path.join(c.shared, 'deploy-tasks', '中文 任务.jsonc'), 'utf8'), '// 部署\n{"name":"中文 任务"}\n')
    assert.equal(fs.existsSync(path.join(c.shared, 'menuHints.jsonc')), false)
    assert.equal(fs.existsSync(path.join(c.shared, 'deploy-tasks', '旧任务.jsonc')), false)
    assert.equal(fs.existsSync(path.join(c.shared, 'transferHistory.jsonc')), true, '非同步文件不动')
    assert.equal(c.settings.get('bastion.debugLevel'), 'vv')
    assert.equal(c.settings.get('bastion.tailLines'), 500)
    assert.equal(c.settings.get('bastion.uploadOverwrite'), 'rename', '未列出的设置不删除')
    assert.equal(c.settings.get('bastion.proxy'), 'socks5://127.0.0.1:7777', '本机相关设置保留')
    assert.equal(c.updates.every((u) => u.target === 1), true)
    assert.equal(fs.existsSync(path.join(c.storage, 'cloud-sync-state.json')), false, '导入不改 state（未产生 state）')
  } finally {
    c.cleanup()
  }

  // ── 目标D：只补缺 ──
  const d = makeEnv()
  try {
    const D_OWN = '// D 自己的 habits\n[{"id":"d"}]\n'
    putShared(d, 'habits.jsonc', D_OWN)
    putShared(d, 'deploy-tasks/本机任务.jsonc', '{"name":"D 本机"}\n')
    d.settings.set('bastion.debugLevel', 'info')
    const s = await cs.applySnapshotImport(d.ctx, exported.files, 'missing')
    assert.equal(s.mode, 'missing')
    assert.deepEqual(s.added.sort(), ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
    assert.deepEqual(s.skippedExisting, ['habits.jsonc'])
    assert.equal(s.deleted.length, 0)
    assert.equal(s.settingsSkipped, true)
    assert.equal(s.settingsApplied, 0)
    assert.equal(s.backupDir, undefined)
    assert.equal(fs.readFileSync(path.join(d.shared, 'habits.jsonc'), 'utf8'), D_OWN, '已有文件一律不动')
    assert.equal(fs.existsSync(path.join(d.shared, 'deploy-tasks', '本机任务.jsonc')), true, '不删任何东西')
    assert.equal(fs.readFileSync(path.join(d.shared, 'profiles.jsonc'), 'utf8'), PROFILES_RAW, '缺失的补齐')
    assert.equal(d.settings.get('bastion.debugLevel'), 'info', '只补缺不应用 settings')
    assert.equal(d.settings.has('bastion.tailLines'), false)
    assert.equal(d.updates.length, 0)
    assert.equal(fs.existsSync(path.join(d.shared, 'backups', 'cloud-sync')), false, '只补缺不备份（不覆盖任何东西）')
  } finally {
    d.cleanup()
  }
})

test('结果文案：数量/文件清单/冲突原因/备份位置/错误；冲突原因中文标签', () => {
  assert.equal(cs.conflictReasonLabel('both-changed'), '两边都改了')
  assert.equal(cs.conflictReasonLabel('first-sync'), '首次同步两边内容不同')
  assert.equal(cs.conflictReasonLabel('delete-vs-change'), '一边删了、另一边改了')
  assert.equal(
    cs.formatConflictList([{ relPath: 'a.jsonc', reason: 'both-changed' }, { relPath: 'b.jsonc', reason: 'first-sync' }]),
    'a.jsonc（两边都改了）、b.jsonc（首次同步两边内容不同）'
  )
  const outcome: cs.MethodSyncOutcome = {
    method: 'webdav',
    direction: 'both',
    result: { uploaded: ['habits.jsonc'], downloaded: ['quickCommands.jsonc'], deletedLocal: [], deletedRemote: ['deploy-tasks/旧.json'], skipped: ['x'], conflicts: [{ relPath: 'y.jsonc', reason: 'both-changed' }], errors: [], backupStamp: '20261228-120000' },
    state: { lastSyncAt: 1, files: {} },
    targetKey: 'webdav:http://x/',
    stamp: '20261228-120000',
    localBackupDir: '/tmp/shared/backups/cloud-sync/20261228-120000',
    localBackupExists: false,
    remoteBackupLocation: 'http://x/bastion-sync/backup/20261228-120000/',
    settingsApplied: 2,
    settingsErrors: [],
    stateFile: '/tmp/storage/cloud-sync-state.json',
    config: { url: 'http://x/', username: 'u' }
  }
  const s = cs.formatSyncSummary(outcome)
  assert.match(s.text, /WebDAV 双向同步完成：上传 1 个、下载 1 个、删除远端 1 个、删除本机 0 个、未变\/跳过 1 个、冲突 1 个/)
  assert.match(s.text, /上传：habits\.jsonc/)
  assert.match(s.text, /下载：quickCommands\.jsonc/)
  assert.match(s.text, /删除远端：deploy-tasks\/旧\.json/)
  assert.match(s.text, /冲突（本次未改动，两边保持原样）：y\.jsonc（两边都改了）/)
  assert.match(s.text, /已应用 2 项/)
  assert.match(s.text, /备份戳 20261228-120000/)
  assert.match(s.text, /http:\/\/x\/bastion-sync\/backup\/20261228-120000\//)
  assert.match(s.text, /cloud-sync-state\.json/)
  assert.equal(s.hasErrors, false)
  assert.equal(s.hasConflicts, true)

  const withErr = cs.formatSyncSummary({
    ...outcome,
    result: { ...outcome.result, conflicts: [], errors: [{ relPath: 'profiles.jsonc', message: '写入失败（磁盘只读）' }] },
    stateError: 'state 写入失败'
  })
  assert.equal(withErr.hasErrors, true)
  assert.match(withErr.text, /错误 1 个/)
  assert.match(withErr.text, /profiles\.jsonc：写入失败（磁盘只读）/)
  assert.match(withErr.text, /同步状态写入失败/)
})

test('SFTP 错误路径（不联网）：找不到档案 / 非直连档案 / 相对远端目录都抛可读中文', () => {
  const env = makeEnv()
  try {
    putShared(
      env,
      'profiles.jsonc',
      JSON.stringify([
        { name: 'direct-ok', host: '127.0.0.1', port: 2222, username: 'u', authMethod: 'key', mode: 'direct' },
        { name: 'bastion-only', host: '10.0.0.1', port: 22, username: 'u', authMethod: 'password', mode: 'bastion' },
        { name: 'legacy-no-mode', host: '10.0.0.2', port: 22, username: 'u', authMethod: 'password' }
      ])
    )
    assert.throws(() => cs.createSftpRemote(env.ctx, { profile: '不存在', remoteDir: '/tmp/x' }), /找不到连接档案「不存在」/)
    assert.throws(() => cs.createSftpRemote(env.ctx, { profile: 'bastion-only', remoteDir: '/tmp/x' }), /只支持直连档案（mode=direct，可带 jump 跳板机）/)
    assert.throws(() => cs.createSftpRemote(env.ctx, { profile: 'legacy-no-mode', remoteDir: '/tmp/x' }), /只支持直连档案/)
    // 直连档案（按 name 或 alias 都能找到），目录规范化后再校验
    assert.equal(cs.resolveSftpProfile(env.ctx, 'direct-ok').name, 'direct-ok')
    assert.throws(() => cs.createSftpRemote(env.ctx, { profile: 'direct-ok', remoteDir: 'relative/dir' }), /远端目录必须是绝对路径/)
    const r = cs.createSftpRemote(env.ctx, { profile: 'direct-ok', remoteDir: '~/sync/' })
    assert.equal(r.remoteDir, '/home/u/sync')
    assert.equal(r.profileName, 'direct-ok')
    // 友好错误翻译：认证/拒连/超时/权限/主机解析 → 中文提示（保留原始信息）
    const prof = { name: 'p', username: 'u', host: 'h', port: 22 }
    assert.match(cs.friendlySftpError(new Error('All configured authentication methods failed'), prof, '连接'), /认证失败/)
    assert.match(cs.friendlySftpError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }), prof, '连接'), /连接被拒绝/)
    assert.match(cs.friendlySftpError(Object.assign(new Error('getaddrinfo ENOTFOUND h'), { code: 'ENOTFOUND' }), prof, '连接'), /无法解析主机/)
    assert.match(cs.friendlySftpError(new Error('Permission denied'), prof, '读取远端目录'), /权限不足/)
  } finally {
    env.cleanup()
  }
})
