// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {MockPQCVerifier} from "./mocks/MockPQCVerifier.sol";

abstract contract TimelockBase is Test {
    BusinessRegistry reg;
    MockPQCVerifier mock;

    address acme = makeAddr("acme");
    address acmePayout = makeAddr("acmePayout");
    address newPayout = makeAddr("newPayout");
    address relayer = makeAddr("relayer");

    bytes dsa;
    bytes mlkem;

    event PayoutChangeRequested(address indexed account, address indexed newPayout, uint64 effectiveAt, uint256 nonce);
    event PayoutChangeCancelled(address indexed account, address indexed cancelledPayout, uint256 nonce);
    event PayoutChangeFinalized(address indexed account, address indexed oldPayout, address indexed newPayout);

    function _setUpBase() internal {
        mock = new MockPQCVerifier();
        reg = new BusinessRegistry(IPQCVerifier(address(mock)), address(this));
        dsa = _key(2592, 1);
        mlkem = _key(1568, 2);
        bytes32 d = reg.registerDigest(acme, "Acme", mlkem, acmePayout, 0);
        bytes memory sig = _mockSign(dsa, abi.encodePacked(d));
        vm.prank(acme);
        reg.register("Acme", dsa, mlkem, acmePayout, sig);
    }

    /// Pure copy of MockPQCVerifier.mockSign so building a signature is not an external call
    /// (which would swallow a following vm.prank / vm.expectRevert).
    function _mockSign(bytes memory pubkey, bytes memory message) internal pure returns (bytes memory sig) {
        sig = new bytes(4627);
        bytes32 tag = keccak256(abi.encodePacked(pubkey, message));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }

    function _key(uint256 len, uint8 seed) internal pure returns (bytes memory k) {
        k = new bytes(len);
        for (uint256 i; i < len; i++) {
            k[i] = bytes1(uint8(i) ^ seed);
        }
    }

    function _reqSig(address account, address to) internal view returns (bytes memory) {
        return _mockSign(dsa, abi.encodePacked(reg.requestPayoutDigest(account, to, reg.nonces(account))));
    }

    function _cancelSig(address account) internal view returns (bytes memory) {
        return _mockSign(dsa, abi.encodePacked(reg.cancelPayoutDigest(account, reg.nonces(account))));
    }

    function _request(address to) internal {
        bytes memory sig = _reqSig(acme, to);
        vm.prank(acme);
        reg.requestPayoutChange(to, sig);
    }

    function _payout() internal view returns (address) {
        return reg.payoutOf(acme);
    }
}

contract PayoutTimelockTest is TimelockBase {
    function setUp() public {
        _setUpBase();
        vm.warp(1_000_000);
    }

    function test_request_setsPendingKeepsCurrentPayout() public {
        bytes memory sig = _reqSig(acme, newPayout);
        uint256 nonceBefore = reg.nonces(acme);
        vm.expectEmit(true, true, false, true);
        emit PayoutChangeRequested(acme, newPayout, uint64(block.timestamp + 72 hours), nonceBefore);
        vm.prank(acme);
        reg.requestPayoutChange(newPayout, sig);

        (BusinessRegistry.Business memory b,,, bool pending) = reg.getBusiness(acme);
        assertTrue(pending);
        assertTrue(reg.hasPendingPayoutChange(acme));
        assertEq(b.pendingPayout, newPayout);
        assertEq(b.effectiveAt, block.timestamp + 72 hours);
        assertEq(b.payout, acmePayout, "current payout unchanged");
        assertEq(_payout(), acmePayout);
        assertEq(reg.nonces(acme), nonceBefore + 1);
    }

    function test_request_needsRegistrationAndValidInputs() public {
        bytes memory s = new bytes(4627);
        vm.prank(relayer);
        vm.expectRevert(BusinessRegistry.NotRegistered.selector);
        reg.requestPayoutChange(newPayout, s);

        vm.startPrank(acme);
        vm.expectRevert(BusinessRegistry.InvalidPayout.selector);
        reg.requestPayoutChange(address(0), s);
        vm.expectRevert(BusinessRegistry.SamePayout.selector);
        reg.requestPayoutChange(acmePayout, s);
        vm.expectRevert(BusinessRegistry.InvalidSignatureLength.selector);
        reg.requestPayoutChange(newPayout, new bytes(10));
        vm.stopPrank();
    }

    function test_request_rejectsSignatureForOtherPayoutOrWrongKey() public {
        bytes memory forOther = _reqSig(acme, makeAddr("other"));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.requestPayoutChange(newPayout, forOther);

        bytes memory wrongKey = _mockSign(_key(2592, 77), abi.encodePacked(reg.requestPayoutDigest(acme, newPayout, 1)));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.requestPayoutChange(newPayout, wrongKey);
    }

    function test_request_isTwoFactor_evmKeyAloneCannotRequest() public {
        // An attacker who controls the EVM account but not the ML-DSA key cannot produce a valid signature.
        bytes memory forged = new bytes(4627);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.requestPayoutChange(newPayout, forged);
        assertFalse(reg.hasPendingPayoutChange(acme));
    }

    function test_request_replayRejected() public {
        bytes memory sig = _reqSig(acme, newPayout);
        vm.prank(acme);
        reg.requestPayoutChange(newPayout, sig);
        bytes memory cs = _cancelSig(acme);
        reg.cancelPayoutChange(acme, cs);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector); // nonce moved on
        reg.requestPayoutChange(newPayout, sig);
    }

    function test_request_rejectedWhileOnePending() public {
        _request(newPayout);
        bytes memory s2 = _reqSig(acme, makeAddr("another"));
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.PayoutChangePending.selector);
        reg.requestPayoutChange(makeAddr("another"), s2);
    }

    function test_finalize_notBeforeDelay_thenAppliesAtExactlyDelay() public {
        _request(newPayout);
        uint64 at = uint64(block.timestamp + 72 hours);

        vm.warp(at - 1);
        vm.expectRevert(abi.encodeWithSelector(BusinessRegistry.PayoutChangeNotReady.selector, at));
        reg.finalizePayoutChange(acme);
        assertEq(_payout(), acmePayout);
        assertTrue(reg.hasPendingPayoutChange(acme), "still pending, invoices stay red");

        vm.warp(at);
        vm.expectEmit(true, true, true, true);
        emit PayoutChangeFinalized(acme, acmePayout, newPayout);
        vm.prank(relayer); // anyone can finalize
        reg.finalizePayoutChange(acme);

        assertEq(_payout(), newPayout);
        assertFalse(reg.hasPendingPayoutChange(acme));
        (BusinessRegistry.Business memory b,,,) = reg.getBusiness(acme);
        assertEq(b.pendingPayout, address(0));
        assertEq(b.effectiveAt, 0);
    }

    function test_finalize_withoutPendingReverts_andCannotBeRepeated() public {
        vm.expectRevert(BusinessRegistry.NoPendingPayoutChange.selector);
        reg.finalizePayoutChange(acme);
        _request(newPayout);
        vm.warp(block.timestamp + 72 hours);
        reg.finalizePayoutChange(acme);
        vm.expectRevert(BusinessRegistry.NoPendingPayoutChange.selector);
        reg.finalizePayoutChange(acme);
    }

    function test_cancel_byAnyRelayerWithValidSignature_restoresClean() public {
        _request(newPayout);
        bytes memory cs = _cancelSig(acme);
        vm.expectEmit(true, true, false, true);
        emit PayoutChangeCancelled(acme, newPayout, reg.nonces(acme));
        vm.prank(relayer); // submitted from a clean account, not the (possibly compromised) EVM account
        reg.cancelPayoutChange(acme, cs);

        assertFalse(reg.hasPendingPayoutChange(acme));
        assertEq(_payout(), acmePayout);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(BusinessRegistry.NoPendingPayoutChange.selector);
        reg.finalizePayoutChange(acme);
    }

    function test_cancel_requiresPendingValidSignatureAndRegistration() public {
        vm.expectRevert(BusinessRegistry.NotRegistered.selector);
        reg.cancelPayoutChange(relayer, new bytes(4627));
        vm.expectRevert(BusinessRegistry.NoPendingPayoutChange.selector);
        reg.cancelPayoutChange(acme, new bytes(4627));

        _request(newPayout);
        vm.prank(relayer);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.cancelPayoutChange(acme, new bytes(4627)); // an attacker cannot cancel the owner's... or anyone's request without the key
        vm.expectRevert(BusinessRegistry.InvalidSignatureLength.selector);
        reg.cancelPayoutChange(acme, new bytes(5));
        assertTrue(reg.hasPendingPayoutChange(acme));
    }

    function test_cancel_signatureCannotBeReplayedOrReusedForNextRequest() public {
        _request(newPayout);
        bytes memory cs = _cancelSig(acme);
        reg.cancelPayoutChange(acme, cs);
        _request(newPayout);
        vm.expectRevert(BusinessRegistry.BadSignature.selector); // stale nonce
        reg.cancelPayoutChange(acme, cs);
        assertTrue(reg.hasPendingPayoutChange(acme));
    }

    function test_afterFinalize_newRequestAllowedFromNewPayout() public {
        _request(newPayout);
        vm.warp(block.timestamp + 72 hours);
        reg.finalizePayoutChange(acme);
        address third = makeAddr("third");
        _request(third);
        assertEq(_payout(), newPayout);
        assertTrue(reg.hasPendingPayoutChange(acme));
        // and the old payout is now a valid (different) target again
        vm.warp(block.timestamp + 72 hours);
        reg.finalizePayoutChange(acme);
        assertEq(_payout(), third);
    }

    function test_signedActionsShareOneNonceCounter() public {
        // register used nonce 0; request uses 1; cancel uses 2; rotate must then use 3
        assertEq(reg.nonces(acme), 1);
        _request(newPayout);
        assertEq(reg.nonces(acme), 2);
        bytes memory cs = _cancelSig(acme);
        reg.cancelPayoutChange(acme, cs);
        assertEq(reg.nonces(acme), 3);
    }

    function test_payoutChangeDoesNotTouchOtherBusinesses() public {
        address globex = makeAddr("globex");
        address gp = makeAddr("gp");
        bytes memory gd = _key(2592, 9);
        bytes memory rs = _mockSign(gd, abi.encodePacked(reg.registerDigest(globex, "Globex", mlkem, gp, 0)));
        vm.prank(globex);
        reg.register("Globex", gd, mlkem, gp, rs);
        _request(newPayout);
        vm.warp(block.timestamp + 72 hours);
        reg.finalizePayoutChange(acme);
        assertEq(reg.payoutOf(globex), gp);
        assertFalse(reg.hasPendingPayoutChange(globex));
    }

    /// For any elapsed time, finalize succeeds iff the full delay has passed.
    function testFuzz_finalize_onlyAfterDelay(uint64 elapsed, address to) public {
        vm.assume(to != address(0) && to != acmePayout);
        elapsed = uint64(bound(elapsed, 0, 365 days));
        _request(to);
        vm.warp(block.timestamp + elapsed);
        if (elapsed < 72 hours) {
            vm.expectRevert();
            reg.finalizePayoutChange(acme);
            assertEq(_payout(), acmePayout);
        } else {
            reg.finalizePayoutChange(acme);
            assertEq(_payout(), to);
        }
    }
}

/// Drives random request / cancel / finalize / time sequences and checks the headline property:
/// the payout only ever changes through a finalize that happened at least 72h after its request.
contract TimelockHandler is TimelockBase {
    address public expectedPayout;
    uint256 public finalizations;
    address[] internal targets;
    uint256 public requestedAt;
    address public requestedTo;
    bool public hasPendingGhost;
    bool public violated;

    constructor(BusinessRegistry r, MockPQCVerifier m, address acct, address payout, bytes memory dsa_) {
        reg = r;
        mock = m;
        acme = acct;
        dsa = dsa_;
        expectedPayout = payout;
        targets.push(makeAddr("t0"));
        targets.push(makeAddr("t1"));
        targets.push(makeAddr("t2"));
    }

    function doRequest(uint256 i) external {
        address to = targets[i % targets.length];
        bytes memory sig = _reqSig(acme, to);
        vm.prank(acme);
        try reg.requestPayoutChange(to, sig) {
            requestedAt = block.timestamp;
            requestedTo = to;
            hasPendingGhost = true;
        } catch {}
    }

    function doCancel() external {
        bytes memory sig = _cancelSig(acme);
        try reg.cancelPayoutChange(acme, sig) {
            hasPendingGhost = false;
        } catch {}
    }

    function doFinalize() external {
        try reg.finalizePayoutChange(acme) {
            // Record, don't assert: a revert inside a handler is swallowed by the invariant runner.
            if (!hasPendingGhost || block.timestamp < requestedAt + 72 hours) violated = true;
            expectedPayout = requestedTo;
            hasPendingGhost = false;
            finalizations++;
        } catch {}
    }

    function doWarp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 5 days));
    }
}

contract PayoutTimelockInvariantTest is TimelockBase {
    TimelockHandler handler;

    function setUp() public {
        _setUpBase();
        handler = new TimelockHandler(reg, mock, acme, acmePayout, dsa);
        targetContract(address(handler));
    }

    function invariant_payoutOnlyChangesViaFinalizedRequest() public view {
        assertEq(reg.payoutOf(acme), handler.expectedPayout());
    }

    function invariant_neverFinalizedEarlyOrWithoutRequest() public view {
        assertFalse(handler.violated());
    }

    function invariant_pendingFlagMatchesGhost() public view {
        assertEq(reg.hasPendingPayoutChange(acme), handler.hasPendingGhost());
    }
}
