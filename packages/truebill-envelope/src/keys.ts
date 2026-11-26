import { mldsa87, shake256 } from "@qorechain/pqc";
import { sealKeysFromSeed, sealSeedFromMnemonic, type SealKeyPair } from "@qorechain/qoreseal";
import { generateMnemonic as bip39Generate, validateMnemonic as bip39Validate } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { EnvelopeError } from "./errors.js";

const enc = new TextEncoder();

/** A business's two key pairs, both recoverable from one 24-word mnemonic. */
export interface BusinessKeys {
  /** ML-DSA-87: signs the registry binding and every invoice. Fixed for the life of the identity. */
  signing: { publicKey: Uint8Array; secretKey: Uint8Array };
  /** ML-KEM-1024 (QoreSeal): opens invoices sealed to this business. Rotates by raising `kemIndex`. */
  seal: SealKeyPair;
  kemIndex: number;
}

/** New 24-word BIP-39 mnemonic (256 bits of entropy from Web Crypto). */
export function generateBusinessMnemonic(): string {
  return bip39Generate(wordlist, 256);
}

export function isValidMnemonic(mnemonic: string): boolean {
  return bip39Validate(normalize(mnemonic), wordlist);
}

const normalize = (m: string) => m.trim().toLowerCase().split(/\s+/).join(" ");

/**
 * Derive both key pairs from the mnemonic.
 * - ML-KEM keys come from QoreSeal's own derivation at `kemIndex` (0 at first; raise it to rotate).
 * - The ML-DSA-87 key is derived from the index-0 seed under a separate domain label, so it never
 *   changes when the encryption key rotates, and the two keys cannot be derived from each other.
 */
export function deriveBusinessKeys(mnemonic: string, kemIndex = 0): BusinessKeys {
  const m = normalize(mnemonic);
  if (!bip39Validate(m, wordlist)) throw new EnvelopeError("INVALID_KEY", "not a valid 24-word recovery phrase");
  if (m.split(" ").length !== 24) throw new EnvelopeError("INVALID_KEY", "recovery phrase must be 24 words");
  if (!Number.isInteger(kemIndex) || kemIndex < 0 || kemIndex > 0xffff) throw new EnvelopeError("INVALID_KEY", "invalid key index");

  const root = sealSeedFromMnemonic({ mnemonic: m, index: 0 });
  const signingSeed = shake256(new Uint8Array([...enc.encode("truebill/mldsa87/v1"), ...root]), 32);
  const kemSeed = kemIndex === 0 ? root : sealSeedFromMnemonic({ mnemonic: m, index: kemIndex });
  return { signing: mldsa87.keygen(signingSeed), seal: sealKeysFromSeed(kemSeed), kemIndex };
}
