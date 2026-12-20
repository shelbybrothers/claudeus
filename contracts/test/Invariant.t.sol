// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {Base} from "./Base.t.sol";
import {Claudeus} from "../src/Claudeus.sol";
import {MockToken} from "./mocks/MockTokens.sol";
import {MockV3Pool} from "./mocks/MockV3.sol";

/// @notice Drives the engine with random cycles, quotes, fee changes and outside trades that push the pools around.
///         Nothing here reverts (fail_on_revert is on): every engine call is wrapped and its outcome counted.
contract Handler is Test {
    Claudeus internal engine;
    MockToken internal usdg;
    MockToken internal weth;
    address internal owner;
    MockV3Pool[] internal pools;
    address[][] internal routes;
    address[] internal starts;

    address public receiver = makeAddr("receiver");
    uint256 public ghostFeesUsdg;
    uint256 public ghostFeesWeth;
    uint256 public ghostPaidUsdg;
    uint256 public ghostPaidWeth;
    uint256 public arbsOk;
    uint256 public arbsReverted;
    uint256 public quotes;
    uint256 public pushes;
    bool public quoteMismatch;

    constructor(Claudeus e, MockToken u, MockToken w, address o, MockV3Pool[] memory p) {
        engine = e;
        usdg = u;
        weth = w;
        owner = o;
        pools = p;
        // uA uB wA wB wu = p[0..4]
        _add(_r2(p[0], p[1]), address(u));
        _add(_r2(p[1], p[0]), address(u));
        _add(_r2(p[2], p[3]), address(w));
        _add(_r2(p[3], p[2]), address(w));
        _add(_r3(p[0], p[3], p[4]), address(u));
        _add(_r3(p[1], p[2], p[4]), address(u));
        _add(_r3(p[4], p[2], p[1]), address(w));
        _add(_r4(p[0], p[3], p[2], p[1]), address(u));
    }

    function _add(address[] memory r, address s) internal {
        routes.push(r);
        starts.push(s);
    }

    function arb(uint256 routeSeed, uint256 sizeSeed) external {
        uint256 i = routeSeed % routes.length;
        address start = starts[i];
        uint256 amount = start == address(usdg) ? bound(sizeSeed, 1, 300_000e6) : bound(sizeSeed, 1, 100e18);
        MockToken t = MockToken(start);
        uint256 recvBefore = t.balanceOf(receiver);
        address treasury = engine.treasury();
        uint256 treBefore = t.balanceOf(treasury);

        (bool okQ, bytes memory q) = address(engine).call(abi.encodeCall(engine.quote, (routes[i], start, amount)));
        try engine.arb(routes[i], start, amount, 0, receiver, block.timestamp) returns (uint256 profit, uint256 fee) {
            arbsOk++;
            if (okQ) {
                (uint256 used, uint256 out) = abi.decode(q, (uint256, uint256));
                if (out - used != profit) quoteMismatch = true;
            } else {
                quoteMismatch = true; // arb worked where quote failed
            }
            if (t.balanceOf(receiver) - recvBefore != profit - fee) quoteMismatch = true;
            if (t.balanceOf(treasury) - treBefore != fee) quoteMismatch = true;
            if (start == address(usdg)) {
                ghostFeesUsdg += fee;
                ghostPaidUsdg += profit - fee;
            } else {
                ghostFeesWeth += fee;
                ghostPaidWeth += profit - fee;
            }
        } catch {
            arbsReverted++;
        }
    }

    function quote(uint256 routeSeed, uint256 sizeSeed) external {
        uint256 i = routeSeed % routes.length;
        uint256 amount = starts[i] == address(usdg) ? bound(sizeSeed, 1, 300_000e6) : bound(sizeSeed, 1, 100e18);
        try engine.quote(routes[i], starts[i], amount) {
            quotes++;
        } catch {}
    }

    function setFee(uint16 bps) external {
        vm.prank(owner);
        engine.setFee(uint16(bound(bps, 0, 2000)));
    }

    /// An outside trader swaps directly on a pool and moves its price (both directions).
    function push(uint256 poolSeed, bool zeroForOne, uint256 sizeSeed) external {
        MockV3Pool p = pools[poolSeed % pools.length];
        uint256 reserveIn = zeroForOne ? p.reserve0() : p.reserve1();
        uint256 amount = bound(sizeSeed, 1, reserveIn / 20 + 1);
        try p.swap(address(this), zeroForOne, int256(amount), 0, "") {
            pushes++;
        } catch {}
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata) external {
        MockV3Pool p = MockV3Pool(msg.sender);
        if (a0 > 0) MockToken(p.token0()).mint(msg.sender, uint256(a0));
        if (a1 > 0) MockToken(p.token1()).mint(msg.sender, uint256(a1));
    }

    function _r2(MockV3Pool a, MockV3Pool b) internal pure returns (address[] memory r) {
        r = new address[](2);
        (r[0], r[1]) = (address(a), address(b));
    }

    function _r3(MockV3Pool a, MockV3Pool b, MockV3Pool c) internal pure returns (address[] memory r) {
        r = new address[](3);
        (r[0], r[1], r[2]) = (address(a), address(b), address(c));
    }

    function _r4(MockV3Pool a, MockV3Pool b, MockV3Pool c, MockV3Pool d) internal pure returns (address[] memory r) {
        r = new address[](4);
        (r[0], r[1], r[2], r[3]) = (address(a), address(b), address(c), address(d));
    }
}

contract InvariantTest is Base {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        MockV3Pool[] memory p = new MockV3Pool[](5);
        (p[0], p[1], p[2], p[3], p[4]) = (uA, uB, wA, wB, wu);
        handler = new Handler(engine, usdg, weth, owner, p);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](4);
        selectors[0] = Handler.arb.selector;
        selectors[1] = Handler.quote.selector;
        selectors[2] = Handler.setFee.selector;
        selectors[3] = Handler.push.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// The engine holds nothing after any sequence of calls.
    function invariant_EngineHoldsNothing() public view {
        _engineEmpty();
    }

    /// Every token the treasury and the receiver hold came from a cycle's profit, split exactly as reported.
    function invariant_PayoutsMatchReportedSplit() public view {
        assertEq(usdg.balanceOf(treasury), handler.ghostFeesUsdg());
        assertEq(weth.balanceOf(treasury), handler.ghostFeesWeth());
        assertEq(usdg.balanceOf(handler.receiver()), handler.ghostPaidUsdg());
        assertEq(weth.balanceOf(handler.receiver()), handler.ghostPaidWeth());
    }

    /// arb always realised exactly what quote said the moment before.
    function invariant_QuoteMatchesArb() public view {
        assertFalse(handler.quoteMismatch());
    }

    /// The fee never exceeds the cap.
    function invariant_FeeWithinCap() public view {
        assertLe(engine.feeBps(), engine.MAX_FEE_BPS());
    }

    /// Totals per run, visible with -vv, so a reader can see the runs really execute cycles both ways.
    function afterInvariant() external view {
        console2.log("arbs paid", handler.arbsOk(), "arbs reverted", handler.arbsReverted());
        console2.log("quotes", handler.quotes(), "pushes", handler.pushes());
    }
}
