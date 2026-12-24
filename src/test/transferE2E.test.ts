// 传输标准工具的端到端测试（真 SSH + 真远端文件系统 + 真 ZMODEM/rz 上传）。
//
// 测试台（`tools/ssh-testbed/setup-wsl.sh`）是 WSL 里的本地 sshd（127.0.0.1:2222，装了 lrzsz），
// 也就是「直连档案 + 目标机有 rz」的形状。这里验证：
//   · 能力探测：测试台装了 lrzsz → rz/sz 为是、tar/md5sum 为是（已无 base64 兜底）
//   · 真 rz 上传：远端文件必须可读、权限不能是 0（真机惨案：以前传上去是 0000）
//   · 真 rz 上传：中文/空格文件名也要能传（远端 shell 引用不能出错）
// 目标机没有 rz 时的降级/报错路径由 `src/test/transferPath.test.ts` 单测覆盖。
//
// 没有测试台时自动跳过（环境变量见 `tools/ssh-testbed/setup-wsl.sh`）。
import '../testkit/vscode-stub'
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { REMOTE_BASE, SKIP, connectRig, q, rzUploadViaRig, type Rig } from './transferE2Ekit'
import { clearCapabilities, probeCapabilities, pushPath, type TransferSession } from '../core/transferPath'

/**
 * **整套共用一个连接**：每项测试各连一次会把测试台的 sshd 并发连接吃满，
 * 传输工具本身也不需要每次重连。
 */
let rig: Rig | undefined
before(async () => {
  if (!SKIP) rig = await connectRig()
})
after(() => {
  rig?.close()
})

/**
 * 把测试台的 rig 适配成传输工具要的会话接口。
 *
 * `rzUpload` 走**真实 ZMODEM（rz）**（`rzUploadViaRig`，生产同一套控制器）；
 * 不提供 sftp / sz —— 测试台是直连 + 有 lrzsz，上传就该走 rz 这条通道。
 */
function sessionOf(r: Rig, name: string): TransferSession {
  return {
    name,
    exec: (cmd) => r.exec(cmd),
    exitCode: () => 0,
    rzUpload: (paths) => rzUploadViaRig(r, paths, 'overwrite', REMOTE_BASE),
    overwriteMode: () => 'overwrite',
    log: () => {}
  }
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('探测：测试台装了 lrzsz（部署/rz e2e 需要）→ rz/sz 为是、tar/md5sum 为是', { skip: SKIP }, async () => {
  const r = rig!
  clearCapabilities()
  const caps = await probeCapabilities(sessionOf(r, `probe-${Date.now()}`), true)
  assert.equal(caps.rz, true, '测试台应装了 lrzsz（tools/ssh-testbed/setup-wsl.sh）')
  assert.equal(caps.sz, true)
  assert.equal(caps.tar, true, '目录上传（tar+rz）要用 tar')
  assert.equal(caps.md5sum, true, '上传后回读校验要用 md5sum')
  assert.equal((caps as unknown as Record<string, unknown>).base64, undefined, 'base64 通道已删除，不该再有这个字段')
})

test('真 rz 上传后远端文件必须**可读**、权限不能是 0（真机惨案：以前传上去是 0000）', { skip: SKIP }, async () => {
  const r = rig!
  const dir = tmp('bastion-mode-')
  try {
    const local = path.join(dir, 'mode-probe.txt')
    fs.writeFileSync(local, 'hello')
    const name = `mode-${Date.now()}`
    clearCapabilities(name)
    const out = await pushPath({ localPath: local, remoteDir: REMOTE_BASE, session: sessionOf(r, name) })
    assert.equal(out.ok, true, out.message)
    assert.equal(out.method, 'rz', '没有 sftp 时上传应走 rz（真 ZMODEM）')

    const remote = `${REMOTE_BASE}/mode-probe.txt`
    const mode = (await r.exec(`stat -c %a ${q(remote)}`)).trim()
    assert.notEqual(mode, '0', `远端文件权限不能是 0（实测 ${mode}）`)
    const readable = (await r.exec(`[ -r ${q(remote)} ] && echo yes || echo no`)).trim()
    assert.equal(readable, 'yes', '传上去的文件必须可读：否则校验拿不到哈希，服务也读不了')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('真 rz 上传：中文/空格文件名也要能传（远端 shell 引用不能出错）', { skip: SKIP }, async () => {
  const r = rig!
  const dir = tmp('bastion-xfer-')
  try {
    const local = path.join(dir, '配置 备份.txt')
    fs.writeFileSync(local, 'hello 你好\n', 'utf8')
    const name = `xfer-cn-${Date.now()}`
    clearCapabilities(name)
    const out = await pushPath({ localPath: local, remoteDir: REMOTE_BASE, session: sessionOf(r, name) })
    assert.equal(out.ok, true, out.message)
    assert.equal(out.method, 'rz', '没有 sftp 时上传应走 rz（真 ZMODEM）')
    const back = await r.exec(`cat ${q(`${REMOTE_BASE}/配置 备份.txt`)}`)
    assert.match(back, /hello 你好/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
