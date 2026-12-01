## Deployed addresses (testnet, EVM chain id 9800)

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
