// 桌面「验本人」的完整状态机验收：没系统认证 → 引导设 PIN → 新进程里错误 PIN 被拒 → 正确 PIN 通过。
//
// 用法：npm run e2e:verify
// 安全：如果本机**已经**有 vault-lock.json（你自己的 PIN），脚本只读不写、也不删。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const EXE = 'C:\\Users\\Administrator\\Desktop\\BastionShell-0.9.3\\BastionShell.exe'
const LOCK = path.join(os.homedir(), '.bastionshell', 'vault-lock.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = []
const ok = (n, x = '') => out.push(`PASS  ${n}${x ? '  ' + x : ''}`)
const bad = (n, w) => out.push(`FAIL  ${n}  ${w}`)

let app = null
async function start() {
  app = spawn(EXE, [], { env: { ...process.env, BASTIONSHELL_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch('http://127.0.0.1:18090/api/profiles')).ok) return
    } catch {
      /* wait */
    }
    await sleep(250)
  }
  throw new Error('后端没起来')
}
async function stop() {
  if (!app) return
  app.kill()
  app = null
  await sleep(6500)
}
async function post(body) {
  const r = await fetch('http://127.0.0.1:18090/api/verify-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  return r.json()
}

const hadLock = fs.existsSync(LOCK)
try {
  await start()
  const g = await (await fetch('http://127.0.0.1:18090/api/verify-user')).json()
  ok('GET 可用性', `kind=${g.kind} hasPin=${g.hasPin}${g.reason ? ' · ' + String(g.reason).slice(0, 44) : ''}`)
  if (hadLock) throw new Error('这台机器原本就有 PIN 文件，跳过写操作（避免动到你的锁）')

  const r1 = await post({ reason: '查看「xzt」的密码' })
  if (r1.needSetup) ok('没 Hello 也没 PIN → 引导设置 PIN', String(r1.reason ?? '').slice(0, 40))
  else bad('首次验证', JSON.stringify(r1))

  const r2 = await post({ newPin: '482913' })
  if (r2.ok) ok('设置本地 PIN')
  else bad('设置 PIN', JSON.stringify(r2))

  const g2 = await (await fetch('http://127.0.0.1:18090/api/verify-user')).json()
  if (g2.hasPin && g2.kind === 'pin') ok('设置后 kind=pin / hasPin=true')
  else bad('设置后状态', JSON.stringify(g2))

  await stop()
  await start() // 新进程：内存里的"已解锁"必须清零

  const r3 = await post({ reason: '查看密码', pin: '000000' })
  if (!r3.ok && /PIN/.test(String(r3.reason ?? ''))) ok('错误 PIN 被拒（新进程里不会走缓存）', r3.reason)
  else bad('错误 PIN', JSON.stringify(r3))

  const r4 = await post({ reason: '查看密码', pin: '482913' })
  if (r4.ok) ok('正确 PIN 通过', `kind=${r4.kind}`)
  else bad('正确 PIN', JSON.stringify(r4))

  const raw = fs.readFileSync(LOCK, 'utf8')
  if (!raw.includes('482913') && raw.includes('scrypt')) ok('锁文件只有哈希（没有 PIN 明文）')
  else bad('锁文件', raw.slice(0, 120))
} catch (e) {
  bad('验收整体', e instanceof Error ? e.message : String(e))
} finally {
  await stop()
  if (!hadLock) {
    try {
      fs.rmSync(LOCK, { force: true })
    } catch {
      /* ignore */
    }
  }
  console.log(out.join('\n'))
  console.log(`\nTOTAL pass=${out.filter((r) => r.startsWith('PASS')).length} fail=${out.filter((r) => r.startsWith('FAIL')).length}`)
  process.exit(out.some((r) => r.startsWith('FAIL')) ? 1 : 0)
}
