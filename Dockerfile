# syntax=docker/dockerfile:1

# ---------- build ----------
FROM node:22-bookworm-slim AS build

# better-sqlite3 needs a toolchain to compile its native binding.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install with the dev toolchain first so the frontend can be built.
COPY package.json package-lock.json* ./
# Vite 8 and the pinned esbuild disagree on peer ranges.
RUN npm install --legacy-peer-deps

COPY . .
# Frontend source is not in this repo; the finished build lives in dist/.
RUN test -f dist/index.html


# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime

# sqlite3 is used by the backup script.
RUN apt-get update \
 && apt-get install -y --no-install-recommends sqlite3 ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/app/data

WORKDIR /app

COPY package.json package-lock.json* ./
# Reuse the build stage's installed modules (better-sqlite3 is compiled
# there; the slim runtime image has no Python/toolchain to rebuild it).
COPY --from=build /app/node_modules ./node_modules
RUN npm prune --omit=dev --legacy-peer-deps

COPY --from=build /app/dist ./dist
COPY server ./server
COPY scripts ./scripts
COPY tsconfig.json vite.config.ts ./

# The database lives on a volume so a redeploy does not lose orders or keys.
RUN mkdir -p /app/data && chown -R node:node /app
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
VOLUME ["/app/data"]

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps zombies and forwards SIGTERM so shutdown is clean. The entrypoint
# fixes volume ownership (Render mounts disks as root) then drops to `node`.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--import", "tsx", "server/index.ts"]
