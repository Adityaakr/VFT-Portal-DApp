# Tokenator v2 staging handoff

Deploy `tokenator-version` directly to the existing `tokenator-stg` Vercel project. It builds from `frontend` and serves `https://stg.tokenator.club`. The repository is linked to both Vercel projects, so `frontend/vercel.json` disables automatic deployments on pushes to this branch.

## Curve Launch activation

1. Verify the v2 launchpad program ID and Vara RPC endpoint. A new mainnet deployment requires external audit sign-off and owner approval.
2. Configure the isolated indexer and PostgreSQL database with `LAUNCHPAD_PROGRAM` and verify the Curve GraphQL schema. Set `LAUNCHPAD_ADDRESS` on the keeper and use the same RPC. Configure the staging upload proxy with its own Pinata credentials.
3. Set `NEXT_PUBLIC_LAUNCHPAD_ADDRESS`, `NEXT_PUBLIC_NODE_ADDRESS`, `NEXT_PUBLIC_EXPLORER`, `NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS` and `NEXT_PUBLIC_IPFS_GETAWAY` on `tokenator-stg`. Set `NEXT_PUBLIC_VOUCHER_API` if gas sponsorship is enabled. Redeploy and verify that a curve launch can trade and graduate.

See the [staging runbook](staging.md) and the [December audit notes](audit/audit-2026-12.md).
