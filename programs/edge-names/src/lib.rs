#![allow(unexpected_cfgs)]

//! `edge-names`: `.pq` Post-Quantum Name Service for PQSOL / Edgenet L1.
//!
//! Instruction tags:
//!   0 InitNamesConfig  [0, burn_sink:32, treasury:32, base_fee:u64,
//!                       short_fee:u64, burn_share_bps:u16]
//!   1 RegisterName     [1, name_len:u8, name[name_len], target:32]
//!   2 UpdateTarget     [2, name_len:u8, name[name_len], new_target:32]
//!   3 TransferName     [3, name_len:u8, name[name_len], new_owner:32]
//!   4 SetReverse       [4, name_len:u8, name[name_len]]
//!   5 RotateAuthority  [5, new_authority:32]
//!
//! SIMD-0759 V2 ML-DSA-44 signers are valid System-owned PDAs that lie off the
//! Ed25519 curve. This program therefore never checks `is_on_curve` on any
//! signer/account; it relies only on `is_signer` and PDA derivation, which are
//! curve-independent.

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    system_program,
    sysvar::Sysvar,
};

pub mod state;
use state::{
    config_pda, name_pda, reverse_pda, NamesConfig, NameRecord, ReverseRecord,
    BPS_DENOMINATOR, CONFIG_SEED, CONFIG_SIZE, MAX_NAME_LEN, NAME_SEED, RECORD_SIZE, REVERSE_SEED,
    REVERSE_SIZE, SHORT_NAME_MAX_LEN,
};

pub const TAG_INIT_CONFIG: u8 = 0;
pub const TAG_REGISTER_NAME: u8 = 1;
pub const TAG_UPDATE_TARGET: u8 = 2;
pub const TAG_TRANSFER_NAME: u8 = 3;
pub const TAG_SET_REVERSE: u8 = 4;
pub const TAG_ROTATE_AUTHORITY: u8 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum EdgeNamesError {
    Unauthorized = 6300,
    BadPda = 6301,
    BadConfig = 6302,
    BadRecord = 6303,
    AlreadyInitialized = 6304,
    Paused = 6305,
    InvalidName = 6306,
    InvalidArgument = 6307,
    InvalidInstruction = 6308,
    InsufficientFee = 6309,
    BadReverse = 6310,
    BadSystemProgram = 6311,
}

impl From<EdgeNamesError> for ProgramError {
    fn from(e: EdgeNamesError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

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
        TAG_INIT_CONFIG => init_config(program_id, accounts, rest),
        TAG_REGISTER_NAME => register_name(program_id, accounts, rest),
        TAG_UPDATE_TARGET => update_target(program_id, accounts, rest),
        TAG_TRANSFER_NAME => transfer_name(program_id, accounts, rest),
        TAG_SET_REVERSE => set_reverse(program_id, accounts, rest),
        TAG_ROTATE_AUTHORITY => rotate_authority(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// pure validation / parsing helpers (unit-tested)
// ---------------------------------------------------------------------------

/// Name rules: length 1..=32, lowercase ASCII `[a-z0-9-]`, no leading or
/// trailing `-`, no `--`.
pub fn validate_name(name: &[u8]) -> Result<(), EdgeNamesError> {
    if name.is_empty() || name.len() > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName);
    }
    if name[0] == b'-' || name[name.len() - 1] == b'-' {
        return Err(EdgeNamesError::InvalidName);
    }
    let mut prev_dash = false;
    for &b in name {
        let ok = b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
        if !ok {
            return Err(EdgeNamesError::InvalidName);
        }
        if b == b'-' {
            if prev_dash {
                return Err(EdgeNamesError::InvalidName);
            }
            prev_dash = true;
        } else {
            prev_dash = false;
        }
    }
    Ok(())
}

/// Fee split: `burned = floor(fee * bps / 10_000)`, `treasury = fee - burned`.
/// Uses u128 so `fee * bps` cannot overflow.
pub fn split_fee(fee: u64, burn_share_bps: u16) -> (u64, u64) {
    let burned = ((fee as u128 * burn_share_bps as u128) / BPS_DENOMINATOR as u128) as u64;
    (burned, fee - burned)
}

/// Short names (len <= 4) pay `short_fee_lamports`, longer pay `base_fee`.
pub fn fee_for_name(config: &NamesConfig, name: &[u8]) -> u64 {
    if name.len() <= SHORT_NAME_MAX_LEN {
        config.short_fee_lamports
    } else {
        config.base_fee_lamports
    }
}

pub fn validate_init_config(burn_share_bps: u16) -> Result<(), EdgeNamesError> {
    if burn_share_bps > BPS_DENOMINATOR {
        return Err(EdgeNamesError::InvalidArgument);
    }
    Ok(())
}

pub fn validate_burn_share(burn_share_bps: u16) -> Result<(), EdgeNamesError> {
    validate_init_config(burn_share_bps)
}

/// A PDA is fresh when nonexistent: System-owned with empty data. Pre-funded
/// System-owned accounts are still fresh (lamports are topped up to rent
/// exemption at creation, so pre-funding is not a griefing vector).
pub fn account_is_fresh(
    owner: &Pubkey,
    _lamports: u64,
    data_is_empty: bool,
    program_id: &Pubkey,
) -> Result<(), EdgeNamesError> {
    if owner == program_id {
        return Err(EdgeNamesError::AlreadyInitialized);
    }
    if owner != &system_program::ID || !data_is_empty {
        return Err(EdgeNamesError::AlreadyInitialized);
    }
    Ok(())
}

/// TransferName requires a non-default new owner.
pub fn validate_new_owner(new_owner: &Pubkey) -> Result<(), EdgeNamesError> {
    if *new_owner == Pubkey::default() {
        return Err(EdgeNamesError::InvalidArgument);
    }
    Ok(())
}

/// UpdateTarget requires a non-default target.
pub fn validate_new_target(new_target: &Pubkey) -> Result<(), EdgeNamesError> {
    if *new_target == Pubkey::default() {
        return Err(EdgeNamesError::InvalidArgument);
    }
    Ok(())
}

/// Register fee payments must be covered by the payer's balance.
pub fn validate_payer_balance(payer_lamports: u64, fee: u64) -> Result<(), EdgeNamesError> {
    if payer_lamports < fee {
        return Err(EdgeNamesError::InsufficientFee);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InitConfigArgs {
    pub burn_sink: [u8; 32],
    pub treasury: [u8; 32],
    pub base_fee_lamports: u64,
    pub short_fee_lamports: u64,
    pub burn_share_bps: u16,
}

pub const INIT_CONFIG_LEN: usize = 32 + 32 + 8 + 8 + 2;

pub fn parse_init_config(d: &[u8]) -> Result<InitConfigArgs, ProgramError> {
    if d.len() != INIT_CONFIG_LEN {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    Ok(InitConfigArgs {
        burn_sink: d[0..32].try_into().unwrap(),
        treasury: d[32..64].try_into().unwrap(),
        base_fee_lamports: u64::from_le_bytes(d[64..72].try_into().unwrap()),
        short_fee_lamports: u64::from_le_bytes(d[72..80].try_into().unwrap()),
        burn_share_bps: u16::from_le_bytes(d[80..82].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NameArgs {
    pub name_len: u8,
    pub name: [u8; MAX_NAME_LEN],
}

impl NameArgs {
    pub fn name_bytes(&self) -> &[u8] {
        &self.name[..self.name_len as usize]
    }
}

fn parse_name_args(d: &[u8]) -> Result<NameArgs, ProgramError> {
    let name_len = *d.first().ok_or(EdgeNamesError::InvalidInstruction)?;
    if name_len as usize > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    if d.len() != 1 + name_len as usize {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_slice = &d[1..];
    validate_name(name_slice)?;
    let mut name = [0u8; MAX_NAME_LEN];
    name[..name_slice.len()].copy_from_slice(name_slice);
    Ok(NameArgs { name_len, name })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegisterNameArgs {
    pub name_args: NameArgs,
    pub target: [u8; 32],
}

pub fn parse_register_name(d: &[u8]) -> Result<RegisterNameArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_len = d[0] as usize;
    if name_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = 1 + name_len + 32;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name = parse_name_args(&d[..1 + name_len])?;
    let target: [u8; 32] = d[1 + name_len..expected].try_into().unwrap();
    Ok(RegisterNameArgs { name_args: name, target })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UpdateTargetArgs {
    pub name_args: NameArgs,
    pub new_target: [u8; 32],
}

pub fn parse_update_target(d: &[u8]) -> Result<UpdateTargetArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_len = d[0] as usize;
    if name_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = 1 + name_len + 32;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name = parse_name_args(&d[..1 + name_len])?;
    let new_target: [u8; 32] = d[1 + name_len..expected].try_into().unwrap();
    Ok(UpdateTargetArgs { name_args: name, new_target })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransferNameArgs {
    pub name_args: NameArgs,
    pub new_owner: [u8; 32],
}

pub fn parse_transfer_name(d: &[u8]) -> Result<TransferNameArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_len = d[0] as usize;
    if name_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = 1 + name_len + 32;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name = parse_name_args(&d[..1 + name_len])?;
    let new_owner: [u8; 32] = d[1 + name_len..expected].try_into().unwrap();
    Ok(TransferNameArgs { name_args: name, new_owner })
}

pub fn parse_set_reverse(d: &[u8]) -> Result<NameArgs, ProgramError> {
    parse_name_args(d)
}

// ---------------------------------------------------------------------------
// account helpers
// ---------------------------------------------------------------------------

fn account<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    i: usize,
) -> Result<&'a AccountInfo<'info>, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(EdgeNamesError::BadSystemProgram.into());
    }
    Ok(())
}

fn create_program_account<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    let lamports = Rent::get()?.minimum_balance(space);
    let existing = target.lamports();
    if existing == 0 {
        let ix = system_instruction::create_account(
            payer.key,
            target.key,
            lamports,
            space as u64,
            program_id,
        );
        return invoke_signed(
            &ix,
            &[payer.clone(), target.clone(), system_program_ai.clone()],
            &[signer_seeds],
        );
    }
    // Pre-funded System-owned PDA: top up to rent exemption, then allocate and
    // assign. A System-owned account with lamports > 0 cannot be passed to
    // create_account, so do the steps separately with PDA signer seeds.
    let top_up = lamports.saturating_sub(existing);
    if top_up > 0 {
        let ix = system_instruction::transfer(payer.key, target.key, top_up);
        invoke(
            &ix,
            &[payer.clone(), target.clone(), system_program_ai.clone()],
        )?;
    }
    let allocate = system_instruction::allocate(target.key, space as u64);
    invoke_signed(
        &allocate,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    let assign = system_instruction::assign(target.key, program_id);
    invoke_signed(
        &assign,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

fn system_transfer<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    amount: u64,
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(from.key, to.key, amount);
    invoke(&ix, &[from.clone(), to.clone(), system_program_ai.clone()])
}

fn load_config(
    program_id: &Pubkey,
    ai: &AccountInfo,
) -> Result<NamesConfig, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeNamesError::BadConfig.into());
    }
    let cfg = NamesConfig::unpack(&ai.data.borrow())?;
    let (expected, bump) = config_pda(program_id);
    if ai.key != &expected || cfg.bump != bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    Ok(cfg)
}

fn write_config(ai: &AccountInfo, cfg: &NamesConfig) -> ProgramResult {
    cfg.pack(&mut ai.data.borrow_mut())
}

fn load_record(
    program_id: &Pubkey,
    ai: &AccountInfo,
    name: &[u8],
) -> Result<NameRecord, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeNamesError::BadRecord.into());
    }
    let rec = NameRecord::unpack(&ai.data.borrow())?;
    let (expected, bump) = name_pda(program_id, name);
    if ai.key != &expected || rec.bump != bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if rec.name_bytes() != name {
        return Err(EdgeNamesError::BadRecord.into());
    }
    Ok(rec)
}

fn write_record(ai: &AccountInfo, rec: &NameRecord) -> ProgramResult {
    rec.pack(&mut ai.data.borrow_mut())
}

/// Creates or updates the reverse record `reverse_pda -> target -> name`.
/// `reverse_pda` must be the canonical PDA for `target`. An empty System-owned
/// account is created; an existing program-owned account is overwritten.
fn upsert_reverse<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    target: &Pubkey,
    name: &NameArgs,
    reverse_ai: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
) -> ProgramResult {
    let (expected, bump) = reverse_pda(program_id, target);
    if reverse_ai.key != &expected {
        return Err(EdgeNamesError::BadPda.into());
    }
    let rev = ReverseRecord {
        target: *target,
        name_len: name.name_len,
        name: name.name,
        bump,
    };
    if reverse_ai.owner == program_id {
        let existing = ReverseRecord::unpack(&reverse_ai.data.borrow())?;
        if existing.target != *target || existing.bump != bump {
            return Err(EdgeNamesError::BadReverse.into());
        }
        rev.pack(&mut reverse_ai.data.borrow_mut())?;
        return Ok(());
    }
    account_is_fresh(
        reverse_ai.owner,
        reverse_ai.lamports(),
        reverse_ai.data_is_empty(),
        program_id,
    )
    .map_err(|_| EdgeNamesError::BadReverse)?;
    create_program_account(
        payer,
        reverse_ai,
        system_program_ai,
        program_id,
        REVERSE_SIZE,
        &[REVERSE_SEED, target.as_ref(), &[bump]],
    )?;
    rev.pack(&mut reverse_ai.data.borrow_mut())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 0 - InitNamesConfig
// ---------------------------------------------------------------------------

fn init_config(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_init_config(rest)?;
    validate_init_config(args.burn_share_bps)?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let system_program_ai = account(accounts, 2)?;

    if !authority.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let (config_key, bump) = config_pda(program_id);
    if config_ai.key != &config_key {
        return Err(EdgeNamesError::BadPda.into());
    }
    account_is_fresh(
        config_ai.owner,
        config_ai.lamports(),
        config_ai.data_is_empty(),
        program_id,
    )?;

    create_program_account(
        authority,
        config_ai,
        system_program_ai,
        program_id,
        CONFIG_SIZE,
        &[CONFIG_SEED, &[bump]],
    )?;

    let cfg = NamesConfig {
        authority: *authority.key,
        burn_sink: Pubkey::new_from_array(args.burn_sink),
        treasury: Pubkey::new_from_array(args.treasury),
        base_fee_lamports: args.base_fee_lamports,
        short_fee_lamports: args.short_fee_lamports,
        burn_share_bps: args.burn_share_bps,
        total_registered: 0,
        total_burned: 0,
        paused: 0,
        bump,
    };
    write_config(config_ai, &cfg)?;

    solana_program::msg!(
        "PQ_NAME_INIT:{}:{}:{}:{}",
        config_ai.key,
        authority.key,
        args.base_fee_lamports,
        args.burn_share_bps
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 1 - RegisterName
// ---------------------------------------------------------------------------

fn register_name(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_register_name(rest)?;
    let target_pk = Pubkey::new_from_array(args.target);
    validate_new_target(&target_pk)?;

    let payer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let record_ai = account(accounts, 2)?;
    let burn_sink_ai = account(accounts, 3)?;
    let treasury_ai = account(accounts, 4)?;
    let system_program_ai = account(accounts, 5)?;
    let reverse_ai = accounts.get(6);

    if !payer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    if cfg.is_paused() {
        return Err(EdgeNamesError::Paused.into());
    }

    let name = args.name_args.name_bytes();
    validate_name(name)?;

    if burn_sink_ai.key.as_ref() != cfg.burn_sink.as_ref() {
        return Err(EdgeNamesError::InvalidArgument.into());
    }
    if treasury_ai.key.as_ref() != cfg.treasury.as_ref() {
        return Err(EdgeNamesError::InvalidArgument.into());
    }

    let (record_key, record_bump) = name_pda(program_id, name);
    if record_ai.key != &record_key {
        return Err(EdgeNamesError::BadPda.into());
    }
    account_is_fresh(
        record_ai.owner,
        record_ai.lamports(),
        record_ai.data_is_empty(),
        program_id,
    )?;

    let fee = fee_for_name(&cfg, name);
    validate_payer_balance(payer.lamports(), fee)?;
    let (burned, treasury_cut) = split_fee(fee, cfg.burn_share_bps);

    // Create the name record PDA before moving fee lamports so a failed
    // create cannot leave partial transfers behind.
    create_program_account(
        payer,
        record_ai,
        system_program_ai,
        program_id,
        RECORD_SIZE,
        &[NAME_SEED, name, &[record_bump]],
    )?;

    system_transfer(payer, burn_sink_ai, system_program_ai, burned)?;
    system_transfer(payer, treasury_ai, system_program_ai, treasury_cut)?;

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let record = NameRecord {
        owner: *payer.key,
        target: Pubkey::new_from_array(args.target),
        registered_at: now,
        updated_at: now,
        name_len: args.name_args.name_len,
        name: args.name_args.name,
        bump: record_bump,
    };
    write_record(record_ai, &record)?;

    if let Some(reverse_ai) = reverse_ai {
        if args.target == payer.key.to_bytes() {
            upsert_reverse(
                program_id,
                payer,
                payer.key,
                &args.name_args,
                reverse_ai,
                system_program_ai,
            )?;
        }
    }

    cfg.total_registered = cfg
        .total_registered
        .checked_add(1)
        .ok_or(EdgeNamesError::InvalidArgument)?;
    cfg.total_burned = cfg
        .total_burned
        .checked_add(burned)
        .ok_or(EdgeNamesError::InvalidArgument)?;
    write_config(config_ai, &cfg)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_NAME_REG:{}:{}:{}:{}:{}",
        name_str,
        payer.key,
        target_pk,
        fee,
        burned
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 - UpdateTarget
// ---------------------------------------------------------------------------

fn update_target(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_update_target(rest)?;
    let new_target = Pubkey::new_from_array(args.new_target);
    validate_new_target(&new_target)?;

    let owner = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    let name = args.name_args.name_bytes();
    let mut record = load_record(program_id, record_ai, name)?;
    if record.owner != *owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    record.target = new_target;
    record.updated_at = Clock::get()?.unix_timestamp;
    write_record(record_ai, &record)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_UPD:{}:{}:{}", name_str, owner.key, new_target);
    Ok(())
}

// ---------------------------------------------------------------------------
// 3 - TransferName
// ---------------------------------------------------------------------------

fn transfer_name(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_transfer_name(rest)?;
    let new_owner = Pubkey::new_from_array(args.new_owner);
    validate_new_owner(&new_owner)?;

    let owner = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    let name = args.name_args.name_bytes();
    let mut record = load_record(program_id, record_ai, name)?;
    if record.owner != *owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    record.owner = new_owner;
    record.updated_at = Clock::get()?.unix_timestamp;
    write_record(record_ai, &record)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_XFER:{}:{}:{}", name_str, owner.key, new_owner);
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 - SetReverse
// ---------------------------------------------------------------------------

fn set_reverse(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_set_reverse(rest)?;

    let target = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;
    let reverse_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !target.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let name = args.name_bytes();
    if record_ai.owner != program_id {
        return Err(EdgeNamesError::BadRecord.into());
    }
    let record = load_record(program_id, record_ai, name)?;
    if record.target != *target.key {
        return Err(EdgeNamesError::BadRecord.into());
    }

    upsert_reverse(
        program_id,
        target,
        target.key,
        &args,
        reverse_ai,
        system_program_ai,
    )?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_REV:{}:{}", target.key, name_str);
    Ok(())
}

// ---------------------------------------------------------------------------
// 5 - RotateAuthority
// ---------------------------------------------------------------------------

pub fn parse_rotate_authority(d: &[u8]) -> Result<Pubkey, ProgramError> {
    if d.len() != 32 {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let pk = Pubkey::new_from_array(d[0..32].try_into().unwrap());
    if pk == Pubkey::default() {
        return Err(EdgeNamesError::InvalidArgument.into());
    }
    Ok(pk)
}

fn rotate_authority(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let new_authority = parse_rotate_authority(rest)?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;

    if !authority.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_ai)?;
    if config.authority != *authority.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let old_authority = config.authority;
    config.authority = new_authority;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "PQ_NAMES_ROTATE_AUTHORITY:{}:{}",
        old_authority,
        config.authority
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use state::{padded_name, CONFIG_DISC, RECORD_DISC, REVERSE_DISC};

    fn program_id() -> Pubkey {
        Pubkey::new_from_array([7u8; 32])
    }

    fn pk(b: u8) -> Pubkey {
        Pubkey::new_from_array([b; 32])
    }

    fn sample_config() -> NamesConfig {
        NamesConfig {
            authority: pk(1),
            burn_sink: pk(2),
            treasury: pk(3),
            base_fee_lamports: 10_000_000,
            short_fee_lamports: 50_000_000,
            burn_share_bps: 8000,
            total_registered: 17,
            total_burned: 136_000_000,
            paused: 0,
            bump: 254,
        }
    }

    fn sample_record() -> NameRecord {
        let mut name = [0u8; MAX_NAME_LEN];
        name[..5].copy_from_slice(b"alice");
        NameRecord {
            owner: pk(4),
            target: pk(5),
            registered_at: 1_700_000_000,
            updated_at: 1_700_000_100,
            name_len: 5,
            name,
            bump: 253,
        }
    }

    fn sample_reverse() -> ReverseRecord {
        let mut name = [0u8; MAX_NAME_LEN];
        name[..5].copy_from_slice(b"alice");
        ReverseRecord {
            target: pk(5),
            name_len: 5,
            name,
            bump: 252,
        }
    }

    fn init_data(args: &InitConfigArgs) -> Vec<u8> {
        let mut d = vec![TAG_INIT_CONFIG];
        d.extend_from_slice(&args.burn_sink);
        d.extend_from_slice(&args.treasury);
        d.extend_from_slice(&args.base_fee_lamports.to_le_bytes());
        d.extend_from_slice(&args.short_fee_lamports.to_le_bytes());
        d.extend_from_slice(&args.burn_share_bps.to_le_bytes());
        d
    }

    fn name_with_target(tag: u8, name: &[u8], target: &[u8; 32]) -> Vec<u8> {
        let mut d = vec![tag, name.len() as u8];
        d.extend_from_slice(name);
        d.extend_from_slice(target);
        d
    }

    // ---- name validation ----

    #[test]
    fn valid_names_accepted() {
        assert_eq!(validate_name(b"a"), Ok(()));
        assert_eq!(validate_name(b"alice"), Ok(()));
        assert_eq!(validate_name(b"pq-1"), Ok(()));
        assert_eq!(validate_name(b"a-b-c"), Ok(()));
        assert_eq!(validate_name(b"0-9"), Ok(()));
        assert_eq!(validate_name(&[b'a'; 32]), Ok(()));
        assert_eq!(validate_name(b"x-1-2-3"), Ok(()));
    }

    #[test]
    fn invalid_names_rejected() {
        assert_eq!(validate_name(b""), Err(EdgeNamesError::InvalidName));
        assert_eq!(
            validate_name(&[b'a'; 33]),
            Err(EdgeNamesError::InvalidName)
        );
        assert_eq!(validate_name(b"-alice"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"alice-"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a--b"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"Alice"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a_b"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a.b"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a b"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a\x00b"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"a\xffb"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"-"), Err(EdgeNamesError::InvalidName));
        assert_eq!(validate_name(b"--"), Err(EdgeNamesError::InvalidName));
    }

    // ---- fee split ----

    #[test]
    fn fee_split_80_20_exact() {
        // 10_000_000 * 8000 / 10000 = 8_000_000 burned, 2_000_000 treasury.
        assert_eq!(split_fee(10_000_000, 8000), (8_000_000, 2_000_000));
        assert_eq!(split_fee(1_000, 8000), (800, 200));
    }

    #[test]
    fn fee_split_rounding_and_extremes() {
        // 999 * 8000 / 10000 = 799.2 -> 799 burned, 200 treasury (sum preserved).
        assert_eq!(split_fee(999, 8000), (799, 200));
        assert_eq!(split_fee(1, 8000), (0, 1));
        assert_eq!(split_fee(0, 8000), (0, 0));
        assert_eq!(split_fee(10_000, 10_000), (10_000, 0));
        assert_eq!(split_fee(10_000, 0), (0, 10_000));
        // u64::MAX * 10000 stays within u128.
        let (b, t) = split_fee(u64::MAX, 10_000);
        assert_eq!(b, u64::MAX);
        assert_eq!(t, 0);
        let (b, t) = split_fee(u64::MAX, 5000);
        assert_eq!(b, u64::MAX / 2);
        assert_eq!(b + t, u64::MAX);
    }

    #[test]
    fn short_name_fee_selection() {
        let cfg = sample_config();
        assert_eq!(fee_for_name(&cfg, b"a"), cfg.short_fee_lamports);
        assert_eq!(fee_for_name(&cfg, b"abcd"), cfg.short_fee_lamports);
        assert_eq!(fee_for_name(&cfg, b"abcde"), cfg.base_fee_lamports);
        assert_eq!(fee_for_name(&cfg, &[b'z'; 32]), cfg.base_fee_lamports);
    }

    #[test]
    fn burn_share_validation_bounds() {
        assert_eq!(validate_init_config(0), Ok(()));
        assert_eq!(validate_init_config(8000), Ok(()));
        assert_eq!(validate_init_config(10_000), Ok(()));
        assert_eq!(
            validate_init_config(10_001),
            Err(EdgeNamesError::InvalidArgument)
        );
        assert_eq!(
            validate_init_config(u16::MAX),
            Err(EdgeNamesError::InvalidArgument)
        );
    }

    #[test]
    fn payer_balance_validation() {
        assert_eq!(validate_payer_balance(100, 100), Ok(()));
        assert_eq!(validate_payer_balance(101, 100), Ok(()));
        assert_eq!(
            validate_payer_balance(99, 100),
            Err(EdgeNamesError::InsufficientFee)
        );
        assert_eq!(
            validate_payer_balance(0, 1),
            Err(EdgeNamesError::InsufficientFee)
        );
    }

    // ---- state encode/decode ----

    #[test]
    fn config_roundtrip_and_offsets() {
        assert_eq!(CONFIG_SIZE, 140);
        let cfg = sample_config();
        let mut buf = vec![0u8; CONFIG_SIZE];
        cfg.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], &CONFIG_DISC);
        assert_eq!(&buf[8..40], &[1u8; 32]);
        assert_eq!(&buf[40..72], &[2u8; 32]);
        assert_eq!(&buf[72..104], &[3u8; 32]);
        assert_eq!(&buf[104..112], &10_000_000u64.to_le_bytes());
        assert_eq!(&buf[112..120], &50_000_000u64.to_le_bytes());
        assert_eq!(&buf[120..122], &8000u16.to_le_bytes());
        assert_eq!(&buf[122..130], &17u64.to_le_bytes());
        assert_eq!(&buf[130..138], &136_000_000u64.to_le_bytes());
        assert_eq!(buf[138], 0);
        assert_eq!(buf[139], 254);
        let back = NamesConfig::unpack(&buf).unwrap();
        assert_eq!(back, cfg);
        assert!(!back.is_paused());
    }

    #[test]
    fn config_rejects_bad_length_and_discriminator() {
        let mut buf = vec![0u8; CONFIG_SIZE];
        sample_config().pack(&mut buf).unwrap();
        assert_eq!(
            NamesConfig::unpack(&buf[..CONFIG_SIZE - 1]),
            Err(ProgramError::InvalidAccountData)
        );
        buf[0] = b'X';
        assert_eq!(
            NamesConfig::unpack(&buf),
            Err(ProgramError::InvalidAccountData)
        );
        let mut small = vec![0u8; CONFIG_SIZE - 1];
        assert_eq!(
            sample_config().pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
    }

    #[test]
    fn record_roundtrip_and_offsets() {
        assert_eq!(RECORD_SIZE, 122);
        let rec = sample_record();
        let mut buf = vec![0u8; RECORD_SIZE];
        rec.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], &RECORD_DISC);
        assert_eq!(&buf[8..40], &[4u8; 32]);
        assert_eq!(&buf[40..72], &[5u8; 32]);
        assert_eq!(&buf[72..80], &1_700_000_000i64.to_le_bytes());
        assert_eq!(&buf[80..88], &1_700_000_100i64.to_le_bytes());
        assert_eq!(buf[88], 5);
        assert_eq!(&buf[89..94], b"alice");
        assert_eq!(&buf[94..121], &[0u8; 27]);
        assert_eq!(buf[121], 253);
        let back = NameRecord::unpack(&buf).unwrap();
        assert_eq!(back, rec);
        assert_eq!(back.name_bytes(), b"alice");
    }

    #[test]
    fn record_rejects_bad_length_disc_and_name_len() {
        let mut buf = vec![0u8; RECORD_SIZE];
        sample_record().pack(&mut buf).unwrap();
        assert_eq!(
            NameRecord::unpack(&buf[..RECORD_SIZE - 1]),
            Err(ProgramError::InvalidAccountData)
        );
        let mut bad = buf.clone();
        bad[0] = b'X';
        assert_eq!(
            NameRecord::unpack(&bad),
            Err(ProgramError::InvalidAccountData)
        );
        let mut bad_len = buf.clone();
        bad_len[88] = 33;
        assert_eq!(
            NameRecord::unpack(&bad_len),
            Err(ProgramError::InvalidAccountData)
        );
        bad_len[88] = 32;
        assert!(NameRecord::unpack(&bad_len).is_ok());
        let mut small = vec![0u8; RECORD_SIZE - 1];
        assert_eq!(
            sample_record().pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
        let mut too_big = sample_record();
        too_big.name_len = 33;
        assert_eq!(
            too_big.pack(&mut buf),
            Err(ProgramError::InvalidAccountData)
        );
    }

    #[test]
    fn reverse_roundtrip_and_offsets() {
        assert_eq!(REVERSE_SIZE, 74);
        let rev = sample_reverse();
        let mut buf = vec![0u8; REVERSE_SIZE];
        rev.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], &REVERSE_DISC);
        assert_eq!(&buf[8..40], &[5u8; 32]);
        assert_eq!(buf[40], 5);
        assert_eq!(&buf[41..46], b"alice");
        assert_eq!(&buf[46..73], &[0u8; 27]);
        assert_eq!(buf[73], 252);
        let back = ReverseRecord::unpack(&buf).unwrap();
        assert_eq!(back, rev);
        assert_eq!(back.name_bytes(), b"alice");

        let mut bad = buf.clone();
        bad[40] = 33;
        assert_eq!(
            ReverseRecord::unpack(&bad),
            Err(ProgramError::InvalidAccountData)
        );
        let mut small = vec![0u8; REVERSE_SIZE - 1];
        assert_eq!(
            sample_reverse().pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
    }

    // ---- PDA derivation ----

    #[test]
    fn pda_derivations_match_find_program_address() {
        let pid = program_id();
        let (cfg, cfg_bump) = config_pda(&pid);
        assert_eq!(
            (cfg, cfg_bump),
            Pubkey::find_program_address(&[b"names-config"], &pid)
        );

        let (name_key, name_bump) = name_pda(&pid, b"alice");
        assert_eq!(
            (name_key, name_bump),
            Pubkey::find_program_address(&[b"pq-name", b"alice"], &pid)
        );
        assert_ne!(name_key, name_pda(&pid, b"bob").0);
        assert_ne!(name_key, name_pda(&pk(9), b"alice").0);

        let target = pk(5);
        let (rev, rev_bump) = reverse_pda(&pid, &target);
        assert_eq!(
            (rev, rev_bump),
            Pubkey::find_program_address(&[b"pq-reverse", target.as_ref()], &pid)
        );
        assert_ne!(rev, reverse_pda(&pid, &pk(6)).0);
        assert_ne!(cfg, name_key);
    }

    #[test]
    fn padded_name_bounds() {
        let p = padded_name(b"alice").unwrap();
        assert_eq!(&p[..5], b"alice");
        assert_eq!(&p[5..], &[0u8; 27]);
        assert_eq!(padded_name(&[b'a'; 32]).unwrap(), [b'a'; 32]);
        assert_eq!(padded_name(b""), Err(ProgramError::InvalidInstructionData));
        assert_eq!(
            padded_name(&[b'a'; 33]),
            Err(ProgramError::InvalidInstructionData)
        );
    }

    // ---- instruction parsing ----

    #[test]
    fn parse_init_config_exact() {
        let args = InitConfigArgs {
            burn_sink: [2u8; 32],
            treasury: [3u8; 32],
            base_fee_lamports: 10_000_000,
            short_fee_lamports: 50_000_000,
            burn_share_bps: 8000,
        };
        let data = init_data(&args);
        assert_eq!(data.len(), 1 + INIT_CONFIG_LEN);
        assert_eq!(parse_init_config(&data[1..]).unwrap(), args);
        assert_eq!(
            parse_init_config(&data[1..data.len() - 1]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        assert_eq!(
            parse_init_config(&data[1..data.len() - 1]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
    }

    #[test]
    fn parse_register_name_exact_and_errors() {
        let target = [5u8; 32];
        let data = name_with_target(TAG_REGISTER_NAME, b"alice", &target);
        let parsed = parse_register_name(&data[1..]).unwrap();
        assert_eq!(parsed.name_args.name_len, 5);
        assert_eq!(parsed.name_args.name_bytes(), b"alice");
        assert_eq!(parsed.target, target);

        // Truncated / trailing bytes rejected.
        assert_eq!(
            parse_register_name(&data[1..data.len() - 1]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        let mut long = data[1..].to_vec();
        long.push(0);
        assert_eq!(
            parse_register_name(&long),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        // name_len > 32 rejected.
        assert_eq!(
            parse_register_name(&[33u8; 1]),
            Err(EdgeNamesError::InvalidName.into())
        );
        // Invalid name rejected at parse.
        let bad = name_with_target(TAG_REGISTER_NAME, b"-bad", &target);
        assert_eq!(
            parse_register_name(&bad[1..]),
            Err(EdgeNamesError::InvalidName.into())
        );
        assert_eq!(
            parse_register_name(&[]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
    }

    #[test]
    fn parse_update_and_transfer_exact() {
        let target = [9u8; 32];
        let upd = name_with_target(TAG_UPDATE_TARGET, b"bob-1", &target);
        let parsed = parse_update_target(&upd[1..]).unwrap();
        assert_eq!(parsed.name_args.name_bytes(), b"bob-1");
        assert_eq!(parsed.new_target, target);
        assert_eq!(
            parse_update_target(&upd[1..upd.len() - 2]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );

        let xfer = name_with_target(TAG_TRANSFER_NAME, b"a", &target);
        let parsed = parse_transfer_name(&xfer[1..]).unwrap();
        assert_eq!(parsed.name_args.name_bytes(), b"a");
        assert_eq!(parsed.new_owner, target);
        assert_eq!(
            parse_transfer_name(&[1u8, b'A'].iter().chain(&[0u8; 32]).copied().collect::<Vec<u8>>()),
            Err(EdgeNamesError::InvalidName.into())
        );
    }

    #[test]
    fn parse_set_reverse_exact() {
        let mut data = vec![TAG_SET_REVERSE, 3];
        data.extend_from_slice(b"abc");
        let parsed = parse_set_reverse(&data[1..]).unwrap();
        assert_eq!(parsed.name_len, 3);
        assert_eq!(parsed.name_bytes(), b"abc");
        assert_eq!(
            parse_set_reverse(&[0u8]),
            Err(EdgeNamesError::InvalidName.into())
        );
        assert_eq!(
            parse_set_reverse(&[2u8, b'a']),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        assert_eq!(
            parse_set_reverse(&[3u8, b'a', b'-', b'-']),
            Err(EdgeNamesError::InvalidName.into())
        );
    }

    // ---- account freshness / ownership ----

    #[test]
    fn freshness_blocks_reuse() {
        let pid = program_id();
        assert_eq!(account_is_fresh(&system_program::ID, 0, true, &pid), Ok(()));
        assert_eq!(
            account_is_fresh(&pid, 1_000_000, false, &pid),
            Err(EdgeNamesError::AlreadyInitialized)
        );
        assert_eq!(
            account_is_fresh(&system_program::ID, 0, false, &pid),
            Err(EdgeNamesError::AlreadyInitialized)
        );
        // Pre-funded System-owned empty accounts are fresh (griefing fix).
        assert_eq!(
            account_is_fresh(&system_program::ID, 1, true, &pid),
            Ok(())
        );
        assert_eq!(
            account_is_fresh(&system_program::ID, 1_000_000, true, &pid),
            Ok(())
        );
        assert_eq!(
            account_is_fresh(&pk(9), 0, true, &pid),
            Err(EdgeNamesError::AlreadyInitialized)
        );
    }

    #[test]
    fn new_owner_and_target_reject_default() {
        assert_eq!(validate_new_owner(&Pubkey::default()), Err(EdgeNamesError::InvalidArgument));
        assert_eq!(validate_new_owner(&pk(1)), Ok(()));
        assert_eq!(validate_new_target(&Pubkey::default()), Err(EdgeNamesError::InvalidArgument));
        assert_eq!(validate_new_target(&pk(1)), Ok(()));
    }

    #[test]
    fn register_name_rejects_default_target() {
        let pid = program_id();
        let data = name_with_target(TAG_REGISTER_NAME, b"alice", &[0u8; 32]);
        // Rejected at argument validation before any account access.
        assert_eq!(
            process_instruction(&pid, &[], &data),
            Err(EdgeNamesError::InvalidArgument.into())
        );
        // Non-default target passes argument validation and reaches account
        // checks.
        let ok = name_with_target(TAG_REGISTER_NAME, b"alice", &[5u8; 32]);
        assert_eq!(
            process_instruction(&pid, &[], &ok),
            Err(ProgramError::NotEnoughAccountKeys)
        );
    }

    #[test]
    fn process_rejects_empty_and_unknown_tags() {
        let pid = program_id();
        assert_eq!(
            process_instruction(&pid, &[], &[]),
            Err(ProgramError::InvalidInstructionData)
        );
        assert_eq!(
            process_instruction(&pid, &[], &[6u8]),
            Err(ProgramError::InvalidInstructionData)
        );
        assert_eq!(
            process_instruction(&pid, &[], &[255u8]),
            Err(ProgramError::InvalidInstructionData)
        );
    }

    #[test]
    fn process_rejects_short_payloads_and_missing_accounts() {
        let pid = program_id();
        // Tag 0 with wrong payload length.
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_INIT_CONFIG]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        // Tag 0 valid payload, no accounts.
        let args = InitConfigArgs {
            burn_sink: [2u8; 32],
            treasury: [3u8; 32],
            base_fee_lamports: 1,
            short_fee_lamports: 2,
            burn_share_bps: 8000,
        };
        assert_eq!(
            process_instruction(&pid, &[], &init_data(&args)),
            Err(ProgramError::NotEnoughAccountKeys)
        );
        // Tag 1 valid payload, no accounts.
        let data = name_with_target(TAG_REGISTER_NAME, b"alice", &[5u8; 32]);
        assert_eq!(
            process_instruction(&pid, &[], &data),
            Err(ProgramError::NotEnoughAccountKeys)
        );
        // Tag 4 invalid name rejected before account checks.
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_SET_REVERSE, 2, b'-', b'a']),
            Err(EdgeNamesError::InvalidName.into())
        );
        // Tag 5 RotateAuthority validation & account check.
        let next = Pubkey::new_from_array([9u8; 32]);
        assert_eq!(parse_rotate_authority(next.as_ref()).unwrap(), next);
        assert_eq!(
            parse_rotate_authority(Pubkey::default().as_ref()),
            Err(EdgeNamesError::InvalidArgument.into())
        );
        assert_eq!(
            parse_rotate_authority(&[1u8; 31]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );
        let mut rot_data = Vec::with_capacity(33);
        rot_data.push(TAG_ROTATE_AUTHORITY);
        rot_data.extend_from_slice(next.as_ref());
        assert_eq!(
            process_instruction(&pid, &[], &rot_data),
            Err(ProgramError::NotEnoughAccountKeys)
        );
    }
}
