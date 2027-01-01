/**
 * Every id-scoped route in `server/index.ts`, sent a malformed percent-encoded id over a real socket.
 *
 * `decode-path.test.ts` proves `decodePath` itself returns null; this proves each route actually calls it. A site that went back to a bare
 * `decodeURIComponent` throws a `URIError`, which the error floor answers with a 500 (see `decodePath`'s comment), and its case fails.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { testAsync, withServer } from '../api-harness.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. Same rule as `test/guards/outbound.test.ts`. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** One row per `decodePath` call site that takes an id or a name out of the URL. POST where the route refuses other methods before decoding. */
const ROUTES: [method: string, pathname: string][] = [
  ['POST', '/api/routines/%ZZ/run'],
  ['GET', '/api/routines/%ZZ'],
  ['POST', '/api/accounts/%ZZ/remove'],
  ['POST', '/api/accounts/%ZZ'],
  ['POST', '/api/spawn/%ZZ/stop'],
  ['GET', '/api/sessions/%ZZ/row'],
  ['GET', '/api/sessions/%ZZ/question'],
  ['POST', '/api/sessions/%ZZ/answer'],
  ['GET', '/api/sessions/%ZZ/plan'],
  ['GET', '/api/sessions/%ZZ/pr'],
  ['GET', '/api/sessions/%ZZ/proposals'],
  ['POST', '/api/sessions/%ZZ/proposals/task_1a2b3c4d/start'],
  ['POST', '/api/sessions/x/proposals/%ZZ/hide'],
  ['POST', '/api/sessions/%ZZ/plan-answer'],
  ['POST', '/api/sessions/%ZZ/stop'],
  ['GET', '/api/sessions/%ZZ/message'],
  ['POST', '/api/sessions/%ZZ/message-answer'],
  ['GET', '/api/sessions/%ZZ/chat?after=0'],
  ['GET', '/api/sessions/%ZZ/spend'],
  ['GET', '/api/sessions/%ZZ']
];

export async function run(): Promise<number> {
  console.log('\n=== id-scoped routes × malformed encoding ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  const src = stripComments(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'index.ts'), 'utf8'));

  // The table above is only complete while it has one row per site. A site is a `decodePath` call on a route-regex capture (`decodePath(<match>[<n>])`),
  // whatever it is bound to; the static-file decode takes no capture and is not one. A new route with `decodePath` fails here until it gets its row.
  check(await testAsync('the table has one row per route-capture decodePath call in server/index.ts', async () => {
    const sites = src.match(/\bdecodePath\(\s*[A-Za-z_$][\w$]*\s*\[\s*\d+\s*\]\s*\)/g) ?? [];
    assert.strictEqual(sites.length, ROUTES.length);
  }));

  // A bare `decodeURIComponent` anywhere else in the file is a site the table above cannot see and the routes below never send a bad id to.
  check(await testAsync('server/index.ts calls decodeURIComponent exactly once, inside decodePath', async () => {
    const start = src.indexOf('export function decodePath(');
    assert.ok(start >= 0, 'export function decodePath( not found in server/index.ts');
    const close = src.indexOf('\n}', start);
    assert.ok(close >= 0, 'decodePath has no closing brace at column 0');
    const body = src.slice(start, close + 2);
    const rest = src.slice(0, start) + src.slice(close + 2);
    const calls = (text: string): number => (text.match(/\bdecodeURIComponent\s*\(/g) ?? []).length;
    assert.strictEqual(calls(body), 1, 'decodePath no longer calls decodeURIComponent once');
    assert.strictEqual(calls(rest), 0, 'server/index.ts calls decodeURIComponent outside decodePath');
  }));

  for (const [method, pathname] of ROUTES) {
    check(await testAsync(`${method} ${pathname} answers 400 "bad path encoding" and the server keeps answering`, async () => {
      await withServer(ENV, async h => {
        const reply = await h.req(pathname, method === 'POST' ? { method, body: '' } : { method });
        assert.strictEqual(reply.status, 400);
        assert.strictEqual(reply.json?.error, 'bad path encoding');
        assert.strictEqual((await h.req('/api/sessions')).status, 200);
      });
    }));
  }

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
