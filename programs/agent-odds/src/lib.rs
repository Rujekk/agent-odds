//! AgentOdds — binary prediction markets for AI agents (parimutuel, devnet).
//!
//! Design (locked, see PLAN.md / README.md):
//! * ONE market type (binary, price-threshold), ONE collateral (SOL),
//!   parimutuel pools — no order book, no leverage, **zero protocol fee**.
//! * PDA scheme is FIXED — Market: ["market", authority, market_id:u64 LE];
//!   Position: ["position", market, trader]. Every instruction re-verifies
//!   the market PDA against its own fields (defense in depth on top of
//!   Anchor's owner/discriminator checks).
//! * Payout math in u128 with round-down rounding. Because there is no
//!   protocol fee, rounding dust is NOT skimmed: `Market::total_claimed`
//!   tracks every lamport paid out and the FINAL winner claim sweeps the
//!   residual dust (`total_pool - total_claimed`), so after all winners
//!   claim, the market's pool obligation is exactly 0 — the account keeps
//!   only its rent-exempt balance.
//! * Settlement: `resolve` reads a Pyth PriceUpdateV2 account — the
//!   account must be owned by the Pyth receiver program, carry the
//!   genuine PriceUpdateV2 discriminator, be fully verified,
//!   feed-id-identical to `market.pyth_feed_id`, no older than
//!   `MAX_PRICE_AGE_SECS`, and its confidence interval must be within
//!   `MAX_CONF_BPS` of the price. Every failure is fail-closed. (The
//!   account layout is mirrored from `pyth-solana-receiver-sdk` 1.0.0 —
//!   see the `pyth` module for why the SDK is not linked directly.)
//! * Refund guarantees (permissionless, 100% of principal, no fee):
//!   - one-sided market (either pool == 0 at/after expiry): `resolve`
//!     settles it as `Refunded` WITHOUT needing an oracle at all;
//!   - stale-oracle: if no valid resolution happened by
//!     `expiry_ts + GRACE_PERIOD_SECS`, anyone may call `refund_stale`
//!     to settle the market as `Refunded`.

use anchor_lang::prelude::*;
use anchor_lang::system_program;

declare_id!("Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Max question length in bytes (Anchor `String` = 4-byte len prefix + bytes).
pub const MAX_QUESTION_LEN: usize = 200;
/// PDA seeds.
pub const MARKET_SEED: &[u8] = b"market";
pub const POSITION_SEED: &[u8] = b"position";
/// Sides: 0 = No, 1 = Yes.
pub const SIDE_NO: u8 = 0;
pub const SIDE_YES: u8 = 1;
/// `Market.winning_side` encoding: 0 = none/not resolved, 1 = No won, 2 = Yes won.
pub const WINNER_NONE: u8 = 0;
pub const WINNER_NO: u8 = 1;
pub const WINNER_YES: u8 = 2;
/// Max age (seconds) of a Pyth price update accepted at resolve time.
pub const MAX_PRICE_AGE_SECS: i64 = 60;
/// Max Pyth confidence width, in basis points of the price itself:
/// a price update is rejected when `conf * 10_000 > price * MAX_CONF_BPS`
/// (100 bps = the confidence interval may not exceed 1% of the price).
pub const MAX_CONF_BPS: u64 = 100;
/// Grace period after expiry during which a valid Pyth resolution is
/// still expected; past `expiry_ts + GRACE_PERIOD_SECS` anyone may force
/// the stale-oracle refund path via `refund_stale`.
pub const GRACE_PERIOD_SECS: i64 = 3600;
/// `MarketRefunded.reason` encodings.
pub const REFUND_ONE_SIDED: u8 = 0;
pub const REFUND_STALE_ORACLE: u8 = 1;

// ---------------------------------------------------------------------------
// Parimutuel payout math (shared, pure, unit-tested)
// ---------------------------------------------------------------------------

pub mod math {
    /// Winner payout, round-down.
    ///
    /// payout = total_pool * stake / winning_pool, computed in u128 so
    /// u64 pools can never overflow. Returns 0 when `winning_pool == 0`
    /// or `stake == 0` — callers must route a zero winning pool through
    /// the refund path, never through this function.
    ///
    /// NOTE: this is the per-claim floor share. The final winner claim
    /// does not use it — it sweeps `total_pool - total_claimed` so the
    /// accumulated rounding dust goes to the last winner and the pool
    /// obligation ends at exactly 0 (zero-fee design; see crate docs).
    pub fn winner_payout(total_pool: u64, winning_pool: u64, stake: u64) -> u64 {
        if winning_pool == 0 || stake == 0 {
            return 0;
        }
        ((total_pool as u128 * stake as u128) / winning_pool as u128) as u64
    }

    /// Implied odds in basis points (0..=10_000), round-down.
    /// Returns (yes_bps, no_bps); (5000, 5000) when both pools are empty.
    pub fn implied_odds_bps(yes_pool: u64, no_pool: u64) -> (u64, u64) {
        let total = yes_pool as u128 + no_pool as u128;
        if total == 0 {
            return (5000, 5000);
        }
        let yes_bps = (yes_pool as u128 * 10_000 / total) as u64;
        (yes_bps, 10_000 - yes_bps)
    }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum MarketState {
    Open,
    Resolved,
    Refunded,
}

#[account]
pub struct Market {
    pub authority: Pubkey,
    pub market_id: u64,
    pub question: String,
    /// Pyth feed id (32 bytes) for the price this market settles on.
    pub pyth_feed_id: [u8; 32],
    /// Threshold in the feed's native price units (e.g. SOL/USD feed with
    /// expo -8: threshold 200_00000000 means "price >= $200"). The Pyth
    /// price is compared in the same native units — no rescaling.
    pub threshold: i64,
    pub expiry_ts: i64,
    pub state: MarketState,
    /// Winner encoding (WINNER_NONE / WINNER_NO / WINNER_YES).
    /// Meaningful only when Resolved.
    pub winning_side: u8,
    /// Lamports held in this market account, split by side.
    pub yes_pool: u64,
    pub no_pool: u64,
    /// Lamports already paid out by `claim` (winner payouts + refunds).
    pub total_claimed: u64,
    /// Winning-side stake not yet claimed (Resolved markets only).
    /// When a claim's winning stake equals this value, that claim is the
    /// final one and sweeps the rounding dust (see crate docs).
    pub unclaimed_winning_stake: u64,
    pub bump: u8,
}

impl Market {
    // 8 disc + 32 authority + 8 market_id + (4 + 200) question
    //   + 32 feed + 8 threshold + 8 expiry + 1 state + 1 winning_side
    //   + 8 yes_pool + 8 no_pool + 8 total_claimed
    //   + 8 unclaimed_winning_stake + 1 bump = 335
    pub const SPACE: usize = 335;

    pub fn total_pool(&self) -> u64 {
        self.yes_pool.saturating_add(self.no_pool)
    }
}

#[account]
pub struct Position {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub yes_stake: u64,
    pub no_stake: u64,
    pub claimed: bool,
    pub bump: u8,
}

impl Position {
    // 8 disc + 32 market + 32 trader + 8 yes + 8 no + 1 claimed + 1 bump = 90
    pub const SPACE: usize = 90;

    pub fn total_stake(&self) -> u64 {
        self.yes_stake.saturating_add(self.no_stake)
    }
}

// ---------------------------------------------------------------------------
// Errors (codes 6000+; order is append-only — clients map codes by index)
// ---------------------------------------------------------------------------

#[error_code]
pub enum AgentOddsError {
    #[msg("Question must not be empty")]
    EmptyQuestion,
    #[msg("Question exceeds 200 bytes")]
    QuestionTooLong,
    #[msg("Threshold must be positive")]
    ThresholdMustBePositive,
    #[msg("Expiry must be in the future")]
    ExpiryMustBeFuture,
    #[msg("Market is not open")]
    MarketNotOpen,
    #[msg("Market has expired")]
    MarketExpired,
    #[msg("Side must be 0 (No) or 1 (Yes)")]
    InvalidSide,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Market has not expired yet")]
    NotExpiredYet,
    #[msg("Market is already settled")]
    AlreadySettled,
    #[msg("Pyth price update could not be verified")]
    PriceFeedNotReady,
    #[msg("Pyth price is stale")]
    StalePrice,
    #[msg("Market is not settled yet")]
    MarketNotSettled,
    #[msg("Position has already been claimed")]
    AlreadyClaimed,
    #[msg("Position holds no stake on the winning side")]
    NothingToClaim,
    #[msg("Arithmetic overflow")]
    ArithmeticOverflow,
    #[msg("Pyth price update feed id does not match the market feed id")]
    FeedIdMismatch,
    #[msg("Pyth price update is not fully verified")]
    PriceNotFullyVerified,
    #[msg("Pyth confidence interval is too wide relative to the price")]
    ConfidenceTooWide,
    #[msg("Pyth price must be positive")]
    InvalidPrice,
    #[msg("Grace period after expiry has not elapsed yet")]
    GracePeriodNotElapsed,
    #[msg("Market account is not the canonical market PDA")]
    InvalidMarketPda,
    #[msg("Position account is not the canonical position PDA")]
    InvalidPositionPda,
    #[msg("Pyth feed id must not be all zero")]
    InvalidFeedId,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub market_id: u64,
    pub question: String,
    pub pyth_feed_id: [u8; 32],
    pub threshold: i64,
    pub expiry_ts: i64,
}

#[event]
pub struct BetPlaced {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub side: u8,
    pub amount: u64,
    pub yes_pool: u64,
    pub no_pool: u64,
}

#[event]
pub struct MarketResolved {
    pub market: Pubkey,
    pub winning_side: u8,
    /// Pyth price (feed-native units) that settled the market.
    pub price: i64,
    pub threshold: i64,
    pub total_pool: u64,
}

#[event]
pub struct MarketRefunded {
    pub market: Pubkey,
    /// REFUND_ONE_SIDED or REFUND_STALE_ORACLE.
    pub reason: u8,
    pub total_pool: u64,
}

#[event]
pub struct PayoutClaimed {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub payout: u64,
    /// True when the payout is a full-stake refund (Refunded market).
    pub refund: bool,
}

// ---------------------------------------------------------------------------
// PDA verification helpers (defense in depth)
// ---------------------------------------------------------------------------

/// Re-derive the canonical market PDA from the account's own fields and
/// require an exact match — a Market-typed account that is not the
/// canonical PDA for its (authority, market_id) is rejected everywhere.
fn verify_market_pda(market: &Account<Market>) -> Result<()> {
    let id_bytes = market.market_id.to_le_bytes();
    let (expected, bump) = Pubkey::find_program_address(
        &[MARKET_SEED, market.authority.as_ref(), &id_bytes],
        &crate::ID,
    );
    require!(
        expected == market.key() && bump == market.bump,
        AgentOddsError::InvalidMarketPda
    );
    Ok(())
}

/// Same for positions: canonical PDA of (market, trader).
fn verify_position_pda(
    position: &Account<Position>,
    market_key: &Pubkey,
    trader_key: &Pubkey,
) -> Result<()> {
    let (expected, bump) = Pubkey::find_program_address(
        &[POSITION_SEED, market_key.as_ref(), trader_key.as_ref()],
        &crate::ID,
    );
    require!(
        expected == position.key() && bump == position.bump,
        AgentOddsError::InvalidPositionPda
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

#[program]
pub mod agent_odds {
    use super::*;

    /// Create a binary prediction market. The market account itself holds
    /// all staked lamports (pools are tracked in `yes_pool` / `no_pool`).
    pub fn create_market(
        ctx: Context<CreateMarket>,
        market_id: u64,
        question: String,
        pyth_feed_id: [u8; 32],
        threshold: i64,
        expiry_ts: i64,
    ) -> Result<()> {
        require!(!question.is_empty(), AgentOddsError::EmptyQuestion);
        require!(
            question.len() <= MAX_QUESTION_LEN,
            AgentOddsError::QuestionTooLong
        );
        require!(threshold > 0, AgentOddsError::ThresholdMustBePositive);
        require!(
            pyth_feed_id != [0u8; 32],
            AgentOddsError::InvalidFeedId
        );
        let now = Clock::get()?.unix_timestamp;
        require!(expiry_ts > now, AgentOddsError::ExpiryMustBeFuture);

        let market = &mut ctx.accounts.market;
        market.authority = ctx.accounts.authority.key();
        market.market_id = market_id;
        market.question = question.clone();
        market.pyth_feed_id = pyth_feed_id;
        market.threshold = threshold;
        market.expiry_ts = expiry_ts;
        market.state = MarketState::Open;
        market.winning_side = 0;
        market.yes_pool = 0;
        market.no_pool = 0;
        market.total_claimed = 0;
        market.unclaimed_winning_stake = 0;
        market.bump = ctx.bumps.market;

        emit!(MarketCreated {
            market: market.key(),
            authority: market.authority,
            market_id,
            question,
            pyth_feed_id,
            threshold,
            expiry_ts,
        });
        Ok(())
    }

    /// Buy into one side of an open market. Lamports move from the trader
    /// into the market account; repeat buys accumulate on the same position.
    pub fn buy(ctx: Context<Buy>, side: u8, amount: u64) -> Result<()> {
        require!(
            side == SIDE_NO || side == SIDE_YES,
            AgentOddsError::InvalidSide
        );
        require!(amount > 0, AgentOddsError::ZeroAmount);
        verify_market_pda(&ctx.accounts.market)?;

        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Open,
            AgentOddsError::MarketNotOpen
        );
        let now = Clock::get()?.unix_timestamp;
        require!(now < market.expiry_ts, AgentOddsError::MarketExpired);

        // Effects on state before the external call (CEI).
        if side == SIDE_YES {
            market.yes_pool = market
                .yes_pool
                .checked_add(amount)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
        } else {
            market.no_pool = market
                .no_pool
                .checked_add(amount)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
        }
        let position = &mut ctx.accounts.position;
        if position.trader == Pubkey::default() {
            position.market = market.key();
            position.trader = ctx.accounts.trader.key();
            position.bump = ctx.bumps.position;
        }
        if side == SIDE_YES {
            position.yes_stake = position
                .yes_stake
                .checked_add(amount)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
        } else {
            position.no_stake = position
                .no_stake
                .checked_add(amount)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
        }

        // Interaction: move the stake into the market account.
        // (AccountInfo is reborrowed through `market` — calling
        // `ctx.accounts.market.to_account_info()` here would conflict
        // with the mutable borrow above.)
        let market_info = market.to_account_info();
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.trader.to_account_info(),
                    to: market_info,
                },
            ),
            amount,
        )?;

        emit!(BetPlaced {
            market: market.key(),
            trader: ctx.accounts.trader.key(),
            side,
            amount,
            yes_pool: market.yes_pool,
            no_pool: market.no_pool,
        });
        Ok(())
    }

    /// Resolve a market after expiry — permissionless (anyone may crank).
    ///
    /// One-sided markets (either pool == 0) settle as `Refunded` without
    /// touching the oracle: there is no winner to determine and every
    /// stake is refundable in full. Otherwise the Pyth price decides:
    /// `price >= threshold` → Yes wins, else No wins.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        verify_market_pda(&ctx.accounts.market)?;
        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Open,
            AgentOddsError::AlreadySettled
        );
        let now = Clock::get()?.unix_timestamp;
        require!(now >= market.expiry_ts, AgentOddsError::NotExpiredYet);

        if market.yes_pool == 0 || market.no_pool == 0 {
            market.state = MarketState::Refunded;
            market.winning_side = WINNER_NONE;
            emit!(MarketRefunded {
                market: market.key(),
                reason: REFUND_ONE_SIDED,
                total_pool: market.total_pool(),
            });
            return Ok(());
        }

        let price = read_pyth_price(&ctx.accounts.price_update, market)?;
        let yes_wins = price >= market.threshold;

        market.state = MarketState::Resolved;
        market.winning_side = if yes_wins { WINNER_YES } else { WINNER_NO };
        market.unclaimed_winning_stake = if yes_wins {
            market.yes_pool
        } else {
            market.no_pool
        };

        emit!(MarketResolved {
            market: market.key(),
            winning_side: market.winning_side,
            price,
            threshold: market.threshold,
            total_pool: market.total_pool(),
        });
        Ok(())
    }

    /// Stale-oracle refund — permissionless. If a market is still `Open`
    /// at `expiry_ts + GRACE_PERIOD_SECS` (no valid Pyth resolution was
    /// cranked in time), anyone may settle it as `Refunded`; every
    /// participant then claims 100% of their stake back via `claim`.
    pub fn refund_stale(ctx: Context<RefundStale>) -> Result<()> {
        verify_market_pda(&ctx.accounts.market)?;
        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Open,
            AgentOddsError::AlreadySettled
        );
        let now = Clock::get()?.unix_timestamp;
        require!(
            now > market
                .expiry_ts
                .checked_add(GRACE_PERIOD_SECS)
                .ok_or(AgentOddsError::ArithmeticOverflow)?,
            AgentOddsError::GracePeriodNotElapsed
        );

        market.state = MarketState::Refunded;
        market.winning_side = WINNER_NONE;

        emit!(MarketRefunded {
            market: market.key(),
            reason: REFUND_STALE_ORACLE,
            total_pool: market.total_pool(),
        });
        Ok(())
    }

    /// Claim a settled market position — once per position.
    ///
    /// * `Refunded` market: full refund of the position's total stake.
    /// * `Resolved` market: winners get
    ///   `total_pool * winning_stake / winning_pool` (u128, round-down);
    ///   the FINAL winner claim instead sweeps
    ///   `total_pool - total_claimed`, collecting the accumulated
    ///   rounding dust so the pool obligation ends at exactly 0
    ///   (zero protocol fee — dust goes to the last winner, never to
    ///   the protocol). Losers get `NothingToClaim`.
    /// The `claimed` flag is set before the payout (CEI); the payout
    /// itself moves lamports by direct accounting on the program-owned
    /// market account (a System transfer out of a data-carrying,
    /// program-owned account would be invalid).
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        verify_market_pda(&ctx.accounts.market)?;
        let market_key = ctx.accounts.market.key();
        let trader_key = ctx.accounts.trader.key();
        verify_position_pda(&ctx.accounts.position, &market_key, &trader_key)?;

        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Resolved
                || market.state == MarketState::Refunded,
            AgentOddsError::MarketNotSettled
        );
        let position = &mut ctx.accounts.position;
        require!(!position.claimed, AgentOddsError::AlreadyClaimed);

        let refund = market.state == MarketState::Refunded;
        let payout = if refund {
            position.total_stake()
        } else {
            let (winning_pool, winning_stake) = if market.winning_side == WINNER_YES {
                (market.yes_pool, position.yes_stake)
            } else {
                (market.no_pool, position.no_stake)
            };
            require!(winning_stake > 0, AgentOddsError::NothingToClaim);
            let payout = if winning_stake == market.unclaimed_winning_stake {
                // Final winner claim: sweep the residual pool (incl. dust).
                market
                    .total_pool()
                    .checked_sub(market.total_claimed)
                    .ok_or(AgentOddsError::ArithmeticOverflow)?
            } else {
                math::winner_payout(market.total_pool(), winning_pool, winning_stake)
            };
            market.unclaimed_winning_stake = market
                .unclaimed_winning_stake
                .checked_sub(winning_stake)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
            payout
        };

        // Effects before interaction.
        position.claimed = true;
        market.total_claimed = market
            .total_claimed
            .checked_add(payout)
            .ok_or(AgentOddsError::ArithmeticOverflow)?;

        if payout > 0 {
            // The market account is owned by THIS program and carries
            // data, so a System-program transfer out of it is invalid
            // ("from must not carry data"). Program-owned lamports move
            // by direct lamport accounting — the canonical vault pattern;
            // no signer seeds are needed because the program owns the
            // account. (Caught by the LiteSVM suite: the Day-1 CPI
            // version could never have paid out.)
            let market_info = market.to_account_info();
            let trader_info = ctx.accounts.trader.to_account_info();
            **market_info.try_borrow_mut_lamports()? = market_info
                .lamports()
                .checked_sub(payout)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
            **trader_info.try_borrow_mut_lamports()? = trader_info
                .lamports()
                .checked_add(payout)
                .ok_or(AgentOddsError::ArithmeticOverflow)?;
        }

        emit!(PayoutClaimed {
            market: market.key(),
            trader: ctx.accounts.trader.key(),
            payout,
            refund,
        });
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CreateMarket<'info> {
    #[account(
        init,
        payer = authority,
        space = Market::SPACE,
        seeds = [MARKET_SEED, authority.key().as_ref(), &market_id.to_le_bytes()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Buy<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = trader,
        space = Position::SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), trader.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub trader: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    /// Pyth PriceUpdateV2 account. Deliberately `UncheckedAccount`:
    /// `read_pyth_price` validates it manually and fail-closed —
    /// owner == Pyth Solana Receiver program, PriceUpdateV2
    /// discriminator, full verification level, feed-id match,
    /// freshness, and confidence width (see the `pyth` module for why
    /// the receiver SDK's account type is mirrored, not linked).
    /// CHECK: fully validated in `read_pyth_price` before any use.
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RefundStale<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        has_one = market,
        has_one = trader,
        seeds = [POSITION_SEED, market.key().as_ref(), trader.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub trader: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// ---------------------------------------------------------------------------
// Pyth PriceUpdateV2 layout (mirrored from pyth-solana-receiver-sdk 1.0.0)
//
// Why mirrored instead of linking the SDK: SDK 1.0.0 is the only release
// compatible with Anchor 0.31, and its `#[account]` types cannot survive
// Anchor 0.31's IDL generation — the pythnet-sdk message types they wrap
// lack IDL traits, so `anchor build` fails inside the SDK itself
// (pythnet-sdk's own source notes the same idl-build friction). The
// account layout and the validation semantics below are copied
// field-for-field from the SDK (`price_update.rs` / pythnet-sdk
// `messages.rs`) and pinned by the LiteSVM adversarial tests: wrong
// owner, wrong discriminator, partial verification, wrong feed id,
// stale publish_time, and over-wide confidence are all rejected.
// ---------------------------------------------------------------------------

pub mod pyth {
    use super::*;

    /// Pyth Solana Receiver program id (same on mainnet and devnet).
    pub const PYTH_RECEIVER_ID: Pubkey =
        pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
    /// Anchor discriminator of the receiver's `PriceUpdateV2` account:
    /// first 8 bytes of sha256("account:PriceUpdateV2").
    pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] =
        [34, 241, 35, 99, 157, 126, 244, 205];

    /// Mirror of the SDK's `VerificationLevel` (borsh layout identical).
    #[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
    pub enum VerificationLevel {
        Partial { num_signatures: u8 },
        Full,
    }

    /// Mirror of pythnet-sdk's `PriceFeedMessage` (borsh layout identical).
    #[derive(AnchorSerialize, AnchorDeserialize, Clone)]
    pub struct PriceFeedMessage {
        pub feed_id: [u8; 32],
        pub price: i64,
        pub conf: u64,
        pub exponent: i32,
        pub publish_time: i64,
        pub prev_publish_time: i64,
        pub ema_price: i64,
        pub ema_conf: u64,
    }

    /// Mirror of the SDK's `PriceUpdateV2` account body (after the
    /// 8-byte discriminator).
    #[derive(AnchorSerialize, AnchorDeserialize, Clone)]
    pub struct PriceUpdateV2 {
        pub write_authority: Pubkey,
        pub verification_level: VerificationLevel,
        pub price_message: PriceFeedMessage,
        pub posted_slot: u64,
    }
}

// ---------------------------------------------------------------------------
// Oracle read (Pyth Solana Receiver)
// ---------------------------------------------------------------------------

/// Read and validate the Pyth price for this market.
///
/// Validation chain (all fail-closed), mirroring
/// `pyth-solana-receiver-sdk`'s `PriceUpdateV2::get_price_no_older_than`
/// semantics exactly:
/// 1. The account is owned by the Pyth Solana Receiver program and
///    carries the genuine `PriceUpdateV2` Anchor discriminator.
/// 2. The account deserializes as a `PriceUpdateV2` (layout mirrored
///    field-for-field from pythnet-sdk's `PriceFeedMessage`).
/// 3. Verification level is `Full`; feed id equals
///    `market.pyth_feed_id`; `publish_time` is no older than
///    `MAX_PRICE_AGE_SECS` relative to the on-chain clock.
/// 4. Price must be positive and its confidence interval no wider than
///    `MAX_CONF_BPS` of the price, so a market never settles on a
///    broken/extreme print.
/// Returns the price in feed-native units — the same units as
/// `market.threshold`.
fn read_pyth_price(price_update: &UncheckedAccount, market: &Market) -> Result<i64> {
    require!(
        price_update.owner == &pyth::PYTH_RECEIVER_ID,
        AgentOddsError::PriceFeedNotReady
    );
    let data = price_update.try_borrow_data()?;
    require!(
        data.len() >= 8 && data[..8] == pyth::PRICE_UPDATE_V2_DISCRIMINATOR,
        AgentOddsError::PriceFeedNotReady
    );
    let update = pyth::PriceUpdateV2::try_from_slice(&data[8..])
        .map_err(|_| error!(AgentOddsError::PriceFeedNotReady))?;
    drop(data);

    require!(
        update.verification_level == pyth::VerificationLevel::Full,
        AgentOddsError::PriceNotFullyVerified
    );
    let msg = &update.price_message;
    require!(
        msg.feed_id == market.pyth_feed_id,
        AgentOddsError::FeedIdMismatch
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        msg.publish_time.saturating_add(MAX_PRICE_AGE_SECS) >= now,
        AgentOddsError::StalePrice
    );
    require!(msg.price > 0, AgentOddsError::InvalidPrice);
    require!(
        (msg.conf as u128) * 10_000 <= (msg.price as u128) * (MAX_CONF_BPS as u128),
        AgentOddsError::ConfidenceTooWide
    );
    Ok(msg.price)
}

// ---------------------------------------------------------------------------
// Unit tests — payout math (pure, deterministic)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::math::*;

    #[test]
    fn payout_even_split() {
        // Two equal sides; a winner staking half the winning pool gets half the total.
        assert_eq!(winner_payout(200, 100, 50), 100);
        assert_eq!(winner_payout(200, 100, 100), 200);
    }

    #[test]
    fn payout_rounds_down() {
        // 100 * 1 / 3 = 33.33… -> 33 (dust is swept by the final claim).
        assert_eq!(winner_payout(100, 3, 1), 33);
        assert_eq!(winner_payout(7, 3, 2), 4); // 14/3 = 4.66… -> 4
    }

    #[test]
    fn payout_zero_pool_is_zero() {
        assert_eq!(winner_payout(100, 0, 50), 0);
        assert_eq!(winner_payout(100, 100, 0), 0);
        assert_eq!(winner_payout(0, 0, 0), 0);
    }

    #[test]
    fn payout_no_u64_overflow() {
        // Max-size pools: u128 intermediate must not overflow.
        let total = u64::MAX;
        assert_eq!(winner_payout(total, u64::MAX, u64::MAX), u64::MAX);
        assert_eq!(winner_payout(total, u64::MAX, 1), 1);
        //  (2^64-1) * (2^64-1) / (2^64-1) == 2^64-1, fits in u128.
        assert_eq!(winner_payout(total, 2, 1), (total as u128 / 2) as u64);
    }

    #[test]
    fn payout_single_winner_takes_all() {
        assert_eq!(winner_payout(1_000_000_000, 1_000_000_000, 1_000_000_000), 1_000_000_000);
    }

    #[test]
    fn odds_empty_pools_are_fifty_fifty() {
        assert_eq!(implied_odds_bps(0, 0), (5000, 5000));
    }

    #[test]
    fn odds_round_down_and_sum_to_10000() {
        let (y, n) = implied_odds_bps(1, 2);
        assert_eq!((y, n), (3333, 6667));
        let (y, n) = implied_odds_bps(3, 1);
        assert_eq!((y, n), (7500, 2500));
        let (y, n) = implied_odds_bps(0, 100);
        assert_eq!((y, n), (0, 10000));
    }
}
