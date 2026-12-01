/**
 * Seed real AgentOdds activity on Solana devnet.
 *
 * Creates the two showcase markets under the deployer authority and
 * trades them with the agent wallets:
 *  - Market 1001: two-sided SOL/USD threshold market (Alpha YES,
 *    Beta NO, Alpha tops up) — left OPEN as the live demo market.
 *  - Market 1002: one-sided market with a 45-second expiry — resolved
 *    by the Keeper into the Refunded state and refunded in full,
 *    proving the settlement path end-to-end on-chain.
 *
 * Every signature is recorded to SUBMISSION/devnet-proof.json.
 * Safe to re-run: existing markets are detected and reused.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import {
  AgentOddsClient,
  PYTH_FEEDS,
  SIDE_NO,
  SIDE_YES,
  explorerAddr,
  explorerTx,
  marketPda,
} from "../sdk/index";
import {
  DEFAULT_RPC,
  DEPLOYER_KEYPAIR,
  agentWallet,
  ensureFunds,
  loadKeypairFile,
} from "../agent-bot/wallets";

const SOL = 1_000_000_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const rpcUrl = process.env.RPC_URL ?? DEFAULT_RPC;
  const connection = new Connection(rpcUrl, "confirmed");
  const deployer = loadKeypairFile(
    process.env.KEYPAIR_PATH ?? DEPLOYER_KEYPAIR
  );
  const authority = new AgentOddsClient(connection, deployer);
  const alpha = new AgentOddsClient(connection, agentWallet("alpha"));
  const beta = new AgentOddsClient(connection, agentWallet("beta"));
  const keeper = new AgentOddsClient(connection, agentWallet("keeper"));
  for (const c of [alpha, beta, keeper]) {
    await ensureFunds(connection, deployer, c.publicKey, 0.3);
  }

  const proof: any = {
    programId: authority.program.programId.toBase58(),
    programExplorer: explorerAddr(authority.program.programId.toBase58()),
    cluster: "devnet",
    seededAt: new Date().toISOString(),
    authority: deployer.publicKey.toBase58(),
    agents: {
      alpha: alpha.publicKey.toBase58(),
      beta: beta.publicKey.toBase58(),
      keeper: keeper.publicKey.toBase58(),
    },
    markets: [] as any[],
    transactions: [] as { label: string; signature: string; explorer: string }[],
  };
  const record = (label: string, signature: string) => {
    proof.transactions.push({ label, signature, explorer: explorerTx(signature) });
    console.log(`${label}: ${explorerTx(signature)}`);
  };

  const now = Math.floor(Date.now() / 1000);

  // --- Market 1001: two-sided live demo market -------------------------
  const m1001 = marketPda(deployer.publicKey, 1001);
  const existing1001 = await connection.getAccountInfo(m1001);
  if (!existing1001) {
    const r = await authority.createMarket({
      marketId: 1001,
      question: "Will SOL/USD be at or above $150 on Dec 5?",
      feedIdHex: PYTH_FEEDS["SOL/USD"],
      threshold: 150_00000000,
      expiryTs: now + 72 * 3600,
    });
    record("create market 1001", r.signature);
  }
  const pos1001Alpha = await alpha.getPosition(m1001, alpha.publicKey);
  if (!pos1001Alpha) {
    record("alpha YES 0.05 SOL (1001)", (await alpha.placeBet({ market: m1001, side: SIDE_YES, amountLamports: Math.round(0.05 * SOL) })).signature);
    record("beta NO 0.04 SOL (1001)", (await beta.placeBet({ market: m1001, side: SIDE_NO, amountLamports: Math.round(0.04 * SOL) })).signature);
    record("alpha YES +0.02 SOL (1001)", (await alpha.placeBet({ market: m1001, side: SIDE_YES, amountLamports: Math.round(0.02 * SOL) })).signature);
  }
  proof.markets.push(await authority.getMarketState(m1001));

  // --- Market 1002: one-sided -> keeper resolve -> full refund ---------
  const m1002 = marketPda(deployer.publicKey, 1002);
  const existing1002 = await connection.getAccountInfo(m1002);
  if (!existing1002) {
    const r = await authority.createMarket({
      marketId: 1002,
      question: "Will SOL/USD be at or above $150 at expiry? (one-sided refund demo)",
      feedIdHex: PYTH_FEEDS["SOL/USD"],
      threshold: 150_00000000,
      expiryTs: now + 45,
    });
    record("create market 1002", r.signature);
    record("alpha YES 0.02 SOL (1002)", (await alpha.placeBet({ market: m1002, side: SIDE_YES, amountLamports: Math.round(0.02 * SOL) })).signature);
    console.log("waiting for market 1002 expiry…");
    for (;;) {
      const st = await keeper.getMarketState(m1002);
      if (st.status === "REFUNDABLE_ONE_SIDED") break;
      await sleep(4000);
    }
    record("keeper resolve one-sided (1002)", (await keeper.resolveMarketWithPyth({ market: m1002, priceUpdate: keeper.publicKey })).signature);
    const refund = await alpha.claimOrRefund({ market: m1002 });
    record("alpha claim full refund (1002)", refund.signature);
  }
  proof.markets.push(await authority.getMarketState(m1002));

  const out = path.join(__dirname, "../SUBMISSION/devnet-proof.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(proof, null, 2));
  console.log(`\nseed complete — proof written to ${out}`);
}

main().catch((e) => {
  console.error("seed failed:", e);
  process.exit(1);
});
