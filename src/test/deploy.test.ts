// 部署任务：模板带中文说明、读写兼容 .json/.jsonc、迁移不丢数据
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import type * as vscode from 'vscode'
import { useTempHome, cleanupTempHome, cfgPath } from '../testkit/env'

const home = useTempHome()
after(() => cleanupTempHome(home))

import {
  listDeployTasks,
  createDeployTask,
  migrateTaskFiles,
  readDeployTaskByUri,
  normalizeCommands,
  resolveTerminalPolicy,
  addUploadToTaskText,
  checkTaskJsonSyntax,
  validateTaskId,
  uniqueTaskId,
  writeTaskText,
  readTaskById,
  deleteTaskFile,
  DEPLOY_TASK_HEADER,
  DEPLOY_TASK_TEMPLATE,
  TASK_EXT
} from '../deploy'

test('命令字段：数组写法（推荐，像 docker compose 一行一个）', () => {
  assert.deepEqual(normalizeCommands(['cd /etc', 'ls -l']), ['cd /etc', 'ls -l'])
})

test('命令字段：字符串写法也支持（按行拆）', () => {
  assert.deepEqual(normalizeCommands('cd /etc\nls -l'), ['cd /etc', 'ls -l'])
  assert.deepEqual(normalizeCommands('sudo -i\r\ncd /etc'), ['sudo -i', 'cd /etc'])
})

test('命令字段：两种写法可以混用（数组元素自带换行也会拆开）', () => {
  assert.deepEqual(normalizeCommands(['cd /etc\nls -l', 'echo done']), ['cd /etc', 'ls -l', 'echo done'])
})

test('命令字段：空值 / 非法值都归一成空数组', () => {
  assert.deepEqual(normalizeCommands(''), [])
  assert.deepEqual(normalizeCommands([]), [])
  assert.deepEqual(normalizeCommands(undefined), [])
  assert.deepEqual(normalizeCommands(123), [])
  assert.deepEqual(normalizeCommands(['  ', '\t']), [])
  assert.deepEqual(normalizeCommands(['ok', 5, null]), ['ok'], '非字符串元素被跳过')
})

test('命令字段：去首尾空白、去空行（缩进写的脚本也能跑）', () => {
  assert.deepEqual(normalizeCommands(['  cd /etc  ', '', '  ls -l']), ['cd /etc', 'ls -l'])
})

test('读任务文件时两种写法都能解析出来', () => {
  resetTasksDir()
  fs.writeFileSync(
    path.join(tasksDir, 'arr.jsonc'),
    JSON.stringify({ name: 'A', profile: 'p', hosts: ['h'], preCommand: ['sudo -i', 'cd /etc'], script: ['echo hi'] }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(tasksDir, 'str.jsonc'),
    JSON.stringify({ name: 'B', profile: 'p', hosts: ['h'], preCommand: 'sudo -i\ncd /etc', script: 'echo hi' }),
    'utf8'
  )
  const tasks = listDeployTasks(ctxStub())
  const a = tasks.find((t) => t.name === 'A')!
  const b = tasks.find((t) => t.name === 'B')!
  assert.deepEqual(a.preCommand, ['sudo -i', 'cd /etc'])
  assert.deepEqual(a.script, ['echo hi'])
  assert.deepEqual(b.preCommand, ['sudo -i', 'cd /etc'], '字符串写法应得到完全一样的结果')
  assert.deepEqual(b.script, ['echo hi'])
})

test('新建任务模板用数组写法（照着加行就行，不用写 \\n）', () => {
  resetTasksDir()
  const uri = createDeployTask(ctxStub())
  assert.equal(DEPLOY_TASK_TEMPLATE.preCommand.includes('cd /tmp'), true)
  const task = readDeployTaskByUri(uri)!
  assert.deepEqual(task.preCommand, ['cd /tmp'], '模板解析出来的应是数组')
  assert.deepEqual(task.script, [], '脚本默认留空数组，加行就行')
})

// ---------------------------------------------------------------------------
// 任务级「保留终端」覆盖全局设置
// ---------------------------------------------------------------------------
test('keepTerminal：任务里写了就以任务为准，没写才跟随全局', () => {
  assert.deepEqual(resolveTerminalPolicy(true, 'closeSuccess'), { policy: 'keep', from: 'task' })
  assert.deepEqual(resolveTerminalPolicy(false, 'keep'), { policy: 'closeSuccess', from: 'task' })
  assert.deepEqual(resolveTerminalPolicy(undefined, 'keep'), { policy: 'keep', from: 'global' })
  assert.deepEqual(resolveTerminalPolicy(undefined, 'ask'), { policy: 'ask', from: 'global' })
})

test('keepTerminal：写错类型当作没写（手写 JSON 写错不该悄悄改变行为）', () => {
  // 这些都不是 boolean —— 一律按「没写」处理，跟随全局
  for (const bad of ['true', 1, 0, null, {}, []]) {
    assert.deepEqual(
      resolveTerminalPolicy(bad as unknown as boolean | undefined, 'keep'),
      { policy: 'keep', from: 'global' },
      `${JSON.stringify(bad)} 应被当作没写`
    )
  }
})

test('keepTerminal：从任务文件里解析出来（含写错类型的情况）', () => {
  resetTasksDir()
  fs.writeFileSync(
    path.join(tasksDir, 'keep.jsonc'),
    JSON.stringify({ name: 'K', profile: 'p', hosts: ['h'], keepTerminal: true }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(tasksDir, 'nokeep.jsonc'),
    JSON.stringify({ name: 'N', profile: 'p', hosts: ['h'], keepTerminal: false }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(tasksDir, 'bad.jsonc'),
    JSON.stringify({ name: 'B', profile: 'p', hosts: ['h'], keepTerminal: 'yes' }),
    'utf8'
  )
  fs.writeFileSync(path.join(tasksDir, 'none.jsonc'), JSON.stringify({ name: 'X', profile: 'p', hosts: ['h'] }), 'utf8')
  const tasks = listDeployTasks(ctxStub())
  assert.equal(tasks.find((t) => t.name === 'K')!.keepTerminal, true)
  assert.equal(tasks.find((t) => t.name === 'N')!.keepTerminal, false)
  assert.equal(tasks.find((t) => t.name === 'B')!.keepTerminal, undefined, '字符串类型应被忽略')
  assert.equal(tasks.find((t) => t.name === 'X')!.keepTerminal, undefined, '没写就是 undefined')
})

test('任务说明头里写了 keepTerminal（不然用户不知道有这个字段）', () => {
  assert.ok(DEPLOY_TASK_HEADER.includes('keepTerminal'), '说明头里应提到 keepTerminal')
  assert.ok(DEPLOY_TASK_HEADER.includes('deployTerminalPolicy'), '说明头里应说明不写时跟随全局设置')
})

test('说明头里写清了数组写法和逐行执行（用户不至于不知道多条语句怎么加）', () => {
  assert.match(DEPLOY_TASK_HEADER, /推荐数组写法/)
  assert.match(DEPLOY_TASK_HEADER, /\["sudo -i", "cd \/etc"\]/)
  assert.match(DEPLOY_TASK_HEADER, /逐行执行/)
})

/** 共享任务目录：`~/.bastionshell/deploy-tasks`（0.4.23 起与桌面/CLI 共用）；旧扩展目录在 globalStorage/tasks */
const storage = path.join(home, 'globalStorage')
const tasksDir = cfgPath(home, 'deploy-tasks')
const oldExtTasksDir = path.join(storage, 'tasks')
function ctxStub(): vscode.ExtensionContext {
  return { globalStorageUri: { fsPath: storage } } as unknown as vscode.ExtensionContext
}
function resetTasksDir(): void {
  fs.rmSync(tasksDir, { recursive: true, force: true })
  fs.rmSync(oldExtTasksDir, { recursive: true, force: true })
  fs.mkdirSync(tasksDir, { recursive: true })
}

test('新建任务：写 .jsonc、带中文说明头、且能解析回任务', () => {
  resetTasksDir()
  const uri = createDeployTask(ctxStub(), '生产')
  assert.ok(uri.fsPath.endsWith(TASK_EXT), `应是 ${TASK_EXT} 结尾`)
  const text = fs.readFileSync(uri.fsPath, 'utf8')
  assert.match(text, /BastionShell 部署任务/, '要有中文说明头')
  assert.match(text, /userChoice/, '要说明 userChoice')
  assert.match(text, /不需要选用户/, '要说明留空=不选用户')
  assert.match(text, /assetId/, '要说明 assetId（一个 IP 匹配到多条资产时用）')
  const parsed = readDeployTaskByUri(uri)
  assert.ok(parsed, '说明头 + JSON 体应能被解析')
  assert.equal(parsed!.profileId, '生产')
  assert.equal(parsed!.userChoice, '1')
})

test('新建任务：说明头是注释，不会污染 JSON 解析', () => {
  resetTasksDir()
  const uri = createDeployTask(ctxStub())
  const files = listDeployTasks(ctxStub())
  assert.equal(files.length, 1)
  assert.equal(files[0].uri.fsPath, uri.fsPath)
})

test('任务目录里同时有 .json 和 .jsonc 时都能列出来', () => {
  resetTasksDir()
  createDeployTask(ctxStub()) // .jsonc
  fs.writeFileSync(
    path.join(tasksDir, 'legacy.json'),
    JSON.stringify({ name: '老任务', profile: '国内', hosts: ['10.0.0.9'] }),
    'utf8'
  )
  const tasks = listDeployTasks(ctxStub())
  assert.equal(tasks.length, 2)
  const names = tasks.map((t) => t.name).sort()
  assert.deepEqual(names, ['新任务', '老任务'].sort(), '两种扩展名的任务都要能列出来')
  // 顺便确认 id 推导：.json 的 id 不该带后缀
  assert.deepEqual(tasks.map((t) => t.id).sort(), ['legacy', tasks.find((t) => t.name === '新任务')!.id].sort())
})

test('path id 推导：两种扩展名都要能去掉', () => {
  resetTasksDir()
  fs.writeFileSync(path.join(tasksDir, 'a.json'), JSON.stringify({ name: 'A', profile: 'p', hosts: [] }), 'utf8')
  fs.writeFileSync(path.join(tasksDir, 'b.jsonc'), JSON.stringify({ name: 'B', profile: 'p', hosts: [] }), 'utf8')
  const ids = listDeployTasks(ctxStub()).map((t) => t.id).sort()
  assert.deepEqual(ids, ['a', 'b'], 'id 不能带着 .json/.jsonc 后缀')
})

test('迁移：.json → 带说明的 .jsonc，内容完整保留，旧文件删除', () => {
  resetTasksDir()
  const original = {
    name: '部署 myapp',
    profile: '生产',
    hosts: ['10.0.0.10'],
    uploads: ['D:/work/myapp.yaml'],
    preCommand: 'sudo -i',
    script: 'systemctl restart myapp',
    userChoice: '2'
  }
  fs.writeFileSync(path.join(tasksDir, 'task-old.json'), JSON.stringify(original, null, 2), 'utf8')

  migrateTaskFiles(ctxStub())

  assert.equal(fs.existsSync(path.join(tasksDir, 'task-old.json')), false, '旧文件应被删除')
  const newPath = path.join(tasksDir, `task-old${TASK_EXT}`)
  assert.equal(fs.existsSync(newPath), true, '新文件应存在')
  assert.match(fs.readFileSync(newPath, 'utf8'), /BastionShell 部署任务/, '新文件要带说明头')

  const t = listDeployTasks(ctxStub())
  assert.equal(t.length, 1)
  // 命令字段现在归一成「一行一条」的数组 —— 迁移后每行的内容必须一字不差
  assert.deepEqual(
    [t[0].name, t[0].profileId, t[0].hosts, t[0].uploads, t[0].preCommand, t[0].script, t[0].userChoice],
    [original.name, original.profile, original.hosts, original.uploads, ['sudo -i'], ['systemctl restart myapp'], original.userChoice],
    '字段内容都要保留（命令按行拆成数组）'
  )
})

test('迁移：解析不过的旧文件原地保留，不生成半成品', () => {
  resetTasksDir()
  fs.writeFileSync(path.join(tasksDir, 'broken.json'), '{ 这不是 JSON', 'utf8')
  migrateTaskFiles(ctxStub())
  assert.equal(fs.existsSync(path.join(tasksDir, 'broken.json')), true, '坏的旧文件必须留着给人处理')
  assert.equal(fs.existsSync(path.join(tasksDir, `broken${TASK_EXT}`)), false, '不该生成坏的新文件')
})

test('迁移：已有同名 .jsonc 时不覆盖、也不删旧文件', () => {
  resetTasksDir()
  fs.writeFileSync(path.join(tasksDir, 'dup.json'), JSON.stringify({ name: '旧的', profile: 'p', hosts: [] }), 'utf8')
  fs.writeFileSync(path.join(tasksDir, `dup${TASK_EXT}`), JSON.stringify({ name: '新的', profile: 'p', hosts: [] }), 'utf8')
  migrateTaskFiles(ctxStub())
  assert.equal(fs.existsSync(path.join(tasksDir, 'dup.json')), true, '不该删旧文件（新文件已存在，什么都没做）')
  const names = listDeployTasks(ctxStub()).map((t) => t.name).sort()
  assert.deepEqual(names, ['新的', '旧的'])
})

test('迁移是幂等的：跑两次结果一样', () => {
  resetTasksDir()
  fs.writeFileSync(path.join(tasksDir, 'twice.json'), JSON.stringify({ name: 'T', profile: 'p', hosts: ['h'] }), 'utf8')
  migrateTaskFiles(ctxStub())
  migrateTaskFiles(ctxStub())
  const t = listDeployTasks(ctxStub())
  assert.equal(t.length, 1, '不该重复生成')
  assert.equal(t[0].name, 'T')
})

test('迁移：旧任务里的字段写错类型时，按老规则回退默认值', () => {
  resetTasksDir()
  fs.writeFileSync(
    path.join(tasksDir, 'weird.json'),
    JSON.stringify({ name: 'W', profile: 'p', hosts: ['h'], userChoice: 123, uploads: 'not-array' }),
    'utf8'
  )
  migrateTaskFiles(ctxStub())
  const t = listDeployTasks(ctxStub())[0]
  assert.equal(t.userChoice, '1', '非字符串 userChoice 回退默认 1')
  assert.deepEqual(t.uploads, [], '非数组 uploads 回退空数组')
})

test('迁移保留 userChoice 的空字符串（= 不选用户）', () => {
  resetTasksDir()
  fs.writeFileSync(
    path.join(tasksDir, 'nouser.json'),
    JSON.stringify({ name: 'N', profile: 'p', hosts: ['h'], userChoice: '' }),
    'utf8'
  )
  migrateTaskFiles(ctxStub())
  assert.equal(listDeployTasks(ctxStub())[0].userChoice, '', '空串是有意义的配置，不能被默认值顶掉')
})

test('模板常量本身健康', () => {
  assert.ok(DEPLOY_TASK_HEADER.includes('//'), '说明头必须是注释')
  assert.ok(DEPLOY_TASK_TEMPLATE.name, '模板要有 name')
  assert.equal(DEPLOY_TASK_TEMPLATE.userChoice, '1')
  assert.ok(Array.isArray(DEPLOY_TASK_TEMPLATE.hosts))
})

test('assetId：写了才生效，空串/写错类型都当没写（不能让手滑的配置改变行为）', () => {
  resetTasksDir()
  fs.writeFileSync(
    path.join(tasksDir, 'a1.json'),
    JSON.stringify({ name: 'A1', profile: 'p', hosts: ['h'], assetId: '2' }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(tasksDir, 'a2.json'),
    JSON.stringify({ name: 'A2', profile: 'p', hosts: ['h'], assetId: '   ' }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(tasksDir, 'a3.json'),
    JSON.stringify({ name: 'A3', profile: 'p', hosts: ['h'], assetId: 3 }),
    'utf8'
  )
  fs.writeFileSync(path.join(tasksDir, 'a4.json'), JSON.stringify({ name: 'A4', profile: 'p', hosts: ['h'] }), 'utf8')

  const byId = new Map(listDeployTasks(ctxStub()).map((t) => [t.name, t]))
  assert.equal(byId.get('A1')!.assetId, '2', '写了就用（一个 IP 匹配到多条资产时靠它选）')
  assert.equal(byId.get('A2')!.assetId, undefined, '空白串 = 没写')
  assert.equal(byId.get('A3')!.assetId, undefined, '类型写错 = 没写（宁可弹窗问，也不拿数字 3 去猜）')
  assert.equal(byId.get('A4')!.assetId, undefined, '不写就是没写')
})

// ── stages 解析（0.4.22 多阶段 / 跨档案 / 引用任务） ──────────────────────────

function writeStagedTask(id: string, data: unknown): ReturnType<typeof readDeployTaskByUri> {
  resetTasksDir()
  const file = path.join(tasksDir, `${id}.jsonc`)
  fs.writeFileSync(file, JSON.stringify(data), 'utf8')
  return readDeployTaskByUri({ fsPath: file } as never)
}

test('stages 解析：阶段字段归一（命令字符串按行拆、uploads/hosts 数组）、引用字段保留', () => {
  const t = writeStagedTask('staged1', {
    name: '换主库',
    stages: [
      { name: 'A 上准备', profile: 'A机', hosts: ['10.0.0.1'], script: 'echo a\necho b' },
      { name: 'B 上切换', task: '备份A' }
    ]
  })!
  assert.ok(t, '应能解析')
  assert.equal(t.parseErrors, undefined)
  assert.equal(t.stages!.length, 2)
  assert.equal(t.stages![0].name, 'A 上准备')
  assert.equal(t.stages![0].profile, 'A机')
  assert.deepEqual(t.stages![0].hosts, ['10.0.0.1'])
  assert.deepEqual(t.stages![0].script, ['echo a', 'echo b'])
  assert.equal(t.stages![1].task, '备份A')
  assert.equal(t.profileId, '', 'stages 模式下顶层 profile 可省略')
})

test('stages 解析：未知字段 / 类型不对 → 记进 parseErrors（不静默吞；文件仍可读出来让人修）', () => {
  const t = writeStagedTask('staged-bad', {
    name: '写错的任务',
    stages: [
      { name: 'A', profile: 'p', scripts: ['echo typo'] },
      { name: 'B', profile: 'p', hosts: '10.0.0.1', uploads: ['/tmp/u'], preCommand: 123, script: ['x'], continueOnError: 'yes', keepTerminal: 1 },
      { name: 'C', profile: 'p', task: '' }
    ]
  })!
  assert.ok(t, '有错也要能解析出任务（不然树里看不到、也没法改）')
  const errs = (t.parseErrors ?? []).join('\n')
  assert.match(errs, /stages\[1\] 有未知字段「scripts」/, errs)
  assert.match(errs, /stages\[2\]\.hosts 必须是字符串数组/, errs)
  assert.match(errs, /stages\[2\]\.preCommand 必须是字符串或字符串数组/, errs)
  assert.match(errs, /stages\[2\]\.continueOnError 必须是 true \/ false/, errs)
  assert.match(errs, /stages\[2\]\.keepTerminal 必须是 true \/ false/, errs)
  assert.match(errs, /stages\[3\]\.task 不能为空/, errs)
  assert.equal(t.stages!.length, 3)
})

test('stages 不是数组 / 阶段不是对象 → parseErrors；空数组可解析（计划器再报空）', () => {
  const t1 = writeStagedTask('staged-not-array', { name: 'X', stages: { a: 1 } })!
  assert.match((t1.parseErrors ?? []).join('\n'), /"stages" 必须是数组/)
  assert.deepEqual(t1.stages, [])

  const t2 = writeStagedTask('staged-bad-item', { name: 'X', profile: 'p', stages: ['oops', { name: '好阶段', script: ['x'] }] })!
  assert.match((t2.parseErrors ?? []).join('\n'), /stages\[1\] 不是对象/)
  assert.equal(t2.stages!.length, 1, '坏项跳过，好阶段照常解析')
})

test('阶段 assetId 空白 = 没写；userChoice 空串原样保留（不选用户）', () => {
  const t = writeStagedTask('staged-asset', {
    name: 'X',
    stages: [
      { name: 'A', profile: 'p', assetId: '  ', userChoice: '' },
      { name: 'B', profile: 'p', assetId: ' 3 ', userChoice: '2' }
    ]
  })!
  assert.equal(t.stages![0].assetId, undefined)
  assert.equal(t.stages![0].userChoice, '')
  assert.equal(t.stages![1].assetId, '3')
  assert.equal(t.stages![1].userChoice, '2')
})

test('旧任务（不写 stages）：parseErrors 不出现、stages 为 undefined（行为不变）', () => {
  const t = writeStagedTask('legacy-ok', { name: '旧任务', profile: 'p', hosts: ['h'], script: ['x'] })!
  assert.equal(t.parseErrors, undefined)
  assert.equal(t.stages, undefined)
  assert.deepEqual(t.script, ['x'])
})

// ── 右键「加入部署任务」：多阶段任务要加到对应阶段（引用阶段不能加） ──────────────

test('加入部署任务：单阶段（无 stages）→ 照旧改顶层 uploads，保留中文注释', () => {
  const text = '{\n  // 中文注释不能丢\n  "name": "旧任务",\n  "profile": "p",\n  "hosts": ["h"],\n  "uploads": ["/old/a.txt"]\n}\n'
  const r = addUploadToTaskText(text, 'D:/work/new.txt')
  assert.equal(r.ok, true)
  assert.match(r.text!, /\/\/ 中文注释不能丢/)
  const parsed = JSON.parse(r.text!.replace(/^\s*\/\/.*$/gm, ''))
  assert.deepEqual(parsed.uploads, ['/old/a.txt', 'D:/work/new.txt'])
  assert.match(r.target!, /顶层 uploads/)
})

test('加入部署任务：多阶段但只有一个内联阶段 → 自动加到该阶段（不碰顶层 uploads）', () => {
  const text = JSON.stringify({
    name: '单阶段版',
    stages: [{ name: '唯一阶段', profile: 'p', script: ['x'] }]
  })
  const r = addUploadToTaskText(text, 'D:/work/new.txt')
  assert.equal(r.ok, true)
  assert.match(r.target!, /阶段 1「唯一阶段」/)
  const parsed = JSON.parse(r.text!)
  assert.deepEqual(parsed.stages[0].uploads, ['D:/work/new.txt'])
  assert.equal(parsed.uploads, undefined, '不能偷偷加到顶层（顶层 uploads 与 stages 混用会报错）')
})

test('加入部署任务：多个内联阶段 → 返回 choices 让用户选；带 stageIndex 再调一次 → 加到指定阶段', () => {
  const text = JSON.stringify({
    name: '多阶段',
    stages: [
      { name: 'A 上准备', profile: 'A机', script: ['x'] },
      { name: '先备份', task: '备份 A' },
      { name: 'B 上切换', profile: 'B机', hosts: ['10.0.0.2'], script: ['y'] }
    ]
  })
  const r0 = addUploadToTaskText(text, 'D:/work/b.txt')
  assert.equal(r0.ok, true)
  assert.equal(r0.text, undefined, '还没选阶段，不该改文件')
  assert.deepEqual(
    r0.choices!.map((c) => c.index),
    [0, 2],
    '引用阶段（task）不出现在可选列表里'
  )
  assert.match(r0.choices![1].label, /阶段 3：B 上切换/)
  assert.match(r0.choices![1].description, /档案 B机/)

  const r1 = addUploadToTaskText(text, 'D:/work/b.txt', 2)
  assert.equal(r1.ok, true)
  assert.match(r1.target!, /阶段 3「B 上切换」/)
  const parsed = JSON.parse(r1.text!)
  assert.deepEqual(parsed.stages[2].uploads, ['D:/work/b.txt'])
  assert.deepEqual(parsed.stages[0].uploads, undefined, '别的阶段不受影响')

  // 重复加同一个文件 → 不重复
  const r2 = addUploadToTaskText(r1.text!, 'D:/work/b.txt', 2)
  assert.deepEqual(JSON.parse(r2.text!).stages[2].uploads, ['D:/work/b.txt'])
})

test('加入部署任务：指向引用阶段 / 不存在的阶段 → 明确报错', () => {
  const text = JSON.stringify({
    name: '多阶段',
    stages: [
      { name: 'A', profile: 'A机', script: ['x'] },
      { name: '引用', task: '备份 A' }
    ]
  })
  const r1 = addUploadToTaskText(text, 'D:/work/a.txt', 1)
  assert.equal(r1.ok, false)
  assert.match(r1.error!, /引用其他任务的阶段/)
  const r2 = addUploadToTaskText(text, 'D:/work/a.txt', 9)
  assert.equal(r2.ok, false)
})

test('加入部署任务：所有阶段都是引用 → 报错提示去被引用任务里加', () => {
  const text = JSON.stringify({ name: '流水线', stages: [{ task: '备份 A' }, { task: '切换 B' }] })
  const r = addUploadToTaskText(text, 'D:/work/a.txt')
  assert.equal(r.ok, false)
  assert.match(r.error!, /全是引用其他任务/)
})

test('加入部署任务：任务文件 stages 有错 / JSON 语法错 → 报错不硬改', () => {
  const r1 = addUploadToTaskText('{ "name": "x", "stages": [{ "name": "A", "scripts": ["typo"] }] }', 'D:/work/a.txt')
  assert.equal(r1.ok, false)
  assert.match(r1.error!, /stages 写错了/)
  const r2 = addUploadToTaskText('{ "name": "x", ', 'D:/work/a.txt')
  assert.equal(r2.ok, false)
  assert.match(r2.error!, /语法错误/)
})

// ── 共享目录（0.4.23：扩展/桌面/CLI 共用 ~/.bastionshell/deploy-tasks） ─────────────

test('新建任务写到共享目录，不再写扩展 globalStorage/tasks', () => {
  resetTasksDir()
  const uri = createDeployTask(ctxStub(), '生产')
  assert.equal(path.dirname(uri.fsPath), tasksDir, '任务应落在 ~/.bastionshell/deploy-tasks')
  assert.ok(uri.fsPath.startsWith(cfgPath(home, '')), '共享目录在 ~/.bastionshell 下')
  assert.equal(fs.existsSync(oldExtTasksDir), false, '不该再写旧的扩展目录')
})

test('迁移：旧扩展目录 globalStorage/tasks → 共享目录（非破坏复制；旧文件保留）', () => {
  resetTasksDir()
  fs.mkdirSync(oldExtTasksDir, { recursive: true })
  fs.writeFileSync(path.join(oldExtTasksDir, 'old1.jsonc'), JSON.stringify({ name: '旧扩展任务', profile: 'p', hosts: ['h'], script: ['x'] }), 'utf8')
  const tasks = listDeployTasks(ctxStub())
  assert.equal(tasks.length, 1, '旧扩展目录里的任务应出现在列表里')
  assert.equal(tasks[0].name, '旧扩展任务')
  assert.equal(fs.existsSync(path.join(tasksDir, 'old1.jsonc')), true, '应复制到共享目录')
  assert.equal(fs.existsSync(path.join(oldExtTasksDir, 'old1.jsonc')), true, '旧文件保留（非破坏）')
  assert.equal(tasks[0].uri.fsPath, path.join(tasksDir, 'old1.jsonc'), 'uri 指向共享目录里的那份')
})

test('迁移：共享目录已有任务时不再从旧目录复制（避免把已删的旧任务又倒回来）', () => {
  resetTasksDir()
  createDeployTask(ctxStub()) // 共享目录已有 1 个
  fs.mkdirSync(oldExtTasksDir, { recursive: true })
  fs.writeFileSync(path.join(oldExtTasksDir, 'stale.jsonc'), JSON.stringify({ name: '旧残留', profile: 'p', hosts: ['h'] }), 'utf8')
  const names = listDeployTasks(ctxStub()).map((t) => t.name)
  assert.equal(names.includes('旧残留'), false, '共享目录非空 → 不做旧目录复制')
})

test('迁移：旧扩展目录里的 .json 也会被复制，再由 migrateTaskFiles 转成 .jsonc', () => {
  resetTasksDir()
  fs.mkdirSync(oldExtTasksDir, { recursive: true })
  fs.writeFileSync(path.join(oldExtTasksDir, 'oldjson.json'), JSON.stringify({ name: '旧JSON', profile: 'p', hosts: ['h'], userChoice: '' }), 'utf8')
  migrateTaskFiles(ctxStub())
  assert.equal(fs.existsSync(path.join(tasksDir, 'oldjson.json')), false, '共享目录里的 .json 应已迁成 .jsonc')
  assert.equal(fs.existsSync(path.join(tasksDir, 'oldjson.jsonc')), true)
  const t = listDeployTasks(ctxStub()).find((x) => x.name === '旧JSON')!
  assert.equal(t.userChoice, '', '空串 userChoice 保留')
})

// ── 共享任务辅助（CLI/桌面复用；0.4.23） ──────────────────────────────────────

test('checkTaskJsonSyntax：合法 JSONC 返回 undefined；语法错给可读提示', () => {
  assert.equal(checkTaskJsonSyntax('{ "name": "x", // 注释\n "profile": "p" }'), undefined)
  const err = checkTaskJsonSyntax('{ "name": "x", ')
  assert.ok(err && /JSON 语法错误/.test(err), err)
})

test('validateTaskId / uniqueTaskId：合法文件名；中文保留；重名自动加后缀', () => {
  assert.equal(validateTaskId('deploy-a_1'), true)
  assert.equal(validateTaskId('换主库'), true)
  assert.equal(validateTaskId('a/b'), false)
  assert.equal(validateTaskId('..'), false)
  assert.equal(validateTaskId(''), false)
  resetTasksDir()
  const id1 = uniqueTaskId('换主库：A → B')
  assert.equal(validateTaskId(id1), true, id1)
  assert.match(id1, /换主库-A-B/, id1)
  writeStagedTask(id1, { name: 'x', profile: 'p', script: ['a'] })
  const id2 = uniqueTaskId('换主库：A → B')
  assert.notEqual(id2, id1, '重名要自动加后缀，不能覆盖已有任务')
  assert.equal(validateTaskId(id2), true)
})

test('writeTaskText / readTaskById / deleteTaskFile：CLI/桌面保存→按 id 读回→删除', () => {
  resetTasksDir()
  const id = 'cli-saved'
  const text = `${DEPLOY_TASK_HEADER}\n${JSON.stringify({ name: 'CLI 建的', profile: 'p', stages: [{ name: 'A', profile: 'p', script: ['x'] }] }, null, 2)}\n`
  const p = path.join(tasksDir, `${id}${TASK_EXT}`)
  writeTaskText(p, text)
  const t = readTaskById(id)
  assert.ok(t, '按 id 应能读回')
  assert.equal(t!.name, 'CLI 建的')
  assert.equal(t!.path, p)
  assert.equal(t!.stages!.length, 1)
  assert.equal(readTaskById('不存在的id'), undefined)
  deleteTaskFile(p)
  assert.equal(fs.existsSync(p), false)
  assert.equal(readTaskById(id), undefined)
})
