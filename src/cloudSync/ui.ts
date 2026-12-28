/**
 * 云同步界面：`bastion.cloudSync` 命令（QuickPick / InputBox / 确认弹窗 / 进度 / 结果汇总）。
 *
 * 主菜单：WebDAV / S3 兼容对象存储 / SFTP·SSH / 导出到文件夹（快照） / 从文件夹导入（快照） / 清除已保存的同步设置。
 * 每个方式：未配置 → 配置向导（先测连接，失败可重试/重填/取消）；已配置 → 操作菜单
 * （双向同步（推荐）/ 上传 / 下载 / 修改连接设置 / 清除这个方式的连接设置）。
 *
 * 不自动后台同步、不自动合并；冲突跳过并在弹窗里让用户选用哪边；覆盖/删除前先备份；
 * 所有异常都在本模块兜住（showErrorMessage/warning + log），不会把异常抛到命令外。
 */

import * as vscode from 'vscode'
import {
  testWebDavConnection,
  testS3Connection,
  readSnapshot
} from '../core/cloudSync'
import { getProfiles } from '../profiles'
import { ctx } from '../state'
import { log } from '../log'
import {
  SYNC_METHODS,
  clearMethodConfig,
  getSavedConfig,
  getSavedMethodConfig,
  getWebDavPassword,
  getS3SecretKey,
  saveS3Connection,
  saveSftpConnection,
  saveWebDavConnection,
  type AnySavedConfig,
  type SavedCloudSyncConfig,
  type SavedS3Config,
  type SavedSftpConfig,
  type SavedWebDavConfig,
  type SyncMethod
} from './config'
import {
  applySnapshotImport,
  exportLocalSnapshot,
  snapshotFileCount,
  type ImportSummary
} from './local'
import { defaultRemoteDir, normalizeRemoteDir, probeSftpConnection } from './sftp'
import {
  METHOD_LABEL,
  describeTarget,
  formatConflictList,
  formatSyncSummary,
  planBothSync,
  runMethodSync,
  type MethodSyncOutcome
} from './sync'

/** 把任意异常转成可读文案 */
function errorText(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e ?? '未知错误')
}

function logUi(msg: string): void {
  log(`[云同步] ${msg}`)
}

// ───────────────────────── 输入/选择小工具 ─────────────────────────

interface PickItem extends vscode.QuickPickItem {
  label: string
}

/** 兼容真实 VS Code（返回 item 对象）与测试桩（可能直接返回 label 字符串） */
function pickValue<T extends PickItem>(items: readonly T[], raw: unknown): T | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return items.find((i) => i.label === raw)
  return raw as T
}

interface AskOptions {
  prompt: string
  placeHolder?: string
  value?: string
  password?: boolean
  title?: string
  validate?: (value: string) => string | undefined
}

/**
 * 问一个输入框：真实 VS Code 用 validateInput 当场拦截；桩/宿主不调用 validateInput 时，
 * 这里再校验一次并让用户「重新填写 / 取消」。返回 undefined = 取消。
 */
async function askField(o: AskOptions): Promise<string | undefined> {
  for (;;) {
    let raw: string | undefined
    try {
      raw = await vscode.window.showInputBox({
        prompt: o.prompt,
        placeHolder: o.placeHolder,
        value: o.value,
        password: o.password === true,
        ignoreFocusOut: true,
        title: o.title,
        validateInput: (v: string) => (o.validate ? o.validate(v) : undefined)
      })
    } catch (e) {
      logUi(`输入框异常：${errorText(e)}`)
      return undefined
    }
    if (raw === undefined) return undefined
    if (!o.validate) return raw
    const err = o.validate(raw)
    if (!err) return raw
    let action: string | undefined
    try {
      action = await vscode.window.showWarningMessage(`输入无效：${err}`, { modal: true }, '重新填写', '取消')
    } catch {
      return undefined
    }
    if (action !== '重新填写') return undefined
  }
}

async function askConfirm(options: {
  message: string
  detail?: string
  buttons: string[]
  cancelLabel?: string
}): Promise<string | undefined> {
  try {
    return await vscode.window.showWarningMessage(
      options.message,
      { modal: true, ...(options.detail ? { detail: options.detail } : {}) },
      ...options.buttons
    )
  } catch (e) {
    logUi(`确认弹窗异常：${errorText(e)}`)
    return undefined
  }
}

async function withProgress<T>(title: string, task: (progress: vscode.Progress<{ message?: string; increment?: number }>) => Promise<T>): Promise<T> {
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: false },
      async (progress) => await task(progress)
    )
  } catch (e) {
    throw e
  }
}

function safeReport(progress: vscode.Progress<{ message?: string; increment?: number }>, message: string): void {
  try {
    progress.report({ message })
  } catch {
    /* 进度 UI 报错不影响同步 */
  }
}

// ───────────────────────── 配置向导 ─────────────────────────

function validHttpUrl(raw: string, what: string): string | undefined {
  const s = (raw ?? '').trim()
  if (!s) return `请输入 ${what}`
  if (!/^https?:\/\//i.test(s)) return `${what} 需以 http:// 或 https:// 开头`
  try {
    const u = new URL(s)
    if (!u.hostname) return `${what} 缺少主机名`
  } catch {
    return `${what} 不是合法的 URL`
  }
  return undefined
}

/**
 * WebDAV 配置向导：地址 → 用户名 → 密码（SecretStorage）→（https 时问是否忽略证书校验，默认否）→ 测连接。
 * 失败弹窗允许「重试 / 重新填写 / 取消」。成功保存并返回保存的非密配置；取消返回 undefined。
 * `existing` 用于「修改连接设置」：预填旧值，密码留空 = 保持已保存的密码。
 */
export async function configureWebDav(ctx: vscode.ExtensionContext, existing?: SavedWebDavConfig): Promise<SavedWebDavConfig | undefined> {
  const existingPwd = existing ? await getWebDavPassword(ctx) : undefined
  const hasExistingPwd = existingPwd !== undefined
  for (;;) {
    const urlRaw = await askField({
      title: 'BastionShell 云同步 · WebDAV 连接设置',
      prompt: 'WebDAV 地址（根 URL；会在其下创建/读取 bastion-sync/）',
      placeHolder: 'https://dav.jianguoyun.com/dav/',
      value: existing?.url ?? '',
      validate: (v) => validHttpUrl(v, 'WebDAV 地址')
    })
    if (urlRaw === undefined) return undefined
    const url = urlRaw.trim()
    const userRaw = await askField({
      title: 'BastionShell 云同步 · WebDAV 连接设置',
      prompt: 'WebDAV 用户名（服务器不需要认证可留空）',
      placeHolder: '例如 syncuser 或邮箱',
      value: existing?.username ?? ''
    })
    if (userRaw === undefined) return undefined
    const username = userRaw.trim()
    const pwdRaw = await askField({
      title: 'BastionShell 云同步 · WebDAV 连接设置',
      prompt: hasExistingPwd ? 'WebDAV 密码（留空 = 保持已保存的密码；保存到系统钥匙串 SecretStorage）' : 'WebDAV 密码（保存到系统钥匙串 SecretStorage；匿名可留空）',
      password: true
    })
    if (pwdRaw === undefined) return undefined
    // 留空且已有旧密码 → 沿用旧密码；否则用这次输入（空串 = 匿名/无密码）
    const keepOld = pwdRaw === '' && hasExistingPwd
    const passwordForTest = keepOld ? existingPwd ?? '' : pwdRaw

    let insecureTls = existing?.insecureTls === true
    if (/^https:\/\//i.test(url)) {
      const tlsItems = [{ label: '否（推荐，校验证书）' }, { label: '是（忽略证书校验，仅用于自签证书）' }]
      const raw = await vscode.window.showQuickPick(tlsItems, {
        title: 'BastionShell 云同步 · WebDAV 连接设置',
        placeHolder: '是否忽略 HTTPS 证书校验？（默认否）',
        ignoreFocusOut: true
      })
      const picked = pickValue(tlsItems, raw)
      if (!picked) return undefined
      insecureTls = picked.label.startsWith('是')
    }

    for (;;) {
      const test = await withProgress('BastionShell 云同步 · 测试 WebDAV 连接…', async () => {
        try {
          return await testWebDavConnection({ url, username, password: passwordForTest, ...(insecureTls ? { insecureTls: true } : {}) })
        } catch (e) {
          return { ok: false, message: errorText(e) }
        }
      })
      if (test.ok) {
        try {
          const saved = await saveWebDavConnection(ctx, { url, username, password: keepOld ? undefined : pwdRaw, insecureTls })
          return saved
        } catch (e) {
          logUi(`保存 WebDAV 配置失败：${errorText(e)}`)
          void vscode.window.showErrorMessage(`保存 WebDAV 同步设置失败：${errorText(e)}`)
          return undefined
        }
      }
      const action = await askConfirm({
        message: `WebDAV 连接测试失败：${test.message}`,
        detail: `目标：${url}（用户 ${username || '匿名'}）\n请检查地址、用户名/密码（应用密码）、网络；失败原因见上。`,
        buttons: ['重试', '重新填写', '取消']
      })
      if (action === '重试') continue
      if (action === '重新填写') break
      return undefined
    }
  }
}

/** 按 endpoint 推断是否用 path-style：AWS / 阿里云 OSS 域名默认 virtual-hosted，其它（MinIO/R2/自建）用 path-style */
export function inferS3PathStyle(endpoint: string): boolean {
  try {
    const host = new URL(endpoint.trim()).hostname.toLowerCase()
    const virtual = host === 'amazonaws.com' || host.endsWith('.amazonaws.com') || host === 'aliyuncs.com' || host.endsWith('.aliyuncs.com')
    return !virtual
  } catch {
    return true
  }
}

/**
 * S3 兼容对象存储配置向导：Endpoint → Region（默认 us-east-1）→ Bucket → Prefix（默认 bastion-sync）→
 * Access Key ID → Secret Access Key（SecretStorage）→ 测连接（ListObjectsV2）。失败可重试/重填/取消。
 */
export async function configureS3(ctx: vscode.ExtensionContext, existing?: SavedS3Config): Promise<SavedS3Config | undefined> {
  const existingSecret = existing ? await getS3SecretKey(ctx) : undefined
  const hasExistingSecret = existingSecret !== undefined
  for (;;) {
    const endpointRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: 'S3 Endpoint（服务地址；如 https://s3.us-east-1.amazonaws.com、Cloudflare R2 的 https://<account>.r2.cloudflarestorage.com、自建 MinIO 地址）',
      placeHolder: 'https://s3.us-east-1.amazonaws.com',
      value: existing?.endpoint ?? '',
      validate: (v) => validHttpUrl(v, 'S3 Endpoint')
    })
    if (endpointRaw === undefined) return undefined
    const endpoint = endpointRaw.trim()
    const regionRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: 'Region（AWS 如 us-east-1；Cloudflare R2 填 auto）',
      placeHolder: 'us-east-1',
      value: existing?.region ?? 'us-east-1',
      validate: (v) => ((v ?? '').trim() ? undefined : '请输入 Region（例如 us-east-1；R2 填 auto）')
    })
    if (regionRaw === undefined) return undefined
    const region = regionRaw.trim() || 'us-east-1'
    const bucketRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: 'Bucket 名称（桶需要已存在，且当前 Access Key 有读写权限）',
      placeHolder: 'my-bucket',
      value: existing?.bucket ?? '',
      validate: (v) => ((v ?? '').trim() ? undefined : '请输入 Bucket 名称')
    })
    if (bucketRaw === undefined) return undefined
    const bucket = bucketRaw.trim()
    const prefixRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: '对象前缀（默认 bastion-sync；留空也按 bastion-sync）',
      placeHolder: 'bastion-sync',
      value: existing?.prefix ?? 'bastion-sync'
    })
    if (prefixRaw === undefined) return undefined
    const prefix = (prefixRaw || 'bastion-sync').trim().replace(/^\/+|\/+$/g, '') || 'bastion-sync'
    const akRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: 'Access Key ID（非密，保存在本机 cloud-sync.json）',
      placeHolder: 'AKIA...',
      value: existing?.accessKeyId ?? '',
      validate: (v) => ((v ?? '').trim() ? undefined : '请输入 Access Key ID')
    })
    if (akRaw === undefined) return undefined
    const accessKeyId = akRaw.trim()
    const secretRaw = await askField({
      title: 'BastionShell 云同步 · S3 兼容对象存储连接设置',
      prompt: hasExistingSecret ? 'Secret Access Key（留空 = 保持已保存的 Secret；保存到系统钥匙串 SecretStorage）' : 'Secret Access Key（保存到系统钥匙串 SecretStorage）',
      password: true
    })
    if (secretRaw === undefined) return undefined
    const keepOld = secretRaw === '' && hasExistingSecret
    const secretForTest = keepOld ? existingSecret ?? '' : secretRaw
    const pathStyle = inferS3PathStyle(endpoint)

    for (;;) {
      const test = await withProgress('BastionShell 云同步 · 测试 S3 连接…', async () => {
        try {
          return await testS3Connection({
            endpoint,
            region,
            bucket,
            prefix,
            accessKeyId,
            secretAccessKey: secretForTest,
            pathStyle
          })
        } catch (e) {
          return { ok: false, message: errorText(e) }
        }
      })
      if (test.ok) {
        try {
          const saved = await saveS3Connection(ctx, {
            endpoint,
            region,
            bucket,
            prefix,
            accessKeyId,
            secretAccessKey: keepOld ? undefined : secretRaw,
            pathStyle
          })
          return saved
        } catch (e) {
          logUi(`保存 S3 配置失败：${errorText(e)}`)
          void vscode.window.showErrorMessage(`保存 S3 同步设置失败：${errorText(e)}`)
          return undefined
        }
      }
      const action = await askConfirm({
        message: `S3 连接测试失败：${test.message}`,
        detail: `目标：${endpoint} / bucket ${bucket} / 前缀 ${prefix}（region ${region}，${pathStyle ? 'path-style' : 'virtual-hosted'}）\n请检查 Endpoint、Region、Bucket 是否存在、Access Key / Secret 与权限。`,
        buttons: ['重试', '重新填写', '取消']
      })
      if (action === '重试') continue
      if (action === '重新填写') break
      return undefined
    }
  }
}

/**
 * SFTP / SSH 服务器配置向导：选直连档案（mode=direct，可带 jump）→ 远端目录（默认 /home/<username>/bastion-sync）→
 * 用 `createSftpRemote` 做一次 list 探测（连不上/权限给出原因，允许重试/重填/取消）→ 保存。
 */
export async function configureSftp(ctx: vscode.ExtensionContext, existing?: SavedSftpConfig): Promise<SavedSftpConfig | undefined> {
  const directProfiles = getProfiles(ctx).filter((p) => p.mode === 'direct')
  if (directProfiles.length === 0) {
    void vscode.window.showWarningMessage(
      '没有可用于 SFTP 同步的直连档案（mode=direct）。请先在侧边栏新建/编辑一个普通服务器档案（mode 选 direct；如果服务器在内网，可以给它设置 jump 跳板机），再回来配置 SFTP 同步。'
    )
    return undefined
  }
  for (;;) {
    const items = directProfiles.map((p) => ({
      label: p.name,
      description: `${p.username}@${p.host}:${p.port}`,
      detail: p.jump ? `经跳板机：${p.jump}` : undefined,
      profile: p
    }))
    let raw: unknown
    try {
      raw = await vscode.window.showQuickPick(items, {
        title: 'BastionShell 云同步 · SFTP / SSH 服务器连接设置',
        placeHolder: '选择用于 SFTP 同步的直连档案（mode=direct；可带 jump 跳板机；凭据走档案现有密码/私钥/口令）',
        ignoreFocusOut: true
      })
    } catch (e) {
      logUi(`选择档案异常：${errorText(e)}`)
      return undefined
    }
    let picked = pickValue(items, raw)
    if (!picked && typeof raw === 'string') picked = items.find((i) => i.label === raw || i.profile.name === raw)
    if (!picked) return undefined
    const profile = picked.profile
    const defDir = defaultRemoteDir(profile)
    const customize = await askField({
      title: 'BastionShell 云同步 · SFTP / SSH 服务器连接设置',
      prompt: `远端同步目录（绝对路径；留空 = 默认 ${defDir}；~ 会展开为 /home/${profile.username}/）`,
      placeHolder: defDir,
      value: existing && existing.profile === profile.name ? existing.remoteDir : defDir,
      validate: (v) => {
        try {
          normalizeRemoteDir(v, profile.username, defDir)
          return undefined
        } catch (e) {
          return errorText(e)
        }
      }
    })
    if (customize === undefined) return undefined
    const remoteDir = normalizeRemoteDir(customize, profile.username, defDir)

    for (;;) {
      const probe = await withProgress('BastionShell 云同步 · 测试 SFTP 连接与远端目录…', async () => {
        try {
          return await probeSftpConnection(ctx, { profile: profile.name, remoteDir })
        } catch (e) {
          return { ok: false, message: errorText(e) }
        }
      })
      if (probe.ok) {
        try {
          return saveSftpConnection(ctx, { profile: profile.name, remoteDir })
        } catch (e) {
          logUi(`保存 SFTP 配置失败：${errorText(e)}`)
          void vscode.window.showErrorMessage(`保存 SFTP 同步设置失败：${errorText(e)}`)
          return undefined
        }
      }
      const action = await askConfirm({
        message: `SFTP 连接测试失败：${probe.message}`,
        detail: `档案：${profile.name}（${profile.username}@${profile.host}:${profile.port}）\n远端目录：${remoteDir}\n请检查档案的密码/私钥/口令、主机与端口、跳板机，以及该用户对目录的读写权限。`,
        buttons: ['重试', '重新填写', '取消']
      })
      if (action === '重试') continue
      if (action === '重新填写') break
      return undefined
    }
  }
}

/** 按方式分派到对应配置向导（`existing` 用于修改连接设置） */
export async function configureMethod(
  ctx: vscode.ExtensionContext,
  method: SyncMethod,
  existing?: AnySavedConfig
): Promise<AnySavedConfig | undefined> {
  if (method === 'webdav') return await configureWebDav(ctx, existing as SavedWebDavConfig | undefined)
  if (method === 's3') return await configureS3(ctx, existing as SavedS3Config | undefined)
  return await configureSftp(ctx, existing as SavedSftpConfig | undefined)
}

// ───────────────────────── 同步执行 + 结果/冲突弹窗 ─────────────────────────

function summarizeFiles(files: string[], max = 30): string {
  if (files.length === 0) return '无'
  return files.length > max ? `${files.slice(0, max).join('、')} 等 ${files.length} 个` : files.join('、')
}

async function confirmMirrorDirection(method: SyncMethod, direction: 'upload' | 'download'): Promise<boolean> {
  const label = METHOD_LABEL[method]
  if (direction === 'upload') {
    const choice = await askConfirm({
      message: `上传（本机 → 远端）：用本机配置覆盖远端？`,
      detail:
        `方式：${label}\n` +
        `以本机为准镜像到远端：本机有的同步文件会写入/覆盖远端（远端已有的不同旧值会先备份到远端 backup/<时间戳>/）；\n` +
        `远端多出的同步文件会先备份再删除。只包含白名单配置原样 JSON + settings.json，不会上传密码/凭据/令牌/日志/历史/报告。\n` +
        `本机是源，不做本机备份。`,
      buttons: ['上传到远端', '取消']
    })
    return choice === '上传到远端'
  }
  const choice = await askConfirm({
    message: `下载（远端 → 本机）：用远端配置覆盖本机？`,
    detail:
      `方式：${label}\n` +
      `以远端为准镜像到本机：远端有的同步文件会写入本机（本机已有的不同旧值会先备份到 backups/cloud-sync/<时间戳>/；\n` +
      `settings.json 会应用到 VS Code 用户设置）；本机多出的同步文件会先备份再删除（不会删除本机的 VS Code 设置）。\n` +
      `远端是源，不做远端备份。`,
    buttons: ['下载到本机', '取消']
  })
  return choice === '下载到本机'
}

/** 冲突弹窗：返回用户选择的方向；取消/关闭 = 先不管 */
async function askConflictChoice(outcome: MethodSyncOutcome): Promise<'upload' | 'download' | 'skip'> {
  const conflicts = outcome.result.conflicts
  const n = conflicts.length
  const names = summarizeFiles(conflicts.map((c) => c.relPath))
  const msg = `有 ${n} 个同步文件冲突（${names}），本次没有动它们。要用哪边？`
  const detail =
    `冲突原因：${formatConflictList(conflicts)}\n\n` +
    `• 用本机覆盖远端（上传）：以本机为准把本机版本上传覆盖远端（远端旧值先备份到远端 backup/<时间戳>/），其它远端多出的同步文件也会先备份再删除。\n` +
    `• 用远端覆盖本机（下载）：以远端为准把远端版本下载覆盖本机（本机旧值先备份到 backups/cloud-sync/<时间戳>/），其它本机多出的同步文件也会先备份再删除。\n` +
    `• 先不管：两边保持原样；下次双向同步仍会提示这些冲突。`
  let choice: string | undefined
  try {
    choice = await vscode.window.showWarningMessage(
      msg,
      { modal: true, detail },
      '用本机覆盖远端（上传）',
      '用远端覆盖本机（下载）',
      '先不管'
    )
  } catch (e) {
    logUi(`冲突弹窗异常：${errorText(e)}`)
    return 'skip'
  }
  if (choice === '用本机覆盖远端（上传）') return 'upload'
  if (choice === '用远端覆盖本机（下载）') return 'download'
  return 'skip'
}

/** 展示一次同步的结果：有冲突 → 冲突弹窗（并可按所选方向再跑一次镜像）；有错误 → warning；否则 info */
async function reportOutcome(method: SyncMethod, outcome: MethodSyncOutcome): Promise<void> {
  const summary = formatSyncSummary(outcome)
  if (outcome.result.conflicts.length > 0) {
    const choice = await askConflictChoice(outcome)
    if (choice === 'upload' || choice === 'download') {
      logUi(`冲突处理：用户选择用${choice === 'upload' ? '本机覆盖远端（上传）' : '远端覆盖本机（下载）'}（${outcome.result.conflicts.map((c) => c.relPath).join('、')}）`)
      // 冲突项选了方向 → 走对应方向确认 + 执行（内部会展示镜像结果）
      await executeDirection(method, choice)
      if (outcome.result.errors.length > 0) {
        void vscode.window.showWarningMessage(
          `此前双向同步还有 ${outcome.result.errors.length} 个错误：${outcome.result.errors.map((e) => `${e.relPath}（${e.message}）`).join('；')}`
        )
      }
      return
    }
    // 先不管：汇总（含冲突未动说明）以 info 展示；有 errors 则 warning
    if (summary.hasErrors) void vscode.window.showWarningMessage(summary.text)
    else void vscode.window.showInformationMessage(summary.text)
    return
  }
  if (summary.hasErrors) void vscode.window.showWarningMessage(summary.text)
  else void vscode.window.showInformationMessage(summary.text)
}

/** 确认（镜像方向）+ 进度执行 + 结果/冲突处理；返回结果（取消/失败 → undefined） */
async function executeDirection(method: SyncMethod, direction: 'upload' | 'download' | 'both'): Promise<MethodSyncOutcome | undefined> {
  const label = METHOD_LABEL[method]
  const dirLabel = direction === 'both' ? '双向同步' : direction === 'upload' ? '上传' : '下载'
  if (direction !== 'both') {
    const ok = await confirmMirrorDirection(method, direction)
    if (!ok) {
      logUi(`${label} ${dirLabel}：用户取消`)
      return undefined
    }
  }
  let outcome: MethodSyncOutcome
  try {
    outcome = await withProgress(`BastionShell 云同步 · ${label} ${dirLabel}`, async (progress) => {
      return await runMethodSync(ctx, method, direction, {
        onProgress: (m) => {
          safeReport(progress, m)
          logUi(`进度：${m}`)
        }
      })
    })
  } catch (e) {
    const msg = errorText(e)
    logUi(`${label} ${dirLabel}失败：${msg}`)
    void vscode.window.showErrorMessage(`${label} ${dirLabel}失败：${msg}`)
    return undefined
  }
  await reportOutcome(method, outcome)
  return outcome
}

/** 双向同步：先只读预检；有删除计划 → modal 列出将删的远端/本机文件并确认；然后执行 */
async function flowBoth(method: SyncMethod): Promise<void> {
  const label = METHOD_LABEL[method]
  let plan: Awaited<ReturnType<typeof planBothSync>>['plan']
  try {
    const r = await withProgress(`BastionShell 云同步 · ${label} 检查双向同步计划`, async () => await planBothSync(ctx, method))
    plan = r.plan
  } catch (e) {
    const msg = errorText(e)
    logUi(`检查双向同步计划失败：${msg}`)
    void vscode.window.showErrorMessage(`${label} 双向同步失败：无法读取远端/本机以规划同步：${msg}`)
    return
  }
  const delRemote = plan.actions.filter((a) => a.op === 'delete-remote').map((a) => a.relPath)
  const delLocal = plan.actions.filter((a) => a.op === 'delete-local').map((a) => a.relPath)
  if (delRemote.length > 0 || delLocal.length > 0) {
    const lines: string[] = []
    lines.push('上次同步后这些文件有一边被删除了，双向同步会按「删除传播」处理（删除前先备份到远端 backup/<时间戳>/）：')
    if (delRemote.length > 0) lines.push(`将删除远端（${delRemote.length} 个）：${summarizeFiles(delRemote)}`)
    if (delLocal.length > 0) lines.push(`将删除本机（${delLocal.length} 个）：${summarizeFiles(delLocal)}`)
    lines.push('其余改动会按双向规则上传/下载；两边都改过的文件不会被动，会在同步后询问你选哪边。')
    const choice = await askConfirm({
      message: `双向同步前确认：将删除 ${delRemote.length + delLocal.length} 个同步文件（远端 ${delRemote.length} 个 / 本机 ${delLocal.length} 个）`,
      detail: lines.join('\n'),
      buttons: ['继续同步', '取消']
    })
    if (choice !== '继续同步') {
      logUi(`${label} 双向同步：用户在删除确认处取消`)
      return
    }
  }
  await executeDirection(method, 'both')
}

// ───────────────────────── 导出 / 导入 / 清除 ─────────────────────────

/** 导出到文件夹（快照）：选目标文件夹 → <dir>/bastion-sync/（旧目录改名 .bak-<stamp>）+ README.txt */
async function flowExport(): Promise<void> {
  let picked: vscode.Uri[] | undefined
  try {
    picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: '导出到此处',
      title: '选择导出快照的目标文件夹（会在其下创建 bastion-sync/）'
    } as vscode.OpenDialogOptions)
  } catch (e) {
    logUi(`选择导出文件夹异常：${errorText(e)}`)
    void vscode.window.showErrorMessage(`导出快照失败：无法打开文件夹选择框：${errorText(e)}`)
    return
  }
  const destDir = picked && picked[0] ? picked[0].fsPath : undefined
  if (!destDir) {
    logUi('导出快照：用户取消')
    return
  }
  try {
    const r = await withProgress('BastionShell 云同步 · 导出快照', async () => await exportLocalSnapshot(ctx, destDir))
    const filesDesc = r.files.length ? r.files.join('、') : '（本机当前没有可同步的配置文件）'
    void vscode.window.showInformationMessage(
      `已导出配置快照到：${r.dir}（${r.files.length} 个文件：${filesDesc}；另含 README.txt）。不含密码/凭据/令牌/日志/历史/报告。` +
        `${r.backedUpOld ? `旧快照已整体改名备份为：${r.backedUpOld}` : ''}`
    )
  } catch (e) {
    const msg = errorText(e)
    logUi(`导出快照失败：${msg}`)
    void vscode.window.showErrorMessage(`导出快照失败：${msg}`)
  }
}

/** 导入汇总文案 */
export function formatImportSummary(s: ImportSummary): string {
  if (s.mode === 'missing') {
    return (
      `快照导入完成（只补缺）：新增 ${s.added.length} 个、本机已有未动 ${s.skippedExisting.length} 个；` +
      `设置未导入（只补缺模式不应用 settings.json）；未删除任何文件。` +
      `${s.added.length ? `新增：${s.added.join('、')}` : ''}` +
      `${s.settingsSkipped ? '\n提示：快照里的 settings.json 未导入；如需应用设置请选「覆盖本机」或之后手动设置。' : ''}` +
      `${s.errors.length ? `\n错误：${s.errors.map((e) => `${e.relPath}（${e.message}）`).join('；')}` : ''}`
    )
  }
  const parts: string[] = []
  parts.push(`快照导入完成（覆盖本机）：新增 ${s.added.length} 个、覆盖 ${s.overwritten.length} 个、删除本机多出 ${s.deleted.length} 个、应用 VS Code 设置 ${s.settingsApplied} 项。`)
  if (s.backupDir) parts.push(`本机原有同步文件已备份到：${s.backupDir}`)
  else parts.push('本机原本没有同步文件，无需备份。')
  if (s.added.length) parts.push(`新增：${s.added.join('、')}`)
  if (s.overwritten.length) parts.push(`覆盖：${s.overwritten.join('、')}`)
  if (s.deleted.length) parts.push(`删除：${s.deleted.join('、')}`)
  if (s.settingsErrors.length) parts.push(`设置失败：${s.settingsErrors.map((e) => `${e.key}（${e.message}）`).join('、')}`)
  if (s.errors.length) parts.push(`错误：${s.errors.map((e) => `${e.relPath}（${e.message}）`).join('；')}`)
  return parts.join('\n')
}

/** 从文件夹导入（快照）：选文件夹 → 识别 → modal（覆盖本机/只补缺/取消）→ 执行 → 汇总 */
async function flowImport(): Promise<void> {
  let picked: vscode.Uri[] | undefined
  try {
    picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: '从此文件夹导入',
      title: '选择快照文件夹（直接含 profiles.jsonc / settings.json，或包含 bastion-sync/ 的上一级）'
    } as vscode.OpenDialogOptions)
  } catch (e) {
    logUi(`选择导入文件夹异常：${errorText(e)}`)
    void vscode.window.showErrorMessage(`导入快照失败：无法打开文件夹选择框：${errorText(e)}`)
    return
  }
  const dir = picked && picked[0] ? picked[0].fsPath : undefined
  if (!dir) {
    logUi('导入快照：用户取消')
    return
  }
  let snap: { dir: string; files: Record<string, Buffer> }
  try {
    snap = await readSnapshot(dir)
  } catch (e) {
    const msg = errorText(e)
    logUi(`读取快照失败（${dir}）：${msg}`)
    void vscode.window.showWarningMessage(`所选文件夹不是有效的 BastionShell 配置快照：${msg}（文件夹：${dir}）`)
    return
  }
  const count = snapshotFileCount(snap.files)
  if (count === 0) {
    logUi(`快照里没有可导入的同步文件（${dir}）`)
    void vscode.window.showWarningMessage(
      `所选文件夹里没有找到可导入的 BastionShell 同步文件（profiles.jsonc / habits.jsonc / deploy-tasks/*.json(c) / settings.json）：${dir}`
    )
    return
  }
  const fileList = Object.keys(snap.files)
    .filter((r) => r === 'settings.json' || !r.startsWith('backup/'))
    .sort()
    .join('、')
  const choice = await askConfirm({
    message: `从快照导入：共 ${count} 个同步文件（${fileList}）`,
    detail:
      `来源：${snap.dir}\n\n` +
      `覆盖本机：先把本机现有同步文件备份到 ~/.bastionshell/backups/cloud-sync/<时间戳>/，再用快照替换（本机多出的同步文件删除，deploy-tasks 以快照为准），并应用快照里的 bastion.* 设置（跳过 4 个本机相关项；不删除未列出的设置）。\n` +
      `只补缺：只写入本机没有的文件；已有文件一律不动；不应用设置、不删除任何文件。\n` +
      `快照不含密码/凭据/令牌；导入不会改动同步状态（state）。`,
    buttons: ['覆盖本机', '只补缺', '取消']
  })
  if (choice !== '覆盖本机' && choice !== '只补缺') {
    logUi('导入快照：用户取消')
    return
  }
  const mode: 'overwrite' | 'missing' = choice === '覆盖本机' ? 'overwrite' : 'missing'
  let summary: ImportSummary
  try {
    summary = await withProgress(`BastionShell 云同步 · 导入快照（${choice}）`, async () => await applySnapshotImport(ctx, snap.files, mode))
  } catch (e) {
    const msg = errorText(e)
    logUi(`导入快照失败：${msg}`)
    void vscode.window.showErrorMessage(`导入快照失败：${msg}`)
    return
  }
  const text = formatImportSummary(summary)
  logUi(text.replace(/\n/g, '｜'))
  if (summary.errors.length > 0) void vscode.window.showWarningMessage(text)
  else void vscode.window.showInformationMessage(text)
}

/** 清除若干方式的本机连接设置（确认弹窗 → 删 config/secret/state）；返回是否清除 */
async function confirmAndClear(methods: SyncMethod[], title: 'single' | 'multi'): Promise<boolean> {
  const cfg = getSavedConfig(ctx)
  const targets = methods.filter((m) => cfg[m])
  if (targets.length === 0) {
    void vscode.window.showInformationMessage('没有已保存的云同步连接设置。')
    return false
  }
  const lines = targets.map((m) => `• ${METHOD_LABEL[m]}：${describeTarget(m, cfg[m] as AnySavedConfig)}`)
  lines.push('将删除本机 globalStorage 里 cloud-sync.json 的对应项、对应密钥（SecretStorage）与同步状态（state）。')
  lines.push('不会删除远端/云端文件，也不会删除本机同步文件或备份。')
  const msg =
    title === 'single'
      ? `清除 ${METHOD_LABEL[targets[0]]} 的同步连接设置？`
      : `清除已保存的同步设置？（${targets.map((m) => METHOD_LABEL[m]).join('、')}）`
  const choice = await askConfirm({ message: msg, detail: lines.join('\n'), buttons: ['清除', '取消'] })
  if (choice !== '清除') {
    logUi('清除同步设置：用户取消')
    return false
  }
  const done: SyncMethod[] = []
  for (const m of targets) {
    try {
      await clearMethodConfig(ctx, m)
      done.push(m)
    } catch (e) {
      const em = errorText(e)
      logUi(`清除 ${m} 设置失败：${em}`)
      void vscode.window.showErrorMessage(`清除 ${METHOD_LABEL[m]} 同步设置失败：${em}`)
    }
  }
  if (done.length > 0) {
    void vscode.window.showInformationMessage(`已清除 ${done.map((m) => METHOD_LABEL[m]).join('、')} 的本机同步设置（远端文件、本机同步文件与备份均未删除）。`)
  }
  return done.length > 0
}

async function flowClearSaved(): Promise<void> {
  const cfg = getSavedConfig(ctx)
  const methods = SYNC_METHODS.filter((m) => !!cfg[m])
  if (methods.length === 0) {
    void vscode.window.showInformationMessage('没有已保存的云同步连接设置。')
    return
  }
  const items = methods.map((m) => ({
    label: METHOD_LABEL[m],
    description: describeTarget(m, cfg[m] as AnySavedConfig),
    picked: true,
    method: m
  }))
  let raw: unknown
  try {
    raw = await vscode.window.showQuickPick(items, {
      title: 'BastionShell 云同步 · 清除已保存的同步设置',
      placeHolder: '选择要清除的连接设置（可多选）；只删本机保存的配置/密钥/状态，不删远端文件',
      canPickMany: true,
      ignoreFocusOut: true
    })
  } catch (e) {
    logUi(`清除设置选择异常：${errorText(e)}`)
    return
  }
  if (raw === undefined) return
  const pickedArr: unknown[] = Array.isArray(raw) ? raw : [raw]
  const chosen = methods.filter((m) =>
    pickedArr.some((x) => (typeof x === 'string' ? x === METHOD_LABEL[m] || x === m : (x as { method?: string }).method === m))
  )
  if (chosen.length === 0) return
  await confirmAndClear(chosen, 'multi')
}

// ───────────────────────── 主菜单 / 操作菜单 ─────────────────────────

interface MainItem extends PickItem {
  method?: SyncMethod
  action?: 'export' | 'import' | 'clear'
}

interface ActionItem extends PickItem {
  action: 'both' | 'upload' | 'download' | 'edit' | 'clear'
}

function buildMainItems(cfg: SavedCloudSyncConfig): MainItem[] {
  return [
    { label: 'WebDAV 同步…', description: cfg.webdav ? `已保存 · ${describeTarget('webdav', cfg.webdav)}` : '未配置（将打开配置向导）', method: 'webdav' },
    { label: 'S3 兼容对象存储同步…', description: cfg.s3 ? `已保存 · ${describeTarget('s3', cfg.s3)}` : '未配置（将打开配置向导）', method: 's3' },
    { label: 'SFTP / SSH 服务器同步…', description: cfg.sftp ? `已保存 · ${describeTarget('sftp', cfg.sftp)}` : '未配置（将打开配置向导）', method: 'sftp' },
    { label: '导出到文件夹（快照）…', description: '把本机同步文件原样导出为 bastion-sync/ 文件夹（含 settings.json、README.txt；不含密码）', action: 'export' },
    { label: '从文件夹导入（快照）…', description: '从 bastion-sync/ 快照恢复：覆盖本机（先备份）或只补缺', action: 'import' },
    { label: '清除已保存的同步设置…', description: '删除本机保存的连接配置、密钥与同步状态（不删远端文件）', action: 'clear' }
  ]
}

function buildActionItems(method: SyncMethod, saved: AnySavedConfig): ActionItem[] {
  return [
    { label: '双向同步（推荐）', description: '基于上次同步状态：只传改动；冲突跳过，让你选哪边', action: 'both' },
    { label: '上传（本机 → 远端）', description: '以本机为准：远端多出的同步文件先备份再删除', action: 'upload' },
    { label: '下载（远端 → 本机）', description: '以远端为准：本机多出的同步文件先备份再删除', action: 'download' },
    { label: '修改连接设置', description: `修改 ${METHOD_LABEL[method]} 的地址/账号/密码等（当前：${describeTarget(method, saved)}）`, action: 'edit' },
    { label: '清除这个方式的连接设置', description: '只删本机保存的配置/密钥/状态，不删远端文件', action: 'clear' }
  ]
}

/** 某个方式：已配置 → 操作菜单循环；未配置不会进这里 */
async function methodActionMenu(method: SyncMethod): Promise<void> {
  for (;;) {
    const saved = getSavedMethodConfig(ctx, method) as AnySavedConfig | undefined
    if (!saved) return
    const items = buildActionItems(method, saved)
    // 操作菜单的 placeholder 显示当前目标（契约 §4.4）
    const placeholder = `当前目标：${describeTarget(method, saved)}｜选择操作（手动触发；不会后台自动同步）`
    let raw: unknown
    try {
      raw = await vscode.window.showQuickPick(items, {
        title: `BastionShell 云同步 · ${METHOD_LABEL[method]}`,
        placeHolder: placeholder,
        ignoreFocusOut: true
      })
    } catch (e) {
      logUi(`操作菜单异常：${errorText(e)}`)
      return
    }
    const choice = pickValue(items, raw)
    if (!choice) return
    if (choice.action === 'both') {
      await flowBoth(method)
      return
    }
    if (choice.action === 'upload' || choice.action === 'download') {
      await executeDirection(method, choice.action)
      return
    }
    if (choice.action === 'edit') {
      const next = await configureMethod(ctx, method, saved)
      if (!next) return
      continue
    }
    if (choice.action === 'clear') {
      await confirmAndClear([method], 'single')
      return
    }
  }
}

/** 命令主流程：主菜单 → 分派（向导/操作菜单/导出/导入/清除）。不抛异常。 */
async function runCloudSyncFlow(): Promise<void> {
  const cfg = getSavedConfig(ctx)
  const items = buildMainItems(cfg)
  let raw: unknown
  try {
    raw = await vscode.window.showQuickPick(items, {
      title: 'BastionShell 云同步',
      placeHolder: '选择操作：只同步 BastionShell 创建的配置原样 JSON + 用户设置；不含密码/凭据/令牌/日志/历史/报告；手动触发、不自动合并',
      ignoreFocusOut: true
    })
  } catch (e) {
    logUi(`主菜单异常：${errorText(e)}`)
    void vscode.window.showErrorMessage(`云同步失败：无法打开菜单：${errorText(e)}`)
    return
  }
  const item = pickValue(items, raw)
  if (!item) return
  if (item.action === 'export') return await flowExport()
  if (item.action === 'import') return await flowImport()
  if (item.action === 'clear') return await flowClearSaved()
  const method = item.method as SyncMethod
  const saved = getSavedConfig(ctx)[method]
  if (!saved) {
    // 未配置 → 配置向导（失败可重试/重填/取消；成功后存 config + secret）
    const created = await configureMethod(ctx, method)
    if (!created) {
      logUi(`${METHOD_LABEL[method]} 配置向导已取消/未完成`)
      return
    }
    logUi(`配置完成：${describeTarget(method, created)}`)
  }
  await methodActionMenu(method)
}

/**
 * `bastion.cloudSync` 命令入口。所有异常都在这里兜住（showErrorMessage + log），不会抛到命令外。
 */
export async function runCloudSync(): Promise<void> {
  try {
    await runCloudSyncFlow()
  } catch (e) {
    const msg = errorText(e)
    logUi(`命令执行异常：${msg}`)
    try {
      void vscode.window.showErrorMessage(`云同步失败：${msg}`)
    } catch {
      /* ignore */
    }
  }
}
