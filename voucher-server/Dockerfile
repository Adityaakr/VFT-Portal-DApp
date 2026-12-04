# Node 22, the version the service is developed and tested on (AGENTS.md)
FROM node:22-alpine

RUN apk add --no-cache libc6-compat

WORKDIR /app

RUN npm install -g pnpm@10.24.0

COPY package.json pnpm-lock.yaml ./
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
# MODE=both runs the API and the keeper in one container. For production run two containers
# from this image, one with MODE=api (ISSUER_SEED only) and one with MODE=keeper (KEEPER_SEED
# only), each with its own /data volume.
ENV MODE=both
EXPOSE 4010

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
	CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

# node directly, not pnpm, so it is PID 1 and receives SIGTERM.
CMD ["node", "--import", "tsx", "src/main.ts"]
