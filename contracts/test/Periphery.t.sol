// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ClaudeusRunner, ClaudeusDesk, FeeSplitter, SafePay} from "../src/ClaudeusPeriphery.sol";
import {MockToken} from "./mocks/MockTokens.sol";

/// Periphery against the same five-pool fixture the engine's own tests use: uA/uB and wA/wB disagree on NVDA,
/// so uA -> uB (USDG) and wA -> wB (WETH) pay, and the reverse directions do not.
contract PeripheryTest is Base {
    ClaudeusRunner internal runner;
    ClaudeusDesk internal desk;

    address internal keeper = makeAddr("keeper");
    address internal stranger = makeAddr("stranger");

    function setUp() public override {
        super.setUp();
        runner = new ClaudeusRunner(address(engine));
        desk = new ClaudeusDesk(address(engine), owner, 2000); // 20% bounty
    }

    // ------------------------------------------------------------------------------------------- ClaudeusRunner

    function _candidates(bool firstPays)
        internal
        view
        returns (address[][] memory routes, address[] memory starts, uint256[] memory amounts, uint256[] memory mins)
    {
        routes = new address[][](2);
        starts = new address[](2);
        amounts = new uint256[](2);
        mins = new uint256[](2);
        // candidate 0: the wrong direction (uB -> uA) does not pay; candidate 1 (uA -> uB) does
        routes[0] = firstPays ? _r(address(uA), address(uB)) : _r(address(uB), address(uA));
        routes[1] = _r(address(uA), address(uB));
        starts[0] = address(usdg);
        starts[1] = address(usdg);
        amounts[0] = 10_000 * USD;
        amounts[1] = 10_000 * USD;
    }

    function test_Runner_SkipsALosingCandidateAndTakesTheNext() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(false);
        vm.prank(keeper);
        (uint256 index, uint256 profit, uint256 fee) = runner.runFirstProfitable(r, s, a, m, bob, block.timestamp, 1_000_000);
        assertEq(index, 1, "the second candidate paid");
        assertGt(profit, 0);
        assertEq(usdg.balanceOf(bob), profit - fee, "the engine paid `to` directly");
        assertEq(usdg.balanceOf(address(runner)), 0, "the runner holds nothing");
        _engineEmpty();
    }

    function test_Runner_TakesTheFirstWhenItPays() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(true);
        (uint256 index,,) = runner.runFirstProfitable(r, s, a, m, bob, block.timestamp, 1_000_000);
        assertEq(index, 0);
    }

    function test_Runner_RevertsWhenNothingPays() public {
        address[][] memory r = new address[][](1);
        r[0] = _r(address(uB), address(uA)); // wrong direction only
        address[] memory s = new address[](1);
        s[0] = address(usdg);
        uint256[] memory a = new uint256[](1);
        a[0] = 10_000 * USD;
        uint256[] memory m = new uint256[](1);
        vm.expectRevert(abi.encodeWithSelector(ClaudeusRunner.NoneProfitable.selector, 1, 0));
        runner.runFirstProfitable(r, s, a, m, bob, block.timestamp, 1_000_000);
        assertEq(usdg.balanceOf(bob), 0);
    }

    function test_Runner_MinProfitSkipsACandidateThatPaysTooLittle() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(true);
        m[0] = type(uint128).max; // candidate 0 would pay, but not this much
        (uint256 index,,) = runner.runFirstProfitable(r, s, a, m, bob, block.timestamp, 1_000_000);
        assertEq(index, 1, "fell through to the next candidate");
    }

    function test_Runner_Guards() public {
        address[][] memory none = new address[][](0);
        vm.expectRevert(ClaudeusRunner.NoCandidates.selector);
        runner.runFirstProfitable(none, new address[](0), new uint256[](0), new uint256[](0), bob, block.timestamp, 1_000_000);

        (address[][] memory r, address[] memory s, uint256[] memory a,) = _candidates(true);
        vm.expectRevert(ClaudeusRunner.LengthMismatch.selector);
        runner.runFirstProfitable(r, s, a, new uint256[](1), bob, block.timestamp, 1_000_000);

        vm.expectRevert(ClaudeusRunner.BadRecipient.selector);
        runner.runFirstProfitable(r, s, a, new uint256[](2), address(0), block.timestamp, 1_000_000);

        vm.expectRevert(ClaudeusRunner.GasPerCandidateTooLow.selector);
        runner.runFirstProfitable(r, s, a, new uint256[](2), bob, block.timestamp, 299_999);

        address[][] memory many = new address[][](17);
        vm.expectRevert(ClaudeusRunner.TooManyCandidates.selector);
        runner.runFirstProfitable(many, new address[](17), new uint256[](17), new uint256[](17), bob, block.timestamp, 1_000_000);
    }

    function test_Runner_ExpiredDeadlineIsNeverPaid() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(true);
        vm.warp(block.timestamp + 100);
        vm.expectRevert(abi.encodeWithSelector(ClaudeusRunner.NoneProfitable.selector, 2, 0));
        runner.runFirstProfitable(r, s, a, m, bob, block.timestamp - 1, 1_000_000);
    }

    function test_Runner_StarvedOfGasSaysSo() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(false);
        vm.expectRevert(abi.encodeWithSelector(ClaudeusRunner.NotEnoughGas.selector, 0));
        runner.runFirstProfitable{gas: 900_000}(r, s, a, m, bob, block.timestamp, 1_000_000);
    }

    /// review finding: to == the runner itself was accepted and the profit was stuck forever
    function test_Runner_RefusesToPayItself() public {
        (address[][] memory r, address[] memory s, uint256[] memory a, uint256[] memory m) = _candidates(true);
        vm.expectRevert(ClaudeusRunner.BadRecipient.selector);
        runner.runFirstProfitable(r, s, a, m, address(runner), block.timestamp, 1_000_000);
    }

    /// review finding: one gas-hungry candidate used to eat 63/64 of everything and the rest were never tried
    function test_Runner_AGasHogCostsOnlyItsCapAndTheNextCandidateStillRuns() public {
        wA.setHog(true); // wA burns all the gas it is given
        address[][] memory r = new address[][](2);
        r[0] = _r(address(wA), address(wB));
        r[1] = _r(address(uA), address(uB));
        address[] memory s = new address[](2);
        (s[0], s[1]) = (address(weth), address(usdg));
        uint256[] memory a = new uint256[](2);
        (a[0], a[1]) = (5e18, 10_000 * USD);
        uint256[] memory m = new uint256[](2);

        (uint256 index, uint256 profit,) =
            runner.runFirstProfitable{gas: 3_000_000}(r, s, a, m, bob, block.timestamp, 1_000_000);
        assertEq(index, 1, "the hog was skipped and the next candidate paid");
        assertGt(profit, 0);
    }

    /// review finding: a starved attempt used to be reported as NoneProfitable; now it is counted as out of gas
    function test_Runner_ReportsCandidatesThatRanOutOfTheirCap() public {
        wA.setHog(true);
        address[][] memory r = new address[][](1);
        r[0] = _r(address(wA), address(wB));
        address[] memory s = new address[](1);
        s[0] = address(weth);
        uint256[] memory a = new uint256[](1);
        a[0] = 5e18;
        vm.expectRevert(abi.encodeWithSelector(ClaudeusRunner.NoneProfitable.selector, 1, 1));
        runner.runFirstProfitable{gas: 3_000_000}(r, s, a, new uint256[](1), bob, block.timestamp, 1_000_000);
    }

    // --------------------------------------------------------------------------------------------- ClaudeusDesk

    function test_Desk_OnlyAllowedRunnersWhileClosed() public {
        vm.prank(stranger);
        vm.expectRevert(ClaudeusDesk.NotRunner.selector);
        desk.run(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, block.timestamp);
    }

    function test_Desk_BountyAndOwnerShareAreBookedFromTheRealBalance() public {
        vm.prank(owner);
        desk.setRunner(keeper, true);

        vm.prank(keeper);
        (uint256 profit, uint256 bounty) =
            desk.run(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, block.timestamp);

        assertGt(profit, 0);
        assertEq(bounty, (profit * 2000) / 10_000, "20% bounty");
        assertEq(usdg.balanceOf(address(desk)), profit, "the desk holds exactly what it booked");
        assertEq(desk.claimable(address(usdg), keeper), bounty);
        assertEq(desk.claimable(address(usdg), owner), profit - bounty);
        assertEq(desk.booked(address(usdg)), profit);
        _engineEmpty();

        vm.prank(keeper);
        assertEq(desk.claim(address(usdg)), bounty);
        vm.prank(owner);
        assertEq(desk.claim(address(usdg)), profit - bounty);
        assertEq(usdg.balanceOf(keeper), bounty);
        assertEq(usdg.balanceOf(owner), profit - bounty);
        assertEq(usdg.balanceOf(address(desk)), 0);
        assertEq(desk.booked(address(usdg)), 0);
    }

    function test_Desk_OpenLetsAnyoneRun() public {
        vm.prank(owner);
        desk.setOpen(true);
        vm.prank(stranger);
        (, uint256 bounty) = desk.run(_r(address(wA), address(wB)), address(weth), 5e18, 0, block.timestamp);
        assertEq(desk.claimable(address(weth), stranger), bounty);
    }

    function test_Desk_AFailedCycleCreditsNobody() public {
        vm.prank(owner);
        desk.setOpen(true);
        vm.prank(stranger);
        vm.expectRevert(); // the engine's Unprofitable, bubbled up
        desk.run(_r(address(uB), address(uA)), address(usdg), 10_000 * USD, 0, block.timestamp);
        assertEq(desk.booked(address(usdg)), 0);
    }

    function test_Desk_PausedStopsRuns() public {
        vm.startPrank(owner);
        desk.setPaused(true);
        vm.expectRevert(ClaudeusDesk.IsPaused.selector);
        desk.run(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, block.timestamp);
        vm.stopPrank();
    }

    function test_Desk_SweepNeverTouchesWhatIsOwed() public {
        vm.prank(owner);
        desk.setOpen(true);
        vm.prank(keeper);
        (uint256 profit,) = desk.run(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, block.timestamp);

        vm.prank(owner);
        vm.expectRevert(ClaudeusDesk.NoSurplus.selector);
        desk.sweep(address(usdg), owner);

        usdg.mint(address(desk), 123); // someone sends tokens by mistake
        vm.prank(owner);
        assertEq(desk.sweep(address(usdg), stranger), 123);
        assertEq(usdg.balanceOf(address(desk)), profit, "only the surplus left");
    }

    function test_Desk_OwnerPowers() public {
        vm.prank(stranger);
        vm.expectRevert(ClaudeusDesk.NotOwner.selector);
        desk.setBounty(100);

        vm.startPrank(owner);
        vm.expectRevert(ClaudeusDesk.BountyTooHigh.selector);
        desk.setBounty(5001);
        desk.setBounty(5000);
        vm.expectRevert(ClaudeusDesk.RenounceDisabled.selector);
        desk.renounceOwnership();
        desk.transferOwnership(alice);
        vm.stopPrank();
        assertEq(desk.owner(), owner, "two step: nothing changes until accepted");
        vm.prank(alice);
        desk.acceptOwnership();
        assertEq(desk.owner(), alice);
    }

    function test_Desk_NothingToClaim() public {
        vm.prank(keeper);
        vm.expectRevert(ClaudeusDesk.NothingToClaim.selector);
        desk.claim(address(usdg));
    }

    // ------------------------------------------------------------------------------------------ FeeSplitter

    function _splitter() internal returns (FeeSplitter s) {
        address[] memory p = new address[](3);
        (p[0], p[1], p[2]) = (alice, bob, keeper);
        uint256[] memory sh = new uint256[](3);
        (sh[0], sh[1], sh[2]) = (50, 30, 20);
        s = new FeeSplitter(p, sh);
    }

    function test_Splitter_TakesTheEngineFeeAndSplitsIt() public {
        FeeSplitter s = _splitter();
        vm.prank(owner);
        engine.setTreasury(address(s));

        (, uint256 fee) =
            engine.arb(_r(address(uA), address(uB)), address(usdg), 10_000 * USD, 0, stranger, block.timestamp);
        assertEq(usdg.balanceOf(address(s)), fee, "the protocol fee landed in the splitter");

        uint256 total = s.releaseAll(address(usdg));
        assertEq(usdg.balanceOf(alice), (fee * 50) / 100);
        assertEq(usdg.balanceOf(bob), (fee * 30) / 100);
        assertEq(usdg.balanceOf(keeper), (fee * 20) / 100);
        assertLe(fee - total, 2, "at most rounding dust stays behind");
    }

    function test_Splitter_PullIsIncrementalAndPerToken() public {
        FeeSplitter s = _splitter();
        usdg.mint(address(s), 1000);
        assertEq(s.release(address(usdg), alice), 500);
        vm.expectRevert(FeeSplitter.NothingDue.selector);
        s.release(address(usdg), alice);

        usdg.mint(address(s), 1000); // a second fee arrives
        assertEq(s.releasable(address(usdg), alice), 500);
        assertEq(s.releasable(address(usdg), bob), 600, "bob never withdrew, so he is owed both rounds");

        weth.mint(address(s), 10);
        assertEq(s.releasable(address(weth), keeper), 2, "weth is accounted separately");
    }

    function test_Splitter_Guards() public {
        FeeSplitter s = _splitter();
        vm.expectRevert(FeeSplitter.NotAPayee.selector);
        s.release(address(usdg), stranger);

        address[] memory p = new address[](2);
        (p[0], p[1]) = (alice, alice);
        uint256[] memory sh = new uint256[](2);
        (sh[0], sh[1]) = (1, 1);
        vm.expectRevert(FeeSplitter.DuplicatePayee.selector);
        new FeeSplitter(p, sh);

        (p[0], p[1]) = (alice, bob);
        sh[1] = 0;
        vm.expectRevert(FeeSplitter.ZeroShare.selector);
        new FeeSplitter(p, sh);

        vm.expectRevert(FeeSplitter.NoPayees.selector);
        new FeeSplitter(new address[](0), new uint256[](0));
    }

    function testFuzz_Splitter_NeverPaysOutMoreThanItReceived(uint96 a, uint96 b, uint96 c) public {
        FeeSplitter s = _splitter();
        usdg.mint(address(s), a);
        s.releaseAll(address(usdg));
        usdg.mint(address(s), b);
        s.releaseAll(address(usdg));
        usdg.mint(address(s), c);
        s.releaseAll(address(usdg));
        uint256 paid = usdg.balanceOf(alice) + usdg.balanceOf(bob) + usdg.balanceOf(keeper);
        assertLe(paid, uint256(a) + b + c);
        assertEq(paid + usdg.balanceOf(address(s)), uint256(a) + b + c, "every unit is either paid or still held");
    }
}
