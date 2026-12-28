/**
 * 设置快照（纯函数）：只同步用户显式设置过的 `bastion.*`，排除 4 个本机相关项。
 *
 * settings.json 是虚拟文件（不在共享目录落盘）：
 *   { "bastion.debugLevel": "vv", "bastion.terminalLocation": "panel", ... }
 * 值原样（数组/对象/布尔/数字都保留）。
 */
import { SETTINGS_EXCLUDED_KEYS } from './types'
import { errorMessage, isRecord, stripBom } from './util'

const EXCLUDED = new Set<string>(SETTINGS_EXCLUDED_KEYS)

/**
 * 只留 `bastion.*` 且不在排除表；值原样。`undefined` 值丢弃（JSON 表示不了，也等价于「没显式设置」）。
 * 输入不是对象时返回 `{}`（宽松，不抛）。
 */
export function filterSyncableSettings(allBastionSettings: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!isRecord(allBastionSettings)) return out
  for (const [key, value] of Object.entries(allBastionSettings)) {
    if (!key.startsWith('bastion.')) continue
    if (EXCLUDED.has(key)) continue
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

export type SettingsSnapshotParseResult =
  | { ok: true; settings: Record<string, unknown> }
  | { ok: false; error: string }

/**
 * 解析 settings.json 快照。
 * - 支持 Buffer / string；容忍 UTF-8 BOM 与首尾空白；
 * - 必须是**扁平的 JSON 对象**（`{ "bastion.xxx": 值 }`）；数组 / null / 标量 / 坏 JSON → `{ok:false,error}`；
 * - 返回的 `settings` 已过 `filterSyncableSettings`（只含 `bastion.*` 且排除 4 键），
 *   调用方按 key 写 Global 即可（仍建议再做一次白名单判断，防御性）。
 */
export function parseSettingsSnapshot(buf: Buffer | string): SettingsSnapshotParseResult {
  let text: string
  try {
    if (typeof buf === 'string') text = buf
    else if (Buffer.isBuffer(buf)) text = buf.toString('utf8')
    else return { ok: false, error: '设置快照必须是 Buffer 或字符串' }
  } catch (e) {
    return { ok: false, error: `读取设置快照失败：${errorMessage(e)}` }
  }
  text = stripBom(text).trim()
  if (!text) return { ok: false, error: '设置快照为空，不是有效的 JSON 对象' }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return { ok: false, error: `设置快照不是有效的 JSON：${errorMessage(e)}` }
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: '设置快照必须是扁平的 JSON 对象（例如 { "bastion.debugLevel": "vv" }）' }
  }
  // 只保留 bastion.* 且排除 4 个本机相关键；值原样
  return { ok: true, settings: filterSyncableSettings(parsed) }
}
