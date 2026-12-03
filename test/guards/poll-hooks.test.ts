/**
 * Every timed client poll follows the `pollSeq` rule (`client/src/lib/pollSeq.ts`): its request goes through `pollFetch`, so it carries the 30s bound the
 * skip relies on. A hook that runs a `setInterval` and also calls a bare `fetch(` fails here by name, unless the allowlist below says why its fetch is no poll.
 * And since #679 no hook calls a bare `fetch(` at all: a one-shot GET goes through `boundedFetch`, so a stalled server cannot leave a page loading for good.
 * The Sessions-side polls schedule through `startVisiblePoll` (`client/src/lib/visiblePoll.ts`), never a bare `setInterval(`, so a hidden tab stops them.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = path.join(ROOT, 'client', 'src', 'hooks');

/** Hooks whose interval is not a poll, each with the reason. A new entry needs one as concrete. */
// Empty since #642: useDictation's interval is the recording clock, and its /api/transcribe POST now goes through postWrite, not a bare fetch.
const ALLOWED: Record<string, string> = {};

/** True when the source runs a timer and also calls `fetch` directly (`window.fetch(` included, `pollFetch(` not). Comments are stripped first. */
export function bareFetchInTimedHook(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\bsetInterval\s*\(/.test(code) && /(?<![\w$])fetch\s*\(/.test(code);
}

/** The Sessions-side poll hooks: each must pause while the tab is hidden. */
const VISIBLE_POLL_HOOKS = ['useSessions.ts', 'useSessionChat.ts', 'useSessionDetail.ts', 'useSessionSpend.ts', 'usePullRequest.ts', 'usePendingReply.ts'];

/** True when the source schedules through `startVisiblePoll(` and runs no bare `setInterval(`. Comments are stripped first. */
export function pollsWhileVisible(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\bstartVisiblePoll\s*\(/.test(code) && !/\bsetInterval\s*\(/.test(code);
}

/** Hooks allowed a bare `fetch(` outside any timer, each with the reason. A new entry needs one as concrete. */
const BARE_FETCH_ALLOWED: Record<string, string> = {};

/** True when the source calls `fetch` directly anywhere (`window.fetch(` included; `boundedFetch(`, `pollFetch(`, `postWrite(` not). Comments are stripped first. */
export function bareFetch(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /(?<![\w$])fetch\s*\(/.test(code);
}

export function run(): number {
  console.log('\n=== timed hooks poll through pollFetch ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner flags a timed bare fetch and passes pollFetch, an untimed fetch and a commented one', () => {
    assert.strictEqual(bareFetchInTimedHook(`setInterval(poll, 3000);\nawait fetch('/api/x');`), true);
    assert.strictEqual(bareFetchInTimedHook(`setInterval(poll, 3000);\nawait window.fetch('/api/x');`), true);
    assert.strictEqual(bareFetchInTimedHook(`setInterval(poll, 3000);\nawait pollFetch('/api/x');`), false);
    assert.strictEqual(bareFetchInTimedHook(`await fetch('/api/x');`), false);
    assert.strictEqual(bareFetchInTimedHook(`setInterval(poll, 3000);\n// was fetch('/api/x')\nawait pollFetch('/api/x');`), false);
  }));

  // `.tsx` too: a hook that renders a provider (useSettings.tsx, useConfigsScope.tsx) can poll like any other.
  const files = fs.readdirSync(HOOKS).filter(n => /\.tsx?$/.test(n)).sort();

  r(test('the scan reads .tsx hooks as well as .ts ones', () => {
    const tsx = fs.readdirSync(HOOKS).filter(n => n.endsWith('.tsx'));
    assert.ok(tsx.length > 0, 'no .tsx hook left in client/src/hooks — drop this case');
    for (const n of tsx) assert.ok(files.includes(n), `${n} is never scanned`);
  }));

  r(test('every hook that calls setInterval polls through pollFetch or is allowlisted with a reason', () => {
    const bad = files.filter(n => !(n in ALLOWED) && bareFetchInTimedHook(fs.readFileSync(path.join(HOOKS, n), 'utf8')));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a timed poll calls a bare fetch — use pollFetch with createPollSeq (client/src/lib/pollSeq.ts), or add the file to ALLOWED in ` +
      'test/guards/poll-hooks.test.ts with a reason');
  }));

  r(test('every allowlist entry still names a hook that runs a timer and fetches (no dead entries)', () => {
    for (const n of Object.keys(ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(bareFetchInTimedHook(fs.readFileSync(path.join(HOOKS, n), 'utf8')), `${n} is allowlisted but no longer needs it`);
    }
  }));

  // Mirror case: the timed-poll guard is about timed polls, not every fetch in the folder.
  r(test('a hook that fetches without a timer (useConfigs.ts) does not trip the timed-poll guard', () => {
    const src = fs.readFileSync(path.join(HOOKS, 'useConfigs.ts'), 'utf8');
    assert.match(src, /(?<![\w$])boundedFetch\s*\(/, 'useConfigs.ts no longer calls boundedFetch — pick another untimed fetching hook for this case');
    assert.doesNotMatch(src, /\bsetInterval\s*\(/);
    assert.strictEqual(bareFetchInTimedHook(src), false);
  }));

  r(test('the visible-poll scanner flags a bare setInterval and passes startVisiblePoll, with a commented setInterval ignored', () => {
    assert.strictEqual(pollsWhileVisible(`poll();\nconst timer = setInterval(poll, 3000);`), false);
    assert.strictEqual(pollsWhileVisible(`const stop = startVisiblePoll({ ...documentVisibility(), poll, intervalMs: 3000 });\nsetInterval(poll, 3000);`), false);
    assert.strictEqual(pollsWhileVisible(`const stop = startVisiblePoll({ ...documentVisibility(), poll, intervalMs: 3000 });`), true);
    assert.strictEqual(pollsWhileVisible(`// was setInterval(poll, 3000)\nconst stop = startVisiblePoll({ poll });`), true);
  }));

  r(test('every Sessions-side poll hook schedules through startVisiblePoll and calls no setInterval', () => {
    const bad = VISIBLE_POLL_HOOKS.filter(n => !pollsWhileVisible(fs.readFileSync(path.join(HOOKS, n), 'utf8')));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a Sessions-side poll must pause while the tab is hidden — schedule it with startVisiblePoll (client/src/lib/visiblePoll.ts), ` +
      'not a bare setInterval');
  }));

  r(test('the bare-fetch scanner flags fetch and window.fetch, and passes boundedFetch, pollFetch, postWrite and a commented fetch', () => {
    assert.strictEqual(bareFetch(`await fetch('/x');`), true);
    assert.strictEqual(bareFetch(`await window.fetch('/x');`), true);
    assert.strictEqual(bareFetch(`await boundedFetch('/x');`), false);
    assert.strictEqual(bareFetch(`await pollFetch('/x');`), false);
    assert.strictEqual(bareFetch(`await postWrite('/x', { token, body });`), false);
    assert.strictEqual(bareFetch(`// was fetch('/x')\n/* fetch('/y') */\nawait boundedFetch('/x');`), false);
  }));

  r(test('no hook calls a bare fetch: every GET goes through boundedFetch or pollFetch, every write through postWrite', () => {
    const bad = files.filter(n => !(n in BARE_FETCH_ALLOWED) && bareFetch(fs.readFileSync(path.join(HOOKS, n), 'utf8')));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a bare fetch has no timeout, so a stalled server leaves the hook loading for good — use boundedFetch (client/src/lib/pollSeq.ts), ` +
      'or add the file to BARE_FETCH_ALLOWED in test/guards/poll-hooks.test.ts with a reason');
  }));

  r(test('every bare-fetch allowlist entry still names a hook that calls a bare fetch (no dead entries)', () => {
    for (const n of Object.keys(BARE_FETCH_ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(bareFetch(fs.readFileSync(path.join(HOOKS, n), 'utf8')), `${n} is allowlisted but no longer needs it`);
    }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
