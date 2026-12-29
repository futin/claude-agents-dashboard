import assert from 'node:assert';

import { DESKTOP_HANDOVER_FAILED_TEXT } from '../../client/src/lib/launchSurface.js';
import { folderPill, rowPill, surfacePill } from '../../client/src/lib/surface.js';
import { sessionSurface } from '../../server/lib/scan.js';
import type { Session } from '../../shared/types.js';

type PillRow = Pick<Session, 'surface' | 'desktopOwned' | 'handOverFailed' | 'folderGone'>;
const GONE_TITLE = 'The session’s folder no longer exists on this machine, so it can’t be resumed here. You can still read the conversation.';
/** One row per answer `surfacePill` gives. */
const LOCAL_ROWS: PillRow[] = [
  { surface: 'dashboard' }, { surface: 'local' }, { surface: 'dashboard', desktopOwned: true }, { surface: 'dashboard', handOverFailed: true }
];

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== surface.ts ===\n');
  let p = 0, f = 0;

  if (test('surfacePill: local is silent, the other two speak', () => {
    assert.strictEqual(surfacePill({ surface: 'local' }), null);
    assert.strictEqual(surfacePill({ surface: 'local', desktopOwned: true }), null);
    assert.strictEqual(surfacePill({ surface: 'dashboard' })!.label, 'dashboard');
    assert.strictEqual(surfacePill({ surface: 'cloud' })!.label, 'cloud');
  })) p++; else f++;

  if (test('surfacePill: every pill carries a title — it is the whole point', () => {
    // The label is four syllables; the tooltip is what actually answers "why is
    // this session not in my desktop app?". A pill without one is a worse
    // version of no pill.
    for (const s of ['dashboard', 'cloud'] as const) {
      const pill = surfacePill({ surface: s })!;
      assert.ok(pill.title.length > 20, `${s} title too thin: ${pill.title}`);
    }
    // The dashboard tooltip must name the way back in, since that is the
    // question the pill provokes.
    assert.ok(surfacePill({ surface: 'dashboard' })!.title.includes('--resume'));
  })) p++; else f++;

  if (test('surfacePill: a desktop-owned dashboard row is silent, a plain one still speaks', () => {
    // Imported into the desktop app, not yet continued there: the transcript still reads `dashboard`, so the row keeps that surface (the drawer's
    // hand-over reads `owned` off it), but the pill's claim — no other list has this session — is false once the app's sidebar lists it.
    assert.strictEqual(surfacePill({ surface: 'dashboard', desktopOwned: true }), null);
    assert.strictEqual(surfacePill({ surface: 'dashboard' })!.label, 'dashboard');
  })) p++; else f++;

  if (test('surfacePill: a failed hand-over relabels the dashboard pill and names the retry; desktopOwned still wins', () => {
    const pill = surfacePill({ surface: 'dashboard', handOverFailed: true })!;
    assert.strictEqual(pill.label, 'hand-over failed');
    assert.ok(pill.title.startsWith(DESKTOP_HANDOVER_FAILED_TEXT));
    assert.ok(pill.title.includes('Open in desktop app'));
    assert.strictEqual(surfacePill({ surface: 'dashboard', handOverFailed: true, desktopOwned: true }), null);
    assert.strictEqual(surfacePill({ surface: 'dashboard' })!.label, 'dashboard');
  })) p++; else f++;

  if (test('rowPill: a gone folder takes the place of whatever the surface would say, and names a worktree as one', () => {
    for (const row of LOCAL_ROWS) {
      assert.deepStrictEqual(rowPill({ ...row, folderGone: { path: '/a/repo/.worktrees/x', worktree: true } }),
        { label: 'worktree gone', title: GONE_TITLE, cls: 'gone' }, JSON.stringify(row));
      assert.deepStrictEqual(rowPill({ ...row, folderGone: { path: '/a/plain', worktree: false } }),
        { label: 'folder gone', title: GONE_TITLE, cls: 'gone' }, JSON.stringify(row));
    }
  })) p++; else f++;

  if (test('rowPill: a cloud row stays cloud, since its folder was never on this machine; folderPill has nothing for it', () => {
    const row: PillRow = { surface: 'cloud', folderGone: { path: '/a/plain', worktree: false } };
    assert.strictEqual(folderPill(row), null);
    assert.strictEqual(rowPill(row)!.label, 'cloud');
    assert.strictEqual(rowPill(row)!.cls, 'cloud');
  })) p++; else f++;

  if (test('rowPill: with the folder there, every row answers as surfacePill does and folderPill is silent', () => {
    for (const row of [...LOCAL_ROWS, { surface: 'cloud' } as PillRow]) {
      assert.strictEqual(folderPill(row), null);
      assert.deepStrictEqual(rowPill(row), surfacePill(row), JSON.stringify(row));
    }
    assert.strictEqual(rowPill({ surface: 'dashboard' })!.cls, 'dashboard');
    assert.strictEqual(rowPill({ surface: 'dashboard', handOverFailed: true })!.cls, 'dashboard');
  })) p++; else f++;

  if (test('surfacePill covers every value the server can produce', () => {
    // The producer and this renderer are the two halves of the enum. A value
    // added to `sessionSurface` without a case here would render nothing at all
    // — the same silence `local` uses to mean "nothing to say".
    assert.strictEqual(surfacePill({ surface: sessionSurface('sdk-cli') })!.label, 'dashboard');
    assert.strictEqual(surfacePill({ surface: sessionSurface('cli') }), null);
    assert.strictEqual(surfacePill({ surface: sessionSurface(null) }), null);
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
