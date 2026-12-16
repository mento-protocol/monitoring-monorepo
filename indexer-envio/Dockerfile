# Self-hosted Envio indexer image. Build from the repository root so
# the install uses the root pnpm lockfile:
#   docker build -f indexer-envio/Dockerfile -t indexer-envio .
# Secrets (ENVIO_API_TOKEN, RPC URLs, Postgres and Hasura credentials) are
# runtime environment only. Never COPY a .env file into this image.
FROM node:24.22.1-slim
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches/ patches/
# The root postinstall builds shared-config, so it and its dependencies must
# be installed even though the indexer reads its own checked-in mirrors
# (ADR 0013).
COPY shared-config/ shared-config/
COPY indexer-envio/package.json indexer-envio/

RUN corepack enable \
  && pnpm install --frozen-lockfile \
    --filter "@mento-protocol/indexer-envio..." \
    --filter "@mento-protocol/config..."

COPY indexer-envio/ indexer-envio/
WORKDIR /app/indexer-envio

# Codegen at build time catches config and schema errors before deploy. envio
# start reruns it, so the runtime user must own .envio.
RUN pnpm envio codegen --config config.multichain.mainnet.yaml \
  && mkdir -p .envio/cache \
  && chown -R node:node .envio

ENV NODE_ENV=production \
  ENVIO_INDEXER_PORT=9898
EXPOSE 9898

USER node
# Call the envio binary directly: pnpm through corepack would download itself
# at every container start.
CMD ["node_modules/.bin/envio", "start", "--config", "config.multichain.mainnet.yaml"]
