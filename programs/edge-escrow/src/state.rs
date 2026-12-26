//! Fixed-size account layouts for `edge-escrow`.
//!
//! Offsets are absolute and match CONTRACT.md verbatim:
//!
//! `EscrowAccount` (188 bytes, discriminator `EDGESC01`)
//!   [0..8]     discriminator
//!   [8..40]    sender
//!   [40..72]   recipient
//!   [72..80]   schedule_id (u64 LE)
//!   [80..88]   amount_lamports (u64 LE, > 0)
//!   [88..96]   unlock_timestamp (i64 LE, 0 = no timestamp condition)
//!   [96..104]  unlock_slot (u64 LE, 0 = no slot condition)
//!   [104..112] min_recipient_balance (u64 LE, 0 = no balance condition)
//!   [112..120] created_slot (u64 LE)
//!   [120..128] settled_slot (u64 LE, 0 while locked)
//!   [128]      status (0 Locked, 1 Claimed, 2 Cancelled)
//!   [129]      cancellable (0 irrevocable, 1 sender can cancel before claim)
//!   [130]      escrow_bump
//!   [131]      vault_bump
//!   [132]      memo_len (0..=55)
//!   [133..188] memo ([u8; 55], UTF-8)
//!
//! `EscrowVault` has no account data: it is a System-Program-owned PDA holding
//! the locked native `$EDGE` lamports, so `amount_lamports` stays exact with
//! zero rent mixing.

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

pub const ESCROW_SEED: &[u8] = b"escrow";
pub const VAULT_SEED: &[u8] = b"escrow-vault";

pub const ESCROW_DISCRIMINATOR: [u8; 8] = *b"EDGESC01";

pub const ESCROW_SIZE: usize = 188;
pub const MAX_MEMO_LEN: usize = 55;

pub const STATUS_LOCKED: u8 = 0;
pub const STATUS_CLAIMED: u8 = 1;
pub const STATUS_CANCELLED: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EscrowAccount {
    pub sender: Pubkey,
    pub recipient: Pubkey,
    pub schedule_id: u64,
    pub amount_lamports: u64,
    pub unlock_timestamp: i64,
    pub unlock_slot: u64,
    pub min_recipient_balance: u64,
    pub created_slot: u64,
    pub settled_slot: u64,
    pub status: u8,
    pub cancellable: u8,
    pub escrow_bump: u8,
    pub vault_bump: u8,
    pub memo_len: u8,
    pub memo: [u8; MAX_MEMO_LEN],
}

impl EscrowAccount {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < ESCROW_SIZE || d[0..8] != ESCROW_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        let memo_len = d[132];
        if memo_len as usize > MAX_MEMO_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            sender: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            recipient: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            schedule_id: u64::from_le_bytes(d[72..80].try_into().unwrap()),
            amount_lamports: u64::from_le_bytes(d[80..88].try_into().unwrap()),
            unlock_timestamp: i64::from_le_bytes(d[88..96].try_into().unwrap()),
            unlock_slot: u64::from_le_bytes(d[96..104].try_into().unwrap()),
            min_recipient_balance: u64::from_le_bytes(d[104..112].try_into().unwrap()),
            created_slot: u64::from_le_bytes(d[112..120].try_into().unwrap()),
            settled_slot: u64::from_le_bytes(d[120..128].try_into().unwrap()),
            status: d[128],
            cancellable: d[129],
            escrow_bump: d[130],
            vault_bump: d[131],
            memo_len,
            memo: d[133..188].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < ESCROW_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.memo_len as usize > MAX_MEMO_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&ESCROW_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.sender.as_ref());
        d[40..72].copy_from_slice(self.recipient.as_ref());
        d[72..80].copy_from_slice(&self.schedule_id.to_le_bytes());
        d[80..88].copy_from_slice(&self.amount_lamports.to_le_bytes());
        d[88..96].copy_from_slice(&self.unlock_timestamp.to_le_bytes());
        d[96..104].copy_from_slice(&self.unlock_slot.to_le_bytes());
        d[104..112].copy_from_slice(&self.min_recipient_balance.to_le_bytes());
        d[112..120].copy_from_slice(&self.created_slot.to_le_bytes());
        d[120..128].copy_from_slice(&self.settled_slot.to_le_bytes());
        d[128] = self.status;
        d[129] = self.cancellable;
        d[130] = self.escrow_bump;
        d[131] = self.vault_bump;
        d[132] = self.memo_len;
        d[133..188].copy_from_slice(&self.memo);
        Ok(())
    }

    pub fn is_locked(&self) -> bool {
        self.status == STATUS_LOCKED
    }

    pub fn is_cancellable(&self) -> bool {
        self.cancellable == 1
    }

    pub fn memo_bytes(&self) -> &[u8] {
        &self.memo[..self.memo_len as usize]
    }
}

/// Canonical escrow PDA: `[b"escrow", sender, schedule_id_le8]`.
pub fn escrow_pda(program_id: &Pubkey, sender: &Pubkey, schedule_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[ESCROW_SEED, sender.as_ref(), &schedule_id.to_le_bytes()],
        program_id,
    )
}

/// Canonical vault PDA: `[b"escrow-vault", escrow_pda]`.
pub fn vault_pda(program_id: &Pubkey, escrow: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VAULT_SEED, escrow.as_ref()], program_id)
}

// ---------------------------------------------------------------------------
// PQ Streamflow — `StreamAccount` (261 bytes, discriminator `PQSTRM01`)
// ---------------------------------------------------------------------------
//
// Byte offsets (all little-endian):
//   [0..8]     discriminator = b"PQSTRM01"
//   [8..40]    sender (Pubkey)
//   [40..72]   recipient (Pubkey)
//   [72..104]  mint (Pubkey; Pubkey::default() = native $PQSOL)
//   [104..112] stream_id (u64 LE)
//   [112..120] created_at (i64 LE)
//   [120..128] start_time (i64 LE)
//   [128..136] cliff_time (i64 LE)
//   [136..144] cliff_amount (u64 LE)
//   [144..152] period_seconds (u64 LE, >= 1)
//   [152..160] amount_per_period (u64 LE, >= 1)
//   [160..168] deposited_amount (u64 LE, >= 1)
//   [168..176] withdrawn_amount (u64 LE)
//   [176]      flags (u8 bitmask)
//   [177]      status (u8: 0=Active, 1=Paused, 2=Cancelled, 3=Completed)
//   [178..186] paused_at (i64 LE)
//   [186..194] total_paused_seconds (u64 LE)
//   [194]      name_len (u8, 0..=64)
//   [195..259] name ([u8; 64], UTF-8, zero-padded)
//   [259]      stream_bump (u8)
//   [260]      vault_bump (u8)

pub const STREAM_SEED: &[u8] = b"pq-stream";
pub const STREAM_VAULT_SEED: &[u8] = b"pq-stream-vault";

pub const STREAM_DISCRIMINATOR: [u8; 8] = *b"PQSTRM01";

pub const STREAM_SIZE: usize = 261;
pub const MAX_STREAM_NAME_LEN: usize = 64;

pub const FLAG_CANCEL_SENDER: u8 = 1;
pub const FLAG_CANCEL_RECIPIENT: u8 = 2;
pub const FLAG_TRANSFER_SENDER: u8 = 4;
pub const FLAG_TRANSFER_RECIPIENT: u8 = 8;
pub const FLAG_PAUSABLE: u8 = 16;
pub const FLAG_CAN_TOPUP: u8 = 32;
pub const FLAG_AUTO_WITHDRAW: u8 = 64;
pub const FLAG_CAN_UPDATE_RATE: u8 = 128;
pub const ALL_STREAM_FLAGS: u8 = FLAG_CANCEL_SENDER
    | FLAG_CANCEL_RECIPIENT
    | FLAG_TRANSFER_SENDER
    | FLAG_TRANSFER_RECIPIENT
    | FLAG_PAUSABLE
    | FLAG_CAN_TOPUP
    | FLAG_AUTO_WITHDRAW
    | FLAG_CAN_UPDATE_RATE;

pub const STREAM_STATUS_ACTIVE: u8 = 0;
pub const STREAM_STATUS_PAUSED: u8 = 1;
pub const STREAM_STATUS_CANCELLED: u8 = 2;
pub const STREAM_STATUS_COMPLETED: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamAccount {
    pub sender: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub stream_id: u64,
    pub created_at: i64,
    pub start_time: i64,
    pub cliff_time: i64,
    pub cliff_amount: u64,
    pub period_seconds: u64,
    pub amount_per_period: u64,
    pub deposited_amount: u64,
    pub withdrawn_amount: u64,
    pub flags: u8,
    pub status: u8,
    pub paused_at: i64,
    pub total_paused_seconds: u64,
    pub name_len: u8,
    pub name: [u8; MAX_STREAM_NAME_LEN],
    pub stream_bump: u8,
    pub vault_bump: u8,
}

impl StreamAccount {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < STREAM_SIZE || d[0..8] != STREAM_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        let flags = d[176];
        if flags & !ALL_STREAM_FLAGS != 0 {
            return Err(ProgramError::InvalidAccountData);
        }
        let status = d[177];
        if status > STREAM_STATUS_COMPLETED {
            return Err(ProgramError::InvalidAccountData);
        }
        let name_len = d[194];
        if name_len as usize > MAX_STREAM_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        let period_seconds = u64::from_le_bytes(d[144..152].try_into().unwrap());
        let amount_per_period = u64::from_le_bytes(d[152..160].try_into().unwrap());
        if period_seconds == 0 || amount_per_period == 0 {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            sender: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            recipient: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            mint: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            stream_id: u64::from_le_bytes(d[104..112].try_into().unwrap()),
            created_at: i64::from_le_bytes(d[112..120].try_into().unwrap()),
            start_time: i64::from_le_bytes(d[120..128].try_into().unwrap()),
            cliff_time: i64::from_le_bytes(d[128..136].try_into().unwrap()),
            cliff_amount: u64::from_le_bytes(d[136..144].try_into().unwrap()),
            period_seconds,
            amount_per_period,
            deposited_amount: u64::from_le_bytes(d[160..168].try_into().unwrap()),
            withdrawn_amount: u64::from_le_bytes(d[168..176].try_into().unwrap()),
            flags,
            status,
            paused_at: i64::from_le_bytes(d[178..186].try_into().unwrap()),
            total_paused_seconds: u64::from_le_bytes(d[186..194].try_into().unwrap()),
            name_len,
            name: d[195..259].try_into().unwrap(),
            stream_bump: d[259],
            vault_bump: d[260],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < STREAM_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.name_len as usize > MAX_STREAM_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        if self.flags & !ALL_STREAM_FLAGS != 0 || self.status > STREAM_STATUS_COMPLETED {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&STREAM_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.sender.as_ref());
        d[40..72].copy_from_slice(self.recipient.as_ref());
        d[72..104].copy_from_slice(self.mint.as_ref());
        d[104..112].copy_from_slice(&self.stream_id.to_le_bytes());
        d[112..120].copy_from_slice(&self.created_at.to_le_bytes());
        d[120..128].copy_from_slice(&self.start_time.to_le_bytes());
        d[128..136].copy_from_slice(&self.cliff_time.to_le_bytes());
        d[136..144].copy_from_slice(&self.cliff_amount.to_le_bytes());
        d[144..152].copy_from_slice(&self.period_seconds.to_le_bytes());
        d[152..160].copy_from_slice(&self.amount_per_period.to_le_bytes());
        d[160..168].copy_from_slice(&self.deposited_amount.to_le_bytes());
        d[168..176].copy_from_slice(&self.withdrawn_amount.to_le_bytes());
        d[176] = self.flags;
        d[177] = self.status;
        d[178..186].copy_from_slice(&self.paused_at.to_le_bytes());
        d[186..194].copy_from_slice(&self.total_paused_seconds.to_le_bytes());
        d[194] = self.name_len;
        d[195..259].copy_from_slice(&self.name);
        d[259] = self.stream_bump;
        d[260] = self.vault_bump;
        Ok(())
    }

    pub fn is_native(&self) -> bool {
        self.mint == Pubkey::default()
    }

    pub fn is_open(&self) -> bool {
        self.status == STREAM_STATUS_ACTIVE || self.status == STREAM_STATUS_PAUSED
    }

    pub fn has_flag(&self, flag: u8) -> bool {
        self.flags & flag != 0
    }

    pub fn name_bytes(&self) -> &[u8] {
        &self.name[..self.name_len as usize]
    }

    /// Exact Streamflow linear/cliff vesting formula with pause freeze and
    /// overflow-safe `u128` arithmetic.
    ///
    /// Matches `calculateUnlockedAmount` in Streamflow SDK `contractUtils.ts`:
    /// - `eff_now = if status == Paused { paused_at } else { now }`
    /// - `adjusted = eff_now.saturating_sub(total_paused_seconds as i64)`
    /// - `gate = max(start_time, cliff_time)`
    /// - If `adjusted < gate` -> `0`
    /// - Else `min(deposited_amount, cliff_amount + ((adjusted - gate) / period_seconds) * amount_per_period)`
    pub fn unlocked_amount(&self, now: i64) -> u64 {
        if self.status == STREAM_STATUS_COMPLETED {
            return self.deposited_amount;
        }
        let eff_now = if self.status == STREAM_STATUS_PAUSED {
            self.paused_at
        } else {
            now
        };
        let paused_i64 = i64::try_from(self.total_paused_seconds).unwrap_or(i64::MAX);
        let adjusted = eff_now.saturating_sub(paused_i64);
        let gate = if self.cliff_time > self.start_time {
            self.cliff_time
        } else {
            self.start_time
        };
        if adjusted < gate {
            return 0;
        }
        let elapsed = (adjusted as i128 - gate as i128) as u128;
        let period = self.period_seconds.max(1) as u128;
        let periods = elapsed / period;
        let unlocked = periods
            .saturating_mul(self.amount_per_period as u128)
            .saturating_add(self.cliff_amount as u128);
        unlocked.min(self.deposited_amount as u128) as u64
    }

    /// Remaining amount currently withdrawable by the recipient.
    /// Always `0` for `Cancelled` or `Completed` streams.
    pub fn withdrawable_amount(&self, now: i64) -> u64 {
        if self.status == STREAM_STATUS_CANCELLED || self.status == STREAM_STATUS_COMPLETED {
            return 0;
        }
        self.unlocked_amount(now).saturating_sub(self.withdrawn_amount)
    }
}

/// Canonical stream PDA: `[b"pq-stream", sender, stream_id_le8]`.
pub fn stream_pda(program_id: &Pubkey, sender: &Pubkey, stream_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[STREAM_SEED, sender.as_ref(), &stream_id.to_le_bytes()],
        program_id,
    )
}

/// Canonical native stream vault PDA: `[b"pq-stream-vault", stream_pda]`.
pub fn stream_vault_pda(program_id: &Pubkey, stream: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[STREAM_VAULT_SEED, stream.as_ref()], program_id)
}

// ---------------------------------------------------------------------------
// Merkle Token Airdrop Distributor (Tags `10..=12`, Streamflow 1:1)
// ---------------------------------------------------------------------------
//
// `DistributorAccount` (184 bytes, discriminator `PQADRP01`):
//   [0..8]     discriminator = b"PQADRP01"
//   [8..40]    creator (Pubkey)
//   [40..72]   mint (Pubkey; Pubkey::default() = native $PQSOL)
//   [72..80]   distributor_id (u64 LE)
//   [80..112]  merkle_root ([u8; 32])
//   [112..120] max_total_claim (u64 LE)
//   [120..128] total_claimed (u64 LE)
//   [128..136] max_num_nodes (u64 LE)
//   [136..144] num_nodes_claimed (u64 LE)
//   [144..152] start_ts (i64 LE)
//   [152..160] end_ts (i64 LE)
//   [160..168] clawback_ts (i64 LE)
//   [168]      clawed_back (u8: 0 or 1)
//   [169]      bump (u8)
//   [170]      vault_bump (u8)
//   [171..184] pad ([u8; 13])
//
// `ClaimStatus` (64 bytes, discriminator `PQACLM01`):
//   [0..8]   discriminator = b"PQACLM01"
//   [8..40]  distributor (Pubkey)
//   [40..48] index (u64 LE)
//   [48..56] amount (u64 LE)
//   [56..64] claimed_at (i64 LE)

pub const AIRDROP_SEED: &[u8] = b"pq-airdrop";
pub const AIRDROP_VAULT_SEED: &[u8] = b"pq-airdrop-vault";
pub const CLAIM_STATUS_SEED: &[u8] = b"pq-airdrop-claim";

pub const DISTRIBUTOR_DISCRIMINATOR: [u8; 8] = *b"PQADRP01";
pub const VESTED_DISTRIBUTOR_DISCRIMINATOR: [u8; 8] = *b"PQVDRP01";
pub const CLAIM_STATUS_DISCRIMINATOR: [u8; 8] = *b"PQACLM01";

pub const DISTRIBUTOR_SIZE: usize = 184;
pub const VESTED_DISTRIBUTOR_SIZE: usize = 208;
pub const CLAIM_STATUS_SIZE: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DistributorAccount {
    pub creator: Pubkey,
    pub mint: Pubkey,
    pub distributor_id: u64,
    pub merkle_root: [u8; 32],
    pub max_total_claim: u64,
    pub total_claimed: u64,
    pub max_num_nodes: u64,
    pub num_nodes_claimed: u64,
    pub start_ts: i64,
    pub end_ts: i64,
    pub clawback_ts: i64,
    pub clawed_back: u8,
    pub bump: u8,
    pub vault_bump: u8,
}

impl DistributorAccount {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < DISTRIBUTOR_SIZE || d[0..8] != DISTRIBUTOR_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        let clawed_back = d[168];
        if clawed_back > 1 {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            creator: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            mint: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            distributor_id: u64::from_le_bytes(d[72..80].try_into().unwrap()),
            merkle_root: d[80..112].try_into().unwrap(),
            max_total_claim: u64::from_le_bytes(d[112..120].try_into().unwrap()),
            total_claimed: u64::from_le_bytes(d[120..128].try_into().unwrap()),
            max_num_nodes: u64::from_le_bytes(d[128..136].try_into().unwrap()),
            num_nodes_claimed: u64::from_le_bytes(d[136..144].try_into().unwrap()),
            start_ts: i64::from_le_bytes(d[144..152].try_into().unwrap()),
            end_ts: i64::from_le_bytes(d[152..160].try_into().unwrap()),
            clawback_ts: i64::from_le_bytes(d[160..168].try_into().unwrap()),
            clawed_back,
            bump: d[169],
            vault_bump: d[170],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < DISTRIBUTOR_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.clawed_back > 1 {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&DISTRIBUTOR_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.creator.as_ref());
        d[40..72].copy_from_slice(self.mint.as_ref());
        d[72..80].copy_from_slice(&self.distributor_id.to_le_bytes());
        d[80..112].copy_from_slice(&self.merkle_root);
        d[112..120].copy_from_slice(&self.max_total_claim.to_le_bytes());
        d[120..128].copy_from_slice(&self.total_claimed.to_le_bytes());
        d[128..136].copy_from_slice(&self.max_num_nodes.to_le_bytes());
        d[136..144].copy_from_slice(&self.num_nodes_claimed.to_le_bytes());
        d[144..152].copy_from_slice(&self.start_ts.to_le_bytes());
        d[152..160].copy_from_slice(&self.end_ts.to_le_bytes());
        d[160..168].copy_from_slice(&self.clawback_ts.to_le_bytes());
        d[168] = self.clawed_back;
        d[169] = self.bump;
        d[170] = self.vault_bump;
        d[171..184].fill(0);
        Ok(())
    }

    pub fn is_native(&self) -> bool {
        self.mint == Pubkey::default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClaimStatus {
    pub distributor: Pubkey,
    pub index: u64,
    pub amount: u64,
    pub claimed_at: i64,
}

impl ClaimStatus {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CLAIM_STATUS_SIZE || d[0..8] != CLAIM_STATUS_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            distributor: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            index: u64::from_le_bytes(d[40..48].try_into().unwrap()),
            amount: u64::from_le_bytes(d[48..56].try_into().unwrap()),
            claimed_at: i64::from_le_bytes(d[56..64].try_into().unwrap()),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CLAIM_STATUS_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CLAIM_STATUS_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.distributor.as_ref());
        d[40..48].copy_from_slice(&self.index.to_le_bytes());
        d[48..56].copy_from_slice(&self.amount.to_le_bytes());
        d[56..64].copy_from_slice(&self.claimed_at.to_le_bytes());
        Ok(())
    }
}

/// Canonical distributor PDA: `[b"pq-airdrop", creator, distributor_id_le8]`.
pub fn airdrop_pda(program_id: &Pubkey, creator: &Pubkey, distributor_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[AIRDROP_SEED, creator.as_ref(), &distributor_id.to_le_bytes()],
        program_id,
    )
}

/// Canonical native airdrop vault PDA: `[b"pq-airdrop-vault", distributor_pda]`.
pub fn airdrop_vault_pda(program_id: &Pubkey, distributor: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[AIRDROP_VAULT_SEED, distributor.as_ref()], program_id)
}

/// Canonical claim status PDA: `[b"pq-airdrop-claim", distributor_pda, index_le8]`.
pub fn claim_status_pda(program_id: &Pubkey, distributor: &Pubkey, index: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[CLAIM_STATUS_SEED, distributor.as_ref(), &index.to_le_bytes()],
        program_id,
    )
}

// ---------------------------------------------------------------------------
// Vested/Cliffed Merkle Airdrop (`VestedDistributorAccount`, 208 bytes, `PQVDRP01`)
// ---------------------------------------------------------------------------
//
// Extends `DistributorAccount`'s 184-byte layout verbatim:
//   [0..184]   DistributorAccount body (with discriminator b"PQVDRP01")
//   [184..192] unlock_start_ts (i64 LE)
//   [192..200] unlock_end_ts (i64 LE)
//   [200..202] unlock_cliff_bps (u16 LE, 0..=10_000)
//   [202..208] pad2 ([u8; 6])

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VestedDistributorAccount {
    pub base: DistributorAccount,
    pub unlock_start_ts: i64,
    pub unlock_end_ts: i64,
    pub unlock_cliff_bps: u16,
}

impl VestedDistributorAccount {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < VESTED_DISTRIBUTOR_SIZE || d[0..8] != VESTED_DISTRIBUTOR_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        let clawed_back = d[168];
        if clawed_back > 1 {
            return Err(ProgramError::InvalidAccountData);
        }
        let unlock_cliff_bps = u16::from_le_bytes(d[200..202].try_into().unwrap());
        if unlock_cliff_bps > 10_000 {
            return Err(ProgramError::InvalidAccountData);
        }
        let base = DistributorAccount {
            creator: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            mint: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            distributor_id: u64::from_le_bytes(d[72..80].try_into().unwrap()),
            merkle_root: d[80..112].try_into().unwrap(),
            max_total_claim: u64::from_le_bytes(d[112..120].try_into().unwrap()),
            total_claimed: u64::from_le_bytes(d[120..128].try_into().unwrap()),
            max_num_nodes: u64::from_le_bytes(d[128..136].try_into().unwrap()),
            num_nodes_claimed: u64::from_le_bytes(d[136..144].try_into().unwrap()),
            start_ts: i64::from_le_bytes(d[144..152].try_into().unwrap()),
            end_ts: i64::from_le_bytes(d[152..160].try_into().unwrap()),
            clawback_ts: i64::from_le_bytes(d[160..168].try_into().unwrap()),
            clawed_back,
            bump: d[169],
            vault_bump: d[170],
        };
        Ok(Self {
            base,
            unlock_start_ts: i64::from_le_bytes(d[184..192].try_into().unwrap()),
            unlock_end_ts: i64::from_le_bytes(d[192..200].try_into().unwrap()),
            unlock_cliff_bps,
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < VESTED_DISTRIBUTOR_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.unlock_cliff_bps > 10_000 {
            return Err(ProgramError::InvalidAccountData);
        }
        self.base.pack(&mut d[0..DISTRIBUTOR_SIZE])?;
        d[0..8].copy_from_slice(&VESTED_DISTRIBUTOR_DISCRIMINATOR);
        d[184..192].copy_from_slice(&self.unlock_start_ts.to_le_bytes());
        d[192..200].copy_from_slice(&self.unlock_end_ts.to_le_bytes());
        d[200..202].copy_from_slice(&self.unlock_cliff_bps.to_le_bytes());
        d[202..208].fill(0);
        Ok(())
    }

    pub fn is_native(&self) -> bool {
        self.base.is_native()
    }
}
