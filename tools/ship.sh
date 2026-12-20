#!/usr/bin/env bash
#
# ship.sh: put the committed site on https://claudeus.app.
#
#   tools/ship.sh              deploy HEAD to production (the Vercel project in .vercel/project.json)
#   tools/ship.sh --check      only the checks, nothing is deployed
#
# The Vercel project is not linked to git: a push alone changes nothing on claudeus.app. This deploys what HEAD holds,
# exported with `git archive` into a temporary folder with no .git in it (Vercel blocks deployments it attributes to
# a git identity without a team seat, and an export has none), minus what .vercelignore keeps out anyway.
# Uncommitted changes are refused: what is live should always be a commit you can point at.
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
say() { printf '%s\n' "$*"; }
die() { printf 'ship.sh: %s\n' "$*" >&2; exit 1; }

command -v vercel >/dev/null || die "the vercel CLI is not installed (npm i -g vercel)"
[ -f .vercel/project.json ] || die "no .vercel/project.json: link the folder once with: vercel link --project claudeus"
[ -z "$(git status --porcelain)" ] || die "there are uncommitted changes. Commit them first, so what is live is a commit."
node tools/html-check.mjs >/dev/null || { node tools/html-check.mjs; die "a page has broken or repeated markup: fix it and commit"; }
node tools/sync-state.mjs --check >/dev/null || { node tools/sync-state.mjs --check; die "static markup disagrees with js/config.js: run node tools/sync-state.mjs and commit"; }
node -e "import('./js/config.js').then(() => {}, (e) => { console.error(e.message); process.exit(1); })" ||
  die "js/config.js does not import"

HEAD_SHA="$(git rev-parse --short HEAD)"
say "shipping $HEAD_SHA: $(git log -1 --format=%s)"
[ "${1:-}" != "--check" ] || { say "checks pass; nothing deployed (--check)"; exit 0; }

T="$(mktemp -d "${TMPDIR:-/tmp}/claudeus-ship.XXXXXX")"
trap 'rm -rf "$T"' EXIT
git archive HEAD | tar -x -C "$T"
# img/ts (the dither art) is kept out of git and the public repo; the site still loads it, so it comes from this folder.
[ -n "$(ls img/ts 2>/dev/null)" ] || die "img/ts is missing: the dither art lives only in this working folder, not in git"
mkdir -p "$T/img" && cp -R img/ts "$T/img/"
mkdir -p "$T/.vercel" && cp .vercel/project.json "$T/.vercel/"
(cd "$T" && rm -rf reference contracts tools docs lib SPEC.md README.md)
[ ! -e "$T/.git" ] || die "the export carries a .git folder"

# --format=json: the CLI prints JSON on its own only when it thinks an agent runs it, so a person at a terminal
# got the human output, no readyState line, and a false "did not report READY" (2026-10-22).
(cd "$T" && vercel deploy --prod --yes --format=json) >"$T/deploy.log" 2>&1 || { tail -20 "$T/deploy.log" >&2; die "vercel deploy failed"; }
grep -q '"readyState": "READY"' "$T/deploy.log" || { tail -20 "$T/deploy.log" >&2; die "the deployment did not report READY"; }
URL="$(grep -o '"url": "https://[^"]*\.vercel\.app' "$T/deploy.log" | head -1 | cut -d'"' -f4 || true)"
say "live: https://claudeus.app (deployment ${URL:-see the Vercel dashboard}, $HEAD_SHA)"
CODE="$(curl -s -o /dev/null -w '%{http_code}' https://claudeus.app/ || true)"
[ "$CODE" = "200" ] && say "https://claudeus.app answers 200" || say "note: https://claudeus.app answered $CODE"
