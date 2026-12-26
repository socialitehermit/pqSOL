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
//!  11 ListName         [11, name_len:u8, name[name_len], price_lamports:u64, expires_at:i64]
//!  12 CancelListing    [12, name_len:u8, name[name_len]]
//!  13 BuyListedName    [13, name_len:u8, name[name_len], max_price_lamports:u64]
//!  14 MakeOffer        [14, name_len:u8, name[name_len], price_lamports:u64, expires_at:i64]
//!  15 CancelOffer      [15, name_len:u8, name[name_len]]
//!  16 AcceptOffer      [16, name_len:u8, name[name_len], min_price_lamports:u64]
//!  17 BurnName         [17, name_len:u8, name[name_len]]
//!  18 TransferSubdomain [18, parent_len:u8, parent, sub_len:u8, sub, new_owner:32]
//!  19 DeleteSubdomain  [19, parent_len:u8, parent, sub_len:u8, sub]
//!  20 VerifyRecordRoa  [20, record_type:u8]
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
    config_pda, name_listing_pda, name_offer_pda, name_pda, offer_escrow_pda, profile_record_pda,
    reverse_pda, subdomain_pda, NameListing, NameOffer, NameRecord, NamesConfig, ProfileRecord,
    ReverseRecord, SubdomainRecord, BPS_DENOMINATOR, CONFIG_SEED, CONFIG_SIZE, DOMAIN_KIND_ROOT,
    DOMAIN_KIND_SUB, LISTING_SEED, LISTING_SIZE, MARKETPLACE_FEE_BPS, MAX_NAME_LEN,
    MAX_RECORD_VALUE_LEN, MIN_LISTING_PRICE_LAMPORTS, NAME_SEED, OFFER_ESCROW_SEED, OFFER_SEED,
    OFFER_SIZE, PROFILE_RECORD_SEED, PROFILE_RECORD_SIZE, RECORD_DISC, RECORD_SIZE,
    RECORD_TYPE_COUNT, RECORD_TYPE_PQSOL, RECORD_TYPE_SOL, REVERSE_SEED, REVERSE_SIZE,
    ROA_UNVERIFIED, ROA_VERIFIED, SHORT_NAME_MAX_LEN, SUB_DISC, SUB_SEED, SUB_SIZE,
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
pub const TAG_LIST_NAME: u8 = 11;
pub const TAG_CANCEL_LISTING: u8 = 12;
pub const TAG_BUY_LISTED_NAME: u8 = 13;
pub const TAG_MAKE_OFFER: u8 = 14;
pub const TAG_CANCEL_OFFER: u8 = 15;
pub const TAG_ACCEPT_OFFER: u8 = 16;
pub const TAG_BURN_NAME: u8 = 17;
pub const TAG_TRANSFER_SUBDOMAIN: u8 = 18;
pub const TAG_DELETE_SUBDOMAIN: u8 = 19;
pub const TAG_VERIFY_RECORD_ROA: u8 = 20;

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
    BadListing = 6317,
    BadOffer = 6318,
    ListingExpired = 6319,
    OfferExpired = 6320,
    SlippageExceeded = 6321,
    SelfTrade = 6322,
    InvalidPrice = 6323,
    InvalidExpiry = 6324,
    StaleListing = 6325,
    InsufficientEscrow = 6326,
    ListingActive = 6327,
    RoaMismatch = 6328,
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
        TAG_LIST_NAME => list_name(program_id, accounts, rest),
        TAG_CANCEL_LISTING => cancel_listing(program_id, accounts, rest),
        TAG_BUY_LISTED_NAME => buy_listed_name(program_id, accounts, rest),
        TAG_MAKE_OFFER => make_offer(program_id, accounts, rest),
        TAG_CANCEL_OFFER => cancel_offer(program_id, accounts, rest),
        TAG_ACCEPT_OFFER => accept_offer(program_id, accounts, rest),
        TAG_BURN_NAME => burn_name(program_id, accounts, rest),
        TAG_TRANSFER_SUBDOMAIN => transfer_subdomain(program_id, accounts, rest),
        TAG_DELETE_SUBDOMAIN => delete_subdomain(program_id, accounts, rest),
        TAG_VERIFY_RECORD_ROA => verify_record_roa(program_id, accounts, rest),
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

/// Marketplace fee split (2.5% total fee, split using `burn_share_bps`).
/// Returns `(burn_fee, treasury_fee, seller_proceeds)` with sum == `price`.
pub fn split_marketplace_fee(price: u64, burn_share_bps: u16) -> (u64, u64, u64) {
    let total_fee =
        ((price as u128 * MARKETPLACE_FEE_BPS as u128) / BPS_DENOMINATOR as u128) as u64;
    let (burn_fee, treasury_fee) = split_fee(total_fee, burn_share_bps);
    let seller_proceeds = price - total_fee;
    (burn_fee, treasury_fee, seller_proceeds)
}

pub fn validate_listing_price(price_lamports: u64) -> Result<(), EdgeNamesError> {
    if price_lamports < MIN_LISTING_PRICE_LAMPORTS {
        return Err(EdgeNamesError::InvalidPrice);
    }
    Ok(())
}

pub fn validate_future_expiry(expires_at: i64, now: i64) -> Result<(), EdgeNamesError> {
    if expires_at == 0 {
        return Ok(());
    }
    if expires_at < 0 || expires_at <= now {
        return Err(EdgeNamesError::InvalidExpiry);
    }
    Ok(())
}

pub fn is_expired(expires_at: i64, now: i64) -> bool {
    expires_at != 0 && now > expires_at
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PriceExpiryArgs {
    pub name_args: NameArgs,
    pub price_lamports: u64,
    pub expires_at: i64,
}

pub fn parse_price_expiry(d: &[u8]) -> Result<PriceExpiryArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_len = d[0] as usize;
    if name_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = 1 + name_len + 8 + 8;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_args = parse_name_args(&d[..1 + name_len])?;
    let price_off = 1 + name_len;
    let price_lamports = u64::from_le_bytes(d[price_off..price_off + 8].try_into().unwrap());
    let expires_at = i64::from_le_bytes(d[price_off + 8..expected].try_into().unwrap());
    Ok(PriceExpiryArgs {
        name_args,
        price_lamports,
        expires_at,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NamePriceBoundArgs {
    pub name_args: NameArgs,
    pub price_bound_lamports: u64,
}

pub fn parse_name_price_bound(d: &[u8]) -> Result<NamePriceBoundArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_len = d[0] as usize;
    if name_len > MAX_NAME_LEN {
        return Err(EdgeNamesError::InvalidName.into());
    }
    let expected = 1 + name_len + 8;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let name_args = parse_name_args(&d[..1 + name_len])?;
    let price_off = 1 + name_len;
    let price_bound_lamports =
        u64::from_le_bytes(d[price_off..expected].try_into().unwrap());
    Ok(NamePriceBoundArgs {
        name_args,
        price_bound_lamports,
    })
}

pub fn parse_name_only(d: &[u8]) -> Result<NameArgs, ProgramError> {
    parse_name_args(d)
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransferSubdomainArgs {
    pub parent: NameArgs,
    pub sub: NameArgs,
    pub new_owner: [u8; 32],
}

pub fn parse_transfer_subdomain(d: &[u8]) -> Result<TransferSubdomainArgs, ProgramError> {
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
    let expected = sub_len_off + 1 + sub_len + 32;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let parent = parse_name_args(&d[..sub_len_off])?;
    let sub = parse_name_args(&d[sub_len_off..sub_len_off + 1 + sub_len])?;
    let owner_off = sub_len_off + 1 + sub_len;
    let new_owner: [u8; 32] = d[owner_off..expected].try_into().unwrap();
    Ok(TransferSubdomainArgs {
        parent,
        sub,
        new_owner,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeleteSubdomainArgs {
    pub parent: NameArgs,
    pub sub: NameArgs,
}

pub fn parse_delete_subdomain(d: &[u8]) -> Result<DeleteSubdomainArgs, ProgramError> {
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
    let expected = sub_len_off + 1 + sub_len;
    if d.len() != expected {
        return Err(EdgeNamesError::InvalidInstruction.into());
    }
    let parent = parse_name_args(&d[..sub_len_off])?;
    let sub = parse_name_args(&d[sub_len_off..expected])?;
    Ok(DeleteSubdomainArgs { parent, sub })
}

pub fn is_address_record_type(record_type: u8) -> bool {
    record_type == RECORD_TYPE_PQSOL || record_type == RECORD_TYPE_SOL
}

/// Checks whether a stored `ProfileRecord` value matches `target` as either
/// 32 raw bytes or an exact base58-encoded UTF-8 pubkey string.
pub fn record_value_matches_pubkey(val: &[u8], target: &Pubkey) -> bool {
    if val.len() == 32 && val == target.as_ref() {
        return true;
    }
    if let Ok(text) = core::str::from_utf8(val) {
        if let Ok(pk) = text.parse::<Pubkey>() {
            return pk == *target;
        }
    }
    false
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

fn system_transfer_signed<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(from.key, to.key, amount);
    invoke_signed(
        &ix,
        &[from.clone(), to.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

fn load_listing(
    program_id: &Pubkey,
    ai: &AccountInfo,
    name_pda_key: &Pubkey,
) -> Result<NameListing, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeNamesError::BadListing.into());
    }
    let listing = NameListing::unpack(&ai.data.borrow())?;
    let (expected, bump) = name_listing_pda(program_id, name_pda_key);
    if ai.key != &expected || listing.bump != bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if listing.name_pda != *name_pda_key {
        return Err(EdgeNamesError::BadListing.into());
    }
    Ok(listing)
}

fn load_offer(
    program_id: &Pubkey,
    ai: &AccountInfo,
    name_pda_key: &Pubkey,
    buyer_key: &Pubkey,
) -> Result<NameOffer, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeNamesError::BadOffer.into());
    }
    let offer = NameOffer::unpack(&ai.data.borrow())?;
    let (expected, bump) = name_offer_pda(program_id, name_pda_key, buyer_key);
    if ai.key != &expected || offer.bump != bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if offer.name_pda != *name_pda_key || offer.buyer != *buyer_key {
        return Err(EdgeNamesError::BadOffer.into());
    }
    Ok(offer)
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
        roa_verified: ROA_UNVERIFIED,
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
// 11 - ListName
// ---------------------------------------------------------------------------

fn list_name(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_price_expiry(rest)?;
    validate_listing_price(args.price_lamports)?;

    let seller = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;
    let listing_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !seller.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let name = args.name_args.name_bytes();
    let record = load_record(program_id, record_ai, name)?;
    if record.owner != *seller.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let now = Clock::get()?.unix_timestamp;
    validate_future_expiry(args.expires_at, now)?;

    let (listing_key, listing_bump) = name_listing_pda(program_id, record_ai.key);
    if listing_ai.key != &listing_key {
        return Err(EdgeNamesError::BadPda.into());
    }

    if listing_ai.owner == program_id {
        // Existing listing (including a stale listing from a prior owner after
        // TransferName): verify canonical PDA metadata and overwrite cleanly.
        let existing = NameListing::unpack(&listing_ai.data.borrow())?;
        if existing.name_pda != *record_ai.key || existing.bump != listing_bump {
            return Err(EdgeNamesError::BadListing.into());
        }
    } else {
        account_is_fresh(
            listing_ai.owner,
            listing_ai.lamports(),
            listing_ai.data_is_empty(),
            program_id,
        )?;
        create_program_account(
            seller,
            listing_ai,
            system_program_ai,
            program_id,
            LISTING_SIZE,
            &[LISTING_SEED, record_ai.key.as_ref(), &[listing_bump]],
        )?;
    }

    let listing = NameListing {
        name_pda: *record_ai.key,
        seller: *seller.key,
        price_lamports: args.price_lamports,
        created_at: now,
        expires_at: args.expires_at,
        bump: listing_bump,
    };
    listing.pack(&mut listing_ai.data.borrow_mut())?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_NAME_LISTED:{}:{}:{}",
        name_str,
        seller.key,
        args.price_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 12 - CancelListing
// ---------------------------------------------------------------------------

fn cancel_listing(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let name_args = parse_name_only(rest)?;

    let signer = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;
    let listing_ai = account(accounts, 2)?;

    if !signer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let name = name_args.name_bytes();
    let record = load_record(program_id, record_ai, name)?;
    let listing = load_listing(program_id, listing_ai, record_ai.key)?;

    // Authorized by listing.seller OR current NameRecord.owner.
    // Non-stale listings only allow listing.seller (== record.owner), refunding
    // rent to listing.seller. Stale listings also allow the current owner to
    // clear them, refunding rent to signer.
    if *signer.key != listing.seller && *signer.key != record.owner {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    close_program_account(listing_ai, signer)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_LISTING_CANCELLED:{}", name_str);
    Ok(())
}

// ---------------------------------------------------------------------------
// 13 - BuyListedName
// ---------------------------------------------------------------------------

fn buy_listed_name(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_name_price_bound(rest)?;
    let max_price_lamports = args.price_bound_lamports;

    let buyer = account(accounts, 0)?;
    let seller = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;
    let record_ai = account(accounts, 3)?;
    let listing_ai = account(accounts, 4)?;
    let burn_sink_ai = account(accounts, 5)?;
    let treasury_ai = account(accounts, 6)?;
    let system_program_ai = account(accounts, 7)?;

    if !buyer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    if cfg.is_paused() {
        return Err(EdgeNamesError::Paused.into());
    }
    if burn_sink_ai.key != &cfg.burn_sink || treasury_ai.key != &cfg.treasury {
        return Err(EdgeNamesError::InvalidArgument.into());
    }

    let name = args.name_args.name_bytes();
    let mut record = load_record(program_id, record_ai, name)?;
    let listing = load_listing(program_id, listing_ai, record_ai.key)?;

    if listing.seller != *seller.key {
        return Err(EdgeNamesError::BadListing.into());
    }
    if record.owner != listing.seller {
        return Err(EdgeNamesError::StaleListing.into());
    }
    if buyer.key == &listing.seller {
        return Err(EdgeNamesError::SelfTrade.into());
    }
    validate_listing_price(listing.price_lamports)?;

    let now = Clock::get()?.unix_timestamp;
    if is_expired(listing.expires_at, now) {
        return Err(EdgeNamesError::ListingExpired.into());
    }
    if listing.price_lamports > max_price_lamports {
        return Err(EdgeNamesError::SlippageExceeded.into());
    }
    validate_payer_balance(buyer.lamports(), listing.price_lamports)?;

    let (burn_fee, treasury_fee, seller_proceeds) =
        split_marketplace_fee(listing.price_lamports, cfg.burn_share_bps);

    system_transfer(buyer, burn_sink_ai, system_program_ai, burn_fee)?;
    system_transfer(buyer, treasury_ai, system_program_ai, treasury_fee)?;
    system_transfer(buyer, seller, system_program_ai, seller_proceeds)?;

    record.owner = *buyer.key;
    record.target = *buyer.key;
    record.updated_at = now;
    write_record(record_ai, &record)?;

    close_program_account(listing_ai, seller)?;

    cfg.total_burned = cfg
        .total_burned
        .checked_add(burn_fee)
        .ok_or(EdgeNamesError::InvalidArgument)?;
    write_config(config_ai, &cfg)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_NAME_SOLD:{}:{}:{}:{}:{}",
        name_str,
        seller.key,
        buyer.key,
        listing.price_lamports,
        burn_fee
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 14 - MakeOffer
// ---------------------------------------------------------------------------

fn make_offer(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_price_expiry(rest)?;
    validate_listing_price(args.price_lamports)?;

    let buyer = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;
    let offer_ai = account(accounts, 2)?;
    let escrow_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !buyer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let name = args.name_args.name_bytes();
    let record = load_record(program_id, record_ai, name)?;
    if record.owner == *buyer.key {
        return Err(EdgeNamesError::SelfTrade.into());
    }

    let now = Clock::get()?.unix_timestamp;
    validate_future_expiry(args.expires_at, now)?;

    let (offer_key, offer_bump) = name_offer_pda(program_id, record_ai.key, buyer.key);
    if offer_ai.key != &offer_key {
        return Err(EdgeNamesError::BadPda.into());
    }
    account_is_fresh(
        offer_ai.owner,
        offer_ai.lamports(),
        offer_ai.data_is_empty(),
        program_id,
    )?;

    let (escrow_key, escrow_bump) = offer_escrow_pda(program_id, record_ai.key, buyer.key);
    if escrow_ai.key != &escrow_key {
        return Err(EdgeNamesError::BadPda.into());
    }
    account_is_fresh(
        escrow_ai.owner,
        escrow_ai.lamports(),
        escrow_ai.data_is_empty(),
        program_id,
    )?;

    validate_payer_balance(buyer.lamports(), args.price_lamports)?;

    create_program_account(
        buyer,
        offer_ai,
        system_program_ai,
        program_id,
        OFFER_SIZE,
        &[
            OFFER_SEED,
            record_ai.key.as_ref(),
            buyer.key.as_ref(),
            &[offer_bump],
        ],
    )?;
    system_transfer(buyer, escrow_ai, system_program_ai, args.price_lamports)?;

    let offer = NameOffer {
        name_pda: *record_ai.key,
        buyer: *buyer.key,
        price_lamports: args.price_lamports,
        created_at: now,
        expires_at: args.expires_at,
        bump: offer_bump,
        escrow_bump,
    };
    offer.pack(&mut offer_ai.data.borrow_mut())?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_NAME_OFFER:{}:{}:{}",
        name_str,
        buyer.key,
        args.price_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 15 - CancelOffer
// ---------------------------------------------------------------------------

fn cancel_offer(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let name_args = parse_name_only(rest)?;

    let buyer = account(accounts, 0)?;
    let record_ai = account(accounts, 1)?;
    let offer_ai = account(accounts, 2)?;
    let escrow_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !buyer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let name = name_args.name_bytes();
    let (expected_name_pda, _) = name_pda(program_id, name);
    if record_ai.key != &expected_name_pda {
        return Err(EdgeNamesError::BadPda.into());
    }

    let offer = load_offer(program_id, offer_ai, &expected_name_pda, buyer.key)?;
    let (expected_escrow, escrow_bump) =
        offer_escrow_pda(program_id, &expected_name_pda, buyer.key);
    if escrow_ai.key != &expected_escrow || escrow_bump != offer.escrow_bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if escrow_ai.owner != &system_program::ID || !escrow_ai.data_is_empty() {
        return Err(EdgeNamesError::BadOffer.into());
    }

    let escrow_lamports = escrow_ai.lamports();
    if escrow_lamports > 0 {
        system_transfer_signed(
            escrow_ai,
            buyer,
            system_program_ai,
            escrow_lamports,
            &[
                OFFER_ESCROW_SEED,
                expected_name_pda.as_ref(),
                buyer.key.as_ref(),
                &[offer.escrow_bump],
            ],
        )?;
    }

    close_program_account(offer_ai, buyer)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_OFFER_CANCELLED:{}:{}", name_str, buyer.key);
    Ok(())
}

// ---------------------------------------------------------------------------
// 16 - AcceptOffer
// ---------------------------------------------------------------------------

fn accept_offer(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_name_price_bound(rest)?;
    let min_price_lamports = args.price_bound_lamports;

    let seller = account(accounts, 0)?;
    let buyer = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;
    let record_ai = account(accounts, 3)?;
    let offer_ai = account(accounts, 4)?;
    let escrow_ai = account(accounts, 5)?;
    let burn_sink_ai = account(accounts, 6)?;
    let treasury_ai = account(accounts, 7)?;
    let system_program_ai = account(accounts, 8)?;

    if !seller.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    if cfg.is_paused() {
        return Err(EdgeNamesError::Paused.into());
    }
    if burn_sink_ai.key != &cfg.burn_sink || treasury_ai.key != &cfg.treasury {
        return Err(EdgeNamesError::InvalidArgument.into());
    }

    let name = args.name_args.name_bytes();
    let mut record = load_record(program_id, record_ai, name)?;
    if record.owner != *seller.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let offer = load_offer(program_id, offer_ai, record_ai.key, buyer.key)?;
    if offer.buyer != *buyer.key {
        return Err(EdgeNamesError::BadOffer.into());
    }
    if offer.buyer == *seller.key {
        return Err(EdgeNamesError::SelfTrade.into());
    }

    let now = Clock::get()?.unix_timestamp;
    if is_expired(offer.expires_at, now) {
        return Err(EdgeNamesError::OfferExpired.into());
    }
    if offer.price_lamports < min_price_lamports {
        return Err(EdgeNamesError::SlippageExceeded.into());
    }

    let (expected_escrow, escrow_bump) = offer_escrow_pda(program_id, record_ai.key, buyer.key);
    if escrow_ai.key != &expected_escrow || escrow_bump != offer.escrow_bump {
        return Err(EdgeNamesError::BadPda.into());
    }
    if escrow_ai.owner != &system_program::ID || !escrow_ai.data_is_empty() {
        return Err(EdgeNamesError::BadOffer.into());
    }

    let escrow_lamports = escrow_ai.lamports();
    if escrow_lamports < offer.price_lamports {
        return Err(EdgeNamesError::InsufficientEscrow.into());
    }

    let (burn_fee, treasury_fee, _seller_proceeds) =
        split_marketplace_fee(offer.price_lamports, cfg.burn_share_bps);
    let seller_payout = escrow_lamports
        .checked_sub(burn_fee)
        .and_then(|v| v.checked_sub(treasury_fee))
        .ok_or(EdgeNamesError::InvalidArgument)?;

    let escrow_seeds: &[&[u8]] = &[
        OFFER_ESCROW_SEED,
        record_ai.key.as_ref(),
        buyer.key.as_ref(),
        &[offer.escrow_bump],
    ];
    system_transfer_signed(escrow_ai, burn_sink_ai, system_program_ai, burn_fee, escrow_seeds)?;
    system_transfer_signed(escrow_ai, treasury_ai, system_program_ai, treasury_fee, escrow_seeds)?;
    system_transfer_signed(escrow_ai, seller, system_program_ai, seller_payout, escrow_seeds)?;

    record.owner = offer.buyer;
    record.target = offer.buyer;
    record.updated_at = now;
    write_record(record_ai, &record)?;

    close_program_account(offer_ai, buyer)?;

    cfg.total_burned = cfg
        .total_burned
        .checked_add(burn_fee)
        .ok_or(EdgeNamesError::InvalidArgument)?;
    write_config(config_ai, &cfg)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_NAME_OFFER_ACCEPTED:{}:{}:{}:{}:{}",
        name_str,
        seller.key,
        buyer.key,
        offer.price_lamports,
        burn_fee
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 17 - BurnName
// ---------------------------------------------------------------------------

fn burn_name(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let name_args = parse_name_only(rest)?;

    let owner = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let record_ai = account(accounts, 2)?;
    let listing_ai = account(accounts, 3)?;

    if !owner.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let mut cfg = load_config(program_id, config_ai)?;
    let name = name_args.name_bytes();
    let record = load_record(program_id, record_ai, name)?;
    if record.owner != *owner.key {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let (expected_listing, _) = name_listing_pda(program_id, record_ai.key);
    if listing_ai.key != &expected_listing {
        return Err(EdgeNamesError::BadPda.into());
    }
    if listing_ai.owner != &system_program::ID || !listing_ai.data_is_empty() {
        return Err(EdgeNamesError::ListingActive.into());
    }

    cfg.total_registered = cfg.total_registered.saturating_sub(1);
    write_config(config_ai, &cfg)?;

    close_program_account(record_ai, owner)?;

    let name_str = core::str::from_utf8(name).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_NAME_BURN:{}:{}", name_str, owner.key);
    Ok(())
}

// ---------------------------------------------------------------------------
// 18 - TransferSubdomain
// ---------------------------------------------------------------------------

fn transfer_subdomain(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_transfer_subdomain(rest)?;
    let new_owner = Pubkey::new_from_array(args.new_owner);
    validate_new_owner(&new_owner)?;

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

    let old_owner = sub_rec.owner;
    sub_rec.owner = new_owner;
    write_subdomain(subdomain_ai, &sub_rec)?;

    let parent_str = core::str::from_utf8(parent).map_err(|_| EdgeNamesError::InvalidName)?;
    let sub_str = core::str::from_utf8(sub).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!(
        "PQ_SUB_XFER:{}.{}:{}:{}",
        sub_str,
        parent_str,
        old_owner,
        new_owner
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 19 - DeleteSubdomain
// ---------------------------------------------------------------------------

fn delete_subdomain(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_delete_subdomain(rest)?;

    let signer = account(accounts, 0)?;
    let parent_record_ai = account(accounts, 1)?;
    let subdomain_ai = account(accounts, 2)?;

    if !signer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    let parent = args.parent.name_bytes();
    let sub = args.sub.name_bytes();
    let parent_rec = load_record(program_id, parent_record_ai, parent)?;
    let sub_rec = load_subdomain(program_id, subdomain_ai, parent_record_ai.key, sub)?;
    authorize_subdomain_update(signer.key, &sub_rec.owner, &parent_rec.owner)?;

    close_program_account(subdomain_ai, signer)?;

    let parent_str = core::str::from_utf8(parent).map_err(|_| EdgeNamesError::InvalidName)?;
    let sub_str = core::str::from_utf8(sub).map_err(|_| EdgeNamesError::InvalidName)?;
    solana_program::msg!("PQ_SUB_DEL:{}.{}:{}", sub_str, parent_str, signer.key);
    Ok(())
}

// ---------------------------------------------------------------------------
// 20 - VerifyRecordRoa
// ---------------------------------------------------------------------------

fn verify_record_roa(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let record_type = parse_delete_record(rest)?;
    if !is_address_record_type(record_type) {
        return Err(EdgeNamesError::BadRecordType.into());
    }

    let target_signer = account(accounts, 0)?;
    let domain_ai = account(accounts, 1)?;
    let record_ai = account(accounts, 2)?;

    if !target_signer.is_signer {
        return Err(EdgeNamesError::Unauthorized.into());
    }

    // Confirm domain_ai is a canonical PQNAME02 root or PQSUB001 subdomain PDA.
    let _domain_owner = load_domain_owner(program_id, domain_ai, None)?;

    let (expected_rec, rec_bump) = profile_record_pda(program_id, domain_ai.key, record_type);
    if record_ai.key != &expected_rec {
        return Err(EdgeNamesError::BadPda.into());
    }
    if record_ai.owner != program_id {
        return Err(EdgeNamesError::BadProfileRecord.into());
    }

    let mut existing = ProfileRecord::unpack(&record_ai.data.borrow())?;
    if existing.domain_pda != *domain_ai.key
        || existing.record_type != record_type
        || existing.bump != rec_bump
    {
        return Err(EdgeNamesError::BadProfileRecord.into());
    }
    if !record_value_matches_pubkey(existing.value_bytes(), target_signer.key) {
        return Err(EdgeNamesError::RoaMismatch.into());
    }

    existing.roa_verified = ROA_VERIFIED;
    existing.pack(&mut record_ai.data.borrow_mut())?;

    solana_program::msg!(
        "PQ_RECORD_ROA_VERIFIED:{}:{}:{}",
        domain_ai.key,
        record_type,
        target_signer.key
    );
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
            process_instruction(&pid, &[], &[21u8]),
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
            roa_verified: ROA_UNVERIFIED,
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

        fn sol_invoke_signed(
            &self,
            instruction: &solana_program::instruction::Instruction,
            account_infos: &[AccountInfo],
            signers_seeds: &[&[&[u8]]],
        ) -> ProgramResult {
            if instruction.program_id != system_program::ID {
                return Err(ProgramError::IncorrectProgramId);
            }
            // SystemInstruction::Transfer has discriminant 2u32 LE followed by u64 LE lamports.
            if instruction.data.len() == 12
                && u32::from_le_bytes(instruction.data[0..4].try_into().unwrap()) == 2
            {
                let amount = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap());
                let from_key = instruction.accounts[0].pubkey;
                let to_key = instruction.accounts[1].pubkey;
                let from_ai = account_infos
                    .iter()
                    .find(|a| a.key == &from_key)
                    .ok_or(ProgramError::NotEnoughAccountKeys)?;
                let to_ai = account_infos
                    .iter()
                    .find(|a| a.key == &to_key)
                    .ok_or(ProgramError::NotEnoughAccountKeys)?;
                if !from_ai.is_signer {
                    let authorized = signers_seeds.iter().any(|seeds| {
                        Pubkey::create_program_address(seeds, &program_id())
                            .map(|p| p == from_key)
                            .unwrap_or(false)
                    });
                    if !authorized {
                        return Err(ProgramError::MissingRequiredSignature);
                    }
                }
                let from_bal = from_ai.lamports();
                if from_bal < amount {
                    return Err(ProgramError::InsufficientFunds);
                }
                **from_ai.try_borrow_mut_lamports()? = from_bal - amount;
                **to_ai.try_borrow_mut_lamports()? = to_ai
                    .lamports()
                    .checked_add(amount)
                    .ok_or(ProgramError::ArithmeticOverflow)?;
                return Ok(());
            }
            Err(ProgramError::InvalidInstructionData)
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
                roa_verified: ROA_UNVERIFIED,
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
            roa_verified: ROA_UNVERIFIED,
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

    // ---- Marketplace (Tags 11..=16) ----

    fn make_config_bytes(pid: &Pubkey, authority: Pubkey, burn_sink: Pubkey, treasury: Pubkey, burn_share_bps: u16, paused: u8) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = config_pda(pid);
        let cfg = NamesConfig {
            authority,
            burn_sink,
            treasury,
            base_fee_lamports: 10_000_000,
            short_fee_lamports: 50_000_000,
            burn_share_bps,
            total_registered: 1,
            total_burned: 0,
            paused,
            bump,
        };
        let mut buf = vec![0u8; CONFIG_SIZE];
        cfg.pack(&mut buf).unwrap();
        (pda, buf)
    }

    fn make_listing_bytes(
        pid: &Pubkey,
        name_key: &Pubkey,
        seller: Pubkey,
        price_lamports: u64,
        expires_at: i64,
    ) -> (Pubkey, Vec<u8>) {
        let (pda, bump) = name_listing_pda(pid, name_key);
        let listing = NameListing {
            name_pda: *name_key,
            seller,
            price_lamports,
            created_at: 1_750_000_000,
            expires_at,
            bump,
        };
        let mut buf = vec![0u8; LISTING_SIZE];
        listing.pack(&mut buf).unwrap();
        (pda, buf)
    }

    fn make_offer_bytes(
        pid: &Pubkey,
        name_key: &Pubkey,
        buyer: Pubkey,
        price_lamports: u64,
        expires_at: i64,
    ) -> (Pubkey, Vec<u8>, Pubkey, u8) {
        let (pda, bump) = name_offer_pda(pid, name_key, &buyer);
        let (escrow_pda, escrow_bump) = offer_escrow_pda(pid, name_key, &buyer);
        let offer = NameOffer {
            name_pda: *name_key,
            buyer,
            price_lamports,
            created_at: 1_750_000_000,
            expires_at,
            bump,
            escrow_bump,
        };
        let mut buf = vec![0u8; OFFER_SIZE];
        offer.pack(&mut buf).unwrap();
        (pda, buf, escrow_pda, escrow_bump)
    }

    fn price_expiry_ix(tag: u8, name: &[u8], price: u64, expires_at: i64) -> Vec<u8> {
        let mut d = vec![tag, name.len() as u8];
        d.extend_from_slice(name);
        d.extend_from_slice(&price.to_le_bytes());
        d.extend_from_slice(&expires_at.to_le_bytes());
        d
    }

    fn name_only_ix(tag: u8, name: &[u8]) -> Vec<u8> {
        let mut d = vec![tag, name.len() as u8];
        d.extend_from_slice(name);
        d
    }

    fn name_bound_ix(tag: u8, name: &[u8], bound: u64) -> Vec<u8> {
        let mut d = vec![tag, name.len() as u8];
        d.extend_from_slice(name);
        d.extend_from_slice(&bound.to_le_bytes());
        d
    }

    #[test]
    fn marketplace_state_layouts_and_fee_split() {
        assert_eq!(LISTING_SIZE, 104);
        assert_eq!(OFFER_SIZE, 104);
        assert_eq!(MARKETPLACE_FEE_BPS, 250);
        assert_eq!(MIN_LISTING_PRICE_LAMPORTS, 1_000_000);

        let pid = program_id();
        let name_key = name_pda(&pid, b"alice").0;
        let seller = off_curve_pda(b"mkt-seller");
        let buyer = off_curve_pda(b"mkt-buyer");

        let (lst_pda, lst_buf) = make_listing_bytes(&pid, &name_key, seller, 2_000_000_000, 1_800_000_000);
        assert_eq!(&lst_buf[0..8], b"PQLST001");
        assert_eq!(&lst_buf[8..40], name_key.as_ref());
        assert_eq!(&lst_buf[40..72], seller.as_ref());
        assert_eq!(&lst_buf[72..80], &2_000_000_000u64.to_le_bytes());
        assert_eq!(&lst_buf[80..88], &1_750_000_000i64.to_le_bytes());
        assert_eq!(&lst_buf[88..96], &1_800_000_000i64.to_le_bytes());
        assert_eq!(&lst_buf[97..104], &[0u8; 7]);
        assert_eq!(lst_pda, Pubkey::find_program_address(&[b"pq-listing", name_key.as_ref()], &pid).0);
        let decoded_lst = NameListing::unpack(&lst_buf).unwrap();
        assert_eq!(decoded_lst.seller, seller);
        assert_eq!(decoded_lst.price_lamports, 2_000_000_000);

        let (ofr_pda, ofr_buf, esc_pda, esc_bump) = make_offer_bytes(&pid, &name_key, buyer, 1_500_000_000, 0);
        assert_eq!(&ofr_buf[0..8], b"PQOFR001");
        assert_eq!(&ofr_buf[8..40], name_key.as_ref());
        assert_eq!(&ofr_buf[40..72], buyer.as_ref());
        assert_eq!(&ofr_buf[72..80], &1_500_000_000u64.to_le_bytes());
        assert_eq!(ofr_buf[97], esc_bump);
        assert_eq!(&ofr_buf[98..104], &[0u8; 6]);
        assert_eq!(ofr_pda, Pubkey::find_program_address(&[b"pq-offer", name_key.as_ref(), buyer.as_ref()], &pid).0);
        assert_eq!(esc_pda, Pubkey::find_program_address(&[b"pq-offer-escrow", name_key.as_ref(), buyer.as_ref()], &pid).0);
        let decoded_ofr = NameOffer::unpack(&ofr_buf).unwrap();
        assert_eq!(decoded_ofr.buyer, buyer);
        assert_eq!(decoded_ofr.escrow_bump, esc_bump);

        // 2.5% fee split: 80% burn / 20% treasury / 97.5% seller.
        assert_eq!(split_marketplace_fee(1_000_000_000, 8000), (20_000_000, 5_000_000, 975_000_000));
        assert_eq!(split_marketplace_fee(1_000_000, 8000), (20_000, 5_000, 975_000));
        let (b, t, s) = split_marketplace_fee(1_000_003, 8000);
        assert_eq!(b + t + s, 1_000_003);
        let (b, t, s) = split_marketplace_fee(u64::MAX, 8000);
        assert_eq!(b as u128 + t as u128 + s as u128, u64::MAX as u128);
    }

    #[test]
    fn list_name_validates_price_expiry_and_overwrites_stale_listing() {
        install_test_clock();
        let pid = program_id();
        let prior_owner = off_curve_pda(b"lst-prior");
        let new_owner = off_curve_pda(b"lst-new");
        let attacker = off_curve_pda(b"lst-atk");
        let sys_id = system_program::ID;

        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", new_owner, new_owner);
        // Existing stale listing from prior_owner after off-market TransferName.
        let (lst_key, lst_data) = make_listing_bytes(&pid, &name_key, prior_owner, 5_000_000, 0);

        let mut seller_acc = TestAccount::new(new_owner, sys_id, 10_000_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 10_000_000, &[], true, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, false, false);
        let mut lst_acc = TestAccount::new(lst_key, pid, 1_614_720, &lst_data, false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Price below 0.001 PQSOL rejected.
        {
            let accts = vec![
                seller_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_LIST_NAME, b"alice", 999_999, 0)),
                Err(EdgeNamesError::InvalidPrice.into())
            );
            // Past or current expiry rejected (mock clock is 1_750_000_123).
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_LIST_NAME, b"alice", 1_000_000, 1_750_000_123)),
                Err(EdgeNamesError::InvalidExpiry.into())
            );
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_LIST_NAME, b"alice", 1_000_000, -1)),
                Err(EdgeNamesError::InvalidExpiry.into())
            );
        }

        // Non-owner rejected.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_LIST_NAME, b"alice", 2_000_000, 0)),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Current owner cleanly overwrites stale listing from prior_owner.
        {
            let accts = vec![
                seller_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            process_instruction(
                &pid,
                &accts,
                &price_expiry_ix(TAG_LIST_NAME, b"alice", 2_000_000_000, 1_750_009_000),
            )
            .unwrap();
        }
        let updated = NameListing::unpack(&lst_acc.data_buf[8..]).unwrap();
        assert_eq!(updated.seller, new_owner);
        assert_eq!(updated.price_lamports, 2_000_000_000);
        assert_eq!(updated.created_at, 1_750_000_123);
        assert_eq!(updated.expires_at, 1_750_009_000);
    }

    #[test]
    fn cancel_listing_authorizes_seller_or_current_owner_and_closes_cleanly() {
        let pid = program_id();
        let prior_seller = off_curve_pda(b"cl-prior");
        let current_owner = off_curve_pda(b"cl-owner");
        let attacker = off_curve_pda(b"cl-atk");
        let sys_id = system_program::ID;
        let rent = 1_614_720u64;

        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", current_owner, current_owner);
        let (lst_key, lst_data) = make_listing_bytes(&pid, &name_key, prior_seller, 1_000_000_000, 0);

        let mut atk_acc = TestAccount::new(attacker, sys_id, 500_000, &[], true, true, false);
        let mut owner_acc = TestAccount::new(current_owner, sys_id, 500_000, &[], true, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, false, false);
        let mut lst_acc = TestAccount::new(lst_key, pid, rent, &lst_data, false, true, false);

        // Random attacker rejected.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_only_ix(TAG_CANCEL_LISTING, b"alice")),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Current owner clears stale listing and gets rent refund cleanly.
        {
            let accts = vec![
                owner_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &name_only_ix(TAG_CANCEL_LISTING, b"alice")).unwrap();
            assert_eq!(accts[2].lamports(), 0);
            assert_eq!(accts[2].data_len(), 0);
            assert_eq!(accts[2].owner, &system_program::ID);
        }
        assert_eq!(lst_acc.lamports, 0);
        assert_eq!(lst_acc.owner, system_program::ID);
        assert_eq!(lst_acc.data_len_header(), 0);
        assert_eq!(owner_acc.lamports, 500_000 + rent);
    }

    #[test]
    fn buy_listed_name_splits_fee_80_20_swaps_owner_and_target_and_blocks_stale_or_expired() {
        install_test_clock();
        let pid = program_id();
        let authority = off_curve_pda(b"buy-auth");
        let burn_sink = off_curve_pda(b"buy-burn");
        let treasury = off_curve_pda(b"buy-treasury");
        let seller = off_curve_pda(b"buy-seller");
        let new_owner = off_curve_pda(b"buy-new-owner");
        let buyer = off_curve_pda(b"buy-buyer");
        let sys_id = system_program::ID;
        let price = 1_000_000_000u64;
        let listing_rent = 1_614_720u64;

        let (cfg_key, cfg_data) = make_config_bytes(&pid, authority, burn_sink, treasury, 8000, 0);
        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", seller, seller);
        let (lst_key, lst_data) = make_listing_bytes(&pid, &name_key, seller, price, 1_750_000_500);

        let mut buyer_acc = TestAccount::new(buyer, sys_id, 5_000_000_000, &[], true, true, false);
        let mut seller_acc = TestAccount::new(seller, sys_id, 2_000_000, &[], false, true, false);
        let mut cfg_acc = TestAccount::new(cfg_key, pid, 2_000_000, &cfg_data, false, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, true, false);
        let mut lst_acc = TestAccount::new(lst_key, pid, listing_rent, &lst_data, false, true, false);
        let mut burn_acc = TestAccount::new(burn_sink, sys_id, 0, &[], false, true, false);
        let mut trs_acc = TestAccount::new(treasury, sys_id, 0, &[], false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Slippage rejected.
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                seller_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_BUY_LISTED_NAME, b"alice", price - 1)),
                Err(EdgeNamesError::SlippageExceeded.into())
            );
        }

        // Expired listing rejected.
        let (_, expired_lst_data) = make_listing_bytes(&pid, &name_key, seller, price, 1_750_000_122);
        let mut expired_lst_acc = TestAccount::new(lst_key, pid, listing_rent, &expired_lst_data, false, true, false);
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                seller_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                expired_lst_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_BUY_LISTED_NAME, b"alice", price)),
                Err(EdgeNamesError::ListingExpired.into())
            );
        }

        // Stale listing after off-market TransferName rejected.
        let (_, moved_name_data) = make_root_record_bytes(&pid, b"alice", new_owner, new_owner);
        let mut moved_rec_acc = TestAccount::new(name_key, pid, 1_800_000, &moved_name_data, false, true, false);
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                seller_acc.as_account_info(),
                cfg_acc.as_account_info(),
                moved_rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_BUY_LISTED_NAME, b"alice", price)),
                Err(EdgeNamesError::StaleListing.into())
            );
        }

        // Self-buy rejected.
        let mut self_buyer_acc = TestAccount::new(seller, sys_id, 5_000_000_000, &[], true, true, false);
        {
            let accts = vec![
                self_buyer_acc.as_account_info(),
                seller_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_BUY_LISTED_NAME, b"alice", price)),
                Err(EdgeNamesError::SelfTrade.into())
            );
        }

        // Valid purchase executes fee split, atomic owner+target transfer, and closes listing.
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                seller_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                lst_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &name_bound_ix(TAG_BUY_LISTED_NAME, b"alice", price)).unwrap();
            assert_eq!(accts[4].lamports(), 0);
            assert_eq!(accts[4].data_len(), 0);
            assert_eq!(accts[4].owner, &system_program::ID);
        }
        assert_eq!(buyer_acc.lamports, 5_000_000_000 - price);
        assert_eq!(burn_acc.lamports, 20_000_000);
        assert_eq!(trs_acc.lamports, 5_000_000);
        assert_eq!(seller_acc.lamports, 2_000_000 + 975_000_000 + listing_rent);
        let sold = NameRecord::unpack(&rec_acc.data_buf[8..]).unwrap();
        assert_eq!(sold.owner, buyer);
        assert_eq!(sold.target, buyer);
        assert_eq!(sold.updated_at, 1_750_000_123);
        let cfg_after = NamesConfig::unpack(&cfg_acc.data_buf[8..]).unwrap();
        assert_eq!(cfg_after.total_burned, 20_000_000);
    }

    #[test]
    fn make_offer_rejects_invalid_and_self_offer() {
        install_test_clock();
        let pid = program_id();
        let owner = off_curve_pda(b"mo-owner");
        let buyer = off_curve_pda(b"mo-buyer");
        let sys_id = system_program::ID;

        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", owner, owner);
        let (offer_key, _) = name_offer_pda(&pid, &name_key, &owner);
        let (escrow_key, _) = offer_escrow_pda(&pid, &name_key, &owner);

        let mut owner_acc = TestAccount::new(owner, sys_id, 5_000_000_000, &[], true, true, false);
        let mut buyer_acc = TestAccount::new(buyer, sys_id, 5_000_000_000, &[], true, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, false, false);
        let mut offer_acc = TestAccount::new(offer_key, sys_id, 0, &[], false, true, false);
        let mut escrow_acc = TestAccount::new(escrow_key, sys_id, 0, &[], false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Below minimum price rejected.
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_MAKE_OFFER, b"alice", 500_000, 0)),
                Err(EdgeNamesError::InvalidPrice.into())
            );
        }

        // Self-offer rejected.
        {
            let accts = vec![
                owner_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_MAKE_OFFER, b"alice", 2_000_000, 0)),
                Err(EdgeNamesError::SelfTrade.into())
            );
        }

        // Expired timestamp rejected.
        let (buyer_ofr_key, _) = name_offer_pda(&pid, &name_key, &buyer);
        let (buyer_esc_key, _) = offer_escrow_pda(&pid, &name_key, &buyer);
        let mut buyer_ofr_acc = TestAccount::new(buyer_ofr_key, sys_id, 0, &[], false, true, false);
        let mut buyer_esc_acc = TestAccount::new(buyer_esc_key, sys_id, 0, &[], false, true, false);
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                rec_acc.as_account_info(),
                buyer_ofr_acc.as_account_info(),
                buyer_esc_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &price_expiry_ix(TAG_MAKE_OFFER, b"alice", 2_000_000, 1_750_000_100)),
                Err(EdgeNamesError::InvalidExpiry.into())
            );
        }
    }

    #[test]
    fn cancel_offer_drains_escrow_and_closes_offer_pda_cleanly() {
        let pid = program_id();
        let buyer = off_curve_pda(b"co-buyer");
        let attacker = off_curve_pda(b"co-atk");
        let sys_id = system_program::ID;
        let offer_price = 2_000_000_000u64;
        let offer_rent = 1_614_720u64;

        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", off_curve_pda(b"co-owner"), off_curve_pda(b"co-owner"));
        let (offer_key, offer_data, escrow_key, _) = make_offer_bytes(&pid, &name_key, buyer, offer_price, 0);

        let mut buyer_acc = TestAccount::new(buyer, sys_id, 5_000_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 5_000_000, &[], true, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, false, false);
        let mut offer_acc = TestAccount::new(offer_key, pid, offer_rent, &offer_data, false, true, false);
        let mut escrow_acc = TestAccount::new(escrow_key, sys_id, offer_price, &[], false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Attacker rejected (offer PDA bound to buyer).
        {
            let accts = vec![
                atk_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_only_ix(TAG_CANCEL_OFFER, b"alice")),
                Err(EdgeNamesError::BadPda.into())
            );
        }

        // Valid buyer cancel drains 100% escrow + refunds offer rent.
        {
            let accts = vec![
                buyer_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &name_only_ix(TAG_CANCEL_OFFER, b"alice")).unwrap();
            assert_eq!(accts[2].lamports(), 0);
            assert_eq!(accts[2].data_len(), 0);
            assert_eq!(accts[2].owner, &system_program::ID);
        }
        assert_eq!(escrow_acc.lamports, 0);
        assert_eq!(offer_acc.lamports, 0);
        assert_eq!(offer_acc.owner, system_program::ID);
        assert_eq!(offer_acc.data_len_header(), 0);
        assert_eq!(buyer_acc.lamports, 5_000_000 + offer_price + offer_rent);
    }

    #[test]
    fn accept_offer_splits_escrow_drains_to_zero_swaps_owner_and_blocks_expired_or_slippage() {
        install_test_clock();
        let pid = program_id();
        let authority = off_curve_pda(b"ao-auth");
        let burn_sink = off_curve_pda(b"ao-burn");
        let treasury = off_curve_pda(b"ao-treasury");
        let seller = off_curve_pda(b"ao-seller");
        let buyer = off_curve_pda(b"ao-buyer");
        let sys_id = system_program::ID;
        let offer_price = 4_000_000_000u64;
        let offer_rent = 1_614_720u64;

        let (cfg_key, cfg_data) = make_config_bytes(&pid, authority, burn_sink, treasury, 8000, 0);
        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", seller, seller);
        let (offer_key, offer_data, escrow_key, _) = make_offer_bytes(&pid, &name_key, buyer, offer_price, 1_750_000_999);

        let mut seller_acc = TestAccount::new(seller, sys_id, 1_000_000, &[], true, true, false);
        let mut buyer_acc = TestAccount::new(buyer, sys_id, 500_000, &[], false, true, false);
        let mut cfg_acc = TestAccount::new(cfg_key, pid, 2_000_000, &cfg_data, false, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, 1_800_000, &name_data, false, true, false);
        let mut offer_acc = TestAccount::new(offer_key, pid, offer_rent, &offer_data, false, true, false);
        let mut escrow_acc = TestAccount::new(escrow_key, sys_id, offer_price, &[], false, true, false);
        let mut burn_acc = TestAccount::new(burn_sink, sys_id, 0, &[], false, true, false);
        let mut trs_acc = TestAccount::new(treasury, sys_id, 0, &[], false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Slippage rejected when min_price > offer.price.
        {
            let accts = vec![
                seller_acc.as_account_info(),
                buyer_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_ACCEPT_OFFER, b"alice", offer_price + 1)),
                Err(EdgeNamesError::SlippageExceeded.into())
            );
        }

        // Expired offer rejected.
        let (_, expired_offer_data, _, _) = make_offer_bytes(&pid, &name_key, buyer, offer_price, 1_750_000_122);
        let mut expired_offer_acc = TestAccount::new(offer_key, pid, offer_rent, &expired_offer_data, false, true, false);
        {
            let accts = vec![
                seller_acc.as_account_info(),
                buyer_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                expired_offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_bound_ix(TAG_ACCEPT_OFFER, b"alice", offer_price)),
                Err(EdgeNamesError::OfferExpired.into())
            );
        }

        // Valid accept splits 4 PQSOL: 2.5% = 0.1 PQSOL (0.08 burn, 0.02 treasury), 3.9 PQSOL seller.
        {
            let accts = vec![
                seller_acc.as_account_info(),
                buyer_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                offer_acc.as_account_info(),
                escrow_acc.as_account_info(),
                burn_acc.as_account_info(),
                trs_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &name_bound_ix(TAG_ACCEPT_OFFER, b"alice", offer_price)).unwrap();
            assert_eq!(accts[4].lamports(), 0);
            assert_eq!(accts[4].data_len(), 0);
            assert_eq!(accts[4].owner, &system_program::ID);
        }
        assert_eq!(escrow_acc.lamports, 0);
        assert_eq!(burn_acc.lamports, 80_000_000);
        assert_eq!(trs_acc.lamports, 20_000_000);
        assert_eq!(seller_acc.lamports, 1_000_000 + 3_900_000_000);
        assert_eq!(buyer_acc.lamports, 500_000 + offer_rent);
        assert_eq!(offer_acc.lamports, 0);
        assert_eq!(offer_acc.owner, system_program::ID);
        assert_eq!(offer_acc.data_len_header(), 0);
        let sold = NameRecord::unpack(&rec_acc.data_buf[8..]).unwrap();
        assert_eq!(sold.owner, buyer);
        assert_eq!(sold.target, buyer);
        assert_eq!(sold.updated_at, 1_750_000_123);
        let cfg_after = NamesConfig::unpack(&cfg_acc.data_buf[8..]).unwrap();
        assert_eq!(cfg_after.total_burned, 80_000_000);
    }

    // ---- Item 4: BurnName, TransferSubdomain, DeleteSubdomain, VerifyRecordRoa (Tags 17..=20) ----

    #[test]
    fn burn_name_blocked_while_listed_and_reclaims_rent_when_unlisted() {
        let pid = program_id();
        let authority = off_curve_pda(b"bn-auth");
        let burn_sink = off_curve_pda(b"bn-burn");
        let treasury = off_curve_pda(b"bn-treasury");
        let owner = off_curve_pda(b"bn-owner");
        let attacker = off_curve_pda(b"bn-atk");
        let sys_id = system_program::ID;
        let rec_rent = 1_800_000u64;

        let (cfg_key, cfg_data) = make_config_bytes(&pid, authority, burn_sink, treasury, 8000, 0);
        let (name_key, name_data) = make_root_record_bytes(&pid, b"alice", owner, owner);
        let (lst_key, lst_data) = make_listing_bytes(&pid, &name_key, owner, 2_000_000_000, 0);

        let mut owner_acc = TestAccount::new(owner, sys_id, 500_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 500_000, &[], true, true, false);
        let mut cfg_acc = TestAccount::new(cfg_key, pid, 2_000_000, &cfg_data, false, true, false);
        let mut rec_acc = TestAccount::new(name_key, pid, rec_rent, &name_data, false, true, false);
        let mut active_lst_acc = TestAccount::new(lst_key, pid, 1_614_720, &lst_data, false, false, false);
        let mut empty_lst_acc = TestAccount::new(lst_key, sys_id, 0, &[], false, false, false);

        // Unauthorized rejected.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                empty_lst_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_only_ix(TAG_BURN_NAME, b"alice")),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Burn blocked while active listing exists.
        {
            let accts = vec![
                owner_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                active_lst_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &name_only_ix(TAG_BURN_NAME, b"alice")),
                Err(EdgeNamesError::ListingActive.into())
            );
        }
        assert_eq!(rec_acc.lamports, rec_rent);

        // Burn succeeds when listing is closed, decrements total_registered, and reclaims 100% rent.
        {
            let accts = vec![
                owner_acc.as_account_info(),
                cfg_acc.as_account_info(),
                rec_acc.as_account_info(),
                empty_lst_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &name_only_ix(TAG_BURN_NAME, b"alice")).unwrap();
            assert_eq!(accts[2].lamports(), 0);
            assert_eq!(accts[2].data_len(), 0);
            assert_eq!(accts[2].owner, &system_program::ID);
        }
        assert_eq!(rec_acc.lamports, 0);
        assert_eq!(rec_acc.owner, system_program::ID);
        assert_eq!(rec_acc.data_len_header(), 0);
        assert_eq!(owner_acc.lamports, 500_000 + rec_rent);
        let cfg_after = NamesConfig::unpack(&cfg_acc.data_buf[8..]).unwrap();
        assert_eq!(cfg_after.total_registered, 0);
    }

    #[test]
    fn transfer_and_delete_subdomain_enforce_sub_or_parent_auth_and_reclaim_rent() {
        let pid = program_id();
        let parent_owner = off_curve_pda(b"tsd-parent");
        let sub_owner = off_curve_pda(b"tsd-sub");
        let new_owner = off_curve_pda(b"tsd-new");
        let attacker = off_curve_pda(b"tsd-atk");
        let sys_id = system_program::ID;
        let sub_rent = 2_144_640u64;

        let (parent_key, parent_data) = make_root_record_bytes(&pid, b"alice", parent_owner, parent_owner);
        let (sub_key, sub_data) = make_sub_record_bytes(&pid, &parent_key, b"pay", sub_owner, sub_owner);

        let mut parent_owner_acc = TestAccount::new(parent_owner, sys_id, 500_000, &[], true, true, false);
        let mut sub_owner_acc = TestAccount::new(sub_owner, sys_id, 500_000, &[], true, true, false);
        let mut atk_acc = TestAccount::new(attacker, sys_id, 500_000, &[], true, true, false);
        let mut parent_acc = TestAccount::new(parent_key, pid, 1_800_000, &parent_data, false, false, false);
        let mut sub_acc = TestAccount::new(sub_key, pid, sub_rent, &sub_data, false, true, false);

        let mut xfer_ix = vec![TAG_TRANSFER_SUBDOMAIN, 5];
        xfer_ix.extend_from_slice(b"alice");
        xfer_ix.push(3);
        xfer_ix.extend_from_slice(b"pay");
        xfer_ix.extend_from_slice(new_owner.as_ref());

        // Default new_owner rejected.
        let mut bad_xfer = vec![TAG_TRANSFER_SUBDOMAIN, 5];
        bad_xfer.extend_from_slice(b"alice");
        bad_xfer.push(3);
        bad_xfer.extend_from_slice(b"pay");
        bad_xfer.extend_from_slice(Pubkey::default().as_ref());
        assert_eq!(process_instruction(&pid, &[], &bad_xfer), Err(EdgeNamesError::InvalidArgument.into()));

        // Attacker blocked on transfer.
        {
            let accts = vec![
                atk_acc.as_account_info(),
                parent_acc.as_account_info(),
                sub_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &xfer_ix),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Subdomain owner transfers ownership cleanly.
        {
            let accts = vec![
                sub_owner_acc.as_account_info(),
                parent_acc.as_account_info(),
                sub_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &xfer_ix).unwrap();
        }
        assert_eq!(SubdomainRecord::unpack(&sub_acc.data_buf[8..]).unwrap().owner, new_owner);

        // Old sub owner blocked after transfer.
        let mut del_ix = vec![TAG_DELETE_SUBDOMAIN, 5];
        del_ix.extend_from_slice(b"alice");
        del_ix.push(3);
        del_ix.extend_from_slice(b"pay");
        {
            let accts = vec![
                sub_owner_acc.as_account_info(),
                parent_acc.as_account_info(),
                sub_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &del_ix),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Parent owner deletes subdomain and reclaims 100% rent.
        {
            let accts = vec![
                parent_owner_acc.as_account_info(),
                parent_acc.as_account_info(),
                sub_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &del_ix).unwrap();
            assert_eq!(accts[2].lamports(), 0);
            assert_eq!(accts[2].data_len(), 0);
            assert_eq!(accts[2].owner, &system_program::ID);
        }
        assert_eq!(sub_acc.lamports, 0);
        assert_eq!(sub_acc.owner, system_program::ID);
        assert_eq!(sub_acc.data_len_header(), 0);
        assert_eq!(parent_owner_acc.lamports, 500_000 + sub_rent);
    }

    #[test]
    fn verify_record_roa_accepts_match_rejects_mismatch_and_resets_on_set_record() {
        install_test_clock();
        let pid = program_id();
        let owner = off_curve_pda(b"roa-owner");
        let target = off_curve_pda(b"roa-target");
        let wrong = off_curve_pda(b"roa-wrong");
        let sys_id = system_program::ID;

        let target_b58 = target.to_string();
        let (root_key, root_data) = make_root_record_bytes(&pid, b"alice", owner, owner);
        let (rec_key, rec_data) = make_profile_record_bytes(&pid, &root_key, RECORD_TYPE_PQSOL, target_b58.as_bytes());
        let (url_key, url_data) = make_profile_record_bytes(&pid, &root_key, 2, b"https://alice.pq");

        let mut owner_acc = TestAccount::new(owner, sys_id, 5_000_000, &[], true, true, false);
        let mut target_acc = TestAccount::new(target, sys_id, 1_000_000, &[], true, false, false);
        let mut target_unsigned = TestAccount::new(target, sys_id, 1_000_000, &[], false, false, false);
        let mut wrong_acc = TestAccount::new(wrong, sys_id, 1_000_000, &[], true, false, false);
        let mut root_acc = TestAccount::new(root_key, pid, 1_800_000, &root_data, false, false, false);
        let mut rec_acc = TestAccount::new(rec_key, pid, 2_394_240, &rec_data, false, true, false);
        let mut url_acc = TestAccount::new(url_key, pid, 2_394_240, &url_data, false, true, false);
        let mut sys_acc = TestAccount::new(sys_id, sys_id, 1, &[], false, false, true);

        // Non-address record type rejected.
        {
            let accts = vec![
                target_acc.as_account_info(),
                root_acc.as_account_info(),
                url_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_VERIFY_RECORD_ROA, 2]),
                Err(EdgeNamesError::BadRecordType.into())
            );
        }

        // Unsigned target rejected.
        {
            let accts = vec![
                target_unsigned.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_VERIFY_RECORD_ROA, RECORD_TYPE_PQSOL]),
                Err(EdgeNamesError::Unauthorized.into())
            );
        }

        // Wrong signer rejected.
        {
            let accts = vec![
                wrong_acc.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
            ];
            assert_eq!(
                process_instruction(&pid, &accts, &[TAG_VERIFY_RECORD_ROA, RECORD_TYPE_PQSOL]),
                Err(EdgeNamesError::RoaMismatch.into())
            );
        }
        assert!(!ProfileRecord::unpack(&rec_acc.data_buf[8..]).unwrap().is_roa_verified());

        // Matching signer stamps roa_verified = 1.
        {
            let accts = vec![
                target_acc.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &[TAG_VERIFY_RECORD_ROA, RECORD_TYPE_PQSOL]).unwrap();
        }
        let verified = ProfileRecord::unpack(&rec_acc.data_buf[8..]).unwrap();
        assert!(verified.is_roa_verified());
        assert_eq!(rec_acc.data_buf[8 + 211], ROA_VERIFIED);

        // Overwriting via SetRecord (Tag 8) automatically resets roa_verified = 0!
        let new_b58 = wrong.to_string();
        let overwrite_ix = set_record_ix_data(DOMAIN_KIND_ROOT, RECORD_TYPE_PQSOL, new_b58.as_bytes());
        {
            let accts = vec![
                owner_acc.as_account_info(),
                root_acc.as_account_info(),
                rec_acc.as_account_info(),
                sys_acc.as_account_info(),
            ];
            process_instruction(&pid, &accts, &overwrite_ix).unwrap();
        }
        let after_overwrite = ProfileRecord::unpack(&rec_acc.data_buf[8..]).unwrap();
        assert!(!after_overwrite.is_roa_verified());
        assert_eq!(rec_acc.data_buf[8 + 211], ROA_UNVERIFIED);
        assert_eq!(after_overwrite.value_bytes(), new_b58.as_bytes());
    }
}
