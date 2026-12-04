FROM node:24-alpine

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
EXPOSE 4010

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
	CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

# node directly, not pnpm, so it is PID 1 and receives SIGTERM.
CMD ["node", "--import", "tsx", "src/main.ts"]
