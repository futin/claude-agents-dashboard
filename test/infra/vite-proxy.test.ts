/**
 * What `vite.config.ts` puts on the dev server, checked through a real Vite server: the `/api` proxy entry and the response headers.
 *
 * The proxy's `X-Dashboard-Local-Address` stamp: a source-text check cannot hold this, because http-proxy has several events that look right, and it skips
 * `proxyReq` for a request with an `Expect` header, which let a client drop or forge the stamp and read as a tailnet peer (#804).
 *
 * The framing headers: in dev Vite serves the page, so the ones the API listener sets never reach it (#849).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createServer, type ProxyOptions } from 'vite';

import config from '../../vite.config.js';
import { request, testAsync, type Reply } from '../api-harness.js';

const STAMP = 'x-dashboard-local-address';

async function listen(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}

/** Send one request through the configured proxy and return the headers the API behind it received. */
async function throughProxy(method: string, headers: Record<string, string>): Promise<IncomingHttpHeaders> {
  let received: IncomingHttpHeaders | undefined;
  const api = await listen((req, res) => { received = req.headers; req.resume(); req.on('end', () => res.end('{}')); });
  const entry = (config as { server: { proxy: Record<string, ProxyOptions> } }).server.proxy['/api'];
  const vite = await createServer({
    configFile: false, logLevel: 'silent', appType: 'custom', optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null, proxy: { '/api': { ...entry, target: `http://127.0.0.1:${api.port}` } } }
  });
  const front = await listen(vite.middlewares);
  try {
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: front.port, path: '/api/spawn', method, headers, agent: false }, res => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });
  } finally {
    await front.close();
    await vite.close();
    await api.close();
  }
  assert.ok(received, 'the request reached the API');
  return received;
}

/** Ask a Vite server that carries the configured `server.headers` for the page, over a throwaway root. */
async function devPage(pathname: string): Promise<Reply> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-vite-'));
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>dev page</title>');
  const { headers } = (config as { server: { headers?: OutgoingHttpHeaders } }).server;
  const vite = await createServer({
    configFile: false, logLevel: 'silent', appType: 'spa', root, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null, headers }
  });
  const front = await listen(vite.middlewares);
  try {
    return await request(`http://127.0.0.1:${front.port}`, pathname, { headers: { Accept: 'text/html' } });
  } finally {
    await front.close();
    await vite.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export async function run(): Promise<number> {
  console.log('\n=== vite dev server (/api proxy, framing headers) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('every request carries the address Vite accepted it on, and the peer in X-Forwarded-For', async () => {
    for (const method of ['GET', 'POST']) {
      const got = await throughProxy(method, {});
      assert.strictEqual(got[STAMP], '127.0.0.1', method);
      assert.strictEqual(got['x-forwarded-for'], '127.0.0.1', method);
    }
  }));

  check(await testAsync('a stamp the client sent is replaced', async () => {
    assert.strictEqual((await throughProxy('POST', { 'X-Dashboard-Local-Address': '100.100.5.5' }))[STAMP], '127.0.0.1');
  }));

  check(await testAsync('Expect: 100-continue neither drops the stamp nor lets a forged one through', async () => {
    const expect = { Expect: '100-continue' };
    assert.strictEqual((await throughProxy('POST', expect))[STAMP], '127.0.0.1');
    assert.strictEqual((await throughProxy('POST', { ...expect, 'X-Dashboard-Local-Address': '100.100.5.5' }))[STAMP], '127.0.0.1');
  }));

  check(await testAsync('the dev page refuses to be framed', async () => {
    const page = await devPage('/?view=routines');
    assert.strictEqual(page.status, 200);
    assert.match(page.raw, /dev page/);
    assert.strictEqual(page.headers['x-frame-options'], 'DENY');
    assert.strictEqual(page.headers['content-security-policy'], "frame-ancestors 'none'");
  }));

  console.log(`\nvite proxy: ${ok}/${total} passed`);
  return total - ok;
}
