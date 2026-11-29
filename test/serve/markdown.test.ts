import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../src/serve/markdown.ts';

test('rejects oversized Markdown before parsing', () => {
  assert.throws(() => renderMarkdown('x'.repeat(2 * 1024 * 1024 + 1)), /exceeds 2 MiB/);
});

test('renders headings with slug ids', () => {
  assert.equal(renderMarkdown('# Hello World'), '<h1 id="hello-world">Hello World</h1>');
});

test('renders paragraphs', () => {
  assert.equal(renderMarkdown('first\nsecond'), '<p>first second</p>');
});

test('renders unordered and ordered lists', () => {
  assert.equal(renderMarkdown('- one\n- two'), '<ul><li>one</li><li>two</li></ul>');
  assert.equal(renderMarkdown('1. one\n2. two'), '<ol><li>one</li><li>two</li></ol>');
  assert.equal(renderMarkdown('* one\n* two'), '<ul><li>one</li><li>two</li></ul>');
});

test('renders one nested list level', () => {
  assert.equal(renderMarkdown('- one\n  - child\n- two'), '<ul><li>one<ul><li>child</li></ul></li><li>two</li></ul>');
  assert.equal(renderMarkdown('- parent\n  1. child'), '<ul><li>parent<ol><li>child</li></ol></li></ul>');
  assert.equal(renderMarkdown('- parent\n  - child\n    - deeper\n  - sibling'), '<ul><li>parent<ul><li>child deeper</li><li>sibling</li></ul></li></ul>');
});

test('renders tables and preserves escaped pipes', () => {
  assert.equal(renderMarkdown('| A | B |\n| --- | --- |\n| x\\|y | z |'), '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>x|y</td><td>z</td></tr></tbody></table>');
  assert.equal(renderMarkdown('| A | B |\n| --- | --- |\n| `x|y` | z |'), '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td><code>x|y</code></td><td>z</td></tr></tbody></table>');
});

test('renders fenced code and keeps heading syntax inside it', () => {
  assert.equal(renderMarkdown('```ts\n# hi\n```'), '<pre><code class="lang-ts"># hi\n</code></pre>');
});

test('renders inline formatting and safe links', () => {
  assert.equal(renderMarkdown('`code` **bold** *em* [site](https://example.com) [local](/docs)'), '<p><code>code</code> <strong>bold</strong> <em>em</em> <a href="https://example.com">site</a> <a href="/docs">local</a></p>');
});

test('renders horizontal rules', () => {
  assert.equal(renderMarkdown('---'), '<hr>');
});

test('escapes raw HTML', () => {
  assert.equal(renderMarkdown('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
});

test('does not emit unsafe link URLs', () => {
  assert.equal(renderMarkdown('[x](javascript:alert(1))').includes('href='), false);
});

test('renders mermaid fences as a plain <pre class="mermaid"> block', () => {
  assert.equal(renderMarkdown('```mermaid\ngraph TD; A-->B;\n```'), '<pre class="mermaid">graph TD; A--&gt;B;\n</pre>');
});

test('resolveLink rewrites relative links but leaves absolute, anchor and http(s) links alone', () => {
  const resolveLink = (href: string) => href === './architecture.md' ? 'features/shop/architecture.md' : null;
  assert.equal(renderMarkdown('[a](./architecture.md)', { resolveLink }), '<p><a href="features/shop/architecture.md">a</a></p>');
  assert.equal(renderMarkdown('[a](/docs)', { resolveLink }), '<p><a href="/docs">a</a></p>');
  assert.equal(renderMarkdown('[a](#section)', { resolveLink }), '<p><a href="#section">a</a></p>');
  assert.equal(renderMarkdown('[a](https://example.com)', { resolveLink }), '<p><a href="https://example.com">a</a></p>');
});

test('resolveLink returning null leaves the link as plain text', () => {
  const resolveLink = () => null;
  assert.equal(renderMarkdown('[a](../escape.md)', { resolveLink }), '<p>a</p>');
});

test('resolveLink is never called for mailto: or other non-http(s) schemes', () => {
  let called = false;
  const resolveLink = (href: string) => { called = true; return href; };
  assert.equal(renderMarkdown('[a](mailto:x@example.com)', { resolveLink }), '<p>a</p>');
  assert.equal(called, false);
});
