/** A timed-out gh call is unavailable. */
export const TIMEOUT_EXIT = -1;

export function classify(exit: number, stderr: string): "ok" | "unavailable" | "not_found" | "forbidden" | "rate_limited" | "invalid" {
  if (exit === 0) return "ok";
  if (exit === TIMEOUT_EXIT) return "unavailable";

  const message = stderr.toLowerCase();
  if (exit === 4 || message.includes("auth login") || /http\s+401\b/i.test(stderr)) return "unavailable";
  if (message.includes("rate limit")) return "rate_limited";
  if (/http\s+(404|410)\b/i.test(stderr)) return "not_found";
  if (/http\s+403\b/i.test(stderr)) return "forbidden";
  return "invalid";
}
