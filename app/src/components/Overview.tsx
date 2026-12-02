import { BUSINESS_REGISTRY, CHAIN_ID, CURRENCY, EXPLORER, INVOICE_ANCHOR } from "../lib/config";
import { DEMO_LINKS, demoLinksAvailable } from "../lib/demo";
import { Icon } from "./Icons";

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

const CHECKS = [
  "Issuer is registered",
  "Signature is genuine",
  "Matches the on-chain record",
  "Payout details are final",
  "Addressed to you",
  "Not paid, disputed or unusual",
];

const FLOW = [
  { t: "Sign", d: "The supplier signs the invoice in their browser with a quantum-safe key (ML-DSA-87)." },
  { t: "Seal", d: "It is encrypted so only the customer can read it (ML-KEM-1024). The store only holds ciphertext." },
  { t: "Anchor", d: "A fingerprint of the invoice is recorded on QoreChain. The chain checks the signature itself." },
  { t: "Check and pay", d: "The customer, or their AI agent, runs six checks. Payment goes only to the supplier's registered payout address." },
];

/** The landing page: what TrueBill is, where each kind of user starts, and what is live on chain. */
export function Overview() {
  return (
    <>
      <section className="hero">
        <div>
          <h1 className="display">Invoices that prove themselves.</h1>
          <p className="lede big">
            Every TrueBill invoice is signed with a quantum-safe key, encrypted for the customer and anchored on QoreChain. Before any money moves, a person or an AI agent can check that it is real.
          </p>
          <div className="row">
            <a className="btn primary" href="#/verify">Verify an invoice</a>
            <a className="btn secondary" href="#/inbox">Open the customer inbox</a>
          </div>
          <p className="hint">Verifying needs no account and no wallet.</p>
        </div>

        <figure className="specimen" aria-label="Example of a verified invoice">
          <figcaption className="spec-head">
            <span>Example result</span>
            <span className="mono">INV-2026-0042</span>
          </figcaption>
          <div className="spec-body">
            <div className="spec-from">
              <b>Acme Supplies</b>
              <span className="hint">450.00 {CURRENCY}, due in 30 days</span>
            </div>
            <ul className="checks compact">
              {CHECKS.map((c) => (
                <li key={c} className="pass"><span className="mark" aria-hidden>✓</span><span>{c}</span></li>
              ))}
            </ul>
            <div className="stamp" aria-hidden>Safe to pay</div>
          </div>
        </figure>
      </section>

      <section aria-labelledby="who">
        <h2 id="who" className="section-title">Choose your side</h2>
        <div className="roles">
          <div className="role-card supplier">
            <h3>Supplier</h3>
            <p className="hint">You send invoices and want to be paid, with no way for anyone to impersonate you.</p>
            <a className="action" href="#/register"><span><b>Register your business</b><small>Publish your name and keys once.</small></span><Icon name="chevron" size={18} /></a>
            <a className="action" href="#/invoice"><span><b>Create an invoice</b><small>Sign it, encrypt it and send it.</small></span><Icon name="chevron" size={18} /></a>
            <a className="action" href="#/payout"><span><b>Change your payout address</b><small>Changes wait 72 hours, so a stolen wallet cannot reroute payments.</small></span><Icon name="chevron" size={18} /></a>
          </div>
          <div className="role-card customer">
            <h3>Customer</h3>
            <p className="hint">You receive invoices and want to know each one is genuine before you pay.</p>
            <a className="action" href="#/inbox"><span><b>Open your inbox</b><small>Decrypt invoices and pay the ones that pass.</small></span><Icon name="chevron" size={18} /></a>
            <a className="action" href="#/agent"><span><b>Run the AI payer</b><small>An agent that pays genuine invoices, rejects fakes and explains why.</small></span><Icon name="chevron" size={18} /></a>
          </div>
        </div>
      </section>

      {demoLinksAvailable() && (
        <section aria-labelledby="try">
          <h2 id="try" className="section-title">Try it on real invoices</h2>
          <p className="hint" style={{ marginTop: -8, marginBottom: 14 }}>These are recorded on QoreChain testnet. Each link opens the public check and runs it against the chain.</p>
          <div className="demo-links">
            {DEMO_LINKS.map((d) => (
              <a key={d.key} className="action" href={`#/verify?key=${d.key}`}>
                <span><b>{d.label}</b><small>{d.blurb}</small></span><Icon name="chevron" size={18} />
              </a>
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="how">
        <h2 id="how" className="section-title">How an invoice travels</h2>
        <ol className="flow">
          {FLOW.map((f, i) => (
            <li key={f.t}><span className="n">{i + 1}</span><b>{f.t}</b><p className="hint">{f.d}</p></li>
          ))}
        </ol>
      </section>

      <section className="step live" aria-labelledby="live">
        <h2 id="live">Live on QoreChain testnet</h2>
        <dl className="kv">
          <dt>Network</dt><dd>QoreChain testnet (chain {CHAIN_ID})</dd>
          <dt>Business registry</dt><dd>{BUSINESS_REGISTRY ? <a className="mono" href={`${EXPLORER}/address/${BUSINESS_REGISTRY}`} target="_blank" rel="noreferrer">{short(BUSINESS_REGISTRY)}</a> : <span className="hint">Not configured</span>}</dd>
          <dt>Invoice anchor</dt><dd>{INVOICE_ANCHOR ? <a className="mono" href={`${EXPLORER}/address/${INVOICE_ANCHOR}`} target="_blank" rel="noreferrer">{short(INVOICE_ANCHOR)}</a> : <span className="hint">Not configured</span>}</dd>
          <dt>Payment currency</dt><dd>{CURRENCY}, a test stablecoin</dd>
        </dl>
      </section>
    </>
  );
}
