//! Fixed-size account layouts for `edge-amm`.
//!
//! Offsets are absolute and match CONTRACT.md verbatim:
//!
//! `MarketConfig` (146 bytes, discriminator `EDGAMM01`)
//!   [0..8]     discriminator
//!   [8..40]    authority
//!   [40..48]   launch_fee_lamports (u64 LE)
//!   [48..50]   trade_fee_bps (u16 LE)
//!   [50..52]   burn_share_bps (u16 LE)
//!   [52..60]   graduation_edge_lamports (u64 LE)
//!   [60..68]   virtual_edge_lamports (u64 LE)
//!   [68..76]   total_markets (u64 LE)
//!   [76..84]   total_volume_edge (u64 LE)
//!   [84..92]   total_fees_collected (u64 LE)
//!   [92..100]  total_fees_burned (u64 LE)
//!   [100..132] reserved ([u8; 32])
//!   [132..140] total_trades (u64 LE)
//!   [140]      paused
//!   [141]      config_bump
//!   [142]      burn_bump
//!   [143]      treasury_bump
//!   [144..146] pad ([u8; 2])
//!
//! `Pool` (396 bytes, discriminator `EDGPOL01`)
//!   [0..8]     discriminator
//!   [8..40]    mint
//!   [40..72]   creator
//!   [72..104]  token_vault
//!   [104..136] edge_vault
//!   [136..144] virtual_edge_reserves (u64 LE)
//!   [144..152] virtual_token_reserves (u64 LE)
//!   [152..160] real_edge_reserves (u64 LE)
//!   [160..168] real_token_reserves (u64 LE)
//!   [168..176] total_supply (u64 LE)
//!   [176..184] created_slot (u64 LE)
//!   [184..192] graduated_slot (u64 LE)
//!   [192..200] volume_edge (u64 LE)
//!   [200..208] trade_count (u64 LE)
//!   [208]      graduated (0 curve, 1 AMM)
//!   [209]      decimals
//!   [210]      pool_bump
//!   [211]      edge_vault_bump
//!   [212]      token_vault_bump
//!   [213]      name_len
//!   [214..246] name ([u8; 32])
//!   [246]      symbol_len
//!   [247..257] symbol ([u8; 10])
//!   [257]      uri_len
//!   [258..386] uri ([u8; 128])
//!   [386..396] pad ([u8; 10])

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

pub const CONFIG_SEED: &[u8] = b"amm-config";
pub const BURN_SINK_SEED: &[u8] = b"amm-burn-sink";
pub const TREASURY_SEED: &[u8] = b"amm-treasury";
pub const POOL_SEED: &[u8] = b"pool";
pub const EDGE_VAULT_SEED: &[u8] = b"edge-vault";
pub const TOKEN_VAULT_SEED: &[u8] = b"token-vault";

// PQ Pump.fun + PumpSwap seeds (1-signer ML-DSA-44 compatible)
pub const PQ_MINT_SEED: &[u8] = b"pq-mint";
pub const PQ_CREATOR_TOK_SEED: &[u8] = b"pq-creator-tok";
pub const PQ_CREATOR_FEE_SEED: &[u8] = b"pq-creator-fee";
pub const CREATOR_VAULT_SEED: &[u8] = b"creator-vault";
pub const PQ_AMM_POOL_SEED: &[u8] = b"pq-amm-pool";
pub const PQ_LP_MINT_SEED: &[u8] = b"pq-lp-mint";
pub const PQ_AMM_EDGE_VAULT_SEED: &[u8] = b"pq-amm-edge";
pub const PQ_AMM_TOKEN_VAULT_SEED: &[u8] = b"pq-amm-tok";
pub const PQ_FEE_SHARE_SEED: &[u8] = b"pq-fee-share";
pub const POOL_CREATOR_VAULT_SEED: &[u8] = b"pool-creator-vault";
pub const PQ_CASHBACK_SEED: &[u8] = b"pq-cashback";
pub const PQ_BLOCK0_TAX_SEED: &[u8] = b"pq-block0-tax";
pub const PQ_HOLDER_REWARDS_SEED: &[u8] = b"pq-holder-rewards";
pub const PQ_USER_VOL_SEED: &[u8] = b"pq-user-vol";
pub const PQ_INCENTIVE_VAULT_SEED: &[u8] = b"pq-incentive-vault";

pub const CONFIG_DISCRIMINATOR: [u8; 8] = *b"EDGAMM01";
pub const POOL_DISCRIMINATOR: [u8; 8] = *b"EDGPOL01";
pub const CREATOR_FEE_DISCRIMINATOR: [u8; 8] = *b"PQCFEE01";
pub const AMM_POOL_DISCRIMINATOR: [u8; 8] = *b"PQPSWP01";
pub const FEE_SHARE_DISCRIMINATOR: [u8; 8] = *b"PQFSHR01";
pub const BLOCK0_TAX_DISCRIMINATOR: [u8; 8] = *b"PQB0TX01";
pub const USER_VOLUME_DISCRIMINATOR: [u8; 8] = *b"PQVOL001";

pub const CONFIG_SIZE: usize = 146;
pub const POOL_SIZE: usize = 396;
pub const CREATOR_FEE_SIZE: usize = 64;
pub const AMM_POOL_SIZE: usize = 288;
pub const MAX_FEE_SHARES: usize = 5;
pub const FEE_SHARE_ENTRY_SIZE: usize = 34; // recipient(32) + share_bps(2)
pub const FEE_SHARE_SIZE: usize = 256;
pub const BLOCK0_TAX_SIZE: usize = 64;
pub const USER_VOLUME_SIZE: usize = 80;
pub const MAX_HOLDER_REWARD_RECIPIENTS: usize = 8;

pub const MAX_BLOCK0_EXTRA_BURN_BPS: u16 = 5_000;
pub const MAX_BLOCK0_WINDOW_SLOTS: u8 = 10;
pub const BLOCK0_CONFIG_GRACE_SLOTS: u64 = 2;

pub const TOKEN_DECIMALS: u8 = 6;
pub const AMM_LP_DECIMALS: u8 = 6;
/// Fixed supply: 1_000_000_000 tokens * 10^6 raw units.
pub const TOTAL_SUPPLY: u64 = 1_000_000_000_000_000;
/// Curve virtual token reserves at launch (real reserves + 73B virtual).
pub const INITIAL_VIRTUAL_TOKEN_RESERVES: u64 = 1_073_000_000_000_000;
pub const INITIAL_REAL_TOKEN_RESERVES: u64 = 1_000_000_000_000_000;

pub const MAX_TRADE_FEE_BPS: u16 = 500;
pub const MAX_BURN_SHARE_BPS: u16 = 10_000;
pub const MAX_CREATOR_FEE_BPS: u16 = 100; // 1% cap matching Pump.fun creator fees
pub const MAX_LP_FEE_BPS: u16 = 300; // 3% cap
pub const PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS: u16 = 5; // 5 bps matching PumpSwap GlobalConfig
pub const MINIMUM_LIQUIDITY: u64 = 1_000; // Uniswap V2 / PumpSwap inflation-attack lock
pub const BPS_DENOMINATOR: u16 = 10_000;

pub const MAX_NAME_LEN: usize = 32;
pub const MAX_SYMBOL_LEN: usize = 10;
pub const MAX_URI_LEN: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarketConfig {
    pub authority: Pubkey,
    pub launch_fee_lamports: u64,
    pub trade_fee_bps: u16,
    pub burn_share_bps: u16,
    pub graduation_edge_lamports: u64,
    pub virtual_edge_lamports: u64,
    pub total_markets: u64,
    pub total_volume_edge: u64,
    pub total_fees_collected: u64,
    pub total_fees_burned: u64,
    pub reserved: [u8; 32],
    pub total_trades: u64,
    pub paused: u8,
    pub config_bump: u8,
    pub burn_bump: u8,
    pub treasury_bump: u8,
    pub pad: [u8; 2],
}

impl MarketConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CONFIG_SIZE || d[0..8] != CONFIG_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            authority: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            launch_fee_lamports: u64::from_le_bytes(d[40..48].try_into().unwrap()),
            trade_fee_bps: u16::from_le_bytes(d[48..50].try_into().unwrap()),
            burn_share_bps: u16::from_le_bytes(d[50..52].try_into().unwrap()),
            graduation_edge_lamports: u64::from_le_bytes(d[52..60].try_into().unwrap()),
            virtual_edge_lamports: u64::from_le_bytes(d[60..68].try_into().unwrap()),
            total_markets: u64::from_le_bytes(d[68..76].try_into().unwrap()),
            total_volume_edge: u64::from_le_bytes(d[76..84].try_into().unwrap()),
            total_fees_collected: u64::from_le_bytes(d[84..92].try_into().unwrap()),
            total_fees_burned: u64::from_le_bytes(d[92..100].try_into().unwrap()),
            reserved: d[100..132].try_into().unwrap(),
            total_trades: u64::from_le_bytes(d[132..140].try_into().unwrap()),
            paused: d[140],
            config_bump: d[141],
            burn_bump: d[142],
            treasury_bump: d[143],
            pad: d[144..146].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CONFIG_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CONFIG_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.authority.as_ref());
        d[40..48].copy_from_slice(&self.launch_fee_lamports.to_le_bytes());
        d[48..50].copy_from_slice(&self.trade_fee_bps.to_le_bytes());
        d[50..52].copy_from_slice(&self.burn_share_bps.to_le_bytes());
        d[52..60].copy_from_slice(&self.graduation_edge_lamports.to_le_bytes());
        d[60..68].copy_from_slice(&self.virtual_edge_lamports.to_le_bytes());
        d[68..76].copy_from_slice(&self.total_markets.to_le_bytes());
        d[76..84].copy_from_slice(&self.total_volume_edge.to_le_bytes());
        d[84..92].copy_from_slice(&self.total_fees_collected.to_le_bytes());
        d[92..100].copy_from_slice(&self.total_fees_burned.to_le_bytes());
        d[100..132].copy_from_slice(&self.reserved);
        d[132..140].copy_from_slice(&self.total_trades.to_le_bytes());
        d[140] = self.paused;
        d[141] = self.config_bump;
        d[142] = self.burn_bump;
        d[143] = self.treasury_bump;
        d[144..146].copy_from_slice(&self.pad);
        Ok(())
    }

    pub fn is_paused(&self) -> bool {
        self.paused != 0
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pool {
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub token_vault: Pubkey,
    pub edge_vault: Pubkey,
    pub virtual_edge_reserves: u64,
    pub virtual_token_reserves: u64,
    pub real_edge_reserves: u64,
    pub real_token_reserves: u64,
    pub total_supply: u64,
    pub created_slot: u64,
    pub graduated_slot: u64,
    pub volume_edge: u64,
    pub trade_count: u64,
    pub graduated: u8,
    pub decimals: u8,
    pub pool_bump: u8,
    pub edge_vault_bump: u8,
    pub token_vault_bump: u8,
    pub name_len: u8,
    pub name: [u8; 32],
    pub symbol_len: u8,
    pub symbol: [u8; 10],
    pub uri_len: u8,
    pub uri: [u8; 128],
    pub pad: [u8; 10],
}

impl Pool {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < POOL_SIZE || d[0..8] != POOL_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            mint: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            token_vault: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            edge_vault: Pubkey::new_from_array(d[104..136].try_into().unwrap()),
            virtual_edge_reserves: u64::from_le_bytes(d[136..144].try_into().unwrap()),
            virtual_token_reserves: u64::from_le_bytes(d[144..152].try_into().unwrap()),
            real_edge_reserves: u64::from_le_bytes(d[152..160].try_into().unwrap()),
            real_token_reserves: u64::from_le_bytes(d[160..168].try_into().unwrap()),
            total_supply: u64::from_le_bytes(d[168..176].try_into().unwrap()),
            created_slot: u64::from_le_bytes(d[176..184].try_into().unwrap()),
            graduated_slot: u64::from_le_bytes(d[184..192].try_into().unwrap()),
            volume_edge: u64::from_le_bytes(d[192..200].try_into().unwrap()),
            trade_count: u64::from_le_bytes(d[200..208].try_into().unwrap()),
            graduated: d[208],
            decimals: d[209],
            pool_bump: d[210],
            edge_vault_bump: d[211],
            token_vault_bump: d[212],
            name_len: d[213],
            name: d[214..246].try_into().unwrap(),
            symbol_len: d[246],
            symbol: d[247..257].try_into().unwrap(),
            uri_len: d[257],
            uri: d[258..386].try_into().unwrap(),
            pad: d[386..396].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < POOL_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&POOL_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.mint.as_ref());
        d[40..72].copy_from_slice(self.creator.as_ref());
        d[72..104].copy_from_slice(self.token_vault.as_ref());
        d[104..136].copy_from_slice(self.edge_vault.as_ref());
        d[136..144].copy_from_slice(&self.virtual_edge_reserves.to_le_bytes());
        d[144..152].copy_from_slice(&self.virtual_token_reserves.to_le_bytes());
        d[152..160].copy_from_slice(&self.real_edge_reserves.to_le_bytes());
        d[160..168].copy_from_slice(&self.real_token_reserves.to_le_bytes());
        d[168..176].copy_from_slice(&self.total_supply.to_le_bytes());
        d[176..184].copy_from_slice(&self.created_slot.to_le_bytes());
        d[184..192].copy_from_slice(&self.graduated_slot.to_le_bytes());
        d[192..200].copy_from_slice(&self.volume_edge.to_le_bytes());
        d[200..208].copy_from_slice(&self.trade_count.to_le_bytes());
        d[208] = self.graduated;
        d[209] = self.decimals;
        d[210] = self.pool_bump;
        d[211] = self.edge_vault_bump;
        d[212] = self.token_vault_bump;
        d[213] = self.name_len;
        d[214..246].copy_from_slice(&self.name);
        d[246] = self.symbol_len;
        d[247..257].copy_from_slice(&self.symbol);
        d[257] = self.uri_len;
        d[258..386].copy_from_slice(&self.uri);
        d[386..396].copy_from_slice(&self.pad);
        Ok(())
    }

    // Extension fields stored in `pad[0..8]` (keeps `POOL_SIZE == 396` unchanged):
    //   pad[0..2]: creator_fee_bps (u16 LE)
    //   pad[2]:    fee_sharing_active (0 or 1)
    //   pad[3..5]: block0_extra_burn_bps (u16 LE)
    //   pad[5]:    block0_window_slots (u8)
    //   pad[6]:    holder_rewards_active (0 or 1)
    //   pad[7]:    fee_authority_locked (0 or 1)
    pub fn creator_fee_bps(&self) -> u16 {
        u16::from_le_bytes([self.pad[0], self.pad[1]])
    }

    pub fn set_creator_fee_bps(&mut self, bps: u16) {
        let le = bps.to_le_bytes();
        self.pad[0] = le[0];
        self.pad[1] = le[1];
    }

    pub fn fee_sharing_active(&self) -> bool {
        self.pad[2] != 0
    }

    pub fn set_fee_sharing_active(&mut self, active: bool) {
        self.pad[2] = u8::from(active);
    }

    pub fn block0_extra_burn_bps(&self) -> u16 {
        u16::from_le_bytes([self.pad[3], self.pad[4]])
    }

    pub fn block0_window_slots(&self) -> u8 {
        self.pad[5]
    }

    pub fn set_block0_tax(&mut self, extra_burn_bps: u16, window_slots: u8) {
        let le = extra_burn_bps.to_le_bytes();
        self.pad[3] = le[0];
        self.pad[4] = le[1];
        self.pad[5] = window_slots;
    }

    pub fn holder_rewards_active(&self) -> bool {
        self.pad[6] != 0
    }

    pub fn set_holder_rewards_active(&mut self, active: bool) {
        self.pad[6] = u8::from(active);
    }

    pub fn fee_authority_locked(&self) -> bool {
        self.pad[7] != 0
    }

    pub fn set_fee_authority_locked(&mut self, locked: bool) {
        self.pad[7] = u8::from(locked);
    }
}

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONFIG_SEED], program_id)
}

pub fn burn_sink_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BURN_SINK_SEED], program_id)
}

pub fn treasury_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[TREASURY_SEED], program_id)
}

pub fn pool_pda(program_id: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POOL_SEED, mint.as_ref()], program_id)
}

pub fn edge_vault_pda(program_id: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[EDGE_VAULT_SEED, mint.as_ref()], program_id)
}

pub fn token_vault_pda(program_id: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[TOKEN_VAULT_SEED, mint.as_ref()], program_id)
}

/// `CreatorFeeConfig` (64 bytes, discriminator `PQCFEE01`)
///   [0..8]   discriminator
///   [8..40]  creator
///   [40..42] creator_fee_bps (u16 LE, <= 100)
///   [42..50] accrued_lamports (u64 LE)
///   [50]     bump
///   [51]     vault_bump
///   [52..64] reserved ([u8; 12])
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatorFeeConfig {
    pub creator: Pubkey,
    pub creator_fee_bps: u16,
    pub accrued_lamports: u64,
    pub bump: u8,
    pub vault_bump: u8,
    pub reserved: [u8; 12],
}

impl CreatorFeeConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < CREATOR_FEE_SIZE || d[0..8] != CREATOR_FEE_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            creator: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            creator_fee_bps: u16::from_le_bytes(d[40..42].try_into().unwrap()),
            accrued_lamports: u64::from_le_bytes(d[42..50].try_into().unwrap()),
            bump: d[50],
            vault_bump: d[51],
            reserved: d[52..64].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < CREATOR_FEE_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&CREATOR_FEE_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.creator.as_ref());
        d[40..42].copy_from_slice(&self.creator_fee_bps.to_le_bytes());
        d[42..50].copy_from_slice(&self.accrued_lamports.to_le_bytes());
        d[50] = self.bump;
        d[51] = self.vault_bump;
        d[52..64].copy_from_slice(&self.reserved);
        Ok(())
    }
}

/// `AmmPool` (288 bytes, discriminator `PQPSWP01`) — PumpSwap constant-product pool
/// paired to native `$PQSOL`.
///   [0..8]     discriminator
///   [8..40]    mint (base SPL mint)
///   [40..72]   creator
///   [72..104]  lp_mint
///   [104..136] edge_vault (native $PQSOL quote vault)
///   [136..168] token_vault (base SPL token vault)
///   [168..170] pool_index (u16 LE)
///   [170..172] lp_fee_bps (u16 LE)
///   [172..174] protocol_fee_bps (u16 LE)
///   [174..176] creator_fee_bps (u16 LE)
///   [176..184] base_reserves (u64 LE)
///   [184..192] quote_edge_reserves (u64 LE)
///   [192..200] lp_supply (u64 LE, includes permanently locked MINIMUM_LIQUIDITY)
///   [200..208] volume_edge (u64 LE)
///   [208..216] trade_count (u64 LE)
///   [216..224] created_slot (u64 LE)
///   [224..232] accrued_creator_fees (u64 LE)
///   [232..240] accrued_protocol_fees (u64 LE)
///   [240]      is_graduated_locked (1 = LP locked forever)
///   [241]      decimals
///   [242]      pool_bump
///   [243]      lp_mint_bump
///   [244]      edge_vault_bump
///   [245]      token_vault_bump
///   [246..288] reserved ([u8; 42])
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmPool {
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub lp_mint: Pubkey,
    pub edge_vault: Pubkey,
    pub token_vault: Pubkey,
    pub pool_index: u16,
    pub lp_fee_bps: u16,
    pub protocol_fee_bps: u16,
    pub creator_fee_bps: u16,
    pub base_reserves: u64,
    pub quote_edge_reserves: u64,
    pub lp_supply: u64,
    pub volume_edge: u64,
    pub trade_count: u64,
    pub created_slot: u64,
    pub accrued_creator_fees: u64,
    pub accrued_protocol_fees: u64,
    pub is_graduated_locked: u8,
    pub decimals: u8,
    pub pool_bump: u8,
    pub lp_mint_bump: u8,
    pub edge_vault_bump: u8,
    pub token_vault_bump: u8,
    pub reserved: [u8; 42],
}

impl AmmPool {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < AMM_POOL_SIZE || d[0..8] != AMM_POOL_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            mint: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            lp_mint: Pubkey::new_from_array(d[72..104].try_into().unwrap()),
            edge_vault: Pubkey::new_from_array(d[104..136].try_into().unwrap()),
            token_vault: Pubkey::new_from_array(d[136..168].try_into().unwrap()),
            pool_index: u16::from_le_bytes(d[168..170].try_into().unwrap()),
            lp_fee_bps: u16::from_le_bytes(d[170..172].try_into().unwrap()),
            protocol_fee_bps: u16::from_le_bytes(d[172..174].try_into().unwrap()),
            creator_fee_bps: u16::from_le_bytes(d[174..176].try_into().unwrap()),
            base_reserves: u64::from_le_bytes(d[176..184].try_into().unwrap()),
            quote_edge_reserves: u64::from_le_bytes(d[184..192].try_into().unwrap()),
            lp_supply: u64::from_le_bytes(d[192..200].try_into().unwrap()),
            volume_edge: u64::from_le_bytes(d[200..208].try_into().unwrap()),
            trade_count: u64::from_le_bytes(d[208..216].try_into().unwrap()),
            created_slot: u64::from_le_bytes(d[216..224].try_into().unwrap()),
            accrued_creator_fees: u64::from_le_bytes(d[224..232].try_into().unwrap()),
            accrued_protocol_fees: u64::from_le_bytes(d[232..240].try_into().unwrap()),
            is_graduated_locked: d[240],
            decimals: d[241],
            pool_bump: d[242],
            lp_mint_bump: d[243],
            edge_vault_bump: d[244],
            token_vault_bump: d[245],
            reserved: d[246..288].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < AMM_POOL_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&AMM_POOL_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.mint.as_ref());
        d[40..72].copy_from_slice(self.creator.as_ref());
        d[72..104].copy_from_slice(self.lp_mint.as_ref());
        d[104..136].copy_from_slice(self.edge_vault.as_ref());
        d[136..168].copy_from_slice(self.token_vault.as_ref());
        d[168..170].copy_from_slice(&self.pool_index.to_le_bytes());
        d[170..172].copy_from_slice(&self.lp_fee_bps.to_le_bytes());
        d[172..174].copy_from_slice(&self.protocol_fee_bps.to_le_bytes());
        d[174..176].copy_from_slice(&self.creator_fee_bps.to_le_bytes());
        d[176..184].copy_from_slice(&self.base_reserves.to_le_bytes());
        d[184..192].copy_from_slice(&self.quote_edge_reserves.to_le_bytes());
        d[192..200].copy_from_slice(&self.lp_supply.to_le_bytes());
        d[200..208].copy_from_slice(&self.volume_edge.to_le_bytes());
        d[208..216].copy_from_slice(&self.trade_count.to_le_bytes());
        d[216..224].copy_from_slice(&self.created_slot.to_le_bytes());
        d[224..232].copy_from_slice(&self.accrued_creator_fees.to_le_bytes());
        d[232..240].copy_from_slice(&self.accrued_protocol_fees.to_le_bytes());
        d[240] = self.is_graduated_locked;
        d[241] = self.decimals;
        d[242] = self.pool_bump;
        d[243] = self.lp_mint_bump;
        d[244] = self.edge_vault_bump;
        d[245] = self.token_vault_bump;
        d[246..288].copy_from_slice(&self.reserved);
        Ok(())
    }

    // Extension fields stored in `reserved[0..6]` (keeps `AMM_POOL_SIZE == 288` unchanged):
    //   reserved[0]:    fee_sharing_active (0 or 1)
    //   reserved[1..3]: block0_extra_burn_bps (u16 LE)
    //   reserved[3]:    block0_window_slots (u8)
    //   reserved[4]:    holder_rewards_active (0 or 1)
    //   reserved[5]:    fee_authority_locked (0 or 1)
    pub fn fee_sharing_active(&self) -> bool {
        self.reserved[0] != 0
    }

    pub fn set_fee_sharing_active(&mut self, active: bool) {
        self.reserved[0] = u8::from(active);
    }

    pub fn block0_extra_burn_bps(&self) -> u16 {
        u16::from_le_bytes([self.reserved[1], self.reserved[2]])
    }

    pub fn block0_window_slots(&self) -> u8 {
        self.reserved[3]
    }

    pub fn set_block0_tax(&mut self, extra_burn_bps: u16, window_slots: u8) {
        let le = extra_burn_bps.to_le_bytes();
        self.reserved[1] = le[0];
        self.reserved[2] = le[1];
        self.reserved[3] = window_slots;
    }

    pub fn holder_rewards_active(&self) -> bool {
        self.reserved[4] != 0
    }

    pub fn set_holder_rewards_active(&mut self, active: bool) {
        self.reserved[4] = u8::from(active);
    }

    pub fn fee_authority_locked(&self) -> bool {
        self.reserved[5] != 0
    }

    pub fn set_fee_authority_locked(&mut self, locked: bool) {
        self.reserved[5] = u8::from(locked);
    }
}

pub fn pq_mint_pda(program_id: &Pubkey, creator: &Pubkey, salt: u64) -> (Pubkey, u8) {
    let salt_le = salt.to_le_bytes();
    Pubkey::find_program_address(&[PQ_MINT_SEED, creator.as_ref(), &salt_le], program_id)
}

pub fn pq_creator_tok_pda(program_id: &Pubkey, creator: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[PQ_CREATOR_TOK_SEED, creator.as_ref(), mint.as_ref()],
        program_id,
    )
}

pub fn creator_fee_pda(program_id: &Pubkey, pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_CREATOR_FEE_SEED, pool.as_ref()], program_id)
}

pub fn creator_vault_pda(program_id: &Pubkey, creator: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CREATOR_VAULT_SEED, creator.as_ref()], program_id)
}

pub fn amm_pool_pda(program_id: &Pubkey, mint: &Pubkey, pool_index: u16) -> (Pubkey, u8) {
    let idx_le = pool_index.to_le_bytes();
    Pubkey::find_program_address(&[PQ_AMM_POOL_SEED, mint.as_ref(), &idx_le], program_id)
}

pub fn lp_mint_pda(program_id: &Pubkey, amm_pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_LP_MINT_SEED, amm_pool.as_ref()], program_id)
}

pub fn amm_edge_vault_pda(program_id: &Pubkey, amm_pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_AMM_EDGE_VAULT_SEED, amm_pool.as_ref()], program_id)
}

pub fn amm_token_vault_pda(program_id: &Pubkey, amm_pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_AMM_TOKEN_VAULT_SEED, amm_pool.as_ref()], program_id)
}

/// Single recipient entry inside `FeeSharingConfig` (34 bytes).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct FeeShare {
    pub recipient: Pubkey,
    pub share_bps: u16,
}

/// `FeeSharingConfig` (256 bytes, discriminator `PQFSHR01`)
///   [0..8]     discriminator
///   [8..40]    pool (EDGPOL01 or PQPSWP01 PDA)
///   [40..72]   creator
///   [72]       num_shares (1..=5)
///   [73..243]  shares ([FeeShare; 5], each 34 B = 32 pubkey + 2 bps LE)
///   [243..251] total_distributed (u64 LE)
///   [251]      bump
///   [252]      vault_bump (bump of ["pool-creator-vault", pool])
///   [253..256] pad ([u8; 3])
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeeSharingConfig {
    pub pool: Pubkey,
    pub creator: Pubkey,
    pub num_shares: u8,
    pub shares: [FeeShare; MAX_FEE_SHARES],
    pub total_distributed: u64,
    pub bump: u8,
    pub vault_bump: u8,
    pub pad: [u8; 3],
}

impl FeeSharingConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < FEE_SHARE_SIZE || d[0..8] != FEE_SHARE_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut shares = [FeeShare::default(); MAX_FEE_SHARES];
        for (i, slot) in shares.iter_mut().enumerate() {
            let off = 73 + i * FEE_SHARE_ENTRY_SIZE;
            slot.recipient = Pubkey::new_from_array(d[off..off + 32].try_into().unwrap());
            slot.share_bps = u16::from_le_bytes(d[off + 32..off + 34].try_into().unwrap());
        }
        Ok(Self {
            pool: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            creator: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
            num_shares: d[72],
            shares,
            total_distributed: u64::from_le_bytes(d[243..251].try_into().unwrap()),
            bump: d[251],
            vault_bump: d[252],
            pad: d[253..256].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < FEE_SHARE_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&FEE_SHARE_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.pool.as_ref());
        d[40..72].copy_from_slice(self.creator.as_ref());
        d[72] = self.num_shares;
        for (i, s) in self.shares.iter().enumerate() {
            let off = 73 + i * FEE_SHARE_ENTRY_SIZE;
            d[off..off + 32].copy_from_slice(s.recipient.as_ref());
            d[off + 32..off + 34].copy_from_slice(&s.share_bps.to_le_bytes());
        }
        d[243..251].copy_from_slice(&self.total_distributed.to_le_bytes());
        d[251] = self.bump;
        d[252] = self.vault_bump;
        d[253..256].copy_from_slice(&self.pad);
        Ok(())
    }
}

/// `Block0TaxConfig` (64 bytes, discriminator `PQB0TX01`)
///   [0..8]   discriminator
///   [8..40]  pool
///   [40..42] extra_burn_bps (u16 LE, 0..=5000)
///   [42]     window_slots (u8, 0..=10)
///   [43..51] created_slot (u64 LE)
///   [51]     bump
///   [52..64] reserved ([u8; 12])
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block0TaxConfig {
    pub pool: Pubkey,
    pub extra_burn_bps: u16,
    pub window_slots: u8,
    pub created_slot: u64,
    pub bump: u8,
    pub reserved: [u8; 12],
}

impl Block0TaxConfig {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < BLOCK0_TAX_SIZE || d[0..8] != BLOCK0_TAX_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            pool: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            extra_burn_bps: u16::from_le_bytes(d[40..42].try_into().unwrap()),
            window_slots: d[42],
            created_slot: u64::from_le_bytes(d[43..51].try_into().unwrap()),
            bump: d[51],
            reserved: d[52..64].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < BLOCK0_TAX_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&BLOCK0_TAX_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.pool.as_ref());
        d[40..42].copy_from_slice(&self.extra_burn_bps.to_le_bytes());
        d[42] = self.window_slots;
        d[43..51].copy_from_slice(&self.created_slot.to_le_bytes());
        d[51] = self.bump;
        d[52..64].copy_from_slice(&self.reserved);
        Ok(())
    }
}

pub fn fee_sharing_pda(program_id: &Pubkey, pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_FEE_SHARE_SEED, pool.as_ref()], program_id)
}

pub fn pool_creator_vault_pda(program_id: &Pubkey, pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POOL_CREATOR_VAULT_SEED, pool.as_ref()], program_id)
}

pub fn cashback_pda(program_id: &Pubkey, trader: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_CASHBACK_SEED, trader.as_ref()], program_id)
}

pub fn block0_tax_pda(program_id: &Pubkey, pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_BLOCK0_TAX_SEED, pool.as_ref()], program_id)
}

/// `UserVolumeAccumulator` (80 bytes, discriminator `PQVOL001`)
///   [0..8]   discriminator
///   [8..40]  trader
///   [40..48] total_volume (u64 LE)
///   [48..56] total_claimed (u64 LE)
///   [56..64] claimable_lamports (u64 LE)
///   [64..72] last_slot (u64 LE)
///   [72]     bump
///   [73..80] pad ([u8; 7])
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserVolumeAccumulator {
    pub trader: Pubkey,
    pub total_volume: u64,
    pub total_claimed: u64,
    pub claimable_lamports: u64,
    pub last_slot: u64,
    pub bump: u8,
    pub pad: [u8; 7],
}

impl UserVolumeAccumulator {
    pub fn unpack(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < USER_VOLUME_SIZE || d[0..8] != USER_VOLUME_DISCRIMINATOR {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self {
            trader: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
            total_volume: u64::from_le_bytes(d[40..48].try_into().unwrap()),
            total_claimed: u64::from_le_bytes(d[48..56].try_into().unwrap()),
            claimable_lamports: u64::from_le_bytes(d[56..64].try_into().unwrap()),
            last_slot: u64::from_le_bytes(d[64..72].try_into().unwrap()),
            bump: d[72],
            pad: d[73..80].try_into().unwrap(),
        })
    }

    pub fn pack(&self, d: &mut [u8]) -> Result<(), ProgramError> {
        if d.len() < USER_VOLUME_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        d[0..8].copy_from_slice(&USER_VOLUME_DISCRIMINATOR);
        d[8..40].copy_from_slice(self.trader.as_ref());
        d[40..48].copy_from_slice(&self.total_volume.to_le_bytes());
        d[48..56].copy_from_slice(&self.total_claimed.to_le_bytes());
        d[56..64].copy_from_slice(&self.claimable_lamports.to_le_bytes());
        d[64..72].copy_from_slice(&self.last_slot.to_le_bytes());
        d[72] = self.bump;
        d[73..80].copy_from_slice(&self.pad);
        Ok(())
    }
}

pub fn holder_rewards_vault_pda(program_id: &Pubkey, pool: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_HOLDER_REWARDS_SEED, pool.as_ref()], program_id)
}

pub fn user_volume_pda(program_id: &Pubkey, trader: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_USER_VOL_SEED, trader.as_ref()], program_id)
}

pub fn incentive_vault_pda(program_id: &Pubkey, trader: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PQ_INCENTIVE_VAULT_SEED, trader.as_ref()], program_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_config() -> MarketConfig {
        MarketConfig {
            authority: Pubkey::new_from_array([1u8; 32]),
            launch_fee_lamports: 100_000_000,
            trade_fee_bps: 100,
            burn_share_bps: 5_000,
            graduation_edge_lamports: 50_000_000_000_000,
            virtual_edge_lamports: 15_000_000_000_000,
            total_markets: 7,
            total_volume_edge: 8,
            total_fees_collected: 9,
            total_fees_burned: 10,
            reserved: [11u8; 32],
            total_trades: 12,
            paused: 0,
            config_bump: 255,
            burn_bump: 254,
            treasury_bump: 253,
            pad: [0xAA, 0xBB],
        }
    }

    fn sample_pool() -> Pool {
        let mut name = [0u8; 32];
        name[..5].copy_from_slice(b"EDGEN");
        let mut symbol = [0u8; 10];
        symbol[..4].copy_from_slice(b"EDGE");
        let mut uri = [0u8; 128];
        uri[..21].copy_from_slice(b"https://pqsol.xyz/m/1");
        Pool {
            mint: Pubkey::new_from_array([2u8; 32]),
            creator: Pubkey::new_from_array([3u8; 32]),
            token_vault: Pubkey::new_from_array([4u8; 32]),
            edge_vault: Pubkey::new_from_array([5u8; 32]),
            virtual_edge_reserves: 15_000_000_000_000,
            virtual_token_reserves: 1_073_000_000_000_000,
            real_edge_reserves: 1_000_000,
            real_token_reserves: 1_000_000_000_000_000,
            total_supply: 1_000_000_000_000_000,
            created_slot: 123,
            graduated_slot: 456,
            volume_edge: 789,
            trade_count: 10,
            graduated: 1,
            decimals: 6,
            pool_bump: 250,
            edge_vault_bump: 251,
            token_vault_bump: 252,
            name_len: 5,
            name,
            symbol_len: 4,
            symbol,
            uri_len: 21,
            uri,
            pad: [0xCC; 10],
        }
    }

    #[test]
    fn market_config_size_is_146_and_offsets_exact() {
        assert_eq!(CONFIG_SIZE, 146);
        let config = sample_config();
        let mut buf = vec![0u8; CONFIG_SIZE];
        config.pack(&mut buf).unwrap();

        assert_eq!(&buf[0..8], b"EDGAMM01");
        assert_eq!(&buf[8..40], &[1u8; 32]);
        assert_eq!(&buf[40..48], &100_000_000u64.to_le_bytes());
        assert_eq!(&buf[48..50], &100u16.to_le_bytes());
        assert_eq!(&buf[50..52], &5_000u16.to_le_bytes());
        assert_eq!(&buf[52..60], &50_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[60..68], &15_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[68..76], &7u64.to_le_bytes());
        assert_eq!(&buf[76..84], &8u64.to_le_bytes());
        assert_eq!(&buf[84..92], &9u64.to_le_bytes());
        assert_eq!(&buf[92..100], &10u64.to_le_bytes());
        assert_eq!(&buf[100..132], &[11u8; 32]);
        assert_eq!(&buf[132..140], &12u64.to_le_bytes());
        assert_eq!(buf[140], 0);
        assert_eq!(buf[141], 255);
        assert_eq!(buf[142], 254);
        assert_eq!(buf[143], 253);
        assert_eq!(&buf[144..146], &[0xAA, 0xBB]);

        assert_eq!(MarketConfig::unpack(&buf).unwrap(), config);
        assert_eq!(MarketConfig::unpack(&buf[..145]), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn pool_size_is_396_and_offsets_exact() {
        assert_eq!(POOL_SIZE, 396);
        let pool = sample_pool();
        let mut buf = vec![0u8; POOL_SIZE];
        pool.pack(&mut buf).unwrap();

        assert_eq!(&buf[0..8], b"EDGPOL01");
        assert_eq!(&buf[8..40], &[2u8; 32]);
        assert_eq!(&buf[40..72], &[3u8; 32]);
        assert_eq!(&buf[72..104], &[4u8; 32]);
        assert_eq!(&buf[104..136], &[5u8; 32]);
        assert_eq!(&buf[136..144], &15_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[144..152], &1_073_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[152..160], &1_000_000u64.to_le_bytes());
        assert_eq!(&buf[160..168], &1_000_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[168..176], &1_000_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[176..184], &123u64.to_le_bytes());
        assert_eq!(&buf[184..192], &456u64.to_le_bytes());
        assert_eq!(&buf[192..200], &789u64.to_le_bytes());
        assert_eq!(&buf[200..208], &10u64.to_le_bytes());
        assert_eq!(buf[208], 1);
        assert_eq!(buf[209], 6);
        assert_eq!(buf[210], 250);
        assert_eq!(buf[211], 251);
        assert_eq!(buf[212], 252);
        assert_eq!(buf[213], 5);
        assert_eq!(&buf[214..219], b"EDGEN");
        assert_eq!(&buf[219..246], &[0u8; 27]);
        assert_eq!(buf[246], 4);
        assert_eq!(&buf[247..251], b"EDGE");
        assert_eq!(&buf[251..257], &[0u8; 6]);
        assert_eq!(buf[257], 21);
        assert_eq!(&buf[258..279], b"https://pqsol.xyz/m/1");
        assert_eq!(&buf[386..396], &[0xCC; 10]);

        assert_eq!(Pool::unpack(&buf).unwrap(), pool);
        assert_eq!(Pool::unpack(&buf[..395]), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn unpack_rejects_wrong_discriminator() {
        let mut cfg = vec![0u8; CONFIG_SIZE];
        sample_config().pack(&mut cfg).unwrap();
        cfg[0] = b'X';
        assert_eq!(MarketConfig::unpack(&cfg), Err(ProgramError::InvalidAccountData));

        let mut pool = vec![0u8; POOL_SIZE];
        sample_pool().pack(&mut pool).unwrap();
        pool[7] = b'X';
        assert_eq!(Pool::unpack(&pool), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn pack_rejects_small_buffers() {
        let mut small = vec![0u8; CONFIG_SIZE - 1];
        assert_eq!(sample_config().pack(&mut small), Err(ProgramError::AccountDataTooSmall));
        let mut small = vec![0u8; POOL_SIZE - 1];
        assert_eq!(sample_pool().pack(&mut small), Err(ProgramError::AccountDataTooSmall));
    }

    #[test]
    fn pda_derivations_match_find_program_address() {
        let pid = Pubkey::new_from_array([9u8; 32]);
        let mint = Pubkey::new_from_array([10u8; 32]);
        let other_mint = Pubkey::new_from_array([11u8; 32]);

        assert_eq!(
            config_pda(&pid),
            Pubkey::find_program_address(&[b"amm-config"], &pid)
        );
        assert_eq!(
            burn_sink_pda(&pid),
            Pubkey::find_program_address(&[b"amm-burn-sink"], &pid)
        );
        assert_eq!(
            treasury_pda(&pid),
            Pubkey::find_program_address(&[b"amm-treasury"], &pid)
        );
        assert_eq!(
            pool_pda(&pid, &mint),
            Pubkey::find_program_address(&[b"pool", mint.as_ref()], &pid)
        );
        assert_eq!(
            edge_vault_pda(&pid, &mint),
            Pubkey::find_program_address(&[b"edge-vault", mint.as_ref()], &pid)
        );
        assert_eq!(
            token_vault_pda(&pid, &mint),
            Pubkey::find_program_address(&[b"token-vault", mint.as_ref()], &pid)
        );

        assert_ne!(pool_pda(&pid, &mint).0, pool_pda(&pid, &other_mint).0);
        assert_ne!(edge_vault_pda(&pid, &mint).0, edge_vault_pda(&pid, &other_mint).0);
        assert_ne!(token_vault_pda(&pid, &mint).0, token_vault_pda(&pid, &other_mint).0);
        assert_ne!(pool_pda(&pid, &mint).0, edge_vault_pda(&pid, &mint).0);
    }

    #[test]
    fn creator_fee_config_and_amm_pool_roundtrip_exact() {
        assert_eq!(CREATOR_FEE_SIZE, 64);
        let cf = CreatorFeeConfig {
            creator: Pubkey::new_from_array([7u8; 32]),
            creator_fee_bps: 30,
            accrued_lamports: 123_456_789,
            bump: 249,
            vault_bump: 248,
            reserved: [0x55; 12],
        };
        let mut cf_buf = vec![0u8; CREATOR_FEE_SIZE];
        cf.pack(&mut cf_buf).unwrap();
        assert_eq!(&cf_buf[0..8], b"PQCFEE01");
        assert_eq!(&cf_buf[8..40], &[7u8; 32]);
        assert_eq!(&cf_buf[40..42], &30u16.to_le_bytes());
        assert_eq!(&cf_buf[42..50], &123_456_789u64.to_le_bytes());
        assert_eq!(cf_buf[50], 249);
        assert_eq!(cf_buf[51], 248);
        assert_eq!(CreatorFeeConfig::unpack(&cf_buf).unwrap(), cf);
        assert_eq!(CreatorFeeConfig::unpack(&cf_buf[..63]), Err(ProgramError::InvalidAccountData));

        assert_eq!(AMM_POOL_SIZE, 288);
        let ap = AmmPool {
            mint: Pubkey::new_from_array([1u8; 32]),
            creator: Pubkey::new_from_array([2u8; 32]),
            lp_mint: Pubkey::new_from_array([3u8; 32]),
            edge_vault: Pubkey::new_from_array([4u8; 32]),
            token_vault: Pubkey::new_from_array([5u8; 32]),
            pool_index: 3,
            lp_fee_bps: 20,
            protocol_fee_bps: 5,
            creator_fee_bps: 10,
            base_reserves: 1_000_000_000,
            quote_edge_reserves: 50_000_000_000,
            lp_supply: 7_071_067_811,
            volume_edge: 999,
            trade_count: 42,
            created_slot: 777,
            accrued_creator_fees: 111,
            accrued_protocol_fees: 222,
            is_graduated_locked: 1,
            decimals: 6,
            pool_bump: 255,
            lp_mint_bump: 254,
            edge_vault_bump: 253,
            token_vault_bump: 252,
            reserved: [0xAB; 42],
        };
        let mut ap_buf = vec![0u8; AMM_POOL_SIZE];
        ap.pack(&mut ap_buf).unwrap();
        assert_eq!(&ap_buf[0..8], b"PQPSWP01");
        assert_eq!(&ap_buf[168..170], &3u16.to_le_bytes());
        assert_eq!(&ap_buf[170..172], &20u16.to_le_bytes());
        assert_eq!(&ap_buf[172..174], &5u16.to_le_bytes());
        assert_eq!(&ap_buf[174..176], &10u16.to_le_bytes());
        assert_eq!(&ap_buf[192..200], &7_071_067_811u64.to_le_bytes());
        assert_eq!(ap_buf[240], 1);
        assert_eq!(ap_buf[241], 6);
        assert_eq!(AmmPool::unpack(&ap_buf).unwrap(), ap);
        assert_eq!(AmmPool::unpack(&ap_buf[..287]), Err(ProgramError::InvalidAccountData));
        ap_buf[0] = b'X';
        assert_eq!(AmmPool::unpack(&ap_buf), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn pq_pump_pda_derivations_match() {
        let pid = Pubkey::new_from_array([9u8; 32]);
        let creator = Pubkey::new_from_array([2u8; 32]);
        let mint = Pubkey::new_from_array([3u8; 32]);
        let pool = Pubkey::new_from_array([4u8; 32]);
        let salt = 42u64;

        assert_eq!(
            pq_mint_pda(&pid, &creator, salt),
            Pubkey::find_program_address(&[b"pq-mint", creator.as_ref(), &salt.to_le_bytes()], &pid)
        );
        assert_ne!(pq_mint_pda(&pid, &creator, 1).0, pq_mint_pda(&pid, &creator, 2).0);
        assert_eq!(
            pq_creator_tok_pda(&pid, &creator, &mint),
            Pubkey::find_program_address(&[b"pq-creator-tok", creator.as_ref(), mint.as_ref()], &pid)
        );
        assert_eq!(
            creator_fee_pda(&pid, &pool),
            Pubkey::find_program_address(&[b"pq-creator-fee", pool.as_ref()], &pid)
        );
        assert_eq!(
            creator_vault_pda(&pid, &creator),
            Pubkey::find_program_address(&[b"creator-vault", creator.as_ref()], &pid)
        );
        let (amm, _) = amm_pool_pda(&pid, &mint, 0);
        assert_eq!(
            amm_pool_pda(&pid, &mint, 0),
            Pubkey::find_program_address(&[b"pq-amm-pool", mint.as_ref(), &0u16.to_le_bytes()], &pid)
        );
        assert_ne!(amm_pool_pda(&pid, &mint, 0).0, amm_pool_pda(&pid, &mint, 1).0);
        assert_eq!(
            lp_mint_pda(&pid, &amm),
            Pubkey::find_program_address(&[b"pq-lp-mint", amm.as_ref()], &pid)
        );
        assert_eq!(
            amm_edge_vault_pda(&pid, &amm),
            Pubkey::find_program_address(&[b"pq-amm-edge", amm.as_ref()], &pid)
        );
        assert_eq!(
            amm_token_vault_pda(&pid, &amm),
            Pubkey::find_program_address(&[b"pq-amm-tok", amm.as_ref()], &pid)
        );
    }

    #[test]
    fn fee_sharing_and_block0_tax_roundtrip_and_pdas() {
        assert_eq!(FEE_SHARE_SIZE, 256);
        assert_eq!(BLOCK0_TAX_SIZE, 64);

        let pool = Pubkey::new_from_array([10u8; 32]);
        let creator = Pubkey::new_from_array([11u8; 32]);
        let mut shares = [FeeShare::default(); MAX_FEE_SHARES];
        shares[0] = FeeShare {
            recipient: Pubkey::new_from_array([1u8; 32]),
            share_bps: 6_000,
        };
        shares[1] = FeeShare {
            recipient: Pubkey::new_from_array([2u8; 32]),
            share_bps: 4_000,
        };
        let fs = FeeSharingConfig {
            pool,
            creator,
            num_shares: 2,
            shares,
            total_distributed: 987_654_321,
            bump: 251,
            vault_bump: 250,
            pad: [0u8; 3],
        };
        let mut fs_buf = vec![0u8; FEE_SHARE_SIZE];
        fs.pack(&mut fs_buf).unwrap();
        assert_eq!(&fs_buf[0..8], b"PQFSHR01");
        assert_eq!(&fs_buf[8..40], pool.as_ref());
        assert_eq!(&fs_buf[40..72], creator.as_ref());
        assert_eq!(fs_buf[72], 2);
        assert_eq!(&fs_buf[243..251], &987_654_321u64.to_le_bytes());
        assert_eq!(fs_buf[251], 251);
        assert_eq!(fs_buf[252], 250);
        assert_eq!(FeeSharingConfig::unpack(&fs_buf).unwrap(), fs);
        assert_eq!(
            FeeSharingConfig::unpack(&fs_buf[..255]),
            Err(ProgramError::InvalidAccountData)
        );
        fs_buf[0] = b'Z';
        assert_eq!(
            FeeSharingConfig::unpack(&fs_buf),
            Err(ProgramError::InvalidAccountData)
        );

        let b0 = Block0TaxConfig {
            pool,
            extra_burn_bps: 2_500,
            window_slots: 5,
            created_slot: 123_456,
            bump: 247,
            reserved: [0u8; 12],
        };
        let mut b0_buf = vec![0u8; BLOCK0_TAX_SIZE];
        b0.pack(&mut b0_buf).unwrap();
        assert_eq!(&b0_buf[0..8], b"PQB0TX01");
        assert_eq!(&b0_buf[8..40], pool.as_ref());
        assert_eq!(&b0_buf[40..42], &2_500u16.to_le_bytes());
        assert_eq!(b0_buf[42], 5);
        assert_eq!(&b0_buf[43..51], &123_456u64.to_le_bytes());
        assert_eq!(b0_buf[51], 247);
        assert_eq!(Block0TaxConfig::unpack(&b0_buf).unwrap(), b0);
        assert_eq!(
            Block0TaxConfig::unpack(&b0_buf[..63]),
            Err(ProgramError::InvalidAccountData)
        );

        let pid = Pubkey::new_from_array([9u8; 32]);
        let trader = Pubkey::new_from_array([12u8; 32]);
        assert_eq!(
            fee_sharing_pda(&pid, &pool),
            Pubkey::find_program_address(&[b"pq-fee-share", pool.as_ref()], &pid)
        );
        assert_eq!(
            pool_creator_vault_pda(&pid, &pool),
            Pubkey::find_program_address(&[b"pool-creator-vault", pool.as_ref()], &pid)
        );
        assert_eq!(
            cashback_pda(&pid, &trader),
            Pubkey::find_program_address(&[b"pq-cashback", trader.as_ref()], &pid)
        );
        assert_eq!(
            block0_tax_pda(&pid, &pool),
            Pubkey::find_program_address(&[b"pq-block0-tax", pool.as_ref()], &pid)
        );
    }

    #[test]
    fn pool_and_amm_pool_extension_fields_preserve_sizes() {
        let mut p = sample_pool();
        p.pad = [0u8; 10];
        assert_eq!(p.creator_fee_bps(), 0);
        assert!(!p.fee_sharing_active());
        assert_eq!(p.block0_extra_burn_bps(), 0);
        assert_eq!(p.block0_window_slots(), 0);

        p.set_creator_fee_bps(75);
        p.set_fee_sharing_active(true);
        p.set_block0_tax(2_500, 6);
        let mut buf = vec![0u8; POOL_SIZE];
        p.pack(&mut buf).unwrap();
        let unpacked = Pool::unpack(&buf).unwrap();
        assert_eq!(unpacked.creator_fee_bps(), 75);
        assert!(unpacked.fee_sharing_active());
        assert_eq!(unpacked.block0_extra_burn_bps(), 2_500);
        assert_eq!(unpacked.block0_window_slots(), 6);
        assert_eq!(&unpacked.pad[6..10], &[0u8; 4]);
        assert!(!unpacked.holder_rewards_active());
        assert!(!unpacked.fee_authority_locked());
        p.set_holder_rewards_active(true);
        p.set_fee_authority_locked(true);
        p.pack(&mut buf).unwrap();
        let unpacked2 = Pool::unpack(&buf).unwrap();
        assert!(unpacked2.holder_rewards_active());
        assert!(unpacked2.fee_authority_locked());
        assert_eq!(&unpacked2.pad[8..10], &[0u8; 2]);

        let mut ap = AmmPool {
            mint: Pubkey::new_from_array([1u8; 32]),
            creator: Pubkey::new_from_array([2u8; 32]),
            lp_mint: Pubkey::new_from_array([3u8; 32]),
            edge_vault: Pubkey::new_from_array([4u8; 32]),
            token_vault: Pubkey::new_from_array([5u8; 32]),
            pool_index: 0,
            lp_fee_bps: 20,
            protocol_fee_bps: 5,
            creator_fee_bps: 30,
            base_reserves: 1_000,
            quote_edge_reserves: 1_000,
            lp_supply: 1_000,
            volume_edge: 0,
            trade_count: 0,
            created_slot: 10,
            accrued_creator_fees: 0,
            accrued_protocol_fees: 0,
            is_graduated_locked: 0,
            decimals: 6,
            pool_bump: 255,
            lp_mint_bump: 254,
            edge_vault_bump: 253,
            token_vault_bump: 252,
            reserved: [0u8; 42],
        };
        ap.set_fee_sharing_active(true);
        ap.set_block0_tax(1_250, 4);
        let mut ap_buf = vec![0u8; AMM_POOL_SIZE];
        ap.pack(&mut ap_buf).unwrap();
        let ap_unpacked = AmmPool::unpack(&ap_buf).unwrap();
        assert!(ap_unpacked.fee_sharing_active());
        assert_eq!(ap_unpacked.block0_extra_burn_bps(), 1_250);
        assert_eq!(ap_unpacked.block0_window_slots(), 4);
        assert_eq!(&ap_unpacked.reserved[4..42], &[0u8; 38]);
    }

    #[test]
    fn user_volume_accumulator_and_item2_pdas() {
        assert_eq!(USER_VOLUME_SIZE, 80);
        let trader = Pubkey::new_from_array([33u8; 32]);
        let pool = Pubkey::new_from_array([44u8; 32]);
        let pid = Pubkey::new_from_array([9u8; 32]);
        let acc = UserVolumeAccumulator {
            trader,
            total_volume: 1_000_000_000_000,
            total_claimed: 250_000_000,
            claimable_lamports: 750_000_000,
            last_slot: 55_555,
            bump: 249,
            pad: [0u8; 7],
        };
        let mut buf = vec![0u8; USER_VOLUME_SIZE];
        acc.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], b"PQVOL001");
        assert_eq!(&buf[8..40], trader.as_ref());
        assert_eq!(&buf[40..48], &1_000_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[48..56], &250_000_000u64.to_le_bytes());
        assert_eq!(&buf[56..64], &750_000_000u64.to_le_bytes());
        assert_eq!(&buf[64..72], &55_555u64.to_le_bytes());
        assert_eq!(buf[72], 249);
        assert_eq!(UserVolumeAccumulator::unpack(&buf).unwrap(), acc);
        assert_eq!(
            UserVolumeAccumulator::unpack(&buf[..79]),
            Err(ProgramError::InvalidAccountData)
        );

        assert_eq!(
            holder_rewards_vault_pda(&pid, &pool),
            Pubkey::find_program_address(&[b"pq-holder-rewards", pool.as_ref()], &pid)
        );
        assert_eq!(
            user_volume_pda(&pid, &trader),
            Pubkey::find_program_address(&[b"pq-user-vol", trader.as_ref()], &pid)
        );
        assert_eq!(
            incentive_vault_pda(&pid, &trader),
            Pubkey::find_program_address(&[b"pq-incentive-vault", trader.as_ref()], &pid)
        );
    }
}

