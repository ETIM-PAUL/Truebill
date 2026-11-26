import { Onboard } from "./components/Onboard";

export function App() {
  return (
    <div className="shell">
      <header className="top">
        <div className="brand">True<span>Bill</span></div>
        <div className="hint">QoreChain testnet</div>
      </header>
      <main>
        <Onboard />
      </main>
    </div>
  );
}
