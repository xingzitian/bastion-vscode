/**
 * 「显示密码前先验个人」—— 系统认证（Windows Hello / macOS Touch ID）的调用层。
 *
 * 为什么要做：凭据面板点「查看」就把明文亮出来，那层只防君子。至少要像系统钥匙串那样
 * 先要一次本人确认（PIN / 指纹 / 人脸）。
 *
 * 各平台怎么要：
 *   - Windows：WinRT `UserConsentVerifier.RequestVerificationAsync`。**不需要打包原生 exe** ——
 *     PowerShell 5.1 能直接加载 WinRT 类型并等异步结果（已实测 `CheckAvailabilityAsync` 可调）。
 *     系统没配 Hello（服务器常见）时返回 `DeviceNotPresent`，这时只能退回本地 PIN。
 *   - macOS：`LocalAuthentication`（LAContext）—— Node 碰不到，需要一个小 helper
 *     （`native/bastion-auth.swift`，随扩展打包；本仓库没有 Mac 构建环境，见 README 说明）。
 *     没装 helper / 机器没有 Touch ID 时同样退回本地 PIN。
 *   - 其它平台：没有系统认证。
 *
 * 这一层挡的是「坐到这台机器前的人」，挡不了「以你身份运行的程序」（密码仍在系统钥匙串里，
 * 只是加了门禁）。要后者得走自加密 vault，那是另一个决定。
 */

import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export type SystemAuthKind = 'windows-hello' | 'windows-password' | 'touch-id' | 'none'

export interface SystemAuthCheck {
  available: boolean
  kind: SystemAuthKind
  /** 不可用时的原因（给用户看的；英文枚举值原样带上） */
  reason?: string
}

export interface SystemAuthResult {
  ok: boolean
  /** 用户主动取消 / 重试次数用尽 / 设备不可用 等 */
  reason?: string
}

/** WinRT 枚举 → 可读原因（值来自 Windows.Security.Credentials.UI） */
const AVAILABILITY_REASON: Record<string, string> = {
  Available: '',
  DeviceNotPresent: '这台机器没有可用的 Windows Hello 设备（PIN/指纹/人脸都没配）',
  NotConfiguredForUser: '当前 Windows 用户没有配置 Windows Hello（去「设置 → 账户 → 登录选项」加一个 PIN）',
  DisabledByPolicy: 'Windows Hello 被组策略禁用',
  DeviceBusy: 'Windows Hello 正忙，稍后再试'
}

const RESULT_REASON: Record<string, string> = {
  Verified: '',
  DeviceNotPresent: '这台机器没有可用的 Windows Hello 设备',
  NotConfiguredForUser: '当前用户没有配置 Windows Hello',
  DisabledByPolicy: 'Windows Hello 被组策略禁用',
  DeviceBusy: 'Windows Hello 正忙',
  RetriesExhausted: '验证失败次数太多，稍后再试',
  Canceled: '你取消了验证'
}

/**
 * PowerShell 脚本：先取 AsTask 泛型方法，再用它等 WinRT 的 IAsyncOperation。
 *
 * 注意：**不把任何用户输入拼进脚本**（原因走环境变量 `BASTION_AUTH_REASON`），
 * 脚本本身是常量，避免引号/注入问题；执行时用 `-EncodedCommand` 传，连换行都不怕。
 */
export function buildWindowsAuthScript(mode: 'check' | 'verify'): string {
  const call =
    mode === 'check'
      ? '$op = $t::CheckAvailabilityAsync(); $enumType = [Windows.Security.Credentials.UI.UserConsentVerifierAvailability]'
      : '$op = $t::RequestVerificationAsync($env:BASTION_AUTH_REASON); $enumType = [Windows.Security.Credentials.UI.UserConsentVerificationResult]'
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null',
    '$t = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]',
    call,
    '$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
    '  $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and',
    '  $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\'',
    '})[0]',
    '$task = $asTask.MakeGenericMethod($enumType).Invoke($null, @($op))',
    '$task.Wait(120000) | Out-Null',
    'Write-Output ("BASTION_RESULT=" + $task.Result)'
  ].join('\r\n')
}

/** `-EncodedCommand` 要 base64(UTF-16LE) —— 这样脚本里的引号/换行/中文都不用过 shell */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/** 从 PowerShell 输出里取 `BASTION_RESULT=<枚举名>`（纯函数，便于测试） */
export function parseAuthOutput(out: string): string {
  const m = /BASTION_RESULT=([A-Za-z]+)/.exec(out ?? '')
  return m ? m[1] : ''
}

function runPowerShell(script: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    // 固定用 Windows PowerShell 5.1：PS7 里 WinRT 投影不可用
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)], {
      env,
      windowsHide: true
    })
    let out = ''
    const timer = setTimeout(() => {
      try {
        ps.kill()
      } catch {
        /* ignore */
      }
      resolve({ code: -1, out })
    }, timeoutMs)
    ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
    ps.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
    ps.on('error', () => {
      clearTimeout(timer)
      resolve({ code: -1, out })
    })
    ps.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out })
    })
  })
}

/** macOS helper 的路径（随扩展打包；找不到就是"没装"） */
export function macHelperPath(extensionPath: string): string {
  return `${extensionPath}/native/bastion-auth`
}

/** 现场编译出来的 helper 放这里（扩展目录在 ~/.vscode/extensions 下，别往里写东西） */
export function macCompiledHelperPath(): string {
  return path.join(os.homedir(), '.bastionshell', 'native', 'bastion-auth')
}

/**
 * macOS helper 的查找顺序：
 * 1) `~/.bastionshell/native/bastion-auth`（首次使用时现场编译的，优先级最高 —— 它一定对应本机架构，
 *    也不会有下载来的 quarantine 属性）；
 * 2) 扩展包里的 `native/bastion-auth`（发布时预编译的 universal binary，有就开箱即用）。
 */
export function macHelperCandidates(extensionPath: string): string[] {
  return [macCompiledHelperPath(), macHelperPath(extensionPath)]
}

/** 从候选里挑第一个存在的（纯函数，便于测试） */
export function firstExisting(candidates: string[], exists: (p: string) => boolean = fs.existsSync): string | null {
  for (const p of candidates) {
    if (p && exists(p)) return p
  }
  return null
}

/** findSwiftc 的可注入项（测试用：别让"这台机器装没装 Swift"决定测试结果） */
export interface SwiftcProbeOptions {
  /** PATH 找不到时兜底查的固定路径；默认 Xcode 命令行工具的常见位置 */
  fixedPaths?: string[]
  /** 路径存在性判断；默认 fs.existsSync */
  exists?: (p: string) => boolean
}

/** 找 swiftc：PATH 里没有就试 Xcode 命令行工具的固定位置 */
export function findSwiftc(env: NodeJS.ProcessEnv = process.env, opts: SwiftcProbeOptions = {}): string | null {
  try {
    const r = spawnSync('swiftc', ['--version'], { env, timeout: 8000, windowsHide: true })
    if (r.status === 0) return 'swiftc'
  } catch {
    /* 继续找绝对路径 */
  }
  // ⚠️ 固定路径 / 存在性判断可注入：GitHub 的 ubuntu-latest 镜像预装了 Swift
  //    （/usr/local/bin/swiftc 软链），只靠 `{ PATH: '' }` 断言"找不到 swiftc"会在 runner 上必挂
  //    （2026-12-22 定位：这就是 CI 从 12-02 起一直红的第二个原因）。产品默认行为不变，仍查下面两条。
  const fixedPaths = opts.fixedPaths ?? ['/usr/bin/swiftc', '/usr/local/bin/swiftc']
  const exists = opts.exists ?? fs.existsSync
  for (const p of fixedPaths) {
    try {
      if (exists(p)) return p
    } catch {
      /* ignore */
    }
  }
  return null
}

/**
 * 确保 macOS helper 可用：有就用（编译过的 → 打包的），都没有就**当场编译**。
 *
 * 为什么不指望"安装时编译"：VS Code 扩展没有安装时构建这一步（vsix 只是解压，没有 postinstall 钩子）。
 * 所以只有两条路 —— 发布时预编译（进 vsix），或者首次使用时编译（需要用户装了 Xcode 命令行工具）。
 * 这里实现后者，作为"包里没带二进制"时的兜底。
 */
export async function ensureMacHelper(extensionPath: string): Promise<{ path: string; note?: string } | { error: string }> {
  const hit = firstExisting(macHelperCandidates(extensionPath))
  if (hit) {
    // ⚠️ 包里带的二进制是在 Windows 上打包的，zip 里没有可执行位 —— macOS 上 spawn 会 EACCES。
    // 这里每次（幂等地）补一下 0755，失败也无所谓（可能本来就对）。
    try {
      fs.chmodSync(hit, 0o755)
    } catch {
      /* ignore */
    }
    return { path: hit }
  }

  const src = path.join(extensionPath, 'native', 'bastion-auth.swift')
  if (!fs.existsSync(src)) {
    return { error: '没有 Touch ID 组件（native/bastion-auth 未随扩展安装），也没有源码可以现场编译' }
  }
  const swiftc = findSwiftc()
  if (!swiftc) {
    return {
      error:
        '没有 Touch ID 组件，且找不到 swiftc（装 Xcode 命令行工具：xcode-select --install；或改用本地 PIN）'
    }
  }
  const out = macCompiledHelperPath()
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true })
  } catch (e) {
    return { error: `建目录失败：${(e as Error).message}` }
  }
  const note = await new Promise<string | null>((resolve) => {
    const ps = spawn(swiftc, ['-O', '-o', out, src], { windowsHide: true })
    let err = ''
    ps.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')))
    ps.on('error', (e) => resolve(`编译 Touch ID 组件失败：${e.message}`))
    ps.on('close', (code) => resolve(code === 0 ? null : `编译 Touch ID 组件失败：${err.trim().slice(-300) || `swiftc 退出码 ${code}`}`))
  })
  if (note) return { error: note }
  try {
    fs.chmodSync(out, 0o755)
  } catch {
    /* 失败也能试运行 */
  }
  if (!fs.existsSync(out)) return { error: '编译结束但没有产出二进制' }
  return { path: out, note: '已在本机现场编译 Touch ID 组件（首次使用）' }
}

/**
 * Windows 的「系统密码对话框」：CredUI + LogonUser。
 *
 * 为什么用它：有些机器没有 Windows Hello（服务器、或没配 PIN），但用户希望"看密码要先输 Windows 密码" ——
 * 这正是 Windows 自己的凭据对话框（标题「Windows 安全中心」，和 Edge 查看密码时弹的是同一类 UI）。
 * 校验用 `LogonUser`（本地/域账号可以；Microsoft 账号或 Azure AD 账号可能校验不了，那时会返回
 * `LogonFailed:<code>`，由调用方回落到本地 PIN）。
 *
 * 与 Hello 那条一样：**不把用户输入拼进脚本**（提示语走 `BASTION_AUTH_REASON`），
 * 脚本是常量、用 `-EncodedCommand` 传。
 */
export function buildWindowsPasswordAuthScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '    $src = @"',
    'using System;',
    'using System.ComponentModel;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    '',
    'public static class BastionCredUI {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  public struct CREDUI_INFO {',
    '    public int cbSize;',
    '    public IntPtr hwndParent;',
    '    public string pszMessageText;',
    '    public string pszCaptionText;',
    '    public IntPtr hbmBanner;',
    '  }',
    '',
    '  [DllImport("credui.dll", CharSet = CharSet.Unicode)]',
    '  public static extern int CredUIPromptForWindowsCredentials(',
    '    ref CREDUI_INFO pUiInfo, int dwAuthError, ref uint pulAuthPackage,',
    '    IntPtr pvInAuthBuffer, int ulInAuthBufferSize, out IntPtr ppvOutAuthBuffer,',
    '    out int pulOutAuthBufferSize, ref bool pfSave, int dwFlags);',
    '',
    '  [DllImport("credui.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool CredPackAuthenticationBuffer(',
    '    int dwFlags, string pszUserName, string pszPassword,',
    '    IntPtr pPackedCredentials, ref int pcbPackedCredentials);',
    '',
    '  [DllImport("credui.dll", CharSet = CharSet.Unicode)]',
    '  public static extern bool CredUnPackAuthenticationBuffer(',
    '    int dwFlags, IntPtr pAuthBuffer, int cbAuthBuffer,',
    '    StringBuilder pszUserName, ref int pcchMaxUserName,',
    '    StringBuilder pszDomainName, ref int pcchMaxDomainName,',
    '    StringBuilder pszPassword, ref int pcchMaxPassword);',
    '',
    '  [DllImport("credui.dll")]',
    '  public static extern void CredFree(IntPtr buffer);',
    '',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool LogonUser(',
    '    string lpszUsername, string lpszDomain, string lpszPassword,',
    '    int dwLogonType, int dwLogonProvider, out IntPtr phToken);',
    '',
    '  [DllImport("kernel32.dll")]',
    '  public static extern bool CloseHandle(IntPtr hObject);',
    '',
    '  public const int CREDUIWIN_GENERIC = 1;',
    '',
    '  // 返回：0 = 通过；1223 = 用户取消；1326 = 密码错；其它 = 失败码',
    '  public static int PromptAndVerify(string caption, string message, string prefilledUser, out string detail) {',
    '    detail = "";',
    '    var info = new CREDUI_INFO();',
    '    info.cbSize = Marshal.SizeOf(typeof(CREDUI_INFO));',
    '    info.pszCaptionText = caption;',
    '    info.pszMessageText = message;',
    '',
    '    IntPtr packed = IntPtr.Zero;',
    '    int packedSize = 0;',
    '    IntPtr outBuf = IntPtr.Zero;',
    '    int outSize = 0;',
    '    try {',
    '      // 当前 Windows 账号预填进用户名框（否则没人记得自己叫 "机器名\账号"）',
    '      if (!string.IsNullOrEmpty(prefilledUser)) {',
    '        CredPackAuthenticationBuffer(0, prefilledUser, "", IntPtr.Zero, ref packedSize);',
    '        if (packedSize > 0) {',
    '          packed = Marshal.AllocHGlobal(packedSize);',
    '          if (!CredPackAuthenticationBuffer(0, prefilledUser, "", packed, ref packedSize)) {',
    '            Marshal.FreeHGlobal(packed);',
    '            packed = IntPtr.Zero;',
    '            packedSize = 0;',
    '          }',
    '        }',
    '      }',
    '',
    '      uint authPackage = 0;',
    '      bool save = false;',
    '      int rc = CredUIPromptForWindowsCredentials(ref info, 0, ref authPackage, packed, packedSize, out outBuf, out outSize, ref save, CREDUIWIN_GENERIC);',
    '      if (rc != 0) { detail = "prompt rc=" + rc; return rc; }',
    '',
    '      var user = new StringBuilder(514);',
    '      var dom = new StringBuilder(514);',
    '      var pw = new StringBuilder(514);',
    '      int uLen = user.Capacity;',
    '      int dLen = dom.Capacity;',
    '      int pLen = pw.Capacity;',
    '      if (!CredUnPackAuthenticationBuffer(0, outBuf, outSize, user, ref uLen, dom, ref dLen, pw, ref pLen)) {',
    '        detail = "unpack";',
    '        return 1008;',
    '      }',
    '',
    '      IntPtr token;',
    '      if (LogonUser(user.ToString(), dom.ToString(), pw.ToString(), 2, 0, out token)) {',
    '        if (token != IntPtr.Zero) CloseHandle(token);',
    '        return 0;',
    '      }',
    '      int code = Marshal.GetLastWin32Error();',
    '      detail = code == 0 ? "logon failed" : new Win32Exception(code).Message;',
    '      return code == 0 ? 1 : code;',
    '    } finally {',
    '      if (packed != IntPtr.Zero) Marshal.FreeHGlobal(packed);',
    '      if (outBuf != IntPtr.Zero) CredFree(outBuf);',
    '    }',
    '  }',
    '}',
    '"@',
    '    Add-Type -TypeDefinition $src -Language CSharp | Out-Null',
    '',
    '$detail = ""',
    '$rc = [BastionCredUI]::PromptAndVerify("BastionShell", $env:BASTION_AUTH_REASON, $env:BASTION_AUTH_USER, [ref]$detail)',
    'if ($rc -eq 0) { Write-Output "BASTION_RESULT=Verified" }',
    'elseif ($rc -eq 1223) { Write-Output "BASTION_RESULT=Canceled:1223" }',
    'elseif ($rc -eq 1326) { Write-Output "BASTION_RESULT=WrongPassword" }',
    'else { Write-Output ("BASTION_RESULT=LogonFailed:" + $rc) }',
  ].join('\r\n')
}

/** 从 `LogonFailed:<code>` 里取错误码（纯函数） */
export function parseLogonCode(value: string): number {
  const m = /^LogonFailed:(\d+)$/.exec((value ?? '').trim())
  return m ? Number(m[1]) : 0
}

/**
 * 当前 Windows 账号的 `域\用户名`（CredUI 预填用）。
 * 取不到用户名就返回空串 —— 那样对话框只是不预填，不影响验证。
 */
export function windowsAccountName(): string {
  const user = (process.env.USERNAME ?? '').trim()
  if (!user) return ''
  const dom = (process.env.USERDOMAIN ?? '').trim()
  return dom ? `${dom}\\${user}` : user
}

/** LogonUser 常见失败码 → 人话 */
export function logonFailureReason(code: number): string {
  const map: Record<number, string> = {
    1326: '用户名或密码不对',
    1327: '这个账号没有密码（或密码为空），没法用系统密码验证；请用本地 PIN',
    1330: '账号密码已过期',
    1331: '账号被禁用',
    1385: '账号没有登录这台机器的权限',
    1008: '系统凭据对话框返回的数据解析失败'
  }
  return map[code] ?? `系统密码验证失败（LogonUser 错误码 ${code}）`
}

/**
 * 查这台机器有没有系统认证可用。
 * 任何异常（没 PowerShell / 没 helper / 超时）都算"不可用"，带上原因 —— 绝不抛。
 */
export async function checkSystemAuth(extensionPath: string): Promise<SystemAuthCheck> {
  if (process.platform === 'win32') {
    const r = await runPowerShell(buildWindowsAuthScript('check'), process.env, 15000)
    const value = parseAuthOutput(r.out)
    if (value === 'Available') return { available: true, kind: 'windows-hello' }
    // 没有 Hello（服务器常见）：改用 Windows 自己的凭据对话框（CredUI）要密码。
    // 账号没有密码时 LogonUser 会失败，再由调用方回落到本地 PIN。
    return {
      available: true,
      kind: 'windows-password',
      reason: (AVAILABILITY_REASON[value] ?? '调用 Windows Hello 失败') + '；改用 Windows 密码对话框'
    }
  }
  if (process.platform === 'darwin') {
    // 没有打包的 helper 也没关系：现场编译一份（见 ensureMacHelper）
    const helper = await ensureMacHelper(extensionPath)
    if ('error' in helper) return { available: false, kind: 'none', reason: helper.error }
    return await new Promise((resolve) => {
      const ps = spawn(helper.path, ['--check'], { windowsHide: true })
      let out = ''
      ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.on('error', () => resolve({ available: false, kind: 'none', reason: 'Touch ID 组件无法执行（可能被系统拦了）' }))
      ps.on('close', (code) => {
        if (code === 0) resolve({ available: true, kind: 'touch-id' })
        else resolve({ available: false, kind: 'none', reason: out.trim() || '这台 Mac 没有可用的 Touch ID' })
      })
    })
  }
  return { available: false, kind: 'none', reason: '这个平台没有系统认证接口' }
}

/**
 * 要一次系统认证。`reason` 会显示在系统弹窗里（"查看「中转」的密码"这种）。
 * 返回 ok=false 时 reason 已经是可以直接给用户看的一句话。
 *
 * Windows 的顺序：Windows Hello（PIN/指纹/人脸）→ 不可用就弹**系统密码对话框**（CredUI）；
 * 只有这两条都用不了（例如账号没密码）才由调用方回落到本地 PIN。
 * 用户**主动取消**时不自动换另一种弹窗 —— 否则会像"系统认证被绕过"。
 */
export async function requestSystemAuth(extensionPath: string, reason: string, kind: SystemAuthKind): Promise<SystemAuthResult> {
  const why = (reason ?? '').slice(0, 120) || '确认是本人'
  if (kind === 'windows-hello') {
    const env = { ...process.env, BASTION_AUTH_REASON: why }
    const r = await runPowerShell(buildWindowsAuthScript('verify'), env, 180000)
    const value = parseAuthOutput(r.out)
    if (value === 'Verified') return { ok: true }
    if (value === 'Canceled') return { ok: false, reason: RESULT_REASON.Canceled }
    // Hello 用不了 → 试系统密码对话框（用户要的就是这个）
    const pw = await requestWindowsPassword(reason)
    if (pw.ok) return pw
    if (/取消/.test(pw.reason ?? '')) return pw
    return { ok: false, reason: pw.reason ?? (RESULT_REASON[value] ?? 'Windows Hello 和系统密码验证都不可用') }
  }
  if (kind === 'windows-password') {
    return await requestWindowsPassword(reason)
  }
  if (kind === 'touch-id') {
    const helper = await ensureMacHelper(extensionPath)
    if ('error' in helper) return { ok: false, reason: helper.error }
    return await new Promise((resolve) => {
      const ps = spawn(helper.path, ['--reason', why], { windowsHide: true })
      let out = ''
      let settled = false
      const done = (r: SystemAuthResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(r)
      }
      // helper 自己 180 秒超时；这里再兜一层，免得面板无限挂着
      const timer = setTimeout(() => {
        try {
          ps.kill()
        } catch {
          /* ignore */
        }
        done({ ok: false, reason: '系统认证超时（没有响应）' })
      }, 150_000)
      ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.on('error', () => done({ ok: false, reason: 'Touch ID 组件不在（native/bastion-auth）' }))
      ps.on('close', (code) => {
        if (code === 0) done({ ok: true })
        else done({ ok: false, reason: out.trim() || 'Touch ID 验证没有通过' })
      })
    })
  }
  return { ok: false, reason: '这个平台没有系统认证接口' }
}

/** 弹 Windows 自己的凭据对话框（CredUI）并用 LogonUser 校验 */
async function requestWindowsPassword(reason: string): Promise<SystemAuthResult> {
  const env = {
    ...process.env,
    BASTION_AUTH_REASON: (reason ?? '').slice(0, 120) || '确认是本人',
    // 预填用户名：对话框里只让输密码（没人记得自己叫 "机器名\\账号"）
    BASTION_AUTH_USER: windowsAccountName()
  }
  // 90 秒：对话框一直没人操作时别把面板卡三分钟
  const r = await runPowerShell(buildWindowsPasswordAuthScript(), env, 90_000)
  const value = parseAuthOutput(r.out)
  if (value === 'Verified') return { ok: true }
  if (!value) return { ok: false, reason: '系统密码对话框没能打开（PowerShell / CredUI 不可用）' }
  if (value === 'WrongPassword' || value === 'Canceled') {
    if (value === 'Canceled') return { ok: false, reason: '你取消了 Windows 密码验证' }
    return { ok: false, reason: 'Windows 密码不对（再点一次可以重试）' }
  }
  const code = parseLogonCode(value)
  return { ok: false, reason: `${logonFailureReason(code)}（可改用本地 PIN）` }
}
