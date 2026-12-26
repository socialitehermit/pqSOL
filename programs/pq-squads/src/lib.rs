#![allow(unexpected_cfgs)]

//! `pq-squads`: Post-quantum Squads v4 multisig & treasury protocol for Agave 5
//! SBPFv3 and 1-signer SIMD-0759 ML-DSA-44 transactions.
//!
//! Instruction tags (`0..=12`):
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
//!
//! Curve independence: SIMD-0759 ML-DSA-44 signers are off-curve System-owned
//! PDAs. This program never checks `is_on_curve` anywhere; it relies strictly
//! on `is_signer` and canonical PDA derivation.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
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
    multisig_pda, parse_config_actions, parse_spending_limit_params, parse_stored_instructions,
    proposal_pda, spending_limit_pda, transaction_pda, vault_pda, ConfigAction, ConfigTransaction,
    Member, Multisig, Proposal, SpendingLimit, SquadsError, VaultTransaction, MAX_MEMBERS,
    MAX_TIME_LOCK, MULTISIG_SIZE, PERM_EXECUTE, PERM_INITIATE, PERM_VOTE, PROPOSAL_SIZE,
    SEED_PREFIX, SEED_VAULT, SPENDING_LIMIT_SIZE, STATUS_ACTIVE, STATUS_APPROVED, STATUS_DRAFT,
    STATUS_EXECUTED, STATUS_EXECUTING,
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

    // Validate all inner CPI instructions against remaining accounts & guards.
    for stored_ix in &vtx.instructions {
        let mut metas = Vec::with_capacity(stored_ix.accounts.len());
        let mut cpi_infos = Vec::with_capacity(stored_ix.accounts.len() + 1);
        for am in &stored_ix.accounts {
            // Protect consensus accounts from arbitrary writable mutation during CPI.
            if am.is_writable
                && (am.pubkey == *proposal_ai.key
                    || am.pubkey == *tx_ai.key
                    || am.pubkey == *multisig_ai.key)
            {
                return Err(SquadsError::ProtectedAccount.into());
            }
            let info = remaining
                .iter()
                .find(|ai| ai.key == &am.pubkey)
                .ok_or(SquadsError::MissingAccount)?;
            if am.is_writable && !info.is_writable {
                return Err(SquadsError::PrivilegeEscalation.into());
            }
            // Only the Vault PDA or an already-present outer signer may be marked signer.
            if am.is_signer && am.pubkey != vault_key && !info.is_signer {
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
        let vault_idx = [vtx.vault_index];
        let vault_bump = [vtx.vault_bump];
        let seeds: &[&[u8]] = &[
            SEED_PREFIX,
            SEED_VAULT,
            multisig_ai.key.as_ref(),
            &vault_idx,
            &vault_bump,
        ];
        invoke_signed(&ix, &cpi_infos, &[seeds])?;
    }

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
                do_remove_spending_limit(program_id, multisig_ai.key, sl_ai, recipient_ai)?;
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
    let reclaimed = sl_ai.lamports();
    **sl_ai.try_borrow_mut_lamports()? = 0;
    **rent_recipient_ai.try_borrow_mut_lamports()? = rent_recipient_ai
        .lamports()
        .checked_add(reclaimed)
        .ok_or(SquadsError::ArithmeticOverflow)?;
    sl_ai.try_borrow_mut_data()?.fill(0);
    sl_ai.assign(&system_program::ID);
    Ok(())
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
    do_remove_spending_limit(program_id, multisig_ai.key, sl_ai, recipient_ai)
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
    let _ms = load_multisig(program_id, multisig_ai)?;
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
    }
}
