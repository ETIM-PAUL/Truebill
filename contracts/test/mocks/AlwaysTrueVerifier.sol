// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPQCVerifier} from "../../src/interfaces/IPQCVerifier.sol";

/// @dev TEST ONLY. Accepts every signature. Used to run the real contracts on a local anvil chain
/// (which has no PQC precompile) for the agent's integration test. The agent's own checks still verify
/// the ML-DSA-87 signatures off chain with the real library. NEVER deploy this.
contract AlwaysTrueVerifier is IPQCVerifier {
    function verify(bytes calldata, bytes calldata, bytes calldata) external pure returns (bool) {
        return true;
    }
}
