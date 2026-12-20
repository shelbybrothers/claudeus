/*
 * CLAUDEUS shared configuration (js/config.js).
 *
 * A plain ES module with no DOM access at import time, so browser pages, the Node API routes
 * (api/*.js) and the tools import the same file. Addresses are EIP-55 checksummed.
 *
 * Two regions are generated and never edited by hand:
 *   GENERATED:POOLS    by tools/scan-pools.mjs: every Robinhood stock token with two or more live
 *                      Uniswap v3 pools (the arbitrage universe). A snapshot; pages read live state.
 *   GENERATED:DEPLOY   by contracts/deploy.sh: the Claudeus engine address and its deploy block
 */

export const CHAIN = Object.freeze({
  id: 4663,
  hex: '0x1237',
  name: 'Robinhood Chain',
  rpc: 'https://rpc.mainnet.chain.robinhood.com', // public node, no CORS: browsers use rpcProxy
  rpcProxy: '/api/rpc',
  explorer: 'https://robinhoodchain.blockscout.com',
  nativeCurrency: Object.freeze({ name: 'Ether', symbol: 'ETH', decimals: 18 }),
  maxBatch: 5, // the node refuses bigger JSON-RPC batches
  logsChunk: 10_000_000, // eth_getLogs block span per request
});

export const BRAND = Object.freeze({
  name: 'Claudeus',
  domain: 'claudeus.app',
  url: 'https://claudeus.app',
  // The X account. Cleared, every X link renders as "X · soon" (js/shell.js, [data-xlink]) and goes nowhere.
  // Both are needed: x for every link, xHandle for the @ mentions (launch page, security contact).
  x: 'https://x.com/claudeusApp',
  xHandle: 'claudeusApp',
  // The public source repo: the GitHub icon in the nav and GitHub in the footer. Cleared, both are left out.
  github: 'https://github.com/shelbybrothers/claudeus',
  tagline: 'Every stock, one price.',
});

// $CLAUDEUS is live (launched on ponsfamily.com). Blank ca and buyUrl again and the buy control and Copy CA go back to
// their SOON state and launch by reply (api/_lcfg.mjs) closes; filled, every surface is live with no other change.
export const TOKEN = Object.freeze({
  symbol: 'CLAUDEUS',
  ca: '0x428bc1D84dF0651C75B187f5Fd6531bEdeb35B47',
  buyUrl: 'https://ponsfamily.com/launchpad/0x428bc1d84df0651c75b187f5fd6531bedeb35b47',
  launchpad: 'https://ponsfamily.com',
});
export const TOKEN_CA_BLANK = 'CA posts here at launch';
export const TOKEN_BUY_BLANK = 'Buy $CLAUDEUS · soon';

export const UNI = Object.freeze({
  factory: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA',
  swapRouter02: '0xCaf681a66D020601342297493863E78C959E5cb2',
  weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  quoter: null, // no working Quoter on this chain: the engine quotes itself (see ENGINE)
  wethUsdgPool: '0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca', // WETH/USDG 0.01%, the ETH price in dollars
  wethUsdgFee: 100,
  fees: Object.freeze([100, 500, 3000, 10000]),
});

export const USDG = Object.freeze({ address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG', decimals: 6 });
export const WETH = Object.freeze({ address: UNI.weth, symbol: 'WETH', decimals: 18 });

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

// Every Robinhood stock token is the same 283-byte beacon proxy, so one runtime code hash tells a real
// stock token from a memecoin wearing its ticker. Match chain data by ADDRESS or code hash, never by symbol.
export const RH_TOKEN_CODEHASH = '0x6c1fdd40002dcb440c7fff6a84171404d279ccb057803b65826f7546acd65630';

export const STOCK_REGISTRY = Object.freeze({
  factory: '0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046',
  deployedEvent: 'Deployed(bytes32,address,string,string)',
  deployedTopic: '0xd9b0c6a1c0de228715ad0fa09f3259686ee84f8cc675e03ef7e47a9cdafa76d6',
});

/*
 * Protocol parameters from the build spec (SPEC.md section 4), for copy and for quotes before a page has
 * read the engine. The deployed engine is the authority for the fee: read feeBps().
 */
export const PROTOCOL = Object.freeze({
  feeBps: 1000, // 10% of the PROFIT of a cycle goes to the treasury; the caller keeps 90%
  maxFeeBps: 2000, // the engine cannot be set above 20%
  maxHops: 4,
  slippageBps: 30, // the app's default minProfit guard: profit may shrink by this share of the quote
  refreshMs: 6000, // scanner refresh
  sizeGridUsd: Object.freeze([25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000]), // sizes the app quotes
});

/*
 * The Claudeus engine (contracts/src/Claudeus.sol), live on Robinhood Chain since block 141,244,919 (2026-12-18),
 * deployed from 0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c (owner and treasury) and verified on Sourcify. Every quote
 * and every cycle goes to it. If `address` is ever cleared the app falls back to an eth_call state override (the
 * compiled runtime in js/engine-code.js placed at `previewAddress`). Never shown on a page (SPEC.md: no contract addresses).
 */
// GENERATED:DEPLOY:BEGIN
export const ENGINE = Object.freeze({ address: '0xF7D2E3d8302c3f77F938e19cC11636ffd64d4ef4', block: 141244919, previewAddress: '0x00000000000000000000000000000000a4b15700' });
// GENERATED:DEPLOY:END

// Periphery around the engine (contracts/src/ClaudeusPeriphery.sol), deployed 2026-12-18 at blocks 141,246,085
// and 141,246,105 and verified on Sourcify. runner: try up to 16 candidate cycles, keep the first that pays. desk:
// allowed keepers run cycles for a bounty share (closed until the owner allows a keeper). Never shown on a page;
// bots read them here, the same way they read ENGINE.address.
export const PERIPHERY = Object.freeze({
  runner: '0x1c5c4ecdD24D37100459c56ec164909509E9a6C1',
  desk: '0x12fE4e3a6950eF63E4E4c51Cf58bC1b577F9c4a0',
  block: 141246085,
});

// GENERATED:POOLS:BEGIN
export const POOLS_NOTE = Object.freeze({ scannedAt: '2026-11-21', ethUsd: 1686.04, minSideUsd: 200 });
export const UNIVERSE = Object.freeze([
  Object.freeze({ symbol: 'SPCX', label: 'SpaceX', name: 'Space Exploration Technologies Corp. Class A Common Stock • Robinhood Token', address: '0x4a0E65A3EcceC6dBe60AE065F2e7bb85Fae35eEa', decimals: 18, priceUsd: 130.535, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xc61284332117c3FB23A2A56cceFFD07F7aF60029', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xEb07d9587eFD1778dFb9c385Ec43EF6d5F9fE401', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 500, address: '0xC3c9F0171490Ef0F4536fe493F3b0EbB5ee0CB5e', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'USO', label: 'United States Oil Fund', name: 'United States Oil Fund • Robinhood Token', address: '0xa30FA36Db767ad9eD3f7a60fC79526fB4d56D344', decimals: 18, priceUsd: 139.12, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x02175608F1b5E6b5ed221cCFdC7Be197D111D915', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x6ED11C7DfD8e2ca5620eed29a7B9b53AE90dD0D2', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'NVDA', label: 'NVIDIA', name: 'NVIDIA • Robinhood Token', address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', decimals: 18, priceUsd: 129.943, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 500, address: '0x62AB521f71431f78ac374CdbadC6cda3c8916b6C', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xC0Be1cb0f674D9737C72B2A63fC542361185b807', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xB944cec30Bd4175855215D767ADC81F39e5f7E2B', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xc277560DF3689A401bA7deDd7626168b234Ceb5e', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'ANT', label: 'Anthropic', name: 'Anthropic, PBC Class A Common Stock • Robinhood Token', address: '0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373', decimals: 18, priceUsd: 89.0825, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 500, address: '0x75aE79FD767A7cC410AB4EED13f8d3498e878d6A', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x0Ff3e9A6114a1C1E7a6490a5d9bc250990046400', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x1aE25bE5c687cCB1E4510aa86F00384950Af1436', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x6505175bF96502FF5e453b00B4108151b6f093Ed', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'TTWO', label: 'Take-Two Interactive Software', name: 'Take-Two Interactive Software • Robinhood Token', address: '0x5e81213613b6B86EaB4c6c50d718d34359459786', decimals: 18, priceUsd: 212.726, logo: false,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xD9Ab4b7fAe6DC2f7020134Ec744A8F53Ef3E5E24', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xe69fE23b708362eF5817048F16E4171E0831341c', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'TSLA', label: 'Tesla', name: 'Tesla • Robinhood Token', address: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d', decimals: 18, priceUsd: 353.941, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xf4ACdAEEB7022862A763C9B1B885e11191c889E3', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xB349FB08C2712f3A70Bad40a4d006b68d67e888b', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xA953CA88ff430e9487c60cA34d757414f4efdA07', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xc4f0172D6ac8DD294Dd1137D047d5E1893760236', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'GLD', label: 'SPDR Gold Trust', name: 'SPDR Gold Trust • Robinhood Token', address: '0xC9a981FEE1F9DEc688bb123ccDeCc63D0deBFC4e', decimals: 18, priceUsd: 325.969, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x7A6A053eCCf1446A2633E05aA6D40D09381997ec', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 500, address: '0x26250bA84465454bc731F710E46F1f32b167d66B', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x98996e833EA35EC17c3645Ca7b6Dd40d188564C4', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xBA2f1ed4cEB2169D538d1e614D847E83C5A55913', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x3F82cBa4969c75F7b2F0dce9af3AC8a44C107099', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x32cb909aCF78354E08aa45639Ff5CD33767E730a', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'COIN', label: 'Coinbase', name: 'Coinbase • Robinhood Token', address: '0x6330D8C3178a418788dF01a47479c0ce7CCF450b', decimals: 18, priceUsd: 103.907, logo: false,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x6707aeAc7D0e519B083219d27BB427364363183A', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0x3a6eC0aa6C702323414d449B5F60f4B742A82dED', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'GME', label: 'GameStop', name: 'GameStop • Robinhood Token', address: '0x1b0E319c6A659F002271B69dB8A7df2F911c153E', decimals: 18, priceUsd: 26.4466, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xE9713f453aDB9245B19559790c96F470a18F2fDF', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xE2b46c905E12Ab8E2f864e4821a4325884C1B126', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 500, address: '0xc6BCC95043DC48C204bB2D57fb264a10Efe0a607', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x0A0675689C2Ad2a3aDe86539BCbD27B6c0764e9d', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'SPY', label: 'SPDR S&P 500 ETF', name: 'SPDR S&P 500 ETF Trust • Robinhood Token', address: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C', decimals: 18, priceUsd: 700.275, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 500, address: '0xDDCBBa3666f578E3F09516f21Ff85BFee859AB5e', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xa7Bb1AC63BBaB0C44316E6c8C455213441689167', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xA43b424Bc609495AED4BCD88d654934b510B0aD9', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'QQQ', label: 'Invesco QQQ', name: 'Invesco QQQ • Robinhood Token', address: '0xD5f3879160bc7c32ebb4dC785F8a4F505888de68', decimals: 18, priceUsd: 624.084, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xD60A5d14dB690B7Afad71F76B108071D7175597d', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xA40D00a55d43bA2d188039DCF88bD68f4F133E78', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xEbD78dcfc8a6b3A696f1E191aD1ff321f9579f79', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x171D5761E63799B49C4F11ebE33dE2Addf13e51b', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'META', label: 'Meta', name: 'Meta Platforms • Robinhood Token', address: '0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35', decimals: 18, priceUsd: 570.879, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xa4BdB396a69617eb7F70E2cc1EF526f7340b1B0d', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x107a7Cb40d8665360ba10E59471Af06150A50922', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xBFEB2e8aDC8AD18878cB4c625e24030B9671E44D', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'AAPL', label: 'Apple', name: 'Apple • Robinhood Token', address: '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9', decimals: 18, priceUsd: 348.555, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xAae0d815EE56e4092a5E5C2911E676Fea50B2d6D', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 500, address: '0x8bb3514e2204E1cDF3Ac149EFEe7Ff04D91B719f', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x783C9bbB765047CFdD2b84b92b2Ca9F11D34b7Ed', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x3714aa8105DE1f384481B425788Af413748C1837', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'HIMS', label: 'Hims & Hers', name: 'Hims & Hers Health • Robinhood Token', address: '0xCceE82fE024c36fA15E1005edE3E9e4787e23D09', decimals: 18, priceUsd: 15.233, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0xd10E6245961D697d975963682ECe9979E9917fBC', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xC8C90d3a1c1a24967E773ac2aD0d456BA3E31F64', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'SLV', label: 'iShares Silver Trust', name: 'iShares Silver Trust • Robinhood Token', address: '0x411eFb0E7f985935DAec3D4C3ebaEa0d0AD7D89f', decimals: 18, priceUsd: 37.5121, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x8cB787e6c315D464775289BaD00FDD67d53Ecb3D', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xCa2734C70E3C348eDcDA36A6478c9275A0Ff0c90', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x0Fa7BC480885DCf58Ad2ef63eC7289cF2481D51c', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'RBLX', label: 'Roblox', name: 'Roblox • Robinhood Token', address: '0xF0C4BF4C582cb3836e98394b1d4e7B7281101bE8', decimals: 18, priceUsd: 47.2547, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x2ef5945cd5664876b6481FdacFaA2942995a4DA8', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x1BDB8e3A79Cb1a7F228808739311E23098D33d43', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x6d25417718A8D6c529130a8ccC4BfBf0a18219D3', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'CRCL', label: 'Circle', name: 'Circle Internet Group • Robinhood Token', address: '0xdF0992E440dD0be65BD8439b609d6D4366bf1CB5', decimals: 18, priceUsd: 49.2119, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x654E4143e82a5824445Ade0824351C2A9ACD95a8', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x754DdD4bF8E8635B4301a7f4Af2Ea7A82AB6cEA7', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'SGOV', label: 'iShares 0-3 Month Treasury', name: 'iShares 0-3 Month Treasury Bond • Robinhood Token', address: '0x92FD66527192E3e61d4DDd13322Aa222DE86F9B5', decimals: 18, priceUsd: 101.457, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xfAb520051f96F4D2a32c22B6a3dD7fFfdf231bFe', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0x6Ba50150B17Ffd0972915Aaf04fFd5E8f4Fa49b4', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'MRNA', label: 'Moderna', name: 'Moderna • Robinhood Token', address: '0x43B07D15cE533bEc5476d70C22a78a1B2B662155', decimals: 18, priceUsd: 201.762, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xB40196272A6d2EB5edF6d93bc4DC39856AD95E0E', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xA34d0667334074DF2d5BfD259e79E6B9cf1fA8Bf', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'LLY', label: 'Eli Lilly', name: 'Eli Lilly • Robinhood Token', address: '0x8005d266423c7ea827372c9c864491e5786600ea', decimals: 18, priceUsd: 1353.19, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xF4274130137eeE20bAD928B593d992716516CEB9', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x666bA98aB094793e276215448F2485FD8e3c3CE5', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 500, address: '0xF212D02146a897F5F686E9d629F6A73da534324a', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xD2038788ebe1e0BFd7C0A6112f09778F3aeAecA6', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'GOOGL', label: 'Alphabet', name: 'Alphabet Class A • Robinhood Token', address: '0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3', decimals: 18, priceUsd: 271.998, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 500, address: '0x34D0dC122CF9A8Eb296fC5e0D3A233625D7d19b7', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x8c2B4303fA0B99d07A5D3E9411497A277e65b673', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x553e9a453425CD9B90919F317061FbC3794CC57a', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'AMD', label: 'AMD', name: 'AMD • Robinhood Token', address: '0x86923f96303D656E4aa86D9d42D1e57ad2023fdC', decimals: 18, priceUsd: 438.868, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x48D284A2A4d3DC1b3Da08231Fe44317e7e7Aa51f', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x5ca1B5e6Cb510b3bf53E7cd8f7d9B5a71b4a4dc0', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'MSTR', label: 'Strategy', name: 'Strategy Inc. • Robinhood Token', address: '0xec262a75e413fAfD0dF80480274532C79D42da09', decimals: 18, priceUsd: 81.0573, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x17578C0e0D15da44f31677263114F71aE76653EA', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x70504a6FafdbfB75fE971FAA4dD716e79aC5624c', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'MU', label: 'Micron Technology', name: 'Micron Technology • Robinhood Token', address: '0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD', decimals: 18, priceUsd: 607.816, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xd057B1Bc54917855BBee58eAd58647f47caB35E5', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x301F48EC369BB3bfA0bC04d44A79037aa0EE2340', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'AMC', label: 'AMC Entertainment', name: 'AMC Entertainment • Robinhood Token', address: '0x05a3d1Cd21d0C88145E82600E62e7E496e0F222B', decimals: 18, priceUsd: 2.63604, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xaA34feA710a1A737840329051D81D3B0B7C564d5', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0xcF38764Ae8c92222Af4358A701871A6235Cfc7b7', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'RDDT', label: 'Reddit', name: 'Reddit • Robinhood Token', address: '0x05b37Fb53A299a1b874A619e1c4C404D52C36F4C', decimals: 18, priceUsd: 86.7372, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xa8744E76aED23B05F0126335E7BD38f7935D19fe', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0xA541143F20D7b0643123064aBF25F423E375b531', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x714187EeD11d8fc9500ff6798734c8BB63a8A19b', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'DJT', label: 'Trump Media', name: 'Trump Media & Technology Group • Robinhood Token', address: '0x1D11f0496982706C5e14A514D4E79F2e6BdE4516', decimals: 18, priceUsd: 3.79947, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x81b4Caac5d313ea0c831C4D16f8c23937602dCF1', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x31a89afd92F9397465649AD03226c52292fc1ae5', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'UPS', label: 'UPS', name: 'UPS • Robinhood Token', address: '0xf23250dac154D05Bb671CB0d0eBEf3c635c79CE2', decimals: 18, priceUsd: 108.182, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x3Ab74C45DceCC6A62898204Dd42143a816B44CB1', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x5c67a84Ec5494ffE24E217B28dEbb96341014c86', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'PLTR', label: 'Palantir Technologies', name: 'Palantir Technologies • Robinhood Token', address: '0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A', decimals: 18, priceUsd: 146.714, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x851680416A4f4E1c463d45171d61ACDdBc8554c0', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x61be5Bfbaf17aE28Bf68006103B2e78Fe6112638', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'TSM', label: 'Taiwan Semiconductor', name: 'Taiwan Semiconductor Manufacturing • Robinhood Token', address: '0x58FfE4a942d3885bAa22D7520691F611EF09e7AA', decimals: 18, priceUsd: 329.114, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x91280dB3392EA92C08d8134b5760Fb4798B69547', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x07e8Ea83D4C1340774c8965125e26e12bf943bf1', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'JNJ', label: 'Johnson & Johnson', name: 'Johnson & Johnson • Robinhood Token', address: '0x03DfbBE0AC4E7bCDaFd08eD41A400326B77D8c80', decimals: 18, priceUsd: 269.528, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x8d39388EF11Bb78843130Bd74AB0e5d89fA76b30', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x7F0aCE18D1dCEd47063CF26e649bc8AB14D09e67', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'NET', label: 'Cloudflare', name: 'Cloudflare, Inc. Class A common stock • Robinhood Token', address: '0x116F00968269B7bfbaD4109cE591d6E74c0601d4', decimals: 18, priceUsd: 281.15, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xA9Caebb1b2fB2b954F192572b309aEf1cAf6a330', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x06Abd56348164c673058dd5750812b059c054CA5', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'BE', label: 'Bloom Energy', name: 'Bloom Energy • Robinhood Token', address: '0x822CC93fFD030293E9842c30BBD678F530701867', decimals: 18, priceUsd: 144.873, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x1baD145C8F06444E0dF81c28257cd20231Bd1f16', stockIsToken0: false }),
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xe3ECA0Fa4A9Bd2C90852c94FE4A756dA11300489', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'IBM', label: 'IBM', name: 'IBM • Robinhood Token', address: '0x980dcf6766FA79f5Cf0c4AAdb3ab477ff15a9619', decimals: 18, priceUsd: 227.39, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x8cD848ce18b829C5c769AFf27164078bB52e0E97', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xA0A79bC62fC822f3bcDF0EBbc586031781c53a5B', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'SHOP', label: 'Shopify', name: 'Shopify • Robinhood Token', address: '0xF53F66751B1Eff985311b693531E3290F600c410', decimals: 18, priceUsd: 125.759, logo: false,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0xbfE97661e5E83A2AE82f8f84aC76DA62329D42b5', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x18A1aFa849A6940870c2163B7ECBCC85d455Ad99', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'MRVL', label: 'Marvell Technology', name: 'Marvell Technology • Robinhood Token', address: '0x62fd0668e10D8B72339BE2DCF7643001688ff13B', decimals: 18, priceUsd: 125.157, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'WETH', fee: 3000, address: '0x5201ea77c950aBB8d3706A20bF3b83d872E4A98b', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x06cc0b96Be1fa1d754CE2e1228F5d8c616F795b0', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xb5E892F0fC6dAAdDA5b927266FE7907e623e4843', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'NU', label: 'Nu Holdings', name: 'Nu • Robinhood Token', address: '0x408c14038a04f7bD235329E26d2bf569ee20e250', decimals: 18, priceUsd: 11.4001, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0x0E3FaEd512E7909758EB924E6919e0057Bd6b45E', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xb6d047637151f6De1d02028acdd187Aa9cb7AFE3', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'BABA', label: 'Alibaba', name: 'Alibaba • Robinhood Token', address: '0xad25Ac6C84D497db898fa1E8387bf6Af3532a1c4', decimals: 18, priceUsd: 81.8775, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0x9EDa4BCb3EBfEdE532f3cAE3864fC0CEFff782Aa', stockIsToken0: false }),
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xa57ab582b310dd6f9e934EA1EEEa152741545E6A', stockIsToken0: false }),
    ]) }),
  Object.freeze({ symbol: 'BA', label: 'Boeing', name: 'Boeing • Robinhood Token', address: '0x4D21483a44Bf67a86b77E3dA301411880797D452', decimals: 18, priceUsd: 155.098, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 3000, address: '0xc6517047b189c72D3bAa9eF37D1d28F27a63638a', stockIsToken0: true }),
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xbf3904cAd0E63a4796CF806C21f2C1528B8eBE06', stockIsToken0: true }),
    ]) }),
  Object.freeze({ symbol: 'BB', label: 'BlackBerry', name: 'Blackberry • Robinhood Token', address: '0x48E39E56aCdbA37b09020C0b734A613C9a2f100A', decimals: 18, priceUsd: 7.87198, logo: true,
    pools: Object.freeze([
      Object.freeze({ quote: 'USDG', fee: 10000, address: '0xc424e56e816F148a8B30ccbde2128e04d21f51e9', stockIsToken0: true }),
      Object.freeze({ quote: 'WETH', fee: 10000, address: '0x183304567485e97e68835708f572aAA0e0E71d08', stockIsToken0: false }),
    ]) }),
]);
// GENERATED:POOLS:END
