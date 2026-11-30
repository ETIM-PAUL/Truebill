# TrueBill

**Invoices that humans and AI agents can trust.** Every invoice is signed by a registered business with a quantum-safe key (ML-DSA-87), encrypted so only the customer can read it (ML-KEM-1024), and anchored on QoreChain by its hash. Money can only ever go to the payout address stored in an on-chain registry, never to an address written in an invoice, and changing that address takes a 72-hour public delay.

Built for the [Build Before Q-Day](https://build.qorechain.io/) hackathon, **Encrypted Apps** track (also entered for Best AI-Native Build, see [AI_USAGE.md](AI_USAGE.md)).

> **Status:** the code, tests and deploy tooling are complete. Deployment to QoreChain testnet is in the address block below; until it is filled in, nothing here claims a live deployment.

## The problem and the idea

Invoice fraud is mostly a *payout-redirect* problem: a scammer impersonates a supplier, or hacks their email, and sends "new bank details". TrueBill removes the thing that gets forged.

- **No payout field exists in an invoice.** The schema rejects one. Payment goes only to the address in `BusinessRegistry`.
- **Identity is a key, not a name.** An invoice must carry a valid ML-DSA-87 signature from the issuer's registered key, and match the issuer's on-chain record.
- **Privacy.** Invoices are encrypted in the browser to the customer's ML-KEM-1024 key. The chain and the file store see only a hash and ciphertext.
- **Payout changes are slow on purpose.** A change needs the registered key's signature, then a 72-hour public window in which it can be cancelled, and invoices are red (and payment is blocked) until it is final.
- **An AI accounts-payable agent** pays invoices unattended, but *code* decides, not the model. Six checks must pass; the model only explains the outcome in plain English.

### The six checks (the same code runs in the web app and the agent)
1. The issuer is a registered business.
2. The ML-DSA-87 signature is valid for the issuer's registered key.
3. The invoice matches the issuer's on-chain record (hash, amount, customer).
4. The issuer has no pending payout change.
5. The invoice is addressed to the person or agent opening it.
6. It is not already paid or disputed, and is within the customer's limits.

## How it meets the Encrypted Apps requirements

| Requirement | Where |
| --- | --- |
| ML-KEM-1024 encryption for QoreChain-addressed recipients | `packages/truebill-envelope` seals every invoice to the customer's registered ML-KEM-1024 key (QoreSeal, pure `mlkem` mode) |
| Registered recipient keys | `BusinessRegistry` stores each business's ML-KEM-1024 key; the app also resolves keys from the chain's KEM registry |
| ML-DSA key binding | Registration signs `(chain, registry, account, name, ML-KEM key, payout, nonce)` with the account's ML-DSA-87 key; the contract verifies it on chain through QoreChain's `pqcVerify` precompile |
| Client-side encryption and decryption | Seal and open run in the browser and in the agent's own process; no server ever sees plaintext |

## Screens

Verify (public, no wallet) · Register · New invoice · Inbox (with the six checks) · Payout settings (timelock) · Agent dashboard (decisions, limits, approved senders).

## Architecture in one picture

```
 Supplier browser                         QoreChain testnet                      Customer browser / Agent
 ────────────────                         ─────────────────                      ────────────────────────
 build invoice (no payout field)
 hash = SHAKE-256(canonical JSON)
 sign hash  ── ML-DSA-87
 seal {invoice, signature} ── ML-KEM-1024 ─► envelope ─► envelope store (ciphertext only, content-addressed)
 anchor(hash, customer, amount, uri, sig) ─► InvoiceAnchor ◄── verify sig via pqcVerify precompile
                                             BusinessRegistry (keys, payout, 72h timelock)
                                                   │
                                                   ▼
                                             fetch envelope by hash, open with own ML-KEM key
                                             run the six checks (reads registry + anchor)
                                             pay(invoiceKey): funds go only to registry payout
```
Details: [ARCHITECTURE.md](ARCHITECTURE.md). Threats, mitigations and what is *not* solved: [THREAT_MODEL.md](THREAT_MODEL.md).

## Repository layout

| Path | What |
| --- | --- |
| `contracts/` | Solidity (Foundry): `BusinessRegistry`, `InvoiceAnchor`, `PrecompileVerifier`, tests |
| `packages/truebill-envelope/` | Invoice schema, canonical hashing, sign + seal/open, key derivation from one 24-word phrase |
| `packages/truebill-verify/` | The six checks, shared by the app and the agent |
| `packages/truebill-store/` | Tiny content-addressed envelope store (ciphertext only) |
| `app/` | React + wagmi + RainbowKit/QoreX web app (all screens) |
| `agent/` | The accounts-payable agent, policy, explanations, local dashboard API |
| `deploy/` | Testnet deploy + demo-data toolkit |
| `packages/pqc-spike/` | Early proof that the PQC libraries work in Node and the browser |

## Run it

**Requirements:** Node 22, [pnpm](https://pnpm.io/) 9+, [Foundry](https://book.getfoundry.sh/) (forge, anvil), Google Chrome (only for the browser tests).

```bash
git clone <this repo> && cd TrueBill
pnpm install
(cd contracts && forge install foundry-rs/forge-std --no-git)
pnpm -r build
```

### 1. Check everything works (no network, no funds needed)
```bash
pnpm -r test                       # TypeScript unit and integration tests
(cd contracts && forge test)       # contracts: unit, fuzz, invariant tests
pnpm --filter truebill-app test:e2e   # six headless-Chrome suites (needs Chrome)
```
The agent's and the deploy toolkit's integration tests run the real contracts on a local `anvil` chain (they skip themselves if `anvil` or `forge build` output is missing).

### 2. Try the whole flow on a local chain (about 3 minutes)
This uses a test-only verifier that accepts every signature (anvil has no post-quantum precompile). The agent's own checks still verify real ML-DSA-87 signatures.
```bash
anvil &                                                              # local chain on :8545
STORE_DIR=/tmp/tb-store PORT=8787 pnpm --filter truebill-store start &   # envelope store on :8787
seed() { pnpm --silent --filter truebill-deploy seed "$@"; }          # shorthand used below (bash or zsh)
seed keys   --network local
seed fund   --network local
seed deploy --network local
seed seed   --network local                                          # Acme, customer, a look-alike scammer
seed invoice genuine  --network local --amount 30
seed invoice scam     --network local
seed invoice tampered --network local
seed env    --network local --store-url http://localhost:8787
pnpm --filter truebill-agent start                                   # watches, checks, pays only the genuine one
```
You will see the agent pay the genuine invoice to Acme's payout address and reject the other two, each with a plain-English reason in `agent/decisions.jsonl`.

### 3. Run on QoreChain testnet
The toolkit does everything after the faucet step. Full steps with explanations are printed by `seed help`; in short:
```bash
seed() { pnpm --silent --filter truebill-deploy seed "$@"; }          # as above
seed keys                  # prints four addresses; BACK UP deploy/.seed/ (it holds the phrases)
# claim QOR + fUSD for each address at https://dashboard.qorechain.io/faucet
seed status                # shows what each account still lacks
seed prepare               # registers each account's ML-DSA key and opens its EVM window (use --dry-run first)
seed deploy                # deploys, then proves the verifier against the REAL precompile
seed seed
seed invoice genuine --store-url <your public store URL>
seed env --store-url <your public store URL>
seed addresses --readme    # fills the address block below
```
Then `pnpm --filter truebill-app dev` for the web app and `pnpm --filter truebill-agent start` for the agent (`agent/.env` is read automatically; set `DRY_RUN=1` there to decide and log without paying). The envelope store must be reachable by the app and the agent; run `truebill-store` behind HTTPS and list its origin in `STORE_ORIGINS` (agent) and `VITE_STORE_URL` (app).

## Deployed addresses

<!-- ADDRESSES:START -->
**Not deployed to testnet yet.** This block is filled in automatically by `seed addresses --readme` once the contracts are live, and lists every QoreChain testnet address the project uses.
<!-- ADDRESSES:END -->

## Testing and assurance

At the time of writing: 106 contract tests (unit, 512-run fuzz, invariants such as "`pay()` only ever moves funds to the registry payout of that moment"), 43 envelope, 42 verify, 8 store, 32 app, 12 deploy, 73 agent (including the real agent loop against the real contracts on a local chain), 5 pqc-spike, and six headless-Chrome end-to-end suites that also scan every network request for leaked phrases, keys or invoice text.

A self-audit (Slither plus manual review plus mutation checks) found and fixed two medium issues (an SSRF/unbounded-download path via the chain-supplied envelope address, and work amplification by invoice spam). It is **an AI-assisted self-review, not an independent audit**. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Honest limitations

- Testnet only. QoreChain's PQC precompile is testnet-only at the time of writing, and QoreSeal is marked "pending external review" upstream.
- TrueBill cannot stop a real supplier who chooses to defraud you. It stops impersonation and payout redirection.
- Who invoices whom (and the declared amount) is visible on chain; invoice contents are not.
- The ML-DSA signing key cannot be rotated; if it leaks the business must register a new account.
- A look-alike business with the same display name but its own genuine keys is *genuine to the checks*; the agent's approved-senders list is the control, and is off by default.
- No independent security audit has been done.

## Credits

Everything below is used under its own licence. Application code in this repository is MIT licensed (see [LICENSE](LICENSE)).

- **QoreChain** libraries and kits: [`@qorechain/pqc`](https://www.npmjs.com/package/@qorechain/pqc) (ML-DSA-87, ML-KEM-1024, SHAKE-256), [`@qorechain/qoreseal`](https://www.npmjs.com/package/@qorechain/qoreseal) (multi-recipient sealing), [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk) and [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) (native-lane key registration, EVM window, helpers), [`@qorechain/qorex-rainbowkit`](https://www.npmjs.com/package/@qorechain/qorex-rainbowkit) (QoreX wallet connector), and the `create-qorechain-dapp` **viem-wagmi** template the app started from. Also QoreChain's `pqcVerify` precompile and the testnet fUSD token.
- **Web:** [React](https://react.dev), [Vite](https://vitejs.dev), [wagmi](https://wagmi.sh), [viem](https://viem.sh), [RainbowKit](https://www.rainbowkit.com), [TanStack Query](https://tanstack.com/query).
- **Crypto helpers:** [@scure/bip39](https://github.com/paulmillr/scure-bip39) (recovery phrases).
- **Contracts and tooling:** [Foundry](https://book.getfoundry.sh/) (forge, anvil) and `forge-std`, [Slither](https://github.com/crytic/slither) (static analysis), Solidity 0.8.24.
- **Testing:** [Vitest](https://vitest.dev), [Playwright](https://playwright.dev) (`playwright-core`, driving Chrome), [tsx](https://github.com/privatenumber/tsx), TypeScript.
- **AI:** Claude (Anthropic) wrote most of the code under human direction, and optionally writes the agent's plain-English explanations. See [AI_USAGE.md](AI_USAGE.md).

## Licence

MIT. See [LICENSE](LICENSE).
