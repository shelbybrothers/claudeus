#!/usr/bin/env bash
#
# periphery-ops.sh: the follow-up steps after ./deploy-periphery.sh, run from your own terminal.
# Reads the addresses from deployments-periphery.json, reaches the chain through the same DNS-safe relay as the
# deploy, and asks before sending anything.
#
#   ./periphery-ops.sh status                    everything at a glance, sends nothing
#   KEEPER=0x... ./periphery-ops.sh allow        let that keeper run the desk
#   KEEPER=0x... ./periphery-ops.sh disallow     stop that keeper
#   ./periphery-ops.sh open | close              open the desk to anyone, or back to allowed keepers only
#   ./periphery-ops.sh pause | unpause           stop or resume desk runs
#   ./periphery-ops.sh fee-to-splitter           point the ENGINE's treasury at the FeeSplitter (the 10% fee)
#   ./periphery-ops.sh fee-to-owner              point it back at the owner address
#   ./periphery-ops.sh claim-weth | claim-usdg   withdraw what the desk owes you
#   ./periphery-ops.sh split-weth | split-usdg   pay every splitter payee their share
#
# Optional: KEYSTORE=name (default claudeus-deployer), RPC_URL=http://... to use your own node.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# shellcheck source=script/lib/shell.sh
. "$HERE/script/lib/shell.sh"
cd "$HERE"
need_tools cast python3

JSON="$HERE/deployments-periphery.json"
[ -f "$JSON" ] || die "no deployments-periphery.json yet: run ./deploy-periphery.sh first"
field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2]) or "")' "$JSON" "$1"; }
ENGINE="$(field engine)"
RUNNER="$(field runner)"
DESK="$(field desk)"
SPLITTER="$(field splitter)"
OWNER_ADDR="0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c"
USDG="0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"
WETH="0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73"
KEYSTORE="${KEYSTORE:-claudeus-deployer}"

resolve_rpc "$ROOT"
require_chain_4663

call() { cast call "$@" --rpc-url "$RPC"; }
fmt() { cast to-unit "$1" "$2" 2>/dev/null || printf '%s' "$1"; }

send() {
  local target="$1" sig="$2"; shift 2
  bold "about to send: $sig on $target $*"
  local answer=""
  read -r -p "type 'yes' to send it: " answer || true
  [ "$answer" = "yes" ] || { say "nothing was sent."; exit 0; }
  cast send "$target" "$sig" "$@" --rpc-url "$RPC" --account "$KEYSTORE"
  ok "sent."
}

need() { [ -n "$1" ] || die "$2 is not in deployments-periphery.json: it was not deployed"; }

case "${1:-status}" in
  status)
    bold "engine  $ENGINE"
    say "  treasury  $(call "$ENGINE" 'treasury()(address)')"
    say "  feeBps    $(call "$ENGINE" 'feeBps()(uint16)')   paused $(call "$ENGINE" 'paused()(bool)')"
    [ -n "$RUNNER" ] && { bold "runner  $RUNNER"; say "  engine()  $(call "$RUNNER" 'engine()(address)')"; }
    if [ -n "$DESK" ]; then
      bold "desk    $DESK"
      say "  owner     $(call "$DESK" 'owner()(address)')"
      say "  bounty    $(call "$DESK" 'bountyBps()(uint16)') bps   open $(call "$DESK" 'open()(bool)')   paused $(call "$DESK" 'paused()(bool)')"
      say "  owed to you   WETH $(fmt "$(call "$DESK" 'claimable(address,address)(uint256)' "$WETH" "$OWNER_ADDR" | awk '{print $1}')" ether)   USDG $(fmt "$(call "$DESK" 'claimable(address,address)(uint256)' "$USDG" "$OWNER_ADDR" | awk '{print $1}')" 6)"
      [ -n "${KEEPER:-}" ] && say "  keeper $KEEPER allowed: $(call "$DESK" 'runner(address)(bool)' "$KEEPER")"
    fi
    if [ -n "$SPLITTER" ]; then
      bold "splitter $SPLITTER"
      for p in $(call "$SPLITTER" 'payees()(address[])' | tr -d '[],'); do
        say "  $p  share $(call "$SPLITTER" 'shares(address)(uint256)' "$p" | awk '{print $1}')  due WETH $(fmt "$(call "$SPLITTER" 'releasable(address,address)(uint256)' "$WETH" "$p" | awk '{print $1}')" ether)  USDG $(fmt "$(call "$SPLITTER" 'releasable(address,address)(uint256)' "$USDG" "$p" | awk '{print $1}')" 6)"
      done
    fi
    ;;
  allow)    need "$DESK" desk; [ -n "${KEEPER:-}" ] || die "set KEEPER=0x... first"; send "$DESK" 'setRunner(address,bool)' "$KEEPER" true ;;
  disallow) need "$DESK" desk; [ -n "${KEEPER:-}" ] || die "set KEEPER=0x... first"; send "$DESK" 'setRunner(address,bool)' "$KEEPER" false ;;
  open)     need "$DESK" desk; send "$DESK" 'setOpen(bool)' true ;;
  close)    need "$DESK" desk; send "$DESK" 'setOpen(bool)' false ;;
  pause)    need "$DESK" desk; send "$DESK" 'setPaused(bool)' true ;;
  unpause)  need "$DESK" desk; send "$DESK" 'setPaused(bool)' false ;;
  fee-to-splitter) need "$SPLITTER" splitter; send "$ENGINE" 'setTreasury(address)' "$SPLITTER" ;;
  fee-to-owner)    send "$ENGINE" 'setTreasury(address)' "$OWNER_ADDR" ;;
  claim-weth) need "$DESK" desk; send "$DESK" 'claim(address)' "$WETH" ;;
  claim-usdg) need "$DESK" desk; send "$DESK" 'claim(address)' "$USDG" ;;
  split-weth) need "$SPLITTER" splitter; send "$SPLITTER" 'releaseAll(address)' "$WETH" ;;
  split-usdg) need "$SPLITTER" splitter; send "$SPLITTER" 'releaseAll(address)' "$USDG" ;;
  *) die "unknown step '${1}'. See the top of this file for the list." ;;
esac
