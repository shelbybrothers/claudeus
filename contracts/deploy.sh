#!/usr/bin/env bash
#
# deploy.sh: put the Claudeus engine on Robinhood Chain (4663). The owner runs it in their own terminal:
#
#   cd contracts && ./deploy.sh      keystore claudeus-deployer
#   ./deploy.sh another-keystore                                                         a keystore in ~/.foundry/keystores
#
# In order: refuses if an engine is already recorded, checks the node is the live chain, runs the tests, checks
# js/abi.js and js/engine-code.js are current, unlocks the keystore, checks the deployer's nonce (no pending
# transactions) and balance against forge's estimate, prints the plan, and broadcasts only after you type deploy.
# The broadcast skips forge's own simulation (--skip-simulation) so every gas limit comes from the node: forge does
# not add Nitro's L1 data gas on this chain id and has died with "intrinsic gas too low" before. Then it reads the
# engine back (owner, treasury, fee, immutables, and that its code is byte for byte js/engine-code.js), quotes a real
# route through it, submits the source to Sourcify, writes deployments.json and the GENERATED:DEPLOY block of
# ../js/config.js. Answer anything but "deploy" and nothing is sent.
#
# Optional:
#   KEYSTORE_PATH=/path/file   use a keystore file anywhere instead of a name
#   PASSWORD_FILE=/path/file   read the keystore password from a file (otherwise forge asks)
#   RPC_URL=http://...         talk to this node (it must still pass the live chain check)
#   OWNER=0x.. TREASURY=0x..   default: script/Mainnet.sol (0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c for both)
#   FEE_BPS=1000               the fee in basis points of PROFIT, at most 2000
#   SKIP_VERIFY=1              do not submit source to Sourcify
#   REDEPLOY=1                 deploy even though an engine or an unfinished broadcast is recorded
#   READBACK_ONLY=1            finish a broadcast that went through but was not read back (sends nothing)
#
# Rehearsal on a local anvil fork (nothing reaches Robinhood Chain):
#   LOCAL_BROADCAST=1          RPC_URL defaults to http://127.0.0.1:8671 and must be anvil on chain 4663. The deployer
#                              is the mainnet owner address itself, impersonated on anvil (--unlocked), so the nonce and
#                              balance checks are the real account's. Outputs go to out/rehearsal/ (deployments.json, a
#                              copy of js/config.js, the broadcast record); the project's own files are never written.
#                              Pipe the confirmation in:  echo deploy | LOCAL_BROADCAST=1 ./deploy.sh
#   LOCAL_RESET=1              with LOCAL_BROADCAST=1: forget earlier rehearsals (a new fork does not have their engine)
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# shellcheck source=script/lib/shell.sh
. "$HERE/script/lib/shell.sh"

cd "$HERE"
need_tools forge cast python3 curl node

REAL_CONFIG_JS="$ROOT/js/config.js"
REAL_DEPLOYMENTS_JSON="$HERE/deployments.json"
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  REH="$HERE/out/rehearsal"
  mkdir -p "$REH"
  CONFIG_JS="${CONFIG_JS:-$REH/config.js}"
  DEPLOYMENTS_JSON="${DEPLOYMENTS_JSON:-$REH/deployments.json}"
  export FOUNDRY_BROADCAST="${FOUNDRY_BROADCAST:-$REH/broadcast}"
  for f in CONFIG_JS DEPLOYMENTS_JSON; do
    real="REAL_$f"
    if [ "$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]) == os.path.realpath(sys.argv[2]))' "${!f}" "${!real}")" = "True" ]; then
      die "LOCAL_BROADCAST=1 never writes the project's own $f. Leave it unset (out/rehearsal/ is used)."
    fi
  done
  # the rehearsal rewrites a copy of the real config, so the regex runs on the real file's text. The copy and the
  # records persist between rehearsals (so the refuse-twice guard shows); LOCAL_RESET=1 starts from scratch.
  if [ -n "${LOCAL_RESET:-}" ]; then rm -f "$CONFIG_JS" "$DEPLOYMENTS_JSON" "${DEPLOYMENTS_JSON%.json}.pending.json"; rm -rf "$FOUNDRY_BROADCAST"; fi
  [ -f "$CONFIG_JS" ] || cp "$REAL_CONFIG_JS" "$CONFIG_JS"
else
  CONFIG_JS="${CONFIG_JS:-$REAL_CONFIG_JS}"
  DEPLOYMENTS_JSON="${DEPLOYMENTS_JSON:-$REAL_DEPLOYMENTS_JSON}"
fi
BROADCAST_DIR="${FOUNDRY_BROADCAST:-$HERE/broadcast}"
PENDING_JSON="${DEPLOYMENTS_JSON%.json}.pending.json"
RUN="$BROADCAST_DIR/Deploy.s.sol/4663/run-latest.json"

# ------------------------------------------------------------ already deployed?
LIVE="$(python3 - "$DEPLOYMENTS_JSON" "$CONFIG_JS" <<'PY'
import json, os, re, sys
dep, cfg = sys.argv[1], sys.argv[2]
found = ""
if os.path.exists(cfg):
    block = re.search(r"GENERATED:DEPLOY:BEGIN(.*?)GENERATED:DEPLOY:END", open(cfg).read(), re.S)
    if block:
        m = re.search(r"(?<![A-Za-z])address:\s*'(0x[0-9a-fA-F]{40})'", block.group(1))
        found = m.group(1) if m else ""
if not found and os.path.exists(dep):
    try:
        found = json.load(open(dep)).get("engine") or ""
    except Exception:
        pass
print(found)
PY
)"
if [ -z "${READBACK_ONLY:-}" ] && [ -z "${REDEPLOY:-}" ]; then
  if [ -n "$LIVE" ]; then
    bold "Claudeus already looks deployed: $LIVE"
    say "js/config.js or deployments.json points at it. To deploy a new one anyway: REDEPLOY=1 ./deploy.sh"
    exit 0
  fi
  if [ -f "$PENDING_JSON" ] || [ -f "$RUN" ]; then
    bold "an earlier broadcast started and was never read back"
    [ -f "$PENDING_JSON" ] && say "  marker    $PENDING_JSON"
    [ -f "$RUN" ] && say "  broadcast $RUN"
    say "Check the deployer's transactions on https://robinhoodchain.blockscout.com first. Then either:"
    say "  finish it:     READBACK_ONLY=1 ./deploy.sh   (reads the recorded broadcast back, sends nothing)"
    say "  start over:    REDEPLOY=1 ./deploy.sh        (a second engine; the first stays on chain)"
    exit 1
  fi
fi

# ---------------------------------------------------------------------- node
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  RPC="${RPC_URL:-http://127.0.0.1:8671}"
  require_chain_4663
  is_anvil || die "LOCAL_BROADCAST=1 only rehearses on an anvil node; $RPC is not one. Nothing was sent."
  is_rh_relay "$RPC" && die "LOCAL_BROADCAST=1 refuses a node that answers like the live chain. Nothing was sent."
  warn "rehearsal on the local anvil fork $RPC: outputs go to $HERE/out/rehearsal, nothing reaches Robinhood Chain"
else
  resolve_rpc "$ROOT"
  require_chain_4663
  is_rh_relay "$RPC" || die "$RPC is not the live Robinhood Chain (anvil, a fork, or a node behind block $RH_MIN_HEAD). For a rehearsal use LOCAL_BROADCAST=1."
fi
HEAD="$(head_block "$RPC")"
[ -n "$HEAD" ] || die "$RPC did not answer eth_blockNumber with a block number"
say "chain 4663 through $RPC, head block $HEAD"
say ""

readback() {
  say ""
  bold "reading the engine back with eth_call"
  ENGINE="$(python3 - "$RUN" <<'PY'
import json, sys
run = json.load(open(sys.argv[1]))
for t in run.get("transactions", []):
    if t.get("contractName") == "Claudeus" and t.get("transactionType") == "CREATE":
        print(t.get("contractAddress") or "")
        break
PY
)"
  [[ "$ENGINE" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "no Claudeus creation in $RUN"
  ENGINE="$(cast to-check-sum-address "$ENGINE")"
  TXH="$(python3 -c 'import json, sys; run = json.load(open(sys.argv[1])); print(next((t.get("hash") or "" for t in run.get("transactions", []) if t.get("contractName") == "Claudeus" and t.get("transactionType") == "CREATE"), ""))' "$RUN")"
  BLOCK="$(python3 -c 'import json, sys; run = json.load(open(sys.argv[1])); r = run.get("receipts", []); print(int(str(r[0]["blockNumber"]), 0) if r and r[0].get("blockNumber") else 0)' "$RUN")"
  if [ "$BLOCK" = "0" ] && [ -n "$TXH" ]; then
    BLOCK="$(hex_to_dec "$(rpc_result "$RPC" eth_getTransactionReceipt "[\"$TXH\"]" | python3 -c 'import json, sys; print(json.load(sys.stdin).get("blockNumber", ""))')")"
  fi
  OWNER_RB="$(cast call "$ENGINE" 'owner()(address)' --rpc-url "$RPC")"
  TREASURY_RB="$(cast call "$ENGINE" 'treasury()(address)' --rpc-url "$RPC")"
  FEE_RB="$(cast call "$ENGINE" 'feeBps()(uint16)' --rpc-url "$RPC")"
  USDG_RB="$(cast call "$ENGINE" 'usdg()(address)' --rpc-url "$RPC")"
  WETH_RB="$(cast call "$ENGINE" 'weth()(address)' --rpc-url "$RPC")"
  FACTORY_RB="$(cast call "$ENGINE" 'factory()(address)' --rpc-url "$RPC")"
  CODEHASH_RB="$(cast call "$ENGINE" 'STOCK_CODEHASH()(bytes32)' --rpc-url "$RPC")"
  PAUSED_RB="$(cast call "$ENGINE" 'paused()(bool)' --rpc-url "$RPC")"
  say "  Claudeus     $ENGINE"
  say "  block          $BLOCK"
  say "  owner          $OWNER_RB"
  say "  treasury       $TREASURY_RB"
  say "  feeBps         $FEE_RB"
  say "  usdg / weth    $USDG_RB / $WETH_RB"
  say "  factory        $FACTORY_RB"
  say "  stock codehash $CODEHASH_RB"
  say "  paused         $PAUSED_RB"
  [ "$(printf '%s' "$USDG_RB" | tr 'A-F' 'a-f')" = "0x5fc5360d0400a0fd4f2af552add042d716f1d168" ] || die "usdg() did not read back as USDG"
  [ "$(printf '%s' "$FACTORY_RB" | tr 'A-F' 'a-f')" = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa" ] || die "factory() did not read back as the Uniswap v3 factory"
  [ "$PAUSED_RB" = "false" ] || die "the engine reads as paused"
  # the code on chain must be exactly what the site quotes with before and after deploy
  node --input-type=module -e "
    const { ENGINE_RUNTIME } = await import('file://' + process.argv[1]);
    const r = await fetch(process.argv[2], { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [process.argv[3], 'latest'] }) });
    const code = (await r.json()).result;
    if (code !== ENGINE_RUNTIME) { console.error('  the deployed code differs from js/engine-code.js'); process.exit(1); }
    console.log('  runtime        ' + (code.length - 2) / 2 + ' bytes, identical to js/engine-code.js');
  " "$ROOT/js/engine-code.js" "$RPC" "$ENGINE" || die "the deployed runtime is not js/engine-code.js: run node tools/abi.mjs and ship the site"
  # a real quote through the live engine: NVDA USDG 0.05% -> NVDA USDG 0.30%, 100 USDG
  QUOTE="$(cast call "$ENGINE" 'quote(address[],address,uint256)(uint256,uint256)' \
    '[0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3,0xB944cec30Bd4175855215D767ADC81F39e5f7E2B]' \
    0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 100000000 --rpc-url "$RPC" 2>&1 | tr '\n' ' ')" || true
  say "  quote 100 USDG NVDA 0.05% -> 0.30%: $QUOTE"
  printf '%s' "$QUOTE" | grep -qE '^100000000 ' || warn "  the sample quote did not come back as expected; check it by hand"

  python3 - "$DEPLOYMENTS_JSON" "$ENGINE" "$BLOCK" "$TXH" "$OWNER_RB" "$TREASURY_RB" "$FEE_RB" "$CODEHASH_RB" "${LOCAL_BROADCAST:+anvil fork $RPC}" <<'PY'
import datetime, json, sys
path, engine, block, txh, owner, treasury, fee, codehash, where = sys.argv[1:10]
out = {
    "chainId": 4663,
    "engine": engine,
    "block": int(block),
    "tx": txh,
    "owner": owner,
    "treasury": treasury,
    "feeBps": int(fee),
    "stockCodehash": codehash,
    "deployedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
if where:
    out["rehearsal"] = where
json.dump(out, open(path, "w"), indent=2)
print("  wrote", path)
PY
  python3 - "$CONFIG_JS" "$ENGINE" "$BLOCK" <<'PY'
import re, sys
path, engine, block = sys.argv[1:4]
src = open(path).read()
m = re.search(r"// GENERATED:DEPLOY:BEGIN[\s\S]*?// GENERATED:DEPLOY:END", src)
if not m:
    sys.exit("GENERATED:DEPLOY markers not found in " + path)
pv = re.search(r"previewAddress:\s*'(0x[0-9a-fA-F]{40})'", m.group(0))
preview = pv.group(1) if pv else "0x00000000000000000000000000000000a4b15700"
new = (f"// GENERATED:DEPLOY:BEGIN\nexport const ENGINE = Object.freeze({{ address: '{engine}', block: {int(block)}, "
       f"previewAddress: '{preview}' }});\n// GENERATED:DEPLOY:END")
open(path, "w").write(src[: m.start()] + new + src[m.end():])
print("  wrote the DEPLOY block in", path)
PY
  node --input-type=module -e "
    const m = await import('file://' + process.argv[1]);
    if (m.ENGINE.address !== process.argv[2] || !(m.ENGINE.block > 0) || !m.ENGINE.previewAddress) process.exit(1);
    console.log('  config imports cleanly: ENGINE.address', m.ENGINE.address, 'block', m.ENGINE.block);
  " "$CONFIG_JS" "$ENGINE" || die "$CONFIG_JS did not import with the new DEPLOY block"
  rm -f "$PENDING_JSON"

  if [ -n "${LOCAL_BROADCAST:-}" ]; then
    warn "rehearsal: no Sourcify submission"
  elif [ -z "${SKIP_VERIFY:-}" ]; then
    say ""
    bold "submitting source to Sourcify"
    VLOG="${TMPDIR:-/tmp}/claudeus-verify.log"
    EXTRA=()
    [ -n "$TXH" ] && EXTRA=(--creation-transaction-hash "$TXH")
    if forge verify-contract "$ENGINE" src/Claudeus.sol:Claudeus --chain 4663 --verifier sourcify "${EXTRA[@]}" >"$VLOG" 2>&1; then
      ok "  verified  Claudeus  $ENGINE"
    else
      warn "  not yet   Claudeus  $ENGINE  (details in $VLOG; retry: forge verify-contract $ENGINE src/Claudeus.sol:Claudeus --chain 4663 --verifier sourcify)"
    fi
  else
    warn "SKIP_VERIFY is set: no source was submitted"
  fi
}

if [ -n "${READBACK_ONLY:-}" ]; then
  [ -f "$RUN" ] || die "READBACK_ONLY=1 needs a broadcast record at $RUN"
  readback
  bold "read back and recorded. Claudeus $ENGINE"
  exit 0
fi

# --------------------------------------------------------------------- tests
bold "running the contract tests before anything is signed"
if ! forge test >/dev/null 2>&1; then
  forge test || true
  die "tests failed. Nothing was sent."
fi
ok "  all tests pass"
node "$ROOT/tools/abi.mjs" --check >/dev/null || die "js/abi.js or js/engine-code.js is stale: run  cd \"$ROOT\" && node tools/abi.mjs  first. Nothing was sent."
ok "  js/abi.js and js/engine-code.js match this build"
say ""

# ----------------------------------------------------------------------- key
MAINNET_OWNER="$(sed -n 's/.*constant OWNER = \(0x[0-9a-fA-F]\{40\}\);.*/\1/p' script/Mainnet.sol)"
MAINNET_TREASURY="$(sed -n 's/.*constant TREASURY = \(0x[0-9a-fA-F]\{40\}\);.*/\1/p' script/Mainnet.sol)"
MAINNET_FEE="$(sed -n 's/.*constant FEE_BPS = \([0-9]\{1,4\}\);.*/\1/p' script/Mainnet.sol)"
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  # the rehearsal signs as the real owner address, impersonated on anvil
  SIGNER="$MAINNET_OWNER"
  SIGNER_ARGS=(--unlocked)
  cast rpc anvil_impersonateAccount "$SIGNER" --rpc-url "$RPC" >/dev/null
  if [ "$(python3 -c 'import sys; print(1 if int(sys.argv[1]) < 10**17 else 0)' "$(cast balance "$SIGNER" --rpc-url "$RPC")")" = "1" ]; then
    cast rpc anvil_setBalance "$SIGNER" 0xDE0B6B3A7640000 --rpc-url "$RPC" >/dev/null # 1 ETH, fork only
  fi
else
  resolve_signer "${1:-claudeus-deployer}"
fi
DEPLOYER="$SIGNER"
OWNER="${OWNER:-$MAINNET_OWNER}"
TREASURY="${TREASURY:-$MAINNET_TREASURY}"
FEE_BPS="${FEE_BPS:-$MAINNET_FEE}"
for v in OWNER TREASURY; do
  [[ "${!v}" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "$v is not an address: ${!v}"
done
[[ "$FEE_BPS" =~ ^[0-9]{1,4}$ ]] && [ "$FEE_BPS" -le 2000 ] || die "FEE_BPS must be 0 to 2000, not '$FEE_BPS'"
export OWNER TREASURY FEE_BPS

# --------------------------------------------------------------------- nonce
NONCE="$(cast nonce "$DEPLOYER" --rpc-url "$RPC")"
PENDING_NONCE="$(hex_to_dec "$(rpc_result "$RPC" eth_getTransactionCount "[\"$DEPLOYER\",\"pending\"]")")"
is_uint "$NONCE" || die "the node answered the nonce with something that is not a number"
[ -z "$PENDING_NONCE" ] || [ "$PENDING_NONCE" = "$NONCE" ] ||
  die "the deployer has pending transactions (nonce $NONCE, pending $PENDING_NONCE). Let them land first. Nothing was sent."

# ---------------------------------------------------------------------- plan
bold "the plan"
say "  deployer    $DEPLOYER  (nonce $NONCE)"
say "  owner       $OWNER"
say "  treasury    $TREASURY"
say "  fee         $FEE_BPS bps of each cycle's PROFIT (cap 2000); the caller keeps the rest"
say "  contract    Claudeus (Uniswap v3 factory, USDG, WETH and the Robinhood Token code hash baked in)"
[ "$(printf '%s' "$OWNER" | tr 'A-F' 'a-f')" = "$(printf '%s' "$DEPLOYER" | tr 'A-F' 'a-f')" ] ||
  warn "  the owner is not the deployer: the owner gets every power from the first block (no accept step needed)"
say ""

# ------------------------------------------------------------------ simulate
bold "simulating against the chain (nothing is sent)"
SIM="$(forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --sender "$DEPLOYER" 2>&1)" || {
  printf '%s\n' "$SIM" | tail -40
  die "the simulation failed. Nothing was sent."
}
printf '%s\n' "$SIM" | script_logs
printf '%s\n' "$SIM" | grep -E 'Estimated (gas price|total gas used|amount required)' || true
say ""

NEED_ETH="$(printf '%s\n' "$SIM" | sed -n 's/.*Estimated amount required: *\([0-9][0-9]*\(\.[0-9][0-9]*\)\{0,1\}\) *ETH.*/\1/p' | tail -1)"
BAL="$(cast balance "$DEPLOYER" --rpc-url "$RPC")"
is_uint "$BAL" || die "the node answered the balance with something that is not a number"
say "balance     $(cast to-unit "$BAL" ether) ETH"
if [ -n "$NEED_ETH" ]; then
  NEED="$(cast to-wei "$NEED_ETH" ether)"
  is_uint "$NEED" || die "could not read forge's estimate as a number"
  say "estimate    $NEED_ETH ETH (forge's figure; the node may ask for a little more L1 data gas)"
  if [ "$(python3 -c 'import sys; print(1 if int(sys.argv[1]) < int(sys.argv[2]) * 2 else 0)' "$BAL" "$NEED")" = "1" ]; then
    die "the deployer should hold at least twice the estimate. Top it up or pick another keystore. Nothing was sent."
  fi
  ok "            the balance covers it"
else
  warn "could not read forge's estimate above; compare it with the balance yourself before continuing"
fi
say ""

# ----------------------------------------------------------------- broadcast
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  bold "that was a simulation. This is a REHEARSAL: the broadcast goes to the anvil fork only."
else
  bold "that was a simulation. Broadcasting to Robinhood Chain is irreversible."
fi
CONFIRM=""
read -r -p "type 'deploy' to send it: " CONFIRM || true
[ "$CONFIRM" = "deploy" ] || { say "nothing was sent."; exit 0; }
say ""

python3 - "$PENDING_JSON" "$DEPLOYER" "$RPC" "$RUN" "$NONCE" <<'PY'
import datetime, json, sys
path, deployer, rpc, run, nonce = sys.argv[1:6]
json.dump({
    "status": "broadcast started, not read back",
    "deployer": deployer,
    "nonceBefore": int(nonce),
    "rpc": rpc,
    "broadcastRecord": run,
    "startedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}, open(path, "w"), indent=2)
PY

forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" "${SIGNER_ARGS[@]}" --sender "$DEPLOYER" \
  --broadcast --skip-simulation --slow --retries 30 --delay 5 || {
  warn "the broadcast stopped part way. Read the output above; $PENDING_JSON marks the unfinished run."
  warn "check the deployer's nonce first: cast nonce $DEPLOYER --rpc-url $RPC"
  warn "if it moved, record the result:  READBACK_ONLY=1 ./deploy.sh"
  exit 1
}

NONCE_AFTER="$(cast nonce "$DEPLOYER" --rpc-url "$RPC")"
if [ "$NONCE_AFTER" = "$((NONCE + 1))" ]; then
  ok "deployer nonce $NONCE -> $NONCE_AFTER: exactly one transaction"
else
  warn "deployer nonce $NONCE -> $NONCE_AFTER: expected exactly one transaction; check the explorer"
fi

[ -f "$RUN" ] || die "no broadcast record at $RUN; read the address from the output above"
readback

say ""
if [ -n "${LOCAL_BROADCAST:-}" ]; then
  bold "REHEARSAL passed on $RPC. Claudeus $ENGINE (fork only). Robinhood Chain was not touched."
  say "  outputs: $DEPLOYMENTS_JSON, $CONFIG_JS"
  exit 0
fi
bold "Claudeus is live. Engine $ENGINE"
say ""
say "next:"
say "  1. ship the site with the new js/config.js:"
say "       cd \"$ROOT\" && git add -A && git commit -m 'Launch: Claudeus engine live' && bash tools/ship.sh"
say "  2. the app now quotes against the live engine and the Run button turns on; check https://claudeus.app/app"
