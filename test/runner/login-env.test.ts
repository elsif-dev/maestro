import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLoginEnv } from "../../src/runner/login-env.ts";
import { tempDir } from "../helpers/tmp.ts";

/**
 * A fake interactive shell that acts like a per-directory toolchain manager (mise, asdf, direnv):
 * with `-i -c CMD` it prints profile noise, then puts `<cwd>/tools/<.tool-versions>/bin`
 * first on PATH, as profile activation would, and runs CMD.
 */
function fakeShell(dir: string, extra = ""): string {
  const path = join(dir, "fake-login-shell");
  writeFileSync(path, `#!/bin/sh
[ "$1" = "-i" ] && [ "$2" = "-c" ] && [ $# -eq 3 ] || exit 64
echo "welcome from the profile"
${extra}
if [ -f .tool-versions ]; then PATH="$PWD/tools/$(cat .tool-versions)/bin:$PATH"; export PATH; fi
MAESTRO_RUN_TOKEN=from-profile; export MAESTRO_RUN_TOKEN
PROFILE_ONLY=1; export PROFILE_ONLY
exec /bin/sh -c "$3"
`);
  chmodSync(path, 0o755);
  return path;
}

function worktree(root: string, version: string): string {
  const dir = join(root, `wt-${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".tool-versions"), version);
  return dir;
}

const base = (shell: string) => ({ PATH: "/daemon/elixir-1.20.5/bin:/usr/bin:/bin", SHELL: shell, HOME: "/home/u", MAESTRO_RUN_TOKEN: "secret" });

test("#327: PATH is resolved by the login shell in each worktree's cwd, not the daemon's", () => {
  const root = tempDir("maestro-login-env-");
  const shell = fakeShell(root);
  const a = resolveLoginEnv(base(shell), worktree(root, "1.20.4"), { node: process.execPath });
  const b = resolveLoginEnv(base(shell), worktree(root, "1.19.0"), { node: process.execPath });
  assert.equal(a.PATH, `${join(root, "wt-1.20.4")}/tools/1.20.4/bin:/daemon/elixir-1.20.5/bin:/usr/bin:/bin`);
  assert.equal(b.PATH, `${join(root, "wt-1.19.0")}/tools/1.19.0/bin:/daemon/elixir-1.20.5/bin:/usr/bin:/bin`);
});

test("#327: the login shell never changes Maestro's own vars, identity vars or adds new ones", () => {
  const root = tempDir("maestro-login-env-");
  const shell = fakeShell(root, "HOME=/elsewhere; export HOME");
  const env = resolveLoginEnv(base(shell), worktree(root, "1.20.4"), { node: process.execPath });
  assert.equal(env.MAESTRO_RUN_TOKEN, "secret");
  assert.equal(env.HOME, "/home/u");
  assert.equal(env.SHELL, shell);
  assert.equal(env.PROFILE_ONLY, undefined);
});

test("#327: without SHELL, or when the login shell fails or hangs, the env is unchanged", () => {
  const root = tempDir("maestro-login-env-");
  const cwd = worktree(root, "1.20.4");
  const { SHELL: _shell, ...noShell } = base("/unused");
  assert.deepEqual(resolveLoginEnv(noShell, cwd, { node: process.execPath }), noShell);
  const failing = fakeShell(root, "exit 3");
  assert.deepEqual(resolveLoginEnv(base(failing), cwd, { node: process.execPath }), base(failing));
  const missing = join(root, "no-such-shell");
  assert.deepEqual(resolveLoginEnv(base(missing), cwd, { node: process.execPath }), base(missing));
  const hanging = join(root, "hanging-shell");
  writeFileSync(hanging, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(hanging, 0o755);
  const started = Date.now();
  assert.deepEqual(resolveLoginEnv(base(hanging), cwd, { node: process.execPath, timeoutMs: 300 }), base(hanging));
  assert.ok(Date.now() - started < 5_000);
});

test("#327: the interactive shell runs in its own session, away from the runner's terminal", () => {
  const root = tempDir("maestro-login-env-");
  const shell = fakeShell(root, `[ "$(ps -o sid= -p $$ | tr -d ' ')" = "$$" ] || exit 5`);
  const env = resolveLoginEnv(base(shell), worktree(root, "1.20.4"), { node: process.execPath });
  assert.match(env.PATH!, /tools\/1\.20\.4\/bin/);
});

test("#327: a profile that resets PATH keeps the resolved dirs first and the attempt's other dirs after", () => {
  const root = tempDir("maestro-login-env-");
  const shell = fakeShell(root, "PATH=/usr/bin:/bin; export PATH");
  const env = resolveLoginEnv(base(shell), worktree(root, "1.20.4"), { node: process.execPath });
  assert.equal(env.PATH, `${join(root, "wt-1.20.4")}/tools/1.20.4/bin:/usr/bin:/bin:/daemon/elixir-1.20.5/bin`);
});

test("#379: the login shell never changes a var the config's env: pinned", () => {
  const root = tempDir("maestro-login-env-");
  const shell = fakeShell(root, "MIX_ENV=dev; export MIX_ENV; OTHER=shell; export OTHER");
  const env = resolveLoginEnv({ ...base(shell), MIX_ENV: "test", OTHER: "attempt" }, worktree(root, "1.20.4"), { node: process.execPath, keep: ["MIX_ENV"] });
  assert.equal(env.MIX_ENV, "test");
  assert.equal(env.OTHER, "shell");
});
