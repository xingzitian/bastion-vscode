// 传输历史下沉 core（0.4.23）：读写/清空/旧格式兼容/上限/记录规则（write/read 临时文件、push 失败可重试）
//
// 纯 Node 测试（不加载 vscode 桩）：core/transferHistory 必须能脱离扩展独立工作 ——
// 桌面/CLI 共用同一份 `<共享目录>/transferHistory.jsonc`。用 BASTIONSHELL_SHARED_DIR 隔离，不碰真实用户目录。
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MAX_HISTORY,
  TRANSFER_FILE,
  TRANSFER_HEADER,
  aiTempKind,
  clearTransferHistory,
  clearTransferHistoryFile,
  computeSpeed,
  onTransferHistoryChange,
  readTransferHistory,
  recordSftpOutcome,
  recordTransferHistory,
  transferHistoryPath
} from '../core/transferHistory'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-xfer-'))
process.env.BASTIONSHELL_SHARED_DIR = dir
const fp = path.join(dir, TRANSFER_FILE)

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

beforeEach(() => {
  clearTransferHistory()
})

/** 读文件并剥掉中文说明注释，返回解析后的数组 */
function readRaw(): Array<Record<string, unknown>> {
  const raw = fs.readFileSync(fp, 'utf8')
  return JSON.parse(
    raw
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
  ) as Array<Record<string, unknown>>
}

test('路径：transfers 落在共享目录（BASTIONSHELL_SHARED_DIR）下', () => {
  assert.equal(transferHistoryPath(), fp)
  assert.equal(path.basename(fp), 'transferHistory.jsonc')
})

test('空/不存在 → []；写一条后文件带中文说明头、字段完整、最新在前', () => {
  assert.deepEqual(readTransferHistory(), [], '文件不存在时返回空数组')
  const r = recordTransferHistory({
    direction: 'send',
    name: 'app.conf',
    ok: true,
    bytesSent: 2048,
    localPath: '/local/app.conf',
    remotePath: '/etc/app/app.conf',
    method: 'sftp',
    profile: 'prod-web',
    startedAt: 1000,
    endedAt: 2000
  })
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'prod-web')
  assert.equal(r.speed, 2048, '2KB / 1s = 2048 B/s')
  const list = readTransferHistory()
  assert.equal(list.length, 1)
  assert.deepEqual(list[0], r, '读回来与返回值一致')
  const raw = fs.readFileSync(fp, 'utf8')
  assert.match(raw, /BastionShell 传输历史/, '说明头要写进文件')
  assert.ok(raw.startsWith('// ===='), '注释在最前面')
  assert.ok(raw.includes('// 字段说明：'), '字段说明在文件里（TRANSFER_HEADER 生效）')
  assert.ok(TRANSFER_HEADER.startsWith('// ===='))
  const parsed = readRaw()
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].name, 'app.conf')
  assert.equal(parsed[0].method, 'sftp')
  assert.equal(parsed[0].profile, 'prod-web')
  assert.equal(parsed[0].ok, true)
  assert.equal(parsed[0].error, undefined, '成功时不写 error')
})

test('最新在最前；无 id/大小/时间也能补齐', () => {
  recordTransferHistory({ direction: 'send', name: 'old.txt', ok: true, bytesSent: 1 })
  recordTransferHistory({ direction: 'receive', name: 'new.txt', ok: true, bytesSent: 2 })
  const list = readTransferHistory()
  assert.deepEqual(list.map((x) => x.name), ['new.txt', 'old.txt'])
  for (const x of list) {
    assert.ok(x.id, '缺省 id 要补')
    assert.ok(Number.isFinite(x.startedAt) && Number.isFinite(x.endedAt), '缺省时间要补')
    assert.equal(x.bytesTotal, x.bytesSent, 'bytesTotal 缺省 = bytesSent')
  }
})

test('兼容旧格式：旧记录（无 method/profile）照常读出；新记录插在最前', () => {
  const legacy = [
    {
      id: 'old-1',
      direction: 'send',
      name: 'legacy.bin',
      bytesSent: 10,
      bytesTotal: 10,
      localPath: 'C:\\old\\legacy.bin',
      retryPaths: ['C:\\old\\legacy.bin'],
      ok: false,
      error: '远端磁盘满',
      startedAt: 100,
      endedAt: 200,
      speed: 100
    },
    {
      id: 'old-2',
      direction: 'receive',
      name: 'old-rz.log',
      bytesSent: 5,
      bytesTotal: 5,
      ok: true,
      startedAt: 50,
      endedAt: 60
    }
  ]
  const text = `${TRANSFER_HEADER}\n${JSON.stringify(legacy, null, 2)}\n`
  fs.writeFileSync(fp, text, 'utf8')
  const read = readTransferHistory()
  assert.equal(read.length, 2)
  assert.equal(read[0].name, 'legacy.bin')
  assert.equal(read[0].method, undefined, '旧记录没有 method，保持原样（不能凭空编）')
  assert.equal(read[0].profile, undefined)
  assert.deepEqual(read[0].retryPaths, ['C:\\old\\legacy.bin'])

  recordTransferHistory({ direction: 'send', name: 'fresh.txt', ok: true, bytesSent: 1, method: 'sftp' })
  const after = readTransferHistory()
  assert.deepEqual(after.map((x) => x.name), ['fresh.txt', 'legacy.bin', 'old-rz.log'])
  assert.equal(after[1].error, '远端磁盘满', '旧记录字段不能丢')
})

test('旧版 transferHistory.json 自动迁移为 .jsonc（数据保留、原文件移除）', () => {
  fs.rmSync(fp, { force: true })
  const old = path.join(dir, 'transferHistory.json')
  const legacy = [{ id: 'x', direction: 'send', name: 'from-old-json.txt', bytesSent: 1, bytesTotal: 1, ok: true, startedAt: 1, endedAt: 2 }]
  fs.writeFileSync(old, JSON.stringify(legacy), 'utf8')
  const read = readTransferHistory()
  assert.equal(read.length, 1)
  assert.equal(read[0].name, 'from-old-json.txt')
  assert.ok(fs.existsSync(fp), '应生成 .jsonc')
  assert.equal(fs.existsSync(old), false, '旧 .json 迁移后移除')
  assert.match(fs.readFileSync(fp, 'utf8'), /BastionShell 传输历史/)
})

test('坏文件：备份 .bak 并按空历史处理（不崩）', () => {
  fs.writeFileSync(fp, '{ this is not json', 'utf8')
  assert.deepEqual(readTransferHistory(), [])
  assert.ok(fs.existsSync(fp + '.bak'), '坏文件要备份为 .bak')
})

test('上限 200 条：文件与读取都截断，最新保留', () => {
  assert.equal(MAX_HISTORY, 200)
  for (let i = 0; i < 205; i++) {
    recordTransferHistory({ direction: 'send', name: `f${i}.txt`, ok: true, bytesSent: 1, startedAt: i, endedAt: i + 1 })
  }
  const list = readTransferHistory()
  assert.equal(list.length, 200)
  assert.equal(list[0].name, 'f204.txt', '最新的在最前')
  assert.equal(list[199].name, 'f5.txt', '最旧的 5 条被截掉')
  assert.equal(readRaw().length, 200)
})

test('清空：内存/文件都归零；clearTransferHistoryFile 是同义别名', () => {
  recordTransferHistory({ direction: 'send', name: 'a.txt', ok: true, bytesSent: 1 })
  assert.equal(readTransferHistory().length, 1)
  clearTransferHistory()
  assert.deepEqual(readTransferHistory(), [])
  assert.match(fs.readFileSync(fp, 'utf8'), /BastionShell 传输历史/, '清空后仍保留说明头')
  assert.deepEqual(readRaw(), [])
  assert.equal(clearTransferHistoryFile, clearTransferHistory)
})

test('变更通知：写入/清空同步回调；退订后不再收到；监听器抛错不影响写入', () => {
  let n = 0
  const off = onTransferHistoryChange(() => {
    n += 1
  })
  const offBad = onTransferHistoryChange(() => {
    throw new Error('订阅者炸了')
  })
  recordTransferHistory({ direction: 'send', name: 'a.txt', ok: true, bytesSent: 1 })
  assert.equal(n, 1)
  clearTransferHistory()
  assert.equal(n, 2)
  off()
  offBad()
  recordTransferHistory({ direction: 'send', name: 'b.txt', ok: true, bytesSent: 1 })
  assert.equal(n, 2, '退订后不再回调')
  assert.equal(readTransferHistory()[0].name, 'b.txt', '监听器抛错不能影响记录落盘')
})

// ───────────────────────── 记录规则（0.4.19 语义） ─────────────────────────

test('记录规则：write 临时文件 → 不留 localPath、不给 retryPaths、备注 AI 写入', () => {
  const local = path.join(os.tmpdir(), 'bastion-write-abc123', 'app.conf')
  const r = recordSftpOutcome({
    profile: 'prod',
    direction: 'send',
    localPath: local,
    remotePath: '/etc/app/app.conf',
    bytes: 8,
    ok: true,
    startedAt: 1000,
    endedAt: 2000
  })
  assert.equal(r.name, 'app.conf')
  assert.equal(r.direction, 'send')
  assert.equal(r.method, 'sftp')
  assert.equal(r.profile, 'prod')
  assert.equal(r.remotePath, '/etc/app/app.conf')
  assert.equal(r.localPath, undefined, '临时文件用完即删，不能记临时 localPath')
  assert.equal(r.retryPaths, undefined, '临时文件没得重试')
  assert.equal(r.ok, true)
  assert.equal(r.error, undefined)
  assert.equal(r.bytesSent, 8)
  assert.equal(r.speed, 8, '8B / 1s = 8 B/s')
  assert.match(r.note ?? '', /AI 写入/)
  // 树/面板可用：落盘文件里也不该出现临时路径
  const raw = fs.readFileSync(fp, 'utf8')
  assert.doesNotMatch(raw, /bastion-write-abc123/)
})

test('记录规则：read 临时目录 → 不留 localPath、不给 retryPaths、备注 AI 读取', () => {
  const local = path.join(os.tmpdir(), 'bastion-read-xyz', 'app.log')
  const r = recordSftpOutcome({
    profile: 'prod',
    direction: 'receive',
    localPath: local,
    remotePath: '/var/log/app.log',
    bytes: 1024,
    ok: true,
    startedAt: 1000,
    endedAt: 2000
  })
  assert.equal(r.name, 'app.log')
  assert.equal(r.direction, 'receive')
  assert.equal(r.localPath, undefined)
  assert.equal(r.retryPaths, undefined)
  assert.match(r.note ?? '', /AI 读取/)
})

test('记录规则：push 真实文件失败 → 记 localPath + retryPaths（可重试）；成功 → 不记 retryPaths', () => {
  const local = path.join(dir, 'deploy.sh')
  fs.writeFileSync(local, 'echo hi')
  const bad = recordSftpOutcome({
    profile: 'prod',
    direction: 'send',
    localPath: local,
    ok: false,
    error: 'Permission denied',
    startedAt: 1000,
    endedAt: 1000
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.name, 'deploy.sh', '失败时按本地文件名')
  assert.equal(bad.localPath, local)
  assert.deepEqual(bad.retryPaths, [local], '失败且源文件在 → 可重试')
  assert.equal(bad.error, 'Permission denied')
  assert.equal(bad.remotePath, undefined)

  const good = recordSftpOutcome({
    profile: 'prod',
    direction: 'send',
    localPath: local,
    remotePath: '/opt/app/deploy.sh',
    bytes: 7,
    ok: true,
    startedAt: 1000,
    endedAt: 2000
  })
  assert.equal(good.localPath, local, '真实本地文件要记下来')
  assert.equal(good.remotePath, '/opt/app/deploy.sh')
  assert.equal(good.retryPaths, undefined, '成功不给重试')
  assert.equal(good.note, undefined)
})

test('记录规则：下载失败不给 retryPaths；skipped 自动加备注；失败无 error 记「未知原因」', () => {
  const down = recordSftpOutcome({
    profile: 'prod',
    direction: 'receive',
    remotePath: '/etc/nope.conf',
    ok: false,
    error: 'No such file',
    startedAt: 1000,
    endedAt: 1000
  })
  assert.equal(down.ok, false)
  assert.equal(down.retryPaths, undefined, '下载重试需要远端原始命令，不做')
  assert.equal(down.localPath, undefined)
  assert.equal(down.name, 'nope.conf')

  const skipped = recordSftpOutcome({
    profile: 'prod',
    direction: 'send',
    localPath: path.join(dir, 'same.txt'),
    remotePath: '/tmp/same.txt',
    bytes: 5,
    ok: true,
    skipped: true,
    startedAt: 1000,
    endedAt: 1000
  })
  assert.match(skipped.note ?? '', /远端已有同大小文件，跳过/)

  const noErr = recordSftpOutcome({ direction: 'send', localPath: path.join(dir, 'x.bin'), ok: false, startedAt: 1, endedAt: 2 })
  assert.equal(noErr.error, '未知原因', 'SFTP 失败没给原因时补「未知原因」')
  assert.deepEqual(noErr.retryPaths, [path.join(dir, 'x.bin')])
})

test('记录规则：显式 retryPaths 优先；note 合并（AI 备注 + 额外备注）', () => {
  const local = path.join(dir, 'x.bin')
  const r = recordSftpOutcome({
    direction: 'send',
    localPath: local,
    ok: false,
    error: 'boom',
    retryPaths: ['/other'],
    note: '额外说明',
    startedAt: 1,
    endedAt: 2
  })
  assert.deepEqual(r.retryPaths, ['/other'])
  assert.equal(r.note, '额外说明')
  const temp = path.join(os.tmpdir(), 'bastion-read-1', 'r.txt')
  const r2 = recordSftpOutcome({ direction: 'receive', localPath: temp, remotePath: '/r.txt', ok: true, note: '断点续传', startedAt: 1, endedAt: 2 })
  assert.match(r2.note ?? '', /AI 读取/)
  assert.match(r2.note ?? '', /断点续传/)
})

test('aiTempKind：只认 bastion-write-/bastion-read- 临时目录', () => {
  assert.equal(aiTempKind(undefined), null)
  assert.equal(aiTempKind('/tmp/bastion-write-abc/app.conf'), 'write')
  assert.equal(aiTempKind('C:\\Users\\x\\Temp\\bastion-write-abc\\a.txt'), 'write')
  assert.equal(aiTempKind('/tmp/bastion-read-abc/app.log'), 'read')
  assert.equal(aiTempKind('/opt/app/deploy.sh'), null)
  assert.equal(aiTempKind('/tmp/other/app.conf'), null)
})

test('速率：样本 <400ms 不记 speed；≥400ms 按 bytes/耗时算；显式 speed=0 不写', () => {
  assert.equal(computeSpeed(100, 1000, 1200), undefined, '200ms 样本太短')
  assert.equal(computeSpeed(0, 1000, 5000), undefined, '0 字节不算')
  assert.equal(computeSpeed(1000, 1000, 2000), 1000)
  const fast = recordTransferHistory({ direction: 'send', name: 'tiny.txt', ok: true, bytesSent: 209, startedAt: 1000, endedAt: 1030 })
  assert.equal(fast.speed, undefined, '小文件秒传不写没意义的 0 B/s')
  const raw = fs.readFileSync(fp, 'utf8')
  assert.doesNotMatch(raw, /"speed": 0/)
  const explicit0 = recordTransferHistory({ direction: 'send', name: 'tiny2.txt', ok: true, bytesSent: 209, startedAt: 1000, endedAt: 2000, speed: 0 })
  assert.equal(explicit0.speed, undefined, '显式 0 也不写')
})

test('通用记录：失败保留 error（不给默认值，保持旧 zmodem 语义）；ok:null 也能落盘', () => {
  const fail = recordTransferHistory({ direction: 'send', name: 'zm.txt', ok: false, bytesSent: 1, bytesTotal: 2, startedAt: 1, endedAt: 2 })
  assert.equal(fail.error, undefined, '通用入口不补「未知原因」（SFTP 入口才补）')
  assert.equal(fail.bytesTotal, 2)
  const running = recordTransferHistory({ direction: 'receive', name: 'mid.txt', ok: null, bytesSent: 1, startedAt: 1 })
  assert.equal(running.ok, null)
})
