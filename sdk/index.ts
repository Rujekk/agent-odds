/**
 * AgentOdds SDK — deterministic, machine-readable client for the
 * AgentOdds parimutuel prediction-market program (Solana devnet).
 *
 * Built for AI agents first: every helper is a pure function of its
 * inputs plus explicit on-chain reads, returns plain JSON-shaped data,
 * and never prints or prompts. The same surface backs the JSON CLI in
 * `agent-bot/cli.ts` (MCP-ready tool shape) and the live simulation in
 * `agent-bot/simulate-agents.ts`.
 */
import * as anchor from "@coral-xyz/anchor";
import { BN } from "bn.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { patchConnectionConfirm } from "./confirm";

export { pollConfirmSignature, patchConnectionConfirm } from "./confirm";

export const PROGRAM_ID = new PublicKey(
  "Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE"
);
export const SIDE_NO = 0;
export const SIDE_YES = 1;
export const LAMPORTS_PER_SOL = 1_000_000_000;

/** Well-known Pyth feed ids (hex, no 0x prefix). */
export const PYTH_FEEDS: Record<string, string> = {
  "SOL/USD":
    "ef0d8b6fda2ceba41da15d4095d1da11addf02cbc41db55be7c8c5d514f4424f",
  "BTC/USD":
    "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "ETH/USD":
    "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
};

export function feedIdBytes(hex: string): number[] {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return Array.from(Buffer.from(clean, "hex"));
}

export function marketPda(authority: PublicKey, marketId: number): PublicKey {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64LE(BigInt(marketId));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), idBuf],
    PROGRAM_ID
  )[0];
}

export function positionPda(market: PublicKey, trader: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), trader.toBuffer()],
    PROGRAM_ID
  )[0];
}

export type MarketStatus =
  | "OPEN"
  | "AWAITING_RESOLUTION"
  | "RESOLVED"
  | "REFUNDABLE_ONE_SIDED"
  | "REFUNDED";

export interface MarketState {
  address: string;
  authority: string;
  marketId: number;
  question: string;
  pythFeedId: string;
  threshold: number;
  expiryTs: number;
  state: "Open" | "Resolved" | "Refunded";
  status: MarketStatus;
  winningSide: number; // 0 none, 1 No, 2 Yes
  yesPoolLamports: number;
  noPoolLamports: number;
  totalPoolLamports: number;
  totalClaimedLamports: number;
  unclaimedWinningStakeLamports: number;
  impliedOdds: { yesBps: number; noBps: number };
  /** Gross payout multiplier if you bet 1 unit on the side now and it wins. */
  payoutMultiplier: { yes: number; no: number };
}

/** Pure: implied odds in basis points (round-down), (5000,5000) if empty. */
export function calculateImpliedOdds(
  yesPool: number,
  noPool: number
): { yesBps: number; noBps: number } {
  const total = yesPool + noPool;
  if (total === 0) return { yesBps: 5000, noBps: 5000 };
  const yesBps = Math.floor((yesPool * 10_000) / total);
  return { yesBps, noBps: 10_000 - yesBps };
}

/**
 * Pure: expected gross payout (lamports) for a position, using the
 * program's exact math — floor share for non-final claims; the final
 * winning claim sweeps `totalPool - totalClaimed` (dust included).
 */
export function expectedPayout(opts: {
  totalPool: number;
  winningPool: number;
  winningStake: number;
  totalClaimed: number;
  unclaimedWinningStake: number;
}): number {
  const {
    totalPool,
    winningPool,
    winningStake,
    totalClaimed,
    unclaimedWinningStake,
  } = opts;
  if (winningStake <= 0 || winningPool <= 0) return 0;
  if (winningStake === unclaimedWinningStake) {
    return totalPool - totalClaimed; // final claim sweeps the dust
  }
  return Math.floor((totalPool * winningStake) / winningPool);
}

/**
 * Pure: payout estimate for a NEW bet of `amount` lamports on `side`,
 * assuming that side wins and no other bets land in between.
 */
export function estimateExpectedPayout(opts: {
  yesPool: number;
  noPool: number;
  side: number;
  amount: number;
  existingWinningStake?: number;
}): { payout: number; multiplier: number; impliedBpsAfter: number } {
  const { yesPool, noPool, side, amount } = opts;
  const existing = opts.existingWinningStake ?? 0;
  const totalAfter = yesPool + noPool + amount;
  const winPoolAfter = (side === SIDE_YES ? yesPool : noPool) + amount;
  const myStake = existing + amount;
  const payout =
    winPoolAfter === myStake
      ? totalAfter // sole winner sweeps everything
      : Math.floor((totalAfter * myStake) / winPoolAfter);
  return {
    payout,
    multiplier: amount > 0 ? payout / amount : 0,
    impliedBpsAfter: Math.floor((winPoolAfter * 10_000) / totalAfter),
  };
}

function loadIdl(): any {
  const here = __dirname;
  const candidates = [
    path.join(here, "../target/idl/agent_odds.json"),
    path.join(process.cwd(), "target/idl/agent_odds.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return JSON.parse(fs.readFileSync(c, "utf8"));
  }
  throw new Error("agent_odds IDL not found — run `anchor build` first");
}

export class AgentOddsClient {
  readonly program: anchor.Program;
  readonly connection: Connection;
  readonly wallet: Keypair;

  constructor(connection: Connection, wallet: Keypair) {
    // Confirm via HTTP polling: websocket signature subscriptions
    // (web3.js default) cannot pass this environment's egress proxy.
    patchConnectionConfirm(connection);
    this.connection = connection;
    this.wallet = wallet;
    const provider = new anchor.AnchorProvider(
      connection,
      new anchor.Wallet(wallet),
      { commitment: "confirmed" }
    );
    this.program = new anchor.Program(loadIdl(), provider);
  }

  static fromKeypairFile(
    rpcUrl: string,
    keypairPath: string
  ): AgentOddsClient {
    const secret = JSON.parse(fs.readFileSync(keypairPath, "utf8"));
    const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
    return new AgentOddsClient(
      new Connection(rpcUrl, "confirmed"),
      kp
    );
  }

  get publicKey(): PublicKey {
    return this.wallet.publicKey;
  }

  async createMarket(opts: {
    marketId: number;
    question: string;
    feedIdHex: string;
    threshold: number;
    expiryTs: number;
  }): Promise<{ signature: string; market: string }> {
    const market = marketPda(this.wallet.publicKey, opts.marketId);
    const signature = await (this.program.methods as any)
      .createMarket(
        new BN(opts.marketId),
        opts.question,
        feedIdBytes(opts.feedIdHex),
        new BN(opts.threshold),
        new BN(opts.expiryTs)
      )
      .accounts({
        market,
        authority: this.wallet.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    return { signature, market: market.toBase58() };
  }

  /** placeBet — buy `amountLamports` on `side` (0=No, 1=Yes). */
  async placeBet(opts: {
    market: PublicKey;
    side: number;
    amountLamports: number;
  }): Promise<{ signature: string; position: string }> {
    const position = positionPda(opts.market, this.wallet.publicKey);
    const signature = await (this.program.methods as any)
      .buy(opts.side, new BN(opts.amountLamports))
      .accounts({
        market: opts.market,
        position,
        trader: this.wallet.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    return { signature, position: position.toBase58() };
  }

  /** getMarketState — decoded market + derived status/odds/multipliers. */
  async getMarketState(market: PublicKey): Promise<MarketState> {
    const m: any = await (this.program.account as any).market.fetch(market);
    const yesPool = m.yesPool.toNumber();
    const noPool = m.noPool.toNumber();
    const state = Object.keys(m.state)[0];
    const stateName =
      state === "open" ? "Open" : state === "resolved" ? "Resolved" : "Refunded";
    const now = Math.floor(Date.now() / 1000);
    const expiryTs = m.expiryTs.toNumber();
    let status: MarketStatus;
    if (stateName === "Refunded") status = "REFUNDED";
    else if (stateName === "Resolved") status = "RESOLVED";
    else if (now < expiryTs) status = "OPEN";
    else if (yesPool === 0 || noPool === 0) status = "REFUNDABLE_ONE_SIDED";
    else status = "AWAITING_RESOLUTION";
    const total = yesPool + noPool;
    return {
      address: market.toBase58(),
      authority: m.authority.toBase58(),
      marketId: m.marketId.toNumber(),
      question: m.question,
      pythFeedId: Buffer.from(m.pythFeedId).toString("hex"),
      threshold: m.threshold.toNumber(),
      expiryTs,
      state: stateName,
      status,
      winningSide: m.winningSide,
      yesPoolLamports: yesPool,
      noPoolLamports: noPool,
      totalPoolLamports: total,
      totalClaimedLamports: m.totalClaimed.toNumber(),
      unclaimedWinningStakeLamports: m.unclaimedWinningStake.toNumber(),
      impliedOdds: calculateImpliedOdds(yesPool, noPool),
      payoutMultiplier: {
        yes:
          yesPool > 0
            ? estimateExpectedPayout({
                yesPool,
                noPool,
                side: SIDE_YES,
                amount: LAMPORTS_PER_SOL,
              }).multiplier
            : total > 0
              ? Infinity
              : 1,
        no:
          noPool > 0
            ? estimateExpectedPayout({
                yesPool,
                noPool,
                side: SIDE_NO,
                amount: LAMPORTS_PER_SOL,
              }).multiplier
            : total > 0
              ? Infinity
              : 1,
      },
    };
  }

  async getPosition(
    market: PublicKey,
    trader: PublicKey
  ): Promise<{
    address: string;
    yesStakeLamports: number;
    noStakeLamports: number;
    claimed: boolean;
  } | null> {
    const addr = positionPda(market, trader);
    try {
      const p: any = await (this.program.account as any).position.fetch(addr);
      return {
        address: addr.toBase58(),
        yesStakeLamports: p.yesStake.toNumber(),
        noStakeLamports: p.noStake.toNumber(),
        claimed: p.claimed,
      };
    } catch {
      return null;
    }
  }

  async listMarkets(): Promise<MarketState[]> {
    const all: any[] = await (this.program.account as any).market.all();
    const states: MarketState[] = [];
    for (const a of all) {
      states.push(await this.getMarketState(a.publicKey));
    }
    return states.sort((x, y) => x.marketId - y.marketId);
  }

  /** resolveMarketWithPyth — crank resolution with a PriceUpdateV2 account. */
  async resolveMarketWithPyth(opts: {
    market: PublicKey;
    priceUpdate: PublicKey;
  }): Promise<{ signature: string }> {
    const signature = await (this.program.methods as any)
      .resolve()
      .accounts({ market: opts.market, priceUpdate: opts.priceUpdate })
      .rpc();
    return { signature };
  }

  /** Force the stale-oracle refund once expiry + grace has passed. */
  async refundStale(opts: { market: PublicKey }): Promise<{ signature: string }> {
    const signature = await (this.program.methods as any)
      .refundStale()
      .accounts({ market: opts.market })
      .rpc();
    return { signature };
  }

  /**
   * claimOrRefund — one call for both settlement kinds: pays the winner
   * payout on Resolved markets and the full-stake refund on Refunded
   * markets (the program decides; the SDK reports what happened).
   */
  async claimOrRefund(opts: { market: PublicKey }): Promise<{
    signature: string;
    kind: "payout" | "refund";
    amountLamports: number;
  }> {
    const before = await this.getMarketState(opts.market);
    const posBefore = await this.getPosition(
      opts.market,
      this.wallet.publicKey
    );
    if (!posBefore) throw new Error("no position for this wallet on market");
    let amount = 0;
    let kind: "payout" | "refund" = "payout";
    if (before.state === "Refunded") {
      kind = "refund";
      amount = posBefore.yesStakeLamports + posBefore.noStakeLamports;
    } else if (before.state === "Resolved") {
      const winStake =
        before.winningSide === 2
          ? posBefore.yesStakeLamports
          : posBefore.noStakeLamports;
      const winPool =
        before.winningSide === 2
          ? before.yesPoolLamports
          : before.noPoolLamports;
      amount = expectedPayout({
        totalPool: before.totalPoolLamports,
        winningPool: winPool,
        winningStake: winStake,
        totalClaimed: before.totalClaimedLamports,
        unclaimedWinningStake: before.unclaimedWinningStakeLamports,
      });
    } else {
      throw new Error(`market not settled (status ${before.status})`);
    }
    const position = positionPda(opts.market, this.wallet.publicKey);
    const signature = await (this.program.methods as any)
      .claim()
      .accounts({
        market: opts.market,
        position,
        trader: this.wallet.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    return { signature, kind, amountLamports: amount };
  }
}

export function explorerTx(signature: string, cluster = "devnet"): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}
export function explorerAddr(addr: string, cluster = "devnet"): string {
  return `https://explorer.solana.com/address/${addr}?cluster=${cluster}`;
}
