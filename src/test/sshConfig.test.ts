// ~/.ssh/config 导入：解析语义（OpenSSH 先到先得 / 通配 / Include / 身份兜底 / Proxy* 跳过）+ 合并规则
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { mergeImportedProfiles, parseSshConfigFile, summarizeImport, type SshConfigParseResult } from '../core/sshConfig'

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
