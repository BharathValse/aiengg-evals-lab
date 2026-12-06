# One image for every service; the task definition picks the entrypoint. Build from the repository root:
#   docker build -f deploy/Dockerfile -t tutor .
FROM node:22-bookworm-slim
WORKDIR /app
# Amazon's certificate bundle, so the database connection is verified TLS.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
COPY deploy/package.json deploy/package-lock.json deploy/
RUN cd deploy && npm ci --omit=dev --ignore-scripts && npm cache clean --force
# Only what the services read at run time. No datasets, no eval answers, no local keys.
COPY tools/decisions.mjs tools/paper-search.mjs tools/checks.mjs tools/
COPY prompts/tutor-deployed.txt prompts/
COPY samples/sanitized-source-cards.json samples/
COPY deploy/shared deploy/shared
COPY deploy/server-gateway deploy/server-gateway
COPY deploy/llm-gateway deploy/llm-gateway
COPY deploy/mcp-gateway/registry.mjs deploy/mcp-gateway/server.mjs deploy/mcp-gateway/registry.json deploy/mcp-gateway/
COPY deploy/mcp-servers deploy/mcp-servers
COPY deploy/agent deploy/agent
ENV NODE_ENV=production DATABASE_CA_FILE=/app/rds-ca.pem
USER node
WORKDIR /app/deploy
CMD ["node", "server-gateway/server.mjs"]
