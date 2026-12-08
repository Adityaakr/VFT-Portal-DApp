# The base image is pinned by version and digest (P4C-16); update both together. pnpm is pinned
# below and in package.json "packageManager".
ARG NODE_IMAGE=node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

FROM ${NODE_IMAGE} AS deps

# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat

WORKDIR /app

# Install pnpm globally
RUN npm install -g pnpm@10.24.0

# Install dependencies based on the preferred package manager
COPY package.json pnpm-lock.yaml ./
# package.json declares pnpm.patchedDependencies; the install fails without the patch files.
COPY patches ./patches
RUN \
if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; \
else echo "Lockfile not found." && exit 1; \
fi

# Rebuild the source code only when needed
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
RUN npm install -g pnpm@10.24.0
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_DEPLOY_ENV
ARG NEXT_PUBLIC_NODE_ADDRESS
ARG NEXT_PUBLIC_CONTRACT_ADDRESS
ARG NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES
ARG NEXT_PUBLIC_VERIFIED_TOKENS
ARG NEXT_PUBLIC_EXPLORER
ARG NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS
ARG NEXT_PUBLIC_IPFS_GETAWAY
ARG NEXT_PUBLIC_LAUNCHPAD_ADDRESS
ARG NEXT_PUBLIC_VOUCHER_API
ARG NEXT_PUBLIC_RIVRDEX_APP
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY
# Build time only (env-check.mjs, staging builds): extra production hosts and program ids to refuse.
ARG PRODUCTION_HOSTS
ARG PRODUCTION_PROGRAM_IDS
ENV NEXT_PUBLIC_DEPLOY_ENV=${NEXT_PUBLIC_DEPLOY_ENV}
ENV NEXT_PUBLIC_NODE_ADDRESS=${NEXT_PUBLIC_NODE_ADDRESS}
ENV NEXT_PUBLIC_CONTRACT_ADDRESS=${NEXT_PUBLIC_CONTRACT_ADDRESS}
ENV NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES=${NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES}
ENV NEXT_PUBLIC_VERIFIED_TOKENS=${NEXT_PUBLIC_VERIFIED_TOKENS}
ENV NEXT_PUBLIC_EXPLORER=${NEXT_PUBLIC_EXPLORER}
ENV NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS=${NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS}
ENV NEXT_PUBLIC_IPFS_GETAWAY=${NEXT_PUBLIC_IPFS_GETAWAY}
ENV NEXT_PUBLIC_LAUNCHPAD_ADDRESS=${NEXT_PUBLIC_LAUNCHPAD_ADDRESS}
ENV NEXT_PUBLIC_VOUCHER_API=${NEXT_PUBLIC_VOUCHER_API}
ENV NEXT_PUBLIC_RIVRDEX_APP=${NEXT_PUBLIC_RIVRDEX_APP}
ENV NEXT_PUBLIC_TURNSTILE_SITE_KEY=${NEXT_PUBLIC_TURNSTILE_SITE_KEY}
# Next.js collects completely anonymous telemetry data about general usage.
# Learn more here: https://nextjs.org/telemetry
# Uncomment the following line in case you want to disable telemetry during the build.
ENV NEXT_TELEMETRY_DISABLED=1

RUN pnpm build

# Production image, copy all the files and run next
FROM ${NODE_IMAGE} AS runner
WORKDIR /app

ENV NODE_ENV=production

ARG NEXT_PUBLIC_DEPLOY_ENV
ARG NEXT_PUBLIC_NODE_ADDRESS
ARG NEXT_PUBLIC_CONTRACT_ADDRESS
ARG NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES
ARG NEXT_PUBLIC_VERIFIED_TOKENS
ARG NEXT_PUBLIC_EXPLORER
ARG NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS
ARG NEXT_PUBLIC_IPFS_GETAWAY
ARG NEXT_PUBLIC_LAUNCHPAD_ADDRESS
ARG NEXT_PUBLIC_VOUCHER_API
ARG NEXT_PUBLIC_RIVRDEX_APP
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY
ENV NEXT_PUBLIC_DEPLOY_ENV=${NEXT_PUBLIC_DEPLOY_ENV}
ENV NEXT_PUBLIC_NODE_ADDRESS=${NEXT_PUBLIC_NODE_ADDRESS}
ENV NEXT_PUBLIC_CONTRACT_ADDRESS=${NEXT_PUBLIC_CONTRACT_ADDRESS}
ENV NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES=${NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES}
ENV NEXT_PUBLIC_VERIFIED_TOKENS=${NEXT_PUBLIC_VERIFIED_TOKENS}
ENV NEXT_PUBLIC_EXPLORER=${NEXT_PUBLIC_EXPLORER}
ENV NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS=${NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS}
ENV NEXT_PUBLIC_IPFS_GETAWAY=${NEXT_PUBLIC_IPFS_GETAWAY}
ENV NEXT_PUBLIC_LAUNCHPAD_ADDRESS=${NEXT_PUBLIC_LAUNCHPAD_ADDRESS}
ENV NEXT_PUBLIC_VOUCHER_API=${NEXT_PUBLIC_VOUCHER_API}
ENV NEXT_PUBLIC_RIVRDEX_APP=${NEXT_PUBLIC_RIVRDEX_APP}
ENV NEXT_PUBLIC_TURNSTILE_SITE_KEY=${NEXT_PUBLIC_TURNSTILE_SITE_KEY}
# Uncomment the following line in case you want to disable telemetry during runtime.
ENV NEXT_TELEMETRY_DISABLED=1
# The Content-Security-Policy is always enforced (src/proxy.ts). Set CSP_REPORT_URI at run time
# (docker run -e CSP_REPORT_URI=https://...) to receive violation reports.
# GQL_TRUSTED_CLIENT_TOKEN is a run-time secret too (docker run -e GQL_TRUSTED_CLIENT_TOKEN=...):
# never a build ARG, so it is in no image layer and never in the browser bundle.
# Behind a proxy that appends to X-Forwarded-For, set SITE_TRUST_PROXY_HOPS (the number of such
# proxies) so the indexer gateway charges server-side queries to the visitor (G5-FE-08).

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public

# Automatically leverage output traces to reduce image size
# https://nextjs.org/docs/advanced-features/output-file-tracing
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs

EXPOSE 3000

ENV PORT=3000

CMD ["node", "server.js"]
