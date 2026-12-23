// 命令「BastionShell: 连接调试日志（-v / -vv / -vvv）…」：
// QuickPick 选项 → 写 bastion.debugLevel；关闭时兼容旧 verboseLog；打开面板/日志文件不改级别
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { configValues, infoMessages, quickPickCalls, queueQuickPickResponse } from '../testkit/vscode-stub'
import { pickConnectionDebug } from '../configCmd'
import { debugLogFile } from '../log'

const realShared = process.env.BASTIONSHELL_SHARED_DIR
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-debugcmd-'))
process.env.BASTIONSHELL_SHARED_DIR = dir

after(() => {
  if (realShared === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
  else process.env.BASTIONSHELL_SHARED_DIR = realShared
  configValues.delete('bastion.debugLevel')
  configValues.delete('bastion.verboseLog')
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

interface PickCall {
  items: Array<{ label: string; value: string }>
  options: { placeHolder?: string }
}

test('选 -vvv：写 bastion.debugLevel=vvv；6 个选项（4 级别 + 打开面板 + 打开文件）；提示文件位置', async () => {
  configValues.set('bastion.debugLevel', 'off')
  configValues.set('bastion.verboseLog', false)
  infoMessages.length = 0
  quickPickCalls.length = 0
  queueQuickPickResponse({ value: 'vvv' })
  await pickConnectionDebug()
  assert.equal(configValues.get('bastion.debugLevel'), 'vvv')
  assert.equal(quickPickCalls.length, 1)
  const q = quickPickCalls[0] as unknown as PickCall
  assert.equal(q.items.length, 6)
  assert.deepEqual(
    q.items.slice(0, 4).map((i) => i.value),
    ['off', 'v', 'vv', 'vvv']
  )
  assert.match(String(q.options.placeHolder), /当前：关闭/)
  assert.ok(
    infoMessages.some((m) => m.includes('已开启：-vvv') && m.includes(debugLogFile())),
    infoMessages.join('\n')
  )
})

test('旧 verboseLog=true 时选「关闭」：debugLevel=off 且 verboseLog 一并关掉（否则「关闭」名不副实）', async () => {
  configValues.set('bastion.debugLevel', 'off')
  configValues.set('bastion.verboseLog', true)
  infoMessages.length = 0
  queueQuickPickResponse({ value: 'off' })
  await pickConnectionDebug()
  assert.equal(configValues.get('bastion.debugLevel'), 'off')
  assert.equal(configValues.get('bastion.verboseLog'), false)
  assert.ok(infoMessages.some((m) => m.includes('已关闭')), infoMessages.join('\n'))
})

test('placeHolder 标当前级别 = debugLevel 与 verboseLog 取较大（verboseLog=true 时显示 -vv）', async () => {
  configValues.set('bastion.debugLevel', 'v')
  configValues.set('bastion.verboseLog', true)
  quickPickCalls.length = 0
  queueQuickPickResponse(undefined) // 用户按 Esc
  await pickConnectionDebug()
  const q = quickPickCalls[0] as unknown as PickCall
  assert.match(String(q.options.placeHolder), /当前：-vv（\+ 细节）/)
  assert.equal(configValues.get('bastion.debugLevel'), 'v', 'Esc 不该改设置')
  assert.equal(configValues.get('bastion.verboseLog'), true)
})

test('「打开输出面板」不改级别；选「打开调试日志文件」但没有文件时给提示', async () => {
  configValues.set('bastion.debugLevel', 'v')
  configValues.set('bastion.verboseLog', false)
  queueQuickPickResponse({ value: 'open-panel' })
  await pickConnectionDebug()
  assert.equal(configValues.get('bastion.debugLevel'), 'v')

  infoMessages.length = 0
  queueQuickPickResponse({ value: 'open-file' })
  await pickConnectionDebug()
  assert.ok(
    infoMessages.some((m) => m.includes('还没有调试日志文件')),
    infoMessages.join('\n')
  )
})
