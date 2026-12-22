// 「显示密码前先验本人」：系统认证调用层的纯逻辑 + PIN 兜底。
//
// 真机上已经确认两件事（2026-12-02）：
//   1. Windows Hello 的 WinRT 接口 PowerShell 5.1 能直接调（本机 CheckAvailabilityAsync 返回
//      DeviceNotPresent —— 这台是服务器，没配 Hello）；
//   2. 所以"系统认证不可用"是常态之一，PIN 兜底不是可选项。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const realShared = process.env.BASTIONSHELL_SHARED_DIR
let dir = ''

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-lock-'))
  process.env.BASTIONSHELL_SHARED_DIR = dir
})
after(() => {
  if (realShared === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
  else process.env.BASTIONSHELL_SHARED_DIR = realShared
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

async function mods() {
  const sys = await import('../core/systemAuth')
  const lock = await import('../core/vaultLock')
  return { sys, lock }
}

test('PowerShell 脚本：不把用户输入拼进脚本（原因走环境变量）', async () => {
  const { sys } = await mods()
  const script = sys.buildWindowsAuthScript('verify')
  assert.ok(script.includes('$env:BASTION_AUTH_REASON'), '原因必须走环境变量')
  assert.ok(script.includes('RequestVerificationAsync'))
  assert.ok(script.includes('BASTION_RESULT='))
  // 脚本是常量：换什么原因都不该变
  assert.equal(script, sys.buildWindowsAuthScript('verify'))
})

test('check 模式用 CheckAvailabilityAsync，verify 用 RequestVerificationAsync', async () => {
  const { sys } = await mods()
  assert.ok(sys.buildWindowsAuthScript('check').includes('CheckAvailabilityAsync'))
  assert.ok(!sys.buildWindowsAuthScript('check').includes('RequestVerificationAsync'))
  assert.ok(sys.buildWindowsAuthScript('verify').includes('RequestVerificationAsync'))
})

test('EncodedCommand 是 UTF-16LE 的 base64（中文/换行都不用转义）', async () => {
  const { sys } = await mods()
  const script = sys.buildWindowsAuthScript('check')
  const enc = sys.encodePowerShell(script)
  assert.match(enc, /^[A-Za-z0-9+/]+=*$/)
  assert.equal(Buffer.from(enc, 'base64').toString('utf16le'), script)
})

test('解析结果：认 BASTION_RESULT=Available / Verified', async () => {
  const { sys } = await mods()
  assert.equal(sys.parseAuthOutput('乱七八糟\r\nBASTION_RESULT=Available\r\n'), 'Available')
  assert.equal(sys.parseAuthOutput('BASTION_RESULT=Verified'), 'Verified')
  assert.equal(sys.parseAuthOutput('没有这一行'), '')
})

test('非 win32/darwin 平台：明确说没有系统认证（不假装成功）', async () => {
  const { sys } = await mods()
  if (process.platform === 'win32' || process.platform === 'darwin') return
  const c = await sys.checkSystemAuth('/ext')
  assert.equal(c.available, false)
  assert.equal(c.kind, 'none')
  const r = await sys.requestSystemAuth('/ext', '查看密码', 'none')
  assert.equal(r.ok, false)
})

test('mac helper 路径在扩展目录下的 native/ 里', async () => {
  const { sys } = await mods()
  assert.ok(sys.macHelperPath('/x/y').endsWith('/native/bastion-auth'))
})

// ── PIN 兜底 ──

test('没设过 PIN → hasPin=false；设了以后能验过', async () => {
  const { lock } = await mods()
  fs.rmSync(lock.lockFilePath(), { force: true })
  assert.equal(lock.hasPin(), false)
  lock.setPin('1234')
  assert.equal(lock.hasPin(), true)
  assert.equal(lock.verifyPin('1234').ok, true)
})

test('PIN 错 → 明确报错并给剩余次数；连续错到上限要冷却', async () => {
  const { lock } = await mods()
  fs.rmSync(lock.lockFilePath(), { force: true })
  lock.setPin('abcd')
  const r1 = lock.verifyPin('0000')
  assert.equal(r1.ok, false)
  assert.match(r1.reason ?? '', /还能试 4 次/)
  let last = r1
  for (let i = 0; i < 4; i++) last = lock.verifyPin('0000')
  assert.equal(last.ok, false)
  assert.match(last.reason ?? '', /先等/)
  // 冷却期间即使输对也不放行
  assert.equal(lock.verifyPin('abcd').ok, false)
})

test('PIN 文件里不能出现 PIN 明文（只有哈希+盐）', async () => {
  const { lock } = await mods()
  fs.rmSync(lock.lockFilePath(), { force: true })
  lock.setPin('my-secret-pin')
  const raw = fs.readFileSync(lock.lockFilePath(), 'utf8')
  assert.ok(!raw.includes('my-secret-pin'), '不能明文存 PIN：' + raw.slice(0, 120))
  assert.match(raw, /"scrypt"/)
})

test('PIN 太短要拒绝（4 位起）', async () => {
  const { lock } = await mods()
  assert.throws(() => lock.setPin('12'), /至少 4 位/)
})

test('验证通过 → 解锁态 5 分钟；lockNow 之后立刻失效', async () => {
  const { lock } = await mods()
  fs.rmSync(lock.lockFilePath(), { force: true })
  lock.setPin('1234')
  const now = Date.now()
  assert.equal(lock.verifyPin('1234', now).ok, true)
  assert.equal(lock.isUnlocked(now + 1000), true)
  assert.equal(lock.isUnlocked(now + lock.UNLOCK_TTL_MS + 1), false, '超过 TTL 要重新验')
  lock.verifyPin('1234', now)
  lock.lockNow()
  assert.equal(lock.isUnlocked(now), false, 'lockNow 后必须重新验')
})

// ── Windows 系统密码对话框（CredUI + LogonUser） ──

test('密码对话框脚本：要真的调 CredUI / LogonUser，且不把提示语拼进脚本', async () => {
  const { sys } = await mods()
  const s = sys.buildWindowsPasswordAuthScript()
  for (const k of ['CredUIPromptForWindowsCredentials', 'CredUnPackAuthenticationBuffer', 'LogonUser', 'CREDUIWIN_GENERIC', 'BASTION_RESULT=Verified']) {
    assert.ok(s.includes(k), `脚本里缺少 ${k}`)
  }
  assert.ok(s.includes('$env:BASTION_AUTH_REASON'), '提示语必须走环境变量（不能拼进脚本）')
  assert.ok(s.includes('BASTION_RESULT=WrongPassword'), '要能区分密码错')
})

test('LogonUser 失败码 → 人话（1327=账号没密码，要回落 PIN）', async () => {
  const { sys } = await mods()
  assert.equal(sys.parseLogonCode('LogonFailed:1327'), 1327)
  assert.equal(sys.parseLogonCode('Verified'), 0)
  assert.match(sys.logonFailureReason(1327), /没有密码/)
  assert.match(sys.logonFailureReason(1326), /不对/)
  assert.match(sys.logonFailureReason(9999), /9999/)
})

test('用户名预填：CredUI 要收到当前 Windows 账号（域\\用户名）', async () => {
  const { sys } = await mods()
  const s = sys.buildWindowsPasswordAuthScript()
  assert.ok(s.includes('CredPackAuthenticationBuffer'), '要用 CredPackAuthenticationBuffer 才能预填用户名')
  assert.ok(s.includes('$env:BASTION_AUTH_USER'), '预填的用户名从环境变量来（不拼进脚本）')

  // ⚠️ 不要断言"这台机器上能取到 USERNAME"：CI 跑在 Linux 上，那里根本没有这个变量
  // （2026-12-10 就是这么把 CI 弄红的）。改成**注入环境变量**验证逻辑本身。
  const saved = { u: process.env.USERNAME, d: process.env.USERDOMAIN }
  try {
    process.env.USERNAME = 'alice'
    process.env.USERDOMAIN = 'DESKTOP-X'
    assert.equal(sys.windowsAccountName(), 'DESKTOP-X\\alice', '应当拼成 域\\用户名')

    process.env.USERDOMAIN = ''
    assert.equal(sys.windowsAccountName(), 'alice', '没有域时只给用户名')

    delete process.env.USERNAME
    assert.equal(sys.windowsAccountName(), '', '没有用户名时返回空串（对话框只是不预填，不影响验证）')
  } finally {
    if (saved.u === undefined) delete process.env.USERNAME
    else process.env.USERNAME = saved.u
    if (saved.d === undefined) delete process.env.USERDOMAIN
    else process.env.USERDOMAIN = saved.d
  }
})

// ── macOS：没有预编译二进制时，首次使用现场编译 ──

test('helper 查找顺序：先本机编译的，再包里预编译的', async () => {
  const { sys } = await mods()
  const path = require('node:path')
  const list = sys.macHelperCandidates('/ext')
  assert.equal(list.length, 2)
  assert.equal(path.basename(list[0]), 'bastion-auth')
  assert.ok(list[0].includes('.bastionshell'), `第一顺位应是用户目录：${list[0]}`)
  assert.ok(list[1].includes('native'), `第二顺位应是扩展包：${list[1]}`)
})

test('firstExisting：挑第一个存在的，都没有返回 null', async () => {
  const { sys } = await mods()
  assert.equal(sys.firstExisting(['/a', '/b'], (p) => p === '/b'), '/b')
  assert.equal(sys.firstExisting(['/a', '/b'], () => false), null)
  assert.equal(sys.firstExisting([], () => true), null)
})

test('这个平台找不到 swiftc：明确报"装 Xcode 命令行工具"，而不是崩', async () => {
  const { sys } = await mods()
  // ⚠️ 不能只传 `{ PATH: '' }` 就断言 null：函数还会回退查 /usr/bin/swiftc、/usr/local/bin/swiftc，
  //    而 GitHub 的 ubuntu-latest 镜像**预装了 Swift**（/usr/local/bin/swiftc 软链）→ runner 上必挂
  //    （2026-12-22 定位：这是 CI 从 12-02 起一直红的第二个原因；本地 WSL 没装 Swift，所以一直没复现）。
  //    把固定路径与存在性判断注入，只验证"PATH 和固定路径都没有 → null"这段逻辑本身。
  assert.equal(sys.findSwiftc({ PATH: '' }, { fixedPaths: [], exists: () => false }), null)
})

test('PATH 里没有、固定路径里有 swiftc：回退到固定路径（GitHub runner 就是这种环境）', async () => {
  const { sys } = await mods()
  assert.equal(
    sys.findSwiftc(
      { PATH: '' },
      { fixedPaths: ['/usr/bin/swiftc', '/usr/local/bin/swiftc'], exists: (p) => p === '/usr/local/bin/swiftc' }
    ),
    '/usr/local/bin/swiftc'
  )
})

test('默认固定路径仍是 /usr/bin/swiftc、/usr/local/bin/swiftc（别被注入改坏）', async () => {
  const { sys } = await mods()
  assert.equal(sys.findSwiftc({ PATH: '' }, { exists: (p) => p === '/usr/local/bin/swiftc' }), '/usr/local/bin/swiftc')
  assert.equal(sys.findSwiftc({ PATH: '' }, { exists: (p) => p === '/usr/bin/swiftc' }), '/usr/bin/swiftc')
})

test('没有源码也没有二进制：给出可读原因（回落到本地 PIN 的入口）', async () => {
  const { sys } = await mods()
  const r = await sys.ensureMacHelper('C:\\nonexistent-ext-dir')
  assert.ok('error' in r, '应当返回 error 而不是抛异常')
  assert.match(r.error, /Touch ID 组件|源码/, r.error)
})

test('预编译的 macOS helper 必须在仓库里，且是 universal Mach-O（被替换/漏提交都会红）', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const p = path.join(__dirname, '..', '..', 'native', 'bastion-auth')
  assert.ok(fs.existsSync(p), 'native/bastion-auth 不在仓库里：macOS 用户就只能现场编译或回落 PIN')
  const buf = fs.readFileSync(p)
  assert.ok(buf.length > 50_000, `二进制太小（${buf.length} 字节），不像真的 Mach-O`)
  const magic = buf.subarray(0, 4).toString('hex')
  assert.ok(
    magic === 'cafebabe' || magic === 'cffaedfe' || magic === 'cafebabf',
    `不是 Mach-O 魔数（${magic}）：可能是 LFS 占位符或文本`
  )
  // universal（fat）二进制开头是 cafebabe/cafebabf；单架构是 feedface/feedfacf
  assert.ok(['cafebabe', 'cafebabf'].includes(magic), `应当是 universal binary（实际 ${magic}）`)
})
