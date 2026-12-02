import { describe, expect, it } from "vitest";
import { generateBusinessMnemonic } from "truebill-envelope";
import { explainPq, formatQor, phraseLooksValid, pqTxUrl } from "./pq";

describe("phraseLooksValid", () => {
  it("accepts a real 24-word phrase, with stray whitespace", () => {
    const p = generateBusinessMnemonic();
    expect(phraseLooksValid(p)).toBe(true);
    expect(phraseLooksValid(`  ${p.split(" ").join("   ")}\n`)).toBe(true);
  });
  it("rejects anything else", () => {
    expect(phraseLooksValid("")).toBe(false);
    expect(phraseLooksValid(null)).toBe(false);
    expect(phraseLooksValid("abandon ".repeat(23).trim())).toBe(false);
    expect(phraseLooksValid("abandon ".repeat(24).trim())).toBe(false); // right length, bad checksum
  });
});

describe("formatQor", () => {
  it.each([[0n, "0"], [2_000_000n, "2"], [1_475_000n, "1.475"], [90_000n, "0.09"], [1n, "0"]])("%s uqor", (u, t) => expect(formatQor(u)).toBe(t));
});

describe("explainPq: plain English for native-lane failures", () => {
  it("no fee money", () => {
    expect(explainPq(new Error("insufficient funds for fee"))).toMatch(/no QOR for fees/);
    expect(explainPq(new Error("qor1abc does not exist on chain yet: fund it from the faucet first"))).toMatch(/no QOR/);
  });
  it("a reverted contract call keeps the chain's reason", () => {
    expect(explainPq(new Error("The chain could not estimate the gas: execution reverted: AlreadyAnchored"))).toMatch(/contract refused the call.*AlreadyAnchored/);
  });
  it("out of gas", () => expect(explainPq(new Error("out of gas in location"))).toMatch(/ran out of gas/));
  it("long unknown errors are cut short, short ones pass through", () => {
    expect(explainPq(new Error("x".repeat(1000))).length).toBeLessThan(310);
    expect(explainPq(new Error("boom"))).toBe("boom");
    expect(explainPq("plain string")).toBe("plain string");
  });
});

it("links a native-lane transaction to the REST view, not the EVM explorer", () => {
  expect(pqTxUrl("ABC")).toBe("https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/ABC");
});
