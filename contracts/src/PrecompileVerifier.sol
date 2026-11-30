// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPQCVerifier} from "./interfaces/IPQCVerifier.sol";

/// @title PrecompileVerifier
/// @notice IPQCVerifier backed by QoreChain's ML-DSA-87 verification precompile
/// (`pqcVerify`, address 0x...0a01, testnet only at time of writing).
/// @dev Fail-closed: anything other than a clean 32-byte `true` is "invalid".
/// This matters because an inactive precompile address "succeeds" with EMPTY
/// return data; a naive `abi.decode` would revert, and a naive success check
/// would wrongly accept. Selector 0xf52bde0a was confirmed against the live
/// testnet (good signature -> true, tampered -> false, garbage -> false).
contract PrecompileVerifier is IPQCVerifier {
    address public constant PQC_VERIFY = 0x0000000000000000000000000000000000000a01;

    function verify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid)
    {
        (bool ok, bytes memory ret) = PQC_VERIFY.staticcall(
            abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", pubkey, signature, message)
        );
        if (!ok || ret.length != 32) return false;
        return abi.decode(ret, (uint256)) == 1;
    }
}
