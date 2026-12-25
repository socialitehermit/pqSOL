//! Fixed-size account layouts for `edge-bridge`.
//!
//! Offsets are absolute and match CONTRACT.md verbatim:
//!
//! `BridgeConfig` (147 bytes, discriminator `EDGBRG01`)
//!   [0..8]     discriminator
//!   [8..40]    authority
//!   [40..72]   cosigner
//!   [72..104]  mainnet_mint
//!   [104..112] max_release_lamports (u64 LE)
//!   [112..120] max_return_lamports  (u64 LE)
//!   [120..128] total_released       (u64 LE)
//!   [128..136] total_returned       (u64 LE)
//!   [136..144] release_count        (u64 LE)
//!   [144]      paused (0 active, 1 paused)
//!   [145]      config_bump
//!   [146]      vault_bump
//!
//! `ProcessedDeposit` (56 bytes, discriminator `EDGDEP01`)
//!   [0..8]     discriminator
//!   [8..40]    deposit_id ([u8; 32])
//!   [40..48]   amount_lamports (u64 LE)
//!   [48..56]   processed_slot  (u64 LE)

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

pub const CONFIG_SEED: &[u8] = b"edge-bridge-config";
pub const VAULT_SEED: &[u8] = b"edge-bridge-vault";
pub const DEPOSIT_SEED: &[u8] = b"deposit";

pub const CONFIG_DISCRIMINATOR: [u8; 8] = *b"EDGBRG01";
pub const DEPOSIT_DISCRIMINATOR: [u8; 8] = *b"EDGDEP01";

pub const CONFIG_SIZE: usize = 147;
pub const DEPOSIT_SIZE: usize = 56;

pub const LAMPORTS_PER_SPL_RAW: u64 = 1_000;
pub const MIN_BRIDGE_LAMPORTS: u64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BridgeConfig {
    pub authority: Pubkey,
    pub cosigner: Pubkey,
    pub mainnet_mint: Pubkey,
    pub max_release_lamports: u64,
    pub max_return_lamports: u64,
    pub total_released: u64,
    pub total_returned: u64,
    pub release_count: u64,
    pub paused: u8,
    pub config_bump: u8,
    pub vault_bump: u8,
}

impl BridgeConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CONFIG_SIZE || d[0..8] != CONFIG_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            authority: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            cosigner: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            mainnet_mint: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            max_release_lamports: u64::from_le_bytes(d[104..112].try_into().unwrap()),
            max_return_lamports: u64::from_le_bytes(d[112..120].try_into().unwrap()),
            total_released: u64::from_le_bytes(d[120..128].try_into().unwrap()),
            total_returned: u64::from_le_bytes(d[128..136].try_into().unwrap()),
            release_count: u64::from_le_bytes(d[136..144].try_into().unwrap()),
            paused: d[144],
            config_bump: d[145],
            vault_bump: d[146],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CONFIG_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CONFIG_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.authority.as_ref());
        d[40..72].copy_from_slice(self.cosigner.as_ref());
        d[72..104].copy_from_slice(self.mainnet_mint.as_ref());
        d[104..112].copy_from_slice(&self.max_release_lamports.to_le_bytes());
        d[112..120].copy_from_slice(&self.max_return_lamports.to_le_bytes());
        d[120..128].copy_from_slice(&self.total_released.to_le_bytes());
        d[128..136].copy_from_slice(&self.total_returned.to_le_bytes());
        d[136..144].copy_from_slice(&self.release_count.to_le_bytes());
        d[144] = self.paused;
        d[145] = self.config_bump;
        d[146] = self.vault_bump;
        Ok(())
    }

    pub fn is_paused(&self) -> bool {
        self.paused != 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessedDeposit {
    pub deposit_id: [u8; 32],
    pub amount_lamports: u64,
    pub processed_slot: u64,
}

impl ProcessedDeposit {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < DEPOSIT_SIZE || d[0..8] != DEPOSIT_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            deposit_id: d[8..40].try_into().unwrap(),
            amount_lamports: u64::from_le_bytes(d[40..48].try_into().unwrap()),
            processed_slot: u64::from_le_bytes(d[48..56].try_into().unwrap()),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < DEPOSIT_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&DEPOSIT_DISCRIMINATOR);
        d[8..40].copy_from_slice(&self.deposit_id);
        d[40..48].copy_from_slice(&self.amount_lamports.to_le_bytes());
        d[48..56].copy_from_slice(&self.processed_slot.to_le_bytes());
        Ok(())
    }
}

/// Canonical PDAs for the program.
pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONFIG_SEED], program_id)
}

pub fn vault_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VAULT_SEED], program_id)
}

pub fn deposit_pda(program_id: &Pubkey, deposit_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[DEPOSIT_SEED, deposit_id], program_id)
}

/// Converts lamports to the SPL raw amount (6 decimals) for bridge logs.
/// Callers must have already checked `amount % 1000 == 0`.
pub fn lamports_to_spl_raw(amount_lamports: u64) -> u64 {
    amount_lamports / LAMPORTS_PER_SPL_RAW
}

