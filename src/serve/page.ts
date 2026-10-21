function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function page(title: string, content: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { max-width: 58rem; margin: 2rem auto; padding: 0 1rem; color: #222; background: #fff; }
a { color: #0645ad; } pre { overflow: auto; padding: 1rem; background: #f2f2f2; } table { border-collapse: collapse; } td, th { border: 1px solid #aaa; padding: .3rem .6rem; }
@media (prefers-color-scheme: dark) { body { color: #eee; background: #181818; } a { color: #8bbcff; } pre { background: #292929; } }
</style></head><body><main>${content}</main></body></html>`;
}

export { escapeHtml };
