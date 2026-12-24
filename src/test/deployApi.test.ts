// `/api/deploy/*` 路由 + DeployService 单测（不连真机）：
//   - 起一个真实临时 HTTP 服务（createDeployHandler + DeployService），用 fetch 调接口；
//   - 共享目录用 BASTIONSHELL_SHARED_DIR 指向临时目录（不碰真实 ~/.bastionshell）；
//   - 执行器用注入的假 runPrepared（真实执行由 deployEngine.test.ts + e2e 覆盖），
//     报告落盘/任务 CRUD/校验/高危/单飞/停止/重跑/最近报告走真实代码。
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DeployService, type DeployCtxLike, type RunPreparedArgs, type RunPreparedFn } from '../cli/deployService'
import { createDeployHandler, handleDeployRoute } from '../cli/deployRoutes'
import { buildDangerRules } from '../core/danger'
import { sharedDeployReportsDir, sharedDeployTasksDir } from '../core/deployStore'
import type { DeployRun, HostResult } from '../core/deployReport'
import type { EngineProfile } from '../engine/profiles'

const PROFILES: EngineProfile[] = [
  { name: 'A', host: '10.0.0.1', port: 22, username: 'root', authMethod: 'password', mode: 'direct' },
  { name: 'B', host: '10.0.0.2', port: 22, username: 'root', authMethod: 'password', mode: 'direct' },
  { name: 'Bast', host: 'bastion.example', port: 22, username: 'ops', authMethod: 'password', mode: 'bastion' }
]

let tmp = ''
let prevEnv: string | undefined

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-deploy-api-'))
  prevEnv = process.env.BASTIONSHELL_SHARED_DIR
  process.env.BASTIONSHELL_SHARED_DIR = tmp
})

after(() => {
  if (prevEnv === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
  else process.env.BASTIONSHELL_SHARED_DIR = prevEnv
  fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
  // 每个用例独立的共享任务/报告目录
  fs.rmSync(sharedDeployTasksDir(), { recursive: true, force: true })
  fs.rmSync(sharedDeployReportsDir(), { recursive: true, force: true })
})

// ───────────────────────── 夹具 ─────────────────────────

function makeCtx(over: Partial<DeployCtxLike> = {}): DeployCtxLike {
  return { profiles: PROFILES, secrets: async () => '', log: () => undefined, ...over }
}

interface Harness {
  base: string
  service: DeployService
  close: () => Promise<void>
}

async function startHarness(service?: DeployService, ctxOver: Partial<DeployCtxLike> = {}): Promise<Harness> {
  const ctx = makeCtx(ctxOver)
  const svc = service ?? new DeployService()
  const handler = createDeployHandler(svc)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handler(req, res, url, ctx as never)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  return {
    base: `http://127.0.0.1:${addr.port}`,
    service: svc,
    close: () => new Promise<void>((r) => server.close(() => r()))
  }
}

/** 直接对 harness 发 HTTP 请求（HTTP 状态 + 解析后的 JSON） */
async function api(
  h: Harness,
  method: string,
  p: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(h.base + p, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  let json: Record<string, any>
  try {
    json = JSON.parse(text) as Record<string, any>
  } catch {
    json = { _raw: text }
  }
  return { status: res.status, json }
}

const textOf = (obj: unknown): string => `${JSON.stringify(obj, null, 2)}\n`

async function saveTask(h: Harness, obj: Record<string, unknown>, id?: string): Promise<{ status: number; json: Record<string, any> }> {
  return api(h, 'POST', '/api/deploy/task', id === undefined ? { text: textOf(obj) } : { id, text: textOf(obj) })
}

async function waitFinished(h: Harness, timeoutMs = 4000): Promise<Record<string, any>> {
  const t0 = Date.now()
  for (;;) {
    const r = await api(h, 'GET', '/api/deploy/status')
    assert.equal(r.status, 200)
    if (r.json.running === null && r.json.finished) return r.json
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待部署结束超时：${JSON.stringify(r.json)}`)
    await new Promise((rr) => setTimeout(rr, 8))
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function hr(over: Partial<HostResult> & { host: string }): HostResult {
  return {
    ok: true,
    ms: 100,
    steps: [{ label: '脚本', command: 'echo hi', output: 'hi', captured: true, exitCode: 0, ms: 30 }],
    ...over
  }
}

function singleRun(name: string, host = '10.0.0.1', ok = true): DeployRun {
  return {
    task: { name, profileId: 'A', uploads: [], userChoice: '1' },
    results: [hr({ host, ok, ...(ok ? {} : { error: '命令退出码非 0（1）：false' }) })],
    ms: 300
  }
}

function runWithStages(
  name: string,
  stages: Array<{ name: string; profileId: string; direct?: boolean; uploads?: string[] }>,
  results: HostResult[]
): DeployRun {
  return {
    task: { name, profileId: '', uploads: [], userChoice: '1' },
    results,
    ms: 500,
    stages: stages.map((s) => ({ direct: true, ...s }))
  }
}

// ───────────────────────── 模板 ─────────────────────────

test('GET /api/deploy/template：带说明头 + 模板 JSON（profile 传入/缺省都工作）', async () => {
  const h = await startHarness()
  try {
    const r = await api(h, 'GET', '/api/deploy/template?profile=B')
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    const text = r.json.text as string
    assert.match(text, /BastionShell 部署任务/, '应带 DEPLOY_TASK_HEADER 中文说明头')
    assert.match(text, /"name": "新任务"/)
    assert.match(text, /"profile": "B"/)
    assert.match(text, /"preCommand": \[\n\s+"cd \/tmp"\n\s+\]|"preCommand": \[\s*"cd \/tmp"\s*\]/)
    // 模板能直接 POST 回来（文本级编辑后保存）
    const saved = await api(h, 'POST', '/api/deploy/task', { text })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.id, '新任务')
    // 不传 profile（T4 的 shim 在空 profile 时不带 query）
    const r2 = await api(h, 'GET', '/api/deploy/template')
    assert.equal(r2.status, 200)
    assert.match(r2.json.text as string, /"profile": ""/)
  } finally {
    await h.close()
  }
})

// ───────────────────────── 任务 CRUD ─────────────────────────

test('任务 CRUD：POST 保存（无 id → 由 name 生成）→ GET 列表/详情 → DELETE', async () => {
  const h = await startHarness()
  try {
    const saved = await saveTask(h, {
      name: '单阶段任务',
      profile: 'A',
      hosts: [],
      uploads: [],
      preCommand: [],
      script: ['echo hi'],
      userChoice: '1'
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.id, '单阶段任务')
    assert.equal(saved.json.path, path.join(sharedDeployTasksDir(), '单阶段任务.jsonc'))
    assert.equal(saved.json.plan.staged, false)
    assert.equal(saved.json.plan.stages.length, 1)
    assert.deepEqual(saved.json.errors, [])
    assert.deepEqual(saved.json.warnings, [])
    assert.ok(fs.existsSync(saved.json.path as string), '任务文件应已落盘到共享目录')

    // 列表：字段完整
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.equal(list.status, 200)
    assert.equal(list.json.ok, true)
    assert.equal(list.json.running, null)
    assert.equal(list.json.lastReport, null)
    assert.equal(list.json.tasks.length, 1)
    const t = list.json.tasks[0]
    assert.equal(t.id, '单阶段任务')
    assert.equal(t.name, '单阶段任务')
    assert.equal(t.staged, false)
    assert.equal(t.running, false)
    assert.equal(t.path, saved.json.path)
    assert.deepEqual(t.profileIds, ['A'])
    assert.deepEqual(t.targets, ['10.0.0.1'], '直连档案目标机 = 档案 host')
    assert.equal(t.targetCount, 1)
    assert.deepEqual(t.stages, [{ no: 1, name: '单阶段任务', profileId: 'A', hosts: [] }])
    assert.deepEqual(t.errors, [])

    // 详情
    const got = await api(h, 'GET', `/api/deploy/task?id=${encodeURIComponent('单阶段任务')}`)
    assert.equal(got.status, 200)
    assert.equal(got.json.id, '单阶段任务')
    assert.equal(got.json.path, saved.json.path)
    assert.match(got.json.text as string, /"name": "单阶段任务"/)
    assert.equal(got.json.plan.staged, false)
    assert.equal(got.json.plan.stages[0].profileId, 'A')
    assert.equal(got.json.plan.stages[0].script[0], 'echo hi')
    assert.deepEqual(got.json.plan.referenced, [])

    // 404
    const miss = await api(h, 'GET', '/api/deploy/task?id=nope')
    assert.equal(miss.status, 404)
    assert.equal(miss.json.ok, false)
    assert.match(miss.json.error as string, /找不到任务「nope」/)
    const badId = await api(h, 'GET', '/api/deploy/task?id=' + encodeURIComponent('../x'))
    assert.equal(badId.status, 404)

    // 删除
    const del = await api(h, 'DELETE', `/api/deploy/task?id=${encodeURIComponent('单阶段任务')}`)
    assert.equal(del.status, 200)
    assert.equal(del.json.ok, true)
    assert.equal(fs.existsSync(saved.json.path as string), false)
    const after = await api(h, 'GET', '/api/deploy/tasks')
    assert.equal(after.json.tasks.length, 0)
    const del2 = await api(h, 'DELETE', '/api/deploy/task?id=nope')
    assert.equal(del2.status, 404)
  } finally {
    await h.close()
  }
})

test('POST /api/deploy/task：显式 id 保存/覆盖；id 不合法 400 不写；JSONC 语法错 400 不写', async () => {
  const h = await startHarness()
  try {
    const r1 = await saveTask(h, { name: '任意名', profile: 'A', script: ['echo 1'] }, 'my-task')
    assert.equal(r1.status, 200)
    assert.equal(r1.json.id, 'my-task')
    assert.equal(r1.json.path, path.join(sharedDeployTasksDir(), 'my-task.jsonc'))
    // 同 id 再保存 = 覆盖（不是新建）
    const r2 = await saveTask(h, { name: '任意名', profile: 'A', script: ['echo 2'] }, 'my-task')
    assert.equal(r2.status, 200)
    assert.equal(r2.json.plan.stages[0].script[0], 'echo 2')
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.equal(list.json.tasks.length, 1, '覆盖不应产生新任务')
    const got = await api(h, 'GET', '/api/deploy/task?id=my-task')
    assert.equal(got.json.plan.stages[0].script[0], 'echo 2')

    // id 不合法 → 400，不写文件
    for (const bad of ['../evil', 'a/b', 'a.b', 'a b', '']) {
      if (bad === '') continue
      const r = await api(h, 'POST', '/api/deploy/task', { id: bad, text: textOf({ name: 'x', profile: 'A', script: ['echo'] }) })
      assert.equal(r.status, 400, `id=${JSON.stringify(bad)} 应 400`)
      assert.equal(r.json.ok, false)
      assert.match(r.json.error as string, /任务 id 不合法/)
    }
    assert.equal((await api(h, 'GET', '/api/deploy/tasks')).json.tasks.length, 1, '非法 id 不该写文件')

    // JSONC 语法错 → 400，不写
    const before = fs.readdirSync(sharedDeployTasksDir()).sort()
    const syn = await api(h, 'POST', '/api/deploy/task', { id: 'broken', text: '{ "name": "x", "profile": "A", ' })
    assert.equal(syn.status, 400)
    assert.equal(syn.json.ok, false)
    assert.match(syn.json.error as string, /JSON 语法错误/)
    assert.match(syn.json.error as string, /未保存/)
    assert.deepEqual(fs.readdirSync(sharedDeployTasksDir()).sort(), before, '语法错不写文件')
    // text 缺失 / 空
    assert.equal((await api(h, 'POST', '/api/deploy/task', {})).status, 400)
    assert.equal((await api(h, 'POST', '/api/deploy/task', { text: '   ' })).status, 400)
  } finally {
    await h.close()
  }
})

test('POST /api/deploy/task：语义错（档案不存在 / 堡垒机无 hosts / 未知阶段字段）照写并在 plan.errors 返回', async () => {
  const h = await startHarness()
  try {
    const r = await saveTask(h, { name: '坏档案', profile: 'Nope', script: ['echo hi'] })
    assert.equal(r.status, 200, '语义错也要保存（由 UI 展示错误）')
    assert.equal(r.json.ok, true)
    assert.ok(fs.existsSync(r.json.path as string))
    assert.ok((r.json.errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))
    assert.ok((r.json.plan.errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.ok((list.json.tasks[0].errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))

    const r2 = await saveTask(h, { name: '堡垒机空目标', profile: 'Bast', hosts: [], script: ['echo hi'] })
    assert.equal(r2.status, 200)
    assert.ok((r2.json.errors as string[]).some((e) => /没有目标机/.test(e)))

    const r3 = await saveTask(h, {
      name: '未知字段',
      profile: 'A',
      stages: [{ name: '一', profile: 'A', bogus: 1, script: ['echo'] }]
    })
    assert.equal(r3.status, 200)
    assert.ok((r3.json.errors as string[]).some((e) => /未知字段「bogus」/.test(e)))
  } finally {
    await h.close()
  }
})

test('多阶段 + 引用任务：plan 展开、fromTask、referenced、循环引用报错', async () => {
  const h = await startHarness()
  try {
    const b = await saveTask(h, { name: '备份B', profile: 'A', script: ['echo b'] })
    assert.equal(b.status, 200)
    const bId = b.json.id as string
    const a = await saveTask(h, {
      name: '主任务',
      profile: '',
      stages: [
        { name: '准备', profile: 'A', script: ['echo a'] },
        { task: '备份B' }
      ]
    })
    assert.equal(a.status, 200)
    assert.equal(a.json.plan.staged, true)
    assert.equal(a.json.plan.stages.length, 2)
    assert.equal(a.json.plan.stages[0].name, '准备')
    assert.equal(a.json.plan.stages[1].name, '备份B')
    assert.equal(a.json.plan.stages[1].sourceTaskName, '备份B')
    assert.deepEqual(a.json.plan.referenced, [{ id: bId, name: '备份B' }])

    const list = await api(h, 'GET', '/api/deploy/tasks')
    const main = list.json.tasks.find((t: any) => t.id === a.json.id)
    assert.equal(main.staged, true)
    assert.deepEqual(main.stages.map((s: any) => [s.no, s.name, s.profileId, s.fromTask]), [
      [1, '准备', 'A', undefined],
      [2, '备份B', 'A', '备份B']
    ])
    assert.deepEqual(main.profileIds, ['A'])
    assert.deepEqual(main.targets, ['10.0.0.1'])

    // 引用不存在的任务 → 保存照写，errors 报出来
    const missing = await saveTask(h, { name: '缺引用', profile: '', stages: [{ task: '不存在' }] })
    assert.equal(missing.status, 200)
    assert.ok((missing.json.errors as string[]).some((e) => /找不到被引用的任务「不存在」/.test(e)))

    // 循环引用
    await saveTask(h, { name: '环X', profile: '', stages: [{ task: '环Y' }] }, 'x')
    await saveTask(h, { name: '环Y', profile: '', stages: [{ task: 'x' }] }, 'y')
    const x = await api(h, 'GET', '/api/deploy/task?id=x')
    assert.ok((x.json.errors as string[]).some((e) => /循环引用/.test(e)), `应报循环引用：${JSON.stringify(x.json.errors)}`)
  } finally {
    await h.close()
  }
})

// ───────────────────────── 运行校验 / 高危确认 ─────────────────────────

test('POST /api/deploy/run：校验失败 → 400 {ok:false, errors:[...]}，不启动', async () => {
  const h = await startHarness(
    new DeployService({
      runPrepared: async () => {
        throw new Error('不该走到执行器')
      }
    })
  )
  try {
    // 空 ids / 缺 ids
    for (const body of [{}, { ids: [] }, { ids: 'x' }, { ids: [1, 2] }]) {
      const r = await api(h, 'POST', '/api/deploy/run', body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.equal(r.json.ok, false)
      assert.ok(Array.isArray(r.json.errors) && r.json.errors.length > 0)
    }
    // 不存在的任务
    const r1 = await api(h, 'POST', '/api/deploy/run', { ids: ['nope'] })
    assert.equal(r1.status, 400)
    assert.ok((r1.json.errors as string[]).some((e) => /找不到任务「nope」/.test(e)))
    // 档案不存在
    await saveTask(h, { name: '坏档案', profile: 'Nope', script: ['echo hi'] })
    const r2 = await api(h, 'POST', '/api/deploy/run', { ids: ['坏档案'] })
    assert.equal(r2.status, 400)
    assert.ok((r2.json.errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))
    // 堡垒机缺目标机
    await saveTask(h, { name: '空目标', profile: 'Bast', hosts: [], script: ['echo hi'] })
    const r3 = await api(h, 'POST', '/api/deploy/run', { ids: ['空目标'] })
    assert.equal(r3.status, 400)
    assert.ok((r3.json.errors as string[]).some((e) => /没有目标机/.test(e)))
    // 多任务：错误带任务名前缀
    await saveTask(h, { name: '好任务', profile: 'A', script: ['echo ok'] })
    const r4 = await api(h, 'POST', '/api/deploy/run', { ids: ['好任务', '坏档案'] })
    assert.equal(r4.status, 400)
    assert.ok((r4.json.errors as string[]).some((e) => /^任务「坏档案」：/.test(e)))
    assert.ok((r4.json.errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))
    // 全都没启动
    const st = await api(h, 'GET', '/api/deploy/status')
    assert.equal(st.json.running, null)
    assert.equal(st.json.finished, undefined)
  } finally {
    await h.close()
  }
})

test('高危确认：旧任务 / staged 标签；无 confirm 或 confirm:false → 200 needConfirm 不启动；confirm:true 才启动', async () => {
  const calls: RunPreparedArgs[] = []
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => {
        calls.push(args)
        return { runs: [singleRun('重启服务')], stopped: false }
      }
    })
  )
  try {
    await saveTask(h, { name: '危险旧任务', profile: 'A', preCommand: ['echo pre'], script: ['reboot'] })
    for (const body of [{ ids: ['危险旧任务'] }, { ids: ['危险旧任务'], confirm: false }]) {
      const r = await api(h, 'POST', '/api/deploy/run', body)
      assert.equal(r.status, 200, '高危未确认是 200 + needConfirm（桌面按 res.needConfirm 判断）')
      assert.equal(r.json.ok, false)
      assert.equal(r.json.needConfirm, true)
      assert.equal(r.json.dangerous.length, 1)
      const d = r.json.dangerous[0]
      assert.equal(d.stage, 1)
      assert.equal(d.stageName, '危险旧任务')
      assert.equal(d.label, '执行脚本')
      assert.equal(d.hits[0].id, 'reboot')
      assert.equal(d.hits[0].why, '重启或关机')
      assert.equal(d.hits[0].matched, 'reboot')
      assert.match(d.detail, /重启或关机/)
    }
    assert.equal(calls.length, 0, '未确认时不能启动')
    assert.equal((await api(h, 'GET', '/api/deploy/status')).json.running, null)

    // confirm:true → 启动
    const ok = await api(h, 'POST', '/api/deploy/run', { ids: ['危险旧任务'], confirm: true })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.started, true)
    assert.deepEqual(ok.json.ids, ['危险旧任务'])
    const fin = await waitFinished(h)
    assert.equal(calls.length, 1)
    assert.equal(fin.finished.okCount, 1)

    // staged：按阶段列，标签带阶段名
    await saveTask(h, {
      name: '危险多阶段',
      profile: 'A',
      stages: [
        { name: '准备', profile: 'A', script: ['echo ok'] },
        { name: '重启', profile: 'A', preCommand: ['reboot'], script: ['rm -rf /'] }
      ]
    })
    const r2 = await api(h, 'POST', '/api/deploy/run', { ids: ['危险多阶段'] })
    assert.equal(r2.status, 200)
    assert.equal(r2.json.needConfirm, true)
    assert.equal(r2.json.dangerous.length, 2)
    assert.deepEqual(r2.json.dangerous.map((d: any) => [d.stage, d.stageName, d.label]), [
      [2, '重启', '阶段 2「重启」· 前置命令'],
      [2, '重启', '阶段 2「重启」· 脚本']
    ])
    assert.deepEqual(r2.json.dangerous.map((d: any) => d.hits[0].id), ['reboot', 'rm-root'])
  } finally {
    await h.close()
  }
})

test('高危规则可注入：空规则 → 直接启动；自定义规则命中 → needConfirm', async () => {
  const calls: string[] = []
  const mk = (rules: ReturnType<typeof buildDangerRules>) =>
    new DeployService({
      dangerRules: () => rules,
      runPrepared: async () => {
        calls.push('run')
        return { runs: [singleRun('自定义')], stopped: false }
      }
    })
  const h1 = await startHarness(mk([]))
  try {
    await saveTask(h1, { name: '危险旧任务', profile: 'A', script: ['reboot'] })
    const r = await api(h1, 'POST', '/api/deploy/run', { ids: ['危险旧任务'] })
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    assert.equal(r.json.started, true)
    await waitFinished(h1)
    assert.deepEqual(calls, ['run'])
  } finally {
    await h1.close()
  }
  const h2 = await startHarness(mk(buildDangerRules({ extra: [{ id: 'no-secret', why: '禁止打印密钥', pattern: 'echo\\s+secret' }] })))
  try {
    await saveTask(h2, { name: '自定义危险', profile: 'A', script: ['echo secret'] })
    const r = await api(h2, 'POST', '/api/deploy/run', { ids: ['自定义危险'] })
    assert.equal(r.json.needConfirm, true)
    assert.equal(r.json.dangerous[0].hits[0].id, 'no-secret')
    assert.equal(r.json.dangerous[0].label, '执行脚本')
  } finally {
    await h2.close()
  }
})

// ───────────────────────── 运行 / 报告 ─────────────────────────

test('运行单阶段任务：启动 → finished → 报告 md/sidecar/last.json → report/latest（desktop html）→ tasks.lastReport', async () => {
  let captured: RunPreparedArgs | undefined
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => {
        captured = args
        return { runs: [singleRun('单阶段任务', '10.0.0.1', true)], stopped: false }
      }
    })
  )
  try {
    const saved = await saveTask(h, { name: '单阶段任务', profile: 'A', script: ['echo hi'] })
    const taskPath = saved.json.path as string
    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['单阶段任务'] })
    assert.equal(run.status, 200)
    assert.equal(run.json.ok, true)
    assert.equal(run.json.started, true)
    assert.deepEqual(run.json.ids, ['单阶段任务'])
    const fin = await waitFinished(h)
    assert.equal(fin.ok, true)
    assert.equal(fin.running, null)
    const f = fin.finished
    assert.equal(f.stopped, false)
    assert.equal(f.okCount, 1)
    assert.equal(f.total, 1)
    assert.equal(f.unit, '台', '旧单阶段任务按「台」')
    assert.equal(f.taskName, '单阶段任务')
    assert.deepEqual(f.ids, ['单阶段任务'])
    assert.equal(typeof f.at, 'number')
    assert.equal(f.error, undefined)
    // 执行器入参：解析后的 prepared / metas / onlyHosts 空
    assert.equal(captured?.prepared.length, 1)
    assert.equal(captured?.prepared[0].plan.staged, false)
    assert.deepEqual(captured?.prepared[0].resolved[0].targets, ['10.0.0.1'])
    assert.deepEqual(captured?.metas, [{ id: '单阶段任务', name: '单阶段任务', path: taskPath }])
    assert.equal(captured?.onlyHosts, undefined)
    assert.equal(typeof captured?.isAborted, 'function')

    // 报告文件
    const reports = sharedDeployReportsDir()
    assert.ok(fs.existsSync(path.join(reports, 'last.json')), '应写 last.json')
    const ptr = JSON.parse(fs.readFileSync(path.join(reports, 'last.json'), 'utf8'))
    assert.equal(ptr.name, '单阶段任务')
    assert.equal(ptr.okCount, 1)
    assert.equal(ptr.total, 1)
    assert.equal(ptr.unit, '台')
    assert.equal(typeof ptr.at, 'number')
    assert.ok(path.isAbsolute(ptr.md), 'last.json 的 md 用绝对路径')
    assert.ok(path.isAbsolute(ptr.json))
    assert.match(path.basename(ptr.md as string), /^deploy-单阶段任务-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.md$/)
    assert.equal(ptr.json, ptr.md.replace(/\.md$/, '.json'))
    const md = fs.readFileSync(ptr.md as string, 'utf8')
    assert.match(md, /^# 部署报告/)
    assert.match(md, /1\/1 台成功/)
    assert.match(md, /### 10\.0\.0\.1 · ✅ 成功/)
    assert.match(md, /hi/)
    const sidecar = JSON.parse(fs.readFileSync(ptr.json as string, 'utf8'))
    assert.equal(sidecar.name, '单阶段任务')
    assert.equal(sidecar.taskName, '单阶段任务')
    assert.equal(sidecar.okCount, 1)
    assert.equal(sidecar.total, 1)
    assert.equal(sidecar.taskUri, pathToFileURL(taskPath).href, '单任务报告 sidecar.taskUri = 任务文件 file:/// URI')
    assert.equal(sidecar.hosts[0].host, '10.0.0.1')
    assert.equal(sidecar.hosts[0].ok, true)
    assert.equal(sidecar.hosts[0].steps[0].command, 'echo hi')
    assert.equal(sidecar.hosts[0].steps[0].output, 'hi')

    // report/latest：view + markdown + desktop html + taskUri
    const latest = await api(h, 'GET', '/api/deploy/report/latest')
    assert.equal(latest.status, 200)
    assert.equal(latest.json.ok, true)
    assert.equal(latest.json.name, '单阶段任务')
    assert.equal(latest.json.okCount, 1)
    assert.equal(latest.json.total, 1)
    assert.equal(latest.json.unit, '台')
    assert.equal(latest.json.at, ptr.at)
    assert.equal(latest.json.mdPath, ptr.md)
    assert.equal(latest.json.jsonPath, ptr.json)
    assert.equal(latest.json.taskUri, pathToFileURL(taskPath).href)
    assert.equal(latest.json.markdown, md)
    assert.equal(latest.json.view.hosts[0].host, '10.0.0.1')
    const html = latest.json.html as string
    assert.match(html, /^<!DOCTYPE html>/)
    assert.match(html, /window\.parent\.postMessage/)
    assert.match(html, /bastion-deploy-report/)
    assert.match(html, /const DESKTOP = true/)
    assert.doesNotMatch(html, /acquireVsCodeApi/, 'desktop 模式不该调用 acquireVsCodeApi')
    assert.match(html, /data-rerun=/, '保留「重跑这台」按钮')
    assert.match(html, /const DESKTOP = true/, 'desktop 模式走 postMessage 分支（AI/Markdown 按钮在渲染时被省略）')
    assert.match(html, /body \{ background: #1e1e1e; color: #d4d4d4; \}/, 'desktop 模式自带深色兜底 CSS')

    // tasks.lastReport
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.deepEqual(list.json.lastReport, {
      name: '单阶段任务',
      okCount: 1,
      total: 1,
      unit: '台',
      at: ptr.at,
      mdPath: ptr.md
    })
  } finally {
    await h.close()
  }
})

test('运行多阶段任务：阶段信息进报告（「项」）、stages 进 run；报告按阶段分节', async () => {
  const h = await startHarness(
    new DeployService({
      runPrepared: async () => ({
        runs: [
          runWithStages(
            '多阶段任务',
            [
              { name: 'A 上准备', profileId: 'A' },
              { name: 'B 上切换', profileId: 'B' }
            ],
            [
              hr({ host: '10.0.0.1', stageIndex: 0, profileId: 'A' }),
              hr({ host: '10.0.0.2', stageIndex: 1, profileId: 'B', ok: false, error: '命令退出码非 0（1）：false' })
            ]
          )
        ],
        stopped: false
      })
    })
  )
  try {
    await saveTask(h, {
      name: '多阶段任务',
      profile: '',
      stages: [
        { name: 'A 上准备', profile: 'A', script: ['echo a'] },
        { name: 'B 上切换', profile: 'B', script: ['false'] }
      ]
    })
    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['多阶段任务'] })
    assert.equal(run.status, 200)
    const fin = await waitFinished(h)
    assert.equal(fin.finished.unit, '项')
    assert.equal(fin.finished.okCount, 1)
    assert.equal(fin.finished.total, 2)
    const latest = await api(h, 'GET', '/api/deploy/report/latest')
    assert.equal(latest.status, 200)
    assert.equal(latest.json.unit, '项')
    const md = latest.json.markdown as string
    assert.match(md, /1\/2 项成功\*\*，1 项失败/)
    assert.match(md, /### 阶段 1\/2：A 上准备（档案 `A` · 直连）/)
    assert.match(md, /### 阶段 2\/2：B 上切换（档案 `B` · 直连）/)
    assert.match(md, /未执行|命令退出码非 0（1）：false/)
    // view 里阶段信息
    const hosts = latest.json.view.hosts as any[]
    const failed = hosts.find((x) => x.host === '10.0.0.2')
    assert.equal(failed.stageNo, 2)
    assert.equal(failed.stageName, 'B 上切换')
    assert.equal(failed.stageCount, 2)
    assert.equal(failed.ok, false)
    assert.match(latest.json.taskUri as string, /^file:\/\/\//)
  } finally {
    await h.close()
  }
})

test('批量运行两个任务：合并报告（batch、unit 项、无 taskUri）；finished.ids 两个', async () => {
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => ({
        runs: args.prepared.map((p, i) =>
          i === 0
            ? singleRun('任务甲', '10.0.0.1', true)
            : runWithStages(
                '任务乙',
                [{ name: '乙阶段', profileId: 'B' }],
                [hr({ host: '10.0.0.2', stageIndex: 0, profileId: 'B' })]
              )
        ),
        stopped: false
      })
    })
  )
  try {
    await saveTask(h, { name: '任务甲', profile: 'A', script: ['echo a'] })
    await saveTask(h, {
      name: '任务乙',
      profile: '',
      stages: [{ name: '乙阶段', profile: 'B', script: ['echo b'] }]
    })
    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['任务甲', '任务乙'] })
    assert.equal(run.status, 200)
    assert.deepEqual(run.json.ids, ['任务甲', '任务乙'])
    const fin = await waitFinished(h)
    assert.deepEqual(fin.finished.ids, ['任务甲', '任务乙'])
    assert.equal(fin.finished.taskName, '任务甲、任务乙')
    assert.equal(fin.finished.okCount, 2)
    assert.equal(fin.finished.total, 2)
    assert.equal(fin.finished.unit, '项', '有 staged run → 合并报告按「项」')
    const reports = sharedDeployReportsDir()
    const ptr = JSON.parse(fs.readFileSync(path.join(reports, 'last.json'), 'utf8'))
    assert.match(path.basename(ptr.md as string), /^deploy-batch-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.md$/)
    assert.equal(ptr.name, '任务甲、任务乙')
    const md = fs.readFileSync(ptr.md as string, 'utf8')
    assert.match(md, /- 任务数：2/)
    assert.match(md, /## 任务甲（1\/1 成功/)
    assert.match(md, /## 任务乙（1\/1 成功/)
    assert.match(md, /### 阶段 1\/1：乙阶段/)
    const sidecar = JSON.parse(fs.readFileSync(ptr.json as string, 'utf8'))
    assert.equal(sidecar.taskUri, undefined, '批量报告没有单一任务文件 → 不支持 rerun')
    const latest = await api(h, 'GET', '/api/deploy/report/latest')
    assert.equal(latest.json.taskUri, undefined)
    assert.equal(latest.json.view.taskName, '批量任务')
  } finally {
    await h.close()
  }
})

test('运行异常（执行器抛错 / 报告写失败）：finished.error 如实写、running 仍清空、状态可继续轮询', async () => {
  // 1) 执行器抛错
  const h1 = await startHarness(
    new DeployService({
      runPrepared: async () => {
        throw new Error('执行器炸了')
      }
    })
  )
  try {
    await saveTask(h1, { name: '会炸', profile: 'A', script: ['echo hi'] })
    await api(h1, 'POST', '/api/deploy/run', { ids: ['会炸'] })
    const fin = await waitFinished(h1)
    assert.equal(fin.running, null)
    assert.match(fin.finished.error as string, /执行器炸了/)
    assert.equal(fin.finished.okCount, 0)
    assert.equal(fin.finished.total, 0)
    // 没有 run 结果 → 不写报告
    assert.equal(fs.existsSync(path.join(sharedDeployReportsDir(), 'last.json')), false)
    assert.equal((await api(h1, 'GET', '/api/deploy/report/latest')).status, 404)
    // 下次还能跑
    const again = await api(h1, 'POST', '/api/deploy/run', { ids: ['会炸'] })
    assert.equal(again.status, 200)
    await waitFinished(h1)
  } finally {
    await h1.close()
  }

  // 2) 报告写失败（把报告目录指到一个普通文件上）
  fs.rmSync(sharedDeployReportsDir(), { recursive: true, force: true })
  const blocker = path.join(tmp, 'reports-is-a-file')
  fs.writeFileSync(blocker, 'x', 'utf8')
  const h2 = await startHarness(
    new DeployService({
      reportsDir: blocker,
      runPrepared: async () => ({ runs: [singleRun('写报告失败')], stopped: false })
    })
  )
  try {
    await saveTask(h2, { name: '写报告失败', profile: 'A', script: ['echo hi'] })
    await api(h2, 'POST', '/api/deploy/run', { ids: ['写报告失败'] })
    const fin = await waitFinished(h2)
    assert.equal(fin.running, null)
    assert.match(fin.finished.error as string, /写部署报告失败/)
    assert.equal(fin.finished.okCount, 1, '报告失败不影响执行结果计数')
    assert.equal(fin.finished.total, 1)
  } finally {
    await h2.close()
    fs.rmSync(blocker, { force: true })
  }
})

// ───────────────────────── 单飞 / 进度 / 停止 ─────────────────────────

test('单飞 / 进度 / 停止：运行中 409、任务标 running、stop 置 abort、结束后 finished.stopped；下次启动清 finished', async () => {
  const gate = deferred<void>()
  let runs = 0
  let secondCall: RunPreparedArgs | undefined
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => {
        runs += 1
        if (runs === 1) {
          // 报一次进度（第 2 阶段第 1 台 / 共 4 项），然后等停止信号
          args.onProgress({
            taskIndex: 0,
            taskId: '慢任务',
            taskName: '慢任务',
            stageNo: 2,
            stageCount: 3,
            stageName: '阶段二',
            currentHost: '10.0.0.9',
            done: 1,
            total: 4,
            ok: 1,
            failed: 0,
            skipped: 0,
            base: { done: 0, ok: 0, failed: 0, skipped: 0 },
            totalAll: 4
          })
          await gate.promise
          return {
            runs: [
              runWithStages(
                '慢任务',
                [
                  { name: '阶段一', profileId: 'A' },
                  { name: '阶段二', profileId: 'A' }
                ],
                [
                  hr({ host: '10.0.0.1', stageIndex: 0 }),
                  hr({ host: '10.0.0.9', stageIndex: 1, ok: false, skipped: true, error: '用户手动停止，未执行' })
                ]
              )
            ],
            stopped: true
          }
        }
        secondCall = args
        return { runs: [singleRun('慢任务')], stopped: false }
      }
    })
  )
  try {
    await saveTask(h, {
      name: '慢任务',
      profile: 'A',
      stages: [
        { name: '阶段一', profile: 'A', script: ['echo 1'] },
        { name: '阶段二', profile: 'A', script: ['echo 2'] }
      ]
    })
    await saveTask(h, { name: '另一个', profile: 'A', script: ['echo x'] })

    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['慢任务'] })
    assert.equal(run.status, 200)
    assert.equal(run.json.started, true)

    // 运行中：第二次 run → 409；stop 之前先看状态/进度
    const r2 = await api(h, 'POST', '/api/deploy/run', { ids: ['另一个'] })
    assert.equal(r2.status, 409)
    assert.equal(r2.json.ok, false)
    assert.match(r2.json.error as string, /已有部署任务在运行中/)

    // 等假执行器把进度写进 running（onProgress 是同步调用，应该立刻可见）
    let st = await api(h, 'GET', '/api/deploy/status')
    assert.equal(st.status, 200)
    assert.ok(st.json.running, '运行中 running 非空')
    assert.equal(st.json.finished, undefined, '运行中不该暴露上一轮 finished')
    const rg = st.json.running
    assert.equal(rg.taskId, '慢任务')
    assert.equal(rg.taskName, '慢任务')
    assert.equal(rg.stageNo, 2)
    assert.equal(rg.stageCount, 3)
    assert.equal(rg.stageName, '阶段二')
    assert.equal(rg.currentHost, '10.0.0.9')
    assert.equal(rg.done, 1)
    assert.equal(rg.total, 4)
    assert.equal(rg.ok, 1)
    assert.equal(rg.failed, 0)
    assert.equal(rg.skipped, 0)
    assert.deepEqual(rg.ids, ['慢任务'])
    assert.equal(typeof rg.startedAt, 'number')
    assert.equal(rg.stopping, false)

    // tasks 列表：运行中的标 running:true；另一个 false；顶层 running 非空
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.ok(list.json.running, '列表顶层带 running')
    const slow = list.json.tasks.find((t: any) => t.id === '慢任务')
    const other = list.json.tasks.find((t: any) => t.id === '另一个')
    assert.equal(slow.running, true)
    assert.equal(other.running, false)

    // 运行中删任务 → 409（运行中的）；删没在跑的任务 → 200
    const delRunning = await api(h, 'DELETE', `/api/deploy/task?id=${encodeURIComponent('慢任务')}`)
    assert.equal(delRunning.status, 409)
    assert.match(delRunning.json.error as string, /正在运行中，不能删除/)

    // stop：置 abort；运行中重复 stop 也 ok；running.stopping 变 true
    const stop = await api(h, 'POST', '/api/deploy/stop', {})
    assert.equal(stop.status, 200)
    assert.equal(stop.json.ok, true)
    assert.equal(stop.json.stopping, true)
    st = await api(h, 'GET', '/api/deploy/status')
    assert.equal(st.json.running.stopping, true)
    assert.equal(secondCall, undefined, '被 stop 前不该启动别的任务')

    // 放行假执行器（模拟「跑完当前这台后停」）
    gate.resolve()
    const fin = await waitFinished(h)
    assert.equal(fin.running, null)
    assert.equal(fin.finished.stopped, true)
    assert.equal(fin.finished.okCount, 1)
    assert.equal(fin.finished.total, 2)
    assert.equal(fin.finished.unit, '项')
    // 报告里如实写「未执行（已停止）」
    const latest = await api(h, 'GET', '/api/deploy/report/latest')
    assert.match(latest.json.markdown as string, /未执行（已停止）/)
    assert.equal(latest.json.unit, '项')

    // 结束后再次 stop → 409
    const stop2 = await api(h, 'POST', '/api/deploy/stop', {})
    assert.equal(stop2.status, 409)
    assert.equal(stop2.json.ok, false)

    // 再次启动：finished 清空；第二次执行器入参正常
    const run3 = await api(h, 'POST', '/api/deploy/run', { ids: ['慢任务'] })
    assert.equal(run3.status, 200)
    assert.equal(run3.json.started, true)
    const fin2 = await waitFinished(h)
    assert.equal(fin2.finished.stopped, false)
    assert.equal(fin2.finished.okCount, 1)
    assert.equal(fin2.finished.unit, '台')
    assert.ok(secondCall)
  } finally {
    await h.close()
  }
})

test('运行中的引用任务：也标 running、也不允许删除；停止信号共享（isAborted 同一个）', async () => {
  const gate = deferred<void>()
  let capturedAbort: (() => boolean) | undefined
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => {
        capturedAbort = args.isAborted
        await gate.promise
        return { runs: [], stopped: true }
      }
    })
  )
  try {
    await saveTask(h, { name: '子任务', profile: 'A', script: ['echo child'] })
    await saveTask(h, { name: '父任务', profile: '', stages: [{ name: '调子任务', task: '子任务' }] })
    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['父任务'] })
    assert.equal(run.json.started, true)
    const list = await api(h, 'GET', '/api/deploy/tasks')
    assert.equal(list.json.tasks.find((t: any) => t.id === '父任务').running, true)
    assert.equal(list.json.tasks.find((t: any) => t.id === '子任务').running, true, '被引用的任务也标运行中')
    const delChild = await api(h, 'DELETE', `/api/deploy/task?id=${encodeURIComponent('子任务')}`)
    assert.equal(delChild.status, 409)
    // 停止信号：stop 后 isAborted() 变 true（父任务/子任务共用同一份）
    assert.equal(capturedAbort?.(), false)
    await api(h, 'POST', '/api/deploy/stop', {})
    assert.equal(capturedAbort?.(), true)
    gate.resolve()
    const fin = await waitFinished(h)
    assert.equal(fin.running, null)
    assert.equal(fin.finished.stopped, true)
  } finally {
    await h.close()
  }
})

// ───────────────────────── 重跑（rerun） ─────────────────────────

test('rerun：按最近报告的 taskUri 重读任务文件，onlyHosts 只跑该主机所在阶段；报告更新可再次 rerun', async () => {
  const calls: RunPreparedArgs[] = []
  const h = await startHarness(
    new DeployService({
      runPrepared: async (args) => {
        calls.push(args)
        if (calls.length === 1) {
          return {
            runs: [
              runWithStages(
                '双阶段任务',
                [
                  { name: 'A阶段', profileId: 'A' },
                  { name: 'B阶段', profileId: 'B' }
                ],
                [
                  hr({ host: '10.0.0.1', stageIndex: 0, profileId: 'A' }),
                  hr({ host: '10.0.0.2', stageIndex: 1, profileId: 'B' })
                ]
              )
            ],
            stopped: false
          }
        }
        // 重跑：按入参的 resolved 生成结果（阶段号从 0 重排）
        const p = args.prepared[0]
        return {
          runs: [
            runWithStages(
              '双阶段任务',
              p.resolved.map((r) => ({ name: r.stage.name, profileId: r.profile.name })),
              p.resolved.flatMap((r, si) =>
                r.targets.map((host) => hr({ host, stageIndex: si, profileId: r.profile.name }))
              )
            )
          ],
          stopped: false
        }
      }
    })
  )
  try {
    const saved = await saveTask(h, {
      name: '双阶段任务',
      profile: '',
      stages: [
        { name: 'A阶段', profile: 'A', script: ['echo a'] },
        { name: 'B阶段', profile: 'B', script: ['reboot'] } // B 阶段有高危（重跑 A 阶段时不该弹）
      ]
    })
    const taskPath = saved.json.path as string
    // 首次运行（confirm:true 放行 B 阶段高危）
    const run = await api(h, 'POST', '/api/deploy/run', { ids: ['双阶段任务'], confirm: true })
    assert.equal(run.json.started, true)
    const fin1 = await waitFinished(h)
    assert.equal(fin1.finished.okCount, 2)
    const latest1 = await api(h, 'GET', '/api/deploy/report/latest')
    assert.equal(latest1.json.taskUri, pathToFileURL(taskPath).href)
    assert.equal(latest1.json.view.hosts.length, 2)

    // 重跑 B 主机（10.0.0.2）：先 needConfirm（只列 B 阶段的高危），confirm:true 后启动
    const need = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.2' })
    assert.equal(need.status, 200)
    assert.equal(need.json.ok, false)
    assert.equal(need.json.needConfirm, true)
    assert.equal(need.json.dangerous.length, 1)
    assert.equal(need.json.dangerous[0].stage, 2)
    assert.equal(need.json.dangerous[0].stageName, 'B阶段')
    assert.equal(need.json.dangerous[0].label, '阶段 2「B阶段」· 脚本')
    assert.equal(need.json.dangerous[0].hits[0].id, 'reboot')
    assert.equal(calls.length, 1, '未确认不启动')

    const rr = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.2', confirm: true })
    assert.equal(rr.status, 200)
    assert.equal(rr.json.ok, true)
    assert.equal(rr.json.started, true)
    assert.equal(rr.json.host, '10.0.0.2')
    assert.deepEqual(rr.json.ids, ['双阶段任务'])
    const fin2 = await waitFinished(h)
    assert.equal(fin2.finished.okCount, 1, '只重跑了一台主机')
    assert.equal(fin2.finished.total, 1)
    assert.equal(fin2.finished.unit, '项')
    assert.equal(calls.length, 2)
    const c2 = calls[1]
    assert.deepEqual(c2.onlyHosts, ['10.0.0.2'])
    assert.equal(c2.prepared[0].resolved.length, 1, '只保留含该主机的阶段')
    assert.equal(c2.prepared[0].resolved[0].stage.name, 'B阶段')
    assert.deepEqual(c2.prepared[0].resolved[0].targets, ['10.0.0.2'])
    assert.deepEqual(c2.metas, [{ id: saved.json.id, name: '双阶段任务', path: taskPath }])
    // 新报告：taskUri 仍指向任务文件；markdown 是这次重跑的结果（只 1 项）
    const latest2 = await api(h, 'GET', '/api/deploy/report/latest')
    assert.equal(latest2.json.taskUri, pathToFileURL(taskPath).href)
    assert.equal(latest2.json.total, 1)
    assert.equal(latest2.json.okCount, 1)
    assert.match(latest2.json.markdown as string, /阶段 1\/1：B阶段/)
    assert.match(latest2.json.markdown as string, /1\/1 项成功/)
    const ptr = JSON.parse(fs.readFileSync(path.join(sharedDeployReportsDir(), 'last.json'), 'utf8'))
    assert.ok(ptr.at >= (latest1.json.at as number))

    // 重跑 A 主机（10.0.0.1）：A 阶段没有高危 → 不弹确认，直接启动（只跑 A 阶段）
    const rrA = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(rrA.status, 200)
    assert.equal(rrA.json.ok, true, `不该 needConfirm：${JSON.stringify(rrA.json)}`)
    assert.equal(rrA.json.started, true)
    await waitFinished(h)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2].onlyHosts, ['10.0.0.1'])
    assert.deepEqual(calls[2].prepared[0].resolved.map((r) => r.stage.name), ['A阶段'])

    // 不在任务任何阶段目标里的主机 → 400（onlyHosts 校验兜底）
    const badHost = await api(h, 'POST', '/api/deploy/rerun', { host: '10.9.9.9' })
    assert.equal(badHost.status, 400)
    assert.equal(badHost.json.ok, false)
    assert.ok((badHost.json.errors as string[]).some((e) => /要重跑的主机（10\.9\.9\.9）不在这个任务的任何阶段目标里/.test(e)))
    // 缺 host → 400
    const noHost = await api(h, 'POST', '/api/deploy/rerun', {})
    assert.equal(noHost.status, 400)
  } finally {
    await h.close()
  }
})

test('rerun 错误路径：无报告 404；批量报告（无 taskUri）404；任务文件被删 404；任务改坏 400；运行中 409', async () => {
  // 1) 无报告
  const h0 = await startHarness(new DeployService({ runPrepared: async () => ({ runs: [], stopped: false }) }))
  try {
    const r = await api(h0, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(r.status, 404)
    assert.match(r.json.error as string, /还没有部署报告/)
  } finally {
    await h0.close()
  }

  // 2) 正常单任务报告 → 各种破坏
  const gate = deferred<void>()
  let gateArmed = false
  let callN = 0
  const h = await startHarness(
    new DeployService({
      runPrepared: async () => {
        callN += 1
        if (gateArmed) await gate.promise
        return { runs: [singleRun('重跑任务', '10.0.0.1')], stopped: false }
      }
    })
  )
  try {
    const saved = await saveTask(h, { name: '重跑任务', profile: 'A', script: ['echo hi'] })
    const taskPath = saved.json.path as string
    await api(h, 'POST', '/api/deploy/run', { ids: ['重跑任务'] })
    await waitFinished(h)

    // 运行中重跑 → 409
    gateArmed = true
    await api(h, 'POST', '/api/deploy/run', { ids: ['重跑任务'] })
    const busy = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(busy.status, 409)
    assert.match(busy.json.error as string, /已有部署任务在运行中/)
    gate.resolve()
    await waitFinished(h)
    gateArmed = false

    // 任务改坏（阶段档案不存在）→ 400（任务文件还在，报告 taskUri 还在）
    const broken = await saveTask(
      h,
      {
        name: '重跑任务',
        profile: '',
        stages: [
          { name: '好阶段', profile: 'A', script: ['echo hi'] },
          { name: '坏阶段', profile: 'Nope', script: ['echo x'] }
        ]
      },
      saved.json.id as string
    )
    assert.equal(broken.status, 200)
    const rBroken = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(rBroken.status, 400)
    assert.equal(rBroken.json.ok, false)
    assert.ok((rBroken.json.errors as string[]).some((e) => /找不到连接档案「Nope」/.test(e)))

    // 任务文件被删 → 404
    await api(h, 'DELETE', `/api/deploy/task?id=${encodeURIComponent(saved.json.id as string)}`)
    assert.equal(fs.existsSync(taskPath), false)
    const rGone = await api(h, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(rGone.status, 404)
    assert.match(rGone.json.error as string, /任务文件已不存在/)
  } finally {
    await h.close()
  }

  // 3) 批量报告（没有 taskUri）→ 404
  fs.rmSync(sharedDeployReportsDir(), { recursive: true, force: true })
  const h2 = await startHarness(
    new DeployService({
      runPrepared: async () => ({ runs: [singleRun('批量一')], stopped: false })
    })
  )
  try {
    await saveTask(h2, { name: '批量一', profile: 'A', script: ['echo 1'] })
    await saveTask(h2, { name: '批量二', profile: 'A', script: ['echo 2'] })
    await api(h2, 'POST', '/api/deploy/run', { ids: ['批量一', '批量二'] })
    await waitFinished(h2)
    const latest = await api(h2, 'GET', '/api/deploy/report/latest')
    assert.equal(latest.json.taskUri, undefined)
    const r = await api(h2, 'POST', '/api/deploy/rerun', { host: '10.0.0.1' })
    assert.equal(r.status, 404)
    assert.match(r.json.error as string, /不是部署任务产生的/)
  } finally {
    await h2.close()
  }
})

// ───────────────────────── 路由层杂项 ─────────────────────────

test('路由：错误方法 405 / 未知接口 404 / 非法 JSON 400；非 /api/deploy 路径返回 false 不写响应', async () => {
  const h = await startHarness()
  try {
    assert.equal((await api(h, 'POST', '/api/deploy/tasks', {})).status, 405)
    assert.equal((await api(h, 'GET', '/api/deploy/run')).status, 405)
    assert.equal((await api(h, 'GET', '/api/deploy/stop')).status, 405)
    assert.equal((await api(h, 'POST', '/api/deploy/status', {})).status, 405)
    assert.equal((await api(h, 'DELETE', '/api/deploy/template')).status, 405)
    const unknown = await api(h, 'GET', '/api/deploy/nope')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.ok, false)
    assert.match(unknown.json.error as string, /没有这个接口/)
    // 非法 JSON body
    const res = await fetch(h.base + '/api/deploy/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })
    assert.equal(res.status, 400)
    const j = (await res.json()) as Record<string, any>
    assert.equal(j.ok, false)
    assert.match(j.error as string, /请求体不是合法 JSON/)
  } finally {
    await h.close()
  }

  // 非 deploy 路径：handler 返回 false，不写响应（由 extraRoutes 继续往下走）
  const handler = createDeployHandler(new DeployService())
  const ctx = makeCtx()
  for (const p of ['/api/other', '/api/ssh-config/candidates', '/api/deployx', '/api/profiles']) {
    let touched = false
    const fakeRes = {
      writeHead: () => {
        touched = true
      },
      end: () => {
        touched = true
      },
      headersSent: false
    }
    const handled = await handler({} as never, fakeRes as never, new URL(`http://127.0.0.1${p}`), ctx as never)
    assert.equal(handled, false, `${p} 不该被 deploy 路由处理`)
    assert.equal(touched, false, `${p} 不该写响应`)
  }

  // 默认导出常量存在（Lead 的 extraRoutes 用它）
  assert.equal(typeof handleDeployRoute, 'function')
})
