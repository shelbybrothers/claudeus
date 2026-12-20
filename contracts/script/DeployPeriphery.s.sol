// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {ClaudeusRunner, ClaudeusDesk, FeeSplitter, IClaudeus} from "../src/ClaudeusPeriphery.sol";
import {Mainnet} from "./Mainnet.sol";

/// @notice Deploys the Claudeus periphery next to the LIVE engine on Robinhood Chain. Run through
///         ./deploy-periphery.sh, which checks the node, the nonce and the balance, simulates, asks for
///         confirmation, reads everything back and submits the source to Sourcify.
///
///   ENGINE        the deployed Claudeus engine (required; ./deploy-periphery.sh reads it from deployments.json)
///   DESK_OWNER    who owns the desk and receives its share (default: script/Mainnet.sol OWNER)
///   BOUNTY_BPS    share of each desk cycle credited to whoever ran it (default 2000 = 20%, cap 5000)
///   SPLIT_PAYEES  comma separated payees for the fee splitter. Unset: no splitter is deployed.
///   SPLIT_SHARES  comma separated shares, same order and length as SPLIT_PAYEES
///   ONLY          runner | desk | splitter to deploy just one (default: all that are configured)
contract DeployPeriphery is Script {
    function run() external returns (ClaudeusRunner runner, ClaudeusDesk desk, FeeSplitter splitter) {
        address engine = vm.envAddress("ENGINE");
        address deskOwner = vm.envOr("DESK_OWNER", Mainnet.OWNER);
        uint256 bountyBps = vm.envOr("BOUNTY_BPS", uint256(2000));
        string memory only = vm.envOr("ONLY", string(""));

        require(block.chainid == Mainnet.CHAIN_ID, "not Robinhood Chain (4663)");
        require(engine.code.length > 0, "no engine at ENGINE");
        require(IClaudeus(engine).feeBps() <= 2000, "ENGINE does not answer like Claudeus");
        require(bountyBps <= 5000, "BOUNTY_BPS above the 5000 cap");
        require(deskOwner != address(0), "zero DESK_OWNER");

        bool all = bytes(only).length == 0;
        bool wantRunner = all || _eq(only, "runner");
        bool wantDesk = all || _eq(only, "desk");
        bool wantSplitter = (all || _eq(only, "splitter")) && vm.envExists("SPLIT_PAYEES");

        address[] memory payees;
        uint256[] memory shares;
        if (wantSplitter) {
            payees = vm.envAddress("SPLIT_PAYEES", ",");
            shares = vm.envUint("SPLIT_SHARES", ",");
            require(payees.length == shares.length && payees.length > 0, "SPLIT_PAYEES and SPLIT_SHARES differ");
        }

        vm.startBroadcast();
        if (wantRunner) runner = new ClaudeusRunner(engine);
        if (wantDesk) desk = new ClaudeusDesk(engine, deskOwner, uint16(bountyBps));
        if (wantSplitter) splitter = new FeeSplitter(payees, shares);
        vm.stopBroadcast();

        console2.log("engine     ", engine);
        if (wantRunner) console2.log("ClaudeusRunner ", address(runner));
        if (wantDesk) {
            console2.log("ClaudeusDesk   ", address(desk));
            console2.log("deskOwner  ", deskOwner);
            console2.log("bountyBps  ", bountyBps);
        }
        if (wantSplitter) {
            console2.log("FeeSplitter", address(splitter));
            for (uint256 i; i < payees.length; ++i) {
                console2.log("  payee    ", payees[i], shares[i]);
            }
        }
    }

    function _eq(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
