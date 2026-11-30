import { mldsa87 } from "@qorechain/pqc";
import { hexToBytes } from "viem";
import { describe, expect, it } from "vitest";
import { cancelPayoutDigest, fingerprint, isAddress0x, registerDigest, requestPayoutDigest, rotateDigest, signDigest, validateName } from "./binding";

const registry = "0x5555555555555555555555555555555555555555" as const;
const account = "0x1111111111111111111111111111111111111111" as const;
const payout = "0x3333333333333333333333333333333333333333" as const;
const kem = Uint8Array.from({ length: 1568 }, (_, i) => i % 256);

describe("binding digests match Solidity (golden vectors, computed with cast)", () => {
  it("registerDigest", () => {
    expect(registerDigest({ chainId: 9800, registry, account, name: "Acme Supplies", mlkemPublicKey: kem, payout, nonce: 0n }))
      .toBe("0x010a1c3ed27062106b1622f2214662e85c262d0a53b37bccb85cf43ce074c027");
  });
  it("rotateDigest", () => {
    expect(rotateDigest({ chainId: 9800, registry, account, newMlkemPublicKey: kem, nonce: 1n }))
      .toBe("0x590f87a09c560c1e5e9d37eb9cdf33728052205a39b66fc586fc94bff8112ddd");
  });
  it("requestPayoutDigest", () => {
    expect(requestPayoutDigest({ chainId: 9800, registry, account, newPayout: "0x4444444444444444444444444444444444444444", nonce: 2n }))
      .toBe("0x2c1b1fdd732ab35755bd1c8a25e56d59b9749451aba3ec5e081ee7307eb49b84");
  });
  it("cancelPayoutDigest", () => {
    expect(cancelPayoutDigest({ chainId: 9800, registry, account, nonce: 3n }))
      .toBe("0xbbc406b0c771fca435fe3e6064ceec6e8adab689c4445cd4e50c84225322fa2b");
  });
  it("every field changes the digest", () => {
    const base = { chainId: 9800, registry, account, name: "Acme Supplies", mlkemPublicKey: kem, payout, nonce: 0n };
    const d = registerDigest(base);
    const other = "0x4444444444444444444444444444444444444444" as const;
    for (const o of [{ chainId: 9801 }, { registry: other }, { account: other }, { name: "Acme Supplie" }, { payout: other }, { nonce: 1n }, { mlkemPublicKey: kem.map((x, i) => (i ? x : x ^ 1)) }]) {
      expect(registerDigest({ ...base, ...o })).not.toBe(d);
    }
  });
});

describe("signing", () => {
  it("signature verifies over the raw digest bytes", () => {
    const kp = mldsa87.keygen();
    const digest = registerDigest({ chainId: 9800, registry, account, name: "A", mlkemPublicKey: kem, payout, nonce: 0n });
    const sig = hexToBytes(signDigest(kp.secretKey, digest));
    expect(sig).toHaveLength(4627);
    expect(mldsa87.verify(kp.publicKey, hexToBytes(digest), sig)).toBe(true);
  });
});

describe("form validation", () => {
  it("name rules use BYTES like the contract", () => {
    expect(validateName("Acme Supplies")).toBeNull();
    expect(validateName("")).not.toBeNull();
    expect(validateName(" Acme")).not.toBeNull();
    expect(validateName("a".repeat(64))).toBeNull();
    expect(validateName("a".repeat(65))).not.toBeNull();
    expect(validateName("é".repeat(33))).not.toBeNull(); // 66 bytes
    expect(validateName("é".repeat(32))).toBeNull(); // 64 bytes
  });
  it("address rules", () => {
    expect(isAddress0x("0x1111111111111111111111111111111111111111")).toBe(true);
    expect(isAddress0x("0x0000000000000000000000000000000000000000")).toBe(false);
    expect(isAddress0x("0x123")).toBe(false);
    expect(isAddress0x("qor1abc")).toBe(false);
  });
  it("fingerprint is stable and short", () => {
    expect(fingerprint(new Uint8Array(4))).toMatch(/^([0-9A-F]{4} ){3}[0-9A-F]{4}$/);
  });
});
