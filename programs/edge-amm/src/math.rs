//! Pure u128 constant-product math for `edge-amm`.
//!
//! All arithmetic is checked; quote functions never mutate state so they can be
//! exercised directly in unit tests and reused for `CreateMarket`'s optional
//! initial buy.

use crate::state::{MarketConfig, Pool, BPS_DENOMINATOR};
use crate::EdgeAmmError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeeSplit {
    pub fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyQuote {
    pub fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
    pub net_edge: u64,
    pub tokens_out: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SellQuote {
    pub gross_edge_out: u64,
    pub fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
    pub net_edge_out: u64,
}

#[inline]
fn to_u64(v: u128) -> Result<u64, EdgeAmmError> {
    u64::try_from(v).map_err(|_| EdgeAmmError::MathOverflow)
}

/// `floor(amount * bps / 10_000)` in u128.
pub fn bps_of(amount: u64, bps: u16) -> Result<u64, EdgeAmmError> {
    if bps as u32 > BPS_DENOMINATOR as u32 {
        return Err(EdgeAmmError::InvalidConfig);
    }
    let v = (amount as u128)
        .checked_mul(bps as u128)
        .ok_or(EdgeAmmError::MathOverflow)?
        / BPS_DENOMINATOR as u128;
    to_u64(v)
}

/// Splits `amount` into (burn share, treasury remainder) using `burn_share_bps`.
pub fn split_share(amount: u64, burn_share_bps: u16) -> Result<(u64, u64), EdgeAmmError> {
    let burn = bps_of(amount, burn_share_bps)?;
    let treasury = amount
        .checked_sub(burn)
        .ok_or(EdgeAmmError::MathOverflow)?;
    Ok((burn, treasury))
}

/// Computes the 1% (or configured) trading fee and its burn/treasury split.
pub fn compute_fee(
    amount: u64,
    trade_fee_bps: u16,
    burn_share_bps: u16,
) -> Result<FeeSplit, EdgeAmmError> {
    if trade_fee_bps as u32 > BPS_DENOMINATOR as u32
        || burn_share_bps as u32 > BPS_DENOMINATOR as u32
    {
        return Err(EdgeAmmError::InvalidConfig);
    }
    let fee = bps_of(amount, trade_fee_bps)?;
    let (burn_fee, treasury_fee) = split_share(fee, burn_share_bps)?;
    Ok(FeeSplit {
        fee,
        burn_fee,
        treasury_fee,
    })
}

/// Active reserves for the current curve phase.
pub fn active_reserves(pool: &Pool) -> (u64, u64) {
    if pool.graduated == 0 {
        (pool.virtual_edge_reserves, pool.virtual_token_reserves)
    } else {
        (pool.real_edge_reserves, pool.real_token_reserves)
    }
}

/// Bonding-curve / AMM buy quote.
///
/// `tokens_out = net_edge * t_res / (e_res + net_edge)`, floored.
pub fn buy_quote(
    edge_in: u64,
    trade_fee_bps: u16,
    burn_share_bps: u16,
    e_res: u64,
    t_res: u64,
    real_token_reserves: u64,
) -> Result<BuyQuote, EdgeAmmError> {
    if edge_in == 0 || t_res == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let fees = compute_fee(edge_in, trade_fee_bps, burn_share_bps)?;
    let net_edge = edge_in
        .checked_sub(fees.fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if net_edge == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    let numerator = (net_edge as u128)
        .checked_mul(t_res as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let denominator = (e_res as u128)
        .checked_add(net_edge as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if denominator == 0 {
        return Err(EdgeAmmError::MathOverflow);
    }
    let tokens_out = to_u64(numerator / denominator)?;
    if tokens_out == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    if real_token_reserves == 0 || tokens_out > real_token_reserves - 1 {
        return Err(EdgeAmmError::ExceedsReserves);
    }
    Ok(BuyQuote {
        fee: fees.fee,
        burn_fee: fees.burn_fee,
        treasury_fee: fees.treasury_fee,
        net_edge,
        tokens_out,
    })
}

/// Bonding-curve / AMM sell quote.
///
/// `gross_edge_out = tokens_in * e_res / (t_res + tokens_in)`, floored.
pub fn sell_quote(
    tokens_in: u64,
    trade_fee_bps: u16,
    burn_share_bps: u16,
    e_res: u64,
    t_res: u64,
    real_edge_reserves: u64,
) -> Result<SellQuote, EdgeAmmError> {
    if tokens_in == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let numerator = (tokens_in as u128)
        .checked_mul(e_res as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let denominator = (t_res as u128)
        .checked_add(tokens_in as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if denominator == 0 {
        return Err(EdgeAmmError::MathOverflow);
    }
    let gross_edge_out = to_u64(numerator / denominator)?;
    if gross_edge_out == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    // Payout cannot exceed real native reserves held in the EdgeVault.
    if gross_edge_out > real_edge_reserves {
        return Err(EdgeAmmError::ExceedsReserves);
    }
    let fees = compute_fee(gross_edge_out, trade_fee_bps, burn_share_bps)?;
    let net_edge_out = gross_edge_out
        .checked_sub(fees.fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if net_edge_out == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    Ok(SellQuote {
        gross_edge_out,
        fee: fees.fee,
        burn_fee: fees.burn_fee,
        treasury_fee: fees.treasury_fee,
        net_edge_out,
    })
}

pub fn ensure_min_output(actual: u64, min_out: u64) -> Result<(), EdgeAmmError> {
    if actual < min_out {
        return Err(EdgeAmmError::Slippage);
    }
    Ok(())
}

fn add_u64(a: u64, b: u64) -> Result<u64, EdgeAmmError> {
    a.checked_add(b).ok_or(EdgeAmmError::MathOverflow)
}

fn sub_u64(a: u64, b: u64) -> Result<u64, EdgeAmmError> {
    a.checked_sub(b).ok_or(EdgeAmmError::MathOverflow)
}

/// Applies a buy to pool reserves/counters. `net_edge` is added to both edge
/// reserves, `tokens_out` is removed from both token reserves, and `edge_in`
/// (gross) increments volume.
pub fn apply_buy(
    pool: &mut Pool,
    net_edge: u64,
    tokens_out: u64,
    edge_in: u64,
) -> Result<(), EdgeAmmError> {
    pool.real_edge_reserves = add_u64(pool.real_edge_reserves, net_edge)?;
    pool.virtual_edge_reserves = add_u64(pool.virtual_edge_reserves, net_edge)?;
    pool.real_token_reserves = sub_u64(pool.real_token_reserves, tokens_out)?;
    pool.virtual_token_reserves = sub_u64(pool.virtual_token_reserves, tokens_out)?;
    pool.volume_edge = add_u64(pool.volume_edge, edge_in)?;
    pool.trade_count = add_u64(pool.trade_count, 1)?;
    Ok(())
}

/// Applies a sell to pool reserves/counters. `gross_edge_out` (including fee)
/// leaves both edge reserves; `tokens_in` enters both token reserves.
pub fn apply_sell(
    pool: &mut Pool,
    gross_edge_out: u64,
    tokens_in: u64,
) -> Result<(), EdgeAmmError> {
    pool.real_edge_reserves = sub_u64(pool.real_edge_reserves, gross_edge_out)?;
    pool.virtual_edge_reserves = sub_u64(pool.virtual_edge_reserves, gross_edge_out)?;
    pool.real_token_reserves = add_u64(pool.real_token_reserves, tokens_in)?;
    pool.virtual_token_reserves = add_u64(pool.virtual_token_reserves, tokens_in)?;
    pool.volume_edge = add_u64(pool.volume_edge, gross_edge_out)?;
    pool.trade_count = add_u64(pool.trade_count, 1)?;
    Ok(())
}

/// Flips a curve pool to AMM once real EDGE reserves reach the threshold.
/// Returns true exactly on the graduation transition.
pub fn advance_graduation(pool: &mut Pool, graduation_edge_lamports: u64, slot: u64) -> bool {
    if pool.graduated == 0 && pool.real_edge_reserves >= graduation_edge_lamports {
        pool.graduated = 1;
        pool.graduated_slot = slot;
        return true;
    }
    false
}

/// Updates global MarketConfig trade aggregates.
pub fn apply_config_trade(
    config: &mut MarketConfig,
    volume_edge: u64,
    fee: u64,
    burn_fee: u64,
) -> Result<(), EdgeAmmError> {
    config.total_volume_edge = add_u64(config.total_volume_edge, volume_edge)?;
    config.total_trades = add_u64(config.total_trades, 1)?;
    config.total_fees_collected = add_u64(config.total_fees_collected, fee)?;
    config.total_fees_burned = add_u64(config.total_fees_burned, burn_fee)?;
    Ok(())
}

/// Updates global MarketConfig launch aggregates (one new market + launch fee).
pub fn apply_config_launch(
    config: &mut MarketConfig,
    launch_fee: u64,
    burn_fee: u64,
) -> Result<(), EdgeAmmError> {
    config.total_markets = add_u64(config.total_markets, 1)?;
    config.total_fees_collected = add_u64(config.total_fees_collected, launch_fee)?;
    config.total_fees_burned = add_u64(config.total_fees_burned, burn_fee)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{
        INITIAL_REAL_TOKEN_RESERVES, INITIAL_VIRTUAL_TOKEN_RESERVES, TOTAL_SUPPLY,
    };

    fn initial_pool(virtual_edge: u64) -> Pool {
        Pool {
            mint: [1u8; 32].into(),
            creator: [2u8; 32].into(),
            token_vault: [3u8; 32].into(),
            edge_vault: [4u8; 32].into(),
            virtual_edge_reserves: virtual_edge,
            virtual_token_reserves: INITIAL_VIRTUAL_TOKEN_RESERVES,
            real_edge_reserves: 0,
            real_token_reserves: INITIAL_REAL_TOKEN_RESERVES,
            total_supply: TOTAL_SUPPLY,
            created_slot: 0,
            graduated_slot: 0,
            volume_edge: 0,
            trade_count: 0,
            graduated: 0,
            decimals: 6,
            pool_bump: 255,
            edge_vault_bump: 254,
            token_vault_bump: 253,
            name_len: 0,
            name: [0u8; 32],
            symbol_len: 0,
            symbol: [0u8; 10],
            uri_len: 0,
            uri: [0u8; 128],
            pad: [0u8; 10],
        }
    }

    fn approx(actual: u64, expected: u128) -> bool {
        actual as u128 == expected
    }

    #[test]
    fn default_fee_split_is_1pct_half_burn_half_treasury() {
        let fees = compute_fee(10_000, 100, 5_000).unwrap();
        assert_eq!(fees.fee, 100);
        assert_eq!(fees.burn_fee, 50);
        assert_eq!(fees.treasury_fee, 50);

        // Odd fee floors burn, remainder goes to treasury.
        let fees = compute_fee(10_001, 100, 5_000).unwrap();
        assert_eq!(fees.fee, 100);
        assert_eq!(fees.burn_fee, 50);
        assert_eq!(fees.treasury_fee, 50);

        let fees = compute_fee(199, 100, 5_000).unwrap();
        assert_eq!(fees.fee, 1);
        assert_eq!(fees.burn_fee, 0);
        assert_eq!(fees.treasury_fee, 1);
    }

    #[test]
    fn configurable_fee_and_burn_share() {
        let fees = compute_fee(1_000_000, 500, 2_500).unwrap();
        assert_eq!(fees.fee, 50_000);
        assert_eq!(fees.burn_fee, 12_500);
        assert_eq!(fees.treasury_fee, 37_500);

        let (burn, treasury) = split_share(1_000_000, 10_000).unwrap();
        assert_eq!((burn, treasury), (1_000_000, 0));
        let (burn, treasury) = split_share(1_000_000, 0).unwrap();
        assert_eq!((burn, treasury), (0, 1_000_000));
    }

    #[test]
    fn bps_rejects_out_of_range() {
        assert_eq!(bps_of(100, 10_001), Err(EdgeAmmError::InvalidConfig));
        assert_eq!(bps_of(u64::MAX, 10_000), Ok(u64::MAX));
        assert_eq!(compute_fee(100, 10_001, 5_000), Err(EdgeAmmError::InvalidConfig));
        assert_eq!(compute_fee(100, 100, 10_001), Err(EdgeAmmError::InvalidConfig));
    }

    #[test]
    fn curve_buy_matches_formula() {
        let virtual_edge = 15_000_000_000_000u64;
        let edge_in = 1_000_000_000_000u64; // 1000 EDGE
        let q = buy_quote(
            edge_in,
            100,
            5_000,
            virtual_edge,
            INITIAL_VIRTUAL_TOKEN_RESERVES,
            INITIAL_REAL_TOKEN_RESERVES,
        )
        .unwrap();
        assert_eq!(q.fee, 10_000_000_000);
        assert_eq!(q.burn_fee, 5_000_000_000);
        assert_eq!(q.treasury_fee, 5_000_000_000);
        assert_eq!(q.net_edge, 990_000_000_000);
        let expected = (990_000_000_000u128 * INITIAL_VIRTUAL_TOKEN_RESERVES as u128)
            / (virtual_edge as u128 + 990_000_000_000u128);
        assert!(approx(q.tokens_out, expected));
        assert!(q.tokens_out > 0);
        assert!(q.tokens_out <= INITIAL_REAL_TOKEN_RESERVES - 1);
    }

    #[test]
    fn curve_buy_rejects_zero_and_dust() {
        assert_eq!(
            buy_quote(0, 100, 5_000, 15_000_000_000_000, INITIAL_VIRTUAL_TOKEN_RESERVES, INITIAL_REAL_TOKEN_RESERVES),
            Err(EdgeAmmError::InvalidAmount)
        );
        // Tiny reserve ratio floors tokens_out to zero.
        assert_eq!(
            buy_quote(1, 100, 5_000, 15_000_000_000_000, 1, 10),
            Err(EdgeAmmError::ZeroOutput)
        );
        assert_eq!(
            buy_quote(100, 100, 5_000, 15_000_000_000_000, 0, INITIAL_REAL_TOKEN_RESERVES),
            Err(EdgeAmmError::InvalidAmount)
        );
        // Fee of 100% leaves zero net.
        assert_eq!(
            buy_quote(100, 10_000, 5_000, 15_000_000_000_000, INITIAL_VIRTUAL_TOKEN_RESERVES, INITIAL_REAL_TOKEN_RESERVES),
            Err(EdgeAmmError::ZeroOutput)
        );
    }

    #[test]
    fn buy_never_drains_real_token_reserve() {
        // Huge buy would exceed real_token_reserves - 1.
        let huge = 1_000_000_000_000_000u64; // 1M EDGE
        assert_eq!(
            buy_quote(
                huge,
                100,
                5_000,
                15_000_000_000_000,
                INITIAL_VIRTUAL_TOKEN_RESERVES,
                INITIAL_REAL_TOKEN_RESERVES
            ),
            Err(EdgeAmmError::ExceedsReserves)
        );
        // Cap of zero tokens is always rejected.
        assert_eq!(
            buy_quote(1_000_000_000, 100, 5_000, 15_000_000_000_000, 1_000_000, 0),
            Err(EdgeAmmError::ExceedsReserves)
        );
    }

    #[test]
    fn curve_sell_matches_formula_and_fee() {
        let mut pool = initial_pool(15_000_000_000_000);
        // Seed pool with a buy first.
        let buy = buy_quote(
            5_000_000_000_000,
            100,
            5_000,
            pool.virtual_edge_reserves,
            pool.virtual_token_reserves,
            pool.real_token_reserves,
        )
        .unwrap();
        apply_buy(&mut pool, buy.net_edge, buy.tokens_out, 5_000_000_000_000).unwrap();

        let tokens_in = buy.tokens_out / 2;
        let (e_res, t_res) = active_reserves(&pool);
        assert_eq!(
            (e_res, t_res),
            (pool.virtual_edge_reserves, pool.virtual_token_reserves)
        );
        let q = sell_quote(tokens_in, 100, 5_000, e_res, t_res, pool.real_edge_reserves).unwrap();
        let expected_gross =
            (tokens_in as u128 * e_res as u128) / (t_res as u128 + tokens_in as u128);
        assert!(approx(q.gross_edge_out, expected_gross));
        assert_eq!(q.fee, (q.gross_edge_out as u128 * 100 / 10_000) as u64);
        assert_eq!(q.burn_fee, (q.fee as u128 * 5_000 / 10_000) as u64);
        assert_eq!(q.treasury_fee, q.fee - q.burn_fee);
        assert_eq!(q.net_edge_out, q.gross_edge_out - q.fee);
        assert!(q.net_edge_out > 0);
    }

    #[test]
    fn curve_sell_caps_at_real_edge_reserves() {
        let pool = initial_pool(15_000_000_000_000);
        // Before any buy real_edge_reserves == 0, any positive payout fails.
        let (e_res, t_res) = active_reserves(&pool);
        let q = sell_quote(1_000_000_000_000, 100, 5_000, e_res, t_res, 0);
        assert_eq!(q, Err(EdgeAmmError::ExceedsReserves));

        // With real edge 1 EDGE, selling close to all tokens would exceed it.
        let q = sell_quote(
            INITIAL_VIRTUAL_TOKEN_RESERVES,
            100,
            5_000,
            e_res,
            t_res,
            1_000_000_000,
        );
        assert_eq!(q, Err(EdgeAmmError::ExceedsReserves));

        // Zero tokens and divide-by-zero-ish invalid.
        assert_eq!(
            sell_quote(0, 100, 5_000, e_res, t_res, 1_000_000_000),
            Err(EdgeAmmError::InvalidAmount)
        );
    }

    #[test]
    fn slippage_checks() {
        assert_eq!(ensure_min_output(100, 100), Ok(()));
        assert_eq!(ensure_min_output(100, 99), Ok(()));
        assert_eq!(ensure_min_output(100, 101), Err(EdgeAmmError::Slippage));
    }

    #[test]
    fn graduation_transition_and_active_reserves() {
        let mut pool = initial_pool(15_000_000_000_000);
        let grad = 50_000_000_000_000u64; // 50k EDGE

        // Below threshold: no graduation.
        let q1 = buy_quote(
            10_000_000_000_000,
            100,
            5_000,
            pool.virtual_edge_reserves,
            pool.virtual_token_reserves,
            pool.real_token_reserves,
        )
        .unwrap();
        apply_buy(&mut pool, q1.net_edge, q1.tokens_out, 10_000_000_000_000).unwrap();
        assert!(!advance_graduation(&mut pool, grad, 111));
        assert_eq!(pool.graduated, 0);
        assert_eq!(pool.graduated_slot, 0);
        assert_eq!(active_reserves(&pool), (pool.virtual_edge_reserves, pool.virtual_token_reserves));

        // Cross threshold: graduates and sets slot once.
        let q2 = buy_quote(
            60_000_000_000_000,
            100,
            5_000,
            pool.virtual_edge_reserves,
            pool.virtual_token_reserves,
            pool.real_token_reserves,
        )
        .unwrap();
        apply_buy(&mut pool, q2.net_edge, q2.tokens_out, 60_000_000_000_000).unwrap();
        assert!(pool.real_edge_reserves >= grad);
        assert!(advance_graduation(&mut pool, grad, 222));
        assert_eq!(pool.graduated, 1);
        assert_eq!(pool.graduated_slot, 222);
        assert_eq!(active_reserves(&pool), (pool.real_edge_reserves, pool.real_token_reserves));

        // Second call is a no-op.
        assert!(!advance_graduation(&mut pool, grad, 333));
        assert_eq!(pool.graduated_slot, 222);
    }

    #[test]
    fn post_graduation_amm_buy_sell_preserve_or_grow_k() {
        let mut pool = initial_pool(15_000_000_000_000);
        // Push into AMM mode.
        pool.real_edge_reserves = 50_000_000_000_000;
        pool.virtual_edge_reserves = 65_000_000_000_000;
        pool.real_token_reserves = 800_000_000_000_000;
        pool.virtual_token_reserves = 800_000_000_000_000 + 73_000_000_000_000;
        pool.graduated = 1;
        pool.graduated_slot = 10;

        let (e0, t0) = active_reserves(&pool);
        assert_eq!((e0, t0), (pool.real_edge_reserves, pool.real_token_reserves));
        let k0 = e0 as u128 * t0 as u128;

        let edge_in = 1_000_000_000_000u64;
        let buy = buy_quote(edge_in, 100, 5_000, e0, t0, pool.real_token_reserves).unwrap();
        apply_buy(&mut pool, buy.net_edge, buy.tokens_out, edge_in).unwrap();
        let (e1, t1) = active_reserves(&pool);
        let k1 = e1 as u128 * t1 as u128;
        assert_eq!(e1, e0 + buy.net_edge);
        assert_eq!(t1, t0 - buy.tokens_out);
        assert!(k1 >= k0);

        // Sell half the bought tokens.
        let tokens_in = buy.tokens_out / 2;
        let sell = sell_quote(tokens_in, 100, 5_000, e1, t1, pool.real_edge_reserves).unwrap();
        apply_sell(&mut pool, sell.gross_edge_out, tokens_in).unwrap();
        let (e2, t2) = active_reserves(&pool);
        let k2 = e2 as u128 * t2 as u128;
        assert_eq!(e2, e1 - sell.gross_edge_out);
        assert_eq!(t2, t1 + tokens_in);
        assert!(k2 >= (e1 as u128 * t1 as u128));
        // Volume and trade counters track both trades.
        assert_eq!(pool.trade_count, 2);
        assert_eq!(pool.volume_edge, edge_in + sell.gross_edge_out);
    }

    #[test]
    fn reserve_updates_error_instead_of_wrapping() {
        let mut pool = initial_pool(15_000_000_000_000);
        assert_eq!(
            apply_buy(&mut pool, u64::MAX, 0, 1),
            Err(EdgeAmmError::MathOverflow)
        );
        let mut pool = initial_pool(15_000_000_000_000);
        assert_eq!(
            apply_sell(&mut pool, 1, 0),
            Err(EdgeAmmError::MathOverflow)
        );
        let mut pool = initial_pool(15_000_000_000_000);
        pool.real_token_reserves = 0;
        assert_eq!(
            apply_buy(&mut pool, 1, 1, 1),
            Err(EdgeAmmError::MathOverflow)
        );
    }

    #[test]
    fn config_counters_track_trades_and_launch() {
        let mut config = MarketConfig {
            authority: [1u8; 32].into(),
            launch_fee_lamports: 100_000_000,
            trade_fee_bps: 100,
            burn_share_bps: 5_000,
            graduation_edge_lamports: 50_000_000_000_000,
            virtual_edge_lamports: 15_000_000_000_000,
            total_markets: 0,
            total_volume_edge: 0,
            total_fees_collected: 0,
            total_fees_burned: 0,
            reserved: [0u8; 32],
            total_trades: 0,
            paused: 0,
            config_bump: 255,
            burn_bump: 254,
            treasury_bump: 253,
            pad: [0u8; 2],
        };
        apply_config_launch(&mut config, 100_000_000, 50_000_000).unwrap();
        assert_eq!(config.total_markets, 1);
        assert_eq!(config.total_fees_collected, 100_000_000);
        assert_eq!(config.total_fees_burned, 50_000_000);

        let fees = compute_fee(1_000_000, 100, 5_000).unwrap();
        apply_config_trade(&mut config, 1_000_000, fees.fee, fees.burn_fee).unwrap();
        assert_eq!(config.total_trades, 1);
        assert_eq!(config.total_volume_edge, 1_000_000);
        assert_eq!(config.total_fees_collected, 100_010_000);
        assert_eq!(config.total_fees_burned, 50_005_000);
    }

    #[test]
    fn config_counter_overflow_rejected() {
        let mut config = MarketConfig {
            authority: [1u8; 32].into(),
            launch_fee_lamports: 0,
            trade_fee_bps: 100,
            burn_share_bps: 5_000,
            graduation_edge_lamports: 1,
            virtual_edge_lamports: 1,
            total_markets: u64::MAX,
            total_volume_edge: u64::MAX,
            total_fees_collected: u64::MAX,
            total_fees_burned: u64::MAX,
            reserved: [0u8; 32],
            total_trades: u64::MAX,
            paused: 0,
            config_bump: 255,
            burn_bump: 254,
            treasury_bump: 253,
            pad: [0u8; 2],
        };
        assert_eq!(
            apply_config_launch(&mut config, 0, 0),
            Err(EdgeAmmError::MathOverflow)
        );
        assert_eq!(
            apply_config_trade(&mut config, 1, 0, 0),
            Err(EdgeAmmError::MathOverflow)
        );
    }
}

