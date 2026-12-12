# Kiwi on Node: one process serving HTTP on 8787, its state under /data (or S3).
#
#   docker build -t kiwi .
#   docker run -p 8787:8787 -v kiwi-data:/data --env-file kiwi.env kiwi
#
# The build needs no Rust toolchain: `pnpm build` downloads the engine's wasm modules a
# release built from these sources (host/packages/engine-wasm/scripts/fetch.mjs), or keeps
# the ones a local `pnpm --filter @kiwi/engine-wasm build` left in the build context.
# docs/configuration.md lists the variables; deploy/node/kiwi.env.example is a file to start from.

FROM node:22-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@kiwi/adapter-node..."
RUN pnpm build && pnpm --filter @kiwi/adapter-node build

FROM node:22-slim
WORKDIR /opt/kiwi
COPY --from=build /src/host/packages/adapter-node/dist/kiwi-node.mjs dist/kiwi-node.mjs
COPY --from=build /src/host/packages/adapter-node/wasm wasm
RUN mkdir /data && chown node:node /data
USER node
ENV KIWI_DATA_DIR=/data
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
CMD ["node", "dist/kiwi-node.mjs", "--port", "8787", "--host", "0.0.0.0"]
