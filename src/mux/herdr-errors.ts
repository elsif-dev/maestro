/** A timed-out, killed, or unspawnable herdr call is unavailable. */
export const TIMEOUT_EXIT = -1;

export function classify(exit: number, stderr: string, stdout: string): "ok" | "gone" | "unavailable" | "error" {
  if (exit === 0) return "ok";
  if (exit === TIMEOUT_EXIT) return "unavailable";
  if (exit !== 1) return "error";
  try {
    const output: unknown = JSON.parse(stderr || stdout);
    if (typeof output !== "object" || output === null || !("error" in output)) return "error";
    const error = output.error;
    if (typeof error !== "object" || error === null || !("code" in error)) return "error";
    if (["pane_not_found", "tab_not_found", "workspace_not_found"].includes(String(error.code))) return "gone";
    if (error.code === "server_not_running") return "unavailable";
  } catch { /* Plain text is an unclassified CLI error. */ }
  return "error";
}
