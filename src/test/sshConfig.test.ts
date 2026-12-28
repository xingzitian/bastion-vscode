// ~/.ssh/config 导入：解析语义（OpenSSH 先到先得 / 通配 / Include / 身份兜底 / Proxy* 跳过）+ 合并规则
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  mergeImportedProfiles,
  parseProxyJumpRefs,
  parseSshConfigFile,
  resolveProxyJumpTargets,
  summarizeImport,
  type SshConfigExistingProfile,
  type SshConfigImportHost,
  type SshConfigParseResult
} from '../core/sshConfig'

function mkHome(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-sshcfg-'))
  for (const [rel, content] of Object.entries(files)) {
    const fp = path.join(dir, rel)
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    fs.writeFileSync(fp, content)
  }
  return dir
}

function run(files: Record<string, string>, opts: { agent?: boolean; osUser?: string } = {}): { res: SshConfigParseResult; home: string } {
  const home = mkHome(files)
  const res = parseSshConfigFile(path.join(home, '.ssh', 'config'), {
    home,
    osUser: opts.osUser ?? 'tester',
    agentAvailable: () => opts.agent === true
  })
  return { res, home }
}

test('基本映射：HostName/User/Port/IdentityFile；缺省 HostName=别名、User=当前用户、Port=22', () => {
  const { res, home } = run({
    '.ssh/id_ed25519': 'KEY',
    '.ssh/config': [
      'Host prod-web',
      '  HostName 10.0.0.5',
      '  User deploy',
      '  Port 2222',
      '  IdentityFile ~/.ssh/id_ed25519',
      '  IdentitiesOnly yes',
      '',
      'Host db',
      '  HostName db.internal'
    ].join('\n')
  })
  assert.equal(res.ok, true)
  assert.equal(res.hosts.length, 2)
  const web = res.hosts[0].profile
  assert.deepEqual(
    { name: web.name, host: web.host, port: web.port, username: web.username, authMethod: web.authMethod, key: web.privateKeyPath, mode: web.mode },
    {
      name: 'prod-web',
      host: '10.0.0.5',
      port: 2222,
      username: 'deploy',
      authMethod: 'key',
      key: path.join(home, '.ssh', 'id_ed25519'),
      mode: 'direct'
    }
  )
  const db = res.hosts[1].profile
  assert.equal(db.name, 'db')
  assert.equal(db.host, 'db.internal')
  assert.equal(db.username, 'tester', '没写 User → 用当前系统用户名（OpenSSH 默认）')
  assert.equal(db.port, 22)
  assert.equal(db.authMethod, 'key')
  assert.equal(db.privateKeyPath, path.join(home, '.ssh', 'id_ed25519'), '没写 IdentityFile → 用默认密钥 id_ed25519')
  assert.ok(res.hosts[1].notes.some((n) => n.includes('默认密钥')), '要说明是兜底选的默认密钥')
})

test('OpenSSH 先到先得：Host * 放末尾是兜底；放开头反而赢过后面的 Host 块', () => {
  const bottom = run({
    '.ssh/config': ['Host a', '  HostName h1', '  User localuser', 'Host *', '  User globaluser', '  Port 2200'].join('\n')
  })
  assert.equal(bottom.res.hosts[0].profile.username, 'localuser', '末尾 Host * 只是兜底，不能覆盖前面已定的 User')
  assert.equal(bottom.res.hosts[0].profile.port, 2200, '前面没写 Port → 用末尾 Host * 的兜底')

  const top = run({
    '.ssh/config': ['Host *', '  User globaluser', 'Host a', '  HostName h1', '  User localuser'].join('\n')
  })
  assert.equal(top.res.hosts[0].profile.username, 'globaluser', '开头 Host * 的 User 先被拿到，后面 Host a 的 User 不生效')
  assert.equal(top.res.hosts[0].profile.host, 'h1', 'HostName 前面没给 → 后面 Host a 的生效')
})

test('通配 Host 块不生成档案，只给匹配的具体别名供默认值', () => {
  const { res } = run({
    '.ssh/config': ['Host prod-*', '  User deploy', '  Port 2201', 'Host prod-web', '  HostName 10.0.0.5', 'Host test-1', '  HostName 10.0.0.9'].join('\n')
  })
  assert.deepEqual(res.hosts.map((h) => h.profile.name), ['prod-web', 'test-1'], '通配块不是可导入的档案')
  assert.equal(res.hosts[0].profile.username, 'deploy', 'prod-web 命中 prod-*')
  assert.equal(res.hosts[0].profile.port, 2201)
  assert.equal(res.hosts[1].profile.username, 'tester', 'test-1 不命中 prod-*，用系统用户')
  assert.equal(res.hosts[1].profile.port, 22)
})

test('Include：按出现位置就地展开（影响先到先得）、支持相对路径与通配', () => {
  const { res } = run({
    '.ssh/config': ['Host first', '  HostName f', 'Include conf.d/*.conf', 'Host first', '  User later-user'].join('\n'),
    '.ssh/conf.d/10-defaults.conf': ['Host *', '  User from-include', '  Port 2202'].join('\n'),
    '.ssh/conf.d/20-extra.conf': 'Host second\n  HostName s\n'
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.hosts.map((h) => h.profile.name), ['first', 'second'])
  assert.equal(res.hosts[0].profile.username, 'from-include', 'Include 里的 Host * 在后面的 Host first 之前生效')
  assert.equal(res.hosts[0].profile.port, 2202)
  assert.equal(res.hosts[0].profile.host, 'f')
  assert.equal(res.includedFiles.length, 2)
  assert.equal(res.hosts[1].profile.host, 's')
})

test('IdentityFile：多个只取第一个存在的；缺文件要警告；缺 IdentityFile 时按默认密钥 → agent → 密码兜底', () => {
  const multi = run({
    '.ssh/k1': 'K1',
    '.ssh/k2': 'K2',
    '.ssh/config': ['Host a', '  HostName h', '  IdentityFile ~/.ssh/missing', '  IdentityFile ~/.ssh/k2', '  IdentityFile ~/.ssh/k1'].join('\n')
  })
  assert.equal(multi.res.hosts[0].profile.privateKeyPath, path.join(multi.home, '.ssh', 'k2'), '第一个存在的')
  assert.ok(multi.res.hosts[0].notes.some((n) => n.includes('3 个 IdentityFile')), '多个要提示只取第一个')

  const missing = run({
    '.ssh/config': ['Host a', '  HostName h', '  IdentityFile ~/.ssh/nope'].join('\n'),
  })
  assert.equal(missing.res.hosts[0].profile.privateKeyPath, path.join(missing.home, '.ssh', 'nope'))
  assert.ok(missing.res.hosts[0].notes.some((n) => n.includes('私钥文件不存在')))

  const agent = run({ '.ssh/config': 'Host a\n  HostName h\n' }, { agent: true })
  assert.equal(agent.res.hosts[0].profile.authMethod, 'key')
  assert.equal(agent.res.hosts[0].profile.privateKeyPath, undefined)
  assert.ok(agent.res.hosts[0].notes.some((n) => n.includes('agent')))

  const pwd = run({ '.ssh/config': 'Host a\n  HostName h\n' }, { agent: false })
  assert.equal(pwd.res.hosts[0].profile.authMethod, 'password')
})

test('ProxyJump / ProxyCommand：标记跳过（不导成直连）；none 不算', () => {
  const { res } = run({
    '.ssh/config': [
      'Host via-jump',
      '  HostName 10.0.0.5',
      '  ProxyJump jumphost',
      'Host via-cmd',
      '  HostName 10.0.0.6',
      '  ProxyCommand ssh -W %h:%p jumphost',
      'Host jump-off',
      '  HostName 10.0.0.7',
      '  ProxyJump none',
      'Host cmd-off',
      '  HostName 10.0.0.8',
      '  ProxyCommand none',
      'Host plain',
      '  HostName 10.0.0.9'
    ].join('\n')
  })
  const byName = new Map(res.hosts.map((h) => [h.profile.name, h]))
  assert.equal(byName.get('via-jump')!.skip?.reason, 'proxy')
  assert.match(byName.get('via-jump')!.skip!.detail, /ProxyJump jumphost/)
  assert.equal(byName.get('via-cmd')!.skip?.reason, 'proxy')
  assert.match(byName.get('via-cmd')!.skip!.detail, /ProxyCommand/)
  assert.equal(byName.get('jump-off')!.skip, undefined, 'ProxyJump none = 不代理')
  assert.equal(byName.get('cmd-off')!.skip, undefined, 'ProxyCommand none = 不代理')
  assert.equal(byName.get('plain')!.skip, undefined)
})

test('Match 块跳过并提示；前后 Host 仍正常解析', () => {
  const { res } = run({
    '.ssh/config': [
      'Host before',
      '  HostName b',
      'Match host foo',
      '  User matched-user',
      '  IdentityFile ~/.ssh/matched',
      'Host after',
      '  HostName a'
    ].join('\n')
  })
  assert.deepEqual(res.hosts.map((h) => h.profile.name), ['before', 'after'])
  assert.equal(res.hosts[1].profile.username, 'tester', 'Match 里的 User 不能漏到后面的 Host')
  assert.ok(res.warnings.some((w) => w.includes('Match')), '要提示有 Match 块被跳过')
})

test('多别名 Host 行 → name + aliases；同一别名出现在两个块里要提示；CRLF/BOM/引号/Key=Value/行尾注释', () => {
  const content = '\uFEFFHost gw gw-2\r\n  HostName=10.0.0.1 # 网关\r\n  User ops\r\nHost GW\r\n  HostName 10.0.0.2\r\nHost spaced\r\n  HostName 10.0.0.3\r\n  IdentityFile "~/my keys/k"\r\n'
  const { res, home } = run({
    '.ssh/config': content,
    'my keys/k': 'K'
  })
  const gw = res.hosts.find((h) => h.profile.name.toLowerCase() === 'gw')!
  assert.equal(gw.profile.host, '10.0.0.1')
  assert.equal(gw.profile.username, 'ops', '行尾注释不能进值里')
  assert.deepEqual(gw.profile.aliases, ['gw-2'], '同一个 Host 行的第二个字面量 → aliases')
  assert.ok(res.warnings.some((w) => w.toLowerCase().includes('gw')), '别名重复出现要警告')
  const spaced = res.hosts.find((h) => h.profile.name === 'spaced')!
  assert.equal(spaced.profile.privateKeyPath, path.join(home, 'my keys', 'k'), '引号里带空格的路径（~ = home，不是 ~/.ssh）')
})

test('LocalForward / StrictHostKeyChecking 只提示不导；未知行不炸', () => {
  const { res } = run({
    '.ssh/config': [
      'Host a',
      '  HostName h',
      '  LocalForward 8080 localhost:8080',
      '  DynamicForward 1080',
      '  StrictHostKeyChecking no',
      '  UserKnownHostsFile ~/.ssh/other_known_hosts',
      '  这一行不是配置',
      '  ServerAliveInterval 30'
    ].join('\n')
  })
  assert.equal(res.ok, true)
  assert.equal(res.hosts.length, 1)
  assert.ok(res.hosts[0].notes.some((n) => n.includes('LocalForward')), '转发只提示不导')
  assert.ok(res.hosts[0].notes.some((n) => n.includes('StrictHostKeyChecking')))
  assert.ok(res.hosts[0].notes.some((n) => n.includes('UserKnownHostsFile')))
  assert.ok(res.warnings.length >= 1, '看不懂的行要警告')
})

test('mergeImportedProfiles：新增 / 同名跳过 / 覆盖 / 别名冲突丢弃', () => {
  const existing = [
    { name: 'prod', host: '1.1.1.1', aliases: ['p'] },
    { name: 'old', host: '2.2.2.2' }
  ]
  const drafts = [
    { profile: { name: 'prod', host: '9.9.9.9', aliases: ['p', 'x'] } }, // 同名 + 别名冲突
    { profile: { name: 'new-one', host: '3.3.3.3', aliases: ['old', 'n'] } }, // 别名 old 被占
    { profile: { name: 'blocked', host: '4.4.4.4' }, skip: { reason: 'proxy', detail: 'ProxyJump jh' } }
  ]
  const skipRun = mergeImportedProfiles(existing, drafts, false)
  assert.deepEqual(skipRun.added, ['new-one'])
  assert.deepEqual(skipRun.overwritten, [])
  assert.deepEqual(skipRun.skipped.map((s) => s.name).sort(), ['blocked', 'prod'])
  assert.equal(skipRun.profiles.length, 3)
  const n = skipRun.profiles.find((p) => p.name === 'new-one')!
  assert.deepEqual(n.aliases, ['n'], '被占用的别名 old 必须丢掉')

  const over = mergeImportedProfiles(existing, drafts, true)
  assert.deepEqual(over.added, ['new-one'])
  assert.deepEqual(over.overwritten, ['prod'])
  assert.equal(over.profiles.length, 3, '覆盖是原位替换，不能多出一条')
  const prod = over.profiles.find((p) => p.name === 'prod')!
  assert.equal(prod.host, '9.9.9.9')
  assert.deepEqual(prod.aliases, ['p', 'x'], '旧档案释放的别名 p 可以带走；被占用的 old 仍不能带')
  assert.equal(over.skipped.some((s) => s.name === 'prod'), false)
})

test('summarizeImport 一句话摘要', () => {
  assert.equal(summarizeImport({ added: ['a', 'b'], overwritten: [], skipped: [] }), '新增 2 个')
  assert.equal(
    summarizeImport({ added: ['a'], overwritten: ['b'], skipped: [{ name: 'c', reason: 'x' }] }),
    '新增 1 个，覆盖 1 个，跳过 1 个'
  )
})

// ───────────────────────── ProxyJump（0.4.25，resolveProxyJump: true） ─────────────────────────

function runResolve(
  files: Record<string, string>,
  existing: SshConfigExistingProfile[] = []
): { res: SshConfigParseResult; home: string } {
  const home = mkHome(files)
  const res = parseSshConfigFile(path.join(home, '.ssh', 'config'), {
    home,
    osUser: 'tester',
    agentAvailable: () => false,
    resolveProxyJump: true,
    existingProfiles: existing
  })
  return { res, home }
}

function byName(hosts: SshConfigImportHost[]): Map<string, SshConfigImportHost> {
  return new Map(hosts.map((h) => [h.profile.name, h]))
}

test('parseProxyJumpRefs：none/空、逗号多跳、[user@]host[:port]、IPv6', () => {
  assert.deepEqual(parseProxyJumpRefs(undefined), [])
  assert.deepEqual(parseProxyJumpRefs('   '), [])
  assert.deepEqual(parseProxyJumpRefs('none'), [])
  assert.deepEqual(parseProxyJumpRefs('NONE'), [])
  assert.deepEqual(parseProxyJumpRefs('jump'), [{ raw: 'jump', host: 'jump' }])
  assert.deepEqual(parseProxyJumpRefs('ops@jump'), [{ raw: 'ops@jump', user: 'ops', host: 'jump' }])
  assert.deepEqual(parseProxyJumpRefs('jump:2222'), [{ raw: 'jump:2222', host: 'jump', port: 2222 }])
  assert.deepEqual(parseProxyJumpRefs('ops@10.0.0.9:2222'), [
    { raw: 'ops@10.0.0.9:2222', user: 'ops', host: '10.0.0.9', port: 2222 }
  ])
  assert.deepEqual(parseProxyJumpRefs('A, B ,C'), [
    { raw: 'A', host: 'A' },
    { raw: 'B', host: 'B' },
    { raw: 'C', host: 'C' }
  ])
  assert.deepEqual(parseProxyJumpRefs('[::1]:22'), [{ raw: '[::1]:22', host: '::1', port: 22 }])
})

test('默认行为不变：不传 resolveProxyJump（或 false）时 ProxyJump 仍 skip；resolveProxyJump: true 才解析', () => {
  const files = {
    '.ssh/config': ['Host jump', '  HostName 10.0.0.2', 'Host web', '  HostName 10.0.0.3', '  ProxyJump jump'].join('\n')
  }
  const home = mkHome(files)
  const cfg = path.join(home, '.ssh', 'config')
  const base = { home, osUser: 'tester', agentAvailable: () => false }
  for (const opts of [{}, { resolveProxyJump: false }]) {
    const off = parseSshConfigFile(cfg, { ...base, ...opts })
    const offWeb = byName(off.hosts).get('web')!
    assert.equal(offWeb.skip?.reason, 'proxy', '默认仍是旧行为：ProxyJump 跳过')
    assert.match(offWeb.skip!.detail, /ProxyJump jump/)
    assert.match(offWeb.skip!.detail, /暂不支持/)
    assert.equal(offWeb.profile.jump, undefined, '默认不产出 jump（桌面/CLI 不接跳板）')
    assert.equal(byName(off.hosts).get('jump')!.skip, undefined)
  }
  const on = parseSshConfigFile(cfg, { ...base, resolveProxyJump: true })
  const m = byName(on.hosts)
  const web = m.get('web')!
  assert.equal(web.skip, undefined)
  assert.equal(web.profile.jump, 'jump')
  assert.equal(web.proxyJump, 'jump')
  assert.deepEqual(web.notes.filter((n) => n.includes('经跳板机')), ['经跳板机 jump'])
})

test('resolveProxyJump：单跳 alias 跳板 → jump=档案 name；notes 写 经跳板机；跳板 Host 本身仍是普通 direct 候选；none 不算', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host jump',
      '  HostName 10.0.0.2',
      '  User ops',
      '  Port 2222',
      'Host web',
      '  HostName 10.0.0.3',
      '  User deploy',
      '  ProxyJump jump',
      'Host direct',
      '  HostName 10.0.0.4',
      'Host off',
      '  HostName 10.0.0.5',
      '  ProxyJump none',
      'Host off2',
      '  HostName 10.0.0.6',
      '  ProxyCommand none'
    ].join('\n')
  })
  const m = byName(res.hosts)
  const web = m.get('web')!
  assert.equal(web.skip, undefined)
  assert.equal(web.profile.jump, 'jump')
  assert.equal(web.profile.mode, 'direct', '导入出来的仍是 direct（jump 是独立字段）')
  assert.equal(web.proxyJump, 'jump')
  assert.ok(web.notes.includes('经跳板机 jump'))
  const jump = m.get('jump')!
  assert.equal(jump.skip, undefined, '作为跳板用的 Host 块本身仍是普通可导入候选')
  assert.equal(jump.profile.mode, 'direct')
  assert.equal(jump.profile.jump, undefined, 'A 自身没写 ProxyJump → 无 jump')
  assert.equal(jump.notes.some((n) => n.includes('经跳板机')), false)
  for (const name of ['direct', 'off', 'off2']) {
    const h = m.get(name)!
    assert.equal(h.skip, undefined, name)
    assert.equal(h.profile.jump, undefined, name)
    assert.equal(h.notes.some((n) => n.includes('经跳板机')), false, name)
  }
  assert.equal(m.get('off')!.proxyJump, 'none', 'none 原始值保留，但不算跳板')
})

test('resolveProxyJump：多跳 A,B → 目标 jump=B、B jump=A、A 无 jump；notes 写全链；B 自己写 ProxyJump A 也一致', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host A',
      '  HostName 10.0.0.1',
      'Host B',
      '  HostName 10.0.0.2',
      'Host H',
      '  HostName 10.0.0.9',
      '  ProxyJump A,B',
      'Host B2',
      '  HostName 10.0.0.22',
      '  ProxyJump A',
      'Host H2',
      '  HostName 10.0.0.92',
      '  ProxyJump A,B2',
      'Host H3',
      '  HostName 10.0.0.93',
      '  ProxyJump B2'
    ].join('\n')
  })
  const m = byName(res.hosts)
  assert.equal(m.get('A')!.profile.jump, undefined)
  assert.equal(m.get('A')!.skip, undefined)
  assert.equal(m.get('B')!.skip, undefined)
  assert.equal(m.get('B')!.profile.jump, 'A', 'B jump = A（指向更靠近客户端的一跳）')
  assert.ok(m.get('B')!.notes.includes('经跳板机 A'))
  const h = m.get('H')!
  assert.equal(h.skip, undefined)
  assert.equal(h.profile.jump, 'B', '目标 jump = B')
  assert.ok(h.notes.includes('经跳板机 A → B'), '多跳 notes 写全链')
  assert.equal(m.get('B2')!.profile.jump, 'A')
  assert.equal(m.get('H2')!.skip, undefined)
  assert.equal(m.get('H2')!.profile.jump, 'B2')
  assert.ok(m.get('H2')!.notes.includes('经跳板机 A → B2'))
  assert.equal(m.get('H3')!.skip, undefined)
  assert.equal(m.get('H3')!.profile.jump, 'B2')
  assert.ok(m.get('H3')!.notes.includes('经跳板机 A → B2'), 'hop 自身的 ProxyJump 递归解析后拼成全链')
})

test('resolveProxyJump：hop 自身也有 ProxyJump → 递归解析，链前缀拼上', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host root',
      '  HostName 10.0.0.1',
      'Host mid',
      '  HostName 10.0.0.2',
      '  ProxyJump root',
      'Host leaf',
      '  HostName 10.0.0.3',
      '  ProxyJump mid'
    ].join('\n')
  })
  const m = byName(res.hosts)
  assert.equal(m.get('root')!.profile.jump, undefined)
  assert.equal(m.get('mid')!.profile.jump, 'root')
  assert.ok(m.get('mid')!.notes.includes('经跳板机 root'))
  assert.equal(m.get('leaf')!.skip, undefined)
  assert.equal(m.get('leaf')!.profile.jump, 'mid')
  assert.ok(m.get('leaf')!.notes.includes('经跳板机 root → mid'))
})

test('resolveProxyJump：user@host:port（别名 / HostName 匹配）；账号或端口与候选不一致 → 跳过并说明；HostName 歧义 → 跳过', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host jh',
      '  HostName 10.0.0.9',
      '  User ops',
      '  Port 2222',
      'Host by-alias',
      '  HostName 10.0.0.20',
      '  ProxyJump ops@jh:2222',
      'Host by-hostname',
      '  HostName 10.0.0.21',
      '  ProxyJump ops@10.0.0.9:2222',
      'Host bad-user',
      '  HostName 10.0.0.22',
      '  ProxyJump root@jh:2222',
      'Host bad-port',
      '  HostName 10.0.0.23',
      '  ProxyJump ops@jh:2200',
      'Host amb1',
      '  HostName 10.0.0.30',
      'Host amb2',
      '  HostName 10.0.0.30',
      'Host by-amb',
      '  HostName 10.0.0.31',
      '  ProxyJump 10.0.0.30'
    ].join('\n')
  })
  const m = byName(res.hosts)
  assert.equal(m.get('by-alias')!.skip, undefined)
  assert.equal(m.get('by-alias')!.profile.jump, 'jh')
  assert.equal(m.get('by-hostname')!.skip, undefined)
  assert.equal(m.get('by-hostname')!.profile.jump, 'jh', 'HostName 也能命中 config 里的 Host 候选')
  const bu = m.get('bad-user')!
  assert.equal(bu.skip?.reason, 'proxy')
  assert.match(bu.skip!.detail, /ProxyJump 目标找不到：root@jh:2222/)
  assert.match(bu.skip!.detail, /与引用不一致/)
  assert.equal(bu.profile.jump, undefined)
  const bp = m.get('bad-port')!
  assert.equal(bp.skip?.reason, 'proxy')
  assert.match(bp.skip!.detail, /ProxyJump 目标找不到：ops@jh:2200/)
  assert.match(bp.skip!.detail, /与引用不一致/)
  const ba = m.get('by-amb')!
  assert.equal(ba.skip?.reason, 'proxy')
  assert.match(ba.skip!.detail, /匹配到多个 Host 候选（amb1、amb2）/)
  assert.equal(m.get('jh')!.skip, undefined, '跳板候选本身仍可单独导入')
})

test('resolveProxyJump：命中现有档案（name / alias / host+user+port）；现有档案原样不动；现有多跳链写全链', () => {
  const existing: SshConfigExistingProfile[] = [
    { name: 'wsl-jump', host: '127.0.0.1', port: 2222, username: 'bastiontest', aliases: ['wj'], mode: 'direct' },
    { name: 'jump2', host: 'bs-intranet', port: 2222, username: 'bastiontest', mode: 'direct', jump: 'wsl-jump' }
  ]
  const before = JSON.parse(JSON.stringify(existing))
  const { res } = runResolve(
    {
      '.ssh/config': [
        'Host via-name',
        '  HostName 10.0.0.10',
        '  ProxyJump wsl-jump',
        'Host via-alias',
        '  HostName 10.0.0.11',
        '  ProxyJump wj',
        'Host via-host',
        '  HostName 10.0.0.12',
        '  ProxyJump bastiontest@127.0.0.1:2222',
        'Host via-chain',
        '  HostName 10.0.0.13',
        '  ProxyJump jump2',
        'Host bad-user',
        '  HostName 10.0.0.14',
        '  ProxyJump root@127.0.0.1:2222'
      ].join('\n')
    },
    existing
  )
  const m = byName(res.hosts)
  assert.equal(m.get('via-name')!.skip, undefined)
  assert.equal(m.get('via-name')!.profile.jump, 'wsl-jump', '现有档案 name 命中')
  assert.ok(m.get('via-name')!.notes.includes('经跳板机 wsl-jump'))
  assert.equal(m.get('via-alias')!.profile.jump, 'wsl-jump', '现有档案 alias 命中 → jump 用档案 name')
  assert.equal(m.get('via-host')!.skip, undefined)
  assert.equal(m.get('via-host')!.profile.jump, 'wsl-jump', '现有档案 host+user+port 命中')
  const chain = m.get('via-chain')!
  assert.equal(chain.skip, undefined)
  assert.equal(chain.profile.jump, 'jump2')
  assert.ok(chain.notes.includes('经跳板机 wsl-jump → jump2'), '现有档案的 jump 链也写进全链')
  const bad = m.get('bad-user')!
  assert.equal(bad.skip?.reason, 'proxy')
  assert.match(bad.skip!.detail, /ProxyJump 目标找不到：root@127\.0\.0\.1:2222/)
  assert.match(bad.skip!.detail, /现有档案「wsl-jump」是 bastiontest@127\.0\.0\.1:2222/)
  assert.equal(bad.profile.jump, undefined)
  assert.deepEqual(existing, before, '现有档案（含 jump 链）绝不能被修改')
  assert.equal(m.has('wsl-jump'), false, '现有档案不是本次导入候选')
  assert.equal(m.has('jump2'), false)
})

test('resolveProxyJump：多跳中间跳是现有档案 → 现有 jump 链覆盖前置跳则通过；不覆盖则跳过并说明「无法自动改现有档案的跳板链」', () => {
  const existingOk: SshConfigExistingProfile[] = [
    { name: 'B', host: '10.0.0.2', port: 22, username: 'ops', mode: 'direct', jump: 'A' }
  ]
  const { res: ok } = runResolve(
    {
      '.ssh/config': [
        'Host A',
        '  HostName 10.0.0.1',
        '  User ops',
        'Host H',
        '  HostName 10.0.0.9',
        '  ProxyJump A,B'
      ].join('\n')
    },
    existingOk
  )
  const om = byName(ok.hosts)
  assert.equal(om.get('H')!.skip, undefined, '现有 B 的 jump 链已是 A → B → 目标，覆盖前置跳 A')
  assert.equal(om.get('H')!.profile.jump, 'B')
  assert.ok(om.get('H')!.notes.includes('经跳板机 A → B'))
  assert.equal(om.get('A')!.skip, undefined)
  assert.equal(om.get('A')!.profile.jump, undefined, 'A 只是普通 direct 候选')
  assert.equal(existingOk[0].jump, 'A', '现有 B 原样不动')
  assert.equal(existingOk[0].host, '10.0.0.2')

  const existingBad: SshConfigExistingProfile[] = [
    { name: 'B', host: '10.0.0.2', port: 22, username: 'ops', mode: 'direct' },
    { name: 'X', host: '10.0.0.3', port: 22, username: 'ops', mode: 'direct', jump: 'B' }
  ]
  const before = JSON.parse(JSON.stringify(existingBad))
  const { res: bad } = runResolve(
    {
      '.ssh/config': [
        'Host A',
        '  HostName 10.0.0.1',
        '  User ops',
        'Host H',
        '  HostName 10.0.0.9',
        '  ProxyJump A,B',
        'Host H2',
        '  HostName 10.0.0.10',
        '  ProxyJump X,B'
      ].join('\n')
    },
    existingBad
  )
  const bm = byName(bad.hosts)
  for (const n of ['H', 'H2']) {
    const h = bm.get(n)!
    assert.equal(h.skip?.reason, 'proxy', `${n} 应跳过`)
    assert.match(h.skip!.detail, /无法自动改现有档案的跳板链/, `${n} 要说明不能改现有档案`)
    assert.match(h.skip!.detail, /现有档案「B」/)
    assert.equal(h.profile.jump, undefined)
  }
  assert.match(bm.get('H')!.skip!.detail, /不覆盖 A/)
  assert.match(bm.get('H2')!.skip!.detail, /不覆盖 X/)
  assert.equal(bm.get('A')!.skip, undefined, 'A 本身仍可单独导入')
  assert.deepEqual(existingBad, before, '现有档案绝不能被自动改 jump 链')
})

test('resolveProxyJump：环（config 内 / 现有档案自定义 jump / 现有↔config 互指）、超过 8 跳、bastion 跳板、hop 自身 ProxyJump 冲突 → 跳过并说明', () => {
  // config 内成环
  const { res: cyc } = runResolve({
    '.ssh/config': [
      'Host A',
      '  HostName 10.0.0.1',
      '  ProxyJump B',
      'Host B',
      '  HostName 10.0.0.2',
      '  ProxyJump A',
      'Host plain',
      '  HostName 10.0.0.3'
    ].join('\n')
  })
  const cm = byName(cyc.hosts)
  for (const n of ['A', 'B']) {
    assert.equal(cm.get(n)!.skip?.reason, 'proxy', `${n} 成环应跳过`)
    assert.match(cm.get(n)!.skip!.detail, /ProxyJump 链成环/)
    assert.match(cm.get(n)!.skip!.detail, /A/)
    assert.match(cm.get(n)!.skip!.detail, /B/)
    assert.equal(cm.get(n)!.profile.jump, undefined)
  }
  assert.equal(cm.get('plain')!.skip, undefined, '无关主机不受影响')

  // 现有档案的自定义 jump 成环
  const { res: exCyc } = runResolve(
    { '.ssh/config': ['Host H', '  HostName 10.0.0.9', '  ProxyJump B'].join('\n') },
    [
      { name: 'B', host: '10.0.0.2', username: 'ops', mode: 'direct', jump: 'C' },
      { name: 'C', host: '10.0.0.3', username: 'ops', mode: 'direct', jump: 'B' }
    ]
  )
  const eh = byName(exCyc.hosts).get('H')!
  assert.equal(eh.skip?.reason, 'proxy')
  assert.match(eh.skip!.detail, /ProxyJump 链成环：B → C → B/)

  // 现有档案 ↔ config 目标互相指
  const { res: exCyc2 } = runResolve(
    { '.ssh/config': ['Host H', '  HostName 10.0.0.9', '  ProxyJump B'].join('\n') },
    [{ name: 'B', host: '10.0.0.2', username: 'ops', mode: 'direct', jump: 'H' }]
  )
  const eh2 = byName(exCyc2.hosts).get('H')!
  assert.equal(eh2.skip?.reason, 'proxy')
  assert.match(eh2.skip!.detail, /ProxyJump 链成环：B → H → B/)

  // 跳板是 bastion 档案
  const { res: bast } = runResolve(
    { '.ssh/config': ['Host H', '  HostName 10.0.0.9', '  ProxyJump bj'].join('\n') },
    [{ name: 'bj', host: '10.0.0.2', username: 'ops', mode: 'bastion' }]
  )
  const bh = byName(bast.hosts).get('H')!
  assert.equal(bh.skip?.reason, 'proxy')
  assert.match(bh.skip!.detail, /堡垒机档案/)
  assert.match(bh.skip!.detail, /mode=bastion/)
  assert.equal(bh.profile.jump, undefined)

  // hop 自身 ProxyJump 与父链不一致
  const { res: conf } = runResolve({
    '.ssh/config': [
      'Host X',
      '  HostName 10.0.0.1',
      'Host B',
      '  HostName 10.0.0.2',
      '  ProxyJump X',
      'Host A',
      '  HostName 10.0.0.3',
      'Host H',
      '  HostName 10.0.0.9',
      '  ProxyJump A,B'
    ].join('\n')
  })
  const fm = byName(conf.hosts)
  const ch = fm.get('H')!
  assert.equal(ch.skip?.reason, 'proxy')
  assert.match(ch.skip!.detail, /ProxyJump 链冲突/)
  assert.match(ch.skip!.detail, /「B」/)
  assert.match(ch.skip!.detail, /A/)
  assert.equal(ch.profile.jump, undefined)
  assert.equal(fm.get('B')!.skip, undefined, 'B 自身仍按自己的 ProxyJump 导入')
  assert.equal(fm.get('B')!.profile.jump, 'X')
  assert.equal(fm.get('A')!.profile.jump, undefined)
})

test('resolveProxyJump：超过最大跳数（默认 8）→ 跳过并说明；8 跳以内正常；maxHops 可调', () => {
  const lines: string[] = []
  for (let i = 1; i <= 10; i++) {
    lines.push(`Host h${i}`, `  HostName 10.0.0.${i}`)
    if (i < 10) lines.push(`  ProxyJump h${i + 1}`)
  }
  const { res } = runResolve({ '.ssh/config': lines.join('\n') })
  const m = byName(res.hosts)
  // h1: 跳板链 h10 → h9 → … → h2 = 9 跳 → 超
  const h1 = m.get('h1')!
  assert.equal(h1.skip?.reason, 'proxy')
  assert.match(h1.skip!.detail, /ProxyJump 链过长（超过 8 跳）/)
  assert.equal(h1.profile.jump, undefined)
  // h2: 跳板链 h10 → … → h3 = 8 跳 → 允许
  const h2 = m.get('h2')!
  assert.equal(h2.skip, undefined)
  assert.equal(h2.profile.jump, 'h3')
  assert.ok(h2.notes.includes('经跳板机 h10 → h9 → h8 → h7 → h6 → h5 → h4 → h3'))
  assert.equal(m.get('h10')!.skip, undefined)
  assert.equal(m.get('h10')!.profile.jump, undefined)

  const rr = resolveProxyJumpTargets(
    [
      { name: 'a', host: '1.1.1.1', port: 22, username: 'u', proxyJump: 'b' },
      { name: 'b', host: '2.2.2.2', port: 22, username: 'u', proxyJump: 'c' },
      { name: 'c', host: '3.3.3.3', port: 22, username: 'u' }
    ],
    { maxHops: 1 }
  )
  assert.equal(rr.get('a')!.skip?.reason, 'proxy')
  assert.match(rr.get('a')!.skip!.detail, /ProxyJump 链过长（超过 1 跳）/)
  assert.equal(rr.get('b')!.skip, undefined)
  assert.equal(rr.get('b')!.jump, 'c')
})

test('resolveProxyJump：ProxyCommand 仍跳过（不受影响）；带 ProxyCommand 的候选不能当跳板；两者都有时 ProxyCommand 优先', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host jc',
      '  HostName 10.0.0.2',
      '  ProxyCommand ssh -W %h:%p relay',
      'Host H',
      '  HostName 10.0.0.9',
      '  ProxyJump jc',
      'Host pc-only',
      '  HostName 10.0.0.3',
      '  ProxyCommand nc %h %p',
      'Host both',
      '  HostName 10.0.0.4',
      '  ProxyJump jump',
      '  ProxyCommand nc %h %p',
      'Host jump',
      '  HostName 10.0.0.5',
      'Host ok',
      '  HostName 10.0.0.6',
      '  ProxyJump jump'
    ].join('\n')
  })
  const m = byName(res.hosts)
  const jc = m.get('jc')!
  assert.equal(jc.skip?.reason, 'proxy')
  assert.match(jc.skip!.detail, /ProxyCommand/)
  const h = m.get('H')!
  assert.equal(h.skip?.reason, 'proxy')
  assert.match(h.skip!.detail, /ProxyJump 目标不可导入：jc/)
  assert.equal(h.profile.jump, undefined)
  const pcOnly = m.get('pc-only')!
  assert.equal(pcOnly.skip?.reason, 'proxy')
  assert.match(pcOnly.skip!.detail, /ProxyCommand/)
  const both = m.get('both')!
  assert.equal(both.skip?.reason, 'proxy')
  assert.match(both.skip!.detail, /ProxyCommand/, 'ProxyCommand 优先：不被解析成直连/jump')
  assert.equal(both.profile.jump, undefined)
  const ok = m.get('ok')!
  assert.equal(ok.skip, undefined)
  assert.equal(ok.profile.jump, 'jump')
})

test('resolveProxyJump：同一跳板被两条链要求指向不同前置跳 → 后者跳过并说明；找不到的 hop 跳过并指出；不合成未知 host', () => {
  const { res } = runResolve({
    '.ssh/config': [
      'Host A',
      '  HostName 10.0.0.1',
      'Host C',
      '  HostName 10.0.0.3',
      'Host B',
      '  HostName 10.0.0.2',
      'Host H1',
      '  HostName 10.0.0.11',
      '  ProxyJump A,B',
      'Host H2',
      '  HostName 10.0.0.12',
      '  ProxyJump C,B',
      'Host unknown',
      '  HostName 10.0.0.13',
      '  ProxyJump ghost',
      'Host multi-missing',
      '  HostName 10.0.0.14',
      '  ProxyJump A,ghost2'
    ].join('\n')
  })
  const m = byName(res.hosts)
  assert.equal(m.get('H1')!.skip, undefined)
  assert.equal(m.get('H1')!.profile.jump, 'B')
  assert.equal(m.get('B')!.profile.jump, 'A', '先到的链 A,B 生效')
  const h2 = m.get('H2')!
  assert.equal(h2.skip?.reason, 'proxy')
  assert.match(h2.skip!.detail, /ProxyJump 链冲突/)
  assert.match(h2.skip!.detail, /「B」需要同时指向「A」和「C」/)
  assert.equal(h2.profile.jump, undefined)
  const u = m.get('unknown')!
  assert.equal(u.skip?.reason, 'proxy')
  assert.match(u.skip!.detail, /ProxyJump 目标找不到：ghost/)
  assert.equal(u.profile.jump, undefined)
  const mm = m.get('multi-missing')!
  assert.equal(mm.skip?.reason, 'proxy')
  assert.match(mm.skip!.detail, /ProxyJump 目标找不到：ghost2/)
  assert.match(mm.skip!.detail, /ProxyJump A,ghost2/)
  assert.equal(m.has('ghost'), false, '不合成未知 host（只导入 config 里列出的 Host 候选）')
  assert.equal(m.has('ghost2'), false)
  assert.deepEqual(res.hosts.map((h) => h.profile.name), ['A', 'C', 'B', 'H1', 'H2', 'unknown', 'multi-missing'])
})
