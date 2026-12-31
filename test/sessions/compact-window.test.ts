import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordLaunch } from '../../server/lib/account-launches.js';
import * as cw from '../../server/lib/compact-window.js';
import { readTranscript } from '../../server/lib/transcript.js';
import { failReads } from '../fs-bytes.js';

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

let asked = 0;

/** The window of a session first seen now. Each call names a new transcript: a reused path would answer from its pin, not from the files. */
function freshWindow(projectDir: string | null, home: string, modelId?: string | null): number | null {
  cw.setCompactWindowHome(home);
  try { return cw.frozenCompactWindow(`/fresh-${++asked}.jsonl`, 10, projectDir, modelId); } finally { cw.setCompactWindowHome(null); }
}

export function run(): number {
  console.log('\n=== compact-window.ts ===\n');
  let p = 0, f = 0;

  if (test('user, project and local files layer in that order, later wins', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
    assert.strictEqual(freshWindow(s.project, s.home), 200000);
    write(path.join(s.project, '.claude', 'settings.json'), { autoCompactWindow: 300000 });
    assert.strictEqual(freshWindow(s.project, s.home), 300000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    assert.strictEqual(freshWindow(s.project, s.home), 400000);
  })) p++; else f++;

  if (test('the managed file beats every other layer', () => {
    const s = sandbox();
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    write(s.managed, { autoCompactWindow: 150000 });
    assert.strictEqual(freshWindow(s.project, s.home), 150000);
  })) p++; else f++;

  if (test('a settings env CLAUDE_CODE_AUTO_COMPACT_WINDOW wins, floored at 100k', () => {
    const s = sandbox();
    const user = path.join(s.home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: 300000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } });
    assert.strictEqual(freshWindow(s.project, s.home), 250000);
    write(path.join(s.project, '.claude', 'settings.json'), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' } });
    assert.strictEqual(freshWindow(s.project, s.home), 100000);
  })) p++; else f++;

  if (test('env merges key by key across files: a project env without the window keeps the user file\'s one', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 300000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } });
    write(path.join(s.project, '.claude', 'settings.json'), { env: { SOMETHING_ELSE: '1' } });
    assert.strictEqual(freshWindow(s.project, s.home), 250000);
  })) p++; else f++;

  if (test('autoCompactEnabled false means no cap at all', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000, autoCompactEnabled: false });
    assert.strictEqual(freshWindow(s.project, s.home), null);
  })) p++; else f++;

  if (test('no files, malformed JSON and a null projectDir fail open', () => {
    const s = sandbox();
    assert.strictEqual(freshWindow(s.project, s.home), null);
    write(path.join(s.project, '.claude', 'settings.json'), '{ not json');
    assert.strictEqual(freshWindow(s.project, s.home), null);
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
    assert.strictEqual(freshWindow(s.project, s.home), 200000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactWindow: 400000 });
    assert.strictEqual(freshWindow(null, s.home), 200000);
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 'big' });
    assert.strictEqual(freshWindow(null, s.home), null);
  })) p++; else f++;

  if (test('cache: a changed file is re-read, an unchanged one is not', () => {
    const s = sandbox();
    const user = path.join(s.home, '.claude', 'settings.json');
    write(user, { autoCompactWindow: 200000 });
    assert.strictEqual(freshWindow(s.project, s.home), 200000);
    assert.strictEqual(freshWindow(s.project, s.home), 200000);
    assert.strictEqual(cw.compactWindowStats().reads, 1);
    write(user, { autoCompactWindow: 300000 });
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(user, later, later);
    assert.strictEqual(freshWindow(s.project, s.home), 300000);
    assert.strictEqual(cw.compactWindowStats().reads, 2);
  })) p++; else f++;

  if (test('modelSettings[<model>].autoCompactWindow beats the top-level one for that model only', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 } },
    });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), 300000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5[1m]'), 300000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-sonnet-5'), 200000);
    assert.strictEqual(freshWindow(s.project, s.home, null), 200000);
    assert.strictEqual(freshWindow(s.project, s.home), 200000);
  })) p++; else f++;

  if (test('a modelSettings key that carries [1m] is the 1M model\'s own window, and never the plain model\'s', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      autoCompactWindow: 200000,
      modelSettings: {
        'claude-opus-5-5[1m]': { autoCompactWindow: 500000 }, 'claude-opus-5-5': { autoCompactWindow: 300000 }, 'claude-fable-5-1[1m]': { autoCompactWindow: 600000 },
      },
    });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5[1m]'), 500000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), 300000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-fable-5-1[1m]'), 600000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-fable-5-1'), 200000);
  })) p++; else f++;

  if (test('modelSettings merge model by model across files; env and autoCompactEnabled still win', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 }, 'claude-fable-5-1': { autoCompactWindow: 400000 } },
    });
    write(path.join(s.project, '.claude', 'settings.json'), { modelSettings: { 'claude-fable-5-1': { autoCompactWindow: 250000 } } });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), 300000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-fable-5-1'), 250000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150000' } });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), 150000);
    write(path.join(s.project, '.claude', 'settings.local.json'), { autoCompactEnabled: false });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), null);
  })) p++; else f++;

  if (test('a malformed modelSettings entry falls back to the top-level window', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {
      autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'big' }, 'claude-fable-5-1': 7 },
    });
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-opus-5-5'), 200000);
    assert.strictEqual(freshWindow(s.project, s.home, 'claude-fable-5-1'), 200000);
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

  if (test('a transcript under its last size drops its pin and takes the current settings; a growing one keeps it', () => {
    const s = sandbox();
    cw.setCompactWindowHome(s.home);
    try {
      const steps: [win: number, size: number, expected: number, why: string][] = [
        [200000, 100, 200000, 'the first pin'],
        [300000, 200, 200000, 'growing keeps the pin'],
        [300000, 150, 300000, 'under the last size, though above the first'],
        [400000, 160, 300000, 'pinned again'],
      ];
      steps.forEach(([win, size, expected, why], i) => {
        setWindow(s.home, win, i + 1);
        assert.strictEqual(cw.frozenCompactWindow('/shrunk.jsonl', size, s.project), expected, why);
      });
    } finally { cw.setCompactWindowHome(null); }
  })) p++; else f++;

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

  /** The project folder `name` under `s`, with a settings file of its own, read once per call; returns how many files that read parsed. */
  const readsFor = (s: { home: string; project: string }, name: string): number => {
    const dir = path.join(s.project, name);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      write(path.join(dir, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
    }
    const before = cw.compactWindowStats().reads;
    assert.strictEqual(freshWindow(dir, s.home), 200000);
    return cw.compactWindowStats().reads - before;
  };

  if (test('settings files past the cap: the oldest is dropped and read again on its next use; the home file, used on every read, stays (#948)', () => {
    const s = sandbox();
    write(path.join(s.home, '.claude', 'settings.json'), {});
    cw.setSettingsFilesMax(3);
    try {
      assert.strictEqual(readsFor(s, 'a'), 2, 'the home file and a\'s');
      assert.strictEqual(readsFor(s, 'b'), 1);
      assert.strictEqual(readsFor(s, 'a'), 0, 'both held');
      assert.strictEqual(readsFor(s, 'c'), 1);
      assert.strictEqual(cw.compactWindowStats().entries, 3);
      assert.strictEqual(readsFor(s, 'a'), 0, 'used after b, so it stayed');
      assert.strictEqual(readsFor(s, 'b'), 1, 'the oldest went, and only its own file is read again');
    } finally { cw.setSettingsFilesMax(null); }
  })) p++; else f++;

  if (test('settings files of deleted launch folders do not pile up past the cap (#948)', () => {
    const s = sandbox();
    cw.setSettingsFilesMax(5);
    try {
      for (let i = 0; i < 20; i++) {
        readsFor(s, `gone-${i}`);
        fs.rmSync(path.join(s.project, `gone-${i}`), { recursive: true });
      }
      assert.strictEqual(cw.compactWindowStats().entries, 5);
    } finally { cw.setSettingsFilesMax(null); }
  })) p++; else f++;

  const MAIN = 'aaaaaaaa-0000-4000-8000-000000000001';
  const SECOND = 'bbbbbbbb-0000-4000-8000-000000000002';
  const GONE = 'cccccccc-0000-4000-8000-000000000003';

  /** Two logins on one home, the main folder at 400000 and `~/.claude-work` at 200000, each with its own settings file. */
  function twoLogins(): { home: string; project: string; second: string; transcript: (id: string, owner: string | null) => string } {
    const s = sandbox();
    const second = path.join(s.home, '.claude-work');
    fs.mkdirSync(second);
    const identity = (uuid: string) => ({ oauthAccount: { accountUuid: uuid, emailAddress: 'x@example.com' } });
    write(path.join(s.home, '.claude.json'), identity(MAIN));
    write(path.join(second, '.claude.json'), identity(SECOND));
    write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 400000 });
    write(path.join(second, 'settings.json'), { autoCompactWindow: 200000 });
    const transcript = (id: string, owner: string | null): string => {
      const file = path.join(s.project, `${id}.jsonl`);
      const lines: unknown[] = [
        ...(owner ? [{ type: 'session-owner', sessionId: id, accountUuid: owner }] : []),
        { type: 'user', uuid: 'u1', cwd: s.project, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hi' } },
        { type: 'assistant', uuid: 'a1', cwd: s.project, timestamp: '2026-12-01T10:00:01Z', message: {
          role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000 } } },
      ];
      write(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
      return file;
    };
    return { home: s.home, project: s.project, second, transcript };
  }

  /** Run `fn` with the module reading `home`, and give the home back afterwards. */
  const onHome = (home: string, fn: () => void): void => {
    cw.setCompactWindowHome(home);
    try { fn(); } finally { cw.setCompactWindowHome(null); }
  };

  if (test('a session owned by the second account gets the window of ~/.claude-work, not of ~/.claude (#890)', () => {
    const s = twoLogins();
    onHome(s.home, () => assert.strictEqual(readTranscript(s.transcript('s1', SECOND))?.contextWindow, 200000));
  })) p++; else f++;

  if (test('a session owned by the main account, or by nobody, gets the window of ~/.claude (#890 mirror)', () => {
    const s = twoLogins();
    onHome(s.home, () => {
      assert.strictEqual(readTranscript(s.transcript('s1', MAIN))?.contextWindow, 400000);
      assert.strictEqual(readTranscript(s.transcript('s2', null))?.contextWindow, 400000);
    });
  })) p++; else f++;

  if (test('the newest dashboard launch beats the owner the transcript names (#890)', () => {
    const s = twoLogins();
    recordLaunch({ sessionId: 's1', accountUuid: MAIN, atMs: 1000 }, s.home);
    recordLaunch({ sessionId: 's1', accountUuid: SECOND, atMs: 2000 }, s.home);
    onHome(s.home, () => assert.strictEqual(readTranscript(s.transcript('s1', MAIN))?.contextWindow, 200000));
  })) p++; else f++;

  if (test('an owner that is not signed in here falls back to the folder the server reads (#890)', () => {
    const s = twoLogins();
    onHome(s.home, () => assert.strictEqual(readTranscript(s.transcript('s1', GONE))?.contextWindow, 400000));
  })) p++; else f++;

  if (test('a second read of the same session looks up no folder and reads no settings file again (#890)', () => {
    const s = twoLogins();
    onHome(s.home, () => {
      const file = s.transcript('s1', SECOND);
      readTranscript(file);
      const { lookups, reads } = cw.compactWindowStats();
      assert.deepStrictEqual([lookups, reads], [1, 1], 'one lookup, and only the owning folder’s file read');
      assert.strictEqual(readTranscript(file)?.contextWindow, 200000);
      const after = cw.compactWindowStats();
      assert.deepStrictEqual([after.lookups, after.reads], [lookups, reads]);
    });
  })) p++; else f++;

  if (test('a session with no known account looks up no folder at all (#890)', () => {
    const s = twoLogins();
    onHome(s.home, () => {
      readTranscript(s.transcript('s1', null));
      assert.strictEqual(cw.compactWindowStats().lookups, 0);
    });
  })) p++; else f++;

  if (test('an account change inside one folder keeps the pin after an edit; a change to another folder reads that folder’s file (#890)', () => {
    const s = twoLogins();
    onHome(s.home, () => {
      const file = s.transcript('s1', null);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, null), 400000);
      setWindow(s.home, 300000, 5);
      assert.strictEqual(cw.frozenCompactWindow(file, 20, s.project, null, MAIN), 400000, 'nobody to main: same folder, same pin');
      assert.strictEqual(cw.compactWindowStats().lookups, 1);
      assert.strictEqual(cw.frozenCompactWindow(file, 30, s.project, null, MAIN), 400000);
      assert.strictEqual(cw.compactWindowStats().lookups, 1, 'the new account is remembered');
      assert.strictEqual(cw.frozenCompactWindow(file, 40, s.project, null, SECOND), 200000);
      assert.strictEqual(cw.frozenCompactWindow(file, 50, s.project, null, MAIN), 300000, 'moved back: a new start, so the file as it is now');
    });
  })) p++; else f++;

  if (test('one account signed in to two folders: while the first cannot be read, the second’s window is not pinned (#949)', () => {
    const s = twoLogins();
    write(path.join(s.second, '.claude.json'), { oauthAccount: { accountUuid: MAIN, emailAddress: 'x@example.com' } });
    onHome(s.home, () => {
      const file = s.transcript('s1', MAIN);
      const broken = failReads(q => q === path.join(s.home, '.claude.json'));
      try { assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, MAIN), 200000); } finally { broken.restore(); }
      assert.ok(broken.failures() > 0);
      assert.strictEqual(cw.compactWindowStats().frozen, 0);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, MAIN), 400000);
      assert.strictEqual(cw.compactWindowStats().frozen, 1);
    });
  })) p++; else f++;

  if (test('a login folder we may not enter stops the pin only for an account found nowhere else (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const s = twoLogins();
    const old = path.join(s.home, '.claude-old');
    fs.mkdirSync(old);
    fs.chmodSync(old, 0);
    try {
      onHome(s.home, () => {
        cw.frozenCompactWindow(s.transcript('s1', 'cccccccc-0000-4000-8000-000000000003'), 10, s.project, null, 'cccccccc-0000-4000-8000-000000000003');
        assert.strictEqual(cw.compactWindowStats().frozen, 0, 'the locked folder may be its own');
        assert.strictEqual(cw.frozenCompactWindow(s.transcript('s2', SECOND), 10, s.project, null, SECOND), 200000);
        assert.strictEqual(cw.compactWindowStats().frozen, 1);
      });
    } finally {
      fs.chmodSync(old, 0o755);
    }
  })) p++; else f++;

  if (test('a launch log we may not read does not stop the pin: it goes by the owner until the log can be read (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const s = twoLogins();
    recordLaunch({ sessionId: 's1', accountUuid: SECOND, atMs: 1000 }, s.home);
    const log = path.join(s.home, '.claude', 'dashboard', 'account-launches.jsonl');
    fs.chmodSync(log, 0);
    onHome(s.home, () => {
      const file = s.transcript('s1', MAIN);
      try { assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, MAIN), 400000); } finally { fs.chmodSync(log, 0o644); }
      assert.strictEqual(cw.compactWindowStats().frozen, 1);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, MAIN), 200000, 'the log names the second account');
    });
  })) p++; else f++;

  if (test('a settings file we may not read counts as empty and does not stop the pin (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    for (const locked of ['settings.local.json', 'managed', 'the folder']) {
      const s = sandbox();
      write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 200000 });
      const local = path.join(s.project, '.claude', 'settings.local.json');
      const target = { 'settings.local.json': local, managed: s.managed, 'the folder': path.dirname(local) }[locked]!;
      write(local, {});
      write(s.managed, {});
      write(locked === 'managed' ? s.managed : local, { autoCompactWindow: 300000 });
      const { mode } = fs.statSync(target);
      fs.chmodSync(target, 0);
      const file = path.join(s.project, 's1.jsonl');
      onHome(s.home, () => {
        try {
          assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project), 200000, locked);
          assert.strictEqual(cw.compactWindowStats().frozen, 1, locked);
        } finally {
          fs.chmodSync(target, mode);
        }
        write(path.join(s.home, '.claude', 'settings.json'), { autoCompactWindow: 250000, edited: true });
        assert.strictEqual(cw.frozenCompactWindow(file, 20, s.project), 200000, `${locked}: a later edit moves no running session`);
        assert.strictEqual(cw.frozenCompactWindow(path.join(s.project, 's2.jsonl'), 10, s.project), 300000, `${locked}: the refusal was not kept`);
      });
    }
  })) p++; else f++;

  if (test('an identity caught half-written stops the pin of an account found nowhere else, until the file is whole (#949)', () => {
    const s = twoLogins();
    const identity = path.join(s.second, '.claude.json');
    const whole = fs.readFileSync(identity, 'utf8');
    write(identity, whole.slice(0, 20));
    onHome(s.home, () => {
      const file = s.transcript('s1', SECOND);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, SECOND), 400000);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, SECOND), 400000, 'the same from the identity held under its stat');
      assert.strictEqual(cw.compactWindowStats().frozen, 0);
      cw.frozenCompactWindow(s.transcript('s2', MAIN), 10, s.project, null, MAIN);
      assert.strictEqual(cw.compactWindowStats().frozen, 1, 'the main account was found, so a damaged file elsewhere does not matter');
      write(identity, whole);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, SECOND), 200000);
      assert.strictEqual(cw.compactWindowStats().frozen, 2);
      write(identity, '{}'); // signed out is an answer
      cw.frozenCompactWindow(s.transcript('s3', GONE), 10, s.project, null, GONE);
      assert.strictEqual(cw.compactWindowStats().frozen, 3);
    });
  })) p++; else f++;

  if (test('a transcript that was not read whole makes no pin and moves none (#949)', () => {
    const s = twoLogins();
    write(path.join(s.project, '.claude', 'settings.json'), { autoCompactWindow: 250000 });
    onHome(s.home, () => {
      const file = s.transcript('s1', null);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, null, null, null, false), 400000, 'the launch folder is missing, so its file is');
      assert.strictEqual(cw.compactWindowStats().frozen, 0);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, SECOND), 250000);
      const { lookups } = cw.compactWindowStats();
      assert.strictEqual(cw.frozenCompactWindow(file, 10, null, null, null, false), 400000);
      assert.strictEqual(cw.frozenCompactWindow(file, 10, s.project, null, SECOND), 250000);
      assert.strictEqual(cw.compactWindowStats().lookups, lookups, 'still pinned to the second account');
    });
  })) p++; else f++;

  if (test('while the launch log cannot be read a moved session keeps its pin, and one without a pin gets none (#949)', () => {
    const s = twoLogins();
    recordLaunch({ sessionId: 's1', accountUuid: SECOND, atMs: 1000 }, s.home);
    recordLaunch({ sessionId: 's2', accountUuid: SECOND, atMs: 1000 }, s.home);
    onHome(s.home, () => {
      const [pinned, other] = [s.transcript('s1', MAIN), s.transcript('s2', MAIN)];
      const read = (file: string) => cw.frozenCompactWindow(file, 10, s.project, null, MAIN);
      assert.strictEqual(read(pinned), 200000);
      write(path.join(s.second, 'settings.json'), { autoCompactWindow: 350000 });
      recordLaunch({ sessionId: 'x', accountUuid: MAIN, atMs: 2000 }, s.home); // changed, so the held parse no longer answers
      const broken = failReads(q => q.endsWith('account-launches.jsonl'));
      try { assert.deepStrictEqual([read(pinned), read(other)], [200000, 400000]); } finally { broken.restore(); }
      assert.ok(broken.failures() > 0);
      assert.strictEqual(cw.compactWindowStats().frozen, 1);
      assert.deepStrictEqual([read(pinned), read(other)], [200000, 350000]);
    });
  })) p++; else f++;

  cw.setManagedSettingsPath(null);
  cw.resetCompactWindowCache();
  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
