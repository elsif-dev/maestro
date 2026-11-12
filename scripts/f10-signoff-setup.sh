#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
worktree=$(cd -- "$script_dir/.." && pwd -P)
bin="$worktree/src/cli/bin.ts"
tree=$(node --input-type=module -e 'import { tmpdir } from "node:os"; import { join } from "node:path"; process.stdout.write(join(tmpdir(), "maestro-f10-signoff"));')
marker="$tree/.f10-signoff"

if [[ ${1-} == --reset ]]; then
  if [[ ! -e "$tree" ]]; then exit 0; fi
  [[ -f "$marker" ]] || { echo "refusing to reset unmarked path: $tree" >&2; exit 1; }
  tree_real=$(cd -- "$tree" && pwd -P)
  expected_real=$(node --input-type=module -e 'import { resolve } from "node:path"; process.stdout.write(resolve(process.argv[1]));' "$tree")
  [[ "$tree_real" == "$expected_real" && "$tree_real" != / ]] || { echo "refusing unsafe reset: $tree" >&2; exit 1; }
  if [[ -f "$tree/holder.pid" && -f "$tree/holder.start" ]]; then
    holder_pid=$(cat "$tree/holder.pid")
    holder_start=$(cat "$tree/holder.start")
    if [[ "$holder_pid" =~ ^[0-9]+$ && -r "/proc/$holder_pid/stat" ]]; then
      current_start=$(node --input-type=module -e 'const {procStart}=await import(process.argv[1]); process.stdout.write(procStart(Number(process.argv[2])) ?? "");' "file://$worktree/src/runner/procs.ts" "$holder_pid")
      if [[ -n "$holder_start" && "$current_start" == "$holder_start" ]]; then kill "$holder_pid" 2>/dev/null || true; fi
    fi
  fi
  rm -rf -- "$tree"
  exit 0
fi

[[ $# == 0 || ( $# == 2 && $1 == --strategy && $2 == grant ) ]] || { echo "usage: $0 [--strategy grant | --reset]" >&2; exit 2; }
strategy=deny
[[ ${2-} == grant ]] && strategy=grant
if [[ -e "$tree" ]]; then
  [[ -f "$marker" ]] || { echo "refusing to reuse unmarked path: $tree" >&2; exit 1; }
else
  mkdir -m 700 -- "$tree"
  printf '%s\n' maestro-f10-signoff > "$marker"
fi
mkdir -p "$tree/home" "$tree/claude-config" "$tree/maestro-home" "$tree/checkout"
chmod 700 "$tree/home" "$tree/claude-config" "$tree/maestro-home" "$tree/checkout"
checkout="$tree/checkout"
export HOME="$tree/home" XDG_CONFIG_HOME="$tree/home/.config"
mkdir -p "$XDG_CONFIG_HOME"
if [[ ! -d "$checkout/.git" ]]; then git -C "$checkout" init -q; fi
git -C "$checkout" config user.name 'F10 signoff'
git -C "$checkout" config user.email 'f10-signoff@example.invalid'
mkdir -p "$checkout/.maestro"
printf 'version: 1\ntiers:\n  - name: local\n    runtime: opencode\n    models: [local/fixture]\n    context: 65536\n  - name: sonnet\n    runtime: claude\n    models: [claude-sonnet-5]\n    context: 200000\n  - name: opus\n    runtime: claude\n    models: [claude-opus-5-5]\n    context: 200000\nworkflow:\n  test_command: npm run test:quiet\n  lease_hook: %s\n' "$strategy" > "$checkout/.maestro/config.yml"
cat > "$checkout/package.json" <<'JSON'
{"name":"f10-signoff-fixture","private":true,"scripts":{"test:quiet":"node -e \"require('node:fs').writeFileSync('f10-should-not-run', 'ran')\""}}
JSON

holder_pid=
if [[ -f "$tree/holder.pid" && -f "$tree/holder.start" ]]; then
  candidate=$(cat "$tree/holder.pid")
  saved=$(cat "$tree/holder.start")
  if [[ "$candidate" =~ ^[0-9]+$ && -r "/proc/$candidate/stat" ]]; then
    current=$(node --input-type=module -e 'const {procStart}=await import(process.argv[1]); process.stdout.write(procStart(Number(process.argv[2])) ?? "");' "file://$worktree/src/runner/procs.ts" "$candidate")
    [[ -n "$saved" && "$current" == "$saved" ]] && holder_pid=$candidate
  fi
fi
if [[ -z "$holder_pid" ]]; then
  nohup sh -c 'exec sleep infinity' >/dev/null 2>&1 </dev/null &
  holder_pid=$!
  for _ in {1..50}; do [[ -r "/proc/$holder_pid/stat" ]] && break; sleep 0.02; done
  printf '%s\n' "$holder_pid" > "$tree/holder.pid"
  node --input-type=module -e 'const {procStart}=await import(process.argv[1]); const value=procStart(Number(process.argv[2])); if (!value) process.exit(1); process.stdout.write(value);' "file://$worktree/src/runner/procs.ts" "$holder_pid" > "$tree/holder.start"
fi

checkout_real=$(cd -- "$checkout" && pwd -P)
node --input-type=module - "$worktree" "$tree" "$checkout_real" "$holder_pid" <<'NODE'
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const moduleAt = (path) => pathToFileURL(resolve(process.argv[2], path)).href;
const { procStart, bootId, readMounts } = await import(moduleAt('src/runner/procs.ts'));
const { openStore } = await import(moduleAt('src/store/sqlite.ts'));
const { openLease } = await import(moduleAt('src/lease/db.ts'));
const [, , root, tree, checkout, pidText] = process.argv;
const pid = Number(pidText), start = procStart(pid), boot = bootId();
if (!start || !boot) throw new Error('cannot identify the live holder process and boot id');
const store = openStore(`${checkout}/.maestro/maestro.db`);
try {
  const now = Date.now();
  if (!store.getRun('f10-signoff')) store.insertRun({ id:'f10-signoff', role:'dev', requested_tier:'test', label:'F10 signoff', tags:{}, brief_path:'', checkout, cwd:checkout, timeout_s:3600, deadline_at:now+3600000, created_at:now, status:'running' });
  if (!store.getAttempt('f10-signoff',1)) store.insertAttempt({ run_id:'f10-signoff', n:1, tier:'test', runtime:'claude', model:'fixture', argv:[], env:{}, mux:'none', launched_at:now, pid, log_path:'' });
} finally { store.close(); }
const env={HOME:`${tree}/maestro-home`, MAESTRO_HOME:`${tree}/maestro-home`};
const leasePath=`${tree}/maestro-home/.maestro/leases.db`;
const deps={env,homedir:()=>env.HOME,now:Date.now,procStart,bootId,readMounts,hostProbe:{loadavg:()=>[0,0,0],totalmem:()=>1e12,freemem:()=>1e12}};
openLease(leasePath,deps);
const { DatabaseSync } = await import('node:sqlite');
const db=new DatabaseSync(leasePath);
try {
 db.prepare(`INSERT INTO lease (kind,owner_key,run_id,attempt_n,checkout,command_key,commands,width,rss_bytes,state,priority,enqueued_at,granted_at,holder_pid,holder_start,boot_id,proof,wait_until) VALUES ('explicit','run:f10-signoff','f10-signoff',1,?,'npm run test:quiet',?,1,0,'granted',0,?,?,?, ?,?, 'f10-signoff',NULL) ON CONFLICT(owner_key,checkout,command_key) WHERE kind='explicit' DO UPDATE SET run_id=excluded.run_id,attempt_n=excluded.attempt_n,commands=excluded.commands,width=excluded.width,rss_bytes=excluded.rss_bytes,state='granted',enqueued_at=excluded.enqueued_at,granted_at=excluded.granted_at,holder_pid=excluded.holder_pid,holder_start=excluded.holder_start,boot_id=excluded.boot_id`).run(checkout,JSON.stringify([{kind:'test',command:'npm run test:quiet'}]),Date.now(),Date.now(),pid,start,boot);
} finally { db.close(); }
NODE

cat <<EOF
# F10 isolated sign-off; all paths below belong to: $tree
export HOME='$tree/home'
export CLAUDE_CONFIG_DIR='$tree/claude-config'
export MAESTRO_HOME='$tree/maestro-home'
export MAESTRO_F10_BIN='$bin'
cd '$checkout_real'
unset MAESTRO_RUN_ID

# S14 deny response (expect permissionDecision=deny; do not run the payload)
printf '%s\\n' '{"cwd":"$checkout_real","tool_name":"Bash","tool_input":{"command":"cd x && npm run test:quiet"}}' | node "\$MAESTRO_F10_BIN" _lease-hook

# Grant rewrite response (expect permissionDecision=allow and updatedInput.command containing lease exec --)
sed -i 's/lease_hook: deny/lease_hook: grant/' .maestro/config.yml
printf '%s\\n' '{"cwd":"$checkout_real","tool_name":"Bash","tool_use_id":"tu_f10","tool_input":{"command":"cd x && npm run test:quiet"}}' | node "\$MAESTRO_F10_BIN" _lease-hook

# Foreground grant payload (the hook rewrites it; do not run the rewritten command here)
printf '%s\\n' '{"cwd":"$checkout_real","tool_name":"Bash","tool_input":{"command":"npm run test:quiet"}}' | node "\$MAESTRO_F10_BIN" _lease-hook

# Backgrounded grant is denied with the architecture background reason
printf '%s\\n' '{"cwd":"$checkout_real","tool_name":"Bash","tool_input":{"command":"npm run test:quiet &"}}' | node "\$MAESTRO_F10_BIN" _lease-hook

# Capacity-1 refusal: expect exit 75, exact approved stderr, no wrap row, and no f10-should-not-run marker
MAESTRO_LEASE_CAPACITY=1 node "\$MAESTRO_F10_BIN" lease exec -- npm run test:quiet

# A held worker lease passes silently; expect empty stdout
MAESTRO_RUN_ID=f10-signoff node "\$MAESTRO_F10_BIN" _lease-hook <<'JSON'
{"cwd":"$checkout_real","tool_name":"Bash","tool_input":{"command":"npm run test:quiet"}}
JSON
EOF
