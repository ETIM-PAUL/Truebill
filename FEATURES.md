# Features in detail

Back to the [README](README.md).

## Names are claims, addresses are identities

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

## Track record and plain-language decisions

- **Track record.** The public Verify page and the Inbox show a sender's history, read from `InvoiceAnchored` events and each invoice's outcome: invoices issued, paid through the contract, disputed, still open, how many *different* customers have paid it, and the average days to pay. It is facts, not a score. A dispute is listed first and outweighs any amount of good history. One paying customer is "limited history", because a business can pay its own invoices to build a record. Only the newest 200 invoices are read. Logic: [`reputation.ts`](app/src/lib/reputation.ts).
- **Explained decisions.** Every agent decision gets a short plain-English explanation and a concrete "What to do" line (confirm with the supplier by a trusted channel, approve the sender, wait for the payout change, and so on). The next step is chosen by code ([`nextStep`](agent/src/explain.ts)), never by the model. With `OPENAI_API_KEY` set (or `ANTHROPIC_API_KEY`), a model words it naturally and is given the decision and next step as facts. OpenAI is used when its key is set; set `EXPLAINER_PROVIDER` to `openai`, `anthropic` or `template` to choose. Any answer that tells you to pay a non-PAY invoice, times out or fails is replaced by the built-in text. The dashboard shows the explanation, the reasons and the six checks behind each decision. To turn it on in the hosted agent, put `OPENAI_API_KEY` (and optionally `OPENAI_MODEL`, default `gpt-4o-mini`) in `agent/.env` and run `scripts/fly-agent-deploy.sh truebill truebill.lysthq.com`. The provider receives each invoice's line descriptions and memo, so leave the key unset if that is not acceptable; the built-in text needs nothing sent anywhere.

## The agent's payments carry a post-quantum signature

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
