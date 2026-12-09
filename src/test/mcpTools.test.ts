// MCP 工具层：定义与分发。
//
// 这里有一条**契约测试**是刻意加的：MCP 工具名必须和 package.json 里
// `languageModelTools` 的名字**完全一致**。两条路各起一个名字的话，文档、
// 提示词、用户心智都会分叉，所以用测试钉死。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MCP_INSTRUCTIONS, MCP_TOOL_DEFS, UnknownToolError, createToolDispatch, type McpSessionApi } from '../core/mcpTools'
import { toMcpTool } from '../core/mcpServer'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pkg = require('../../package.json') as {
  contributes: { languageModelTools: { name: string }[] }
}

function fakeApi(over: Partial<McpSessionApi> = {}): McpSessionApi {
  return {
    listSessions: async () => '当前堡垒机会话（2 个）：\n- deploy@10.0.0.1\n- deploy@10.0.0.2',
    listProfiles: async () => '可用的连接档案（1 个）：\n- 生产（deploy@10.0.0.10:22，堡垒机，提权习惯=sudo）',
    use: async (i) => `已绑定 `,
    exec: async () => ({ text: 'hello from remote', structured: { status: 'completed', exitCode: 0 } }),
    wait: async (i) => ({ text: '等作业 ' + (i.jobId ?? '') }),
    job: async (i) => ({ text: '作业日志 ' + (i.jobId ?? '') }),
    cancel: async (i) => ({ text: '已取消 ' + (i.jobId ?? '') }),
    resumeTask: async (i) => ({ text: '续跑 ' + (i.jobId ?? '') }),
    connect: async (i) => `已连接到目标 ${i.host}`,
    habits: async () => '当前个人习惯（全局）：\n- 提权方式：ask',
    health: async () => '端点自检：正常',
    tail: async () => '屏幕：\n[deploy@h ~]$ ',
    push: async () => '已上传 a.txt',
    write: async (i) => `已写入 ${i?.path ?? ''}（${String(i?.content ?? '').length} 字节）`,
    read: async (i) => `内容 ${i?.path ?? ''}`,
    pull: async () => '已下载 b.txt',
    ...over
  }
}

test('MCP 是唯一入口：工具集合就是这 15 个（Copilot 直连那套已删除）', () => {
  assert.deepEqual(
    MCP_TOOL_DEFS.map((t) => t.name).sort(),
    [
      'bastion_cancel',
      'bastion_connect',
      'bastion_exec',
      'bastion_habits',
      'bastion_health',
      'bastion_job',
      'bastion_listProfiles',
      'bastion_listSessions',
      'bastion_pull',
      'bastion_push',
      'bastion_read',
      'bastion_tail',
      'bastion_use',
      'bastion_wait',
      'bastion_write'
    ],
    '增删工具要同步改这里、docs/cli.md 与 README'
  )
})

test('工具定义齐全：名字唯一、有说明、有 inputSchema、只读标记正确', () => {
  assert.equal(MCP_TOOL_DEFS.length, 15, 'P0a 的 wait/job/cancel + 0.4.1 的 write/read')

  const names = MCP_TOOL_DEFS.map((t) => t.name)
  assert.equal(new Set(names).size, names.length, '工具名不能重复')

  for (const t of MCP_TOOL_DEFS) {
    assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/, `工具名要符合 MCP 规范：${t.name}`)
    assert.ok(t.title.length > 0, `${t.name} 缺 title`)
    // 说明是给模型看的：太短的说明等于没说清楚什么时候用
    assert.ok(t.description.length > 40, `${t.name} 的说明太短（模型会不知道怎么用）`)
    assert.equal((t.inputSchema as { type?: string }).type, 'object', `${t.name} 的 inputSchema 必须是 object`)
  }

  const readOnly = MCP_TOOL_DEFS.filter((t) => t.readOnly).map((t) => t.name)
  assert.deepEqual(readOnly, ['bastion_listSessions', 'bastion_health', 'bastion_tail', 'bastion_listProfiles', 'bastion_wait', 'bastion_job', 'bastion_read'])
})

test('有副作用的工具没被标成只读（标错＝客户端不再弹确认）', () => {
  for (const name of ['bastion_exec', 'bastion_connect', 'bastion_habits', 'bastion_push', 'bastion_pull']) {
    const def = MCP_TOOL_DEFS.find((t) => t.name === name)!
    assert.equal(def.readOnly, false, `${name} 有副作用，不能标只读`)
  }
})

test('tools/list 的形状：annotations.readOnlyHint 跟着 readOnly 走', () => {
  const listed = MCP_TOOL_DEFS.map((d) => toMcpTool(d) as { name: string; annotations: { readOnlyHint: boolean } })
  for (const t of listed) {
    const def = MCP_TOOL_DEFS.find((d) => d.name === t.name)!
    assert.equal(t.annotations.readOnlyHint, def.readOnly)
  }
  assert.equal(listed.find((t) => t.name === 'bastion_listSessions')!.annotations.readOnlyHint, true)
  assert.equal(listed.find((t) => t.name === 'bastion_exec')!.annotations.readOnlyHint, false)
})

test('exec 的 schema 要求 command 必填', () => {
  const exec = MCP_TOOL_DEFS.find((t) => t.name === 'bastion_exec')!
  const schema = exec.inputSchema as { required?: string[]; properties: Record<string, unknown> }
  assert.deepEqual(schema.required, ['command'])
  assert.ok(schema.properties.terminal, '多会话时要用 terminal 指定目标')
})

test('分发：只读工具直接回 api 结果', async () => {
  const dispatch = createToolDispatch(fakeApi())
  const r = await dispatch('bastion_listSessions', {})
  assert.equal(r.text.includes('deploy@10.0.0.1'), true)
  assert.equal(r.isError, undefined)
})

test('分发：未知工具抛 UnknownToolError（HTTP 层翻成 -32602）', async () => {
  const dispatch = createToolDispatch(fakeApi())
  await assert.rejects(() => dispatch('bastion_rm_rf', {}), (e: unknown) => e instanceof UnknownToolError)
})

test('分发：高危命令的拒绝是**正常文本**，不是 isError（和语言模型工具那条路一致）', async () => {
  // 真实实现（aiSessionApi.execChecked）拦下高危命令时返回一段说明文字，
  // 而不是抛错 —— 语言模型工具那条路也是这么返回的。两条路必须一致：
  // 标成 isError 会让客户端把它显示成「工具坏了」，模型可能转而去试别的写法。
  const dispatch = createToolDispatch(
    fakeApi({ exec: async () => ({ text: '⚠️ 该命令包含高危操作，已被 BastionShell 拦截，不会执行。' }) })
  )
  const r = await dispatch('bastion_exec', { command: 'rm -rf /' })
  assert.equal(r.isError, undefined)
  assert.match(r.text, /拦截/)
})

test('分发：exec 缺 command 给的是「看得懂的错误」而不是抛异常', async () => {
  const dispatch = createToolDispatch(fakeApi())
  const r = await dispatch('bastion_exec', {})
  assert.equal(r.isError, true)
  assert.match(r.text, /需要 command/)
})

test('分发：exec 把 command 和 terminal 原样传给 api', async () => {
  let seen: { command?: string; terminal?: string } | undefined
  const dispatch = createToolDispatch(
    fakeApi({
      exec: async (i) => {
        seen = i
        return { text: 'ok' }
      }
    })
  )
  await dispatch('bastion_exec', { command: 'df -h', terminal: 'deploy@10.0.0.1' })
  assert.deepEqual(seen, {
    command: 'df -h',
    terminal: 'deploy@10.0.0.1',
    session: undefined,
    clientId: undefined,
    expectCursor: undefined,
    idempotencyKey: undefined,
    waitMs: undefined,
    quietMs: undefined,
    mode: undefined,
    background: false,
    logToFile: false,
    force: false,
    why: undefined,
    intentId: undefined
  })
})

test('分发：connect 缺 profile 也是可读错误', async () => {
  const dispatch = createToolDispatch(fakeApi())
  const r = await dispatch('bastion_connect', { host: '10.0.0.1' })
  assert.equal(r.isError, true)
  assert.match(r.text, /需要 profile/)
})

test('分发：habits 缺 action 时按 read 处理（模型常忘传）', async () => {
  let action: string | undefined
  const dispatch = createToolDispatch(
    fakeApi({
      habits: async (i) => {
        action = i.action
        return '习惯'
      }
    })
  )
  const r = await dispatch('bastion_habits', {})
  assert.equal(action, 'read')
  assert.equal(r.text, '习惯')
})

test('分发：connect 把 assetId 原样传给能力层（一个 IP 多条资产靠它选）', async () => {
  let seen: { profile?: string; host?: string; userChoice?: string; assetId?: string } | undefined
  const dispatch = createToolDispatch(
    fakeApi({
      connect: async (i) => {
        seen = i
        return '已连接'
      }
    })
  )
  await dispatch('bastion_connect', { profile: '生产', host: '10.0.0.1', userChoice: '2', assetId: '2' })
  // 注意 `ask:'fail'`：AI 这条路不能弹窗（会在 VS Code 那侧卡住等人点），
  // 遇到多条资产要返回结构化问题，让 AI 去问用户。
  assert.deepEqual(seen, {
    profile: '生产',
    host: '10.0.0.1',
    userChoice: '2',
    assetId: '2',
    clientId: undefined,
    ask: 'fail',
    as: undefined
  })

  // 不传就是 undefined（决策层据此去问人，而不是瞎猜一条）
  await dispatch('bastion_connect', { profile: '生产', host: '10.0.0.1' })
  assert.equal(seen!.assetId, undefined)
})

test('bastion_connect 的 schema 里有 assetId，并在说明里讲清「不要猜」', () => {
  const def = MCP_TOOL_DEFS.find((t) => t.name === 'bastion_connect')!
  const schema = def.inputSchema as { properties: Record<string, unknown> }
  assert.ok(schema.properties.assetId, '模型要能看到这个参数')
  assert.match(def.description, /assetId/)
  assert.match(def.description, /不要猜|不要猜/)
})

test('自检工具：AI 遇到「调用出错」时有地方可问（而不是放弃去让用户手工敲命令）', async () => {
  let called = 0
  const dispatch = createToolDispatch(
    fakeApi({
      health: async () => {
        called++
        return 'BastionShell MCP 端点自检\n- 端点：http://127.0.0.1:39311/mcp'
      }
    })
  )
  const r = await dispatch('bastion_health', {})
  assert.equal(called, 1)
  assert.match(r.text, /端点自检/)
  assert.equal(r.isError, undefined, '自检本身不该报错')
})

test('自检工具的说明里写了「先重试、再自检、最后让用户重启」这条自救路径', () => {
  const health = MCP_TOOL_DEFS.find((t) => t.name === 'bastion_health')!
  assert.equal(health.readOnly, true, '只读 → 客户端不会弹确认，AI 才敢在出错后调它')
  assert.match(health.description, /先调它|先调/)
  assert.match(health.description, /重试/)
  assert.match(health.description, /MCP: List Servers/)
  assert.match(health.description, /不要因为一次工具调用失败就让用户手工/)

  // 服务器说明里也要有这条路径（AI 在 initialize 就能读到）
  assert.match(MCP_INSTRUCTIONS, /原样重试一次/)
  assert.match(MCP_INSTRUCTIONS, /bastion_health/)
  assert.match(MCP_INSTRUCTIONS, /MCP: List Servers/)
})


test('分发：tail / push / pull 的参数原样传到能力层', async () => {
  const seen: Record<string, unknown> = {}
  const dispatch = createToolDispatch(
    fakeApi({
      tail: async (i) => {
        seen.tail = i
        return '屏幕'
      },
      push: async (i) => {
        seen.push = i
        return '已上传'
      },
      pull: async (i) => {
        seen.pull = i
        return '已下载'
      }
    })
  )
  await dispatch('bastion_tail', { terminal: 'deploy@10.0.0.1', lines: 20 })
  await dispatch('bastion_push', { localPath: 'D:/a.txt', remoteDir: '/opt/app' })
  await dispatch('bastion_pull', { remotePath: '/var/log/x.log' })
  assert.deepEqual(seen.tail, { terminal: 'deploy@10.0.0.1', lines: 20, session: undefined, clientId: undefined })
  assert.deepEqual(seen.push, { localPath: 'D:/a.txt', remoteDir: '/opt/app', terminal: undefined, session: undefined, clientId: undefined })
  assert.deepEqual(seen.pull, { remotePath: '/var/log/x.log', localDir: undefined, terminal: undefined, session: undefined, clientId: undefined })
})

test('分发：push / pull 缺关键参数时给可读错误，而不是抛异常', async () => {
  const dispatch = createToolDispatch(fakeApi())
  const p = await dispatch('bastion_push', {})
  assert.equal(p.isError, true)
  assert.match(p.text, /需要 localPath/)
  const q = await dispatch('bastion_pull', {})
  assert.equal(q.isError, true)
  assert.match(q.text, /需要 remotePath/)
})

test('写习惯的时机规则必须写在说明里（第一次观察到先别写、2~3 次再记、不符立刻改）', () => {
  const habits = MCP_TOOL_DEFS.find((t) => t.name === 'bastion_habits')!
  assert.match(habits.description, /第一次/)
  assert.match(habits.description, /先别写/)
  assert.match(habits.description, /2~3 次/)
  assert.match(habits.description, /立刻更正/)
  assert.match(habits.description, /错误记忆比没有记忆更糟/)

  const exec = MCP_TOOL_DEFS.find((t) => t.name === 'bastion_exec')!
  assert.match(exec.description, /第一次/)
  assert.match(MCP_INSTRUCTIONS, /2~3 次/)
})


test('分发：connect 的 as（连接时定别名）原样传给能力层', async () => {
  let seen: { as?: string } | undefined
  const dispatch = createToolDispatch(
    fakeApi({
      connect: async (i) => {
        seen = i
        return '已连接'
      }
    })
  )
  await dispatch('bastion_connect', { profile: '生产', host: '10.0.0.1', as: 'db1' })
  assert.equal(seen!.as, 'db1')
})
test('★ 元测试：dispatch 读的每个参数都必须在 schema 里声明（防止"代码加了、schema 忘了"）', async () => {
  for (const def of MCP_TOOL_DEFS) {
    const read = new Set<string>()
    const probe = new Proxy(
      {},
      {
        get(_t, key: string) {
          read.add(key)
          return 'probe'
        }
      }
    )
    const dispatch = createToolDispatch(fakeApi())
    try {
      await dispatch(def.name, probe as unknown as Record<string, unknown>)
    } catch {
      // 参数是假的，工具可能抛错 —— 我们要的只是"读了哪些键"
    }
    const props = Object.keys((def.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})
    const missing = [...read].filter((k) => !props.includes(k))
    assert.deepEqual(missing, [], `${def.name} 读了未声明的参数：${missing.join(', ')}（schema: ${props.join(', ')}）`)
  }
})
test('★ ctx.meta / ctx.headers 必须到达 health（同类接线 bug 已经犯过三次）', async () => {
  const seen: Array<Record<string, unknown>> = []
  const api = fakeApi({
    health: async (input) => {
      seen.push(input as Record<string, unknown>)
      return 'ok'
    }
  })
  const dispatch = createToolDispatch(api)
  await dispatch(
    'bastion_health',
    {},
    {
      clientId: 'c1',
      headers: { version: '2026-07-28', method: 'tools/call', name: 'bastion_health' },
      meta: { version: '2026-07-28', modern: true, declaresTasks: true, declaresElicitation: false }
    }
  )
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].headers, { version: '2026-07-28', method: 'tools/call', name: 'bastion_health' })
  assert.deepEqual(seen[0].meta, {
    version: '2026-07-28',
    modern: true,
    declaresTasks: true,
    declaresElicitation: false
  })
})
test('★ exec 的 why / intentId 必须原样交给 api（漏了不会报错，只表现为参数没生效）', async () => {
  let seen: Record<string, unknown> | undefined
  const dispatch = createToolDispatch(
    fakeApi({
      exec: async (i) => {
        seen = i as unknown as Record<string, unknown>
        return { text: 'ok' }
      }
    })
  )
  await dispatch('bastion_exec', { command: 'true', why: '重启服务', intentId: 'deploy-42' })
  assert.equal(seen?.why, '重启服务')
  assert.equal(seen?.intentId, 'deploy-42')
})
test('★ exec 的工具说明必须硬性要求 intentId 与 why（B 方案）', () => {
  const def = MCP_TOOL_DEFS.find((d) => d.name === 'bastion_exec')!
  assert.match(def.description, /必须传 why 与 intentId/)
  assert.match(def.description, /同一次任务里的所有 exec 必须复用同一个值/)
  assert.match(def.description, /按时间归并/, '要说明不传的后果')
})
test('bastion_write：把 path/content 原样交给 api.write（内容不进 shell）', async () => {
  const seen: { path?: string; content?: string }[] = []
  const api = fakeApi({
    write: async (i) => {
      seen.push({ path: i.path, content: i.content })
      return '已写入'
    }
  })
  const run = createToolDispatch(api)
  const r = await run('bastion_write', { path: '/tmp/x.sh', content: 'echo "a b"\n' })
  assert.equal(r.text, '已写入')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].path, '/tmp/x.sh')
  assert.equal(seen[0].content, 'echo "a b"\n', '内容必须一个字符都不改')
})

test('bastion_write：缺 path/content 时给出可读错误，不调 api', async () => {
  let called = 0
  const api = fakeApi({ write: async () => {
    called++
    return 'x'
  } })
  const run = createToolDispatch(api)
  const noPath = await run('bastion_write', { content: 'x' })
  assert.ok(noPath.isError || /path/.test(noPath.text), '要说清缺 path')
  const noContent = await run('bastion_write', { path: '/tmp/x' })
  assert.ok(noContent.isError || /content/.test(noContent.text), '要说清缺 content')
  assert.equal(called, 0, '参数不全时不该调到 api')
})
