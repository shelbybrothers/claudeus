#!/usr/bin/env bash
#
# x-keys.sh: switch on launching by reply with the Claudeus X account's own keys. Starts in DRY RUN: the worker reads
# its mentions every minute and writes its replies to the log, but posts nothing and launches nothing until you go live.
#
#   bash tools/x-keys.sh        (from the repository root)
#
# You need: the Claudeus X account, a developer app on it (developer.x.com) with Read and Write user access, its
# API Key and Secret, an Access Token and Secret generated for the account, and pay-per-use credit on the app.
# 1. Asks the handle, then the four keys at hidden prompts (never printed, never written to disk).
# 2. Checks them with X: GET /2/users/me must be that handle (one paid read, about $0.01).
# 3. Stores them in Vercel (project claudeus, production, sensitive) with X_HANDLE, X_USER_ID, X_DRY=1, and fresh
#    CRON_SECRET, ADMIN_SECRET and CLAUDEUS_SECRET (the admin secret is also saved to ~/.claudeus/admin.secret).
# 4. Creates the private Blob store claudeus-x for links, launch credits and the reply log, if the project has none.
# 5. Deploys with tools/ship.sh (the handle itself is BRAND.xHandle in js/config.js).
# Go live later: vercel env rm X_DRY production --yes --scope shelbybrothers-projects, then tools/ship.sh again.
#
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SCOPE="${VERCEL_SCOPE:-shelbybrothers-projects}"
RESULT="${RESULT:-/tmp/claudeus-x-keys.txt}"
say() { printf '%s\n' "$*"; printf '%s\n' "$*" >>"$RESULT"; }
: >"$RESULT"

[ -f .vercel/project.json ] || { say "FAIL: no .vercel/project.json"; exit 1; }
[ -z "$(git status --porcelain)" ] || { say "FAIL: the claudeus folder has uncommitted changes; commit them first"; exit 1; }

printf 'X handle of the Claudeus account: '
IFS= read -r HANDLE; HANDLE="${HANDLE#@}"; HANDLE="$(printf '%s' "$HANDLE" | tr -d '[:space:]')"
[[ "$HANDLE" =~ ^[A-Za-z0-9_]{1,15}$ ]] || { say "STOP: that is not an X handle. Nothing stored."; exit 1; }
ask() { local v; printf '%s (hidden): ' "$1" >&2; IFS= read -rs v; echo >&2; printf '%s' "$v" | tr -d '[:space:]'; }
export X_API_KEY="$(ask 'API Key')" X_API_SECRET="$(ask 'API Key Secret')" X_ACCESS_TOKEN="$(ask 'Access Token')" X_ACCESS_SECRET="$(ask 'Access Token Secret')"
for v in X_API_KEY X_API_SECRET X_ACCESS_TOKEN X_ACCESS_SECRET; do [ -n "${!v}" ] || { say "STOP: $v is empty. Nothing stored."; exit 1; }; done

say "Asking X who these keys belong to..."
ME="$(node --input-type=module -e '
const { xKeys, x } = await import(process.cwd() + "/api/_x.mjs");
try { const j = await x(xKeys(), "GET", "/2/users/me"); console.log(`${j.data.id} ${j.data.username}`); }
catch (e) { console.log(`ERR ${e.message}`); }')"
case "$ME" in ERR*) say "STOP: X refused the keys: ${ME#ERR }. Nothing stored."; exit 1 ;; esac
UID_X="${ME%% *}"; USER_X="${ME#* }"
[ "$(printf '%s' "$USER_X" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$HANDLE" | tr '[:upper:]' '[:lower:]')" ] || { say "STOP: the keys belong to @$USER_X, not @$HANDLE. Nothing stored."; exit 1; }
say "Keys belong to @$USER_X (id $UID_X)."

put() { vercel env rm "$1" production --yes --scope "$SCOPE" >/dev/null 2>&1 || true; printf '%s' "$2" | vercel env add "$1" production ${3:-} --scope "$SCOPE" >/dev/null 2>&1 || { say "FAIL: vercel env add $1"; exit 1; }; }
put X_API_KEY "$X_API_KEY" --sensitive
put X_API_SECRET "$X_API_SECRET" --sensitive
put X_ACCESS_TOKEN "$X_ACCESS_TOKEN" --sensitive
put X_ACCESS_SECRET "$X_ACCESS_SECRET" --sensitive
unset X_API_KEY X_API_SECRET X_ACCESS_TOKEN X_ACCESS_SECRET
put X_HANDLE "$USER_X"
put X_USER_ID "$UID_X"
put X_DRY 1
put CRON_SECRET "$(openssl rand -hex 24)" --sensitive
vercel env ls production --scope "$SCOPE" 2>/dev/null | grep -q CLAUDEUS_SECRET || put CLAUDEUS_SECRET "$(openssl rand -hex 32)" --sensitive
mkdir -p "$HOME/.claudeus" && chmod 700 "$HOME/.claudeus"
ADMIN="$(openssl rand -hex 24)"; ( umask 077; printf '%s' "$ADMIN" > "$HOME/.claudeus/admin.secret" )
put ADMIN_SECRET "$ADMIN" --sensitive
unset ADMIN
say "X keys, handle, X_DRY=1, CRON_SECRET, CLAUDEUS_SECRET and ADMIN_SECRET stored (admin secret also in ~/.claudeus/admin.secret)."

if ! vercel env ls production --scope "$SCOPE" 2>/dev/null | grep -q BLOB_READ_WRITE_TOKEN; then
  vercel blob create-store claudeus-x --access private --environment production --yes --scope "$SCOPE" >/dev/null 2>&1 \
    && say "Blob store claudeus-x created and connected." || { say "FAIL: could not create the Blob store; create a private one for project claudeus in the Vercel dashboard, then deploy again"; exit 1; }
fi

WANT="$(node --input-type=module -e 'const { BRAND } = await import(process.cwd() + "/js/config.js"); console.log(BRAND.xHandle);')"
[ "$(printf '%s' "$USER_X" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$WANT" | tr '[:upper:]' '[:lower:]')" ] || say "NOTE: js/config.js says the site's X account is @$WANT, the keys are for @$USER_X. The worker follows the keys (X_HANDLE)."
tools/ship.sh >>"$RESULT" 2>&1 && say "Deployed." || { say "FAIL: tools/ship.sh (see $RESULT)"; exit 1; }
say "Dry run check:"
curl -s -X POST -H "x-admin: $(cat "$HOME/.claudeus/admin.secret")" https://www.claudeus.app/api/x-run | head -c 400 | tee -a "$RESULT"; echo
say "DONE. The worker reads @$USER_X mentions every minute in DRY RUN. Go live: vercel env rm X_DRY production --yes --scope $SCOPE && tools/ship.sh"
