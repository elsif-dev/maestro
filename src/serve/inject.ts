import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import { escapeHtml } from './page.ts';

export function isInjectable(o: { method: string; status: number; contentType: string | undefined }): boolean {
  if (o.method !== 'GET') {
    return false;
  }
  if (o.status < 200 || o.status >= 300) {
    return false;
  }
  const contentType = o.contentType;
  if (!contentType) {
    return false;
  }
  const parts = contentType.split(';');
  const mediaType = parts[0]?.trim().toLowerCase();
  return mediaType === 'text/html';
}

export function newNonce(): string {
  return randomBytes(16).toString('base64');
}

function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const spaceIndex = trimmed.indexOf(' ');
    if (spaceIndex === -1) {
      directives.set(trimmed.toLowerCase(), []);
    } else {
      const name = trimmed.slice(0, spaceIndex).toLowerCase();
      const value = trimmed.slice(spaceIndex + 1).trim();
      const sources = value.split(/\s+/).filter((s) => s.length > 0);
      directives.set(name, sources);
    }
  }
  return directives;
}

function serializeCsp(directives: Map<string, string[]>): string {
  const parts: string[] = [];
  for (const [name, sources] of directives) {
    if (sources.length === 0) {
      parts.push(name);
    } else {
      parts.push(`${name} ${sources.join(' ')}`);
    }
  }
  return parts.join('; ');
}

export function patchCsp(policy: string, nonce: string): string {
  return policy.split(',').map((item) => patchSingleCsp(item.trim(), nonce)).join(', ');
}

function addingSource(sources: string[], source: string): string[] {
  return sources.length === 1 && sources[0] === "'none'" ? [source] : [...sources, source];
}

function patchSingleCsp(policy: string, nonce: string): string {
  const directives = parseCsp(policy);
  
  // Handle script-src
  const scriptSrc = directives.get('script-src');
  if (scriptSrc !== undefined) {
    directives.set('script-src', addingSource(scriptSrc, `'nonce-${nonce}'`));
  } else {
    const defaultSrc = directives.get('default-src');
    if (defaultSrc !== undefined) {
      directives.set('script-src', addingSource(defaultSrc, `'nonce-${nonce}'`));
    } else {
      directives.set('script-src', [`'nonce-${nonce}'`]);
    }
  }
  
  // Handle connect-src
  const connectSrc = directives.get('connect-src');
  if (connectSrc !== undefined) {
    if (!connectSrc.includes("'self'")) {
      directives.set('connect-src', addingSource(connectSrc, "'self'"));
    }
  } else {
    const defaultSrc = directives.get('default-src');
    if (defaultSrc !== undefined) {
      const hasSelf = defaultSrc.includes("'self'");
      if (!hasSelf) {
        directives.set('connect-src', addingSource(defaultSrc, "'self'"));
      }
      // If default-src has 'self', don't add connect-src at all
    }
    // If no default-src and no connect-src, don't add connect-src
  }
  
  return serializeCsp(directives);
}

function patchMetaCsp(html: string, nonce: string): string {
  return html.replace(/<meta\b[^>]*>/gi, (tag) => {
    const httpEquiv = tag.match(/\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/i);
    const value = httpEquiv?.[1] ?? httpEquiv?.[2] ?? httpEquiv?.[3];
    if (value?.toLowerCase() !== 'content-security-policy') {
      return tag;
    }

    const content = tag.match(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i);
    if (!content) {
      return tag;
    }
    const original = content[2] ?? content[3] ?? '';
    const quote = content[1]?.[0];
    if (!quote) {
      return tag;
    }
    const decoded = original.replace(/&(amp|quot|#39|#x27);/gi, (entity) => {
      switch (entity.toLowerCase()) {
        case '&amp;': return '&';
        case '&quot;': return '"';
        case '&#39;':
        case '&#x27;': return "'";
        default: return entity;
      }
    });
    const patched = patchCsp(decoded, nonce).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    return tag.replace(content[0], `content="${patched}"`);
  });
}

export function injectOverlay(html: string, o: { nonce: string; slug: string }): string {
  const { nonce, slug } = o;
  const escapedSlug = escapeHtml(slug);
  const scriptTag = `<script nonce="${nonce}" src="/__maestro/overlay.js" data-maestro-slug="${escapedSlug}"></script>`;
  
  // First, patch any CSP meta tags
  let out = patchMetaCsp(html, nonce);
  
  // Find the last </body> (case-insensitive)
  const ignoredRanges = [...out.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<template\b[^>]*>[\s\S]*?<\/template\s*>/gi)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  const bodyEndRegex = /<\/body\s*>/gi;
  const matches = [...out.matchAll(bodyEndRegex)].filter((match) => {
    const index = match.index;
    return !ignoredRanges.some((range) => index >= range.start && index < range.end);
  });
  
  if (matches.length > 0) {
    const lastMatch = matches.at(-1);
    if (lastMatch?.index !== undefined) {
      const insertIndex = lastMatch.index;
      out = out.slice(0, insertIndex) + scriptTag + out.slice(insertIndex);
    }
  } else {
    // No </body> tag, append at the end
    out = out + scriptTag;
  }
  
  return out;
}

export function decodeBody(body: Buffer, encoding: string | undefined): Buffer | undefined {
  if (!encoding) {
    return body;
  }
  
  const normalized = encoding.toLowerCase().trim();
  
  switch (normalized) {
    case 'gzip':
    case 'x-gzip':
      try {
        return gunzipSync(body);
      } catch {
        return undefined;
      }
    case 'deflate':
      try {
        return inflateSync(body);
      } catch {
        return undefined;
      }
    case 'br':
      try {
        return brotliDecompressSync(body);
      } catch {
        return undefined;
      }
    case 'identity':
      return body;
    default:
      return undefined;
  }
}
