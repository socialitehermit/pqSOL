# PQSOL Chain Operator Runbook

Run as root from `/opt/pqsol/chain`.

1. **Build** (needs >= 35 GiB free disk, >= 12 GiB available RAM; installs Agave 5 binaries into `/var/lib/pqsol/bin/`):
   ```bash
   ./build-agave-release.sh
   ```
2. **Genesis** (idempotent; writes `/var/lib/pqsol/{keys/,primordial-accounts.yml,ledger/,genesis-info.json}`; `--force` wipes and regenerates, `--reset-ledger` regenerates only the ledger):
   ```bash
   ./init-genesis.sh && cat /var/lib/pqsol/genesis-info.json
   ```
   Funds only the System-owned `edge-bridge` vault PDA (`1,000,000,000 PQSOL`), the bootstrap validator identity (`1 PQSOL`), and the authority (`20 PQSOL`). No faucet. `init-genesis.sh` passes `--faucet-pubkey <vault> --faucet-lamports 1` solely because Agave 5 clap requires the pair; the primordial load overwrites that same Pubkey, leaving no faucet account.
3. **Validator** (uses free ports `8201`, `8202-8300`, `8899`, `8900`; `--no-xdp`, RPC on loopback):
   ```bash
   cp pqsol-validator.service pqsol-web.service pqsol-cosigner.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now pqsol-validator
   curl -s http://127.0.0.1:8899 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
   ```
4. **Deploy programs** with `deployer.json` (program IDs come from `keys/{bridge,amm,escrow,names}-program.json`; initialize configs with `authority.json` + `cosigner.json`):
   ```bash
   solana config set --url http://127.0.0.1:8899 --keypair /var/lib/pqsol/keys/deployer.json
   solana program deploy --program-id /var/lib/pqsol/keys/bridge-program.json --upgrade-authority /var/lib/pqsol/keys/deployer.json ../programs/edge-bridge/target/deploy/edge-bridge.so
   solana program deploy --program-id /var/lib/pqsol/keys/amm-program.json --upgrade-authority /var/lib/pqsol/keys/deployer.json ../programs/edge-amm/target/deploy/edge-amm.so
   solana program deploy --program-id /var/lib/pqsol/keys/escrow-program.json --upgrade-authority /var/lib/pqsol/keys/deployer.json ../programs/edge-escrow/target/deploy/edge-escrow.so
   solana program deploy --program-id /var/lib/pqsol/keys/names-program.json --upgrade-authority /var/lib/pqsol/keys/deployer.json ../programs/edge-names/target/deploy/edge-names.so
   ```
5. **Cosigner + web** (`127.0.0.1:3501`, `127.0.0.1:3500`; optional `/etc/pqsol/pqsol-{cosigner,web}.env`):
   ```bash
   systemctl enable --now pqsol-cosigner pqsol-web
   curl -fsS http://127.0.0.1:3500/api/network | jq .
   ```
6. **Caddy reverse proxy** (include `Caddyfile.pqsol` alongside your global Caddy options):
   ```bash
   cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-pqsol-$(date -u +%Y%m%dT%H%M%SZ)
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
   curl -fsS https://pqsol.xyz/rpc -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
   ```

Rollback: restore the Caddy backup and reload, then run `systemctl disable --now pqsol-web pqsol-cosigner pqsol-validator`.

