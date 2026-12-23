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

  constructor(profile: ConnectionProfile, password: string, passphrase: string) {
    this.profile = profile;
    this.password = password;
    this.passphrase = passphrase;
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
    if (!old) return;
    try {
      old.removeAllListeners();
      old.end();
    } catch (e) {
      log(`关闭旧连接失败（${this.profile.name}）: ${(e as Error).message}`);
    }
  }

  /** 发起一次握手：新建 ssh2 Client、挂事件、连接 */
  private handshake(): void {
    const profile = this.profile;
    const password = this.password;
    const passphrase = this.passphrase;
    this.client = new Client();
    // 连接调试（-v/-vv/-vvv）：tracer 动态读当前级别 —— 卡住之后再打开设置，最多 5 秒就能看到等待心跳。
    // secrets 传进去：每行输出前把密码/口令/动态码抹成 ***（ssh2 自身不打印这些，这里是兜底）。
    const dbg = new DebugTracer({
      emit: (m) => log(m),
      secrets: () => [this.password, this.passphrase, this.lastMfaAnswer]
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
      this.connectedAtMs = Date.now();
      tcpWait?.ok()
      kexWait?.ok()
      authWait?.ok('认证成功，连接可供复用')
      log(`认证成功（${profile.name}），连接可供复用`);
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
    });

    this.client.on('close', () => {
      // 还没结束的等待（握手/认证/开通道）统一收尾，别留「⏳ 仍在等」；再停心跳
      dbg.failActive(this.lastDisconnectReason ?? '连接被关闭')
      dbg.dispose()
      // 若认证尚未完成就断连，让 ready 拒绝（否则 openShell 会一直悬挂）
      this.readyReject?.(new Error('连接被远端关闭'));
      // 认证失败的收尾交给重试逻辑：这里既不算「断了」，也不该弹重连提示
      if (this.authFailed) return;
      if (!this.dead) {
        this.dead = true;
        log(`连接已断开（${profile.name}）｜${this.lastDisconnectReason ?? describeDisconnect(undefined)}`);
        const cbs = this.closeListeners.slice();
        this.closeListeners = [];
        for (const cb of cbs) cb();
      }
    });

    const config: ConnectConfig = {
      host: profile.host,
      port: profile.port || 22,
      username: profile.username,
      readyTimeout: 60000, // 留足 MFA 输入时间
      keepaliveInterval: 30000, // 空闲保活，防止断连
      tryKeyboard: true, // 关键：允许 keyboard-interactive（堡垒机 MFA 必需）
    };
    // 私钥路径分三种：空（用 agent）/ 公钥（多半是填错了）/ 真私钥
    const keyKind = profile.authMethod === 'key' ? classifyKeyPath(profile.privateKeyPath).kind : 'none';
    if (keyKind === 'private' && profile.privateKeyPath) {
      try {
        config.privateKey = fs.readFileSync(profile.privateKeyPath);
        if (passphrase) {
          config.passphrase = passphrase;
        }
      } catch (e) {
        this.readyReject?.(e as Error);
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
        this.readyReject?.(
          new Error(
            `私钥路径填的是公钥（${profile.privateKeyPath}）—— 私钥文件不该填 .pub；` +
              '如果用 1Password / OpenSSH agent，请把「私钥路径」清空，并确认 agent 已启动'
          )
        );
      }
    }

    authLabel = config.privateKey
      ? '公钥认证（私钥）'
      : config.agent
        ? '公钥认证（SSH agent）'
        : '密码 / keyboard-interactive'
    // -vvv：挂上 ssh2 的协议级 debug（KEX/算法协商/认证尝试/服务端 debug 原文…）。
    // 只在握手开始时就是 -vvv 才挂：ssh2 有 260 处 debug 回调，平时挂上等于白拼字符串。
    // （-v / -vv 是即时的：卡住时中途打开也能看到阶段行与心跳；-vvv 的协议行需重连一次。）
    if (dbg.level >= 3) config.debug = (msg: string) => dbg.ssh(msg)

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

  getOrCreate(profile: ConnectionProfile, password: string, passphrase: string): SharedConnection {
    const existing = this.get(profile);
    if (existing) {
      return existing;
    }
    const conn = new SharedConnection(profile, password, passphrase);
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
