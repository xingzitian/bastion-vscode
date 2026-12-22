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
  assert.match(warn, /ProxyJump\/ProxyCommand 暂不支持/, '要明确提示原因')
  assert.match(warn, /via-jump/, '要把跳过的名字列出来')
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
