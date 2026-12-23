// 部署计划（多阶段 / 跨档案 / 引用任务）：展开、继承、循环检测、失败判定、上传判定、重跑过滤
// 全是纯函数，不碰 vscode / 终端 —— 运行时执行器（deployRun）用的就是这里的判定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDeployPlan,
  filterPlanForHosts,
  judgeDeployFailure,
  judgeUploadFailure,
  shouldStopAfterStage,
  stageSucceeded,
  stageTargets,
  type PlanSourceTask,
  type RawDeployStage
} from '../core/deployPlan'
import type { StepResult } from '../core/deployReport'

function task(over: Partial<PlanSourceTask> = {}): PlanSourceTask {
  return {
    id: 't1',
    name: '任务A',
    profileId: '档案A',
    hosts: ['a1'],
    uploads: [],
    preCommand: [],
    script: [],
    userChoice: '1',
    ...over
  }
}

function stage(over: RawDeployStage = {}): RawDeployStage {
  return { ...over }
}

function step(over: Partial<StepResult> = {}): StepResult {
  return { label: '脚本', command: 'echo hi', output: '', captured: true, ms: 10, ...over }
}

// ── 旧单阶段任务：完全兼容 ────────────────────────────────────────────────

test('旧任务（没有 stages）：展开成 1 个隐式阶段，字段与旧行为一致', () => {
  const plan = buildDeployPlan(
    task({
      hosts: ['10.0.0.1', '10.0.0.2'],
      uploads: ['/tmp/a.txt'],
      preCommand: ['sudo -i'],
      script: ['systemctl restart app'],
      userChoice: '2',
      keepTerminal: true
    })
  )
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.staged, false)
  assert.equal(plan.stages.length, 1)
  const s = plan.stages[0]
  assert.equal(s.no, 1)
  assert.equal(s.name, '任务A')
  assert.equal(s.profileId, '档案A')
  assert.deepEqual(s.hosts, ['10.0.0.1', '10.0.0.2'])
  assert.deepEqual(s.uploads, ['/tmp/a.txt'])
  assert.deepEqual(s.preCommand, ['sudo -i'])
  assert.deepEqual(s.script, ['systemctl restart app'])
  assert.equal(s.userChoice, '2')
  assert.equal(s.keepTerminal, true)
  assert.equal(s.continueOnError, false)
  assert.equal(s.sourceTaskId, undefined)
  assert.deepEqual(plan.referenced, [])
})

test('旧任务缺 profile：报错（开跑前就能看到）', () => {
  const plan = buildDeployPlan(task({ profileId: '' }))
  assert.ok(plan.errors.some((e) => e.includes('没有指定 profile')), plan.errors.join('\n'))
})

// ── 多阶段 / 跨档案内联 ────────────────────────────────────────────────────

test('stages 内联：按顺序展开；不同阶段不同档案/主机/命令；顶层默认值可继承可覆盖', () => {
  const plan = buildDeployPlan(
    task({
      name: '换主库',
      profileId: '默认档案',
      hosts: ['默认机'],
      userChoice: '2',
      assetId: '5',
      keepTerminal: true,
      stages: [
        stage({ name: 'A 上准备', profile: 'A机', hosts: ['10.0.0.1', '10.0.0.2'], script: ['systemctl stop app'], continueOnError: true }),
        stage({ name: 'B 上切换', profile: 'B机', hosts: ['10.0.0.9'], preCommand: ['sudo -i', 'cd /etc'], uploads: ['/tmp/b.txt'], keepTerminal: false })
      ]
    })
  )
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.staged, true)
  assert.equal(plan.stages.length, 2)
  const [a, b] = plan.stages
  assert.equal(a.no, 1)
  assert.equal(a.name, 'A 上准备')
  assert.equal(a.profileId, 'A机')
  assert.deepEqual(a.hosts, ['10.0.0.1', '10.0.0.2'])
  assert.deepEqual(a.script, ['systemctl stop app'])
  assert.equal(a.userChoice, '2', '阶段没写 userChoice → 继承顶层')
  assert.equal(a.assetId, '5', '阶段没写 assetId → 继承顶层')
  assert.equal(a.keepTerminal, true)
  assert.equal(a.continueOnError, true)
  assert.equal(b.no, 2)
  assert.equal(b.name, 'B 上切换')
  assert.equal(b.profileId, 'B机')
  assert.deepEqual(b.hosts, ['10.0.0.9'])
  assert.deepEqual(b.preCommand, ['sudo -i', 'cd /etc'], '阶段里的命令原样带过来（字符串写法在解析阶段归一）')
  assert.deepEqual(b.uploads, ['/tmp/b.txt'])
  assert.equal(b.keepTerminal, false, '阶段覆盖顶层 keepTerminal')
  assert.equal(b.continueOnError, false, '默认失败拦后续')
})

test('阶段省略 profile/hosts：继承顶层默认值；阶段 hosts 覆盖顶层', () => {
  const plan = buildDeployPlan(
    task({
      profileId: '默认档案',
      hosts: ['默认机'],
      stages: [stage({ name: '阶段一', script: ['x'] }), stage({ name: '阶段二', hosts: ['另一台'], script: ['y'] })]
    })
  )
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.stages[0].profileId, '默认档案')
  assert.deepEqual(plan.stages[0].hosts, ['默认机'])
  assert.equal(plan.stages[1].profileId, '默认档案')
  assert.deepEqual(plan.stages[1].hosts, ['另一台'])
})

test('阶段没写 name：默认叫「阶段 N」；显式 name 原样保留', () => {
  const plan = buildDeployPlan(
    task({ stages: [stage({ script: ['x'] }), stage({ name: '收尾', script: ['y'] }), stage({ script: ['z'] })] })
  )
  assert.deepEqual(
    plan.stages.map((s) => s.name),
    ['阶段 1', '收尾', '阶段 3']
  )
})

test('stages 模式下顶层 preCommand/uploads/script 不再生效 → 明确报错（不静默吞）', () => {
  const p1 = buildDeployPlan(task({ preCommand: ['echo top'], stages: [stage({ script: ['x'] })] }))
  assert.ok(p1.errors.some((e) => e.includes('preCommand') && e.includes('stages')), p1.errors.join('\n'))
  const p2 = buildDeployPlan(task({ script: ['echo top'], stages: [stage({ script: ['x'] })] }))
  assert.ok(p2.errors.some((e) => e.includes('script') && e.includes('stages')), p2.errors.join('\n'))
  const p3 = buildDeployPlan(task({ uploads: ['/tmp/u'], stages: [stage({ script: ['x'] })] }))
  assert.ok(p3.errors.some((e) => e.includes('uploads') && e.includes('stages')), p3.errors.join('\n'))
})

test('阶段没档案（顶层也没给默认）→ 报错并点出是哪个阶段', () => {
  const plan = buildDeployPlan(
    task({ profileId: '', stages: [stage({ name: 'A 上准备', profile: 'A机', script: ['x'] }), stage({ name: 'B 上切换', script: ['y'] })] })
  )
  assert.equal(plan.stages.length, 2, '其余阶段照样展开，一次把错报全')
  assert.ok(plan.errors.some((e) => e.includes('B 上切换') && e.includes('profile')), plan.errors.join('\n'))
})

test('stages 是空数组 → 报错（别静默当没任务）', () => {
  const plan = buildDeployPlan(task({ stages: [] }))
  assert.ok(plan.errors.some((e) => e.includes('stages') && e.includes('空数组')), plan.errors.join('\n'))
})

test('解析问题（parseErrors）会并进计划错误', () => {
  const plan = buildDeployPlan(task({ parseErrors: ['stages[1] 有未知字段「scripts」'], stages: [stage({ script: ['x'] })] }))
  assert.ok(plan.errors.some((e) => e.includes('未知字段')), plan.errors.join('\n'))
})

test('提示（不拦）：空阶段 / 阶段名重复', () => {
  const plan = buildDeployPlan(
    task({ stages: [stage({ name: '重名', script: ['x'] }), stage({ name: '重名', script: ['y'] }), stage({ name: '空的' })] })
  )
  assert.equal(plan.errors.length, 0)
  assert.ok(plan.warnings.some((w) => w.includes('没有任何命令或上传')), plan.warnings.join('\n'))
  assert.ok(plan.warnings.some((w) => w.includes('出现了 2 次')), plan.warnings.join('\n'))
})

// ── 引用另一个任务 ─────────────────────────────────────────────────────────

test('引用另一个任务（按文件名 id）：旧单阶段任务展开成 1 个阶段，名字=被引用任务名，记来源', () => {
  const backup = task({ id: 'bk', name: '备份 A', profileId: 'A机', hosts: ['10.0.0.1'], script: ['tar czf /tmp/a.tgz /data'] })
  const parent = task({
    id: 'main',
    name: '换主库',
    profileId: '',
    stages: [stage({ task: 'bk' }), stage({ name: 'B 上切换', profile: 'B机', hosts: ['10.0.0.2'], script: ['systemctl restart app'] })]
  })
  const plan = buildDeployPlan(parent, [backup, parent])
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.staged, true)
  assert.equal(plan.stages.length, 2)
  const [a, b] = plan.stages
  assert.equal(a.name, '备份 A')
  assert.equal(a.profileId, 'A机')
  assert.deepEqual(a.hosts, ['10.0.0.1'])
  assert.deepEqual(a.script, ['tar czf /tmp/a.tgz /data'])
  assert.equal(a.sourceTaskId, 'bk')
  assert.equal(a.sourceTaskName, '备份 A')
  assert.equal(b.name, 'B 上切换')
  assert.equal(b.profileId, 'B机')
  assert.deepEqual(plan.referenced, [{ id: 'bk', name: '备份 A' }])
})

test('引用时给 name：用这个显示名（来源仍记着被引用任务）；按显示名也能引用', () => {
  const backup = task({ id: 'bk-1', name: '备份 A', script: ['tar czf /tmp/a.tgz /data'] })
  const parent = task({ id: 'main', name: '换主库', profileId: '', stages: [stage({ name: '准备阶段', task: '备份 A' })] })
  const plan = buildDeployPlan(parent, [backup, parent])
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.stages.length, 1)
  assert.equal(plan.stages[0].name, '准备阶段')
  assert.equal(plan.stages[0].sourceTaskId, 'bk-1')
  assert.equal(plan.stages[0].sourceTaskName, '备份 A')
  assert.deepEqual(plan.referenced, [{ id: 'bk-1', name: '备份 A' }])
})

test('引用一个多阶段任务：展开成多个阶段并加前缀（备份 A · 阶段名）', () => {
  const backup = task({
    id: 'bk',
    name: '备份 A',
    profileId: '',
    stages: [stage({ name: '停服', profile: 'A机', hosts: ['10.0.0.1'], script: ['systemctl stop app'] }), stage({ name: '打包', profile: 'A机', hosts: ['10.0.0.1'], script: ['tar czf /tmp/a.tgz /data'] })]
  })
  const parent = task({ id: 'main', name: '换主库', profileId: '', stages: [stage({ task: 'bk' })] })
  const plan = buildDeployPlan(parent, [backup, parent])
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.deepEqual(
    plan.stages.map((s) => s.name),
    ['备份 A · 停服', '备份 A · 打包']
  )
  assert.equal(plan.stages[0].sourceTaskId, 'bk')
  assert.equal(plan.stages[1].sourceTaskName, '备份 A')
})

test('嵌套引用：前缀逐级拼接（显式阶段名替换掉内层任务名；来源记最内层被引用任务）', () => {
  const c = task({ id: 'c', name: 'C 任务', script: ['echo c'] })
  const b = task({ id: 'b', name: 'B 任务', profileId: '', stages: [stage({ name: 'B 内', task: 'c' })] })
  const a = task({ id: 'a', name: 'A 任务', profileId: '', stages: [stage({ task: 'b' })] })
  const plan = buildDeployPlan(a, [a, b, c])
  assert.equal(plan.errors.length, 0, plan.errors.join('\n'))
  assert.equal(plan.stages.length, 1)
  assert.equal(plan.stages[0].name, 'B 任务 · B 内')
  assert.equal(plan.stages[0].sourceTaskId, 'c')
  assert.equal(plan.stages[0].sourceTaskName, 'C 任务')
  assert.deepEqual(
    plan.referenced.map((r) => r.id).sort(),
    ['b', 'c']
  )
})

test('循环引用（自己引自己 / A→B→A）→ 报错，不死循环', () => {
  const self = task({ id: 'self', name: '自引用', profileId: '', stages: [stage({ task: 'self' })] })
  const p1 = buildDeployPlan(self, [self])
  assert.ok(p1.errors.some((e) => e.includes('循环引用') && e.includes('self → self')), p1.errors.join('\n'))

  const ta = task({ id: 'ta', name: 'A', profileId: '', stages: [stage({ task: 'tb' })] })
  const tb = task({ id: 'tb', name: 'B', profileId: '', stages: [stage({ task: 'ta' })] })
  const p2 = buildDeployPlan(ta, [ta, tb])
  assert.ok(p2.errors.some((e) => e.includes('循环引用') && e.includes('ta → tb → ta')), p2.errors.join('\n'))
})

test('引用不存在的任务 → 报错并列出已有任务 id', () => {
  const a = task({ id: 'a', name: 'A', profileId: 'p', script: ['x'] })
  const plan = buildDeployPlan(task({ id: 'main', name: '主', profileId: '', stages: [stage({ task: '没有这个' })] }), [a])
  assert.ok(plan.errors.some((e) => e.includes('找不到被引用的任务') && e.includes('没有这个') && e.includes('a')), plan.errors.join('\n'))
})

test('按任务名引用但重名 → 报错并列出候选 id（不猜）', () => {
  const t1 = task({ id: 'x1', name: '同名', script: ['a'] })
  const t2 = task({ id: 'x2', name: '同名', script: ['b'] })
  const plan = buildDeployPlan(task({ id: 'main', name: '主', profileId: '', stages: [stage({ task: '同名' })] }), [t1, t2])
  assert.ok(plan.errors.some((e) => e.includes('同名') && e.includes('x1') && e.includes('x2')), plan.errors.join('\n'))
})

test('引用阶段写了别的字段 → 明确报错（引用阶段只能写 name / task / continueOnError）', () => {
  const bk = task({ id: 'bk', name: '备份', script: ['x'] })
  const plan = buildDeployPlan(
    task({ id: 'main', name: '主', profileId: '', stages: [stage({ task: 'bk', profile: '别的档案', script: ['echo nope'] })] }),
    [bk]
  )
  assert.ok(plan.errors.some((e) => e.includes('引用阶段只能写') && e.includes('profile') && e.includes('script')), plan.errors.join('\n'))
})

test('continueOnError 继承：引用阶段写 true → 里面所有阶段都不拦后续；内层自己的 true 保留', () => {
  const inner = task({
    id: 'in',
    name: '内层',
    profileId: '',
    stages: [stage({ name: '内 1', profile: 'A机', hosts: ['a'], script: ['x'] }), stage({ name: '内 2', profile: 'A机', hosts: ['a'], script: ['y'] })]
  })
  // 外层引用写 continueOnError → 两个内层阶段都 true
  const p1 = buildDeployPlan(task({ id: 'm', name: '主', profileId: '', stages: [stage({ task: 'in', continueOnError: true })] }), [inner])
  assert.equal(p1.errors.length, 0, p1.errors.join('\n'))
  assert.deepEqual(
    p1.stages.map((s) => s.continueOnError),
    [true, true]
  )
  // 外层不写 → 内层自己的 continueOnError 保留
  const inner2 = task({
    id: 'in2',
    name: '内层2',
    profileId: '',
    stages: [stage({ name: '内 1', profile: 'A机', hosts: ['a'], script: ['x'], continueOnError: true }), stage({ name: '内 2', profile: 'A机', hosts: ['a'], script: ['y'] })]
  })
  const p2 = buildDeployPlan(task({ id: 'm2', name: '主2', profileId: '', stages: [stage({ task: 'in2' })] }), [inner2])
  assert.deepEqual(
    p2.stages.map((s) => s.continueOnError),
    [true, false]
  )
})

// ── 目标机 / 失败判定（运行器用同一套） ────────────────────────────────────

test('stageTargets：直连档案忽略阶段 hosts（目标机=档案自己的 host）；堡垒机用阶段 hosts', () => {
  assert.deepEqual(stageTargets({ hosts: ['10.0.0.1', '10.0.0.2'] }, { mode: 'direct', host: 'd.example' }), ['d.example'])
  assert.deepEqual(stageTargets({ hosts: ['10.0.0.1', '10.0.0.2'] }, { mode: 'bastion', host: 'jump.example' }), ['10.0.0.1', '10.0.0.2'])
  assert.deepEqual(stageTargets({ hosts: [] }, { mode: 'bastion', host: 'jump.example' }), [])
  assert.deepEqual(stageTargets({ hosts: ['10.0.0.1'] }, { host: 'd.example' }), ['10.0.0.1'], 'mode 没写按堡垒机处理')
})

test('shouldStopAfterStage / stageSucceeded：默认失败拦后续，continueOnError 才放行', () => {
  assert.equal(shouldStopAfterStage(true, false), true, '阶段失败 + 默认 → 拦')
  assert.equal(shouldStopAfterStage(true, true), false, '阶段失败 + continueOnError → 继续')
  assert.equal(shouldStopAfterStage(false, false), false, '阶段成功 → 继续')
  assert.equal(shouldStopAfterStage(false, true), false)
  assert.equal(stageSucceeded([{ ok: true }, { ok: true }]), true)
  assert.equal(stageSucceeded([{ ok: true }, { ok: false }]), false)
  assert.equal(stageSucceeded([]), true)
})

test('judgeDeployFailure：命令退出码非 0 / 没等到结束标记 → 失败；退出码 0 / 交互式命令 → 不算', () => {
  assert.deepEqual(judgeDeployFailure([step({ exitCode: 0 })]), { failed: false, reasons: [] })
  assert.deepEqual(judgeDeployFailure([step({ captured: false })]), { failed: false, reasons: [] }, 'sudo -i 这类没有退出码')
  const bad = judgeDeployFailure([step({ command: 'systemctl restart app', exitCode: 3 })])
  assert.equal(bad.failed, true)
  assert.equal(bad.reasons.length, 1)
  assert.match(bad.reasons[0], /命令退出码非 0（3）：systemctl restart app/)

  const pend = judgeDeployFailure([
    step({ command: 'cat README.md', pending: true }),
    step({ command: '（已中止后续步骤）', pending: true, output: '说明' })
  ])
  assert.equal(pend.failed, true)
  assert.equal(pend.reasons.length, 1, '「已中止后续步骤」是说明行，不重复算原因')
  assert.match(pend.reasons[0], /命令未确认完成.*cat README\.md/)
})

test('judgeDeployFailure：上传失败会并入原因；多个失败原因都列出来', () => {
  const r = judgeDeployFailure([step({ command: 'a', exitCode: 1 }), step({ command: 'b', exitCode: 2 })], '上传报错：boom')
  assert.equal(r.failed, true)
  assert.equal(r.reasons.length, 3)
  assert.ok(r.reasons[0].includes('上传报错：boom'))
  assert.ok(r.reasons[1].includes('a') && r.reasons[1].includes('1'))
  assert.ok(r.reasons[2].includes('b') && r.reasons[2].includes('2'))
})

test('judgeUploadFailure：按设置 skip 同名不算失败；覆盖/改名有拒收算失败；报错算失败', () => {
  assert.equal(judgeUploadFailure({ uploads: 0, uploaded: [], skipped: [], mode: 'skip' }), undefined)
  assert.equal(
    judgeUploadFailure({ uploads: 2, uploaded: [], skipped: ['a', 'b'], mode: 'skip' }),
    undefined,
    'skip 模式跳过同名是用户选的行为，不算失败'
  )
  assert.equal(judgeUploadFailure({ uploads: 1, uploaded: ['a'], skipped: [], mode: 'skip' }), undefined)
  const r1 = judgeUploadFailure({ uploads: 2, uploaded: ['a'], skipped: ['b'], mode: 'overwrite' })
  assert.ok(r1 && r1.includes('覆盖模式=overwrite') && r1.includes('b'), r1)
  const r2 = judgeUploadFailure({ uploads: 1, uploaded: [], skipped: ['a'], mode: 'rename' })
  assert.ok(r2 && r2.includes('rename'), r2)
  const r3 = judgeUploadFailure({ uploads: 1, uploaded: [], skipped: [], mode: 'skip', error: '磁盘满' })
  assert.equal(r3, '上传报错：磁盘满')
})

// ── 重跑这台：按阶段过滤目标机 ──────────────────────────────────────────────

test('filterPlanForHosts：只保留目标机含该主机的阶段；直连档案按档案 host 匹配', () => {
  const plan = buildDeployPlan(
    task({
      profileId: '',
      stages: [
        stage({ name: 'A 上准备', profile: 'A机', hosts: ['10.0.0.1', '10.0.0.2'], script: ['x'] }),
        stage({ name: 'B 上切换', profile: 'B机', hosts: ['10.0.0.9'], script: ['y'] }),
        stage({ name: '直连收尾', profile: '直连机', script: ['z'] })
      ]
    })
  )
  const profiles: Record<string, { mode: 'direct' | 'bastion'; host: string }> = {
    A机: { mode: 'bastion', host: 'jump-a' },
    B机: { mode: 'bastion', host: 'jump-b' },
    直连机: { mode: 'direct', host: '10.0.0.9' }
  }
  const of = (id: string) => profiles[id]
  assert.equal(filterPlanForHosts(plan.stages, of, undefined).length, 3)
  const only2 = filterPlanForHosts(plan.stages, of, ['10.0.0.2'])
  assert.equal(only2.length, 1)
  assert.equal(only2[0].stage.name, 'A 上准备')
  assert.deepEqual(only2[0].targets, ['10.0.0.2'])
  // 10.0.0.9 同时是 B 阶段目标 & 直连档案自己的 host → 两个阶段都算
  const both = filterPlanForHosts(plan.stages, of, ['10.0.0.9'])
  assert.deepEqual(
    both.map((x) => x.stage.name),
    ['B 上切换', '直连收尾']
  )
  assert.deepEqual(filterPlanForHosts(plan.stages, of, ['不存在']), [])
})
