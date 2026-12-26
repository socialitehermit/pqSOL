//! Merkle Token Airdrop Distributor (Tags `10..=12`, Streamflow Distributor 1:1)
//! for `edge-escrow` — supports native `$PQSOL` and SPL tokens, off-curve ML-DSA-44
//! safe, 1 ML-DSA-44 signer per instruction (<= 4,928 B even at 1M recipients).
//!
//! Instruction tags:
//!   10 CreateAirdrop   [10, distributor_id:u64, merkle_root:32,
//!                       max_total_claim:u64, max_num_nodes:u64,
//!                       start_ts:i64, end_ts:i64, clawback_ts:i64]
//!   11 ClaimAirdrop    [11, index:u64, amount:u64, proof_len:u8,
//!                       proof_nodes: [32 * proof_len]]
//!   12 ClawbackAirdrop [12]

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    hash::hashv,
    program_error::ProgramError,
    program_option::COption,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    system_program,
    sysvar::Sysvar,
};
use spl_token::state::Mint;

use crate::{
    account, create_program_account, escrow_is_fresh, require_empty_rest, require_system_program,
    state::{
        airdrop_pda, airdrop_vault_pda, claim_status_pda, ClaimStatus, DistributorAccount,
        AIRDROP_SEED, AIRDROP_VAULT_SEED, CLAIM_STATUS_SEED, CLAIM_STATUS_SIZE, DISTRIBUTOR_SIZE,
    },
    streams::{check_token_account, check_token_program, create_ata_idempotent, spl_transfer},
    system_transfer, EdgeEscrowError,
};

pub const TAG_CREATE_AIRDROP: u8 = 10;
pub const TAG_CLAIM_AIRDROP: u8 = 11;
pub const TAG_CLAWBACK_AIRDROP: u8 = 12;

pub const CREATE_AIRDROP_PAYLOAD_LEN: usize = 80;
pub const CLAIM_AIRDROP_HEADER_LEN: usize = 17;
pub const MAX_PROOF_DEPTH: usize = 20;

pub const LEAF_PREFIX: &[u8] = b"PQSOL_AIRDROP_LEAF_V1";
pub const NODE_PREFIX: &[u8] = b"PQSOL_AIRDROP_NODE_V1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreateAirdropArgs {
    pub distributor_id: u64,
    pub merkle_root: [u8; 32],
    pub max_total_claim: u64,
    pub max_num_nodes: u64,
    pub start_ts: i64,
    pub end_ts: i64,
    pub clawback_ts: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimAirdropArgs {
    pub index: u64,
    pub amount: u64,
    pub proof: Vec<[u8; 32]>,
}

// ---------------------------------------------------------------------------
// Exact SHA-256 Merkle hashing & verification (sol_sha256 syscall on SBF)
// ---------------------------------------------------------------------------

pub fn compute_leaf_hash(index: u64, claimant: &Pubkey, amount: u64) -> [u8; 32] {
    hashv(&[
        LEAF_PREFIX,
        &index.to_le_bytes(),
        claimant.as_ref(),
        &amount.to_le_bytes(),
    ])
    .to_bytes()
}

pub fn compute_parent_hash(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    if a <= b {
        hashv(&[NODE_PREFIX, a.as_ref(), b.as_ref()]).to_bytes()
    } else {
        hashv(&[NODE_PREFIX, b.as_ref(), a.as_ref()]).to_bytes()
    }
}

pub fn verify_merkle_proof(root: &[u8; 32], leaf: [u8; 32], proof: &[[u8; 32]]) -> bool {
    if proof.len() > MAX_PROOF_DEPTH {
        return false;
    }
    let mut computed = leaf;
    for node in proof {
        computed = compute_parent_hash(&computed, node);
    }
    computed == *root
}

// ---------------------------------------------------------------------------
// instruction parsing & pure validation helpers (unit-tested)
// ---------------------------------------------------------------------------

pub fn parse_create_airdrop(d: &[u8]) -> Result<CreateAirdropArgs, ProgramError> {
    if d.len() != CREATE_AIRDROP_PAYLOAD_LEN {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    Ok(CreateAirdropArgs {
        distributor_id: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        merkle_root: d[8..40].try_into().unwrap(),
        max_total_claim: u64::from_le_bytes(d[40..48].try_into().unwrap()),
        max_num_nodes: u64::from_le_bytes(d[48..56].try_into().unwrap()),
        start_ts: i64::from_le_bytes(d[56..64].try_into().unwrap()),
        end_ts: i64::from_le_bytes(d[64..72].try_into().unwrap()),
        clawback_ts: i64::from_le_bytes(d[72..80].try_into().unwrap()),
    })
}

pub fn parse_claim_airdrop(d: &[u8]) -> Result<ClaimAirdropArgs, ProgramError> {
    if d.len() < CLAIM_AIRDROP_HEADER_LEN {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let proof_len = d[16] as usize;
    if proof_len > MAX_PROOF_DEPTH {
        return Err(EdgeEscrowError::ProofTooLong.into());
    }
    let expected_len = CLAIM_AIRDROP_HEADER_LEN + proof_len * 32;
    if d.len() != expected_len {
        return Err(EdgeEscrowError::InvalidInstruction.into());
    }
    let mut proof = Vec::with_capacity(proof_len);
    for i in 0..proof_len {
        let start = CLAIM_AIRDROP_HEADER_LEN + i * 32;
        let node: [u8; 32] = d[start..start + 32].try_into().unwrap();
        proof.push(node);
    }
    Ok(ClaimAirdropArgs {
        index: u64::from_le_bytes(d[0..8].try_into().unwrap()),
        amount: u64::from_le_bytes(d[8..16].try_into().unwrap()),
        proof,
    })
}

/// Validates `CreateAirdrop` args and returns normalized `start_ts`.
pub fn validate_create_airdrop_args(
    args: &CreateAirdropArgs,
    now_unix: i64,
) -> Result<i64, EdgeEscrowError> {
    if args.max_total_claim == 0 {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    if args.max_num_nodes == 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.start_ts < 0 || args.end_ts < 0 || args.clawback_ts <= 0 {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    let effective_start = if args.start_ts == 0 {
        now_unix
    } else {
        args.start_ts
    };
    if args.end_ts > 0 && args.end_ts < effective_start {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.clawback_ts < effective_start {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    if args.end_ts > 0 && args.clawback_ts < args.end_ts {
        return Err(EdgeEscrowError::InvalidConditions);
    }
    Ok(effective_start)
}

/// Validates `ClaimAirdrop` conditions and returns `(new_total_claimed, new_num_nodes_claimed)`.
pub fn validate_claim_airdrop(
    dist: &DistributorAccount,
    claimant: &Pubkey,
    claimant_signed: bool,
    args: &ClaimAirdropArgs,
    now_unix: i64,
) -> Result<(u64, u64), EdgeEscrowError> {
    if !claimant_signed {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if args.amount == 0 {
        return Err(EdgeEscrowError::InvalidAmount);
    }
    if dist.clawed_back != 0 {
        return Err(EdgeEscrowError::AirdropAlreadyClawedBack);
    }
    if now_unix < dist.start_ts {
        return Err(EdgeEscrowError::AirdropNotStarted);
    }
    if dist.end_ts > 0 && now_unix > dist.end_ts {
        return Err(EdgeEscrowError::AirdropEnded);
    }
    if args.proof.len() > MAX_PROOF_DEPTH {
        return Err(EdgeEscrowError::ProofTooLong);
    }
    let new_total = dist
        .total_claimed
        .checked_add(args.amount)
        .ok_or(EdgeEscrowError::MathOverflow)?;
    if new_total > dist.max_total_claim {
        return Err(EdgeEscrowError::AirdropCapExceeded);
    }
    let new_nodes = dist
        .num_nodes_claimed
        .checked_add(1)
        .ok_or(EdgeEscrowError::MathOverflow)?;
    if new_nodes > dist.max_num_nodes {
        return Err(EdgeEscrowError::AirdropCapExceeded);
    }
    let leaf = compute_leaf_hash(args.index, claimant, args.amount);
    if !verify_merkle_proof(&dist.merkle_root, leaf, &args.proof) {
        return Err(EdgeEscrowError::InvalidMerkleProof);
    }
    Ok((new_total, new_nodes))
}

pub fn validate_clawback_airdrop(
    dist: &DistributorAccount,
    creator: &Pubkey,
    creator_signed: bool,
    now_unix: i64,
) -> Result<(), EdgeEscrowError> {
    if !creator_signed || creator != &dist.creator {
        return Err(EdgeEscrowError::Unauthorized);
    }
    if dist.clawed_back != 0 {
        return Err(EdgeEscrowError::AirdropAlreadyClawedBack);
    }
    if now_unix < dist.clawback_ts {
        return Err(EdgeEscrowError::AirdropClawbackTooEarly);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// account helpers
// ---------------------------------------------------------------------------

fn load_distributor(
    program_id: &Pubkey,
    ai: &AccountInfo,
) -> Result<DistributorAccount, ProgramError> {
    if ai.owner != program_id {
        return Err(EdgeEscrowError::BadEscrow.into());
    }
    let dist = DistributorAccount::unpack(&ai.data.borrow())?;
    let (expected, bump) = airdrop_pda(program_id, &dist.creator, dist.distributor_id);
    if ai.key != &expected || dist.bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(dist)
}

fn write_distributor(ai: &AccountInfo, dist: &DistributorAccount) -> ProgramResult {
    dist.pack(&mut ai.data.borrow_mut())
}

fn check_native_airdrop_vault(
    program_id: &Pubkey,
    dist_key: &Pubkey,
    ai: &AccountInfo,
    stored_vault_bump: u8,
) -> Result<u8, ProgramError> {
    let (expected, bump) = airdrop_vault_pda(program_id, dist_key);
    if ai.key != &expected || stored_vault_bump != bump {
        return Err(EdgeEscrowError::BadPda.into());
    }
    if ai.owner != &system_program::ID || !ai.data_is_empty() {
        return Err(EdgeEscrowError::BadPda.into());
    }
    Ok(bump)
}

// ---------------------------------------------------------------------------
// 10 - CreateAirdrop (1 ML-DSA-44 signer)
// ---------------------------------------------------------------------------

pub fn create_airdrop(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_create_airdrop(rest)?;
    let creator = account(accounts, 0)?;
    let mint_ai = account(accounts, 1)?;
    let dist_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    if !creator.is_signer {
        return Err(EdgeEscrowError::Unauthorized.into());
    }
    require_system_program(system_program_ai)?;

    let clock = Clock::get()?;
    let start_ts = validate_create_airdrop_args(&args, clock.unix_timestamp)?;

    let id_le = args.distributor_id.to_le_bytes();
    let (dist_key, bump) = airdrop_pda(program_id, creator.key, args.distributor_id);
    if dist_ai.key != &dist_key {
        return Err(EdgeEscrowError::BadPda.into());
    }
    escrow_is_fresh(
        dist_ai.owner,
        dist_ai.lamports(),
        dist_ai.data_is_empty(),
        program_id,
    )?;

    let is_native = *mint_ai.key == Pubkey::default();
    let (vault_pda_key, vault_bump) = airdrop_vault_pda(program_id, &dist_key);

    create_program_account(
        creator,
        dist_ai,
        system_program_ai,
        program_id,
        DISTRIBUTOR_SIZE,
        &[AIRDROP_SEED, creator.key.as_ref(), &id_le, &[bump]],
    )?;

    if is_native {
        if vault_ai.key != &vault_pda_key {
            return Err(EdgeEscrowError::BadPda.into());
        }
        if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
            return Err(EdgeEscrowError::BadPda.into());
        }
        let rent_min = Rent::get()?.minimum_balance(0);
        let required = args
            .max_total_claim
            .checked_add(rent_min)
            .ok_or(EdgeEscrowError::MathOverflow)?;
        let current = vault_ai.lamports();
        if current < required {
            system_transfer(creator, vault_ai, system_program_ai, required - current, None)?;
        }
    } else {
        if mint_ai.owner != &spl_token::ID {
            return Err(EdgeEscrowError::InvalidTokenAccount.into());
        }
        let _mint = Mint::unpack_from_slice(&mint_ai.data.borrow())
            .map_err(|_| EdgeEscrowError::InvalidTokenAccount)?;

        let creator_ata_ai = account(accounts, 5)?;
        let token_program_ai = account(accounts, 6)?;
        check_token_program(token_program_ai)?;
        let creator_acct = check_token_account(creator_ata_ai, mint_ai.key, creator.key)?;
        if creator_acct.amount < args.max_total_claim {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }

        if vault_ai.owner != &spl_token::ID {
            if vault_ai.owner != &system_program::ID || !vault_ai.data_is_empty() {
                return Err(EdgeEscrowError::BadPda.into());
            }
            let ata_program_ai = account(accounts, 7)?;
            create_ata_idempotent(
                creator,
                vault_ai,
                dist_ai,
                mint_ai,
                system_program_ai,
                token_program_ai,
                ata_program_ai,
            )?;
        }
        let vault_acct = check_token_account(vault_ai, mint_ai.key, &dist_key)?;
        if vault_acct.delegate != COption::None || vault_acct.close_authority != COption::None {
            return Err(EdgeEscrowError::InvalidTokenAccount.into());
        }
        spl_transfer(
            token_program_ai,
            creator_ata_ai,
            vault_ai,
            creator,
            args.max_total_claim,
            None,
        )?;
    }

    let dist = DistributorAccount {
        creator: *creator.key,
        mint: *mint_ai.key,
        distributor_id: args.distributor_id,
        merkle_root: args.merkle_root,
        max_total_claim: args.max_total_claim,
        total_claimed: 0,
        max_num_nodes: args.max_num_nodes,
        num_nodes_claimed: 0,
        start_ts,
        end_ts: args.end_ts,
        clawback_ts: args.clawback_ts,
        clawed_back: 0,
        bump,
        vault_bump,
    };
    write_distributor(dist_ai, &dist)?;

    solana_program::msg!(
        "PQ_AIRDROP_CREATE:{}:{}:{}:{}:{}",
        dist_ai.key,
        creator.key,
        mint_ai.key,
        args.max_total_claim,
        args.max_num_nodes
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 11 - ClaimAirdrop (1 ML-DSA-44 signer, off-curve safe)
// ---------------------------------------------------------------------------

pub fn claim_airdrop(program_id: &Pubkey, accounts: &[AccountInfo], rest: &[u8]) -> ProgramResult {
    let args = parse_claim_airdrop(rest)?;
    let claimant = account(accounts, 0)?;
    let dist_ai = account(accounts, 1)?;
    let claim_status_ai = account(accounts, 2)?;
    let vault_ai = account(accounts, 3)?;
    let system_program_ai = account(accounts, 4)?;

    require_system_program(system_program_ai)?;

    let mut dist = load_distributor(program_id, dist_ai)?;
    let index_le = args.index.to_le_bytes();
    let (claim_key, claim_bump) = claim_status_pda(program_id, dist_ai.key, args.index);
    if claim_status_ai.key != &claim_key {
        return Err(EdgeEscrowError::BadPda.into());
    }
    if claim_status_ai.owner != &system_program::ID || !claim_status_ai.data_is_empty() {
        return Err(EdgeEscrowError::AlreadyClaimed.into());
    }

    let clock = Clock::get()?;
    let (new_total, new_nodes) = validate_claim_airdrop(
        &dist,
        claimant.key,
        claimant.is_signer,
        &args,
        clock.unix_timestamp,
    )?;

    // Create permanent replay-guard ClaimStatus PDA (paid by claimant, dust-safe).
    create_program_account(
        claimant,
        claim_status_ai,
        system_program_ai,
        program_id,
        CLAIM_STATUS_SIZE,
        &[
            CLAIM_STATUS_SEED,
            dist_ai.key.as_ref(),
            &index_le,
            &[claim_bump],
        ],
    )?;
    let status = ClaimStatus {
        distributor: *dist_ai.key,
        index: args.index,
        amount: args.amount,
        claimed_at: clock.unix_timestamp,
    };
    status.pack(&mut claim_status_ai.data.borrow_mut())?;

    let dist_creator = dist.creator;
    let dist_id_le = dist.distributor_id.to_le_bytes();
    let dist_bump = dist.bump;

    dist.total_claimed = new_total;
    dist.num_nodes_claimed = new_nodes;
    write_distributor(dist_ai, &dist)?;

    if dist.is_native() {
        let vault_bump =
            check_native_airdrop_vault(program_id, dist_ai.key, vault_ai, dist.vault_bump)?;
        if vault_ai.lamports() < args.amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        system_transfer(
            vault_ai,
            claimant,
            system_program_ai,
            args.amount,
            Some(&[AIRDROP_VAULT_SEED, dist_ai.key.as_ref(), &[vault_bump]]),
        )?;
    } else {
        let claimant_ata_ai = account(accounts, 5)?;
        let token_program_ai = account(accounts, 6)?;
        check_token_program(token_program_ai)?;
        let vault_acct = check_token_account(vault_ai, &dist.mint, dist_ai.key)?;
        if vault_acct.amount < args.amount {
            return Err(EdgeEscrowError::InsufficientVault.into());
        }
        check_token_account(claimant_ata_ai, &dist.mint, claimant.key)?;
        spl_transfer(
            token_program_ai,
            vault_ai,
            claimant_ata_ai,
            dist_ai,
            args.amount,
            Some(&[AIRDROP_SEED, dist_creator.as_ref(), &dist_id_le, &[dist_bump]]),
        )?;
    }

    solana_program::msg!(
        "PQ_AIRDROP_CLAIMED:{}:{}:{}:{}",
        dist_ai.key,
        args.index,
        claimant.key,
        args.amount
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 12 - ClawbackAirdrop (1 ML-DSA-44 signer)
// ---------------------------------------------------------------------------

pub fn clawback_airdrop(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    rest: &[u8],
) -> ProgramResult {
    require_empty_rest(rest)?;

    let creator = account(accounts, 0)?;
    let dist_ai = account(accounts, 1)?;
    let vault_ai = account(accounts, 2)?;
    let system_program_ai = account(accounts, 3)?;

    require_system_program(system_program_ai)?;

    let mut dist = load_distributor(program_id, dist_ai)?;
    let clock = Clock::get()?;
    validate_clawback_airdrop(&dist, creator.key, creator.is_signer, clock.unix_timestamp)?;

    let dist_creator = dist.creator;
    let dist_id_le = dist.distributor_id.to_le_bytes();
    let dist_bump = dist.bump;

    dist.clawed_back = 1;
    write_distributor(dist_ai, &dist)?;

    let swept = if dist.is_native() {
        let vault_bump =
            check_native_airdrop_vault(program_id, dist_ai.key, vault_ai, dist.vault_bump)?;
        let remaining = vault_ai.lamports();
        if remaining > 0 {
            system_transfer(
                vault_ai,
                creator,
                system_program_ai,
                remaining,
                Some(&[AIRDROP_VAULT_SEED, dist_ai.key.as_ref(), &[vault_bump]]),
            )?;
        }
        remaining
    } else {
        let creator_ata_ai = account(accounts, 4)?;
        let token_program_ai = account(accounts, 5)?;
        check_token_program(token_program_ai)?;
        let vault_acct = check_token_account(vault_ai, &dist.mint, dist_ai.key)?;
        check_token_account(creator_ata_ai, &dist.mint, &dist.creator)?;
        let remaining = vault_acct.amount;
        if remaining > 0 {
            spl_transfer(
                token_program_ai,
                vault_ai,
                creator_ata_ai,
                dist_ai,
                remaining,
                Some(&[AIRDROP_SEED, dist_creator.as_ref(), &dist_id_le, &[dist_bump]]),
            )?;
        }
        remaining
    };

    solana_program::msg!(
        "PQ_AIRDROP_CLAWBACK:{}:{}:{}",
        dist_ai.key,
        creator.key,
        swept
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process_instruction;

    fn program_id() -> Pubkey {
        Pubkey::new_from_array([9u8; 32])
    }

    fn creator() -> Pubkey {
        Pubkey::new_from_array([10u8; 32])
    }

    fn claimant(n: u8) -> Pubkey {
        Pubkey::new_from_array([n; 32])
    }

    /// Build a balanced/promoted sorted-pair SHA-256 Merkle tree identical to JS.
    fn build_tree(entries: &[(u64, Pubkey, u64)]) -> ([u8; 32], Vec<Vec<[u8; 32]>>) {
        assert!(!entries.is_empty());
        let leaves: Vec<[u8; 32]> = entries
            .iter()
            .map(|(idx, pk, amt)| compute_leaf_hash(*idx, pk, *amt))
            .collect();
        let mut proofs: Vec<Vec<[u8; 32]>> = vec![Vec::new(); leaves.len()];
        let mut layer: Vec<(Vec<usize>, [u8; 32])> = leaves
            .into_iter()
            .enumerate()
            .map(|(i, h)| (vec![i], h))
            .collect();
        while layer.len() > 1 {
            let mut next = Vec::with_capacity((layer.len() + 1) / 2);
            let mut i = 0;
            while i < layer.len() {
                if i + 1 < layer.len() {
                    let (ref left_idxs, left_h) = layer[i];
                    let (ref right_idxs, right_h) = layer[i + 1];
                    for &idx in left_idxs {
                        proofs[idx].push(right_h);
                    }
                    for &idx in right_idxs {
                        proofs[idx].push(left_h);
                    }
                    let mut merged = Vec::with_capacity(left_idxs.len() + right_idxs.len());
                    merged.extend_from_slice(left_idxs);
                    merged.extend_from_slice(right_idxs);
                    next.push((merged, compute_parent_hash(&left_h, &right_h)));
                    i += 2;
                } else {
                    next.push(layer[i].clone());
                    i += 1;
                }
            }
            layer = next;
        }
        (layer[0].1, proofs)
    }

    fn sample_distributor(root: [u8; 32]) -> DistributorAccount {
        DistributorAccount {
            creator: creator(),
            mint: Pubkey::default(),
            distributor_id: 42,
            merkle_root: root,
            max_total_claim: 1_000,
            total_claimed: 0,
            max_num_nodes: 3,
            num_nodes_claimed: 0,
            start_ts: 1_000,
            end_ts: 2_000,
            clawback_ts: 2_500,
            clawed_back: 0,
            bump: 254,
            vault_bump: 253,
        }
    }

    #[test]
    fn distributor_and_claim_status_layouts_exact() {
        assert_eq!(DISTRIBUTOR_SIZE, 184);
        assert_eq!(CLAIM_STATUS_SIZE, 64);

        let root = [0xABu8; 32];
        let dist = sample_distributor(root);
        let mut buf = vec![0u8; DISTRIBUTOR_SIZE];
        dist.pack(&mut buf).unwrap();
        assert_eq!(&buf[0..8], b"PQADRP01");
        assert_eq!(&buf[8..40], &[10u8; 32]);
        assert_eq!(&buf[40..72], &[0u8; 32]);
        assert_eq!(&buf[72..80], &42u64.to_le_bytes());
        assert_eq!(&buf[80..112], &root);
        assert_eq!(&buf[112..120], &1_000u64.to_le_bytes());
        assert_eq!(&buf[120..128], &0u64.to_le_bytes());
        assert_eq!(&buf[128..136], &3u64.to_le_bytes());
        assert_eq!(&buf[136..144], &0u64.to_le_bytes());
        assert_eq!(&buf[144..152], &1_000i64.to_le_bytes());
        assert_eq!(&buf[152..160], &2_000i64.to_le_bytes());
        assert_eq!(&buf[160..168], &2_500i64.to_le_bytes());
        assert_eq!(buf[168], 0);
        assert_eq!(buf[169], 254);
        assert_eq!(buf[170], 253);
        assert_eq!(&buf[171..184], &[0u8; 13]);
        assert_eq!(DistributorAccount::unpack(&buf).unwrap(), dist);

        let cs = ClaimStatus {
            distributor: Pubkey::new_from_array([7u8; 32]),
            index: 9,
            amount: 500,
            claimed_at: 1_234,
        };
        let mut cbuf = vec![0u8; CLAIM_STATUS_SIZE];
        cs.pack(&mut cbuf).unwrap();
        assert_eq!(&cbuf[0..8], b"PQACLM01");
        assert_eq!(ClaimStatus::unpack(&cbuf).unwrap(), cs);

        // Corrupt discriminator / length / clawed_back rejected.
        let mut bad = buf.clone();
        bad[0] = b'X';
        assert_eq!(DistributorAccount::unpack(&bad), Err(ProgramError::InvalidAccountData));
        let mut bad_cb = buf.clone();
        bad_cb[168] = 2;
        assert_eq!(DistributorAccount::unpack(&bad_cb), Err(ProgramError::InvalidAccountData));
        assert_eq!(ClaimStatus::unpack(&cbuf[..63]), Err(ProgramError::InvalidAccountData));
    }

    #[test]
    fn airdrop_pda_derivations_match_seeds() {
        let pid = program_id();
        let c = creator();
        let (dp, db) = airdrop_pda(&pid, &c, 42);
        assert_eq!(
            (dp, db),
            Pubkey::find_program_address(&[b"pq-airdrop", c.as_ref(), &42u64.to_le_bytes()], &pid)
        );
        let (vp, vb) = airdrop_vault_pda(&pid, &dp);
        assert_eq!(
            (vp, vb),
            Pubkey::find_program_address(&[b"pq-airdrop-vault", dp.as_ref()], &pid)
        );
        let (cp, cb) = claim_status_pda(&pid, &dp, 7);
        assert_eq!(
            (cp, cb),
            Pubkey::find_program_address(
                &[b"pq-airdrop-claim", dp.as_ref(), &7u64.to_le_bytes()],
                &pid
            )
        );
        assert_ne!(cp, claim_status_pda(&pid, &dp, 8).0);
    }

    #[test]
    fn merkle_proof_valid_tampered_wrong_claimant_wrong_index() {
        let entries = vec![
            (0u64, claimant(1), 250u64),
            (1u64, claimant(2), 350u64),
            (2u64, claimant(3), 400u64),
        ];
        let (root, proofs) = build_tree(&entries);
        let dist = sample_distributor(root);

        // Every legitimate claimant verifies.
        for (i, (idx, pk, amt)) in entries.iter().enumerate() {
            let args = ClaimAirdropArgs {
                index: *idx,
                amount: *amt,
                proof: proofs[i].clone(),
            };
            let res = validate_claim_airdrop(&dist, pk, true, &args, 1_500).unwrap();
            assert_eq!(res, (*amt, 1));
        }

        // Tampered amount rejected.
        let tampered_amt = ClaimAirdropArgs {
            index: 0,
            amount: 251,
            proof: proofs[0].clone(),
        };
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), true, &tampered_amt, 1_500),
            Err(EdgeEscrowError::InvalidMerkleProof)
        );

        // Wrong claimant rejected.
        let valid0 = ClaimAirdropArgs {
            index: 0,
            amount: 250,
            proof: proofs[0].clone(),
        };
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(2), true, &valid0, 1_500),
            Err(EdgeEscrowError::InvalidMerkleProof)
        );

        // Wrong index rejected.
        let wrong_idx = ClaimAirdropArgs {
            index: 1,
            amount: 250,
            proof: proofs[0].clone(),
        };
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), true, &wrong_idx, 1_500),
            Err(EdgeEscrowError::InvalidMerkleProof)
        );

        // Tampered proof node rejected.
        let mut bad_proof = proofs[0].clone();
        bad_proof[0][0] ^= 0x01;
        let tampered_node = ClaimAirdropArgs {
            index: 0,
            amount: 250,
            proof: bad_proof,
        };
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), true, &tampered_node, 1_500),
            Err(EdgeEscrowError::InvalidMerkleProof)
        );

        // Unsigned rejected; timing guards enforced.
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), false, &valid0, 1_500),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), true, &valid0, 999),
            Err(EdgeEscrowError::AirdropNotStarted)
        );
        assert_eq!(
            validate_claim_airdrop(&dist, &claimant(1), true, &valid0, 2_001),
            Err(EdgeEscrowError::AirdropEnded)
        );

        // Cap exceeded rejected.
        let mut capped = dist;
        capped.total_claimed = 800;
        assert_eq!(
            validate_claim_airdrop(&capped, &claimant(1), true, &valid0, 1_500),
            Err(EdgeEscrowError::AirdropCapExceeded)
        );
        let mut node_capped = dist;
        node_capped.num_nodes_claimed = 3;
        assert_eq!(
            validate_claim_airdrop(&node_capped, &claimant(1), true, &valid0, 1_500),
            Err(EdgeEscrowError::AirdropCapExceeded)
        );

        // Clawed back blocks claims.
        let mut cb = dist;
        cb.clawed_back = 1;
        assert_eq!(
            validate_claim_airdrop(&cb, &claimant(1), true, &valid0, 1_500),
            Err(EdgeEscrowError::AirdropAlreadyClawedBack)
        );

        // Single-leaf tree with empty proof works.
        let single = vec![(0u64, claimant(7), 999u64)];
        let (sroot, sproofs) = build_tree(&single);
        assert!(sproofs[0].is_empty());
        assert!(verify_merkle_proof(&sroot, compute_leaf_hash(0, &claimant(7), 999), &[]));

        // Cross-language test vector (also asserted in backend/test/streams.test.js).
        assert_eq!(
            hex_encode(&compute_leaf_hash(0, &claimant(1), 250)),
            "7d3a70fa624ab50f622a8fac735ba4a33fe3dbe40a7a7474811c6ff35182c576"
        );
        assert_eq!(
            hex_encode(&root),
            "093ed0145149f8175f3e515f9e5439ca796467bae775c4a42779b93320cf3cbe"
        );
        // Verify sorted-pair symmetry: parent(a, b) == parent(b, a).
        let h1 = compute_leaf_hash(0, &claimant(1), 250);
        let h2 = compute_leaf_hash(1, &claimant(2), 350);
        assert_eq!(compute_parent_hash(&h1, &h2), compute_parent_hash(&h2, &h1));
    }

    fn hex_encode(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            s.push_str(&format!("{:02x}", b));
        }
        s
    }

    #[test]
    fn clawback_timing_and_authorization() {
        let dist = sample_distributor([0u8; 32]);
        // Before clawback_ts rejected.
        assert_eq!(
            validate_clawback_airdrop(&dist, &creator(), true, 2_499),
            Err(EdgeEscrowError::AirdropClawbackTooEarly)
        );
        // At and after clawback_ts allowed for creator.
        assert_eq!(validate_clawback_airdrop(&dist, &creator(), true, 2_500), Ok(()));
        assert_eq!(validate_clawback_airdrop(&dist, &creator(), true, 9_999), Ok(()));
        // Wrong authority or unsigned rejected.
        assert_eq!(
            validate_clawback_airdrop(&dist, &claimant(1), true, 2_500),
            Err(EdgeEscrowError::Unauthorized)
        );
        assert_eq!(
            validate_clawback_airdrop(&dist, &creator(), false, 2_500),
            Err(EdgeEscrowError::Unauthorized)
        );
        // Double clawback rejected.
        let mut done = dist;
        done.clawed_back = 1;
        assert_eq!(
            validate_clawback_airdrop(&done, &creator(), true, 2_500),
            Err(EdgeEscrowError::AirdropAlreadyClawedBack)
        );
    }

    #[test]
    fn parse_and_validate_airdrop_instructions() {
        let args = CreateAirdropArgs {
            distributor_id: 7,
            merkle_root: [0x11u8; 32],
            max_total_claim: 5_000,
            max_num_nodes: 10,
            start_ts: 1_000,
            end_ts: 2_000,
            clawback_ts: 2_500,
        };
        let mut buf = Vec::new();
        buf.extend_from_slice(&args.distributor_id.to_le_bytes());
        buf.extend_from_slice(&args.merkle_root);
        buf.extend_from_slice(&args.max_total_claim.to_le_bytes());
        buf.extend_from_slice(&args.max_num_nodes.to_le_bytes());
        buf.extend_from_slice(&args.start_ts.to_le_bytes());
        buf.extend_from_slice(&args.end_ts.to_le_bytes());
        buf.extend_from_slice(&args.clawback_ts.to_le_bytes());
        assert_eq!(buf.len(), CREATE_AIRDROP_PAYLOAD_LEN);
        assert_eq!(parse_create_airdrop(&buf).unwrap(), args);
        assert_eq!(validate_create_airdrop_args(&args, 500), Ok(1_000));

        // Zero start_ts normalizes to now_unix.
        let mut z = args;
        z.start_ts = 0;
        assert_eq!(validate_create_airdrop_args(&z, 500), Ok(500));

        // clawback_ts < end_ts rejected.
        let mut bad_cb = args;
        bad_cb.clawback_ts = 1_999;
        assert_eq!(
            validate_create_airdrop_args(&bad_cb, 500),
            Err(EdgeEscrowError::InvalidConditions)
        );

        // Proof too long (> 20) rejected.
        let mut long_proof = vec![0u8; CLAIM_AIRDROP_HEADER_LEN + 21 * 32];
        long_proof[16] = 21;
        assert_eq!(
            parse_claim_airdrop(&long_proof),
            Err(EdgeEscrowError::ProofTooLong.into())
        );

        // Dispatch framing checks.
        let pid = program_id();
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CREATE_AIRDROP]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CLAIM_AIRDROP, 0, 1]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
        assert_eq!(
            process_instruction(&pid, &[], &[TAG_CLAWBACK_AIRDROP, 99]),
            Err(EdgeEscrowError::InvalidInstruction.into())
        );
    }
}
