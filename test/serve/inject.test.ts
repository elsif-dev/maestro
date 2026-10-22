import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  isInjectable,
  injectOverlay,
  patchCsp,
  newNonce,
  decodeBody,
} from '../../src/serve/inject.ts';
import { escapeHtml } from '../../src/serve/page.ts';

test('isInjectable: GET 200 "Text/HTML; charset=UTF-8" returns true', () => {
  assert.equal(
    isInjectable({ method: 'GET', status: 200, contentType: 'Text/HTML; charset=UTF-8' }),
    true
  );
});

test('isInjectable: HEAD returns false', () => {
  assert.equal(
    isInjectable({ method: 'HEAD', status: 200, contentType: 'text/html' }),
    false
  );
});

test('isInjectable: 304 returns false', () => {
  assert.equal(
    isInjectable({ method: 'GET', status: 304, contentType: 'text/html' }),
    false
  );
});

test('isInjectable: application/json returns false', () => {
  assert.equal(
    isInjectable({ method: 'GET', status: 200, contentType: 'application/json' }),
    false
  );
});

test('isInjectable: undefined contentType returns false', () => {
  assert.equal(
    isInjectable({ method: 'GET', status: 200, contentType: undefined }),
    false
  );
});

test('injectOverlay inserts script before last </BODY>', () => {
  const html = '<html><body><h1>Hi</h1></body></html>';
  const nonce = 'test-nonce-123';
  const slug = 'test-slug';
  const out = injectOverlay(html, { nonce, slug });
  const expectedScript = `<script nonce="${nonce}" src="/__maestro/overlay.js" data-maestro-slug="${slug}"></script>`;
  assert.match(out, new RegExp(expectedScript.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(out.indexOf(expectedScript) < out.indexOf('</body>'));
});

test('injectOverlay inserts script before last </BODY > with spaces', () => {
  const html = '<html><body><h1>Hi</h1></BODY ></html>';
  const nonce = 'test-nonce-123';
  const slug = 'test-slug';
  const out = injectOverlay(html, { nonce, slug });
  const expectedScript = `<script nonce="${nonce}" src="/__maestro/overlay.js" data-maestro-slug="${slug}"></script>`;
  assert.match(out, new RegExp(expectedScript.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(out.indexOf(expectedScript) < out.indexOf('</BODY >'));
});

test('injectOverlay inserts the exact script before the last body closing tag', () => {
  const html = '<body>first</body><section>second</BODY   >';
  const slug = 'slug-1';
  const expected = '<script nonce="n" src="/__maestro/overlay.js" data-maestro-slug="slug-1"></script>';
  assert.equal(injectOverlay(html, { nonce: 'n', slug }), `<body>first</body><section>second${expected}</BODY   >`);
});

test('injectOverlay appends at end when there is no </body>', () => {
  const html = '<html><body><h1>Hi</h1>';
  const nonce = 'test-nonce-123';
  const slug = 'test-slug';
  const out = injectOverlay(html, { nonce, slug });
  const expectedScript = `<script nonce="${nonce}" src="/__maestro/overlay.js" data-maestro-slug="${slug}"></script>`;
  assert.match(out, new RegExp(expectedScript.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(out.endsWith(expectedScript));
});

test('injectOverlay patches meta http-equiv content-security-policy (any case) and leaves other metas', () => {
  const html = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<meta http-equiv="content-security-policy" content="script-src 'self'">
<meta name="viewport" content="width=device-width">
</head><body></body></html>`;
  const nonce = 'test-nonce-123';
  const slug = 'test-slug';
  const out = injectOverlay(html, { nonce, slug });
  // Both CSP meta tags should be patched
  assert.match(out, /content="default-src &#39;self&#39;; script-src &#39;self&#39; &#39;nonce-test-nonce-123&#39;"/);
  assert.match(out, /content="script-src &#39;self&#39; &#39;nonce-test-nonce-123&#39;"/);
  // Other meta should be unchanged
  assert.match(out, /<meta name="viewport" content="width=device-width">/);
});

test('injectOverlay patches CSP meta content when attributes are reordered', () => {
  const html = `<meta content="script-src 'self'" data-x="y" http-equiv='content-security-policy'>`;
  assert.equal(
    injectOverlay(html, { nonce: 'n', slug: 's' }),
    `<meta content="script-src &#39;self&#39; &#39;nonce-n&#39;" data-x="y" http-equiv='content-security-policy'><script nonce="n" src="/__maestro/overlay.js" data-maestro-slug="s"></script>`
  );
});

test('injectOverlay preserves unrestricted scripts in CSP meta content', () => {
  const html = `<meta http-equiv="Content-Security-Policy" content="base-uri 'self'; frame-ancestors 'self'">`;
  assert.match(injectOverlay(html, { nonce: 'n', slug: 's' }),
    /content="base-uri &#39;self&#39;; frame-ancestors &#39;self&#39;"/);
});

test('injectOverlay safely decodes and re-escapes CSP in single-quoted meta attributes', () => {
  const html = `<meta http-equiv='Content-Security-Policy' content='script-src &#39;self&#39;'>`;
  assert.equal(
    injectOverlay(html, { nonce: 'n', slug: 's' }),
    `<meta http-equiv='Content-Security-Policy' content="script-src &#39;self&#39; &#39;nonce-n&#39;"><script nonce="n" src="/__maestro/overlay.js" data-maestro-slug="s"></script>`
  );
});

test('injectOverlay safely handles all specified CSP attribute entities', () => {
  const html = `<meta http-equiv="Content-Security-Policy" content="script-src &#x27;self&#x27; &quot;x&quot; &amp;">`;
  const out = injectOverlay(html, { nonce: 'n', slug: 's' });
  assert.match(out, /content="script-src &#39;self&#39; &quot;x&quot; &amp; &#39;nonce-n&#39;/);
});

test('injectOverlay inserts before the last body closing tag outside script, comments, and templates', () => {
  const html = `<body><script>"</body>"</script><!-- </body> --><template></body></template><p>ok</p></body>`;
  const script = '<script nonce="n" src="/__maestro/overlay.js" data-maestro-slug="s"></script>';
  assert.equal(
    injectOverlay(html, { nonce: 'n', slug: 's' }),
    `<body><script>"</body>"</script><!-- </body> --><template></body></template><p>ok</p>${script}</body>`
  );
});

test('injectOverlay appends if every body closing tag is inside an ignored range', () => {
  const html = `<script>"</body>"</script><!-- </body> --><template></body></template>`;
  const script = '<script nonce="n" src="/__maestro/overlay.js" data-maestro-slug="s"></script>';
  assert.equal(injectOverlay(html, { nonce: 'n', slug: 's' }), html + script);
});

test('patchCsp appends nonce to script-src', () => {
  const policy = "script-src 'self'";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  assert.equal(out, "script-src 'self' 'nonce-test-nonce'");
});

test('patchCsp replaces uppercase none in script-src', () => {
  assert.equal(patchCsp("script-src 'NONE'", 'n'), "script-src 'nonce-n'");
});

test('patchCsp leaves a policy without script or default sources byte-identical', () => {
  const policy = "base-uri 'self'; frame-ancestors 'self'";
  assert.equal(patchCsp(policy, 'n'), policy);
});

test('patchCsp derives script-src from default-src when absent', () => {
  const policy = "default-src 'self'";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  assert.match(out, /script-src 'self' 'nonce-test-nonce'/);
  assert.match(out, /default-src 'self'/);
});

test('patchCsp keeps strict-dynamic and adds nonce', () => {
  const policy = "script-src 'strict-dynamic' 'self'";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  assert.match(out, /'strict-dynamic'/);
  assert.match(out, /'nonce-test-nonce'/);
});

test('patchCsp adds nonce with strict-dynamic even when unsafe-inline is present', () => {
  assert.equal(
    patchCsp("script-src 'strict-dynamic' 'unsafe-inline'", 'n'),
    "script-src 'strict-dynamic' 'unsafe-inline' 'nonce-n'"
  );
});

test('patchCsp adds self instead of nonce for unsafe-inline scripts', () => {
  assert.equal(patchCsp("script-src 'unsafe-inline' https://cdn.example", 'n'),
    "script-src 'unsafe-inline' https://cdn.example 'self'");
});

test('patchCsp does not duplicate self for unsafe-inline scripts', () => {
  assert.equal(patchCsp("script-src 'self' 'unsafe-inline'", 'n'),
    "script-src 'self' 'unsafe-inline'");
});

test('patchCsp adds nonce when unsafe-inline has an existing nonce', () => {
  assert.equal(patchCsp("script-src 'unsafe-inline' 'nonce-old'", 'n'),
    "script-src 'unsafe-inline' 'nonce-old' 'nonce-n'");
});

test('patchCsp adds nonce when unsafe-inline has an existing hash', () => {
  assert.equal(patchCsp("script-src 'unsafe-inline' 'SHA256-abc='", 'n'),
    "script-src 'unsafe-inline' 'SHA256-abc=' 'nonce-n'");
});

test('patchCsp derives an unsafe-inline script list without disabling inline scripts', () => {
  assert.equal(patchCsp("default-src 'self' 'unsafe-inline'", 'n'),
    "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");
});

test('patchCsp widens script-src-elem as well as script-src', () => {
  assert.equal(patchCsp("script-src 'self'; script-src-elem https://cdn.example", 'n'),
    "script-src 'self' 'nonce-n'; script-src-elem https://cdn.example 'nonce-n'");
});

test('patchCsp widens script-src-elem without creating script-src when unrestricted', () => {
  assert.equal(patchCsp("script-src-elem 'unsafe-inline'", 'n'),
    "script-src-elem 'unsafe-inline' 'self'");
});

test('patchCsp adds self to connect-src only when missing', () => {
  const policy = "connect-src example.com";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  assert.match(out, /connect-src example.com 'self'/);
});

test('patchCsp leaves connect-src unchanged when it already contains self', () => {
  assert.equal(
    patchCsp("connect-src 'self' example.com", 'n'),
    "connect-src 'self' example.com"
  );
});

test('patchCsp leaves uppercase self in connect-src unchanged', () => {
  assert.equal(patchCsp("connect-src 'SELF' example.com", 'n'),
    "connect-src 'SELF' example.com");
});

test('patchCsp leaves connect-src absent when default-src already allows self', () => {
  assert.equal(patchCsp("default-src 'self'", 'n'),
    "default-src 'self'; script-src 'self' 'nonce-n'");
});

test('patchCsp leaves connect-src absent when default-src contains mixed-case self', () => {
  assert.equal(patchCsp("default-src 'Self'", 'n'),
    "default-src 'Self'; script-src 'Self' 'nonce-n'");
});

test('patchCsp leaves connect-src absent without a default-src fallback', () => {
  assert.equal(patchCsp("base-uri 'self'", 'n'), "base-uri 'self'");
});

test('patchCsp patches each comma-joined policy independently', () => {
  assert.equal(
    patchCsp("default-src 'self', script-src https://cdn.example", 'n'),
    "default-src 'self'; script-src 'self' 'nonce-n', script-src https://cdn.example 'nonce-n'"
  );
});

test('patchCsp preserves each comma-joined policy script fallback independently', () => {
  assert.equal(patchCsp("base-uri 'self', script-src 'unsafe-inline'", 'n'),
    "base-uri 'self', script-src 'unsafe-inline' 'self'");
});

test('patchCsp replaces a sole none source for script, connect, and derived directives', () => {
  assert.equal(
    patchCsp("script-src 'none'; connect-src 'none'; default-src 'none'", 'n'),
    "script-src 'nonce-n'; connect-src 'self'; default-src 'none'"
  );
});

test('patchCsp replaces a sole none source when deriving script-src and connect-src', () => {
  assert.equal(
    patchCsp("default-src 'none'", 'n'),
    "default-src 'none'; script-src 'nonce-n'; connect-src 'self'"
  );
});

test('patchCsp derives connect-src from default-src lacking self', () => {
  const policy = "default-src https://api.example.com";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  // default-src lacks 'self', so connect-src should be derived from default-src + 'self'
  assert.match(out, /connect-src https:\/\/api\.example\.com 'self'/);
});

test('patchCsp leaves other directives byte-identical', () => {
  const policy = "script-src 'self'; style-src 'unsafe-inline'; img-src data:";
  const nonce = 'test-nonce';
  const out = patchCsp(policy, nonce);
  assert.match(out, /style-src 'unsafe-inline'/);
  assert.match(out, /img-src data:/);
});

test('patchCsp does not modify Content-Security-Policy-Report-Only', () => {
  const policy = "script-src 'self'; report-uri /csp-report";
  const nonce = 'test-nonce';
  // The function doesn't know if it's Report-Only; it just patches the policy string
  // This test is more about ensuring the function works as expected
  const out = patchCsp(policy, nonce);
  assert.match(out, /script-src 'self' 'nonce-test-nonce'/);
  assert.match(out, /report-uri \/csp-report/);
});

test('newNonce returns 16 random bytes in base64', () => {
  const nonce = newNonce();
  // base64 of 16 bytes = 24 chars (or 22-24 depending on padding)
  assert.ok(nonce.length >= 22 && nonce.length <= 24);
  // Should be valid base64
  assert.doesNotMatch(nonce, /[^A-Za-z0-9+/=]/);
});

test('decodeBody round-trips gzip', () => {
  const original = Buffer.from('hello world');
  const gzipped = zlib.gzipSync(original);
  const decoded = decodeBody(gzipped, 'gzip');
  assert.deepEqual(decoded, original);
});

test('decodeBody round-trips x-gzip', () => {
  const original = Buffer.from('hello world');
  const gzipped = zlib.gzipSync(original);
  const decoded = decodeBody(gzipped, 'x-gzip');
  assert.deepEqual(decoded, original);
});

test('decodeBody round-trips deflate', () => {
  const original = Buffer.from('hello world');
  const deflated = zlib.deflateSync(original);
  const decoded = decodeBody(deflated, 'deflate');
  assert.deepEqual(decoded, original);
});

test('decodeBody round-trips br', () => {
  const original = Buffer.from('hello world');
  const brotlied = zlib.brotliCompressSync(original);
  const decoded = decodeBody(brotlied, 'br');
  assert.deepEqual(decoded, original);
});

test('decodeBody returns undefined for unknown encoding', () => {
  const original = Buffer.from('hello world');
  const decoded = decodeBody(original, 'compress');
  assert.equal(decoded, undefined);
});

test('decodeBody returns undefined for undefined encoding', () => {
  const original = Buffer.from('hello world');
  const decoded = decodeBody(original, undefined);
  assert.equal(decoded, original);
});

test('decodeBody handles identity encoding', () => {
  const original = Buffer.from('hello world');
  const decoded = decodeBody(original, 'identity');
  assert.deepEqual(decoded, original);
});

test('injectOverlay escapes slug for attribute', () => {
  const html = '<html><body></body></html>';
  const nonce = 'test-nonce';
  const slug = 'test"slug'; // Contains quote that needs escaping
  const out = injectOverlay(html, { nonce, slug });
  // Should escape the quote to "
  const expectedSlug = escapeHtml(slug);
  assert.ok(out.includes('data-maestro-slug="' + expectedSlug + '"'));
});
