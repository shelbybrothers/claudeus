#!/usr/bin/env bash
#
# deploy-periphery.sh: put the Claudeus periphery next to the live engine on Robinhood Chain (4663).
# The owner runs it in their own terminal:
#
#   cd contracts && ./deploy-periphery.sh          keystore claudeus-deployer
#   ./deploy-periphery.sh another-keystore                                                            a keystore in ~/.foundry/keystores
#
# What it deploys (src/ClaudeusPeriphery.sol):
#   ClaudeusRunner    try up to 16 candidate cycles in one transaction, keep the first that pays
#   ClaudeusDesk      anyone you allow runs cycles for you; they keep a bounty share, you keep the rest
#   FeeSplitter   only when SPLIT_PAYEES is set: splits whatever it receives between fixed payees
#
# In order: checks the node is the live chain and the engine is there, runs every contract test, unlocks the
# keystore, checks the nonce and balance, simulates, prints the plan, and broadcasts only after you type deploy.
# Then it reads every contract back, submits the source to Sourcify and writes deployments-periphery.json.
# Answer anything but "deploy" and nothing is sent.
#
# Optional:
#   ENGINE=0x..            the engine to wrap (default: the Claudeus engine recorded in deployments.json by ./deploy.sh)
#   DESK_OWNER=0x..        who owns the desk (default: 0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c)
#   BOUNTY_BPS=2000        runner's share of each desk cycle, at most 5000 (default 2000 = 20%)
#   SPLIT_PAYEES=0xA,0xB   deploy a FeeSplitter for these payees ...
#   SPLIT_SHARES=70,30     ... with these shares, same order
#   ONLY=runner|desk|splitter   deploy just one of them
#   PASSWORD_FILE=/path    read the keystore password from a file (otherwise forge asks)
#   SKIP_VERIFY=1          do not submit source to Sourcify
#   LOCAL_BROADCAST=1      rehearse on an anvil fork at http://127.0.0.1:8671 (nothing reaches Robinhood Chain)
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# shellcheck source=script/lib/shell.sh
. "$HERE/script/lib/shell.sh"
cd "$HERE"
need_tools forge cast python3 curl

DEPLOYED_ENGINE="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("engine") or "")' "$HERE/deployments.json" 2>/dev/null || true)"
export ENGINE="${ENGINE:-$DEPLOYED_ENGINE}"
[ -n "$ENGINE" ] || die "no Claudeus engine yet: deploy it first with ./deploy.sh (it writes deployments.json), or pass ENGINE=0x.."
export DESK_OWNER="${DESK_OWNER:-0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c}"
export BOUNTY_BPS="${BOUNTY_BPS:-2000}"

if [ -n "${LOCAL_BROADCAST:-}" ]; then
  RPC="${RPC_URL:-http://127.0.0.1:8671}"
  OUT_JSON="$HERE/out/rehearsal/deployments-periphery.json"
  export FOUNDRY_BROADCAST="$HERE/out/rehearsal/broadcast"
  mkdir -p "$HERE/out/rehearsal"
  require_chain_4663
  is_anvil || die "LOCAL_BROADCAST=1 only rehearses on an anvil node; $RPC is not one. Nothing was sent."
  warn "rehearsal on the anvil fork $RPC: nothing reaches Robinhood Chain"
else
  OUT_JSON="$HERE/deployments-periphery.json"
  resolve_rpc "$ROOT"
  require_chain_4663
  is_rh_relay "$RPC" || die "$RPC is not the live Robinhood Chain. For a rehearsal use LOCAL_BROADCAST=1."
fi
RUN="${FOUNDRY_BROADCAST:-$HERE/broadcast}/DeployPeriphery.s.sol/4663/run-latest.json"
say "chain 4663 through $RPC, head block $(head_block "$RPC")"

# ------------------------------------------------------------------ the engine it wraps
[ "$(cast code "$ENGINE" --rpc-url "$RPC")" != "0x" ] || die "no contract at ENGINE=$ENGINE. Nothing was sent."
ENGINE_FEE="$(cast call "$ENGINE" 'feeBps()(uint16)' --rpc-url "$RPC")"
ENGINE_TREASURY="$(cast call "$ENGINE" 'treasury()(address)' --rpc-url "$RPC")"
ENGINE_PAUSED="$(cast call "$ENGINE" 'paused()(bool)' --rpc-url "$RPC")"
say "engine $ENGINE: feeBps $ENGINE_FEE, treasury $ENGINE_TREASURY, paused $ENGINE_PAUSED"
say ""

# ------------------------------------------------------------------ tests
bold "running every contract test before anything is signed"
if ! forge test >/dev/null 2>&1; then
  forge test || true
  die "tests failed. Nothing was sent."
fi
ok "  all tests pass"
say ""

# ------------------------------------------------------------------ key, nonce, plan
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  SIGNER="$DESK_OWNER"
  SIGNER_ARGS=(--unlocked)
  cast rpc anvil_impersonateAccount "$SIGNER" --rpc-url "$RPC" >/dev/null
  cast rpc anvil_setBalance "$SIGNER" 0xDE0B6B3A7640000 --rpc-url "$RPC" >/dev/null
else
  resolve_signer "${1:-claudeus-deployer}"
fi
NONCE="$(cast nonce "$SIGNER" --rpc-url "$RPC")"
PENDING="$(hex_to_dec "$(rpc_result "$RPC" eth_getTransactionCount "[\"$SIGNER\",\"pending\"]")")"
[ -z "$PENDING" ] || [ "$PENDING" = "$NONCE" ] || die "the deployer has pending transactions ($NONCE vs $PENDING). Nothing was sent."

bold "the plan"
say "  deployer     $SIGNER (nonce $NONCE)"
say "  engine       $ENGINE"
case "${ONLY:-}" in ""|runner) say "  ClaudeusRunner   tries up to 16 candidates, first that pays wins, holds nothing";; esac
case "${ONLY:-}" in ""|desk) say "  ClaudeusDesk     owner $DESK_OWNER, bounty $BOUNTY_BPS bps of each cycle to whoever runs it";; esac
if [ -n "${SPLIT_PAYEES:-}" ]; then
  case "${ONLY:-}" in ""|splitter) say "  FeeSplitter  payees $SPLIT_PAYEES, shares ${SPLIT_SHARES:-?}";; esac
else
  say "  FeeSplitter  skipped (set SPLIT_PAYEES and SPLIT_SHARES to deploy one)"
fi
say ""

bold "simulating against the chain (nothing is sent)"
SIM="$(forge script script/DeployPeriphery.s.sol:DeployPeriphery --rpc-url "$RPC" --sender "$SIGNER" 2>&1)" || {
  printf '%s\n' "$SIM" | tail -30
  die "the simulation failed. Nothing was sent."
}
printf '%s\n' "$SIM" | script_logs
printf '%s\n' "$SIM" | grep -E 'Estimated (gas price|total gas used|amount required)' || true
say "balance      $(cast to-unit "$(cast balance "$SIGNER" --rpc-url "$RPC")" ether) ETH"
say ""

if [ -n "${LOCAL_BROADCAST:-}" ]; then
  bold "REHEARSAL: the broadcast goes to the anvil fork only."
else
  bold "that was a simulation. Broadcasting to Robinhood Chain is irreversible."
fi
CONFIRM=""
read -r -p "type 'deploy' to send it: " CONFIRM || true
[ "$CONFIRM" = "deploy" ] || { say "nothing was sent."; exit 0; }

forge script script/DeployPeriphery.s.sol:DeployPeriphery --rpc-url "$RPC" "${SIGNER_ARGS[@]}" --sender "$SIGNER" \
  --broadcast --skip-simulation --slow --retries 30 --delay 5 || {
  warn "the broadcast stopped part way. Check the deployer's nonce before running again: cast nonce $SIGNER --rpc-url $RPC"
  exit 1
}

# ------------------------------------------------------------------ read back
[ -f "$RUN" ] || die "no broadcast record at $RUN; read the addresses from the output above"
say ""
bold "reading every contract back"
ADDRS="$(python3 - "$RUN" <<'PY'
import json, sys
run = json.load(open(sys.argv[1]))
for t in run.get("transactions", []):
    if t.get("transactionType") == "CREATE":
        print(t.get("contractName"), t.get("contractAddress"))
PY
)"
RUNNER="" DESK="" SPLITTER=""
while read -r name addr; do
  case "$name" in
    ClaudeusRunner) RUNNER="$(cast to-check-sum-address "$addr")";;
    ClaudeusDesk) DESK="$(cast to-check-sum-address "$addr")";;
    FeeSplitter) SPLITTER="$(cast to-check-sum-address "$addr")";;
  esac
done <<< "$ADDRS"

lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
if [ -n "$RUNNER" ]; then
  [ "$(lower "$(cast call "$RUNNER" 'engine()(address)' --rpc-url "$RPC")")" = "$(lower "$ENGINE")" ] || die "ClaudeusRunner does not point at the engine"
  ok "  ClaudeusRunner   $RUNNER  engine() is the live engine"
fi
if [ -n "$DESK" ]; then
  [ "$(lower "$(cast call "$DESK" 'engine()(address)' --rpc-url "$RPC")")" = "$(lower "$ENGINE")" ] || die "ClaudeusDesk does not point at the engine"
  [ "$(lower "$(cast call "$DESK" 'owner()(address)' --rpc-url "$RPC")")" = "$(lower "$DESK_OWNER")" ] || die "ClaudeusDesk owner is not DESK_OWNER"
  ok "  ClaudeusDesk     $DESK  owner $DESK_OWNER, bounty $(cast call "$DESK" 'bountyBps()(uint16)' --rpc-url "$RPC") bps, closed until you open it"
fi
if [ -n "$SPLITTER" ]; then
  ok "  FeeSplitter  $SPLITTER  payees $(cast call "$SPLITTER" 'payeeCount()(uint256)' --rpc-url "$RPC"), total shares $(cast call "$SPLITTER" 'totalShares()(uint256)' --rpc-url "$RPC")"
fi

python3 - "$OUT_JSON" "$ENGINE" "$RUNNER" "$DESK" "$SPLITTER" "$DESK_OWNER" "$BOUNTY_BPS" <<'PY'
import datetime, json, os, sys
path, engine, runner, desk, splitter, owner, bounty = sys.argv[1:8]
prev = json.load(open(path)) if os.path.exists(path) else {}
prev.update({"chainId": 4663, "engine": engine,
             "deployedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
if runner: prev["runner"] = runner
if desk: prev.update({"desk": desk, "deskOwner": owner, "bountyBps": int(bounty)})
if splitter: prev["splitter"] = splitter
json.dump(prev, open(path, "w"), indent=2)
print("  wrote", path)
PY

if [ -z "${LOCAL_BROADCAST:-}" ] && [ -z "${SKIP_VERIFY:-}" ]; then
  say ""
  bold "submitting source to Sourcify"
  for pair in "ClaudeusRunner:$RUNNER" "ClaudeusDesk:$DESK" "FeeSplitter:$SPLITTER"; do
    name="${pair%%:*}"; addr="${pair#*:}"
    [ -n "$addr" ] || continue
    if forge verify-contract "$addr" "src/ClaudeusPeriphery.sol:$name" --chain 4663 --verifier sourcify >/dev/null 2>&1; then
      ok "  verified   $name  $addr"
    else
      warn "  not yet    $name  $addr  (retry: forge verify-contract $addr src/ClaudeusPeriphery.sol:$name --chain 4663 --verifier sourcify)"
    fi
  done
fi

say ""
bold "done. Next steps, each asks before it sends:"
say "  ./periphery-ops.sh status                     check everything"
[ -n "$DESK" ] && say "  KEEPER=0x... ./periphery-ops.sh allow        let a keeper run the desk (it starts closed)"
[ -n "$SPLITTER" ] && say "  ./periphery-ops.sh fee-to-splitter           send the engine's 10% fee to the splitter"
exit 0
