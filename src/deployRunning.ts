/**
 * 运行中的部署任务登记表。
 *
 * 单独一个模块，是为了让**树视图**能读「哪个任务在跑」而不必 import 整个执行链路
 * （deployRun 会拉进终端 / SSH / 会话）。顺带也让这块状态能被单测覆盖。
 *
 * 生命周期：runDeployTaskCore 开始时 register，结束时（finally）unregister。
 */

export interface RunningInfo {
  taskId: string
  taskName: string
  startedAt: number
  /** 已完成台数（用于显示 3/8） */
  done: number
  total: number
  /** 置 true 后任务会在**下一台开始前**停下 */
  abort: boolean
}

const running = new Map<string, RunningInfo>()

export function registerDeploy(taskId: string, taskName: string, total: number): RunningInfo {
  const info: RunningInfo = { taskId, taskName, startedAt: Date.now(), done: 0, total, abort: false }
  running.set(taskId, info)
  return info
}

export function unregisterDeploy(taskId: string): void {
  running.delete(taskId)
}

/**
 * 把「被引用任务」的 id 也挂到父任务的运行状态上（**同一份 RunningInfo**）：
 *   - 树里它显示「运行中」（共享父任务的进度）；
 *   - 点它的 ■ 停止（`abortDeploy(childId)`）会置同一个 `abort` → 父任务在下一台开始前停（停止传播）；
 *   - 单独再点它运行会被 `isDeployRunning` 挡住（不并发）。
 * 父任务收尾时必须把别名一起 unregister（deployRun 记住 alias 过的 id）。
 */
export function aliasDeploy(taskId: string, info: RunningInfo): void {
  running.set(taskId, info)
}

export function getRunningDeploy(taskId: string): RunningInfo | undefined {
  return running.get(taskId)
}

export function isDeployRunning(taskId: string): boolean {
  return running.has(taskId)
}

export function listRunningDeploys(): RunningInfo[] {
  // 被引用任务（aliasDeploy）和父任务共享同一份 RunningInfo —— 去重，别让总览把一次流水线数成两条
  return [...new Set(running.values())]
}

/** 请求停止；返回 false 表示这个任务没在跑 */
export function abortDeploy(taskId: string): boolean {
  const r = running.get(taskId)
  if (!r) return false
  r.abort = true
  return true
}

/** 仅供测试：清空登记表 */
export function __clearRunningForTest(): void {
  running.clear()
}
