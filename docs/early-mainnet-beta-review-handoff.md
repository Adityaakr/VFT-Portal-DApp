# Tokenator early mainnet beta review handoff

This branch carries `tokenator-early-mainnet-beta` from the personal fork at
`0cac5dec7a7e78ff931aa48b5f320f519a920509`, preserving its implementation,
documentation, tests, history and authorship. This handoff is the only addition.

## Review status

Approval is requested for an invited early closed beta of Curve Launch on Vara mainnet;
the repository does not record beta approval. Invitation is operational: the code does not
restrict access. Curve Launch has not been deployed on mainnet or a public testnet.

The recorded G7 review covered the G6 diff, not the whole codebase, and gave a mainnet-go
verdict apart from C-02. The owners' recorded condition is no launch with real funds until
RivrDEX's admin is a timelocked multisig. The RivrDEX asks remain drafts awaiting owner
approval. G7-1's fix has not been reviewed, and G7-3 remains open; the repository records
additional operational and verification work still to be completed.

## Start here

- [`AGENTS.md`](../AGENTS.md): early beta approval request, operating limits, accepted
  trade-offs, outstanding conditions and evidence.
- [Audit fixes and review record](audit-2026-12-03-fixes.md): findings, owner decisions,
  G6 gate and G7 review.
- [Operations](OPERATIONS.md) and [RivrDEX asks](rivrdex-asks.md): operational runbooks
  and draft third-party requests.

This handoff records the repository's stated status; it does not grant approval or authorize
deployment. No build, test or deployment was performed for this handoff.
