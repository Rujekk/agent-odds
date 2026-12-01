import { Clock, FailedTransactionMetadata, LiteSVM } from "litesvm";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createTransactionMessage,
  generateKeyPairSigner,
  lamports,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { BorshAccountsCoder, BorshInstructionCoder } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { BN } from "bn.js";
import { expect } from "chai";
import { createHash } from "crypto";
import * as fs from "fs";
import { fileURLToPath } from "url";

// LiteSVM suite: executes the canonical Anchor-built program
// (target/deploy/agent_odds.so) in the LiteSVM in-process VM.
// Pattern follows dev3pack/agentboard's tests/agentboard.litesvm.ts:
// solana-test-validator panics in this sandbox (io_uring assertion) and
// solana-bankrun's bundled runtime rejects the modern ELF.
//
// Pyth PriceUpdateV2 accounts are fabricated byte-for-byte in the
// receiver program's layout (discriminator + borsh body) and installed
// with `setAccount`, owned by the real Pyth receiver program id — the
// program's validation chain (owner, discriminator, Full verification,
// feed id, freshness, confidence width) is exercised for real.
const idl = JSON.parse(
  fs.readFileSync(
    new URL("../target/idl/agent_odds.json", import.meta.url),
    "utf8"
  )
);

const PROGRAM_ID_STR = "Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE";
const PROGRAM_ID = address(PROGRAM_ID_STR);
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const PYTH_RECEIVER = address("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const SO_PATH = fileURLToPath(
  new URL("../target/deploy/agent_odds.so", import.meta.url)
);
const SOL = 1_000_000_000n;
const FEE = 5000n; // LiteSVM tx fee paid by each tx's fee payer (1 signer)
// LiteSVM boots with unixTimestamp = 0, so expiries are small offsets.
const EXPIRY_TS = 100_000n;
const GRACE = 3600n;

const FEED_SOL_USD = Array.from({ length: 32 }, (_, i) => i + 1); // 0x0102…
const FEED_OTHER = Array.from({ length: 32 }, (_, i) => 255 - i);
const QUESTION = "Will SOL/USD close above $200 at expiry?";
const THRESHOLD = 20_000_000_000; // $200 at expo -8, feed-native units
const PRICE_ABOVE = 21_000_000_000n; // $210
const PRICE_BELOW = 19_000_000_000n; // $190

// Anchor custom error codes, in declaration order in lib.rs (append-only).
const ERR = {
  EmptyQuestion: 6000,
  QuestionTooLong: 6001,
  ThresholdMustBePositive: 6002,
  ExpiryMustBeFuture: 6003,
  MarketNotOpen: 6004,
  MarketExpired: 6005,
  InvalidSide: 6006,
  ZeroAmount: 6007,
  NotExpiredYet: 6008,
  AlreadySettled: 6009,
  PriceFeedNotReady: 6010,
  StalePrice: 6011,
  MarketNotSettled: 6012,
  AlreadyClaimed: 6013,
  NothingToClaim: 6014,
  ArithmeticOverflow: 6015,
  FeedIdMismatch: 6016,
  PriceNotFullyVerified: 6017,
  ConfidenceTooWide: 6018,
  InvalidPrice: 6019,
  GracePeriodNotElapsed: 6020,
  InvalidMarketPda: 6021,
  InvalidPositionPda: 6022,
  InvalidFeedId: 6023,
};

// ---------------------------------------------------------------------------
// Fabricated Pyth PriceUpdateV2 account (receiver layout, borsh body)
// ---------------------------------------------------------------------------
function pythUpdateData(opts: {
  feedId: number[];
  price: bigint;
  conf: bigint;
  publishTime: bigint;
  full: boolean;
}): Uint8Array {
  const disc = createHash("sha256")
    .update("account:PriceUpdateV2")
    .digest()
    .subarray(0, 8);
  const parts: Buffer[] = [Buffer.from(disc), Buffer.alloc(32)]; // write_authority = 0
  if (opts.full) {
    parts.push(Buffer.from([1])); // VerificationLevel::Full
  } else {
    parts.push(Buffer.from([0, 5])); // Partial { num_signatures: 5 }
  }
  const i64 = (v: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(v);
    return b;
  };
  const u64 = (v: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    return b;
  };
  const i32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v);
    return b;
  };
  parts.push(Buffer.from(opts.feedId));
  parts.push(i64(opts.price));
  parts.push(u64(opts.conf));
  parts.push(i32(-8)); // exponent
  parts.push(i64(opts.publishTime));
  parts.push(i64(opts.publishTime - 1n)); // prev_publish_time
  parts.push(i64(opts.price)); // ema_price
  parts.push(u64(opts.conf)); // ema_conf
  parts.push(u64(1n)); // posted_slot
  return new Uint8Array(Buffer.concat(parts));
}

describe("agent-odds (litesvm)", () => {
  const svm = new LiteSVM();
  const ixCoder = new BorshInstructionCoder(idl);
  const accountsCoder = new BorshAccountsCoder(idl);

  let creator: TransactionSigner; // market authority
  let traderB: TransactionSigner;
  let traderC: TransactionSigner;
  let keeper: TransactionSigner; // permissionless crank, holds no stake

  const pda = (seeds: (Buffer | Uint8Array)[]): Address => {
    const [pk] = PublicKey.findProgramAddressSync(
      seeds.map((s) => Buffer.from(s)),
      new PublicKey(PROGRAM_ID_STR)
    );
    return address(pk.toBase58());
  };
  const marketPda = (authority: Address, marketId: bigint) => {
    const idBuf = Buffer.alloc(8);
    idBuf.writeBigUInt64LE(marketId);
    return pda([
      Buffer.from("market"),
      Buffer.from(new PublicKey(authority).toBuffer()),
      idBuf,
    ]);
  };
  const positionPda = (market: Address, trader: Address) =>
    pda([
      Buffer.from("position"),
      Buffer.from(new PublicKey(market).toBuffer()),
      Buffer.from(new PublicKey(trader).toBuffer()),
    ]);

  function programIx(
    name: string,
    args: any,
    accounts: { address: Address; role: AccountRole; signer?: TransactionSigner }[]
  ): Instruction {
    return {
      programAddress: PROGRAM_ID,
      accounts: accounts.map((a) =>
        a.signer
          ? { address: a.address, role: a.role, signer: a.signer }
          : { address: a.address, role: a.role }
      ) as any,
      data: ixCoder.encode(name, args),
    };
  }

  async function send(ixs: Instruction[], feePayer: TransactionSigner) {
    svm.expireBlockhash();
    let msg = createTransactionMessage({ version: 0 });
    msg = setTransactionMessageFeePayerSigner(feePayer, msg);
    msg = setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1000n },
      msg
    );
    for (const ix of ixs) msg = appendTransactionMessageInstruction(ix, msg);
    const signed = await signTransactionMessageWithSigners(msg);
    return svm.sendTransaction(signed);
  }

  function expectSuccess(res: any) {
    if (res instanceof FailedTransactionMetadata) {
      throw new Error(
        `expected success, got error: ${res.err()} logs: ${res
          .meta()
          .logs()
          .join(" | ")}`
      );
    }
  }

  function expectCustomError(res: any, codeName: string, code: number) {
    expect(
      res instanceof FailedTransactionMetadata,
      `expected failed tx with ${codeName}`
    ).to.be.true;
    const failed = res as FailedTransactionMetadata;
    const errStr = JSON.stringify(failed.err());
    const logs = failed.meta().logs().join(" | ");
    expect(
      errStr.includes(`"Custom":${code}`) ||
        errStr.includes(`"Custom": ${code}`) ||
        logs.includes(codeName) ||
        logs.includes("0x" + code.toString(16)),
      `expected custom error ${code} (${codeName}); err=${errStr} logs=${logs.slice(0, 400)}`
    ).to.be.true;
  }

  function expectFailed(res: any, why: string) {
    expect(
      res instanceof FailedTransactionMetadata,
      `expected failed tx (${why})`
    ).to.be.true;
  }

  function fetchAccount(name: string, addr: Address): any {
    const acc = svm.getAccount(addr);
    const data = (acc as any).data as Uint8Array | undefined;
    expect(data, `account ${name} at ${addr} should exist`).to.not.equal(
      undefined
    );
    return accountsCoder.decode(name, Buffer.from(data!));
  }

  function lamportsOf(addr: Address): bigint {
    const acc = svm.getAccount(addr);
    return BigInt((acc as any).lamports ?? 0);
  }

  function warpTo(ts: bigint) {
    const clock = svm.getClock();
    svm.setClock(
      new Clock(
        clock.slot,
        clock.epochStartTimestamp,
        clock.epoch,
        clock.leaderScheduleEpoch,
        ts
      )
    );
  }

  async function installPyth(
    data: Uint8Array,
    owner: Address = PYTH_RECEIVER
  ): Promise<Address> {
    const kp = await generateKeyPairSigner();
    svm.setAccount({
      address: kp.address,
      lamports: lamports(1_000_000n),
      data,
      programAddress: owner,
      executable: false,
    } as any);
    return kp.address;
  }

  function createMarketIx(
    marketId: bigint,
    question: string,
    threshold: number,
    expiryTs: bigint,
    authority: TransactionSigner,
    feedId: number[] = FEED_SOL_USD
  ) {
    return programIx(
      "create_market",
      {
        market_id: new BN(marketId.toString()),
        question,
        pyth_feed_id: feedId,
        threshold: new BN(threshold.toString()),
        expiry_ts: new BN(expiryTs.toString()),
      },
      [
        {
          address: marketPda(authority.address, marketId),
          role: AccountRole.WRITABLE,
        },
        {
          address: authority.address,
          role: AccountRole.WRITABLE_SIGNER,
          signer: authority,
        },
        { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      ]
    );
  }

  function buyIx(
    market: Address,
    trader: TransactionSigner,
    side: number,
    amountLamports: bigint
  ) {
    return programIx(
      "buy",
      { side, amount: new BN(amountLamports.toString()) },
      [
        { address: market, role: AccountRole.WRITABLE },
        {
          address: positionPda(market, trader.address),
          role: AccountRole.WRITABLE,
        },
        {
          address: trader.address,
          role: AccountRole.WRITABLE_SIGNER,
          signer: trader,
        },
        { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      ]
    );
  }

  function resolveIx(market: Address, priceUpdate: Address) {
    return programIx("resolve", {}, [
      { address: market, role: AccountRole.WRITABLE },
      { address: priceUpdate, role: AccountRole.READONLY },
    ]);
  }

  function refundStaleIx(market: Address) {
    return programIx("refund_stale", {}, [
      { address: market, role: AccountRole.WRITABLE },
    ]);
  }

  function claimIx(market: Address, trader: TransactionSigner) {
    return programIx("claim", {}, [
      { address: market, role: AccountRole.WRITABLE },
      {
        address: positionPda(market, trader.address),
        role: AccountRole.WRITABLE,
      },
      {
        address: trader.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: trader,
      },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ]);
  }

  before(async () => {
    svm.addProgramFromFile(PROGRAM_ID, SO_PATH);
    creator = await generateKeyPairSigner();
    traderB = await generateKeyPairSigner();
    traderC = await generateKeyPairSigner();
    keeper = await generateKeyPairSigner();
    expectSuccess(svm.airdrop(creator.address, lamports(200n * SOL)));
    for (const t of [traderB, traderC, keeper]) {
      const transfer = getTransferSolInstruction({
        source: creator,
        destination: t.address,
        amount: lamports(40n * SOL),
      });
      expectSuccess(await send([transfer as unknown as Instruction], creator));
    }
    expect(fs.existsSync(SO_PATH)).to.be.true;
  });

  // ------------------------------------------------------------------
  // Market creation & buys (Day-1 surface, kept)
  // ------------------------------------------------------------------

  it("creates market #1 with the locked PDA scheme and correct fields", async () => {
    const market = marketPda(creator.address, 1n);
    const res = await send(
      [createMarketIx(1n, QUESTION, THRESHOLD, EXPIRY_TS, creator)],
      creator
    );
    expectSuccess(res);

    const m = fetchAccount("Market", market);
    expect(m.authority.toBase58()).to.equal(creator.address);
    expect(m.market_id.toNumber()).to.equal(1);
    expect(m.question).to.equal(QUESTION);
    expect(m.threshold.toNumber()).to.equal(THRESHOLD);
    expect(m.expiry_ts.toNumber()).to.equal(Number(EXPIRY_TS));
    expect(Object.keys(m.state)[0]).to.equal("Open");
    expect(m.winning_side).to.equal(0);
    expect(m.yes_pool.toNumber()).to.equal(0);
    expect(m.no_pool.toNumber()).to.equal(0);
    expect(m.total_claimed.toNumber()).to.equal(0);
    expect(m.unclaimed_winning_stake.toNumber()).to.equal(0);
  });

  it("rejects invalid create_market params", async () => {
    expectCustomError(
      await send(
        [createMarketIx(2n, "", THRESHOLD, EXPIRY_TS, creator)],
        creator
      ),
      "EmptyQuestion",
      ERR.EmptyQuestion
    );
    expectCustomError(
      await send(
        [createMarketIx(3n, "q".repeat(201), THRESHOLD, EXPIRY_TS, creator)],
        creator
      ),
      "QuestionTooLong",
      ERR.QuestionTooLong
    );
    expectCustomError(
      await send(
        [createMarketIx(4n, QUESTION, 0, EXPIRY_TS, creator)],
        creator
      ),
      "ThresholdMustBePositive",
      ERR.ThresholdMustBePositive
    );
    expectCustomError(
      await send(
        [createMarketIx(5n, QUESTION, THRESHOLD, 0n, creator)],
        creator
      ),
      "ExpiryMustBeFuture",
      ERR.ExpiryMustBeFuture
    );
    expectCustomError(
      await send(
        [
          createMarketIx(
            6n,
            QUESTION,
            THRESHOLD,
            EXPIRY_TS,
            creator,
            new Array(32).fill(0)
          ),
        ],
        creator
      ),
      "InvalidFeedId",
      ERR.InvalidFeedId
    );
  });

  it("rejects a duplicate market id from the same authority", async () => {
    const res = await send(
      [createMarketIx(1n, QUESTION, THRESHOLD, EXPIRY_TS, creator)],
      creator
    );
    expectFailed(res, "market #1 already exists");
  });

  it("rejects invalid buys and claim/resolve before settlement", async () => {
    const market = marketPda(creator.address, 1n);
    expectCustomError(
      await send([buyIx(market, creator, 2, 1n * SOL)], creator),
      "InvalidSide",
      ERR.InvalidSide
    );
    expectCustomError(
      await send([buyIx(market, creator, 1, 0n)], creator),
      "ZeroAmount",
      ERR.ZeroAmount
    );
    // Claim before settlement (with a real position) -> MarketNotSettled.
    const scratch = marketPda(creator.address, 7n);
    expectSuccess(
      await send(
        [createMarketIx(7n, QUESTION, THRESHOLD, EXPIRY_TS + 500_000n, creator)],
        creator
      )
    );
    expectSuccess(await send([buyIx(scratch, creator, 1, SOL / 10n)], creator));
    expectCustomError(
      await send([claimIx(scratch, creator)], creator),
      "MarketNotSettled",
      ERR.MarketNotSettled
    );
  });

  // ------------------------------------------------------------------
  // Happy path: multi-agent two-sided market, Pyth resolve, dust sweep
  // ------------------------------------------------------------------

  it("happy path: 3 agents trade, Pyth resolves Yes, final claim sweeps dust to exactly 0", async () => {
    const market = marketPda(creator.address, 1n);
    const rentBefore = lamportsOf(market);

    // Yes: creator 1 SOL, traderC 2 SOL. No: traderB 1 SOL.
    // Total pool 4 SOL, winning pool 3 SOL -> floor shares are dusty:
    // creator floor = 4*1/3 = 1.333… SOL; traderC (final) sweeps the rest.
    expectSuccess(await send([buyIx(market, creator, 1, 1n * SOL)], creator));
    expectSuccess(await send([buyIx(market, traderC, 1, 2n * SOL)], traderC));
    expectSuccess(await send([buyIx(market, traderB, 0, 1n * SOL)], traderB));

    const m = fetchAccount("Market", market);
    expect(m.yes_pool.toNumber()).to.equal(Number(3n * SOL));
    expect(m.no_pool.toNumber()).to.equal(Number(1n * SOL));
    expect(lamportsOf(market) - rentBefore).to.equal(4n * SOL);

    // Resolve too early -> rejected.
    const earlyPyth = await installPyth(
      pythUpdateData({
        feedId: FEED_SOL_USD,
        price: PRICE_ABOVE,
        conf: 1_000_000n,
        publishTime: 50n,
        full: true,
      })
    );
    expectCustomError(
      await send([resolveIx(market, earlyPyth)], keeper),
      "NotExpiredYet",
      ERR.NotExpiredYet
    );

    // Warp past expiry; buys now rejected.
    warpTo(EXPIRY_TS + 10n);
    expectCustomError(
      await send([buyIx(market, creator, 1, 1n * SOL)], creator),
      "MarketExpired",
      ERR.MarketExpired
    );

    // Fresh Pyth print $210 >= $200 threshold -> Yes wins. Keeper cranks.
    const pyth = await installPyth(
      pythUpdateData({
        feedId: FEED_SOL_USD,
        price: PRICE_ABOVE,
        conf: 1_000_000n, // $0.01 conf — well within 1%
        publishTime: EXPIRY_TS + 5n,
        full: true,
      })
    );
    expectSuccess(await send([resolveIx(market, pyth)], keeper));

    const settled = fetchAccount("Market", market);
    expect(Object.keys(settled.state)[0]).to.equal("Resolved");
    expect(settled.winning_side).to.equal(2); // WINNER_YES
    expect(settled.unclaimed_winning_stake.toNumber()).to.equal(
      Number(3n * SOL)
    );

    // Loser claim rejected.
    expectCustomError(
      await send([claimIx(market, traderB)], traderB),
      "NothingToClaim",
      ERR.NothingToClaim
    );

    // First winner claims the floor share.
    const creatorBefore = lamportsOf(creator.address);
    expectSuccess(await send([claimIx(market, creator)], creator));
    const floorShare = (4n * SOL * 1n) / 3n; // 1_333_333_333
    expect(lamportsOf(creator.address) - creatorBefore).to.equal(floorShare - FEE);

    // Final winner sweeps the residual (incl. all rounding dust).
    const cBefore = lamportsOf(traderC.address);
    expectSuccess(await send([claimIx(market, traderC)], traderC));
    expect(lamportsOf(traderC.address) - cBefore).to.equal(
      4n * SOL - floorShare - FEE
    );

    // Invariant: pool obligation exactly 0 — market keeps only its rent.
    expect(lamportsOf(market)).to.equal(rentBefore);
    const done = fetchAccount("Market", market);
    expect(done.total_claimed.toNumber()).to.equal(Number(4n * SOL));
    expect(done.unclaimed_winning_stake.toNumber()).to.equal(0);

    // Double-claim rejected.
    expectCustomError(
      await send([claimIx(market, creator)], creator),
      "AlreadyClaimed",
      ERR.AlreadyClaimed
    );
  });

  it("resolves No when the Pyth price is below the threshold", async () => {
    const market = marketPda(creator.address, 10n);
    expectSuccess(
      await send(
        [createMarketIx(10n, QUESTION, THRESHOLD, EXPIRY_TS + 20_000n, creator)],
        creator
      )
    );
    expectSuccess(await send([buyIx(market, creator, 1, 1n * SOL)], creator));
    expectSuccess(await send([buyIx(market, traderB, 0, 3n * SOL)], traderB));

    warpTo(EXPIRY_TS + 20_005n);
    const pyth = await installPyth(
      pythUpdateData({
        feedId: FEED_SOL_USD,
        price: PRICE_BELOW,
        conf: 1_000_000n,
        publishTime: EXPIRY_TS + 20_000n,
        full: true,
      })
    );
    expectSuccess(await send([resolveIx(market, pyth)], keeper));
    const m = fetchAccount("Market", market);
    expect(m.winning_side).to.equal(1); // WINNER_NO

    // Sole No winner sweeps the whole 4 SOL pool.
    const bBefore = lamportsOf(traderB.address);
    expectSuccess(await send([claimIx(market, traderB)], traderB));
    expect(lamportsOf(traderB.address) - bBefore).to.equal(4n * SOL - FEE);
  });

  // ------------------------------------------------------------------
  // Adversarial Pyth validation
  // ------------------------------------------------------------------

  it("rejects forged/stale/wide Pyth updates (adversarial oracle suite)", async () => {
    const market = marketPda(creator.address, 11n);
    const expiry = EXPIRY_TS + 40_000n;
    expectSuccess(
      await send(
        [createMarketIx(11n, QUESTION, THRESHOLD, expiry, creator)],
        creator
      )
    );
    expectSuccess(await send([buyIx(market, creator, 1, 1n * SOL)], creator));
    expectSuccess(await send([buyIx(market, traderB, 0, 1n * SOL)], traderB));
    warpTo(expiry + 10n);
    const fresh = expiry + 5n;

    const cases: {
      name: string;
      code: number;
      data: Uint8Array;
      owner?: Address;
    }[] = [
      {
        name: "FeedIdMismatch",
        code: ERR.FeedIdMismatch,
        data: pythUpdateData({
          feedId: FEED_OTHER,
          price: PRICE_ABOVE,
          conf: 1_000_000n,
          publishTime: fresh,
          full: true,
        }),
      },
      {
        name: "StalePrice",
        code: ERR.StalePrice,
        data: pythUpdateData({
          feedId: FEED_SOL_USD,
          price: PRICE_ABOVE,
          conf: 1_000_000n,
          publishTime: expiry - 1_000n, // ~1000 s old at resolve time
          full: true,
        }),
      },
      {
        name: "ConfidenceTooWide",
        code: ERR.ConfidenceTooWide,
        data: pythUpdateData({
          feedId: FEED_SOL_USD,
          price: PRICE_ABOVE,
          conf: PRICE_ABOVE / 20n, // 5% of price >> 1% bound
          publishTime: fresh,
          full: true,
        }),
      },
      {
        name: "PriceNotFullyVerified",
        code: ERR.PriceNotFullyVerified,
        data: pythUpdateData({
          feedId: FEED_SOL_USD,
          price: PRICE_ABOVE,
          conf: 1_000_000n,
          publishTime: fresh,
          full: false,
        }),
      },
      {
        name: "InvalidPrice",
        code: ERR.InvalidPrice,
        data: pythUpdateData({
          feedId: FEED_SOL_USD,
          price: -5n,
          conf: 1n,
          publishTime: fresh,
          full: true,
        }),
      },
      {
        name: "PriceFeedNotReady",
        code: ERR.PriceFeedNotReady,
        data: pythUpdateData({
          feedId: FEED_SOL_USD,
          price: PRICE_ABOVE,
          conf: 1_000_000n,
          publishTime: fresh,
          full: true,
        }),
        owner: SYSTEM_PROGRAM, // not owned by the Pyth receiver
      },
    ];

    for (const c of cases) {
      const acct = await installPyth(c.data, c.owner);
      expectCustomError(
        await send([resolveIx(market, acct)], keeper),
        c.name,
        c.code
      );
      // Failed resolve must leave the market Open.
      const m = fetchAccount("Market", market);
      expect(Object.keys(m.state)[0]).to.equal("Open");
    }

    // And a genuine update still resolves afterwards.
    const good = await installPyth(
      pythUpdateData({
        feedId: FEED_SOL_USD,
        price: PRICE_ABOVE,
        conf: 1_000_000n,
        publishTime: fresh,
        full: true,
      })
    );
    expectSuccess(await send([resolveIx(market, good)], keeper));
    const m = fetchAccount("Market", market);
    expect(Object.keys(m.state)[0]).to.equal("Resolved");
  });

  // ------------------------------------------------------------------
  // One-sided refund (no oracle needed)
  // ------------------------------------------------------------------

  it("one-sided market refunds 100% via resolve without any oracle", async () => {
    const market = marketPda(creator.address, 12n);
    const expiry = EXPIRY_TS + 60_000n;
    expectSuccess(
      await send(
        [createMarketIx(12n, QUESTION, THRESHOLD, expiry, creator)],
        creator
      )
    );
    expectSuccess(await send([buyIx(market, creator, 1, 2n * SOL)], creator));
    expectSuccess(await send([buyIx(market, traderC, 1, 1n * SOL)], traderC));

    warpTo(expiry + 1n);
    // Pass a junk account as the price update — resolve must not touch it.
    const junk = (await generateKeyPairSigner()).address;
    expectSuccess(await send([resolveIx(market, junk)], keeper));
    const m = fetchAccount("Market", market);
    expect(Object.keys(m.state)[0]).to.equal("Refunded");

    const aBefore = lamportsOf(creator.address);
    expectSuccess(await send([claimIx(market, creator)], creator));
    expect(lamportsOf(creator.address) - aBefore).to.equal(2n * SOL - FEE);
    const cBefore = lamportsOf(traderC.address);
    expectSuccess(await send([claimIx(market, traderC)], traderC));
    expect(lamportsOf(traderC.address) - cBefore).to.equal(1n * SOL - FEE);
  });

  // ------------------------------------------------------------------
  // Stale-oracle grace-period refund (permissionless)
  // ------------------------------------------------------------------

  it("stale-oracle grace refund: blocked inside grace, then 100% back for everyone", async () => {
    const market = marketPda(creator.address, 13n);
    const expiry = EXPIRY_TS + 80_000n;
    expectSuccess(
      await send(
        [createMarketIx(13n, QUESTION, THRESHOLD, expiry, creator)],
        creator
      )
    );
    expectSuccess(await send([buyIx(market, creator, 1, 1n * SOL)], creator));
    expectSuccess(await send([buyIx(market, traderB, 0, 2n * SOL)], traderB));

    // Inside the grace period the refund path stays closed.
    warpTo(expiry + GRACE / 2n);
    expectCustomError(
      await send([refundStaleIx(market)], keeper),
      "GracePeriodNotElapsed",
      ERR.GracePeriodNotElapsed
    );

    // Past expiry + grace: anyone (keeper, no stake) can force the refund.
    warpTo(expiry + GRACE + 1n);
    expectSuccess(await send([refundStaleIx(market)], keeper));
    const m = fetchAccount("Market", market);
    expect(Object.keys(m.state)[0]).to.equal("Refunded");

    // Both sides recover 100% of principal, no fee.
    const aBefore = lamportsOf(creator.address);
    expectSuccess(await send([claimIx(market, creator)], creator));
    expect(lamportsOf(creator.address) - aBefore).to.equal(1n * SOL - FEE);
    const bBefore = lamportsOf(traderB.address);
    expectSuccess(await send([claimIx(market, traderB)], traderB));
    expect(lamportsOf(traderB.address) - bBefore).to.equal(2n * SOL - FEE);

    // A settled market cannot be refund-resolved again.
    expectCustomError(
      await send([refundStaleIx(market)], keeper),
      "AlreadySettled",
      ERR.AlreadySettled
    );
  });
});
