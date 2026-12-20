// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {Claudeus} from "../src/Claudeus.sol";
import {MockToken, MockOtherToken, MockNoBoolToken, MockFalseToken, ReentrantToken} from "./mocks/MockTokens.sol";
import {MockV3Pool} from "./mocks/MockV3.sol";

contract ClaudeusTest is Base {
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

    // ================================================================ deployment

    function test_Constructor_SetsEverything() public view {
        assertEq(engine.factory(), address(factory));
        assertEq(engine.usdg(), address(usdg));
        assertEq(engine.weth(), address(weth));
        assertEq(engine.STOCK_CODEHASH(), address(nvda).codehash);
        assertEq(engine.owner(), owner);
        assertEq(engine.pendingOwner(), address(0));
        assertEq(engine.treasury(), treasury);
        assertEq(engine.feeBps(), 1000);
        assertEq(engine.paused(), false);
        assertEq(engine.MAX_FEE_BPS(), 2000);
        assertEq(engine.MAX_HOPS(), 4);
        assertTrue(engine.stockCode(address(nvda).codehash));
        assertFalse(engine.stockCode(keccak256("nope")));
    }

    function test_Constructor_Rejects() public {
        bytes32 h = address(nvda).codehash;
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        new Claudeus(address(0), address(usdg), address(weth), h, owner, treasury, 1000);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        new Claudeus(address(factory), address(0), address(weth), h, owner, treasury, 1000);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        new Claudeus(address(factory), address(usdg), address(0), h, owner, treasury, 1000);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        new Claudeus(address(factory), address(usdg), address(weth), h, address(0), treasury, 1000);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        new Claudeus(address(factory), address(usdg), address(weth), h, owner, address(0), 1000);
        vm.expectRevert(Claudeus.BadStart.selector);
        new Claudeus(address(factory), address(usdg), address(usdg), h, owner, treasury, 1000);
        vm.expectRevert(Claudeus.BadCodeHash.selector);
        new Claudeus(address(factory), address(usdg), address(weth), bytes32(0), owner, treasury, 1000);
        vm.expectRevert(Claudeus.BadCodeHash.selector);
        new Claudeus(address(factory), address(usdg), address(weth), keccak256(""), owner, treasury, 1000);
        vm.expectRevert(Claudeus.FeeTooHigh.selector);
        new Claudeus(address(factory), address(usdg), address(weth), h, owner, treasury, 2001);
    }

    // ================================================================ happy paths

    function test_Arb_SameQuoteUsdg() public {
        address[] memory r = _r(address(uA), address(uB));
        uint256 gapBefore = _gap(uA, uB);
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 10_000 * USD);
        assertEq(used, 10_000 * USD);
        assertGt(out, used);
        uint256 profit = out - used;
        uint256 fee = (profit * 1000) / 10_000;

        vm.expectEmit(true, true, true, true, address(engine));
        emit Arb(alice, bob, address(usdg), r, used, out, profit, fee);
        vm.prank(alice); // alice holds nothing at all
        (uint256 p, uint256 f) = engine.arb(r, address(usdg), 10_000 * USD, profit - fee, bob, block.timestamp);

        assertEq(p, profit);
        assertEq(f, fee);
        assertEq(usdg.balanceOf(bob), profit - fee, "to got profit minus fee");
        assertEq(usdg.balanceOf(treasury), fee, "treasury got the fee");
        assertEq(usdg.balanceOf(alice), 0, "caller needs and keeps nothing unless she is `to`");
        _engineEmpty();
        assertLt(_gap(uA, uB), gapBefore, "the two pools moved toward each other");
    }

    /// relative price gap between two pools of the same pair, 1e18 scaled
    function _gap(MockV3Pool a, MockV3Pool b) internal view returns (uint256) {
        uint256 pa = a.price();
        uint256 pb = b.price();
        return pa > pb ? ((pa - pb) * 1e18) / pb : ((pb - pa) * 1e18) / pa;
    }

    function test_Arb_SameQuoteWeth() public {
        address[] memory r = _r(address(wA), address(wB));
        (uint256 used, uint256 out) = engine.quote(r, address(weth), 5e18);
        assertGt(out, used);
        vm.prank(alice);
        (uint256 p, uint256 f) = engine.arb(r, address(weth), 5e18, 0, alice, block.timestamp);
        assertEq(p, out - used);
        assertEq(weth.balanceOf(alice), p - f);
        assertEq(weth.balanceOf(treasury), f);
        _engineEmpty();
    }

    function test_Arb_CrossQuoteThreeHops() public {
        // USDG -> NVDA (uA, $200) -> WETH (wB, NVDA worth $210 there) -> USDG (wu)
        address[] memory r = _r(address(uA), address(wB), address(wu));
        address[] memory tokens = engine.path(r, address(usdg));
        assertEq(tokens.length, 4);
        assertEq(tokens[0], address(usdg));
        assertEq(tokens[1], address(nvda));
        assertEq(tokens[2], address(weth));
        assertEq(tokens[3], address(usdg));
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 20_000 * USD);
        assertGt(out, used);
        (uint256 p, uint256 f) = engine.arb(r, address(usdg), 20_000 * USD, 0, bob, block.timestamp);
        assertEq(p, out - used);
        assertEq(usdg.balanceOf(bob) + usdg.balanceOf(treasury), p);
        assertEq(usdg.balanceOf(treasury), f);
        _engineEmpty();
    }

    function test_Arb_FourHops() public {
        // USDG -> NVDA (uA) -> WETH (wB) -> NVDA (wA) -> USDG (uB): both gaps in one cycle
        address[] memory r = _r(address(uA), address(wB), address(wA), address(uB));
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 10_000 * USD);
        assertGt(out, used);
        (uint256 p,) = engine.arb(r, address(usdg), 10_000 * USD, 0, bob, block.timestamp);
        assertEq(p, out - used);
        _engineEmpty();
    }

    function test_Arb_ZeroFee() public {
        vm.prank(owner);
        engine.setFee(0);
        (uint256 p, uint256 f) =
            engine.arb(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, bob, block.timestamp);
        assertEq(f, 0);
        assertEq(usdg.balanceOf(bob), p);
        assertEq(usdg.balanceOf(treasury), 0);
    }

    function test_Arb_MaxFee() public {
        vm.prank(owner);
        engine.setFee(2000);
        (uint256 p, uint256 f) =
            engine.arb(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, bob, block.timestamp);
        assertEq(f, (p * 2000) / 10_000);
        assertEq(usdg.balanceOf(bob), p - f);
    }

    // ============================================ quotes: exact and side-effect free

    function test_Quote_NoStateChange_AndArbRealisesIt() public {
        address[] memory r = _r(address(uA), address(wB), address(wu));
        uint256[6] memory before = _state();
        uint256 donation = usdg.balanceOf(address(engine));

        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 15_000 * USD);
        (uint256 used2, uint256 out2) = engine.quote(r, address(usdg), 15_000 * USD);
        assertEq(used, used2, "quote is repeatable");
        assertEq(out, out2, "quote is repeatable");
        uint256[6] memory afterQuote = _state();
        for (uint256 i; i < 6; ++i) {
            assertEq(before[i], afterQuote[i], "quote changed state");
        }
        assertEq(usdg.balanceOf(address(engine)), donation);

        address[][] memory routes = new address[][](1);
        routes[0] = r;
        address[] memory starts = new address[](1);
        starts[0] = address(usdg);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 15_000 * USD;
        (uint256[] memory u, uint256[] memory o, bool[] memory ok) = engine.quoteMany(routes, starts, amounts);
        assertTrue(ok[0]);
        assertEq(u[0], used);
        assertEq(o[0], out);
        uint256[6] memory afterMany = _state();
        for (uint256 i; i < 6; ++i) {
            assertEq(before[i], afterMany[i], "quoteMany changed state");
        }

        vm.recordLogs();
        (uint256 p,) = engine.arb(r, address(usdg), 15_000 * USD, 0, bob, block.timestamp);
        assertEq(p, out - used, "arb realised exactly the quote");
    }

    function test_Quote_UnprofitableStillQuotes() public {
        // the wrong direction: buy where NVDA is rich, sell where it is cheap
        (uint256 used, uint256 out) = engine.quote(_r(address(uB), address(uA)), address(usdg), 10_000 * USD);
        assertEq(used, 10_000 * USD);
        assertLt(out, used);
    }

    function test_Quote_BadRouteReverts() public {
        vm.expectRevert(Claudeus.NotCyclic.selector);
        engine.quote(_r(address(uA), address(wA)), address(usdg), 1 * USD);
        vm.expectRevert(Claudeus.ZeroAmount.selector);
        engine.quote(_r(address(uA), address(uB)), address(usdg), 0);
    }

    function test_Quote_WorksWhilePaused() public {
        vm.prank(owner);
        engine.setPaused(true);
        (uint256 used, uint256 out) = engine.quote(_r(address(uA), address(uB)), address(usdg), 1000 * USD);
        assertGt(out, used);
    }

    function test_QuoteMany_Mixed() public {
        address[][] memory routes = new address[][](6);
        routes[0] = _r(address(uA), address(uB)); // profitable
        routes[1] = _r(address(uB), address(uA)); // unprofitable, still quotes
        routes[2] = _r(address(uA), address(wA)); // not cyclic
        routes[3] = _r(address(uA), address(uB)); // zero amount
        routes[4] = _r(address(uA), address(uA)); // repeated
        routes[5] = _r(address(wA), address(wB)); // WETH start
        address[] memory starts = new address[](6);
        uint256[] memory amounts = new uint256[](6);
        for (uint256 i; i < 6; ++i) {
            starts[i] = address(usdg);
            amounts[i] = 1000 * USD;
        }
        amounts[3] = 0;
        starts[5] = address(weth);
        amounts[5] = 1e18;
        (uint256[] memory used, uint256[] memory out, bool[] memory ok) = engine.quoteMany(routes, starts, amounts);
        assertTrue(ok[0] && out[0] > used[0]);
        assertTrue(ok[1] && out[1] < used[1]);
        assertFalse(ok[2]);
        assertFalse(ok[3]);
        assertFalse(ok[4]);
        assertTrue(ok[5] && out[5] > used[5]);
        assertEq(used[2] + out[2] + used[3] + out[3] + used[4] + out[4], 0);
    }

    function test_QuoteMany_GasHogEntryDoesNotStarveTheRest() public {
        MockV3Pool hogPool = _pool(address(usdg), address(nvda), 10_000, 2_200_000 * USD, 10_000e18);
        hogPool.setHog(true);
        address[][] memory routes = new address[][](3);
        routes[0] = _r(address(uA), address(uB));
        routes[1] = _r(address(hogPool), address(uB)); // burns every unit of gas it is given
        routes[2] = _r(address(wA), address(wB));
        address[] memory starts = new address[](3);
        (starts[0], starts[1], starts[2]) = (address(usdg), address(usdg), address(weth));
        uint256[] memory amounts = new uint256[](3);
        (amounts[0], amounts[1], amounts[2]) = (1000 * USD, 1000 * USD, 1e18);
        uint256 g = gasleft();
        (uint256[] memory used, uint256[] memory out, bool[] memory ok) =
            engine.quoteMany{gas: 30_000_000}(routes, starts, amounts);
        assertLt(g - gasleft(), 12_000_000, "the hog entry was capped near 10M gas");
        assertTrue(ok[0] && out[0] > used[0]);
        assertFalse(ok[1]);
        assertTrue(ok[2] && out[2] > used[2], "the entry after the hog still quoted");
        // a single quote is not capped: the hog runs it out of gas
        vm.expectRevert();
        engine.quote{gas: 5_000_000}(routes[1], address(usdg), 1000 * USD);
    }

    function test_QuoteMany_LengthMismatch() public {
        address[][] memory routes = new address[][](2);
        vm.expectRevert(Claudeus.LengthMismatch.selector);
        engine.quoteMany(routes, new address[](1), new uint256[](2));
        vm.expectRevert(Claudeus.LengthMismatch.selector);
        engine.quoteMany(routes, new address[](2), new uint256[](1));
    }

    /// The app quotes before deploy by putting the runtime code at an empty address (eth_call state override).
    function test_Quote_UnderStateOverride_EmptyStorage() public {
        address preview = address(0x00000000000000000000000000000000a4b15700);
        vm.etch(preview, address(engine).code);
        Claudeus shadow = Claudeus(preview);
        assertEq(shadow.owner(), address(0));
        address[] memory r = _r(address(uA), address(wB), address(wu));
        (uint256 u1, uint256 o1) = engine.quote(r, address(usdg), 7_000 * USD);
        (uint256 u2, uint256 o2) = shadow.quote(r, address(usdg), 7_000 * USD);
        assertEq(u1, u2);
        assertEq(o1, o2);
    }

    // ===================================================================== routes

    function test_Route_Length() public {
        vm.expectRevert(Claudeus.RouteLength.selector);
        engine.arb(new address[](0), address(usdg), USD, 0, bob, block.timestamp);
        address[] memory one = new address[](1);
        one[0] = address(uA);
        vm.expectRevert(Claudeus.RouteLength.selector);
        engine.arb(one, address(usdg), USD, 0, bob, block.timestamp);
        address[] memory five = new address[](5);
        (five[0], five[1], five[2], five[3], five[4]) =
        (address(uA), address(wB), address(wA), address(uB), address(wu));
        vm.expectRevert(Claudeus.RouteLength.selector);
        engine.arb(five, address(usdg), USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.RouteLength.selector);
        engine.path(one, address(usdg));
    }

    function test_Route_RepeatedPool() public {
        vm.expectRevert(Claudeus.RepeatedPool.selector);
        engine.arb(_r(address(uA), address(uA)), address(usdg), USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.RepeatedPool.selector);
        engine.arb(_r(address(uA), address(wB), address(uA)), address(usdg), USD, 0, bob, block.timestamp);
    }

    function test_Route_NotReturningToStart() public {
        vm.expectRevert(Claudeus.NotCyclic.selector);
        engine.arb(_r(address(uA), address(wA)), address(usdg), USD, 0, bob, block.timestamp);
    }

    function test_Route_StartMustBeUsdgOrWeth() public {
        vm.expectRevert(Claudeus.BadStart.selector);
        engine.arb(_r(address(uA), address(uB)), address(nvda), 1e18, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.BadStart.selector);
        engine.path(_r(address(uA), address(uB)), address(0));
    }

    function test_Route_PoolMustTradeTheHeldToken() public {
        // wA is WETH/NVDA: it cannot take USDG
        vm.expectRevert(Claudeus.NotOnPath.selector);
        engine.arb(_r(address(wA), address(uB)), address(usdg), USD, 0, bob, block.timestamp);
    }

    function test_Route_NonCanonicalPool() public {
        // same tokens and fee as uA, but the factory did not deploy it
        MockV3Pool fake = new MockV3Pool(
            address(factory),
            address(usdg) < address(nvda) ? address(usdg) : address(nvda),
            address(usdg) < address(nvda) ? address(nvda) : address(usdg),
            500
        );
        _fund(fake, address(usdg), address(nvda), 1_000_000 * USD, 1_000e18); // NVDA at $1,000: very profitable, if it were allowed
        vm.expectRevert(Claudeus.NotCanonical.selector);
        engine.arb(_r(address(uA), address(fake)), address(usdg), USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.NotCanonical.selector);
        engine.quote(_r(address(uA), address(fake)), address(usdg), USD);
        // an EOA, and a contract without pool getters
        vm.expectRevert(Claudeus.NotCanonical.selector);
        engine.arb(_r(address(uA), makeAddr("eoa")), address(usdg), USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.NotCanonical.selector);
        engine.arb(_r(address(uA), address(usdg)), address(usdg), USD, 0, bob, block.timestamp);
    }

    function test_Route_DisallowedToken() public {
        MockOtherToken meme = new MockOtherToken();
        assertTrue(address(meme).codehash != address(nvda).codehash);
        MockV3Pool mA = _pool(address(usdg), address(meme), 500, 100_000 * USD, 100_000e18);
        MockV3Pool mB = _pool(address(usdg), address(meme), 3000, 150_000 * USD, 100_000e18);
        address[] memory r = _r(address(mA), address(mB));
        vm.expectRevert(Claudeus.TokenNotAllowed.selector);
        engine.arb(r, address(usdg), 1000 * USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.TokenNotAllowed.selector);
        engine.quote(r, address(usdg), 1000 * USD);

        // the owner can allow a new code hash, and take it back
        vm.prank(owner);
        engine.setStockCode(address(meme).codehash, true);
        assertTrue(engine.stockCode(address(meme).codehash));
        (uint256 p,) = engine.arb(r, address(usdg), 1000 * USD, 0, bob, block.timestamp);
        assertGt(p, 0);
        vm.prank(owner);
        engine.setStockCode(address(meme).codehash, false);
        vm.expectRevert(Claudeus.TokenNotAllowed.selector);
        engine.arb(r, address(usdg), 1000 * USD, 0, bob, block.timestamp);
    }

    // ================================================================ arb guards

    function test_Arb_Expired() public {
        vm.warp(1_000_000);
        vm.expectRevert(Claudeus.Expired.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, bob, block.timestamp - 1);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, bob, block.timestamp); // the deadline itself is fine
    }

    function test_Arb_Paused() public {
        vm.prank(owner);
        engine.setPaused(true);
        vm.expectRevert(Claudeus.IsPaused.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, bob, block.timestamp);
        vm.prank(owner);
        engine.setPaused(false);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, bob, block.timestamp);
    }

    function test_Arb_ZeroAmount() public {
        vm.expectRevert(Claudeus.ZeroAmount.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), 0, 0, bob, block.timestamp);
    }

    function test_Arb_AmountTooLarge() public {
        vm.expectRevert(Claudeus.AmountTooLarge.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), uint256(type(int256).max) + 1, 0, bob, block.timestamp);
    }

    function test_Arb_ZeroRecipient() public {
        vm.expectRevert(Claudeus.BadRecipient.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, address(0), block.timestamp);
        vm.expectRevert(Claudeus.BadRecipient.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), USD, 0, address(engine), block.timestamp);
    }

    function test_Arb_MinProfitNotMet() public {
        address[] memory r = _r(address(uA), address(uB));
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 10_000 * USD);
        uint256 profit = out - used;
        uint256 toYou = profit - (profit * 1000) / 10_000;
        vm.expectRevert(abi.encodeWithSelector(Claudeus.MinProfit.selector, toYou, toYou + 1));
        engine.arb(r, address(usdg), 10_000 * USD, toYou + 1, bob, block.timestamp);
        engine.arb(r, address(usdg), 10_000 * USD, toYou, bob, block.timestamp);
        assertEq(usdg.balanceOf(bob), toYou);
    }

    function test_Arb_Unprofitable() public {
        address[] memory r = _r(address(uB), address(uA));
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 10_000 * USD);
        vm.expectRevert(abi.encodeWithSelector(Claudeus.Unprofitable.selector, used, out));
        engine.arb(r, address(usdg), 10_000 * USD, 0, bob, block.timestamp);
        _engineEmpty();
    }

    function test_Arb_TooBigBecomesUnprofitable() public {
        // a size far past the optimum eats the gap and then some
        address[] memory r = _r(address(uA), address(uB));
        vm.expectRevert();
        engine.arb(r, address(usdg), 1_000_000 * USD, 0, bob, block.timestamp);
    }

    function test_Arb_PartialFillFirstPoolUsesRealDeltas() public {
        uA.setMaxIn(1_000 * USD);
        address[] memory r = _r(address(uA), address(uB));
        (uint256 used, uint256 out) = engine.quote(r, address(usdg), 5_000 * USD);
        assertEq(used, 1_000 * USD, "the pool took only what it could");
        (uint256 p,) = engine.arb(r, address(usdg), 5_000 * USD, 0, bob, block.timestamp);
        assertEq(p, out - used);
        _engineEmpty();
    }

    function test_Arb_PartialFillLaterHopReverts() public {
        uB.setMaxIn(1e18); // uB takes at most 1 NVDA
        address[] memory r = _r(address(uA), address(uB));
        vm.expectRevert(Claudeus.PartialFill.selector);
        engine.arb(r, address(usdg), 10_000 * USD, 0, bob, block.timestamp);
        vm.expectRevert(Claudeus.PartialFill.selector);
        engine.quote(r, address(usdg), 10_000 * USD);
    }

    // ================================================================= callbacks

    function test_Callback_DirectCallReverts() public {
        vm.expectRevert(Claudeus.UnexpectedCallback.selector);
        engine.uniswapV3SwapCallback(1, -1, "");
        vm.prank(address(uA));
        vm.expectRevert(Claudeus.UnexpectedCallback.selector);
        engine.uniswapV3SwapCallback(1, -1, abi.encode(false, new address[](2), new address[](3)));
    }

    function test_Callback_FromCanonicalPoolOutsideACycleReverts() public {
        vm.expectRevert(Claudeus.UnexpectedCallback.selector);
        uA.poke(address(engine), 1_000 * 1e6, -1, "");
    }

    function test_Callback_PoolThatNeverCallsBack() public {
        uA.setRogue(true, false);
        vm.expectRevert(Claudeus.UnexpectedCallback.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        uA.setRogue(false, false);
        uB.setRogue(true, false);
        vm.expectRevert(Claudeus.UnexpectedCallback.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
    }

    function test_Callback_WrongSignedDeltas() public {
        uA.setRogue(false, true);
        vm.expectRevert(Claudeus.BadDeltas.selector);
        engine.arb(_r(address(uA), address(uB)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
    }

    // ============================================================== reentrancy

    function _reentrantSetup() internal returns (ReentrantToken rt, address[] memory r) {
        rt = new ReentrantToken();
        vm.prank(owner);
        engine.setStockCode(address(rt).codehash, true);
        MockV3Pool a = MockV3Pool(factory.createPool(address(usdg), address(rt), 500));
        MockV3Pool b = MockV3Pool(factory.createPool(address(usdg), address(rt), 3000));
        _fundR(a, rt, 1_000_000 * USD, 10_000e18);
        _fundR(b, rt, 1_100_000 * USD, 10_000e18);
        r = _r(address(a), address(b));
    }

    function _fundR(MockV3Pool p, ReentrantToken rt, uint256 u, uint256 t) internal {
        if (address(usdg) < address(rt)) p.setReserves(u, t);
        else p.setReserves(t, u);
        usdg.mint(address(p), u);
        rt.mint(address(p), t);
    }

    function _assertBlocked(ReentrantToken rt, bytes4 want) internal view {
        assertTrue(rt.attempted(), "the token did try");
        assertFalse(rt.reentered(), "the engine let it in");
        assertEq(bytes4(rt.lastRevert()), want);
    }

    function test_Reentrancy_ArbFromTokenHook() public {
        (ReentrantToken rt, address[] memory r) = _reentrantSetup();
        rt.arm(ReentrantToken.Mode.Arb, address(engine), r, address(usdg));
        engine.arb(r, address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        _assertBlocked(rt, Claudeus.Reentrancy.selector);
    }

    function test_Reentrancy_QuoteFromTokenHook() public {
        (ReentrantToken rt, address[] memory r) = _reentrantSetup();
        rt.arm(ReentrantToken.Mode.Quote, address(engine), r, address(usdg));
        engine.arb(r, address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        _assertBlocked(rt, Claudeus.Reentrancy.selector);
    }

    function test_Reentrancy_QuoteManyFromTokenHook() public {
        (ReentrantToken rt, address[] memory r) = _reentrantSetup();
        rt.arm(ReentrantToken.Mode.QuoteMany, address(engine), r, address(usdg));
        engine.arb(r, address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        _assertBlocked(rt, Claudeus.Reentrancy.selector);
    }

    function test_Reentrancy_FakeCallbackMidCycle() public {
        (ReentrantToken rt, address[] memory r) = _reentrantSetup();
        rt.arm(ReentrantToken.Mode.Callback, address(engine), r, address(usdg));
        engine.arb(r, address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        _assertBlocked(rt, Claudeus.UnexpectedCallback.selector);
        _engineEmpty();
    }

    function test_Reentrancy_RescueMidCycle() public {
        (ReentrantToken rt, address[] memory r) = _reentrantSetup();
        // make the token the owner, so only the lock stands between it and rescue
        vm.prank(owner);
        engine.transferOwnership(address(rt));
        vm.prank(address(rt));
        engine.acceptOwnership();
        rt.arm(ReentrantToken.Mode.Rescue, address(engine), r, address(usdg));
        engine.arb(r, address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        _assertBlocked(rt, Claudeus.Reentrancy.selector);
    }

    // ===================================================== odd tokens (transfers)

    function test_Token_NoBoolReturnWorks() public {
        MockNoBoolToken nb = new MockNoBoolToken();
        vm.prank(owner);
        engine.setStockCode(address(nb).codehash, true);
        MockV3Pool a = MockV3Pool(factory.createPool(address(usdg), address(nb), 500));
        MockV3Pool b = MockV3Pool(factory.createPool(address(usdg), address(nb), 3000));
        _fundNb(a, nb, 1_000_000 * USD, 10_000e18);
        _fundNb(b, nb, 1_100_000 * USD, 10_000e18);
        (uint256 p,) = engine.arb(_r(address(a), address(b)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        assertGt(p, 0);
        assertEq(nb.balanceOf(address(engine)), 0);
        _engineEmpty();
    }

    function _fundNb(MockV3Pool p, MockNoBoolToken nb, uint256 u, uint256 t) internal {
        if (address(usdg) < address(nb)) p.setReserves(u, t);
        else p.setReserves(t, u);
        usdg.mint(address(p), u);
        nb.mint(address(p), t);
    }

    function test_Token_ReturnsFalseReverts() public {
        MockFalseToken ft = new MockFalseToken();
        vm.prank(owner);
        engine.setStockCode(address(ft).codehash, true);
        MockV3Pool a = MockV3Pool(factory.createPool(address(usdg), address(ft), 500));
        MockV3Pool b = MockV3Pool(factory.createPool(address(usdg), address(ft), 3000));
        _fund(a, address(usdg), address(ft), 1_000_000 * USD, 10_000e18);
        _fund(b, address(usdg), address(ft), 1_100_000 * USD, 10_000e18);
        ft.setFailFrom(address(engine));
        vm.expectRevert(abi.encodeWithSelector(Claudeus.TransferFailed.selector, address(ft)));
        engine.arb(_r(address(a), address(b)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
    }

    // ===================================================================== owner

    function test_Owner_OnlyOwner() public {
        vm.startPrank(alice);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.setFee(1);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.setTreasury(alice);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.setPaused(true);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.setStockCode(keccak256("x"), true);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.rescue(address(usdg), alice, 1);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.transferOwnership(alice);
        vm.stopPrank();
    }

    function test_Owner_FeeCap() public {
        vm.startPrank(owner);
        vm.expectRevert(Claudeus.FeeTooHigh.selector);
        engine.setFee(2001);
        engine.setFee(2000);
        assertEq(engine.feeBps(), 2000);
        engine.setFee(0);
        assertEq(engine.feeBps(), 0);
        vm.stopPrank();
    }

    function test_Owner_Treasury() public {
        vm.startPrank(owner);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        engine.setTreasury(address(0));
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        engine.setTreasury(address(engine));
        engine.setTreasury(bob);
        vm.stopPrank();
        assertEq(engine.treasury(), bob);
        (, uint256 f) = engine.arb(_r(address(uA), address(uB)), address(usdg), 1_000 * USD, 0, alice, block.timestamp);
        assertEq(usdg.balanceOf(bob), f);
    }

    function test_Owner_StockCodeGuards() public {
        vm.startPrank(owner);
        vm.expectRevert(Claudeus.BadCodeHash.selector);
        engine.setStockCode(bytes32(0), true);
        vm.expectRevert(Claudeus.BadCodeHash.selector);
        engine.setStockCode(keccak256(""), true);
        vm.expectRevert(Claudeus.BadCodeHash.selector);
        engine.setStockCode(address(nvda).codehash, false); // the built-in hash cannot be switched off
        vm.stopPrank();
    }

    function test_Owner_RenounceAlwaysReverts() public {
        vm.prank(owner);
        vm.expectRevert(Claudeus.RenounceDisabled.selector);
        engine.renounceOwnership();
        vm.expectRevert(Claudeus.RenounceDisabled.selector);
        engine.renounceOwnership();
        assertEq(engine.owner(), owner);
    }

    function test_Owner_TwoStepTransfer() public {
        vm.prank(owner);
        engine.transferOwnership(alice);
        assertEq(engine.owner(), owner, "nothing changes until accepted");
        assertEq(engine.pendingOwner(), alice);

        vm.prank(bob);
        vm.expectRevert(Claudeus.NotPendingOwner.selector);
        engine.acceptOwnership();

        vm.prank(alice);
        engine.acceptOwnership();
        assertEq(engine.owner(), alice);
        assertEq(engine.pendingOwner(), address(0));

        vm.prank(owner);
        vm.expectRevert(Claudeus.NotOwner.selector);
        engine.setFee(1);

        // cancel a pending transfer
        vm.startPrank(alice);
        engine.transferOwnership(bob);
        engine.transferOwnership(address(0));
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(Claudeus.NotPendingOwner.selector);
        engine.acceptOwnership();
    }

    function test_Owner_Rescue() public {
        usdg.mint(address(engine), 123 * USD);
        vm.deal(address(engine), 1 ether);
        MockNoBoolToken nb = new MockNoBoolToken();
        nb.mint(address(engine), 5);

        vm.startPrank(owner);
        vm.expectRevert(Claudeus.ZeroAddress.selector);
        engine.rescue(address(usdg), address(0), 1);
        engine.rescue(address(usdg), bob, 123 * USD);
        engine.rescue(address(0), bob, 1 ether);
        engine.rescue(address(nb), bob, 5);
        vm.expectRevert(abi.encodeWithSelector(Claudeus.TransferFailed.selector, address(usdg)));
        engine.rescue(address(usdg), bob, 1); // nothing left
        vm.expectRevert(abi.encodeWithSelector(Claudeus.TransferFailed.selector, makeAddr("nocode")));
        engine.rescue(makeAddr("nocode"), bob, 1); // not a token
        vm.stopPrank();

        assertEq(usdg.balanceOf(bob), 123 * USD);
        assertEq(bob.balance, 1 ether);
        assertEq(nb.balanceOf(bob), 5);
    }

    function test_DonationStaysPutAndIsNotSpent() public {
        // tokens sent to the engine by mistake are not swept into anyone's profit
        usdg.mint(address(engine), 50 * USD);
        nvda.mint(address(engine), 1e18);
        (uint256 p, uint256 f) =
            engine.arb(_r(address(uA), address(uB)), address(usdg), 1_000 * USD, 0, bob, block.timestamp);
        assertEq(usdg.balanceOf(bob), p - f);
        assertEq(usdg.balanceOf(address(engine)), 50 * USD);
        assertEq(nvda.balanceOf(address(engine)), 1e18);
    }

    // ======================================================================= fuzz

    /// Fee split and profit accounting for any fee up to the cap and any size, on the 2-hop and 3-hop routes.
    function testFuzz_FeeSplitAndProfit(uint16 bps, uint256 amountIn, bool threeHops, uint256 minProfitSeed) public {
        bps = uint16(bound(bps, 0, 2000));
        amountIn = bound(amountIn, 1, 200_000 * USD);
        vm.prank(owner);
        engine.setFee(bps);
        address[] memory r = threeHops ? _r(address(uA), address(wB), address(wu)) : _r(address(uA), address(uB));

        (bool okQ, bytes memory ret) = address(engine).call(abi.encodeCall(engine.quote, (r, address(usdg), amountIn)));
        if (!okQ) {
            // a dust size can round to zero output in a later hop; arb must refuse it too
            vm.expectRevert();
            engine.arb(r, address(usdg), amountIn, 0, bob, block.timestamp);
            return;
        }
        (uint256 used, uint256 out) = abi.decode(ret, (uint256, uint256));
        if (out <= used) {
            vm.expectRevert(abi.encodeWithSelector(Claudeus.Unprofitable.selector, used, out));
            engine.arb(r, address(usdg), amountIn, 0, bob, block.timestamp);
            _engineEmpty();
            return;
        }
        uint256 profit = out - used;
        uint256 fee = (profit * bps) / 10_000;
        uint256 toYou = profit - fee;
        assertGt(toYou, 0, "the caller always gets something from a profitable cycle");
        uint256 minProfit = bound(minProfitSeed, 0, toYou + 1);
        if (minProfit > toYou) {
            vm.expectRevert(abi.encodeWithSelector(Claudeus.MinProfit.selector, toYou, minProfit));
            engine.arb(r, address(usdg), amountIn, minProfit, bob, block.timestamp);
            return;
        }
        (uint256 p, uint256 f) = engine.arb(r, address(usdg), amountIn, minProfit, bob, block.timestamp);
        assertEq(p, profit, "profit = amountOut - amountInUsed");
        assertEq(f, fee, "fee = profit * feeBps / 10000");
        assertEq(p, f + usdg.balanceOf(bob), "profit = fee + caller share");
        assertEq(usdg.balanceOf(treasury), fee);
        assertLe(f * 10_000, p * 2000, "never above the cap");
        _engineEmpty();
    }

    /// Any price gap between two pools: arb pays out exactly what quote said, or reverts; the engine keeps nothing.
    function testFuzz_ProfitMatchesQuote(uint256 richPrice, uint256 amountIn) public {
        richPrice = bound(richPrice, 150, 300);
        amountIn = bound(amountIn, 10 * USD, 100_000 * USD);
        MockV3Pool rich = _pool(address(usdg), address(nvda), 10_000, richPrice * 10_000 * USD, 10_000e18);
        address[] memory r = _r(address(uA), address(rich));
        (bool okQ, bytes memory ret) = address(engine).call(abi.encodeCall(engine.quote, (r, address(usdg), amountIn)));
        assertTrue(okQ);
        (uint256 used, uint256 out) = abi.decode(ret, (uint256, uint256));
        (bool okA, bytes memory retA) =
            address(engine).call(abi.encodeCall(engine.arb, (r, address(usdg), amountIn, 0, bob, block.timestamp)));
        assertEq(okA, out > used, "arb succeeds exactly when the quote shows a profit");
        if (okA) {
            (uint256 p,) = abi.decode(retA, (uint256, uint256));
            assertEq(p, out - used);
        }
        _engineEmpty();
    }

    // ==================================================================== helpers

    function _state() internal view returns (uint256[6] memory s) {
        s[0] = uA.reserve0();
        s[1] = uA.reserve1();
        s[2] = wB.reserve0();
        s[3] = wu.reserve1();
        s[4] = usdg.balanceOf(address(uA)) + usdg.balanceOf(address(wu)) + weth.balanceOf(address(wB));
        s[5] = nvda.balanceOf(address(uA)) + nvda.balanceOf(address(wB));
    }
}
