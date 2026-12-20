// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {Claudeus} from "../src/Claudeus.sol";
import {Mainnet} from "./Mainnet.sol";

/// @notice Deploys the engine with the mainnet constructor arguments inside forge's own EVM (no node, nothing sent)
///         and writes its runtime code to out/engine-runtime.hex. The immutables (factory, usdg, weth, STOCK_CODEHASH)
///         are baked into that code, so it is byte for byte what the mainnet deploy will hold. tools/abi.mjs turns it
///         into js/engine-code.js; script/fork-e2e.sh checks it against a real deployment on an anvil fork.
///
///   forge script script/Runtime.s.sol:Runtime
contract Runtime is Script {
    function run() external {
        Claudeus engine = new Claudeus(
            Mainnet.FACTORY,
            Mainnet.USDG,
            Mainnet.WETH,
            Mainnet.STOCK_CODEHASH,
            Mainnet.OWNER,
            Mainnet.TREASURY,
            Mainnet.FEE_BPS
        );
        vm.writeFile("out/engine-runtime.hex", vm.toString(address(engine).code));
    }
}
