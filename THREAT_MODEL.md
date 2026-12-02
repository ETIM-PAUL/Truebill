# TrueBill threat model

TrueBill stops invoice **impersonation** and **payout redirection**. It does not stop a real supplier who chooses to defraud you, and it says so.

## What we protect
1. The *destination* of every payment.
2. The *authenticity* of an invoice (who issued it, that it was not altered).
3. The *confidentiality* of invoice contents (prices, customers).
4. The agent's authority to spend.

## Assumptions
- QoreChain's `pqcVerify` precompile verifies ML-DSA-87 correctly (we confirmed a good signature is accepted and a tampered one rejected on testnet, and that garbage input returns false rather than reverting).
- ML-DSA-87 and ML-KEM-1024 (NIST level 5) are secure; QoreSeal, our sealing library, is marked "pending external review" by its authors.
- Users keep their 24-word phrase safe. Losing it loses the keys; leaking it lets anyone sign as the business.
- The EVM wallet key and the ML-DSA key are not both stolen.

## Threats and mitigations

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| Fake supplier sends an invoice | Must carry a valid signature from a registered ML-DSA-87 key and match that business's on-chain record | A scammer registers a look-alike *name* and signs validly. Mitigated by look-alike detection, a domain-proof verified badge, warnings in every screen, and an agent that holds such invoices. Residual: if no business with that name is verified, the namesake can only be called "shared"; the attester is a single trusted account; names far from any registered one are not compared |
| "Our bank details changed" (email compromise) | There is no payout field in an invoice (the schema refuses one); payment goes only to the registry payout, which `pay()` reads itself | None for the payment route |
| EVM wallet key stolen, attacker redirects payouts | `requestPayoutChange` also needs the ML-DSA signature; 72-hour public window; the owner can cancel with only the ML-DSA key, relayed from a clean wallet; `pay()` and every verifier refuse while a change is pending | The owner must notice within 72 hours. No automatic notification yet |
| Both keys stolen | Not preventable by this design | Total loss of the business identity; the ML-DSA signing key cannot be rotated |
| Competitor reads prices and customers | ML-KEM-1024 sealing in the browser; the chain and store see ciphertext and a hash | Metadata is public: who invoices whom, when, and the declared amount |
| Harvest now, decrypt after Q-Day | ML-KEM-1024 key encapsulation | None known at NIST level 5 |
| Signature forgery after Q-Day | ML-DSA-87 signatures, verified on chain; the agent's payments are native-lane transactions carrying a post-quantum signature | A human using a browser wallet still sends classical EVM transactions limited by an EVM window; a quantum attacker could forge those within the window's limits (they cannot forge invoices or redirect payouts, which need the ML-DSA key). Recovery-phrase mode removes this for registering, invoicing and paying; payout changes remain wallet-signed. The phrase is entered in the browser, so it is only as safe as that tab |
| Tampered invoice or envelope | Content-addressed storage (every download is hash-checked); the hash is recomputed after decryption and compared to the anchor; amount and customer compared too | None for integrity |
| Replay of an old invoice or signature | Per-issuer unique invoice id, random nonce in the invoice, paid state on chain; every registry signature binds chain, contract, account and a single nonce counter | None |
| Prompt injection into the agent | The model cannot choose payees or amounts and cannot change a decision; invoice text is fenced as untrusted; permissive model answers on non-PAY decisions are discarded; the payment call takes only an invoice key | The agent may HOLD a good invoice (a safe failure); explanations come from the template if the model misbehaves |
| Malicious chain data aimed at the agent (SSRF, huge downloads, spam) | Envelope fetches only from allowed store origins, no redirects, 256 KB cap, 10 s timeout; backoff, give-up and per-poll limits; policy caps | A determined flood can still delay processing; run the agent with a limited-funds key |
| Agent key compromised | Dedicated key with small balance; daily and per-invoice caps in policy | Funds in that account are at risk up to the cap per day |
| Attacker uploads junk to the store | Per-envelope and total size caps; content addressing | No per-IP rate limit: put the store behind a reverse proxy |
| Customer falsely marks an invoice paid | Stored as "declared", distinct from a payment made through the contract | Supplier-side tools must treat only contract payments as proof |
| A real supplier overbills | Out of scope | Dispute flag, agent caps and approved senders limit exposure |

## Self-audit summary
Slither found nothing above informational. Manual review found two medium issues (SSRF / unbounded download of a chain-supplied address, and work amplification by invoice spam) and several low ones; all medium and the actionable low issues are fixed with tests, and mutation checks (deliberately breaking `pay()` routing, the timelock, re-registration and the agent's decision) confirm the invariant tests catch regressions. This was done by an AI assistant with the author; it is **not** an independent audit and no human third-party review has taken place.

## Known limitations
Testnet only (the precompile is testnet-only); the verifier contract is immutable; the single attester is a trusted role; raw 32-byte signatures have no cross-contract domain tag (not exploitable today); the public lookup shows declared amounts and parties.
