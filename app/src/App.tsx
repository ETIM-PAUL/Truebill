import { Component, useEffect, useState, type ReactNode } from "react";
import { useAccount } from "wagmi";
import { AgentDashboard } from "./components/AgentDashboard";
import { CreateInvoice } from "./components/CreateInvoice";
import { Icon } from "./components/Icons";
import { Inbox } from "./components/Inbox";
import { Onboard } from "./components/Onboard";
import { Overview } from "./components/Overview";
import { PayoutSettings } from "./components/PayoutSettings";
import { PublicVerify } from "./components/PublicVerify";
import { CHAIN_ID } from "./lib/config";
import { KeysProvider } from "./lib/keysContext";
import { SigningProvider } from "./lib/signing";

type Role = "public" | "supplier" | "customer";

const TABS = [
  { id: "home", label: "Overview", title: "Overview", role: "public", icon: "home" },
  { id: "verify", label: "Verify", title: "Verify an invoice", role: "public", icon: "verify" },
  { id: "register", label: "Register", title: "Register your business", role: "supplier", icon: "register" },
  { id: "invoice", label: "New invoice", title: "New invoice", role: "supplier", icon: "invoice" },
  { id: "payout", label: "Payout", title: "Payout settings", role: "supplier", icon: "payout" },
  { id: "inbox", label: "Inbox", title: "Inbox", role: "customer", icon: "inbox" },
  { id: "agent", label: "Agent", title: "Agent", role: "customer", icon: "agent" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** The sidebar sections. Each role gets its own colour, carried through the whole page. */
const GROUPS: { role: Role; name: string; blurb: string }[] = [
  { role: "public", name: "Anyone", blurb: "No wallet needed" },
  { role: "supplier", name: "Supplier", blurb: "Send invoices, get paid" },
  { role: "customer", name: "Customer", blurb: "Check invoices, pay safely" },
];
const ROLE_NAME: Record<Role, string> = { public: "Anyone", supplier: "Supplier", customer: "Customer" };

/** #/verify?key=0x… style routes, so a result can be linked to. No route shows the Overview; an unknown route falls back to Verify (the public front door). */
function tabFromHash(): Tab {
  const h = window.location.hash;
  if (h === "" || h === "#" || h === "#/") return "home";
  const m = /^#\/([a-z]+)/.exec(h);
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

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Read-only wallet status. Connecting happens on the screens that need a wallet. */
function WalletChip() {
  const { address, chainId, isConnected } = useAccount();
  const state = !isConnected ? "off" : chainId !== CHAIN_ID ? "wrong" : "on";
  return (
    <span className="chip" data-state={state} role="status">
      <span className="dot" aria-hidden />
      {state === "off" ? "Wallet not connected" : state === "wrong" ? "Wrong network" : <>{short(address ?? "")} <span className="chip-net">on QoreChain testnet</span></>}
    </span>
  );
}

export function App() {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    const on = () => { setTab(tabFromHash()); setMenu(false); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const current = TABS.find((t) => t.id === tab)!;
  useEffect(() => { document.title = tab === "home" ? "TrueBill" : `${current.title} · TrueBill`; }, [tab, current.title]);
  useEffect(() => {
    if (!menu) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [menu]);
  const go = (t: Tab) => { window.location.hash = `#/${t}`; setTab(t); setMenu(false); };

  return (
    <SigningProvider>
    <KeysProvider>
      <div className="app" data-role={current.role}>
        <a className="skip" href="#main">Skip to content</a>
        <aside className="side">
          <div className="side-bar">
            <a className="brand" href="#/" aria-label="TrueBill overview">
              <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="currentColor" opacity=".18" /><path d="M9 17l5 5 9-12" stroke="currentColor" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span>True<b>Bill</b></span>
            </a>
            <button type="button" className="menu-btn" aria-expanded={menu} aria-controls="side-nav" onClick={() => setMenu((m) => !m)}>
              <Icon name={menu ? "close" : "menu"} /> Menu
            </button>
          </div>
          <nav id="side-nav" className={menu ? "open" : ""} aria-label="Sections">
            {GROUPS.map((g) => (
              <div key={g.role} className="group" data-role={g.role} role="group" aria-label={g.name}>
                <div className="group-head"><span className="dot" aria-hidden /><b>{g.name}</b><span>{g.blurb}</span></div>
                {TABS.filter((t) => t.role === g.role).map((t) => (
                  <button key={t.id} type="button" className="nav-item" aria-pressed={tab === t.id} aria-current={tab === t.id ? "page" : undefined} onClick={() => go(t.id)}>
                    <Icon name={t.icon} />{t.label}
                  </button>
                ))}
              </div>
            ))}
            <p className="side-foot">QoreChain testnet. Test funds only.</p>
          </nav>
        </aside>

        <div className={tab === "home" ? "stage wide" : "stage"}>
          <div className="topline">
            <p className="crumbs">
              <span className="role-pill">{ROLE_NAME[current.role]}</span>
              {tab !== "home" && <><Icon name="chevron" size={14} /><span>{current.title}</span></>}
            </p>
            <WalletChip />
          </div>
          <main id="main" className="content">
            <Boundary resetKey={tab}>
              {tab === "home" ? <Overview /> : tab === "verify" ? <PublicVerify /> : tab === "register" ? <Onboard /> : tab === "invoice" ? <CreateInvoice /> : tab === "inbox" ? <Inbox /> : tab === "payout" ? <PayoutSettings /> : <AgentDashboard />}
            </Boundary>
          </main>
          <footer className="foot">TrueBill checks invoices against the chain. It cannot stop a real supplier who chooses to defraud you. Testnet only.</footer>
        </div>
      </div>
    </KeysProvider>
    </SigningProvider>
  );
}
