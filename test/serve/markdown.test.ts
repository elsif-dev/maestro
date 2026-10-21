import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../src/serve/markdown.ts';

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
