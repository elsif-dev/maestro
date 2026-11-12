# Claude Code bypass hook and doc updates
**Status:** Approved
**Feature:** F10 Claude Code bypass hook and doc updates (#195)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527

## Flows

1. **Deny an uncovered heavy command.** A Claude Code worker or controller issues a Bash call matching a configured heavy command. With default `workflow.lease_hook: deny`, PreToolUse returns the deny JSON and names `lease_acquire`, `lease_poll`, and `lease_release`. Claude does not run that Bash call. The agent acquires the exact command, polls queued work until granted, runs once, and releases immediately after it ends. Example: `cd x && npm run test:quiet` is covered as a configured command segment. See PRD F10 and architecture section “Deny with the F5 tool names”.
2. **Pass a held lease.** After an agent acquires and polls until `granted`, it invokes the command once and releases afterward. The hook sees the live explicit grant for the same checkout and command, records `passed`, and emits no hook output; Claude's original permission flow runs the unchanged Bash command. A queued, dead, prefix, or mismatched lease is not a pass.
3. **Grant strategy admits and wraps.** With `workflow.lease_hook: grant`, an uncovered match is rewritten to `node bin lease exec [--tool-use-id …] -- '<original command>'`. Claude runs the rewritten line. The wrapper requests immediate admission, runs the original shell string, and releases on exit. The displayed rewritten line is an implementation detail an agent may see in the transcript.
4. **Grant strategy refuses immediately.** The wrapper does not queue or wait. If it cannot admit, it writes the architecture's stderr line and exits 75 without starting the child. Reasons: `at capacity`, `lease threshold unknown`, `lease wider than capacity`, and `lease database unavailable`. The agent can use the F5 acquire/poll/release sequence instead; it must not invoke the wrapper expecting it to wait.
5. **Non-matching commands proceed untouched.** `npm test` is not this repository's configured `npm run test:quiet`, and `npm run test:quiet -- --grep x` has an extra argument. Both continue through Claude's normal Bash flow unchanged and are not counted. Matching is exact shell words within one parsed segment; redirections, wrappers such as `time`, `bash -c`, command substitutions, and other documented parser limits can also fall outside observation.
6. **F9 reads honest runtime coverage.** `readBypassCoverage` reports Claude as observed with all four outcome counts, including zeroes. Codex, OpenCode, and Grok are `unobserved` with `counts: null`. This is data for F9 and setup documentation, not a new status or wrapup screen in F10.
8. **Backgrounded match is denied under grant.** A configured command segment ending with shell `&` still matches, but the grant hook does not rewrite it. Unless a held lease already covers the command, Claude receives a denial explaining that the wrapper would release before the background process finishes; acquire via `lease_acquire`, poll with `lease_poll` until granted, then run in the foreground once and `lease_release`. The call records `denied`, not `refused`. See `mockups/deny.html`.
7. **Maintainers update agent and operator guidance.** The reviewer role and F7 verify stage direct agents to the acquire/hook path for the configured test command, while keeping `feature check` and `feature signoff` direct. `docs/setup.md` explains the setting, hook scope, match limits, fail-open behavior, and coverage gap. The wording mockup proposes text only.

## Screens and states

- Denial transcript and recovery instruction (`mockups/deny.html`).
- Held lease pass, silent hook, unchanged command, and release (`mockups/held-lease-pass.html`).
- Grant strategy rewrite, command execution, and automatic release (`mockups/grant-admitted.html`).
- Immediate refusal with all four reasons, exit code, and recovery (`mockups/grant-refused.html`).
- Non-matching commands continuing unchanged with limits (`mockups/non-matching.html`).
- `readBypassCoverage` shape for F9, with observed zeroes and unobserved null counts (`mockups/coverage-readout.html`).
- Proposed reviewer.md and f7-verify.md text plus docs/setup.md subsection outline (`mockups/docs-wording.html`).
- Hook failure and recovery (`mockups/fail-open.html`): on config/snapshot failure or timeout, the hook exits silently and Claude uses its normal permission flow; a missing lease database counts as no grant, so configured strategy applies. In grant mode, wrapper refusal remains an explicit failure with exit 75.

## Accessibility

Mockups use semantic headings and sections, readable system light and dark themes, and monospace `pre` transcript blocks with horizontal overflow for long commands. State and next action are stated in text and JSON, never conveyed by color alone. Long rewritten shell commands remain selectable text. Recovery steps name the exact MCP tools and order. The coverage example distinguishes numeric zero from `null` using labels and values.

## Open questions and recommendations

- **Assumption:** Claude Code displays the hook's rewritten `updatedInput.command` in a way that makes the wrapper line visible in the transcript. The mockup shows that line as requested; architecture notes this visibility is not verified against a live sandbox.
- **Assumption:** In grant mode, F5 explicit acquire/poll/release remains available as the recovery path when immediate wrapper admission refuses, as specified by architecture.
- **Accepted:** The wrapper refusal stderr is `CPU lease was not granted immediately (<reason>). Nothing was queued. Call lease_acquire, then lease_poll until granted, run the command once, and lease_release. maestro lease exec does not wait.` Architecture is the source of that line.
