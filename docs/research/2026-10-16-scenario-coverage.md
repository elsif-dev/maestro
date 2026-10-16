# Scenario coverage

Line numbers below are test declaration lines in the current tree. Combined
scenarios are listed on the same row when a named test exercises them together.

| S# | scenario (short) | test file:line — test name | status |
|---|---|---|---|
| S1 | tier resolves runtime/model | `test/routing/routing.test.ts:59` — resolve: requested tier, role default, floor, errors | covered |
| S2 | floor raises requested tier | `test/routing/routing.test.ts:59` — resolve: requested tier, role default, floor, errors | covered |
| S3 | role default | `test/routing/routing.test.ts:59` — resolve: requested tier, role default, floor, errors | covered |
| S4 | missing default error | `test/routing/routing.test.ts:59` — resolve: requested tier, role default, floor, errors | covered |
| S5 | tier list ladder order | `test/config/load.test.ts:22` — S5: loads with defaults and preserves tier order | covered |
| S6 | local field override | `test/config/merge.test.ts:16` — S6: existing tier fields replace; price replaced whole | covered |
| S7 | insertion, anchor errors, replacement | `test/config/merge.test.ts:25` — S7: after, before, default end (most expensive), replace; `:35` — S7: error cases | covered |
| S8 | config validation cases | `test/config/load.test.ts:67` — S8: validation messages | covered |
| S9 | unknown role before pane claim | `test/dispatch/launch-wait.test.ts:289` — S9: an unknown role throws before anything is hosted | covered |
| S10 | unreachable fallback | `test/routing/routing.test.ts:77` — settle: unreachable binary moves up one rung | covered |
| S11 | context threshold at 75% | `test/routing/routing.test.ts:105` — settle: exactly 75% of context fits, one more char does not | covered |
| S12 | top unreachable and reachable fit | `test/routing/routing.test.ts:72` — settle: reachable tier that fits does not fall back; `:97` — settle: unreachable top tier is an error | covered |
| S13 | inline prompt estimate | `test/routing/routing.test.ts:114` — settle: role prompt counts toward context only when sent inline | covered |
| S14 | health and PATH reachability, timeout | `test/routing/routing.test.ts:87` — settle: health url is probed with a 2 s timeout, binary checked first; `test/routing/probe.test.ts:17` — onPath finds executables on env.PATH only; `:30` — healthy: 200 true, 500 false, refused false; `:42` — trickling server timeout | covered |
| S15 | fallback report details | `test/dispatch/launch-wait.test.ts:251` — S15: a pre-launch fallback is reported with the requested tier and reason | covered |
| S16 | grant-less tier skipped | `test/routing/routing.test.ts:127` — settle: tier that cannot provide the grants is skipped with reason grants | covered |
| S17 | next model after unavailable | `test/dispatch/launch-wait.test.ts:81` — S17/S23: model unavailable on the first model reruns on the tier's next model under the same run id | covered |
| S18 | next rung after last model | `test/dispatch/launch-wait.test.ts:106` — S18/S21: last model unavailable climbs to the next usable rung, skipping unreachable ones | covered |
| S19 | unavailable at top | `test/dispatch/launch-wait.test.ts:123` — S19: model unavailable at the top of the ladder ends in error | covered |
| S20 | context rerun to fitting rung | `test/dispatch/launch-wait.test.ts:133` — S20: context exceeded reruns on the first rung above with more context | covered |
| S21 | rerun skips unreachable rungs | `test/dispatch/launch-wait.test.ts:106` — S18/S21: last model unavailable climbs to the next usable rung, skipping unreachable ones | covered |
| S22 | recorded rerun hosted once | `test/dispatch/launch-wait.test.ts:144` — S22: a recorded but unhosted attempt is hosted exactly once by the next waits | covered |
| S23 | attempts listed/logged once/final outcome | `test/dispatch/launch-wait.test.ts:81` — S17/S23: model unavailable on the first model reruns on the tier's next model under the same run id | covered |
| S24 | report keys | `test/dispatch/launch-wait.test.ts:231` — S24: the report has exactly the spec's keys, in order | covered |
| S25 | attempt row fields | `test/dispatch/launch-wait.test.ts:20` — S36/S25: three detached runs, waited together, report in the order asked | covered |
| S26 | large brief by file | `test/dispatch/launch-wait.test.ts:261` — S26: a brief over 100 KB is passed by file | covered |
| S27 | unknown run | `test/dispatch/launch-wait.test.ts:281` — S27: an unknown id gives 'unknown run' | covered |
| S28 | price validation | `test/costs/price.test.ts:7` — cost sums tokens times per-million prices; `:28` — undefined price yields null; `:32` — negative price yields null; `:36` — NaN price yields null; `:40` — non-number price yields null | covered |
| S29 | token cost and cache fallback | `test/costs/price.test.ts:7` — cost sums tokens times per-million prices; `:18` — missing token kinds count as zero; `:49` — optional cache_write_1h rate is accepted; `:53` — negative optional cache_write_1h rate yields null | covered |
| S30 | free and tier pricing | `test/costs/table.test.ts:30` — S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model | covered |
| S31 | reference comparison/blank absent | `test/costs/table.test.ts:30` — S30/S31/S35; `:52` — S31: no reference price gives a blank saving | covered |
| S32 | unknown cost display | `test/costs/table.test.ts:60` — S32: an unknown price or tier shows 'unknown' | covered |
| S33 | tag/since filters | `test/costs/table.test.ts:72` — S33: --tag and --since filter; grouping by model and tag | covered |
| S34 | failed attempts billed | `test/costs/table.test.ts:88` — S34: failed attempts count toward tokens and cost, across a fallback | covered |
| S35 | tier/model table rows | `test/costs/table.test.ts:30` — S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model | covered |
| S36 | multiple detached runs wait in requested order | `test/dispatch/launch-wait.test.ts:20` — S36/S25: three detached runs, waited together, report in the order asked | covered |
| S37 | wait timeout/pending then finish | `test/dispatch/launch-wait.test.ts:58` — S37: wait --for runs out with the run pending; the next wait finishes it | covered |
| S38 | run timeout kills and reports | `test/dispatch/launch-wait.test.ts:70` — S38: a run past its timeout is killed and reported as timeout | covered |
| S39 | idempotent wait and stored report | `test/dispatch/launch-wait.test.ts:167` — S39: waiting twice gives one conclusion; a late exit changes nothing; a stored report is concluded | covered |
| S40 | resume preserves tier/runtime/model | `test/dispatch/resume-stop.test.ts:13` — S40: a resume keeps tier, runtime and model, resumes the session, ignores reachability, sets parent_run_id | covered |
| S41 | unknown resume/no rerun | `test/dispatch/resume-stop.test.ts:33` — S41: resuming an unknown run throws; a resume that hits model unavailable is not rerun | covered |
| S42 | parser resume session ids | `test/runtimes/claude.test.ts:94` — parse resume keeps the session id; `test/runtimes/codex.test.ts:127` — parse resume; `test/runtimes/opencode.test.ts:28` — resume adds -s <sid> | covered |
| S43 | deadline enforced at wait | `test/runner/run.test.ts:96` — S48/S43: elapsed deadline kills a TERM-trapping group; `test/dispatch/launch-wait.test.ts:70` — timeout reported | covered |
| S44 | gone pane/no pid never started | `test/dispatch/launch-wait.test.ts:223` — S44: no pid and the pane is gone is never_started at once | covered |
| S45 | no pid after 60 seconds | `test/dispatch/launch-wait.test.ts:206` — S45: no pid 60 s after launch (fake clock) is never_started | covered |
| S46 | pane refuses run | `test/dispatch/launch-wait.test.ts:223` — S44: no pid and pane gone is never_started at once (the refused pane is observed as gone before startup) | covered |
| S47 | stop reason and CLI/MCP | `test/dispatch/resume-stop.test.ts:46` — S47: stop with a reason ends stopped and the reason shows in the report; `test/cli/cli.test.ts:48` — CLI dispatch/wait/status/costs/stop; `test/mcp/server.test.ts:87` — MCP dispatch/wait/costs/status | covered |
| S48 | runner enforces deadline/stop | `test/runner/run.test.ts:96` — S48/S43: elapsed deadline kills a TERM-trapping group; `:119` — stop_requested_at kills group | covered |
| S49 | spawn failure records exit | `test/runner/run.test.ts:145` — S49: a nonexistent binary records an exit_code and does not hang | covered |
| S50 | cwd/env/process group | `test/runner/run.test.ts:53` — S50: runs argv in cwd with exactly the attempt env, as group leader | covered |
| S51 | TERM trap group grace | `test/runner/run.test.ts:96` — elapsed deadline kills a TERM-trapping group within 1.5 s | covered |
| S52 | stop, Ctrl-C/HUP kills group | `test/runner/run.test.ts:119` — stop_requested_at kills the group; `:131` — SIGHUP kills group; `:148` — SIGINT kills worker group | covered |
| S53 | pane closes mid-run | `test/mux/cmux.test.ts:313` — S53: closePane kills runner group; `test/dispatch/launch-wait.test.ts:187` — S53 (none): runner gone mid-run reports pane closed | covered |
| S54 | runtime argv/access/grant mapping | `test/runtimes/claude.test.ts:15` — fresh write run: exact argv; `test/runtimes/codex.test.ts:14` — fresh write run: argv; `test/runtimes/opencode.test.ts:19` — fresh argv; `test/runtimes/codex.test.ts:39` — grants render as -c overrides, with escaping; `:51` — empty grants add nothing | covered |
| S55 | unknown runtime lookup | `test/runtimes/claude.test.ts:121` — runtimeFor throws on unknown | covered |
| S56 | exact worker env allowlist | `test/runtimes/env.test.ts:5` — worker env keeps allowlist and passthrough, drops agent-session vars; `:15` — every allowlisted name passes; `:23` — passthrough cannot override run id | covered |
| S57 | Claude parse success/session/tokens | `test/runtimes/claude.test.ts:84` — parse success; `:94` — parse resume keeps the session id | covered |
| S58 | Codex cached tokens/non-object lines | `test/runtimes/codex.test.ts:118` — parse success: input minus cached; `:155` — non-object JSON lines are skipped | covered |
| S59 | OpenCode steps and v2 export | `test/runtimes/opencode.test.ts:68` — S59: tokens summed across multi_step; `:89` — v2 success needs export; `:108` — exportTokens command and parseExport; `test/dispatch/launch-wait.test.ts:320` — v2 tokens from session export | covered |
| S60 | thinking/reasoning output tokens | `test/runtimes/claude.test.ts:84` — parse success; `test/runtimes/codex.test.ts:143` — reasoning tokens count as output; `test/runtimes/opencode.test.ts:68` — tokens summed across multi_step | covered |
| S61 | unavailable fixtures/runtime distinction | `test/runtimes/claude.test.ts:98` — parse model_unavailable; `test/runtimes/codex.test.ts:131` — parse model_unavailable; `test/runtimes/opencode.test.ts:74` — before/after step_start | covered |
| S62 | context exceeded patterns | `test/runtimes/claude.test.ts:104` — parse context_exceeded; `test/runtimes/codex.test.ts:137` — parse context_length_exceeded; `test/runtimes/opencode.test.ts:84` — context overflow | covered |
| S63 | truncated final line | `test/runtimes/claude.test.ts:109` — parse tolerates a truncated last line; `test/runtimes/codex.test.ts:148` — truncated last line tolerated; `test/runtimes/opencode.test.ts:97` — truncated last line tolerated | covered |
| S64 | live view formatting/failure isolation | `test/runtimes/view.test.ts:11` — toolLine; `:17` — cuts input to 140 chars; `:27` — usageLine separates thousands; `test/runner/view.test.ts:50` — view write errors do not change worker exit code | covered |
| S65 | fresh workers screen root pane | `test/mux/cmux.test.ts:44` — host creates workspace and workers screen | covered |
| S66 | pane reused after conclusion | `test/store/panes.test.ts:18` — pane claims reuse concluded runs and release registration | covered |
| S67 | four panes then workers-2 | `test/mux/cmux.test.ts:102` — a 5th pane rolls over to workers-2; `test/store/panes.test.ts:36` — four panes per screen | covered |
| S68 | earlier-session busy panes/drop stale | `test/store/panes.test.ts:80` — live unregistered earlier-session panes count toward capacity; `:36` — discard panes no longer live | covered |
| S69 | concurrent distinct claims | `test/store/panes.test.ts:54` — six concurrent processes reserve no more than four panes; `test/mux/cmux.test.ts:87` — concurrent hosts converge | covered |
| S70 | label failure releases pane | `test/mux/cmux.test.ts:208` — label renames surface; errors are swallowed; `test/store/panes.test.ts:142` — create failure removes reserved placeholder | covered |
| S71 | pane label format | `test/mux/cmux.test.ts:208` — label renames the surface; errors are swallowed | covered |
| S72 | alive false only not-found | `test/mux/cmux.test.ts:57` — alive true/false on surface; `:117` — transport unreachable throws MuxUnavailable | covered |
| S73 | cmux socket/env/key/exit/screen recovery | `test/mux/cmux.test.ts:218` — socket and environment scrubbed; `:173` — tombstoned key rotated; `test/mux/cmux-errors.test.ts:23` — exit 3 unavailable; `test/mux/cmux.test.ts:44` — workers screen created | covered |
| S74 | none mux uses setsid/store liveness | `test/mux/none.test.ts:29` — host starts runner in own session; `:46` — alive reflects store | covered |

## Follow-up

No remaining scenario gaps or source fixes were indicated by this pass. S46's
refusal case is represented by the pane-gone-before-startup path in S44; the
runner signal suite now exercises SIGINT in addition to SIGHUP and stop.
