/**
 * The Routines drawer's save and close gate, the page's write lock and which row an open drawer shows (`client/src/lib/routineDrawer.ts`).
 */
import assert from 'node:assert';

import { NEEDS_TOKEN, drawerGate, drawerRow, routineLock, unfinishedText, type DrawerGateInput } from '../../client/src/lib/routineDrawer.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';
import type { RoutineJobRow } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const NEW: DrawerGateInput = {
  mode: 'new', readOnly: false, locked: false, saving: false, gone: false, rowMtimeMs: null, loaded: null, text: 'x', nameErr: null, errorCount: 0, unfinished: null
};
/** An edit with the text changed since it was loaded: the one that can save. */
const EDIT: DrawerGateInput = { ...NEW, mode: 'edit', rowMtimeMs: 5, loaded: { text: 'a', mtimeMs: 5 }, text: 'b' };

const row = (name: string): RoutineJobRow => ({
  name, text: '', job: null, errors: [], mtimeMs: 0, installed: true, nextAt: null, last: null, running: null
});

export function run(): number {
  console.log('\n=== routineDrawer.ts (drawer gate, write lock, shown row) ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };

  t('drawerGate: a valid new job is dirty, can save and stays open on a stray dismissal', () => {
    const g = drawerGate(NEW);
    assert.deepStrictEqual(
      { dirty: g.dirty, canSave: g.canSave, keepOpen: g.keepOpen, diskChanged: g.diskChanged },
      { dirty: true, canSave: true, keepOpen: true, diskChanged: false }
    );
  });

  t('drawerGate: an edit not loaded yet is clean and cannot save', () => {
    const g = drawerGate({ ...EDIT, loaded: null });
    assert.strictEqual(g.dirty, false);
    assert.strictEqual(g.canSave, false);
  });

  t('drawerGate: an edit saves only once its text differs from the loaded one', () => {
    assert.strictEqual(drawerGate({ ...EDIT, text: 'a' }).canSave, false);
    assert.strictEqual(drawerGate(EDIT).canSave, true);
  });

  t('drawerGate: each blocker alone turns Save off', () => {
    const blockers: Array<[string, Partial<DrawerGateInput>]> = [
      ['readOnly', { readOnly: true }], ['locked', { locked: true }], ['saving', { saving: true }], ['gone', { gone: true }],
      ['nameErr', { nameErr: 'taken' }], ['errorCount', { errorCount: 1 }], ['disk changed', { rowMtimeMs: 6 }],
      ['unfinished', { unfinished: 'Schedule: pick a day for Weekly.' }]
    ];
    for (const [label, over] of blockers) assert.strictEqual(drawerGate({ ...EDIT, ...over }).canSave, false, label);
    assert.strictEqual(drawerGate({ ...EDIT, rowMtimeMs: 6 }).diskChanged, true);
  });

  t('drawerGate: diskChanged needs an edit with a row mtime', () => {
    assert.strictEqual(drawerGate({ ...EDIT, rowMtimeMs: null }).diskChanged, false);
    assert.strictEqual(drawerGate({ ...NEW, rowMtimeMs: 6, loaded: { text: 'a', mtimeMs: 5 } }).diskChanged, false);
  });

  t('drawerGate: read-only never keeps open; a gone job closes a clean drawer and keeps a dirty writable one (#434)', () => {
    assert.strictEqual(drawerGate({ ...EDIT, readOnly: true }).keepOpen, false);
    assert.strictEqual(drawerGate({ ...EDIT, text: 'a', gone: true }).closeWhenGone, true);
    assert.strictEqual(drawerGate({ ...EDIT, gone: true }).closeWhenGone, false);
  });

  t('drawerGate: a field that is not finished turns Save off and holds the drawer open, for a new job and for an unedited one; read-only never holds', () => {
    const unfinished = 'Schedule: pick a day for Weekly.';
    for (const [label, input] of [['new', NEW], ['unedited', { ...EDIT, text: 'a' }]] as const) {
      const g = drawerGate({ ...input, unfinished });
      assert.deepStrictEqual([g.canSave, g.keepOpen], [false, true], label);
    }
    assert.strictEqual(drawerGate({ ...EDIT, text: 'a', unfinished }).dirty, false, 'the text itself has no edit');
    assert.strictEqual(drawerGate({ ...EDIT, text: 'a', gone: true, unfinished }).closeWhenGone, false);
    assert.strictEqual(drawerGate({ ...EDIT, readOnly: true, unfinished }).keepOpen, false);
  });

  t('unfinishedText: names a typed tool and a Weekly without a day, both when both are open, and is null when nothing is', () => {
    const tool = 'Tools: "Bash(pnpm test:*)" is typed but not added. Add it or clear it.';
    const day = 'Schedule: pick a day for Weekly.';
    assert.strictEqual(unfinishedText('', false), null);
    assert.strictEqual(unfinishedText('  ', false), null);
    assert.strictEqual(unfinishedText(' Bash(pnpm test:*) ', false), tool);
    assert.strictEqual(unfinishedText('', true), day);
    assert.strictEqual(unfinishedText('Bash(pnpm test:*)', true), `${tool} ${day}`);
  });

  t('routineLock: read-only wins the owner\'s note over a missing token; a non-owner is locked with no note', () => {
    const base = { owner: true, writeAccess: 'open' as const, tokenRequired: false, token: '' };
    assert.deepStrictEqual(routineLock({ ...base, writeAccess: 'none' }), { readOnly: true, tokenMissing: false, locked: true, lockNote: READ_ONLY_TEXT });
    assert.deepStrictEqual(routineLock({ ...base, tokenRequired: true }), { readOnly: false, tokenMissing: true, locked: true, lockNote: NEEDS_TOKEN });
    assert.strictEqual(routineLock({ ...base, writeAccess: 'none', tokenRequired: true }).lockNote, READ_ONLY_TEXT);
    const other = routineLock({ ...base, owner: false, writeAccess: 'none' });
    assert.strictEqual(other.locked, true);
    assert.strictEqual(other.lockNote, null);
    assert.deepStrictEqual(routineLock({ ...base, tokenRequired: true, token: 't' }), { readOnly: false, tokenMissing: false, locked: false, lockNote: null });
    assert.deepStrictEqual(
      routineLock({ owner: true, writeAccess: undefined, tokenRequired: undefined, token: '' }),
      { readOnly: false, tokenMissing: false, locked: false, lockNote: null }
    );
  });

  t('drawerRow: a present job is shown and remembered', () => {
    const a = row('a');
    assert.deepStrictEqual(drawerRow({ mode: 'edit', name: 'a', confirmDelete: false }, [row('b'), a], null), { editRow: a, shownRow: a, gone: false, lastRow: a });
  });

  t('drawerRow: a job gone from the poll shows its last row by the same name only', () => {
    const last = row('a');
    const same = drawerRow({ mode: 'edit', name: 'a', confirmDelete: false }, [row('b')], last);
    assert.strictEqual(same.shownRow, last);
    assert.strictEqual(same.gone, true);
    const other = drawerRow({ mode: 'edit', name: 'a', confirmDelete: false }, [], row('z'));
    assert.strictEqual(other.shownRow, null);
    assert.strictEqual(other.gone, true);
  });

  t('drawerRow: a new-job drawer or none is never gone and shows no row', () => {
    for (const d of [{ mode: 'new' } as const, null]) {
      const r = drawerRow(d, [row('a')], row('a'));
      assert.strictEqual(r.gone, false);
      assert.strictEqual(r.shownRow, null);
    }
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
