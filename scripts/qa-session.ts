#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig } from "../src/config/load.ts";
import type { Ctx } from "../src/dispatch/launch.ts";
import { enqueueEntry } from "../src/queue/queue.ts";
import { kickoff } from "../src/session/kickoff.ts";
import type { SessionDeps } from "../src/session/deps.ts";
import { wrapupFinalize, wrapupPrepare, wrapupSummary } from "../src/session/wrapup.ts";
import { openStore } from "../src/store/sqlite.ts";
import { git, namedWorktreePath } from "../src/worktree/worktree.ts";

type Phase = "kickoff" | "prepare" | "finalize" | "summary";
type State = { phase: Phase; sessionId: number; prepareSeq?: number; live: string[]; comments: string[]; queueResumed: boolean };
const phases: Phase[] = ["kickoff", "prepare", "finalize", "summary"];
const config = `version: 1
multiplexer: none
tiers:
  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}
  - name: opus
    runtime: claude
    models: [claude-opus-5-5]
    context: 1000000
    price: {input: 4, output: 20, cache_read: 0.4, cache_write: 5}
  - name: local
    runtime: opencode
    models: [local/fixture]
    context: 32768
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
roles:
  explorer:
    description: Fixture role.
    access: read
    default_tier: local
    prompt: Fixture role.
`;

function command(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

function setup(dir: string): State {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".maestro"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  writeFileSync(join(dir, ".maestro", "config.yml"), config);
  writeFileSync(join(dir, "README.md"), "Session sign-off scratch repository\n");
  command(dir, "add", ".maestro/config.yml", "README.md");
  command(dir, "-c", "user.name=Maestro", "-c", "user.email=maestro@localhost", "commit", "-qm", "initial scratch checkout");
  for (const name of ["qa-live", "qa-dirty", "qa-unknown"]) {
    const branch = `feat/${name}`;
    const path = namedWorktreePath(dir, branch);
    mkdirSync(resolve(path, ".."), { recursive: true });
    command(dir, "worktree", "add", "-q", "-b", branch, path);
  }
  const merged = namedWorktreePath(dir, "feat/qa-live");
  writeFileSync(join(merged, "merged.txt"), "Already merged\n");
  command(merged, "add", "merged.txt");
  command(merged, "-c", "user.name=Maestro", "-c", "user.email=maestro@localhost", "commit", "-qm", "merged feature");
  command(dir, "merge", "-q", "--ff-only", "feat/qa-live");
  const store = openStore(join(dir, ".maestro", "maestro.db"));
  try {
    for (const name of ["qa-live", "qa-dirty", "qa-unknown"]) {
      const path = namedWorktreePath(dir, `feat/${name}`);
      store.muxState.set("worktree", path, JSON.stringify({ mux: "none", ref: { pane: name }, links: [], ...(name === "qa-dirty" ? { issue: "#131" } : {}) }));
    }
    enqueueEntry(store, Date.now(), { pr: 132, branch: "feat/qa-live", worktree: namedWorktreePath(dir, "feat/qa-live"), report_to: "controller" });
  } finally { store.close(); }
  return { phase: "kickoff", sessionId: 0, live: ["qa-live"], comments: [], queueResumed: false };
}

async function run(dir: string, phase: Phase, state: State): Promise<State> {
  const store = openStore(join(dir, ".maestro", "maestro.db"));
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const names = ["qa-live", "qa-dirty", "qa-unknown"];
  const pathOf = (name: string) => namedWorktreePath(dir, `feat/${name}`);
  const clock = { now: () => Date.now(), sleep: async (_ms: number) => {} };
  const mux: SessionDeps["mux"] = {
    name: "none", capabilities: new Set(), host: async () => ({}), alive: async () => false,
    label: async () => {}, close: async (ref) => { const name = (ref as { pane: string }).pane; state.live = state.live.filter(item => item !== name); return "closed"; },
    findController: async ({ cwd }) => {
      const name = names.find(item => pathOf(item) === cwd);
      return name === "qa-unknown" ? { state: "unknown" } : name && state.live.includes(name) ? { state: "live", ref: { pane: name } } : { state: "absent" };
    },
    closeWorktree: async () => "closed",
  };
  const issue = { ref: "#131", url: "https://example.invalid/issues/131", title: "Session sign-off", body: "Open scratch issue", kind: "task" as const, severity: null, priority: null, state: "open" as const, labels: [], assignees: [] };
  const deps: SessionDeps = {
    mux, git, clock,
    startWork: (async (_ctx, options) => { state.live.push(options.branch.split("/").at(-1)!); return {} as Awaited<ReturnType<SessionDeps["startWork"]>>; }) as SessionDeps["startWork"],
    tracker: {
      name: "github", capabilities: new Set(), detect: async () => [], setup: async () => [], create: async () => issue,
      get: async () => issue, search: async (query) => query.state === "closed" ? [{ ...issue, state: "closed" }] : [], update: async () => issue,
      comment: async (_ref, body) => { state.comments.push(body); },
    },
    prClient: {
      listMergedSince: async () => ({ done: true, pulls: [{ number: 130, title: "Already merged scratch PR", branch: "feat/qa-live", head: "scratch", base: "main", url: "https://example.invalid/pull/130", state: "closed", merged: true, draft: false, mergeable: true, mergeableState: "clean", mergeSha: "scratch", body: "" }], truncated: false }),
      hasComment: async (_ref: string, marker: string) => state.comments.some(body => body.includes(marker)),
    } as SessionDeps["prClient"],
    queueDriver: {
      status: () => ({ entries: store.mergeQueue.list({}) }) as ReturnType<SessionDeps["queueDriver"]["status"]>,
      resume: (() => { state.queueResumed = true; console.log("queue driver resumed"); return { outcome: "started" }; }) as SessionDeps["queueDriver"]["resume"],
      stop: (() => { state.queueResumed = false; console.log("queue driver stopped"); return { outcome: "stopped" }; }) as SessionDeps["queueDriver"]["stop"],
    },
  };
  const ctx = { cfg: loadConfig(dir), store, mux, probe: { onPath: () => true, healthy: async () => true }, now: clock.now, env, self: [] } as Ctx;
  try {
    if (phase === "kickoff") {
      let cursor: string | undefined;
      do {
        const result = await kickoff(deps, ctx, cursor ? { cursor } : undefined);
        console.log("kickoff", JSON.stringify(result, null, 2));
        if ("busy" in result) throw new Error("kickoff busy");
        state.sessionId = result.sessionId ?? state.sessionId;
        cursor = result.next;
      } while (cursor);
    } else if (phase === "prepare") {
      const result = await wrapupPrepare(deps, ctx);
      console.log("prepare", JSON.stringify(result, null, 2));
      if ("busy" in result) throw new Error("prepare busy");
      state.sessionId = result.sessionId; state.prepareSeq = result.prepareSeq;
    } else if (phase === "finalize") {
      if (state.prepareSeq === undefined) throw new Error("prepare first");
      const prepared = store.session.getPrepare(state.sessionId, state.prepareSeq);
      const outcomes = Object.fromEntries(prepared.filter(row => row.status === "live").map(row => [row.path, "safe" as const]));
      let cursor: string | undefined;
      do {
        const result = await wrapupFinalize(deps, ctx, { sessionId: state.sessionId, prepareSeq: state.prepareSeq, outcomes, ...(cursor ? { cursor } : {}) });
        console.log("finalize", JSON.stringify(result, null, 2));
        if ("busy" in result) throw new Error("finalize busy");
        cursor = result.next;
      } while (cursor);
      const dirty = pathOf("qa-dirty");
      console.log("dirty worktree WIP commit:", command(dirty, "log", "-1", "--format=%B"));
      console.log("removed merged worktree:", !existsSync(pathOf("qa-live")), pathOf("qa-live"));
      console.log("serve/workspace cleanup ledger:", JSON.stringify(Object.fromEntries(["qa-live", "qa-dirty"].map(name => [name, {
        serve: store.session.stepState(state.sessionId, "serve", pathOf(name)),
        workspace: store.session.stepState(state.sessionId, "workspace", pathOf(name)),
      }]))));
    } else {
      let cursor: string | undefined;
      do {
        const result = await wrapupSummary(deps, ctx, { sessionId: state.sessionId, ...(cursor ? { cursor } : {}) });
        console.log("summary", JSON.stringify(result, null, 2));
        if ("busy" in result) throw new Error("summary busy");
        cursor = result.next;
        if (!cursor && result.docPath) {
          console.log("summary doc:\n" + readFileSync(result.docPath, "utf8"));
        }
      } while (cursor);
      console.log("digest comments:", JSON.stringify(state.comments, null, 2));
    }
    state.phase = phases[phases.indexOf(phase) + 1] ?? "summary";
    return state;
  } finally { store.close(); }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
  const requested = at("--step");
  if (requested && !phases.includes(requested as Phase)) throw new Error(`invalid --step ${requested}`);
  const dir = resolve(at("--dir") ?? join(tmpdir(), "maestro-qa-session"));
  if (!isAbsolute(dir) || !dir.startsWith(tmpdir() + "/")) throw new Error("scratch directory must be under os.tmpdir()");
  const statePath = join(dir, ".maestro", "qa-session-state.json");
  if ((requested === "kickoff" || !existsSync(statePath)) && existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(statePath)) {
    throw new Error(`refusing to reset unowned nonempty directory ${dir}`);
  }
  let state = requested === "kickoff" || !existsSync(statePath) ? setup(dir) : JSON.parse(readFileSync(statePath, "utf8")) as State;
  if (requested === "kickoff" || !existsSync(statePath)) writeFileSync(statePath, JSON.stringify(state, null, 2));
  const phase = (requested ?? state.phase) as Phase;
  if (state.phase !== phase) throw new Error(`next phase is ${state.phase}, received ${phase}`);
  console.log("scratch repo:", dir);
  state = await run(dir, phase, state);
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  if (!requested && phase !== "summary") console.log(`Next: node scripts/qa-session.ts --step ${state.phase} --dir ${dir}`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
