# TrueBill

**Invoices that humans and AI agents can trust.** Every invoice is signed by a registered business with a quantum-safe key (ML-DSA-87), encrypted so only the customer can read it (ML-KEM-1024), and anchored on QoreChain by its hash. Money can only ever go to the payout address stored in an on-chain registry, never to an address written in an invoice, and changing that address takes a 72-hour public delay.

Built for the [Build Before Q-Day](https://build.qorechain.io/) hackathon, **Encrypted Apps** track (also entered for Best AI-Native Build, see [AI_USAGE.md](AI_USAGE.md)).

> **Status:** deployed and exercised on QoreChain testnet (addresses below). The agent has paid a genuine invoice and rejected a scam and a tampered one on the live chain. Remaining gaps are listed under *Honest limitations*.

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
seed prepare               # registers each account's ML-DSA key and opens its EVM window (use --dry-run first; --role X for one account)
seed deploy                # deploys, then proves the verifier against the REAL precompile
seed distribute --qor 5    # optional: if only the deployer was funded, send QOR to the other accounts
seed seed
seed invoice genuine --store-url <your public store URL>
seed env --store-url <your public store URL>
seed addresses --readme    # fills the address block below
```
**fUSD gotcha:** tokens sent to a `qor1…` address with a *native* send arrive as a bank coin (`erc20:0x…`), which contracts cannot see. Run `seed convert --role customer --amount N` to turn them into the ERC-20 balance (the customer needs this before it can pay an invoice).

Then `pnpm --filter truebill-app dev` for the web app and `pnpm --filter truebill-agent start` for the agent (`agent/.env` is read automatically; set `DRY_RUN=1` there to decide and log without paying). The envelope store must be reachable by the app and the agent; run `truebill-store` behind HTTPS and list its origin in `STORE_ORIGINS` (agent) and `VITE_STORE_URL` (app).

## Deployed addresses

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

### Try it without a wallet

Open the live app, **https://truebill.lysthq.com**, go to **Verify** and paste one of these invoice keys (or open `https://truebill.lysthq.com/#/verify?key=<key>` for a shareable link that checks itself). They are real records on QoreChain testnet.

| Key | What you will see |
| --- | --- |
| `0x9243a036abbdd7984d07f5c6db3402e4c53d5c4605e3c543fa46c93c64a4d3f7` | **Paid.** Recorded by the registered business Acme Supplies (`0x4DEb…2b8B`) and settled by the AI payer. |
| `0x0e5b178e75ebd9220d4e24f18a00086ced798104efe6e22540214303938b6b99` | **Possible impersonation** (red). The sender (`0x2Eb5…8388`) also calls itself "Acme Supplies" but is not verified, and a verified business with an almost identical name exists. |
| `0xabababababababababababababababababababababababababababababababab` | **No such invoice.** Nothing was ever recorded under this key. |

### Live testnet run (1 December 2026)

Real transactions from this repository's toolkit and agent:

| What | Transaction |
| --- | --- |
| Genuine 25 fUSD invoice anchored by Acme | [`0x5c5b4b4e…`](https://explore.qore.network/tx/0x5c5b4b4e69cc6de8e2599680f9dab5f920acd5a585b4aae34ba8d589007cc8ae) |
| **Agent paid it** (25 fUSD to Acme's payout address, nothing to Acme's own address) | [`0xf4744ec9…`](https://explore.qore.network/tx/0xf4744ec9d299576c6a762eff30c926181b6c966397869d2c04339721031aaf1a) |
| Scam invoice (claims to be Acme, signed by another key) anchored by the scammer; the agent **rejected** it | [`0x8ba7846d…`](https://explore.qore.network/tx/0x8ba7846d54ac410112f8ada155bd726d4588cbbd98a21c7b81f195ed620c12dd) |
| Tampered invoice (envelope differs from what Acme anchored); the agent **rejected** it | [`0x206d69e1…`](https://explore.qore.network/tx/0x206d69e106d91f8791acb3f34a0ced657f2cbbb0ecc894d522ab67164a89bdb4) |

### Second live run (2 December 2026): hosted on Fly.io

The app, the envelope store and the AI payer all run on Fly.io at <https://truebill.lysthq.com>. Three fresh invoices were sent through the public store and the **hosted** agent decided on each, with no one touching it:

| Invoice | Sent by | What the hosted agent did |
| --- | --- | --- |
| `INV-DEMO-MX65L8JM-1`, genuine, 25 fUSD | Acme Supplies | **Paid** to Acme's registered payout address ([payment tx](https://explore.qore.network/tx/0xb52b220e89d7329dcded0de16e47ae8d38940ed024e36f453a9dcf9184635ed0)) |
| `INV-DEMO-MX65L41R-1`, scam, 25 fUSD | A look-alike account also named "Acme Supplies" | **Rejected**: the signature does not match the registered key, and the invoice was never recorded by the business it names |
| `INV-DEMO-MX65KWHI-1`, tampered | Acme Supplies | **Rejected**: the 500 fUSD invoice in the envelope does not match the 25 fUSD fingerprint recorded on chain |

The ML-DSA-87 binding signatures for registering Acme, the customer and the look-alike were verified on chain by the real `pqcVerify` precompile.

### Names are claims, addresses are identities

Anyone can register any display name. A scammer can register "Acme Supplies" from a second address, then issue invoices that pass **all six checks** (valid signature, recorded on chain, its own payout). So TrueBill also asks who else uses the name:

- **Look-alike detection.** Every registration is read from the registry's events. Names that match once case, spacing, punctuation, accents, legal suffixes (Inc, Ltd, GmbH…) and look-alike letters (Cyrillic `а`, `1` for `l`, `rn` for `m`) are ignored, or that are one typo apart, are flagged. Logic: [`lookalike.ts`](packages/truebill-verify/src/lookalike.ts).
- **Verified badge = domain proof.** A business publishes `https://<its domain>/.well-known/truebill.json` naming its chain, the registry and its address. The attester fetches it (HTTPS, no redirects) and sets the on-chain `verifiedLevel`. A copycat cannot publish that file on a domain it does not control. Level 1 means "controls this domain", not "audited".
- **What each side does.** The public Verify page turns red ("Possible impersonation") for an unverified namesake of a verified business and amber when a name is shared and nobody is verified. The Inbox and file check warn too, and the Inbox asks the customer to confirm the sender before it enables Pay. The agent **holds** such invoices instead of paying; approving that exact address in the dashboard releases it.
- **Operating it.**

```bash
pnpm --filter truebill-deploy seed proof acme acme.com     # prints the file to publish
pnpm --filter truebill-deploy seed attest acme acme.com    # attester only: checks the domain, sets the badge
pnpm --filter truebill-deploy seed unverify acme           # attester only: removes it
pnpm --filter truebill-deploy seed invoice namesake        # demo: a fully valid invoice from the look-alike
```

On testnet, the demo Acme is verified against this app's own domain ([proof file](https://truebill.lysthq.com/.well-known/truebill.json), [attestation tx](https://explore.qore.network/tx/0xf4b7b3712f8dc781f84301c513e8aa8c0b0cb76c2be0ee74f93a56cd6fc20bf8)). The look-alike cannot be attested: pointing it at that domain fails because the file names Acme's address. Result on the hosted agent:

| Invoice | Sent by | Result |
| --- | --- | --- |
| `INV-DEMO-MX6DDR5O-1`, 25 fUSD, valid in every cryptographic way | The look-alike "Acme Supplies" (own keys, own payout) | **Held**: not verified, and a verified business with an almost identical name exists. Not paid. |
| `INV-DEMO-MX6DDYQU-1`, 25 fUSD | The verified Acme Supplies | **Paid** |

### Track record and plain-language decisions

- **Track record.** The public Verify page and the Inbox show a sender's history, read from `InvoiceAnchored` events and each invoice's outcome: invoices issued, paid through the contract, disputed, still open, how many *different* customers have paid it, and the average days to pay. It is facts, not a score. A dispute is listed first and outweighs any amount of good history. One paying customer is "limited history", because a business can pay its own invoices to build a record. Only the newest 200 invoices are read. Logic: [`reputation.ts`](app/src/lib/reputation.ts).
- **Explained decisions.** Every agent decision gets a short plain-English explanation and a concrete "What to do" line (confirm with the supplier by a trusted channel, approve the sender, wait for the payout change, and so on). The next step is chosen by code ([`nextStep`](agent/src/explain.ts)), never by the model. With `OPENAI_API_KEY` set (or `ANTHROPIC_API_KEY`), a model words it naturally and is given the decision and next step as facts. OpenAI is used when its key is set; set `EXPLAINER_PROVIDER` to `openai`, `anthropic` or `template` to choose. Any answer that tells you to pay a non-PAY invoice, times out or fails is replaced by the built-in text. The dashboard shows the explanation, the reasons and the six checks behind each decision. To turn it on in the hosted agent, put `OPENAI_API_KEY` (and optionally `OPENAI_MODEL`, default `gpt-4o-mini`) in `agent/.env` and run `scripts/fly-agent-deploy.sh truebill truebill.lysthq.com`. The provider receives each invoice's line descriptions and memo, so leave the key unset if that is not acceptable; the built-in text needs nothing sent anywhere.

### The agent's payments carry a post-quantum signature

An EVM transaction on QoreChain is classical (secp256k1) by design; the explorer labels it "not quantum-safe". The native lane is different: its transactions are hybrid-signed (secp256k1 plus ML-DSA-87). A native `MsgCrossVMCall` can call an EVM contract, so the agent sends its payments that way:

- **One transaction, post-quantum signed.** `approve` (only if needed) and `pay` go in a single native transaction with a `PQCHybridSignature` extension, so they succeed or fail together. Code: [`sendEvmCallsHybrid`](packages/truebill-native/src/index.ts).
- **Same contract rules.** The contract sees the agent's own EVM address as `msg.sender` (checked on testnet), so `pay()` still reads the payout from the registry and pays only that address. After sending, the agent reads the invoice back and only records PAID if the chain says it is paid.
- **No EVM window needed.** Verified on testnet by closing the agent account's window first: the payment still went through. That also removes the expiring-window failure mode for the agent.
- **Proof on chain.** Payment [`BCCA7C2C…7A97`](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/BCCA7C2C844C6D5B86380D40321C5BB611FE374B0479DF77C72F75BDF2B47A97): two `MsgCrossVMCall` messages (token, then anchor) and a `qorechain.pqc.v1.PQCHybridSignature` extension. It cost 0.18 QOR in fees (about 606k gas used of 1.2M).
- **Choose the lane.** `AGENT_TX_LANE=pq` (default when a REST endpoint is known, which is testnet) or `evm` (classical; needs an open window, which the agent then renews by itself unless `AGENT_AUTO_WINDOW=false`). The dashboard shows the lane and marks each payment "Post-quantum signed".
- **Recovery-phrase mode in the web app.** Register, New invoice and Inbox (Pay) offer **"Recovery phrase (post-quantum)"** next to the browser wallet. The same 24 words that derive your invoice-signing and encryption keys also derive a QoreChain account; the app signs a hybrid native transaction in the browser (no wallet, no EVM window) and sends it through this site's REST proxy, which forwards only an already-signed transaction (`/cosmos/tx/v1beta1/txs` and `/simulate`). The account needs about 1 QOR for its first registration and about 0.2 QOR per invoice. Gas is estimated by the chain (simulation plus 15%), not guessed. Your business is registered under the phrase's account, not a wallet's, so use the phrase you registered with. Verified live: a fresh phrase registered a business ([tx](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/3AD3B261612C50136EF38FB1F21D3A1623BCCA9CE11E16B7D697BEFC8467CF55)) and sent an invoice ([tx](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/412B11D7F32C768DE8CB74DB3E4D368D4F2231F5D13A6D0EF712B951799B2DD4)) from a browser, both with a `PQCHybridSignature`; the hosted agent then found, checked and paid it ([payment](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/8D05A79C1E065949BC82D9853579B1331240033F6055AF6D4E659B06E12DA77A)).
- **Events on this lane are invisible to `eth_getLogs`.** The contract emits them, but QoreChain's EVM log index does not return events from a cross-VM call. So invoices and registrations sent this way are found by searching transactions for calls to the contract and decoding their calldata ([`listCrossVmCalls`](packages/truebill-native/src/index.ts), [`anchorsFromCalls`](packages/truebill-verify/src/crossvm.ts)). The agent, the Inbox, the track record and the look-alike directory all read both sources, and a failed search is reported, never treated as "nothing found".
- **Not covered.** Payout changes and everything else a browser wallet does remain classical EVM transactions; a wallet still pays at the user's own risk of the window limits. Anyone who calls the contracts through the native lane with a different tool must send the contract address in lowercase for these searches to find it (this app and the agent already do). The cost is real: the native lane charges more gas than the EVM lane (registering used 4.49M gas against 3.34M on the EVM lane). A cross-VM transaction's hash is a Cosmos hash: use the REST link, not the EVM explorer view.

On the classical lane the agent checks its EVM window every 30 seconds and opens a fresh one while an hour (3,600 blocks) or 40 transactions of headroom remain (a window lasts about five hours). If renewal fails it backs off five minutes and shows a red warning on the dashboard. Shared native-lane code lives in [`packages/truebill-native`](packages/truebill-native/src/index.ts). The supplier and demo accounts are not covered: reopen those with `seed prepare`.

## Deploying (Fly.io)

Two Fly apps, so the website holds no secrets:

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

## Testing and assurance

At the time of writing: 106 contract tests (unit, 512-run fuzz, invariants such as "`pay()` only ever moves funds to the registry payout of that moment"), 43 envelope, 42 verify, 8 store, 32 app, 12 deploy, 73 agent (including the real agent loop against the real contracts on a local chain), 5 pqc-spike, and six headless-Chrome end-to-end suites that also scan every network request for leaked phrases, keys or invoice text.

A self-audit (Slither plus manual review plus mutation checks) found and fixed two medium issues (an SSRF/unbounded-download path via the chain-supplied envelope address, and work amplification by invoice spam). It is **an AI-assisted self-review, not an independent audit**. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Honest limitations

- The three demo invoices from the first testnet run (1 December) point at an envelope store that ran on the author's machine, so their contents can no longer be fetched. The invoices from the second run (2 December, below) are stored on the public store and open normally.
- Testnet only. QoreChain's PQC precompile is testnet-only at the time of writing, and QoreSeal is marked "pending external review" upstream.
- TrueBill cannot stop a real supplier who chooses to defraud you. It stops impersonation and payout redirection.
- Who invoices whom (and the declared amount) is visible on chain; invoice contents are not.
- The ML-DSA signing key cannot be rotated; if it leaks the business must register a new account.
- A look-alike business with the same display name but its own genuine keys is *genuine to the six checks*. It is caught by the separate name check above, which needs a verified business to compare against: if nobody has been verified, a namesake is flagged as "shared" but cannot be called an impersonation. Badges are set by one attester account, so that account is a trust anchor (a multi-party attester is not built).
- No independent security audit has been done.

## Credits

Everything below is used under its own licence. Application code in this repository is MIT licensed (see [LICENSE](LICENSE)).

- **QoreChain** libraries and kits: [`@qorechain/pqc`](https://www.npmjs.com/package/@qorechain/pqc) (ML-DSA-87, ML-KEM-1024, SHAKE-256), [`@qorechain/qoreseal`](https://www.npmjs.com/package/@qorechain/qoreseal) (multi-recipient sealing), [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk) and [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) (native-lane key registration, EVM window, helpers), [`@qorechain/qorex-rainbowkit`](https://www.npmjs.com/package/@qorechain/qorex-rainbowkit) (QoreX wallet connector), and the `create-qorechain-dapp` **viem-wagmi** template the app started from. Also QoreChain's `pqcVerify` precompile and the testnet fUSD token.
- **Web:** [React](https://react.dev), [Vite](https://vitejs.dev), [wagmi](https://wagmi.sh), [viem](https://viem.sh), [RainbowKit](https://www.rainbowkit.com), [TanStack Query](https://tanstack.com/query).
- **Crypto helpers:** [@scure/bip39](https://github.com/paulmillr/scure-bip39) (recovery phrases).
- **Contracts and tooling:** [Foundry](https://book.getfoundry.sh/) (forge, anvil) and `forge-std`, [Slither](https://github.com/crytic/slither) (static analysis), Solidity 0.8.24.
- **Testing:** [Vitest](https://vitest.dev), [Playwright](https://playwright.dev) (`playwright-core`, driving Chrome), [tsx](https://github.com/privatenumber/tsx), TypeScript.
- **AI:** Claude (Anthropic) wrote most of the code under human direction, and the agent's plain-English explanations can optionally be written by OpenAI or Claude. See [AI_USAGE.md](AI_USAGE.md).

## Licence

MIT. See [LICENSE](LICENSE).
