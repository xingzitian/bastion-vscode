/**
 * 纯规划：给定两侧 hash 表 + 上次同步 state，算出要做哪些动作（不碰 I/O）。
 *
 * 语义见契约 §2.2：
 * - upload  （本机→远端，镜像）：本机为准；远端多出的删掉（先备份）；不备份本机。
 * - download（远端→本机，镜像）：远端为准；本机多出的删掉（先备份）；不备份远端。
 * - both    （双向，基于 state）：
 *             · state 里**没有**该 rel（首次/新文件）：仅本机有 → 上传；仅远端有 → 下载；
 *               两边都有且相同 → 一致并记 state；两边都有且不同 → `first-sync` 冲突。
 *               （换新电脑/首次同步时本机是空的，双向会直接把远端文件拉下来；本机有而远端空的直接传上去。）
 *             · state 里**有**该 rel：只把「一边变了」的改动传过去（覆盖前先备份）；
 *               两边都变 / 两边都没变却不同 → `both-changed` 冲突；
 *               一边缺失且另一边 == state → 删除传播（先备份再删 → deletedRemote / deletedLocal）；
 *               一边缺失且另一边 != state → `delete-vs-change` 冲突（删除 vs 修改，保持旧 state）。
 *            冲突一律跳过、两边都不动、state 保持旧值；不自动合并。
 *
 * 计划结果里每个动作带 `backup`（目标侧旧内容是否需要先备份）和 `nextHash`（成功后 state 值）；
 * `nextFiles` 是「假设全部成功」的 state.files，engine 对失败项回退旧值。
 */
import type { SyncConflict, SyncDirection, SyncPlan, SyncPlanAction, SyncStateFile } from './types'

type HashMap = Record<string, string>

function own(map: HashMap | undefined, key: string): string | undefined {
  if (!map || !Object.prototype.hasOwnProperty.call(map, key)) return undefined
  return map[key]
}

function sortedUnion(...maps: Array<HashMap | undefined>): string[] {
  const set = new Set<string>()
  for (const m of maps) {
    if (!m) continue
    for (const k of Object.keys(m)) set.add(k)
  }
  return [...set].sort()
}

export interface PlanCloudSyncOptions {
  localHashes: Record<string, string>
  remoteHashes: Record<string, string>
  stateFiles?: Record<string, string>
  direction: SyncDirection
}

/**
 * 纯函数：不读文件、不联网。`localHashes` / `remoteHashes` / `stateFiles` 都是 `{ rel: sha256 }`。
 * 结果里的 `actions`、`skipped`、`conflicts` 均按 relPath 升序。
 */
export function planCloudSync(opts: PlanCloudSyncOptions): SyncPlan {
  const local: HashMap = opts.localHashes ?? {}
  const remote: HashMap = opts.remoteHashes ?? {}
  const prev: HashMap = opts.stateFiles ?? {}
  const direction: SyncDirection = opts.direction
  if (direction !== 'upload' && direction !== 'download' && direction !== 'both') {
    throw new Error(`未知的同步方向：${String(direction)}`)
  }

  const actions: SyncPlanAction[] = []
  const unchanged: string[] = []
  const skipped: string[] = []
  const conflicts: SyncConflict[] = []
  // 从旧 state 出发：冲突项自然保持旧值；删除/清理时显式 delete；成功项覆盖成新 hash
  const next: HashMap = { ...prev }

  const union = sortedUnion(local, remote, prev)

  const skip = (rel: string): void => {
    skipped.push(rel)
  }
  const conflict = (rel: string, reason: SyncConflict['reason']): void => {
    conflicts.push({ relPath: rel, reason })
    skipped.push(rel)
  }

  for (const rel of union) {
    const lh = own(local, rel)
    const rh = own(remote, rel)
    const sh = own(prev, rel)
    // ── 镜像：本机 → 远端 ───────────────────────────────────────────────
    if (direction === 'upload') {
      if (lh !== undefined) {
        next[rel] = lh
        if (rh === undefined) {
          actions.push({ relPath: rel, op: 'upload', backup: false, nextHash: lh })
        } else if (rh === lh) {
          unchanged.push(rel)
          skip(rel)
        } else {
          actions.push({ relPath: rel, op: 'upload', backup: true, nextHash: lh, prevHash: rh })
        }
      } else {
        delete next[rel]
        if (rh !== undefined) {
          // 远端多出的同步文件：先备份再删
          actions.push({ relPath: rel, op: 'delete-remote', backup: true, nextHash: null, prevHash: rh })
        } else {
          // 只残留在 state 里的陈旧条目：清掉，不产生 I/O
          skip(rel)
        }
      }
      continue
    }

    // ── 镜像：远端 → 本机 ───────────────────────────────────────────────
    if (direction === 'download') {
      if (rh !== undefined) {
        next[rel] = rh
        if (lh === undefined) {
          actions.push({ relPath: rel, op: 'download', backup: false, nextHash: rh })
        } else if (lh === rh) {
          unchanged.push(rel)
          skip(rel)
        } else {
          actions.push({ relPath: rel, op: 'download', backup: true, nextHash: rh, prevHash: lh })
        }
      } else {
        delete next[rel]
        if (lh !== undefined) {
          // 本机多出的同步文件：先备份再删
          actions.push({ relPath: rel, op: 'delete-local', backup: true, nextHash: null, prevHash: lh })
        } else {
          skip(rel)
        }
      }
      continue
    }

    // ── 双向：基于上次同步 state ────────────────────────────────────────
    // 口径（契约 §2.2，2026-12-28 修订）：
    //   * state 里**没有**该 rel（首次/新文件）：单边存在 → 直接上传/下载（目标侧没有旧值，无需备份）；
    //     两边都有且相同 → 一致并记 state；两边都有且不同 → first-sync 冲突。
    //   * state 里**有**该 rel：一边缺失时按删除传播处理 —— 另一边 == state → 先备份再删；
    //     另一边 != state → delete-vs-change 冲突（保持旧 state）。
    //   即：「删除 vs 修改」只适用于 state 有该 rel 的情况；新电脑首次 both 可直接把远端拉下来。
    if (direction !== 'both') {
      throw new Error(`未知的同步方向：${String(direction)}`)
    }

    // 本机缺失的情况（lh === undefined）
    if (lh === undefined) {
      if (rh === undefined) {
        // 两边都不存在：从 state 移除（若在 state 里）→ 两边都删了 / 陈旧 state
        delete next[rel]
        skip(rel)
        continue
      }
      // 本机缺失、远端存在
      if (sh === undefined) {
        // 首次/新文件，仅远端有 → 下载（本机无旧值，不用备份）→ state = remoteHash
        next[rel] = rh
        actions.push({ relPath: rel, op: 'download', backup: false, nextHash: rh })
      } else if (rh === sh) {
        // state 有该 rel：本机删了、远端未变 → 删除远端（先备份）→ deletedRemote
        delete next[rel]
        actions.push({ relPath: rel, op: 'delete-remote', backup: true, nextHash: null, prevHash: rh })
      } else {
        // state 有该 rel：本机缺失但远端改过 → 删除 vs 修改冲突；保持旧 state
        conflict(rel, 'delete-vs-change')
      }
      continue
    }

    // 远端缺失、本机存在
    if (rh === undefined) {
      if (sh === undefined) {
        // 首次/新文件，仅本机有 → 上传（远端无旧值，不用备份）→ state = localHash
        next[rel] = lh
        actions.push({ relPath: rel, op: 'upload', backup: false, nextHash: lh })
      } else if (lh === sh) {
        // state 有该 rel：远端删了、本机未变 → 删除本机（先备份）→ deletedLocal
        delete next[rel]
        actions.push({ relPath: rel, op: 'delete-local', backup: true, nextHash: null, prevHash: lh })
      } else {
        // state 有该 rel：远端缺失但本机改过 → 删除 vs 修改冲突；保持旧 state
        conflict(rel, 'delete-vs-change')
      }
      continue
    }

    // 两边都有（lh、rh 均非 undefined）
    if (lh === rh) {
      // 一致 → 更新 state 为当前 hash（首次/新文件也记入 state）
      next[rel] = lh
      unchanged.push(rel)
      skip(rel)
      continue
    }

    if (sh === undefined) {
      // 首次/新文件：两边都有且不同 → first-sync 冲突（跳过，两边都不动，不写入 state）
      conflict(rel, 'first-sync')
      continue
    }

    const localChanged = lh !== sh
    const remoteChanged = rh !== sh
    if (localChanged && !remoteChanged) {
      // 仅本机变 → 上传（远端旧值先 putBackup）→ state = localHash
      next[rel] = lh
      actions.push({ relPath: rel, op: 'upload', backup: true, nextHash: lh, prevHash: rh })
    } else if (!localChanged && remoteChanged) {
      // 仅远端变 → 下载（本机旧值先 local.backup）→ state = remoteHash
      next[rel] = rh
      actions.push({ relPath: rel, op: 'download', backup: true, nextHash: rh, prevHash: lh })
    } else {
      // 两边都变（或两边都没变却 hash 不同——异常）：冲突，两边都不动，state 保留旧值
      conflict(rel, 'both-changed')
    }
  }

  return { direction, actions, unchanged, skipped, conflicts, nextFiles: next }
}

/** 从完整 state 文件里取某个 target 的 files（没有则空对象）；用于 engine 调用方便利 */
export function filesForTarget(state: SyncStateFile | undefined, targetKey: string): Record<string, string> {
  const t = state?.targets?.[targetKey]
  return t && t.files ? { ...t.files } : {}
}
