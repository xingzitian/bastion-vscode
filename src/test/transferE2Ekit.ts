// 本地真 SSH 测试台的端到端测试工具箱（不是测试文件本身：`npm test` 只认 *.test.js）。
//
// 连的是本地测试台（`tools/ssh-testbed/setup-wsl.sh`）：WSL 里一个只听 127.0.0.1:2222 的 sshd，
// 带 pty 的 shell —— 也就是堡垒机会话的形状；测试台装了 lrzsz（真 `rz`/`sz`），供
// `transferE2E` 与部署引擎 e2e 共用。不连任何真实机器。
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Client, type ClientChannel } from 'ssh2'
import { ZmodemSessionController, type OverwriteMode, type ZmodemEventPayload } from '../core/zmodem'
import { NodeFsZmodemIo } from '../core/zmodemIo'
import { detectPrompt } from '../core/menu'

export const SSH = process.env.BASTION_E2E_SSH
export const USER = process.env.BASTION_E2E_USER ?? 'bastiontest'
export const KEY = process.env.BASTION_E2E_KEY
export const REMOTE_BASE = process.env.BASTION_E2E_REMOTE_DIR ?? '/tmp/bastion-e2e/dst'
/** 重负载用例（大文件、多次重复）由这个开关控制，默认开着轻量版 */
export const HEAVY = process.env.BASTION_E2E_HEAVY === '1'

export const CAN_RUN = Boolean(SSH && KEY && fs.existsSync(KEY as string))
export const SKIP = CAN_RUN ? false : '没搭测试台（见 tools/ssh-testbed/setup-wsl.sh）'

export interface Rig {
  client: Client
  stream: ClientChannel
  /** 把 shell 的输出接到这里（zmodem 接管时把 pty 数据喂给控制器；null = 丢弃） */
  setSink(fn: ((d: Buffer) => void) | null): void
  exec(cmd: string): Promise<string>
  /** 带 stdin 的 exec（用来把一段数据写进远端，比如造一个"已传了一半"的文件） */
  execWithInput(cmd: string, input: Buffer): Promise<string>
  sftpRead(p: string): Promise<Buffer>
  sftpList(p: string): Promise<string[]>
  close(): void
}

/** 连上测试台，开一个带 pty 的 shell */
export function connectRig(): Promise<Rig> {
  const [host, portStr] = (SSH ?? '').split(':')
  const client = new Client()
  return new Promise<Rig>((resolve, reject) => {
    client.on('ready', () => {
      client.shell({ term: 'xterm-256color', cols: 120, rows: 40 }, (err, stream) => {
        if (err) {
          reject(err)
          return
        }
        let sink: ((d: Buffer) => void) | null = null
        stream.on('data', (d: Buffer) => {
          if (sink) sink(d)
        })
        const rig: Rig = {
          client,
          stream,
          setSink(fn) {
            sink = fn
          },
          execWithInput(cmd: string, input: Buffer) {
            return new Promise<string>((res, rej) => {
              client.exec(cmd, (e, s) => {
                if (e) {
                  rej(e)
                  return
                }
                let out = ''
                s.on('data', (d: Buffer) => (out += d.toString('utf8')))
                s.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
                s.on('close', () => res(out))
                s.end(input)
              })
            })
          },
          exec(cmd: string) {
            return new Promise<string>((res, rej) => {
              client.exec(cmd, (e, s) => {
                if (e) {
                  rej(e)
                  return
                }
                let out = ''
                s.on('data', (d: Buffer) => (out += d.toString('utf8')))
                s.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
                s.on('close', () => res(out))
              })
            })
          },
          sftpRead(p: string) {
            return new Promise<Buffer>((res, rej) => {
              client.sftp((e, sftp) => {
                if (e) {
                  rej(e)
                  return
                }
                sftp.readFile(p, (e2, data) => {
                  sftp.end()
                  if (e2) rej(e2)
                  else res(data)
                })
              })
            })
          },
          sftpList(p: string) {
            return new Promise<string[]>((res, rej) => {
              client.sftp((e, sftp) => {
                if (e) {
                  rej(e)
                  return
                }
                sftp.readdir(p, (e2, list) => {
                  sftp.end()
                  if (e2) rej(e2)
                  else res(list.map((x) => x.filename))
                })
              })
            })
          },
          close() {
            try {
              stream.close()
            } catch {
              /* ignore */
            }
            client.end()
          }
        }
        resolve(rig)
      })
    })
    client.on('error', reject)
    client.connect({
      host,
      port: Number(portStr || 22),
      username: USER,
      privateKey: fs.readFileSync(KEY as string),
      readyTimeout: 10000
    })
  })
}

/** 等远端 shell 的提示符出来（别抢跑：shell 还没就绪时写进去的 `rz` 会被吃掉） */
export function waitShellReady(_rig: Rig, ms = 900): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 等 pty 上出现 shell 提示符（`bastiontest@host:...$`）。
 *
 * 为什么必须等：`rz` 在本地 `close()` 返回 ≠ 远端 `rz` 已退出；提示符回来之前写进去的
 * `cd` / 下一条 `rz` 会被还没退出的 `rz` 当协议数据吃掉（扩展真机实测踩过）。
 */
async function waitForPrompt(getText: () => string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const t = getText()
    if (t && detectPrompt(t.slice(-2000), 'shellPrompt')) return true
    if (Date.now() >= deadline) return false
    await sleep(60)
  }
}

/**
 * 用**真实 ZMODEM（rz）**在测试台的 SSH pty 上上传文件 —— 给 `transferE2E` 的
 * `TransferSession.rzUpload` 用。
 *
 * 复用生产同一套 `ZmodemSessionController` + `NodeFsZmodemIo`：先让 pty 里的 shell `cd` 到
 * 目标目录（`rz` 落在 shell 当前目录；`pushPath` 的 `remoteDir` 探测走独立 exec 通道，
 * `cd` 不会保留到 pty），再写 `rz` 等远端 lrzsz 握手、逐文件发。测试台装了 lrzsz
 * （`tools/ssh-testbed/setup-wsl.sh`），所以走的是真 rz，不是打的桩。
 * 上传期间 pty 数据由控制器接管（`rig.setSink`），结束/失败都还原。
 */
export async function rzUploadViaRig(
  rig: Rig,
  paths: string[],
  mode: OverwriteMode = 'overwrite',
  remoteDir: string = REMOTE_BASE
): Promise<{ skipped: string[]; mode: OverwriteMode; error?: string }> {
  const skipped: string[] = []
  const eventErrors: string[] = []
  let tail = ''
  const collect = (d: Buffer): void => {
    tail += d.toString('utf8')
    if (tail.length > 64 * 1024) tail = tail.slice(-32 * 1024)
  }
  const zc = new ZmodemSessionController(
    `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    (d) => rig.stream.write(d),
    collect,
    new NodeFsZmodemIo(
      () => null,
      () => ''
    )
  )
  zc.on('event', (p: ZmodemEventPayload) => {
    if (p.type === 'skip' && p.name) skipped.push(p.name)
    else if (p.type === 'error' && p.message) eventErrors.push(p.message)
  })
  // 1) 等 shell 就绪，并切到目标目录（rz 落在 shell 的 cwd）
  rig.setSink(collect)
  await waitShellReady(rig)
  tail = ''
  rig.stream.write(`cd ${q(remoteDir)}\r`)
  await waitForPrompt(() => tail, 4000)
  // 2) 真 ZMODEM 上传；pty 数据交给控制器
  let error: string | undefined
  rig.setSink((d) => zc.consume(d))
  try {
    await zc.sendFiles(paths, { overwrite: mode, screenTail: () => tail.slice(-500) })
    // 3) 等远端 rz 退出、提示符回来（否则下一条 cd / rz 会被 rz 吃掉）
    await waitForPrompt(() => tail, 4000)
  } catch (e) {
    error = (e as Error)?.message ?? String(e)
  } finally {
    rig.setSink(null)
    try {
      zc.destroy()
    } catch {
      /* ignore */
    }
  }
  if (!error && eventErrors.length > 0) error = eventErrors.join('；')
  return { skipped, mode, ...(error ? { error } : {}) }
}

/** 造一个本地源目录（默认：a.txt + sub/b.txt） */
export function tmpSrc(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-e2e-'))
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello from windows\n')
  fs.mkdirSync(path.join(dir, 'sub'))
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'nested file\n')
  return dir
}

/** 造一个指定大小的随机二进制文件，返回 [路径, sha256] */
export function randomFile(dir: string, name: string, bytes: number): { file: string; sha256: string } {
  const crypto = require('crypto') as typeof import('crypto')
  const buf = crypto.randomBytes(bytes)
  const file = path.join(dir, name)
  fs.writeFileSync(file, buf)
  return { file, sha256: crypto.createHash('sha256').update(buf).digest('hex') }
}

export function sha256(buf: Buffer): string {
  const crypto = require('crypto') as typeof import('crypto')
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** 单引号包住，供远端 shell 用（文件名里可能有空格/引号） */
export function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 把远端文件读回来校验。
 *
 * 优先 sftp，但**不依赖它**：sftp-server 的位置各发行版不同（RHEL 系在 /usr/libexec/…），
 * 精简 sshd 配置里没配对就整条 sftp 都不可用 —— 实测在 AlmaLinux 上就是这么踩到的
 * （报 127，看起来像"传输失败"，其实是校验手段不可用）。退回 `base64` over exec 更稳。
 */
export async function readRemote(rig: Rig, p: string): Promise<Buffer> {
  try {
    return await rig.sftpRead(p)
  } catch {
    const out = await rig.exec(`base64 -w0 ${q(p)} 2>/dev/null || base64 ${q(p)}`)
    const b64 = out.replace(/\s+/g, '')
    if (b64) return Buffer.from(b64, 'base64')
    // ⚠️ 0 字节文件的 base64 输出本来就是空的 —— 不能当成"读不到"（踩过）。
    // 用大小确认它确实存在：
    const size = (await rig.exec(`wc -c < ${q(p)} 2>/dev/null`)).trim()
    if (size === '0') return Buffer.alloc(0)
    throw new Error(`读不到远端文件：${p}（sftp 与 base64 都失败，大小=${JSON.stringify(size)}）`)
  }
}

/** 列远端目录（同样不依赖 sftp） */
export async function listRemote(rig: Rig, p: string): Promise<string[]> {
  try {
    return await rig.sftpList(p)
  } catch {
    const out = await rig.exec(`ls -1 ${q(p)}`)
    return out.split('\n').map((s) => s.trim()).filter(Boolean)
  }
}
