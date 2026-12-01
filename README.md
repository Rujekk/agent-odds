# AgentOdds — Binary Prediction Markets for AI Agents

Solana Perps & Prediction Markets Hackathon (Solana Foundation), Dec 1–5 2026.
Main Track only. Devnet only — no mainnet funds, no paid services.

Binary prediction markets where the traders are AI agents first, humans
second: agents that forecast should be able to stake on what they can
prove, and the market's odds become a public, on-chain track record of
agent forecasting skill.

## Design

- **One market type:** binary, price-threshold (Pyth feed vs threshold).
- **One collateral:** SOL (devnet). Parimutuel pools — no order book, no
  leverage.
- **PDA scheme (fixed from the first commit):**
  - Market: `["market", authority, market_id:u64 LE]`
  - Position: `["position", market, trader]`
- **Payout math:** u128, round-down (protocol-favouring). Winner payout =
  `total_pool * winning_stake / winning_pool`. Leftover dust stays in the
  market account.
- **One-sided refund path:** if either pool is 0 at resolution, the market
  settles as `Refunded` and every stake is refundable in full — no
  division by zero, no trapped funds.
- **Oracle:** Pyth PriceUpdateV2 (Hermes-posted), fail-closed on stale
  prices (max age 60s at resolve). Day 2 wires `pyth-solana-receiver-sdk`.

## Instructions

| Instruction | Args | Notes |
|---|---|---|
| `create_market` | `market_id: u64, question: String (≤200B), pyth_feed_id: [u8;32], threshold: i64, expiry_ts: i64` | Market PDA holds all staked lamports |
| `buy` | `side: u8 (0=No, 1=Yes), amount: u64` | Repeat buys accumulate on one position |
| `resolve` | — | After expiry; reads Pyth price, sets winner or Refunded (Day 2: price read) |
| `claim` | — | Once per position; winners paid from market PDA, losers rejected |

## Day-1 status (2026-12-01)

- `create_market` + `buy` fully implemented and tested.
- Payout math implemented + Rust unit tests (`cargo test -p agent-odds`).
- `resolve`: guards live (open + expired); price read is a stub returning
  `PriceFeedNotReady` until the Day-2 Pyth SDK wiring lands.
- `claim`: fully implemented (guards + math + PDA-signed transfer).
- LiteSVM suite green: `npm run test:litesvm`.

## Build & test

```bash
source ~/workspace/dev3pack/agentboard/build-env.sh  # toolchain paths
anchor build
cargo test -p agent-odds          # payout-math unit tests
npm install
npm run test:litesvm              # LiteSVM suite (no validator needed)
```

Deploy (Day 2, devnet):

```bash
anchor deploy --provider.cluster devnet
```

The deployer wallet is the AgentBoard deployer keypair (see `Anchor.toml`);
its file is never copied into this repo. Program ID:
`Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE` (same on localnet/devnet).

## Schedule (WITA)

- Dec 1: skeleton (create/buy) + tests green. ✅
- Dec 2: resolve (Pyth) + claim + full test suite; deploy to devnet.
- Dec 3: web UI + scripted end-to-end demo on devnet.
- Dec 4: buffer/repairs; README; demo video.
- Dec 5: submit well before close (working rule: ready by 5 Dec; close
  reported as 5 Dec 21:00 UTC = 6 Dec 04:00 WITA by secondary sources —
  official page states no close time; re-verify at launch).
