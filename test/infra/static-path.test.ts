import assert from 'node:assert';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { resolveStaticPath, serveStatic } from '../../server/index.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

interface Answer { status: number; body: string; bytes: Buffer; headers: Record<string, string> }

/** Just enough of a ServerResponse for serveStatic: the status and headers it wrote (names lower-cased) and the body it ended with. */
function fakeResponse(): { res: http.ServerResponse; done: Promise<Answer> } {
  let status = 0;
  let headers: Record<string, string> = {};
  let resolve!: (v: Answer) => void;
  const done = new Promise<Answer>((r) => { resolve = r; });
  const res = {
    writeHead(code: number, sent: Record<string, string> = {}) {
      status = code;
      headers = Object.fromEntries(Object.entries(sent).map(([k, v]) => [k.toLowerCase(), v]));
      return res;
    },
    end(buf?: Buffer | string) {
      const bytes = Buffer.from(buf ?? '');
      resolve({ status, body: bytes.toString(), bytes, headers });
      return res;
    },
  } as unknown as http.ServerResponse;
  return { res, done };
}

/** What `serveStatic` answers for `url` under `root`. */
function get(root: string, url: string, headers?: http.IncomingHttpHeaders): Promise<Answer> {
  const { res, done } = fakeResponse();
  void (headers ? serveStatic(url, res, root, headers) : serveStatic(url, res, root));
  return done;
}

const SCRIPT = 'console.log("app");\n'.repeat(50);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);

/** `fn` with a throwaway build: `index.html`, a script and a picture under `assets/`. */
async function withBuild(fn: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-build-'));
  try {
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'index.html'), 'INDEX');
    fs.writeFileSync(path.join(root, 'assets', 'app-abc.js'), SCRIPT);
    fs.writeFileSync(path.join(root, 'assets', 'pic.png'), PNG);
    await fn(root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** `fn` with `zlib.gzip` replaced by `fake`, which gets the real one. */
async function withGzip(fake: (real: typeof zlib.gzip) => unknown, fn: () => Promise<void>): Promise<void> {
  const real = zlib.gzip;
  (zlib as { gzip: unknown }).gzip = fake(real);
  try { await fn(); } finally { (zlib as { gzip: unknown }).gzip = real; }
}

const IMMUTABLE = 'public, max-age=31536000, immutable';

/** A dist root that is not the real one, so these cases never depend on cwd. */
const ROOT = path.join(path.sep, 'srv', 'app', 'client', 'dist');
const INDEX = path.join(ROOT, 'index.html');

export async function run(): Promise<number> {
  console.log('\n=== index.ts resolveStaticPath ===\n');
  let p = 0, f = 0;

  if (await test('ordinary asset paths resolve inside the dist root', () => {
    assert.strictEqual(resolveStaticPath('/assets/app.js', ROOT), path.join(ROOT, 'assets', 'app.js'));
    assert.strictEqual(resolveStaticPath('/favicon.ico', ROOT), path.join(ROOT, 'favicon.ico'));
    assert.strictEqual(resolveStaticPath('///assets/app.js', ROOT), path.join(ROOT, 'assets', 'app.js'));
  })) p++; else f++;

  if (await test('the SPA fallback covers the root and the query string is stripped', () => {
    assert.strictEqual(resolveStaticPath('/', ROOT), INDEX);
    assert.strictEqual(resolveStaticPath('', ROOT), INDEX);
    assert.strictEqual(resolveStaticPath('/assets/app.js?v=abc123', ROOT), path.join(ROOT, 'assets', 'app.js'));
  })) p++; else f++;

  // The bug: `startsWith(clientDist)` with no trailing separator is a bare
  // string-prefix test, so a *sibling* directory whose name merely begins with
  // `dist` reads as "inside the dist root" and gets served.
  if (await test('a dist-prefixed sibling directory is refused, not served', () => {
    const siblings = ['dist-secret', 'dist-old', 'dist.bak', 'dist-ssr'];
    for (const sib of siblings) {
      assert.strictEqual(
        resolveStaticPath(`/../${sib}/passwd`, ROOT), INDEX,
        `../${sib}/passwd must fall back to index.html`
      );
      // Prove the sibling really is a bare-prefix match of the root, i.e. that
      // this case is the one the old guard let through.
      assert.ok(path.join(ROOT, '..', sib, 'passwd').startsWith(ROOT), `${sib} is a prefix match`);
    }
  })) p++; else f++;

  if (await test('percent-encoded traversal is decoded and then refused', () => {
    assert.strictEqual(resolveStaticPath('/%2e%2e/dist-secret/passwd', ROOT), INDEX);
    assert.strictEqual(resolveStaticPath('/%2E%2E%2Fdist-secret%2Fpasswd', ROOT), INDEX);
    assert.strictEqual(resolveStaticPath('/..%2f..%2f..%2fetc%2fpasswd', ROOT), INDEX);
  })) p++; else f++;

  if (await test('plain traversal well outside the root still falls back', () => {
    assert.strictEqual(resolveStaticPath('/../../../etc/passwd', ROOT), INDEX);
    assert.strictEqual(resolveStaticPath('/..', ROOT), INDEX);
  })) p++; else f++;

  if (await test('a percent-encoded name inside the root decodes to the real file', () => {
    // The other half of decoding: without it these are served as the literal
    // `%20` / `%C3%A9` spelling, which is not the file on disk.
    assert.strictEqual(resolveStaticPath('/assets/my%20app.css', ROOT), path.join(ROOT, 'assets', 'my app.css'));
    assert.strictEqual(resolveStaticPath('/caf%C3%A9.png', ROOT), path.join(ROOT, 'café.png'));
  })) p++; else f++;

  if (await test('malformed percent-encoding falls back instead of throwing URIError', () => {
    // A bare decodeURIComponent would answer a mistyped path with a 500;
    // resolveStaticPath must go through decodePath, which returns null.
    for (const raw of ['/%ZZ', '/%', '/a%', '/assets/%E0%A4%A']) {
      assert.throws(() => decodeURIComponent(raw.slice(1)), URIError, `${raw} throws undecoded`);
      assert.strictEqual(resolveStaticPath(raw, ROOT), INDEX, `${raw} → index.html`);
    }
  })) p++; else f++;

  // `pnpm build` while `pnpm start` serves: an asset that existed a moment ago is gone by the time it is stat'ed. That must answer
  // with the page, not a 500. The race is forced by having the existence probe report a file that is not there.
  if (await test('a file deleted between the existence check and the stat falls back instead of throwing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-race-'));
    const realExists = fs.existsSync;
    const probe = fs as { existsSync: typeof fs.existsSync };
    try {
      fs.writeFileSync(path.join(root, 'index.html'), 'INDEX');
      probe.existsSync = (() => true) as typeof fs.existsSync;
      const { res, done } = fakeResponse();
      await serveStatic('/assets/vanished.js', res, root);
      probe.existsSync = realExists;
      const { status, body } = await done;
      assert.deepStrictEqual({ status, body }, { status: 200, body: 'INDEX' });
    } finally {
      probe.existsSync = realExists;
      fs.rmSync(root, { recursive: true, force: true });
    }
  })) p++; else f++;

  if (await test('a file under assets/ is immutable, with an ETag and Vary; the page is no-cache', () => withBuild(async (root) => {
    const script = await get(root, '/assets/app-abc.js');
    assert.deepStrictEqual([script.status, script.body, script.headers['cache-control']], [200, SCRIPT, IMMUTABLE]);
    assert.match(script.headers.etag!, /^W\/"[^"]+"$/);
    assert.strictEqual(script.headers.vary, 'Accept-Encoding');
    assert.strictEqual((await get(root, '/assets/pic.png')).headers['cache-control'], IMMUTABLE);
    const page = await get(root, '/');
    assert.deepStrictEqual([page.body, page.headers['cache-control']], ['INDEX', 'no-cache']);
    assert.ok(page.headers.etag);
  }))) p++; else f++;

  if (await test('a missing asset gets the page with no-cache, never immutable', () => withBuild(async (root) => {
    const gone = await get(root, '/assets/old.js');
    assert.deepStrictEqual([gone.status, gone.body, gone.headers['cache-control']], [200, 'INDEX', 'no-cache']);
    assert.strictEqual(gone.headers['content-type'], 'text/html; charset=utf-8');
  }))) p++; else f++;

  if (await test('without a build the 404 is no-store', () => withBuild(async (root) => {
    fs.rmSync(path.join(root, 'index.html'));
    const none = await get(root, '/', { 'if-none-match': '*' });
    assert.deepStrictEqual([none.status, none.headers['cache-control']], [404, 'no-store']);
  }))) p++; else f++;

  if (await test('the ETag sent back gives 304 with no body and no read, alone, strong, in a list or as *', () => withBuild(async (root) => {
    const { headers } = await get(root, '/assets/app-abc.js');
    const etag = headers.etag!;
    const file = path.join(root, 'assets', 'app-abc.js');
    const st = fs.statSync(file);
    const realRead = fs.promises.readFile;
    let reads = 0;
    fs.promises.readFile = ((...args: Parameters<typeof realRead>) => { reads++; return realRead(...args); }) as typeof realRead;
    try {
      for (const sent of [etag, etag.slice(2), `"other", ${etag}`, '*']) {
        const same = await get(root, '/assets/app-abc.js', { 'if-none-match': sent });
        assert.deepStrictEqual([same.status, same.bytes.length], [304, 0], sent);
        assert.deepStrictEqual(same.headers, { 'cache-control': IMMUTABLE, etag, vary: 'Accept-Encoding' }, sent);
      }
      assert.strictEqual(reads, 0);
    } finally { fs.promises.readFile = realRead; }
    assert.strictEqual((await get(root, '/assets/app-abc.js', { 'if-none-match': '"other"' })).status, 200);
    fs.writeFileSync(file, SCRIPT + '// more');
    fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 5000));
    const changed = await get(root, '/assets/app-abc.js', { 'if-none-match': etag });
    assert.deepStrictEqual([changed.status, changed.body], [200, SCRIPT + '// more']);
    assert.notStrictEqual(changed.headers.etag, etag);
  }))) p++; else f++;

  if (await test('gzip is sent to a client that takes it, and unpacks to the file; the picture is never packed', () => withBuild(async (root) => {
    for (const accept of ['gzip, br', 'br;q=1, GZIP;q=0.5', '*']) {
      const packed = await get(root, '/assets/app-abc.js', { 'accept-encoding': accept });
      assert.strictEqual(packed.headers['content-encoding'], 'gzip', accept);
      assert.strictEqual(zlib.gunzipSync(packed.bytes).toString(), SCRIPT, accept);
      assert.strictEqual(packed.headers.vary, 'Accept-Encoding', accept);
    }
    const pic = await get(root, '/assets/pic.png', { 'accept-encoding': 'gzip' });
    assert.deepStrictEqual([pic.headers['content-encoding'], pic.headers.vary, pic.bytes], [undefined, undefined, PNG]);
  }))) p++; else f++;

  if (await test('gzip is not sent without the header, for identity, or at q=0', () => withBuild(async (root) => {
    for (const headers of [{}, { 'accept-encoding': 'identity' }, { 'accept-encoding': 'gzip;q=0' }, { 'accept-encoding': '*, gzip; q=0.0' }]) {
      const plain = await get(root, '/assets/app-abc.js', headers);
      assert.deepStrictEqual([plain.headers['content-encoding'], plain.body], [undefined, SCRIPT], JSON.stringify(headers));
      assert.strictEqual(plain.headers.vary, 'Accept-Encoding');
    }
  }))) p++; else f++;

  if (await test('gzip packs a file once for two requests, and again after it is rewritten', () => withBuild(async (root) => {
    let packs = 0;
    await withGzip((real) => (...args: unknown[]) => { packs++; (real as (...a: unknown[]) => void)(...args); }, async () => {
      const ask = () => get(root, '/assets/app-abc.js', { 'accept-encoding': 'gzip' });
      await Promise.all([ask(), ask()]);
      await ask();
      assert.strictEqual(packs, 1);
      fs.writeFileSync(path.join(root, 'assets', 'app-abc.js'), 'new');
      assert.strictEqual(zlib.gunzipSync((await ask()).bytes).toString(), 'new');
      assert.strictEqual(packs, 2);
    });
  }))) p++; else f++;

  if (await test('a failed gzip sends the plain bytes, and the next request tries again', () => withBuild(async (root) => {
    const ask = () => get(root, '/assets/app-abc.js', { 'accept-encoding': 'gzip' });
    await withGzip(() => (_buf: Buffer, done: (e: Error) => void) => done(new Error('no gzip')), async () => {
      const plain = await ask();
      assert.deepStrictEqual([plain.status, plain.headers['content-encoding'], plain.body], [200, undefined, SCRIPT]);
    });
    assert.strictEqual((await ask()).headers['content-encoding'], 'gzip');
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
