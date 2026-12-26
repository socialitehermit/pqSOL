//! Full 256-bit XMSS-SHA256 (Height-10, 1,024 leaves) + WOTS+ (w = 16, L = 67)
//! verifier using Solana's native `sol_sha256` syscall (`hashv`).
//!
//! Zero elliptic curves, zero truncated hashes, zero heap bloat:
//!   - Chain count: L1 = 64 message nibbles + L2 = 3 checksum nibbles = 67
//!   - Element size: 32 bytes (full 256-bit SHA-256)
//!   - Merkle height: 10 (1,024 one-time keys per root epoch)
//!   - Signature wire layout (2,468 bytes):
//!       [0..4]        leaf_idx (u32 LE, 0..1023)
//!       [4..2148]     wots_sig (67 * 32 bytes)
//!       [2148..2468]  auth_path (10 * 32 bytes, bottom-up)

use solana_program::hash::hashv;

pub const WOTS_W: usize = 16;
pub const WOTS_MAX_DIGIT: u8 = 15;
pub const WOTS_L1: usize = 64;
pub const WOTS_L2: usize = 3;
pub const WOTS_L: usize = WOTS_L1 + WOTS_L2; // 67
pub const HASH_BYTES: usize = 32;
pub const MERKLE_HEIGHT: usize = 10;
pub const MAX_LEAVES: u32 = 1 << MERKLE_HEIGHT; // 1024
/// Reserve the top 8 leaves (1016..1023) strictly for ExecuteRotateRoots so
/// ExecuteUnlock can never exhaust the tree and brick key rotation.
pub const RESERVED_ROTATE_LEAVES: u32 = 8;
pub const MAX_UNLOCK_LEAVES: u32 = MAX_LEAVES - RESERVED_ROTATE_LEAVES; // 1016
pub const XMSS_SIG_BYTES: usize = 4 + (WOTS_L * HASH_BYTES) + (MERKLE_HEIGHT * HASH_BYTES); // 2468

pub const DOMAIN_CHAIN: &[u8] = b"PQSOL_XMSS_CHAIN";
pub const DOMAIN_LEAF: &[u8] = b"PQSOL_XMSS_LEAF";
pub const DOMAIN_NODE: &[u8] = b"PQSOL_XMSS_NODE";

/// Computes the 67 base-16 WOTS+ digits (64 message nibbles + 3 checksum nibbles).
pub fn message_to_digits(digest: &[u8; 32]) -> [u8; WOTS_L] {
    let mut digits = [0u8; WOTS_L];
    let mut csum: u32 = 0;
    for i in 0..32 {
        let hi = (digest[i] >> 4) & 0x0f;
        let lo = digest[i] & 0x0f;
        digits[2 * i] = hi;
        digits[2 * i + 1] = lo;
        csum += (WOTS_MAX_DIGIT - hi) as u32;
        csum += (WOTS_MAX_DIGIT - lo) as u32;
    }
    // Max checksum is 64 * 15 = 960, which fits in 3 base-16 digits (max 4095).
    digits[64] = ((csum >> 8) & 0x0f) as u8;
    digits[65] = ((csum >> 4) & 0x0f) as u8;
    digits[66] = (csum & 0x0f) as u8;
    digits
}

/// One domain-separated WOTS+ chain step using native `sol_sha256`.
#[inline]
pub fn chain_step(
    pk_seed: &[u8; 32],
    leaf_idx_le: &[u8; 4],
    chain_idx: u8,
    step: u8,
    val: &[u8; 32],
) -> [u8; 32] {
    let meta = [chain_idx, step];
    hashv(&[DOMAIN_CHAIN, pk_seed, leaf_idx_le, &meta, val]).to_bytes()
}

/// Computes the Merkle leaf hash from all 67 WOTS+ chain endpoints.
/// Uses a heap-backed buffer to keep SBF stack frame tiny (< 512 B).
pub fn hash_leaf(pk_seed: &[u8; 32], leaf_idx_le: &[u8; 4], endpoints: &[u8]) -> [u8; 32] {
    hashv(&[DOMAIN_LEAF, pk_seed, leaf_idx_le, endpoints]).to_bytes()
}

/// Computes one internal Merkle node hash at `level` (0..MERKLE_HEIGHT-1).
#[inline]
pub fn hash_node(
    pk_seed: &[u8; 32],
    level: u8,
    parent_idx: u32,
    left: &[u8; 32],
    right: &[u8; 32],
) -> [u8; 32] {
    let lvl = [level];
    let idx_le = parent_idx.to_le_bytes();
    hashv(&[DOMAIN_NODE, pk_seed, &lvl, &idx_le, left, right]).to_bytes()
}

/// Verifies a 2,468-byte XMSS-SHA256 signature against `(expected_root, pk_seed, digest)`.
/// Returns `Ok(leaf_idx)` on exact root match, or `Err(())` on invalid index or mismatch.
pub fn verify_xmss_signature(
    sig: &[u8],
    digest: &[u8; 32],
    expected_root: &[u8; 32],
    pk_seed: &[u8; 32],
) -> Result<u32, ()> {
    if sig.len() != XMSS_SIG_BYTES {
        return Err(());
    }
    let leaf_idx = u32::from_le_bytes(sig[0..4].try_into().unwrap());
    if leaf_idx >= MAX_LEAVES {
        return Err(());
    }
    let leaf_idx_le = leaf_idx.to_le_bytes();
    let digits = message_to_digits(digest);

    // Heap-allocate the 2,144-byte WOTS+ public key endpoints to stay far below SBF's 4 KB stack limit.
    let mut endpoints = vec![0u8; WOTS_L * HASH_BYTES];
    let mut cur = [0u8; 32];

    for chain_idx in 0..WOTS_L {
        let start = 4 + chain_idx * HASH_BYTES;
        cur.copy_from_slice(&sig[start..start + HASH_BYTES]);
        let d = digits[chain_idx];
        let mut step = d;
        while step < WOTS_MAX_DIGIT {
            cur = chain_step(pk_seed, &leaf_idx_le, chain_idx as u8, step, &cur);
            step += 1;
        }
        let dst = chain_idx * HASH_BYTES;
        endpoints[dst..dst + HASH_BYTES].copy_from_slice(&cur);
    }

    let mut node = hash_leaf(pk_seed, &leaf_idx_le, &endpoints);
    let mut idx = leaf_idx;
    let mut sibling = [0u8; 32];
    let auth_base = 4 + WOTS_L * HASH_BYTES;

    for level in 0..MERKLE_HEIGHT {
        let off = auth_base + level * HASH_BYTES;
        sibling.copy_from_slice(&sig[off..off + HASH_BYTES]);
        let parent_idx = idx >> 1;
        node = if (idx & 1) == 0 {
            hash_node(pk_seed, level as u8, parent_idx, &node, &sibling)
        } else {
            hash_node(pk_seed, level as u8, parent_idx, &sibling, &node)
        };
        idx = parent_idx;
    }

    if node == *expected_root {
        Ok(leaf_idx)
    } else {
        Err(())
    }
}
