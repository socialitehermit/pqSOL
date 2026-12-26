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
//!   6 CreateSubdomain  [6, parent_len:u8, parent[parent_len], sub_len:u8,
//!                       sub[sub_len], owner:32, target:32]
//!   7 UpdateSubdomain  [7, parent_len:u8, parent[parent_len], sub_len:u8,
//!                       sub[sub_len], new_owner:32, new_target:32]
//!   8 SetRecord        [8, domain_kind:u8 (0=root, 1=sub), record_type:u8,
//!                       val_len:u8, val[val_len]]
//!   9 DeleteRecord     [9, record_type:u8]
//!  10 ClearReverse     [10]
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
    config_pda, name_pda, profile_record_pda, reverse_pda, subdomain_pda, NameRecord,
    NamesConfig, ProfileRecord, ReverseRecord, SubdomainRecord, BPS_DENOMINATOR, CONFIG_SEED,
    CONFIG_SIZE, DOMAIN_KIND_ROOT, DOMAIN_KIND_SUB, MAX_NAME_LEN, MAX_RECORD_VALUE_LEN, NAME_SEED,
    PROFILE_RECORD_SEED, PROFILE_RECORD_SIZE, RECORD_DISC, RECORD_SIZE, RECORD_TYPE_COUNT,
    REVERSE_SEED, REVERSE_SIZE, SHORT_NAME_MAX_LEN, SUB_DISC, SUB_SEED, SUB_SIZE,
};

pub const TAG_INIT_CONFIG: u8 = 0;
pub const TAG_REGISTER_NAME: u8 = 1;
pub const TAG_UPDATE_TARGET: u8 = 2;
pub const TAG_TRANSFER_NAME: u8 = 3;
pub const TAG_SET_REVERSE: u8 = 4;
pub const TAG_ROTATE_AUTHORITY: u8 = 5;
pub const TAG_CREATE_SUBDOMAIN: u8 = 6;
pub const TAG_UPDATE_SUBDOMAIN: u8 = 7;
pub const TAG_SET_RECORD: u8 = 8;
pub const TAG_DELETE_RECORD: u8 = 9;
pub const TAG_CLEAR_REVERSE: u8 = 10;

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
    BadSubdomain = 6312,
    BadRecordType = 6313,
    InvalidRecordValue = 6314,
    BadProfileRecord = 6315,
    BadDomainKind = 6316,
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
        TAG_CREATE_SUBDOMAIN => create_subdomain(program_id, accounts, rest),
        TAG_UPDATE_SUBDOMAIN => update_subdomain(program_id, accounts, rest),
        TAG_SET_RECORD => set_record(program_id, accounts, rest),
        TAG_DELETE_RECORD => delete_record(program_id, accounts, rest),
        TAG_CLEAR_REVERSE => clear_reverse(program_id, accounts, rest),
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SubdomainArgs {
    pub parent: NameArgs,
    pub sub: NameArgs,
    pub owner: [u8; 32],
    pub target: [u8; 32],
}

pub fn parse_subdomain_args(d: &[u8]) -> Result<SubdomainArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let parent_len = d[0] as usize;
    if parent_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let sub_len_off = 1 + parent_len;
    if d.len() <= sub_len_off {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let sub_len = d[sub_len_off] as usize;
    if sub_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = sub_len_off + 1 + sub_len + 32 + 32;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let parent = parse_name_args(&d[..sub_len_off])?;
    let sub = parse_name_args(&d[sub_len_off..sub_len_off + 1 + sub_len])?;
    let owner_off = sub_len_off + 1 + sub_len;
    let owner: [u8; 32] = d[owner_off..owner_off + 32].try_into().unwrap();
    let target: [u8; 32] = d[owner_off + 32..expected].try_into().unwrap();
    Ok(SubdomainArgs {
        parent,
        sub,
        owner,
        target,
    })
}

pub fn validate_domain_kind(domain_kind: u8) -> Result<(), EdgeNamesError> {
    if domain_kind == DOMAIN_KIND_ROOT || domain_kind == DOMAIN_KIND_SUB {
        Ok(())
    } else {
        Err(EdgeNamesError::BadDomainKind)
    }
}

pub fn validate_record_type(record_type: u8) -> Result<(), EdgeNamesError> {
    if (record_type as usize) < RECORD_TYPE_COUNT {
        Ok(())
    } else {
        Err(EdgeNamesError::BadRecordType)
    }
}

pub fn validate_record_value(val: &[u8]) -> Result<(), EdgeNamesError> {
    if val.is_empty() || val.len() > MAX_RECORD_VALUE_LEN {
        return Err(EdgeNamesError::InvalidRecordValue);
    }
    if core::str::from_utf8(val).is_err() {
        return Err(EdgeNamesError::InvalidRecordValue);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SetRecordArgs {
    pub domain_kind: u8,
    pub record_type: u8,
    pub val_len: u8,
    pub val: [u8; MAX_RECORD_VALUE_LEN],
}

impl SetRecordArgs {
    pub fn value_bytes(&self) -> &[u8] {
        &self.val[..self.val_len as usize]
    }
}

pub fn parse_set_record(d: &[u8]) -> Result<SetRecordArgs, ProgramError> {
    if d.len() < 3 {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let domain_kind = d[0];
    let record_type = d[1];
    let val_len = d[2] as usize;
    validate_domain_kind(domain_kind)?;
    validate_record_type(record_type)?;
    if val_len == 0 || val_len > MAX_RECORD_VALUE_LEN {
        return Err(EdgeNamesError::InvalidRecordValue.into());
    }
    let expected = 3 + val_len;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let val_slice = &d[3..expected];
    validate_record_value(val_slice)?;
    let mut val = [0u8; MAX_RECORD_VALUE_LEN];
    val[..val_len].copy_from_slice(val_slice);
    Ok(SetRecordArgs {
        domain_kind,
        record_type,
        val_len: val_len as u8,
        val,
    })
}

pub fn parse_delete_record(d: &[u8]) -> Result<u8, ProgramError> {
    if d.len() != 1 {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let record_type = d[0];
    validate_record_type(record_type)?;
    Ok(record_type)
}

/// Authorizes a subdomain update if the signer is either the subdomain owner
/// or the parent root domain owner (SNS parent revoke/re-assign semantics).
pub fn authorize_subdomain_update(
    signer: &Pubkey,
    sub_owner: &Pubkey,
    parent_owner: &Pubkey,
) -> Result<(), EdgeNamesError> {
    if signer == sub_owner || signer == parent_owner {
        Ok(())
    } else {
        Err(EdgeNamesError::Unauthorized)
    }
}

/// Applies non-default owner/target updates to a `SubdomainRecord`.
pub fn apply_subdomain_update(
    rec: &mut SubdomainRecord,
    new_owner: &Pubkey,
    new_target: &Pubkey,
) {
    if *new_owner != Pubkey::default() {
        rec.owner = *new_owner;
    }
    if *new_target != Pubkey::default() {
        rec.target = *new_target;
    }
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

fn load_subdomain(
    program_id: &Pubkey,
    ai: &AccountInfo,
    parent_pda: &Pubkey,
    sub: &[u8],
) -> Result<SubdomainRecord, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeNamesError::BadSubdomain.into());
    }
    let rec = SubdomainRecord::unpack(&ai.data.borrow())?;
    let (expected, bump) = subdomain_pda(program_id, parent_pda, sub);
    if ai.key != &expected || rec.bump != bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if rec.parent_pda != *parent_pda || rec.sub_bytes() != sub {
        return Err(EdgeNamesError::BadSubdomain.into());
    }
    Ok(rec)
}

fn write_subdomain(ai: &AccountInfo, rec: &SubdomainRecord) -> ProgramResult {
    rec.pack(&mut ai.data.borrow_mut())
}

/// Verifies `domain_ai` is a canonical `PQNAME02` root or `PQSUB001` subdomain
/// PDA owned by `program_id` and returns its current owner. When
/// `expected_kind` is `Some(kind)`, enforces that exact kind.
fn load_domain_owner(
    program_id: &Pubkey,
    domain_ai: &AccountInfo,
    expected_kind: Option<u8>,
) -> Result<Pubkey, ProgramError> {
    if domain_ai.owner != program_id {
        return Err(EdgeNamesError::BadRecord.into());
    }
    let data = domain_ai.data.borrow();
    if data.len() < 8 {
        return Err(EdgeNamesError::BadRecord.into());
    }
    let disc: [u8; 8] = data[0..8].try_into().unwrap();
    let kind = if disc == RECORD_DISC {
        DOMAIN_KIND_ROOT
    } else if disc == SUB_DISC {
        DOMAIN_KIND_SUB
    } else {
        return Err(EdgeNamesError::BadRecord.into());
    };
    if let Some(want) = expected_kind {
        if kind != want {
            return Err(EdgeNamesError::BadDomainKind.into());
        }
    }
    if kind == DOMAIN_KIND_ROOT {
        let rec = NameRecord::unpack(&data)?;
        let name = rec.name_bytes();
        validate_name(name)?;
        let (expected, bump) = name_pda(program_id, name);
        if domain_ai.key != &expected || rec.bump != bump {
            return Err(EdgeNamesError::BadPda.into());
        }
        Ok(rec.owner)
    } else {
        let rec = SubdomainRecord::unpack(&data)?;
        let sub = rec.sub_bytes();
        validate_name(sub)?;
        let (expected, bump) = subdomain_pda(program_id, &rec.parent_pda, sub);
        if domain_ai.key != &expected || rec.bump != bump {
            return Err(EdgeNamesError::BadPda.into());
        }
        Ok(rec.owner)
    }
}

/// Closes a program-owned PDA, refunding 100% of lamports to `recipient`,
/// zeroing and truncating account data, and assigning back to System Program.
fn close_program_account(target: &AccountInfo, recipient: &AccountInfo) -> ProgramResult {
    if target.key == recipient.key {
        return Err(EdgeNamesError::InvalidArgument.into());
    }
    let refunded = target.lamports();
    {
        let mut data = target.try_borrow_mut_data()?;
        data.fill(0);
    }
    **target.try_borrow_mut_lamports()? = 0;
    let dest = recipient.lamports();
    **recipient.try_borrow_mut_lamports()? = dest
        .checked_add(refunded)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    #[allow(deprecated)]
    target.realloc(0, false)?;
    target.assign(&system_program::ID);
    Ok(())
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
// 6 - CreateSubdomain
// ---------------------------------------------------------------------------

fn create_subdomain(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_subdomain_args(rest)?;
    let owner_pk = Pubkey::new_from_array(args.owner);
    let target_pk = Pubkey::new_from_array(args.target);
    validate_new_owner(&owner_pk)?;
    validate_new_target(&target_pk)?;

    let parent_owner = account(accounts, 0)?;
    let parent_record_ai = account(accounts, 1)?;
    let subdomain_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !parent_owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let parent = args.parent.name_bytes();
    let sub = args.sub.name_bytes();
    let parent_rec = load_record(program_id, parent_record_ai, parent)?;
    if parent_rec.owner != *parent_owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let (sub_key, sub_bump) = subdomain_pda(program_id, parent_record_ai.key, sub);
    if subdomain_ai.key != &sub_key {
        return Err(EdgeNamesError::BadPda.into());
    }
    account_is_fresh(
        subdomain_ai.owner,
        subdomain_ai.lamports(),
        subdomain_ai.data_is_empty(),
        program_id,
    )?;

    create_program_account(
        parent_owner,
        subdomain_ai,
        system_program_ai,
        program_id,
        SUB_SIZE,
        &[SUB_SEED, parent_record_ai.key.as_ref(), sub, &[sub_bump]],
    )?;

    let now = Clock::get()?.unix_timestamp;
    let rec = SubdomainRecord {
        parent_pda: *parent_record_ai.key,
        owner: owner_pk,
        target: target_pk,
        created_at: now,
        sub_len: args.sub.name_len,
        sub: args.sub.name,
        bump: sub_bump,
    };
    write_subdomain(subdomain_ai, &rec)?;

    let parent_str = core::str::from_utf8(parent).map_err(|_| EdgeNamesError::InvalidName)?;
    let sub_str = core::str::from_utf8(sub).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_SUB_CREATE:{}.{}:{}:{}",
        sub_str,
        parent_str,
        owner_pk,
        target_pk
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 7 - UpdateSubdomain
// ---------------------------------------------------------------------------

fn update_subdomain(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_subdomain_args(rest)?;
    let new_owner = Pubkey::new_from_array(args.owner);
    let new_target = Pubkey::new_from_array(args.target);
    if new_owner == Pubkey::default() && new_target == Pubkey::default() {
        return Err(EdgeNamesError::InvalidArgument.into());
    }

    let signer = account(accounts, 0)?;
    let parent_record_ai = account(accounts, 1)?;
    let subdomain_ai = account(accounts, 2)?;

    if !signer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let parent = args.parent.name_bytes();
    let sub = args.sub.name_bytes();
    let parent_rec = load_record(program_id, parent_record_ai, parent)?;
    let mut sub_rec = load_subdomain(program_id, subdomain_ai, parent_record_ai.key, sub)?;
    authorize_subdomain_update(signer.key, &sub_rec.owner, &parent_rec.owner)?;

    apply_subdomain_update(&mut sub_rec, &new_owner, &new_target);
    write_subdomain(subdomain_ai, &sub_rec)?;

    let parent_str = core::str::from_utf8(parent).map_err(|_| EdgeNamesError::InvalidName)?;
    let sub_str = core::str::from_utf8(sub).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_SUB_UPD:{}.{}:{}:{}:{}",
        sub_str,
        parent_str,
        signer.key,
        sub_rec.owner,
        sub_rec.target
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 8 - SetRecord
// ---------------------------------------------------------------------------

fn set_record(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_set_record(rest)?;

    let owner = account(accounts, 0)?;
    let domain_ai = account(accounts, 1)?;
    let record_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let domain_owner = load_domain_owner(program_id, domain_ai, Some(args.domain_kind))?;
    if domain_owner != *owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let (expected_rec, rec_bump) =
        profile_record_pda(program_id, domain_ai.key, args.record_type);
    if record_ai.key != &expected_rec {
        return Err(EdgeNamesError::BadPda.into());
    }

    if record_ai.owner == program_id {
        let existing = ProfileRecord::unpack(&record_ai.data.borrow())?;
        if existing.domain_pda != *domain_ai.key
            || existing.record_type != args.record_type
            || existing.bump != rec_bump
        {
            return Err(EdgeNamesError::BadProfileRecord.into());
        }
    } else {
        account_is_fresh(
            record_ai.owner,
            record_ai.lamports(),
            record_ai.data_is_empty(),
            program_id,
        )?;
        create_program_account(
            owner,
            record_ai,
            system_program_ai,
            program_id,
            PROFILE_RECORD_SIZE,
            &[
                PROFILE_RECORD_SEED,
                domain_ai.key.as_ref(),
                &[args.record_type],
                &[rec_bump],
            ],
        )?;
    }

    let now = Clock::get()?.unix_timestamp;
    let rec = ProfileRecord {
        domain_pda: *domain_ai.key,
        record_type: args.record_type,
        updated_at: now,
        val_len: args.val_len,
        val: args.val,
        bump: rec_bump,
    };
    rec.pack(&mut record_ai.data.borrow_mut())?;

    solana_program::msg!(
        "PQ_REC_SET:{}:{}:{}",
        domain_ai.key,
        args.record_type,
        args.val_len
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 9 - DeleteRecord
// ---------------------------------------------------------------------------

fn delete_record(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let record_type = parse_delete_record(rest)?;

    let owner = account(accounts, 0)?;
    let domain_ai = account(accounts, 1)?;
    let record_ai = account(accounts, 2)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let domain_owner = load_domain_owner(program_id, domain_ai, None)?;
    if domain_owner != *owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let (expected_rec, rec_bump) = profile_record_pda(program_id, domain_ai.key, record_type);
    if record_ai.key != &expected_rec {
        return Err(EdgeNamesError::BadPda.into());
    }
    if record_ai.owner != program_id {
        return Err(EdgeNamesError::BadProfileRecord.into());
    }
    {
        let data = record_ai.data.borrow();
        let existing = ProfileRecord::unpack(&data)?;
        if existing.domain_pda != *domain_ai.key
            || existing.record_type != record_type
            || existing.bump != rec_bump
        {
            return Err(EdgeNamesError::BadProfileRecord.into());
        }
    }

    let refunded = record_ai.lamports();
    close_program_account(record_ai, owner)?;

    solana_program::msg!(
        "PQ_REC_DEL:{}:{}:{}",
        domain_ai.key,
        record_type,
        refunded
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 10 - ClearReverse
// ---------------------------------------------------------------------------

fn clear_reverse(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if !rest.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }

    let owner = account(accounts, 0)?;
    let reverse_ai = account(accounts, 1)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let (expected_rev, rev_bump) = reverse_pda(program_id, owner.key);
    if reverse_ai.key != &expected_rev {
        return Err(EdgeNamesError::BadPda.into());
    }
    if reverse_ai.owner != program_id {
        return Err(EdgeNamesError::BadReverse.into());
    }
    {
        let data = reverse_ai.data.borrow();
        let existing = ReverseRecord::unpack(&data)?;
        if existing.target != *owner.key || existing.bump != rev_bump {
            return Err(EdgeNamesError::BadReverse.into());
        }
    }

    let refunded = reverse_ai.lamports();
    close_program_account(reverse_ai, owner)?;

    solana_program::msg!("PQ_NAME_REV_CLR:{}:{}", owner.key, refunded);
    Ok(())
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use state::{padded_name, CONFIG_DISC, PROFILE_RECORD_DISC, RECORD_DISC, REVERSE_DISC};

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
            process_instruction(&pid, &[], &[11u8]),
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

    // ---- SNS parity: subdomains, profile records, delete & clear reverse ----

    fn off_curve_pda(tag: &[u8]) -> Pubkey {
        let (pda, _) =
            Pubkey::find_program_address(&[b"typed-signer", &[1u8], tag], &system_program::ID);
        assert!(!pda.is_on_curve());
        pda
    }

    fn sub_ix_data(tag: u8, parent: &[u8], sub: &[u8], owner: &Pubkey, target: &Pubkey) -> Vec<u8> {
        let mut d = vec![tag, parent.len() as u8];
        d.extend_from_slice(parent);
        d.push(sub.len() as u8);
        d.extend_from_slice(sub);
        d.extend_from_slice(owner.as_ref());
        d.extend_from_slice(target.as_ref());
        d
    }

    fn set_record_ix_data(kind: u8, rec_type: u8, val: &[u8]) -> Vec<u8> {
        let mut d = vec![TAG_SET_RECORD, kind, rec_type, val.len() as u8];
        d.extend_from_slice(val);
        d
    }

    fn make_root_record_bytes(pid: &Pubkey, name: &[u8], owner: Pubkey, target: Pubkey) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = name_pda(pid, name);
        let rec = NameRecord {
            owner,
            target,
            registered_at: 100,
            updated_at: 100,
            name_len: name.len() as u8,
            name: padded_name(name).unwrap(),
            bump,
        };
        let mut buf = vec![0u8; RECORD_SIZE];
        rec.pack(&mut buf).unwrap();
        (pda, buf)
    }

    fn make_sub_record_bytes(
        pid: &Pubkey,
        parent_pda: &Pubkey,
        sub: &[u8],
        owner: Pubkey,
        target: Pubkey,
    ) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = subdomain_pda(pid, parent_pda, sub);
        let rec = SubdomainRecord {
            parent_pda: *parent_pda,
            owner,
            target,
            created_at: 200,
            sub_len: sub.len() as u8,
            sub: padded_name(sub).unwrap(),
            bump,
        };
        let mut buf = vec![0u8; SUB_SIZE];
        rec.pack(&mut buf).unwrap();
        (pda, buf)
    }

    fn make_profile_record_bytes(
        pid: &Pubkey,
        domain_pda: &Pubkey,
        record_type: u8,
        val: &[u8],
    ) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = profile_record_pda(pid, domain_pda, record_type);
        let mut padded = [0u8; MAX_RECORD_VALUE_LEN];
        padded[..val.len()].copy_from_slice(val);
        let rec = ProfileRecord {
            domain_pda: *domain_pda,
            record_type,
            updated_at: 300,
            val_len: val.len() as u8,
            val: padded,
            bump,
        };
        let mut buf = vec![0u8; PROFILE_RECORD_SIZE];
        rec.pack(&mut buf).unwrap();
        (pda, buf)
    }

    fn make_reverse_bytes(pid: &Pubkey, target: &Pubkey, name: &[u8]) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = reverse_pda(pid, target);
        let rec = ReverseRecord {
            target: *target,
            name_len: name.len() as u8,
            name: padded_name(name).unwrap(),
            bump,
        };
        let mut buf = vec![0u8; REVERSE_SIZE];
        rec.pack(&mut buf).unwrap();
        (pda, buf)
    }

    /// SVM-aligned backing buffer so `AccountInfo::realloc` and `assign` run
    /// with zero UB in native host unit tests.
    struct TestAccount {
        orig_len: [u8; 4],
        key: Pubkey,
        owner: Pubkey,
        lamports: u64,
        data_buf: Vec<u8>,
        is_signer: bool,
        is_writable: bool,
        executable: bool,
    }

    impl TestAccount {
        fn new(
            key: Pubkey,
            owner: Pubkey,
            lamports: u64,
            data: &[u8],
            is_signer: bool,
            is_writable: bool,
            executable: bool,
        ) -> Self {
            let mut data_buf = Vec::with_capacity(8 + data.len());
            data_buf.extend_from_slice(&(data.len() as u64).to_le_bytes());
            data_buf.extend_from_slice(data);
            Self {
                orig_len: (data.len() as u32).to_le_bytes(),
                key,
                owner,
                lamports,
                data_buf,
                is_signer,
                is_writable,
                executable,
            }
        }

        fn as_account_info(&mut self) -> AccountInfo<'_> {
            let _ = &self.orig_len;
            AccountInfo::new(
                &self.key,
                self.is_signer,
                self.is_writable,
                &mut self.lamports,
                &mut self.data_buf[8..],
                &self.owner,
                self.executable,
                0,
            )
        }

        fn data_len_header(&self) -> u64 {
            u64::from_le_bytes(self.data_buf[0..8].try_into().unwrap())
        }
    }

    struct TestClockSyscalls;
    impl solana_program::program_stubs::SyscallStubs for TestClockSyscalls {
        fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
            let clock = Clock {
                slot: 42,
                epoch_start_timestamp: 1_750_000_000,
                epoch: 1,
                leader_schedule_epoch: 1,
                unix_timestamp: 1_750_000_123,
            };
            unsafe {
                core::ptr::write_unaligned(var_addr as *mut Clock, clock);
            }
            0
        }
    }

    fn install_test_clock() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            solana_program::program_stubs::set_syscall_stubs(Box::new(TestClockSyscalls));
        });
    }

    #[test]
    fn subdomain_record_roundtrip_and_offsets() {
        assert_eq!(SUB_SIZE, 180);
        let pid = program_id();
        let parent_pda = name_pda(&pid, b"alice").0;
        let owner = off_curve_pda(b"owner");
        let target = off_curve_pda(b"target");
        let (sub_key, bump) = subdomain_pda(&pid, &parent_pda, b"pay");
        assert_eq!(
            (sub_key, bump),
            Pubkey::find_program_address(&[b"pq-sub", parent_pda.as_ref(), b"pay"], &pid)
        );
        let rec = SubdomainRecord {
            parent_pda,
            owner,
            target,
            created_at: 1_750_000_000,
            sub_len: 3,
            sub: padded_name(b"pay").unwrap(),
            bump,
        };
        let mut buf = vec![0xffu8; SUB_SIZE];
        rec.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], &SUB_DISC);
        assert_eq!(&buf[8..40], parent_pda.as_ref());
        assert_eq!(&buf[40..72], owner.as_ref());
        assert_eq!(&buf[72..104], target.as_ref());
        assert_eq!(&buf[104..112], &1_750_000_000i64.to_le_bytes());
        assert_eq!(buf[112], 3);
        assert_eq!(&buf[113..116], b"pay");
        assert_eq!(&buf[116..145], &[0u8; 29]);
        assert_eq!(buf[145], bump);
        assert_eq!(&buf[146..180], &[0u8; 34]);
        let back = SubdomainRecord::unpack(&buf).unwrap();
        assert_eq!(back, rec);
        assert_eq!(back.sub_bytes(), b"pay");

        // Reject bad disc, length, sub_len=0, sub_len=33.
        let mut bad = buf.clone();
        bad[0] = b'Z';
        assert_eq!(SubdomainRecord::unpack(&bad), Err(ProgramError::InvalidAccountData));
        assert_eq!(SubdomainRecord::unpack(&buf[..SUB_SIZE - 1]), Err(ProgramError::InvalidAccountData));
        let mut bad_len = buf.clone();
        bad_len[112] = 0;
        assert_eq!(SubdomainRecord::unpack(&bad_len), Err(ProgramError::InvalidAccountData));
        bad_len[112] = 33;
        assert_eq!(SubdomainRecord::unpack(&bad_len), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn profile_record_roundtrip_all_12_types_and_offsets() {
        assert_eq!(PROFILE_RECORD_SIZE, 216);
        let pid = program_id();
        let domain_pda = name_pda(&pid, b"alice").0;
        let samples: [&[u8]; RECORD_TYPE_COUNT] = [
            b"PQSOL1111111111111111111111111111111111111",
            b"So11111111111111111111111111111111111111112",
            b"https://alice.pq",
            b"bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            b"@alice_pq",
            b"alice-pq",
            b"alice#0001",
            b"@alice_tg",
            b"https://alice.pq/avatar.png",
            b"Building post-quantum protocols on PQSOL L1",
            b"alice@pqsol.org",
            b"ipns://k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8",
        ];
        for (idx, val) in samples.iter().enumerate() {
            let rt = idx as u8;
            let (pda, bump) = profile_record_pda(&pid, &domain_pda, rt);
            assert_eq!(
                (pda, bump),
                Pubkey::find_program_address(&[b"pq-rec", domain_pda.as_ref(), &[rt]], &pid)
            );
            let mut padded = [0u8; MAX_RECORD_VALUE_LEN];
            padded[..val.len()].copy_from_slice(val);
            let rec = ProfileRecord {
                domain_pda,
                record_type: rt,
                updated_at: 1_750_000_000 + idx as i64,
                val_len: val.len() as u8,
                val: padded,
                bump,
            };
            let mut buf = vec![0xffu8; PROFILE_RECORD_SIZE];
            rec.pack(&mut buf).unwrap();
            assert_eq!(&buf[0..8], &PROFILE_RECORD_DISC);
            assert_eq!(&buf[8..40], domain_pda.as_ref());
            assert_eq!(buf[40], rt);
            assert_eq!(&buf[41..49], &(1_750_000_000 + idx as i64).to_le_bytes());
            assert_eq!(buf[49], val.len() as u8);
            assert_eq!(&buf[50..50 + val.len()], *val);
            assert_eq!(buf[210], bump);
            assert_eq!(&buf[211..216], &[0u8; 5]);
            let back = ProfileRecord::unpack(&buf).unwrap();
            assert_eq!(back, rec);
            assert_eq!(back.value_bytes(), *val);
        }

        // Reject record_type >= 12, empty value, >160 value, invalid UTF-8.
        let mut bad_buf = vec![0u8; PROFILE_RECORD_SIZE];
        let mut padded = [0u8; MAX_RECORD_VALUE_LEN];
        padded[..3].copy_from_slice(b"abc");
        let base = ProfileRecord {
            domain_pda,
            record_type: 0,
            updated_at: 1,
            val_len: 3,
            val: padded,
            bump: 255,
        };
        base.pack(&mut bad_buf).unwrap();
        let mut bad_rt = bad_buf.clone();
        bad_rt[40] = 12;
        assert_eq!(ProfileRecord::unpack(&bad_rt), Err(ProgramError::InvalidAccountData));
        let mut bad_empty = bad_buf.clone();
        bad_empty[49] = 0;
        assert_eq!(ProfileRecord::unpack(&bad_empty), Err(ProgramError::InvalidAccountData));
        let mut bad_long = bad_buf.clone();
        bad_long[49] = 161;
        assert_eq!(ProfileRecord::unpack(&bad_long), Err(ProgramError::InvalidAccountData));
        let mut bad_utf8 = bad_buf.clone();
        bad_utf8[50] = 0xff;
        assert_eq!(ProfileRecord::unpack(&bad_utf8), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn parse_subdomain_and_record_instructions() {
        let owner = off_curve_pda(b"sub-owner");
        let target = off_curve_pda(b"sub-target");
        let data = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"alice", b"pay", &owner, &target);
        let parsed = parse_subdomain_args(&data[1..]).unwrap();
        assert_eq!(parsed.parent.name_bytes(), b"alice");
        assert_eq!(parsed.sub.name_bytes(), b"pay");
        assert_eq!(parsed.owner, owner.to_bytes());
        assert_eq!(parsed.target, target.to_bytes());

        // Bad sub name rejected.
        let bad_sub = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"alice", b"-pay", &owner, &target);
        assert_eq!(parse_subdomain_args(&bad_sub[1..]), Err(EdgeNamesError::InvalidName.into()));
        let bad_parent = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"a--b", b"pay", &owner, &target);
        assert_eq!(parse_subdomain_args(&bad_parent[1..]), Err(EdgeNamesError::InvalidName.into()));
        // Truncated rejected.
        assert_eq!(
            parse_subdomain_args(&data[1..data.len() - 1]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );

        // SetRecord exact max 160 bytes accepted, 161 rejected, empty rejected, bad UTF-8 rejected.
        let max_val = vec![b'x'; MAX_RECORD_VALUE_LEN];
        let set_max = set_record_ix_data(DOMAIN_KIND_SUB, 11, &max_val);
        let parsed_set = parse_set_record(&set_max[1..]).unwrap();
        assert_eq!(parsed_set.domain_kind, DOMAIN_KIND_SUB);
        assert_eq!(parsed_set.record_type, 11);
        assert_eq!(parsed_set.value_bytes(), max_val.as_slice());

        let too_long = set_record_ix_data(DOMAIN_KIND_ROOT, 2, &vec![b'x'; MAX_RECORD_VALUE_LEN + 1]);
        assert_eq!(parse_set_record(&too_long[1..]), Err(EdgeNamesError::InvalidRecordValue.into()));
        let empty = set_record_ix_data(DOMAIN_KIND_ROOT, 2, b"");
        assert_eq!(parse_set_record(&empty[1..]), Err(EdgeNamesError::InvalidRecordValue.into()));
        let bad_utf8 = set_record_ix_data(DOMAIN_KIND_ROOT, 2, &[0xc3, 0x28]);
        assert_eq!(parse_set_record(&bad_utf8[1..]), Err(EdgeNamesError::InvalidRecordValue.into()));
        let bad_kind = set_record_ix_data(2, 0, b"ok");
        assert_eq!(parse_set_record(&bad_kind[1..]), Err(EdgeNamesError::BadDomainKind.into()));
        let bad_rt = set_record_ix_data(0, 12, b"ok");
        assert_eq!(parse_set_record(&bad_rt[1..]), Err(EdgeNamesError::BadRecordType.into()));

        // DeleteRecord parsing.
        for rt in 0..RECORD_TYPE_COUNT as u8 {
            assert_eq!(parse_delete_record(&[rt]).unwrap(), rt);
        }
        assert_eq!(parse_delete_record(&[12]), Err(EdgeNamesError::BadRecordType.into()));
        assert_eq!(parse_delete_record(&[]), Err(EdgeNamesError::InvalidInstruction.into()));
        assert_eq!(parse_delete_record(&[0, 1]), Err(EdgeNamesError::InvalidInstruction.into()));
    }

    #[test]
    fn create_subdomain_rejects_unauthorized_and_default_accounts() {
        let pid = program_id();
        let parent_owner = off_curve_pda(b"parent-owner");
        let attacker = off_curve_pda(b"attacker");
        let sub_owner = off_curve_pda(b"sub-owner");
        let sub_target = off_curve_pda(b"sub-target");
        let sys_id = system_program::ID;

        // Default owner/target rejected before account access.
        let bad_owner_ix = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"alice", b"pay", &Pubkey::default(), &sub_target);
        assert_eq!(process_instruction(&pid, &[], &bad_owner_ix), Err(EdgeNamesError::InvalidArgument.into()));
        let bad_target_ix = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"alice", b"pay", &sub_owner, &Pubkey::default());
        assert_eq!(process_instruction(&pid, &[], &bad_target_ix), Err(EdgeNamesError::InvalidArgument.into()));

        let (parent_pda, mut parent_data) = make_root_record_bytes(&pid, b"alice", parent_owner, parent_owner);
        let (sub_pda, _) = subdomain_pda(&pid, &parent_pda, b"pay");
        let mut parent_lamports = 1_000_000u64;
        let mut signer_lamports = 10_000_000u64;
        let mut sub_lamports = 0u64;
        let mut sys_lamports = 1u64;
        let mut sub_data = vec![];
        let mut sys_data = vec![];
        let data = sub_ix_data(TAG_CREATE_SUBDOMAIN, b"alice", b"pay", &sub_owner, &sub_target);

        // Unauthorized caller (not parent owner).
        let accts = vec![
            AccountInfo::new(&attacker, true, true, &mut signer_lamports, &mut [], &sys_id, false, 0),
            AccountInfo::new(&parent_pda, false, false, &mut parent_lamports, &mut parent_data, &pid, false, 0),
            AccountInfo::new(&sub_pda, false, true, &mut sub_lamports, &mut sub_data, &sys_id, false, 0),
            AccountInfo::new(&sys_id, false, false, &mut sys_lamports, &mut sys_data, &sys_id, true, 0),
        ];
        assert_eq!(process_instruction(&pid, &accts, &data), Err(EdgeNamesError::Unauthorized.into()));

        // Unsigned parent owner rejected.
        let accts_unsigned = vec![
            AccountInfo::new(&parent_owner, false, true, &mut signer_lamports, &mut [], &sys_id, false, 0),
            AccountInfo::new(&parent_pda, false, false, &mut parent_lamports, &mut parent_data, &pid, false, 0),
            AccountInfo::new(&sub_pda, false, true, &mut sub_lamports, &mut sub_data, &sys_id, false, 0),
            AccountInfo::new(&sys_id, false, false, &mut sys_lamports, &mut sys_data, &sys_id, true, 0),
        ];
        assert_eq!(process_instruction(&pid, &accts_unsigned, &data), Err(EdgeNamesError::Unauthorized.into()));
    }

    #[test]
    fn update_subdomain_allows_sub_owner_and_parent_revoke_and_blocks_attacker() {
        let pid = program_id();
        let parent_owner = off_curve_pda(b"parent-owner");
        let sub_owner = off_curve_pda(b"sub-owner");
        let sub_target = off_curve_pda(b"sub-target");
        let new_target = off_curve_pda(b"new-target");
        let revoked_owner = off_curve_pda(b"revoked-owner");
        let attacker = off_curve_pda(b"attacker");
        let sys_id = system_program::ID;

        let (parent_pda, mut parent_data) = make_root_record_bytes(&pid, b"alice", parent_owner, parent_owner);
        let (sub_pda, mut sub_data) = make_sub_record_bytes(&pid, &parent_pda, b"pay", sub_owner, sub_target);

        let mut p_lam = 1_000_000u64;
        let mut s_lam = 2_000_000u64;
        let mut sig_lam = 5_000_000u64;

        // 1. Both default rejected.
        let noop_ix = sub_ix_data(TAG_UPDATE_SUBDOMAIN, b"alice", b"pay", &Pubkey::default(), &Pubkey::default());
        assert_eq!(process_instruction(&pid, &[], &noop_ix), Err(EdgeNamesError::InvalidArgument.into()));

        // 2. Attacker rejected.
        let atk_ix = sub_ix_data(TAG_UPDATE_SUBDOMAIN, b"alice", b"pay", &attacker, &attacker);
        {
            let accts = vec![
                AccountInfo::new(&attacker, true, false, &mut sig_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&parent_pda, false, false, &mut p_lam, &mut parent_data, &pid, false, 0),
                AccountInfo::new(&sub_pda, false, true, &mut s_lam, &mut sub_data, &pid, false, 0),
            ];
            assert_eq!(process_instruction(&pid, &accts, &atk_ix), Err(EdgeNamesError::Unauthorized.into()));
        }

        // 3. Subdomain owner updates target only (owner passed as default stays unchanged).
        let upd_target_ix = sub_ix_data(TAG_UPDATE_SUBDOMAIN, b"alice", b"pay", &Pubkey::default(), &new_target);
        {
            let accts = vec![
                AccountInfo::new(&sub_owner, true, false, &mut sig_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&parent_pda, false, false, &mut p_lam, &mut parent_data, &pid, false, 0),
                AccountInfo::new(&sub_pda, false, true, &mut s_lam, &mut sub_data, &pid, false, 0),
            ];
            process_instruction(&pid, &accts, &upd_target_ix).unwrap();
        }
        let mut unpacked = SubdomainRecord::unpack(&sub_data).unwrap();
        assert_eq!(unpacked.owner, sub_owner);
        assert_eq!(unpacked.target, new_target);

        // 4. Parent owner revokes & re-assigns owner (target left unchanged when default).
        let revoke_ix = sub_ix_data(TAG_UPDATE_SUBDOMAIN, b"alice", b"pay", &revoked_owner, &Pubkey::default());
        {
            let accts = vec![
                AccountInfo::new(&parent_owner, true, false, &mut sig_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&parent_pda, false, false, &mut p_lam, &mut parent_data, &pid, false, 0),
                AccountInfo::new(&sub_pda, false, true, &mut s_lam, &mut sub_data, &pid, false, 0),
            ];
            process_instruction(&pid, &accts, &revoke_ix).unwrap();
        }
        unpacked = SubdomainRecord::unpack(&sub_data).unwrap();
        assert_eq!(unpacked.owner, revoked_owner);
        assert_eq!(unpacked.target, new_target);

        // 5. Previous sub owner can no longer update after parent revoke.
        let stale_ix = sub_ix_data(TAG_UPDATE_SUBDOMAIN, b"alice", b"pay", &Pubkey::default(), &sub_target);
        {
            let accts = vec![
                AccountInfo::new(&sub_owner, true, false, &mut sig_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&parent_pda, false, false, &mut p_lam, &mut parent_data, &pid, false, 0),
                AccountInfo::new(&sub_pda, false, true, &mut s_lam, &mut sub_data, &pid, false, 0),
            ];
            assert_eq!(process_instruction(&pid, &accts, &stale_ix), Err(EdgeNamesError::Unauthorized.into()));
        }
    }

    #[test]
    fn set_record_updates_existing_and_enforces_domain_owner() {
        install_test_clock();
        let pid = program_id();
        let owner = off_curve_pda(b"root-owner");
        let attacker = off_curve_pda(b"attacker");
        let sys_id = system_program::ID;

        let (root_pda, mut root_data) = make_root_record_bytes(&pid, b"alice", owner, owner);
        let (rec_pda, mut rec_data) = make_profile_record_bytes(&pid, &root_pda, 4, b"@old_handle_long_name");

        let mut owner_lam = 5_000_000u64;
        let mut root_lam = 1_000_000u64;
        let mut rec_lam = 2_000_000u64;
        let mut sys_lam = 1u64;

        // Unauthorized attacker rejected.
        let atk_ix = set_record_ix_data(DOMAIN_KIND_ROOT, 4, b"@evil");
        {
            let accts = vec![
                AccountInfo::new(&attacker, true, true, &mut owner_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&root_pda, false, false, &mut root_lam, &mut root_data, &pid, false, 0),
                AccountInfo::new(&rec_pda, false, true, &mut rec_lam, &mut rec_data, &pid, false, 0),
                AccountInfo::new(&sys_id, false, false, &mut sys_lam, &mut [], &sys_id, true, 0),
            ];
            assert_eq!(process_instruction(&pid, &accts, &atk_ix), Err(EdgeNamesError::Unauthorized.into()));
        }

        // Wrong domain_kind rejected.
        let wrong_kind_ix = set_record_ix_data(DOMAIN_KIND_SUB, 4, b"@new");
        {
            let accts = vec![
                AccountInfo::new(&owner, true, true, &mut owner_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&root_pda, false, false, &mut root_lam, &mut root_data, &pid, false, 0),
                AccountInfo::new(&rec_pda, false, true, &mut rec_lam, &mut rec_data, &pid, false, 0),
                AccountInfo::new(&sys_id, false, false, &mut sys_lam, &mut [], &sys_id, true, 0),
            ];
            assert_eq!(process_instruction(&pid, &accts, &wrong_kind_ix), Err(EdgeNamesError::BadDomainKind.into()));
        }

        // Valid owner overwrites existing record in place and clears trailing bytes.
        let upd_ix = set_record_ix_data(DOMAIN_KIND_ROOT, 4, b"@alice");
        {
            let accts = vec![
                AccountInfo::new(&owner, true, true, &mut owner_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&root_pda, false, false, &mut root_lam, &mut root_data, &pid, false, 0),
                AccountInfo::new(&rec_pda, false, true, &mut rec_lam, &mut rec_data, &pid, false, 0),
                AccountInfo::new(&sys_id, false, false, &mut sys_lam, &mut [], &sys_id, true, 0),
            ];
            process_instruction(&pid, &accts, &upd_ix).unwrap();
        }
        let unpacked = ProfileRecord::unpack(&rec_data).unwrap();
        assert_eq!(unpacked.value_bytes(), b"@alice");
        assert_eq!(unpacked.updated_at, 1_750_000_123);
        assert_eq!(&unpacked.val[6..], &[0u8; MAX_RECORD_VALUE_LEN - 6]);

        // Also works on a subdomain PDA with off-curve owner.
        let sub_owner = off_curve_pda(b"sub-owner-rec");
        let (sub_pda, mut sub_data) = make_sub_record_bytes(&pid, &root_pda, b"pay", sub_owner, sub_owner);
        let (sub_rec_pda, mut sub_rec_data) = make_profile_record_bytes(&pid, &sub_pda, 2, b"https://old.example");
        let mut sub_lam = 1_500_000u64;
        let mut sub_rec_lam = 2_000_000u64;
        let sub_upd_ix = set_record_ix_data(DOMAIN_KIND_SUB, 2, b"https://pay.alice.pq");
        {
            let accts = vec![
                AccountInfo::new(&sub_owner, true, true, &mut owner_lam, &mut [], &sys_id, false, 0),
                AccountInfo::new(&sub_pda, false, false, &mut sub_lam, &mut sub_data, &pid, false, 0),
                AccountInfo::new(&sub_rec_pda, false, true, &mut sub_rec_lam, &mut sub_rec_data, &pid, false, 0),
                AccountInfo::new(&sys_id, false, false, &mut sys_lam, &mut [], &sys_id, true, 0),
            ];
            process_instruction(&pid, &accts, &sub_upd_ix).unwrap();
        }
        assert_eq!(ProfileRecord::unpack(&sub_rec_data).unwrap().value_bytes(), b"https://pay.alice.pq");
    }

    #[test]
    fn delete_record_refunds_full_rent_and_closes_account() {
        let pid = program_id();
        let owner = off_curve_pda(b"del-owner");
        let attacker = off_curve_pda(b"attacker");
        let sys_id = system_program::ID;

        let (root_pda, root_data) = make_root_record_bytes(&pid, b"alice", owner, owner);
        let (rec_pda, rec_data) = make_profile_record_bytes(&pid, &root_pda, 9, b"post-quantum bio");
        let rent = 2_394_240u64;

        let mut owner_acc = TestAccount::new(owner, sys_id, 1_000_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 1_000_000, &[], true, true, false);
        let mut root_acc = TestAccount::new(root_pda, pid, 1_000_000, &root_data, false, false, false);
        let mut rec_acc = TestAccount::new(rec_pda, pid, rent, &rec_data, false, true, false);

        // Unauthorized rejected.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_DELETE_RECORD, 9]),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }
        assert_eq!(rec_acc.lamports, rent);

        // Authorized delete closes cleanly and refunds 100%.
        {
            let accts = vec![
                owner_acc.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &[TAG_DELETE_RECORD, 9]).unwrap();
            assert_eq!(accts[2].lamports(), 0);
            assert_eq!(accts[2].data_len(), 0);
            assert_eq!(accts[2].owner, &system_program::ID);
        }
        assert_eq!(rec_acc.lamports, 0);
        assert_eq!(rec_acc.owner, system_program::ID);
        assert_eq!(rec_acc.data_len_header(), 0);
        assert_eq!(owner_acc.lamports, 1_000_000 + rent);
    }

    #[test]
    fn clear_reverse_refunds_full_rent_and_blocks_non_signer() {
        let pid = program_id();
        let owner = off_curve_pda(b"rev-owner");
        let attacker = off_curve_pda(b"attacker");
        let sys_id = system_program::ID;

        let (rev_pda, rev_data) = make_reverse_bytes(&pid, &owner, b"alice");
        let rent = 1_405_920u64;

        let mut owner_unsigned = TestAccount::new(owner, sys_id, 500_000, &[], false, true, false);
        let mut owner_signed = TestAccount::new(owner, sys_id, 500_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 500_000, &[], true, true, false);
        let mut rev_acc = TestAccount::new(rev_pda, pid, rent, &rev_data, false, true, false);

        // Extra payload rejected.
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CLEAR_REVERSE, 0]),
            Err(EdgeNamesError::InvalidInstruction.into())
        );

        // Unsigned owner rejected.
        {
            let accts = vec![
                owner_unsigned.as_account_info(),
                rev_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_CLEAR_REVERSE]),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Wrong owner (attacker) gets BadPda because reverse PDA is bound to signer.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                rev_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_CLEAR_REVERSE]),
                Err(EdgeNamesError::BadPda.into())
            );
        }

        // Valid owner clears reverse pointer and gets 100% refund.
        {
            let accts = vec![
                owner_signed.as_account_info(),
                rev_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &[TAG_CLEAR_REVERSE]).unwrap();
            assert_eq!(accts[1].lamports(), 0);
            assert_eq!(accts[1].data_len(), 0);
            assert_eq!(accts[1].owner, &system_program::ID);
        }
        assert_eq!(rev_acc.lamports, 0);
        assert_eq!(rev_acc.owner, system_program::ID);
        assert_eq!(rev_acc.data_len_header(), 0);
        assert_eq!(owner_signed.lamports, 500_000 + rent);
    }
}
