import * as fs from 'fs';
import * as vscode from 'vscode'
import { describeDisconnect } from './core/disconnect';
import { Client, ClientChannel, ConnectConfig } from 'ssh2';
import type { ConnectionProfile } from './profiles';
import { log } from './log';
import { setSlot, clearSlot, progressBar } from './status';
import { mfaCellsFull, pad2 } from './core/format';
import { isPasswordPrompt, resolvePasswordPrompts } from './core/recognize';
import { isAuthFailure } from './core/authError';
import { forgetConnection } from './core/connectionPool';
import { pickAgent, shouldTryAgent } from './core/sshAgent';
import { classifyKeyPath } from './core/sshKeyPath';
import { openProxyTunnel, resolveEffectiveProxy, redactProxyUrl } from './core/proxyTunnel';
import { MfaWaitCounter } from './core/mfaWait';
import { DebugTracer, type DebugWait } from './core/connectionDebug';

/**
 * 跳板机的一跳：档案 + 本次连接用的凭据（0.4.25）。
 * 由 sessions.ensureConnection 逐跳解析好（SecretStorage / 弹窗 / 口令），连接层不再弹窗要密码。
 */
export interface JumpHop {
  profile: ConnectionProfile;
  password: string;
  passphrase: string;
}

/** 从一条已认证的 SSH 连接上转发到下一跳 / 目标（ssh2 forwardOut 的 Promise 包装） */
function forwardOutVia(client: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    try {
      client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
        if (err) reject(err);
        else resolve(stream);
      });
    } catch (e) {
      reject(e as Error);
    }
  });
}

/**
 * 跳板失败时给用户看的原因（**不含** ssh2 英文原文/错误码）。
 *
 * 为什么不让原始错误串进 `readyReject` 的 message：
 * 终端会把握手错误按 `isAuthFailure` / `describeConnectError` 再分类一遍 ——
 * 「All configured authentication methods failed」会被当成**目标档案**的密码/口令错了，
 * 于是弹「目标档案已保存的密码无效」并去重置目标凭据（实际错的是跳板）；
 * 「ECONNREFUSED/ENOTFOUND」会被翻译成「连不上 目标地址」，把跳板名吞掉、还会自动重试 3 次。
 * 所以跳板错误统一包成可读中文（保留跳板名），原始细节写日志（`跳板机「X」 SSH 错误: ...`）。
 * 目标自己的错误不经过这里，原有分类/重试逻辑不变。
 */
function safeHopReason(err: Error, where: string): string {
  const raw = `${(err as { code?: string }).code ?? ''} ${err.message ?? ''}`
  const low = raw.toLowerCase()
  if (isAuthFailure(err) || /auth|authentication|认证/.test(low)) {
    return '认证没通过（用户名/密码/私钥/口令/动态码或认证方式不对，或服务器不允许这种方式登录；详情见日志）'
  }
  if (/econnrefused/.test(low)) return `连不上 ${where}（连接被拒绝：端口没开/服务没起/防火墙拦截；详情见日志）`
  if (/enotfound|eai_again|getaddrinfo|eai_noname/.test(low)) {
    return `解析不了 ${where} 的主机名（DNS 失败；详情见日志）`
  }
  if (/etimedout|timed?\s?out|timeout/.test(low)) return `连接 ${where} 超时（网络不通或服务端没响应；详情见日志）`
  if (/econnreset|reset by peer|epipe|econnaborted|socket hang up|broken pipe/.test(low)) {
    return `连接 ${where} 被重置/中断（详情见日志）`
  }
  if (/ehostunreach|enetunreach/.test(low)) return `到 ${where} 的网络不可达（详情见日志）`
  if (/channel open failure|open failed|resource shortage/.test(low)) {
    return `转发到 ${where} 时打不开通道（对端拒绝或 MaxSessions 限制；详情见日志）`
  }
  return `与 ${where} 的 SSH 通信出错（详见日志）`
}

/** MFA 倒计时：显示在状态栏 mfa 槽位（右下角），提示 TOTP 动态码剩余有效期 */
let mfaTimer: NodeJS.Timeout | null = null;
/** 有几个连接正在等动态码（最后一个走了才真正停，见 core/mfaWait） */
const mfaWaits = new MfaWaitCounter();

function tickMfaCountdown(): void {
  const remain = 30 - (Math.floor(Date.now() / 1000) % 30);
  // 用 codicon 画格子（图标宽度固定），**不要**用 █/░：
  // 那两个字符在比例字体里宽度不同，右对齐的条目会越来越宽，钥匙图标就一点点往左飘
  // （2026-12-02 维护者报的"条在变长、钥匙在往左移"）。见 core/format.mfaCellsFull。
  const cells = 8;
  const full = mfaCellsFull(remain, 30, cells);
  const bar = '$(circle-filled)'.repeat(full) + '$(circle-outline)'.repeat(cells - full);
  setSlot('mfa', {
    // 秒数补两位：`18s → 09s` 不会让文字少一个字符（少字符同样会让右对齐的条目位移）
    text: `$(key) MFA 剩余 ${pad2(remain)}s ${bar}`,
    tooltip: 'MFA 动态验证码有效期（每 30 秒刷新）：格子越少，可输入的时间越短',
  });
}

export function startMfaCountdown(): void {
  mfaWaits.begin();
  if (mfaTimer) return; // 已经在跑了：不要重复起定时器（重复起会让清除只清掉最后一个）
  tickMfaCountdown();
  mfaTimer = setInterval(tickMfaCountdown, 500);
}

/** 一个等待结束：只有**最后一个**结束才真正停（多个连接同时等动态码时别互相打断） */
export function stopMfaCountdown(): void {
  mfaWaits.end();
  if (mfaWaits.active > 0) return;
  stopMfaTimerAndSlot();
}

/**
 * 强制停（终端关闭 / 用户放弃）。
 *
 * 2026-12-02 真机 bug：终端关掉后倒计时永远消不掉 —— 重试循环在终端关闭后又发起一次认证，
 * 重新拉起倒计时，而没有任何人再调 stop。所以关终端时走这条"无条件清干净"的路。
 */
export function forceStopMfaCountdown(): void {
  mfaWaits.forceStop();
  stopMfaTimerAndSlot();
}

function stopMfaTimerAndSlot(): void {
  if (mfaTimer) {
    clearInterval(mfaTimer);
    mfaTimer = null;
  }
  clearSlot('mfa');
}

/** MFA 提问器：返回用户输入的动态码。终端可用它把输入改到终端内 */
export type MfaPrompter = (prompt: string) => Promise<string>;

/** 兜底：用 VS Code 输入框（通常会被终端的 in-terminal 输入接管） */
async function defaultMfaPrompter(prompt: string): Promise<string> {
  void vscode.window.showInformationMessage('堡垒机请求 MFA 动态验证码，请在输入框输入');
  const ans = await vscode.window.showInputBox({
    prompt: `请输入 MFA 动态验证码：${prompt || '服务器二次验证'}`,
    password: true,
    ignoreFocusOut: true,
    placeHolder: '动态验证码（每 30 秒变化）',
  });
  if (ans === undefined) {
    throw new Error('用户取消 MFA');
  }
  return ans;
}

/**
 * 一条已认证的 SSH 连接。
 * 认证成功后，可反复调用 openShell() 在**同一条连接**上开多个 shell 通道，
 * 实现「一次 MFA，多开会话」。
 */
export class SharedConnection {
  readonly profile: ConnectionProfile;
  private client!: Client;
  private channels = new Set<ClientChannel>();
  private dead = false;
  /** 「认证完成」的 promise。重试时会换成一个新的，所以不是 readonly */
  private ready: Promise<void>;
  private readyResolve?: () => void;
  private readyReject?: (e: Error) => void;
  private closeListeners: Array<() => void> = [];
  private mfaPrompter: MfaPrompter = defaultMfaPrompter;
  /** 认证成功的时间戳（0 = 还没连上），状态栏用来算「已连多久」 */
  private connectedAtMs = 0;
  /** 这次认证过程中问过动态码吗？（决定失败时该说「动态码错了」还是「密码错了」） */
  private mfaAsked = false;
  /**
   * 这次握手是**认证没通过**（而不是「用着用着断了」）。
   * 作用：认证失败后 ssh2 也会发 close，若照常走「连接已断开 → 弹重连提示」那条路，
   * 重试期间就会莫名其妙弹一个提示、还会把连接从池子里删掉。所以这条标志要拦住它。
   */
  private authFailed = false;
  /** 最近一次断线原因（分类后的可读描述；close 时拼进日志） */
  private lastDisconnectReason?: string
  /** 连接调试 tracer（-v/-vv/-vvv；动态读级别 —— 卡住时中途开也能出「仍在等」心跳） */
  private dbg?: DebugTracer
  /** 第几次握手（认证失败自动重试时递增；调试日志标出来） */
  private attemptNo = 1
  /** 最近一次用户输入的动态码（只用于脱敏，绝不打印） */
  private lastMfaAnswer = ''

  /** 跳板链（根跳板 → … → 紧邻目标的跳板）；无跳板 = [] */
  private jumpHops: JumpHop[] = []
  /** 已经建起来的跳板 ssh2 Client（重试/断开/收尾时一并摘掉、end） */
  private jumpClients: Client[] = []
  /** 跳板链上的隧道流（根代理 sock、各跳 forwardOut 流、目标流）—— 收尾时 destroy */
  private jumpSocks: Array<{ destroy(): void }> = []
  /** 跳板链「代际」：teardown/重试时递增，落后的异步回调据此放弃（防止旧链把新链搅乱） */
  private jumpGen = 0
  /** 目标 client 是否已经 ready（决定跳板断掉时是「握手失败」还是「连接断开」） */
  private targetReady = false

  /** 这次认证问过动态码没有 —— 供错误翻译用 */
  get mfaAttempted(): boolean {
    return this.mfaAsked;
  }

  /** 本次握手用的凭据（重试时沿用密码，只重新问动态码） */
  private password: string;
  private passphrase: string;

  /** 等这条连接认证完成（重试期间会指向新的 promise，所以用方法而不是直接暴露字段） */
  waitReady(): Promise<void> {
    return this.ready;
  }

  constructor(profile: ConnectionProfile, password: string, passphrase: string, jumpHops: JumpHop[] = []) {
    this.profile = profile;
    this.password = password;
    this.passphrase = passphrase;
    this.jumpHops = jumpHops;
    this.ready = this.newReady();
    this.handshake();
  }

  /** 造一个新的「认证完成」promise，并记下它的 resolve/reject */
  private newReady(): Promise<void> {
    return new Promise<void>((res, rej) => {
      this.readyResolve = res;
      this.readyReject = rej;
    });
  }

  /**
   * 重新握手（认证失败重试用）。
   *
   * 为什么不「丢掉旧对象、建一个新的」：**对象身份不变**才不会牵动一堆引用
   * （连接池、终端手里的引用、close 监听、端口转发都指着同一个对象）。
   * 这里只换底层 ssh2 Client，并把 `ready` 换成一个新的 promise。
   *
   * 密码沿用 —— 重试只重新问动态码，用户不用从「新建连接」再来一遍。
   * 旧 client 先摘监听再关：否则它 close 时会走「连接已断开 → 弹重连？」那条路，
   * 而重试正在自动进行，再弹一个提示只会更懵。
   */
  /**
   * 换密码重试（钥匙串里那个旧密码在服务器上被改过时用，见 profiles.offerPasswordReset）。
   *
   * 只更新字段 —— 紧接着调 retryAuth() 就会用新密码重新握手；
   * 对象身份不变，连接池/终端引用/转发都不受影响。
   */
  updatePassword(password: string): void {
    this.password = password;
  }

  /** 换私钥口令重试（与 updatePassword 同理） */
  updatePassphrase(passphrase: string): void {
    this.passphrase = passphrase;
  }

  retryAuth(): Promise<void> {
    this.teardownClient();
    this.mfaAsked = false;
    this.authFailed = false; // 这次是全新一次握手，别被上一次的认证失败标志影响
    this.dead = false; // 对象又要活过来了：否则连接池会认为它已死、状态栏也会显示错
    this.attemptNo += 1; // 调试日志里标「第几次尝试」
    this.ready = this.newReady();
    this.handshake();
    return this.ready;
  }

  /** 摘掉旧 client 的监听并关掉它（不触发 dead / close 通知） */
  private teardownClient(): void {
    const old = this.client;
    this.dbg?.dispose()
    // 整条跳板链也重建（retryAuth 会重新拨号；不能留着上一轮的跳板 client）
    this.teardownJumpChain()
    this.targetReady = false
    if (!old) return;
    try {
      old.removeAllListeners();
      old.end();
    } catch (e) {
      log(`关闭旧连接失败（${this.profile.name}）: ${(e as Error).message}`);
    }
  }

  /**
   * 拆掉整条跳板链：摘监听、end 跳板 client、destroy 隧道流。
   * 幂等；同时递增 jumpGen，让正在进行的异步拨号/forwardOut 回调自行放弃。
   */
  private teardownJumpChain(): void {
    this.jumpGen += 1
    const clients = this.jumpClients
    this.jumpClients = []
    for (const c of clients) {
      try {
        c.removeAllListeners()
        c.end()
      } catch (e) {
        log(`关闭跳板连接失败（${this.profile.name}）: ${(e as Error).message}`)
      }
    }
    const socks = this.jumpSocks
    this.jumpSocks = []
    for (const s of socks) {
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  /** 标记断开并通知监听者（终端收尾、删池子、状态栏…）；只触发一次 */
  private markDisconnected(): void {
    if (this.dead) return
    this.dead = true
    log(`连接已断开（${this.profile.name}）｜${this.lastDisconnectReason ?? describeDisconnect(undefined)}`)
    const cbs = this.closeListeners.slice()
    this.closeListeners = []
    for (const cb of cbs) cb()
  }

  /**
   * 目标就绪后，某一跳跳板断了：整条连接视为断开。
   * 与目标自己断线走同一套收尾（dead + closeListeners → 终端收尾/转发清理/重连提示）。
   */
  private handleJumpBroken(index: number, reason: string): void {
    if (this.dead) return
    const hop = this.jumpHops[index]
    const label = hop ? `跳板机「${hop.profile.name}」` : '跳板机'
    this.lastDisconnectReason = `${label}连接断开（${reason}）`
    this.dbg?.failActive(this.lastDisconnectReason)
    this.dbg?.dispose()
    log(`${label}连接断开（${reason}）—— 整条连接断开（${this.profile.name}）`)
    this.teardownJumpChain()
    this.markDisconnected()
    try {
      this.client?.end()
    } catch (e) {
      log(`关闭目标连接失败（${this.profile.name}）: ${(e as Error).message}`)
    }
  }

  /**
   * 应用一个档案的认证配置（目标 / 跳板共用）：私钥、口令、密码、系统 SSH agent、.pub 兜底。
   * 返回 keyKind 给 authLabel 用；`fatal` 表示认证配置本身就不成立（调用方决定怎么拒）。
   */
  private applyAuthConfig(
    config: ConnectConfig,
    profile: ConnectionProfile,
    password: string,
    passphrase: string
  ): { keyKind: 'none' | 'public' | 'private'; fatal?: Error } {
    // 私钥路径分三种：空（用 agent）/ 公钥（多半是填错了）/ 真私钥
    const keyKind = profile.authMethod === 'key' ? classifyKeyPath(profile.privateKeyPath).kind : 'none';
    let fatal: Error | undefined
    if (keyKind === 'private' && profile.privateKeyPath) {
      try {
        config.privateKey = fs.readFileSync(profile.privateKeyPath);
        if (passphrase) {
          config.passphrase = passphrase;
        }
      } catch (e) {
        fatal = e as Error;
      }
    } else if (keyKind === 'public') {
      // 填的是 .pub：ssh2 会报「privateKey value does not contain a (valid) private key」，
      // 而用户完全看不出是"填错文件了"。这里当成"想用 agent"，并把原因写进日志。
      log(`私钥路径指向的是公钥（${profile.privateKeyPath}）—— 改用系统 SSH agent`);
    }
    if (password) {
      config.password = password;
    }
    // 没密码、也没私钥：试着用**系统 SSH agent**（1Password / OpenSSH / Pageant）。
    // 私钥留在密码管理器里，由它弹一次授权 —— 1Password 那个「允许 … 使用 SSH key」就是这一步。
    if (!password && !config.privateKey && (keyKind === 'public' || shouldTryAgent(profile))) {
      const agent = pickAgent();
      if (agent) {
        config.agent = agent.path;
        log(`用系统 SSH agent 认证：${agent.label}`);
      } else if (keyKind === 'public') {
        fatal = new Error(
          `私钥路径填的是公钥（${profile.privateKeyPath}）—— 私钥文件不该填 .pub；` +
            '如果用 1Password / OpenSSH agent，请把「私钥路径」清空，并确认 agent 已启动'
        );
      }
    }
    return { keyKind, fatal }
  }

  /** 发起一次握手：新建 ssh2 Client、挂事件、连接 */
  private handshake(): void {
    const profile = this.profile;
    const password = this.password;
    const passphrase = this.passphrase;
    this.client = new Client();
    this.targetReady = false;
    // 连接调试（-v/-vv/-vvv）：tracer 动态读当前级别 —— 卡住之后再打开设置，最多 5 秒就能看到等待心跳。
    // secrets 传进去：每行输出前把密码/口令/动态码抹成 ***（ssh2 自身不打印这些，这里是兜底）。
    const dbg = new DebugTracer({
      emit: (m) => log(m),
      // 跳板机的密码 / 私钥口令也一并脱敏（日志里绝不能出现它们）
      secrets: () => [
        this.password,
        this.passphrase,
        this.lastMfaAnswer,
        ...this.jumpHops.flatMap((h) => [h.password, h.passphrase])
      ]
    })
    this.dbg = dbg
    const hostPort = `${profile.host}:${profile.port || 22}`
    dbg.log(
      1,
      `▶ 连接 ${profile.username}@${hostPort}（档案 ${profile.name}${this.attemptNo > 1 ? `，第 ${this.attemptNo} 次尝试` : ''}）`
    )
    let authLabel = '密码 / keyboard-interactive'
    let tcpWait: DebugWait | undefined
    let kexWait: DebugWait | undefined
    let authWait: DebugWait | undefined
    let proxyWait: DebugWait | undefined

    // ssh2 事件 → 阶段时间线（-v 就能看到 TCP 建连 / KEX / 认证各花了多久、卡在哪一段）
    this.client.on('connect', () => {
      tcpWait?.ok()
      kexWait = dbg.wait(1, 'SSH 握手（KEX / 算法协商）', {
        detail: '等服务器标识 → 交换算法 → 主机密钥',
        timeoutMs: 60000
      })
    })
    this.client.on('greeting', (g: unknown) => {
      dbg.info(2, `服务器 greeting：${String(g).slice(0, 200)}`)
    })
    this.client.on('banner', (msg: unknown) => {
      dbg.info(2, `服务器 banner：${String(msg).trim().slice(0, 300)}`)
    })
    this.client.on('handshake', () => {
      // KEX 完成；ssh2 接下来做 ssh-userauth
      kexWait?.ok()
      authWait = dbg.wait(1, 'SSH 认证', { detail: authLabel, timeoutMs: 60000 })
    })
    this.client.on('timeout', () => {
      dbg.info(2, '收到 ssh2 timeout 事件（socket 空闲超时；readyTimeout 走 error）')
    })

    this.client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      log(`keyboard-interactive 挑战（${prompts.map((p) => p.prompt).join(' | ')}）`);
      dbg.info(1, `服务器要求 keyboard-interactive（${prompts.length} 个提示）`)
      void this.answerPrompts(prompts, password)
        .then((answers) => {
          dbg.info(2, `keyboard-interactive 应答已提交（${answers.length} 项）`)
          finish(answers)
        })
        .catch((e) => {
          stopMfaCountdown();
          log(`MFA 应答失败: ${(e as Error).message}`);
          dbg.fail(1, `keyboard-interactive 应答失败：${(e as Error).message}`)
          finish([]);
        });
    });

    this.client.on('ready', () => {
      this.targetReady = true;
      this.connectedAtMs = Date.now();
      tcpWait?.ok()
      kexWait?.ok()
      authWait?.ok('认证成功，连接可供复用')
      log(`认证成功（${profile.name}），连接可供复用`);
      if (this.jumpHops.length > 0) {
        log(`跳板链全部就绪（${profile.name}）：${[...this.jumpHops.map((h) => h.profile.name), profile.name].join(' → ')}`)
      }
      this.readyResolve?.();
    });

    this.client.on('error', (err) => {
      if (isAuthFailure(err)) this.authFailed = true;
      // 断线原因分类：以前只有裸错误（`read ECONNRESET`），看起来都像"莫名断了"，
      // 排障时没法区分"中间设备删了映射" / "keepalive 没回应" / "服务端拒绝通道"。
      this.lastDisconnectReason = describeDisconnect(err);
      const errLevel = (err as { level?: string }).level ?? ''
      const timedOut = errLevel === 'client-timeout' // ssh2 readyTimeout（60s 等不到握手/认证）
      const why = `${this.lastDisconnectReason}｜${err.message}`
      tcpWait?.fail(why, { timedOut })
      kexWait?.fail(why, { timedOut })
      authWait?.fail(why, { timedOut })
      proxyWait?.fail(why, { timedOut })
      dbg.info(2, `SSH 错误级别：${errLevel || '未知'}｜认证失败=${this.authFailed}`)
      log(`SSH 错误（${profile.name}）: ${err.message}｜${this.lastDisconnectReason}`);
      this.readyReject?.(err); // ready 已 resolve 时为 no-op
      // 目标还没就绪就出错：跳板链也别留着了（关掉、解监听）
      if (!this.targetReady) this.teardownJumpChain()
    });

    this.client.on('close', () => {
      // 还没结束的等待（握手/认证/开通道）统一收尾，别留「⏳ 仍在等」；再停心跳
      dbg.failActive(this.lastDisconnectReason ?? '连接被关闭')
      dbg.dispose()
      // 若认证尚未完成就断连，让 ready 拒绝（否则 openShell 会一直悬挂）
      this.readyReject?.(new Error('连接被远端关闭'));
      // 目标没了，整条跳板链也一并收掉（跳板 client / 隧道流别泄漏）
      this.teardownJumpChain()
      // 认证失败的收尾交给重试逻辑：这里既不算「断了」，也不该弹重连提示
      if (this.authFailed) return;
      if (!this.dead) this.markDisconnected();
    });

    const config: ConnectConfig = {
      host: profile.host,
      port: profile.port || 22,
      username: profile.username,
      readyTimeout: 60000, // 留足 MFA 输入时间
      keepaliveInterval: 30000, // 空闲保活，防止断连
      tryKeyboard: true, // 关键：允许 keyboard-interactive（堡垒机 MFA 必需）
    };
    // 私钥 / 口令 / 密码 / 系统 SSH agent（目标与跳板共用同一套逻辑）
    const auth = this.applyAuthConfig(config, profile, password, passphrase);
    if (auth.fatal) this.readyReject?.(auth.fatal);

    authLabel = config.privateKey
      ? '公钥认证（私钥）'
      : config.agent
        ? '公钥认证（SSH agent）'
        : '密码 / keyboard-interactive'
    // -vvv：挂上 ssh2 的协议级 debug（KEX/算法协商/认证尝试/服务端 debug 原文…）。
    // 只在握手开始时就是 -vvv 才挂：ssh2 有 260 处 debug 回调，平时挂上等于白拼字符串。
    // （-v / -vv 是即时的：卡住时中途打开也能看到阶段行与心跳；-vvv 的协议行需重连一次。）
    if (dbg.level >= 3) config.debug = (msg: string) => dbg.ssh(msg)

    // 跳板链：先在跳板上一跳跳拨号并 forwardOut，最后把目标 client 接到最后一跳转发的流上。
    // 目标自己的 ready / error / close / MFA / 重试逻辑保持不变（它们都挂在 this.client 上）。
    if (this.jumpHops.length > 0) {
      const targetProxy = (profile.proxy ?? '').trim();
      if (targetProxy) {
        log(
          `目标档案「${profile.name}」的 proxy 设置（${redactProxyUrl(targetProxy)}）在跳板链下忽略 —— 隧道已由根跳板/根代理建立`
        );
      }
      this.startJumpChain(config, dbg);
      return;
    }

    // 代理：档案 proxy 优先（写 direct = 强制直连），其次全局 bastion.proxy；都没有 = 直连
    const resolved = resolveEffectiveProxy({
      profileProxy: profile.proxy,
      globalProxy: vscode.workspace.getConfiguration('bastion').get<string>('proxy', '') ?? ''
    });
    if (resolved.mode === 'invalid') {
      dbg.fail(1, `代理地址不合法：${redactProxyUrl(resolved.raw)}`)
      this.readyReject?.(
        new Error(
          `代理地址不合法：${redactProxyUrl(resolved.raw)}（形如 socks5://127.0.0.1:7890 或 http://127.0.0.1:7891；写 direct 表示强制直连）`
        )
      );
      return;
    }
    if (resolved.mode === 'proxy') {
      const proxyCfg = resolved.config;
      log(`经代理 ${proxyCfg.display} 连接 ${profile.host}:${profile.port}（来源：${resolved.source}）`);
      dbg.info(2, `代理来源：${resolved.source}（档案 proxy 优先；direct 强制直连）；隧道 → ${hostPort}`)
      proxyWait = dbg.wait(1, '经代理建立隧道', {
        detail: `${proxyCfg.display} → ${hostPort}；连代理与握手各 15s 上限`,
        timeoutMs: 30000
      })
      void openProxyTunnel(proxyCfg, profile.host, profile.port).then(
        (sock) => {
          if (this.dead) {
            proxyWait?.fail('连接对象已关闭')
            sock.destroy();
            return;
          }
          proxyWait?.ok()
          config.sock = sock;
          tcpWait = dbg.wait(1, 'SSH 建连（经代理隧道）', { detail: hostPort, timeoutMs: 60000 })
          try {
            this.client.connect(config);
            this.client.setNoDelay(true);
            log(`已连上代理 ${proxyCfg.display} → ${profile.host}:${profile.port}`);
          } catch (e) {
            tcpWait?.fail((e as Error).message)
            this.readyReject?.(e as Error);
          }
        },
        (e) => {
          proxyWait?.fail((e as Error).message, { timedOut: /超时/.test((e as Error).message) })
          this.readyReject?.(e as Error)
        }
      );
      return;
    }
    tcpWait = dbg.wait(1, 'TCP 建连', { detail: hostPort, timeoutMs: 60000 })
    try {
      this.client.connect(config);
      this.client.setNoDelay(true); // 关闭 Nagle，降低交互延迟
    } catch (e) {
      tcpWait?.fail((e as Error).message)
      this.readyReject?.(e as Error);
    }
  }

  /**
   * 经跳板链连接（0.4.25）：根跳板 → … → 紧邻目标的跳板 → 目标。
   *
   * 每一跳都是一个独立的 ssh2 Client，认证逻辑与目标完全一致（密码/私钥/口令/agent/
   * keyboard-interactive/MFA 都复用 applyAuthConfig + answerPrompts + mfaPrompter）。
   * 上一跳认证后 `forwardOut('127.0.0.1', 0, next.host, next.port || 22)` 拿一条流，
   * 下一跳 `client.connect({ ...cfg, sock: stream })`；最后一条流交给目标 `config.sock`，
   * 目标自己的 ready / error / close / 重试 / MFA 逻辑原样复用。
   *
   * 代理：只有**根跳板**走它自己的 proxy（或全局 bastion.proxy）；非根跳板与目标自己的
   * proxy 都忽略（隧道已由根建立），并在日志里说明。
   *
   * 失败处理：
   *   - 目标就绪前任意一跳失败/提前关闭 → readyReject 带跳板名的可读错误 + 全链清理；
   *   - 目标就绪后某跳板断开 → handleJumpBroken → 整条连接按断开处理（终端收尾/重连提示）。
   */
  private startJumpChain(config: ConnectConfig, dbg: DebugTracer): void {
    const profile = this.profile;
    const hops = this.jumpHops;
    const gen = ++this.jumpGen;
    this.targetReady = false;
    let prev: Client | undefined;

    /** 整次跳板握手失败：清链、结束目标 client（若已开始连）、以可读错误拒掉 ready */
    const fail = (err: Error): void => {
      if (gen !== this.jumpGen) return;
      this.dbg?.failActive(err.message);
      log(`跳板链连接失败（${profile.name}）：${err.message}`);
      this.teardownJumpChain();
      try {
        this.client?.end();
      } catch {
        /* ignore */
      }
      this.dead = true;
      this.readyReject?.(err);
    };

    const step = async (i: number): Promise<void> => {
      if (gen !== this.jumpGen || this.dead) return;

      // 所有跳板都好了：从最后一跳转发到目标，把流交给目标 client
      if (i >= hops.length) {
        const lastHop = hops[hops.length - 1];
        let targetSock: ClientChannel;
        try {
          targetSock = await forwardOutVia(prev!, profile.host, profile.port || 22);
        } catch (e) {
          fail(
            new Error(
              `经跳板机「${lastHop.profile.name}」转发到目标 ${profile.host}:${profile.port || 22} 失败：${(e as Error).message}`
            )
          );
          return;
        }
        if (gen !== this.jumpGen || this.dead) {
          try {
            targetSock.destroy();
          } catch {
            /* ignore */
          }
          return;
        }
        this.jumpSocks.push(targetSock);
        config.sock = targetSock;
        dbg.info(
          1,
          `跳板链隧道已就绪（${hops.map((h) => h.profile.name).join(' → ')}）→ 目标 ${profile.username}@${profile.host}:${profile.port || 22}`
        );
        log(
          `已通过跳板链 ${[...hops.map((h) => h.profile.name), profile.name].join(' → ')} 建立隧道 → ${profile.host}:${profile.port || 22}`
        );
        try {
          this.client.connect(config);
          this.client.setNoDelay(true);
        } catch (e) {
          log(`经跳板链连接目标 ${profile.host}:${profile.port || 22} 发起失败: ${(e as Error).message}`);
          fail(
            new Error(
              `经跳板链连接目标 ${profile.host}:${profile.port || 22} 失败：${safeHopReason(e as Error, `${profile.host}:${profile.port || 22}`)}`
            )
          );
        }
        return;
      }

      const hop = hops[i];
      const hp = hop.profile;
      const hpPort = hp.port || 22;
      const hopLabel = `跳板机「${hp.name}」`;
      const isRoot = i === 0;
      dbg.log(1, `▶ 跳板 ${i + 1}/${hops.length}：${hp.username}@${hp.host}:${hpPort}（档案 ${hp.name}）`);

      // 非根跳板：经上一跳 forwardOut 一条流，作为这一跳的 sock
      let hopSock: ClientChannel | undefined;
      if (!isRoot) {
        try {
          hopSock = await forwardOutVia(prev!, hp.host, hpPort);
        } catch (e) {
          log(`${hopLabel}经上一跳转发失败: ${(e as Error).message}`);
          fail(
            new Error(
              `${hopLabel}连接失败：上一跳转发到 ${hp.host}:${hpPort} 失败：${safeHopReason(e as Error, `${hp.host}:${hpPort}`)}`
            )
          );
          return;
        }
        if (gen !== this.jumpGen || this.dead) {
          try {
            hopSock.destroy();
          } catch {
            /* ignore */
          }
          return;
        }
        this.jumpSocks.push(hopSock);
      }

      const hopClient = new Client();
      this.jumpClients.push(hopClient);
      const hopWait = dbg.wait(1, `${hopLabel} SSH 握手/认证`, {
        detail: `${hp.username}@${hp.host}:${hpPort}`,
        timeoutMs: 90000
      });

      let readyResolve: (() => void) | undefined;
      let readyReject: ((e: Error) => void) | undefined;
      const hopReady = new Promise<void>((res, rej) => {
        readyResolve = res;
        readyReject = rej;
      });
      hopReady.catch(() => {
        /* 没人等 ready 时（已 ready 后又断开）别变成 unhandledRejection */
      });
      let hopIsReady = false;
      let hopFailed = false;

      const hopFailure = (msg: string): void => {
        if (gen !== this.jumpGen) return;
        if (hopFailed) return;
        hopFailed = true;
        hopWait.fail(msg);
        if (hopIsReady) {
          // 已经连上过：目标还没就绪 → 整次握手失败；目标已就绪 → 由 handleJumpBroken 走断线流程
          if (!this.targetReady) fail(new Error(`${hopLabel}连接失败：${msg}`));
          return;
        }
        const err = new Error(`${hopLabel}连接失败：${msg}`);
        readyReject?.(err);
        fail(err);
      };

      // 每跳复用同一套 MFA / keyboard-interactive 应答（answerPrompts + mfaPrompter）
      hopClient.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
        log(`keyboard-interactive 挑战（${hopLabel}：${prompts.map((p) => p.prompt).join(' | ')}）`);
        dbg.info(1, `${hopLabel}要求 keyboard-interactive（${prompts.length} 个提示）`);
        void this.answerPrompts(prompts, hop.password)
          .then((answers) => {
            finish(answers);
          })
          .catch((e) => {
            stopMfaCountdown();
            log(`${hopLabel} MFA 应答失败: ${(e as Error).message}`);
            dbg.info(1, `${hopLabel} MFA 应答失败：${(e as Error).message}`);
            finish([]);
          });
      });

      hopClient.on('ready', () => {
        if (gen !== this.jumpGen || this.dead) {
          try {
            hopClient.end();
          } catch {
            /* ignore */
          }
          return;
        }
        hopIsReady = true;
        hopWait.ok('跳板认证成功');
        log(`跳板机认证成功（${hp.name}），继续建立隧道`);
        readyResolve?.();
      });

      hopClient.on('error', (err) => {
        if (gen !== this.jumpGen) return;
        const why = describeDisconnect(err);
        log(`${hopLabel} SSH 错误: ${err.message}｜${why}`);
        dbg.info(2, `${hopLabel} SSH 错误：${err.message}｜${why}`);
        // 给用户/终端的原因用安全中文（见 safeHopReason 说明）；原始 SSH 错误只进日志
        hopFailure(safeHopReason(err, `${hp.host}:${hpPort}`));
        // 目标已就绪后的跳板错误：直接按整条连接断开来处理
        if (hopIsReady && this.targetReady && !this.dead) this.handleJumpBroken(i, `SSH 错误：${err.message}`);
      });

      hopClient.on('close', () => {
        if (gen !== this.jumpGen) return;
        if (hopIsReady && this.targetReady && !this.dead) {
          this.handleJumpBroken(i, '连接被关闭');
          return;
        }
        hopFailure('连接被提前关闭（可能网络不通、认证没过或跳板主动断开；详情见日志）');
      });

      const hopCfg: ConnectConfig = {
        host: hp.host,
        port: hpPort,
        username: hp.username,
        readyTimeout: 60000, // 与目标一致：留足 MFA 输入时间
        keepaliveInterval: 30000,
        tryKeyboard: true
      };
      if (hopSock) hopCfg.sock = hopSock;
      const auth = this.applyAuthConfig(hopCfg, hp, hop.password, hop.passphrase);
      if (auth.fatal) {
        log(`${hopLabel} 认证配置有误: ${auth.fatal.message}`);
        hopFailure('认证配置有误（私钥/口令/agent 设置不对；详情见日志）');
        return;
      }

      if (isRoot) {
        // 根跳板：走它自己的 proxy 或全局 bastion.proxy（与目标直连时同一套解析）
        const resolved = resolveEffectiveProxy({
          profileProxy: hp.proxy,
          globalProxy: vscode.workspace.getConfiguration('bastion').get<string>('proxy', '') ?? ''
        });
        if (resolved.mode === 'invalid') {
          hopFailure(`代理地址不合法：${redactProxyUrl(resolved.raw)}`);
          return;
        }
        if (resolved.mode === 'proxy') {
          const proxyCfg = resolved.config;
          log(`经代理 ${proxyCfg.display} 连接根跳板 ${hp.host}:${hpPort}（来源：${resolved.source}；档案 ${hp.name}）`);
          const proxyWait = dbg.wait(1, `${hopLabel} 经代理建立隧道`, {
            detail: `${proxyCfg.display} → ${hp.host}:${hpPort}；连代理与握手各 15s 上限`,
            timeoutMs: 30000
          });
          try {
            const sock = await openProxyTunnel(proxyCfg, hp.host, hpPort);
            proxyWait.ok();
            if (gen !== this.jumpGen || this.dead) {
              try {
                sock.destroy();
              } catch {
                /* ignore */
              }
              return;
            }
            this.jumpSocks.push(sock);
            hopCfg.sock = sock;
          } catch (e) {
            proxyWait.fail((e as Error).message, { timedOut: /超时/.test((e as Error).message) });
            log(`${hopLabel} 经代理 ${proxyCfg.display} 连接失败: ${(e as Error).message}`);
            hopFailure(`经代理 ${proxyCfg.display} 连接失败（详情见日志）`);
            return;
          }
        }
      } else {
        // 非根跳板：它的 proxy 不再生效（流已经由上一跳的 forwardOut 供好了）
        const rawProxy = (hp.proxy ?? '').trim();
        if (rawProxy) {
          log(
            `跳板机「${hp.name}」不是根跳板，忽略它的 proxy 设置（${redactProxyUrl(rawProxy)}）—— 隧道已由根跳板/根代理建立`
          );
        }
      }

      try {
        hopClient.connect(hopCfg);
        hopClient.setNoDelay(true);
      } catch (e) {
        log(`${hopLabel} 发起连接失败: ${(e as Error).message}`);
        hopFailure(`发起连接失败：${safeHopReason(e as Error, `${hp.host}:${hpPort}`)}`);
        return;
      }
      try {
        await hopReady;
      } catch {
        return; // hopFailure 已经走过 fail()
      }
      if (gen !== this.jumpGen || this.dead) return;
      prev = hopClient;
      void step(i + 1);
    };

    void step(0);
  }

  get isAlive(): boolean {
    return !this.dead;
  }

  /** 认证成功时间（0 = 尚未连上），用于显示「已连 12m」 */
  get connectedAt(): number {
    return this.connectedAtMs;
  }

  /** 这条连接上还开着几个 shell 通道（「复用 N 个会话」） */
  get channelCount(): number {
    return this.channels.size;
  }

  /** 底层 ssh2 Client（供端口转发 forwardIn/forwardOut 用） */
  get rawClient(): Client {
    return this.client;
  }

  /**
   * 在同一条已认证连接上跑一条**只读短命令**（独立 exec 通道，用完即关）。
   *
   * 给性能监控这类「我们自己发的固定遥测命令」用：
   *   - 不占 PTY、不写终端、不经过 `exec` 的哨兵/静默判定 → **不会**打断用户或 AI 正在跑的命令；
   *   - 只接受调用方写死的命令（当前仅 `MONITOR_COMMAND`），不是给用户/AI 执行命令的入口。
   * 超时 / 打不开通道 / 连接断开都返回可读的 `error`，不抛异常。
   */
  execReadOnly(
    command: string,
    timeoutMs = 5000
  ): Promise<{ output: string; exitCode?: number; error?: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      if (this.dead || !this.client) {
        resolve({ output: '', error: '连接已断开' });
        return;
      }
      let settled = false;
      let output = '';
      let chan: ClientChannel | undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = (r: { output: string; exitCode?: number; error?: string; timedOut?: boolean }): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      timer = setTimeout(() => {
        try {
          chan?.close?.();
        } catch {
          /* ignore */
        }
        finish({ output, error: `执行超时（${timeoutMs}ms）`, timedOut: true });
      }, timeoutMs);
      try {
        this.client.exec(command, (err, stream) => {
          if (err || !stream) {
            finish({ output, error: err?.message ?? '打不开 exec 通道' });
            return;
          }
          chan = stream;
          stream.on('data', (d: Buffer) => {
            if (output.length < 256 * 1024) output += d.toString('utf8');
          });
          stream.stderr?.on('data', (d: Buffer) => {
            if (output.length < 256 * 1024) output += d.toString('utf8');
          });
          stream.on('close', (code?: number) => {
            finish({ output, exitCode: typeof code === 'number' ? code : undefined });
          });
          stream.on('error', (e: Error) => finish({ output, error: e.message }));
        });
      } catch (e) {
        finish({ output, error: (e as Error).message });
      }
    });
  }

  onClose(cb: () => void): void {
    this.closeListeners.push(cb);
  }

  /** 终端接管 MFA 输入（改成在终端内输动态码） */
  setMfaPrompter(p: MfaPrompter): void {
    this.mfaPrompter = p;
  }

  private async answerPrompts(
    prompts: Array<{ prompt: string; echo?: boolean }>,
    password: string
  ): Promise<string[]> {
    const answers: string[] = [];
    // 密码提示的文案是**厂商相关**的（password / 密码 / 口令 / パスワード…），
    // 写死三种会在别人的堡垒机上把密码提示当成 MFA 动态码来问。规则可配置，见 recognize.ts。
    const pwPatterns = resolvePasswordPrompts((k) => vscode.workspace.getConfiguration('bastion').get(k));
    for (const p of prompts) {
      if (isPasswordPrompt(p.prompt, pwPatterns)) {
        this.dbg?.info(2, '密码提示 → 用已保存的密码应答（不打印）')
        answers.push(password);
      } else {
        this.mfaAsked = true; // 问过动态码了：失败时才知道该说「动态码错了」
        startMfaCountdown();
        // 等用户输动态码是最常见的「卡住」：进这个 wait 后每 5 秒打一行心跳，
        // 一眼就知道是在等 MFA，而不是卡在网络/认证。
        const w = this.dbg?.wait(1, 'MFA 动态码输入', {
          detail: '在终端里输入后回车（不超时；动态码每 30 秒刷新）'
        })
        try {
          const ans = await this.mfaPrompter(p.prompt);
          this.lastMfaAnswer = ans; // 只用于脱敏
          w?.ok(`已收到 ${ans.length} 位动态码`)
          answers.push(ans);
        } catch (e) {
          w?.fail((e as Error).message)
          throw e
        } finally {
          stopMfaCountdown();
        }
      }
    }
    return answers;
  }

  async openShell(cols: number, rows: number): Promise<ClientChannel> {
    await this.ready;
    if (this.dead) {
      throw new Error('连接已断开');
    }
    const shellWait = this.dbg?.wait(1, '打开 shell 通道（PTY）', {
      detail: `${cols}×${rows}`,
      timeoutMs: 30000
    })
    return new Promise<ClientChannel>((resolve, reject) => {
      this.client.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
        if (err) {
          shellWait?.fail(err.message)
          reject(err);
          return;
        }
        shellWait?.ok()
        this.channels.add(stream);
        stream.once('close', () => this.channels.delete(stream));
        resolve(stream);
      });
    });
  }

  end(): void {
    // 跳板链不论目标是否已标记 dead，都要收干净（幂等）
    this.teardownJumpChain();
    if (this.dead) return;
    this.dead = true;
    try {
      this.client.end();
    } catch (e) {
      log(`关闭连接失败（${this.profile.name}）: ${(e as Error).message}`);
    }
  }
}

/** 连接池：按档案名缓存已认证连接，实现连接复用（一次 MFA，多开会话） */
export class ConnectionManager {
  private connections = new Map<string, SharedConnection>();

  get(profile: ConnectionProfile): SharedConnection | undefined {
    const c = this.connections.get(profile.name);
    return c && c.isAlive ? c : undefined;
  }

  getOrCreate(
    profile: ConnectionProfile,
    password: string,
    passphrase: string,
    jumpHops: JumpHop[] = []
  ): SharedConnection {
    const existing = this.get(profile);
    if (existing) {
      return existing;
    }
    const conn = new SharedConnection(profile, password, passphrase, jumpHops);
    this.connections.set(profile.name, conn);
    conn.onClose(() => {
      if (this.connections.get(profile.name) === conn) {
        this.connections.delete(profile.name);
      }
    });
    return conn;
  }

  /**
   * 把某个档案的连接从池子里摘掉（**不一定**关掉它）。
   *
   * 为什么必须要有：`SharedConnection` 自己捏着这次握手用的密码（`retryAuth` 会沿用它）。
   * 用户在钥匙串里清掉密码之后，池子里这个对象还留着旧密码 —— 下次连接
   * `ensureConnection` → `get()` 直接命中它，既不读钥匙串也不弹输入框，
   * 于是「密码清了，却还在用旧密码连 / 一直认证失败」（2026-11-27 维护者报的
   * "清理密码还是有问题，为什么清理不掉"就是这个）。
   *
   * 认证失败时尤其明显：`authFailed` 会让 close 回调提前 return，连接**不会**被池子自动摘掉。
   *
   * 有活着的通道时只摘池子、不 `end()`：那些终端还在用这条连接，不能因为清了密码把它们打死。
   */
  forget(name: string): { dropped: boolean; ended: boolean } {
    return forgetConnection(this.connections, name);
  }

  dispose(): void {
    for (const conn of this.connections.values()) {
      conn.end();
    }
    this.connections.clear();
  }
}
