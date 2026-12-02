// MFA 倒计时格数（状态栏动画）。
//
// 2026-12-02 维护者报：「剩余时间在减少，但整个条在变长，钥匙在往左慢慢移动」。
// 根因：原来用 █（全块）和 ░（浅阴影）拼进度条 —— 在**比例字体**里这两个字符宽度不同，
// 而状态栏是右对齐的：剩余越少、░ 越多 → 整条越宽 → 左边缘（钥匙）往左飘。
// 现在状态栏用 codicon（宽度固定），这里只算"亮几格"：剩余越少，亮格越少（条在缩短）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mfaCellsFull, pad2 } from '../core/format'

test('30 秒满格，0 秒空', () => {
  assert.equal(mfaCellsFull(30, 30, 8), 8)
  assert.equal(mfaCellsFull(0, 30, 8), 0)
})

test('随着剩余变少，亮格**单调不增**（条只会缩短，不会变长）', () => {
  let prev = Infinity
  for (let s = 30; s >= 0; s--) {
    const n = mfaCellsFull(s, 30, 8)
    assert.ok(n <= prev, `剩余 ${s}s 时亮格 ${n} 反而比上一秒 ${prev} 多`)
    prev = n
  }
})

test('还有 1 秒时至少留一格（别提前显示成"没时间了"）', () => {
  assert.equal(mfaCellsFull(1, 30, 8), 1)
})

test('超出范围钳住：>30 秒不会多出格子，负数按 0', () => {
  assert.equal(mfaCellsFull(60, 30, 8), 8)
  assert.equal(mfaCellsFull(-5, 30, 8), 0)
  assert.equal(mfaCellsFull(Number.NaN, 30, 8), 0)
})

test('格数参数生效（换个宽度也不会越界）', () => {
  assert.equal(mfaCellsFull(15, 30, 10), 5)
  assert.ok(mfaCellsFull(29, 30, 3) <= 3)
})

test('秒数补两位：18→18、9→09（文字宽度不随数字变少而变窄）', () => {
  assert.equal(pad2(18), '18')
  assert.equal(pad2(9), '09')
  assert.equal(pad2(0), '00')
  assert.equal(pad2(-3), '00')
})
