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

pub const CONFIG_DISCRIMINATOR: [u8; 8] = *b"EDGAMM01";
pub const POOL_DISCRIMINATOR: [u8; 8] = *b"EDGPOL01";

pub const CONFIG_SIZE: usize = 146;
pub const POOL_SIZE: usize = 396;

pub const TOKEN_DECIMALS: u8 = 6;
/// Fixed supply: 1_000_000_000 tokens * 10^6 raw units.
pub const TOTAL_SUPPLY: u64 = 1_000_000_000_000_000;
/// Curve virtual token reserves at launch (real reserves + 73B virtual).
pub const INITIAL_VIRTUAL_TOKEN_RESERVES: u64 = 1_073_000_000_000_000;
pub const INITIAL_REAL_TOKEN_RESERVES: u64 = 1_000_000_000_000_000;

pub const MAX_TRADE_FEE_BPS: u16 = 500;
pub const MAX_BURN_SHARE_BPS: u16 = 10_000;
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
        name[..5].copy_from_slice(b"PQSOL");
        let mut symbol = [0u8; 10];
        symbol[..5].copy_from_slice(b"PQSOL");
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
            symbol_len: 5,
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
        assert_eq!(&buf[214..219], b"PQSOL");
        assert_eq!(&buf[219..246], &[0u8; 27]);
        assert_eq!(buf[246], 5);
        assert_eq!(&buf[247..252], b"PQSOL");
        assert_eq!(&buf[252..257], &[0u8; 5]);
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
}

