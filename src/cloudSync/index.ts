/**
 * 云同步（VS Code 扩展胶水层）统一出口。
 *
 * 文件：
 *   config.ts  本机配置/密钥/状态/备份戳（globalStorageUri + SecretStorage + backups/cloud-sync）
 *   local.ts   本机同步文件收集、settings.json 应用、CloudLocal、快照导出/导入
 *   sftp.ts    SFTP / SSH 服务器 provider（复用 ensureConnection + rawClient.sftp，临时连接用完释放）
 *   sync.ts    把配置 + state + 核心引擎串起来（runMethodSync / planBothSync / 结果文案）
 *   ui.ts      bastion.cloudSync 命令：主菜单 / 配置向导 / 操作菜单 / 确认与冲突弹窗 / 汇总
 *
 * 核心引擎在 `src/core/cloudSync/**`（纯 Node）；这里只做宿主胶水。
 */

export * from './config'
export * from './local'
export * from './sftp'
export * from './sync'
export * from './ui'

// 核心入口里 e2e/调试常用的几个（target key 规范化、连接探测）；其余核心接口在 `src/core/cloudSync`
export { targetKeyFor, testWebDavConnection, testS3Connection } from '../core/cloudSync'
