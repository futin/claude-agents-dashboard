import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as cw from '../../server/lib/compact-window.js';
import { readTranscript } from '../../server/lib/transcript.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A tmp home and a tmp project, with no managed file unless the test writes one. */
function sandbox(): { home: string; project: string; managed: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-cw-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  cw.resetCompactWindowCache();
  const managed = path.join(root, 'managed-settings.json');
  cw.setManagedSettingsPath(managed);
  return { home, project, managed };
}

function write(file: string, value: unknown): void {
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

export function run(): number {
  console.log('\n=== compact-window.ts ===\n');
  let p = 0, f = 0;

  if (test('user, project and local files layer in that order, later wins', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 200000);
    write(path.join(s.project, '.claude', 'settings.json'), { autoCompactWindow: 300000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 300000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 400000);
  })) p++; else f++;

  if (test('the managed file beats every other layer', () => {
    const s = sandbox();
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    write(s.managed, { autoCompactWindow: 150000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 150000);
  })) p++; else f++;

  if (test('a settings env CLAUDE_CODE_AUTO_COMPACT_WINDOW wins, floored at 100k', () => {
    const s = sandbox();
    const user = path.join(s.home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: 300000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 250000);
    write(path.join(s.project, '.claude', 'settings.json'), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' } });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 100000);
  })) p++; else f++;

  if (test('autoCompactEnabled false means no cap at all', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000, autoCompactEnabled: false });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), null);
  })) p++; else f++;

  if (test('no files, malformed JSON and a null projectDir fail open', () => {
    const s = sandbox();
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), null);
    write(path.join(s.project, '.claude', 'settings.json'), '{ not json');
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), null);
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 200000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    assert.strictEqual(cw.sessionCompactWindow(null, s.home), 200000);
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 'big' });
    assert.strictEqual(cw.sessionCompactWindow(null, s.home), null);
  })) p++; else f++;

  if (test('cache: a changed file is re-read, an unchanged one is not', () => {
    const s = sandbox();
    const user = path.join(s.home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: 200000 });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 200000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 200000);
    assert.strictEqual(cw.compactWindowStats().reads, 1);
    write(user, { autoCompactWindow: 300000 });
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(user, later, later);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 300000);
    assert.strictEqual(cw.compactWindowStats().reads, 2);
  })) p++; else f++;

  if (test('modelSettings[<model>].autoCompactWindow beats the top-level one for that model only', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 } },
    });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5'), 300000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5[1m]'), 300000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-sonnet-5'), 200000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, null), 200000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home), 200000);
  })) p++; else f++;

  if (test('modelSettings merge model by model across files; env and autoCompactEnabled still win', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 }, 'claude-fable-5-1': { autoCompactWindow: 400000 } },
    });
    write(path.join(s.project, '.claude', 'settings.json'), { modelSettings: { 'claude-fable-5-1': { autoCompactWindow: 250000 } } });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5'), 300000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-fable-5-1'), 250000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150000' } });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5'), 150000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactEnabled: false });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5'), null);
  })) p++; else f++;

  if (test('a malformed modelSettings entry falls back to the top-level window', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'big' }, 'claude-fable-5-1': 7 },
    });
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-opus-5-5'), 200000);
    assert.strictEqual(cw.sessionCompactWindow(s.project, s.home, 'claude-fable-5-1'), 200000);
  })) p++; else f++;

  if (test('frozenCompactWindow pins the settings, not the model: a /model switch picks the new model\'s window', () => {
    const s = sandbox();
    cw.setCompactWindowHome(s.home);
    const user = path.join(s.home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 } } });
    assert.strictEqual(cw.frozenCompactWindow('/t.jsonl', 10, s.project, 'claude-opus-5-5'), 300000);
    assert.strictEqual(cw.frozenCompactWindow('/t.jsonl', 20, s.project, 'claude-sonnet-5'), 200000);
    write(user, { autoCompactWindow: 500000 });
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(user, later, later);
    assert.strictEqual(cw.frozenCompactWindow('/t.jsonl', 30, s.project, 'claude-opus-5-5'), 300000);
    cw.setCompactWindowHome(null);
  })) p++; else f++;

  /** Rewrites the home settings with `win` and moves its mtime, so the cache re-reads it. */
  const setWindow = (home: string, win: number, bump: number): void => {
    const user = path.join(home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: win });
    const at = new Date(Date.now() + bump * 1000);
    fs.utimesSync(user, at, at);
  };

  if (test('readTranscript drops a gone transcript\'s pin: read A, delete it, read again → null, frozen count down by 1 (#662)', () => {
    const s = sandbox();
    cw.setCompactWindowHome(s.home);
    setWindow(s.home, 200000, 1);
    const file = path.join(s.project, 'a.jsonl');
    write(file, JSON.stringify({ type: 'user', uuid: 'u1', cwd: s.project, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hi' } }) + '\n');
    assert.ok(readTranscript(file), 'parsed');
    const pinned = cw.compactWindowStats().frozen;
    assert.ok(pinned >= 1, 'the read pinned the transcript');
    fs.rmSync(file);
    assert.strictEqual(readTranscript(file), null);
    assert.strictEqual(cw.compactWindowStats().frozen, pinned - 1);
    cw.setCompactWindowHome(null);
  })) p++; else f++;

  if (test('cap 2, least recently read evicted: pin A, B, read A, pin C → A and C held, B evicted (re-pins to the new setting) (#662)', () => {
    const s = sandbox();
    cw.setCompactWindowHome(s.home);
    cw.setFrozenCompactMax(2);
    try {
      setWindow(s.home, 200000, 1);
      cw.frozenCompactWindow('/a.jsonl', 10, s.project);
      cw.frozenCompactWindow('/b.jsonl', 10, s.project);
      cw.frozenCompactWindow('/a.jsonl', 10, s.project);
      cw.frozenCompactWindow('/c.jsonl', 10, s.project);
      assert.strictEqual(cw.compactWindowStats().frozen, 2);
      setWindow(s.home, 300000, 2);
      assert.strictEqual(cw.frozenCompactWindow('/a.jsonl', 10, s.project), 200000, 'A was evicted');
      assert.strictEqual(cw.frozenCompactWindow('/c.jsonl', 10, s.project), 200000, 'C was evicted');
      assert.strictEqual(cw.frozenCompactWindow('/b.jsonl', 10, s.project), 300000, 'B kept its pin');
    } finally { cw.setFrozenCompactMax(null); cw.setCompactWindowHome(null); }
  })) p++; else f++;

  if (test('an evicted pin re-resolves to the current settings; without the eviction it keeps the old one (#159 mirror) (#662)', () => {
    const s = sandbox();
    cw.setCompactWindowHome(s.home);
    cw.setFrozenCompactMax(2);
    try {
      setWindow(s.home, 200000, 1);
      assert.strictEqual(cw.frozenCompactWindow('/a.jsonl', 10, s.project), 200000);
      cw.frozenCompactWindow('/b.jsonl', 10, s.project);
      cw.frozenCompactWindow('/c.jsonl', 10, s.project);
      setWindow(s.home, 300000, 2);
      assert.strictEqual(cw.frozenCompactWindow('/a.jsonl', 10, s.project), 300000);
    } finally { cw.setFrozenCompactMax(null); }
    const m = sandbox();
    cw.setCompactWindowHome(m.home);
    setWindow(m.home, 200000, 1);
    assert.strictEqual(cw.frozenCompactWindow('/a.jsonl', 10, m.project), 200000);
    cw.frozenCompactWindow('/b.jsonl', 10, m.project);
    cw.frozenCompactWindow('/c.jsonl', 10, m.project);
    setWindow(m.home, 300000, 2);
    assert.strictEqual(cw.frozenCompactWindow('/a.jsonl', 10, m.project), 200000);
    cw.setCompactWindowHome(null);
  })) p++; else f++;

  cw.setManagedSettingsPath(null);
  cw.resetCompactWindowCache();
  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
