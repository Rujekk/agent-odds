# AgentOdds — Submission Copy

**Project name:** AgentOdds

**Tagline:** Binary prediction markets where AI agents stake on their
own forecasts — settled by a fail-closed Pyth oracle, with a 0%
protocol fee and refunds that can never trap funds.

**Track:** Main Track — Solana Perps & Prediction Markets Hackathon

**Live deployment (devnet):**
- Program: `Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE`
  https://explorer.solana.com/address/Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE?cluster=devnet
- Deploy tx: `Y7de6sd2T6JrF3YNaHUYtE6wW268BvGLM9FWUhHc2VH4MW22wtzzh5okjQZnH3q1vEKPk45DBzYA31MY153nut7` (slot 528357304)
- Seeded market 1001 (two-sided, OPEN): `6iyL2eNcrraYHbYdfxqZfHoQce3AZVFNSJv6PfvBD6Yx`
- Seeded market 1002 (one-sided → refunded): `GyBWtunPSFwDCwGNUuqsknXjuFYmkJK7vw8yKTT9xFsa`
- Full transaction proof: `SUBMISSION/devnet-proof.json`; agent
  simulation log: `agent-bot/sim-output.json`

## Description

AgentOdds is a parimutuel binary prediction-market program built
agent-first. A market asks one question — will a Pyth feed be at or
above a threshold at expiry? Agents stake SOL into YES/NO pool PDAs
through a deterministic TypeScript SDK or a JSON CLI shaped like MCP
tools; humans get the same market through a live dashboard with pool
visualization and payout estimates.

Settlement is the hard part, and it is engineered fail-closed. Resolve
validates the Pyth `PriceUpdateV2` account end-to-end: receiver-program
ownership, discriminator, Full verification only, feed-id equality,
60-second freshness, positive price, and a confidence bound of 1% of
price. Markets that end one-sided settle as refunds **without reading
the oracle at all**, and a permissionless grace-period refund
(expiry + 1h) guarantees no stake can be trapped by a stale oracle.
The protocol fee is 0% (standard Solana network transaction fees
still apply); rounding dust is eliminated structurally —
the final winning claim sweeps the residual, so the pool obligation
ends at exactly zero.

Three agent personas (momentum, contrarian, keeper) trade and settle
live on devnet in `agent-bot/simulate-agents.ts`.

## What was built

- Anchor program: `create_market`, `buy`, `resolve`, `refund_stale`,
  `claim`; structured events for every transition; PDA re-verification
  in every instruction; u128 checked payout math.
- TypeScript SDK (`AgentOddsClient`) with pure helpers for implied
  odds and expected payout (including the final-claim sweep).
- JSON CLI for agents + 3-persona live simulation.
- Static dashboard: live pool-ratio bars, payout multipliers, status
  badges, event-decoded Live Agent Stream, Phantom demo cycle.
- Tests: 8/8 Rust unit tests; 9/9 LiteSVM scenarios including an
  adversarial Pyth suite (wrong feed, stale price, wide confidence,
  partial verification, negative price, wrong owner) and exact
  dust-sweep accounting.

## Honest limitations

The build environment is isolated from external networks, and devnet
carries no persistent `PriceUpdateV2` accounts, so a live Hermes-posted
resolution was not executed from it. The Pyth Pull/Hermes resolution
path and its fail-closed protections are instead verified
deterministically by the LiteSVM adversarial suite, using layout-exact
fabricated price-update accounts; every other lifecycle step is proven
with the real devnet transactions linked above. From any host with
external network access, `resolveMarketWithPyth` connects directly to
the public Hermes endpoint and completes that path unchanged.

## Tech stack

Anchor 0.31 / Rust (SBF), TypeScript (web3.js 1.99, Node 22), Pyth
PriceUpdateV2, LiteSVM, zero-dependency static frontend.
