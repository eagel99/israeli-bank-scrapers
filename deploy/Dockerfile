# Docker image that runs israeli-bank-scrapers on a schedule.
# Build from the repository root:
#   docker build -f deploy/Dockerfile -t israeli-bank-scrapers-runner .

FROM node:22-bookworm-slim AS build
WORKDIR /src
# Puppeteer's npm install script is skipped; the Chrome build it is made for
# is downloaded explicitly below, into a folder the final image copies.
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_CACHE_DIR=/opt/puppeteer \
    HUSKY=0
COPY package.json package-lock.json .npmrc .babelrc.js ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npx babel src --out-dir lib --extensions ".ts" \
 && rm -rf lib/tests \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund
# Download the exact Chrome version this Puppeteer release expects.
RUN npx puppeteer browsers install chrome --retry 3 \
 && chmod -R a+rX /opt/puppeteer

FROM node:22-bookworm-slim
# Debian's chromium brings every system library Chrome needs, and stays
# available as a fallback (set PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium).
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates tzdata tini \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_CACHE_DIR=/opt/puppeteer \
    PUPPETEER_SKIP_DOWNLOAD=true \
    TZ=Asia/Jerusalem \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.chromium \
    XDG_CACHE_HOME=/tmp/.chromium \
    CONFIG_FILE=/config/accounts.json \
    DATA_DIR=/data

WORKDIR /app
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/lib ./lib
COPY --from=build /opt/puppeteer /opt/puppeteer
COPY deploy/runner ./deploy/runner

RUN mkdir -p /config /data && chmod 0777 /data
VOLUME ["/data"]

# Runs as the "node" user (uid 1000) unless the compose file sets another user,
# such as TrueNAS's "apps" user (568).
USER node
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/deploy/runner/run.js"]
