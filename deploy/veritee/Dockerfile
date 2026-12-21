# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# UmbraDB's container image for TEE deployment (deploy/veritee/README.md). One image holds both UmbraDB and
# PostgreSQL 18, because a Veritee application disk embeds a single application image: the deployment runs it twice,
# as the database and as UmbraDB. The configuration is baked in and reads its settings from the environment
# (umbradb.config.ts). Build from the repository root:
#
#   docker build -f deploy/veritee/Dockerfile -t umbradb-veritee .
#
# Base images are pinned by digest. PostgreSQL is the repository's one PostgreSQL pin (test/postgres-image.ts, held to
# by test/dependencies/postgres-image.test.ts and the supply-chain gate): move it there, not here. Node.js comes from
# the official image on the same Alpine release (musl), whose libstdc++ and libgcc the PostgreSQL image already has.
# Deploy the pushed image by its digest as well.

FROM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /src
# .npmrc keeps ignore-scripts=true: no dependency's install script runs.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
# The configuration is type-checked and validated here with sample settings; the deployment supplies the real ones.
# @types (Node.js's) outlives the prune, so that `umbradb config check` also type-checks inside the image.
RUN npm run build \
 && UMBRADB_NETWORK=preview UMBRADB_NODE_URL=wss://rpc.preview.midnight.network \
    node dist/cli/main.js config check deploy/veritee/umbradb.config.ts \
 && cp -a node_modules/@types /tmp/types \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@types && mv /tmp/types node_modules/@types \
 && npm pack --silent --pack-destination /tmp \
 && mkdir /app \
 && tar -xzf /tmp/umbradb-*.tgz -C /app --strip-components=1 \
 && mv node_modules /app/ \
 && cp deploy/veritee/umbradb.config.ts /app/umbradb.config.ts \
 && cp deploy/veritee/healthcheck.mjs deploy/veritee/start.sh deploy/veritee/restore-snapshot.mjs /app/
# The IPIR+SP add-on (npm run build:native, for mod-dust and mod-shielded) is not built: the configuration runs neither.

FROM postgres:18-alpine@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873
LABEL org.opencontainers.image.source=https://github.com/midnightntwrk/umbradb
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# PostgreSQL (the image's postgres user, uid 70) maps this uid to the umbradb role by peer authentication, so the user
# must exist in the image that runs PostgreSQL too.
RUN addgroup -S -g 10001 umbradb \
 && adduser -S -D -H -u 10001 -G umbradb -h /app -s /sbin/nologin umbradb
# The package as npm would install it (package.json's `files`), its production dependencies, and the configuration,
# which imports "umbradb": the package's own name, resolved to /app.
COPY --from=build /app /app
WORKDIR /app
USER umbradb
# UmbraDB's readiness (healthcheck.mjs). A deployment that runs this image as PostgreSQL overrides it.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
# The umbradb CLI; before `run` it exports the database's history (start.sh).
ENTRYPOINT ["/bin/sh", "/app/start.sh"]
CMD ["run", "--config", "/app/umbradb.config.ts"]
