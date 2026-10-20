# Test scenarios carried over from Shin's dispatch suite

2026-10-16. Maestro spec 1's test checklist. Shin paths are under
`~/Code/shin`:

| Key | File |
|---|---|
| BB | `test/agents/dispatch_test.rb` (black box) |
| DI | `lib/shin/dev/test/lib/agents/dispatch_test.rb` |
| RT, RO, PR, CO, PA, RL, PO, CM | the `runtimes`, `routing`, `routing/price`, `costs`, `panes`, `role`, `poller`, `commands` tests in the same directory as DI |

Shin-only scenarios are left out: herdr workspace, metadata and
`HERDR_*`; single mode; billing setup; adopting agent files.

## A. Routing
1. A tier resolves to its runtime and model (BB:51).
2. A requested tier below the role's floor runs at the floor (BB:61, RO:58).
3. With no tier, the role's default runs (BB:189).
4. With no tier and no default, an error names `--tier` (BB:198).
5. The tier list order is the ladder.
6. A local override replaces one field of a team tier (BB:71, RO:90).
7. A local tier with `after:`/`before:` is inserted. Errors: an unknown
   anchor; an anchor on a tier the team file already has; a local tier
   with the same name replaces the team tier instead of duplicating it
   (RO:99-149).
8. Validation: an unknown tier in a floor or default; a default below its
   floor; prompt and prompt_file are mutually exclusive (both or neither is
   an error); an unknown access level; unknown keys (RO:198-214, RL:21-38).
9. An unknown role is refused before any pane is claimed (DI:374).

## B. Fallback before launch
10. An unreachable tier moves up one rung and sets `fell_back` (BB:82, RO:233).
11. A brief over 75% of the tier's context moves up with reason
    `context`; exactly 75% fits (BB:96, RO:222, RO:249).
12. An unreachable top tier is an error (RO:259). A reachable tier that
    fits does not fall back (RO:269).
13. The role prompt counts toward the context estimate when it is sent
    inline (DI:390).
14. `reachable`: a health URL is probed; with no health URL the binary must
    be on PATH; with both, both must pass. A health server that trickles
    its answer times out within 2 s (RO:125-187).
15. The report carries the settled tier, the requested tier and the reason (DI:317).
16. NEW: a tier that cannot provide the role's grants is skipped with
    reason `grants`.

## C. Fallback after launch
17. Model unavailable: try the tier's next model as a new attempt (BB:112, DI:358).
18. Model unavailable on the tier's last model: the next rung up, reason
    `model_unavailable` (BB:206, DI:400).
19. Model unavailable at the top of the ladder: an error (BB:218, DI:410).
20. Context exceeded mid-run: the first rung above that fits (DI:422).
21. A rerun skips unreachable rungs (DI:435).
22. If the controller dies between recording a rerun and starting it, the
    next wait reruns exactly once (DI:447).
23. The report's attempts list every attempt; each is logged once; waiting
    on the run id gives the final outcome (DI:493, BB:227).

## D. Report and store
24. The report has every key listed in the spec (DI:507, BB:477).
25. An attempt row records argv, cwd, exact env keys, tier, model, pane
    ref, launch time and deadline (DI:286).
26. A brief over 100 KB is passed by file (DI:381).
27. An unknown run id reports "unknown run" (DI:671).

## E. Costs
28. Price validation: shape, missing, unknown, non-numeric and negative
    values (PR:33-73).
29. Cost = Σ tokens × rate / 1e6, with missing kinds counted as 0;
    `cache_write_1h` falls back to `cache_write`; a malformed price gives
    an unknown cost, not a crash (PR:80-118).
30. A free tier costs 0, and other tiers are priced from their tier price (CO:20, CO:39).
31. The reference-tier comparison prices the same tokens at the reference
    rate; it is blank when the reference has no price (CO:61, CO:95, CO:244).
32. An unknown price or tier shows as "unknown" (CO:79, CO:228, CO:263, CO:385).
33. Filters: by `--tag`, by `--since` (CO:119, CO:145).
34. Failed attempts count toward tokens and cost (CO:177).
35. The table shows tokens and cost per tier and model (CO:203, BB:490).

## F. Detach and wait
36. Three detached runs, then a wait on all three, gives three reports in
    the order asked (BB:416).
37. `--for` runs out: the finished reports, `pending`, exit 3; the next
    wait finishes the rest (BB:428, DI:662).
38. A run past its timeout is killed and reported as an error (BB:398).
39. Waiting twice gives one conclusion; a late exit changes nothing; a
    stored but unlogged report is completed by the next wait (BB:461,
    DI:609-635).

## G. Resume
40. A resume keeps its tier, runtime and model, and skips floor, context
    and reachability checks (DI:338).
41. Resuming an unknown run is an error. Resumes are never rerun.
42. Each parser returns the same session id for its resume fixture
    (RT:144, RT:265, RT:367).

## H. Stop, deadline and never started
43. A detached run past its deadline is killed at wait time (BB:443).
44. No pid and the pane is gone: "never started" at once (DI:475).
45. No pid 60 s after launch: "never started" (DI:485, DI:675).
46. A pane that refuses the run: the attempt ends with that reason (DI:464).
47. `stop` records its reason (DI:560). NEW: the `stop` CLI and MCP tool.
48. The runner enforces its own deadline and stop request, so a controller
    that cannot signal still works (DI:542, DI:589).
49. A spawn failure still records an exit (DI:715).

## I. Process groups
50. The runner runs the argv in the recorded cwd, with the recorded env,
    in its own process group (DI:697, BB:323).
51. A worker that traps TERM dies with its group within the grace period
    (DI:520, DI:736).
52. A stop request kills the whole group (DI:747). Ctrl-C or HUP in the
    pane kills the whole group (DI:786).
53. A pane closed mid-run means the worker is killed and the run reported
    as an error (BB:378, DI:648).

## J. Building commands
54. One argv per runtime × fresh/resume × access level, checked against the
    spec's mapping. Grant rendering: Codex `-c sandbox_workspace_write.*`
    with quoting escaped (RT:211-246); empty grants add nothing.
55. Looking up an unknown runtime raises (RT:13).
56. NEW: the worker env is exactly the allowlist plus `env_passthrough`
    plus `MAESTRO_RUN_ID`.

## K. Parsing output (fixtures copied from Shin)
57. Claude success: model, session, result "ok", split tokens (RT:133, RT:165).
58. Codex: the cached count is subtracted from input (RT:255, RT:298).
    Non-object JSON lines are skipped (RT:312).
59. OpenCode: tokens summed across every step (RT:426). NEW: v2 fallback to
    `session export`.
60. Thinking and reasoning tokens count as output (RT:178, RT:286, RT:406).
61. Model-unavailable fixtures give `model_unavailable` for all three
    runtimes. On OpenCode, only an error before the first `step_start`
    counts (RT:151, RT:272, RT:374, RT:394).
62. Context-exceeded patterns for all three runtimes (RT:436-470).
63. A truncated last line is tolerated (RT:158, RT:279, RT:417).
64. Live view: tool calls and messages only, cut to 140 chars; the usage
    line separates thousands; a view that fails never affects the run
    (RT:478-565, DI:761-804).

## L. Panes and multiplexers
65. A fresh workers screen uses its root pane (BB:165, PA:111).
66. A pane is reused once its run has concluded, not before (PA:120-147).
67. Up to four panes per screen, then `workers-2` (BB:363, PA:159-213).
68. Panes from an earlier session count as busy; panes the multiplexer no
    longer lists are dropped (PA:178, PA:187).
69. Two claims at once get distinct panes (PA:228, BB:342).
70. A failed label still releases the pane (PA:242-268).
71. The pane is labelled `role@tier: label` (DI:301).
72. `alive` is false only on "not found"; other errors raise
    `Unavailable` (PA:289, PA:298).
73. NEW cmux: `--socket` is always passed and `CMUX_*` is scrubbed; a
    tombstoned key gets a new key; exit 3 means unavailable; a missing
    screen is recreated.
74. NEW none: hosts with setsid, and liveness comes from the store.

## Fixtures to copy

From `lib/shin/dev/test/fixtures/runtimes/`:

- `claude/`: `success`, `resume`, `model_unavailable`, `tool_calls`
  (about 33 KB each, with large lines; keep them as they are).
- `codex/`: `success`, `resume`, `model_unavailable`, `tool_calls`.
- `opencode/`: `success`, `resume`, `model_unavailable`, `multi_step`,
  `tool_calls`. These are v1-era; record new v2 fixtures as well.
