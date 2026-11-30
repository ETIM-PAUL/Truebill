// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BusinessRegistry} from "../src/BusinessRegistry.sol";
import {InvoiceAnchor, IERC20Minimal} from "../src/InvoiceAnchor.sol";
import {IBusinessRegistry} from "../src/interfaces/IBusinessRegistry.sol";
import {IPQCVerifier} from "../src/interfaces/IPQCVerifier.sol";
import {MockPQCVerifier} from "./mocks/MockPQCVerifier.sol";
import {MockERC20, FeeToken, FalseToken, NoReturnToken, ReentrantToken, IPayTarget} from "./mocks/MockTokens.sol";

contract InvoiceAnchorTest is Test {
    BusinessRegistry reg;
    InvoiceAnchor anchorC;
    MockPQCVerifier mock;
    MockERC20 usd;

    address acme = makeAddr("acme");
    address acmePayout = makeAddr("acmePayout");
    address globex = makeAddr("globex");
    address globexPayout = makeAddr("globexPayout");
    address customer = makeAddr("customer");
    address stranger = makeAddr("stranger");

    bytes acmeDsa;
    bytes globexDsa;
    bytes mlkem;

    bytes32 constant HASH = keccak256("invoice-1");
    bytes32 constant ID = keccak256("INV-001");
    uint128 constant AMOUNT = 1_250_000; // 1.25 fUSD
    string constant URI = "ipfs://bafy-example";

    event InvoiceAnchored(
        bytes32 indexed key,
        address indexed issuer,
        address indexed customer,
        bytes32 invoiceId,
        bytes32 invoiceHash,
        uint128 amount,
        string ciphertextURI
    );
    event InvoicePaid(bytes32 indexed key, address indexed payer, address indexed payout, uint128 amount);
    event PaymentDeclared(bytes32 indexed key, address indexed payer, bytes32 txHash);
    event InvoiceDisputed(bytes32 indexed key, address indexed customer, bytes32 reasonHash);

    function setUp() public {
        mock = new MockPQCVerifier();
        reg = new BusinessRegistry(IPQCVerifier(address(mock)), address(this));
        usd = new MockERC20();
        anchorC = _deploy(address(usd));
        acmeDsa = _key(2592, 1);
        globexDsa = _key(2592, 9);
        mlkem = _key(1568, 2);
        _register(acme, "Acme", acmeDsa, acmePayout);
        _register(globex, "Globex", globexDsa, globexPayout);
        usd.mint(customer, 100_000_000);
        vm.prank(customer);
        usd.approve(address(anchorC), type(uint256).max);
    }

    // ------------------------------------------------------------- helpers

    function _deploy(address token) internal returns (InvoiceAnchor) {
        return new InvoiceAnchor(IBusinessRegistry(address(reg)), IPQCVerifier(address(mock)), IERC20Minimal(token));
    }

    function _key(uint256 len, uint8 seed) internal pure returns (bytes memory k) {
        k = new bytes(len);
        for (uint256 i; i < len; i++) {
            k[i] = bytes1(uint8(i) ^ seed);
        }
    }

    function _register(address who, string memory name, bytes memory dsa, address payout) internal {
        bytes32 d = reg.registerDigest(who, name, mlkem, payout, reg.nonces(who));
        bytes memory sig = _mockSign(dsa, abi.encodePacked(d));
        vm.prank(who);
        reg.register(name, dsa, mlkem, payout, sig);
    }

    /// Local copy of MockPQCVerifier.mockSign so building a signature is not an external
    /// call (an external call inside prank/expectRevert arguments would consume them).
    function _mockSign(bytes memory pubkey, bytes memory message) internal pure returns (bytes memory sig) {
        sig = new bytes(4627);
        bytes32 tag = keccak256(abi.encodePacked(pubkey, message));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }

    function _sig(bytes memory dsa, bytes32 h) internal pure returns (bytes memory) {
        return _mockSign(dsa, abi.encodePacked(h));
    }

    function _anchor() internal returns (bytes32 key) {
        vm.prank(acme);
        key = anchorC.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
    }

    // -------------------------------------------------------------- anchor

    function test_anchor_storesAndEmits() public {
        bytes32 key = anchorC.invoiceKey(acme, ID);
        vm.expectEmit(true, true, true, true);
        emit InvoiceAnchored(key, acme, customer, ID, HASH, AMOUNT, URI);
        assertEq(_anchor(), key);

        InvoiceAnchor.Invoice memory inv = anchorC.getInvoice(key);
        assertEq(inv.issuer, acme);
        assertEq(inv.customer, customer);
        assertEq(inv.invoiceHash, HASH);
        assertEq(inv.amount, AMOUNT);
        assertEq(inv.anchoredAt, block.timestamp);
        assertEq(inv.ciphertextURI, URI);
        assertEq(uint8(inv.paidVia), 0);
        assertFalse(inv.disputed);
        assertTrue(anchorC.exists(key));
    }

    function test_anchor_revertsIfNotRegistered() public {
        vm.prank(stranger);
        vm.expectRevert(InvoiceAnchor.NotRegistered.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
    }

    function test_anchor_revertsOnWrongKeySignature() public {
        // acme submits a signature made by globex's key
        vm.prank(acme);
        vm.expectRevert(InvoiceAnchor.BadSignature.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, URI, _sig(globexDsa, HASH));
    }

    function test_anchor_revertsWhenSignatureIsForAnotherHash() public {
        vm.prank(acme);
        vm.expectRevert(InvoiceAnchor.BadSignature.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, keccak256("other")));
    }

    function test_anchor_revertsOnBadSignatureLength() public {
        vm.prank(acme);
        vm.expectRevert(InvoiceAnchor.InvalidSignatureLength.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, URI, new bytes(100));
    }

    function test_anchor_revertsOnInvalidFields() public {
        bytes memory s = _sig(acmeDsa, HASH);
        vm.startPrank(acme);
        vm.expectRevert(InvoiceAnchor.ZeroAddress.selector);
        anchorC.anchor(ID, address(0), HASH, AMOUNT, URI, s);
        vm.expectRevert(InvoiceAnchor.ZeroAmount.selector);
        anchorC.anchor(ID, customer, HASH, 0, URI, s);
        vm.expectRevert(InvoiceAnchor.InvalidURI.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, "", s);
        vm.expectRevert(InvoiceAnchor.InvalidURI.selector);
        anchorC.anchor(ID, customer, HASH, AMOUNT, string(new bytes(513)), s);
        vm.stopPrank();
    }

    function test_anchor_revertsOnDuplicateId() public {
        _anchor();
        vm.prank(acme);
        vm.expectRevert(InvoiceAnchor.AlreadyAnchored.selector);
        anchorC.anchor(ID, customer, keccak256("x"), AMOUNT, URI, _sig(acmeDsa, keccak256("x")));
    }

    function test_anchor_sameIdForTwoIssuersDoesNotCollide() public {
        bytes32 k1 = _anchor();
        vm.prank(globex);
        bytes32 k2 = anchorC.anchor(ID, customer, HASH, AMOUNT, URI, _sig(globexDsa, HASH));
        assertTrue(k1 != k2);
        assertEq(anchorC.getInvoice(k1).issuer, acme);
        assertEq(anchorC.getInvoice(k2).issuer, globex);
    }

    function test_anchor_rejectsUriAtLimitPlusOneAcceptsLimit() public {
        bytes memory s = _sig(acmeDsa, HASH);
        vm.prank(acme);
        anchorC.anchor(ID, customer, HASH, AMOUNT, string(new bytes(512)), s);
    }

    // ----------------------------------------------------------------- pay

    function test_pay_movesFundsOnlyToRegistryPayout() public {
        bytes32 key = _anchor();
        uint256 custBefore = usd.balanceOf(customer);

        vm.expectEmit(true, true, true, true);
        emit InvoicePaid(key, customer, acmePayout, AMOUNT);
        vm.prank(customer);
        anchorC.pay(key);

        assertEq(usd.balanceOf(acmePayout), AMOUNT);
        assertEq(usd.balanceOf(customer), custBefore - AMOUNT);
        assertEq(usd.balanceOf(acme), 0, "issuer EOA gets nothing");
        assertEq(usd.balanceOf(globexPayout), 0);
        assertEq(usd.balanceOf(address(anchorC)), 0, "contract holds no funds");

        InvoiceAnchor.Invoice memory inv = anchorC.getInvoice(key);
        assertEq(uint8(inv.paidVia), 1);
        assertEq(inv.paidAt, block.timestamp);
    }

    function test_pay_revertsForNonCustomer() public {
        bytes32 key = _anchor();
        usd.mint(stranger, AMOUNT);
        vm.startPrank(stranger);
        usd.approve(address(anchorC), AMOUNT);
        vm.expectRevert(InvoiceAnchor.NotCustomer.selector);
        anchorC.pay(key);
        vm.stopPrank();
    }

    function test_pay_revertsOnUnknownInvoice() public {
        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.UnknownInvoice.selector);
        anchorC.pay(bytes32(uint256(1)));
    }

    function test_pay_cannotPayTwice() public {
        bytes32 key = _anchor();
        vm.startPrank(customer);
        anchorC.pay(key);
        vm.expectRevert(InvoiceAnchor.AlreadyPaid.selector);
        anchorC.pay(key);
        vm.stopPrank();
        assertEq(usd.balanceOf(acmePayout), AMOUNT);
    }

    function test_pay_blockedWhileDisputed() public {
        bytes32 key = _anchor();
        vm.startPrank(customer);
        anchorC.dispute(key, keccak256("wrong amount"));
        vm.expectRevert(InvoiceAnchor.IsDisputed.selector);
        anchorC.pay(key);
        vm.stopPrank();
        assertEq(usd.balanceOf(acmePayout), 0);
    }

    function test_pay_insufficientAllowanceIsAtomic() public {
        bytes32 key = _anchor();
        vm.startPrank(customer);
        usd.approve(address(anchorC), AMOUNT - 1);
        vm.expectRevert(InvoiceAnchor.TransferFailed.selector);
        anchorC.pay(key);
        vm.stopPrank();
        // state rolled back: still payable afterwards
        assertEq(uint8(anchorC.getInvoice(key).paidVia), 0);
        vm.startPrank(customer);
        usd.approve(address(anchorC), AMOUNT);
        anchorC.pay(key);
        vm.stopPrank();
        assertEq(usd.balanceOf(acmePayout), AMOUNT);
    }

    function test_pay_revertsOnFalseReturningToken() public {
        FalseToken ft = new FalseToken();
        InvoiceAnchor a = _deploy(address(ft));
        vm.prank(acme);
        bytes32 key = a.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.TransferFailed.selector);
        a.pay(key);
    }

    function test_pay_revertsOnFeeOnTransferToken() public {
        FeeToken fee = new FeeToken();
        fee.mint(customer, 10_000_000);
        InvoiceAnchor a = _deploy(address(fee));
        vm.prank(acme);
        bytes32 key = a.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
        vm.startPrank(customer);
        fee.approve(address(a), type(uint256).max);
        vm.expectRevert(InvoiceAnchor.TransferFailed.selector);
        a.pay(key);
        vm.stopPrank();
    }

    function test_pay_acceptsNoReturnToken() public {
        NoReturnToken nr = new NoReturnToken();
        nr.mint(customer, 10_000_000);
        InvoiceAnchor a = _deploy(address(nr));
        vm.prank(acme);
        bytes32 key = a.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
        vm.startPrank(customer);
        nr.approve(address(a), type(uint256).max);
        a.pay(key);
        vm.stopPrank();
        assertEq(nr.balanceOf(acmePayout), AMOUNT);
    }

    function test_pay_blocksReentrancy() public {
        ReentrantToken rt = new ReentrantToken();
        rt.mint(customer, 10_000_000);
        InvoiceAnchor a = _deploy(address(rt));
        vm.prank(acme);
        bytes32 key = a.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
        rt.arm(IPayTarget(address(a)), key);
        vm.startPrank(customer);
        rt.approve(address(a), type(uint256).max);
        a.pay(key);
        vm.stopPrank();
        assertTrue(rt.reentered());
        assertTrue(rt.reenterBlocked(), "reentrant pay must fail");
        assertEq(rt.balanceOf(acmePayout), AMOUNT, "paid exactly once");
    }

    /// The headline property: whatever the inputs, only the registry payout gains.
    function testFuzz_pay_onlyRegistryPayoutReceives(
        address other,
        bytes32 id,
        bytes32 hash,
        uint128 amount,
        string calldata uri
    ) public {
        amount = uint128(bound(amount, 1, 50_000_000));
        vm.assume(bytes(uri).length > 0 && bytes(uri).length <= 512);
        vm.assume(other != address(0) && other != acmePayout && other != customer && other != address(usd));
        vm.assume(other != address(anchorC));

        vm.prank(acme);
        bytes32 key = anchorC.anchor(id, customer, hash, amount, uri, _sig(acmeDsa, hash));

        uint256 otherBefore = usd.balanceOf(other);
        uint256 payoutBefore = usd.balanceOf(acmePayout);
        uint256 custBefore = usd.balanceOf(customer);

        vm.prank(customer);
        anchorC.pay(key);

        assertEq(usd.balanceOf(acmePayout), payoutBefore + amount);
        assertEq(usd.balanceOf(customer), custBefore - amount);
        assertEq(usd.balanceOf(other), otherBefore);
        assertEq(usd.balanceOf(acme), 0);
        assertEq(usd.balanceOf(address(anchorC)), 0);
    }

    /// pay() reads the payout at payment time, so a registry change before payment is honoured
    /// (and nothing in the invoice can differ). Simulates the registry answering with a new payout.
    function test_pay_readsPayoutAtPaymentTime() public {
        bytes32 key = _anchor();
        address newPayout = makeAddr("newPayout");
        vm.mockCall(address(reg), abi.encodeCall(BusinessRegistry.payoutOf, (acme)), abi.encode(newPayout));
        vm.prank(customer);
        anchorC.pay(key);
        assertEq(usd.balanceOf(newPayout), AMOUNT);
        assertEq(usd.balanceOf(acmePayout), 0);
    }

    function test_pay_refusesWhilePayoutChangePending_thenPaysNewPayoutOnceFinal() public {
        bytes32 key = _anchor();
        address newPayout = makeAddr("newPayout");
        bytes memory sig =
            _mockSign(acmeDsa, abi.encodePacked(reg.requestPayoutDigest(acme, newPayout, reg.nonces(acme))));
        vm.prank(acme);
        reg.requestPayoutChange(newPayout, sig);

        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.PayoutChangePending.selector);
        anchorC.pay(key);
        assertEq(usd.balanceOf(acmePayout), 0);
        assertEq(usd.balanceOf(newPayout), 0);

        vm.warp(block.timestamp + 72 hours);
        reg.finalizePayoutChange(acme);
        vm.prank(customer);
        anchorC.pay(key);
        assertEq(usd.balanceOf(newPayout), AMOUNT, "pays the new, final payout");
        assertEq(usd.balanceOf(acmePayout), 0);
    }

    function test_pay_resumesAfterPendingChangeCancelled() public {
        bytes32 key = _anchor();
        address attackerPayout = makeAddr("attackerPayout");
        bytes memory rs =
            _mockSign(acmeDsa, abi.encodePacked(reg.requestPayoutDigest(acme, attackerPayout, reg.nonces(acme))));
        vm.prank(acme);
        reg.requestPayoutChange(attackerPayout, rs);
        bytes memory cs = _mockSign(acmeDsa, abi.encodePacked(reg.cancelPayoutDigest(acme, reg.nonces(acme))));
        reg.cancelPayoutChange(acme, cs);

        vm.prank(customer);
        anchorC.pay(key);
        assertEq(usd.balanceOf(acmePayout), AMOUNT);
        assertEq(usd.balanceOf(attackerPayout), 0);
    }

    /// A customer that IS the issuer's payout address pays itself: the balance cannot move, which must not be mistaken for a short payment.
    function test_pay_whenCustomerIsThePayoutAddress() public {
        address selfPay = makeAddr("selfPay");
        usd.mint(selfPay, 10_000_000);
        vm.prank(selfPay);
        usd.approve(address(anchorC), type(uint256).max);
        bytes32 id = keccak256("self");
        bytes memory sig = _sig(acmeDsa, HASH);
        vm.prank(acme);
        bytes32 key = anchorC.anchor(id, selfPay, HASH, AMOUNT, URI, sig);
        vm.mockCall(address(reg), abi.encodeCall(BusinessRegistry.payoutOf, (acme)), abi.encode(selfPay));
        vm.prank(selfPay);
        anchorC.pay(key);
        assertEq(uint8(anchorC.getInvoice(key).paidVia), 1);
        assertEq(usd.balanceOf(selfPay), 10_000_000);
    }

    function test_pay_revertsIfRegistryHasNoPayout() public {
        bytes32 key = _anchor();
        vm.mockCall(address(reg), abi.encodeCall(BusinessRegistry.payoutOf, (acme)), abi.encode(address(0)));
        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.NoPayoutAddress.selector);
        anchorC.pay(key);
    }

    // ------------------------------------------------------- markPaid / dispute

    function test_markPaid_customerOnlyAndDeclared() public {
        bytes32 key = _anchor();
        bytes32 txh = keccak256("external tx");

        vm.prank(stranger);
        vm.expectRevert(InvoiceAnchor.NotCustomer.selector);
        anchorC.markPaid(key, txh);

        vm.prank(acme);
        vm.expectRevert(InvoiceAnchor.NotCustomer.selector);
        anchorC.markPaid(key, txh);

        vm.expectEmit(true, true, false, true);
        emit PaymentDeclared(key, customer, txh);
        vm.prank(customer);
        anchorC.markPaid(key, txh);

        InvoiceAnchor.Invoice memory inv = anchorC.getInvoice(key);
        assertEq(uint8(inv.paidVia), 2, "Declared, not Contract");
        assertEq(inv.paymentRef, txh);
        assertEq(usd.balanceOf(acmePayout), 0, "no funds moved");

        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.AlreadyPaid.selector);
        anchorC.pay(key);
    }

    function test_markPaid_unknownAndAfterPay() public {
        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.UnknownInvoice.selector);
        anchorC.markPaid(bytes32(uint256(7)), bytes32(0));

        bytes32 key = _anchor();
        vm.startPrank(customer);
        anchorC.pay(key);
        vm.expectRevert(InvoiceAnchor.AlreadyPaid.selector);
        anchorC.markPaid(key, bytes32(uint256(1)));
        vm.stopPrank();
    }

    function test_dispute_customerOnlyOnce() public {
        bytes32 key = _anchor();
        bytes32 reason = keccak256("not delivered");

        vm.prank(stranger);
        vm.expectRevert(InvoiceAnchor.NotCustomer.selector);
        anchorC.dispute(key, reason);

        vm.expectEmit(true, true, false, true);
        emit InvoiceDisputed(key, customer, reason);
        vm.prank(customer);
        anchorC.dispute(key, reason);

        InvoiceAnchor.Invoice memory inv = anchorC.getInvoice(key);
        assertTrue(inv.disputed);
        assertEq(inv.disputeReason, reason);

        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.AlreadyDisputed.selector);
        anchorC.dispute(key, reason);
    }

    function test_dispute_unknownInvoice() public {
        vm.prank(customer);
        vm.expectRevert(InvoiceAnchor.UnknownInvoice.selector);
        anchorC.dispute(bytes32(uint256(3)), bytes32(0));
    }

    function test_dispute_afterPaymentIsRecordedButDoesNotMoveFunds() public {
        bytes32 key = _anchor();
        vm.startPrank(customer);
        anchorC.pay(key);
        anchorC.dispute(key, keccak256("late"));
        vm.stopPrank();
        assertTrue(anchorC.getInvoice(key).disputed);
        assertEq(usd.balanceOf(acmePayout), AMOUNT);
    }

    function test_constructor_rejectsZeroAddresses() public {
        vm.expectRevert(InvoiceAnchor.ZeroAddress.selector);
        new InvoiceAnchor(IBusinessRegistry(address(0)), IPQCVerifier(address(mock)), IERC20Minimal(address(usd)));
        vm.expectRevert(InvoiceAnchor.ZeroAddress.selector);
        new InvoiceAnchor(IBusinessRegistry(address(reg)), IPQCVerifier(address(0)), IERC20Minimal(address(usd)));
        vm.expectRevert(InvoiceAnchor.ZeroAddress.selector);
        new InvoiceAnchor(IBusinessRegistry(address(reg)), IPQCVerifier(address(mock)), IERC20Minimal(address(0)));
    }

    function test_pay_revertsWhenTokenIsNotAContract() public {
        InvoiceAnchor a = _deploy(address(0xdead));
        vm.prank(acme);
        bytes32 key = a.anchor(ID, customer, HASH, AMOUNT, URI, _sig(acmeDsa, HASH));
        vm.prank(customer);
        vm.expectRevert(); // balanceOf on a non-contract reverts before any transfer
        a.pay(key);
    }
}

/// Invariant: the anchor contract never custodies tokens, and the payout address
/// accumulates exactly the sum of amounts paid through pay().
contract InvoiceAnchorHandler is Test {
    InvoiceAnchor public anchorC;
    MockERC20 public usd;
    MockPQCVerifier public mock;
    address public issuer;
    address public customer;
    bytes public dsa;
    bytes32[] public keys;
    uint256 public totalPaid;
    uint256 public counter;

    constructor(InvoiceAnchor a, MockERC20 u, MockPQCVerifier m, address iss, address cust, bytes memory k) {
        anchorC = a;
        usd = u;
        mock = m;
        issuer = iss;
        customer = cust;
        dsa = k;
    }

    function doAnchor(uint128 amount) external {
        amount = uint128(bound(amount, 1, 1_000_000));
        bytes32 h = keccak256(abi.encode(counter++));
        bytes memory sig = mock.mockSign(dsa, abi.encodePacked(h));
        vm.prank(issuer);
        keys.push(anchorC.anchor(h, customer, h, amount, "u", sig));
    }

    function doPay(uint256 i) external {
        if (keys.length == 0) return;
        bytes32 key = keys[i % keys.length];
        uint128 amt = anchorC.getInvoice(key).amount;
        vm.prank(customer);
        try anchorC.pay(key) {
            totalPaid += amt;
        } catch {}
    }

    function doDispute(uint256 i) external {
        if (keys.length == 0) return;
        vm.prank(customer);
        try anchorC.dispute(keys[i % keys.length], bytes32(i)) {} catch {}
    }

    function doMarkPaid(uint256 i) external {
        if (keys.length == 0) return;
        vm.prank(customer);
        try anchorC.markPaid(keys[i % keys.length], bytes32(i)) {} catch {}
    }
}

contract InvoiceAnchorInvariantTest is Test {
    InvoiceAnchorHandler handler;
    MockERC20 usd;
    address payout = makeAddr("payout");
    address issuer = makeAddr("issuer");

    function setUp() public {
        MockPQCVerifier mock = new MockPQCVerifier();
        BusinessRegistry reg = new BusinessRegistry(IPQCVerifier(address(mock)), address(this));
        usd = new MockERC20();
        InvoiceAnchor a = new InvoiceAnchor(
            IBusinessRegistry(address(reg)), IPQCVerifier(address(mock)), IERC20Minimal(address(usd))
        );
        bytes memory dsa = new bytes(2592);
        dsa[0] = 0x01;
        bytes memory kem = new bytes(1568);
        bytes32 d = reg.registerDigest(issuer, "I", kem, payout, 0);
        bytes memory rsig = mock.mockSign(dsa, abi.encodePacked(d));
        vm.prank(issuer);
        reg.register("I", dsa, kem, payout, rsig);

        address customer = makeAddr("customer");
        usd.mint(customer, type(uint128).max);
        vm.prank(customer);
        usd.approve(address(a), type(uint256).max);

        handler = new InvoiceAnchorHandler(a, usd, mock, issuer, customer, dsa);
        targetContract(address(handler));
    }

    function invariant_payoutReceivedEqualsSumPaid() public view {
        assertEq(usd.balanceOf(payout), handler.totalPaid());
    }

    function invariant_anchorHoldsNoFunds() public view {
        assertEq(usd.balanceOf(address(handler.anchorC())), 0);
        assertEq(usd.balanceOf(issuer), 0);
    }
}
