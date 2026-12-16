#!/usr/bin/env bash
# Restore a backup made by .github/workflows/backup.yml into an EMPTY database.
#   ADMIN_DATABASE_URL=postgres://... APP_DB_PASSWORD=... PLATFORM_DB_PASSWORD=... BACKUP_PASSPHRASE=... \
#     ./scripts/restore.sh hotel-20261217-2017.dump.gpg
# Use the same APP/PLATFORM passwords as the server, or update the server's settings afterwards.
set -euo pipefail
file="${1:?usage: restore.sh <backup.dump.gpg>}"
: "${ADMIN_DATABASE_URL:?}" "${BACKUP_PASSPHRASE:?}" "${APP_DB_PASSWORD:?}" "${PLATFORM_DB_PASSWORD:?}"
cd "$(dirname "$0")/.."
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
gpg --batch --yes --pinentry-mode loopback --passphrase "$BACKUP_PASSPHRASE" -o "$tmp" -d "$file"
npx tsx scripts/migrate.ts --roles-only          # the app's database logins must exist before grants are restored
# Every database already has a "public" schema; restore everything inside it but not the schema itself.
pg_restore -l "$tmp" | grep -v 'SCHEMA - public' > "$tmp.list"
pg_restore --no-owner --exit-on-error -L "$tmp.list" -d "$ADMIN_DATABASE_URL" "$tmp"
rm -f "$tmp.list"
psql "$ADMIN_DATABASE_URL" -Atc "SELECT 'restored: ' || (SELECT count(*) FROM hotels) || ' hotels, ' || (SELECT count(*) FROM reservations) || ' reservations, migrations up to ' || (SELECT max(name) FROM schema_migrations)"
