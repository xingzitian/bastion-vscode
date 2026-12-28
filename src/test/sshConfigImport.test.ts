// 「从 ~/.ssh/config 导入档案」命令级测试：预览清单、默认不勾同名、覆盖/跳过、Proxy* 跳过并提示
import '../testkit/vscode-stub'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type * as vscode from 'vscode'
import { infoMessages, warningMessages, quickPickCalls, queueQuickPickResponse, queueWarningResponse } from '../testkit/vscode-stub'
import { cleanupTempHome, useTempHome } from '../testkit/env'
import { importSshConfig } from '../sshConfigImport'
import { getProfiles, type ConnectionProfile } from '../profiles'
import { ctx as stateCtx, setCtx, setProfilesProvider } from '../state'

const home = useTempHome()
const sshDir = path.join(home, '.ssh')
const cfgFile = path.join(sshDir, 'config')
const profilesFile = path.join(home, '.bastionshell', 'profiles.jsonc')

let refreshed = 0

function makeCtx(): vscode.ExtensionContext {
  const store = new Map<string, unknown>()
  return {
    subscriptions: [],
    extensionPath: home,
    extensionUri: { fsPath: home, toString: () => 'file://' + home, path: home, scheme: 'file' },
    globalState: {
      get: (k: string, d?: unknown) => (store.has(k) ? store.get(k) : d),
      update: async (k: string, v: unknown) => {
        store.set(k, v)
      },
      keys: () => [...store.keys()]
    },
    workspaceState: { get: (_k: string, d?: unknown) => d, update: async () => undefined, keys: () => [] },
    secrets: {
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined,
      onDidChange: () => ({ dispose(): void {} })
    }
  } as unknown as vscode.ExtensionContext
}

function resetMessages(): void {
  infoMessages.length = 0
  warningMessages.length = 0
  quickPickCalls.length = 0
}

function writeConfig(text: string): void {
  fs.mkdirSync(sshDir, { recursive: true })
  fs.writeFileSync(cfgFile, text)
  if (!fs.existsSync(path.join(sshDir, 'id_ed25519'))) fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'KEY')
}

function readProfiles(): ConnectionProfile[] {
  return getProfiles(stateCtx)
}

const configV1 = [
  'Host prod-web',
  '  HostName 10.0.0.5',
  '  User deploy',
  '  Port 2222',
  '  IdentityFile ~/.ssh/id_ed25519',
  '',
  'Host via-jump',
  '  HostName 10.0.0.6',
  '  ProxyJump jumphost',
  '',
  'Host db',
  '  HostName db.internal'
].join('\n')

function setup(initialProfiles: ConnectionProfile[] = []): void {
  resetMessages()
  fs.rmSync(path.join(home, '.bastionshell'), { recursive: true, force: true })
  if (initialProfiles.length > 0) {
    fs.mkdirSync(path.dirname(profilesFile), { recursive: true })
    fs.writeFileSync(profilesFile, JSON.stringify(initialProfiles, null, 2))
  }
  fs.rmSync(sshDir, { recursive: true, force: true })
  writeConfig(configV1)
  setCtx(makeCtx())
  setProfilesProvider({ refresh: () => (refreshed += 1) } as never)
  // 用 stub 的配置覆盖：显式指向临时目录里的 config
  const { configValues } = require('../testkit/vscode-stub') as typeof import('../testkit/vscode-stub')
  configValues.set('bastion.sshConfigPath', cfgFile)
}

after(() => {
  cleanupTempHome(home)
})

test('首次导入：预览清单带说明；ProxyJump 主机跳过并提示；默认只勾可导入且不冲突的', async () => {
  setup()
  // 模拟用户直接点"确定"：只接受默认勾选的（picked=true）
  queueQuickPickResponse((items: Array<{ picked?: boolean; label: string }>) => items.filter((i) => i.picked))
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['db', 'prod-web'], 'via-jump 不该被导入')
  const web = profiles.find((p) => p.name === 'prod-web')!
  assert.equal(web.host, '10.0.0.5')
  assert.equal(web.username, 'deploy')
  assert.equal(web.port, 2222)
  assert.equal(web.mode, 'direct')
  assert.equal(web.authMethod, 'key')
  assert.equal(web.privateKeyPath, path.join(sshDir, 'id_ed25519'))
  assert.ok(fs.existsSync(profilesFile), '应当写盘')
  assert.equal(refreshed, 1, '写盘后要刷新档案树')

  const pickItems = quickPickCalls[0].items as Array<{ label: string; description?: string; detail?: string; picked?: boolean }>
  const jumpItem = pickItems.find((i) => i.label === 'via-jump')
  assert.equal(jumpItem, undefined, 'ProxyJump 主机不进可勾选列表')
  const webItem = pickItems.find((i) => i.label === 'prod-web')!
  assert.equal(webItem.picked, true)
  assert.match(webItem.description ?? '', /deploy@10\.0\.0\.5:2222/)
  assert.match(webItem.detail ?? '', /私钥/)

  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /ProxyJump 未解析或 ProxyCommand，已跳过/, '要明确提示原因（0.4.25 起文案）')
  assert.match(warn, /via-jump/, '要把跳过的名字列出来')
  assert.match(warn, /ProxyJump 目标找不到：jumphost/, '未解析的 ProxyJump 要写出具体原因')
  assert.match(warn, /新增 2 个/)
})

test('再次导入：默认不勾同名；只接受默认勾选 → 只新增新主机，已有同名不动', async () => {
  setup([
    { name: 'prod-web', host: '10.0.0.5', port: 2222, username: 'deploy', authMethod: 'key', mode: 'direct' },
    { name: 'db', host: 'db.internal', port: 22, username: 'deploy', authMethod: 'key', mode: 'direct' }
  ])
  writeConfig(configV1 + '\nHost new-one\n  HostName 10.0.0.7\n')
  queueQuickPickResponse((items: Array<{ picked?: boolean; label: string }>) => items.filter((i) => i.picked))
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['db', 'new-one', 'prod-web'])
  const pickItems = quickPickCalls[0].items as Array<{ label: string; picked?: boolean; description?: string }>
  assert.equal(pickItems.find((i) => i.label === 'prod-web')!.picked, false, '同名档案默认不勾')
  assert.match(pickItems.find((i) => i.label === 'prod-web')!.description ?? '', /同名档案已存在/)
  assert.equal(pickItems.find((i) => i.label === 'new-one')!.picked, true)
})

test('勾了同名并选「覆盖同名」：原位替换；别的档案一个不动', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'prod-web', host: '10.0.0.5', port: 2222, username: 'deploy', authMethod: 'key', mode: 'direct', aliases: ['p'] },
    { name: 'keep-me', host: '1.1.1.1', port: 22, username: 'root', authMethod: 'password', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(['Host prod-web', '  HostName 10.0.0.99', '  User ops', '  IdentityFile ~/.ssh/id_ed25519', 'Host db', '  HostName db.internal'].join('\n'))
  queueQuickPickResponse((items: unknown[]) => items)
  queueWarningResponse('覆盖同名')
  await importSshConfig()

  const profiles = readProfiles()
  assert.equal(profiles.length, 3, '覆盖是原位替换，不能多出一条')
  const web = profiles.find((p) => p.name === 'prod-web')!
  assert.equal(web.host, '10.0.0.99')
  assert.equal(web.username, 'ops')
  assert.equal(web.aliases, undefined, '覆盖后旧别名不再自动保留（以导入结果为准）')
  assert.equal(profiles.filter((p) => p.name === 'keep-me').length, 1, '没被勾选的已有档案必须原样保留')
  const info = infoMessages[infoMessages.length - 1] ?? ''
  assert.match(info, /覆盖 1 个/, '成功汇总里要说明覆盖了几个')
  assert.match(info, /prod-web/)
})

test('勾了同名但选「跳过同名」：不改已有档案，提示里列出跳过原因', async () => {
  setup([{ name: 'prod-web', host: '10.0.0.5', port: 2222, username: 'deploy', authMethod: 'key', mode: 'direct' }])
  queueQuickPickResponse((items: unknown[]) => items)
  queueWarningResponse('跳过同名')
  await importSshConfig()

  const profiles = readProfiles()
  assert.equal(profiles.find((p) => p.name === 'prod-web')!.host, '10.0.0.5', '选了跳过就不能改')
  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /跳过：prod-web（同名档案已存在）/)
})

test('取消（QuickPick 返回 undefined）→ 什么都不写', async () => {
  setup()
  queueQuickPickResponse(undefined)
  await importSshConfig()
  assert.equal(fs.existsSync(profilesFile), false, '取消不该创建 profiles.jsonc')
})

test('配置文件不存在：提示找不到；选择文件返回 undefined → 结束', async () => {
  setup()
  fs.rmSync(sshDir, { recursive: true, force: true })
  queueWarningResponse(undefined) // 用户在"没找到"提示里点取消
  await importSshConfig()
  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /没找到 SSH 配置文件/)
  assert.equal(fs.existsSync(profilesFile), false)
})

// ───────────────────────── ProxyJump → jump（0.4.25） ─────────────────────────

const multiHopConfig = [
  'Host jump-a',
  '  HostName 10.0.0.2',
  '  User ops',
  '  IdentityFile ~/.ssh/id_ed25519',
  'Host jump-b',
  '  HostName 10.0.0.3',
  '  User ops',
  '  IdentityFile ~/.ssh/id_ed25519',
  '  ProxyJump jump-a',
  'Host app',
  '  HostName 10.0.0.4',
  '  User deploy',
  '  IdentityFile ~/.ssh/id_ed25519',
  '  ProxyJump jump-a,jump-b'
].join('\n')

test('带 ProxyJump 的导入：多跳映射写入 jump；QuickPick detail / notes 写「经跳板机 A → B」；info 汇总带跳板明细', async () => {
  setup()
  writeConfig(multiHopConfig)
  queueQuickPickResponse((items: unknown[]) => items) // 全选
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['app', 'jump-a', 'jump-b'])
  const app = profiles.find((p) => p.name === 'app')!
  assert.equal(app.jump, 'jump-b', '目标 jump = B')
  assert.equal(app.mode, 'direct', '导入出来仍是 direct 档案')
  const jumpB = profiles.find((p) => p.name === 'jump-b')!
  assert.equal(jumpB.jump, 'jump-a', 'B jump = A（指向更靠近客户端的一跳）')
  const jumpA = profiles.find((p) => p.name === 'jump-a')!
  assert.equal(jumpA.jump, undefined, 'A 自身没写 ProxyJump → 无 jump')
  assert.equal(jumpA.host, '10.0.0.2')

  const pickItems = quickPickCalls[0].items as Array<{ label: string; detail?: string; picked?: boolean }>
  const appItem = pickItems.find((i) => i.label === 'app')!
  assert.equal(appItem.picked, true)
  assert.match(appItem.detail ?? '', /经跳板机 jump-a → jump-b/, 'QuickPick detail 要含完整跳板链')
  assert.match(pickItems.find((i) => i.label === 'jump-b')!.detail ?? '', /经跳板机 jump-a/)
  assert.doesNotMatch(pickItems.find((i) => i.label === 'jump-a')!.detail ?? '', /经跳板机/)

  const info = infoMessages[infoMessages.length - 1] ?? ''
  assert.match(info, /新增 3 个/)
  assert.match(info, /2 个经跳板机/)
  assert.match(info, /app（经跳板机 jump-a → jump-b）/)
  assert.match(info, /jump-b（经跳板机 jump-a）/)
  assert.equal(warningMessages.length, 0, '全部解析成功不该有 warning')
  assert.equal(refreshed >= 1, true)
})

test('只勾带 jump 的目标 → 自动连带导入同 config 的跳板候选；结果/日志说明「已连带导入跳板机 X」', async () => {
  setup()
  writeConfig(multiHopConfig)
  queueQuickPickResponse((items: Array<{ label: string }>) => items.filter((i) => i.label === 'app'))
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['app', 'jump-a', 'jump-b'], '没勾的跳板候选要连带加入')
  assert.equal(profiles.find((p) => p.name === 'app')!.jump, 'jump-b')
  assert.equal(profiles.find((p) => p.name === 'jump-b')!.jump, 'jump-a')
  assert.equal(profiles.find((p) => p.name === 'jump-a')!.jump, undefined)

  const info = infoMessages[infoMessages.length - 1] ?? ''
  assert.match(info, /新增 3 个/)
  assert.match(info, /已连带导入跳板机 jump-b、jump-a/, '结果里要说明连带导入了哪些跳板机')
  assert.match(info, /2 个经跳板机/)
  assert.match(info, /app（经跳板机 jump-a → jump-b）/)
})

test('连带跳板候选与现有档案同名：选「跳过同名」→ 目标跳过并 warning；不写盘、现有档案（含旧 jump）不动', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'jump-b', host: '10.9.9.9', port: 22, username: 'old', authMethod: 'key', mode: 'direct', jump: 'old-jump' },
    { name: 'old-jump', host: '10.9.9.8', port: 22, username: 'old', authMethod: 'key', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(multiHopConfig)
  const beforeRefreshed = refreshed
  const beforeFile = fs.readFileSync(profilesFile, 'utf8')
  queueQuickPickResponse((items: Array<{ label: string }>) => items.filter((i) => i.label === 'app'))
  queueWarningResponse('跳过同名')
  await importSshConfig()

  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /跳板机候选「jump-b」与现有档案同名，未覆盖，无法连带导入/, '要说明为何目标不能导入')
  assert.match(warn, /跳过：app/)
  assert.match(warn, /新增 0 个/)
  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['jump-b', 'old-jump'], '不能保存指向不存在档案的 jump，也不能连带导入半截')
  const jumpB = profiles.find((p) => p.name === 'jump-b')!
  assert.equal(jumpB.host, '10.9.9.9', '现有跳板档案不许被悄悄改')
  assert.equal(jumpB.jump, 'old-jump')
  assert.equal(profiles.some((p) => p.name === 'app'), false)
  assert.equal(fs.readFileSync(profilesFile, 'utf8'), beforeFile, '什么都没导入 → 不写盘')
  assert.equal(refreshed, beforeRefreshed, '没写盘就不刷新档案树')
})

test('连带跳板候选与现有档案同名：选「覆盖同名」→ 跳板候选一并覆盖（新 jump 生效，旧 jump 清掉），目标正常导入', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'jump-b', host: '10.9.9.9', port: 22, username: 'old', authMethod: 'key', mode: 'direct', jump: 'old-jump' },
    { name: 'old-jump', host: '10.9.9.8', port: 22, username: 'old', authMethod: 'key', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(multiHopConfig)
  queueQuickPickResponse((items: Array<{ label: string }>) => items.filter((i) => i.label === 'app'))
  queueWarningResponse('覆盖同名')
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['app', 'jump-a', 'jump-b', 'old-jump'])
  const jumpB = profiles.find((p) => p.name === 'jump-b')!
  assert.equal(jumpB.host, '10.0.0.3', 'jump-b 已被 config 版本覆盖')
  assert.equal(jumpB.jump, 'jump-a', '新 config 的 jump 写入')
  const app = profiles.find((p) => p.name === 'app')!
  assert.equal(app.jump, 'jump-b')
  assert.equal(profiles.find((p) => p.name === 'jump-a')!.jump, undefined)

  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /新增 2 个，覆盖 1 个/)
  assert.match(warn, /跳板候选「jump-b」与现有档案同名，已按「覆盖同名」一并覆盖/, '连带覆盖要说明')
  assert.match(warn, /已连带导入跳板机 jump-b、jump-a/)
  assert.match(warn, /2 个经跳板机/)
})

test('跳板是现有档案（host+user+port 命中）：无依赖/不连带、现有跳板档案原样不动；info 写经跳板机', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'wsl-jump', host: '127.0.0.1', port: 2222, username: 'bastiontest', authMethod: 'key', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(
    [
      'Host intranet',
      '  HostName bs-intranet',
      '  User bastiontest',
      '  IdentityFile ~/.ssh/id_ed25519',
      '  ProxyJump bastiontest@127.0.0.1:2222'
    ].join('\n')
  )
  queueQuickPickResponse((items: unknown[]) => items.filter((i) => (i as { picked?: boolean }).picked))
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['intranet', 'wsl-jump'])
  const intranet = profiles.find((p) => p.name === 'intranet')!
  assert.equal(intranet.jump, 'wsl-jump', '命中现有档案 → jump = 现有档案 name')
  const wj = profiles.find((p) => p.name === 'wsl-jump')!
  assert.deepEqual(
    { name: wj.name, host: wj.host, port: wj.port, username: wj.username, authMethod: wj.authMethod, mode: wj.mode, jump: wj.jump },
    { name: 'wsl-jump', host: '127.0.0.1', port: 2222, username: 'bastiontest', authMethod: 'key', mode: 'direct', jump: undefined },
    '现有跳板档案必须原样不动（不加 jump、不改字段）'
  )

  const info = infoMessages[infoMessages.length - 1] ?? ''
  assert.match(info, /新增 1 个/)
  assert.doesNotMatch(info, /已连带导入跳板机/)
  assert.match(info, /1 个经跳板机：intranet（经跳板机 wsl-jump）/)
})

test('覆盖同名时以新 config 为准：新 config 没有 ProxyJump → 清掉旧 jump；有 jump 则写新 jump', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'app', host: '10.9.9.9', port: 22, username: 'old', authMethod: 'key', mode: 'direct', jump: 'jump-a' },
    { name: 'jump-a', host: '10.0.0.2', port: 22, username: 'ops', authMethod: 'key', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(
    ['Host app', '  HostName 10.0.0.4', '  User deploy', '  IdentityFile ~/.ssh/id_ed25519'].join('\n')
  )
  queueQuickPickResponse((items: unknown[]) => items)
  queueWarningResponse('覆盖同名')
  await importSshConfig()

  const profiles = readProfiles()
  const app = profiles.find((p) => p.name === 'app')!
  assert.equal(app.host, '10.0.0.4', '已按新 config 覆盖')
  assert.equal(app.jump, undefined, '新 config 没写 ProxyJump → 旧 jump 必须清掉（配置为准）')
  assert.equal(profiles.find((p) => p.name === 'jump-a')!.jump, undefined, '现有 jump-a 没被勾选/覆盖 → 保留')
  const info = infoMessages[infoMessages.length - 1] ?? ''
  assert.match(info, /新增 0 个，覆盖 1 个/)
  assert.doesNotMatch(info, /经跳板机/)
})

test('未解析的 ProxyJump（跳板找不到 / 中间跳现有档案链不匹配）→ 跳过该主机并提示具体原因；其余主机正常导入', async () => {
  const existing: ConnectionProfile[] = [
    { name: 'B', host: '10.0.0.2', port: 22, username: 'ops', authMethod: 'key', mode: 'direct' }
  ]
  setup(existing)
  writeConfig(
    [
      'Host A',
      '  HostName 10.0.0.1',
      '  IdentityFile ~/.ssh/id_ed25519',
      'Host H',
      '  HostName 10.0.0.9',
      '  ProxyJump A,B',
      'Host ghost-target',
      '  HostName 10.0.0.10',
      '  ProxyJump ghost',
      'Host plain',
      '  HostName 10.0.0.11',
      '  IdentityFile ~/.ssh/id_ed25519'
    ].join('\n')
  )
  queueQuickPickResponse((items: unknown[]) => items)
  await importSshConfig()

  const profiles = readProfiles()
  assert.deepEqual(profiles.map((p) => p.name).sort(), ['A', 'B', 'plain'], 'H / ghost-target 不能导入；现有 B 不动')
  assert.equal(profiles.find((p) => p.name === 'B')!.jump, undefined, '现有 B 不许被自动改 jump')
  assert.equal(profiles.find((p) => p.name === 'A')!.jump, undefined, 'A 作为跳板候选仍是普通 direct 候选')

  const pickItems = quickPickCalls[0].items as Array<{ label: string }>
  assert.equal(pickItems.some((i) => i.label === 'H'), false, '未解析的 ProxyJump 主机不进可勾选列表')
  assert.equal(pickItems.some((i) => i.label === 'ghost-target'), false)

  const warn = warningMessages[warningMessages.length - 1] ?? ''
  assert.match(warn, /ProxyJump 未解析或 ProxyCommand，已跳过 2 个/)
  assert.match(warn, /H（无法自动改现有档案的跳板链/, '中间跳 existing 不匹配要说明不能改现有档案')
  assert.match(warn, /ghost-target（ProxyJump 目标找不到：ghost）/)
  assert.match(warn, /新增 2 个/)
  assert.equal(warningMessages.length, 1, '没有冲突弹窗，只有一条汇总 warning')
})
