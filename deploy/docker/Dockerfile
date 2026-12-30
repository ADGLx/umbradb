# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# UmbraDB's container images (deploy/docker/README.md): UmbraDB alone, PostgreSQL supplied separately. Build from the
# repository root:
#
#   docker build -f deploy/docker/Dockerfile -t umbradb .                                  # the default target
#   docker build -f deploy/docker/Dockerfile --target umbradb-pir -t umbradb-pir .         # with IPIR+SP
#
# The build stage runs on the builder's platform and its output is platform-independent JavaScript and WebAssembly, so
# umbradb has no RUN step and a multi-platform build needs no emulation. umbradb-pir's add-on is native: build each of
# its platforms on a machine of that platform.

FROM --platform=$BUILDPLATFORM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /src
# .npmrc keeps ignore-scripts=true: no dependency's install script runs.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
# @types (Node.js's) outlives the prune, so that `umbradb config check` also type-checks inside the image.
RUN npm run build \
 && UMBRADB_NETWORK=preprod UMBRADB_NODE_URL=wss://rpc.preprod.midnight.network UMBRADB_DB_HOST=postgres \
    node dist/cli/main.js config check deploy/docker/umbradb.config.ts \
 && cp -a node_modules/@types /tmp/types \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@types && mv /tmp/types node_modules/@types \
 && npm pack --silent --pack-destination /tmp \
 && mkdir /app /snapshot /data \
 && tar -xzf /tmp/umbradb-*.tgz -C /app --strip-components=1 \
 && mv node_modules /app/ \
 && cp deploy/docker/umbradb.config.ts /app/umbradb.config.ts \
 && cp deploy/docker/healthcheck.mjs deploy/docker/start.sh deploy/docker/restore-snapshot.mjs /app/

# The IPIR+SP add-on, without its GPU backends: the CPU answers.
FROM rust:1.92.0-slim-trixie@sha256:bf3368a992915f128293ac76917ab6e561e4dda883273c8f5c9f6f8ea37a378e AS addon
WORKDIR /src/native/ipir-sp
COPY native/ipir-sp ./
# The toolchain rust-toolchain.toml pins, then the add-on at node/ipir-sp-server.node.
RUN rustup toolchain install --no-self-update \
 && bash build.sh native --no-default-features --features fast-block-compile

# On glibc, as the add-on is built.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS umbradb-pir
LABEL org.opencontainers.image.source=https://github.com/midnightntwrk/umbradb
LABEL org.opencontainers.image.description="UmbraDB, a Midnight indexer, with a standard set of modules and private shielded and Dust sync (IPIR+SP)"
LABEL org.opencontainers.image.licenses=Apache-2.0
COPY --from=build /app /app
# Where the package loads it from; the configuration runs the private-sync modules when it is there.
COPY --from=addon /src/native/ipir-sp/node/ipir-sp-server.node /app/native/ipir-sp/node/ipir-sp-server.node
COPY --from=build --chown=node:node /snapshot /snapshot
COPY --from=build --chown=node:node /data /data
WORKDIR /app
USER node
RUN UMBRADB_NETWORK=preprod UMBRADB_NODE_URL=wss://rpc.preprod.midnight.network UMBRADB_DB_HOST=postgres \
    node dist/cli/main.js config check /app/umbradb.config.ts
EXPOSE 8091 8081
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
ENTRYPOINT ["/bin/sh", "/app/start.sh"]
CMD ["run", "--config", "/app/umbradb.config.ts"]

# Last, so that it is the default target.
FROM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS umbradb
LABEL org.opencontainers.image.source=https://github.com/midnightntwrk/umbradb
LABEL org.opencontainers.image.description="UmbraDB, a Midnight indexer, with a standard set of modules"
LABEL org.opencontainers.image.licenses=Apache-2.0
# The configuration imports "umbradb", the package's own name, resolved to /app.
COPY --from=build /app /app
COPY --from=build --chown=node:node /snapshot /snapshot
WORKDIR /app
# The base image's unprivileged user.
USER node
EXPOSE 8091 8081
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
ENTRYPOINT ["/bin/sh", "/app/start.sh"]
CMD ["run", "--config", "/app/umbradb.config.ts"]
