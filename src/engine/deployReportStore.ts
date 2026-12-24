/**
 * 部署报告的落盘 / 读取（共享目录 `~/.bastionshell/deploy-reports/`，与扩展共用）。
 *
 * 文件约定（契约 §2）：
 *   - `deploy-<任务名或batch>-<YYYY-MM-DDTHH-MM-SS>.md`：`renderDeployReport` 渲染的 Markdown；
 *   - 同名 `.json`：`ReportView` sidecar（面板/重跑用）；
 *   - `last.json` 指针：`{md, json, name, okCount, total, at, unit}`（绝对路径）。
 *
 * 纯 Node（不碰 vscode、不连网络）：CLI 路由、e2e、单测共用。
 * 写报告时不改扩展侧任何东西；迁移（旧扩展 reports → 共享）由 Lead 的 store/扩展侧负责。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { writeTextAtomic } from '../core/config'
import { sharedDeployReportsDir } from '../core/deployStore'
import { renderDeployReport, type DeployRun } from '../core/deployReport'
import { buildReportHtml, toReportView, type ReportView } from '../core/deployReportView'

export interface LastReportPointer {
  /** Markdown 绝对路径 */
  md: string
  /** 结构化副本绝对路径 */
  json: string
  name: string
  okCount: number
  total: number
  /** 毫秒时间戳 */
  at: number
  unit: '台' | '项'
}

export interface WrittenReport {
  mdPath: string
  jsonPath: string
  name: string
  okCount: number
  total: number
  unit: '台' | '项'
  at: number
  markdown: string
  view: ReportView
}

export interface LatestReport extends WrittenReport {
  html: string
  taskUri?: string
}

export const REPORT_LAST_FILE = 'last.json'

/** 任务名 → 安全文件名片段（任务名可能有 `/`、`:`、空格；Windows 文件名不允许 `\/:*?"<>|`） */
export function safeReportName(name: string): string {
  const s = (name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return s || 'task'
}

/** `YYYY-MM-DDTHH-MM-SS`（UTC；与扩展 `toISOString().replace(/[:.]/g,'-').slice(0,19)` 一致） */
export function reportStamp(at: Date = new Date()): string {
  return at.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

export function reportsDirOf(dir?: string): string {
  return dir ?? sharedDeployReportsDir()
}

/** 读 `last.json` 指针；不存在/损坏返回 undefined（不抛：列表接口不该因为一个坏指针挂掉） */
export function readLastReportPointer(dir?: string): LastReportPointer | undefined {
  const fp = path.join(reportsDirOf(dir), REPORT_LAST_FILE)
  try {
    if (!fs.existsSync(fp)) return undefined
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as Partial<LastReportPointer>
    if (!raw || typeof raw !== 'object' || typeof raw.md !== 'string' || !raw.md) return undefined
    return {
      md: raw.md,
      json: typeof raw.json === 'string' ? raw.json : raw.md.replace(/\.md$/i, '.json'),
      name: typeof raw.name === 'string' && raw.name ? raw.name : '部署',
      okCount: Number.isFinite(raw.okCount) ? Number(raw.okCount) : 0,
      total: Number.isFinite(raw.total) ? Number(raw.total) : 0,
      at: Number.isFinite(raw.at) ? Number(raw.at) : 0,
      unit: raw.unit === '项' ? '项' : '台'
    }
  } catch {
    return undefined
  }
}

/**
 * 把一次（或一批）部署结果写成报告文件并更新 `last.json`。返回落盘信息。
 *
 * `runs` 为空 / 全是 0 结果时不写（与扩展 `finishDeployReport` 一致）。
 * @param opts.taskUri 单任务报告传任务文件的 `file:///` URI（重跑用）；批量/无任务不传
 * @param opts.now    测试注入时间（文件名戳 + at）
 */
export function writeDeployReportFiles(
  runs: DeployRun[],
  opts: { taskUri?: string; dir?: string; now?: Date } = {}
): WrittenReport | undefined {
  if (runs.length === 0 || runs.every((r) => r.results.length === 0)) return undefined
  const dir = reportsDirOf(opts.dir)
  fs.mkdirSync(dir, { recursive: true })
  const { markdown, okCount, total } = renderDeployReport(runs)
  // 计数单位：旧单阶段任务「台」；多阶段（按「阶段 × 主机」）「项」。
  // 与 renderDeployReport 同一口径：只有带 stages 的 run 才算多阶段。
  const unit: '台' | '项' = runs.some((r) => (r.stages?.length ?? 0) > 0) ? '项' : '台'
  const rawName = runs.length === 1 ? runs[0].task.name || 'task' : 'batch'
  const at = opts.now ?? new Date()
  const stamp = reportStamp(at)
  const base = `deploy-${safeReportName(rawName)}-${stamp}`
  // 同一秒内连续跑两次（e2e/重跑）别互相覆盖：已存在就加 -2/-3
  let fileName = `${base}.md`
  for (let n = 2; fs.existsSync(path.join(dir, fileName)); n++) fileName = `${base}-${n}.md`
  const mdPath = path.join(dir, fileName)
  const jsonPath = mdPath.replace(/\.md$/i, '.json')

  fs.writeFileSync(mdPath, markdown, 'utf8')
  const view = toReportView(runs, opts.taskUri)
  fs.writeFileSync(jsonPath, JSON.stringify(view, null, 2), 'utf8')
  const pointer: LastReportPointer = {
    md: mdPath,
    json: jsonPath,
    name: runs.map((r) => r.task.name).join('、') || '部署',
    okCount,
    total,
    at: at.getTime(),
    unit
  }
  writeTextAtomic(path.join(dir, REPORT_LAST_FILE), JSON.stringify(pointer, null, 2))
  return {
    mdPath,
    jsonPath,
    name: pointer.name,
    okCount,
    total,
    unit,
    at: pointer.at,
    markdown,
    view
  }
}

/**
 * 读最近一次部署报告（Markdown + sidecar + desktop 模式 HTML）。
 *
 * - 没有 `last.json` → 返回 undefined（路由映射 404「还没有部署报告」）；
 * - 指针在但文件缺失/损坏 → 抛可读 Error（路由映射 404/500，并说清哪个文件坏了）。
 */
export function readLatestReport(dir?: string): LatestReport | undefined {
  const d = reportsDirOf(dir)
  const ptr = readLastReportPointer(d)
  if (!ptr) return undefined
  if (!fs.existsSync(ptr.md)) throw new Error(`最近一次部署报告的 Markdown 文件不见了：${ptr.md}`)
  const markdown = fs.readFileSync(ptr.md, 'utf8')
  let view: ReportView
  try {
    if (!fs.existsSync(ptr.json)) throw new Error('sidecar 不存在')
    view = JSON.parse(fs.readFileSync(ptr.json, 'utf8')) as ReportView
    if (!view || typeof view !== 'object' || !Array.isArray(view.hosts)) throw new Error('sidecar 结构不对')
  } catch (e) {
    throw new Error(`最近一次部署报告的结构化副本不可读（${ptr.json}）：${(e as Error).message}`)
  }
  // 桌面报告面板：iframe srcDoc + postMessage；样式是内联 <style>，不依赖 cspSource
  const html = buildReportHtml('self', view, { mode: 'desktop' })
  return {
    mdPath: ptr.md,
    jsonPath: ptr.json,
    name: ptr.name,
    okCount: ptr.okCount,
    total: ptr.total,
    unit: ptr.unit,
    at: ptr.at,
    markdown,
    view,
    html,
    ...(view.taskUri ? { taskUri: view.taskUri } : {})
  }
}

/** 找报告里的某台主机（rerun 用；仅校验存在性；按报告里的 host 原样匹配） */
export function reportHasHost(view: ReportView, host: string): boolean {
  return view.hosts.some((h) => h.host === host)
}
