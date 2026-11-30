import { useState } from "react";
import { CreateInvoice } from "./components/CreateInvoice";
import { Inbox } from "./components/Inbox";
import { Onboard } from "./components/Onboard";
import { KeysProvider } from "./lib/keysContext";

type Tab = "register" | "invoice" | "inbox";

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
          </nav>
          <div className="hint">QoreChain testnet</div>
        </header>
        <main>{tab === "register" ? <Onboard /> : tab === "invoice" ? <CreateInvoice /> : <Inbox />}</main>
      </div>
    </KeysProvider>
  );
}
