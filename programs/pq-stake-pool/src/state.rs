//! State accounts, discriminators, PDAs, exact SPL Stake Pool u128 math,
//! and binary codecs for `pq-stake-pool` (`stPQSOL`).
//!
//! All integers are little-endian. Off-curve SIMD-0759 ML-DSA-44 PDAs and
//! Ed25519 pubkeys are treated identically (zero `is_on_curve` checks).

use solana_program::{program_error::ProgramError, pubkey::Pubkey};

// ---------------------------------------------------------------------------
// Seeds, Discriminators, Constants & Limits
// ---------------------------------------------------------------------------

pub const SEED_PREFIX: &[u8] = b"pq-stake-pool";
pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_MINT: &[u8] = b"mint";
pub const SEED_RESERVE: &[u8] = b"reserve";
pub const SEED_TICKET: &[u8] = b"ticket";
pub const SEED_VALIDATORS: &[u8] = b"validators";
pub const SEED_VSTAKE: &[u8] = b"vstake";
pub const SEED_TRANSIENT: &[u8] = b"transient";
pub const SEED_STAKER: &[u8] = b"staker";

pub const DISC_CONFIG: &[u8; 8] = b"PQSTKP01";
pub const DISC_TICKET: &[u8; 8] = b"PQSTKT01";
pub const DISC_VALIDATOR_LIST: &[u8; 8] = b"PQSTKV01";
pub const DISC_STAKER_ROLE: &[u8; 8] = b"PQSTKR01";

/// Fixed account sizes (dust-safe PDA allocations).
pub const CONFIG_SIZE: usize = 240;
pub const TICKET_SIZE: usize = 105;
pub const STAKER_ROLE_SIZE: usize = 48;
pub const MAX_VALIDATORS: usize = 32;
pub const VALIDATOR_ENTRY_SIZE: usize = 96;
pub const VALIDATOR_LIST_HEADER_SIZE: usize = 16;
pub const VALIDATOR_LIST_SIZE: usize =
    VALIDATOR_LIST_HEADER_SIZE + MAX_VALIDATORS * VALIDATOR_ENTRY_SIZE; // 3088 bytes
pub const STAKE_ACCOUNT_SPACE: usize = 200; // StakeStateV2::size_of()

/// Mint decimals for `stPQSOL` (matches native `$PQSOL`).
pub const STPQSOL_DECIMALS: u8 = 9;

/// Fee basis-point denominator and hard caps (max 500 bps = 5%).
pub const BPS_DENOMINATOR: u16 = 10_000;
pub const MAX_FEE_BPS: u16 = 500;
pub const DEFAULT_DEPOSIT_FEE_BPS: u16 = 0;
pub const DEFAULT_WITHDRAWAL_FEE_BPS: u16 = 10; // 0.1% anti-flash-loan default

/// Fixed-point scale for exchange rate reporting (`1 stPQSOL = rate / 1e9 PQSOL`).
pub const RATE_SCALE_E9: u128 = 1_000_000_000;

/// Cooldown epochs required for delayed unstake tickets (Marinade/SPL parity).
pub const UNSTAKE_COOLDOWN_EPOCHS: u64 = 1;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum StakePoolError {
    InvalidInstruction = 6600,
    InvalidPda = 6601,
    InvalidAccountOwner = 6602,
    AlreadyInitialized = 6603,
    BadSystemProgram = 6604,
    BadTokenProgram = 6605,
    InvalidFeeBps = 6606,
    InvalidPausedFlag = 6607,
    PoolPaused = 6608,
    Unauthorized = 6609,
    InvalidManager = 6610,
    ZeroAmount = 6611,
    DepositTooSmall = 6612,
    WithdrawalTooSmall = 6613,
    ExceededSlippage = 6614,
    InsufficientReserve = 6615,
    InvalidMint = 6616,
    InvalidTokenAccount = 6617,
    TicketNotClaimable = 6618,
    InvalidTicketOwner = 6619,
    InvalidTicketId = 6620,
    ArithmeticOverflow = 6621,
    ValidatorListFull = 6622,
    ValidatorAlreadyExists = 6623,
    ValidatorNotFound = 6624,
    InvalidValidatorStatus = 6625,
    BadStakeProgram = 6626,
    InvalidVoteAccount = 6627,
    EmptyPool = 6628,
    InvalidTransientStake = 6629,
    StakeAlreadyDelegated = 6630,
    ValidatorHasStake = 6631,
    InsufficientValidatorStake = 6632,
    InvalidStaker = 6633,
}

impl From<StakePoolError> for ProgramError {
    fn from(e: StakePoolError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---------------------------------------------------------------------------
// PDA Derivation
// ---------------------------------------------------------------------------

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PREFIX, SEED_CONFIG], program_id)
}

pub fn mint_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PREFIX, SEED_MINT], program_id)
}

pub fn reserve_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PREFIX, SEED_RESERVE], program_id)
}

pub fn ticket_pda(program_id: &Pubkey, owner: &Pubkey, ticket_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_TICKET, owner.as_ref(), &ticket_id.to_le_bytes()],
        program_id,
    )
}

pub fn validator_list_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PREFIX, SEED_VALIDATORS], program_id)
}

pub fn validator_stake_pda(program_id: &Pubkey, vote_account: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_PREFIX, SEED_VSTAKE, vote_account.as_ref()],
        program_id,
    )
}

pub fn transient_stake_pda(
    program_id: &Pubkey,
    vote_account: &Pubkey,
    transient_seed: u64,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[
            SEED_PREFIX,
            SEED_TRANSIENT,
            vote_account.as_ref(),
            &transient_seed.to_le_bytes(),
        ],
        program_id,
    )
}

pub fn staker_role_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PREFIX, SEED_STAKER], program_id)
}

// ---------------------------------------------------------------------------
// Exact SPL Stake Pool u128 Math (rounding strictly in favor of the pool)
// ---------------------------------------------------------------------------

/// Mirrors upstream `Fee::apply` ceiling division so fees never round down to 0
/// against the pool.
#[inline]
pub fn apply_fee_bps_ceil(amount: u64, fee_bps: u16) -> Result<u64, StakePoolError> {
    if amount == 0 || fee_bps == 0 {
        return Ok(0);
    }
    if fee_bps > MAX_FEE_BPS {
        return Err(StakePoolError::InvalidFeeBps);
    }
    let denom = u128::from(BPS_DENOMINATOR);
    let num = u128::from(amount)
        .checked_mul(u128::from(fee_bps))
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    let fee = num
        .checked_add(denom - 1)
        .ok_or(StakePoolError::ArithmeticOverflow)?
        .checked_div(denom)
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    u64::try_from(fee).map_err(|_| StakePoolError::ArithmeticOverflow)
}

/// Exchange rate scaled by `1e9` (`1 stPQSOL = rate_e9 / 1e9 PQSOL`).
#[inline]
pub fn exchange_rate_e9(total_lamports: u64, pool_token_supply: u64) -> Result<u64, StakePoolError> {
    if total_lamports == 0 || pool_token_supply == 0 {
        return Ok(RATE_SCALE_E9 as u64);
    }
    let rate = u128::from(total_lamports)
        .checked_mul(RATE_SCALE_E9)
        .ok_or(StakePoolError::ArithmeticOverflow)?
        .checked_div(u128::from(pool_token_supply))
        .ok_or(StakePoolError::ArithmeticOverflow)?;
    u64::try_from(rate).map_err(|_| StakePoolError::ArithmeticOverflow)
}

/// Deposit quote breakdown matching `StakePool::calc_pool_tokens_for_deposit`
/// with ceiling deposit fee.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DepositQuote {
    pub lamports_in: u64,
    pub gross_pool_tokens: u64,
    pub fee_pool_tokens: u64,
    pub net_pool_tokens: u64,
}

/// Withdraw quote breakdown matching `StakePool::calc_lamports_withdraw_amount`
/// with ceiling withdrawal fee.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WithdrawQuote {
    pub pool_tokens_in: u64,
    pub gross_lamports: u64,
    pub fee_lamports: u64,
    pub net_lamports: u64,
}

// ---------------------------------------------------------------------------
// State: StakePoolConfig (240 bytes)
// ---------------------------------------------------------------------------
//
// Offset  Size  Field
// 0       8     discriminator ("PQSTKP01")
// 8       32    manager
// 40      32    pool_mint
// 72      32    reserve_vault
// 104     32    fee_account
// 136     8     total_lamports (u64 LE)
// 144     8     pool_token_supply (u64 LE)
// 152     8     total_rewards_injected (u64 LE)
// 160     2     deposit_fee_bps (u16 LE)
// 162     2     withdrawal_fee_bps (u16 LE)
// 164     8     last_update_epoch (u64 LE)
// 172     1     paused (0 or 1)
// 173     1     config_bump
// 174     1     mint_bump
// 175     1     reserve_bump
// 176     64    reserved (zeros)

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StakePoolConfig {
    pub manager: Pubkey,
    pub pool_mint: Pubkey,
    pub reserve_vault: Pubkey,
    pub fee_account: Pubkey,
    pub total_lamports: u64,
    pub pool_token_supply: u64,
    pub total_rewards_injected: u64,
    pub deposit_fee_bps: u16,
    pub withdrawal_fee_bps: u16,
    pub last_update_epoch: u64,
    pub paused: u8,
    pub config_bump: u8,
    pub mint_bump: u8,
    pub reserve_bump: u8,
}

impl StakePoolConfig {
    /// Upstream `StakePool::calc_pool_tokens_for_deposit`:
    /// - if `pool_token_supply == 0 && total_lamports > 0` -> `Err(EmptyPool)`
    ///   (prevents 1-lamport deposit drain of orphaned rewards/fees)
    /// - if `total_lamports == 0 && pool_token_supply == 0` -> `lamports` (1:1)
    /// - else `floor(lamports * pool_token_supply / total_lamports)`.
    #[inline]
    pub fn calc_pool_tokens_for_deposit(&self, lamports: u64) -> Result<u64, StakePoolError> {
        if self.pool_token_supply == 0 {
            if self.total_lamports > 0 {
                return Err(StakePoolError::EmptyPool);
            }
            return Ok(lamports);
        }
        if self.total_lamports == 0 {
            return Ok(lamports);
        }
        let tokens = u128::from(lamports)
            .checked_mul(u128::from(self.pool_token_supply))
            .ok_or(StakePoolError::ArithmeticOverflow)?
            .checked_div(u128::from(self.total_lamports))
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        u64::try_from(tokens).map_err(|_| StakePoolError::ArithmeticOverflow)
    }

    /// Upstream `StakePool::calc_lamports_withdraw_amount`:
    /// returns `0` when `pool_token_supply == 0` or numerator < denominator,
    /// else `floor(pool_tokens * total_lamports / pool_token_supply)`.
    #[inline]
    pub fn calc_lamports_withdraw_amount(&self, pool_tokens: u64) -> Result<u64, StakePoolError> {
        let numerator = u128::from(pool_tokens)
            .checked_mul(u128::from(self.total_lamports))
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        let denominator = u128::from(self.pool_token_supply);
        if denominator == 0 || numerator < denominator {
            return Ok(0);
        }
        let lamports = numerator
            .checked_div(denominator)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        u64::try_from(lamports).map_err(|_| StakePoolError::ArithmeticOverflow)
    }

    /// Full deposit quote including ceiling deposit fee deducted from minted `stPQSOL`.
    pub fn quote_deposit(&self, lamports_in: u64) -> Result<DepositQuote, StakePoolError> {
        let gross_pool_tokens = self.calc_pool_tokens_for_deposit(lamports_in)?;
        let fee_pool_tokens = apply_fee_bps_ceil(gross_pool_tokens, self.deposit_fee_bps)?;
        let net_pool_tokens = gross_pool_tokens
            .checked_sub(fee_pool_tokens)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        Ok(DepositQuote {
            lamports_in,
            gross_pool_tokens,
            fee_pool_tokens,
            net_pool_tokens,
        })
    }

    /// Full withdraw quote including ceiling withdrawal fee (0 for delayed unstake).
    pub fn quote_withdraw(
        &self,
        pool_tokens_in: u64,
        apply_fee: bool,
    ) -> Result<WithdrawQuote, StakePoolError> {
        let gross_lamports = self.calc_lamports_withdraw_amount(pool_tokens_in)?;
        let fee_lamports = if apply_fee {
            apply_fee_bps_ceil(gross_lamports, self.withdrawal_fee_bps)?
        } else {
            0
        };
        let net_lamports = gross_lamports
            .checked_sub(fee_lamports)
            .ok_or(StakePoolError::ArithmeticOverflow)?;
        Ok(WithdrawQuote {
            pool_tokens_in,
            gross_lamports,
            fee_lamports,
            net_lamports,
        })
    }

    #[inline]
    pub fn exchange_rate_e9(&self) -> Result<u64, StakePoolError> {
        exchange_rate_e9(self.total_lamports, self.pool_token_supply)
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() != CONFIG_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        dst.fill(0);
        dst[0..8].copy_from_slice(DISC_CONFIG);
        dst[8..40].copy_from_slice(self.manager.as_ref());
        dst[40..72].copy_from_slice(self.pool_mint.as_ref());
        dst[72..104].copy_from_slice(self.reserve_vault.as_ref());
        dst[104..136].copy_from_slice(self.fee_account.as_ref());
        dst[136..144].copy_from_slice(&self.total_lamports.to_le_bytes());
        dst[144..152].copy_from_slice(&self.pool_token_supply.to_le_bytes());
        dst[152..160].copy_from_slice(&self.total_rewards_injected.to_le_bytes());
        dst[160..162].copy_from_slice(&self.deposit_fee_bps.to_le_bytes());
        dst[162..164].copy_from_slice(&self.withdrawal_fee_bps.to_le_bytes());
        dst[164..172].copy_from_slice(&self.last_update_epoch.to_le_bytes());
        dst[172] = self.paused;
        dst[173] = self.config_bump;
        dst[174] = self.mint_bump;
        dst[175] = self.reserve_bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() != CONFIG_SIZE || &src[0..8] != DISC_CONFIG {
            return Err(ProgramError::InvalidAccountData);
        }
        let read_pubkey = |off: usize| -> Pubkey {
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&src[off..off + 32]);
            Pubkey::new_from_array(arr)
        };
        let read_u64 = |off: usize| -> u64 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&src[off..off + 8]);
            u64::from_le_bytes(arr)
        };
        let read_u16 = |off: usize| -> u16 {
            let mut arr = [0u8; 2];
            arr.copy_from_slice(&src[off..off + 2]);
            u16::from_le_bytes(arr)
        };
        let deposit_fee_bps = read_u16(160);
        let withdrawal_fee_bps = read_u16(162);
        if deposit_fee_bps > MAX_FEE_BPS || withdrawal_fee_bps > MAX_FEE_BPS {
            return Err(StakePoolError::InvalidFeeBps.into());
        }
        let paused = src[172];
        if paused > 1 {
            return Err(StakePoolError::InvalidPausedFlag.into());
        }
        Ok(Self {
            manager: read_pubkey(8),
            pool_mint: read_pubkey(40),
            reserve_vault: read_pubkey(72),
            fee_account: read_pubkey(104),
            total_lamports: read_u64(136),
            pool_token_supply: read_u64(144),
            total_rewards_injected: read_u64(152),
            deposit_fee_bps,
            withdrawal_fee_bps,
            last_update_epoch: read_u64(164),
            paused,
            config_bump: src[173],
            mint_bump: src[174],
            reserve_bump: src[175],
        })
    }
}

// ---------------------------------------------------------------------------
// State: DelayedUnstakeTicket (105 bytes)
// ---------------------------------------------------------------------------
//
// Offset  Size  Field
// 0       8     discriminator ("PQSTKT01")
// 8       32    owner
// 40      8     ticket_id (u64 LE)
// 48      8     lamports_amount (u64 LE)
// 56      8     created_epoch (u64 LE)
// 64      8     claimable_epoch (u64 LE)
// 72      1     bump
// 73      32    reserved (zeros)

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DelayedUnstakeTicket {
    pub owner: Pubkey,
    pub ticket_id: u64,
    pub lamports_amount: u64,
    pub created_epoch: u64,
    pub claimable_epoch: u64,
    pub bump: u8,
}

impl DelayedUnstakeTicket {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() != TICKET_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        dst.fill(0);
        dst[0..8].copy_from_slice(DISC_TICKET);
        dst[8..40].copy_from_slice(self.owner.as_ref());
        dst[40..48].copy_from_slice(&self.ticket_id.to_le_bytes());
        dst[48..56].copy_from_slice(&self.lamports_amount.to_le_bytes());
        dst[56..64].copy_from_slice(&self.created_epoch.to_le_bytes());
        dst[64..72].copy_from_slice(&self.claimable_epoch.to_le_bytes());
        dst[72] = self.bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() != TICKET_SIZE || &src[0..8] != DISC_TICKET {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut owner = [0u8; 32];
        owner.copy_from_slice(&src[8..40]);
        let read_u64 = |off: usize| -> u64 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&src[off..off + 8]);
            u64::from_le_bytes(arr)
        };
        Ok(Self {
            owner: Pubkey::new_from_array(owner),
            ticket_id: read_u64(40),
            lamports_amount: read_u64(48),
            created_epoch: read_u64(56),
            claimable_epoch: read_u64(64),
            bump: src[72],
        })
    }
}

// ---------------------------------------------------------------------------
// State: ValidatorList (3088 bytes = 16 header + 32 * 96 entries)
// ---------------------------------------------------------------------------
//
// Header:
//   0   8  discriminator ("PQSTKV01")
//   8   4  count (u32 LE)
//   12  4  max_validators (u32 LE, = 32)
//
// ValidatorEntry (96 bytes each, starting at offset 16):
//   0   32 vote_account
//   32  32 stake_account (deterministic vstake PDA)
//   64  8  active_stake_lamports (u64 LE)
//   72  8  transient_stake_lamports (u64 LE)
//   80  8  last_update_epoch (u64 LE)
//   88  1  status (0=Active, 1=Deactivating, 2=Inactive)
//   89  7  reserved (zeros)

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum ValidatorStatus {
    Active = 0,
    Deactivating = 1,
    Inactive = 2,
}

impl ValidatorStatus {
    pub fn from_u8(v: u8) -> Result<Self, StakePoolError> {
        match v {
            0 => Ok(Self::Active),
            1 => Ok(Self::Deactivating),
            2 => Ok(Self::Inactive),
            _ => Err(StakePoolError::InvalidValidatorStatus),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ValidatorEntry {
    pub vote_account: Pubkey,
    pub stake_account: Pubkey,
    pub active_stake_lamports: u64,
    pub transient_stake_lamports: u64,
    pub last_update_epoch: u64,
    pub status: u8,
}

impl ValidatorEntry {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() != VALIDATOR_ENTRY_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        ValidatorStatus::from_u8(self.status)?;
        dst.fill(0);
        dst[0..32].copy_from_slice(self.vote_account.as_ref());
        dst[32..64].copy_from_slice(self.stake_account.as_ref());
        dst[64..72].copy_from_slice(&self.active_stake_lamports.to_le_bytes());
        dst[72..80].copy_from_slice(&self.transient_stake_lamports.to_le_bytes());
        dst[80..88].copy_from_slice(&self.last_update_epoch.to_le_bytes());
        dst[88] = self.status;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() != VALIDATOR_ENTRY_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        let read_pubkey = |off: usize| -> Pubkey {
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&src[off..off + 32]);
            Pubkey::new_from_array(arr)
        };
        let read_u64 = |off: usize| -> u64 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&src[off..off + 8]);
            u64::from_le_bytes(arr)
        };
        let status = src[88];
        ValidatorStatus::from_u8(status)?;
        Ok(Self {
            vote_account: read_pubkey(0),
            stake_account: read_pubkey(32),
            active_stake_lamports: read_u64(64),
            transient_stake_lamports: read_u64(72),
            last_update_epoch: read_u64(80),
            status,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatorList {
    pub count: u32,
    pub max_validators: u32,
    /// Heap-backed to keep SBPF stack frames well under the 4 KiB limit.
    pub entries: Vec<ValidatorEntry>,
}

impl ValidatorList {
    pub fn new(max_validators: u32) -> Self {
        Self {
            count: 0,
            max_validators,
            entries: Vec::new(),
        }
    }

    pub fn find_index(&self, vote_account: &Pubkey) -> Option<usize> {
        self.entries
            .iter()
            .position(|e| e.vote_account == *vote_account)
    }

    pub fn add_validator(
        &mut self,
        vote_account: Pubkey,
        stake_account: Pubkey,
        epoch: u64,
    ) -> Result<usize, StakePoolError> {
        if vote_account == Pubkey::default() {
            return Err(StakePoolError::InvalidVoteAccount);
        }
        if self.find_index(&vote_account).is_some() {
            return Err(StakePoolError::ValidatorAlreadyExists);
        }
        let max = self.max_validators as usize;
        if self.entries.len() >= max || self.entries.len() >= MAX_VALIDATORS {
            return Err(StakePoolError::ValidatorListFull);
        }
        let idx = self.entries.len();
        self.entries.push(ValidatorEntry {
            vote_account,
            stake_account,
            active_stake_lamports: 0,
            transient_stake_lamports: 0,
            last_update_epoch: epoch,
            status: ValidatorStatus::Active as u8,
        });
        self.count = self.entries.len() as u32;
        Ok(idx)
    }

    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() != VALIDATOR_LIST_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        if self.entries.len() > MAX_VALIDATORS || self.entries.len() > self.max_validators as usize {
            return Err(StakePoolError::ValidatorListFull.into());
        }
        dst.fill(0);
        dst[0..8].copy_from_slice(DISC_VALIDATOR_LIST);
        let count = self.entries.len() as u32;
        dst[8..12].copy_from_slice(&count.to_le_bytes());
        dst[12..16].copy_from_slice(&self.max_validators.to_le_bytes());
        for (i, entry) in self.entries.iter().enumerate() {
            let start = VALIDATOR_LIST_HEADER_SIZE + i * VALIDATOR_ENTRY_SIZE;
            entry.pack(&mut dst[start..start + VALIDATOR_ENTRY_SIZE])?;
        }
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() != VALIDATOR_LIST_SIZE || &src[0..8] != DISC_VALIDATOR_LIST {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut count_bytes = [0u8; 4];
        count_bytes.copy_from_slice(&src[8..12]);
        let count = u32::from_le_bytes(count_bytes);

        let mut max_bytes = [0u8; 4];
        max_bytes.copy_from_slice(&src[12..16]);
        let max_validators = u32::from_le_bytes(max_bytes);

        if max_validators == 0 || max_validators as usize > MAX_VALIDATORS || count > max_validators {
            return Err(ProgramError::InvalidAccountData);
        }

        let mut entries = Vec::with_capacity(count as usize);
        for i in 0..count as usize {
            let start = VALIDATOR_LIST_HEADER_SIZE + i * VALIDATOR_ENTRY_SIZE;
            entries.push(ValidatorEntry::unpack(
                &src[start..start + VALIDATOR_ENTRY_SIZE],
            )?);
        }
        Ok(Self {
            count,
            max_validators,
            entries,
        })
    }
}

// ---------------------------------------------------------------------------
// State: StakerRole (48 bytes)
// ---------------------------------------------------------------------------
//
// Offset  Size  Field
// 0       8     discriminator ("PQSTKR01")
// 8       32    staker
// 40      1     bump
// 41      7     reserved (zeros)

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StakerRole {
    pub staker: Pubkey,
    pub bump: u8,
}

impl StakerRole {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() != STAKER_ROLE_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        dst.fill(0);
        dst[0..8].copy_from_slice(DISC_STAKER_ROLE);
        dst[8..40].copy_from_slice(self.staker.as_ref());
        dst[40] = self.bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() != STAKER_ROLE_SIZE || &src[0..8] != DISC_STAKER_ROLE {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut staker = [0u8; 32];
        staker.copy_from_slice(&src[8..40]);
        Ok(Self {
            staker: Pubkey::new_from_array(staker),
            bump: src[40],
        })
    }
}
