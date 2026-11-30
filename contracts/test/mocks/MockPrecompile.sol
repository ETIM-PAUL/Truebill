// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Etched at 0x...0a01 in tests. Valid iff signature == mockSign(pubkey, message).
contract MockPrecompile {
    function mockSign(bytes memory pubkey, bytes memory message) public pure returns (bytes memory sig) {
        sig = new bytes(4627);
        bytes32 tag = keccak256(abi.encodePacked(pubkey, message));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        pure
        returns (bool)
    {
        return keccak256(signature) == keccak256(mockSign(pubkey, message));
    }
}

/// @dev Behaviours of a misbehaving / inactive precompile, selected by `mode`.
contract BrokenPrecompile {
    uint8 public mode; // 0 empty ok, 1 revert, 2 short return, 3 long return, 4 value 2, 5 value 1 (true)

    function setMode(uint8 m) external {
        mode = m;
    }

    fallback() external {
        uint8 m = mode;
        if (m == 1) revert("boom");
        if (m == 2) {
            assembly {
                mstore(0, 1)
                return(31, 1)
            }
        }
        if (m == 3) {
            assembly {
                mstore(0, 1)
                mstore(32, 1)
                return(0, 64)
            }
        }
        if (m == 4) {
            assembly {
                mstore(0, 2)
                return(0, 32)
            }
        }
        if (m == 5) {
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
        // m == 0: success with empty return data, like an inactive address
    }
}
