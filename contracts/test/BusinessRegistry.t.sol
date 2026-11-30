// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {MockPQCVerifier} from "./mocks/MockPQCVerifier.sol";

contract BusinessRegistryTest is Test {
    BusinessRegistry reg;
    MockPQCVerifier mock;

    address acme = makeAddr("acme");
    address acmePayout = makeAddr("acmePayout");
    address attester = makeAddr("attester");
    address stranger = makeAddr("stranger");

    bytes mldsaKey;
    bytes mlkemKey;

    event BusinessRegistered(
        address indexed account, string name, bytes mldsaPubKey, bytes mlkemPubKey, address payout
    );
    event EncryptionKeyRotated(address indexed account, bytes newMlkemPubKey, uint256 nonce);
    event VerifiedSet(address indexed account, uint8 level);

    function setUp() public {
        mock = new MockPQCVerifier();
        reg = new BusinessRegistry(IPQCVerifier(address(mock)), attester);
        mldsaKey = _key(2592, 1);
        mlkemKey = _key(1568, 2);
    }

    // ------------------------------------------------------------- helpers

    function _key(uint256 len, uint8 seed) internal pure returns (bytes memory k) {
        k = new bytes(len);
        for (uint256 i; i < len; i++) {
            k[i] = bytes1(uint8(i) ^ seed);
        }
    }

    function _registerSig(address account, string memory name, bytes memory mlkem, address payout, bytes memory dsa)
        internal
        view
        returns (bytes memory)
    {
        bytes32 d = reg.registerDigest(account, name, mlkem, payout, reg.nonces(account));
        return mock.mockSign(dsa, abi.encodePacked(d));
    }

    function _register() internal {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.prank(acme);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function _rotateSig(address account, bytes memory newKey, bytes memory dsa) internal view returns (bytes memory) {
        bytes32 d = reg.rotateDigest(account, newKey, reg.nonces(account));
        return mock.mockSign(dsa, abi.encodePacked(d));
    }

    // ------------------------------------------------------------ register

    function test_register_storesRecordAndEmits() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.expectEmit(true, false, false, true, address(reg));
        emit BusinessRegistered(acme, "Acme Supplies", mldsaKey, mlkemKey, acmePayout);
        vm.warp(1_800_000_000);
        vm.prank(acme);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);

        (BusinessRegistry.Business memory b, bool registered, bool verified, bool pending) = reg.getBusiness(acme);
        assertTrue(registered);
        assertFalse(verified);
        assertFalse(pending);
        assertEq(b.name, "Acme Supplies");
        assertEq(b.mldsaPubKey, mldsaKey);
        assertEq(b.mlkemPubKey, mlkemKey);
        assertEq(b.payout, acmePayout);
        assertEq(b.pendingPayout, address(0));
        assertEq(b.effectiveAt, 0);
        assertEq(b.registeredAt, 1_800_000_000);
        assertEq(reg.payoutOf(acme), acmePayout);
        assertTrue(reg.isRegistered(acme));
        assertEq(reg.nonces(acme), 1);
    }

    function test_getBusiness_unregistered() public view {
        (, bool registered,,) = reg.getBusiness(stranger);
        assertFalse(registered);
        assertEq(reg.payoutOf(stranger), address(0));
        assertFalse(reg.isRegistered(stranger));
    }

    function test_register_revertsIfAlreadyRegistered() public {
        _register();
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.AlreadyRegistered.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_revertsOnBadSignature() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        sig[100] = bytes1(uint8(sig[100]) ^ 1);
        // The mock only tags the first 32 bytes; corrupt there to be a bad sig.
        sig[0] = bytes1(uint8(sig[0]) ^ 1);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_revertsIfSignedByDifferentKey() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, _key(2592, 9));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_bindingCoversEveryField() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.startPrank(acme);
        // tampered name
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplier", mldsaKey, mlkemKey, acmePayout, sig);
        // tampered payout (the scammer's address)
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, stranger, sig);
        // tampered encryption key
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, _key(1568, 7), acmePayout, sig);
        vm.stopPrank();
    }

    function test_register_signatureBoundToAccount() public {
        // A valid binding for `acme` cannot be used by another account.
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.prank(stranger);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_signatureBoundToChain() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.chainId(block.chainid + 1);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_signatureBoundToContract() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        BusinessRegistry other = new BusinessRegistry(IPQCVerifier(address(mock)), attester);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        other.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    function test_register_inputValidation() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.startPrank(acme);
        vm.expectRevert(BusinessRegistry.InvalidName.selector);
        reg.register("", mldsaKey, mlkemKey, acmePayout, sig);
        vm.expectRevert(BusinessRegistry.InvalidName.selector);
        reg.register(string(new bytes(65)), mldsaKey, mlkemKey, acmePayout, sig);
        vm.expectRevert(BusinessRegistry.InvalidPayout.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, address(0), sig);
        vm.expectRevert(BusinessRegistry.InvalidMldsaKey.selector);
        reg.register("Acme Supplies", _key(2591, 1), mlkemKey, acmePayout, sig);
        vm.expectRevert(BusinessRegistry.InvalidMlkemKey.selector);
        reg.register("Acme Supplies", mldsaKey, _key(1567, 2), acmePayout, sig);
        vm.expectRevert(BusinessRegistry.InvalidSignatureLength.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, new bytes(4626));
        vm.stopPrank();
    }

    function test_register_maxLengthNameOk() public {
        string memory name = string(new bytes(64));
        bytes memory raw = bytes(name);
        for (uint256 i; i < 64; i++) {
            raw[i] = "a";
        }
        name = string(raw);
        bytes memory sig = _registerSig(acme, name, mlkemKey, acmePayout, mldsaKey);
        vm.prank(acme);
        reg.register(name, mldsaKey, mlkemKey, acmePayout, sig);
        assertTrue(reg.isRegistered(acme));
    }

    // -------------------------------------------------------------- rotate

    function test_rotate_replacesKeyBumpsNonceAndEmits() public {
        _register();
        bytes memory newKey = _key(1568, 33);
        bytes memory sig = _rotateSig(acme, newKey, mldsaKey);
        vm.expectEmit(true, false, false, true, address(reg));
        emit EncryptionKeyRotated(acme, newKey, 1);
        vm.prank(acme);
        reg.rotateEncryptionKey(newKey, sig);

        (BusinessRegistry.Business memory b,,,) = reg.getBusiness(acme);
        assertEq(b.mlkemPubKey, newKey);
        assertEq(b.mldsaPubKey, mldsaKey); // signing key unchanged
        assertEq(b.payout, acmePayout); // payout unchanged
        assertEq(reg.nonces(acme), 2);
    }

    function test_rotate_replayRejected() public {
        _register();
        bytes memory newKey = _key(1568, 33);
        bytes memory sig = _rotateSig(acme, newKey, mldsaKey);
        vm.startPrank(acme);
        reg.rotateEncryptionKey(newKey, sig);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.rotateEncryptionKey(newKey, sig); // same sig, stale nonce
        vm.stopPrank();
    }

    function test_rotate_registerSignatureCannotBeReusedAsRotate() public {
        // Domain separation: signatures for different actions never cross over.
        _register();
        bytes memory newKey = _key(1568, 33);
        bytes32 wrong = reg.registerDigest(acme, "Acme Supplies", newKey, acmePayout, reg.nonces(acme));
        bytes memory sig = mock.mockSign(mldsaKey, abi.encodePacked(wrong));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.rotateEncryptionKey(newKey, sig);
    }

    function test_rotate_requiresRegistration() public {
        vm.prank(stranger);
        vm.expectRevert(BusinessRegistry.NotRegistered.selector);
        reg.rotateEncryptionKey(mlkemKey, new bytes(4627));
    }

    function test_rotate_wrongSignerRejected() public {
        _register();
        bytes memory newKey = _key(1568, 33);
        bytes memory sig = _rotateSig(acme, newKey, _key(2592, 9));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.rotateEncryptionKey(newKey, sig);
    }

    function test_rotate_cannotSwapInDifferentKeyThanSigned() public {
        _register();
        bytes memory sig = _rotateSig(acme, _key(1568, 33), mldsaKey);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.rotateEncryptionKey(_key(1568, 34), sig);
    }

    function test_rotate_inputValidation() public {
        _register();
        vm.startPrank(acme);
        vm.expectRevert(BusinessRegistry.InvalidMlkemKey.selector);
        reg.rotateEncryptionKey(_key(10, 1), new bytes(4627));
        vm.expectRevert(BusinessRegistry.InvalidSignatureLength.selector);
        reg.rotateEncryptionKey(mlkemKey, new bytes(5));
        vm.stopPrank();
    }

    function test_rotate_onlyCallerOwnRecord() public {
        _register();
        // Another registered business cannot rotate Acme's key: msg.sender is the account.
        address other = makeAddr("other");
        bytes memory otherDsa = _key(2592, 5);
        bytes memory rsig = mock.mockSign(
            otherDsa, abi.encodePacked(reg.registerDigest(other, "Other", mlkemKey, other, 0))
        );
        vm.prank(other);
        reg.register("Other", otherDsa, mlkemKey, other, rsig);

        bytes memory newKey = _key(1568, 33);
        bytes memory sig = _rotateSig(other, newKey, otherDsa);
        vm.prank(other);
        reg.rotateEncryptionKey(newKey, sig);
        (BusinessRegistry.Business memory acmeB,,,) = reg.getBusiness(acme);
        assertEq(acmeB.mlkemPubKey, mlkemKey);
    }

    // --------------------------------------------------------- attestation

    function test_setVerified_byAttesterOnly() public {
        _register();
        vm.prank(stranger);
        vm.expectRevert(BusinessRegistry.NotAttester.selector);
        reg.setVerified(acme, 1);

        vm.expectEmit(true, false, false, true, address(reg));
        emit VerifiedSet(acme, 2);
        vm.prank(attester);
        reg.setVerified(acme, 2);
        (BusinessRegistry.Business memory b,, bool verified,) = reg.getBusiness(acme);
        assertTrue(verified);
        assertEq(b.verifiedLevel, 2);

        vm.prank(attester);
        reg.setVerified(acme, 0);
        (,, verified,) = reg.getBusiness(acme);
        assertFalse(verified);
    }

    function test_setVerified_unregisteredReverts() public {
        vm.prank(attester);
        vm.expectRevert(BusinessRegistry.NotRegistered.selector);
        reg.setVerified(stranger, 1);
    }

    function test_adminFunctions() public {
        vm.prank(stranger);
        vm.expectRevert(BusinessRegistry.NotOwner.selector);
        reg.setAttester(stranger);

        reg.setAttester(stranger);
        assertEq(reg.attester(), stranger);

        vm.expectRevert(BusinessRegistry.ZeroAddress.selector);
        reg.transferOwnership(address(0));
        reg.transferOwnership(stranger);
        assertEq(reg.owner(), stranger);
        vm.expectRevert(BusinessRegistry.NotOwner.selector);
        reg.setAttester(acme);
    }

    function test_constructor_rejectsZeroVerifier() public {
        vm.expectRevert(BusinessRegistry.ZeroAddress.selector);
        new BusinessRegistry(IPQCVerifier(address(0)), attester);
    }

    // ---------------------------------------------------------------- fuzz

    /// Any signature other than the exact valid one is rejected on register.
    function testFuzz_register_randomSignatureRejected(bytes32 junk) public {
        bytes memory sig = new bytes(4627);
        assembly {
            mstore(add(sig, 32), junk)
        }
        bytes memory good = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.assume(keccak256(sig) != keccak256(good));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
    }

    /// Any change to the signed payout invalidates the binding.
    function testFuzz_register_payoutBound(address signedPayout, address submittedPayout) public {
        vm.assume(signedPayout != address(0) && submittedPayout != address(0) && signedPayout != submittedPayout);
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, signedPayout, mldsaKey);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", mldsaKey, mlkemKey, submittedPayout, sig);
    }

    /// Valid registration works for any account, name and payout; record round-trips.
    function testFuzz_register_roundTrip(address account, string calldata name, address payout) public {
        vm.assume(account != address(0) && payout != address(0));
        vm.assume(bytes(name).length > 0 && bytes(name).length <= 64);
        bytes memory sig = mock.mockSign(
            mldsaKey, abi.encodePacked(reg.registerDigest(account, name, mlkemKey, payout, 0))
        );
        vm.prank(account);
        reg.register(name, mldsaKey, mlkemKey, payout, sig);
        (BusinessRegistry.Business memory b, bool registered,,) = reg.getBusiness(account);
        assertTrue(registered);
        assertEq(b.name, name);
        assertEq(b.payout, payout);
        assertEq(reg.nonces(account), 1);
    }

    /// Digests are unique per nonce and per chain.
    function testFuzz_digest_nonceAndChainSeparated(uint256 n1, uint256 n2, uint64 otherChain) public {
        vm.assume(n1 != n2 && otherChain != block.chainid);
        bytes32 a = reg.rotateDigest(acme, mlkemKey, n1);
        assertTrue(a != reg.rotateDigest(acme, mlkemKey, n2));
        vm.chainId(otherChain);
        assertTrue(a != reg.rotateDigest(acme, mlkemKey, n1));
    }

    // ----------------------------------------------------------------- gas

    function test_gas_register() public {
        bytes memory sig = _registerSig(acme, "Acme Supplies", mlkemKey, acmePayout, mldsaKey);
        vm.prank(acme);
        uint256 g = gasleft();
        reg.register("Acme Supplies", mldsaKey, mlkemKey, acmePayout, sig);
        emit log_named_uint("register gas (mock verifier)", g - gasleft());
    }
}

/// Cross-language golden vectors: the SAME constants are asserted in app/src/lib/binding.test.ts
/// (computed independently with `cast`). If either side drifts, every registration would revert.
contract BusinessRegistryGoldenTest is Test {
    function test_goldenDigests() public {
        address registry = 0x5555555555555555555555555555555555555555;
        MockPQCVerifier mock = new MockPQCVerifier();
        deployCodeTo("BusinessRegistry.sol", abi.encode(address(mock), address(0xA7)), registry);
        vm.chainId(9800);

        bytes memory kem = new bytes(1568);
        for (uint256 i; i < 1568; i++) {
            kem[i] = bytes1(uint8(i));
        }
        address acct = 0x1111111111111111111111111111111111111111;
        address payout = 0x3333333333333333333333333333333333333333;

        assertEq(
            BusinessRegistry(registry).registerDigest(acct, "Acme Supplies", kem, payout, 0),
            0x010a1c3ed27062106b1622f2214662e85c262d0a53b37bccb85cf43ce074c027
        );
        assertEq(
            BusinessRegistry(registry).rotateDigest(acct, kem, 1),
            0x590f87a09c560c1e5e9d37eb9cdf33728052205a39b66fc586fc94bff8112ddd
        );
        address newPayout = 0x4444444444444444444444444444444444444444;
        assertEq(
            BusinessRegistry(registry).requestPayoutDigest(acct, newPayout, 2),
            0x2c1b1fdd732ab35755bd1c8a25e56d59b9749451aba3ec5e081ee7307eb49b84
        );
        assertEq(
            BusinessRegistry(registry).cancelPayoutDigest(acct, 3),
            0xbbc406b0c771fca435fe3e6064ceec6e8adab689c4445cd4e50c84225322fa2b
        );
    }
}
