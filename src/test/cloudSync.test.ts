// 云同步核心（不联网）：纯规划全分支 / 引擎 + 内存 fake（备份先于覆盖、失败不覆盖、state、errors、中文名、幂等）/
// 设置过滤与解析 / state 解析序列化与 targetKey / 快照导出导入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  SETTINGS_EXCLUDED_KEYS,
  SYNC_BACKUP_DIR,
  SYNC_DEPLOY_DIR,
  SYNC_REMOTE_ROOT,
  SYNC_ROOT_FILES,
  SYNC_SETTINGS_FILE,
  SYNC_TOP_LEVEL_FILES,
  __resetAutoStampForTest,
  exportSnapshot,
  filterSyncableSettings,
  formatStamp,
  nextBackupStamp,
  parseSettingsSnapshot,
  parseSyncState,
  planCloudSync,
  readSnapshot,
  runCloudSync,
  serializeSyncState,
  sha256Hex,
  targetKeyFor,
  type CloudLocal,
  type CloudRemote,
  type SyncResult,
  type SyncStateFile,
  type SyncTargetState
} from '../core/cloudSync'
import { SNAPSHOT_README } from '../core/cloudSync/snapshot'

// ───────────────────────────── 纯规划 planCloudSync ─────────────────────────────

const NO_STATE = {}

test('plan/upload：本机有的上传（远端无→不备份；远端同→跳过；远端不同→先备份），远端多出的备份后删', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'A', 'habits.jsonc': 'B', 'quickCommands.jsonc': 'C' },
    remoteHashes: { 'habits.jsonc': 'B', 'quickCommands.jsonc': 'C-old', 'forwardRules.jsonc': 'R' },
    stateFiles: { 'forwardRules.jsonc': 'R', 'menuHints.jsonc': 'STALE' },
    direction: 'upload'
  })
  assert.equal(plan.direction, 'upload')
  assert.deepEqual(plan.actions, [
    { relPath: 'forwardRules.jsonc', op: 'delete-remote', backup: true, nextHash: null, prevHash: 'R' },
    { relPath: 'profiles.jsonc', op: 'upload', backup: false, nextHash: 'A' },
    { relPath: 'quickCommands.jsonc', op: 'upload', backup: true, nextHash: 'C', prevHash: 'C-old' }
  ])
  assert.deepEqual(plan.unchanged, ['habits.jsonc'])
  assert.deepEqual(plan.conflicts, [])
  // 未改动：一致(habits) + 仅残留 state 的陈旧项(menuHints)
  assert.deepEqual(plan.skipped, ['habits.jsonc', 'menuHints.jsonc'])
  // 镜像后 state = 本机内容；远端多出的/陈旧条目移除
  assert.deepEqual(plan.nextFiles, { 'profiles.jsonc': 'A', 'habits.jsonc': 'B', 'quickCommands.jsonc': 'C' })
})

test('plan/upload：空远端首次 → 全部上传；空本机 → 远端多出的同步文件全部备份后删', () => {
  const first = planCloudSync({
    localHashes: { 'profiles.jsonc': 'A', 'deploy-tasks/中文 任务.jsonc': 'D' },
    remoteHashes: {},
    stateFiles: NO_STATE,
    direction: 'upload'
  })
  assert.deepEqual(
    first.actions.map((a) => [a.relPath, a.op, a.backup]),
    [
      ['deploy-tasks/中文 任务.jsonc', 'upload', false],
      ['profiles.jsonc', 'upload', false]
    ]
  )
  assert.deepEqual(first.nextFiles, { 'profiles.jsonc': 'A', 'deploy-tasks/中文 任务.jsonc': 'D' })

  const wipe = planCloudSync({
    localHashes: {},
    remoteHashes: { 'profiles.jsonc': 'A', 'deploy-tasks/中文 任务.jsonc': 'D' },
    stateFiles: { 'profiles.jsonc': 'A' },
    direction: 'upload'
  })
  assert.deepEqual(
    wipe.actions.map((a) => [a.relPath, a.op, a.backup, a.prevHash]),
    [
      ['deploy-tasks/中文 任务.jsonc', 'delete-remote', true, 'D'],
      ['profiles.jsonc', 'delete-remote', true, 'A']
    ]
  )
  assert.deepEqual(wipe.nextFiles, {})
})

test('plan/upload：幂等（本机==远端）→ 0 动作、state 对齐', () => {
  const plan = planCloudSync({
    localHashes: { 'a': '1' },
    remoteHashes: { 'a': '1' },
    stateFiles: NO_STATE,
    direction: 'upload'
  })
  assert.equal(plan.actions.length, 0)
  assert.deepEqual(plan.unchanged, ['a'])
  assert.deepEqual(plan.skipped, ['a'])
  assert.deepEqual(plan.nextFiles, { a: '1' })
})

test('plan/download：远端有的下载（本机无→不备份；本机同→跳过；本机不同→先备份），本机多出的备份后删', () => {
  const plan = planCloudSync({
    localHashes: { 'habits.jsonc': 'B', 'quickCommands.jsonc': 'C-local', 'forwardRules.jsonc': 'R-local' },
    remoteHashes: { 'profiles.jsonc': 'A', 'habits.jsonc': 'B', 'quickCommands.jsonc': 'C-remote' },
    stateFiles: { 'habits.jsonc': 'B', 'menuHints.jsonc': 'STALE' },
    direction: 'download'
  })
  assert.equal(plan.direction, 'download')
  assert.deepEqual(plan.actions, [
    { relPath: 'forwardRules.jsonc', op: 'delete-local', backup: true, nextHash: null, prevHash: 'R-local' },
    { relPath: 'profiles.jsonc', op: 'download', backup: false, nextHash: 'A' },
    { relPath: 'quickCommands.jsonc', op: 'download', backup: true, nextHash: 'C-remote', prevHash: 'C-local' }
  ])
  assert.deepEqual(plan.unchanged, ['habits.jsonc'])
  assert.deepEqual(plan.skipped, ['habits.jsonc', 'menuHints.jsonc'])
  // 镜像后 state = 远端内容
  assert.deepEqual(plan.nextFiles, {
    'profiles.jsonc': 'A',
    'habits.jsonc': 'B',
    'quickCommands.jsonc': 'C-remote'
  })
})

// ── both：首次（无 state） ────────────────────────────────────────────────

test('plan/both 首次（无 state）：单边文件直接传 —— 仅本机有 → 上传；仅远端有 → 下载（均不备份）；两边相同 → 一致并写 state；两边都有且不同 → 仅 first-sync 冲突', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'L', 'habits.jsonc': 'SAME', 'quickCommands.jsonc': 'L2' },
    remoteHashes: { 'profiles.jsonc': 'R', 'habits.jsonc': 'SAME', 'forwardRules.jsonc': 'R2' },
    stateFiles: NO_STATE,
    direction: 'both'
  })
  // 无 state 的单边文件不是冲突：远端独有 → 下载；本机独有 → 上传（目标侧无旧值，backup=false）
  assert.deepEqual(plan.actions, [
    { relPath: 'forwardRules.jsonc', op: 'download', backup: false, nextHash: 'R2' },
    { relPath: 'quickCommands.jsonc', op: 'upload', backup: false, nextHash: 'L2' }
  ])
  // 只有「两边都有且不同」的首次文件才是 first-sync 冲突
  assert.deepEqual(plan.conflicts, [{ relPath: 'profiles.jsonc', reason: 'first-sync' }])
  assert.deepEqual(plan.unchanged, ['habits.jsonc'])
  assert.deepEqual(plan.skipped, ['habits.jsonc', 'profiles.jsonc'])
  assert.deepEqual(plan.nextFiles, {
    'habits.jsonc': 'SAME',
    'forwardRules.jsonc': 'R2',
    'quickCommands.jsonc': 'L2'
  })
})

test('plan/both 首次：空本机 + 已有远端 → 全部下载（新电脑「双向同步」直接把远端拉下来）；空远端 + 本机有文件 → 全部上传', () => {
  // 新电脑：本机空、远端有 3 个文件、无 state → 全部下载，不备份本机、无冲突
  const pull = planCloudSync({
    localHashes: {},
    remoteHashes: {
      'profiles.jsonc': 'P',
      'settings.json': 'G',
      'deploy-tasks/中文 任务.jsonc': 'T'
    },
    stateFiles: NO_STATE,
    direction: 'both'
  })
  assert.deepEqual(pull.actions, [
    { relPath: 'deploy-tasks/中文 任务.jsonc', op: 'download', backup: false, nextHash: 'T' },
    { relPath: 'profiles.jsonc', op: 'download', backup: false, nextHash: 'P' },
    { relPath: 'settings.json', op: 'download', backup: false, nextHash: 'G' }
  ])
  assert.deepEqual(pull.conflicts, [])
  assert.deepEqual(pull.skipped, [])
  assert.deepEqual(pull.nextFiles, {
    'deploy-tasks/中文 任务.jsonc': 'T',
    'profiles.jsonc': 'P',
    'settings.json': 'G'
  })

  // 本机已有配置、远端还是空的、无 state → 全部上传，不备份远端、无冲突
  const push = planCloudSync({
    localHashes: { 'profiles.jsonc': 'P', 'habits.jsonc': 'H' },
    remoteHashes: {},
    stateFiles: NO_STATE,
    direction: 'both'
  })
  assert.deepEqual(push.actions, [
    { relPath: 'habits.jsonc', op: 'upload', backup: false, nextHash: 'H' },
    { relPath: 'profiles.jsonc', op: 'upload', backup: false, nextHash: 'P' }
  ])
  assert.deepEqual(push.conflicts, [])
  assert.deepEqual(push.nextFiles, { 'profiles.jsonc': 'P', 'habits.jsonc': 'H' })
})

// ── both：基于 state 的正常同步 ─────────────────────────────────────────

test('plan/both：仅本机变 → 上传（远端旧值先备份）；仅远端变 → 下载（本机旧值先备份）', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'L-new', 'habits.jsonc': 'S', 'quickCommands.jsonc': 'S' },
    remoteHashes: { 'profiles.jsonc': 'S', 'habits.jsonc': 'S', 'quickCommands.jsonc': 'R-new' },
    stateFiles: { 'profiles.jsonc': 'S', 'habits.jsonc': 'S', 'quickCommands.jsonc': 'S' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [
    { relPath: 'profiles.jsonc', op: 'upload', backup: true, nextHash: 'L-new', prevHash: 'S' },
    { relPath: 'quickCommands.jsonc', op: 'download', backup: true, nextHash: 'R-new', prevHash: 'S' }
  ])
  assert.deepEqual(plan.unchanged, ['habits.jsonc'])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.skipped, ['habits.jsonc'])
  assert.deepEqual(plan.nextFiles, {
    'profiles.jsonc': 'L-new',
    'habits.jsonc': 'S',
    'quickCommands.jsonc': 'R-new'
  })
})

test('plan/both：两边都变且变成相同内容 → 一致，无冲突，state 更新为新 hash', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'NEW' },
    remoteHashes: { 'profiles.jsonc': 'NEW' },
    stateFiles: { 'profiles.jsonc': 'OLD' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.unchanged, ['profiles.jsonc'])
  assert.deepEqual(plan.nextFiles, { 'profiles.jsonc': 'NEW' })
})

test('plan/both：两边都改且不同 → both-changed 冲突；两边都没改却与 state 不同（异常）→ 也 both-changed；state 保留旧值', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'L-new', 'habits.jsonc': 'L-x' },
    remoteHashes: { 'profiles.jsonc': 'R-new', 'habits.jsonc': 'R-x' },
    stateFiles: { 'profiles.jsonc': 'OLD', 'habits.jsonc': 'OLD' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.conflicts, [
    { relPath: 'habits.jsonc', reason: 'both-changed' },
    { relPath: 'profiles.jsonc', reason: 'both-changed' }
  ])
  assert.deepEqual(plan.skipped, ['habits.jsonc', 'profiles.jsonc'])
  assert.deepEqual(plan.nextFiles, { 'profiles.jsonc': 'OLD', 'habits.jsonc': 'OLD' })
})

test('plan/both：删除传播 —— 本机删且远端==state → 删远端（先备份）；远端删且本机==state → 删本机（先备份）', () => {
  const plan = planCloudSync({
    localHashes: { 'quickCommands.jsonc': 'S' },
    remoteHashes: { 'profiles.jsonc': 'S' },
    stateFiles: { 'profiles.jsonc': 'S', 'habit.jsonc': 'S', 'quickCommands.jsonc': 'S' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [
    { relPath: 'profiles.jsonc', op: 'delete-remote', backup: true, nextHash: null, prevHash: 'S' },
    { relPath: 'quickCommands.jsonc', op: 'delete-local', backup: true, nextHash: null, prevHash: 'S' }
  ])
  assert.deepEqual(plan.conflicts, [])
  // 删除全部成功后：profiles 删远端、habits 两边都没了（只剩 state）、quickCommands 删本机 → state 清空
  assert.deepEqual(plan.nextFiles, {})
})

test('plan/both：删除 vs 修改 → delete-vs-change 冲突，两边不动，state 保留旧值', () => {
  const plan = planCloudSync({
    localHashes: { 'profiles.jsonc': 'L-modified' }, // 远端删了
    remoteHashes: { 'habits.jsonc': 'R-modified' }, // 本机删了
    stateFiles: { 'profiles.jsonc': 'S', 'habits.jsonc': 'S' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.conflicts, [
    { relPath: 'habits.jsonc', reason: 'delete-vs-change' },
    { relPath: 'profiles.jsonc', reason: 'delete-vs-change' }
  ])
  assert.deepEqual(plan.nextFiles, { 'profiles.jsonc': 'S', 'habits.jsonc': 'S' })
})

test('plan/both：两边都删（两边缺失、state 里有）→ 无动作，从 state 移除，不算冲突', () => {
  const plan = planCloudSync({
    localHashes: {},
    remoteHashes: {},
    stateFiles: { 'profiles.jsonc': 'S', 'deploy-tasks/a.jsonc': 'D' },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.unchanged, [])
  assert.deepEqual(plan.skipped, ['deploy-tasks/a.jsonc', 'profiles.jsonc'])
  assert.deepEqual(plan.nextFiles, {})
})

test('plan/both：幂等 —— 与 state 一致时 0 动作、state 不变', () => {
  const state = { 'profiles.jsonc': 'A', 'deploy-tasks/x.jsonc': 'D', 'settings.json': 'G' }
  const plan = planCloudSync({
    localHashes: { ...state },
    remoteHashes: { ...state },
    stateFiles: { ...state },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.unchanged, ['deploy-tasks/x.jsonc', 'profiles.jsonc', 'settings.json'])
  assert.deepEqual(plan.nextFiles, state)
})

test('plan/both：新文件（无 state）单边直接传；两边都有且相同 → 一致并加入 state；两边都有且不同 → first-sync', () => {
  const plan = planCloudSync({
    localHashes: {
      'profiles.jsonc': 'A',
      'deploy-tasks/新任务.jsonc': 'NEW',
      'quickCommands.jsonc': 'Q-NEW',
      'forwardRules.jsonc': 'F-L'
    },
    remoteHashes: {
      'profiles.jsonc': 'A',
      'deploy-tasks/新任务.jsonc': 'NEW',
      'habits.jsonc': 'R-only',
      'forwardRules.jsonc': 'F-R'
    },
    stateFiles: { 'profiles.jsonc': 'A' },
    direction: 'both'
  })
  // 无 state 的新文件：仅远端有 → 下载；仅本机有 → 上传；两边都有且相同 → 一致；两边都有且不同 → first-sync 冲突
  assert.deepEqual(plan.actions, [
    { relPath: 'habits.jsonc', op: 'download', backup: false, nextHash: 'R-only' },
    { relPath: 'quickCommands.jsonc', op: 'upload', backup: false, nextHash: 'Q-NEW' }
  ])
  assert.deepEqual(plan.conflicts, [{ relPath: 'forwardRules.jsonc', reason: 'first-sync' }])
  assert.deepEqual(plan.unchanged, ['deploy-tasks/新任务.jsonc', 'profiles.jsonc'])
  assert.deepEqual(plan.skipped, ['deploy-tasks/新任务.jsonc', 'forwardRules.jsonc', 'profiles.jsonc'])
  assert.deepEqual(plan.nextFiles, {
    'profiles.jsonc': 'A',
    'deploy-tasks/新任务.jsonc': 'NEW',
    'habits.jsonc': 'R-only',
    'quickCommands.jsonc': 'Q-NEW'
  })
})

test('plan/both 混合：state 有的才走删除传播/删除 vs 修改；state 无的新单边文件照常上传/下载（互不影响）', () => {
  const plan = planCloudSync({
    localHashes: {
      'profiles.jsonc': 'L-new', // state 有、仅本机变 → 上传（先备份远端旧值）
      'habits.jsonc': 'H-new', // state 无、仅本机有 → 上传新文件（不备份）
      'quickCommands.jsonc': 'Q-mod', // state 有、远端删了、本机改了 → delete-vs-change
      'dangerRules.jsonc': 'DR' // 两边一致
    },
    remoteHashes: {
      'profiles.jsonc': 'S',
      'forwardRules.jsonc': 'F-new', // state 无、仅远端有 → 下载新文件（不备份）
      'menuHints.jsonc': 'M-mod', // state 有、本机删了、远端改了 → delete-vs-change
      'dangerRules.jsonc': 'DR'
    },
    stateFiles: {
      'profiles.jsonc': 'S',
      'quickCommands.jsonc': 'S',
      'menuHints.jsonc': 'S',
      'dangerRules.jsonc': 'DR'
    },
    direction: 'both'
  })
  assert.deepEqual(plan.actions, [
    { relPath: 'forwardRules.jsonc', op: 'download', backup: false, nextHash: 'F-new' },
    { relPath: 'habits.jsonc', op: 'upload', backup: false, nextHash: 'H-new' },
    { relPath: 'profiles.jsonc', op: 'upload', backup: true, nextHash: 'L-new', prevHash: 'S' }
  ])
  assert.deepEqual(plan.conflicts, [
    { relPath: 'menuHints.jsonc', reason: 'delete-vs-change' },
    { relPath: 'quickCommands.jsonc', reason: 'delete-vs-change' }
  ])
  assert.deepEqual(plan.unchanged, ['dangerRules.jsonc'])
  assert.deepEqual(plan.skipped, ['dangerRules.jsonc', 'menuHints.jsonc', 'quickCommands.jsonc'])
  // 冲突项保持旧 state；新单边文件 / 上传项写入新 hash；未变项保持
  assert.deepEqual(plan.nextFiles, {
    'profiles.jsonc': 'L-new',
    'habits.jsonc': 'H-new',
    'quickCommands.jsonc': 'S',
    'dangerRules.jsonc': 'DR',
    'forwardRules.jsonc': 'F-new',
    'menuHints.jsonc': 'S'
  })
})

test('plan：未知方向抛错', () => {
  assert.throws(
    () => planCloudSync({ localHashes: {}, remoteHashes: {}, direction: 'sideways' as never }),
    /未知的同步方向/
  )
})

// ───────────────────────────── 引擎：内存 fake ─────────────────────────────

type SideName = 'local' | 'remote'

interface FakeSide extends CloudLocal, CloudRemote {
  files: Map<string, Buffer>
  backups: Array<{ relPath: string; data: Buffer; stamp: string }>
  calls: string[]
  failBackup: Set<string>
  failPut: Set<string>
  failDel: Set<string>
  failList: Error | null
}

function makeSide(name: SideName, events: string[], initial: Record<string, string | Buffer> = {}): FakeSide {
  const files = new Map<string, Buffer>()
  for (const [rel, val] of Object.entries(initial)) files.set(rel, Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, 'utf8'))
  const side: FakeSide = {
    files,
    backups: [],
    calls: events,
    failBackup: new Set(),
    failPut: new Set(),
    failDel: new Set(),
    failList: null,
    async list() {
      events.push(`${name}.list`)
      if (side.failList) throw side.failList
      const out: Record<string, Buffer> = {}
      for (const rel of [...files.keys()].sort()) out[rel] = Buffer.from(files.get(rel)!)
      return out
    },
    async put(relPath, data) {
      events.push(`${name}.put:${relPath}`)
      if (side.failPut.has(relPath)) throw new Error(`${name} put 失败：${relPath}`)
      files.set(relPath, Buffer.from(data))
    },
    async del(relPath) {
      events.push(`${name}.del:${relPath}`)
      if (side.failDel.has(relPath)) throw new Error(`${name} del 失败：${relPath}`)
      files.delete(relPath)
    },
    async backup(relPath, data, stamp) {
      events.push(`${name}.backup:${relPath}`)
      if (side.failBackup.has(relPath)) throw new Error(`${name} 备份失败：${relPath}`)
      side.backups.push({ relPath, data: Buffer.from(data), stamp })
    },
    async putBackup(relPath, data, stamp) {
      await side.backup(relPath, data, stamp)
    }
  }
  return side
}

function snapshotOf(side: FakeSide): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rel of [...side.files.keys()].sort()) out[rel] = side.files.get(rel)!.toString('utf8')
  return out
}

const STAMP = '20261228-120000'

test('engine/upload 首次：全部上传，无备份；state 更新；result 字段齐全', async () => {
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'L-profile', 'deploy-tasks/中文 任务.jsonc': 'L-task' })
  const remote = makeSide('remote', events)
  const { result, state } = await runCloudSync({ local, remote, direction: 'upload', stamp: STAMP })

  assert.deepEqual(result.uploaded, ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.deletedLocal, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.errors, [])
  assert.equal(result.backupStamp, STAMP)
  assert.deepEqual(remote.backups, [])
  assert.deepEqual(snapshotOf(remote), { 'deploy-tasks/中文 任务.jsonc': 'L-task', 'profiles.jsonc': 'L-profile' })
  assert.deepEqual(state.files, {
    'deploy-tasks/中文 任务.jsonc': sha256Hex(Buffer.from('L-task')),
    'profiles.jsonc': sha256Hex(Buffer.from('L-profile'))
  })
  assert.ok(state.lastSyncAt > 0)
  // 动作顺序：upload 前不备份；"先 list 本机、再 list 远端"
  assert.deepEqual(events.slice(0, 2), ['local.list', 'remote.list'])
})

test('engine/upload 覆盖：先 remote.putBackup(旧内容) 再 remote.put(新内容)；备份内容/时间戳正确', async () => {
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'NEW' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'OLD' })
  const state: SyncTargetState = { lastSyncAt: 111, files: { 'profiles.jsonc': sha256Hex('OLD') } }
  const { result, state: next } = await runCloudSync({ local, remote, direction: 'upload', state, stamp: STAMP })

  assert.deepEqual(result.uploaded, ['profiles.jsonc'])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(remote.backups, [{ relPath: 'profiles.jsonc', data: Buffer.from('OLD'), stamp: STAMP }])
  // 备份严格先于覆盖
  const iBackup = events.indexOf('remote.backup:profiles.jsonc')
  const iPut = events.indexOf('remote.put:profiles.jsonc')
  assert.ok(iBackup >= 0 && iPut > iBackup, `备份应先于覆盖：${events.join(' → ')}`)
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'NEW' })
  assert.deepEqual(next.files, { 'profiles.jsonc': sha256Hex('NEW') })
  assert.ok(next.lastSyncAt > 0)
})

test('engine/upload 删除远端多出的文件：先 remote.putBackup 再 remote.del；删除后 state 移除', async () => {
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'SAME' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'SAME', 'habits.jsonc': 'REMOTE-ONLY' })
  const state: SyncTargetState = { lastSyncAt: 5, files: { 'habits.jsonc': sha256Hex('REMOTE-ONLY') } }
  const { result, state: next } = await runCloudSync({ local, remote, direction: 'upload', state, stamp: STAMP })

  assert.deepEqual(result.deletedRemote, ['habits.jsonc'])
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.skipped, ['profiles.jsonc'])
  assert.deepEqual(remote.backups, [{ relPath: 'habits.jsonc', data: Buffer.from('REMOTE-ONLY'), stamp: STAMP }])
  const iBackup = events.indexOf('remote.backup:habits.jsonc')
  const iDel = events.indexOf('remote.del:habits.jsonc')
  assert.ok(iBackup >= 0 && iDel > iBackup, `备份应先于删除：${events.join(' → ')}`)
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'SAME' })
  assert.deepEqual(next.files, { 'profiles.jsonc': sha256Hex('SAME') })
})

test('engine/download：覆盖本机先 local.backup（内容=旧本机值）；本机多出的先 local.backup 再 local.del；state 对齐远端', async () => {
  const events: string[] = []
  const local = makeSide('local', events, {
    'profiles.jsonc': 'LOCAL-OLD',
    'habits.jsonc': 'LOCAL-ONLY',
    'deploy-tasks/中文 任务.jsonc': 'LOCAL-TASK'
  })
  const remote = makeSide('remote', events, {
    'profiles.jsonc': 'REMOTE-NEW',
    'deploy-tasks/中文 任务.jsonc': 'REMOTE-TASK'
  })
  const { result, state } = await runCloudSync({ local, remote, direction: 'download', stamp: STAMP })

  assert.deepEqual(result.downloaded, ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc'])
  assert.deepEqual(result.deletedLocal, ['habits.jsonc'])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(snapshotOf(remote), {
    'deploy-tasks/中文 任务.jsonc': 'REMOTE-TASK',
    'profiles.jsonc': 'REMOTE-NEW'
  })
  assert.deepEqual(snapshotOf(local), {
    'deploy-tasks/中文 任务.jsonc': 'REMOTE-TASK',
    'profiles.jsonc': 'REMOTE-NEW'
  })
  // 本机旧值备份：所有被覆盖/删除的本机旧文件（deploy-tasks 旧值、habits、profiles）；不备份远端旧值
  assert.deepEqual(local.backups.map((b) => [b.relPath, b.data.toString('utf8'), b.stamp]), [
    ['deploy-tasks/中文 任务.jsonc', 'LOCAL-TASK', STAMP],
    ['habits.jsonc', 'LOCAL-ONLY', STAMP],
    ['profiles.jsonc', 'LOCAL-OLD', STAMP]
  ])
  assert.deepEqual(remote.backups, [])
  assert.ok(events.indexOf('local.backup:profiles.jsonc') < events.indexOf('local.put:profiles.jsonc'))
  assert.ok(events.indexOf('local.backup:habits.jsonc') < events.indexOf('local.del:habits.jsonc'))
  assert.deepEqual(state.files, {
    'deploy-tasks/中文 任务.jsonc': sha256Hex('REMOTE-TASK'),
    'profiles.jsonc': sha256Hex('REMOTE-NEW')
  })
})

test('engine/both：仅本机变→上传先备份远端；仅远端变→下载先备份本机；冲突不动；state 正确', async () => {
  const events: string[] = []
  const state: SyncTargetState = {
    lastSyncAt: 10,
    files: { 'profiles.jsonc': sha256Hex('S'), 'habits.jsonc': sha256Hex('S'), 'quickCommands.jsonc': sha256Hex('S') }
  }
  const local = makeSide('local', events, {
    'profiles.jsonc': 'L-NEW',
    'habits.jsonc': 'S',
    'quickCommands.jsonc': 'S'
  })
  const remote = makeSide('remote', events, {
    'profiles.jsonc': 'S',
    'habits.jsonc': 'R-NEW',
    'quickCommands.jsonc': 'S'
  })
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })

  assert.deepEqual(result.uploaded, ['profiles.jsonc'])
  assert.deepEqual(result.downloaded, ['habits.jsonc'])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.skipped, ['quickCommands.jsonc'])
  assert.deepEqual(remote.backups.map((b) => [b.relPath, b.data.toString()]), [['profiles.jsonc', 'S']])
  assert.deepEqual(local.backups.map((b) => [b.relPath, b.data.toString()]), [['habits.jsonc', 'S']])
  assert.deepEqual(snapshotOf(local), { 'profiles.jsonc': 'L-NEW', 'habits.jsonc': 'R-NEW', 'quickCommands.jsonc': 'S' })
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'L-NEW', 'habits.jsonc': 'R-NEW', 'quickCommands.jsonc': 'S' })
  assert.deepEqual(next.files, {
    'profiles.jsonc': sha256Hex('L-NEW'),
    'habits.jsonc': sha256Hex('R-NEW'),
    'quickCommands.jsonc': sha256Hex('S')
  })
})

test('engine/both：冲突（both-changed / first-sync / delete-vs-change）→ 两边都不动、不备份、state 保持旧值', async () => {
  const events: string[] = []
  const state: SyncTargetState = {
    lastSyncAt: 77,
    files: {
      'profiles.jsonc': sha256Hex('OLD'),
      'habits.jsonc': sha256Hex('OLD'),
      'quickCommands.jsonc': sha256Hex('OLD'),
      'menuHints.jsonc': sha256Hex('SAME')
    }
  }
  const local = makeSide('local', events, {
    'profiles.jsonc': 'L-CHANGED', // 两边都改 → both-changed
    'quickCommands.jsonc': 'L-CHANGED', // 本机改、远端删 → delete-vs-change
    'forwardRules.jsonc': 'L-X', // 无 state、两边都有且不同 → first-sync
    'menuHints.jsonc': 'SAME' // 未变 → 一致
  })
  const remote = makeSide('remote', events, {
    'profiles.jsonc': 'R-CHANGED',
    'habits.jsonc': 'R-CHANGED', // 本机删、远端改 → delete-vs-change
    'forwardRules.jsonc': 'R-X',
    'menuHints.jsonc': 'SAME'
  })
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })

  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.deletedLocal, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(
    result.conflicts.map((c) => [c.relPath, c.reason]),
    [
      ['forwardRules.jsonc', 'first-sync'],
      ['habits.jsonc', 'delete-vs-change'],
      ['profiles.jsonc', 'both-changed'],
      ['quickCommands.jsonc', 'delete-vs-change']
    ]
  )
  assert.deepEqual(result.skipped, ['forwardRules.jsonc', 'habits.jsonc', 'menuHints.jsonc', 'profiles.jsonc', 'quickCommands.jsonc'])
  assert.deepEqual(local.backups, [])
  assert.deepEqual(remote.backups, [])
  // 两边内容原封不动
  assert.deepEqual(snapshotOf(local), {
    'profiles.jsonc': 'L-CHANGED',
    'quickCommands.jsonc': 'L-CHANGED',
    'forwardRules.jsonc': 'L-X',
    'menuHints.jsonc': 'SAME'
  })
  assert.deepEqual(snapshotOf(remote), {
    'profiles.jsonc': 'R-CHANGED',
    'habits.jsonc': 'R-CHANGED',
    'forwardRules.jsonc': 'R-X',
    'menuHints.jsonc': 'SAME'
  })
  // 冲突项保持旧 state；first-sync（forwardRules）没有旧 state 就不写入；未变项保持
  assert.deepEqual(next.files, {
    'profiles.jsonc': sha256Hex('OLD'),
    'habits.jsonc': sha256Hex('OLD'),
    'quickCommands.jsonc': sha256Hex('OLD'),
    'menuHints.jsonc': sha256Hex('SAME')
  })
  assert.equal('forwardRules.jsonc' in next.files, false)
  assert.equal(next.lastSyncAt > state.lastSyncAt, true, '仅冲突（无 errors）也算这轮完整跑完，lastSyncAt 更新')
})

test('engine/both：两边都改为相同内容 → 无操作、无冲突、state 更新为新 hash', async () => {
  const events: string[] = []
  const state: SyncTargetState = { lastSyncAt: 1, files: { 'profiles.jsonc': sha256Hex('OLD') } }
  const local = makeSide('local', events, { 'profiles.jsonc': 'SAME-NEW' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'SAME-NEW' })
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.skipped, ['profiles.jsonc'])
  assert.deepEqual(local.backups, [])
  assert.deepEqual(remote.backups, [])
  assert.deepEqual(next.files, { 'profiles.jsonc': sha256Hex('SAME-NEW') })
})

test('engine/both：删除传播（远端删 → 本机删；本机删 → 远端删），先备份，state 移除', async () => {
  const events: string[] = []
  const state: SyncTargetState = {
    lastSyncAt: 2,
    files: { 'profiles.jsonc': sha256Hex('P'), 'habits.jsonc': sha256Hex('H'), 'quickCommands.jsonc': sha256Hex('Q') }
  }
  // 本机删了 quickCommands → 删远端；远端删了 habits → 删本机；profiles 未变
  const local = makeSide('local', events, { 'profiles.jsonc': 'P', 'habits.jsonc': 'H' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'P', 'quickCommands.jsonc': 'Q' })
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })

  assert.deepEqual(result.deletedRemote, ['quickCommands.jsonc'])
  assert.deepEqual(result.deletedLocal, ['habits.jsonc'])
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.skipped, ['profiles.jsonc'])
  assert.deepEqual(remote.backups.map((b) => [b.relPath, b.data.toString()]), [['quickCommands.jsonc', 'Q']])
  assert.deepEqual(local.backups.map((b) => [b.relPath, b.data.toString()]), [['habits.jsonc', 'H']])
  assert.ok(events.indexOf('remote.backup:quickCommands.jsonc') < events.indexOf('remote.del:quickCommands.jsonc'))
  assert.ok(events.indexOf('local.backup:habits.jsonc') < events.indexOf('local.del:habits.jsonc'))
  assert.deepEqual(snapshotOf(local), { 'profiles.jsonc': 'P' })
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'P' })
  assert.deepEqual(next.files, { 'profiles.jsonc': sha256Hex('P') })
})

test('engine/both：两边都删 → state 移除，无动作无冲突', async () => {
  const events: string[] = []
  const state: SyncTargetState = { lastSyncAt: 3, files: { 'profiles.jsonc': sha256Hex('P') } }
  const local = makeSide('local', events)
  const remote = makeSide('remote', events)
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.deletedLocal, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.skipped, ['profiles.jsonc'])
  assert.deepEqual(next.files, {})
})

test('engine/both：首次（无 state）本机有、远端空 → 直接上传全部；之后幂等 —— 重复跑无变更时 0 操作、state.files 不变', async () => {
  const events: string[] = []
  const local = makeSide('local', events, {
    'profiles.jsonc': 'P',
    'settings.json': '{"bastion.debugLevel":"vv"}',
    'deploy-tasks/中文 任务.jsonc': 'T'
  })
  const remote = makeSide('remote', events)

  // 首次 both（无 state）：单边文件不是冲突 → 全部上传（目标侧无旧值，不备份）
  const first = await runCloudSync({ local, remote, direction: 'both', stamp: STAMP })
  assert.deepEqual(first.result.conflicts, [])
  assert.deepEqual(first.result.errors, [])
  assert.deepEqual(first.result.uploaded, ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc', 'settings.json'])
  assert.deepEqual(first.result.downloaded, [])
  assert.deepEqual(first.result.skipped, [])
  assert.deepEqual(remote.backups, [])
  assert.deepEqual(Object.keys(first.state.files).sort(), ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc', 'settings.json'])
  events.length = 0

  // 第二次 both（带 state）：两边一致 → 0 操作、state.files 不变、不产生备份
  const before = JSON.stringify(first.state.files)
  const second = await runCloudSync({ local, remote, state: first.state, direction: 'both', stamp: STAMP })
  assert.deepEqual(second.result.uploaded, [])
  assert.deepEqual(second.result.downloaded, [])
  assert.deepEqual(second.result.deletedLocal, [])
  assert.deepEqual(second.result.deletedRemote, [])
  assert.deepEqual(second.result.conflicts, [])
  assert.deepEqual(second.result.errors, [])
  assert.equal(JSON.stringify(second.state.files), before)
  assert.deepEqual(events, ['local.list', 'remote.list'])
})

test('engine/both 首次（无 state）：空本机 + 已有远端 → 全部下载（不备份本机、无冲突、state 写入）；再跑幂等', async () => {
  const events: string[] = []
  const remote = makeSide('remote', events, {
    'profiles.jsonc': 'REMOTE-P',
    'deploy-tasks/中文 任务.jsonc': 'REMOTE-T',
    'settings.json': '{"bastion.debugLevel":"vv"}'
  })
  const local = makeSide('local', events)
  const { result, state } = await runCloudSync({ local, remote, direction: 'both', stamp: STAMP })

  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.downloaded, ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc', 'settings.json'])
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.deletedLocal, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(local.backups, [], '首次下载：本机没有旧值，不应备份')
  assert.deepEqual(remote.backups, [])
  assert.deepEqual(snapshotOf(local), {
    'deploy-tasks/中文 任务.jsonc': 'REMOTE-T',
    'profiles.jsonc': 'REMOTE-P',
    'settings.json': '{"bastion.debugLevel":"vv"}'
  })
  assert.deepEqual(state.files, {
    'deploy-tasks/中文 任务.jsonc': sha256Hex('REMOTE-T'),
    'profiles.jsonc': sha256Hex('REMOTE-P'),
    'settings.json': sha256Hex('{"bastion.debugLevel":"vv"}')
  })
  assert.ok(state.lastSyncAt > 0)

  // 带 state 再跑：两边一致 → 幂等 0 操作
  events.length = 0
  const again = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })
  assert.deepEqual(again.result.uploaded, [])
  assert.deepEqual(again.result.downloaded, [])
  assert.deepEqual(again.result.conflicts, [])
  assert.deepEqual(again.result.errors, [])
  assert.deepEqual(again.result.skipped, ['deploy-tasks/中文 任务.jsonc', 'profiles.jsonc', 'settings.json'])
  assert.deepEqual(again.state.files, state.files)
  assert.deepEqual(events, ['local.list', 'remote.list'])
})

test('engine/both 首次（无 state）：本机有 + 远端空 → 全部上传；两边都有且不同（新文件）→ 仅 first-sync 冲突（两边不动、不备份、不写该项 state）', async () => {
  // 1) 本机有、远端空、无 state → 全部上传（远端无旧值，不备份）
  const events: string[] = []
  const local = makeSide('local', events, {
    'profiles.jsonc': 'L-P',
    'habits.jsonc': 'L-H',
    'deploy-tasks/新任务.jsonc': 'L-T'
  })
  const remote = makeSide('remote', events)
  const { result, state } = await runCloudSync({ local, remote, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.uploaded, ['deploy-tasks/新任务.jsonc', 'habits.jsonc', 'profiles.jsonc'])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(remote.backups, [])
  assert.deepEqual(snapshotOf(remote), snapshotOf(local))
  assert.deepEqual(state.files, {
    'profiles.jsonc': sha256Hex('L-P'),
    'habits.jsonc': sha256Hex('L-H'),
    'deploy-tasks/新任务.jsonc': sha256Hex('L-T')
  })

  // 2) 两边都有且不同（无 state）→ 只有这种才是 first-sync 冲突；两边都不动、不备份、不写该项 state
  const e2: string[] = []
  const local2 = makeSide('local', e2, { 'profiles.jsonc': 'LOCAL-V', 'habits.jsonc': 'SAME' })
  const remote2 = makeSide('remote', e2, { 'profiles.jsonc': 'REMOTE-V', 'habits.jsonc': 'SAME' })
  const r2 = await runCloudSync({ local: local2, remote: remote2, direction: 'both', stamp: STAMP })
  assert.deepEqual(r2.result.conflicts, [{ relPath: 'profiles.jsonc', reason: 'first-sync' }])
  assert.deepEqual(r2.result.uploaded, [])
  assert.deepEqual(r2.result.downloaded, [])
  assert.deepEqual(r2.result.errors, [])
  assert.deepEqual(r2.result.skipped, ['habits.jsonc', 'profiles.jsonc'])
  assert.deepEqual(local2.backups, [])
  assert.deepEqual(remote2.backups, [])
  assert.deepEqual(snapshotOf(local2), { 'profiles.jsonc': 'LOCAL-V', 'habits.jsonc': 'SAME' })
  assert.deepEqual(snapshotOf(remote2), { 'profiles.jsonc': 'REMOTE-V', 'habits.jsonc': 'SAME' })
  // 一致项进 state；first-sync 冲突项不写入
  assert.deepEqual(r2.state.files, { 'habits.jsonc': sha256Hex('SAME') })
})

test('engine：备份失败 → 不覆盖/不删除该项、记 errors、回退旧 state、继续其它文件', async () => {
  const events: string[] = []
  const oldHash = sha256Hex('REMOTE-OLD')
  const state: SyncTargetState = { lastSyncAt: 42, files: { 'profiles.jsonc': oldHash } }
  // upload 镜像：profiles 远端已有旧值（要备份后覆盖，但备份失败）；habits 远端多出（备份失败不删）；quickCommands 正常上传
  const local = makeSide('local', events, { 'profiles.jsonc': 'LOCAL-NEW', 'quickCommands.jsonc': 'NEW-FILE' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'REMOTE-OLD', 'habits.jsonc': 'REMOTE-EXTRA' })
  remote.failBackup.add('profiles.jsonc')
  remote.failBackup.add('habits.jsonc')

  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'upload', stamp: STAMP })

  assert.deepEqual(result.errors.map((e) => e.relPath), ['habits.jsonc', 'profiles.jsonc'])
  assert.match(result.errors[0].message, /备份失败/)
  assert.match(result.errors[1].message, /备份失败/)
  assert.deepEqual(result.uploaded, ['quickCommands.jsonc'])
  assert.deepEqual(result.deletedRemote, [])
  // 备份失败的项：远端保持旧值，没被覆盖/删除
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'REMOTE-OLD', 'habits.jsonc': 'REMOTE-EXTRA', 'quickCommands.jsonc': 'NEW-FILE' })
  assert.ok(!events.includes('remote.put:profiles.jsonc'), '备份失败后不应调用 remote.put')
  assert.ok(!events.includes('remote.del:habits.jsonc'), '备份失败后不应调用 remote.del')
  // state：失败项回退旧值（habits 旧 state 没有 → 不写入）；成功项更新
  assert.deepEqual(next.files, { 'profiles.jsonc': oldHash, 'quickCommands.jsonc': sha256Hex('NEW-FILE') })
  // 有 errors → lastSyncAt 保持旧值
  assert.equal(next.lastSyncAt, 42)
})

test('engine/download：本机备份失败 → 不覆盖/不删除本机，记 errors；成功项照常', async () => {
  const events: string[] = []
  const state: SyncTargetState = { lastSyncAt: 9, files: { 'habits.jsonc': sha256Hex('LOCAL-OLD') } }
  const local = makeSide('local', events, { 'habits.jsonc': 'LOCAL-OLD', 'quickCommands.jsonc': 'LOCAL-ONLY' })
  local.failBackup.add('habits.jsonc')
  local.failBackup.add('quickCommands.jsonc')
  const remote = makeSide('remote', events, { 'habits.jsonc': 'REMOTE-NEW', 'profiles.jsonc': 'REMOTE-P' })

  const { result, state: next } = await runCloudSync({ local, remote, direction: 'download', state, stamp: STAMP })

  assert.deepEqual(result.downloaded, ['profiles.jsonc'])
  assert.deepEqual(result.deletedLocal, [])
  assert.deepEqual(result.errors.map((e) => e.relPath).sort(), ['habits.jsonc', 'quickCommands.jsonc'])
  assert.ok(!events.includes('local.put:habits.jsonc'))
  assert.ok(!events.includes('local.del:quickCommands.jsonc'))
  assert.deepEqual(snapshotOf(local), { 'habits.jsonc': 'LOCAL-OLD', 'quickCommands.jsonc': 'LOCAL-ONLY', 'profiles.jsonc': 'REMOTE-P' })
  assert.deepEqual(next.files, {
    'habits.jsonc': sha256Hex('LOCAL-OLD'),
    'profiles.jsonc': sha256Hex('REMOTE-P')
  })
  assert.equal(next.lastSyncAt, 9)

  // 再确认失败项在 download 镜像下 state 回退：quickCommands 旧 state 没有 → 不写入
  assert.equal('quickCommands.jsonc' in next.files, false)
})

test('engine/both：写入失败（备份成功、put 失败）→ 记 errors、state 回退旧值、旧内容仍被备份', async () => {
  const events: string[] = []
  const state: SyncTargetState = { lastSyncAt: 21, files: { 'profiles.jsonc': sha256Hex('S') } }
  const local = makeSide('local', events, { 'profiles.jsonc': 'L-NEW' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'S' })
  remote.failPut.add('profiles.jsonc')
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.errors.map((e) => e.relPath), ['profiles.jsonc'])
  assert.match(result.errors[0].message, /put 失败/)
  assert.deepEqual(remote.backups.map((b) => [b.relPath, b.data.toString()]), [['profiles.jsonc', 'S']])
  assert.deepEqual(snapshotOf(remote), { 'profiles.jsonc': 'S' })
  assert.deepEqual(next.files, state.files)
  assert.equal(next.lastSyncAt, 21)
})

test('engine：删除失败 → 记 errors、state 回退旧值（下次仍会重试）', async () => {
  const events: string[] = []
  const state: SyncTargetState = { lastSyncAt: 31, files: { 'habits.jsonc': sha256Hex('H') } }
  const local = makeSide('local', events)
  const remote = makeSide('remote', events, { 'habits.jsonc': 'H' })
  remote.failDel.add('habits.jsonc')
  const { result, state: next } = await runCloudSync({ local, remote, state, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.errors.map((e) => e.relPath), ['habits.jsonc'])
  assert.deepEqual(remote.backups.map((b) => [b.relPath, b.data.toString()]), [['habits.jsonc', 'H']])
  assert.deepEqual(snapshotOf(remote), { 'habits.jsonc': 'H' })
  assert.deepEqual(next.files, state.files)
  assert.equal(next.lastSyncAt, 31)
})

test('engine：list 失败（认证/网络）向上抛可读错误；不会开始写', async () => {
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'P' })
  const remote = makeSide('remote', events)
  remote.failList = new Error('WebDAV 认证失败（HTTP 401）：请检查用户名和密码')
  await assert.rejects(() => runCloudSync({ local, remote, direction: 'upload', stamp: STAMP }), /HTTP 401/)
  assert.deepEqual(events, ['local.list', 'remote.list'])

  const events2: string[] = []
  const local2 = makeSide('local', events2)
  local2.failList = new Error('本机读失败')
  await assert.rejects(() => runCloudSync({ local: local2, remote: makeSide('remote', events2), direction: 'both', stamp: STAMP }), /本机读失败/)
  assert.deepEqual(events2, ['local.list'])
})

test('engine：只处理白名单文件 —— local/remote list 里混入的非同步文件被忽略（不上传/不下载/不删除）', async () => {
  const events: string[] = []
  const local = makeSide('local', events, {
    'profiles.jsonc': 'P',
    'deploy-tasks/中文 任务.jsonc': 'T',
    'credentials.json': '{"secret":"nope"}',
    'transferHistory.jsonc': '[]',
    'deploy-tasks/sub/nested.jsonc': 'NESTED',
    'deploy-tasks/notes.txt': 'TXT'
  })
  const remote = makeSide('remote', events, {
    'profiles.jsonc': 'P',
    'deploy-tasks/中文 任务.jsonc': 'T',
    'backup/20260101-000000/profiles.jsonc': 'OLD',
    'credentials.json': '{"secret":"nope-remote"}',
    'deploy-tasks/sub/nested.jsonc': 'NESTED-REMOTE'
  })
  const { result, state } = await runCloudSync({ local, remote, direction: 'both', stamp: STAMP })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(result.deletedRemote, [])
  assert.deepEqual(result.errors, [])
  // 非白名单文件原样留在原地，既没上传也没被删
  assert.equal(local.files.has('credentials.json'), true)
  assert.equal(local.files.has('transferHistory.jsonc'), true)
  assert.equal(local.files.has('deploy-tasks/sub/nested.jsonc'), true)
  assert.equal(remote.files.has('backup/20260101-000000/profiles.jsonc'), true)
  assert.equal(remote.files.has('credentials.json'), true)
  assert.equal(remote.files.has('deploy-tasks/sub/nested.jsonc'), true)
  assert.equal(local.files.has('deploy-tasks/notes.txt'), true)
  // state 只记白名单文件
  assert.deepEqual(state.files, {
    'deploy-tasks/中文 任务.jsonc': sha256Hex('T'),
    'profiles.jsonc': sha256Hex('P')
  })
})

test('engine：中文 / 空格 / 特殊字符文件名与 settings.json 原样透传（字节级一致）', async () => {
  const events: string[] = []
  const taskBuf = Buffer.from('{\n  // 中文注释 & 保留缩进\n  "name": "任务 一"\n}\n', 'utf8')
  const settingsBuf = Buffer.from('{\n  "bastion.debugLevel": "vv",\n  "bastion.terminalLocation": "panel"\n}\n', 'utf8')
  const local = makeSide('local', events, {
    'deploy-tasks/中文 任务 (1).jsonc': taskBuf,
    'deploy-tasks/emoji-🚀.json': Buffer.from('{}', 'utf8'),
    'settings.json': settingsBuf,
    'profiles.jsonc': Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a]) // 带 BOM + 原样字节
  })
  const remote = makeSide('remote', events)
  const first = await runCloudSync({ local, remote, direction: 'upload', stamp: STAMP })
  assert.deepEqual(first.result.errors, [])
  assert.equal(remote.files.get('deploy-tasks/中文 任务 (1).jsonc')!.equals(taskBuf), true)
  assert.equal(remote.files.get('deploy-tasks/emoji-🚀.json')!.equals(Buffer.from('{}')), true)
  assert.equal(remote.files.get('settings.json')!.equals(settingsBuf), true)
  assert.equal(remote.files.get('profiles.jsonc')!.equals(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a])), true)

  // 另一台机器下载（download 镜像）→ 字节级一致
  const events2: string[] = []
  const localB = makeSide('local', events2)
  const remoteB = makeSide('remote', events2)
  for (const [k, v] of remote.files) remoteB.files.set(k, Buffer.from(v))
  const down = await runCloudSync({ local: localB, remote: remoteB, direction: 'download', stamp: '20261228-120001' })
  assert.deepEqual(down.result.errors, [])
  assert.equal(localB.files.get('deploy-tasks/中文 任务 (1).jsonc')!.equals(taskBuf), true)
  assert.equal(localB.files.get('settings.json')!.equals(settingsBuf), true)
})

test('engine：双机流转（A 上传 → 新电脑 B 首次「双向同步」直接拉下来 → 各改一处 → 双向同步 → 两边一致、无冲突）', async () => {
  // 用两个 fake 世界模拟 A、B 两台机器各自的 local + 共享远端
  const eventsA: string[] = []
  const eventsB: string[] = []
  const localA = makeSide('local', eventsA, {
    'profiles.jsonc': 'P',
    'habits.jsonc': 'H',
    'deploy-tasks/中文 任务.jsonc': 'T',
    'settings.json': '{"bastion.debugLevel":"vv"}'
  })
  // 共享远端（A 的 remote 与 B 的 remote 指向同一份存储）
  const sharedRemote: FakeSide = makeSide('remote', [])
  const remoteForB: CloudRemote = {
    list: () => sharedRemote.list(),
    put: (r, d) => sharedRemote.put(r, d),
    del: (r) => sharedRemote.del(r),
    putBackup: (r, d, s) => sharedRemote.putBackup(r, d, s)
  }
  // A 上传
  const up = await runCloudSync({ local: localA, remote: sharedRemote, direction: 'upload', stamp: STAMP })
  assert.deepEqual(up.result.errors, [])
  assert.equal(up.result.uploaded.length, 4)

  // B 是新电脑（本机空、无 state）：直接点「双向同步」→ 把远端 4 个文件全部拉下来（不备份、无冲突）
  const localB = makeSide('local', eventsB)
  const down = await runCloudSync({ local: localB, remote: remoteForB, direction: 'both', stamp: STAMP })
  assert.deepEqual(down.result.errors, [])
  assert.deepEqual(down.result.conflicts, [])
  assert.deepEqual(down.result.uploaded, [])
  assert.deepEqual(down.result.deletedLocal, [])
  assert.deepEqual(down.result.deletedRemote, [])
  assert.deepEqual(down.result.downloaded, [
    'deploy-tasks/中文 任务.jsonc',
    'habits.jsonc',
    'profiles.jsonc',
    'settings.json'
  ])
  assert.deepEqual(localB.backups, [])
  assert.deepEqual(snapshotOf(localB), snapshotOf(localA))
  assert.deepEqual(down.state.files, up.state.files)

  // B 改 settings.json（两侧都已存在），A 改 habits.jsonc
  localB.files.set('settings.json', Buffer.from('{"bastion.debugLevel":"vvv"}'))
  localA.files.set('habits.jsonc', Buffer.from('A-CHANGED'))

  // 改动的机器先双向：B 上传 settings；A 双向时下载 settings、上传 habits；B 再双向时下载 habits
  const bothB1 = await runCloudSync({ local: localB, remote: remoteForB, state: down.state, direction: 'both', stamp: '20261228-120002' })
  assert.deepEqual(bothB1.result.conflicts, [])
  assert.deepEqual(bothB1.result.uploaded, ['settings.json'])
  assert.deepEqual(bothB1.result.downloaded, [])

  const bothA = await runCloudSync({ local: localA, remote: sharedRemote, state: up.state, direction: 'both', stamp: '20261228-120003' })
  assert.deepEqual(bothA.result.conflicts, [])
  assert.deepEqual(bothA.result.uploaded, ['habits.jsonc'])
  assert.deepEqual(bothA.result.downloaded, ['settings.json'])
  assert.equal(localA.files.get('settings.json')!.toString(), '{"bastion.debugLevel":"vvv"}')

  const bothB2 = await runCloudSync({ local: localB, remote: remoteForB, state: bothB1.state, direction: 'both', stamp: '20261228-120004' })
  assert.deepEqual(bothB2.result.conflicts, [])
  assert.deepEqual(bothB2.result.downloaded, ['habits.jsonc'])
  assert.deepEqual(bothB2.result.uploaded, [])
  assert.equal(localB.files.get('habits.jsonc')!.toString(), 'A-CHANGED')
  assert.deepEqual(snapshotOf(localA), snapshotOf(localB))
  assert.deepEqual(snapshotOf(sharedRemote), snapshotOf(localA))
  assert.deepEqual(bothA.state.files, bothB2.state.files)
})

test('engine：onProgress 回调收到动作文案；回调抛错不影响同步', async () => {
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'P' })
  const remote = makeSide('remote', events)
  const msgs: string[] = []
  const { result } = await runCloudSync({
    local,
    remote,
    direction: 'upload',
    stamp: STAMP,
    onProgress: (m) => {
      msgs.push(m)
      if (m.includes('上传')) throw new Error('progress boom')
    }
  })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.uploaded, ['profiles.jsonc'])
  assert.ok(msgs.some((m) => m.includes('profiles.jsonc')))
})

test('engine：不传 stamp 自动生成 YYYYMMDD-HHmmss；同秒重复自动 -2；显式 stamp 原样使用', async () => {
  __resetAutoStampForTest()
  const events: string[] = []
  const local = makeSide('local', events, { 'profiles.jsonc': 'P' })
  const remote = makeSide('remote', events, { 'profiles.jsonc': 'OLD' })
  const r1 = await runCloudSync({ local, remote, direction: 'upload' })
  assert.match(r1.result.backupStamp, /^\d{8}-\d{6}(-\d+)?$/)
  assert.equal(remote.backups[0].stamp, r1.result.backupStamp)

  // 同一秒内再跑一次：自动 stamp 应不同（-2/-3…）
  const r2 = await runCloudSync({ local, remote, direction: 'upload' })
  assert.notEqual(r2.result.backupStamp, r1.result.backupStamp)
  assert.match(r2.result.backupStamp, /^\d{8}-\d{6}(-\d+)?$/)

  // 显式传入：原样使用（连续两次显式同一个也原样用，调用方负责）
  const explicit = '20260102-030405'
  const r3 = await runCloudSync({ local, remote, direction: 'upload', stamp: explicit })
  assert.equal(r3.result.backupStamp, explicit)
  const r4 = await runCloudSync({ local, remote, direction: 'upload', stamp: explicit })
  assert.equal(r4.result.backupStamp, explicit)

  // 直接测 nextBackupStamp 同秒去重（固定时间）
  __resetAutoStampForTest()
  const fixed = new Date(2026, 11, 28, 15, 4, 5)
  assert.equal(formatStamp(fixed), '20261228-150405')
  assert.equal(nextBackupStamp(undefined, fixed), '20261228-150405')
  assert.equal(nextBackupStamp(undefined, fixed), '20261228-150405-2')
  assert.equal(nextBackupStamp(undefined, fixed), '20261228-150405-3')
  assert.equal(nextBackupStamp('custom-stamp'), 'custom-stamp')
  assert.throws(() => nextBackupStamp('../evil'), /时间戳不合法/)
  __resetAutoStampForTest()
})

// ───────────────────────────── 设置 ─────────────────────────────

test('filterSyncableSettings：只留 bastion.*、排除 4 键、值原样（含数组/对象/布尔/数字/空串）、丢弃 undefined', () => {
  assert.deepEqual([...SETTINGS_EXCLUDED_KEYS].sort(), [
    'bastion.downloadDir',
    'bastion.mcpPort',
    'bastion.proxy',
    'bastion.sshConfigPath'
  ])
  const input: Record<string, unknown> = {
    'bastion.debugLevel': 'vv',
    'bastion.terminalLocation': 'panel',
    'bastion.tailLines': 80,
    'bastion.verboseLog': false,
    'bastion.passwordPromptPatterns': ['a', 'b'],
    'bastion.inputPromptRules': [{ pattern: 'x', hint: 'y' }],
    'bastion.downloadDir': '/tmp/downloads',
    'bastion.proxy': 'socks5://127.0.0.1:7890',
    'bastion.sshConfigPath': '~/.ssh/config',
    'bastion.mcpPort': 39311,
    'editor.fontSize': 14,
    'workbench.colorTheme': 'Dark+',
    'notbastion.foo': 'x',
    'bastion': 'no-dot'
  }
  const out = filterSyncableSettings(input)
  assert.deepEqual(out, {
    'bastion.debugLevel': 'vv',
    'bastion.terminalLocation': 'panel',
    'bastion.tailLines': 80,
    'bastion.verboseLog': false,
    'bastion.passwordPromptPatterns': ['a', 'b'],
    'bastion.inputPromptRules': [{ pattern: 'x', hint: 'y' }]
  })
  assert.notEqual(out, input, '应返回新对象')
  assert.deepEqual(out['bastion.passwordPromptPatterns'], ['a', 'b'])
  // 入参不被修改
  assert.equal('bastion.downloadDir' in input, true)
  // undefined 值丢弃；非对象入参宽松返回 {}
  assert.deepEqual(filterSyncableSettings({ 'bastion.a': undefined, 'bastion.b': 'ok' }), { 'bastion.b': 'ok' })
  assert.deepEqual(filterSyncableSettings(null as never), {})
})

test('parseSettingsSnapshot：有效 JSON（Buffer/string/BOM）→ 只含可同步项；坏 JSON / 非对象 → ok:false + 可读 error', () => {
  const raw = JSON.stringify({
    'bastion.debugLevel': 'vv',
    'bastion.downloadDir': '/x',
    'bastion.proxy': 'p',
    'bastion.sshConfigPath': 's',
    'bastion.mcpPort': 1,
    'editor.tabSize': 2,
    'bastion.terminalLocation': 'editor'
  })
  const fromString = parseSettingsSnapshot(raw)
  assert.equal(fromString.ok, true)
  assert.deepEqual(fromString.ok && fromString.settings, { 'bastion.debugLevel': 'vv', 'bastion.terminalLocation': 'editor' })

  const fromBuf = parseSettingsSnapshot(Buffer.from('\ufeff' + raw + '\n', 'utf8'))
  assert.equal(fromBuf.ok, true)
  assert.deepEqual(fromBuf.ok && fromBuf.settings, { 'bastion.debugLevel': 'vv', 'bastion.terminalLocation': 'editor' })

  assert.deepEqual(parseSettingsSnapshot('{}'), { ok: true, settings: {} })
  assert.deepEqual(parseSettingsSnapshot('{"foo":1,"bastion.downloadDir":"x"}'), { ok: true, settings: {} })

  for (const bad of ['{ not json', '', '   ', '[]', 'null', '"str"', '42', 'true']) {
    const r = parseSettingsSnapshot(bad)
    assert.equal(r.ok, false, `应解析失败：${JSON.stringify(bad)}`)
    assert.ok(!r.ok && typeof r.error === 'string' && r.error.length > 0)
  }
  const badJson = parseSettingsSnapshot('{"bastion.debugLevel": ')
  assert.equal(badJson.ok, false)
  assert.match(badJson.ok ? '' : badJson.error, /JSON/)
})

// ───────────────────────────── state ─────────────────────────────

test('parseSyncState：宽松 —— undefined / 空 / 坏 JSON / 非对象 / 错 version → 空 state；坏字段丢弃不抛', () => {
  const empty = { version: 1, targets: {} }
  assert.deepEqual(parseSyncState(undefined), empty)
  assert.deepEqual(parseSyncState(''), empty)
  assert.deepEqual(parseSyncState('   '), empty)
  assert.deepEqual(parseSyncState('{broken'), empty)
  assert.deepEqual(parseSyncState('null'), empty)
  assert.deepEqual(parseSyncState('[]'), empty)
  assert.deepEqual(parseSyncState('"x"'), empty)
  assert.deepEqual(parseSyncState(JSON.stringify({ version: 2, targets: {} })), empty)
  assert.deepEqual(parseSyncState(JSON.stringify({ version: 1, targets: [] })), empty)
  assert.deepEqual(parseSyncState(JSON.stringify({ targets: {} })), empty)

  const parsed = parseSyncState(
    JSON.stringify({
      version: 1,
      targets: {
        'webdav:https://dav.example.com/dav/': {
          lastSyncAt: 123,
          files: { 'profiles.jsonc': 'h1', 'deploy-tasks/中文 任务.jsonc': 'h2', bad: 5, '../evil': 'x', 'a/../b': 'y' }
        },
        's3:ep|bucket|prefix': { lastSyncAt: 'oops', files: { 'habits.jsonc': 'h3' } },
        broken: 'not-an-object'
      }
    })
  )
  assert.deepEqual(parsed, {
    version: 1,
    targets: {
      'webdav:https://dav.example.com/dav/': {
        lastSyncAt: 123,
        files: { 'profiles.jsonc': 'h1', 'deploy-tasks/中文 任务.jsonc': 'h2' }
      },
      's3:ep|bucket|prefix': { lastSyncAt: 0, files: { 'habits.jsonc': 'h3' } }
    }
  })

  // BOM 容忍
  assert.deepEqual(
    parseSyncState('\ufeff' + JSON.stringify({ version: 1, targets: { t: { lastSyncAt: 1, files: { 'a.jsonc': 'h' } } } })),
    { version: 1, targets: { t: { lastSyncAt: 1, files: { 'a.jsonc': 'h' } } } }
  )
})

test('parseSyncState：__proto__ 等危险键不污染原型', () => {
  const raw =
    '{"version":1,"targets":{"__proto__":{"lastSyncAt":1,"files":{"__proto__":"x","profiles.jsonc":"h"}},"ok":{"lastSyncAt":2,"files":{"__proto__":"x","habits.jsonc":"h2"}}}}'
  const parsed = parseSyncState(raw)
  assert.equal(Object.getPrototypeOf(parsed.targets), Object.prototype)
  assert.equal(Object.getPrototypeOf(parsed.targets.ok.files), Object.prototype)
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.deepEqual(Object.keys(parsed.targets), ['ok'])
  assert.deepEqual(parsed.targets.ok.files, { 'habits.jsonc': 'h2' })
})

test('serializeSyncState：稳定排序 + 2 空格缩进 + 换行；parse(serialize) 往返一致；version 恒为 1', () => {
  const state: SyncStateFile = {
    version: 1,
    targets: {
      'webdav:https://b/': { lastSyncAt: 2, files: { 'profiles.jsonc': 'p', 'habits.jsonc': 'h' } },
      's3:ep|bucket|bastion-sync': { lastSyncAt: 1, files: {} }
    }
  }
  const text = serializeSyncState(state)
  assert.equal(text.endsWith('\n'), true)
  assert.equal(text.includes('\n  "targets"'), true)
  assert.deepEqual(parseSyncState(text), {
    version: 1,
    targets: {
      'webdav:https://b/': { lastSyncAt: 2, files: { 'habits.jsonc': 'h', 'profiles.jsonc': 'p' } },
      's3:ep|bucket|bastion-sync': { lastSyncAt: 1, files: {} }
    }
  })
  // target 顺序稳定
  assert.ok(text.indexOf('"s3:ep|bucket|bastion-sync"') < text.indexOf('"webdav:https://b/"'))
  // 幂等：再序列化一次完全相同
  assert.equal(serializeSyncState(parseSyncState(text)), text)
  // 非有限 lastSyncAt 归一成 0
  const weird = serializeSyncState({ version: 1, targets: { t: { lastSyncAt: NaN, files: { 'profiles.jsonc': 'h' } } } })
  assert.deepEqual(parseSyncState(weird).targets.t, { lastSyncAt: 0, files: { 'profiles.jsonc': 'h' } })
})

test('targetKeyFor：webdav 原样 url；s3 = endpoint(去尾斜杠)|bucket|prefix(默认/去斜杠)；sftp = profile|remoteDir(去尾斜杠)', () => {
  assert.equal(targetKeyFor('webdav', { url: 'https://dav.jianguoyun.com/dav/' }), 'webdav:https://dav.jianguoyun.com/dav/')
  assert.equal(targetKeyFor('webdav', { url: '  http://127.0.0.1:18081/  ' }), 'webdav:http://127.0.0.1:18081/')
  assert.equal(
    targetKeyFor('webdav', { url: 'https://dav.example.com/dav' }),
    'webdav:https://dav.example.com/dav'
  )

  assert.equal(
    targetKeyFor('s3', { endpoint: 'http://127.0.0.1:18082', bucket: 'bastion-test', prefix: 'bastion-sync' }),
    's3:http://127.0.0.1:18082|bastion-test|bastion-sync'
  )
  // prefix 缺省/空/带斜杠 → 规范化成 bastion-sync；endpoint 尾部斜杠去掉
  assert.equal(
    targetKeyFor('s3', { endpoint: 'http://127.0.0.1:18082/', bucket: 'bastion-test' }),
    's3:http://127.0.0.1:18082|bastion-test|bastion-sync'
  )
  assert.equal(
    targetKeyFor('s3', { endpoint: 'https://s3.us-east-1.amazonaws.com', bucket: 'b', prefix: '/team/sync/' }),
    's3:https://s3.us-east-1.amazonaws.com|b|team/sync'
  )
  assert.equal(targetKeyFor('s3', { endpoint: 'https://x', bucket: 'b', prefix: '   ' }), 's3:https://x|b|bastion-sync')

  assert.equal(
    targetKeyFor('sftp', { profile: '生产机', remoteDir: '/home/me/bastion-sync/' }),
    'sftp:生产机|/home/me/bastion-sync'
  )
  assert.equal(targetKeyFor('sftp', { profile: 'p', remoteDir: '/' }), 'sftp:p|/')
  assert.equal(targetKeyFor('sftp', { profile: 'p', remoteDir: undefined }), 'sftp:p|')
  assert.throws(() => targetKeyFor('ftp' as never, {}), /未知的同步方式/)
})

// ───────────────────────────── 快照 export/readSnapshot ─────────────────────────────

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bastion-cloudsynctest-'))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function listTree(dir: string): Promise<string[]> {
  const out: string[] = []
  async function walk(cur: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(cur, { withFileTypes: true })
    for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name
      if (ent.isDirectory()) await walk(path.join(cur, ent.name), rel)
      else out.push(rel)
    }
  }
  await walk(dir, '')
  return out
}

test('exportSnapshot：写到 <dest>/bastion-sync/，白名单文件原样 + README.txt；非白名单/子目录/其它被忽略', async () => {
  await withTmpDir(async (tmp) => {
    const files: Record<string, Buffer> = {
      'profiles.jsonc': Buffer.from('// 注释保留\n{ "profiles": [] }\n', 'utf8'),
      'habits.jsonc': Buffer.from('{"habits":{}}', 'utf8'),
      'settings.json': Buffer.from('{"bastion.debugLevel":"vv"}', 'utf8'),
      'deploy-tasks/中文 任务.jsonc': Buffer.from('{"name":"中文 任务"}', 'utf8'),
      'deploy-tasks/plain.json': Buffer.from('{"name":"plain"}', 'utf8'),
      'credentials.json': Buffer.from('{"password":"SECRET"}', 'utf8'),
      'transferHistory.jsonc': Buffer.from('[]', 'utf8'),
      'deploy-tasks/nested/sub.jsonc': Buffer.from('{}', 'utf8'),
      'deploy-tasks/notes.txt': Buffer.from('x', 'utf8'),
      'README.txt': Buffer.from('attacker readme', 'utf8')
    }
    const res = await exportSnapshot(tmp, files, { stamp: '20261228-120000' })
    assert.equal(res.dir, path.join(tmp, SYNC_REMOTE_ROOT))
    assert.equal(res.backedUpOld, undefined)
    assert.deepEqual(await listTree(res.dir), [
      'README.txt',
      'deploy-tasks/plain.json',
      'deploy-tasks/中文 任务.jsonc',
      'habits.jsonc',
      'profiles.jsonc',
      'settings.json'
    ])
    assert.equal((await fs.readFile(path.join(res.dir, 'profiles.jsonc'), 'utf8')).includes('// 注释保留'), true)
    assert.equal((await fs.readFile(path.join(res.dir, 'deploy-tasks/中文 任务.jsonc'), 'utf8')), '{"name":"中文 任务"}')
    const readme = await fs.readFile(path.join(res.dir, 'README.txt'), 'utf8')
    assert.equal(readme, SNAPSHOT_README)
    assert.match(readme, /不包含任何密码/)
    assert.match(readme, /怎么导入/)
    assert.equal(await fs.readFile(path.join(res.dir, 'settings.json'), 'utf8'), '{"bastion.debugLevel":"vv"}')
    // 不写非白名单
    assert.equal(await fs.stat(path.join(res.dir, 'credentials.json')).then(() => true, () => false), false)
    assert.equal(await fs.stat(path.join(res.dir, 'transferHistory.jsonc')).then(() => true, () => false), false)
  })
})

test('exportSnapshot：旧 bastion-sync/ 存在 → 整体改名 bastion-sync.bak-<stamp>（不删）；同名已存在自动 -2；自定义 readme', async () => {
  await withTmpDir(async (tmp) => {
    // 预先存在的旧快照（含旧文件）
    const oldDir = path.join(tmp, 'bastion-sync')
    await fs.mkdir(path.join(oldDir, 'deploy-tasks'), { recursive: true })
    await fs.writeFile(path.join(oldDir, 'profiles.jsonc'), 'OLD-PROFILE')
    await fs.writeFile(path.join(oldDir, 'deploy-tasks', '旧任务.jsonc'), 'OLD-TASK')
    await fs.writeFile(path.join(oldDir, 'README.txt'), 'OLD README')

    const r1 = await exportSnapshot(tmp, { 'profiles.jsonc': Buffer.from('NEW-PROFILE') }, { stamp: '20261228-120000' })
    assert.equal(r1.backedUpOld, path.join(tmp, 'bastion-sync.bak-20261228-120000'))
    assert.equal(r1.dir, path.join(tmp, 'bastion-sync'))
    // 旧目录完整改名（内容保留），新目录只有新内容
    assert.equal(await fs.readFile(path.join(r1.backedUpOld!, 'profiles.jsonc'), 'utf8'), 'OLD-PROFILE')
    assert.equal(await fs.readFile(path.join(r1.backedUpOld!, 'deploy-tasks', '旧任务.jsonc'), 'utf8'), 'OLD-TASK')
    assert.equal(await fs.readFile(path.join(r1.dir, 'profiles.jsonc'), 'utf8'), 'NEW-PROFILE')
    assert.equal(await fs.stat(path.join(r1.dir, 'deploy-tasks', '旧任务.jsonc')).then(() => true, () => false), false)
    assert.deepEqual(await listTree(r1.dir), ['README.txt', 'profiles.jsonc'])

    // 同一 stamp 再导出：旧目录 → 新的 .bak 名自动 -2；上一次的 .bak 不被覆盖
    const r2 = await exportSnapshot(tmp, { 'profiles.jsonc': Buffer.from('NEWER') }, { stamp: '20261228-120000' })
    assert.equal(r2.backedUpOld, path.join(tmp, 'bastion-sync.bak-20261228-120000-2'))
    assert.equal(await fs.readFile(path.join(tmp, 'bastion-sync.bak-20261228-120000', 'profiles.jsonc'), 'utf8'), 'OLD-PROFILE')
    assert.equal(await fs.readFile(path.join(r2.backedUpOld!, 'profiles.jsonc'), 'utf8'), 'NEW-PROFILE')
    assert.equal(await fs.readFile(path.join(r2.dir, 'profiles.jsonc'), 'utf8'), 'NEWER')

    // 自定义 readme；默认 stamp 生成
    const r3 = await exportSnapshot(tmp, {}, { readme: '自定义 README' })
    assert.equal(await fs.readFile(path.join(r3.dir, 'README.txt'), 'utf8'), '自定义 README')
    assert.ok(r3.backedUpOld)
    assert.match(path.basename(r3.backedUpOld!), /^bastion-sync\.bak-\d{8}-\d{6}(-\d+)?$/)
    assert.match(path.basename(r3.dir), /^bastion-sync$/)
  })
})

test('readSnapshot：选父目录 → 自动读 <picked>/bastion-sync；忽略 README / backup / 其它 / deploy-tasks 子目录；文件字节原样', async () => {
  await withTmpDir(async (tmp) => {
    const snap = path.join(tmp, 'bastion-sync')
    await fs.mkdir(path.join(snap, 'deploy-tasks', 'nested'), { recursive: true })
    await fs.mkdir(path.join(snap, 'backup', '20260101-000000'), { recursive: true })
    await fs.writeFile(path.join(snap, 'profiles.jsonc'), '// 原样\n{"p":1}\n')
    await fs.writeFile(path.join(snap, 'settings.json'), '{"bastion.debugLevel":"vv"}')
    await fs.writeFile(path.join(snap, 'deploy-tasks', '中文 任务.jsonc'), '{"t":1}')
    await fs.writeFile(path.join(snap, 'deploy-tasks', 'plain.json'), '{"t":2}')
    await fs.writeFile(path.join(snap, 'deploy-tasks', 'nested', 'deep.jsonc'), '{"deep":1}')
    await fs.writeFile(path.join(snap, 'deploy-tasks', 'notes.txt'), 'nope')
    await fs.writeFile(path.join(snap, 'README.txt'), 'readme')
    await fs.writeFile(path.join(snap, 'backup', '20260101-000000', 'profiles.jsonc'), 'BACKUP')
    await fs.writeFile(path.join(snap, 'credentials.json'), 'SECRET')
    await fs.writeFile(path.join(snap, 'transferHistory.jsonc'), '[]')
    // 父目录里的其它东西也忽略
    await fs.writeFile(path.join(tmp, 'something.txt'), 'x')

    const res = await readSnapshot(tmp)
    assert.equal(res.dir, snap)
    assert.deepEqual(Object.keys(res.files).sort(), [
      'deploy-tasks/plain.json',
      'deploy-tasks/中文 任务.jsonc',
      'profiles.jsonc',
      'settings.json'
    ])
    assert.equal(res.files['profiles.jsonc'].toString('utf8'), '// 原样\n{"p":1}\n')
    assert.equal(res.files['settings.json'].toString('utf8'), '{"bastion.debugLevel":"vv"}')
    assert.equal(res.files['deploy-tasks/中文 任务.jsonc'].toString('utf8'), '{"t":1}')
  })
})

test('readSnapshot：直接选快照目录本身（含 profiles.jsonc / settings.json）也能读；不存在或空 → files 为空不抛', async () => {
  await withTmpDir(async (tmp) => {
    // 1) 目录本身直接含白名单文件（不是 bastion-sync 子目录）
    const direct = path.join(tmp, 'my-snapshot')
    await fs.mkdir(direct, { recursive: true })
    await fs.writeFile(path.join(direct, 'profiles.jsonc'), '{"p":9}')
    await fs.writeFile(path.join(direct, 'README.txt'), 'r')
    await fs.writeFile(path.join(direct, 'habits.jsonc'), '{"h":1}')
    const r1 = await readSnapshot(direct)
    assert.equal(r1.dir, direct)
    assert.deepEqual(Object.keys(r1.files).sort(), ['habits.jsonc', 'profiles.jsonc'])

    // 2) 只有 settings.json 的目录也算有效快照
    const settingsOnly = path.join(tmp, 'settings-only')
    await fs.mkdir(settingsOnly, { recursive: true })
    await fs.writeFile(path.join(settingsOnly, 'settings.json'), '{"bastion.debugLevel":"vv"}')
    const r2 = await readSnapshot(settingsOnly)
    assert.deepEqual(Object.keys(r2.files), ['settings.json'])

    // 3) 空目录 / 只有 README 的目录 → 空 files
    const emptyDir = path.join(tmp, 'empty')
    await fs.mkdir(emptyDir, { recursive: true })
    assert.deepEqual((await readSnapshot(emptyDir)).files, {})
    await fs.writeFile(path.join(emptyDir, 'README.txt'), 'nothing here')
    assert.deepEqual((await readSnapshot(emptyDir)).files, {})

    // 4) 不存在的目录 → 空 files，不抛
    const missing = path.join(tmp, 'does-not-exist')
    const r4 = await readSnapshot(missing)
    assert.deepEqual(r4.files, {})

    // 5) 父目录有 bastion-sync/ 且父目录本身也有散落 profiles.jsonc → 优先 bastion-sync/
    const both = path.join(tmp, 'both')
    await fs.mkdir(path.join(both, 'bastion-sync'), { recursive: true })
    await fs.writeFile(path.join(both, 'bastion-sync', 'profiles.jsonc'), 'FROM-NESTED')
    await fs.writeFile(path.join(both, 'profiles.jsonc'), 'FROM-PARENT')
    const r5 = await readSnapshot(both)
    assert.equal(r5.dir, path.join(both, 'bastion-sync'))
    assert.equal(r5.files['profiles.jsonc'].toString(), 'FROM-NESTED')
  })
})

test('导出 → 读取 往返：exportSnapshot 产物可被 readSnapshot 识别（选父目录或直接选快照目录）', async () => {
  await withTmpDir(async (tmp) => {
    const files: Record<string, Buffer> = {
      'profiles.jsonc': Buffer.from('{"profiles":[]}'),
      'quickCommands.jsonc': Buffer.from('// c\n[]'),
      'settings.json': Buffer.from('{"bastion.tailLines":120}'),
      'deploy-tasks/部署 任务.jsonc': Buffer.from('{"name":"部署"}')
    }
    const ex = await exportSnapshot(path.join(tmp, 'out'), files, { stamp: '20261228-130000' })
    const viaParent = await readSnapshot(path.join(tmp, 'out'))
    assert.equal(viaParent.dir, ex.dir)
    assert.deepEqual(Object.keys(viaParent.files).sort(), Object.keys(files).sort())
    for (const k of Object.keys(files)) assert.equal(viaParent.files[k].equals(files[k]), true)
    const viaSelf = await readSnapshot(ex.dir)
    assert.equal(viaSelf.dir, ex.dir)
    assert.deepEqual(Object.keys(viaSelf.files).sort(), Object.keys(files).sort())
  })
})

test('常量：白名单/根目录/备份目录名/设置排除键与契约一致', () => {
  assert.deepEqual([...SYNC_ROOT_FILES], [
    'profiles.jsonc',
    'habits.jsonc',
    'dangerRules.jsonc',
    'menuHints.jsonc',
    'quickCommands.jsonc',
    'forwardRules.jsonc'
  ])
  assert.equal(SYNC_SETTINGS_FILE, 'settings.json')
  assert.equal(SYNC_DEPLOY_DIR, 'deploy-tasks')
  assert.equal(SYNC_REMOTE_ROOT, 'bastion-sync')
  assert.equal(SYNC_BACKUP_DIR, 'backup')
  assert.deepEqual([...SYNC_TOP_LEVEL_FILES], [...SYNC_ROOT_FILES, 'settings.json'])
})

test('settings/engine 协作：settings.json 只含过滤后的 bastion.*；上传后另端 download 原样拿回', async () => {
  const events: string[] = []
  const settings = filterSyncableSettings({
    'bastion.debugLevel': 'vv',
    'bastion.mcpPort': 39311,
    'bastion.terminalLocation': 'panel',
    'editor.fontSize': 99
  })
  const local = makeSide('local', events, {
    'profiles.jsonc': 'P',
    'settings.json': Buffer.from(JSON.stringify(settings, null, 2), 'utf8')
  })
  const remote = makeSide('remote', events)
  const up = await runCloudSync({ local, remote, direction: 'upload', stamp: STAMP })
  assert.deepEqual(up.result.uploaded, ['profiles.jsonc', 'settings.json'])
  const parsed = parseSettingsSnapshot(remote.files.get('settings.json')!)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.ok && parsed.settings, { 'bastion.debugLevel': 'vv', 'bastion.terminalLocation': 'panel' })
})

// 类型层面确认 SyncResult 字段齐全（编译期）
const _typeCheck: SyncResult = {
  uploaded: [],
  downloaded: [],
  deletedLocal: [],
  deletedRemote: [],
  skipped: [],
  conflicts: [],
  errors: [],
  backupStamp: ''
}
void _typeCheck
