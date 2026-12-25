import { ValidationError } from "./errors";

/** Upper bound for the initial prompt; whisper.cpp keeps at most half of its 448-token text context. */
export const MAX_PROMPT_LENGTH = 4096;

/** Accepts `null`/`undefined` (option not set) or an integer in `[min, max]`. */
export function validateInteger(name: string, value: unknown, min: number, max = Infinity): void {
  if (value == null) return;
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return;
  const expected = max !== Infinity ? `an integer between ${min} and ${max}` : min > 0 ? "a positive integer" : "a non-negative integer";
  throw new ValidationError(`${name} must be ${expected}`);
}

export function validateThreads(threads: unknown): void {
  validateInteger("threads", threads, 1, 1024);
}

export function validateLanguage(language: unknown): void {
  if (language == null) return;
  if (typeof language !== "string" || !/^(auto|[a-z]{2,3})$/i.test(language)) {
    throw new ValidationError("language must be 'auto' or an ISO 639 code such as 'pt'");
  }
}

export function validatePrompt(prompt: unknown): void {
  if (prompt == null) return;
  if (typeof prompt !== "string") throw new ValidationError("prompt must be a string");
  if (prompt.length > MAX_PROMPT_LENGTH) throw new ValidationError(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
  if (prompt.includes("\0")) throw new ValidationError("prompt must not contain NUL characters");
}

/** `timestamp_size` and `word_timestamps` both map to whisper.cpp's maximum segment length. */
export function validateSegmentLength(options: { timestamp_size?: number; word_timestamps?: boolean }): void {
  validateInteger("timestamp_size", options.timestamp_size, 0);
  if (options.word_timestamps && options.timestamp_size != null) {
    throw new ValidationError("Use timestamp_size OR word_timestamps, not both");
  }
}
