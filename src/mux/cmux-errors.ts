/** A negative exit has no real meaning from cmux; callers pass this for a killed-by-timeout call. */
export const TIMEOUT_EXIT = -1;

/**
 * Classifies a cmux CLI result. `/^unknown surface \d+/` on stderr is
 * "gone"; exit 3 or a timeout (`TIMEOUT_EXIT`) is "unavailable" (never read
 * as "gone").
 */
export function classify(exit: number, stderr: string): "ok" | "gone" | "key-exists" | "unavailable" | "error" {
  if (exit === 0) return "ok";
  if (exit === 3 || exit === TIMEOUT_EXIT) return "unavailable";
  if (exit === 1 && /^unknown surface \d+/.test(stderr.trim())) return "gone";
  if (exit === 1 && /^workspace key already exists: .+$/i.test(stderr.trim())) return "key-exists";
  return "error";
}
