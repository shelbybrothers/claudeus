// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev The two pool calls the engine makes. Every pool it touches is checked against the factory first, so these
///      are always real Uniswap v3 pools.
interface IUniswapV3PoolLike {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

interface IUniswapV3FactoryLike {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

/**
 * @title Claudeus
 * @notice Flash arbitrage for Robinhood stock tokens across Uniswap v3 pools on Robinhood Chain.
 *
 * A cycle is 2 to 4 distinct canonical Uniswap v3 pools that starts and ends in USDG or WETH. `arb` swaps
 * `amountIn` of the start token into the first pool as a flash swap: the pool sends its output first and asks for
 * payment in `uniswapV3SwapCallback`. Inside that callback the engine runs the remaining hops (each one pays its own
 * callback from what the previous hop delivered), ends holding `amountOut` of the start token, repays the first pool
 * the input it really took, and keeps the difference. The profit is split: `feeBps` of it to the treasury, the rest
 * to `to`. A cycle that does not end with more than it started reverts, so the caller never needs capital and the
 * worst case is the gas of a failed transaction.
 *
 * Security model
 *  - The engine holds nothing between transactions and never grants an allowance. It only ever pays a pool the
 *    exact amount that pool reports as owed, from inside that pool's own callback.
 *  - Callbacks are authenticated with transient storage: before every `swap` the engine records the one pool it
 *    expects to call back, and the callback clears it. A callback from any other address, or outside a cycle,
 *    reverts. The first pool's callback also checks the hash of the route it was armed with.
 *  - Only canonical pools (factory.getPool(token0, token1, fee) == pool) and only USDG, WETH or tokens whose runtime
 *    code hash is the Robinhood stock token proxy (or a hash the owner allowed) can appear on a route.
 *  - `arb`, `quote` and `quoteMany` share a transient reentrancy lock.
 *  - Intermediate hops must fill completely (a partial fill would leave tokens behind): they revert instead. The
 *    first pool may fill partially; the cycle then runs on the real deltas.
 *  - Transfers go through a helper that accepts tokens returning nothing and rejects tokens returning false.
 *
 * `factory`, `usdg`, `weth` and `STOCK_CODEHASH` are immutables, so the runtime code quotes correctly under an
 * eth_call state override with empty storage (the app quotes before the engine is deployed that way).
 */
contract Claudeus {
    // ------------------------------------------------------------------ constants
    uint16 public constant MAX_FEE_BPS = 2000; // the treasury can never take more than 20% of a profit
    uint8 public constant MAX_HOPS = 4;
    // Gas each quoteMany entry may burn. A size beyond a pool's liquidity walks the tick bitmap to the price limit and
    // can burn tens of millions of gas; capped, that entry comes back ok = false and the other entries still quote.
    uint256 private constant QUOTE_ENTRY_GAS = 10_000_000;
    uint160 private constant MIN_SQRT_LIMIT = 4295128740; // TickMath.MIN_SQRT_RATIO + 1
    uint160 private constant MAX_SQRT_LIMIT = 1461446703485210103287273052203988822378723970341; // MAX_SQRT_RATIO - 1
    bytes32 private constant EMPTY_CODEHASH = keccak256("");

    // ----------------------------------------------------------------- immutables
    address public immutable factory;
    address public immutable usdg;
    address public immutable weth;
    bytes32 public immutable STOCK_CODEHASH;

    // -------------------------------------------------------------------- storage
    address public owner;
    address public pendingOwner;
    address public treasury;
    uint16 public feeBps;
    bool public paused;
    mapping(bytes32 => bool) private _extraCode;

    // ------------------------------------------------------ transient (per tx)
    uint256 private transient _lock; // 1 while arb / quote / quoteMany runs
    address private transient _expectedPool; // the only address allowed to call uniswapV3SwapCallback next
    address private transient _payToken; // the token owed to that pool
    bool private transient _payZeroForOne; // which delta is the owed one
    bytes32 private transient _cycleHash; // set while the first pool's callback is pending: hash of its data
    uint256 private transient _cycleOut; // amountOut of the cycle, handed from the callback back to arb

    // --------------------------------------------------------------------- events
    event Arb(
        address indexed caller,
        address indexed to,
        address indexed start,
        address[] pools,
        uint256 amountIn,
        uint256 amountOut,
        uint256 profit,
        uint256 fee
    );
    event FeeSet(uint16 feeBps);
    event TreasurySet(address indexed treasury);
    event PausedSet(bool paused);
    event StockCodeSet(bytes32 indexed codehash, bool allowed);
    event Rescued(address indexed token, address indexed to, uint256 amount);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // --------------------------------------------------------------------- errors
    error RouteLength(); // fewer than 2 or more than MAX_HOPS pools
    error BadStart(); // the start token is not USDG or WETH
    error RepeatedPool(); // a pool appears twice
    error NotCanonical(); // not a pool the Uniswap v3 factory deployed (or not a contract at all)
    error NotOnPath(); // the pool does not trade the token the previous hop delivered
    error TokenNotAllowed(); // a token that is not USDG, WETH or a Robinhood stock token
    error NotCyclic(); // the route does not end in the start token
    error ZeroAmount();
    error AmountTooLarge();
    error Expired();
    error IsPaused();
    error BadRecipient();
    error Reentrancy();
    error UnexpectedCallback();
    error BadDeltas();
    error PartialFill();
    error Unprofitable(uint256 amountInUsed, uint256 amountOut);
    error MinProfit(uint256 received, uint256 minProfit);
    error Quoted(uint256 amountInUsed, uint256 amountOut);
    error NotQuoted();
    error LengthMismatch();
    error TransferFailed(address token);
    error NotOwner();
    error NotPendingOwner();
    error RenounceDisabled();
    error FeeTooHigh();
    error ZeroAddress();
    error BadCodeHash();

    // ----------------------------------------------------------------- modifiers
    modifier nonReentrant() {
        if (_lock != 0) revert Reentrancy();
        _lock = 1;
        _;
        _lock = 0;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address factory_,
        address usdg_,
        address weth_,
        bytes32 stockCodehash_,
        address owner_,
        address treasury_,
        uint16 feeBps_
    ) {
        if (factory_ == address(0) || usdg_ == address(0) || weth_ == address(0)) revert ZeroAddress();
        if (owner_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (usdg_ == weth_) revert BadStart();
        if (stockCodehash_ == bytes32(0) || stockCodehash_ == EMPTY_CODEHASH) revert BadCodeHash();
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        factory = factory_;
        usdg = usdg_;
        weth = weth_;
        STOCK_CODEHASH = stockCodehash_;
        owner = owner_;
        treasury = treasury_;
        feeBps = feeBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit TreasurySet(treasury_);
        emit FeeSet(feeBps_);
    }

    // ======================================================================= arb

    /// @notice Run one flash cycle. The caller needs no tokens. Reverts unless the cycle ends with a profit and the
    ///         caller's share (profit minus the protocol fee) is at least `minProfit`.
    /// @param pools     2 to 4 distinct canonical Uniswap v3 pools, in swap order
    /// @param start     USDG or WETH: the token the cycle borrows from the first pool and ends in
    /// @param amountIn  exact input for the first pool, in `start` units (the pool may take less on a partial fill)
    /// @param minProfit the least `to` must receive, in `start` units
    /// @param to        receives the caller's share of the profit
    /// @param deadline  unix time after which the call reverts
    /// @return profit   amountOut minus the input the first pool took
    /// @return fee      the treasury's share of `profit`
    function arb(
        address[] calldata pools,
        address start,
        uint256 amountIn,
        uint256 minProfit,
        address to,
        uint256 deadline
    ) external nonReentrant returns (uint256 profit, uint256 fee) {
        if (paused) revert IsPaused();
        if (block.timestamp > deadline) revert Expired();
        if (to == address(0) || to == address(this)) revert BadRecipient();
        _raiseIf(_checkAmount(amountIn));
        (bytes4 err, address[] memory tokens) = _route(pools, start);
        _raiseIf(err);

        bytes memory data = abi.encode(false, pools, tokens);
        bool zf = tokens[0] < tokens[1];
        _arm(pools[0], start, zf, keccak256(data));
        (int256 a0, int256 a1) =
            IUniswapV3PoolLike(pools[0]).swap(address(this), zf, int256(amountIn), _limit(zf), data);
        if (_cycleHash != bytes32(0) || _expectedPool != address(0)) revert UnexpectedCallback();

        uint256 used = uint256(zf ? a0 : a1); // the callback checked the sign
        uint256 out = _cycleOut;
        _cycleOut = 0;
        profit = out - used; // the callback required out > used
        fee = (profit * feeBps) / 10_000;
        uint256 toCaller = profit - fee;
        if (toCaller < minProfit) revert MinProfit(toCaller, minProfit);
        if (fee != 0) _pay(start, treasury, fee);
        _pay(start, to, toCaller);
        emit Arb(msg.sender, to, start, pools, used, out, profit, fee);
    }

    // ==================================================================== quotes

    /// @notice Simulate a cycle against live pool state. Not a view: call it with eth_call. Runs the real swaps and
    ///         reverts them from inside the first pool's callback, before the first pool is paid, so an unprofitable
    ///         cycle quotes too (amountOut <= amountInUsed). Reverts with the route's error when the route is bad.
    function quote(address[] calldata pools, address start, uint256 amountIn)
        external
        nonReentrant
        returns (uint256 amountInUsed, uint256 amountOut)
    {
        bool ok;
        bytes memory reason;
        (ok, amountInUsed, amountOut, reason) = _simulate(pools, start, amountIn, gasleft());
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 32), mload(reason))
            }
        }
    }

    /// @notice `quote` for many routes in one call. An entry that cannot be quoted returns ok = false, and so does an
    ///         entry that needs more than 10M gas (a size far beyond a pool's liquidity), so one bad size cannot
    ///         starve the rest of the call.
    function quoteMany(address[][] calldata routes, address[] calldata starts, uint256[] calldata amounts)
        external
        nonReentrant
        returns (uint256[] memory amountInUsed, uint256[] memory amountOut, bool[] memory ok)
    {
        uint256 n = routes.length;
        if (starts.length != n || amounts.length != n) revert LengthMismatch();
        amountInUsed = new uint256[](n);
        amountOut = new uint256[](n);
        ok = new bool[](n);
        for (uint256 i; i < n; ++i) {
            (ok[i], amountInUsed[i], amountOut[i],) = _simulate(routes[i], starts[i], amounts[i], QUOTE_ENTRY_GAS);
        }
    }

    /// @notice The tokens a route passes through, start first and last. Reverts when the route is not valid.
    function path(address[] calldata pools, address start) external view returns (address[] memory tokens) {
        bytes4 err;
        (err, tokens) = _route(pools, start);
        _raiseIf(err);
    }

    // ================================================================== callback

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        address pool = _expectedPool;
        if (pool == address(0) || msg.sender != pool) revert UnexpectedCallback();
        _expectedPool = address(0);

        bytes32 armed = _cycleHash;
        if (armed == bytes32(0)) {
            // a later hop: pay exactly what the pool reports as owed; _hop checks it was the full input
            int256 owed = _payZeroForOne ? amount0Delta : amount1Delta;
            if (owed > 0) _pay(_payToken, msg.sender, uint256(owed));
            return;
        }

        // the first pool: its output is already here. Run the rest of the cycle, then repay it.
        if (keccak256(data) != armed) revert UnexpectedCallback();
        _cycleHash = bytes32(0);
        (bool quoting, address[] memory pools, address[] memory tokens) = abi.decode(data, (bool, address[], address[]));
        bool zf = tokens[0] < tokens[1];
        int256 inDelta = zf ? amount0Delta : amount1Delta;
        int256 outDelta = zf ? amount1Delta : amount0Delta;
        if (inDelta < 0 || outDelta > 0) revert BadDeltas();
        uint256 used = uint256(inDelta);
        uint256 amount = uint256(-outDelta);

        uint256 n = pools.length;
        for (uint256 i = 1; i < n; ++i) {
            amount = _hop(pools[i], tokens[i], tokens[i + 1], amount);
        }

        if (quoting) revert Quoted(used, amount);
        if (amount <= used) revert Unprofitable(used, amount);
        _cycleOut = amount;
        _pay(tokens[0], msg.sender, used);
    }

    // ===================================================================== owner

    function setFee(uint16 newFeeBps) external onlyOwner {
        if (newFeeBps > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = newFeeBps;
        emit FeeSet(newFeeBps);
    }

    function setTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0) || newTreasury == address(this)) revert ZeroAddress();
        treasury = newTreasury;
        emit TreasurySet(newTreasury);
    }

    /// @notice Pausing stops `arb` only; quotes keep working.
    function setPaused(bool isPaused) external onlyOwner {
        paused = isPaused;
        emit PausedSet(isPaused);
    }

    /// @notice Allow (or disallow again) another token runtime code hash, e.g. if Robinhood ships a new proxy.
    ///         STOCK_CODEHASH itself is immutable and always allowed.
    function setStockCode(bytes32 codehash, bool allowed) external onlyOwner {
        if (codehash == bytes32(0) || codehash == EMPTY_CODEHASH || codehash == STOCK_CODEHASH) revert BadCodeHash();
        _extraCode[codehash] = allowed;
        emit StockCodeSet(codehash, allowed);
    }

    /// @notice True when tokens with this runtime code hash may appear on a route (besides USDG and WETH).
    function stockCode(bytes32 codehash) external view returns (bool) {
        return codehash == STOCK_CODEHASH || _extraCode[codehash];
    }

    /// @notice Send out tokens (or ETH, with token = address(0)) that reached the engine by mistake. The engine holds
    ///         nothing of its own, so this can never touch a cycle's funds; it is refused while a cycle runs.
    function rescue(address token, address to, uint256 amount) external onlyOwner {
        if (_lock != 0) revert Reentrancy();
        if (to == address(0)) revert ZeroAddress();
        if (token == address(0)) {
            (bool sent,) = to.call{value: amount}("");
            if (!sent) revert TransferFailed(address(0));
        } else {
            _pay(token, to, amount);
        }
        emit Rescued(token, to, amount);
    }

    /// @notice Step one of two: name the next owner (address(0) cancels). Nothing changes until they accept.
    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @notice Always reverts: an engine without an owner could never be paused.
    function renounceOwnership() external pure {
        revert RenounceDisabled();
    }

    // ================================================================== internals

    /// @dev One quote. Never reverts for a bad route or a failed swap: returns ok = false and the revert data.
    ///      `gasCap` bounds the gas the simulated cycle may use (the EVM forwards at most 63/64 of what is left).
    function _simulate(address[] calldata pools, address start, uint256 amountIn, uint256 gasCap)
        private
        returns (bool ok, uint256 used, uint256 out, bytes memory reason)
    {
        bytes4 err = _checkAmount(amountIn);
        address[] memory tokens;
        if (err == bytes4(0)) (err, tokens) = _route(pools, start);
        if (err != bytes4(0)) return (false, 0, 0, abi.encodePacked(err));

        bytes memory data = abi.encode(true, pools, tokens);
        bool zf = tokens[0] < tokens[1];
        _arm(pools[0], start, zf, keccak256(data));
        try IUniswapV3PoolLike(pools[0]).swap{gas: gasCap}(
            address(this), zf, int256(amountIn), _limit(zf), data
        ) returns (
            int256, int256
        ) {
            reason = abi.encodeWithSelector(NotQuoted.selector);
        } catch (bytes memory r) {
            reason = r;
            if (r.length == 68 && bytes4(r) == Quoted.selector) {
                assembly ("memory-safe") {
                    used := mload(add(r, 36))
                    out := mload(add(r, 68))
                }
                ok = true;
            }
        }
        // the swap reverted, which undid everything the callback wrote; clear what this frame armed
        _expectedPool = address(0);
        _payToken = address(0);
        _payZeroForOne = false;
        _cycleHash = bytes32(0);
        _cycleOut = 0;
    }

    /// @dev One later hop: exact input, which must fill completely.
    function _hop(address pool, address tokenIn, address tokenOut, uint256 amountIn) private returns (uint256) {
        bytes4 err = _checkAmount(amountIn);
        _raiseIf(err);
        bool zf = tokenIn < tokenOut;
        _expectedPool = pool;
        _payToken = tokenIn;
        _payZeroForOne = zf;
        (int256 a0, int256 a1) = IUniswapV3PoolLike(pool).swap(address(this), zf, int256(amountIn), _limit(zf), "");
        if (_expectedPool != address(0)) revert UnexpectedCallback(); // the pool never called back
        (int256 paid, int256 got) = zf ? (a0, a1) : (a1, a0);
        if (paid != int256(amountIn)) revert PartialFill();
        if (got > 0) revert BadDeltas();
        return uint256(-got);
    }

    function _arm(address pool, address payToken, bool zf, bytes32 cycleHash) private {
        _expectedPool = pool;
        _payToken = payToken;
        _payZeroForOne = zf;
        _cycleHash = cycleHash;
        _cycleOut = 0;
    }

    /// @dev Validates a route without reverting. Returns the error selector (0 when valid) and the token path.
    function _route(address[] calldata pools, address start)
        private
        view
        returns (bytes4 err, address[] memory tokens)
    {
        uint256 n = pools.length;
        if (n < 2 || n > MAX_HOPS) return (RouteLength.selector, tokens);
        if (start != usdg && start != weth) return (BadStart.selector, tokens);
        tokens = new address[](n + 1);
        tokens[0] = start;
        address cur = start;
        for (uint256 i; i < n; ++i) {
            address pool = pools[i];
            for (uint256 j; j < i; ++j) {
                if (pools[j] == pool) return (RepeatedPool.selector, tokens);
            }
            (bool ok, address t0, address t1, uint24 fee) = _poolKey(pool);
            if (!ok) return (NotCanonical.selector, tokens);
            address next;
            if (cur == t0) next = t1;
            else if (cur == t1) next = t0;
            else return (NotOnPath.selector, tokens);
            if (IUniswapV3FactoryLike(factory).getPool(t0, t1, fee) != pool) return (NotCanonical.selector, tokens);
            if (!_allowed(next)) return (TokenNotAllowed.selector, tokens);
            tokens[i + 1] = next;
            cur = next;
        }
        if (cur != start) return (NotCyclic.selector, tokens);
    }

    /// @dev token0, token1 and fee of `pool` read with staticcalls that cannot revert the caller. ok = false for an
    ///      address with no code, a contract without these getters, or values that do not fit their types.
    function _poolKey(address pool) private view returns (bool ok, address t0, address t1, uint24 fee) {
        if (pool.code.length == 0) return (false, t0, t1, fee);
        uint256 a;
        uint256 b;
        uint256 c;
        bool ok0;
        bool ok1;
        bool ok2;
        (ok0, a) = _word(pool, 0x0dfe1681); // token0()
        (ok1, b) = _word(pool, 0xd21220a7); // token1()
        (ok2, c) = _word(pool, 0xddca3f43); // fee()
        if (!(ok0 && ok1 && ok2) || a >> 160 != 0 || b >> 160 != 0 || c >> 24 != 0 || a >= b) {
            return (false, t0, t1, fee);
        }
        return (true, address(uint160(a)), address(uint160(b)), uint24(c));
    }

    function _word(address target, bytes4 selector) private view returns (bool ok, uint256 value) {
        assembly ("memory-safe") {
            mstore(0, selector)
            ok := staticcall(gas(), target, 0, 4, 0, 32)
            ok := and(ok, iszero(lt(returndatasize(), 32)))
            value := mload(0)
        }
    }

    function _allowed(address token) private view returns (bool) {
        if (token == usdg || token == weth) return true;
        bytes32 h = token.codehash;
        return h == STOCK_CODEHASH || _extraCode[h];
    }

    function _checkAmount(uint256 amountIn) private pure returns (bytes4) {
        if (amountIn == 0) return ZeroAmount.selector;
        if (amountIn > uint256(type(int256).max)) return AmountTooLarge.selector;
        return bytes4(0);
    }

    function _limit(bool zeroForOne) private pure returns (uint160) {
        return zeroForOne ? MIN_SQRT_LIMIT : MAX_SQRT_LIMIT;
    }

    function _raiseIf(bytes4 err) private pure {
        if (err != bytes4(0)) {
            assembly ("memory-safe") {
                mstore(0, err)
                revert(0, 4)
            }
        }
    }

    /// @dev transfer that accepts tokens returning nothing and rejects tokens returning false or having no code.
    function _pay(address token, address to, uint256 amount) private {
        bool ok;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, 0xa9059cbb00000000000000000000000000000000000000000000000000000000) // transfer(address,uint256)
            mstore(add(p, 4), and(to, 0xffffffffffffffffffffffffffffffffffffffff))
            mstore(add(p, 36), amount)
            ok := call(gas(), token, 0, p, 68, 0, 32)
            // returned nothing: the token must be a contract. Returned data: the first word must be exactly 1.
            switch returndatasize()
            case 0 { ok := and(ok, gt(extcodesize(token), 0)) }
            default { ok := and(ok, and(iszero(lt(returndatasize(), 32)), eq(mload(0), 1))) }
        }
        if (!ok) revert TransferFailed(token);
    }
}
