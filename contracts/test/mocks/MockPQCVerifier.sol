// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPQCVerifier} from "../../src/interfaces/IPQCVerifier.sol";

/// @dev Test double. A "signature" is valid iff it is `mockSign(pubkey, message)`
/// padded to 4627 bytes. Real ML-DSA-87 verification is exercised in Phase 5.
contract MockPQCVerifier is IPQCVerifier {
    function mockSign(bytes memory pubkey, bytes memory message) public pure returns (bytes memory sig) {
        sig = new bytes(4627);
        bytes32 tag = keccak256(abi.encodePacked(pubkey, message));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }

    function verify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        pure
        returns (bool)
    {
        return keccak256(signature) == keccak256(mockSign(pubkey, message));
    }
}
