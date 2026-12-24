# 本地 SSH 测试台（`tools/ssh-testbed`）

在 **WSL** 里起一个只听 `127.0.0.1:2222` 的本地 `sshd`，专门给端到端测试用 ——
真 SSH 连接、真 pty 会话、真 `rz`/`sz`（lrzsz），**不连任何真实机器**。

## 用法

```powershell
# 搭一次（管理员不需要，WSL 允许 -u root；Debian 可换成你装的发行版）
wsl -u root -d Debian -- bash /mnt/c/.../tools/ssh-testbed/setup-wsl.sh 2222
```

脚本可重复跑（幂等）：缺的包才装、已有的 key 不覆盖、sshd 重启、远端测试目录清空重建。
唯一会清掉的是测试台自己的 `/tmp/bastion-e2e/dst`。

跑完会打印测试要用的环境变量，例如：

```powershell
$env:BASTION_E2E_SSH = '127.0.0.1:2222'
$env:BASTION_E2E_USER = 'bastiontest'
$env:BASTION_E2E_KEY = 'C:\Users\<你>\AppData\Local\Temp\bastion-e2e\id_ed25519_2222'
$env:BASTION_E2E_REMOTE_DIR = '/tmp/bastion-e2e/dst'
```

不设这些环境变量时，相关 e2e 用例会**自动跳过**（`npm test` 不受影响）。

## 固定约定（e2e 脚本依赖，别改）

| 项 | 值 |
| --- | --- |
| 端口 | `2222`（第一个参数可改，多套测试台按端口区分） |
| 监听地址 | `127.0.0.1`（只回环） |
| 测试用户 | `bastiontest`（只允许密钥登录，无密码） |
| 私钥 | `%LOCALAPPDATA%\Temp\bastion-e2e\id_ed25519_<port>` |
| 远端目录 | `/tmp/bastion-e2e/dst` |
| 装包 | `openssh-server` + `lrzsz`（`rz` 上传 / `sz` 下载） |

## 能测什么

- **传输标准工具**（`src/test/transferE2E.test.ts`）：能力探测（rz/sz/tar/md5sum）、
  真 ZMODEM（`rz`）上传、远端文件权限/可读性、中文/空格文件名。
- **部署引擎 e2e**（脚本放 `C:/Temp/` 或各自的任务目录）：真 SSH 直连档案、
  多阶段/跨档案/会话复用、`rz` 上传、报告/重跑等。

> 目标机**没有** `rz` 的降级/报错路径不靠这个测试台覆盖 —— 由
> `src/test/transferPath.test.ts` 的纯逻辑单测钉住（测试台本身装了 lrzsz）。
