/**
 * 识别"shell 停在续行提示上"（PS2）。
 *
 * 场景：`bastion_exec` 发过去的命令里有没闭合的引号、或者 heredoc 没写完 ——
 * bash 不会报错，而是显示 `> ` 等用户把剩下的补完。这时候结束标记永远不会出现，
 * 工具只能干等到超时，而 AI 完全不知道 shell 卡在哪（2026-12 另一个 AI 跑了上百次命令的重点抱怨）。
 *
 * 判据要**窄**：只在"屏幕最后一行就是 `>`"时才认，避免把正常的输出（比如 diff 的 `>`）当成续行。
 * 真实 PS2 的形态：`> `、`>`（有的主题不带空格），或带提示符前缀的 `bash-5.1$ > `? 后者不出现，
 * bash 的 PS2 默认就是 `> `。
 */
export function looksLikeContinuationPrompt(screenTail: string): boolean {
  const lines = String(screenTail ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return false
  const last = lines[lines.length - 1].trim()
  // 只认"整行就是 >"（或 `>` 后面只剩空格）：`>` 在行尾、行首都行，但不能是 `>` 后面还跟着别的字
  if (!/^\s*>$/.test(last)) return false
  // 再排除一种误判：Bash 的 `set -o vi` 下历史搜索会显示 `>` 吗？不会。
  // 但 heredoc 的 `PS2` 是 `> `，前面可能带 `bash: warning:` 之类 —— 只要有最后一行 `>` 就够判它没执行完。
  return true
}
