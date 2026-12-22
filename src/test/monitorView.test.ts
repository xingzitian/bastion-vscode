// 性能监控：底栏只在"正看着这个会话终端"时显示（2026-12-22 反馈：看文件时还显示最后一个会话的资源，不合适）
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import type * as vscode from 'vscode'
import { configValues } from '../testkit/vscode-stub'
import { isUserViewingSession } from '../monitor'
import { disposeSlots } from '../status'

const vscodeMod = require('vscode') as Record<string, unknown>
const win = vscodeMod.window as Record<string, unknown>
const orig = { activeTerminal: win.activeTerminal, tabGroups: win.tabGroups }
const TabCtor = vscodeMod.TabInputTerminal as new () => object

const vt = { name: '#1 root@h' } as unknown as vscode.Terminal
const otherVt = { name: '#2 x@y' } as unknown as vscode.Terminal

function setTab(input: unknown): void {
  win.tabGroups = {
    activeTabGroup: { activeTab: input === undefined ? undefined : { input } },
    onDidChangeTabs: () => ({ dispose(): void {} }),
    onDidChangeTabGroups: () => ({ dispose(): void {} })
  }
}

after(() => {
  win.activeTerminal = orig.activeTerminal
  win.tabGroups = orig.tabGroups
  configValues.delete('bastion.terminalLocation')
  disposeSlots()
})

test('活动终端不是这个会话 → 不显示（切到普通 shell 标签页 / 别的终端时隐藏）', () => {
  win.activeTerminal = otherVt
  win.tabGroups = undefined
  assert.equal(isUserViewingSession(vt), false)
  win.activeTerminal = undefined
  assert.equal(isUserViewingSession(vt), false)
})

test('编辑器区模式（默认）：当前标签页是终端标签 → 显示；看文件/别的编辑器 → 隐藏', () => {
  configValues.set('bastion.terminalLocation', 'editor')
  win.activeTerminal = vt

  setTab(new TabCtor())
  assert.equal(isUserViewingSession(vt), true, '当前是会话终端标签页 → 显示')

  setTab({ resource: 'file:///a.ts' }) // 普通文件编辑器标签（TabInputText 等）
  assert.equal(isUserViewingSession(vt), false, '在看文件 → 底栏应隐藏')

  setTab(undefined) // 没有活动标签页（编辑器区模式下一会话标签页至少有一个，走到这里说明不在终端）
  assert.equal(isUserViewingSession(vt), false)
})

test('底部面板模式（terminalLocation=panel）：面板不是编辑器标签页，按"活动终端是它"显示（best effort）', () => {
  configValues.set('bastion.terminalLocation', 'panel')
  win.activeTerminal = vt
  setTab({ resource: 'file:///a.ts' }) // 编辑器里开着文件
  assert.equal(isUserViewingSession(vt), true, '面板模式判断不了焦点 → 保持活动终端即显示')

  win.activeTerminal = otherVt
  assert.equal(isUserViewingSession(vt), false, '活动终端不是它 → 仍隐藏')
})

test('没有 Tab API（老版本 VS Code）：退回旧行为（活动终端是它就显示）', () => {
  configValues.set('bastion.terminalLocation', 'editor')
  win.activeTerminal = vt
  win.tabGroups = undefined
  assert.equal(isUserViewingSession(vt), true)
})
