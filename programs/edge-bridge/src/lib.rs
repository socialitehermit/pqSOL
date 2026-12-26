#![allow(unexpected_cfgs)]

//! `edge-bridge`: 2-of-2 native `$EDGE` bridge custody program for Edgenet L1.
//!
//! Instruction tags (see CONTRACT.md):
//!   0 InitBridge         [0, mainnet_mint:32, max_release:u64, max_return:u64]
//!   1 ReleaseToEdgenet   [1, deposit_id:32, amount_lamports:u64]
//!   2 ReturnToMainnet    [2, amount_lamports:u64, mainnet_recipient:32]
//!   3 UpdateConfig       [3, paused:u8, max_release:u64, max_return:u64,
//!                         mainnet_mint:32]
//!   4 RotateAuthority    [4, new_authority:32, new_cosigner:32]
//!
//! `BridgeVault` is a System-Program-owned PDA holding native lamports; the
//! program moves lamports out of it with `invoke_signed` using the vault seed.

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    system_program,
    sysvar::Sysvar,
};

pub mod state;
use state::{
    config_pda, deposit_pda, lamports_to_spl_raw, vault_pda, BridgeConfig, ProcessedDeposit,
    CONFIG_SEED, CONFIG_SIZE, DEPOSIT_SEED, DEPOSIT_SIZE, MIN_BRIDGE_LAMPORTS, VAULT_SEED,
};

pub const TAG_INIT_BRIDGE: u8 = 0;
pub const TAG_RELEASE_TO_EDGENET: u8 = 1;
pub const TAG_RETURN_TO_MAINNET: u8 = 2;
pub const TAG_UPDATE_CONFIG: u8 = 3;
pub const TAG_ROTATE_AUTHORITY: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum EdgeBridgeError {
    Unauthorized = 6000,
    BadPda = 6001,
    BadConfig = 6002,
    AlreadyInitialized = 6003,
    Paused = 6004,
    AmountTooSmall = 6005,
    AmountNotDivisible = 6006,
    AmountExceedsMax = 6007,
    AlreadyProcessed = 6008,
    InsufficientVault = 6009,
    MathOverflow = 6010,
    InvalidArgument = 6011,
    InvalidInstruction = 6012,
}

impl From<EdgeBridgeError> for ProgramError {
    fn from(e: EdgeBridgeError) -> Self {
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
        TAG_INIT_BRIDGE => init_bridge(program_id, accounts, rest),
        TAG_RELEASE_TO_EDGENET => release_to_edgenet(program_id, accounts, rest),
        TAG_RETURN_TO_MAINNET => return_to_mainnet(program_id, accounts, rest),
        TAG_UPDATE_CONFIG => update_config(program_id, accounts, rest),
        TAG_ROTATE_AUTHORITY => rotate_authority(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// instruction data parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InitBridgeArgs {
    pub mainnet_mint: Pubkey,
    pub max_release_lamports: u64,
    pub max_return_lamports: u64,
}

pub fn parse_init_bridge(d: &[u8]) -> Result<InitBridgeArgs, ProgramError> {
    if d.len() != 48 {
        return Err(EdgeBridgeError::InvalidInstruction.into());
    }
    Ok(InitBridgeArgs {
        mainnet_mint: Pubkey::new_from_array(d[0..32].try_into().unwrap()),
        max_release_lamports: u64::from_le_bytes(d[32..40].try_into().unwrap()),
        max_return_lamports: u64::from_le_bytes(d[40..48].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReleaseArgs {
    pub deposit_id: [u8; 32],
    pub amount_lamports: u64,
}

pub fn parse_release(d: &[u8]) -> Result<ReleaseArgs, ProgramError> {
    if d.len() != 40 {
        return Err(EdgeBridgeError::InvalidInstruction.into());
    }
    Ok(ReleaseArgs {
        deposit_id: d[0..32].try_into().unwrap(),
        amount_lamports: u64::from_le_bytes(d[32..40].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReturnArgs {
    pub amount_lamports: u64,
    pub mainnet_recipient: Pubkey,
}

pub fn parse_return(d: &[u8]) -> Result<ReturnArgs, ProgramError> {
    if d.len() != 40 {
        return Err(EdgeBridgeError::InvalidInstruction.into());
    }
    Ok(ReturnArgs {
        amount_lamports: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        mainnet_recipient: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UpdateConfigArgs {
    pub paused: u8,
    pub max_release_lamports: u64,
    pub max_return_lamports: u64,
    pub mainnet_mint: Pubkey,
}

pub fn parse_update_config(d: &[u8]) -> Result<UpdateConfigArgs, ProgramError> {
    if d.len() != 49 {
        return Err(EdgeBridgeError::InvalidInstruction.into());
    }
    Ok(UpdateConfigArgs {
        paused: d[0],
        max_release_lamports: u64::from_le_bytes(d[1..9].try_into().unwrap()),
        max_return_lamports: u64::from_le_bytes(d[9..17].try_into().unwrap()),
        mainnet_mint: Pubkey::new_from_array(d[17..49].try_into().unwrap()),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RotateAuthorityArgs {
    pub new_authority: Pubkey,
    pub new_cosigner: Pubkey,
}

pub fn parse_rotate_authority(d: &[u8]) -> Result<RotateAuthorityArgs, ProgramError> {
    if d.len() != 64 {
        return Err(EdgeBridgeError::InvalidInstruction.into());
    }
    Ok(RotateAuthorityArgs {
        new_authority: Pubkey::new_from_array(d[0..32].try_into().unwrap()),
        new_cosigner: Pubkey::new_from_array(d[32..64].try_into().unwrap()),
    })
}

pub fn validate_new_authorities(
    new_authority: &Pubkey,
    new_cosigner: &Pubkey,
) -> Result<(), EdgeBridgeError> {
    if *new_authority == Pubkey::default() || *new_cosigner == Pubkey::default() {
        return Err(EdgeBridgeError::InvalidArgument);
    }
    if new_authority == new_cosigner {
        return Err(EdgeBridgeError::InvalidArgument);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// pure validation helpers (unit-tested)
// ---------------------------------------------------------------------------

/// Validates bridge amount rules and returns the 6-decimal SPL raw amount.
pub fn validate_bridge_amount(amount: u64, max: u64) -> Result<u64, EdgeBridgeError> {
    if amount < MIN_BRIDGE_LAMPORTS {
        return Err(EdgeBridgeError::AmountTooSmall);
    }
    if amount % 1_000 != 0 {
        return Err(EdgeBridgeError::AmountNotDivisible);
    }
    if amount > max {
        return Err(EdgeBridgeError::AmountExceedsMax);
    }
    Ok(lamports_to_spl_raw(amount))
}

/// Enforces the 2-of-2 signer tuple against the stored config.
pub fn validate_authorities(
    authority: &Pubkey,
    cosigner: &Pubkey,
    authority_signed: bool,
    cosigner_signed: bool,
    config: &BridgeConfig,
) -> Result<(), EdgeBridgeError> {
    if !authority_signed || !cosigner_signed {
        return Err(EdgeBridgeError::Unauthorized);
    }
    if authority == cosigner {
        return Err(EdgeBridgeError::InvalidArgument);
    }
    if config.authority != *authority || config.cosigner != *cosigner {
        return Err(EdgeBridgeError::Unauthorized);
    }
    Ok(())
}

pub fn ensure_not_paused(config: &BridgeConfig) -> Result<(), EdgeBridgeError> {
    if config.paused != 0 {
        return Err(EdgeBridgeError::Paused);
    }
    Ok(())
}

pub fn accumulate_release(
    total_released: u64,
    release_count: u64,
    amount: u64,
) -> Result<(u64, u64), EdgeBridgeError> {
    let total = total_released
        .checked_add(amount)
        .ok_or(EdgeBridgeError::MathOverflow)?;
    let count = release_count
        .checked_add(1)
        .ok_or(EdgeBridgeError::MathOverflow)?;
    Ok((total, count))
}

pub fn accumulate_return(total_returned: u64, amount: u64) -> Result<u64, EdgeBridgeError> {
    total_returned
        .checked_add(amount)
        .ok_or(EdgeBridgeError::MathOverflow.into())
}

/// A deposit PDA is fresh when it is System-owned with empty data. A
/// pre-funded (dust) System account is still fresh; the dust-safe initializer
/// tops it up to rent before allocating. A program-owned or non-empty account
/// means the deposit was processed.
pub fn deposit_is_fresh(
    owner: &Pubkey,
    _lamports: u64,
    data_is_empty: bool,
    _program_id: &Pubkey,
) -> Result<(), EdgeBridgeError> {
    if owner != &system_program::ID || !data_is_empty {
        return Err(EdgeBridgeError::AlreadyProcessed);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// account helpers
// ---------------------------------------------------------------------------

fn account<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    i: usize,
) -> Result<&'a AccountInfo<'info>, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(EdgeBridgeError::BadPda.into());
    }
    Ok(())
}

fn load_config(
    program_id: &Pubkey,
    ai: &AccountInfo,
) -> Result<BridgeConfig, ProgramError> {
    let (expected, bump) = config_pda(program_id);
    if ai.key != &expected {
        return Err(EdgeBridgeError::BadPda.into());
    }
    if ai.owner != program_id {
        return Err(EdgeBridgeError::BadConfig.into());
    }
    let config = BridgeConfig::unpack(&ai.data.borrow())?;
    if config.config_bump != bump {
        return Err(EdgeBridgeError::BadPda.into());
    }
    Ok(config)
}

fn write_config(ai: &AccountInfo, config: &BridgeConfig) -> ProgramResult {
    config.pack(&mut ai.data.borrow_mut())
}

/// Re-derives the canonical vault PDA and checks the stored bump and
/// System-Program ownership.
fn check_vault(
    program_id: &Pubkey,
    ai: &AccountInfo,
    stored_vault_bump: u8,
) -> Result<u8, ProgramError> {
    let (expected, bump) = vault_pda(program_id);
    if ai.key != &expected || stored_vault_bump != bump {
        return Err(EdgeBridgeError::BadPda.into());
    }
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(EdgeBridgeError::BadPda.into());
    }
    Ok(bump)
}

/// Dust-safe PDA initialization: top up any pre-funded lamports to rent, then
/// allocate and assign with the PDA signer seeds. Unlike `create_account`, this
/// tolerates a third party pre-funding the PDA with 1 lamport.
fn create_program_account<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_system_program(system_program_ai)?;
    let rent_min = Rent::get()?.minimum_balance(space);
    let current = target.lamports();
    if current < rent_min {
        system_transfer(
            payer,
            target,
            system_program_ai,
            rent_min - current,
            None,
        )?;
    }
    let allocate_ix = system_instruction::allocate(target.key, space as u64);
    invoke_signed(
        &allocate_ix,
        &[target.clone(), system_program_ai.clone()],
        &[signer_seeds],
    )?;
    let assign_ix = system_instruction::assign(target.key, program_id);
    invoke_signed(
        &assign_ix,
        &[target.clone(), system_program_ai.clone()],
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

// ---------------------------------------------------------------------------
// 0 - InitBridge
// ---------------------------------------------------------------------------

fn init_bridge(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_init_bridge(rest)?;

    let authority = account(accounts, 0)?;
    let cosigner = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !authority.is_signer || !cosigner.is_signer {
        return Err(EdgeBridgeError::Unauthorized.into());
    }
    // Independent, non-zero 2-of-2 keys.
    if authority.key == cosigner.key
        || cosigner.key == &Pubkey::default()
        || authority.key == &Pubkey::default()
    {
        return Err(EdgeBridgeError::InvalidArgument.into());
    }
    require_system_program(system_program_ai)?;

    let (config_key, config_bump) = config_pda(program_id);
    if config_ai.key != &config_key {
        return Err(EdgeBridgeError::BadPda.into());
    }
    let (vault_key, vault_bump) = vault_pda(program_id);
    if vault_ai.key != &vault_key {
        return Err(EdgeBridgeError::BadPda.into());
    }
    if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
        return Err(EdgeBridgeError::BadPda.into());
    }

    deposit_is_fresh(
        config_ai.owner,
        config_ai.lamports(),
        config_ai.data_is_empty(),
        program_id,
    )
    .map_err(|_| EdgeBridgeError::AlreadyInitialized)?;

    create_program_account(
        authority,
        config_ai,
        system_program_ai,
        program_id,
        CONFIG_SIZE,
        &[CONFIG_SEED, &[config_bump]],
    )?;

    let config = BridgeConfig {
        authority: *authority.key,
        cosigner: *cosigner.key,
        mainnet_mint: args.mainnet_mint,
        max_release_lamports: args.max_release_lamports,
        max_return_lamports: args.max_return_lamports,
        total_released: 0,
        total_returned: 0,
        release_count: 0,
        paused: 0,
        config_bump,
        vault_bump,
    };
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_INIT_BRIDGE:{}:{}:{}:{}:{}",
        authority.key,
        cosigner.key,
        config.max_release_lamports,
        config.max_return_lamports,
        config.mainnet_mint
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 1 - ReleaseToEdgenet
// ---------------------------------------------------------------------------

fn release_to_edgenet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_release(rest)?;

    let authority = account(accounts, 0)?;
    let cosigner = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let processed_ai = account(accounts, 4)?;
    let recipient = account(accounts, 5)?;
    let system_program_ai = account(accounts, 6)?;

    require_system_program(system_program_ai)?;
    let mut config = load_config(program_id, config_ai)?;

    validate_authorities(
        authority.key,
        cosigner.key,
        authority.is_signer,
        cosigner.is_signer,
        &config,
    )?;
    if config.authority == config.cosigner {
        return Err(EdgeBridgeError::InvalidArgument.into());
    }
    ensure_not_paused(&config)?;

    let spl_raw = validate_bridge_amount(args.amount_lamports, config.max_release_lamports)?;

    let vault_bump = check_vault(program_id, vault_ai, config.vault_bump)?;

    let (expected_deposit, deposit_bump) = deposit_pda(program_id, &args.deposit_id);
    if processed_ai.key != &expected_deposit {
        return Err(EdgeBridgeError::BadPda.into());
    }
    deposit_is_fresh(
        processed_ai.owner,
        processed_ai.lamports(),
        processed_ai.data_is_empty(),
        program_id,
    )?;

    if vault_ai.lamports() < args.amount_lamports {
        return Err(EdgeBridgeError::InsufficientVault.into());
    }

    // Create the replay guard PDA first.
    create_program_account(
        authority,
        processed_ai,
        system_program_ai,
        program_id,
        DEPOSIT_SIZE,
        &[DEPOSIT_SEED, &args.deposit_id, &[deposit_bump]],
    )?;

    // Release native lamports out of the System-owned vault PDA.
    system_transfer(
        vault_ai,
        recipient,
        system_program_ai,
        args.amount_lamports,
        Some(&[VAULT_SEED, &[vault_bump]]),
    )?;

    let slot = Clock::get()?.slot;
    let record = ProcessedDeposit {
        deposit_id: args.deposit_id,
        amount_lamports: args.amount_lamports,
        processed_slot: slot,
    };
    record.pack(&mut processed_ai.data.borrow_mut())?;

    let (total_released, release_count) = accumulate_release(
        config.total_released,
        config.release_count,
        args.amount_lamports,
    )?;
    config.total_released = total_released;
    config.release_count = release_count;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_RELEASE:{}:{}:{}",
        recipient.key,
        args.amount_lamports,
        spl_raw
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 - ReturnToMainnet
// ---------------------------------------------------------------------------

fn return_to_mainnet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    let args = parse_return(rest)?;

    let user = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !user.is_signer {
        return Err(EdgeBridgeError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let mut config = load_config(program_id, config_ai)?;
    ensure_not_paused(&config)?;

    let spl_raw = validate_bridge_amount(args.amount_lamports, config.max_return_lamports)?;
    if args.mainnet_recipient == Pubkey::default() {
        return Err(EdgeBridgeError::InvalidArgument.into());
    }

    check_vault(program_id, vault_ai, config.vault_bump)?;

    // User pays native lamports into the bridge vault; user signs directly.
    system_transfer(
        user,
        vault_ai,
        system_program_ai,
        args.amount_lamports,
        None,
    )?;

    config.total_returned = accumulate_return(config.total_returned, args.amount_lamports)?;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_RETURN:{}:{}:{}:{}",
        user.key,
        args.mainnet_recipient,
        args.amount_lamports,
        spl_raw
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 3 - UpdateConfig
// ---------------------------------------------------------------------------

fn update_config(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_update_config(rest)?;

    let authority = account(accounts, 0)?;
    let cosigner = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;

    let mut config = load_config(program_id, config_ai)?;

    validate_authorities(
        authority.key,
        cosigner.key,
        authority.is_signer,
        cosigner.is_signer,
        &config,
    )?;
    if args.paused > 1 {
        return Err(EdgeBridgeError::InvalidArgument.into());
    }

    config.paused = args.paused;
    config.max_release_lamports = args.max_release_lamports;
    config.max_return_lamports = args.max_return_lamports;
    config.mainnet_mint = args.mainnet_mint;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_UPDATE_CONFIG:{}:{}:{}:{}",
        config.paused,
        config.max_release_lamports,
        config.max_return_lamports,
        config.mainnet_mint
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 - RotateAuthority (2-of-2 signed rotation onto new authority + cosigner)
// ---------------------------------------------------------------------------

fn rotate_authority(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_rotate_authority(rest)?;
    validate_new_authorities(&args.new_authority, &args.new_cosigner)?;

    let authority = account(accounts, 0)?;
    let cosigner = account(accounts, 1)?;
    let config_ai = account(accounts, 2)?;

    let mut config = load_config(program_id, config_ai)?;

    validate_authorities(
        authority.key,
        cosigner.key,
        authority.is_signer,
        cosigner.is_signer,
        &config,
    )?;

    let old_authority = config.authority;
    let old_cosigner = config.cosigner;
    config.authority = args.new_authority;
    config.cosigner = args.new_cosigner;
    write_config(config_ai, &config)?;

    solana_program::msg!(
        "EDGE_ROTATE_AUTHORITY:{}:{}:{}:{}",
        old_authority,
        old_cosigner,
        config.authority,
        config.cosigner
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn program_id() -> Pubkey {
        Pubkey::new_from_array([7u8; 32])
    }

    fn sample_config() -> BridgeConfig {
        BridgeConfig {
            authority: Pubkey::new_from_array([1u8; 32]),
            cosigner: Pubkey::new_from_array([2u8; 32]),
            mainnet_mint: Pubkey::new_from_array([3u8; 32]),
            max_release_lamports: 10_000_000_000,
            max_return_lamports: 20_000_000_000,
            total_released: 1_000_000,
            total_returned: 2_000_000,
            release_count: 3,
            paused: 0,
            config_bump: 255,
            vault_bump: 254,
        }
    }

    #[test]
    fn bridge_config_size_is_147() {
        assert_eq!(CONFIG_SIZE, 147);
        assert_eq!(core::mem::size_of::<BridgeConfig>() > 0, true);
    }

    #[test]
    fn bridge_config_pack_offsets_and_roundtrip() {
        let config = sample_config();
        let mut buf = vec![0u8; CONFIG_SIZE];
        config.pack(&mut buf).unwrap();

        assert_eq!(&buf[0..8], b"EDGBRG01");
        assert_eq!(&buf[8..40], &[1u8; 32]);
        assert_eq!(&buf[40..72], &[2u8; 32]);
        assert_eq!(&buf[72..104], &[3u8; 32]);
        assert_eq!(&buf[104..112], &10_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[112..120], &20_000_000_000u64.to_le_bytes());
        assert_eq!(&buf[120..128], &1_000_000u64.to_le_bytes());
        assert_eq!(&buf[128..136], &2_000_000u64.to_le_bytes());
        assert_eq!(&buf[136..144], &3u64.to_le_bytes());
        assert_eq!(buf[144], 0);
        assert_eq!(buf[145], 255);
        assert_eq!(buf[146], 254);

        let back = BridgeConfig::unpack(&buf).unwrap();
        assert_eq!(back, config);
    }

    #[test]
    fn processed_deposit_size_is_56_and_roundtrips() {
        let record = ProcessedDeposit {
            deposit_id: [9u8; 32],
            amount_lamports: 5_000_000,
            processed_slot: 123_456,
        };
        let mut buf = vec![0u8; DEPOSIT_SIZE];
        assert_eq!(DEPOSIT_SIZE, 56);
        record.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], b"EDGDEP01");
        assert_eq!(&buf[8..40], &[9u8; 32]);
        assert_eq!(&buf[40..48], &5_000_000u64.to_le_bytes());
        assert_eq!(&buf[48..56], &123_456u64.to_le_bytes());
        assert_eq!(ProcessedDeposit::unpack(&buf).unwrap(), record);
    }

    #[test]
    fn unpack_rejects_bad_length_and_discriminator() {
        assert!(BridgeConfig::unpack(&[0u8; CONFIG_SIZE - 1]).is_err());
        let mut bad = vec![0u8; CONFIG_SIZE];
        sample_config().pack(&mut bad).unwrap();
        bad[0] = b'X';
        assert!(BridgeConfig::unpack(&bad).is_err());

        assert!(ProcessedDeposit::unpack(&[0u8; DEPOSIT_SIZE - 1]).is_err());
        let mut bad_dep = vec![0u8; DEPOSIT_SIZE];
        bad_dep[0..8].copy_from_slice(b"BADDP001");
        assert!(ProcessedDeposit::unpack(&bad_dep).is_err());
    }

    #[test]
    fn pack_rejects_small_buffers() {
        let config = sample_config();
        let mut small = vec![0u8; CONFIG_SIZE - 1];
        assert_eq!(
            config.pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
        let record = ProcessedDeposit {
            deposit_id: [0u8; 32],
            amount_lamports: 0,
            processed_slot: 0,
        };
        let mut small = vec![0u8; DEPOSIT_SIZE - 1];
        assert_eq!(
            record.pack(&mut small),
            Err(ProgramError::AccountDataTooSmall)
        );
    }

    #[test]
    fn pda_derivations_match_find_program_address() {
        let pid = program_id();

        let (cfg, cfg_bump) = config_pda(&pid);
        assert_eq!(
            (cfg, cfg_bump),
            Pubkey::find_program_address(&[b"edge-bridge-config"], &pid)
        );

        let (vault, vault_bump) = vault_pda(&pid);
        assert_eq!(
            (vault, vault_bump),
            Pubkey::find_program_address(&[b"edge-bridge-vault"], &pid)
        );

        let id = [42u8; 32];
        let (dep, dep_bump) = deposit_pda(&pid, &id);
        assert_eq!(
            (dep, dep_bump),
            Pubkey::find_program_address(&[b"deposit", &id], &pid)
        );

        // Different deposit ids derive different accounts.
        let (dep2, _) = deposit_pda(&pid, &[43u8; 32]);
        assert_ne!(dep, dep2);
        // Deterministic across programs.
        let (cfg_other, _) = config_pda(&Pubkey::new_from_array([8u8; 32]));
        assert_ne!(cfg, cfg_other);
    }

    #[test]
    fn validate_bridge_amount_rules() {
        // Below minimum.
        assert_eq!(
            validate_bridge_amount(999_999, 10_000_000),
            Err(EdgeBridgeError::AmountTooSmall)
        );
        // Minimum exact boundary.
        assert_eq!(validate_bridge_amount(1_000_000, 10_000_000), Ok(1_000));
        // Non-divisible by 1000.
        assert_eq!(
            validate_bridge_amount(1_000_500, 10_000_000),
            Err(EdgeBridgeError::AmountNotDivisible)
        );
        assert_eq!(
            validate_bridge_amount(1_000_001, 10_000_000),
            Err(EdgeBridgeError::AmountNotDivisible)
        );
        // Above cap, including boundary.
        assert_eq!(validate_bridge_amount(10_000_000, 10_000_000), Ok(10_000));
        assert_eq!(
            validate_bridge_amount(10_001_000, 10_000_000),
            Err(EdgeBridgeError::AmountExceedsMax)
        );
        // Zero cap rejects even above min.
        assert_eq!(
            validate_bridge_amount(1_000_000, 0),
            Err(EdgeBridgeError::AmountExceedsMax)
        );
        // Very large divisible amount under max.
        assert_eq!(
            validate_bridge_amount(u64::MAX - (u64::MAX % 1000), u64::MAX),
            Ok((u64::MAX - (u64::MAX % 1000)) / 1000)
        );
    }

    #[test]
    fn lamports_to_spl_raw_is_exact_1000_ratio() {
        assert_eq!(lamports_to_spl_raw(1_000), 1);
        assert_eq!(lamports_to_spl_raw(1_000_000), 1_000);
        assert_eq!(lamports_to_spl_raw(1_000_000_000), 1_000_000);
        assert_eq!(lamports_to_spl_raw(1_000_000_000_000_000_000), 1_000_000_000_000_000);
    }

    #[test]
    fn parse_init_bridge_exact_layout() {
        let mut data = Vec::new();
        data.extend_from_slice(&[5u8; 32]);
        data.extend_from_slice(&111u64.to_le_bytes());
        data.extend_from_slice(&222u64.to_le_bytes());
        let parsed = parse_init_bridge(&data).unwrap();
        assert_eq!(
            parsed,
            InitBridgeArgs {
                mainnet_mint: Pubkey::new_from_array([5u8; 32]),
                max_release_lamports: 111,
                max_return_lamports: 222,
            }
        );
        assert!(parse_init_bridge(&data[..47]).is_err());
        assert!(parse_init_bridge(&[data.clone(), vec![0]].concat()).is_err());
    }

    #[test]
    fn parse_release_exact_layout() {
        let mut data = Vec::new();
        data.extend_from_slice(&[6u8; 32]);
        data.extend_from_slice(&7_000_000u64.to_le_bytes());
        let parsed = parse_release(&data).unwrap();
        assert_eq!(parsed.deposit_id, [6u8; 32]);
        assert_eq!(parsed.amount_lamports, 7_000_000);
        assert!(parse_release(&data[..39]).is_err());
        assert!(parse_release(&[data, vec![0]].concat()).is_err());
    }

    #[test]
    fn parse_return_exact_layout() {
        let mut data = Vec::new();
        data.extend_from_slice(&3_000_000u64.to_le_bytes());
        data.extend_from_slice(&[11u8; 32]);
        let parsed = parse_return(&data).unwrap();
        assert_eq!(parsed.amount_lamports, 3_000_000);
        assert_eq!(parsed.mainnet_recipient, Pubkey::new_from_array([11u8; 32]));
        assert!(parse_return(&data[..39]).is_err());
        assert!(parse_return(&[data, vec![0]].concat()).is_err());
    }

    #[test]
    fn parse_update_config_exact_layout() {
        let mut data = Vec::new();
        data.push(1u8);
        data.extend_from_slice(&111u64.to_le_bytes());
        data.extend_from_slice(&222u64.to_le_bytes());
        data.extend_from_slice(&[12u8; 32]);
        assert_eq!(data.len(), 49);
        let parsed = parse_update_config(&data).unwrap();
        assert_eq!(parsed.paused, 1);
        assert_eq!(parsed.max_release_lamports, 111);
        assert_eq!(parsed.max_return_lamports, 222);
        assert_eq!(parsed.mainnet_mint, Pubkey::new_from_array([12u8; 32]));
        assert!(parse_update_config(&data[..48]).is_err());
        assert!(parse_update_config(&[data, vec![0]].concat()).is_err());
    }

    #[test]
    fn validate_authorities_2_of_2() {
        let config = sample_config();
        let auth = config.authority;
        let cos = config.cosigner;
        assert_eq!(validate_authorities(&auth, &cos, true, true, &config), Ok(()));
        // Missing signatures.
        assert_eq!(
            validate_authorities(&auth, &cos, false, true, &config),
            Err(EdgeBridgeError::Unauthorized)
        );
        assert_eq!(
            validate_authorities(&auth, &cos, true, false, &config),
            Err(EdgeBridgeError::Unauthorized)
        );
        // Wrong keys.
        let other = Pubkey::new_from_array([99u8; 32]);
        assert_eq!(
            validate_authorities(&other, &cos, true, true, &config),
            Err(EdgeBridgeError::Unauthorized)
        );
        assert_eq!(
            validate_authorities(&auth, &other, true, true, &config),
            Err(EdgeBridgeError::Unauthorized)
        );
        // Same key cannot satisfy both roles.
        let mut same_cfg = config;
        same_cfg.cosigner = config.authority;
        assert_eq!(
            validate_authorities(&auth, &auth, true, true, &same_cfg),
            Err(EdgeBridgeError::InvalidArgument)
        );
    }

    #[test]
    fn paused_guard() {
        let mut config = sample_config();
        assert_eq!(ensure_not_paused(&config), Ok(()));
        config.paused = 1;
        assert_eq!(ensure_not_paused(&config), Err(EdgeBridgeError::Paused));
        config.paused = 2;
        assert_eq!(ensure_not_paused(&config), Err(EdgeBridgeError::Paused));
    }

    #[test]
    fn deposit_freshness_blocks_replay() {
        let pid = program_id();
        // Fresh: system-owned, zero lamports, empty data.
        assert_eq!(deposit_is_fresh(&system_program::ID, 0, true, &pid), Ok(()));
        // Already processed: program-owned.
        assert_eq!(
            deposit_is_fresh(&pid, 1_000_000, false, &pid),
            Err(EdgeBridgeError::AlreadyProcessed)
        );
        // Non-empty system account is not fresh.
        assert_eq!(
            deposit_is_fresh(&system_program::ID, 0, false, &pid),
            Err(EdgeBridgeError::AlreadyProcessed)
        );
        // Pre-funded (dust) system account is still fresh.
        assert_eq!(
            deposit_is_fresh(&system_program::ID, 1, true, &pid),
            Ok(())
        );
        // Foreign owner.
        let other = Pubkey::new_from_array([55u8; 32]);
        assert_eq!(
            deposit_is_fresh(&other, 0, true, &pid),
            Err(EdgeBridgeError::AlreadyProcessed)
        );
    }

    #[test]
    fn deposit_freshness_accepts_prefunded_system_pda() {
        let pid = program_id();
        // A System-owned, empty-data PDA with pre-funded lamports > 0 is fresh.
        assert_eq!(
            deposit_is_fresh(&system_program::ID, 5_000_000, true, &pid),
            Ok(())
        );
        // Program-owned accounts are rejected even with empty data.
        assert_eq!(
            deposit_is_fresh(&pid, 0, true, &pid),
            Err(EdgeBridgeError::AlreadyProcessed)
        );
        // Non-empty System accounts are rejected.
        assert_eq!(
            deposit_is_fresh(&system_program::ID, 5_000_000, false, &pid),
            Err(EdgeBridgeError::AlreadyProcessed)
        );
    }

    #[test]
    fn accounting_overflow_checked() {
        assert_eq!(accumulate_release(10, 2, 5), Ok((15, 3)));
        assert_eq!(
            accumulate_release(u64::MAX, 0, 1),
            Err(EdgeBridgeError::MathOverflow)
        );
        assert_eq!(
            accumulate_release(0, u64::MAX, 1),
            Err(EdgeBridgeError::MathOverflow)
        );
        assert_eq!(accumulate_return(10, 5), Ok(15));
        assert_eq!(
            accumulate_return(u64::MAX, 1),
            Err(EdgeBridgeError::MathOverflow)
        );
    }

    #[test]
    fn rotate_authority_parsing_and_validation() {
        let a = Pubkey::new_from_array([11u8; 32]);
        let b = Pubkey::new_from_array([22u8; 32]);
        let mut buf = Vec::with_capacity(64);
        buf.extend_from_slice(a.as_ref());
        buf.extend_from_slice(b.as_ref());
        let parsed = parse_rotate_authority(&buf).unwrap();
        assert_eq!(parsed.new_authority, a);
        assert_eq!(parsed.new_cosigner, b);
        assert_eq!(validate_new_authorities(&a, &b), Ok(()));
        assert_eq!(
            validate_new_authorities(&Pubkey::default(), &b),
            Err(EdgeBridgeError::InvalidArgument)
        );
        assert_eq!(
            validate_new_authorities(&a, &Pubkey::default()),
            Err(EdgeBridgeError::InvalidArgument)
        );
        assert_eq!(
            validate_new_authorities(&a, &a),
            Err(EdgeBridgeError::InvalidArgument)
        );
        assert!(parse_rotate_authority(&buf[..63]).is_err());
        assert!(parse_rotate_authority(&[0u8; 65]).is_err());
    }
}

