// SSH config 导入的跳板依赖规划 / 写盘前安全网（纯函数）单测：
//   planJumpImport：自动连带加入同 config 的跳板候选、现有档案跳板不连带、连带跳板与现有同名时的跳过/覆盖、
//                   现有档案的 jump 链指向 config 候选时也连带、链环/断链/bastion 的防御；
//   validateImportedJumpChains：最终 profiles 里 jump 链必须都解析到 direct 档案，否则剔除并 warning。
import '../testkit/vscode-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planJumpImport, validateImportedJumpChains } from '../sshConfigImport'
import type { ConnectionProfile } from '../profiles'
import type { SshConfigImportHost } from '../core/sshConfig'

function host(
  name: string,
  opts: { jump?: string; aliases?: string[]; host?: string; username?: string; port?: number } = {}
): SshConfigImportHost {
  return {
    profile: {
      name,
      host: opts.host ?? `10.0.0.${name.length}`,
      port: opts.port ?? 22,
      username: opts.username ?? 'u',
      authMethod: 'key',
      mode: 'direct',
      ...(opts.jump ? { jump: opts.jump } : {}),
      ...(opts.aliases ? { aliases: opts.aliases } : {})
    },
    notes: []
  }
}

function profile(
  name: string,
  opts: {
    jump?: string
    aliases?: string[]
    host?: string
    username?: string
    port?: number
    mode?: 'direct' | 'bastion'
  } = {}
): ConnectionProfile {
  return {
    name,
    host: opts.host ?? '10.9.9.9',
    port: opts.port ?? 22,
    username: opts.username ?? 'u',
    authMethod: 'key',
    mode: opts.mode ?? 'direct',
    ...(opts.jump ? { jump: opts.jump } : {}),
    ...(opts.aliases ? { aliases: opts.aliases } : {})
  }
}

test('planJumpImport：勾选带 jump 的目标 → 同 config 的跳板候选自动连带加入（递归 A → B → H）', () => {
  const importable = [host('A'), host('B', { jump: 'A' }), host('H', { jump: 'B' })]
  const plan = planJumpImport({ importable, existing: [], pickedNames: ['H'], overwrite: false })
  assert.deepEqual(plan.draftNames, ['H', 'B', 'A'], '目标 + 连带跳板（按链的紧邻顺序）')
  assert.deepEqual(plan.autoIncluded, ['B', 'A'])
  assert.deepEqual(plan.involvedNames, ['H', 'B', 'A'])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.skipped, [])
  assert.deepEqual(plan.warnings, [])
  assert.deepEqual(
    plan.jumps.map((j) => [j.name, j.jump, j.chain]),
    [
      ['H', 'B', ['A', 'B']],
      ['B', 'A', ['A']]
    ]
  )
})

test('planJumpImport：全部勾选 → 不重复连带；autoIncluded 为空；现有档案跳板不连带', () => {
  const all = planJumpImport({
    importable: [host('A'), host('B', { jump: 'A' }), host('H', { jump: 'B' })],
    existing: [],
    pickedNames: ['A', 'B', 'H'],
    overwrite: false
  })
  assert.deepEqual(all.draftNames, ['A', 'B', 'H'])
  assert.deepEqual(all.autoIncluded, [])
  assert.equal(all.skipped.length, 0)

  const viaExisting = planJumpImport({
    importable: [host('H', { jump: 'jump-existing' }), host('other')],
    existing: [profile('jump-existing', { host: '127.0.0.1', port: 2222 })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(viaExisting.draftNames, ['H'], '现有档案当跳板：无依赖问题，不连带')
  assert.deepEqual(viaExisting.autoIncluded, [])
  assert.deepEqual(viaExisting.conflicts, [])
  assert.deepEqual(viaExisting.skipped, [])
  assert.deepEqual(viaExisting.jumps, [{ name: 'H', jump: 'jump-existing', chain: ['jump-existing'] }])
})

test('planJumpImport：连带跳板候选与现有档案同名 → overwrite=false 目标跳过；overwrite=true 连带并覆盖（给 warning）', () => {
  const importable = [host('A'), host('B', { jump: 'A' }), host('H', { jump: 'B' })]
  const existing = [profile('B', { host: '10.9.9.9', jump: 'old-jump' })]

  const skip = planJumpImport({ importable, existing, pickedNames: ['H'], overwrite: false })
  assert.deepEqual(skip.draftNames, [], '目标不能导入；跳板 B 也不该被连带导入')
  assert.deepEqual(skip.autoIncluded, [])
  assert.deepEqual(skip.involvedNames, ['H', 'B', 'A'])
  assert.deepEqual(skip.conflicts, ['B'], '给覆盖/跳过弹窗列出的同名候选（含连带跳板）')
  assert.deepEqual(skip.skipped.map((s) => s.name), ['H'])
  assert.match(skip.skipped[0].reason, /跳板机候选「B」与现有档案同名，未覆盖，无法连带导入/)
  assert.deepEqual(skip.jumps, [])

  const over = planJumpImport({ importable, existing, pickedNames: ['H'], overwrite: true })
  assert.deepEqual(over.draftNames, ['H', 'B', 'A'])
  assert.deepEqual(over.autoIncluded, ['B', 'A'])
  assert.deepEqual(over.skipped, [])
  assert.deepEqual(over.conflicts, ['B'])
  assert.ok(
    over.warnings.some((w) => w.includes('跳板候选「B」与现有档案同名，已按「覆盖同名」一并覆盖')),
    '连带覆盖要 warning 说明'
  )
  assert.deepEqual(
    over.jumps.map((j) => [j.name, j.jump, j.chain]),
    [
      ['H', 'B', ['A', 'B']],
      ['B', 'A', ['A']]
    ]
  )
})

test('planJumpImport：勾选的同名目标 + 跳过同名 → 交给 merge 按同名跳过；不拉跳板；不列入 jumps', () => {
  const importable = [host('A'), host('H', { jump: 'A' })]
  const existing = [profile('H', { host: '10.9.9.9' })]
  const plan = planJumpImport({ importable, existing, pickedNames: ['H'], overwrite: false })
  assert.deepEqual(plan.draftNames, ['H'], '仍作为普通草稿交给 merge（merge 会记 skipped：同名档案已存在）')
  assert.deepEqual(plan.autoIncluded, [])
  assert.deepEqual(plan.skipped, [], '不是依赖问题导致的跳过')
  assert.deepEqual(plan.conflicts, ['H'])
  assert.deepEqual(plan.jumps, [], '会被同名跳过的目标不列入「经跳板机」明细')
  assert.deepEqual(plan.involvedNames, ['H', 'A'])
})

test('planJumpImport：现有档案的 jump 链指向同 config 候选 → 同样自动连带；config 候选与现有同名时按规则需要覆盖', () => {
  // 现有 B 的 jump 指向 config 候选 A（A 还没导入）
  const base = planJumpImport({
    importable: [host('A'), host('H', { jump: 'B' })],
    existing: [profile('B', { jump: 'A' })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(base.draftNames, ['H', 'A'])
  assert.deepEqual(base.autoIncluded, ['A'], '现有档案的 jump 链经过的 config 候选也要连带导入')
  assert.deepEqual(base.jumps, [{ name: 'H', jump: 'B', chain: ['A', 'B'] }])

  // 现有 A 也在（且与 config 候选 A 同名）→ overwrite=false 时 A 不能连带导入 → H 跳过
  const blocked = planJumpImport({
    importable: [host('A'), host('H', { jump: 'B' })],
    existing: [profile('A'), profile('B', { jump: 'A' })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(blocked.draftNames, [])
  assert.deepEqual(blocked.skipped.map((s) => s.name), ['H'])
  assert.match(blocked.skipped[0].reason, /跳板机候选「A」与现有档案同名/)
  assert.ok(blocked.conflicts.includes('A'))

  const over = planJumpImport({
    importable: [host('A'), host('H', { jump: 'B' })],
    existing: [profile('A'), profile('B', { jump: 'A' })],
    pickedNames: ['H'],
    overwrite: true
  })
  assert.deepEqual(over.draftNames, ['H', 'A'])
  assert.ok(over.warnings.some((w) => w.includes('跳板候选「A」与现有档案同名')))
})

test('planJumpImport：链断 / 成环 / 现有跳板是 bastion → 目标跳过并说明（防御；正常 parse 已先拦住）', () => {
  // 现有 B 的 jump 指向不存在的档案
  const broken = planJumpImport({
    importable: [host('H', { jump: 'B' })],
    existing: [profile('B', { jump: 'ghost' })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(broken.draftNames, [])
  assert.deepEqual(broken.skipped.map((s) => s.name), ['H'])
  assert.match(broken.skipped[0].reason, /跳板机档案「ghost」不存在/)

  // 现有 B 的 jump 指向 H 自己 → 环
  const cyc = planJumpImport({
    importable: [host('H', { jump: 'B' })],
    existing: [profile('B', { jump: 'H' })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(cyc.draftNames, [])
  assert.match(cyc.skipped[0].reason, /跳板链成环：H → B → H/)

  // 现有跳板是 bastion
  const bast = planJumpImport({
    importable: [host('H', { jump: 'bj' })],
    existing: [profile('bj', { mode: 'bastion' })],
    pickedNames: ['H'],
    overwrite: false
  })
  assert.deepEqual(bast.draftNames, [])
  assert.match(bast.skipped[0].reason, /堡垒机档案/)
})

test('validateImportedJumpChains：合法链（name / alias 忽略大小写）原样保留', () => {
  const profiles: ConnectionProfile[] = [
    profile('A', { host: '10.0.0.1' }),
    profile('B', { host: '10.0.0.2', jump: 'A' }),
    profile('H', { host: '10.0.0.3', jump: 'B' })
  ]
  const r = validateImportedJumpChains(profiles, ['H', 'B'], [])
  assert.deepEqual(r.removed, [])
  assert.deepEqual(r.warnings, [])
  assert.deepEqual(r.profiles.map((p) => p.name), ['A', 'B', 'H'])
  assert.equal(r.profiles[2].jump, 'B')

  // 用别名（大小写不同）也能解析
  const aliasProfiles: ConnectionProfile[] = [
    profile('b-jump', { aliases: ['bee'], host: '10.0.0.2' }),
    profile('H', { host: '10.0.0.3', jump: 'BEE' })
  ]
  const ar = validateImportedJumpChains(aliasProfiles, ['H'], [])
  assert.deepEqual(ar.removed, [])
})

test('validateImportedJumpChains：jump 指向不存在的档案 / bastion / 现有链断裂 → 从本次导入剔除并 warning', () => {
  // 指向不存在的档案
  const missing = validateImportedJumpChains(
    [profile('H', { jump: 'ghost' }), profile('keep')],
    ['H', 'keep'],
    []
  )
  assert.deepEqual(missing.removed.map((x) => x.name), ['H'])
  assert.match(missing.removed[0].reason, /跳板机档案「ghost」不存在/)
  assert.deepEqual(missing.profiles.map((p) => p.name), ['keep'], '只剔除有问题的目标，其它导入保留')
  assert.ok(missing.warnings.some((w) => w.includes('未导入「H」') && w.includes('不存在')))

  // 跳板是 bastion 档案
  const bast = validateImportedJumpChains([profile('bj', { mode: 'bastion' }), profile('H', { jump: 'bj' })], ['H'], [])
  assert.deepEqual(bast.removed.map((x) => x.name), ['H'])
  assert.match(bast.removed[0].reason, /不是直连档案/)
  assert.match(bast.removed[0].reason, /mode=bastion/)
  assert.deepEqual(bast.profiles.map((p) => p.name), ['bj'], '现有 bastion 档案不动')

  // H → 现有 B（direct）→ B.jump 指向不存在的 X：H 的链也断了 → 剔除 H，现有 B 保留
  const existing = [profile('B', { jump: 'X' })]
  const brokenChain = validateImportedJumpChains(
    [profile('B', { jump: 'X' }), profile('H', { jump: 'B' })],
    ['H'],
    existing
  )
  assert.deepEqual(brokenChain.removed.map((x) => x.name), ['H'])
  assert.match(brokenChain.removed[0].reason, /跳板机档案「X」不存在/)
  assert.deepEqual(brokenChain.profiles.map((p) => p.name), ['B'])

  // 现有档案没有 mode=direct（归一化后是 bastion）→ 不能当跳板
  const noMode = validateImportedJumpChains(
    [{ name: 'old', host: '1.1.1.1', port: 22, username: 'u', authMethod: 'key' } as ConnectionProfile, profile('H', { jump: 'old' })],
    ['H'],
    []
  )
  assert.deepEqual(noMode.removed.map((x) => x.name), ['H'])
  assert.match(noMode.removed[0].reason, /不是直连档案/)
})

test('validateImportedJumpChains：覆盖现有同名档案但新 jump 链无效 → 剔除新导入并恢复原档案', () => {
  const oldApp = profile('app', { host: '10.9.9.9', jump: 'old-jump' })
  const oldJump = profile('old-jump', { host: '10.9.9.8' })
  const existing = [oldApp, oldJump]
  // 模拟 mergeImportedProfiles 覆盖后的结果：新 app jump 指向不存在的 ghost
  const mergedProfiles = [profile('app', { host: '10.0.0.4', jump: 'ghost' }), oldJump]
  const r = validateImportedJumpChains(mergedProfiles, ['app'], existing)
  assert.deepEqual(r.removed.map((x) => x.name), ['app'])
  assert.equal(r.profiles.length, 2)
  assert.deepEqual(r.profiles[0], oldApp, '覆盖失败要恢复原同名档案，不能把旧档案弄丢')
  assert.deepEqual(r.profiles[1], oldJump)
  assert.ok(r.warnings.some((w) => w.includes('已保留原同名档案')))
})

test('validateImportedJumpChains：成环 / 超深 → 剔除；相互依赖的导入会一起被剔除', () => {
  const cyc = validateImportedJumpChains(
    [profile('H', { jump: 'B' }), profile('B', { jump: 'H' })],
    ['H', 'B'],
    []
  )
  assert.deepEqual(cyc.removed.map((x) => x.name).sort(), ['B', 'H'])
  assert.equal(cyc.profiles.length, 0)
  assert.ok(cyc.removed.some((x) => /成环/.test(x.reason)))

  const self = validateImportedJumpChains([profile('S', { jump: 'S' })], ['S'], [])
  assert.deepEqual(self.removed.map((x) => x.name), ['S'])
  assert.match(self.removed[0].reason, /成环：S → S/)

  // 超过 maxHops（用 maxHops=1 方便构造：a → b → c 两跳）
  const deep = validateImportedJumpChains(
    [profile('c'), profile('b', { jump: 'c' }), profile('a', { jump: 'b' })],
    ['a'],
    [],
    1
  )
  assert.deepEqual(deep.removed.map((x) => x.name), ['a'])
  assert.match(deep.removed[0].reason, /超过 1 跳/)
  assert.deepEqual(deep.profiles.map((p) => p.name), ['c', 'b'])

  // 别名歧义：两个档案都声明同一别名 → 不能确定跳板
  const amb = validateImportedJumpChains(
    [profile('x1', { aliases: ['shared'] }), profile('x2', { aliases: ['shared'] }), profile('H', { jump: 'shared' })],
    ['H'],
    []
  )
  assert.deepEqual(amb.removed.map((x) => x.name), ['H'])
  assert.match(amb.removed[0].reason, /有歧义/)
})
