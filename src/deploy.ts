/**
 * 部署任务（扩展侧薄封装）。
 *
 * 0.4.23 起任务文件存在**共享目录** `~/.bastionshell/deploy-tasks/`（与桌面版/CLI 共用）；
 * 解析、模板、增删、迁移等纯 Node 逻辑都在 `core/deployStore.ts`，这里只把 `uri` 接上 vscode
 * 并保留扩展原有导出（`listDeployTasks`/`createDeployTask`/`readDeployTaskByUri`/`migrateTaskFiles`…）。
 *
 * 两种写法（0.4.22+）：
 *   - **单阶段（旧写法，兼容）**：顶层 `profile` + `hosts` + `preCommand`/`uploads`/`script`；
 *   - **多阶段 / 跨档案**：顶层 `stages: [...]`（每阶段自己的 profile/hosts/命令；可 `{ task: "..." }` 引用任务）。
 */

import * as vscode from 'vscode'
import * as fs from 'fs'
import * as path from 'path'
import { log } from './log'
import type { RawDeployStage } from './core/deployPlan'
import {
  TASK_EXT,
  DEPLOY_TASK_HEADER,
  DEPLOY_TASK_TEMPLATE,
  DEPLOY_TASKS_DIR,
  DEPLOY_REPORTS_DIR,
  normalizeCommands,
  addUploadToTaskText,
  parseStages,
  checkTaskJsonSyntax,
  parseTaskText,
  readTaskFile,
  readTaskById,
  listTaskFiles,
  createTaskFile,
  writeTaskWithHeader,
  writeTaskText,
  deleteTaskFile,
  taskPathForId,
  uniqueTaskId,
  validateTaskId,
  sharedDeployTasksDir,
  sharedDeployReportsDir,
  legacyExtensionTasksDir,
  migrateTaskFilesFrom,
  migrateJsonTaskFiles,
  migrateReportsFrom,
  type SharedTaskData,
  type AddUploadResult
} from './core/deployStore'

export {
  TASK_EXT,
  DEPLOY_TASK_HEADER,
  DEPLOY_TASK_TEMPLATE,
  DEPLOY_TASKS_DIR,
  DEPLOY_REPORTS_DIR,
  normalizeCommands,
  addUploadToTaskText,
  parseStages,
  checkTaskJsonSyntax,
  parseTaskText,
  readTaskFile,
  readTaskById,
  listTaskFiles,
  createTaskFile,
  writeTaskWithHeader,
  writeTaskText,
  deleteTaskFile,
  taskPathForId,
  uniqueTaskId,
  validateTaskId,
  sharedDeployTasksDir,
  sharedDeployReportsDir,
  legacyExtensionTasksDir,
  migrateTaskFilesFrom,
  migrateJsonTaskFiles,
  migrateReportsFrom,
  type SharedTaskData,
  type AddUploadResult
}

/** 部署任务（扩展侧：比共享数据多一个 `uri`，编辑/运行/删除用） */
export interface DeployTask {
  id: string
  name: string
  /** 堡垒机档案名（单阶段必填；stages 写法下可作阶段缺省值） */
  profileId: string
  hosts: string[]
  uploads: string[]
  /** 上传前要执行的命令，**一行一条**（解析时把字符串/数组两种写法都归一到这里） */
  preCommand: string[]
  /** 上传完成后要执行的命令，**一行一条** */
  script: string[]
  userChoice: string
  /** 阶段（多阶段/跨档案/引用任务；0.4.22+）。旧任务没有它 */
  stages?: RawDeployStage[]
  /** 解析 `stages` 时发现的问题（未知字段 / 类型不对 / 引用写法冲突…） */
  parseErrors?: string[]
  /** 资产 ID（可选；一个 host 在堡垒机里匹配到多条资产时才需要） */
  assetId?: string
  /** 本任务跑完后要不要保留会话终端（不写 = 跟随全局设置） */
  keepTerminal?: boolean
  /** 任务文件 URI（编辑 / 运行 / 删除用） */
  uri: vscode.Uri
}

/** 部署结束后怎么处理会话终端 */
export type TerminalPolicy = 'keep' | 'closeSuccess' | 'closeAll' | 'ask'

/**
 * 决定这次任务用哪个终端策略：**任务级设置优先，没写才看全局设置**。
 * 纯函数：只有明确写了 true/false 才算数，写成别的类型一律当「没写」。
 */
export function resolveTerminalPolicy(
  taskKeepTerminal: boolean | undefined,
  globalPolicy: TerminalPolicy
): { policy: TerminalPolicy; from: 'task' | 'global' } {
  if (taskKeepTerminal === true) return { policy: 'keep', from: 'task' }
  if (taskKeepTerminal === false) return { policy: 'closeSuccess', from: 'task' }
  return { policy: globalPolicy, from: 'global' }
}

/** 共享任务数据 → 扩展任务（补 uri） */
function toDeployTask(t: SharedTaskData, uri: vscode.Uri): DeployTask {
  return {
    id: t.id,
    name: t.name,
    profileId: t.profileId,
    hosts: t.hosts,
    uploads: t.uploads,
    preCommand: t.preCommand,
    script: t.script,
    userChoice: t.userChoice,
    stages: t.stages,
    parseErrors: t.parseErrors,
    assetId: t.assetId,
    keepTerminal: t.keepTerminal,
    uri
  }
}

function legacyTasksDir(ctx: vscode.ExtensionContext): string {
  return legacyExtensionTasksDir(ctx.globalStorageUri.fsPath)
}

/**
 * 列出共享任务目录里所有任务（跳过非法 JSON）。
 * 若共享目录还没有任务而旧版扩展目录（globalStorage/tasks）里有 → 先非破坏复制过来。
 */
export function listDeployTasks(ctx: vscode.ExtensionContext): DeployTask[] {
  const tasks = listTaskFiles({ legacyDir: legacyTasksDir(ctx), onLog: (m) => log(m) })
  return tasks.map((t) => toDeployTask(t, vscode.Uri.file(t.path)))
}

/** 按文件 URI 读一个任务（支持「右键任意 JSON/JSONC → 作为任务运行」） */
export function readDeployTaskByUri(uri: vscode.Uri): DeployTask | undefined {
  const t = readTaskFile(uri.fsPath)
  if (!t) {
    log(`任务文件解析失败 ${uri.fsPath}`)
    return undefined
  }
  return toDeployTask(t, uri)
}

/** 新建任务：在共享目录生成带中文说明的 .jsonc 模板并返回 URI（调用方负责打开编辑器） */
export function createDeployTask(ctx: vscode.ExtensionContext, profile = ''): vscode.Uri {
  void ctx
  return vscode.Uri.file(createTaskFile(profile))
}

/**
 * 迁移：
 *   1) 旧扩展目录（`<globalStorage>/tasks`）→ 共享 `~/.bastionshell/deploy-tasks/`（仅当共享目录空，非破坏复制）；
 *   2) 共享目录里老的 `.json` 任务 → 带中文说明头的 `.jsonc`（先写新→验证→删旧）。
 */
export function migrateTaskFiles(ctx: vscode.ExtensionContext): void {
  migrateTaskFilesFrom(legacyTasksDir(ctx), (m) => log(m))
  migrateJsonTaskFiles((m) => log(m))
}

/** 删除任务文件 */
export function deleteDeployTaskFile(ctx: vscode.ExtensionContext, task: DeployTask): void {
  void ctx
  try {
    deleteTaskFile(task.uri.fsPath)
  } catch (e) {
    log(`删除任务文件失败 ${task.uri.fsPath}: ${(e as Error).message}`)
  }
}

/** 导出：把共享任务目录复制到用户选的目标文件夹 */
export async function exportDeployTasks(ctx: vscode.ExtensionContext): Promise<void> {
  void ctx
  const dir = sharedDeployTasksDir()
  const target = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: '选择导出目录'
  })
  if (!target || target.length === 0) return
  const dest = path.join(target[0].fsPath, 'bastion-tasks')
  fs.mkdirSync(dest, { recursive: true })
  let n = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.jsonc?$/i.test(f)) continue
      fs.copyFileSync(path.join(dir, f), path.join(dest, f))
      n++
    }
  } catch (e) {
    vscode.window.showErrorMessage(`导出任务失败：${(e as Error).message}`)
    return
  }
  vscode.window.showInformationMessage(`已导出 ${n} 个任务到 ${dest}`)
}

/** 迁移旧版 globalState 任务（对象数组）到共享任务目录 */
export function migrateLegacyDeployTasks(ctx: vscode.ExtensionContext): void {
  const KEY = 'bastion.deployTasks'
  const legacy = ctx.globalState.get<unknown[]>(KEY, [])
  if (!Array.isArray(legacy) || legacy.length === 0) return
  const dir = sharedDeployTasksDir()
  fs.mkdirSync(dir, { recursive: true })
  let migrated = 0
  for (const item of legacy) {
    const t = item as Partial<DeployTask>
    if (!t || typeof t !== 'object') continue
    const json = {
      name: t.name ?? '迁移任务',
      profile: t.profileId ?? '',
      hosts: t.hosts ?? [],
      uploads: t.uploads ?? [],
      preCommand: t.preCommand ?? '',
      script: t.script ?? '',
      userChoice: t.userChoice ?? '1'
    }
    const id = typeof t.id === 'string' && validateTaskId(t.id) ? t.id : `task-${Date.now().toString(36)}-${migrated}`
    // 写成 .json 交给 migrateJsonTaskFiles 统一转 .jsonc（保持老流程的「先写后验」）
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(json, null, 2), 'utf8')
    migrated++
  }
  migrateJsonTaskFiles((m) => log(m))
  void ctx.globalState.update(KEY, undefined)
  if (migrated > 0) {
    vscode.window.showInformationMessage(`已迁移 ${migrated} 个旧部署任务到共享任务目录`)
  }
}
