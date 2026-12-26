#![allow(unexpected_cfgs)]

//! `edge-escrow`: Scheduled & Conditional `$EDGE` Payments for Edgenet L1.
//!
//! Instruction tags (see CONTRACT.md):
//!   0 CreateSchedule  [0, schedule_id:u64, amount_lamports:u64,
//!                      unlock_timestamp:i64, unlock_slot:u64,
//!                      min_recipient_balance:u64, cancellable:u8,
//!                      memo_len:u8, memo[memo_len]]
//!   1 ClaimSchedule   [1]
//!   2 CancelSchedule  [2]
//!
//! `EscrowVault` is a System-Program-owned PDA holding native lamports; the
//! program moves lamports out of it with `invoke_signed` using the vault seed.
//! Claiming is permissionless: any signer may crank a claim once all configured
//! conditions hold. Cancellation is restricted to the sender and only when the
//! escrow was created with `cancellable = 1`.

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

pub mod airdrop;
pub mod state;
pub mod streams;
pub use airdrop::{
    TAG_CLAIM_AIRDROP, TAG_CLAIM_VESTED_AIRDROP, TAG_CLAWBACK_AIRDROP, TAG_CREATE_AIRDROP,
    TAG_CREATE_VESTED_AIRDROP,
};
use state::{
    escrow_pda, vault_pda, EscrowAccount, ESCROW_SEED, ESCROW_SIZE, MAX_MEMO_LEN, STATUS_CANCELLED,
    STATUS_CLAIMED, STATUS_LOCKED, VAULT_SEED,
};
pub use streams::{
    TAG_CANCEL_STREAM, TAG_CRANK_WITHDRAW_STREAM, TAG_CREATE_STREAM, TAG_TOGGLE_PAUSE_STREAM,
    TAG_TOPUP_STREAM, TAG_TRANSFER_STREAM, TAG_UPDATE_STREAM_RATE, TAG_WITHDRAW_STREAM,
};

pub const TAG_CREATE_SCHEDULE: u8 = 0;
pub const TAG_CLAIM_SCHEDULE: u8 = 1;
pub const TAG_CANCEL_SCHEDULE: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum EdgeEscrowError {
    Unauthorized = 6200,
    BadPda = 6201,
    BadEscrow = 6202,
    AlreadySettled = 6203,
    NotCancellable = 6204,
    ConditionsNotMet = 6205,
    InsufficientVault = 6206,
    InvalidInstruction = 6207,
    InvalidAmount = 6208,
    InvalidConditions = 6209,
    InvalidArgument = 6210,
    AlreadyInitialized = 6211,
    TransferNotAllowed = 6212,
    TopupNotAllowed = 6213,
    NotPausable = 6214,
    AlreadyPaused = 6215,
    NotPaused = 6216,
    MathOverflow = 6217,
    InvalidTokenAccount = 6218,
    InvalidTokenProgram = 6219,
    NothingWithdrawable = 6220,
    AmountExceedsWithdrawable = 6221,
    SelfTransfer = 6222,
    AutoWithdrawNotEnabled = 6223,
    AirdropNotStarted = 6224,
    AirdropEnded = 6225,
    AirdropAlreadyClawedBack = 6226,
    AirdropClawbackTooEarly = 6227,
    InvalidMerkleProof = 6228,
    ProofTooLong = 6229,
    AirdropCapExceeded = 6230,
    AlreadyClaimed = 6231,
    RateUpdateNotAllowed = 6232,
}

impl From<EdgeEscrowError> for ProgramError {
    fn from(e: EdgeEscrowError) -> Self {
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
        TAG_CREATE_SCHEDULE => create_schedule(program_id, accounts, rest),
        TAG_CLAIM_SCHEDULE => claim_schedule(program_id, accounts, rest),
        TAG_CANCEL_SCHEDULE => cancel_schedule(program_id, accounts, rest),
        TAG_CREATE_STREAM => streams::create_stream(program_id, accounts, rest),
        TAG_WITHDRAW_STREAM => streams::withdraw_stream(program_id, accounts, rest),
        TAG_CANCEL_STREAM => streams::cancel_stream(program_id, accounts, rest),
        TAG_TRANSFER_STREAM => streams::transfer_stream(program_id, accounts, rest),
        TAG_TOPUP_STREAM => streams::topup_stream(program_id, accounts, rest),
        TAG_TOGGLE_PAUSE_STREAM => streams::toggle_pause_stream(program_id, accounts, rest),
        TAG_CRANK_WITHDRAW_STREAM => streams::crank_withdraw_stream(program_id, accounts, rest),
        TAG_CREATE_AIRDROP => airdrop::create_airdrop(program_id, accounts, rest),
        TAG_CLAIM_AIRDROP => airdrop::claim_airdrop(program_id, accounts, rest),
        TAG_CLAWBACK_AIRDROP => airdrop::clawback_airdrop(program_id, accounts, rest),
        TAG_UPDATE_STREAM_RATE => streams::update_stream_rate(program_id, accounts, rest),
        TAG_CREATE_VESTED_AIRDROP => airdrop::create_vested_airdrop(program_id, accounts, rest),
        TAG_CLAIM_VESTED_AIRDROP => airdrop::claim_vested_airdrop(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// instruction data parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

/// Fixed header length after the tag byte: schedule_id(8) + amount(8) +
/// unlock_timestamp(8) + unlock_slot(8) + min_recipient_balance(8) +
/// cancellable(1) + memo_len(1).
pub const CREATE_HEADER_LEN: usize = 42;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreateScheduleArgs {
    pub schedule_id: u64,
    pub amount_lamports: u64,
    pub unlock_timestamp: i64,
    pub unlock_slot: u64,
    pub min_recipient_balance: u64,
    pub cancellable: u8,
    pub memo_len: u8,
    pub memo: [u8; MAX_MEMO_LEN],
}

impl CreateScheduleArgs {
    pub fn memo_bytes(&self) -> &[u8] {
        &self.memo[..self.memo_len as usize]
    }
}

pub fn parse_create_schedule(d: &[u8]) -> Result<CreateScheduleArgs, ProgramError> {
    if d.len() < CREATE_HEADER_LEN {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let memo_len = d[41];
    if memo_len as usize > MAX_MEMO_LEN {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }
    if d.len() != CREATE_HEADER_LEN + memo_len as usize {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let memo_slice = &d[CREATE_HEADER_LEN..];
    if core::str::from_utf8(memo_slice).is_err() {
        return Err(EdgeEscrowError::InvalidArgument.into());
    }
    let mut memo = [0u8; MAX_MEMO_LEN];
    memo[..memo_slice.len()].copy_from_slice(memo_slice);
    Ok(CreateScheduleArgs {
        schedule_id: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        amount_lamports: u64::from_le_bytes(d[8..16].try_into().unwrap()),
        unlock_timestamp: i64::from_le_bytes(d[16..24].try_into().unwrap()),
        unlock_slot: u64::from_le_bytes(d[24..32].try_into().unwrap()),
        min_recipient_balance: u64::from_le_bytes(d[32..40].try_into().unwrap()),
        cancellable: d[40],
        memo_len,
        memo,
    })
}

// ---------------------------------------------------------------------------
// pure validation helpers (unit-tested)
// ---------------------------------------------------------------------------

/// Validates numeric schedule rules: positive amount, non-negative timestamp,
/// at least one active condition, cancellable flag in {0, 1}.
pub fn validate_create_args(args: &CreateScheduleArgs) -> Result<(), EdgeEscrowError> {
    if args.amount_lamports == 0 {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    if args.unlock_timestamp < 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.unlock_timestamp == 0 && args.unlock_slot == 0 && args.min_recipient_balance == 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.cancellable > 1 {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    if args.memo_len as usize > MAX_MEMO_LEN {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    Ok(())
}

/// Every configured condition must hold. A zero field means "not configured".
pub fn validate_claim_conditions(
    escrow: &EscrowAccount,
    unix_timestamp: i64,
    slot: u64,
    recipient_lamports: u64,
) -> Result<(), EdgeEscrowError> {
    if escrow.unlock_timestamp > 0 && unix_timestamp < escrow.unlock_timestamp {
        return Err(EdgeEscrowError::ConditionsNotMet);
    }
    if escrow.unlock_slot > 0 && slot < escrow.unlock_slot {
        return Err(EdgeEscrowError::ConditionsNotMet);
    }
    if escrow.min_recipient_balance > 0 && recipient_lamports < escrow.min_recipient_balance {
        return Err(EdgeEscrowError::ConditionsNotMet);
    }
    Ok(())
}

/// A claim is only valid on a locked escrow whose recipient matches.
pub fn validate_claim_target(
    escrow: &EscrowAccount,
    recipient: &Pubkey,
) -> Result<(), EdgeEscrowError> {
    if !escrow.is_locked() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if &escrow.recipient != recipient {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    Ok(())
}

/// Cancellation requires a locked, cancellable escrow signed by its sender.
pub fn validate_cancel(
    escrow: &EscrowAccount,
    sender: &Pubkey,
    sender_signed: bool,
) -> Result<(), EdgeEscrowError> {
    if !sender_signed {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if !escrow.is_locked() {
        return Err(EdgeEscrowError::AlreadySettled);
    }
    if !escrow.is_cancellable() {
        return Err(EdgeEscrowError::NotCancellable);
    }
    if &escrow.sender != sender {
        return Err(EdgeEscrowError::Unauthorized);
    }
    Ok(())
}

/// An escrow PDA is fresh when it is System-owned with empty data. A
/// pre-funded (dust) System account is still fresh; the dust-safe initializer
/// tops it up to rent before allocating. A program-owned or non-empty account
/// means the schedule exists.
pub fn escrow_is_fresh(
    owner: &Pubkey,
    _lamports: u64,
    data_is_empty: bool,
    _program_id: &Pubkey,
) -> Result<(), EdgeEscrowError> {
    if owner != &system_program::ID || !data_is_empty {
        return Err(EdgeEscrowError::AlreadyInitialized);
    }
    Ok(())
}

/// Rejects a default or vault-key recipient at schedule creation.
pub fn validate_create_recipient(
    recipient: &Pubkey,
    vault: &Pubkey,
) -> Result<(), EdgeEscrowError> {
    if recipient == &Pubkey::default() || recipient == vault {
        return Err(EdgeEscrowError::InvalidArgument);
    }
    Ok(())
}

/// Computes how many lamports `create_schedule` must transfer into `vault_ai`
/// so the vault is always rent-exempt (`rent_min(0) + amount_lamports`),
/// accounting for any pre-existing dust lamports.
pub fn create_vault_topup_lamports(
    amount_lamports: u64,
    rent_min: u64,
    current_lamports: u64,
) -> Result<u64, EdgeEscrowError> {
    let required = amount_lamports
        .checked_add(rent_min)
        .ok_or(EdgeEscrowError::MathOverflow)?;
    Ok(required.saturating_sub(current_lamports))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScheduleClaimSweep {
    pub recipient_amount: u64,
    pub excess_amount: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExcessTarget {
    SenderRefund,
    Caller,
    Recipient,
}

/// Splits the entire `vault_ai` balance on `claim_schedule` so the vault
/// always drains to exactly `0` lamports (preventing dust griefing /
/// `InsufficientFundsForRent` on Agave 5).
pub fn compute_claim_sweep(
    vault_lamports: u64,
    escrow_amount: u64,
) -> Result<ScheduleClaimSweep, EdgeEscrowError> {
    if vault_lamports < escrow_amount {
        return Err(EdgeEscrowError::InsufficientVault);
    }
    Ok(ScheduleClaimSweep {
        recipient_amount: escrow_amount,
        excess_amount: vault_lamports - escrow_amount,
    })
}

/// Chooses the refund destination for `rent_min(0) + dust` on `claim_schedule`
/// without breaking the existing 5-account layout.
pub fn pick_claim_excess_target(
    has_writable_sender_refund: bool,
    caller_is_writable: bool,
) -> ExcessTarget {
    if has_writable_sender_refund {
        ExcessTarget::SenderRefund
    } else if caller_is_writable {
        ExcessTarget::Caller
    } else {
        ExcessTarget::Recipient
    }
}

/// Sweeps 100% of `vault_ai` on `cancel_schedule` so the vault lands at
/// exactly `0` lamports and dust cannot freeze cancellation.
pub fn compute_cancel_sweep(
    vault_lamports: u64,
    escrow_amount: u64,
) -> Result<u64, EdgeEscrowError> {
    if vault_lamports < escrow_amount {
        return Err(EdgeEscrowError::InsufficientVault);
    }
    Ok(vault_lamports)
}

// ---------------------------------------------------------------------------
// account helpers
// ---------------------------------------------------------------------------

pub(crate) fn account<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    i: usize,
) -> Result<&'a AccountInfo<'info>, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

pub(crate) fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(())
}

pub(crate) fn require_empty_rest(rest: &[u8]) -> ProgramResult {
    if !rest.is_empty() {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    Ok(())
}

/// Loads an escrow account, verifying Program ownership, discriminator and
/// canonical PDA derivation from the stored `(sender, schedule_id)`.
fn load_escrow(
    program_id: &Pubkey,
    ai: &AccountInfo,
) -> Result<EscrowAccount, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeEscrowError::BadEscrow.into());
    }
    let escrow = EscrowAccount::unpack(&ai.data.borrow())?;
    let (expected, bump) = escrow_pda(program_id, &escrow.sender, escrow.schedule_id);
    if ai.key != &expected || escrow.escrow_bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(escrow)
}

fn write_escrow(ai: &AccountInfo, escrow: &EscrowAccount) -> ProgramResult {
    escrow.pack(&mut ai.data.borrow_mut())
}

/// Re-derives the canonical vault PDA and checks the stored bump,
/// System-Program ownership and empty data.
fn check_vault(
    program_id: &Pubkey,
    escrow_key: &Pubkey,
    ai: &AccountInfo,
    stored_vault_bump: u8,
) -> Result<u8, ProgramError> {
    let (expected, bump) = vault_pda(program_id, escrow_key);
    if ai.key != &expected || stored_vault_bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(bump)
}

/// Dust-safe PDA initialization: top up any pre-funded lamports to rent, then
/// allocate and assign with the PDA signer seeds. Unlike `create_account`, this
/// tolerates a third party pre-funding the PDA with 1 lamport.
pub(crate) fn create_program_account<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    let rent_min = Rent::get()?.minimum_balance(space);
    let current = target.lamports();
    if current < rent_min {
        system_transfer(
            payer,
            target,
            system_program_ai,
            rent_min - current,
            None,
        )?;
    }
    let allocate_ix = system_instruction::allocate(target.key, space as u64);
    invoke_signed(
        &allocate_ix,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    let assign_ix = system_instruction::assign(target.key, program_id);
    invoke_signed(
        &assign_ix,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

pub(crate) fn system_transfer<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: Option<&[&[u8]]>,
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(from.key, to.key, amount);
    let infos = [from.clone(), to.clone(), system_program_ai.clone()];
    match signer_seeds {
        Some(seeds) => invoke_signed(&ix, &infos, &[seeds]),
        None => invoke(&ix, &infos),
    }
}

// ---------------------------------------------------------------------------
// 0 - CreateSchedule
// ---------------------------------------------------------------------------

fn create_schedule(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_create_schedule(rest)?;
    validate_create_args(&args)?;

    let sender = account(accounts, 0)?;
    let recipient = account(accounts, 1)?;
    let escrow_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !sender.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let schedule_id_le = args.schedule_id.to_le_bytes();
    let (escrow_key, escrow_bump) = escrow_pda(program_id, sender.key, args.schedule_id);
    if escrow_ai.key != &escrow_key {
        return Err(EdgeEscrowError::BadPda.into());
    }
    escrow_is_fresh(
        escrow_ai.owner,
        escrow_ai.lamports(),
        escrow_ai.data_is_empty(),
        program_id,
    )?;

    let (vault_key, vault_bump) = vault_pda(program_id, &escrow_key);
    if vault_ai.key != &vault_key {
        return Err(EdgeEscrowError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeEscrowError::BadPda.into());
    }
    validate_create_recipient(recipient.key, &vault_key)?;

    create_program_account(
        sender,
        escrow_ai,
        system_program_ai,
        program_id,
        ESCROW_SIZE,
        &[ESCROW_SEED, sender.key.as_ref(), &schedule_id_le, &[escrow_bump]],
    )?;

    // Keep vault rent-exempt even for tiny schedules (< rent_min(0)) so Agave 5
    // accepts creation and dust cannot trap funds.
    let rent_min = Rent::get()?.minimum_balance(0);
    let topup = create_vault_topup_lamports(args.amount_lamports, rent_min, vault_ai.lamports())?;
    if topup > 0 {
        system_transfer(sender, vault_ai, system_program_ai, topup, None)?;
    }

    let clock = Clock::get()?;
    let escrow = EscrowAccount {
        sender: *sender.key,
        recipient: *recipient.key,
        schedule_id: args.schedule_id,
        amount_lamports: args.amount_lamports,
        unlock_timestamp: args.unlock_timestamp,
        unlock_slot: args.unlock_slot,
        min_recipient_balance: args.min_recipient_balance,
        created_slot: clock.slot,
        settled_slot: 0,
        status: STATUS_LOCKED,
        cancellable: args.cancellable,
        escrow_bump,
        vault_bump,
        memo_len: args.memo_len,
        memo: args.memo,
    };
    write_escrow(escrow_ai, &escrow)?;

    solana_program::msg!(
        "EDGE_SCHEDULE_CREATE:{}:{}:{}:{}",
        escrow_ai.key,
        sender.key,
        recipient.key,
        args.amount_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 1 - ClaimSchedule
// ---------------------------------------------------------------------------

fn claim_schedule(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    require_empty_rest(rest)?;

    let caller = account(accounts, 0)?;
    let recipient = account(accounts, 1)?;
    let escrow_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !caller.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut escrow = load_escrow(program_id, escrow_ai)?;
    validate_claim_target(&escrow, recipient.key)?;

    let vault_bump = check_vault(program_id, escrow_ai.key, vault_ai, escrow.vault_bump)?;
    let vault_lamports = vault_ai.lamports();
    let sweep = compute_claim_sweep(vault_lamports, escrow.amount_lamports)?;

    let clock = Clock::get()?;
    validate_claim_conditions(
        &escrow,
        clock.unix_timestamp,
        clock.slot,
        recipient.lamports(),
    )?;

    let escrow_sender = escrow.sender;
    escrow.status = STATUS_CLAIMED;
    escrow.settled_slot = clock.slot;
    write_escrow(escrow_ai, &escrow)?;

    let vault_seeds: &[&[u8]] = &[VAULT_SEED, escrow_ai.key.as_ref(), &[vault_bump]];
    let sender_refund_opt = accounts
        .get(5)
        .filter(|ai| ai.key == &escrow_sender && ai.is_writable);
    let excess_ai = match pick_claim_excess_target(sender_refund_opt.is_some(), caller.is_writable) {
        ExcessTarget::SenderRefund => sender_refund_opt.unwrap(),
        ExcessTarget::Caller => caller,
        ExcessTarget::Recipient => recipient,
    };

    // Always drain vault_ai to exactly 0 lamports so rent reserve or griefer dust
    // can never trigger InsufficientFundsForRent.
    if excess_ai.key == recipient.key {
        system_transfer(
            vault_ai,
            recipient,
            system_program_ai,
            vault_lamports,
            Some(vault_seeds),
        )?;
    } else {
        system_transfer(
            vault_ai,
            recipient,
            system_program_ai,
            sweep.recipient_amount,
            Some(vault_seeds),
        )?;
        if sweep.excess_amount > 0 {
            system_transfer(
                vault_ai,
                excess_ai,
                system_program_ai,
                sweep.excess_amount,
                Some(vault_seeds),
            )?;
        }
    }

    solana_program::msg!(
        "EDGE_SCHEDULE_CLAIM:{}:{}:{}",
        escrow_ai.key,
        recipient.key,
        escrow.amount_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 - CancelSchedule
// ---------------------------------------------------------------------------

fn cancel_schedule(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    require_empty_rest(rest)?;

    let sender = account(accounts, 0)?;
    let escrow_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    require_system_program(system_program_ai)?;

    let mut escrow = load_escrow(program_id, escrow_ai)?;
    validate_cancel(&escrow, sender.key, sender.is_signer)?;

    let vault_bump = check_vault(program_id, escrow_ai.key, vault_ai, escrow.vault_bump)?;
    let refund_amount = compute_cancel_sweep(vault_ai.lamports(), escrow.amount_lamports)?;

    let clock = Clock::get()?;
    escrow.status = STATUS_CANCELLED;
    escrow.settled_slot = clock.slot;
    write_escrow(escrow_ai, &escrow)?;

    // Sweep 100% of vault balance (principal + rent reserve + any dust) so
    // vault_ai lands at exactly 0 lamports.
    system_transfer(
        vault_ai,
        sender,
        system_program_ai,
        refund_amount,
        Some(&[VAULT_SEED, escrow_ai.key.as_ref(), &[vault_bump]]),
    )?;

    solana_program::msg!(
        "EDGE_SCHEDULE_CANCEL:{}:{}:{}",
        escrow_ai.key,
        sender.key,
        escrow.amount_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use state::ESCROW_SIZE;

    fn program_id() -> Pubkey {
        Pubkey::new_from_array([7u8; 32])
    }

    fn sender() -> Pubkey {
        Pubkey::new_from_array([1u8; 32])
    }

    fn recipient() -> Pubkey {
        Pubkey::new_from_array([2u8; 32])
    }

    fn sample_escrow() -> EscrowAccount {
        let mut memo = [0u8; MAX_MEMO_LEN];
        memo[..5].copy_from_slice(b"hello");
        EscrowAccount {
            sender: sender(),
            recipient: recipient(),
            schedule_id: 42,
            amount_lamports: 5_000_000,
            unlock_timestamp: 1_700_000_000,
            unlock_slot: 1_000,
            min_recipient_balance: 100_000,
            created_slot: 123,
            settled_slot: 0,
            status: STATUS_LOCKED,
            cancellable: 1,
            escrow_bump: 255,
            vault_bump: 254,
            memo_len: 5,
            memo,
        }
    }

    fn create_data(args: &CreateScheduleArgs) -> Vec<u8> {
        let mut d = Vec::new();
        d.push(TAG_CREATE_SCHEDULE);
        d.extend_from_slice(&args.schedule_id.to_le_bytes());
        d.extend_from_slice(&args.amount_lamports.to_le_bytes());
        d.extend_from_slice(&args.unlock_timestamp.to_le_bytes());
        d.extend_from_slice(&args.unlock_slot.to_le_bytes());
        d.extend_from_slice(&args.min_recipient_balance.to_le_bytes());
        d.push(args.cancellable);
        d.push(args.memo_len);
        d.extend_from_slice(&args.memo[..args.memo_len as usize]);
        d
    }

    fn default_args() -> CreateScheduleArgs {
        CreateScheduleArgs {
            schedule_id: 9,
            amount_lamports: 1_000_000,
            unlock_timestamp: 1_700_000_000,
            unlock_slot: 500,
            min_recipient_balance: 10_000,
            cancellable: 1,
            memo_len: 0,
            memo: [0u8; MAX_MEMO_LEN],
        }
    }

    #[test]
    fn escrow_size_is_188_and_offsets_exact() {
        assert_eq!(ESCROW_SIZE, 188);
        let escrow = sample_escrow();
        let mut buf = vec![0u8; ESCROW_SIZE];
        escrow.pack(&mut buf).unwrap();

        assert_eq!(&buf[0..8], b"EDGESC01");
        assert_eq!(&buf[8..40], &[1u8; 32]);
        assert_eq!(&buf[40..72], &[2u8; 32]);
        assert_eq!(&buf[72..80], &42u64.to_le_bytes());
        assert_eq!(&buf[80..88], &5_000_000u64.to_le_bytes());
        assert_eq!(&buf[88..96], &1_700_000_000i64.to_le_bytes());
        assert_eq!(&buf[96..104], &1_000u64.to_le_bytes());
        assert_eq!(&buf[104..112], &100_000u64.to_le_bytes());
        assert_eq!(&buf[112..120], &123u64.to_le_bytes());
        assert_eq!(&buf[120..128], &0u64.to_le_bytes());
        assert_eq!(buf[128], 0);
        assert_eq!(buf[129], 1);
        assert_eq!(buf[130], 255);
        assert_eq!(buf[131], 254);
        assert_eq!(buf[132], 5);
        assert_eq!(&buf[133..138], b"hello");
        assert_eq!(&buf[138..188], &[0u8; 50]);

        let back = EscrowAccount::unpack(&buf).unwrap();
        assert_eq!(back, escrow);
        assert_eq!(back.memo_bytes(), b"hello");
    }

    #[test]
    fn unpack_rejects_bad_length_discriminator_and_memo_len() {
        assert_eq!(
            EscrowAccount::unpack(&[0u8; ESCROW_SIZE - 1]),
            Err(ProgramError::InvalidAccountData)
        );
        let mut bad = vec![0u8; ESCROW_SIZE];
        sample_escrow().pack(&mut bad).unwrap();
        bad[0] = b'X';
        assert_eq!(
            EscrowAccount::unpack(&bad),
            Err(ProgramError::InvalidAccountData)
        );

        let mut bad_memo = vec![0u8; ESCROW_SIZE];
        sample_escrow().pack(&mut bad_memo).unwrap();
        bad_memo[132] = 56;
        assert_eq!(
            EscrowAccount::unpack(&bad_memo),
            Err(ProgramError::InvalidAccountData)
        );
        bad_memo[132] = 55;
        assert!(EscrowAccount::unpack(&bad_memo).is_ok());
    }

    #[test]
    fn pack_rejects_small_buffer_and_bad_memo_len() {
        let mut small = vec![0u8; ESCROW_SIZE - 1];
        assert_eq!(
            sample_escrow().pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
        let mut bad = sample_escrow();
        bad.memo_len = 56;
        let mut buf = vec![0u8; ESCROW_SIZE];
        assert_eq!(bad.pack(&mut buf), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn pda_derivations_match_find_program_address() {
        let pid = program_id();
        let s = sender();
        let schedule_id = 42u64;

        let (esc, esc_bump) = escrow_pda(&pid, &s, schedule_id);
        assert_eq!(
            (esc, esc_bump),
            Pubkey::find_program_address(&[b"escrow", s.as_ref(), &schedule_id.to_le_bytes()], &pid)
        );

        let (vault, vault_bump) = vault_pda(&pid, &esc);
        assert_eq!(
            (vault, vault_bump),
            Pubkey::find_program_address(&[b"escrow-vault", esc.as_ref()], &pid)
        );

        // Different schedule ids and senders derive different escrows.
        assert_ne!(esc, escrow_pda(&pid, &s, 43).0);
        assert_ne!(esc, escrow_pda(&pid, &recipient(), schedule_id).0);
        // Different programs derive different escrows.
        assert_ne!(esc, escrow_pda(&Pubkey::new_from_array([8u8; 32]), &s, schedule_id).0);
        // Vault depends on the escrow key.
        assert_ne!(vault, vault_pda(&pid, &escrow_pda(&pid, &s, 43).0).0);
    }

    #[test]
    fn parse_create_schedule_exact_layout() {
        let mut args = default_args();
        args.memo_len = 4;
        args.memo[..4].copy_from_slice(b"memo");
        let data = create_data(&args);
        // 1 tag + 42 header + 4 memo bytes.
        assert_eq!(data.len(), 47);
        let parsed = parse_create_schedule(&data[1..]).unwrap();
        assert_eq!(parsed, args);
        assert_eq!(parsed.memo_bytes(), b"memo");

        // Empty memo is 43 bytes total.
        let no_memo = create_data(&CreateScheduleArgs {
            memo_len: 0,
            ..default_args()
        });
        assert_eq!(no_memo.len(), 43);
        assert_eq!(parse_create_schedule(&no_memo[1..]).unwrap().memo_len, 0);

        // Max memo is 43 + 55 = 98 bytes total.
        let mut max_args = default_args();
        max_args.memo_len = 55;
        max_args.memo = [b'a'; 55];
        let max_data = create_data(&max_args);
        assert_eq!(max_data.len(), 98);
        assert_eq!(parse_create_schedule(&max_data[1..]).unwrap(), max_args);
    }

    #[test]
    fn parse_create_schedule_rejects_bad_framing_and_memo() {
        let args = default_args();
        let data = create_data(&args);
        let rest = &data[1..];

        // Truncated header.
        assert_eq!(
            parse_create_schedule(&rest[..41]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        // Extra trailing byte (memo_len = 0).
        let mut extra = rest.to_vec();
        extra.push(0);
        assert_eq!(
            parse_create_schedule(&extra),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        // memo_len claims more bytes than present.
        let mut short = rest.to_vec();
        short[41] = 3;
        assert_eq!(
            parse_create_schedule(&short),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        // memo_len above 55.
        let mut too_long = rest.to_vec();
        too_long[41] = 56;
        assert_eq!(
            parse_create_schedule(&too_long),
            Err(EdgeEscrowError::InvalidArgument.into())
        );
        // Invalid UTF-8 memo.
        let mut bad_utf8 = default_args();
        bad_utf8.memo_len = 2;
        bad_utf8.memo[0] = 0xFF;
        bad_utf8.memo[1] = 0xFE;
        let bad = create_data(&bad_utf8);
        assert_eq!(
            parse_create_schedule(&bad[1..]),
            Err(EdgeEscrowError::InvalidArgument.into())
        );
    }

    #[test]
    fn validate_create_args_rules() {
        assert_eq!(validate_create_args(&default_args()), Ok(()));

        // Zero amount.
        let mut a = default_args();
        a.amount_lamports = 0;
        assert_eq!(validate_create_args(&a), Err(EdgeEscrowError::InvalidAmount));

        // Negative timestamp.
        let mut a = default_args();
        a.unlock_timestamp = -1;
        assert_eq!(
            validate_create_args(&a),
            Err(EdgeEscrowError::InvalidConditions)
        );

        // No active condition.
        let mut a = default_args();
        a.unlock_timestamp = 0;
        a.unlock_slot = 0;
        a.min_recipient_balance = 0;
        assert_eq!(
            validate_create_args(&a),
            Err(EdgeEscrowError::InvalidConditions)
        );

        // Any single condition is enough.
        for field in 0..3 {
            let mut a = default_args();
            a.unlock_timestamp = 0;
            a.unlock_slot = 0;
            a.min_recipient_balance = 0;
            match field {
                0 => a.unlock_timestamp = 1,
                1 => a.unlock_slot = 1,
                _ => a.min_recipient_balance = 1,
            }
            assert_eq!(validate_create_args(&a), Ok(()));
        }

        // cancellable must be 0 or 1.
        let mut a = default_args();
        a.cancellable = 2;
        assert_eq!(
            validate_create_args(&a),
            Err(EdgeEscrowError::InvalidArgument)
        );
        a.cancellable = 0;
        assert_eq!(validate_create_args(&a), Ok(()));
    }

    #[test]
    fn claim_conditions_timestamp_only() {
        let mut e = sample_escrow();
        e.unlock_timestamp = 1_700_000_000;
        e.unlock_slot = 0;
        e.min_recipient_balance = 0;
        // Before, at, after.
        assert_eq!(
            validate_claim_conditions(&e, 1_699_999_999, 0, 0),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        assert_eq!(validate_claim_conditions(&e, 1_700_000_000, 0, 0), Ok(()));
        assert_eq!(validate_claim_conditions(&e, 1_700_000_001, 0, 0), Ok(()));
    }

    #[test]
    fn claim_conditions_slot_only() {
        let mut e = sample_escrow();
        e.unlock_timestamp = 0;
        e.unlock_slot = 1_000;
        e.min_recipient_balance = 0;
        assert_eq!(
            validate_claim_conditions(&e, 0, 999, 0),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        assert_eq!(validate_claim_conditions(&e, 0, 1_000, 0), Ok(()));
        assert_eq!(validate_claim_conditions(&e, 0, 1_001, 0), Ok(()));
    }

    #[test]
    fn claim_conditions_balance_only() {
        let mut e = sample_escrow();
        e.unlock_timestamp = 0;
        e.unlock_slot = 0;
        e.min_recipient_balance = 100_000;
        assert_eq!(
            validate_claim_conditions(&e, 0, 0, 99_999),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        assert_eq!(validate_claim_conditions(&e, 0, 0, 100_000), Ok(()));
        assert_eq!(validate_claim_conditions(&e, 0, 0, 100_001), Ok(()));
    }

    #[test]
    fn claim_conditions_combined_require_all() {
        let e = sample_escrow(); // all three active
        let (ts, slot, bal) = (1_700_000_000i64, 1_000u64, 100_000u64);
        assert_eq!(validate_claim_conditions(&e, ts, slot, bal), Ok(()));
        // Each failing individually rejects.
        assert_eq!(
            validate_claim_conditions(&e, ts - 1, slot, bal),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        assert_eq!(
            validate_claim_conditions(&e, ts, slot - 1, bal),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        assert_eq!(
            validate_claim_conditions(&e, ts, slot, bal - 1),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
        // A later timestamp/slot/balance cannot compensate a failed one.
        assert_eq!(
            validate_claim_conditions(&e, ts - 1, u64::MAX, u64::MAX),
            Err(EdgeEscrowError::ConditionsNotMet)
        );
    }

    #[test]
    fn claim_target_requires_locked_and_matching_recipient() {
        let e = sample_escrow();
        assert_eq!(validate_claim_target(&e, &recipient()), Ok(()));
        assert_eq!(
            validate_claim_target(&e, &sender()),
            Err(EdgeEscrowError::InvalidArgument)
        );

        let mut claimed = e;
        claimed.status = STATUS_CLAIMED;
        assert_eq!(
            validate_claim_target(&claimed, &recipient()),
            Err(EdgeEscrowError::AlreadySettled)
        );
        let mut cancelled = e;
        cancelled.status = STATUS_CANCELLED;
        assert_eq!(
            validate_claim_target(&cancelled, &recipient()),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn cancel_validation_policy() {
        let e = sample_escrow(); // cancellable = 1, locked
        assert_eq!(validate_cancel(&e, &sender(), true), Ok(()));

        // Sender must sign.
        assert_eq!(
            validate_cancel(&e, &sender(), false),
            Err(EdgeEscrowError::Unauthorized)
        );
        // Only sender may cancel.
        assert_eq!(
            validate_cancel(&e, &recipient(), true),
            Err(EdgeEscrowError::Unauthorized)
        );
        // Irrevocable escrow rejects cancel even for sender.
        let mut irrevocable = e;
        irrevocable.cancellable = 0;
        assert_eq!(
            validate_cancel(&irrevocable, &sender(), true),
            Err(EdgeEscrowError::NotCancellable)
        );
        // Already settled (claimed or cancelled) rejects.
        let mut claimed = e;
        claimed.status = STATUS_CLAIMED;
        assert_eq!(
            validate_cancel(&claimed, &sender(), true),
            Err(EdgeEscrowError::AlreadySettled)
        );
        let mut cancelled = e;
        cancelled.status = STATUS_CANCELLED;
        assert_eq!(
            validate_cancel(&cancelled, &sender(), true),
            Err(EdgeEscrowError::AlreadySettled)
        );
        // Not cancellable and already settled: settled wins (status checked first).
        let mut both = irrevocable;
        both.status = STATUS_CLAIMED;
        assert_eq!(
            validate_cancel(&both, &sender(), true),
            Err(EdgeEscrowError::AlreadySettled)
        );
    }

    #[test]
    fn escrow_freshness_blocks_reuse() {
        let pid = program_id();
        // Fresh: system-owned, zero lamports, empty data.
        assert_eq!(escrow_is_fresh(&system_program::ID, 0, true, &pid), Ok(()));
        // Already initialized: program-owned.
        assert_eq!(
            escrow_is_fresh(&pid, 1_000_000, false, &pid),
            Err(EdgeEscrowError::AlreadyInitialized)
        );
        // Non-empty system account is not fresh.
        assert_eq!(
            escrow_is_fresh(&system_program::ID, 0, false, &pid),
            Err(EdgeEscrowError::AlreadyInitialized)
        );
        // Pre-funded (dust) system account is still fresh.
        assert_eq!(
            escrow_is_fresh(&system_program::ID, 1, true, &pid),
            Ok(())
        );
        // Foreign owner.
        let other = Pubkey::new_from_array([55u8; 32]);
        assert_eq!(
            escrow_is_fresh(&other, 0, true, &pid),
            Err(EdgeEscrowError::AlreadyInitialized)
        );
    }

    #[test]
    fn escrow_freshness_accepts_prefunded_system_pda() {
        let pid = program_id();
        // A System-owned, empty-data PDA with pre-funded lamports > 0 is fresh.
        assert_eq!(
            escrow_is_fresh(&system_program::ID, 5_000_000, true, &pid),
            Ok(())
        );
        // Program-owned accounts are rejected even with empty data.
        assert_eq!(
            escrow_is_fresh(&pid, 0, true, &pid),
            Err(EdgeEscrowError::AlreadyInitialized)
        );
        // Non-empty System accounts are rejected.
        assert_eq!(
            escrow_is_fresh(&system_program::ID, 5_000_000, false, &pid),
            Err(EdgeEscrowError::AlreadyInitialized)
        );
    }

    #[test]
    fn create_recipient_rejects_default_and_vault() {
        let pid = program_id();
        let (escrow_key, _) = escrow_pda(&pid, &sender(), 9);
        let (vault_key, _) = vault_pda(&pid, &escrow_key);
        assert_eq!(
            validate_create_recipient(&Pubkey::default(), &vault_key),
            Err(EdgeEscrowError::InvalidArgument)
        );
        assert_eq!(
            validate_create_recipient(&vault_key, &vault_key),
            Err(EdgeEscrowError::InvalidArgument)
        );
        assert_eq!(
            validate_create_recipient(&recipient(), &vault_key),
            Ok(())
        );
    }

    #[test]
    fn claim_and_cancel_instructions_reject_extra_data() {
        assert_eq!(
            process_instruction(&program_id(), &[], &[]),
            Err(ProgramError::InvalidInstructionData)
        );
        assert_eq!(
            process_instruction(&program_id(), &[], &[16u8]),
            Err(ProgramError::InvalidInstructionData)
        );
        assert_eq!(require_empty_rest(&[]), Ok(()));
        assert_eq!(
            require_empty_rest(&[0u8]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
    }

    #[test]
    fn process_create_rejects_short_data_and_missing_accounts() {
        // Tag 0 with no payload.
        assert_eq!(
            process_instruction(&program_id(), &[], &[TAG_CREATE_SCHEDULE]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        // Valid payload but no accounts.
        let data = create_data(&default_args());
        assert_eq!(
            process_instruction(&program_id(), &[], &data),
            Err(ProgramError::NotEnoughAccountKeys)
        );
    }

    #[test]
    fn dust_griefing_cannot_freeze_claim_or_cancel_schedule() {
        let rent_min = 890_880u64;

        // Tiny schedule (< rent_min) still seeds vault to rent_min + amount.
        let tiny_amount = 100u64;
        assert_eq!(
            create_vault_topup_lamports(tiny_amount, rent_min, 0),
            Ok(rent_min + tiny_amount)
        );
        // Pre-existing dust before create_schedule is subtracted cleanly.
        assert_eq!(
            create_vault_topup_lamports(tiny_amount, rent_min, 500),
            Ok(rent_min + tiny_amount - 500)
        );
        // Already over-funded vault needs 0 additional transfer.
        assert_eq!(
            create_vault_topup_lamports(tiny_amount, rent_min, rent_min + tiny_amount + 777),
            Ok(0)
        );
        // Overflow rejected.
        assert_eq!(
            create_vault_topup_lamports(u64::MAX, rent_min, 0),
            Err(EdgeEscrowError::MathOverflow)
        );

        // Griefer sends 1 lamport dust (and larger dust) to a vault after creation.
        for &amount in &[100u64, 1_000_000u64, 5_000_000u64] {
            for &dust in &[0u64, 1u64, 42u64, 500_000u64] {
                let vault_balance = rent_min + amount + dust;

                // Claim sweeps 100%: recipient gets exact amount, excess gets rent_min + dust,
                // vault ends at EXACTLY 0 lamports.
                let claim = compute_claim_sweep(vault_balance, amount).unwrap();
                assert_eq!(claim.recipient_amount, amount);
                assert_eq!(claim.excess_amount, rent_min + dust);
                assert_eq!(vault_balance - claim.recipient_amount - claim.excess_amount, 0);

                // Cancel sweeps 100% back to sender: vault ends at EXACTLY 0 lamports.
                let cancel_refund = compute_cancel_sweep(vault_balance, amount).unwrap();
                assert_eq!(cancel_refund, vault_balance);
                assert_eq!(vault_balance - cancel_refund, 0);
            }
        }

        // Legacy vault underfunded below principal still errors cleanly.
        assert_eq!(
            compute_claim_sweep(999_999, 1_000_000),
            Err(EdgeEscrowError::InsufficientVault)
        );
        assert_eq!(
            compute_cancel_sweep(999_999, 1_000_000),
            Err(EdgeEscrowError::InsufficientVault)
        );

        // Excess target fallback preserves 5-account compatibility.
        assert_eq!(pick_claim_excess_target(true, true), ExcessTarget::SenderRefund);
        assert_eq!(pick_claim_excess_target(false, true), ExcessTarget::Caller);
        assert_eq!(pick_claim_excess_target(false, false), ExcessTarget::Recipient);
    }
}
