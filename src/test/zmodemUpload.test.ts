// 无头上传（engine/zmodemUpload.ts）：
//   - 覆盖模式解析（BASTIONSHELL_OVERWRITE / 参数 / 默认 skip）
//   - SwitchableChannel：上传期间把通道数据接管给 zmodem 控制器、结束后还原；
//     控制器确认「非协议」的字节仍透传给 EngineSession（rz 报错 / 退出后的提示符）
//   - uploadViaZmodem 的管线语义：skip 事件进 skipped、抛错进 error、事件错误也折进 error、
//     失败也还原数据通道、上传后等 shell 提示符回来（等不到只记日志不报错）
//
// 真实 ZMODEM 协议（真 lrzsz 的 rz）不在 npm test 里跑 —— 真机 e2e 见
// `C:/Temp/zmodem-upload-e2e.cjs`（WSL 本地 sshd 测试台；有 lrzsz 时验证上传 md5）。
// 这里用「假控制器 + 假 ShellChannel」覆盖接管/还原/返回结构；真实 controller 的协议行为
// 由 `core/zmodem` 的既有测试（zmodemReceive.test.ts 等）与真机 e2e 负责。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EngineSession } from '../engine/session'
import {
  SwitchableChannel,
  describeUploadMode,
  resolveUploadMode,
  uploadViaZmodem,
  type ZmodemControllerLike
} from '../engine/zmodemUpload'
import type { ZmodemEventPayload } from '../core/zmodem'
import { DEFAULT_MENU_HINTS as H } from '../core/menu'

// ── 假 ShellChannel（底层通道） ─────────────────────────────────────────────

class FakeShellChannel {
  writes: Array<string | Buffer> = []
  dataCbs: Array<(d: Buffer) => void> = []
  closeCbs: Array<() => void> = []
  write(d: string | Buffer): void {
    this.writes.push(d)
  }
  on(ev: 'data' | 'close', cb: (...a: never[]) => void): unknown {
    if (ev === 'data') this.dataCbs.push(cb as unknown as (d: Buffer) => void)
    else this.closeCbs.push(cb as unknown as () => void)
    return this
  }
  setWindow(): void {}
  push(d: string | Buffer): void {
    const b = typeof d === 'string' ? Buffer.from(d, 'utf8') : d
    for (const cb of [...this.dataCbs]) cb(b)
  }
  close(): void {
    for (const cb of [...this.closeCbs]) cb()
  }
}

function rig(): { inner: FakeShellChannel; tap: SwitchableChannel; session: EngineSession } {
  const inner = new FakeShellChannel()
  const tap = new SwitchableChannel(inner as never)
  const session = new EngineSession('test', tap)
  return { inner, tap, session }
}

// ── 假 zmodem 控制器 ────────────────────────────────────────────────────────

class FakeController implements ZmodemControllerLike {
  events: Array<(p: ZmodemEventPayload) => void> = []
  consumed: Buffer[] = []
  destroyed = false
  receivedOpts: { overwrite?: string; screenTail?: () => string } | undefined
  receivedPaths: string[] = []
  impl: (paths: string[], opts: { overwrite?: string; screenTail?: () => string }) => Promise<void> = async () => {}
  hooks!: {
    writeToSession: (d: Buffer) => void
    forwardToTerminal: (d: Buffer) => void
    screenTail: () => string
  }

  on(ev: 'event', cb: (p: ZmodemEventPayload) => void): unknown {
    if (ev === 'event') this.events.push(cb)
    return this
  }
  consume(d: Buffer): void {
    this.consumed.push(d)
  }
  async sendFiles(paths: string[], opts: { overwrite?: string; screenTail?: () => string }): Promise<void> {
    this.receivedPaths = paths
    this.receivedOpts = opts
    await this.impl(paths, opts)
  }
  destroy(): void {
    this.destroyed = true
  }
  emit(p: Partial<ZmodemEventPayload>): void {
    const full = { sessionId: 't', transferId: 'z1', direction: 'send', ...p } as ZmodemEventPayload
    for (const cb of [...this.events]) cb(full)
  }
}

function controllerRig() {
  const { inner, tap, session } = rig()
  const ctl = new FakeController()
  const make = (hooks: FakeController['hooks']): ZmodemControllerLike => {
    ctl.hooks = hooks
    return ctl
  }
  return { inner, tap, session, ctl, make }
}

// ───────────────────────── 覆盖模式 ─────────────────────────

test('覆盖模式解析：显式参数 > BASTIONSHELL_OVERWRITE > 默认 skip；非法值按 skip', () => {
  assert.equal(resolveUploadMode(undefined, {}), 'skip')
  assert.equal(resolveUploadMode(undefined, { BASTIONSHELL_OVERWRITE: 'overwrite' }), 'overwrite')
  assert.equal(resolveUploadMode(undefined, { BASTIONSHELL_OVERWRITE: 'RENAME' }), 'rename')
  assert.equal(resolveUploadMode(undefined, { BASTIONSHELL_OVERWRITE: '  OverWrite ' }), 'overwrite')
  assert.equal(resolveUploadMode(undefined, { BASTIONSHELL_OVERWRITE: 'bogus' }), 'skip')
  assert.equal(resolveUploadMode(undefined, { BASTIONSHELL_OVERWRITE: '' }), 'skip')
  // 显式参数优先于环境变量
  assert.equal(resolveUploadMode('overwrite', { BASTIONSHELL_OVERWRITE: 'skip' }), 'overwrite')
  assert.equal(resolveUploadMode('rename', { BASTIONSHELL_OVERWRITE: 'overwrite' }), 'rename')
  assert.equal(resolveUploadMode('skip', { BASTIONSHELL_OVERWRITE: 'overwrite' }), 'skip')
})

test('describeUploadMode：skip/overwrite/rename 对应 rz / rz -y / rz -E（报告里照实写）', () => {
  assert.match(describeUploadMode('skip'), /覆盖模式：skip（跳过）/)
  assert.match(describeUploadMode('overwrite'), /覆盖模式：overwrite（覆盖，rz -y）/)
  assert.match(describeUploadMode('rename'), /覆盖模式：rename（改名，rz -E）/)
})

// ───────────────────────── SwitchableChannel ─────────────────────────

test('SwitchableChannel：正常数据给 EngineSession；takeOver 后只给 sink；release 后还原', () => {
  const { inner, tap, session } = rig()
  inner.push('hello ')
  assert.match(session.tail(5), /hello/)
  assert.equal(tap.isTakenOver, false)

  const seen: string[] = []
  tap.takeOver((d) => seen.push(d.toString('utf8')))
  assert.equal(tap.isTakenOver, true)
  inner.push('PROTO-1')
  assert.deepEqual(seen, ['PROTO-1'])
  assert.doesNotMatch(session.tail(5), /PROTO-1/, '接管期间协议字节不能进会话屏显/缓冲区')

  // 控制器确认「不是协议」的字节 → 透传给 EngineSession
  tap.passThrough(Buffer.from('rz: invalid option -- y\n', 'utf8'))
  assert.match(session.tail(5), /invalid option -- y/)

  tap.release()
  assert.equal(tap.isTakenOver, false)
  inner.push('after-release')
  assert.deepEqual(seen, ['PROTO-1'], '还原后数据不再给 sink')
  assert.match(session.tail(5), /after-release/)

  // 可反复接管/还原（同一会话多次上传）
  tap.takeOver((d) => seen.push(d.toString('utf8')))
  inner.push('PROTO-2')
  tap.release()
  inner.push('done')
  assert.deepEqual(seen, ['PROTO-1', 'PROTO-2'])
  assert.match(session.tail(5), /done/)
})

test('SwitchableChannel：write 直通底层通道；close 透传给 EngineSession（isClosed 变 true）', () => {
  const { inner, tap, session } = rig()
  tap.write('cmd\r')
  assert.deepEqual(inner.writes, ['cmd\r'])
  let closedCb = false
  session.onClose(() => {
    closedCb = true
  })
  inner.close()
  assert.equal(tap.isClosed, true)
  assert.equal(session.isClosed, true)
  assert.equal(closedCb, true)
})

test('SwitchableChannel 作为 EngineSession 通道：exec 仍能正常判定完成（哨兵）', async () => {
  const inner = new FakeShellChannel()
  const tap = new SwitchableChannel(inner as never)
  const session = new EngineSession('t', tap, { makeMarker: () => 'M1' })
  const p = session.exec('echo hi', { maxMs: 2000 })
  // 模拟远端执行：先看到写进去的命令，再回显输出 + 哨兵
  assert.equal(inner.writes.length, 1)
  inner.push('echo hi; ec=$?; echo M1:$ec\r\nhi\r\nM1:0\r\n')
  const r = await p
  assert.equal(r.markerSeen, true)
  assert.equal(r.exitCode, 0)
  assert.match(r.text, /hi/)
})

// ───────────────────────── uploadViaZmodem 管线 ─────────────────────────

test('上传成功：事件/返回值对齐 terminal.upload；skip 事件进 skipped；数据通道还原并等回提示符', async () => {
  const { inner, tap, session, ctl, make } = controllerRig()
  let during: string | undefined
  ctl.impl = async () => {
    // 接管期间：远端发来的协议字节只给控制器
    inner.push('ZPROTO')
    during = session.tail(10)
    // 对端拒收一个同名文件 → skip 事件
    ctl.emit({ type: 'skip', name: 'same.txt', message: '远端已存在 same.txt，未上传' })
    // 非协议字节（rz 报错/提示符）透传给会话
    ctl.hooks.forwardToTerminal(Buffer.from('\r\n[root@test-node ~]# ', 'utf8'))
  }
  const r = await uploadViaZmodem(tap, session, ['a.txt', 'same.txt'], {
    hints: H,
    shellWaitMs: 200,
    pollMs: 5,
    createController: make
  })
  assert.equal(during?.includes('ZPROTO'), false, '接管期间协议字节不该出现在会话屏幕')
  assert.deepEqual(r.skipped, ['same.txt'])
  assert.equal(r.mode, 'skip')
  assert.equal(r.error, undefined)
  assert.equal(tap.isTakenOver, false, '上传结束必须还原数据通道')
  assert.equal(ctl.destroyed, true, '控制器用完销毁')
  assert.deepEqual(ctl.receivedPaths, ['a.txt', 'same.txt'])
  assert.equal(ctl.receivedOpts?.overwrite, 'skip')
  assert.equal(ctl.consumed.length, 1, '接管期间通道数据喂给了控制器')
  assert.equal(ctl.consumed[0].toString('utf8'), 'ZPROTO')
  assert.match(session.tail(5), /\[root@test-node ~\]#/, '透传的提示符要进会话')
  // 还原后：后续数据/命令照常走会话
  inner.push('after')
  assert.match(session.tail(5), /after/)
})

test('上传抛错：error 有值、通道还原、控制器销毁（会话不会被卡在接管状态）', async () => {
  const { inner, tap, session, ctl, make } = controllerRig()
  ctl.impl = async () => {
    inner.push('ZPROTO')
    throw new Error('等待 rz 就绪超时')
  }
  const r = await uploadViaZmodem(tap, session, ['a.txt'], {
    hints: H,
    shellWaitMs: 30,
    pollMs: 5,
    createController: make
  })
  assert.match(r.error ?? '', /等待 rz 就绪超时/)
  assert.equal(r.mode, 'skip')
  assert.deepEqual(r.skipped, [])
  assert.equal(tap.isTakenOver, false)
  assert.equal(ctl.destroyed, true)
  // 会话仍可用：还原后数据照常进屏
  inner.push('still-alive')
  assert.match(session.tail(5), /still-alive/)
})

test('控制器只发 error 事件（没抛错）时也折进 error，避免「有报错但 error 为空」', async () => {
  const { tap, session, ctl, make } = controllerRig()
  ctl.impl = async () => {
    ctl.emit({ type: 'error', message: 'ZMODEM 处理失败: bad header' })
  }
  const r = await uploadViaZmodem(tap, session, ['a.txt'], { hints: H, skipShellWait: true, createController: make })
  assert.match(r.error ?? '', /ZMODEM 处理失败: bad header/)
  assert.equal(tap.isTakenOver, false)
})

test('覆盖模式：参数/环境变量传给 controller（overwrite → rz -y；rename → rz -E）', async () => {
  for (const mode of ['overwrite', 'rename'] as const) {
    const { tap, session, ctl, make } = controllerRig()
    ctl.impl = async () => undefined
    const r = await uploadViaZmodem(tap, session, ['a.txt'], {
      overwrite: mode,
      hints: H,
      skipShellWait: true,
      createController: make
    })
    assert.equal(r.mode, mode)
    assert.equal(ctl.receivedOpts?.overwrite, mode)
    assert.equal(r.error, undefined)
  }
  // 环境变量兜底（参数没传时）
  const prev = process.env.BASTIONSHELL_OVERWRITE
  process.env.BASTIONSHELL_OVERWRITE = 'rename'
  try {
    const { tap, session, ctl, make } = controllerRig()
    ctl.impl = async () => undefined
    const r = await uploadViaZmodem(tap, session, ['a.txt'], { hints: H, skipShellWait: true, createController: make })
    assert.equal(r.mode, 'rename')
    assert.equal(ctl.receivedOpts?.overwrite, 'rename')
  } finally {
    if (prev === undefined) delete process.env.BASTIONSHELL_OVERWRITE
    else process.env.BASTIONSHELL_OVERWRITE = prev
  }
})

test('上传后没等到提示符：不报错（与扩展一致），只记日志；随后来的数据照常进会话', async () => {
  const { inner, tap, session, ctl, make } = controllerRig()
  ctl.impl = async () => undefined
  const logs: string[] = []
  const r = await uploadViaZmodem(tap, session, ['a.txt'], {
    hints: H,
    shellWaitMs: 40,
    pollMs: 5,
    log: (m) => logs.push(m),
    createController: make
  })
  assert.equal(r.error, undefined)
  assert.equal(tap.isTakenOver, false)
  assert.ok(logs.some((l) => l.includes('没等到 shell 提示符')), '应记一条日志说明没等到提示符')
  inner.push('\r\n[root@test-node ~]# ')
  assert.match(session.tail(5), /root@test-node/)
})

test('上传后等提示符：release 之后才到的提示符也能等回来（不依赖 forward 透传）', async () => {
  const { inner, tap, session, ctl, make } = controllerRig()
  ctl.impl = async () => {
    // 只结束传输，不 forward 提示符；提示符在 sendFiles 返回之后才从通道到达
    setTimeout(() => inner.push('\r\n[root@test-node ~]# '), 10)
  }
  const t0 = Date.now()
  const r = await uploadViaZmodem(tap, session, ['a.txt'], {
    hints: H,
    shellWaitMs: 500,
    pollMs: 5,
    createController: make
  })
  assert.equal(r.error, undefined)
  assert.ok(Date.now() - t0 < 400, '提示符到了就该立刻返回，不该等满 shellWaitMs')
})

test('空文件列表：直接返回（不启动 zmodem、不接管数据）', async () => {
  const { tap, session, ctl, make } = controllerRig()
  let called = false
  ctl.impl = async () => {
    called = true
  }
  const r = await uploadViaZmodem(tap, session, [], { hints: H, createController: make })
  assert.deepEqual(r, { skipped: [], mode: 'skip' })
  assert.equal(called, false)
  assert.equal(tap.isTakenOver, false)
})
