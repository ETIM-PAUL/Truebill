import { deriveBusinessKeys, formatAmount, getEnvelope, openInvoice, parseAmount, EnvelopeError, type Invoice, type SealKeyPair } from "truebill-envelope";
import { verifyInvoice, type ChainReader, type VerifyResult } from "truebill-verify";
import { type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { invoiceAnchorAgentAbi } from "./abi.js";
import { classifyEnvelopeProblem, decide, type Decision } from "./decide.js";
import type { DecisionEntry, DecisionLog } from "./log.js";
import { templateExplainer, type ExplainInput, type Explainer } from "./explain.js";
import { DEFAULT_POLICY, unitsOf, type PolicyStore } from "./policy.js";
import type { Item, StateStore } from "./state.js";

const erc20Abi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "o", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

export interface AgentDeps {
  publicClient: PublicClient;
  walletClient: WalletClient;
  /** The address the agent pays from; invoices must be addressed to it. */
  address: Address;
  /** Agent's ML-KEM key pair (from its recovery phrase) for opening envelopes. */
  keys: SealKeyPair;
  chain: ChainReader;
  anchor: Address;
  token: Address;
  log: DecisionLog;
  state: StateStore;
  /** First block to scan on a fresh start. */
  fromBlock?: bigint;
  /** Log scan window per request, for RPC providers that cap ranges. */
  blockChunk?: bigint;
  /** Optional hard per-invoice cap in micro-units (the policy's maxPerInvoice may lower it further). */
  maxTotal?: bigint;
  /** The human's limits (allowlist, caps). Read every poll. Default: no extra limits. */
  policy?: PolicyStore;
  /** Writes the plain-English explanation of each decision. Default: deterministic template. */
  explainer?: Explainer;
  /** Decide and log, but never send a payment. */
  dryRun?: boolean;
  /** Fetch override (tests). */
  fetchFn?: typeof fetch;
  now?: () => Date;
}

export interface RunSummary {
  scannedTo: bigint;
  newInvoices: number;
  paid: number;
  held: number;
  rejected: number;
  skipped: number;
}

export class Agent {
  constructor(private d: AgentDeps) {}

  static keysFromMnemonic(mnemonic: string, kemIndex = 0): SealKeyPair {
    return deriveBusinessKeys(mnemonic, kemIndex).seal;
  }

  /** One poll: pick up new InvoiceAnchored events for this agent, then (re)process every NEW or HOLD invoice. */
  async runOnce(): Promise<RunSummary> {
    const d = this.d;
    const st = d.state.load();
    const head = await d.publicClient.getBlockNumber({ cacheTime: 0 }); // never a cached head: a stale one delays pickup
    const chunk = d.blockChunk ?? 2000n;
    let from = BigInt(st.lastBlock) + 1n;
    if (BigInt(st.lastBlock) < 0n) from = d.fromBlock ?? 0n;

    let newInvoices = 0;
    while (from <= head) {
      const to = from + chunk - 1n < head ? from + chunk - 1n : head;
      const logs = await d.publicClient.getContractEvents({
        address: d.anchor, abi: invoiceAnchorAgentAbi, eventName: "InvoiceAnchored", args: { customer: d.address }, fromBlock: from, toBlock: to,
      });
      for (const l of logs) {
        const key = l.args.key as Hex;
        if (!st.items[key]) {
          st.items[key] = { key, uri: l.args.ciphertextURI as string, status: "NEW", attempts: 0 };
          newInvoices++;
        }
      }
      st.lastBlock = to.toString(); // advance only after the window was read successfully
      d.state.save(st);
      from = to + 1n;
    }

    const summary: RunSummary = { scannedTo: head, newInvoices, paid: 0, held: 0, rejected: 0, skipped: 0 };
    for (const item of Object.values(st.items)) {
      if (item.status !== "NEW" && item.status !== "HOLD") continue;
      await this.process(item);
      d.state.save(st);
      const status = item.status as Item["status"]; // process() mutates it
      if (status === "PAID") summary.paid++;
      else if (status === "HOLD") summary.held++;
      else if (status === "REJECTED") summary.rejected++;
      else if (status === "SKIPPED") summary.skipped++;
    }
    return summary;
  }

  private async record(item: Item, decision: Decision, extra: Partial<DecisionEntry>, status: Item["status"], ctx?: { invoice?: Invoice; result?: VerifyResult }) {
    item.status = status;
    item.attempts++;
    const sig = `${decision.action}|${decision.reasons.join("|")}|${extra.txHash ?? ""}`;
    if (item.lastLogged === sig) return; // an unchanged HOLD is not logged on every poll
    item.lastLogged = sig;
    const input: ExplainInput = {
      action: decision.action, reasons: decision.reasons,
      checks: ctx?.result?.checks.map((c) => ({ id: c.id, title: c.title, passed: c.passed, message: c.message })),
      invoice: ctx?.invoice && { claimedIssuer: ctx.invoice.issuer, registeredName: ctx.result?.context.issuerName, total: ctx.invoice.total, currency: ctx.invoice.currency, dueAt: ctx.invoice.dueAt, lines: ctx.invoice.lines, memo: ctx.invoice.memo },
    };
    // The decision is already final; the explainer only describes it and can never change it.
    const explanation = await (this.d.explainer ?? templateExplainer).explain(input).catch(() => templateExplainer.explain(input));
    this.d.log.append({ ts: (this.d.now?.() ?? new Date()).toISOString(), key: item.key, action: decision.action, reasons: decision.reasons, explanation, dryRun: this.d.dryRun || undefined, ...extra });
  }

  /** Rolling 24h total of what this agent has paid, in micro-units. */
  private spentToday(): bigint {
    const cutoff = (this.d.now?.() ?? new Date()).getTime() - 24 * 3600 * 1000;
    let sum = 0n;
    for (const it of Object.values(this.d.state.load().items)) {
      if (it.status === "PAID" && it.amount && it.paidAt && Date.parse(it.paidAt) >= cutoff) sum += BigInt(it.amount);
    }
    return sum;
  }

  private effectiveMax(): bigint | undefined {
    const fromPolicy = unitsOf((this.d.policy?.get() ?? DEFAULT_POLICY).maxPerInvoice);
    const hard = this.d.maxTotal;
    return fromPolicy !== undefined && (hard === undefined || fromPolicy < hard) ? fromPolicy : hard;
  }

  private async verify(item: Item): Promise<{ invoice: Invoice; result: VerifyResult } | { decision: Decision; terminal: boolean }> {
    const d = this.d;
    let invoice: Invoice, signature: Uint8Array;
    try {
      const envelope = await getEnvelope(item.uri, d.fetchFn);
      const opened = openInvoice({ envelope, keys: d.keys });
      invoice = opened.invoice;
      signature = opened.signature;
    } catch (e) {
      if (e instanceof EnvelopeError && e.code === "NOT_A_RECIPIENT") return { decision: { action: "SKIP", reasons: ["Envelope was not sealed to the agent's key."] }, terminal: true };
      const msg = e instanceof Error ? e.message : String(e);
      const action = classifyEnvelopeProblem(msg);
      return { decision: { action, reasons: [action === "HOLD" ? `Could not fetch the invoice yet: ${msg}` : `Invoice envelope is unusable: ${msg}`] }, terminal: action === "REJECT" };
    }
    const result = await verifyInvoice({ invoice, signature, openerAddress: d.address, chain: d.chain, maxTotal: this.effectiveMax() });
    return { invoice, result };
  }

  private async process(item: Item): Promise<void> {
    const d = this.d;
    const v = await this.verify(item);
    if ("decision" in v) {
      await this.record(item, v.decision, { uri: item.uri }, v.decision.action === "SKIP" ? "SKIPPED" : v.decision.action === "REJECT" ? "REJECTED" : "HOLD");
      return;
    }
    const { invoice, result } = v;
    const base: Partial<DecisionEntry> = { invoiceId: invoice.invoiceId, issuer: invoice.issuer, issuerName: result.context.issuerName, total: invoice.total, currency: invoice.currency };
    const policyCtx = () => ({ policy: this.d.policy?.get() ?? DEFAULT_POLICY, issuer: invoice.issuer.toLowerCase(), totalUnits: parseAmount(invoice.total, "total"), spentTodayUnits: this.spentToday() });
    let decision = decide(result, policyCtx());

    if (decision.action === "PAY") {
      // Re-verify immediately before sending: never pay on a stale reading.
      const again = await this.verify(item);
      if ("decision" in again || !again.result.verified) {
        decision = "decision" in again ? again.decision : decide(again.result, policyCtx());
      } else if (d.dryRun) {
        await this.record(item, { action: "PAY", reasons: ["All six checks passed (dry run: no payment sent)."] }, base, "HOLD", { invoice, result });
        return;
      } else {
        try {
          const txHash = await this.pay(item, invoice);
          item.amount = parseAmount(invoice.total, "total").toString();
          item.paidAt = (d.now?.() ?? new Date()).toISOString();
          await this.record(item, { action: "PAY", reasons: ["All six checks passed; paid to the registry payout address."] }, { ...base, txHash }, "PAID", { invoice, result });
        } catch (e) {
          await this.record(item, { action: "HOLD", reasons: [`Payment not completed: ${e instanceof Error ? e.message : String(e)}`] }, base, "HOLD", { invoice, result });
        }
        return;
      }
    }

    const status = decision.action === "REJECT" ? "REJECTED" : decision.action === "SKIP" ? "SKIPPED" : "HOLD";
    await this.record(item, decision, base, status, { invoice, result });
  }

  /** approve (exact amount, only if needed) then pay(key). Funds can only go to the registry payout; there is no address argument. */
  private async pay(item: Item, invoice: Invoice): Promise<Hex> {
    const d = this.d;
    const amount = parseAmount(invoice.total, "total");
    const balance = await d.publicClient.readContract({ address: d.token, abi: erc20Abi, functionName: "balanceOf", args: [d.address] });
    if (balance < amount) throw new Error(`insufficient balance (${formatAmount(balance)} < ${invoice.total})`);
    const allowance = await d.publicClient.readContract({ address: d.token, abi: erc20Abi, functionName: "allowance", args: [d.address, d.anchor] });
    const account = d.walletClient.account!;
    if (allowance < amount) {
      const ah = await d.walletClient.writeContract({ address: d.token, abi: erc20Abi, functionName: "approve", args: [d.anchor, amount], account, chain: d.walletClient.chain });
      const ar = await d.publicClient.waitForTransactionReceipt({ hash: ah });
      if (ar.status !== "success") throw new Error("approval transaction failed");
    }
    const ph = await d.walletClient.writeContract({ address: d.anchor, abi: invoiceAnchorAgentAbi, functionName: "pay", args: [item.key], account, chain: d.walletClient.chain });
    const pr = await d.publicClient.waitForTransactionReceipt({ hash: ph });
    if (pr.status !== "success") throw new Error("pay transaction failed");
    const after = await d.publicClient.readContract({ address: d.anchor, abi: invoiceAnchorAgentAbi, functionName: "getInvoice", args: [item.key] });
    if (after.paidVia !== 1) throw new Error("payment did not register on chain");
    return ph;
  }
}
