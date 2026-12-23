// 扩展侧 log.ts：调试级别（含旧 verboseLog 兼容映射由 extension.ts 负责）、`-vv` 门控、落盘文件
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { debugLevelLabel, debugLogFile, getDebugLevel, log, logDebug, logVerbose, setDebugLevel } from '../log'

const realShared = process.env.BASTIONSHELL_SHARED_DIR
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-debuglog-'))
process.env.BASTIONSHELL_SHARED_DIR = dir

after(() => {
  setDebugLevel(0)
  if (realShared === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
  else process.env.BASTIONSHELL_SHARED_DIR = realShared
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

function read(): string {
  return fs.existsSync(debugLogFile()) ? fs.readFileSync(debugLogFile(), 'utf8') : ''
}

test('off（默认）：不写调试日志文件', () => {
  setDebugLevel(0)
  assert.equal(getDebugLevel(), 0)
  log('off-line')
  assert.equal(fs.existsSync(debugLogFile()), false, 'off 时不该创建调试日志文件')
})

test('debugLogFile 落在共享目录/logs 下；开 -v 后每行都落盘（带完整日期时间戳）', () => {
  assert.equal(debugLogFile(), path.join(dir, 'logs', 'bastion-debug.log'))
  setDebugLevel(1)
  assert.equal(getDebugLevel(), 1)
  log('hello-debug')
  const text = read()
  assert.match(text, /\[\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d\.\d{3}\] hello-debug/, text)
  assert.ok(text.includes('连接调试日志级别：-v（阶段时间线）'), '开级别本身也要记一行（方便对照时间点）')
})

test('logVerbose（zmodem 等）从 -vv 起才打；旧的 verboseLog=true 由扩展映射到至少 -vv', () => {
  setDebugLevel(1)
  logVerbose('verbose-at-v-should-not-appear')
  assert.equal(read().includes('verbose-at-v-should-not-appear'), false)

  setDebugLevel(2)
  logVerbose('verbose-at-vv-appears')
  assert.ok(read().includes('verbose-at-vv-appears'))

  setDebugLevel(1)
  logVerbose('verbose-again-ignored')
  assert.equal(read().includes('verbose-again-ignored'), false)
})

test('logDebug：按级别门控，并带 [连接调试] 标签', () => {
  setDebugLevel(1)
  logDebug(2, 'lvl2-ignored')
  logDebug(1, 'lvl1-shown')
  const t1 = read()
  assert.equal(t1.includes('lvl2-ignored'), false)
  assert.ok(t1.includes('[连接调试] lvl1-shown'), t1)

  setDebugLevel(3)
  logDebug(3, 'lvl3-shown')
  assert.ok(read().includes('[连接调试] lvl3-shown'))
})

test('关掉后不再往文件里写（输出通道仍照常有日志）', () => {
  setDebugLevel(2)
  log('before-off-line')
  assert.ok(read().includes('before-off-line'))
  setDebugLevel(0)
  log('after-off-line')
  assert.equal(read().includes('after-off-line'), false, 'off 之后不该再写文件')
})

test('debugLevelLabel：给命令/提示用的级别名', () => {
  assert.equal(debugLevelLabel(0), '关闭')
  assert.match(debugLevelLabel(1), /-v（阶段时间线）/)
  assert.match(debugLevelLabel(2), /-vv（\+ 细节）/)
  assert.match(debugLevelLabel(3), /-vvv（\+ ssh2 协议日志）/)
})
