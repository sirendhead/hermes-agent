# ace-relay sidecar. No dependencies to install: the adapter uses only Node built-ins (fetch, WebSocket, crypto).
# Node >= 22.21 is required for NODE_USE_ENV_PROXY (the egress allowlist runs through a forward proxy).
# Pin the base by digest before the first deploy (see color/deploy/README.md, "Pin the images"):
#   docker buildx imagetools inspect node:22-bookworm-slim
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
FROM ${NODE_IMAGE}
ENV NODE_ENV=production NODE_USE_ENV_PROXY=1
WORKDIR /app
COPY --chown=root:root package.json ./
COPY --chown=root:root src ./src
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "src/healthcheck.mjs"]
CMD ["node", "src/main.mjs"]
