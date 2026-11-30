// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {InvoiceAnchor, IERC20Minimal} from "../src/InvoiceAnchor.sol";
import {PrecompileVerifier} from "../src/PrecompileVerifier.sol";
import {IBusinessRegistry} from "../src/interfaces/IBusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {MockPQCVerifier} from "./mocks/MockPQCVerifier.sol";
import {MockERC20} from "./mocks/MockTokens.sol";
import {BrokenPrecompile} from "./mocks/MockPrecompile.sol";

// Phase 15: fuzz + invariant assurance for the properties the whole product rests on.

abstract contract AssuranceBase is Test {
    /// Pure copy of MockPQCVerifier.mockSign (no external call, so it cannot swallow a following prank/expectRevert).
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
}

// ------------------------------------------------------------------ PrecompileVerifier

contract PrecompileVerifierFuzzTest is Test {
    address constant PRE = 0x0000000000000000000000000000000000000a01;
    PrecompileVerifier v;

    function setUp() public {
        v = new PrecompileVerifier();
        vm.etch(PRE, address(new BrokenPrecompile()).code); // any code; every call's result is overridden below
    }

    /// Whatever the precompile returns, `true` requires EXACTLY one 32-byte word equal to 1. Nothing else is valid.
    function testFuzz_onlyAnExact32ByteOneIsValid(bytes calldata ret) public {
        vm.mockCall(PRE, bytes(""), ret);
        bool expected = ret.length == 32 && uint256(bytes32(ret)) == 1;
        assertEq(v.verify(hex"01", hex"02", hex"03"), expected);
    }

    function testFuzz_aRevertingPrecompileIsInvalidNotAPanic(bytes calldata reason) public {
        vm.mockCallRevert(PRE, bytes(""), reason);
        assertFalse(v.verify(hex"01", hex"02", hex"03"));
    }

    function testFuzz_aNonZeroNonOneWordIsInvalid(uint256 word) public {
        vm.assume(word != 1);
        vm.mockCall(PRE, bytes(""), abi.encode(word));
        assertFalse(v.verify(hex"01", hex"02", hex"03"));
    }
}

// ------------------------------------------------------------------ BusinessRegistry fuzz

contract RegistrySignatureFuzzTest is AssuranceBase {
    BusinessRegistry reg;
    MockPQCVerifier mock;
    address acme = makeAddr("acme");
    address payout = makeAddr("payout");
    bytes dsa;
    bytes mlkem;

    function setUp() public {
        mock = new MockPQCVerifier();
        reg = new BusinessRegistry(IPQCVerifier(address(mock)), address(this));
        dsa = _key(2592, 1);
        mlkem = _key(1568, 2);
    }

    function _validSig() internal view returns (bytes memory) {
        return _mockSign(dsa, abi.encodePacked(reg.registerDigest(acme, "Acme", mlkem, payout, 0)));
    }

    function testFuzz_arbitrarySignatureOfRightLengthIsNeverAccepted(bytes32 seed) public {
        bytes memory sig = new bytes(4627);
        for (uint256 i; i < 4627; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            assembly {
                mstore(add(add(sig, 32), i), w)
            }
        }
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme", dsa, mlkem, payout, sig);
        assertFalse(reg.isRegistered(acme));
    }

    function testFuzz_flippingAnyBitOfAValidSignatureRejectsIt(uint256 index, uint8 mask) public {
        vm.assume(mask != 0);
        bytes memory sig = _validSig();
        sig[index % 4627] = bytes1(uint8(sig[index % 4627]) ^ mask);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme", dsa, mlkem, payout, sig);
    }

    function testFuzz_signatureIsBoundToEveryRegisteredField(uint8 which) public {
        bytes memory sig = _validSig(); // signed for ("Acme", mlkem, payout) by acme
        vm.startPrank(acme);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        if (which % 3 == 0) reg.register("Acme2", dsa, mlkem, payout, sig);
        else if (which % 3 == 1) reg.register("Acme", dsa, _key(1568, 3), payout, sig);
        else reg.register("Acme", dsa, mlkem, makeAddr("elsewhere"), sig);
        vm.stopPrank();
    }

    function testFuzz_aSignatureForOneAccountCannotRegisterAnother(address other) public {
        vm.assume(other != acme && other != address(0));
        bytes memory sig = _validSig();
        vm.prank(other);
        vm.expectRevert(BusinessRegistry.BadSignature.selector);
        reg.register("Acme", dsa, mlkem, payout, sig);
    }

    function testFuzz_nameLengthBoundary(uint8 len) public {
        bytes memory nm = new bytes(len);
        for (uint256 i; i < len; i++) {
            nm[i] = "a";
        }
        string memory name = string(nm);
        bytes memory sig = _mockSign(dsa, abi.encodePacked(reg.registerDigest(acme, name, mlkem, payout, 0)));
        vm.prank(acme);
        if (len == 0 || len > 64) {
            vm.expectRevert(BusinessRegistry.InvalidName.selector);
            reg.register(name, dsa, mlkem, payout, sig);
        } else {
            reg.register(name, dsa, mlkem, payout, sig);
            assertTrue(reg.isRegistered(acme));
        }
    }

    function testFuzz_wrongKeyAndSignatureLengthsAlwaysRejected(uint16 len) public {
        vm.assume(len != 2592);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.InvalidMldsaKey.selector);
        reg.register("Acme", new bytes(len), mlkem, payout, new bytes(4627));
    }

    function testFuzz_wrongMlkemLengthsAlwaysRejected(uint16 len) public {
        vm.assume(len != 1568);
        vm.prank(acme);
        vm.expectRevert(BusinessRegistry.InvalidMlkemKey.selector);
        reg.register("Acme", dsa, new bytes(len), payout, new bytes(4627));
    }
}

// ------------------------------------------------------------------ BusinessRegistry invariants

contract RegistryHandler is AssuranceBase {
    BusinessRegistry public reg;
    address public attester;
    address[3] public actors;
    bytes[3] internal dsas;
    bytes internal mlkem;
    address[4] internal payouts;

    // ghosts
    bool[3] public everRegistered;
    bytes32[3] public keyHash;
    uint64[3] public registeredAtGhost;
    uint256[3] public lastNonce;
    bool public violated;

    constructor(BusinessRegistry r, address att) {
        reg = r;
        attester = att;
        mlkem = _key(1568, 2);
        for (uint256 i; i < 3; i++) {
            actors[i] = makeAddr(string.concat("actor", vm.toString(i)));
            dsas[i] = _key(2592, uint8(10 + i));
        }
        for (uint256 i; i < 4; i++) {
            payouts[i] = makeAddr(string.concat("payout", vm.toString(i)));
        }
    }

    function _touch(uint256 i) internal {
        uint256 n = reg.nonces(actors[i]);
        if (n < lastNonce[i]) violated = true; // nonces must never go backwards
        lastNonce[i] = n;
    }

    function doRegister(uint256 a, uint256 p) external {
        uint256 i = a % 3;
        address who = actors[i];
        address po = payouts[p % 4];
        bytes memory sig =
            _mockSign(dsas[i], abi.encodePacked(reg.registerDigest(who, "Biz", mlkem, po, reg.nonces(who))));
        vm.prank(who);
        try reg.register("Biz", dsas[i], mlkem, po, sig) {
            if (everRegistered[i]) violated = true; // a second registration must be impossible
            everRegistered[i] = true;
            keyHash[i] = keccak256(dsas[i]);
            (BusinessRegistry.Business memory b,,,) = reg.getBusiness(who);
            registeredAtGhost[i] = b.registeredAt;
        } catch {}
        _touch(i);
    }

    function doRotate(uint256 a, uint8 seed) external {
        uint256 i = a % 3;
        address who = actors[i];
        bytes memory nk = _key(1568, seed);
        bytes memory sig = _mockSign(dsas[i], abi.encodePacked(reg.rotateDigest(who, nk, reg.nonces(who))));
        vm.prank(who);
        try reg.rotateEncryptionKey(nk, sig) {} catch {}
        _touch(i);
    }

    function doRequest(uint256 a, uint256 p) external {
        uint256 i = a % 3;
        address who = actors[i];
        address po = payouts[p % 4];
        bytes memory sig = _mockSign(dsas[i], abi.encodePacked(reg.requestPayoutDigest(who, po, reg.nonces(who))));
        vm.prank(who);
        try reg.requestPayoutChange(po, sig) {} catch {}
        _touch(i);
    }

    function doCancel(uint256 a) external {
        uint256 i = a % 3;
        bytes memory sig =
            _mockSign(dsas[i], abi.encodePacked(reg.cancelPayoutDigest(actors[i], reg.nonces(actors[i]))));
        try reg.cancelPayoutChange(actors[i], sig) {} catch {}
        _touch(i);
    }

    function doFinalize(uint256 a) external {
        try reg.finalizePayoutChange(actors[a % 3]) {} catch {}
    }

    function doBadgeAndWarp(uint256 a, uint8 level, uint256 secs) external {
        vm.prank(attester);
        try reg.setVerified(actors[a % 3], level) {} catch {}
        vm.warp(block.timestamp + bound(secs, 0, 4 days));
    }

    function actorAt(uint256 i) external view returns (address) {
        return actors[i];
    }
}

contract RegistryInvariantTest is AssuranceBase {
    BusinessRegistry reg;
    RegistryHandler h;

    function setUp() public {
        MockPQCVerifier mock = new MockPQCVerifier();
        address att = makeAddr("attester");
        reg = new BusinessRegistry(IPQCVerifier(address(mock)), att);
        h = new RegistryHandler(reg, att);
        targetContract(address(h));
    }

    function invariant_identityNeverChangesAndPayoutIsNeverZero() public view {
        for (uint256 i; i < 3; i++) {
            address who = h.actorAt(i);
            (BusinessRegistry.Business memory b, bool registered,, bool pending) = reg.getBusiness(who);
            assertEq(registered, h.everRegistered(i), "registered flag");
            if (!registered) continue;
            assertEq(keccak256(b.mldsaPubKey), h.keyHash(i), "signing key must never change");
            assertEq(b.registeredAt, h.registeredAtGhost(i), "registeredAt must never change");
            assertTrue(b.payout != address(0), "payout never zero");
            assertEq(b.mlkemPubKey.length, 1568);
            assertEq(pending, b.effectiveAt != 0);
            assertEq(b.effectiveAt != 0, b.pendingPayout != address(0), "pending fields move together");
            if (pending) {
                assertTrue(b.pendingPayout != b.payout, "a pending change always differs from the current payout");
            }
        }
    }

    function invariant_noncesOnlyGoUpAndNoDoubleRegistration() public view {
        assertFalse(h.violated());
    }
}

// ------------------------------------------------------------------ pay() routing invariant

contract PayRoutingHandler is AssuranceBase {
    BusinessRegistry public reg;
    InvoiceAnchor public anchorC;
    MockERC20 public usd;
    address public issuer;
    address public customer;
    bytes internal dsa;
    bytes internal mlkem;
    address[4] public payouts;
    bytes32[] internal keys;
    uint256 internal counter;

    mapping(address => uint256) public ghostReceived;
    uint256 public totalPaid;
    bool public violated;

    constructor(
        BusinessRegistry r,
        InvoiceAnchor a,
        MockERC20 u,
        address iss,
        address cust,
        bytes memory k,
        bytes memory kem,
        address[4] memory p
    ) {
        reg = r;
        anchorC = a;
        usd = u;
        issuer = iss;
        customer = cust;
        dsa = k;
        mlkem = kem;
        payouts = p;
    }

    function doAnchor(uint128 amount) external {
        amount = uint128(bound(amount, 1, 1_000_000));
        bytes32 h = keccak256(abi.encode("inv", counter++));
        bytes memory sig = _mockSign(dsa, abi.encodePacked(h));
        vm.prank(issuer);
        keys.push(anchorC.anchor(h, customer, h, amount, "u", sig));
    }

    function doPay(uint256 i) external {
        if (keys.length == 0) return;
        bytes32 key = keys[i % keys.length];
        address expected = reg.payoutOf(issuer); // what the registry says at this exact moment
        bool pending = reg.hasPendingPayoutChange(issuer);
        uint128 amt = anchorC.getInvoice(key).amount;
        vm.prank(customer);
        try anchorC.pay(key) {
            if (pending) violated = true; // pay() must refuse while a change is pending
            ghostReceived[expected] += amt;
            totalPaid += amt;
        } catch {}
    }

    function doRequest(uint256 p) external {
        address po = payouts[p % 4];
        bytes memory sig = _mockSign(dsa, abi.encodePacked(reg.requestPayoutDigest(issuer, po, reg.nonces(issuer))));
        vm.prank(issuer);
        try reg.requestPayoutChange(po, sig) {} catch {}
    }

    function doCancel() external {
        bytes memory sig = _mockSign(dsa, abi.encodePacked(reg.cancelPayoutDigest(issuer, reg.nonces(issuer))));
        try reg.cancelPayoutChange(issuer, sig) {} catch {}
    }

    function doFinalizeAndWarp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 4 days));
        try reg.finalizePayoutChange(issuer) {} catch {}
    }

    function doDisputeOrDeclare(uint256 i, bool dispute) external {
        if (keys.length == 0) return;
        vm.prank(customer);
        if (dispute) {
            try anchorC.dispute(keys[i % keys.length], bytes32(i)) {} catch {}
        } else {
            try anchorC.markPaid(keys[i % keys.length], bytes32(i)) {} catch {}
        }
    }
}

contract PayRoutingInvariantTest is AssuranceBase {
    PayRoutingHandler h;
    MockERC20 usd;
    InvoiceAnchor anchorC;
    address issuer = makeAddr("issuer");
    address customer = makeAddr("customer");
    address[4] payouts;
    uint256 constant START = type(uint128).max;

    function setUp() public {
        MockPQCVerifier mock = new MockPQCVerifier();
        BusinessRegistry reg = new BusinessRegistry(IPQCVerifier(address(mock)), address(this));
        usd = new MockERC20();
        anchorC = new InvoiceAnchor(
            IBusinessRegistry(address(reg)), IPQCVerifier(address(mock)), IERC20Minimal(address(usd))
        );
        for (uint256 i; i < 4; i++) {
            payouts[i] = makeAddr(string.concat("p", vm.toString(i)));
        }
        bytes memory dsa = _key(2592, 5);
        bytes memory kem = _key(1568, 2);
        bytes memory rsig = _mockSign(dsa, abi.encodePacked(reg.registerDigest(issuer, "I", kem, payouts[0], 0)));
        vm.prank(issuer);
        reg.register("I", dsa, kem, payouts[0], rsig);
        usd.mint(customer, START);
        vm.prank(customer);
        usd.approve(address(anchorC), type(uint256).max);
        h = new PayRoutingHandler(reg, anchorC, usd, issuer, customer, dsa, kem, payouts);
        targetContract(address(h));
    }

    /// THE property from the spec: pay() can only move funds to the current, final payout address.
    function invariant_everyTokenPaidLandedOnTheRegistryPayoutOfThatMoment() public view {
        uint256 sum;
        for (uint256 i; i < 4; i++) {
            assertEq(
                usd.balanceOf(payouts[i]),
                h.ghostReceived(payouts[i]),
                "a payout address holds exactly what pay() sent it"
            );
            sum += usd.balanceOf(payouts[i]);
        }
        assertEq(sum, h.totalPaid(), "all paid funds are accounted for at registry payouts");
        assertEq(
            START - usd.balanceOf(customer),
            h.totalPaid(),
            "the customer lost exactly what was paid, nothing leaked elsewhere"
        );
    }

    function invariant_noFundsAnywhereElseAndNeverPaidWhilePending() public view {
        assertEq(usd.balanceOf(address(anchorC)), 0, "anchor never custodies funds");
        assertEq(usd.balanceOf(issuer), 0, "issuer's own address never receives invoice funds");
        assertFalse(h.violated(), "pay() succeeded while a payout change was pending");
    }
}
