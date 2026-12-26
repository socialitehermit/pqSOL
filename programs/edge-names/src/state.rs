//! Fixed-size account layouts and PDA helpers for `edge-names` (`.pq` names).
//!
//! Offsets are absolute and little-endian.
//!
//! `NamesConfig` (140 bytes, discriminator `PQNAME01`)
//!   [0..8]     discriminator
//!   [8..40]    authority
//!   [40..72]   burn_sink
//!   [72..104]  treasury
//!   [104..112] base_fee_lamports (u64 LE)
//!   [112..120] short_fee_lamports (u64 LE)
//!   [120..122] burn_share_bps (u16 LE, <= 10_000)
//!   [122..130] total_registered (u64 LE)
//!   [130..138] total_burned (u64 LE)
//!   [138]      paused (0 active, 1 paused)
//!   [139]      bump
//!
//! Note: the field list above sums to 140 bytes. The spec prose said 132
//! bytes, which omits one of the two `u64` totals; the explicit field list is
//! authoritative here.
//!
//! `NameRecord` (122 bytes, discriminator `PQNAME02`)
//!   [0..8]     discriminator
//!   [8..40]    owner
//!   [40..72]   target
//!   [72..80]   registered_at (i64 LE)
//!   [80..88]   updated_at (i64 LE)
//!   [88]       name_len (1..=32)
//!   [89..121]  name ([u8; 32], lowercase ASCII, zero padded)
//!   [121]      bump
//!
//! `ReverseRecord` (74 bytes, discriminator `PQNAME03`)
//!   [0..8]     discriminator
//!   [8..40]    target
//!   [40]       name_len (1..=32)
//!   [41..73]   name ([u8; 32])
//!   [73]       bump
//!
//! `SubdomainRecord` (180 bytes, discriminator `PQSUB001`)
//!   [0..8]     discriminator
//!   [8..40]    parent_pda
//!   [40..72]   owner
//!   [72..104]  target
//!   [104..112] created_at (i64 LE)
//!   [112]      sub_len (1..=32)
//!   [113..145] sub ([u8; 32], lowercase ASCII, zero padded)
//!   [145]      bump
//!   [146..180] reserved padding (zeroed)
//!
//! `ProfileRecord` (216 bytes, discriminator `PQREC001`)
//!   [0..8]     discriminator
//!   [8..40]    domain_pda
//!   [40]       record_type (0..=11, SNS-IP-1 parity)
//!   [41..49]   updated_at (i64 LE)
//!   [49]       val_len (1..=160)
//!   [50..210]  val ([u8; 160], UTF-8, zero padded)
//!   [210]      bump
//!   [211]      roa_verified (0 = unverified, 1 = verified via Tag 20 RoA)
//!   [212..216] reserved padding (zeroed)
//!
//! `NameListing` (104 bytes, discriminator `PQLST001`)
//!   [0..8]     discriminator
//!   [8..40]    name_pda
//!   [40..72]   seller
//!   [72..80]   price_lamports (u64 LE)
//!   [80..88]   created_at (i64 LE)
//!   [88..96]   expires_at (i64 LE, 0 = never expires)
//!   [96]       bump
//!   [97..104]  reserved padding (zeroed)
//!
//! `NameOffer` (104 bytes, discriminator `PQOFR001`)
//!   [0..8]     discriminator
//!   [8..40]    name_pda
//!   [40..72]   buyer
//!   [72..80]   price_lamports (u64 LE)
//!   [80..88]   created_at (i64 LE)
//!   [88..96]   expires_at (i64 LE, 0 = never expires)
//!   [96]       bump
//!   [97]       escrow_bump
//!   [98..104]  reserved padding (zeroed)

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

pub const CONFIG_SEED: &[u8] = b"names-config";
pub const NAME_SEED: &[u8] = b"pq-name";
pub const REVERSE_SEED: &[u8] = b"pq-reverse";
pub const SUB_SEED: &[u8] = b"pq-sub";
pub const PROFILE_RECORD_SEED: &[u8] = b"pq-rec";
pub const LISTING_SEED: &[u8] = b"pq-listing";
pub const OFFER_SEED: &[u8] = b"pq-offer";
pub const OFFER_ESCROW_SEED: &[u8] = b"pq-offer-escrow";

pub const CONFIG_DISC: [u8; 8] = *b"PQNAME01";
pub const RECORD_DISC: [u8; 8] = *b"PQNAME02";
pub const REVERSE_DISC: [u8; 8] = *b"PQNAME03";
pub const SUB_DISC: [u8; 8] = *b"PQSUB001";
pub const PROFILE_RECORD_DISC: [u8; 8] = *b"PQREC001";
pub const LISTING_DISC: [u8; 8] = *b"PQLST001";
pub const OFFER_DISC: [u8; 8] = *b"PQOFR001";

pub const CONFIG_SIZE: usize = 140;
pub const RECORD_SIZE: usize = 122;
pub const REVERSE_SIZE: usize = 74;
pub const SUB_SIZE: usize = 180;
pub const PROFILE_RECORD_SIZE: usize = 216;
pub const LISTING_SIZE: usize = 104;
pub const OFFER_SIZE: usize = 104;

pub const MAX_NAME_LEN: usize = 32;
pub const SHORT_NAME_MAX_LEN: usize = 4;
pub const MAX_RECORD_VALUE_LEN: usize = 160;
pub const RECORD_TYPE_COUNT: usize = 12;
pub const BPS_DENOMINATOR: u16 = 10_000;
pub const MARKETPLACE_FEE_BPS: u16 = 250;
pub const MIN_LISTING_PRICE_LAMPORTS: u64 = 1_000_000;

pub const DOMAIN_KIND_ROOT: u8 = 0;
pub const DOMAIN_KIND_SUB: u8 = 1;

/// SNS-IP-1 record type identifiers adapted for PQSOL L1.
pub const RECORD_TYPE_PQSOL: u8 = 0;
pub const RECORD_TYPE_SOL: u8 = 1;
pub const RECORD_TYPE_URL: u8 = 2;
pub const RECORD_TYPE_IPFS: u8 = 3;
pub const RECORD_TYPE_X: u8 = 4;
pub const RECORD_TYPE_GITHUB: u8 = 5;
pub const RECORD_TYPE_DISCORD: u8 = 6;
pub const RECORD_TYPE_TELEGRAM: u8 = 7;
pub const RECORD_TYPE_AVATAR: u8 = 8;
pub const RECORD_TYPE_BIO: u8 = 9;
pub const RECORD_TYPE_EMAIL: u8 = 10;
pub const RECORD_TYPE_CONTENT_HASH: u8 = 11;

pub const ROA_UNVERIFIED: u8 = 0;
pub const ROA_VERIFIED: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NamesConfig {
    pub authority: Pubkey,
    pub burn_sink: Pubkey,
    pub treasury: Pubkey,
    pub base_fee_lamports: u64,
    pub short_fee_lamports: u64,
    pub burn_share_bps: u16,
    pub total_registered: u64,
    pub total_burned: u64,
    pub paused: u8,
    pub bump: u8,
}

impl NamesConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CONFIG_SIZE || d[0..8] != CONFIG_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            authority: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            burn_sink: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            treasury: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            base_fee_lamports: u64::from_le_bytes(d[104..112].try_into().unwrap()),
            short_fee_lamports: u64::from_le_bytes(d[112..120].try_into().unwrap()),
            burn_share_bps: u16::from_le_bytes(d[120..122].try_into().unwrap()),
            total_registered: u64::from_le_bytes(d[122..130].try_into().unwrap()),
            total_burned: u64::from_le_bytes(d[130..138].try_into().unwrap()),
            paused: d[138],
            bump: d[139],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CONFIG_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CONFIG_DISC);
        d[8..40].copy_from_slice(self.authority.as_ref());
        d[40..72].copy_from_slice(self.burn_sink.as_ref());
        d[72..104].copy_from_slice(self.treasury.as_ref());
        d[104..112].copy_from_slice(&self.base_fee_lamports.to_le_bytes());
        d[112..120].copy_from_slice(&self.short_fee_lamports.to_le_bytes());
        d[120..122].copy_from_slice(&self.burn_share_bps.to_le_bytes());
        d[122..130].copy_from_slice(&self.total_registered.to_le_bytes());
        d[130..138].copy_from_slice(&self.total_burned.to_le_bytes());
        d[138] = self.paused;
        d[139] = self.bump;
        Ok(())
    }

    pub fn is_paused(&self) -> bool {
        self.paused != 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NameRecord {
    pub owner: Pubkey,
    pub target: Pubkey,
    pub registered_at: i64,
    pub updated_at: i64,
    pub name_len: u8,
    pub name: [u8; MAX_NAME_LEN],
    pub bump: u8,
}

impl NameRecord {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < RECORD_SIZE || d[0..8] != RECORD_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        let name_len = d[88];
        if name_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            owner: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            target: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            registered_at: i64::from_le_bytes(d[72..80].try_into().unwrap()),
            updated_at: i64::from_le_bytes(d[80..88].try_into().unwrap()),
            name_len,
            name: d[89..121].try_into().unwrap(),
            bump: d[121],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < RECORD_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.name_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&RECORD_DISC);
        d[8..40].copy_from_slice(self.owner.as_ref());
        d[40..72].copy_from_slice(self.target.as_ref());
        d[72..80].copy_from_slice(&self.registered_at.to_le_bytes());
        d[80..88].copy_from_slice(&self.updated_at.to_le_bytes());
        d[88] = self.name_len;
        d[89..121].copy_from_slice(&self.name);
        d[121] = self.bump;
        Ok(())
    }

    pub fn name_bytes(&self) -> &[u8] {
        &self.name[..self.name_len as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReverseRecord {
    pub target: Pubkey,
    pub name_len: u8,
    pub name: [u8; MAX_NAME_LEN],
    pub bump: u8,
}

impl ReverseRecord {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < REVERSE_SIZE || d[0..8] != REVERSE_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        let name_len = d[40];
        if name_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            target: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            name_len,
            name: d[41..73].try_into().unwrap(),
            bump: d[73],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < REVERSE_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.name_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&REVERSE_DISC);
        d[8..40].copy_from_slice(self.target.as_ref());
        d[40] = self.name_len;
        d[41..73].copy_from_slice(&self.name);
        d[73] = self.bump;
        Ok(())
    }

    pub fn name_bytes(&self) -> &[u8] {
        &self.name[..self.name_len as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SubdomainRecord {
    pub parent_pda: Pubkey,
    pub owner: Pubkey,
    pub target: Pubkey,
    pub created_at: i64,
    pub sub_len: u8,
    pub sub: [u8; MAX_NAME_LEN],
    pub bump: u8,
}

impl SubdomainRecord {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < SUB_SIZE || d[0..8] != SUB_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        let sub_len = d[112];
        if sub_len == 0 || sub_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            parent_pda: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            owner: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            target: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            created_at: i64::from_le_bytes(d[104..112].try_into().unwrap()),
            sub_len,
            sub: d[113..145].try_into().unwrap(),
            bump: d[145],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < SUB_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.sub_len == 0 || self.sub_len as usize > MAX_NAME_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&SUB_DISC);
        d[8..40].copy_from_slice(self.parent_pda.as_ref());
        d[40..72].copy_from_slice(self.owner.as_ref());
        d[72..104].copy_from_slice(self.target.as_ref());
        d[104..112].copy_from_slice(&self.created_at.to_le_bytes());
        d[112] = self.sub_len;
        d[113..145].copy_from_slice(&self.sub);
        d[145] = self.bump;
        d[146..SUB_SIZE].fill(0);
        Ok(())
    }

    pub fn sub_bytes(&self) -> &[u8] {
        &self.sub[..self.sub_len as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProfileRecord {
    pub domain_pda: Pubkey,
    pub record_type: u8,
    pub updated_at: i64,
    pub val_len: u8,
    pub val: [u8; MAX_RECORD_VALUE_LEN],
    pub bump: u8,
    pub roa_verified: u8,
}

impl ProfileRecord {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < PROFILE_RECORD_SIZE || d[0..8] != PROFILE_RECORD_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        let record_type = d[40];
        if record_type as usize >= RECORD_TYPE_COUNT {
            return Err(ProgramError::InvalidAccountData);
        }
        let val_len = d[49];
        if val_len == 0 || val_len as usize > MAX_RECORD_VALUE_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        let val_slice = &d[50..50 + val_len as usize];
        if core::str::from_utf8(val_slice).is_err() {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            domain_pda: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            record_type,
            updated_at: i64::from_le_bytes(d[41..49].try_into().unwrap()),
            val_len,
            val: d[50..210].try_into().unwrap(),
            bump: d[210],
            roa_verified: d[211],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < PROFILE_RECORD_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        if self.record_type as usize >= RECORD_TYPE_COUNT {
            return Err(ProgramError::InvalidAccountData);
        }
        if self.val_len == 0 || self.val_len as usize > MAX_RECORD_VALUE_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        if core::str::from_utf8(&self.val[..self.val_len as usize]).is_err() {
            return Err(ProgramError::InvalidAccountData);
        }
        d[0..8].copy_from_slice(&PROFILE_RECORD_DISC);
        d[8..40].copy_from_slice(self.domain_pda.as_ref());
        d[40] = self.record_type;
        d[41..49].copy_from_slice(&self.updated_at.to_le_bytes());
        d[49] = self.val_len;
        d[50..210].copy_from_slice(&self.val);
        d[210] = self.bump;
        d[211] = self.roa_verified;
        d[212..PROFILE_RECORD_SIZE].fill(0);
        Ok(())
    }

    pub fn value_bytes(&self) -> &[u8] {
        &self.val[..self.val_len as usize]
    }

    pub fn is_roa_verified(&self) -> bool {
        (self.roa_verified & ROA_VERIFIED) != 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NameListing {
    pub name_pda: Pubkey,
    pub seller: Pubkey,
    pub price_lamports: u64,
    pub created_at: i64,
    pub expires_at: i64,
    pub bump: u8,
}

impl NameListing {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < LISTING_SIZE || d[0..8] != LISTING_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            name_pda: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            seller: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            price_lamports: u64::from_le_bytes(d[72..80].try_into().unwrap()),
            created_at: i64::from_le_bytes(d[80..88].try_into().unwrap()),
            expires_at: i64::from_le_bytes(d[88..96].try_into().unwrap()),
            bump: d[96],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < LISTING_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&LISTING_DISC);
        d[8..40].copy_from_slice(self.name_pda.as_ref());
        d[40..72].copy_from_slice(self.seller.as_ref());
        d[72..80].copy_from_slice(&self.price_lamports.to_le_bytes());
        d[80..88].copy_from_slice(&self.created_at.to_le_bytes());
        d[88..96].copy_from_slice(&self.expires_at.to_le_bytes());
        d[96] = self.bump;
        d[97..LISTING_SIZE].fill(0);
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NameOffer {
    pub name_pda: Pubkey,
    pub buyer: Pubkey,
    pub price_lamports: u64,
    pub created_at: i64,
    pub expires_at: i64,
    pub bump: u8,
    pub escrow_bump: u8,
}

impl NameOffer {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < OFFER_SIZE || d[0..8] != OFFER_DISC {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            name_pda: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            buyer: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            price_lamports: u64::from_le_bytes(d[72..80].try_into().unwrap()),
            created_at: i64::from_le_bytes(d[80..88].try_into().unwrap()),
            expires_at: i64::from_le_bytes(d[88..96].try_into().unwrap()),
            bump: d[96],
            escrow_bump: d[97],
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < OFFER_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&OFFER_DISC);
        d[8..40].copy_from_slice(self.name_pda.as_ref());
        d[40..72].copy_from_slice(self.buyer.as_ref());
        d[72..80].copy_from_slice(&self.price_lamports.to_le_bytes());
        d[80..88].copy_from_slice(&self.created_at.to_le_bytes());
        d[88..96].copy_from_slice(&self.expires_at.to_le_bytes());
        d[96] = self.bump;
        d[97] = self.escrow_bump;
        d[98..OFFER_SIZE].fill(0);
        Ok(())
    }
}

/// Canonical config PDA: `[b"names-config"]`.
pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONFIG_SEED], program_id)
}

/// Canonical name record PDA: `[b"pq-name", name_bytes]`.
pub fn name_pda(program_id: &Pubkey, name: &[u8]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[NAME_SEED, name], program_id)
}

/// Canonical reverse record PDA: `[b"pq-reverse", target]`.
pub fn reverse_pda(program_id: &Pubkey, target: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[REVERSE_SEED, target.as_ref()], program_id)
}

/// Canonical subdomain record PDA: `[b"pq-sub", parent_pda, sub_bytes]`.
pub fn subdomain_pda(program_id: &Pubkey, parent_pda: &Pubkey, sub: &[u8]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SUB_SEED, parent_pda.as_ref(), sub], program_id)
}

/// Canonical SNS profile record PDA: `[b"pq-rec", domain_pda, &[record_type]]`.
pub fn profile_record_pda(
    program_id: &Pubkey,
    domain_pda: &Pubkey,
    record_type: u8,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[PROFILE_RECORD_SEED, domain_pda.as_ref(), &[record_type]],
        program_id,
    )
}

/// Canonical marketplace listing PDA: `[b"pq-listing", name_pda]`.
pub fn name_listing_pda(program_id: &Pubkey, name_pda: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[LISTING_SEED, name_pda.as_ref()], program_id)
}

/// Canonical marketplace offer PDA: `[b"pq-offer", name_pda, buyer]`.
pub fn name_offer_pda(program_id: &Pubkey, name_pda: &Pubkey, buyer: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[OFFER_SEED, name_pda.as_ref(), buyer.as_ref()], program_id)
}

/// Canonical marketplace offer escrow PDA: `[b"pq-offer-escrow", name_pda, buyer]`.
pub fn offer_escrow_pda(program_id: &Pubkey, name_pda: &Pubkey, buyer: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[OFFER_ESCROW_SEED, name_pda.as_ref(), buyer.as_ref()],
        program_id,
    )
}

/// Zero-pads `name` into the fixed 32-byte on-chain field.
pub fn padded_name(name: &[u8]) -> Result<[u8; MAX_NAME_LEN], ProgramError> {
    if name.is_empty() || name.len() > MAX_NAME_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut out = [0u8; MAX_NAME_LEN];
    out[..name.len()].copy_from_slice(name);
    Ok(out)
}
