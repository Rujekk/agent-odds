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
import * as fs from "fs";
import { fileURLToPath } from "url";

// LiteSVM suite: executes the canonical Anchor-built program
// (target/deploy/agent_odds.so) in the LiteSVM in-process VM.
// Pattern follows dev3pack/agentboard's tests/agentboard.litesvm.ts:
// solana-test-validator panics in this sandbox (io_uring assertion) and
// solana-bankrun's bundled runtime rejects the modern ELF.
const idl = JSON.parse(
  fs.readFileSync(
    new URL("../target/idl/agent_odds.json", import.meta.url),
    "utf8"
  )
);

const PROGRAM_ID_STR = "Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE";
const PROGRAM_ID = address(PROGRAM_ID_STR);
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const SO_PATH = fileURLToPath(
  new URL("../target/deploy/agent_odds.so", import.meta.url)
);
const SOL = 1_000_000_000n;
// LiteSVM boots with unixTimestamp = 0, so expiries are small offsets.
const EXPIRY_TS = 100_000n;

const FEED_SOL_USD = Array.from({ length: 32 }, (_, i) => i); // placeholder feed id
const QUESTION = "Will SOL/USD close above $200 at expiry?";
const THRESHOLD = 20_000_000_000; // $200 at expo -8, feed-native units

// Anchor custom error codes, in declaration order in lib.rs.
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
};

describe("agent-odds (litesvm)", () => {
  const svm = new LiteSVM();
  const ixCoder = new BorshInstructionCoder(idl);
  const accountsCoder = new BorshAccountsCoder(idl);

  let creator: TransactionSigner; // market authority / first trader
  let traderB: TransactionSigner;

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
      `expected custom error ${code} (${codeName}); err=${errStr} logs=${logs.slice(0, 300)}`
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

  function createMarketIx(
    marketId: bigint,
    question: string,
    threshold: number,
    expiryTs: bigint,
    authority: TransactionSigner
  ) {
    return programIx(
      "create_market",
      {
        // BorshInstructionCoder reads the IDL's exact (snake_case) names.
        market_id: new BN(marketId.toString()),
        question,
        pyth_feed_id: FEED_SOL_USD,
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

  before(async () => {
    svm.addProgramFromFile(PROGRAM_ID, SO_PATH);
    creator = await generateKeyPairSigner();
    traderB = await generateKeyPairSigner();
    expectSuccess(svm.airdrop(creator.address, lamports(10n * SOL)));
    const transfer = getTransferSolInstruction({
      source: creator,
      destination: traderB.address,
      amount: lamports(5n * SOL),
    });
    expectSuccess(await send([transfer as unknown as Instruction], creator));
    expect(fs.existsSync(SO_PATH)).to.be.true;
  });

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
    expect(m.bump).to.be.a("number");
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
        [createMarketIx(5n, QUESTION, -5, EXPIRY_TS, creator)],
        creator
      ),
      "ThresholdMustBePositive",
      ERR.ThresholdMustBePositive
    );
    // Expiry in the past (clock is at 0, so expiry 0 is not in the future).
    expectCustomError(
      await send([createMarketIx(6n, QUESTION, THRESHOLD, 0n, creator)], creator),
      "ExpiryMustBeFuture",
      ERR.ExpiryMustBeFuture
    );
  });

  it("rejects a duplicate market id from the same authority", async () => {
    const res = await send(
      [createMarketIx(1n, QUESTION, THRESHOLD, EXPIRY_TS, creator)],
      creator
    );
    expectFailed(res, "market #1 already exists");
  });

  it("buys both sides; pools and positions accumulate", async () => {
    const market = marketPda(creator.address, 1n);
    const lamportsBefore = lamportsOf(market);

    expectSuccess(
      await send([buyIx(market, creator, 1, 1n * SOL)], creator)
    );
    expectSuccess(
      await send([buyIx(market, traderB, 0, 2n * SOL)], traderB)
    );
    // Repeat buy on the same side accumulates on the same position.
    expectSuccess(
      await send([buyIx(market, creator, 1, SOL / 2n)], creator)
    );

    const m = fetchAccount("Market", market);
    expect(m.yes_pool.toNumber()).to.equal(Number((3n * SOL) / 2n));
    expect(m.no_pool.toNumber()).to.equal(Number(2n * SOL));

    const posA = fetchAccount(
      "Position",
      positionPda(market, creator.address)
    );
    expect(posA.yes_stake.toNumber()).to.equal(Number((3n * SOL) / 2n));
    expect(posA.no_stake.toNumber()).to.equal(0);
    expect(posA.claimed).to.equal(false);

    const posB = fetchAccount(
      "Position",
      positionPda(market, traderB.address)
    );
    expect(posB.yes_stake.toNumber()).to.equal(0);
    expect(posB.no_stake.toNumber()).to.equal(Number(2n * SOL));

    // Pool accounting invariant: market lamports grew by exactly the buys.
    expect(lamportsOf(market) - lamportsBefore).to.equal((7n * SOL) / 2n);
    // Total pool == sum of all stakes.
    expect(m.yes_pool.toNumber() + m.no_pool.toNumber()).to.equal(
      posA.yes_stake.toNumber() +
        posA.no_stake.toNumber() +
        posB.yes_stake.toNumber() +
        posB.no_stake.toNumber()
    );
  });

  it("rejects invalid buys", async () => {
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
  });

  it("rejects resolve before expiry and claim before settlement", async () => {
    const market = marketPda(creator.address, 1n);
    const dummyPrice = (await generateKeyPairSigner()).address;
    expectCustomError(
      await send(
        [
          programIx("resolve", {}, [
            { address: market, role: AccountRole.WRITABLE },
            { address: dummyPrice, role: AccountRole.READONLY },
          ]),
        ],
        creator
      ),
      "NotExpiredYet",
      ERR.NotExpiredYet
    );

    expectCustomError(
      await send(
        [
          programIx("claim", {}, [
            { address: market, role: AccountRole.WRITABLE },
            {
              address: positionPda(market, creator.address),
              role: AccountRole.WRITABLE,
            },
            {
              address: creator.address,
              role: AccountRole.WRITABLE_SIGNER,
              signer: creator,
            },
            { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
          ]),
        ],
        creator
      ),
      "MarketNotSettled",
      ERR.MarketNotSettled
    );
  });

  it("rejects buys after expiry; resolve then reports the Day-2 stub", async () => {
    const market = marketPda(creator.address, 1n);
    warpTo(EXPIRY_TS + 1n);

    expectCustomError(
      await send([buyIx(market, creator, 1, 1n * SOL)], creator),
      "MarketExpired",
      ERR.MarketExpired
    );

    // Guards pass (open + expired) but the Pyth read is the Day-2 stub.
    const dummyPrice = (await generateKeyPairSigner()).address;
    expectCustomError(
      await send(
        [
          programIx("resolve", {}, [
            { address: market, role: AccountRole.WRITABLE },
            { address: dummyPrice, role: AccountRole.READONLY },
          ]),
        ],
        creator
      ),
      "PriceFeedNotReady",
      ERR.PriceFeedNotReady
    );

    // Market must still be Open (failed resolve changed nothing).
    const m = fetchAccount("Market", market);
    expect(Object.keys(m.state)[0]).to.equal("Open");
    expect(m.yes_pool.toNumber()).to.equal(Number((3n * SOL) / 2n));
    expect(m.no_pool.toNumber()).to.equal(Number(2n * SOL));
  });
});
