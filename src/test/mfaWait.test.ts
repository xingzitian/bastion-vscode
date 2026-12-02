// 「MFA 倒计时该不该停」的计数逻辑。
//
// 2026-12-02 真机 bug：开一个要 MFA 的档案、不输动态码就把终端关了 → 状态栏「MFA 剩余 18s」
// 一直转、再也不消。根因有两层：
//   ① 关闭终端时没人 stop（重试循环在终端已关闭后又发起一次认证，promptMfaInTerminal
//      返回一个永远不会 settle 的 Promise，于是倒计时被重新拉起、再没人停）；
//   ② 倒计时是全局一个槽位，多个连接同时等动态码时，"谁先结束"不该把别人的倒计时关掉。
// 这个计数器负责 ②：最后一个等待结束才停；关终端则强制清零。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MfaWaitCounter } from '../core/mfaWait'

test('一个等待：结束后归零', () => {
  const c = new MfaWaitCounter()
  c.begin()
  assert.equal(c.active, 1)
  c.end()
  assert.equal(c.active, 0)
})

test('两个连接同时等动态码：一个结束不能把另一个的倒计时关掉', () => {
  const c = new MfaWaitCounter()
  c.begin()
  c.begin()
  assert.equal(c.active, 2)
  c.end()
  assert.equal(c.active, 1, '还有人在等 → 倒计时必须继续')
  c.end()
  assert.equal(c.active, 0)
})

test('关终端强制清零后，迟到的 end() 不会把计数减成负数', () => {
  const c = new MfaWaitCounter()
  c.begin()
  c.forceStop()
  assert.equal(c.active, 0)
  c.end()
  assert.equal(c.active, 0, '不能变负（否则下次 begin 的计数会错）')
})

test('重复 end 是安全的（幂等）', () => {
  const c = new MfaWaitCounter()
  c.end()
  c.end()
  assert.equal(c.active, 0)
})

test('强制清零之后还能重新开始（关掉一个终端不影响新开的那个）', () => {
  const c = new MfaWaitCounter()
  c.begin()
  c.forceStop()
  c.begin()
  assert.equal(c.active, 1)
  c.end()
  assert.equal(c.active, 0)
})
