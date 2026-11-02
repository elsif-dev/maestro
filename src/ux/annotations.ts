import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Store, UxAnnotationRow, UxAnnotationState } from "../store/store.ts";
import { frame } from "../inbox/framing.ts";
import { pendingCount } from "./annotations-count.ts";
import { UxError } from "./paths.ts";

const boxSchema = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const elementTargetSchema = z.object({ selector: z.string(), snippet: z.string().max(200), box: boxSchema });
const regionTargetSchema = z.object({
  box: boxSchema,
  elements: z.array(z.object({ selector: z.string(), snippet: z.string().max(200) })).max(10),
});

export const AnnotationInput = z.object({
  client_id: z.string().min(1).max(64),
  slug: z.string(),
  kind: z.enum(["element", "region"]),
  url: z.string(),
  title: z.string(),
  viewport: z.object({ w: z.number(), h: z.number(), dpr: z.number(), scrollX: z.number(), scrollY: z.number() }),
  target: z.union([elementTargetSchema, regionTargetSchema]),
  text: z.string().min(1).max(8000),
}).superRefine((input, ctx) => {
  if (input.kind === "element" && !("selector" in input.target)) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "element annotations require a selector target" });
  }
  if (input.kind === "region" && !("elements" in input.target)) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "region annotations require an elements target" });
  }
});
export type AnnotationInput = z.infer<typeof AnnotationInput>;

export type Annotation = {
  id: string;
  seq: number;
  state: UxAnnotationState;
  slug: string;
  url: string;
  kind: "element" | "region";
  title: string;
  viewport: AnnotationInput["viewport"];
  target: AnnotationInput["target"];
  text: string;
  reply: string | null;
  created_at: number;
  done: boolean;
  done_by: "agent" | "user" | null;
};

export function toAnnotation(row: UxAnnotationRow): Annotation {
  const input = JSON.parse(row.payload) as AnnotationInput;
  return {
    id: row.id, seq: row.seq, state: row.state, slug: row.slug, url: input.url,
    kind: input.kind, title: input.title, viewport: input.viewport, target: input.target,
    text: input.text, reply: row.reply, created_at: row.created_at,
    done: row.done, done_by: row.done_by,
  };
}

export function frameAnnotationTarget(id: string, target: Annotation["target"]): Annotation["target"] {
  if ("selector" in target) return { ...target, snippet: frame({ id, kind: "ux-annotation", from: "reviewer", body: target.snippet }) };
  return { ...target, elements: target.elements.map((element) => ({
    ...element,
    snippet: frame({ id, kind: "ux-annotation", from: "reviewer", body: element.snippet }),
  })) };
}

export function enqueue(o: { store: Store; root: string; checkout: string; input: AnnotationInput; now: number; log?: (line: string) => void }): Annotation {
  const row = o.store.tx(() => {
    const existing = o.store.uxAnnotations.byClientId(o.input.client_id);
    if (existing) return existing;
    return o.store.uxAnnotations.insert({
      id: `a_${randomBytes(6).toString("hex")}`,
      client_id: o.input.client_id,
      checkout: o.checkout,
      slug: o.input.slug,
      state: "queued",
      payload: JSON.stringify(o.input),
      reply: null,
      created_at: o.now,
      delivered_at: null,
      addressed_at: null,
      reminded_at: null,
      updated_at: o.now,
    });
  });
  return toAnnotation(row);
}

export function takeQueued(o: { store: Store; checkout: string; slug?: string; now: number }): Annotation[] {
  return o.store.tx(() => o.store.uxAnnotations.list({ checkout: o.checkout, slug: o.slug, states: ["queued"] }).map((row) => {
    o.store.uxAnnotations.cas(row.id, ["queued"], { state: "delivered", delivered_at: o.now, updated_at: o.now });
    return toAnnotation({ ...row, state: "delivered", delivered_at: o.now, updated_at: o.now });
  }));
}

export function address(o: { store: Store; checkout: string; id: string; reply: string; now: number }): Annotation {
  if (Buffer.byteLength(o.reply, "utf8") > 4096) throw new UxError("reply exceeds 4096 bytes");
  const row = o.store.uxAnnotations.get(o.id);
  if (!row || row.checkout !== o.checkout) throw new UxError(`unknown annotation ${o.id}`);
  if (row.state === "addressed") {
    o.store.uxAnnotations.cas(row.id, ["addressed"], { reply: o.reply, addressed_at: o.now, updated_at: o.now, done: true, done_by: "agent" });
  } else {
    o.store.uxAnnotations.cas(row.id, ["queued", "delivered"], { state: "addressed", reply: o.reply, addressed_at: o.now, updated_at: o.now, done: true, done_by: "agent" });
  }
  return toAnnotation(o.store.uxAnnotations.get(o.id)!);
}

export function setDone(o: { store: Store; checkout: string; id: string; done: boolean; now: number }): Annotation {
  const row = o.store.uxAnnotations.get(o.id);
  if (!row || row.checkout !== o.checkout) throw new UxError(`unknown annotation ${o.id}`);
  o.store.uxAnnotations.cas(row.id, ["queued", "delivered", "addressed"], {
    done: o.done, done_by: o.done ? "user" : null, updated_at: o.now,
  });
  return toAnnotation(o.store.uxAnnotations.get(o.id)!);
}

export function listAnnotations(o: { store: Store; checkout: string; slug: string; url?: string }): Annotation[] {
  return o.store.uxAnnotations.list({ checkout: o.checkout, slug: o.slug }).map(toAnnotation).filter((a) => o.url === undefined || a.url === o.url);
}

export function changedSince(o: { store: Store; checkout: string; after: number; inclusive?: boolean }): Annotation[] {
  const after = o.inclusive ? o.after - 1 : o.after;
  return o.store.uxAnnotations.list({ checkout: o.checkout, updatedAfter: after }).map(toAnnotation);
}

export { pendingCount };
