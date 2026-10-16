# Scenario coverage

Citations are file + exact test name; find with grep.

Combined scenarios are listed on the same row when a named test exercises them together.

This revision follows a skeptical review of an earlier pass that marked all 74
rows "covered": 14 rows were found to cite tests that did not actually assert
the scenario's "then", or cited the wrong line. Each flagged row below now has
either a strengthened/added test, a corrected citation, or an honest `n/a`
with its reason.

| S# | scenario (short) | test file — test name | status |
|---|---|---|---|
| S1 | tier resolves runtime/model | `test/routing/routing.test.ts` — "resolve: requested tier, role default, floor, errors" | covered |
| S2 | floor raises requested tier | `test/routing/routing.test.ts` — "resolve: requested tier, role default, floor, errors" | covered |
| S3 | role default | `test/routing/routing.test.ts` — "resolve: requested tier, role default, floor, errors" | covered |
| S4 | missing default error | `test/routing/routing.test.ts` — "resolve: requested tier, role default, floor, errors" | covered |
| S5 | tier list ladder order | `test/config/load.test.ts` — "S5: loads with defaults and preserves tier order" | covered |
| S6 | local field override | `test/config/merge.test.ts` — "S6: existing tier fields replace; price replaced whole" | covered |
| S7 | insertion, anchor errors, replacement | `test/config/merge.test.ts` — "S7: after, before, default end (most expensive), replace"; "S7: error cases" | covered |
| S8 | config validation cases | `test/config/load.test.ts` — "S8: validation messages" | covered |
| S9 | unknown role before pane claim | `test/dispatch/launch-wait.test.ts` — "S9: an unknown role throws before anything is hosted" | covered |
| S10 | unreachable fallback | `test/routing/routing.test.ts` — "settle: unreachable binary moves up one rung" | covered |
| S11 | context threshold at 75% | `test/routing/routing.test.ts` — "settle: exactly 75% of context fits, one more char does not" | covered |
| S12 | top unreachable and reachable fit | `test/routing/routing.test.ts` — "settle: reachable tier that fits does not fall back"; "settle: unreachable top tier is an error" | covered |
| S13 | inline prompt estimate | `test/routing/routing.test.ts` — "settle: role prompt counts toward context only when sent inline" | covered |
| S14 | health and PATH reachability, timeout | `test/routing/routing.test.ts` — "settle: health url is probed with a 2 s timeout, binary checked first"; `test/routing/probe.test.ts` — "onPath finds executables on env.PATH only"; "S14: a tier without a health URL is reachable only when its binary is on PATH"; "healthy: 200 true, 500 false, refused false"; "healthy: a server trickling one byte per 500 ms times out within 2.2 s" | covered |
| S15 | fallback report details | `test/dispatch/launch-wait.test.ts` — "S15: a pre-launch fallback is reported with the requested tier and reason" | covered |
| S16 | grant-less tier skipped | `test/routing/routing.test.ts` — "settle: tier that cannot provide the grants is skipped with reason grants" | covered |
| S17 | next model after unavailable | `test/dispatch/launch-wait.test.ts` — "S17/S23: model unavailable on the first model reruns on the tier's next model under the same run id" | covered |
| S18 | next rung after last model | `test/dispatch/launch-wait.test.ts` — "S18/S21: last model unavailable climbs to the next usable rung, skipping unreachable ones" | covered |
| S19 | unavailable at top | `test/dispatch/launch-wait.test.ts` — "S19: model unavailable at the top of the ladder ends in error" | covered |
| S20 | context rerun to fitting rung | `test/dispatch/launch-wait.test.ts` — "S20: context exceeded reruns on the first rung above with more context" | covered |
| S21 | rerun skips unreachable rungs | `test/dispatch/launch-wait.test.ts` — "S18/S21: last model unavailable climbs to the next usable rung, skipping unreachable ones" | covered |
| S22 | recorded rerun hosted once | `test/dispatch/launch-wait.test.ts` — "S22: a recorded but unhosted attempt is hosted exactly once by the next waits" | covered |
| S23 | attempts listed/logged once/final outcome | `test/dispatch/launch-wait.test.ts` — "S17/S23: model unavailable on the first model reruns on the tier's next model under the same run id" | covered |
| S24 | report keys | `test/dispatch/launch-wait.test.ts` — "S24: the report has exactly the spec's keys, in order" | covered |
| S25 | attempt row fields | `test/dispatch/launch-wait.test.ts` — "S36/S25: three detached runs, waited together, report in the order asked" | covered |
| S26 | large brief by file | `test/dispatch/launch-wait.test.ts` — "S26: a brief over 100 KB is passed by file" | covered |
| S27 | unknown run | `test/dispatch/launch-wait.test.ts` — "S27: an unknown id gives 'unknown run'" | covered |
| S28 | price validation | `test/config/load.test.ts` — "S8: validation messages" (carries the price shape/missing-key/unknown-key/non-numeric/negative cases); `test/costs/price.test.ts` — "undefined price yields null"; "negative price yields null"; "NaN price yields null"; "non-number price yields null" | covered |
| S29 | token cost and cache fallback | n/a: `src/costs/price.ts` — `Tokens` has only `input`/`output`/`cache_read`/`cache_write`; no runtime adapter produces a distinct `cache_write_1h` count, so the "falls back to cache_write" rate lookup is unreachable. Related: `test/costs/price.test.ts` — "cost sums tokens times per-million prices"; "missing token kinds count as zero"; "optional cache_write_1h rate is accepted and does not affect cost"; "a negative optional cache_write_1h rate yields null" | n/a |
| S30 | free and tier pricing | `test/costs/table.test.ts` — "S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model" | covered |
| S31 | reference comparison/blank absent | `test/costs/table.test.ts` — "S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model"; "S31: no reference price gives a blank saving" | covered |
| S32 | unknown cost display | `test/costs/table.test.ts` — "S32: an unknown price or tier shows 'unknown'" | covered |
| S33 | tag/since filters | `test/costs/table.test.ts` — "S33: --tag and --since filter; grouping by model and tag" | covered |
| S34 | failed attempts billed | `test/costs/table.test.ts` — "S34: failed attempts count toward tokens and cost, across a fallback" | covered |
| S35 | tier/model table rows | `test/costs/table.test.ts` — "S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model" | covered |
| S36 | multiple detached runs wait in requested order | `test/dispatch/launch-wait.test.ts` — "S36/S25: three detached runs, waited together, report in the order asked" | covered |
| S37 | wait timeout/pending then finish | `test/dispatch/launch-wait.test.ts` — "S37: wait --for runs out with the run pending; the next wait finishes it"; `test/cli/cli.test.ts` — "exit 3: wait --for elapses with a run pending" | covered |
| S38 | run timeout kills and reports | `test/dispatch/launch-wait.test.ts` — "S38: a run past its timeout is killed and reported as timeout" | covered |
| S39 | idempotent wait and stored report | `test/dispatch/launch-wait.test.ts` — "S39: waiting twice gives one conclusion; a late exit changes nothing; a stored report is concluded" | covered |
| S40 | resume preserves tier/runtime/model | `test/dispatch/resume-stop.test.ts` — "S40: a resume keeps tier, runtime and model, resumes the session, ignores reachability, sets parent_run_id" | covered |
| S41 | unknown resume/no rerun | `test/dispatch/resume-stop.test.ts` — "S41: resuming an unknown run throws; a resume that hits model unavailable is not rerun" | covered |
| S42 | parser resume session ids | `test/runtimes/claude.test.ts` — "parse resume keeps the session id"; `test/runtimes/codex.test.ts` — "parse resume keeps the session id"; `test/runtimes/opencode.test.ts` — "parse resume keeps the session id" | covered |
| S43 | deadline enforced at wait | `test/dispatch/launch-wait.test.ts` — "S43: a detached run past its deadline is killed at wait time, with no runner process watching it" | covered |
| S44 | gone pane/no pid never started | `test/dispatch/launch-wait.test.ts` — "S44: no pid and the pane is gone is never_started at once" | covered |
| S45 | no pid after 60 seconds | `test/dispatch/launch-wait.test.ts` — "S45: no pid 60 s after launch (fake clock) is never_started" | covered |
| S46 | pane refuses run | `test/dispatch/launch-wait.test.ts` — "S46: a pane that refuses a rerun ends the attempt with that refusal as its reason" | covered |
| S47 | stop reason and CLI/MCP | `test/dispatch/resume-stop.test.ts` — "S47: stop with a reason ends stopped and the reason shows in the report; status reflects it"; `test/cli/cli.test.ts` — "dispatch --detach prints run_id; wait, status, costs, stop work on it"; `test/mcp/server.test.ts` — "dispatch -> wait -> costs -> status over stdio" | covered |
| S48 | runner enforces deadline/stop | `test/runner/run.test.ts` — "S48/S43: an elapsed deadline kills a TERM-trapping group within 1.5 s" (the runner polls its own deadline, with no external signal); "S52: stop_requested_at set elsewhere kills the group and keeps stop_reason" (the runner polls the store itself, with no signal sent to it) | covered |
| S49 | spawn failure records exit | `test/runner/run.test.ts` — "S49: a nonexistent binary records an exit_code and does not hang" | covered |
| S50 | cwd/env/process group | `test/runner/run.test.ts` — "S50: runs argv in cwd with exactly the attempt env, as group leader" | covered |
| S51 | TERM trap group grace | `test/runner/run.test.ts` — "S48/S43: an elapsed deadline kills a TERM-trapping group within 1.5 s" | covered |
| S52 | stop, Ctrl-C/HUP kills group | `test/runner/run.test.ts` — "S52: stop_requested_at set elsewhere kills the group and keeps stop_reason" (asserts the grandchild dies too); "S52: SIGHUP to the runner process kills the whole group, including the worker's child"; "S52: SIGINT to the runner process kills the whole worker group, including its child" | covered |
| S53 | pane closes mid-run | `test/mux/cmux.test.ts` — "S53: closePane in the fake kills the runner's group; the run reports error with pane closed"; `test/dispatch/launch-wait.test.ts` — "S53 (none): a runner gone mid-run makes wait stop the worker's group and report 'pane closed'" | covered |
| S54 | runtime argv/access/grant mapping | `test/runtimes/claude.test.ts` — "S54: fresh x resume x every access level matches the spec's mapping (complete argv)" (`deepEqual` on the whole argv array); `test/runtimes/codex.test.ts` — "S54: fresh x resume x every access level matches the spec's mapping (complete argv)"; "grants render as -c overrides, with escaping"; "empty grants add nothing"; `test/runtimes/opencode.test.ts` — "S54: fresh x resume x every access level matches the spec's mapping (complete argv)" (complete argv and env) | covered |
| S55 | unknown runtime lookup | `test/runtimes/claude.test.ts` — "runtimeFor throws on unknown" | covered |
| S56 | exact worker env allowlist | `test/runtimes/env.test.ts` — "worker env keeps the allowlist and passthrough, drops agent-session vars"; "worker env: every allowlisted name passes, others do not"; "passthrough cannot override MIESTRO_RUN_ID" | covered |
| S57 | Claude parse success/session/tokens | `test/runtimes/claude.test.ts` — "parse success"; "parse resume keeps the session id" | covered |
| S58 | Codex cached tokens/non-object lines | `test/runtimes/codex.test.ts` — "parse success: input minus cached, cache_read, session"; "parse: non-object JSON lines are skipped" | covered |
| S59 | OpenCode steps and v2 export | `test/runtimes/opencode.test.ts` — "S59: tokens are summed across multi_step"; "v2 success with no step_finish: zero tokens and needsExport"; "exportTokens command and parseExport"; `test/dispatch/launch-wait.test.ts` — "OpenCode v2: tokens come from session export after exit, and cost is per attempt" | covered |
| S60 | thinking/reasoning output tokens | `test/runtimes/claude.test.ts` — "parse success"; `test/runtimes/codex.test.ts` — "parse: reasoning tokens count as output"; `test/runtimes/opencode.test.ts` — "S59: tokens are summed across multi_step" | covered |
| S61 | unavailable fixtures/runtime distinction | `test/runtimes/claude.test.ts` — "parse model_unavailable"; `test/runtimes/codex.test.ts` — "parse model_unavailable"; `test/runtimes/opencode.test.ts` — "S61: error before any step_start is model_unavailable; after one it is not" | covered |
| S62 | context exceeded patterns | `test/runtimes/claude.test.ts` — "parse context_exceeded"; `test/runtimes/codex.test.ts` — "parse context_length_exceeded"; `test/runtimes/opencode.test.ts` — "context overflow is context_exceeded, never model_unavailable" | covered |
| S63 | truncated final line | `test/runtimes/claude.test.ts` — "parse tolerates a truncated last line"; `test/runtimes/codex.test.ts` — "parse: truncated last line is tolerated and the run is an error"; `test/runtimes/opencode.test.ts` — "truncated last line is tolerated" | covered |
| S64 | live view formatting/failure isolation | `test/runtimes/view.test.ts` — "toolLine: name and JSON input"; "toolLine cuts the input to 140 characters"; "usageLine separates thousands"; `test/runner/view.test.ts` — "view write errors do not change worker exit code" | covered |
| S65 | fresh workers screen root pane | `test/mux/cmux.test.ts` — "host creates a workspace and a workers screen, returns a JSON pane ref"; "S65: a fresh workers screen runs the worker directly in its root pane, with no split" | covered |
| S66 | pane reused after conclusion | `test/store/panes.test.ts` — "pane claims reuse concluded runs and release deletes the registration"; "S66: a pane claimed by a run that has not concluded is never reused" | covered |
| S67 | four panes then workers-2 | `test/mux/cmux.test.ts` — "a 5th pane rolls over to a new workers-2 screen"; `test/store/panes.test.ts` — "claims allocate four panes per screen and discard registered panes no longer live" | covered |
| S68 | earlier-session busy panes/drop stale | `test/store/panes.test.ts` — "live unregistered earlier-session panes count toward screen capacity"; "claims allocate four panes per screen and discard registered panes no longer live" | covered |
| S69 | concurrent distinct claims | `test/store/panes.test.ts` — "six concurrent processes reserve no more than four panes per screen"; `test/mux/cmux.test.ts` — "concurrent hosts using separate store handles converge on one workspace key" | covered |
| S70 | label failure releases pane | n/a: in Miestro, label errors are swallowed (spec "Multiplexers": label errors are swallowed) and the pane stays claimed by the run; there is no release-on-label-failure path to exercise. Related: `test/store/panes.test.ts` — "S70: a pane created but then failing to label still releases the reservation" (the generic `PaneRegistry.claim` failure path, not label-specific); `test/mux/cmux.test.ts` — "label renames the surface; errors are swallowed" | n/a |
| S71 | pane label format | `test/dispatch/launch-wait.test.ts` — "S71: the pane is labelled role@tier: label" | covered |
| S72 | alive false only not-found | `test/mux/cmux.test.ts` — "alive is true while the surface runs, false when the pane closes"; "alive throws MuxUnavailable, never false, when the transport is unreachable" | covered |
| S73 | cmux socket/env/key/exit/screen recovery | `test/mux/cmux.test.ts` — "Review Focus 1: every call uses --socket and carries none of CMUX_TUI_SOCKET, CMUX_MUX_SOCKET, CLAUDE_CODE_* or HERDR_*"; "a workspace key tombstoned by a closed workspace is rotated and a new workspace is created"; `test/mux/cmux-errors.test.ts` — "exit 3 or a timeout is unavailable, never gone"; `test/mux/cmux.test.ts` — "S73: a workers screen that has gone missing (its last pane closed) is recreated on the next host" | covered |
| S74 | none mux uses setsid/store liveness | `test/mux/none.test.ts` — "S74: host starts the runner in its own session (setsid), output to the view log"; "S74: alive reflects the store: true until the exit is recorded" | covered |

## Note on S29

The spec (`docs/superpowers/specs/2026-10-16-miestro-core-design.md:156-158`)
describes `cache_write_1h` purely as an optional *price* key that "falls back
to `cache_write`". There is no `cache_write_1h` *token* kind anywhere in this
codebase: `Tokens` (`src/costs/price.ts:5-10`) has only `input`, `output`,
`cache_read`, `cache_write`, and no runtime adapter
(`src/runtimes/{claude,codex,opencode}.ts`) ever produces a distinct
`cache_write_1h` count. `cost()` sums only the four `Tokens` kinds
(`src/costs/price.ts:12`), so there is nothing for a "falls back to
cache_write" rate lookup to apply to — the fallback described in the spec has
no token data to act on in the current schema. `price.cache_write_1h` is
validated (shape/sign) and otherwise inert. This is not a bug to fix under
this task; it is accurately reflected by the existing test's own name
("optional cache_write_1h rate is accepted and does not affect cost"). Marking
S29's cache-fallback clause `n/a` for this reason (spec line 156-158 vs.
`Tokens` shape above); the "cost sums tokens, missing kinds count as zero"
half of S29 is fully covered as shown.

## Corrections made after the skeptical review

- **S28** (missing shape/unknown checks): added "price unknown key",
  "price non-numeric" and "price negative" cases to `test/config/load.test.ts`'s
  S8 test, alongside the pre-existing shape ("price pair") and missing-key
  cases; citation now includes both the schema-level and cost()-level tests.
- **S29**: marked `n/a` per controller ruling — see the note above.
- **S37**: added the missing `test/cli/cli.test.ts:126` citation (the CLI's
  own exit-3 test was already covering this but was never cited).
- **S42**: `test/runtimes/codex.test.ts`'s "parse resume" test and
  `test/runtimes/opencode.test.ts` (which had no resume-parse test at all) now
  assert the resume fixture's session id.
- **S43**: added a dedicated test in `test/dispatch/launch-wait.test.ts` that
  constructs a detached run past its deadline with a real worker process and
  *no* runner subprocess polling it, so only `wait`'s own deadline check (not
  the runner's) is what stops it.
- **S46**: added a dedicated test with a mux whose `host()` call rejects for a
  rerun, asserting the refusal reason surfaces on the attempt and in the
  report, rather than reusing the pane-gone/never-started path.
- **S49**: fixed the citation to the actual test
  (`test/runner/run.test.ts:169`, not the SIGINT test).
- **S52**: the SIGHUP/SIGINT/stop_requested_at tests now also assert the
  worker's grandchild process dies, not just the worker itself. Round 2: fixed
  a race in the `stop_requested_at` test (`test/runner/run.test.ts` ~line 119)
  — it now waits for the grandchild's pid file to exist (bounded) before
  requesting the stop, matching the SIGHUP/SIGINT cases, so the group kill is
  never racing the grandchild's own startup.
- **S54**: added a `fresh x resume x access` matrix test to each runtime's
  test file, checked against the spec's "Runtime adapters" table
  (lines 319-330). Round 2: the matrix tests now assert `deepEqual` on the
  *complete* argv array (and, for OpenCode, env) for every combo, not a
  handful of slice/includes checks. The Codex docs case asserts the verified
  `docsonly` permission profile (controller ruling, recorded in
  `docs/research/2026-10-16-runtime-verification.md`, "Codex permission
  profiles [V]"), not plain `workspace-write`; the test's helper comments
  cite that ruling.
- **S65**: strengthened the existing host test to assert the worker argv runs
  directly in the fresh screen's one root pane (no `split` call).
- **S66**: added a test proving a pane claimed by a run that has not
  concluded is never handed to another claimer.
- **S70**: marked `n/a` per controller ruling — see the row above. Miestro's
  spec has label errors swallowed, with the pane staying claimed by the run;
  there is no release-on-label-failure behavior to test. The round-1 dedicated
  `PaneRegistry.claim` test (`test/store/panes.test.ts:164`) and the cmux
  `label` test are kept as-is and cited as related, not as proof of this row.
- **S71**: added a test asserting dispatch's own generated
  `<role>@<tier>: <label>` string reaches the mux, rather than a hand-supplied
  label string.
- **S73**: added a test where an existing `workers` screen disappears (its
  last pane closes) and the next host call recreates it.
