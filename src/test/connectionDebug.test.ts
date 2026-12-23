// 连接调试（-v / -vv / -vvv）：级别解析、argv 摘旗标、脱敏、阶段时间线 / 等待心跳 / 嵌套等待
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  DebugTracer,
  effectiveDebugLevel,
  fmtElapsed,
  getDefaultDebugLevel,
  isDebugFlag,
  maskSecrets,
  parseDebugLevel,
  parseDebugLevelFromArgv,
  setDefaultDebugLevel,
  stripDebugFlags,
  type DebugLevel
} from '../core/connectionDebug'

after(() => setDefaultDebugLevel(0))

test('parseDebugLevel：数字 / off..vvv / 布尔 / 别名 / 越界 / 未知回退', () => {
  assert.equal(parseDebugLevel(0), 0)
  assert.equal(parseDebugLevel(1), 1)
  assert.equal(parseDebugLevel(2), 2)
  assert.equal(parseDebugLevel(3), 3)
  assert.equal(parseDebugLevel(9), 3)
  assert.equal(parseDebugLevel(-1), 0)
  assert.equal(parseDebugLevel(Number.NaN, 1), 1)

  assert.equal(parseDebugLevel('off'), 0)
  assert.equal(parseDebugLevel('none'), 0)
  assert.equal(parseDebugLevel('false'), 0)
  assert.equal(parseDebugLevel('0'), 0)
  assert.equal(parseDebugLevel('v'), 1)
  assert.equal(parseDebugLevel('1'), 1)
  assert.equal(parseDebugLevel('verbose'), 1)
  assert.equal(parseDebugLevel('true'), 1) // 旧 verboseLog=true 走 setDebugLevel 前由调用方映射 -vv；这里单值解析按 1
  assert.equal(parseDebugLevel('vv'), 2)
  assert.equal(parseDebugLevel('2'), 2)
  assert.equal(parseDebugLevel('vvv'), 3)
  assert.equal(parseDebugLevel('3'), 3)
  assert.equal(parseDebugLevel('debug'), 3)
  assert.equal(parseDebugLevel('trace'), 3)
  assert.equal(parseDebugLevel('-vv'), 2)
  assert.equal(parseDebugLevel('--verbose'), 1)
  assert.equal(parseDebugLevel('--debug'), 3)
  assert.equal(parseDebugLevel('???', 2), 2)
  assert.equal(parseDebugLevel(undefined, 1), 1)
  assert.equal(parseDebugLevel(null, 1), 1)
  assert.equal(parseDebugLevel(false), 0)
  assert.equal(parseDebugLevel(true), 2)
})

test('effectiveDebugLevel：新 debugLevel 与旧 verboseLog(true=-vv) 取较大', () => {
  assert.equal(effectiveDebugLevel('off', false), 0)
  assert.equal(effectiveDebugLevel(undefined, false), 0)
  assert.equal(effectiveDebugLevel('v', false), 1)
  assert.equal(effectiveDebugLevel('vv', false), 2)
  assert.equal(effectiveDebugLevel('vvv', false), 3)
  assert.equal(effectiveDebugLevel('off', true), 2)
  assert.equal(effectiveDebugLevel('v', true), 2, '旧开关 true 至少 -vv')
  assert.equal(effectiveDebugLevel('vvv', true), 3)
  assert.equal(effectiveDebugLevel('乱写', true), 2)
  assert.equal(effectiveDebugLevel('乱写', 'true'), 0, 'verboseLog 只认 true')
})

test('isDebugFlag / parseDebugLevelFromArgv：-v/-vv/-vvv 可叠加，env 与旗标取较大', () => {
  assert.equal(isDebugFlag('-v'), true)
  assert.equal(isDebugFlag('-vv'), true)
  assert.equal(isDebugFlag('-vvv'), true)
  assert.equal(isDebugFlag('-vvvv'), true)
  assert.equal(isDebugFlag('--verbose'), true)
  assert.equal(isDebugFlag('--debug'), true)
  assert.equal(isDebugFlag('-x'), false)
  assert.equal(isDebugFlag('--exec'), false)

  assert.equal(parseDebugLevelFromArgv(['connect', 'test']), 0)
  assert.equal(parseDebugLevelFromArgv(['-vvv', 'connect', 'test']), 3)
  assert.equal(parseDebugLevelFromArgv(['connect', 'test', '-vvv']), 3)
  assert.equal(parseDebugLevelFromArgv(['-v', '-v']), 2)
  assert.equal(parseDebugLevelFromArgv(['-v', '-v', '-v']), 3)
  assert.equal(parseDebugLevelFromArgv(['-vvvv']), 3)
  assert.equal(parseDebugLevelFromArgv(['--verbose']), 1)
  assert.equal(parseDebugLevelFromArgv(['--debug']), 3)
  assert.equal(parseDebugLevelFromArgv(['-v'], { BASTIONSHELL_DEBUG: 'vvv' }), 3, 'env 更大取 env')
  assert.equal(parseDebugLevelFromArgv(['-vvv'], { BASTIONSHELL_DEBUG: 'v' }), 3, '旗标更大取旗标')
  assert.equal(parseDebugLevelFromArgv([], { BASTIONSHELL_DEBUG: 'vv' }), 2)
  assert.equal(parseDebugLevelFromArgv([], { BASTIONSHELL_DEBUG: '3' }), 3)
  assert.equal(parseDebugLevelFromArgv([], { BASTIONSHELL_DEBUG: '不知道' }), 0)
})

test('stripDebugFlags：命令前后都能摘；--exec 的值哪怕是 "-v" 也原样保留', () => {
  assert.deepEqual(stripDebugFlags(['-vvv', 'run', 'test', '--exec', 'hostname']), ['run', 'test', '--exec', 'hostname'])
  assert.deepEqual(stripDebugFlags(['run', 'test', '--exec', 'hostname', '-vv']), ['run', 'test', '--exec', 'hostname'])
  assert.deepEqual(stripDebugFlags(['connect', '-vv', 'test']), ['connect', 'test'])
  assert.deepEqual(stripDebugFlags(['run', 'test', '--exec', '-v', '-vvv']), ['run', 'test', '--exec', '-v'])
  assert.deepEqual(stripDebugFlags(['serve', 'a', '-v', 'b']), ['serve', 'a', 'b'])
  assert.deepEqual(stripDebugFlags(['list']), ['list'])
})

test('maskSecrets：抹掉已知敏感值；太短的不抹（免得把日志毁掉）', () => {
  assert.equal(maskSecrets('password=s3cr3t-pass ok', ['s3cr3t-pass']), 'password=*** ok')
  assert.equal(maskSecrets('otp 123456 used', ['123456']), 'otp *** used')
  assert.equal(maskSecrets('a s3cr3t-pass b s3cr3t-pass', ['s3cr3t-pass']), 'a *** b ***')
  assert.equal(maskSecrets('user ab here', ['ab']), 'user ab here', '长度 <3 不抹')
  assert.equal(maskSecrets('nothing', ['', undefined, null]), 'nothing')
  assert.equal(maskSecrets('pw AAAA and BBBB', ['AAAA', 'BBBB']), 'pw *** and ***')
})

test('fmtElapsed：10s 内用 ms，超过用 s', () => {
  assert.equal(fmtElapsed(0), '0ms')
  assert.equal(fmtElapsed(1234.4), '1234ms')
  assert.equal(fmtElapsed(9999), '9999ms')
  assert.equal(fmtElapsed(10000), '10.0s')
  assert.equal(fmtElapsed(12345), '12.3s')
})

test('级别门控：0 级什么都不输出；1 只出时间线；2 出细节；3 出 ssh2 行', () => {
  let lvl: DebugLevel = 0
  const lines: string[] = []
  const tr = new DebugTracer({ emit: (l) => lines.push(l), getLevel: () => lvl, now: () => 0 })
  const w = tr.wait(1, 'SSH 握手', { timeoutMs: 60000 })
  tr.info(2, '细节行')
  tr.log(2, '级别 2 的普通行')
  tr.ssh('ssh2-debug-line')
  w.ok()
  assert.deepEqual(lines, [], '0 级：wait/info/ssh 全都不输出')

  lvl = 1
  tr.wait(1, '认证', { timeoutMs: 60000 }).ok()
  tr.info(2, '细节行')
  tr.log(2, '级别 2 的普通行')
  tr.ssh('ssh2-debug-line')
  assert.deepEqual(lines, ['[+0ms] ▶ 等 认证（上限 60s）', '[+0ms] ✔ 认证（0ms）'])

  lvl = 2
  tr.info(2, '细节行')
  tr.log(1, '级别 1 的行')
  tr.ssh('ssh2-debug-line')
  assert.deepEqual(lines.slice(-2), ['[+0ms]   · 细节行', '[+0ms] 级别 1 的行'])

  lvl = 3
  tr.ssh('multi\nline\r\nsecond')
  assert.deepEqual(lines.slice(-3), ['[+0ms] ssh2> multi', '[+0ms] ssh2> line', '[+0ms] ssh2> second'])
  tr.dispose()
})

test('等待时间线：▶ 等 → ⏳ 心跳（含已等秒数/上限）→ ✔/✘；结束后不再心跳', async () => {
  let t = 0
  const lines: string[] = []
  const tr = new DebugTracer({
    emit: (l) => lines.push(l),
    getLevel: () => 1,
    now: () => t,
    heartbeatMs: 15
  })
  const w = tr.wait(1, 'SSH 握手（KEX / 算法协商）', { detail: '等服务器标识', timeoutMs: 60000 })
  assert.deepEqual(lines, ['[+0ms] ▶ 等 SSH 握手（KEX / 算法协商）（等服务器标识；上限 60s）'])

  t = 5200
  await sleep(45)
  assert.ok(
    lines.includes('[+5200ms] ⏳ 仍在等 SSH 握手（KEX / 算法协商）（已 5s / 上限 60s）'),
    `应出现等待心跳，实际：\n${lines.join('\n')}`
  )

  w.ok('已协商算法')
  assert.equal(lines.at(-1), '[+5200ms] ✔ SSH 握手（KEX / 算法协商）（5200ms）：已协商算法')
  const before = lines.length
  t = 9000
  await sleep(45)
  assert.equal(lines.length, before, 'ok 之后不能再打心跳')
  tr.dispose()
})

test('无超时的等待（等用户输入）：只打「已 Ns」，不写上限；超时失败用「超时」字样', async () => {
  let t = 0
  const lines: string[] = []
  const tr = new DebugTracer({ emit: (l) => lines.push(l), getLevel: () => 1, now: () => t, heartbeatMs: 15 })
  const w = tr.wait(1, 'MFA 动态码输入', { detail: '在终端里输入后回车' })
  t = 6000
  await sleep(35)
  assert.ok(lines.some((l) => l.includes('⏳ 仍在等 MFA 动态码输入（已 6s）')), lines.join('\n'))
  assert.ok(!lines.some((l) => l.includes('上限')), '无超时时不该出现「上限」')
  w.fail('用户取消')
  assert.equal(lines.at(-1), '[+6000ms] ✘ MFA 动态码输入 失败（6000ms）：用户取消')

  const w2 = tr.wait(1, 'TCP 建连', { timeoutMs: 60000 })
  w2.fail('Timed out while waiting for handshake', { timedOut: true })
  assert.ok(lines.at(-1)?.includes('✘ TCP 建连 超时'), lines.at(-1))
  tr.dispose()
})

test('嵌套等待：心跳只打最内层（等认证里的 MFA 输入不会刷「仍在等 SSH 认证」）', async () => {
  let t = 0
  const lines: string[] = []
  const tr = new DebugTracer({ emit: (l) => lines.push(l), getLevel: () => 1, now: () => t, heartbeatMs: 15 })
  const outer = tr.wait(1, 'SSH 认证', { detail: '密码 / keyboard-interactive', timeoutMs: 60000 })
  t = 3000
  const inner = tr.wait(1, 'MFA 动态码输入', { detail: '在终端里输入后回车' })
  await sleep(35)
  const hb1 = lines.filter((l) => l.includes('⏳'))
  assert.ok(hb1.length >= 1 && hb1[hb1.length - 1].includes('仍在等 MFA 动态码输入'), lines.join('\n'))
  assert.ok(!hb1.some((l) => l.includes('仍在等 SSH 认证')), '内层在等时，外层不该抢心跳')

  t = 8000
  inner.ok('已收到 6 位动态码')
  await sleep(35)
  const hb2 = lines.filter((l) => l.includes('⏳'))
  assert.ok(hb2[hb2.length - 1].includes('仍在等 SSH 认证'), `内层结束后应恢复外层心跳：\n${lines.join('\n')}`)
  assert.ok(hb2[hb2.length - 1].includes('已 8s'), hb2[hb2.length - 1])
  outer.ok('认证成功')
  tr.dispose()
})

test('failActive：error/close 时把所有挂着的等待收尾并停心跳', async () => {
  let t = 0
  const lines: string[] = []
  const tr = new DebugTracer({ emit: (l) => lines.push(l), getLevel: () => 1, now: () => t, heartbeatMs: 15 })
  tr.wait(1, 'TCP 建连', { detail: 'h:22', timeoutMs: 60000 })
  t = 100
  tr.wait(1, 'SSH 握手', { detail: 'KEX', timeoutMs: 60000 })
  t = 2500
  tr.failActive('连接被关闭')
  assert.ok(lines.some((l) => l.includes('✘ TCP 建连 失败') && l.includes('连接被关闭')), lines.join('\n'))
  assert.ok(lines.some((l) => l.includes('✘ SSH 握手 失败')), lines.join('\n'))
  const n = lines.length
  t = 9000
  await sleep(40)
  assert.equal(lines.length, n, 'failActive 之后不能再心跳')
  tr.dispose()
})

test('等待中途打开级别：已经在等也会出心跳（扩展里「卡住后再开调试」靠这个）', async () => {
  let lvl: DebugLevel = 0
  let t = 0
  const lines: string[] = []
  const tr = new DebugTracer({ emit: (l) => lines.push(l), getLevel: () => lvl, now: () => t, heartbeatMs: 15 })
  const w = tr.wait(1, 'SSH 握手', { timeoutMs: 60000 })
  t = 5000
  await sleep(35)
  assert.equal(lines.length, 0, '级别 0 时一行都不出')
  lvl = 1 // 卡住之后用户才打开 -v
  t = 7000
  await sleep(35)
  assert.ok(
    lines.some((l) => l.includes('⏳ 仍在等 SSH 握手（已 7s / 上限 60s）')),
    `中途开级别后应马上出心跳：\n${lines.join('\n')}`
  )
  w.ok()
  tr.dispose()
})

test('脱敏贯穿所有输出（含 ssh2 行与心跳）；默认级别动态跟着 setDefaultDebugLevel', async () => {
  const lines: string[] = []
  setDefaultDebugLevel(0)
  const tr = new DebugTracer({
    emit: (l) => lines.push(l),
    now: () => 0,
    secrets: () => ['s3cr3t-pass', '123456']
  })
  tr.wait(1, '认证', { detail: 'password=s3cr3t-pass', timeoutMs: 60000 })
  assert.equal(lines.length, 0)
  setDefaultDebugLevel(3) // 默认级别动态读 → 立刻生效
  tr.ssh('server said password=s3cr3t-pass otp=123456')
  tr.info(2, '用密码 s3cr3t-pass 重试')
  assert.ok(lines.some((l) => l.includes('ssh2> server said password=*** otp=***')), lines.join('\n'))
  assert.ok(lines.some((l) => l.includes('用密码 *** 重试')), lines.join('\n'))
  assert.ok(!lines.join('\n').includes('s3cr3t-pass'), '明文密码绝不能出现')
  assert.ok(!lines.join('\n').includes('123456'), '明文动态码绝不能出现')
  tr.dispose()
  assert.equal(getDefaultDebugLevel(), 3)
  setDefaultDebugLevel(0)
})
