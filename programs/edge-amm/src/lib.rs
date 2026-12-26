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
    active_reserves, advance_graduation, apply_buy, apply_config_launch, apply_config_trade,
    apply_sell, buy_quote, ensure_min_output, sell_quote, split_share, BuyQuote, SellQuote,
};
use state::{
    burn_sink_pda, config_pda, edge_vault_pda, pool_pda, token_vault_pda, treasury_pda,
    MarketConfig, Pool, CONFIG_SEED, CONFIG_SIZE, EDGE_VAULT_SEED,
    INITIAL_REAL_TOKEN_RESERVES, INITIAL_VIRTUAL_TOKEN_RESERVES, MAX_BURN_SHARE_BPS, MAX_NAME_LEN,
    MAX_SYMBOL_LEN, MAX_TRADE_FEE_BPS, MAX_URI_LEN, POOL_SEED, POOL_SIZE, TOKEN_DECIMALS,
    TOKEN_VAULT_SEED, TOTAL_SUPPLY, TREASURY_SEED,
};

pub const TAG_INIT_MARKET_CONFIG: u8 = 0;
pub const TAG_CREATE_MARKET: u8 = 1;
pub const TAG_BUY: u8 = 2;
pub const TAG_SELL: u8 = 3;
pub const TAG_WITHDRAW_TREASURY: u8 = 4;
pub const TAG_UPDATE_MARKET_CONFIG: u8 = 5;
pub const TAG_ROTATE_AUTHORITY: u8 = 6;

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
    if edge_vault_ai.lamports() < quote.gross_edge_out {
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

    let (quote, graduated_now) = execute_buy_inner(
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
        args.edge_in_lamports,
        args.min_tokens_out,
    )?;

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
    let quote = execute_sell_inner(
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
    )?;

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
}

