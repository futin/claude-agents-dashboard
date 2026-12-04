/**
 * `useServerSettings` mounted in a browser with `GET /api/settings` answered by a stub: what the hook reports when the one read fails, and that a snapshot
 * clears it. The Settings page reads `loadFailed` to say why its server-backed rows have no control (#750).
 */
import assert from 'node:assert';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';
import { settings as snapshot } from '../visual/fixtures/settings.js';

export async function run(): Promise<number> {
  console.log('\n=== server settings hook ===\n');
  const dom: Dom = installDom();
  const { useServerSettings } = await import('../../client/src/hooks/useServerSettings.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(await test('a GET that throws leaves state null and sets loadFailed', async () => {
    dom.onFetch(() => { throw new Error('offline'); });
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, true);
    await r.unmount();
  }));

  tally(await test('a 500 answering {error} has no snapshot: state null, loadFailed true', async () => {
    dom.onFetch(() => json({ error: 'x' }, 500));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, true);
    await r.unmount();
  }));

  tally(await test('a snapshot sets state and leaves loadFailed false', async () => {
    dom.onFetch(() => json(snapshot));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.deepStrictEqual(r.result.current.state, snapshot);
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  tally(await test('loadFailed stays false while the GET is in flight', async () => {
    dom.onFetch(() => new Promise<never>(() => {}));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
