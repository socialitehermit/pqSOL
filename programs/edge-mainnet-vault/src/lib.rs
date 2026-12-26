#![allow(unexpected_cfgs)]

//! `edge-mainnet-vault`: Immutable Solana Mainnet 2-of-2 Post-Quantum PDA Vault.
//!
//! Locks SPL `$PQSOL` inside a Token Account owned strictly by the program's
//! `vault_authority` PDA (zero Ed25519 custody authority). Releases require
//! on-chain verification of TWO independent full 256-bit XMSS-SHA256 signatures
//! (`sol_sha256` syscall, WOTS+ w=16 L=67, Height-10 Merkle tree = 1,024 keys
//! per root epoch, plus atomic 2-of-2 `ExecuteRotateRoots` for unlimited life).
//!
//! The Solana Mainnet Ed25519 transaction payer is purely an unprivileged gas
//! relayer with zero authority over vaulted funds.
//!
//! Instruction tags:
//!   0 InitVault          [0, root_a:32, seed_a:32, root_b:32, seed_b:32,
//!                         max_unlock_raw:u64, mint_decimals:u8]
//!   1 OpenProposal       [1, proposal_id:32, kind:u8, payload_len:u8, payload]
//!   2 WriteSig           [2, signer_slot:u8 (0=A,1=B), offset:u16 LE, chunk]
//!   3 ExecuteUnlock      [3]
//!   4 ExecuteRotateRoots [4]
//!   5 CloseProposal      [5]

use solana_program::{
    account_info::AccountInfo,
    bpf_loader_upgradeable,
    entrypoint,
    entrypoint::ProgramResult,
    hash::hashv,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_option::COption,
    program_pack::{IsInitialized, Pack},
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    system_program,
    sysvar::Sysvar,
};
use spl_token::{
    instruction as token_ix,
    state::{Account as TokenAccount, Mint},
};

pub mod state;
pub mod xmss;

use state::{
    config_pda, processed_pda, proposal_pda, vault_authority_pda, ProcessedReturn, ProposalHeader,
    VaultConfig, CONFIG_SEED, CONFIG_SIZE, KIND_ROTATE_ROOTS, KIND_UNLOCK, PROCESSED_SEED,
    PROCESSED_SIZE, PROPOSAL_SEED, PROPOSAL_SIG_A_OFFSET, PROPOSAL_SIG_B_OFFSET, PROPOSAL_SIZE,
    ROTATE_PAYLOAD_LEN, UNLOCK_PAYLOAD_LEN, VAULT_AUTH_SEED,
};
use xmss::{verify_xmss_signature, MAX_LEAVES, MAX_UNLOCK_LEAVES, XMSS_SIG_BYTES};

pub const TAG_INIT_VAULT: u8 = 0;
pub const TAG_OPEN_PROPOSAL: u8 = 1;
pub const TAG_WRITE_SIG: u8 = 2;
pub const TAG_EXECUTE_UNLOCK: u8 = 3;
pub const TAG_EXECUTE_ROTATE_ROOTS: u8 = 4;
pub const TAG_CLOSE_PROPOSAL: u8 = 5;

pub const DOMAIN_UNLOCK_V1: &[u8] = b"PQSOL_MAINNET_UNLOCK_V1";
pub const DOMAIN_ROTATE_V1: &[u8] = b"PQSOL_MAINNET_ROTATE_V1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum VaultError {
    Unauthorized = 6400,
    BadPda = 6401,
    BadConfig = 6402,
    BadProposal = 6403,
    AlreadyInitialized = 6404,
    AlreadyProcessed = 6405,
    InvalidArgument = 6406,
    InvalidInstruction = 6407,
    BadTokenAccount = 6408,
    InvalidTokenProgram = 6409,
    AmountOutOfRange = 6410,
    IncompleteSignature = 6411,
    BadWriteOffset = 6412,
    InvalidSignatureA = 6413,
    InvalidSignatureB = 6414,
    LeafAlreadyUsedA = 6415,
    LeafAlreadyUsedB = 6416,
    MathOverflow = 6417,
}

impl From<VaultError> for ProgramError {
    fn from(e: VaultError) -> Self {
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
        TAG_INIT_VAULT => init_vault(program_id, accounts, rest),
        TAG_OPEN_PROPOSAL => open_proposal(program_id, accounts, rest),
        TAG_WRITE_SIG => write_sig(program_id, accounts, rest),
        TAG_EXECUTE_UNLOCK => execute_unlock(program_id, accounts, rest),
        TAG_EXECUTE_ROTATE_ROOTS => execute_rotate_roots(program_id, accounts, rest),
        TAG_CLOSE_PROPOSAL => close_proposal(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------------------
// Canonical domain-separated signing digests
// ---------------------------------------------------------------------------

pub fn compute_unlock_digest(
    program_id: &Pubkey,
    config_pda_key: &Pubkey,
    epoch: u64,
    return_tx_id: &[u8; 32],
    mint: &Pubkey,
    recipient_owner: &Pubkey,
    recipient_ata: &Pubkey,
    amount_raw: u64,
) -> [u8; 32] {
    let epoch_le = epoch.to_le_bytes();
    let amount_le = amount_raw.to_le_bytes();
    hashv(&[
        DOMAIN_UNLOCK_V1,
        program_id.as_ref(),
        config_pda_key.as_ref(),
        &epoch_le,
        return_tx_id,
        mint.as_ref(),
        recipient_owner.as_ref(),
        recipient_ata.as_ref(),
        &amount_le,
    ])
    .to_bytes()
}

pub fn compute_rotate_digest(
    program_id: &Pubkey,
    config_pda_key: &Pubkey,
    epoch: u64,
    proposal_id: &[u8; 32],
    new_root_a: &[u8; 32],
    new_seed_a: &[u8; 32],
    new_root_b: &[u8; 32],
    new_seed_b: &[u8; 32],
) -> [u8; 32] {
    let epoch_le = epoch.to_le_bytes();
    hashv(&[
        DOMAIN_ROTATE_V1,
        program_id.as_ref(),
        config_pda_key.as_ref(),
        &epoch_le,
        proposal_id,
        new_root_a,
        new_seed_a,
        new_root_b,
        new_seed_b,
    ])
    .to_bytes()
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn account<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    i: usize,
) -> Result<&'a AccountInfo<'info>, ProgramError> {
    accounts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)
}

fn require_system_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &system_program::ID {
        return Err(VaultError::BadPda.into());
    }
    Ok(())
}

fn require_token_program(ai: &AccountInfo) -> ProgramResult {
    if ai.key != &spl_token::ID {
        return Err(VaultError::InvalidTokenProgram.into());
    }
    Ok(())
}

fn require_fresh_pda(ai: &AccountInfo) -> ProgramResult {
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(VaultError::AlreadyInitialized.into());
    }
    Ok(())
}

/// Dust-safe PDA initialization: tops up any pre-funded lamports to rent, then
/// allocates and assigns using PDA signer seeds.
fn create_pda_account<'a>(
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
        let deficit = rent_min - current;
        let ix = system_instruction::transfer(payer.key, target.key, deficit);
        invoke(&ix, &[payer.clone(), target.clone(), system_program_ai.clone()])?;
    }
    let alloc_ix = system_instruction::allocate(target.key, space as u64);
    invoke_signed(
        &alloc_ix,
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

fn close_pda_account(target: &AccountInfo, recipient: &AccountInfo) -> ProgramResult {
    let lamports = target.lamports();
    **target.try_borrow_mut_lamports()? = 0;
    **recipient.try_borrow_mut_lamports()? = recipient
        .lamports()
        .checked_add(lamports)
        .ok_or(VaultError::MathOverflow)?;
    {
        let mut data = target.try_borrow_mut_data()?;
        for b in data.iter_mut() {
            *b = 0;
        }
    }
    target.realloc(0, false)?;
    target.assign(&system_program::ID);
    Ok(())
}

fn load_config(program_id: &Pubkey, ai: &AccountInfo) -> Result<VaultConfig, ProgramError> {
    let (expected, bump) = config_pda(program_id);
    if ai.key != &expected || ai.owner != program_id {
        return Err(VaultError::BadConfig.into());
    }
    let cfg = VaultConfig::unpack(&ai.data.borrow())?;
    if cfg.config_bump != bump {
        return Err(VaultError::BadPda.into());
    }
    Ok(cfg)
}

fn validate_roots_and_seeds(
    root_a: &[u8; 32],
    seed_a: &[u8; 32],
    root_b: &[u8; 32],
    seed_b: &[u8; 32],
) -> Result<(), VaultError> {
    if *root_a == [0u8; 32]
        || *root_b == [0u8; 32]
        || *seed_a == [0u8; 32]
        || *seed_b == [0u8; 32]
        || root_a == root_b
        || seed_a == seed_b
    {
        return Err(VaultError::InvalidArgument);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 0 - InitVault
// ---------------------------------------------------------------------------

fn init_vault(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if rest.len() != 137 {
        return Err(VaultError::InvalidInstruction.into());
    }
    let root_a: [u8; 32] = rest[0..32].try_into().unwrap();
    let seed_a: [u8; 32] = rest[32..64].try_into().unwrap();
    let root_b: [u8; 32] = rest[64..96].try_into().unwrap();
    let seed_b: [u8; 32] = rest[96..128].try_into().unwrap();
    let max_unlock_raw = u64::from_le_bytes(rest[128..136].try_into().unwrap());
    let mint_decimals = rest[136];

    validate_roots_and_seeds(&root_a, &seed_a, &root_b, &seed_b)?;
    if max_unlock_raw == 0 {
        return Err(VaultError::InvalidArgument.into());
    }

    let payer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let vault_auth_ai = account(accounts, 2)?;
    let mint_ai = account(accounts, 3)?;
    let vault_ata_ai = account(accounts, 4)?;
    let system_program_ai = account(accounts, 5)?;
    let program_data_ai = account(accounts, 6)?;

    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }

    // V-01: Require program's live BPF Upgradeable upgrade authority to sign InitVault.
    let (expected_pd, _) = Pubkey::find_program_address(
        &[program_id.as_ref()],
        &bpf_loader_upgradeable::ID,
    );
    if program_data_ai.key != &expected_pd
        || program_data_ai.owner != &bpf_loader_upgradeable::ID
    {
        return Err(VaultError::Unauthorized.into());
    }
    {
        let pd = program_data_ai.data.borrow();
        if pd.len() < 45
            || pd[0..4] != 3u32.to_le_bytes()
            || pd[12] != 1
            || &pd[13..45] != payer.key.as_ref()
        {
            return Err(VaultError::Unauthorized.into());
        }
    }

    require_fresh_pda(config_ai)?;

    let (expected_cfg, config_bump) = config_pda(program_id);
    if config_ai.key != &expected_cfg {
        return Err(VaultError::BadPda.into());
    }
    let (expected_auth, vault_auth_bump) = vault_authority_pda(program_id);
    if vault_auth_ai.key != &expected_auth {
        return Err(VaultError::BadPda.into());
    }

    // V-05a: Validate on-chain Mint (initialized, decimals match, no freeze authority).
    if mint_ai.owner != &spl_token::ID {
        return Err(VaultError::BadTokenAccount.into());
    }
    let mint = Mint::unpack(&mint_ai.data.borrow())
        .map_err(|_| ProgramError::from(VaultError::BadTokenAccount))?;
    if !mint.is_initialized()
        || mint.decimals != mint_decimals
        || mint.freeze_authority != COption::None
    {
        return Err(VaultError::BadTokenAccount.into());
    }

    // Vault ATA must already be an unfrozen SPL Token account owned strictly by
    // vault_authority PDA, with NO delegate and NO close authority so no Ed25519
    // key has any backdoor.
    if vault_ata_ai.owner != &spl_token::ID {
        return Err(VaultError::BadTokenAccount.into());
    }
    let vault_tok = TokenAccount::unpack(&vault_ata_ai.data.borrow())
        .map_err(|_| ProgramError::from(VaultError::BadTokenAccount))?;
    if !vault_tok.is_initialized()
        || vault_tok.is_frozen()
        || vault_tok.mint != *mint_ai.key
        || vault_tok.owner != expected_auth
        || vault_tok.delegate != COption::None
        || vault_tok.close_authority != COption::None
    {
        return Err(VaultError::BadTokenAccount.into());
    }

    create_pda_account(
        payer,
        config_ai,
        system_program_ai,
        program_id,
        CONFIG_SIZE,
        &[CONFIG_SEED, &[config_bump]],
    )?;

    let cfg = VaultConfig {
        mint: *mint_ai.key,
        vault_ata: *vault_ata_ai.key,
        root_a,
        seed_a,
        root_b,
        seed_b,
        used_bitmap_a: [0u64; 16],
        used_bitmap_b: [0u64; 16],
        epoch: 0,
        max_unlock_raw,
        total_unlocked_raw: 0,
        unlock_count: 0,
        mint_decimals,
        config_bump,
        vault_auth_bump,
    };
    cfg.pack(&mut config_ai.data.borrow_mut())?;
    solana_program::msg!(
        "PQSOL_MAINNET_VAULT_INIT:{}:{}:{}",
        cfg.mint,
        cfg.vault_ata,
        cfg.max_unlock_raw
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 1 - OpenProposal
// ---------------------------------------------------------------------------

fn open_proposal(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if rest.len() < 34 {
        return Err(VaultError::InvalidInstruction.into());
    }
    let proposal_id: [u8; 32] = rest[0..32].try_into().unwrap();
    let kind = rest[32];
    let payload_len = rest[33] as usize;
    if rest.len() != 34 + payload_len || payload_len > 128 {
        return Err(VaultError::InvalidInstruction.into());
    }
    let payload_slice = &rest[34..];

    let payer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let proposal_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }
    let cfg = load_config(program_id, config_ai)?;

    match kind {
        KIND_UNLOCK => {
            if payload_len != UNLOCK_PAYLOAD_LEN {
                return Err(VaultError::InvalidInstruction.into());
            }
            let recipient_owner = Pubkey::new_from_array(payload_slice[0..32].try_into().unwrap());
            let recipient_ata = Pubkey::new_from_array(payload_slice[32..64].try_into().unwrap());
            let amount_raw = u64::from_le_bytes(payload_slice[64..72].try_into().unwrap());
            if recipient_owner == Pubkey::default() || recipient_ata == Pubkey::default() {
                return Err(VaultError::InvalidArgument.into());
            }
            if amount_raw == 0 || amount_raw > cfg.max_unlock_raw {
                return Err(VaultError::AmountOutOfRange.into());
            }
        }
        KIND_ROTATE_ROOTS => {
            if payload_len != ROTATE_PAYLOAD_LEN {
                return Err(VaultError::InvalidInstruction.into());
            }
            let new_root_a: [u8; 32] = payload_slice[0..32].try_into().unwrap();
            let new_seed_a: [u8; 32] = payload_slice[32..64].try_into().unwrap();
            let new_root_b: [u8; 32] = payload_slice[64..96].try_into().unwrap();
            let new_seed_b: [u8; 32] = payload_slice[96..128].try_into().unwrap();
            validate_roots_and_seeds(&new_root_a, &new_seed_a, &new_root_b, &new_seed_b)?;
        }
        _ => return Err(VaultError::InvalidArgument.into()),
    }

    let (expected_prop, prop_bump) = proposal_pda(program_id, payer.key, &proposal_id);
    if proposal_ai.key != &expected_prop {
        return Err(VaultError::BadPda.into());
    }
    require_fresh_pda(proposal_ai)?;

    create_pda_account(
        payer,
        proposal_ai,
        system_program_ai,
        program_id,
        PROPOSAL_SIZE,
        &[PROPOSAL_SEED, payer.key.as_ref(), &proposal_id, &[prop_bump]],
    )?;

    let mut payload = [0u8; 128];
    payload[..payload_len].copy_from_slice(payload_slice);
    let hdr = ProposalHeader {
        payer: *payer.key,
        proposal_id,
        kind,
        payload_len: payload_len as u32,
        payload,
        sig_a_written: 0,
        sig_b_written: 0,
    };
    hdr.pack(&mut proposal_ai.data.borrow_mut())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 - WriteSig
// ---------------------------------------------------------------------------

fn write_sig(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if rest.len() < 4 {
        return Err(VaultError::InvalidInstruction.into());
    }
    let signer_slot = rest[0];
    let offset = u16::from_le_bytes(rest[1..3].try_into().unwrap()) as usize;
    let chunk = &rest[3..];
    if signer_slot > 1 || chunk.is_empty() {
        return Err(VaultError::InvalidArgument.into());
    }

    let payer = account(accounts, 0)?;
    let proposal_ai = account(accounts, 1)?;
    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }
    if proposal_ai.owner != program_id {
        return Err(VaultError::BadProposal.into());
    }

    let mut data = proposal_ai.data.borrow_mut();
    let mut hdr = ProposalHeader::unpack(&data)?;
    if hdr.payer != *payer.key {
        return Err(VaultError::Unauthorized.into());
    }

    let end = offset
        .checked_add(chunk.len())
        .ok_or(VaultError::BadWriteOffset)?;
    if end > XMSS_SIG_BYTES {
        return Err(VaultError::BadWriteOffset.into());
    }

    if signer_slot == 0 {
        if offset != hdr.sig_a_written as usize {
            return Err(VaultError::BadWriteOffset.into());
        }
        let base = PROPOSAL_SIG_A_OFFSET + offset;
        data[base..base + chunk.len()].copy_from_slice(chunk);
        hdr.sig_a_written = end as u16;
    } else {
        if offset != hdr.sig_b_written as usize {
            return Err(VaultError::BadWriteOffset.into());
        }
        let base = PROPOSAL_SIG_B_OFFSET + offset;
        data[base..base + chunk.len()].copy_from_slice(chunk);
        hdr.sig_b_written = end as u16;
    }
    hdr.pack(&mut data)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 3 - ExecuteUnlock (2-of-2 XMSS-SHA256 verification + SPL TransferChecked)
// ---------------------------------------------------------------------------

fn execute_unlock(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if !rest.is_empty() {
        return Err(VaultError::InvalidInstruction.into());
    }
    let payer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let vault_auth_ai = account(accounts, 2)?;
    let mint_ai = account(accounts, 3)?;
    let vault_ata_ai = account(accounts, 4)?;
    let recipient_ata_ai = account(accounts, 5)?;
    let proposal_ai = account(accounts, 6)?;
    let processed_ai = account(accounts, 7)?;
    let token_program_ai = account(accounts, 8)?;
    let system_program_ai = account(accounts, 9)?;

    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }
    require_token_program(token_program_ai)?;
    require_system_program(system_program_ai)?;

    let mut cfg = load_config(program_id, config_ai)?;
    let (expected_auth, auth_bump) = vault_authority_pda(program_id);
    if vault_auth_ai.key != &expected_auth || cfg.vault_auth_bump != auth_bump {
        return Err(VaultError::BadPda.into());
    }
    if mint_ai.key != &cfg.mint || vault_ata_ai.key != &cfg.vault_ata {
        return Err(VaultError::BadTokenAccount.into());
    }
    if proposal_ai.owner != program_id {
        return Err(VaultError::BadProposal.into());
    }

    let (hdr, proc_bump, leaf_a, leaf_b, recipient_owner, amount_raw) = {
        let prop_data = proposal_ai.data.borrow();
        let hdr = ProposalHeader::unpack(&prop_data)?;
        if hdr.payer != *payer.key || hdr.kind != KIND_UNLOCK || hdr.payload_len as usize != UNLOCK_PAYLOAD_LEN {
            return Err(VaultError::BadProposal.into());
        }
        let (expected_prop, _) = proposal_pda(program_id, payer.key, &hdr.proposal_id);
        if proposal_ai.key != &expected_prop {
            return Err(VaultError::BadPda.into());
        }
        if hdr.sig_a_written as usize != XMSS_SIG_BYTES || hdr.sig_b_written as usize != XMSS_SIG_BYTES {
            return Err(VaultError::IncompleteSignature.into());
        }

        // Permanent replay protection PDA check BEFORE burning CU on XMSS verification.
        let (expected_proc, proc_bump) = processed_pda(program_id, &hdr.proposal_id);
        if processed_ai.key != &expected_proc {
            return Err(VaultError::BadPda.into());
        }
        if processed_ai.owner != &system_program::ID || !processed_ai.data_is_empty() {
            return Err(VaultError::AlreadyProcessed.into());
        }

        let recipient_owner = Pubkey::new_from_array(hdr.payload[0..32].try_into().unwrap());
        let recipient_ata = Pubkey::new_from_array(hdr.payload[32..64].try_into().unwrap());
        let amount_raw = u64::from_le_bytes(hdr.payload[64..72].try_into().unwrap());
        if amount_raw == 0 || amount_raw > cfg.max_unlock_raw {
            return Err(VaultError::AmountOutOfRange.into());
        }

        // V-03: Verify exact PQ-signed recipient_ata, owner, mint, unfrozen, no delegate.
        if recipient_ata_ai.key != &recipient_ata || recipient_ata_ai.owner != &spl_token::ID {
            return Err(VaultError::BadTokenAccount.into());
        }
        let recip_tok = TokenAccount::unpack(&recipient_ata_ai.data.borrow())
            .map_err(|_| ProgramError::from(VaultError::BadTokenAccount))?;
        if !recip_tok.is_initialized()
            || recip_tok.is_frozen()
            || recip_tok.mint != cfg.mint
            || recip_tok.owner != recipient_owner
            || recip_tok.delegate != COption::None
        {
            return Err(VaultError::BadTokenAccount.into());
        }

        let sig_a = &prop_data[PROPOSAL_SIG_A_OFFSET..PROPOSAL_SIG_A_OFFSET + XMSS_SIG_BYTES];
        let sig_b = &prop_data[PROPOSAL_SIG_B_OFFSET..PROPOSAL_SIG_B_OFFSET + XMSS_SIG_BYTES];

        // V-02 + V-08: Fast-fail reserved rotation leaves and already-used leaves
        // BEFORE burning CU on full XMSS-SHA256 verification.
        let leaf_a_hint = u32::from_le_bytes(sig_a[0..4].try_into().unwrap());
        let leaf_b_hint = u32::from_le_bytes(sig_b[0..4].try_into().unwrap());
        if leaf_a_hint >= MAX_UNLOCK_LEAVES || leaf_b_hint >= MAX_UNLOCK_LEAVES {
            return Err(VaultError::InvalidArgument.into());
        }
        if VaultConfig::is_leaf_used(&cfg.used_bitmap_a, leaf_a_hint) {
            return Err(VaultError::LeafAlreadyUsedA.into());
        }
        if VaultConfig::is_leaf_used(&cfg.used_bitmap_b, leaf_b_hint) {
            return Err(VaultError::LeafAlreadyUsedB.into());
        }

        let digest = compute_unlock_digest(
            program_id,
            config_ai.key,
            cfg.epoch,
            &hdr.proposal_id,
            &cfg.mint,
            &recipient_owner,
            &recipient_ata,
            amount_raw,
        );

        let leaf_a = verify_xmss_signature(sig_a, &digest, &cfg.root_a, &cfg.seed_a)
            .map_err(|_| ProgramError::from(VaultError::InvalidSignatureA))?;
        let leaf_b = verify_xmss_signature(sig_b, &digest, &cfg.root_b, &cfg.seed_b)
            .map_err(|_| ProgramError::from(VaultError::InvalidSignatureB))?;

        (hdr, proc_bump, leaf_a, leaf_b, recipient_owner, amount_raw)
    };

    // Enforce strict one-time leaf usage on-chain.
    VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_a, leaf_a)
        .map_err(|_| ProgramError::from(VaultError::LeafAlreadyUsedA))?;
    VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_b, leaf_b)
        .map_err(|_| ProgramError::from(VaultError::LeafAlreadyUsedB))?;

    // Permanent replay protection PDA keyed globally by return_tx_id (proposal_id).
    create_pda_account(
        payer,
        processed_ai,
        system_program_ai,
        program_id,
        PROCESSED_SIZE,
        &[PROCESSED_SEED, &hdr.proposal_id, &[proc_bump]],
    )?;
    let rec = ProcessedReturn {
        return_tx_id: hdr.proposal_id,
        recipient_owner,
        amount_raw,
    };
    rec.pack(&mut processed_ai.data.borrow_mut())?;

    cfg.total_unlocked_raw = cfg
        .total_unlocked_raw
        .checked_add(amount_raw)
        .ok_or(VaultError::MathOverflow)?;
    cfg.unlock_count = cfg
        .unlock_count
        .checked_add(1)
        .ok_or(VaultError::MathOverflow)?;
    cfg.pack(&mut config_ai.data.borrow_mut())?;

    // Release SPL tokens via PDA invoke_signed — zero Ed25519 custody authority!
    let transfer_ix = token_ix::transfer_checked(
        token_program_ai.key,
        vault_ata_ai.key,
        mint_ai.key,
        recipient_ata_ai.key,
        vault_auth_ai.key,
        &[],
        amount_raw,
        cfg.mint_decimals,
    )?;
    invoke_signed(
        &transfer_ix,
        &[
            vault_ata_ai.clone(),
            mint_ai.clone(),
            recipient_ata_ai.clone(),
            vault_auth_ai.clone(),
            token_program_ai.clone(),
        ],
        &[&[VAULT_AUTH_SEED, &[cfg.vault_auth_bump]]],
    )?;

    // Reclaim 100% of temporary proposal buffer rent to the relayer.
    close_pda_account(proposal_ai, payer)?;

    solana_program::msg!(
        "PQSOL_MAINNET_UNLOCK:{}:{}:{}:{}",
        recipient_owner,
        amount_raw,
        leaf_a,
        leaf_b
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 - ExecuteRotateRoots (2-of-2 XMSS rotation for unlimited epoch lifetime)
// ---------------------------------------------------------------------------

fn execute_rotate_roots(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    if !rest.is_empty() {
        return Err(VaultError::InvalidInstruction.into());
    }
    let payer = account(accounts, 0)?;
    let config_ai = account(accounts, 1)?;
    let proposal_ai = account(accounts, 2)?;

    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }
    let mut cfg = load_config(program_id, config_ai)?;
    if proposal_ai.owner != program_id {
        return Err(VaultError::BadProposal.into());
    }

    let (new_root_a, new_seed_a, new_root_b, new_seed_b, leaf_a, leaf_b) = {
        let prop_data = proposal_ai.data.borrow();
        let hdr = ProposalHeader::unpack(&prop_data)?;
        if hdr.payer != *payer.key
            || hdr.kind != KIND_ROTATE_ROOTS
            || hdr.payload_len as usize != ROTATE_PAYLOAD_LEN
        {
            return Err(VaultError::BadProposal.into());
        }
        let (expected_prop, _) = proposal_pda(program_id, payer.key, &hdr.proposal_id);
        if proposal_ai.key != &expected_prop {
            return Err(VaultError::BadPda.into());
        }
        if hdr.sig_a_written as usize != XMSS_SIG_BYTES
            || hdr.sig_b_written as usize != XMSS_SIG_BYTES
        {
            return Err(VaultError::IncompleteSignature.into());
        }

        let new_root_a: [u8; 32] = hdr.payload[0..32].try_into().unwrap();
        let new_seed_a: [u8; 32] = hdr.payload[32..64].try_into().unwrap();
        let new_root_b: [u8; 32] = hdr.payload[64..96].try_into().unwrap();
        let new_seed_b: [u8; 32] = hdr.payload[96..128].try_into().unwrap();
        validate_roots_and_seeds(&new_root_a, &new_seed_a, &new_root_b, &new_seed_b)?;

        // V-04: Forbid reusing any active root or seed across epoch rotation.
        if new_root_a == cfg.root_a
            || new_root_a == cfg.root_b
            || new_root_b == cfg.root_b
            || new_root_b == cfg.root_a
            || new_seed_a == cfg.seed_a
            || new_seed_a == cfg.seed_b
            || new_seed_b == cfg.seed_b
            || new_seed_b == cfg.seed_a
        {
            return Err(VaultError::InvalidArgument.into());
        }

        let sig_a = &prop_data[PROPOSAL_SIG_A_OFFSET..PROPOSAL_SIG_A_OFFSET + XMSS_SIG_BYTES];
        let sig_b = &prop_data[PROPOSAL_SIG_B_OFFSET..PROPOSAL_SIG_B_OFFSET + XMSS_SIG_BYTES];

        // V-02 + V-08: Fast-fail invalid or already-used leaves BEFORE burning CU.
        let leaf_a_hint = u32::from_le_bytes(sig_a[0..4].try_into().unwrap());
        let leaf_b_hint = u32::from_le_bytes(sig_b[0..4].try_into().unwrap());
        if leaf_a_hint >= MAX_LEAVES || leaf_b_hint >= MAX_LEAVES {
            return Err(VaultError::InvalidArgument.into());
        }
        if VaultConfig::is_leaf_used(&cfg.used_bitmap_a, leaf_a_hint) {
            return Err(VaultError::LeafAlreadyUsedA.into());
        }
        if VaultConfig::is_leaf_used(&cfg.used_bitmap_b, leaf_b_hint) {
            return Err(VaultError::LeafAlreadyUsedB.into());
        }

        let digest = compute_rotate_digest(
            program_id,
            config_ai.key,
            cfg.epoch,
            &hdr.proposal_id,
            &new_root_a,
            &new_seed_a,
            &new_root_b,
            &new_seed_b,
        );

        let leaf_a = verify_xmss_signature(sig_a, &digest, &cfg.root_a, &cfg.seed_a)
            .map_err(|_| ProgramError::from(VaultError::InvalidSignatureA))?;
        let leaf_b = verify_xmss_signature(sig_b, &digest, &cfg.root_b, &cfg.seed_b)
            .map_err(|_| ProgramError::from(VaultError::InvalidSignatureB))?;

        (new_root_a, new_seed_a, new_root_b, new_seed_b, leaf_a, leaf_b)
    };

    // Ensure the authorizing leaves were unused in the retiring epoch.
    VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_a, leaf_a)
        .map_err(|_| ProgramError::from(VaultError::LeafAlreadyUsedA))?;
    VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_b, leaf_b)
        .map_err(|_| ProgramError::from(VaultError::LeafAlreadyUsedB))?;

    // Atomically install fresh roots & reset bitmaps for the new epoch.
    cfg.root_a = new_root_a;
    cfg.seed_a = new_seed_a;
    cfg.root_b = new_root_b;
    cfg.seed_b = new_seed_b;
    cfg.used_bitmap_a = [0u64; 16];
    cfg.used_bitmap_b = [0u64; 16];
    cfg.epoch = cfg.epoch.checked_add(1).ok_or(VaultError::MathOverflow)?;
    cfg.pack(&mut config_ai.data.borrow_mut())?;

    close_pda_account(proposal_ai, payer)?;

    solana_program::msg!("PQSOL_MAINNET_ROTATE:{}:{}:{}", cfg.epoch, leaf_a, leaf_b);
    Ok(())
}

// ---------------------------------------------------------------------------
// 5 - CloseProposal
// ---------------------------------------------------------------------------

fn close_proposal(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    if !rest.is_empty() {
        return Err(VaultError::InvalidInstruction.into());
    }
    let payer = account(accounts, 0)?;
    let proposal_ai = account(accounts, 1)?;
    if !payer.is_signer {
        return Err(VaultError::Unauthorized.into());
    }
    if proposal_ai.owner != program_id {
        return Err(VaultError::BadProposal.into());
    }
    {
        let prop_data = proposal_ai.data.borrow();
        let hdr = ProposalHeader::unpack(&prop_data)?;
        if hdr.payer != *payer.key {
            return Err(VaultError::Unauthorized.into());
        }
    }
    close_pda_account(proposal_ai, payer)
}

// ---------------------------------------------------------------------------
// Unit tests (full XMSS keygen, signing, verification, state & adversarial checks)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xmss::{
        chain_step, hash_leaf, hash_node, message_to_digits, HASH_BYTES, MAX_LEAVES,
        MERKLE_HEIGHT, WOTS_L, WOTS_MAX_DIGIT,
    };

    fn derive_sk_elem(master: &[u8; 32], leaf_idx: u32, chain_idx: u8) -> [u8; 32] {
        hashv(&[b"TEST_SK", master, &leaf_idx.to_le_bytes(), &[chain_idx]]).to_bytes()
    }

    fn build_tree(master: &[u8; 32], pk_seed: &[u8; 32]) -> (Vec<[u8; 32]>, [u8; 32]) {
        let mut leaves = Vec::with_capacity(MAX_LEAVES as usize);
        for leaf_idx in 0..MAX_LEAVES {
            let leaf_le = leaf_idx.to_le_bytes();
            let mut endpoints = vec![0u8; WOTS_L * HASH_BYTES];
            for c in 0..WOTS_L {
                let mut cur = derive_sk_elem(master, leaf_idx, c as u8);
                for step in 0..WOTS_MAX_DIGIT {
                    cur = chain_step(pk_seed, &leaf_le, c as u8, step, &cur);
                }
                endpoints[c * 32..(c + 1) * 32].copy_from_slice(&cur);
            }
            leaves.push(hash_leaf(pk_seed, &leaf_le, &endpoints));
        }
        let mut level_nodes = leaves.clone();
        for level in 0..MERKLE_HEIGHT {
            let mut next = Vec::with_capacity(level_nodes.len() / 2);
            for i in 0..(level_nodes.len() / 2) {
                next.push(hash_node(
                    pk_seed,
                    level as u8,
                    i as u32,
                    &level_nodes[2 * i],
                    &level_nodes[2 * i + 1],
                ));
            }
            level_nodes = next;
        }
        (leaves, level_nodes[0])
    }

    fn sign_xmss(
        master: &[u8; 32],
        pk_seed: &[u8; 32],
        leaves: &[[u8; 32]],
        leaf_idx: u32,
        digest: &[u8; 32],
    ) -> Vec<u8> {
        let mut sig = Vec::with_capacity(XMSS_SIG_BYTES);
        sig.extend_from_slice(&leaf_idx.to_le_bytes());
        let leaf_le = leaf_idx.to_le_bytes();
        let digits = message_to_digits(digest);
        for c in 0..WOTS_L {
            let mut cur = derive_sk_elem(master, leaf_idx, c as u8);
            for step in 0..digits[c] {
                cur = chain_step(pk_seed, &leaf_le, c as u8, step, &cur);
            }
            sig.extend_from_slice(&cur);
        }
        let mut level_nodes = leaves.to_vec();
        let mut idx = leaf_idx as usize;
        for level in 0..MERKLE_HEIGHT {
            let sib = idx ^ 1;
            sig.extend_from_slice(&level_nodes[sib]);
            let mut next = Vec::with_capacity(level_nodes.len() / 2);
            for i in 0..(level_nodes.len() / 2) {
                next.push(hash_node(
                    pk_seed,
                    level as u8,
                    i as u32,
                    &level_nodes[2 * i],
                    &level_nodes[2 * i + 1],
                ));
            }
            level_nodes = next;
            idx >>= 1;
        }
        sig
    }

    #[test]
    fn xmss_roundtrip_and_tamper_rejection() {
        let master = [0x42u8; 32];
        let pk_seed = [0x11u8; 32];
        let (leaves, root) = build_tree(&master, &pk_seed);
        let pid = Pubkey::new_from_array([9u8; 32]);
        let cfg = config_pda(&pid).0;
        let mint = Pubkey::new_from_array([5u8; 32]);
        let recip = Pubkey::new_from_array([7u8; 32]);
        let recip_ata = Pubkey::new_from_array([8u8; 32]);
        let digest = compute_unlock_digest(
            &pid,
            &cfg,
            0,
            &[0xabu8; 32],
            &mint,
            &recip,
            &recip_ata,
            1_500_000,
        );
        assert_ne!(
            digest,
            compute_unlock_digest(
                &pid,
                &cfg,
                0,
                &[0xabu8; 32],
                &Pubkey::new_from_array([6u8; 32]),
                &recip,
                &recip_ata,
                1_500_000,
            )
        );
        assert_ne!(
            digest,
            compute_unlock_digest(
                &pid,
                &cfg,
                0,
                &[0xabu8; 32],
                &mint,
                &recip,
                &Pubkey::new_from_array([10u8; 32]),
                1_500_000,
            )
        );

        for leaf in [0u32, 37, 512, 1023] {
            let sig = sign_xmss(&master, &pk_seed, &leaves, leaf, &digest);
            assert_eq!(sig.len(), XMSS_SIG_BYTES);
            assert_eq!(verify_xmss_signature(&sig, &digest, &root, &pk_seed), Ok(leaf));

            // Flip 1 bit in signature -> MUST fail
            let mut bad_sig = sig.clone();
            bad_sig[100] ^= 0x01;
            assert!(verify_xmss_signature(&bad_sig, &digest, &root, &pk_seed).is_err());

            // Wrong digest -> MUST fail
            let mut bad_digest = digest;
            bad_digest[0] ^= 0x80;
            assert!(verify_xmss_signature(&sig, &bad_digest, &root, &pk_seed).is_err());

            // Wrong root -> MUST fail
            let mut bad_root = root;
            bad_root[31] ^= 0x01;
            assert!(verify_xmss_signature(&sig, &digest, &bad_root, &pk_seed).is_err());
        }
    }

    #[test]
    fn config_proposal_processed_pack_roundtrip() {
        let mut cfg = VaultConfig {
            mint: Pubkey::new_from_array([1u8; 32]),
            vault_ata: Pubkey::new_from_array([2u8; 32]),
            root_a: [3u8; 32],
            seed_a: [4u8; 32],
            root_b: [5u8; 32],
            seed_b: [6u8; 32],
            used_bitmap_a: [0u64; 16],
            used_bitmap_b: [0u64; 16],
            epoch: 2,
            max_unlock_raw: 1_000_000_000_000,
            total_unlocked_raw: 5_000_000,
            unlock_count: 3,
            mint_decimals: 6,
            config_bump: 254,
            vault_auth_bump: 253,
        };
        assert!(!VaultConfig::is_leaf_used(&cfg.used_bitmap_a, 777));
        assert!(VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_a, 777).is_ok());
        assert!(VaultConfig::is_leaf_used(&cfg.used_bitmap_a, 777));
        assert!(VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_a, 777).is_err());
        assert!(VaultConfig::mark_leaf_used(&mut cfg.used_bitmap_a, 1024).is_err());

        let mut buf = vec![0u8; CONFIG_SIZE];
        cfg.pack(&mut buf).unwrap();
        assert_eq!(VaultConfig::unpack(&buf).unwrap(), cfg);

        let prop = ProposalHeader {
            payer: Pubkey::new_from_array([8u8; 32]),
            proposal_id: [9u8; 32],
            kind: KIND_UNLOCK,
            payload_len: UNLOCK_PAYLOAD_LEN as u32,
            payload: [7u8; 128],
            sig_a_written: 1200,
            sig_b_written: 2468,
        };
        let mut pbuf = vec![0u8; PROPOSAL_SIZE];
        prop.pack(&mut pbuf).unwrap();
        assert_eq!(ProposalHeader::unpack(&pbuf).unwrap(), prop);

        let rec = ProcessedReturn {
            return_tx_id: [0x55u8; 32],
            recipient_owner: Pubkey::new_from_array([0x66u8; 32]),
            amount_raw: 99_000_000,
        };
        let mut rbuf = vec![0u8; PROCESSED_SIZE];
        rec.pack(&mut rbuf).unwrap();
        assert_eq!(ProcessedReturn::unpack(&rbuf).unwrap(), rec);
    }

    #[test]
    fn root_and_seed_validation_and_unknown_tag() {
        let ra = [1u8; 32];
        let sa = [11u8; 32];
        let rb = [2u8; 32];
        let sb = [22u8; 32];
        assert!(validate_roots_and_seeds(&ra, &sa, &rb, &sb).is_ok());
        assert_eq!(
            validate_roots_and_seeds(&[0u8; 32], &sa, &rb, &sb),
            Err(VaultError::InvalidArgument)
        );
        assert_eq!(
            validate_roots_and_seeds(&ra, &[0u8; 32], &rb, &sb),
            Err(VaultError::InvalidArgument)
        );
        assert_eq!(
            validate_roots_and_seeds(&ra, &sa, &[0u8; 32], &sb),
            Err(VaultError::InvalidArgument)
        );
        assert_eq!(
            validate_roots_and_seeds(&ra, &sa, &rb, &[0u8; 32]),
            Err(VaultError::InvalidArgument)
        );
        assert_eq!(
            validate_roots_and_seeds(&ra, &sa, &ra, &sb),
            Err(VaultError::InvalidArgument)
        );
        assert_eq!(
            validate_roots_and_seeds(&ra, &sa, &rb, &sa),
            Err(VaultError::InvalidArgument)
        );

        let pid = Pubkey::new_from_array([3u8; 32]);
        assert_eq!(
            process_instruction(&pid, &[], &[99]),
            Err(ProgramError::InvalidInstructionData)
        );
    }

    #[test]
    fn reserved_rotation_leaves_constant() {
        assert_eq!(MAX_LEAVES, 1024);
        assert_eq!(crate::xmss::RESERVED_ROTATE_LEAVES, 8);
        assert_eq!(MAX_UNLOCK_LEAVES, 1016);
        assert!(MAX_UNLOCK_LEAVES < MAX_LEAVES);
    }
}
