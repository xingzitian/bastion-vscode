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

import { spawn } from 'node:child_process'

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
    '$src = @"',
    'using System;',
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
    '  [DllImport("credui.dll", CharSet = CharSet.Unicode)]',
    '  public static extern bool CredUnPackAuthenticationBuffer(',
    '    int dwFlags, IntPtr pAuthBuffer, int cbAuthBuffer,',
    '    StringBuilder pszUserName, ref int pcchMaxUserName,',
    '    StringBuilder pszDomainName, ref int pcchMaxDomainName,',
    '    StringBuilder pszPassword, ref int pcchMaxPassword);',
    '',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool LogonUser(',
    '    string lpszUsername, string lpszDomain, string lpszPassword,',
    '    int dwLogonType, int dwLogonProvider, out IntPtr phToken);',
    '',
    '  [DllImport("kernel32.dll")]',
    '  public static extern bool CloseHandle(IntPtr hObject);',
    '',
    '  [DllImport("ole32.dll")]',
    '  public static extern void CoTaskMemFree(IntPtr pv);',
    '}',
    '"@',
    'Add-Type -TypeDefinition $src -Language CSharp | Out-Null',
    '',
    '$info = New-Object BastionCredUI+CREDUI_INFO',
    '$info.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type]("BastionCredUI+CREDUI_INFO"))',
    '$info.hwndParent = [IntPtr]::Zero',
    '$info.pszCaptionText = "BastionShell"',
    '$info.pszMessageText = $env:BASTION_AUTH_REASON',
    '$info.hbmBanner = [IntPtr]::Zero',
    '',
    '$authPackage = 0',
    '$outBuf = [IntPtr]::Zero',
    '$outSize = 0',
    '$save = $false',
    '# CREDUIWIN_GENERIC：用户名 + 密码的通用对话框',
    '$flags = 1',
    '$rc = [BastionCredUI]::CredUIPromptForWindowsCredentials([ref]$info, 0, [ref]$authPackage, [IntPtr]::Zero, 0, [ref]$outBuf, [ref]$outSize, [ref]$save, $flags)',
    'if ($rc -ne 0) {',
    '  # 1223 = 用户取消；其它也按取消处理（由调用方决定要不要回落）',
    '  Write-Output ("BASTION_RESULT=Canceled:" + $rc)',
    '  exit 0',
    '}',
    '',
    '$sbUser = New-Object System.Text.StringBuilder 512',
    '$uLen = 512',
    '$sbDom = New-Object System.Text.StringBuilder 512',
    '$dLen = 512',
    '$sbPw = New-Object System.Text.StringBuilder 512',
    '$pLen = 512',
    '$unpacked = [BastionCredUI]::CredUnPackAuthenticationBuffer(0, $outBuf, $outSize, $sbUser, [ref]$uLen, $sbDom, [ref]$dLen, $sbPw, [ref]$pLen)',
    '[BastionCredUI]::CoTaskMemFree($outBuf)',
    'if (-not $unpacked) { Write-Output "BASTION_RESULT=LogonFailed:1008"; exit 0 }',
    '',
    '$token = [IntPtr]::Zero',
    '# 2 = LOGON32_LOGON_INTERACTIVE，0 = LOGON32_PROVIDER_DEFAULT',
    '$ok = [BastionCredUI]::LogonUser($sbUser.ToString(), $sbDom.ToString(), $sbPw.ToString(), 2, 0, [ref]$token)',
    'if ($ok) {',
    '  if ($token -ne [IntPtr]::Zero) { [BastionCredUI]::CloseHandle($token) | Out-Null }',
    '  Write-Output "BASTION_RESULT=Verified"',
    '} else {',
    '  $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()',
    '  if ($code -eq 1326) { Write-Output "BASTION_RESULT=WrongPassword" }',
    '  else { Write-Output ("BASTION_RESULT=LogonFailed:" + $code) }',
    '}'
  ].join('\r\n')
}

/** 从 `LogonFailed:<code>` 里取错误码（纯函数） */
export function parseLogonCode(value: string): number {
  const m = /^LogonFailed:(\d+)$/.exec((value ?? '').trim())
  return m ? Number(m[1]) : 0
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
    return await new Promise((resolve) => {
      const helper = macHelperPath(extensionPath)
      const ps = spawn(helper, ['--check'], { windowsHide: true })
      let out = ''
      ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.on('error', () =>
        resolve({ available: false, kind: 'none', reason: '没有 Touch ID 组件（native/bastion-auth 未随扩展安装）' })
      )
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
    return await new Promise((resolve) => {
      const ps = spawn(macHelperPath(extensionPath), ['--reason', why], { windowsHide: true })
      let out = ''
      ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
      ps.on('error', () => resolve({ ok: false, reason: 'Touch ID 组件不在（native/bastion-auth）' }))
      ps.on('close', (code) => {
        if (code === 0) resolve({ ok: true })
        else resolve({ ok: false, reason: out.trim() || 'Touch ID 验证没有通过' })
      })
    })
  }
  return { ok: false, reason: '这个平台没有系统认证接口' }
}

/** 弹 Windows 自己的凭据对话框（CredUI）并用 LogonUser 校验 */
async function requestWindowsPassword(reason: string): Promise<SystemAuthResult> {
  const env = { ...process.env, BASTION_AUTH_REASON: (reason ?? '').slice(0, 120) || '确认是本人' }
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
