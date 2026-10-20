import { MAESTRO_REPO } from "../version.ts";
import { SEVERITIES } from "../tracker/severity.ts";
import type { Severity } from "../tracker/tracker.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { redact, type RedactionOptions } from "./redact.ts";

export type BugReportInput = {
  title: string; summary: string; happened: string; repro: string; expected: string; actual: string;
  severity: Severity; severityReason: string; runs?: string[];
};

const emptyRedaction: RedactionOptions = { env: {}, projectRoot: "", home: "" };

function fence(s: string): string {
  const ticks = "`".repeat(Math.max(3, ...Array.from(s.matchAll(/`+/g), m => m[0].length + 1)));
  return `${ticks}\n${s}\n${ticks}`;
}

export function renderReport(input: BugReportInput, d: Diagnostics, redaction = emptyRedaction): string {
  const c = (s: string) => redact(s, redaction);
  const logs = d.runLogs.length ? `\n\n## Run log excerpt\n\n${d.runLogs.map(l => `${c(l.run)}\n${fence(c(l.tail))}`).join("\n\n")}` : "";
  const runtime = Object.entries(d.runtimes).map(([name, value]) => `- ${name}: ${c(value)}`).join("\n");
  const name = SEVERITIES.find(s => s.level === input.severity)?.name ?? "Unknown";
  return `## Summary\n\n${c(input.summary)}\n\n## What happened\n\n${fence(c(input.happened))}\n\n## Steps to reproduce\n\n${c(input.repro)}\n\n## Expected\n\n${c(input.expected)}\n\n## Actual\n\n${c(input.actual)}\n\n## Severity\n\nseverity:${input.severity} ${name} — ${c(input.severityReason)}\n\n## Environment\n\n- Maestro: ${c(d.maestro.version)} (${c(d.maestro.sha)})\n- Plugin: ${c(d.plugin.version)}\n- Node: ${c(d.node)}\n- OS: ${c(d.os)}\n- Multiplexer: ${c(d.multiplexer)}\n${runtime}${logs}\n\n_Filed with maestro:report-bug (Maestro ${c(d.maestro.version)})._`;
}

export function prefilledUrl(title: string, body: string, severity: Severity): string {
  const titleChars = Array.from(title);
  const shortTitle = titleChars.length > 200 ? titleChars.slice(0, 200).join("") + "…" : title;
  const build = (b: string) => `https://github.com/${MAESTRO_REPO}/issues/new?title=${encodeURIComponent(shortTitle)}&body=${encodeURIComponent(b)}&labels=${encodeURIComponent(`bug,severity:${severity}`)}`;
  if (build(body).length <= 7000) return build(body);
  const suffix = "\n\n_(truncated; full report attached by the reporter)_";
  let candidate = body.replace(/\n\n## Run log excerpt\n\n[\s\S]*?(?=\n\n_Filed with maestro:report-bug|$)/, "");
  if (build(candidate + suffix).length > 7000) {
    const chars = Array.from(candidate);
    let low = 0, high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (build(chars.slice(0, mid).join("") + suffix).length <= 7000) low = mid; else high = mid - 1;
    }
    candidate = chars.slice(0, low).join("");
  }
  return build(candidate + suffix);
}
