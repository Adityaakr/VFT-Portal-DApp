# Tokenator devnet scripts

Local `gear --dev --tmp` only (no testnet by decision). Deploys the RivrDEX Factory/Pair code, a wVARA stand-in (awesome-sails test app), the ported Tokenator VFT code and the launchpad, then runs the Curve Launch flow end to end.

```
gear --dev --tmp --rpc-port 9944 --rpc-cors all   # in another terminal
pnpm install
pnpm run deploy:local   # writes deployed.json and ../frontend/.env.local
pnpm smoke              # launch -> buys -> graduate -> asserts pool/LP/roles
pnpm gasless            # needs voucher-server running against this node (see below)
pnpm typecheck
```
`wasm/` is populated from `contracts/launchpad/target/wasm32-gear/release` and `contracts/launchpad/tests-wasm`.

Every script except `deploy-mainnet.ts` and `fetch-mainnet-wasm.ts` connects through `connect()` in `src/lib.ts`, which
refuses any chain that does not report itself as Development or Local (`system_chainType`) or
whose genesis is Vara mainnet's, whatever `NODE_ADDRESS` points at: they sign with public dev
keys. (`pnpm deploy` is a built-in pnpm command, hence `deploy:local`.)

The keeper is not here: run `voucher-server` (`pnpm start`, or `pnpm start:keeper` for the
keeper alone) with `LAUNCHPAD_ADDRESS` from `deployed.json`.

`pnpm gasless` checks gas sponsorship end to end: it reads `/health` (the service must be on
this chain and this launchpad), signs the sponsorship text with a fresh wallet, launches with
the voucher, checks that an unsigned request gets 400, a replay 409 and a second request from
the same wallet 429, then sells out the curve with another fresh wallet and waits for the
keeper to graduate it. `VOUCHER_API` (default `http://127.0.0.1:4010`) and `VOUCHER_ORIGIN`
(default `http://localhost:3000`, must be in the service's `ALLOWED_ORIGINS`) override the
defaults.

`src/deploy-mainnet.ts` is for Vara mainnet only; read its header before going near it.

`pnpm fetch:mainnet-wasm` (`src/fetch-mainnet-wasm.ts`) is the one other script that talks to
mainnet (`MAINNET_RPC`, default `wss://rpc.vara.network`), and only reads: no key, no signature,
no transaction. It checks the genesis, the code ids of wVARA and the RivrDEX factory and of every
pair the factory created, downloads that original code, checks each blob hashes to its code id
and writes `contracts/launchpad/tests-wasm/mainnet_{wvara,rivr_factory,rivr_pair}.wasm` for
`TOKENATOR_MAINNET_WASM=1 cargo test --release` (see `contracts/launchpad/tests-wasm/README.md`).
