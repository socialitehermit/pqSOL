# Edgenet L1 Chain Operator Runbook

Run as root from `/opt/pqsol/chain`.

1. **Build** (needs >= 35 GiB free disk, >= 12 GiB available RAM; installs Agave 5 binaries into `/var/lib/edgenet-l1/bin/`):
   ```bash
   ./build-agave-release.sh
   ```
2. **Genesis** (idempotent; writes `/var/lib/edgenet-l1/{keys/,primordial-accounts.yml,ledger/,genesis-info.json}`; `--force` regenerates/ wipes):
   ```bash
   ./init-genesis.sh && cat /var/lib/edgenet-l1/genesis-info.json
   ```
   Funds only the System-owned `edge-bridge` vault PDA (`1_000_000_000 EDGE`) and `deployer` (`100 EDGE`). No faucet. `init-genesis.sh` passes `--faucet-pubkey <vault> --faucet-lamports 1` solely because Agave 5 clap requires the pair; the primordial load overwrites that same Pubkey, leaving no faucet account.
3. **Validator** (uses free ports `8201`, `8202-8300`, `8899`, `8900`; `--no-xdp`, RPC on loopback):
   ```bash
   cp edgenet-validator.service edgenet-web.service edgenet-cosigner.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now edgenet-validator
   curl -s http://127.0.0.1:8899 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
   ```
4. **Deploy programs** with `deployer.json` (program IDs are the pubkeys of `keys/bridge-program.json` and `keys/amm-program.json`; initialize configs with `authority.json` + `cosigner.json`):
   ```bash
   solana config set --url http://127.0.0.1:8899 --keypair /var/lib/edgenet-l1/keys/deployer.json
   solana program deploy --program-id /var/lib/edgenet-l1/keys/bridge-program.json --upgrade-authority /var/lib/edgenet-l1/keys/deployer.json <edge_bridge.so>
   solana program deploy --program-id /var/lib/edgenet-l1/keys/amm-program.json --upgrade-authority /var/lib/edgenet-l1/keys/deployer.json <edge_amm.so>
   ```
5. **Cosigner + web** (`127.0.0.1:3501`, `127.0.0.1:3500`; optional `/etc/edgenet/edgenet-{cosigner,web}.env`):
   ```bash
   systemctl enable --now edgenet-cosigner edgenet-web && curl -fsS http://127.0.0.1:3500/api/network | jq .
   ```
6. **Caddy cutover** (splice `Caddyfile.edgenet` replacing the existing `pqsol.xyz`/`www.pqsol.xyz` blocks; keep global `{ default_bind ... }`):
   ```bash
   cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-edgenet-$(date -u +%Y%m%dT%H%M%SZ)
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
   curl -fsS https://pqsol.xyz/rpc -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
   ```
Rollback: restore Caddy backup + reload; `systemctl disable --now edgenet-web edgenet-cosigner edgenet-validator`.

