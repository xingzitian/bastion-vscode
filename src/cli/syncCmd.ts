/**
 * CLI `sync` 子命令（与 VS Code 扩展 0.4.26 云同步对齐）：
 *
 *   bastionshell sync status [--json]
 *   bastionshell sync config <webdav|s3|sftp> [--clear | 连接参数...]
 *   bastionshell sync test   <webdav|s3|sftp> [覆盖参数...]
 *   bastionshell sync <both|upload|download> <webdav|s3|sftp> [--dry-run] [--json] [覆盖参数...]
 *   bastionshell sync export <目录> [--json]
 *   bastionshell sync import <目录> [--mode missing|overwrite] [--json]
 *
 * 凭据原则（与 CLI 其它命令一致，绝不落盘）：
 *   - WebDAV 密码：`BASTIONSHELL_SYNC_WEBDAV_PASSWORD` / `--passwords-stdin` / 交互式不回显输入；
 *   - S3 Secret：`BASTIONSHELL_SYNC_S3_SECRET_KEY` / `--passwords-stdin` / 交互式不回显输入；
 *   - SFTP：复用现有档案（密钥/agent/`--passwords-stdin`/交互输入，含 `jump` 跳板链）。
 *
 * 退出码：0 = 成功无冲突；1 = 参数/网络/执行错误；3 = 双向同步存在冲突（未改动，需 upload/download 解决）。
 */

import {
  CLI_METHOD_LABEL,
  CLI_SECRET_S3_KEY,
  CLI_SECRET_WEBDAV_KEY,
  CLI_SYNC_METHODS,
  ENV_S3_SECRET_KEY,
  ENV_WEBDAV_PASSWORD,
  clearCliSyncMethodConfig,
  cliConflictReasonLabel,
  collectCliLocalSyncFiles,
  exportCliSnapshot,
  formatCliSyncSummary,
  importCliSnapshot,
  planCliCloudSync,
  readCliSyncConfig,
  readCliSyncState,
  resolveCliSyncPaths,
  runCliCloudSync,
  saveCliSyncMethodConfig,
  testCliCloudSync,
  type CliSyncMethod,
  type CliSyncPathOptions
} from '../engine/cloudSync'
import { loadProfiles, type EngineProfile } from '../engine/profiles'
import type { HostKeyPolicy } from '../engine/knownHosts'
import type { SyncDirection } from '../core/cloudSync'

export interface SyncCmdDeps {
  readSecret: (prompt: string) => Promise<string>
  passwordTable?: Record<string, string>
  proxy?: string
  hostKey?: HostKeyPolicy
  knownHostsFile?: string
  paths?: CliSyncPathOptions
  stdout?: (s: string) => void
  stderr?: (s: string) => void
}

export function syncUsage(): string {
  return [
    '云同步用法（与 VS Code 扩展共用同一套远端布局与 ~/.bastionshell 白名单，不含密码/凭据/token）：',
    '  bastionshell sync status [--json]                                  查看已保存配置、状态与本机同步文件',
    '  bastionshell sync config webdav --url <URL> [--username <U>] [--insecure-tls]',
    '  bastionshell sync config s3 --endpoint <URL> --bucket <B> [--region <R>] [--prefix <P>] [--access-key <ID>] [--path-style|--virtual-hosted]',
    '  bastionshell sync config sftp --profile <档案> [--remote-dir <远端目录>]',
    '  bastionshell sync config <webdav|s3|sftp> --clear                  清除该方式已保存的非密配置与状态',
    '  bastionshell sync test <webdav|s3|sftp> [覆盖参数...]              测试远端连通性',
    '  bastionshell sync <both|upload|download> <webdav|s3|sftp> [--dry-run] [--json] [覆盖参数...]',
    '  bastionshell sync export <目标目录> [--json]                       导出快照到 <目标目录>/bastion-sync/',
    '  bastionshell sync import <快照目录> [--mode missing|overwrite] [--json]',
    '',
    '凭据（绝不落盘）：',
    `  WebDAV 密码：环境变量 ${ENV_WEBDAV_PASSWORD}、--passwords-stdin（键名 ${CLI_SECRET_WEBDAV_KEY}）或交互输入`,
    `  S3 Secret ：环境变量 ${ENV_S3_SECRET_KEY}、--passwords-stdin（键名 ${CLI_SECRET_S3_KEY}）或交互输入`,
    '  SFTP      ：复用现有直连档案（支持密钥 / SSH agent / 多跳 jump 跳板机 / --passwords-stdin）',
    '退出码：0 成功｜1 失败/参数错误｜3 双向同步有冲突（两边未动，请改用 upload 或 download 解决）',
    ''
  ].join('\n')
}

function parseMethod(raw: string | undefined): CliSyncMethod | undefined {
  const s = (raw ?? '').trim().toLowerCase()
  return (CLI_SYNC_METHODS as readonly string[]).includes(s) ? (s as CliSyncMethod) : undefined
}

interface ParsedFlags {
  positional: string[]
  values: Record<string, string>
  booleans: Set<string>
}

const VALUE_FLAGS = new Set([
  '--url',
  '--username',
  '--endpoint',
  '--bucket',
  '--region',
  '--prefix',
  '--access-key',
  '--profile',
  '--remote-dir',
  '--mode',
  '--proxy',
  '--host-key',
  '--known-hosts'
])

export function parseSyncFlags(args: string[]): ParsedFlags {
  const positional: string[] = []
  const values: Record<string, string> = {}
  const booleans = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (VALUE_FLAGS.has(a)) {
      values[a] = args[++i] ?? ''
      continue
    }
    if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=')
      const k = a.slice(0, idx)
      const v = a.slice(idx + 1)
      values[k] = v
      continue
    }
    if (a.startsWith('--') || a === '-h') {
      booleans.add(a)
      continue
    }
    positional.push(a)
  }
  return { positional, values, booleans }
}

function configOverridesFrom(method: CliSyncMethod, f: ParsedFlags): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  if (method === 'webdav') {
    if (f.values['--url']) out.url = f.values['--url']
    if (f.values['--username'] !== undefined) out.username = f.values['--username']
    if (f.booleans.has('--insecure-tls')) out.insecureTls = true
  } else if (method === 's3') {
    if (f.values['--endpoint']) out.endpoint = f.values['--endpoint']
    if (f.values['--bucket']) out.bucket = f.values['--bucket']
    if (f.values['--region']) out.region = f.values['--region']
    if (f.values['--prefix']) out.prefix = f.values['--prefix']
    if (f.values['--access-key']) out.accessKeyId = f.values['--access-key']
    if (f.booleans.has('--path-style')) out.pathStyle = true
    if (f.booleans.has('--virtual-hosted')) out.pathStyle = false
  } else {
    if (f.values['--profile']) out.profile = f.values['--profile']
    if (f.values['--remote-dir'] !== undefined) out.remoteDir = f.values['--remote-dir']
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function makeSecretResolver(deps: SyncCmdDeps): (key: string, hop?: EngineProfile) => Promise<string | undefined> {
  const cache = new Map<string, string>()
  return async (key: string, hop?: EngineProfile) => {
    if (cache.has(key)) return cache.get(key)
    const fromTable = deps.passwordTable?.[key]
    if (fromTable) {
      cache.set(key, fromTable)
      return fromTable
    }
    if (key === CLI_SECRET_WEBDAV_KEY) {
      const envVal = process.env[ENV_WEBDAV_PASSWORD]
      if (envVal) return envVal
      if (process.stdin.isTTY) {
        const pw = await deps.readSecret('WebDAV 密码（只留在内存，不落盘）：')
        cache.set(key, pw)
        return pw
      }
      return undefined
    }
    if (key === CLI_SECRET_S3_KEY) {
      const envVal = process.env[ENV_S3_SECRET_KEY]
      if (envVal) return envVal
      if (process.stdin.isTTY) {
        const pw = await deps.readSecret('S3 Secret Access Key（只留在内存，不落盘）：')
        cache.set(key, pw)
        return pw
      }
      return undefined
    }
    // SFTP 档案或跳板机密码：仅密码认证且无密码表时交互询问
    if (hop && hop.authMethod === 'key') return undefined
    if (process.stdin.isTTY) {
      const pw = await deps.readSecret(`档案/跳板「${key}」的密码（只留在内存）：`)
      cache.set(key, pw)
      return pw
    }
    return undefined
  }
}

export async function runSyncCommand(args: string[], deps: SyncCmdDeps): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s))
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s))
  const flags = parseSyncFlags(args)
  const sub = (flags.positional[0] ?? '').toLowerCase()
  const asJson = flags.booleans.has('--json')

  if (!sub || flags.booleans.has('--help') || flags.booleans.has('-h')) {
    stderr(syncUsage())
    return flags.booleans.has('--help') || flags.booleans.has('-h') ? 0 : 1
  }

  // ── status ──
  if (sub === 'status') {
    const cfg = readCliSyncConfig(deps.paths)
    const st = readCliSyncState(deps.paths)
    const localFiles = Object.keys(collectCliLocalSyncFiles(deps.paths)).sort()
    const resolved = resolveCliSyncPaths(deps.paths)
    if (asJson) {
      stdout(JSON.stringify({ config: cfg, targets: st.targets, localFiles, paths: resolved }, null, 2) + '\n')
      return 0
    }
    stdout(`云同步配置目录：${resolved.storageDir}\n`)
    stdout(`本机可同步文件（${localFiles.length} 个）：${localFiles.length ? localFiles.join('、') : '（无）'}\n`)
    for (const m of CLI_SYNC_METHODS) {
      const c = cfg[m]
      stdout(`  - ${CLI_METHOD_LABEL[m]}：${c ? JSON.stringify(c) : '未配置'}\n`)
    }
    const targetKeys = Object.keys(st.targets)
    if (targetKeys.length > 0) {
      stdout('上次同步状态：\n')
      for (const k of targetKeys) {
        const t = st.targets[k]
        const at = t.lastSyncAt ? new Date(t.lastSyncAt).toISOString() : '未完成'
        stdout(`  - ${k}：${Object.keys(t.files).length} 个文件（${at}）\n`)
      }
    }
    return 0
  }

  // ── config ──
  if (sub === 'config') {
    const method = parseMethod(flags.positional[1])
    if (!method) {
      stderr('sync config 需要指定方式：webdav / s3 / sftp\n')
      return 2
    }
    if (flags.booleans.has('--clear')) {
      const { removedTargets } = clearCliSyncMethodConfig(method, deps.paths)
      stdout(`已清除 ${CLI_METHOD_LABEL[method]} 的非密配置（同步状态移除 ${removedTargets.length} 项）\n`)
      return 0
    }
    const ov = configOverridesFrom(method, flags)
    if (!ov) {
      stderr(`请提供 ${method} 的配置参数（或 --clear 清除）\n`)
      return 2
    }
    try {
      const saved = saveCliSyncMethodConfig(method, ov, deps.paths)
      if (asJson) stdout(JSON.stringify({ ok: true, method, config: saved }, null, 2) + '\n')
      else stdout(`已保存 ${CLI_METHOD_LABEL[method]} 非密配置：${JSON.stringify(saved)}\n`)
      return 0
    } catch (e) {
      stderr(`保存配置失败：${(e as Error).message}\n`)
      return 1
    }
  }

  // ── export ──
  if (sub === 'export') {
    const destDir = flags.positional[1]
    if (!destDir) {
      stderr('sync export 需要指定目标目录：bastionshell sync export <目录>\n')
      return 2
    }
    try {
      const r = await exportCliSnapshot(destDir, deps.paths)
      if (asJson) stdout(JSON.stringify({ ok: true, ...r }, null, 2) + '\n')
      else {
        stdout(
          `已导出配置快照：${r.dir}（${r.files.length} 个文件` +
            `${r.backedUpOld ? `；旧快照已备份为 ${r.backedUpOld}` : ''}）\n`
        )
      }
      return 0
    } catch (e) {
      stderr(`导出快照失败：${(e as Error).message}\n`)
      return 1
    }
  }

  // ── import ──
  if (sub === 'import') {
    const pickedDir = flags.positional[1]
    if (!pickedDir) {
      stderr('sync import 需要指定快照目录：bastionshell sync import <目录> [--mode missing|overwrite]\n')
      return 2
    }
    const modeRaw = (flags.values['--mode'] ?? 'missing').trim().toLowerCase()
    if (modeRaw !== 'missing' && modeRaw !== 'overwrite') {
      stderr(`--mode 只能是 missing 或 overwrite（收到 ${modeRaw}）\n`)
      return 2
    }
    try {
      const r = await importCliSnapshot(pickedDir, modeRaw, deps.paths)
      if (asJson) {
        stdout(JSON.stringify({ ok: r.errors.length === 0, ...r }, null, 2) + '\n')
      } else {
        stdout(
          `快照导入完成（${modeRaw === 'overwrite' ? '覆盖本机' : '只补缺'}，来源 ${r.snapshotDir}）：` +
            `新增 ${r.added.length}、覆盖 ${r.overwritten.length}、删除 ${r.deleted.length}、跳过已有 ${r.skippedExisting.length}` +
            `${r.errors.length ? `、错误 ${r.errors.length}` : ''}\n`
        )
        if (r.backupDir) stdout(`  本机旧文件备份：${r.backupDir}\n`)
        if (r.settingsSkipped) stdout('  提示：快照包含 VS Code 编辑器设置 settings.json，CLI 仅同步共享配置文件（已跳过 settings.json）。\n')
        for (const err of r.errors) stderr(`  错误：${err.relPath}：${err.message}\n`)
      }
      return r.errors.length > 0 ? 1 : 0
    } catch (e) {
      stderr(`导入快照失败：${(e as Error).message}\n`)
      return 1
    }
  }

  // ── test ──
  if (sub === 'test') {
    const method = parseMethod(flags.positional[1])
    if (!method) {
      stderr('sync test 需要指定方式：webdav / s3 / sftp\n')
      return 2
    }
    const r = await testCliCloudSync({
      method,
      config: configOverridesFrom(method, flags),
      resolveSecret: makeSecretResolver(deps),
      profiles: loadProfiles(),
      proxy: deps.proxy,
      hostKey: deps.hostKey,
      knownHostsFile: deps.knownHostsFile,
      paths: deps.paths,
      log: (m) => stderr(`[bastion] ${m}\n`)
    })
    if (asJson) stdout(JSON.stringify(r, null, 2) + '\n')
    else (r.ok ? stdout : stderr)(`${r.ok ? '✓' : '✗'} ${r.message}\n`)
    return r.ok ? 0 : 1
  }

  // ── both / upload / download ──
  if (sub === 'both' || sub === 'upload' || sub === 'download') {
    const direction = sub as SyncDirection
    const method = parseMethod(flags.positional[1])
    if (!method) {
      stderr(`sync ${direction} 需要指定方式：webdav / s3 / sftp\n`)
      return 2
    }
    const commonReq = {
      method,
      direction,
      config: configOverridesFrom(method, flags),
      resolveSecret: makeSecretResolver(deps),
      profiles: loadProfiles(),
      proxy: deps.proxy,
      hostKey: deps.hostKey,
      knownHostsFile: deps.knownHostsFile,
      paths: deps.paths,
      log: (m: string) => stderr(`[bastion] ${m}\n`),
      onProgress: (m: string) => {
        if (!asJson) stderr(`[sync] ${m}\n`)
      }
    }

    if (flags.booleans.has('--dry-run')) {
      try {
        const planned = await planCliCloudSync(commonReq)
        if (asJson) {
          stdout(JSON.stringify({ ok: true, dryRun: true, ...planned }, null, 2) + '\n')
        } else {
          stdout(`预检计划（${CLI_METHOD_LABEL[method]} / ${direction}，未写入任何文件）：\n`)
          for (const a of planned.plan.actions) {
            stdout(`  [${a.op}] ${a.relPath}${a.backup ? '（执行前先备份）' : ''}\n`)
          }
          if (planned.plan.conflicts.length > 0) {
            stdout(
              `  冲突：${planned.plan.conflicts.map((c) => `${c.relPath}（${cliConflictReasonLabel(c.reason)}）`).join('、')}\n`
            )
          }
          stdout(`  未变/跳过：${planned.plan.skipped.length} 个\n`)
        }
        return planned.plan.conflicts.length > 0 ? 3 : 0
      } catch (e) {
        stderr(`预检失败：${(e as Error).message}\n`)
        return 1
      }
    }

    try {
      const outcome = await runCliCloudSync(commonReq)
      if (asJson) {
        stdout(JSON.stringify({ ok: outcome.result.errors.length === 0, ...outcome }, null, 2) + '\n')
      } else {
        stdout(formatCliSyncSummary(outcome) + '\n')
      }
      if (outcome.result.errors.length > 0 || outcome.stateError) return 1
      if (outcome.result.conflicts.length > 0) return 3
      return 0
    } catch (e) {
      stderr(`云同步失败：${(e as Error).message}\n`)
      return 1
    }
  }

  stderr(`未知的 sync 子命令：${sub}\n\n${syncUsage()}`)
  return 2
}
