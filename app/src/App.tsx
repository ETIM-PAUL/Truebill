import { Component, useEffect, useState, type ReactNode } from "react";
import { AgentDashboard } from "./components/AgentDashboard";
import { CreateInvoice } from "./components/CreateInvoice";
import { Inbox } from "./components/Inbox";
import { Onboard } from "./components/Onboard";
import { PayoutSettings } from "./components/PayoutSettings";
import { PublicVerify } from "./components/PublicVerify";
import { KeysProvider } from "./lib/keysContext";

const TABS = [
  { id: "verify", label: "Verify", title: "Verify an invoice" },
  { id: "register", label: "Register", title: "Register your business" },
  { id: "invoice", label: "New invoice", title: "New invoice" },
  { id: "inbox", label: "Inbox", title: "Inbox" },
  { id: "payout", label: "Payout", title: "Payout settings" },
  { id: "agent", label: "Agent", title: "Agent" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** #/verify?key=0x… style routes, so a result can be linked to. Unknown routes fall back to Verify (the public front door). */
function tabFromHash(): Tab {
  const m = /^#\/([a-z]+)/.exec(window.location.hash);
  return (TABS.find((t) => t.id === m?.[1])?.id ?? "verify") as Tab;
}

/** A broken screen must never leave a blank page. */
class Boundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null; key: string }> {
  state = { error: null as Error | null, key: this.props.resetKey };
  static getDerivedStateFromError(error: Error) { return { error }; }
  static getDerivedStateFromProps(p: { resetKey: string }, s: { key: string }) { return p.resetKey !== s.key ? { error: null, key: p.resetKey } : null; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="banner bad" role="alert">
        <b>Something went wrong on this screen.</b> Your keys and funds are not affected. Reload the page and try again.
        <div className="hint" style={{ color: "inherit" }}>{this.state.error.message}</div>
      </div>
    );
  }
}

export function App() {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  useEffect(() => {
    const on = () => setTab(tabFromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  useEffect(() => { document.title = `${TABS.find((t) => t.id === tab)!.title} · TrueBill`; }, [tab]);
  const go = (t: Tab) => { window.location.hash = `#/${t}`; setTab(t); };

  return (
    <KeysProvider>
      <div className="shell">
        <header className="top">
          <div className="brand">True<span>Bill</span></div>
          <nav className="tabs" aria-label="Sections">
            {TABS.map((t) => (
              <button key={t.id} type="button" aria-pressed={tab === t.id} onClick={() => go(t.id)}>{t.label}</button>
            ))}
          </nav>
          <div className="hint">QoreChain testnet</div>
        </header>
        <main>
          <Boundary resetKey={tab}>
            {tab === "verify" ? <PublicVerify /> : tab === "register" ? <Onboard /> : tab === "invoice" ? <CreateInvoice /> : tab === "inbox" ? <Inbox /> : tab === "payout" ? <PayoutSettings /> : <AgentDashboard />}
          </Boundary>
        </main>
        <footer className="foot">TrueBill checks invoices against the chain. It cannot stop a real supplier who chooses to defraud you. Testnet only.</footer>
      </div>
    </KeysProvider>
  );
}
