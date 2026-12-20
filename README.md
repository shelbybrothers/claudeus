# Claudeus (claudeus.app)

Flash arbitrage for Robinhood stock tokens on Robinhood Chain: every stock, one price. An independent project with
its own name, coin ($CLAUDEUS), mark, look and contracts.

## Engine

Claudeus's own contracts, live on Robinhood Chain (4663) since 2026-12-18 and verified on Sourcify. Owner, treasury
and desk owner: `0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c` (Foundry keystore `claudeus-deployer`).

| contract | address | block |
|---|---|---|
| `Claudeus` (engine, `contracts/src/Claudeus.sol`) | `0xF7D2E3d8302c3f77F938e19cC11636ffd64d4ef4` | 141,244,919 |
| `ClaudeusRunner` (`contracts/src/ClaudeusPeriphery.sol`) | `0x1c5c4ecdD24D37100459c56ec164909509E9a6C1` | 141,246,085 |
| `ClaudeusDesk` (same file; closed until a keeper is allowed) | `0x12fE4e3a6950eF63E4E4c51Cf58bC1b577F9c4a0` | 141,246,105 |

Records: `contracts/deployments.json`, `contracts/deployments-periphery.json`, `contracts/broadcast/`. Owner commands
(pause, fee, treasury, allow a keeper) are in `contracts/README.md` and `contracts/periphery-ops.sh`; each asks for
the keystore password in your own terminal.

## Kept out of the repo

`.env*`, `.vercel` (the Vercel project is `claudeus`), `node_modules`, `reference/`, keys and secrets. Also kept on the
owner's machine only: `marketing/`, `SPEC.md`, `docs/`, `img/ts/`, `tools/fidelity.mjs` and `tools/brand-deny.json`.
`tools/ship.sh` adds `img/ts/` from the working folder to every deploy, so the site needs a checkout that has it. The launcher
and X tools use `~/.claudeus`. The X bot crons are off (`vercel.json`) and its post queue is empty
(`api/_xqueue.mjs`) until Claudeus has its own accounts.

## Fill these on launch day (`js/config.js`)

| key | now | effect when filled |
|---|---|---|
| `TOKEN.ca`, `TOKEN.buyUrl` | blank | nav `$CLAUDEUS` and `copy ca` go live, the hero CA box shows the address, deck slide 11 and launch by reply open |
| `BRAND.x`, `BRAND.xHandle` | set: x.com/claudeusApp | every X link (nav icon, footer, `[data-xlink]` links in pages); cleared they read SOON and go nowhere |

## Look

Two worlds in one system (`css/base.css`):

- **CRT terminal**: warm void `#0c0a09`, ivory text, orange phosphor glow, scanlines, pixel
  headlines (LisaTerminal), JetBrains Mono, bracket nav `[ app ]`, terminal windows (`.term`), terminal buttons
  (`.tbtn`), tilted orange ribbon (`.ribbon`), scroll rail with the helmet (`<body data-rail>`).
- **Orange OS field**: Cloudflare-style orange `#f38020` field with CSS dot grid, retro OS windows
  with ink title bars on cream bodies, huge Die Grotesk headlines. Clay `#d97757` and amber `#fbad41` grounds.

The old token names are kept as roles (`--pink` is now the orange field, `--magenta` is rust, `--teal` is clay), so
every page followed the swap. The reused dither art in `img/ts/` was recoloured with `tools/recolor-ts.py`.

The mark is an original pixel centurion helmet: `js/mark.js` (rows + inline SVG), and `python3 tools/brand-mark.py`
redraws the SVGs, favicons and app icons from it. `node tools/og.mjs` renders `og.png` from `tools/og.html`.

Claudeus is independent: not affiliated with or endorsed by Anthropic, Cloudflare, Robinhood, Uniswap or Nasdaq
(the footer says so on every page). It uses no Anthropic or Cloudflare logo; the orange is just a colour.

## Run and check

```bash
PORT=6090 node tools/dev.mjs
```

```bash
node tools/verify.mjs http://127.0.0.1:6090
```

Gates: errors, overflow, address, dash, emoji, brand, junk, links, alt, token, meta, contrast and fonts, on every page
in `sitemap.xml` at nine widths from 320 to 1920 px.
