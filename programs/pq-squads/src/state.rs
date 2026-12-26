//! State accounts, discriminators, PDAs, and binary codecs for `pq-squads`.
//!
//! All integers are little-endian. Off-curve SIMD-0759 ML-DSA-44 PDAs and
//! Ed25519 pubkeys are treated identically (zero `is_on_curve` checks).

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

// ---------------------------------------------------------------------------
// Seeds & Discriminators
// ---------------------------------------------------------------------------

pub const SEED_PREFIX: &[u8] = b"pq-squads";
pub const SEED_MULTISIG: &[u8] = b"multisig";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_PROPOSAL: &[u8] = b"proposal";
pub const SEED_TRANSACTION: &[u8] = b"transaction";
pub const SEED_SPENDING_LIMIT: &[u8] = b"spending_limit";
pub const SEED_TX_BUFFER: &[u8] = b"tx_buffer";
pub const SEED_BATCH: &[u8] = b"batch";
pub const SEED_BATCH_TX: &[u8] = b"batch_tx";

pub const DISC_MULTISIG: &[u8; 8] = b"PQSQMS01";
pub const DISC_PROPOSAL: &[u8; 8] = b"PQSQPR01";
pub const DISC_VAULT_TX: &[u8; 8] = b"PQSQVT01";
pub const DISC_CONFIG_TX: &[u8; 8] = b"PQSQCT01";
pub const DISC_SPENDING_LIMIT: &[u8; 8] = b"PQSQSL01";
pub const DISC_TX_BUFFER: &[u8; 8] = b"PQSQBF01";
pub const DISC_BATCH: &[u8; 8] = b"PQSQBT01";
pub const DISC_BATCH_TX: &[u8; 8] = b"PQSQBX01";

// ---------------------------------------------------------------------------
// Protocol Limits & Bitmasks
// ---------------------------------------------------------------------------

pub const MAX_MEMBERS: usize = 16;
pub const MAX_TIME_LOCK: u32 = 3 * 30 * 24 * 60 * 60; // 90 days (exact Squads v4)
pub const MAX_SPENDING_LIMIT_MEMBERS: usize = 8;
pub const MAX_SPENDING_LIMIT_DESTINATIONS: usize = 4;
pub const MAX_VAULT_TX_IXS: usize = 8;
pub const MAX_VAULT_TX_ACCOUNTS_PER_IX: usize = 16;
pub const MAX_VAULT_TX_DATA_LEN: usize = 1024;
pub const MAX_TX_BUFFER_SIZE: usize = 4096;
pub const MAX_CONFIG_ACTIONS: usize = 8;

/// Squads v4 exact permission bitmask.
pub const PERM_INITIATE: u8 = 1 << 0; // 1
pub const PERM_VOTE: u8 = 1 << 1; // 2
pub const PERM_EXECUTE: u8 = 1 << 2; // 4
pub const PERM_ALL: u8 = PERM_INITIATE | PERM_VOTE | PERM_EXECUTE; // 7

/// Proposal status values.
pub const STATUS_DRAFT: u8 = 0;
pub const STATUS_ACTIVE: u8 = 1;
pub const STATUS_REJECTED: u8 = 2;
pub const STATUS_APPROVED: u8 = 3;
pub const STATUS_EXECUTING: u8 = 4;
pub const STATUS_EXECUTED: u8 = 5;
pub const STATUS_CANCELLED: u8 = 6;

/// Spending limit reset periods.
pub const PERIOD_ONE_TIME: u8 = 0;
pub const PERIOD_DAY: u8 = 1;
pub const PERIOD_WEEK: u8 = 2;
pub const PERIOD_MONTH: u8 = 3;

pub const DAY_SECS: i64 = 24 * 60 * 60;
pub const WEEK_SECS: i64 = 7 * 24 * 60 * 60;
pub const MONTH_SECS: i64 = 30 * 24 * 60 * 60;

/// Config action tags.
pub const ACTION_ADD_MEMBER: u8 = 0;
pub const ACTION_REMOVE_MEMBER: u8 = 1;
pub const ACTION_CHANGE_THRESHOLD: u8 = 2;
pub const ACTION_SET_TIME_LOCK: u8 = 3;
pub const ACTION_SET_RENT_COLLECTOR: u8 = 4;
pub const ACTION_ADD_SPENDING_LIMIT: u8 = 5;
pub const ACTION_REMOVE_SPENDING_LIMIT: u8 = 6;

// Fixed account sizes.
pub const MEMBER_SIZE: usize = 33; // key:32 + permissions:1
pub const MULTISIG_HEADER_SIZE: usize = 136; // 8+32+8+32+2+4+8+8+32+1+1
pub const MULTISIG_SIZE: usize = MULTISIG_HEADER_SIZE + MAX_MEMBERS * MEMBER_SIZE; // 664

pub const PROPOSAL_APPROVED_OFFSET: usize = 61; // 8+32+8+1+8+1+1+1+1
pub const PROPOSAL_REJECTED_OFFSET: usize = PROPOSAL_APPROVED_OFFSET + MAX_MEMBERS * 32; // 573
pub const PROPOSAL_CANCELLED_OFFSET: usize = PROPOSAL_REJECTED_OFFSET + MAX_MEMBERS * 32; // 1085
pub const PROPOSAL_SIZE: usize = PROPOSAL_CANCELLED_OFFSET + MAX_MEMBERS * 32; // 1597

pub const VAULT_TX_HEADER_SIZE: usize = 84; // 8+32+32+8+1+1+1+1
pub const CONFIG_TX_HEADER_SIZE: usize = 82; // 8+32+32+8+1+1

pub const SPENDING_LIMIT_HEADER_SIZE: usize = 133; // 8+32+32+1+32+8+1+8+8+1+1+1
pub const SPENDING_LIMIT_MEMBERS_OFFSET: usize = SPENDING_LIMIT_HEADER_SIZE; // 133
pub const SPENDING_LIMIT_DESTINATIONS_OFFSET: usize =
    SPENDING_LIMIT_MEMBERS_OFFSET + MAX_SPENDING_LIMIT_MEMBERS * 32; // 389
pub const SPENDING_LIMIT_SIZE: usize =
    SPENDING_LIMIT_DESTINATIONS_OFFSET + MAX_SPENDING_LIMIT_DESTINATIONS * 32; // 517

pub const TX_BUFFER_HEADER_SIZE: usize = 111; // 8+32+32+1+1+32+2+2+1
pub const BATCH_SIZE: usize = 104; // 8+32+32+8+1+1+4+4+1+13
pub const BATCH_TX_HEADER_SIZE: usize = 53; // 8+32+8+4+1

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum SquadsError {
    InvalidInstruction = 6400,
    InvalidPda = 6401,
    InvalidAccountOwner = 6402,
    AlreadyInitialized = 6403,
    NotAMember = 6404,
    Unauthorized = 6405,
    DuplicateMember = 6406,
    EmptyMembers = 6407,
    TooManyMembers = 6408,
    UnknownPermission = 6409,
    NoProposers = 6410,
    NoVoters = 6411,
    NoExecutors = 6412,
    InvalidThreshold = 6413,
    TimeLockExceedsMax = 6414,
    InvalidTransactionIndex = 6415,
    InvalidProposalStatus = 6416,
    AlreadyApproved = 6417,
    AlreadyRejected = 6418,
    AlreadyCancelled = 6419,
    StaleProposal = 6420,
    TimeLockNotReleased = 6421,
    RemoveLastMember = 6422,
    InvalidVaultIndex = 6423,
    InvalidTransactionMessage = 6424,
    ProtectedAccount = 6425,
    MissingAccount = 6426,
    SpendingLimitInvalidAmount = 6427,
    SpendingLimitInvalidPeriod = 6428,
    SpendingLimitExceeded = 6429,
    InvalidMint = 6430,
    InvalidDestination = 6431,
    DecimalsMismatch = 6432,
    BadSystemProgram = 6433,
    BadTokenProgram = 6434,
    InvalidTokenAccount = 6435,
    ArithmeticOverflow = 6436,
    InvalidMemberKey = 6437,
    TooManyDestinations = 6438,
    InvalidAccountData = 6439,
    PrivilegeEscalation = 6440,
    InvalidBufferSize = 6441,
    BufferOverflow = 6442,
    BufferNotComplete = 6443,
    BufferHashMismatch = 6444,
    BatchEmpty = 6445,
    BatchExecutionComplete = 6446,
    ProposalNotClosable = 6447,
}

impl From<SquadsError> for ProgramError {
    fn from(e: SquadsError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---------------------------------------------------------------------------
// PDA helpers (single source of truth)
// ---------------------------------------------------------------------------

pub fn multisig_pda(program_id: &Pubkey, creator: &Pubkey, salt: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_MULTISIG, creator.as_ref(), &salt.to_le_bytes()],
        program_id,
    )
}

pub fn vault_pda(program_id: &Pubkey, multisig: &Pubkey, vault_index: u8) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_VAULT, multisig.as_ref(), &[vault_index]],
        program_id,
    )
}

pub fn proposal_pda(program_id: &Pubkey, multisig: &Pubkey, tx_index: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_PROPOSAL, multisig.as_ref(), &tx_index.to_le_bytes()],
        program_id,
    )
}

pub fn transaction_pda(program_id: &Pubkey, multisig: &Pubkey, tx_index: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_TRANSACTION, multisig.as_ref(), &tx_index.to_le_bytes()],
        program_id,
    )
}

pub fn spending_limit_pda(program_id: &Pubkey, multisig: &Pubkey, seed: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_SPENDING_LIMIT, multisig.as_ref(), seed.as_ref()],
        program_id,
    )
}

pub fn tx_buffer_pda(
    program_id: &Pubkey,
    multisig: &Pubkey,
    creator: &Pubkey,
    buffer_index: u8,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[
            SEED_PREFIX,
            SEED_TX_BUFFER,
            multisig.as_ref(),
            creator.as_ref(),
            &[buffer_index],
        ],
        program_id,
    )
}

pub fn batch_pda(program_id: &Pubkey, multisig: &Pubkey, tx_index: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_BATCH, multisig.as_ref(), &tx_index.to_le_bytes()],
        program_id,
    )
}

pub fn batch_tx_pda(
    program_id: &Pubkey,
    multisig: &Pubkey,
    batch_index: u64,
    tx_idx: u32,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[
            SEED_PREFIX,
            SEED_BATCH_TX,
            multisig.as_ref(),
            &batch_index.to_le_bytes(),
            &tx_idx.to_le_bytes(),
        ],
        program_id,
    )
}

// ---------------------------------------------------------------------------
// Period helper
// ---------------------------------------------------------------------------

pub fn period_to_seconds(period: u8) -> Result<Option<i64>, SquadsError> {
    match period {
        PERIOD_ONE_TIME => Ok(None),
        PERIOD_DAY => Ok(Some(DAY_SECS)),
        PERIOD_WEEK => Ok(Some(WEEK_SECS)),
        PERIOD_MONTH => Ok(Some(MONTH_SECS)),
        _ => Err(SquadsError::SpendingLimitInvalidPeriod),
    }
}

// ---------------------------------------------------------------------------
// Member & Multisig
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Member {
    pub key: Pubkey,
    pub permissions: u8,
}

impl Member {
    #[inline]
    pub fn has(&self, perm: u8) -> bool {
        (self.permissions & perm) != 0
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Multisig {
    pub creator: Pubkey,
    pub salt: u64,
    pub config_authority: Pubkey,
    pub threshold: u16,
    pub time_lock: u32,
    pub transaction_index: u64,
    pub stale_transaction_index: u64,
    pub rent_collector: Pubkey,
    pub bump: u8,
    pub members: Vec<Member>,
}

impl Multisig {
    pub fn num_proposers(&self) -> usize {
        self.members.iter().filter(|m| m.has(PERM_INITIATE)).count()
    }

    pub fn num_voters(&self) -> usize {
        self.members.iter().filter(|m| m.has(PERM_VOTE)).count()
    }

    pub fn num_executors(&self) -> usize {
        self.members.iter().filter(|m| m.has(PERM_EXECUTE)).count()
    }

    pub fn is_member(&self, key: &Pubkey) -> Option<usize> {
        self.members.binary_search_by_key(key, |m| m.key).ok()
    }

    pub fn member_has_permission(&self, key: &Pubkey, perm: u8) -> bool {
        match self.is_member(key) {
            Some(idx) => self.members[idx].has(perm),
            None => false,
        }
    }

    /// Rejection cutoff = `voting_members - threshold + 1`.
    pub fn cutoff(&self) -> Result<usize, SquadsError> {
        let voters = self.num_voters();
        let thr = usize::from(self.threshold);
        voters
            .checked_sub(thr)
            .and_then(|v| v.checked_add(1))
            .ok_or(SquadsError::InvalidThreshold)
    }

    pub fn sort_members(&mut self) {
        self.members.sort_by_key(|m| m.key);
    }

    pub fn add_member(&mut self, member: Member) -> Result<(), SquadsError> {
        if member.key == Pubkey::default() {
            return Err(SquadsError::InvalidMemberKey);
        }
        if member.permissions > PERM_ALL {
            return Err(SquadsError::UnknownPermission);
        }
        if self.members.len() >= MAX_MEMBERS {
            return Err(SquadsError::TooManyMembers);
        }
        if self.is_member(&member.key).is_some() {
            return Err(SquadsError::DuplicateMember);
        }
        self.members.push(member);
        self.sort_members();
        Ok(())
    }

    pub fn remove_member(&mut self, key: &Pubkey) -> Result<(), SquadsError> {
        if self.members.len() <= 1 {
            return Err(SquadsError::RemoveLastMember);
        }
        let idx = self.is_member(key).ok_or(SquadsError::NotAMember)?;
        self.members.remove(idx);
        Ok(())
    }

    pub fn invalidate_prior_transactions(&mut self) {
        self.stale_transaction_index = self.transaction_index;
    }

    /// Exact Squads v4 consensus invariant check.
    pub fn invariant(&self) -> Result<(), SquadsError> {
        if self.members.is_empty() {
            return Err(SquadsError::EmptyMembers);
        }
        if self.members.len() > MAX_MEMBERS {
            return Err(SquadsError::TooManyMembers);
        }
        for m in &self.members {
            if m.key == Pubkey::default() {
                return Err(SquadsError::InvalidMemberKey);
            }
            if m.permissions > PERM_ALL {
                return Err(SquadsError::UnknownPermission);
            }
        }
        // Members must be strictly sorted (guarantees uniqueness).
        for win in self.members.windows(2) {
            if win[0].key >= win[1].key {
                return Err(SquadsError::DuplicateMember);
            }
        }
        if self.num_proposers() == 0 {
            return Err(SquadsError::NoProposers);
        }
        if self.num_executors() == 0 {
            return Err(SquadsError::NoExecutors);
        }
        let num_voters = self.num_voters();
        if num_voters == 0 {
            return Err(SquadsError::NoVoters);
        }
        if self.threshold == 0 || usize::from(self.threshold) > num_voters {
            return Err(SquadsError::InvalidThreshold);
        }
        if self.stale_transaction_index > self.transaction_index {
            return Err(SquadsError::InvalidTransactionIndex);
        }
        if self.time_lock > MAX_TIME_LOCK {
            return Err(SquadsError::TimeLockExceedsMax);
        }
        Ok(())
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < MULTISIG_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.members.len() > MAX_MEMBERS {
            return Err(SquadsError::TooManyMembers.into());
        }
        dst[..MULTISIG_SIZE].fill(0);
        dst[0..8].copy_from_slice(DISC_MULTISIG);
        dst[8..40].copy_from_slice(self.creator.as_ref());
        dst[40..48].copy_from_slice(&self.salt.to_le_bytes());
        dst[48..80].copy_from_slice(self.config_authority.as_ref());
        dst[80..82].copy_from_slice(&self.threshold.to_le_bytes());
        dst[82..86].copy_from_slice(&self.time_lock.to_le_bytes());
        dst[86..94].copy_from_slice(&self.transaction_index.to_le_bytes());
        dst[94..102].copy_from_slice(&self.stale_transaction_index.to_le_bytes());
        dst[102..134].copy_from_slice(self.rent_collector.as_ref());
        dst[134] = self.bump;
        dst[135] = self.members.len() as u8;
        let mut off = MULTISIG_HEADER_SIZE;
        for m in &self.members {
            dst[off..off + 32].copy_from_slice(m.key.as_ref());
            dst[off + 32] = m.permissions;
            off += MEMBER_SIZE;
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < MULTISIG_SIZE || &src[0..8] != DISC_MULTISIG {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let members_len = src[135] as usize;
        if members_len > MAX_MEMBERS {
            return Err(SquadsError::TooManyMembers.into());
        }
        let mut members = Vec::with_capacity(members_len);
        let mut off = MULTISIG_HEADER_SIZE;
        for _ in 0..members_len {
            let key = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
            let permissions = src[off + 32];
            members.push(Member { key, permissions });
            off += MEMBER_SIZE;
        }
        Ok(Self {
            creator: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            salt: u64::from_le_bytes(src[40..48].try_into().unwrap()),
            config_authority: Pubkey::new_from_array(src[48..80].try_into().unwrap()),
            threshold: u16::from_le_bytes(src[80..82].try_into().unwrap()),
            time_lock: u32::from_le_bytes(src[82..86].try_into().unwrap()),
            transaction_index: u64::from_le_bytes(src[86..94].try_into().unwrap()),
            stale_transaction_index: u64::from_le_bytes(src[94..102].try_into().unwrap()),
            rent_collector: Pubkey::new_from_array(src[102..134].try_into().unwrap()),
            bump: src[134],
            members,
        })
    }
}

// ---------------------------------------------------------------------------
// Proposal
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proposal {
    pub multisig: Pubkey,
    pub transaction_index: u64,
    pub status: u8,
    pub status_timestamp: i64,
    pub bump: u8,
    pub approved: Vec<Pubkey>,
    pub rejected: Vec<Pubkey>,
    pub cancelled: Vec<Pubkey>,
}

impl Proposal {
    pub fn approve(&mut self, member: Pubkey, threshold: usize, now: i64) -> Result<(), SquadsError> {
        if let Ok(idx) = self.rejected.binary_search(&member) {
            self.rejected.remove(idx);
        }
        match self.approved.binary_search(&member) {
            Ok(_) => return Err(SquadsError::AlreadyApproved),
            Err(pos) => {
                if self.approved.len() >= MAX_MEMBERS {
                    return Err(SquadsError::TooManyMembers);
                }
                self.approved.insert(pos, member);
            }
        }
        if self.approved.len() >= threshold {
            self.status = STATUS_APPROVED;
            self.status_timestamp = now;
        }
        Ok(())
    }

    pub fn reject(&mut self, member: Pubkey, cutoff: usize, now: i64) -> Result<(), SquadsError> {
        if let Ok(idx) = self.approved.binary_search(&member) {
            self.approved.remove(idx);
        }
        match self.rejected.binary_search(&member) {
            Ok(_) => return Err(SquadsError::AlreadyRejected),
            Err(pos) => {
                if self.rejected.len() >= MAX_MEMBERS {
                    return Err(SquadsError::TooManyMembers);
                }
                self.rejected.insert(pos, member);
            }
        }
        if self.rejected.len() >= cutoff {
            self.status = STATUS_REJECTED;
            self.status_timestamp = now;
        }
        Ok(())
    }

    pub fn cancel(&mut self, member: Pubkey, threshold: usize, now: i64) -> Result<(), SquadsError> {
        match self.cancelled.binary_search(&member) {
            Ok(_) => return Err(SquadsError::AlreadyCancelled),
            Err(pos) => {
                if self.cancelled.len() >= MAX_MEMBERS {
                    return Err(SquadsError::TooManyMembers);
                }
                self.cancelled.insert(pos, member);
            }
        }
        if self.cancelled.len() >= threshold {
            self.status = STATUS_CANCELLED;
            self.status_timestamp = now;
        }
        Ok(())
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < PROPOSAL_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.approved.len() > MAX_MEMBERS
            || self.rejected.len() > MAX_MEMBERS
            || self.cancelled.len() > MAX_MEMBERS
        {
            return Err(SquadsError::TooManyMembers.into());
        }
        dst[..PROPOSAL_SIZE].fill(0);
        dst[0..8].copy_from_slice(DISC_PROPOSAL);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..48].copy_from_slice(&self.transaction_index.to_le_bytes());
        dst[48] = self.status;
        dst[49..57].copy_from_slice(&self.status_timestamp.to_le_bytes());
        dst[57] = self.bump;
        dst[58] = self.approved.len() as u8;
        dst[59] = self.rejected.len() as u8;
        dst[60] = self.cancelled.len() as u8;
        for (i, k) in self.approved.iter().enumerate() {
            let off = PROPOSAL_APPROVED_OFFSET + i * 32;
            dst[off..off + 32].copy_from_slice(k.as_ref());
        }
        for (i, k) in self.rejected.iter().enumerate() {
            let off = PROPOSAL_REJECTED_OFFSET + i * 32;
            dst[off..off + 32].copy_from_slice(k.as_ref());
        }
        for (i, k) in self.cancelled.iter().enumerate() {
            let off = PROPOSAL_CANCELLED_OFFSET + i * 32;
            dst[off..off + 32].copy_from_slice(k.as_ref());
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < PROPOSAL_SIZE || &src[0..8] != DISC_PROPOSAL {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let status = src[48];
        if status > STATUS_CANCELLED {
            return Err(SquadsError::InvalidProposalStatus.into());
        }
        let app_len = src[58] as usize;
        let rej_len = src[59] as usize;
        let can_len = src[60] as usize;
        if app_len > MAX_MEMBERS || rej_len > MAX_MEMBERS || can_len > MAX_MEMBERS {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let read_vec = |base: usize, len: usize| -> Vec<Pubkey> {
            let mut out = Vec::with_capacity(len);
            for i in 0..len {
                let off = base + i * 32;
                out.push(Pubkey::new_from_array(src[off..off + 32].try_into().unwrap()));
            }
            out
        };
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            transaction_index: u64::from_le_bytes(src[40..48].try_into().unwrap()),
            status,
            status_timestamp: i64::from_le_bytes(src[49..57].try_into().unwrap()),
            bump: src[57],
            approved: read_vec(PROPOSAL_APPROVED_OFFSET, app_len),
            rejected: read_vec(PROPOSAL_REJECTED_OFFSET, rej_len),
            cancelled: read_vec(PROPOSAL_CANCELLED_OFFSET, can_len),
        })
    }
}

// ---------------------------------------------------------------------------
// VaultTransaction
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredAccountMeta {
    pub pubkey: Pubkey,
    pub is_signer: bool,
    pub is_writable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredInstruction {
    pub program_id: Pubkey,
    pub accounts: Vec<StoredAccountMeta>,
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultTransaction {
    pub multisig: Pubkey,
    pub creator: Pubkey,
    pub index: u64,
    pub vault_index: u8,
    pub vault_bump: u8,
    pub bump: u8,
    pub instructions: Vec<StoredInstruction>,
}

pub fn parse_stored_instructions(src: &[u8]) -> Result<(Vec<StoredInstruction>, usize), ProgramError> {
    let mut off = 0usize;
    let num_ixs = *src.get(off).ok_or(SquadsError::InvalidTransactionMessage)? as usize;
    off += 1;
    if num_ixs == 0 || num_ixs > MAX_VAULT_TX_IXS {
        return Err(SquadsError::InvalidTransactionMessage.into());
    }
    let mut ixs = Vec::with_capacity(num_ixs);
    for _ in 0..num_ixs {
        if off + 33 > src.len() {
            return Err(SquadsError::InvalidTransactionMessage.into());
        }
        let program_id = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
        off += 32;
        let num_accounts = src[off] as usize;
        off += 1;
        if num_accounts > MAX_VAULT_TX_ACCOUNTS_PER_IX {
            return Err(SquadsError::InvalidTransactionMessage.into());
        }
        let mut accounts = Vec::with_capacity(num_accounts);
        for _ in 0..num_accounts {
            if off + 34 > src.len() {
                return Err(SquadsError::InvalidTransactionMessage.into());
            }
            let pubkey = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
            let is_signer_b = src[off + 32];
            let is_writable_b = src[off + 33];
            if is_signer_b > 1 || is_writable_b > 1 {
                return Err(SquadsError::InvalidTransactionMessage.into());
            }
            off += 34;
            accounts.push(StoredAccountMeta {
                pubkey,
                is_signer: is_signer_b == 1,
                is_writable: is_writable_b == 1,
            });
        }
        if off + 2 > src.len() {
            return Err(SquadsError::InvalidTransactionMessage.into());
        }
        let data_len = u16::from_le_bytes(src[off..off + 2].try_into().unwrap()) as usize;
        off += 2;
        if data_len > MAX_VAULT_TX_DATA_LEN || off + data_len > src.len() {
            return Err(SquadsError::InvalidTransactionMessage.into());
        }
        let data = src[off..off + data_len].to_vec();
        off += data_len;
        ixs.push(StoredInstruction {
            program_id,
            accounts,
            data,
        });
    }
    Ok((ixs, off))
}

pub fn serialized_instructions_len(ixs: &[StoredInstruction]) -> usize {
    let mut len = 1usize; // num_ixs
    for ix in ixs {
        len += 32 + 1 + ix.accounts.len() * 34 + 2 + ix.data.len();
    }
    len
}

impl VaultTransaction {
    pub fn packed_len(&self) -> usize {
        VAULT_TX_HEADER_SIZE - 1 + serialized_instructions_len(&self.instructions)
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        let needed = self.packed_len();
        if dst.len() < needed {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[0..8].copy_from_slice(DISC_VAULT_TX);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..72].copy_from_slice(self.creator.as_ref());
        dst[72..80].copy_from_slice(&self.index.to_le_bytes());
        dst[80] = self.vault_index;
        dst[81] = self.vault_bump;
        dst[82] = self.bump;
        dst[83] = self.instructions.len() as u8;
        let mut off = VAULT_TX_HEADER_SIZE;
        for ix in &self.instructions {
            dst[off..off + 32].copy_from_slice(ix.program_id.as_ref());
            off += 32;
            dst[off] = ix.accounts.len() as u8;
            off += 1;
            for acc in &ix.accounts {
                dst[off..off + 32].copy_from_slice(acc.pubkey.as_ref());
                dst[off + 32] = if acc.is_signer { 1 } else { 0 };
                dst[off + 33] = if acc.is_writable { 1 } else { 0 };
                off += 34;
            }
            dst[off..off + 2].copy_from_slice(&(ix.data.len() as u16).to_le_bytes());
            off += 2;
            dst[off..off + ix.data.len()].copy_from_slice(&ix.data);
            off += ix.data.len();
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < VAULT_TX_HEADER_SIZE || &src[0..8] != DISC_VAULT_TX {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let (instructions, _consumed) = parse_stored_instructions(&src[VAULT_TX_HEADER_SIZE - 1..])?;
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(src[40..72].try_into().unwrap()),
            index: u64::from_le_bytes(src[72..80].try_into().unwrap()),
            vault_index: src[80],
            vault_bump: src[81],
            bump: src[82],
            instructions,
        })
    }
}

// ---------------------------------------------------------------------------
// ConfigTransaction
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfigAction {
    AddMember {
        key: Pubkey,
        permissions: u8,
    },
    RemoveMember {
        key: Pubkey,
    },
    ChangeThreshold {
        new_threshold: u16,
    },
    SetTimeLock {
        new_time_lock: u32,
    },
    SetRentCollector {
        new_rent_collector: Pubkey,
    },
    AddSpendingLimit {
        seed: Pubkey,
        vault_index: u8,
        mint: Pubkey,
        amount: u64,
        period: u8,
        members: Vec<Pubkey>,
        destinations: Vec<Pubkey>,
    },
    RemoveSpendingLimit {
        spending_limit: Pubkey,
    },
}

impl ConfigAction {
    pub fn packed_len(&self) -> usize {
        match self {
            ConfigAction::AddMember { .. } => 1 + 32 + 1,
            ConfigAction::RemoveMember { .. } => 1 + 32,
            ConfigAction::ChangeThreshold { .. } => 1 + 2,
            ConfigAction::SetTimeLock { .. } => 1 + 4,
            ConfigAction::SetRentCollector { .. } => 1 + 32,
            ConfigAction::AddSpendingLimit {
                members,
                destinations,
                ..
            } => 1 + 32 + 1 + 32 + 8 + 1 + 1 + members.len() * 32 + 1 + destinations.len() * 32,
            ConfigAction::RemoveSpendingLimit { .. } => 1 + 32,
        }
    }

    pub fn write_to(&self, dst: &mut [u8]) -> usize {
        match self {
            ConfigAction::AddMember { key, permissions } => {
                dst[0] = ACTION_ADD_MEMBER;
                dst[1..33].copy_from_slice(key.as_ref());
                dst[33] = *permissions;
                34
            }
            ConfigAction::RemoveMember { key } => {
                dst[0] = ACTION_REMOVE_MEMBER;
                dst[1..33].copy_from_slice(key.as_ref());
                33
            }
            ConfigAction::ChangeThreshold { new_threshold } => {
                dst[0] = ACTION_CHANGE_THRESHOLD;
                dst[1..3].copy_from_slice(&new_threshold.to_le_bytes());
                3
            }
            ConfigAction::SetTimeLock { new_time_lock } => {
                dst[0] = ACTION_SET_TIME_LOCK;
                dst[1..5].copy_from_slice(&new_time_lock.to_le_bytes());
                5
            }
            ConfigAction::SetRentCollector { new_rent_collector } => {
                dst[0] = ACTION_SET_RENT_COLLECTOR;
                dst[1..33].copy_from_slice(new_rent_collector.as_ref());
                33
            }
            ConfigAction::AddSpendingLimit {
                seed,
                vault_index,
                mint,
                amount,
                period,
                members,
                destinations,
            } => {
                let mut off = 0;
                dst[off] = ACTION_ADD_SPENDING_LIMIT;
                off += 1;
                dst[off..off + 32].copy_from_slice(seed.as_ref());
                off += 32;
                dst[off] = *vault_index;
                off += 1;
                dst[off..off + 32].copy_from_slice(mint.as_ref());
                off += 32;
                dst[off..off + 8].copy_from_slice(&amount.to_le_bytes());
                off += 8;
                dst[off] = *period;
                off += 1;
                dst[off] = members.len() as u8;
                off += 1;
                for m in members {
                    dst[off..off + 32].copy_from_slice(m.as_ref());
                    off += 32;
                }
                dst[off] = destinations.len() as u8;
                off += 1;
                for d in destinations {
                    dst[off..off + 32].copy_from_slice(d.as_ref());
                    off += 32;
                }
                off
            }
            ConfigAction::RemoveSpendingLimit { spending_limit } => {
                dst[0] = ACTION_REMOVE_SPENDING_LIMIT;
                dst[1..33].copy_from_slice(spending_limit.as_ref());
                33
            }
        }
    }
}

pub fn parse_spending_limit_params(
    src: &[u8],
) -> Result<(Pubkey, u8, Pubkey, u64, u8, Vec<Pubkey>, Vec<Pubkey>, usize), ProgramError> {
    if src.len() < 75 {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut off = 0;
    let seed = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
    off += 32;
    let vault_index = src[off];
    off += 1;
    let mint = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
    off += 32;
    let amount = u64::from_le_bytes(src[off..off + 8].try_into().unwrap());
    off += 8;
    let period = src[off];
    off += 1;
    let members_len = src[off] as usize;
    off += 1;
    if members_len == 0 || members_len > MAX_SPENDING_LIMIT_MEMBERS {
        return Err(SquadsError::EmptyMembers.into());
    }
    if off + members_len * 32 + 1 > src.len() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut members = Vec::with_capacity(members_len);
    for _ in 0..members_len {
        members.push(Pubkey::new_from_array(src[off..off + 32].try_into().unwrap()));
        off += 32;
    }
    let dest_len = src[off] as usize;
    off += 1;
    if dest_len > MAX_SPENDING_LIMIT_DESTINATIONS {
        return Err(SquadsError::TooManyDestinations.into());
    }
    if off + dest_len * 32 > src.len() {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut destinations = Vec::with_capacity(dest_len);
    for _ in 0..dest_len {
        destinations.push(Pubkey::new_from_array(src[off..off + 32].try_into().unwrap()));
        off += 32;
    }
    Ok((seed, vault_index, mint, amount, period, members, destinations, off))
}

pub fn parse_config_actions(src: &[u8]) -> Result<(Vec<ConfigAction>, usize), ProgramError> {
    let mut off = 0usize;
    let num_actions = *src.get(off).ok_or(SquadsError::InvalidInstruction)? as usize;
    off += 1;
    if num_actions == 0 || num_actions > MAX_CONFIG_ACTIONS {
        return Err(SquadsError::InvalidInstruction.into());
    }
    let mut actions = Vec::with_capacity(num_actions);
    for _ in 0..num_actions {
        let kind = *src.get(off).ok_or(SquadsError::InvalidInstruction)?;
        off += 1;
        match kind {
            ACTION_ADD_MEMBER => {
                if off + 33 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let key = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
                let permissions = src[off + 32];
                off += 33;
                if key == Pubkey::default() {
                    return Err(SquadsError::InvalidMemberKey.into());
                }
                if permissions > PERM_ALL {
                    return Err(SquadsError::UnknownPermission.into());
                }
                actions.push(ConfigAction::AddMember { key, permissions });
            }
            ACTION_REMOVE_MEMBER => {
                if off + 32 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let key = Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
                off += 32;
                actions.push(ConfigAction::RemoveMember { key });
            }
            ACTION_CHANGE_THRESHOLD => {
                if off + 2 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let new_threshold = u16::from_le_bytes(src[off..off + 2].try_into().unwrap());
                off += 2;
                actions.push(ConfigAction::ChangeThreshold { new_threshold });
            }
            ACTION_SET_TIME_LOCK => {
                if off + 4 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let new_time_lock = u32::from_le_bytes(src[off..off + 4].try_into().unwrap());
                off += 4;
                if new_time_lock > MAX_TIME_LOCK {
                    return Err(SquadsError::TimeLockExceedsMax.into());
                }
                actions.push(ConfigAction::SetTimeLock { new_time_lock });
            }
            ACTION_SET_RENT_COLLECTOR => {
                if off + 32 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let new_rent_collector =
                    Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
                off += 32;
                actions.push(ConfigAction::SetRentCollector { new_rent_collector });
            }
            ACTION_ADD_SPENDING_LIMIT => {
                let (seed, vault_index, mint, amount, period, members, destinations, used) =
                    parse_spending_limit_params(&src[off..])?;
                off += used;
                if amount == 0 {
                    return Err(SquadsError::SpendingLimitInvalidAmount.into());
                }
                period_to_seconds(period)?;
                actions.push(ConfigAction::AddSpendingLimit {
                    seed,
                    vault_index,
                    mint,
                    amount,
                    period,
                    members,
                    destinations,
                });
            }
            ACTION_REMOVE_SPENDING_LIMIT => {
                if off + 32 > src.len() {
                    return Err(SquadsError::InvalidInstruction.into());
                }
                let spending_limit =
                    Pubkey::new_from_array(src[off..off + 32].try_into().unwrap());
                off += 32;
                actions.push(ConfigAction::RemoveSpendingLimit { spending_limit });
            }
            _ => return Err(SquadsError::InvalidInstruction.into()),
        }
    }
    Ok((actions, off))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigTransaction {
    pub multisig: Pubkey,
    pub creator: Pubkey,
    pub index: u64,
    pub bump: u8,
    pub actions: Vec<ConfigAction>,
}

impl ConfigTransaction {
    pub fn packed_len(&self) -> usize {
        CONFIG_TX_HEADER_SIZE + self.actions.iter().map(|a| a.packed_len()).sum::<usize>()
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        let needed = self.packed_len();
        if dst.len() < needed {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[0..8].copy_from_slice(DISC_CONFIG_TX);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..72].copy_from_slice(self.creator.as_ref());
        dst[72..80].copy_from_slice(&self.index.to_le_bytes());
        dst[80] = self.bump;
        dst[81] = self.actions.len() as u8;
        let mut off = CONFIG_TX_HEADER_SIZE;
        for action in &self.actions {
            off += action.write_to(&mut dst[off..]);
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < CONFIG_TX_HEADER_SIZE || &src[0..8] != DISC_CONFIG_TX {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let (actions, _consumed) = parse_config_actions(&src[CONFIG_TX_HEADER_SIZE - 1..])?;
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(src[40..72].try_into().unwrap()),
            index: u64::from_le_bytes(src[72..80].try_into().unwrap()),
            bump: src[80],
            actions,
        })
    }
}

// ---------------------------------------------------------------------------
// SpendingLimit
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpendingLimit {
    pub multisig: Pubkey,
    pub seed: Pubkey,
    pub vault_index: u8,
    pub mint: Pubkey,
    pub amount: u64,
    pub period: u8,
    pub remaining_amount: u64,
    pub last_reset: i64,
    pub bump: u8,
    pub members: Vec<Pubkey>,
    pub destinations: Vec<Pubkey>,
}

impl SpendingLimit {
    pub fn invariant(&self) -> Result<(), SquadsError> {
        if self.amount == 0 {
            return Err(SquadsError::SpendingLimitInvalidAmount);
        }
        period_to_seconds(self.period)?;
        if self.members.is_empty() || self.members.len() > MAX_SPENDING_LIMIT_MEMBERS {
            return Err(SquadsError::EmptyMembers);
        }
        for m in &self.members {
            if *m == Pubkey::default() {
                return Err(SquadsError::InvalidMemberKey);
            }
        }
        for win in self.members.windows(2) {
            if win[0] >= win[1] {
                return Err(SquadsError::DuplicateMember);
            }
        }
        if self.destinations.len() > MAX_SPENDING_LIMIT_DESTINATIONS {
            return Err(SquadsError::TooManyDestinations);
        }
        for d in &self.destinations {
            if *d == Pubkey::default() {
                return Err(SquadsError::InvalidDestination);
            }
        }
        Ok(())
    }

    /// Resets `remaining_amount` if `period` has elapsed, then debits `amount`.
    pub fn consume(&mut self, member: &Pubkey, destination: &Pubkey, amount: u64, now: i64) -> Result<(), SquadsError> {
        if self.members.binary_search(member).is_err() {
            return Err(SquadsError::Unauthorized);
        }
        if !self.destinations.is_empty() && !self.destinations.contains(destination) {
            return Err(SquadsError::InvalidDestination);
        }
        if amount == 0 {
            return Err(SquadsError::SpendingLimitInvalidAmount);
        }
        if let Some(period_secs) = period_to_seconds(self.period)? {
            let elapsed = now.checked_sub(self.last_reset).ok_or(SquadsError::ArithmeticOverflow)?;
            if elapsed >= period_secs {
                self.remaining_amount = self.amount;
                let periods_passed = elapsed / period_secs;
                let advance = periods_passed
                    .checked_mul(period_secs)
                    .ok_or(SquadsError::ArithmeticOverflow)?;
                self.last_reset = self
                    .last_reset
                    .checked_add(advance)
                    .ok_or(SquadsError::ArithmeticOverflow)?;
            }
        }
        self.remaining_amount = self
            .remaining_amount
            .checked_sub(amount)
            .ok_or(SquadsError::SpendingLimitExceeded)?;
        Ok(())
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < SPENDING_LIMIT_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.members.len() > MAX_SPENDING_LIMIT_MEMBERS
            || self.destinations.len() > MAX_SPENDING_LIMIT_DESTINATIONS
        {
            return Err(SquadsError::InvalidAccountData.into());
        }
        dst[..SPENDING_LIMIT_SIZE].fill(0);
        dst[0..8].copy_from_slice(DISC_SPENDING_LIMIT);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..72].copy_from_slice(self.seed.as_ref());
        dst[72] = self.vault_index;
        dst[73..105].copy_from_slice(self.mint.as_ref());
        dst[105..113].copy_from_slice(&self.amount.to_le_bytes());
        dst[113] = self.period;
        dst[114..122].copy_from_slice(&self.remaining_amount.to_le_bytes());
        dst[122..130].copy_from_slice(&self.last_reset.to_le_bytes());
        dst[130] = self.bump;
        dst[131] = self.members.len() as u8;
        dst[132] = self.destinations.len() as u8;
        for (i, m) in self.members.iter().enumerate() {
            let off = SPENDING_LIMIT_MEMBERS_OFFSET + i * 32;
            dst[off..off + 32].copy_from_slice(m.as_ref());
        }
        for (i, d) in self.destinations.iter().enumerate() {
            let off = SPENDING_LIMIT_DESTINATIONS_OFFSET + i * 32;
            dst[off..off + 32].copy_from_slice(d.as_ref());
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < SPENDING_LIMIT_SIZE || &src[0..8] != DISC_SPENDING_LIMIT {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let members_len = src[131] as usize;
        let dest_len = src[132] as usize;
        if members_len > MAX_SPENDING_LIMIT_MEMBERS || dest_len > MAX_SPENDING_LIMIT_DESTINATIONS {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let mut members = Vec::with_capacity(members_len);
        for i in 0..members_len {
            let off = SPENDING_LIMIT_MEMBERS_OFFSET + i * 32;
            members.push(Pubkey::new_from_array(src[off..off + 32].try_into().unwrap()));
        }
        let mut destinations = Vec::with_capacity(dest_len);
        for i in 0..dest_len {
            let off = SPENDING_LIMIT_DESTINATIONS_OFFSET + i * 32;
            destinations.push(Pubkey::new_from_array(src[off..off + 32].try_into().unwrap()));
        }
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            seed: Pubkey::new_from_array(src[40..72].try_into().unwrap()),
            vault_index: src[72],
            mint: Pubkey::new_from_array(src[73..105].try_into().unwrap()),
            amount: u64::from_le_bytes(src[105..113].try_into().unwrap()),
            period: src[113],
            remaining_amount: u64::from_le_bytes(src[114..122].try_into().unwrap()),
            last_reset: i64::from_le_bytes(src[122..130].try_into().unwrap()),
            bump: src[130],
            members,
            destinations,
        })
    }
}

// ---------------------------------------------------------------------------
// Shared stored-instruction writer
// ---------------------------------------------------------------------------

pub fn write_stored_instructions(ixs: &[StoredInstruction], dst: &mut [u8]) -> usize {
    let mut off = 0usize;
    dst[off] = ixs.len() as u8;
    off += 1;
    for ix in ixs {
        dst[off..off + 32].copy_from_slice(ix.program_id.as_ref());
        off += 32;
        dst[off] = ix.accounts.len() as u8;
        off += 1;
        for acc in &ix.accounts {
            dst[off..off + 32].copy_from_slice(acc.pubkey.as_ref());
            dst[off + 32] = if acc.is_signer { 1 } else { 0 };
            dst[off + 33] = if acc.is_writable { 1 } else { 0 };
            off += 34;
        }
        dst[off..off + 2].copy_from_slice(&(ix.data.len() as u16).to_le_bytes());
        off += 2;
        dst[off..off + ix.data.len()].copy_from_slice(&ix.data);
        off += ix.data.len();
    }
    off
}

// ---------------------------------------------------------------------------
// TransactionBuffer (Squads v4 multi-tx staging for PQ payloads <= 4,096 B)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransactionBufferHeader {
    pub multisig: Pubkey,
    pub creator: Pubkey,
    pub buffer_index: u8,
    pub vault_index: u8,
    pub final_buffer_hash: [u8; 32],
    pub final_buffer_size: u16,
    pub written_len: u16,
    pub bump: u8,
}

impl TransactionBufferHeader {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < TX_BUFFER_HEADER_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[0..8].copy_from_slice(DISC_TX_BUFFER);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..72].copy_from_slice(self.creator.as_ref());
        dst[72] = self.buffer_index;
        dst[73] = self.vault_index;
        dst[74..106].copy_from_slice(&self.final_buffer_hash);
        dst[106..108].copy_from_slice(&self.final_buffer_size.to_le_bytes());
        dst[108..110].copy_from_slice(&self.written_len.to_le_bytes());
        dst[110] = self.bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < TX_BUFFER_HEADER_SIZE || &src[0..8] != DISC_TX_BUFFER {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let final_buffer_size = u16::from_le_bytes(src[106..108].try_into().unwrap());
        let written_len = u16::from_le_bytes(src[108..110].try_into().unwrap());
        if final_buffer_size == 0 || usize::from(final_buffer_size) > MAX_TX_BUFFER_SIZE {
            return Err(SquadsError::InvalidBufferSize.into());
        }
        if written_len > final_buffer_size
            || src.len() < TX_BUFFER_HEADER_SIZE + usize::from(final_buffer_size)
        {
            return Err(SquadsError::InvalidAccountData.into());
        }
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(src[40..72].try_into().unwrap()),
            buffer_index: src[72],
            vault_index: src[73],
            final_buffer_hash: src[74..106].try_into().unwrap(),
            final_buffer_size,
            written_len,
            bump: src[110],
        })
    }
}

// ---------------------------------------------------------------------------
// Batch & BatchTransaction (exact Squads v4 ordered multi-tx execution)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Batch {
    pub multisig: Pubkey,
    pub creator: Pubkey,
    pub index: u64,
    pub vault_index: u8,
    pub vault_bump: u8,
    pub size: u32,
    pub executed_transaction_index: u32,
    pub bump: u8,
}

impl Batch {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < BATCH_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[..BATCH_SIZE].fill(0);
        dst[0..8].copy_from_slice(DISC_BATCH);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..72].copy_from_slice(self.creator.as_ref());
        dst[72..80].copy_from_slice(&self.index.to_le_bytes());
        dst[80] = self.vault_index;
        dst[81] = self.vault_bump;
        dst[82..86].copy_from_slice(&self.size.to_le_bytes());
        dst[86..90].copy_from_slice(&self.executed_transaction_index.to_le_bytes());
        dst[90] = self.bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < BATCH_SIZE || &src[0..8] != DISC_BATCH {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let size = u32::from_le_bytes(src[82..86].try_into().unwrap());
        let executed_transaction_index = u32::from_le_bytes(src[86..90].try_into().unwrap());
        if executed_transaction_index > size {
            return Err(SquadsError::InvalidAccountData.into());
        }
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(src[40..72].try_into().unwrap()),
            index: u64::from_le_bytes(src[72..80].try_into().unwrap()),
            vault_index: src[80],
            vault_bump: src[81],
            size,
            executed_transaction_index,
            bump: src[90],
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BatchTransaction {
    pub multisig: Pubkey,
    pub batch_index: u64,
    pub transaction_index: u32,
    pub bump: u8,
    pub instructions: Vec<StoredInstruction>,
}

impl BatchTransaction {
    pub fn packed_len(&self) -> usize {
        BATCH_TX_HEADER_SIZE + serialized_instructions_len(&self.instructions)
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        let needed = self.packed_len();
        if dst.len() < needed {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[0..8].copy_from_slice(DISC_BATCH_TX);
        dst[8..40].copy_from_slice(self.multisig.as_ref());
        dst[40..48].copy_from_slice(&self.batch_index.to_le_bytes());
        dst[48..52].copy_from_slice(&self.transaction_index.to_le_bytes());
        dst[52] = self.bump;
        write_stored_instructions(&self.instructions, &mut dst[BATCH_TX_HEADER_SIZE..]);
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < BATCH_TX_HEADER_SIZE || &src[0..8] != DISC_BATCH_TX {
            return Err(SquadsError::InvalidAccountData.into());
        }
        let (instructions, _consumed) = parse_stored_instructions(&src[BATCH_TX_HEADER_SIZE..])?;
        Ok(Self {
            multisig: Pubkey::new_from_array(src[8..40].try_into().unwrap()),
            batch_index: u64::from_le_bytes(src[40..48].try_into().unwrap()),
            transaction_index: u32::from_le_bytes(src[48..52].try_into().unwrap()),
            bump: src[52],
            instructions,
        })
    }
}
