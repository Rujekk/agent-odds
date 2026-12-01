//! AgentOdds — binary prediction markets for AI agents (parimutuel, devnet).
//!
//! Day-1 scope (2026-12-01): `create_market` + `buy` fully implemented;
//! parimutuel payout math in `math` (u128, round-down); `resolve` and
//! `claim` present with their full account contexts and guard checks.
//! `resolve`'s Pyth price read is a Day-2 stub (see `read_pyth_price`):
//! it returns `PriceFeedNotReady` until the `pyth-solana-receiver-sdk`
//! wiring lands. `claim` is fully implemented (it needs no oracle data).
//!
//! Security discipline locked from this first commit (PLAN.md):
//! * PDA scheme is FIXED — Market: ["market", authority, market_id:u64 LE];
//!   Position: ["position", market, trader].
//! * Payout math in u128 with round-down (protocol-favouring) rounding;
//!   leftover dust stays in the market account (never minted, never lost).
//! * One-sided refund path: if either pool is 0 at resolution, the market
//!   settles as `Refunded` and every stake is refundable in full — no
//!   division by zero, no trapped funds.
//! * `resolve` fail-closes on stale Pyth data (Day 2: max age 60s).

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
/// Max age of a Pyth price update accepted at resolve time (Day 2).
pub const MAX_PRICE_AGE_SECS: i64 = 60;

// ---------------------------------------------------------------------------
// Parimutuel payout math (shared, pure, unit-tested)
// ---------------------------------------------------------------------------

pub mod math {
    /// Winner payout, round-down (protocol-favouring).
    ///
    /// payout = total_pool * stake / winning_pool, computed in u128 so
    /// u64 pools can never overflow. Returns 0 when `winning_pool == 0`
    /// or `stake == 0` — callers must route a zero winning pool through
    /// the refund path, never through this function.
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
    /// expo -8: threshold 200_00000000 means "price >= $200").
    pub threshold: i64,
    pub expiry_ts: i64,
    pub state: MarketState,
    /// Winner encoding (WINNER_NONE / WINNER_NO / WINNER_YES).
    /// Meaningful only when Resolved.
    pub winning_side: u8,
    /// Lamports held in this market account, split by side.
    pub yes_pool: u64,
    pub no_pool: u64,
    pub bump: u8,
}

impl Market {
    // 8 disc + 32 authority + 8 market_id + (4 + 200) question
    //   + 32 feed + 8 threshold + 8 expiry + 1 state + 1 winning_side
    //   + 8 yes_pool + 8 no_pool + 1 bump = 319
    pub const SPACE: usize = 319;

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
// Errors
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
    #[msg("Pyth price feed is not wired yet (Day 2)")]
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
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub market_id: u64,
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
    pub refunded: bool,
}

#[event]
pub struct Claimed {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub payout: u64,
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
        let now = Clock::get()?.unix_timestamp;
        require!(expiry_ts > now, AgentOddsError::ExpiryMustBeFuture);

        let market = &mut ctx.accounts.market;
        market.authority = ctx.accounts.authority.key();
        market.market_id = market_id;
        market.question = question;
        market.pyth_feed_id = pyth_feed_id;
        market.threshold = threshold;
        market.expiry_ts = expiry_ts;
        market.state = MarketState::Open;
        market.winning_side = 0;
        market.yes_pool = 0;
        market.no_pool = 0;
        market.bump = ctx.bumps.market;

        emit!(MarketCreated {
            market: market.key(),
            authority: market.authority,
            market_id,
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

    /// Resolve a market after expiry.
    ///
    /// Day-1 status: all guards are live (open + expired), but the Pyth
    /// price read is a stub that returns `PriceFeedNotReady`. Day 2 wires
    /// `pyth-solana-receiver-sdk`: verify the update account is owned by
    /// the Pyth receiver program, its feed id matches `market.pyth_feed_id`,
    /// and `publish_time` is within `MAX_PRICE_AGE_SECS` of the clock —
    /// otherwise fail closed with `StalePrice`.
    ///
    /// Settlement rule (locked): if either pool is 0, the market settles
    /// as `Refunded` (every stake refundable in full); otherwise the side
    /// whose outcome matches `price >= threshold` wins.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Open,
            AgentOddsError::AlreadySettled
        );
        let now = Clock::get()?.unix_timestamp;
        require!(now >= market.expiry_ts, AgentOddsError::NotExpiredYet);

        let price = read_pyth_price(&ctx.accounts.price_update, market)?;
        let yes_wins = price >= market.threshold;

        let refunded = market.yes_pool == 0 || market.no_pool == 0;
        if refunded {
            market.state = MarketState::Refunded;
            market.winning_side = WINNER_NONE;
        } else {
            market.state = MarketState::Resolved;
            market.winning_side = if yes_wins { WINNER_YES } else { WINNER_NO };
        }

        emit!(MarketResolved {
            market: market.key(),
            winning_side: market.winning_side,
            refunded,
        });
        Ok(())
    }

    /// Claim a settled market position — once per position.
    ///
    /// * `Refunded` market: full refund of the position's total stake.
    /// * `Resolved` market: winners get
    ///   `total_pool * winning_stake / winning_pool` (u128, round-down);
    ///   losers get `NothingToClaim`.
    /// The `claimed` flag is set before the lamport transfer (CEI), and the
    /// transfer is signed by the market PDA.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(
            market.state == MarketState::Resolved
                || market.state == MarketState::Refunded,
            AgentOddsError::MarketNotSettled
        );
        let position = &mut ctx.accounts.position;
        require!(!position.claimed, AgentOddsError::AlreadyClaimed);

        let payout = if market.state == MarketState::Refunded {
            position.total_stake()
        } else {
            let (winning_pool, winning_stake) = if market.winning_side == WINNER_YES {
                (market.yes_pool, position.yes_stake)
            } else {
                (market.no_pool, position.no_stake)
            };
            require!(winning_stake > 0, AgentOddsError::NothingToClaim);
            math::winner_payout(market.total_pool(), winning_pool, winning_stake)
        };

        // Effects before interaction.
        position.claimed = true;

        if payout > 0 {
            let seeds: &[&[u8]] = &[
                MARKET_SEED,
                market.authority.as_ref(),
                &market.market_id.to_le_bytes(),
                &[market.bump],
            ];
            // Reborrow the AccountInfo through `market` (see `buy`).
            let market_info = market.to_account_info();
            system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.to_account_info(),
                    system_program::Transfer {
                        from: market_info,
                        to: ctx.accounts.trader.to_account_info(),
                    },
                    &[seeds],
                ),
                payout,
            )?;
        }

        emit!(Claimed {
            market: market.key(),
            trader: ctx.accounts.trader.key(),
            payout,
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
    /// Pyth PriceUpdateV2 account (posted via Hermes). Unchecked here —
    /// Day 2 validates owner == Pyth receiver program, feed id match,
    /// and staleness before the price is trusted.
    /// CHECK: validated in Day 2 (`read_pyth_price`).
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(mut, has_one = trader)]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub trader: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// ---------------------------------------------------------------------------
// Oracle read (Day 2 wiring point)
// ---------------------------------------------------------------------------

/// Read the Pyth price for this market from a PriceUpdateV2 account.
///
/// DAY-2 TODO: replace this stub with `pyth-solana-receiver-sdk`:
///   1. require `price_update.owner == pyth_receiver_program_id`;
///   2. parse `PriceUpdateV2`, require `feed_id == market.pyth_feed_id`;
///   3. require `publish_time` within `MAX_PRICE_AGE_SECS` of `Clock`
///      (fail closed with `StalePrice`);
///   4. normalize `price` to the feed exponent and return it in the same
///      units as `market.threshold`.
fn read_pyth_price(_price_update: &UncheckedAccount, _market: &Market) -> Result<i64> {
    Err(AgentOddsError::PriceFeedNotReady.into())
}

// ---------------------------------------------------------------------------
// Unit tests — payout math (Day-1 discipline)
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
        // 100 * 1 / 3 = 33.33… -> 33 (dust stays in the market account).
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
