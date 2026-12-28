## 0.4.26

### 新增：云同步（WebDAV / S3 兼容对象存储 / SFTP 自有服务器 / 手动导出导入）—— 仅 VS Code 扩展

按 2026-12-28 用户决定："只做没有密码和凭据的同步，同步本质上就是把所有我们创建的东西同步过去，还有设置什么的……本身不就是 json 文件嘛，直接传上去，再拉下来……这次只做扩展。四种方式一起做。" 不做 VS Code Settings Sync / 同步盘 / Gist / 网盘 API / 自建服务；不做账号体系；不做自动合并、不做后台自动同步；**只做扩展**（桌面 `0.9.9` 与 CLI 本轮不动）。

**同步什么（原样文件，远端目录里人手动也能看/拷走）**

- 共享目录 `~/.bastionshell`：`profiles.jsonc`（含代理、跳板机 `jump`；不含密码）、`habits.jsonc`、`dangerRules.jsonc`、`menuHints.jsonc`、`quickCommands.jsonc`、`forwardRules.jsonc`、`deploy-tasks/*.json(c)`（中文/空格文件名原样；不递归子目录）。
- 设置：虚拟文件 `settings.json` = 用户**显式设置过**（`inspect().globalValue !== undefined`）的 `bastion.*`，**排除 4 个本机相关**：`bastion.downloadDir`、`bastion.proxy`、`bastion.sshConfigPath`、`bastion.mcpPort`；没有可同步设置时不产生 `settings.json`；key 排序保证多机字节一致；应用时逐 key `config.update(..., Global)`，失败项记 errors。
- **不传**：保存的密码/私钥口令、凭据清单、先验本人 PIN、MCP token/绑定、日志、操作记录、传输历史、部署报告、下载文件；引擎对 local/remote 的清单再做一次白名单过滤，非同步文件不会被上传/下载/删除（e2e 用哨兵内容+文件名双重断言远端没有）。
- 远端布局：同步根 `bastion-sync/`（WebDAV：用户 URL 下建 `bastion-sync/`；SFTP：用户给的远端目录；S3：`<prefix>` 默认 `bastion-sync/`；手动导出：`<文件夹>/bastion-sync/`）；备份在 `<root>/backup/<stamp>/<rel>`（list 忽略 `backup/`）；本机备份 `<shared>/backups/cloud-sync/<stamp>/<rel>`。

**核心引擎（`src/core/cloudSync/**`，纯 Node 无 vscode；11 文件：types/util/plan/engine/settings/state/snapshot/http/webdav/s3/index）**

- `planCloudSync` / `runCloudSync`（`CloudLocal`/`CloudRemote` 接口；upload/download/both）。
- `upload`（本机→远端镜像）：本机有→上传（远端旧值先 `putBackup`）；远端多出→先备份再删。`download`（远端→本机镜像）：反之（本机旧值先 `local.backup`）。覆盖/删除前备份失败则不覆盖该项，记 errors 继续；不静默丢数据。
- **`both`（双向，基于上次同步 state 的每文件 sha256）**：只有一边改→传那边；两边相同→不动；两边都改且不同→**冲突跳过、两边不动、state 保持旧值**；删除传播（state 有该 rel：一边删、另一边没改 → 先备份再删；一边删、另一边改了 → `delete-vs-change` 冲突）；**首次/新文件（state 无该 rel）**：仅本机有→自动上传、仅远端有→自动下载（换新电脑点双向直接拉远端并写 state）、两边都有且不同→`first-sync` 冲突。冲突原因：`both-changed` / `first-sync` / `delete-vs-change`。幂等。
- `state`：本机 `globalStorage/cloud-sync-state.json`（`{version:1, targets:{[key]:{lastSyncAt, files:{rel:sha256}}}}`；targetKey：`webdav:<url>` / `s3:<endpoint>|<bucket>|<prefix>` / `sftp:<profile>|<remoteDir>`）；成功项更新、冲突保持旧值、失败回退旧值、删除移除；有 errors 时 `lastSyncAt` 不推进。
- 设置：`filterSyncableSettings`（只留 `bastion.*`、排除 4 键）、`parseSettingsSnapshot`（返回前同样过滤）；`settings.json` 的 put 写 VS Code 设置、del 不删本机设置（删除不传播）、backup 写备份文件。
- 快照：`exportSnapshot(destDir, files, {stamp?, readme?})` 写 `<destDir>/bastion-sync/` + `README.txt`；已有旧目录整体改名 `bastion-sync.bak-<stamp>`（不直接删）；`readSnapshot(pickedDir)` 自动识别父目录或 `bastion-sync/`，只读白名单+`settings.json`、忽略 README/backup/其它。
- **WebDAV**（`webdav.ts`）：Basic Auth；PROPFIND Depth 1（容错命名空间/href 绝对或相对，URL decode，忽略目录自身/backup/）；GET/PUT/DELETE/MKCOL（405/409 容忍、PUT 自动建目录也兼容）；中文/空格逐段编码；非 2xx 可读错误（401/403 提示账号密码/权限）；`insecureTls` 才跳过证书校验、默认严格；20s 超时；`testWebDavConnection` = PROPFIND root（不存在则建）+ 写/删一个隐藏探针（验证可读写，非白名单、list 忽略、已清理）。
- **S3 兼容对象存储**（`s3.ts`）：手写 SigV4（AWS4-HMAC-SHA256、`x-amz-content-sha256`=payload sha256、canonical URI/query、region、Host 含端口）；endpoint 主机以 `amazonaws.com`/`aliyuncs.com` 结尾默认 virtual-hosted（`bucket.` 前缀），其余 path-style（显式 `pathStyle` 优先）；`list` = ListObjectsV2 分页（解析 Key/Size，`NextContinuationToken` 编码；只取 `<prefix>/` 顶层白名单 + `deploy-tasks/*`，忽略 backup/，逐个 GET）；put/del/putBackup；错误解析 `<Code>/<Message>`；`testS3Connection` = ListObjectsV2 max-keys=1（只读）。
- 单测：`cloudSync.test.ts`（51）+ `cloudSyncProviders.test.ts`（27）→ **78 条**（plan 全分支、engine 内存 fake：备份严格先于覆盖/删除、备份失败不覆盖、state 回退、errors、中文/空格/emoji、幂等、双机流转；本地假 WebDAV/S3、SigV4、编码、分页、错误、超时、TLS 严格/`insecureTls`、PUT 409 重试等）。

**扩展胶水与界面（`src/cloudSync/**`：config/local/sftp/sync/ui/index；`src/extension.ts` 注册；`package.json` 命令/keywords）**

- 命令 `bastion.cloudSync`（"BastionShell: 云同步（WebDAV / S3 / SFTP / 导出导入）…"）：主菜单 6 项（WebDAV 同步 / S3 兼容对象存储同步 / SFTP / SSH 服务器同步 / 导出到文件夹（快照）/ 从文件夹导入（快照）/ 清除已保存的同步设置）。已配置的方式显示当前目标与 saved 状态。
- 配置向导（失败 modal 可重试/重新填写/取消）：WebDAV（URL、用户名、密码、https 可问忽略证书校验）；S3（Endpoint、Region 默认 `us-east-1`/R2 填 `auto`、Bucket、Prefix 默认 `bastion-sync`、Access Key ID、Secret Access Key）；SFTP（选现有 **direct** 档案——可带 `jump` 跳板、远端目录默认 `/home/<username>/bastion-sync`、`~` 展开、拒绝相对路径；测试连接 = 连一次 + 列目录探测）。
- 操作菜单：**双向同步（推荐）** / 上传（本机 → 远端） / 下载（远端 → 本机） / 修改连接设置（密码留空=保持）/ 清除这个方式的连接设置。上传/下载先 modal 确认；双向先只读预检，有删除计划先 modal 列出将删文件再确认；冲突 → modal「有 N 个同步文件冲突（…），本次没有动它们。要用哪边？」按钮 `用本机覆盖远端（上传）` / `用远端覆盖本机（下载）` / `先不管`；结果 info/warning 汇总（数量、文件清单、冲突原因中文、备份戳与位置、state 路径）；errors/state 写失败给 warning。
- 导出/导入：导出选文件夹 → `bastion-sync/`（旧目录 `.bak-`）；导入选父目录或 `bastion-sync/` → modal `覆盖本机` / `只补缺` / `取消`（覆盖：先备份本机现有同步文件 → 写快照/删多出 → 应用 settings；只补缺：只写本机没有的、已有不动、不导设置、不删不备份；都不改 state/远端）。
- 本机配置（不同步）：`globalStorage/cloud-sync.json` 只存非密（webdav `{url,username,insecureTls}`、s3 `{endpoint,region,bucket,prefix,accessKeyId,pathStyle}`、sftp `{profile,remoteDir}`）；SecretStorage：`bastion.sync.webdav.password`、`bastion.sync.s3.secretKey`；SFTP 不另存凭据（复用档案 + `ensureConnection`，临时连接用完 `dropPooledConnection`，不关用户已开终端）；`cloud-sync-state.json`；备份 `<shared>/backups/cloud-sync/`。
- SFTP provider（`sftp.ts`）：按 name/alias 找档案、要求 direct（可 jump）、`ensureConnection` + `waitReady()` + `rawClient.sftp()`；list 根白名单含 `settings.json` + `deploy-tasks/*.json(c)`；mkdirp + 临时文件 + rename 覆盖（失败 unlink 再 rename）；del ENOENT 容忍；putBackup 到 `<remoteDir>/backup/<stamp>/<rel>`；中文错误（认证/拒连/超时/权限/找不到档案/非直连/相对目录）。
- `src/sessions.ts` 仅追加 `hasPooledConnection` / `dropPooledConnection` 两个 helper（不动 ensureConnection/jump 逻辑）；`src/test/cloudSyncExt.test.ts`（10 条：本机文件收集/settings 排除/备份/快照/SFTP 路径/错误等）。

**测试**：`npm test`：**1258 项 / 1255 通过 / 0 失败 / 3 跳过**（0.4.25 为 1170/1167/0/3；新增 88 条 = core 78 + ext 10；0 回归）；`check:core`（72 文件 0 vscode）/`check:load`（136 模块）/`requires`（714）/`assets`（4）/`cycles`（252 模块 0 新环，已知遗留 5）/`check:unused` 全过。

**真机 e2e**（本地 rclone v1.76.0 WebDAV `18081` / S3 `18082` + WSL sshd `2222`；临时 HOME/shared/state/secrets/settings 分多台模拟）：
- `C:/Temp/cloud-sync-e2e.cjs`（扩展 runtime + vscode 桩驱动真实命令流程）：**518 通过 / 0 失败**（~80s；Lead 在 rclone 重启后独立复跑同样 518/0）。分组：WebDAV 130（配置向导 UI/上传确认/下载/双向/冲突弹窗选上传·下载/删除确认）；S3 上传+下载 56、双向/冲突/删除/镜像/幂等 56；SFTP 上传+下载 60、双向/冲突/删除/镜像/幂等 63；首次两边不同 first-sync 冲突+新文件自动传/拉+空本机 both 自动下载 50；导出/导入 53（`.bak-`、覆盖/只补缺）；错误路径 18（WebDAV 错密码含重试/重填、S3 错 bucket/secret/连不上、SFTP 错档案/端口/bastion 模式/坏私钥/相对目录）；落盘/修改连接/清除 32（cloud-sync.json 只非密、两个 secret、SFTP 不另存、state 三 target、清除只删本机配置密钥 state、不动远端与本机文件）。
- Lead 独立 e2e（`C:/Temp/cloud-sync-e2e-lead.cjs`，直接驱动 core 引擎 + 真 rclone + 本机文件）：**50/50**——A 上传 → 远端原样（含中文任务名、profiles 注释/`jump`、settings 仅非排除项、无凭据/非白名单）；新电脑空本机 `both` 自动下载；交叉修改互传；同文件两边都改 → 冲突跳过两边不动+无新备份+state 保留 → 选上传（远端 backup 存 B 旧值）/选下载（本机 backups 存 B 旧值）；删除传播（两端先备份）；幂等；快照导出/再导出 `.bak-`/读取；WebDAV/S3 错密码/错 Secret 可读错误。
- 环境备注：rclone `serve webdav`/`serve s3` 默认 5 分钟目录缓存，清空目录后会出现「PROPFIND 有、GET reset」假故障 → e2e 的 rclone 必须带 `--dir-cache-time 0s --poll-interval 0`（仅测试台；产品不受影响）；另外 rclone `serve s3`（v1.76.0 实验性）长时间运行后偶发单个 GET 20s 超时/首次连接失败——**重启 rclone 后同一套 e2e 复跑 518/0**（Lead 独立复跑确认），属测试台服务不稳定，不是扩展/核心逻辑问题（核心级真机 e2e 50/50 稳定通过）；WSL 重启后 sshd 可能没起来（`wsl -u root -d Debian -- /usr/sbin/sshd -f /etc/ssh/bastiontest-sshd_config`，e2e preflight 已自动拉起）。

**边界 / 未验证（如实）**：
- **仅本地 rclone 兼容服务 + WSL sshd 真跑**；未连真实坚果云 / Nextcloud / Cloudflare R2 / 阿里云 OSS / AWS S3。WebDAV 已对 rclone 的 multistatus/href（绝对/相对）+ 自签 HTTPS 假服务器验证；其它厂商 XML 变体未逐一验；3xx 重定向不跟随（给可读错误）。S3 virtual-hosted（`bucket.` 主机）只单测签名/地址解析，未对真实 virtual-hosted 端点发请求；自签 HTTPS 的 S3 兼容端点无 `insecureTls` 开关；bucket 名含 `.` 时 AWS 证书通配可能不匹配（建议显式 `pathStyle`）。大文件未压测（都是小 JSON；S3 分页 1005 个小文件已验证）。
- **SFTP 跳板链真实连接未在云同步 e2e 跑**（仅档案筛选/映射；实际连接复用现有 `ensureConnection`，跳板路径已由 0.4.25 e2e 覆盖）；SFTP 仅支持 direct 档案（bastion 模式给可读拒绝并提示用 direct+jump）。
- **真实 VS Code 宿主 UI 未人工点**：全部用 vscode 桩队列驱动 `runCloudSync()` 真跑业务/弹窗文案/按钮；真实 QuickPick/InputBox 渲染与 `inspect().globalValue` 行为按 VS Code API 实现。
- 不做自动合并；冲突一律跳过协商；`settings.json` 删除不传播（本机设置被清空不会删远端 settings；远端删 settings 后本机仍在，双向可能提示冲突）；同秒跨机器远端备份戳碰撞概率极低（同进程自动 `-2/-3`）；SFTP 删文件不清理空目录。
- 仅扩展：桌面 0.9.9 / CLI 没有云同步入口（它们读同一批 `~/.bastionshell` 文件，扩展同步下来的配置直接生效）；桌面/CLI 的云同步后续版本再对齐。
- 版本：`package.json` 0.4.26、`VERSION = '0.4.26-cli'`；桌面仓库不动（0.9.9）。

## 0.4.25

### 新增：跳板机（经现有直连档案中转连内网）+ `~/.ssh/config` 的 `ProxyJump` 导入 —— 仅 VS Code 扩展

按 2026-12-28 用户决定：云同步**本轮不做**；跳板机选 A（`jump` 引用**现有 direct 档案**、可链式多跳、同时支持 `ProxyJump` 导入）；**先只做扩展**，桌面 `0.9.9` 与 CLI 本轮不动。

**数据模型（共享 `profiles.jsonc`，复用现有档案）**

- 档案新增 `jump?: string`（`src/profiles.ts`：interface / `PROFILES_HEADER` 字段说明 / `normalizeProfile` trim 后空=直连）——填另一个**直连档案**的 `name` 或 `alias`；不新建「跳板机」实体，跳板机就是一条普通 direct 档案（可复用现有档案）。
- `src/core/jumpChain.ts`（新，纯 Node，无 vscode）：`resolveJumpChain(target, profiles)` → `hops`（根跳板→…→紧邻目标，不含目标）或可读 `error`；`MAX_JUMP_HOPS=8`；name 精确优先→aliases 忽略大小写（别名多命中报歧义）；缺失 / 自引用 / 成环（`跳板链成环：A → B → A`）/ 超深 / **跳板是 `mode:bastion` 档案**（`只支持直连档案当跳板`）都报错；目标 direct/bastion 均可；`jump` 空/空白=直连；还导出 `findJumpProfile`、`remapJumpAfterRename`（改名对账）。
- **其它入口**：新建档案向导在认证方式/私钥之后加「跳板机（可选）」（`不使用跳板机` + direct 且非自己的档案；Esc = 不使用，不取消整个向导）；新命令 `bastion.setProfileJump`（命令面板 + 档案右键「设置这个档案的跳板机…」；候选标出会成环/链坏的不可选 + 原因；已设的别名/坏引用给「当前设置」行；落盘前再校验一次）；`deleteProfile` 若其它档案把它当跳板 → 确认文案提示「有 N 个档案把它当跳板（…）—— 删除后这些档案会连不上（请先改它们的 jump）」（不自动清别人 jump）；`saveProfiles` 识别改名（`planSecretMigration.renames`）时把其它档案的 `jump`（旧 name 或解析到旧档案的旧 alias）改到新 name（歧义/手改 JSON 不触发 → 文档写明）。

**连接（`src/connection.ts` + `src/sessions.ts`）**

- `SharedConnection(profile, password, passphrase, jumpHops)` / `ConnectionManager.getOrCreate(..., jumpHops)`（`JumpHop { profile, password, passphrase }`；旧调用不传 → 无跳板路径行为不变）。
- 逐跳建立：根跳板→…→紧邻跳板→目标；每跳一个 ssh2 `Client`；上一跳 `forwardOut('127.0.0.1', 0, next.host, next.port||22)` 拿流 → 下一跳 `config.sock = stream`；最后一条 `forwardOut` 给目标，**目标 client 仍是 `this.client`**（`rawClient`/`openShell`/`execReadOnly`/转发/终端全部不变）。
- **认证**：每跳用自己档案的认证（密码 / 私钥 / 系统 agent / `.pub` 走 agent）；抽出 `applyAuthConfig` 目标/跳板共用；`keyboard-interactive`/MFA 复用现有 `answerPrompts` + `mfaPrompter`（跳板与目标共用终端内 MFA 输入）；目标自己的认证失败/重试/重置口令逻辑不变。
- **代理**：根跳板走它自己的 `proxy`（或全局 `bastion.proxy`，`direct` 强制直连），复用 `resolveEffectiveProxy` + `openProxyTunnel`；非根跳板与目标的 `proxy` 在跳板链下忽略（日志说明）。
- **凭据**：`ensureConnection` 先解析链（链错误 → `showErrorMessage` + 返回 undefined，在弹任何凭据框之前），再按根→紧邻逐跳取凭据：密码 `getPassword`+弹窗+保存选项、密钥 `getPassphrase`（`undefined` 才问；`''`=已存空口令）+保存选项；提示写 `跳板机「name」的密码（user@host）` / `跳板机「name」的私钥口令（无则直接回车）`；主档案弹窗顺序/文案逐字保持不变（抽 `resolvePasswordFor`/`resolvePassphraseFor`）。
- **错误包装（重要）**：跳板失败给终端的错误是安全中文、保留跳板名（如 `跳板机「pw-hop」连接失败：认证没通过（…详情见日志）`、`跳板机「hop-refused」连接失败：连不上 127.0.0.1:1（连接被拒绝…）`），原始 ssh2 错误只进日志 —— 否则终端的 `isAuthFailure`/`describeConnectError` 会把跳板失败误判成**目标档案**密码/口令错（弹「目标私钥口令无效」并重置目标凭据）或自动重试 3 次；副作用：**跳板 MFA 失败不会自动重试**（重连即可）；目标自己的失败分类/重试不变。
- **生命周期**：目标 close/`end()`/`teardownClient()` 一并清跳板 client/流；跳板在目标就绪前失败 → 清理 + `readyReject` + `dead`（不入池）；目标就绪后跳板断开 → 走 `markDisconnected`（终端收尾/摘池/重连提示）；`retryAuth()` 重建整条链；`updatePassword/updatePassphrase` 仍只改目标凭据；`jumpGen` 代际防旧异步回调串链；调试 tracer 日志 `▶ 跳板 i/n：user@host:port（档案 X）`、`已通过跳板链 wsl-jump → jump2 → multi 建立隧道 → bs-intranet:2222`；`secrets()` 脱敏列表把跳板密码/口令也加进去。
- **覆盖范围**：终端会话（含多会话复用/一次认证）、部署任务（`deployRun` 所有连接点均走 `ensureConnection`）、AI `bastion_connect`/`bastion_exec` 等、文件上传下载、监控、只读/广播、凭据面板等——grep 确认扩展内无绕过 `ensureConnection` 的直连路径（`new Client(` 只在 `connection.ts`）。

**`~/.ssh/config` 的 `ProxyJump` 导入（`core/sshConfig.ts` + `sshConfigImport.ts`）**

- 默认行为**不变**：`parseSshConfigFile(file)` 不传新选项时 `ProxyJump`/`ProxyCommand` 仍 `skip(reason:'proxy')`；桌面 `/api/ssh-config/candidates`、`miscRoutes.test.ts` 行为不变（桌面/CLI 本轮不接跳板）。
- 扩展传入 `{ resolveProxyJump: true, existingProfiles: getProfiles(ctx) }`：
  - 新纯函数/导出：`parseProxyJumpRefs`、`resolveProxyJumpTargets`、`MAX_PROXY_JUMP_HOPS=8`、`SshConfigExistingProfile`、`SshConfigImportProfile.jump?`、`SshConfigImportHost.proxyJump?`；`SshConfigImportOptions` 增 `resolveProxyJump?`/`existingProfiles?`。
  - 解析：`none`/空=无跳板；逗号多跳 `A,B` → 目标 `jump=B`、`B.jump=A`（链上 hop 自身有 ProxyJump 时递归并把前缀并入全链）；`[user@]host[:port]`；目标解析顺序：① 本 config Host 候选（名/别名/HostName 匹配，账号/端口若给须一致；多候选歧义跳过）② 现有档案（name→aliases→host+user/port；不改现有档案；多跳中间跳为现有档案时要求其现有 `jump` 链覆盖前置跳，否则跳过并说明「无法自动改现有档案的跳板链」）③ 找不到 → 目标 `skip('proxy')`，detail `ProxyJump 目标找不到：X`（不合成 config 里没出现、现有档案也没有的 host）；`ProxyCommand` 仍跳过（同主机两者都有时按 ProxyCommand 跳过）；环/超深/链冲突都跳过并写明。
  - 候选带 `jump` + notes `经跳板机 A → B`；作为跳板的 Host 块本身仍是普通 direct 候选（可单独导入）。
  - 导入 UI/计划（`planJumpImport` / `validateImportedJumpChains` 可单测）：勾选带 `jump` 的目标时**自动连带导入**同 config 里未勾的跳板候选（结果/日志 `已连带导入跳板机 X`；连带候选与现有同名时进「覆盖/跳过」弹窗：跳过 → 依赖它的目标不进本次导入并 warning；覆盖 → 连跳板一并覆盖并 warning）；跳板是现有档案则无依赖；覆盖同名时 `jump` 以新 config 为准（新 config 没写 ProxyJump 会清掉旧 `jump`）；写盘前按最终档案再校验一遍跳板链（不合格本次导入项剔除、覆盖项恢复原档案、循环剔除直到稳定），全部剔除/无变化不 save/refresh；`sshConfigImport` 汇总/日志加跳板明细；`ProxyJump 未解析或 ProxyCommand，已跳过…` 文案更新。

**测试**：`npm test`：**1170 项 / 1167 通过 / 0 失败 / 3 跳过**（0.4.24 为 1121/1118/0/3；新增 49 条：`jumpChain.test.ts` 20、`sshConfigImportPlan.test.ts` 11、`sshConfig.test.ts`/`sshConfigImport.test.ts` 扩充 ProxyJump 解析/导入计划，1 条旧文案断言按新文案调整）。Windows 与 WSL Debian（Node 22/26）各跑一次均绿；`check:core`（61 文件 0 vscode）/`check:load`（119 模块）/`require`（653 处）/`assets`（3）/`cycles`（232 模块 0 新环，已知遗留 5）/`check:unused` 全过。

**真机 e2e（本地 WSL sshd 测试台 `127.0.0.1:2222` / `bastiontest` / key-only；WSL `/etc/hosts` 加 `127.0.0.1 bs-intranet`——Windows 解析不到）**：
- `C:/Temp/jump-e2e.cjs`（扩展 runtime + vscode 桩 + 临时 HOME/共享目录）：**90/90 通过**（Lead 独立复跑同样 90/90）——
  直连 `bs-intranet` 失败（ENOTFOUND）/对照直连 `wsl-jump` 正常；单跳 `intranet(jump=wsl-jump)` → 真终端 `echo JUMP-OK-42`、`execReadOnly`、`jumpClients=1`；多跳 `multi(jump=jump2)→jump2(jump=wsl-jump)→bs-intranet` → `MULTI-42`、`jumpClients=2`（3 个 SSH 连接）、非根跳与目标的 `proxy` 被忽略且有日志；alias 跳板成功；缺失/环/bastion 跳板报错文案；跳板密码认证失败：错误带跳板名、无明文泄露、`dbg.secrets()` 含跳板密码、清理/dead/不入池、终端不误弹「目标私钥口令无效」/不自动重试；密码跳板弹窗/保存/落钥匙串（stub）；主档案密码弹窗文案回归；`retryAuth` 多跳整链重建并可执行；目标就绪后跳板断 → onClose/摘池/重连提示；`end()` 清理；`setProfileJump` 设置/成环拦截；`deleteProfile` 依赖提示；向导选跳板/Esc；`saveProfiles` 改名对账（旧 name/旧 alias/多跳）；根跳板 `proxy`（本地 SOCKS5）与全局 `bastion.proxy` 真机验证。
- 部署经跳板（Lead 追加，`C:/Temp/deploy-e2e-jump.cjs`）：**66/66**（原部署 e2e 64 项全过 + 经跳板任务 `intranet-jump` 跑 `echo JUMP-DEPLOY-OK`/`pwd` 成功、报告主机 `bs-intranet`、`1/1 台成功`）；原 `deploy-e2e-local.cjs` 独立跑 64/64。
- 测试台备注：WSL 重启后 `bs-intranet` 与 2222 sshd 会丢；已 enable `bastiontest-sshd.service` 并在 `/etc/wsl.conf` 设 `[network] generateHosts=false`（测试台环境，不在仓库）；恢复命令：`wsl -u root -d Debian -- /usr/sbin/sshd -f /etc/ssh/bastiontest-sshd_config`、`echo "127.0.0.1 bs-intranet" >> /etc/hosts`。

**边界 / 未验证（如实）**：
- 仅 VS Code 扩展：桌面 0.9.9 / CLI 暂不支持 `jump`（会忽略并直连目标；共享文件的 `jump` 字段原样保留、桌面编辑不会抹掉）；桌面/CLI 的跳板支持后续版本对齐。
- 跳板机只支持 `mode:"direct"` 档案；堡垒机当跳板未做。
- 测试台 key-only：**真实密码跳板登录成功、加密私钥口令跳板、系统 agent 跳板、跳板 MFA 成功**未真机验证（密码失败/弹窗/保存、MFA 代码复用路径已用单测/stub 覆盖；密码跳板成功路径 = 同 `applyAuthConfig` 的 `config.password`）。
- 跳板 MFA 失败不自动重试（重连即可）；目标 MFA/认证失败逻辑不变。
- 扩展未新增每跳主机指纹校验（保持现状；known_hosts 只在 CLI/桌面）。
- 已建连接复用：`ensureConnection` 命中池子时不重新校验改过的 `jump`/`proxy`（与现有 proxy 行为一致；断开/重连生效）。
- 改名对账只在 `saveProfiles` 识别 old→new 时生效；直接手改 `profiles.jsonc` 改档案名需同时改 `jump`；歧义旧引用不会自动改（连接报缺失）；删跳板不自动清别人 `jump`（有提示）。
- AI `bastion_connect`/`bastion_exec` 未单独跑真机 e2e（与终端/部署共用 `ensureConnection` + `openTerminal`/`openShell`/`execReadOnly`，这两条路径已真机验证）；AI 经跳板如有独立路径问题后续单测补。
- 版本：`package.json` 0.4.25、`VERSION = '0.4.25-cli'`；桌面仓库不动（0.9.9）。

## 0.4.24

### 移除：rsync 目录同步（彻底砍掉，两边都不再提供）—— 配套桌面 0.9.9

按 2026-12-24 用户决定：rsync 目录同步**彻底移除**（扩展 + 桌面）。它最初想做 SFTP 的替代 + 差分传输（穿得过堡垒机、整棵目录同步、传过的不重传），但堡垒机模式下支持很费劲（要在已认证会话的 pty 里注入 `rsync --server`、处理终端噪声和收尾），真机上大文件传到 ~95% 会停住的已知问题也一直没定位到根因；而替代路径已经够用：SFTP（直连）、`rz`/`sz`（目录先打 `tar`/`zip`）、部署任务上传、`bastion_write` 单文件。桌面侧改动见 `bastion-shell` 的 CHANGELOG 0.9.9。

**删掉的代码 / 命令 / 设置 / 测试**

- 源码：删 `src/rsyncBridge.ts`、`src/rsyncTransfer.ts`；`src/extension.ts` 去掉 `bastion.rsyncSyncToSession` 注册；`src/terminal.ts` 去掉只给 rsync 桥用的独占通道（`rawBridge` 字段、`hasRawBridge`/`acquireRawBridge`/`releaseRawBridge`/`writeRawBridge`/`signalRemote`、`stream.on('data')` 的 `rawBridge` 分支、`close` 里 `bridge.onClose()`、`stderr` 的 `!rawBridge` 条件；zmodem 逻辑不变）。
- `package.json`：去掉 `activationEvents` / `contributes.commands` / `menus`（命令面板 + 资源管理器右键）里的 `bastion.rsyncSyncToSession`，去掉设置 `bastion.rsyncEnabled`、`bastion.rsyncPath`。
- 测试：删 `src/test/rsyncBridge.test.ts`（28）、`rsyncBridgeFuzz.test.ts`（4）、`rsyncE2E.test.ts`（3）、`rsyncE2EMatrix.test.ts`（16），共 51 条。
- 工具：删 `tools/rsync-e2e/`（`run-e2e.ps1`、`setup-wsl.sh`）。
- 其它清理：`core/commandSummary.ts` 常见命令表去掉 `rsync`；`core/mcpTools.ts`、`core/transferPath.ts`、`transferPath.test.ts`、`transferE2E.test.ts` 里把「目录用 rsync」的措辞改为「打包 `tar`/`zip` 或走部署任务」。

**通用 SSH 测试台（保留下来）**

- `src/test/rsyncE2Ekit.ts` → `src/test/transferE2Ekit.ts`（`transferE2E.test.ts`、`debug-transfer.ts` 同步改 import）；rsync 专用部分（`RsyncBridgeChannel`、`channelOf`、`localRsync` 等）删除，保留 rig / exec / sftp 读取 / `q` 等通用工具。
- `tools/rsync-e2e/` → 通用 **`tools/ssh-testbed/`**：`setup-wsl.sh` 只装 `openssh-server lrzsz`（不再装 rsync），保留 `bastiontest`（仅密钥）、监听 `127.0.0.1:2222`、key 路径 `%LOCALAPPDATA%\Temp\bastion-e2e\id_ed25519_<port>`、远端目录 `/tmp/bastion-e2e/dst`、幂等可重跑；新增 `README.md`（用法 / 固定约定 / 能测什么）。部署引擎与传输 e2e 都用它。
- `transferE2E.test.ts` 按新测试台改写（仍是 3 条；无 `BASTION_E2E_*` 环境变量时自动跳过）：用例 1 断言测试台**有 lrzsz**（rz/sz/tar/md5sum 为是）；用例 2/3 用生产的 `ZmodemSessionController` + `NodeFsZmodemIo` 接 SSH pty 提供**真实 `rzUpload`**，验证真 `rz` 上传后的远端权限/可读性与中文/空格文件名（旧的「测试台没装 lrzsz」前提已不成立：0.4.1 删 base64 后那两条本就走不通）。

**文档**

- README：顶部桌面说明改为「rsync 已在 0.4.24 / 桌面 0.9.9 彻底移除」+ 替代路径；「近期要点」更新为 0.4.13–0.4.24；删掉「用 rsync 增量同步」整节，换成「目录 / 大文件怎么传（rsync 已移除）」；命令表删 `bastion.rsyncSyncToSession`；「rsync 桥的端到端测试台」整节换成「本地 SSH 测试台（`tools/ssh-testbed`）」；测试数 `1172` → `1121`。
- `docs/cli.md`：去掉「目录同步（rsync）」，改成目录/大文件打包 `tar`/`zip` 走 SFTP/rz 或部署任务（rsync 已在 0.4.24 移除）。
- `docs/two-flavors.md`：顶部现状表「还没做 | rsync…」改为「rsync 目录同步：已彻底移除（0.4.24 / 桌面 0.9.9）；目录请打包 tar/zip 或走部署任务」，表头版本更新为 0.4.24 / 0.9.9；2026-09 历史表保留（该行标「历史」）。
- 版本：`package.json` `0.4.24`；`src/cli/main.ts` `VERSION = '0.4.24-cli'`。

**测试**：扩展 `npm test`：**1121 项 / 1118 通过 / 0 失败 / 3 跳过**（0.4.23 为 1172 / 1150 / 0 / 22；删掉 51 条 rsync 测试；3 条 `transferE2E` 仍因未设测试台环境变量跳过）；`check:core/load/requires/assets/cycles/unused` 全过；`check-cycles`：229 个模块、0 个新增环（已知遗留 5）。
- 本地测试台（已装 lrzsz 的 WSL Debian，`127.0.0.1:2222`）实跑 `transferE2E.test.js`：**3/3 通过**，连跑两次均通过（真 `rz -y` 上传；远端文件权限 644、内容一致；测试产生的临时文件已清理）。
- `tools/ssh-testbed/setup-wsl.sh` 过 `bash -n`（未重跑覆盖现有测试台；脚本幂等：key 已存在不覆盖、缺包才装、sshd 重启、远端目录清空重建）。

## 0.4.23

### 桌面版 0.9.8 全量对齐（配套版）：`--proxy` 撞名修复 + 共享部署任务/报告 + CLI 部署引擎 + 传输历史/ssh-config/监控下沉

按 2026-12-24 反馈："桌面版同步进度……剩下的全部跟上，版本号直接进到 0.9.8"；确认：`--proxy` 归本地 SSH 代理（Go 壳地址改名）、部署任务/报告统一到共享目录、rsync 不含、WSL 构建。桌面侧改动见 `bastion-shell` 的 CHANGELOG 0.9.8；本版是配套的扩展/CLI 侧（桌面 0.9.8 内置的 `bastion-cli` 由本仓库构建）。

**修复：`--proxy` 撞名（0.4.13 起的回归）**

- 0.4.13 给所有命令加本地 SSH 代理 `--proxy` 后，桌面薄壳仍用 `ui --proxy http://127.0.0.1:18091` 传 Go 壳反向代理地址 → `cmdUi` 把 Go 壳端口当成本地 SSH 代理，桌面 UI 开的所有会话都去 Go 壳端口做 CONNECT（实测 `拒绝 CONNECT 127.0.0.1:1（HTTP 502）`）→ 桌面 UI 连不上任何机器。
- 0.4.23：**`--proxy` 统一定义为本地 SSH 代理**（`run/connect/serve/ui` 一致；`ui` 的会话也走它）；Go 壳反向代理地址改名 **`--shell-base`**（`ui --shell-base http://127.0.0.1:18091`）；桌面 `shell_cli.go` 同步改。桌面旧发行副本自带旧 CLI 不受影响；旧开发 exe + 新 CLI 需同步改参数。
- `serve` 参数解析也修了：`--proxy` / `--host-key` / `--known-hosts` 的值不再被当成档案名（桌面 ⚡/🗂 追加 `--proxy <url>` 时会踩到）；`ui` 日志按 `--shell-base` 是否配置打印壳能力来源。
- 测试：`cliUiProxy.test.ts`（4 条，真 CLI 子进程 + 假 Go 壳/假代理）：`--shell-base` 走壳、`--proxy` 走本地代理；只给 `--shell-base` 时直连；旧写法 `--proxy <Go壳>` 不再被当壳地址；control 报文里的档案 `proxy` 生效、`direct` 强制直连。

**共享部署任务与报告（扩展 ↔ 桌面 ↔ CLI）**

- 任务：`~/.bastionshell/deploy-tasks/*.jsonc`（`core/deployStore.ts`：解析/模板/增删/`uniqueTaskId`/`validateTaskId`/`addUploadToTaskText`/迁移，纯 Node）；`src/deploy.ts` 变薄封装（`DeployTask` 仍带 `uri`）。
  - 扩展现有 `<globalStorage>/tasks` 首次列任务时**非破坏复制**到共享目录（旧文件保留）；共享目录里老 `.json` 仍迁成带说明头 `.jsonc`（先写新→验证→删旧）；`globalState` 旧任务也写到共享目录。
- 报告：`~/.bastionshell/deploy-reports/`（`deploy-*.md` + 同名 `.json` + `last.json` 指针）；旧 `<globalStorage>/reports` 在共享无 `last.json` 时非破坏复制并把指针改写到共享副本；`writeDeployReport` 改为直接 fs 落共享目录。
- 报告 HTML 抽到 `core/deployReportView.ts`（`toReportView`/`sortHostsForPanel`/`buildReportHtml(csp, view, {mode:'vscode'|'desktop'})`）：`desktop` 模式不用 `acquireVsCodeApi`、改用 `window.parent.postMessage({source:'bastion-deploy-report', ...})`、隐藏「发给 AI / 打开 Markdown」只留「重跑这台」、自带深色兜底 CSS（iframe 里没有 `--vscode-*` 变量）；根 `deployReportView.ts` 保留 VS Code Webview 外壳并 re-export。
- **修 0.4.22 的 legacy 计数不一致**：旧单阶段任务的结果不再带 `stageIndex`（0.4.22 里无条件带 → 报告头部按「项」、`last.json` 按「台」不一致）；现在旧任务统一按「台」/旧排版，多阶段才「阶段 × 主机」计「项」；CLI 引擎同样按此实现。
- 测试：`deploySharedReport.test.ts`（2：旧报告迁移+指针改写、新报告落共享/侧车/last.json/unit=项）；`deploy.test.ts` +7（共享目录、旧扩展目录迁移/不覆盖、`.json` 迁移、`checkTaskJsonSyntax`/`validateTaskId`/`uniqueTaskId`/`writeTaskText`/`readTaskById`/`deleteTaskFile`）；`deployReportView.test.ts` +2（desktop/vscode 两种 HTML）。

**CLI/core 部署引擎 + `/api/deploy/*`（桌面部署页的后端）**

- 新 `src/engine/bastionNav.ts`：headless 堡垒机菜单自动走（`core/menu` 纯函数 + `EngineSession`：等主菜单 → 输目标机 → 资产表/`assetId`/`assetPolicy` → 选用户/`userChoice` → 等 shell 提示符；超时给出屏幕尾部与 hints 提示；假 `ShellChannel` 抓屏单测 25 条）。
- 新 `src/engine/zmodemUpload.ts`：`EngineSession` 上的 `rz` 上传（`core/zmodem` controller + `NodeFsZmodemIo`；覆盖模式 skip/overwrite/rename；与 `terminal.upload` 同语义；单测 12 条；本地 WSL 测试台真机验过 `rz` 上传）。
- 新 `src/engine/deployEngine.ts` / `deployTransport.ts` / `deployReportStore.ts`、`src/cli/deployService.ts` / `deployRoutes.ts`：按 0.4.22 多阶段语义执行（阶段顺序/跨档案/引用/`onlyHosts` 重跑/失败拦后续/`continueOnError`/同 `(档案,主机)` 复用会话/停止跑完当前这台/跳过原因/高危确认/单飞）；直连 SFTP（失败回退 rz）、堡垒机 bastionNav + zmodem；结果结构同扩展（`HostResult`/`StepResult`/`RunStageInfo`/`DeployRun`）；报告落共享 `deploy-reports/`（md + sidecar + `last.json`）。
- `ui` 路由（`extraRoutes.ts` + `routeCtx.ts`，`main.ts` 组装 ctx：profiles 现读、secrets 优先 DPAPI 再 stdin、`--proxy`/`--host-key`/`--known-hosts`）：
  `GET /api/deploy/tasks`、`GET /api/deploy/task?id=`、`POST /api/deploy/task`、`DELETE /api/deploy/task?id=`、`GET /api/deploy/template`、`POST /api/deploy/run`、`GET /api/deploy/status`、`POST /api/deploy/stop`、`GET /api/deploy/report/latest`、`POST /api/deploy/rerun`。
  任务列表返回 `targets`（去重主机数组）/`targetCount`/`stages`/`profileIds`/`errors`/`warnings`/`running`/`lastReport`；校验错误 400、运行中 409、高危未确认 200 `{ok:false,needConfirm:true,dangerous:[{stage,stageName,label,hits,detail}]}`。
- 测试：`deployEngine.test.ts`（47）+ `deployApi.test.ts`（17）覆盖计划/门控/停止/跳过/报告/任务 CRUD/状态机/路由（不连真机）。真机 e2e 脚本 `C:/Temp/deploy-engine-e2e.cjs`（70 项）与 `zmodem-upload-e2e.cjs`（14 项），用本地 WSL sshd 测试台（`127.0.0.1:2222`，`bastiontest`，key-only，有 lrzsz；临时 shared/HOME/known_hosts）：
  - 多阶段跨档案真机执行（4/4 项）、报告 view+desktop html+md 一致、md/sidecar(`taskUri`)/`last.json`、`tasks.lastReport` 摘要；
  - SFTP 上传落**会话当前目录** + md5 + 远端实存；同档案跨阶段复用（`cd`/`export` 保留）；跨档案 B 新会话（`pwd=home`、FLAG 空）；引用任务展开/`fromTask`/报告「来自任务」；
  - 失败拦后续（`false` → B skipped「上一阶段（阶段 1「A 失败」）失败，未执行」+ B 文件 ABSENT）；`continueOnError`；停止（sleep 中 stop → 当前这台跑完、阶段 2 skipped「用户手动停止，未执行」、`finished.stopped=true`、`running.stopping`）；单飞 409；rerun（`taskUri` 重读、日志 RUN1,RUN2、未知主机 400）；删除任务；
  - 高危确认（共享 `dangerRules.jsonc` 自定义规则 → `needConfirm` 不启动 → `confirm:true` 才跑；危险命令未执行）；
  - rz 上传：强制 `BASTIONSHELL_DEPLOY_FORCE_RZ=1` 真机验 `skip`（重复上传 skip 不算失败、脚本照跑）与 `overwrite`（`rz -y` 真覆盖 md5 更新）；独立 `zmodem-upload-e2e.cjs` 14/14（文本 + 64KB 二进制 md5 一致、skip/overwrite、通道还原、上传后紧接 exec 正常、cwd 保持）。

**杂项下沉（桌面也能用同一套数据）**

- `core/transferHistory.ts`（新）：传输历史读写/记录/清空/`onTransferHistoryChange`/`recordSftpOutcome`（旧 `transferHistory.json` 自动迁 `.jsonc`；坏文件 `.bak`；200 条上限；AI write/read 临时路径不留重试；`skipped` 自动备注）。扩展 `transfer.ts`/`aiBridge.ts`/`terminal.ts` 改为调用它；CLI `host.ts` 的 push/pull/read/write 也记；`uiServer` 的 WS 上传/下载（`profile:'ui'`）也记。`GET /api/transfer-history`、`POST /api/transfer-history/clear`。（顺带修 `aiTempKind`/`fileNameOf` 对 Windows 反斜杠路径在 Linux/WSL 下的判断——WSL 全量测试发现并修复。）
- `GET /api/ssh-config/candidates?path=`：只读解析 `~/.ssh/config`（复用 `core/sshConfig`），返回 candidates（`existing`/`notes`/auth 摘要）/skipped（ProxyJump 等）/existingNames/warnings；不写文件（桌面确认后走 Go `/api/profiles` 逐条写）。
- `GET /api/monitor?profile=`（`cli/monitor.ts`）：仅直连档案、独立 SSH 连接、2s 缓存、30s 空闲自动断连、首次双快照；非 Linux/非直连/失败 → 200 `{ok:true,supported:false,error}`；缺参 400。监控 `--known-hosts`/`--host-key` 走 `ExtraRouteCtx`。
- 测试：`transferHistory.test.ts`（17）、`miscRoutes.test.ts`（15）、`cliTransferRecord.test.ts`（4）。

**`uiServer` / control 报文（桌面代理、agent、密钥）**

- `control` 新增字段：`authMethod?: 'password'|'key'`、`proxy?`、`key`（空=密钥走系统 SSH agent；`.pub` 也走 agent）、`passphrase`（密钥口令；兼容旧桌面放 `password`）；`/api/profiles` GET 增加 `proxy`（空串）。
- `ui` 的 `--proxy` 也作用于界面会话；全局 `--proxy` 优先于档案 `proxy`，档案 `direct` 强制直连（无全局时）。
- `uiServer` 增加 `extraRoutes` hook（`/api/deploy/*`、`/api/ssh-config*`、`/api/transfer-history*`、`/api/monitor` 在 ui 自身路由前处理）；WS 上传/下载记传输历史。

**文档**

- README：顶部桌面 0.9.8 对齐说明、近期要点、部署任务/报告共享目录与迁移、代理（`--proxy`/`--shell-base`/桌面 `BASTIONSHELL_PROXY` 优先级）、桌面 `BASTIONSHELL_DEBUG` 说明、测试数 1168。
- `docs/two-flavors.md`：顶部换成 2026-12-24 现状（桌面 0.9.8 全量对齐；逐项边界；rsync 未完成；不照搬的 VS Code 外壳专属）；`docs/cli.md` 部署/端口转发/目录同步行更新；`docs/desktop-thin-shell.md` `--shell-base`。
- 桌面仓库：README 重写（去掉"落后/独立实现/12 工具"）、CHANGELOG 0.9.8、`README-给使用者.md`（0.9.8 版）、`scripts/README.md`。

**测试**：扩展 `npm test`：**1172 项 / 1150 通过 / 0 失败 / 22 跳过**（0.4.22 为 1020；新增 152 条：`cliUiProxy` 4、`deploySharedReport` 2、`transferHistory` 17、`miscRoutes` 15、`cliTransferRecord` 4、`bastionNav` 25、`zmodemUpload` 12、`deployEngine` 47、`deployApi` 17、`deploy` +7、`deployReportView` +2）；Windows 与 WSL Debian / Node 22.23.4 全绿（check:core/load/requires/assets/cycles/unused 全过）。

真机/本地测试台 e2e（2026-12-24；`66.85.92.49` 当天不通，改用 **WSL 本地 sshd 测试台 127.0.0.1:2222 / bastiontest / key-only / 有 lrzsz**；全部临时共享目录/临时 known_hosts）：
- 部署引擎/API（`C:/Temp/deploy-engine-e2e.cjs`，**70/70**）与 rz 上传（`C:/Temp/zmodem-upload-e2e.cjs`，**14/14**）：见上节「CLI/core 部署引擎」。
- 扩展部署 e2e（`C:/Temp/deploy-e2e-local.cjs`，64 项）**64/64**：旧单阶段照旧（报告「台」）；同档案跨阶段复用（`cd`/`export` 保留、只开 1 终端）；跨档案 A→B；引用任务（前缀/来源/跨任务复用）；`false` 拦后续（B 终端不开、远端文件不存在、报告 0/2 项）；`continueOnError`；用户停止；停被引用任务传播；7 类配置错误开跑前拒绝；单飞锁；报告落共享目录 + last.json/sidecar + 重跑这台。
- Lead 部署 API 冒烟（`C:/Temp/deploy-api-smoke.cjs`，21 项）**21/21**：独立于 T3 脚本再走一遍：任务 CRUD/模板、多阶段跨档案真机执行（远端 `/tmp` 文件 A 写 B 读）、进度、报告 view + desktop HTML + md/sidecar/last.json、阶段失败拦后续（B 文件 ABSENT）、高危 `needConfirm`、校验 400、单飞 409、`stop` 生效、`DELETE`。
- 杂项/控制报文（`C:/Temp/misc-control-e2e.cjs`，11 项）**11/11**：ssh-config 候选（ProxyJump skipped/existingNames）、WS key 认证 control→connect→回显、WS 上传（SFTP）→ `/api/transfer-history` 记录/清空、`/api/monitor` 真机采样（CPU/内存/网络字段）、非直连 `supported:false`、agent 路径（key 空 → 连上本机 OpenSSH agent 或报 agent 错误，不误报密码）。
- 堡垒机菜单自动走与 rz 上传：rz 在本地测试台真机验过；堡垒机无真机环境 → 假 `ShellChannel` 抓屏单测覆盖（覆盖边界见桌面 CHANGELOG 0.9.8 / T3 报告：真实多资产表渲染差异、选资产后再选用户的两轮时序、SFTP 回退 rz 分支、`rz -E` rename 真机未验）。

## 0.4.22

### 新增：部署任务「多阶段 / 跨档案 / 调用另一个任务」—— 先在 A 机器上做，成功后再去 B 机器上做

按 2026-12-23 反馈："一个任务需要两台机器来完成，先在 A 上做一部分，再去 B 上做一部分，甚至两个不同的档案"；确认的三条：**阶段失败默认拦后续**、**引用另一个任务同一期做**、**同一 `(档案, 主机)` 跨阶段复用会话**。

以前一个任务只能有 1 个档案 + 一批主机，固定 `preCommand → uploads → script` 按主机逐台跑完 —— A → B（两个档案）只能拆成两个任务再用「批量部署」临时勾选，而批量部署**失败不拦下一个、停止不传播、不能写进文件**。现在：

**写法**（`stages` 有序数组；不写 `stages` 的旧任务行为不变、不用迁移）：

```jsonc
{
  "name": "换主库：A 准备 → B 切换",
  "stages": [
    { "name": "A 上准备", "profile": "A机", "script": ["systemctl stop app", "tar czf /backup/app.tgz /data/app"] },
    { "name": "B 上切换", "profile": "B机", "hosts": ["10.0.0.2"], "script": ["systemctl restart app"] }
  ]
}
```

**执行语义**

- **阶段间严格按顺序**；阶段内仍是「逐台主机：`preCommand` → `uploads` → `script`」；不同阶段可不同档案（直连/堡垒机混用）、不同 `hosts` / `userChoice` / `assetId` / `keepTerminal`；没写的 `profile`/`hosts`/`userChoice`/`assetId`/`keepTerminal` 继承顶层；**顶层 `preCommand`/`uploads`/`script` 与 `stages` 不混用**（解析报错，不静默吞）。
- **失败默认拦后续阶段**：某阶段有任何一台失败 → 后续阶段整段不跑，报告标 `⏹ 未执行（上一阶段失败）`；阶段写 `"continueOnError": true` 才继续（引用阶段写 `true` = 被引用任务里任何阶段失败都不拦后续）。
- **失败判定**（为让"失败拦后续"有真实信号，0.4.22 起统一）：连接/菜单/会话异常、**命令没等到结束标记**（pending）、**命令退出码非 0**、**上传报错或覆盖/改名模式下有文件被拒收**（按设置 `skip` 跳过同名不算）。`sudo -i` 这类交互式命令没有退出码，不算失败；退出码非 0 只让这一台失败并拦后续阶段，同一台这个阶段里排在后面的命令仍照常执行（旧行为不变：只有 pending 才中止本机后续步骤）。
- **同一 `(档案, 主机)` 跨阶段复用同一个会话**（`cd` / `sudo -i` / `export` 跨阶段保留）：按需创建、放 `sessions` map；终端在这台**最后一次出现**之后才按 `keepTerminal` / 全局策略回收（成功但后面还有阶段先留着；`closeAll` 且失败会关掉、后续阶段重开）；单阶段旧任务与以前完全一致（成功按 `closeSuccess` 回收、失败保留现场）。
- **多档案连接**：每阶段按需 `ensureConnection(profile)`；同档案连接池复用（同档案多阶段不重复 MFA），不同档案各自登录一次。
- **停止 / 停止传播**：沿用「跑完当前这台再停」，剩下的主机 + 后续阶段标 `用户手动停止，未执行`；被引用任务通过 `aliasDeploy` 挂到父任务同一份 `RunningInfo` —— 树里显示运行中，**点它的 ■ 停止会置同一个 abort → 父任务在下一台前停**；单独再点它运行会被单飞锁挡住；被引用任务若已在别处运行，父任务开跑前直接拒绝。
- **开跑前一次性校验所有阶段**：档案不存在、堡垒机阶段没填目标机、循环引用、引用不存在/重名、顶层命令与 stages 混用、阶段未知字段（`stages[i] 有未知字段「…」`）…有错直接弹出来，**一台都不跑**（不会跑到第 2 阶段才发现写错）。
- **调用另一个任务**：阶段写 `{ "task": "备份 A" }`（按文件名 id 优先，其次任务名；重名报错列候选）。被引用任务可以是单阶段/多阶段/流水线，展开成阶段插进来并加名字前缀（`备份 A · 停服`），报告/树里标「来自任务」；引用阶段只能写 `name`/`task`/`continueOnError`；**循环/自引用检测**（`A → B → A` 报错）；递归高危扫描（确认框按阶段列出）；被引用任务里再引用（嵌套）也会展开并进单飞锁/停止传播。
- **报告**：多阶段任务按 `任务 → 阶段 → 主机 → 步骤` 分组（`### 阶段 1/2：…（档案 A机 · 直连 · 来自任务「…」；上传：…）`、`#### 主机`）；汇总计数口径改「阶段 × 主机」（单位「项」，同一台机器出现在多个阶段各算一项）；命令非 0 退出码标 `· 退出码 N` + 警告块；`⏹ 未执行` 区分「已停止」/「上一阶段失败」；旧单阶段/批量报告排版不变。`lastReport.unit`（`台`/`项`）写进 `last.json`，提示文案/发给 AI 同步用「项」；「重跑这台」在多阶段任务里 = 重跑包含该主机的所有阶段（`filterPlanForHosts`；仍是整台重跑）。
- **树**：多阶段 description `2 阶段 · 3 台次 · A机 → B机`（运行中 `运行中 1/3 · …`）；tooltip 逐阶段列档案/目标机/上传/来源/失败继续，配置问题（含缺档案、堡垒机阶段没填主机）标 `⚠️ 配置有误` 并写原因（与开跑前校验同口径）；运行中状态栏/树进度 `部署 2/5 · 阶段 2/3`。
- **schema**：`stages` + 阶段字段（`additionalProperties: false`，编辑器标红未知字段；阶段 `preCommand`/`script` 同样支持数组/字符串）；`required` 从 `["name","profile"]` 放宽为 `["name"]`（stages 写法可省顶层 profile）；新增「跨档案 A→B」「调用另一个任务」两个 defaultSnippets。
- **右键文件「加入部署任务」**：以前只会往顶层 `uploads` 追加 —— 对多阶段任务会变成「顶层 uploads 与 stages 混用 → 报错」。新增 `addUploadToTaskText`（纯函数，保留 JSONC 注释/格式）：单阶段照旧改顶层；多阶段自动加到唯一内联阶段，多个内联阶段弹 QuickPick 让你选；引用阶段不能加（提示去被引用的任务里加）；重复加同一文件不重复；任务文件 stages 有错时拒绝硬改。
- **文档**：README 新增「多阶段 / 跨档案 / 调用另一个任务」一节 + 部署报告/侧边栏运行说明/JSON 模板字段表更新；`deploy.ts` 文件头中文说明补 stages 全字段。

**实现**：新增 `core/deployPlan.ts`（`buildDeployPlan`：stages/引用展开、继承、前缀、循环检测、重名/缺失报错、`parseErrors` 合并；纯函数 `stageTargets` / `shouldStopAfterStage` / `stageSucceeded` / `judgeDeployFailure` / `judgeUploadFailure` / `filterPlanForHosts`）；`deploy.ts` 严格解析 `stages`（未知字段/类型/空 task → `parseErrors`）+ `addUploadToTaskText`；`deployRun.ts` 重写执行器（预校验 → 单飞锁/别名 → 高危确认 → 阶段×主机循环 → 会话复用 → 终端收尾 → 失败门控/停止 → 报告），`runCommandLines` 记录 `exitCode`，`askKeepTerminals` 改按 `(档案, 主机)` 精确匹配，`addFileToDeployTask` 按阶段追加；`deployRunning.ts` 新增 `aliasDeploy`；`deployReport.ts` / `deployReportView.ts` 阶段分组/退出码/未执行原因/面板阶段标签；`deployTree.ts` 阶段摘要/错误/tooltip + `extension.ts` 传 profiles；`schemas/deploy-task.schema.json`。

**行为变化（旧任务也会感受到，属修正）**：命令退出码非 0 / 没等到结束标记 / 上传失败，以前这台仍算 ✅ 成功（只是报告里有警告/无输出），现在算 ❌ 失败（报告 `**失败原因**` 写清哪条命令退出码多少）——否则「阶段失败拦后续」无从谈起；单阶段任务没有后续阶段，但 `closeSuccess` 会因此保留失败现场终端（以前会当成功关掉）。`sudo -i` 等无退出码命令、上传 `skip` 跳过同名，仍不算失败。e2e 验证时 `gate` 任务 `false` 后 `echo after-false` 仍执行，报告如实记录。

**测试**：新增 47 条（测试总数 973 → 1020；Windows 与 WSL Debian / Node 22.23.4 全绿）：

- `deployPlan.test.ts`（25）：旧任务兼容/缺 profile、stages 内联/继承/覆盖/默认名、顶层命令混用报错、空 stages、parseErrors、空阶段/重名提示、按 id/名称引用、name 覆盖、多阶段引用前缀、嵌套引用、自引用/A→B→A 循环、引用不存在/重名、引用阶段多余字段、continueOnError 继承、`stageTargets`、`shouldStopAfterStage`/`stageSucceeded`、`judgeDeployFailure`（退出码/ pending/交互式/多原因）、`judgeUploadFailure`（skip/overwrite/rename/报错）、`filterPlanForHosts`（含直连按档案 host 匹配）；
- `deploy.test.ts` +11：stages 字段归一、未知字段/类型错进 parseErrors、stages 非数组/坏项、assetId 空白/userChoice 空串、旧任务 parseErrors 不出现；`addUploadToTaskText`（单阶段顶层/单内联阶段自动/多内联阶段 choices 与重复不叠加/引用阶段报错/全引用报错/文件有错拒绝硬改）；
- `deployReport.test.ts` +3：阶段分组/跨档案/计数「项」/未执行原因、退出码标出+警告块、多阶段混批量报告；
- `deployReportView.test.ts` +1：`stageNo`/`stageName`/`stageCount`/`profileId`/`exitCode` 进面板数据、HTML 阶段标签与退出码提示、未执行区分、脚本仍可解析；
- `deployTree.test.ts`（6）：阶段摘要/台次/档案顺序、运行中进度与 ■、引用来源、配置错误（缺档案/缺目标机/循环）、旧任务原样、Provider 解析引用；
- `deployRunning.test.ts` +1：`aliasDeploy` 共享运行状态 + 停止传播 + 注销。

真机 e2e（2026-12-23，`root@66.85.92.49`，扩展 runtime 走 vscode 桩 + 假终端，**64/64 通过**）：旧单阶段照旧；同档案两阶段复用会话（`cd /tmp` + `export` 跨阶段保留、只开 1 个终端）；跨档案 A→B（A 写文件 B 读到、各开 1 个终端）；引用另一个任务（展开/前缀/来源/跨任务会话复用）；`false` 退出码 → 阶段 2 整段未执行、B 终端不开、远端文件不存在、报告 0/2 项；`continueOnError: true` → 阶段 2 照跑；用户停止 → 当前这台跑完、后续阶段未执行；**停被引用任务 → 父任务一起停**（`isDeployRunning` 共享、注销干净）；7 类配置错误均在开跑前拒绝且 0 终端；单飞锁（自己/被引用任务）；报告落盘 + sidecar/last.json 单位「项」+ 面板 + 「重跑这台」（多阶段按阶段重跑、失败仍拦后续）。

## 0.4.21

### 新增：连接调试 `-v / -vv / -vvv`（等价 `ssh -v/-vv/-vvv`）—— 卡住时看「卡在哪一步、在等什么」

按 2026-12-23 反馈："加一个 -vvv 模式，这样我也方便去调试，看到底卡到哪里了"。

**为什么单独一套**：原 `bastion.verboseLog` 只 gate 了 zmodem 几行；连接阶段（代理 / TCP / KEX / 认证 / MFA / 堡垒机菜单）卡住时是**静默**的 —— CLI 只有一行 `连接 user@host …`，扩展只有成功/失败几句，看不出在等谁、等了多久；而 `ssh -vvv` 的协议级日志平时又太吵。所以做成与 ssh 对齐的三级（只加日志，不改任何超时与连接流程）：

- **`-v`｜阶段时间线 + 等待心跳**（最值钱）：
  `▶ 连接 root@host:22（档案 x）` → `▶ 等 TCP 建连（host:22；上限 60s）` → `✔ TCP 建连（265ms）` → `▶ 等 SSH 握手（KEX / 算法协商）` → `✔ …` → `▶ 等 SSH 认证（密码认证；上限 60s）` → `✔ …` → `▶ 等 打开 shell 通道（PTY）` → `✔ …` → `▶ 等 shell 提示符（…；上限 8s）`（扩展侧还有 `▶ 等 菜单提示「主菜单」`、`▶ 等 用户输入密码（弹窗）` 等）；
  进入等待超 5 秒，每 5 秒打 `⏳ 仍在等 X（已 12s / 上限 60s）`；超时/失败打 `✘ X 超时/失败（已 Ns）：原因`；嵌套等待（认证里的 MFA）**心跳只打最内层**；
- **`-vv`｜细节**（`·` 行）：代理来源/隧道、认证方式（密码/私钥/agent）、服务器 banner、`keyboard-interactive` 提示数、MFA 等待、主机指纹、错误级别、重试次数；
- **`-vvv`｜+ ssh2 协议级日志**（`ssh2> ` 前缀，约 70 行/次连接）：`Socket connected`、`Remote ident`、算法协商、认证方法尝试、服务端 debug 原文 —— 就是 `ssh -vvv` 的等价物；
- **脱敏**：日志本身不写密码/口令/动态码；每行输出前还会把已知的密码/口令/动态码再抹成 `***`（长度 ≥3 的已知值）；ssh2 自身的 debug 也不含密码/密钥；
- **卡住之后再开也行**：级别是动态读的 —— 连接卡着时改设置/跑命令，最多 5 秒就能看到等待心跳（`-vvv` 的 `ssh2>` 协议行要重连一次才挂上：ssh2 有 260 处 debug 回调，平时挂上等于白拼字符串）。

**入口**

- **扩展**：命令 **「BastionShell: 连接调试日志（-v / -vv / -vvv）…」**（QuickPick 选级别 / 打开输出面板 / 打开调试日志文件）+ 设置 `bastion.debugLevel: off|v|vv|vvv`；输出到「输出 → BastionShell」，同时落盘 `~/.bastionshell/logs/bastion-debug.log`（>5MB 轮转 `.1`）；
  旧 `bastion.verboseLog: true` 兼容映射到 `-vv`（两者同时给取较大；命令里选「关闭」时若它还开着会一并关掉，否则「关闭」名不副实）；
- **CLI / 桌面**：所有命令都认 `-v / -vv / -vvv`（`run` / `connect` / `serve` / `ui`；放命令前后都行、可叠加 `-v -v -v` = `-vvv`）+ 环境变量 `BASTIONSHELL_DEBUG=1|2|3|v|vv|vvv`（与旗标取较大；桌面壳/脚本透传用）；日志走 stderr（不污染终端 stdout）；`--exec` 的命令值哪怕叫 `-v` 也不会被当旗标摘掉；
- 扩展侧菜单/弹窗等待也打了点：主菜单、「输目标机后」、选资产弹窗、等密码/私钥口令弹窗、等 shell 提示符 —— 卡在哪一步一眼可见（原有「菜单导航」日志保留）。

**实现**：新增 `core/connectionDebug.ts`（级别解析 `-v/-vv/-vvv`/env、`stripDebugFlags`、`maskSecrets`、`DebugTracer`：相对耗时 `[+1234ms]`、等待心跳/嵌套暂停、`failActive` 收尾、`ssh()` 转发、`effectiveDebugLevel` 兼容旧设置）；扩展 `log.ts`（级别 + 落盘）、`connection.ts`（`connect/handshake/keyboard-interactive/ready/error/close` 事件打点 + MFA 等待）、`sessions.ts`（菜单/弹窗等待）、`extension.ts` / `configCmd.ts`（命令 + 设置同步）；CLI `engine/connect.ts`、`engine/session.ts`（等 shell 提示符）、`cli/main.ts`（旗标/环境变量/usage）；`package.json`（设置 + 命令 + activationEvents）。

**测试**：新增 26 条用例：

- `connectionDebug.test.ts`（13 条）：级别解析、`-v/-vv/-vvv` 叠加与 env、`stripDebugFlags`（`--exec -v` 保留）、脱敏、时间线/心跳/嵌套等待/超时/中途开级别/动态默认级别、`effectiveDebugLevel`；
- `logDebug.test.ts`（6 条）：off 不落盘、落盘时间戳、`-vv` 门控（`logVerbose`/`logDebug`）、关闭后不写；
- `connectionDebugCmd.test.ts`（4 条）：命令写设置、兼容旧 `verboseLog`、当前级别显示、打开面板/文件；
- `connectionDebugSsh.test.ts`（3 条，本地假 SSH 服务器跑**真 ssh2 握手**）：阶段时间线 + MFA 等待 + `ssh2>` 行 + 密码/动态码不落日志；认证失败 `✘ SSH 认证 失败` 收尾；**只 accept 不回字节**的 TCP 服务器验证「卡住后中途开 `-v`，5 秒内出 `⏳ 仍在等 SSH 握手`」。

真机 e2e（2026-12-23，`root@66.85.92.49`）**35/35 通过**：`run -v` 阶段行齐全且无 ssh2 行；`run -vvv` 73 行 ssh2（`Socket connected` / `Remote ident: SSH-2.0-OpenSSH_9.9` …）；`BASTIONSHELL_DEBUG=vv` 拒绝连接 → `✘ TCP 建连 失败（…）：…ECONNREFUSED`；假 socks5 只 accept 不回 → `⏳ 仍在等 经代理建立隧道（已 5s / 10s）` → `✘ 经代理建立隧道 超时（15.0s）：…握手超时（15s）`；全程未出现密码。

## 0.4.20

### 修复：性能监控在"看文件/不在会话终端"时还显示最后一个会话的资源

**反馈**（2026-12-22）："我不在任何终端界面，现在在看文件呢，底下还显示着（最后一个会话）—— 不合适。"

**原因**：`activeSession()` 在焦点不在终端时会回落到「最近一次会话」（`lastBastionTerminal`）；VS Code 的 `window.activeTerminal` 也是"没终端聚焦时返回上一次的终端"，所以光靠它区分不了"在终端里"还是"在看文件"。

**改法**：
- 新增 `isUserViewingSession(vt)`：**编辑器区模式**（`bastion.terminalLocation` 默认）看 `tabGroups.activeTabGroup.activeTab` —— 当前标签页是终端标签（`TabInputTerminal`）且活动终端是这个会话 → 显示；看文件/设置/别的编辑器/别的终端 → **隐藏并停止采样**；
- 切回会话终端标签页：**立即**恢复（监听 Tab / 终端 / 编辑器变化事件，不等 2 秒 tick）；折线历史与上次快照保留（隔 >30s 自动按"太旧"处理，CPU 重新等一次差值）；
- **底部面板模式**（`terminalLocation: panel`）VS Code 没有"焦点在面板还是编辑器"的 API → 保持"活动终端是它就显示"（best effort；README 写清）；
- 命令面板里调「性能监控详情」而当前不在终端界面：顶部提示"当前不在会话终端界面（底栏已隐藏）"，仍可看最近一次采样；
- 停止采样期间不跑 exec（省掉远端/连接开销）；切到别的编辑器时底栏那几格整组消失（CPU/内存/网络一起）。

**测试**：新增 `monitorView.test.ts` 4 条（活动终端不是会话→隐藏；编辑器区：终端标签→显示、看文件→隐藏、无标签页→隐藏；面板模式→活动终端即显示；无 Tab API 老版本→旧行为）；测试桩补 `TabInputTerminal`。

### 修 CI 一直红（仅测试代码，产品行为不变）+ 清掉仓库根 6 个旧发布稿

- **CI 从 12-02 起一直红的根因（两个，一次说清）**：
  1. 12-02 的 `c51fed3` 在 `systemAuth.test.ts` 里断言了 `USERNAME` 环境变量（Windows 才有）→ Linux 必挂；`0.4.3` 已改成注入环境变量，这条已修；
  2. 同一天 `0599238`（mac helper）又加了一条 `findSwiftc({ PATH: '' }) === null` —— 但 `findSwiftc` 在 PATH 查不到时会**回退查固定路径** `/usr/bin/swiftc`、`/usr/local/bin/swiftc`，而 **GitHub `ubuntu-latest` 镜像预装了 Swift（`/usr/local/bin/swiftc` 软链）** → 在 runner 上必挂。本地 WSL 没装 Swift → 一直绿，所以上一次“修 CI”漏了它，CI 从 `#129` 到 `#156` 一直红；
  - **修法**：`findSwiftc(env, { fixedPaths?, exists? })` 把固定路径与存在性判断做成可注入（和 `pickAgent` 同一个模式；不传 = 原行为）；测试注入 `{ fixedPaths: [], exists: () => false }` 验证“都没有 → null”，另补两条：固定路径命中（模拟 runner 环境）、默认固定路径没被改坏。
  - 验证：本地 WSL + Node 22 干净克隆 / 全新 HOME 跑 `npm test` 全绿；推送后由 GitHub Actions 验证。
- **清掉仓库根 6 个 `RELEASE-*.md`**（0.3.11 / 0.3.12 / 0.3.13 / 0.3.15 / 0.3.16 / 0.3.17）：那是 0.3.x 发版时给 GitHub Release 正文用的旧稿；对应 Release 都已发布，0.3.19 起 Release 正文早已自动生成；`.github/workflows/ci.yml` 的 release job 找不到 `RELEASE-<版本>.md` 会自动回退「附注 tag → 自动生成」，不受影响。`.vscodeignore` 里 `RELEASE-*.md` 保留（以后想写发布稿再放根目录也不会进 vsix）。

## 0.4.19

### 修复：SFTP 传输不进传输历史（`bastion_write` / `push` / `pull` / `read` + 直连人工上传/下载）

**原因**：传输历史只由 zmodem 事件驱动（`trackTransfer` 只被终端 `onZmodemEvent` 调用）。直连会话默认走 SFTP（不占终端、不经过 zmodem 事件流），于是这些传输**从来没记过**——历史里最后一条还是 11-20 走 rz 的那批。

**修法**：
- `transfer.ts` 新增 `recordSftpTransfer()`（成功/失败都记；`TransferRecord` 增加 `method: 'sftp'|'rz'|'sz'`、`remotePath`、`note`；zmodem 记录也补上 `method`）；列表描述带 `· SFTP` / `· rz` / `· sz`，tooltip 显示通道 / 远端 / 备注；
- **AI 路径**：`transferSessionOf()` 里包一层 `sftpPut` / `sftpGet` → `bastion_write`、`bastion_push`、`bastion_pull`、`bastion_read` 全部覆盖；
  - write/read 的临时文件**不记 localPath、不给重试**（备注说明）；push 失败且源文件还在 → 给重试；pull 记落盘路径；`unsupported`（通道打不开）不记，避免回退 rz 后一次上传两条；
- **人工路径**：`terminal.upload()` / `download()` 的 SFTP 分支也记（上传失败带 retryPaths；下载不提供重试）；跳过同大小文件、断点续传写进备注；
- 历史文件旧记录（没有 `method` 字段）显示不变，tooltip 标「zmodem（旧记录没写通道）」。

**测试**：`transfer.test.ts` 加 2 条（`recordSftpTransfer` 入库/落盘/树节点文案；zmodem 带 method + 旧记录兼容）；新增 `sftpHistory.test.ts` 5 条（write 临时文件隐路径/不给重试、push 成功与失败重试、unsupported 不重复记、read 临时路径、pull 成功与失败）。
真机 e2e（直连测试机，2026-12-22）：人工 upload/download + AI write/push/read/pull 共 6 条全部进历史并落盘（含 SFTP 标记、远端路径、AI 写入/读取备注、跳过同大小文件备注）。

## 0.4.18

### 性能监控补完：底栏加「网络」，阈值变红/黄真正生效（可配）

按 2026-12-22 反馈（截图：`内存 69% 1.2G/1.8G` 没变色）：

1. **"没红"的根因**：之前用 `statusBarItem.warningForeground` / `errorForeground` 设前景色 —— 在默认深色主题里这两个颜色都是**白色**（和状态栏默认文字一样），设了等于没设；而且内存阈值当时是 80/90，69% 本来也没到。
   现在改用 VS Code 唯一允许的 **背景色** `statusBarItem.warningBackground` / `errorBackground`（设了它会自动配好前景色），整格变黄/变红，一眼可见；
2. **阈值默认值调整**：内存 **≥65% 黄 / ≥70% 红**（按"内存 70% 要红"）；CPU 保持 ≥70% 黄 / ≥85% 红；四个阈值都可在设置里调（`bastion.monitor.cpuWarnPct` / `cpuErrorPct` / `memWarnPct` / `memErrorPct`，写反/越界自动纠正）；
3. **底栏加网络**：`$(cloud) ↓ 1.2 MB/s ↑ 34 KB/s`（流量最大的非 lo 网卡，和悬停明细同源）；第一次采样显示 `↓ … ↑ …`，第二次起出速率；暂停时与内存一起收起；
4. 阈值改了立即重画（不用等下一次采样）；悬停 tooltip 里写明当前阈值。

**测试**：新增阈值/等级用例（默认值、69% 黄 / 70% 红、CPU 70/85、写反/越界/NaN 纠正）。真机 e2e 沿用 0.4.17 的通道验证（独立 exec 通道不碰终端）。

## 0.4.17

### 新增：底栏性能监控（像 MobaXterm 那样看直连 Linux 的 CPU/内存/负载/网络/磁盘）

**只做 VS Code 底栏、不开 webview**（按你的要求）：

- 底栏两格（默认开，可 `bastion.statusBarItems` 去掉 `monitor`）：
  - `$(pulse) CPU 12% ▁▂▃▄▅▆▇▆▅▄` —— **文本折线**（8 级方块 `▁▂▃▄▅▆▇█`，最近 10 次采样；不足用 `·` 占位）；
  - `$(server) 内存 61% 3.1G/7.8G`；
  - 阈值变色：CPU ≥70% 黄 / ≥85% 红；内存 ≥80% 黄 / ≥90% 红；（0.4.18 按反馈调整：内存改为 65/70、改背景色、加网络）
- 悬停看完整明细（CPU 每核、内存/Swap、负载、网络 ↓↑ 速率、磁盘 `/`、30 点折线）；
- 点击 → 原生 QuickPick 详情（每核、负载、网络（流量最大的非 lo 网卡）、磁盘、采样次数）+ **暂停/继续** + 采样间隔设置入口；
- **只对直连 Linux 会话**生效：堡垒机会话不显示（exec 落在堡垒机，不是目标机）；非 Linux（没有 `/proc`）不显示；没连上/断开不显示；
- **不碰终端**：采样走同一条已认证连接上的**独立 exec 通道**（`SharedConnection.execReadOnly`，非交互、不占 PTY、不用哨兵/静默判定），不打断用户/AI 正在跑的命令；固定只读命令（`cat /proc/stat|meminfo|loadavg|net/dev|uptime` + `df -Pk /`），免 root；
- 第一次采样只出内存/负载（CPU% 与网络速率要前后两次差值）；两次间隔 >30 秒按"太旧"跳过 CPU/速率；计数器回绕/重启安全；
- 连续 3 次失败或非 Linux → 本会话不再尝试（日志说明原因），不每 2 秒敲一次；采样期间串行（不重叠）；
- 设置：`bastion.monitor.enabled`（默认 true）、`bastion.monitor.interval`（默认 2000ms，1000–10000）。

**为什么是文本折线**：VS Code 状态栏只能放文字 + codicon（查过本机 codicon：`pulse`/`server`/`graph` 有，`bar-chart`/`speedometer`/`line-chart` 没有），放不了图片/SVG；详情放 tooltip + QuickPick。

**测试**：新增 9 条纯逻辑用例（解析 /proc/stat、meminfo 回退、net/dev 去 lo、df、nosys；CPU/每核/网络差值；>30s 与回绕；sparkline；格式）。
真机 e2e（直连测试机，2026-12-22）：终端里正跑 `sleep 4` 时并发走独立 exec 采样两轮 → 采到 CPU 2.2%、内存 462M/1.9G、eth0 778 B/s / 2.5 KB/s、磁盘 14%；
终端里的 `sleep` 正常结束、终端未被 `::stat` 污染；3 条并发 exec 全 ok；`execReadOnly` 超时 300ms 正确返回 timedOut 不挂住。

## 0.4.16

### 新增：从 `~/.ssh/config` 导入连接档案（只读、单向）

客户习惯用 `~/.ssh/config`，不用再一个个手录：档案视图标题栏按钮 / 命令 **「BastionShell: 从 ~/.ssh/config 导入档案…」**。

- **只读单向**：只读 config → 写 `profiles.jsonc`；不写回 `~/.ssh/config`、不复制私钥、不落密码；不自动连接；
- **先预览再写**：多选列表（别名 → user@host:port · 认证方式）；**同名档案默认不勾**，勾了同名的再问「覆盖同名 / 跳过同名」；其它档案一个不动；重复运行 = 已有跳过、新增追加；
- 解析对齐 OpenSSH：**按文件顺序、先到先得**（`Host *` 放末尾才是兜底）、`Host a b` → 档案 a + 别名 b、`Include` 就地展开（相对目录/通配/防环）、`Match` 跳过提示、通配 Host 块只供默认值；
- 认证兜底对齐 OpenSSH：`IdentityFile`（`~`/`%d`/`%h`/`%r` 展开；多个只取第一个存在的）→ 默认密钥 `id_ed25519`/`id_ecdsa`/`id_rsa` → 系统 agent → 密码；`IdentitiesOnly` 语义天然一致；
- **`ProxyJump` / `ProxyCommand` 的主机默认跳过并在结果里列出**（暂不支持跳板链；导成直连可能连不上/绕过必需跳板）；`LocalForward`/`DynamicForward` 只提示不导；`StrictHostKeyChecking`/`UserKnownHostsFile` 不跟随（固定 `~/.ssh/known_hosts`，客户已有信任记录直接复用）；
- 别名与已有档案（名字/别名）冲突时丢掉该别名并提示，不制造歧义；
- 设置 `bastion.sshConfigPath` 可指定别的 config 文件；文件不存在时让你选文件。

**测试**：新增 11 条解析/合并用例（基本映射、先到先得、通配、Include 就地展开、IdentityFile 多/缺、代理兜底、Proxy* 跳过与 none、Match、多别名+CRLF/BOM/引号/Key=Value/行尾注释、转发/主机指纹提示、merge 覆盖与别名冲突）+ 6 条命令级用例（首次导入、默认不勾同名、覆盖、跳过、取消、文件不存在）。
真机：用 `ssh -G` 对照验证了 `Host *` 先到先得、`HostName=`、行尾 `#` 注释、引号值、相对 Include 目录的语义（2026-12-22）。

## 0.4.15

### 多窗口：AI 端点（MCP 固定端口）的主导权看得见、可切换、能自动接管

**问题**（2026-12-18 排查确认）：每个 VS Code 窗口各起一个 MCP 端点。固定端口 39311 被第一个窗口占住，
后开的窗口退到随机端口；但**每个窗口都会把 `actualPort`/`url` 写进共享的 `mcp.json`（后写覆盖）**。
于是「占 39311 的窗口」和「`mcp.json` 指向的窗口」可能不是一个 ——
DSH 工具（固定连 39311）落到 A 窗口、DSH 面板（读 `mcp.json`）连到 B 窗口（或 A 关掉后的死端口），
表现就是"AI 会话开在另一个窗口""面板空的""关掉窗口后 AI 连不上"。

**这一版：**

- **只有主导窗口（占住固定端口的）写 `mcp.json` 的 `url` / `actualPort` / `ownerPid` / `ownerName`**；副窗口不再覆盖；
- **底栏新增「AI 端点」格**（`$(radio-tower) AI: 本窗口` / `AI: 另一个窗口名`）—— 一眼看出 DSH 现在连谁；可在 `bastion.statusBarItems` 里用 `mcp` 开关；
- **新命令「让 AI 连到这个窗口（切换 AI 端点）」**（点底栏那格也行）：写 claim 信号 → 旧主导窗口 watchdog 让出固定端口（退随机端口，继续给自己的 Copilot 用）→ 本窗口严格绑定固定端口、更新 `mcp.json` → DSH 与面板立即一致；
- **自动接管**：主导窗口关掉/崩了后，其它窗口约 1 秒内发现固定端口空出 → 自动接管（停随机端点、绑固定端口、刷新 VS Code 的 MCP 定义），DSH 不用手动重启；
- **自我修复**：主导窗口发现 `mcp.json` 的 owner/url 不是自己（被旧版本窗口覆盖、文件被删）→ 重写；
- 旧窗口卡死不让出时，切换命令会明确报"被「窗口名」(pid x) 占着"，不静默失败；
- 实现：交接/接管判断抽成纯函数 `core/mcpOwner.ts`（claim 新鲜度 + 每 tick 决策，5 条单测）；
  `startMcpHttpServer` 加 `strictPort`（抢不到固定端口就抛 `PortInUseError`，不悄悄退随机端口）。

**测试**：新增 5 条 `mcpOwner` 决策用例 + 1 条 `strictPort` 用例；改写「端口被占」那条（副窗口不再写主导字段）。
双进程真机模拟（两个独立进程加载真实 `mcpRegister`、共用一份 `mcp.json`，12 项断言全过：恰好一个主导 / 静置不抢 / 切换后旧主导让出 / 杀主导后自动接管并更新 `mcp.json` / 脏 `mcp.json` 启动即修正）；**两个真实 VS Code 窗口的界面点按未做**（无 GUI 自动化）。

## 0.4.14

### 按档案决定是否走代理（"有需要的才用，没需要的不用"）

0.4.13 已经能按档案写 `proxy`，但有个让人意外的行为：**VS Code 里设了全局 `bastion.proxy` 后，没写 proxy 的档案也会被代理走**。
这一版把语义补清楚：

- 档案 `proxy` 写 **`direct`**（也认 `none` / `off` / `直连`）→ **强制直连，无视全局**；
- 留空 → 跟随全局（全局没设 = 直连）；填 URL → 这个档案单独走它；
- 优先级：**CLI `--proxy` > 档案 `proxy` > 全局 `bastion.proxy` > 直连**，抽成 `resolveEffectiveProxy()` 一处实现，扩展与引擎（CLI/桌面）共用；
- 新建档案向导：代理那一问**不再预填全局值**（避免把全局地址烤进每个新档案），并说明"留空 = 跟随全局；direct = 强制直连"；
- 新增右键命令 **「设置这个档案的代理…」**（`bastion.setProfileProxy`）：改已有档案的代理不用再手改 `profiles.jsonc`；命令面板里搜也能用（会先选档案）；
- 全局设置 `bastion.proxy` 的描述同步更新（说清 direct 与档案优先级）。

真机回归：档案 `proxy: "direct"` + 全局 `socks5://127.0.0.1:7890` 时确实直连；档案写 URL 时走代理；`--proxy` 能覆盖档案。

## 0.4.13

### 新增：经本地代理连接（SOCKS5 / HTTP CONNECT）

直连国外机器慢的时候，让 **SSH 的 TCP 连接先走本地代理**（Clash / v2ray 的混合端口）再出去：

- 档案里写 `"proxy": "socks5://127.0.0.1:7890"`（或 `http://127.0.0.1:7891`），或全局设置 `bastion.proxy`；
  二者都有时档案优先；CLI 用 `--proxy` 覆盖（`serve` / `ui` 也吃）；
- **SOCKS5 把域名交给代理解析**（等价 socks5h，避免本机解析国外域名又慢又脏）；HTTP 走 CONNECT，支持 Basic 认证；
- 原理：ssh2 的 `ConnectConfig.sock` 接受一条已连通的流 —— 我们先跟代理握手拿到隧道，再从那条 `sock` 上跑 SSH。
  **认证、known_hosts、端口转发、堡垒机菜单全不变**；
- 错误分层说清楚：连不上代理 / 代理认证失败（SOCKS5 / 407）/ 代理拒绝目标 / 握手超时，不和 SSH 认证失败混在一起；
- 不支持的类型（socks4://、https:// 到代理、telnet 代理）在"格式校验"阶段就拒掉；
- 新建档案向导多了「本地代理」一栏（可选，留空 = 直连）。

**只加速第一跳**（我们 → SSH 服务器/堡垒机）；过了堡垒机之后的连接由堡垒机发起，与本地代理无关。
Clash 的 **TUN 模式**已经接管整机 TCP，不需要再配这个（配了会"代理套代理"，反而慢）。

### 测试

新增 6 条代理隧道用例（假 SOCKS5 / 假 HTTP CONNECT 代理 + 回显服务器）：无认证隧道、SOCKS5 用户名密码对/错、
HTTP CONNECT 的 200 与 407、CONNECT 应答后多带的字节不能丢（`unshift`）、代理连不上时是"连不上代理"。
真机验证：Clash 混合端口 7890 的 **socks5://** 与 **http://** 两种写法都经代理连上了测试机（扩展与引擎两条路径各验一遍）。

## 0.4.12

### 跟进 VS Code 新版本：`engines.vscode` / `@types/vscode` 一起定到 1.101

你装的是 **1.149.0**，而我们开发用的类型定义停在 1.136、`engines` 写着 `^1.99.0` —— 新 API 编译器看不见。

**这里有个硬约束**（vsce 打包会拦）：`@types/vscode` **不能高于** `engines.vscode`。所以「升级类型」必然
同时抬最低 VS Code 版本。权衡后定在 **1.101**：

- 这是我们 **MCP 自动注册**所需的最低版本（`lm.registerMcpServerDefinitionProvider` + `resolveMcpServerDefinition` 都在 1.101 定型）；
- 比抬到 1.146 的代价小得多（1.146 会把 1.101–1.145 的用户全砍掉）；
- `engines.vscode` 与 `@types/vscode` 都是 `1.101.0`，vsce 打包通过。

> 代价：**VS Code < 1.101 的用户收不到更新**（他们手上的旧版本仍可用）。如果你更看重覆盖面，
> 可以把两者一起退回 `1.99`，但那样 `resolveMcpServerDefinition` 只能靠手写类型断言。



### 新增：实现 `resolveMcpServerDefinition`（MCP 提供者的第二个钩子）

以前只实现 `provideMcpServerDefinitions`（把 URL+token 交给 VS Code 就完了）。问题是：

- 端点可能**还没起**（刚改过设置、刚重载扩展）→ VS Code 拿着定义去连，连不上；
- 端点**重启过**（token 变了）→ VS Code 手里还是旧 token，工具调用一水 401，而且很难看出原因。

现在 VS Code 在"真要启动服务"时会调 `resolveMcpServerDefinition`，我们在这个时机：

1. `ensureMcpServer()` **确保端点活着**（没起就拉起来）；
2. 交回**当前**的 URL 和 token，而不是复用它手里那份可能过期的定义；
3. 设置里关掉 MCP 时返回 `undefined` —— 明确告诉 VS Code"别启动"。

测试（新增 2 条）：端点被停掉后 `resolve` 能把它重新拉起并给出**当前有效**的 token；
关掉 `bastion.mcpEnabled` 时 `resolve` 返回 `undefined`。
## 0.4.11

### 改：UI 文案里的「堡垒机会话」统一成「会话」

这产品本来就是给堡垒机用的，"堡垒机会话"在**用户看得到的提示**里是废话，还把简单事情说复杂：

| 位置 | 改后 |
|---|---|
开广播时的提示 | 还没有**会话**，先连接一个再开广播输入。 |
快速切换 / 传输 / rsync / 发到 AI / MCP 返回 | 没有活动**会话** / 还没有**会话** |
MCP 工具标题与说明 | 「列出**会话**」、列出当前所有 BastionShell **会话** |
命令标题 / 配置项说明（package.json） | BastionShell（**会话**）、把**会话**通过 MCP 暴露… |

**一处保留区分**：`quickCmd` 的「当前激活的终端不是堡垒机会话」改成「**不是 BastionShell 终端**」——
那句话是在区分"这是不是本扩展的终端"，只说"不是会话"会失去信息。

纯代码注释和 README 里的"堡垒机会话"**没动**：注释用户看不到；README 那是解释产品定位的语境。
## 0.4.10

### 改：右侧面板重新排布 —— 常用动作置顶

以前"复制 MCP 配置 / 新建连接 / 凭据"这些只能去命令面板找，面板最上面直接是会话列表。现在：

```
快捷操作   [＋ 新建连接] [▷ 连接] [⧉ 复制 MCP 配置] [🔑 凭据]
           [⇄ 切换会话] [↑ 上传覆盖：跳过] [📄 传输历史] [🖥 打开日志]
会话 (N)                       ← 自己滚动（0.4.8）
AI 与会话 (N)
传输 / 部署 / 端口转发
开关                            ← 原来的「快捷操作」其实混着状态开关，改名并只留开关
```

- **动作**（新建/连接/复制配置/凭据/切换会话/上传覆盖/传输历史/日志）全部置顶，一眼能看到；
- **开关**（广播输入、广播模式、部署后保留终端、个人习惯、停止全部转发）放到底部单独一节 ——
  它们是"当前是什么状态"，和"点一下做件事"不是一类；
- 没有会话时的空状态改成引导：「还没有会话 —— 新建一个连接，或点上面『连接』选已有档案」。
## 0.4.9

### 修：点「Bastion 未连接」打开的是**左侧**容器，应该是**右侧**「总览与进度」

0.4.8 里我把它指到 `workbench.view.extension.bastion`（左侧活动栏容器）—— 错。
总览视图在 **secondarySidebar**（右侧面板）里，正确入口是 `bastion.showOverview`
（它执行 `bastion.overview.focus`，和已连接时点会话格走的是同一条）。

顺手把 0.4.8 加的 `bastion.revealSidebar` 命令**删掉** —— 留着一个"打开左边侧边栏"的入口只会误导。
## 0.4.8

### 改：点「Bastion 未连接」不再发起连接，改为**打开侧边栏**

以前那一格是状态指示，点一下却直接进连接流程 —— 想看一眼档案/凭据也得先连一台，很别扭。

现在：点击 → **展开 BastionShell 侧边栏**（连接档案/部署/快捷命令…那个容器），**不发起任何连接**。
tooltip 也改成「点击打开 BastionShell 侧边栏（不会新建连接）」，免得点下去前不知道会发生什么。

要连接仍然走：命令面板「BastionShell: 连接」、侧边栏里点档案、或终端里的 `/ui` 面板。

### 改：总览面板的「会话」列表自己滚动

8 条会话时整块列表会把下面的「AI 与会话 / 传输 / 部署 / 转发」挤出屏幕。现在会话区独立滚动
（`max-height: 46vh`），下面几块始终可见；卡片本身不各自滚（那样更乱）。
## 0.4.7

### 修复：填了 `.pub`（公钥）时报「privateKey value does not contain a (valid) private key」

真机（2026-12-11）：1Password 用户把 `sakis2026-1password.pub` 填进了「私钥路径」，
连接报的是 ssh2 的内部错误 —— 完全看不出"你填的是公钥"。

现在：

- **公钥当公钥处理**：路径以 `.pub` 结尾、或者文件内容以 `ssh-ed25519 AAAA…` / `ssh-rsa AAAA…` 开头
  → 不当私钥读，**自动走系统 SSH agent**（1Password 那条路），日志里写清"私钥路径指向的是公钥"；
- **agent 也没有**时，报的是人话：「私钥路径填的是公钥（…）—— .pub 不能当私钥用；如果用 1Password / OpenSSH agent，请把 privateKeyPath 清空」；
- **新建档案的向导**也拦一下：选到 `.pub` 会提示「这是公钥，不能用来登录」，给两个按钮：
  「重新选私钥」/「留空（用 agent）」；
- CLI 侧同样生效（`engine/connect`）。

> 记住一句话：**用 agent 就把「私钥路径」留空**。留空 = 交给 1Password/OpenSSH，填了 = 读那个文件。

### 测试

888 项（新增 4 条：`.pub` 后缀、OpenSSH 公钥内容、三种分类、改名后的公钥文件也认）。
## 0.4.6

### 新增：「streamableHttp」类型的配置片段（给类型下拉只有这几种的客户端）

有些 MCP 客户端的「快速创建」面板把传输类型枚举成 **`streamableHttp`**（还有 stdout / sse），
只认这个字面量 —— 我们给的是 `http`，它会说"未知类型"。

命令「**BastionShell: 查看 MCP 端点**」多了一项 **复制「streamableHttp」类型配置**，
内容与原来那条一样，只是 `type` 写成 `streamableHttp`：

```json
{ "mcpServers": { "bastion": { "type": "streamableHttp",
  "url": "http://127.0.0.1:39311/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

**选型提示**（这个下拉里的三种）：

| 客户端里的类型 | 我们支不支持 | 说明 |
|---|---|---|
`可流式传输的 HTTP (streamableHttp)` | ✅ **选它** | 我们是 `POST /mcp` + `application/json`，属于 Streamable HTTP 的合法子集 |
`服务器发送事件 (sse)` | ❌ | `GET /mcp` 回 405（规范允许），我们不做服务端主动推送，没有 SSE 长连接 |
`标准输入/输出 (stdio)` | ❌（需要桥） | 我们是 HTTP 服务。只有 stdio 的客户端要用 `npx -y mcp-remote <url> --header "Authorization: Bearer <token>"` 桥一层 |
## 0.4.5

### 新增：用系统 SSH agent 认证（1Password / OpenSSH / Pageant）

私钥放在密码管理器里，**不用导出来**：

- 建一个**密钥认证**的档案、**私钥路径留空** → 连接时自动用系统 agent；
- Windows 找 `\\.\pipe\openssh-ssh-agent`（**1Password 和 Windows OpenSSH 共用这个命名管道**），
  找不到再试 Pageant；macOS 找 1Password 的 socket；Linux 找 `~/.1password/agent.sock` 与 `SSH_AUTH_SOCK`；
- 授权框由**密码管理器自己弹**（1Password 那句「允许 … 使用 SSH key」），私钥不进我们的进程；
- 想指定别的 agent：`BASTIONSHELL_SSH_AGENT=<路径>`（最优先）或 `SSH_AUTH_SOCK`；
- 连不上就明确报错，不会静默降级成密码。

**密码档案不会自动走 agent** —— 否则该问密码的时候会突然冒一个 1Password 授权框，用户不知道在问什么。
堡垒机档案（密码 + MFA）也不用 agent：MFA 只能人工输。

CLI 侧同样生效：`engine/connect` 在「密钥认证但没写私钥路径」时用 agent，也可以 `--agent <路径>` 覆盖
（空串 = 不用 agent）。

### 测试

884 项（新增 6 条：Windows 管道/Pageant、macOS 与 Linux 路径不串平台、`SSH_AUTH_SOCK`/`BASTIONSHELL_SSH_AGENT` 优先级、
`pickAgent` 跳过不存在的 socket 但**必须尝试命名管道**、`shouldTryAgent` 只对"密钥但没路径"成立）。
## 0.4.4

> 0.4.3 上线后的边界反馈（另一个 AI 实测出来的），都是"文档没说清"级别的小事 —— 但既然会让人困惑，就说明白。

### `bastion_read` 的三个边界，现在**运行时也告诉你**

- **`maxBytes` 有 1024 字节下限**：传 `maxBytes: 200` 实际按 1024 处理 ——
  以前只是静默抬高，现在返回里会写「你传的 maxBytes=200 小于下限，已按 1024 字节处理」。
  （为什么保留下限：传 10 字节读不到任何有用的东西，等于让人以为"读了却什么也没有"。）
- **`tail` 与 `offset` 互斥**：两个同时给**直接报错**（不再静默选 tail）。静默选一个的代价是
  "我以为它读的是中间那一段"，排查时最费时间。
- **单位统一**：大小现在都是「人类可读 + 精确字节」两个都给，例如
  `文件 211 KB（216064 字节），只回了尾部 1023 字节` —— 不会出现"上面 211 KB、下面 1023 B"的割裂感；
- **UTF-8 回退会说明**：截断点退到字符边界时，返回里会写「1023 略小于上限 1024：回退到了 UTF-8 字符边界」。

工具描述（AI 看到的那份说明）同步写上这三条，不必靠踩坑才知道。

### 测试

878 项（新增 3 条：tail+offset 互斥报错、maxBytes 下限说明、单位里带精确字节）。

## 0.4.3

### 改进：`bastion_read` 的默认值太大 + 缺"看尾部"

真机反馈（2026-12-10，读一个 1.2 MB 日志）：默认 256 KB 直接把 AI 的上下文塞满，而那 256 KB 里
99% 是 `seq` 那种一眼就知道的内容 —— 对双方都是浪费。

- **默认上限 256 KB → 32 KB**（够看配置、够看一段日志；要大就显式传 `maxBytes`）；
- 新增 **`tail: true`**：回**文件尾部**，这是"看日志"最高频的用法，比算 offset 实际得多；
- 新增 **`offset`**：配合 `maxBytes` 做分段读；
- 截断说明更准：现在会说清"**文件多大 / 回了哪一段（前 N / 尾部 N / 从第 X 字节起）/ 剩多少**"；
- **`sha256` 是"返回的这一段"的哈希**（不是整份文件的），文档和返回文案都写明了 —— 免得以为是整份的；
- 截断点落在多字节字符中间时**退到字符边界**（不会切出半个汉字变成乱码）。

### 修了 CI 一直红的原因（只有测试代码，产品行为没变）

两处，都是真错误：

1. **`systemAuth` 的"用户名预填"测试断言了 `USERNAME` 环境变量存在** —— 那是 Windows 才有的，
   CI 跑在 ubuntu 上必挂。改成**注入环境变量**验证逻辑本身（`DESKTOP-X\alice` / 无域 / 无用户名三种情况），
   任何平台都能跑。
2. **`mcpRegister` 的测试端口落在 49152+（Windows / Linux 的临时端口区）** —— 随便一个出站连接就可能占掉它，
   绑不上会**同时挂 5 条测试**，表现就是"偶发红、重跑又绿"（0.3.2 起就有，一直没定位到）。
   端口改到 20000–31000，两个平台都不在临时端口区。

验证方式：在干净的 Linux 副本里按 CI 步骤跑过 `npm ci` → `npm test` → `vsce package`，全过。

> ⚠️ **2026-12-22 更正**：这次只修掉了第 1 处（`USERNAME`），第 2 处当时没定位到 —— runner 预装 Swift 导致 `findSwiftc({ PATH: '' })` 断言挂，CI 实际从 `#129` 起一直红；根因与修法见 [0.4.20](#0420)。

### 没做：`run: true`

和 0.4.2 的判断一致（也得到对方实测确认）：把"写文件"和"执行"合并会把"意外的巨大输出"和"操作本身"
绑在一起，失败时分不清是哪一步。保持两步。

## 0.4.2

> 0.4.1 上线后，另一个 AI 用真实任务跑了上百次，反馈集中在三件小事上 —— 一起补了。

### 新增：`bastion_read`（读远端文件，内容原样）

`bastion_read({path, maxBytes?})` —— 走传输通道（SFTP 优先，没有就 sz）把文件拉回本地读，
**内容不经 TTY**，所以不会有命令回显、续行符、提示符混进来。

- 默认最多返回前 **256 KB**，超出会**明确说明被截断**（不会静默少给）；
- 返回里带 **sha256**，可以和手里的那份对比；
- 输出格式：先一行元信息（大小/sha256/截断提示），再 `--- 文件内容（路径）---`，然后原样内容。

### 新增：`bastion_write` 的两个小改进

- 返回里带 **sha256**（你发出去的那份内容的哈希）；远端是否一致仍由原有的"传完回读校验"负责；
- 新增可选 `chmod`：`bastion_write({path, content, chmod:"+x"})` 写完顺手改权限，
  省掉一步 `chmod`。模式只接受八进制（`755`）或符号（`+x` / `u+x` / `go-w`），
  其它一律**拒绝并警告**（绝不解把任意字符串拼进命令）。

### 说明：为什么没做 `run: true`（写+执行一步到位）

那会把"写文件"和"执行命令"两件事绑成一个原子操作，失败时说不清是写失败了还是执行失败了；
而且执行输出还得再走一遍终端。现在两步（`bastion_write` → `bastion_exec("bash /tmp/x.sh")`）
各自有明确的返回，排查时更清楚。真要省这一步，用 `&&` 串起来就行。

## 0.4.1

> 修的是"AI 跑了上百次命令后反馈最集中的两类问题"，外加一条**删除**。

### 新增：`bastion_write`（把内容写成远端文件，不经过 shell）

`bastion_write({path, content})` → 内容写到本机临时文件，再走 **SFTP（直连）/ rz（堡垒机）** 落到远端，
**完全不经过 TTY**。

为什么加它：AI 想写脚本/配置文件时只能 `cat > f <<'EOF' … EOF`，而 heredoc 里只要有一个没闭合的引号，
bash 就停在 `>` 续行等补齐，结束标记永远不出现 —— 工具看起来"卡死"，其实命令根本没执行。
用 `bastion_write` 写文件，引号、缩进、多行全都不用转义。

`path` 必须是**绝对路径**（相对路径会被拒绝，避免落到不可预料的位置）；写完要执行就 `bastion_exec("bash /tmp/x.sh")`，
需要可执行位再 `chmod +x`。

### 新增：命令卡在续行提示（`>`）时**立即收场并说明**

以前只能等到超时，AI 不知道 shell 卡在哪。现在 `bastion_exec` 收场时会看屏幕最后一行：
如果是 `>`（PS2 续行），就**自动发 Ctrl-C**，并返回「命令不完整（引号没闭合/heredoc 没结束），命令没有执行」+ 屏幕尾部。

### 新增：拿不到结束标记时，直接把屏幕尾部附在返回里

不用再手动调一次 `bastion_tail` —— 失败/无哨兵时返回里就带最后几行。

### 删除：base64 传输通道（上传分块 / 下载整段打出来）

从没遇到真需要它的场景，而它带来的是"隐藏的慢路径 + 一堆边界"（4 MB 硬上限、分块拼接、
payload 与回显混在一起要哨兵隔开）。现在只保留 **SFTP / rz / sz** 两条：

- 没有 SFTP、也没装 lrzsz → **明确报错**（告诉用户装什么，或让 AI 自己分块传），不再偷偷降级；
- 能力探测也不再问 `base64`。

### 测试

864 项（新增：`bastion_write` 的 4 条 —— 相对路径/空路径拒绝、内容里带引号也不会拼进 shell 命令；
续行识别的 1 组）。删掉 6 条 base64 通道的用例（通道已删除）。

## 0.4.0

> 0.3.22 之后的三批改动（凭据管理、本人验证、MFA 状态栏修复）都并进这一版 ——
> 中间那些版本号**没有单独发布过**，装 0.4.0 就是全部。

### 破坏性变更：删除「语言模型工具」（Copilot agent 直连）

`contributes.languageModelTools` 里的 8 个工具（`bastion_exec/connect/listSessions/listProfiles/habits/tail/push/pull`）
和 `extension.ts` 里的 `vscode.lm.registerTool` 注册**全部删除**。

- **MCP 一点没动**：13 个工具、端点 `~/.bastionshell/mcp.json`、token、鉴权、执行语义全部照旧，外部客户端已配好的不用改；
- **Copilot 改走 MCP**：扩展本来就用 `contributes.mcpServerDefinitionProviders` 把端点交给 VS Code，
  所以 Copilot 仍**零配置**可用（VS Code 1.101+；更老的版本用命令「查看 MCP 端点」手动配）。

### 新增：凭据管理面板（命令 `BastionShell: 凭据管理`）

以前"我到底存了哪些密码、哪个档案还用着、哪些是垃圾"全靠猜：扩展的密码在 SecretStorage（**不能枚举**）、
桌面的在 DPAPI，两边互不知道。现在有总入口：

- 每个档案一行：`名字 / 用户名@主机:端口 / 认证方式` + **密码**、**私钥口令** 各自「已存 / 未存」
  「存在哪（扩展 / 桌面 / 两边都有）」「什么时候存的」；
- 每行可 **设置 / 替换 / 查看 / 删除**（查看是把明文放进输入框一次性显示，不常驻），以及 **测试连接**；
- **孤儿凭据**单独一区：改名/删除档案后留下、界面上再也看不见的那些，能看到并清掉；
- **认证方式切换**做成动作（`改用密钥认证` / `改用密码认证`），会说明「已保存的密码可以保留，也可以现在就删」。

底层是**只存元数据**的共享清单 `~/.bastionshell/credentials.json`
（`key / kind / owner / updatedAt`，**不含明文也不含密文**），扩展与桌面各自在保存/删除时写入 ——
所以两边能并成一张表。清单坏了只影响显示，不影响连接。

### 新增：查看 / 修改凭据前，先验一次本人

Windows 上按可用性依次尝试：

- **Windows Hello**（WinRT `UserConsentVerifier`）→ PIN / 指纹 / 人脸。不需要打包原生 exe：
  脚本用 `-EncodedCommand` 交给系统自带 PowerShell 5.1，原因走环境变量、结果从 `BASTION_RESULT=` 取。
- 没配 Hello（服务器常见）→ **系统密码对话框**：`CredUIPromptForWindowsCredentials`（标题「Windows 安全中心」，
  和 Edge 查看密码时那类 UI 同源）+ `LogonUser` 校验 Windows 密码。**用户名预填当前 Windows 账号**
  （`CredPackAuthenticationBuffer`），你只需要输密码。同样不需要原生 exe（PowerShell 内联 C#，已验证可编译）。
  账号没有密码 / 是 Microsoft 账号或 Azure AD 时 `LogonUser` 会失败，会给出错误码对应的人话并回落本地 PIN。
- **兜底**：**本地 PIN**：首次点击引导设置（≥4 位），只存 **scrypt 哈希 + 盐**
  （`~/.bastionshell/vault-lock.json`），连续错 5 次冷却 30 秒；验证通过 5 分钟内不再问，关掉面板即重新上锁。

**macOS**：`LocalAuthentication`（Touch ID，失败回落登录密码），走 `native/bastion-auth` ——
**包里已经带了 universal binary**（arm64 + x86_64，ad-hoc 签名，真机编译出来的），装上即用；
万一包里没有则首次使用时用 `swiftc` 现场编译到 `~/.bastionshell/native/bastion-auth`；
SSH 会话里（没有图形桌面）会立刻拒绝并提示，不会干等。
（VS Code 扩展没有"安装时编译"，所以只可能是"发布时预编译"或"首次使用时编译"。）
**未验证**：认证面板在有图形会话的 Mac 桌面上实际长什么样 —— 只验证到编译、`--check`、SSH 快速拒绝。

用户**主动取消**或**密码输错**时直接停下，不会偷偷换成 PIN 或另一种弹窗（否则像"系统认证被绕过"）。

触发点只在**会读出或改密码**的动作（查看 / 替换 / 删除 / 切认证方式 / 清孤儿）；看列表、测试连接不要求。

> **边界**：这是一道**门禁**，不是加密层 —— 密码仍在系统钥匙串里，以你身份运行的程序照样能读。
> 要"没凭证连文件都解不开"，得走自加密 vault（未做）。

### 修复：清除已保存的密码「清了没用，下次连接还在用旧密码」

根因不是钥匙串没删，而是删了也没用：

- `SharedConnection` 自己捏着这次握手用的密码（`retryAuth` 沿用它，为的是"只重问动态码"）；
- 认证失败时 `authFailed = true` 让 close 回调提前 return，连接**不会**被连接池摘掉；
- 于是「钥匙串已空」+「池子里那条连接还带着旧密码」同时成立，`ensureConnection` 命中它就**既不读钥匙串也不弹输入框**。

修法：`core/connectionPool.ts` 的 `forgetConnection`（从池子摘掉；还有活通道就只摘不 `end()`），
在「清除已保存的密码」、认证失败无出路（取消 / 重试用尽）、已清除三条路上调用。

### 修复：档案改名 / 删除后，密码变孤儿

密码按**档案名**存（`bastion.pass.<名字>`），而 SecretStorage 不能枚举 —— 改名之后旧名字那份
**既清不掉也看不见**。现在保存档案时对账（`core/profileSecretMigration.ts`）：

- **改名**（旧名字消失 + 新名字出现 + `host/port/username/私钥路径` 一致）→ 密码/口令搬到新名字；
- **删除档案** → 顺带清掉那份密码，不留孤儿；
- **分不清**（同身份多条）→ 两边都不动，只记日志。

「清除档案保存的凭据」命令也多了 **「清除其它名字的凭据（原名已改/已删）」**：手输一个名字就能清掉历史孤儿。

### 修复：关掉终端后，状态栏「MFA 剩余 18s」一直转、消不掉

两层原因：① 认证失败会进自动重试，但循环没检查"终端已关"，于是又发起一次握手、再次触发 MFA，
而那次提问返回一个**永远不会 settle** 的 Promise，`finally` 里的 `stopMfaCountdown()` 永远不跑；
② 倒计时是全局一个槽位，原实现 `start` 会先 `stop`，多个连接同时等动态码会互相打断。

修法：重试循环每轮 `if (this.closed) return`；`promptMfaInTerminal` 在已关闭时直接 reject；
`finish()` 先减计数再走 `closed` 闸门；新增 `core/mfaWait.ts` 计数（**最后一个**等待结束才真正停，
关终端走 `forceStopMfaCountdown()` 清零，迟到的 `end()` 不会减成负）；`onDidCloseTerminal` 兜底。

### 修复：状态栏 MFA 进度条「越倒计时越长」，钥匙图标往左飘

原实现用 `█` / `░` 拼 20 格 —— 这两个字符在**比例字体**（状态栏用 UI 字体）里宽度不同，而条目右对齐：
剩余越少、`░` 越多 → 整条越宽 → 左边 `$(key)` 一路往左移；`18s → 9s` 少一个字符还会再抖一下。

改成 codicon 画格子（`$(circle-filled)` × 剩余 + `$(circle-outline)` × 已过，图标宽度固定），
秒数补两位（`09s`），还剩 1 秒至少留一格。格子只减不增。

### 其它

- 桌面版 `bastion_connect` 改成**现取** DPAPI（`core/secretLookup.ts`）：清了密码立刻连不上，新存的立刻生效；
- 测试：**866 项**（0.3.21 时 847），新增 30 余条 —— 凭据清单 7、面板 HTML 8、本人验证与 PIN 14、
  MFA 计数 5、MFA 格子 6、macOS helper 4、预编译二进制 1（缺文件或不是 universal 就红）；
- 文档：README 的 AI 入口表、凭据说明、命令表、安装版本号同步更新。

## 0.3.21

### 修复：`sleep 10` 被 3 秒静默判成"没执行"（部署报告里的 ⚠️）

真机（部署报告「替换非生产ymc」）：

```
sleep 10; echo waited-10s   脚本 · 3.0s
⚠️ 没等到这条命令的结束标记 —— 它很可能没有真正执行
```

`sleep 10` 明明在跑，报告说"很可能没执行"，而且**下一条命令在这个 sleep 期间就被塞进了终端**
（所以报告里 `ymc-check.sh` 紧接着就出现了）。

**根因**：完成判定有两条路 —— ①看到哨兵（`; ec=$?; echo __BASTION_DONE_x__:$ec`）；
②**输出静默 quietMs（默认 3s）就判完成**。第二条本意是给"打不出哨兵"的交互式命令兜底，
但被无差别用在了所有命令上：`sleep`、长时间无输出的构建/脚本内部等待，全都会在 3 秒时被判"完成"。

**修法**：

- **能挂哨兵的命令（单行、非交互）只认哨兵**（或会话关闭 / maxMs），静默**不再**算完成。
  这条同时解决了「脚本里面也有 sleep」的情况 —— 不管脚本内部静默多久，都等哨兵。
- 静默期间会写一行日志：`命令仍在跑（已静默 3s，还没等到结束哨兵）—— sleep/构建/脚本内部等待都属正常`，
  让人知道它在等，而不是以为卡死或以为完成。
- **挂不了哨兵的命令**（`sudo -i`、交互式）：静默兜底仍然是唯一信号，且改成**从写出去那一刻**开始计时
  （以前只在收到数据后才开始，遇到"一个字节都不回"的提示会干等到 maxMs）。
- **部署任务**：某一步没确认完成 → **中止本机后续步骤**并写明原因，
  不再把下一条命令塞进还在跑的进程里。部署单步上限 15 分钟。
- 退出码照样从哨兵尾巴取（`echo marker:$?`），非零能如实报出来。

### 验证

- 新增 3 条测试：静默不判完成（sleep）、unsafe 命令的静默兜底、非零退出码透传。
- 全量 **780 用例 / 755 通过 / 0 失败**；六道静态检查全绿。

## 0.3.20

### 新增：断线原因分类进日志（只改措辞，不改行为）

以前只有一句 `SSH 错误: read ECONNRESET` / `连接已断开`，看起来都像"莫名断了"。现在按三类标出来：

| 分类 | 日志里长什么样 | 含义 |
|---|---|---|
**对端重置（RST）** | `SSH 错误（cana）: read ECONNRESET｜对端重置（RST）—— 中间设备删了空闲映射或服务端踢人；重连即可` | NAT/防火墙回收、或服务端主动踢 |
**keepalive 超时** | `…｜keepalive 超时 —— 保活没回应，链路其实已断` | 比 RST 更早发现 |
**shell 通道关闭** | `远端 shell 已断开（cana）｜shell 通道关闭 —— 单条会话被关；连接可能还在` | 连接还在，其它会话不受影响 |

另外 `Channel open failure`（MaxSessions / 连接已坏）、网络超时、连接被拒、认证失败也各有归类。
判定逻辑在 `src/core/disconnect.ts`（纯函数 + 6 条单测）。

### 修复：SFTP "探测"与"传输"合并 —— 一次传输只开一个通道

0.3.19 之前的实际行为（真机日志可见）：一次 push 会**开 3 次** sftp 通道（锁判断一次、能力探测一次、
真正传输一次），而且 15s 超时就判"不支持"，下次再探可能又成功 —— 于是日志里出现
"SFTP 不可用 → 回退 rz → 又 SFTP 上传完成"的抖动；超时的通道句柄还会泄漏，反复开最终撞到
服务端 `MaxSessions`，报 `Channel open failure: open failed`。

现在：

- `sftpAllowed()` 是**同步判定**（只看设置 + 档案模式），不发任何请求；
- 直接拿 `sftpPut` 去试 —— **探测与传输合并成一次 open**；
- 只有"通道打不开"（超时 / `Channel open failure`）才回退 `rz`/`base64`；
  **目录不存在、无权限、大小不一致**这些是真实业务错误，**不再偷偷换通道**，原样报错；
- 一次传输 = 一个 sftp 通道，不再泄漏、不再撞 MaxSessions。

### 验证

- 新增 6 条断线分类测试 + 2 条回退语义测试（打不开→回退；真实错误→报错）。
- 全量 **777 用例 / 752 通过 / 0 失败**；六道静态检查全绿。

## 0.3.19

### 修复：能力探测被 ANSI 糊住（"rz 明明有却报无"）+ 冷启动抢跑

用户报的三个现象背后是一条链，逐条对上：

1. **"rz 有却报无"** —— `probeCapabilities` 解析的是**原始 exec 输出**，而 pty 输出的第一行
   常粘着 `ESC[?2004l`（括号粘贴控制序列）。旧逻辑用 `^(rz|...)=` **锚定行首**，那行直接被吃掉 →
   `rz` 永远是"无"。真机复现：`md5sum` 那行输出前面确实带着 `\x1b[?2004l`。
2. **冷会话误判"既没有 rz 也没有 base64"** —— shell 还没画完提示符就发命令，输出是空的；
   一次失败就被当成"没有"，还会**缓存**下来。
3. **命令比界面先到** —— 会话刚打开、`shellReady` 已 resolve 但终端还没画出第一屏。

修法：

- **exec 结果统一剥 ANSI**（`stripAnsi`）后再返回：能力探测、`md5sum`/大小解析、部署报告
  从此都吃干净文本（终端显示不受影响，仍走原始字节）。
- **探测改带哨兵 + 就绪握手 + 重试**：命令变成
  `echo __BS_PROBE_BEGIN__` → `for c in ...; do command -v "$c" ...` → `echo __BS_PROBE_END__`，
  只认两行哨兵之间的结果；拿不到结果等 800ms **再试一次**。
- **判断仍走 PATH（`command -v`，即 `where`）**，**不写死 `/usr/bin/rz`** ——
  工具可能装在 `/usr/local/bin`、`~/.local/bin` 或别处。
- 解析器同时接受 `c=1/0` 与老的 `c=yes/no`（格式漂移不会误判）。
- **冷启动先等第一屏**：`exec` 发现这条会话还没收到过任何输出时，最多等 2.5s 让终端先画出来
  再写命令（不再"命令发在界面之前"）。

### 验证

- 新增回归测试：ANSI 前缀糊住 `rz=1` 时仍能解析出来（旧逻辑会失败）。
- 全量 **769 用例 / 744 通过 / 0 失败**；六道静态检查全绿。

## 0.3.18

### 修复：SFTP 通道三个真机问题（0.3.17 一上线就撞到）

真机日志（`bastion_push` → cana/xzt）：

1. **`remoteDir` 被忽略，文件落到 `/root`** —— `pushPath` 仍用 shell 的 `cd && pwd` 解析目录，
   那次 exec 返回空 → 目录被当成空 → 宿主**悄悄回退 `realpath('.')`**（= home），报告还写"成功"。
2. **7.4KB 就超时、随后 ECONNRESET** —— sftp 通道被**缓存**；通道一旦被对端关掉，ssh2 的后续调用
   **既不报错也不回调**，整条上传挂到工具超时。
3. **走 SFTP 时仍然锁键盘、仍然跑能力探测** —— 那两件事只跟 `rz`/`base64` 有关，sftp 根本不需要。

修法（SFTP 现在是一条**独立的上传路径**：不碰 shell、不锁会话、不缓存通道）：

- **目录解析严格化**：`resolveRemoteDir()` 用 sftp 自己的 `realpath` + `stat(isDirectory)`；
  不存在/不是目录**直接报错**（`远端目录不存在：/opt/xxx`），**绝不回退 home**。
- **通道即用即关**：每次传输新开 sftp，`finally` 里 `end()`；打开有 15s 超时，对端不响应立刻报错。
- **sftp 分支提到所有 shell 探测之前**：`pushPath`/`pullPath` 先问宿主能不能 sftp，
  能就直接传 —— 不跑 `cd && pwd`、不跑 `which rz`、不进 `probeCapabilities`。
- **不再锁键盘**：`withTransferLock()` 在 sftp 可用时直接放行（sftp 不占 pty，不会被 ↑ 打断）。
- **用库自带的 `fastPut`/`fastGet`**（ssh2 的多并发实现，默认 64 并发 / 32KB 块）：
  新文件走它，只有断点续传才用手写流（`fastPut` 不支持偏移）。这是成熟项目（ssh2-sftp-client /
  vscode-sftp）走的路，比手写 pipe 更快更稳。

### 真机验证（新增工具 `tools/sftp-e2e.mjs`，用 xzt 档案的真实服务器跑编译后的代码）

```
✓ resolveRemoteDir(/tmp) → /tmp
✓ resolveRemoteDir(/opt/不存在) → 明确报错（不再落 home）
✓ 760B  → /tmp（1.2s）
✓ 7.4KB → /tmp（1.2s，原来超时）
✓ 7.4KB 再传一次 → 跳过（0.14s）
✓ 5MB   → /tmp（3.3s，fastPut 并发）
✓ 5MB 下载回来（11s）
7 通过 / 0 失败
```

## 0.3.17

### 新增：SFTP 传输通道（直连档案首选）

以前传文件只有两条路：`rz`（要装 lrzsz、占终端）和 base64（慢）。它们都是为"堡垒机后面只有一条
交互式 shell"设计的，但**直连档案**根本不需要这么绕 —— ssh2 本身就能在**同一条已认证连接**上开
sftp 子系统。

- **直连档案**默认走 SFTP：不再输 MFA、零配置、**不占 pty**（不会打断终端里正在跑的东西）、
  **支持断点续传**、远端已有同大小文件直接跳过。
- **堡垒机档案**保持 `rz` → `base64`：堡垒机的 sftp 通常指向**堡垒机自己**，上传会"成功"但文件
  落在错的机器上 —— 默认不试。要用就 `bastion.transferChannel: sftp` 强试。
- 新设置 `bastion.transferChannel`：`auto`（默认）/ `sftp` / `rz` / `base64`。
- 新模块 `src/core/sftpTransfer.ts`（纯逻辑）：单文件 `putFile`/`getFile`、偏移续传、进度节流、
  上传后**按大小校验**（SFTP 写完成 ≠ 已 flush，`stat` 才是事实）、远端路径永远用 `/`。
- 不 spawn `scp.exe`：Windows 的 OpenSSH 没有 ControlMaster，`scp` 会新开连接再认证一次，
  而且绕不过堡垒机 —— 解决不了真正的问题。

### 验证

- 新增 12 条测试（路径映射、续传偏移、同大小跳过、远端更大覆盖、下载续传、进度 100%、
  `shouldUseSftp` 的四种设置组合、上传/下载的通道优先级）。
- 全量 **759 用例 / 734 通过 / 0 失败**；六道静态检查全绿。
## 0.3.16

### 新增：传输期间键盘锁定（上传/下载的整个流程）

- 传输三阶段（前提探测 → `rz`/`sz` 传输 → 传完校验）里，当前会话**忽略人工按键**。
  原因：`ESC`（0x1B）是 ZMODEM 的转义字符，用户按 `↑` 发出去的是 `ESC [ A`，
  正在跑的 `rz` 会把它当协议数据 —— **传输被打断、数据其实已落盘，我们却判失败**
  （2026-11-18 真机：以为传完了按 ↑，页面显示"上传失败"）。
- 按键**丢弃并计数**（不缓存重放：重放会在解锁瞬间把 `↑` 灌进 shell）。
  终端打一行 `[上传中：键盘已锁定 …]`，状态栏 🔒，结束时报告"期间丢弃了 N 次按键"。
- **自动恢复**，不改动用户原本的只读设置；**10 分钟硬超时**兜底强制解锁；会话关闭时清理。
- 两种例外放行：屏幕明确停在**登录菜单**（否则堡垒机登录死锁）；屏幕已回 shell 且已锁 >60s
  （说明宿主的探测/校验卡住，需要人接手）。
- **广播输入跳过**正在传输的会话（广播走 `writeToSession`，本来就绕过只读判断）。
- 逻辑抽在 `src/core/transferLock.ts`（纯函数）+ **三层验证**：
  纯判定 8 条（`transferLock.test.ts`）、真实 `BastionTerminal` 行为 5 条
  （`transferLockTerminal.test.ts`：锁住时 handleInput 一个字节都不写进 stream）、
  接线守卫 6 条（`transferLockWiring.test.ts`：handleInput 顺序、finally、广播过滤、所有入口、关闭清理、screenTail）。
- 自检报告：`docs/self-check-0.3.16.md`（含变异测试结果与"未验证清单"）。

### 修复：上传被拒时给出**证据**（而不是猜"对端不支持 -y"）

`ymc-log-collector-offline-core2.yaml` 部署上传失败，报告写：

> 未上传（远端拒绝了本次传输）… → **不是设置没生效**：已按 overwrite 发出请求，但对端拒绝了
> （对端 rz 可能不支持 -y，或堡垒机在中间拦了文件传输）

前半句是对的（代码确实发的是 `rz -y`，日志里有 `[zmodem] 启动上传：rz -y`），
后半句**是猜的**：我们唯一的证据是"对端没有接受这次 offer"。

- **新增证据**：拒绝时把远端屏幕最后 8 行附进原因（`rz` 自己会打印 `can't open …: Permission denied`
  / `invalid option` / `exists, skipping`），部署报告里能直接看到。
- **措辞改了**：不再断言"可能不支持 -y"，改成"我方发出的是 `rz -y`，对端没接受"，并列出三种常见原因。
- **顺手修一个诚实性 bug**：`upload()` 抛错时部署报告原本会当成"已上传"（error 被忽略），
  现在 `upload()` 返回 `error`，报告里明确写「上传报错：…」。

> 为什么这次优先修"报告"而不是"直接改行为"：手动上传成功、部署里被拒，说明 `rz -y` 本身没坏；
> 最可能是**远端那个同名文件不可写**（属主不同 / 目录只读），`-y` 只表示"不询问就覆盖"，
> **不能覆盖没有写权限的文件**。先让报告说真话，再决定要不要在上传前预检属主。
## 0.3.15

> 0.3.14 只是本地试装包（未上架），这个版本包含它之后的**全部**改动。

> 内核抽取的第一阶段（M0/M1/M2）：**行为零变化**，但代码分成了 `src/core`（不依赖 vscode）+ 宿主适配。
> 同时新增 **6 道静态检查**，并靠它们抓出并修掉一个真 bug。

### 重构：抽出内核

- 新增 `src/core/`（35 个文件 / 7,147 行）：执行/作业、账本/摘要、MCP 协议层、`/ui` 渲染、菜单识别、
  传输路径、zmodem、配置读写、危险命令、绑定……全部**不 import vscode**。
- 新增 `core/ports.ts`：`Logger` / `CredentialStore` / `TerminalSink` / `HostEvents` / `Paths` 五个端口，
  宿主在启动时 `configureCore()` 注入（扩展侧用 `wireCoreLogger()` 把 OutputChannel 接进去）。
- `status.ts` 的 `fmtBytes/fmtDuration/fmtSpeed/progressBar` 拆到 `core/format.ts`，`status.ts` re-export。
- `DeployTask` 带 `vscode.Uri`，**不整体下沉**；`core/types.ts` 只放报告需要的窄类型 `DeployReportTask`。
- 完成度：`src/core` 0 处 vscode；宿主侧从 70 个文件 / 17.5k 行降到 37 个 / 10.6k 行。

### 新增：六道静态检查（都接进了 `npm test`）

| 检查 | 抓什么 |
|---|---|
`check:core` | core 里出现 `vscode` 或反向引用宿主 → 红 |
`check:core-types` | `tsconfig.core.json` 不给 vscode 声明，`import 'vscode'` 在类型层直接失败 |
`check:load` | 用假 vscode **require 每一个 out 模块**：捕获 `Cannot find module`、顶层崩溃、export 对不上 |
`check:requires` | out 里 419 处相对 `require()` 必须解析到真实文件（tsc 不看这些） |
`check:assets` | 源码里引用的仓库资源（图标/文档/语法）必须存在 |
`check:cycles` | 新增循环依赖 → 红（已知遗留 5 个进基线，只允许变少） |
`check:unused` | core 里未使用的变量/导入 → 红（宿主侧遗留 52 处记为债务，暂不阻塞） |

外加 **激活冒烟测试**：不开 VS Code，用假 `vscode` 跑 `activate()`，断言命令都注册上、订阅都挂上。

### 修复：端口转发根本没在本机监听（同端口必然失败、页面打不开）

- 旧实现用的是 `rawClient.forwardIn()`（让**远端** bind，等价 `ssh -R`），而文档和桌面版都是
  `ssh -L`（**本机**监听 → `forwardOut` 到远端）。两个现象都由此而来：
  - **本地和远端同端口（如 8006→8006）必然失败**：远端那个端口正是你要访问的服务本身，
    报 `Unable to bind to 127.0.0.1:8006`；
  - **换了端口"启动成功"但打不开网页**：压根没有本地监听，浏览器连的是空气。
- 现在改成 `net.createServer` 本机监听，每来一个连接 `forwardOut` 到 `remoteHost:remotePort`；
  停止时关闭 listener；同一条规则重复启动幂等。
- 错误信息改成说人话：`本地 127.0.0.1:8006 已被占用（不是远端问题）；把 localPort 换成别的（例如 18006）`。
- **堡垒机语义写清楚了**：`forwardOut` 的目标是**堡垒机视角**能访问到的地址；
  `remoteHost: 127.0.0.1` 指堡垒机自己，要访问目标机请填目标机 IP（规则模板与 README 都改了）。
- 新增 4 条测试（本地占用提示、失败不入 active、幂等、停止后真的关监听）。

### 修复（被新检查抓出来的真 bug）

- **`core/menuHintsFile` 还留着 `require('./log')`**：模块搬进 core 后这行没改，`log.ts` 依赖 vscode，
  **真机上会在装载期崩**（`Cannot find module './log'`）。`check:requires` 一跑就露出来了。
  顺手把它那段"惰性 require 避免 vscode 依赖"的历史包袱删掉 —— ports 本身不碰 vscode，直接静态引用。

### 多堡垒机：档案级资产策略 + 结构化提问（只改扩展，不加界面）

- 档案新增三个可选字段：`vendor`（厂商画像，目前只用于文档/日志）、`userChoice`（选用户序号）、
  `assetPolicy`（多资产策略：`ask` / `first` / `id:3` / `name:研发`）。
- `decideAsset(assets, assetId, policy)`：**显式 assetId 永远优先**，其次档案策略，最后才问人。
- **AI 那条路不再弹窗**：`bastion_connect` 现在传 `ask:'fail'`，遇到"多条资产"时**不弹 QuickPick**
  （弹窗会卡在 VS Code 那侧等人点），而是返回结构化问题：
  `{ status:'input_required', kind:'choose_asset', host, why, options:[{id,label,hint}], retry:{…} }`。
  AI 照着把 `options` 念给用户，拿到编号后带 `assetId` 重试。
- **人选的答案会被记住**：人通过 QuickPick 选完之后，若档案里没写过 `assetPolicy`，自动写 `id:<n>`
  —— 下次不再问。写失败只记日志，不影响连接。

### 验证

- 新增 3 条测试（策略 first/id/name、显式 ID 优先、结构化 options 形状），全量见下。
- 全量 **722 用例 / 697 通过 / 0 失败**；六道检查全绿（并逐条用"故意制造故障"验证过它们真会红）。

## 0.3.13


> 新增**行动面板**：AI 在哪个会话、刚发了什么命令、**为了什么**、现在什么状态 —— 一屏看完。
> 起因：AI 爱把一长串命令写在一次调用里，人看不出在干什么；后台任务和"它说我在跑构建"更是看不见。

### 新增

- **命令「BastionShell: 打开行动面板（预览）」**：按 **Intent（一次目的）** 折叠成卡片，
  展开看每条命令、退出码、耗时、脱敏后的原文；正在跑的可以「取消」。
- **`exec` 新增 `why` 与 `intentId`**：`why`（≤60 字）是 AI 对"这条命令为了什么"的一句话声明，
  服务端截断；`intentId` 让一串命令归到同一张卡片。**不写 why 会明确显示「AI 未说明」**，不假装有。
- **命令摘要与脱敏**（`src/commandSummary.ts`，纯函数）：
  `cd /data/app && git pull && npm ci && systemctl restart app` → `4 步：cd · git pull · npm ci · systemctl restart`；
  `--password=` / `-pXXX` / `-u user:pass` / `NAME=xxx` 脱敏，**但 `ssh -p 22` 的端口不误伤**。
- **`bastion_job` 的文本开头多一行**：`为了：部署新版本到两台｜4 步：cd · git pull · npm ci · systemctl restart`。
- **SSE 新通道 `notifications/bastionshell/action`**：把 actionId/intentId/sessionNo/why/brief/steps/状态/退出码/耗时
  一次推给外部客户端（DSH 插件以后复用这一条）。
- **账本落盘**：`~/.bastionshell/action-ledger.jsonl`，同 actionId 后来者覆盖；超 2MB 自动裁剪到最近 500 条。
  **落盘的是脱敏后的命令**，凭据不会进文件。

### 说明

- 「按时间归并」标记：AI 没传 `intentId` 时，同会话 + 60s 内相邻的命令会被归成一组，
  卡片上明确写「按时间归并」——不把猜测当事实。
- VS Code 内的面板直接读扩展自己的作业账本与事件，**不用 token、不用跨域**；网页版走下面 `/ui/*` 的只读接口。
### 修复（真机跑出来的）

- **`why` / `intentId` 被转发器吞掉**：`aiSessionApi` 的 exec 转发是**逐字段列举**的，新加的两个参数不在
  列表里 → 面板与账本里全是"未说明"。改成**整体透传** `execRemote({ ...input, command })`，以后加字段
  不用再改这里。（同类事故第 4 次：headers / meta / 权限 / 这次 why+intentId。）
- **"在跑"的作业对面板完全不可见**：`emitJobEvent` 只在状态变化时发，**创建时不发** → 后台任务要等它
  结束才突然出现在面板上 —— 而这恰恰是"AI 走开了但机器还在跑"最该看见的时候。现在 `createJob` 在
  登记之后广播一次（必须在 `jobs.set` 之后，订阅者会回查作业）。
- **没有提示符 ≠ 停在菜单**：后台任务运行时 `bastion_health` 会输出"会话状态未知 / 请让用户走完菜单"，
  而屏幕没有提示符是因为**命令正在跑**。后果是 AI 会去让用户白走一步。现在会话行标 `🔧 正在跑作业`，
  计数行写"K 个正在跑作业"，并给"用 bastion_wait 跟进、不要发新命令"。

### 新增：给外部宿主的只读 HTTP 接口（`/ui/*`）

跑在扩展既有的 MCP 端点上（只监听 127.0.0.1，token 鉴权），**只读、不新增执行路径**：

| 路由 | 用途 |
|---|---|
`GET /ui/` | 自包含 HTML 面板；`embed=1` 去掉标题/页脚并收紧留白（浮窗用），`theme=light\|dark` 切配色 |
`GET /ui/actions` | `{ total, groups, groupsTotal, html }` —— 卡片片段可直接注入 |
`GET /ui/status` | `{ ok, working, inputRequired, checkedAt, version, capabilities }`，读**实时作业表**（不读账本，避免脏行） |
`GET /ui/stream` | SSE：`retry: 3000` + `ready` + 每个作业事件一个 `action` |
`POST /ui/cancel` | 同源取消（走既有的 cancel 能力） |

- `version` / `capabilities` 是**版本握手**：外部插件据此提示"升级 BastionShell"，而不是给用户一个空白面板。
- 新命令 **`BastionShell: 在浏览器打开行动面板（给 DSH/外部预览）`**：一条命令拼好带 token 的地址打开。
- 契约文档：`docs/ui-api.md`。**在 `/ui/groups` 提供之前，消费方请走 `iframe + embed=1`**，
  不要在前端重写分组与状态回滚（那会导致两份语义漂移）。

## 0.3.12

> 0.3.11 发布后真机发现的一个问题：**会话断开后卡片卡在「总览」里、关闭按钮点不动**，只能重载窗口。
> 这一版修它，并顺手把断线后的收尾做干净（主动关闭 + 兜底清表 + 「重连」按钮）。

### 修复：断线后会话卡在面板上、关闭按钮点不动

真机现象：两条会话已经断开（右下角也弹了「连接已断开 / 重连」），但「总览」里仍留着两张
`已断开` 卡片，点它们的「关闭」毫无反应，只能等重载窗口。

根因有三层，都在这次修掉：

- **断线只收拾了转发和状态栏，没收拾会话**：`conn.onClose` 里没有遍历关闭终端。
  断线时 shell 通道不一定发 `close`（TCP reset 时 ssh2 常常只发 client 级 close），
  通道 close 不到 → `finish()` 不跑 → 终端不关 → 表里永远留着一条死记录。
  现在断线会主动 `closeSessionsOfConn()`，300ms 后再兜底清表（并区分"别的连接上的会话"不动）。
- **`close()` 被 `closed` 闸门永久锁死**：`finish()` 只在第一次生效。如果那一次 `closeEmitter`
  被 VS Code 漏掉（终端还没 attach、窗口被隐藏），此后调 `close()` 直接 return ——
  `dispose()` 变成空操作，终端和卡片都清不掉。现在显式 `close()` 会**兜底重发**一次关闭事件
  （正常路径仍只发一次，有测试钉住）。
- **`closeSession` 静默失败**：原实现是 `find()?.vt.dispose()`，找不到会话就什么都不做、也不打日志。
  现在找不到会写日志；dispose 后 300ms 若还在表里，强制移除并提示"终端窗口可能是残留，请手动关掉"。

顺带两处：
- `onDidCloseTerminal` 的面板刷新从 `if (terminals.delete(t))` 里移出来 —— 删不到也要刷新，
  否则会长期显示已死的卡片。
- 断线卡片新增 **「重连」** 按钮（原来只有「关闭」）；界面刷新失败不再阻塞会话收尾。

测试：+3（close 二次调用必须发事件、finish 重复调用不重复发、断线收尾只动本连接且能清表）。### 修复：AI 接口（P1/P2）

- `bastion_exec` 的 `inputSchema` 补齐 `waitMs / quietMs / mode / background / logToFile / force / session` ——
  上一版只在分发里读了它们，schema 是 `additionalProperties:false`，严格客户端根本传不进来。
- 「会话已关闭」与「指认不到」两句分开（新增"刚关闭的 sid"记录，TTL 10 分钟）。
- `bastion_job` 的 `maxBytes` 下限从 1024 降到 **1**；`job`/`wait` 的 `structuredContent` 补 `chunk` / `markerSeen` / `reason`。
- 绑定在**加载时清扫**（`loadBindingsSwept`）：死会话不再长期占别名，`health` / 树 / 列表三处一致。
- `mode:"interactive"` 也建作业 → 返回里终于有 `jobId`，可以 `bastion_cancel` 跟进。
- `force:true` 插队后旧作业的 `reason=force_superseded` 在 `wait` / `job` 返回里可见。


# 更新日志

本扩展遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 想快速了解 **0.3.6 → 0.3.11** 这六版到底变了什么，直接看文末
> [附录：0.3.6 → 0.3.11 全貌](#附录036--0311-全貌一页看懂)（一页表格：工具 8→13、协议 legacy→2026-07-28、执行协议状态机）。


## 0.3.11

> 0.3.10 上线后，用三个 AI 会话做了 4 轮实机压测（A~C 共 40 多个用例，含协议层 curl 探测）。
> 这一版把压测报告里的问题**全部修完**，并补上了 2026-07-28 协议的最后几块。
>
> 三个真 P0（都是"看起来能用、实际会卡死"那种）：
> ① 命令跑完状态不翻转 → 下一条命令被拒、会话被锁死；
> ② 退出码 0 被当成"没拿到退出码"（falsy 零）→ 文字说"未知"，AI 会把成功当失败；
> ③ 哨兵行前面带 ANSI/提示符残留时判不出来 → 短命令永远等静默兜底（25 秒的命令报 41 秒）。

### 修复：执行协议（P0）

- **完成判定归作业自己**：作业持有哨兵与 `quietMs`，每来一块输出就扫 `‹marker›:‹rc›`，命中即完成并让出会话；
  `exec` 只在看到哨兵时收作业，超时/静默**不再替作业下结论**。上一版正是这样把会话锁死的。
- **退出码 0 不再被当成"没有退出码"**：`if (hit)` → `if (hit !== undefined)`，文字与结构化不再互相打脸。
- **哨兵识别容错**：从"整行等于/以标记开头"改为**任意位置 + 必须带数字** ——
  容忍真机上那行前面的 ANSI/提示符残留，同时不会把命令回显（字面量 `$ec`，没有数字）误判成完成。
- **静默不能单独判完成**：兜底条件改为「静默 + 提示符已回」，`sleep 45` 不再被误判；
  `elapsedMs` 按**完成时刻**算（不再"再查一次就从 25s 变 41s"）。
- **终态区分**：屏幕回到堡垒机菜单 → `failed/session_exited`；终端被关/连接断 → `failed/session_lost`。

### 协议：2026-07-28 补完

- `server/discover`（版本清单 + `capabilities.extensions` + `ttlMs` / `cacheScope`）。
- `initialize` 请求非法版本 → **`-32022`**（不再静默降级）；未知方法 modern → **404**、legacy → 200。
- **MRTR（多轮往返）**：`input_required` 时返回 `resultType:"input_required"` + `inputRequests` + `requestState`；
  客户端带 `inputResponses` + `requestState` 重试即可续跑。**凭据类提示永远不代填**（密码/动态码/口令）。
- **`subscriptions/listen`**：POST 单请求上的长连接 SSE，先 ack，再推作业状态变化
  （声明了 tasks 的客户端收 `notifications/tasks`，否则收 `notifications/bastionshell/job`）。
- **Tasks 扩展**：声明了扩展的客户端拿 `resultType:"task"` + `taskId`，配套 `tasks/get` / `tasks/cancel` / `tasks/update`。
- **能力驱动降级**（关键）：客户端**没声明** elicitation 时**不给** `InputRequiredResult` ——
  否则它会抛 `no handler for 'elicitation/create'`，作业卡在等输入占着会话。这时退化成普通结果 + 明确 `hint`。
- `outputSchema`：`exec` / `wait` / `job` / `cancel` 四个工具声明输出结构。

### 新增

- **命令「BastionShell: 自检执行协议」**：在选定会话上跑 `true` / `false` / `echo` / `sleep+echo` 四条内置命令，
  输出断言表（状态、退出码、哨兵、耗时、jobId）。这三轮踩的坑都能在 30 秒内自证，不必再拉人复测。
  只跑内置命令，不接受自定义输入。
- **设置 `bastion.inputPromptRules`**：自定义交互提示规则（`[{pattern, hint}]`），先于内置规则匹配、
  坏正则自动跳过、改完即时生效 —— 遇到陌生的 "请选择/确认" 提示不用等发版。
- **`bastion_health` 升级成诊断面板**：协议代际（modern/legacy、带头还是仅 `_meta`）、
  客户端能力（`tasks ✓/✗`、`elicitation ✓/✗`）、在跑作业清单、绑定清扫条数、
  提示识别规则条数、本次请求头三连。

### 文档

- `docs/exec-protocol.md`：新增「谁负责判完成」分工表、「支持的交互提示模式」清单、
  「客户端代际与功能可用性」表。
- `docs/mcp-protocol.md`：新增「能力矩阵与降级规则」—— 一张表说清"声明什么 → 得到什么"。

### 桌面版（同步语义，不加新功能）

- 同一套：作业自持完成 + 哨兵容错、`session_lost/session_exited`、dual-era 协议（discover/Tasks/MRTR/SSE）、
  `outputSchema`、本机作业日志（`job-logs/job-<id>.log`，替代堡垒机场景下不可行的远端 tee）。
- 版本 0.9.2。


## 0.3.10

> MCP 协议升级：**一步到 2026-07-28**（modern），同时保留 legacy —— 老客户端照旧能用。

### 新增

- **`server/discover`**（2026-07-28 要求服务端必须实现）：一次返回支持的版本、能力、身份、instructions。
- **modern 协议形状**：请求带 `_meta`（版本 / 客户端信息 / 客户端能力）时，结果带 `resultType: "complete"`；
  `tools/list` 等列表结果带 `ttlMs` + `cacheScope: "private"`。
- **Tasks 扩展（`io.modelcontextprotocol/tasks`）**：声明了扩展的客户端，长任务会拿到
  `{ resultType: "task", taskId, status, ttlMs, pollIntervalMs }`；`tasks/get` / `tasks/cancel` / `tasks/update` 全部实现。
  没声明扩展的客户端仍然用 `bastion_wait` / `bastion_job` / `bastion_cancel`（功能一样，只是自己轮询）。
- **`MCP-Protocol-Version` 头**：支持只用头传版本的客户端；头与 `_meta` 不一致 → `-32020`。

### 修复（合规性）

- 现代请求遇到不支持的版本 → **HTTP 400** + `-32022`（原来回 200，不合规）；未知方法 → **404**；
  头不一致 → **400** + `-32020`。**legacy 请求保持 200** —— 老客户端会把 400 当成"端点不存在"。
- 协议层不再 import `vscode`：作业的游标/取消由宿主注入（这是它能在普通 Node 里被测试的前提）。

### 文档

- 新增 `docs/mcp-protocol.md`：两代差异对照表、我们的兼容策略、Tasks 映射、未做项（MRTR / subscriptions / 头强制校验）。
  **注：MRTR 与 subscriptions/listen 已在 0.3.11 补上；Mcp-Method/Mcp-Name 仍未强制（只在 health 里提示）。**
- 新增 `scripts/probe-protocol.js`：起真端点把 11 种 wire 行为打一遍（不需要 VS Code）。
## 0.3.9

> 执行协议（exec）改造：把「没等到结束标记」从一个布尔值改成**结构化状态机**（状态词对齐 MCP 官方 Tasks 扩展）。

### 新增

- `bastion_exec` 返回结构化状态：`completed` / `working` / `input_required`（+ `failed` / `cancelled`），
  并带 `exitCode`、`elapsedMs`、`cursor`、`cursorMoved`、`lastLine`、`markerSeen`、`jobId`。
- 三个新工具：
  - `bastion_wait({jobId, pattern, waitMs})`：等作业结束、或等某个正则出现（服务端阻塞，≤55s 一轮）——**一整个 sleep 的替代品**；
  - `bastion_job({jobId, sinceOffset, maxBytes})`：按字节偏移**增量读完整日志**（滚屏也不丢）；
  - `bastion_cancel({jobId})`：发 Ctrl-C 收场（误起的 sleep / tail -f 不用再等人按 Ctrl-C）。
- `bastion_exec` 新参数：`waitMs`（默认 15s，夹到 55s）、`quietMs`（默认 **15s**，旧值 3s）、
  `mode:"interactive"`（只发不等）、`background`、`logToFile`（tee 到远端，人仍可见）、`force`。
- 会话上已有命令在跑时，`exec` **默认拒绝插队**并直接告诉你用 wait / job / cancel 跟进。
- 工具结果带 `structuredContent`（MCP 2025-06-18）：客户端可以机器读状态，不用从文本里猜。

### 修复

- **「没等到结束标记」的真正根因**：完成判定原来是「输出静止 **3 秒**」——`docker build` 这种
  阶段之间静默几十秒的命令，第 3 秒就被判「结束」，命令其实还在跑。现在默认 15s，
  且**超时不再算失败**（返回 `working` + `jobId`，作业继续捕获）。
- 契约文档：`docs/exec-protocol.md`（状态机、tee 而不是 nohup 的理由、客户端 60s 预算约束）。

### 说明

- 桌面版当时还是旧的「哨兵 + 静默」逻辑 —— **0.3.11 已对齐**（作业自持完成、session_lost/exited、dual-era 协议、outputSchema、本机作业日志）。
- 多文件 / 目录推送这次**没做**（rsync 链路还没测通）。
## 0.3.8

### 新增

- **连接时就能给会话起名字**：`bastion_connect({…, as:"db1"})` —— 不用先连成 `A`、再调一次
  `bastion_use` 改名。多会话排查时"连上就是你要的那个名字"，少一步也少一次错的机会。
- **绑定上限 8 → 32**：别名从 `A`–`H` 扩到 `A`…`Z`、`AA`…`AF`（Excel 列那种命名）。
  一个 AI 同时管几十条会话也不会在第 9 条撞墙；到 32 条才拒（并提示先解绑）。
- 桌面版同步：上限与别名命名规则一致（两边共用同一份绑定文件，别名语义不能各写一套）。

### 说明

- 别名是**给人用的短名**，会话真正不可变的是 `s-xxxx` id —— 解绑后旧别名失效，
  但真 id 依然可达（解绑是"我不再用它了"，不是"把它关了"）。
## 0.3.7

> 0.3.6 是「AI 访问」时代的起点（令牌 / 权限分档 / 会话绑定 / 管理入口）；
> 这一版是它上线后立刻暴露的两个真机 bug 的修复，之后的版本进入功能升级。

### 修复

- **签发令牌后"看不见了"**：MCP 端点启动成功后会写回 `mcp.json`，而那次写只写了
  `token / port / actualPort / url` —— **把 `clients`（刚签发的令牌）整个覆盖掉了**。
  于是「签发 → 端点重启 → 令牌消失」。现在写回与文件里已有字段**合并**，回归测试钉住。
- **AI 访问树看不到只带请求头的客户端**：客户端列表原来只来自「已签发令牌 + default」，
  而实际绑定里常有只带 `X-BastionShell-Client` 的客户端（它们名下可能已经绑了一堆会话）。
  现在枚举 **已签发令牌 ∪ 绑定文件里出现的 clientId**；并且对没签发令牌的客户端**明确标注**：
  「未签发令牌 · 用的是主令牌 → 实际权限是全权」—— 避免让人误以为已经限制过它。
- 桌面版对应说明同样改准（不再是含糊的"权限在扩展侧管理"）。

### 新增

- 给**同名客户端签发令牌**：右键那个客户端 → 签发同名令牌（选只读/可写/全权），
  它**已有的绑定会自动跟过来**，权限从那一刻起按新令牌生效（前提：把该 AI 客户端的 Authorization 换成新令牌）。
## 0.3.6

### 新增与改进
- **管理入口搬到左侧「AI 访问」树 + 右侧总览**（原来的命令/小状态栏不够看）：
  - 左侧新增视图 `AI 访问`：列出**主令牌 + 每个签发的令牌**，每条显示权限档的**人话**
    （能做什么 / 不能做什么，如"只读：只能看，不能执行命令 / 传文件 / 连新机器"），可展开看绑定、
    右键改权限 / 吊销 / 解绑；右上角直接签发。没签发过令牌时也会显示主令牌（全权），不再让人以为"没令牌=没权限"。
  - 右侧「总览与进度」新增 **AI 与会话** 一块：每个客户端一行（权限档 + 人话 + 绑定的会话），
    会话卡片上直接标 `AI A(claude)`；没签发过令牌时给一键「签发只读令牌」。
  - 状态栏 `AI N` 那一格改成**点开左侧「AI 访问」**（不再弹 QuickPick）。
- **多客户端令牌 + 权限分档（P0b）**：`mcp.json` 支持 `clients: [{token,label,scope}]`，每个 AI 一把令牌 ——
  服务端按**令牌**识别调用者（不再依赖可伪造的请求头）。`observer` 只能调只读工具、`operator` 可写但
  不能 connect、`full` 全权。新命令 `BastionShell: 管理外部 AI 令牌`（签发 / 列出 / 吊销，令牌只显示一次）。
- **乐观并发 cursor（P2-a）**：每条会话有单调递增的 `cursor`（屏幕每有输出 +1），`tail`/`listSessions` 返回它；
  写操作可带 `expectCursor` —— 会话在你读取之后被用户或另一个 AI 动过就**拒绝执行**并让你先 `tail`。
- **exec 幂等键（P2-b）**：`bastion_exec` 支持 `idempotencyKey`；同键重试直接返回上次结果、在途重试等同一个执行、
  失败不缓存。修掉"失败就原样重试"可能把 `rm` / `service restart` / `kill -9` 跑两遍的坑。
- **桌面版对齐 P0a**：会话不可变 id、与扩展**共用** `~/.bastionshell/mcp-bindings.json`、`bastion_use`、
  精确解析与歧义拒绝、写操作 fail-closed、`listSessions` 带 id/owners（9 个 MCP 工具）。
- **会话身份与会话绑定（防"命令打到别的机器上"）**：每条会话有了不可变 id（`s-7f3a`），
  新增 `bastion_use` 把"这个客户端正在操作哪条会话"记在**服务端**
  （`~/.bastionshell/mcp-bindings.json`），AI 的上下文被压缩/重开也不丢。
  解析规则改成 *id 精确 > 完整名精确 > 别名 > 唯一片段*，**歧义一律拒绝并列候选**
  （以前 `includes` 取首个 —— `deploy@10.0.0.1` 会打到 `10.0.0.10`）。
  写入类工具（exec/push/pull）没绑定时**不再回退到"当前活动窗口"**，而是拒绝并说明该怎么做；
  多个 AI 用不同请求头 `X-BastionShell-Client` 时各自独立绑定。
  状态栏新增「AI 绑定」格 + 命令 `查看 AI 会话绑定`（可见、可解绑）。
  注：VS Code 内的 Copilot 直连保留"活动终端"回退（人就坐在 VS Code 前），MCP 外部客户端一律严格。
  **契约见 `docs/session-identity.md`；桌面版（bastion-shell）需按同一契约实现 P0a。**
- **私钥口令也记住了**：以前 `authMethod=key` 的档案**每次连接都弹口令输入框**、而且不给保存选项 —— 用户天天被问，AI 走档案连接时更会被这个弹窗直接卡住。现在口令和密码一样存进系统钥匙串（首次输入时可勾「保存到本机（加密）」）；并区分「没存过」与「存过但不需要口令」（后者存空串，之后不再问）；口令不对时同样有出路：重输 / 清除 / 取消。

- **密码在服务器上改过之后，终于有入口改了**：以前钥匙串里存着旧密码时，认证失败只会拿**同一个旧密码**
  自动重试几次然后报连接失败 —— 用户既没被问、也没有任何命令去改。
  现在：认证失败且用的是存下来的密码 → 弹「已保存的密码无效（可能已在服务器上改过）」，
  可选 **重新输入密码**（输完写回钥匙串并用新密码重试）/ **清除已保存的密码** / 取消；
  **手输**的密码失败则不再追问（避免弹窗死循环）。
  另新增命令 **`BastionShell: 清除档案保存的密码`**（命令面板 + 档案右键菜单）。

### 新增

- **档案别名 `aliases`**：一台机器常常有两个叫法（堡垒机菜单里一个、资产表/部署文档里另一个）。
  在 `profiles.jsonc` 的档案里写 `"aliases": ["另一个叫法"]`，部署任务 / AI 调用 / 转发规则里
  **用哪个叫法都能指到同一个档案**（去空格、忽略大小写；精确档案名优先于别人的别名）。
  所有"按名字找档案"的地方都走同一个 `resolveProfile()`，不会再各写一套。
## 0.3.5

### 新增

- **两个客户端共用同一份配置**：连接档案（`profiles.jsonc`）、端口转发规则（`forwardRules.jsonc`）、
  快捷命令（`quickCommands.jsonc`）现在都以 `~/.bastionshell/` 下那份文件为**唯一真源** ——
  在桌面版或 VS Code 扩展任一边加机器/加规则/加命令，另一边刷新就能看到，不用配两遍。
  - 写回时**只改自己认识的字段**，对方写的字段原样保留（桌面版的结构体里没有 `label`/`profileId`、
    `description`/`sendEnter`/数组型 `command`，拿结构体整体重写就是把这些抹掉）；
  - **凭据从不进共享文件**：密码各存各的系统凭据库（本扩展 SecretStorage / 桌面版 DPAPI）；
  - 桌面版把老的 `%AppData%\bastionshell` 下的档案与转发规则**迁进来且不删原文件**。
- **让"外部 AI 直接连上来"这件事被看见**（这个能力一直有，但藏得太深）：
  - 首次激活弹一次提示：本扩展也是 MCP 服务端，外部客户端可以直接连上你已登录的会话；
  - 命令改名为 **`BastionShell: 让外部 AI 连上（MCP 端点 / 一键复制配置）`**（原来叫"查看 MCP 端点"）；
  - README 顶部新增一节 **🔌 让外部 AI 直接用你的堡垒机会话（MCP）**：不用装 node、不用 npm，
    有 VS Code 就够了；一键复制端点+token / VS Code 片段 / 其它客户端（Claude Desktop、Trae…）片段。
## 0.3.2

> 本版覆盖 0.2.0 之后的**全部**改动（0.3.0 / 0.3.1 是开发过程中的内部构建号，没有对外发布）。

### 新增

- **菜单识别规则搬进共享文件：`~/.bastionshell/menuHints.jsonc`**（`src/menuHintsFile.ts`）。
  桌面版（Wails 原生窗口）也读这一份 —— 它是同一套识别逻辑的 Go 实现，以前两边的内置规则是**各存一份代码常量**，
  改了一边不会同步到另一边，早晚会出现「A 版认得出来、B 版认不出来」。现在：
  - 内置默认继续留在代码里（它们很稳定、不常改），文件只做两件事：按**原文**关掉某条误报的内置规则（`disabled`）、
    追加自己那家堡垒机的提示语（`extra`）；`useBuiltin: false` 则只用 `extra`；
  - 语义和 `dangerRules.jsonc` **刻意保持一致**（有个测试钉住这一点），不搞"填了就整组替换" ——
    那样以后内置规则改进了也用不上；
  - 优先级：VS Code 设置 > 共享文件 > 内置默认；文件坏了会备份 `.bak` 并回退内置默认，**不覆盖你的文件**；
  - `BASTIONSHELL_SHARED_DIR` 可以改写共享目录（测试 / 便携版），桌面版认同一个变量。
  - 注意：关掉一条内置规则**不等于那一屏就认不出来了** —— 真机主菜单那行会同时命中多条内置规则
    （宁可多认几条也不漏），这一点在文档和测试里都写清了。

### 修复

- **自己在终端里敲 `sz` 下载会报 `Unhandled header: ZRQINIT`，文件下不来**（2026-09-15 维护者报的真机故障）。
  根因是**在 ZMODEM 握手中途弹「选择保存目录」对话框**：
  - 对端 `sz` 发出 ZRQINIT 后等我们回 ZRINIT；而原来在 `start()`（发 ZRINIT）**之前**先 `await` 那个目录对话框；
  - 对端等不到应答会**重发 ZRQINIT**，那帧重发已经排在管道里，等对话框点完、会话 `start()` 之后才被解析 ——
    而那时处理器表是 `{ZFILE, ZSINIT, ZFIN}`，没有 ZRQINIT，于是抛 `Unhandled header: ZRQINIT`，下载彻底失败。
  - 修法：**握手期间不等任何人** —— 先挂 `offer` 处理器，然后**立刻** `start()`；目录改成同步取"已经定好的值"；
    另外把对端**迟到的 ZRQINIT** 认成正常现象吞掉（抛错发生在 zmodem.js 清空处理器表之前，会话仍然有效），
    不再把一次好端端的下载报成失败。
  - 新增回归测试 `src/test/zmodemReceive.test.ts`（3 条，用真实的 ZRQINIT 帧驱动），
    以及 `src/test/downloadDir.test.ts`（5 条）。
- **下载没有"存在哪里"的选项**：新增设置 `bastion.downloadDir`（留空 = 工作区 `.bastion-downloads/`，
  没有工作区则 `~/.bastionshell/downloads/`；支持写 `~/xxx`）+ 两条命令
  `BastionShell: 设置下载目录` / `BastionShell: 下载目录恢复默认`。
  人工下载（敲 `sz`）和 AI 的 `bastion_pull` 现在落在**同一个地方**（规则收在 `src/downloadDir.ts` 一处）。
  为什么不恢复"每次弹窗问你"：见上面那条 —— 弹窗会把握手拖死。

- **拉一个不存在的文件时，错误信息指不到真实原因**（`src/transferPath.ts` 的 base64 降级通道）。
  兜底那条 `base64` 没吞 stderr，于是 `base64: ...: No such file or directory` **混进了 payload**，
  报出来是 `illegal base64 data at input byte 6`。三处一起修：
  - 两个 `base64` 调用都吞 stderr；
  - 哨兵改成**每次调用带随机后缀**，并用 `lastIndexOf` 取 —— 固定字符串时命令回显会和真正的 payload 撞车
    （pty 折行时回显残片照样带完整哨兵），`indexOf` 会从残片开始截；
  - 空 payload 分三种情况说清楚（文件不在 / 报告有大小却一个字都没回 / 不是有效 base64），
    并显式校验 base64 字符集 —— Node 的 `Buffer.from(x,'base64')` **不会抛错**，非法字符会被悄悄丢掉，
    把一堆命令原文变成乱码字节。**再也不会写出一个空文件还报"已下载"。**
  - 这两条是桌面版做实机测试时逼出来的（两边同一个写法），所以桌面版和扩展版一起修。

- **传文件有了「标准工具」：一个入口、一套词汇、一份证据**（`src/transferPath.ts`）。
  以前同一个动作有四套说法（rz / rz -y / rz -E / rsync / 部署里另一套）、四个入口（右键上传、粘本地路径、
  部署任务、传输历史重试、AI 的 bastion_push），人和 AI 都记不清"走的哪条、成没成"。现在：
  - **一个入口** `pushPath()` / `pullPath()` —— 右键上传、粘路径、历史重试、AI 的 push/pull **都走它**；
  - **一套人话词汇**：`跳过 / 覆盖 / 改名`（`rz -y`、`rz -E` 降级成实现细节，不再出现在任何提示里）；
  - **一份证据**：传完回读远端（哈希 + 大小 + 绝对路径），成功失败都有依据；
  - **目录也能传**：本地 `tar` 打包 → 传 → 远端 `tar -xzf` 解开 → 清理临时包（以前只会拒绝目录）。
- **没有 rz 就自动换通道**（用户提的："如果没有这个 rz，那么再让 ai 尝试其他的"）：
  - 上传：`rz` → 没有就 **base64 分块塞进 shell**（目标机不需要装任何东西，慢但通用）；
  - 下载：`sz` → 没有就 **远端 base64 打出来、本地解码**；
  - 会话建立后**探测一次**目标机能力（rz/sz/base64/tar/md5sum，结果缓存），并把"用了哪条、为什么降级"写进日志与返回。
  - 堡垒机后面只给一条交互式 shell，所以可用的就这两条路（SFTP/端口转发都用不上；rsync 那条仍是实验性未完成）。

- **AI 现在能判断命令成没成：`bastion_exec` 返回退出码**。哨兵从 `echo <marker>` 改成
  `ec=$?; echo <marker>:$ec`，返回末尾会写 `[退出码 0：命令成功]` / `[退出码 1：命令以非 0 退出，通常表示失败]`。
  以前 AI 只能靠读输出猜（`systemctl restart` 失败、脚本里 `false`、管道里的错误码，全看不出来）。
  拿不到结束标记的情况也分开说：「退出码未知（交互式命令）」和「**没等到命令结束标记 —— 这条命令很可能没执行完**」——
  后者很重要，否则 AI 会把不完整的输出当成正常结果。
- **AI 能传文件了：`bastion_push`（上传，rz）/ `bastion_pull`（下载，sz）**。
  走的就是你手动 rz/sz 那同一套实现（进度、传输历史、`bastion.uploadOverwrite` 覆盖方式全共用）。
  - `bastion_push` 只支持单个文件（rz 的能力边界），目录会明确拒绝并提示先打包；`remoteDir` 会先 `cd` 过去再传；
    远端已存在同名文件且覆盖方式为 skip 时，返回里会**明确说「跳过了，没传」**，不让 AI 以为传上去了。
  - `bastion_pull` 默认落到**工作区的 `.bastion-downloads/`** —— AI 能直接用自己的文件工具读回来；也支持指定 `localDir`。
- **`bastion_tail`（只读）：读某条会话屏幕上最后几行**（默认 40，最多 200）。
  用途两个：① 命令像卡住时，AI 先看一眼屏幕再决定下一步（而不是反复 exec）；② 人在终端里手动操作完，AI 用它确认走到了哪一步。**它是只读的，客户端不弹确认。**
- 这三个工具在 **MCP 和语言模型工具（Copilot）两条路上都有**，共用同一份实现（`aiSessionApi.ts`），行为不会分叉。

- **「人和 AI 共用同一条会话」变成了明确支持的能力**（以前只是碰巧能用）。
  会话本来就是共用的：你随时可以在终端里接手（过菜单、选资产、输密码、补一条命令），
  AI 不用重新连接就能在同一条会话上继续 —— 这是「复用已登录会话」这个架构独有的，
  那些自己连 SSH 的 MCP 工具做不到（它们必须拿到密码/私钥，验证码还得在连接前备好）。
  这一版把三件事补上：
  - `bastion_listSessions` 会标出每条会话**现在能不能用**（✅ 在 shell 里 / ⚠️ 还停在菜单上）；
  - 会话停在菜单上时，`bastion_exec` **不会把命令发出去**（发出去会被菜单当成菜单输入吃掉），
    而是明确告诉你「请让用户先走完这一步」，并把屏幕最后几行一起回传；
  - 工具说明里把协作方式写清楚了（以前 AI 不知道还能这么配合）。
- **「工具调用出错」现在能自己说清是哪一种**（用户遇到过一次 AI 报「listSessions 出错」然后放弃）：
  - MCP 服务器名从 `bastion-shell` 改成 **`bastionshell`** —— VS Code 把工具暴露成 `mcp_<服务器名>_<工具名>`，
    名字里的连字符和长度都是模型记错的来源；
  - **任何一次 `bastion_listSessions` 的成功返回里都带上端点地址**（连同「端口是否回退到随机端口」），
    这样「端点没连上（不会有返回）」和「连上了、工具里出错（返回里会有这行）」一眼分得清，多窗口时也能看出调的是哪个窗口；
  - **端口回退时主动通知 VS Code 重新取一次定义**（以前只有改设置才通知）—— 否则客户端还拿着旧 URL，
    工具调用会打到错的端口，表现出来就是「工具出错」。
  - README 补了一张「AI 说工具出错时按三层查」的表（工具名记错 / 端点当时不可用 / 工具内部真抛错）。
- **新增 `bastion_health`（只读自检）+ 一条写进工具说明的「自救路径」**：
  AI 遇到「工具调用出错」时不用自己摸索 —— **① 原样重试一次 → ② 调 `bastion_health`
  （能返回就说明端点/鉴权/协议都好，回到①）→ ③ 连它都调不动就明确告诉用户「重启 MCP 服务器」**
  （命令面板 → `MCP: List Servers` → BastionShell → Restart）。说明里还写了
  「不要因为一次工具调用失败就让用户手工去敲命令」—— 那会把可修的小问题变成用户自己干活。

### 修复与改进

- **修掉一个会把 AI 带偏的误判**：一个 IP 在堡垒机里匹配到多条资产时，堡垒机会列一张资产表
  （同一 IP 可能既有 Linux 本体、又有 Gateway），表里那句「**输入资产ID直接登录**」正好命中了
  **主菜单**的规则（`输入…资产`），于是被判成「又回到输 IP」→ 报
  「**这个 IP 没被堡垒机接受**」。AI 收到的是一句错误的结论，只能去怀疑 IP 或档案不对
  （真实案例：AI 回复「目标地址或档案不匹配，请确认实际接入入口」）。
  现在资产列表**排在最前面判定**，并且不再只看提示语 —— 还会**按表结构认**
  （同时有 ID 列、名称列、地址/平台列，且没有用户名/账号列），所以提示文案不一样的机型也能认出来。
  有回归测试钉着这一屏（`src/test/menu.test.ts`）。
- **多条资产不再盲选**：以前会超时后兜底把 `1` 发出去（等于替你选了第一条，可能是**错的机器**）。
  现在：明确给了 `assetId` 就用它；只有一条候选自动选；**多条会弹窗列出「ID · 名称 · 地址 · 平台 · 组织」让你挑**。
  - AI 侧：`bastion_connect` 新增 `assetId` 参数；连接成功后返回里会写明**这次登录的是哪条资产、还有哪些候选**；
    取消选择时，AI 收到的是带候选列表和「带 assetId 重试」提示的消息（不是一句干巴巴的「已取消」）。
  - 部署任务新增可选字段 `assetId`（同一次任务里所有 host 共用一个，够用且简单）。
  - 新增设置 `bastion.menuHints.assetPrompt`（识别不到时可以自己填正则）。

### 新增

- **MCP 服务：让任何支持 MCP 的 AI 都能用你那台已经认证好的服务器**。
  装完扩展就自动注册（`contributes.mcpServerDefinitionProviders` + `lm.registerMcpServerDefinitionProvider`），
  **Copilot 那侧零配置**；想在别的客户端（CodeBuddy / 通义灵码 / Trae / Cursor / Windsurf / Cline / Roo /
  Continue / Claude Code…）里用，跑一次「BastionShell: 查看 MCP 端点」复制配置片段即可
  （VS Code 用 `servers`、其它家基本用 `mcpServers`，两种格式都给你）。
  工具和语言模型工具是**同一批、同一份实现**（`bastion_listSessions` / `bastion_listProfiles` /
  `bastion_exec` / `bastion_connect` / `bastion_habits`），所以「拦高危命令」「提权习惯」「只读工具不弹确认」
  这些策略在两条路上完全一致，不会分叉。
  - **只监听 `127.0.0.1`**，需要 token（`~/.bastionshell/mcp.json`，0600，删文件即换新 token）；
  - **端口和 token 固定**（默认 39311），所以外部客户端里粘一次的配置一直有效；端口被占自动退到随机端口并记日志；
  - **它不自己持有 SSH**：服务只是遥控器，会话在 VS Code 扩展宿主里 —— 所以 **MFA 仍然只能你手动输**，
    VS Code 需要开着。这正是不做成「自己连 SSH 的独立 MCP 服务器」的原因：那样就得把密码/私钥交给 AI 那一侧。
  - 新设置 `bastion.mcpEnabled`（默认开）、`bastion.mcpPort`；新命令 `bastion.showMcpInfo`。

### 修复与改进

- **语言模型工具和 MCP 工具统一到一层实现**（`src/aiSessionApi.ts`）：以前拦高危命令的逻辑写在
  LM 工具的注册代码里，MCP 那条路一旦另写一份就会分叉成「Copilot 拦、MCP 不拦」。现在两条路共用。
- README 里「让 Copilot / Cursor / CodeBuddy 操作服务器」这个说法**原来过头了**：
  `languageModelTools` 只有 VS Code 自己的 agent（Copilot）会消费，其它助手需要 MCP 或文件桥。
  现在改成一张「哪个助手走哪条路」的对照表，并补上 MCP 那一节。

## 0.2.0

一次以「体验」为主的更新：把几处**藏得太深**和**出错时说不清**的地方补上。

### 新增

- **用 rsync 增量同步到当前会话（🚧 实验性 · 未完成，默认关闭）**（资源管理器右键，文件或目录都行）：
  复用**当前那条已认证、
  已选完目标机的 shell 会话**，在里面注入 `rsync --server` —— 所以它穿得过堡垒机（SFTP 通常不行），
  而且**目标机不需要 lrzsz**、能整棵目录同步、传过的内容不重传。
  目标目录填 `.` 表示目标机当前目录。本机 rsync 用 `bastion.rsyncPath` 指定。
  这条路的两条关键细节是**实测**得来的（不是推测）：pty 上协议起点前有 10 字节终端噪声
  （`\x1b[?2004l\r\n`，bash 关括号粘贴时吐的）→ 必须**按握手形状找协议起点**；
  远端结束后必须把 EOF 传下去、让桥的 shim 退出 → 否则 rsync 和自己的子进程互等、永远不退出。
  两条都有单元测试守着。
  另外**目标目录不存在会自动建出来**（`mkdir -p`）；同步中文名/空格/引号/美元符文件名都试过；
  同一条会话同步完还能继续用；**中途取消后会话会在超时窗口内恢复**（不会卡死）。
  同步完成后会明确说清「传了几个文件」或「目标机已有相同文件、判定无需重传」，
  并说明**会话保持不动**（rsync 复用你当前这条会话，不会关掉它）。
  > **为什么标成「未完成」**：见下面「修复与改进」里的下线说明 —— 本地测试台全绿，
  > 但在某类堡垒机上大文件传到 ~95% 会停住，原因暂时定不到我们这侧。
  > **欢迎高手来查**，探针与测试台都已提交在仓库里。
- **rsync 同步现在有进度了**：状态栏与通知里实时显示「已发送 45 MB 49% · 922 KB/s · 已用 50s」，
  日志每 3 秒也记一条（含**两个方向**的字节数）。以前只有一个转圈 —— 用户实测就是因为看不到任何进度，
  以为卡死了，把一次 **91MB** 的传输取消了（其实它一直正常在传）。
  > 进度是自己算的：实测 rsync 的 `--info=progress2` 在 stdout 不是终端时**会被抑制**
  > （我们的桥就是把客户端 stdout 接成管道的），所以用「客户端已经发出去的字节数」当分子。
  > 目录同步时报「已发送 + 速率 + 已用」，不假装知道百分比（rsync 只传变化的部分，分母会偏大）。
- **卡住不再是死路**：连续 30 秒两个方向都没有字节流动会明确提示（已发送多少、还差多少），
  并给一个「**断开并续传**」按钮 —— 因为客户端一直带着 `--partial`，目标机上会保留已传的部分，
  续传时 rsync 只补差的那一段（E2E 里验证过：目标机已有 66% 时，实际只发不到 60% 的数据）。
  完成提示里还会写明「**本次实际发送 X MB**」—— 这样一眼就能看出 tar.gz（每次全量）和
  目录同步（只补差）的差别。
- **修掉一个让终端"回不来"的 bug**：注入远端的那行命令里为了不让提示符混进协议流写了 `PS1=`，
  而这是**持久改到你自己那条 shell** 的 —— 命令跑完后提示符成了空字符串，
  看起来像"终端没退回来"（敲命令其实有效，就是没有任何提示符）。现在改成**存下来再恢复**，
  并加了一条端到端断言（提示符必须回来）守着。
- **广播输入**：勾几台会话组成广播组，之后在**任意一个**会话里敲的命令会同时发给组里其它会话 ——
  同一个改动要在几台机器上各敲一遍时用。只同步人工键盘输入（MFA 动态码、AI 执行、部署注入都不广播），
  只读和已关闭的会话自动排除。**开着广播是危险的**（测试机上敲的 `rm` 会在生产机上跑），
  所以开着时底栏常驻一格警告色的「广播 N 台」、总览面板里的会话卡片挂「广播中」标记，
  点一下就能改或关；取消全部勾选 = 关闭。
- **粘贴 / 拖入本地文件路径就直接问「要不要上传」**：把 `C:\tmp\app.jar` 或 `/mnt/d/app.jar`
  粘进终端再回车，不再给远端发一条注定 `command not found` 的命令，而是弹一个「上传到当前会话」的确认。
- **从屏幕原文生成菜单规则**（`bastion.generateMenuRule`）：堡垒机菜单认不出来时，不用去日志里翻，
  直接选一句当时屏幕上的提示，扩展把它变成正则写进 `bastion.menuHints.*`，并给「重连试试 / 看看设置」两个按钮。
- **部署报告面板**：报告不再只是一份 Markdown 文件，而是右侧可交互面板 —— 按「跳过 → 失败 → 成功」排序，
  失败的一律默认展开，支持**单台重跑**、发给 AI、打开 Markdown。
  报告现在同时落一份 `.json`，**重启 VS Code 后还能打开上一次的报告**。
- **把最近一次部署报告发给 AI**（`bastion.sendLastReportToAI`）：报告可能几万字，送进 AI 前会截断并说明
  「省略了多少字符」，而不是悄悄截掉半句报错。
- **任务级「部署结束保留终端」**：`keepTerminal` 现在能写进单个任务，覆盖全局设置（只在这台机器上排障时用）。
- **底栏格子可以关**（`bastion.statusBarItems`）：底栏是稀缺资源，`session` / `readonly` / `overwrite` /
  `keepterm` / `broadcast` / `forward` 六个常驻格子能自己选显示哪几个。进度类格子（传输 / 部署 / MFA）
  **不在此列** —— 关掉它们只会让人不知道后台在干什么。
- **「快速上手」引导**（5 步 walkthrough）：从建档案到 AI 桥接，命令面板搜「BastionShell 快速上手」。
  每一步里的链接都能直接点开对应命令。

### 修复与改进

- **rsync 同步下线（🚧 标记为未完成）**：真机上大文件传到 ~95% 会停住（链路很快，是最后几 MB
  卡在管道里、远端也不再回数据；同一个文件用 rz 一直没问题）。本地测试台两协议全通过（含 512MB），
  所以这是**特定堡垒机环境**的问题，暂时定位不到我们这侧。要试的话打开设置 `bastion.rsyncEnabled`。
  > **求高手**：复现和二分定位用的探针都在仓库里 ——
  > [tools/rsync-e2e](https://github.com/xingzitian/bastion-vscode/tree/main/tools/rsync-e2e)（本地测试台：真 SSH + 真 pty + 真 rsync 客户端）
  > 和 [bastion-shell/tools/rsync-probe](https://github.com/xingzitian/bastion-shell/tree/main/tools/rsync-probe)
  > （当时逐段二分用的探针 + `RESULTS.md` 记录）。有结论请开 issue，
  > 附上日志里每 3 秒一条的 `C2R/R2C` 字节数 —— 它正好能区分「客户端不再发」和「远端不再收」。
  > 另：已知 `tar.gz` 改一个字节就整包重排，rsync 也救不了；要增量请同步**目录**本身。
- **修掉一个会拖慢「冷启动」的问题**：恢复上次部署报告时，那份含每条命令输出的 `.json` 副本
  原来是**在 activate() 里同步读 + JSON.parse** 的（可能几 MB）—— 扩展激活正好发生在你点第一个
  命令时，于是第一个命令变慢。现在改成异步后台读。
- **冷启动现在可测量**：日志里新增两行 —— `扩展激活完成：X ms（同步部分）` 与
  `shell 已就绪（档案）｜冷启动 XXXX ms`。以后觉得慢，一眼就能看出是激活慢还是网络/MFA/菜单慢。

- **认证失败不再是一个「连接已断开」了事**：密码错 / 动态码错 / 主机指纹变了 / 超时 / 网络不通
  分开说清是哪一种，并给对应的下一步。MFA 动态码输错**不用从头重连**，直接在终端里重问一次
  （动态码 30 秒换一次，输错、输慢了是日常），最多三次。
- 认证失败导致的连接关闭不再弹「连接已断开，要重连吗」——那是失败不是掉线，重连也连不上。
- **主动取消连接不再被当成故障**：以前在弹出的输入框上点「取消」，会收到一个红色错误框
  「BastionShell：已取消连接」。现在只在终端留一行淡色提示 —— 取消是用户的意思，不是错误。
- **修掉状态栏悬停里的字面星号**：`保留终端` / `只读` / `同名:跳过` / `广播` 这几格的悬停说明写了
  markdown，但传的是纯字符串 —— VS Code 只对 `MarkdownString` 走 markdown 渲染，所以用户看到的是
  字面的 `**`。已统一包成 `MarkdownString`，并加了测试守住（新加格子时不会再犯）。
- **「粘/拖本地文件路径」原来基本不生效**：攒「当前这一行」的缓冲区只在带回车的那一块输入上更新，
  于是「粘一行 → 再单独按回车」（最常见的操作）永远攒不出内容，识别永远不触发。现在每一块输入
  都喂给攒行器，并把它抽成有测试的独立组件。
- 同上，**多行粘贴不再丢内容**：以前只要多行块的第一行恰好是本机文件路径，就会把后面几行整段吞掉
  （当成「要不要上传这个文件」处理）。现在多行块一律原样发给远端，不做路径识别。
- **广播输入有「原样同步」了**（默认，和桌面版一致）：你敲的每个键都镜像过去 ——
  **在 vim 里改配置文件、走交互式菜单必须用它**（那些不是「一行」，整行发送做不了）。
  另有「整行发送」模式：只在按回车时把整行发过去，敲到一半的内容、退格、方向键都不打扰对面。
  底栏广播开着时多出一格「原样同步 / 整行发送」，点一下即可切；设置项 `bastion.broadcastMode`。
- **广播可以直接在右侧「总览与进度」面板里逐台勾**（每台会话一个「加入广播 / 移出广播」按钮），
  不必每次都为改一台而过一遍多选列表。只读会话渲染成禁用的「不参与广播」并说明原因。
- **粘进来的本机路径不再先被远端当命令执行**：以前路径的字符在我们判断出来之前就已经发出去了，
  于是先看到 `-bash: c:/Users/.../DeepSeek: No such file or directory`，然后才问「要不要上传」——
  连 `rz -y` 都被接在同一行上执行。现在看起来像本机路径的输入会**先扣住不发**，
  早先已经发出去的字符用 Ctrl-U 擦掉，判断完再决定上传还是原样执行。
- **上传询问框被关掉时不再吞掉那一行**：以前直接关掉（Esc）等于把你敲/粘的那一行丢掉，
  看起来像终端吃了输入。现在关掉＝**把整行放回命令行、不执行**（想执行按回车，想去掉按 Ctrl-C）。
  点「当命令执行」则执行**整行**（以前只发路径，会把你后面敲的参数偷偷丢掉）。
- **MFA 重输改成「终端里提示 + 自动重问」**：以前失败会弹一个带按钮的警告框，
  必须点一下「重新输入动态码」才会重问 —— 动态码 30 秒就换，为点按钮把码等过期是真难受。
  现在只把说明写进终端，然后直接重问（最多 3 次，不想重试就关掉终端窗口）。
- **发给 AI 的截断现在也告诉用户**：报告太长时会被截断（默认 2 万字符），以前只有 AI 看到那句
  「后面还有 N 个字符没发」，用户以为整份都发出去了 —— 而恰好被切掉的可能是失败那台的输出。

## 0.1.5

**本版没有功能改动**，只补齐商店上 0.1.3 安装包缺失的发布元数据与文档：

- 清单补齐 `repository` / `bugs`（GitHub 仓库地址）与 `license: MIT`，并加入 `LICENSE` 文件
- README 顶部加动态徽标（CI 状态 / 许可证 / 最近提交）与仓库、商店、问题反馈入口
- 修复打包时 `vsce` 把会话编号 `#1`/`#2` 误当作 GitHub issue 引用的问题
  —— 它在代码块里，商店页上会原样显示成裸 markdown

> 功能与 0.1.3 相同（菜单「读屏幕」识别、上传后等提示符再发下一条命令、部署结束保留终端开关）。
> 如果你本地装的是更早的 0.1.3 包，重装本版即可拿到全部修复。

## 0.1.3

自首个公开版本以来的一次大更新。（`0.1.1` / `0.1.2` 是本地迭代，未上传商店。）

### 新增

- **「总览与进度」面板**（停靠在右侧辅助侧边栏）：点底栏任意 Bastion 格子即可展开。
  实时显示会话（编号/连接状态/已连时长/复用数）、传输进度条（速率 + 剩余时间）、
  部署进度条（可停止）、端口转发，并且每个会话都能「聚焦 / 设为只读 / 关闭」。
  底栏格子原来各自不同的点击行为统一成「打开这个面板」，原来那些动作全部搬进了面板。
- **部署任务行内 ▶ / ■ 按钮，以及「停止」能力**（以前跑起来就没法停）。停止粒度是「跑完当前这台就停」——
  中途硬中断会把目标机留在半执行状态，比多等一台危险。剩余未跑的会在报告里标成「未执行」。运行中的任务图标会转圈并显示 `3/8`。
- **部署报告改为记录每条命令的实际输出**（以前只有一张没用的耗时表）。`preCommand` / `script` 现在**逐行执行**，
  所以「哪条命令产生了什么输出」能对应上；交互式命令会明确标注输出无法捕获并指路怎么去看现场。
- **直连档案跳过选机/选用户两步**：直连的目标机就是档案自己那台，`hosts` 不用填，执行时不再走堡垒机菜单，
  批量连接也直接开会话。
- **个人习惯（`~/.bastionshell/habits.jsonc`）**：把「你在这台机器上怎么干活」记成文件（提权方式 / 常用目录 / 口头习惯）。
  新增 `bastion_habits` 工具（`read` / `remember` / `setPrivilege`），AI 连接后先读它，不再每次都问「要不要 `sudo -i`」。
  写入只改目标字段，手写的中文注释不会被冲掉。
- **终端内容一键发给 AI**：终端里选中文字后按 `Ctrl+Alt+I` 送进 AI 聊天（和编辑器里选代码发给 AI 一个手感）；
  没选中时按 `Ctrl+Alt+Shift+I` 发最近若干行输出。两个命令也在终端右键菜单里。
- **状态栏分槽位**：常驻（会话 / 只读 / 上传覆盖方式）+ 临时（传输进度 / 部署 / 转发 / MFA），按需出现、结束即消失。
- **传输进度与历史**：底栏实时显示百分比、平均速率、剩余时间；传完写进「传输历史」视图，**失败的上传可右键重试**。
- **上传覆盖方式可配**：`bastion.uploadOverwrite` = `skip`（默认）/ `overwrite` / `rename`，也可点状态栏切换。
- **只读模式**：一键把会话切成「只看不敲」（生产防手滑），三个入口：状态栏 / 命令面板 / 终端右键。
- **会话号与连接状态**：终端名带 `#1`、`#2` 编号；状态栏悬停可看每个会话的可写/只读、已连时长，以及底层连接的认证状态与复用会话数。
- **部署进度与报告**：底栏显示 `部署 3/8`，跑完生成 Markdown 报告（逐台成功/失败/耗时/失败原因 + 任务配置回放）。
- **端口转发行内按钮**：每条规则右侧 ▶ / ■ 单独启停；「全部停止」移到视图标题栏并加确认弹窗。
- **快捷命令支持长命令**：`command` 可以是数组（一行一个），也可以用 `file` 指向外部 `.sh` 文件；新增 `description` 和 `sendEnter`。
- **部署任务带字段提示**：新增 JSON Schema，编辑任务时悬停字段名即显示中文说明、自动补全、写错字段名会报错；任务文件改为 `.jsonc`，可自由写注释。
- **搜索关键词**：补了 22 个关键词（`ssh`、`terminal`、`bastion`、`堡垒机`、`跳板机` 等）—— 之前商店里基本搜不到本扩展。
- **商店图标**（128×128）、`CHANGELOG.md`、`bastion.showLog` 命令（一键打开日志通道）。
- **常驻单元测试**：231 项，`npm test` 一条命令跑完，不需要启动 VS Code（含用假终端模拟堡垒机画屏）。

### 修复

- **「部署结束保留终端」有开关了**（以前只有设置项 `bastion.deployTerminalPolicy`，用户找不到）。
  底栏常驻一格「保留终端」（开着才显示，点一下关掉）、命令面板搜「部署结束保留终端窗口」、
  「总览与进度」面板的快捷操作里显示开/关、「部署任务」视图标题栏也有图标。
  排查问题最需要的往往就是那个窗口里的原始输出，所以它必须看得见、点得到。
- **菜单识别彻底改成「认屏幕」而不是「在数据流里找提示」。**
  这一步反复失败过好几轮，根因有两个，都跟「在原始数据流里匹配」有关：
  1. `emitOutput` 曾经每收到一个数据块就单独剥离 ANSI，而 `\x1b[32m` 这类转义序列经常被 TCP 拆到两个块里，
     逐块剥离会留下残缺的 `\x1b[3` 和 `2m`，拼起来文字变成 `输\x1b[32m入` —— 规则再也匹配不上。
     症状极具迷惑性：**日志里 dump 出来的屏幕原文是干净的**（dump 走的是整段剥离），看着完全正常，就是认不出来。
  2. 堡垒机画菜单是「一屏一屏刷」，夹着 `\r` 回行覆盖和光标移动，同一个位置在数据流里叠了好几遍，
     跟屏幕上真正显示的不是一回事；而且常常**分几段画**（先表头、再表格、再提示），
     只等一次静止就会在「画了一半」时被判成没认出来 —— 于是「菜单明明很快就出来了，就是没捕获到」。

  现在的新做法：缓冲里存**原始数据** → 每次操作**先打屏幕标记** → 等这一屏画完（输出静止 0.7~0.9 秒）→
  读**标记之后**的整段画面（去 ANSI + `\r` 只留最后一段）→ 用正则匹配；分几段画就多等几轮（最多 4 轮，总预算 20 秒）。
  两个细节很关键，都有回归测试钉着：
  - 标记若正好落在一个转义序列中间，**退回到那个 `\x1b` 再读**，否则读到的开头会粘着 `2m`，
    把 `^\s*opt>`、`^\s*id>` 这类**行首锚定**的规则顶掉（`safeReadStart`）。
  - 只看标记之后的内容，否则滚动缓冲里那份**旧主菜单**会让「IP 没被接受」误判成真。
- **上传之后的命令偶尔根本没被执行（报告里看起来像「脚本没输出」）。**
  这个是**掷硬币**，不是必然 —— 同一台机器 10 次里 5 次丢：

  | 上传 | 紧接着的 `cat README.md` |
  |---|---|
  | 成功（0.3s） | 0.1s，捕获到全文 ✅ |
  | 成功（0.5s） | 3.1s，只有一个提示符 ❌ |
  | **被对端跳过** | 3.0s，只有一个提示符 ❌ |

  3.0~3.1 秒正好是「输出静止 3 秒」兜底，说明结束标记**从未上过线** ——
  而捕获输出直接挂在 SSH 原始数据流上（不经过 zmodem 那一层），所以这**不是「日志没打印」**。
  真因：zmodem 协议结束（本地 `close()` 返回）≠ 远端 `rz` 已退出，
  这段窗口里发过去的命令被 `rz` 当成协议数据吃掉。
  修法就一件事：**上传结束后等远端提示符回来，再交还给调用方**（等不到也只是慢一点，不报错）。
- **报告不再让「没等到结束标记」看起来像「跑了但没输出」**：新增一行警告，说明命令
  **很可能没有真正执行**。这条以前是隐形故障，连续多次部署报告都只有空输出，
  方向全被带偏到「脚本是不是有问题」。
- **配置写入的 rename 加了退避重试**：Windows 上目标文件被杀毒/索引/编辑器短暂占用时
  `MoveFileEx` 会抛 EPERM/EBUSY，表现为「改了设置却没保存」且毫无提示。
- **「没认出来」时给出判断**：区分「屏幕上有编号列表 / `xxx>` 提示符 → 是菜单，只是规则没覆盖」
  和「屏幕上没有菜单特征 → 很可能压根没有这一步，留空 userChoice 更省事」。
  以前只丢一段原文，用户不知道该改配置还是该留空。
- **主菜单的强/弱特征拆成两个设置**：裸提示符（`Opt>`、`[Host]>`）单独放 `bastion.menuHints.hostPromptLoose`，
  只用于「第一次等主菜单」。判断「IP 被拒绝、又回到输 IP」**只用强特征** ——
  因为输完 IP 后那行回显是 `Opt> Opt> 10.0.0.10`，用提示符判断会把它误当成「又回到输 IP」而白白报错。
- **部署报告有了稳定入口**：报告原来只在结束时弹一下状态栏就没了，等你想看已经找不到。
  现在视图标题栏有 📄 按钮（`bastion.openLastDeployReport`）、总览面板里有「最近一次部署」一节、日志里也写出报告路径。
- **单击语义统一**：每个列表项的**单击 = 该项最自然的动作**，其它动作一律右键菜单（分组为
  `1_主操作` / `2_编辑|2_操作` / `3_删除`）。唯一例外是**部署任务：单击 = 打开文件编辑**，
  执行走行内 ▶ 按钮 —— 跑一次部署不能是「手滑点一下」的后果。
- **部署任务的命令字段支持数组写法**（`"preCommand": ["sudo -i", "cd /etc"]`）—— 和快捷命令、docker compose
  一个手感，不用再写 `\n` 转义。字符串写法仍然兼容，两种可混用。以前只支持字符串，
  用户「想输多条语句却不知道怎么写」是真实反馈。
- **覆盖模式的报错不再骗人**：以前那条「远端已存在 X（覆盖模式=跳过），未上传」是**写死的**，
  于是设了「覆盖」却仍被跳过时，日志把原因说成是跳过模式造成的，排错方向直接跑偏。
  现在会分清「按 skip 设置跳过」和「已发出覆盖请求但对端拒绝了」，并把**实际发出的 rz 命令**打进日志
  （`启动上传：\`rz -y\`（覆盖模式=overwrite，来自设置 bastion.uploadOverwrite）`）。
- **报告如实写出实际覆盖模式**，并说明未上传的真实原因。
- **菜单导航日志补上耗时**：`命中「userPrompt」（900ms）`。
- **直连档案执行部署时白等菜单、还把 host 打进 shell**：直连也会走堡垒机那套「等选机菜单 → 输 IP → 选用户」，
  于是干等一个永远不出现的菜单（6 秒超时 + 1.2 秒兜底），再把档案里的 `host` 当成目标机 IP 打进已经进去的 shell。
- **`hosts` 为空时部署任务静默什么都不做**：报告显示 `0/0 成功`，看起来像「跑了但没反应」。
  现在会直接报错说明原因（堡垒机档案必须在 `hosts` 里填目标机）。
- **管理员账号没有「选用户」这一步时会把序号打进 shell**：有些堡垒机账号输完目标机 IP 直接进 shell。
  旧实现会傻等选用户菜单超时，然后把序号（默认 `1`）打进已经进去的 shell —— 既白等 10 秒，又执行了一条叫 `1` 的命令，
  还让后续命令全部错位。现在输完 IP 会同时等「选用户菜单 / shell 提示符 / 又回到输 IP」，按先到的分支走。
- **目标机 IP 没被接受时静默错位**：堡垒机会把菜单重画回输 IP 那一步，现在能识别并**直接报错说明原因**，不再硬着头皮往下发。
- **连接断开后端口转发不清理**：`stopForwardsOfConn` 导入了却从未被调用，死隧道会一直留在列表里。
- **一条写错的条目会让整份配置被清空**：快捷命令、转发规则的校验原本要求「数组里每一项都合法」，
  只要一条字段写错，整份文件就被判为损坏、备份成 `.bak` 并清空列表。现在改为逐条筛选，坏条只跳过自己。
- **高危命令黑名单误报**：旧规则会把 `rm -rf /tmp/build` 判成「删除根目录」。误报会让人养成无脑点确认的习惯，
  防线等于没有。规则改为锚定「几乎不可能是本意」的写法（`rm -rf /` 报，`rm -rf /tmp/x` 不报；备份方向的 `dd if=/dev/sda of=…` 不报）。
- **小文件传完记成 `0 B/s`**：样本太短算不出速率时不写这个字段，而不是存 0。
- **命令里混进裸 `\r` 会提前提交半条命令**：换行拆分现在同时认 `\n` / `\r\n` / 裸 `\r`。
- **菜单认不出来时不再让人干瞪眼**：以前只打印一句「未识别到提示」，用户既看不到自己的菜单长什么样、
  也没法把规则填进设置，等于死路。现在会把**当时屏幕上的原文整段打出来**，并指明该改哪个设置。
- **`[zmodem] detect frame hex` 刷屏**：收进 `bastion.verboseLog`（默认关），不再把真正有用的日志行挤掉。
- **清单漂移**：`bastion_exec` 等 4 个语言模型工具漏了 `onLanguageModelTool:` 激活事件（只有后加的 `bastion_habits` 有）。
  新增的清单对账测试当场抓到的。

### 改进

- **堡垒机菜单导航不再靠固定等待**：原来是一串 `sleep(800/1500/2000)`，网络慢一拍就错位。
  现在等屏幕画完再读屏认提示，认出就立刻走（主菜单实测 ~400ms 命中）；
  认不出来退回固定等待（等于旧行为，不会更差）。识别正则可用 `bastion.menuHints.*` 覆盖，不用等作者改代码。
  内置规则全部来自**真实抓下来的菜单原文**（某厂商堡垒机 实测：`进行搜索` / `输入资产[...]的账号ID` / `ID>`），
  不是猜的；英文/日文界面也有对应写法。
- **高危命令检查扩展到部署任务与快捷命令**（原本只拦 AI），人工路径用「确认」而非「拒绝」——命令是你写的，你有权执行。
- **部署结束后回收成功会话的终端**：失败的**保留**（那里是出错现场，关掉等于销毁证据），策略由 `bastion.deployTerminalPolicy` 控制。
- **任务结束时不再弹窗打断**：完成回执走状态栏，几秒后自动消失。
- **改了配置文件保存即生效**：监听 `~/.bastionshell/*.jsonc`，侧边栏自动刷新，不用手动点。
- **AI 收到的高危拦截信息带原因**：说明命中了哪条规则、匹配到哪段原文，而不是一句「已被拦截」。

## 0.1.0

首个公开版本。

- 连接复用：一条堡垒机连接认证一次（密码 + MFA），后续开 N 个 shell 会话直接复用。
- MFA 在终端内输入（带倒计时），不弹窗。
- rz/sz 文件传输（ZMODEM），适配 lrzsz。
- 部署任务：文件式任务，批量连接目标机 → 前置命令 → 上传 → 脚本。
- 快捷命令、端口转发、批量连接。
- AI 桥接：`bastion_exec` 让运行在 VS Code 里的 AI 插件能在服务器上执行命令。

---

## 附录：0.3.6 → 0.3.11 全貌（一页看懂）

0.3.6 是「AI 访问」时代的起点（令牌 / 权限分档 / 会话绑定 / 管理入口）。之后六版做的事可以归成四类，
下面把「现在是什么样」和「哪一版变成这样」对齐，避免翻六篇更新日志还拼不出来。

### 一、MCP 工具从 8 个涨到 13 个

| 工具 | 用途 | 哪一版加的 |
|---|---|---|
| `bastion_listSessions` | 会话清单（id / 名字 / 状态 / 绑定） | 早期 |
| `bastion_listProfiles` | 可用连接档案 | 早期 |
| `bastion_exec` | 执行命令（结构化状态；0.3.9 起带 `waitMs/quietMs/mode/background/logToFile/force`） | 早期（0.3.9 重做） |
| `bastion_tail` | 看屏幕最后几行 | 早期 |
| `bastion_connect` | 连新机器（0.3.8 起可 `as` 直接起别名） | 早期（0.3.8 增强） |
| `bastion_habits` | 读/写"这台机器上的习惯" | 早期 |
| `bastion_push` / `bastion_pull` | 传文件（rz/sz） | 早期 |
| `bastion_health` | 端点自检（0.3.11 升级成诊断面板：代际 / 客户端能力 / 在跑作业 / 绑定清扫 / 请求头 / 提示规则） | 早期（0.3.11 重做） |
| `bastion_use` | 把"我正在操作哪条会话"记在服务端 | **0.3.6** |
| `bastion_wait` | 等作业结束或等某个正则（一整个 `sleep` 的替代品） | **0.3.9** |
| `bastion_job` | 按字节偏移增量读完整日志 | **0.3.9** |
| `bastion_cancel` | 发 Ctrl-C 收场（误起的 sleep / tail -f） | **0.3.9** |

### 二、执行协议（exec）两级跳

| 版本 | 变化 |
|---|---|
0.3.6 | 加 `idempotencyKey`（失败重试不会把 `rm`/`restart` 跑两遍）+ `expectCursor` 乐观并发 |
0.3.9 | 从「一个布尔值」改成**结构化状态机**：`working` / `input_required` / `completed` / `failed` / `cancelled`，带 `exitCode`/`elapsedMs`/`jobId`/`markerSeen`；`quietMs` 从 3s 改 15s（长构建不再被误判）；超时不算失败，转作业 |
0.3.11 | **完成判定归作业自己**（哨兵 + 静默，exec 超时返回后仍生效）；静默不能单独判完成；`elapsedMs` 按完成时刻；`session_exited` / `session_lost` 分开；哨兵识别容错 ANSI 前缀；`interactive` 也给 `jobId` |

### 三、MCP 协议：legacy → 2026-07-28（modern）

| 版本 | 变化 |
|---|---|
0.3.9 | 结果带 `structuredContent`，客户端不用再从文本猜状态 |
0.3.10 | **一步到 2026-07-28**：`server/discover`、每请求 `_meta`、`resultType`、`ttlMs`+`cacheScope`、**Tasks 扩展**（`tasks/get|cancel|update`）、`MCP-Protocol-Version` 头；错误改成 400/404（legacy 仍 200） |
0.3.11 | **MRTR**（`input_required` + `requestState` 往返）、**`subscriptions/listen`**（SSE 推作业状态）、`outputSchema`（exec 族四工具）、**能力驱动降级**（没声明 elicitation 就不给往返，避免客户端抛 `no handler` 把作业卡死） |

### 四、会话身份与 AI 访问（"命令别打到别的机器上"）

| 版本 | 变化 |
|---|---|
0.3.6 | 会话不可变 id `s-xxxx`；`bastion_use` 服务端绑定；解析顺序 *id > 全名 > 别名 > 唯一片段*，歧义拒绝；写操作 fail-closed；多客户端令牌 + 权限分档（observer/operator/full）；管理入口搬到左侧「AI 访问」树 + 右侧总览；私钥口令可记住；密码失效有出路 |
0.3.7 | 修「签发令牌后消失」（写回覆盖 `clients`）、修「只带请求头的客户端看不见」 |
0.3.8 | 连接时直接起别名（`as`）、绑定上限 8 → 32（`A`…`AF`） |
0.3.11 | 绑定加载即清扫（死会话不再占别名）；「会话已关闭」与「指认不到」文案分开 |

### 五、0.3.11 独有的新增

- **命令「BastionShell: 自检执行协议」**：四条内置命令 + 断言表，30 秒自证协议层没坏
- **设置 `bastion.inputPromptRules`**：自定义交互提示规则（陌生提示不用等发版）

### 六、规模（0.3.11）

- MCP 工具 **13** 个、命令 **64** 条、设置项 **21** 个
- 单元测试 **678** 条（0.3.6 时约 400 条）
- 契约文档：`docs/exec-protocol.md`、`docs/mcp-protocol.md`、`docs/session-identity.md`