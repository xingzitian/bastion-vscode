/**
 * 部署报告渲染（纯函数，不碰 VS Code API）。
 *
 * 单独放一个模块是为了能直接被单元测试覆盖 —— 报告是给人看的，
 * 格式错了（比如漏了失败原因、表格串列）不该靠肉眼发现。
 */

import * as path from 'path'
import { fmtDuration } from './format'
import type { DeployReportTask } from './types'

/** 单台部署的结果（多阶段任务里 = 一个「阶段 × 主机」的结果） */
export interface HostResult {
  host: string
  ok: boolean
  ms: number
  error?: string
  /** 逐条命令的执行结果（含输出），报告的主体就是它 */
  steps?: StepResult[]
  /** 直连档案没有「选机/选用户」两步，报告里标注一下 */
  direct?: boolean
  /** 因为用户点了停止（或上一阶段失败）而没跑 */
  skipped?: boolean
  /** 多阶段任务：这个结果属于哪个阶段（`DeployRun.stages` 的下标，0-based）；旧任务不写 */
  stageIndex?: number
  /** 这个阶段用的档案名（跨档案任务里每个阶段可能不同；旧任务不写） */
  profileId?: string
}

/** 一条命令的执行结果 */
export interface StepResult {
  /** '前置命令' | '脚本' | '等待 shell' 等 */
  label: string
  command: string
  output: string
  /** 输出是否可靠捕获；false 表示是交互式/后台命令，得自己去窗口看 */
  captured: boolean
  /**
   * 发下去了但**没等到结束标记** —— 多半是命令压根没被执行
   * （终端还被 rz / 交互式程序占着），也可能还在跑。此时输出不可信。
   *
   * 为什么单独标出来：以前这种情况报告只显示「有这一步、没输出」，
   * 看起来像「命令跑了、只是没打印东西」，于是所有人都会去怀疑自己的脚本 ——
   * 而真因是上一步（上传）把终端占住了。
   */
  pending?: boolean
  /**
   * 命令退出码（0.4.22+）。只有能加哨兵的命令才有；`sudo -i`/后台命令这类交互式命令没有退出码。
   * 非 0 会在报告里标出来，并让这一台（阶段 × 主机）算失败 → 默认拦后续阶段。
   */
  exitCode?: number
  ms: number
}

/** 多阶段任务里一个阶段的展示信息（顺序与 `HostResult.stageIndex` 对应） */
export interface RunStageInfo {
  /** 阶段名（引用任务展开的会带前缀，如「备份 A · 阶段 1」） */
  name: string
  profileId: string
  direct: boolean
  /** 引用来源任务名（内联阶段没有） */
  fromTask?: string
  /** 这个阶段要上传的文件（完整路径；报告只显示文件名） */
  uploads?: string[]
}

/** 一次任务的执行汇总 */
export interface DeployRun {
  task: DeployReportTask
  results: HostResult[]
  ms: number
  /** 多阶段任务：阶段清单；旧任务不写（报告走原来的「档案 / 上传」排版） */
  stages?: RunStageInfo[]
}

/** 单条命令的输出最多保留多少字符（超了截断，避免报告变巨型日志） */
const MAX_OUTPUT_CHARS = 4000

/**
 * 发给 AI 之前的截断。
 *
 * 为什么需要：报告可能几十上百 KB（每条命令最多 4000 字符 × 台数），
 * 整段塞进聊天输入框既慢、又容易被截得莫名其妙。
 * 截断处**写明**「后面还有多少字没发」—— 否则 AI 会以为报告到这儿就结束了，
 * 基于不完整的信息给结论。
 *
 * ⚠️ 那句说明是写给 **AI** 看的，用户看不到。所以调用方还要用下面那个
 * 「带信息的版本」把截断这件事**也告诉用户** —— 否则用户以为整份报告都发出去了，
 * 而恰好被切掉的可能是失败那台机器的输出，AI 说"没发现问题"他就信了。
 */
export function capTextForAi(text: string, max = 20000): string {
  return capForAi(text, max).text
}

/** 同 capTextForAi，但把「漏了多少字符」一并返回，供调用方提示用户 */
export function capForAi(text: string, max = 20000): { text: string; omitted: number } {
  if (text.length <= max) return { text, omitted: 0 }
  const omitted = text.length - max
  return {
    text: `${text.slice(0, max)}\n\n…（报告太长，后面还有 ${omitted} 个字符没发。需要的话可以让我按主机分批看）`,
    omitted
  }
}

function fence(output: string): string {
  // 输出里可能带 ``` 把围栏弄坏，遇到就换成更长的围栏
  const ticks = output.includes('```') ? '````' : '```'
  return `${ticks}sh\n${output.replace(/\s+$/, '')}\n${ticks}`
}

function renderHostSection(lines: string[], r: HostResult, heading: '###' | '####'): void {
  const mark = r.skipped
    ? r.error && r.error.includes('上一阶段')
      ? '⏹ 未执行（上一阶段失败）'
      : '⏹ 未执行（已停止）'
    : r.ok
      ? '✅ 成功'
      : '❌ 失败'
  lines.push(`${heading} ${r.host} · ${mark} · ${(r.ms / 1000).toFixed(1)}s`)
  lines.push('')
  if (r.error) {
    lines.push(`**失败原因**：${r.error.replace(/\r?\n/g, ' ')}`)
    lines.push('')
  }
  if (r.skipped) return

  const steps = r.steps ?? []
  if (steps.length === 0) {
    lines.push('_（没有要执行的命令）_')
    lines.push('')
    return
  }
  for (const s of steps) {
    const rc = typeof s.exitCode === 'number' && s.exitCode !== 0 ? ` · 退出码 ${s.exitCode}` : ''
    lines.push(`**${s.label}** \`${s.command}\` · ${(s.ms / 1000).toFixed(1)}s${rc}`)
    lines.push('')
    if (typeof s.exitCode === 'number' && s.exitCode !== 0) {
      lines.push(`> ⚠️ **命令退出码为 ${s.exitCode}** —— 这一步失败了；这一台（阶段 × 主机）按失败处理（默认会拦后续阶段）。`)
      lines.push('')
    }
    if (!s.captured) {
      lines.push('> 交互式 / 后台命令，输出无法可靠捕获 —— 需要看现场请把 `bastion.deployTerminalPolicy` 设为 `keep` 或 `ask`。')
    } else {
      if (s.pending) {
        lines.push(
          '> ⚠️ **没等到这条命令的结束标记** —— 它很可能**没有真正执行**（终端还被 rz 或交互式程序占着），也可能仍在运行。'
        )
        lines.push('>')
        lines.push('> 常见原因：上一步刚做完文件上传，远端的 `rz` 还没退出，我们发过去的命令被它当成协议数据吃掉了。')
      }
      if (s.output.trim()) {
        const truncated = s.output.length > MAX_OUTPUT_CHARS
        lines.push(fence(truncated ? s.output.slice(0, MAX_OUTPUT_CHARS) : s.output))
        if (truncated) lines.push(`\n_（输出过长，已截断到 ${MAX_OUTPUT_CHARS} 字符）_`)
      } else {
        lines.push('_（无输出）_')
      }
    }
    lines.push('')
  }
}

export function renderDeployReport(runs: DeployRun[]): { markdown: string; okCount: number; total: number } {
  const lines: string[] = []
  const all = runs.flatMap((r) => r.results)
  const ran = all.filter((r) => !r.skipped)
  const okCount = all.filter((r) => r.ok).length
  const skipped = all.length - ran.length
  const totalMs = runs.reduce((a, r) => a + r.ms, 0)
  // 多阶段任务按「阶段 × 主机」计数（同一个 IP 在多个阶段出现会各算一项）；旧任务仍是「台」
  const staged = runs.some((r) => (r.stages?.length ?? 0) > 0 || r.results.some((x) => x.stageIndex !== undefined))
  const unit = staged ? '项' : '台'

  lines.push(`# 部署报告`)
  lines.push('')
  lines.push(`- 时间：${new Date().toLocaleString()}`)
  lines.push(`- 任务数：${runs.length}`)
  lines.push(
    `- 结果：**${okCount}/${all.length} ${unit}成功**${all.length - okCount > 0 ? `，${all.length - okCount} ${unit}失败` : ''}` +
      (skipped > 0 ? (staged ? `（其中 ${skipped} 项未执行：手动停止 / 上一阶段失败）` : `（其中 ${skipped} 台因手动停止未执行）`) : '')
  )
  if (staged) lines.push('- 计数口径：按「阶段 × 主机」；同一台机器出现在多个阶段会各算一项')
  lines.push(`- 总耗时：${fmtDuration(totalMs)}`)
  lines.push('')

  for (const run of runs) {
    const ok = run.results.filter((r) => r.ok).length
    const runStages = run.stages ?? []
    const isStaged = runStages.length > 0
    lines.push(`## ${run.task.name}（${ok}/${run.results.length} 成功 · ${fmtDuration(run.ms)}）`)
    lines.push('')
    if (isStaged) {
      const profiles = [...new Set(runStages.map((s) => s.profileId))].map((p) => `\`${p}\``).join('、')
      lines.push(`- 阶段：${runStages.length} 个（档案：${profiles}）`)
      lines.push('')
      for (let si = 0; si < runStages.length; si++) {
        const st = runStages[si]
        const uploads = st.uploads && st.uploads.length > 0 ? `；上传：${st.uploads.map((p) => `\`${path.basename(p)}\``).join('、')}` : ''
        lines.push(
          `### 阶段 ${si + 1}/${runStages.length}：${st.name}（档案 \`${st.profileId}\`${st.direct ? ' · 直连' : ''}${st.fromTask ? ` · 来自任务「${st.fromTask}」` : ''}${uploads}）`
        )
        lines.push('')
        const stResults = run.results.filter((r) => r.stageIndex === si)
        if (stResults.length === 0) {
          lines.push('_（这个阶段没有执行记录）_')
          lines.push('')
          continue
        }
        for (const r of stResults) renderHostSection(lines, r, '####')
      }
      // 万一有没标 stageIndex 的结果（防御）：照旧附在最后
      const stray = run.results.filter((r) => r.stageIndex === undefined)
      for (const r of stray) renderHostSection(lines, r, '####')
      continue
    }

    const mode = run.results.some((r) => r.direct) ? '直连（目标机就是档案本身）' : '堡垒机'
    lines.push(`- 档案：\`${run.task.profileId}\`（${mode}${run.results.some((r) => r.direct) ? '' : `，选用户序号 ${run.task.userChoice}`}）`)
    if (run.task.uploads.length > 0) {
      lines.push(`- 上传：${run.task.uploads.map((p) => `\`${path.basename(p)}\``).join('、')}`)
    }
    lines.push('')
    for (const r of run.results) renderHostSection(lines, r, '###')
  }
  return { markdown: lines.join('\n'), okCount, total: all.length }
}

