# Testnet evidence

Live records and transactions from TrueBill on QoreChain testnet. Contract addresses are in the [README](README.md#deployed-contracts).

## Try it without a wallet

Open the live app, **https://truebill.lysthq.com**, go to **Verify** and paste one of these invoice keys (or open `https://truebill.lysthq.com/#/verify?key=<key>` for a shareable link that checks itself). They are real records on QoreChain testnet.

| Key | What you will see |
| --- | --- |
| `0x9243a036abbdd7984d07f5c6db3402e4c53d5c4605e3c543fa46c93c64a4d3f7` | **Paid.** Recorded by the registered business Acme Supplies (`0x4DEb…2b8B`) and settled by the AI payer. |
| `0x0e5b178e75ebd9220d4e24f18a00086ced798104efe6e22540214303938b6b99` | **Possible impersonation** (red). The sender (`0x2Eb5…8388`) also calls itself "Acme Supplies" but is not verified, and a verified business with an almost identical name exists. |
| `0xabababababababababababababababababababababababababababababababab` | **No such invoice.** Nothing was ever recorded under this key. |

## Live testnet run (1 December 2026)

Real transactions from this repository's toolkit and agent:

| What | Transaction |
| --- | --- |
| Genuine 25 fUSD invoice anchored by Acme | [`0x5c5b4b4e…`](https://explore.qore.network/tx/0x5c5b4b4e69cc6de8e2599680f9dab5f920acd5a585b4aae34ba8d589007cc8ae) |
| **Agent paid it** (25 fUSD to Acme's payout address, nothing to Acme's own address) | [`0xf4744ec9…`](https://explore.qore.network/tx/0xf4744ec9d299576c6a762eff30c926181b6c966397869d2c04339721031aaf1a) |
| Scam invoice (claims to be Acme, signed by another key) anchored by the scammer; the agent **rejected** it | [`0x8ba7846d…`](https://explore.qore.network/tx/0x8ba7846d54ac410112f8ada155bd726d4588cbbd98a21c7b81f195ed620c12dd) |
| Tampered invoice (envelope differs from what Acme anchored); the agent **rejected** it | [`0x206d69e1…`](https://explore.qore.network/tx/0x206d69e106d91f8791acb3f34a0ced657f2cbbb0ecc894d522ab67164a89bdb4) |

## Second live run (2 December 2026): hosted on Fly.io

The app, the envelope store and the AI payer all run on Fly.io at <https://truebill.lysthq.com>. Three fresh invoices were sent through the public store and the **hosted** agent decided on each, with no one touching it:

| Invoice | Sent by | What the hosted agent did |
| --- | --- | --- |
| `INV-DEMO-MX65L8JM-1`, genuine, 25 fUSD | Acme Supplies | **Paid** to Acme's registered payout address ([payment tx](https://explore.qore.network/tx/0xb52b220e89d7329dcded0de16e47ae8d38940ed024e36f453a9dcf9184635ed0)) |
| `INV-DEMO-MX65L41R-1`, scam, 25 fUSD | A look-alike account also named "Acme Supplies" | **Rejected**: the signature does not match the registered key, and the invoice was never recorded by the business it names |
| `INV-DEMO-MX65KWHI-1`, tampered | Acme Supplies | **Rejected**: the 500 fUSD invoice in the envelope does not match the 25 fUSD fingerprint recorded on chain |

The ML-DSA-87 binding signatures for registering Acme, the customer and the look-alike were verified on chain by the real `pqcVerify` precompile.
