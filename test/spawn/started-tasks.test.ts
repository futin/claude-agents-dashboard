/** The list of started and hidden tasks (`server/lib/started-tasks.ts`): what its file may hold, and that guessing is never the answer to a broken one. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { STARTED_TASKS_FILE, readTaskEntries, writeTaskEntry } from '../../server/lib/started-tasks.js';
import type { TaskEntry } from '../../server/lib/started-tasks.js';

async function test(name: string, fn: (file: string) => void | Promise<void>): Promise<boolean> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-started-'));
  const prev = process.env.DASHBOARD_STATE_DIR;
  process.env.DASHBOARD_STATE_DIR = dir;
  try { await fn(path.join(dir, STARTED_TASKS_FILE)); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
  finally { if (prev === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prev; }
}

const A = 'task_1a2b3c4d', B = 'task_5e6f7a8b';
const SID = '11111111-1111-4111-8111-111111111111';
const NOW = Date.UTC(2027, 0, 1, 12);
const DAY = 86_400_000;
const started = (atMs = NOW): TaskEntry => ({ state: 'started', sessionId: SID, atMs });

export async function run(): Promise<number> {
  console.log('\n=== started-tasks.ts ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(await test('a missing file is an empty list', () => {
    assert.deepStrictEqual(readTaskEntries(), new Map());
  }));

  tally(await test('each kind of entry is read back as written, and a later one replaces it', () => {
    writeTaskEntry(A, started(), NOW);
    writeTaskEntry(B, { state: 'hidden', atMs: NOW }, NOW);
    assert.deepStrictEqual(readTaskEntries(), new Map<string, TaskEntry>([[A, started()], [B, { state: 'hidden', atMs: NOW }]]));
    writeTaskEntry(A, { state: 'failed', sessionId: SID, atMs: NOW, error: 'no such model' }, NOW);
    assert.deepStrictEqual(readTaskEntries()!.get(A), { state: 'failed', sessionId: SID, atMs: NOW, error: 'no such model' });
  }));

  tally(await test('a second instance reads what the first wrote', async () => {
    const other = await import('../../server/lib/started-tasks.js?second' as string) as typeof import('../../server/lib/started-tasks.js');
    assert.notStrictEqual(other.readTaskEntries, readTaskEntries);
    assert.strictEqual(other.readTaskEntries()!.size, 0);
    writeTaskEntry(A, started(), NOW);
    assert.deepStrictEqual(other.readTaskEntries()!.get(A), started());
  }));

  tally(await test('a file with anything in it that is not an entry reads as null, and a write leaves it alone', file => {
    const bad = [
      '', '{nope', 'null', '[]', '{}', '{"tasks":[]}', '{"tasks":{"task_1a2b3c4d":null}}', '{"tasks":{"task_1a2b3c4d":{"state":"running","atMs":1}}}',
      '{"tasks":{"task_1a2b3c4d":{"state":"started","atMs":1}}}', '{"tasks":{"task_1a2b3c4d":{"state":"hidden"}}}',
      '{"tasks":{"task_1a2b3c4d":{"state":"failed","sessionId":"x","atMs":1}}}', '{"tasks":{"other":{"state":"hidden","atMs":1}}}'
    ];
    for (const text of bad) {
      fs.writeFileSync(file, text);
      assert.strictEqual(readTaskEntries(), null, text);
      assert.throws(() => writeTaskEntry(B, started(), NOW), text);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    }
  }));

  tally(await test('a file that cannot be read is null too', file => {
    fs.mkdirSync(file);
    assert.strictEqual(readTaskEntries(), null);
  }));

  tally(await test('a failed write throws and keeps the old list', () => {
    writeTaskEntry(A, started(), NOW);
    overrideAtomicRename(() => { throw new Error('disk full'); });
    try { assert.throws(() => writeTaskEntry(B, started(), NOW), /disk full/); } finally { overrideAtomicRename(null); }
    assert.deepStrictEqual([...readTaskEntries()!.keys()], [A]);
  }));

  tally(await test('entries over eight days old go at the next write, and not before', () => {
    writeTaskEntry(A, started(NOW - 8 * DAY - 1000), NOW - 8 * DAY - 1000);
    assert.deepStrictEqual([...readTaskEntries()!.keys()], [A]);
    writeTaskEntry(B, started(NOW - 8 * DAY), NOW);
    assert.deepStrictEqual([...readTaskEntries()!.keys()], [B]);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(n => process.exit(n > 0 ? 1 : 0));
