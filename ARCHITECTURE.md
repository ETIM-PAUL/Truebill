# TrueBill architecture

Plaintext exists in exactly three places: the supplier's browser, the customer's browser, and the agent's process. The chain holds identities, hashes and the payout rule. The file store holds ciphertext.

## Components

| Component | Role | Trusted with |
| --- | --- | --- |
| `BusinessRegistry` (contract) | One record per business: ML-DSA-87 key, ML-KEM-1024 key, payout address, optional badge. Payout timelock. | The rule "who gets paid" |
| `InvoiceAnchor` (contract) | Records that an invoice exists (hash, customer, declared amount, ciphertext address). Settles payment. | Moving funds, only to the registry payout |
| `PrecompileVerifier` (contract) | Thin wrapper over QoreChain's `pqcVerify` precompile; fail-closed | Nothing: it only answers valid/invalid |
| `truebill-envelope` | Schema, canonical hashing, sign, seal/open, key derivation | Secret keys (browser/agent memory only) |
| `truebill-verify` | The six checks over an injected chain reader | Nothing: pure logic, never throws, fails closed |
| `truebill-store` | Content-addressed blob store | Nothing: sees ciphertext; clients verify every download against its address |
| `app` | Web UI, wallet (QoreX) for transactions | The user's session phrase (memory only) |
| `agent` | Watches, checks, decides, pays; policy; explanations; local dashboard API | A dedicated limited-funds key |

## Keys

One 24-word BIP-39 phrase per business or agent derives, deterministically:
- the **ML-DSA-87 signing key** (seed = SHAKE-256 of a TrueBill domain label and the phrase's root), and
- the **ML-KEM-1024 encryption key** at a numbered index (so it can be rotated without changing the signing key).

The EVM account that sends transactions is the user's wallet (QoreX). It is a different key: the registry binds the two together with an ML-DSA signature, so spending needs the EVM key *and* payout changes need the ML-DSA key.

## Invoice format and hashing

Invoice v1 is strictly validated: no `payout` field (unknown keys are rejected), totals equal the sum of lines in exact 6-decimal integers, strict UTC timestamps, a 16-byte random nonce. It is canonicalised (sorted keys, UTF-8) and hashed with **SHAKE-256 (32 bytes)**. The issuer signs the **raw 32 hash bytes** with ML-DSA-87.

## The envelope

`{ format: "truebill-envelope/1", invoice, signature }` is canonicalised and sealed with QoreSeal in pure `mlkem` mode (ML-KEM-1024 + authenticated encryption) to every recipient: the customer and the issuer's own copy (at most 8). The chain id and a purpose label are bound into the key wrapping, so an envelope for one context does not open in another. The sealed bytes are uploaded to the store under their SHA-256, and that address is what goes on chain.

Opening decrypts with the recipient's own key, re-validates the schema, and **recomputes** the hash from the decrypted invoice (never trusting a hash in the payload).

## Contracts

### BusinessRegistry
- `register(name, mldsaPubKey, mlkemPubKey, payout, bindingSig)` stores the full keys (2592 and 1568 bytes). The signed 32-byte digest is `keccak256(abi.encode(TYPEHASH, chainid, registry, account, keccak(name), keccak(mlkem), payout, nonce))`; the contract passes it to the verifier. One record per account.
- `rotateEncryptionKey`, `requestPayoutChange`, `cancelPayoutChange` follow the same pattern with their own typehash. **All signed actions share one nonce counter per account** and bind chain id, contract and account, so there is no replay across chains, contracts or time.
- **Payout timelock.** `requestPayoutChange(newPayout, sig)` needs the registered account *and* an ML-DSA signature; it starts a 72-hour window and leaves the current payout in force. `cancelPayoutChange(account, sig)` needs only the ML-DSA signature, so it can be relayed from a clean wallet if the EVM account is compromised. `finalizePayoutChange` is permissionless after the delay. While a change is pending, `hasPendingPayoutChange` is true.
- `setVerified` (single attester role) sets an optional KYB badge. Getters: `getBusiness`, `payoutOf`, `mldsaKeyOf`, `isRegistered`.

### InvoiceAnchor
- `anchor(invoiceId, customer, invoiceHash, amount, uri, sig)`: caller must be registered; `sig` is the issuer's ML-DSA-87 signature over the invoice hash (the same signature carried in the envelope, verified on chain). The lookup key is `keccak256(abi.encode(issuer, keccak256(invoiceId)))`, so ids are scoped per issuer and cannot be squatted.
- `pay(key)`: customer only. `transferFrom(customer → registry.payoutOf(issuer))`, read at payment time; **no destination argument exists**. It reverts while a payout change is pending, is reentrancy-guarded, rejects false-returning / fee-on-transfer / non-contract tokens, and never holds funds.
- `markPaid` (customer's unverified claim, stored as "declared") and `dispute` (customer only, blocks `pay`).
- `amount` and `customer` are declared by the issuer and are not covered by the PQ signature (which covers the invoice hash so the envelope signature is reused); check 3 compares them with the decrypted invoice.

### PrecompileVerifier
Calls `pqcVerify(bytes,bytes,bytes)` (selector `0xf52bde0a`) at `0x…0a01` and returns true only for a clean 32-byte word equal to 1. A revert, empty data (an inactive precompile "succeeds" with no data), a short or long return, or any other value is "invalid". Each verification costs about 125k gas; registering costs about 3.3M gas because it stores 4 KB of keys.

## The six checks (`truebill-verify`)

Pure logic over a `ChainReader` (the one viem adapter is shared by the app and the agent). Each check returns a plain-English message; a check that failed only because a read failed is marked *inconclusive* (retry), never a verdict. See the README for the list. Public verification omits the recipient, so check 5 is *skipped* and does not count against the verdict.

## The agent

```
poll InvoiceAnchored(customer = me) → fetch envelope (allowed stores only, size/time capped) → open with own ML-KEM key
   → verifyInvoice (six checks) → decide() → [policy: approved senders, per-invoice cap, daily cap]
   → PAY: re-verify immediately, approve exactly the amount if needed, pay(key), read back "paid by contract"
   → REJECT / HOLD / SKIP + plain-English explanation → decisions.jsonl
```
`decide()` is plain code. Policy can only turn PAY into HOLD. The explainer (template by default, Claude optionally) runs *after* the decision, cannot change it, sees sender text only inside fenced "untrusted" tags, and any answer that tells the clerk to pay when the decision was not PAY is discarded. Held invoices are re-checked from memory (no re-download); failing stores back off and are given up on; at most 50 invoices are processed per poll.

The dashboard API (off unless `AGENT_API_TOKEN` is set) binds to 127.0.0.1, needs a bearer token, and can only read decisions and change the (strictly validated) policy file.

## Public verification

`Verify` needs no wallet: it either reads only public facts about an invoice key (who recorded it, status, declared amount) or runs the checks on an invoice file the visitor provides, in their browser.

## Design decisions worth knowing
- **One signature serves both the envelope and the chain** (raw-hash signing, no domain tag). Not exploitable (a collision between a SHAKE-256 invoice hash and a keccak registry digest is needed) but to be revisited before mainnet.
- **Full keys on chain.** Storing the 2592-byte signing key lets the contract verify without trusting a side channel, at the cost of one-off registration gas.
- **Content-addressed storage** makes the store untrusted: tampering is detected by every client.
- **Everything the agent needs to be safe is in code**, so the model is optional and replaceable.
