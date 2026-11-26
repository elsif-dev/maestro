## Enter when

`maestro feature stage` says `verify`: all plan tasks have commits but signoff.md is incomplete.

## Dispatch

Dispatch `qa` in `mode: verify`; omit `tier`. Brief it with feature folder, approved PRD, architecture, UX, qa-plan and plan paths with commits, and `workflow.test_command`. QA runs checks in its sandbox and records verdicts and readiness through its host-side worker tools, since the sandbox cannot write the main checkout's `.maestro/runs`, reach host loopback or use `gh`: `serve` starts or reuses the shared serve host, and `feature_signoff {ref, set: {S<n>: Pass|Fail|Unverified}}` records QA verdicts. For user-facing scenarios, QA readies services, seed data and accounts first: it calls `serve` when the setup command is `maestro serve` and runs other setup steps in its sandbox. If setup needs host access the sandbox denies, run it on the host before dispatching and say so in the brief. QA then records `feature_signoff {ref, readiness: "Verified", note: "<per-scenario reachability>"}`, which probes every loopback scenario URL from the host and refuses Verified on a failure, or `readiness: "Unverified"` with what failed. The `qa` role needs `grants: {signoff: true}` for these tools; without it QA falls back to `maestro serve` and `maestro feature signoff ... --by qa`.

## Check

Run workflow.test_command through the configured lease path: use lease_acquire / lease_poll until granted, then run once and lease_release, or issue the Claude Bash call in the foreground and follow its deny/grant hook behavior. A Bash command ending in & is denied under both strategies unless a held lease already covers it. Run maestro feature check and maestro feature signoff directly; they are not configured heavy commands. Confirm readiness is Verified before opening sign-off. `signoff_open`, user verdicts, `feature stage`, the `/signoff` page and the `pr_merge` signoff gate refuse user sign-off until then.

## Gate

Call `open_page` with `ref: <ref>, kind: 'signoff'` (or `maestro open --ref <ref> --kind signoff` if MCP is unavailable) and print the returned URL in the message.
When a user-facing scenario's sign-off readiness entry names an `app_service`/`app_port` target instead of a plain URL, first open it with `open_page` (`app_service: <service>`, `app_slug: signoff-<issue>`) (or `maestro open --app-service <service> --app-slug signoff-<issue>` if MCP is unavailable) — `<issue>` is the numeric issue id from `<ref>` (e.g. `T66`/`#66` → `signoff-66`), since the proxy slug must be kebab-case and at most five words.
Call `ux_annotations` for that slug.
Address every pending annotation with `ux_address` before continuing.
Only after readiness is Verified, run the maestro:signoff skill for every user-facing scenario, giving the user the printed sign-off link.

## On changes

Any readiness failure, Broken user verdict or Fail QA verdict creates specific fix tasks in plan.md through a planning role, then returns to `stages/f6-build.md`. Re-approve the changed plan and re-run verification. Do not mark an unverified scenario Pass.

## Exit

No `maestro feature approve <folder>/signoff.md` command applies. After all automated QA verdicts are Pass and required user verdicts Works, re-run `maestro feature stage` and continue to `stages/f8-finish.md`.
