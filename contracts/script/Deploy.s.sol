// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {PrecompileVerifier} from "../src/PrecompileVerifier.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {IBusinessRegistry} from "../src/interfaces/IBusinessRegistry.sol";
import {InvoiceAnchor, IERC20Minimal} from "../src/InvoiceAnchor.sol";

/// Deploys PrecompileVerifier + BusinessRegistry + InvoiceAnchor to QoreChain testnet.
///
///   export PRIVATE_KEY=0x...          # a funded TESTNET account (never a mainnet key)
///   export ATTESTER=0x...             # optional; defaults to the deployer
///   export PAY_TOKEN=0x...            # optional; defaults to testnet fUSD
///   forge script script/Deploy.s.sol --rpc-url qore_testnet --broadcast --legacy --slow
///
/// The deployer account needs a registered ML-DSA key and an open EVM window first
/// (see docs: native-lane registration). Record the printed addresses in the README.
contract Deploy is Script {
    function run() external returns (BusinessRegistry registry, PrecompileVerifier verifier, InvoiceAnchor invoices) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address attester = vm.envOr("ATTESTER", deployer);
        address payToken = vm.envOr("PAY_TOKEN", address(0x97143B771D34ddb9130b807b135Ae675A5a963CA));
        require(block.chainid == 9800, "not QoreChain testnet (9800)");

        vm.startBroadcast(pk);
        verifier = new PrecompileVerifier();
        registry = new BusinessRegistry(IPQCVerifier(address(verifier)), attester);
        invoices = new InvoiceAnchor(
            IBusinessRegistry(address(registry)), IPQCVerifier(address(verifier)), IERC20Minimal(payToken)
        );
        vm.stopBroadcast();

        console.log("PrecompileVerifier:", address(verifier));
        console.log("BusinessRegistry:  ", address(registry));
        console.log("InvoiceAnchor:    ", address(invoices));
        console.log("Pay token:        ", payToken);
        console.log("Attester:          ", attester);
    }
}
