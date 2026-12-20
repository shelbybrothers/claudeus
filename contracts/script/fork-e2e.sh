#!/usr/bin/env bash
#
# fork-e2e.sh: the Claudeus engine against real Robinhood Chain pools, on a local anvil fork.
#
# Every transaction goes to anvil on 127.0.0.1. anvil only READS mainnet state, through the DoH forwarder in
# tools/rpc-local.mjs (the chain's RPC hostname is DNS hijacked on this machine). Nothing here signs for, or sends
# anything to, Robinhood Chain itself.
#
#   cd contracts && ./script/fork-e2e.sh           its own fast forwarder + anvil on 8671, both stopped at the end
#   KEEP=1 ./script/fork-e2e.sh                    leave anvil up afterwards to poke at it
#   ANVIL_PORT=8679 ./script/fork-e2e.sh           another anvil port
#   RPC_URL=http://127.0.0.1:8670 ./script/fork-e2e.sh   a forwarder that is already running
#
# Stages (script/fork-e2e.mjs does the work)
#   1  deploy the engine with the mainnet constructor arguments; its runtime must equal js/engine-code.js
#   2  fund a pushing account (USDG out of the WETH/USDG pool by impersonation, WETH by wrapping ETH)
#   K  push NVDA/USDG 0.30%, then tools/keeper.mjs --send (fresh KEEPER_KEY with gas only) must find and run a cycle
#   A  same-quote USDG route   NVDA/USDG 0.05% -> NVDA/USDG 0.30%
#   B  same-quote WETH route   NVDA/WETH 0.05% -> NVDA/WETH 0.30%
#   C  cross-quote 3 hops      NVDA/USDG 0.05% -> NVDA/WETH 0.05% -> WETH/USDG 0.01%
#   D  4 hops                  NVDA/USDG 0.05% -> NVDA/WETH 0.05% -> NVDA/WETH 0.30% -> NVDA/USDG 0.30%
#      each: push one pool out of line with a big swap, find the best size with the engine's quotes, run arb from a
#      fresh EOA with zero tokens, then check profit to `to`, fee to treasury, engine balance zero, pools converged
#   then write contracts/gas.json (gas per hop count)
#
# The public node keeps only a few minutes of state and anvil fetches fork state lazily, so this forks at latest and
# runs straight through; its own forwarder (when it starts one) is paced fast.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
C="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$C/.." && pwd)"
# shellcheck source=lib/shell.sh
. "$HERE/lib/shell.sh"
cd "$C"
need_tools anvil forge node python3 curl

WORK="$(mktemp -d "${TMPDIR:-/tmp}/claudeus-fork.XXXXXX")"
STARTED_ANVIL=""
STARTED_FORWARDER=""
SUCCESS=""
T0="$(date +%s)"

cleanup() {
  if [ -n "$SUCCESS" ] && [ -n "${KEEP:-}" ]; then return 0; fi
  [ -n "$STARTED_ANVIL" ] && kill "$STARTED_ANVIL" 2>/dev/null
  [ -n "$STARTED_FORWARDER" ] && kill "$STARTED_FORWARDER" 2>/dev/null
  [ -n "$SUCCESS" ] || warn "stopped. Logs are in $WORK"
  return 0
}
trap cleanup EXIT

stage() { printf '\n\033[1m[%ss] %s\033[0m\n' "$(($(date +%s) - T0))" "$*"; }

# ------------------------------------------------------------------ build
stage "build, and check js/abi.js and js/engine-code.js are current"
forge build >"$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; die "forge build failed"; }
node "$ROOT/tools/abi.mjs" --check || die "js/abi.js or js/engine-code.js is stale: run node tools/abi.mjs first"

# -------------------------------------------------------------- forwarder
stage "forwarder and a fresh anvil fork"
# anvil fetches fork state one slot at a time and the node prunes within minutes, so by default this starts its own
# forwarder paced wide open instead of sharing the 120 ms paced one on 8670.
if [ -n "${RPC_URL:-}" ]; then
  UPSTREAM="$RPC_URL"
else
  FORWARD_PORT="$(free_port)"
  UPSTREAM="http://127.0.0.1:$FORWARD_PORT"
  PORT="$FORWARD_PORT" RPC_PACE_MS=20 RPC_CONCURRENCY=6 RPC_QUIET=1 \
    nohup node "$ROOT/tools/rpc-local.mjs" >"$WORK/forwarder.log" 2>&1 &
  STARTED_FORWARDER=$!
  for _ in $(seq 1 60); do
    sleep 0.5
    [ -n "$(rpc_result "$UPSTREAM" eth_chainId)" ] && break
  done
fi
is_rh_relay "$UPSTREAM" ||
  die "$UPSTREAM does not answer like the live Robinhood Chain (chain 4663, head past $RH_MIN_HEAD, not an anvil)"
say "forwarder $UPSTREAM${STARTED_FORWARDER:+ (own, pid $STARTED_FORWARDER)}, chain head $(head_block "$UPSTREAM")"

# ------------------------------------------------------------------ anvil
ANVIL_PORT="${ANVIL_PORT:-8671}"
RPC="http://127.0.0.1:$ANVIL_PORT"
[ -z "$(rpc_result "$RPC" eth_chainId)" ] || die "something already answers on $RPC; stop it first (this script only uses a node it started)"
anvil --fork-url "$UPSTREAM" --chain-id 4663 --port "$ANVIL_PORT" --retries 20 --timeout 60000 --no-storage-caching \
  >"$WORK/anvil.log" 2>&1 &
STARTED_ANVIL=$!
for _ in $(seq 1 120); do
  sleep 0.5
  [ "$(rpc_result "$RPC" eth_chainId)" = "0x1237" ] && break
done
[ "$(rpc_result "$RPC" eth_chainId)" = "0x1237" ] || die "anvil did not come up (see $WORK/anvil.log)"
is_anvil || die "$RPC is not an anvil node; refusing to send anything"
say "anvil on $RPC (pid $STARTED_ANVIL), fork of block $(head_block "$RPC"), logs in $WORK"

# ------------------------------------------------------------------ run
if ! RPC="$RPC" node "$HERE/fork-e2e.mjs" 2>&1 | tee "$WORK/e2e.log"; then
  grep -q 'historical state' "$WORK/e2e.log" "$WORK/anvil.log" 2>/dev/null &&
    warn "the node pruned state anvil was still fetching. Run it again: it forks at latest."
  die "FAIL (full output in $WORK/e2e.log)"
fi

SUCCESS=1
ok "fork end to end passed in $(($(date +%s) - T0))s"
if [ -n "${KEEP:-}" ]; then
  say "anvil stays up on $RPC (pid $STARTED_ANVIL)${STARTED_FORWARDER:+, forwarder pid $STARTED_FORWARDER}"
  say "stop it later with: kill $STARTED_ANVIL${STARTED_FORWARDER:+ $STARTED_FORWARDER}"
fi
