// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPQCVerifier} from "./interfaces/IPQCVerifier.sol";

/// @title BusinessRegistry
/// @notice One on-chain identity per business: an ML-DSA-87 signing key, an
/// ML-KEM-1024 encryption key and a payout address, bound together by a
/// signature from the ML-DSA-87 key that is verified on chain.
/// @dev Phase 4 scope: register, rotate encryption key, getters, events,
/// attester badge. The payout timelock (request / cancel / finalize) is
/// Phase 11; its storage fields exist now so the layout does not change.
contract BusinessRegistry {
    // ---------------------------------------------------------------- types

    struct Business {
        string name;
        bytes mldsaPubKey; // 2592 bytes
        bytes mlkemPubKey; // 1568 bytes
        address payout;
        address pendingPayout; // Phase 11
        uint64 effectiveAt; // Phase 11
        uint64 registeredAt;
        uint8 verifiedLevel; // 0 = unverified
    }

    // ------------------------------------------------------------ constants

    uint256 public constant MLDSA_PUBKEY_LENGTH = 2592;
    uint256 public constant MLDSA_SIG_LENGTH = 4627;
    uint256 public constant MLKEM_PUBKEY_LENGTH = 1568;
    uint256 public constant MAX_NAME_LENGTH = 64;

    bytes32 public constant REGISTER_TYPEHASH = keccak256("TrueBill.BusinessRegistry.Register.v1");
    bytes32 public constant ROTATE_TYPEHASH = keccak256("TrueBill.BusinessRegistry.RotateEncryptionKey.v1");

    // -------------------------------------------------------------- storage

    IPQCVerifier public immutable verifier;
    address public owner;
    address public attester;

    mapping(address => Business) private _businesses;
    /// @notice Next nonce an account must sign. Incremented by every signed action.
    mapping(address => uint256) public nonces;

    // --------------------------------------------------------------- events

    event BusinessRegistered(
        address indexed account, string name, bytes mldsaPubKey, bytes mlkemPubKey, address payout
    );
    event EncryptionKeyRotated(address indexed account, bytes newMlkemPubKey, uint256 nonce);
    event VerifiedSet(address indexed account, uint8 level);
    event AttesterChanged(address indexed attester);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // --------------------------------------------------------------- errors

    error AlreadyRegistered();
    error NotRegistered();
    error InvalidName();
    error InvalidPayout();
    error InvalidMldsaKey();
    error InvalidMlkemKey();
    error InvalidSignatureLength();
    error BadSignature();
    error NotAttester();
    error NotOwner();
    error ZeroAddress();

    // ---------------------------------------------------------- constructor

    constructor(IPQCVerifier verifier_, address attester_) {
        if (address(verifier_) == address(0)) revert ZeroAddress();
        verifier = verifier_;
        owner = msg.sender;
        attester = attester_;
        emit OwnershipTransferred(address(0), msg.sender);
        emit AttesterChanged(attester_);
    }

    // ------------------------------------------------------------- register

    /// @notice Registers `msg.sender` as a business.
    /// @param bindingSig ML-DSA-87 signature by `mldsaPubKey` over
    /// `registerDigest(msg.sender, name, mlkemPubKey, payout, nonces[msg.sender])`.
    function register(
        string calldata name,
        bytes calldata mldsaPubKey,
        bytes calldata mlkemPubKey,
        address payout,
        bytes calldata bindingSig
    ) external {
        if (_businesses[msg.sender].registeredAt != 0) revert AlreadyRegistered();
        uint256 nameLen = bytes(name).length;
        if (nameLen == 0 || nameLen > MAX_NAME_LENGTH) revert InvalidName();
        if (payout == address(0)) revert InvalidPayout();
        if (mldsaPubKey.length != MLDSA_PUBKEY_LENGTH) revert InvalidMldsaKey();
        if (mlkemPubKey.length != MLKEM_PUBKEY_LENGTH) revert InvalidMlkemKey();
        if (bindingSig.length != MLDSA_SIG_LENGTH) revert InvalidSignatureLength();

        uint256 nonce = nonces[msg.sender];
        bytes32 digest = registerDigest(msg.sender, name, mlkemPubKey, payout, nonce);
        if (!verifier.verify(mldsaPubKey, bindingSig, abi.encodePacked(digest))) revert BadSignature();

        // Effects (the verifier call above is a view call to a fixed address).
        nonces[msg.sender] = nonce + 1;
        Business storage b = _businesses[msg.sender];
        b.name = name;
        b.mldsaPubKey = mldsaPubKey;
        b.mlkemPubKey = mlkemPubKey;
        b.payout = payout;
        b.registeredAt = uint64(block.timestamp);

        emit BusinessRegistered(msg.sender, name, mldsaPubKey, mlkemPubKey, payout);
    }

    // --------------------------------------------------------------- rotate

    /// @notice Replaces the caller's ML-KEM-1024 key.
    /// @param sig ML-DSA-87 signature by the registered key over
    /// `rotateDigest(msg.sender, newMlkemKey, nonces[msg.sender])`.
    function rotateEncryptionKey(bytes calldata newMlkemKey, bytes calldata sig) external {
        Business storage b = _businesses[msg.sender];
        if (b.registeredAt == 0) revert NotRegistered();
        if (newMlkemKey.length != MLKEM_PUBKEY_LENGTH) revert InvalidMlkemKey();
        if (sig.length != MLDSA_SIG_LENGTH) revert InvalidSignatureLength();

        uint256 nonce = nonces[msg.sender];
        bytes32 digest = rotateDigest(msg.sender, newMlkemKey, nonce);
        if (!verifier.verify(b.mldsaPubKey, sig, abi.encodePacked(digest))) revert BadSignature();

        nonces[msg.sender] = nonce + 1;
        b.mlkemPubKey = newMlkemKey;

        emit EncryptionKeyRotated(msg.sender, newMlkemKey, nonce);
    }

    // ----------------------------------------------------------- attestation

    /// @notice Optional KYB badge, set by the attester role. Level 0 clears it.
    function setVerified(address account, uint8 level) external {
        if (msg.sender != attester) revert NotAttester();
        if (_businesses[account].registeredAt == 0) revert NotRegistered();
        _businesses[account].verifiedLevel = level;
        emit VerifiedSet(account, level);
    }

    function setAttester(address newAttester) external {
        if (msg.sender != owner) revert NotOwner();
        attester = newAttester;
        emit AttesterChanged(newAttester);
    }

    function transferOwnership(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ---------------------------------------------------------------- views

    function isRegistered(address account) external view returns (bool) {
        return _businesses[account].registeredAt != 0;
    }

    /// @notice Everything an app or agent needs about a business.
    /// `verified` is true when an attester has set a non-zero level.
    function getBusiness(address account)
        external
        view
        returns (Business memory business, bool registered, bool verified, bool hasPendingPayoutChange)
    {
        business = _businesses[account];
        registered = business.registeredAt != 0;
        verified = business.verifiedLevel != 0;
        hasPendingPayoutChange = business.effectiveAt != 0;
    }

    /// @notice The registered ML-DSA-87 public key; empty if not registered.
    function mldsaKeyOf(address account) external view returns (bytes memory) {
        return _businesses[account].mldsaPubKey;
    }

    /// @notice Current payout address; zero if not registered. Payment code
    /// must read this and nothing else (see InvoiceAnchor, Phase 8).
    function payoutOf(address account) external view returns (address) {
        return _businesses[account].payout;
    }

    // -------------------------------------------------------------- digests

    /// @notice The 32-byte message the ML-DSA-87 key signs to register.
    /// Binds chain, this contract, account, name, encryption key, payout and nonce.
    function registerDigest(
        address account,
        string calldata name,
        bytes calldata mlkemPubKey,
        address payout,
        uint256 nonce
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                REGISTER_TYPEHASH,
                block.chainid,
                address(this),
                account,
                keccak256(bytes(name)),
                keccak256(mlkemPubKey),
                payout,
                nonce
            )
        );
    }

    /// @notice The 32-byte message the ML-DSA-87 key signs to rotate its encryption key.
    function rotateDigest(address account, bytes calldata newMlkemKey, uint256 nonce)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(ROTATE_TYPEHASH, block.chainid, address(this), account, keccak256(newMlkemKey), nonce)
        );
    }
}
