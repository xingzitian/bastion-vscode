// 部署任务树：多阶段摘要 / 运行中进度 / 阶段明细 tooltip / 配置错误提示（与开跑前校验同口径）
import '../testkit/vscode-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DeployTaskItem, DeployTasksProvider } from '../deployTree'
import { buildDeployPlan } from '../core/deployPlan'
import type { DeployTask } from '../deploy'
import type { ConnectionProfile } from '../profiles'
import type { RunningInfo } from '../deployRunning'

const profiles = [
  { name: '直连A', host: '10.0.0.1', port: 22, username: 'root', authMethod: 'password', mode: 'direct' },
  { name: '堡垒机B', host: 'jump.example', port: 22, username: 'u', authMethod: 'password', mode: 'bastion' }
] as unknown as ConnectionProfile[]

function task(over: Partial<DeployTask> = {}): DeployTask {
  return {
    id: 't1',
    name: '任务',
    profileId: '',
    hosts: [],
    uploads: [],
    preCommand: [],
    script: [],
    userChoice: '1',
    uri: { fsPath: 'C:/tmp/t1.jsonc' } as never,
    ...over
  }
}

function item(t: DeployTask, all: DeployTask[] = [t], run?: RunningInfo): DeployTaskItem {
  return new DeployTaskItem(t, () => run, buildDeployPlan(t, all), profiles)
}

function tip(i: DeployTaskItem): string {
  return String((i.tooltip as { value?: string })?.value ?? '')
}

test('多阶段任务：description 显示阶段数/台次/档案顺序；tooltip 逐阶段列档案与目标机', () => {
  const t = task({
    name: '换主库',
    stages: [
      { name: 'A 上准备', profile: '直连A', script: ['systemctl stop app'] },
      { name: 'B 上切换', profile: '堡垒机B', hosts: ['10.0.0.2', '10.0.0.3'], script: ['systemctl start app'] }
    ]
  })
  const i = item(t)
  assert.equal(i.description, '2 阶段 · 3 台次 · 直连A → 堡垒机B')
  const s = tip(i)
  assert.match(s, /\*\*单击：打开任务文件编辑\*\*（点行尾 ▶ 运行）/)
  assert.match(s, /\*\*多阶段任务\*\*（2 个阶段）/)
  assert.match(s, /阶段 1\/2「A 上准备」：档案 `直连A` · 直连（目标机就是档案本身）/)
  assert.match(s, /阶段 2\/2「B 上切换」：档案 `堡垒机B` · 2 台（10\.0\.0\.2、10\.0\.0\.3）/)
  assert.equal(i.contextValue, 'deployTask')
  assert.equal((i.iconPath as { id: string }).id, 'json')
})

test('运行中：description 带进度，行内按钮换停止（contextValue/图标）', () => {
  const t = task({ name: '换主库', stages: [{ name: 'A', profile: '直连A', script: ['x'] }] })
  const run: RunningInfo = { taskId: 't1', taskName: '换主库', total: 2, done: 1, abort: false, startedAt: 0 }
  const i = item(t, [t], run)
  assert.equal(i.description, '运行中 1/2 · 1 阶段 · 1 台次')
  assert.equal(i.contextValue, 'deployTaskRunning')
  assert.equal((i.iconPath as { id: string }).id, 'sync~spin')
  assert.match(tip(i), /正在运行中；点行尾 ■ 停止/)
  assert.match(tip(i), /运行中\*\*：已完成 1\/2 台次/)
})

test('引用任务：tooltip 标「来自任务」并说明引用数量；台次按展开后的阶段算', () => {
  const backup = task({ id: 'bk', name: '备份 A', profileId: '直连A', hosts: ['10.0.0.1'], script: ['tar czf /tmp/a.tgz /data'] })
  const parent = task({ id: 'main', name: '换主库', stages: [{ name: '准备', task: 'bk' }, { name: '收尾', task: 'bk' }] })
  const i = item(parent, [parent, backup])
  assert.equal(i.description, '2 阶段 · 2 台次')
  const s = tip(i)
  assert.match(s, /多阶段任务\*\*（2 个阶段，引用 1 个任务）/)
  assert.match(s, /阶段 1\/2「准备」：档案 `直连A` · 直连（目标机就是档案本身）；来自任务「备份 A」/)
  assert.match(s, /阶段 2\/2「收尾」：档案 `直连A` · 直连（目标机就是档案本身）；来自任务「备份 A」/)
})

test('配置错误（缺档案 / 堡垒机阶段没填目标机 / 循环引用）：description 标 ⚠️，原因写进 tooltip', () => {
  const missing = task({
    name: '缺档案',
    stages: [
      { name: 'A', profile: '直连A', script: ['x'] },
      { name: 'B', profile: '不存在的档案', script: ['y'] }
    ]
  })
  const i1 = item(missing)
  assert.match(String(i1.description), /^⚠️ 配置有误 · 2 阶段 · 目标机待定/)
  assert.match(tip(i1), /配置有误（开跑前会报出来）/)
  assert.match(tip(i1), /阶段 2「B」：找不到连接档案「不存在的档案」/)

  const noHosts = task({ name: '缺目标机', stages: [{ name: '堡垒机阶段', profile: '堡垒机B', script: ['x'] }] })
  const i2 = item(noHosts)
  assert.match(String(i2.description), /^⚠️ 配置有误 · 1 阶段 · 0 台次/)
  assert.match(tip(i2), /阶段 1「堡垒机阶段」没有目标机.*堡垒机B.*阶段 hosts/)

  const cyc = task({ id: 'cyc', name: '自引用', stages: [{ task: 'cyc' }] })
  const i3 = item(cyc)
  assert.match(String(i3.description), /^⚠️ 配置有误 · 0 阶段/)
  assert.match(tip(i3), /循环引用/)
})

test('旧单阶段任务：description/tooltip 保持原样（不说「多阶段」）', () => {
  const t = task({ name: '旧任务', profileId: '直连A', hosts: ['10.0.0.1'], script: ['echo hi'] })
  const i = item(t)
  assert.equal(i.description, '直连A · 1 台')
  const s = tip(i)
  assert.match(s, /- 档案：`直连A`/)
  assert.match(s, /- 目标机：10\.0\.0\.1/)
  assert.doesNotMatch(s, /多阶段任务/)
})

test('Provider：getChildren 会解析引用（父任务 + 被引用任务都在树里），各自摘要正确', () => {
  const backup = task({ id: 'bk', name: '备份 A', profileId: '直连A', hosts: ['10.0.0.1'], script: ['tar czf /tmp/a.tgz /data'] })
  const parent = task({ id: 'main', name: '换主库', stages: [{ name: '准备', task: 'bk' }] })
  const provider = new DeployTasksProvider(
    () => [parent, backup],
    () => profiles
  )
  const items = provider.getChildren()
  assert.equal(items.length, 2)
  const main = items.find((x) => x.task.id === 'main')!
  assert.equal(main.description, '1 阶段 · 1 台次')
  assert.match(tip(main), /来自任务「备份 A」/)
  const bk = items.find((x) => x.task.id === 'bk')!
  assert.equal(bk.description, '直连A · 1 台')
})
