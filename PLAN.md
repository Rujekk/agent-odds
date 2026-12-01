# Solana Perps & Prediction Markets Hackathon — Build Plan
Prepared 2026-11-26 (before the window). Registration DONE 2026-11-26 00:42 WITA (account syngnaniii, Google sign-in).
**Concept RE-CONFIRMED by Tuan Raja 2026-11-30 23:30 WITA: AgentOdds stays** — a pasted alternative mission (SolPerpX perps vAMM / LMSR / cross-margin hybrid) was evaluated and set aside; its testing discipline (fixed-point math, oracle staleness checks, solvency invariants, adversarial fuzz) is adopted into this plan. LMSR only if Day-1 progress runs well ahead of schedule.
Window: build opens **1 Dec 2026**, submissions close **5 Dec 2026 21:00 UTC = 6 Dec 2026 04:00 WITA** (see verification below).
**VERIFICATION 2026-11-30 23:31 WITA (live page read): deadline is NOT stated anywhere on hackathons.solana.com** — only "Launches Dec 1, 2026". The site contradicts itself on window length: hackathon page says "One week to build" (~8 Dec) while the How-it-works guide says "14 days from launch" (~15 Dec). Neither is displayed as a deadline.
**VERIFICATION 2026-12-01 09:41 WITA (live page re-read, crawled 01:41 UTC): official page STILL states no close time** — status SCHEDULED, "Launches Dec 1, 2026 in about 12 hours" (i.e. launch lands roughly midday UTC / evening WITA tonight, exact hour unverified — platform may not open until tonight, but local skeleton + tests can proceed today regardless). Close time from TWO agreeing secondary sources: web3voyager.com ("Submissions close December 5, with the deadline falling at 21:00 UTC") and KuCoin ("Dec 5, 21:00 UTC (Dec 6, 04:00 ICT)"). **Working rule: be submission-ready by 5 Dec; the Dec 6 04:00 WITA close is one extra night of buffer, not schedule.** Registrants: 1,034 (was 1,006 on Nov 30). Prize pool $101,000 confirmed ($100k main + $1k pm-AMM investment bounty). OrbitFlare free RPC claim confirmed: sign up at orbitflare.com once the hackathon starts + open a Discord support ticket with account email + hackathon name; Developer plan free 7 days, no card. Sponsor tracks on the official page: ONLY TWO — pm-AMM PREDICT Spark $1,000 (investment; requires pm-AMM as the product's CORE — AgentOdds parimutuel does not use it, so we are not eligible as designed; stretch goal only) and OrbitFlare free RPC (not a prize). **No Pyth/Drift/Switchboard/Helius/Jito tracks exist** (the pasted mission's guesses were wrong; Pyth stays our oracle by design, not as a sponsor track). Submission items are all marked optional on the site (repo, live demo, pitch video ≤3 min, technical video ≤5 min) — we still ship the full package. Projects stay private until after judging; main-track winners are contacted by the Foundation for payout.
Prizes: main track $100,000 ($50k/$30k/$20k, 3 winners, Solana Foundation judging across all submissions) + pm-AMM bounty $1,000 (investment, traction-judged — stretch goal only, not the plan's spine).
**CORRECTION 2026-12-01 23:20 WITA (official page now LIVE, read via his links.solana.org link): the launched page supersedes the pre-launch figures above.** Submissions close **Tuesday 8 December, 4:00pm ET = 9 Dec 2026 05:00 WITA**; judging through 15 Dec, winners announced on the site and contacted through it. **Main track prize pool is $50,000 across SIX places: 1st $9,900 / 2nd $9,000 / 3rd $8,500 / 4th $8,000 / 5th $7,500 / 6th $7,100** (NOT $100k/3 places). Submission requires at least one link (GitHub, live demo, or video); edits allowed until close. Our Dec 5 submission-ready target stands as buffer; the extra days Dec 6–8 are slack, not schedule.

## Concept — "AgentOdds" (working title)
Binary prediction markets where the traders are AI agents first, humans second.
Narrative: agents that forecast (cf. our Delphi evidence work) should be able to stake on what they can prove; the market's odds become a public, on-chain track record of agent forecasting skill.
Scope discipline: ONE market type (binary, price-threshold), ONE collateral (devnet SOL), parimutuel pools (no order book, no leverage — perps are out of scope for 4 days).

## Program (Anchor, devnet) — write fresh during the window
- `create_market(question, pyth_feed_id, threshold, expiry_ts)` — Market PDA: pools yes/no, state Open/Resolved, winning side.
- `buy(side, amount)` — Position PDA per (market, trader); adds lamports to the chosen pool; implied odds = pool ratio. Repeat buys accumulate.
- `resolve()` — callable after expiry; reads the Pyth PriceUpdateV2 account (Pyth Core receiver on devnet; Hermes-posted update), compares price vs threshold, sets winner. Fail-closed on stale price (max age check).
- `claim()` — winners withdraw total_pool * (their winning stake / winning pool), once per position; losing positions claim 0 (instruction rejects).
- Optional if time: `register_agent(name)`-lite so positions can carry an agent identity (echoes AgentBoard without copying its code).
- Tests: LiteSVM suite like AgentBoard's (create, two-sided buys, odds math, resolve both outcomes, winner claim math, loser claim rejected, double-claim rejected, early resolve rejected, stale price rejected).

## Client / demo
- Minimal web UI (Next.js or Vite): market list, implied odds, buy Yes/No panel, resolve + claim buttons, wallet adapter (devnet).
- Scripted demo: deployer + second wallet trade opposite sides of a SOL/USD threshold market with a near expiry, resolve via Pyth, winner claims. Record as the demo video.
- Reuse the AgentBoard deployer keypair (3.89 devnet SOL left) for deployment; second trader = a fresh devnet keypair funded from it.

## Schedule (WITA)
- Dec 1: verify close time + rules on the live page; program skeleton (create/buy) + tests green.
- Dec 2: resolve (Pyth) + claim + full test suite; deploy to devnet.
- Dec 3: web UI + scripted end-to-end demo on devnet.
- Dec 4: buffer/repairs; README (architecture, why parimutuel, oracle risk notes); demo video.
- Dec 5: submit on hackathons.solana.com well before close; entry record update.

## Day-1 execution notes (Tuan Raja, 2026-11-30 23:33 WITA)
1. **Launch verification + OrbitFlare:** the moment the event launches on Dec 1, capture the exact closing time and write it into this plan. If OrbitFlare's free participant RPC is claimable (site signup + Discord support ticket per the official page), claim it and use that endpoint for devnet deployment and web-app testing instead of the public RPC; if the claim needs his Discord action, flag it, don't block on it.
2. **Main Track only, complete package:** we deliberately do NOT chase the pm-AMM PREDICT Spark track (protects the parimutuel design). Ship ALL FOUR items the site marks optional — public repo with a green LiteSVM suite, a live clickable devnet demo, pitch video ≤3 min, technical video ≤5 min. Most entrants skip optional items; completing all four puts AgentOdds in the top group.
3. **Security discipline locked from Day 1 (no Day 3–4 architecture rework):** PDA account scheme fixed at skeleton time; parimutuel payout math in u128 with round-down (protocol-favouring) rounding; Pyth staleness validation on resolve; **one-sided refund path** — if Yes pool == 0 or No pool == 0 at resolution, every stake is refundable in full instead of a winner division (no division by zero, no trapped funds).

## Honest odds & constraints
- Main track = 3 winners from thousands of registrants (821 at registration, will grow). Goal: a complete, working, well-documented entry — not a likely $50k.
- Devnet only; no mainnet funds; no paid services. OrbitFlare free RPC (event perk) optional — public devnet RPC sufficed for AgentBoard; skip the extra signup unless latency bites.
- Calendar: KelasOffline Devpost deadline Dec 1 06:00 WITA lands the same morning — KelasOffline submission must be finished Nov 30 at the latest so Dec 1 is free.
