// 无头堡垒机菜单导航（engine/bastionNav.ts）：假会话 + 真实抓屏样本。
//
// 真实堡垒机在测试环境里不可用，所以这一组用「假会话按写入回放屏幕」的方式覆盖：
//   - 管理员账号（输完 IP 直接进 shell，没有选用户）
//   - 普通账号（选用户菜单 → userChoice → shell）
//   - userChoice 为空（明确不选用户）
//   - 资产列表：多候选无 assetId → 可读错误列候选（**绝不盲发数字**）；assetId / assetPolicy / 单候选
//   - IP 被拒（又回到输 IP）→ 可读错误；即使 userChoice 为空也要报
//   - 主菜单 / 输目标机后 / shell 提示符 超时 → 可读错误（含屏幕尾部 + hints 指引）
//   - 分屏 + ANSI 跨 chunk 切碎 + 旧画面残留
//   - 关闭会话 / fallback 兜底
//
// 屏幕样本来自 `menu.test.ts` / `menuNav.test.ts` 抓到的真实原文（已脱敏），
// 导航判定全部复用 core/menu 的纯函数，这里只测「流程 + 读写时序 + 错误信息」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tailText } from '../core/screen'
import { DEFAULT_MENU_HINTS as H, HOST_STEP, SHELL_STEP, type MenuHints } from '../core/menu'
import {
  BastionNavError,
  navigateBastion,
  type BastionNavOptions,
  type NavSession,
  type NavTiming
} from '../engine/bastionNav'

// ── 真实抓屏样本（与 menu.test.ts 同一份；已脱敏） ──────────────────────────

const REAL_HOST_MENU = [
  '\t\t张三,  堡垒机-示例生产堡垒机',
  '\t1) 输入 部分IP，主机名，备注 进行搜索登录(如果唯一).',
  '\t2) 输入 / + IP，主机名，备注 进行搜索，如：/192.168.',
  '\t6) 输入 d 进行显示您有权限的数据库.',
  'Opt> Opt>'
].join('\n')

const REAL_USER_MENU = [
  'Opt> Opt> 10.0.0.10',
  '  ID    | 名称                                                                                  | 用户名',
  '--------+---------------------------------------------------------------------------------------+----------------------------------------------------------------------------------------',
  '  1     | deploy                                                                              | deploy',
  '  2     | appuser                                                                        | appuser',
  '提示：输入资产[test-node-10.0.0.10(10.0.0.10)]的账号ID',
  '返回：B/b',
  'ID>'
].join('\n')

/** 一个 IP 匹配两条资产的真实屏幕（与 menu.test.ts 的 REAL_ASSET_LIST 同结构） */
const REAL_ASSET_LIST = [
  'ID | 名称                      | 地址          | 平台                                       | 组织                                            | 备注                                       ',
  '-----+---------------------------+---------------+--------------------------------------------+-------------------------------------------------+--------------------------------------------',
  '  1  | 172.20.30.143             | 172.20.30.143 | Linux                                      | 默认组织                                        |                                            ',
  '  2  | 研发网域172.20.30.143     | 172.20.30.143 | Gateway                                    | 默认组织                                        |                                            ',
  '页码：1，每页行数：23，总页数：1，总数量：2',
  '提示：输入资产ID直接登录，二级搜索使用 // + 字段，如：//192 上一页：b 下一页：n',
  '搜索：172.20.30.143'
].join('\n')

/** 只有一条候选的资产列表（应自动选它，不用问人） */
const SINGLE_ASSET_LIST = [
  'ID | 名称        | 地址          | 平台   | 组织',
  '---+-------------+---------------+--------+--------',
  '  1 | 核心库      | 10.0.0.10     | Linux  | 默认组织',
  '页码：1，总数量：1',
  '提示：输入资产ID直接登录'
].join('\n')

const SHELL = '[root@test-node ~]# '

// ── 假会话：按「写入 → 回放屏幕」驱动导航 ──────────────────────────────────

class FakeNavSession implements NavSession {
  raw: string
  writes: string[] = []
  closed = false
  private dataCbs: Array<(d: Buffer) => void> = []
  private closeCbs: Array<() => void> = []
  private readonly responder?: (data: string, self: FakeNavSession) => void

  constructor(initial = '', responder?: (data: string, self: FakeNavSession) => void) {
    this.raw = initial
    this.responder = responder
  }

  get isClosed(): boolean {
    return this.closed
  }

  write(d: string | Buffer): void {
    const s = typeof d === 'string' ? d : d.toString('utf8')
    this.writes.push(s)
    this.responder?.(s, this)
  }

  tail(maxLines = 80): string {
    return tailText(this.raw, maxLines)
  }

  onData(cb: (d: Buffer) => void): void {
    this.dataCbs.push(cb)
  }

  onClose(cb: () => void): void {
    this.closeCbs.push(cb)
  }

  /** 模拟远端再画一段屏幕（可同步，也可在 setTimeout 里分块调用） */
  push(text: string): void {
    if (this.closed) return
    this.raw += text
    for (const cb of [...this.dataCbs]) cb(Buffer.from(text, 'utf8'))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const cb of [...this.closeCbs]) cb()
  }
}

const HOST = '10.0.0.10'

/** 很短的等待参数：测试不真等（单步最多等一个 quietMs） */
const FAST: Partial<NavTiming> = {
  hostStep: { ...HOST_STEP, timeoutMs: 30, settleMs: 0, fallbackMs: 0 },
  shellStep: { ...SHELL_STEP, timeoutMs: 60, settleMs: 0, fallbackMs: 0 },
  afterHostTimeoutMs: 90,
  fallbackSleepMs: 0,
  quietMs: 8,
  maxRounds: 3
}

function opts(over: Partial<BastionNavOptions> = {}): BastionNavOptions {
  return { host: HOST, hints: H, timing: FAST, ...over }
}

/** 普通账号：host → 选用户菜单；写 userChoice → shell 提示符 */
function userMenuFlow(userChoice = '2'): (w: string, s: FakeNavSession) => void {
  return (w, s) => {
    if (w === `${HOST}\r`) {
      s.push('\r\n' + REAL_USER_MENU)
    } else if (w === `${userChoice}\r`) {
      s.push('\r\nLast login: Mon Jan  1\r\n' + SHELL)
    }
  }
}

async function expectNavError(p: Promise<unknown>, code: string): Promise<BastionNavError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof BastionNavError, `应抛 BastionNavError，实际：${(e as Error)?.name}: ${(e as Error)?.message}`)
    assert.equal(e.code, code, `错误 code 应为 ${code}，实际 ${e.code}：${e.message}`)
    return e
  }
  assert.fail(`应抛 BastionNavError(${code})，但成功返回了`)
}

// ───────────────────────── 正常流程 ─────────────────────────

test('普通账号：写目标机 → 认出选用户菜单 → 写 userChoice → 等 shell 提示符', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, userMenuFlow('2'))
  const r = await navigateBastion(s, opts({ userChoice: '2' }))
  assert.deepEqual(s.writes, [`${HOST}\r`, '2\r'], '只该写目标机 + 用户序号')
  assert.equal(r.userSelected, true)
  assert.equal(r.asset, undefined)
  assert.equal(r.trace.hostMenu, true)
  assert.equal(r.trace.afterHost, 'userPrompt')
  assert.equal(r.trace.shell, true)
  assert.equal(r.host, HOST)
  assert.ok(r.ms >= 0)
})

test('管理员账号：输完 IP 直接进 shell（没有选用户这一步）→ 不写 userChoice，也不白等', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\nLast login: Mon Jan  1\r\n${SHELL}`)
  })
  const r = await navigateBastion(s, opts({ userChoice: '1' }))
  assert.deepEqual(s.writes, [`${HOST}\r`], '直接进 shell 时绝不能把用户序号 1 打进 shell')
  assert.equal(r.userSelected, false)
  assert.equal(r.trace.afterHost, 'shellPrompt')
  assert.equal(r.trace.shell, false, '已在 shell 里就不该再等一轮提示符')
})

test('userChoice 为空 / skip / -：明确不选用户，只写目标机', async () => {
  for (const uc of ['', 'skip', '-', 'none']) {
    const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
      if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n${SHELL}`)
    })
    const r = await navigateBastion(s, opts({ userChoice: uc }))
    assert.deepEqual(s.writes, [`${HOST}\r`], `userChoice=${JSON.stringify(uc)} 不该发用户序号`)
    assert.equal(r.userSelected, false)
  }
})

test('userChoice 未指定（undefined）时默认按选用户 1 发送', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, userMenuFlow('1'))
  const r = await navigateBastion(s, opts())
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r'])
  assert.equal(r.userSelected, true)
})

test('主菜单已经在画面上（连接后菜单比我们开始等更早到）→ 立刻命中，不白等', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, userMenuFlow('1'))
  const started = Date.now()
  await navigateBastion(s, opts({ userChoice: '1' }))
  // 如果没看已有画面，会等满 hostStep.timeoutMs 甚至 fallback；这里应远小于它
  assert.ok(Date.now() - started < 500, `不该白等主菜单超时（耗时 ${Date.now() - started}ms）`)
})

// ───────────────────────── 资产列表 ─────────────────────────

/** host → 资产表；写资产 ID → 选用户菜单；写用户 → shell。按写入次数区分同值（资产 1 / 用户 1） */
function assetFlow(assetId: string, userChoice = '1'): (w: string, s: FakeNavSession) => void {
  return (w, s) => {
    if (w === `${HOST}\r`) s.push(`Opt> Opt> ${HOST}\r\n` + REAL_ASSET_LIST + '\r\n')
    else if (w === `${assetId}\r` && s.writes.length === 2) s.push('\r\n' + REAL_USER_MENU)
    else if (w === `${userChoice}\r` && s.writes.length === 3) s.push('\r\n' + SHELL)
  }
}

test('资产列表 + 明确 assetId：先写资产 ID，再写用户序号', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('2', '1'))
  const r = await navigateBastion(s, opts({ assetId: '2', userChoice: '1' }))
  assert.deepEqual(s.writes, [`${HOST}\r`, '2\r', '1\r'], 'assetId=2 不能当成用户序号 1')
  assert.equal(r.asset?.id, '2')
  assert.equal(r.asset?.candidate?.platform, 'Gateway')
  assert.equal(r.trace.assetRounds, 1)
  assert.equal(r.trace.afterHost, 'userPrompt')
  assert.equal(r.userSelected, true)
})

test('资产列表 + 多条候选且无 assetId/策略：无头下报可读错误，列出候选，绝不盲发数字', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('2', '1'))
  const err = await expectNavError(navigateBastion(s, opts({ userChoice: '1' })), 'asset-choice')
  assert.deepEqual(s.writes, [`${HOST}\r`], '不能盲发一个数字（可能是错的机器）')
  assert.match(err.message, /匹配到 2 条资产/)
  assert.match(err.message, /ID 1 · 172\.20\.30\.143 · Linux · 默认组织/)
  // 名称与地址不同 → 两个都显示（describeAsset 只去掉重复字段）
  assert.match(err.message, /ID 2 · 研发网域172\.20\.30\.143 · 172\.20\.30\.143 · Gateway · 默认组织/)
  assert.match(err.message, /assetId/, '要告诉调用方/人怎么重试')
  assert.match(err.message, /assetPolicy/)
  assert.equal(err.extra.candidates?.length, 2)
  assert.equal(err.extra.options?.length, 2)
  assert.equal(err.extra.options?.[0].id, '1')
  assert.match(err.screenTail, /研发网域172\.20\.30\.143/, '错误里要带屏幕尾部原文')
})

test('assetPolicy=first：用第一条资产（不用问人）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('1', '1'))
  const r = await navigateBastion(s, opts({ assetPolicy: 'first', userChoice: '1' }))
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r', '1\r'])
  assert.equal(r.asset?.id, '1')
  assert.equal(r.asset?.candidate?.platform, 'Linux')
})

test('assetPolicy=name:研发：按名称关键词选中 Gateway 那条', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('2', '1'))
  const r = await navigateBastion(s, opts({ assetPolicy: 'name:研发', userChoice: '1' }))
  assert.deepEqual(s.writes, [`${HOST}\r`, '2\r', '1\r'])
  assert.equal(r.asset?.id, '2')
  assert.equal(r.asset?.candidate?.platform, 'Gateway')
})

test('assetPolicy=id:2：按 ID 选（显式 assetId 优先于策略）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('2', '1'))
  const r = await navigateBastion(s, opts({ assetPolicy: 'id:2', userChoice: '1' }))
  assert.equal(r.asset?.id, '2')
})

test('assetPolicy=ask：多条候选时仍报 asset-choice（无头下不能问人）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, assetFlow('2', '1'))
  const err = await expectNavError(navigateBastion(s, opts({ assetPolicy: 'ask', userChoice: '1' })), 'asset-choice')
  assert.match(err.message, /匹配到 2 条资产/)
  assert.deepEqual(s.writes, [`${HOST}\r`])
})

test('资产列表只有一条候选：自动选它，不弹错', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n${SINGLE_ASSET_LIST}\r\n`)
    else if (w === '1\r' && self.writes.length === 2) self.push('\r\n' + REAL_USER_MENU)
    else if (w === '1\r' && self.writes.length === 3) self.push('\r\n' + SHELL)
  })
  const r = await navigateBastion(s, opts({ userChoice: '1' }))
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r', '1\r'])
  assert.equal(r.asset?.id, '1')
  assert.equal(r.asset?.candidates.length, 1)
})

test('分屏 + ANSI 跨 chunk 切碎：资产表/选用户菜单分几段画出来也能认出来', async () => {
  const slow: Partial<NavTiming> = { ...FAST, quietMs: 35, afterHostTimeoutMs: 700, maxRounds: 4, shellStep: { ...SHELL_STEP, timeoutMs: 120, settleMs: 0, fallbackMs: 0 } }
  const s = new FakeNavSession(REAL_HOST_MENU, (w) => {
    if (w === `${HOST}\r`) {
      // 先回显，再分批画表头/两行/页脚/提示（段间有停顿）
      const chunks = [
        `Opt> Opt> ${HOST}\r\n`,
        'ID | 名称                      | 地址          | 平台    | 组织\r\n-----+---------------------------+---------------+---------+----------\r\n',
        '  1  | 172.20.30.143             | 172.20.30.143 | Linux   | 默认组织\r\n',
        '  2  | 研发网域172.20.30.143     | 172.20.30.143 | Gateway | 默认组织\r\n',
        '页码：1，每页行数：23，总页数：1，总数量：2\r\n提示：输入资产ID直接登录，二级搜索使用 // + 字段，如：//192 上一页：b 下一页：n\r\n'
      ]
      chunks.forEach((c, i) => setTimeout(() => s.push(c), i * 6))
    } else if (w === '2\r') {
      // 选用户菜单也分块，而且 ANSI 颜色码被切在两个 chunk 中间（`\x1b[3` + `2m`）
      const chunks = [
        '\r\n  ID    | 名称                    | 用户名\r\n',
        '  1     | deploy                | deploy\r\n',
        '提示：输入\x1b[3',
        '2m资产[test-node-10.0.0.10(10.0.0.10)]的账号ID\r\nID>'
      ]
      chunks.forEach((c, i) => setTimeout(() => s.push(c), i * 6))
    } else if (w === '1\r') {
      setTimeout(() => s.push('\r\n' + SHELL), 10)
    }
  })
  const r = await navigateBastion(s, { host: HOST, hints: H, timing: slow, assetId: '2', userChoice: '1' })
  assert.deepEqual(s.writes, [`${HOST}\r`, '2\r', '1\r'])
  assert.equal(r.asset?.id, '2')
  assert.equal(r.asset?.candidate?.platform, 'Gateway', '分块画出来的表也要解析出两条候选')
  assert.equal(r.trace.afterHost, 'userPrompt', 'ANSI 被 chunk 切碎后仍要认出选用户菜单')
  assert.equal(r.userSelected, true)
})

test('旧菜单残留在滚动缓冲里不算「又回到输 IP」：只看写完目标机之后的新画面', async () => {
  // 初始画面里就有上一台的主菜单（含 Opt>），写 host 之后只回显 + 选用户菜单
  const s = new FakeNavSession(REAL_HOST_MENU + '\n' + REAL_HOST_MENU + '\n', userMenuFlow('1'))
  const r = await navigateBastion(s, opts({ userChoice: '1' }))
  assert.equal(r.trace.afterHost, 'userPrompt')
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r'])
})

// ───────────────────────── 失败路径：可读错误 ─────────────────────────

test('IP 没被接受（堡垒机重新画主菜单）→ ip-rejected，说明可能无权限/不存在', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n` + REAL_HOST_MENU)
  })
  const err = await expectNavError(navigateBastion(s, opts({ userChoice: '1' })), 'ip-rejected')
  assert.match(err.message, /没被堡垒机接受/)
  assert.match(err.message, /屏幕最后几行/)
  assert.match(err.message, /进行搜索登录/, '错误里要带屏幕尾部原文')
  assert.deepEqual(s.writes, [`${HOST}\r`], 'IP 被拒后不该再发 userChoice')
})

test('userChoice 为空时 IP 被拒也要报错（不能因为「不选用户」就去等 shell）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n` + REAL_HOST_MENU)
  })
  const err = await expectNavError(navigateBastion(s, opts({ userChoice: '' })), 'ip-rejected')
  assert.match(err.message, /没被堡垒机接受/)
})

test('主菜单认不出来 → main-menu 错误（含 hints 指引）；不会把目标机地址盲打进未知界面', async () => {
  const s = new FakeNavSession('', () => undefined) // 什么都不回
  const err = await expectNavError(navigateBastion(s, { host: HOST, hints: H, timing: FAST }), 'main-menu')
  assert.match(err.message, /没认出堡垒机主菜单/)
  assert.match(err.message, /menuHints\.jsonc/)
  assert.match(err.message, /hostPrompt/)
  assert.deepEqual(s.writes, [], '认不出主菜单时绝不能写目标机')
})

test('主菜单认不出来 + allowHostFallback：按旧行为兜底继续（写目标机）', async () => {
  const s = new FakeNavSession('my-custom-menu> ', (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n` + REAL_USER_MENU)
    else if (w === '1\r') self.push('\r\n' + SHELL)
  })
  const r = await navigateBastion(s, { host: HOST, hints: H, timing: FAST, userChoice: '1', allowHostFallback: true })
  assert.equal(r.trace.fallbackHost, true)
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r'])
})

test('输完目标机后什么都没认出来 → after-host 错误（含建议补充的 hints 组）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n欢迎使用本系统，请稍候…\r\n`)
  })
  const err = await expectNavError(navigateBastion(s, { host: HOST, hints: H, timing: FAST, userChoice: '1' }), 'after-host')
  assert.match(err.message, /没认出任何界面/)
  assert.match(err.message, /欢迎使用本系统/, '错误里要带屏幕尾部原文')
  assert.match(err.message, /userPrompt/)
  assert.match(err.message, /shellPrompt/)
  assert.deepEqual(s.writes, [`${HOST}\r`], '认不出界面时不该盲发 userChoice')
})

test('after-host 超时 + fallbackOnUnknown：按旧行为兜底发 userChoice 再等 shell', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push(`Opt> Opt> ${HOST}\r\n某个认不出来的菜单\r\n`)
    else if (w === '1\r') self.push('\r\n' + SHELL)
  })
  const r = await navigateBastion(s, { host: HOST, hints: H, timing: FAST, userChoice: '1', fallbackOnUnknown: true })
  assert.equal(r.trace.fallbackUser, true)
  assert.deepEqual(s.writes, [`${HOST}\r`, '1\r'])
  assert.equal(r.userSelected, true)
  assert.equal(r.trace.shell, true)
})

test('选完用户后等不到 shell 提示符 → shell-timeout 错误（附屏幕尾部与提示符规则指引）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push('\r\n' + REAL_USER_MENU)
    else if (w === '1\r') self.push('\r\n权限不足，登录被拒绝\r\n')
  })
  const err = await expectNavError(navigateBastion(s, opts({ userChoice: '1' })), 'shell-timeout')
  assert.match(err.message, /没等到目标机 shell 提示符/)
  assert.match(err.message, /权限不足，登录被拒绝/, '错误里要带屏幕尾部原文')
  assert.match(err.message, /shellPrompt/)
  assert.match(err.message, /userChoice/, '要提示管理员账号把 userChoice 留空')
})

test('会话在等提示符期间被关闭 → shell-timeout，并注明会话已关闭', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, (w, self) => {
    if (w === `${HOST}\r`) self.push('\r\n' + REAL_USER_MENU)
    else if (w === '1\r') setTimeout(() => self.close(), 5)
  })
  const err = await expectNavError(navigateBastion(s, opts({ userChoice: '1' })), 'shell-timeout')
  assert.match(err.message, /会话已关闭/)
})

test('目标机地址为空 → bad-host（不写任何东西）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU)
  const err = await expectNavError(navigateBastion(s, { host: '   ', hints: H, timing: FAST }), 'bad-host')
  assert.match(err.message, /目标机地址为空/)
  assert.deepEqual(s.writes, [])
})

// ───────────────────────── 自定义 hints ─────────────────────────

test('自定义菜单文案：补了 hints 就能走（不依赖内置规则）', async () => {
  const hints: MenuHints = {
    ...H,
    hostPrompt: ['我的堡垒机专用提示'],
    hostPromptLoose: [],
    userPrompt: ['选账号:'],
    // 注意：tailText 会去掉行尾空白，提示符正则要写 `\s*$` 而不是硬编码尾随空格
    shellPrompt: ['root@my-box:~#\\s*$']
  }
  const s = new FakeNavSession('欢迎\n我的堡垒机专用提示\n', (w, self) => {
    if (w === `${HOST}\r`) self.push('选账号: 1=root 2=ops\n')
    else if (w === '2\r') self.push('\r\nroot@my-box:~# ')
  })
  const r = await navigateBastion(s, { host: HOST, hints, timing: FAST, userChoice: '2' })
  assert.deepEqual(s.writes, [`${HOST}\r`, '2\r'])
  assert.equal(r.trace.afterHost, 'userPrompt')
  assert.equal(r.trace.shell, true)
})

test('错误信息里的 hints 文件位置指向共享目录（~/.bastionshell/menuHints.jsonc）', async () => {
  const s = new FakeNavSession(REAL_HOST_MENU, () => undefined)
  const err = await expectNavError(navigateBastion(s, { host: HOST, hints: H, timing: FAST, userChoice: '1' }), 'after-host')
  assert.match(err.message, /~\/\.bastionshell\/menuHints\.jsonc/)
})
