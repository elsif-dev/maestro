import { TrackerUnavailable } from "./tracker.ts";

/** A timed-out gh call is unavailable. */
export const TIMEOUT_EXIT = -1;

export class GitHubAuthError extends TrackerUnavailable {}

export function isAuthFailure(exit: number, stderr: string): boolean {
  if (exit === TIMEOUT_EXIT) return false;
  return exit === 4 || stderr.toLowerCase().includes("auth login") || /http\s+401\b/i.test(stderr);
}

/**
 * gh's own (Go) JSON decode errors. gh prints these, and drops the HTTP status, when GitHub
 * answers a 5xx with an empty or truncated JSON body (#416), so they are a blip.
 */
export function isGhDecodeFailure(stderr: string): boolean {
  return /unexpected end of JSON input|unexpected EOF|invalid character .* looking for beginning of value/.test(stderr);
}

export function classify(exit: number, stderr: string): "ok" | "unavailable" | "not_found" | "forbidden" | "rate_limited" | "invalid" | "limit" {
  if (exit === 0) return "ok";
  if (exit === TIMEOUT_EXIT) return "unavailable";

  const message = stderr.toLowerCase();
  if (isAuthFailure(exit, stderr)) return "unavailable";
  if (isGhDecodeFailure(stderr)) return "unavailable";
  if (message.includes("rate limit")) return "rate_limited";
  if (/http\s+(404|410)\b/i.test(stderr)) return "not_found";
  if (/http\s+403\b/i.test(stderr)) return "forbidden";
  if (/http\s+422\b/i.test(stderr) && /limit|maximum/i.test(stderr)) return "limit";
  return "invalid";
}
