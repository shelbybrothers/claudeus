# Claudeus engine

`src/Claudeus.sol` is the whole protocol: one contract, no proxy, no upgrade path. It closes price gaps between
the Uniswap v3 pools that trade the same Robinhood stock token on Robinhood Chain (4663), in one transaction, with
no capital from the caller.

## What it does

A **cycle** is 2 to 4 distinct Uniswap v3 pools that starts and ends in USDG or WETH, for example
`USDG -> NVDA (NVDA/USDG 0.05%) -> USDG (NVDA/USDG 0.30%)`, or across quotes
`USDG -> NVDA (NVDA/USDG 0.05%) -> WETH (NVDA/WETH 0.05%) -> USDG (WETH/USDG 0.01%)`.

`arb(pools, start, amountIn, minProfit, to, deadline)`:

1. checks the route: 2 to 4 pools, no pool twice, `start` is USDG or WETH, every pool is canonical
   (`factory.getPool(token0, token1, fee) == pool`), each pool trades the token the previous hop delivered, every
   token is USDG, WETH or a contract whose runtime code hash is the Robinhood stock token proxy
   (`STOCK_CODEHASH`, or a hash the owner allowed), and the path ends in `start`;
2. flash-swaps `amountIn` of `start` into the first pool. The pool sends its output first and asks to be paid in
   `uniswapV3SwapCallback`;
3. inside that callback runs the other hops (each hop pays its own pool from what the previous hop delivered), ends
   holding `amountOut` of `start`, requires `amountOut > owed` (what the first pool really took), and repays it;
4. splits `profit = amountOut - owed`: `fee = profit * feeBps / 10000` to the treasury, the rest to `to`, and
   requires the rest to be at least `minProfit`. Emits `Arb`.

A cycle that does not pay reverts: the caller's worst case is the gas of a failed transaction. The engine holds
nothing between transactions. The protocol fee is 10% of the profit (`feeBps = 1000`), never of the size, and can
never be set above 20% (`MAX_FEE_BPS = 2000`).

`quote(pools, start, amountIn)` runs the same cycle against live state and reverts it from inside the first pool's
callback with `Quoted(amountInUsed, amountOut)`, before the first pool is paid, so an unprofitable cycle quotes too
(`amountOut <= amountInUsed`). Call it with `eth_call`. `quoteMany(routes, starts, amounts)` quotes many entries in one
call and returns `ok = false` for any entry that cannot be quoted. Each `quoteMany` entry may burn at most 10M gas (a
size far beyond a pool's liquidity walks the whole tick bitmap), so one bad size cannot starve the others; a single
`quote` has no cap. Quotes keep working while the engine is paused.
Because `factory`, `usdg`, `weth` and `STOCK_CODEHASH` are immutables, the runtime code in `js/engine-code.js` quotes
correctly under an `eth_call` state override with empty storage: the site quotes that way before the engine exists.

### Interface

```
arb(address[] pools, address start, uint256 amountIn, uint256 minProfit, address to, uint256 deadline) returns (uint256 profit, uint256 fee)
quote(address[] pools, address start, uint256 amountIn) returns (uint256 amountInUsed, uint256 amountOut)
quoteMany(address[][] routes, address[] starts, uint256[] amounts) returns (uint256[] amountInUsed, uint256[] amountOut, bool[] ok)
path(address[] pools, address start) view returns (address[] tokens)
uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)

views  factory() usdg() weth() STOCK_CODEHASH() owner() pendingOwner() treasury() feeBps() paused()
       stockCode(bytes32) MAX_FEE_BPS() (2000) MAX_HOPS() (4)
owner  setFee(uint16) setTreasury(address) setPaused(bool) setStockCode(bytes32,bool)
       rescue(address token, address to, uint256 amount) transferOwnership(address) acceptOwnership()
       renounceOwnership() always reverts
event  Arb(address indexed caller, address indexed to, address indexed start, address[] pools,
           uint256 amountIn, uint256 amountOut, uint256 profit, uint256 fee)
```

The full human-readable ABI, errors included, is `js/abi.js` (generated). Amounts are in the start token's units:
USDG has 6 decimals, WETH 18. `minProfit` is what `to` must RECEIVE, after the protocol fee.

### Security model

- **Nothing to steal.** The engine never holds tokens between transactions and never grants an allowance. It pays a
  pool only the exact amount that pool reports as owed, from inside that pool's own callback.
- **Callbacks are authenticated** with transient storage: before every `swap` the engine records the one pool it
  expects to call back; the callback checks `msg.sender` against it and clears it. A callback from any other
  address, or when no cycle is running, reverts. The first pool's callback also checks the hash of the route data it
  was armed with, and `arb` checks afterwards that every callback it armed was consumed.
- **Reentrancy:** `arb`, `quote` and `quoteMany` share one transient lock; `rescue` refuses to run inside a cycle.
- **Partial fills:** the first pool may fill partially (the cycle then runs on the real deltas and the event reports
  the input really used). A later hop that does not take its full input reverts (`PartialFill`), so nothing is ever
  left behind in the engine.
- **Transfers** go through an assembly helper that accepts tokens returning nothing and rejects tokens returning
  `false` or having no code.
- **Owner powers** (the keystore `claudeus-deployer` at `0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c`): pause `arb`,
  set the fee up to 20% of profit, move the treasury, allow another token code hash, rescue tokens sent to the engine by
  mistake, and hand ownership over in two steps. The owner cannot touch a caller's funds (the engine never holds any)
  and cannot upgrade the code. `renounceOwnership` always reverts so the engine can always be paused.

Known limits, stated plainly:

- Profit is not guaranteed. A quote is exact for the state it ran on; another bot can close the gap first. Then the
  cycle reverts (`Unprofitable` or `MinProfit`) and the caller pays only gas.
- The code hash check proves a token runs Robinhood's stock token proxy code, not who deployed it: anyone can deploy
  another copy of that proxy. That cannot hurt the engine (it holds nothing), but a route through such a lookalike is
  the caller's own choice. The site only builds routes from the stock list in `js/config.js`.
- Sizes beyond a pool's liquidity walk the tick bitmap to the extreme price limit and cost a lot of gas to quote. The
  site caps quote sizes by pool depth.

## Files

| file | what |
|---|---|
| `src/Claudeus.sol` | the engine |
| `test/Claudeus.t.sol` | unit and fuzz tests: every revert path, fee math, quotes, reentrancy, odd tokens, owner |
| `test/Invariant.t.sol` | invariants: engine holds nothing, payouts match the reported split, arb realises the quote |
| `test/mocks/*` | mock tokens (plain, other code hash, no-bool, returns-false, reentrant) and a mock v3 pool + factory |
| `script/Mainnet.sol` | the mainnet constructor arguments (checked against `js/config.js` by `tools/abi.mjs`) |
| `script/Deploy.s.sol` | the deploy, run by `deploy.sh` |
| `script/Runtime.s.sol` | deploys in forge's own EVM to produce the runtime code for `js/engine-code.js` |
| `script/fork-e2e.sh`, `script/fork-e2e.mjs` | end to end against real pools on an anvil fork of Robinhood Chain |
| `deploy.sh` | the owner's deploy script |
| `gas.json` | gas used by `arb` per hop count, measured on the fork |
| `deployments.json` | written by `deploy.sh` after a real deploy |

## Build and test

```
cd contracts
forge build
forge test
node tools/abi.mjs
node tools/abi.mjs --check
cd contracts && ./script/fork-e2e.sh
```

- `forge test`: 58 tests (54 unit and fuzz tests, 4 invariants; fuzz runs 512, invariant runs 128 x depth 64).
- `node tools/abi.mjs` regenerates `js/abi.js` and `js/engine-code.js` from the build; `--check` fails if either is
  stale. Run it after every change to `src/`: even a comment changes the runtime's metadata hash.
- `./script/fork-e2e.sh` starts its own forwarder and an anvil fork on port 8671 (`ANVIL_PORT=` for another), deploys
  the engine with the mainnet arguments, checks its code equals `js/engine-code.js`, then for a same-quote USDG route,
  a same-quote WETH route, a cross-quote 3-hop route through the WETH/USDG 0.01% pool and a 4-hop route: pushes a real
  pool out of line with a big swap, finds the best size with the engine's own quotes, runs `arb` from a fresh EOA that
  holds no tokens, and checks profit to `to`, fee to the treasury, exactly the quoted amounts, engine balance zero and
  pools converged. It also runs `tools/keeper.mjs --send` from a fresh key. It writes `gas.json`. Nothing is sent to
  Robinhood Chain: anvil only reads mainnet state.

Gas used by `arb` on the fork (`gas.json`, L2 execution gas; the live node adds a small L1 data component):

| hops | gas |
|---|---|
| 2 | about 320,000 to 385,000 |
| 3 | about 525,000 to 605,000 |
| 4 | about 600,000 |

## Deploy (owner)

The owner runs this in their own terminal. It uses the keystore account `claudeus-deployer` and asks for its password.

```
cd contracts && ./deploy.sh
```

In order it: refuses if an engine is already recorded (`REDEPLOY=1` overrides); finds the Robinhood Chain relay on
`127.0.0.1:8670` or starts its own `tools/rpc-local.mjs` (this machine's DNS for the RPC host is hijacked); checks chain
id 4663 and that the node is the live chain, not a fork; runs `forge test`; checks `js/abi.js` and `js/engine-code.js`
match the build; unlocks the keystore; checks the deployer has no pending transactions; simulates, and checks the
balance covers twice forge's estimate; prints the plan; broadcasts only after you type `deploy`, with
`forge script --broadcast --skip-simulation --slow` (forge does not add Nitro's L1 gas on this chain, the node's own
estimate does); checks the nonce moved by exactly one; reads the engine back (owner, treasury, fee, immutables, and
that its code is byte for byte `js/engine-code.js`); quotes a real NVDA route through it; submits the source to
Sourcify; writes `deployments.json` and the `GENERATED:DEPLOY` block of `js/config.js`.

The defaults are the spec's: owner = treasury = `0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c`, fee 1000 (10% of profit).

After it finishes, ship the site so the app switches from preview to live:

```
git add js/config.js contracts/deployments.json contracts/broadcast && git commit -m "Launch: Claudeus engine live" && bash tools/ship.sh
```

If a broadcast stopped part way, check the deployer's nonce first, then record it without sending anything:

```
cd contracts && cast nonce 0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c --rpc-url http://127.0.0.1:8670
READBACK_ONLY=1 ./deploy.sh
```

### Rehearsal on a local fork

The same script against an anvil fork, deploying from the owner's own address impersonated on anvil. Its outputs go to
`out/rehearsal/` (a copy of `js/config.js`, `deployments.json`, the broadcast record); the project's files are never
written and nothing reaches Robinhood Chain.

```
node tools/rpc-local.mjs &
anvil --fork-url http://127.0.0.1:8670 --chain-id 4663 --port 8671 &
cd contracts && echo deploy | LOCAL_BROADCAST=1 LOCAL_RESET=1 ./deploy.sh
cast nonce 0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c --rpc-url http://127.0.0.1:8671
```

A second `echo deploy | LOCAL_BROADCAST=1 ./deploy.sh` refuses (already deployed), which is the guard the real run
has. The public node prunes old state within minutes; if anvil crashes with "historical state is not available",
start a fresh fork and run again.

## Owner runbook

Every command below talks to the chain through the local forwarder and signs with the `claudeus-deployer` keystore
(cast asks for the password). Start with these three lines in the terminal you will use:

```
node tools/rpc-local.mjs &
cd contracts
ENGINE=$(python3 -c 'import json; print(json.load(open("deployments.json"))["engine"])'); RPC=http://127.0.0.1:8670; echo $ENGINE
```

Read the current settings:

```
cast call $ENGINE 'owner()(address)' --rpc-url $RPC
cast call $ENGINE 'treasury()(address)' --rpc-url $RPC
cast call $ENGINE 'feeBps()(uint16)' --rpc-url $RPC
cast call $ENGINE 'paused()(bool)' --rpc-url $RPC
```

Set the fee (basis points of each cycle's profit; 1000 is 10%, the cap is 2000). This sets 5%:

```
cast send $ENGINE 'setFee(uint16)' 500 --account claudeus-deployer --rpc-url $RPC
```

Pause cycles in an emergency (quotes keep working), and resume:

```
cast send $ENGINE 'setPaused(bool)' true --account claudeus-deployer --rpc-url $RPC
cast send $ENGINE 'setPaused(bool)' false --account claudeus-deployer --rpc-url $RPC
```

Move the treasury (set `NEW_TREASURY` to the new address first; it may not be zero or the engine):

```
NEW_TREASURY=0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c
cast send $ENGINE 'setTreasury(address)' $NEW_TREASURY --account claudeus-deployer --rpc-url $RPC
```

Allow another token code hash (only if Robinhood ships stock tokens with new proxy code; `STOCK_CODEHASH` itself is
built in and always allowed). This reads the hash from a token address, here NVDA:

```
NEW_HASH=$(cast codehash 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC --rpc-url $RPC); echo $NEW_HASH
cast call $ENGINE 'stockCode(bytes32)(bool)' $NEW_HASH --rpc-url $RPC
cast send $ENGINE 'setStockCode(bytes32,bool)' $NEW_HASH true --account claudeus-deployer --rpc-url $RPC
```

Rescue tokens someone sent to the engine by mistake (this sends 1 USDG, 1000000 raw units, to the owner address;
check the balance first):

```
cast call 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 'balanceOf(address)(uint256)' $ENGINE --rpc-url $RPC
cast send $ENGINE 'rescue(address,address,uint256)' 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c 1000000 --account claudeus-deployer --rpc-url $RPC
```

Hand ownership to another address in two steps (nothing changes until the new owner accepts; sending
`transferOwnership` again with `0x0000000000000000000000000000000000000000` cancels). Set `NEW_OWNER` first; the second
command is signed by the new owner's own keystore, here called `new-owner`:

```
NEW_OWNER=0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c
cast send $ENGINE 'transferOwnership(address)' $NEW_OWNER --account claudeus-deployer --rpc-url $RPC
cast send $ENGINE 'acceptOwnership()' --account new-owner --rpc-url $RPC
```

## Keeper

`tools/keeper.mjs` scans every stock's routes, sizes each profitable one with the engine's own quotes, and prints them
with the caller's 90% and a gas estimate from `gas.json`. It is dry by default. With `--send` and a key in
`KEEPER_KEY` it requotes the best cycle and sends `arb` if the net profit after gas clears `--min-usd`. The account needs
only a little ETH for gas: a cycle borrows everything else. Before the engine is deployed it quotes on the compiled
runtime through a state override and `--send` refuses.

```
node tools/rpc-local.mjs &
node tools/keeper.mjs
node tools/keeper.mjs --symbols NVDA,SPY,GLD --top 5
node tools/keeper.mjs --loop 15
node tools/keeper.mjs --json
KEEPER_KEY=$(cat contracts/.keeper.key) node tools/keeper.mjs --send --min-usd 1 --guard 50
KEEPER_KEY=$(cat contracts/.keeper.key) node tools/keeper.mjs --send --loop 10
```

`contracts/.keeper.key` is git-ignored; put a dedicated hot key there (never the owner's). Options: `--rpc URL`,
`--min-usd N` (default 0.50), `--guard P` (minProfit is P% of the quoted amount you receive, default 50), `--to ADDRESS`
(default the key's address), `--top N`, `--own-reads` (skip `js/chain.js` and quote each route over a small size grid),
`--engine ADDRESS` (only with a loopback `--rpc`, for a local fork). `node tools/keeper.mjs --help` prints the full list.

## Periphery (src/ClaudeusPeriphery.sol)

Three small contracts that sit around the deployed engine and never replace it. None of them can move a caller's
funds, and the engine still validates every route and reverts any cycle that does not pay.

- **ClaudeusRunner** `runFirstProfitable(routes, starts, amounts, minProfits, to, deadline, gasPerCandidate)`: tries up
  to 16 candidate cycles best first and keeps the first that pays. Each attempt runs under its own gas cap, so a
  candidate whose first pool fills partially costs at most that cap and the loop moves on. Reverts
  `NoneProfitable(tried, outOfGas)` when nothing pays; a high `outOfGas` means raise the cap. Holds nothing.
- **ClaudeusDesk** `run(pools, start, amountIn, minProfit, deadline)`: runs a cycle with the desk as recipient, books a
  bounty (default 20%, cap 50%) for whoever ran it and the rest for the owner, both withdrawn with `claim(token)`.
  Starts closed. It is for keepers you run or pay: the engine is permissionless, so an outside keeper can always
  call it directly for 90% of the profit, more than any bounty here.
- **FeeSplitter**: fixed payees and shares, pull-only per-token accounting. Point the engine's treasury at it and
  the 10% protocol fee is split on chain. `release(token, payee)` always works for each payee on its own.

Deploy and operate from `contracts/`:

```
./deploy-periphery.sh                                           runner + desk (keystore claudeus-deployer)
SPLIT_PAYEES=0xA,0xB SPLIT_SHARES=70,30 ./deploy-periphery.sh   also a splitter
./periphery-ops.sh status                                       everything at a glance
KEEPER=0x... ./periphery-ops.sh allow                           let a keeper run the desk
./periphery-ops.sh fee-to-splitter                              send the engine fee to the splitter
```

Tests: `test/Periphery.t.sol` (22, offline, including one per confirmed review finding) and
`test/PeripheryFork.t.sol`, the whole use case on a mainnet fork against the live engine and the real NVDA pools:
`FORK_URL=http://127.0.0.1:8679 forge test --match-path test/PeripheryFork.t.sol -vv` (start a relay first with
`PORT=8679 RPC_PACE_MS=10 RPC_CONCURRENCY=12 node ../tools/rpc-local.mjs`).
