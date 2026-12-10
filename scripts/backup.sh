#!/bin/bash
# Daily backup of Friday's data, run by friday-backup.timer as the friday user (see linux-service.sh): a consistent
# copy of the database taken while Friday runs, the WhatsApp login (so a restore needs no re-linking) and .env.
# Keeps 14 days in /opt/friday/backups. Pictures (data/images) are left out: they expire after 30 days anyway.
#
# Restore: sudo /opt/friday/app/scripts/linux-service.sh restore <backup> [age key file]
# It stops Friday, sets the current database, WhatsApp login and .env aside, puts the backup's in place and starts it.
#
# Encryption (optional): with BACKUP_AGE_RECIPIENT in .env set to an age public key (age1…; several separated by
# commas), each backup is encrypted to it (friday-….tar.gz.age) and can only be opened with the matching private key.
# A backup holds .env, including the key that encrypts everyone's stored tokens, so keep that private key off this
# server and copy the backups somewhere else too (README, "Keep it running").
set -euo pipefail

CODE="$(cd "$(dirname "$0")/.." && pwd)" # this checkout, whose node_modules has better-sqlite3
APP="${APP:-/opt/friday/app}"
DEST="${DEST:-/opt/friday/backups}"
KEEP_DAYS=14

umask 077
fail() {
  echo "Backup failed: $*" >&2
  exit 1
}

# The service's own Node (linux-service.sh passes it), else whichever is on the PATH.
NODE="${NODE:-/opt/friday/node/bin/node}"
[ -x "$NODE" ] || NODE="$(command -v node)" || fail "no Node to copy the database with"

RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
if [ -z "$RECIPIENT" ] && [ -f "$APP/.env" ]; then
  RECIPIENT="$(sed -n 's/^BACKUP_AGE_RECIPIENT=//p' "$APP/.env" | tail -n 1 | tr -d "\"'\r")"
fi
AGE_ARGS=()
if [ -n "$RECIPIENT" ]; then
  # Never fall back to an unencrypted backup when encryption was asked for.
  command -v age >/dev/null || fail "BACKUP_AGE_RECIPIENT is set but age isn't installed (sudo apt install age)"
  IFS=',' read -r -a recipients <<<"$RECIPIENT"
  for r in "${recipients[@]}"; do
    r="$(echo "$r" | sed 's/^ *//; s/ *$//')"
    [ -z "$r" ] || AGE_ARGS+=(-r "$r")
  done
fi

stamp="$(date +%Y%m%d-%H%M%S)"
work="$(mktemp -d)"
partial="$DEST/.friday-$stamp.partial"
trap 'rm -rf "$work" "$partial"' EXIT

mkdir -p "$DEST" "$work/data"
[ -f "$APP/data/friday.db" ] || fail "there's no database at $APP/data/friday.db"

# SQLite's online backup gives a consistent copy while Friday writes. The copy is checked, and switched out of WAL mode
# so it is one self-contained file (Friday turns WAL back on when it opens it).
# shellcheck disable=SC2016 # the quoted text is JavaScript
(cd "$CODE" && "$NODE" -e '
const Database = require("better-sqlite3");
const [from, to] = process.argv.slice(1);
const source = new Database(from, { readonly: true, fileMustExist: true });
source
  .backup(to)
  .then(() => {
    source.close();
    const copy = new Database(to);
    copy.pragma("journal_mode = DELETE");
    const result = copy.pragma("integrity_check", { simple: true });
    copy.close();
    if (result !== "ok") throw new Error(`the copy failed its integrity check: ${result}`);
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
' "$APP/data/friday.db" "$work/data/friday.db") || fail "couldn't copy the database"

[ ! -d "$APP/data/whatsapp-auth" ] || cp -r "$APP/data/whatsapp-auth" "$work/data/"
[ ! -f "$APP/.env" ] || cp "$APP/.env" "$work/.env"

# Written under a temporary name, so a half-written file never counts as the latest backup.
if [ ${#AGE_ARGS[@]} -gt 0 ]; then
  out="$DEST/friday-$stamp.tar.gz.age"
  tar -czf - -C "$work" . | age "${AGE_ARGS[@]}" -o "$partial" || fail "couldn't write the encrypted backup"
else
  out="$DEST/friday-$stamp.tar.gz"
  tar -czf "$partial" -C "$work" . || fail "couldn't write the backup"
fi
mv "$partial" "$out"
find "$DEST" -maxdepth 1 \( -name 'friday-*.tar.gz' -o -name 'friday-*.tar.gz.age' \) -mtime +"$KEEP_DAYS" -delete

echo "Backup saved: $out ($(du -h "$out" | cut -f1))"
