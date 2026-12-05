# Node 22, the version the service is developed and tested on (AGENTS.md). The base image is
# pinned by version and digest (re-check RCD-11); update both together.
ARG NODE_IMAGE=node:22.23.5-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
FROM ${NODE_IMAGE}

RUN apk add --no-cache libc6-compat

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
# pnpm through corepack, which checks the download against the sha512 in package.json
# "packageManager" (re-check RCD-11), instead of an unpinned `npm install -g`.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm && pnpm --version
# tsx is a devDependency but is the runtime for this service, so install it too.
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY idl ./idl

# The service holds two hot-wallet seeds: run it unprivileged. Only /data is writable; mount a
# volume there (writable by uid 1000, `node`) so the limits, the budget and the voucher records
# survive a redeploy. A missing state file disables issuing in production: set STATE_FILE_INIT=yes
# for the first start of a new deployment only.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

ENV NODE_ENV=production
ENV PORT=4010
ENV STATE_FILE=/data/voucher-state.json
ENV KEEPER_STATE_FILE=/data/keeper-state.json
# MODE has no default here: the service refuses to start in production without it (re-check
# RCD-11). Run two containers from this image, one with MODE=api (ISSUER_SEED only) and one with
# MODE=keeper (KEEPER_SEED only), each with its own /data volume; MODE=both puts both seeds in
# one container.
EXPOSE 4010

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
	CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

# node directly, not pnpm, so it is PID 1 and receives SIGTERM.
CMD ["node", "--import", "tsx", "src/main.ts"]
