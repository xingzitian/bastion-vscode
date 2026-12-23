// 连接调试（-v/-vv/-vvv）端到端（本地假 SSH 服务器，不碰网络）：
//   - 真 SharedConnection + 真 ssh2 握手：阶段时间线（TCP→KEX→认证→MFA→shell）、-vvv 的 ssh2 行、脱敏
//   - 认证失败：✘ 阶段收尾、不泄露密码/动态码
//   - 「卡住时中途开 -v」：TCP 连上但服务器不回任何字节 → 5 秒内出「⏳ 仍在等 SSH 握手」
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Server } from 'ssh2'
import { setDebugLevel } from '../log'
import { SharedConnection } from '../connection'
import type { ConnectionProfile } from '../profiles'

const vscodeMod = require('vscode') as { window: { createOutputChannel: (n: string) => unknown } }
const lines: string[] = []
const origCreateOutputChannel = vscodeMod.window.createOutputChannel
vscodeMod.window.createOutputChannel = () => ({
  appendLine: (l: string) => lines.push(l),
  append(): void {},
  show(): void {},
  clear(): void {},
  dispose(): void {}
})

const realShared = process.env.BASTIONSHELL_SHARED_DIR
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-conn-debug-'))
process.env.BASTIONSHELL_SHARED_DIR = path.join(homeDir, '.bastionshell')

/** 测试用主机密钥（RSA 2048；只在本机 127.0.0.1 用） */
const hostKeyPem = crypto
  .generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  .privateKey

after(() => {
  setDebugLevel(0)
  vscodeMod.window.createOutputChannel = origCreateOutputChannel
  if (realShared === undefined) delete process.env.BASTIONSHELL_SHARED_DIR
  else process.env.BASTIONSHELL_SHARED_DIR = realShared
  try {
    fs.rmSync(homeDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

function profileFor(port: number, name = 'dbg-test'): ConnectionProfile {
  return { name, host: '127.0.0.1', port, username: 'root', authMethod: 'password', mode: 'direct' }
}

interface FakeSsh {
  port: number
  seen: { answers: string[]; shells: number }
  close: () => Promise<void>
}

/** 假 SSH 服务器：密码被拒 → keyboard-interactive 问动态码 → 接受后给 shell */
function startFakeSsh(opts: { otp: string; rejectAll?: boolean }): Promise<FakeSsh> {
  return new Promise((resolve) => {
    const seen = { answers: [] as string[], shells: 0 }
    const clients: Array<{ end: () => void }> = []
    const server = new Server({ hostKeys: [hostKeyPem] }, (client) => {
      clients.push(client)
      client.on('error', () => {})
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password') {
          return ctx.reject(['keyboard-interactive'])
        }
        if (ctx.method === 'keyboard-interactive') {
          ctx.prompt([{ prompt: 'MFA 动态码：', echo: false }], '二次验证', '请输入动态码', (answers: string[]) => {
            seen.answers.push(answers[0])
            if (!opts.rejectAll && answers[0] === opts.otp) ctx.accept()
            else ctx.reject()
          })
          return
        }
        return ctx.reject(['keyboard-interactive'])
      })
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.once('pty', (acceptPty: () => void) => acceptPty?.())
          session.once('shell', (acceptShell: () => NodeJS.WritableStream) => {
            const stream = acceptShell()
            seen.shells += 1
            stream.write('$ ')
          })
        })
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({
        port: addr.port,
        seen,
        close: () =>
          new Promise<void>((r) => {
            for (const c of clients) {
              try {
                c.end()
              } catch {
                /* ignore */
              }
            }
            try {
              server.close(() => r())
            } catch {
              r()
            }
          })
      })
    })
  })
}

test('扩展侧真握手（-vvv）：阶段时间线 + MFA 等待 + ssh2 行 + 密码/动态码不落日志', async () => {
  const srv = await startFakeSsh({ otp: '654321' })
  lines.length = 0
  setDebugLevel(3) // 先开级别再建连接（连接一构造就开始握手，第一行「▶ 连接…」不能被清掉）
  const conn = new SharedConnection(profileFor(srv.port), 'pw-secret-123', '')
  try {
    const mfaPrompts: string[] = []
    conn.setMfaPrompter(async (prompt) => {
      mfaPrompts.push(prompt)
      await sleep(60)
      return '654321'
    })
    await conn.waitReady()
    const stream = await conn.openShell(80, 24)
    await sleep(80)
    try {
      stream.close()
    } catch {
      /* ignore */
    }
    conn.end()
    await sleep(120)

    const text = lines.join('\n')
    const port = srv.port
    assert.match(text, new RegExp(`▶ 连接 root@127\\.0\\.0\\.1:${port}（档案 dbg-test）`), text)
    assert.match(text, new RegExp(`▶ 等 TCP 建连（127\\.0\\.0\\.1:${port}；上限 60s）`), text)
    assert.match(text, /✔ TCP 建连（\d+ms）/, text)
    assert.match(text, /▶ 等 SSH 握手（KEX \/ 算法协商）（等服务器标识 → 交换算法 → 主机密钥；上限 60s）/, text)
    assert.match(text, /✔ SSH 握手（KEX \/ 算法协商）（\d+ms）/, text)
    assert.match(text, /▶ 等 SSH 认证（密码 \/ keyboard-interactive；上限 60s）/, text)
    assert.match(text, /· 服务器要求 keyboard-interactive（1 个提示）/, text)
    assert.match(text, /▶ 等 MFA 动态码输入（在终端里输入后回车（不超时；动态码每 30 秒刷新））/, text)
    assert.match(text, /✔ MFA 动态码输入（\d+ms）：已收到 6 位动态码/, text)
    assert.match(text, /✔ SSH 认证（\d+ms）：认证成功，连接可供复用/, text)
    assert.match(text, /▶ 等 打开 shell 通道（PTY）（80×24；上限 30s）/, text)
    assert.match(text, /✔ 打开 shell 通道（PTY）（\d+ms）/, text)
    assert.ok(/ssh2> /.test(text), `-vvv 应带 ssh2 协议级日志：\n${text.slice(0, 1200)}`)

    assert.equal(mfaPrompts.length, 1)
    assert.equal(srv.seen.answers[0], '654321', '动态码应真的提交给服务器')
    assert.equal(srv.seen.shells, 1, 'shell 通道应真的打开')
    assert.equal(text.includes('pw-secret-123'), false, '密码不能出现在调试日志里')
    assert.equal(text.includes('654321'), false, '动态码不能出现在调试日志里')
  } finally {
    setDebugLevel(0)
    try {
      conn.end()
    } catch {
      /* ignore */
    }
    await srv.close()
  }
})

test('扩展侧认证失败（-vv）：✘ 收尾阶段、-vv 不带 ssh2 行、不泄露密码与动态码', async () => {
  const srv = await startFakeSsh({ otp: '654321' })
  lines.length = 0
  setDebugLevel(2)
  const conn = new SharedConnection(profileFor(srv.port, 'dbg-fail'), 'pw-wrong-999', '')
  try {
    conn.setMfaPrompter(async () => '000000')
    await assert.rejects(() => conn.waitReady())
    await sleep(80)
    const text = lines.join('\n')
    assert.match(text, /▶ 等 SSH 认证（密码 \/ keyboard-interactive；上限 60s）/, text)
    assert.match(text, /✘ SSH 认证 失败（\d+ms）：/, text)
    assert.match(text, /· SSH 错误级别：/, text)
    assert.equal(/ssh2> /.test(text), false, '-vv 不该出现 ssh2 协议级日志')
    assert.equal(text.includes('pw-wrong-999'), false, '密码不能出现在调试日志里')
    assert.equal(text.includes('000000'), false, '动态码不能出现在调试日志里')
  } finally {
    setDebugLevel(0)
    try {
      conn.end()
    } catch {
      /* ignore */
    }
    await srv.close()
  }
})

test('卡住时中途开 -v：TCP 连上但服务器不回数据 → 5 秒内出「⏳ 仍在等 SSH 握手」心跳', async () => {
  // 一个只 accept、永不回字节的 TCP 服务器：ssh2 会停在等服务器标识（KEX 之前）
  const sockets = new Set<net.Socket>()
  const stalled = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => {})
    // 故意不写任何数据
  })
  await new Promise<void>((r) => stalled.listen(0, '127.0.0.1', () => r()))
  const port = (stalled.address() as net.AddressInfo).port
  lines.length = 0
  setDebugLevel(0) // 先关着：一行都不该出
  const conn = new SharedConnection(profileFor(port, 'dbg-stall'), 'pw-stall-777', '')
  const readyP = conn.waitReady().catch(() => undefined)
  try {
    await sleep(350)
    assert.equal(lines.length, 0, '级别 0 时不该有调试行')

    setDebugLevel(1) // 卡住之后用户才打开 -v
    await sleep(5400) // 心跳每 5s 一次；等第一次心跳
    const text = lines.join('\n')
    assert.match(
      text,
      /⏳ 仍在等 SSH 握手（KEX \/ 算法协商）（已 5s \/ 上限 60s）/,
      `中途开 -v 后应出等待心跳：\n${text}`
    )
    assert.equal(/ssh2> /.test(text), false, '-v 不该出现 ssh2 协议级日志')
    assert.equal(text.includes('pw-stall-777'), false)
  } finally {
    try {
      conn.end()
    } catch {
      /* ignore */
    }
    await Promise.race([readyP, sleep(500)])
    setDebugLevel(0)
    for (const s of sockets) s.destroy()
    await new Promise<void>((r) => stalled.close(() => r()))
  }
})
