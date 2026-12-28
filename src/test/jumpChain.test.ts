// 跳板机链解析（0.4.25）：纯逻辑单测 —— 正常/多跳/alias/歧义/缺失/自引用/环/超深/bastion 跳板/目标 bastion/空串/改名对账。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_JUMP_HOPS,
  findJumpProfile,
  remapJumpAfterRename,
  resolveJumpChain,
  type JumpProfileLike
} from '../core/jumpChain'

function P(name: string, extra: Partial<JumpProfileLike> = {}): JumpProfileLike {
  return { name, host: `${name}.lan`, port: 22, username: 'u', mode: 'direct', ...extra }
}

const names = (r: { hops: JumpProfileLike[] }): string[] => r.hops.map((h) => h.name)

test('没有 jump / jump 为空串或空白 → 无跳板，hops=[]、无 error', () => {
  const t = P('target')
  assert.deepEqual(resolveJumpChain(t, [t]), { hops: [] })
  assert.deepEqual(resolveJumpChain({ ...t, jump: '' }, [t]), { hops: [] })
  assert.deepEqual(resolveJumpChain({ ...t, jump: '   ' }, [t]), { hops: [] })
})

test('单跳：target.jump 指向 direct 档案 → hops=[跳板]（不含目标）', () => {
  const jump = P('gateway')
  const target = P('target', { jump: 'gateway' })
  const r = resolveJumpChain(target, [jump, target])
  assert.equal(r.error, undefined)
  assert.deepEqual(names(r), ['gateway'])
  assert.equal(r.hops[0], jump, '返回的就是 profiles 里那个对象（不复制、不改写）')
})

test('多跳：A.jump=B、B.jump=C → 根跳板在前（C → B，不含目标 A）', () => {
  const a = P('app', { jump: 'bastion-hop' })
  const b = P('bastion-hop', { jump: 'gateway' })
  const c = P('gateway')
  // 故意乱序传入，验证解析只看 jump 字段而不是数组顺序
  const r = resolveJumpChain(a, [a, b, c])
  assert.equal(r.error, undefined)
  assert.deepEqual(names(r), ['gateway', 'bastion-hop'])
})

test('目标可以是堡垒机档案（mode=bastion），只要跳板都是 direct', () => {
  const jump = P('gateway')
  const target = P('prod-bastion', { mode: 'bastion', jump: 'gateway' })
  const r = resolveJumpChain(target, [jump, target])
  assert.equal(r.error, undefined)
  assert.deepEqual(names(r), ['gateway'])
})

test('跳板是堡垒机档案（mode=bastion，或缺省 mode）→ 可读错误点名跳板', () => {
  const bastion = P('corp-bastion', { mode: 'bastion' })
  const target = P('target', { jump: 'corp-bastion' })
  const r = resolveJumpChain(target, [bastion, target])
  assert.deepEqual(r.hops, [])
  assert.ok(r.error, '应该报错')
  assert.match(r.error!, /跳板机「corp-bastion」是堡垒机档案（mode=bastion）/)
  assert.match(r.error!, /只支持直连档案当跳板/)

  // 缺省 mode（手写档案没写 mode）按 normalizeProfile 的语义 = bastion
  const noMode: JumpProfileLike = { name: 'legacy', host: '1.2.3.4' }
  const r2 = resolveJumpChain(P('target', { jump: 'legacy' }), [noMode])
  assert.ok(r2.error)
  assert.match(r2.error!, /跳板机「legacy」是堡垒机档案（mode=bastion）/)
})

test('找不到跳板档案 → 错误含引用方与链文本', () => {
  const target = P('target', { jump: 'ghost' })
  const r = resolveJumpChain(target, [target])
  assert.deepEqual(r.hops, [])
  assert.ok(r.error)
  assert.match(r.error!, /找不到跳板机档案「ghost」（档案 target 的 jump 指向它）/)
  assert.match(r.error!, /target → ghost/)
})

test('深链中间某一跳缺失 → 报错指向真正缺失的那一跳（带链文本）', () => {
  const a = P('a', { jump: 'b' })
  const b = P('b', { jump: 'missing' })
  const r = resolveJumpChain(a, [a, b])
  assert.ok(r.error)
  assert.match(r.error!, /找不到跳板机档案「missing」（档案 b 的 jump 指向它）/)
  assert.match(r.error!, /a → b → missing/)
})

test('自引用 → 成环错误 `A → A`', () => {
  const a = P('A', { jump: 'A' })
  const r = resolveJumpChain(a, [a])
  assert.ok(r.error)
  assert.match(r.error!, /跳板链成环：A → A/)
})

test('两跳成环 A → B → A → 带完整链', () => {
  const a = P('A', { jump: 'B' })
  const b = P('B', { jump: 'A' })
  const r = resolveJumpChain(a, [a, b])
  assert.ok(r.error)
  assert.match(r.error!, /跳板链成环：A → B → A/)
})

test('三跳成环 A → B → C → A', () => {
  const a = P('A', { jump: 'B' })
  const b = P('B', { jump: 'C' })
  const c = P('C', { jump: 'A' })
  const r = resolveJumpChain(a, [a, b, c])
  assert.ok(r.error)
  assert.match(r.error!, /跳板链成环：A → B → C → A/)
})

test('环经过目标的别名也会被抓到（visited 按解析后的档案名）', () => {
  const a = P('A', { jump: 'B' })
  const b = P('B', { jump: '别名A' })
  a.aliases = ['别名A']
  const r = resolveJumpChain(a, [a, b])
  assert.ok(r.error)
  assert.match(r.error!, /跳板链成环：A → B → A/)
})

test('超过 MAX_JUMP_HOPS → 报错；恰好 MAX_JUMP_HOPS 跳可以', () => {
  assert.equal(MAX_JUMP_HOPS, 8)
  // 构造 n 个跳板 + 目标：j1 是根；j2.jump=j1 … 目标.jump=j(n)
  const build = (hopCount: number): { target: JumpProfileLike; all: JumpProfileLike[] } => {
    const list: JumpProfileLike[] = []
    for (let i = 1; i <= hopCount; i++) {
      list.push(P(`j${i}`, i === 1 ? {} : { jump: `j${i - 1}` }))
    }
    const target = P('target', { jump: `j${hopCount}` })
    return { target, all: [...list, target] }
  }
  const ok = build(MAX_JUMP_HOPS)
  const okRes = resolveJumpChain(ok.target, ok.all)
  assert.equal(okRes.error, undefined, `恰好 ${MAX_JUMP_HOPS} 跳应该允许`)
  assert.equal(okRes.hops.length, MAX_JUMP_HOPS)
  assert.equal(okRes.hops[0].name, 'j1')
  assert.equal(okRes.hops[MAX_JUMP_HOPS - 1].name, `j${MAX_JUMP_HOPS}`)

  const tooDeep = build(MAX_JUMP_HOPS + 1)
  const badRes = resolveJumpChain(tooDeep.target, tooDeep.all)
  assert.ok(badRes.error)
  assert.match(badRes.error!, new RegExp(`超过最大深度 ${MAX_JUMP_HOPS} 跳`))
  assert.match(badRes.error!, /target → j9 → j8/)
})

test('alias：忽略大小写命中；alias 命中时返回 alias 所属档案', () => {
  const gateway = P('gateway', { aliases: ['gw', 'Gate-Alias'] })
  const target = P('target', { jump: 'gw' })
  assert.deepEqual(names(resolveJumpChain(target, [gateway, target])), ['gateway'])
  assert.deepEqual(names(resolveJumpChain(P('t', { jump: 'GATE-ALIAS' }), [gateway])), ['gateway'])
})

test('name 精确匹配优先于别家 alias（同名/别名冲突时走 name）', () => {
  const byName = P('gw')
  const other = P('other', { aliases: ['gw'] })
  const r = resolveJumpChain(P('target', { jump: 'gw' }), [other, byName])
  assert.equal(r.error, undefined)
  assert.deepEqual(names(r), ['gw'])
})

test('alias 命中多个档案 → 明确报歧义，不悄悄取第一个', () => {
  const a = P('a', { aliases: ['shared'] })
  const b = P('b', { aliases: ['SHARED'] })
  const target = P('target', { jump: 'shared' })
  const r = resolveJumpChain(target, [a, b, target])
  assert.deepEqual(r.hops, [])
  assert.ok(r.error)
  assert.match(r.error!, /别名「shared」有歧义/)
  assert.match(r.error!, /a、b/)
  assert.match(r.error!, /档案 target 的 jump 指向它/)
  assert.equal(findJumpProfile('shared', [a, b]).error !== undefined, true)
})

test('别名链也能多跳：每跳的 jump 可以是下一跳的别名', () => {
  const root = P('root-gw', { aliases: ['gw-root'] })
  const mid = P('mid', { aliases: ['mid-alias'], jump: 'GW-ROOT' })
  const target = P('target', { jump: 'mid-alias' })
  const r = resolveJumpChain(target, [target, mid, root])
  assert.equal(r.error, undefined)
  assert.deepEqual(names(r), ['root-gw', 'mid'])
})

test('不修改 profiles / target（纯函数）', () => {
  const a = P('a', { jump: 'b' })
  const b = P('b', { jump: 'c' })
  const c = P('c')
  const all = [a, b, c]
  const snapshot = JSON.stringify(all)
  resolveJumpChain(a, all)
  resolveJumpChain(P('x', { jump: 'nope' }), all)
  resolveJumpChain(P('y', { jump: 'y' }), all)
  assert.equal(JSON.stringify(all), snapshot)
})

test('改名对账：jump 写旧 name → 改成新 name；写旧 alias 且指向被改名档案 → 也改成新 name', () => {
  const gw = P('gw', { aliases: ['网关'] })
  const app = P('app', { jump: 'gw' })
  const appByAlias = P('app2', { jump: '网关' })
  const other = P('other', { jump: 'keep' })
  const keep = P('keep')
  const before = [gw, app, appByAlias, other, keep]
  const after = [
    { ...gw, name: 'gw-new' },
    { ...app, jump: 'gw' }, // 保存时还是旧写法
    { ...appByAlias, jump: '网关' },
    { ...other },
    { ...keep }
  ]
  const fixed = remapJumpAfterRename(before, after, [{ from: 'gw', to: 'gw-new' }])
  assert.equal(fixed[1].jump, 'gw-new', '旧 name → 新 name')
  assert.equal(fixed[2].jump, 'gw-new', '旧 alias（指向被改名档案）→ 新 name')
  assert.equal(fixed[3].jump, 'keep', '指向没改名档案的 jump 不动')
  // 入参不被修改
  assert.equal(after[1].jump, 'gw')
})

test('改名对账：多跳链里两跳同时改名 → 引用都跟到新名字', () => {
  const root = P('root', { aliases: ['R'] })
  const mid = P('mid', { jump: 'R' })
  const app = P('app', { jump: 'mid' })
  const before = [root, mid, app]
  const after = [
    { ...root, name: 'root2' },
    { ...mid, name: 'mid2' },
    { ...app, jump: 'mid' }
  ]
  const fixed = remapJumpAfterRename(before, after, [
    { from: 'root', to: 'root2' },
    { from: 'mid', to: 'mid2' }
  ])
  assert.equal(fixed[1].jump, 'root2')
  assert.equal(fixed[2].jump, 'mid2')
  // 用新列表再解析：整条链仍然通
  const res = resolveJumpChain(fixed[2], fixed)
  assert.equal(res.error, undefined)
  assert.deepEqual(names(res), ['root2', 'mid2'])
})

test('改名对账：没有改名 / 指向被删档案 → 原样不动（保留现场，连接时报错）', () => {
  const gw = P('gw')
  const app = P('app', { jump: 'gw' })
  assert.equal(remapJumpAfterRename([gw, app], [gw, app], [])[1].jump, 'gw')
  // 被删档案不在 renames 里（planSecretMigration 把它归到 removed）→ jump 原样保留
  const afterDelete = [{ ...app }]
  assert.equal(remapJumpAfterRename([gw, app], afterDelete, [])[0].jump, 'gw')
})
