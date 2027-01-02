# Docker 常驻 MCP 部署指南（支持域名 + SSL 证书）

把 BastionShell CLI 持久跑在 Docker 容器里，对外暴露受 Bearer Token 保护的 HTTPS MCP 端点（`POST /mcp`），同时内置 `/healthz` 健康检查、多客户端权限分档（`observer` / `operator` / `full`）以及 `dangerRules.jsonc` 高危命令拦截。

## 架构与三种 SSL 部署方式

| 方式 | 文件 | 适用场景 |
|---|---|---|
| **1. Caddy 自动 HTTPS（推荐）** | `docker-compose.yml` + `docker/Caddyfile` | 有公网域名解析，开放 80/443，自动签发并续期 Let's Encrypt 证书 |
| **2. Caddy + 自有 SSL 证书** | `docker-compose.yml` + `docker/Caddyfile.custom-cert` | 使用云厂商证书（阿里云/腾讯云/Cloudflare Origin）、企业 CA 或自签证书 |
| **3. 单容器原生 HTTPS** | `docker-compose.direct-tls.yml` | 不想跑反代容器或 80/443 已被占用，Node 进程直接加载证书提供 HTTPS（默认 39311） |

---

## 快速开始

### 第 1 步：准备环境变量与强随机 Token

```bash
cp docker/.env.example .env
# 生成 64 位随机主令牌：
openssl rand -hex 32
```

编辑 `.env`，至少填写：

```dotenv
MCP_DOMAIN=mcp.example.com
ACME_EMAIL=admin@example.com
BASTIONSHELL_MCP_TOKEN=<上面生成的随机令牌>
```

> 建议为不同 AI 客户端签发受限令牌（避免所有外部客户端共用全权主令牌）：
> ```dotenv
> BASTIONSHELL_MCP_CLIENTS=readonly-ai:observer:<token1>,ops-ai:operator:<token2>
> ```
> - `observer`：只读（`listSessions` / `tail` / `health` / `use`）
> - `operator`：可执行命令与传文件，但禁止 `bastion_connect` 开新连接
> - `full`：全权

### 第 2 步：准备连接档案与 SSH 私钥

```bash
mkdir -p docker/data/bastionshell docker/data/ssh docker/certs
```

1. 把你的 `~/.bastionshell/profiles.jsonc`（以及可选的 `dangerRules.jsonc`、`habits.jsonc`）放到 `docker/data/bastionshell/`；
2. 把私钥（以及 `known_hosts`）放到 `docker/data/ssh/`，档案里的 `privateKeyPath` 写成容器内路径，例如：
   ```jsonc
   [
     {
       "name": "prod-app",
       "host": "10.0.0.20",
       "port": 22,
       "username": "deploy",
       "authMethod": "key",
       "privateKeyPath": "/home/bastion/.ssh/id_ed25519",
       "mode": "direct"
     }
   ]
   ```
   > 支持 `jump` 多跳跳板机，配置写法与 VS Code 扩展完全一致。
3. 确保权限对容器内用户（UID 1000）可读：
   ```bash
   chmod 600 docker/data/ssh/id_ed25519
   # Linux 宿主机如 UID 不是 1000，按需调整属主：
   # sudo chown -R 1000:1000 docker/data
   ```
   > 如果希望首次连接自动记录 `known_hosts`（TOFU），可以把 `docker-compose.yml` 中 `ssh` 卷末尾的 `:ro` 去掉，或提前用 `ssh-keyscan` 写入 `docker/data/ssh/known_hosts`。

### 第 3 步：按所选 SSL 模式启动

#### 方式 1：自动签发 Let's Encrypt 证书（推荐）

确保 `MCP_DOMAIN` 已解析到服务器 IP 且放行 `80/tcp` 与 `443/tcp`：

```bash
docker compose up -d --build
```

#### 方式 2：使用自有 SSL 证书（Caddy 反代）

1. 将完整证书链和私钥放到 `./docker/certs/`：
   - `./docker/certs/fullchain.pem`
   - `./docker/certs/privkey.pem`
2. 在 `.env` 中切换 Caddyfile：
   ```dotenv
   CADDYFILE=./docker/Caddyfile.custom-cert
   ```
3. 启动：
   ```bash
   docker compose up -d --build
   ```

#### 方式 3：单容器原生 HTTPS（无 Caddy）

将证书放到 `./docker/certs/fullchain.pem` 与 `./docker/certs/privkey.pem` 后直接启动：

```bash
docker compose -f docker-compose.direct-tls.yml up -d --build
```

> 本地/内网测试可快速生成自签证书：
> ```bash
> openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
>   -keyout docker/certs/privkey.pem \
>   -out docker/certs/fullchain.pem \
>   -subj "/CN=mcp.example.com" \
>   -addext "subjectAltName=DNS:mcp.example.com,IP:127.0.0.1"
> ```

---

## 验证与客户端接入

### 1. 健康检查（免鉴权）

```bash
curl -s https://mcp.example.com/healthz
# {"ok":true,"status":"ok","server":"bastionshell-cli","version":"0.4.26-cli","tls":false,"uptimeSec":12,"mode":"daemon","activeSessions":0,"totalSessions":0,"workingJobs":0}
```

### 2. 测试 MCP 接口

```bash
curl -s -X POST https://mcp.example.com/mcp \
  -H "Authorization: Bearer $BASTIONSHELL_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### 3. AI 客户端配置（Claude Code / Cursor / VS Code / Cline 等）

```json
{
  "mcpServers": {
    "bastion": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <你的令牌>"
      }
    }
  }
}
```

容器默认以 **0 会话常驻模式（`--daemon`）** 启动：AI 可先调 `bastion_listProfiles` 查看可用档案，再按需调 `bastion_connect` 建立 SSH 会话，之后执行 `bastion_exec` / `bastion_tail` / `bastion_read` / `bastion_write` / `bastion_push` / `bastion_pull`；单条 SSH 会话断开不会导致容器退出。

---

## 安全建议

1. **绝不把明文 39311 端口暴露到公网**：默认 `docker-compose.yml` 仅在 Docker 内网 `expose: 39311`，外部流量一律经 HTTPS 进入；
2. **高危命令默认拦截**：CLI MCP 的 `bastion_exec` 会自动加载内置高危规则 + `docker/data/bastionshell/dangerRules.jsonc`，命中（如 `rm -rf /`、`reboot`、`mkfs` 等）直接拒绝执行；
3. **优先密钥认证**：私钥只读挂载；如确需密码认证档案，使用 `--passwords-file`（或 Docker Secrets `/run/secrets/...`）把 JSON 密码表注入内存，绝不把密码写进 `profiles.jsonc`；
4. **最小权限令牌**：给外部 AI / CI 分配 `observer` 或 `operator` 令牌，仅把 `full` 主令牌留给可信客户端。
