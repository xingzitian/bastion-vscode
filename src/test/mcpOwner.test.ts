// MCP 端点主导权（多窗口）纯逻辑：claim 新鲜度 + watchdog 决策
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLAIM_TTL_MS, claimIsFresh, decideOwnerTick } from '../core/mcpOwner'

const ME = 1000
const OTHER = 2000
const now = Date.parse('2026-12-18T10:00:00.000Z')
const freshAt = (pid: number): { pid: number; at: string } => ({ pid, at: new Date(now - 1000).toISOString() })

test('claimIsFresh：刚写的新鲜；过期的、坏的、缺 pid 的都不算', () => {
  assert.equal(claimIsFresh(freshAt(OTHER), now), true)
  assert.equal(claimIsFresh({ pid: OTHER, at: new Date(now - CLAIM_TTL_MS - 1).toISOString() }, now), false, '超过 TTL')
  assert.equal(claimIsFresh({ pid: OTHER, at: new Date(now + 5000).toISOString() }, now), false, '未来时间不算')
  assert.equal(claimIsFresh({ pid: OTHER }, now), false, '没有 at 不算')
  assert.equal(claimIsFresh(undefined, now), false)
  assert.equal(claimIsFresh({ pid: NaN, at: new Date(now).toISOString() }, now), false)
})

test('主导窗口：没有 claim 就保持；有别人新鲜的 claim 就让出', () => {
  assert.equal(decideOwnerTick({ selfPid: ME, isPrimary: true, fixedPortFree: false, state: {}, now }), 'idle')
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: true, fixedPortFree: false, state: { claim: freshAt(OTHER) }, now }),
    'yield',
    '别的窗口请求交接 → 让出固定端口'
  )
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: true, fixedPortFree: false, state: { claim: freshAt(ME) }, now }),
    'idle',
    '自己发的 claim 不该让自己让出'
  )
  assert.equal(
    decideOwnerTick({
      selfPid: ME,
      isPrimary: true,
      fixedPortFree: false,
      state: { claim: { pid: OTHER, at: new Date(now - CLAIM_TTL_MS - 1).toISOString() } },
      now
    }),
    'idle',
    '过期的 claim 不算数（防脏 claim）'
  )
})

test('副窗口：端口空着且没人交接 → 自动接管；别人正在交接 → 等着；端口有人 → 不动', () => {
  assert.equal(decideOwnerTick({ selfPid: ME, isPrimary: false, fixedPortFree: true, state: {}, now }), 'takeover')
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: false, fixedPortFree: true, state: { ownerPid: OTHER }, now }),
    'takeover',
    '旧主导窗口没了、端口空着 → 接管'
  )
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: false, fixedPortFree: false, state: { ownerPid: OTHER }, now }),
    'idle',
    '端口还被占着（另一个窗口在听）→ 不动'
  )
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: false, fixedPortFree: true, state: { claim: freshAt(OTHER) }, now }),
    'idle',
    '别的窗口正在交接 → 不抢'
  )
  assert.equal(
    decideOwnerTick({ selfPid: ME, isPrimary: false, fixedPortFree: true, state: { claim: freshAt(ME) }, now }),
    'idle',
    '自己发起的交接由命令流程处理，watchdog 不插手'
  )
})
