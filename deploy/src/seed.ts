import { bytesToHex, hexToBytes, keccak256, stringToBytes, type Address, type Hex, type PublicClient } from "viem";
import { mldsa87 } from "@qorechain/pqc";
import { deriveBusinessKeys, formatAmount, invoiceHash, newNonce, parseAmount, putEnvelope, sealInvoice, type Invoice } from "truebill-envelope";
import { artifact, evmWallet, sendTx, type Deployment } from "./deploy.js";
import type { SeedAccounts } from "./accounts.js";

export interface SeedCtx {
  pub: PublicClient;
  net: { name: string; hasPrecompile: boolean };
  accounts: SeedAccounts;
  dep: Deployment;
  /** Base URL of the envelope store (truebill-store) the demo invoices are uploaded to. */
  storeUrl: string;
  log?: (s: string) => void;
}

const log = (c: SeedCtx, s: string) => (c.log ?? (() => {}))(s);
const reg = () => artifact("BusinessRegistry", "BusinessRegistry");
const anc = () => artifact("InvoiceAnchor", "InvoiceAnchor");
const tokenArt = () => artifact("MockTokens", "MockERC20");

export const NAMES = { acme: "Acme Supplies", customer: "Globex Procurement", scammer: "Acme Supplies" } as const;

/** Registers one business, signing the binding with its ML-DSA-87 key. The digest is read from the contract, so it cannot drift. Idempotent. */
export async function registerBusiness(c: SeedCtx, role: "acme" | "customer" | "scammer"): Promise<{ account: Address; txHash?: Hex }> {
  const acct = c.accounts[role];
  const keys = deriveBusinessKeys(acct.mnemonic);
  const wallet = await evmWallet(c.net as never, acct.mnemonic);
  const account = wallet.account!.address;
  const r = reg();
  if (await c.pub.readContract({ address: c.dep.registry, abi: r.abi, functionName: "isRegistered", args: [account] })) {
    log(c, `${role} already registered`);
    return { account };
  }
  const payout = (role === "acme" ? acct.payoutEvm : acct.evm) as Address;
  const mlkem = bytesToHex(keys.seal.mlkemPublicKey);
  const nonce = (await c.pub.readContract({ address: c.dep.registry, abi: r.abi, functionName: "nonces", args: [account] })) as bigint;
  const digest = (await c.pub.readContract({ address: c.dep.registry, abi: r.abi, functionName: "registerDigest", args: [account, NAMES[role], mlkem, payout, nonce] })) as Hex;
  const sig = bytesToHex(mldsa87.sign(keys.signing.secretKey, hexToBytes(digest)));
  const txHash = await sendTx(c.pub, wallet, { address: c.dep.registry, abi: r.abi, functionName: "register", args: [NAMES[role], bytesToHex(keys.signing.publicKey), mlkem, payout, sig] });
  log(c, `registered ${role} "${NAMES[role]}" ${account} (payout ${payout})`);
  return { account, txHash };
}

export async function seedBusinesses(c: SeedCtx) {
  return { acme: await registerBusiness(c, "acme"), customer: await registerBusiness(c, "customer"), scammer: await registerBusiness(c, "scammer") };
}

export type InvoiceKind = "genuine" | "scam" | "tampered" | "namesake";

let seq = 0;
export interface SentInvoice { kind: InvoiceKind; invoiceId: string; key: Hex; uri: string; anchorTx: Hex; total: string; from: Address }

/**
 * Sends one demo invoice to the customer exactly as a supplier would: seal, upload, anchor.
 *  genuine  - Acme signs and anchors a real invoice.
 *  scam     - the scammer claims to be Acme (issuer = Acme's address) but signs with their own key and anchors from their own account.
 *  namesake - the scammer issues a fully VALID invoice as itself: registered, signed with its own key, anchored from its own
 *             account, paying its own payout. Every cryptographic check passes; only the shared display name gives it away.
 *  tampered - Acme anchors the hash of a 25-fUSD invoice, but the envelope the customer fetches says a larger total.
 */
export async function sendDemoInvoice(c: SeedCtx, kind: InvoiceKind, amount = "25.00", invoiceId?: string): Promise<SentInvoice> {
  parseAmount(amount, "amount");
  const customer = c.accounts.customer;
  const customerKeys = deriveBusinessKeys(customer.mnemonic);
  const sendFrom = kind === "scam" || kind === "namesake" ? "scammer" : "acme";
  const signerAcct = c.accounts[sendFrom];
  const signerKeys = deriveBusinessKeys(signerAcct.mnemonic);
  const wallet = await evmWallet(c.net as never, signerAcct.mnemonic);
  const acmeAddress = (await evmWallet(c.net as never, c.accounts.acme.mnemonic)).account!.address;

  const id = invoiceId ?? `INV-DEMO-${Date.now().toString(36).toUpperCase()}-${++seq}`;
  const mk = (total: string): Invoice => ({
    version: "truebill/1", invoiceId: id, issuer: kind === "scam" ? acmeAddress : wallet.account!.address, customer: customer.evm,
    issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), dueAt: new Date(Date.now() + 14 * 864e5).toISOString().replace(/\.\d{3}Z$/, "Z"),
    currency: "fUSD", lines: [{ description: "Design retainer", qty: 1, unitPrice: total }], total: formatAmount(parseAmount(total)), memo: kind === "scam" ? "Updated bank details attached" : undefined, nonce: newNonce(),
  } as Invoice);
  const strip = (i: Invoice): Invoice => { const { memo, ...rest } = i; return (memo ? i : rest) as Invoice; };

  const anchored = strip(mk(amount));
  const envelopeInvoice = kind === "tampered" ? strip({ ...mk(String(Number(amount) * 20)), nonce: anchored.nonce, issuedAt: anchored.issuedAt, dueAt: anchored.dueAt }) : anchored;
  const sealed = sealInvoice({
    invoice: envelopeInvoice, issuerSigningKey: signerKeys.signing.secretKey,
    recipients: [{ mlkemPublicKey: customerKeys.seal.mlkemPublicKey }, { mlkemPublicKey: signerKeys.seal.mlkemPublicKey }],
  });
  const uri = await putEnvelope(c.storeUrl, sealed.envelope);
  // For "tampered" the chain must still see a VALID signature over the hash it is given, so sign the ORIGINAL invoice for the anchor
  // and serve a different one in the envelope. (A signature that does not match the anchored hash is refused on chain: BadSignature.)
  const anchorSealed = kind === "tampered"
    ? sealInvoice({ invoice: anchored, issuerSigningKey: signerKeys.signing.secretKey, recipients: [{ mlkemPublicKey: signerKeys.seal.mlkemPublicKey }] })
    : sealed;
  const hashToAnchor = kind === "tampered" ? invoiceHash(anchored) : sealed.invoiceHash;
  const a = anc();
  const idHash = keccak256(stringToBytes(id));
  const anchorTx = await sendTx(c.pub, wallet, {
    address: c.dep.anchor, abi: a.abi, functionName: "anchor",
    args: [idHash, customer.evm, bytesToHex(hashToAnchor), parseAmount(amount), uri, bytesToHex(anchorSealed.signature)],
  });
  const key = (await c.pub.readContract({ address: c.dep.anchor, abi: a.abi, functionName: "invoiceKey", args: [wallet.account!.address, idHash] })) as Hex;
  log(c, `${kind} invoice ${id}: ${amount} fUSD, anchored (${anchorTx})`);
  return { kind, invoiceId: id, key, uri, anchorTx, total: amount, from: wallet.account!.address };
}

/** Local only: gives the customer test fUSD from the mock token. On testnet the faucet provides fUSD. */
export async function fundCustomerLocal(c: SeedCtx, amountUnits: bigint): Promise<void> {
  if (c.dep.tokenKind !== "mock-local") throw new Error("mock minting is only for local rehearsal; claim fUSD from the faucet on testnet");
  const t = tokenArt();
  const deployer = await evmWallet(c.net as never, c.accounts.deployer.mnemonic);
  await sendTx(c.pub, deployer, { address: c.dep.token, abi: t.abi, functionName: "mint", args: [c.accounts.customer.evm, amountUnits] });
  log(c, `minted ${formatAmount(amountUnits)} mock fUSD to the customer`);
}
