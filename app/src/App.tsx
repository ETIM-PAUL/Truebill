import { useState } from "react";
import { CreateInvoice } from "./components/CreateInvoice";
import { Onboard } from "./components/Onboard";

type Tab = "register" | "invoice";

export function App() {
  const [tab, setTab] = useState<Tab>("register");
  return (
    <div className="shell">
      <header className="top">
        <div className="brand">True<span>Bill</span></div>
        <nav className="tabs" aria-label="Sections">
          <button type="button" aria-pressed={tab === "register"} onClick={() => setTab("register")}>Register</button>
          <button type="button" aria-pressed={tab === "invoice"} onClick={() => setTab("invoice")}>New invoice</button>
        </nav>
        <div className="hint">QoreChain testnet</div>
      </header>
      <main>{tab === "register" ? <Onboard /> : <CreateInvoice />}</main>
    </div>
  );
}
