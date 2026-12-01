# syntax=docker/dockerfile:1

FROM node:22-alpine

LABEL org.opencontainers.image.title="PromptGate" \
      org.opencontainers.image.description="LLM prompt injection gateway with relay and key-passthrough modes" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# 运行期依赖，node:sqlite 与 fetch 均为 Node 22 内置，无需 npm install
COPY package.json ./
COPY docker-entrypoint.mjs ./
COPY server ./server
COPY public ./public

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    PG_DATA_DIR=/data

RUN mkdir -p /data && chown -R node:node /app /data

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 入口以 root 启动，先修正挂载目录归属，再降权到 node（uid 1000）运行
ENTRYPOINT ["node", "/app/docker-entrypoint.mjs"]
