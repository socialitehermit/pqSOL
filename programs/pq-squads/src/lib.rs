#![allow(unexpected_cfgs)]

//! `pq-squads`: Post-quantum Squads v4 multisig & treasury protocol for Agave 5
//! SBPFv3 and 1-signer SIMD-0759 ML-DSA-44 transactions.
//!
//! Instruction tags (`0..=22`):
//!   0  MultisigCreate         [0, salt:u64, config_auth:32, threshold:u16,
//!                              time_lock:u32, rent_collector:32, n:u8,
//!                              (key:32, perms:u8)*n]
//!   1  ProposalCreate         [1, tx_index:u64, draft:u8]
//!   2  ProposalActivate       [2]
//!   3  ProposalApprove        [3]
//!   4  ProposalReject         [4]
//!   5  ProposalCancel         [5]
//!   6  VaultTransactionCreate [6, vault_index:u8, num_ixs:u8, ixs...]
//!   7  VaultTransactionExecute[7]
//!   8  ConfigTransactionCreate[8, num_actions:u8, actions...]
//!   9  ConfigTransactionExecute[9]
//!   10 SpendingLimitAdd       [10, seed:32, vault_index:u8, mint:32, amount:u64,
//!                              period:u8, m_len:u8, m*32, d_len:u8, d*32]
//!   11 SpendingLimitRemove    [11]
//!   12 SpendingLimitUse       [12, amount:u64, decimals:u8]
//!   13 TransactionBufferCreate[13, buffer_index:u8, vault_index:u8,
//!                              final_buffer_hash:32, final_buffer_size:u16 LE,
//!                              initial_chunk...]
//!   14 TransactionBufferExtend[14, buffer_index:u8, chunk...]
//!   15 TransactionBufferClose [15, buffer_index:u8]
//!   16 VaultTxCreateFromBuffer[16, buffer_index:u8]
//!   17 BatchCreate            [17, vault_index:u8]
//!   18 BatchAddTransaction    [18, batch_index:u64 LE, serialized_ixs...]
//!   19 BatchExecuteTransaction[19, batch_index:u64 LE]
//!   20 ProposalClose          [20, tx_index:u64 LE]
//!   21 VaultTxAccountsClose   [21, tx_index:u64 LE]
//!   22 BatchAccountsClose     [22, batch_index:u64 LE, batch_tx_idx:u32 LE]
//!
//! Curve independence: SIMD-0759 ML-DSA-44 signers are off-curve System-owned
//! PDAs. This program never checks `is_on_curve` anywhere; it relies strictly
//! on `is_signer` and canonical PDA derivation.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    hash::hash as sha256_hash,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

pub mod state;
use state::{
    batch_pda, batch_tx_pda, multisig_pda, parse_config_actions, parse_spending_limit_params,
    parse_stored_instructions, proposal_pda, spending_limit_pda, transaction_pda, tx_buffer_pda,
    vault_pda, Batch, BatchTransaction, ConfigAction, ConfigTransaction, Member, Multisig,
    Proposal, SpendingLimit, SquadsError, StoredInstruction, TransactionBufferHeader,
    VaultTransaction, BATCH_SIZE, MAX_MEMBERS, MAX_TIME_LOCK, MAX_TX_BUFFER_SIZE, MULTISIG_SIZE,
    PERM_EXECUTE, PERM_INITIATE, PERM_VOTE, PROPOSAL_SIZE, SEED_BATCH, SEED_BATCH_TX, SEED_PREFIX,
    SEED_TX_BUFFER, SEED_VAULT, SPENDING_LIMIT_SIZE, STATUS_ACTIVE, STATUS_APPROVED,
    STATUS_CANCELLED, STATUS_DRAFT, STATUS_EXECUTED, STATUS_EXECUTING, STATUS_REJECTED,
    TX_BUFFER_HEADER_SIZE,
};

pub const TAG_MULTISIG_CREATE: u8 = 0;
pub const TAG_PROPOSAL_CREATE: u8 = 1;
pub const TAG_PROPOSAL_ACTIVATE: u8 = 2;
pub const TAG_PROPOSAL_APPROVE: u8 = 3;
pub const TAG_PROPOSAL_REJECT: u8 = 4;
pub const TAG_PROPOSAL_CANCEL: u8 = 5;
pub const TAG_VAULT_TX_CREATE: u8 = 6;
pub const TAG_VAULT_TX_EXECUTE: u8 = 7;
pub const TAG_CONFIG_TX_CREATE: u8 = 8;
pub const TAG_CONFIG_TX_EXECUTE: u8 = 9;
pub const TAG_SPENDING_LIMIT_ADD: u8 = 10;
pub const TAG_SPENDING_LIMIT_REMOVE: u8 = 11;
pub const TAG_SPENDING_LIMIT_USE: u8 = 12;
pub const TAG_TX_BUFFER_CREATE: u8 = 13;
pub const TAG_TX_BUFFER_EXTEND: u8 = 14;
pub const TAG_TX_BUFFER_CLOSE: u8 = 15;
pub const TAG_VAULT_TX_CREATE_FROM_BUFFER: u8 = 16;
pub const TAG_BATCH_CREATE: u8 = 17;
pub const TAG_BATCH_ADD_TX: u8 = 18;
pub const TAG_BATCH_EXECUTE_TX: u8 = 19;
pub const TAG_PROPOSAL_CLOSE: u8 = 20;
pub const TAG_VAULT_TX_ACCOUNTS_CLOSE: u8 = 21;
pub const TAG_BATCH_ACCOUNTS_CLOSE: u8 = 22;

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
        TAG_MULTISIG_CREATE => ix_multisig_create(program_id, accounts, rest),
        TAG_PROPOSAL_CREATE => ix_proposal_create(program_id, accounts, rest),
        TAG_PROPOSAL_ACTIVATE => ix_proposal_activate(program_id, accounts, rest),
        TAG_PROPOSAL_APPROVE => ix_proposal_vote(program_id, accounts, rest, VoteKind::Approve),
        TAG_PROPOSAL_REJECT => ix_proposal_vote(program_id, accounts, rest, VoteKind::Reject),
        TAG_PROPOSAL_CANCEL => ix_proposal_vote(program_id, accounts, rest, VoteKind::Cancel),
        TAG_VAULT_TX_CREATE => ix_vault_tx_create(program_id, accounts, rest),
        TAG_VAULT_TX_EXECUTE => ix_vault_tx_execute(program_id, accounts, rest),
        TAG_CONFIG_TX_CREATE => ix_config_tx_create(program_id, accounts, rest),
        TAG_CONFIG_TX_EXECUTE => ix_config_tx_execute(program_id, accounts, rest),
        TAG_SPENDING_LIMIT_ADD => ix_spending_limit_add(program_id, accounts, rest),
        TAG_SPENDING_LIMIT_REMOVE => ix_spending_limit_remove(program_id, accounts, rest),
        TAG_SPENDING_LIMIT_USE => ix_spending_limit_use(program_id, accounts, rest),
        TAG_TX_BUFFER_CREATE => ix_tx_buffer_create(program_id, accounts, rest),
        TAG_TX_BUFFER_EXTEND => ix_tx_buffer_extend(program_id, accounts, rest),
        TAG_TX_BUFFER_CLOSE => ix_tx_buffer_close(program_id, accounts, rest),
        TAG_VAULT_TX_CREATE_FROM_BUFFER => ix_vault_tx_create_from_buffer(program_id, accounts, rest),
        TAG_BATCH_CREATE => ix_batch_create(program_id, accounts, rest),
        TAG_BATCH_ADD_TX => ix_batch_add_tx(program_id, accounts, rest),
        TAG_BATCH_EXECUTE_TX => ix_batch_execute_tx(program_id, accounts, rest),
        TAG_PROPOSAL_CLOSE => ix_proposal_close(program_id, accounts, rest),
        TAG_VAULT_TX_ACCOUNTS_CLOSE => ix_vault_tx_accounts_close(program_id, accounts, rest),
        TAG_BATCH_ACCOUNTS_CLOSE => ix_batch_accounts_close(program_id, accounts, rest),
        _ => Err(SquadsError::InvalidInstruction.into()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoteKind {
    Approve,
    Reject,
    Cancel,
}

// ---------------------------------------------------------------------------
// Dust-safe PDA & validation helpers
// ---------------------------------------------------------------------------

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(SquadsError::BadSystemProgram.into());
    }
    Ok(())
}

fn require_fresh_pda(ai: &AccountInfo, program_id: &Pubkey) -> ProgramResult {
    if ai.owner == program_id || ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(SquadsError::AlreadyInitialized.into());
    }
    Ok(())
}

/// Dust-safe PDA creation: if lamports == 0, `create_account`; if pre-funded
/// with dust, tops up to rent exemption, allocates, and assigns using PDA seeds.
fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    require_fresh_pda(target, program_id)?;
    let rent_lamports = Rent::get()?.minimum_balance(space);
    let existing = target.lamports();
    if existing == 0 {
        let ix = system_instruction::create_account(
            payer.key,
            target.key,
            rent_lamports,
            space as u64,
            program_id,
        );
        return invoke_signed(
            &ix,
            &[payer.clone(), target.clone(), system_program_ai.clone()],
            &[signer_seeds],
        );
    }
    let top_up = rent_lamports.saturating_sub(existing);
    if top_up > 0 {
        let ix = system_instruction::transfer(payer.key, target.key, top_up);
        invoke(
            &ix,
            &[payer.clone(), target.clone(), system_program_ai.clone()],
        )?;
    }
    invoke_signed(
        &system_instruction::allocate(target.key, space as u64),
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    invoke_signed(
        &system_instruction::assign(target.key, program_id),
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

fn load_multisig(program_id: &Pubkey, ai: &AccountInfo) -> Result<Multisig, ProgramError> {
    if ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let ms = Multisig::unpack(&ai.data.borrow())?;
    let (expected, bump) = multisig_pda(program_id, &ms.creator, ms.salt);
    if ai.key != &expected || ms.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    Ok(ms)
}

fn load_proposal(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    ai: &AccountInfo,
) -> Result<Proposal, ProgramError> {
    if ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let pr = Proposal::unpack(&ai.data.borrow())?;
    if pr.multisig != *multisig_key {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected, bump) = proposal_pda(program_id, multisig_key, pr.transaction_index);
    if ai.key != &expected || pr.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    Ok(pr)
}

fn require_member_perm(ms: &Multisig, signer: &AccountInfo, perm: u8) -> ProgramResult {
    if !signer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if ms.is_member(signer.key).is_none() {
        return Err(SquadsError::NotAMember.into());
    }
    if !ms.member_has_permission(signer.key, perm) {
        return Err(SquadsError::Unauthorized.into());
    }
    Ok(())
}

/// Cleanly closes a program-owned PDA account, returning 100% rent to
/// `recipient`, zeroing data, reallocating to 0 bytes, and reassigning to the
/// System Program.
fn close_pda_account<'a>(
    target: &AccountInfo<'a>,
    recipient: &AccountInfo<'a>,
) -> ProgramResult {
    if target.key == recipient.key {
        return Err(SquadsError::ProtectedAccount.into());
    }
    let reclaimed = target.lamports();
    **target.try_borrow_mut_lamports()? = 0;
    **recipient.try_borrow_mut_lamports()? = recipient
        .lamports()
        .checked_add(reclaimed)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    {
        let mut data = target.try_borrow_mut_data()?;
        data.fill(0);
    }
    target.realloc(0, false)?;
    target.assign(&system_program::ID);
    Ok(())
}

fn load_tx_buffer(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    creator_key: &Pubkey,
    buffer_index: u8,
    ai: &AccountInfo,
) -> Result<TransactionBufferHeader, ProgramError> {
    if ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let hdr = TransactionBufferHeader::unpack(&ai.data.borrow())?;
    if hdr.multisig != *multisig_key
        || hdr.creator != *creator_key
        || hdr.buffer_index != buffer_index
    {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected, bump) = tx_buffer_pda(program_id, multisig_key, creator_key, buffer_index);
    if ai.key != &expected || hdr.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    Ok(hdr)
}

fn load_batch(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    batch_index: u64,
    ai: &AccountInfo,
) -> Result<Batch, ProgramError> {
    if ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let batch = Batch::unpack(&ai.data.borrow())?;
    if batch.multisig != *multisig_key || batch.index != batch_index {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected, bump) = batch_pda(program_id, multisig_key, batch_index);
    if ai.key != &expected || batch.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    Ok(batch)
}

fn load_batch_tx(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    batch_index: u64,
    tx_idx: u32,
    ai: &AccountInfo,
) -> Result<BatchTransaction, ProgramError> {
    if ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let btx = BatchTransaction::unpack(&ai.data.borrow())?;
    if btx.multisig != *multisig_key
        || btx.batch_index != batch_index
        || btx.transaction_index != tx_idx
    {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected, bump) = batch_tx_pda(program_id, multisig_key, batch_index, tx_idx);
    if ai.key != &expected || btx.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    Ok(btx)
}

/// Shared CPI runner used by both VaultTransactionExecute (Tag 7) and
/// BatchExecuteTransaction (Tag 19).
fn execute_stored_instructions<'a>(
    multisig_key: &Pubkey,
    vault_key: &Pubkey,
    vault_index: u8,
    vault_bump: u8,
    instructions: &[StoredInstruction],
    protected_keys: &[&Pubkey],
    remaining: &[AccountInfo<'a>],
) -> ProgramResult {
    let vault_idx = [vault_index];
    let vault_bump_arr = [vault_bump];
    let seeds: &[&[u8]] = &[
        SEED_PREFIX,
        SEED_VAULT,
        multisig_key.as_ref(),
        &vault_idx,
        &vault_bump_arr,
    ];
    for stored_ix in instructions {
        let mut metas = Vec::with_capacity(stored_ix.accounts.len());
        let mut cpi_infos = Vec::with_capacity(stored_ix.accounts.len() + 1);
        for am in &stored_ix.accounts {
            if am.is_writable && protected_keys.iter().any(|pk| **pk == am.pubkey) {
                return Err(SquadsError::ProtectedAccount.into());
            }
            let info = remaining
                .iter()
                .find(|ai| ai.key == &am.pubkey)
                .ok_or(SquadsError::MissingAccount)?;
            if am.is_writable && !info.is_writable {
                return Err(SquadsError::PrivilegeEscalation.into());
            }
            if am.is_signer && am.pubkey != *vault_key && !info.is_signer {
                return Err(SquadsError::PrivilegeEscalation.into());
            }
            metas.push(AccountMeta {
                pubkey: am.pubkey,
                is_signer: am.is_signer,
                is_writable: am.is_writable,
            });
            cpi_infos.push(info.clone());
        }
        let prog_info = remaining
            .iter()
            .find(|ai| ai.key == &stored_ix.program_id)
            .ok_or(SquadsError::MissingAccount)?;
        cpi_infos.push(prog_info.clone());

        let ix = Instruction {
            program_id: stored_ix.program_id,
            accounts: metas,
            data: stored_ix.data.clone(),
        };
        invoke_signed(&ix, &cpi_infos, &[seeds])?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Pure transition helpers (reused by unit tests & runtime entrypoints)
// ---------------------------------------------------------------------------

pub fn build_multisig_from_args(
    creator: Pubkey,
    salt: u64,
    config_authority: Pubkey,
    threshold: u16,
    time_lock: u32,
    rent_collector: Pubkey,
    bump: u8,
    mut members: Vec<Member>,
) -> Result<Multisig, SquadsError> {
    if members.is_empty() {
        return Err(SquadsError::EmptyMembers);
    }
    if members.len() > MAX_MEMBERS {
        return Err(SquadsError::TooManyMembers);
    }
    members.sort_by_key(|m| m.key);
    let ms = Multisig {
        creator,
        salt,
        config_authority,
        threshold,
        time_lock,
        transaction_index: 0,
        stale_transaction_index: 0,
        rent_collector,
        bump,
        members,
    };
    ms.invariant()?;
    Ok(ms)
}

pub fn apply_vote(
    ms: &Multisig,
    proposal: &mut Proposal,
    member: &Pubkey,
    vote: VoteKind,
    now: i64,
) -> Result<(), SquadsError> {
    if ms.is_member(member).is_none() {
        return Err(SquadsError::NotAMember);
    }
    if !ms.member_has_permission(member, PERM_VOTE) {
        return Err(SquadsError::Unauthorized);
    }
    match vote {
        VoteKind::Approve => {
            if proposal.status != STATUS_ACTIVE {
                return Err(SquadsError::InvalidProposalStatus);
            }
            if proposal.transaction_index <= ms.stale_transaction_index {
                return Err(SquadsError::StaleProposal);
            }
            proposal.approve(*member, usize::from(ms.threshold), now)
        }
        VoteKind::Reject => {
            if proposal.status != STATUS_ACTIVE {
                return Err(SquadsError::InvalidProposalStatus);
            }
            if proposal.transaction_index <= ms.stale_transaction_index {
                return Err(SquadsError::StaleProposal);
            }
            let cutoff = ms.cutoff()?;
            proposal.reject(*member, cutoff, now)
        }
        VoteKind::Cancel => {
            if proposal.status != STATUS_APPROVED {
                return Err(SquadsError::InvalidProposalStatus);
            }
            proposal.cancel(*member, usize::from(ms.threshold), now)
        }
    }
}

pub fn check_executable(
    ms: &Multisig,
    proposal: &Proposal,
    tx_index: u64,
    now: i64,
) -> Result<(), SquadsError> {
    if proposal.transaction_index != tx_index {
        return Err(SquadsError::InvalidTransactionIndex);
    }
    if proposal.status != STATUS_APPROVED {
        return Err(SquadsError::InvalidProposalStatus);
    }
    if tx_index <= ms.stale_transaction_index {
        return Err(SquadsError::StaleProposal);
    }
    let elapsed = now
        .checked_sub(proposal.status_timestamp)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    if elapsed < i64::from(ms.time_lock) {
        return Err(SquadsError::TimeLockNotReleased);
    }
    Ok(())
}

pub fn apply_non_pda_config_action(
    ms: &mut Multisig,
    action: &ConfigAction,
) -> Result<bool, SquadsError> {
    match action {
        ConfigAction::AddMember { key, permissions } => {
            ms.add_member(Member {
                key: *key,
                permissions: *permissions,
            })?;
            Ok(true)
        }
        ConfigAction::RemoveMember { key } => {
            ms.remove_member(key)?;
            Ok(true)
        }
        ConfigAction::ChangeThreshold { new_threshold } => {
            ms.threshold = *new_threshold;
            Ok(true)
        }
        ConfigAction::SetTimeLock { new_time_lock } => {
            if *new_time_lock > MAX_TIME_LOCK {
                return Err(SquadsError::TimeLockExceedsMax);
            }
            ms.time_lock = *new_time_lock;
            Ok(true)
        }
        ConfigAction::SetRentCollector { new_rent_collector } => {
            ms.rent_collector = *new_rent_collector;
            Ok(false)
        }
        ConfigAction::AddSpendingLimit { .. } | ConfigAction::RemoveSpendingLimit { .. } => {
            Ok(false)
        }
    }
}

pub fn build_spending_limit(
    multisig: Pubkey,
    seed: Pubkey,
    vault_index: u8,
    mint: Pubkey,
    amount: u64,
    period: u8,
    bump: u8,
    mut members: Vec<Pubkey>,
    destinations: Vec<Pubkey>,
    now: i64,
) -> Result<SpendingLimit, SquadsError> {
    members.sort();
    let sl = SpendingLimit {
        multisig,
        seed,
        vault_index,
        mint,
        amount,
        period,
        remaining_amount: amount,
        last_reset: now,
        bump,
        members,
        destinations,
    };
    sl.invariant()?;
    Ok(sl)
}

pub fn validate_buffer_create(
    final_buffer_size: u16,
    initial_chunk_len: usize,
) -> Result<(), SquadsError> {
    if final_buffer_size == 0 || usize::from(final_buffer_size) > MAX_TX_BUFFER_SIZE {
        return Err(SquadsError::InvalidBufferSize);
    }
    if initial_chunk_len > usize::from(final_buffer_size) {
        return Err(SquadsError::BufferOverflow);
    }
    Ok(())
}

pub fn validate_buffer_extend(
    hdr: &TransactionBufferHeader,
    chunk_len: usize,
) -> Result<u16, SquadsError> {
    if chunk_len == 0 {
        return Err(SquadsError::InvalidInstruction);
    }
    let next_len = usize::from(hdr.written_len)
        .checked_add(chunk_len)
        .ok_or(SquadsError::BufferOverflow)?;
    if next_len > usize::from(hdr.final_buffer_size) {
        return Err(SquadsError::BufferOverflow);
    }
    Ok(next_len as u16)
}

pub fn verify_buffer_complete_and_hash(
    hdr: &TransactionBufferHeader,
    payload: &[u8],
) -> Result<(), SquadsError> {
    if hdr.written_len != hdr.final_buffer_size
        || payload.len() != usize::from(hdr.final_buffer_size)
    {
        return Err(SquadsError::BufferNotComplete);
    }
    let digest = sha256_hash(payload).to_bytes();
    if digest != hdr.final_buffer_hash {
        return Err(SquadsError::BufferHashMismatch);
    }
    Ok(())
}

pub fn check_batch_add_allowed(proposal_status: Option<u8>) -> Result<(), SquadsError> {
    match proposal_status {
        None | Some(STATUS_DRAFT) => Ok(()),
        Some(_) => Err(SquadsError::InvalidProposalStatus),
    }
}

pub fn check_batch_executable(
    ms: &Multisig,
    proposal: &Proposal,
    batch: &Batch,
    now: i64,
) -> Result<u32, SquadsError> {
    if batch.size == 0 {
        return Err(SquadsError::BatchEmpty);
    }
    if batch.executed_transaction_index >= batch.size {
        return Err(SquadsError::BatchExecutionComplete);
    }
    if proposal.transaction_index != batch.index {
        return Err(SquadsError::InvalidTransactionIndex);
    }
    if batch.index <= ms.stale_transaction_index {
        return Err(SquadsError::StaleProposal);
    }
    if batch.executed_transaction_index == 0 {
        check_executable(ms, proposal, batch.index, now)?;
    } else if proposal.status != STATUS_EXECUTING {
        return Err(SquadsError::InvalidProposalStatus);
    }
    batch
        .executed_transaction_index
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)
}

pub fn proposal_rent_recipient(ms: &Multisig) -> Pubkey {
    if ms.rent_collector != Pubkey::default() {
        ms.rent_collector
    } else {
        ms.creator
    }
}

pub fn check_proposal_closable(ms: &Multisig, proposal: &Proposal) -> Result<(), SquadsError> {
    let terminal = proposal.status == STATUS_EXECUTED
        || proposal.status == STATUS_REJECTED
        || proposal.status == STATUS_CANCELLED;
    let stale = proposal.transaction_index <= ms.stale_transaction_index;
    if terminal || stale {
        Ok(())
    } else {
        Err(SquadsError::ProposalNotClosable)
    }
}

// ---------------------------------------------------------------------------
// Tag 0: MultisigCreate
// ---------------------------------------------------------------------------

fn ix_multisig_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !creator_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if data.len() < 8 + 32 + 2 + 4 + 32 + 1 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut off = 0;
    let salt = u64::from_le_bytes(data[off..off + 8].try_into().unwrap());
    off += 8;
    let config_authority = Pubkey::new_from_array(data[off..off + 32].try_into().unwrap());
    off += 32;
    let threshold = u16::from_le_bytes(data[off..off + 2].try_into().unwrap());
    off += 2;
    let time_lock = u32::from_le_bytes(data[off..off + 4].try_into().unwrap());
    off += 4;
    let rent_collector = Pubkey::new_from_array(data[off..off + 32].try_into().unwrap());
    off += 32;
    let num_members = data[off] as usize;
    off += 1;
    if data.len() != off + num_members * 33 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut members = Vec::with_capacity(num_members);
    for _ in 0..num_members {
        let key = Pubkey::new_from_array(data[off..off + 32].try_into().unwrap());
        let permissions = data[off + 32];
        off += 33;
        members.push(Member { key, permissions });
    }

    let (expected_pda, bump) = multisig_pda(program_id, creator_ai.key, salt);
    if multisig_ai.key != &expected_pda {
        return Err(SquadsError::InvalidPda.into());
    }

    let ms = build_multisig_from_args(
        *creator_ai.key,
        salt,
        config_authority,
        threshold,
        time_lock,
        rent_collector,
        bump,
        members,
    )?;

    let salt_bytes = salt.to_le_bytes();
    create_pda_account(
        creator_ai,
        multisig_ai,
        system_ai,
        program_id,
        MULTISIG_SIZE,
        &[
            SEED_PREFIX,
            b"multisig",
            creator_ai.key.as_ref(),
            &salt_bytes,
            &[bump],
        ],
    )?;

    ms.pack(&mut multisig_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 1: ProposalCreate
// ---------------------------------------------------------------------------

fn ix_proposal_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if data.len() != 9 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let tx_index = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let draft = data[8];
    if draft > 1 {
        return Err(SquadsError::InvalidInstruction.into());
    }

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;
    if tx_index == 0 || tx_index > ms.transaction_index {
        return Err(SquadsError::InvalidTransactionIndex.into());
    }

    let (expected_pda, bump) = proposal_pda(program_id, multisig_ai.key, tx_index);
    if proposal_ai.key != &expected_pda {
        return Err(SquadsError::InvalidPda.into());
    }

    let tx_index_bytes = tx_index.to_le_bytes();
    create_pda_account(
        creator_ai,
        proposal_ai,
        system_ai,
        program_id,
        PROPOSAL_SIZE,
        &[
            SEED_PREFIX,
            b"proposal",
            multisig_ai.key.as_ref(),
            &tx_index_bytes,
            &[bump],
        ],
    )?;

    let now = Clock::get()?.unix_timestamp;
    let proposal = Proposal {
        multisig: *multisig_ai.key,
        transaction_index: tx_index,
        status: if draft == 1 { STATUS_DRAFT } else { STATUS_ACTIVE },
        status_timestamp: now,
        bump,
        approved: Vec::new(),
        rejected: Vec::new(),
        cancelled: Vec::new(),
    };
    proposal.pack(&mut proposal_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 2: ProposalActivate
// ---------------------------------------------------------------------------

fn ix_proposal_activate(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if !data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut it = accounts.iter();
    let member_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, member_ai, PERM_INITIATE)?;
    let mut proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    if proposal.status != STATUS_DRAFT {
        return Err(SquadsError::InvalidProposalStatus.into());
    }
    proposal.status = STATUS_ACTIVE;
    proposal.status_timestamp = Clock::get()?.unix_timestamp;
    proposal.pack(&mut proposal_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tags 3, 4, 5: ProposalApprove / Reject / Cancel
// ---------------------------------------------------------------------------

fn ix_proposal_vote(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
    vote: VoteKind,
) -> ProgramResult {
    if !data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut it = accounts.iter();
    let member_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;

    if !member_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ms = load_multisig(program_id, multisig_ai)?;
    let mut proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    let now = Clock::get()?.unix_timestamp;
    apply_vote(&ms, &mut proposal, member_ai.key, vote, now)?;
    proposal.pack(&mut proposal_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 6: VaultTransactionCreate
// ---------------------------------------------------------------------------

fn ix_vault_tx_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let tx_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let vault_index = data[0];
    let (instructions, consumed) = parse_stored_instructions(&data[1..])?;
    if 1 + consumed != data.len() {
        return Err(SquadsError::InvalidTransactionMessage.into());
    }

    let mut ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;

    let tx_index = ms
        .transaction_index
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, tx_index);
    if tx_ai.key != &expected_tx {
        return Err(SquadsError::InvalidPda.into());
    }
    let (_, vault_bump) = vault_pda(program_id, multisig_ai.key, vault_index);

    let vtx = VaultTransaction {
        multisig: *multisig_ai.key,
        creator: *creator_ai.key,
        index: tx_index,
        vault_index,
        vault_bump,
        bump: tx_bump,
        instructions,
    };
    let space = vtx.packed_len();
    let tx_index_bytes = tx_index.to_le_bytes();
    create_pda_account(
        creator_ai,
        tx_ai,
        system_ai,
        program_id,
        space,
        &[
            SEED_PREFIX,
            b"transaction",
            multisig_ai.key.as_ref(),
            &tx_index_bytes,
            &[tx_bump],
        ],
    )?;

    vtx.pack(&mut tx_ai.data.borrow_mut())?;
    ms.transaction_index = tx_index;
    ms.invariant()?;
    ms.pack(&mut multisig_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 7: VaultTransactionExecute
// ---------------------------------------------------------------------------

fn ix_vault_tx_execute(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if !data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    if accounts.len() < 4 {
        return Err(SquadsError::MissingAccount.into());
    }
    let member_ai = &accounts[0];
    let multisig_ai = &accounts[1];
    let proposal_ai = &accounts[2];
    let tx_ai = &accounts[3];
    let remaining = &accounts[4..];

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, member_ai, PERM_EXECUTE)?;

    if tx_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let vtx = VaultTransaction::unpack(&tx_ai.data.borrow())?;
    if vtx.multisig != *multisig_ai.key {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, vtx.index);
    if tx_ai.key != &expected_tx || vtx.bump != tx_bump {
        return Err(SquadsError::InvalidPda.into());
    }

    let mut proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    let now = Clock::get()?.unix_timestamp;
    check_executable(&ms, &proposal, vtx.index, now)?;

    let (vault_key, expected_vault_bump) = vault_pda(program_id, multisig_ai.key, vtx.vault_index);
    if vtx.vault_bump != expected_vault_bump {
        return Err(SquadsError::InvalidPda.into());
    }

    // Re-entrancy guard: mark proposal Executing BEFORE invoking any CPI.
    proposal.status = STATUS_EXECUTING;
    proposal.status_timestamp = now;
    proposal.pack(&mut proposal_ai.data.borrow_mut())?;

    execute_stored_instructions(
        multisig_ai.key,
        &vault_key,
        vtx.vault_index,
        vtx.vault_bump,
        &vtx.instructions,
        &[proposal_ai.key, tx_ai.key, multisig_ai.key],
        remaining,
    )?;

    // Finalize proposal as Executed.
    proposal.status = STATUS_EXECUTED;
    proposal.status_timestamp = Clock::get()?.unix_timestamp;
    proposal.pack(&mut proposal_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 8: ConfigTransactionCreate
// ---------------------------------------------------------------------------

fn ix_config_tx_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let tx_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    let (actions, consumed) = parse_config_actions(data)?;
    if consumed != data.len() {
        return Err(SquadsError::InvalidInstruction.into());
    }

    let mut ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;

    let tx_index = ms
        .transaction_index
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, tx_index);
    if tx_ai.key != &expected_tx {
        return Err(SquadsError::InvalidPda.into());
    }

    let ctx = ConfigTransaction {
        multisig: *multisig_ai.key,
        creator: *creator_ai.key,
        index: tx_index,
        bump: tx_bump,
        actions,
    };
    let space = ctx.packed_len();
    let tx_index_bytes = tx_index.to_le_bytes();
    create_pda_account(
        creator_ai,
        tx_ai,
        system_ai,
        program_id,
        space,
        &[
            SEED_PREFIX,
            b"transaction",
            multisig_ai.key.as_ref(),
            &tx_index_bytes,
            &[tx_bump],
        ],
    )?;

    ctx.pack(&mut tx_ai.data.borrow_mut())?;
    ms.transaction_index = tx_index;
    ms.invariant()?;
    ms.pack(&mut multisig_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 9: ConfigTransactionExecute
// ---------------------------------------------------------------------------

fn ix_config_tx_execute(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if !data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    if accounts.len() < 4 {
        return Err(SquadsError::MissingAccount.into());
    }
    let member_ai = &accounts[0];
    let multisig_ai = &accounts[1];
    let proposal_ai = &accounts[2];
    let tx_ai = &accounts[3];
    let remaining = &accounts[4..];

    let mut ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, member_ai, PERM_EXECUTE)?;

    if tx_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let ctx = ConfigTransaction::unpack(&tx_ai.data.borrow())?;
    if ctx.multisig != *multisig_ai.key {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, ctx.index);
    if tx_ai.key != &expected_tx || ctx.bump != tx_bump {
        return Err(SquadsError::InvalidPda.into());
    }

    let mut proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    let now = Clock::get()?.unix_timestamp;
    check_executable(&ms, &proposal, ctx.index, now)?;

    let mut rem_it = remaining.iter();
    let mut consensus_changed = false;
    for action in &ctx.actions {
        match action {
            ConfigAction::AddSpendingLimit {
                seed,
                vault_index,
                mint,
                amount,
                period,
                members,
                destinations,
            } => {
                let sl_ai = next_account_info(&mut rem_it)?;
                let sys_ai = next_account_info(&mut rem_it)?;
                do_add_spending_limit(
                    program_id,
                    multisig_ai.key,
                    member_ai,
                    sl_ai,
                    sys_ai,
                    *seed,
                    *vault_index,
                    *mint,
                    *amount,
                    *period,
                    members.clone(),
                    destinations.clone(),
                    now,
                )?;
            }
            ConfigAction::RemoveSpendingLimit { spending_limit } => {
                let sl_ai = next_account_info(&mut rem_it)?;
                let recipient_ai = next_account_info(&mut rem_it)?;
                if sl_ai.key != spending_limit {
                    return Err(SquadsError::InvalidPda.into());
                }
                do_remove_spending_limit(program_id, multisig_ai.key, &ms, sl_ai, recipient_ai)?;
            }
            other => {
                if apply_non_pda_config_action(&mut ms, other)? {
                    consensus_changed = true;
                }
            }
        }
    }

    if consensus_changed {
        ms.invalidate_prior_transactions();
    }
    ms.invariant()?;
    ms.pack(&mut multisig_ai.data.borrow_mut())?;

    proposal.status = STATUS_EXECUTED;
    proposal.status_timestamp = now;
    proposal.pack(&mut proposal_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Shared SpendingLimit add/remove helpers
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn do_add_spending_limit<'a>(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    payer_ai: &AccountInfo<'a>,
    sl_ai: &AccountInfo<'a>,
    system_ai: &AccountInfo<'a>,
    seed: Pubkey,
    vault_index: u8,
    mint: Pubkey,
    amount: u64,
    period: u8,
    members: Vec<Pubkey>,
    destinations: Vec<Pubkey>,
    now: i64,
) -> ProgramResult {
    let (expected_sl, bump) = spending_limit_pda(program_id, multisig_key, &seed);
    if sl_ai.key != &expected_sl {
        return Err(SquadsError::InvalidPda.into());
    }
    let sl = build_spending_limit(
        *multisig_key,
        seed,
        vault_index,
        mint,
        amount,
        period,
        bump,
        members,
        destinations,
        now,
    )?;
    create_pda_account(
        payer_ai,
        sl_ai,
        system_ai,
        program_id,
        SPENDING_LIMIT_SIZE,
        &[
            SEED_PREFIX,
            b"spending_limit",
            multisig_key.as_ref(),
            seed.as_ref(),
            &[bump],
        ],
    )?;
    sl.pack(&mut sl_ai.data.borrow_mut())
}

fn do_remove_spending_limit<'a>(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    ms: &Multisig,
    sl_ai: &AccountInfo<'a>,
    rent_recipient_ai: &AccountInfo<'a>,
) -> ProgramResult {
    if sl_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let sl = SpendingLimit::unpack(&sl_ai.data.borrow())?;
    if sl.multisig != *multisig_key {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_sl, bump) = spending_limit_pda(program_id, multisig_key, &sl.seed);
    if sl_ai.key != &expected_sl || sl.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }
    let expected_recipient = proposal_rent_recipient(ms);
    if rent_recipient_ai.key != &expected_recipient {
        return Err(SquadsError::Unauthorized.into());
    }
    close_pda_account(sl_ai, rent_recipient_ai)
}

fn require_spending_limit_authority(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    ms: &Multisig,
    vault_index: u8,
    authority_ai: &AccountInfo,
) -> ProgramResult {
    if !authority_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (expected_vault, _) = vault_pda(program_id, multisig_key, vault_index);
    let is_vault = authority_ai.key == &expected_vault;
    let is_config_auth =
        ms.config_authority != Pubkey::default() && authority_ai.key == &ms.config_authority;
    if !is_vault && !is_config_auth {
        return Err(SquadsError::Unauthorized.into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 10: SpendingLimitAdd (signed by Vault PDA CPI or config_authority)
// ---------------------------------------------------------------------------

fn ix_spending_limit_add(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let multisig_ai = next_account_info(&mut it)?;
    let authority_ai = next_account_info(&mut it)?;
    let sl_ai = next_account_info(&mut it)?;
    let payer_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    if !payer_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (seed, vault_index, mint, amount, period, members, destinations, used) =
        parse_spending_limit_params(data)?;
    if used != data.len() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let ms = load_multisig(program_id, multisig_ai)?;
    require_spending_limit_authority(program_id, multisig_ai.key, &ms, vault_index, authority_ai)?;
    let now = Clock::get()?.unix_timestamp;
    do_add_spending_limit(
        program_id,
        multisig_ai.key,
        payer_ai,
        sl_ai,
        system_ai,
        seed,
        vault_index,
        mint,
        amount,
        period,
        members,
        destinations,
        now,
    )
}

// ---------------------------------------------------------------------------
// Tag 11: SpendingLimitRemove (signed by Vault PDA CPI or config_authority)
// ---------------------------------------------------------------------------

fn ix_spending_limit_remove(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if !data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut it = accounts.iter();
    let multisig_ai = next_account_info(&mut it)?;
    let authority_ai = next_account_info(&mut it)?;
    let sl_ai = next_account_info(&mut it)?;
    let recipient_ai = next_account_info(&mut it)?;

    let ms = load_multisig(program_id, multisig_ai)?;
    if sl_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let sl = SpendingLimit::unpack(&sl_ai.data.borrow())?;
    require_spending_limit_authority(program_id, multisig_ai.key, &ms, sl.vault_index, authority_ai)?;
    do_remove_spending_limit(program_id, multisig_ai.key, &ms, sl_ai, recipient_ai)
}

// ---------------------------------------------------------------------------
// Tag 12: SpendingLimitUse (1-signer execution!)
// ---------------------------------------------------------------------------

fn ix_spending_limit_use(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 9 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let decimals = data[8];

    let mut it = accounts.iter();
    let member_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let sl_ai = next_account_info(&mut it)?;
    let vault_ai = next_account_info(&mut it)?;
    let dest_ai = next_account_info(&mut it)?;

    if !member_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ms = load_multisig(program_id, multisig_ai)?;
    if ms.is_member(member_ai.key).is_none() {
        return Err(SquadsError::NotAMember.into());
    }
    if sl_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let mut sl = SpendingLimit::unpack(&sl_ai.data.borrow())?;
    if sl.multisig != *multisig_ai.key {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_sl, sl_bump) = spending_limit_pda(program_id, multisig_ai.key, &sl.seed);
    if sl_ai.key != &expected_sl || sl.bump != sl_bump {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_vault, vault_bump) = vault_pda(program_id, multisig_ai.key, sl.vault_index);
    if vault_ai.key != &expected_vault {
        return Err(SquadsError::InvalidPda.into());
    }

    let now = Clock::get()?.unix_timestamp;
    sl.consume(member_ai.key, dest_ai.key, amount, now)?;
    sl.pack(&mut sl_ai.data.borrow_mut())?;

    let vault_idx = [sl.vault_index];
    let vault_bump_arr = [vault_bump];
    let vault_seeds: &[&[u8]] = &[
        SEED_PREFIX,
        SEED_VAULT,
        multisig_ai.key.as_ref(),
        &vault_idx,
        &vault_bump_arr,
    ];

    if sl.mint == Pubkey::default() {
        let sys_ai = next_account_info(&mut it)?;
        require_system_program(sys_ai)?;
        if decimals != 9 {
            return Err(SquadsError::DecimalsMismatch.into());
        }
        let ix = system_instruction::transfer(vault_ai.key, dest_ai.key, amount);
        invoke_signed(
            &ix,
            &[vault_ai.clone(), dest_ai.clone(), sys_ai.clone()],
            &[vault_seeds],
        )
    } else {
        let mint_ai = next_account_info(&mut it)?;
        let vault_ta_ai = next_account_info(&mut it)?;
        let dest_ta_ai = next_account_info(&mut it)?;
        let token_prog_ai = next_account_info(&mut it)?;
        if mint_ai.key != &sl.mint {
            return Err(SquadsError::InvalidMint.into());
        }
        if token_prog_ai.key != &spl_token::ID {
            return Err(SquadsError::BadTokenProgram.into());
        }
        if vault_ta_ai.owner != &spl_token::ID || dest_ta_ai.owner != &spl_token::ID {
            return Err(SquadsError::InvalidTokenAccount.into());
        }
        let dest_ta = spl_token::state::Account::unpack(&dest_ta_ai.data.borrow())
            .map_err(|_| SquadsError::InvalidTokenAccount)?;
        if dest_ta.owner != *dest_ai.key || dest_ta.mint != sl.mint {
            return Err(SquadsError::InvalidDestination.into());
        }
        let ix = spl_token::instruction::transfer_checked(
            &spl_token::ID,
            vault_ta_ai.key,
            mint_ai.key,
            dest_ta_ai.key,
            vault_ai.key,
            &[],
            amount,
            decimals,
        )?;
        invoke_signed(
            &ix,
            &[
                vault_ta_ai.clone(),
                mint_ai.clone(),
                dest_ta_ai.clone(),
                vault_ai.clone(),
                token_prog_ai.clone(),
            ],
            &[vault_seeds],
        )
    }
}

// ---------------------------------------------------------------------------
// Tag 13: TransactionBufferCreate
// ---------------------------------------------------------------------------

fn ix_tx_buffer_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let buffer_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    // [buffer_index:1, vault_index:1, final_buffer_hash:32, final_buffer_size:2, initial_chunk...]
    if data.len() < 36 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let buffer_index = data[0];
    let vault_index = data[1];
    let final_buffer_hash: [u8; 32] = data[2..34].try_into().unwrap();
    let final_buffer_size = u16::from_le_bytes(data[34..36].try_into().unwrap());
    let initial_chunk = &data[36..];

    validate_buffer_create(final_buffer_size, initial_chunk.len())?;

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;

    let (expected_pda, bump) =
        tx_buffer_pda(program_id, multisig_ai.key, creator_ai.key, buffer_index);
    if buffer_ai.key != &expected_pda {
        return Err(SquadsError::InvalidPda.into());
    }

    let space = TX_BUFFER_HEADER_SIZE + usize::from(final_buffer_size);
    let idx_arr = [buffer_index];
    create_pda_account(
        creator_ai,
        buffer_ai,
        system_ai,
        program_id,
        space,
        &[
            SEED_PREFIX,
            SEED_TX_BUFFER,
            multisig_ai.key.as_ref(),
            creator_ai.key.as_ref(),
            &idx_arr,
            &[bump],
        ],
    )?;

    let hdr = TransactionBufferHeader {
        multisig: *multisig_ai.key,
        creator: *creator_ai.key,
        buffer_index,
        vault_index,
        final_buffer_hash,
        final_buffer_size,
        written_len: initial_chunk.len() as u16,
        bump,
    };
    let mut dst = buffer_ai.data.borrow_mut();
    hdr.pack(&mut dst)?;
    if !initial_chunk.is_empty() {
        dst[TX_BUFFER_HEADER_SIZE..TX_BUFFER_HEADER_SIZE + initial_chunk.len()]
            .copy_from_slice(initial_chunk);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 14: TransactionBufferExtend
// ---------------------------------------------------------------------------

fn ix_tx_buffer_extend(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let buffer_ai = next_account_info(&mut it)?;

    if !creator_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if data.is_empty() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let buffer_index = data[0];
    let chunk = &data[1..];

    let _ms = load_multisig(program_id, multisig_ai)?;
    let mut hdr = load_tx_buffer(
        program_id,
        multisig_ai.key,
        creator_ai.key,
        buffer_index,
        buffer_ai,
    )?;
    let prev_len = usize::from(hdr.written_len);
    let next_len = validate_buffer_extend(&hdr, chunk.len())?;
    hdr.written_len = next_len;

    let mut dst = buffer_ai.data.borrow_mut();
    let start = TX_BUFFER_HEADER_SIZE + prev_len;
    let end = start + chunk.len();
    dst[start..end].copy_from_slice(chunk);
    hdr.pack(&mut dst)
}

// ---------------------------------------------------------------------------
// Tag 15: TransactionBufferClose
// ---------------------------------------------------------------------------

fn ix_tx_buffer_close(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 1 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let buffer_index = data[0];

    let mut it = accounts.iter();
    let closer_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let buffer_ai = next_account_info(&mut it)?;
    let recipient_ai = next_account_info(&mut it)?;

    if !closer_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ms = load_multisig(program_id, multisig_ai)?;
    if buffer_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let hdr = {
        let data_ref = buffer_ai.data.borrow();
        TransactionBufferHeader::unpack(&data_ref)?
    };
    if hdr.multisig != *multisig_ai.key || hdr.buffer_index != buffer_index {
        return Err(SquadsError::InvalidPda.into());
    }
    let (expected_pda, bump) =
        tx_buffer_pda(program_id, multisig_ai.key, &hdr.creator, buffer_index);
    if buffer_ai.key != &expected_pda || hdr.bump != bump {
        return Err(SquadsError::InvalidPda.into());
    }

    let is_creator = closer_ai.key == &hdr.creator;
    let is_rent_collector =
        ms.rent_collector != Pubkey::default() && closer_ai.key == &ms.rent_collector;
    if !is_creator && !is_rent_collector {
        return Err(SquadsError::Unauthorized.into());
    }
    let recipient_ok = recipient_ai.key == &hdr.creator
        || (ms.rent_collector != Pubkey::default() && recipient_ai.key == &ms.rent_collector);
    if !recipient_ok {
        return Err(SquadsError::Unauthorized.into());
    }

    close_pda_account(buffer_ai, recipient_ai)
}

// ---------------------------------------------------------------------------
// Tag 16: VaultTransactionCreateFromBuffer
// ---------------------------------------------------------------------------

fn ix_vault_tx_create_from_buffer(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 1 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let buffer_index = data[0];

    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let buffer_ai = next_account_info(&mut it)?;
    let tx_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    let mut ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;

    let (hdr, instructions) = {
        let hdr = load_tx_buffer(
            program_id,
            multisig_ai.key,
            creator_ai.key,
            buffer_index,
            buffer_ai,
        )?;
        let buf_data = buffer_ai.data.borrow();
        let end = TX_BUFFER_HEADER_SIZE + usize::from(hdr.final_buffer_size);
        let payload = &buf_data[TX_BUFFER_HEADER_SIZE..end];
        verify_buffer_complete_and_hash(&hdr, payload)?;
        let (ixs, consumed) = parse_stored_instructions(payload)?;
        if consumed != payload.len() {
            return Err(SquadsError::InvalidTransactionMessage.into());
        }
        (hdr, ixs)
    };

    let tx_index = ms
        .transaction_index
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, tx_index);
    if tx_ai.key != &expected_tx {
        return Err(SquadsError::InvalidPda.into());
    }
    let (_, vault_bump) = vault_pda(program_id, multisig_ai.key, hdr.vault_index);

    let vtx = VaultTransaction {
        multisig: *multisig_ai.key,
        creator: *creator_ai.key,
        index: tx_index,
        vault_index: hdr.vault_index,
        vault_bump,
        bump: tx_bump,
        instructions,
    };
    let space = vtx.packed_len();
    let tx_index_bytes = tx_index.to_le_bytes();
    create_pda_account(
        creator_ai,
        tx_ai,
        system_ai,
        program_id,
        space,
        &[
            SEED_PREFIX,
            b"transaction",
            multisig_ai.key.as_ref(),
            &tx_index_bytes,
            &[tx_bump],
        ],
    )?;

    vtx.pack(&mut tx_ai.data.borrow_mut())?;
    ms.transaction_index = tx_index;
    ms.invariant()?;
    ms.pack(&mut multisig_ai.data.borrow_mut())?;

    close_pda_account(buffer_ai, creator_ai)
}

// ---------------------------------------------------------------------------
// Tag 17: BatchCreate
// ---------------------------------------------------------------------------

fn ix_batch_create(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 1 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let vault_index = data[0];

    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let batch_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    let mut ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;

    let tx_index = ms
        .transaction_index
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    let (expected_batch, batch_bump) = batch_pda(program_id, multisig_ai.key, tx_index);
    if batch_ai.key != &expected_batch {
        return Err(SquadsError::InvalidPda.into());
    }
    let (_, vault_bump) = vault_pda(program_id, multisig_ai.key, vault_index);

    let tx_index_bytes = tx_index.to_le_bytes();
    create_pda_account(
        creator_ai,
        batch_ai,
        system_ai,
        program_id,
        BATCH_SIZE,
        &[
            SEED_PREFIX,
            SEED_BATCH,
            multisig_ai.key.as_ref(),
            &tx_index_bytes,
            &[batch_bump],
        ],
    )?;

    let batch = Batch {
        multisig: *multisig_ai.key,
        creator: *creator_ai.key,
        index: tx_index,
        vault_index,
        vault_bump,
        size: 0,
        executed_transaction_index: 0,
        bump: batch_bump,
    };
    batch.pack(&mut batch_ai.data.borrow_mut())?;
    ms.transaction_index = tx_index;
    ms.invariant()?;
    ms.pack(&mut multisig_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 18: BatchAddTransaction
// ---------------------------------------------------------------------------

fn ix_batch_add_tx(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() < 9 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let batch_index = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let (instructions, consumed) = parse_stored_instructions(&data[8..])?;
    if 8 + consumed != data.len() {
        return Err(SquadsError::InvalidTransactionMessage.into());
    }

    let mut it = accounts.iter();
    let creator_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let batch_ai = next_account_info(&mut it)?;
    let batch_tx_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;
    let system_ai = next_account_info(&mut it)?;

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, creator_ai, PERM_INITIATE)?;
    let mut batch = load_batch(program_id, multisig_ai.key, batch_index, batch_ai)?;

    // Verify Proposal does not exist yet or is still Draft.
    let (expected_proposal, _) = proposal_pda(program_id, multisig_ai.key, batch_index);
    if proposal_ai.key != &expected_proposal {
        return Err(SquadsError::InvalidPda.into());
    }
    let proposal_status = if proposal_ai.owner == program_id || !proposal_ai.data_is_empty() {
        let proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
        if proposal.transaction_index != batch_index {
            return Err(SquadsError::InvalidTransactionIndex.into());
        }
        Some(proposal.status)
    } else if proposal_ai.owner != &system_program::ID {
        return Err(SquadsError::InvalidAccountOwner.into());
    } else {
        None
    };
    check_batch_add_allowed(proposal_status)?;

    let next_tx_idx = batch
        .size
        .checked_add(1)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    let (expected_btx, btx_bump) =
        batch_tx_pda(program_id, multisig_ai.key, batch_index, next_tx_idx);
    if batch_tx_ai.key != &expected_btx {
        return Err(SquadsError::InvalidPda.into());
    }

    let btx = BatchTransaction {
        multisig: *multisig_ai.key,
        batch_index,
        transaction_index: next_tx_idx,
        bump: btx_bump,
        instructions,
    };
    let space = btx.packed_len();
    let batch_index_bytes = batch_index.to_le_bytes();
    let tx_idx_bytes = next_tx_idx.to_le_bytes();
    create_pda_account(
        creator_ai,
        batch_tx_ai,
        system_ai,
        program_id,
        space,
        &[
            SEED_PREFIX,
            SEED_BATCH_TX,
            multisig_ai.key.as_ref(),
            &batch_index_bytes,
            &tx_idx_bytes,
            &[btx_bump],
        ],
    )?;

    btx.pack(&mut batch_tx_ai.data.borrow_mut())?;
    batch.size = next_tx_idx;
    batch.pack(&mut batch_ai.data.borrow_mut())
}

// ---------------------------------------------------------------------------
// Tag 19: BatchExecuteTransaction
// ---------------------------------------------------------------------------

fn ix_batch_execute_tx(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 8 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let batch_index = u64::from_le_bytes(data[0..8].try_into().unwrap());
    if accounts.len() < 5 {
        return Err(SquadsError::MissingAccount.into());
    }
    let member_ai = &accounts[0];
    let multisig_ai = &accounts[1];
    let proposal_ai = &accounts[2];
    let batch_ai = &accounts[3];
    let batch_tx_ai = &accounts[4];
    let remaining = &accounts[5..];

    let ms = load_multisig(program_id, multisig_ai)?;
    require_member_perm(&ms, member_ai, PERM_EXECUTE)?;

    let mut batch = load_batch(program_id, multisig_ai.key, batch_index, batch_ai)?;
    let mut proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    let now = Clock::get()?.unix_timestamp;
    let next_idx = check_batch_executable(&ms, &proposal, &batch, now)?;

    let btx = load_batch_tx(program_id, multisig_ai.key, batch_index, next_idx, batch_tx_ai)?;
    let (vault_key, expected_vault_bump) = vault_pda(program_id, multisig_ai.key, batch.vault_index);
    if batch.vault_bump != expected_vault_bump {
        return Err(SquadsError::InvalidPda.into());
    }

    // Re-entrancy guard: persist Executing + next index before invoking CPI.
    if proposal.status != STATUS_EXECUTING {
        proposal.status = STATUS_EXECUTING;
        proposal.status_timestamp = now;
        proposal.pack(&mut proposal_ai.data.borrow_mut())?;
    }
    batch.executed_transaction_index = next_idx;
    batch.pack(&mut batch_ai.data.borrow_mut())?;

    execute_stored_instructions(
        multisig_ai.key,
        &vault_key,
        batch.vault_index,
        batch.vault_bump,
        &btx.instructions,
        &[proposal_ai.key, batch_ai.key, batch_tx_ai.key, multisig_ai.key],
        remaining,
    )?;

    if next_idx == batch.size {
        proposal.status = STATUS_EXECUTED;
        proposal.status_timestamp = Clock::get()?.unix_timestamp;
        proposal.pack(&mut proposal_ai.data.borrow_mut())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 20: ProposalClose
// ---------------------------------------------------------------------------

fn ix_proposal_close(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 8 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let tx_index = u64::from_le_bytes(data[0..8].try_into().unwrap());

    let mut it = accounts.iter();
    let closer_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;
    let recipient_ai = next_account_info(&mut it)?;

    if !closer_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ms = load_multisig(program_id, multisig_ai)?;
    let is_member = ms.is_member(closer_ai.key).is_some();
    let is_rent_collector =
        ms.rent_collector != Pubkey::default() && closer_ai.key == &ms.rent_collector;
    if !is_member && !is_rent_collector {
        return Err(SquadsError::Unauthorized.into());
    }

    let proposal = load_proposal(program_id, multisig_ai.key, proposal_ai)?;
    if proposal.transaction_index != tx_index {
        return Err(SquadsError::InvalidTransactionIndex.into());
    }
    check_proposal_closable(&ms, &proposal)?;

    let expected_recipient = proposal_rent_recipient(&ms);
    if recipient_ai.key != &expected_recipient {
        return Err(SquadsError::Unauthorized.into());
    }

    close_pda_account(proposal_ai, recipient_ai)
}

// ---------------------------------------------------------------------------
// Shared close helpers for Tags 21 & 22
// ---------------------------------------------------------------------------

fn require_close_authority_and_recipient(
    ms: &Multisig,
    closer_ai: &AccountInfo,
    recipient_ai: &AccountInfo,
) -> ProgramResult {
    if !closer_ai.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let expected_recipient = proposal_rent_recipient(ms);
    let is_member = ms.is_member(closer_ai.key).is_some();
    if !is_member && *closer_ai.key != expected_recipient {
        return Err(SquadsError::Unauthorized.into());
    }
    if *recipient_ai.key != expected_recipient {
        return Err(SquadsError::Unauthorized.into());
    }
    Ok(())
}

fn check_and_maybe_close_proposal<'a>(
    program_id: &Pubkey,
    multisig_key: &Pubkey,
    ms: &Multisig,
    tx_index: u64,
    proposal_ai: &AccountInfo<'a>,
    recipient_ai: &AccountInfo<'a>,
    close_if_open: bool,
) -> ProgramResult {
    let (expected_proposal, _) = proposal_pda(program_id, multisig_key, tx_index);
    if proposal_ai.key != &expected_proposal {
        return Err(SquadsError::InvalidPda.into());
    }
    if proposal_ai.owner == &system_program::ID && proposal_ai.data_is_empty() {
        return Ok(());
    }
    let proposal = load_proposal(program_id, multisig_key, proposal_ai)?;
    if proposal.transaction_index != tx_index {
        return Err(SquadsError::InvalidTransactionIndex.into());
    }
    check_proposal_closable(ms, &proposal)?;
    if close_if_open {
        close_pda_account(proposal_ai, recipient_ai)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 21: VaultTransactionAccountsClose
// ---------------------------------------------------------------------------

fn ix_vault_tx_accounts_close(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 8 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let tx_index = u64::from_le_bytes(data[0..8].try_into().unwrap());

    let mut it = accounts.iter();
    let closer_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;
    let vault_tx_ai = next_account_info(&mut it)?;
    let recipient_ai = next_account_info(&mut it)?;

    let ms = load_multisig(program_id, multisig_ai)?;
    require_close_authority_and_recipient(&ms, closer_ai, recipient_ai)?;

    if vault_tx_ai.owner != program_id {
        return Err(SquadsError::InvalidAccountOwner.into());
    }
    let (expected_tx, tx_bump) = transaction_pda(program_id, multisig_ai.key, tx_index);
    {
        let vtx = VaultTransaction::unpack(&vault_tx_ai.data.borrow())?;
        if vtx.multisig != *multisig_ai.key
            || vtx.index != tx_index
            || vault_tx_ai.key != &expected_tx
            || vtx.bump != tx_bump
        {
            return Err(SquadsError::InvalidPda.into());
        }
    }

    check_and_maybe_close_proposal(
        program_id,
        multisig_ai.key,
        &ms,
        tx_index,
        proposal_ai,
        recipient_ai,
        true,
    )?;
    close_pda_account(vault_tx_ai, recipient_ai)?;
    msg!(
        "PQ_SQUADS_VTX_CLOSE:{}:{}:{}",
        multisig_ai.key,
        tx_index,
        recipient_ai.key
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tag 22: BatchAccountsClose
// ---------------------------------------------------------------------------

fn ix_batch_accounts_close(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 12 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let batch_index = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let batch_tx_idx = u32::from_le_bytes(data[8..12].try_into().unwrap());

    let mut it = accounts.iter();
    let closer_ai = next_account_info(&mut it)?;
    let multisig_ai = next_account_info(&mut it)?;
    let proposal_ai = next_account_info(&mut it)?;
    let batch_ai = next_account_info(&mut it)?;

    let ms = load_multisig(program_id, multisig_ai)?;
    if batch_tx_idx == 0 {
        let recipient_ai = next_account_info(&mut it)?;
        require_close_authority_and_recipient(&ms, closer_ai, recipient_ai)?;
        let _batch = load_batch(program_id, multisig_ai.key, batch_index, batch_ai)?;
        check_and_maybe_close_proposal(
            program_id,
            multisig_ai.key,
            &ms,
            batch_index,
            proposal_ai,
            recipient_ai,
            true,
        )?;
        close_pda_account(batch_ai, recipient_ai)?;
        msg!(
            "PQ_SQUADS_BATCH_CLOSE:{}:{}:{}:{}",
            multisig_ai.key,
            batch_index,
            batch_tx_idx,
            recipient_ai.key
        );
    } else {
        let batch_tx_ai = next_account_info(&mut it)?;
        let recipient_ai = next_account_info(&mut it)?;
        require_close_authority_and_recipient(&ms, closer_ai, recipient_ai)?;

        let (expected_batch, _) = batch_pda(program_id, multisig_ai.key, batch_index);
        if batch_ai.key != &expected_batch {
            return Err(SquadsError::InvalidPda.into());
        }
        if batch_ai.owner == program_id || !batch_ai.data_is_empty() {
            let _batch = load_batch(program_id, multisig_ai.key, batch_index, batch_ai)?;
        } else if batch_ai.owner != &system_program::ID {
            return Err(SquadsError::InvalidAccountOwner.into());
        }

        let _btx = load_batch_tx(program_id, multisig_ai.key, batch_index, batch_tx_idx, batch_tx_ai)?;
        check_and_maybe_close_proposal(
            program_id,
            multisig_ai.key,
            &ms,
            batch_index,
            proposal_ai,
            recipient_ai,
            false,
        )?;
        close_pda_account(batch_tx_ai, recipient_ai)?;
        msg!(
            "PQ_SQUADS_BATCH_CLOSE:{}:{}:{}:{}",
            multisig_ai.key,
            batch_index,
            batch_tx_idx,
            recipient_ai.key
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Comprehensive unit tests (full M-of-N Squads v4 lifecycle)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use state::{
        DAY_SECS, DISC_CONFIG_TX, DISC_MULTISIG, DISC_PROPOSAL, DISC_SPENDING_LIMIT,
        DISC_VAULT_TX, PERM_ALL, PERIOD_DAY, PERIOD_MONTH, PERIOD_ONE_TIME, PERIOD_WEEK,
        STATUS_CANCELLED, STATUS_REJECTED, StoredAccountMeta, StoredInstruction, WEEK_SECS,
        MONTH_SECS,
    };

    /// Deterministic off-curve PDA simulating a SIMD-0759 ML-DSA-44 address.
    fn pq_pubkey(tag: u8) -> Pubkey {
        let (addr, _) = Pubkey::find_program_address(&[b"typed-signer", &[1u8], &[tag; 32]], &system_program::ID);
        addr
    }

    fn make_2of3_multisig() -> (Multisig, Pubkey, Pubkey, Pubkey) {
        let m1 = pq_pubkey(1);
        let m2 = pq_pubkey(2);
        let m3 = pq_pubkey(3);
        let ms = build_multisig_from_args(
            m1,
            42,
            Pubkey::default(),
            2,
            60, // 60s time_lock
            Pubkey::default(),
            254,
            vec![
                Member { key: m1, permissions: PERM_ALL },
                Member { key: m2, permissions: PERM_ALL },
                Member { key: m3, permissions: PERM_ALL },
            ],
        )
        .unwrap();
        (ms, m1, m2, m3)
    }

    #[test]
    fn multisig_create_validates_invariants_and_accepts_off_curve_pq_keys() {
        let (ms, m1, m2, m3) = make_2of3_multisig();
        assert!(!m1.is_on_curve());
        assert!(!m2.is_on_curve());
        assert!(!m3.is_on_curve());
        assert_eq!(ms.members.len(), 3);
        assert_eq!(ms.cutoff().unwrap(), 2); // 3 - 2 + 1 = 2

        // Duplicate member rejected.
        let dup = build_multisig_from_args(
            m1,
            1,
            Pubkey::default(),
            1,
            0,
            Pubkey::default(),
            255,
            vec![
                Member { key: m1, permissions: PERM_ALL },
                Member { key: m1, permissions: PERM_ALL },
            ],
        );
        assert_eq!(dup.unwrap_err(), SquadsError::DuplicateMember);

        // Zero threshold rejected.
        let zero_thr = build_multisig_from_args(
            m1,
            1,
            Pubkey::default(),
            0,
            0,
            Pubkey::default(),
            255,
            vec![Member { key: m1, permissions: PERM_ALL }],
        );
        assert_eq!(zero_thr.unwrap_err(), SquadsError::InvalidThreshold);

        // Threshold > voters rejected.
        let high_thr = build_multisig_from_args(
            m1,
            1,
            Pubkey::default(),
            2,
            0,
            Pubkey::default(),
            255,
            vec![Member { key: m1, permissions: PERM_ALL }],
        );
        assert_eq!(high_thr.unwrap_err(), SquadsError::InvalidThreshold);

        // Unknown permission bit rejected.
        let bad_perm = build_multisig_from_args(
            m1,
            1,
            Pubkey::default(),
            1,
            0,
            Pubkey::default(),
            255,
            vec![Member { key: m1, permissions: 8 }],
        );
        assert_eq!(bad_perm.unwrap_err(), SquadsError::UnknownPermission);

        // Roundtrip binary pack/unpack.
        let mut buf = vec![0u8; MULTISIG_SIZE];
        ms.pack(&mut buf).unwrap();
        assert_eq!(&buf[..8], DISC_MULTISIG);
        let decoded = Multisig::unpack(&buf).unwrap();
        assert_eq!(decoded, ms);
    }

    #[test]
    fn full_2of3_lifecycle_approve_timelock_execute_and_guards() {
        let (mut ms, m1, m2, m3) = make_2of3_multisig();
        let outsider = pq_pubkey(99);
        ms.transaction_index = 1;

        let mut proposal = Proposal {
            multisig: Pubkey::new_unique(),
            transaction_index: 1,
            status: STATUS_ACTIVE,
            status_timestamp: 1_000,
            bump: 253,
            approved: vec![],
            rejected: vec![],
            cancelled: vec![],
        };

        // Non-member vote rejected.
        assert_eq!(
            apply_vote(&ms, &mut proposal, &outsider, VoteKind::Approve, 1_010).unwrap_err(),
            SquadsError::NotAMember
        );

        // Member with Initiate-only cannot vote.
        let mut ms_limited = ms.clone();
        ms_limited.members.iter_mut().find(|m| m.key == m3).unwrap().permissions = PERM_INITIATE;
        assert_eq!(
            apply_vote(&ms_limited, &mut proposal, &m3, VoteKind::Approve, 1_010).unwrap_err(),
            SquadsError::Unauthorized
        );

        // First approval stays Active.
        apply_vote(&ms, &mut proposal, &m1, VoteKind::Approve, 1_010).unwrap();
        assert_eq!(proposal.status, STATUS_ACTIVE);
        assert_eq!(proposal.approved.len(), 1);

        // Double vote by m1 rejected.
        assert_eq!(
            apply_vote(&ms, &mut proposal, &m1, VoteKind::Approve, 1_015).unwrap_err(),
            SquadsError::AlreadyApproved
        );

        // Cannot execute while Active.
        assert_eq!(
            check_executable(&ms, &proposal, 1, 1_020).unwrap_err(),
            SquadsError::InvalidProposalStatus
        );

        // Second approval transitions to Approved at t=1_020.
        apply_vote(&ms, &mut proposal, &m2, VoteKind::Approve, 1_020).unwrap();
        assert_eq!(proposal.status, STATUS_APPROVED);
        assert_eq!(proposal.status_timestamp, 1_020);

        // Time lock (60s) blocks early execution.
        assert_eq!(
            check_executable(&ms, &proposal, 1, 1_079).unwrap_err(),
            SquadsError::TimeLockNotReleased
        );
        // Execution allowed once now >= 1_020 + 60.
        check_executable(&ms, &proposal, 1, 1_080).unwrap();

        // Proposal pack/unpack roundtrip.
        let mut pbuf = vec![0u8; PROPOSAL_SIZE];
        proposal.pack(&mut pbuf).unwrap();
        assert_eq!(&pbuf[..8], DISC_PROPOSAL);
        assert_eq!(Proposal::unpack(&pbuf).unwrap(), proposal);

        // Cancel threshold requires 2 votes on Approved proposal.
        apply_vote(&ms, &mut proposal, &m1, VoteKind::Cancel, 1_085).unwrap();
        assert_eq!(proposal.status, STATUS_APPROVED);
        assert_eq!(
            apply_vote(&ms, &mut proposal, &m1, VoteKind::Cancel, 1_086).unwrap_err(),
            SquadsError::AlreadyCancelled
        );
        apply_vote(&ms, &mut proposal, &m3, VoteKind::Cancel, 1_090).unwrap();
        assert_eq!(proposal.status, STATUS_CANCELLED);
    }

    #[test]
    fn rejection_cutoff_and_vote_switching() {
        let (mut ms, m1, m2, m3) = make_2of3_multisig();
        ms.transaction_index = 1;
        let mut proposal = Proposal {
            multisig: Pubkey::new_unique(),
            transaction_index: 1,
            status: STATUS_ACTIVE,
            status_timestamp: 100,
            bump: 252,
            approved: vec![],
            rejected: vec![],
            cancelled: vec![],
        };

        // m1 approves, then switches to reject -> removed from approved.
        apply_vote(&ms, &mut proposal, &m1, VoteKind::Approve, 101).unwrap();
        assert_eq!(proposal.approved.len(), 1);
        apply_vote(&ms, &mut proposal, &m1, VoteKind::Reject, 102).unwrap();
        assert_eq!(proposal.approved.len(), 0);
        assert_eq!(proposal.rejected.len(), 1);
        assert_eq!(proposal.status, STATUS_ACTIVE);

        // Double reject fails.
        assert_eq!(
            apply_vote(&ms, &mut proposal, &m1, VoteKind::Reject, 103).unwrap_err(),
            SquadsError::AlreadyRejected
        );

        // Second reject hits cutoff (3 - 2 + 1 = 2) -> Rejected.
        apply_vote(&ms, &mut proposal, &m2, VoteKind::Reject, 104).unwrap();
        assert_eq!(proposal.status, STATUS_REJECTED);

        // Further approve on Rejected proposal fails.
        assert_eq!(
            apply_vote(&ms, &mut proposal, &m3, VoteKind::Approve, 105).unwrap_err(),
            SquadsError::InvalidProposalStatus
        );
    }

    #[test]
    fn config_change_invalidates_stale_proposals() {
        let (mut ms, m1, m2, _m3) = make_2of3_multisig();
        ms.transaction_index = 2;

        // Proposal 1 is already Approved before config change at tx 2.
        let p1 = Proposal {
            multisig: Pubkey::new_unique(),
            transaction_index: 1,
            status: STATUS_APPROVED,
            status_timestamp: 100,
            bump: 250,
            approved: vec![m1, m2],
            rejected: vec![],
            cancelled: vec![],
        };

        // Apply ChangeThreshold 2 -> 3.
        let changed = apply_non_pda_config_action(
            &mut ms,
            &ConfigAction::ChangeThreshold { new_threshold: 3 },
        )
        .unwrap();
        assert!(changed);
        ms.invalidate_prior_transactions();
        ms.invariant().unwrap();
        assert_eq!(ms.stale_transaction_index, 2);

        // Proposal 1 (index 1 <= stale 2) is now blocked from execution!
        assert_eq!(
            check_executable(&ms, &p1, 1, 500).unwrap_err(),
            SquadsError::StaleProposal
        );

        // Active proposal 2 (index 2 <= stale 2) is blocked from voting!
        let mut p2 = Proposal {
            multisig: p1.multisig,
            transaction_index: 2,
            status: STATUS_ACTIVE,
            status_timestamp: 200,
            bump: 249,
            approved: vec![],
            rejected: vec![],
            cancelled: vec![],
        };
        assert_eq!(
            apply_vote(&ms, &mut p2, &m1, VoteKind::Approve, 500).unwrap_err(),
            SquadsError::StaleProposal
        );

        // Rent collector change does NOT invalidate consensus.
        let rent_changed = apply_non_pda_config_action(
            &mut ms,
            &ConfigAction::SetRentCollector {
                new_rent_collector: pq_pubkey(55),
            },
        )
        .unwrap();
        assert!(!rent_changed);

        // Threshold > voters fails invariant.
        apply_non_pda_config_action(
            &mut ms,
            &ConfigAction::ChangeThreshold { new_threshold: 4 },
        )
        .unwrap();
        assert_eq!(ms.invariant().unwrap_err(), SquadsError::InvalidThreshold);
    }

    #[test]
    fn spending_limit_cap_allowlist_and_period_reset() {
        let ms_key = Pubkey::new_unique();
        let seed = Pubkey::new_unique();
        let member = pq_pubkey(10);
        let other = pq_pubkey(11);
        let allowed_dest = pq_pubkey(20);
        let bad_dest = pq_pubkey(21);

        let mut sl = build_spending_limit(
            ms_key,
            seed,
            0,
            Pubkey::default(),
            1_000_000_000, // 1 PQSOL / day
            PERIOD_DAY,
            251,
            vec![member],
            vec![allowed_dest],
            10_000,
        )
        .unwrap();

        // Non-allowlisted member rejected.
        assert_eq!(
            sl.consume(&other, &allowed_dest, 100, 10_001).unwrap_err(),
            SquadsError::Unauthorized
        );
        // Non-allowlisted destination rejected.
        assert_eq!(
            sl.consume(&member, &bad_dest, 100, 10_001).unwrap_err(),
            SquadsError::InvalidDestination
        );

        // Spend 0.6 then 0.4 succeeds; extra 1 lamport fails.
        sl.consume(&member, &allowed_dest, 600_000_000, 10_050).unwrap();
        sl.consume(&member, &allowed_dest, 400_000_000, 10_100).unwrap();
        assert_eq!(sl.remaining_amount, 0);
        assert_eq!(
            sl.consume(&member, &allowed_dest, 1, 10_000 + DAY_SECS - 1).unwrap_err(),
            SquadsError::SpendingLimitExceeded
        );

        // After 1 day elapsed, auto-resets remaining_amount to 1 PQSOL and advances last_reset!
        sl.consume(&member, &allowed_dest, 250_000_000, 10_000 + DAY_SECS).unwrap();
        assert_eq!(sl.remaining_amount, 750_000_000);
        assert_eq!(sl.last_reset, 10_000 + DAY_SECS);

        // Multi-period jump (3 days) advances last_reset cleanly by 3 * DAY_SECS.
        sl.consume(&member, &allowed_dest, 100_000_000, 10_000 + 4 * DAY_SECS + 500).unwrap();
        assert_eq!(sl.remaining_amount, 900_000_000);
        assert_eq!(sl.last_reset, 10_000 + 4 * DAY_SECS);

        // OneTime limit never resets.
        let mut once = build_spending_limit(
            ms_key,
            Pubkey::new_unique(),
            0,
            Pubkey::default(),
            500,
            PERIOD_ONE_TIME,
            250,
            vec![member],
            vec![],
            0,
        )
        .unwrap();
        once.consume(&member, &bad_dest, 500, 1).unwrap();
        assert_eq!(
            once.consume(&member, &bad_dest, 1, 10 * MONTH_SECS).unwrap_err(),
            SquadsError::SpendingLimitExceeded
        );

        // Week and Month durations match Squads v4 exactly.
        assert_eq!(state::period_to_seconds(PERIOD_WEEK).unwrap(), Some(WEEK_SECS));
        assert_eq!(state::period_to_seconds(PERIOD_MONTH).unwrap(), Some(MONTH_SECS));

        // Roundtrip pack/unpack.
        let mut sbuf = vec![0u8; SPENDING_LIMIT_SIZE];
        sl.pack(&mut sbuf).unwrap();
        assert_eq!(&sbuf[..8], DISC_SPENDING_LIMIT);
        assert_eq!(SpendingLimit::unpack(&sbuf).unwrap(), sl);
    }

    #[test]
    fn vault_and_config_tx_roundtrip_encoding() {
        let program_id = Pubkey::new_unique();
        let ms = Pubkey::new_unique();
        let creator = pq_pubkey(1);
        let dest = pq_pubkey(2);

        let vtx = VaultTransaction {
            multisig: ms,
            creator,
            index: 7,
            vault_index: 0,
            vault_bump: 254,
            bump: 253,
            instructions: vec![StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![
                    StoredAccountMeta {
                        pubkey: vault_pda(&program_id, &ms, 0).0,
                        is_signer: true,
                        is_writable: true,
                    },
                    StoredAccountMeta {
                        pubkey: dest,
                        is_signer: false,
                        is_writable: true,
                    },
                ],
                data: vec![2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0],
            }],
        };
        let mut vbuf = vec![0u8; vtx.packed_len()];
        vtx.pack(&mut vbuf).unwrap();
        assert_eq!(&vbuf[..8], DISC_VAULT_TX);
        assert_eq!(VaultTransaction::unpack(&vbuf).unwrap(), vtx);

        let ctx = ConfigTransaction {
            multisig: ms,
            creator,
            index: 8,
            bump: 252,
            actions: vec![
                ConfigAction::AddMember {
                    key: pq_pubkey(3),
                    permissions: PERM_ALL,
                },
                ConfigAction::ChangeThreshold { new_threshold: 2 },
                ConfigAction::SetTimeLock { new_time_lock: 120 },
                ConfigAction::SetRentCollector {
                    new_rent_collector: creator,
                },
                ConfigAction::AddSpendingLimit {
                    seed: Pubkey::new_unique(),
                    vault_index: 0,
                    mint: Pubkey::default(),
                    amount: 5_000_000_000,
                    period: PERIOD_WEEK,
                    members: vec![creator],
                    destinations: vec![dest],
                },
                ConfigAction::RemoveSpendingLimit {
                    spending_limit: Pubkey::new_unique(),
                },
            ],
        };
        let mut cbuf = vec![0u8; ctx.packed_len()];
        ctx.pack(&mut cbuf).unwrap();
        assert_eq!(&cbuf[..8], DISC_CONFIG_TX);
        assert_eq!(ConfigTransaction::unpack(&cbuf).unwrap(), ctx);
    }

    #[test]
    fn pda_derivation_is_deterministic() {
        let pid = Pubkey::new_unique();
        let creator = pq_pubkey(42);
        let (ms1, b1) = multisig_pda(&pid, &creator, 1);
        let (ms2, b2) = multisig_pda(&pid, &creator, 2);
        assert_ne!(ms1, ms2);
        assert_eq!(multisig_pda(&pid, &creator, 1), (ms1, b1));
        assert_ne!(b1, 0);
        let _ = b2;

        let (v0, _) = vault_pda(&pid, &ms1, 0);
        let (v1, _) = vault_pda(&pid, &ms1, 1);
        assert_ne!(v0, v1);

        let (p1, _) = proposal_pda(&pid, &ms1, 1);
        let (t1, _) = transaction_pda(&pid, &ms1, 1);
        assert_ne!(p1, t1);

        let (sl1, _) = spending_limit_pda(&pid, &ms1, &creator);
        assert_ne!(sl1, ms1);

        let (bf0, bfb0) = tx_buffer_pda(&pid, &ms1, &creator, 0);
        let (bf1, _) = tx_buffer_pda(&pid, &ms1, &creator, 1);
        assert_ne!(bf0, bf1);
        assert_eq!(tx_buffer_pda(&pid, &ms1, &creator, 0), (bf0, bfb0));

        let (bt1, btb1) = batch_pda(&pid, &ms1, 1);
        let (bt2, _) = batch_pda(&pid, &ms1, 2);
        assert_ne!(bt1, bt2);
        assert_eq!(batch_pda(&pid, &ms1, 1), (bt1, btb1));

        let (btx1, _) = batch_tx_pda(&pid, &ms1, 1, 1);
        let (btx2, _) = batch_tx_pda(&pid, &ms1, 1, 2);
        assert_ne!(btx1, btx2);
    }

    #[test]
    fn tx_buffer_chunking_sha256_verification_and_guards() {
        use state::{DISC_TX_BUFFER, write_stored_instructions, serialized_instructions_len};

        let ms_key = Pubkey::new_unique();
        let creator = pq_pubkey(7);
        let dest = pq_pubkey(8);

        // Build a large multi-ix payload (> 1,500 B, <= 4,096 B) that cannot fit in 1 ML-DSA-44 tx.
        let big_ixs = vec![
            StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![
                    StoredAccountMeta {
                        pubkey: creator,
                        is_signer: true,
                        is_writable: true,
                    },
                    StoredAccountMeta {
                        pubkey: dest,
                        is_signer: false,
                        is_writable: true,
                    },
                ],
                data: vec![0xAB; 900],
            },
            StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![StoredAccountMeta {
                    pubkey: dest,
                    is_signer: false,
                    is_writable: true,
                }],
                data: vec![0xCD; 900],
            },
        ];
        let payload_len = serialized_instructions_len(&big_ixs);
        assert!(payload_len > 1_800 && payload_len <= MAX_TX_BUFFER_SIZE);
        let mut payload = vec![0u8; payload_len];
        let written = write_stored_instructions(&big_ixs, &mut payload);
        assert_eq!(written, payload_len);
        let expected_hash = sha256_hash(&payload).to_bytes();

        // Size validation.
        assert_eq!(
            validate_buffer_create(0, 0).unwrap_err(),
            SquadsError::InvalidBufferSize
        );
        assert_eq!(
            validate_buffer_create((MAX_TX_BUFFER_SIZE + 1) as u16, 0).unwrap_err(),
            SquadsError::InvalidBufferSize
        );
        assert_eq!(
            validate_buffer_create(100, 101).unwrap_err(),
            SquadsError::BufferOverflow
        );
        validate_buffer_create(payload_len as u16, 600).unwrap();

        // Pack/unpack header roundtrip.
        let mut buf_acct = vec![0u8; TX_BUFFER_HEADER_SIZE + payload_len];
        let mut hdr = TransactionBufferHeader {
            multisig: ms_key,
            creator,
            buffer_index: 3,
            vault_index: 0,
            final_buffer_hash: expected_hash,
            final_buffer_size: payload_len as u16,
            written_len: 0,
            bump: 251,
        };
        hdr.pack(&mut buf_acct).unwrap();
        assert_eq!(&buf_acct[..8], DISC_TX_BUFFER);
        assert_eq!(TransactionBufferHeader::unpack(&buf_acct).unwrap(), hdr);

        // Append in 600 B chunks.
        let mut off = 0usize;
        for chunk in payload.chunks(600) {
            let next_len = validate_buffer_extend(&hdr, chunk.len()).unwrap();
            buf_acct[TX_BUFFER_HEADER_SIZE + off..TX_BUFFER_HEADER_SIZE + off + chunk.len()]
                .copy_from_slice(chunk);
            off += chunk.len();
            hdr.written_len = next_len;
            hdr.pack(&mut buf_acct).unwrap();

            if off < payload_len {
                // Incomplete buffer must fail verification.
                assert_eq!(
                    verify_buffer_complete_and_hash(
                        &hdr,
                        &buf_acct[TX_BUFFER_HEADER_SIZE..TX_BUFFER_HEADER_SIZE + payload_len]
                    )
                    .unwrap_err(),
                    SquadsError::BufferNotComplete
                );
            }
        }

        // Empty chunk and overflow rejected.
        assert_eq!(
            validate_buffer_extend(&hdr, 0).unwrap_err(),
            SquadsError::InvalidInstruction
        );
        assert_eq!(
            validate_buffer_extend(&hdr, 1).unwrap_err(),
            SquadsError::BufferOverflow
        );

        // Complete + matching SHA-256 passes & parses back identically!
        let stored = &buf_acct[TX_BUFFER_HEADER_SIZE..TX_BUFFER_HEADER_SIZE + payload_len];
        verify_buffer_complete_and_hash(&hdr, stored).unwrap();
        let (parsed, consumed) = parse_stored_instructions(stored).unwrap();
        assert_eq!(consumed, payload_len);
        assert_eq!(parsed, big_ixs);

        // Flipping a single bit causes SHA-256 mismatch.
        let mut tampered = stored.to_vec();
        tampered[42] ^= 0x01;
        assert_eq!(
            verify_buffer_complete_and_hash(&hdr, &tampered).unwrap_err(),
            SquadsError::BufferHashMismatch
        );
    }

    #[test]
    fn batch_draft_lock_and_sequential_execution_lifecycle() {
        use state::{DISC_BATCH, DISC_BATCH_TX};

        let (mut ms, m1, m2, _m3) = make_2of3_multisig();
        let ms_key = Pubkey::new_unique();
        ms.transaction_index = 1;

        let mut batch = Batch {
            multisig: ms_key,
            creator: m1,
            index: 1,
            vault_index: 0,
            vault_bump: 254,
            size: 0,
            executed_transaction_index: 0,
            bump: 253,
        };

        // Pack/unpack Batch (fixed 104 bytes).
        let mut bbuf = vec![0u8; BATCH_SIZE];
        batch.pack(&mut bbuf).unwrap();
        assert_eq!(&bbuf[..8], DISC_BATCH);
        assert_eq!(Batch::unpack(&bbuf).unwrap(), batch);

        // Adding allowed before proposal exists or while Draft.
        check_batch_add_allowed(None).unwrap();
        check_batch_add_allowed(Some(STATUS_DRAFT)).unwrap();
        for locked in [
            STATUS_ACTIVE,
            STATUS_REJECTED,
            STATUS_APPROVED,
            STATUS_EXECUTING,
            STATUS_EXECUTED,
            STATUS_CANCELLED,
        ] {
            assert_eq!(
                check_batch_add_allowed(Some(locked)).unwrap_err(),
                SquadsError::InvalidProposalStatus
            );
        }

        // Empty batch cannot execute.
        let mut proposal = Proposal {
            multisig: ms_key,
            transaction_index: 1,
            status: STATUS_APPROVED,
            status_timestamp: 1_000,
            bump: 252,
            approved: vec![m1, m2],
            rejected: vec![],
            cancelled: vec![],
        };
        assert_eq!(
            check_batch_executable(&ms, &proposal, &batch, 1_100).unwrap_err(),
            SquadsError::BatchEmpty
        );

        // Add 3 batch transactions (1-indexed).
        batch.size = 3;
        let btx = BatchTransaction {
            multisig: ms_key,
            batch_index: 1,
            transaction_index: 1,
            bump: 251,
            instructions: vec![StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![StoredAccountMeta {
                    pubkey: m2,
                    is_signer: false,
                    is_writable: true,
                }],
                data: vec![1, 2, 3, 4],
            }],
        };
        let mut btbuf = vec![0u8; btx.packed_len()];
        btx.pack(&mut btbuf).unwrap();
        assert_eq!(&btbuf[..8], DISC_BATCH_TX);
        assert_eq!(BatchTransaction::unpack(&btbuf).unwrap(), btx);

        // Time lock (60s) blocks tx 1.
        assert_eq!(
            check_batch_executable(&ms, &proposal, &batch, 1_059).unwrap_err(),
            SquadsError::TimeLockNotReleased
        );

        // Execute tx 1 -> transitions to Executing.
        let idx1 = check_batch_executable(&ms, &proposal, &batch, 1_060).unwrap();
        assert_eq!(idx1, 1);
        proposal.status = STATUS_EXECUTING;
        batch.executed_transaction_index = 1;

        // Execute tx 2 while Executing (no second timelock check).
        let idx2 = check_batch_executable(&ms, &proposal, &batch, 1_061).unwrap();
        assert_eq!(idx2, 2);
        batch.executed_transaction_index = 2;

        // Stale invalidation mid-batch stops tx 3.
        let mut ms_stale = ms.clone();
        ms_stale.stale_transaction_index = 1;
        assert_eq!(
            check_batch_executable(&ms_stale, &proposal, &batch, 1_062).unwrap_err(),
            SquadsError::StaleProposal
        );

        // Execute tx 3 -> completes batch -> Executed.
        let idx3 = check_batch_executable(&ms, &proposal, &batch, 1_062).unwrap();
        assert_eq!(idx3, 3);
        batch.executed_transaction_index = 3;
        proposal.status = STATUS_EXECUTED;

        // Further execution rejected as complete.
        assert_eq!(
            check_batch_executable(&ms, &proposal, &batch, 1_063).unwrap_err(),
            SquadsError::BatchExecutionComplete
        );
    }

    #[test]
    fn proposal_close_statuses_recipient_and_rent_reclaim() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let collector = pq_pubkey(88);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;
        ms.transaction_index = 3;
        ms.stale_transaction_index = 1;

        // Default rent_collector falls back to multisig creator.
        assert_eq!(proposal_rent_recipient(&ms), m1);
        ms.rent_collector = collector;
        assert_eq!(proposal_rent_recipient(&ms), collector);

        // Check closable statuses.
        for (status, tx_idx, allowed) in [
            (STATUS_DRAFT, 2, false),
            (STATUS_ACTIVE, 2, false),
            (STATUS_APPROVED, 2, false),
            (STATUS_EXECUTING, 2, false),
            (STATUS_EXECUTED, 2, true),
            (STATUS_REJECTED, 2, true),
            (STATUS_CANCELLED, 2, true),
            (STATUS_ACTIVE, 1, true), // stale (tx_index <= stale_transaction_index)
            (STATUS_DRAFT, 1, true),
        ] {
            let p = Proposal {
                multisig: ms_key,
                transaction_index: tx_idx,
                status,
                status_timestamp: 100,
                bump: 250,
                approved: vec![],
                rejected: vec![],
                cancelled: vec![],
            };
            assert_eq!(check_proposal_closable(&ms, &p).is_ok(), allowed);
        }

        // Full runtime ix_proposal_close test verifying 100% lamport reclaim,
        // realloc(0, false), and assign(system_program)!
        let (p_key, p_bump) = proposal_pda(&program_id, &ms_key, 2);
        let p = Proposal {
            multisig: ms_key,
            transaction_index: 2,
            status: STATUS_EXECUTED,
            status_timestamp: 500,
            bump: p_bump,
            approved: vec![m1],
            rejected: vec![],
            cancelled: vec![],
        };

        let mut ms_lamports = 5_000_000u64;
        let mut ms_data = vec![0u8; MULTISIG_SIZE];
        ms.pack(&mut ms_data).unwrap();
        let ms_owner = program_id;

        let mut closer_lamports = 1_000_000u64;
        let mut closer_data = vec![];
        let closer_owner = system_program::ID;

        let mut p_lamports = 12_000_000u64;
        // Include Solana runtime's 8-byte serialized length prefix before account data for `realloc`.
        let mut p_backing = vec![0u8; 8 + PROPOSAL_SIZE];
        p_backing[0..8].copy_from_slice(&(PROPOSAL_SIZE as u64).to_le_bytes());
        p.pack(&mut p_backing[8..]).unwrap();
        let p_owner = program_id;

        let mut rec_lamports = 2_000_000u64;
        let mut rec_data = vec![];
        let rec_owner = system_program::ID;

        let closer_ai = AccountInfo::new(
            &m1,
            true,
            false,
            &mut closer_lamports,
            &mut closer_data,
            &closer_owner,
            false,
            0,
        );
        let ms_ai = AccountInfo::new(
            &ms_key,
            false,
            false,
            &mut ms_lamports,
            &mut ms_data,
            &ms_owner,
            false,
            0,
        );
        let p_ai = AccountInfo::new(
            &p_key,
            false,
            true,
            &mut p_lamports,
            &mut p_backing[8..],
            &p_owner,
            false,
            0,
        );
        let rec_ai = AccountInfo::new(
            &collector,
            false,
            true,
            &mut rec_lamports,
            &mut rec_data,
            &rec_owner,
            false,
            0,
        );

        let mut ix_data = Vec::with_capacity(9);
        ix_data.push(TAG_PROPOSAL_CLOSE);
        ix_data.extend_from_slice(&2u64.to_le_bytes());

        let accounts = vec![closer_ai, ms_ai, p_ai, rec_ai];
        process_instruction(&program_id, &accounts, &ix_data).unwrap();

        assert_eq!(accounts[2].lamports(), 0);
        assert_eq!(accounts[2].data_len(), 0);
        assert_eq!(*accounts[2].owner, system_program::ID);
        assert_eq!(accounts[3].lamports(), 14_000_000);
        drop(accounts);
        assert_eq!(u64::from_le_bytes(p_backing[0..8].try_into().unwrap()), 0);
    }

    #[test]
    fn tx_buffer_close_runtime_reclaims_full_rent() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let collector = pq_pubkey(89);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;
        ms.rent_collector = collector;

        let buf_idx = 5u8;
        let payload_len = 200u16;
        let (bf_key, bf_bump) = tx_buffer_pda(&program_id, &ms_key, &m1, buf_idx);
        let hdr = TransactionBufferHeader {
            multisig: ms_key,
            creator: m1,
            buffer_index: buf_idx,
            vault_index: 0,
            final_buffer_hash: [0x11; 32],
            final_buffer_size: payload_len,
            written_len: 50,
            bump: bf_bump,
        };

        let mut ms_lamports = 5_000_000u64;
        let mut ms_data = vec![0u8; MULTISIG_SIZE];
        ms.pack(&mut ms_data).unwrap();
        let ms_owner = program_id;

        let mut closer_lamports = 500_000u64;
        let mut closer_data = vec![];
        let closer_owner = system_program::ID;

        let mut bf_lamports = 3_500_000u64;
        let bf_len = TX_BUFFER_HEADER_SIZE + usize::from(payload_len);
        let mut bf_backing = vec![0u8; 8 + bf_len];
        bf_backing[0..8].copy_from_slice(&(bf_len as u64).to_le_bytes());
        hdr.pack(&mut bf_backing[8..]).unwrap();
        let bf_owner = program_id;

        let mut rec_lamports = 1_000_000u64;
        let mut rec_data = vec![];
        let rec_owner = system_program::ID;

        // rent_collector closes creator's abandoned buffer and sends rent to rent_collector.
        let accounts = vec![
            AccountInfo::new(
                &collector,
                true,
                false,
                &mut closer_lamports,
                &mut closer_data,
                &closer_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &ms_key,
                false,
                false,
                &mut ms_lamports,
                &mut ms_data,
                &ms_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &bf_key,
                false,
                true,
                &mut bf_lamports,
                &mut bf_backing[8..],
                &bf_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &collector,
                false,
                true,
                &mut rec_lamports,
                &mut rec_data,
                &rec_owner,
                false,
                0,
            ),
        ];

        process_instruction(&program_id, &accounts, &[TAG_TX_BUFFER_CLOSE, buf_idx]).unwrap();

        assert_eq!(accounts[2].lamports(), 0);
        assert_eq!(accounts[2].data_len(), 0);
        assert_eq!(*accounts[2].owner, system_program::ID);
        assert_eq!(accounts[3].lamports(), 4_500_000);
        drop(accounts);
        assert_eq!(u64::from_le_bytes(bf_backing[0..8].try_into().unwrap()), 0);
    }

    #[test]
    fn spending_limit_use_rejects_removed_member_still_in_allowlist() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let evicted = pq_pubkey(77);
        let dest = pq_pubkey(78);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;

        // `evicted` is NOT in `ms.members`, but IS still listed in `sl.members`.
        assert!(ms.is_member(&evicted).is_none());
        let seed = Pubkey::new_unique();
        let (sl_key, sl_bump) = spending_limit_pda(&program_id, &ms_key, &seed);
        let (vault_key, _) = vault_pda(&program_id, &ms_key, 0);
        let sl = build_spending_limit(
            ms_key,
            seed,
            0,
            Pubkey::default(),
            1_000_000_000,
            PERIOD_DAY,
            sl_bump,
            vec![m1, evicted],
            vec![dest],
            0,
        )
        .unwrap();

        let mut evicted_lamports = 1_000_000u64;
        let mut evicted_data = vec![];
        let evicted_owner = system_program::ID;

        let mut ms_lamports = 5_000_000u64;
        let mut ms_data = vec![0u8; MULTISIG_SIZE];
        ms.pack(&mut ms_data).unwrap();
        let ms_owner = program_id;

        let mut sl_lamports = 3_000_000u64;
        let mut sl_data = vec![0u8; SPENDING_LIMIT_SIZE];
        sl.pack(&mut sl_data).unwrap();
        let sl_owner = program_id;

        let mut vault_lamports = 10_000_000_000u64;
        let mut vault_data = vec![];
        let vault_owner = system_program::ID;

        let mut dest_lamports = 0u64;
        let mut dest_data = vec![];
        let dest_owner = system_program::ID;

        let mut sys_lamports = 1u64;
        let mut sys_data = vec![];
        let sys_owner = system_program::ID;

        let accounts = vec![
            AccountInfo::new(
                &evicted,
                true,
                false,
                &mut evicted_lamports,
                &mut evicted_data,
                &evicted_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &ms_key,
                false,
                false,
                &mut ms_lamports,
                &mut ms_data,
                &ms_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &sl_key,
                false,
                true,
                &mut sl_lamports,
                &mut sl_data,
                &sl_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &vault_key,
                false,
                true,
                &mut vault_lamports,
                &mut vault_data,
                &vault_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &dest,
                false,
                true,
                &mut dest_lamports,
                &mut dest_data,
                &dest_owner,
                false,
                0,
            ),
            AccountInfo::new(
                &system_program::ID,
                false,
                false,
                &mut sys_lamports,
                &mut sys_data,
                &sys_owner,
                false,
                0,
            ),
        ];

        let mut ix_data = Vec::with_capacity(10);
        ix_data.push(TAG_SPENDING_LIMIT_USE);
        ix_data.extend_from_slice(&100_000u64.to_le_bytes());
        ix_data.push(9);

        let err = process_instruction(&program_id, &accounts, &ix_data).unwrap_err();
        assert_eq!(err, SquadsError::NotAMember.into());
    }

    #[test]
    fn spending_limit_remove_enforces_rent_recipient_and_rejects_self_close() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let collector = pq_pubkey(90);
        let thief = pq_pubkey(91);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;
        ms.config_authority = m1;
        ms.rent_collector = collector;

        let seed = Pubkey::new_unique();
        let (sl_key, sl_bump) = spending_limit_pda(&program_id, &ms_key, &seed);
        let sl = build_spending_limit(
            ms_key,
            seed,
            0,
            Pubkey::default(),
            1_000_000_000,
            PERIOD_DAY,
            sl_bump,
            vec![m1],
            vec![],
            0,
        )
        .unwrap();

        let make_backing = |val: &SpendingLimit| {
            let mut b = vec![0u8; 8 + SPENDING_LIMIT_SIZE];
            b[0..8].copy_from_slice(&(SPENDING_LIMIT_SIZE as u64).to_le_bytes());
            val.pack(&mut b[8..]).unwrap();
            b
        };

        // 1) Wrong rent recipient is rejected with Unauthorized.
        {
            let mut ms_lamports = 5_000_000u64;
            let mut ms_data = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_data).unwrap();
            let ms_owner = program_id;

            let mut auth_lamports = 1_000_000u64;
            let mut auth_data = vec![];
            let auth_owner = system_program::ID;

            let mut sl_lamports = 4_000_000u64;
            let mut sl_backing = make_backing(&sl);
            let sl_owner = program_id;

            let mut thief_lamports = 100u64;
            let mut thief_data = vec![];
            let thief_owner = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&ms_key, false, false, &mut ms_lamports, &mut ms_data, &ms_owner, false, 0),
                AccountInfo::new(&m1, true, false, &mut auth_lamports, &mut auth_data, &auth_owner, false, 0),
                AccountInfo::new(&sl_key, false, true, &mut sl_lamports, &mut sl_backing[8..], &sl_owner, false, 0),
                AccountInfo::new(&thief, false, true, &mut thief_lamports, &mut thief_data, &thief_owner, false, 0),
            ];
            let err = process_instruction(&program_id, &accounts, &[TAG_SPENDING_LIMIT_REMOVE]).unwrap_err();
            assert_eq!(err, SquadsError::Unauthorized.into());
        }

        // 2) Self-close (even if rent_collector == sl_key) is rejected with ProtectedAccount.
        {
            let mut ms_self = ms.clone();
            ms_self.rent_collector = sl_key;
            let mut ms_lamports = 5_000_000u64;
            let mut ms_data = vec![0u8; MULTISIG_SIZE];
            ms_self.pack(&mut ms_data).unwrap();
            let ms_owner = program_id;

            let mut auth_lamports = 1_000_000u64;
            let mut auth_data = vec![];
            let auth_owner = system_program::ID;

            let mut sl_lamports = 4_000_000u64;
            let mut sl_backing = make_backing(&sl);
            let sl_owner = program_id;

            let mut rec_lamports = 4_000_000u64;
            let mut rec_data = vec![];
            let rec_owner = program_id;

            let accounts = vec![
                AccountInfo::new(&ms_key, false, false, &mut ms_lamports, &mut ms_data, &ms_owner, false, 0),
                AccountInfo::new(&m1, true, false, &mut auth_lamports, &mut auth_data, &auth_owner, false, 0),
                AccountInfo::new(&sl_key, false, true, &mut sl_lamports, &mut sl_backing[8..], &sl_owner, false, 0),
                AccountInfo::new(&sl_key, false, true, &mut rec_lamports, &mut rec_data, &rec_owner, false, 0),
            ];
            let err = process_instruction(&program_id, &accounts, &[TAG_SPENDING_LIMIT_REMOVE]).unwrap_err();
            assert_eq!(err, SquadsError::ProtectedAccount.into());
        }

        // 3) Valid rent_collector reclaims 100% rent, reallocs to 0, and assigns system program.
        {
            let mut ms_lamports = 5_000_000u64;
            let mut ms_data = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_data).unwrap();
            let ms_owner = program_id;

            let mut auth_lamports = 1_000_000u64;
            let mut auth_data = vec![];
            let auth_owner = system_program::ID;

            let mut sl_lamports = 4_000_000u64;
            let mut sl_backing = make_backing(&sl);
            let sl_owner = program_id;

            let mut col_lamports = 500_000u64;
            let mut col_data = vec![];
            let col_owner = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&ms_key, false, false, &mut ms_lamports, &mut ms_data, &ms_owner, false, 0),
                AccountInfo::new(&m1, true, false, &mut auth_lamports, &mut auth_data, &auth_owner, false, 0),
                AccountInfo::new(&sl_key, false, true, &mut sl_lamports, &mut sl_backing[8..], &sl_owner, false, 0),
                AccountInfo::new(&collector, false, true, &mut col_lamports, &mut col_data, &col_owner, false, 0),
            ];
            process_instruction(&program_id, &accounts, &[TAG_SPENDING_LIMIT_REMOVE]).unwrap();
            assert_eq!(accounts[2].lamports(), 0);
            assert_eq!(accounts[2].data_len(), 0);
            assert_eq!(*accounts[2].owner, system_program::ID);
            assert_eq!(accounts[3].lamports(), 4_500_000);
            drop(accounts);
            assert_eq!(u64::from_le_bytes(sl_backing[0..8].try_into().unwrap()), 0);
        }
    }

    #[test]
    fn vault_tx_accounts_close_guards_and_closes_both_accounts() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let collector = pq_pubkey(92);
        let thief = pq_pubkey(93);
        let dest = pq_pubkey(94);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;
        ms.rent_collector = collector;
        ms.transaction_index = 1;

        let (p_key, p_bump) = proposal_pda(&program_id, &ms_key, 1);
        let (vtx_key, vtx_bump) = transaction_pda(&program_id, &ms_key, 1);
        let vtx = VaultTransaction {
            multisig: ms_key,
            creator: m1,
            index: 1,
            vault_index: 0,
            vault_bump: 254,
            bump: vtx_bump,
            instructions: vec![StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![StoredAccountMeta {
                    pubkey: dest,
                    is_signer: false,
                    is_writable: true,
                }],
                data: vec![1, 2, 3, 4],
            }],
        };

        let make_p = |status: u8| {
            let p = Proposal {
                multisig: ms_key,
                transaction_index: 1,
                status,
                status_timestamp: 500,
                bump: p_bump,
                approved: vec![m1],
                rejected: vec![],
                cancelled: vec![],
            };
            let mut b = vec![0u8; 8 + PROPOSAL_SIZE];
            b[0..8].copy_from_slice(&(PROPOSAL_SIZE as u64).to_le_bytes());
            p.pack(&mut b[8..]).unwrap();
            b
        };
        let make_vtx = || {
            let len = vtx.packed_len();
            let mut b = vec![0u8; 8 + len];
            b[0..8].copy_from_slice(&(len as u64).to_le_bytes());
            vtx.pack(&mut b[8..]).unwrap();
            b
        };
        let mut ix_data = Vec::with_capacity(9);
        ix_data.push(TAG_VAULT_TX_ACCOUNTS_CLOSE);
        ix_data.extend_from_slice(&1u64.to_le_bytes());

        // 1) Active proposal rejected.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_ACTIVE);
            let p_o = program_id;
            let mut t_l = 3_000_000u64;
            let mut t_b = make_vtx();
            let t_o = program_id;
            let mut r_l = 500_000u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&vtx_key, false, true, &mut t_l, &mut t_b[8..], &t_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            assert_eq!(
                process_instruction(&program_id, &accounts, &ix_data).unwrap_err(),
                SquadsError::ProposalNotClosable.into()
            );
        }

        // 2) Wrong rent recipient rejected.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_EXECUTED);
            let p_o = program_id;
            let mut t_l = 3_000_000u64;
            let mut t_b = make_vtx();
            let t_o = program_id;
            let mut r_l = 0u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&vtx_key, false, true, &mut t_l, &mut t_b[8..], &t_o, false, 0),
                AccountInfo::new(&thief, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            assert_eq!(
                process_instruction(&program_id, &accounts, &ix_data).unwrap_err(),
                SquadsError::Unauthorized.into()
            );
        }

        // 3) Executed proposal closes BOTH proposal and vault_tx to rent_collector.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_EXECUTED);
            let p_o = program_id;
            let mut t_l = 3_000_000u64;
            let mut t_b = make_vtx();
            let t_o = program_id;
            let mut r_l = 500_000u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&vtx_key, false, true, &mut t_l, &mut t_b[8..], &t_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            process_instruction(&program_id, &accounts, &ix_data).unwrap();
            assert_eq!(accounts[2].lamports(), 0);
            assert_eq!(accounts[2].data_len(), 0);
            assert_eq!(*accounts[2].owner, system_program::ID);
            assert_eq!(accounts[3].lamports(), 0);
            assert_eq!(accounts[3].data_len(), 0);
            assert_eq!(*accounts[3].owner, system_program::ID);
            assert_eq!(accounts[4].lamports(), 13_500_000);
            drop(accounts);
            assert_eq!(u64::from_le_bytes(p_b[0..8].try_into().unwrap()), 0);
            assert_eq!(u64::from_le_bytes(t_b[0..8].try_into().unwrap()), 0);
        }
    }

    #[test]
    fn batch_accounts_close_closes_batch_tx_then_batch_and_proposal() {
        let program_id = Pubkey::new_unique();
        let (mut ms, m1, _m2, _m3) = make_2of3_multisig();
        let collector = pq_pubkey(95);
        let thief = pq_pubkey(96);
        let dest = pq_pubkey(97);
        let (ms_key, ms_bump) = multisig_pda(&program_id, &ms.creator, ms.salt);
        ms.bump = ms_bump;
        ms.rent_collector = collector;
        ms.transaction_index = 2;

        let (p_key, p_bump) = proposal_pda(&program_id, &ms_key, 2);
        let (b_key, b_bump) = batch_pda(&program_id, &ms_key, 2);
        let (btx_key, btx_bump) = batch_tx_pda(&program_id, &ms_key, 2, 1);

        let batch = Batch {
            multisig: ms_key,
            creator: m1,
            index: 2,
            vault_index: 0,
            vault_bump: 254,
            size: 1,
            executed_transaction_index: 1,
            bump: b_bump,
        };
        let btx = BatchTransaction {
            multisig: ms_key,
            batch_index: 2,
            transaction_index: 1,
            bump: btx_bump,
            instructions: vec![StoredInstruction {
                program_id: system_program::ID,
                accounts: vec![StoredAccountMeta {
                    pubkey: dest,
                    is_signer: false,
                    is_writable: true,
                }],
                data: vec![7, 8, 9],
            }],
        };

        let make_p = |status: u8| {
            let p = Proposal {
                multisig: ms_key,
                transaction_index: 2,
                status,
                status_timestamp: 500,
                bump: p_bump,
                approved: vec![m1],
                rejected: vec![],
                cancelled: vec![],
            };
            let mut b = vec![0u8; 8 + PROPOSAL_SIZE];
            b[0..8].copy_from_slice(&(PROPOSAL_SIZE as u64).to_le_bytes());
            p.pack(&mut b[8..]).unwrap();
            b
        };
        let make_b = || {
            let mut b = vec![0u8; 8 + BATCH_SIZE];
            b[0..8].copy_from_slice(&(BATCH_SIZE as u64).to_le_bytes());
            batch.pack(&mut b[8..]).unwrap();
            b
        };
        let make_btx = || {
            let len = btx.packed_len();
            let mut b = vec![0u8; 8 + len];
            b[0..8].copy_from_slice(&(len as u64).to_le_bytes());
            btx.pack(&mut b[8..]).unwrap();
            b
        };
        let make_ix = |batch_tx_idx: u32| {
            let mut d = Vec::with_capacity(13);
            d.push(TAG_BATCH_ACCOUNTS_CLOSE);
            d.extend_from_slice(&2u64.to_le_bytes());
            d.extend_from_slice(&batch_tx_idx.to_le_bytes());
            d
        };

        // 1) Active proposal rejected for both batch_tx_idx=1 and batch_tx_idx=0.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_ACTIVE);
            let p_o = program_id;
            let mut b_l = 2_000_000u64;
            let mut b_b = make_b();
            let b_o = program_id;
            let mut bt_l = 1_500_000u64;
            let mut bt_b = make_btx();
            let bt_o = program_id;
            let mut r_l = 0u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts_tx = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, false, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&b_key, false, false, &mut b_l, &mut b_b[8..], &b_o, false, 0),
                AccountInfo::new(&btx_key, false, true, &mut bt_l, &mut bt_b[8..], &bt_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            assert_eq!(
                process_instruction(&program_id, &accounts_tx, &make_ix(1)).unwrap_err(),
                SquadsError::ProposalNotClosable.into()
            );
            drop(accounts_tx);

            let accounts_b = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&b_key, false, true, &mut b_l, &mut b_b[8..], &b_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            assert_eq!(
                process_instruction(&program_id, &accounts_b, &make_ix(0)).unwrap_err(),
                SquadsError::ProposalNotClosable.into()
            );
        }

        // 2) Wrong rent recipient rejected.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_EXECUTED);
            let p_o = program_id;
            let mut b_l = 2_000_000u64;
            let mut b_b = make_b();
            let b_o = program_id;
            let mut r_l = 0u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&b_key, false, true, &mut b_l, &mut b_b[8..], &b_o, false, 0),
                AccountInfo::new(&thief, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            assert_eq!(
                process_instruction(&program_id, &accounts, &make_ix(0)).unwrap_err(),
                SquadsError::Unauthorized.into()
            );
        }

        // 3) Executed proposal: close batch_tx #1 first (keeps proposal + batch open), then batch_tx_idx=0 closes both.
        {
            let mut ms_l = 5_000_000u64;
            let mut ms_d = vec![0u8; MULTISIG_SIZE];
            ms.pack(&mut ms_d).unwrap();
            let ms_o = program_id;
            let mut cl_l = 1_000_000u64;
            let mut cl_d = vec![];
            let cl_o = system_program::ID;
            let mut p_l = 10_000_000u64;
            let mut p_b = make_p(STATUS_EXECUTED);
            let p_o = program_id;
            let mut b_l = 2_000_000u64;
            let mut b_b = make_b();
            let b_o = program_id;
            let mut bt_l = 1_500_000u64;
            let mut bt_b = make_btx();
            let bt_o = program_id;
            let mut r_l = 500_000u64;
            let mut r_d = vec![];
            let r_o = system_program::ID;

            let accounts_tx = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, false, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&b_key, false, false, &mut b_l, &mut b_b[8..], &b_o, false, 0),
                AccountInfo::new(&btx_key, false, true, &mut bt_l, &mut bt_b[8..], &bt_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            process_instruction(&program_id, &accounts_tx, &make_ix(1)).unwrap();
            assert_eq!(accounts_tx[4].lamports(), 0);
            assert_eq!(accounts_tx[4].data_len(), 0);
            assert_eq!(*accounts_tx[4].owner, system_program::ID);
            assert_eq!(accounts_tx[2].lamports(), 10_000_000);
            assert_eq!(accounts_tx[3].lamports(), 2_000_000);
            assert_eq!(accounts_tx[5].lamports(), 2_000_000);
            drop(accounts_tx);

            let accounts_b = vec![
                AccountInfo::new(&m1, true, false, &mut cl_l, &mut cl_d, &cl_o, false, 0),
                AccountInfo::new(&ms_key, false, false, &mut ms_l, &mut ms_d, &ms_o, false, 0),
                AccountInfo::new(&p_key, false, true, &mut p_l, &mut p_b[8..], &p_o, false, 0),
                AccountInfo::new(&b_key, false, true, &mut b_l, &mut b_b[8..], &b_o, false, 0),
                AccountInfo::new(&collector, false, true, &mut r_l, &mut r_d, &r_o, false, 0),
            ];
            process_instruction(&program_id, &accounts_b, &make_ix(0)).unwrap();
            assert_eq!(accounts_b[2].lamports(), 0);
            assert_eq!(accounts_b[2].data_len(), 0);
            assert_eq!(*accounts_b[2].owner, system_program::ID);
            assert_eq!(accounts_b[3].lamports(), 0);
            assert_eq!(accounts_b[3].data_len(), 0);
            assert_eq!(*accounts_b[3].owner, system_program::ID);
            assert_eq!(accounts_b[4].lamports(), 14_000_000);
            drop(accounts_b);
            assert_eq!(u64::from_le_bytes(bt_b[0..8].try_into().unwrap()), 0);
            assert_eq!(u64::from_le_bytes(p_b[0..8].try_into().unwrap()), 0);
            assert_eq!(u64::from_le_bytes(b_b[0..8].try_into().unwrap()), 0);
        }
    }
}
