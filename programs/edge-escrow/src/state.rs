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
