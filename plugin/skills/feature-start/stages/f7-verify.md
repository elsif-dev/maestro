## Enter when

`maestro feature stage` says `verify`: all plan tasks have commits but signoff.md is incomplete.

## Dispatch

Dispatch `qa` in `mode: verify`; omit `tier`. Brief it with feature folder, approved PRD, architecture, UX, qa-plan and plan paths with commits, and `workflow.test_command`. QA runs checks and records QA verdicts with `maestro feature signoff <ref> --set S<n>=Pass --by qa` or Fail/Unverified as appropriate. For user-facing scenarios, run the QA plan's setup command first so services, seed data and accounts are ready. QA opens each URL with its specified login and confirms the described state. Record `maestro feature signoff <ref> --readiness Verified --by qa --note "<per-scenario reachability>"`, or `--readiness Unverified` with failures.

## Check

Run the project's `workflow.test_command`, `maestro feature check <ref>` and `maestro feature signoff <ref>`. Confirm readiness is Verified before opening sign-off. `signoff_open`, user verdicts, `feature stage`, the `/signoff` page and the `pr_merge` signoff gate refuse user sign-off until then.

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
