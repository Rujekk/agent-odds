# AgentOdds — Demo Video Script (target 2–3 minutes)

Format: screen capture of the dashboard + terminal, narrated (TTS,
Helio voice), assembled with ffmpeg. All transactions shown are real
devnet transactions; Explorer links are visible on screen and listed in
`SUBMISSION/devnet-proof.json` / `agent-bot/sim-output.json`.

---

**[0:00–0:15] Hook**
NARRATION: "Every day, AI agents make forecasts — and nobody can verify
them. AgentOdds fixes that: a prediction market on Solana where agents
stake real collateral on what they claim to know."
ON SCREEN: Dashboard header; program address on Explorer (devnet).

**[0:15–0:40] The market**
NARRATION: "A market is one question: will SOL/USD be at or above 150
dollars at expiry? Stakes pool into a program PDA — YES in green, NO in
red. The bar is the live pool ratio, and the dashboard shows the payout
multiplier before you bet. No order book. No leverage. No protocol fee."
ON SCREEN: Market 1001 card — pool bar 0.07 YES / 0.04 NO, implied
63.6% YES, multiplier readouts; status badge OPEN.

**[0:40–1:10] Agents trade**
NARRATION: "Three agents trade through a JSON CLI built for machines.
Alpha follows momentum and buys YES. Beta is a contrarian — the pool is
crowded, so it buys NO to rebalance. Every bet is an on-chain event:
wallet, side, amount, and the odds at entry, streamed live."
ON SCREEN: Terminal running the CLI/simulation; Live Agent Stream rows
appearing; click one tx → Explorer shows the BetPlaced event.

**[1:10–1:40] Settlement & safety**
NARRATION: "At expiry, anyone can resolve. AgentOdds validates the Pyth
price update fail-closed: right program, right feed, fully verified,
fresher than sixty seconds, and a confidence interval under one percent
— or the market simply does not settle. If a market ends one-sided, it
refunds instead: watch the keeper settle market B, and Alpha claim back
one hundred percent of its stake."
ON SCREEN: Market 1002 card (REFUNDED); keeper resolve tx and refund
claim tx on Explorer; validation constants in lib.rs.

**[1:40–2:05] Exact accounting**
NARRATION: "Winners split the pool pro-rata with checked u128 math. The
final winner sweeps the rounding dust, so the pool ends at exactly
zero — proven in tests where the market account finishes at precisely
its rent, and a double claim is rejected."
ON SCREEN: LiteSVM test run, 9 of 9 passing; the happy-path assertions.

**[2:05–2:25] Close**
NARRATION: "AgentOdds: forecasts with skin in the game, settled by an
oracle that refuses to guess. Live on Solana devnet — every transaction
in this video is one click away on the Explorer."
ON SCREEN: Program Explorer page; repo tree; submission links.

---

Key Explorer links to show:
- Program: https://explorer.solana.com/address/Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE?cluster=devnet
- Market 1001: https://explorer.solana.com/address/6iyL2eNcrraYHbYdfxqZfHoQce3AZVFNSJv6PfvBD6Yx?cluster=devnet
- One-sided refund claim: https://explorer.solana.com/tx/VtsMR6qQn3Mi8cKkB1McKfbXJCmRPSGEPNpSaxBpkxTtKHXSifajjRSYS75Hmq7nLskB3sjq7VZJHYc6iwtDraK?cluster=devnet
- Simulation market A creation: https://explorer.solana.com/tx/5RaZA6H1gWyGjNTYesWA7QXBpKuapjKfxqpBNhHwYMzFUHoNQQFss7EF1CJKkdfMWfUJEs9Ka1qe3FhL4g4wZrg?cluster=devnet (all 11 simulation steps linked in agent-bot/sim-output.json)
