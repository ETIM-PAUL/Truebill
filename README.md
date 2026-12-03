# TrueBill

[![CI](https://github.com/ETIM-PAUL/Truebill/actions/workflows/ci.yml/badge.svg)](https://github.com/ETIM-PAUL/Truebill/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Network: QoreChain testnet](https://img.shields.io/badge/network-QoreChain%20testnet-6f6cf0)

![TrueBill](assets/cover.png)

**Invoices that humans and AI agents can trust.** Every invoice is signed by a registered business with a quantum-safe key (ML-DSA-87), encrypted so only the customer can read it (ML-KEM-1024), and anchored on QoreChain by its hash. Money can only ever go to the payout address stored in an on-chain registry, never to an address written in an invoice, and changing that address takes a 72-hour public delay.

Built for the [Build Before Q-Day](https://build.qorechain.io/) hackathon, **Encrypted Apps** track (also entered for Best AI-Native Build, see [AI_USAGE.md](AI_USAGE.md)).

> **Status:** deployed and exercised on QoreChain testnet ([addresses](#deployed-contracts)). The agent has paid a genuine invoice and rejected a scam and a tampered one on the live chain. Remaining gaps are listed under [Limitations](#limitations).

**Live demo:** <https://truebill.lysthq.com>

## Table of contents

- [Screenshots](#screenshots)
- [About](#about)
- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Usage](#usage)
- [Testing](#testing)
- [Deployment](#deployment)
- [Deployed contracts](#deployed-contracts)
- [Project structure](#project-structure)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [License](#license)
- [Acknowledgements](#acknowledgements)

## Screenshots

<table>
<tr>
<td width="50%" valign="top"><img src="assets/screenshots/overview.png" alt="Overview" width="100%"><br><sub><b>Overview</b></sub></td>
<td width="50%" valign="top"><img src="assets/screenshots/register.png" alt="Business registration" width="100%"><br><sub><b>Business registration</b></sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="assets/screenshots/new-invoice.png" alt="New invoice" width="100%"><br><sub><b>New invoice</b></sub></td>
<td width="50%" valign="top"><img src="assets/screenshots/invoice-sent.png" alt="Invoice signed, encrypted and anchored" width="100%"><br><sub><b>Invoice signed, encrypted and anchored</b></sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="assets/screenshots/verify.png" alt="Public verification with look-alike warning" width="100%"><br><sub><b>Public verification with look-alike warning</b></sub></td>
<td width="50%" valign="top"><img src="assets/screenshots/agent.png" alt="AI agent decisions" width="100%"><br><sub><b>AI agent decisions</b></sub></td>
</tr>
<tr>
<td colspan="2"><img src="assets/screenshots/explorer.png" alt="Agent payment on the QoreChain explorer" width="100%"><br><sub><b>Agent payment on the QoreChain explorer</b></sub></td>
</tr>
</table>

## About

Invoice fraud is mostly a *payout-redirect* problem: a scammer impersonates a supplier, or hacks their email, and sends "new bank details". TrueBill removes the thing that gets forged.

## Features

- **No payout field exists in an invoice.** The schema rejects one. Payment goes only to the address in `BusinessRegistry`.
- **Identity is a key, not a name.** An invoice must carry a valid ML-DSA-87 signature from the issuer's registered key, and match the issuer's on-chain record.
- **Privacy.** Invoices are encrypted in the browser to the customer's ML-KEM-1024 key. The chain and the file store see only a hash and ciphertext.
- **Payout changes are slow on purpose.** A change needs the registered key's signature, then a 72-hour public window in which it can be cancelled, and invoices are red (and payment is blocked) until it is final.
- **An AI accounts-payable agent** pays invoices unattended, but *code* decides, not the model. Six checks must pass; the model only explains the outcome in plain English.
- **Look-alike detection and verified badges.** Names that resemble another business are flagged, and a business can prove it controls a domain.
- **Track record.** A sender's on-chain history is shown before you pay.
- **Post-quantum signed payments.** The agent, and recovery-phrase mode in the web app, send hybrid-signed native transactions.

More in [FEATURES.md](FEATURES.md).

### The six checks (the same code runs in the web app and the agent)
1. The issuer is a registered business.
2. The ML-DSA-87 signature is valid for the issuer's registered key.
3. The invoice matches the issuer's on-chain record (hash, amount, customer).
4. The issuer has no pending payout change.
5. The invoice is addressed to the person or agent opening it.
6. It is not already paid or disputed, and is within the customer's limits.

### How it meets the Encrypted Apps requirements

| Requirement | Where |
| --- | --- |
| ML-KEM-1024 encryption for QoreChain-addressed recipients | `packages/truebill-envelope` seals every invoice to the customer's registered ML-KEM-1024 key (QoreSeal, pure `mlkem` mode) |
| Registered recipient keys | `BusinessRegistry` stores each business's ML-KEM-1024 key; the app also resolves keys from the chain's KEM registry |
| ML-DSA key binding | Registration signs `(chain, registry, account, name, ML-KEM key, payout, nonce)` with the account's ML-DSA-87 key; the contract verifies it on chain through QoreChain's `pqcVerify` precompile |
| Client-side encryption and decryption | Seal and open run in the browser and in the agent's own process; no server ever sees plaintext |

## Architecture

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

## Tech stack

| Layer | Technology |
| --- | --- |
| Smart contracts | Solidity 0.8.24, Foundry |
| Post-quantum cryptography | ML-DSA-87, ML-KEM-1024, SHAKE-256 (`@qorechain/pqc`, `@qorechain/qoreseal`) |
| Web app | React, Vite, TypeScript, wagmi, viem, RainbowKit |
| Agent | Node.js, TypeScript; optional OpenAI or Claude explanations |
| Testing | Vitest, Playwright (`playwright-core`), Foundry, Slither |
| Hosting | Fly.io |

## Getting started

### Prerequisites

- Node.js 22
- [pnpm](https://pnpm.io/) 9+
- [Foundry](https://book.getfoundry.sh/) (forge, anvil)
- Google Chrome (only for the browser tests)

### Installation

```bash
git clone https://github.com/ETIM-PAUL/Truebill.git
cd Truebill
pnpm install
(cd contracts && forge install foundry-rs/forge-std --no-git)
pnpm -r build
```

### Configuration

Copy the example files and fill them in (the testnet toolkit can do this for you with `seed env`). Never commit `.env` files.

| File | Used by |
| --- | --- |
| [`app/.env.example`](app/.env.example) | Web app |
| [`agent/.env.example`](agent/.env.example) | AI accounts-payable agent |

## Usage

To try the live app without a wallet, see [TESTNET.md](TESTNET.md).

### Local chain (about 3 minutes)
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

### QoreChain testnet
The toolkit does everything after the faucet step. Full steps with explanations are printed by `seed help`; in short:
```bash
seed() { pnpm --silent --filter truebill-deploy seed "$@"; }          # as above
seed keys                  # prints four addresses; BACK UP deploy/.seed/ (it holds the phrases)
# claim QOR + fUSD for each address at https://dashboard.qorechain.io/faucet
seed status                # shows what each account still lacks
seed prepare               # registers each account's ML-DSA key and opens its EVM window (use --dry-run first; --role X for one account)
seed deploy                # deploys, then proves the verifier against the REAL precompile
seed distribute --qor 5    # optional: if only the deployer was funded, send QOR to the other accounts
seed seed
seed invoice genuine --store-url <your public store URL>
seed env --store-url <your public store URL>
seed addresses --readme    # fills the Deployed contracts block in this README
```
**fUSD gotcha:** tokens sent to a `qor1…` address with a *native* send arrive as a bank coin (`erc20:0x…`), which contracts cannot see. Run `seed convert --role customer --amount N` to turn them into the ERC-20 balance (the customer needs this before it can pay an invoice).

Then `pnpm --filter truebill-app dev` for the web app and `pnpm --filter truebill-agent start` for the agent (`agent/.env` is read automatically; set `DRY_RUN=1` there to decide and log without paying). The envelope store must be reachable by the app and the agent; run `truebill-store` behind HTTPS and list its origin in `STORE_ORIGINS` (agent) and `VITE_STORE_URL` (app).

## Testing

No network or funds needed.

```bash
pnpm -r test                       # TypeScript unit and integration tests
(cd contracts && forge test)       # contracts: unit, fuzz, invariant tests
pnpm --filter truebill-app test:e2e   # six headless-Chrome suites (needs Chrome)
```
The agent's and the deploy toolkit's integration tests run the real contracts on a local `anvil` chain (they skip themselves if `anvil` or `forge build` output is missing).

At the time of writing: 106 contract tests (unit, 512-run fuzz, invariants such as "`pay()` only ever moves funds to the registry payout of that moment"), 43 envelope, 42 verify, 8 store, 32 app, 12 deploy, 73 agent (including the real agent loop against the real contracts on a local chain), 5 pqc-spike, and six headless-Chrome end-to-end suites that also scan every network request for leaked phrases, keys or invoice text.

A self-audit (Slither plus manual review plus mutation checks) found and fixed two medium issues (an SSRF/unbounded-download path via the chain-supplied envelope address, and work amplification by invoice spam). It is **an AI-assisted self-review, not an independent audit**. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Deployment

Hosted on Fly.io as two apps, so the website holds no secrets:

| App | What it runs | Secrets |
| --- | --- | --- |
| `<name>` | The app, the envelope store (1 GB volume) and the REST proxy | none |
| `<name>-agent` | The AI payer and its dashboard API (1 GB volume for its log, scan position and policy) | `AGENT_PRIVATE_KEY`, `AGENT_MNEMONIC`, `AGENT_API_TOKEN` as Fly secrets |

```bash
fly auth login
scripts/fly-deploy.sh <name>           # website + store
# stop any agent running on your own machine first: two agents on one key would race
scripts/fly-agent-deploy.sh <name>     # agent; reads its secrets from agent/.env, never prints them
curl https://<name>.fly.dev/health https://<name>-agent.fly.dev/health
```

Then open `https://<name>.fly.dev/#/agent` and paste `AGENT_API_TOKEN`. Contract addresses are the public testnet ones in `fly.toml` and `fly.agent.toml`.

Because the agent's dashboard is on the internet, its token must be 32+ characters, wrong tokens are throttled per IP (10 per 10 minutes), and it only accepts browser calls from your app's origin. The agent key is a dedicated, low-value **testnet** key. Anyone can upload ciphertext to the store, so uploads are limited per IP and the volume is capped. The three older demo invoices still point at `localhost`; invoices created on the hosted app are stored on Fly.

## Deployed contracts

<!-- ADDRESSES:START -->
| Contract | Address | Deployed in |
| --- | --- | --- |
| BusinessRegistry | [`0xae8e059713990449bac08316fc94fdf0b97bd1f7`](https://explore.qore.network/address/0xae8e059713990449bac08316fc94fdf0b97bd1f7) | block 11053860, tx [`0x438d582e…`](https://explore.qore.network/tx/0x438d582e792aa6804a59289bbc4c0f7a7eda20ede9782d7750fbfc64b8def80a) |
| InvoiceAnchor | [`0xa6557a36aa465131daba69f91a6023bfde98693b`](https://explore.qore.network/address/0xa6557a36aa465131daba69f91a6023bfde98693b) | block 11053863, tx [`0x655d800c…`](https://explore.qore.network/tx/0x655d800c88b63cac66cbf2565f45f748b649847ebe92d28d38393fc2064c99dc) |
| PrecompileVerifier | [`0x5bc9d7eb1ddb01e729afb136c200e06e19536246`](https://explore.qore.network/address/0x5bc9d7eb1ddb01e729afb136c200e06e19536246) | block 11053858, tx [`0xfc204abf…`](https://explore.qore.network/tx/0xfc204abf9a29dde05c1f1a9101a7693f5df42631d82e7cc255d4dcf00a2770c6) |
| Payment token (fUSD) | [`0x97143B771D34ddb9130b807b135Ae675A5a963CA`](https://explore.qore.network/address/0x97143B771D34ddb9130b807b135Ae675A5a963CA) | pre-existing |

| Demo account | Role | Address |
| --- | --- | --- |
| Deployer | deploys the contracts; attester for the verified badge | [`0x7C61FfaC0a04c21d66330E8664a4B9B7F25E0092`](https://explore.qore.network/address/0x7C61FfaC0a04c21d66330E8664a4B9B7F25E0092) |
| Acme Supplies | the genuine supplier | [`0x4DEbee2CF613BEC051fDC26b6A5F7D1997032b8B`](https://explore.qore.network/address/0x4DEbee2CF613BEC051fDC26b6A5F7D1997032b8B) |
| Acme payout | the registered payout address (the only place Acme invoices are paid) | [`0x6f8dF49FA87AC9F7e8e707761F3aa1496e5A7558`](https://explore.qore.network/address/0x6f8dF49FA87AC9F7e8e707761F3aa1496e5A7558) |
| Globex Procurement | the customer; its AI agent pays from this account | [`0x7e375baC5E5243211312A23b7BD1095Db574D69E`](https://explore.qore.network/address/0x7e375baC5E5243211312A23b7BD1095Db574D69E) |
| "Acme Supplies" (scammer) | a look-alike with the same display name and its own keys | [`0x2Eb586FF0Afe3f1d1ac27fA70A0B4fDc64A58388`](https://explore.qore.network/address/0x2Eb586FF0Afe3f1d1ac27fA70A0B4fDc64A58388) |

The verifier calls QoreChain's `pqcVerify` precompile (0x…0a01), testnet only at the time of writing.
<!-- ADDRESSES:END -->

Sample invoice keys and live transactions: [TESTNET.md](TESTNET.md).

## Project structure

| Path | What |
| --- | --- |
| `contracts/` | Solidity (Foundry): `BusinessRegistry`, `InvoiceAnchor`, `PrecompileVerifier`, tests |
| `packages/truebill-envelope/` | Invoice schema, canonical hashing, sign + seal/open, key derivation from one 24-word phrase |
| `packages/truebill-verify/` | The six checks, shared by the app and the agent |
| `packages/truebill-store/` | Tiny content-addressed envelope store (ciphertext only) |
| `app/` | React + wagmi + RainbowKit/QoreX web app (all screens) |
| `agent/` | The accounts-payable agent, policy, explanations, local dashboard API |
| `packages/truebill-native/` | Post-quantum (hybrid-signed) native-lane transactions |
| `deploy/` | Testnet deploy + demo-data toolkit |
| `packages/pqc-spike/` | Early proof that the PQC libraries work in Node and the browser |

## Limitations

- The three demo invoices from the first testnet run (1 December) point at an envelope store that ran on the author's machine, so their contents can no longer be fetched. The invoices from the [second run (2 December)](TESTNET.md) are stored on the public store and open normally.
- Testnet only. QoreChain's PQC precompile is testnet-only at the time of writing, and QoreSeal is marked "pending external review" upstream.
- TrueBill cannot stop a real supplier who chooses to defraud you. It stops impersonation and payout redirection.
- Who invoices whom (and the declared amount) is visible on chain; invoice contents are not.
- The ML-DSA signing key cannot be rotated; if it leaks the business must register a new account.
- A look-alike business with the same display name but its own genuine keys is *genuine to the six checks*. It is caught by the separate [name check](FEATURES.md), which needs a verified business to compare against: if nobody has been verified, a namesake is flagged as "shared" but cannot be called an impersonation. Badges are set by one attester account, so that account is a trust anchor (a multi-party attester is not built).
- No independent security audit has been done.

## Contributing

Issues and pull requests are welcome.

1. Fork the repository and create a feature branch.
2. Make your change and add tests.
3. Run `pnpm -r build`, `pnpm -r test` and `(cd contracts && forge test)`.
4. Open a pull request describing the change.

Never commit secrets: `.env` files, private keys or recovery phrases.

## License

MIT. See [LICENSE](LICENSE).

## Acknowledgements

Everything below is used under its own licence. Application code in this repository is MIT licensed (see [LICENSE](LICENSE)).

- **QoreChain** libraries and kits: [`@qorechain/pqc`](https://www.npmjs.com/package/@qorechain/pqc) (ML-DSA-87, ML-KEM-1024, SHAKE-256), [`@qorechain/qoreseal`](https://www.npmjs.com/package/@qorechain/qoreseal) (multi-recipient sealing), [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk) and [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) (native-lane key registration, EVM window, helpers), [`@qorechain/qorex-rainbowkit`](https://www.npmjs.com/package/@qorechain/qorex-rainbowkit) (QoreX wallet connector), and the `create-qorechain-dapp` **viem-wagmi** template the app started from. Also QoreChain's `pqcVerify` precompile and the testnet fUSD token.
- **Web:** [React](https://react.dev), [Vite](https://vitejs.dev), [wagmi](https://wagmi.sh), [viem](https://viem.sh), [RainbowKit](https://www.rainbowkit.com), [TanStack Query](https://tanstack.com/query).
- **Crypto helpers:** [@scure/bip39](https://github.com/paulmillr/scure-bip39) (recovery phrases).
- **Contracts and tooling:** [Foundry](https://book.getfoundry.sh/) (forge, anvil) and `forge-std`, [Slither](https://github.com/crytic/slither) (static analysis), Solidity 0.8.24.
- **Testing:** [Vitest](https://vitest.dev), [Playwright](https://playwright.dev) (`playwright-core`, driving Chrome), [tsx](https://github.com/privatenumber/tsx), TypeScript.
- **AI:** Claude (Anthropic) wrote most of the code under human direction, and the agent's plain-English explanations can optionally be written by OpenAI or Claude. See [AI_USAGE.md](AI_USAGE.md).
