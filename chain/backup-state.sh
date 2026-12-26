#!/usr/bin/env bash
# Atomic hourly backup of PQSOL SQLite databases and encrypted key archive.
# Keeps a rolling 24-snapshot history under /var/backups/pqsol (chmod 700, root only).
set -euo pipefail

BACKUP_ROOT="${PQSOL_BACKUP_DIR:-/var/backups/pqsol}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_ROOT/$STAMP"

umask 077
mkdir -p "$DEST"

# Atomic online SQLite snapshots via Node's built-in sqlite VACUUM INTO
node - "$DEST" <<'NODE'
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dest = process.argv[2];
const candidates = [
  ["edgenet.db", "/var/lib/edgenet-l1/web-data/edgenet.db", "/var/lib/edgenet-l1/backend-data/edgenet.db"],
  ["cosigner.db", "/var/lib/edgenet-l1/cosigner-data/cosigner.db", "/var/lib/edgenet-l1/backend-data/cosigner.db"],
];
for (const [name, ...paths] of candidates) {
  const src = paths.find((p) => fs.existsSync(p));
  if (!src) continue;
  const out = path.join(dest, name);
  const db = new DatabaseSync(src, { open: true, readOnly: true });
  db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  db.close();
  console.log(`[backup] ${src} -> ${out} (${fs.statSync(out).size} B)`);
}
NODE

if [[ -d /var/lib/edgenet-l1/keys ]]; then
  tar -czf "$DEST/keys.tar.gz" -C /var/lib/edgenet-l1 keys genesis-info.json 2>/dev/null || tar -czf "$DEST/keys.tar.gz" -C /var/lib/edgenet-l1 keys
  chmod 600 "$DEST/keys.tar.gz"
  echo "[backup] keys archived -> $DEST/keys.tar.gz"
fi

# Retain last 24 hourly snapshots
ls -1dt "$BACKUP_ROOT"/20* 2>/dev/null | tail -n +25 | xargs -r rm -rf
echo "[backup] complete ($DEST)"
