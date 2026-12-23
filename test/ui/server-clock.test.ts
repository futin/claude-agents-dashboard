/** `client/src/lib/serverClock.ts`: the browser clock corrected by the `Date` header of the server's answers. */
import assert from 'node:assert';

import { _resetServerClock, noteServerDate, serverNow } from '../../client/src/lib/serverClock.js';

/** A whole second, as the header has; every case places the browser's clock around it. */
const SERVER_MS = Date.UTC(2026, 11, 23, 12, 0, 0);
const HEADER = new Date(SERVER_MS).toUTCString();

export function run(): number {
  console.log('\n=== serverClock ===\n');
  let p = 0, f = 0;
  const realNow = Date.now;
  /** One case with the browser's clock fixed at `browserMs`, starting from an unlearned difference. */
  const at = (name: string, browserMs: number, fn: () => void): void => {
    _resetServerClock();
    Date.now = () => browserMs;
    try { fn(); console.log('  ✓ ' + name); p++; }
    catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); f++; }
    finally { Date.now = realNow; _resetServerClock(); }
  };

  at('before the first answer it is the browser clock', SERVER_MS + 60_000, () => {
    assert.strictEqual(serverNow(), SERVER_MS + 60_000);
  });

  at('browser 60 s ahead of the header: serverNow is 60 s behind Date.now', SERVER_MS + 60_000, () => {
    noteServerDate(HEADER, SERVER_MS + 60_000);
    assert.strictEqual(serverNow(), SERVER_MS);
    Date.now = () => SERVER_MS + 65_000;
    assert.strictEqual(serverNow(), SERVER_MS + 5_000, 'it keeps running between answers');
  });

  at('browser 60 s behind the header: serverNow is 60 s ahead of Date.now', SERVER_MS - 60_000, () => {
    noteServerDate(HEADER, SERVER_MS - 60_000);
    assert.strictEqual(serverNow(), SERVER_MS);
  });

  for (const sign of [1, -1]) {
    const way = sign === 1 ? 'ahead' : 'behind';
    at(`1999 ms ${way} is noise: no correction`, SERVER_MS + sign * 1_999, () => {
      noteServerDate(HEADER, SERVER_MS + sign * 1_999);
      assert.strictEqual(serverNow(), SERVER_MS + sign * 1_999);
    });
    at(`2000 ms ${way} is corrected`, SERVER_MS + sign * 2_000, () => {
      noteServerDate(HEADER, SERVER_MS + sign * 2_000);
      assert.strictEqual(serverNow(), SERVER_MS);
    });
  }

  at('a missing or unreadable header keeps the earlier difference', SERVER_MS + 60_000, () => {
    noteServerDate(HEADER, SERVER_MS + 60_000);
    for (const bad of [null, undefined, '', 'not a date']) {
      noteServerDate(bad, SERVER_MS + 5_000_000);
      assert.strictEqual(serverNow(), SERVER_MS, `after ${JSON.stringify(bad)}`);
    }
  });

  at('a later header replaces the earlier difference, also back to none', SERVER_MS + 60_000, () => {
    noteServerDate(HEADER, SERVER_MS + 60_000);
    noteServerDate(HEADER, SERVER_MS + 30_000);
    assert.strictEqual(serverNow(), SERVER_MS + 30_000);
    noteServerDate(HEADER, SERVER_MS + 500);
    assert.strictEqual(serverNow(), SERVER_MS + 60_000);
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
