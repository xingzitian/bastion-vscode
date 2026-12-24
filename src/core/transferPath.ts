/**
 * **传输的标准工具**：所有"传文件"的入口最后都走这里。
 *
 * 为什么要有它（2026-09-14 的结论）：同一个动作以前有四套说法、四个入口 ——
 *   · 实现：rz / rz -y / rz -E（覆盖模式三件套）、目录要 rsync（0.4.24 已移除，改打包 tar/zip）、部署里另有一套
 *   · 入口：右键上传、粘本地路径、部署任务 uploads、传输历史重试、AI 的 bastion_push
 *   · 结果：状态栏进度、传输历史、部署报告、给 AI 的文本 —— 四套话术
 * 人和 AI 都记不清"到底哪条路、成没成"。所以这里收敛成：
 *
 *   **一个入口** `pushPath()` / `pullPath()`
 *   **一套词汇** 跳过 / 覆盖 / 改名（`rz -y`、`rz -E` 都是实现细节）
 *   **一份证据** 传完回读远端（哈希 + 大小 + 路径），成功失败都有依据
 *
 * 通道选择（**自动**，并把"用了哪条、为什么"明确告诉调用方）：
 *   上传：SFTP → `rz`（装了 lrzsz）
 *   下载：SFTP → `sz`
 *
 *   **没有 base64 降级**（2026-12-09 删除）：从没遇到真需要的场景，心智负担太大；
 *   真需要时让 AI 自己分块传，别做成隐藏行为。
 *   目录：先本地 `tar -czf` 打包 → 传 → 远端 `tar -xzf` 解开 → 清理临时包
 *
 * 堡垒机那条链路的现实：**目标机在堡垒机后面，只给了我们一条交互式 shell**，
 * 所以端口转发都用不上 —— SFTP 或 rz/sz 是仅有的两条路
 * （目录请打包 tar/zip 或走部署任务；rsync 已移除）。
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { shQuote } from './shellQuote'
import { fmtBytes } from './format'
import * as crypto from 'crypto'
import { globSafe, judgeUpload, md5Hex, remoteInfo, type ExecLike, type RemoteFileInfo } from './uploadVerify'
import type { OverwriteMode } from './zmodem'

/** sha256：给 bastion_write / bastion_read 核对"发出去的"和"读回来的"是同一份 */
function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

/** 传文件需要宿主提供的能力（真实实现是 BastionTerminal；测试里可以很薄） */
export interface TransferSession extends ExecLike {
  /** 会话名（日志 + 能力探测缓存 key） */
  readonly name: string
  /** 走 rz/sz 的通道；宿主没有 zmodem 就不能提供（那就只剩 SFTP 一条路） */
  rzUpload?(paths: string[]): Promise<{ skipped: string[]; mode: OverwriteMode; error?: string }>
  szDownload?(remotePath: string, localDir: string): Promise<{ ok: boolean; localPath?: string; message?: string }>
  /**
   * SFTP 通道（可选）。**直连档案优先用它**：复用同一条已认证连接（不再输 MFA）、
   * 零配置、不占 pty（不会打断终端里正在跑的东西）、支持断点续传。
   * 堡垒机档案默认不提供（sftp 可能落在堡垒机自己身上，见文件头注释）。
   */
  /**
   * 这条会话**允许**用 sftp 吗（同步判定，只看设置与档案模式，不发任何网络请求）。
   *
   * 为什么是同步的：2026-11-20 真机 —— 之前的 `sftpAvailable()` 会**打开一个通道**去探活，
   * 一次 push 竟然开 3 次（锁判断 / 能力探测 / 真传），既慢又会撞服务端 MaxSessions。
   * 现在改成：允许就直接拿 sftpPut 去试 —— **探测与传输合并成一次 open**。
   */
  sftpAllowed?(): boolean
  sftpPut?(
    localPath: string,
    remoteDir?: string
  ): Promise<{
    ok: boolean
    remotePath?: string
    message: string
    bytes?: number
    skipped?: boolean
    resumed?: boolean
    /** true = 这次失败是"打不开 sftp 通道"（该回退 rz），false/空 = 真实业务错误（别回退） */
    unsupported?: boolean
  }>
  sftpGet?(
    remotePath: string,
    localDir: string
  ): Promise<{
    ok: boolean
    localPath?: string
    message: string
    bytes?: number
    resumed?: boolean
    /** 同 sftpPut：true = 通道打不开，应回退 sz */
    unsupported?: boolean
  }>
  /** 当前生效的覆盖方式（来自 `bastion.uploadOverwrite`） */
  overwriteMode(): OverwriteMode
  log(msg: string): void
}

export type TransferMethod = 'sftp' | 'rz' | 'sz' | 'tar+rz'

export interface Capabilities {
  /** 直连档案优先走它：复用已认证连接、不占 pty、可续传 */
  sftp: boolean
  rz: boolean
  sz: boolean
  tar: boolean
  md5sum: boolean
  /** 探测失败时的原因（没探到 = 一律当作没有，走降级） */
  note?: string
}

export interface PushOutcome {
  ok: boolean
  method: TransferMethod
  /** 本机源文件（目录模式下是打包后的临时包路径） */
  localPath: string
  remotePath?: string
  bytes: number
  mode: OverwriteMode
  skipped?: boolean
  message: string
}

export interface PullOutcome {
  ok: boolean
  method: TransferMethod
  localPath?: string
  bytes?: number
  message: string
}

// ───────────────────────── 能力探测（每个会话探一次，缓存） ─────────────────────────

const capsCache = new Map<string, Capabilities>()

export async function probeCapabilities(session: TransferSession, refresh = false): Promise<Capabilities> {
  // SFTP 不靠远端命令探测（它是连接层能力）：由宿主回答"能不能开"。
  // 直连档案优先走它，所以这一步要放在最前面 —— 省掉 rz 的探测往返。
  // 同步判定（会不会用 sftp），**不打开任何通道** —— 探测与传输合并成一次 open
  const sftp = session.sftpAllowed?.() ?? false
  const cached = capsCache.get(session.name)
  // sftp 是连接层能力，可能因为设置/档案变化，所以缓存命中时也用最新值覆盖
  if (cached && !refresh) return { ...cached, sftp }
  const caps: Capabilities = { sftp, rz: false, sz: false, tar: false, md5sum: false }
  /**
   * 能力探测：**走 PATH（`command -v`，等价于 `where`）+ 哨兵 + 就绪握手 + 失败重试一次**。
   *
   * 真机教训（2026-11-20）：
   *   - 裸 `command -v` 输出会被 pty 的 ESC 序列糊住（第一行常带 `ESC[?2004l`），
   *     于是 `rz=` 那行解析不到 → 明明装了 `rz` 却报"无"；
   *   - 冷启动会话里 shell 还没画完提示符就发命令，输出直接是空的。
   *
   * 注意：**不写死 `/usr/bin/rz`** —— 工具可能装在 `/usr/local/bin`、`/opt/...`，
   * 甚至在 `~/.local/bin`。所以判断用 `command -v`（PATH 查找），这也是 `where` 的语义。
   */
  const probeOnce = async (): Promise<Record<string, boolean> | null> => {
    const out = await session.exec(
      [
        'echo __BS_PROBE_BEGIN__',
        'for c in rz sz tar md5sum; do',
        '  if command -v "$c" >/dev/null 2>&1; then echo "$c=1"; else echo "$c=0"; fi',
        'done',
        'echo __BS_PROBE_END__'
      ].join('\n')
    )
    const lines = out.split('\n').map((l) => l.trim())
    const b = lines.findIndex((l) => l.includes('__BS_PROBE_BEGIN__'))
    const e = lines.findIndex((l) => l.includes('__BS_PROBE_END__'))
    // 只认哨兵之间的行；拿不到哨兵就退回全量（老式 shell / 输出被截断时的兜底）
    const body = b >= 0 && e > b ? lines.slice(b + 1, e) : lines
    const found: Record<string, boolean> = {}
    for (const line of body) {
      const m = /(rz|sz|tar|md5sum)=(1|0|yes|no)/.exec(line)
      if (m) found[m[1]] = m[2] === '1' || m[2] === 'yes'
    }
    return Object.keys(found).length > 0 ? found : null
  }

  try {
    let found: Record<string, boolean> | null = null
    for (let attempt = 0; attempt < 2 && !found; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 800))
      found = await probeOnce()
      if (!found) session.log(`[transfer] 能力探测第 ${attempt + 1} 次没拿到结果（shell 可能还没就绪），重试`)
    }
    if (found) {
      caps.rz = found.rz === true
      caps.sz = found.sz === true
      caps.tar = found.tar === true
      caps.md5sum = found.md5sum === true
    } else {
      caps.note = '探测两次都没拿到结果（shell 可能还没就绪）——按"没有"处理并降级'
    }
  } catch (e) {
    caps.note = `探测失败：${(e as Error).message}`
  }
  session.log(
    `[transfer] 目标机能力：rz=${caps.rz ? '有' : '无'} sz=${caps.sz ? '有' : '无'} ` +
      `tar=${caps.tar ? '有' : '无'} md5sum=${caps.md5sum ? '有' : '无'}`
  )
  capsCache.set(session.name, caps)
  return caps
}

/** 测试/换会话时清缓存 */
export function clearCapabilities(name?: string): void {
  if (name) capsCache.delete(name)
  else capsCache.clear()
}

/** 纯逻辑：上传该用哪条通道（可单测） */
export function choosePushMethod(caps: Capabilities, isDir: boolean): TransferMethod | null {
  if (isDir) {
    // 目录暂时仍走"本地打包 → 传 → 远端解开"：SFTP 递归是第二步，先不引入新风险。
    if (!caps.tar) return null
    if (caps.rz) return 'tar+rz'
    return null
  }
  // 单文件：直连优先 SFTP（不占 pty、可续传、不依赖对端装没装 lrzsz）
  if (caps.sftp) return 'sftp'
  if (caps.rz) return 'rz'
  return null
}

/** 纯逻辑：下载该用哪条通道（可单测） */
export function choosePullMethod(caps: Capabilities): TransferMethod | null {
  if (caps.sftp) return 'sftp'
  if (caps.sz) return 'sz'
  return null
}

// ───────────────────────── 上传 ─────────────────────────

export async function pushPath(opts: {
  localPath: string
  remoteDir?: string
  session: TransferSession
  overwrite?: OverwriteMode
  /** 只允许某条通道（测试用；正常不用传） */
  forceMethod?: TransferMethod
}): Promise<PushOutcome> {
  const { session } = opts
  const localPath = opts.localPath.trim()
  const mode = opts.overwrite ?? session.overwriteMode()
  const fail = (message: string, method: TransferMethod = 'rz'): PushOutcome => ({
    ok: false,
    method,
    localPath,
    bytes: 0,
    mode,
    message
  })

  if (!localPath) return fail('错误：需要一个本机路径')
  if (!fs.existsSync(localPath)) return fail(`错误：本机找不到这个路径：${localPath}`)
  const st = fs.statSync(localPath)
  const isDir = st.isDirectory()
  const name = path.basename(localPath)

  // ── SFTP 优先，并且**完全不碰 shell** ─────────────────────────────────
  //
  // 2026-11-20 真机事故：sftp 挂在原来的链路上，导致 ①仍然先跑 `cd && pwd` 探测
  //   （那次 exec 返回空 → 目录被当成空 → 退回 home，`remoteDir: /tmp` 传成了 /root）；
  // ②仍然跑能力探测；③仍然锁键盘。而 sftp 根本不需要这些 ——
  // 目录用 sftp 自己的 realpath 解析，能力探测只跟 rz/sz/tar 有关。
  const sftpPut = session.sftpPut;
  // 这次 open 失败后，后续选通道不能再选 sftp（否则会绕回同一个坑）
  let sftpUnusable = false;
  // 只看"允许不允许"（同步，不发请求）；能不能用，交给这次 open 自己回答 ——
  // 探测与传输合并成**一次**通道打开（2026-11-20：之前一次 push 开 3 次，还会撞 MaxSessions）。
  if (!isDir && !opts.forceMethod && sftpPut && (session.sftpAllowed?.() ?? false)) {
    const wantDir = (opts.remoteDir ?? '').trim();
    const r = await sftpPut(localPath, wantDir || undefined);
    if (r.ok) {
      const flags = [r.resumed ? '断点续传' : '', r.skipped ? '远端已有同大小文件，跳过' : ''].filter(Boolean).join('，')
      return {
        ok: true,
        method: 'sftp',
        localPath,
        remotePath: r.remotePath,
        bytes: r.bytes ?? st.size,
        mode,
        skipped: r.skipped,
        message:
          `✅ 已上传：${name} → ${r.remotePath ?? '?'}（${fmtBytes(r.bytes ?? st.size)}）\n` +
          `通道：${methodLabel('sftp')}${flags ? `（${flags}）` : ''}`
      }
    }
    // 通道打不开（超时 / Channel open failure）→ 本次回退 rz；
    // 其它错误（目录不存在、无权限、大小不一致）是真实业务错误，**不能**偷偷换通道。
    if (!r.unsupported) return fail(`❌ SFTP 上传失败：${r.message}`, 'sftp')
    // 打不开 → 记住，别在后面选通道时又选回 sftp（否则两次都踩同一个坑）
    sftpUnusable = true
    session.log(`[transfer] SFTP 通道打不开（${r.message}）→ 本次回退 rz`)
  }


  // 目标目录：**必须在同一条命令里 `cd` + `pwd`**。
  //
  // ⚠️ 不能分成两条（2026-09-14 由端到端测试抓到的真 bug）：每条远端命令都可能是**独立的 shell**
  //    （非 pty 的 exec 就是这样），`cd` 不会保留，接着 `pwd` 会返回 $HOME ——
  //    文件被传到 home 目录，而校验因为"在同一个错地方自洽"还报成功。
  // 一条命令里 `cd && pwd` 对两种情况都正确：pty 常驻会话（cd 也会保留，和以前行为一致）
  // 和一次性 exec。
  const remoteDir = (opts.remoteDir ?? '').trim()
  const probe = remoteDir
    ? await session.exec(`cd ${shQuote(remoteDir)} 2>/dev/null && pwd || printf '__BASTION_CD_FAIL__\\n'`)
    : await session.exec('pwd')
  if (remoteDir && probe.includes('__BASTION_CD_FAIL__')) {
    return fail(
      `错误：远端目录 ${remoteDir} 进不去。请确认目录存在且有权限；` +
        '也可以不传 remoteDir，直接传到会话当前目录。'
    )
  }
  // 之后所有远端路径都用**绝对路径**：不依赖 cwd 是否保留，用户中途 cd 走了也不会传错地方
  const dirAbs = lastAbsolutePath(probe)
  const at = (n: string): string => (dirAbs ? `${dirAbs.replace(/\/+$/, '')}/${n}` : n)

  const caps = await probeCapabilities(session)
  const method = opts.forceMethod ?? choosePushMethod({ ...caps, sftp: caps.sftp && !sftpUnusable }, isDir)
  if (!method) {
    return fail(
      `❌ 目标机上既没有 **rz**（lrzsz）${isDir ? '，或者没有 tar（传目录要用）' : ''}，也没有可用的 **SFTP** 通道 —— ` +
        '走不了。请让用户在这台机器上装一下（`yum install -y lrzsz` 或 `apt-get install -y lrzsz`），' +
        '或者把文件内容直接贴出来。'
    )
  }

  // ── SFTP：直连档案的首选 ──────────────────────────────────────────────
  // 不占 pty（不会打断终端里正在跑的东西）、复用已认证连接（不再输 MFA）、
  // 支持断点续传；大小校验在 sftpPut 内部完成（远端 stat 是最终事实）。

  // 目录：先本地打包（Windows 10+ 自带 tar.exe，Linux/macOS 也有）
  let toSend = localPath
  let tempTar: string | undefined
  let sendBytes = st.size
  if (isDir) {
    const packed = packDir(localPath)
    if ('error' in packed) return fail(`❌ 本地打包失败：${packed.error}`, method)
    toSend = packed.tarPath
    tempTar = packed.tarPath
    sendBytes = fs.statSync(toSend).size
    session.log(`[transfer] 已把目录打包：${path.basename(toSend)}（${fmtBytes(sendBytes)}）`)
  }

  try {
    // 基线计数（改名模式判断"有没有多出一个新文件"）
    const sendName = path.basename(toSend)
    const beforeCount = globSafe(sendName) ? (await remoteInfo(session, shQuote(at(sendName)))).length : 0

    let uploadError: string | undefined
    let skippedNames: string[] = []
    if (method === 'rz' || method === 'tar+rz') {
      if (!session.rzUpload) return fail('❌ 这个宿主没有 rz 通道（正常不该发生）', method)
      const res = await session.rzUpload([toSend])
      uploadError = res.error
      skippedNames = res.skipped
    }

    if (uploadError) return fail(`❌ 上传失败：${uploadError}`, method)

    // 目录：远端解开
    if (isDir) {
      const tarRemote = at(sendName)
      await session.exec(`tar -xzf ${shQuote(tarRemote)} -C ${shQuote(dirAbs || '.')} && rm -f ${shQuote(tarRemote)}`)
      if (session.exitCode() !== 0) {
        return fail(
          `❌ 文件传上去了，但远端解包失败（tar 退出码 ${session.exitCode() ?? '未知'}）—— ` +
            `远端目录里留下了 ${sendName}，可以自己手动 \`tar -xzf ${sendName}\` 试。`,
          method
        )
      }
      return {
        ok: true,
        method,
        localPath,
        remotePath: remoteDir || '会话当前目录',
        bytes: sendBytes,
        mode,
        message:
          `✅ 目录已上传并解开：${name} → ${remoteDir || '会话当前目录'}\n` +
          `通道：${methodLabel(method)}（打包后 ${fmtBytes(sendBytes)}；解包成功后临时包已删除）。` +
          (caps.rz ? '' : '\n（目标机没有 lrzsz）')
      }
    }

    if (skippedNames.includes(sendName)) {
      return {
        ok: false,
        method,
        localPath,
        bytes: sendBytes,
        mode,
        skipped: true,
        message:
          `⚠️ 远端已存在同名文件，按「覆盖方式=${mode}」**跳过了，没有传**：${name}\n` +
          '要覆盖就让用户把 bastion.uploadOverwrite 改成 overwrite（或他自己传）。'
      }
    }

    const after = await remoteInfo(session, shQuote(at(sendName)) + (mode === 'rename' ? '*' : ''))
    const target = after.slice().sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))[0]
    let localHash: string | undefined
    try {
      localHash = md5Hex(fs.readFileSync(toSend))
    } catch {
      localHash = undefined
    }
    const verdict = judgeUpload({
      localHash,
      remote: target,
      localSize: sendBytes,
      mode,
      name: sendName,
      beforeCount,
      afterCount: after.length
    })
    const methodNote = methodLabel(method) + (caps.rz ? '' : '（目标机没有 lrzsz，自动降级）')
    // 权限异常要**单独、显眼**地说一次。
    // 为什么要重复强调：真机上 AI 把 `----------`（0000）在总结里改写成 `-rw-r--r--` 了 ——
    // 一句夹在"判定依据"里的"读不了"它没当回事，而这件事的后果是**文件传上去等于白传**
    // （服务/非 root 用户读不了，部署的配置文件直接失效）。
    const unreadable = target?.readable === false
    const permWarning = unreadable
      ? '\n⚠️ **注意：远端这个文件当前账号读不了（权限 0000）—— 传上去等于白传**：服务/非 root 用户用不了它。\n' +
        '   成因：ZMODEM 上传时没带权限位（本扩展 0.3.2 起已修）。请重装扩展后**重新上传**这个文件；\n' +
        '   已经传上去的旧文件需要修一下：`chmod 644 <文件>`（脚本用 `chmod 755`）。'
      : ''
    return {
      ok: verdict.ok,
      method,
      localPath,
      remotePath: verdict.remotePath,
      bytes: sendBytes,
      mode,
      message:
        `${verdict.ok ? '✅ 已上传' : '❌ 上传没成功'} ${name}（本机 ${fmtBytes(sendBytes)}）→ ${verdict.remotePath ?? (remoteDir || '会话当前目录')}\n` +
        `通道：${methodNote}；覆盖方式：${mode}\n` +
        `判定依据（传完回读远端）：${verdict.note}${permWarning}\n` +
        '—— 这条回读就是证据，**不要再用 ls / md5sum 自己验一遍**。'
    }
  } finally {
    if (tempTar) {
      try {
        fs.rmSync(tempTar, { force: true })
      } catch {
        /* 临时包删不掉不影响结果 */
      }
    }
  }
}

/** 从命令输出里取最后一个绝对路径（`pwd` 的结果） */
export function lastAbsolutePath(out: string): string {
  return (
    out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('/'))
      .pop() ?? ''
  )
}

/** 本地打包目录（tar -czf，Windows 10+ 自带 tar.exe） */
export function packDir(dir: string): { tarPath: string } | { error: string } {
  const parent = path.dirname(path.resolve(dir))
  const base = path.basename(path.resolve(dir))
  const tarPath = path.join(path.dirname(dir), `.${base}.bastion-${Date.now().toString(36)}.tar.gz`)
  const r = spawnSync('tar', ['-czf', tarPath, '-C', parent, base], { encoding: 'utf8' })
  if (r.error) return { error: `本机没有可用的 tar（${r.error.message}）` }
  if (r.status !== 0) return { error: (r.stderr || '').trim() || `tar 退出码 ${r.status}` }
  return { tarPath }
}

// ───────────────────────── 下载 ─────────────────────────

/**
 * 把一段文本**直接写成远端文件**（`bastion_write` 的实现，两个宿主共用）。
 *
 * 为什么要它：让 AI 别再用 `cat > file <<'EOF' ... EOF` 往 shell 里塞多行内容 ——
 * heredoc 里只要有没闭合的引号，bash 就落到 PS2（`>`）等补齐，哨兵永不出现，等于卡死。
 * 这里走的是**已有的 SFTP/rz 传输通道**：内容根本不经过 TTY，没有引号问题、也是人可读的。
 *
 * 实现：写到本机临时文件 → `pushPath`（SFTP 优先）→ 清理临时文件。
 * `remotePath` 必须是**绝对路径**（远程目录 = dirname，文件名 = basename）。
 */
/**
 * 把 `chmod` 参数变成一条**安全的**命令：模式只允许八进制（`755`）或符号（`+x` / `u+x` / `go-w`）。
 * 非法模式返回 null —— 调用方据此只警告、不改权限（绝不把任意字符串拼进命令）。
 */
export function chmodCommand(mode: string, remotePath: string): string | null {
  const m = (mode ?? '').trim()
  if (!/^(?:[0-7]{3,4}|[ugoa]{0,3}[+-][rwxXst]{1,3})$/.test(m)) return null
  return `chmod ${m} ${shQuote(remotePath)}`
}

export async function writeTextRemote(opts: {
  session: TransferSession
  remotePath: string
  content: string
  /** 写完后顺手 chmod（`+x` / `755` / `600` 这类）；不填就不动权限 */
  chmod?: string
}): Promise<{ ok: boolean; message: string; bytes?: number; sha256?: string }> {
  const remotePath = opts.remotePath.trim()
  if (!remotePath) return { ok: false, message: '错误：需要 remotePath（远端绝对路径）' }
  if (!remotePath.startsWith('/')) {
    return { ok: false, message: `错误：remotePath 要写绝对路径（收到 ${remotePath}）—— 相对路径会落到不可预料的位置` }
  }
  if (remotePath.endsWith('/')) {
    return { ok: false, message: `错误：remotePath 要写到**文件名**，不能以 / 结尾（收到 ${remotePath}）` }
  }
  const dir = path.posix.dirname(remotePath)
  const base = path.posix.basename(remotePath)
  if (!base || base === '.' || base === '..') return { ok: false, message: `错误：remotePath 的文件名不合法：${remotePath}` }

  let tmpDir: string | null = null
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-write-'))
    const local = path.join(tmpDir, base)
    fs.writeFileSync(local, opts.content, 'utf8')
    const bytes = Buffer.byteLength(opts.content, 'utf8')
    const sha256 = sha256Hex(Buffer.from(opts.content, 'utf8'))
    const out = await pushPath({ localPath: local, remoteDir: dir, session: opts.session })
    if (!out.ok) return { ok: false, message: out.message }
    let chmodNote = ''
    if (opts.chmod) {
      const cmd = chmodCommand(opts.chmod, remotePath)
      if (!cmd) {
        return { ok: true, bytes, sha256, message: `${out.message}\n⚠️ chmod 参数不合法（${opts.chmod}），文件已写入但**权限没改**` }
      }
      const r = await opts.session.exec(cmd)
      const rc = opts.session.exitCode()
      chmodNote = rc === 0 || rc === undefined ? `\n已 chmod ${opts.chmod.trim()} ${remotePath}` : `\n⚠️ chmod ${opts.chmod.trim()} 失败（退出码 ${rc}）：${(r || '').trim().slice(-200)}`
    }
    return {
      ok: true,
      bytes,
      sha256,
      message:
        `${out.message}\n` +
        `已写入 ${base}（${fmtBytes(bytes)}）：内容走传输通道（SFTP 优先），没有经过 shell，不存在引号/heredoc 问题\n` +
        `sha256: ${sha256}（这份是你发出去的内容；远端落盘是否一致，看上面的回读校验）${chmodNote}`
    }
  } catch (e) {
    return { ok: false, message: `❌ 写远端文件失败：${(e as Error).message}` }
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      } catch {
        /* 临时目录清不掉不影响结果 */
      }
    }
  }
}

/**
 * 读远端文本文件（`bastion_read` 的实现，两个宿主共用）。
 *
 * 为什么不让 AI 用 `cat`：输出里混着命令回显、续行符、提示符，还得自己剥；
 * 走传输通道（SFTP 优先，没有就 sz）拿回来读，**内容原样**，还能顺手给 sha256。
 * 大文件默认只回前 256 KB（避免一次把上下文塞爆），并在结果里说清被截断了。
 */
/**
 * 读远端文本文件（`bastion_read` 的实现，两个宿主共用）。
 *
 * 为什么不让 AI 用 `cat`：输出里混着命令回显、续行符、提示符，还得自己剥；
 * 走传输通道（SFTP 优先，没有就 sz）拿回来读，**内容原样**，还能顺手给 sha256。
 *
 * 默认只回 **32 KB** —— 真机教训（2026-12-10）：默认 256 KB 时，AI 读一个 1.2 MB 日志
 * 直接被塞满上下文，而里面 99% 是 `seq` 那种一眼就知道的内容。
 * 要看日志尾部用 `tail: true`（最高频），要分段用 `offset`。
 */

/** 按 UTF-8 字符边界裁一刀：不让多字节字符被切成乱码 */
export function utf8SafeSlice(buf: Buffer, start: number, end: number): Buffer {
  let s = Math.max(0, Math.min(start, buf.length))
  let e = Math.max(s, Math.min(end, buf.length))
  // 起点落在续字节（0b10xxxxxx）上 → 往后挪到下一个字符首字节
  while (s < e && s < buf.length && (buf[s] & 0xc0) === 0x80) s++
  // 终点把某个字符切开了 → 往前退到这个字符的首字节
  while (e > s && e < buf.length && (buf[e] & 0xc0) === 0x80) e--
  return buf.subarray(s, e)
}

export async function readTextRemote(opts: {
  session: TransferSession
  remotePath: string
  /** 最多回多少字节（默认 32KB；超出会说明） */
  maxBytes?: number
  /** true = 回**尾部** maxBytes（看日志最常用）；与 offset 互斥 */
  tail?: boolean
  /** 从第几个字节开始读（配合 maxBytes 分段读；tail 优先于它） */
  offset?: number
}): Promise<{
  ok: boolean
  message: string
  content?: string
  bytes?: number
  truncated?: boolean
  sha256?: string
  returnedBytes?: number
  from?: number
}> {
  const remotePath = opts.remotePath.trim()
  if (!remotePath) return { ok: false, message: '错误：需要 remotePath（远端绝对路径）' }
  if (!remotePath.startsWith('/')) {
    return { ok: false, message: `错误：remotePath 要写绝对路径（收到 ${remotePath}）` }
  }
  // 两个一起给会让人猜不出到底读了哪一段 —— 直接报错，比静默选一个安全
  if (opts.tail && opts.offset !== undefined) {
    return { ok: false, message: '错误：tail 和 offset 只能二选一（tail 看尾部，offset 从中间开始）' }
  }
  // maxBytes 有 1024 字节下限（防呆：传个 10 字节读不到任何有用的东西）—— 用户传小了要**当面说清**
  const requested = opts.maxBytes
  const cap = Math.max(1024, requested ?? 32 * 1024)
  const floorNote = requested !== undefined && requested < 1024 ? `（你传的 maxBytes=${requested} 小于下限，已按 1024 字节处理）\n` : ''
  let tmpDir: string | null = null
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-read-'))
    const out = await pullPath({ remotePath, localDir: tmpDir, session: opts.session })
    if (!out.ok || !out.localPath) return { ok: false, message: out.message }
    const buf = fs.readFileSync(out.localPath)
    const total = buf.length

    let from = 0
    if (opts.tail) {
      from = Math.max(0, total - cap)
    } else if (opts.offset !== undefined) {
      from = Math.max(0, Math.min(Math.floor(opts.offset), total))
    }
    const slice = utf8SafeSlice(buf, from, from + cap)
    const content = slice.toString('utf8')
    const returnedBytes = slice.length
    const truncated = returnedBytes < total
    const sha256 = sha256Hex(slice)
    const where = opts.tail
      ? `尾部 ${fmtBytes(returnedBytes)}（${returnedBytes} 字节）`
      : opts.offset !== undefined
        ? `从第 ${from} 字节起 ${fmtBytes(returnedBytes)}（${returnedBytes} 字节）`
        : `前 ${fmtBytes(returnedBytes)}（${returnedBytes} 字节）`
    return {
      ok: true,
      content,
      bytes: total,
      returnedBytes,
      from,
      truncated,
      sha256,
      message:
        floorNote +
        (truncated
          ? `⚠️ 文件 ${fmtBytes(total)}（${total} 字节），只回了${where}（要更多就传 maxBytes / offset，或用 tail:true 看尾部）\n`
          : `文件 ${fmtBytes(total)}（${total} 字节，全部返回）\n`) +
        (returnedBytes < cap
          ? `（${returnedBytes} 略小于上限 ${cap}：截断点回退到了 UTF-8 字符边界，避免切出半个汉字）\n`
          : '') +
        `sha256: ${sha256}（这一段内容的哈希；整份文件的总大小见上）\n`
    }
  } catch (e) {
    return { ok: false, message: `❌ 读远端文件失败：${(e as Error).message}` }
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

export async function pullPath(opts: {
  remotePath: string
  /** 落盘目录（必填：默认目录的规则由调用方决定，这样这个模块不依赖 vscode） */
  localDir: string
  session: TransferSession
  forceMethod?: TransferMethod
}): Promise<PullOutcome> {
  const { session } = opts
  const remotePath = opts.remotePath.trim()
  if (!remotePath) return { ok: false, method: 'sz', message: '错误：需要 remotePath（远端文件路径）' }
  const localDir = opts.localDir.trim()
  if (!localDir) return { ok: false, method: 'sz', message: '错误：需要 localDir（本机落盘目录）' }

  // SFTP 优先，且**不需要 shell 能力探测**（它跟 lrzsz 无关）
  const sftpGet = session.sftpGet
  let sftpUnusable = false
  if (!opts.forceMethod && sftpGet && (session.sftpAllowed?.() ?? false)) {
    const r = await sftpGet(remotePath, localDir)
    if (r.ok) {
      return {
        ok: true,
        method: 'sftp',
        localPath: r.localPath,
        bytes: r.bytes,
        message:
          `✅ 已下载 ${path.basename(remotePath)}${r.bytes === undefined ? '' : `（${fmtBytes(r.bytes)}）`} → ${r.localPath ?? localDir}\n` +
          `通道：${methodLabel('sftp')}${r.resumed ? '（断点续传）' : ''}`
      }
    }
    // 只有"通道打不开"才回退；文件不存在/无权限是真实错误
    if (!r.unsupported) return { ok: false, method: 'sftp', message: `❌ SFTP 下载失败：${r.message}` }
    session.log(`[transfer] SFTP 通道打不开（${r.message}）→ 本次回退 sz`)
  }

  const caps = await probeCapabilities(session)
  const method = opts.forceMethod ?? choosePullMethod({ ...caps, sftp: caps.sftp && !sftpUnusable })
  if (!method) {
    return {
      ok: false,
      method: 'sz',
      message:
        '❌ 目标机上既没有 **sz**（lrzsz），也没有可用的 **SFTP** 通道 —— 走不了。' +
        '请让用户装一下 lrzsz（`yum install -y lrzsz` / `apt-get install -y lrzsz`），或让他 `cat` 出来给你看。'
    }
  }
  if (method === 'sftp') {
    return { ok: false, method: 'sftp', message: '❌ SFTP 未就绪（正常不该发生）' }
  }

  if (method === 'sz') {
    if (!session.szDownload) return { ok: false, method: 'sz', message: '❌ 这个宿主没有 sz 通道（正常不该发生）' }
    const r = await session.szDownload(remotePath, localDir)
    if (!r.ok) return { ok: false, method: 'sz', message: `❌ 下载失败：${r.message ?? '未知原因'}\n（远端：${remotePath}）` }
    let bytes: number | undefined
    try {
      bytes = fs.statSync(r.localPath ?? '').size
    } catch {
      /* 拿不到大小就算了 */
    }
    return {
      ok: true,
      method: 'sz',
      localPath: r.localPath,
      bytes,
      message: `✅ 已下载 ${path.basename(r.localPath ?? remotePath)}${bytes === undefined ? '' : `（${fmtBytes(bytes)}）`} → ${r.localPath ?? localDir}`
    }
  }

  return {
    ok: false,
    method: 'sz',
    message: '❌ 目标机没有 sz（lrzsz），也没有可用的 SFTP 通道 —— 装一个 lrzsz，或让 AI 自己分块拉'
  }
}

export function methodLabel(m: TransferMethod): string {
  switch (m) {
    case 'sftp':
      return 'SFTP（复用已认证连接）'
    case 'rz':
      return 'rz（lrzsz）'
    case 'sz':
      return 'sz（lrzsz）'
    case 'tar+rz':
      return 'tar 打包 + rz'

  }
}

export type { RemoteFileInfo }
