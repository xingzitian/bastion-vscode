/**
 * 「有几个 MFA 正在等输入」的计数器（纯逻辑，不依赖 vscode）。
 *
 * 为什么需要它：倒计时是**全局一个状态栏槽位**，但可能同时有多个连接在等动态码
 * （批量连、重连、重试）。谁结束时都不该把别人的倒计时关掉；
 * 只有"最后一个等待结束"或"用户把终端关了"才该真正停。
 *
 * 2026-12-02 真机 bug：终端关掉后倒计时永远消不掉 —— 根因是重试循环在终端已关闭之后
 * 又发起了一次认证（promptMfaInTerminal 返回一个永远不会 settle 的 Promise），
 * 于是 startMfaCountdown 被重新拉起、而没有任何人再调 stop。
 * 这个计数器让"最后一个人走了就停"和"强制停"变得明确、可测。
 */
export class MfaWaitCounter {
  private count = 0

  /** 有人开始等动态码 */
  begin(): void {
    this.count += 1
  }

  /** 某个等待结束（不会减到负数：重复结束是安全的） */
  end(): void {
    if (this.count > 0) this.count -= 1
  }

  /** 强制清零（终端关闭 / 用户放弃）：之后即使还有迟到的 end() 也不会变负 */
  forceStop(): void {
    this.count = 0
  }

  /** 当前有几个等待 */
  get active(): number {
    return this.count
  }
}
