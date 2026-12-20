// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {Claudeus} from "../src/Claudeus.sol";
import {Mainnet} from "./Mainnet.sol";

/// @notice Deploys the Claudeus engine on Robinhood Chain. Run through ./deploy.sh, which checks the node, the
///         nonce and the balance first, asks for confirmation, and records the result.
///
///   OWNER, TREASURY, FEE_BPS  optional overrides (default: script/Mainnet.sol, the owner's claudeus-deployer address,
///                             fee 1000 = 10% of profit)
contract Deploy is Script {
    function run() external returns (Claudeus engine) {
        address owner = vm.envOr("OWNER", Mainnet.OWNER);
        address treasury = vm.envOr("TREASURY", Mainnet.TREASURY);
        uint256 feeBps = vm.envOr("FEE_BPS", uint256(Mainnet.FEE_BPS));

        require(block.chainid == Mainnet.CHAIN_ID, "not Robinhood Chain (4663)");
        require(feeBps <= 2000, "FEE_BPS above the 2000 cap");
        require(owner != address(0) && treasury != address(0), "zero owner or treasury");
        require(Mainnet.FACTORY.code.length > 0, "no Uniswap v3 factory at the configured address");
        require(
            Mainnet.USDG.code.length > 0 && Mainnet.WETH.code.length > 0, "no USDG or WETH at the configured address"
        );

        vm.startBroadcast();
        engine = new Claudeus(
            Mainnet.FACTORY, Mainnet.USDG, Mainnet.WETH, Mainnet.STOCK_CODEHASH, owner, treasury, uint16(feeBps)
        );
        vm.stopBroadcast();

        console2.log("Claudeus", address(engine));
        console2.log("owner     ", owner);
        console2.log("treasury  ", treasury);
        console2.log("feeBps    ", feeBps);
    }
}
