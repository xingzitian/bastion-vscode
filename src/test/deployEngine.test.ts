// 部署执行引擎（engine/deployEngine.ts）单测：不连真机、不碰真实共享目录。
//
// 覆盖：
//   - prepareDeployTask：展开/引用/循环引用/档案缺失/堡垒机无目标机/直连忽略 hosts/onlyHosts 重跑筛选
//   - collectDangerous / loadDangerRules：旧任务与 staged 的标签、自定义/禁用规则、共享 dangerRules.jsonc
//   - runCommandLines：哨兵/退出码/pending 中止后续/交互式命令 captured:false
//   - runStageSteps：preCommand → uploads → script 顺序；上传跳过 vs 拒收（judgeUploadFailure）；SFTP/rz 输出
//   - executeDeployRun：多阶段跨档案、同 (档案,主机) 会话复用、失败拦后续、continueOnError、
//     停止（跑完当前这台、剩余 skipped）、连接失败整阶段失败、会话断开重开、进度、跳过原因、
//     非 staged 不计 stageIndex（报告按「台」）/ staged 按「项」
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { renderDeployReport } from '../core/deployReport'
import { buildDangerRules } from '../core/danger'
import type { PlanSourceTask } from '../core/deployPlan'
import type { OverwriteMode } from '../core/zmodem'
import type { EngineProfile } from '../engine/profiles'
import {
  cleanCommandOutput,
  collectDangerous,
  executeDeployRun,
  loadDangerRules,
  parsePwdOutput,
  prepareDeployTask,
  runCommandLines,
  runStageSteps,
  splitCommandLines,
  type DeployProgressInfo,
  type DeployRunDeps,
  type PreparedDeployTask,
  type StageHost,
  type UploadOutcome
} from '../engine/deployEngine'
import { DEFAULT_MENU_HINTS as H } from '../core/menu'

const PROFILES: EngineProfile[] = [
  { name: 'A', host: '10.0.0.1', port: 22, username: 'root', authMethod: 'password', mode: 'direct' },
  { name: 'B', host: '10.0.0.2', port: 22, username: 'root', authMethod: 'password', mode: 'direct' },
  { name: 'Bast', host: 'bastion.example', port: 22, username: 'ops', authMethod: 'password', mode: 'bastion' }
]

function task(over: Partial<PlanSourceTask> & { id?: string } = {}): PlanSourceTask {
  return {
    id: 't1',
    name: '任务一',
    profileId: 'A',
    hosts: [],
    uploads: [],
    preCommand: [],
    script: [],
    userChoice: '1',
    ...over
  }
}

// ───────────────────────── 假 StageHost ─────────────────────────

interface FakeHostOpts {
  host: string
  profileName: string
  direct?: boolean
  onExec?: (
    cmd: string,
    o?: { allowPlainSudo?: boolean }
  ) => { text?: string; markerSeen?: boolean; exitCode?: number } | Promise<{ text?: string; markerSeen?: boolean; exitCode?: number }>
  onUpload?: (paths: string[], o?: { overwrite?: OverwriteMode }) => UploadOutcome | Promise<UploadOutcome>
  alive?: () => boolean
}

class FakeHost implements StageHost {
  readonly host: string
  readonly profileName: string
  readonly direct: boolean
  writes: string[] = []
  execs: Array<{ cmd: string; allowPlainSudo?: boolean }> = []
  uploadCalls: Array<{ paths: string[]; overwrite?: OverwriteMode }> = []
  closed = false
  private readonly o: FakeHostOpts

  constructor(o: FakeHostOpts) {
    this.o = o
    this.host = o.host
    this.profileName = o.profileName
    this.direct = o.direct ?? true
  }

  isAlive(): boolean {
    return !this.closed && (this.o.alive ? this.o.alive() : true)
  }

  write(d: string | Buffer): void {
    this.writes.push(String(d))
  }

  async exec(cmd: string, o?: { maxMs?: number; quietMs?: number; allowPlainSudo?: boolean }) {
    this.execs.push({ cmd, allowPlainSudo: o?.allowPlainSudo })
    const r = this.o.onExec ? await this.o.onExec(cmd, o) : { text: `out:${cmd}`, markerSeen: true, exitCode: 0 }
    return { text: r.text ?? '', markerSeen: r.markerSeen ?? true, exitCode: r.exitCode, elapsedMs: 1 }
  }

  tail(): string {
    return ''
  }

  async upload(paths: string[], o?: { overwrite?: OverwriteMode }): Promise<UploadOutcome> {
    this.uploadCalls.push({ paths, overwrite: o?.overwrite })
    if (this.o.onUpload) return await this.o.onUpload(paths, o)
    return { skipped: [], mode: o?.overwrite ?? 'skip', via: 'rz' }
  }

  close(): void {
    this.closed = true
  }
}

// ───────────────────────── prepareDeployTask ─────────────────────────

test('prepare：旧单阶段直连任务——目标机就是档案自己那台（忽略 hosts）', () => {
  const p = prepareDeployTask(task({ hosts: ['9.9.9.9'], script: ['echo hi'] }), [], PROFILES)
  assert.equal(p.errors.length, 0)
  assert.equal(p.plan.staged, false)
  assert.equal(p.resolved.length, 1)
  assert.deepEqual(p.resolved[0].targets, ['10.0.0.1'], '直连档案的目标机 = 档案 host')
  assert.equal(p.resolved[0].profile.name, 'A')
})

test('prepare：堡垒机任务目标机 = 阶段 hosts；空 hosts 报「没有目标机」', () => {
  const ok = prepareDeployTask(task({ profileId: 'Bast', hosts: ['10.0.0.5', '10.0.0.6'] }), [], PROFILES)
  assert.equal(ok.errors.length, 0)
  assert.deepEqual(ok.resolved[0].targets, ['10.0.0.5', '10.0.0.6'])
  const bad = prepareDeployTask(task({ profileId: 'Bast', hosts: [] }), [], PROFILES)
  assert.equal(bad.errors.length, 1)
  assert.match(bad.errors[0], /没有目标机/)
  assert.match(bad.errors[0], /Bast/)
})

test('prepare：档案不存在 → 明确报「找不到连接档案」；旧任务缺 profile → plan 报错', () => {
  const missing = prepareDeployTask(task({ profileId: 'Nope' }), [], PROFILES)
  assert.ok(missing.errors.some((e) => /找不到连接档案「Nope」/.test(e)))
  const noProfile = prepareDeployTask(task({ profileId: '' }), [], PROFILES)
  assert.ok(noProfile.errors.some((e) => /没有指定 profile/.test(e)))
})

test('prepare：stages 跨档案 + 顶层缺省继承（profile/hosts 可被阶段覆盖）', () => {
  const p = prepareDeployTask(
    task({
      profileId: 'Bast',
      hosts: ['10.0.0.5'],
      stages: [{ name: '一', script: ['echo 1'] }, { name: '二', profile: 'A', script: ['echo 2'] }]
    }),
    [],
    PROFILES
  )
  assert.equal(p.errors.length, 0)
  assert.equal(p.plan.staged, true)
  assert.equal(p.resolved.length, 2)
  assert.equal(p.resolved[0].profile.name, 'Bast')
  assert.deepEqual(p.resolved[0].targets, ['10.0.0.5'])
  assert.equal(p.resolved[1].profile.name, 'A')
  assert.deepEqual(p.resolved[1].targets, ['10.0.0.1'])
  assert.deepEqual(p.plan.stages.map((s) => s.name), ['一', '二'])
})

test('prepare：引用任务（{task:"名字"}）展开成阶段并记 referenced；循环引用/找不到报错', () => {
  const b = task({ id: 'b1', name: '备份B', profileId: 'A', script: ['echo b'] })
  const a = task({
    id: 'a1',
    name: '主任务',
    profileId: '',
    stages: [{ name: '准备', profile: 'A', script: ['echo a'] }, { task: '备份B' }]
  })
  const p = prepareDeployTask(a, [b, a], PROFILES)
  assert.equal(p.errors.length, 0)
  assert.equal(p.plan.stages.length, 2)
  assert.equal(p.plan.stages[0].name, '准备')
  assert.equal(p.plan.stages[1].name, '备份B', '非 staged 被引用任务：阶段名就是任务名')
  assert.equal(p.plan.stages[1].sourceTaskName, '备份B')
  assert.deepEqual(p.plan.referenced, [{ id: 'b1', name: '备份B' }])

  // 找不到
  const missing = task({ id: 'm1', name: '缺引用', profileId: '', stages: [{ task: '不存在' }] })
  const pm = prepareDeployTask(missing, [missing], PROFILES)
  assert.ok(pm.errors.some((e) => /找不到被引用的任务「不存在」/.test(e)))

  // 循环引用
  const x = task({ id: 'x1', name: 'X', profileId: '', stages: [{ task: 'y1' }] })
  const y = task({ id: 'y1', name: 'Y', profileId: '', stages: [{ task: 'x1' }] })
  const pc = prepareDeployTask(x, [x, y], PROFILES)
  assert.ok(pc.errors.some((e) => /循环引用/.test(e)), `应报循环引用：${pc.errors.join(' | ')}`)
})

test('prepare：onlyHosts 重跑筛选——只留含该主机的阶段；不在任何阶段目标里 → 报错', () => {
  const t = task({
    profileId: '',
    stages: [{ name: 'A阶段', profile: 'A', script: ['echo a'] }, { name: 'B阶段', profile: 'B', script: ['echo b'] }]
  })
  const onlyB = prepareDeployTask(t, [], PROFILES, { onlyHosts: ['10.0.0.2'] })
  assert.equal(onlyB.errors.length, 0)
  assert.equal(onlyB.resolved.length, 1)
  assert.equal(onlyB.resolved[0].stage.name, 'B阶段')
  assert.deepEqual(onlyB.resolved[0].targets, ['10.0.0.2'])
  assert.equal(onlyB.plan.stages.length, 2, 'plan 仍是完整计划（只是 resolved 被筛过）')

  const onlyA = prepareDeployTask(t, [], PROFILES, { onlyHosts: ['10.0.0.1'] })
  assert.equal(onlyA.resolved.length, 1)
  assert.equal(onlyA.resolved[0].stage.name, 'A阶段')

  const none = prepareDeployTask(t, [], PROFILES, { onlyHosts: ['10.9.9.9'] })
  assert.ok(none.errors.some((e) => /要重跑的主机（10\.9\.9\.9）不在这个任务的任何阶段目标里/.test(e)))
  assert.equal(none.resolved.length, 0)
})

test('prepare：堡垒机 onlyHosts 只在 hosts 里筛（不是整阶段）', () => {
  const t = task({ profileId: 'Bast', hosts: ['10.0.0.5', '10.0.0.6'], script: ['echo hi'] })
  const p = prepareDeployTask(t, [], PROFILES, { onlyHosts: ['10.0.0.6'] })
  assert.equal(p.errors.length, 0)
  assert.deepEqual(p.resolved[0].targets, ['10.0.0.6'])
})

test('prepare：空阶段给 warning；parseErrors 并进 errors', () => {
  const t = task({
    profileId: 'A',
    stages: [{ name: '空阶段', profile: 'A' }],
    parseErrors: ['stages[1] 有未知字段「x」']
  })
  const p = prepareDeployTask(t, [], PROFILES)
  assert.ok(p.errors.some((e) => /未知字段「x」/.test(e)))
  assert.ok(p.warnings.some((w) => /没有任何命令或上传/.test(w)))
})

// ───────────────────────── 高危命令 ─────────────────────────

test('collectDangerous：旧单阶段任务用「前置命令 / 执行脚本」标签，stage=1', () => {
  const p = prepareDeployTask(task({ preCommand: ['reboot'], script: ['rm -rf /'] }), [], PROFILES)
  const entries = collectDangerous(p.plan, buildDangerRules())
  assert.equal(entries.length, 2)
  assert.equal(entries[0].stage, 1)
  assert.equal(entries[0].stageName, '任务一')
  assert.equal(entries[0].label, '前置命令')
  assert.equal(entries[0].hits[0].id, 'reboot')
  assert.equal(entries[1].label, '执行脚本')
  assert.equal(entries[1].hits[0].id, 'rm-root')
  assert.match(entries[1].detail, /删除根目录或家目录/)
  assert.match(entries[1].detail, /命中 `rm -rf \/`/)
})

test('collectDangerous：staged 任务按「阶段 N「名」· 前置命令/脚本」列，stage 是阶段序号', () => {
  const p = prepareDeployTask(
    task({
      profileId: 'A',
      stages: [
        { name: '准备', profile: 'A', script: ['echo ok'] },
        { name: '重启', profile: 'A', preCommand: ['reboot'], script: ['echo done'] }
      ]
    }),
    [],
    PROFILES
  )
  const entries = collectDangerous(p.plan, buildDangerRules())
  assert.equal(entries.length, 1)
  assert.equal(entries[0].stage, 2)
  assert.equal(entries[0].stageName, '重启')
  assert.equal(entries[0].label, '阶段 2「重启」· 前置命令')
  assert.equal(entries[0].hits[0].id, 'reboot')
})

test('collectDangerous：自定义规则 / 禁用内置规则都生效；安全命令不报', () => {
  const p = prepareDeployTask(task({ script: ['echo secret', 'rm -rf /tmp/ok'] }), [], PROFILES)
  const custom = buildDangerRules({ extra: [{ id: 'no-secret', why: '禁止打印密钥', pattern: 'echo\\s+secret' }] })
  const entries = collectDangerous(p.plan, custom)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].hits[0].id, 'no-secret')
  assert.equal(entries[0].hits[0].matched, 'echo secret')
  assert.equal(entries[0].hits[0].why, '禁止打印密钥')
  // rm -rf /tmp/ok 不该命中 rm-root（误报会让人无脑点确认）
  const builtin = collectDangerous(p.plan, buildDangerRules())
  assert.equal(builtin.length, 0, `安全命令不该报：${JSON.stringify(builtin)}`)
  // 禁用 reboot 后不再报
  const p2 = prepareDeployTask(task({ script: ['reboot'] }), [], PROFILES)
  assert.equal(collectDangerous(p2.plan, buildDangerRules({ disabled: ['reboot'] })).length, 0)
  // 不用内置、只用自定义
  assert.equal(collectDangerous(p2.plan, buildDangerRules({ useBuiltin: false })).length, 0)
})

test('loadDangerRules：读共享 dangerRules.jsonc（禁用/追加），坏文件回退内置', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-danger-'))
  const prev = process.env.BASTIONSHELL_SHARED_DIR
  try {
    process.env.BASTIONSHELL_SHARED_DIR = tmp
    assert.ok(loadDangerRules().some((r) => r.id === 'reboot'), '没有文件 → 内置规则')
    fs.writeFileSync(
      path.join(tmp, 'dangerRules.jsonc'),
      JSON.stringify({ disabled: ['reboot'], extra: [{ id: 'custom-x', why: '自定义', pattern: 'echo\\s+boom' }] }),
      'utf8'
    )
    const rules = loadDangerRules()
    assert.equal(rules.some((r) => r.id === 'reboot'), false, 'disabled 生效')
    assert.ok(rules.some((r) => r.id === 'custom-x'), 'extra 生效')
    fs.writeFileSync(path.join(tmp, 'dangerRules.jsonc'), '{ not json', 'utf8')
    const fallback = loadDangerRules()
    assert.ok(fallback.some((r) => r.id === 'reboot'), '坏文件 → 回退内置，不崩')
  } finally {
    if (prev === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
    else process.env.BASTIONSHELL_SHARED_DIR = prev
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ───────────────────────── 命令执行 ─────────────────────────

function hostOf(over: Partial<FakeHostOpts> = {}): FakeHost {
  return new FakeHost({ host: '10.0.0.1', profileName: 'A', direct: true, ...over })
}

test('splitCommandLines：三种换行都拆、去空白、保留分号管道', () => {
  assert.deepEqual(splitCommandLines('a\r\nb\rc\n\n  d  '), ['a', 'b', 'c', 'd'])
  assert.deepEqual(splitCommandLines('cd /etc && ls -l | head -5; echo done'), ['cd /etc && ls -l | head -5; echo done'])
})

// ───────────────────────── 输出清洗（回显碎片 / 提示符行） ─────────────────────────

test('cleanCommandOutput：去首尾提示符行、去哨兵/回显碎片、去首尾空行；中间提示符行保留', () => {
  // 关掉 echo 后，命令之间的提示符会落在输出首/尾
  assert.equal(cleanCommandOutput('deploy@host:~$ \r\nhello\r\nworld\r\n', H), 'hello\nworld\n')
  assert.equal(cleanCommandOutput('deploy@host:/tmp$ \r\n/tmp/x\r\ndeploy@host:/tmp$ ', H), '/tmp/x\n')
  assert.equal(cleanCommandOutput('\r\nhi\r\n', H), 'hi\n')
  assert.equal(cleanCommandOutput('', H), '')
  assert.equal(cleanCommandOutput('deploy@host:~$ \r\n', H), '')
  // 长命令折行时回显碎片（哨兵被切开）+ 以 :$ec 结尾的残行
  const wrappedEcho = 'deploy@host:/tmp/very-long-dir$ \r\nmd5sum x; ec=$?; echo __BASTION_DONE_ab\r\ncd__:$ec\r\nabc123  x\r\ndeploy@host:/tmp/very-long-dir$ '
  assert.equal(cleanCommandOutput(wrappedEcho, H), 'abc123  x\n')
  // cat 一个含提示符的日志：中间的行不该被当成噪音删掉
  const log = 'deploy@host:~$ \r\nline1\r\ndeploy@host:~$\r\nline2\r\ndeploy@host:~$ '
  const cleaned = cleanCommandOutput(log, H)
  assert.match(cleaned, /line1/)
  assert.match(cleaned, /line2/)
  assert.match(cleaned, /deploy@host:~\$/, '中间的提示符行保留（只去首尾）')
})

test('cleanCommandOutput：提示符与输出粘在同一行时剥掉前缀（wc / pwd 的常见形态）', () => {
  assert.equal(cleanCommandOutput('deploy@host:/tmp$ 65536\n', H), '65536\n')
  assert.equal(cleanCommandOutput('[root@test-node ~]# 42\n[root@test-node ~]# ', H), '42\n')
  assert.equal(cleanCommandOutput('bash-4.2$ hi\n', H), 'hi\n')
  // 普通输出里带 $ 不该被误当提示符前缀剥掉（`price$ 10` 不是提示符）
  assert.equal(cleanCommandOutput('price$ 10\n', H), 'price$ 10\n')
})

test('parsePwdOutput：只认绝对路径；容忍提示符单独成行 / 粘在同一行 / 提示符里带 cwd', () => {
  assert.equal(parsePwdOutput('/tmp/x\n', H), '/tmp/x')
  assert.equal(parsePwdOutput('deploy@host:/tmp/x$ \r\n/tmp/x\r\n', H), '/tmp/x')
  assert.equal(parsePwdOutput('deploy@host:/tmp/x$ \r\n/tmp/x\r\ndeploy@host:/tmp/x$ ', H), '/tmp/x')
  assert.equal(parsePwdOutput('deploy@host:/tmp/x$ /tmp/x\n', H), '/tmp/x')
  assert.equal(parsePwdOutput('[root@test-node ~]# /opt/app\n', H), '/opt/app')
  assert.equal(parsePwdOutput('deploy@host:/tmp/x$ ', H), '', '纯提示符行（哪怕里面带路径）不能当成 cwd')
  assert.equal(parsePwdOutput('', H), '')
})

test('runCommandLines：正常完成的命令输出会清洗（去回显碎片/首尾提示符）；pending 时原样保留', async () => {
  const h = hostOf({
    onExec: () => ({
      text: 'deploy@host:/tmp$ \r\nmd5sum x; ec=$?; echo __BASTION_DONE_ab\r\ncd__:$ec\r\nabc123  x\r\ndeploy@host:/tmp$ ',
      markerSeen: true,
      exitCode: 0
    })
  })
  const steps = await runCommandLines(h, '脚本', ['md5sum x'], false, { unsafeWaitMs: 0, hints: H })
  assert.equal(steps[0].output, 'abc123  x\n')

  const h2 = hostOf({ onExec: () => ({ text: 'deploy@host:/tmp$ \r\npartial-output', markerSeen: false }) })
  const steps2 = await runCommandLines(h2, '脚本', ['sleep 999'], false, { unsafeWaitMs: 0, hints: H })
  assert.equal(steps2[0].pending, true)
  assert.match(steps2[0].output, /partial-output/, 'pending 时输出不可信，原样保留不洗')
  assert.match(steps2[0].output, /deploy@host/, 'pending 时连提示符/回显都不洗（现场原貌）')
})

test('runCommandLines：成功命令——输出/退出码/captured 正确，哨兵安全', async () => {
  const h = hostOf({ onExec: () => ({ text: 'hello\n', markerSeen: true, exitCode: 0 }) })
  const steps = await runCommandLines(h, '脚本', ['echo hello'], false, { unsafeWaitMs: 0 })
  assert.equal(steps.length, 1)
  assert.equal(steps[0].label, '脚本')
  assert.equal(steps[0].command, 'echo hello')
  assert.equal(steps[0].output, 'hello\n')
  assert.equal(steps[0].captured, true)
  assert.equal(steps[0].pending, false)
  assert.equal(steps[0].exitCode, 0)
  assert.ok(steps[0].ms >= 0)
  assert.deepEqual(h.execs.map((e) => e.cmd), ['echo hello'])
})

test('runCommandLines：退出码非 0 记进 exitCode（由 judgeDeployFailure 判失败）', async () => {
  const h = hostOf({ onExec: () => ({ text: 'boom\n', markerSeen: true, exitCode: 3 }) })
  const steps = await runCommandLines(h, '脚本', ['false'], false, { unsafeWaitMs: 0 })
  assert.equal(steps[0].exitCode, 3)
  assert.equal(steps[0].pending, false)
})

test('runCommandLines：没等到哨兵（pending）→ 补「（已中止后续步骤）」且后面的命令绝不发', async () => {
  const h = hostOf({ onExec: () => ({ text: 'partial', markerSeen: false }) })
  const steps = await runCommandLines(h, '脚本', ['sleep 999', 'echo never'], false, { unsafeWaitMs: 0 })
  assert.equal(steps.length, 2)
  assert.equal(steps[0].pending, true)
  assert.equal(steps[0].captured, true)
  assert.equal(steps[1].command, '（已中止后续步骤）')
  assert.equal(steps[1].pending, true)
  assert.match(steps[1].output, /没有确认完成/)
  assert.deepEqual(h.execs.map((e) => e.cmd), ['sleep 999'], '后续命令不能塞进还在跑的进程')
})

test('runCommandLines：交互式/后台命令（sudo -i、&、exec）→ 只写不等，captured:false 且不算失败', async () => {
  const h = hostOf()
  const steps = await runCommandLines(h, '前置命令', ['sudo -i', 'cd /tmp', 'sleep 1 &', 'exec bash'], false, { unsafeWaitMs: 0 })
  assert.deepEqual(
    steps.map((s) => [s.command, s.captured]),
    [
      ['sudo -i', false],
      ['cd /tmp', true],
      ['sleep 1 &', false],
      ['exec bash', false]
    ]
  )
  // sudo -i / sleep & / exec 只写；cd /tmp 走哨兵 exec
  assert.deepEqual(h.writes, ['sudo -i\r', 'sleep 1 &\r', 'exec bash\r'])
  assert.deepEqual(h.execs.map((e) => e.cmd), ['cd /tmp'])
  for (const s of steps.filter((x) => !x.captured)) {
    assert.equal(s.output, '')
    assert.equal(s.pending, undefined)
    assert.equal(s.exitCode, undefined)
  }
})

test('runCommandLines：allowPlainSudo 时 `sudo ls` 可挂哨兵，但 `sudo -i` 仍然算交互式', async () => {
  const h = hostOf()
  const steps = await runCommandLines(h, '脚本', ['sudo ls', 'sudo -i'], true, { unsafeWaitMs: 0 })
  assert.equal(steps[0].captured, true)
  assert.equal(h.execs[0]?.allowPlainSudo, true, 'allowPlainSudo 要传给 exec（与 isMarkerSafe 判定一致）')
  assert.equal(steps[1].captured, false, 'sudo -i 永远不加哨兵')
})

test('runCommandLines：数组元素里带换行也拆开逐条执行', async () => {
  const h = hostOf()
  const steps = await runCommandLines(h, '脚本', ['echo a\necho b'], false, { unsafeWaitMs: 0 })
  assert.deepEqual(steps.map((s) => s.command), ['echo a', 'echo b'])
  assert.deepEqual(h.execs.map((e) => e.cmd), ['echo a', 'echo b'])
})

test('runStageSteps：顺序 preCommand → uploads → script；step 标签与上传说明行', async () => {
  const h = hostOf({ onUpload: () => ({ skipped: [], mode: 'skip', via: 'rz' }) })
  const prepared = prepareDeployTask(
    task({ preCommand: ['echo pre'], uploads: ['/tmp/a.txt', '/tmp/b.conf'], script: ['echo post'] }),
    [],
    PROFILES
  )
  const steps = stepsOrEmpty()
  const failure = await runStageSteps(h, prepared.plan.stages[0], false, steps, { unsafeWaitMs: 0 })
  assert.equal(failure, undefined, `不该失败：${failure}`)
  assert.deepEqual(steps.map((s) => s.label), ['前置命令', '上传文件', '脚本'])
  assert.deepEqual(steps.map((s) => s.command), ['echo pre', 'a.txt、b.conf', 'echo post'])
  assert.match(steps[1].output, /覆盖模式：skip（跳过）/)
  assert.match(steps[1].output, /已上传：a\.txt、b\.conf/)
  assert.deepEqual(h.uploadCalls[0]?.paths, ['/tmp/a.txt', '/tmp/b.conf'])
})

function stepsOrEmpty(): import('../core/deployReport').StepResult[] {
  return []
}

test('runStageSteps：上传 skip 模式跳过不算失败；overwrite/rename 模式有拒收算失败（judgeUploadFailure）', async () => {
  // skip 模式：远端已有同名 → 跳过，不失败
  const skipHost = hostOf({ onUpload: () => ({ skipped: ['a.txt'], mode: 'skip', via: 'rz' }) })
  const p = prepareDeployTask(task({ uploads: ['/tmp/a.txt'] }), [], PROFILES)
  const steps1 = stepsOrEmpty()
  assert.equal(await runStageSteps(skipHost, p.plan.stages[0], false, steps1, { unsafeWaitMs: 0 }), undefined)
  assert.equal(steps1[0].label, '上传文件（全部未上传）')
  assert.match(steps1[0].output, /未上传（对端没接受这次传输）：a\.txt/)
  assert.match(steps1[0].output, /按当前设置跳过/)
  assert.match(steps1[0].output, /BASTIONSHELL_OVERWRITE/)

  // overwrite 模式：对端拒收 → 失败
  const owHost = hostOf({ onUpload: () => ({ skipped: ['a.txt'], mode: 'overwrite', via: 'rz' }) })
  const steps2 = stepsOrEmpty()
  const failure = await runStageSteps(owHost, p.plan.stages[0], false, steps2, { unsafeWaitMs: 0 })
  assert.match(failure ?? '', /上传未全部成功（覆盖模式=overwrite，未上传：a\.txt）/)
  assert.match(steps2[0].output, /覆盖模式：overwrite（覆盖，rz -y）/)
  assert.match(steps2[0].output, /rz -y/)
  assert.match(steps2[0].output, /对端没有接受/)

  // rename 模式同理（rz -E）
  const rnHost = hostOf({ onUpload: () => ({ skipped: ['a.txt'], mode: 'rename', via: 'rz' }) })
  const steps3 = stepsOrEmpty()
  const f3 = await runStageSteps(rnHost, p.plan.stages[0], false, steps3, { unsafeWaitMs: 0 })
  assert.match(f3 ?? '', /覆盖模式=rename/)
  assert.match(steps3[0].output, /rz -E/)
})

test('runStageSteps：上传报错 / 抛异常 → 失败原因「上传报错：…」', async () => {
  const p = prepareDeployTask(task({ uploads: ['/tmp/a.txt'] }), [], PROFILES)
  const h1 = hostOf({ onUpload: () => ({ skipped: [], mode: 'skip', error: '等待 rz 就绪超时' }) })
  const steps1 = stepsOrEmpty()
  const f1 = await runStageSteps(h1, p.plan.stages[0], false, steps1, { unsafeWaitMs: 0 })
  assert.equal(f1, '上传报错：等待 rz 就绪超时')
  assert.match(steps1[0].output, /→ 上传报错：等待 rz 就绪超时/)

  const h2 = hostOf({
    onUpload: () => {
      throw new Error('SFTP boom')
    }
  })
  const steps2 = stepsOrEmpty()
  const f2 = await runStageSteps(h2, p.plan.stages[0], false, steps2, { unsafeWaitMs: 0 })
  assert.equal(f2, '上传报错：SFTP boom')
  assert.equal(steps2[0].label, '上传文件')
})

test('runStageSteps：SFTP 上传输出如实写「上传方式：SFTP」，同大小跳过不算失败', async () => {
  const h = hostOf({ onUpload: () => ({ skipped: [], mode: 'skip', via: 'sftp', sftpSkipped: ['b.conf'] }) })
  const p = prepareDeployTask(task({ uploads: ['/tmp/a.txt', '/tmp/b.conf'] }), [], PROFILES)
  const steps = stepsOrEmpty()
  const failure = await runStageSteps(h, p.plan.stages[0], false, steps, { unsafeWaitMs: 0 })
  assert.equal(failure, undefined)
  assert.match(steps[0].output, /上传方式：SFTP/)
  assert.doesNotMatch(steps[0].output, /覆盖模式：/, 'SFTP 路径不该声称走了 rz 的覆盖模式')
  assert.match(steps[0].output, /已上传：a\.txt、b\.conf/)
  assert.match(steps[0].output, /远端已有同大小文件（按 SFTP 续传规则跳过，未重传）：b\.conf/)
})

test('runStageSteps：命令退出码非 0 → 返回失败原因（含退出码与命令）', async () => {
  const h = hostOf({ onExec: () => ({ text: '', markerSeen: true, exitCode: 7 }) })
  const p = prepareDeployTask(task({ script: ['exit 7'] }), [], PROFILES)
  const steps = stepsOrEmpty()
  const failure = await runStageSteps(h, p.plan.stages[0], false, steps, { unsafeWaitMs: 0 })
  assert.match(failure ?? '', /命令退出码非 0（7）：exit 7/)
  assert.equal(steps[0].exitCode, 7)
})

test('runStageSteps：pending 命令导致失败；交互式命令（sudo -i）单独出现不算失败', async () => {
  const pHang = prepareDeployTask(task({ script: ['sleep 999'] }), [], PROFILES)
  const hHang = hostOf({ onExec: () => ({ text: '', markerSeen: false }) })
  const steps1 = stepsOrEmpty()
  const f1 = await runStageSteps(hHang, pHang.plan.stages[0], false, steps1, { unsafeWaitMs: 0 })
  assert.match(f1 ?? '', /命令未确认完成（没等到结束标记）：sleep 999/)

  const pSudo = prepareDeployTask(task({ preCommand: ['sudo -i'], script: ['echo ok'] }), [], PROFILES)
  const hSudo = hostOf()
  const steps2 = stepsOrEmpty()
  const f2 = await runStageSteps(hSudo, pSudo.plan.stages[0], false, steps2, { unsafeWaitMs: 0 })
  assert.equal(f2, undefined, 'sudo -i 没有退出码，不算失败')
  assert.deepEqual(steps2.map((s) => [s.label, s.captured]), [
    ['前置命令', false],
    ['脚本', true]
  ])
})

// ───────────────────────── executeDeployRun ─────────────────────────

interface RunCtl {
  deps: DeployRunDeps
  stats: { opened: number; reused: number; closed: number }
  opened: FakeHost[]
  openedKeys: string[]
  closed: string[]
  events: DeployProgressInfo[]
  ensureCalls: string[]
}

function makeDeps(opts: {
  hosts?: (stage: PreparedDeployTask['resolved'][number]['stage'], profile: EngineProfile, host: string, n: number) => FakeHost
  ensureProfile?: (profile: EngineProfile) => void | Promise<void>
  isAborted?: () => boolean
  allowPlainSudo?: (p: EngineProfile) => boolean
} = {}): RunCtl {
  const stats = { opened: 0, reused: 0, closed: 0 }
  const opened: FakeHost[] = []
  const openedKeys: string[] = []
  const closed: string[] = []
  const events: DeployProgressInfo[] = []
  const ensureCalls: string[] = []
  const deps: DeployRunDeps = {
    openSession: async (stage, profile, host) => {
      const h = opts.hosts
        ? opts.hosts(stage, profile, host, opened.length)
        : new FakeHost({ host, profileName: profile.name, direct: profile.mode === 'direct' })
      opened.push(h)
      openedKeys.push(`${profile.name}@${host}`)
      return h
    },
    ensureProfile: opts.ensureProfile
      ? async (p) => {
          ensureCalls.push(p.name)
          await opts.ensureProfile!(p)
        }
      : undefined,
    closeSession: (h) => {
      closed.push(`${h.profileName}@${h.host}`)
      h.close()
    },
    isAborted: opts.isAborted,
    onProgress: (e) => events.push(e),
    allowPlainSudo: opts.allowPlainSudo ?? (() => false),
    unsafeWaitMs: 0,
    sleep: async () => undefined,
    log: () => undefined,
    stats
  }
  return { deps, stats, opened, openedKeys, closed, events, ensureCalls }
}

/** 无 stageIndex/stages 的旧单阶段任务：报告按「台」；staged 才按「项」 */
test('execute：旧单阶段任务不带 stageIndex/stages → 报告按「台」计（与扩展/契约一致）', async () => {
  const prepared = prepareDeployTask(task({ script: ['echo hi'] }), [], PROFILES)
  const ctl = makeDeps()
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 1)
  assert.equal(out.failed, 0)
  assert.equal(out.skipped, 0)
  assert.equal(out.run.results.length, 1)
  assert.equal(out.run.results[0].host, '10.0.0.1')
  assert.equal(out.run.results[0].direct, true)
  assert.equal(out.run.results[0].profileId, 'A')
  assert.equal(out.run.results[0].stageIndex, undefined, '旧任务不写 stageIndex')
  assert.equal(out.run.stages, undefined, '旧任务不写 stages')
  const report = renderDeployReport([out.run])
  assert.match(report.markdown, /1\/1 台成功/, '旧任务按「台」')
  assert.equal(report.okCount, 1)
})

test('execute：多阶段跨档案 + 同 (档案,主机) 跨阶段复用会话（只开一次，最后一次出现后才关）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: 'A 上准备', profile: 'A', script: ['echo a1'] },
        { name: 'B 上切换', profile: 'B', script: ['echo b1'] },
        { name: 'A 上收尾', profile: 'A', script: ['echo a2'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps()
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 3)
  assert.deepEqual(ctl.openedKeys, ['A@10.0.0.1', 'B@10.0.0.2'], 'A 在阶段 3 复用，不重开')
  assert.equal(ctl.stats.opened, 2)
  assert.equal(ctl.stats.reused, 1)
  assert.equal(ctl.stats.closed, 2)
  // A 在最后一次出现（阶段 3）后才关；B 在阶段 2 后关
  assert.deepEqual(ctl.closed, ['B@10.0.0.2', 'A@10.0.0.1'])
  // 同一个 A 会话对象跑了两条命令（cd/export 状态因此保留）
  assert.deepEqual(ctl.opened[0].execs.map((e) => e.cmd), ['echo a1', 'echo a2'])
  assert.deepEqual(ctl.opened[1].execs.map((e) => e.cmd), ['echo b1'])
  assert.deepEqual(out.run.results.map((r) => [r.host, r.stageIndex, r.ok]), [
    ['10.0.0.1', 0, true],
    ['10.0.0.2', 1, true],
    ['10.0.0.1', 2, true]
  ])
  assert.equal(out.run.stages?.length, 3)
  assert.deepEqual(out.run.stages?.map((s) => [s.name, s.profileId, s.direct]), [
    ['A 上准备', 'A', true],
    ['B 上切换', 'B', true],
    ['A 上收尾', 'A', true]
  ])
  const report = renderDeployReport([out.run])
  assert.match(report.markdown, /3\/3 项成功/, '多阶段按「项」')
  assert.match(report.markdown, /### 阶段 1\/3：A 上准备/)
  assert.match(report.markdown, /### 阶段 3\/3：A 上收尾/)
})

test('execute：同一档案多台主机（堡垒机）各自开会话，逐台成功', async () => {
  const prepared = prepareDeployTask(task({ profileId: 'Bast', hosts: ['10.0.0.5', '10.0.0.6'], script: ['echo hi'] }), [], PROFILES)
  const ctl = makeDeps()
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 2)
  assert.deepEqual(ctl.openedKeys, ['Bast@10.0.0.5', 'Bast@10.0.0.6'])
  assert.deepEqual(out.run.results.map((r) => [r.host, r.direct, r.ok]), [
    ['10.0.0.5', false, true],
    ['10.0.0.6', false, true]
  ])
  assert.equal(ctl.stats.closed, 2)
})

test('execute：阶段失败默认拦后续（后续阶段全部标「上一阶段（阶段 N「名」）失败，未执行」）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '准备', profile: 'A', script: ['false'] },
        { name: '切换', profile: 'B', script: ['echo ok'] },
        { name: '收尾', profile: 'A', script: ['echo tail'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onExec: (cmd) => ({ text: '', markerSeen: true, exitCode: cmd === 'false' ? 1 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 0)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 2)
  assert.equal(out.stopped, false, '阶段失败拦后续不是用户停止')
  assert.equal(out.total, 3)
  const [r0, r1, r2] = out.run.results
  assert.equal(r0.ok, false)
  assert.match(r0.error ?? '', /命令退出码非 0（1）：false/)
  assert.equal(r1.skipped, true)
  assert.equal(r1.error, '上一阶段（阶段 1「准备」）失败，未执行')
  assert.equal(r1.stageIndex, 1)
  assert.equal(r2.skipped, true)
  assert.equal(r2.error, '上一阶段（阶段 1「准备」）失败，未执行')
  assert.equal(r2.stageIndex, 2)
  // 后续阶段的会话根本没开
  assert.deepEqual(ctl.openedKeys, ['A@10.0.0.1'])
  const report = renderDeployReport([out.run])
  assert.match(report.markdown, /0\/3 项成功/)
  assert.match(report.markdown, /其中 2 项未执行：手动停止 \/ 上一阶段失败/)
  assert.match(report.markdown, /未执行（上一阶段失败）/)
})

test('execute：continueOnError:true 时阶段失败后仍继续后续阶段（只影响带该标志的阶段）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '准备', profile: 'A', continueOnError: true, script: ['false'] },
        { name: '切换', profile: 'B', script: ['echo ok'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onExec: (cmd) => ({ text: '', markerSeen: true, exitCode: cmd === 'false' ? 2 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 1)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 0)
  assert.deepEqual(ctl.openedKeys, ['A@10.0.0.1', 'B@10.0.0.2'])
  assert.equal(out.run.results[1].ok, true)
})

test('execute：continueOnError:true 只保住它自己的后续；后面阶段再失败照样拦', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '一', profile: 'A', continueOnError: true, script: ['false'] },
        { name: '二', profile: 'B', script: ['false'] },
        { name: '三', profile: 'A', script: ['echo never'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onExec: (cmd) => ({ text: '', markerSeen: true, exitCode: cmd === 'false' ? 1 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 0)
  assert.equal(out.failed, 2)
  assert.equal(out.skipped, 1)
  assert.equal(out.run.results[2].skipped, true)
  assert.equal(out.run.results[2].error, '上一阶段（阶段 2「二」）失败，未执行')
})

test('execute：停止——跑完当前这台，剩余主机 + 后续阶段标「用户手动停止，未执行」；不再开新会话', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: 'Bast',
      stages: [
        { name: '批量', hosts: ['10.0.0.5', '10.0.0.6', '10.0.0.7'], script: ['echo hi'] },
        { name: '收尾', profile: 'A', script: ['echo tail'] }
      ]
    }),
    [],
    PROFILES
  )
  let aborted = false
  const ctl = makeDeps({
    isAborted: () => aborted,
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: profile.mode === 'direct',
        onExec: () => {
          if (host === '10.0.0.5') aborted = true // 第一台跑完就收到停止请求
          return { text: 'ok', markerSeen: true, exitCode: 0 }
        }
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.stopped, true)
  assert.equal(out.ok, 1)
  assert.equal(out.skipped, 3)
  assert.equal(out.failed, 0)
  assert.equal(out.total, 4)
  assert.deepEqual(out.run.results.map((r) => [r.host, r.stageIndex, r.skipped ?? false, r.ok]), [
    ['10.0.0.5', 0, false, true],
    ['10.0.0.6', 0, true, false],
    ['10.0.0.7', 0, true, false],
    ['10.0.0.1', 1, true, false]
  ])
  for (const r of out.run.results.slice(1)) {
    assert.equal(r.error, '用户手动停止，未执行')
    assert.equal(r.ms, 0)
  }
  assert.deepEqual(ctl.openedKeys, ['Bast@10.0.0.5'], '停止后不再开新会话')
  const report = renderDeployReport([out.run])
  assert.match(report.markdown, /未执行（已停止）/)
})

test('execute：还没开始就收到停止 → 全部 skipped、stopped:true、不开任何会话', async () => {
  const prepared = prepareDeployTask(task({ profileId: 'Bast', hosts: ['10.0.0.5', '10.0.0.6'], script: ['echo hi'] }), [], PROFILES)
  const ctl = makeDeps({ isAborted: () => true })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.stopped, true)
  assert.equal(out.ok, 0)
  assert.equal(out.skipped, 2)
  assert.deepEqual(ctl.openedKeys, [])
  assert.ok(out.run.results.every((r) => r.skipped === true && r.error === '用户手动停止，未执行'))
})

test('execute：连接档案失败 → 本阶段剩余主机全部失败（不逐台重试），默认拦后续', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: 'A 阶段', profile: 'A', script: ['echo a'] },
        { name: 'B 阶段', profile: 'B', script: ['echo b'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    ensureProfile: (p) => {
      if (p.name === 'A') throw new Error('密码认证失败')
    }
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 0)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 1)
  assert.equal(out.run.results[0].ok, false)
  assert.match(out.run.results[0].error ?? '', /没有获取到档案「A」的连接：密码认证失败/)
  assert.equal(out.run.results[1].skipped, true)
  assert.equal(out.run.results[1].error, '上一阶段（阶段 1「A 阶段」）失败，未执行')
  assert.deepEqual(ctl.openedKeys, [], '连接都没拿到，不该开主机会话')
  assert.deepEqual(ctl.ensureCalls, ['A'], '后续阶段被拦，不再尝试连接 B')
})

test('execute：连接失败但 continueOnError:true → 后续阶段照跑（B 的 ensureProfile 正常）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: 'A 阶段', profile: 'A', continueOnError: true, script: ['echo a'] },
        { name: 'B 阶段', profile: 'B', script: ['echo b'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    ensureProfile: (p) => {
      if (p.name === 'A') throw new Error('连接超时')
    }
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 0)
  assert.equal(out.run.results[1].ok, true)
  assert.deepEqual(ctl.openedKeys, ['B@10.0.0.2'])
})

test('execute：单台 openSession 抛错只影响这台（同阶段其它主机照跑）', async () => {
  const prepared = prepareDeployTask(task({ profileId: 'Bast', hosts: ['10.0.0.5', '10.0.0.6'], script: ['echo hi'] }), [], PROFILES)
  const ctl = makeDeps({
    hosts: (stage, profile, host) => {
      if (host === '10.0.0.6') throw new Error('连接 10.0.0.6 失败：又回到「输入目标机」那一步')
      return new FakeHost({ host, profileName: profile.name, direct: false })
    }
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 1)
  assert.equal(out.failed, 1)
  assert.equal(out.run.results[0].ok, true)
  assert.equal(out.run.results[1].ok, false)
  assert.match(out.run.results[1].error ?? '', /又回到「输入目标机」那一步/)
  assert.match(out.run.results[1].steps?.length === 0 ? '' : 'x', /^$/)
})

test('execute：阶段失败但 continueOnError → 同一 (档案,主机) 失败后仍可在下一阶段复用会话', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '一', profile: 'A', continueOnError: true, script: ['false'] },
        { name: '二', profile: 'A', script: ['echo ok'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onExec: (cmd) => ({ text: '', markerSeen: true, exitCode: cmd === 'false' ? 1 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.failed, 1)
  assert.equal(out.ok, 1)
  assert.equal(ctl.stats.opened, 1, '失败不是最后一次出现 → 不回收，下一阶段复用')
  assert.equal(ctl.stats.reused, 1)
  assert.equal(ctl.stats.closed, 1)
  assert.deepEqual(ctl.opened[0].execs.map((e) => e.cmd), ['false', 'echo ok'])
})

test('execute：会话在阶段间断开 → 下次出现时重开（不把命令写进死会话）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '一', profile: 'A', script: ['echo one'] },
        { name: '二', profile: 'A', script: ['echo two'] }
      ]
    }),
    [],
    PROFILES
  )
  let firstDied = false
  const ctl = makeDeps({
    hosts: (stage, profile, host, n) => {
      let alive = true
      const h = new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        alive: () => alive,
        onExec: () => {
          if (n === 0) {
            alive = false
            firstDied = true
          }
          return { text: 'ok', markerSeen: true, exitCode: 0 }
        }
      })
      return h
    }
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(firstDied, true)
  assert.equal(out.ok, 2)
  assert.deepEqual(ctl.openedKeys, ['A@10.0.0.1', 'A@10.0.0.1'], '断线后重开新会话')
  assert.equal(ctl.stats.opened, 2)
  assert.equal(ctl.opened[0].closed, true)
})

test('execute：上传拒收（overwrite 模式）→ 整台失败并拦后续（脚本仍按扩展语义跑完再判失败）', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '传文件', profile: 'A', uploads: ['/tmp/a.txt'], script: ['echo should-not-run'] },
        { name: '收尾', profile: 'B', script: ['echo b'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onUpload: () => ({ skipped: ['a.txt'], mode: 'overwrite', via: 'rz' })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 0)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 1)
  assert.match(out.run.results[0].error ?? '', /上传未全部成功（覆盖模式=overwrite，未上传：a\.txt）/)
  assert.equal(out.run.results[0].steps?.[0].label, '上传文件（全部未上传）')
  // 与扩展 runStageSteps 一致：preCommand → uploads → script 全部执行完，最后统一 judgeDeployFailure
  assert.deepEqual(ctl.opened[0].execs.map((e) => e.cmd), ['echo should-not-run'])
  assert.equal(out.run.results[0].steps?.[1].label, '脚本')
  assert.equal(out.run.results[1].skipped, true)
})

test('execute：上传 skip 模式跳过不算失败，脚本照跑', async () => {
  const prepared = prepareDeployTask(
    task({ profileId: 'A', uploads: ['/tmp/a.txt'], script: ['echo ok'] }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: true,
        onUpload: () => ({ skipped: ['a.txt'], mode: 'skip', via: 'rz' })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 1)
  assert.equal(out.failed, 0)
  assert.deepEqual(ctl.opened[0].execs.map((e) => e.cmd), ['echo ok'])
  assert.equal(out.run.results[0].steps?.length, 2)
})

test('execute：进度回调——每台开始/结束都报，done/total/ok/failed/skipped 与阶段信息正确', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: 'Bast',
      stages: [
        { name: '阶段甲', hosts: ['10.0.0.5'], script: ['echo 1'] },
        { name: '阶段乙', hosts: ['10.0.0.6', '10.0.0.7'], script: ['echo 2'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: false,
        onExec: () => ({ text: '', markerSeen: true, exitCode: host === '10.0.0.6' ? 1 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.failed, 1)
  assert.equal(ctl.events.length >= 4, true)
  assert.deepEqual(
    ctl.events.map((e) => [e.stageNo, e.stageName, e.currentHost, e.done, e.total]),
    [
      [1, '阶段甲', '10.0.0.5', 0, 3],
      [1, '阶段甲', '10.0.0.5', 1, 3],
      [2, '阶段乙', '10.0.0.6', 1, 3],
      [2, '阶段乙', '10.0.0.6', 2, 3],
      [2, '阶段乙', '10.0.0.7', 2, 3],
      [2, '阶段乙', '10.0.0.7', 3, 3]
    ]
  )
  const last = ctl.events[ctl.events.length - 1]
  assert.equal(last.ok, 2)
  assert.equal(last.failed, 1)
  assert.equal(last.skipped, 0)
  assert.equal(last.stageCount, 2)
})

test('execute：被引用任务的阶段带 fromTask；run.stages 里 fromTask 与 uploads 如实记录', async () => {
  const b = task({ id: 'b1', name: '备份B', profileId: 'A', uploads: ['/tmp/b.conf'], script: ['echo b'] })
  const a = task({
    id: 'a1',
    name: '主任务',
    profileId: '',
    stages: [{ name: '准备', profile: 'A', script: ['echo a'] }, { task: 'b1' }]
  })
  const prepared = prepareDeployTask(a, [b, a], PROFILES)
  const ctl = makeDeps()
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.run.stages?.length, 2)
  assert.equal(out.run.stages?.[0].fromTask, undefined)
  assert.equal(out.run.stages?.[1].fromTask, '备份B')
  assert.deepEqual(out.run.stages?.[1].uploads, ['/tmp/b.conf'])
  const report = renderDeployReport([out.run])
  assert.match(report.markdown, /来自任务「备份B」/)
  assert.match(report.markdown, /上传：`b\.conf`/)
})

test('execute：同阶段多主机中一台失败，其它主机照跑；阶段结束才决定拦后续', async () => {
  const prepared = prepareDeployTask(
    task({
      profileId: '',
      stages: [
        { name: '批量', profile: 'Bast', hosts: ['10.0.0.5', '10.0.0.6', '10.0.0.7'], script: ['run'] },
        { name: '收尾', profile: 'A', script: ['echo tail'] }
      ]
    }),
    [],
    PROFILES
  )
  const ctl = makeDeps({
    hosts: (stage, profile, host) =>
      new FakeHost({
        host,
        profileName: profile.name,
        direct: profile.mode === 'direct',
        onExec: () => ({ text: '', markerSeen: true, exitCode: host === '10.0.0.6' ? 1 : 0 })
      })
  })
  const out = await executeDeployRun(prepared, ctl.deps)
  assert.equal(out.ok, 2)
  assert.equal(out.failed, 1)
  assert.equal(out.skipped, 1)
  assert.deepEqual(out.run.results.map((r) => [r.host, r.ok, r.skipped ?? false]), [
    ['10.0.0.5', true, false],
    ['10.0.0.6', false, false],
    ['10.0.0.7', true, false],
    ['10.0.0.1', false, true]
  ])
  assert.equal(ctl.stats.closed, 3, '阶段 1 三台会话都在最后出现后回收')
})
