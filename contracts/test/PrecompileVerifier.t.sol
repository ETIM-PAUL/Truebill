// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PrecompileVerifier} from "../src/PrecompileVerifier.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {MockPrecompile, BrokenPrecompile} from "./mocks/MockPrecompile.sol";

contract PrecompileVerifierTest is Test {
    address constant PRE = 0x0000000000000000000000000000000000000a01;
    PrecompileVerifier v;
    MockPrecompile mockLogic;

    bytes pk = new bytes(2592);
    bytes msg32 = abi.encodePacked(bytes32(uint256(7)));

    function setUp() public {
        v = new PrecompileVerifier();
        mockLogic = new MockPrecompile();
    }

    function _etchMock() internal {
        vm.etch(PRE, address(mockLogic).code);
    }

    function _etchBroken(uint8 mode) internal {
        BrokenPrecompile b = new BrokenPrecompile();
        vm.etch(PRE, address(b).code);
        // mode lives in storage slot 0 of the etched account
        vm.store(PRE, bytes32(0), bytes32(uint256(mode)));
    }

    function test_selectorMatchesLiveTestnet() public pure {
        // Confirmed on testnet with `cast call`: 0xf52bde0a.
        assertEq(bytes4(keccak256("pqcVerify(bytes,bytes,bytes)")), bytes4(0xf52bde0a));
    }

    function test_validSignatureAccepted() public {
        _etchMock();
        bytes memory sig = mockLogic.mockSign(pk, msg32);
        assertTrue(v.verify(pk, sig, msg32));
    }

    function test_invalidSignatureRejected() public {
        _etchMock();
        bytes memory sig = mockLogic.mockSign(pk, msg32);
        sig[0] = bytes1(uint8(sig[0]) ^ 1);
        assertFalse(v.verify(pk, sig, msg32));
    }

    function test_argumentsArePassedThroughUnchanged() public {
        // Wrong message / wrong key must fail: proves all three args reach the precompile.
        _etchMock();
        bytes memory sig = mockLogic.mockSign(pk, msg32);
        assertFalse(v.verify(pk, sig, abi.encodePacked(bytes32(uint256(8)))));
        bytes memory pk2 = new bytes(2592);
        pk2[0] = 0x01;
        assertFalse(v.verify(pk2, sig, msg32));
    }

    function test_inactivePrecompile_emptyReturnIsInvalid() public {
        // No code at 0x..0a01 (plain EVM): call succeeds with empty data -> must be false, not revert.
        assertEq(PRE.code.length, 0);
        assertFalse(v.verify(pk, new bytes(4627), msg32));
        _etchBroken(0);
        assertFalse(v.verify(pk, new bytes(4627), msg32));
    }

    function test_precompileRevert_isInvalidNotRevert() public {
        _etchBroken(1);
        assertFalse(v.verify(pk, new bytes(4627), msg32));
    }

    function test_malformedReturnData_isInvalid() public {
        _etchBroken(2);
        assertFalse(v.verify(pk, new bytes(4627), msg32)); // 1 byte
        _etchBroken(3);
        assertFalse(v.verify(pk, new bytes(4627), msg32)); // 64 bytes
        _etchBroken(4);
        assertFalse(v.verify(pk, new bytes(4627), msg32)); // value 2, not a bool
    }

    function test_cleanTrueReturn_isValid() public {
        _etchBroken(5);
        assertTrue(v.verify(pk, new bytes(4627), msg32));
    }

    function testFuzz_garbageInputNeverReverts(bytes calldata a, bytes calldata b, bytes calldata c) public {
        _etchMock();
        v.verify(a, b, c); // must not revert
    }

    // ----------------- BusinessRegistry wired to the precompile verifier -----------------

    function _registry() internal returns (BusinessRegistry) {
        return new BusinessRegistry(IPQCVerifier(address(v)), makeAddr("attester"));
    }

    function test_registry_registerGoodAndBadSignatureViaPrecompile() public {
        _etchMock();
        BusinessRegistry reg = _registry();
        address acme = makeAddr("acme");
        address payout = makeAddr("payout");
        bytes memory dsa = new bytes(2592);
        bytes memory kem = new bytes(1568);
        dsa[1] = 0x42;

        bytes32 d = reg.registerDigest(acme, "Acme Supplies", kem, payout, 0);
        bytes memory good = mockLogic.mockSign(dsa, abi.encodePacked(d));
        bytes memory bad = bytes.concat(good); // real copy (plain assignment aliases memory)
        bad[0] = bytes1(uint8(bad[0]) ^ 1);

        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", dsa, kem, payout, bad);

        vm.prank(acme);
        reg.register("Acme Supplies", dsa, kem, payout, good);
        assertTrue(reg.isRegistered(acme));
    }

    function test_registry_failsClosedWhenPrecompileInactive() public {
        // Chain without the precompile: nobody can register. Never an accidental accept.
        BusinessRegistry reg = _registry();
        address acme = makeAddr("acme");
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme Supplies", new bytes(2592), new bytes(1568), makeAddr("p"), new bytes(4627));
    }
}
