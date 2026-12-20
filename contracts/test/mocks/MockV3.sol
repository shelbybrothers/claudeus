// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface ISwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

interface IBalance {
    function balanceOf(address) external view returns (uint256);
}

/// @notice A minimal stand-in for a Uniswap v3 pool with the same swap interface and callback semantics: the output
///         is sent first, then the callback is called with (amount0, amount1) where the positive one is owed, then the
///         pool checks its input balance grew by at least that much. Pricing is constant product over virtual
///         reserves with the fee taken from the input, which is enough to make cycles profitable or not on purpose.
///         `maxIn` caps the input taken (a partial fill); the rogue flags exist to test the engine's own checks.
contract MockV3Pool {
    address public immutable factory;
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    uint256 public reserve0;
    uint256 public reserve1;
    uint256 public maxIn;
    bool public skipCallback;
    bool public flipSigns;
    bool public hog;
    bool private unlocked = true;

    constructor(address factory_, address t0, address t1, uint24 fee_) {
        require(t0 < t1, "order");
        factory = factory_;
        token0 = t0;
        token1 = t1;
        fee = fee_;
    }

    function setReserves(uint256 r0, uint256 r1) external {
        reserve0 = r0;
        reserve1 = r1;
    }

    function setMaxIn(uint256 m) external {
        maxIn = m;
    }

    function setRogue(bool skip, bool flip) external {
        skipCallback = skip;
        flipSigns = flip;
    }

    /// Burn every unit of gas a swap is given (like a quote that walks the whole tick bitmap).
    function setHog(bool h) external {
        hog = h;
    }

    function quoteOut(bool zeroForOne, uint256 amountIn) public view returns (uint256 used, uint256 out) {
        used = amountIn;
        if (maxIn != 0 && used > maxIn) used = maxIn;
        uint256 inAfterFee = (used * (1e6 - fee)) / 1e6;
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        out = (rOut * inAfterFee) / (rIn + inAfterFee);
    }

    /// price of token0 in token1, 1e18 scaled
    function price() external view returns (uint256) {
        return (reserve1 * 1e18) / reserve0;
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        require(unlocked, "LOK");
        unlocked = false;
        require(amountSpecified > 0, "AS"); // exact input only: all the engine uses
        if (hog) {
            uint256 spin;
            while (gasleft() > 0) spin++;
        }
        (uint256 used, uint256 out) = quoteOut(zeroForOne, uint256(amountSpecified));
        address tokenIn = zeroForOne ? token0 : token1;
        address tokenOut = zeroForOne ? token1 : token0;
        if (zeroForOne) {
            reserve0 += used;
            reserve1 -= out;
            (amount0, amount1) = (int256(used), -int256(out));
        } else {
            reserve1 += used;
            reserve0 -= out;
            (amount0, amount1) = (-int256(out), int256(used));
        }
        if (out > 0) _send(tokenOut, recipient, out);
        uint256 before = IBalance(tokenIn).balanceOf(address(this));
        if (!skipCallback) {
            if (flipSigns) ISwapCallback(msg.sender).uniswapV3SwapCallback(-amount0, -amount1, data);
            else ISwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
            require(IBalance(tokenIn).balanceOf(address(this)) >= before + used, "IIA");
        }
        unlocked = true;
    }

    /// Calls the engine's callback with no swap in progress (an attack from a canonical pool).
    function poke(address engine, int256 a0, int256 a1, bytes calldata data) external {
        ISwapCallback(engine).uniswapV3SwapCallback(a0, a1, data);
    }

    function _send(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "TF");
    }
}

contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function createPool(address a, address b, uint24 fee) external returns (address pool) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        require(getPool[t0][t1][fee] == address(0), "exists");
        pool = address(new MockV3Pool(address(this), t0, t1, fee));
        getPool[t0][t1][fee] = pool;
        getPool[t1][t0][fee] = pool;
    }
}
