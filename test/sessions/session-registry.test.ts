/** `readSessionRegistry` and `parentLiveOf` (#588 D3): whether a session's parent `claude` process is alive. */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProcProbe } from '../../server/lib/scan.js';
import { parentLiveOf, readSessionRegistry } from '../../server/lib/session-registry.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const probe = (liveSessionIds: string[] | null, claudePids: string[] | null): ProcProbe => ({
  runningClaudeProcs: claudePids ? claudePids.length : null,
  liveCwds: null,
  liveSessionIds: liveSessionIds ? new Set(liveSessionIds) : null,
  claudePids: claudePids ? new Set(claudePids) : null
});

export function run(): number {
  console.log('\n=== session-registry.ts ===\n');
  let p = 0, f = 0;

  if (test('15: registry reads valid entries only; a missing sessions/ dir is null', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-registry-'));
    assert.strictEqual(readSessionRegistry(home), null);
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify({ pid: 1, sessionId: 'S', cwd: '/a', kind: 'interactive' }));
    fs.writeFileSync(path.join(dir, '2.json'), '{malformed');
    fs.writeFileSync(path.join(dir, '3.json'), JSON.stringify({ pid: 3 }));
    fs.writeFileSync(path.join(dir, '4.abc.key'), JSON.stringify({ pid: 4, sessionId: 'K' }));
    assert.deepStrictEqual(readSessionRegistry(home), new Map([['S', ['1']]]));
  })) p++; else f++;

  if (test('16: parentLiveOf — true on either proof, false only when every source answered, else null', () => {
    const reg = new Map([['S', ['42']]]);
    const cases: [string, ProcProbe | null, Map<string, string[]> | null, boolean | null][] = [
      ['argv names it', probe(['S'], ['7']), new Map(), true],
      ['registry pid is live (terminal session)', probe([], ['42']), reg, true],
      ['registry pid is dead', probe([], ['7']), reg, false],
      ['no registry entry', probe([], ['7']), new Map(), false],
      ['probe null', null, reg, null],
      ['liveSessionIds null', probe(null, ['7']), reg, null],
      ['claudePids null', probe([], null), reg, null],
      ['registry null, argv empty', probe([], ['7']), null, null],
      ['registry null, argv names it', probe(['S'], ['7']), null, true]
    ];
    for (const [label, pr, registry, want] of cases) assert.strictEqual(parentLiveOf('S', pr, registry), want, label);
  })) p++; else f++;

  if (test('17: two registry files sharing one sessionId keep both pids, and parentLiveOf finds the live one whichever comes first', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-registry-'));
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    // A resumed session: the dead first process left its entry behind, and the live one wrote its own under the same sessionId.
    fs.writeFileSync(path.join(dir, '100.json'), JSON.stringify({ pid: 100, sessionId: 'S', cwd: '/a', kind: 'interactive' }));
    fs.writeFileSync(path.join(dir, '200.json'), JSON.stringify({ pid: 200, sessionId: 'S', cwd: '/a', kind: 'interactive' }));
    const reg = readSessionRegistry(home)!;
    assert.deepStrictEqual([...(reg.get('S') ?? [])].sort(), ['100', '200']);
    assert.strictEqual(parentLiveOf('S', probe([], ['100']), reg), true, 'live pid 100');
    assert.strictEqual(parentLiveOf('S', probe([], ['200']), reg), true, 'live pid 200');
    assert.strictEqual(parentLiveOf('S', probe([], ['200']), new Map([['S', ['dead', '200']]])), true, "['dead', live]");
    assert.strictEqual(parentLiveOf('S', probe([], ['7']), reg), false, 'both dead');
  })) p++; else f++;

  if (test('18: the registries of every login folder are one; only an unreadable main one is null', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-registry-'));
    const login = (name: string, uuid: string): string => {
      const dir = path.join(home, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(name === '.claude' ? path.join(home, '.claude.json') : path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
      return dir;
    };
    const entry = (dir: string, pid: number, sessionId: string): void => {
      fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId }));
    };
    const main = login('.claude', 'A');
    const second = login('.claude-b', 'B');
    login('.claude-c', 'C');
    entry(second, 2, 'T');
    entry(second, 3, 'S');
    assert.strictEqual(readSessionRegistry(home), null, 'the main folder has no registry');
    entry(main, 1, 'S');
    assert.deepStrictEqual(readSessionRegistry(home), new Map([['S', ['1', '3']], ['T', ['2']]]));
    entry(login('.claude-d', 'A'), 4, 'U');
    assert.deepStrictEqual(readSessionRegistry(home)?.get('U'), ['4'], 'a second folder on an account another folder holds is read too');
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
