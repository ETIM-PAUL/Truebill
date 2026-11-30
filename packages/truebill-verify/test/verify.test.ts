import { describe, expect, it } from "vitest";
import { deriveBusinessKeys, generateBusinessMnemonic, invoiceHash, newNonce, sealInvoice, type Invoice } from "truebill-envelope";
import { verifyInvoice, type AnchorRecord, type BusinessRecord, type ChainReader } from "../src/index.js";

const ISSUER = "0x1111111111111111111111111111111111111111";
const CUSTOMER = "0x2222222222222222222222222222222222222222";
const PAYOUT = "0x3333333333333333333333333333333333333333";
const acme = deriveBusinessKeys(generateBusinessMnemonic());
const scammer = deriveBusinessKeys(generateBusinessMnemonic());

function makeInvoice(over: Partial<Invoice> = {}): Invoice {
  return {
    version: "truebill/1", invoiceId: "INV-1", issuer: ISSUER, customer: CUSTOMER,
    issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-20T23:59:59Z", currency: "fUSD",
    lines: [{ description: "Logo", qty: 2, unitPrice: "225.50" }], total: "451", nonce: newNonce(), ...over,
  };
}
const sign = (inv: Invoice, keys = acme) => sealInvoice({ invoice: inv, issuerSigningKey: keys.signing.secretKey, recipients: [{ mlkemPublicKey: keys.seal.mlkemPublicKey }] });

interface World { business: BusinessRecord | Error; anchor: AnchorRecord | null | Error }
const reader = (w: World): ChainReader => ({
  getBusiness: async () => { if (w.business instanceof Error) throw w.business; return w.business; },
  getAnchor: async () => { if (w.anchor instanceof Error) throw w.anchor; return w.anchor; },
});
const goodBusiness = (): BusinessRecord => ({ registered: true, name: "Acme Supplies", mldsaPublicKey: acme.signing.publicKey, payout: PAYOUT, hasPendingPayoutChange: false });
const goodAnchor = (inv: Invoice): AnchorRecord => ({ issuer: ISSUER, customer: CUSTOMER, invoiceHash: invoiceHash(inv), amount: 451_000_000n, paid: false, disputed: false });

async function run(inv: Invoice, w: Partial<World> = {}, opts: { opener?: string; maxTotal?: bigint; signer?: typeof acme; sigOf?: Invoice } = {}) {
  const signed = sign(opts.sigOf ?? inv, opts.signer);
  return verifyInvoice({
    invoice: inv, signature: signed.signature, openerAddress: opts.opener ?? CUSTOMER, maxTotal: opts.maxTotal,
    chain: reader({ business: goodBusiness(), anchor: goodAnchor(inv), ...w }),
  });
}
const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks.filter((c) => !c.passed).map((c) => c.id);

describe("verifyInvoice", () => {
  it("passes all six checks for a genuine invoice and reports context", async () => {
    const r = await run(makeInvoice());
    expect(r.verified).toBe(true);
    expect(r.checks.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.context).toMatchObject({ issuerName: "Acme Supplies", payout: PAYOUT, paid: false, disputed: false });
  });

  it("1: unregistered issuer fails 1, and 2/4 cannot pass either", async () => {
    const r = await run(makeInvoice(), { business: { ...goodBusiness(), registered: false } });
    expect(failed(r)).toEqual([1, 2, 4]);
    expect(r.verified).toBe(false);
  });

  it("2: invoice signed by someone else's key (scammer claiming to be Acme) fails only 2", async () => {
    const inv = makeInvoice();
    expect(failed(await run(inv, {}, { signer: scammer }))).toEqual([2]);
  });

  it("2+3: tampered invoice (amount changed after signing/anchoring) fails the signature and the anchor", async () => {
    const original = makeInvoice();
    const tampered = makeInvoice({ ...original, lines: [{ description: "Logo", qty: 20, unitPrice: "225.50" }], total: "4510" });
    const r = await run(tampered, { anchor: goodAnchor(original) }, { sigOf: original });
    expect(failed(r)).toEqual([2, 3]);
    expect(r.checks[2]!.message).toMatch(/changed/);
  });

  it("3: never anchored / anchor read error / wrong amount / wrong customer / wrong issuer", async () => {
    const inv = makeInvoice();
    expect(failed(await run(inv, { anchor: null }))).toEqual([3, 6]);
    expect(failed(await run(inv, { anchor: new Error("rpc down") }))).toEqual([3, 6]);
    expect(failed(await run(inv, { anchor: { ...goodAnchor(inv), amount: 1n } }))).toEqual([3]);
    expect(failed(await run(inv, { anchor: { ...goodAnchor(inv), customer: PAYOUT } }))).toEqual([3]);
    expect(failed(await run(inv, { anchor: { ...goodAnchor(inv), issuer: PAYOUT } }))).toEqual([3]);
  });

  it("4: pending payout change turns it red; zero payout too", async () => {
    const inv = makeInvoice();
    const r = await run(inv, { business: { ...goodBusiness(), hasPendingPayoutChange: true } });
    expect(failed(r)).toEqual([4]);
    expect(r.checks[3]!.message).toMatch(/pending change/);
    expect(failed(await run(inv, { business: { ...goodBusiness(), payout: "0x0000000000000000000000000000000000000000" } }))).toEqual([4]);
  });

  it("5: invoice for someone else fails only 5", async () => {
    expect(failed(await run(makeInvoice(), {}, { opener: "0x4444444444444444444444444444444444444444" }))).toEqual([5]);
    expect(failed(await run(makeInvoice(), {}, { opener: CUSTOMER.toUpperCase().replace("0X", "0x") }))).toEqual([]);
  });

  it("6: paid, disputed, over limit each fail only 6; at the limit passes", async () => {
    const inv = makeInvoice();
    expect(failed(await run(inv, { anchor: { ...goodAnchor(inv), paid: true } }))).toEqual([6]);
    expect(failed(await run(inv, { anchor: { ...goodAnchor(inv), disputed: true } }))).toEqual([6]);
    expect(failed(await run(inv, {}, { maxTotal: 450_999_999n }))).toEqual([6]);
    expect(failed(await run(inv, {}, { maxTotal: 451_000_000n }))).toEqual([]);
  });

  it("fails closed when the registry is unreadable, and never throws", async () => {
    const r = await run(makeInvoice(), { business: new Error("boom") });
    expect(r.verified).toBe(false);
    expect(failed(r)).toEqual([1, 2, 4]);
  });

  it("non-EVM issuer address cannot be confirmed", async () => {
    const inv = makeInvoice({ issuer: "qor1" + "q".repeat(38) });
    expect(failed(await run(inv)).includes(1)).toBe(true);
  });

  it("an empty signature fails 2", async () => {
    const inv = makeInvoice();
    const r = await verifyInvoice({ invoice: inv, signature: new Uint8Array(), openerAddress: CUSTOMER, chain: reader({ business: goodBusiness(), anchor: goodAnchor(inv) }) });
    expect(failed(r)).toEqual([2]);
  });

  it("garbage-length signature fails 2 without throwing", async () => {
    const inv = makeInvoice();
    const r = await verifyInvoice({ invoice: inv, signature: new Uint8Array(10), openerAddress: CUSTOMER, chain: reader({ business: goodBusiness(), anchor: goodAnchor(inv) }) });
    expect(failed(r)).toEqual([2]);
  });
});
