# syntax=docker/dockerfile:1
# PKG Shelf in a container: ghcr.io/heydemoura/pkg-shelf (see docs/install.md).
#
#   docker run -d --name pkg-shelf -p 8833:8833 \
#     -v pkg-shelf-data:/data -v /path/to/your/pkgs:/games:ro \
#     ghcr.io/heydemoura/pkg-shelf
#
# Then add /games in Settings > Library folders (or start it once with
# -e PKGSHELF_LIBRARY=/games).

# The web app is the same on every platform: built once, on the build machine.
FROM --platform=$BUILDPLATFORM node:26-alpine AS web
# The version the app reports: the release's, when the build is given one.
ARG VERSION=""
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY web web
RUN npx vite build web
RUN node -e "const fs = require('fs'); const p = JSON.parse(fs.readFileSync('package.json', 'utf8')); if (process.env.VERSION) p.version = process.env.VERSION; fs.writeFileSync('package.out.json', JSON.stringify(p, null, 2) + '\\n')"

# PKG Shelf has no run-time dependencies: Node.js and its own files.
FROM node:26-alpine
LABEL org.opencontainers.image.title="PKG Shelf" \
      org.opencontainers.image.description="PS4, PS5 and Nintendo Switch package library with direct install to consoles running PKG Manager or DBI" \
      org.opencontainers.image.source="https://github.com/heydemoura/pkg-shelf" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
ENV NODE_ENV=production \
    PKGSHELF_DATA=/data \
    PKGSHELF_HOST=0.0.0.0 \
    PKGSHELF_PORT=8833
WORKDIR /app
COPY --from=web /src/package.out.json package.json
COPY LICENSE README.md ./
COPY server server
COPY --from=web /src/web/dist web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8833
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PKGSHELF_PORT}/api/auth" || exit 1
ENTRYPOINT ["node", "server/index.js"]
