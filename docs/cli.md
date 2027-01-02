# BastionShell CLI —— 使用手册

> 同一份内核（`src/core`）的**第二个宿主**：不开 VS Code，也能在有 MFA 的堡垒机 / 生产机上
> 让 AI 干活。终端、MCP、行动面板都在一个进程里；不打包运行时，**npm 包只有 0.4MB**。

## 装

要求 **Node ≥ 22**。

```bash
npm install && npm run compile && npm pack      # 产出 bastion-vscode-<版本>.tgz（约 396 KB）
npm install -g ./bastion-vscode-0.3.21.tgz      # 之后直接用 `bastionshell`
```

不想装全局：在仓库里 `node out/cli/main.js …`，参数完全一样。

## 三条命令

```bash
# ① 交互式终端 + MCP（Ctrl-] 退出，远端字节原样直通）
bastionshell connect xzt

# ② 后台：会话 + MCP + 网页终端，远端输出实时打在当前终端
bastionshell serve xzt

# ③ 跑一条就走（脚本 / CI）
bastionshell run xzt --exec "systemctl status nginx"

# ④ 云同步（WebDAV / S3 兼容 / SFTP / 手动快照导出导入）
bastionshell sync status
bastionshell sync config webdav --url https://dav.example.com/dav --username alice
bastionshell sync both webdav            # 双向同步（冲突不覆盖，退出码 3）
bastionshell sync export ./backup-dir    # 导出快照到 ./backup-dir/bastion-sync/
bastionshell sync import ./backup-dir --mode overwrite
```

`serve` 还可以一次连多条（**共用一个 MCP 端点**）：

```bash
bastionshell serve xzt xb cana
```

启动后会打印三个地址：

```
[bastion] MCP 已启动：http://127.0.0.1:51913/mcp
[bastion] 端点文件：C:\Users\…\.bastionshell\mcp-cli.json
[bastion] 网页终端：http://127.0.0.1:51914/term?token=…
[bastion] 浏览器打开：http://127.0.0.1:51914/term?token=…
```

| 地址 | 干什么 |
|---|---|
`/term?token=…` | 真终端（xterm.js，本地资源，**离线可用**）；多会话时顶栏有下拉 |
`/ui?token=…` | 行动面板：在跑数量、动作分组、可取消、可按会话筛 |
`/mcp` | AI 客户端的 MCP 端点 |

## 连接调试（`-v / -vv / -vvv`）

所有命令都认 `-v / -vv / -vvv`（等价 `ssh -v/-vv/-vvv`；可叠加：`-v -v -v` = `-vvv`；放命令前后都行）；日志写 **stderr**（不污染终端/命令输出）。也可以写环境变量 `BASTIONSHELL_DEBUG=1|2|3|v|vv|vvv`（与旗标取较大；桌面壳/脚本透传用）：

```bash
bastionshell run xzt --exec "hostname" -v      # 阶段时间线：卡在哪一步、在等什么；等 >5s 打「⏳ 仍在等 …（已 Ns）」心跳
bastionshell connect xzt -vv                  # + 细节：代理来源/认证方式/主机密钥/重试
bastionshell run xzt --exec "hostname" -vvv   # + ssh2 协议级日志（ssh2> 前缀：KEX/算法/认证协商/服务端 debug）
BASTIONSHELL_DEBUG=vvv bastionshell serve xzt # 环境变量等价
```

- **只加日志**，不改任何超时与连接流程；`--exec` 后面的命令哪怕就叫 `-v` 也不会被当旗标摘掉；
- 密码 / 口令 / 动态码不会出现在日志里（每行输出前还会把已知敏感值再抹成 `***`）；
- 典型卡住输出：`▶ 等 经代理建立隧道（…；上限 30s）` → `⏳ 仍在等 经代理建立隧道（已 5s / 上限 30s）` → `✘ 经代理建立隧道 超时（15.0s）：…握手超时（15s）`；
- VS Code 扩展里同样有：命令「BastionShell: 连接调试日志（-v / -vv / -vvv）…」/ 设置 `bastion.debugLevel`，输出到「输出 → BastionShell」并写 `~/.bastionshell/logs/bastion-debug.log`。

## 让 AI 连上

端点文件 `~/.bastionshell/mcp-cli.json`：

```json
{ "url": "http://127.0.0.1:51913/mcp", "token": "a8691d09…", "pid": 12345,
  "profile": "xzt+xb", "sessionId": "s-3fbc-1", "termUrl": "http://127.0.0.1:51914/term?token=…" }
```

客户端配置（Streamable HTTP）：

```json
{ "mcpServers": { "bastion": {
  "url": "http://127.0.0.1:51913/mcp",
  "headers": { "Authorization": "Bearer <上面的 token>" }
} } }
```

> 桌面版的「⚡ / 🗂」会直接把这段配好：顶栏有「复制客户端配置」。

## 工具（15 个）

| 工具 | 说明 |
|---|---|
`bastion_listSessions` | 列出本进程的会话（id + 档案名） |
`bastion_health` | 端点自检（版本、会话、屏幕状态、最近作业） |
`bastion_listProfiles` | 共享 `profiles.jsonc` 里的档案 |
`bastion_use` | 把某个客户端绑定到一条会话（之后可省略 `session`） |
`bastion_exec` | 执行命令（能挂哨兵就**只认哨兵**，不会把长命令误判成结束） |
`bastion_wait` / `bastion_job` / `bastion_cancel` | 作业查询与取消（Ctrl-C，尽力而为） |
`bastion_tail` | 读屏幕末尾（已去 ANSI、`\r` 覆盖只留最后一段） |
`bastion_push` / `bastion_pull` | 传文件（直连档案走 **SFTP**，通道打不开自动回退 **rz/sz**；base64 通道已删除） |
`bastion_write` / `bastion_read` | **写/读远端文本**（`path` + `content`，走 SFTP/rz，**不经过 shell**，没有引号/heredoc 问题；read 默认只回 32KB，可 `tail`/`offset`+`maxBytes`） |
`bastion_habits` | 读/写个人习惯（`read` / `remember` / `setPrivilege`），写**共享** `habits.jsonc` |

| `bastion_connect` | **AI 新建连接**：密钥档案直接连；密码档案需要宿主有密码（桌面密码框 / stdin 密码表），否则给出可读原因 |

> 连上之后 `bastion_listSessions` 会多一条，exec/tail 用 `session:` 指定即可。

多会话时要指定 `session`（**会话 id 或档案名都行**）：

```json
{ "name": "bastion_exec", "arguments": { "command": "hostname", "session": "xb" } }
```

不指定且有多条时，会明确报错并列出可用会话 —— **不猜**。

## 和扩展的差别

| 能力 | 扩展 | CLI |
|---|---|---|
| 工具数 | 15 | 15（`connect` / `write` / `read` 已对齐） |
| 行动面板 | ✅ 右侧停靠 / 独立网页 | ✅ `/ui`（可按会话筛） |
| 传输期键盘锁 / zmodem rz-sz | ✅ | 键盘锁 ❌；`rz`/`sz` 在 `ui` 模式 ✅（桌面终端那条 WS，文件落在 `~/Downloads/BastionShell`），`serve` 的网页终端 ❌ |
| 部署任务 / 端口转发 | ✅ | **部署任务**：`ui` 模式（= 桌面版，HTTP `/api/deploy/*` + 共享 `deploy-tasks`/`deploy-reports`）✅；独立 CLI 子命令 ❌（`0.4.23` 起）。**端口转发**：`ui` 模式 ✅。目录/大文件：打包 `tar`/`zip` 走 SFTP/rz 或部署任务（rsync 已在 0.4.24 移除） |
| 跳板机（`jump` / ProxyJump） | ✅ 扩展 0.4.25（`jump` 引用现有 direct 档案、多跳、ssh-config ProxyJump 导入） | ✅ **已对齐**：`run` / `connect` / `serve` / `ui`（含 WS `control`、部署引擎、性能监控、`/api/ssh-config/candidates` ProxyJump 解析、SFTP 云同步）均支持 `jump` 多跳链与 `aliases` 别名，每跳独立认证与 `known_hosts` 校验，仅根跳板走代理 |
| 云同步 | ✅ 扩展 0.4.26（WebDAV / S3 兼容 / SFTP / 手动导出导入；原样传配置+设置，不含密码凭据） | ✅ **已对齐**：独立命令 `bastionshell sync <status\|config\|test\|both\|upload\|download\|export\|import>` + `ui` 路由 `/api/cloud-sync/*`；同步 `~/.bastionshell/` 6 个根文件 + `deploy-tasks/*.json(c)`（密码/Secret 不落盘，与扩展共用同一远端时自动忽略 `settings.json` 不误删） |
| 凭据存储 | SecretStorage | **不落盘**：密钥认证，或每次问密码（桌面把 DPAPI 密码经 stdin 交给 `ui` 进程，也只在内存里） |
| 共享文件 | `~/.bastionshell/*`（profiles / habits / 账本） | 同一份 ✅ |

> 桌面版（`BastionShell.exe`）= 这个 CLI 的 `ui` 模式 + Go 壳，所以上表「CLI」这一列就是桌面版的能力；
> `serve` 指纯命令行起会话那种用法（网页终端，不接 zmodem）。

## 安全边界（先看清楚再用）

1. **主机指纹：默认校验（known_hosts）**
   - 默认 `--host-key=known_hosts`：第一次见到某台机器 → 打印 sha256 指纹并**记录**到
     `~/.ssh/known_hosts`（TOFU，和 OpenSSH 的 `accept-new` 一致）；以后指纹必须一致，
     **不一致直接拒绝连接**（提示"可能是中间人，也可能是对方换过 key"）。
   - `--host-key=strict`：文件里没有记录也拒绝（最严）。
   - `--host-key=off`：只打指纹不校验（原 v1 行为，仅在完全可信网络里用）。
   - 文件位置可换：`--known-hosts <路径>`。支持 `[host]:port` 与 `|1|` 哈希写法。
   - 不支持：`@cert-authority`、通配符条目（会被跳过并列出，不静默忽略）。
2. **密码只在内存**：桌面 spawn 时经 **stdin** 传入（不进 argv —— argv 在任务管理器里可见）。
3. **token 在 URL 上**：与扩展 `/ui` 的取舍一致；只监听 `127.0.0.1`。
4. `http://` 不是 `https://`：本机回环，不经过网络。

## 多会话（hub-lite）

```
 bastionshell serve xzt xb
        │
        ├─ 会话 s-xxxx-1（xzt）──┐
        ├─ 会话 s-xxxx-2（xb） ──┤ 同一个 MCP 端点
        └─ 网页终端 / 面板 ──────┘（顶栏下拉切换）
```

- 一个进程一个端点 → AI 客户端**只配一次**；
- `bastion_use` 绑定按客户端隔离（多个 AI 各绑各的）；
- 关掉这个进程，端点就没了（这是"一进程多会话"的直接后果；要常驻就用它当服务跑）。

## 常见问题

**Q：报 `找不到 CLI 入口`？**
桌面版会自动探测（环境变量 → exe 同目录 → 往上 3 层找 `bastion-vscode/out/cli/main.js`）。
都没有时设 `BASTIONSHELL_CLI_JS=<仓库>/out/cli/main.js`（先 `npm run compile`）。

**Q：`connect` 说"需要交互式终端"？**
`connect` 要 TTY（raw 模式）。脚本里用 `run` 或 `serve`。

**Q：为什么 `serve` 起来的终端里，我敲键盘没反应？**
`serve` 不接管键盘（那是 `connect`）。它的终端在浏览器 `/term` 里。

**Q：传文件怎么选通道？**
直连档案默认 SFTP（复用已认证连接、可续传）；堡垒机档案降级 base64。
覆盖策略：`BASTIONSHELL_OVERWRITE=skip|overwrite|rename`（默认 skip）。

**Q：账本在哪？和扩展是同一份吗？**
`~/.bastionshell/action-ledger.jsonl`，字段与扩展一致（`actionId/brief/steps/status/exitCode/elapsed`），
外部面板不用区分宿主。

## 进程生命周期（为什么不该看到一堆 node）

桌面（Wails）会 spawn 一个 `serve` 子进程，**它跟着桌面进程活**：

- 桌面正常退出 → 子进程收 SIGTERM 退出；
- 桌面被强杀（更新/崩溃/任务管理器结束任务）→ 子进程每 5 秒检查父进程，发现没了就自己退出。

如果哪天又看到残留的 `node out/cli/main.js serve`，可以直接结束掉；
它们只是占着 SSH 连接和两个回环端口，不会影响档案或账本。

排查用的一行（PowerShell）：

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'out[\\/]cli[\\/]main\.js' } |
  Select-Object ProcessId, CommandLine
```

## 桌面版里的 ⚡ / 🗂（不用敲命令）

装好桌面版后，侧边栏档案行有 **⚡**（单条）、工具栏有 **🗂 组**（多条共用一个端点）：

| 入口 | 行为 |
|---|---|
⚡ 单条 | 密钥档案直接开；密码档案先弹密码框（密码只经 stdin 传给子进程） |
🗂 组 | 勾选多个档案 + 填密码 → **一个进程**连上，网页终端顶栏可切换会话，MCP 只配一次 |

窗口顶栏会显示 **MCP 地址**（点一下复制）和 **复制客户端配置**（`{"url":…,"token":…}`）。
关掉窗口时，它起的 CLI 进程会跟着退出（`--parent-pid`，不会留孤儿 node）。

**便携副本**：桌面发行包（`dist/BastionShell-0.9.2-win-x64.zip`）里自带 `bastion-cli/`（约 10MB，
不含 Node 运行时）。换台机器只要装了 Node ≥ 22，双击 exe 就能点 ⚡ —— 不需要仓库、不需要 `npm install`。

打包命令（在仓库里）：

```bash
node tools/make-portable-cli.mjs      # npm pack → <dist>/bastion-cli → npm install --omit=dev
```

真机验证（从 dist 目录启动，模拟"没有仓库的机器"）：

```
找到 CLI 入口：…\dist\desktop-0.9.2\bastion-cli\out\cli\main.js
GET /api/shell/cli?profile=xzt → 302
便携副本 serve xzt → MCP bastion_exec → portable-mcp-ok / 退出码 0
```

## 自己验证（真机 e2e）

```bash
npm run e2e:cli
# ✓ MCP 基础 6 / ✓ 网页终端 5 / ✓ 行动面板 9 / ✓ 传文件 5 / ✓ 多会话 5   → 30 pass / 0 fail
```

需要真档案（默认 `xzt` / `xb`）。设计与取舍见 `docs/cli-host.md`。
