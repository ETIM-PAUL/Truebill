// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPQCVerifier} from "./interfaces/IPQCVerifier.sol";
import {IBusinessRegistry} from "./interfaces/IBusinessRegistry.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title InvoiceAnchor
/// @notice Records that a signed invoice exists (hash + ciphertext pointer, never
/// plaintext) and settles it in a test stablecoin.
///
/// Trust rules:
///  - `anchor` needs a registered business AND an ML-DSA-87 signature over the
///    32-byte invoice hash by that business's registered key. This is the same
///    signature carried inside the sealed envelope, so one signature serves both.
///  - `pay` sends funds only to `registry.payoutOf(issuer)`, read from storage at
///    payment time, and only while the issuer has no pending payout change. No address from
///    the invoice or from calldata can redirect it.
///  - The contract never holds funds: pay is transferFrom(payer -> payout).
///
/// `amount` and `customer` are set by the authenticated issuer transaction and are
/// not covered by the ML-DSA signature (which covers the invoice hash, so the
/// envelope signature can be reused). Customers and agents must compare them with
/// the decrypted invoice before paying (verification check, Phase 12).
contract InvoiceAnchor {
    enum PaidVia {
        None,
        Contract, // settled by pay(): funds moved to the registry payout
        Declared // customer-declared external payment (markPaid); not proven on chain
    }

    struct Invoice {
        address issuer;
        address customer;
        bytes32 invoiceHash;
        uint128 amount; // token base units (fUSD has 6 decimals)
        uint64 anchoredAt;
        uint64 paidAt;
        bool disputed;
        PaidVia paidVia;
        bytes32 paymentRef; // pay(): keccak256(payer, payout, amount, block.number); markPaid(): customer-supplied tx hash
        bytes32 disputeReason;
        string ciphertextURI;
    }

    uint256 public constant MLDSA_SIG_LENGTH = 4627;
    uint256 public constant MAX_URI_LENGTH = 512;

    IBusinessRegistry public immutable registry;
    IPQCVerifier public immutable verifier;
    IERC20Minimal public immutable token;

    mapping(bytes32 => Invoice) private _invoices;
    uint256 private _lock = 1;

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

    error NotRegistered();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidURI();
    error InvalidSignatureLength();
    error BadSignature();
    error AlreadyAnchored();
    error UnknownInvoice();
    error NotCustomer();
    error AlreadyPaid();
    error IsDisputed();
    error AlreadyDisputed();
    error NoPayoutAddress();
    error PayoutChangePending();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(IBusinessRegistry registry_, IPQCVerifier verifier_, IERC20Minimal token_) {
        if (address(registry_) == address(0) || address(verifier_) == address(0) || address(token_) == address(0)) {
            revert ZeroAddress();
        }
        registry = registry_;
        verifier = verifier_;
        token = token_;
    }

    // --------------------------------------------------------------- anchor

    /// @notice Anchors an invoice issued by msg.sender.
    /// @param invoiceId issuer-chosen id (e.g. keccak256 of the invoice's own id string).
    /// Scoped to the issuer, so nobody can squat another business's ids.
    /// @param invoiceHash SHAKE-256 hash of the canonical invoice (32 bytes).
    /// @param sig ML-DSA-87 signature by the issuer's registered key over `invoiceHash`.
    /// @return key the lookup key: `invoiceKey(msg.sender, invoiceId)`.
    function anchor(
        bytes32 invoiceId,
        address customer,
        bytes32 invoiceHash,
        uint128 amount,
        string calldata ciphertextURI,
        bytes calldata sig
    ) external returns (bytes32 key) {
        if (!registry.isRegistered(msg.sender)) revert NotRegistered();
        if (customer == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 uriLen = bytes(ciphertextURI).length;
        if (uriLen == 0 || uriLen > MAX_URI_LENGTH) revert InvalidURI();
        if (sig.length != MLDSA_SIG_LENGTH) revert InvalidSignatureLength();

        key = invoiceKey(msg.sender, invoiceId);
        Invoice storage inv = _invoices[key];
        if (inv.anchoredAt != 0) revert AlreadyAnchored();

        if (!verifier.verify(registry.mldsaKeyOf(msg.sender), sig, abi.encodePacked(invoiceHash))) {
            revert BadSignature();
        }

        inv.issuer = msg.sender;
        inv.customer = customer;
        inv.invoiceHash = invoiceHash;
        inv.amount = amount;
        inv.anchoredAt = uint64(block.timestamp);
        inv.ciphertextURI = ciphertextURI;

        emit InvoiceAnchored(key, msg.sender, customer, invoiceId, invoiceHash, amount, ciphertextURI);
    }

    // ------------------------------------------------------------------ pay

    /// @notice Pays the invoice in the test stablecoin. Only the customer may call.
    /// Funds go from the caller straight to the issuer's CURRENT registry payout.
    /// The caller must have approved this contract for at least `amount`.
    function pay(bytes32 key) external nonReentrant {
        Invoice storage inv = _invoices[key];
        if (inv.anchoredAt == 0) revert UnknownInvoice();
        if (msg.sender != inv.customer) revert NotCustomer();
        if (inv.paidVia != PaidVia.None) revert AlreadyPaid();
        if (inv.disputed) revert IsDisputed();

        // A pending payout change means the destination is not final: refuse until it is.
        if (registry.hasPendingPayoutChange(inv.issuer)) revert PayoutChangePending();
        address payout = registry.payoutOf(inv.issuer);
        if (payout == address(0)) revert NoPayoutAddress();
        uint128 amount = inv.amount;

        // Effects before interaction.
        inv.paidVia = PaidVia.Contract;
        inv.paidAt = uint64(block.timestamp);
        inv.paymentRef = keccak256(abi.encode(msg.sender, payout, amount, block.number));

        uint256 before = token.balanceOf(payout);
        _safeTransferFrom(msg.sender, payout, amount);
        // Reject fee-on-transfer / short-paying tokens: the issuer must receive the full amount.
        // (A customer who IS the payout address moves funds to itself: the balance cannot change, so skip the delta test.)
        if (payout != msg.sender && token.balanceOf(payout) - before != amount) revert TransferFailed();

        emit InvoicePaid(key, msg.sender, payout, amount);
    }

    /// @notice Customer records a payment made outside `pay` (e.g. another transfer).
    /// Marked `Declared`: it is the customer's claim, not proven by this contract.
    function markPaid(bytes32 key, bytes32 txHash) external {
        Invoice storage inv = _invoices[key];
        if (inv.anchoredAt == 0) revert UnknownInvoice();
        if (msg.sender != inv.customer) revert NotCustomer();
        if (inv.paidVia != PaidVia.None) revert AlreadyPaid();

        inv.paidVia = PaidVia.Declared;
        inv.paidAt = uint64(block.timestamp);
        inv.paymentRef = txHash;

        emit PaymentDeclared(key, msg.sender, txHash);
    }

    /// @notice Customer flags an invoice. Blocks `pay`; does not reverse a payment.
    function dispute(bytes32 key, bytes32 reasonHash) external {
        Invoice storage inv = _invoices[key];
        if (inv.anchoredAt == 0) revert UnknownInvoice();
        if (msg.sender != inv.customer) revert NotCustomer();
        if (inv.disputed) revert AlreadyDisputed();

        inv.disputed = true;
        inv.disputeReason = reasonHash;

        emit InvoiceDisputed(key, msg.sender, reasonHash);
    }

    // ---------------------------------------------------------------- views

    function invoiceKey(address issuer, bytes32 invoiceId) public pure returns (bytes32) {
        return keccak256(abi.encode(issuer, invoiceId));
    }

    function getInvoice(bytes32 key) external view returns (Invoice memory) {
        return _invoices[key];
    }

    function exists(bytes32 key) external view returns (bool) {
        return _invoices[key].anchoredAt != 0;
    }

    // ------------------------------------------------------------- internal

    /// Tolerates tokens that return nothing; rejects false returns and non-contract tokens.
    function _safeTransferFrom(address from, address to, uint256 amount) private {
        (bool ok, bytes memory ret) =
            address(token).call(abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TransferFailed();
        }
        if (ret.length == 0 && address(token).code.length == 0) revert TransferFailed();
    }
}
