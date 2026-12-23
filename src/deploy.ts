import * as vscode from 'vscode'
import * as fs from 'fs'
import * as path from 'path'
import { parse as parseJsonc, modify, applyEdits, ParseError } from 'jsonc-parser'
import { log } from './log'
import type { RawDeployStage } from './core/deployPlan'

/**
 * 部署任务：一个 JSON 文件（放在扩展专用目录，不混进用户项目文件）。
 *
 * 两种写法（0.4.22+）：
 *   - **单阶段（旧写法，兼容）**：顶层 `profile` + `hosts` + `preCommand`/`uploads`/`script`；
 *   - **多阶段 / 跨档案**：顶层 `stages: [...]`（每阶段自己的 profile/hosts/命令；可 `{ task: "..." }` 引用任务）。
 *     写 `stages` 时顶层 `preCommand/uploads/script` 不再生效（解析报错）；顶层 profile/hosts/userChoice/assetId/keepTerminal 作缺省值。
 */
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
  /**
   * 解析 `stages` 时发现的问题（未知字段 / 类型不对 / 引用写法冲突…）。
   * 以前未知字段是**静默忽略**的（写错字段名只在编辑器标红）；stages 是新写法，写错就在开跑前报出来。
   */
  parseErrors?: string[]
  /**
   * 资产 ID（可选）。**只在「一个 host 在堡垒机里匹配到多条资产」时才需要**：
   * 同一个 IP 可能既有 Linux 本体、又有一台 Gateway，堡垒机会列一张资产表要你选。
   *
   * 不写的话：只有一条候选会自动选，多条会弹窗问你（不会盲选一条 ——
   * 那等于把命令执行到可能是另一台机器上）。
   */
  assetId?: string
  /**
   * 本任务跑完后要不要保留会话终端。
   * - `true`  = 保留（方便盯着现场）
   * - `false` = 成功后回收
   * - 不写    = 跟随全局设置 `bastion.deployTerminalPolicy`
   *
   * 为什么不干脆只留全局开关：批量任务里「这个想盯、那个不用」很常见，
   * 每跑一次就去改设置太别扭。
   */
  keepTerminal?: boolean
  /** 任务文件 URI（编辑 / 运行 / 删除用） */
  uri: vscode.Uri
}

/** 部署结束后怎么处理会话终端 */
export type TerminalPolicy = 'keep' | 'closeSuccess' | 'closeAll' | 'ask'

/**
 * 决定这次任务用哪个终端策略：**任务级设置优先，没写才看全局设置**。
 *
 * 纯函数，方便测：任务的 keepTerminal 只有明确写了 true/false 才算数，
 * 写成别的（字符串 "true"、null、缺省）一律当作「没写」—— 因为任务文件是手写的，
 * 写错一个类型就悄悄改变行为比报错更难查。
 */
export function resolveTerminalPolicy(
  taskKeepTerminal: boolean | undefined,
  globalPolicy: TerminalPolicy
): { policy: TerminalPolicy; from: 'task' | 'global' } {
  if (taskKeepTerminal === true) return { policy: 'keep', from: 'task' }
  if (taskKeepTerminal === false) return { policy: 'closeSuccess', from: 'task' }
  return { policy: globalPolicy, from: 'global' }
}

/**
 * 把任务文件里的命令字段归一成「一行一条」的数组。
 *
 * 支持两种写法，**推荐数组**（跟快捷命令、docker compose 一个手感）：
 *   "preCommand": ["cd /etc", "ls -l"]      ← 一行一个元素，不用写 \n
 *   "script": "cd /etc\nls -l"              ← 字符串也行，按行拆
 * 甚至可以混着来：数组里某个元素自己带换行也会被拆开。
 */
export function normalizeCommands(v: unknown): string[] {
  const one = (s: string): string[] =>
    s
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string').flatMap(one)
  }
  if (typeof v === 'string') return one(v)
  return []
}

const TASKS_DIR = 'tasks'

/**
 * 任务文件的扩展名。
 * 用 .jsonc 而不是 .json —— 因为这里要写中文说明注释，
 * 而 VS Code 对 .json 里的注释会报「Comments are not permitted in JSON」。
 * 老的 .json 任务仍然能读（见 listDeployTasks / migrateTaskFiles）。
 */
export const TASK_EXT = '.jsonc'

export const DEPLOY_TASK_HEADER = [
  '// ============================================================',
  '// BastionShell 部署任务',
  '// ------------------------------------------------------------',
  '// 一个任务 = 「往哪些机器、上传哪些文件、跑什么命令」。',
  '// 保存即生效（侧边栏「部署任务」会自动刷新），右键任务即可运行。',
  '// ------------------------------------------------------------',
  '// 字段说明（鼠标悬停任一字段也会显示同样的说明）：',
  '//   name        任务名，显示在侧边栏和部署报告里',
  '//   profile     连接档案名，必须和 ~/.bastionshell/profiles.jsonc 里的 name 一致',
  '//   hosts       目标机器列表（IP 或主机名），逐台连接执行。',
  '//               直连档案不用填（目标机就是档案自己那台）；堡垒机档案必须填。',
  '//   uploads     要上传的本地文件路径（建议绝对路径），通过 rz 传到目标机当前目录',
  '//   preCommand  上传前要执行的命令。**推荐数组写法，一行一个元素**：',
  '//                 "preCommand": ["sudo -i", "cd /etc"]',
  '//               也支持字符串（用 \\n 分隔）："preCommand": "sudo -i\\ncd /etc"',
  '//   script      上传完成后要执行的命令，写法同上（数组更好维护）',
  '//   userChoice  堡垒机二级菜单选用户的序号，默认 "1"；',
  '//               留空字符串 "" 表示这台机器不需要选用户',
  '//               （有些管理员账号输完 IP 直接进 shell，没有这一步）',
  '//   assetId     可选。**一个 IP 在堡垒机里匹配到多条资产时**才需要：',
  '//               同一个 IP 可能既有 Linux 本体、又有一台 Gateway，',
  '//               堡垒机会列一张资产表让你选，这里填表里 ID 列的数字。',
  '//               不写的话：只有一条候选自动选，多条会弹窗问你。',
  '//   keepTerminal 可选。本任务跑完后要不要保留会话终端：',
  '//                 true = 保留（方便盯现场）；false = 成功后回收；',
  '//                 不写 = 跟随全局设置 bastion.deployTerminalPolicy',
  '// ------------------------------------------------------------',
  '// 多阶段 / 跨档案（stages，0.4.22+）：',
  '//   一个任务可以先在 A 机器（档案 A）上做一段，再去 B 机器（档案 B）上做一段 ——',
  '//   把 "stages" 写成有序数组即可；每个阶段有自己的 profile / hosts / 命令 / 上传。',
  '//   例：',
  '//     "stages": [',
  '//       { "name": "A 上准备", "profile": "A机", "script": ["systemctl stop app"] },',
  '//       { "name": "B 上切换", "profile": "B机", "hosts": ["10.0.0.2"], "script": ["systemctl restart app"] }',
  '//     ]',
  '//   - 写了 stages 后：顶层 preCommand / uploads / script 不再生效（请写进阶段）；',
  '//     顶层 profile / hosts / userChoice / assetId / keepTerminal 作为阶段的缺省值；',
  '//   - 阶段间严格按顺序；某阶段有失败默认**拦后续阶段**（后面标「未执行」）；',
  '//     阶段写 "continueOnError": true 才继续；',
  '//   - 阶段里写 { "task": "另一个任务" } = 调用那个任务（把它展开成阶段插在这里；禁止循环引用）；',
  '//     引用阶段只能写 name / task / continueOnError；',
  '//   - 失败判定：连接/菜单失败、命令没等到结束标记、**命令退出码非 0**、上传报错/拒收；',
  '//     `sudo -i` 这类交互式命令没有退出码，不算失败（输出本来也无法捕获）。',
  '//   - 同一 (档案, 主机) 在多个阶段出现时**复用同一个会话**（跨阶段保留 cd / sudo -i 状态）；',
  '//     终端在它最后一次出现之后才按 keepTerminal / 全局策略回收。',
  '// ------------------------------------------------------------',
  '// 命令是**逐行执行**的：一行的输出会和这一行对上，写进部署报告。',
  '// 所以像 sudo -i 这种交互式命令单独占一行最合适 —— 它下面那行能精确捕获输出。',
  '// ------------------------------------------------------------',
  '// 运行结束会生成一份 Markdown 报告：每台机器的成败 + **每条命令的实际输出**。',
  '// 遇到高危命令（rm -rf / 之类）会在开跑前弹确认；高危规则可在',
  '// dangerRules.jsonc 里关掉误报或加自己那套。',
  '// ============================================================'
].join('\n')

/** 新建任务时的模板内容（**命令用数组写法**，照着加行就行） */
export const DEPLOY_TASK_TEMPLATE = {
  name: '新任务',
  profile: '',
  hosts: [] as string[],
  uploads: [] as string[],
  preCommand: ['cd /tmp'],
  script: [] as string[],
  userChoice: '1'
}

function tasksDir(ctx: vscode.ExtensionContext): string {
  const dir = path.join(ctx.globalStorageUri.fsPath, TASKS_DIR)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const STAGE_KEYS = [
  'name',
  'task',
  'profile',
  'hosts',
  'uploads',
  'preCommand',
  'script',
  'userChoice',
  'assetId',
  'keepTerminal',
  'continueOnError'
] as const

/**
 * 解析 `stages[]`：逐项取数，**类型不对 / 未知字段直接记 error**（stages 是新写法，不沿用旧字段"静默忽略"的坑）。
 * 问题收集起来放进 `task.parseErrors`，开跑前统一报出来；这里不抛异常，尽量把其余阶段也解析完。
 */
function parseStages(raw: unknown): { stages?: RawDeployStage[]; errors: string[] } {
  const errors: string[] = []
  if (raw === undefined) return { stages: undefined, errors }
  if (!Array.isArray(raw)) {
    return { stages: [], errors: ['"stages" 必须是数组（每个元素是一个阶段对象）'] }
  }
  const stages: RawDeployStage[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const tag = `stages[${i + 1}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${tag} 不是对象（每个阶段应写成 {...}）`)
      continue
    }
    const o = item as Record<string, unknown>
    for (const k of Object.keys(o)) {
      if (!(STAGE_KEYS as readonly string[]).includes(k)) {
        errors.push(`${tag} 有未知字段「${k}」（阶段只认：${STAGE_KEYS.join(' / ')}）`)
      }
    }
    const stage: RawDeployStage = {}
    const strField = (k: 'name' | 'task' | 'profile' | 'userChoice' | 'assetId'): void => {
      if (o[k] === undefined) return
      if (typeof o[k] !== 'string') {
        errors.push(`${tag}.${k} 必须是字符串（现在是 ${typeof o[k]}）`)
        return
      }
      const v = (o[k] as string).trim()
      if (k === 'task' && !v) {
        errors.push(`${tag}.task 不能为空（要么删掉 task 用内联阶段，要么写被引用的任务文件名 id / 任务名）`)
        return
      }
      if (k === 'assetId') {
        if (v) stage.assetId = v
        return
      }
      stage[k] = v
    }
    strField('name')
    strField('task')
    strField('profile')
    strField('userChoice')
    strField('assetId')
    const arrField = (k: 'hosts' | 'uploads'): void => {
      if (o[k] === undefined) return
      if (!Array.isArray(o[k]) || (o[k] as unknown[]).some((x) => typeof x !== 'string')) {
        errors.push(`${tag}.${k} 必须是字符串数组（例如 ["10.0.0.1"]）`)
        return
      }
      stage[k] = (o[k] as string[]).map((s) => s.trim()).filter(Boolean)
    }
    arrField('hosts')
    arrField('uploads')
    const cmdField = (k: 'preCommand' | 'script'): void => {
      if (o[k] === undefined) return
      if (typeof o[k] !== 'string' && !(Array.isArray(o[k]) && (o[k] as unknown[]).every((x) => typeof x === 'string'))) {
        errors.push(`${tag}.${k} 必须是字符串或字符串数组`)
        return
      }
      stage[k] = normalizeCommands(o[k])
    }
    cmdField('preCommand')
    cmdField('script')
    const boolField = (k: 'keepTerminal' | 'continueOnError'): void => {
      if (o[k] === undefined) return
      if (typeof o[k] !== 'boolean') {
        errors.push(`${tag}.${k} 必须是 true / false`)
        return
      }
      stage[k] = o[k] as boolean
    }
    boolField('keepTerminal')
    boolField('continueOnError')
    stages.push(stage)
  }
  return { stages, errors }
}

export interface AddUploadResult {
  ok: boolean
  /** 改好的整份任务文件文本（ok=true 且没有 choices 时一定有） */
  text?: string
  /** 加到了哪里（给人看的描述） */
  target?: string
  error?: string
  /** 有多个内联阶段可选时返回（调用方弹 QuickPick，选中后带 stageIndex 再调一次） */
  choices?: Array<{ index: number; label: string; description: string }>
}

/**
 * 把本地文件加进任务文件的 `uploads`（右键「加入部署任务」用；纯函数，保留 JSONC 注释/格式）：
 *   - 单阶段任务（没有 stages）→ 改顶层 `uploads`（旧行为）；
 *   - 多阶段任务 → 改**指定内联阶段**的 `uploads`（不写 stageIndex 且只有一个内联阶段就自动选；
 *     多个内联阶段时返回 `choices` 让调用方问用户；引用阶段（task）不能加文件，去被引用的任务里加）。
 */
export function addUploadToTaskText(text: string, filePath: string, stageIndex?: number): AddUploadResult {
  const errors: ParseError[] = []
  const raw = parseJsonc(text, errors, { allowTrailingComma: true }) as Record<string, unknown>
  if (errors.length > 0 || !raw || typeof raw !== 'object') {
    return { ok: false, error: '任务文件 JSON 有语法错误，请先修正后再试' }
  }
  const st = parseStages(raw.stages)
  if (st.errors.length > 0) {
    return { ok: false, error: `任务文件的 stages 写错了，请先修正：${st.errors[0]}` }
  }
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } }
  if (st.stages === undefined) {
    const uploads = Array.isArray(raw.uploads) ? (raw.uploads as unknown[]).filter((x): x is string => typeof x === 'string') : []
    const next = uploads.includes(filePath) ? uploads : [...uploads, filePath]
    const edits = modify(text, ['uploads'], next, fmt)
    return { ok: true, text: applyEdits(text, edits), target: '任务顶层 uploads' }
  }
  const inline = st.stages.map((s, i) => ({ s, i })).filter((x) => !x.s.task)
  if (inline.length === 0) {
    return { ok: false, error: '这个任务的阶段全是引用其他任务（task）—— 请到被引用的任务里加文件' }
  }
  let idx = stageIndex
  if (idx === undefined) {
    if (inline.length === 1) idx = inline[0].i
    else {
      return {
        ok: true,
        choices: inline.map((x) => ({
          index: x.i,
          label: `阶段 ${x.i + 1}：${x.s.name || '（未命名）'}`,
          description: `档案 ${x.s.profile || (typeof raw.profile === 'string' && raw.profile) || '（顶层默认）'}`
        }))
      }
    }
  }
  const chosen = inline.find((x) => x.i === idx)
  if (!chosen) {
    return { ok: false, error: '要添加到的阶段不存在，或者它是引用其他任务的阶段（引用阶段不能加文件）' }
  }
  const cur = Array.isArray(chosen.s.uploads) ? chosen.s.uploads : []
  const next = cur.includes(filePath) ? cur : [...cur, filePath]
  const edits = modify(text, ['stages', idx, 'uploads'], next, fmt)
  return {
    ok: true,
    text: applyEdits(text, edits),
    target: `阶段 ${idx + 1}「${chosen.s.name || '未命名'}」的 uploads`
  }
}

function parseTaskFileFromUri(uri: vscode.Uri): DeployTask | undefined {  try {
    const errors: ParseError[] = []
    const raw = parseJsonc(fs.readFileSync(uri.fsPath, 'utf8'), errors, { allowTrailingComma: true }) as Record<string, unknown>
    if (errors.length > 0 || !raw || typeof raw !== 'object') return undefined
    const id = path.basename(uri.fsPath).replace(/\.jsonc?$/i, '')
    const st = parseStages(raw.stages)
    return {
      id,
      name: typeof raw.name === 'string' ? raw.name : id,
      profileId: typeof raw.profile === 'string' ? raw.profile : '',
      hosts: Array.isArray(raw.hosts) ? raw.hosts.filter((h: unknown) => typeof h === 'string') : [],
      uploads: Array.isArray(raw.uploads) ? raw.uploads.filter((u: unknown) => typeof u === 'string') : [],
      preCommand: normalizeCommands(raw.preCommand),
      script: normalizeCommands(raw.script),
      userChoice: typeof raw.userChoice === 'string' ? raw.userChoice : '1',
      // 只在写了非空字符串时才算指定了资产
      assetId: typeof raw.assetId === 'string' && raw.assetId.trim() ? raw.assetId.trim() : undefined,
      // 只有真正的 boolean 才算「明确设置」，其余（缺失 / 写错类型）当作没写
      keepTerminal: typeof raw.keepTerminal === 'boolean' ? raw.keepTerminal : undefined,
      stages: st.stages,
      parseErrors: st.errors.length > 0 ? st.errors : undefined,
      uri
    }
  } catch (e) {
    log(`任务文件解析失败 ${uri.fsPath}: ${(e as Error).message}`)
    return undefined
  }
}

/** 列出任务目录里所有任务（跳过非法 JSON） */
export function listDeployTasks(ctx: vscode.ExtensionContext): DeployTask[] {
  const dir = tasksDir(ctx)
  const out: DeployTask[] = []
  let files: string[] = []
  try {
    // 同时认 .jsonc（新）和 .json（老任务，迁移前的）
    files = fs.readdirSync(dir).filter((f) => /\.jsonc?$/i.test(f))
  } catch (e) {
    log(`读取任务目录失败: ${(e as Error).message}`)
    return out
  }
  for (const f of files) {
    const t = parseTaskFileFromUri(vscode.Uri.file(path.join(dir, f)))
    if (t) out.push(t)
  }
  return out
}

/** 按文件 URI 读一个任务（支持「右键任意 JSON/JSONC → 作为任务运行」） */
export function readDeployTaskByUri(uri: vscode.Uri): DeployTask | undefined {
  return parseTaskFileFromUri(uri)
}

/** 新建任务：生成带中文说明的 .jsonc 模板并返回 URI（调用方负责打开编辑器） */
export function createDeployTask(ctx: vscode.ExtensionContext, profile = ''): vscode.Uri {
  const dir = tasksDir(ctx)
  const id = `task-${Date.now().toString(36)}`
  return writeTaskFile(dir, id, { ...DEPLOY_TASK_TEMPLATE, profile })
}

/** 按「说明头 + JSON 体」的格式写一个任务文件，返回它的 URI */
function writeTaskFile(dir: string, id: string, data: unknown): vscode.Uri {
  const uri = vscode.Uri.file(path.join(dir, `${id}${TASK_EXT}`))
  fs.writeFileSync(uri.fsPath, `${DEPLOY_TASK_HEADER}\n${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return uri
}

/**
 * 把老的 .json 任务迁成带中文说明的 .jsonc。
 *
 * 顺序刻意是「先写新文件 → 解析验证 → 再删旧文件」：
 * 万一写坏了，旧文件还在，不会出现「任务凭空消失」。
 * 解析不过的老文件原地保留，并记一条日志让人自己处理。
 */
export function migrateTaskFiles(ctx: vscode.ExtensionContext): void {
  const dir = tasksDir(ctx)
  let files: string[] = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'))
  } catch (e) {
    log(`任务迁移：读取目录失败 ${(e as Error).message}`)
    return
  }
  let migrated = 0
  for (const f of files) {
    const oldPath = path.join(dir, f)
    const id = f.replace(/\.json$/i, '')
    const newPath = path.join(dir, `${id}${TASK_EXT}`)
    if (fs.existsSync(newPath)) continue // 已经有新的了，跳过
    try {
      const errors: ParseError[] = []
      const data = parseJsonc(fs.readFileSync(oldPath, 'utf8'), errors, { allowTrailingComma: true })
      if (errors.length > 0) {
        log(`任务迁移：${f} 解析不过，保留原文件不动，请手动检查`)
        continue
      }
      writeTaskFile(dir, id, data)
      // 写完先回读验证，确认新文件能解析出任务，再删旧的
      const check = parseTaskFileFromUri(vscode.Uri.file(newPath))
      if (!check) {
        log(`任务迁移：${f} 写出的新文件解析失败，已删除新文件并保留原文件`)
        try {
          fs.unlinkSync(newPath)
        } catch {
          /* ignore */
        }
        continue
      }
      fs.unlinkSync(oldPath)
      migrated++
    } catch (e) {
      log(`任务迁移失败 ${f}: ${(e as Error).message}`)
    }
  }
  if (migrated > 0) log(`已把 ${migrated} 个部署任务迁移为带中文说明的 .jsonc`)
}

/** 删除任务文件 */
export function deleteDeployTaskFile(ctx: vscode.ExtensionContext, task: DeployTask): void {
  try {
    fs.unlinkSync(task.uri.fsPath)
  } catch (e) {
    log(`删除任务文件失败 ${task.uri.fsPath}: ${(e as Error).message}`)
  }
}

/** 导出：把任务目录复制到用户选的目标文件夹 */
export async function exportDeployTasks(ctx: vscode.ExtensionContext): Promise<void> {
  const dir = tasksDir(ctx)
  const target = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: '选择导出目录'
  })
  if (!target || target.length === 0) return
  const dest = path.join(target[0].fsPath, 'bastion-tasks')
  fs.mkdirSync(dest, { recursive: true })
  for (const f of fs.readdirSync(dir)) {
    fs.copyFileSync(path.join(dir, f), path.join(dest, f))
  }
  vscode.window.showInformationMessage(`已导出 ${fs.readdirSync(dir).length} 个任务到 ${dest}`)
}

/** 迁移旧版 globalState 任务（对象数组）到文件 */
export function migrateLegacyDeployTasks(ctx: vscode.ExtensionContext): void {
  const KEY = 'bastion.deployTasks'
  const legacy = ctx.globalState.get<unknown[]>(KEY, [])
  if (!Array.isArray(legacy) || legacy.length === 0) return
  const dir = tasksDir(ctx)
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
    const id = typeof t.id === 'string' ? t.id : `task-${Date.now().toString(36)}-${migrated}`
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(json, null, 2), 'utf8')
    migrated++
  }
  void ctx.globalState.update(KEY, undefined)
  if (migrated > 0) {
    vscode.window.showInformationMessage(`已迁移 ${migrated} 个旧部署任务为文件`)
  }
}
