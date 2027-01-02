# BastionShell CLI — 常驻 MCP 容器镜像（Node 22 Alpine，多阶段构建，非 root 运行）
#
# 构建：docker build -t bastionshell-mcp .
# 推荐通过 docker-compose.yml（带 Caddy 自动 HTTPS / 自有 SSL 证书）启动，详见 docs/docker-mcp.md。

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run compile && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app

# 只保留最小运行时依赖与编译产物；创建非 root 用户（UID/GID 1000，方便与宿主机挂载权限对齐）
RUN apk add --no-cache openssh-client ca-certificates \
  && deluser --remove-home node 2>/dev/null || true \
  && addgroup -g 1000 bastion \
  && adduser -D -u 1000 -G bastion -h /home/bastion bastion \
  && mkdir -p /home/bastion/.bastionshell /home/bastion/.ssh /etc/bastionshell/certs \
  && chmod 700 /home/bastion/.ssh \
  && chown -R bastion:bastion /home/bastion /etc/bastionshell

COPY --from=builder --chown=bastion:bastion /app/package.json ./
COPY --from=builder --chown=bastion:bastion /app/node_modules ./node_modules
COPY --from=builder --chown=bastion:bastion /app/out/core ./out/core
COPY --from=builder --chown=bastion:bastion /app/out/engine ./out/engine
COPY --from=builder --chown=bastion:bastion /app/out/cli ./out/cli

USER bastion

ENV NODE_ENV=production \
    HOME=/home/bastion \
    BASTIONSHELL_SHARED_DIR=/home/bastion/.bastionshell \
    BASTIONSHELL_KNOWN_HOSTS=/home/bastion/.bastionshell/known_hosts \
    BASTIONSHELL_DAEMON=1 \
    BASTIONSHELL_NO_TERM=1 \
    BASTIONSHELL_HOST=0.0.0.0 \
    BASTIONSHELL_MCP_PORT=39311 \
    BASTIONSHELL_STRICT_PORT=1

EXPOSE 39311

# 自动兼容 HTTP（反代模式）与原生 HTTPS（直出 TLS 模式）探活，不依赖 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const tls=Boolean(process.env.BASTIONSHELL_TLS_CERT&&process.env.BASTIONSHELL_TLS_KEY);const mod=require(tls?'node:https':'node:http');const port=process.env.BASTIONSHELL_MCP_PORT||39311;const req=mod.request({host:'127.0.0.1',port,path:'/healthz',method:'GET',...(tls?{rejectUnauthorized:false}:{})},res=>process.exit(res.statusCode===200?0:1));req.on('error',()=>process.exit(1));req.end();"

ENTRYPOINT ["node", "/app/out/cli/main.js"]
CMD ["serve", "--daemon", "--no-term"]
