import { describe, expect, it } from "vitest";
import { describePayError } from "../src/payError";

describe("describePayError", () => {
  it("explains an exhausted EVM window instead of dumping the RPC error", () => {
    const raw = `The contract function "approve" reverted.\n\nRequest Arguments:\n  from: 0x7e37\n  data: 0x095ea7b3${"0".repeat(200)}\n\nDetails: EVM authorisation window exhausted: EVM authorisation window exhausted [cosmossdk.io/errors@v1.0.2/errors.go:77]\nVersion: viem@2.53.1`;
    const out = describePayError(new Error(raw));
    expect(out).toMatch(/no usable EVM authorisation window/);
    expect(out).not.toMatch(/0x095ea7b3|viem|Request Arguments/);
    expect(out.length).toBeLessThan(250);
  });
  it("explains a missing PQC key and low balance", () => {
    expect(describePayError(new Error("no registered pqc key for account"))).toMatch(/ML-DSA key/);
    expect(describePayError(new Error("ERC20: transfer amount exceeds balance"))).toMatch(/enough fUSD/);
  });
  it("keeps unknown errors to one short line", () => {
    const out = describePayError(new Error("boom\n" + "x".repeat(500)));
    expect(out).toBe("boom");
    expect(describePayError(new Error("y".repeat(500))).length).toBeLessThanOrEqual(200);
    expect(describePayError("plain string")).toBe("plain string");
  });
});
