#![allow(unexpected_cfgs)]

//! `edge-amm`: Edgenet L1 native launchpad + constant-product AMM DEX.
//!
//! Instruction tags (see CONTRACT.md):
//!   0 InitMarketConfig [0, launch_fee:u64, trade_fee_bps:u16,
//!                       burn_share_bps:u16, graduation_edge:u64,
//!                       virtual_edge:u64]
//!   1 CreateMarket     [1, name_len:u8, name, symbol_len:u8, symbol,
//!                       uri_len:u8, uri, initial_buy_edge:u64,
//!                       min_tokens_out:u64]
//!   2 Buy              [2, edge_in:u64, min_tokens_out:u64]
//!   3 Sell             [3, tokens_in:u64, min_edge_out:u64]
//!   4 WithdrawTreasury [4, amount_lamports:u64]
//!   5 UpdateMarketConfig [5, launch_fee:u64, trade_fee_bps:u16,
//!                         burn_share_bps:u16, graduation_edge:u64,
//!                         virtual_edge:u64, paused:u8]
//!   6 RotateAuthority    [6, new_authority:32]
//!   7 CreateMarketPq     [7, salt:u64, name_len:u8, name, symbol_len:u8,
//!                         symbol, uri_len:u8, uri, initial_buy_edge:u64,
//!                         min_tokens_out:u64, creator_fee_bps:u16]
//!   8 CollectCreatorFee  [8]
//!   9 CreateAmmPool      [9, pool_index:u16, base_amount_in:u64,
//!                         quote_edge_in:u64, lp_fee_bps:u16]
//!  10 DepositLiquidity   [10, lp_tokens_out:u64, max_base_in:u64,
//!                         max_quote_edge_in:u64]
//!  11 WithdrawLiquidity  [11, lp_tokens_in:u64, min_base_out:u64,
//!                         min_quote_edge_out:u64]
//!  12 MultiHopSwap       [12, amount_in:u64, min_amount_out:u64]
//!  13 AmmSwap            [13, is_buy:u8, amount_in:u64, min_out:u64]
//!  14 SetCreatorFeeSharing [14, num_shares:u8 (1..=5), (recipient:32, share_bps:u16)*N]
//!  15 DistributeSharedCreatorFees [15]
//!  16 AccrueOrClaimCashback [16, mode:u8 (0=fund, 1=claim), amount_lamports:u64]
//!  17 ConfigureBlock0Tax [17, extra_burn_bps:u16 (0..=5000), window_slots:u8 (0..=10)]
//!  18 TransferFeeAuthority [18, new_authority:32]
//!  19 EnableHolderRewards [19]
//!  20 DistributeHolderRewards [20, num_holders:u8 (1..=8), (share_bps:u16)*N]
//!  21 InitOrSyncVolumeAccumulator [21, volume_delta:u64, reward_lamports:u64]
//!  22 ClaimVolumeIncentives [22]
//!
//! `BurnSink` has no withdraw path anywhere in this program: burned lamports are
//! permanently locked. `Treasury` is withdrawable only by `config.authority`.
//!
//! CreateMarket account 8 (`creator_ata`) convention:
//!   - `initial_buy_edge_lamports == 0`: any readonly/dummy account is ignored.
//!   - `initial_buy_edge_lamports > 0`: because the mint is created inside this
//!     instruction, clients pass a fresh keypair as `creator_ata`. It MUST
//!     co-sign the transaction (`is_signer`, writable); the program creates the
//!     165-byte token account and initializes it with owner = creator. An
//!     already-initialized token account for the same mint owned by creator is
//!     also accepted (unreachable for freshly created mints).

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_option::COption,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    system_program,
    sysvar::{Sysvar, SysvarId},
};
use spl_token::{
    instruction as token_ix,
    state::{Account as TokenAccount, Mint},
};

pub mod math;
pub mod state;

use math::{
    active_reserves, advance_graduation, amm_buy_quote, amm_deposit_quote, amm_sell_quote,
    amm_withdraw_quote, apply_buy, apply_config_launch, apply_config_trade, apply_sell,
    buy_quote, check_vault_credit_rent_safe, compute_block0_extra_burn, ensure_min_output,
    initial_lp_tokens, resolve_fee_authority_update, sell_quote, split_creator_fee,
    split_fee_shares, split_holder_rewards, split_share, vault_withdrawable_above_rent, BuyQuote,
    SellQuote,
};
use state::{
    amm_edge_vault_pda, amm_pool_pda, amm_token_vault_pda, block0_tax_pda, burn_sink_pda,
    cashback_pda, config_pda, creator_fee_pda, creator_vault_pda, edge_vault_pda, fee_sharing_pda,
    holder_rewards_vault_pda, incentive_vault_pda, lp_mint_pda, pool_creator_vault_pda, pool_pda,
    pq_creator_tok_pda, pq_mint_pda, token_vault_pda, treasury_pda, user_volume_pda, AmmPool,
    Block0TaxConfig, CreatorFeeConfig, FeeShare, FeeSharingConfig, MarketConfig, Pool,
    UserVolumeAccumulator, AMM_LP_DECIMALS, AMM_POOL_DISCRIMINATOR, AMM_POOL_SIZE,
    BLOCK0_CONFIG_GRACE_SLOTS, BLOCK0_TAX_SIZE, BPS_DENOMINATOR, CONFIG_SEED, CONFIG_SIZE,
    CREATOR_FEE_DISCRIMINATOR, CREATOR_FEE_SIZE, CREATOR_VAULT_SEED, EDGE_VAULT_SEED,
    FEE_SHARE_DISCRIMINATOR, FEE_SHARE_ENTRY_SIZE, FEE_SHARE_SIZE, INITIAL_REAL_TOKEN_RESERVES,
    INITIAL_VIRTUAL_TOKEN_RESERVES, MAX_BLOCK0_EXTRA_BURN_BPS, MAX_BLOCK0_WINDOW_SLOTS,
    MAX_BURN_SHARE_BPS, MAX_CREATOR_FEE_BPS, MAX_FEE_SHARES, MAX_HOLDER_REWARD_RECIPIENTS,
    MAX_LP_FEE_BPS, MAX_NAME_LEN, MAX_SYMBOL_LEN, MAX_TRADE_FEE_BPS, MAX_URI_LEN,
    POOL_CREATOR_VAULT_SEED, POOL_DISCRIMINATOR, POOL_SEED, POOL_SIZE, PQ_AMM_EDGE_VAULT_SEED,
    PQ_AMM_POOL_SEED, PQ_AMM_TOKEN_VAULT_SEED, PQ_BLOCK0_TAX_SEED, PQ_CASHBACK_SEED,
    PQ_CREATOR_FEE_SEED, PQ_CREATOR_TOK_SEED, PQ_FEE_SHARE_SEED, PQ_HOLDER_REWARDS_SEED,
    PQ_INCENTIVE_VAULT_SEED, PQ_LP_MINT_SEED, PQ_MINT_SEED, PQ_USER_VOL_SEED,
    PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS, TOKEN_DECIMALS, TOKEN_VAULT_SEED, TOTAL_SUPPLY,
    TREASURY_SEED, USER_VOLUME_SIZE,
};

pub const TAG_INIT_MARKET_CONFIG: u8 = 0;
pub const TAG_CREATE_MARKET: u8 = 1;
pub const TAG_BUY: u8 = 2;
pub const TAG_SELL: u8 = 3;
pub const TAG_WITHDRAW_TREASURY: u8 = 4;
pub const TAG_UPDATE_MARKET_CONFIG: u8 = 5;
pub const TAG_ROTATE_AUTHORITY: u8 = 6;
pub const TAG_CREATE_MARKET_PQ: u8 = 7;
pub const TAG_COLLECT_CREATOR_FEE: u8 = 8;
pub const TAG_CREATE_AMM_POOL: u8 = 9;
pub const TAG_DEPOSIT_LIQUIDITY: u8 = 10;
pub const TAG_WITHDRAW_LIQUIDITY: u8 = 11;
pub const TAG_MULTI_HOP_SWAP: u8 = 12;
pub const TAG_AMM_SWAP: u8 = 13;
pub const TAG_SET_CREATOR_FEE_SHARING: u8 = 14;
pub const TAG_DISTRIBUTE_SHARED_CREATOR_FEES: u8 = 15;
pub const TAG_ACCRUE_OR_CLAIM_CASHBACK: u8 = 16;
pub const TAG_CONFIGURE_BLOCK0_TAX: u8 = 17;
pub const TAG_TRANSFER_FEE_AUTHORITY: u8 = 18;
pub const TAG_ENABLE_HOLDER_REWARDS: u8 = 19;
pub const TAG_DISTRIBUTE_HOLDER_REWARDS: u8 = 20;
pub const TAG_INIT_OR_SYNC_VOLUME_ACCUMULATOR: u8 = 21;
pub const TAG_CLAIM_VOLUME_INCENTIVES: u8 = 22;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum EdgeAmmError {
    Unauthorized = 6100,
    BadPda = 6101,
    BadConfig = 6102,
    BadPool = 6103,
    BadMint = 6104,
    BadTokenAccount = 6105,
    AlreadyInitialized = 6106,
    Paused = 6107,
    InvalidInstruction = 6108,
    InvalidAmount = 6109,
    MathOverflow = 6110,
    InvalidConfig = 6111,
    Slippage = 6112,
    ZeroOutput = 6113,
    ExceedsReserves = 6114,
    InsufficientVault = 6115,
    InvalidMetadata = 6116,
    InvalidTokenProgram = 6117,
    InvalidVault = 6118,
    PoolLocked = 6119,
    InsufficientLiquidity = 6120,
    SameMintRoute = 6121,
    CreatorFeeExceeded = 6122,
    BadCreatorFeeConfig = 6123,
    BadFeeSharingConfig = 6124,
    DuplicateFeeRecipient = 6125,
    InvalidFeeShareBps = 6126,
    Block0WindowExpired = 6127,
    InvalidBlock0Tax = 6128,
    FeeAuthorityLocked = 6129,
    HolderRewardsNotEnabled = 6130,
    HolderRewardsAlreadyEnabled = 6131,
    BadVolumeAccumulator = 6132,
    DuplicateHolderRecipient = 6133,
}

impl From<EdgeAmmError> for ProgramError {
    fn from(e: EdgeAmmError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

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
        TAG_INIT_MARKET_CONFIG => init_market_config(program_id, accounts, rest),
        TAG_CREATE_MARKET => create_market(program_id, accounts, rest),
        TAG_BUY => buy(program_id, accounts, rest),
        TAG_SELL => sell(program_id, accounts, rest),
        TAG_WITHDRAW_TREASURY => withdraw_treasury(program_id, accounts, rest),
        TAG_UPDATE_MARKET_CONFIG => update_market_config(program_id, accounts, rest),
        TAG_ROTATE_AUTHORITY => rotate_authority(program_id, accounts, rest),
        TAG_CREATE_MARKET_PQ => create_market_pq(program_id, accounts, rest),
        TAG_COLLECT_CREATOR_FEE => collect_creator_fee(program_id, accounts, rest),
        TAG_CREATE_AMM_POOL => create_amm_pool(program_id, accounts, rest),
        TAG_DEPOSIT_LIQUIDITY => deposit_liquidity(program_id, accounts, rest),
        TAG_WITHDRAW_LIQUIDITY => withdraw_liquidity(program_id, accounts, rest),
        TAG_MULTI_HOP_SWAP => multi_hop_swap(program_id, accounts, rest),
        TAG_AMM_SWAP => amm_swap(program_id, accounts, rest),
        TAG_SET_CREATOR_FEE_SHARING => set_creator_fee_sharing(program_id, accounts, rest),
        TAG_DISTRIBUTE_SHARED_CREATOR_FEES => {
            distribute_shared_creator_fees(program_id, accounts, rest)
        }
        TAG_ACCRUE_OR_CLAIM_CASHBACK => accrue_or_claim_cashback(program_id, accounts, rest),
        TAG_CONFIGURE_BLOCK0_TAX => configure_block0_tax(program_id, accounts, rest),
        TAG_TRANSFER_FEE_AUTHORITY => transfer_fee_authority(program_id, accounts, rest),
        TAG_ENABLE_HOLDER_REWARDS => enable_holder_rewards(program_id, accounts, rest),
        TAG_DISTRIBUTE_HOLDER_REWARDS => distribute_holder_rewards(program_id, accounts, rest),
        TAG_INIT_OR_SYNC_VOLUME_ACCUMULATOR => {
            init_or_sync_volume_accumulator(program_id, accounts, rest)
        }
        TAG_CLAIM_VOLUME_INCENTIVES => claim_volume_incentives(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// instruction data parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InitMarketConfigArgs {
    pub launch_fee_lamports: u64,
    pub trade_fee_bps: u16,
    pub burn_share_bps: u16,
    pub graduation_edge_lamports: u64,
    pub virtual_edge_lamports: u64,
}

pub fn parse_init_market_config(d: &[u8]) -> Result<InitMarketConfigArgs, ProgramError> {
    if d.len() != 28 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(InitMarketConfigArgs {
        launch_fee_lamports: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        trade_fee_bps: u16::from_le_bytes(d[8..10].try_into().unwrap()),
        burn_share_bps: u16::from_le_bytes(d[10..12].try_into().unwrap()),
        graduation_edge_lamports: u64::from_le_bytes(d[12..20].try_into().unwrap()),
        virtual_edge_lamports: u64::from_le_bytes(d[20..28].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UpdateMarketConfigArgs {
    pub launch_fee_lamports: u64,
    pub trade_fee_bps: u16,
    pub burn_share_bps: u16,
    pub graduation_edge_lamports: u64,
    pub virtual_edge_lamports: u64,
    pub paused: u8,
}

pub fn parse_update_market_config(d: &[u8]) -> Result<UpdateMarketConfigArgs, ProgramError> {
    if d.len() != 29 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let paused = d[28];
    if paused > 1 {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    Ok(UpdateMarketConfigArgs {
        launch_fee_lamports: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        trade_fee_bps: u16::from_le_bytes(d[8..10].try_into().unwrap()),
        burn_share_bps: u16::from_le_bytes(d[10..12].try_into().unwrap()),
        graduation_edge_lamports: u64::from_le_bytes(d[12..20].try_into().unwrap()),
        virtual_edge_lamports: u64::from_le_bytes(d[20..28].try_into().unwrap()),
        paused,
    })
}

pub fn parse_rotate_authority(d: &[u8]) -> Result<Pubkey, ProgramError> {
    if d.len() != 32 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let pk = Pubkey::new_from_array(d[0..32].try_into().unwrap());
    if pk == Pubkey::default() {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    Ok(pk)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateMarketArgs {
    pub name: Vec<u8>,
    pub symbol: Vec<u8>,
    pub uri: Vec<u8>,
    pub initial_buy_edge_lamports: u64,
    pub min_tokens_out: u64,
}

fn parse_len_prefixed_utf8(
    d: &[u8],
    cursor: &mut usize,
    max_len: usize,
) -> Result<Vec<u8>, ProgramError> {
    if *cursor >= d.len() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let len = d[*cursor] as usize;
    *cursor += 1;
    if len > max_len {
        return Err(EdgeAmmError::InvalidMetadata.into());
    }
    let end = cursor.checked_add(len).ok_or(EdgeAmmError::InvalidInstruction)?;
    if end > d.len() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let bytes = &d[*cursor..end];
    if core::str::from_utf8(bytes).is_err() {
        return Err(EdgeAmmError::InvalidMetadata.into());
    }
    *cursor = end;
    Ok(bytes.to_vec())
}

pub fn parse_create_market(d: &[u8]) -> Result<CreateMarketArgs, ProgramError> {
    let mut cursor = 0usize;
    let name = parse_len_prefixed_utf8(d, &mut cursor, MAX_NAME_LEN)?;
    let symbol = parse_len_prefixed_utf8(d, &mut cursor, MAX_SYMBOL_LEN)?;
    let uri = parse_len_prefixed_utf8(d, &mut cursor, MAX_URI_LEN)?;
    if d.len() != cursor + 16 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(CreateMarketArgs {
        name,
        symbol,
        uri,
        initial_buy_edge_lamports: u64::from_le_bytes(d[cursor..cursor + 8].try_into().unwrap()),
        min_tokens_out: u64::from_le_bytes(d[cursor + 8..cursor + 16].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyArgs {
    pub edge_in_lamports: u64,
    pub min_tokens_out: u64,
}

pub fn parse_buy(d: &[u8]) -> Result<BuyArgs, ProgramError> {
    if d.len() != 16 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(BuyArgs {
        edge_in_lamports: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        min_tokens_out: u64::from_le_bytes(d[8..16].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SellArgs {
    pub tokens_in: u64,
    pub min_edge_out_lamports: u64,
}

pub fn parse_sell(d: &[u8]) -> Result<SellArgs, ProgramError> {
    if d.len() != 16 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(SellArgs {
        tokens_in: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        min_edge_out_lamports: u64::from_le_bytes(d[8..16].try_into().unwrap()),
    })
}

pub fn parse_withdraw_treasury(d: &[u8]) -> Result<u64, ProgramError> {
    if d.len() != 8 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(u64::from_le_bytes(d[0..8].try_into().unwrap()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateMarketPqArgs {
    pub salt: u64,
    pub name: Vec<u8>,
    pub symbol: Vec<u8>,
    pub uri: Vec<u8>,
    pub initial_buy_edge_lamports: u64,
    pub min_tokens_out: u64,
    pub creator_fee_bps: u16,
}

pub fn parse_create_market_pq(d: &[u8]) -> Result<CreateMarketPqArgs, ProgramError> {
    if d.len() < 8 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let salt = u64::from_le_bytes(d[0..8].try_into().unwrap());
    let mut cursor = 8usize;
    let name = parse_len_prefixed_utf8(d, &mut cursor, MAX_NAME_LEN)?;
    let symbol = parse_len_prefixed_utf8(d, &mut cursor, MAX_SYMBOL_LEN)?;
    let uri = parse_len_prefixed_utf8(d, &mut cursor, MAX_URI_LEN)?;
    if d.len() != cursor + 18 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let initial_buy_edge_lamports = u64::from_le_bytes(d[cursor..cursor + 8].try_into().unwrap());
    let min_tokens_out = u64::from_le_bytes(d[cursor + 8..cursor + 16].try_into().unwrap());
    let creator_fee_bps = u16::from_le_bytes(d[cursor + 16..cursor + 18].try_into().unwrap());
    if creator_fee_bps > MAX_CREATOR_FEE_BPS {
        return Err(EdgeAmmError::CreatorFeeExceeded.into());
    }
    Ok(CreateMarketPqArgs {
        salt,
        name,
        symbol,
        uri,
        initial_buy_edge_lamports,
        min_tokens_out,
        creator_fee_bps,
    })
}

pub fn parse_collect_creator_fee(d: &[u8]) -> Result<(), ProgramError> {
    if !d.is_empty() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreateAmmPoolArgs {
    pub pool_index: u16,
    pub base_amount_in: u64,
    pub quote_edge_in: u64,
    pub lp_fee_bps: u16,
}

pub fn parse_create_amm_pool(d: &[u8]) -> Result<CreateAmmPoolArgs, ProgramError> {
    if d.len() != 20 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let pool_index = u16::from_le_bytes(d[0..2].try_into().unwrap());
    let base_amount_in = u64::from_le_bytes(d[2..10].try_into().unwrap());
    let quote_edge_in = u64::from_le_bytes(d[10..18].try_into().unwrap());
    let lp_fee_bps = u16::from_le_bytes(d[18..20].try_into().unwrap());
    if lp_fee_bps > MAX_LP_FEE_BPS {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    if base_amount_in == 0 || quote_edge_in == 0 {
        return Err(EdgeAmmError::InvalidAmount.into());
    }
    Ok(CreateAmmPoolArgs {
        pool_index,
        base_amount_in,
        quote_edge_in,
        lp_fee_bps,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DepositLiquidityArgs {
    pub lp_tokens_out: u64,
    pub max_base_in: u64,
    pub max_quote_edge_in: u64,
}

pub fn parse_deposit_liquidity(d: &[u8]) -> Result<DepositLiquidityArgs, ProgramError> {
    if d.len() != 24 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(DepositLiquidityArgs {
        lp_tokens_out: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        max_base_in: u64::from_le_bytes(d[8..16].try_into().unwrap()),
        max_quote_edge_in: u64::from_le_bytes(d[16..24].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WithdrawLiquidityArgs {
    pub lp_tokens_in: u64,
    pub min_base_out: u64,
    pub min_quote_edge_out: u64,
}

pub fn parse_withdraw_liquidity(d: &[u8]) -> Result<WithdrawLiquidityArgs, ProgramError> {
    if d.len() != 24 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(WithdrawLiquidityArgs {
        lp_tokens_in: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        min_base_out: u64::from_le_bytes(d[8..16].try_into().unwrap()),
        min_quote_edge_out: u64::from_le_bytes(d[16..24].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MultiHopSwapArgs {
    pub amount_in: u64,
    pub min_amount_out: u64,
}

pub fn parse_multi_hop_swap(d: &[u8]) -> Result<MultiHopSwapArgs, ProgramError> {
    if d.len() != 16 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let amount_in = u64::from_le_bytes(d[0..8].try_into().unwrap());
    let min_amount_out = u64::from_le_bytes(d[8..16].try_into().unwrap());
    if amount_in == 0 || min_amount_out == 0 {
        return Err(EdgeAmmError::InvalidAmount.into());
    }
    Ok(MultiHopSwapArgs {
        amount_in,
        min_amount_out,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmmSwapArgs {
    pub is_buy: bool,
    pub amount_in: u64,
    pub min_out: u64,
}

pub fn parse_amm_swap(d: &[u8]) -> Result<AmmSwapArgs, ProgramError> {
    if d.len() != 17 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let dir = d[0];
    if dir > 1 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let amount_in = u64::from_le_bytes(d[1..9].try_into().unwrap());
    let min_out = u64::from_le_bytes(d[9..17].try_into().unwrap());
    if amount_in == 0 {
        return Err(EdgeAmmError::InvalidAmount.into());
    }
    Ok(AmmSwapArgs {
        is_buy: dir == 1,
        amount_in,
        min_out,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SetCreatorFeeSharingArgs {
    pub num_shares: u8,
    pub shares: [FeeShare; MAX_FEE_SHARES],
}

pub fn parse_set_creator_fee_sharing(
    d: &[u8],
) -> Result<SetCreatorFeeSharingArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let num_shares = d[0] as usize;
    if num_shares == 0 || num_shares > MAX_FEE_SHARES {
        return Err(EdgeAmmError::BadFeeSharingConfig.into());
    }
    let expected_len = 1 + num_shares * FEE_SHARE_ENTRY_SIZE;
    if d.len() != expected_len {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let mut shares = [FeeShare::default(); MAX_FEE_SHARES];
    let mut sum_bps: u32 = 0;
    for i in 0..num_shares {
        let off = 1 + i * FEE_SHARE_ENTRY_SIZE;
        let recipient = Pubkey::new_from_array(d[off..off + 32].try_into().unwrap());
        if recipient == Pubkey::default() {
            return Err(EdgeAmmError::BadFeeSharingConfig.into());
        }
        for prev in &shares[..i] {
            if prev.recipient == recipient {
                return Err(EdgeAmmError::DuplicateFeeRecipient.into());
            }
        }
        let share_bps = u16::from_le_bytes(d[off + 32..off + 34].try_into().unwrap());
        sum_bps = sum_bps
            .checked_add(share_bps as u32)
            .ok_or(EdgeAmmError::MathOverflow)?;
        shares[i] = FeeShare {
            recipient,
            share_bps,
        };
    }
    if sum_bps != BPS_DENOMINATOR as u32 {
        return Err(EdgeAmmError::InvalidFeeShareBps.into());
    }
    Ok(SetCreatorFeeSharingArgs {
        num_shares: num_shares as u8,
        shares,
    })
}

pub fn parse_distribute_shared_creator_fees(d: &[u8]) -> Result<(), ProgramError> {
    if !d.is_empty() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccrueOrClaimCashbackArgs {
    pub mode: u8, // 0 = fund/accrue, 1 = claim
    pub amount_lamports: u64,
}

pub fn parse_accrue_or_claim_cashback(
    d: &[u8],
) -> Result<AccrueOrClaimCashbackArgs, ProgramError> {
    if d.len() != 9 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let mode = d[0];
    if mode > 1 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let amount_lamports = u64::from_le_bytes(d[1..9].try_into().unwrap());
    if mode == 0 && amount_lamports == 0 {
        return Err(EdgeAmmError::InvalidAmount.into());
    }
    Ok(AccrueOrClaimCashbackArgs {
        mode,
        amount_lamports,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConfigureBlock0TaxArgs {
    pub extra_burn_bps: u16,
    pub window_slots: u8,
}

pub fn parse_configure_block0_tax(d: &[u8]) -> Result<ConfigureBlock0TaxArgs, ProgramError> {
    if d.len() != 3 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let extra_burn_bps = u16::from_le_bytes(d[0..2].try_into().unwrap());
    let window_slots = d[2];
    if extra_burn_bps > MAX_BLOCK0_EXTRA_BURN_BPS || window_slots > MAX_BLOCK0_WINDOW_SLOTS {
        return Err(EdgeAmmError::InvalidBlock0Tax.into());
    }
    Ok(ConfigureBlock0TaxArgs {
        extra_burn_bps,
        window_slots,
    })
}

pub fn parse_transfer_fee_authority(d: &[u8]) -> Result<Pubkey, ProgramError> {
    if d.len() != 32 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(Pubkey::new_from_array(d[0..32].try_into().unwrap()))
}

pub fn parse_empty_args(d: &[u8]) -> Result<(), ProgramError> {
    if !d.is_empty() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DistributeHolderRewardsArgs {
    pub share_bps: Vec<u16>,
}

pub fn parse_distribute_holder_rewards(
    d: &[u8],
) -> Result<DistributeHolderRewardsArgs, ProgramError> {
    if d.is_empty() {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let num_holders = d[0] as usize;
    if num_holders == 0 || num_holders > MAX_HOLDER_REWARD_RECIPIENTS {
        return Err(EdgeAmmError::InvalidFeeShareBps.into());
    }
    if d.len() != 1 + num_holders * 2 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    let mut share_bps = Vec::with_capacity(num_holders);
    let mut sum: u32 = 0;
    for i in 0..num_holders {
        let off = 1 + i * 2;
        let bps = u16::from_le_bytes(d[off..off + 2].try_into().unwrap());
        sum = sum
            .checked_add(bps as u32)
            .ok_or(EdgeAmmError::MathOverflow)?;
        share_bps.push(bps);
    }
    if sum != BPS_DENOMINATOR as u32 {
        return Err(EdgeAmmError::InvalidFeeShareBps.into());
    }
    Ok(DistributeHolderRewardsArgs { share_bps })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InitOrSyncVolumeArgs {
    pub volume_delta: u64,
    pub reward_lamports: u64,
}

pub fn parse_init_or_sync_volume(d: &[u8]) -> Result<InitOrSyncVolumeArgs, ProgramError> {
    if d.len() != 16 {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }
    Ok(InitOrSyncVolumeArgs {
        volume_delta: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        reward_lamports: u64::from_le_bytes(d[8..16].try_into().unwrap()),
    })
}

// ---------------------------------------------------------------------------
// pure validation helpers
// ---------------------------------------------------------------------------

pub fn validate_config_params(
    trade_fee_bps: u16,
    burn_share_bps: u16,
    graduation_edge_lamports: u64,
    virtual_edge_lamports: u64,
) -> Result<(), EdgeAmmError> {
    if trade_fee_bps > MAX_TRADE_FEE_BPS {
        return Err(EdgeAmmError::InvalidConfig);
    }
    if burn_share_bps > MAX_BURN_SHARE_BPS {
        return Err(EdgeAmmError::InvalidConfig);
    }
    if graduation_edge_lamports == 0 || virtual_edge_lamports == 0 {
        return Err(EdgeAmmError::InvalidConfig);
    }
    Ok(())
}

pub fn ensure_not_paused(config: &MarketConfig) -> Result<(), EdgeAmmError> {
    if config.paused != 0 {
        return Err(EdgeAmmError::Paused);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// account / CPI helpers
// ---------------------------------------------------------------------------

fn account<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    i: usize,
) -> Result<&'a AccountInfo<'info>, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(())
}

fn check_token_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &spl_token::ID {
        return Err(EdgeAmmError::InvalidTokenProgram.into());
    }
    Ok(())
}

fn require_fresh_system_account(ai: &AccountInfo) -> ProgramResult {
    if ai.owner != &system_program::ID || !ai.data_is_empty() || ai.lamports() != 0 {
        return Err(EdgeAmmError::AlreadyInitialized.into());
    }
    Ok(())
}

fn check_system_pda(ai: &AccountInfo, expected: &Pubkey, stored_bump: u8, needed_bump: u8) -> ProgramResult {
    if ai.key != expected || stored_bump != needed_bump {
        return Err(EdgeAmmError::BadPda.into());
    }
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(())
}

fn load_config(program_id: &Pubkey, ai: &AccountInfo) -> Result<MarketConfig, ProgramError> {
    let (expected, bump) = config_pda(program_id);
    if ai.key != &expected {
        return Err(EdgeAmmError::BadPda.into());
    }
    if ai.owner != program_id {
        return Err(EdgeAmmError::BadConfig.into());
    }
    let config = MarketConfig::unpack(&ai.data.borrow())?;
    if config.config_bump != bump {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(config)
}

fn write_config(ai: &AccountInfo, config: &MarketConfig) -> ProgramResult {
    config.pack(&mut ai.data.borrow_mut())
}

fn load_pool(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    mint: &Pubkey,
) -> Result<Pool, ProgramError> {
    let (expected, bump) = pool_pda(program_id, mint);
    if pool_ai.key != &expected {
        return Err(EdgeAmmError::BadPda.into());
    }
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }
    let pool = Pool::unpack(&pool_ai.data.borrow())?;
    if pool.pool_bump != bump || pool.mint != *mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(pool)
}

fn write_pool(pool_ai: &AccountInfo, pool: &Pool) -> ProgramResult {
    pool.pack(&mut pool_ai.data.borrow_mut())
}

fn validate_mint_state(mint: &Mint, pool_total_supply: u64) -> ProgramResult {
    if mint.decimals != TOKEN_DECIMALS
        || mint.mint_authority != COption::None
        || mint.supply > TOTAL_SUPPLY
        || pool_total_supply != TOTAL_SUPPLY
    {
        return Err(EdgeAmmError::BadMint.into());
    }
    Ok(())
}

fn check_mint_account(mint_ai: &AccountInfo, pool: &Pool) -> ProgramResult {
    if mint_ai.key != &pool.mint || mint_ai.owner != &spl_token::ID {
        return Err(EdgeAmmError::BadMint.into());
    }
    let mint = Mint::unpack_from_slice(&mint_ai.data.borrow())
        .map_err(|_| EdgeAmmError::BadMint)?;
    validate_mint_state(&mint, pool.total_supply)
}

fn check_token_account(
    ai: &AccountInfo,
    mint: &Pubkey,
    owner: &Pubkey,
) -> Result<TokenAccount, ProgramError> {
    if ai.owner != &spl_token::ID {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }
    let acct = TokenAccount::unpack_from_slice(&ai.data.borrow())
        .map_err(|_| EdgeAmmError::BadTokenAccount)?;
    if acct.mint != *mint || acct.owner != *owner {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }
    Ok(acct)
}

fn check_burn_treasury(
    program_id: &Pubkey,
    config: &MarketConfig,
    burn_sink_ai: &AccountInfo,
    treasury_ai: &AccountInfo,
) -> ProgramResult {
    let (burn_key, burn_bump) = burn_sink_pda(program_id);
    check_system_pda(burn_sink_ai, &burn_key, config.burn_bump, burn_bump)?;
    let (treasury_key, treasury_bump) = treasury_pda(program_id);
    check_system_pda(
        treasury_ai,
        &treasury_key,
        config.treasury_bump,
        treasury_bump,
    )?;
    Ok(())
}

fn create_account_signed<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    owner: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    let lamports = Rent::get()?.minimum_balance(space);
    let ix = system_instruction::create_account(
        payer.key,
        target.key,
        lamports,
        space as u64,
        owner,
    );
    invoke_signed(
        &ix,
        &[payer.clone(), target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

/// Dust-safe PDA creation: top up any pre-funded dust lamports to rent-exempt
/// minimum, then `allocate` and `assign` via `invoke_signed`. Tolerates a third
/// party pre-funding a PDA with 1 lamport.
fn create_program_account_signed<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    owner: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if target.owner != &system_program::ID || !target.data_is_empty() {
        return Err(EdgeAmmError::AlreadyInitialized.into());
    }
    let rent_min = Rent::get()?.minimum_balance(space);
    let current = target.lamports();
    if current < rent_min {
        system_transfer(payer, target, system_program_ai, rent_min - current, None)?;
    }
    let allocate_ix = system_instruction::allocate(target.key, space as u64);
    invoke_signed(
        &allocate_ix,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    let assign_ix = system_instruction::assign(target.key, owner);
    invoke_signed(
        &assign_ix,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )
}

fn load_optional_creator_fee<'a, 'info>(
    program_id: &Pubkey,
    accounts: &'a [AccountInfo<'info>],
    start_idx: usize,
    pool_ai: &AccountInfo<'info>,
    pool: &Pool,
) -> Result<Option<(&'a AccountInfo<'info>, &'a AccountInfo<'info>, CreatorFeeConfig)>, ProgramError>
{
    let required_bps = pool.creator_fee_bps();
    let holder_rewards = pool.holder_rewards_active();
    let fee_sharing = pool.fee_sharing_active();
    if accounts.len() <= start_idx {
        if required_bps > 0 {
            return Err(EdgeAmmError::BadCreatorFeeConfig.into());
        }
        return Ok(None);
    }
    let cf_ai = account(accounts, start_idx)?;
    let cv_ai = account(accounts, start_idx + 1)?;
    let (expected_cf, cf_bump) = creator_fee_pda(program_id, pool_ai.key);
    if cf_ai.key != &expected_cf || cf_ai.owner != program_id {
        return Err(EdgeAmmError::BadCreatorFeeConfig.into());
    }
    let cf = CreatorFeeConfig::unpack(&cf_ai.data.borrow())
        .map_err(|_| EdgeAmmError::BadCreatorFeeConfig)?;
    if cf.bump != cf_bump || cf.creator_fee_bps > MAX_CREATOR_FEE_BPS {
        return Err(EdgeAmmError::BadCreatorFeeConfig.into());
    }
    if !holder_rewards && !fee_sharing && cf.creator != pool.creator {
        return Err(EdgeAmmError::BadCreatorFeeConfig.into());
    }
    if required_bps > 0 && cf.creator_fee_bps != required_bps {
        return Err(EdgeAmmError::BadCreatorFeeConfig.into());
    }
    // Routing precedence: holder_rewards_vault > pool_creator_vault > creator_vault.
    let (expected_cv, cv_bump) = if holder_rewards {
        holder_rewards_vault_pda(program_id, pool_ai.key)
    } else if fee_sharing {
        pool_creator_vault_pda(program_id, pool_ai.key)
    } else {
        creator_vault_pda(program_id, &cf.creator)
    };
    if cv_ai.key != &expected_cv
        || (!holder_rewards && !fee_sharing && cf.vault_bump != cv_bump)
        || cv_ai.owner != &system_program::ID
        || !cv_ai.data_is_empty()
    {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(Some((cf_ai, cv_ai, cf)))
}

fn load_amm_pool(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    mint: &Pubkey,
) -> Result<AmmPool, ProgramError> {
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }
    let pool = AmmPool::unpack(&pool_ai.data.borrow())?;
    let (expected, bump) = amm_pool_pda(program_id, mint, pool.pool_index);
    if pool_ai.key != &expected || pool.pool_bump != bump || pool.mint != *mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    Ok(pool)
}

fn write_amm_pool(pool_ai: &AccountInfo, pool: &AmmPool) -> ProgramResult {
    pool.pack(&mut pool_ai.data.borrow_mut())
}

fn validate_amm_vaults(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    pool: &AmmPool,
    edge_vault_ai: &AccountInfo,
    token_vault_ai: &AccountInfo,
) -> ProgramResult {
    let (expected_edge, edge_bump) = amm_edge_vault_pda(program_id, pool_ai.key);
    if edge_vault_ai.key != &expected_edge
        || pool.edge_vault != *edge_vault_ai.key
        || pool.edge_vault_bump != edge_bump
    {
        return Err(EdgeAmmError::BadPda.into());
    }
    if edge_vault_ai.owner != &system_program::ID || !edge_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }
    let (expected_token, token_bump) = amm_token_vault_pda(program_id, pool_ai.key);
    if token_vault_ai.key != &expected_token
        || pool.token_vault != *token_vault_ai.key
        || pool.token_vault_bump != token_bump
    {
        return Err(EdgeAmmError::BadPda.into());
    }
    check_token_account(token_vault_ai, &pool.mint, pool_ai.key)?;
    Ok(())
}

fn system_transfer<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: Option<&[&[u8]]>,
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(from.key, to.key, amount);
    let infos = [from.clone(), to.clone(), system_program_ai.clone()];
    match signer_seeds {
        Some(seeds) => invoke_signed(&ix, &infos, &[seeds]),
        None => invoke(&ix, &infos),
    }
}

fn spl_transfer<'a>(
    source: &AccountInfo<'a>,
    destination: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: Option<&[&[u8]]>,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let ix = token_ix::transfer(
        token_program_ai.key,
        source.key,
        destination.key,
        authority.key,
        &[],
        amount,
    )?;
    let infos = [
        source.clone(),
        destination.clone(),
        authority.clone(),
        token_program_ai.clone(),
    ];
    match signer_seeds {
        Some(seeds) => invoke_signed(&ix, &infos, &[seeds]),
        None => invoke(&ix, &infos),
    }
}

fn validate_pool_vaults(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    pool: &Pool,
    mint: &Pubkey,
    edge_vault_ai: &AccountInfo,
    token_vault_ai: &AccountInfo,
) -> ProgramResult {
    let (expected_edge, edge_bump) = edge_vault_pda(program_id, mint);
    if edge_vault_ai.key != &expected_edge
        || pool.edge_vault != *edge_vault_ai.key
        || pool.edge_vault_bump != edge_bump
    {
        return Err(EdgeAmmError::BadPda.into());
    }
    if edge_vault_ai.owner != &system_program::ID || !edge_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }
    let (expected_token, token_bump) = token_vault_pda(program_id, mint);
    if token_vault_ai.key != &expected_token
        || pool.token_vault != *token_vault_ai.key
        || pool.token_vault_bump != token_bump
    {
        return Err(EdgeAmmError::BadPda.into());
    }
    check_token_account(token_vault_ai, mint, pool_ai.key)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// shared buy / sell execution (mutates in-memory pool & config, performs CPIs)
// ---------------------------------------------------------------------------

fn execute_buy_inner<'a>(
    mint: &Pubkey,
    pool_bump: u8,
    buyer: &AccountInfo<'a>,
    pool_ai: &AccountInfo<'a>,
    config: &mut MarketConfig,
    burn_sink_ai: &AccountInfo<'a>,
    treasury_ai: &AccountInfo<'a>,
    edge_vault_ai: &AccountInfo<'a>,
    token_vault_ai: &AccountInfo<'a>,
    buyer_token_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    pool: &mut Pool,
    edge_in: u64,
    min_tokens_out: u64,
) -> Result<(BuyQuote, bool), ProgramError> {
    let (e_res, t_res) = active_reserves(pool);
    let quote = buy_quote(
        edge_in,
        config.trade_fee_bps,
        config.burn_share_bps,
        e_res,
        t_res,
        pool.real_token_reserves,
    )?;
    ensure_min_output(quote.tokens_out, min_tokens_out)?;

    // Fee split: burn share to BurnSink, remainder to Treasury, net to EdgeVault.
    system_transfer(buyer, burn_sink_ai, system_program_ai, quote.burn_fee, None)?;
    system_transfer(
        buyer,
        treasury_ai,
        system_program_ai,
        quote.treasury_fee,
        None,
    )?;
    system_transfer(
        buyer,
        edge_vault_ai,
        system_program_ai,
        quote.net_edge,
        None,
    )?;

    let mint_bytes = mint.to_bytes();
    let pool_seeds: &[&[u8]] = &[POOL_SEED, &mint_bytes, &[pool_bump]];
    spl_transfer(
        token_vault_ai,
        buyer_token_ai,
        pool_ai,
        token_program_ai,
        quote.tokens_out,
        Some(pool_seeds),
    )?;

    apply_buy(pool, quote.net_edge, quote.tokens_out, edge_in)?;
    apply_config_trade(config, edge_in, quote.fee, quote.burn_fee)?;
    let slot = Clock::get()?.slot;
    let graduated_now = advance_graduation(pool, config.graduation_edge_lamports, slot);
    Ok((quote, graduated_now))
}

fn execute_sell_inner<'a>(
    mint: &Pubkey,
    edge_vault_bump: u8,
    seller: &AccountInfo<'a>,
    config: &mut MarketConfig,
    burn_sink_ai: &AccountInfo<'a>,
    treasury_ai: &AccountInfo<'a>,
    edge_vault_ai: &AccountInfo<'a>,
    token_vault_ai: &AccountInfo<'a>,
    seller_token_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    pool: &mut Pool,
    tokens_in: u64,
    min_edge_out: u64,
) -> Result<SellQuote, ProgramError> {
    let (e_res, t_res) = active_reserves(pool);
    let quote = sell_quote(
        tokens_in,
        config.trade_fee_bps,
        config.burn_share_bps,
        e_res,
        t_res,
        pool.real_edge_reserves,
    )?;
    ensure_min_output(quote.net_edge_out, min_edge_out)?;
    let rent_min = Rent::get()?.minimum_balance(0);
    if vault_withdrawable_above_rent(edge_vault_ai.lamports(), rent_min) < quote.gross_edge_out {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    // Pull tokens from seller into the pool token vault.
    spl_transfer(
        seller_token_ai,
        token_vault_ai,
        seller,
        token_program_ai,
        tokens_in,
        None,
    )?;

    // Pay out native EDGE from the EdgeVault PDA.
    let mint_bytes = mint.to_bytes();
    let edge_seeds: &[&[u8]] = &[EDGE_VAULT_SEED, &mint_bytes, &[edge_vault_bump]];
    system_transfer(
        edge_vault_ai,
        burn_sink_ai,
        system_program_ai,
        quote.burn_fee,
        Some(edge_seeds),
    )?;
    system_transfer(
        edge_vault_ai,
        treasury_ai,
        system_program_ai,
        quote.treasury_fee,
        Some(edge_seeds),
    )?;
    system_transfer(
        edge_vault_ai,
        seller,
        system_program_ai,
        quote.net_edge_out,
        Some(edge_seeds),
    )?;

    apply_sell(pool, quote.gross_edge_out, tokens_in)?;
    apply_config_trade(config, quote.gross_edge_out, quote.fee, quote.burn_fee)?;
    Ok(quote)
}

// ---------------------------------------------------------------------------
// 0 - InitMarketConfig
// ---------------------------------------------------------------------------

fn init_market_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_init_market_config(rest)?;
    validate_config_params(
        args.trade_fee_bps,
        args.burn_share_bps,
        args.graduation_edge_lamports,
        args.virtual_edge_lamports,
    )?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let (config_key, config_bump) = config_pda(program_id);
    if config_ai.key != &config_key {
        return Err(EdgeAmmError::BadPda.into());
    }
    require_fresh_system_account(config_ai)?;

    let (burn_key, burn_bump) = burn_sink_pda(program_id);
    check_system_pda(burn_sink_ai, &burn_key, burn_bump, burn_bump)?;
    let (treasury_key, treasury_bump) = treasury_pda(program_id);
    check_system_pda(treasury_ai, &treasury_key, treasury_bump, treasury_bump)?;

    create_account_signed(
        authority,
        config_ai,
        system_program_ai,
        program_id,
        CONFIG_SIZE,
        &[CONFIG_SEED, &[config_bump]],
    )?;

    let config = MarketConfig {
        authority: *authority.key,
        launch_fee_lamports: args.launch_fee_lamports,
        trade_fee_bps: args.trade_fee_bps,
        burn_share_bps: args.burn_share_bps,
        graduation_edge_lamports: args.graduation_edge_lamports,
        virtual_edge_lamports: args.virtual_edge_lamports,
        total_markets: 0,
        total_volume_edge: 0,
        total_fees_collected: 0,
        total_fees_burned: 0,
        reserved: [0u8; 32],
        total_trades: 0,
        paused: 0,
        config_bump,
        burn_bump,
        treasury_bump,
        pad: [0u8; 2],
    };
    write_config(config_ai, &config)
}

// ---------------------------------------------------------------------------
// 1 - CreateMarket
// ---------------------------------------------------------------------------

fn create_market(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_create_market(rest)?;

    let creator = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_ai = account(accounts, 4)?;
    let pool_ai = account(accounts, 5)?;
    let edge_vault_ai = account(accounts, 6)?;
    let token_vault_ai = account(accounts, 7)?;
    let creator_ata = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;
    let rent_ai = account(accounts, 11)?;

    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if !mint_ai.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;
    if !Rent::check_id(rent_ai.key) {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    let mint_key = *mint_ai.key;
    require_fresh_system_account(mint_ai)?;
    require_fresh_system_account(pool_ai)?;
    require_fresh_system_account(token_vault_ai)?;
    if edge_vault_ai.owner != &system_program::ID || !edge_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    let (expected_pool, pool_bump) = pool_pda(program_id, &mint_key);
    if pool_ai.key != &expected_pool {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_edge_vault, edge_vault_bump) = edge_vault_pda(program_id, &mint_key);
    if edge_vault_ai.key != &expected_edge_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_token_vault, token_vault_bump) = token_vault_pda(program_id, &mint_key);
    if token_vault_ai.key != &expected_token_vault {
        return Err(EdgeAmmError::BadPda.into());
    }

    let mut creator_ata_needs_creation = false;
    if args.initial_buy_edge_lamports > 0 {
        if creator_ata.owner == &spl_token::ID {
            check_token_account(creator_ata, &mint_key, creator.key)?;
        } else {
            if !creator_ata.is_signer {
                return Err(EdgeAmmError::Unauthorized.into());
            }
            require_fresh_system_account(creator_ata)?;
            creator_ata_needs_creation = true;
        }
        if creator_ata.key == token_vault_ai.key {
            return Err(EdgeAmmError::BadTokenAccount.into());
        }
    }

    let mint_bytes = mint_key.to_bytes();
    let pool_seeds: &[&[u8]] = &[POOL_SEED, &mint_bytes, &[pool_bump]];

    // Pool PDA first so it can act as mint authority and token-vault owner.
    create_account_signed(
        creator,
        pool_ai,
        system_program_ai,
        program_id,
        POOL_SIZE,
        pool_seeds,
    )?;

    // Fresh SPL mint, owned by the token program, signed by the mint keypair.
    let mint_space = Mint::LEN;
    let mint_lamports = Rent::get()?.minimum_balance(mint_space);
    let create_mint_ix = system_instruction::create_account(
        creator.key,
        mint_ai.key,
        mint_lamports,
        mint_space as u64,
        token_program_ai.key,
    );
    invoke(
        &create_mint_ix,
        &[
            creator.clone(),
            mint_ai.clone(),
            system_program_ai.clone(),
        ],
    )?;

    let init_mint_ix = token_ix::initialize_mint(
        token_program_ai.key,
        mint_ai.key,
        pool_ai.key,
        None,
        TOKEN_DECIMALS,
    )?;
    invoke(
        &init_mint_ix,
        &[mint_ai.clone(), rent_ai.clone(), token_program_ai.clone()],
    )?;

    // Token vault PDA: SPL token account owned by the Pool PDA.
    let token_space = TokenAccount::LEN;
    create_account_signed(
        creator,
        token_vault_ai,
        system_program_ai,
        token_program_ai.key,
        token_space,
        &[TOKEN_VAULT_SEED, &mint_bytes, &[token_vault_bump]],
    )?;
    let init_acct_ix = token_ix::initialize_account(
        token_program_ai.key,
        token_vault_ai.key,
        mint_ai.key,
        pool_ai.key,
    )?;
    invoke(
        &init_acct_ix,
        &[
            token_vault_ai.clone(),
            mint_ai.clone(),
            pool_ai.clone(),
            rent_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    // Mint fixed 1B supply (6 decimals) into the vault, then revoke authority.
    let mint_to_ix = token_ix::mint_to(
        token_program_ai.key,
        mint_ai.key,
        token_vault_ai.key,
        pool_ai.key,
        &[],
        TOTAL_SUPPLY,
    )?;
    invoke_signed(
        &mint_to_ix,
        &[
            mint_ai.clone(),
            token_vault_ai.clone(),
            pool_ai.clone(),
            token_program_ai.clone(),
        ],
        &[pool_seeds],
    )?;

    let revoke_ix = token_ix::set_authority(
        token_program_ai.key,
        mint_ai.key,
        None,
        token_ix::AuthorityType::MintTokens,
        pool_ai.key,
        &[],
    )?;
    invoke_signed(
        &revoke_ix,
        &[
            mint_ai.clone(),
            pool_ai.clone(),
            token_program_ai.clone(),
        ],
        &[pool_seeds],
    )?;

    // Seed 0-byte system edge vault with rent-exempt minimum so it can never be
    // left with sub-rent-exempt dust (1..rent_min-1) on subsequent sells/swaps.
    let vault_rent_min = Rent::get()?.minimum_balance(0);
    let edge_vault_topup = vault_rent_min.saturating_sub(edge_vault_ai.lamports());
    if edge_vault_topup > 0 {
        system_transfer(
            creator,
            edge_vault_ai,
            system_program_ai,
            edge_vault_topup,
            None,
        )?;
    }

    // Launch fee split: burn share -> BurnSink, remainder -> Treasury.
    let (launch_burn, launch_treasury) =
        split_share(config.launch_fee_lamports, config.burn_share_bps)?;
    system_transfer(
        creator,
        burn_sink_ai,
        system_program_ai,
        launch_burn,
        None,
    )?;
    system_transfer(
        creator,
        treasury_ai,
        system_program_ai,
        launch_treasury,
        None,
    )?;
    let launch_fee = config.launch_fee_lamports;
    apply_config_launch(&mut config, launch_fee, launch_burn)?;

    let clock = Clock::get()?;
    let mut name_arr = [0u8; 32];
    name_arr[..args.name.len()].copy_from_slice(&args.name);
    let mut symbol_arr = [0u8; 10];
    symbol_arr[..args.symbol.len()].copy_from_slice(&args.symbol);
    let mut uri_arr = [0u8; 128];
    uri_arr[..args.uri.len()].copy_from_slice(&args.uri);

    let mut pool = Pool {
        mint: mint_key,
        creator: *creator.key,
        token_vault: *token_vault_ai.key,
        edge_vault: *edge_vault_ai.key,
        virtual_edge_reserves: config.virtual_edge_lamports,
        virtual_token_reserves: INITIAL_VIRTUAL_TOKEN_RESERVES,
        real_edge_reserves: 0,
        real_token_reserves: INITIAL_REAL_TOKEN_RESERVES,
        total_supply: TOTAL_SUPPLY,
        created_slot: clock.slot,
        graduated_slot: 0,
        volume_edge: 0,
        trade_count: 0,
        graduated: 0,
        decimals: TOKEN_DECIMALS,
        pool_bump,
        edge_vault_bump,
        token_vault_bump,
        name_len: args.name.len() as u8,
        name: name_arr,
        symbol_len: args.symbol.len() as u8,
        symbol: symbol_arr,
        uri_len: args.uri.len() as u8,
        uri: uri_arr,
        pad: [0u8; 10],
    };

    // Fresh creator token account for the initial buy: the creator_ata keypair
    // co-signs, creator pays rent, and the account is owned by creator.
    if creator_ata_needs_creation {
        let creator_token_lamports = Rent::get()?.minimum_balance(TokenAccount::LEN);
        let create_ata_ix = system_instruction::create_account(
            creator.key,
            creator_ata.key,
            creator_token_lamports,
            TokenAccount::LEN as u64,
            token_program_ai.key,
        );
        invoke(
            &create_ata_ix,
            &[
                creator.clone(),
                creator_ata.clone(),
                system_program_ai.clone(),
            ],
        )?;
        let init_ata_ix = token_ix::initialize_account(
            token_program_ai.key,
            creator_ata.key,
            mint_ai.key,
            creator.key,
        )?;
        invoke(
            &init_ata_ix,
            &[
                creator_ata.clone(),
                mint_ai.clone(),
                creator.clone(),
                rent_ai.clone(),
                token_program_ai.clone(),
            ],
        )?;
    }

    let mut graduated_now = false;
    if args.initial_buy_edge_lamports > 0 {
        let (_quote, did_graduate) = execute_buy_inner(
            &mint_key,
            pool_bump,
            creator,
            pool_ai,
            &mut config,
            burn_sink_ai,
            treasury_ai,
            edge_vault_ai,
            token_vault_ai,
            creator_ata,
            token_program_ai,
            system_program_ai,
            &mut pool,
            args.initial_buy_edge_lamports,
            args.min_tokens_out,
        )?;
        graduated_now = did_graduate;
    }

    write_pool(pool_ai, &pool)?;
    write_config(config_ai, &config)?;

    let symbol = core::str::from_utf8(&args.symbol).unwrap_or("");
    solana_program::msg!("EDGE_MARKET_CREATE:{}:{}:{}", mint_key, creator.key, symbol);
    if graduated_now {
        solana_program::msg!(
            "EDGE_GRADUATE:{}:{}:{}",
            mint_key,
            pool.real_edge_reserves,
            pool.real_token_reserves
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 - Buy
// ---------------------------------------------------------------------------

fn buy(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_buy(rest)?;

    let buyer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_ai = account(accounts, 4)?;
    let pool_ai = account(accounts, 5)?;
    let edge_vault_ai = account(accounts, 6)?;
    let token_vault_ai = account(accounts, 7)?;
    let buyer_token_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;

    if !buyer.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    let mint_key = *mint_ai.key;
    let mut pool = load_pool(program_id, pool_ai, &mint_key)?;
    check_mint_account(mint_ai, &pool)?;
    validate_pool_vaults(
        program_id,
        pool_ai,
        &pool,
        &mint_key,
        edge_vault_ai,
        token_vault_ai,
    )?;
    check_token_account(buyer_token_ai, &mint_key, buyer.key)?;
    if buyer_token_ai.key == token_vault_ai.key {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }

    let slot = Clock::get()?.slot;
    let extra_burn = compute_block0_extra_burn(
        args.edge_in_lamports,
        pool.block0_extra_burn_bps(),
        pool.block0_window_slots(),
        pool.created_slot,
        slot,
    )?;
    let effective_edge_in = args
        .edge_in_lamports
        .checked_sub(extra_burn)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if effective_edge_in == 0 {
        return Err(EdgeAmmError::ZeroOutput.into());
    }

    let (quote, graduated_now) =
        if let Some((cf_ai, cv_ai, mut cf)) =
            load_optional_creator_fee(program_id, accounts, 11, pool_ai, &pool)?
        {
            let active_creator_bps = if pool.graduated == 0 {
                cf.creator_fee_bps
            } else {
                0
            };
            let (e_res, t_res) = active_reserves(&pool);
            let q = buy_quote(
                effective_edge_in,
                config.trade_fee_bps,
                config.burn_share_bps,
                e_res,
                t_res,
                pool.real_token_reserves,
            )?;
            ensure_min_output(q.tokens_out, args.min_tokens_out)?;
            let split = split_creator_fee(
                effective_edge_in,
                config.trade_fee_bps,
                config.burn_share_bps,
                active_creator_bps,
            )?;
            let rent_min = Rent::get()?.minimum_balance(0);
            check_vault_credit_rent_safe(cv_ai.lamports(), split.creator_fee, rent_min)?;
            if extra_burn > 0 {
                system_transfer(buyer, burn_sink_ai, system_program_ai, extra_burn, None)?;
            }
            system_transfer(buyer, cv_ai, system_program_ai, split.creator_fee, None)?;
            system_transfer(buyer, burn_sink_ai, system_program_ai, split.burn_fee, None)?;
            system_transfer(buyer, treasury_ai, system_program_ai, split.treasury_fee, None)?;
            system_transfer(buyer, edge_vault_ai, system_program_ai, q.net_edge, None)?;
            let mint_bytes = mint_key.to_bytes();
            let pool_seeds: &[&[u8]] = &[POOL_SEED, &mint_bytes, &[pool.pool_bump]];
            spl_transfer(
                token_vault_ai,
                buyer_token_ai,
                pool_ai,
                token_program_ai,
                q.tokens_out,
                Some(pool_seeds),
            )?;
            apply_buy(&mut pool, q.net_edge, q.tokens_out, args.edge_in_lamports)?;
            let total_fee = split
                .fee
                .checked_add(extra_burn)
                .ok_or(EdgeAmmError::MathOverflow)?;
            let total_burn = split
                .burn_fee
                .checked_add(extra_burn)
                .ok_or(EdgeAmmError::MathOverflow)?;
            apply_config_trade(&mut config, args.edge_in_lamports, total_fee, total_burn)?;
            if split.creator_fee > 0 {
                cf.accrued_lamports = cf
                    .accrued_lamports
                    .checked_add(split.creator_fee)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                cf.pack(&mut cf_ai.data.borrow_mut())?;
            }
            let did_grad = advance_graduation(&mut pool, config.graduation_edge_lamports, slot);
            (
                BuyQuote {
                    fee: total_fee,
                    burn_fee: total_burn,
                    treasury_fee: split.treasury_fee,
                    net_edge: q.net_edge,
                    tokens_out: q.tokens_out,
                },
                did_grad,
            )
        } else {
            if extra_burn > 0 {
                system_transfer(buyer, burn_sink_ai, system_program_ai, extra_burn, None)?;
            }
            let (mut q, did_grad) = execute_buy_inner(
                &mint_key,
                pool.pool_bump,
                buyer,
                pool_ai,
                &mut config,
                burn_sink_ai,
                treasury_ai,
                edge_vault_ai,
                token_vault_ai,
                buyer_token_ai,
                token_program_ai,
                system_program_ai,
                &mut pool,
                effective_edge_in,
                args.min_tokens_out,
            )?;
            if extra_burn > 0 {
                pool.volume_edge = pool
                    .volume_edge
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                config.total_volume_edge = config
                    .total_volume_edge
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                config.total_fees_collected = config
                    .total_fees_collected
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                config.total_fees_burned = config
                    .total_fees_burned
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                q.fee = q
                    .fee
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
                q.burn_fee = q
                    .burn_fee
                    .checked_add(extra_burn)
                    .ok_or(EdgeAmmError::MathOverflow)?;
            }
            (q, did_grad)
        };

    write_pool(pool_ai, &pool)?;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_TRADE:buy:{}:{}:{}:{}:{}",
        mint_key,
        buyer.key,
        args.edge_in_lamports,
        quote.tokens_out,
        quote.fee
    );
    if graduated_now {
        solana_program::msg!(
            "EDGE_GRADUATE:{}:{}:{}",
            mint_key,
            pool.real_edge_reserves,
            pool.real_token_reserves
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 3 - Sell
// ---------------------------------------------------------------------------

fn sell(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_sell(rest)?;

    let seller = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_ai = account(accounts, 4)?;
    let pool_ai = account(accounts, 5)?;
    let edge_vault_ai = account(accounts, 6)?;
    let token_vault_ai = account(accounts, 7)?;
    let seller_token_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;

    if !seller.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    let mint_key = *mint_ai.key;
    let mut pool = load_pool(program_id, pool_ai, &mint_key)?;
    check_mint_account(mint_ai, &pool)?;
    validate_pool_vaults(
        program_id,
        pool_ai,
        &pool,
        &mint_key,
        edge_vault_ai,
        token_vault_ai,
    )?;
    check_token_account(seller_token_ai, &mint_key, seller.key)?;
    if seller_token_ai.key == token_vault_ai.key {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }

    let edge_vault_bump = pool.edge_vault_bump;
    let quote = if let Some((cf_ai, cv_ai, mut cf)) =
        load_optional_creator_fee(program_id, accounts, 11, pool_ai, &pool)?
    {
        let active_creator_bps = if pool.graduated == 0 {
            cf.creator_fee_bps
        } else {
            0
        };
        let (e_res, t_res) = active_reserves(&pool);
        let q = sell_quote(
            args.tokens_in,
            config.trade_fee_bps,
            config.burn_share_bps,
            e_res,
            t_res,
            pool.real_edge_reserves,
        )?;
        ensure_min_output(q.net_edge_out, args.min_edge_out_lamports)?;
        let rent_min = Rent::get()?.minimum_balance(0);
        if vault_withdrawable_above_rent(edge_vault_ai.lamports(), rent_min) < q.gross_edge_out {
            return Err(EdgeAmmError::InsufficientVault.into());
        }
        let split = split_creator_fee(
            q.gross_edge_out,
            config.trade_fee_bps,
            config.burn_share_bps,
            active_creator_bps,
        )?;
        check_vault_credit_rent_safe(cv_ai.lamports(), split.creator_fee, rent_min)?;
        spl_transfer(
            seller_token_ai,
            token_vault_ai,
            seller,
            token_program_ai,
            args.tokens_in,
            None,
        )?;
        let mint_bytes = mint_key.to_bytes();
        let edge_seeds: &[&[u8]] = &[EDGE_VAULT_SEED, &mint_bytes, &[edge_vault_bump]];
        system_transfer(
            edge_vault_ai,
            cv_ai,
            system_program_ai,
            split.creator_fee,
            Some(edge_seeds),
        )?;
        system_transfer(
            edge_vault_ai,
            burn_sink_ai,
            system_program_ai,
            split.burn_fee,
            Some(edge_seeds),
        )?;
        system_transfer(
            edge_vault_ai,
            treasury_ai,
            system_program_ai,
            split.treasury_fee,
            Some(edge_seeds),
        )?;
        system_transfer(
            edge_vault_ai,
            seller,
            system_program_ai,
            q.net_edge_out,
            Some(edge_seeds),
        )?;
        apply_sell(&mut pool, q.gross_edge_out, args.tokens_in)?;
        apply_config_trade(&mut config, q.gross_edge_out, split.fee, split.burn_fee)?;
        if split.creator_fee > 0 {
            cf.accrued_lamports = cf
                .accrued_lamports
                .checked_add(split.creator_fee)
                .ok_or(EdgeAmmError::MathOverflow)?;
            cf.pack(&mut cf_ai.data.borrow_mut())?;
        }
        SellQuote {
            gross_edge_out: q.gross_edge_out,
            fee: split.fee,
            burn_fee: split.burn_fee,
            treasury_fee: split.treasury_fee,
            net_edge_out: q.net_edge_out,
        }
    } else {
        execute_sell_inner(
            &mint_key,
            edge_vault_bump,
            seller,
            &mut config,
            burn_sink_ai,
            treasury_ai,
            edge_vault_ai,
            token_vault_ai,
            seller_token_ai,
            token_program_ai,
            system_program_ai,
            &mut pool,
            args.tokens_in,
            args.min_edge_out_lamports,
        )?
    };

    write_pool(pool_ai, &pool)?;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_TRADE:sell:{}:{}:{}:{}:{}",
        mint_key,
        seller.key,
        quote.gross_edge_out,
        args.tokens_in,
        quote.fee
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 - WithdrawTreasury
// ---------------------------------------------------------------------------

fn withdraw_treasury(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let amount = parse_withdraw_treasury(rest)?;
    if amount == 0 {
        return Err(EdgeAmmError::InvalidAmount.into());
    }

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let treasury_ai = account(accounts, 2)?;
    let recipient = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let config = load_config(program_id, config_ai)?;
    if config.authority != *authority.key {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    let (treasury_key, treasury_bump) = treasury_pda(program_id);
    if treasury_ai.key != &treasury_key || config.treasury_bump != treasury_bump {
        return Err(EdgeAmmError::BadPda.into());
    }
    if treasury_ai.owner != &system_program::ID || !treasury_ai.data_is_empty() {
        return Err(EdgeAmmError::BadPda.into());
    }
    if treasury_ai.lamports() < amount {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    system_transfer(
        treasury_ai,
        recipient,
        system_program_ai,
        amount,
        Some(&[TREASURY_SEED, &[treasury_bump]]),
    )
}

// ---------------------------------------------------------------------------
// 5 - UpdateMarketConfig
// ---------------------------------------------------------------------------

fn update_market_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_update_market_config(rest)?;
    validate_config_params(
        args.trade_fee_bps,
        args.burn_share_bps,
        args.graduation_edge_lamports,
        args.virtual_edge_lamports,
    )?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_ai)?;
    if config.authority != *authority.key {
        return Err(EdgeAmmError::Unauthorized.into());
    }

    config.launch_fee_lamports = args.launch_fee_lamports;
    config.trade_fee_bps = args.trade_fee_bps;
    config.burn_share_bps = args.burn_share_bps;
    config.graduation_edge_lamports = args.graduation_edge_lamports;
    config.virtual_edge_lamports = args.virtual_edge_lamports;
    config.paused = args.paused;

    write_config(config_ai, &config)
}

// ---------------------------------------------------------------------------
// 6 - RotateAuthority
// ---------------------------------------------------------------------------

fn rotate_authority(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let new_authority = parse_rotate_authority(rest)?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_ai)?;
    if config.authority != *authority.key {
        return Err(EdgeAmmError::Unauthorized.into());
    }

    let old_authority = config.authority;
    config.authority = new_authority;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_AMM_ROTATE_AUTHORITY:{}:{}",
        old_authority,
        config.authority
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 7 - CreateMarketPq (1-signer ML-DSA-44 Pump.fun launch + optional dev buy)
// ---------------------------------------------------------------------------

#[inline(never)]
fn create_market_pq(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_create_market_pq(rest)?;

    let creator = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_ai = account(accounts, 4)?;
    let pool_ai = account(accounts, 5)?;
    let edge_vault_ai = account(accounts, 6)?;
    let token_vault_ai = account(accounts, 7)?;
    let creator_tok_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;
    let rent_ai = account(accounts, 11)?;

    // Single-signer PQ launch: only `creator` signs (off-curve ML-DSA-44 safe).
    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;
    if !Rent::check_id(rent_ai.key) {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    // Derive mint PDA ["pq-mint", creator, salt_le] — eliminates mint signer.
    let salt_le = args.salt.to_le_bytes();
    let (expected_mint, mint_bump) = pq_mint_pda(program_id, creator.key, args.salt);
    if mint_ai.key != &expected_mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    let mint_key = expected_mint;
    let mint_bytes = mint_key.to_bytes();

    let (expected_pool, pool_bump) = pool_pda(program_id, &mint_key);
    if pool_ai.key != &expected_pool {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_edge_vault, edge_vault_bump) = edge_vault_pda(program_id, &mint_key);
    if edge_vault_ai.key != &expected_edge_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if edge_vault_ai.owner != &system_program::ID || !edge_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }
    let (expected_token_vault, token_vault_bump) = token_vault_pda(program_id, &mint_key);
    if token_vault_ai.key != &expected_token_vault {
        return Err(EdgeAmmError::BadPda.into());
    }

    // Validate optional CreatorFeeConfig PDA when creator_fee_bps > 0.
    let creator_fee_opt = if args.creator_fee_bps > 0 {
        let cf_ai = account(accounts, 12)?;
        let (expected_cf, cf_bump) = creator_fee_pda(program_id, pool_ai.key);
        if cf_ai.key != &expected_cf {
            return Err(EdgeAmmError::BadPda.into());
        }
        let (expected_cv, cv_bump) = creator_vault_pda(program_id, creator.key);
        let cv_opt = if args.initial_buy_edge_lamports > 0 {
            let cv_ai = account(accounts, 13)?;
            if cv_ai.key != &expected_cv
                || cv_ai.owner != &system_program::ID
                || !cv_ai.data_is_empty()
            {
                return Err(EdgeAmmError::BadPda.into());
            }
            Some(cv_ai)
        } else {
            None
        };
        Some((cf_ai, cf_bump, cv_opt, cv_bump))
    } else {
        None
    };

    // Dust-safe creation of Pool PDA, Mint PDA, and TokenVault PDA.
    let pool_seeds: &[&[u8]] = &[POOL_SEED, &mint_bytes, &[pool_bump]];
    create_program_account_signed(
        creator,
        pool_ai,
        system_program_ai,
        program_id,
        POOL_SIZE,
        pool_seeds,
    )?;

    let mint_seeds: &[&[u8]] = &[PQ_MINT_SEED, creator.key.as_ref(), &salt_le, &[mint_bump]];
    create_program_account_signed(
        creator,
        mint_ai,
        system_program_ai,
        token_program_ai.key,
        Mint::LEN,
        mint_seeds,
    )?;
    let init_mint_ix = token_ix::initialize_mint(
        token_program_ai.key,
        mint_ai.key,
        pool_ai.key,
        None,
        TOKEN_DECIMALS,
    )?;
    invoke(
        &init_mint_ix,
        &[mint_ai.clone(), rent_ai.clone(), token_program_ai.clone()],
    )?;

    let tv_seeds: &[&[u8]] = &[TOKEN_VAULT_SEED, &mint_bytes, &[token_vault_bump]];
    create_program_account_signed(
        creator,
        token_vault_ai,
        system_program_ai,
        token_program_ai.key,
        TokenAccount::LEN,
        tv_seeds,
    )?;
    let init_tv_ix = token_ix::initialize_account(
        token_program_ai.key,
        token_vault_ai.key,
        mint_ai.key,
        pool_ai.key,
    )?;
    invoke(
        &init_tv_ix,
        &[
            token_vault_ai.clone(),
            mint_ai.clone(),
            pool_ai.clone(),
            rent_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    // Mint fixed 1B supply (6 decimals) into TokenVault, then revoke mint authority.
    let mint_to_ix = token_ix::mint_to(
        token_program_ai.key,
        mint_ai.key,
        token_vault_ai.key,
        pool_ai.key,
        &[],
        TOTAL_SUPPLY,
    )?;
    invoke_signed(
        &mint_to_ix,
        &[
            mint_ai.clone(),
            token_vault_ai.clone(),
            pool_ai.clone(),
            token_program_ai.clone(),
        ],
        &[pool_seeds],
    )?;
    let revoke_ix = token_ix::set_authority(
        token_program_ai.key,
        mint_ai.key,
        None,
        token_ix::AuthorityType::MintTokens,
        pool_ai.key,
        &[],
    )?;
    invoke_signed(
        &revoke_ix,
        &[mint_ai.clone(), pool_ai.clone(), token_program_ai.clone()],
        &[pool_seeds],
    )?;

    // Seed 0-byte system edge vault with rent-exempt minimum.
    let vault_rent_min = Rent::get()?.minimum_balance(0);
    let edge_vault_topup = vault_rent_min.saturating_sub(edge_vault_ai.lamports());
    if edge_vault_topup > 0 {
        system_transfer(
            creator,
            edge_vault_ai,
            system_program_ai,
            edge_vault_topup,
            None,
        )?;
    }

    // Launch fee split: burn share -> BurnSink, remainder -> Treasury.
    let (launch_burn, launch_treasury) =
        split_share(config.launch_fee_lamports, config.burn_share_bps)?;
    system_transfer(creator, burn_sink_ai, system_program_ai, launch_burn, None)?;
    system_transfer(creator, treasury_ai, system_program_ai, launch_treasury, None)?;
    let launch_fee = config.launch_fee_lamports;
    apply_config_launch(&mut config, launch_fee, launch_burn)?;

    let clock = Clock::get()?;
    let mut name_arr = [0u8; 32];
    name_arr[..args.name.len()].copy_from_slice(&args.name);
    let mut symbol_arr = [0u8; 10];
    symbol_arr[..args.symbol.len()].copy_from_slice(&args.symbol);
    let mut uri_arr = [0u8; 128];
    uri_arr[..args.uri.len()].copy_from_slice(&args.uri);

    let mut pool = Box::new(Pool {
        mint: mint_key,
        creator: *creator.key,
        token_vault: *token_vault_ai.key,
        edge_vault: *edge_vault_ai.key,
        virtual_edge_reserves: config.virtual_edge_lamports,
        virtual_token_reserves: INITIAL_VIRTUAL_TOKEN_RESERVES,
        real_edge_reserves: 0,
        real_token_reserves: INITIAL_REAL_TOKEN_RESERVES,
        total_supply: TOTAL_SUPPLY,
        created_slot: clock.slot,
        graduated_slot: 0,
        volume_edge: 0,
        trade_count: 0,
        graduated: 0,
        decimals: TOKEN_DECIMALS,
        pool_bump,
        edge_vault_bump,
        token_vault_bump,
        name_len: args.name.len() as u8,
        name: name_arr,
        symbol_len: args.symbol.len() as u8,
        symbol: symbol_arr,
        uri_len: args.uri.len() as u8,
        uri: uri_arr,
        pad: [0u8; 10],
    });
    if args.creator_fee_bps > 0 {
        pool.set_creator_fee_bps(args.creator_fee_bps);
    }

    // Optional CreatorFeeConfig PDA creation.
    let mut cf_state = if let Some((cf_ai, cf_bump, _cv_opt, cv_bump)) = creator_fee_opt.as_ref() {
        let cf_seeds: &[&[u8]] = &[PQ_CREATOR_FEE_SEED, pool_ai.key.as_ref(), &[*cf_bump]];
        create_program_account_signed(
            creator,
            cf_ai,
            system_program_ai,
            program_id,
            CREATOR_FEE_SIZE,
            cf_seeds,
        )?;
        Some(CreatorFeeConfig {
            creator: *creator.key,
            creator_fee_bps: args.creator_fee_bps,
            accrued_lamports: 0,
            bump: *cf_bump,
            vault_bump: *cv_bump,
            reserved: [0u8; 12],
        })
    } else {
        None
    };

    // Optional atomic dev buy into PDA token account ["pq-creator-tok", creator, mint].
    let mut graduated_now = false;
    if args.initial_buy_edge_lamports > 0 {
        let (expected_ct, ct_bump) = pq_creator_tok_pda(program_id, creator.key, &mint_key);
        if creator_tok_ai.key != &expected_ct {
            return Err(EdgeAmmError::BadPda.into());
        }
        if creator_tok_ai.key == token_vault_ai.key {
            return Err(EdgeAmmError::BadTokenAccount.into());
        }
        if creator_tok_ai.owner == &spl_token::ID {
            check_token_account(creator_tok_ai, &mint_key, creator.key)?;
        } else {
            let ct_seeds: &[&[u8]] = &[
                PQ_CREATOR_TOK_SEED,
                creator.key.as_ref(),
                &mint_bytes,
                &[ct_bump],
            ];
            create_program_account_signed(
                creator,
                creator_tok_ai,
                system_program_ai,
                token_program_ai.key,
                TokenAccount::LEN,
                ct_seeds,
            )?;
            let init_ct_ix = token_ix::initialize_account(
                token_program_ai.key,
                creator_tok_ai.key,
                mint_ai.key,
                creator.key,
            )?;
            invoke(
                &init_ct_ix,
                &[
                    creator_tok_ai.clone(),
                    mint_ai.clone(),
                    creator.clone(),
                    rent_ai.clone(),
                    token_program_ai.clone(),
                ],
            )?;
        }

        if let Some((_cf_ai, _cf_bump, Some(cv_ai), _cv_bump)) = creator_fee_opt.as_ref() {
            let (e_res, t_res) = active_reserves(&pool);
            let q = buy_quote(
                args.initial_buy_edge_lamports,
                config.trade_fee_bps,
                config.burn_share_bps,
                e_res,
                t_res,
                pool.real_token_reserves,
            )?;
            ensure_min_output(q.tokens_out, args.min_tokens_out)?;
            let split = split_creator_fee(
                args.initial_buy_edge_lamports,
                config.trade_fee_bps,
                config.burn_share_bps,
                args.creator_fee_bps,
            )?;
            let projected_cv = cv_ai
                .lamports()
                .checked_add(split.creator_fee)
                .ok_or(EdgeAmmError::MathOverflow)?;
            if projected_cv > 0 && projected_cv < vault_rent_min {
                system_transfer(
                    creator,
                    cv_ai,
                    system_program_ai,
                    vault_rent_min - projected_cv,
                    None,
                )?;
            }
            system_transfer(creator, cv_ai, system_program_ai, split.creator_fee, None)?;
            system_transfer(creator, burn_sink_ai, system_program_ai, split.burn_fee, None)?;
            system_transfer(creator, treasury_ai, system_program_ai, split.treasury_fee, None)?;
            system_transfer(creator, edge_vault_ai, system_program_ai, q.net_edge, None)?;
            spl_transfer(
                token_vault_ai,
                creator_tok_ai,
                pool_ai,
                token_program_ai,
                q.tokens_out,
                Some(pool_seeds),
            )?;
            apply_buy(&mut pool, q.net_edge, q.tokens_out, args.initial_buy_edge_lamports)?;
            apply_config_trade(&mut config, args.initial_buy_edge_lamports, split.fee, split.burn_fee)?;
            if let Some(ref mut cf) = cf_state {
                cf.accrued_lamports = cf
                    .accrued_lamports
                    .checked_add(split.creator_fee)
                    .ok_or(EdgeAmmError::MathOverflow)?;
            }
            graduated_now = advance_graduation(&mut pool, config.graduation_edge_lamports, clock.slot);
        } else {
            let (_q, did_grad) = execute_buy_inner(
                &mint_key,
                pool_bump,
                creator,
                pool_ai,
                &mut config,
                burn_sink_ai,
                treasury_ai,
                edge_vault_ai,
                token_vault_ai,
                creator_tok_ai,
                token_program_ai,
                system_program_ai,
                &mut pool,
                args.initial_buy_edge_lamports,
                args.min_tokens_out,
            )?;
            graduated_now = did_grad;
        }
    }

    if let (Some((cf_ai, _, _, _)), Some(cf)) = (creator_fee_opt.as_ref(), cf_state.as_ref()) {
        cf.pack(&mut cf_ai.data.borrow_mut())?;
        solana_program::msg!(
            "EDGE_CREATOR_FEE_CONFIG:{}:{}:{}",
            pool_ai.key,
            creator.key,
            args.creator_fee_bps
        );
    }

    write_pool(pool_ai, &pool)?;
    write_config(config_ai, &config)?;

    let symbol = core::str::from_utf8(&args.symbol).unwrap_or("");
    solana_program::msg!("EDGE_MARKET_CREATE:{}:{}:{}", mint_key, creator.key, symbol);
    if graduated_now {
        solana_program::msg!(
            "EDGE_GRADUATE:{}:{}:{}",
            mint_key,
            pool.real_edge_reserves,
            pool.real_token_reserves
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 8 - CollectCreatorFee (Pump.fun collect_creator_fee, off-curve ML-DSA-44 safe)
// ---------------------------------------------------------------------------

fn collect_creator_fee(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    parse_collect_creator_fee(rest)?;

    let creator = account(accounts, 0)?;
    let creator_vault_ai = account(accounts, 1)?;
    let system_program_ai = account(accounts, 2)?;

    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let (expected_cv, cv_bump) = creator_vault_pda(program_id, creator.key);
    if creator_vault_ai.key != &expected_cv {
        return Err(EdgeAmmError::BadPda.into());
    }
    if creator_vault_ai.owner != &system_program::ID || !creator_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }
    let lamports = creator_vault_ai.lamports();
    if lamports == 0 {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    let seeds: &[&[u8]] = &[CREATOR_VAULT_SEED, creator.key.as_ref(), &[cv_bump]];
    system_transfer(creator_vault_ai, creator, system_program_ai, lamports, Some(seeds))?;

    solana_program::msg!("EDGE_CREATOR_FEE_COLLECTED:{}:{}", creator.key, lamports);
    Ok(())
}

// ---------------------------------------------------------------------------
// 9 - CreateAmmPool (PumpSwap create_pool, 1 ML-DSA-44 signer)
// ---------------------------------------------------------------------------

#[inline(never)]
fn create_amm_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_create_amm_pool(rest)?;

    let creator = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let mint_ai = account(accounts, 2)?;
    let amm_pool_ai = account(accounts, 3)?;
    let lp_mint_ai = account(accounts, 4)?;
    let amm_edge_vault_ai = account(accounts, 5)?;
    let amm_token_vault_ai = account(accounts, 6)?;
    let creator_base_tok_ai = account(accounts, 7)?;
    let creator_lp_tok_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;
    let rent_ai = account(accounts, 11)?;

    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;
    if !Rent::check_id(rent_ai.key) {
        return Err(EdgeAmmError::InvalidInstruction.into());
    }

    let config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;

    if mint_ai.owner != &spl_token::ID {
        return Err(EdgeAmmError::BadMint.into());
    }
    let mint_state =
        Mint::unpack_from_slice(&mint_ai.data.borrow()).map_err(|_| EdgeAmmError::BadMint)?;
    if !mint_state.is_initialized {
        return Err(EdgeAmmError::BadMint.into());
    }
    check_token_account(creator_base_tok_ai, mint_ai.key, creator.key)?;
    if creator_base_tok_ai.key == amm_token_vault_ai.key {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }

    let (total_lp, user_lp) = initial_lp_tokens(args.base_amount_in, args.quote_edge_in)?;

    let idx_le = args.pool_index.to_le_bytes();
    let (expected_pool, pool_bump) = amm_pool_pda(program_id, mint_ai.key, args.pool_index);
    if amm_pool_ai.key != &expected_pool {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_lp_mint, lp_mint_bump) = lp_mint_pda(program_id, amm_pool_ai.key);
    if lp_mint_ai.key != &expected_lp_mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_edge_vault, edge_vault_bump) = amm_edge_vault_pda(program_id, amm_pool_ai.key);
    if amm_edge_vault_ai.key != &expected_edge_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if amm_edge_vault_ai.owner != &system_program::ID || !amm_edge_vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }
    let (expected_token_vault, token_vault_bump) =
        amm_token_vault_pda(program_id, amm_pool_ai.key);
    if amm_token_vault_ai.key != &expected_token_vault {
        return Err(EdgeAmmError::BadPda.into());
    }

    let pool_seeds: &[&[u8]] = &[
        PQ_AMM_POOL_SEED,
        mint_ai.key.as_ref(),
        &idx_le,
        &[pool_bump],
    ];
    create_program_account_signed(
        creator,
        amm_pool_ai,
        system_program_ai,
        program_id,
        AMM_POOL_SIZE,
        pool_seeds,
    )?;

    let lp_mint_seeds: &[&[u8]] = &[PQ_LP_MINT_SEED, amm_pool_ai.key.as_ref(), &[lp_mint_bump]];
    create_program_account_signed(
        creator,
        lp_mint_ai,
        system_program_ai,
        token_program_ai.key,
        Mint::LEN,
        lp_mint_seeds,
    )?;
    let init_lp_mint_ix = token_ix::initialize_mint(
        token_program_ai.key,
        lp_mint_ai.key,
        amm_pool_ai.key,
        None,
        AMM_LP_DECIMALS,
    )?;
    invoke(
        &init_lp_mint_ix,
        &[lp_mint_ai.clone(), rent_ai.clone(), token_program_ai.clone()],
    )?;

    let tv_seeds: &[&[u8]] = &[
        PQ_AMM_TOKEN_VAULT_SEED,
        amm_pool_ai.key.as_ref(),
        &[token_vault_bump],
    ];
    create_program_account_signed(
        creator,
        amm_token_vault_ai,
        system_program_ai,
        token_program_ai.key,
        TokenAccount::LEN,
        tv_seeds,
    )?;
    let init_tv_ix = token_ix::initialize_account(
        token_program_ai.key,
        amm_token_vault_ai.key,
        mint_ai.key,
        amm_pool_ai.key,
    )?;
    invoke(
        &init_tv_ix,
        &[
            amm_token_vault_ai.clone(),
            mint_ai.clone(),
            amm_pool_ai.clone(),
            rent_ai.clone(),
            token_program_ai.clone(),
        ],
    )?;

    // Support 1-signer PDA LP token account ["pq-creator-tok", creator, lp_mint]
    // OR an existing SPL token account for lp_mint owned by creator.
    if creator_lp_tok_ai.owner == &spl_token::ID {
        check_token_account(creator_lp_tok_ai, lp_mint_ai.key, creator.key)?;
    } else {
        let (expected_lp_tok, lp_tok_bump) =
            pq_creator_tok_pda(program_id, creator.key, lp_mint_ai.key);
        if creator_lp_tok_ai.key != &expected_lp_tok {
            return Err(EdgeAmmError::BadPda.into());
        }
        let lp_tok_seeds: &[&[u8]] = &[
            PQ_CREATOR_TOK_SEED,
            creator.key.as_ref(),
            lp_mint_ai.key.as_ref(),
            &[lp_tok_bump],
        ];
        create_program_account_signed(
            creator,
            creator_lp_tok_ai,
            system_program_ai,
            token_program_ai.key,
            TokenAccount::LEN,
            lp_tok_seeds,
        )?;
        let init_lp_tok_ix = token_ix::initialize_account(
            token_program_ai.key,
            creator_lp_tok_ai.key,
            lp_mint_ai.key,
            creator.key,
        )?;
        invoke(
            &init_lp_tok_ix,
            &[
                creator_lp_tok_ai.clone(),
                lp_mint_ai.clone(),
                creator.clone(),
                rent_ai.clone(),
                token_program_ai.clone(),
            ],
        )?;
    }

    // Deposit initial base tokens and native $PQSOL into vaults.
    spl_transfer(
        creator_base_tok_ai,
        amm_token_vault_ai,
        creator,
        token_program_ai,
        args.base_amount_in,
        None,
    )?;
    // Seed 0-byte system edge vault with rent-exempt minimum so final LP withdrawal
    // or swaps can never leave 1..rent_min-1 lamports and hit InsufficientFundsForRent.
    let vault_rent_min = Rent::get()?.minimum_balance(0);
    let current_vault_lamports = amm_edge_vault_ai.lamports();
    let rent_topup = vault_rent_min.saturating_sub(current_vault_lamports);
    let total_edge_in = args
        .quote_edge_in
        .checked_add(rent_topup)
        .ok_or(EdgeAmmError::MathOverflow)?;
    system_transfer(
        creator,
        amm_edge_vault_ai,
        system_program_ai,
        total_edge_in,
        None,
    )?;

    // Mint (isqrt(base * quote) - MINIMUM_LIQUIDITY) LP tokens to creator.
    let mint_lp_ix = token_ix::mint_to(
        token_program_ai.key,
        lp_mint_ai.key,
        creator_lp_tok_ai.key,
        amm_pool_ai.key,
        &[],
        user_lp,
    )?;
    invoke_signed(
        &mint_lp_ix,
        &[
            lp_mint_ai.clone(),
            creator_lp_tok_ai.clone(),
            amm_pool_ai.clone(),
            token_program_ai.clone(),
        ],
        &[pool_seeds],
    )?;

    let pool = AmmPool {
        mint: *mint_ai.key,
        creator: *creator.key,
        lp_mint: *lp_mint_ai.key,
        edge_vault: *amm_edge_vault_ai.key,
        token_vault: *amm_token_vault_ai.key,
        pool_index: args.pool_index,
        lp_fee_bps: args.lp_fee_bps,
        protocol_fee_bps: PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS,
        creator_fee_bps: 0,
        base_reserves: args.base_amount_in,
        quote_edge_reserves: args.quote_edge_in,
        lp_supply: total_lp,
        volume_edge: 0,
        trade_count: 0,
        created_slot: Clock::get()?.slot,
        accrued_creator_fees: 0,
        accrued_protocol_fees: 0,
        is_graduated_locked: 0,
        decimals: mint_state.decimals,
        pool_bump,
        lp_mint_bump,
        edge_vault_bump,
        token_vault_bump,
        reserved: [0u8; 42],
    };
    write_amm_pool(amm_pool_ai, &pool)?;

    solana_program::msg!(
        "PQ_AMM_POOL_CREATE:{}:{}:{}:{}:{}:{}",
        amm_pool_ai.key,
        mint_ai.key,
        args.pool_index,
        args.base_amount_in,
        args.quote_edge_in,
        user_lp
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 10 - DepositLiquidity (PumpSwap deposit)
// ---------------------------------------------------------------------------

#[inline(never)]
fn deposit_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_deposit_liquidity(rest)?;

    let user = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let mint_ai = account(accounts, 2)?;
    let amm_pool_ai = account(accounts, 3)?;
    let lp_mint_ai = account(accounts, 4)?;
    let amm_edge_vault_ai = account(accounts, 5)?;
    let amm_token_vault_ai = account(accounts, 6)?;
    let user_base_tok_ai = account(accounts, 7)?;
    let user_lp_tok_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;

    if !user.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;

    let mut pool = load_amm_pool(program_id, amm_pool_ai, mint_ai.key)?;
    if lp_mint_ai.key != &pool.lp_mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    validate_amm_vaults(
        program_id,
        amm_pool_ai,
        &pool,
        amm_edge_vault_ai,
        amm_token_vault_ai,
    )?;
    check_token_account(user_base_tok_ai, mint_ai.key, user.key)?;

    let quote = amm_deposit_quote(
        &pool,
        args.lp_tokens_out,
        args.max_base_in,
        args.max_quote_edge_in,
    )?;

    if user_lp_tok_ai.owner == &spl_token::ID {
        check_token_account(user_lp_tok_ai, lp_mint_ai.key, user.key)?;
    } else {
        let rent_ai = account(accounts, 11)?;
        if !Rent::check_id(rent_ai.key) {
            return Err(EdgeAmmError::InvalidInstruction.into());
        }
        let (expected_lp_tok, lp_tok_bump) =
            pq_creator_tok_pda(program_id, user.key, lp_mint_ai.key);
        if user_lp_tok_ai.key != &expected_lp_tok {
            return Err(EdgeAmmError::BadPda.into());
        }
        let lp_tok_seeds: &[&[u8]] = &[
            PQ_CREATOR_TOK_SEED,
            user.key.as_ref(),
            lp_mint_ai.key.as_ref(),
            &[lp_tok_bump],
        ];
        create_program_account_signed(
            user,
            user_lp_tok_ai,
            system_program_ai,
            token_program_ai.key,
            TokenAccount::LEN,
            lp_tok_seeds,
        )?;
        let init_lp_tok_ix = token_ix::initialize_account(
            token_program_ai.key,
            user_lp_tok_ai.key,
            lp_mint_ai.key,
            user.key,
        )?;
        invoke(
            &init_lp_tok_ix,
            &[
                user_lp_tok_ai.clone(),
                lp_mint_ai.clone(),
                user.clone(),
                rent_ai.clone(),
                token_program_ai.clone(),
            ],
        )?;
    }

    spl_transfer(
        user_base_tok_ai,
        amm_token_vault_ai,
        user,
        token_program_ai,
        quote.base_in,
        None,
    )?;
    system_transfer(
        user,
        amm_edge_vault_ai,
        system_program_ai,
        quote.quote_edge_in,
        None,
    )?;

    let idx_le = pool.pool_index.to_le_bytes();
    let pool_seeds: &[&[u8]] = &[
        PQ_AMM_POOL_SEED,
        mint_ai.key.as_ref(),
        &idx_le,
        &[pool.pool_bump],
    ];
    let mint_lp_ix = token_ix::mint_to(
        token_program_ai.key,
        lp_mint_ai.key,
        user_lp_tok_ai.key,
        amm_pool_ai.key,
        &[],
        quote.lp_tokens_out,
    )?;
    invoke_signed(
        &mint_lp_ix,
        &[
            lp_mint_ai.clone(),
            user_lp_tok_ai.clone(),
            amm_pool_ai.clone(),
            token_program_ai.clone(),
        ],
        &[pool_seeds],
    )?;

    pool.base_reserves = pool
        .base_reserves
        .checked_add(quote.base_in)
        .ok_or(EdgeAmmError::MathOverflow)?;
    pool.quote_edge_reserves = pool
        .quote_edge_reserves
        .checked_add(quote.quote_edge_in)
        .ok_or(EdgeAmmError::MathOverflow)?;
    pool.lp_supply = pool
        .lp_supply
        .checked_add(quote.lp_tokens_out)
        .ok_or(EdgeAmmError::MathOverflow)?;
    write_amm_pool(amm_pool_ai, &pool)?;

    solana_program::msg!(
        "PQ_AMM_DEPOSIT:{}:{}:{}:{}:{}",
        amm_pool_ai.key,
        user.key,
        quote.lp_tokens_out,
        quote.base_in,
        quote.quote_edge_in
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 11 - WithdrawLiquidity (PumpSwap withdraw)
// ---------------------------------------------------------------------------

#[inline(never)]
fn withdraw_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_withdraw_liquidity(rest)?;

    let user = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let mint_ai = account(accounts, 2)?;
    let amm_pool_ai = account(accounts, 3)?;
    let lp_mint_ai = account(accounts, 4)?;
    let amm_edge_vault_ai = account(accounts, 5)?;
    let amm_token_vault_ai = account(accounts, 6)?;
    let user_base_tok_ai = account(accounts, 7)?;
    let user_lp_tok_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;

    if !user.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;

    let mut pool = load_amm_pool(program_id, amm_pool_ai, mint_ai.key)?;
    if lp_mint_ai.key != &pool.lp_mint {
        return Err(EdgeAmmError::BadPda.into());
    }
    validate_amm_vaults(
        program_id,
        amm_pool_ai,
        &pool,
        amm_edge_vault_ai,
        amm_token_vault_ai,
    )?;
    check_token_account(user_base_tok_ai, mint_ai.key, user.key)?;
    if user_base_tok_ai.key == amm_token_vault_ai.key {
        return Err(EdgeAmmError::BadTokenAccount.into());
    }
    check_token_account(user_lp_tok_ai, lp_mint_ai.key, user.key)?;

    let quote = amm_withdraw_quote(
        &pool,
        args.lp_tokens_in,
        args.min_base_out,
        args.min_quote_edge_out,
    )?;
    let vault_rent_min = Rent::get()?.minimum_balance(0);
    if amm_edge_vault_ai.lamports().saturating_sub(vault_rent_min) < quote.quote_edge_out {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    // Burn LP tokens from user first.
    let burn_ix = token_ix::burn(
        token_program_ai.key,
        user_lp_tok_ai.key,
        lp_mint_ai.key,
        user.key,
        &[],
        quote.lp_tokens_in,
    )?;
    invoke(
        &burn_ix,
        &[
            user_lp_tok_ai.clone(),
            lp_mint_ai.clone(),
            user.clone(),
            token_program_ai.clone(),
        ],
    )?;

    let idx_le = pool.pool_index.to_le_bytes();
    let pool_seeds: &[&[u8]] = &[
        PQ_AMM_POOL_SEED,
        mint_ai.key.as_ref(),
        &idx_le,
        &[pool.pool_bump],
    ];
    spl_transfer(
        amm_token_vault_ai,
        user_base_tok_ai,
        amm_pool_ai,
        token_program_ai,
        quote.base_out,
        Some(pool_seeds),
    )?;

    let edge_seeds: &[&[u8]] = &[
        PQ_AMM_EDGE_VAULT_SEED,
        amm_pool_ai.key.as_ref(),
        &[pool.edge_vault_bump],
    ];
    system_transfer(
        amm_edge_vault_ai,
        user,
        system_program_ai,
        quote.quote_edge_out,
        Some(edge_seeds),
    )?;

    pool.base_reserves = pool
        .base_reserves
        .checked_sub(quote.base_out)
        .ok_or(EdgeAmmError::MathOverflow)?;
    pool.quote_edge_reserves = pool
        .quote_edge_reserves
        .checked_sub(quote.quote_edge_out)
        .ok_or(EdgeAmmError::MathOverflow)?;
    pool.lp_supply = pool
        .lp_supply
        .checked_sub(quote.lp_tokens_in)
        .ok_or(EdgeAmmError::MathOverflow)?;
    write_amm_pool(amm_pool_ai, &pool)?;

    solana_program::msg!(
        "PQ_AMM_WITHDRAW:{}:{}:{}:{}:{}",
        amm_pool_ai.key,
        user.key,
        quote.lp_tokens_in,
        quote.base_out,
        quote.quote_edge_out
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 12 - MultiHopSwap (Token A -> $PQSOL -> Token B, 1 ML-DSA-44 signer)
// ---------------------------------------------------------------------------

enum LoadedPool {
    Curve(Box<Pool>),
    Amm(Box<AmmPool>),
}

fn load_any_pool(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    mint_ai: &AccountInfo,
    edge_vault_ai: &AccountInfo,
    token_vault_ai: &AccountInfo,
) -> Result<LoadedPool, ProgramError> {
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }
    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };
    if disc == POOL_DISCRIMINATOR {
        let pool = load_pool(program_id, pool_ai, mint_ai.key)?;
        check_mint_account(mint_ai, &pool)?;
        validate_pool_vaults(program_id, pool_ai, &pool, mint_ai.key, edge_vault_ai, token_vault_ai)?;
        Ok(LoadedPool::Curve(Box::new(pool)))
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let pool = load_amm_pool(program_id, pool_ai, mint_ai.key)?;
        if mint_ai.owner != &spl_token::ID {
            return Err(EdgeAmmError::BadMint.into());
        }
        validate_amm_vaults(program_id, pool_ai, &pool, edge_vault_ai, token_vault_ai)?;
        Ok(LoadedPool::Amm(Box::new(pool)))
    } else {
        Err(EdgeAmmError::BadPool.into())
    }
}

#[inline(never)]
fn multi_hop_swap(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_multi_hop_swap(rest)?;

    let user = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_a_ai = account(accounts, 4)?;
    let pool_a_ai = account(accounts, 5)?;
    let edge_vault_a_ai = account(accounts, 6)?;
    let token_vault_a_ai = account(accounts, 7)?;
    let user_tok_a_ai = account(accounts, 8)?;
    let mint_b_ai = account(accounts, 9)?;
    let pool_b_ai = account(accounts, 10)?;
    let edge_vault_b_ai = account(accounts, 11)?;
    let token_vault_b_ai = account(accounts, 12)?;
    let user_tok_b_ai = account(accounts, 13)?;
    let token_program_ai = account(accounts, 14)?;
    let system_program_ai = account(accounts, 15)?;

    if !user.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if mint_a_ai.key == mint_b_ai.key || pool_a_ai.key == pool_b_ai.key {
        return Err(EdgeAmmError::SameMintRoute.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    let mut pool_a = load_any_pool(program_id, pool_a_ai, mint_a_ai, edge_vault_a_ai, token_vault_a_ai)?;
    let mut pool_b = load_any_pool(program_id, pool_b_ai, mint_b_ai, edge_vault_b_ai, token_vault_b_ai)?;
    check_token_account(user_tok_a_ai, mint_a_ai.key, user.key)?;
    check_token_account(user_tok_b_ai, mint_b_ai.key, user.key)?;

    // Hop 1: Sell Token A -> $PQSOL (mid_edge_out).
    let (mid_edge_out, burn_a, treasury_a, fee_a, vault_a_delta) = match &mut pool_a {
        LoadedPool::Curve(p) => {
            let (e_res, t_res) = active_reserves(p);
            let q = sell_quote(
                args.amount_in,
                config.trade_fee_bps,
                config.burn_share_bps,
                e_res,
                t_res,
                p.real_edge_reserves,
            )?;
            apply_sell(p, q.gross_edge_out, args.amount_in)?;
            (q.net_edge_out, q.burn_fee, q.treasury_fee, q.fee, q.gross_edge_out)
        }
        LoadedPool::Amm(p) => {
            let q = amm_sell_quote(p, args.amount_in, config.burn_share_bps, false)?;
            p.base_reserves = p
                .base_reserves
                .checked_add(args.amount_in)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.quote_edge_reserves = p
                .quote_edge_reserves
                .checked_sub(q.vault_edge_delta)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.volume_edge = p
                .volume_edge
                .checked_add(q.gross_quote)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.trade_count = p
                .trade_count
                .checked_add(1)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.accrued_protocol_fees = p
                .accrued_protocol_fees
                .checked_add(q.protocol_fee)
                .ok_or(EdgeAmmError::MathOverflow)?;
            (q.amount_out, q.burn_fee, q.treasury_fee, q.protocol_fee, q.vault_edge_delta)
        }
    };
    let rent_min = Rent::get()?.minimum_balance(0);
    if vault_withdrawable_above_rent(edge_vault_a_ai.lamports(), rent_min) < vault_a_delta {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    // Block-0 anti-sniper burn check for hop 1 and hop 2.
    let slot = Clock::get()?.slot;
    let extra_burn_a = match &pool_a {
        LoadedPool::Curve(p) => compute_block0_extra_burn(
            mid_edge_out,
            p.block0_extra_burn_bps(),
            p.block0_window_slots(),
            p.created_slot,
            slot,
        )?,
        LoadedPool::Amm(p) => compute_block0_extra_burn(
            mid_edge_out,
            p.block0_extra_burn_bps(),
            p.block0_window_slots(),
            p.created_slot,
            slot,
        )?,
    };
    let mid_after_a = mid_edge_out
        .checked_sub(extra_burn_a)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let extra_burn_b = match &pool_b {
        LoadedPool::Curve(p) => compute_block0_extra_burn(
            mid_after_a,
            p.block0_extra_burn_bps(),
            p.block0_window_slots(),
            p.created_slot,
            slot,
        )?,
        LoadedPool::Amm(p) => compute_block0_extra_burn(
            mid_after_a,
            p.block0_extra_burn_bps(),
            p.block0_window_slots(),
            p.created_slot,
            slot,
        )?,
    };
    let hop2_edge_in = mid_after_a
        .checked_sub(extra_burn_b)
        .ok_or(EdgeAmmError::MathOverflow)?;
    if hop2_edge_in == 0 {
        return Err(EdgeAmmError::ZeroOutput.into());
    }
    let total_extra_burn = extra_burn_a
        .checked_add(extra_burn_b)
        .ok_or(EdgeAmmError::MathOverflow)?;

    // Hop 2: Buy $PQSOL (hop2_edge_in) -> Token B.
    let (tokens_b_out, burn_b, treasury_b, fee_b, edge_to_vault_b, graduated_b) = match &mut pool_b {
        LoadedPool::Curve(p) => {
            let (e_res, t_res) = active_reserves(p);
            let q = buy_quote(
                hop2_edge_in,
                config.trade_fee_bps,
                config.burn_share_bps,
                e_res,
                t_res,
                p.real_token_reserves,
            )?;
            apply_buy(p, q.net_edge, q.tokens_out, hop2_edge_in)?;
            let did_grad = advance_graduation(p, config.graduation_edge_lamports, slot);
            (q.tokens_out, q.burn_fee, q.treasury_fee, q.fee, q.net_edge, did_grad)
        }
        LoadedPool::Amm(p) => {
            let q = amm_buy_quote(p, hop2_edge_in, config.burn_share_bps, false)?;
            p.base_reserves = p
                .base_reserves
                .checked_sub(q.amount_out)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.quote_edge_reserves = p
                .quote_edge_reserves
                .checked_add(q.vault_edge_delta)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.volume_edge = p
                .volume_edge
                .checked_add(hop2_edge_in)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.trade_count = p
                .trade_count
                .checked_add(1)
                .ok_or(EdgeAmmError::MathOverflow)?;
            p.accrued_protocol_fees = p
                .accrued_protocol_fees
                .checked_add(q.protocol_fee)
                .ok_or(EdgeAmmError::MathOverflow)?;
            (q.amount_out, q.burn_fee, q.treasury_fee, q.protocol_fee, q.vault_edge_delta, false)
        }
    };
    ensure_min_output(tokens_b_out, args.min_amount_out)?;

    // Transfer Token A in from user -> Pool A token vault.
    spl_transfer(
        user_tok_a_ai,
        token_vault_a_ai,
        user,
        token_program_ai,
        args.amount_in,
        None,
    )?;

    // Route native $PQSOL directly from EdgeVault A -> BurnSink / Treasury / EdgeVault B.
    let total_burn = burn_a
        .checked_add(burn_b)
        .ok_or(EdgeAmmError::MathOverflow)?
        .checked_add(total_extra_burn)
        .ok_or(EdgeAmmError::MathOverflow)?;
    let total_treasury = treasury_a
        .checked_add(treasury_b)
        .ok_or(EdgeAmmError::MathOverflow)?;

    let mint_a_bytes = mint_a_ai.key.to_bytes();
    match &pool_a {
        LoadedPool::Curve(p) => {
            let seeds: &[&[u8]] = &[EDGE_VAULT_SEED, &mint_a_bytes, &[p.edge_vault_bump]];
            system_transfer(edge_vault_a_ai, burn_sink_ai, system_program_ai, total_burn, Some(seeds))?;
            system_transfer(edge_vault_a_ai, treasury_ai, system_program_ai, total_treasury, Some(seeds))?;
            system_transfer(edge_vault_a_ai, edge_vault_b_ai, system_program_ai, edge_to_vault_b, Some(seeds))?;
        }
        LoadedPool::Amm(p) => {
            let seeds: &[&[u8]] = &[PQ_AMM_EDGE_VAULT_SEED, pool_a_ai.key.as_ref(), &[p.edge_vault_bump]];
            system_transfer(edge_vault_a_ai, burn_sink_ai, system_program_ai, total_burn, Some(seeds))?;
            system_transfer(edge_vault_a_ai, treasury_ai, system_program_ai, total_treasury, Some(seeds))?;
            system_transfer(edge_vault_a_ai, edge_vault_b_ai, system_program_ai, edge_to_vault_b, Some(seeds))?;
        }
    }

    // Transfer Token B out from Pool B token vault -> user.
    let mint_b_bytes = mint_b_ai.key.to_bytes();
    match &pool_b {
        LoadedPool::Curve(p) => {
            let seeds: &[&[u8]] = &[POOL_SEED, &mint_b_bytes, &[p.pool_bump]];
            spl_transfer(token_vault_b_ai, user_tok_b_ai, pool_b_ai, token_program_ai, tokens_b_out, Some(seeds))?;
            write_pool(pool_b_ai, p)?;
        }
        LoadedPool::Amm(p) => {
            let idx_le = p.pool_index.to_le_bytes();
            let seeds: &[&[u8]] = &[PQ_AMM_POOL_SEED, &mint_b_bytes, &idx_le, &[p.pool_bump]];
            spl_transfer(token_vault_b_ai, user_tok_b_ai, pool_b_ai, token_program_ai, tokens_b_out, Some(seeds))?;
            write_amm_pool(pool_b_ai, p)?;
        }
    }

    match &pool_a {
        LoadedPool::Curve(p) => write_pool(pool_a_ai, p)?,
        LoadedPool::Amm(p) => write_amm_pool(pool_a_ai, p)?,
    }

    apply_config_trade(&mut config, vault_a_delta, fee_a, burn_a)?;
    apply_config_trade(
        &mut config,
        mid_edge_out,
        fee_b.checked_add(total_extra_burn).ok_or(EdgeAmmError::MathOverflow)?,
        burn_b.checked_add(total_extra_burn).ok_or(EdgeAmmError::MathOverflow)?,
    )?;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "PQ_MULTIHOP_SWAP:{}:{}:{}:{}:{}:{}",
        user.key,
        mint_a_ai.key,
        mint_b_ai.key,
        args.amount_in,
        mid_edge_out,
        tokens_b_out
    );
    if graduated_b {
        if let LoadedPool::Curve(p) = &pool_b {
            solana_program::msg!(
                "EDGE_GRADUATE:{}:{}:{}",
                mint_b_ai.key,
                p.real_edge_reserves,
                p.real_token_reserves
            );
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 13 - AmmSwap (single-hop buy/sell on PQPSWP01 PumpSwap pool)
// ---------------------------------------------------------------------------

#[inline(never)]
fn amm_swap(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_amm_swap(rest)?;

    let user = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let burn_sink_ai = account(accounts, 2)?;
    let treasury_ai = account(accounts, 3)?;
    let mint_ai = account(accounts, 4)?;
    let amm_pool_ai = account(accounts, 5)?;
    let amm_edge_vault_ai = account(accounts, 6)?;
    let amm_token_vault_ai = account(accounts, 7)?;
    let user_base_tok_ai = account(accounts, 8)?;
    let token_program_ai = account(accounts, 9)?;
    let system_program_ai = account(accounts, 10)?;

    if !user.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    check_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;
    check_burn_treasury(program_id, &config, burn_sink_ai, treasury_ai)?;

    let mut pool = load_amm_pool(program_id, amm_pool_ai, mint_ai.key)?;
    if mint_ai.owner != &spl_token::ID {
        return Err(EdgeAmmError::BadMint.into());
    }
    validate_amm_vaults(
        program_id,
        amm_pool_ai,
        &pool,
        amm_edge_vault_ai,
        amm_token_vault_ai,
    )?;
    check_token_account(user_base_tok_ai, mint_ai.key, user.key)?;

    let creator_vault_opt = if pool.creator_fee_bps > 0 {
        if accounts.len() <= 11 {
            return Err(EdgeAmmError::BadCreatorFeeConfig.into());
        }
        let cv_ai = account(accounts, 11)?;
        let (expected_cv, _) = if pool.holder_rewards_active() {
            holder_rewards_vault_pda(program_id, amm_pool_ai.key)
        } else if pool.fee_sharing_active() {
            pool_creator_vault_pda(program_id, amm_pool_ai.key)
        } else {
            creator_vault_pda(program_id, &pool.creator)
        };
        if cv_ai.key != &expected_cv
            || cv_ai.owner != &system_program::ID
            || !cv_ai.data_is_empty()
        {
            return Err(EdgeAmmError::BadPda.into());
        }
        Some(cv_ai)
    } else {
        None
    };

    let rent_min = Rent::get()?.minimum_balance(0);

    let idx_le = pool.pool_index.to_le_bytes();
    let pool_seeds: &[&[u8]] = &[
        PQ_AMM_POOL_SEED,
        mint_ai.key.as_ref(),
        &idx_le,
        &[pool.pool_bump],
    ];
    let edge_seeds: &[&[u8]] = &[
        PQ_AMM_EDGE_VAULT_SEED,
        amm_pool_ai.key.as_ref(),
        &[pool.edge_vault_bump],
    ];

    if args.is_buy {
        let q = amm_buy_quote(
            &pool,
            args.amount_in,
            config.burn_share_bps,
            creator_vault_opt.is_some(),
        )?;
        ensure_min_output(q.amount_out, args.min_out)?;
        system_transfer(user, burn_sink_ai, system_program_ai, q.burn_fee, None)?;
        system_transfer(user, treasury_ai, system_program_ai, q.treasury_fee, None)?;
        if let Some(cv_ai) = creator_vault_opt {
            check_vault_credit_rent_safe(cv_ai.lamports(), q.creator_fee, rent_min)?;
            system_transfer(user, cv_ai, system_program_ai, q.creator_fee, None)?;
        }
        system_transfer(user, amm_edge_vault_ai, system_program_ai, q.vault_edge_delta, None)?;
        spl_transfer(
            amm_token_vault_ai,
            user_base_tok_ai,
            amm_pool_ai,
            token_program_ai,
            q.amount_out,
            Some(pool_seeds),
        )?;
        pool.base_reserves = pool
            .base_reserves
            .checked_sub(q.amount_out)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.quote_edge_reserves = pool
            .quote_edge_reserves
            .checked_add(q.vault_edge_delta)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.volume_edge = pool
            .volume_edge
            .checked_add(args.amount_in)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.trade_count = pool
            .trade_count
            .checked_add(1)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.accrued_protocol_fees = pool
            .accrued_protocol_fees
            .checked_add(q.protocol_fee)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.accrued_creator_fees = pool
            .accrued_creator_fees
            .checked_add(q.creator_fee)
            .ok_or(EdgeAmmError::MathOverflow)?;
        apply_config_trade(&mut config, args.amount_in, q.protocol_fee, q.burn_fee)?;
        solana_program::msg!(
            "PQ_AMM_SWAP:buy:{}:{}:{}:{}:{}:{}",
            amm_pool_ai.key,
            mint_ai.key,
            user.key,
            args.amount_in,
            q.amount_out,
            q.total_fee
        );
    } else {
        let q = amm_sell_quote(
            &pool,
            args.amount_in,
            config.burn_share_bps,
            creator_vault_opt.is_some(),
        )?;
        ensure_min_output(q.amount_out, args.min_out)?;
        if vault_withdrawable_above_rent(amm_edge_vault_ai.lamports(), rent_min) < q.vault_edge_delta {
            return Err(EdgeAmmError::InsufficientVault.into());
        }
        spl_transfer(
            user_base_tok_ai,
            amm_token_vault_ai,
            user,
            token_program_ai,
            args.amount_in,
            None,
        )?;
        system_transfer(
            amm_edge_vault_ai,
            burn_sink_ai,
            system_program_ai,
            q.burn_fee,
            Some(edge_seeds),
        )?;
        system_transfer(
            amm_edge_vault_ai,
            treasury_ai,
            system_program_ai,
            q.treasury_fee,
            Some(edge_seeds),
        )?;
        if let Some(cv_ai) = creator_vault_opt {
            check_vault_credit_rent_safe(cv_ai.lamports(), q.creator_fee, rent_min)?;
            system_transfer(
                amm_edge_vault_ai,
                cv_ai,
                system_program_ai,
                q.creator_fee,
                Some(edge_seeds),
            )?;
        }
        system_transfer(
            amm_edge_vault_ai,
            user,
            system_program_ai,
            q.amount_out,
            Some(edge_seeds),
        )?;
        pool.base_reserves = pool
            .base_reserves
            .checked_add(args.amount_in)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.quote_edge_reserves = pool
            .quote_edge_reserves
            .checked_sub(q.vault_edge_delta)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.volume_edge = pool
            .volume_edge
            .checked_add(q.gross_quote)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.trade_count = pool
            .trade_count
            .checked_add(1)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.accrued_protocol_fees = pool
            .accrued_protocol_fees
            .checked_add(q.protocol_fee)
            .ok_or(EdgeAmmError::MathOverflow)?;
        pool.accrued_creator_fees = pool
            .accrued_creator_fees
            .checked_add(q.creator_fee)
            .ok_or(EdgeAmmError::MathOverflow)?;
        apply_config_trade(&mut config, q.gross_quote, q.protocol_fee, q.burn_fee)?;
        solana_program::msg!(
            "PQ_AMM_SWAP:sell:{}:{}:{}:{}:{}:{}",
            amm_pool_ai.key,
            mint_ai.key,
            user.key,
            args.amount_in,
            q.amount_out,
            q.total_fee
        );
    }

    write_amm_pool(amm_pool_ai, &pool)?;
    write_config(config_ai, &config)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Shared pool creator / creation-slot lookup (EDGPOL01 or PQPSWP01)
// ---------------------------------------------------------------------------

fn load_pool_creator_and_slot(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
) -> Result<(Pubkey, u64), ProgramError> {
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }
    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };
    if disc == POOL_DISCRIMINATOR {
        let pool = Pool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = pool_pda(program_id, &pool.mint);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        Ok((pool.creator, pool.created_slot))
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = amm_pool_pda(program_id, &pool.mint, pool.pool_index);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        Ok((pool.creator, pool.created_slot))
    } else {
        Err(EdgeAmmError::BadPool.into())
    }
}

fn set_pool_fee_sharing_active(program_id: &Pubkey, pool_ai: &AccountInfo, active: bool) -> ProgramResult {
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };
    if disc == POOL_DISCRIMINATOR {
        let mut pool = Pool::unpack(&pool_ai.data.borrow())?;
        pool.set_fee_sharing_active(active);
        pool.pack(&mut pool_ai.data.borrow_mut())
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let mut pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        pool.set_fee_sharing_active(active);
        pool.pack(&mut pool_ai.data.borrow_mut())
    } else {
        let _ = program_id;
        Err(EdgeAmmError::BadPool.into())
    }
}

fn set_pool_block0_tax(
    program_id: &Pubkey,
    pool_ai: &AccountInfo,
    extra_burn_bps: u16,
    window_slots: u8,
) -> ProgramResult {
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };
    if disc == POOL_DISCRIMINATOR {
        let mut pool = Pool::unpack(&pool_ai.data.borrow())?;
        pool.set_block0_tax(extra_burn_bps, window_slots);
        pool.pack(&mut pool_ai.data.borrow_mut())
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let mut pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        pool.set_block0_tax(extra_burn_bps, window_slots);
        pool.pack(&mut pool_ai.data.borrow_mut())
    } else {
        let _ = program_id;
        Err(EdgeAmmError::BadPool.into())
    }
}

// ---------------------------------------------------------------------------
// 14 - SetCreatorFeeSharing (1 ML-DSA-44 signer, EDGPOL01 or PQPSWP01)
// ---------------------------------------------------------------------------

#[inline(never)]
fn set_creator_fee_sharing(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_set_creator_fee_sharing(rest)?;

    let creator = account(accounts, 0)?;
    let pool_ai = account(accounts, 1)?;
    let fs_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    require_system_program(system_program_ai)?;

    let (pool_creator, _created_slot) = load_pool_creator_and_slot(program_id, pool_ai)?;
    if pool_creator != *creator.key {
        return Err(EdgeAmmError::Unauthorized.into());
    }

    let (expected_fs, fs_bump) = fee_sharing_pda(program_id, pool_ai.key);
    if fs_ai.key != &expected_fs {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (vault_key, vault_bump) = pool_creator_vault_pda(program_id, pool_ai.key);

    // Optional accounts[4] = pool_creator_vault PDA: seed to rent-exempt minimum so
    // small creator fee deposits can never land in 1..rent_min-1 lamports.
    if accounts.len() > 4 {
        let vault_ai = account(accounts, 4)?;
        if vault_ai.key != &vault_key
            || vault_ai.owner != &system_program::ID
            || !vault_ai.data_is_empty()
        {
            return Err(EdgeAmmError::BadPda.into());
        }
        let rent_min = Rent::get()?.minimum_balance(0);
        let topup = rent_min.saturating_sub(vault_ai.lamports());
        if topup > 0 {
            system_transfer(creator, vault_ai, system_program_ai, topup, None)?;
        }
    }

    let total_distributed = if fs_ai.owner == program_id && !fs_ai.data_is_empty() {
        let existing = FeeSharingConfig::unpack(&fs_ai.data.borrow())
            .map_err(|_| EdgeAmmError::BadFeeSharingConfig)?;
        if existing.bump != fs_bump
            || existing.pool != *pool_ai.key
            || existing.creator != *creator.key
        {
            return Err(EdgeAmmError::BadFeeSharingConfig.into());
        }
        existing.total_distributed
    } else {
        let fs_seeds: &[&[u8]] = &[PQ_FEE_SHARE_SEED, pool_ai.key.as_ref(), &[fs_bump]];
        create_program_account_signed(
            creator,
            fs_ai,
            system_program_ai,
            program_id,
            FEE_SHARE_SIZE,
            fs_seeds,
        )?;
        0
    };

    let cfg = FeeSharingConfig {
        pool: *pool_ai.key,
        creator: *creator.key,
        num_shares: args.num_shares,
        shares: args.shares,
        total_distributed,
        bump: fs_bump,
        vault_bump,
        pad: [0u8; 3],
    };
    cfg.pack(&mut fs_ai.data.borrow_mut())?;
    set_pool_fee_sharing_active(program_id, pool_ai, true)?;

    solana_program::msg!(
        "PQ_FEE_SHARE_SET:{}:{}:{}",
        pool_ai.key,
        creator.key,
        args.num_shares
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 15 - DistributeSharedCreatorFees (permissionless crank)
// ---------------------------------------------------------------------------

#[inline(never)]
fn distribute_shared_creator_fees(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    parse_distribute_shared_creator_fees(rest)?;

    let fs_ai = account(accounts, 0)?;
    let vault_ai = account(accounts, 1)?;
    let system_program_ai = account(accounts, 2)?;
    require_system_program(system_program_ai)?;

    if fs_ai.owner != program_id {
        return Err(EdgeAmmError::BadFeeSharingConfig.into());
    }
    let mut cfg = FeeSharingConfig::unpack(&fs_ai.data.borrow())
        .map_err(|_| EdgeAmmError::BadFeeSharingConfig)?;
    let (expected_fs, fs_bump) = fee_sharing_pda(program_id, &cfg.pool);
    if fs_ai.key != &expected_fs || cfg.bump != fs_bump {
        return Err(EdgeAmmError::BadPda.into());
    }
    let num_shares = cfg.num_shares as usize;
    if num_shares == 0 || num_shares > MAX_FEE_SHARES {
        return Err(EdgeAmmError::BadFeeSharingConfig.into());
    }

    let (expected_vault, vault_bump) = pool_creator_vault_pda(program_id, &cfg.pool);
    if vault_ai.key != &expected_vault || cfg.vault_bump != vault_bump {
        return Err(EdgeAmmError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    let total = vault_ai.lamports();
    if total == 0 {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    // Validate all trailing recipient accounts match config order and are writable.
    if accounts.len() < 3 + num_shares {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    for i in 0..num_shares {
        let recipient = account(accounts, 3 + i)?;
        if recipient.key != &cfg.shares[i].recipient {
            return Err(EdgeAmmError::BadFeeSharingConfig.into());
        }
        if !recipient.is_writable {
            return Err(EdgeAmmError::InvalidConfig.into());
        }
    }

    let amounts = split_fee_shares(total, num_shares, &cfg.shares)?;
    let vault_seeds: &[&[u8]] = &[POOL_CREATOR_VAULT_SEED, cfg.pool.as_ref(), &[vault_bump]];
    for i in 0..num_shares {
        if amounts[i] > 0 {
            let recipient = account(accounts, 3 + i)?;
            system_transfer(
                vault_ai,
                recipient,
                system_program_ai,
                amounts[i],
                Some(vault_seeds),
            )?;
        }
    }

    cfg.total_distributed = cfg
        .total_distributed
        .checked_add(total)
        .ok_or(EdgeAmmError::MathOverflow)?;
    cfg.pack(&mut fs_ai.data.borrow_mut())?;

    solana_program::msg!(
        "PQ_FEE_SHARE_DISTRIBUTED:{}:{}:{}",
        cfg.pool,
        total,
        num_shares
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 16 - AccrueOrClaimCashback (off-curve ML-DSA-44 safe)
// ---------------------------------------------------------------------------

#[inline(never)]
fn accrue_or_claim_cashback(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_accrue_or_claim_cashback(rest)?;

    if args.mode == 0 {
        let funder = account(accounts, 0)?;
        let trader = account(accounts, 1)?;
        let cashback_ai = account(accounts, 2)?;
        let system_program_ai = account(accounts, 3)?;

        if !funder.is_signer {
            return Err(EdgeAmmError::Unauthorized.into());
        }
        require_system_program(system_program_ai)?;

        let (expected_cb, _cb_bump) = cashback_pda(program_id, trader.key);
        if cashback_ai.key != &expected_cb {
            return Err(EdgeAmmError::BadPda.into());
        }
        if cashback_ai.owner != &system_program::ID || !cashback_ai.data_is_empty() {
            return Err(EdgeAmmError::InvalidVault.into());
        }

        let rent_min = Rent::get()?.minimum_balance(0);
        check_vault_credit_rent_safe(cashback_ai.lamports(), args.amount_lamports, rent_min)?;
        system_transfer(
            funder,
            cashback_ai,
            system_program_ai,
            args.amount_lamports,
            None,
        )?;
        solana_program::msg!(
            "PQ_CASHBACK_ACCRUED:{}:{}",
            trader.key,
            args.amount_lamports
        );
    } else {
        let trader = account(accounts, 0)?;
        let cashback_ai = account(accounts, 1)?;
        let system_program_ai = account(accounts, 2)?;

        if !trader.is_signer {
            return Err(EdgeAmmError::Unauthorized.into());
        }
        require_system_program(system_program_ai)?;

        let (expected_cb, cb_bump) = cashback_pda(program_id, trader.key);
        if cashback_ai.key != &expected_cb {
            return Err(EdgeAmmError::BadPda.into());
        }
        if cashback_ai.owner != &system_program::ID || !cashback_ai.data_is_empty() {
            return Err(EdgeAmmError::InvalidVault.into());
        }

        let lamports = cashback_ai.lamports();
        if lamports == 0 {
            return Err(EdgeAmmError::InsufficientVault.into());
        }

        let cb_seeds: &[&[u8]] = &[PQ_CASHBACK_SEED, trader.key.as_ref(), &[cb_bump]];
        system_transfer(cashback_ai, trader, system_program_ai, lamports, Some(cb_seeds))?;
        solana_program::msg!("PQ_CASHBACK_CLAIMED:{}:{}", trader.key, lamports);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 17 - ConfigureBlock0Tax (anti-sniper burn tax within created_slot + 2)
// ---------------------------------------------------------------------------

#[inline(never)]
fn configure_block0_tax(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_configure_block0_tax(rest)?;

    let creator = account(accounts, 0)?;
    let pool_ai = account(accounts, 1)?;
    let b0_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !creator.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    require_system_program(system_program_ai)?;

    let (pool_creator, created_slot) = load_pool_creator_and_slot(program_id, pool_ai)?;
    if pool_creator != *creator.key {
        return Err(EdgeAmmError::Unauthorized.into());
    }

    let slot = Clock::get()?.slot;
    if slot > created_slot.saturating_add(BLOCK0_CONFIG_GRACE_SLOTS) {
        return Err(EdgeAmmError::Block0WindowExpired.into());
    }

    let (expected_b0, b0_bump) = block0_tax_pda(program_id, pool_ai.key);
    if b0_ai.key != &expected_b0 {
        return Err(EdgeAmmError::BadPda.into());
    }

    if b0_ai.owner == program_id && !b0_ai.data_is_empty() {
        let existing = Block0TaxConfig::unpack(&b0_ai.data.borrow())
            .map_err(|_| EdgeAmmError::InvalidBlock0Tax)?;
        if existing.bump != b0_bump || existing.pool != *pool_ai.key {
            return Err(EdgeAmmError::InvalidBlock0Tax.into());
        }
    } else {
        let b0_seeds: &[&[u8]] = &[PQ_BLOCK0_TAX_SEED, pool_ai.key.as_ref(), &[b0_bump]];
        create_program_account_signed(
            creator,
            b0_ai,
            system_program_ai,
            program_id,
            BLOCK0_TAX_SIZE,
            b0_seeds,
        )?;
    }

    let cfg = Block0TaxConfig {
        pool: *pool_ai.key,
        extra_burn_bps: args.extra_burn_bps,
        window_slots: args.window_slots,
        created_slot,
        bump: b0_bump,
        reserved: [0u8; 12],
    };
    cfg.pack(&mut b0_ai.data.borrow_mut())?;
    set_pool_block0_tax(program_id, pool_ai, args.extra_burn_bps, args.window_slots)?;

    solana_program::msg!(
        "PQ_BLOCK0_TAX_SET:{}:{}:{}",
        pool_ai.key,
        args.extra_burn_bps,
        args.window_slots
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 18 - TransferFeeAuthority (creator handoff / permanent lock / protocol CTO)
// ---------------------------------------------------------------------------

#[inline(never)]
fn transfer_fee_authority(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let new_authority = parse_transfer_fee_authority(rest)?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let pool_ai = account(accounts, 2)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    let config = load_config(program_id, config_ai)?;
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }

    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };

    let (old_creator, next_creator, next_locked) = if disc == POOL_DISCRIMINATOR {
        let mut pool = Pool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = pool_pda(program_id, &pool.mint);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        let old = pool.creator;
        let (next, locked) = resolve_fee_authority_update(
            authority.key,
            &old,
            &config.authority,
            pool.fee_authority_locked(),
            &new_authority,
        )?;
        pool.creator = next;
        pool.set_fee_authority_locked(locked);
        pool.pack(&mut pool_ai.data.borrow_mut())?;
        (old, next, locked)
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let mut pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = amm_pool_pda(program_id, &pool.mint, pool.pool_index);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        let old = pool.creator;
        let (next, locked) = resolve_fee_authority_update(
            authority.key,
            &old,
            &config.authority,
            pool.fee_authority_locked(),
            &new_authority,
        )?;
        pool.creator = next;
        pool.set_fee_authority_locked(locked);
        pool.pack(&mut pool_ai.data.borrow_mut())?;
        (old, next, locked)
    } else {
        return Err(EdgeAmmError::BadPool.into());
    };

    // Update optional trailing FeeSharingConfig / CreatorFeeConfig PDA creator field.
    for opt_ai in accounts.iter().skip(3) {
        if opt_ai.owner != program_id || opt_ai.data_is_empty() || new_authority == Pubkey::default()
        {
            continue;
        }
        let opt_disc: [u8; 8] = {
            let d = opt_ai.data.borrow();
            if d.len() < 8 {
                continue;
            }
            d[0..8].try_into().unwrap()
        };
        if opt_disc == FEE_SHARE_DISCRIMINATOR {
            if !opt_ai.is_writable {
                return Err(EdgeAmmError::InvalidConfig.into());
            }
            let (expected_fs, fs_bump) = fee_sharing_pda(program_id, pool_ai.key);
            if opt_ai.key != &expected_fs {
                return Err(EdgeAmmError::BadPda.into());
            }
            let mut fs = FeeSharingConfig::unpack(&opt_ai.data.borrow())
                .map_err(|_| EdgeAmmError::BadFeeSharingConfig)?;
            if fs.bump != fs_bump || fs.pool != *pool_ai.key {
                return Err(EdgeAmmError::BadFeeSharingConfig.into());
            }
            fs.creator = next_creator;
            fs.pack(&mut opt_ai.data.borrow_mut())?;
        } else if opt_disc == CREATOR_FEE_DISCRIMINATOR {
            if !opt_ai.is_writable {
                return Err(EdgeAmmError::InvalidConfig.into());
            }
            let (expected_cf, cf_bump) = creator_fee_pda(program_id, pool_ai.key);
            if opt_ai.key != &expected_cf {
                return Err(EdgeAmmError::BadPda.into());
            }
            let mut cf = CreatorFeeConfig::unpack(&opt_ai.data.borrow())
                .map_err(|_| EdgeAmmError::BadCreatorFeeConfig)?;
            if cf.bump != cf_bump {
                return Err(EdgeAmmError::BadCreatorFeeConfig.into());
            }
            let (_cv, cv_bump) = creator_vault_pda(program_id, &next_creator);
            cf.creator = next_creator;
            cf.vault_bump = cv_bump;
            cf.pack(&mut opt_ai.data.borrow_mut())?;
        }
    }

    solana_program::msg!(
        "PQ_FEE_AUTH_UPDATED:{}:{}:{}:{}",
        pool_ai.key,
        old_creator,
        next_creator,
        u8::from(next_locked)
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 19 - EnableHolderRewards (irreversible, routes creator fees to holders vault)
// ---------------------------------------------------------------------------

#[inline(never)]
fn enable_holder_rewards(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    parse_empty_args(rest)?;

    let authority = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let pool_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !authority.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if !pool_ai.is_writable {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    require_system_program(system_program_ai)?;

    let config = load_config(program_id, config_ai)?;
    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }

    let (expected_vault, _vault_bump) = holder_rewards_vault_pda(program_id, pool_ai.key);
    if vault_ai.key != &expected_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };

    if disc == POOL_DISCRIMINATOR {
        let mut pool = Pool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = pool_pda(program_id, &pool.mint);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        let is_cto = *authority.key == config.authority;
        if !is_cto && *authority.key != pool.creator {
            return Err(EdgeAmmError::Unauthorized.into());
        }
        if !is_cto && pool.fee_authority_locked() {
            return Err(EdgeAmmError::FeeAuthorityLocked.into());
        }
        if pool.holder_rewards_active() {
            return Err(EdgeAmmError::HolderRewardsAlreadyEnabled.into());
        }
        pool.set_holder_rewards_active(true);
        pool.pack(&mut pool_ai.data.borrow_mut())?;
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let mut pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = amm_pool_pda(program_id, &pool.mint, pool.pool_index);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        let is_cto = *authority.key == config.authority;
        if !is_cto && *authority.key != pool.creator {
            return Err(EdgeAmmError::Unauthorized.into());
        }
        if !is_cto && pool.fee_authority_locked() {
            return Err(EdgeAmmError::FeeAuthorityLocked.into());
        }
        if pool.holder_rewards_active() {
            return Err(EdgeAmmError::HolderRewardsAlreadyEnabled.into());
        }
        pool.set_holder_rewards_active(true);
        pool.pack(&mut pool_ai.data.borrow_mut())?;
    } else {
        return Err(EdgeAmmError::BadPool.into());
    }

    let rent_min = Rent::get()?.minimum_balance(0);
    let topup = rent_min.saturating_sub(vault_ai.lamports());
    if topup > 0 {
        system_transfer(authority, vault_ai, system_program_ai, topup, None)?;
    }

    solana_program::msg!("PQ_HOLDER_REWARDS_ENABLED:{}:{}", pool_ai.key, vault_ai.key);
    Ok(())
}

// ---------------------------------------------------------------------------
// 20 - DistributeHolderRewards (permissionless crank, keeps rent_min floor)
// ---------------------------------------------------------------------------

#[inline(never)]
fn distribute_holder_rewards(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_distribute_holder_rewards(rest)?;
    let num_holders = args.share_bps.len();

    let cranker = account(accounts, 0)?;
    let pool_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !cranker.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    if pool_ai.owner != program_id {
        return Err(EdgeAmmError::BadPool.into());
    }
    let disc: [u8; 8] = {
        let d = pool_ai.data.borrow();
        if d.len() < 8 {
            return Err(EdgeAmmError::BadPool.into());
        }
        d[0..8].try_into().unwrap()
    };
    let active = if disc == POOL_DISCRIMINATOR {
        let pool = Pool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = pool_pda(program_id, &pool.mint);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        pool.holder_rewards_active()
    } else if disc == AMM_POOL_DISCRIMINATOR {
        let pool = AmmPool::unpack(&pool_ai.data.borrow())?;
        let (expected, bump) = amm_pool_pda(program_id, &pool.mint, pool.pool_index);
        if pool_ai.key != &expected || pool.pool_bump != bump {
            return Err(EdgeAmmError::BadPda.into());
        }
        pool.holder_rewards_active()
    } else {
        return Err(EdgeAmmError::BadPool.into());
    };
    if !active {
        return Err(EdgeAmmError::HolderRewardsNotEnabled.into());
    }

    let (expected_vault, vault_bump) = holder_rewards_vault_pda(program_id, pool_ai.key);
    if vault_ai.key != &expected_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    if accounts.len() < 4 + num_holders {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    for i in 0..num_holders {
        let r = account(accounts, 4 + i)?;
        if *r.key == Pubkey::default() {
            return Err(EdgeAmmError::InvalidConfig.into());
        }
        if !r.is_writable {
            return Err(EdgeAmmError::InvalidConfig.into());
        }
        for j in 0..i {
            let prev = account(accounts, 4 + j)?;
            if prev.key == r.key {
                return Err(EdgeAmmError::DuplicateHolderRecipient.into());
            }
        }
    }

    let rent_min = Rent::get()?.minimum_balance(0);
    let distributable = vault_withdrawable_above_rent(vault_ai.lamports(), rent_min);
    if distributable == 0 {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    let amounts = split_holder_rewards(distributable, &args.share_bps)?;
    let vault_seeds: &[&[u8]] = &[PQ_HOLDER_REWARDS_SEED, pool_ai.key.as_ref(), &[vault_bump]];
    for i in 0..num_holders {
        if amounts[i] > 0 {
            let recipient = account(accounts, 4 + i)?;
            system_transfer(
                vault_ai,
                recipient,
                system_program_ai,
                amounts[i],
                Some(vault_seeds),
            )?;
        }
    }

    solana_program::msg!(
        "PQ_HOLDER_REWARDS_DISTRIBUTED:{}:{}:{}",
        pool_ai.key,
        distributable,
        num_holders
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 21 - InitOrSyncVolumeAccumulator (trader volume incentives)
// ---------------------------------------------------------------------------

#[inline(never)]
fn init_or_sync_volume_accumulator(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_init_or_sync_volume(rest)?;

    let signer = account(accounts, 0)?;
    let trader = account(accounts, 1)?;
    let acc_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !signer.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    if *trader.key == Pubkey::default() {
        return Err(EdgeAmmError::InvalidConfig.into());
    }
    require_system_program(system_program_ai)?;

    let (expected_acc, acc_bump) = user_volume_pda(program_id, trader.key);
    if acc_ai.key != &expected_acc {
        return Err(EdgeAmmError::BadPda.into());
    }
    let (expected_vault, _vault_bump) = incentive_vault_pda(program_id, trader.key);
    if vault_ai.key != &expected_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    let mut acc = if acc_ai.owner == program_id && !acc_ai.data_is_empty() {
        let existing = UserVolumeAccumulator::unpack(&acc_ai.data.borrow())
            .map_err(|_| EdgeAmmError::BadVolumeAccumulator)?;
        if existing.bump != acc_bump || existing.trader != *trader.key {
            return Err(EdgeAmmError::BadVolumeAccumulator.into());
        }
        existing
    } else {
        let acc_seeds: &[&[u8]] = &[PQ_USER_VOL_SEED, trader.key.as_ref(), &[acc_bump]];
        create_program_account_signed(
            signer,
            acc_ai,
            system_program_ai,
            program_id,
            USER_VOLUME_SIZE,
            acc_seeds,
        )?;
        UserVolumeAccumulator {
            trader: *trader.key,
            total_volume: 0,
            total_claimed: 0,
            claimable_lamports: 0,
            last_slot: 0,
            bump: acc_bump,
            pad: [0u8; 7],
        }
    };

    if args.reward_lamports > 0 {
        let rent_min = Rent::get()?.minimum_balance(0);
        check_vault_credit_rent_safe(vault_ai.lamports(), args.reward_lamports, rent_min)?;
        system_transfer(
            signer,
            vault_ai,
            system_program_ai,
            args.reward_lamports,
            None,
        )?;
    }

    acc.total_volume = acc
        .total_volume
        .checked_add(args.volume_delta)
        .ok_or(EdgeAmmError::MathOverflow)?;
    acc.claimable_lamports = acc
        .claimable_lamports
        .checked_add(args.reward_lamports)
        .ok_or(EdgeAmmError::MathOverflow)?;
    acc.last_slot = Clock::get()?.slot;
    acc.pack(&mut acc_ai.data.borrow_mut())?;

    solana_program::msg!(
        "PQ_VOLUME_SYNCED:{}:{}:{}",
        trader.key,
        args.volume_delta,
        args.reward_lamports
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 22 - ClaimVolumeIncentives (off-curve ML-DSA-44 safe, keeps rent_min floor)
// ---------------------------------------------------------------------------

#[inline(never)]
fn claim_volume_incentives(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    parse_empty_args(rest)?;

    let trader = account(accounts, 0)?;
    let acc_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !trader.is_signer {
        return Err(EdgeAmmError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let (expected_acc, acc_bump) = user_volume_pda(program_id, trader.key);
    if acc_ai.key != &expected_acc || acc_ai.owner != program_id {
        return Err(EdgeAmmError::BadVolumeAccumulator.into());
    }
    let mut acc = UserVolumeAccumulator::unpack(&acc_ai.data.borrow())
        .map_err(|_| EdgeAmmError::BadVolumeAccumulator)?;
    if acc.bump != acc_bump || acc.trader != *trader.key {
        return Err(EdgeAmmError::BadVolumeAccumulator.into());
    }

    let (expected_vault, vault_bump) = incentive_vault_pda(program_id, trader.key);
    if vault_ai.key != &expected_vault {
        return Err(EdgeAmmError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeAmmError::InvalidVault.into());
    }

    let rent_min = Rent::get()?.minimum_balance(0);
    let amount = vault_withdrawable_above_rent(vault_ai.lamports(), rent_min);
    if amount == 0 {
        return Err(EdgeAmmError::InsufficientVault.into());
    }

    let vault_seeds: &[&[u8]] = &[PQ_INCENTIVE_VAULT_SEED, trader.key.as_ref(), &[vault_bump]];
    system_transfer(vault_ai, trader, system_program_ai, amount, Some(vault_seeds))?;

    acc.total_claimed = acc
        .total_claimed
        .checked_add(amount)
        .ok_or(EdgeAmmError::MathOverflow)?;
    acc.claimable_lamports = 0;
    acc.last_slot = Clock::get()?.slot;
    acc.pack(&mut acc_ai.data.borrow_mut())?;

    solana_program::msg!("PQ_VOLUME_INCENTIVES_CLAIMED:{}:{}", trader.key, amount);
    Ok(())
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::compute_fee;

    fn sample_config() -> MarketConfig {
        MarketConfig {
            authority: Pubkey::new_from_array([1u8; 32]),
            launch_fee_lamports: 100_000_000,
            trade_fee_bps: 100,
            burn_share_bps: 5_000,
            graduation_edge_lamports: 50_000_000_000_000,
            virtual_edge_lamports: 15_000_000_000_000,
            total_markets: 0,
            total_volume_edge: 0,
            total_fees_collected: 0,
            total_fees_burned: 0,
            reserved: [0u8; 32],
            total_trades: 0,
            paused: 0,
            config_bump: 255,
            burn_bump: 254,
            treasury_bump: 253,
            pad: [0u8; 2],
        }
    }

    fn create_market_data(
        name: &[u8],
        symbol: &[u8],
        uri: &[u8],
        initial_buy: u64,
        min_out: u64,
    ) -> Vec<u8> {
        let mut d = Vec::new();
        d.push(name.len() as u8);
        d.extend_from_slice(name);
        d.push(symbol.len() as u8);
        d.extend_from_slice(symbol);
        d.push(uri.len() as u8);
        d.extend_from_slice(uri);
        d.extend_from_slice(&initial_buy.to_le_bytes());
        d.extend_from_slice(&min_out.to_le_bytes());
        d
    }

    #[test]
    fn parse_init_market_config_exact() {
        let mut d = Vec::new();
        d.extend_from_slice(&100_000_000u64.to_le_bytes());
        d.extend_from_slice(&100u16.to_le_bytes());
        d.extend_from_slice(&5_000u16.to_le_bytes());
        d.extend_from_slice(&50_000_000_000_000u64.to_le_bytes());
        d.extend_from_slice(&15_000_000_000_000u64.to_le_bytes());
        assert_eq!(d.len(), 28);
        let parsed = parse_init_market_config(&d).unwrap();
        assert_eq!(
            parsed,
            InitMarketConfigArgs {
                launch_fee_lamports: 100_000_000,
                trade_fee_bps: 100,
                burn_share_bps: 5_000,
                graduation_edge_lamports: 50_000_000_000_000,
                virtual_edge_lamports: 15_000_000_000_000,
            }
        );
        assert!(parse_init_market_config(&d[..27]).is_err());
        assert!(parse_init_market_config(&[d, vec![0]].concat()).is_err());
    }

    #[test]
    fn parse_create_market_valid_and_exact_consumption() {
        let data = create_market_data(
            b"Edgenet Token",
            b"EDGE",
            b"https://pqsol.xyz/m/1",
            5_000_000,
            123,
        );
        let parsed = parse_create_market(&data).unwrap();
        assert_eq!(parsed.name, b"Edgenet Token");
        assert_eq!(parsed.symbol, b"EDGE");
        assert_eq!(parsed.uri, b"https://pqsol.xyz/m/1");
        assert_eq!(parsed.initial_buy_edge_lamports, 5_000_000);
        assert_eq!(parsed.min_tokens_out, 123);

        // Zero-length metadata is accepted, empty trailing buy is zero.
        let empty = create_market_data(b"", b"", b"", 0, 0);
        let parsed = parse_create_market(&empty).unwrap();
        assert!(parsed.name.is_empty() && parsed.symbol.is_empty() && parsed.uri.is_empty());

        // Trailing bytes rejected.
        let mut extra = data.clone();
        extra.push(0);
        assert!(parse_create_market(&extra).is_err());
        // Truncated.
        assert!(parse_create_market(&data[..data.len() - 17]).is_err());
        assert!(parse_create_market(&[]).is_err());
    }

    #[test]
    fn parse_create_market_rejects_bad_metadata() {
        // Name over 32 bytes.
        let long_name = vec![b'A'; 33];
        assert_eq!(
            parse_create_market(&create_market_data(&long_name, b"SYM", b"", 0, 0)),
            Err(EdgeAmmError::InvalidMetadata.into())
        );
        // Symbol over 10 bytes.
        let long_symbol = vec![b'S'; 11];
        assert_eq!(
            parse_create_market(&create_market_data(b"Name", &long_symbol, b"", 0, 0)),
            Err(EdgeAmmError::InvalidMetadata.into())
        );
        // URI over 128 bytes.
        let long_uri = vec![b'u'; 129];
        assert_eq!(
            parse_create_market(&create_market_data(b"Name", b"SYM", &long_uri, 0, 0)),
            Err(EdgeAmmError::InvalidMetadata.into())
        );
        // Non-UTF8 metadata.
        assert_eq!(
            parse_create_market(&create_market_data(&[0xff, 0xfe], b"SYM", b"", 0, 0)),
            Err(EdgeAmmError::InvalidMetadata.into())
        );
        // Length prefix longer than remaining bytes.
        let truncated = vec![10u8, b'a', b'b'];
        assert!(parse_create_market(&truncated).is_err());
    }

    #[test]
    fn parse_buy_sell_withdraw_exact_layouts() {
        let mut buy_data = Vec::new();
        buy_data.extend_from_slice(&5_000_000u64.to_le_bytes());
        buy_data.extend_from_slice(&1_234u64.to_le_bytes());
        assert_eq!(
            parse_buy(&buy_data).unwrap(),
            BuyArgs {
                edge_in_lamports: 5_000_000,
                min_tokens_out: 1_234,
            }
        );
        assert!(parse_buy(&buy_data[..15]).is_err());
        assert!(parse_buy(&[buy_data.clone(), vec![0]].concat()).is_err());

        let mut sell_data = Vec::new();
        sell_data.extend_from_slice(&777u64.to_le_bytes());
        sell_data.extend_from_slice(&888u64.to_le_bytes());
        assert_eq!(
            parse_sell(&sell_data).unwrap(),
            SellArgs {
                tokens_in: 777,
                min_edge_out_lamports: 888,
            }
        );
        assert!(parse_sell(&sell_data[..15]).is_err());
        assert!(parse_sell(&[sell_data, vec![0]].concat()).is_err());

        let amount = 4_000_000u64.to_le_bytes().to_vec();
        assert_eq!(parse_withdraw_treasury(&amount), Ok(4_000_000));
        assert!(parse_withdraw_treasury(&amount[..7]).is_err());
        assert!(parse_withdraw_treasury(&[amount, vec![0]].concat()).is_err());
    }

    #[test]
    fn config_param_validation() {
        assert_eq!(validate_config_params(100, 5_000, 1, 1), Ok(()));
        assert_eq!(validate_config_params(500, 10_000, 1, 1), Ok(()));
        assert_eq!(
            validate_config_params(501, 5_000, 1, 1),
            Err(EdgeAmmError::InvalidConfig)
        );
        assert_eq!(
            validate_config_params(100, 10_001, 1, 1),
            Err(EdgeAmmError::InvalidConfig)
        );
        assert_eq!(
            validate_config_params(100, 5_000, 0, 1),
            Err(EdgeAmmError::InvalidConfig)
        );
        assert_eq!(
            validate_config_params(100, 5_000, 1, 0),
            Err(EdgeAmmError::InvalidConfig)
        );
    }

    #[test]
    fn paused_guard() {
        let mut config = sample_config();
        assert_eq!(ensure_not_paused(&config), Ok(()));
        config.paused = 1;
        assert_eq!(ensure_not_paused(&config), Err(EdgeAmmError::Paused));
        config.paused = 2;
        assert_eq!(ensure_not_paused(&config), Err(EdgeAmmError::Paused));
    }

    #[test]
    fn default_config_values_match_contract() {
        let mut d = Vec::new();
        d.extend_from_slice(&1_000_000_000_000u64.to_le_bytes());
        d.extend_from_slice(&100u16.to_le_bytes());
        d.extend_from_slice(&8_000u16.to_le_bytes());
        d.extend_from_slice(&500_000_000_000_000u64.to_le_bytes());
        d.extend_from_slice(&150_000_000_000_000u64.to_le_bytes());
        let parsed = parse_init_market_config(&d).unwrap();
        assert_eq!(validate_config_params(parsed.trade_fee_bps, parsed.burn_share_bps, parsed.graduation_edge_lamports, parsed.virtual_edge_lamports), Ok(()));
        assert_eq!(parsed.launch_fee_lamports, 1_000_000_000_000);
        assert_eq!(parsed.trade_fee_bps, 100);
        assert_eq!(parsed.burn_share_bps, 8_000);
        assert_eq!(parsed.graduation_edge_lamports, 500_000_000_000_000);
        assert_eq!(parsed.virtual_edge_lamports, 150_000_000_000_000);
    }

    #[test]
    fn parse_update_market_config_exact_and_rejects_bad_paused() {
        let mut d = Vec::new();
        d.extend_from_slice(&2_500_000_000_000u64.to_le_bytes());
        d.extend_from_slice(&100u16.to_le_bytes());
        d.extend_from_slice(&8_000u16.to_le_bytes());
        d.extend_from_slice(&500_000_000_000_000u64.to_le_bytes());
        d.extend_from_slice(&150_000_000_000_000u64.to_le_bytes());
        d.push(1u8);
        let parsed = parse_update_market_config(&d).unwrap();
        assert_eq!(parsed.launch_fee_lamports, 2_500_000_000_000);
        assert_eq!(parsed.burn_share_bps, 8_000);
        assert_eq!(parsed.paused, 1);

        d[28] = 2u8;
        assert!(parse_update_market_config(&d).is_err());
        assert!(parse_update_market_config(&d[..28]).is_err());
    }

    #[test]
    fn launch_fee_split_uses_burn_share() {
        let (burn, treasury) = split_share(1_000_000_000_000, 8_000).unwrap();
        assert_eq!(burn, 800_000_000_000);
        assert_eq!(treasury, 200_000_000_000);
        let (burn, treasury) = split_share(100_000_000, 2_500).unwrap();
        assert_eq!(burn, 25_000_000);
        assert_eq!(treasury, 75_000_000);
        // Fee split totals always sum back to the fee.
        let fees = compute_fee(3_333_333, 100, 8_000).unwrap();
        assert_eq!(fees.burn_fee + fees.treasury_fee, fees.fee);
    }

    #[test]
    fn mint_burn_does_not_brick_market() {
        let mut mint = Mint {
            mint_authority: COption::None,
            supply: TOTAL_SUPPLY,
            decimals: TOKEN_DECIMALS,
            is_initialized: true,
            freeze_authority: COption::None,
        };
        assert!(validate_mint_state(&mint, TOTAL_SUPPLY).is_ok());

        // Holder burns 1 raw token: market must remain tradable.
        mint.supply = TOTAL_SUPPLY - 1;
        assert!(validate_mint_state(&mint, TOTAL_SUPPLY).is_ok());

        // Inflated supply or active mint authority must still be rejected.
        mint.supply = TOTAL_SUPPLY + 1;
        assert!(validate_mint_state(&mint, TOTAL_SUPPLY).is_err());
        mint.supply = TOTAL_SUPPLY;
        mint.mint_authority = COption::Some(Pubkey::new_unique());
        assert!(validate_mint_state(&mint, TOTAL_SUPPLY).is_err());
    }

    #[test]
    fn rotate_authority_validation() {
        let next = Pubkey::new_from_array([9u8; 32]);
        assert_eq!(parse_rotate_authority(next.as_ref()).unwrap(), next);
        assert_eq!(
            parse_rotate_authority(Pubkey::default().as_ref()),
            Err(EdgeAmmError::InvalidConfig.into())
        );
        assert_eq!(
            parse_rotate_authority(&[1u8; 31]),
            Err(EdgeAmmError::InvalidInstruction.into())
        );
    }

    #[test]
    fn parse_create_market_pq_valid_and_rejects_excess_fee() {
        let mut d = Vec::new();
        d.extend_from_slice(&42u64.to_le_bytes());
        d.push(4);
        d.extend_from_slice(b"Pump");
        d.push(3);
        d.extend_from_slice(b"PMP");
        d.push(11);
        d.extend_from_slice(b"https://x/1");
        d.extend_from_slice(&1_000_000u64.to_le_bytes());
        d.extend_from_slice(&500u64.to_le_bytes());
        d.extend_from_slice(&30u16.to_le_bytes());
        let p = parse_create_market_pq(&d).unwrap();
        assert_eq!(p.salt, 42);
        assert_eq!(p.name, b"Pump");
        assert_eq!(p.symbol, b"PMP");
        assert_eq!(p.uri, b"https://x/1");
        assert_eq!(p.initial_buy_edge_lamports, 1_000_000);
        assert_eq!(p.min_tokens_out, 500);
        assert_eq!(p.creator_fee_bps, 30);

        // Max allowed 100 bps passes; 101 bps fails.
        let mut max_ok = d.clone();
        let tail = max_ok.len() - 2;
        max_ok[tail..].copy_from_slice(&100u16.to_le_bytes());
        assert_eq!(parse_create_market_pq(&max_ok).unwrap().creator_fee_bps, 100);
        max_ok[tail..].copy_from_slice(&101u16.to_le_bytes());
        assert_eq!(
            parse_create_market_pq(&max_ok),
            Err(EdgeAmmError::CreatorFeeExceeded.into())
        );
        // Truncated or trailing bytes rejected.
        assert!(parse_create_market_pq(&d[..d.len() - 1]).is_err());
        let mut extra = d;
        extra.push(0);
        assert!(parse_create_market_pq(&extra).is_err());
    }

    #[test]
    fn parse_collect_create_amm_lp_multihop_and_amm_swap() {
        assert_eq!(parse_collect_creator_fee(&[]), Ok(()));
        assert!(parse_collect_creator_fee(&[0]).is_err());

        let mut cp = Vec::new();
        cp.extend_from_slice(&2u16.to_le_bytes());
        cp.extend_from_slice(&1_000_000u64.to_le_bytes());
        cp.extend_from_slice(&2_000_000u64.to_le_bytes());
        cp.extend_from_slice(&20u16.to_le_bytes());
        assert_eq!(
            parse_create_amm_pool(&cp).unwrap(),
            CreateAmmPoolArgs {
                pool_index: 2,
                base_amount_in: 1_000_000,
                quote_edge_in: 2_000_000,
                lp_fee_bps: 20,
            }
        );
        // lp_fee_bps > 300 rejected.
        let mut bad_cp = cp.clone();
        bad_cp[18..20].copy_from_slice(&301u16.to_le_bytes());
        assert_eq!(parse_create_amm_pool(&bad_cp), Err(EdgeAmmError::InvalidConfig.into()));
        // Zero base rejected.
        let mut zero_cp = cp;
        zero_cp[2..10].copy_from_slice(&0u64.to_le_bytes());
        assert_eq!(parse_create_amm_pool(&zero_cp), Err(EdgeAmmError::InvalidAmount.into()));

        let mut dep = Vec::new();
        dep.extend_from_slice(&100u64.to_le_bytes());
        dep.extend_from_slice(&200u64.to_le_bytes());
        dep.extend_from_slice(&300u64.to_le_bytes());
        assert_eq!(
            parse_deposit_liquidity(&dep).unwrap(),
            DepositLiquidityArgs {
                lp_tokens_out: 100,
                max_base_in: 200,
                max_quote_edge_in: 300,
            }
        );
        assert_eq!(
            parse_withdraw_liquidity(&dep).unwrap(),
            WithdrawLiquidityArgs {
                lp_tokens_in: 100,
                min_base_out: 200,
                min_quote_edge_out: 300,
            }
        );
        assert!(parse_deposit_liquidity(&dep[..23]).is_err());
        assert!(parse_withdraw_liquidity(&dep[..23]).is_err());

        let mut mh = Vec::new();
        mh.extend_from_slice(&500u64.to_le_bytes());
        mh.extend_from_slice(&1u64.to_le_bytes());
        assert_eq!(
            parse_multi_hop_swap(&mh).unwrap(),
            MultiHopSwapArgs {
                amount_in: 500,
                min_amount_out: 1,
            }
        );
        mh[8..16].copy_from_slice(&0u64.to_le_bytes());
        assert_eq!(parse_multi_hop_swap(&mh), Err(EdgeAmmError::InvalidAmount.into()));

        let mut sw = vec![1u8];
        sw.extend_from_slice(&1_000u64.to_le_bytes());
        sw.extend_from_slice(&50u64.to_le_bytes());
        assert_eq!(
            parse_amm_swap(&sw).unwrap(),
            AmmSwapArgs {
                is_buy: true,
                amount_in: 1_000,
                min_out: 50,
            }
        );
        sw[0] = 0;
        assert!(!parse_amm_swap(&sw).unwrap().is_buy);
        sw[0] = 2;
        assert!(parse_amm_swap(&sw).is_err());
    }

    #[test]
    fn parse_tags_14_to_17_valid_and_reject_invalid() {
        // Tag 14: SetCreatorFeeSharing
        let r1 = Pubkey::new_from_array([1u8; 32]);
        let r2 = Pubkey::new_from_array([2u8; 32]);
        let mut fs = vec![2u8];
        fs.extend_from_slice(r1.as_ref());
        fs.extend_from_slice(&6_000u16.to_le_bytes());
        fs.extend_from_slice(r2.as_ref());
        fs.extend_from_slice(&4_000u16.to_le_bytes());
        let parsed_fs = parse_set_creator_fee_sharing(&fs).unwrap();
        assert_eq!(parsed_fs.num_shares, 2);
        assert_eq!(parsed_fs.shares[0].recipient, r1);
        assert_eq!(parsed_fs.shares[0].share_bps, 6_000);
        assert_eq!(parsed_fs.shares[1].recipient, r2);
        assert_eq!(parsed_fs.shares[1].share_bps, 4_000);

        // Reject num_shares 0 or 6
        assert_eq!(
            parse_set_creator_fee_sharing(&[0u8]),
            Err(EdgeAmmError::BadFeeSharingConfig.into())
        );
        assert_eq!(
            parse_set_creator_fee_sharing(&[6u8]),
            Err(EdgeAmmError::BadFeeSharingConfig.into())
        );
        // Reject default recipient
        let mut bad_def = fs.clone();
        bad_def[1..33].copy_from_slice(&[0u8; 32]);
        assert_eq!(
            parse_set_creator_fee_sharing(&bad_def),
            Err(EdgeAmmError::BadFeeSharingConfig.into())
        );
        // Reject duplicate recipient
        let mut bad_dup = fs.clone();
        bad_dup[35..67].copy_from_slice(r1.as_ref());
        assert_eq!(
            parse_set_creator_fee_sharing(&bad_dup),
            Err(EdgeAmmError::DuplicateFeeRecipient.into())
        );
        // Reject sum != 10_000
        let mut bad_sum = fs.clone();
        bad_sum[67..69].copy_from_slice(&3_999u16.to_le_bytes());
        assert_eq!(
            parse_set_creator_fee_sharing(&bad_sum),
            Err(EdgeAmmError::InvalidFeeShareBps.into())
        );
        // Reject trailing byte
        let mut extra = fs;
        extra.push(0);
        assert!(parse_set_creator_fee_sharing(&extra).is_err());

        // Tag 15: DistributeSharedCreatorFees
        assert_eq!(parse_distribute_shared_creator_fees(&[]), Ok(()));
        assert!(parse_distribute_shared_creator_fees(&[1]).is_err());

        // Tag 16: AccrueOrClaimCashback
        let mut cb0 = vec![0u8];
        cb0.extend_from_slice(&500_000_000u64.to_le_bytes());
        assert_eq!(
            parse_accrue_or_claim_cashback(&cb0).unwrap(),
            AccrueOrClaimCashbackArgs {
                mode: 0,
                amount_lamports: 500_000_000,
            }
        );
        let mut cb0_zero = vec![0u8];
        cb0_zero.extend_from_slice(&0u64.to_le_bytes());
        assert_eq!(
            parse_accrue_or_claim_cashback(&cb0_zero),
            Err(EdgeAmmError::InvalidAmount.into())
        );
        let mut cb1 = vec![1u8];
        cb1.extend_from_slice(&0u64.to_le_bytes());
        assert_eq!(
            parse_accrue_or_claim_cashback(&cb1).unwrap(),
            AccrueOrClaimCashbackArgs {
                mode: 1,
                amount_lamports: 0,
            }
        );
        cb1[0] = 2;
        assert_eq!(
            parse_accrue_or_claim_cashback(&cb1),
            Err(EdgeAmmError::InvalidInstruction.into())
        );
        assert!(parse_accrue_or_claim_cashback(&cb0[..8]).is_err());

        // Tag 17: ConfigureBlock0Tax
        let mut b0 = Vec::new();
        b0.extend_from_slice(&5_000u16.to_le_bytes());
        b0.push(10u8);
        assert_eq!(
            parse_configure_block0_tax(&b0).unwrap(),
            ConfigureBlock0TaxArgs {
                extra_burn_bps: 5_000,
                window_slots: 10,
            }
        );
        let mut b0_bad_bps = Vec::new();
        b0_bad_bps.extend_from_slice(&5_001u16.to_le_bytes());
        b0_bad_bps.push(10u8);
        assert_eq!(
            parse_configure_block0_tax(&b0_bad_bps),
            Err(EdgeAmmError::InvalidBlock0Tax.into())
        );
        let mut b0_bad_win = Vec::new();
        b0_bad_win.extend_from_slice(&1_000u16.to_le_bytes());
        b0_bad_win.push(11u8);
        assert_eq!(
            parse_configure_block0_tax(&b0_bad_win),
            Err(EdgeAmmError::InvalidBlock0Tax.into())
        );
        assert!(parse_configure_block0_tax(&b0[..2]).is_err());
    }

    #[test]
    fn parse_tags_18_to_22_valid_and_reject_invalid() {
        // Tag 18: TransferFeeAuthority
        let next = Pubkey::new_from_array([7u8; 32]);
        assert_eq!(parse_transfer_fee_authority(next.as_ref()).unwrap(), next);
        assert_eq!(
            parse_transfer_fee_authority(Pubkey::default().as_ref()).unwrap(),
            Pubkey::default()
        );
        assert!(parse_transfer_fee_authority(&[1u8; 31]).is_err());

        // Tag 19 / 22 empty payload
        assert_eq!(parse_empty_args(&[]), Ok(()));
        assert!(parse_empty_args(&[0]).is_err());

        // Tag 20: DistributeHolderRewards
        let mut hr = vec![2u8];
        hr.extend_from_slice(&6_000u16.to_le_bytes());
        hr.extend_from_slice(&4_000u16.to_le_bytes());
        assert_eq!(
            parse_distribute_holder_rewards(&hr).unwrap().share_bps,
            vec![6_000, 4_000]
        );
        assert_eq!(
            parse_distribute_holder_rewards(&[0u8]),
            Err(EdgeAmmError::InvalidFeeShareBps.into())
        );
        assert_eq!(
            parse_distribute_holder_rewards(&[9u8]),
            Err(EdgeAmmError::InvalidFeeShareBps.into())
        );
        let mut bad_sum = vec![1u8];
        bad_sum.extend_from_slice(&9_999u16.to_le_bytes());
        assert_eq!(
            parse_distribute_holder_rewards(&bad_sum),
            Err(EdgeAmmError::InvalidFeeShareBps.into())
        );

        // Tag 21: InitOrSyncVolumeAccumulator
        let mut vol = Vec::new();
        vol.extend_from_slice(&50_000_000_000u64.to_le_bytes());
        vol.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        assert_eq!(
            parse_init_or_sync_volume(&vol).unwrap(),
            InitOrSyncVolumeArgs {
                volume_delta: 50_000_000_000,
                reward_lamports: 1_000_000_000,
            }
        );
        assert!(parse_init_or_sync_volume(&vol[..15]).is_err());
    }
}

