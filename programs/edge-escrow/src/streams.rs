//! PQ Streamflow — 1-signer ML-DSA-44 token streaming & linear/cliff vesting
//! instructions (Tags `3..=8`) for `edge-escrow`.
//!
//! Instruction tags:
//!   3 CreateStream       [3, stream_id:u64, start_time:i64, cliff_time:i64,
//!                         cliff_amount:u64, period_seconds:u64,
//!                         amount_per_period:u64, deposited_amount:u64,
//!                         flags:u8, name_len:u8, name[name_len]]
//!   4 WithdrawStream     [4, requested_amount:u64]  (0 = withdraw max available)
//!   5 CancelStream       [5]
//!   6 TransferStream     [6, new_recipient:32]
//!   7 TopupStream        [7, topup_amount:u64]
//!   8 TogglePauseStream  [8, pause:u8]  (1 = pause, 0 = resume)
//!   9 CrankWithdrawStream [9]  (permissionless auto-withdraw cranker)
//!  13 UpdateStreamRate    [13, new_amount_per_period:u64, new_period_seconds:u64]

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_option::COption,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    system_program,
    sysvar::Sysvar,
};
use spl_token::{
    instruction as token_ix,
    state::{Account as TokenAccount, Mint},
};

use crate::{
    account, create_program_account, escrow_is_fresh, require_empty_rest, require_system_program,
    system_transfer,
    state::{
        stream_pda, stream_vault_pda, StreamAccount, ALL_STREAM_FLAGS, FLAG_AUTO_WITHDRAW,
        FLAG_CANCEL_RECIPIENT, FLAG_CANCEL_SENDER, FLAG_CAN_TOPUP, FLAG_CAN_UPDATE_RATE,
        FLAG_PAUSABLE, FLAG_TRANSFER_RECIPIENT, FLAG_TRANSFER_SENDER, MAX_STREAM_NAME_LEN,
        STREAM_SEED, STREAM_SIZE, STREAM_STATUS_ACTIVE, STREAM_STATUS_CANCELLED,
        STREAM_STATUS_COMPLETED, STREAM_STATUS_PAUSED, STREAM_VAULT_SEED,
    },
    EdgeEscrowError,
};

pub const TAG_CREATE_STREAM: u8 = 3;
pub const TAG_WITHDRAW_STREAM: u8 = 4;
pub const TAG_CANCEL_STREAM: u8 = 5;
pub const TAG_TRANSFER_STREAM: u8 = 6;
pub const TAG_TOPUP_STREAM: u8 = 7;
pub const TAG_TOGGLE_PAUSE_STREAM: u8 = 8;
pub const TAG_CRANK_WITHDRAW_STREAM: u8 = 9;
pub const TAG_UPDATE_STREAM_RATE: u8 = 13;

/// Maximum native crank incentive per cranked withdrawal: 0.01 PQSOL.
pub const MAX_CRANK_BOUNTY_LAMPORTS: u64 = 10_000_000;

/// Fixed header length after the tag byte for `CreateStream`:
/// stream_id(8) + start_time(8) + cliff_time(8) + cliff_amount(8) +
/// period_seconds(8) + amount_per_period(8) + deposited_amount(8) +
/// flags(1) + name_len(1) = 58 bytes.
pub const CREATE_STREAM_HEADER_LEN: usize = 58;

/// Canonical SPL Associated Token Account program ID
/// (`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`).
pub const ATA_PROGRAM_ID: Pubkey = Pubkey::new_from_array([
    0x8c, 0x97, 0x25, 0x8f, 0x4e, 0x24, 0x89, 0xf1, 0xbb, 0x3d, 0x10, 0x29, 0x14, 0x8e, 0x0d, 0x83,
    0x0b, 0x5a, 0x13, 0x99, 0xda, 0xff, 0x10, 0x84, 0x04, 0x8e, 0x7b, 0xd8, 0xdb, 0xe9, 0xf8, 0x59,
]);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreateStreamArgs {
    pub stream_id: u64,
    pub start_time: i64,
    pub cliff_time: i64,
    pub cliff_amount: u64,
    pub period_seconds: u64,
    pub amount_per_period: u64,
    pub deposited_amount: u64,
    pub flags: u8,
    pub name_len: u8,
    pub name: [u8; MAX_STREAM_NAME_LEN],
}

impl CreateStreamArgs {
    pub fn name_bytes(&self) -> &[u8] {
        &self.name[..self.name_len as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CancelSplit {
    pub unlocked: u64,
    pub withdrawable: u64,
    pub refund: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CrankSplit {
    pub total_withdrawable: u64,
    pub recipient_amount: u64,
    pub crank_bounty: u64,
}

// ---------------------------------------------------------------------------
// instruction parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

pub fn parse_create_stream(d: &[u8]) -> Result<CreateStreamArgs, ProgramError> {
    if d.len() < CREATE_STREAM_HEADER_LEN {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let name_len = d[57];
    if name_len as usize > MAX_STREAM_NAME_LEN {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }
    if d.len() != CREATE_STREAM_HEADER_LEN + name_len as usize {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let name_slice = &d[CREATE_STREAM_HEADER_LEN..];
    if core::str::from_utf8(name_slice).is_err() {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }
    let mut name = [0u8; MAX_STREAM_NAME_LEN];
    name[..name_slice.len()].copy_from_slice(name_slice);
    Ok(CreateStreamArgs {
        stream_id: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        start_time: i64::from_le_bytes(d[8..16].try_into().unwrap()),
        cliff_time: i64::from_le_bytes(d[16..24].try_into().unwrap()),
        cliff_amount: u64::from_le_bytes(d[24..32].try_into().unwrap()),
        period_seconds: u64::from_le_bytes(d[32..40].try_into().unwrap()),
        amount_per_period: u64::from_le_bytes(d[40..48].try_into().unwrap()),
        deposited_amount: u64::from_le_bytes(d[48..56].try_into().unwrap()),
        flags: d[56],
        name_len,
        name,
    })
}

pub fn parse_u64_arg(d: &[u8]) -> Result<u64, ProgramError> {
    if d.len() != 8 {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    Ok(u64::from_le_bytes(d[0..8].try_into().unwrap()))
}

pub fn parse_transfer_stream(d: &[u8]) -> Result<Pubkey, ProgramError> {
    if d.len() != 32 {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    Ok(Pubkey::new_from_array(d[0..32].try_into().unwrap()))
}

pub fn parse_toggle_pause(d: &[u8]) -> Result<bool, ProgramError> {
    if d.len() != 1 {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    match d[0] {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(EdgeEscrowError::InvalidArgument.into()),
    }
}

pub fn parse_update_stream_rate(d: &[u8]) -> Result<(u64, u64), ProgramError> {
    if d.len() != 16 {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    Ok((
        u64::from_le_bytes(d[0..8].try_into().unwrap()),
        u64::from_le_bytes(d[8..16].try_into().unwrap()),
    ))
}

/// Applies a monotonic rate update in place: snapshots `currently_unlocked`
/// into `cliff_amount` at `now_unix` and resets pause accumulation so already-
/// vested tokens can never be clawed back.
pub fn apply_update_stream_rate(
    stream: &mut StreamAccount,
    sender: &Pubkey,
    sender_signed: bool,
    new_amount_per_period: u64,
    new_period_seconds: u64,
    now_unix: i64,
) -> Result<u64, EdgeEscrowError> {
    if !sender_signed || sender != &stream.sender {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !stream.has_flag(FLAG_CAN_UPDATE_RATE) {
        return Err(EdgeEscrowError::RateUpdateNotAllowed);
    }
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if new_amount_per_period == 0 || new_period_seconds == 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    let currently_unlocked = stream.unlocked_amount(now_unix);
    stream.start_time = now_unix;
    stream.cliff_time = now_unix;
    stream.cliff_amount = currently_unlocked;
    stream.period_seconds = new_period_seconds;
    stream.amount_per_period = new_amount_per_period;
    stream.total_paused_seconds = 0;
    if stream.status == STREAM_STATUS_PAUSED {
        stream.paused_at = now_unix;
    }
    Ok(currently_unlocked)
}

// ---------------------------------------------------------------------------
// pure validation & math helpers (unit-tested)
// ---------------------------------------------------------------------------

/// Validates `CreateStream` parameters and returns normalized `(start_time, cliff_time)`.
pub fn validate_create_stream_args(
    args: &CreateStreamArgs,
    now_unix: i64,
) -> Result<(i64, i64), EdgeEscrowError> {
    if args.deposited_amount == 0 {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    if args.period_seconds == 0 || args.amount_per_period == 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.cliff_amount > args.deposited_amount {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    if args.start_time < 0 || args.cliff_time < 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.flags & !ALL_STREAM_FLAGS != 0 {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    if args.name_len as usize > MAX_STREAM_NAME_LEN {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    let effective_start = if args.start_time == 0 {
        now_unix
    } else {
        args.start_time
    };
    let effective_cliff = if args.cliff_time == 0 {
        effective_start
    } else {
        args.cliff_time
    };
    if effective_cliff < effective_start {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    Ok((effective_start, effective_cliff))
}

pub fn validate_stream_recipient(
    recipient: &Pubkey,
    stream_key: &Pubkey,
    vault_key: &Pubkey,
) -> Result<(), EdgeEscrowError> {
    if recipient == &Pubkey::default() || recipient == stream_key || recipient == vault_key {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    Ok(())
}

/// Computes exact withdraw amount for `WithdrawStream`. `requested == 0` withdraws
/// the entire currently withdrawable balance.
pub fn compute_withdraw_amount(
    stream: &StreamAccount,
    requested_amount: u64,
    now_unix: i64,
) -> Result<u64, EdgeEscrowError> {
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    let withdrawable = stream.withdrawable_amount(now_unix);
    if withdrawable == 0 {
        return Err(EdgeEscrowError::NothingWithdrawable);
    }
    let amount = if requested_amount == 0 {
        withdrawable
    } else {
        requested_amount
    };
    if amount > withdrawable {
        return Err(EdgeEscrowError::AmountExceedsWithdrawable);
    }
    Ok(amount)
}

/// Validates permissionless auto-withdraw crank and computes `(total, recipient, bounty)`.
/// For native `$PQSOL` streams, pays `min(withdrawable / 1000, 10_000_000)` lamports to
/// `cranker` (or `0` if `cranker == recipient`) and the remainder to `recipient`.
pub fn compute_crank_split(
    stream: &StreamAccount,
    cranker: &Pubkey,
    now_unix: i64,
) -> Result<CrankSplit, EdgeEscrowError> {
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if stream.status != STREAM_STATUS_ACTIVE {
        return Err(EdgeEscrowError::AlreadyPaused);
    }
    if !stream.has_flag(FLAG_AUTO_WITHDRAW) {
        return Err(EdgeEscrowError::AutoWithdrawNotEnabled);
    }
    let total_withdrawable = stream.withdrawable_amount(now_unix);
    if total_withdrawable == 0 {
        return Err(EdgeEscrowError::NothingWithdrawable);
    }
    let crank_bounty = if stream.is_native() && cranker != &stream.recipient {
        (total_withdrawable / 1_000).min(MAX_CRANK_BOUNTY_LAMPORTS)
    } else {
        0
    };
    let recipient_amount = total_withdrawable.saturating_sub(crank_bounty);
    Ok(CrankSplit {
        total_withdrawable,
        recipient_amount,
        crank_bounty,
    })
}

/// Validates cancellation authorization and computes exact `(unlocked, withdrawable, refund)`.
pub fn compute_cancel_split(
    stream: &StreamAccount,
    authority: &Pubkey,
    authority_signed: bool,
    now_unix: i64,
) -> Result<CancelSplit, EdgeEscrowError> {
    if !authority_signed {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    let is_sender = authority == &stream.sender;
    let is_recipient = authority == &stream.recipient;
    if !is_sender && !is_recipient {
        return Err(EdgeEscrowError::Unauthorized);
    }
    let allowed = (is_sender && stream.has_flag(FLAG_CANCEL_SENDER))
        || (is_recipient && stream.has_flag(FLAG_CANCEL_RECIPIENT));
    if !allowed {
        return Err(EdgeEscrowError::NotCancellable);
    }
    let unlocked = stream.unlocked_amount(now_unix);
    let withdrawable = unlocked.saturating_sub(stream.withdrawn_amount);
    let remaining_after_withdraw = stream
        .deposited_amount
        .saturating_sub(stream.withdrawn_amount)
        .saturating_sub(withdrawable);
    Ok(CancelSplit {
        unlocked,
        withdrawable,
        refund: remaining_after_withdraw,
    })
}

pub fn validate_transfer_stream(
    stream: &StreamAccount,
    authority: &Pubkey,
    authority_signed: bool,
    new_recipient: &Pubkey,
    stream_key: &Pubkey,
    vault_key: &Pubkey,
) -> Result<(), EdgeEscrowError> {
    if !authority_signed {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    let is_sender = authority == &stream.sender;
    let is_recipient = authority == &stream.recipient;
    if !is_sender && !is_recipient {
        return Err(EdgeEscrowError::Unauthorized);
    }
    let allowed = (is_sender && stream.has_flag(FLAG_TRANSFER_SENDER))
        || (is_recipient && stream.has_flag(FLAG_TRANSFER_RECIPIENT));
    if !allowed {
        return Err(EdgeEscrowError::TransferNotAllowed);
    }
    if new_recipient == &stream.recipient {
        return Err(EdgeEscrowError::SelfTransfer);
    }
    validate_stream_recipient(new_recipient, stream_key, vault_key)
}

pub fn validate_topup_stream(
    stream: &StreamAccount,
    sender: &Pubkey,
    sender_signed: bool,
    topup_amount: u64,
) -> Result<u64, EdgeEscrowError> {
    if !sender_signed || sender != &stream.sender {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if !stream.has_flag(FLAG_CAN_TOPUP) {
        return Err(EdgeEscrowError::TopupNotAllowed);
    }
    if topup_amount == 0 {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    stream
        .deposited_amount
        .checked_add(topup_amount)
        .ok_or(EdgeEscrowError::MathOverflow)
}

/// Applies a pause (`pause = true`) or resume (`pause = false`) state transition
/// in place on `stream`.
pub fn apply_toggle_pause(
    stream: &mut StreamAccount,
    sender: &Pubkey,
    sender_signed: bool,
    pause: bool,
    now_unix: i64,
) -> Result<(), EdgeEscrowError> {
    if !sender_signed || sender != &stream.sender {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !stream.has_flag(FLAG_PAUSABLE) {
        return Err(EdgeEscrowError::NotPausable);
    }
    if !stream.is_open() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if pause {
        if stream.status == STREAM_STATUS_PAUSED {
            return Err(EdgeEscrowError::AlreadyPaused);
        }
        stream.status = STREAM_STATUS_PAUSED;
        stream.paused_at = now_unix;
    } else {
        if stream.status != STREAM_STATUS_PAUSED {
            return Err(EdgeEscrowError::NotPaused);
        }
        let delta = now_unix.saturating_sub(stream.paused_at).max(0) as u64;
        stream.total_paused_seconds = stream.total_paused_seconds.saturating_add(delta);
        stream.paused_at = 0;
        stream.status = STREAM_STATUS_ACTIVE;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// account & SPL helpers
// ---------------------------------------------------------------------------

pub fn derive_ata(owner: &Pubkey, token_program: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ATA_PROGRAM_ID,
    )
}

fn load_stream(program_id: &Pubkey, ai: &AccountInfo) -> Result<StreamAccount, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeEscrowError::BadEscrow.into());
    }
    let stream = StreamAccount::unpack(&ai.data.borrow())?;
    let (expected, bump) = stream_pda(program_id, &stream.sender, stream.stream_id);
    if ai.key != &expected || stream.stream_bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(stream)
}

fn write_stream(ai: &AccountInfo, stream: &StreamAccount) -> ProgramResult {
    stream.pack(&mut ai.data.borrow_mut())
}

fn check_native_stream_vault(
    program_id: &Pubkey,
    stream_key: &Pubkey,
    ai: &AccountInfo,
    stored_vault_bump: u8,
) -> Result<u8, ProgramError> {
    let (expected, bump) = stream_vault_pda(program_id, stream_key);
    if ai.key != &expected || stored_vault_bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(bump)
}

pub(crate) fn check_token_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &spl_token::ID {
        return Err(EdgeEscrowError::InvalidTokenProgram.into());
    }
    Ok(())
}

pub(crate) fn check_token_account(
    ai: &AccountInfo,
    mint: &Pubkey,
    owner: &Pubkey,
) -> Result<TokenAccount, ProgramError> {
    if ai.owner != &spl_token::ID {
        return Err(EdgeEscrowError::InvalidTokenAccount.into());
    }
    let acct = TokenAccount::unpack_from_slice(&ai.data.borrow())
        .map_err(|_| EdgeEscrowError::InvalidTokenAccount)?;
    if acct.mint != *mint || acct.owner != *owner {
        return Err(EdgeEscrowError::InvalidTokenAccount.into());
    }
    Ok(acct)
}

pub(crate) fn spl_transfer<'a>(
    token_program_ai: &AccountInfo<'a>,
    source: &AccountInfo<'a>,
    destination: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: Option<&[&[u8]]>,
) -> ProgramResult {
    check_token_program(token_program_ai)?;
    if amount == 0 {
        return Ok(());
    }
    let ix = token_ix::transfer(
        token_program_ai.key,
        source.key,
        destination.key,
        authority.key,
        &[],
        amount,
    )?;
    let infos = [
        source.clone(),
        destination.clone(),
        authority.clone(),
        token_program_ai.clone(),
    ];
    match signer_seeds {
        Some(seeds) => invoke_signed(&ix, &infos, &[seeds]),
        None => invoke(&ix, &infos),
    }
}

pub(crate) fn create_ata_idempotent<'a>(
    payer: &AccountInfo<'a>,
    ata: &AccountInfo<'a>,
    owner: &AccountInfo<'a>,
    mint: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    ata_program_ai: &AccountInfo<'a>,
) -> ProgramResult {
    if ata_program_ai.key != &ATA_PROGRAM_ID {
        return Err(EdgeEscrowError::InvalidTokenProgram.into());
    }
    let (expected_ata, _) = derive_ata(owner.key, token_program_ai.key, mint.key);
    if ata.key != &expected_ata {
        return Err(EdgeEscrowError::BadPda.into());
    }
    let ix = Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*payer.key, true),
            AccountMeta::new(*ata.key, false),
            AccountMeta::new_readonly(*owner.key, false),
            AccountMeta::new_readonly(*mint.key, false),
            AccountMeta::new_readonly(*system_program_ai.key, false),
            AccountMeta::new_readonly(*token_program_ai.key, false),
        ],
        data: vec![1u8], // AssociatedTokenAccountInstruction::CreateIdempotent
    };
    invoke(
        &ix,
        &[
            payer.clone(),
            ata.clone(),
            owner.clone(),
            mint.clone(),
            system_program_ai.clone(),
            token_program_ai.clone(),
            ata_program_ai.clone(),
        ],
    )
}

// ---------------------------------------------------------------------------
// 3 - CreateStream (EXACTLY 1 ML-DSA-44 signer!)
// ---------------------------------------------------------------------------

pub fn create_stream(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_create_stream(rest)?;
    let sender = account(accounts, 0)?;
    let recipient = account(accounts, 1)?;
    let mint_ai = account(accounts, 2)?;
    let stream_ai = account(accounts, 3)?;
    let vault_ai = account(accounts, 4)?;
    let system_program_ai = account(accounts, 5)?;

    if !sender.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let clock = Clock::get()?;
    let (start_time, cliff_time) = validate_create_stream_args(&args, clock.unix_timestamp)?;

    let stream_id_le = args.stream_id.to_le_bytes();
    let (stream_key, stream_bump) = stream_pda(program_id, sender.key, args.stream_id);
    if stream_ai.key != &stream_key {
        return Err(EdgeEscrowError::BadPda.into());
    }
    escrow_is_fresh(
        stream_ai.owner,
        stream_ai.lamports(),
        stream_ai.data_is_empty(),
        program_id,
    )?;

    let is_native = *mint_ai.key == Pubkey::default();
    let (vault_pda_key, vault_bump) = stream_vault_pda(program_id, &stream_key);

    validate_stream_recipient(recipient.key, &stream_key, &vault_pda_key)?;
    if !is_native && recipient.key == vault_ai.key {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }

    // Dust-safe PDA creation for StreamAccount.
    create_program_account(
        sender,
        stream_ai,
        system_program_ai,
        program_id,
        STREAM_SIZE,
        &[STREAM_SEED, sender.key.as_ref(), &stream_id_le, &[stream_bump]],
    )?;

    if is_native {
        if vault_ai.key != &vault_pda_key {
            return Err(EdgeEscrowError::BadPda.into());
        }
        if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
            return Err(EdgeEscrowError::BadPda.into());
        }
        // Seed vault with rent_min(0) + deposited_amount so even tiny streams
        // and arbitrary partial withdrawals remain rent-exempt on Agave 5.
        let rent_min = Rent::get()?.minimum_balance(0);
        let required = args
            .deposited_amount
            .checked_add(rent_min)
            .ok_or(EdgeEscrowError::MathOverflow)?;
        let current = vault_ai.lamports();
        if current < required {
            system_transfer(sender, vault_ai, system_program_ai, required - current, None)?;
        }
    } else {
        // SPL Token stream: validate mint, ensure vault ATA/token account owned by stream_pda.
        if mint_ai.owner != &spl_token::ID {
            return Err(EdgeEscrowError::InvalidTokenAccount.into());
        }
        let _mint = Mint::unpack_from_slice(&mint_ai.data.borrow())
            .map_err(|_| EdgeEscrowError::InvalidTokenAccount)?;

        let sender_ata_ai = account(accounts, 6)?;
        let token_program_ai = account(accounts, 7)?;
        check_token_program(token_program_ai)?;
        let sender_acct = check_token_account(sender_ata_ai, mint_ai.key, sender.key)?;
        if sender_acct.amount < args.deposited_amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }

        if vault_ai.owner != &spl_token::ID {
            if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
                return Err(EdgeEscrowError::BadPda.into());
            }
            let ata_program_ai = account(accounts, 8)?;
            create_ata_idempotent(
                sender,
                vault_ai,
                stream_ai,
                mint_ai,
                system_program_ai,
                token_program_ai,
                ata_program_ai,
            )?;
        }
        let vault_acct = check_token_account(vault_ai, mint_ai.key, &stream_key)?;
        if vault_acct.delegate != COption::None || vault_acct.close_authority != COption::None {
            return Err(EdgeEscrowError::InvalidTokenAccount.into());
        }

        spl_transfer(
            token_program_ai,
            sender_ata_ai,
            vault_ai,
            sender,
            args.deposited_amount,
            None,
        )?;
    }

    let stream = StreamAccount {
        sender: *sender.key,
        recipient: *recipient.key,
        mint: *mint_ai.key,
        stream_id: args.stream_id,
        created_at: clock.unix_timestamp,
        start_time,
        cliff_time,
        cliff_amount: args.cliff_amount,
        period_seconds: args.period_seconds,
        amount_per_period: args.amount_per_period,
        deposited_amount: args.deposited_amount,
        withdrawn_amount: 0,
        flags: args.flags,
        status: STREAM_STATUS_ACTIVE,
        paused_at: 0,
        total_paused_seconds: 0,
        name_len: args.name_len,
        name: args.name,
        stream_bump,
        vault_bump,
    };
    write_stream(stream_ai, &stream)?;

    solana_program::msg!(
        "PQ_STREAM_CREATE:{}:{}:{}:{}:{}",
        stream_ai.key,
        sender.key,
        recipient.key,
        mint_ai.key,
        args.deposited_amount
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 - WithdrawStream
// ---------------------------------------------------------------------------

pub fn withdraw_stream(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let requested_amount = parse_u64_arg(rest)?;

    let recipient = account(accounts, 0)?;
    let stream_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !recipient.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    if recipient.key != &stream.recipient {
        return Err(EdgeEscrowError::Unauthorized.into());
    }

    let clock = Clock::get()?;
    let amount = compute_withdraw_amount(&stream, requested_amount, clock.unix_timestamp)?;
    let new_withdrawn = stream
        .withdrawn_amount
        .checked_add(amount)
        .ok_or(EdgeEscrowError::MathOverflow)?;
    let completed = new_withdrawn == stream.deposited_amount;

    let stream_id_le = stream.stream_id.to_le_bytes();
    let stream_sender = stream.sender;
    let stream_bump = stream.stream_bump;

    stream.withdrawn_amount = new_withdrawn;
    if completed {
        stream.status = STREAM_STATUS_COMPLETED;
        stream.paused_at = 0;
    }
    write_stream(stream_ai, &stream)?;

    if stream.is_native() {
        let vault_bump =
            check_native_stream_vault(program_id, stream_ai.key, vault_ai, stream.vault_bump)?;
        if vault_ai.lamports() < amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        system_transfer(
            vault_ai,
            recipient,
            system_program_ai,
            amount,
            Some(&[STREAM_VAULT_SEED, stream_ai.key.as_ref(), &[vault_bump]]),
        )?;
        // Sweep leftover rent reserve back to sender when stream completes.
        if completed {
            if let Some(sender_refund_ai) = accounts.get(4) {
                if sender_refund_ai.key == &stream_sender && sender_refund_ai.is_writable {
                    let leftover = vault_ai.lamports();
                    if leftover > 0 {
                        system_transfer(
                            vault_ai,
                            sender_refund_ai,
                            system_program_ai,
                            leftover,
                            Some(&[STREAM_VAULT_SEED, stream_ai.key.as_ref(), &[vault_bump]]),
                        )?;
                    }
                }
            }
        }
    } else {
        let recipient_ata_ai = account(accounts, 4)?;
        let token_program_ai = account(accounts, 5)?;
        check_token_program(token_program_ai)?;
        let vault_acct = check_token_account(vault_ai, &stream.mint, stream_ai.key)?;
        if vault_acct.amount < amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        check_token_account(recipient_ata_ai, &stream.mint, &stream.recipient)?;
        spl_transfer(
            token_program_ai,
            vault_ai,
            recipient_ata_ai,
            stream_ai,
            amount,
            Some(&[STREAM_SEED, stream_sender.as_ref(), &stream_id_le, &[stream_bump]]),
        )?;
    }

    solana_program::msg!(
        "PQ_STREAM_WITHDRAW:{}:{}:{}:{}",
        stream_ai.key,
        recipient.key,
        amount,
        stream.status
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 5 - CancelStream
// ---------------------------------------------------------------------------

pub fn cancel_stream(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    require_empty_rest(rest)?;

    let authority = account(accounts, 0)?;
    let sender = account(accounts, 1)?;
    let recipient = account(accounts, 2)?;
    let stream_ai = account(accounts, 3)?;
    let vault_ai = account(accounts, 4)?;
    let system_program_ai = account(accounts, 5)?;

    require_system_program(system_program_ai)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    if sender.key != &stream.sender || recipient.key != &stream.recipient {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }

    let clock = Clock::get()?;
    let split = compute_cancel_split(&stream, authority.key, authority.is_signer, clock.unix_timestamp)?;

    let stream_id_le = stream.stream_id.to_le_bytes();
    let stream_sender = stream.sender;
    let stream_bump = stream.stream_bump;

    stream.status = STREAM_STATUS_CANCELLED;
    stream.withdrawn_amount = stream.withdrawn_amount.saturating_add(split.withdrawable);
    stream.paused_at = 0;
    write_stream(stream_ai, &stream)?;

    if stream.is_native() {
        let vault_bump =
            check_native_stream_vault(program_id, stream_ai.key, vault_ai, stream.vault_bump)?;
        let needed = split
            .withdrawable
            .checked_add(split.refund)
            .ok_or(EdgeEscrowError::MathOverflow)?;
        if vault_ai.lamports() < needed {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        if split.withdrawable > 0 {
            system_transfer(
                vault_ai,
                recipient,
                system_program_ai,
                split.withdrawable,
                Some(&[STREAM_VAULT_SEED, stream_ai.key.as_ref(), &[vault_bump]]),
            )?;
        }
        // Return full remaining balance (refund + rent reserve) to sender.
        let remaining_lamports = vault_ai.lamports();
        if remaining_lamports > 0 {
            system_transfer(
                vault_ai,
                sender,
                system_program_ai,
                remaining_lamports,
                Some(&[STREAM_VAULT_SEED, stream_ai.key.as_ref(), &[vault_bump]]),
            )?;
        }
    } else {
        let sender_ata_ai = account(accounts, 6)?;
        let recipient_ata_ai = account(accounts, 7)?;
        let token_program_ai = account(accounts, 8)?;
        check_token_program(token_program_ai)?;
        let vault_acct = check_token_account(vault_ai, &stream.mint, stream_ai.key)?;
        let needed = split
            .withdrawable
            .checked_add(split.refund)
            .ok_or(EdgeEscrowError::MathOverflow)?;
        if vault_acct.amount < needed {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        check_token_account(sender_ata_ai, &stream.mint, &stream.sender)?;
        check_token_account(recipient_ata_ai, &stream.mint, &stream.recipient)?;

        let seeds: &[&[u8]] =
            &[STREAM_SEED, stream_sender.as_ref(), &stream_id_le, &[stream_bump]];
        if split.withdrawable > 0 {
            spl_transfer(
                token_program_ai,
                vault_ai,
                recipient_ata_ai,
                stream_ai,
                split.withdrawable,
                Some(seeds),
            )?;
        }
        if split.refund > 0 {
            spl_transfer(
                token_program_ai,
                vault_ai,
                sender_ata_ai,
                stream_ai,
                split.refund,
                Some(seeds),
            )?;
        }
    }

    solana_program::msg!(
        "PQ_STREAM_CANCEL:{}:{}:{}:{}",
        stream_ai.key,
        authority.key,
        split.withdrawable,
        split.refund
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 6 - TransferStream
// ---------------------------------------------------------------------------

pub fn transfer_stream(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let new_recipient = parse_transfer_stream(rest)?;

    let authority = account(accounts, 0)?;
    let stream_ai = account(accounts, 1)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    let (vault_key, _) = stream_vault_pda(program_id, stream_ai.key);
    validate_transfer_stream(
        &stream,
        authority.key,
        authority.is_signer,
        &new_recipient,
        stream_ai.key,
        &vault_key,
    )?;

    let old_recipient = stream.recipient;
    stream.recipient = new_recipient;
    write_stream(stream_ai, &stream)?;

    solana_program::msg!(
        "PQ_STREAM_TRANSFER:{}:{}:{}:{}",
        stream_ai.key,
        authority.key,
        old_recipient,
        new_recipient
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 7 - TopupStream
// ---------------------------------------------------------------------------

pub fn topup_stream(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let topup_amount = parse_u64_arg(rest)?;

    let sender = account(accounts, 0)?;
    let stream_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    require_system_program(system_program_ai)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    let new_deposited = validate_topup_stream(&stream, sender.key, sender.is_signer, topup_amount)?;
    stream.deposited_amount = new_deposited;
    write_stream(stream_ai, &stream)?;

    if stream.is_native() {
        check_native_stream_vault(program_id, stream_ai.key, vault_ai, stream.vault_bump)?;
        system_transfer(sender, vault_ai, system_program_ai, topup_amount, None)?;
    } else {
        let sender_ata_ai = account(accounts, 4)?;
        let token_program_ai = account(accounts, 5)?;
        check_token_program(token_program_ai)?;
        let sender_acct = check_token_account(sender_ata_ai, &stream.mint, sender.key)?;
        if sender_acct.amount < topup_amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        check_token_account(vault_ai, &stream.mint, stream_ai.key)?;
        spl_transfer(
            token_program_ai,
            sender_ata_ai,
            vault_ai,
            sender,
            topup_amount,
            None,
        )?;
    }

    solana_program::msg!(
        "PQ_STREAM_TOPUP:{}:{}:{}:{}",
        stream_ai.key,
        sender.key,
        topup_amount,
        new_deposited
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 8 - TogglePauseStream
// ---------------------------------------------------------------------------

pub fn toggle_pause_stream(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let pause = parse_toggle_pause(rest)?;

    let sender = account(accounts, 0)?;
    let stream_ai = account(accounts, 1)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    let clock = Clock::get()?;
    apply_toggle_pause(&mut stream, sender.key, sender.is_signer, pause, clock.unix_timestamp)?;
    write_stream(stream_ai, &stream)?;

    solana_program::msg!(
        "PQ_STREAM_PAUSE:{}:{}:{}:{}",
        stream_ai.key,
        sender.key,
        if pause { 1 } else { 0 },
        stream.total_paused_seconds
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 9 - CrankWithdrawStream (permissionless auto-withdraw cranker)
// ---------------------------------------------------------------------------

pub fn crank_withdraw_stream(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    require_empty_rest(rest)?;

    let cranker = account(accounts, 0)?;
    let recipient = account(accounts, 1)?;
    let stream_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !cranker.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    if recipient.key != &stream.recipient {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }

    let clock = Clock::get()?;
    let split = compute_crank_split(&stream, cranker.key, clock.unix_timestamp)?;
    let new_withdrawn = stream
        .withdrawn_amount
        .checked_add(split.total_withdrawable)
        .ok_or(EdgeEscrowError::MathOverflow)?;
    let completed = new_withdrawn == stream.deposited_amount;

    let stream_id_le = stream.stream_id.to_le_bytes();
    let stream_sender = stream.sender;
    let stream_bump = stream.stream_bump;

    stream.withdrawn_amount = new_withdrawn;
    if completed {
        stream.status = STREAM_STATUS_COMPLETED;
        stream.paused_at = 0;
    }
    write_stream(stream_ai, &stream)?;

    if stream.is_native() {
        let vault_bump =
            check_native_stream_vault(program_id, stream_ai.key, vault_ai, stream.vault_bump)?;
        if vault_ai.lamports() < split.total_withdrawable {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        let seeds: &[&[u8]] = &[STREAM_VAULT_SEED, stream_ai.key.as_ref(), &[vault_bump]];
        if split.recipient_amount > 0 {
            system_transfer(
                vault_ai,
                recipient,
                system_program_ai,
                split.recipient_amount,
                Some(seeds),
            )?;
        }
        if split.crank_bounty > 0 {
            system_transfer(
                vault_ai,
                cranker,
                system_program_ai,
                split.crank_bounty,
                Some(seeds),
            )?;
        }
        // Sweep leftover rent reserve back to sender when stream completes.
        if completed {
            if let Some(sender_refund_ai) = accounts.get(5) {
                if sender_refund_ai.key == &stream_sender && sender_refund_ai.is_writable {
                    let leftover = vault_ai.lamports();
                    if leftover > 0 {
                        system_transfer(
                            vault_ai,
                            sender_refund_ai,
                            system_program_ai,
                            leftover,
                            Some(seeds),
                        )?;
                    }
                }
            }
        }
    } else {
        let recipient_ata_ai = account(accounts, 5)?;
        let token_program_ai = account(accounts, 6)?;
        check_token_program(token_program_ai)?;
        let vault_acct = check_token_account(vault_ai, &stream.mint, stream_ai.key)?;
        if vault_acct.amount < split.total_withdrawable {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        check_token_account(recipient_ata_ai, &stream.mint, &stream.recipient)?;
        spl_transfer(
            token_program_ai,
            vault_ai,
            recipient_ata_ai,
            stream_ai,
            split.total_withdrawable,
            Some(&[STREAM_SEED, stream_sender.as_ref(), &stream_id_le, &[stream_bump]]),
        )?;
    }

    solana_program::msg!(
        "PQ_STREAM_CRANKED:{}:{}:{}:{}",
        stream_ai.key,
        cranker.key,
        recipient.key,
        split.total_withdrawable
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 13 - UpdateStreamRate (1 ML-DSA-44 signer, monotonic snapshot)
// ---------------------------------------------------------------------------

pub fn update_stream_rate(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let (new_amount_per_period, new_period_seconds) = parse_update_stream_rate(rest)?;

    let sender = account(accounts, 0)?;
    let stream_ai = account(accounts, 1)?;

    let mut stream = load_stream(program_id, stream_ai)?;
    let clock = Clock::get()?;
    apply_update_stream_rate(
        &mut stream,
        sender.key,
        sender.is_signer,
        new_amount_per_period,
        new_period_seconds,
        clock.unix_timestamp,
    )?;
    write_stream(stream_ai, &stream)?;

    solana_program::msg!(
        "PQ_STREAM_RATE_UPDATED:{}:{}:{}",
        stream_ai.key,
        new_amount_per_period,
        new_period_seconds
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process_instruction;

    fn program_id() -> Pubkey {
        Pubkey::new_from_array([9u8; 32])
    }

    fn sender() -> Pubkey {
        Pubkey::new_from_array([11u8; 32])
    }

    fn recipient() -> Pubkey {
        Pubkey::new_from_array([22u8; 32])
    }

    fn stranger() -> Pubkey {
        Pubkey::new_from_array([33u8; 32])
    }

    fn new_recipient() -> Pubkey {
        Pubkey::new_from_array([44u8; 32])
    }

    fn sample_stream() -> StreamAccount {
        let mut name = [0u8; MAX_STREAM_NAME_LEN];
        let label = b"Core Team Vesting";
        name[..label.len()].copy_from_slice(label);
        StreamAccount {
            sender: sender(),
            recipient: recipient(),
            mint: Pubkey::default(),
            stream_id: 77,
            created_at: 1_000,
            start_time: 1_000,
            cliff_time: 1_100,
            cliff_amount: 200,
            period_seconds: 10,
            amount_per_period: 100,
            deposited_amount: 1_000,
            withdrawn_amount: 0,
            flags: ALL_STREAM_FLAGS,
            status: STREAM_STATUS_ACTIVE,
            paused_at: 0,
            total_paused_seconds: 0,
            name_len: label.len() as u8,
            name,
            stream_bump: 254,
            vault_bump: 253,
        }
    }

    fn encode_create(args: &CreateStreamArgs) -> Vec<u8> {
        let mut d = Vec::new();
        d.push(TAG_CREATE_STREAM);
        d.extend_from_slice(&args.stream_id.to_le_bytes());
        d.extend_from_slice(&args.start_time.to_le_bytes());
        d.extend_from_slice(&args.cliff_time.to_le_bytes());
        d.extend_from_slice(&args.cliff_amount.to_le_bytes());
        d.extend_from_slice(&args.period_seconds.to_le_bytes());
        d.extend_from_slice(&args.amount_per_period.to_le_bytes());
        d.extend_from_slice(&args.deposited_amount.to_le_bytes());
        d.push(args.flags);
        d.push(args.name_len);
        d.extend_from_slice(&args.name[..args.name_len as usize]);
        d
    }

    fn default_create_args() -> CreateStreamArgs {
        CreateStreamArgs {
            stream_id: 77,
            start_time: 1_000,
            cliff_time: 1_100,
            cliff_amount: 200,
            period_seconds: 10,
            amount_per_period: 100,
            deposited_amount: 1_000,
            flags: ALL_STREAM_FLAGS,
            name_len: 0,
            name: [0u8; MAX_STREAM_NAME_LEN],
        }
    }

    #[test]
    fn stream_account_size_is_261_and_offsets_exact() {
        assert_eq!(STREAM_SIZE, 261);
        let s = sample_stream();
        let mut buf = vec![0u8; STREAM_SIZE];
        s.pack(&mut buf).unwrap();

        assert_eq!(&buf[0..8], b"PQSTRM01");
        assert_eq!(&buf[8..40], &[11u8; 32]);
        assert_eq!(&buf[40..72], &[22u8; 32]);
        assert_eq!(&buf[72..104], &[0u8; 32]);
        assert_eq!(&buf[104..112], &77u64.to_le_bytes());
        assert_eq!(&buf[112..120], &1_000i64.to_le_bytes());
        assert_eq!(&buf[120..128], &1_000i64.to_le_bytes());
        assert_eq!(&buf[128..136], &1_100i64.to_le_bytes());
        assert_eq!(&buf[136..144], &200u64.to_le_bytes());
        assert_eq!(&buf[144..152], &10u64.to_le_bytes());
        assert_eq!(&buf[152..160], &100u64.to_le_bytes());
        assert_eq!(&buf[160..168], &1_000u64.to_le_bytes());
        assert_eq!(&buf[168..176], &0u64.to_le_bytes());
        assert_eq!(buf[176], ALL_STREAM_FLAGS);
        assert_eq!(buf[177], STREAM_STATUS_ACTIVE);
        assert_eq!(&buf[178..186], &0i64.to_le_bytes());
        assert_eq!(&buf[186..194], &0u64.to_le_bytes());
        assert_eq!(buf[194], 17);
        assert_eq!(&buf[195..212], b"Core Team Vesting");
        assert_eq!(&buf[212..259], &[0u8; 47]);
        assert_eq!(buf[259], 254);
        assert_eq!(buf[260], 253);

        let unpacked = StreamAccount::unpack(&buf).unwrap();
        assert_eq!(unpacked, s);
        assert_eq!(unpacked.name_bytes(), b"Core Team Vesting");
        assert!(unpacked.is_native());
    }

    #[test]
    fn stream_unpack_rejects_corrupt_fields() {
        let mut buf = vec![0u8; STREAM_SIZE];
        sample_stream().pack(&mut buf).unwrap();

        assert_eq!(
            StreamAccount::unpack(&buf[..STREAM_SIZE - 1]),
            Err(ProgramError::InvalidAccountData)
        );
        let mut bad = buf.clone();
        bad[0] = b'Z';
        assert_eq!(StreamAccount::unpack(&bad), Err(ProgramError::InvalidAccountData));

        assert_eq!(ALL_STREAM_FLAGS, 255);
        assert_eq!(FLAG_CAN_UPDATE_RATE, 128);
        let mut all_flags = buf.clone();
        all_flags[176] = 255;
        assert!(StreamAccount::unpack(&all_flags).is_ok());

        let mut bad_status = buf.clone();
        bad_status[177] = 4;
        assert_eq!(
            StreamAccount::unpack(&bad_status),
            Err(ProgramError::InvalidAccountData)
        );

        let mut bad_period = buf.clone();
        bad_period[144..152].copy_from_slice(&0u64.to_le_bytes());
        assert_eq!(
            StreamAccount::unpack(&bad_period),
            Err(ProgramError::InvalidAccountData)
        );

        let mut bad_name = buf.clone();
        bad_name[194] = 65;
        assert_eq!(
            StreamAccount::unpack(&bad_name),
            Err(ProgramError::InvalidAccountData)
        );
    }

    #[test]
    fn stream_pda_and_vault_pda_match_seeds() {
        let pid = program_id();
        let s = sender();
        let (sp, sb) = stream_pda(&pid, &s, 77);
        assert_eq!(
            (sp, sb),
            Pubkey::find_program_address(&[b"pq-stream", s.as_ref(), &77u64.to_le_bytes()], &pid)
        );
        let (vp, vb) = stream_vault_pda(&pid, &sp);
        assert_eq!(
            (vp, vb),
            Pubkey::find_program_address(&[b"pq-stream-vault", sp.as_ref()], &pid)
        );
        assert_ne!(sp, stream_pda(&pid, &s, 78).0);
        assert_ne!(vp, stream_vault_pda(&pid, &stream_pda(&pid, &s, 78).0).0);
    }

    #[test]
    fn parse_and_validate_create_stream() {
        let mut args = default_create_args();
        let label = b"Treasury Grant";
        args.name_len = label.len() as u8;
        args.name[..label.len()].copy_from_slice(label);
        let raw = encode_create(&args);
        assert_eq!(raw.len(), 1 + CREATE_STREAM_HEADER_LEN + label.len());
        assert_eq!(parse_create_stream(&raw[1..]).unwrap(), args);

        // Zero start & cliff normalize to `now`.
        let mut z = default_create_args();
        z.start_time = 0;
        z.cliff_time = 0;
        assert_eq!(validate_create_stream_args(&z, 5_000), Ok((5_000, 5_000)));

        // Non-zero start with zero cliff sets cliff = start.
        z.start_time = 2_000;
        z.cliff_time = 0;
        assert_eq!(validate_create_stream_args(&z, 5_000), Ok((2_000, 2_000)));

        // Reject cliff < start.
        z.cliff_time = 1_999;
        assert_eq!(
            validate_create_stream_args(&z, 5_000),
            Err(EdgeEscrowError::InvalidConditions)
        );

        // Reject zero deposit, period, amount_per_period.
        let mut bad = default_create_args();
        bad.deposited_amount = 0;
        assert_eq!(
            validate_create_stream_args(&bad, 0),
            Err(EdgeEscrowError::InvalidAmount)
        );
        bad = default_create_args();
        bad.period_seconds = 0;
        assert_eq!(
            validate_create_stream_args(&bad, 0),
            Err(EdgeEscrowError::InvalidConditions)
        );
        bad = default_create_args();
        bad.amount_per_period = 0;
        assert_eq!(
            validate_create_stream_args(&bad, 0),
            Err(EdgeEscrowError::InvalidConditions)
        );
        bad = default_create_args();
        bad.cliff_amount = 1_001;
        assert_eq!(
            validate_create_stream_args(&bad, 0),
            Err(EdgeEscrowError::InvalidAmount)
        );
        bad = default_create_args();
        bad.flags = 0x80; // FLAG_CAN_UPDATE_RATE is now valid
        assert_eq!(validate_create_stream_args(&bad, 0), Ok((1_000, 1_100)));
        // Reject invalid UTF-8 name.
        bad = default_create_args();
        bad.name_len = 2;
        bad.name[0] = 0xFF;
        bad.name[1] = 0xFE;
        assert_eq!(
            parse_create_stream(&encode_create(&bad)[1..]),
            Err(EdgeEscrowError::InvalidArgument.into())
        );
    }

    #[test]
    fn unlocked_amount_cliff_and_periodic_linear_schedule() {
        // start=1000, cliff=1100, cliff_amount=200, period=10, amount_per_period=100, deposited=1000
        let s = sample_stream();
        assert_eq!(s.unlocked_amount(0), 0);
        assert_eq!(s.unlocked_amount(1_000), 0); // past start, before cliff
        assert_eq!(s.unlocked_amount(1_099), 0); // 1s before cliff
        assert_eq!(s.unlocked_amount(1_100), 200); // exact cliff unlock
        assert_eq!(s.unlocked_amount(1_109), 200); // mid first period
        assert_eq!(s.unlocked_amount(1_110), 300); // 1 period elapsed
        assert_eq!(s.unlocked_amount(1_125), 400); // 2 periods elapsed
        assert_eq!(s.unlocked_amount(1_180), 1_000); // 8 periods: 200 + 800 = 1000
        assert_eq!(s.unlocked_amount(9_999), 1_000); // capped at deposited
    }

    #[test]
    fn unlocked_amount_overflow_safe_u128_math() {
        let mut s = sample_stream();
        s.start_time = 0;
        s.cliff_time = 0;
        s.cliff_amount = u64::MAX - 5;
        s.period_seconds = 1;
        s.amount_per_period = u64::MAX;
        s.deposited_amount = u64::MAX;
        assert_eq!(s.unlocked_amount(i64::MAX), u64::MAX);
    }

    #[test]
    fn pause_freezes_vesting_and_resume_shifts_elapsed() {
        let mut s = sample_stream();
        // Pause at 1120 -> 200 + 2*100 = 400 unlocked.
        apply_toggle_pause(&mut s, &sender(), true, true, 1_120).unwrap();
        assert_eq!(s.status, STREAM_STATUS_PAUSED);
        assert_eq!(s.paused_at, 1_120);
        assert_eq!(s.unlocked_amount(1_120), 400);
        assert_eq!(s.unlocked_amount(1_500), 400); // frozen while paused!
        assert_eq!(s.unlocked_amount(9_999), 400);

        // Double pause rejected.
        assert_eq!(
            apply_toggle_pause(&mut s, &sender(), true, true, 1_200),
            Err(EdgeEscrowError::AlreadyPaused)
        );
        // Unauthorized pause/resume rejected.
        assert_eq!(
            apply_toggle_pause(&mut s, &recipient(), true, false, 1_200),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            apply_toggle_pause(&mut s, &sender(), false, false, 1_200),
            Err(EdgeEscrowError::Unauthorized)
        );

        // Resume at 2120 (paused for 1000 seconds).
        apply_toggle_pause(&mut s, &sender(), true, false, 2_120).unwrap();
        assert_eq!(s.status, STREAM_STATUS_ACTIVE);
        assert_eq!(s.paused_at, 0);
        assert_eq!(s.total_paused_seconds, 1_000);
        assert_eq!(s.unlocked_amount(2_120), 400); // seamless continuity
        assert_eq!(s.unlocked_amount(2_130), 500); // +1 period after resume
        assert_eq!(s.unlocked_amount(2_180), 1_000); // completes 1000s later

        // Resume while already active rejected.
        assert_eq!(
            apply_toggle_pause(&mut s, &sender(), true, false, 2_130),
            Err(EdgeEscrowError::NotPaused)
        );

        // Non-pausable stream rejects toggle.
        s.flags &= !FLAG_PAUSABLE;
        assert_eq!(
            apply_toggle_pause(&mut s, &sender(), true, true, 2_140),
            Err(EdgeEscrowError::NotPausable)
        );
    }

    #[test]
    fn withdraw_validation_partial_and_full() {
        let mut s = sample_stream();
        // Before cliff: nothing withdrawable.
        assert_eq!(
            compute_withdraw_amount(&s, 0, 1_050),
            Err(EdgeEscrowError::NothingWithdrawable)
        );
        // At 1120: 400 unlocked. Partial 150 OK, 401 rejected, 0 = max (400).
        assert_eq!(compute_withdraw_amount(&s, 150, 1_120), Ok(150));
        assert_eq!(
            compute_withdraw_amount(&s, 401, 1_120),
            Err(EdgeEscrowError::AmountExceedsWithdrawable)
        );
        assert_eq!(compute_withdraw_amount(&s, 0, 1_120), Ok(400));

        // After withdrawing 150, max withdrawable is 250.
        s.withdrawn_amount = 150;
        assert_eq!(compute_withdraw_amount(&s, 0, 1_120), Ok(250));
        // Completed/cancelled streams reject withdraws.
        s.status = STREAM_STATUS_COMPLETED;
        assert_eq!(s.withdrawable_amount(9_999), 0);
        assert_eq!(
            compute_withdraw_amount(&s, 0, 9_999),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn cancel_split_math_and_authorization() {
        let mut s = sample_stream();
        s.withdrawn_amount = 100;
        // At 1130: unlocked = 200 + 3*100 = 500, withdrawable = 400, refund = 500.
        let split = compute_cancel_split(&s, &sender(), true, 1_130).unwrap();
        assert_eq!(split.unlocked, 500);
        assert_eq!(split.withdrawable, 400);
        assert_eq!(split.refund, 500);
        assert_eq!(
            split.withdrawable + split.refund,
            s.deposited_amount - s.withdrawn_amount
        );

        // Recipient can cancel if FLAG_CANCEL_RECIPIENT set.
        assert_eq!(compute_cancel_split(&s, &recipient(), true, 1_130), Ok(split));
        // Stranger rejected; unsigned rejected.
        assert_eq!(
            compute_cancel_split(&s, &stranger(), true, 1_130),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            compute_cancel_split(&s, &sender(), false, 1_130),
            Err(EdgeEscrowError::Unauthorized)
        );

        // Clear sender flag only: sender rejected, recipient still allowed.
        s.flags = FLAG_CANCEL_RECIPIENT;
        assert_eq!(
            compute_cancel_split(&s, &sender(), true, 1_130),
            Err(EdgeEscrowError::NotCancellable)
        );
        assert!(compute_cancel_split(&s, &recipient(), true, 1_130).is_ok());

        // Clear both: neither party can cancel.
        s.flags = 0;
        assert_eq!(
            compute_cancel_split(&s, &recipient(), true, 1_130),
            Err(EdgeEscrowError::NotCancellable)
        );

        // Cancelled stream rejects re-cancel.
        s.flags = ALL_STREAM_FLAGS;
        s.status = STREAM_STATUS_CANCELLED;
        assert_eq!(
            compute_cancel_split(&s, &sender(), true, 1_130),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn transfer_stream_authorization_and_off_curve_recipient() {
        let pid = program_id();
        let (sk, _) = stream_pda(&pid, &sender(), 77);
        let (vk, _) = stream_vault_pda(&pid, &sk);
        let mut s = sample_stream();

        // Off-curve PDA recipient (like a SIMD-0759 ML-DSA-44 address) is accepted!
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &sk.to_bytes().iter().map(|b| b ^ 0x55).collect::<Vec<_>>().try_into().map(Pubkey::new_from_array).unwrap(), &sk, &vk),
            Ok(())
        );
        // Reject default, self-transfer, stream_pda, vault_pda.
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &Pubkey::default(), &sk, &vk),
            Err(EdgeEscrowError::InvalidArgument)
        );
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &recipient(), &sk, &vk),
            Err(EdgeEscrowError::SelfTransfer)
        );
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &sk, &sk, &vk),
            Err(EdgeEscrowError::InvalidArgument)
        );
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &vk, &sk, &vk),
            Err(EdgeEscrowError::InvalidArgument)
        );
        // Stranger rejected; unsigned rejected.
        assert_eq!(
            validate_transfer_stream(&s, &stranger(), true, &new_recipient(), &sk, &vk),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            validate_transfer_stream(&s, &recipient(), false, &new_recipient(), &sk, &vk),
            Err(EdgeEscrowError::Unauthorized)
        );
        // Recipient-only flag blocks sender.
        s.flags = FLAG_TRANSFER_RECIPIENT;
        assert_eq!(
            validate_transfer_stream(&s, &sender(), true, &new_recipient(), &sk, &vk),
            Err(EdgeEscrowError::TransferNotAllowed)
        );
        assert_eq!(
            validate_transfer_stream(&s, &recipient(), true, &new_recipient(), &sk, &vk),
            Ok(())
        );
    }

    #[test]
    fn topup_stream_rules_and_overflow() {
        let mut s = sample_stream();
        assert_eq!(validate_topup_stream(&s, &sender(), true, 500), Ok(1_500));
        assert_eq!(
            validate_topup_stream(&s, &sender(), true, 0),
            Err(EdgeEscrowError::InvalidAmount)
        );
        assert_eq!(
            validate_topup_stream(&s, &recipient(), true, 500),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            validate_topup_stream(&s, &sender(), false, 500),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            validate_topup_stream(&s, &sender(), true, u64::MAX),
            Err(EdgeEscrowError::MathOverflow)
        );
        s.flags &= !FLAG_CAN_TOPUP;
        assert_eq!(
            validate_topup_stream(&s, &sender(), true, 100),
            Err(EdgeEscrowError::TopupNotAllowed)
        );
        s.flags = ALL_STREAM_FLAGS;
        s.status = STREAM_STATUS_CANCELLED;
        assert_eq!(
            validate_topup_stream(&s, &sender(), true, 100),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn dispatch_rejects_short_data_for_stream_tags() {
        let pid = program_id();
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CREATE_STREAM]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_WITHDRAW_STREAM, 0, 1]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CANCEL_STREAM, 99]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_TRANSFER_STREAM, 1, 2, 3]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_TOPUP_STREAM]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_TOGGLE_PAUSE_STREAM, 2]),
            Err(EdgeEscrowError::InvalidArgument.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CRANK_WITHDRAW_STREAM, 1]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_UPDATE_STREAM_RATE, 1, 2]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[16u8]),
            Err(ProgramError::InvalidInstructionData)
        );
    }

    #[test]
    fn update_stream_rate_monotonic_and_guards() {
        // start=1000, cliff=1100, cliff_amount=200, period=10, amount_per_period=100, deposited=1000
        let mut s = sample_stream();
        assert_eq!(s.unlocked_amount(1_125), 400);

        // Unauthorized / unsigned / zero rate / missing flag / settled guards.
        assert_eq!(
            apply_update_stream_rate(&mut s, &recipient(), true, 50, 20, 1_125),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            apply_update_stream_rate(&mut s, &sender(), false, 50, 20, 1_125),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            apply_update_stream_rate(&mut s, &sender(), true, 0, 20, 1_125),
            Err(EdgeEscrowError::InvalidConditions)
        );
        assert_eq!(
            apply_update_stream_rate(&mut s, &sender(), true, 50, 0, 1_125),
            Err(EdgeEscrowError::InvalidConditions)
        );
        s.flags &= !FLAG_CAN_UPDATE_RATE;
        assert_eq!(
            apply_update_stream_rate(&mut s, &sender(), true, 50, 20, 1_125),
            Err(EdgeEscrowError::RateUpdateNotAllowed)
        );
        s.flags |= FLAG_CAN_UPDATE_RATE;

        // Apply rate slowdown at 1125: 400 must remain permanently vested!
        let snap = apply_update_stream_rate(&mut s, &sender(), true, 50, 20, 1_125).unwrap();
        assert_eq!(snap, 400);
        assert_eq!(s.start_time, 1_125);
        assert_eq!(s.cliff_time, 1_125);
        assert_eq!(s.cliff_amount, 400);
        assert_eq!(s.amount_per_period, 50);
        assert_eq!(s.period_seconds, 20);
        assert_eq!(s.total_paused_seconds, 0);

        // Monotonic vesting after rate change.
        assert_eq!(s.unlocked_amount(1_125), 400);
        assert_eq!(s.unlocked_amount(1_144), 400);
        assert_eq!(s.unlocked_amount(1_145), 450);
        assert_eq!(s.unlocked_amount(1_165), 500);
        assert_eq!(s.unlocked_amount(1_365), 1_000);
        assert_eq!(s.unlocked_amount(9_999), 1_000);

        // Previously paused+resumed stream: total_paused_seconds reset so unlocked never drops!
        let mut paused_resumed = sample_stream();
        apply_toggle_pause(&mut paused_resumed, &sender(), true, true, 1_120).unwrap();
        apply_toggle_pause(&mut paused_resumed, &sender(), true, false, 2_120).unwrap();
        assert_eq!(paused_resumed.total_paused_seconds, 1_000);
        assert_eq!(paused_resumed.unlocked_amount(2_120), 400);
        let snap2 = apply_update_stream_rate(&mut paused_resumed, &sender(), true, 200, 10, 2_120).unwrap();
        assert_eq!(snap2, 400);
        assert_eq!(paused_resumed.total_paused_seconds, 0);
        assert_eq!(paused_resumed.unlocked_amount(2_120), 400);
        assert_eq!(paused_resumed.unlocked_amount(2_130), 600);
        assert_eq!(paused_resumed.unlocked_amount(2_150), 1_000);

        // Cancelled stream rejects update.
        s.status = STREAM_STATUS_CANCELLED;
        assert_eq!(
            apply_update_stream_rate(&mut s, &sender(), true, 50, 20, 1_200),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn crank_withdraw_bounty_and_flag_guards() {
        let mut s = sample_stream();
        // FLAG_AUTO_WITHDRAW is set via ALL_STREAM_FLAGS.
        assert!(s.has_flag(FLAG_AUTO_WITHDRAW));
        // Before cliff -> NothingWithdrawable.
        assert_eq!(
            compute_crank_split(&s, &stranger(), 1_050),
            Err(EdgeEscrowError::NothingWithdrawable)
        );
        // At 1120 -> 400 unlocked. Small withdrawable => floor(400 / 1000) == 0 bounty.
        let small = compute_crank_split(&s, &stranger(), 1_120).unwrap();
        assert_eq!(small.total_withdrawable, 400);
        assert_eq!(small.crank_bounty, 0);
        assert_eq!(small.recipient_amount, 400);

        // Large native stream: 0.1% bounty (50 PQSOL -> 0.05 PQSOL uncapped -> capped at 0.01 PQSOL).
        let mut large = sample_stream();
        large.deposited_amount = 100_000_000_000;
        large.cliff_amount = 50_000_000_000;
        let big = compute_crank_split(&large, &stranger(), 1_100).unwrap();
        assert_eq!(big.total_withdrawable, 50_000_000_000);
        assert_eq!(big.crank_bounty, MAX_CRANK_BOUNTY_LAMPORTS);
        assert_eq!(
            big.recipient_amount,
            50_000_000_000 - MAX_CRANK_BOUNTY_LAMPORTS
        );

        // Medium native stream: 5 PQSOL -> 0.005 PQSOL bounty (uncapped).
        let mut med = sample_stream();
        med.deposited_amount = 10_000_000_000;
        med.cliff_amount = 5_000_000_000;
        let mid = compute_crank_split(&med, &stranger(), 1_100).unwrap();
        assert_eq!(mid.crank_bounty, 5_000_000);
        assert_eq!(mid.recipient_amount, 4_995_000_000);

        // Self-crank (cranker == recipient) => 0 bounty.
        let self_crank = compute_crank_split(&large, &recipient(), 1_100).unwrap();
        assert_eq!(self_crank.crank_bounty, 0);
        assert_eq!(self_crank.recipient_amount, 50_000_000_000);

        // SPL stream => 0 bounty even for third-party cranker.
        large.mint = Pubkey::new_from_array([55u8; 32]);
        let spl = compute_crank_split(&large, &stranger(), 1_100).unwrap();
        assert_eq!(spl.crank_bounty, 0);
        assert_eq!(spl.recipient_amount, 50_000_000_000);

        // Without FLAG_AUTO_WITHDRAW => AutoWithdrawNotEnabled.
        s.flags &= !FLAG_AUTO_WITHDRAW;
        assert_eq!(
            compute_crank_split(&s, &stranger(), 1_120),
            Err(EdgeEscrowError::AutoWithdrawNotEnabled)
        );

        // Paused stream => AlreadyPaused.
        s.flags |= FLAG_AUTO_WITHDRAW;
        s.status = STREAM_STATUS_PAUSED;
        s.paused_at = 1_120;
        assert_eq!(
            compute_crank_split(&s, &stranger(), 1_200),
            Err(EdgeEscrowError::AlreadyPaused)
        );

        // Cancelled/Completed => AlreadySettled.
        s.status = STREAM_STATUS_CANCELLED;
        assert_eq!(
            compute_crank_split(&s, &stranger(), 1_200),
            Err(EdgeEscrowError::AlreadySettled)
        );
        s.status = STREAM_STATUS_COMPLETED;
        assert_eq!(
            compute_crank_split(&s, &stranger(), 1_200),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }
}
