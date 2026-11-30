import { mldsa87 } from "@qorechain/pqc";
import { bytesToHex, encodeAbiParameters, hexToBytes, keccak256, stringToBytes, type Address, type Hex } from "viem";

/**
 * Digests the business's ML-DSA-87 key signs. They MUST equal BusinessRegistry.registerDigest /
 * rotateDigest byte for byte; golden vectors in binding.test.ts and
 * contracts/test/BusinessRegistry.t.sol pin both sides to the same constants.
 */
const REGISTER_TYPEHASH = keccak256(stringToBytes("TrueBill.BusinessRegistry.Register.v1"));
const ROTATE_TYPEHASH = keccak256(stringToBytes("TrueBill.BusinessRegistry.RotateEncryptionKey.v1"));
const REQUEST_PAYOUT_TYPEHASH = keccak256(stringToBytes("TrueBill.BusinessRegistry.RequestPayoutChange.v1"));
const CANCEL_PAYOUT_TYPEHASH = keccak256(stringToBytes("TrueBill.BusinessRegistry.CancelPayoutChange.v1"));

/** Length of the public window between requesting and applying a payout change. */
export const PAYOUT_DELAY_SECONDS = 72 * 60 * 60;

export function registerDigest(a: {
  chainId: number; registry: Address; account: Address; name: string; mlkemPublicKey: Uint8Array; payout: Address; nonce: bigint;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }],
      [REGISTER_TYPEHASH, BigInt(a.chainId), a.registry, a.account, keccak256(stringToBytes(a.name)), keccak256(a.mlkemPublicKey), a.payout, a.nonce],
    ),
  );
}

export function rotateDigest(a: { chainId: number; registry: Address; account: Address; newMlkemPublicKey: Uint8Array; nonce: bigint }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "uint256" }],
      [ROTATE_TYPEHASH, BigInt(a.chainId), a.registry, a.account, keccak256(a.newMlkemPublicKey), a.nonce],
    ),
  );
}

export function requestPayoutDigest(a: { chainId: number; registry: Address; account: Address; newPayout: Address; nonce: bigint }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [REQUEST_PAYOUT_TYPEHASH, BigInt(a.chainId), a.registry, a.account, a.newPayout, a.nonce],
    ),
  );
}

export function cancelPayoutDigest(a: { chainId: number; registry: Address; account: Address; nonce: bigint }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [CANCEL_PAYOUT_TYPEHASH, BigInt(a.chainId), a.registry, a.account, a.nonce],
    ),
  );
}

/** ML-DSA-87 signature over the raw 32 digest bytes (what the contract passes to the precompile). */
export function signDigest(secretKey: Uint8Array, digest: Hex): Hex {
  return bytesToHex(mldsa87.sign(secretKey, hexToBytes(digest)));
}

export const MAX_NAME_BYTES = 64;

export function validateName(name: string): string | null {
  const n = stringToBytes(name).length;
  if (name.trim() !== name) return "Remove spaces at the start or end.";
  if (n === 0) return "Enter your business name.";
  if (n > MAX_NAME_BYTES) return `Too long: ${n} of ${MAX_NAME_BYTES} bytes (accented letters and emoji count extra).`;
  return null;
}

export const isAddress0x = (s: string): s is Address => /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/.test(s);

/** Short, human-comparable fingerprint of a public key: first 8 bytes of keccak256, grouped. */
export function fingerprint(pub: Uint8Array): string {
  return keccak256(pub).slice(2, 18).replace(/(.{4})/g, "$1 ").trim().toUpperCase();
}
