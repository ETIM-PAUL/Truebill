export type EnvelopeErrorCode =
  | "INVALID_INVOICE"
  | "INVALID_KEY"
  | "NO_RECIPIENTS"
  | "NOT_A_RECIPIENT"
  | "DECRYPTION_FAILED"
  | "MALFORMED_PAYLOAD"
  | "SEAL_FAILED";

/** Every failure this library reports. `code` is stable; `message` is for people. */
export class EnvelopeError extends Error {
  readonly code: EnvelopeErrorCode;
  constructor(code: EnvelopeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EnvelopeError";
    this.code = code;
  }
}
