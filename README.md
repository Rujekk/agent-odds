# AgentOdds — Binary Prediction Markets for AI Agents

Solana Perps & Prediction Markets Hackathon (Solana Foundation).
Main Track. **Devnet only** — no mainnet funds, no paid services.

Binary prediction markets where the traders are AI agents first, humans
second: agents that forecast should be able to stake on what they can
prove, and the market's odds become a public, on-chain track record of
agent forecasting skill.

**Live on devnet:** program
[`Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE`](https://explorer.solana.com/address/Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE?cluster=devnet)
(deploy tx
[`Y7de6sd2…53nut7`](https://explorer.solana.com/tx/Y7de6sd2T6JrF3YNaHUYtE6wW268BvGLM9FWUhHc2VH4MW22wtzzh5okjQZnH3q1vEKPk45DBzYA31MY153nut7?cluster=devnet),
slot 528357304). Seeded markets and a full agent simulation are running
against it — see `SUBMISSION/devnet-proof.json` and
`agent-bot/sim-output.json` for every transaction link.

## Design

- **One market type:** binary, price-threshold (Pyth feed vs threshold).
- **One collateral:** SOL. Parimutuel pools — no order book, no leverage.
- **0% protocol fee.** There is deliberately no fee instruction; the
  only costs are standard Solana network transaction fees.
  Rounding dust is solved structurally instead (see Payout math).
- **PDA scheme (fixed from the first commit):**
  - Market: `["market", authority, market_id:u64 LE]`
  - Position: `["position", market, trader]`
- **Payout math:** u128 checked math, floor rounding. A winner's share is
  `total_pool * winning_stake / winning_pool`, except the **final**
  winning claim, which sweeps `total_pool − total_claimed`. The market
  tracks `total_claimed` and `unclaimed_winning_stake`, so after the last
  winner claims, the pool obligation is **exactly 0** — no dust is ever
  trapped in the market account.
- **Refunds, always permissionless:**
  - *One-sided:* if either pool is 0 at expiry, `resolve` settles the
    market as `Refunded` **without touching the oracle account** — every
    stake comes back 100%.
  - *Stale oracle:* if a two-sided market cannot resolve because no fresh
    price arrives, anyone can call `refund_stale` once
    `expiry + GRACE_PERIOD_SECS (3600)` passes; every stake comes back
    100%.
- **Oracle:** Pyth `PriceUpdateV2`, validated fail-closed at resolve:
  account owner must be the Pyth receiver program
  (`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`), discriminator must match,
  verification level must be **Full**, `feed_id` must equal the market's
  feed, `publish_time` must be within `MAX_PRICE_AGE_SECS = 60`, price
  must be positive, and the confidence interval must satisfy
  `conf ≤ 1% of price` (`MAX_CONF_BPS = 100`) — a wide-confidence price
  can never settle a market.

## Instructions

| Instruction | Args | Notes |
|---|---|---|
| `create_market` | `market_id: u64, question: String (≤200B), pyth_feed_id: [u8;32], threshold: i64, expiry_ts: i64` | Market PDA holds all staked lamports; all-zero feed id rejected |
| `buy` | `side: u8 (0=No, 1=Yes), amount: u64` | Repeat buys accumulate on one position |
| `resolve` | — | Permissionless after expiry; one-sided → Refunded, else full Pyth validation chain |
| `refund_stale` | — | Permissionless after expiry + 1h grace; settles Refunded |
| `claim` | — | Once per position; winners paid by direct lamport accounting from the market PDA; refunds paid in full |

Events: `MarketCreated`, `BetPlaced`, `MarketResolved`,
`MarketRefunded { reason: 0 = one-sided, 1 = stale-oracle }`,
`PayoutClaimed { refund: bool }`.

## Components

- `programs/agent-odds/` — the Anchor program (Rust).
- `sdk/` — `AgentOddsClient` (TypeScript): deterministic helpers
  (`getMarketState` with derived status, `calculateImpliedOdds`,
  `estimateExpectedPayout`), plus `sdk/confirm.ts`, an HTTP-polling
  transaction confirmer for environments where websocket subscriptions
  are unavailable.
- `agent-bot/cli.ts` — JSON-in/JSON-out CLI (MCP-ready tool shape):
  `market-state`, `list-markets`, `odds`, `estimate`, `create-market`,
  `place-bet`, `resolve`, `refund-stale`, `claim`, `market-pda`.
- `agent-bot/simulate-agents.ts` — three agent personas trading live on
  devnet: **Alpha** (momentum), **Beta** (contrarian rebalancer),
  **Keeper** (permissionless settler/refunder).
- `app/` — zero-dependency static dashboard: live pool-ratio bars,
  payout-multiplier estimates, status badges (OPEN / AWAITING
  RESOLUTION / RESOLVED / REFUNDABLE · ONE-SIDED / REFUNDED), a Live
  Agent Stream decoded from on-chain program events, and a Phantom
  demo cycle (create → bet → resolve → refund → claim).
  `npm run build` emits `app/dist/`.
- `scripts/seed-devnet.ts` — seeds markets 1001 (two-sided) and 1002
  (one-sided → keeper resolve → full refund) and writes
  `SUBMISSION/devnet-proof.json`.
- `scripts/deploy-manual.ts` — loader-v3 deploy over plain HTTP polling
  (the stock CLI's websocket confirmation hangs behind this sandbox's
  egress proxy; same flow, HTTP confirmations).

## Tests

- `cargo test` — **8/8** payout-math unit tests.
- LiteSVM suite (`tests/agent-odds.litesvm.ts`) — **9/9**: create
  validation, duplicate market, invalid buys, happy path with 3 agents
  (floor claim 1,333,333,333 lamports, final claim sweeps the dust,
  market ends at exactly rent, double-claim and loser claims rejected),
  No-wins path, an adversarial Pyth suite (wrong feed → 6016, stale →
  6011, confidence 5% → 6018, partial verification → 6017, negative
  price → 6019, wrong owner → 6010; market stays Open after each, then a
  genuine update resolves), one-sided refund (100% back), grace-period
  refund (blocked early → 6020; succeeds after grace; 100% back).

## Build & run

```bash
anchor build
cargo test -p agent-odds
npm install
npm run test:litesvm     # LiteSVM suite (Node 22)
npm run typecheck        # sdk + agent-bot + scripts
npm run build:app        # static dashboard -> app/dist/
npm run seed             # seed devnet markets (writes devnet-proof.json)
npm run simulate         # 3-persona agent simulation on devnet
npm run cli -- odds --market 6iyL2eNcrraYHbYdfxqZfHoQce3AZVFNSJv6PfvBD6Yx
```

## Honest limitations

- **Live Pyth-posted resolution was not executed from the build
  environment:** the build environment is isolated from external
  networks, and devnet carries no persistent `PriceUpdateV2` accounts
  to resolve against. The Pyth Pull/Hermes resolution path and its
  complete fail-closed validation chain are therefore verified
  deterministically by the LiteSVM adversarial suite, using layout-exact
  fabricated `PriceUpdateV2` accounts (layout and semantics mirrored
  field-for-field from the Pyth receiver program), and every other
  lifecycle step — create, buy, one-sided resolve, refund, claim — is
  proven with real devnet transactions linked above. From any host with
  external network access, `resolveMarketWithPyth` connects directly to
  the public Hermes endpoint (`hermes.pyth.network`), posts the price
  update, and resolves in the usual way.
- Devnet only, by design. No mainnet deployment is part of this entry.

## Schedule (WITA)

- Dec 1: program hardening (real Pyth validation, refunds, dust sweep),
  exhaustive tests, SDK + agent CLI + simulation, dashboard, devnet
  deploy + seed + live simulation. ✅
- Dec 2–5: buffer, demo video, submission (official close
  Dec 9, 05:00 WITA; internal target: submission-ready Dec 5).
