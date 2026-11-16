import { escapeHtml } from './markdown.ts';
import { page } from './page.ts';

type FgCode = 30 | 31 | 32 | 33 | 34 | 35 | 36 | 37 | 39 | 90 | 91 | 92 | 93 | 94 | 95 | 96 | 97;
type BgCode = 40 | 41 | 42 | 43 | 44 | 45 | 46 | 47 | 49 | 100 | 101 | 102 | 103 | 104 | 105 | 106 | 107;
type AnsiScheme = {
  panelFg: string; panelBg: string; noticeFg: string; noticeBg: string;
  fg: Record<FgCode, string>; bg: Record<BgCode, string>;
};
type AnsiPanel = { textHtml: string; truncated: boolean };

export const ANSI_PALETTE: { light: AnsiScheme; dark: AnsiScheme } = {
  light: {
    panelFg: '#24292f', panelBg: '#f6f8fa', noticeFg: '#222222', noticeBg: '#ffffff',
    fg: { 30: '#24292f', 31: '#cf222e', 32: '#116329', 33: '#9a6700', 34: '#0969da', 35: '#8250df', 36: '#1b7c83', 37: '#57606a', 39: '#24292f', 90: '#57606a', 91: '#a40e26', 92: '#1a7f37', 93: '#633c01', 94: '#006ce3', 95: '#8648f7', 96: '#297a8f', 97: '#24292f' },
    bg: { 40: '#d8dee6', 41: '#f8d0d4', 42: '#b7ebc9', 43: '#f5dd9a', 44: '#c5ddf8', 45: '#e4d4f8', 46: '#b5e8ee', 47: '#f4f6f8', 49: '#f6f8fa', 100: '#c5ced6', 101: '#f7b5b0', 102: '#8fe0a8', 103: '#f0cc70', 104: '#a9cff6', 105: '#d7bdf5', 106: '#8fdde4', 107: '#ffffff' }
  },
  dark: {
    panelFg: '#e6edf3', panelBg: '#0d1117', noticeFg: '#eeeeee', noticeBg: '#181818',
    fg: { 30: '#75808b', 31: '#ff7b72', 32: '#3fb950', 33: '#d29922', 34: '#58a6ff', 35: '#bc8cff', 36: '#39c5cf', 37: '#b1bac4', 39: '#e6edf3', 90: '#8b949e', 91: '#ffa198', 92: '#56d364', 93: '#e3b341', 94: '#79c0ff', 95: '#d2a8ff', 96: '#56d4dd', 97: '#ffffff' },
    bg: { 40: '#2d333b', 41: '#8f1d24', 42: '#0f6b32', 43: '#6b4a08', 44: '#0d4a94', 45: '#6a2ea8', 46: '#0e6670', 47: '#4d5560', 49: '#0d1117', 100: '#3d444d', 101: '#a32028', 102: '#0e6230', 103: '#7d5a0a', 104: '#1058ad', 105: '#7c3cc0', 106: '#0c5c66', 107: '#646a72' }
  }
};

type Style = { bold: boolean; fg?: FgCode; bg?: BgCode };
const styleClasses = (style: Style): string[] => [
  ...(style.bold ? ['ansi-bold'] : []),
  ...(style.fg === undefined ? [] : [`ansi-fg-${style.fg}`]),
  ...(style.bg === undefined ? [] : [`ansi-bg-${style.bg}`])
];

function applySgr(raw: string, style: Style): void {
  const params: (number | undefined)[] = raw.split(';').map((part) => part === '' ? 0 : /^\d+$/.test(part) ? Number(part) : undefined);
  for (let i = 0; i < params.length; i++) {
    const code = params[i];
    if (code === undefined) continue;
    if (code === 0) { style.bold = false; delete style.fg; delete style.bg; }
    else if (code === 1) style.bold = true;
    else if ([30,31,32,33,34,35,36,37,39,90,91,92,93,94,95,96,97].includes(code)) style.fg = code as FgCode;
    else if ([40,41,42,43,44,45,46,47,49,100,101,102,103,104,105,106,107].includes(code)) style.bg = code as BgCode;
    else if (code === 38 || code === 48) {
      const mode = params[++i];
      if (mode === 5) i = Math.min(i + 1, params.length - 1);
      else if (mode === 2) i = Math.min(i + 3, params.length - 1);
      else i = params.length;
    }
  }
}

function tokenize(source: string): string {
  const style: Style = { bold: false };
  let html = '', text = '';
  const flush = () => {
    if (!text) return;
    const classes = styleClasses(style);
    const escaped = escapeHtml(text);
    html += classes.length ? `<span class="${classes.join(' ')}">${escaped}</span>` : escaped;
    text = '';
  };
  const n = source.length;
  for (let i = 0; i < n;) {
    const c = source.charCodeAt(i);
    if (c === 0x1b || c === 0x9b || c === 0x9d) {
      flush();
      const osc = c === 0x9d || c === 0x1b && source[i + 1] === ']';
      const csi = c === 0x9b || c === 0x1b && source[i + 1] === '[';
      let start = i + (c === 0x1b ? 2 : 1);
      if (osc) {
        i = start;
        while (i < n && source[i] !== '\n' && source[i] !== '\x07' && source[i] !== '\x9c' && !(source[i] === '\x1b' && source[i + 1] === '\\')) i++;
        if (source[i] === '\x07' || source[i] === '\x9c') i++;
        else if (source[i] === '\x1b' && source[i + 1] === '\\') i += 2;
        continue;
      }
      if (csi) {
        if (c === 0x1b && source[i + 1] !== '[') { i++; continue; }
        let j = start;
        while (j < n && /[\x30-\x3f]/.test(source[j] ?? '')) j++;
        const parameterEnd = j;
        while (j < n && /[\x20-\x2f]/.test(source[j] ?? '')) j++;
        if (j < n && /[\x40-\x7e]/.test(source[j] ?? '')) {
          if (source[j] === 'm' && j === parameterEnd) applySgr(source.slice(start, parameterEnd), style);
          i = j + 1;
        } else {
          i = j;
        }
        continue;
      }
      // Other ESC sequences: consume their introducer, intermediates, and final when available.
      i++;
      while (i < n && /[\x20-\x2f]/.test(source[i] ?? '')) i++;
      if (i < n && /[\x30-\x7e]/.test(source[i] ?? '')) i++;
      continue;
    }
    if (c === 0x0a || c === 0x09) { text += source[i]; i++; continue; }
    if (c < 0x20 || c >= 0x7f && c <= 0x9f) { i++; continue; }
    text += source[i]; i++;
  }
  flush();
  return html;
}

export function renderAnsi(source: string): AnsiPanel {
  const normalized = source.replaceAll('\r\n', '\n');
  const count = normalized === '' ? 0 : normalized.endsWith('\n') ? normalized.split('\n').length - 1 : normalized.split('\n').length;
  const truncated = count > 500;
  const kept = truncated ? normalized.split('\n').slice(0, 500).join('\n') + '\n' : normalized;
  return { textHtml: tokenize(kept), truncated };
}

function schemeCss(scheme: AnsiScheme): string {
  return `.terminal { color: ${scheme.panelFg}; background: ${scheme.panelBg}; font-family: ui-monospace, monospace; white-space: pre; overflow: auto; }\n` +
    Object.entries(scheme.fg).map(([code, color]) => `.ansi-fg-${code} { color: ${color}; }`).join('\n') + '\n' +
    Object.entries(scheme.bg).map(([code, color]) => `.ansi-bg-${code} { background-color: ${color}; }`).join('\n') + '\n' +
    `.terminal-truncated { color: ${scheme.noticeFg}; background: ${scheme.noticeBg}; }`;
}

export function terminalPage(title: string, source: string): string {
  const rendered = renderAnsi(source);
  const notice = rendered.truncated ? '<p class="terminal-truncated" role="status">Showing the first 500 lines. The rest was truncated.</p>' : '';
  const content = `<style>${schemeCss(ANSI_PALETTE.light)}\n.ansi-bold { font-weight: 700; }\n.terminal:focus { outline: 3px solid #0969da; outline-offset: 2px; }\n@media (prefers-color-scheme: dark) {\n${schemeCss(ANSI_PALETTE.dark)}\n}</style>${notice}<pre class="terminal" tabindex="0">${rendered.textHtml}</pre>`;
  return page(title, content);
}
