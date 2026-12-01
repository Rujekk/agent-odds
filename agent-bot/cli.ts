#!/usr/bin/env ts-node
/**
 * AgentOdds JSON CLI — an MCP-ready tool wrapper around the SDK.
 *
 * One command per invocation; arguments are a single JSON object;
 * the result is a single JSON object on stdout. Any AI agent (or MCP
 * server shim) can drive the whole market lifecycle through this:
 *
 *   cli.ts market-state   '{"market":"<pubkey>"}'
 *   cli.ts list-markets   '{}'
 *   cli.ts odds           '{"yesPool":3000000000,"noPool":1000000000}'
 *   cli.ts estimate       '{"market":"<pubkey>","side":1,"amountSol":0.05}'
 *   cli.ts create-market  '{"marketId":42,"question":"...","feed":"SOL/USD","threshold":20000000000,"expiryTs":1796500000}'
 *   cli.ts place-bet      '{"market":"<pubkey>","side":1,"amountSol":0.05}'
 *   cli.ts resolve        '{"market":"<pubkey>","priceUpdate":"<pubkey>"}'
 *   cli.ts refund-stale   '{"market":"<pubkey>"}'
 *   cli.ts claim          '{"market":"<pubkey>"}'
 *
 * Env: RPC_URL (default devnet), KEYPAIR_PATH (signer; default the
 * project deployer keypair), AGENT_NAME (use .keys/<name>.json wallet).
 */
import { Connection, PublicKey } from "@solana/web3.js";
import {
  AgentOddsClient,
  PYTH_FEEDS,
  calculateImpliedOdds,
  estimateExpectedPayout,
  explorerTx,
  marketPda,
} from "../sdk/index";
import {
  DEFAULT_RPC,
  DEPLOYER_KEYPAIR,
  agentWallet,
  loadKeypairFile,
} from "./wallets";

const SOL = 1_000_000_000;

async function main() {
  const [command, argsJson] = process.argv.slice(2);
  const args = argsJson ? JSON.parse(argsJson) : {};
  const rpcUrl = process.env.RPC_URL ?? DEFAULT_RPC;

  const needsSigner = !["odds", "estimate"].includes(command ?? "");
  let client: AgentOddsClient | null = null;
  if (needsSigner) {
    const kp = process.env.AGENT_NAME
      ? agentWallet(process.env.AGENT_NAME)
      : loadKeypairFile(process.env.KEYPAIR_PATH ?? DEPLOYER_KEYPAIR);
    client = new AgentOddsClient(new Connection(rpcUrl, "confirmed"), kp);
  }

  let out: any;
  switch (command) {
    case "market-state":
      out = await client!.getMarketState(new PublicKey(args.market));
      break;
    case "list-markets":
      out = await client!.listMarkets();
      break;
    case "odds":
      out = calculateImpliedOdds(args.yesPool ?? 0, args.noPool ?? 0);
      break;
    case "estimate": {
      if (args.market) {
        const m = await client!.getMarketState(new PublicKey(args.market));
        out = estimateExpectedPayout({
          yesPool: m.yesPoolLamports,
          noPool: m.noPoolLamports,
          side: args.side,
          amount: Math.round((args.amountSol ?? 0) * SOL),
        });
      } else {
        out = estimateExpectedPayout({
          yesPool: args.yesPool ?? 0,
          noPool: args.noPool ?? 0,
          side: args.side,
          amount: Math.round((args.amountSol ?? 0) * SOL),
        });
      }
      break;
    }
    case "create-market": {
      const feedHex = PYTH_FEEDS[args.feed ?? "SOL/USD"] ?? args.feed;
      const res = await client!.createMarket({
        marketId: args.marketId,
        question: args.question,
        feedIdHex: feedHex,
        threshold: args.threshold,
        expiryTs: args.expiryTs,
      });
      out = { ...res, explorer: explorerTx(res.signature) };
      break;
    }
    case "place-bet": {
      const res = await client!.placeBet({
        market: new PublicKey(args.market),
        side: args.side,
        amountLamports: Math.round((args.amountSol ?? 0) * SOL),
      });
      out = { ...res, explorer: explorerTx(res.signature) };
      break;
    }
    case "resolve": {
      const res = await client!.resolveMarketWithPyth({
        market: new PublicKey(args.market),
        priceUpdate: new PublicKey(args.priceUpdate),
      });
      out = { ...res, explorer: explorerTx(res.signature) };
      break;
    }
    case "refund-stale": {
      const res = await client!.refundStale({
        market: new PublicKey(args.market),
      });
      out = { ...res, explorer: explorerTx(res.signature) };
      break;
    }
    case "claim": {
      const res = await client!.claimOrRefund({
        market: new PublicKey(args.market),
      });
      out = { ...res, explorer: explorerTx(res.signature) };
      break;
    }
    case "market-pda":
      out = {
        market: marketPda(
          new PublicKey(args.authority),
          args.marketId
        ).toBase58(),
      };
      break;
    default:
      throw new Error(`unknown command: ${command}`);
  }
  console.log(JSON.stringify({ ok: true, command, result: out }, null, 2));
}

main().catch((e) => {
  console.log(
    JSON.stringify({ ok: false, error: String(e?.message ?? e) }, null, 2)
  );
  process.exit(1);
});
