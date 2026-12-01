/**
 * Manual upgradeable-loader deploy over plain HTTP (no websockets).
 *
 * Why this exists: `solana program deploy` confirms its buffer writes
 * over a websocket subscription, and websockets cannot pass this
 * sandbox's egress proxy — the CLI hangs forever after creating the
 * buffer. Plain transfers work because they poll over HTTP. This
 * script performs the identical loader-v3 flow (create buffer →
 * initialize → write chunks → deploy-with-max-data-len) but confirms
 * every transaction by polling getSignatureStatuses over HTTP.
 *
 * Instruction encodings mirror solana-loader-v3-interface (bincode):
 *   InitializeBuffer = 0, Write = 1 {offset u32, bytes vec},
 *   DeployWithMaxDataLen = 2 {max_data_len u64}, Close = 5.
 * Buffer account size = 37 + program_len; program account = 36;
 * programdata = 45 + max_data_len; programdata PDA = [program_id].
 *
 * Usage: npm run deploy:manual   (devnet only)
 */
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const ROOT = path.join(__dirname, "..");
const PROGRAM_SO = path.join(ROOT, "target/deploy/agent_odds.so");
const PROGRAM_KEYPAIR = path.join(ROOT, "target/deploy/agent_odds-keypair.json");
const DEPLOYER = path.join(
  ROOT,
  "../dev3pack/agentboard/deployer-keypair.json"
);
const BUFFER_FILE = path.join(ROOT, "target/deploy/last-buffer.json");
const STUCK_BUFFER = "HgtbvtqHH55ZncagrS8UeKPtcVdo94DdFrmia3ZuzmJW";

function loadKeypair(file: string): Keypair {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}
function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
function u64le(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

async function confirmAll(
  conn: Connection,
  sigs: string[],
  timeoutMs = 120_000
): Promise<void> {
  const pending = new Map(sigs.map((s) => [s, true]));
  const start = Date.now();
  while (pending.size && Date.now() - start < timeoutMs) {
    const batch = [...pending.keys()];
    const res = await conn.getSignatureStatuses(batch, {
      searchTransactionHistory: false,
    });
    res.value.forEach((st, i) => {
      if (!st) return;
      if (st.err) throw new Error(`tx ${batch[i]} failed: ${JSON.stringify(st.err)}`);
      if (
        st.confirmationStatus === "confirmed" ||
        st.confirmationStatus === "finalized"
      )
        pending.delete(batch[i]);
    });
    if (pending.size) await new Promise((r) => setTimeout(r, 600));
  }
  if (pending.size)
    throw new Error(`confirmation timeout for ${pending.size} tx(s)`);
}

async function sendAndConfirm(
  conn: Connection,
  tx: Transaction,
  signers: Keypair[]
): Promise<string> {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
  await confirmAll(conn, [sig]);
  return sig;
}

async function main() {
  const payer = loadKeypair(DEPLOYER);
  const program = loadKeypair(PROGRAM_KEYPAIR);
  const elf = fs.readFileSync(PROGRAM_SO);
  const conn = new Connection(RPC_URL, "confirmed");
  console.log("program:", program.publicKey.toBase58());
  console.log("payer:", payer.publicKey.toBase58());
  console.log("elf bytes:", elf.length);
  console.log("payer balance:", (await conn.getBalance(payer.publicKey)) / 1e9, "SOL");

  // 0. Reclaim the buffer the websocket-stuck CLI left behind.
  const stuck = new PublicKey(STUCK_BUFFER);
  const stuckInfo = await conn.getAccountInfo(stuck);
  if (stuckInfo && stuckInfo.owner.equals(LOADER)) {
    const closeIx = new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: stuck, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ],
      data: u32le(5),
    });
    const sig = await sendAndConfirm(
      conn,
      new Transaction().add(closeIx),
      [payer]
    );
    console.log("closed stuck CLI buffer, sig:", sig);
  }

  // If the program is already deployed, stop here.
  const existing = await conn.getAccountInfo(program.publicKey);
  if (existing?.executable) {
    console.log("program already deployed & executable — done");
    return;
  }

  // 1. Create + initialize the buffer.
  let buffer: Keypair;
  if (fs.existsSync(BUFFER_FILE)) {
    buffer = loadKeypair(BUFFER_FILE);
    const info = await conn.getAccountInfo(buffer.publicKey);
    if (!info) {
      buffer = Keypair.generate();
      fs.writeFileSync(BUFFER_FILE, JSON.stringify([...buffer.secretKey]));
    }
  } else {
    buffer = Keypair.generate();
    fs.writeFileSync(BUFFER_FILE, JSON.stringify([...buffer.secretKey]));
  }
  const bufferSize = 37 + elf.length;
  const bufferLamports = await conn.getMinimumBalanceForRentExemption(bufferSize);
  const bufferInfo = await conn.getAccountInfo(buffer.publicKey);
  if (!bufferInfo) {
    const create = SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: buffer.publicKey,
      lamports: bufferLamports,
      space: bufferSize,
      programId: LOADER,
    });
    const init = new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: false, isWritable: false },
      ],
      data: u32le(0),
    });
    const sig = await sendAndConfirm(
      conn,
      new Transaction().add(create, init),
      [payer, buffer]
    );
    console.log("buffer created:", buffer.publicKey.toBase58(), "sig:", sig);
  } else {
    console.log("buffer exists, resuming:", buffer.publicKey.toBase58());
  }

  // 2. Write chunks (900 bytes), batched per blockhash, HTTP-polled.
  const CHUNK = 900;
  const offsets: number[] = [];
  for (let o = 0; o < elf.length; o += CHUNK) offsets.push(o);
  console.log(`writing ${offsets.length} chunks…`);
  const BATCH = 25;
  for (let i = 0; i < offsets.length; i += BATCH) {
    const slice = offsets.slice(i, i + BATCH);
    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const sigs: string[] = [];
    for (const offset of slice) {
      const bytes = elf.subarray(offset, offset + CHUNK);
      const data = Buffer.concat([
        u32le(1),
        u32le(offset),
        u64le(BigInt(bytes.length)),
        bytes,
      ]);
      const ix = new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ],
        data,
      });
      const tx = new Transaction().add(ix);
      tx.recentBlockhash = blockhash;
      tx.feePayer = payer.publicKey;
      tx.sign(payer);
      sigs.push(
        await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true })
      );
    }
    await confirmAll(conn, sigs);
    console.log(`  chunks ${i + 1}..${i + slice.length}/${offsets.length} confirmed`);
  }

  // 3. Deploy.
  const programdata = PublicKey.findProgramAddressSync(
    [program.publicKey.toBuffer()],
    LOADER
  )[0];
  const programLamports = await conn.getMinimumBalanceForRentExemption(36);
  const createProgram = SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: program.publicKey,
    lamports: programLamports,
    space: 36,
    programId: LOADER,
  });
  const deployIx = new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: programdata, isSigner: false, isWritable: true },
      { pubkey: program.publicKey, isSigner: false, isWritable: true },
      { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32le(2), u64le(BigInt(elf.length))]),
  });
  const deploySig = await sendAndConfirm(
    conn,
    new Transaction().add(createProgram, deployIx),
    [payer, program]
  );
  console.log("DEPLOY SIGNATURE:", deploySig);

  const info = await conn.getAccountInfo(program.publicKey);
  console.log("program executable:", info?.executable === true);
  fs.rmSync(BUFFER_FILE, { force: true });
}

main().catch((e) => {
  console.error("deploy-manual failed:", e);
  process.exit(1);
});
