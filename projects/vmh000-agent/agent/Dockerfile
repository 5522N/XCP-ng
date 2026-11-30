# Dockerfile: the vmh000 management agent (PLAN.md phases 3-4: agent, API and web console).
# Node 24 runs the TypeScript sources directly (type stripping), so there is no build step.
# The container holds no vmh000 credentials: it reaches the host only through the broker on the Mac
# (host.docker.internal:8471) with its bearer token, mounted by Compose as /run/secrets/broker_token.
FROM node:24-bookworm-slim

# Tini as PID 1 so `docker stop` delivers SIGTERM to node and the Harness closes cleanly.
# openssh-client: pi-env reaches sandbox VMs over SSH through agent-gw (phase 7, src/sandbox.ts).
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates openssh-client \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no install scripts run from the dependency tree (pinned 1.7.0 pi packages).
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY web ./web

# The Harness store lives on the named volume mounted at /data; create it owned by the unprivileged user
# so a fresh volume inherits that ownership.
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production NODE_NO_WARNINGS=1 AGENT_DB=/data/agent.sqlite PORT=8470
EXPOSE 8470
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8470/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/main.ts"]
