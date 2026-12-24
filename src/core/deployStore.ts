/**
 * 部署任务文件存储（**共享目录**：`~/.bastionshell/deploy-tasks/`）。
 *
 * 0.4.23 起任务不再放在 VS Code 扩展的 globalStorage 里 —— 桌面版 / CLI 与扩展**共用同一批任务**。
 * 这个模块不碰 vscode（纯 Node + jsonc-parser），CLI/桌面引擎（T3）与扩展（`src/deploy.ts` 薄封装）都用它。
 *
 * 迁移（非破坏）：
 *   - 扩展现有任务在 `<globalStorage>/tasks/`；第一次列任务时若共享目录没有任务 → 复制过来（旧文件保留）；
 *   - 老 `.json` 任务在共享目录里再迁成带中文说明头的 `.jsonc`（先写新→回读验证→删旧）。
 *
 * 报告目录（`~/.bastionshell/deploy-reports/`）也在这里给出路径；具体读写/迁移在调用方或 `deployRun.ts`。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse as parseJsonc, modify, applyEdits, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { configDir } from './config'
import type { RawDeployStage } from './deployPlan'

/** 任务/报告共享子目录名 */
export const DEPLOY_TASKS_DIR = 'deploy-tasks'
export const DEPLOY_REPORTS_DIR = 'deploy-reports'

/**
 * 任务文件的扩展名。
 * 用 .jsonc 而不是 .json —— 因为这里要写中文说明注释，
 * 而 VS Code 对 .json 里的注释会报「Comments are not permitted in JSON」。
 * 老的 .json 任务仍然能读（见 listTaskFiles / migrateTaskFiles）。
 */
export const TASK_EXT = '.jsonc'

export function sharedDeployTasksDir(): string {
  return path.join(configDir(), DEPLOY_TASKS_DIR)
}

export function sharedDeployReportsDir(): string {
  return path.join(configDir(), DEPLOY_REPORTS_DIR)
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

export const DEPLOY_TASK_HEADER = [
  '// ============================================================',
  '// BastionShell 部署任务',
  '// ------------------------------------------------------------',
  '// 一个任务 = 「往哪些机器、上传哪些文件、跑什么命令」。',
  '// 保存即生效（侧边栏「部署任务」会自动刷新），右键任务即可运行。',
  '// 任务文件在 ~/.bastionshell/deploy-tasks/（扩展与桌面版共用同一批）。',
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
export function parseStages(raw: unknown): { stages?: RawDeployStage[]; errors: string[] } {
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

/** 解析后的共享任务（无 vscode；`path` 是任务文件绝对路径） */
export interface SharedTaskData {
  id: string
  name: string
  /** 堡垒机档案名（单阶段必填；stages 写法下可作阶段缺省值） */
  profileId: string
  hosts: string[]
  uploads: string[]
  preCommand: string[]
  script: string[]
  userChoice: string
  stages?: RawDeployStage[]
  parseErrors?: string[]
  assetId?: string
  keepTerminal?: boolean
  /** 任务文件绝对路径 */
  path: string
}

/** 任务 JSON 文本的语法错误（没有错返回 undefined）；CLI/桌面保存时用 */
export function checkTaskJsonSyntax(text: string): string | undefined {
  const errors: ParseError[] = []
  parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length === 0) return undefined
  const e = errors[0]
  return `JSON 语法错误：${printParseErrorCode(e.error)}（偏移 ${e.offset}）`
}

/** 从任务文本解析出共享任务；JSON 语法错返回 undefined */
export function parseTaskText(text: string, id: string, filePath: string): SharedTaskData | undefined {
  const errors: ParseError[] = []
  const raw = parseJsonc(text, errors, { allowTrailingComma: true }) as Record<string, unknown>
  if (errors.length > 0 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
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
    path: filePath
  }
}

/** 按路径读一个任务文件（不存在/解析失败返回 undefined） */
export function readTaskFile(filePath: string): SharedTaskData | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined
    const id = path.basename(filePath).replace(/\.jsonc?$/i, '')
    return parseTaskText(fs.readFileSync(filePath, 'utf8'), id, filePath)
  } catch {
    return undefined
  }
}

/** 合法任务 id（= 文件名，不含扩展名）：字母数字下划线横线中文，禁止路径分隔符/点/空白 */
export function validateTaskId(id: string): boolean {
  const v = (id ?? '').trim()
  return v.length > 0 && v.length <= 80 && /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/.test(v)
}

/** 任务 id → 文件路径 */
export function taskPathForId(id: string, dir = sharedDeployTasksDir()): string {
  return path.join(dir, `${id}${TASK_EXT}`)
}

/** 按 id 读共享任务（id = 文件名） */
export function readTaskById(id: string, dir = sharedDeployTasksDir()): SharedTaskData | undefined {
  if (!validateTaskId(id)) return undefined
  return readTaskFile(taskPathForId(id, dir))
}

/** 由显示名生成一个不冲突的合法任务 id（中文保留；空白/符号变横线；空名用 task-<时间>） */
export function uniqueTaskId(name?: string, dir = sharedDeployTasksDir()): string {
  let base = (name ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (!base) base = `task-${Date.now().toString(36)}`
  let id = base
  let n = 2
  while (fs.existsSync(taskPathForId(id, dir))) id = `${base}-${n++}`
  return id
}

/** 旧扩展任务目录：`<globalStorage>/tasks` */
export function legacyExtensionTasksDir(globalStorageFsPath: string): string {
  return path.join(globalStorageFsPath, 'tasks')
}

function taskFileNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => /\.jsonc?$/i.test(f))
  } catch {
    return []
  }
}

/**
 * 把旧目录里的任务复制到共享目录（**只在共享目录里还没有任何任务时**；非破坏，旧文件保留）。
 * 返回复制数量。用于扩展从 `<globalStorage>/tasks` 迁到 `~/.bastionshell/deploy-tasks`。
 */
export function migrateTaskFilesFrom(oldDir: string, onLog?: (msg: string) => void): number {
  const dir = sharedDeployTasksDir()
  if (!oldDir || path.resolve(oldDir) === path.resolve(dir)) return 0
  if (!fs.existsSync(oldDir)) return 0
  fs.mkdirSync(dir, { recursive: true })
  if (taskFileNames(dir).length > 0) return 0
  let copied = 0
  for (const f of taskFileNames(oldDir)) {
    try {
      fs.copyFileSync(path.join(oldDir, f), path.join(dir, f))
      copied++
    } catch (e) {
      onLog?.(`迁移旧部署任务失败 ${f}: ${(e as Error).message}`)
    }
  }
  if (copied > 0) onLog?.(`已把 ${copied} 个旧部署任务复制到共享目录 ${dir}`)
  return copied
}

/**
 * 把共享目录里的老 `.json` 任务迁成带中文说明的 `.jsonc`。
 * 顺序刻意是「先写新文件 → 解析验证 → 再删旧文件」：写坏了旧文件还在，不会凭空消失。
 */
export function migrateJsonTaskFiles(onLog?: (msg: string) => void): void {
  const dir = sharedDeployTasksDir()
  let files: string[] = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'))
  } catch (e) {
    onLog?.(`任务迁移：读取目录失败 ${(e as Error).message}`)
    return
  }
  let migrated = 0
  for (const f of files) {
    const oldPath = path.join(dir, f)
    const id = f.replace(/\.json$/i, '')
    const newPath = taskPathForId(id, dir)
    if (fs.existsSync(newPath)) continue // 已经有新的了，跳过
    try {
      const errors: ParseError[] = []
      const data = parseJsonc(fs.readFileSync(oldPath, 'utf8'), errors, { allowTrailingComma: true })
      if (errors.length > 0) {
        onLog?.(`任务迁移：${f} 解析不过，保留原文件不动，请手动检查`)
        continue
      }
      writeTaskWithHeader(newPath, data)
      const check = readTaskFile(newPath)
      if (!check) {
        onLog?.(`任务迁移：${f} 写出的新文件解析失败，已删除新文件并保留原文件`)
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
      onLog?.(`任务迁移失败 ${f}: ${(e as Error).message}`)
    }
  }
  if (migrated > 0) onLog?.(`已把 ${migrated} 个部署任务迁移为带中文说明的 .jsonc`)
}

/** 列出共享任务目录里所有任务（跳过非法 JSON）；`legacyDir` 给了就先做一次非破坏迁移 */
export function listTaskFiles(opts: { legacyDir?: string; onLog?: (msg: string) => void } = {}): SharedTaskData[] {
  if (opts.legacyDir) migrateTaskFilesFrom(opts.legacyDir, opts.onLog)
  const dir = sharedDeployTasksDir()
  fs.mkdirSync(dir, { recursive: true })
  const out: SharedTaskData[] = []
  for (const f of taskFileNames(dir)) {
    const t = readTaskFile(path.join(dir, f))
    if (t) out.push(t)
  }
  return out
}

/** 按「说明头 + JSON 体」的格式写一个任务文件（返回路径） */
export function writeTaskWithHeader(filePath: string, data: unknown): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${DEPLOY_TASK_HEADER}\n${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return filePath
}

/** 新建一个空模板任务文件，返回路径（id 自动生成；调用方负责打开编辑器/返回） */
export function createTaskFile(profile = '', dir = sharedDeployTasksDir()): string {
  fs.mkdirSync(dir, { recursive: true })
  const id = uniqueTaskId('', dir)
  return writeTaskWithHeader(taskPathForId(id, dir), { ...DEPLOY_TASK_TEMPLATE, profile })
}

/** 直接把文本写成任务文件（CLI/桌面保存已校验过的 JSONC） */
export function writeTaskText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, text, 'utf8')
}

/** 删除任务文件（不存在不报错） */
export function deleteTaskFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch {
    /* ignore */
  }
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

/**
 * 报告迁移：把旧扩展报告目录（`<globalStorage>/reports/`）复制到共享 `deploy-reports/`。
 * 只在共享目录还没有 `last.json` 时做一次（非破坏，旧文件保留）。
 */
export function migrateReportsFrom(oldDir: string, onLog?: (msg: string) => void): number {
  const dir = sharedDeployReportsDir()
  if (!oldDir || path.resolve(oldDir) === path.resolve(dir)) return 0
  try {
    if (!fs.existsSync(oldDir)) return 0
    fs.mkdirSync(dir, { recursive: true })
    if (fs.existsSync(path.join(dir, 'last.json'))) return 0
    let copied = 0
    for (const f of fs.readdirSync(oldDir)) {
      try {
        const src = path.join(oldDir, f)
        if (!fs.statSync(src).isFile()) continue
        fs.copyFileSync(src, path.join(dir, f))
        copied++
      } catch {
        /* ignore single file */
      }
    }
    if (copied > 0) onLog?.(`已把 ${copied} 个旧部署报告文件复制到共享目录 ${dir}`)
    // 指针里的 md/json 原本是旧目录的绝对路径 —— 改写成共享目录里的副本（否则旧目录一清就断）
    const ptr = path.join(dir, 'last.json')
    if (copied > 0 && fs.existsSync(ptr)) {
      try {
        const info = JSON.parse(fs.readFileSync(ptr, 'utf8')) as Record<string, unknown>
        const fix = (v: unknown): string | undefined => {
          const base = typeof v === 'string' ? path.basename(v) : ''
          if (!base) return undefined
          const target = path.join(dir, base)
          return fs.existsSync(target) ? target : undefined
        }
        const md = fix(info.md)
        const json = fix(info.json)
        if (md) info.md = md
        if (json) info.json = json
        fs.writeFileSync(ptr, JSON.stringify(info, null, 2), 'utf8')
      } catch {
        /* 指针坏了不影响已复制的报告文件 */
      }
    }
    return copied
  } catch (e) {
    onLog?.(`迁移旧部署报告失败: ${(e as Error).message}`)
    return 0
  }
}
