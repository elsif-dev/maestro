export type RedactionOptions = { env: Record<string, string | undefined>; projectRoot: string; home: string };

/** Remove credentials before replacing paths, so nested values cannot escape redaction. */
export function redact(text: string, o: RedactionOptions): string {
  let out = text;
  for (const [name, value] of Object.entries(o.env).sort((a, b) => (b[1]?.length ?? 0) - (a[1]?.length ?? 0))) {
    if (/TOKEN|KEY|SECRET|PASS|AUTHORI[ZS]ATION|AUTH(?!OR)|COOKIE|CREDENTIAL|SESSION/i.test(name) && value && value.length >= 8 &&
      !/^(?:true|false|null|none|yes|no|on|off|\d+)$/i.test(value)) {
      out = out.replaceAll(value, `<redacted:${name}>`);
    }
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "<redacted>");
  out = out.replace(/^(Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-[A-Za-z0-9-]*(?:Token|Key)):[ \t]*[^\r\n]*/gim, "$1: <redacted>");
  const sensitive = String.raw`(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|authorisation|auth(?!or)|session|sig(?:nature)?|cookie|credential)`;
  const key = `[A-Za-z0-9_.-]*${sensitive}[A-Za-z0-9_.-]*`;
  for (const quote of ['"', "'"]) {
    const value = `${quote}(?:\\\\.|[^${quote}\\\\\\r\\n])*${quote}`;
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*)${value}`, "gi"), `$1${quote}<redacted>${quote}`);
    out = out.replace(new RegExp(`(^|[?&;\\s,{])(${key})(\\s*[:=]\\s*)${value}`, "gim"), `$1$2$3${quote}<redacted>${quote}`);
  }
  out = out.replace(new RegExp(`(^|[?&;\\s,{])(${key})(\\s*[:=]\\s*)([^\\s&;,}\\r\\n"']+)`, "gim"), "$1$2$3<redacted>");
  out = out.replace(/\b(?:gh[opusr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g, "<redacted>");
  out = out.replace(/\bBearer\s+(?!<redacted>)[A-Za-z0-9._~+/-]+/gi, "<redacted>");
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@");
  if (o.projectRoot) out = out.replaceAll(o.projectRoot, "<project>");
  if (o.home) out = out.replaceAll(o.home, "~");
  return out;
}
