/**
 * Devnet agent wallet management for the AgentOdds bot tooling.
 *
 * Agent keypairs are DEVNET-ONLY throwaway wallets, generated on first
 * use and stored under `.keys/` (gitignored). They hold small amounts
 * of devnet SOL funded from the project deployer wallet. Key material
 * is never printed — only public keys appear in logs/output.
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { pollConfirmSignature } from "../sdk/confirm";
import * as fs from "fs";
import * as path from "path";

export const KEYS_DIR = path.join(__dirname, "../.keys");
export const DEPLOYER_KEYPAIR =
  "/home/hatch/workspace/dev3pack/agentboard/deployer-keypair.json";
export const DEFAULT_RPC = "https://api.devnet.solana.com";

export function loadKeypairFile(p: string): Keypair {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))
  );
}

export function agentWallet(name: string): Keypair {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const file = path.join(KEYS_DIR, `${name}.json`);
  if (fs.existsSync(file)) return loadKeypairFile(file);
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), {
    mode: 0o600,
  });
  return kp;
}

export async function ensureFunds(
  connection: Connection,
  funder: Keypair,
  target: PublicKey,
  minSol: number
): Promise<{ funded: boolean; signature?: string }> {
  const bal = await connection.getBalance(target);
  if (bal >= minSol * LAMPORTS_PER_SOL) return { funded: false };
  const topUp = Math.ceil(minSol * LAMPORTS_PER_SOL) - bal;
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: funder.publicKey,
      toPubkey: target,
      lamports: topUp,
    })
  );
  const signature = await connection.sendTransaction(tx, [funder]);
  // HTTP-polling confirmation (websocket subscriptions cannot pass
  // this environment's egress proxy — see sdk/confirm.ts).
  const st = await pollConfirmSignature(connection, signature);
  if (st.err) throw new Error(`funding tx failed: ${JSON.stringify(st.err)}`);
  return { funded: true, signature };
}
