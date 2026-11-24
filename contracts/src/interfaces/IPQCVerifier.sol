// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Verifies an ML-DSA-87 signature. In production this is backed by
/// QoreChain's PQC verification precompile (Phase 5); tests use a mock.
interface IPQCVerifier {
    /// @return valid true only if `signature` is a valid ML-DSA-87 signature
    /// of `message` under `pubkey`. Must never revert for malformed input.
    function verify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);
}
