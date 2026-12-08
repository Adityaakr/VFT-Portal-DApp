# Tokenator staging rollout (`stg.tokenator.club`)

Status: prepared on local branch `staging` (main + PR #42). Nothing here has been pushed,
deployed, or applied to production. Sections 2 to 8 were updated on 2026-12-04 with the service
settings after the 2026-12-03 audit fixes (`docs/audit-2026-12-03-fixes.md`); every variable
name below is one the code reads.

## 1. Current production setup (verified 2026-10-29)

| Piece | Where | Notes |
| --- | --- | --- |
| Frontend | Vercel project `tokenator` (`prj_AnReUoRNIv2UyzavUjpC9iLZht5d`, team `shashwatweb3`) | Root dir `frontend`, Next.js, Node 24. Last production deploy was manual/CLI, no Git connection observed. |
| Frontend env | **none** in the Vercel project | Production values come from the hardcoded fallbacks in `frontend/src/lib/consts.ts` and were inlined at build time. |
| Domain/DNS | `tokenator.club` on Vercel DNS (`ns1/ns2.vercel-dns.com`) | Apex → project `tokenator`; `*` wildcard ALIAS → Vercel. `stg.tokenator.club` resolves via the wildcard but currently returns `DEPLOYMENT_NOT_FOUND` (no project/domain attached). |
| Indexer + Explorer | Railway `explorer-production-ecd5.up.railway.app` → `explorer.tokenator.club` | `POST/GET /graphql` responds 200. Production Postgres lives with this service. |
| pinata-proxy | Railway `pinata-proxy-production.up.railway.app` → `pinata-proxy.tokenator.club` | Production Pinata keys. |
| Contracts | Manual deploys; classic VFT factory `0x729f…` | There is no launchpad deployed. |
| CI | `main` has **no** workflows | The old EKS/k8s workflows exist only on the stale remote `staging` branch and are not the current Vercel/Railway path. Do not use them. |

## 2. Target staging architecture

Keep production projects/branches untouched; add parallel staging resources.

| Piece | Staging resource |
| --- | --- |
| Branch | `staging` = current `main` + PR #42 (fast-forward). Production stays on `main`. |
| Frontend | **New** Vercel project `tokenator-stg`, root `frontend`, Production Branch `staging`, domain `stg.tokenator.club`. |
| DNS | `stg.tokenator.club` is attached to `tokenator-stg` only. `tokenator.club` stays attached to `tokenator`. Vercel creates the specific overriding record; the wildcard remains for everything else. |
| Indexer | New Railway service from `indexer/Dockerfile-indexer`, staging branch, pointed at a **new** Postgres. |
| Explorer | New Railway service from `indexer/Dockerfile-explorer` (runs `serve:prod`: a gateway on `GQL_PORT` in front of the GraphQL server), same staging Postgres. Expose as `explorer-stg.tokenator.club` (CNAME → Railway) or use the Railway URL. |
| pinata-proxy | New Railway service from `pinata-proxy/Dockerfile`, staging branch. Expose as `pinata-proxy-stg.tokenator.club` or use the Railway URL. |
| voucher-server + keeper | **Two** new Railway services from the same `voucher-server/Dockerfile` image (`node:22-alpine`), staging branch: one with `MODE=api` (voucher API), one with `MODE=keeper`. Each has its own volume at `/data`. |
| Launchpad contract | **Separate** program id with staging admin/treasury/issuer/keeper wallets. Never reuse production keys or the production factory. |
| Classic VFT factory | **Its own** instance of the new Classic factory (`contracts/launchpad/classic-factory`), deployed like production's (`docs/OPERATIONS.md` §5) with staging admin keys. A staging build refuses the production factories (L1-06). |

## 3. Environment variables (staging values only)

Never paste these into `main`, the `tokenator` Vercel project, or production Railway services.

### Frontend — Vercel `tokenator-stg`

All `NEXT_PUBLIC_*` values are inlined at **build** time. Changing them requires a new deployment.
The production project `tokenator` must set `NEXT_PUBLIC_DEPLOY_ENV` before its next build:
`production` for the **Production** environment only, and `development` for **Preview**, so a
branch preview is never built and labelled as production (re-check RCF-11). Without the variable
the build fails with "NEXT_PUBLIC_DEPLOY_ENV is not set" (the deployment already live stays up).
Docker builds no longer read a local `.env.local` (`frontend/.dockerignore` excludes `.env` and
`.env.*`): pass each `NEXT_PUBLIC_*` value as a `--build-arg`.

| Variable | Staging value |
| --- | --- |
| `NEXT_PUBLIC_DEPLOY_ENV` | `staging`. The build and `next start` then refuse to run unless `NEXT_PUBLIC_EXPLORER`, `NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS`, `NEXT_PUBLIC_VOUCHER_API` (https), `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` and `NEXT_PUBLIC_CONTRACT_ADDRESS` are all set and none is a production host or program (audit L1-06). |
| `NEXT_PUBLIC_NODE_ADDRESS` | `wss://rpc.vara.network` (mainnet; there is no testnet) |
| `NEXT_PUBLIC_CONTRACT_ADDRESS` | the **staging** Classic factory id (staging can no longer reuse factory B `0x729f…`) |
| `NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES` | the old Classic factories, comma-separated; the default is factory B. If you set it, keep factory B in it. Their tokens show the TransferToUsers warning (P3-10). |
| `NEXT_PUBLIC_EXPLORER` | staging explorer GraphQL URL, e.g. `https://explorer-stg.tokenator.club/graphql` |
| `NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS` | staging proxy, e.g. `https://pinata-proxy-stg.tokenator.club/files/upload` |
| `NEXT_PUBLIC_IPFS_GETAWAY` | same Pinata gateway as production |
| `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` | **staging** launchpad program id (must be exactly 66 chars: `0x` + 64 hex). Empty disables all Curve UI. |
| `NEXT_PUBLIC_VOUCHER_API` | staging voucher server URL (https; required when `NEXT_PUBLIC_DEPLOY_ENV=staging`) |
| `NEXT_PUBLIC_RIVRDEX_APP` | `https://app.rivrdex.io` (link only; there is no staging RivrDEX) |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | site key of the Cloudflare Turnstile widget whose secret is the `TURNSTILE_SECRET` of both the staging pinata-proxy and the staging voucher API (M-20) |

Run-time, server-only variables (never `NEXT_PUBLIC_*`):

| Variable | Staging value |
| --- | --- |
| `GQL_TRUSTED_CLIENT_TOKEN` | the same value as the staging explorer's `GQL_TRUSTED_CLIENT_TOKEN` (at least 32 characters). Server-rendered token pages send it as `x-api-key`, so they are not rate-limited together with browsers. |
| `SITE_TRUST_PROXY_HOPS` | the number of proxies in front of the Next server that append to `X-Forwarded-For` (0 to 5). Unset: 1 on Vercel, 0 elsewhere. Each server-side indexer query names the visitor it renders for in `x-client-address`, read from that entry, and the gateway holds it to the visitor's per-client rate (G5-FE-08). With 0 no visitor is named and only the trusted lane's own rate bounds these queries. |
| `CSP_REPORT_URI` | optional https URL that receives Content-Security-Policy violation reports |

The Content-Security-Policy is always enforced (`frontend/src/proxy.ts`, with a per-request
nonce) on Vercel and under `next start` alike. There is no `CSP_ENFORCE` switch. The policy
allows the origins of the build-time `NEXT_PUBLIC_*` values.

### Indexer — Railway staging

| Variable | Staging value |
| --- | --- |
| `DB_URL` (or `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASS`) | **staging** Postgres only |
| `STATE_SCHEMA` | `memecoin_processor_stg` (must differ from production) |
| `RPC_ENDPOINT` | same mainnet archive RPC as production |
| `FACTORY_PROGRAM` | comma-separated list of every live Classic factory; for staging the staging Classic factory first, then factory B `0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3`. At startup the indexer compares it with the factory row in the database and refuses to start if a recorded factory is not listed. |
| `FACTORY_PROGRAM_RETIRED` | factories dropped on purpose (empty for a new database) |
| `MIN_BLOCK_NUMBER` | recent block, not genesis (fresh DB + full reindex is expensive) |
| `RATE_LIMIT` | same as production |
| `DNS_API_URL` / `DNS_PROGRAM_NAME` | leave unset. DNS is used only when `DNS_API_URL` is set and `FACTORY_PROGRAM` is not; `DNS_API_URL` must be https, and the first answer is pinned in the database |
| `LAUNCHPAD_PROGRAM` | the launchpad id, set **before** the launchpad is used; the indexer records it and refuses to start with a different one |
| `WVARA_PROGRAM` | mainnet wVARA `0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17`: its pause, resume, exit and role changes are stored as `BridgeEvent` with an `[wvara] ALERT` log line (H-04). Empty = off. |

### Explorer — Railway staging

| Variable | Staging value |
| --- | --- |
| `DB_URL` | staging Postgres |
| `NODE_ENV`, `DEPLOY_ENV` | `production` (both set by the image). `serve:prod` does not start without `DEPLOY_ENV`; in production it serves `POST /graphql` only (no GraphiQL, no introspection). |
| `GQL_PORT` | public port of the gateway |
| `GQL_UPSTREAM_PORT` | default `GQL_PORT + 1`; the GraphQL server behind the gateway listens there. Never publish it. |
| `GQL_TRUST_PROXY_HOPS` | **required**: `1` on Railway. `serve:prod` refuses to start without it. To check it, set `GQL_LOG_CLIENT_ADDRESS=yes`, send a request with `X-Forwarded-For: 198.51.100.1` and confirm the gateway's "POST from <address>" line shows your real address; then remove `GQL_LOG_CLIENT_ADDRESS`. |
| `GQL_TRUSTED_CLIENT_TOKEN` | optional, at least 32 characters, same value as the frontend's. Requests that send it as `x-api-key` skip the per-client limits and go to a second GraphQL server with its own database pool, on `GQL_TRUSTED_UPSTREAM_PORT` (default `GQL_UPSTREAM_PORT + 1`; never publish it). The trusted lane has its own rate (`GQL_TRUSTED_RATE_LIMIT_PER_MINUTE` 3000, `GQL_TRUSTED_RATE_LIMIT_BURST` 300) and `GQL_TRUSTED_MAX_CONCURRENT` 8; a visitor named in `x-client-address` is held to the per-client rate. |
| `GQL_RATE_LIMIT_PER_MINUTE` 600, `GQL_RATE_LIMIT_BURST` 120, `GQL_MAX_CONCURRENT_PER_CLIENT` 4, `GQL_MAX_CONCURRENT` 16, `GQL_MAX_REQUEST_BYTES` 65536, `GQL_MAX_RESPONSE_BYTES` 8388608, `GQL_REQUEST_TIMEOUT_MS` 20000, `GQL_BODY_TIMEOUT_MS` 5000, `GQL_MAX_READING_PER_CLIENT` 8, `GQL_MAX_READING` 1024, `GQL_TRUSTED_RESERVED_SLOTS` 4 | optional limits; the defaults are shown |
| `GQL_RESPONSE_BYTES_PER_MINUTE` 33554432, `GQL_NETWORK_RESPONSE_BYTES_PER_MINUTE` 134217728 | response bytes per client address, and per IPv6 /48, per minute; past it `429 RESPONSE_BUDGET` |
| `GQL_SERVER_MS_PER_MINUTE` 12000, `GQL_SERVER_MS_BURST` 6000, `GQL_NETWORK_SERVER_MS_PER_MINUTE` 48000, `GQL_NETWORK_SERVER_MS_BURST` 24000 | milliseconds of the public lane's server time per client address, and per IPv6 /48, per minute; past it `429 SERVER_TIME_BUDGET`. Every list field of a query needs a `limit` (or `first`) of at most 1000. |
| `GQL_PUBLIC_DB_POOL_SIZE` 5 (or `GQL_DB_CONNECTION_POOL_SIZE`), `GQL_PUBLIC_STATEMENT_TIMEOUT_MS` 1000, `GQL_TRUSTED_DB_POOL_SIZE` 3, `GQL_TRUSTED_STATEMENT_TIMEOUT_MS` 5000 | one pool per lane. Keep both pools + the processor's connections + 5 below Postgres `max_connections`. |

### pinata-proxy — Railway staging

| Variable | Staging value |
| --- | --- |
| `PINATA_API_KEY` / `PINATA_SECRET_API_KEY` | separate keys preferred |
| `NODE_ENV`, `DEPLOY_ENV` | `production` (both set by the image). The service does not start without `DEPLOY_ENV`. |
| `ALLOWED_ORIGINS` | every frontend origin that uploads: `https://stg.tokenator.club`, plus any preview host that must upload. An upload from an origin not listed is refused (403). |
| `REQUIRE_ORIGIN` | on in production (the default when `NODE_ENV=production`) |
| `TURNSTILE_SECRET` | **required** in production, with the frontend's `NEXT_PUBLIC_TURNSTILE_SITE_KEY` of the same widget. Without it the service refuses to start; `ALLOW_UPLOADS_WITHOUT_TURNSTILE` is refused in production. |
| `UPLOAD_COOKIE_SECRET` | at least 32 characters (`openssl rand -hex 32`); signs the returning-client cookie that may use the reserved fifth of the daily budget. Unset: a key per process, so the cookies lapse at every restart. |
| `UPLOADS_PER_IP_PER_HOUR` | `20` |
| `MAX_UPLOADS_PER_DAY` / `MAX_UPLOAD_BYTES_PER_DAY` | daily soft cap (defaults 1000 uploads and 1 GiB) |
| `UPLOADS_PER_IP_AFTER_DAILY_SOFT_CAP` | `2` |
| `HARD_MAX_UPLOADS_PER_DAY` / `HARD_MAX_UPLOAD_BYTES_PER_DAY` | default 10 × the soft cap; cannot be lower than the soft cap |
| `MAX_CONCURRENT_UPLOADS_PER_IP` | `2` |
| `UPLOAD_BODY_TIMEOUT_MS` | `20000` |
| `TRUST_PROXY_HOPS` | `1` behind Railway's proxy; required in production; a value above 5 is refused. Verify it: send an upload with `X-Forwarded-For: 198.51.100.1` and check that the "upload from <ip>" log line shows your real address. |
| `PORT` | `3000` |

Reaching `MAX_UPLOADS_PER_DAY` no longer stops uploads: it logs a warning and limits each client
to `UPLOADS_PER_IP_AFTER_DAILY_SOFT_CAP` uploads for the rest of the UTC day; only the hard
ceiling answers 503 to everyone.

### voucher-server / keeper — Railway staging

Two services from the same image. Each holds one key only and has its own persistent volume at
`/data`.

`MODE=api` (voucher API):

| Variable | Staging value |
| --- | --- |
| `MODE` | `api` |
| `NODE_ADDRESS` | `wss://rpc.vara.network` |
| `LAUNCHPAD_ADDRESS` | staging launchpad program id (`0x` + 64 lowercase hex) |
| `ISSUER_SEED` | **new** staging wallet, small balance |
| `ALLOWED_ORIGINS` | `https://stg.tokenator.club` |
| `STATE_FILE` | `/data/voucher-state.json` (the image default), on this service's volume |
| `STATE_FILE_INIT` | `yes` on the very first start only, then remove it. With `NODE_ENV=production` (the image) a missing state file disables issuing. |
| `PORT` | `4010` |
| `TRUST_PROXY_HOPS` | `1` behind Railway's proxy (`TRUST_PROXY=true` still means 1). The service logs a one-time WARNING when the value does not match the proxies; check the logs after the first requests and correct it until the WARNING never appears. |
| `TURNSTILE_SECRET` | the staging Turnstile secret (same widget as the frontend's site key). `POST /voucher` then needs `turnstileToken`: none 403 `TURNSTILE_REQUIRED`, refused 403 `TURNSTILE_INVALID`. With `NODE_ENV=production` (the image) and no secret, issuing is off (503 `TURNSTILE_NOT_CONFIGURED`) unless `ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes` (M-20). |
| `DAILY_BUDGET_VARA` | hard daily cap on VARA put into vouchers (default 700) |
| `MAX_VOUCHER_VARA`, `RESERVE_MARGIN_VARA`, `LAUNCH_GAS`, `VOUCHER_DURATION_BLOCKS`, `RATE_LIMIT_HOURS`, `PER_IP_PER_HOUR`, `GLOBAL_PER_HOUR`, `REQUESTS_PER_IP_PER_MINUTE`, `SIGNATURE_CHECKS_PER_SECOND`, `ISSUER_FLOOR_VARA` | copy from `voucher-server/.env.example` |

`MODE=keeper`:

| Variable | Staging value |
| --- | --- |
| `MODE` | `keeper` |
| `NODE_ADDRESS`, `LAUNCHPAD_ADDRESS` | as for the API |
| `KEEPER_SEED` | **new** staging wallet, different from the issuer, small balance |
| `KEEPER_STATE_FILE` | `/data/keeper-state.json` (the image default), on this service's own volume |
| `KEEPER_DAILY_BUDGET_VARA` | hard daily cap on the keeper's gas (default 2000) |
| `KEEPER_TIP_VARA`, `KEEPER_MAX_TIP_VARA` | tip on every keeper transaction, doubled per failed or blocked attempt on a launch up to the maximum (defaults 0.01 and 1) |
| `KEEPER_FAST_RETRIES` | the keeper's own failures retried in the next block before backoff starts (default 3) |
| `WVARA_ADDRESS` | wVARA whose pause state and roles are watched; empty = the launchpad's configured wVARA |
| `WVARA_EXPECTED_ROLES` | recommended: `role=0x<64 hex>` pairs, comma-separated (admin, minter, burner, pauser), checked against the chain first. Without it the keeper compares against its first read after start (H-04). |
| `KEEPER_INTERVAL_MS`, `KEEPER_MAX_GAS` | copy from `voucher-server/.env.example` |

Each service answers `GET /health` with `ok` and `mode`; the API also reports `turnstile`
(`on`, `off` or `missing`); the keeper also reports `keeper.canSend`, `keeper.balance`,
`wvara.paused`, `wvara.roles`, `keeper.lpBurnDeferred` and `timelock` (admin changes waiting in
the 24 h queue). Alert on every log line that contains `ALERT`: wVARA paused or a role changed, a
deferred LP burn, and every queued admin change. A queued change nobody on the team queued is
cancelled by the multisig before its eta (`docs/OPERATIONS.md` §4).

A sponsored launch needs a wallet signature over five lines (`voucher-server/src/auth.ts`):

```
Tokenator gas sponsorship
chain: <genesis hash>
launchpad: <launchpad program id>
address: <0x + 64 hex public key>
timestamp: <unix ms>
```

`POST /voucher` takes `{ address, timestamp, signature, turnstileToken }` (`turnstileToken` only
when `TURNSTILE_SECRET` is set); the service fills in its own chain and launchpad, which `/health`
returns as `genesis` and `launchpad`. A voucher pays gas only: the wallet must already hold the
launch fee plus the existential deposit, otherwise the answer is 402 `LAUNCH_FEE_UNFUNDED`
(503 `LAUNCH_FEE_UNKNOWN` if the fee or balance cannot be read) (M-05).

### Contracts — staging launchpad

Build the deployable wasm with `contracts/launchpad/scripts/wasm-hashes.sh --check` (rustc 1.91.0,
binaryen 132; it builds `--locked` in the fixed path `/tmp/tokenator-wasm-build`, because the
bytes depend on the build path, and leaves the wasm in `contracts/launchpad/target/deploy/`). It compares
`launchpad.opt.wasm`, `tokenator_vft.opt.wasm`, `classic_factory.opt.wasm` and the `Cargo.lock`
hash with `contracts/launchpad/wasm-hashes.txt`. Deploy with `devnet/src/deploy-mainnet.ts` (see
`docs/audit/runbook.md`): it checks the wasm against `wasm-hashes.txt`, uploads
`tokenator_vft.opt.wasm` as the token code, uses the mainnet RivrDEX factory and wVARA and
`lp_dead = 0x0101…01`, takes a staging `TREASURY`, `RAISE_TARGET_VARA`, `LAUNCH_FEE_VARA` (no default; at most 100) and
`FINAL_ADMIN` with its `FINAL_ADMIN_SIGNATORIES` (`FINAL_ADMIN` must be the 2-of-3 multisig of
those three accounts, M-22) and `FINAL_ADMIN_SIGNATORY_PROOFS` (each signatory's signature of the
text the script prints, G3-D-07; `docs/OPERATIONS.md`), optionally `SNIPE_WINDOW_BLOCKS`, `SNIPE_MAX_BUY_BPS` and
`CREATOR_MAX_BPS` (defaults 100, 100, 500; M-09). The constructor nominates `FINAL_ADMIN`; the
script tops up the reserve and does not finish until `FINAL_ADMIN` has accepted the admin role.
Use a staging multisig of staging keys. After deployment every config change waits 24 h in the
admin timelock (H-03, `docs/OPERATIONS.md` §4). Record the
program id; it goes into `LAUNCHPAD_PROGRAM`, `LAUNCHPAD_ADDRESS` and
`NEXT_PUBLIC_LAUNCHPAD_ADDRESS`.

## 4. Deployment order (staging)

1. **Branch**: `staging` exists locally (main + PR #42 fast-forward). Push and protect it
   only after approval. Do not merge PR #42 into `main`.
2. **Contracts**: external audit sign-off first. Build and hash-check, then run
   `deploy-mainnet.ts`: it uploads the VFT code, deploys the launchpad, tops up the reserve and
   nominates `FINAL_ADMIN`, and finishes only after `FINAL_ADMIN` has called `AcceptAdmin`.
   Record ids.
3. **Indexer + explorer**: create staging Postgres, deploy indexer so the migrations from
   `1792413001821-Data.js` on run on the staging DB only, then explorer. Verify the new
   `curveLaunch`/`curveTrade`/`curveCandle` queries and `coin.kind`.
4. **voucher-server / keeper**: deploy the `MODE=api` and `MODE=keeper` services with the
   staging wallets and their volumes (`STATE_FILE_INIT=yes` on the API's first start only).
   Confirm both `/health` answers name the staging launchpad, that only
   `https://stg.tokenator.club` gets CORS, and that the `TRUST_PROXY_HOPS` WARNING does not
   appear.
5. **pinata-proxy**: deploy staging; confirm browser uploads from `stg` work.
6. **Frontend**: create Vercel `tokenator-stg`, set the env above (build-time
   `NEXT_PUBLIC_*` and run-time `GQL_TRUSTED_CLIENT_TOKEN`), deploy from `staging`, attach
   `stg.tokenator.club`, verify production project/domain are unchanged.

Indexer must be live before the frontend is pointed at it; the frontend reads the new fields.

## 5. Build commands

```bash
# Contracts (92 tests; wasm hashes)
cd contracts/launchpad
./scripts/build-vendor-wasm.sh     # once: RivrDEX and wVARA wasm for the tests (pinned commits)
cargo test --release
./scripts/wasm-hashes.sh --check   # --locked build in /tmp/tokenator-wasm-build, binaryen 132; wasm in target/deploy/

# Indexer
cd indexer
npm ci
npm run build
npm run migrations:apply   # staging DB only (npm start also applies them)
npm start
GQL_TRUST_PROXY_HOPS=1 npm run serve:prod   # explorer: refuses to start without GQL_TRUST_PROXY_HOPS

# voucher-server
cd voucher-server
pnpm install
pnpm typecheck
pnpm test
pnpm start:api              # MODE=api; pnpm start:keeper for MODE=keeper

# Frontend (no Curve, production-like)
cd frontend
pnpm install                # applies patches/@gear-js__react-hooks@0.19.1.patch
NEXT_PUBLIC_LAUNCHPAD_ADDRESS= pnpm build

# Frontend (Curve enabled — use the real staging address, 66 chars)
NEXT_PUBLIC_LAUNCHPAD_ADDRESS=0x… NEXT_PUBLIC_VOUCHER_API=https://… pnpm build

# Frontend Docker image: every NEXT_PUBLIC_* value as a build arg (.env files are not copied)
docker build --build-arg NEXT_PUBLIC_LAUNCHPAD_ADDRESS=0x… --build-arg NEXT_PUBLIC_EXPLORER=https://… .

# Devnet full lifecycle (local gear --dev --tmp only)
cd devnet
pnpm install && pnpm run deploy:local && pnpm smoke
```

## 6. Smoke tests

Classic flow (must be unchanged):
1. Load `stg.tokenator.club`; create a VFT through the classic form (factory B).
2. Confirm the token appears in the staging explorer and the image upload went through the staging proxy.
3. Confirm the same token is **not** written to the production explorer.

Curve flow:
1. Launch a token on the staging launchpad with a small raise target; confirm progress/quote.
2. Buy and sell; confirm `curveTrade`, candles and `coin.kind` in staging explorer.
3. Let the keeper graduate it; verify RivrDEX pair, LP burned, VFT roles renounced. Check both
   voucher-server `/health` answers (`keeper.canSend` true, `wvara.paused` false).
4. Claim creator fees; check the `curveLaunch` status transitions.
5. Repeat with `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` empty in a preview build: all Curve surfaces must disappear and classic creation must still work.

Production regression:
1. `https://tokenator.club` still returns 200 and serves the previous bundle.
2. `https://explorer.tokenator.club/graphql` still 200.
3. `https://pinata-proxy.tokenator.club` upload still works.

## 7. Manual steps still requiring dashboard/approval

- **GitHub:** push the local `staging` branch (do not force-push the old divergent remote
  `staging`), protect it, keep `main` as the production branch.
- **Vercel:** create `tokenator-stg` (root `frontend`, Node 24), set staging env vars, add
  `stg.tokenator.club`; leave `tokenator` and `tokenator.club` untouched.
- **Vercel DNS:** optional CNAMEs `explorer-stg` / `pinata-proxy-stg` → Railway targets.
- **Railway:** create the staging environment, Postgres, and the five services (indexer,
  explorer, pinata-proxy, voucher API, keeper); set vars and one volume each for the voucher
  API and the keeper. Ensure production services track `main` only.
- **Pinata:** create staging API keys (or consciously reuse production keys).
- **Cloudflare Turnstile:** create a widget for `stg.tokenator.club`; its site key goes to the
  frontend, its secret to the proxy and the voucher API.
- **Classic factory:** deploy a staging instance of the new Classic factory with a staging admin
  (`docs/OPERATIONS.md` §5); its id goes to `NEXT_PUBLIC_CONTRACT_ADDRESS` and `FACTORY_PROGRAM`.
- **Vercel production:** on the `tokenator` project set `NEXT_PUBLIC_DEPLOY_ENV=production` for
  Production and `development` for Preview before its next build.
- **Wallets:** create and fund staging admin/treasury/issuer/keeper; store seeds only in the
  Railway secret store.
- **Contracts:** external audit sign-off, mainnet deploy with `deploy-mainnet.ts` (it tops up
  the reserve and the constructor nominates `FINAL_ADMIN`), then `AcceptAdmin` from
  `FINAL_ADMIN`. `FINAL_ADMIN` is a 2-of-3 multisig (owners' decision 2026-12-04, M-22); the
  script refuses anything else. Setup: `docs/OPERATIONS.md` §2-3.

## 8. Risks

- **Real funds:** the launchpad is mainnet-only by decision. Staging trades/graduation use real
  VARA and the real RivrDEX factory. Keep staging targets and wallet balances small, use
  separate keys, and require explicit sign-off.
- **Build-time env:** `NEXT_PUBLIC_*` cannot be changed by restarting; each change needs a rebuild.
- **DNS:** the `*` wildcard already resolves to Vercel. Attach `stg` only to `tokenator-stg`;
  attaching it to `tokenator` would serve production there.
- **Accidental prod rollout:** keep PR #42 off `main`. Ensure Vercel `tokenator` has no Git
  branch that points at `staging`, and Railway production services do not watch `staging`.
- **Migrations:** `1792413001821` is additive but performs `ALTER TABLE coin`; the later ones
  (`1796256000000` and every `17964000000xx`) also alter tables and add indexes. Run
  them only on the staging database.
- **pinata-proxy:** the PR replaces permissive CORS with an allowlist and adds rate limits; in
  production it also requires an Origin header and a Turnstile token. Shipping it to production
  without the production origin in `ALLOWED_ORIGINS` and the Turnstile keys on both sides would
  break uploads; test on staging.
- **Keeper:** without it, sold-out curves wait in `Ready` (they are never unwound by time)
  until someone calls `Graduate`. Run it in staging or trigger graduation manually.
- **Legacy k8s:** the old `staging` branch workflows deploy `tokenator-stg` to EKS and assume
  DNS points at an ingress. They conflict with the Vercel DNS setup; do not enable them.
- **HSTS preload:** the frontend sends `Strict-Transport-Security: max-age=63072000;
  includeSubDomains; preload`, so every `*.tokenator.club` host (explorer, pinata-proxy, stg,
  any `-stg` host) must serve https. Submit the domain to the preload list only after checking
  that; leaving the list takes months.
- **Docker path:** the frontend Dockerfile takes every `NEXT_PUBLIC_*` value as a build arg and
  the build no longer reads a local `.env.local`. A missing build arg silently disables Curve
  in a container build; a missing `NEXT_PUBLIC_TURNSTILE_SITE_KEY` removes the widget, and a
  proxy that requires Turnstile then refuses every upload.

## 9. What was changed on this branch

- Created local `staging` from `origin/main` and fast-forwarded to PR #42 (`839d414`).
- `frontend/Dockerfile`: added `NEXT_PUBLIC_LAUNCHPAD_ADDRESS`, `NEXT_PUBLIC_VOUCHER_API`,
  `NEXT_PUBLIC_RIVRDEX_APP` build args (empty defaults, production-safe).
- Added `voucher-server/Dockerfile` so the keeper/voucher service can be deployed as a
  container (it previously had none).
- Added this runbook.

Not done (requires approval/dashboard): pushed branch, Vercel project/domain/env, Railway
resources, DNS, wallet creation/funding, contract deploy, any production change.
