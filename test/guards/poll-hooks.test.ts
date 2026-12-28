/**
 * Every timed client poll follows the `pollSeq` rule (`client/src/lib/pollSeq.ts`): its request goes through `pollFetch`, so it carries the 30s bound the
 * skip relies on. A file that runs a `setInterval` and also calls a bare `fetch(` fails here by name, unless the allowlist below says why its fetch is no poll.
 * And since #679 no hook or component calls a bare `fetch(` at all: a one-shot GET goes through `boundedFetch`, so a stalled server cannot leave a page
 * loading for good. `boundedFetch` has the bound but not the `createPollSeq` rule, so a file that runs a timer (`setInterval(` or `startVisiblePoll(`) and
 * calls it fails too, unless `TIMED_BOUNDED_ALLOWED` says why (#982). Known limit: the rule reads one file at a time and knows those two timers only, so a
 * poll built from a chained `setTimeout`, or one whose request sits in another file, is not seen.
 * Every poll — a file that calls `pollFetch(` and runs a timer — schedules through `startVisiblePoll` (`client/src/lib/visiblePoll.ts`),
 * never a bare `setInterval(`, so a hidden tab stops it, unless `HIDDEN_POLL_ALLOWED` names the other route it takes to the same
 * rule. A hook that both polls through `createPollSeq` and writes must also force a read, or a poll sent before the write can undo it on screen (#865). All
 * these rules are derived from the source, over `client/src/hooks/` and `client/src/components/` recursively, not from a hand list (#769).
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
const SRC = path.join(ROOT, 'client', 'src');
const HOOKS = path.join(SRC, 'hooks');

/** Every `.ts`/`.tsx` file under `client/src/hooks/` and `client/src/components/`, recursively, sorted, as paths relative to `client/src/`. */
function scannedFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (/\.tsx?$/.test(e.name)) out.push(path.relative(SRC, abs).split(path.sep).join('/'));
    }
  };
  walk(HOOKS);
  walk(path.join(SRC, 'components'));
  return out.sort();
}
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8');

/** Files (relative to `client/src/`) whose interval is not a poll, each with the reason. A new entry needs one as concrete. */
// Empty since #642: useDictation's interval is the recording clock, and its /api/transcribe POST now goes through postWrite, not a bare fetch.
const ALLOWED: Record<string, string> = {};

/** True when the source runs a timer and also calls `fetch` directly (`window.fetch(` included, `pollFetch(` not). Comments are stripped first. */
export function bareFetchInTimedHook(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\bsetInterval\s*\(/.test(code) && /(?<![\w$])fetch\s*\(/.test(code);
}

/** True when the source calls `pollFetch(` and runs a timer (`setInterval(` or `startVisiblePoll(`): a poll. Comments are stripped first. */
export function isPoll(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /(?<![\w$])pollFetch\s*\(/.test(code) && /\b(setInterval|startVisiblePoll)\s*\(/.test(code);
}

/**
 * Polls allowed to run their timer outside `startVisiblePoll`, each with the reason. An entry is only for a poll that applies the hidden-tab rule by another
 * route, and its reason names that route. A long interval is not a reason: a slow poll in a forgotten tab still asks for ever.
 */
const HIDDEN_POLL_ALLOWED: Record<string, string> = {
  'hooks/useGitStats.ts': 'scheduled by gitPoll.ts, which applies the same hidden-tab rules plus schedule reporting (visiblePoll.ts header)',
  'hooks/useRoutineRuns.ts': 'its own tick skips the poll while document.visibilityState is not visible',
  'hooks/useRoutines.ts': 'its own tick skips the poll while document.visibilityState is not visible',
};

/** The six Sessions-side polls the hand list named before #769, plus the drawer row it missed: the derivation must find every one. */
const KNOWN_POLLS = ['hooks/useSessions.ts', 'hooks/useSessionChat.ts', 'hooks/useSessionDetail.ts', 'hooks/useSessionSpend.ts', 'hooks/usePullRequest.ts',
  'hooks/usePendingReply.ts', 'hooks/useSessionRow.ts'];

/** True when the source schedules through `startVisiblePoll(` and runs no bare `setInterval(`. Comments are stripped first. */
export function pollsWhileVisible(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\bstartVisiblePoll\s*\(/.test(code) && !/\bsetInterval\s*\(/.test(code);
}

/** Files (relative to `client/src/`) allowed a bare `fetch(` outside any timer, each with the reason. A new entry needs one as concrete. */
const BARE_FETCH_ALLOWED: Record<string, string> = {};

/** True when the source calls `fetch` directly anywhere (`window.fetch(` included; `boundedFetch(`, `pollFetch(`, `postWrite(` not). Comments are stripped first. */
export function bareFetch(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /(?<![\w$])fetch\s*\(/.test(code);
}

/**
 * Files (relative to `client/src/`) that run a timer and call `boundedFetch(`, each with the reason. A file that polls through `pollFetch` and also makes a
 * one-shot `boundedFetch` is a fair entry; a poll is not.
 */
const TIMED_BOUNDED_ALLOWED: Record<string, string> = {};

/** True when the source runs a timer (`setInterval(` or `startVisiblePoll(`) and also calls `boundedFetch(`. Comments are stripped first. */
export function timedBoundedFetch(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\b(setInterval|startVisiblePoll)\s*\(/.test(code) && /(?<![\w$])boundedFetch\s*\(/.test(code);
}

/**
 * True when the source polls through `createPollSeq(` and writes through `postWrite(` but never forces a read (`next(true)` or `next(force)`): an answer the
 * server sent before the write can then land after it and put the old state back. Comments are stripped first.
 */
export function writeWithoutForcedRead(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /\bcreatePollSeq\s*\(/.test(code) && /\bpostWrite\s*\(/.test(code) && !/\bnext\(\s*(true|force)\s*\)/.test(code);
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

  // `.tsx` too: a hook that renders a provider (useSettings.tsx, useConfigsScope.tsx) can poll like any other, and components are .tsx.
  const files = scannedFiles();

  r(test('the scan reads .tsx hooks as well as .ts ones, and components in nested folders', () => {
    const tsx = fs.readdirSync(HOOKS).filter(n => n.endsWith('.tsx'));
    assert.ok(tsx.length > 0, 'no .tsx hook left in client/src/hooks — drop this case');
    for (const n of tsx) assert.ok(files.includes(`hooks/${n}`), `hooks/${n} is never scanned`);
    assert.ok(files.includes('components/routines/JobDrawer.tsx'), 'components/routines/JobDrawer.tsx is never scanned — the scan misses nested components');
  }));

  r(test('every hook or component that calls setInterval polls through pollFetch or is allowlisted with a reason', () => {
    const bad = files.filter(n => !(n in ALLOWED) && bareFetchInTimedHook(read(n)));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a timed poll calls a bare fetch — use pollFetch with createPollSeq (client/src/lib/pollSeq.ts), or add the file to ALLOWED in ` +
      'test/guards/poll-hooks.test.ts with a reason');
  }));

  r(test('every allowlist entry still names a file that runs a timer and fetches (no dead entries)', () => {
    for (const n of Object.keys(ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(bareFetchInTimedHook(read(n)), `${n} is allowlisted but no longer needs it`);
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

  r(test('the poll scanner needs pollFetch and a timer: a clock-only interval and an untimed pollFetch are no poll', () => {
    assert.strictEqual(isPoll(`setInterval(poll, 3000);\nawait pollFetch('/x');`), true);
    assert.strictEqual(isPoll(`const stop = startVisiblePoll({ poll });\nawait pollFetch('/x');`), true);
    assert.strictEqual(isPoll(`setInterval(() => setNow(Date.now()), 1000);`), false);
    assert.strictEqual(isPoll(`await pollFetch('/x');`), false);
    assert.strictEqual(isPoll(`setInterval(poll, 3000);\n// was pollFetch('/x')`), false);
  }));

  const polls = files.filter(n => isPoll(read(n)));

  r(test('the derived poll set holds every known Sessions-side poll (the derivation is not vacuous)', () => {
    const missing = KNOWN_POLLS.filter(n => !polls.includes(n));
    assert.deepStrictEqual(missing, [], `${missing.join(', ')}: no longer read as a poll — the derivation (isPoll) is broken, or the file moved`);
  }));

  r(test('every poll schedules through startVisiblePoll and calls no setInterval, or is allowlisted with the other route it takes', () => {
    const bad = polls.filter(n => !(n in HIDDEN_POLL_ALLOWED) && !pollsWhileVisible(read(n)));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a poll must pause while the tab is hidden — schedule it with startVisiblePoll (client/src/lib/visiblePoll.ts), not a bare ` +
      'setInterval, or add it to HIDDEN_POLL_ALLOWED in test/guards/poll-hooks.test.ts only if it applies the hidden-tab rule by another route (a long ' +
      'interval is not a reason)');
  }));

  r(test('every HIDDEN_POLL_ALLOWED entry still names a poll that does not schedule through startVisiblePoll (no dead entries)', () => {
    for (const n of Object.keys(HIDDEN_POLL_ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(polls.includes(n), `${n} is allowlisted but is no longer a poll`);
      assert.ok(!pollsWhileVisible(read(n)), `${n} is allowlisted but now schedules through startVisiblePoll — drop the entry`);
    }
  }));

  r(test('the bare-fetch scanner flags fetch and window.fetch, and passes boundedFetch, pollFetch, postWrite and a commented fetch', () => {
    assert.strictEqual(bareFetch(`await fetch('/x');`), true);
    assert.strictEqual(bareFetch(`await window.fetch('/x');`), true);
    assert.strictEqual(bareFetch(`await boundedFetch('/x');`), false);
    assert.strictEqual(bareFetch(`await pollFetch('/x');`), false);
    assert.strictEqual(bareFetch(`await postWrite('/x', { token, body });`), false);
    assert.strictEqual(bareFetch(`// was fetch('/x')\n/* fetch('/y') */\nawait boundedFetch('/x');`), false);
  }));

  r(test('no hook or component calls a bare fetch: every GET goes through boundedFetch or pollFetch, every write through postWrite', () => {
    const bad = files.filter(n => !(n in BARE_FETCH_ALLOWED) && bareFetch(read(n)));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a bare fetch has no timeout, so a stalled server leaves the view loading for good — use boundedFetch (client/src/lib/pollSeq.ts), ` +
      'or add the file to BARE_FETCH_ALLOWED in test/guards/poll-hooks.test.ts with a reason');
  }));

  r(test('every bare-fetch allowlist entry still names a file that calls a bare fetch (no dead entries)', () => {
    for (const n of Object.keys(BARE_FETCH_ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(bareFetch(read(n)), `${n} is allowlisted but no longer needs it`);
    }
  }));

  r(test('the timed-boundedFetch scanner flags either timer beside boundedFetch, and passes an untimed one, pollFetch and a commented one', () => {
    assert.strictEqual(timedBoundedFetch(`setInterval(load, 3000);\nawait boundedFetch('/x');`), true);
    assert.strictEqual(timedBoundedFetch(`const stop = startVisiblePoll({ poll });\nawait boundedFetch('/x');`), true);
    assert.strictEqual(timedBoundedFetch(`await boundedFetch('/x');`), false);
    assert.strictEqual(timedBoundedFetch(`setInterval(tick, 1000);\nawait pollFetch('/x');`), false);
    assert.strictEqual(timedBoundedFetch(`setInterval(tick, 1000);\n// was boundedFetch('/x')`), false);
  }));

  r(test('no hook or component runs a timer beside boundedFetch: a timed request goes through pollFetch', () => {
    const bad = files.filter(n => !(n in TIMED_BOUNDED_ALLOWED) && timedBoundedFetch(read(n)));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a timer beside boundedFetch is a poll without the skip rule — use pollFetch with createPollSeq (client/src/lib/pollSeq.ts), or ` +
      'list the file in TIMED_BOUNDED_ALLOWED in test/guards/poll-hooks.test.ts with a reason');
  }));

  r(test('every TIMED_BOUNDED_ALLOWED entry still names a file that runs a timer beside boundedFetch (no dead entries)', () => {
    for (const n of Object.keys(TIMED_BOUNDED_ALLOWED)) {
      assert.ok(files.includes(n), `${n} is allowlisted but no longer exists`);
      assert.ok(timedBoundedFetch(read(n)), `${n} is allowlisted but no longer needs it`);
    }
  }));

  r(test('the forced-read scanner flags a poll that writes and never forces, and passes a forced read, a poll alone and a write alone', () => {
    assert.strictEqual(writeWithoutForcedRead(`const seq = createPollSeq();\nseq.next(false);\nawait postWrite('/x', { token, body });`), true);
    assert.strictEqual(writeWithoutForcedRead(`const seq = createPollSeq();\nseq.next(false); // not next(true)\nawait postWrite('/x', { token, body });`), true);
    assert.strictEqual(writeWithoutForcedRead(`const seq = createPollSeq();\nseq.next(force);\nawait postWrite('/x', { token, body });`), false);
    assert.strictEqual(writeWithoutForcedRead(`const seq = createPollSeq();\nseq.next(true);\nawait postWrite('/x', { token, body });`), false);
    assert.strictEqual(writeWithoutForcedRead(`const seq = createPollSeq();\nseq.next(false);`), false);
    assert.strictEqual(writeWithoutForcedRead(`await postWrite('/x', { token, body });`), false);
  }));

  r(test('every hook that polls through createPollSeq and writes through postWrite forces a read, so an old poll cannot undo the write', () => {
    const both = files.filter(n => /\bcreatePollSeq\s*\(/.test(read(n)) && /\bpostWrite\s*\(/.test(read(n)));
    assert.ok(both.includes('hooks/usePendingReply.ts'), 'usePendingReply.ts no longer polls and writes — the scan is broken, or the file moved');
    const bad = files.filter(n => writeWithoutForcedRead(read(n)));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: a poll sent before the write can answer after it and put the old state back — call next(true) once the write is accepted, as ` +
      'client/src/hooks/useRemoteAnswer.ts does');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
