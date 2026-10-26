import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { send, askQuestion } from "../../src/inbox/inbox.ts";
import { commitInit } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { runInboxPending, type NudgeIo } from "../../src/inbox/nudge-cli.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "bin.ts");

function tmpDir(): string {
  return tempDir("maestro-inbox-pending-");
}

function tmpGitRepo(): { root: string; store: Store } {
  const root = tmpDir();
  execFileSync("git", ["init", "-q", root]);
  // Add a file before committing
  writeFileSync(join(root, "README.md"), "# Test\n");
  commitInit(root);
  mkdirSync(join(root, ".maestro", "runs"), { recursive: true });
  const dbPath = join(root, ".maestro", "maestro.db");
  const store = openStore(dbPath);
  return { root, store };
}

function makeWorkerStore(store: Store, runId: string, checkout: string): Store {
  store.insertRun({
    id: runId,
    role: "impl",
    requested_tier: "luna",
    label: "l",
    tags: {},
    brief_path: "b",
    checkout,
    cwd: "w",
    timeout_s: 60,
    deadline_at: 2000,
    created_at: 1,
    status: "running",
  });
  return store;
}

function makeControllerStore(store: Store, runs: Array<{ id: string; checkout: string; controller?: string }>): Store {
  for (const r of runs) {
    store.insertRun({
      id: r.id,
      role: "impl",
      requested_tier: "luna",
      label: "l",
      tags: {},
      brief_path: "b",
      checkout: r.checkout,
      ...(r.controller ? { controller: r.controller } : {}),
      cwd: "w",
      timeout_s: 60,
      deadline_at: 2000,
      created_at: 1,
      status: "running",
    });
  }
  return store;
}

test("_inbox-pending scopes sibling git worktree controllers independently", async () => {
  const { root, store } = tmpGitRepo();
  const sibling = `${root}-sibling`;
  execFileSync("git", ["-C", root, "worktree", "add", "--detach", sibling, "HEAD"]);
  try {
    makeControllerStore(store, [
      { id: "worker-a", checkout: `${root}-role`, controller: realpathSync(root) },
      { id: "worker-b", checkout: `${sibling}-role`, controller: realpathSync(sibling) },
    ]);
    send(store, workerWho("worker-b"), "controller", "note", "B only", 100, "/tmp");
    const aOut = await runIoWithPayload(root, root, 200);
    const bOut = await runIoWithPayload(root, sibling, 200);
    assert.equal(aOut, "");
    assert.match(bOut, /1 note from worker-b/);
  } finally {
    execFileSync("git", ["-C", root, "worktree", "remove", "--force", sibling]);
    store.close();
  }
});

function controllerWho() {
  return { kind: "controller" as const, checkout: "c" };
}

function workerWho(runId: string) {
  return { kind: "worker" as const, runId };
}

function makeIo(stdin: string, cwd: string, env: Record<string, string> = {}): NudgeIo {
  let stdinConsumed = false;
  // Don't inherit process.env to avoid MAESTRO_RUN_TOKEN from parent
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k !== "MAESTRO_RUN_TOKEN" && v !== undefined) {
      cleanEnv[k] = v;
    }
  }
  return {
    stdin: {
      async *[Symbol.asyncIterator]() {
        if (!stdinConsumed) {
          stdinConsumed = true;
          yield stdin;
        }
      },
    },
    stdout: {
      write(s: string) {
        return s.length;
      },
    },
    env: { ...cleanEnv, ...env },
    cwd,
    now: () => Date.now(),
  };
}

async function runIoWithPayload(mainCwd: string, payloadCwd: string, now: number): Promise<string> {
  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: payloadCwd }), mainCwd);
  io.now = () => now;
  io.stdout.write = (s: string) => { stdout += s; return s.length; };
  await runInboxPending(["--event", "PostToolUse", "--controller"], io);
  return stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : "";
}

// Test runInboxPending directly with in-memory IO
test("prints PostToolUse additionalContext JSON for a worker", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "note", "hello", 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--run", "r1"],
    io
  );

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed, {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "Maestro: 1 unread message from your controller (1 note). Call the maestro `inbox` tool now.",
    },
  });
  store.close();
});

test("Stop prints decision block for an unread fix-request", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "fix-request", "fix it", 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "Stop", "--run", "r1"],
    io
  );

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed, {
    decision: "block",
    reason: "Maestro: 1 unread message from your controller (1 fix-request). Call the maestro `inbox` tool now. Do this before you finish.",
  });
  store.close();
});

test("Stop is silent when stop_hook_active", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "fix-request", "fix it", 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root, stop_hook_active: true }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "Stop", "--run", "r1"],
    io
  );

  assert.equal(code, 0);
  assert.equal(stdout, "");
  store.close();
});

test("--format text prints the bare line", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "note", "hello", 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--run", "r1", "--format", "text"],
    io
  );

  assert.equal(code, 0);
  assert.equal(
    stdout.trim(),
    "Maestro: 1 unread message from your controller (1 note). Call the maestro `inbox` tool now."
  );
  store.close();
});

test("--controller is silent when MAESTRO_RUN_TOKEN is set", async () => {
  const { root, store } = tmpGitRepo();
  makeControllerStore(store, [{ id: "r1", checkout: root }]);
  askQuestion(store, workerWho("r1"), "q1", undefined, 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root, { MAESTRO_RUN_TOKEN: "token123" });
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--controller"],
    io
  );

  assert.equal(code, 0);
  assert.equal(stdout, "");
  store.close();
});

test("--controller scopes to the payload cwd toplevel", async () => {
  const { root, store } = tmpGitRepo();
  // Create a subdirectory for the "cwd" in the payload
  const subDir = join(root, "subdir");
  mkdirSync(subDir);
  makeControllerStore(store, [
    { id: "r1", checkout: root },
    { id: "r2", checkout: join(root, "other") },
  ]);
  askQuestion(store, workerWho("r1"), "q1", undefined, 100, "/tmp");
  askQuestion(store, workerWho("r2"), "q2", undefined, 100, "/tmp");

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: subDir }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };
  io.now = () => 200;

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--controller"],
    io
  );

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.ok(parsed.hookSpecificOutput.additionalContext.includes("1 question from r1"));
  assert.ok(!parsed.hookSpecificOutput.additionalContext.includes("r2"));
  store.close();
});

test("silent in a non-git dir and in a repo without .maestro, and creates no DB", async () => {
  const nonGitDir = tmpDir();
  // No git init (tmpDir already creates the directory)

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: nonGitDir }), nonGitDir);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--run", "x"],
    io
  );

  assert.equal(code, 0);
  assert.equal(stdout, "");
  // Verify no DB was created
  assert.equal(existsSync(join(nonGitDir, ".maestro", "maestro.db")), false);

  // Now test in a git repo but without .maestro
  const gitDir = tmpDir();
  execFileSync("git", ["init", "-q", gitDir]);
  writeFileSync(join(gitDir, "README.md"), "# Test\n");
  commitInit(gitDir);
  // No .maestro directory

  let stdout2 = "";
  const io2 = makeIo(JSON.stringify({ cwd: gitDir }), gitDir);
  io2.stdout.write = (s: string) => {
    stdout2 += s;
    return s.length;
  };

  const code2 = await runInboxPending(
    ["--event", "PostToolUse", "--run", "x"],
    io2
  );

  assert.equal(code2, 0);
  assert.equal(stdout2, "");
  assert.equal(existsSync(join(gitDir, ".maestro", "maestro.db")), false);
});

test("silent on garbage stdin and unknown args", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "note", "hello", 100, "/tmp");

  // Garbage stdin with unknown run - should be silent
  let stdout = "";
  const io1 = makeIo("not json at all", root);
  io1.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };

  const code1 = await runInboxPending(
    ["--event", "PostToolUse", "--run", "x"],
    io1
  );
  assert.equal(code1, 0);
  // Should be silent because run "x" doesn't exist
  assert.equal(stdout, "");

  // Unknown args - bad event - should be silent
  let stdout2 = "";
  const io2 = makeIo(JSON.stringify({ cwd: root }), root);
  io2.stdout.write = (s: string) => {
    stdout2 += s;
    return s.length;
  };

  const code2 = await runInboxPending(
    ["--event", "BadEvent", "--run", "r1"],
    io2
  );
  assert.equal(code2, 0);
  assert.equal(stdout2, "");

  store.close();
});

test("silent when the store throws SQLITE_BUSY", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  send(store, controllerWho(), "r1", "note", "hello", 100, "/tmp");
  store.close();

  // Create an openStore that throws SQLITE_BUSY
  const busyOpenStore = () => {
    const err = new Error("database is locked") as Error & { code?: string };
    err.code = "SQLITE_BUSY";
    throw err;
  };

  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root);
  io.stdout.write = (s: string) => {
    stdout += s;
    return s.length;
  };
  io.openStore = busyOpenStore;

  const code = await runInboxPending(
    ["--event", "PostToolUse", "--run", "r1"],
    io
  );

  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("bin.ts runs _inbox-pending without loading main.ts", async () => {
  const nonGitDir = tmpDir();

  const child = spawn(process.execPath, [BIN, "_inbox-pending", "--event", "PostToolUse", "--run", "x"], {
    cwd: nonGitDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end("{}");

  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      assert.equal(code, 0);
      assert.equal(stdout, "");
      assert.equal(stderr, "");
      resolve();
    });
  });
});
test("_inbox-pending loads neither main.ts nor zod, yaml or the MCP SDK", () => {
  const record = `import { registerHooks } from "node:module"; const seen = []; registerHooks({ resolve(s, c, next) { const r = next(s, c); seen.push(r.url); return r; } }); process.on("exit", () => process.stderr.write(JSON.stringify(seen)));`;
  const { root, store } = tmpGitRepo();
  store.close();
  const result = spawnSyncUrls(root, record);
  assert.ok(result.some((u) => u.endsWith("/nudge-cli.ts")), "the hook path ran");
  for (const heavy of ["/cli/main.ts", "/zod/", "/yaml/", "@modelcontextprotocol"]) {
    assert.equal(result.find((u) => u.includes(heavy)), undefined, `${heavy} loaded`);
  }
});

test("_inbox-pending --controller reminds about UI annotations without loading zod", () => {
  const record = `import { registerHooks } from "node:module"; const seen = []; registerHooks({ resolve(s, c, next) { const r = next(s, c); seen.push(r.url); return r; } }); process.on("exit", () => process.stderr.write(JSON.stringify(seen)));`;
  const { root, store } = tmpGitRepo();
  store.uxAnnotations.insert({
    id: "a1", client_id: "c1", checkout: realpathSync(root), slug: "review", state: "queued", payload: "{}", reply: null,
    created_at: 1, delivered_at: null, addressed_at: null, reminded_at: null, updated_at: 1,
  });
  store.close();
  const started = performance.now();
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(record)}`, BIN, "_inbox-pending", "--event", "PostToolUse", "--controller"], {
    cwd: root, input: JSON.stringify({ cwd: root }), encoding: "utf8", env: { ...process.env, MAESTRO_RUN_TOKEN: "" },
  });
  const elapsed = performance.now() - started;
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, "Maestro: 1 new UI annotation; call the maestro `ux_annotations` tool.");
  const urls = JSON.parse(r.stderr) as string[];
  assert.ok(urls.some((u) => u.endsWith("/annotations-count.ts")), "the annotation count ran");
  for (const heavy of ["/cli/main.ts", "/zod/", "/yaml/", "@modelcontextprotocol", "/ux/annotations.ts"]) {
    assert.equal(urls.find((u) => u.includes(heavy)), undefined, `${heavy} loaded`);
  }
  assert.ok(elapsed < 2000, `_inbox-pending took ${Math.round(elapsed)} ms`);
});

test("--controller ignores another checkout's UI annotations", async () => {
  const { root, store } = tmpGitRepo();
  store.uxAnnotations.insert({
    id: "a1", client_id: "c1", checkout: join(realpathSync(root), "other"), slug: "review", state: "queued", payload: "{}", reply: null,
    created_at: 1, delivered_at: null, addressed_at: null, reminded_at: null, updated_at: 1,
  });
  let stdout = "";
  const io = makeIo(JSON.stringify({ cwd: root }), root);
  io.stdout.write = (s: string) => { stdout += s; return s.length; };
  assert.equal(await runInboxPending(["--event", "PostToolUse", "--controller"], io), 0);
  assert.equal(stdout, "");
  store.close();
});

function spawnSyncUrls(cwd: string, record: string): string[] {
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(record)}`, BIN, "_inbox-pending", "--event", "PostToolUse", "--run", "x"], {
    cwd, input: "{}", encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  return JSON.parse(r.stderr) as string[];
}

test("silent without exactly one of --run and --controller", async () => {
  const { root, store } = tmpGitRepo();
  makeWorkerStore(store, "r1", root);
  askQuestion(store, workerWho("r1"), "q", undefined, 100, "/tmp");
  store.close();
  for (const args of [["--event", "PostToolUse"], ["--event", "PostToolUse", "--run", "r1", "--controller"]]) {
    let stdout = "";
    const io = makeIo(JSON.stringify({ cwd: root }), root);
    io.stdout.write = (s: string) => { stdout += s; return s.length; };
    assert.equal(await runInboxPending(args, io), 0);
    assert.equal(stdout, "", args.join(" "));
  }
});
