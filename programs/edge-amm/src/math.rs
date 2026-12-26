//! Pure u128 constant-product math for `edge-amm`.
//!
//! All arithmetic is checked; quote functions never mutate state so they can be
//! exercised directly in unit tests and reused for `CreateMarket`'s optional
//! initial buy.

use crate::state::{
    AmmPool, FeeShare, MarketConfig, Pool, BPS_DENOMINATOR, MAX_FEE_SHARES,
    MAX_HOLDER_REWARD_RECIPIENTS, MINIMUM_LIQUIDITY,
};
use crate::EdgeAmmError;
use solana_program::pubkey::Pubkey;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeeSplit {
    pub fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreatorFeeSplit {
    pub fee: u64,
    pub creator_fee: u64,
    pub protocol_fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmmSwapQuote {
    pub amount_out: u64,
    pub gross_quote: u64,
    pub lp_fee: u64,
    pub protocol_fee: u64,
    pub burn_fee: u64,
    pub treasury_fee: u64,
    pub creator_fee: u64,
    pub total_fee: u64,
    /// Native lamports entering (buy) or leaving (sell) `amm_edge_vault`.
    pub vault_edge_delta: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DepositQuote {
    pub base_in: u64,
    pub quote_edge_in: u64,
    pub lp_tokens_out: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WithdrawQuote {
    pub base_out: u64,
    pub quote_edge_out: u64,
    pub lp_tokens_in: u64,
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

/// Carves `creator_fee_bps` cleanly out of the total trade fee so total trader
/// cost stays capped at `trade_fee_bps`. Guarantees:
/// `creator_fee + burn_fee + treasury_fee == fee`.
pub fn split_creator_fee(
    amount: u64,
    trade_fee_bps: u16,
    burn_share_bps: u16,
    creator_fee_bps: u16,
) -> Result<CreatorFeeSplit, EdgeAmmError> {
    let fee = bps_of(amount, trade_fee_bps)?;
    let raw_creator = bps_of(amount, creator_fee_bps)?;
    let creator_fee = raw_creator.min(fee);
    let protocol_fee = fee
        .checked_sub(creator_fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let (burn_fee, treasury_fee) = split_share(protocol_fee, burn_share_bps)?;
    Ok(CreatorFeeSplit {
        fee,
        creator_fee,
        protocol_fee,
        burn_fee,
        treasury_fee,
    })
}

/// Integer square root of a `u128` (`floor(sqrt(n))`).
pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x0 = 1u128 << ((128 - n.leading_zeros() + 1) / 2);
    loop {
        let x1 = (x0 + n / x0) >> 1;
        if x1 >= x0 {
            return x0;
        }
        x0 = x1;
    }
}

/// `ceil(a * b / d)` in checked u128 arithmetic.
pub fn mul_div_ceil(a: u64, b: u64, d: u64) -> Result<u64, EdgeAmmError> {
    if d == 0 {
        return Err(EdgeAmmError::MathOverflow);
    }
    let num = (a as u128)
        .checked_mul(b as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let denom = d as u128;
    if num == 0 {
        return Ok(0);
    }
    let q = (num - 1) / denom + 1;
    to_u64(q)
}

/// `floor(a * b / d)` in checked u128 arithmetic.
pub fn mul_div_floor(a: u64, b: u64, d: u64) -> Result<u64, EdgeAmmError> {
    if d == 0 {
        return Err(EdgeAmmError::MathOverflow);
    }
    let num = (a as u128)
        .checked_mul(b as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    to_u64(num / d as u128)
}

/// Computes initial LP tokens for `CreateAmmPool` locking `MINIMUM_LIQUIDITY = 1000`.
/// Returns `(total_lp_supply, user_lp_minted)`.
pub fn initial_lp_tokens(base_in: u64, quote_edge_in: u64) -> Result<(u64, u64), EdgeAmmError> {
    if base_in == 0 || quote_edge_in == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let product = (base_in as u128)
        .checked_mul(quote_edge_in as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let total_lp = to_u64(isqrt_u128(product))?;
    if total_lp <= MINIMUM_LIQUIDITY {
        return Err(EdgeAmmError::InsufficientLiquidity);
    }
    Ok((total_lp, total_lp - MINIMUM_LIQUIDITY))
}

/// Proportional PumpSwap `deposit` quote rounding UP against user.
pub fn amm_deposit_quote(
    pool: &AmmPool,
    lp_tokens_out: u64,
    max_base_in: u64,
    max_quote_edge_in: u64,
) -> Result<DepositQuote, EdgeAmmError> {
    if pool.is_graduated_locked != 0 {
        return Err(EdgeAmmError::PoolLocked);
    }
    if lp_tokens_out == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    if pool.lp_supply == 0 || pool.base_reserves == 0 || pool.quote_edge_reserves == 0 {
        return Err(EdgeAmmError::InsufficientLiquidity);
    }
    let base_in = mul_div_ceil(lp_tokens_out, pool.base_reserves, pool.lp_supply)?;
    let quote_edge_in = mul_div_ceil(lp_tokens_out, pool.quote_edge_reserves, pool.lp_supply)?;
    if base_in == 0 || quote_edge_in == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    if base_in > max_base_in || quote_edge_in > max_quote_edge_in {
        return Err(EdgeAmmError::Slippage);
    }
    Ok(DepositQuote {
        base_in,
        quote_edge_in,
        lp_tokens_out,
    })
}

/// Proportional PumpSwap `withdraw` quote rounding DOWN.
pub fn amm_withdraw_quote(
    pool: &AmmPool,
    lp_tokens_in: u64,
    min_base_out: u64,
    min_quote_edge_out: u64,
) -> Result<WithdrawQuote, EdgeAmmError> {
    if pool.is_graduated_locked != 0 {
        return Err(EdgeAmmError::PoolLocked);
    }
    if lp_tokens_in == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let max_withdrawable = pool
        .lp_supply
        .checked_sub(MINIMUM_LIQUIDITY)
        .ok_or(EdgeAmmError::InsufficientLiquidity)?;
    if lp_tokens_in > max_withdrawable {
        return Err(EdgeAmmError::InsufficientLiquidity);
    }
    let base_out = mul_div_floor(lp_tokens_in, pool.base_reserves, pool.lp_supply)?;
    let quote_edge_out = mul_div_floor(lp_tokens_in, pool.quote_edge_reserves, pool.lp_supply)?;
    if base_out < min_base_out || quote_edge_out < min_quote_edge_out {
        return Err(EdgeAmmError::Slippage);
    }
    Ok(WithdrawQuote {
        base_out,
        quote_edge_out,
        lp_tokens_in,
    })
}

/// PumpSwap single-hop buy quote (`$PQSOL` -> base token).
/// `lp_fee` stays inside the pool's quote reserves, growing `k` for LPs.
pub fn amm_buy_quote(
    pool: &AmmPool,
    edge_in: u64,
    burn_share_bps: u16,
    charge_creator_fee: bool,
) -> Result<AmmSwapQuote, EdgeAmmError> {
    if edge_in == 0 || pool.base_reserves == 0 || pool.quote_edge_reserves == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let lp_fee = bps_of(edge_in, pool.lp_fee_bps)?;
    let protocol_fee = bps_of(edge_in, pool.protocol_fee_bps)?;
    let creator_fee = if charge_creator_fee {
        bps_of(edge_in, pool.creator_fee_bps)?
    } else {
        0
    };
    let total_fee = lp_fee
        .checked_add(protocol_fee)
        .and_then(|v| v.checked_add(creator_fee))
        .ok_or(EdgeAmmError::MathOverflow)?;
    let net_for_swap = edge_in
        .checked_sub(total_fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if net_for_swap == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    let (burn_fee, treasury_fee) = split_share(protocol_fee, burn_share_bps)?;
    let num = (net_for_swap as u128)
        .checked_mul(pool.base_reserves as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let den = (pool.quote_edge_reserves as u128)
        .checked_add(net_for_swap as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let tokens_out = to_u64(num / den)?;
    if tokens_out == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    if tokens_out >= pool.base_reserves {
        return Err(EdgeAmmError::ExceedsReserves);
    }
    // lp_fee remains in the quote vault.
    let vault_edge_delta = net_for_swap
        .checked_add(lp_fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    Ok(AmmSwapQuote {
        amount_out: tokens_out,
        gross_quote: edge_in,
        lp_fee,
        protocol_fee,
        burn_fee,
        treasury_fee,
        creator_fee,
        total_fee,
        vault_edge_delta,
    })
}

/// PumpSwap single-hop sell quote (base token -> `$PQSOL`).
/// `lp_fee` stays inside the pool's quote reserves, growing `k` for LPs.
pub fn amm_sell_quote(
    pool: &AmmPool,
    base_in: u64,
    burn_share_bps: u16,
    charge_creator_fee: bool,
) -> Result<AmmSwapQuote, EdgeAmmError> {
    if base_in == 0 || pool.base_reserves == 0 || pool.quote_edge_reserves == 0 {
        return Err(EdgeAmmError::InvalidAmount);
    }
    let num = (base_in as u128)
        .checked_mul(pool.quote_edge_reserves as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let den = (pool.base_reserves as u128)
        .checked_add(base_in as u128)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let gross_quote = to_u64(num / den)?;
    if gross_quote == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    if gross_quote > pool.quote_edge_reserves {
        return Err(EdgeAmmError::ExceedsReserves);
    }
    let lp_fee = bps_of(gross_quote, pool.lp_fee_bps)?;
    let protocol_fee = bps_of(gross_quote, pool.protocol_fee_bps)?;
    let creator_fee = if charge_creator_fee {
        bps_of(gross_quote, pool.creator_fee_bps)?
    } else {
        0
    };
    let total_fee = lp_fee
        .checked_add(protocol_fee)
        .and_then(|v| v.checked_add(creator_fee))
        .ok_or(EdgeAmmError::MathOverflow)?;
    let net_edge_out = gross_quote
        .checked_sub(total_fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if net_edge_out == 0 {
        return Err(EdgeAmmError::ZeroOutput);
    }
    let (burn_fee, treasury_fee) = split_share(protocol_fee, burn_share_bps)?;
    // lp_fee remains in the quote vault.
    let vault_edge_delta = gross_quote
        .checked_sub(lp_fee)
        .ok_or(EdgeAmmError::MathOverflow)?;
    Ok(AmmSwapQuote {
        amount_out: net_edge_out,
        gross_quote,
        lp_fee,
        protocol_fee,
        burn_fee,
        treasury_fee,
        creator_fee,
        total_fee,
        vault_edge_delta,
    })
}

/// Splits `total_lamports` across `num_shares` recipients in proportion to
/// `share_bps` (sum must equal 10_000), giving any rounding dust to recipient 0
/// so the payout always sums to `total_lamports` and empties the vault to 0.
pub fn split_fee_shares(
    total_lamports: u64,
    num_shares: usize,
    shares: &[FeeShare; MAX_FEE_SHARES],
) -> Result<[u64; MAX_FEE_SHARES], EdgeAmmError> {
    if num_shares == 0 || num_shares > MAX_FEE_SHARES {
        return Err(EdgeAmmError::BadFeeSharingConfig);
    }
    let mut sum_bps: u32 = 0;
    for s in &shares[..num_shares] {
        sum_bps = sum_bps
            .checked_add(s.share_bps as u32)
            .ok_or(EdgeAmmError::MathOverflow)?;
    }
    if sum_bps != BPS_DENOMINATOR as u32 {
        return Err(EdgeAmmError::InvalidFeeShareBps);
    }
    let mut amounts = [0u64; MAX_FEE_SHARES];
    let mut distributed: u64 = 0;
    for i in 0..num_shares {
        let amt = bps_of(total_lamports, shares[i].share_bps)?;
        amounts[i] = amt;
        distributed = distributed
            .checked_add(amt)
            .ok_or(EdgeAmmError::MathOverflow)?;
    }
    let dust = total_lamports
        .checked_sub(distributed)
        .ok_or(EdgeAmmError::MathOverflow)?;
    amounts[0] = amounts[0]
        .checked_add(dust)
        .ok_or(EdgeAmmError::MathOverflow)?;
    Ok(amounts)
}

/// Computes the extra Block-0 anti-sniper burn fee (100% routed to BurnSink)
/// when `current_slot <= created_slot + window_slots`, else `0`.
pub fn compute_block0_extra_burn(
    gross_amount: u64,
    extra_burn_bps: u16,
    window_slots: u8,
    created_slot: u64,
    current_slot: u64,
) -> Result<u64, EdgeAmmError> {
    if extra_burn_bps == 0 || window_slots == 0 || gross_amount == 0 {
        return Ok(0);
    }
    if current_slot > created_slot.saturating_add(window_slots as u64) {
        return Ok(0);
    }
    bps_of(gross_amount, extra_burn_bps)
}

/// Ensures crediting a 0-byte system vault never leaves it with a sub-rent-exempt
/// dust balance (`1..rent_min-1` lamports). Exact `0` or `>= rent_min` are valid.
pub fn check_vault_credit_rent_safe(
    current_lamports: u64,
    credit_lamports: u64,
    rent_min: u64,
) -> Result<(), EdgeAmmError> {
    if credit_lamports == 0 {
        return Ok(());
    }
    let next = current_lamports
        .checked_add(credit_lamports)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if next > 0 && next < rent_min {
        return Err(EdgeAmmError::InsufficientVault);
    }
    Ok(())
}

/// Lamports withdrawable from a rent-seeded 0-byte system vault while keeping
/// the `rent_min` floor intact.
pub fn vault_withdrawable_above_rent(current_lamports: u64, rent_min: u64) -> u64 {
    current_lamports.saturating_sub(rent_min)
}

/// Validates fee-authority transfer/CTO/lock authorization.
/// Returns `(next_creator, next_locked)`.
pub fn resolve_fee_authority_update(
    caller: &Pubkey,
    pool_creator: &Pubkey,
    config_authority: &Pubkey,
    currently_locked: bool,
    new_authority: &Pubkey,
) -> Result<(Pubkey, bool), EdgeAmmError> {
    let is_cto = caller == config_authority;
    let is_creator = caller == pool_creator;
    if !is_cto && !is_creator {
        return Err(EdgeAmmError::Unauthorized);
    }
    if currently_locked && !is_cto {
        return Err(EdgeAmmError::FeeAuthorityLocked);
    }
    if *new_authority == Pubkey::default() {
        Ok((*pool_creator, true))
    } else {
        Ok((*new_authority, false))
    }
}

/// Splits `total_lamports` across `1..=8` holders in proportion to `share_bps`
/// (sum must equal 10_000), assigning any rounding dust to recipient 0.
pub fn split_holder_rewards(
    total_lamports: u64,
    share_bps: &[u16],
) -> Result<[u64; MAX_HOLDER_REWARD_RECIPIENTS], EdgeAmmError> {
    let n = share_bps.len();
    if n == 0 || n > MAX_HOLDER_REWARD_RECIPIENTS {
        return Err(EdgeAmmError::InvalidFeeShareBps);
    }
    let mut sum_bps: u32 = 0;
    for &b in share_bps {
        sum_bps = sum_bps
            .checked_add(b as u32)
            .ok_or(EdgeAmmError::MathOverflow)?;
    }
    if sum_bps != BPS_DENOMINATOR as u32 {
        return Err(EdgeAmmError::InvalidFeeShareBps);
    }
    let mut amounts = [0u64; MAX_HOLDER_REWARD_RECIPIENTS];
    let mut distributed: u64 = 0;
    for (i, &b) in share_bps.iter().enumerate() {
        let amt = bps_of(total_lamports, b)?;
        amounts[i] = amt;
        distributed = distributed
            .checked_add(amt)
            .ok_or(EdgeAmmError::MathOverflow)?;
    }
    let dust = total_lamports
        .checked_sub(distributed)
        .ok_or(EdgeAmmError::MathOverflow)?;
    amounts[0] = amounts[0]
        .checked_add(dust)
        .ok_or(EdgeAmmError::MathOverflow)?;
    Ok(amounts)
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

    fn sample_amm_pool() -> AmmPool {
        AmmPool {
            mint: [1u8; 32].into(),
            creator: [2u8; 32].into(),
            lp_mint: [3u8; 32].into(),
            edge_vault: [4u8; 32].into(),
            token_vault: [5u8; 32].into(),
            pool_index: 0,
            lp_fee_bps: 20,
            protocol_fee_bps: 5,
            creator_fee_bps: 5,
            base_reserves: 1_000_000_000_000,
            quote_edge_reserves: 100_000_000_000,
            lp_supply: 10_000_000_000,
            volume_edge: 0,
            trade_count: 0,
            created_slot: 0,
            accrued_creator_fees: 0,
            accrued_protocol_fees: 0,
            is_graduated_locked: 0,
            decimals: 6,
            pool_bump: 255,
            lp_mint_bump: 254,
            edge_vault_bump: 253,
            token_vault_bump: 252,
            reserved: [0u8; 42],
        }
    }

    #[test]
    fn creator_fee_split_conserves_total_fee() {
        let s = split_creator_fee(1_000_000, 100, 5_000, 30).unwrap();
        assert_eq!(s.fee, 10_000);
        assert_eq!(s.creator_fee, 3_000);
        assert_eq!(s.protocol_fee, 7_000);
        assert_eq!(s.burn_fee, 3_500);
        assert_eq!(s.treasury_fee, 3_500);
        assert_eq!(s.creator_fee + s.burn_fee + s.treasury_fee, s.fee);

        // Creator fee exceeding trade fee is capped cleanly at total fee.
        let capped = split_creator_fee(1_000_000, 50, 8_000, 100).unwrap();
        assert_eq!(capped.creator_fee, 5_000);
        assert_eq!(capped.protocol_fee, 0);
        assert_eq!(capped.burn_fee, 0);
        assert_eq!(capped.treasury_fee, 0);
    }

    #[test]
    fn isqrt_and_initial_lp_lock_minimum_liquidity() {
        assert_eq!(isqrt_u128(0), 0);
        assert_eq!(isqrt_u128(1), 1);
        assert_eq!(isqrt_u128(999_999), 999);
        assert_eq!(isqrt_u128(1_000_000), 1_000);
        assert_eq!(isqrt_u128(1_000_000_000_000), 1_000_000);

        // Exactly at MINIMUM_LIQUIDITY (1000) is rejected.
        assert_eq!(initial_lp_tokens(1_000, 1_000), Err(EdgeAmmError::InsufficientLiquidity));
        let (total, user) = initial_lp_tokens(1_000_000, 1_000_000).unwrap();
        assert_eq!(total, 1_000_000);
        assert_eq!(user, 999_000);
    }

    #[test]
    fn amm_deposit_and_withdraw_round_safely_and_reject_locked_pool() {
        let mut pool = sample_amm_pool();
        // Rounding up on deposit: 1 LP token out -> ceil(1 * reserves / lp_supply).
        let d = amm_deposit_quote(&pool, 1, u64::MAX, u64::MAX).unwrap();
        assert_eq!(d.base_in, 100);
        assert_eq!(d.quote_edge_in, 10);

        // Slippage check rejects tight cap.
        assert_eq!(amm_deposit_quote(&pool, 1, 99, 10), Err(EdgeAmmError::Slippage));
        assert_eq!(amm_deposit_quote(&pool, 1, 100, 9), Err(EdgeAmmError::Slippage));

        // Withdraw rounds down and protects MINIMUM_LIQUIDITY.
        let w = amm_withdraw_quote(&pool, 1_000_000, 0, 0).unwrap();
        assert_eq!(w.base_out, 100_000_000);
        assert_eq!(w.quote_edge_out, 10_000_000);
        assert_eq!(
            amm_withdraw_quote(&pool, pool.lp_supply - MINIMUM_LIQUIDITY + 1, 0, 0),
            Err(EdgeAmmError::InsufficientLiquidity)
        );
        assert_eq!(
            amm_withdraw_quote(&pool, 1_000_000, w.base_out + 1, 0),
            Err(EdgeAmmError::Slippage)
        );

        // Locked graduated pool rejects both deposit and withdraw.
        pool.is_graduated_locked = 1;
        assert_eq!(amm_deposit_quote(&pool, 100, u64::MAX, u64::MAX), Err(EdgeAmmError::PoolLocked));
        assert_eq!(amm_withdraw_quote(&pool, 100, 0, 0), Err(EdgeAmmError::PoolLocked));
    }

    #[test]
    fn amm_swap_grows_k_and_matches_fees() {
        let pool = sample_amm_pool();
        let k0 = pool.base_reserves as u128 * pool.quote_edge_reserves as u128;

        let buy = amm_buy_quote(&pool, 10_000_000_000, 5_000, true).unwrap();
        assert_eq!(buy.lp_fee, 20_000_000);
        assert_eq!(buy.protocol_fee, 5_000_000);
        assert_eq!(buy.creator_fee, 5_000_000);
        assert_eq!(buy.burn_fee, 2_500_000);
        assert_eq!(buy.treasury_fee, 2_500_000);
        assert_eq!(buy.vault_edge_delta, 10_000_000_000 - 10_000_000);
        let k1 = (pool.base_reserves - buy.amount_out) as u128
            * (pool.quote_edge_reserves + buy.vault_edge_delta) as u128;
        assert!(k1 > k0);

        let sell = amm_sell_quote(&pool, 10_000_000_000, 8_000, false).unwrap();
        assert_eq!(sell.creator_fee, 0);
        assert_eq!(sell.total_fee, sell.lp_fee + sell.protocol_fee);
        assert_eq!(sell.amount_out + sell.total_fee, sell.gross_quote);
        assert_eq!(sell.vault_edge_delta + sell.lp_fee, sell.gross_quote);
        let k2 = (pool.base_reserves + 10_000_000_000) as u128
            * (pool.quote_edge_reserves - sell.vault_edge_delta) as u128;
        assert!(k2 > k0);

        // Zero amount rejected.
        assert_eq!(amm_buy_quote(&pool, 0, 5_000, false), Err(EdgeAmmError::InvalidAmount));
        assert_eq!(amm_sell_quote(&pool, 0, 5_000, false), Err(EdgeAmmError::InvalidAmount));
    }

    #[test]
    fn multihop_math_routes_through_pqsol() {
        let mut pool_a = sample_amm_pool();
        pool_a.base_reserves = 1_000_000_000_000;
        pool_a.quote_edge_reserves = 100_000_000_000;
        let mut pool_b = sample_amm_pool();
        pool_b.base_reserves = 500_000_000_000;
        pool_b.quote_edge_reserves = 200_000_000_000;

        let hop1 = amm_sell_quote(&pool_a, 100_000_000_000, 5_000, false).unwrap();
        assert!(hop1.amount_out > 0);
        let hop2 = amm_buy_quote(&pool_b, hop1.amount_out, 5_000, false).unwrap();
        assert!(hop2.amount_out > 0);
        // Hop1 out funds Hop2 exactly: protocol + lp + net == hop1.amount_out.
        assert_eq!(hop2.burn_fee + hop2.treasury_fee + hop2.vault_edge_delta, hop1.amount_out);
    }

    #[test]
    fn fee_share_split_assigns_rounding_dust_to_first_recipient() {
        let mut shares = [FeeShare::default(); MAX_FEE_SHARES];
        shares[0] = FeeShare {
            recipient: solana_program::pubkey::Pubkey::new_from_array([1u8; 32]),
            share_bps: 3_334,
        };
        shares[1] = FeeShare {
            recipient: solana_program::pubkey::Pubkey::new_from_array([2u8; 32]),
            share_bps: 3_333,
        };
        shares[2] = FeeShare {
            recipient: solana_program::pubkey::Pubkey::new_from_array([3u8; 32]),
            share_bps: 3_333,
        };
        let amounts = split_fee_shares(10_001, 3, &shares).unwrap();
        assert_eq!(amounts[0] + amounts[1] + amounts[2], 10_001);
        assert_eq!(amounts[1], 3_333);
        assert_eq!(amounts[2], 3_333);
        assert_eq!(amounts[0], 3_335); // 3334 + 1 rounding dust
        assert_eq!(amounts[3], 0);
        assert_eq!(amounts[4], 0);

        // Single recipient gets 100%
        shares[0].share_bps = 10_000;
        let single = split_fee_shares(7, 1, &shares).unwrap();
        assert_eq!(single, [7, 0, 0, 0, 0]);

        // Bad sum rejected
        shares[0].share_bps = 9_999;
        assert_eq!(
            split_fee_shares(100, 1, &shares),
            Err(EdgeAmmError::InvalidFeeShareBps)
        );
        // Zero or >5 shares rejected
        assert_eq!(
            split_fee_shares(100, 0, &shares),
            Err(EdgeAmmError::BadFeeSharingConfig)
        );
        assert_eq!(
            split_fee_shares(100, 6, &shares),
            Err(EdgeAmmError::BadFeeSharingConfig)
        );
    }

    #[test]
    fn block0_sniper_burn_applies_only_inside_window() {
        // Inside window: slot == created_slot and slot == created_slot + window_slots.
        assert_eq!(compute_block0_extra_burn(10_000, 2_500, 3, 100, 100).unwrap(), 2_500);
        assert_eq!(compute_block0_extra_burn(10_000, 2_500, 3, 100, 103).unwrap(), 2_500);
        // After window: slot == created_slot + window_slots + 1 -> 0 tax.
        assert_eq!(compute_block0_extra_burn(10_000, 2_500, 3, 100, 104).unwrap(), 0);
        assert_eq!(compute_block0_extra_burn(10_000, 2_500, 3, 100, 999).unwrap(), 0);
        // Disabled tax or zero window -> 0.
        assert_eq!(compute_block0_extra_burn(10_000, 0, 3, 100, 100).unwrap(), 0);
        assert_eq!(compute_block0_extra_burn(10_000, 2_500, 0, 100, 100).unwrap(), 0);
        // Max 50% burn bps inside window.
        assert_eq!(compute_block0_extra_burn(1_000_000, 5_000, 10, 50, 60).unwrap(), 500_000);
    }

    #[test]
    fn vault_rent_safety_prevents_sub_rent_dust() {
        let rent_min = 890_880;
        // Zero credit is always fine.
        assert_eq!(check_vault_credit_rent_safe(0, 0, rent_min), Ok(()));
        // Crediting dust into an empty vault (1..rent_min-1) is rejected.
        assert_eq!(
            check_vault_credit_rent_safe(0, 1, rent_min),
            Err(EdgeAmmError::InsufficientVault)
        );
        assert_eq!(
            check_vault_credit_rent_safe(0, rent_min - 1, rent_min),
            Err(EdgeAmmError::InsufficientVault)
        );
        // Crediting >= rent_min into an empty vault succeeds.
        assert_eq!(check_vault_credit_rent_safe(0, rent_min, rent_min), Ok(()));
        // Crediting dust into an already rent-seeded vault succeeds.
        assert_eq!(check_vault_credit_rent_safe(rent_min, 1, rent_min), Ok(()));
        // Withdrawable helper preserves the rent floor.
        assert_eq!(vault_withdrawable_above_rent(0, rent_min), 0);
        assert_eq!(vault_withdrawable_above_rent(rent_min, rent_min), 0);
        assert_eq!(vault_withdrawable_above_rent(rent_min + 500, rent_min), 500);
    }

    #[test]
    fn fee_authority_cto_lock_and_holder_reward_distribution_math() {
        let creator = Pubkey::new_from_array([1u8; 32]);
        let new_owner = Pubkey::new_from_array([2u8; 32]);
        let protocol = Pubkey::new_from_array([9u8; 32]);
        let stranger = Pubkey::new_from_array([5u8; 32]);

        // Creator can hand off when unlocked.
        assert_eq!(
            resolve_fee_authority_update(&creator, &creator, &protocol, false, &new_owner),
            Ok((new_owner, false))
        );
        // Creator can lock by passing default pubkey.
        assert_eq!(
            resolve_fee_authority_update(&creator, &creator, &protocol, false, &Pubkey::default()),
            Ok((creator, true))
        );
        // Creator cannot reassign once locked.
        assert_eq!(
            resolve_fee_authority_update(&creator, &creator, &protocol, true, &new_owner),
            Err(EdgeAmmError::FeeAuthorityLocked)
        );
        // Protocol CTO can reassign even when locked.
        assert_eq!(
            resolve_fee_authority_update(&protocol, &creator, &protocol, true, &new_owner),
            Ok((new_owner, false))
        );
        // Stranger rejected.
        assert_eq!(
            resolve_fee_authority_update(&stranger, &creator, &protocol, false, &new_owner),
            Err(EdgeAmmError::Unauthorized)
        );

        // Holder rewards 8-way pro-rata split with rounding dust to index 0.
        let bps = [1250u16; 8];
        let out = split_holder_rewards(10_003, &bps).unwrap();
        assert_eq!(out[0], 1253); // 1250 + 3 dust
        assert_eq!(&out[1..8], &[1250u64; 7]);
        assert_eq!(out.iter().sum::<u64>(), 10_003);

        // Bad sum & bad count rejected.
        assert_eq!(split_holder_rewards(100, &[9_999]), Err(EdgeAmmError::InvalidFeeShareBps));
        assert_eq!(split_holder_rewards(100, &[]), Err(EdgeAmmError::InvalidFeeShareBps));
        assert_eq!(split_holder_rewards(100, &[1000; 9]), Err(EdgeAmmError::InvalidFeeShareBps));
    }
}

