import { splitCells } from '../feature/doc.ts';

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export type MarkdownOpts = { resolveLink?: (href: string) => string | null };

function inline(src: string, opts?: MarkdownOpts): string {
  const escaped = escapeHtml(src);
  const protectedCode: string[] = [];
  let result = escaped.replace(/`([^`]+)`/g, (_match, code: string) => {
    const index = protectedCode.push(`<code>${code}</code>`) - 1;
    return `\u0000${index}\u0000`;
  });
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, url: string) => {
    const target = url.trim();
    if (!target || /["'<>\s]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target) && !/^https?:\/\//i.test(target)) return label;
    if (opts?.resolveLink && !target.startsWith('/') && !target.startsWith('#') && !/^https?:\/\//i.test(target)) {
      const rewritten = opts.resolveLink(target);
      return rewritten === null ? label : `<a href="${rewritten}">${label}</a>`;
    }
    return `<a href="${target}">${label}</a>`;
  });
  result = result.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return result.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => protectedCode[Number(index)] ?? '');
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(line);
}

export function renderMarkdown(src: string, opts?: MarkdownOpts): string {
  if (Buffer.byteLength(src, 'utf8') > 2 * 1024 * 1024) throw new RangeError('Markdown document exceeds 2 MiB');
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^\s*```\s*([\w-]*)\s*$/);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? '')) code.push(lines[i++] ?? '');
      if (i < lines.length) i++;
      const body = `${escapeHtml(code.join('\n'))}${code.length ? '\n' : ''}`;
      output.push(fence[1] === 'mermaid' ? `<pre class="mermaid">${body}</pre>` : `<pre><code${fence[1] ? ` class="lang-${escapeHtml(fence[1])}"` : ''}>${body}</code></pre>`);
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const text = heading[2] ?? '';
      const slug = text.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
      output.push(`<h${heading[1]?.length} id="${escapeHtml(slug)}">${inline(text, opts)}</h${heading[1]?.length}>`);
      i++; continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) { output.push('<hr>'); i++; continue; }
    if (i + 1 < lines.length && line.includes('|') && isTableSeparator(lines[i + 1] ?? '')) {
      const heads = splitCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) rows.push(splitCells(lines[i++] ?? ''));
      output.push(`<table><thead><tr>${heads.map((cell) => `<th>${inline(cell, opts)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell, opts)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    const list = line.match(/^(\s*)([-*]|\d+\.)\s+(.+)$/);
    if (list) {
      const ordered = (list[2] ?? '').endsWith('.');
      const tag = ordered ? 'ol' : 'ul';
      const indent = (list[1] ?? '').length;
      const items: string[] = [];
      while (i < lines.length) {
        const item = (lines[i] ?? '').match(/^(\s*)([-*]|\d+\.)\s+(.+)$/);
        if (!item || (item[1] ?? '').length < indent || (item[1] ?? '').length > indent + 2 || (item[2] ?? '').endsWith('.') !== ordered) break;
        const content = inline(item[3] ?? '', opts);
        i++;
        const children: string[] = [];
        let childTag: string | undefined;
        let childItems: string[] = [];
        let childIndent: number | undefined;
        const flushChildren = () => {
          if (childTag && childItems.length) children.push(`<${childTag}>${childItems.join('')}</${childTag}>`);
          childTag = undefined;
          childItems = [];
          childIndent = undefined;
        };
        while (i < lines.length) {
          const child = (lines[i] ?? '').match(/^(\s*)([-*]|\d+\.)\s+(.+)$/);
          if (!child || (child[1] ?? '').length <= (item[1] ?? '').length) break;
          const nextIndent = (child[1] ?? '').length;
          const nextTag = (child[2] ?? '').endsWith('.') ? 'ol' : 'ul';
          if (childIndent !== undefined && nextIndent > childIndent) {
            const continuation = inline(child[3] ?? '', opts);
            childItems[childItems.length - 1] = (childItems[childItems.length - 1] ?? '').replace('</li>', ` ${continuation}</li>`);
            i++;
            continue;
          }
          if (childIndent !== undefined && nextIndent !== childIndent) break;
          if (childTag !== nextTag) flushChildren();
          childIndent = nextIndent;
          childTag = nextTag;
          childItems.push(`<li>${inline(child[3] ?? '', opts)}</li>`);
          i++;
        }
        flushChildren();
        items.push(`<li>${content}${children.join('')}</li>`);
      }
      output.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }
    const paragraph = [line.trim()];
    i++;
    while (i < lines.length && (lines[i] ?? '').trim() && !/^(\s*```|\s*#{1,6}\s|\s*(?:[-*]|\d+\.)\s+|\s*(?:---+|___+|\*\*\*+)\s*$)/.test(lines[i] ?? '') && !((lines[i] ?? '').includes('|') && isTableSeparator(lines[i + 1] ?? ''))) paragraph.push((lines[i++] ?? '').trim());
    output.push(`<p>${inline(paragraph.join(' '), opts)}</p>`);
  }
  return output.join('\n');
}
