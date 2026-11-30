import { useState } from "react";
import { CreateInvoice } from "./components/CreateInvoice";
import { AgentDashboard } from "./components/AgentDashboard";
import { Inbox } from "./components/Inbox";
import { PayoutSettings } from "./components/PayoutSettings";
import { Onboard } from "./components/Onboard";
import { KeysProvider } from "./lib/keysContext";

type Tab = "register" | "invoice" | "inbox" | "payout" | "agent";

export function App() {
  const [tab, setTab] = useState<Tab>("register");
  return (
    <KeysProvider>
      <div className="shell">
        <header className="top">
          <div className="brand">True<span>Bill</span></div>
          <nav className="tabs" aria-label="Sections">
            <button type="button" aria-pressed={tab === "register"} onClick={() => setTab("register")}>Register</button>
            <button type="button" aria-pressed={tab === "invoice"} onClick={() => setTab("invoice")}>New invoice</button>
            <button type="button" aria-pressed={tab === "inbox"} onClick={() => setTab("inbox")}>Inbox</button>
            <button type="button" aria-pressed={tab === "payout"} onClick={() => setTab("payout")}>Payout</button>
            <button type="button" aria-pressed={tab === "agent"} onClick={() => setTab("agent")}>Agent</button>
          </nav>
          <div className="hint">QoreChain testnet</div>
        </header>
        <main>{tab === "register" ? <Onboard /> : tab === "invoice" ? <CreateInvoice /> : tab === "inbox" ? <Inbox /> : tab === "payout" ? <PayoutSettings /> : <AgentDashboard />}</main>
      </div>
    </KeysProvider>
  );
}
