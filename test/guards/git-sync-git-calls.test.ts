/**
 * Two git-sync defects came back because each call had to remember a setting. `log.showSignature` was switched off call by call, and the two calls that forgot
 * it read gpg lines as commits; each branch push was built by hand, and none sent its Git LFS objects (#1002). So git is started in one function, `git`, which
 * holds the setting, and a branch is pushed in one, `pushHead`, which uploads first. Read from the engine's source with comments blanked.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ENGINE = 'plugin/skills/git-sync/tools/git-sync.mjs';

/** What is looked for, each with the only top-level functions it may stand in. */
const RULES = {
  /**
   * A child process whose program is git, also as `runBounded`'s second argument and as a shell line. `partialCloneAt` may start one: `git` asks it before each
   * call, so it cannot go through `git`, and it reads only the config and a path, which no setting of `git` changes.
   */
  spawn: { find: /\b(?:spawn|exec)\w*\(\s*(['"`])git\b|\brunBounded\([^,()]*,\s*(['"`])git\b/g, allowed: ['git', 'partialCloneAt'] },
  signature: { find: /show-?signature/gi, allowed: ['git'] },
  /** `push` as an element of an argument list that turns hooks off, wherever it stands in it. */
  push: { find: /\bSAFE_MUTATE_CONFIG\b[^\]]*?(['"`])push\1/g, allowed: ['applyPush'] },
  applyPush: { find: /(?<!function )\bapplyPush\(/g, allowed: ['pushHead', 'deleteRemote'] },
} as const;

type Rule = keyof typeof RULES;

/** Each place in `src` that `rule` finds: its 1-based line and the top-level function around it, `null` outside one. */
export function sites(src: string, rule: Rule): { line: number; fn: string | null }[] {
  const code = src.split('\n').map(l => (/^\s*(\/\/|\/?\*)/.test(l) ? '' : l.replace(/\s\/\/ .*$/, ''))).join('\n');
  const fns = [...code.matchAll(/^(?:export )?(?:async )?function (\w+)\([\s\S]*?^\}/gm)].map(m => ({ name: m[1], from: m.index, to: m.index + m[0].length }));
  return [...code.matchAll(RULES[rule].find)].map(m => ({
    line: code.slice(0, m.index).split('\n').length,
    fn: fns.find(f => m.index >= f.from && m.index < f.to)?.name ?? null,
  }));
}

const strays = (src: string, rule: Rule) => sites(src, rule).filter(s => !(RULES[rule].allowed as readonly (string | null)[]).includes(s.fn));

export function run(): number {
  console.log('\n=== git-sync starts git, and pushes a branch, in one place each ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  const inFn = (name: string, line: string) => `function ${name}(r) {\n  ${line}\n}\n`;

  r(test('the scanner finds a call outside its function, in any quotes and over two lines, and passes the allowed one and comments', () => {
    const cases: [Rule, string, (string | null)[]][] = [
      ['spawn', inFn('git', "spawnSync('git', argv)"), []],
      ['spawn', inFn('other', "spawnSync('git', argv)"), ['other']],
      ['spawn', inFn('other', 'execFileSync(\n    "git", argv)'), ['other']],
      ['spawn', inFn('other', 'execSync(`git log`)'), ['other']],
      ['spawn', inFn('other', "runBounded('fetch', 'git', argv)"), ['other']],
      ['spawn', "const out = spawnSync('git', argv)", [null]],
      ['spawn', inFn('other', "spawnSync('gh', argv)\n  // spawnSync('git', argv)\n  f() // spawnSync('git', argv)"), []],
      ['signature', inFn('git', "['-c', 'log.showSignature=false']"), []],
      ['signature', inFn('other', "['-c', 'log.showsignature=false']"), ['other']],
      ['signature', inFn('other', "['log', '--no-show-signature']"), ['other']],
      ['push', inFn('applyPush', "git(r.root, [...SAFE_MUTATE_CONFIG, 'push', ...args])"), []],
      ['push', inFn('pushTrunk', "git(r.root, [\n    ...SAFE_MUTATE_CONFIG,\n    \"push\", 'origin'])"), ['pushTrunk']],
      ['push', inFn('other', "git(r.root, [...SAFE_MUTATE_CONFIG, '-c', 'push.followTags=false', 'push', 'origin'])"), ['other']],
      ['push', inFn('dropStash', "git(r.root, [...SAFE_MUTATE_CONFIG, 'stash', 'drop'])"), []],
      ['applyPush', `${inFn('applyPush', 'return 1')}${inFn('pushHead', 'applyPush(r, [])')}${inFn('deleteRemote', 'applyPush(r, [])')}`, []],
      ['applyPush', inFn('carryTrunk', 'applyPush(r, [])'), ['carryTrunk']],
    ];
    for (const [rule, src, want] of cases) assert.deepStrictEqual(strays(src, rule).map(s => s.fn), want, `${rule}: ${src}`);
  }));

  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const engine = fs.readFileSync(path.join(root, ENGINE), 'utf8');
  const at = (rule: Rule) => `${ENGINE}:${strays(engine, rule).map(s => s.line).join(',')}`;

  r(test('the engine starts git only in git(), and in the partial-clone check that git() makes first', () => {
    assert.ok(sites(engine, 'spawn').length > 0, 'the scanner no longer finds the spawn in git(): it needs the new shape');
    assert.deepStrictEqual(strays(engine, 'spawn'), [], `${at('spawn')}: call git() instead, which holds the settings every call needs`);
  }));

  r(test('log.showSignature is set once, in git()', () => {
    assert.deepStrictEqual(strays(engine, 'signature'), [], `${at('signature')}: git() already turns it off for every call`);
    assert.strictEqual(sites(engine, 'signature').length, 1);
  }));

  r(test('every push goes through applyPush, and only pushHead and deleteRemote call that', () => {
    assert.strictEqual(sites(engine, 'push').length, 1);
    assert.deepStrictEqual(strays(engine, 'push'), [], `${at('push')}: push a branch with pushHead, or its Git LFS objects are not sent`);
    assert.deepStrictEqual(strays(engine, 'applyPush'), [], `${at('applyPush')}: push a branch with pushHead, or its Git LFS objects are not sent`);
    assert.deepStrictEqual(sites(engine, 'applyPush').map(s => s.fn).sort(), ['deleteRemote', 'pushHead']);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
