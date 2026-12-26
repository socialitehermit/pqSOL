//! Account layouts and PDA helpers for `edge-mainnet-vault`.
//!
//! All multi-byte integers are little-endian.
//!
//! `VaultConfig` (491 bytes, disc `PQMVLT01`):
//!   [0..8]     discriminator
//!   [8..40]    mint: Pubkey
//!   [40..72]   vault_ata: Pubkey
//!   [72..104]  root_a: [u8; 32]
//!   [104..136] seed_a: [u8; 32]
//!   [136..168] root_b: [u8; 32]
//!   [168..200] seed_b: [u8; 32]
//!   [200..328] used_bitmap_a: [u64; 16] (1,024 bits)
//!   [328..456] used_bitmap_b: [u64; 16] (1,024 bits)
//!   [456..464] epoch: u64
//!   [464..472] max_unlock_raw: u64
//!   [472..480] total_unlocked_raw: u64
//!   [480..488] unlock_count: u64
//!   [488]      mint_decimals: u8
//!   [489]      config_bump: u8
//!   [490]      vault_auth_bump: u8
//!
//! `UnlockProposal` (5,147 bytes, disc `PQMPRP01`):
//!   [0..8]       discriminator
//!   [8..40]      payer: Pubkey
//!   [40..72]     proposal_id: [u8; 32]
//!   [72]         kind: u8 (1 = Unlock, 2 = RotateRoots)
//!   [73..77]     payload_len: u32 LE
//!   [77..205]    payload: [u8; 128]
//!   [205..207]   sig_a_written: u16 LE
//!   [207..209]   sig_b_written: u16 LE
//!   [209]        reserved_a: u8
//!   [210]        reserved_b: u8
//!   [211..2679]  sig_a: [u8; 2468]
//!   [2679..5147] sig_b: [u8; 2468]
//!
//! `ProcessedReturn` (80 bytes, disc `PQMDON01`):
//!   [0..8]   discriminator
//!   [8..40]  return_tx_id: [u8; 32]
//!   [40..72] recipient_owner: Pubkey
//!   [72..80] amount_raw: u64

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

use crate::xmss::{MAX_LEAVES, XMSS_SIG_BYTES};

pub const CONFIG_SEED: &[u8] = b"pq-vault-config";
pub const VAULT_AUTH_SEED: &[u8] = b"pq-vault-authority";
pub const PROPOSAL_SEED: &[u8] = b"pq-proposal";
pub const PROCESSED_SEED: &[u8] = b"pq-processed";

pub const CONFIG_DISC: [u8; 8] = *b"PQMVLT01";
pub const PROPOSAL_DISC: [u8; 8] = *b"PQMPRP01";
pub const PROCESSED_DISC: [u8; 8] = *b"PQMDON01";

pub const CONFIG_SIZE: usize = 491;
pub const PROPOSAL_HEADER_SIZE: usize = 211;
pub const PROPOSAL_SIG_A_OFFSET: usize = PROPOSAL_HEADER_SIZE;
pub const PROPOSAL_SIG_B_OFFSET: usize = PROPOSAL_HEADER_SIZE + XMSS_SIG_BYTES;
pub const PROPOSAL_SIZE: usize = PROPOSAL_HEADER_SIZE + (2 * XMSS_SIG_BYTES); // 5147
pub const PROCESSED_SIZE: usize = 80;

pub const KIND_UNLOCK: u8 = 1;
pub const KIND_ROTATE_ROOTS: u8 = 2;
/// Unlock payload: [recipient_owner(32), recipient_ata(32), amount_raw(8)] = 72 bytes.
pub const UNLOCK_PAYLOAD_LEN: usize = 72;
pub const ROTATE_PAYLOAD_LEN: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultConfig {
    pub mint: Pubkey,
    pub vault_ata: Pubkey,
    pub root_a: [u8; 32],
    pub seed_a: [u8; 32],
    pub root_b: [u8; 32],
    pub seed_b: [u8; 32],
    pub used_bitmap_a: [u64; 16],
    pub used_bitmap_b: [u64; 16],
    pub epoch: u64,
    pub max_unlock_raw: u64,
    pub total_unlocked_raw: u64,
    pub unlock_count: u64,
    pub mint_decimals: u8,
    pub config_bump: u8,
    pub vault_auth_bump: u8,
}

impl VaultConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CONFIG_SIZE || d[0..8] != CONFIG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut used_bitmap_a = [0u64; 16];
        let mut used_bitmap_b = [0u64; 16];
        for i in 0..16 {
            let a_off = 200 + i * 8;
            let b_off = 328 + i * 8;
            used_bitmap_a[i] = u64::from_le_bytes(d[a_off..a_off + 8].try_into().unwrap());
            used_bitmap_b[i] = u64::from_le_bytes(d[b_off..b_off + 8].try_into().unwrap());
        }
        Ok(Self {
            mint: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            vault_ata: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            root_a: d[72..104].try_into().unwrap(),
            seed_a: d[104..136].try_into().unwrap(),
            root_b: d[136..168].try_into().unwrap(),
            seed_b: d[168..200].try_into().unwrap(),
            used_bitmap_a,
            used_bitmap_b,
            epoch: u64::from_le_bytes(d[456..464].try_into().unwrap()),
            max_unlock_raw: u64::from_le_bytes(d[464..472].try_into().unwrap()),
            total_unlocked_raw: u64::from_le_bytes(d[472..480].try_into().unwrap()),
            unlock_count: u64::from_le_bytes(d[480..488].try_into().unwrap()),
            mint_decimals: d[488],
            config_bump: d[489],
            vault_auth_bump: d[490],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CONFIG_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CONFIG_DISC);
        d[8..40].copy_from_slice(self.mint.as_ref());
        d[40..72].copy_from_slice(self.vault_ata.as_ref());
        d[72..104].copy_from_slice(&self.root_a);
        d[104..136].copy_from_slice(&self.seed_a);
        d[136..168].copy_from_slice(&self.root_b);
        d[168..200].copy_from_slice(&self.seed_b);
        for i in 0..16 {
            let a_off = 200 + i * 8;
            let b_off = 328 + i * 8;
            d[a_off..a_off + 8].copy_from_slice(&self.used_bitmap_a[i].to_le_bytes());
            d[b_off..b_off + 8].copy_from_slice(&self.used_bitmap_b[i].to_le_bytes());
        }
        d[456..464].copy_from_slice(&self.epoch.to_le_bytes());
        d[464..472].copy_from_slice(&self.max_unlock_raw.to_le_bytes());
        d[472..480].copy_from_slice(&self.total_unlocked_raw.to_le_bytes());
        d[480..488].copy_from_slice(&self.unlock_count.to_le_bytes());
        d[488] = self.mint_decimals;
        d[489] = self.config_bump;
        d[490] = self.vault_auth_bump;
        Ok(())
    }

    pub fn is_leaf_used(bitmap: &[u64; 16], leaf_idx: u32) -> bool {
        if leaf_idx >= MAX_LEAVES {
            return true;
        }
        let word = (leaf_idx / 64) as usize;
        let bit = leaf_idx % 64;
        ((bitmap[word] >> bit) & 1) != 0
    }

    pub fn mark_leaf_used(bitmap: &mut [u64; 16], leaf_idx: u32) -> Result<(), ()> {
        if leaf_idx >= MAX_LEAVES {
            return Err(());
        }
        let word = (leaf_idx / 64) as usize;
        let bit = leaf_idx % 64;
        let mask = 1u64 << bit;
        if (bitmap[word] & mask) != 0 {
            return Err(());
        }
        bitmap[word] |= mask;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProposalHeader {
    pub payer: Pubkey,
    pub proposal_id: [u8; 32],
    pub kind: u8,
    pub payload_len: u32,
    pub payload: [u8; 128],
    pub sig_a_written: u16,
    pub sig_b_written: u16,
}

impl ProposalHeader {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < PROPOSAL_SIZE || d[0..8] != PROPOSAL_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            payer: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            proposal_id: d[40..72].try_into().unwrap(),
            kind: d[72],
            payload_len: u32::from_le_bytes(d[73..77].try_into().unwrap()),
            payload: d[77..205].try_into().unwrap(),
            sig_a_written: u16::from_le_bytes(d[205..207].try_into().unwrap()),
            sig_b_written: u16::from_le_bytes(d[207..209].try_into().unwrap()),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < PROPOSAL_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&PROPOSAL_DISC);
        d[8..40].copy_from_slice(self.payer.as_ref());
        d[40..72].copy_from_slice(&self.proposal_id);
        d[72] = self.kind;
        d[73..77].copy_from_slice(&self.payload_len.to_le_bytes());
        d[77..205].copy_from_slice(&self.payload);
        d[205..207].copy_from_slice(&self.sig_a_written.to_le_bytes());
        d[207..209].copy_from_slice(&self.sig_b_written.to_le_bytes());
        d[209] = 0;
        d[210] = 0;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessedReturn {
    pub return_tx_id: [u8; 32],
    pub recipient_owner: Pubkey,
    pub amount_raw: u64,
}

impl ProcessedReturn {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < PROCESSED_SIZE || d[0..8] != PROCESSED_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            return_tx_id: d[8..40].try_into().unwrap(),
            recipient_owner: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            amount_raw: u64::from_le_bytes(d[72..80].try_into().unwrap()),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < PROCESSED_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&PROCESSED_DISC);
        d[8..40].copy_from_slice(&self.return_tx_id);
        d[40..72].copy_from_slice(self.recipient_owner.as_ref());
        d[72..80].copy_from_slice(&self.amount_raw.to_le_bytes());
        Ok(())
    }
}

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONFIG_SEED], program_id)
}

pub fn vault_authority_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VAULT_AUTH_SEED], program_id)
}

pub fn proposal_pda(program_id: &Pubkey, payer: &Pubkey, proposal_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PROPOSAL_SEED, payer.as_ref(), proposal_id], program_id)
}

pub fn processed_pda(program_id: &Pubkey, return_tx_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PROCESSED_SEED, return_tx_id], program_id)
}
