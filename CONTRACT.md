# PQSOL ($PQSOL) Shared Contract

Single source of truth for all modules under `$PQSOL_ROOT/`.
Workers MUST follow these exact byte layouts, PDA seeds, decimals, discriminators, and HTTP/JSON shapes verbatim.

On-chain byte seeds, instruction names, account layouts, and log prefixes retain their historical `edge`/`EDGE` identifiers (`edge-bridge`, `edge-amm`, `edge:1:`, `ReleaseToEdgenet`, `EDGE_RETURN`, `EDGE_TRADE`, etc.) because they are part of the deployed binary interface. All user-facing naming and economics are **PQSOL ($PQSOL)**.

## 1. Chain & Token Economics
- **Network name**: PQSOL Mainnet (independent Slot-0 Agave 5 / post-quantum fork, NO FAUCET, `--inflation none`)
- **Native gas coin**: `PQSOL` (9 decimals, `1 PQSOL = 1_000_000_000 lamports`)
- **Solana Mainnet SPL twin**: `$PQSOL` (launched on Pump.fun, 6 decimals, fixed supply `1_000_000_000 PQSOL` = `1_000_000_000_000_000` raw SPL units)
- **1:1 Bridge Conversion**:
  - `1 SPL raw unit (10^-6 PQSOL) == 1_000 native lamports (10^-9 PQSOL)`
  - `lamports = spl_raw * 1000n`
  - `spl_raw = lamports / 1000n` (must satisfy `lamports % 1000n === 0n`)
  - Minimum bridge amount: `1_000_000` lamports (`0.001 PQSOL` = `1_000` SPL raw units); minimum return: `10_000_000_000` lamports (`10 PQSOL`)
- **Genesis bridge reserve**: `1_000_000_000 PQSOL` (`1_000_000_000_000_000_000` lamports) funded directly into the derived System-owned `edge-bridge` vault PDA `[b"edge-bridge-vault"]` at Slot 0.
- **Public domain**: `https://pqsol.xyz`
- **Public RPC**: `https://pqsol.xyz/rpc` (local validator HTTP `127.0.0.1:8899`, WS `127.0.0.1:8900`)
- **Backend API**: `127.0.0.1:3500`
- **Co-signer**: `127.0.0.1:3501`
- **Staking**: native Stake Program `Stake11111111111111111111111111111111111111`; minimum delegation `1 PQSOL`; stake account rent `2_282_880` lamports (`0.00228288 PQSOL`).

---

## 2. On-Chain Program 1: `edge-bridge` (SBPFv3)
Path: `$PQSOL_ROOT/programs/edge-bridge/`

### PDAs
- `BridgeConfig`: seeds `[b"edge-bridge-config"]` (program-owned, 147 bytes)
- `BridgeVault`: seeds `[b"edge-bridge-vault"]` (System-Program-owned, 0 bytes data; holds native `$PQSOL` lamports; `edge-bridge` signs transfers out via `invoke_signed`)
- `ProcessedDeposit`: seeds `[b"deposit", deposit_id_32bytes]` (program-owned, 56 bytes; prevents replay of mainnet lock txs)

### Account Layouts (little-endian, exact offsets)

**`BridgeConfig` (147 bytes)**
- `[0..8]` discriminator: `b"EDGBRG01"`
- `[8..40]` `authority`: Pubkey (32)
- `[40..72]` `cosigner`: Pubkey (32)
- `[72..104]` `mainnet_mint`: Pubkey (32)
- `[104..112]` `max_release_lamports`: u64 (8)
- `[112..120]` `max_return_lamports`: u64 (8)
- `[120..128]` `total_released`: u64 (8)
- `[128..136]` `total_returned`: u64 (8)
- `[136..144]` `release_count`: u64 (8)
- `[144]` `paused`: u8 (1) (`0` = active, `1` = paused)
- `[145]` `config_bump`: u8 (1)
- `[146]` `vault_bump`: u8 (1)

**`ProcessedDeposit` (56 bytes)**
- `[0..8]` discriminator: `b"EDGDEP01"`
- `[8..40]` `deposit_id`: [u8; 32] (SHA-256 of canonical mainnet lock tx signature string)
- `[40..48]` `amount_lamports`: u64 (8)
- `[48..56]` `processed_slot`: u64 (8)

### Instructions (first byte = tag)
- **Tag 0: `InitBridge`**
  - Data (49 bytes): `[0u8, mainnet_mint(32), max_release_lamports(u64 LE), max_return_lamports(u64 LE)]`
  - Accounts: `0` authority (signer, writable), `1` cosigner (signer), `2` config_pda (writable), `3` vault_pda (readonly), `4` system_program
- **Tag 1: `ReleaseToEdgenet`**
  - Data (41 bytes): `[1u8, deposit_id(32), amount_lamports(u64 LE)]`
  - Accounts: `0` authority (signer, writable), `1` cosigner (signer), `2` config_pda (writable), `3` vault_pda (writable), `4` processed_deposit_pda (writable), `5` recipient (writable), `6` system_program
  - Checks: `!paused`, `amount_lamports >= 1_000_000`, `amount_lamports % 1000 == 0`, `amount_lamports <= max_release_lamports`, `processed_deposit_pda` uninitialized, `vault_pda.lamports() >= amount_lamports`.
  - Log: `EDGE_RELEASE:<recipient_b58>:<amount_lamports>:<spl_raw>`
- **Tag 2: `ReturnToMainnet`**
  - Data (41 bytes): `[2u8, amount_lamports(u64 LE), mainnet_recipient(32)]`
  - Accounts: `0` user (signer, writable), `1` config_pda (writable), `2` vault_pda (writable), `3` system_program
  - Checks: `!paused`, `amount_lamports >= 1_000_000`, `amount_lamports % 1000 == 0`, `amount_lamports <= max_return_lamports`, `mainnet_recipient != Pubkey::default()`.
  - Action: System CPI transfer `amount_lamports` from `user` -> `vault_pda`. Increments `total_returned`.
  - Log: `EDGE_RETURN:<user_b58>:<mainnet_recipient_b58>:<amount_lamports>:<spl_raw>`
- **Tag 3: `UpdateConfig`**
  - Data (50 bytes): `[3u8, paused(u8), max_release_lamports(u64 LE), max_return_lamports(u64 LE), mainnet_mint(32)]`
  - Accounts: `0` authority (signer), `1` cosigner (signer), `2` config_pda (writable)

---

## 3. On-Chain Program 2: `edge-amm` (SBPFv3 Native Launchpad + AMM DEX)
Path: `$PQSOL_ROOT/programs/edge-amm/`

### PDAs
- `MarketConfig`: seeds `[b"amm-config"]` (program-owned, 146 bytes)
- `BurnSink`: seeds `[b"amm-burn-sink"]` (System-Program-owned, 0 bytes; permanently locks burned `$PQSOL` — NO withdraw instruction exists!)
- `Treasury`: seeds `[b"amm-treasury"]` (System-Program-owned, 0 bytes; protocol treasury withdrawable by authority)
- `Pool`: seeds `[b"pool", mint]` (program-owned, 396 bytes)
- `EdgeVault`: seeds `[b"edge-vault", mint]` (System-Program-owned, 0 bytes; holds real native `$PQSOL` liquidity for this pool)
- `TokenVault`: ATA or PDA `[b"token-vault", mint]` (SPL Token account owned by `Pool` PDA)

### Account Layouts (little-endian, exact offsets)

**`MarketConfig` (146 bytes)**
- `[0..8]` discriminator: `b"EDGAMM01"`
- `[8..40]` `authority`: Pubkey (32)
- `[40..48]` `launch_fee_lamports`: u64 (8) (default `1_000_000_000_000` = `1,000 PQSOL`)
- `[48..50]` `trade_fee_bps`: u16 (2) (default `100` = 1.00%, max `500`)
- `[50..52]` `burn_share_bps`: u16 (2) (default `8000` = 80% of fees burned forever, 20% to treasury)
- `[52..60]` `graduation_edge_lamports`: u64 (8) (default `500_000_000_000_000` = 500,000 PQSOL, configurable)
- `[60..68]` `virtual_edge_lamports`: u64 (8) (default `150_000_000_000_000` = 150,000 PQSOL, configurable)
- `[68..76]` `total_markets`: u64 (8)
- `[76..84]` `total_volume_edge`: u64 (8)
- `[84..92]` `total_fees_collected`: u64 (8)
- `[92..100]` `total_fees_burned`: u64 (8)
- `[100..132]` `reserved`: [u8; 32]
- `[132..140]` `total_trades`: u64 (8)
- `[140]` `paused`: u8 (1)
- `[141]` `config_bump`: u8 (1)
- `[142]` `burn_bump`: u8 (1)
- `[143]` `treasury_bump`: u8 (1)
- `[144..146]` `pad`: [u8; 2]

**`Pool` (396 bytes)**
- `[0..8]` discriminator: `b"EDGPOL01"`
- `[8..40]` `mint`: Pubkey (32)
- `[40..72]` `creator`: Pubkey (32)
- `[72..104]` `token_vault`: Pubkey (32)
- `[104..136]` `edge_vault`: Pubkey (32)
- `[136..144]` `virtual_edge_reserves`: u64 (8)
- `[144..152]` `virtual_token_reserves`: u64 (8)
- `[152..160]` `real_edge_reserves`: u64 (8)
- `[160..168]` `real_token_reserves`: u64 (8)
- `[168..176]` `total_supply`: u64 (8) (fixed `1_000_000_000_000_000` = 1B tokens, 6 decimals)
- `[176..184]` `created_slot`: u64 (8)
- `[184..192]` `graduated_slot`: u64 (8) (`0` if bonding curve)
- `[192..200]` `volume_edge`: u64 (8)
- `[200..208]` `trade_count`: u64 (8)
- `[208]` `graduated`: u8 (1) (`0` = curve, `1` = AMM)
- `[209]` `decimals`: u8 (1) (`6`)
- `[210]` `pool_bump`: u8 (1)
- `[211]` `edge_vault_bump`: u8 (1)
- `[212]` `token_vault_bump`: u8 (1)
- `[213]` `name_len`: u8 (1) (max 32)
- `[214..246]` `name`: [u8; 32]
- `[246]` `symbol_len`: u8 (1) (max 10)
- `[247..257]` `symbol`: [u8; 10]
- `[257]` `uri_len`: u8 (1) (max 128)
- `[258..386]` `uri`: [u8; 128]
- `[386..396]` `pad`: [u8; 10]

### Instructions (first byte = tag)
- **Tag 0: `InitMarketConfig`**
  - Data (29 bytes): `[0u8, launch_fee_lamports(u64), trade_fee_bps(u16), burn_share_bps(u16), graduation_edge_lamports(u64), virtual_edge_lamports(u64)]`
  - Accounts: `0` authority (signer, writable), `1` config_pda (writable), `2` burn_sink_pda (readonly), `3` treasury_pda (readonly), `4` system_program
- **Tag 1: `CreateMarket`**
  - Data: `[1u8, name_len(u8), name_bytes, symbol_len(u8), symbol_bytes, uri_len(u8), uri_bytes, initial_buy_edge_lamports(u64), min_tokens_out(u64)]`
  - Accounts: `0` creator (signer, writable), `1` config_pda (writable), `2` burn_sink_pda (writable), `3` treasury_pda (writable), `4` mint (signer, writable — uninitialized fresh keypair!), `5` pool_pda (writable), `6` edge_vault_pda (writable), `7` token_vault_pda (writable), `8` creator_ata (writable — required if `initial_buy_edge_lamports > 0`, can be any readonly/dummy if 0), `9` token_program, `10` system_program, `11` rent_sysvar
  - Action: Creates & initializes mint (6 decimals, mint authority = `pool_pda`), creates `token_vault_pda` (SPL token account owned by `pool_pda`), mints `1_000_000_000_000_000` (1B * 10^6) to `token_vault_pda`, revokes mint authority permanently (`SetAuthority(MintTokens, None)`), collects `launch_fee_lamports` (split burn/treasury), initializes `Pool` PDA (`virtual_token_reserves = 1_073_000_000_000_000`, `real_token_reserves = 1_000_000_000_000_000`, `virtual_edge_reserves = config.virtual_edge_lamports`, `real_edge_reserves = 0`), and if `initial_buy_edge_lamports > 0` executes buy into `creator_ata`.
  - Log: `EDGE_MARKET_CREATE:<mint_b58>:<creator_b58>:<symbol>`
- **Tag 2: `Buy`**
  - Data (17 bytes): `[2u8, edge_in_lamports(u64), min_tokens_out(u64)]`
  - Accounts: `0` buyer (signer, writable), `1` config_pda (writable), `2` burn_sink_pda (writable), `3` treasury_pda (writable), `4` mint (readonly), `5` pool_pda (writable), `6` edge_vault_pda (writable), `7` token_vault_pda (writable), `8` buyer_token_account (writable), `9` token_program, `10` system_program
  - Math (u128):
    - `fee = (edge_in * trade_fee_bps) / 10_000`
    - `burn_fee = (fee * burn_share_bps) / 10_000`, `treasury_fee = fee - burn_fee`
    - `net_edge = edge_in - fee`
    - Active reserves: if `graduated == 0`: `(e_res, t_res) = (virtual_edge_reserves, virtual_token_reserves)` else `(real_edge_reserves, real_token_reserves)`
    - `tokens_out = (net_edge * t_res) / (e_res + net_edge)` (must be `>= min_tokens_out`, `> 0`, and `<= real_token_reserves - 1` so pool never empties completely)
    - Transfers `burn_fee -> burn_sink_pda`, `treasury_fee -> treasury_pda`, `net_edge -> edge_vault_pda`, `tokens_out` SPL `token_vault_pda -> buyer_token_account`.
    - Updates reserves (`real_edge_reserves += net_edge`, `virtual_edge_reserves += net_edge`, `real_token_reserves -= tokens_out`, `virtual_token_reserves -= tokens_out`).
    - Graduation check: if `graduated == 0 && real_edge_reserves >= config.graduation_edge_lamports`, sets `graduated = 1`, `graduated_slot = clock.slot`, logs `EDGE_GRADUATE:<mint_b58>:<real_edge_reserves>:<real_token_reserves>`.
  - Log: `EDGE_TRADE:buy:<mint_b58>:<buyer_b58>:<edge_in>:<tokens_out>:<fee>`
- **Tag 3: `Sell`**
  - Data (17 bytes): `[3u8, tokens_in(u64), min_edge_out_lamports(u64)]`
  - Accounts: same 11 accounts as `Buy` (`0` seller, `8` seller_token_account).
  - Math (u128):
    - Active reserves: if `graduated == 0`: `(e_res, t_res) = (virtual_edge_reserves, virtual_token_reserves)` else `(real_edge_reserves, real_token_reserves)`
    - `gross_edge_out = (tokens_in * e_res) / (t_res + tokens_in)` (capped/checked `<= real_edge_reserves`)
    - `fee = (gross_edge_out * trade_fee_bps) / 10_000`
    - `burn_fee = (fee * burn_share_bps) / 10_000`, `treasury_fee = fee - burn_fee`
    - `net_edge_out = gross_edge_out - fee` (must be `>= min_edge_out_lamports` and `> 0`)
    - Transfers `tokens_in` SPL `seller_token_account -> token_vault_pda`; via `invoke_signed` from `edge_vault_pda`, sends `burn_fee -> burn_sink_pda`, `treasury_fee -> treasury_pda`, `net_edge_out -> seller`.
    - Updates reserves (`real_edge_reserves -= gross_edge_out`, `virtual_edge_reserves -= gross_edge_out`, `real_token_reserves += tokens_in`, `virtual_token_reserves += tokens_in`).
  - Log: `EDGE_TRADE:sell:<mint_b58>:<seller_b58>:<gross_edge_out>:<tokens_in>:<fee>`
- **Tag 4: `WithdrawTreasury`**
  - Data (9 bytes): `[4u8, amount_lamports(u64)]`
  - Accounts: `0` authority (signer), `1` config_pda (readonly), `2` treasury_pda (writable), `3` recipient (writable), `4` system_program
- **Tag 5: `UpdateMarketConfig`**
  - Data: `[5u8, launch_fee_lamports(u64), trade_fee_bps(u16), burn_share_bps(u16), graduation_edge_lamports(u64), virtual_edge_lamports(u64), paused(u8)]`
  - Accounts: `0` authority (signer), `1` config_pda (writable)

---

## 4. On-Chain Program 3: `edge-escrow` (SBPFv3 Scheduled & Conditional Payments — Cadence)
Path: `$PQSOL_ROOT/programs/edge-escrow/`

### PDAs
- `EscrowAccount`: seeds `[b"escrow", sender_pubkey, schedule_id_u64_le]` (program-owned, 188 bytes, discriminator `b"EDGESC01"`)
- `EscrowVault`: seeds `[b"escrow-vault", escrow_pda]` (System-Program-owned, 0 bytes; holds native `$PQSOL` lamports; `edge-escrow` signs transfers out via `invoke_signed`)

### Account Layouts (little-endian, exact offsets)

**`EscrowAccount` (188 bytes)**
- `[0..8]` discriminator: `b"EDGESC01"`
- `[8..40]` `sender`: Pubkey (32)
- `[40..72]` `recipient`: Pubkey (32)
- `[72..80]` `schedule_id`: u64 LE (8)
- `[80..88]` `amount_lamports`: u64 LE (8, `> 0`)
- `[88..96]` `unlock_timestamp`: i64 LE (8, `0` = no timestamp condition)
- `[96..104]` `unlock_slot`: u64 LE (8, `0` = no slot condition)
- `[104..112]` `min_recipient_balance`: u64 LE (8, `0` = no balance condition)
- `[112..120]` `created_slot`: u64 LE (8)
- `[120..128]` `settled_slot`: u64 LE (8, `0` while locked)
- `[128]` `status`: u8 (1) (`0` Locked, `1` Claimed, `2` Cancelled)
- `[129]` `cancellable`: u8 (1) (`0` irrevocable, `1` sender can cancel before claim)
- `[130]` `escrow_bump`: u8 (1)
- `[131]` `vault_bump`: u8 (1)
- `[132]` `memo_len`: u8 (1) (`0..=55`)
- `[133..188]` `memo`: [u8; 55] (UTF-8)

### Instructions (first byte = tag)
- **Tag 0: `CreateSchedule`**
  - Data: `[0u8, schedule_id(u64 LE), amount_lamports(u64 LE), unlock_timestamp(i64 LE), unlock_slot(u64 LE), min_recipient_balance(u64 LE), cancellable(u8), memo_len(u8), memo[memo_len]]` (header 42 bytes after tag)
  - Accounts: `0` sender (signer, writable), `1` escrow_pda (writable), `2` vault_pda (writable), `3` system_program
- **Tag 1: `ClaimSchedule`**
  - Data: `[1u8]`
  - Accounts: `0` claimer (signer, writable — permissionless once all configured conditions hold), `1` escrow_pda (writable), `2` vault_pda (writable), `3` recipient (writable), `4` system_program
  - Checks: status Locked, `unlock_timestamp == 0 || now >= unlock_timestamp`, `unlock_slot == 0 || clock.slot >= unlock_slot`, `min_recipient_balance == 0 || recipient.lamports() >= min_recipient_balance`.
- **Tag 2: `CancelSchedule`**
  - Data: `[2u8]`
  - Accounts: `0` sender (signer, writable), `1` escrow_pda (writable), `2` vault_pda (writable), `3` system_program
  - Checks: status Locked, `cancellable == 1`.

---

## 5. On-Chain Program 4: `edge-names` (SBPFv3 `.pq` Name Service)
Path: `$PQSOL_ROOT/programs/edge-names/`

### PDAs
- `NamesConfig`: seeds `[b"names-config"]` (program-owned, 140 bytes, discriminator `b"PQNAME01"`)
- `NameRecord`: seeds `[b"pq-name", lowercase_name_bytes]` (program-owned, 122 bytes, discriminator `b"PQNAME02"`)
- `ReverseRecord`: seeds `[b"pq-reverse", target_pubkey]` (program-owned, 74 bytes, discriminator `b"PQNAME03"`)

### Account Layouts (little-endian, exact offsets)

**`NamesConfig` (140 bytes)**
- `[0..8]` discriminator: `b"PQNAME01"`
- `[8..40]` `authority`: Pubkey (32)
- `[40..72]` `burn_sink`: Pubkey (32)
- `[72..104]` `treasury`: Pubkey (32)
- `[104..112]` `base_fee_lamports`: u64 LE (8) (default `500_000_000_000` = 500 PQSOL)
- `[112..120]` `short_fee_lamports`: u64 LE (8) (default `2_500_000_000_000` = 2,500 PQSOL)
- `[120..122]` `burn_share_bps`: u16 LE (2) (default `8000` = 80% burned / 20% treasury)
- `[122..130]` `total_registered`: u64 LE (8)
- `[130..138]` `total_burned`: u64 LE (8)
- `[138]` `paused`: u8 (1) (`0` active, `1` paused)
- `[139]` `bump`: u8 (1)

**`NameRecord` (122 bytes)**
- `[0..8]` discriminator: `b"PQNAME02"`
- `[8..40]` `owner`: Pubkey (32)
- `[40..72]` `target`: Pubkey (32)
- `[72..80]` `registered_at`: i64 LE (8)
- `[80..88]` `updated_at`: i64 LE (8)
- `[88]` `name_len`: u8 (1) (`1..=32`)
- `[89..121]` `name`: [u8; 32] (lowercase ASCII, zero padded)
- `[121]` `bump`: u8 (1)

**`ReverseRecord` (74 bytes)**
- `[0..8]` discriminator: `b"PQNAME03"`
- `[8..40]` `target`: Pubkey (32)
- `[40]` `name_len`: u8 (1) (`1..=32`)
- `[41..73]` `name`: [u8; 32]
- `[73]` `bump`: u8 (1)

### Name Rules
- Length `1..=32`, lowercase ASCII `[a-z0-9-]`, no leading/trailing `-`, no `--`.
- Short names (`len <= 4`) pay `short_fee_lamports`; longer names pay `base_fee_lamports`.
- Fee split: `burned = floor(fee * burn_share_bps / 10_000)`, `treasury = fee - burned` (80% burn / 20% treasury by default).
- The program never checks `is_on_curve`, so ML-DSA-44 V2 signers (System-owned PDAs) work.

### Instructions (first byte = tag)
- **Tag 0: `InitNamesConfig`**
  - Data: `[0u8, burn_sink(32), treasury(32), base_fee_lamports(u64 LE), short_fee_lamports(u64 LE), burn_share_bps(u16 LE)]`
  - Accounts: `0` authority (signer, writable), `1` config_pda (writable), `2` system_program
- **Tag 1: `RegisterName`**
  - Data: `[1u8, name_len(u8), name_bytes, target(32)]`
  - Accounts: `0` payer/owner (signer, writable), `1` config_pda (writable), `2` burn_sink_pda (writable), `3` treasury_pda (writable), `4` name_pda (writable), `5` system_program
- **Tag 2: `UpdateTarget`**
  - Data: `[2u8, name_len(u8), name_bytes, new_target(32)]`
  - Accounts: `0` owner (signer), `1` config_pda (readonly), `2` name_pda (writable)
- **Tag 3: `TransferName`**
  - Data: `[3u8, name_len(u8), name_bytes, new_owner(32)]`
  - Accounts: `0` owner (signer), `1` config_pda (readonly), `2` name_pda (writable)
- **Tag 4: `SetReverse`**
  - Data: `[4u8, name_len(u8), name_bytes]`
  - Accounts: `0` owner (signer, writable), `1` config_pda (readonly), `2` name_pda (readonly), `3` reverse_pda (writable), `4` system_program

---

## 6. Ecosystem Fee Loop (70 / 27 / 3) & Native Staking

PQSOL has **0% inflation**. Continuous ecosystem fees (bridge, launchpad, DEX, names, and other L1 services) stream per epoch into a non-inflationary loop split on-chain by basis points (`splitBps`):

| Share | bps | Recipient | Public ML-DSA-44 address |
| --- | --- | --- | --- |
| **70%** | `7000` | Validators & PQ Delegators — streams per epoch to active validators and delegated `$PQSOL` stakers proportional to activated stake | `DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN` (`stakingRewardsPool`) |
| **27%** | `2700` | Grants & Bounties — ecosystem builders, audits, bounties | `9SmCyd1TBA7ysXCVi3BCdwM2CDHaUitGZjkTpvHPtrYQ` (`grantsBountiesWallet`) |
| **3%** | `300` | Foundation & Core Ops — core infrastructure and operations | `1479c5ep2ycYTZmHRcUEosLn6Lzpg2J24HPhg2tdYcS` (`foundationWallet`) |

- **Bootstrap validator**: vote account `g4Jd7B3a1gDtRuFbYytEPngwdS7Ryva9VwtUygXToRR`; bootstrap stake account `GARkdxhaeFwwFdx6bYM1LLGSkB4ydbrN7YSK9Fwvf9F9`.
- **Native staking**: standard Solana Stake Program (`Stake11111111111111111111111111111111111111`). Minimum delegation `1 PQSOL`; stake account rent `2_282_880` lamports (`0.00228288 PQSOL`). Delegate, deactivate, and withdraw are ordinary Stake Program instructions signed by the staker/withdrawer.
- **App-level burn is separate**: L1 apps Flint (`edge-amm` launchpad + Verge DEX) and `.pq` Names (`edge-names`) enforce their own on-chain **80% burn / 20% treasury** split to `BurnSink`/`Treasury` and are not part of the 70/27/3 loop.

### Staking API
- `GET /api/staking` — `{ online, epoch, minDelegationLamports, stakeRentLamports, splitBps: { validatorsAndDelegators: 7000, grantsAndBounties: 2700, foundation: 300 }, wallets: { stakingRewardsPool: { address, scheme, shareBps, balanceLamports, balanceEdge }, grantsBountiesWallet: { address, scheme, shareBps, balanceLamports, balanceEdge }, foundationWallet: { address, scheme, shareBps, balanceLamports, balanceEdge } }, totalActivatedStakeLamports, totalActivatedStakeEdge, validators: [{ votePubkey, nodePubkey, activatedStakeLamports, activatedStakeEdge, commission, delinquent, lastVote, isBootstrap }], recentDistributions: [{ epoch, totalDistributedLamports, totalDistributedEdge, validatorShareLamports, delegatorShareLamports, recipientCount, txIds, distributedAt }] }`
- `GET /api/staking/accounts/:address` — `{ address, epoch, accounts: [{ stakeAccount, staker, withdrawer, voter, lamports, edge, delegatedLamports, delegatedEdge, rentExemptReserve, state, activationEpoch, deactivationEpoch }] }`
- `POST /api/staking/index` — Body `{ stakeAccount }` -> `{ indexed: true, account }`

---

## 7. Backend HTTP API & Frontend Routes Contract

### Public Frontend Routes (clean URLs served by backend + Caddy)
- `/` -> `index.html` (Home: PQSOL hero, live stats, top markets, bridge & wallet CTAs)
- `/wallet` -> `wallet.html` (Signet self-custody wallet + Phantom/Solflare connect + send `$PQSOL` / SPL + native staking)
- `/bridge` -> `bridge.html` (1:1 `$PQSOL` Solana Mainnet SPL <-> PQSOL native `$PQSOL` bridge — Span)
- `/launchpad` -> `launchpad.html` (Flint: launch a native token on PQSOL paired with `$PQSOL`)
- `/markets` -> `markets.html` (Verge: native DEX / Bonding Curve markets list & filter)
- `/coin/:mint` -> `coin.html` (Token detail: curve/AMM swap UI in native `$PQSOL`, graduation bar, live trades)
- `/explorer`, `/explorer/tx/:sig`, `/explorer/address/:addr` -> `explorer.html` (PQScan built-in block/tx/address explorer)
- `/network` -> `network.html` (Live chain health, slot, epoch, genesis hash, RPC URL, burn stats, Ecosystem Fee Loop 70/27/3, validators, epoch distributions)
- `/docs` -> `docs.html` (Public RPC docs, Bridge transparency, Run Validator #2 join guide, fee loop)
- `/ecosystem` -> `ecosystem.html` (Ecosystem project index: Span, Signet, Flint, Verge, Cadence, .pq Names, PQScan, PQNode)
- `/schedules` -> `schedules.html` (Cadence: scheduled & conditional `$PQSOL` payments)
- `/names` -> `names.html` (`.pq` Names: register and resolve human-readable names)

### Public API Endpoints
- `POST /rpc` — Public rate-limited JSON-RPC proxy to local PQSOL validator (`127.0.0.1:8899`) with method allowlist.
- `GET /bridge-programs.json` — Transparency JSON (Solana Mainnet mint/multisig vault + PQSOL genesis/bridge/amm/escrow/names program IDs + PDAs + quorum).
- `GET /api/network` — `{ status, slot, blockHeight, epoch, slotIndex, slotsInEpoch, genesisHash, shredVersion, tps, validatorCount, rpcUrl, bridgeVaultEdge, totalFeesBurnedEdge, totalFeesCollectedEdge, totalMarkets, totalVolumeEdge, mainnetMint, bridgeProgramId, ammProgramId, escrowProgramId, namesProgramId, bootstrapValidator, gossipEntrypoint }`
- `GET /api/bridge/status` — `{ state, mode, rate: "1:1", mainnetMint, mainnetVault, mainnetMultisig, mainnetDecimals: 6, nativeDecimals: 9, bridgeProgramId, bridgeVaultPda, availableNativeEdge, availableMainnetEdge, maxReleaseEdge, maxReturnEdge, totalReleasedEdge, totalReturnedEdge, depositsEnabled, returnsEnabled }`
- `POST /api/bridge/prepare-deposit` — Body `{ mainnetSender, pqsolRecipient, amountPqsol }` -> returns unsigned Solana Mainnet SPL `transferChecked` + Memo `edge:1:<pqsolRecipient>` tx (base64) for user wallet signing. (Legacy body keys `edgenetRecipient` / `amountEdge` remain accepted.)
- `POST /api/bridge/redeem` — Body `{ lockTxSig, pqsolRecipient }` -> verifies finalized/confirmed Mainnet SPL lock to vault -> 2-of-2 signs & submits `edge-bridge::ReleaseToEdgenet` -> returns `{ status, transfer }`.
- `POST /api/bridge/return` — Body `{ returnTxSig }` -> verifies finalized PQSOL `edge-bridge::ReturnToMainnet` tx & parsed `EDGE_RETURN` log -> 2-of-2 signs & releases Mainnet SPL `$PQSOL` to `mainnetRecipient` -> returns `{ status, transfer }`.
- `GET /api/bridge/history?address=<pubkey>` — recent bridge transfers for address (or global recent if omitted).
- `GET /api/markets` — `{ config: { ammProgramId, launchFeeEdge, tradeFeeBps, burnShareBps, graduationEdge, totalMarkets, totalVolumeEdge, totalFeesBurnedEdge, burnSinkPda, treasuryPda }, markets: [ { mint, poolPda, edgeVaultPda, tokenVaultPda, creator, name, symbol, uri, imageUrl, priceEdge, marketCapEdge, realEdgeReserves, virtualEdgeReserves, realTokenReserves, virtualTokenReserves, graduationEdge, graduationProgressPct, graduated, createdSlot, graduatedSlot, volumeEdge, tradeCount } ] }`
- `GET /api/markets/:mint` — single market detail + recent trades.
- `POST /api/markets/metadata` — `{ name, symbol, description, imageDataUri }` -> validates & stores square WebP artwork (`<= 75 KiB`), returns `{ id, uri, imageUrl }`.
- `GET /api/metadata/:id.json` & `GET /api/metadata/:id/image.webp` — serves stored native token metadata/artwork.
- `GET /api/explorer/recent` — `{ slot, blockHeight, recentBlocks, recentTransactions }`.
- `GET /api/explorer/tx/:sig` — decoded transaction details (slot, blockTime, status, fee, signers, accounts, instructions, logs, pre/post `$PQSOL` balances).
- `GET /api/explorer/address/:addr` — `{ address, balanceLamports, balanceEdge, isExecutable, owner, tokens: [...], signatures: [...] }`.
- `GET /api/staking` / `GET /api/staking/accounts/:address` / `POST /api/staking/index` — see Section 6.
- `GET /api/solana-web3.js` — serves browser `@solana/web3.js` IIFE bundle.
