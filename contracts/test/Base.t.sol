// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Claudeus} from "../src/Claudeus.sol";
import {MockToken} from "./mocks/MockTokens.sol";
import {MockV3Pool, MockV3Factory} from "./mocks/MockV3.sol";

/// @notice Shared fixture: USDG (6 dp), WETH and one stock (NVDA) in five pools whose prices disagree on purpose.
///   uA  USDG/NVDA 0.05%  NVDA at $200      uB  USDG/NVDA 0.30%  NVDA at $210
///   wA  WETH/NVDA 0.05%  NVDA at $200      wB  WETH/NVDA 0.30%  NVDA at $210      wu  WETH/USDG 0.01%  ETH at $2,600
/// So buying NVDA in an A pool and selling it in a B pool pays, in either quote currency or across both.
abstract contract Base is Test {
    Claudeus internal engine;
    MockV3Factory internal factory;
    MockToken internal usdg;
    MockToken internal weth;
    MockToken internal nvda;

    MockV3Pool internal uA;
    MockV3Pool internal uB;
    MockV3Pool internal wA;
    MockV3Pool internal wB;
    MockV3Pool internal wu;

    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    uint256 internal constant USD = 1e6;

    function setUp() public virtual {
        usdg = new MockToken("Global Dollar", "USDG", 6);
        weth = new MockToken("Wrapped Ether", "WETH", 18);
        nvda = new MockToken("NVIDIA", "NVDA", 18);
        factory = new MockV3Factory();
        engine = new Claudeus(
            address(factory), address(usdg), address(weth), address(nvda).codehash, owner, treasury, 1000
        );
        uA = _pool(address(usdg), address(nvda), 500, 2_000_000 * USD, 10_000e18);
        uB = _pool(address(usdg), address(nvda), 3000, 2_100_000 * USD, 10_000e18);
        wA = _pool(address(weth), address(nvda), 500, 1000e18, 13_000e18);
        wB = _pool(address(weth), address(nvda), 3000, 1000e18, 12_380_952380952380952380);
        wu = _pool(address(weth), address(usdg), 100, 1000e18, 2_600_000 * USD);
    }

    /// Creates a canonical pool with virtual reserves (amountA of a, amountB of b) and backs them with real tokens.
    function _pool(address a, address b, uint24 fee, uint256 amountA, uint256 amountB) internal returns (MockV3Pool p) {
        p = MockV3Pool(factory.createPool(a, b, fee));
        _fund(p, a, b, amountA, amountB);
    }

    function _fund(MockV3Pool p, address a, address b, uint256 amountA, uint256 amountB) internal {
        if (a < b) p.setReserves(amountA, amountB);
        else p.setReserves(amountB, amountA);
        MockToken(a).mint(address(p), amountA);
        MockToken(b).mint(address(p), amountB);
    }

    function _r(address p0, address p1) internal pure returns (address[] memory r) {
        r = new address[](2);
        (r[0], r[1]) = (p0, p1);
    }

    function _r(address p0, address p1, address p2) internal pure returns (address[] memory r) {
        r = new address[](3);
        (r[0], r[1], r[2]) = (p0, p1, p2);
    }

    function _r(address p0, address p1, address p2, address p3) internal pure returns (address[] memory r) {
        r = new address[](4);
        (r[0], r[1], r[2], r[3]) = (p0, p1, p2, p3);
    }

    function _engineEmpty() internal view {
        assertEq(usdg.balanceOf(address(engine)), 0, "engine USDG");
        assertEq(weth.balanceOf(address(engine)), 0, "engine WETH");
        assertEq(nvda.balanceOf(address(engine)), 0, "engine NVDA");
    }
}
