/**
 * 部署报告面板（VS Code Webview 外壳）。
 *
 * 纯数据/HTML 构造在 `core/deployReportView.ts`（桌面 WebView2 也复用同一份）；
 * 这里只管 VS Code Webview 的创建、消息处理与「发给 AI / 打开 Markdown」。
 */

import * as vscode from 'vscode'
import { log } from './log'
import { sendTextToAIChat } from './aiChat'
import { capForAi } from './core/deployReport'
import { buildReportHtml, type ReportView } from './core/deployReportView'

export {
  buildReportHtml,
  sortHostsForPanel,
  toReportView,
  type ReportHostView,
  type ReportView
} from './core/deployReportView'

let panel: vscode.WebviewPanel | null = null

/**
 * 打开（或复用）报告面板。
 * `rerunHost` 由外部注入：面板不直接依赖 deployRun，避免循环 import。
 */
export function showReportPanel(
  view: ReportView,
  handlers: {
    rerunHost: (host: string) => Promise<void>
    openMarkdown: () => Promise<void>
    /** 取报告 Markdown 文本（发给 AI 用） */
    markdown: () => Promise<string>
  }
): void {
  if (panel) {
    panel.webview.html = buildReportHtml(panel.webview.cspSource, view)
    panel.reveal()
    return
  }
  panel = vscode.window.createWebviewPanel('bastionDeployReport', `部署报告 · ${view.name}`, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true
  })
  panel.onDidDispose(() => {
    panel = null
  })
  panel.webview.html = buildReportHtml(panel.webview.cspSource, view)
  panel.webview.onDidReceiveMessage(async (msg: { type?: string; host?: string }) => {
    try {
      if (msg.type === 'rerunHost' && msg.host) {
        await handlers.rerunHost(msg.host)
      } else if (msg.type === 'sendToAI') {
        const md = await handlers.markdown()
        if (!md.trim()) {
          void vscode.window.showWarningMessage('读不到报告内容（文件可能已被删除）')
          return
        }
        const capped = capForAi(md)
        if (capped.omitted > 0) {
          // 只让 AI 知道截断了不够：用户以为整份都发出去了，而切掉的可能是失败那台
          log(`报告过长，发给 AI 前截断：省略 ${capped.omitted} 字符`)
          void vscode.window.showInformationMessage(
            `报告较长（${md.length} 字符），已截断后再发给 AI —— 后面 ${capped.omitted} 个字符没发出去。`
          )
        }
        await sendTextToAIChat(
          capped.text,
          '以下是我刚才那次部署的报告，请帮我分析失败原因和下一步排查方向：'
        )
      } else if (msg.type === 'openMarkdown') {
        await handlers.openMarkdown()
      }
    } catch (e) {
      log(`报告面板操作失败（${msg.type}）：${(e as Error).message}`)
      void vscode.window.showErrorMessage(`操作失败：${(e as Error).message}`)
    }
  })
}

/** 供测试用：把内部状态清掉（面板是模块级单例） */
export function __resetReportPanelForTest(): void {
  panel = null
}
