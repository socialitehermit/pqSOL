#![allow(unexpected_cfgs)]

//! `pq-stake-pool`: Post-quantum Liquid Staking Pool (`stPQSOL`) modeled 1:1 on
//! `solana-program/stake-pool` & Marinade, built natively for Agave 5 SBPFv3
//! and 1-signer SIMD-0759 ML-DSA-44 transactions.
//!
//! Instruction tags (`0..=17`, ALL 1 ML-DSA-44 signer <= 4,928 B):
//!   0  InitPool                   [0, deposit_fee_bps:u16, withdrawal_fee_bps:u16]
//!   1  DepositPqsol               [1, lamports_in:u64, min_pool_tokens_out:u64]
//!   2  WithdrawInstant            [2, pool_tokens_in:u64, min_lamports_out:u64]
//!   3  OrderUnstake               [3, ticket_id:u64, pool_tokens_in:u64] (escrows lamports in ticket PDA)
//!   4  ClaimUnstake               [4, ticket_id:u64] (pays from ticket PDA + refunds rent)
//!   5  InjectRewards              [5, lamports_in:u64]
//!   6  UpdateConfig               [6, deposit_fee_bps:u16, withdrawal_fee_bps:u16, paused:u8]
//!   7  RotateManager              [7, new_manager:32]
//!   8  InitValidatorList          [8]
//!   9  AddValidatorToPool         [9]
//!   10 IncreaseValidatorStake     [10, lamports:u64] or [10, lamports:u64, transient_seed:u64]
//!   11 DecreaseValidatorStake     [11]
//!   12 HarvestValidatorStake      [12, lamports:u64]
//!   13 SetStaker                  [13, new_staker:32]
//!   14 UpdateValidatorListBalance [14, transient_seed:u64]
//!   15 RemoveValidatorFromPool    [15]
//!   16 DepositStake               [16, min_pool_tokens_out:u64]
//!   17 WithdrawStake              [17, pool_tokens_in:u64, min_lamports_out:u64]
//!
//! Curve independence: SIMD-0759 ML-DSA-44 signers are off-curve System-owned
//! PDAs. This program never checks `is_on_curve` anywhere.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    stake::{
        instruction as stake_ix,
        program::ID as STAKE_PROGRAM_ID,
        state::{Authorized, Lockup, StakeAuthorize},
    },
    system_instruction, system_program,
    sysvar::Sysvar,
};

pub mod state;
use state::{
    config_pda, mint_pda, reserve_pda, staker_role_pda, ticket_pda, transient_stake_pda,
    validator_list_pda, validator_stake_pda, DelayedUnstakeTicket, StakePoolConfig, StakePoolError,
    StakerRole, ValidatorList, ValidatorStatus, CONFIG_SIZE, MAX_FEE_BPS, MAX_VALIDATORS,
    SEED_CONFIG, SEED_MINT, SEED_PREFIX, SEED_RESERVE, SEED_STAKER, SEED_TICKET, SEED_TRANSIENT,
    SEED_VALIDATORS, SEED_VSTAKE, STAKE_ACCOUNT_SPACE, STAKER_ROLE_SIZE, STPQSOL_DECIMALS,
    TICKET_SIZE, UNSTAKE_COOLDOWN_EPOCHS, VALIDATOR_LIST_SIZE,
};

pub const TAG_INIT_POOL: u8 = 0;
pub const TAG_DEPOSIT_PQSOL: u8 = 1;
pub const TAG_WITHDRAW_INSTANT: u8 = 2;
pub const TAG_ORDER_UNSTAKE: u8 = 3;
pub const TAG_CLAIM_UNSTAKE: u8 = 4;
pub const TAG_INJECT_REWARDS: u8 = 5;
pub const TAG_UPDATE_CONFIG: u8 = 6;
pub const TAG_ROTATE_MANAGER: u8 = 7;
pub const TAG_INIT_VALIDATOR_LIST: u8 = 8;
pub const TAG_ADD_VALIDATOR_TO_POOL: u8 = 9;
pub const TAG_INCREASE_VALIDATOR_STAKE: u8 = 10;
pub const TAG_DECREASE_VALIDATOR_STAKE: u8 = 11;
pub const TAG_HARVEST_VALIDATOR_STAKE: u8 = 12;
pub const TAG_SET_STAKER: u8 = 13;
pub const TAG_UPDATE_VALIDATOR_LIST_BALANCE: u8 = 14;
pub const TAG_REMOVE_VALIDATOR_FROM_POOL: u8 = 15;
pub const TAG_DEPOSIT_STAKE: u8 = 16;
pub const TAG_WITHDRAW_STAKE: u8 = 17;

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let (tag, rest) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    match *tag {
        TAG_INIT_POOL => ix_init_pool(program_id, accounts, rest),
        TAG_DEPOSIT_PQSOL => ix_deposit_pqsol(program_id, accounts, rest),
        TAG_WITHDRAW_INSTANT => ix_withdraw_instant(program_id, accounts, rest),
        TAG_ORDER_UNSTAKE => ix_order_unstake(program_id, accounts, rest),
        TAG_CLAIM_UNSTAKE => ix_claim_unstake(program_id, accounts, rest),
        TAG_INJECT_REWARDS => ix_inject_rewards(program_id, accounts, rest),
        TAG_UPDATE_CONFIG => ix_update_config(program_id, accounts, rest),
        TAG_ROTATE_MANAGER => ix_rotate_manager(program_id, accounts, rest),
        TAG_INIT_VALIDATOR_LIST => ix_init_validator_list(program_id, accounts, rest),
        TAG_ADD_VALIDATOR_TO_POOL => ix_add_validator_to_pool(program_id, accounts, rest),
        TAG_INCREASE_VALIDATOR_STAKE => ix_increase_validator_stake(program_id, accounts, rest),
        TAG_DECREASE_VALIDATOR_STAKE => ix_decrease_validator_stake(program_id, accounts, rest),
        TAG_HARVEST_VALIDATOR_STAKE => ix_harvest_validator_stake(program_id, accounts, rest),
        TAG_SET_STAKER => ix_set_staker(program_id, accounts, rest),
        TAG_UPDATE_VALIDATOR_LIST_BALANCE => {
            ix_update_validator_list_balance(program_id, accounts, rest)
        }
        TAG_REMOVE_VALIDATOR_FROM_POOL => ix_remove_validator_from_pool(program_id, accounts, rest),
        TAG_DEPOSIT_STAKE => ix_deposit_stake(program_id, accounts, rest),
        TAG_WITHDRAW_STAKE => ix_withdraw_stake(program_id, accounts, rest),
        _ => Err(StakePoolError::InvalidInstruction.into()),
    }
}

// ---------------------------------------------------------------------------
// Parsing & validation helpers
// ---------------------------------------------------------------------------

fn read_u16(bytes: &[u8], off: usize) -> Result<u16, ProgramError> {
    let slice = bytes
        .get(off..off + 2)
        .ok_or(ProgramError::from(StakePoolError::InvalidInstruction))?;
    let mut arr = [0u8; 2];
    arr.copy_from_slice(slice);
    Ok(u16::from_le_bytes(arr))
}

fn read_u64(bytes: &[u8], off: usize) -> Result<u64, ProgramError> {
    let slice = bytes
        .get(off..off + 8)
        .ok_or(ProgramError::from(StakePoolError::InvalidInstruction))?;
    let mut arr = [0u8; 8];
    arr.copy_from_slice(slice);
    Ok(u64::from_le_bytes(arr))
}

fn read_pubkey(bytes: &[u8], off: usize) -> Result<Pubkey, ProgramError> {
    let slice = bytes
        .get(off..off + 32)
        .ok_or(ProgramError::from(StakePoolError::InvalidInstruction))?;
    let mut arr = [0u8; 32];
    arr.copy_from_slice(slice);
    Ok(Pubkey::new_from_array(arr))
}

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(StakePoolError::BadSystemProgram.into());
    }
    Ok(())
}

fn require_token_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &spl_token::ID {
        return Err(StakePoolError::BadTokenProgram.into());
    }
    Ok(())
}

fn require_stake_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::BadStakeProgram.into());
    }
    Ok(())
}

fn load_validator_list(program_id: &Pubkey, ai: &AccountInfo) -> Result<ValidatorList, ProgramError> {
    if ai.owner != program_id {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    let (expected_vlist, _bump) = validator_list_pda(program_id);
    if ai.key != &expected_vlist {
        return Err(StakePoolError::InvalidPda.into());
    }
    ValidatorList::unpack(&ai.data.borrow())
}

fn require_fresh_pda(ai: &AccountInfo, program_id: &Pubkey) -> ProgramResult {
    if ai.owner == program_id || ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(StakePoolError::AlreadyInitialized.into());
    }
    Ok(())
}

/// Dust-safe PDA creation: supports pre-funded dust accounts as well as
/// zero-lamport fresh addresses.
fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    owner_program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if target.owner != &system_program::ID || !target.data_is_empty() {
        return Err(StakePoolError::AlreadyInitialized.into());
    }
    let rent_lamports = Rent::get()?.minimum_balance(space);
    let existing = target.lamports();
    if existing == 0 {
        let ix = system_instruction::create_account(
            payer.key,
            target.key,
            rent_lamports,
            space as u64,
            owner_program_id,
        );
        return invoke_signed(
            &ix,
            &[payer.clone(), target.clone(), system_program_ai.clone()],
            &[signer_seeds],
        );
    }
    let top_up = rent_lamports.saturating_sub(existing);
    if top_up > 0 {
        invoke(
            &system_instruction::transfer(payer.key, target.key, top_up),
            &[payer.clone(), target.clone(), system_program_ai.clone()],
        )?;
    }
    invoke_signed(
        &system_instruction::allocate(target.key, space as u64),
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    invoke_signed(
        &system_instruction::assign(target.key, owner_program_id),
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

fn load_config(program_id: &Pubkey, ai: &AccountInfo) -> Result<StakePoolConfig, ProgramError> {
    if ai.owner != program_id {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    let cfg = StakePoolConfig::unpack(&ai.data.borrow())?;
    let (expected_cfg, cfg_bump) = config_pda(program_id);
    let (expected_mint, mint_bump) = mint_pda(program_id);
    let (expected_reserve, reserve_bump) = reserve_pda(program_id);
    if ai.key != &expected_cfg
        || cfg.config_bump != cfg_bump
        || cfg.pool_mint != expected_mint
        || cfg.mint_bump != mint_bump
        || cfg.reserve_vault != expected_reserve
        || cfg.reserve_bump != reserve_bump
    {
        return Err(StakePoolError::InvalidPda.into());
    }
    Ok(cfg)
}

fn check_pool_mint(ai: &AccountInfo, cfg: &StakePoolConfig) -> ProgramResult {
    if ai.key != &cfg.pool_mint || ai.owner != &spl_token::ID {
        return Err(StakePoolError::InvalidMint.into());
    }
    let _mint = spl_token::state::Mint::unpack(&ai.data.borrow())
        .map_err(|_| ProgramError::from(StakePoolError::InvalidMint))?;
    Ok(())
}

fn check_token_account(ai: &AccountInfo, expected_mint: &Pubkey) -> ProgramResult {
    if ai.owner != &spl_token::ID {
        return Err(StakePoolError::InvalidTokenAccount.into());
    }
    let acct = spl_token::state::Account::unpack(&ai.data.borrow())
        .map_err(|_| ProgramError::from(StakePoolError::InvalidTokenAccount))?;
    if acct.mint != *expected_mint {
        return Err(StakePoolError::InvalidTokenAccount.into());
    }
    Ok(())
}

fn check_reserve_vault(ai: &AccountInfo, cfg: &StakePoolConfig) -> ProgramResult {
    if ai.key != &cfg.reserve_vault || ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(StakePoolError::InvalidPda.into());
    }
    Ok(())
}

fn require_fees_valid(deposit_fee_bps: u16, withdrawal_fee_bps: u16) -> ProgramResult {
    if deposit_fee_bps > MAX_FEE_BPS || withdrawal_fee_bps > MAX_FEE_BPS {
        return Err(StakePoolError::InvalidFeeBps.into());
    }
    Ok(())
}

fn require_not_paused(cfg: &StakePoolConfig) -> ProgramResult {
    if cfg.paused != 0 {
        return Err(StakePoolError::PoolPaused.into());
    }
    Ok(())
}

fn require_manager(cfg: &StakePoolConfig, signer: &AccountInfo) -> ProgramResult {
    if !signer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if signer.key != &cfg.manager {
        return Err(StakePoolError::Unauthorized.into());
    }
    Ok(())
}

/// Authorizes either `cfg.manager` OR the delegated `StakerRole.staker` when
/// the canonical `staker_role_pda` is provided as an optional trailing account.
fn require_manager_or_staker(
    program_id: &Pubkey,
    cfg: &StakePoolConfig,
    signer: &AccountInfo,
    staker_role_ai: Option<&AccountInfo>,
) -> ProgramResult {
    if !signer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if signer.key == &cfg.manager {
        return Ok(());
    }
    if let Some(role_ai) = staker_role_ai {
        if role_ai.owner != program_id {
            return Err(StakePoolError::InvalidAccountOwner.into());
        }
        let (expected_pda, expected_bump) = staker_role_pda(program_id);
        if role_ai.key != &expected_pda {
            return Err(StakePoolError::InvalidPda.into());
        }
        let role = StakerRole::unpack(&role_ai.data.borrow())?;
        if role.bump != expected_bump {
            return Err(StakePoolError::InvalidPda.into());
        }
        if role.staker != Pubkey::default() && signer.key == &role.staker {
            return Ok(());
        }
    }
    Err(StakePoolError::Unauthorized.into())
}

pub fn check_manager_or_staker_pubkey(
    cfg: &StakePoolConfig,
    staker_role: Option<&StakerRole>,
    signer: &Pubkey,
) -> Result<(), StakePoolError> {
    if *signer == cfg.manager {
        return Ok(());
    }
    if let Some(role) = staker_role {
        if role.staker != Pubkey::default() && *signer == role.staker {
            return Ok(());
        }
    }
    Err(StakePoolError::Unauthorized)
}

fn transfer_from_reserve<'a>(
    reserve_ai: &AccountInfo<'a>,
    dest_ai: &AccountInfo<'a>,
    system_ai: &AccountInfo<'a>,
    lamports: u64,
    reserve_bump: u8,
) -> ProgramResult {
    let min_reserve = Rent::get()?.minimum_balance(0);
    let remaining = reserve_ai
        .lamports()
        .checked_sub(lamports)
        .ok_or(StakePoolError::InsufficientReserve)?;
    if remaining < min_reserve {
        return Err(StakePoolError::InsufficientReserve.into());
    }
    let bump = [reserve_bump];
    let seeds: &[&[u8]] = &[SEED_PREFIX, SEED_RESERVE, &bump];
    invoke_signed(
        &system_instruction::transfer(reserve_ai.key, dest_ai.key, lamports),
        &[reserve_ai.clone(), dest_ai.clone(), system_ai.clone()],
        &[seeds],
    )
}

fn close_pda_account(target: &AccountInfo, recipient: &AccountInfo) -> ProgramResult {
    let target_lamports = target.lamports();
    let recipient_lamports = recipient.lamports();
    **recipient.try_borrow_mut_lamports()? = recipient_lamports
        .checked_add(target_lamports)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    **target.try_borrow_mut_lamports()? = 0;
    {
        let mut data = target.try_borrow_mut_data()?;
        data.fill(0);
    }
    target.realloc(0, false)?;
    target.assign(&system_program::ID);
    Ok(())
}

// ---------------------------------------------------------------------------
// Pure state-transition helpers (reused by unit tests & runtime entrypoints)
// ---------------------------------------------------------------------------

pub fn apply_deposit(
    cfg: &mut StakePoolConfig,
    lamports_in: u64,
    min_pool_tokens_out: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    if cfg.paused != 0 {
        return Err(StakePoolError::PoolPaused);
    }
    if lamports_in == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    let quote = cfg.quote_deposit(lamports_in)?;
    if quote.net_pool_tokens == 0 {
        return Err(StakePoolError::DepositTooSmall);
    }
    if quote.net_pool_tokens < min_pool_tokens_out {
        return Err(StakePoolError::ExceededSlippage);
    }
    cfg.total_lamports = cfg
        .total_lamports
        .checked_add(lamports_in)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.pool_token_supply = cfg
        .pool_token_supply
        .checked_add(quote.net_pool_tokens)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.last_update_epoch = epoch;
    Ok((quote.net_pool_tokens, quote.fee_pool_tokens))
}

pub fn apply_withdraw_instant(
    cfg: &mut StakePoolConfig,
    pool_tokens_in: u64,
    min_lamports_out: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    if cfg.paused != 0 {
        return Err(StakePoolError::PoolPaused);
    }
    if pool_tokens_in == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    if pool_tokens_in > cfg.pool_token_supply {
        return Err(StakePoolError::InsufficientReserve);
    }
    // Waive the withdrawal fee on the final burn so `pool_token_supply == 0`
    // strictly implies `total_lamports == 0` (prevents orphaned fee drain).
    let is_final_withdraw = pool_tokens_in == cfg.pool_token_supply;
    let quote = cfg.quote_withdraw(pool_tokens_in, !is_final_withdraw)?;
    if quote.net_lamports == 0 {
        return Err(StakePoolError::WithdrawalTooSmall);
    }
    if quote.net_lamports < min_lamports_out {
        return Err(StakePoolError::ExceededSlippage);
    }
    cfg.total_lamports = cfg
        .total_lamports
        .checked_sub(quote.net_lamports)
        .ok_or(StakePoolError::InsufficientReserve)?;
    cfg.pool_token_supply = cfg
        .pool_token_supply
        .checked_sub(pool_tokens_in)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.last_update_epoch = epoch;
    Ok((quote.net_lamports, quote.fee_lamports))
}

pub fn apply_order_unstake(
    cfg: &mut StakePoolConfig,
    pool_tokens_in: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    if cfg.paused != 0 {
        return Err(StakePoolError::PoolPaused);
    }
    if pool_tokens_in == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    if pool_tokens_in > cfg.pool_token_supply {
        return Err(StakePoolError::InsufficientReserve);
    }
    // Exact Marinade / SPL cooldown unstake: 0% instant fee.
    let quote = cfg.quote_withdraw(pool_tokens_in, false)?;
    if quote.net_lamports == 0 {
        return Err(StakePoolError::WithdrawalTooSmall);
    }
    let claimable_epoch = epoch
        .checked_add(UNSTAKE_COOLDOWN_EPOCHS)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.total_lamports = cfg
        .total_lamports
        .checked_sub(quote.net_lamports)
        .ok_or(StakePoolError::InsufficientReserve)?;
    cfg.pool_token_supply = cfg
        .pool_token_supply
        .checked_sub(pool_tokens_in)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.last_update_epoch = epoch;
    Ok((quote.net_lamports, claimable_epoch))
}

pub fn apply_inject_rewards(
    cfg: &mut StakePoolConfig,
    lamports_in: u64,
    epoch: u64,
) -> Result<u64, StakePoolError> {
    if lamports_in == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    if cfg.pool_token_supply == 0 {
        return Err(StakePoolError::EmptyPool);
    }
    cfg.total_lamports = cfg
        .total_lamports
        .checked_add(lamports_in)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.total_rewards_injected = cfg
        .total_rewards_injected
        .checked_add(lamports_in)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    cfg.last_update_epoch = epoch;
    cfg.exchange_rate_e9()
}

/// Splits an escrowed delayed-unstake ticket PDA's lamports into the exact
/// payout sent to `destination` and the rent-exempt refund returned to `owner`.
pub fn settle_ticket_lamports(
    ticket_lamports: u64,
    ticket_amount: u64,
) -> Result<(u64, u64), StakePoolError> {
    let rent_refund = ticket_lamports
        .checked_sub(ticket_amount)
        .ok_or(StakePoolError::InsufficientReserve)?;
    Ok((ticket_amount, rent_refund))
}

pub fn check_ticket_claimable(
    ticket: &DelayedUnstakeTicket,
    owner: &Pubkey,
    ticket_id: u64,
    current_epoch: u64,
) -> Result<(), StakePoolError> {
    if ticket.owner != *owner {
        return Err(StakePoolError::InvalidTicketOwner);
    }
    if ticket.ticket_id != ticket_id {
        return Err(StakePoolError::InvalidTicketId);
    }
    if current_epoch < ticket.claimable_epoch {
        return Err(StakePoolError::TicketNotClaimable);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 0: InitPool
// [0, deposit_fee_bps:u16, withdrawal_fee_bps:u16]
// ---------------------------------------------------------------------------

fn ix_init_pool(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 4 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let deposit_fee_bps = read_u16(data, 0)?;
    let withdrawal_fee_bps = read_u16(data, 2)?;
    require_fees_valid(deposit_fee_bps, withdrawal_fee_bps)?;

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let fee_account_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !manager_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_token_program(token_program_ai)?;
    require_system_program(system_ai)?;

    let (expected_cfg, config_bump) = config_pda(program_id);
    let (expected_mint, mint_bump) = mint_pda(program_id);
    let (expected_reserve, reserve_bump) = reserve_pda(program_id);
    if config_ai.key != &expected_cfg
        || mint_ai.key != &expected_mint
        || reserve_ai.key != &expected_reserve
    {
        return Err(StakePoolError::InvalidPda.into());
    }
    require_fresh_pda(config_ai, program_id)?;
    if mint_ai.owner != &system_program::ID || !mint_ai.data_is_empty() {
        return Err(StakePoolError::AlreadyInitialized.into());
    }
    if reserve_ai.owner != &system_program::ID || !reserve_ai.data_is_empty() {
        return Err(StakePoolError::AlreadyInitialized.into());
    }

    // Create StakePoolConfig PDA (dust-safe).
    let cfg_bump_arr = [config_bump];
    create_pda_account(
        manager_ai,
        config_ai,
        system_ai,
        program_id,
        CONFIG_SIZE,
        &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr],
    )?;

    // Create stPQSOL SPL Mint PDA (dust-safe, 9 decimals, mint auth = config PDA, no freeze auth).
    let mint_bump_arr = [mint_bump];
    create_pda_account(
        manager_ai,
        mint_ai,
        system_ai,
        &spl_token::ID,
        spl_token::state::Mint::LEN,
        &[SEED_PREFIX, SEED_MINT, &mint_bump_arr],
    )?;
    let init_mint_ix = spl_token::instruction::initialize_mint2(
        &spl_token::ID,
        mint_ai.key,
        config_ai.key,
        None,
        STPQSOL_DECIMALS,
    )?;
    invoke(&init_mint_ix, &[mint_ai.clone(), token_program_ai.clone()])?;

    // Seed reserve_vault 0-byte system PDA with rent-exempt minimum so it can never hit
    // InsufficientFundsForRent on withdrawal.
    let min_reserve = Rent::get()?.minimum_balance(0);
    let existing_reserve = reserve_ai.lamports();
    if existing_reserve < min_reserve {
        invoke(
            &system_instruction::transfer(
                manager_ai.key,
                reserve_ai.key,
                min_reserve - existing_reserve,
            ),
            &[manager_ai.clone(), reserve_ai.clone(), system_ai.clone()],
        )?;
    }

    let epoch = Clock::get()?.epoch;
    let cfg = StakePoolConfig {
        manager: *manager_ai.key,
        pool_mint: *mint_ai.key,
        reserve_vault: *reserve_ai.key,
        fee_account: *fee_account_ai.key,
        total_lamports: 0,
        pool_token_supply: 0,
        total_rewards_injected: 0,
        deposit_fee_bps,
        withdrawal_fee_bps,
        last_update_epoch: epoch,
        paused: 0,
        config_bump,
        mint_bump,
        reserve_bump,
    };
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_INIT:{}:{}:{}:{}:{}",
        cfg.manager,
        cfg.pool_mint,
        cfg.reserve_vault,
        cfg.deposit_fee_bps,
        cfg.withdrawal_fee_bps
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 1: DepositPqsol
// [1, lamports_in:u64, min_pool_tokens_out:u64]
// ---------------------------------------------------------------------------

fn ix_deposit_pqsol(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 16 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let lamports_in = read_u64(data, 0)?;
    let min_pool_tokens_out = read_u64(data, 8)?;

    let mut it = accounts.iter();
    let user_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let user_token_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !user_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_token_program(token_program_ai)?;
    require_system_program(system_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_pool_mint(mint_ai, &cfg)?;
    check_reserve_vault(reserve_ai, &cfg)?;
    check_token_account(user_token_ai, &cfg.pool_mint)?;

    let epoch = Clock::get()?.epoch;
    let (net_tokens, _fee_tokens) =
        apply_deposit(&mut cfg, lamports_in, min_pool_tokens_out, epoch)?;

    invoke(
        &system_instruction::transfer(user_ai.key, reserve_ai.key, lamports_in),
        &[user_ai.clone(), reserve_ai.clone(), system_ai.clone()],
    )?;

    let cfg_bump = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump];
    let mint_ix = spl_token::instruction::mint_to(
        &spl_token::ID,
        mint_ai.key,
        user_token_ai.key,
        config_ai.key,
        &[],
        net_tokens,
    )?;
    invoke_signed(
        &mint_ix,
        &[
            mint_ai.clone(),
            user_token_ai.clone(),
            config_ai.clone(),
            token_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;
    msg!(
        "PQ_STAKE_DEPOSIT:{}:{}:{}",
        user_ai.key,
        lamports_in,
        net_tokens
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 2: WithdrawInstant
// [2, pool_tokens_in:u64, min_lamports_out:u64]
// ---------------------------------------------------------------------------

fn ix_withdraw_instant(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 16 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let pool_tokens_in = read_u64(data, 0)?;
    let min_lamports_out = read_u64(data, 8)?;

    let mut it = accounts.iter();
    let user_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let user_token_ai = next_account_info(&mut it)?;
    let destination_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !user_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_token_program(token_program_ai)?;
    require_system_program(system_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_pool_mint(mint_ai, &cfg)?;
    check_reserve_vault(reserve_ai, &cfg)?;
    check_token_account(user_token_ai, &cfg.pool_mint)?;

    let epoch = Clock::get()?.epoch;
    let (net_lamports, _fee_lamports) =
        apply_withdraw_instant(&mut cfg, pool_tokens_in, min_lamports_out, epoch)?;

    let burn_ix = spl_token::instruction::burn(
        &spl_token::ID,
        user_token_ai.key,
        mint_ai.key,
        user_ai.key,
        &[],
        pool_tokens_in,
    )?;
    invoke(
        &burn_ix,
        &[
            user_token_ai.clone(),
            mint_ai.clone(),
            user_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    transfer_from_reserve(
        reserve_ai,
        destination_ai,
        system_ai,
        net_lamports,
        cfg.reserve_bump,
    )?;

    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;
    msg!(
        "PQ_STAKE_WITHDRAW:{}:{}:{}",
        user_ai.key,
        pool_tokens_in,
        net_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 3: OrderUnstake
// [3, ticket_id:u64, pool_tokens_in:u64]
// ---------------------------------------------------------------------------

fn ix_order_unstake(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 16 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let ticket_id = read_u64(data, 0)?;
    let pool_tokens_in = read_u64(data, 8)?;

    let mut it = accounts.iter();
    let owner_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let ticket_ai = next_account_info(&mut it)?;
    let owner_token_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !owner_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_token_program(token_program_ai)?;
    require_system_program(system_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_pool_mint(mint_ai, &cfg)?;
    check_reserve_vault(reserve_ai, &cfg)?;
    check_token_account(owner_token_ai, &cfg.pool_mint)?;

    let (expected_ticket, ticket_bump) = ticket_pda(program_id, owner_ai.key, ticket_id);
    if ticket_ai.key != &expected_ticket {
        return Err(StakePoolError::InvalidPda.into());
    }
    require_fresh_pda(ticket_ai, program_id)?;

    let epoch = Clock::get()?.epoch;
    let (lamports_amount, claimable_epoch) =
        apply_order_unstake(&mut cfg, pool_tokens_in, epoch)?;

    let burn_ix = spl_token::instruction::burn(
        &spl_token::ID,
        owner_token_ai.key,
        mint_ai.key,
        owner_ai.key,
        &[],
        pool_tokens_in,
    )?;
    invoke(
        &burn_ix,
        &[
            owner_token_ai.clone(),
            mint_ai.clone(),
            owner_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    let ticket_id_bytes = ticket_id.to_le_bytes();
    let bump_arr = [ticket_bump];
    create_pda_account(
        owner_ai,
        ticket_ai,
        system_ai,
        program_id,
        TICKET_SIZE,
        &[
            SEED_PREFIX,
            SEED_TICKET,
            owner_ai.key.as_ref(),
            &ticket_id_bytes,
            &bump_arr,
        ],
    )?;

    // Escrow the full delayed-unstake payout inside the ticket PDA so neither
    // WithdrawInstant nor IncreaseValidatorStake can ever starve matured claims.
    transfer_from_reserve(
        reserve_ai,
        ticket_ai,
        system_ai,
        lamports_amount,
        cfg.reserve_bump,
    )?;

    let ticket = DelayedUnstakeTicket {
        owner: *owner_ai.key,
        ticket_id,
        lamports_amount,
        created_epoch: epoch,
        claimable_epoch,
        bump: ticket_bump,
    };
    ticket.pack(&mut ticket_ai.try_borrow_mut_data()?)?;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_ORDER_UNSTAKE:{}:{}:{}:{}:{}",
        owner_ai.key,
        ticket_id,
        pool_tokens_in,
        lamports_amount,
        claimable_epoch
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 4: ClaimUnstake
// [4, ticket_id:u64]
// ---------------------------------------------------------------------------

fn ix_claim_unstake(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 8 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let ticket_id = read_u64(data, 0)?;

    let mut it = accounts.iter();
    let owner_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let ticket_ai = next_account_info(&mut it)?;
    let destination_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !owner_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_program(system_ai)?;

    let cfg = load_config(program_id, config_ai)?;
    check_reserve_vault(reserve_ai, &cfg)?;

    if ticket_ai.owner != program_id {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    let ticket = DelayedUnstakeTicket::unpack(&ticket_ai.data.borrow())?;
    let (expected_ticket, expected_bump) = ticket_pda(program_id, owner_ai.key, ticket_id);
    if ticket_ai.key != &expected_ticket || ticket.bump != expected_bump {
        return Err(StakePoolError::InvalidPda.into());
    }
    let epoch = Clock::get()?.epoch;
    check_ticket_claimable(&ticket, owner_ai.key, ticket_id, epoch)?;

    // Pay escrowed ticket.lamports_amount directly from ticket_ai to destination
    // and refund remaining rent-exempt lamports to owner_ai (never debits reserve_ai).
    let (payout, rent_refund) = settle_ticket_lamports(ticket_ai.lamports(), ticket.lamports_amount)?;
    **destination_ai.try_borrow_mut_lamports()? = destination_ai
        .lamports()
        .checked_add(payout)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    **ticket_ai.try_borrow_mut_lamports()? = rent_refund;
    close_pda_account(ticket_ai, owner_ai)?;

    msg!(
        "PQ_STAKE_CLAIM_UNSTAKE:{}:{}:{}",
        owner_ai.key,
        ticket_id,
        ticket.lamports_amount
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 5: InjectRewards (Permissionless — 70% Ecosystem Fee Loop!)
// [5, lamports_in:u64]
// ---------------------------------------------------------------------------

fn ix_inject_rewards(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 8 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let lamports_in = read_u64(data, 0)?;

    let mut it = accounts.iter();
    let funder_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !funder_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_program(system_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_reserve_vault(reserve_ai, &cfg)?;

    let epoch = Clock::get()?.epoch;
    let new_rate_e9 = apply_inject_rewards(&mut cfg, lamports_in, epoch)?;

    invoke(
        &system_instruction::transfer(funder_ai.key, reserve_ai.key, lamports_in),
        &[funder_ai.clone(), reserve_ai.clone(), system_ai.clone()],
    )?;

    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;
    msg!(
        "PQ_STAKE_REWARDS:{}:{}:{}",
        funder_ai.key,
        lamports_in,
        new_rate_e9
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 6: UpdateConfig (Manager only)
// [6, deposit_fee_bps:u16, withdrawal_fee_bps:u16, paused:u8]
// ---------------------------------------------------------------------------

fn ix_update_config(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 5 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let deposit_fee_bps = read_u16(data, 0)?;
    let withdrawal_fee_bps = read_u16(data, 2)?;
    let paused = data[4];
    require_fees_valid(deposit_fee_bps, withdrawal_fee_bps)?;
    if paused > 1 {
        return Err(StakePoolError::InvalidPausedFlag.into());
    }

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;

    let mut cfg = load_config(program_id, config_ai)?;
    require_manager(&cfg, manager_ai)?;

    cfg.deposit_fee_bps = deposit_fee_bps;
    cfg.withdrawal_fee_bps = withdrawal_fee_bps;
    cfg.paused = paused;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_CONFIG_UPDATE:{}:{}:{}",
        deposit_fee_bps,
        withdrawal_fee_bps,
        paused
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 7: RotateManager (Manager only; supports off-curve ML-DSA-44 PDAs)
// [7, new_manager:32]
// ---------------------------------------------------------------------------

fn ix_rotate_manager(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 32 {
        return Err(StakePoolError::InvalidInstruction.into());
    }
    let new_manager = read_pubkey(data, 0)?;
    if new_manager == Pubkey::default() {
        return Err(StakePoolError::InvalidManager.into());
    }

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;

    let mut cfg = load_config(program_id, config_ai)?;
    require_manager(&cfg, manager_ai)?;
    require_not_paused(&cfg)?;

    let old_manager = cfg.manager;
    cfg.manager = new_manager;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!("PQ_STAKE_ROTATE_MANAGER:{}:{}", old_manager, new_manager);
    Ok(())
}

// ---------------------------------------------------------------------------
// Multi-validator Stake Program CPI helpers & parsers (Tags 8..=12)
// ---------------------------------------------------------------------------

pub fn parse_init_validator_list(data: &[u8]) -> Result<(), StakePoolError> {
    if !data.is_empty() {
        return Err(StakePoolError::InvalidInstruction);
    }
    Ok(())
}

pub fn parse_add_validator_to_pool(data: &[u8]) -> Result<(), StakePoolError> {
    if !data.is_empty() {
        return Err(StakePoolError::InvalidInstruction);
    }
    Ok(())
}

pub fn parse_increase_validator_stake(data: &[u8]) -> Result<(u64, Option<u64>), StakePoolError> {
    if data.len() == 8 {
        let lamports = read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)?;
        return Ok((lamports, None));
    }
    if data.len() == 16 {
        let lamports = read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)?;
        let transient_seed = read_u64(data, 8).map_err(|_| StakePoolError::InvalidInstruction)?;
        return Ok((lamports, Some(transient_seed)));
    }
    Err(StakePoolError::InvalidInstruction)
}

pub fn parse_decrease_validator_stake(data: &[u8]) -> Result<(), StakePoolError> {
    if !data.is_empty() {
        return Err(StakePoolError::InvalidInstruction);
    }
    Ok(())
}

pub fn parse_harvest_validator_stake(data: &[u8]) -> Result<u64, StakePoolError> {
    if data.len() != 8 {
        return Err(StakePoolError::InvalidInstruction);
    }
    read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)
}

pub fn apply_increase_validator_stake(
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    lamports: u64,
    epoch: u64,
) -> Result<u64, StakePoolError> {
    if lamports == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &mut list.entries[idx];
    entry.active_stake_lamports = entry
        .active_stake_lamports
        .checked_add(lamports)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    entry.last_update_epoch = epoch;
    entry.status = ValidatorStatus::Active as u8;
    Ok(entry.active_stake_lamports)
}

pub fn apply_increase_validator_stake_transient(
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    lamports: u64,
    epoch: u64,
) -> Result<u64, StakePoolError> {
    if lamports == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &mut list.entries[idx];
    entry.transient_stake_lamports = entry
        .transient_stake_lamports
        .checked_add(lamports)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    entry.last_update_epoch = epoch;
    entry.status = ValidatorStatus::Active as u8;
    Ok(entry.transient_stake_lamports)
}

pub fn apply_decrease_validator_stake(
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    epoch: u64,
) -> Result<u64, StakePoolError> {
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &mut list.entries[idx];
    entry.status = ValidatorStatus::Deactivating as u8;
    entry.last_update_epoch = epoch;
    Ok(entry.active_stake_lamports)
}

/// Harvests withdrawn stake back into the reserve vault. Any amount withdrawn
/// above the tracked `active_stake_lamports` represents real on-chain staking
/// rewards surplus and is added to `cfg.total_lamports` and
/// `cfg.total_rewards_injected`, raising the `stPQSOL` exchange rate.
pub fn apply_harvest_validator_stake(
    cfg: &mut StakePoolConfig,
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    lamports: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    if lamports == 0 {
        return Err(StakePoolError::ZeroAmount);
    }
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &mut list.entries[idx];
    let surplus = if lamports > entry.active_stake_lamports {
        let s = lamports - entry.active_stake_lamports;
        entry.active_stake_lamports = 0;
        s
    } else {
        entry.active_stake_lamports -= lamports;
        0
    };
    if entry.active_stake_lamports == 0 {
        entry.status = ValidatorStatus::Inactive as u8;
    }
    entry.last_update_epoch = epoch;
    if surplus > 0 {
        cfg.total_lamports = cfg
            .total_lamports
            .checked_add(surplus)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        cfg.total_rewards_injected = cfg
            .total_rewards_injected
            .checked_add(surplus)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
    }
    cfg.last_update_epoch = epoch;
    Ok((entry.active_stake_lamports, surplus))
}

// ---------------------------------------------------------------------------
// Tag 8: InitValidatorList (Manager only; dust-safe PDA creation)
// [8]
// ---------------------------------------------------------------------------

fn ix_init_validator_list(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    parse_init_validator_list(data)?;

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    require_system_program(system_ai)?;
    let cfg = load_config(program_id, config_ai)?;
    require_manager(&cfg, manager_ai)?;

    let (expected_vlist, vlist_bump) = validator_list_pda(program_id);
    if vlist_ai.key != &expected_vlist {
        return Err(StakePoolError::InvalidPda.into());
    }
    require_fresh_pda(vlist_ai, program_id)?;

    let bump_arr = [vlist_bump];
    create_pda_account(
        manager_ai,
        vlist_ai,
        system_ai,
        program_id,
        VALIDATOR_LIST_SIZE,
        &[SEED_PREFIX, SEED_VALIDATORS, &bump_arr],
    )?;

    let vlist = ValidatorList::new(MAX_VALIDATORS as u32);
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_VLIST_INIT:{}:{}",
        vlist_ai.key,
        vlist.max_validators
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 9: AddValidatorToPool (Manager only)
// [9]
// ---------------------------------------------------------------------------

fn ix_add_validator_to_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    parse_add_validator_to_pool(data)?;

    let mut it = accounts.iter();
    let authority_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let staker_role_ai = it.next();

    let cfg = load_config(program_id, config_ai)?;
    require_manager_or_staker(program_id, &cfg, authority_ai, staker_role_ai)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake {
        return Err(StakePoolError::InvalidPda.into());
    }

    let epoch = Clock::get()?.epoch;
    let idx = vlist.add_validator(*vote_ai.key, expected_vstake, epoch)?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_VALIDATOR_ADD:{}:{}:{}",
        vote_ai.key,
        expected_vstake,
        idx
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 10: IncreaseValidatorStake (Manager only; real Stake Program CPI)
// [10, lamports:u64 LE]                      -> initial delegation into vstake PDA
// [10, lamports:u64 LE, transient_seed:u64]  -> incremental delegation via transient PDA
// ---------------------------------------------------------------------------

fn ix_increase_validator_stake(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let (lamports, transient_seed_opt) = parse_increase_validator_stake(data)?;
    if lamports == 0 {
        return Err(StakePoolError::ZeroAmount.into());
    }

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let rent_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_history_ai = next_account_info(&mut it)?;
    let stake_config_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    require_stake_program(stake_program_ai)?;
    require_system_program(system_ai)?;

    let cfg = load_config(program_id, config_ai)?;
    let next_opt = it.next();
    let (transient_ai_opt, staker_role_ai_opt) = if transient_seed_opt.is_some() {
        (next_opt, it.next())
    } else {
        (None, next_opt)
    };
    require_manager_or_staker(program_id, &cfg, manager_ai, staker_role_ai_opt)?;
    check_reserve_vault(reserve_ai, &cfg)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    if vlist.find_index(vote_ai.key).is_none() {
        return Err(StakePoolError::ValidatorNotFound.into());
    }
    let (expected_vstake, vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake {
        return Err(StakePoolError::InvalidPda.into());
    }

    let cfg_bump_arr = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
    let epoch = Clock::get()?.epoch;

    // Initial delegation when canonical vstake PDA is still System-owned & empty.
    if vstake_ai.owner == &system_program::ID {
        if !vstake_ai.data_is_empty() {
            return Err(StakePoolError::AlreadyInitialized.into());
        }
        transfer_from_reserve(reserve_ai, vstake_ai, system_ai, lamports, cfg.reserve_bump)?;
        let min_stake_rent = Rent::get()?.minimum_balance(STAKE_ACCOUNT_SPACE);
        if vstake_ai.lamports() < min_stake_rent {
            return Err(StakePoolError::InsufficientReserve.into());
        }
        let vstake_bump_arr = [vstake_bump];
        let vstake_seeds: &[&[u8]] = &[
            SEED_PREFIX,
            SEED_VSTAKE,
            vote_ai.key.as_ref(),
            &vstake_bump_arr,
        ];
        invoke_signed(
            &system_instruction::allocate(vstake_ai.key, STAKE_ACCOUNT_SPACE as u64),
            &[vstake_ai.clone(), system_ai.clone()],
            &[vstake_seeds],
        )?;
        invoke_signed(
            &system_instruction::assign(vstake_ai.key, &STAKE_PROGRAM_ID),
            &[vstake_ai.clone(), system_ai.clone()],
            &[vstake_seeds],
        )?;
        let authorized = Authorized {
            staker: *config_ai.key,
            withdrawer: *config_ai.key,
        };
        let init_ix = stake_ix::initialize(vstake_ai.key, &authorized, &Lockup::default());
        invoke(
            &init_ix,
            &[vstake_ai.clone(), rent_ai.clone(), stake_program_ai.clone()],
        )?;
        let delegate_ix = stake_ix::delegate_stake(vstake_ai.key, config_ai.key, vote_ai.key);
        invoke_signed(
            &delegate_ix,
            &[
                vstake_ai.clone(),
                vote_ai.clone(),
                clock_ai.clone(),
                stake_history_ai.clone(),
                stake_config_ai.clone(),
                config_ai.clone(),
                stake_program_ai.clone(),
            ],
            &[cfg_seeds],
        )?;

        let total_active = apply_increase_validator_stake(&mut vlist, vote_ai.key, lamports, epoch)?;
        vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

        msg!(
            "PQ_STAKE_VALIDATOR_INCREASE:{}:{}:{}",
            vote_ai.key,
            lamports,
            total_active
        );
        return Ok(());
    }

    if vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }

    // Incremental delegation: vstake PDA is already Stake-owned/delegated, so allocate
    // a deterministic transient stake PDA (["pq-stake-pool", "transient", vote, seed_le8])
    // matching upstream solana-program/stake-pool.
    let transient_seed = transient_seed_opt.ok_or(StakePoolError::StakeAlreadyDelegated)?;
    let transient_ai = transient_ai_opt
        .ok_or_else(|| ProgramError::from(StakePoolError::InvalidTransientStake))?;
    let (expected_transient, transient_bump) =
        transient_stake_pda(program_id, vote_ai.key, transient_seed);
    if transient_ai.key != &expected_transient {
        return Err(StakePoolError::InvalidPda.into());
    }
    if transient_ai.owner != &system_program::ID || !transient_ai.data_is_empty() {
        return Err(StakePoolError::AlreadyInitialized.into());
    }

    transfer_from_reserve(reserve_ai, transient_ai, system_ai, lamports, cfg.reserve_bump)?;
    let min_stake_rent = Rent::get()?.minimum_balance(STAKE_ACCOUNT_SPACE);
    if transient_ai.lamports() < min_stake_rent {
        return Err(StakePoolError::InsufficientReserve.into());
    }

    let seed_bytes = transient_seed.to_le_bytes();
    let transient_bump_arr = [transient_bump];
    let transient_seeds: &[&[u8]] = &[
        SEED_PREFIX,
        SEED_TRANSIENT,
        vote_ai.key.as_ref(),
        &seed_bytes,
        &transient_bump_arr,
    ];
    invoke_signed(
        &system_instruction::allocate(transient_ai.key, STAKE_ACCOUNT_SPACE as u64),
        &[transient_ai.clone(), system_ai.clone()],
        &[transient_seeds],
    )?;
    invoke_signed(
        &system_instruction::assign(transient_ai.key, &STAKE_PROGRAM_ID),
        &[transient_ai.clone(), system_ai.clone()],
        &[transient_seeds],
    )?;
    let authorized = Authorized {
        staker: *config_ai.key,
        withdrawer: *config_ai.key,
    };
    let init_ix = stake_ix::initialize(transient_ai.key, &authorized, &Lockup::default());
    invoke(
        &init_ix,
        &[transient_ai.clone(), rent_ai.clone(), stake_program_ai.clone()],
    )?;
    let delegate_ix = stake_ix::delegate_stake(transient_ai.key, config_ai.key, vote_ai.key);
    invoke_signed(
        &delegate_ix,
        &[
            transient_ai.clone(),
            vote_ai.clone(),
            clock_ai.clone(),
            stake_history_ai.clone(),
            stake_config_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    let total_transient =
        apply_increase_validator_stake_transient(&mut vlist, vote_ai.key, lamports, epoch)?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_VALIDATOR_INCREASE_TRANSIENT:{}:{}:{}:{}",
        vote_ai.key,
        transient_seed,
        lamports,
        total_transient
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 11: DecreaseValidatorStake (Manager only; Stake Program deactivate CPI)
// [11]
// ---------------------------------------------------------------------------

fn ix_decrease_validator_stake(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    parse_decrease_validator_stake(data)?;

    let mut it = accounts.iter();
    let authority_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;
    let staker_role_ai = it.next();

    require_stake_program(stake_program_ai)?;
    let cfg = load_config(program_id, config_ai)?;
    require_manager_or_staker(program_id, &cfg, authority_ai, staker_role_ai)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake {
        return Err(StakePoolError::InvalidPda.into());
    }
    if vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    if vlist.find_index(vote_ai.key).is_none() {
        return Err(StakePoolError::ValidatorNotFound.into());
    }

    let cfg_bump_arr = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
    let deactivate_ix = stake_ix::deactivate_stake(vstake_ai.key, config_ai.key);
    invoke_signed(
        &deactivate_ix,
        &[
            vstake_ai.clone(),
            clock_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    let epoch = Clock::get()?.epoch;
    let remaining = apply_decrease_validator_stake(&mut vlist, vote_ai.key, epoch)?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

    msg!("PQ_STAKE_VALIDATOR_DECREASE:{}:{}", vote_ai.key, remaining);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 12: HarvestValidatorStake (Manager only; Stake Program withdraw CPI)
// [12, lamports:u64 LE]
// ---------------------------------------------------------------------------

fn ix_harvest_validator_stake(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let lamports = parse_harvest_validator_stake(data)?;
    if lamports == 0 {
        return Err(StakePoolError::ZeroAmount.into());
    }

    let mut it = accounts.iter();
    let authority_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let reserve_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_history_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;
    let staker_role_ai = it.next();

    require_stake_program(stake_program_ai)?;
    let mut cfg = load_config(program_id, config_ai)?;
    require_manager_or_staker(program_id, &cfg, authority_ai, staker_role_ai)?;
    check_reserve_vault(reserve_ai, &cfg)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake {
        return Err(StakePoolError::InvalidPda.into());
    }
    if vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    if vlist.find_index(vote_ai.key).is_none() {
        return Err(StakePoolError::ValidatorNotFound.into());
    }

    let cfg_bump_arr = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
    let withdraw_ix = stake_ix::withdraw(
        vstake_ai.key,
        config_ai.key,
        reserve_ai.key,
        lamports,
        None,
    );
    invoke_signed(
        &withdraw_ix,
        &[
            vstake_ai.clone(),
            reserve_ai.clone(),
            clock_ai.clone(),
            stake_history_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    let epoch = Clock::get()?.epoch;
    let (new_active, surplus) =
        apply_harvest_validator_stake(&mut cfg, &mut vlist, vote_ai.key, lamports, epoch)?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_VALIDATOR_HARVEST:{}:{}:{}:{}",
        vote_ai.key,
        lamports,
        new_active,
        surplus
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Complete Parity Parsers & Pure State Transitions (Tags 13..=17)
// ---------------------------------------------------------------------------

pub fn parse_set_staker(data: &[u8]) -> Result<Pubkey, StakePoolError> {
    if data.len() != 32 {
        return Err(StakePoolError::InvalidInstruction);
    }
    read_pubkey(data, 0).map_err(|_| StakePoolError::InvalidInstruction)
}

pub fn parse_update_validator_list_balance(data: &[u8]) -> Result<u64, StakePoolError> {
    if data.len() != 8 {
        return Err(StakePoolError::InvalidInstruction);
    }
    read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)
}

pub fn parse_remove_validator_from_pool(data: &[u8]) -> Result<(), StakePoolError> {
    if !data.is_empty() {
        return Err(StakePoolError::InvalidInstruction);
    }
    Ok(())
}

pub fn parse_deposit_stake(data: &[u8]) -> Result<u64, StakePoolError> {
    if data.len() != 8 {
        return Err(StakePoolError::InvalidInstruction);
    }
    read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)
}

pub fn parse_withdraw_stake(data: &[u8]) -> Result<(u64, u64), StakePoolError> {
    if data.len() != 16 {
        return Err(StakePoolError::InvalidInstruction);
    }
    let pool_tokens_in = read_u64(data, 0).map_err(|_| StakePoolError::InvalidInstruction)?;
    let min_lamports_out = read_u64(data, 8).map_err(|_| StakePoolError::InvalidInstruction)?;
    Ok((pool_tokens_in, min_lamports_out))
}

pub fn apply_update_validator_balance(
    cfg: &mut StakePoolConfig,
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    merged_lamports: u64,
    vstake_lamports_after: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &mut list.entries[idx];
    let moved = merged_lamports.min(entry.transient_stake_lamports);
    entry.transient_stake_lamports = entry
        .transient_stake_lamports
        .checked_sub(moved)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    entry.active_stake_lamports = entry
        .active_stake_lamports
        .checked_add(moved)
        .ok_or(StakePoolError::ArithmeticOverflow)?;

    let surplus = if vstake_lamports_after > entry.active_stake_lamports {
        let s = vstake_lamports_after - entry.active_stake_lamports;
        entry.active_stake_lamports = vstake_lamports_after;
        s
    } else {
        0
    };
    if entry.active_stake_lamports > 0 {
        entry.status = ValidatorStatus::Active as u8;
    }
    entry.last_update_epoch = epoch;

    if surplus > 0 {
        cfg.total_lamports = cfg
            .total_lamports
            .checked_add(surplus)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        cfg.total_rewards_injected = cfg
            .total_rewards_injected
            .checked_add(surplus)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
    }
    cfg.last_update_epoch = epoch;
    Ok((entry.active_stake_lamports, surplus))
}

pub fn apply_remove_validator(
    list: &mut ValidatorList,
    vote_account: &Pubkey,
) -> Result<usize, StakePoolError> {
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let entry = &list.entries[idx];
    if entry.active_stake_lamports != 0 || entry.transient_stake_lamports != 0 {
        return Err(StakePoolError::ValidatorHasStake);
    }
    list.entries.swap_remove(idx);
    list.count = list.entries.len() as u32;
    Ok(idx)
}

pub fn apply_deposit_stake(
    cfg: &mut StakePoolConfig,
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    deposited_lamports: u64,
    min_pool_tokens_out: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let (net_tokens, fee_tokens) =
        apply_deposit(cfg, deposited_lamports, min_pool_tokens_out, epoch)?;
    let entry = &mut list.entries[idx];
    entry.active_stake_lamports = entry
        .active_stake_lamports
        .checked_add(deposited_lamports)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    entry.last_update_epoch = epoch;
    entry.status = ValidatorStatus::Active as u8;
    Ok((net_tokens, fee_tokens))
}

pub fn apply_withdraw_stake(
    cfg: &mut StakePoolConfig,
    list: &mut ValidatorList,
    vote_account: &Pubkey,
    pool_tokens_in: u64,
    min_lamports_out: u64,
    epoch: u64,
) -> Result<(u64, u64), StakePoolError> {
    let idx = list
        .find_index(vote_account)
        .ok_or(StakePoolError::ValidatorNotFound)?;
    let quote = {
        let is_final = pool_tokens_in == cfg.pool_token_supply;
        if pool_tokens_in == 0 {
            return Err(StakePoolError::ZeroAmount);
        }
        if pool_tokens_in > cfg.pool_token_supply {
            return Err(StakePoolError::InsufficientReserve);
        }
        cfg.quote_withdraw(pool_tokens_in, !is_final)?
    };
    if list.entries[idx].active_stake_lamports < quote.net_lamports {
        return Err(StakePoolError::InsufficientValidatorStake);
    }
    let (net_lamports, fee_lamports) =
        apply_withdraw_instant(cfg, pool_tokens_in, min_lamports_out, epoch)?;
    let entry = &mut list.entries[idx];
    entry.active_stake_lamports = entry
        .active_stake_lamports
        .checked_sub(net_lamports)
        .ok_or(StakePoolError::InsufficientValidatorStake)?;
    if entry.active_stake_lamports == 0 && entry.transient_stake_lamports == 0 {
        entry.status = ValidatorStatus::Inactive as u8;
    }
    entry.last_update_epoch = epoch;
    Ok((net_lamports, fee_lamports))
}

// ---------------------------------------------------------------------------
// Tag 13: SetStaker (Manager only; creates/updates StakerRole PDA)
// [13, new_staker:32]
// ---------------------------------------------------------------------------

fn ix_set_staker(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let new_staker = parse_set_staker(data)?;
    if new_staker == Pubkey::default() {
        return Err(StakePoolError::InvalidStaker.into());
    }

    let mut it = accounts.iter();
    let manager_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let staker_role_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    require_system_program(system_ai)?;
    let cfg = load_config(program_id, config_ai)?;
    require_manager(&cfg, manager_ai)?;

    let (expected_pda, bump) = staker_role_pda(program_id);
    if staker_role_ai.key != &expected_pda {
        return Err(StakePoolError::InvalidPda.into());
    }

    if staker_role_ai.owner == &system_program::ID && staker_role_ai.data_is_empty() {
        let bump_arr = [bump];
        create_pda_account(
            manager_ai,
            staker_role_ai,
            system_ai,
            program_id,
            STAKER_ROLE_SIZE,
            &[SEED_PREFIX, SEED_STAKER, &bump_arr],
        )?;
    } else if staker_role_ai.owner != program_id {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }

    let role = StakerRole {
        staker: new_staker,
        bump,
    };
    role.pack(&mut staker_role_ai.try_borrow_mut_data()?)?;

    msg!("PQ_STAKE_SET_STAKER:{}", new_staker);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 14: UpdateValidatorListBalance (Permissionless crank: merge transient
//         stake & credit staking reward surplus to total_lamports)
// [14, transient_seed:u64]
// ---------------------------------------------------------------------------

fn ix_update_validator_list_balance(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let transient_seed = parse_update_validator_list_balance(data)?;

    let mut it = accounts.iter();
    let authority_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let transient_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_history_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;

    if !authority_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_stake_program(stake_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake || vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidPda.into());
    }
    let (expected_transient, _t_bump) =
        transient_stake_pda(program_id, vote_ai.key, transient_seed);
    if transient_ai.key != &expected_transient {
        return Err(StakePoolError::InvalidPda.into());
    }
    if vlist.find_index(vote_ai.key).is_none() {
        return Err(StakePoolError::ValidatorNotFound.into());
    }

    let mut merged_lamports = 0u64;
    if transient_ai.owner == &STAKE_PROGRAM_ID && transient_ai.lamports() > 0 {
        merged_lamports = transient_ai.lamports();
        let cfg_bump_arr = [cfg.config_bump];
        let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
        let merge_ixs = stake_ix::merge(vstake_ai.key, transient_ai.key, config_ai.key);
        invoke_signed(
            &merge_ixs[0],
            &[
                vstake_ai.clone(),
                transient_ai.clone(),
                clock_ai.clone(),
                stake_history_ai.clone(),
                config_ai.clone(),
                stake_program_ai.clone(),
            ],
            &[cfg_seeds],
        )?;
    }

    let epoch = Clock::get()?.epoch;
    let (active_after, surplus) = apply_update_validator_balance(
        &mut cfg,
        &mut vlist,
        vote_ai.key,
        merged_lamports,
        vstake_ai.lamports(),
        epoch,
    )?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_VLIST_UPDATE:{}:{}:{}",
        vote_ai.key,
        active_after,
        surplus
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 15: RemoveValidatorFromPool (Manager or delegated Staker; 0 stake only)
// [15]
// ---------------------------------------------------------------------------

fn ix_remove_validator_from_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    parse_remove_validator_from_pool(data)?;

    let mut it = accounts.iter();
    let authority_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let staker_role_ai = it.next();

    let cfg = load_config(program_id, config_ai)?;
    require_manager_or_staker(program_id, &cfg, authority_ai, staker_role_ai)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    apply_remove_validator(&mut vlist, vote_ai.key)?;
    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;

    msg!("PQ_STAKE_VALIDATOR_REMOVE:{}", vote_ai.key);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 16: DepositStake (Convert active native stake -> stPQSOL, 0 epoch wait)
// [16, min_pool_tokens_out:u64]
// ---------------------------------------------------------------------------

fn ix_deposit_stake(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let min_pool_tokens_out = parse_deposit_stake(data)?;

    let mut it = accounts.iter();
    let user_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let user_token_ai = next_account_info(&mut it)?;
    let user_stake_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_history_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;

    if !user_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_stake_program(stake_program_ai)?;
    require_token_program(token_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_pool_mint(mint_ai, &cfg)?;
    check_token_account(user_token_ai, &cfg.pool_mint)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake || vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidPda.into());
    }
    if user_stake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }
    if vlist.find_index(vote_ai.key).is_none() {
        return Err(StakePoolError::ValidatorNotFound.into());
    }

    let deposited_lamports = user_stake_ai.lamports();
    if deposited_lamports == 0 {
        return Err(StakePoolError::ZeroAmount.into());
    }

    let epoch = Clock::get()?.epoch;
    let (net_tokens, _fee_tokens) = apply_deposit_stake(
        &mut cfg,
        &mut vlist,
        vote_ai.key,
        deposited_lamports,
        min_pool_tokens_out,
        epoch,
    )?;

    // Transfer stake authorities from user -> config PDA, then merge into vstake PDA.
    let auth_staker_ix = stake_ix::authorize(
        user_stake_ai.key,
        user_ai.key,
        config_ai.key,
        StakeAuthorize::Staker,
        None,
    );
    invoke(
        &auth_staker_ix,
        &[
            user_stake_ai.clone(),
            clock_ai.clone(),
            user_ai.clone(),
            stake_program_ai.clone(),
        ],
    )?;
    let auth_withdrawer_ix = stake_ix::authorize(
        user_stake_ai.key,
        user_ai.key,
        config_ai.key,
        StakeAuthorize::Withdrawer,
        None,
    );
    invoke(
        &auth_withdrawer_ix,
        &[
            user_stake_ai.clone(),
            clock_ai.clone(),
            user_ai.clone(),
            stake_program_ai.clone(),
        ],
    )?;

    let cfg_bump_arr = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
    let merge_ixs = stake_ix::merge(vstake_ai.key, user_stake_ai.key, config_ai.key);
    invoke_signed(
        &merge_ixs[0],
        &[
            vstake_ai.clone(),
            user_stake_ai.clone(),
            clock_ai.clone(),
            stake_history_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    // Mint net stPQSOL to user's ATA.
    let mint_ix = spl_token::instruction::mint_to(
        &spl_token::ID,
        mint_ai.key,
        user_token_ai.key,
        config_ai.key,
        &[],
        net_tokens,
    )?;
    invoke_signed(
        &mint_ix,
        &[
            mint_ai.clone(),
            user_token_ai.clone(),
            config_ai.clone(),
            token_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_DEPOSIT_STAKE:{}:{}:{}:{}",
        user_ai.key,
        vote_ai.key,
        deposited_lamports,
        net_tokens
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 17: WithdrawStake (Burn stPQSOL -> split live stake account to user)
// [17, pool_tokens_in:u64, min_lamports_out:u64]
// ---------------------------------------------------------------------------

fn ix_withdraw_stake(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (pool_tokens_in, min_lamports_out) = parse_withdraw_stake(data)?;

    let mut it = accounts.iter();
    let user_ai = next_account_info(&mut it)?;
    let config_ai = next_account_info(&mut it)?;
    let vlist_ai = next_account_info(&mut it)?;
    let mint_ai = next_account_info(&mut it)?;
    let user_token_ai = next_account_info(&mut it)?;
    let vote_ai = next_account_info(&mut it)?;
    let vstake_ai = next_account_info(&mut it)?;
    let dest_stake_ai = next_account_info(&mut it)?;
    let clock_ai = next_account_info(&mut it)?;
    let stake_program_ai = next_account_info(&mut it)?;
    let token_program_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !user_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_stake_program(stake_program_ai)?;
    require_token_program(token_program_ai)?;
    require_system_program(system_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    check_pool_mint(mint_ai, &cfg)?;
    check_token_account(user_token_ai, &cfg.pool_mint)?;
    let mut vlist = load_validator_list(program_id, vlist_ai)?;

    let (expected_vstake, _vstake_bump) = validator_stake_pda(program_id, vote_ai.key);
    if vstake_ai.key != &expected_vstake || vstake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidPda.into());
    }

    let epoch = Clock::get()?.epoch;
    let (net_lamports, _fee_lamports) = apply_withdraw_stake(
        &mut cfg,
        &mut vlist,
        vote_ai.key,
        pool_tokens_in,
        min_lamports_out,
        epoch,
    )?;

    // Burn user's stPQSOL.
    let burn_ix = spl_token::instruction::burn(
        &spl_token::ID,
        user_token_ai.key,
        mint_ai.key,
        user_ai.key,
        &[],
        pool_tokens_in,
    )?;
    invoke(
        &burn_ix,
        &[
            user_token_ai.clone(),
            mint_ai.clone(),
            user_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    // Split from vstake_ai into dest_stake_ai. If dest_stake_ai is still System-owned
    // (and signed), run allocate + assign first; if already a 200-byte uninitialized
    // Stake account, run only the StakeInstruction::Split CPI (keeps 1-signer V2 tx!).
    let split_ixs = stake_ix::split(vstake_ai.key, config_ai.key, net_lamports, dest_stake_ai.key);
    if dest_stake_ai.owner == &system_program::ID {
        if !dest_stake_ai.is_signer {
            return Err(ProgramError::MissingRequiredSignature);
        }
        invoke(&split_ixs[0], &[dest_stake_ai.clone(), system_ai.clone()])?;
        invoke(&split_ixs[1], &[dest_stake_ai.clone(), system_ai.clone()])?;
    } else if dest_stake_ai.owner != &STAKE_PROGRAM_ID {
        return Err(StakePoolError::InvalidAccountOwner.into());
    }

    let cfg_bump_arr = [cfg.config_bump];
    let cfg_seeds: &[&[u8]] = &[SEED_PREFIX, SEED_CONFIG, &cfg_bump_arr];
    invoke_signed(
        &split_ixs[2],
        &[
            vstake_ai.clone(),
            dest_stake_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    // Transfer both staker and withdrawer authorities on split stake account to user.
    let auth_staker_ix = stake_ix::authorize(
        dest_stake_ai.key,
        config_ai.key,
        user_ai.key,
        StakeAuthorize::Staker,
        None,
    );
    invoke_signed(
        &auth_staker_ix,
        &[
            dest_stake_ai.clone(),
            clock_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;
    let auth_withdrawer_ix = stake_ix::authorize(
        dest_stake_ai.key,
        config_ai.key,
        user_ai.key,
        StakeAuthorize::Withdrawer,
        None,
    );
    invoke_signed(
        &auth_withdrawer_ix,
        &[
            dest_stake_ai.clone(),
            clock_ai.clone(),
            config_ai.clone(),
            stake_program_ai.clone(),
        ],
        &[cfg_seeds],
    )?;

    vlist.pack(&mut vlist_ai.try_borrow_mut_data()?)?;
    cfg.pack(&mut config_ai.try_borrow_mut_data()?)?;

    msg!(
        "PQ_STAKE_WITHDRAW_STAKE:{}:{}:{}:{}",
        user_ai.key,
        vote_ai.key,
        pool_tokens_in,
        net_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use solana_program::pubkey::Pubkey;
    use state::{apply_fee_bps_ceil, exchange_rate_e9, DISC_CONFIG, DISC_TICKET, RATE_SCALE_E9};

    fn test_program_id() -> Pubkey {
        Pubkey::new_from_array([7u8; 32])
    }

    fn make_cfg(deposit_fee_bps: u16, withdrawal_fee_bps: u16) -> StakePoolConfig {
        let pid = test_program_id();
        let (cfg_key, cfg_bump) = config_pda(&pid);
        let (mint_key, mint_bump) = mint_pda(&pid);
        let (reserve_key, reserve_bump) = reserve_pda(&pid);
        assert_ne!(cfg_key, Pubkey::default());
        StakePoolConfig {
            manager: Pubkey::new_from_array([1u8; 32]),
            pool_mint: mint_key,
            reserve_vault: reserve_key,
            fee_account: Pubkey::new_from_array([2u8; 32]),
            total_lamports: 0,
            pool_token_supply: 0,
            total_rewards_injected: 0,
            deposit_fee_bps,
            withdrawal_fee_bps,
            last_update_epoch: 10,
            paused: 0,
            config_bump: cfg_bump,
            mint_bump,
            reserve_bump,
        }
    }

    #[test]
    fn config_pack_unpack_exact_240_bytes() {
        let mut cfg = make_cfg(25, 10);
        cfg.total_lamports = 123_456_789_012;
        cfg.pool_token_supply = 111_222_333_444;
        cfg.total_rewards_injected = 12_234_455_568;
        cfg.paused = 1;
        let mut buf = [0u8; CONFIG_SIZE];
        assert_eq!(buf.len(), 240);
        cfg.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], DISC_CONFIG);
        let decoded = StakePoolConfig::unpack(&buf).unwrap();
        assert_eq!(decoded, cfg);

        // Bad discriminator fails
        buf[0] ^= 0xff;
        assert!(StakePoolConfig::unpack(&buf).is_err());

        // Bad fee fails
        buf[0..8].copy_from_slice(DISC_CONFIG);
        buf[160..162].copy_from_slice(&501u16.to_le_bytes());
        assert_eq!(
            StakePoolConfig::unpack(&buf),
            Err(StakePoolError::InvalidFeeBps.into())
        );

        // Bad paused flag fails
        buf[160..162].copy_from_slice(&25u16.to_le_bytes());
        buf[172] = 2;
        assert_eq!(
            StakePoolConfig::unpack(&buf),
            Err(StakePoolError::InvalidPausedFlag.into())
        );
    }

    #[test]
    fn ticket_pack_unpack_exact_105_bytes() {
        let pid = test_program_id();
        let owner = Pubkey::new_from_array([9u8; 32]);
        let (_, bump) = ticket_pda(&pid, &owner, 42);
        let ticket = DelayedUnstakeTicket {
            owner,
            ticket_id: 42,
            lamports_amount: 5_000_000_000,
            created_epoch: 100,
            claimable_epoch: 101,
            bump,
        };
        let mut buf = [0u8; TICKET_SIZE];
        assert_eq!(buf.len(), 105);
        ticket.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], DISC_TICKET);
        let decoded = DelayedUnstakeTicket::unpack(&buf).unwrap();
        assert_eq!(decoded, ticket);

        buf[7] = b'9';
        assert!(DelayedUnstakeTicket::unpack(&buf).is_err());
    }

    #[test]
    fn initial_deposit_1_to_1_and_rewards_raise_exchange_rate() {
        let mut cfg = make_cfg(0, 10);
        // 1:1 initial deposit
        let (net1, fee1) = apply_deposit(&mut cfg, 100_000_000_000, 100_000_000_000, 11).unwrap();
        assert_eq!(net1, 100_000_000_000);
        assert_eq!(fee1, 0);
        assert_eq!(cfg.exchange_rate_e9().unwrap(), RATE_SCALE_E9 as u64);

        // Inject 25 PQSOL rewards (permissionless 70% ecosystem fee loop)
        let new_rate = apply_inject_rewards(&mut cfg, 25_000_000_000, 11).unwrap();
        assert_eq!(new_rate, 1_250_000_000); // 1 stPQSOL = 1.25 PQSOL
        assert_eq!(cfg.total_rewards_injected, 25_000_000_000);
        assert_eq!(cfg.pool_token_supply, 100_000_000_000);

        // Subsequent deposit of 25 PQSOL receives 20 stPQSOL (not 25!)
        let (net2, fee2) = apply_deposit(&mut cfg, 25_000_000_000, 20_000_000_000, 12).unwrap();
        assert_eq!(net2, 20_000_000_000);
        assert_eq!(fee2, 0);
        assert_eq!(cfg.total_lamports, 150_000_000_000);
        assert_eq!(cfg.pool_token_supply, 120_000_000_000);
        assert_eq!(cfg.exchange_rate_e9().unwrap(), 1_250_000_000);
    }

    #[test]
    fn instant_withdraw_fee_slippage_and_pool_favoring_rounding() {
        let mut cfg = make_cfg(0, 10); // 0.1% withdrawal fee
        apply_deposit(&mut cfg, 1_000_000_000, 0, 1).unwrap();
        apply_inject_rewards(&mut cfg, 1_000_000_000, 1).unwrap(); // 1 stPQSOL = 2 PQSOL

        // Slippage check rejects demanding more than net output
        let err = apply_withdraw_instant(&mut cfg, 100_000_000, 200_000_000, 2).unwrap_err();
        assert_eq!(err, StakePoolError::ExceededSlippage);

        // Gross = 200_000_000, fee = ceil(200_000_000 * 10 / 10_000) = 200_000, net = 199_800_000
        let (net_lamports, fee_lamports) =
            apply_withdraw_instant(&mut cfg, 100_000_000, 199_800_000, 2).unwrap();
        assert_eq!(fee_lamports, 200_000);
        assert_eq!(net_lamports, 199_800_000);
        // Fee stays in pool, strictly raising exchange rate above 2.0
        assert!(cfg.exchange_rate_e9().unwrap() > 2_000_000_000);

        // Ceiling fee rounds up on 1 lamport at 1 bps -> fee = 1 (never 0!)
        assert_eq!(apply_fee_bps_ceil(1, 1).unwrap(), 1);
        assert_eq!(apply_fee_bps_ceil(10_000, 1).unwrap(), 1);
        assert_eq!(apply_fee_bps_ceil(10_001, 1).unwrap(), 2);

        // Rounding invariant: immediate deposit -> withdraw never extracts more than deposited
        let mut inv = make_cfg(0, 0);
        apply_deposit(&mut inv, 1_000_000_003, 0, 1).unwrap();
        apply_inject_rewards(&mut inv, 333_333_337, 1).unwrap();
        for amt in [1u64, 7, 13, 999, 1_000_003, 555_555_555] {
            let mut sim = inv.clone();
            if let Ok((minted, _)) = apply_deposit(&mut sim, amt, 0, 2) {
                let quote = sim.quote_withdraw(minted, false).unwrap();
                assert!(
                    quote.net_lamports <= amt,
                    "round-trip extracted {} > {}",
                    quote.net_lamports,
                    amt
                );
            }
        }
    }

    #[test]
    fn deposit_fee_deducted_and_zero_output_rejected() {
        let mut cfg = make_cfg(500, 0); // 5% deposit fee (max allowed)
        let (net, fee) = apply_deposit(&mut cfg, 1_000, 950, 1).unwrap();
        assert_eq!(fee, 50);
        assert_eq!(net, 950);

        // 1 lamport with 500 bps fee -> ceil(1 * 500 / 10000) = 1 -> net = 0 -> DepositTooSmall
        assert_eq!(
            apply_deposit(&mut cfg, 1, 0, 1).unwrap_err(),
            StakePoolError::DepositTooSmall
        );
    }

    #[test]
    fn delayed_unstake_zero_fee_and_epoch_check() {
        let mut cfg = make_cfg(0, 500); // 5% instant withdrawal fee
        apply_deposit(&mut cfg, 10_000_000_000, 0, 50).unwrap();
        apply_inject_rewards(&mut cfg, 5_000_000_000, 50).unwrap(); // 1.5x

        // Order unstake of 2 stPQSOL -> 3.0 PQSOL with 0% fee!
        let (lamports_out, claimable_epoch) =
            apply_order_unstake(&mut cfg, 2_000_000_000, 50).unwrap();
        assert_eq!(lamports_out, 3_000_000_000);
        assert_eq!(claimable_epoch, 51);
        assert_eq!(cfg.total_lamports, 12_000_000_000);
        assert_eq!(cfg.pool_token_supply, 8_000_000_000);
        assert_eq!(cfg.exchange_rate_e9().unwrap(), 1_500_000_000);

        let owner = Pubkey::new_from_array([42u8; 32]);
        let wrong_owner = Pubkey::new_from_array([43u8; 32]);
        let ticket = DelayedUnstakeTicket {
            owner,
            ticket_id: 7,
            lamports_amount: lamports_out,
            created_epoch: 50,
            claimable_epoch,
            bump: 254,
        };
        assert_eq!(
            check_ticket_claimable(&ticket, &owner, 7, 50).unwrap_err(),
            StakePoolError::TicketNotClaimable
        );
        assert_eq!(
            check_ticket_claimable(&ticket, &wrong_owner, 7, 51).unwrap_err(),
            StakePoolError::InvalidTicketOwner
        );
        assert_eq!(
            check_ticket_claimable(&ticket, &owner, 8, 51).unwrap_err(),
            StakePoolError::InvalidTicketId
        );
        assert!(check_ticket_claimable(&ticket, &owner, 7, 51).is_ok());
        assert!(check_ticket_claimable(&ticket, &owner, 7, 99).is_ok());
    }

    #[test]
    fn pause_and_unauthorized_and_zero_amount_rejections() {
        let mut cfg = make_cfg(0, 10);
        assert_eq!(
            apply_deposit(&mut cfg, 0, 0, 1).unwrap_err(),
            StakePoolError::ZeroAmount
        );
        assert_eq!(
            apply_inject_rewards(&mut cfg, 0, 1).unwrap_err(),
            StakePoolError::ZeroAmount
        );

        apply_deposit(&mut cfg, 1_000_000, 0, 1).unwrap();
        cfg.paused = 1;
        assert_eq!(
            apply_deposit(&mut cfg, 1_000, 0, 2).unwrap_err(),
            StakePoolError::PoolPaused
        );
        assert_eq!(
            apply_withdraw_instant(&mut cfg, 1_000, 0, 2).unwrap_err(),
            StakePoolError::PoolPaused
        );
        assert_eq!(
            apply_order_unstake(&mut cfg, 1_000, 2).unwrap_err(),
            StakePoolError::PoolPaused
        );
        // Permissionless rewards injection still works while paused!
        assert!(apply_inject_rewards(&mut cfg, 500_000, 2).is_ok());

        // Fee cap enforcement
        assert!(require_fees_valid(500, 500).is_ok());
        assert_eq!(
            require_fees_valid(501, 0),
            Err(StakePoolError::InvalidFeeBps.into())
        );
        assert_eq!(
            require_fees_valid(0, 501),
            Err(StakePoolError::InvalidFeeBps.into())
        );
    }

    #[test]
    fn u128_overflow_safety_large_values() {
        let mut cfg = make_cfg(0, 10);
        cfg.total_lamports = u64::MAX / 2;
        cfg.pool_token_supply = u64::MAX / 4;
        // 2x exchange rate without u64 intermediate overflow
        assert_eq!(exchange_rate_e9(cfg.total_lamports, cfg.pool_token_supply).unwrap(), 2_000_000_000);
        let q = cfg.quote_deposit(1_000_000_000_000).unwrap();
        assert!(q.net_pool_tokens == 500_000_000_000 || q.net_pool_tokens == 499_999_999_999);
        let w = cfg.quote_withdraw(500_000_000_000, false).unwrap();
        assert!(w.net_lamports <= 1_000_000_000_000);
    }

    #[test]
    fn validator_list_pack_unpack_exact_3088_bytes() {
        let pid = test_program_id();
        let vote1 = Pubkey::new_from_array([10u8; 32]);
        let (stake1, _) = validator_stake_pda(&pid, &vote1);
        let vote2 = Pubkey::new_from_array([20u8; 32]);
        let (stake2, _) = validator_stake_pda(&pid, &vote2);

        let mut list = ValidatorList::new(MAX_VALIDATORS as u32);
        assert_eq!(list.add_validator(vote1, stake1, 100).unwrap(), 0);
        assert_eq!(list.add_validator(vote2, stake2, 101).unwrap(), 1);
        list.entries[0].active_stake_lamports = 5_000_000_000;
        list.entries[0].transient_stake_lamports = 123_456;
        list.entries[1].status = ValidatorStatus::Deactivating as u8;

        let mut buf = vec![0u8; VALIDATOR_LIST_SIZE];
        assert_eq!(buf.len(), 3088);
        list.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], state::DISC_VALIDATOR_LIST);

        let decoded = ValidatorList::unpack(&buf).unwrap();
        assert_eq!(decoded, list);

        // Bad discriminator fails
        buf[0] ^= 0xff;
        assert!(ValidatorList::unpack(&buf).is_err());

        // Bad count > max fails
        buf[0..8].copy_from_slice(state::DISC_VALIDATOR_LIST);
        buf[8..12].copy_from_slice(&33u32.to_le_bytes());
        assert!(ValidatorList::unpack(&buf).is_err());

        // Bad status fails
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[state::VALIDATOR_LIST_HEADER_SIZE + 88] = 9;
        assert_eq!(
            ValidatorList::unpack(&buf),
            Err(StakePoolError::InvalidValidatorStatus.into())
        );
    }

    #[test]
    fn validator_list_rejects_duplicates_default_vote_and_enforces_capacity_32() {
        let pid = test_program_id();
        let mut list = ValidatorList::new(MAX_VALIDATORS as u32);

        // Zero vote rejected
        assert_eq!(
            list.add_validator(Pubkey::default(), Pubkey::new_from_array([1u8; 32]), 1)
                .unwrap_err(),
            StakePoolError::InvalidVoteAccount
        );

        // Fill to capacity 32
        for i in 0..MAX_VALIDATORS {
            let mut key = [0u8; 32];
            key[0] = (i as u8) + 1;
            let vote = Pubkey::new_from_array(key);
            let (stake, _) = validator_stake_pda(&pid, &vote);
            assert_eq!(list.add_validator(vote, stake, i as u64).unwrap(), i);
        }
        assert_eq!(list.count, 32);

        // Duplicate rejected
        let dup_vote = Pubkey::new_from_array({
            let mut k = [0u8; 32];
            k[0] = 1;
            k
        });
        assert_eq!(
            list.add_validator(dup_vote, dup_vote, 99).unwrap_err(),
            StakePoolError::ValidatorAlreadyExists
        );

        // 33rd validator rejected
        let extra = Pubkey::new_from_array([99u8; 32]);
        let (extra_stake, _) = validator_stake_pda(&pid, &extra);
        assert_eq!(
            list.add_validator(extra, extra_stake, 100).unwrap_err(),
            StakePoolError::ValidatorListFull
        );
    }

    #[test]
    fn validator_stake_lifecycle_increase_decrease_harvest_with_surplus() {
        let pid = test_program_id();
        let mut cfg = make_cfg(0, 10);
        apply_deposit(&mut cfg, 20_000_000_000, 0, 10).unwrap();

        let vote = Pubkey::new_from_array([55u8; 32]);
        let missing = Pubkey::new_from_array([66u8; 32]);
        let (stake, _) = validator_stake_pda(&pid, &vote);
        let mut list = ValidatorList::new(MAX_VALIDATORS as u32);
        list.add_validator(vote, stake, 10).unwrap();

        // Missing validator & zero amount rejected
        assert_eq!(
            apply_increase_validator_stake(&mut list, &missing, 1_000, 11).unwrap_err(),
            StakePoolError::ValidatorNotFound
        );
        assert_eq!(
            apply_increase_validator_stake(&mut list, &vote, 0, 11).unwrap_err(),
            StakePoolError::ZeroAmount
        );

        // Delegate 10 PQSOL
        let active = apply_increase_validator_stake(&mut list, &vote, 10_000_000_000, 11).unwrap();
        assert_eq!(active, 10_000_000_000);
        assert_eq!(list.entries[0].status, ValidatorStatus::Active as u8);

        // Deactivate
        let rem = apply_decrease_validator_stake(&mut list, &vote, 12).unwrap();
        assert_eq!(rem, 10_000_000_000);
        assert_eq!(list.entries[0].status, ValidatorStatus::Deactivating as u8);

        // Partial harvest 4 PQSOL (no surplus yet)
        let (left1, surplus1) =
            apply_harvest_validator_stake(&mut cfg, &mut list, &vote, 4_000_000_000, 13).unwrap();
        assert_eq!(left1, 6_000_000_000);
        assert_eq!(surplus1, 0);
        assert_eq!(cfg.total_lamports, 20_000_000_000);
        assert_eq!(list.entries[0].status, ValidatorStatus::Deactivating as u8);

        // Final harvest 7.5 PQSOL (1.5 PQSOL real staking reward surplus!)
        let (left2, surplus2) =
            apply_harvest_validator_stake(&mut cfg, &mut list, &vote, 7_500_000_000, 14).unwrap();
        assert_eq!(left2, 0);
        assert_eq!(surplus2, 1_500_000_000);
        assert_eq!(list.entries[0].status, ValidatorStatus::Inactive as u8);
        assert_eq!(cfg.total_lamports, 21_500_000_000);
        assert_eq!(cfg.total_rewards_injected, 1_500_000_000);
        assert!(cfg.exchange_rate_e9().unwrap() > RATE_SCALE_E9 as u64);
    }

    #[test]
    fn tags_8_through_12_instruction_parsers() {
        assert!(parse_init_validator_list(&[]).is_ok());
        assert_eq!(
            parse_init_validator_list(&[1]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );

        assert!(parse_add_validator_to_pool(&[]).is_ok());
        assert_eq!(
            parse_add_validator_to_pool(&[0, 1]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );

        let amt = 12_345_678_901u64;
        assert_eq!(
            parse_increase_validator_stake(&amt.to_le_bytes()).unwrap(),
            (amt, None)
        );
        let mut inc_transient = [0u8; 16];
        inc_transient[0..8].copy_from_slice(&amt.to_le_bytes());
        inc_transient[8..16].copy_from_slice(&77u64.to_le_bytes());
        assert_eq!(
            parse_increase_validator_stake(&inc_transient).unwrap(),
            (amt, Some(77))
        );
        assert_eq!(
            parse_increase_validator_stake(&[1, 2, 3]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );

        assert!(parse_decrease_validator_stake(&[]).is_ok());
        assert_eq!(
            parse_decrease_validator_stake(&[0]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );

        assert_eq!(
            parse_harvest_validator_stake(&amt.to_le_bytes()).unwrap(),
            amt
        );
        assert_eq!(
            parse_harvest_validator_stake(&[]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );
    }

    #[test]
    fn empty_pool_drain_prevented() {
        let mut cfg = make_cfg(0, 500); // 5% instant withdrawal fee
        // Reject reward injection when pool has zero stPQSOL supply
        assert_eq!(
            apply_inject_rewards(&mut cfg, 1_000_000_000, 1).unwrap_err(),
            StakePoolError::EmptyPool
        );

        // Deposit, earn rewards, then final burn waives withdrawal fee so
        // pool_token_supply == 0 strictly implies total_lamports == 0.
        apply_deposit(&mut cfg, 1_000_000_000, 0, 1).unwrap();
        apply_inject_rewards(&mut cfg, 500_000_000, 2).unwrap();
        let (net_out, fee_out) = apply_withdraw_instant(&mut cfg, 1_000_000_000, 0, 3).unwrap();
        assert_eq!(net_out, 1_500_000_000);
        assert_eq!(fee_out, 0);
        assert_eq!(cfg.pool_token_supply, 0);
        assert_eq!(cfg.total_lamports, 0);

        // Even if corrupted/orphaned state has total_lamports > 0 with 0 supply,
        // attacker CANNOT deposit 1 lamport to drain it.
        cfg.total_lamports = 999_999;
        assert_eq!(
            apply_deposit(&mut cfg, 1, 0, 4).unwrap_err(),
            StakePoolError::EmptyPool
        );

        // Fresh 1:1 deposit works once cleanly balanced at (0, 0).
        cfg.total_lamports = 0;
        let (minted, _) = apply_deposit(&mut cfg, 2_000_000_000, 2_000_000_000, 5).unwrap();
        assert_eq!(minted, 2_000_000_000);
    }

    #[test]
    fn transient_stake_pda_and_escrowed_ticket_settlement() {
        let pid = test_program_id();
        let vote = Pubkey::new_from_array([77u8; 32]);
        let (t1, _) = transient_stake_pda(&pid, &vote, 1);
        let (t2, _) = transient_stake_pda(&pid, &vote, 2);
        assert_ne!(t1, t2);
        let (vstake, _) = validator_stake_pda(&pid, &vote);
        assert_ne!(t1, vstake);

        let mut list = ValidatorList::new(MAX_VALIDATORS as u32);
        list.add_validator(vote, vstake, 10).unwrap();
        apply_increase_validator_stake(&mut list, &vote, 5_000_000_000, 11).unwrap();
        let transient =
            apply_increase_validator_stake_transient(&mut list, &vote, 3_000_000_000, 12).unwrap();
        assert_eq!(transient, 3_000_000_000);
        assert_eq!(list.entries[0].active_stake_lamports, 5_000_000_000);
        assert_eq!(list.entries[0].transient_stake_lamports, 3_000_000_000);

        // Escrowed ticket settlement pays full lamports even when reserve is empty/at rent floor.
        let ticket_rent = 1_621_440u64;
        let ticket_amount = 4_000_000_000u64;
        let (payout, rent_refund) =
            settle_ticket_lamports(ticket_rent + ticket_amount, ticket_amount).unwrap();
        assert_eq!(payout, ticket_amount);
        assert_eq!(rent_refund, ticket_rent);

        // Underfunded ticket fails cleanly.
        assert_eq!(
            settle_ticket_lamports(ticket_amount - 1, ticket_amount).unwrap_err(),
            StakePoolError::InsufficientReserve
        );
    }

    #[test]
    fn staker_role_pack_unpack_and_authorization() {
        let pid = test_program_id();
        let cfg = make_cfg(0, 10);
        let staker = Pubkey::new_from_array([88u8; 32]);
        let stranger = Pubkey::new_from_array([89u8; 32]);
        let (_, bump) = staker_role_pda(&pid);
        let role = StakerRole { staker, bump };

        let mut buf = [0u8; STAKER_ROLE_SIZE];
        assert_eq!(buf.len(), 48);
        role.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], state::DISC_STAKER_ROLE);
        assert_eq!(StakerRole::unpack(&buf).unwrap(), role);

        // Manager authorized with or without StakerRole
        assert!(check_manager_or_staker_pubkey(&cfg, None, &cfg.manager).is_ok());
        assert!(check_manager_or_staker_pubkey(&cfg, Some(&role), &cfg.manager).is_ok());
        // Delegated staker authorized only with StakerRole
        assert_eq!(
            check_manager_or_staker_pubkey(&cfg, None, &staker).unwrap_err(),
            StakePoolError::Unauthorized
        );
        assert!(check_manager_or_staker_pubkey(&cfg, Some(&role), &staker).is_ok());
        // Stranger rejected
        assert_eq!(
            check_manager_or_staker_pubkey(&cfg, Some(&role), &stranger).unwrap_err(),
            StakePoolError::Unauthorized
        );

        // Bad discriminator fails
        buf[0] ^= 1;
        assert!(StakerRole::unpack(&buf).is_err());
    }

    #[test]
    fn tags_13_through_17_parsers_and_lifecycle_math() {
        let pid = test_program_id();
        let new_staker = Pubkey::new_from_array([12u8; 32]);
        assert_eq!(parse_set_staker(new_staker.as_ref()).unwrap(), new_staker);
        assert_eq!(
            parse_set_staker(&[1, 2]).unwrap_err(),
            StakePoolError::InvalidInstruction
        );

        assert_eq!(
            parse_update_validator_list_balance(&99u64.to_le_bytes()).unwrap(),
            99
        );
        assert!(parse_remove_validator_from_pool(&[]).is_ok());
        assert_eq!(
            parse_deposit_stake(&500u64.to_le_bytes()).unwrap(),
            500
        );
        let mut ws_buf = [0u8; 16];
        ws_buf[0..8].copy_from_slice(&1_000u64.to_le_bytes());
        ws_buf[8..16].copy_from_slice(&900u64.to_le_bytes());
        assert_eq!(parse_withdraw_stake(&ws_buf).unwrap(), (1_000, 900));

        // Setup pool + 2 validators
        let mut cfg = make_cfg(0, 10);
        let vote1 = Pubkey::new_from_array([31u8; 32]);
        let vote2 = Pubkey::new_from_array([32u8; 32]);
        let (stake1, _) = validator_stake_pda(&pid, &vote1);
        let (stake2, _) = validator_stake_pda(&pid, &vote2);
        let mut list = ValidatorList::new(MAX_VALIDATORS as u32);
        list.add_validator(vote1, stake1, 10).unwrap();
        list.add_validator(vote2, stake2, 10).unwrap();

        // DepositStake into vote1 (10 PQSOL -> 10 stPQSOL)
        let (minted, _) =
            apply_deposit_stake(&mut cfg, &mut list, &vote1, 10_000_000_000, 10_000_000_000, 11)
                .unwrap();
        assert_eq!(minted, 10_000_000_000);
        assert_eq!(list.entries[0].active_stake_lamports, 10_000_000_000);

        // Add transient stake to vote1, then crank UpdateValidatorListBalance with 2 PQSOL reward surplus
        apply_increase_validator_stake_transient(&mut list, &vote1, 5_000_000_000, 12).unwrap();
        let (active_after, surplus) = apply_update_validator_balance(
            &mut cfg,
            &mut list,
            &vote1,
            5_000_000_000,
            17_000_000_000, // 10 + 5 + 2 surplus
            13,
        )
        .unwrap();
        assert_eq!(active_after, 17_000_000_000);
        assert_eq!(surplus, 2_000_000_000);
        assert_eq!(list.entries[0].transient_stake_lamports, 0);
        assert_eq!(cfg.total_lamports, 12_000_000_000);
        assert_eq!(cfg.total_rewards_injected, 2_000_000_000);

        // Remove vote1 MUST fail while active stake > 0
        assert_eq!(
            apply_remove_validator(&mut list, &vote1).unwrap_err(),
            StakePoolError::ValidatorHasStake
        );
        // Remove vote2 (0 active, 0 transient) succeeds
        apply_remove_validator(&mut list, &vote2).unwrap();
        assert_eq!(list.count, 1);

        // WithdrawStake: burn 5 stPQSOL at 1.2x rate -> gross 6 PQSOL, fee 0.1% (6M), net 5.994 PQSOL
        let (net_lamports, fee_lamports) =
            apply_withdraw_stake(&mut cfg, &mut list, &vote1, 5_000_000_000, 5_900_000_000, 14)
                .unwrap();
        assert_eq!(fee_lamports, 6_000_000);
        assert_eq!(net_lamports, 5_994_000_000);
        assert_eq!(list.entries[0].active_stake_lamports, 11_006_000_000);
        assert_eq!(cfg.pool_token_supply, 5_000_000_000);
    }
}
