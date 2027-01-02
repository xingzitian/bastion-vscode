// CLI / engine 跳板机（jump / aliases / 多跳 forwardOut / 部署预检 / uiServer）单测与本地真 ssh2 多跳联调。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import { Server as SshServer } from 'ssh2'
import { WebSocket } from 'ws'
import { connectProfile, connectSshClient, resolveEngineJumpHops } from '../engine/connect'
import { findProfile, loadProfiles, type EngineProfile } from '../engine/profiles'
import { findEngineProfile, prepareDeployTask } from '../engine/deployEngine'
import { startUiServer } from '../cli/uiServer'
import { cleanupTempHome, useTempHome } from '../testkit/env'

const home = useTempHome()
const sharedDir = path.join(home, '.bastionshell')
process.env.BASTIONSHELL_SHARED_DIR = sharedDir

after(() => {
  delete process.env.BASTIONSHELL_SHARED_DIR
  cleanupTempHome(home)
})

function makeHostKey(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  return privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
}

interface TestSshNode {
  port: number
  forwardedTo: Array<{ host: string; port: number }>
  close(): Promise<void>
}

/** 启动本地真实 ssh2 Server：支持密码认证、tcpip 转发（做跳板机）与 shell（做目标机） */
async function startTestSshServer(opts: {
  username: string
  password: string
  bannerText?: string
  allowForward?: boolean
}): Promise<TestSshNode> {
  const forwardedTo: Array<{ host: string; port: number }> = []
  const sockets = new Set<net.Socket>()
  const server = new SshServer({ hostKeys: [makeHostKey()] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === opts.username && ctx.password === opts.password) {
        ctx.accept()
      } else {
        ctx.reject(['password'])
      }
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (!opts.allowForward) {
          reject()
          return
        }
        forwardedTo.push({ host: info.destIP, port: info.destPort })
        const upstream = net.connect(info.destPort, info.destIP)
        sockets.add(upstream)
        upstream.on('close', () => sockets.delete(upstream))
        upstream.on('connect', () => {
          const ch = accept()
          upstream.pipe(ch).pipe(upstream)
          ch.on('close', () => upstream.destroy())
          upstream.on('close', () => ch.close())
        })
        upstream.on('error', () => {
          reject()
          upstream.destroy()
        })
      })
      client.on('session', (accept) => {
        const session = accept()
        session.on('pty', (acceptPty) => acceptPty?.())
        session.on('shell', (acceptShell) => {
          const stream = acceptShell()
          stream.write(opts.bannerText ?? 'user@target:~$ ')
          stream.on('data', (d: Buffer) => {
            const text = d.toString('utf8')
            if (text.includes('PING')) {
              stream.write('PONG-MULTI-HOP\r\nuser@target:~$ ')
            } else {
              stream.write(d)
            }
          })
        })
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    forwardedTo,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

// ───────────────────────── profiles 解析 ─────────────────────────

test('engine/profiles：读取 jump 与 aliases，findProfile 支持精确名/忽略大小写/别名/host', () => {
  fs.mkdirSync(sharedDir, { recursive: true })
  const file = path.join(sharedDir, 'profiles.jsonc')
  fs.writeFileSync(
    file,
    JSON.stringify([
      {
        name: 'JumpRoot',
        host: '10.0.0.1',
        port: 2222,
        username: 'ops',
        authMethod: 'password',
        mode: 'direct',
        aliases: ['jr', 'gateway']
      },
      {
        name: 'IntranetApp',
        host: '10.0.0.99',
        port: 22,
        username: 'deploy',
        authMethod: 'password',
        mode: 'direct',
        jump: 'jr',
        aliases: ['app']
      }
    ]),
    'utf8'
  )

  const list = loadProfiles(file)
  assert.equal(list.length, 2)
  assert.deepEqual(list[0].aliases, ['jr', 'gateway'])
  assert.equal(list[0].jump, undefined)
  assert.equal(list[1].jump, 'jr')
  assert.deepEqual(list[1].aliases, ['app'])

  assert.equal(findProfile('JumpRoot', file)?.name, 'JumpRoot')
  assert.equal(findProfile('jumproot', file)?.name, 'JumpRoot')
  assert.equal(findProfile('GATEWAY', file)?.name, 'JumpRoot')
  assert.equal(findProfile('app', file)?.name, 'IntranetApp')
  assert.equal(findProfile('10.0.0.99', file)?.name, 'IntranetApp')
})

// ───────────────────────── resolveEngineJumpHops ─────────────────────────

test('resolveEngineJumpHops：多跳顺序、别名解析、成环/缺失/bastion 跳板报错', async () => {
  const profiles: EngineProfile[] = [
    { name: 'hop1', host: '10.0.0.1', port: 22, username: 'u1', authMethod: 'password', mode: 'direct', aliases: ['h1'] },
    { name: 'hop2', host: '10.0.0.2', port: 22, username: 'u2', authMethod: 'password', mode: 'direct', jump: 'h1' },
    { name: 'target', host: '10.0.0.3', port: 22, username: 'u3', authMethod: 'password', mode: 'direct', jump: 'hop2' },
    { name: 'bastion-hop', host: '10.0.0.4', port: 22, username: 'u4', authMethod: 'password', mode: 'bastion' },
    { name: 'via-bastion', host: '10.0.0.5', port: 22, username: 'u5', authMethod: 'password', mode: 'direct', jump: 'bastion-hop' },
    { name: 'cycA', host: '10.0.0.6', port: 22, username: 'u6', authMethod: 'password', mode: 'direct', jump: 'cycB' },
    { name: 'cycB', host: '10.0.0.7', port: 22, username: 'u7', authMethod: 'password', mode: 'direct', jump: 'cycA' },
    { name: 'missing-jump', host: '10.0.0.8', port: 22, username: 'u8', authMethod: 'password', mode: 'direct', jump: 'nope' }
  ]

  const asked: string[] = []
  const hops = await resolveEngineJumpHops(profiles[2], {
    profiles,
    hopSecret: async (h) => {
      asked.push(h.name)
      return `pw-${h.name}`
    }
  })
  assert.deepEqual(
    hops.map((h) => [h.profile.name, h.password]),
    [
      ['hop1', 'pw-hop1'],
      ['hop2', 'pw-hop2']
    ],
    '返回根跳板 → 紧邻目标跳板顺序，并逐跳调用 hopSecret'
  )
  assert.deepEqual(asked, ['hop1', 'hop2'])

  await assert.rejects(() => resolveEngineJumpHops(profiles[4], { profiles }), /只支持直连档案当跳板/)
  await assert.rejects(() => resolveEngineJumpHops(profiles[5], { profiles }), /跳板链成环/)
  await assert.rejects(() => resolveEngineJumpHops(profiles[7], { profiles }), /找不到跳板机档案「nope」/)
})

// ───────────────────────── deployEngine 跳板链预检 & 别名 ─────────────────────────

test('deployEngine：findEngineProfile 认别名；prepareDeployTask 开跑前校验跳板链', () => {
  const profiles: EngineProfile[] = [
    { name: 'hop', host: '10.0.0.1', port: 22, username: 'u', authMethod: 'key', mode: 'direct', aliases: ['gw'] },
    { name: 'app', host: '10.0.0.2', port: 22, username: 'u', authMethod: 'key', mode: 'direct', jump: 'gw', aliases: ['web'] },
    { name: 'broken', host: '10.0.0.3', port: 22, username: 'u', authMethod: 'key', mode: 'direct', jump: 'missing-hop' }
  ]
  assert.equal(findEngineProfile(profiles, 'web')?.name, 'app')
  assert.equal(findEngineProfile(profiles, 'GW')?.name, 'hop')

  const okPrep = prepareDeployTask(
    { id: 't1', name: '正常跳板任务', profileId: 'web', hosts: [], uploads: [], preCommand: [], script: ['echo ok'], userChoice: '1' },
    [],
    profiles
  )
  assert.deepEqual(okPrep.errors, [])

  const badPrep = prepareDeployTask(
    { id: 't2', name: '坏跳板任务', profileId: 'broken', hosts: [], uploads: [], preCommand: [], script: ['echo ok'], userChoice: '1' },
    [],
    profiles
  )
  assert.equal(badPrep.errors.length, 1)
  assert.match(badPrep.errors[0], /找不到跳板机档案「missing-hop」/)
})

// ───────────────────────── 真实多跳 SSH 隧道联调（jump1 → jump2 → target） ─────────────────────────

test('connectProfile / connectSshClient：真实两跳 SSH 转发（jump1 → jump2 → target）、known_hosts 写入与错误归因', async () => {
  const jump1 = await startTestSshServer({ username: 'u1', password: 'p1', allowForward: true })
  const jump2 = await startTestSshServer({ username: 'u2', password: 'p2', allowForward: true })
  const target = await startTestSshServer({ username: 'u3', password: 'p3', allowForward: false })
  const khFile = path.join(home, 'jump-known-hosts')

  try {
    const profiles: EngineProfile[] = [
      { name: 'j1', host: '127.0.0.1', port: jump1.port, username: 'u1', authMethod: 'password', mode: 'direct', aliases: ['root-hop'] },
      { name: 'j2', host: '127.0.0.1', port: jump2.port, username: 'u2', authMethod: 'password', mode: 'direct', jump: 'root-hop' },
      { name: 'tgt', host: '127.0.0.1', port: target.port, username: 'u3', authMethod: 'password', mode: 'direct', jump: 'j2' }
    ]
    const secretMap: Record<string, string> = { j1: 'p1', j2: 'p2', tgt: 'p3' }

    const conn = await connectProfile(profiles[2], {
      password: 'p3',
      profiles,
      hopSecret: (h) => secretMap[h.name],
      hostKey: 'known_hosts',
      knownHostsFile: khFile
    })
    assert.equal(conn.jumpClients.length, 2, '保留两跳中间 client')
    assert.equal(jump1.forwardedTo.length, 1)
    assert.equal(jump1.forwardedTo[0].port, jump2.port, 'jump1 转发到 jump2')
    assert.equal(jump2.forwardedTo.length, 1)
    assert.equal(jump2.forwardedTo[0].port, target.port, 'jump2 转发到 target')

    // 确认真正打通了目标 shell
    const reply = await new Promise<string>((resolve) => {
      let buf = ''
      conn.channel.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        if (buf.includes('PONG-MULTI-HOP')) resolve(buf)
      })
      conn.channel.write('PING\n')
    })
    assert.match(reply, /PONG-MULTI-HOP/)

    // known_hosts 应记录 3 台主机（2 个跳板 + 1 个目标）
    const khLines = fs.readFileSync(khFile, 'utf8').trim().split('\n')
    assert.equal(khLines.length, 3, '每跳与目标均写入 known_hosts')

    // 关闭目标 client → 中间跳板一并清理
    conn.client.end()

    // 跳板认证失败：错误必须明确带上跳板名
    await assert.rejects(
      () =>
        connectSshClient(profiles[2], {
          password: 'p3',
          profiles,
          hopSecret: (h) => (h.name === 'j1' ? 'WRONG' : secretMap[h.name]),
          hostKey: 'off'
        }),
      /跳板机「j1」连接失败/
    )
  } finally {
    await target.close()
    await jump2.close()
    await jump1.close()
  }
})

// ───────────────────────── uiServer：GET /api/profiles + WS control jump ─────────────────────────

test('uiServer：GET /api/profiles 暴露 jump/aliases；WS control 支持经跳板机建连', async () => {
  const jump = await startTestSshServer({ username: 'uj', password: 'pj', allowForward: true })
  const target = await startTestSshServer({ username: 'ut', password: 'pt', allowForward: false })

  fs.mkdirSync(sharedDir, { recursive: true })
  fs.writeFileSync(
    path.join(sharedDir, 'profiles.jsonc'),
    JSON.stringify([
      { name: 'ui-jump', host: '127.0.0.1', port: jump.port, username: 'uj', authMethod: 'password', mode: 'direct', aliases: ['uj-alias'] },
      { name: 'ui-target', host: '127.0.0.1', port: target.port, username: 'ut', authMethod: 'password', mode: 'direct', jump: 'uj-alias' }
    ]),
    'utf8'
  )

  const srv = await startUiServer({
    port: 0,
    hostKey: 'off',
    secrets: async (name) => (name === 'ui-jump' ? 'pj' : '')
  })
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/profiles`)
    assert.equal(res.status, 200)
    const list = (await res.json()) as Array<{ name: string; jump: string; aliases: string[] }>
    const byName = new Map(list.map((p) => [p.name, p]))
    assert.equal(byName.get('ui-jump')?.jump, '')
    assert.deepEqual(byName.get('ui-jump')?.aliases, ['uj-alias'])
    assert.equal(byName.get('ui-target')?.jump, 'uj-alias')

    // WS control 经 ui-jump 跳板连 target
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    const connectedMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as Record<string, unknown>
        if (m.type === 'connected') resolve(m)
        else if (m.type === 'error') reject(new Error(String(m.message)))
      })
      ws.send(
        JSON.stringify({
          type: 'control',
          connId: 'c-jump',
          profile: 'ui-target',
          host: '127.0.0.1',
          port: target.port,
          user: 'ut',
          password: 'pt',
          jump: 'uj-alias'
        })
      )
    })
    assert.equal(connectedMsg.type, 'connected')
    assert.equal(connectedMsg.connId, 'c-jump')
    assert.equal(jump.forwardedTo.length, 1)
    assert.equal(jump.forwardedTo[0].port, target.port, 'uiServer control 确实经过 ui-jump 转发到目标')
    ws.close()
  } finally {
    await srv.close()
    await target.close()
    await jump.close()
  }
})
