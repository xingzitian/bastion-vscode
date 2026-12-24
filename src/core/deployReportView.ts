/**
 * 部署报告面板的**纯数据/HTML 构造**（不碰 vscode；扩展 Webview 与桌面 WebView2 共用）。
 *
 * 为什么不再只打开 .md：报告是部署**唯一**的产物，而「读一份 Markdown」看不出重点 ——
 * 哪台失败、哪条命令的输出对不上、要不要重跑这台，都得自己翻。面板里：
 *   - 失败的**置顶**
 *   - 每台机器可折叠，每条命令 + 它的输出在一起
 *   - **一键重跑这台**（扩展里还有「发给 AI」「打开 Markdown」）
 *
 * 数据模型（ReportView）是**可序列化**的：除内存里留一份，还会在报告旁边写一份 `.json` 副本。
 *
 * 两套宿主（`buildReportHtml` 的 `mode`）：
 *   - `vscode`（默认）：脚本用 `acquireVsCodeApi()` 发消息；按钮含「重跑这台 / 发给 AI / 打开 Markdown」；
 *   - `desktop`：桌面 WebView2 里的 iframe（srcDoc）用 `window.parent.postMessage({source:'bastion-deploy-report', ...}, '*')`
 *     发给 React；只保留「重跑这台」；配色用桌面深色兜底（宿主不注入 --vscode-* 变量）。
 */

import type { DeployRun } from './deployReport'

/** 面板用的「一台机器」视图数据（只保留要显示的字段，且能 JSON 序列化） */
export interface ReportHostView {
  host: string
  ok: boolean
  ms: number
  error?: string
  direct?: boolean
  skipped?: boolean
  /** 多阶段任务（0.4.22+）：这一项属于哪个阶段 / 该阶段档案；旧任务不写 */
  stageNo?: number
  stageName?: string
  stageCount?: number
  profileId?: string
  steps: Array<{
    label: string
    command: string
    output: string
    captured: boolean
    pending?: boolean
    exitCode?: number
    ms: number
  }>
}

export interface ReportView {
  name: string
  /** 生成时间（毫秒） */
  at: number
  okCount: number
  total: number
  /** 任务文件（用于「重跑这台」时重读最新配置）；直连/批量连接时为 undefined */
  taskUri?: string
  taskName: string
  hosts: ReportHostView[]
}

/** 把内存里的执行结果转成面板数据（纯函数，可测；顺带把失败排到前面） */
export function toReportView(runs: DeployRun[], taskUri?: string): ReportView {
  const hosts: ReportHostView[] = []
  let okCount = 0
  let total = 0
  for (const run of runs) {
    const stages = run.stages ?? []
    for (const r of run.results) {
      total++
      if (r.ok) okCount++
      const st = r.stageIndex !== undefined ? stages[r.stageIndex] : undefined
      const stageNo = r.stageIndex !== undefined && st ? r.stageIndex + 1 : undefined
      hosts.push({
        host: r.host,
        ok: r.ok,
        ms: r.ms,
        error: r.error,
        direct: r.direct,
        skipped: r.skipped,
        stageNo,
        stageName: st?.name,
        stageCount: stageNo !== undefined ? stages.length : undefined,
        profileId: r.profileId ?? (st ? st.profileId : undefined),
        steps: (r.steps ?? []).map((s) => ({
          label: s.label,
          command: s.command,
          output: s.output,
          captured: s.captured,
          pending: s.pending,
          exitCode: s.exitCode,
          ms: s.ms
        }))
      })
    }
  }
  return {
    name: runs.map((r) => r.task.name).join('、') || '部署',
    at: Date.now(),
    okCount,
    total,
    taskUri,
    taskName: runs.length === 1 ? runs[0].task.name : '批量任务',
    hosts: sortHostsForPanel(hosts)
  }
}

/**
 * 失败置顶：没跑的排最前，然后失败，最后成功。
 * 同一档内保持原顺序（稳定的排序直觉：还按 hosts 里写的顺序看）。
 */
export function sortHostsForPanel(hosts: ReportHostView[]): ReportHostView[] {
  const rank = (h: ReportHostView): number => (h.skipped ? 0 : h.ok ? 2 : 1)
  return hosts.map((h, i) => ({ h, i })).sort((a, b) => rank(a.h) - rank(b.h) || a.i - b.i).map((x) => x.h)
}

/** 桌面 WebView2（iframe）没有 --vscode-* 变量：给一套深色兜底，别让报告变成黑字白底 */
const DESKTOP_CSS = `
  body { background: #1e1e1e; color: #d4d4d4; }
  .card { border-color: #3c3c3c; }
  .hd { background: #252526; }
  .ok { color: #3fb950; }
  .bad { color: #f85149; }
  .skip { color: #9d9d9d; }
  .step .cmd, pre { background: #2d2d2d; color: #d4d4d4; }
  button { background: #0e639c; color: #ffffff; }
  button:hover { background: #1177bb; }
  .note { color: #9d9d9d; }
  .warn { color: #d29922; }
  .fail { color: #f85149; }
`

/** 面板 HTML（纯字符串构造，便于测试：产物必须是完整 HTML、非空、无 undefined） */
export function buildReportHtml(cspSource: string, view: ReportView, opts: { mode?: 'vscode' | 'desktop' } = {}): string {
  const mode = opts.mode ?? 'vscode'
  const desktop = mode === 'desktop'
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  const state = JSON.stringify(view).replace(/</g, '\\u003c')
  const bootstrap = desktop
    ? `const hostPost = {
  postMessage: function (m) {
    try { window.parent.postMessage(Object.assign({ source: 'bastion-deploy-report' }, m), '*'); } catch (e) {}
  }
};
const DESKTOP = true;`
    : `const hostPost = acquireVsCodeApi();
const DESKTOP = false;`
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>部署报告</title>
<style>
  body { font-family: var(--vscode-font-family); font-size: 13px; padding: 10px 14px; color: var(--vscode-foreground); }
  h1 { font-size: 16px; margin: 0 0 4px 0; }
  .sub { opacity: .75; margin-bottom: 10px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin-bottom: 8px; overflow: hidden; }
  .hd { padding: 6px 10px; cursor: pointer; display: flex; align-items: center; gap: 8px; background: var(--vscode-editorWidget-background); }
  .hd .host { font-weight: 600; }
  .hd .meta { opacity: .7; margin-left: auto; font-size: 12px; }
  .ok { color: var(--vscode-testing-iconPassed, #3fb950); }
  .bad { color: var(--vscode-testing-iconFailed, #f85149); }
  .skip { color: var(--vscode-descriptionForeground); }
  .body { padding: 8px 10px; display: none; }
  .card.open .body { display: block; }
  .step { margin-bottom: 8px; }
  .step .cmd { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 2px 6px; border-radius: 4px; display: inline-block; }
  pre { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 6px 8px; border-radius: 4px; overflow-x: auto; white-space: pre-wrap; margin: 4px 0; }
  .note { opacity: .8; font-style: italic; }
  .warn { color: var(--vscode-editorWarning-foreground, #d29922); }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 3px 10px; border-radius: 4px; cursor: pointer; margin-right: 6px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .fail { color: var(--vscode-errorForeground); margin: 4px 0; }
${desktop ? DESKTOP_CSS : ''}</style>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">
${bootstrap}
const state = ${state};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderHost(h) {
  const mark = h.skipped
    ? (h.error && h.error.indexOf('上一阶段') >= 0 ? '⏹ 未执行（上一阶段失败）' : '⏹ 未执行（已停止）')
    : h.ok ? '✅ 成功' : '❌ 失败';
  const cls = h.skipped ? 'skip' : h.ok ? 'ok' : 'bad';
  const steps = h.steps.map(function (s) {
    const out = String(s.output || '').trim();
    const badRc = (typeof s.exitCode === 'number' && s.exitCode !== 0);
    const rc = badRc ? ' · 退出码 ' + s.exitCode : '';
    let inner = '';
    if (badRc) {
      inner += '<div class="warn">⚠️ 命令退出码为 ' + s.exitCode + ' —— 这一步失败了；这一台按失败处理（默认会拦后续阶段）</div>';
    }
    if (!s.captured) {
      inner += '<div class="note">交互式 / 后台命令，输出无法可靠捕获</div>';
    } else if (s.pending) {
      inner += '<div class="warn">⚠️ 没等到这条命令的结束标记 —— 它很可能没有真正执行</div>' +
              (out ? '<pre>' + esc(out) + '</pre>' : '');
    } else if (out) {
      inner += '<pre>' + esc(out) + '</pre>';
    } else if (!badRc) {
      inner += '<div class="note">（无输出）</div>';
    }
    return '<div class="step"><span class="cmd">' + esc(s.command) + '</span>' +
      ' <span class="sub">' + esc(s.label) + ' · ' + (s.ms / 1000).toFixed(1) + 's' + rc + '</span>' + inner + '</div>';
  }).join('');
  const err = h.error ? '<div class="fail">失败原因：' + esc(h.error) + '</div>' : '';
  const tag = h.direct ? ' · 直连' : '';
  const stageTag = h.stageName
    ? '<span class="sub">阶段 ' + h.stageNo + '/' + h.stageCount + ' ' + esc(h.stageName) + (h.profileId ? '（档案 ' + esc(h.profileId) + '）' : '') + '</span>'
    : '';
  const extraButtons = DESKTOP
    ? ''
    : '<button data-ai="1">把报告发给 AI</button>' +
      '<button data-md="1">打开 Markdown</button>';
  return '<div class="card' + (h.ok ? '' : ' open') + '">' +
    '<div class="hd" data-toggle><span class="' + cls + '">' + mark + '</span>' +
    '<span class="host">' + esc(h.host) + '</span>' + stageTag +
    '<span class="meta">' + (h.ms / 1000).toFixed(1) + 's' + tag + '</span></div>' +
    '<div class="body">' + err + steps +
    '<div><button data-rerun="' + esc(h.host) + '">重跑这台</button>' + extraButtons + '</div>' +
    '</div></div>';
}

function render() {
  const failed = state.total - state.okCount;
  document.getElementById('root').innerHTML =
    '<h1>部署报告：' + esc(state.name) + '</h1>' +
    '<div class="sub">' + new Date(state.at).toLocaleString() + ' · 共 ' + state.total + ' 台，' +
    (failed ? '<span class="bad">' + failed + ' 台失败</span>' : '<span class="ok">全部成功</span>') +
    '（失败的排在最前，点标题展开）</div>' +
    state.hosts.map(renderHost).join('');
}

document.addEventListener('click', function (e) {
  const t = e.target;
  // 用 closest 而不是 e.target.dataset：点标题里的文字/按钮时，e.target 是里层的 span/button，
  // 直接读它的 dataset 会什么都读不到（折叠点了没反应）。
  const rerun = t.closest('[data-rerun]');
  if (rerun) { hostPost.postMessage({ type: 'rerunHost', host: rerun.dataset.rerun }); return; }
  if (t.closest('[data-ai]')) { hostPost.postMessage({ type: 'sendToAI' }); return; }
  if (t.closest('[data-md]')) { hostPost.postMessage({ type: 'openMarkdown' }); return; }
  const hd = t.closest('[data-toggle]');
  if (hd) {
    const card = hd.closest('.card');
    if (card) card.classList.toggle('open');
  }
});

render();
</script>
</body>
</html>`
}
