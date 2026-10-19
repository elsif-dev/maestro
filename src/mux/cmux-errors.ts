/** A killed or unspawnable CLI call is unavailable. */
export const TIMEOUT_EXIT = -1;

export function classify(exit: number, stderr: string): "ok" | "gone" | "unavailable" | "error" {
  if (exit === 0) return "ok";
  if (exit === TIMEOUT_EXIT) return "unavailable";
  if (exit === 3) {
    let parsed: unknown;
    try { parsed = JSON.parse(stderr); } catch { return "unavailable"; }
    return typeof parsed === "object" && parsed !== null && "code" in parsed && parsed.code === "server.unavailable" ? "unavailable" : "error";
  }
  if (exit === 1) {
    try { if (JSON.parse(stderr).code === "selector.not_found") return "gone"; } catch { /* plain text error */ }
  }
  return "error";
}
