// per-profile 代理语义：优先级 + direct 哨兵
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDirectProxy, resolveEffectiveProxy } from '../core/proxyTunnel'

test('isDirectProxy：direct / none / off / 直连 都算"强制直连"', () => {
  assert.equal(isDirectProxy('direct'), true)
  assert.equal(isDirectProxy('DIRECT'), true)
  assert.equal(isDirectProxy(' none '), true)
  assert.equal(isDirectProxy('off'), true)
  assert.equal(isDirectProxy('直连'), true)
  assert.equal(isDirectProxy(''), false)
  assert.equal(isDirectProxy('socks5://127.0.0.1:7890'), false)
})

test('resolveEffectiveProxy：都没配 → 直连', () => {
  assert.deepEqual(resolveEffectiveProxy({}), { mode: 'direct', reason: 'none' })
  assert.deepEqual(resolveEffectiveProxy({ profileProxy: '', globalProxy: '  ' }), { mode: 'direct', reason: 'none' })
})

test('resolveEffectiveProxy：全局给默认；档案给了就盖过全局；CLI 最高', () => {
  const g = resolveEffectiveProxy({ globalProxy: 'socks5://127.0.0.1:7890' })
  assert.equal(g.mode, 'proxy')
  assert.equal(g.mode === 'proxy' && g.source, 'global')

  const p = resolveEffectiveProxy({ profileProxy: 'http://127.0.0.1:7891', globalProxy: 'socks5://127.0.0.1:7890' })
  assert.equal(p.mode, 'proxy')
  assert.equal(p.mode === 'proxy' && p.source, 'profile')
  assert.equal(p.mode === 'proxy' && p.config.type, 'http')

  const c = resolveEffectiveProxy({ cliProxy: 'socks5://127.0.0.1:1080', profileProxy: 'direct', globalProxy: 'socks5://127.0.0.1:7890' })
  assert.equal(c.mode, 'proxy')
  assert.equal(c.mode === 'proxy' && c.source, 'cli')
})

test('resolveEffectiveProxy：档案写 direct → 无视全局（"没需要的就不用"）', () => {
  const r = resolveEffectiveProxy({ profileProxy: 'direct', globalProxy: 'socks5://127.0.0.1:7890' })
  assert.deepEqual(r, { mode: 'direct', reason: 'direct' })
})

test('resolveEffectiveProxy：垃圾值给 invalid（带来源），不会静默直连', () => {
  const bad = resolveEffectiveProxy({ profileProxy: 'socks4://1.2.3.4:1080' })
  assert.equal(bad.mode, 'invalid')
  assert.equal(bad.mode === 'invalid' && bad.source, 'profile')
  const badCli = resolveEffectiveProxy({ cliProxy: '不是 URL', profileProxy: 'socks5://127.0.0.1:7890' })
  assert.equal(badCli.mode, 'invalid')
  assert.equal(badCli.mode === 'invalid' && badCli.source, 'cli')
})
