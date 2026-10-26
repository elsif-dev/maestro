#!/usr/bin/env bash
set -euo pipefail

source_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
fixture_root=${TMPDIR:-/tmp}/maestro-mq-signoff
marker=$fixture_root/.maestro-mq-signoff-marker
profile=
reset=false
while (($#)); do
  case $1 in
    --reset) reset=true ;;
    --profile) shift; profile=${1:-} ;;
    *) echo "usage: $0 [--reset] --profile herdr|headless|none" >&2; exit 2 ;;
  esac
  shift
done
case $profile in herdr|headless|none) ;; *) echo 'select --profile herdr|headless|none' >&2; exit 2 ;; esac

if [[ -e $fixture_root && ! -f $marker ]]; then
  echo "refusing unmarked fixture root: $fixture_root" >&2
  exit 1
fi
if [[ -f $marker && $(cat "$marker") != merge-queue-signoff-v1 ]]; then
  echo "refusing unexpected marker: $marker" >&2
  exit 1
fi
if $reset && [[ -d $fixture_root ]]; then
  if [[ -f $fixture_root/herdr-workspace.json ]]; then
    if [[ ${HERDR_ENV:-} != 1 ]] || ! command -v herdr >/dev/null; then
      echo 'cannot reset the owned herdr workspace from outside Herdr' >&2
      exit 1
    fi
    workspace=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).result.workspace.workspace_id' "$fixture_root/herdr-workspace.json")
    herdr workspace close "$workspace" >/dev/null
  fi
  rm -rf -- "$fixture_root"
fi

if [[ ! -d $fixture_root ]]; then
  mkdir -p "$fixture_root"
  printf '%s\n' merge-queue-signoff-v1 > "$marker"
  git init --bare -q "$fixture_root/remote.git"
  git clone -q "$fixture_root/remote.git" "$fixture_root/main" 2>/dev/null
  git -C "$fixture_root/main" config user.name 'Merge Queue Signoff'
  git -C "$fixture_root/main" config user.email 'fixture@localhost.invalid'
  git -C "$fixture_root/main" checkout -q -b main
  printf '%s\n' 'throwaway merge queue sign-off fixture' > "$fixture_root/main/README.md"
  git -C "$fixture_root/main" add README.md
  git -C "$fixture_root/main" commit -qm 'Initialize throwaway fixture'
  git -C "$fixture_root/main" push -q -u origin main
  git --git-dir="$fixture_root/remote.git" symbolic-ref HEAD refs/heads/main
  mkdir -p "$fixture_root/main/.maestro/worktrees/merge-queue-signoff" "$fixture_root/bin"
  for pr in 42 43 44 45 46 47; do
    git -C "$fixture_root/main" worktree add -q -b "fixture-pr-$pr" "$fixture_root/main/.maestro/worktrees/merge-queue-signoff/pr-$pr"
  done
  cp "$source_root/scripts/qa/merge-queue-fake-gh.sh" "$fixture_root/bin/gh.mjs"
  cp "$source_root/scripts/qa/merge-queue-fake-claude.sh" "$fixture_root/bin/claude.mjs"
  for fake in gh claude; do
    cat > "$fixture_root/bin/$fake" <<EOF
#!/usr/bin/env bash
exec node '$fixture_root/bin/$fake.mjs' "\$@"
EOF
    chmod +x "$fixture_root/bin/$fake"
  done
  cat > "$fixture_root/bin/maestro" <<EOF
#!/usr/bin/env bash
exec node '$source_root/src/cli/bin.ts' "\$@"
EOF
  chmod +x "$fixture_root/bin/maestro"
  printf '%s\n' '{"pulls":[]}' > "$fixture_root/gh-state.json"
  : > "$fixture_root/gh-calls.jsonl"
  : > "$fixture_root/claude-launches.jsonl"
  : > "$fixture_root/replay-calls.jsonl"
fi

mkdir -p "$fixture_root/main/.maestro"
cat > "$fixture_root/main/.maestro/config.yml" <<EOF
version: 1
reference_tier: fixture
multiplexer: $( [[ $profile == none ]] && echo none || echo herdr )
issue_tracker: {kind: github, repo: fixture/merge-queue-signoff}
env_passthrough: [MAESTRO_QA_ROOT, MAESTRO_QA_SOURCE]
tiers:
  - name: fixture
    runtime: claude
    models: [fixture-claude]
    context: 200000
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
roles:
  merge-queue:
    default_tier: fixture
    models: [fixture]
EOF

export MAESTRO_QA_ROOT=$fixture_root
export MAESTRO_QA_SOURCE=$source_root
export PATH="$fixture_root/bin:$PATH"
export MAESTRO_QA_FIXTURES=merge-queue-signoff
if [[ $profile == headless ]]; then
  unset HERDR_SESSION HERDR_WORKSPACE_ID HERDR_PANE_ID HERDR_TAB_ID
fi

node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const root = process.env.MAESTRO_QA_ROOT;
const source = process.env.MAESTRO_QA_SOURCE;
const manifest = JSON.parse(readFileSync(`${source}/scripts/qa/merge-queue-signoff-manifest.json`, 'utf8'));
const statePath = `${root}/gh-state.json`;
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const { buildCtx } = await import(pathToFileURL(`${source}/src/cli/context.ts`).href);
const { writePr } = await import(pathToFileURL(`${source}/src/pr/state.ts`).href);
const { enqueueEntry, dequeueEntry } = await import(pathToFileURL(`${source}/src/queue/queue.ts`).href);
const ctx = buildCtx(`${root}/main`, process.env, 'none');
try {
  for (const item of manifest.pulls) {
    const worktree = `${root}/main/.maestro/worktrees/merge-queue-signoff/pr-${item.pr}`;
    writePr(ctx.store, worktree, { number: item.pr, url: `https://github.com/fixture/merge-queue-signoff/pull/${item.pr}`,
      branch: `fixture-pr-${item.pr}`, base: 'main', rounds: 0, reruns: {} });
    if (!state.pulls.some(x => x.number === item.pr)) state.pulls.push({ number: item.pr, head: `fixture-pr-${item.pr}`,
      state: 'open', merged: false, sha: item.head, mergeSha: item.merge_sha || null,
      checks: item.outcome === 'failed' ? 'failure' : 'success',
      review_decision: item.outcome === 'bounced' ? 'CHANGES_REQUESTED' : item.outcome === 'failed' ? 'NOT_RUN' : 'APPROVED', labels: [] });
  }
  if (!ctx.store.mergeQueue.latest(47)) {
    const worktree = `${root}/main/.maestro/worktrees/merge-queue-signoff/pr-47`;
    enqueueEntry(ctx.store, Date.now(), { pr: 47, branch: 'fixture-pr-47', worktree, report_to: 'merge-queue-signoff' });
    dequeueEntry(ctx.store, Date.now(), 47);
  }
} finally { ctx.store.close(); }
writeFileSync(statePath, JSON.stringify(state, null, 2));
NODE

if [[ $profile == headless && -f $fixture_root/herdr-workspace.json ]]; then
  if [[ ${HERDR_ENV:-} != 1 ]] || ! command -v herdr >/dev/null; then
    echo 'cannot ensure headless profile while the owned Herdr workspace may exist' >&2
    exit 1
  fi
  workspace=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).result.workspace.workspace_id' "$fixture_root/herdr-workspace.json")
  herdr workspace close "$workspace" >/dev/null
  rm "$fixture_root/herdr-workspace.json"
fi
if [[ $profile == herdr ]]; then
  if [[ ${HERDR_ENV:-} != 1 ]] || ! command -v herdr >/dev/null; then
    echo 'herdr profile prepared; workspace skipped because this shell is outside a Herdr pane.'
  elif [[ ! -f $fixture_root/herdr-workspace.json ]]; then
    output=$(herdr workspace create --label merge-queue-signoff --cwd "$fixture_root/main" --no-focus)
    printf '%s\n' "$output" > "$fixture_root/herdr-workspace.json"
    workspace=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).result.workspace.workspace_id' "$fixture_root/herdr-workspace.json")
    foreign=$(herdr tab create --workspace "$workspace" --label foreign-pane --cwd "$fixture_root/main" --no-focus)
    pane=$(node -p 'JSON.parse(process.argv[1]).result.root_pane.pane_id' "$foreign")
    herdr pane run "$pane" 'sleep 86400' >/dev/null
    echo "herdr fixture workspace: $workspace"
  fi
fi

cat > "$fixture_root/env.sh" <<EOF
export MAESTRO_QA_ROOT='$fixture_root'
export MAESTRO_QA_SOURCE='$source_root'
export MAESTRO_QA_FIXTURES='merge-queue-signoff'
export PATH='$fixture_root/bin':"\$PATH"
EOF
printf '\nsource %q\n' "$fixture_root/env.sh"
printf 'cd %q\n' "$fixture_root/main"
printf 'Manifest: %s\n' "$source_root/scripts/qa/merge-queue-signoff-manifest.json"
printf '\nS21/S22/S34 (herdr): record workspace label, tab and pane counts, and foreign-pane output; enqueue #42, wait, then enqueue #43. Repeat both enqueue/wait pairs without resetting and compare the same tab and foreign pane.\n'
for pr in 42 43; do
  printf '  (cd %q && maestro queue enqueue --report-to merge-queue-signoff)\n' "$fixture_root/main/.maestro/worktrees/merge-queue-signoff/pr-$pr"
  printf '  (cd %q && maestro queue wait --pr %s --json)\n' "$fixture_root/main" "$pr"
done
printf '\nS23/S28/S35 (headless): expect status headless and a log_path; cat that path after waiting for #44. Check that no workspace or tab appeared.\n'
printf '  (cd %q && maestro queue enqueue --report-to merge-queue-signoff)\n' "$fixture_root/main/.maestro/worktrees/merge-queue-signoff/pr-44"
printf '  (cd %q && maestro queue wait --pr 44 --json)\n' "$fixture_root/main"
printf '\nS36 (none): enqueue #45, run the returned foreground command, then wait in another terminal.\n'
printf '  (cd %q && maestro queue enqueue --report-to merge-queue-signoff)\n' "$fixture_root/main/.maestro/worktrees/merge-queue-signoff/pr-45"
printf '  cd %q && maestro queue resume --foreground\n' "$fixture_root/main"
printf '  (cd %q && maestro queue wait --pr 45 --json)\n' "$fixture_root/main"
printf '\nS37: enqueue #46 and compare these durable wait results with the manifest; repeat a wait only while pending. #47 is already dequeued.\n'
printf '  (cd %q && maestro queue enqueue --report-to merge-queue-signoff)\n' "$fixture_root/main/.maestro/worktrees/merge-queue-signoff/pr-46"
for pr in 42 43 46 47; do
  printf '  (cd %q && maestro queue wait --pr %s --json)\n' "$fixture_root/main" "$pr"
done
