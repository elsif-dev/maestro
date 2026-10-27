export type ReadinessProbe = { label: string; url: string; status: number | "not probed" | `failed ${number}` | `failed: ${string}` };

function failureReason(error: unknown): string {
  if (error && typeof error === "object" && "cause" in error) {
    const cause: unknown = error.cause;
    if (cause && typeof cause === "object") {
      if ("code" in cause && cause.code === "ECONNREFUSED") return "connection refused";
      if ("message" in cause && typeof cause.message === "string") return cause.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export async function probeReadiness(
  items: { label: string; url: string; probe: boolean }[],
  fetchFn: typeof fetch = fetch,
): Promise<ReadinessProbe[]> {
  return Promise.all(items.map(async item => {
    if (!item.probe) return { label: item.label, url: item.url, status: "not probed" as const };
    try {
      const response = await fetchFn(item.url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(3000) });
      return { label: item.label, url: item.url, status: response.status < 400 ? response.status : `failed ${response.status}` as const };
    } catch (error) { return { label: item.label, url: item.url, status: `failed: ${failureReason(error)}` as const }; }
  }));
}
