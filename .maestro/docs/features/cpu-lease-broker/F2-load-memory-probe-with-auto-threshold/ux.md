# Load/memory probe with auto threshold and config override
**Status:** Approved
**Feature:** F2 Load/memory probe with auto threshold and config override (#187)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Flows

### Automatic threshold and admission
A host-prefix dispatch calculates its effective threshold as `0.9 × cores` unless `MAESTRO_LEASE_CAPACITY` is set. A valid probe snapshot and the live granted lease widths are evaluated inside the admission transaction. If `max(load1, Σ reserved widths) + request width` is within the threshold and free memory covers the request RSS, the request is granted and the existing dispatch response stays unchanged. See [PRD F2](../../../prd/2026-11-07-cpu-lease-broker.md#f2-loadmemory-probe-with-auto-threshold).

If load, reserved width, or free memory denies admission, the run remains queued as `waiting_lease`. Detached dispatch returns the F1 object with `run_id`, `status`, and `lease_position`. `status <id>` shows the existing waiting fields; `wait <id> --for <seconds>` keeps the run under `pending`. A later poll reevaluates admission and promotes it when the CPU and memory checks pass. Queue, cancel, timeout, and terminal behavior stay as specified by F1.

### Operator override
Set `MAESTRO_LEASE_CAPACITY` to a positive integer in every Maestro process participating in the shared machine-wide broker, including dispatchers and waiters. The value replaces `0.9 × cores`; it does not turn off load or memory checks. If a request's width exceeds that effective threshold, it receives F1's existing `lease wider than capacity` rejection without entering the queue. There is no YAML setting and no new CLI field.

### Memory denial and recovery
When CPU headroom is sufficient but known free memory is below the request's estimated RSS, keep the run at `waiting_lease`. Existing `status` and `wait` surfaces communicate the queue state; they do not expose probe values. A later poll may promote the request after memory becomes sufficient. This experience covers the F3-provided RSS estimate; it does not invent memory-specific output.

### Unknown probe values
Unknown or failed load readings use `0` for the load term; reserved widths still constrain CPU admission. Unknown memory permits a positive-RSS request only when there are no other granted leases. A zero or negative RSS estimate passes the memory check defensively, while CPU admission still applies. Without a valid core count and without the override, the threshold is unknown: do not grant or reject by width; leave the request queued for a later poll. The operator sees F1's ordinary `waiting_lease` state in all these queued cases, with no new fields or error text.

### Explain load1 lag
Operator-facing wording: “`load1` is a one-minute average, so it trails starts and releases. A newly granted lease counts at its full width immediately through reserved width, even before `load1` rises. After release, residual CPU use can remain in `load1` for roughly a minute and may keep requests queued. Several near-simultaneous grants can also arrive before `load1` catches up; this is an accepted limitation.”

## Screens and states

- Immediate automatic grant and unchanged dispatch output (`mockups/dispatch-queued.html`): contrasts the existing immediate `{ "run_id": "run-b7" }` response with F1's unchanged queued response when a signal denies admission.
- Queued status and recovery (`mockups/status-waiting.html`): shows the exact F1 `waiting_lease` JSON and pending `wait` result used for CPU pressure, memory denial, and unknown values. Later promotion leaves the queued state through the existing flow.
- Override and too-wide rejection (`mockups/threshold-override.html`): shows per-process environment setup, replacement semantics, and the existing exact rejection reason.
- Load1 lag (`mockups/load-lag.html`): presents operator wording for the accepted lag and how reserved width and residual load interact.

## Accessibility

All CLI and MCP examples use readable plain text and JSON keys with explicit state names. No meaning depends on color, icons, or formatting. Keep `waiting_lease` visibly distinct from terminal outcomes and preserve F1's key names and output shape for screen-reader and scripted consumers. In operator-facing documentation, state that `MAESTRO_LEASE_CAPACITY` must be present in every participating Maestro process and that it replaces only the threshold. Explain unknown-probe outcomes and load1 lag in text; do not imply a queued request is failed or stuck.

## Open questions

- None for this slice. The UI exposes no probe readings or additional response fields; F6 owns the machine-wide load summary.
