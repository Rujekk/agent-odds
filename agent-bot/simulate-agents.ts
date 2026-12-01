/**
 * AgentOdds multi-agent live simulation (Solana devnet).
 *
 * Three autonomous personas interact with real on-chain markets through
 * the SDK — every action is a real devnet transaction:
 *
 *  - Agent Alpha (Momentum / Oracle Watcher): holds a fair-value view
 *    (reference price vs the market threshold). It enters the side its
 *    model favors while the market's implied odds still underprice it,
 *    and tops up when the pool drifts further from its view.
 *  - Agent Beta (Contrarian / Value Arb): watches the parimutuel pool
 *    ratio; when one side is over-crowded (> 65% implied), it buys the
 *    minority side to pull the ratio back toward balance and capture
 *    the inflated payout multiplier.
 *  - Agent Keeper (Permissionless Resolver): stakes nothing. It polls
 *    market status and cranks settlement the moment a market expires —
 *    Pyth resolution when a PriceUpdateV2 account is supplied
 *    (PYTH_UPDATE_ACCOUNT), direct resolution for one-sided markets
 *    (no oracle needed), and the stale-oracle refund after the grace
 *    period.
 *
 * NOTE on the reference price: Hermes (Pyth's update service) is not
 * reachable from this sandbox (egress proxy returns 401), so Alpha's
 * fair-value view uses an operator-supplied REFERENCE_PRICE_USD
 * (default 190). The on-chain settlement path is unaffected: it reads
 * only genuine PriceUpdateV2 accounts. The full Pyth-resolved flow is
 * proven by the LiteSVM suite with layout-exact fabricated updates.
 *
 * Output: a step log on stdout + agent-bot/sim-output.json.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import {
  AgentOddsClient,
  PYTH_FEEDS,
  SIDE_NO,
  SIDE_YES,
  explorerTx,
} from "../sdk/index";
import {
  DEFAULT_RPC,
  DEPLOYER_KEYPAIR,
  agentWallet,
  ensureFunds,
  loadKeypairFile,
} from "./wallets";

const SOL = 1_000_000_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Step {
  agent: string;
  action: string;
  detail: string;
  signature?: string;
  explorer?: string;
}
const steps: Step[] = [];
function log(agent: string, action: string, detail: string, sig?: string) {
  const s: Step = { agent, action, detail };
  if (sig) {
    s.signature = sig;
    s.explorer = explorerTx(sig);
  }
  steps.push(s);
  console.log(
    `[${agent}] ${action}: ${detail}${sig ? ` — ${s.explorer}` : ""}`
  );
}

async function main() {
  const rpcUrl = process.env.RPC_URL ?? DEFAULT_RPC;
  const connection = new Connection(rpcUrl, "confirmed");
  const deployer = loadKeypairFile(
    process.env.KEYPAIR_PATH ?? DEPLOYER_KEYPAIR
  );
  const referencePrice = Number(process.env.REFERENCE_PRICE_USD ?? 190);
  const thresholdUsd = Number(process.env.THRESHOLD_USD ?? 150);
  const threshold = Math.round(thresholdUsd * 100_000_000); // expo -8

  const authority = new AgentOddsClient(connection, deployer);
  const alphaKp = agentWallet("alpha");
  const betaKp = agentWallet("beta");
  const keeperKp = agentWallet("keeper");
  const alpha = new AgentOddsClient(connection, alphaKp);
  const beta = new AgentOddsClient(connection, betaKp);
  const keeper = new AgentOddsClient(connection, keeperKp);

  for (const kp of [alphaKp, betaKp, keeperKp]) {
    await ensureFunds(connection, deployer, kp.publicKey, 0.3);
  }
  log("setup", "wallets", `alpha=${alphaKp.publicKey.toBase58()} beta=${betaKp.publicKey.toBase58()} keeper=${keeperKp.publicKey.toBase58()}`);
  log("setup", "model", `reference SOL/USD $${referencePrice} vs threshold $${thresholdUsd}`);

  const baseId = Math.floor(Date.now() / 1000) % 1_000_000_000;
  const now = Math.floor(Date.now() / 1000);

  // --- Market A: the contested market ---------------------------------
  const a = await authority.createMarket({
    marketId: baseId,
    question: `Will SOL/USD be at or above $${thresholdUsd} at expiry? (AgentOdds live sim)`,
    feedIdHex: PYTH_FEEDS["SOL/USD"],
    threshold,
    expiryTs: now + 600,
  });
  log("authority", "create-market A", `id=${baseId} expiry=+600s`, a.signature);
  const marketA = new PublicKey(a.market);

  // --- Alpha: momentum entry ------------------------------------------
  const alphaViewYes = referencePrice >= thresholdUsd;
  const alphaSide = alphaViewYes ? SIDE_YES : SIDE_NO;
  {
    const st = await alpha.getMarketState(marketA);
    const implied = alphaViewYes ? st.impliedOdds.yesBps : st.impliedOdds.noBps;
    const r = await alpha.placeBet({
      market: marketA,
      side: alphaSide,
      amountLamports: Math.round(0.05 * SOL),
    });
    log(
      "alpha",
      "place-bet",
      `momentum: reference $${referencePrice} ${alphaViewYes ? ">=" : "<"} threshold -> ${alphaViewYes ? "YES" : "NO"} 0.05 SOL (implied before: ${(implied / 100).toFixed(1)}%)`,
      r.signature
    );
  }

  // --- Beta: contrarian rebalance --------------------------------------
  {
    const st = await beta.getMarketState(marketA);
    const yesBps = st.impliedOdds.yesBps;
    const crowded = Math.max(yesBps, 10_000 - yesBps);
    if (crowded > 6500) {
      const minoritySide = yesBps > 5000 ? SIDE_NO : SIDE_YES;
      // Size the bet to pull the ratio toward 50/50 (capped at 0.06 SOL).
      const majority = Math.max(st.yesPoolLamports, st.noPoolLamports);
      const minority = Math.min(st.yesPoolLamports, st.noPoolLamports);
      const amount = Math.min(majority - minority, Math.round(0.06 * SOL));
      if (amount > 0) {
        const r = await beta.placeBet({
          market: marketA,
          side: minoritySide,
          amountLamports: amount,
        });
        log(
          "beta",
          "place-bet",
          `contrarian: pool ${(yesBps / 100).toFixed(1)}% YES is crowded -> buy ${minoritySide === SIDE_YES ? "YES" : "NO"} ${(amount / SOL).toFixed(3)} SOL to rebalance`,
          r.signature
        );
      }
    } else {
      log("beta", "hold", `pool balanced (${(yesBps / 100).toFixed(1)}% YES) — no arb entry`);
    }
  }

  // --- Alpha: top-up if the market still underprices its view ---------
  {
    const st = await alpha.getMarketState(marketA);
    const implied = alphaViewYes ? st.impliedOdds.yesBps : st.impliedOdds.noBps;
    if (implied < 9000) {
      const r = await alpha.placeBet({
        market: marketA,
        side: alphaSide,
        amountLamports: Math.round(0.02 * SOL),
      });
      log(
        "alpha",
        "place-bet",
        `top-up: implied ${(implied / 100).toFixed(1)}% still below model conviction -> +0.02 SOL`,
        r.signature
      );
    }
  }

  // --- Market B: one-sided, settled by the Keeper ----------------------
  const b = await authority.createMarket({
    marketId: baseId + 1,
    question: `Will SOL/USD be at or above $${thresholdUsd} at expiry? (one-sided keeper demo)`,
    feedIdHex: PYTH_FEEDS["SOL/USD"],
    threshold,
    expiryTs: Math.floor(Date.now() / 1000) + 30,
  });
  log("authority", "create-market B", `id=${baseId + 1} expiry=+30s (one-sided)`, b.signature);
  const marketB = new PublicKey(b.market);
  {
    const r = await alpha.placeBet({
      market: marketB,
      side: SIDE_YES,
      amountLamports: Math.round(0.02 * SOL),
    });
    log("alpha", "place-bet", "YES 0.02 SOL on market B (only side)", r.signature);
  }

  // --- Keeper: settle B the moment it expires --------------------------
  for (;;) {
    const st = await keeper.getMarketState(marketB);
    if (st.status === "REFUNDABLE_ONE_SIDED") {
      const junk = keeperKp.publicKey; // never read for one-sided markets
      const r = await keeper.resolveMarketWithPyth({
        market: marketB,
        priceUpdate: junk,
      });
      log("keeper", "resolve", "market B expired one-sided -> settled Refunded (no oracle needed)", r.signature);
      break;
    }
    await sleep(4000);
  }
  {
    const r = await alpha.claimOrRefund({ market: marketB });
    log(
      "alpha",
      "claim-refund",
      `market B refund: ${(r.amountLamports / SOL).toFixed(3)} SOL back (100% principal)`,
      r.signature
    );
  }

  // --- Keeper: market A status / optional Pyth resolution --------------
  {
    const st = await keeper.getMarketState(marketA);
    const update = process.env.PYTH_UPDATE_ACCOUNT;
    if (update && st.status === "AWAITING_RESOLUTION") {
      const r = await keeper.resolveMarketWithPyth({
        market: marketA,
        priceUpdate: new PublicKey(update),
      });
      log("keeper", "resolve", "market A resolved via supplied PriceUpdateV2", r.signature);
    } else {
      log(
        "keeper",
        "watch",
        `market A status=${st.status} — resolves with a fresh PriceUpdateV2 after expiry (+600s), or refund_stale after the 1h grace period`
      );
    }
  }

  const finalA = await authority.getMarketState(marketA);
  const finalB = await authority.getMarketState(marketB);
  const outFile = path.join(__dirname, "sim-output.json");
  fs.writeFileSync(
    outFile,
    JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        rpc: rpcUrl,
        referencePriceUsd: referencePrice,
        thresholdUsd,
        steps,
        finalMarkets: { A: finalA, B: finalB },
      },
      null,
      2
    )
  );
  console.log(`\nsimulation complete — ${steps.length} steps, log at ${outFile}`);
}

main().catch((e) => {
  console.error("simulation failed:", e);
  process.exit(1);
});
