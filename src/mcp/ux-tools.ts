import { McpServer } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { Ctx } from "../dispatch/launch.ts";
import { check } from "../ux/check.ts";
import { wait } from "../ux/feedback.ts";
import { init } from "../ux/init.ts";
import { UxError } from "../ux/paths.ts";
import { settle } from "../ux/settle.ts";
import { readRounds, revert, snapshot } from "../ux/versions.ts";
import { takeQueued, address, frameAnnotationTarget } from "../ux/annotations.ts";
import { frame } from "../inbox/framing.ts";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const WAIT_DEFAULT_SEC = 600;
const WAIT_MAX_SEC = 600;

function gitRoot(cwd: string, env: Record<string, string>): string {
  try {
    return realpathSync(execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    throw new UxError("not in a git repository");
  }
}

function gitHead(root: string, env: Record<string, string>): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
}

/** Register the ux review tools (init, snapshot, revert, versions, wait, check, settle) on the controller server. */
export function registerUxTools(
  server: McpServer,
  cwd: string,
  guarded: (fn: () => unknown | Promise<unknown>) => Promise<ToolResult>,
  getCtx: () => Ctx,
): void {
  server.registerTool("ux_init", {
    description: "Create the review folder .maestro/docs/ux/<slug>/ with mockups/, versions/, reference/ and ux.md. Safe to call again; leaves an existing ux.md untouched.",
    inputSchema: z.object({ slug: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return init(root, a.slug, { sourceSha: gitHead(root, c.env) });
  }));

  server.registerTool("ux_snapshot", {
    description: "Copy mockups/ into a new version and record a round. Without feedback_through, the cursor stays where it was.",
    inputSchema: z.object({ slug: z.string(), summary: z.string(), feedback_through: z.string().nullable().optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return snapshot(root, a.slug, { summary: a.summary, feedbackThrough: a.feedback_through, now: c.now });
  }));

  server.registerTool("ux_revert", {
    description: "Safety-snapshot the current mockups/, then replace them with version v<n>.",
    inputSchema: z.object({ slug: z.string(), version: z.number().int().min(0) }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return revert(root, a.slug, a.version, { now: c.now });
  }));

  server.registerTool("ux_versions", {
    description: "List recorded rounds (snapshots and reverts), oldest first.",
    inputSchema: z.object({ slug: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return { rounds: readRounds(root, a.slug) };
  }));

  server.registerTool("ux_wait", {
    description: `Wait up to \`timeout_sec\` (default ${WAIT_DEFAULT_SEC}, max ${WAIT_MAX_SEC}) for new feedback on this review.`,
    inputSchema: z.object({ slug: z.string(), timeout_sec: z.number().optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    const sec = a.timeout_sec === undefined ? WAIT_DEFAULT_SEC : Math.min(WAIT_MAX_SEC, Math.max(0, a.timeout_sec));
    return wait(root, a.slug, { timeoutMs: sec * 1000 });
  }));

  server.registerTool("ux_check", {
    description: "Validate ux.md structure (required sections) and that every named mockup file exists.",
    inputSchema: z.object({ slug: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return { findings: check(root, a.slug, { settling: false }) };
  }));

  server.registerTool("ux_settle", {
    description: "Check the review for completeness (as settling), mark it Approved, and commit ux.md and mockups/.",
    inputSchema: z.object({ slug: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return settle(root, a.slug, { env: c.env });
  }));

  server.registerTool("ux_annotations", {
    description: "Take queued annotations for this checkout (and optional slug), mark them delivered, and return framed text/snippet for each. Returns empty array if none.",
    inputSchema: z.object({ slug: z.string().optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    const annotations = takeQueued({ store: c.store, checkout: root, slug: a.slug, now: c.now() });
    return {
      annotations: annotations.map((ann) => ({
        ...ann,
        text: frame({ id: ann.id, kind: "ux-annotation", from: "reviewer", body: ann.text }),
        target: frameAnnotationTarget(ann.id, ann.target),
      })),
    };
  }));

  server.registerTool("ux_address", {
    description: "Mark an annotation as addressed with a reply. Returns the updated annotation.",
    inputSchema: z.object({ id: z.string(), reply: z.string().max(4096) }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const root = gitRoot(cwd, c.env);
    return address({ store: c.store, checkout: root, id: a.id, reply: a.reply, now: c.now() });
  }));
}
