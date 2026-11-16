import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('F9 S1 SGR styling and stripping', async () => {
  const { renderAnsi } = await import('../../src/serve/ansi.ts');
  assert.equal(renderAnsi('\x1b[1m\x1b[31merror & full\x1b[0m plain').textHtml, '<span class="ansi-bold ansi-fg-31">error &amp; full</span> plain');
  assert.equal(renderAnsi('\x1b[39mplain').textHtml, '<span class="ansi-fg-39">plain</span>');
  assert.equal(renderAnsi('plain').textHtml, 'plain');
  assert.equal(renderAnsi('\x1b[31mred\x1b[mplain').textHtml, '<span class="ansi-fg-31">red</span>plain');
  assert.equal(renderAnsi('\x1b[0;31mred').textHtml, '<span class="ansi-fg-31">red</span>');
  assert.equal(renderAnsi('\x1b[31;0mplain').textHtml, 'plain');
  assert.equal(renderAnsi('\x1b[1;31mred\x1b[38:5:196mstill').textHtml, '<span class="ansi-bold ansi-fg-31">red</span><span class="ansi-bold ansi-fg-31">still</span>');
  assert.equal(renderAnsi('\x1b[1;31mx\x1b[38:2::1:2:3my').textHtml, '<span class="ansi-bold ansi-fg-31">x</span><span class="ansi-bold ansi-fg-31">y</span>');
  for (const code of [30, 31, 32, 33, 34, 35, 36, 37, 39, 90, 91, 92, 93, 94, 95, 96, 97]) {
    assert.equal(renderAnsi(`\x1b[${code}mx`).textHtml, `<span class="ansi-fg-${code}">x</span>`, `foreground ${code}`);
  }
  for (const code of [40, 41, 42, 43, 44, 45, 46, 47, 49, 100, 101, 102, 103, 104, 105, 106, 107]) {
    assert.equal(renderAnsi(`\x1b[${code}mx`).textHtml, `<span class="ansi-bg-${code}">x</span>`, `background ${code}`);
  }
  assert.equal(renderAnsi('\x1b[5mx').textHtml, 'x');
  for (const sgr of ['38;5;1', '38;5;31', '38;2;1;31;32', '38;4;31', '38;31', '38:5:196']) {
    assert.equal(renderAnsi(`\x1b[${sgr}mx`).textHtml, 'x', sgr);
  }
  for (const sgr of ['48;5;1', '48;2;1;31;32', '48;4;31']) assert.equal(renderAnsi(`\x1b[${sgr}mx`).textHtml, 'x', sgr);
  assert.equal(renderAnsi('\x1b[38;2;1;2;3;31mx').textHtml, '<span class="ansi-fg-31">x</span>');
  assert.equal(renderAnsi('\x1b[38;5;196;1mx').textHtml, '<span class="ansi-bold">x</span>');
});

test('F9 S2 HTML escaping of visible text', async () => {
  const { renderAnsi } = await import('../../src/serve/ansi.ts');
  const html = renderAnsi('\x1b[1;31m& < > " \' </pre></body><script alert="x">\x1b[0m').textHtml;
  for (const entity of ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;']) assert.ok(html.includes(entity), entity);
  for (const injected of ['</pre>', '</body>', '<script']) assert.ok(!html.includes(injected), injected);
  const valid = /^<span class="(?:ansi-bold|ansi-fg-(?:3[0-7]|39|9[0-7])|ansi-bg-(?:4[0-7]|49|10[0-7]))(?: (?:ansi-bold|ansi-fg-(?:3[0-7]|39|9[0-7])|ansi-bg-(?:4[0-7]|49|10[0-7])))*">$|^<\/span>$/;
  for (const tag of html.match(/<[^>]+>/g) ?? []) assert.match(tag, valid);
});

test('F9 S3 CSI OSC and control stripping', async () => {
  const { renderAnsi } = await import('../../src/serve/ansi.ts');
  assert.equal(renderAnsi('a\x1b[2;3Hb').textHtml, 'ab');
  assert.equal(renderAnsi('\x9b31mred').textHtml, '<span class="ansi-fg-31">red</span>');
  assert.equal(renderAnsi('a\x1b]8;;http://example\x07label\x1b]8;;\x07b').textHtml, 'alabelb');
  assert.equal(renderAnsi('a\x9d0;title\x07b').textHtml, 'ab');
  assert.equal(renderAnsi('a\x1b]0;title\x1b\\b').textHtml, 'ab');
  assert.equal(renderAnsi('a\x1b]0;title\x9cb').textHtml, 'ab');
  assert.equal(renderAnsi('a\x1b]0;title\nnext').textHtml, 'a\nnext');
  assert.equal(renderAnsi('a\x1b]0;title').textHtml, 'a');
  assert.equal(renderAnsi('a\x1b[31').textHtml, 'a');
  assert.equal(renderAnsi('a\x1b[31\nnext').textHtml, 'a\nnext');
  assert.equal(renderAnsi('a\x1b[31\x1b[32mgreen').textHtml, 'a<span class="ansi-fg-32">green</span>');
  assert.equal(renderAnsi('a\x80b').textHtml, 'ab');
});

test('F9 S4 source lines CRLF cap and notice', async () => {
  const { renderAnsi, terminalPage } = await import('../../src/serve/ansi.ts');
  for (const [source, html] of [['', ''], ['\n', '\n'], ['a\n\n', 'a\n\n'], ['a\nb', 'a\nb'], ['a\rb', 'ab'], ['a\r\nb\r\n', 'a\nb\n']] as const) {
    assert.deepEqual(renderAnsi(source), { textHtml: html, truncated: false }, JSON.stringify(source));
  }
  assert.deepEqual(renderAnsi('a\n'), { textHtml: 'a\n', truncated: false });
  const kept = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
  assert.deepEqual(renderAnsi(kept), { textHtml: kept, truncated: false });
  const over = kept + 'line-501\n';
  assert.deepEqual(renderAnsi(over), { textHtml: kept, truncated: true });
  assert.equal(renderAnsi(kept + '\x1b[0m').truncated, true);
  const styled = Array.from({ length: 498 }, () => 'x\n').join('') + '\x1b[31mline-499\nline-500\nline-501\n';
  const styledHtml = renderAnsi(styled).textHtml;
  assert.match(styledHtml, /<span class="ansi-fg-31">[^<]*line-500/);
  assert.doesNotMatch(styledHtml, /line-501/);
  const page = terminalPage('t', over);
  assert.match(page, /<p class="terminal-truncated" role="status">Showing the first 500 lines\. The rest was truncated\.<\/p>\s*<pre class="terminal" tabindex="0">/);
  assert.doesNotMatch(terminalPage('t', kept), /role="status"/);
  const whitespace = terminalPage('t', '   \n  \n');
  assert.match(whitespace, /<pre class="terminal" tabindex="0">   \n  \n<\/pre>/);
  assert.doesNotMatch(whitespace, /role="status"|no output/i);
});

test('F9 S5 plain empty and error transcripts', async () => {
  const { terminalPage } = await import('../../src/serve/ansi.ts');
  const empty = terminalPage('empty', '');
  assert.match(empty, /<pre class="terminal" tabindex="0"><\/pre>/);
  assert.doesNotMatch(empty, /role="status"|no output/i);
  assert.doesNotMatch(empty, /<span class="ansi-/);
  const plain = terminalPage('plain', 'error: disk full <missing>');
  assert.match(plain, /<pre class="terminal" tabindex="0">error: disk full &lt;missing&gt;<\/pre>/);
  assert.doesNotMatch(plain, /<span class="ansi-/);
  const colour = terminalPage('colour', '\x1b[1;31merror: disk full <missing>\x1b[0m');
  assert.match(colour, /<span class="ansi-bold ansi-fg-31">error: disk full &lt;missing&gt;<\/span>/);
});

test('F9 S6 palette contrast and generated CSS', async () => {
  const { ANSI_PALETTE, terminalPage } = await import('../../src/serve/ansi.ts');
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, b] = channels.map((s) => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const page = terminalPage('t', 'x');
  const fgCodes = [30, 31, 32, 33, 34, 35, 36, 37, 39, 90, 91, 92, 93, 94, 95, 96, 97].map(String);
  const bgCodes = [40, 41, 42, 43, 44, 45, 46, 47, 49, 100, 101, 102, 103, 104, 105, 106, 107].map(String);
  for (const [name, scheme] of Object.entries(ANSI_PALETTE)) {
    assert.deepEqual(Object.keys(scheme.fg).sort(), fgCodes.sort(), `${name} foreground codes`);
    assert.deepEqual(Object.keys(scheme.bg).sort(), bgCodes.sort(), `${name} background codes`);
    for (const [code, hex] of Object.entries(scheme.fg)) assert.ok(contrast(hex, scheme.panelBg) >= 4.5, `${name} fg ${code}`);
    for (const [code, hex] of Object.entries(scheme.bg)) assert.ok(contrast(scheme.panelFg, hex) >= 4.5, `${name} bg ${code}`);
    assert.ok(contrast(scheme.noticeFg, scheme.noticeBg) >= 4.5, `${name} notice`);
    for (const hex of [scheme.panelFg, scheme.panelBg, scheme.noticeFg, scheme.noticeBg, ...Object.values(scheme.fg), ...Object.values(scheme.bg)]) assert.ok(page.includes(hex), `${name} ${hex}`);
  }
  const style = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1] ?? '').find((css) => css.includes('.ansi-bold')) ?? '';
  const rule = (css: string, selector: string) => css.match(new RegExp(`\\.${selector}\\s*\\{([^}]+)\\}`))?.[1] ?? '';
  const darkAt = style.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkAt > 0);
  const light = style.slice(0, darkAt), dark = style.slice(darkAt);
  const terminal = rule(light, 'terminal');
  assert.match(terminal, /color\s*:\s*#24292f/);
  assert.match(terminal, /background(?:-color)?\s*:\s*#f6f8fa/);
  assert.match(terminal, /font-family\s*:[^;]*ui-monospace,\s*monospace/);
  assert.match(terminal, /white-space\s*:\s*pre/);
  assert.match(terminal, /overflow\s*:\s*auto/);
  assert.match(rule(light, 'ansi-bold'), /font-weight\s*:\s*700/);
  for (const [css, scheme] of [[light, ANSI_PALETTE.light], [dark, ANSI_PALETTE.dark]] as const) {
    assert.match(rule(css, 'terminal'), new RegExp(scheme.panelFg));
    assert.match(rule(css, 'terminal'), new RegExp(scheme.panelBg));
    assert.match(rule(css, 'terminal-truncated'), new RegExp(scheme.noticeFg));
    assert.match(rule(css, 'terminal-truncated'), new RegExp(scheme.noticeBg));
    assert.match(rule(css, 'ansi-fg-31'), new RegExp(`(?:^|;)\\s*color\\s*:\\s*${scheme.fg[31]}`));
    assert.doesNotMatch(rule(css, 'ansi-fg-31'), /background-color\s*:/);
    assert.match(rule(css, 'ansi-bg-41'), new RegExp(`background-color\\s*:\\s*${scheme.bg[41]}`));
    assert.doesNotMatch(rule(css, 'ansi-bg-41'), /(?:^|;)\s*color\s*:/);
  }
  for (const hex of [ANSI_PALETTE.dark.panelFg, ANSI_PALETTE.dark.panelBg, ANSI_PALETTE.dark.noticeFg, ANSI_PALETTE.dark.noticeBg, ANSI_PALETTE.dark.fg[31], ANSI_PALETTE.dark.bg[41]]) assert.ok(!light.includes(hex), `dark ${hex} outside media`);
  assert.ok(style.includes('.terminal:focus { outline: 3px solid #0969da; outline-offset: 2px; }'));
  assert.ok(!page.includes('outline: none'));
});

test('F9 S12 no new runtime dependency', () => {
  const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), ['@modelcontextprotocol/server', 'yaml', 'zod']);
});

test('F9 S13 committed sign-off frame fixtures', () => {
  const mockups = new URL('../../.maestro/docs/features/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/mockups/', import.meta.url);
  const read = (file: string) => readFileSync(new URL(file, mockups), 'utf8');
  const colour = read('colour.ansi');
  assert.match(colour, /(?:\x1b\[1m\x1b\[31m|\x1b\[1;31m)[^\r\n]*error: disk full/);
  assert.match(colour, /\x1b\[0m/);
  assert.match(colour, /\x1b\]/);
  assert.ok(colour.includes('\r\n'));
  assert.ok(colour.split('\r\n').some((line) => line.length > 80));
  const plain = read('plain.txt');
  assert.ok(plain.includes('error: disk full'));
  assert.ok(plain.includes('<missing>'));
  assert.ok(!plain.includes('\x1b'));
  const long = read('long.ansi');
  assert.ok(long.endsWith('\n'));
  const lines = long.split('\n');
  assert.equal(lines.length, 502);
  assert.equal(lines.at(-1), '');
  assert.equal(lines[0], 'error: truncated-head');
  assert.equal(lines[500], 'error: past-cap');
  assert.ok(lines.slice(0, 500).some((line) => line.length > 80));
  assert.equal(readFileSync(new URL('empty.ansi', mockups)).byteLength, 0);
});
