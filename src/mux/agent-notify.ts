import { join } from "node:path";
import type { Config } from "../config/schema.ts";
import type { Attempt, Store } from "../store/store.ts";
import type { Multiplexer, MuxName, Notice } from "./mux.ts";
import { muxFor } from "./select.ts";

export function attemptMux(o: { cfg: Config; store: Store; env: Record<string, string>; runId: string; n?: number }):
  { mux: Multiplexer; ref: unknown; attempt: Attempt } | undefined {
  const a = o.n === undefined
    ? o.store.attempts(o.runId).findLast((item) => item.pane_ref !== undefined && item.pane_ref !== null)
    : o.store.getAttempt(o.runId, o.n);
  if (!a || a.pane_ref === undefined || a.pane_ref === null) return undefined;
  const name = a.mux as MuxName;
  if (name !== "cmux" && name !== "none" && name !== "herdr") return undefined;
  return { mux: muxFor(name, { runsDir: join(o.cfg.dir, "runs"), store: o.store, env: o.env }), ref: a.pane_ref, attempt: a };
}

export function noticeBody(value: string): string {
  return value.split(/\r\n|\n|\r/, 1)[0]!.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 120);
}

async function send(mux: Multiplexer, ref: unknown, n: Notice): Promise<void> {
  try {
    if (!mux.capabilities?.has("notify") || !mux.notify) return;
    await mux.notify(ref, n);
  } catch { /* notification is best effort */ }
}

export const notifyStarted = (o: { mux: Multiplexer; ref: unknown; role: string; tier: string; label: string }): Promise<void> =>
  send(o.mux, o.ref, { title: "miestro", body: noticeBody(`${o.role}@${o.tier} started${o.label ? `: ${o.label}` : ""}`), level: "info" });

export const notifyQuestion = (o: { mux: Multiplexer; ref: unknown; role: string; body: string }): Promise<void> =>
  send(o.mux, o.ref, { title: `miestro: ${o.role} asks`, body: noticeBody(o.body), level: "warning" });

export const notifyFinished = (o: { mux: Multiplexer; ref: unknown; role: string; status: string; result: string }): Promise<void> =>
  send(o.mux, o.ref, { title: `miestro: ${o.role} ${o.status}`, body: noticeBody(o.result), level: o.status === "done" ? "info" : "error" });
