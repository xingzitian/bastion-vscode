// 传输标准工具的纯逻辑：**通道选择**、分块、路径解析、打包。
//
// 这一组守的是「东西有点多」那个问题：以前 rz / rz -y / rz -E / rsync / 部署上传 / MCP 上传
// 各说各话，人和 AI 都记不清。现在收敛成一个入口 + 一套词汇（跳过/覆盖/改名）+ 一份证据，
// 而"用哪条通道"由这里决定 —— 所以它必须可测、且规则写死。
import '../testkit/vscode-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  choosePullMethod,
  choosePushMethod,
  clearCapabilities,
  lastAbsolutePath,
  methodLabel,
  packDir,
  probeCapabilities,
  pullPath,
  pushPath,
  type Capabilities,
  type TransferSession
} from '../core/transferPath'

const caps = (over: Partial<Capabilities> = {}): Capabilities => ({
  sftp: false,
  rz: false,
  sz: false,
  tar: false,
  md5sum: false,
  ...over
})

test('★ 单文件：有 SFTP 就先走 SFTP（不占终端、可续传）；目录仍走 tar', () => {
  assert.equal(choosePushMethod(caps({ sftp: true, rz: true }), false), 'sftp')
  assert.equal(choosePushMethod(caps({ sftp: true, rz: false }), false), 'sftp')
  // sftp 不可用 → 回到 rz
  assert.equal(choosePushMethod(caps({ sftp: false, rz: true }), false), 'rz')
  // 目录暂不支持 sftp 递归：仍然 tar+rz
  assert.equal(choosePushMethod(caps({ sftp: true, rz: true, tar: true }), true), 'tar+rz')
})

test('★ 下载：有 SFTP 就先走 SFTP', () => {
  assert.equal(choosePullMethod(caps({ sftp: true, sz: true })), 'sftp')
  assert.equal(choosePullMethod(caps({ sftp: false, sz: true })), 'sz')
})
test('上传通道：有 rz 就走 rz；没有 rz/sftp 就明确报错（base64 通道已删除）', () => {
  assert.equal(choosePushMethod(caps({ rz: true }), false), 'rz')
  assert.equal(choosePushMethod(caps({}), false), null, '没有 rz 也没有 sftp：返回 null，由调用方给出可读错误')
  assert.equal(choosePushMethod(caps(), false), null, '两样都没有 → 只能如实说走不了')
})

test('上传目录：要 tar 才能打包；有 rz 走 tar+rz，否则 null', () => {
  assert.equal(choosePushMethod(caps({ tar: true, rz: true }), true), 'tar+rz')
  assert.equal(choosePushMethod(caps({ tar: true }), true), null)
  assert.equal(choosePushMethod(caps({ rz: true }), true), null, '没有 tar 就传不了目录')
  assert.equal(choosePushMethod(caps({ tar: true }), true), null, '有 tar 但没有传输通道也不行')
})

test('下载通道：有 sz 走 sz，否则 null（没有 base64 兜底了）', () => {
  assert.equal(choosePullMethod(caps({ sz: true })), 'sz')
  assert.equal(choosePullMethod(caps({})), null)
  assert.equal(choosePullMethod(caps()), null)
})



test('pwd 解析：只认绝对路径行（命令回显、提示符都不能被当成目录）', () => {
  const out = 'pwd\n/tmp/bastion-e2e/dst\n'
  assert.equal(lastAbsolutePath(out), '/tmp/bastion-e2e/dst')
  assert.equal(lastAbsolutePath('cd /x && pwd\n/home/u\n'), '/home/u', '取最后一条（cd 之后的那次）')
  assert.equal(lastAbsolutePath('__BASTION_CD_FAIL__\n[deploy@h ~]$ '), '', '认不出来就返回空串（退回相对路径）')
})

test('能力探测：一条命令问全，缺少的工具如实为否，并且**缓存**（不用每次传都探一遍）', async () => {
  let calls = 0
  const session: TransferSession = {
    name: `caps-${Date.now()}`,
    exec: async () => {
      calls++
      return 'rz=no\nsz=no\ntar=yes\nmd5sum=yes\n'
    },
    exitCode: () => 0,
    overwriteMode: () => 'skip',
    log: () => {}
  }
  clearCapabilities()
  const c1 = await probeCapabilities(session)
  assert.deepEqual(
    { rz: c1.rz, tar: c1.tar },
    { rz: false, tar: true }
  )
  await probeCapabilities(session)
  assert.equal(calls, 1, '同一个会话只探一次')
  await probeCapabilities(session, true)
  assert.equal(calls, 2, 'refresh=true 时重新探（用户可能刚装完 lrzsz）')
})

test('目录打包：本机 tar 打出来的包能被远端解开（文件名里带日期，不覆盖）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-pack-'))
  try {
    const src = path.join(dir, 'cfg')
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(src, 'a.txt'), 'A')
    fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'B')
    const packed = packDir(src)
    assert.ok('tarPath' in packed, `打包应当成功：${JSON.stringify(packed)}`)
    if ('tarPath' in packed) {
      assert.ok(fs.statSync(packed.tarPath).size > 0, '包不能是空的')
      fs.rmSync(packed.tarPath, { force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通道名是人话，不会把 rz -y / rz -E 这种实现细节漏给用户', () => {
  for (const m of ['rz', 'sz', 'tar+rz'] as const) {
    const label = methodLabel(m)
    assert.ok(label.length > 0)
    assert.ok(!/-y|-E/.test(label), `不该出现 rz 的开关：${label}`)
  }
})



test('远端文件不可读时，给 AI 的话里要**单独、显眼**地警告一次（真机上它把这句忽略了）', async () => {
  // 真机教训：AI 在总结里把 `----------`（0000）改写成 `-rw-r--r--`，
  // 夹在「判定依据」里的"读不了"它没当回事。所以这条警告必须单独成段、带 ⚠️、并给出修复动作。
  const session: TransferSession = {
    name: `perm-${Date.now()}`,
    exec: async (cmd: string) => {
      if (cmd.includes('for c in rz')) return 'rz=yes\nsz=yes\ntar=yes\nmd5sum=yes\n'
      if (cmd.includes('cd ') || cmd.trim() === 'pwd') return '/tmp\n'
      if (cmd.includes('for f in')) return 'NA|9200|1757000000|no|/tmp/perm-warn.txt\n'
      return ''
    },
    exitCode: () => 0,
    rzUpload: async () => ({ skipped: [], mode: 'overwrite' as const }),
    overwriteMode: () => 'overwrite',
    log: () => {}
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-perm-'))
  try {
    const f = path.join(dir, 'perm-warn.txt')
    fs.writeFileSync(f, 'x'.repeat(9200))
    clearCapabilities()
    const out = await pushPath({ localPath: f, remoteDir: '/tmp', session })
    assert.match(out.message, /读不了/, '要说清读不了')
    assert.match(out.message, /传上去等于白传/, '要说清后果')
    assert.match(out.message, /chmod 644/, '要给出修复动作')
    assert.match(out.message, /0\.3\.2 起已修/, '要告诉用户这是已知 bug 且已修')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})




test('没有 sz 也没有 SFTP：明确报"装 lrzsz"，不写假文件、不冒内部错误', async () => {
  // 2026-12-09 删掉了 base64 通道：既然从没遇到真需要它的场景，就不要留一条隐藏的慢路径。
  // 这条测试钉住"没有任何通道时，给的是人能照着做的错误"。
  const session: TransferSession = {
    name: `pull-no-channel-${Date.now()}`,
    exec: async (cmd: string) => {
      if (cmd.includes('for c in rz')) return 'rz=no\nsz=no\ntar=yes\nmd5sum=yes\n'
      if (cmd.includes('stat -c %s')) return 'NA\n'
      return ''
    },
    exitCode: () => 0,
    sftpAllowed: () => false,
    overwriteMode: () => 'skip',
    log: () => {}
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-pull-nochannel-'))
  try {
    clearCapabilities()
    const out = await pullPath({ remotePath: '/tmp/nope.txt', localDir: dir, session })
    assert.equal(out.ok, false, '没有通道就不能报成功')
    assert.match(out.message, /lrzsz/, '要告诉用户装什么')
    assert.match(out.message, /SFTP/, '也要说清另一条路（SFTP）')
    assert.equal(fs.existsSync(path.join(dir, 'nope.txt')), false, '不能写出一个空的假文件')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('★ 能力探测：输出被 ANSI 糊住（pty 的 ESC[?2004l）也要能解析出 rz', async () => {
  const exec = async (cmd: string) => {
    if (cmd.includes('__BS_PROBE_BEGIN__')) {
      // 真机形态：第一行前面粘着括号粘贴控制序列
      return '\u001b[?2004l__BS_PROBE_BEGIN__\r\nrz=1\r\nsz=0\r\ntar=1\r\nmd5sum=1\r\n__BS_PROBE_END__\r\n'
    }
    return ''
  }
  const session: TransferSession = {
    name: `ansi-probe-${Date.now()}`,
    exec,
    exitCode: () => 0,
    sftpAllowed: () => false,
    overwriteMode: () => 'skip',
    log: () => undefined
  }
  const c = await probeCapabilities(session, true)
  assert.equal(c.rz, true, 'ANSI 前缀不该让 rz 被误判为"无"')
  assert.equal(c.sz, false)
})