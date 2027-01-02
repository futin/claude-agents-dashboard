import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dirCacheStats, resetDirCache } from '../../server/lib/dir-cache.js';
import { copyTarget } from '../../server/lib/resume-target.js';
import * as scan from '../../server/lib/scan.js';
import { resetTranscriptMemo, setWarmSliceMs, transcriptMemoStats } from '../../server/lib/transcript.js';
import { DEFAULTS, parseEnv, toPosInt, loadConfig, isDockerContainer } from '../../server/lib/config.js';
import { refreshCwd } from '../../server/lib/token-refresh.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { holdKind, type HoldKind } from '../../client/src/lib/holds.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function atest(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

interface Spec {
  dirName: string;
  id: string;
  records: unknown[];
  mtimeMs?: number;
}

// Build a fake ~/.claude/projects root with project dirs + transcripts.
function makeRoot(specs: Spec[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-root-'));
  specs.forEach(spec => {
    const dir = path.join(root, spec.dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, spec.id + '.jsonl');
    fs.writeFileSync(file, spec.records.map(r => JSON.stringify(r)).join('\n'));
    if (spec.mtimeMs) {
      const t = spec.mtimeMs / 1000;
      fs.utimesSync(file, t, t);
    }
  });
  return root;
}

function usageRec(tokens: number) {
  return { message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: tokens } } };
}
function toolRec(name: string, input: unknown) {
  return { message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', name, input }] } };
}
function metaRec(cwd: string, branch: string) {
  return { cwd, gitBranch: branch, version: '2.1.0', timestamp: '2026-07-01T09:00:00Z', type: 'user' };
}
/** A conversational record stamped with the CLI entrypoint, as real ones are. */
function entryRec(entrypoint: string) {
  return { ...assistantDone(), type: 'assistant', entrypoint };
}
function assistantDone() {
  return { message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1000 } } };
}
function assistantPending() {
  return { message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'x' } }], usage: { input_tokens: 1000 } } };
}
function assistantQuestion() {
  return { message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: [] } }], usage: { input_tokens: 1000 } } };
}

/** Stamp a top-level timestamp on a record (real transcripts carry rec.timestamp). */
function at(rec: any, iso: string) {
  return { ...rec, timestamp: iso };
}

export async function run(): Promise<number> {
  console.log('\n=== config.ts ===\n');
  let p = 0, f = 0;

  if (test('parseEnv handles comments, quotes, blanks', () => {
    const e = parseEnv('# c\nPORT=4000\nMAX_SESSIONS="7"\n\nBAD\nACTIVE_WINDOW_MIN=3');
    assert.strictEqual(e.PORT, '4000');
    assert.strictEqual(e.MAX_SESSIONS, '7');
    assert.strictEqual(e.ACTIVE_WINDOW_MIN, '3');
    assert.strictEqual(e.BAD, undefined);
  })) p++; else f++;

  if (test('toPosInt coerces / falls back', () => {
    assert.strictEqual(toPosInt('5', 1), 5);
    assert.strictEqual(toPosInt('0', 9), 9);
    assert.strictEqual(toPosInt('x', 9), 9);
    assert.strictEqual(toPosInt(undefined, 9), 9);
  })) p++; else f++;

  if (test('loadConfig applies defaults when no .env', () => {
    const c = loadConfig({ envPath: '/no/such/.env' });
    assert.strictEqual(c.port, 4173);
    assert.strictEqual(c.maxSessions, 5);
  })) p++; else f++;

  // bug-4: a shipped template that restates a default is a second copy of that
  // default, and copies drift. `.env.example` says to copy it verbatim and
  // the compose files ship their `environment:` blocks as-is, so every literal
  // any of them sets must already BE the default — otherwise using them as
  // instructed silently changes behaviour. Guards the class, not one knob.
  const assertMatchesDefaults = (label: string, active: Record<string, string>) => {
    const keys = Object.keys(active);
    assert.ok(keys.length > 0, `${label} has no active settings to check`);
    keys.forEach(k => {
      assert.ok(k in DEFAULTS, `${label} sets ${k}, which has no entry in DEFAULTS`);
      assert.strictEqual(
        active[k], String((DEFAULTS as Record<string, unknown>)[k]),
        `${label} ${k}=${active[k]} disagrees with DEFAULTS.${k}`
      );
    });
  };

  if (test('.env.example active lines match DEFAULTS', () => {
    const text = fs.readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
    assertMatchesDefaults('.env.example', parseEnv(text));
  })) p++; else f++;

  /** The items of every `<key>:` list in a compose file, comments and quotes stripped. */
  const composeList = (text: string, key: string): string[] => {
    const items: string[] = [];
    let inside = false;
    text.split('\n').forEach(line => {
      const bare = line.replace(/(^|\s)#.*$/, '').trim();
      if (bare === '') return;
      if (!bare.startsWith('-')) inside = bare === `${key}:`;
      else if (inside) items.push(bare.slice(1).trim().replace(/^(['"])(.*)\1$/, '$2'));
    });
    return items;
  };

  // A published container port nothing listens on is a page that never answers, and the dev image reads the repo's `.env`, so a port the compose file does
  // not set itself can move under it (#1063).
  for (const file of ['docker-compose.yml', 'docker-compose.dev.yml']) {
    if (test(`${file}: environment literals match DEFAULTS, and every published container port is one the file sets`, () => {
      const text = fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      const active: Record<string, string> = {};
      composeList(text, 'environment').forEach(item => {
        // `KEY=value` only. Bare `KEY` pass-throughs and `${...}` interpolations name no literal, so there is nothing to drift.
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(item);
        if (m && !m[2].includes('${')) active[m[1]] = m[2];
      });
      assertMatchesDefaults(file, active);

      const published = composeList(text, 'ports').map(item => item.split(':').pop() ?? '');
      assert.ok(published.length > 0, `${file} publishes no port`);
      const set = [active.PORT, active.WEB_PORT];
      published.forEach(port => assert.ok(set.includes(port), `${file} publishes container port ${port}, which is neither its PORT nor its WEB_PORT`));
    })) p++; else f++;
  }

  if (test('loadConfig: skipProcScan defaults to Docker detection, SKIP_PROC_SCAN overrides', () => {
    const wasEnv = process.env.SKIP_PROC_SCAN;
    delete process.env.SKIP_PROC_SCAN;
    try {
      // The default is whatever detection says, so this holds on a host and inside a container alike.
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).skipProcScan, isDockerContainer());
      process.env.SKIP_PROC_SCAN = 'true';
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).skipProcScan, true);
      // The mirror of `=true`: the only case that proves the override beats detection inside a container.
      process.env.SKIP_PROC_SCAN = 'false';
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).skipProcScan, false);
    } finally {
      if (wasEnv === undefined) delete process.env.SKIP_PROC_SCAN;
      else process.env.SKIP_PROC_SCAN = wasEnv;
    }
  })) p++; else f++;

  if (test('isDockerContainer: true when the marker file exists, false when it does not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-marker-'));
    try {
      const marker = path.join(dir, '.dockerenv');
      fs.writeFileSync(marker, '');
      assert.strictEqual(isDockerContainer(marker), true);
      assert.strictEqual(isDockerContainer(path.join(dir, 'missing')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })) p++; else f++;

  // An unset DASHBOARD_PUBLIC_URL must stay empty, not become a localhost guess.
  // It used to default to `http://localhost:<port>`, which made `clickUrl`'s
  // "no URL → no Click header" guard and `sendTest`'s "you never set this"
  // warning both unreachable: a push carried a link only the server's own
  // machine could open, and the test button called that configured.
  if (test('loadConfig: publicUrl is empty unless DASHBOARD_PUBLIC_URL is set', () => {
    const was = process.env.DASHBOARD_PUBLIC_URL;
    delete process.env.DASHBOARD_PUBLIC_URL;
    try {
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).publicUrl, '');
    } finally {
      if (was === undefined) delete process.env.DASHBOARD_PUBLIC_URL;
      else process.env.DASHBOARD_PUBLIC_URL = was;
    }
  })) p++; else f++;

  if (test('loadConfig: DASHBOARD_PUBLIC_URL is trimmed and loses trailing slashes', () => {
    const was = process.env.DASHBOARD_PUBLIC_URL;
    process.env.DASHBOARD_PUBLIC_URL = '  https://dash.example:4173//  ';
    try {
      assert.strictEqual(
        loadConfig({ envPath: '/no/such/.env' }).publicUrl,
        'https://dash.example:4173'
      );
    } finally {
      if (was === undefined) delete process.env.DASHBOARD_PUBLIC_URL;
      else process.env.DASHBOARD_PUBLIC_URL = was;
    }
  })) p++; else f++;

  if (test('loadConfig: BACKLOG_BOARD_URL is empty when unset, else trimmed without trailing slashes', () => {
    const was = process.env.BACKLOG_BOARD_URL;
    try {
      delete process.env.BACKLOG_BOARD_URL;
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).backlogBoardUrl, '');
      process.env.BACKLOG_BOARD_URL = '  http://localhost:4300//  ';
      assert.strictEqual(loadConfig({ envPath: '/no/such/.env' }).backlogBoardUrl, 'http://localhost:4300');
    } finally {
      if (was === undefined) delete process.env.BACKLOG_BOARD_URL;
      else process.env.BACKLOG_BOARD_URL = was;
    }
  })) p++; else f++;

  console.log('\n=== scan.ts ===\n');

  if (test('decodeProjectName fallback basename', () => {
    assert.strictEqual(scan.decodeProjectName('-Users-me-Documents-ECC'), 'ECC');
  })) p++; else f++;

  if (test('scanSessions ranks by recency, caps at maxSessions', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-old', id: 'old', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/old', 'main'), usageRec(1000)] },
      { dirName: '-a-mid', id: 'mid', mtimeMs: now - 10 * 60 * 1000, records: [metaRec('/a/mid', 'dev'), usageRec(2000)] },
      { dirName: '-a-new', id: 'new', mtimeMs: now - 60 * 1000, records: [metaRec('/a/new', 'main'), toolRec('Bash', { description: 'go' }), usageRec(3000)] }
    ]);
    const out = scan.scanSessions({ maxSessions: 2, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions.length, 2);
    assert.strictEqual(out.sessions[0].project, 'new');   // newest first
    assert.strictEqual(out.sessions[1].project, 'mid');
    assert.strictEqual(out.maxSessions, 2);
  })) p++; else f++;

  // Two newest in `busy`, the oldest in `quiet`: a cap of 2 leaves `quiet` out of the unfiltered rows, which is the bug the filter exists for.
  function projectRoot(now: number): string {
    return makeRoot([
      { dirName: '-a-busy', id: 'b1', mtimeMs: now - 60 * 1000, records: [metaRec('/a/busy', 'main'), usageRec(1000)] },
      { dirName: '-a-busy', id: 'b2', mtimeMs: now - 2 * 60 * 1000, records: [metaRec('/a/busy', 'main'), usageRec(1000)] },
      { dirName: '-a-quiet', id: 'q1', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/quiet', 'main'), usageRec(1000)] },
      // No cwd anywhere: the head read cannot name it, so the parsed row (dirName fallback) has to.
      { dirName: '-x-nocwd', id: 'n1', mtimeMs: now - 2 * 60 * 60 * 1000, records: [usageRec(1000)] }
    ]);
  }
  const projCfg = { maxSessions: 2, activeWindowMin: 5, lookbackHours: 24 };

  if (test('scanSessions project filter is applied before the cap, not after', () => {
    const now = 1_700_000_000_000;
    const root = projectRoot(now);
    const all = scan.scanSessions(projCfg, { root, now, skipProcScan: true });
    assert.deepStrictEqual(all.sessions.map(s => s.id), ['b1', 'b2'], 'precondition: quiet is past the cap unfiltered');
    const quiet = scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['quiet']) });
    assert.deepStrictEqual(quiet.sessions.map(s => s.id), ['q1']);
    const both = scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['quiet', 'nocwd']) });
    assert.deepStrictEqual(both.sessions.map(s => s.id), ['q1', 'n1']);
  })) p++; else f++;

  if (test('scanSessions project filter: unknown-project transcripts do not use up the matching pool', () => {
    const now = 1_700_000_000_000;
    const unknowns = [1, 2, 3, 4].map(i => ({ dirName: '-x-nocwd', id: `u${i}`, mtimeMs: now - i * 60 * 1000, records: [usageRec(1000)] }));
    const root = makeRoot([
      ...unknowns,
      { dirName: '-a-busy', id: 'b1', mtimeMs: now - 10 * 60 * 1000, records: [metaRec('/a/busy', 'main'), usageRec(1000)] },
      { dirName: '-a-busy', id: 'b2', mtimeMs: now - 11 * 60 * 1000, records: [metaRec('/a/busy', 'main'), usageRec(1000)] }
    ]);
    const busy = scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['busy']) });
    assert.deepStrictEqual(busy.sessions.map(s => s.id), ['b1', 'b2']);
    // mirror: unfiltered, the first four by mtime are the pool, as before
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true }).sessions.map(s => s.id), ['u1', 'u2']);
    // mirror: the unknowns still resolve on parse
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['nocwd']) }).sessions.map(s => s.id), ['u1', 'u2']);
  })) p++; else f++;

  if (test('scanSessions project filter: an empty set filters nothing', () => {
    const now = 1_700_000_000_000;
    const out = scan.scanSessions(projCfg, { root: projectRoot(now), now, skipProcScan: true, projects: new Set() });
    assert.deepStrictEqual(out.sessions.map(s => s.id), ['b1', 'b2']);
  })) p++; else f++;

  if (test('scanSessions project filter: a head with no cwd is settled by the parsed row, both ways', () => {
    const now = 1_700_000_000_000;
    const root = projectRoot(now);
    const busy = scan.scanSessions({ ...projCfg, maxSessions: 5 }, { root, now, skipProcScan: true, projects: new Set(['busy']) });
    assert.deepStrictEqual(busy.sessions.map(s => s.id), ['b1', 'b2'], 'the unknown-head candidate is parsed, then dropped as nocwd');
    const nocwd = scan.scanSessions({ ...projCfg, maxSessions: 5 }, { root, now, skipProcScan: true, projects: new Set(['nocwd']) });
    assert.deepStrictEqual(nocwd.sessions.map(s => s.id), ['n1']);
  })) p++; else f++;

  if (test('scanSessions projects lists every project in the lookback, filtered or not, past the cap', () => {
    const now = 1_700_000_000_000;
    const root = projectRoot(now);
    // nocwd is named only by its parsed row, so it is listed only while it is a row: the head read has nothing to offer.
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true }).projects, ['busy', 'quiet']);
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['quiet']) }).projects, ['busy', 'quiet']);
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true, projects: new Set(['nocwd']) }).projects, ['busy', 'nocwd', 'quiet']);
  })) p++; else f++;

  if (test('scanSessions projects: a transcript that writes its first cwd later is listed once it has', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([{ dirName: '-a-late', id: 'l1', mtimeMs: now - 60 * 1000, records: [{ type: 'queue-operation' }] }]);
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true }).projects, []);
    const file = path.join(root, '-a-late', 'l1.jsonl');
    fs.appendFileSync(file, '\n' + JSON.stringify(metaRec('/a/late', 'main')));
    const t = (now - 30 * 1000) / 1000;
    fs.utimesSync(file, t, t);
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, skipProcScan: true }).projects, ['late'], 'a null head was not cached');
  })) p++; else f++;

  if (test('scanSessions projects folds a worktree into its repo and leaves out a Claude-owned dir', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-repo', id: 'm1', mtimeMs: now - 60 * 1000, records: [metaRec('/a/repo', 'main'), usageRec(1000)] },
      { dirName: '-a-repo-wt', id: 'w1', mtimeMs: now - 2 * 60 * 1000, records: [metaRec('/a/repo/.claude/worktrees/wt-1a2b3c', 'main'), usageRec(1000)] },
      { dirName: '-scratch-ws', id: 's1', mtimeMs: now - 3 * 60 * 1000, records: [metaRec('/scratch/ws-9f8e7d', 'main'), usageRec(1000)] }
    ]);
    const opts = { root, now, skipProcScan: true, claudeRoots: ['/scratch'] };
    const all = scan.scanSessions({ ...projCfg, maxSessions: 5 }, opts);
    assert.deepStrictEqual(all.projects, ['repo']);
    assert.deepStrictEqual(all.sessions.map(s => s.id), ['m1', 'w1', 's1'], 'every session still shows under All projects');
    const picked = scan.scanSessions({ ...projCfg, maxSessions: 5 }, { ...opts, projects: new Set(['repo']) });
    assert.deepStrictEqual(picked.sessions.map(s => s.id), ['m1', 'w1'], 'the repo chip brings its worktree');
    assert.deepStrictEqual(scan.scanSessions({ ...projCfg, maxSessions: 5 }, { ...opts, projects: new Set(['wt-1a2b3c']) }).sessions, []);
  })) p++; else f++;

  if (test('scanSessions rows carry pickerProject: the folder, the repo for a worktree, null for a Claude-owned dir', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-repo', id: 'm1', mtimeMs: now - 60 * 1000, records: [metaRec('/a/repo', 'main'), usageRec(1000)] },
      { dirName: '-a-repo-wt', id: 'w1', mtimeMs: now - 2 * 60 * 1000, records: [metaRec('/a/repo/.claude/worktrees/wt-1a2b3c', 'main'), usageRec(1000)] },
      { dirName: '-scratch-ws', id: 's1', mtimeMs: now - 3 * 60 * 1000, records: [metaRec('/scratch/ws-9f8e7d', 'main'), usageRec(1000)] }
    ]);
    const out = scan.scanSessions({ ...projCfg, maxSessions: 5 }, { root, now, skipProcScan: true, claudeRoots: ['/scratch'] });
    assert.deepStrictEqual(out.sessions.map(s => [s.id, s.pickerProject]), [['m1', 'repo'], ['w1', 'repo'], ['s1', null]]);
    for (const s of out.sessions) assert.ok(s.pickerProject === null || out.projects!.includes(s.pickerProject!), `${s.id} is offered by projects`);
  })) p++; else f++;

  if (test('scanSessions projects leaves out the token-refresh cwd', () => {
    const now = 1_700_000_000_000;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const root = makeRoot([
      { dirName: '-refresh', id: 'r1', mtimeMs: now - 60 * 1000, records: [metaRec(refreshCwd(home), 'main'), usageRec(1000)] },
      { dirName: '-a-real', id: 'x1', mtimeMs: now - 2 * 60 * 1000, records: [metaRec('/a/real', 'main'), usageRec(1000)] }
    ]);
    assert.deepStrictEqual(scan.scanSessions(projCfg, { root, now, homeDir: home, skipProcScan: true }).projects, ['real']);
  })) p++; else f++;

  if (test('sessionFromRef builds the same row scanSessions lists for the same transcript', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-row', id: 'row', mtimeMs: now - 60 * 1000, records: [metaRec('/a/row', 'main'), toolRec('Bash', { description: 'go' }), usageRec(3000)] },
      { dirName: '-a-done', id: 'done', mtimeMs: now - 120 * 1000, records: [metaRec('/a/done', 'dev'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true, lessons: null });
    assert.strictEqual(out.sessions.length, 2);
    for (const listed of out.sessions) {
      const ref = scan.findTranscript(root, listed.id);
      assert.ok(ref, listed.id);
      assert.deepStrictEqual(scan.sessionFromRef(ref, { now, activeWindowMin: 5, liveCwds: null, lessons: null, scanSkips: true }), listed);
    }
  })) p++; else f++;

  // launchRowIds — the unfiltered "does this launch make a row yet?" read that adoption uses (#471).
  {
    const root = makeRoot([
      { dirName: '-a-launched', id: 'talked', records: [{ ...metaRec('/a/launched', 'main'), message: { role: 'user', content: 'go' } }, assistantDone()] },
      { dirName: '-a-launched', id: 'stub', records: [{ type: 'queue-operation' }, metaRec('/a/launched', 'main')] }
    ]);
    if (test('launchRowIds returns an id whose transcript has a user and an assistant message', () => {
      assert.deepStrictEqual(scan.launchRowIds(['talked'], { root, refs: scan.listTranscripts(root) }), ['talked']);
    })) p++; else f++;
    if (test('launchRowIds leaves out an id whose transcript has no conversational message (the scanSkips gate)', () => {
      assert.deepStrictEqual(scan.launchRowIds(['stub', 'talked'], { root, refs: scan.listTranscripts(root) }), ['talked']);
    })) p++; else f++;
    if (test('launchRowIds leaves out an id with no transcript on disk', () => {
      assert.deepStrictEqual(scan.launchRowIds(['nowhere'], { root, refs: scan.listTranscripts(root) }), []);
    })) p++; else f++;
    if (test('launchRowIds of no ids is [] and reads nothing', () => {
      const refs = scan.listTranscripts(root);
      assert.deepStrictEqual(scan.launchRowIds([], { root: path.join(root, 'no-such-dir'), refs }), []);
    })) p++; else f++;
    if (test('launchRowIds never walks: an empty listing adopts nothing though the transcript is on disk', () => {
      assert.ok(fs.existsSync(path.join(root, '-a-launched', 'talked.jsonl')));
      assert.deepStrictEqual(scan.launchRowIds(['talked'], { root, refs: [] }), []);
    })) p++; else f++;
    if (test('launchRowIds resolves from a given listing without walking the root', () => {
      const refs = scan.listTranscripts(root);
      assert.deepStrictEqual(scan.launchRowIds(['talked'], { root: path.join(root, 'no-such-dir'), refs }), ['talked']);
    })) p++; else f++;
  }

  if (test('scanSessions: Session.tasks folds a transcript\'s task calls; no task records → null', () => {
    const now = 1_700_000_000_000;
    const taskCall = (id: string, name: string, input: unknown) =>
      ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    const taskResult = (id: string, toolUseResult: unknown) =>
      ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult });
    const root = makeRoot([
      {
        dirName: '-a-tasks', id: 'tasks', mtimeMs: now - 60 * 1000,
        records: [
          metaRec('/a/tasks', 'main'),
          taskCall('c1', 'TaskCreate', { subject: 'First', description: 'd' }), taskResult('c1', { task: { id: '1', subject: 'First' } }),
          taskCall('c2', 'TaskCreate', { subject: 'Second', description: 'd' }), taskResult('c2', { task: { id: '2', subject: 'Second' } }),
          taskCall('u1', 'TaskUpdate', { taskId: '1', status: 'completed' }),
          taskResult('u1', { success: true, taskId: '1', updatedFields: ['status'], statusChange: { from: 'pending', to: 'completed' } }),
          // makeRoot leaves its last record unterminated and the fold defers such a line, so end on one that carries no task.
          assistantDone()
        ]
      },
      { dirName: '-a-plain', id: 'plain', mtimeMs: now - 120 * 1000, records: [metaRec('/a/plain', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    const byProject = (name: string) => out.sessions.find(s => s.project === name)!;
    const tasks = byProject('tasks').tasks;
    assert.ok(tasks);
    assert.deepStrictEqual(tasks.map(t => t.status), ['completed', 'pending']);
    assert.deepStrictEqual(tasks.map(t => t.subject), ['First', 'Second']);
    assert.strictEqual(byProject('plain').tasks, null);
    assert.strictEqual(byProject('tasks').taskPlan, null);
    assert.strictEqual(byProject('plain').taskPlan, null);
  })) p++; else f++;

  if (test('scanSessions: a session executing a plan gets the plan\'s rows and taskPlan, resolved against the launch dir', () => {
    const now = 1_700_000_000_000;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-plan-'));
    // A real directory: scan.ts hands the session's originCwd to the fold as the fallback a relative plan path resolves against.
    const project = path.join(base, 'planproj');
    fs.mkdirSync(path.join(project, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(project, 'docs', 'p.md'), '# p\n\n### Task 1: First\n\nx\n\n### Task 2: Second\n\ny\n');
    const bash = (id: string, command: string) =>
      ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const root = makeRoot([
      {
        dirName: '-a-planrun', id: 'planrun', mtimeMs: now - 60 * 1000,
        records: [
          metaRec(project, 'main'),
          bash('b1', 'W=.superpowers/sdd/p; printf \'# SDD ledger — plan: docs/p.md\\n\' > "$W/progress.md"'),
          bash('b2', 'W=.superpowers/sdd/p; printf \'Task 1: complete (abc1234)\\n\' >> "$W/progress.md"'),
          assistantDone()
        ]
      }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    const s = out.sessions.find(x => x.project === 'planproj')!;
    assert.strictEqual(s.taskPlan, 'p');
    assert.deepStrictEqual(s.tasks!.map(t => [t.subject, t.status]), [['First', 'completed'], ['Second', 'pending']]);
  })) p++; else f++;

  if (test('working (recent + unfinished) vs idle (stale + finished)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-hot', id: 'hot', mtimeMs: now - 60 * 1000, records: [metaRec('/a/hot', 'main'), assistantPending()] },
      { dirName: '-a-cold', id: 'cold', mtimeMs: now - 30 * 60 * 1000, records: [metaRec('/a/cold', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    const hot = out.sessions.find(s => s.project === 'hot')!;
    const cold = out.sessions.find(s => s.project === 'cold')!;
    assert.strictEqual(hot.status, 'working');
    assert.strictEqual(cold.status, 'idle');
    assert.strictEqual(out.totals.active, 1);
  })) p++; else f++;

  if (test('lookbackHours excludes stale transcripts', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-stale', id: 'stale', mtimeMs: now - 48 * 60 * 60 * 1000, records: [metaRec('/a/stale', 'main'), usageRec(1000)] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions.length, 0);
  })) p++; else f++;

  if (test('activity captured from newest tool_use', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-act', id: 'act', mtimeMs: now - 60 * 1000, records: [metaRec('/a/act', 'main'), usageRec(1000), toolRec('Task', { subagent_type: 'Explore', description: 'map' })] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].activity!.tool, 'Task');
    assert.strictEqual(out.sessions[0].activity!.detail, 'Explore: map');
  })) p++; else f++;

  if (test('status: unanswered question is blue even when recent (beats green)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-q', id: 'q', mtimeMs: now - 60 * 1000, records: [metaRec('/a/q', 'main'), assistantQuestion()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'question');
    assert.strictEqual(out.totals.active, 0); // 'question' is not counted as working
  })) p++; else f++;

  if (test('status: recent + pending tool = working (green)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-w', id: 'w', mtimeMs: now - 60 * 1000, records: [metaRec('/a/w', 'main'), assistantPending()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'working');
  })) p++; else f++;

  if (test('status: recent + finished turn = incomplete (your turn, not green)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-yt', id: 'yt', mtimeMs: now - 60 * 1000, records: [metaRec('/a/yt', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'incomplete');
    assert.strictEqual(out.totals.active, 0);
  })) p++; else f++;

  if (test('status: stale + unfinished turn = incomplete (yellow)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-i', id: 'i', mtimeMs: now - 30 * 60 * 1000, records: [metaRec('/a/i', 'main'), assistantPending()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'incomplete');
  })) p++; else f++;

  if (test('status: stale + end_turn = idle (gray)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-d', id: 'd', mtimeMs: now - 30 * 60 * 1000, records: [metaRec('/a/d', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'idle');
  })) p++; else f++;

  // #939: Esc ends the turn with a user record and nothing after it.
  const interruptRec = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };

  if (test('status: a turn interrupted with Esc = incomplete while recent, idle once stale, never working', () => {
    const now = 1_700_000_000_000;
    for (const [ageMin, want] of [[1, 'incomplete'], [30, 'idle']] as const) {
      const root = makeRoot([
        { dirName: '-a-esc', id: 'esc', mtimeMs: now - ageMin * 60 * 1000, records: [metaRec('/a/esc', 'main'), assistantPending(), interruptRec] }
      ]);
      const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
      assert.strictEqual(out.sessions[0].status, want, `${ageMin} min old`);
      assert.strictEqual(out.totals.active, 0);
    }
  })) p++; else f++;

  if (test('selection bump: fresh mtime + stale message ts is NOT working', () => {
    // Reproduces the reported bug: selecting a session in Claude Code appends
    // timestamp-less mode/last-prompt records that bump file mtime. An unfinished
    // turn whose last real message is old must stay stalled, not flip to green.
    const now = 1_700_000_000_000;
    const staleTs = new Date(now - 30 * 60 * 1000).toISOString(); // last message 30m ago
    const root = makeRoot([
      {
        dirName: '-a-sel', id: 'sel',
        mtimeMs: now - 2 * 1000,           // just "selected" → mtime fresh
        records: [metaRec('/a/sel', 'main'), at(assistantPending(), staleTs), { type: 'mode' }, { type: 'last-prompt' }]
      }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'incomplete'); // stale + unfinished, NOT working
    assert.strictEqual(out.totals.active, 0);
  })) p++; else f++;

  if (test('recency tracks message ts, not mtime: recent message + stale mtime = working', () => {
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 30 * 1000).toISOString(); // message 30s ago
    const root = makeRoot([
      {
        dirName: '-a-live', id: 'live',
        mtimeMs: now - 30 * 60 * 1000,     // mtime stale, but the message is fresh
        records: [metaRec('/a/live', 'main'), at(assistantPending(), freshTs)]
      }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].status, 'working');
    assert.strictEqual(out.totals.active, 1);
  })) p++; else f++;

  if (test('liveness: dead process (cwd not live) forces idle despite recent + pending', () => {
    // Reported bug: a cleaned/interrupted session's last record has no end_turn,
    // so it reads recent+pending = working forever. With no live process at its
    // cwd it must drop to idle.
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 30 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-dead', id: 'dead', mtimeMs: now - 30 * 1000, records: [metaRec('/a/dead', 'main'), at(assistantPending(), freshTs)] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set(['/a/other']) });
    assert.strictEqual(out.sessions[0].status, 'idle');
    assert.strictEqual(out.totals.active, 0);
  })) p++; else f++;

  if (test('liveness: dead process forces idle even over an unanswered question', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-dq', id: 'dq', mtimeMs: now - 60 * 1000, records: [metaRec('/a/dq', 'main'), assistantQuestion()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set() });
    assert.strictEqual(out.sessions[0].status, 'idle');
  })) p++; else f++;

  if (test('liveness: live cwd keeps working; null set fails open (no gating)', () => {
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 30 * 1000).toISOString();
    const specs = [{ dirName: '-a-lv', id: 'lv', mtimeMs: now - 30 * 1000, records: [metaRec('/a/lv', 'main'), at(assistantPending(), freshTs)] }];
    const live = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: makeRoot(specs), now, liveCwds: new Set(['/a/lv']) });
    assert.strictEqual(live.sessions[0].status, 'working');
    // null → probe disabled, existing behavior unchanged
    const nogate = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: makeRoot(specs), now, liveCwds: null });
    assert.strictEqual(nogate.sessions[0].status, 'working');
  })) p++; else f++;

  if (test('stoppedAt: a session this server stopped reads idle even while its cwd is live; a newer record lifts the mark', () => {
    // A Stop mid-turn leaves recent + pending. Another claude in the same cwd keeps the per-cwd liveness gate open, so without the mark the row reads
    // `working` for the whole active window and the drawer withholds resume.
    const now = 1_700_000_000_000;
    const lastTs = new Date(now - 30 * 1000).toISOString();
    const specs = [{ dirName: '-a-st', id: 'st', mtimeMs: now - 30 * 1000, records: [metaRec('/a/st', 'main'), at(assistantPending(), lastTs)] }];
    const opts = { root: makeRoot(specs), now, liveCwds: new Set(['/a/st']) };
    const cfgW = { maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 };
    assert.strictEqual(scan.scanSessions(cfgW, opts).sessions[0].status, 'working');
    const stopped = scan.scanSessions(cfgW, { ...opts, stoppedAt: new Map([['st', now - 20 * 1000]]) });
    assert.strictEqual(stopped.sessions[0].status, 'idle');
    assert.strictEqual(stopped.totals.active, 0);
    // The mark predates the last record: something wrote after the stop (a resume), so the mark says nothing about this turn.
    const resumed = scan.scanSessions(cfgW, { ...opts, stoppedAt: new Map([['st', now - 40 * 1000]]) });
    assert.strictEqual(resumed.sessions[0].status, 'working');
  })) p++; else f++;

  if (test('parsePsClaudePids: keeps every launcher whose basename is claude', () => {
    const psOut = [
      '  26947 /Users/x/Library/Application Support/Claude/claude-code/2.1.247/claude.app/Contents/MacOS/claude',
      '  70839 claude',
      '  75935 /Applications/Claude.app/Contents/MacOS/Claude',
      '  26946 /Applications/Claude.app/Contents/Helpers/disclaimer',
      '  99999 /usr/local/bin/claude-wrapper',
      '  88888 /opt/notclaude',
      '',
      '  12345'
    ].join('\n');
    assert.deepStrictEqual(scan.parsePsClaudePids(psOut), ['26947', '70839']);
  })) p++; else f++;

  if (test('parseLsofCwds: collects n-lines, normalizes trailing slash, ignores the rest', () => {
    const out = 'p123\nfcwd\nn/a/b\np456\nfcwd\nn/c/d/\n';
    assert.deepStrictEqual(scan.parseLsofCwds(out), new Set(['/a/b', '/c/d']));
    // a bare `n` carries no path; the length guard must keep it out
    assert.deepStrictEqual(scan.parseLsofCwds('p1\nfcwd\nn\n'), new Set());
    assert.deepStrictEqual(scan.parseLsofCwds(''), new Set());
  })) p++; else f++;

  if (test('composeLiveCwds: fails open on ps failure, zero pids, or lsof failure', () => {
    const psOut = '  111 claude\n  222 /opt/claude\n';
    assert.strictEqual(scan.composeLiveCwds(null, 'n/a/b\n'), null);          // ps failed
    assert.strictEqual(scan.composeLiveCwds('  333 /usr/bin/vim\n', 'n/a/b\n'), null); // no claude pid
    assert.strictEqual(scan.composeLiveCwds(psOut, null), null);              // lsof failed
    assert.strictEqual(scan.composeLiveCwds(psOut, 'p111\nfcwd\n'), null);     // lsof named no cwd
    assert.deepStrictEqual(
      scan.composeLiveCwds(psOut, 'p111\nfcwd\nn/a/b\np222\nfcwd\nn/c/d\n'),
      new Set(['/a/b', '/c/d'])
    );
  })) p++; else f++;

  if (test('usableLsofStdout: a non-zero exit keeps its stdout, a timeout kill discards it', () => {
    // lsof exits 1 on processes it can't inspect but still printed the rest —
    // that stdout is complete. A timeout kill truncates mid-stream, so its
    // stdout is a *short* list, and a short live set condemns live sessions.
    assert.strictEqual(scan.usableLsofStdout({ status: 1, stdout: 'n/a/b\n' }), 'n/a/b\n');
    assert.strictEqual(scan.usableLsofStdout({ status: 1, stdout: Buffer.from('n/a/b\n') }), 'n/a/b\n');
    assert.strictEqual(scan.usableLsofStdout({ status: 1, stdout: '' }), null);
    assert.strictEqual(scan.usableLsofStdout({ status: null, signal: 'SIGTERM', stdout: 'n/a/b\n' }), null);
    // a kill reported alongside a status is still a kill: truncated, not partial
    assert.strictEqual(scan.usableLsofStdout({ status: 1, signal: 'SIGKILL', stdout: 'n/a/b\n' }), null);
    assert.strictEqual(scan.usableLsofStdout({ code: 'ENOENT' }), null);   // lsof not installed
    assert.strictEqual(scan.usableLsofStdout(undefined), null);
  })) p++; else f++;

  if (test('usableLsofStdout: a real execFileSync timeout is discarded, output and all', () => {
    // Proves the error shape assumption against node itself, not a fabricated
    // object: the child must have written stdout AND then be killed by timeout.
    // The timeout is the child's whole budget to spawn `sh` and echo before the kill. 200ms lost that race on a loaded machine (~12% of calls with
    // a dozen suites running, the "did write stdout" premise then failing) — 2s is 0/180 under the same load and still well short of the sleep.
    let thrown: unknown;
    try {
      execFileSync('sh', ['-c', 'echo n/a/b; sleep 5'], { encoding: 'utf8', timeout: 2000 });
      throw new Error('expected the timeout to throw');
    } catch (e) { thrown = e; }
    const raw = (thrown as { stdout?: string }).stdout;
    assert.ok(raw && raw.includes('/a/b'), 'the killed child did write stdout first');
    assert.strictEqual(scan.usableLsofStdout(thrown), null);
  })) p++; else f++;

  if (test('liveness: a worktree session is live on its own cwd, not its parent repo', () => {
    // bug-12: native-installer sessions never entered the live set, so every
    // worktree session read idle. Exact per-cwd match is the intended granularity.
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 10 * 1000).toISOString();
    const specs = [{
      dirName: '-a-repo-worktrees-bug-4', id: 'wt', mtimeMs: now - 10 * 1000,
      records: [metaRec('/a/repo/.worktrees/bug-4', 'backlog/bug-4'), at(assistantPending(), freshTs)]
    }];
    const own = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root: makeRoot(specs), now, liveCwds: new Set(['/a/repo/.worktrees/bug-4']) });
    assert.strictEqual(own.sessions[0].status, 'working');
    const parentOnly = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root: makeRoot(specs), now, liveCwds: new Set(['/a/repo']) });
    assert.strictEqual(parentOnly.sessions[0].status, 'idle');
  })) p++; else f++;

  if (test('repo: a worktree row names its main checkout and keeps the worktree as project', () => {
    const now = 1_700_000_000_000;
    const ts = new Date(now - 10 * 1000).toISOString();
    const specs = [
      { dirName: '-a-repo--worktrees-bug-4', id: 'wt', mtimeMs: now - 10 * 1000, records: [metaRec('/a/repo/.worktrees/bug-4', 'backlog/bug-4'), at(assistantPending(), ts)] },
      { dirName: '-a-repo', id: 'main', mtimeMs: now - 20 * 1000, records: [metaRec('/a/repo', 'main'), at(assistantPending(), ts)] }
    ];
    const res = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: makeRoot(specs), now });
    const wt = res.sessions.find(s => s.id === 'wt')!;
    const main = res.sessions.find(s => s.id === 'main')!;
    assert.strictEqual(wt.project, 'bug-4');
    assert.strictEqual(wt.repo, 'repo');
    assert.strictEqual(main.project, 'repo');
    assert.strictEqual(main.repo, null);
  })) p++; else f++;

  if (test('folderGone: names the newest cwd once it is off disk, though the launch folder stands; absent on a row whose folder is there', () => {
    const now = 1_700_000_000_000;
    const ts = new Date(now - 10 * 1000).toISOString();
    const here = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-cwd-'));
    const wt = path.join(here, '.worktrees', 'gone');
    const specs = [
      { dirName: '-moved', id: 'moved', mtimeMs: now - 10 * 1000, records: [metaRec(here, 'main'), metaRec(wt, 'side'), at(assistantPending(), ts)] },
      { dirName: '-here', id: 'here', mtimeMs: now - 20 * 1000, records: [metaRec(here, 'main'), at(assistantPending(), ts)] }
    ];
    const res = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: makeRoot(specs), now });
    const row = (id: string) => res.sessions.find(s => s.id === id)!;
    assert.strictEqual(row('moved').projectPath, here);
    assert.deepStrictEqual(row('moved').folderGone, { path: wt, worktree: true });
    assert.strictEqual('folderGone' in row('here'), false);
    fs.rmSync(here, { recursive: true, force: true });
  })) p++; else f++;

  if (test('pendingIds: a held remote wait flags the row and turns it blue', () => {
    // The hook registers the wait during PreToolUse, so the transcript still ends
    // on a finished turn — only the store knows a question is open.
    const now = 1_700_000_000_000;
    const staleTs = new Date(now - 60 * 60 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-pq', id: 'pq', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/pq', 'main'), at(assistantDone(), staleTs)] }
    ]);
    const flagged = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, pendingIds: new Set(['pq']) });
    assert.strictEqual(flagged.sessions[0].status, 'question');   // would be idle on the transcript alone
    assert.strictEqual(flagged.sessions[0].remoteQuestion, true);
    assert.strictEqual(flagged.totals.active, 0);                 // question never counts as working
    // Omitted / null → nothing flagged, statuses exactly as before.
    const bare = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.strictEqual(bare.sessions[0].status, 'idle');
    assert.strictEqual(bare.sessions[0].remoteQuestion, false);
    const nulled = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, pendingIds: null });
    assert.strictEqual(nulled.sessions[0].remoteQuestion, false);
  })) p++; else f++;

  if (test('pendingIds: a held wait outranks the dead-process gate', () => {
    // lsof is per-cwd and can read "dead" for a session that is very much alive;
    // a socket held open by its hook is the stronger signal.
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-pd', id: 'pd', mtimeMs: now - 60 * 1000, records: [metaRec('/a/pd', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set(), pendingIds: new Set(['pd']) });
    assert.strictEqual(out.sessions[0].status, 'question');
    assert.strictEqual(out.sessions[0].remoteQuestion, true);
  })) p++; else f++;

  if (test('pendingIds: only the matching session id is flagged (no prefix match)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-p1', id: 'sess-one', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/p1', 'main'), assistantDone()] },
      { dirName: '-a-p2', id: 'sess-two', mtimeMs: now - 90 * 60 * 1000, records: [metaRec('/a/p2', 'main'), assistantDone()] }
    ]);
    // 'sess-' is a prefix of both ids and must match neither: the store is keyed
    // by the full session id the hook reported.
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, pendingIds: new Set(['sess-two', 'sess-']) });
    const byId = new Map(out.sessions.map(s => [s.id, s]));
    assert.strictEqual(byId.get('sess-one')!.remoteQuestion, false);
    assert.strictEqual(byId.get('sess-one')!.status, 'idle');
    assert.strictEqual(byId.get('sess-two')!.remoteQuestion, true);
    assert.strictEqual(byId.get('sess-two')!.status, 'question');
  })) p++; else f++;

  if (test('planIds: a held plan flags the row and turns it blue', () => {
    const now = 1_700_000_000_000;
    const staleTs = new Date(now - 60 * 60 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-pp', id: 'pp', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/pp', 'main'), at(assistantDone(), staleTs)] }
    ]);
    const flagged = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, planIds: new Set(['pp']) });
    assert.strictEqual(flagged.sessions[0].status, 'question');   // would be idle on the transcript alone
    assert.strictEqual(flagged.sessions[0].remotePlan, true);
    assert.strictEqual(flagged.sessions[0].remoteQuestion, false);
    assert.strictEqual(flagged.sessions[0].remoteReply, false);
    assert.strictEqual(flagged.totals.active, 0);
    const bare = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.strictEqual(bare.sessions[0].status, 'idle');
    assert.strictEqual(bare.sessions[0].remotePlan, false);
    const nulled = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, planIds: null });
    assert.strictEqual(nulled.sessions[0].remotePlan, false);
  })) p++; else f++;

  if (test('planIds: a held plan outranks the dead-process gate', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-ppd', id: 'ppd', mtimeMs: now - 60 * 1000, records: [metaRec('/a/ppd', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set(), planIds: new Set(['ppd']) });
    assert.strictEqual(out.sessions[0].status, 'question');
    assert.strictEqual(out.sessions[0].remotePlan, true);
    // Without the plan the same dead cwd reads idle — the gate really was in play.
    const gated = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set() });
    assert.strictEqual(gated.sessions[0].status, 'idle');
  })) p++; else f++;

  if (test('planIds: only the matching session id is flagged (no prefix match)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-pl1', id: 'plan-one', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/pl1', 'main'), assistantDone()] },
      { dirName: '-a-pl2', id: 'plan-two', mtimeMs: now - 90 * 60 * 1000, records: [metaRec('/a/pl2', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, planIds: new Set(['plan-two', 'plan-']) });
    const byId = new Map(out.sessions.map(s => [s.id, s]));
    assert.strictEqual(byId.get('plan-one')!.remotePlan, false);
    assert.strictEqual(byId.get('plan-one')!.status, 'idle');
    assert.strictEqual(byId.get('plan-two')!.remotePlan, true);
    assert.strictEqual(byId.get('plan-two')!.status, 'question');
  })) p++; else f++;

  if (test('messageIds: a held reply window flags the row and turns it blue', () => {
    const now = 1_700_000_000_000;
    const staleTs = new Date(now - 60 * 60 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-pm', id: 'pm', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/pm', 'main'), at(assistantDone(), staleTs)] }
    ]);
    const flagged = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, messageIds: new Set(['pm']) });
    assert.strictEqual(flagged.sessions[0].status, 'question');
    assert.strictEqual(flagged.sessions[0].remoteReply, true);
    assert.strictEqual(flagged.sessions[0].remoteQuestion, false);
    assert.strictEqual(flagged.sessions[0].remotePlan, false);
    assert.strictEqual(flagged.totals.active, 0);
    const bare = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.strictEqual(bare.sessions[0].status, 'idle');
    assert.strictEqual(bare.sessions[0].remoteReply, false);
    const nulled = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, messageIds: null });
    assert.strictEqual(nulled.sessions[0].remoteReply, false);
  })) p++; else f++;

  if (test('messageIds: a held reply window outranks the dead-process gate', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-pmd', id: 'pmd', mtimeMs: now - 60 * 1000, records: [metaRec('/a/pmd', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set(), messageIds: new Set(['pmd']) });
    assert.strictEqual(out.sessions[0].status, 'question');
    assert.strictEqual(out.sessions[0].remoteReply, true);
    const gated = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: new Set() });
    assert.strictEqual(gated.sessions[0].status, 'idle');
  })) p++; else f++;

  if (test('messageIds: only the matching session id is flagged (no prefix match)', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-m1', id: 'msg-one', mtimeMs: now - 60 * 60 * 1000, records: [metaRec('/a/m1', 'main'), assistantDone()] },
      { dirName: '-a-m2', id: 'msg-two', mtimeMs: now - 90 * 60 * 1000, records: [metaRec('/a/m2', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null, messageIds: new Set(['msg-two', 'msg-']) });
    const byId = new Map(out.sessions.map(s => [s.id, s]));
    assert.strictEqual(byId.get('msg-one')!.remoteReply, false);
    assert.strictEqual(byId.get('msg-one')!.status, 'idle');
    assert.strictEqual(byId.get('msg-two')!.remoteReply, true);
    assert.strictEqual(byId.get('msg-two')!.status, 'question');
  })) p++; else f++;

  // One live session that can carry all four holds at once: its transcript ends
  // on a pending tool call stamped BEFORE the permission notify, so the
  // permission signal is genuinely open and only precedence can hide it.
  type HoldSignal = 'pending' | 'plan' | 'message' | 'permission';
  const ladderNow = 1_700_000_000_000;
  const ladderRoot = makeRoot([
    { dirName: '-a-hl', id: 'hl', mtimeMs: ladderNow - 30 * 1000,
      records: [metaRec('/a/hl', 'main'), at(assistantPending(), new Date(ladderNow - 30 * 1000).toISOString())] }
  ]);
  const scanHolds = (signals: readonly HoldSignal[]) => {
    const has = (s: HoldSignal) => signals.includes(s);
    return scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, {
      root: ladderRoot, now: ladderNow, liveCwds: null,
      pendingIds: has('pending') ? new Set(['hl']) : null,
      planIds: has('plan') ? new Set(['hl']) : null,
      messageIds: has('message') ? new Set(['hl']) : null,
      permissionWaits: has('permission') ? new Map([['hl', ladderNow - 20 * 1000]]) : null
    }).sessions[0];
  };
  const holdFlags = (s: { remoteQuestion: boolean; remotePlan: boolean; remoteReply: boolean; permissionWait: boolean }) =>
    [s.remoteQuestion, s.remotePlan, s.remoteReply, s.permissionWait];

  if (test('hold ladder: question > plan > reply > permission, exactly one flag at each step', () => {
    const steps: [HoldSignal[], boolean[]][] = [
      [['pending', 'plan', 'message', 'permission'], [true, false, false, false]],
      [['plan', 'message', 'permission'], [false, true, false, false]],
      [['message', 'permission'], [false, false, true, false]],
      [['permission'], [false, false, false, true]]
    ];
    for (const [signals, want] of steps) {
      const s = scanHolds(signals);
      assert.deepStrictEqual(holdFlags(s), want, `signals {${signals.join(', ')}}`);
      assert.strictEqual(s.status, 'question', `signals {${signals.join(', ')}}`);
    }
  })) p++; else f++;

  if (test('hold ladder: server flags read through holdKind agree with the ladder on all 16 combinations', () => {
    const order: [HoldSignal, HoldKind][] = [['pending', 'question'], ['plan', 'plan'], ['message', 'reply'], ['permission', 'permission']];
    for (let mask = 0; mask < 16; mask++) {
      const signals = order.filter((_, i) => mask & (1 << i)).map(([sig]) => sig);
      const label = `signals {${signals.join(', ')}}`;
      const s = scanHolds(signals);
      assert.ok(holdFlags(s).filter(Boolean).length <= 1, `${label}: more than one hold flag set ${JSON.stringify(holdFlags(s))}`);
      const want = order.find(([sig]) => signals.includes(sig))?.[1] ?? null;
      assert.strictEqual(holdKind(s), want, label);
    }
  })) p++; else f++;

  if (test('permissionWaits: a notified session goes blue and carries the flag', () => {
    // The permission dialog is TUI-only: the transcript still ends on the
    // tool_use that triggered it, which alone reads as plain "working".
    const now = 1_700_000_000_000;
    const toolTs = new Date(now - 30 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-pw', id: 'pw', mtimeMs: now - 30 * 1000, records: [metaRec('/a/pw', 'main'), at(assistantPending(), toolTs)] }
    ]);
    const opts = { root, now, liveCwds: null as Set<string> | null };
    // notified AFTER the tool_use landed = the dialog is still up
    const flagged = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { ...opts, permissionWaits: new Map([['pw', now - 20 * 1000]]) });
    assert.strictEqual(flagged.sessions[0].status, 'question');
    assert.strictEqual(flagged.sessions[0].permissionWait, true);
    assert.strictEqual(flagged.totals.active, 0);       // blue never counts as working
    // Omitted / null → untouched: green, flag false.
    const bare = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, opts);
    assert.strictEqual(bare.sessions[0].status, 'working');
    assert.strictEqual(bare.sessions[0].permissionWait, false);
    const nulled = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { ...opts, permissionWaits: null });
    assert.strictEqual(nulled.sessions[0].permissionWait, false);
    assert.strictEqual(nulled.sessions[0].status, 'working');
  })) p++; else f++;

  if (test('permissionWaits: a message newer than the notify clears it (you answered)', () => {
    // Answering the dialog — allow or deny — appends a record, so the newest
    // message timestamp overtaking notifiedAt IS the "dialog closed" signal.
    const now = 1_700_000_000_000;
    const answeredTs = new Date(now - 10 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-pa', id: 'pa', mtimeMs: now - 10 * 1000, records: [metaRec('/a/pa', 'main'), at(assistantPending(), answeredTs)] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null, permissionWaits: new Map([['pa', now - 30 * 1000]]) });
    assert.strictEqual(out.sessions[0].permissionWait, false);
    assert.strictEqual(out.sessions[0].status, 'working');   // back to the plain 2×2
  })) p++; else f++;

  if (test('permissionWaits: the dead-process gate and a held wait both outrank it', () => {
    const now = 1_700_000_000_000;
    const toolTs = new Date(now - 30 * 1000).toISOString();
    const specs = [{ dirName: '-a-pd2', id: 'pd2', mtimeMs: now - 30 * 1000, records: [metaRec('/a/pd2', 'main'), at(assistantPending(), toolTs)] }];
    const waits = new Map([['pd2', now - 20 * 1000]]);
    // A notify is fire-and-forget — no evidence the session is still alive, so
    // lsof wins and the pill is suppressed with it.
    const dead = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root: makeRoot(specs), now, liveCwds: new Set(), permissionWaits: waits });
    assert.strictEqual(dead.sessions[0].status, 'idle');
    assert.strictEqual(dead.sessions[0].permissionWait, false);
    // A held remote wait is the stronger claim on the row: it stays `answer`, not `allow?`.
    const held = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root: makeRoot(specs), now, liveCwds: null, permissionWaits: waits, pendingIds: new Set(['pd2']) });
    assert.strictEqual(held.sessions[0].status, 'question');
    assert.strictEqual(held.sessions[0].remoteQuestion, true);
    assert.strictEqual(held.sessions[0].permissionWait, false);
  })) p++; else f++;

  if (test('permissionWaits: only the exact id matches, and a stale session is unaffected', () => {
    const now = 1_700_000_000_000;
    const toolTs = new Date(now - 30 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-px', id: 'perm-one', mtimeMs: now - 30 * 1000, records: [metaRec('/a/px', 'main'), at(assistantPending(), toolTs)] },
      { dirName: '-a-py', id: 'perm-two', mtimeMs: now - 90 * 60 * 1000, records: [metaRec('/a/py', 'main'), at(assistantDone(), new Date(now - 90 * 60 * 1000).toISOString())] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null, permissionWaits: new Map([['perm-one', now - 20 * 1000], ['perm-', now]]) });
    const byId = new Map(out.sessions.map(s => [s.id, s]));
    assert.strictEqual(byId.get('perm-one')!.permissionWait, true);
    assert.strictEqual(byId.get('perm-two')!.permissionWait, false);  // prefix must not match
    assert.strictEqual(byId.get('perm-two')!.status, 'idle');
  })) p++; else f++;

  if (test('empty session (no conversational message, e.g. post-/clear) is excluded', () => {
    // /clear starts a fresh UUID transcript with only queue-operation/attachment/
    // meta records and no user/assistant message yet. Its mtime is fresh, so it
    // used to read recent + turnComplete(default) = incomplete ("pending") and
    // show up as a phantom row next to the real session. It has nothing to show.
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-cleared', id: 'cleared', mtimeMs: now - 5 * 1000, records: [{ type: 'queue-operation', timestamp: new Date(now - 5 * 1000).toISOString() }, metaRec('/a/cleared', 'main')] },
      { dirName: '-a-real', id: 'real', mtimeMs: now - 60 * 1000, records: [metaRec('/a/real', 'main'), at(assistantPending(), new Date(now - 60 * 1000).toISOString())] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.strictEqual(out.sessions.length, 1);
    assert.strictEqual(out.sessions[0].project, 'real');
    assert.strictEqual(out.totals.shown, 1);
  })) p++; else f++;

  if (test('token-renewal transcript (cwd = refreshCwd) is excluded', () => {
    // Automatic renewal spawns `claude -p` in a dedicated cwd; that turn writes
    // a real transcript which must not show up as a session row.
    const now = 1_700_000_000_000;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const freshTs = new Date(now - 30 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-refresh', id: 'phantom', mtimeMs: now - 10 * 1000, records: [metaRec(refreshCwd(home), 'main'), at(assistantDone(), freshTs)] },
      { dirName: '-a-real2', id: 'real2', mtimeMs: now - 60 * 1000, records: [metaRec('/a/real2', 'main'), at(assistantPending(), freshTs)] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, homeDir: home, liveCwds: null });
    assert.strictEqual(out.sessions.length, 1);
    assert.strictEqual(out.sessions[0].project, 'real2');
  })) p++; else f++;

  if (test('slash-command-only session (e.g. /login) is excluded', () => {
    // Running `/login` in a fresh terminal writes a transcript of nothing but
    // local-command records: user-role messages, so `hasMessages` passes, but no
    // assistant turn and no tokens. Fresh mtime + role 'user' read as
    // recent + !turnComplete = a yellow "your turn" phantom row.
    const now = 1_700_000_000_000;
    const iso = new Date(now - 5 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-login', id: 'login', mtimeMs: now - 5 * 1000, records: [
        metaRec('/a/login', 'main'),
        { type: 'user', timestamp: iso, message: { role: 'user', content: '<command-name>/login</command-name>' } },
        { type: 'user', timestamp: iso, message: { role: 'user', content: '<local-command-stdout>Login successful</local-command-stdout>' } }
      ] },
      { dirName: '-a-real', id: 'real', mtimeMs: now - 60 * 1000, records: [metaRec('/a/real', 'main'), at(assistantPending(), new Date(now - 60 * 1000).toISOString())] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.strictEqual(out.sessions.length, 1);
    assert.strictEqual(out.sessions[0].project, 'real');
    assert.strictEqual(out.totals.shown, 1);
  })) p++; else f++;

  if (test('dropped sessions do not eat a maxSessions slot', () => {
    // The pool is cut before the rows are built, so a filtered-out transcript
    // used to cost a display slot: 2 phantoms + maxSessions 3 showed 1 row.
    // Pool over-fetches; the cap still holds at exactly maxSessions.
    const now = 1_700_000_000_000;
    const iso = (agoSec: number) => new Date(now - agoSec * 1000).toISOString();
    const login = (n: number) => ({
      dirName: '-a-l' + n, id: 'l' + n, mtimeMs: now - n * 1000, records: [
        metaRec('/a/l' + n, 'main'),
        { type: 'user', timestamp: iso(n), message: { role: 'user', content: '<command-name>/login</command-name>' } }
      ]
    });
    const real = (n: number) => ({
      dirName: '-a-r' + n, id: 'r' + n, mtimeMs: now - n * 1000,
      records: [metaRec('/a/r' + n, 'main'), at(assistantPending(), iso(n))]
    });
    // Newest first: two phantoms, then three real sessions.
    const root = makeRoot([login(1), login(2), real(3), real(4), real(5)]);
    const out = scan.scanSessions({ maxSessions: 3, activeWindowMin: 5, lookbackHours: 24 }, { root, now, liveCwds: null });
    assert.deepStrictEqual(out.sessions.map(s => s.id), ['r3', 'r4', 'r5']);
    assert.strictEqual(out.totals.shown, 3);
  })) p++; else f++;

  if (test('kaizen: injected lesson tags the matching session by id-prefix', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-k', id: 'abc123def', mtimeMs: now - 60 * 1000, records: [metaRec('/a/k', 'main'), assistantDone()] },
      { dirName: '-a-n', id: 'zzz999', mtimeMs: now - 90 * 1000, records: [metaRec('/a/n', 'main'), assistantDone()] }
    ]);
    const lessons = [{ date: '2026-07-12', project: 'k', idPrefix: 'abc123', lesson: 'return terse findings.' }];
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true, lessons });
    const k = out.sessions.find(s => s.project === 'k')!;
    const n = out.sessions.find(s => s.project === 'n')!;
    assert.strictEqual(k.kaizenLesson, 'return terse findings.'); // prefix match
    assert.strictEqual(n.kaizenLesson, null);                     // no matching entry
  })) p++; else f++;

  if (test('kaizen: null lessons (analytics off / not injected) leaves every session null', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-off', id: 'abc123def', mtimeMs: now - 60 * 1000, records: [metaRec('/a/off', 'main'), assistantDone()] }
    ]);
    // explicit null inject skips the log read entirely
    const injected = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true, lessons: null });
    assert.strictEqual(injected.sessions[0].kaizenLesson, null);
    // showAnalytics:false takes the same branch (no inject) without touching disk
    const gated = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24, showAnalytics: false }, { root, now, skipProcScan: true });
    assert.strictEqual(gated.sessions[0].kaizenLesson, null);
  })) p++; else f++;

  if (test('sessionSurface: only sdk-cli and claude-agents-dashboard are dashboard; anything unknown stays local', () => {
    assert.strictEqual(scan.sessionSurface('sdk-cli'), 'dashboard');
    // SPAWN_OWN_ENTRYPOINT's label — read whatever the switch says now, so a
    // session launched with it on keeps its pill and resume after it is off.
    assert.strictEqual(scan.sessionSurface('claude-agents-dashboard'), 'dashboard');
    assert.strictEqual(scan.sessionSurface('cli'), 'local');
    assert.strictEqual(scan.sessionSurface('claude-desktop'), 'local');
    // The failure direction is the point: an unknown or missing value must not
    // claim "no other surface lists this" about a session sitting in the desktop
    // app's sidebar. Under-claiming loses a pill; over-claiming makes the row lie.
    assert.strictEqual(scan.sessionSurface('some-future-entrypoint'), 'local');
    assert.strictEqual(scan.sessionSurface(null), 'local');
    assert.strictEqual(scan.sessionSurface(undefined), 'local');
    assert.strictEqual(scan.sessionSurface(''), 'local');
  })) p++; else f++;

  if (test('surface: a headless spawn is marked dashboard, terminal/desktop rows local', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-spawned', id: 'spawned', mtimeMs: now - 60 * 1000, records: [metaRec('/a/spawned', 'main'), entryRec('sdk-cli')] },
      { dirName: '-a-term', id: 'term', mtimeMs: now - 90 * 1000, records: [metaRec('/a/term', 'main'), entryRec('cli')] },
      { dirName: '-a-app', id: 'app', mtimeMs: now - 120 * 1000, records: [metaRec('/a/app', 'main'), entryRec('claude-desktop')] },
      // Pre-field transcript: no entrypoint anywhere.
      { dirName: '-a-old', id: 'old', mtimeMs: now - 150 * 1000, records: [metaRec('/a/old', 'main'), assistantDone()] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    const byId = new Map(out.sessions.map(s => [s.id, s.surface]));
    assert.strictEqual(byId.get('spawned'), 'dashboard');
    assert.strictEqual(byId.get('term'), 'local');
    assert.strictEqual(byId.get('app'), 'local');
    assert.strictEqual(byId.get('old'), 'local');
  })) p++; else f++;

  if (test('surface: a spawn later continued elsewhere stops claiming dashboard', () => {
    // Observed on this machine: one transcript runs sdk-cli → claude-desktop.
    // The newest entrypoint decides, because that session is in the app's
    // sidebar now — "dashboard-only" would be a false claim about it.
    const now = 1_700_000_000_000;
    const root = makeRoot([
      {
        dirName: '-a-moved', id: 'moved', mtimeMs: now - 60 * 1000,
        records: [metaRec('/a/moved', 'main'), entryRec('sdk-cli'), entryRec('claude-desktop')]
      }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    assert.strictEqual(out.sessions[0].surface, 'local');
  })) p++; else f++;


  if (test('effort: the row carries the transcript\'s effort, null (never undefined) when it records none', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-eff', id: 'eff', mtimeMs: now - 60 * 1000, records: [metaRec('/a/eff', 'main'), { ...entryRec('cli'), effort: 'high' }] },
      { dirName: '-a-old', id: 'old', mtimeMs: now - 2 * 60 * 1000, records: [metaRec('/a/old', 'main'), entryRec('cli')] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, skipProcScan: true });
    const byId = new Map(out.sessions.map(s => [s.id, s]));
    assert.strictEqual(byId.get('eff')!.effort, 'high');
    assert.ok('effort' in byId.get('old')!, 'the field is present on an old-shape row');
    assert.strictEqual(byId.get('old')!.effort, null);
  })) p++; else f++;

  /* ------------------------------------------------------------ processLive */

  {
    const PL_NOW = 1_700_000_000_000;
    const plRoot = () => makeRoot([
      { dirName: '-a-headless', id: 'headless', mtimeMs: PL_NOW - 60 * 1000, records: [metaRec('/a/headless', 'main'), entryRec('sdk-cli')] },
      { dirName: '-a-term', id: 'term', mtimeMs: PL_NOW - 90 * 1000, records: [metaRec('/a/term', 'main'), entryRec('cli')] }
    ]);
    const plScan = (extra: Record<string, unknown>) =>
      scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: plRoot(), now: PL_NOW, ...extra } as any);
    const plRow = (out: ReturnType<typeof plScan>, id: string) => out.sessions.find(s => s.id === id)!;

    if (test('processLive: a dashboard row whose id is in a live argv and holds no stopState carries true', () => {
      const out = plScan({ liveCwds: null, liveSessionIds: new Set(['headless']) });
      assert.strictEqual(plRow(out, 'headless').processLive, true);
    })) p++; else f++;

    if (test('processLive: absent when the launch store holds the child (stopState wins) or the id is not in the set', () => {
      const held = plScan({ liveCwds: null, liveSessionIds: new Set(['headless']), stopStates: new Map([['headless', 'ready' as const]]) });
      assert.strictEqual('processLive' in plRow(held, 'headless'), false);
      assert.strictEqual(plRow(held, 'headless').stopState, 'ready');
      const other = plScan({ liveCwds: null, liveSessionIds: new Set(['someone-else']) });
      assert.strictEqual('processLive' in plRow(other, 'headless'), false);
    })) p++; else f++;

    if (test('processLive: absent for a terminal-surface row even when its id is in the set', () => {
      const out = plScan({ liveCwds: null, liveSessionIds: new Set(['term', 'headless']) });
      assert.strictEqual(plRow(out, 'term').surface, 'local');
      assert.strictEqual('processLive' in plRow(out, 'term'), false);
    })) p++; else f++;

    if (test('processLive: a null probe fails open — no row is flagged', () => {
      const out = plScan({ liveCwds: null, liveSessionIds: null });
      assert.strictEqual('processLive' in plRow(out, 'headless'), false);
    })) p++; else f++;

    if (test('processLive: skipProcScan ignores the probe and flags nothing', () => {
      const proc = { runningClaudeProcs: 1, liveCwds: null, liveSessionIds: new Set(['headless']) };
      const out = plScan({ skipProcScan: true, proc });
      assert.strictEqual('processLive' in plRow(out, 'headless'), false);
      assert.strictEqual(out.runningClaudeProcs, null);
      // mirror: without skipProcScan the same probe flags the row
      assert.strictEqual(plRow(plScan({ proc }), 'headless').processLive, true);
    })) p++; else f++;
  }

  /* ----------------------------------------------------------- desktopOwned */

  {
    const DO_NOW = 1_700_000_000_000;
    const doRoot = () => makeRoot([
      { dirName: '-a-s1', id: 's1', mtimeMs: DO_NOW - 60 * 1000, records: [metaRec('/a/s1', 'main'), entryRec('claude-agents-dashboard')] },
      { dirName: '-a-app', id: 'app', mtimeMs: DO_NOW - 90 * 1000, records: [metaRec('/a/app', 'main'), entryRec('claude-desktop')] }
    ]);
    const doScan = (extra: Record<string, unknown>) =>
      scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root: doRoot(), now: DO_NOW, liveCwds: null, ...extra } as any);
    const doRow = (out: ReturnType<typeof doScan>, id: string) => out.sessions.find(s => s.id === id)!;

    if (test('desktopOwned: a dashboard row whose id is in desktopOwnedIds carries true', () => {
      const row = doRow(doScan({ desktopOwnedIds: new Set(['s1']) }), 's1');
      assert.strictEqual(row.surface, 'dashboard');
      assert.strictEqual(row.desktopOwned, true);
    })) p++; else f++;

    if (test('desktopOwned: absent for an empty set, an omitted set and a null set', () => {
      for (const extra of [{ desktopOwnedIds: new Set<string>() }, {}, { desktopOwnedIds: null }]) {
        assert.strictEqual('desktopOwned' in doRow(doScan(extra), 's1'), false);
      }
    })) p++; else f++;

    // A `local` row the app lists carries the flag too: the dashboard's own readers gate on `surface === 'dashboard'` first and ignore it, but a consumer
    // of `/api/sessions` (backlog-manager's Jira cards) needs it to tell a desktop-app session from a terminal one, which `local` alone cannot say.
    if (test('desktopOwned: a claude-desktop row whose id is in the set carries true and stays local', () => {
      const row = doRow(doScan({ desktopOwnedIds: new Set(['app', 's1']) }), 'app');
      assert.strictEqual(row.surface, 'local');
      assert.strictEqual(row.desktopOwned, true);
    })) p++; else f++;

    if (test('desktopOwned: a local row the app does not list carries no flag', () => {
      const row = doRow(doScan({ desktopOwnedIds: new Set(['s1']) }), 'app');
      assert.strictEqual(row.surface, 'local');
      assert.strictEqual('desktopOwned' in row, false);
    })) p++; else f++;

    if (test('desktopOwned: sessionFromRef (the row-by-id path) honours the same set', () => {
      const root = doRoot();
      const ref = scan.findTranscript(root, 's1')!;
      const base = { now: DO_NOW, activeWindowMin: 5, liveCwds: null, lessons: null };
      assert.strictEqual(scan.sessionFromRef(ref, { ...base, desktopOwnedIds: new Set(['s1']) })!.desktopOwned, true);
      assert.strictEqual('desktopOwned' in scan.sessionFromRef(ref, base)!, false);
    })) p++; else f++;
  }

  /* --------------------------------------------------------- handOverFailed */

  {
    const HF_NOW = 1_700_000_000_000;
    const hfScan = (extra: Record<string, unknown>) => scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, {
      root: makeRoot([
        { dirName: '-a-s1', id: 's1', mtimeMs: HF_NOW - 60 * 1000, records: [metaRec('/a/s1', 'main'), entryRec('claude-agents-dashboard')] },
        { dirName: '-a-app', id: 'app', mtimeMs: HF_NOW - 90 * 1000, records: [metaRec('/a/app', 'main'), entryRec('claude-desktop')] }
      ]),
      now: HF_NOW, liveCwds: null, ...extra
    } as any);
    const hfRow = (out: ReturnType<typeof hfScan>, id: string) => out.sessions.find(s => s.id === id)!;

    if (test('handOverFailed: a dashboard row whose id is in handOverFailedIds carries true', () => {
      const row = hfRow(hfScan({ handOverFailedIds: new Set(['s1']) }), 's1');
      assert.strictEqual(row.surface, 'dashboard');
      assert.strictEqual(row.handOverFailed, true);
    })) p++; else f++;

    if (test('handOverFailed: absent for an id not in the set, and for no set at all', () => {
      for (const extra of [{ handOverFailedIds: new Set(['other']) }, {}]) {
        assert.strictEqual('handOverFailed' in hfRow(hfScan(extra), 's1'), false);
      }
    })) p++; else f++;

    if (test('handOverFailed: a claude-desktop row gets no flag even when its id is in the set', () => {
      const row = hfRow(hfScan({ handOverFailedIds: new Set(['app']) }), 'app');
      assert.strictEqual(row.surface, 'local');
      assert.strictEqual('handOverFailed' in row, false);
    })) p++; else f++;

    if (test('handOverFailed: a row the desktop app holds gets no flag: the app has it, whatever the watch recorded', () => {
      const row = hfRow(hfScan({ handOverFailedIds: new Set(['s1']), desktopOwnedIds: new Set(['s1']) }), 's1');
      assert.strictEqual(row.desktopOwned, true);
      assert.strictEqual('handOverFailed' in row, false);
    })) p++; else f++;
  }

  /* --------------------------------------------------------- lastMessageMs */

  if (test('lastMessageMs reports the newest conversational timestamp in ms', () => {
    const root = makeRoot([{
      dirName: '-a', id: 'sx',
      records: [
        metaRec('/a', 'main'),
        at(assistantQuestion(), '2026-08-18T11:20:56.333Z'),
        at(assistantDone(), '2026-08-18T11:21:59.809Z')
      ]
    }]);
    assert.strictEqual(scan.lastMessageMs(root, 'sx'), Date.parse('2026-08-18T11:21:59.809Z'));
  })) p++; else f++;

  if (test('lastMessageMs is null for a session id the root does not hold', () => {
    const root = makeRoot([{ dirName: '-a', id: 'sx', records: [metaRec('/a', 'main'), assistantDone()] }]);
    assert.strictEqual(scan.lastMessageMs(root, 'nope'), null);
  })) p++; else f++;

  if (test('lastMessageMs ignores trailing records that carry no conversational role', () => {
    const root = makeRoot([{
      dirName: '-a', id: 'sx',
      records: [
        at(assistantQuestion(), '2026-08-18T11:20:56.333Z'),
        { type: 'system', subtype: 'hook', timestamp: '2026-08-18T11:30:00.000Z' }
      ]
    }]);
    assert.strictEqual(scan.lastMessageMs(root, 'sx'), Date.parse('2026-08-18T11:20:56.333Z'));
  })) p++; else f++;

  if (test('lastMessageMs is null when no conversational record is stamped', () => {
    const root = makeRoot([{ dirName: '-a', id: 'sx', records: [assistantQuestion()] }]);
    assert.strictEqual(scan.lastMessageMs(root, 'sx'), null);
  })) p++; else f++;

  /* ------------------------------------------ one listing, one ps per scan (#312) */

  const listingOpts = { skipProcScan: true, liveCwds: null, liveSessionIds: null, lessons: null } as const;

  if (test('scanSessions with transcripts: [] reads no listing of its own — 0 sessions over a root holding one', () => {
    const root = makeRoot([{ dirName: '-a', id: 'l1', records: [metaRec('/a', 'main'), at(assistantDone(), '2026-08-18T11:21:59.809Z')] }]);
    assert.strictEqual(scan.scanSessions({}, { ...listingOpts, root, transcripts: [] }).sessions.length, 0);
    assert.strictEqual(scan.scanSessions({}, { ...listingOpts, root }).sessions.length, 1);
  })) p++; else f++;

  if (test('findTranscript / lastMessageMs resolve from given refs, never from disk', () => {
    const root = makeRoot([{ dirName: '-a', id: 'l2', records: [metaRec('/a', 'main'), at(assistantDone(), '2026-08-18T11:21:59.809Z')] }]);
    assert.strictEqual(scan.findTranscript(root, 'l2', []), undefined);
    assert.strictEqual(scan.lastMessageMs(root, 'l2', []), null);
    // A ref absent from `root` (its file lives in a second root) is still the answer.
    const other = makeRoot([{ dirName: '-b', id: 'ghost', records: [at(assistantDone(), '2026-08-18T12:00:00.000Z')] }]);
    const ghost = scan.listTranscripts(other)[0];
    assert.strictEqual(scan.findTranscript(root, 'ghost', [ghost]), ghost);
    assert.strictEqual(scan.lastMessageMs(root, 'ghost', [ghost]), Date.parse('2026-08-18T12:00:00.000Z'));
  })) p++; else f++;

  if (test('findTranscript over given refs picks the newest half of a split id, in both list orders', () => {
    const old = { file: '/x/-a/s.jsonl', dirName: '-a', id: 's', mtimeMs: 1000, size: 1 };
    const cur = { file: '/x/-b/s.jsonl', dirName: '-b', id: 's', mtimeMs: 2000, size: 1 };
    assert.strictEqual(scan.findTranscript('/nowhere', 's', [old, cur]), cur);
    assert.strictEqual(scan.findTranscript('/nowhere', 's', [cur, old]), cur);
  })) p++; else f++;

  if (test('scanSessions spawns nothing: with no proc it fails open', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([
      { dirName: '-a-headless', id: 'headless', mtimeMs: now - 60 * 1000, records: [metaRec('/a/headless', 'main'), entryRec('sdk-cli')] }
    ]);
    let execs = 0, ps = 0;
    scan.setProbeExec(() => { execs++; throw new Error('spawned'); });
    scan.setPsRunner(() => { ps++; throw new Error('spawned'); });
    try {
      const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now, lessons: null });
      assert.strictEqual(execs, 0);
      assert.strictEqual(ps, 0);
      assert.strictEqual(out.runningClaudeProcs, null);
      assert.ok(out.sessions.length === 1 && out.sessions.every(s => !('processLive' in s)));
    } finally { scan.setProbeExec(null); scan.setPsRunner(null); }
  })) p++; else f++;

  if (test('scanSessions honours proc: count, cwd gate and processLive; a per-field override still wins', () => {
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 30 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-dead', id: 'dead', mtimeMs: now - 30 * 1000, records: [metaRec('/a/dead', 'main'), at(assistantPending(), freshTs)] },
      { dirName: '-a-headless', id: 'headless', mtimeMs: now - 60 * 1000, records: [metaRec('/a/headless', 'main'), entryRec('sdk-cli')] }
    ]);
    const cfg = { maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 };
    const proc = { runningClaudeProcs: 2, liveCwds: new Set(['/a/lv']), liveSessionIds: new Set(['headless']), claudePids: null };
    const out = scan.scanSessions(cfg, { root, now, lessons: null, proc });
    const row = (o: typeof out, id: string) => o.sessions.find(s => s.id === id)!;
    assert.strictEqual(out.runningClaudeProcs, 2);
    assert.strictEqual(row(out, 'dead').status, 'idle');
    assert.strictEqual(row(out, 'headless').processLive, true);
    // mirror: liveCwds: null beside the same proc turns the gate off
    const nogate = scan.scanSessions(cfg, { root, now, lessons: null, proc, liveCwds: null });
    assert.strictEqual(row(nogate, 'dead').status, 'working');
  })) p++; else f++;

  // ---- bug-7: the liveness gate matches on either cwd key -------------------

  // Origin /a/repo, newest /a/repo/backlog/bugs/open: a `cd` inside a Bash tool
  // call moved the transcript's cwd, never the process's.
  const driftedSpecs = (now: number) => {
    const freshTs = new Date(now - 10 * 1000).toISOString();
    return [{
      dirName: '-a-repo', id: 'drift', mtimeMs: now - 10 * 1000,
      records: [
        metaRec('/a/repo', 'main'),
        { ...at(assistantPending(), freshTs), cwd: '/a/repo/backlog/bugs/open' }
      ]
    }];
  };
  const driftScan = (now: number, liveCwds: Set<string>) => scan.scanSessions(
    { maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
    { root: makeRoot(driftedSpecs(now)), now, liveCwds }
  ).sessions[0];

  if (test('liveness: shell drift — live on the launch cwd reads working, labelled by launch dir', () => {
    // bug-7 repro: the process never left /a/repo, so lsof reports only that.
    const s = driftScan(1_700_000_000_000, new Set(['/a/repo']));
    assert.strictEqual(s.status, 'working');
    assert.strictEqual(s.projectPath, '/a/repo');
    assert.strictEqual(s.project, 'repo');
  })) p++; else f++;

  if (test('liveness: process drift — live on the newest cwd also reads working', () => {
    // The mirror case: entering a worktree chdir's the process, so the newest
    // transcript cwd is the one lsof sees and the launch cwd is stale.
    const s = driftScan(1_700_000_000_000, new Set(['/a/repo/backlog/bugs/open']));
    assert.strictEqual(s.status, 'working');
  })) p++; else f++;

  if (test('liveness: a drifted session with neither cwd live is still idle', () => {
    // Proves the two-key OR did not turn the dead gate into a no-op.
    const s = driftScan(1_700_000_000_000, new Set(['/a/other']));
    assert.strictEqual(s.status, 'idle');
  })) p++; else f++;

  if (test('liveness: an unresolvable launch cwd falls open to the newest cwd alone', () => {
    // Head window holds no cwd (the padding is ~19 KB of cwd-less records and
    // the file is past the 256 KB tail window), so originCwd is null and
    // behaviour is exactly today's: match on the newest cwd.
    const now = 1_700_000_000_000;
    const freshTs = new Date(now - 10 * 1000).toISOString();
    const pad = (i: number) => ({ type: 'progress', note: 'p' + i + '-' + 'x'.repeat(280) });
    const root = makeRoot([{
      dirName: '-a-repo', id: 'nohead', mtimeMs: now - 10 * 1000,
      records: [
        ...Array.from({ length: 900 }, (_, i) => pad(i)),
        { ...at(assistantPending(), freshTs), cwd: '/a/repo/backlog/bugs/open' }
      ]
    }]);
    const s = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: new Set(['/a/repo/backlog/bugs/open']) }).sessions[0];
    assert.strictEqual(s.status, 'working');
    assert.strictEqual(s.projectPath, '/a/repo/backlog/bugs/open');
  })) p++; else f++;

  // A session that cd'd into a worktree mid-run keeps its id and starts a second
  // .jsonl in a second project dir, so an id names two files (bug-15).
  const splitRoot = (now: number) => makeRoot([
    {
      dirName: '-a-repo', id: 'split-1', mtimeMs: now - 40 * 60 * 1000,
      records: [metaRec('/a/repo', 'main'), at(assistantPending(), new Date(now - 40 * 60 * 1000).toISOString())]
    },
    {
      dirName: '-a-repo--worktrees-x', id: 'split-1', mtimeMs: now - 10 * 1000,
      records: [metaRec('/a/repo/.worktrees/x', 'wt'), at(assistantPending(), new Date(now - 10 * 1000).toISOString())]
    }
  ]);

  if (test('split transcript: one session per id, parsed from the newer file', () => {
    const now = 1_700_000_000_000;
    const root = splitRoot(now);
    const sessions = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null }).sessions;
    assert.strictEqual(sessions.filter(s => s.id === 'split-1').length, 1);
    const s = sessions.find(x => x.id === 'split-1')!;
    assert.strictEqual(s.updatedMs, now - 10 * 1000);
    assert.strictEqual(s.gitBranch, 'wt');
    assert.strictEqual(s.status, 'working');   // the stale half would read 'incomplete'
  })) p++; else f++;

  // Claude Code appends timestamp-less records (`cost-state`, `custom-title`, …) to idle transcripts, several at once,
  // so every one of them read "Last 8m ago" off its mtime though no turn had run for hours.
  if (test('updatedMs is the newest message time, not a later timestamp-less touch', () => {
    const now = 1_700_000_000_000;
    const msgMs = now - 3 * 60 * 60 * 1000;
    const root = makeRoot([{
      dirName: '-a-repo', id: 'touched', mtimeMs: now - 8 * 60 * 1000,
      records: [metaRec('/a/repo', 'main'), at(assistantDone(), new Date(msgMs).toISOString()),
        { type: 'cost-state', sessionId: 'touched', totalCostUSD: 1 }]
    }]);
    const s = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null }).sessions[0];
    assert.strictEqual(s.updatedMs, msgMs);
  })) p++; else f++;

  if (test('updatedMs falls back to mtime when no message carries a timestamp', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([{ dirName: '-a-repo', id: 'bare', mtimeMs: now - 8 * 60 * 1000,
      records: [metaRec('/a/repo', 'main'), usageRec(1000)] }]);
    const s = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null }).sessions[0];
    assert.strictEqual(s.updatedMs, now - 8 * 60 * 1000);
  })) p++; else f++;

  if (test('split transcript: the dupe does not eat another session\'s pool slots', () => {
    // The guard on WHERE the dedupe runs, which needs a split id with at least
    // `maxSessions * 2` halves — the whole pool. Here maxSessions 2 → pool of 4,
    // and the four newest files are all `split-1`. Deduping before the slice
    // leaves the pool one distinct id and `other-1` still reachable; deduping
    // after it slices `other-1` out of the pool first and loses the row.
    const now = 1_700_000_000_000;
    const half = (dir: string, ageSec: number) => ({
      dirName: dir, id: 'split-1', mtimeMs: now - ageSec * 1000,
      records: [metaRec('/a/repo', 'main'), at(assistantPending(), new Date(now - ageSec * 1000).toISOString())]
    });
    const root = makeRoot([
      half('-a-repo', 40),
      half('-a-repo--worktrees-w', 30),
      half('-a-repo--worktrees-x', 20),
      half('-a-repo--worktrees-y', 10),
      {
        dirName: '-b-repo', id: 'other-1', mtimeMs: now - 60 * 1000,
        records: [metaRec('/b/repo', 'main'), at(assistantPending(), new Date(now - 60 * 1000).toISOString())]
      }
    ]);
    const ids = scan.scanSessions({ maxSessions: 2, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null }).sessions.map(s => s.id);
    assert.deepStrictEqual(ids, ['split-1', 'other-1']);
  })) p++; else f++;

  if (test('findTranscript resolves a split id to its newest file', () => {
    const now = 1_700_000_000_000;
    const root = splitRoot(now);
    const ref = scan.findTranscript(root, 'split-1');
    assert.ok(ref, 'expected a ref for the split id');
    assert.strictEqual(ref!.dirName, '-a-repo--worktrees-x');
    assert.strictEqual(ref!.mtimeMs, now - 10 * 1000);
    assert.strictEqual(scan.findTranscript(root, 'nope'), undefined);
  })) p++; else f++;

  if (test('listTranscripts still enumerates both halves (analytics and the usage enumeration depend on it)', () => {
    const now = 1_700_000_000_000;
    const root = splitRoot(now);
    const refs = scan.listTranscripts(root).filter(t => t.id === 'split-1');
    assert.strictEqual(refs.length, 2);
    assert.deepStrictEqual(refs.map(t => t.dirName).sort(), ['-a-repo', '-a-repo--worktrees-x']);
  })) p++; else f++;

  /** 20 transcripts with unique ids across 3 project dirs. */
  const lookupRoot = () => makeRoot(Array.from({ length: 20 }, (_, i) => ({
    dirName: `-repo-${i % 3}`, id: `sess-${i}`, mtimeMs: 1_700_000_000_000 + i * 1000, records: [usageRec(i + 1)]
  })));
  /**
   * The `fs.statSync` calls `fn` makes on transcript files under `root`; scan.ts calls it through this same default export. Directory stats are
   * `dir-cache.ts`'s one-per-dir freshness check (#541), not transcript stats, so they are not counted.
   */
  const countStats = <T>(root: string, fn: () => T): { stats: number; result: T } => {
    const real = fs.statSync;
    let stats = 0;
    (fs as any).statSync = (...args: Parameters<typeof fs.statSync>) => {
      const p = String(args[0]);
      if (p.startsWith(root + path.sep) && p.endsWith('.jsonl')) stats++;
      return real(...args);
    };
    try { return { result: fn(), stats }; }
    finally { (fs as any).statSync = real; }
  };

  if (test('findTranscript stats only the file that matches the id', () => {
    const root = lookupRoot();
    const { stats, result: ref } = countStats(root, () => scan.findTranscript(root, 'sess-7'));
    assert.strictEqual(stats, 1);
    const file = path.join(root, '-repo-1', 'sess-7.jsonl');
    assert.deepStrictEqual(ref, {
      file, dirName: '-repo-1', id: 'sess-7', mtimeMs: 1_700_000_007_000, size: fs.statSync(file).size
    });
  })) p++; else f++;

  if (test('findTranscript stats both halves of a split id and returns the newest', () => {
    const now = 1_700_000_000_000;
    const root = splitRoot(now);
    // splitRoot holds only the two halves, where a full sweep also makes 2 stats.
    fs.writeFileSync(path.join(root, '-a-repo', 'bystander.jsonl'), '{}');
    const { stats, result: ref } = countStats(root, () => scan.findTranscript(root, 'split-1'));
    assert.strictEqual(stats, 2);
    assert.strictEqual(ref!.dirName, '-a-repo--worktrees-x');
  })) p++; else f++;

  if (test('findTranscript stats nothing on a miss', () => {
    const root = lookupRoot();
    const { stats, result: ref } = countStats(root, () => scan.findTranscript(root, 'nope'));
    assert.strictEqual(stats, 0);
    assert.strictEqual(ref, undefined);
  })) p++; else f++;

  if (test('listTranscripts still stats and returns every transcript', () => {
    const root = lookupRoot();
    const { stats, result: refs } = countStats(root, () => scan.listTranscripts(root));
    assert.strictEqual(stats, 20);
    assert.strictEqual(refs.length, 20);
  })) p++; else f++;

  if (test('findTranscript sees an append on the next call, so nothing is cached', () => {
    const root = makeRoot([{ dirName: '-a-repo', id: 's', mtimeMs: 1_700_000_000_000, records: [usageRec(1)] }]);
    const first = scan.findTranscript(root, 's')!;
    fs.appendFileSync(first.file, '\n' + JSON.stringify(usageRec(2)));
    fs.utimesSync(first.file, 1_700_000_100, 1_700_000_100);
    const second = scan.findTranscript(root, 's')!;
    assert.strictEqual(second.mtimeMs, 1_700_000_100_000);
    assert.strictEqual(second.size, fs.statSync(first.file).size);
    assert.ok(second.size > first.size);
  })) p++; else f++;

  if (test('findTranscript finds a transcript created after a miss and loses one deleted after a hit', () => {
    const root = makeRoot([]);
    const dir = path.join(root, '-a-repo');
    fs.mkdirSync(dir);
    assert.strictEqual(scan.findTranscript(root, 's'), undefined);
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, JSON.stringify(usageRec(1)));
    assert.strictEqual(scan.findTranscript(root, 's')!.file, file);
    fs.rmSync(file);
    assert.strictEqual(scan.findTranscript(root, 's'), undefined);
  })) p++; else f++;

  if (test('findTranscript never joins the id into a path: a traversal id misses a file it would reach', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-traversal-'));
    const root = path.join(fixture, 'root');
    const other = path.join(root, '-other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'x.jsonl'), '{}');
    fs.writeFileSync(path.join(fixture, 'outside.jsonl'), '{}');
    for (const id of ['../-other/x', '../../outside']) {
      assert.ok(fs.existsSync(path.join(other, id + '.jsonl')), `${id} must reach a real file for this to prove anything`);
      assert.strictEqual(scan.findTranscript(root, id), undefined);
    }
  })) p++; else f++;

  if (test('findTranscript ignores a directory named like a transcript', () => {
    const root = makeRoot([]);
    fs.mkdirSync(path.join(root, '-a-repo', 'd.jsonl'), { recursive: true });
    assert.strictEqual(scan.findTranscript(root, 'd'), undefined);
  })) p++; else f++;

  if (test('findTranscript over a root that does not exist is undefined, not a throw', () => {
    assert.strictEqual(scan.findTranscript(path.join(makeRoot([]), 'missing'), 'x'), undefined);
  })) p++; else f++;

  // An append does not move the directory's mtime, so a session still writing into an old dir must not lose its row to any filter on that mtime.
  if (test('a fresh transcript in a directory with an old mtime is listed, found and shown', () => {
    const now = Date.now();
    const root = makeRoot([{
      dirName: '-a-repo', id: 'fresh', mtimeMs: now,
      records: [metaRec('/a/repo', 'main'), at(assistantDone(), new Date(now).toISOString())]
    }]);
    const old = (now - 30 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(path.join(root, '-a-repo'), old, old);
    assert.deepStrictEqual(scan.listTranscripts(root).map(t => t.id), ['fresh']);
    assert.strictEqual(scan.findTranscript(root, 'fresh')!.id, 'fresh');
    const rows = scan.scanSessions({ lookbackHours: 48 }, { root, now, liveCwds: null, skipProcScan: true, lessons: null }).sessions;
    assert.deepStrictEqual(rows.map(s => s.id), ['fresh']);
  })) p++; else f++;

  const nestedRoot = (now: number) => {
    const root = makeRoot([{
      dirName: '-a-repo', id: 'sess-1', mtimeMs: now - 10 * 1000,
      records: [metaRec('/a/repo', 'main'), at(assistantPending(), new Date(now - 10 * 1000).toISOString())]
    }]);
    const dir = path.join(root, '-a-repo', 'sess-1', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent-abc.jsonl'), JSON.stringify(usageRec(5)) + '\n');
    return root;
  };

  if (test('listUsageTranscripts adds the nested <session>/subagents files, flagged with their parent id', () => {
    const now = 1_700_000_000_000;
    const root = nestedRoot(now);
    const refs = scan.listUsageTranscripts(root);
    assert.deepStrictEqual(refs.map(t => t.id).sort(), ['agent-abc', 'sess-1']);
    const agent = refs.find(t => t.id === 'agent-abc')!;
    assert.strictEqual(agent.parentId, 'sess-1');
    assert.strictEqual(agent.dirName, '-a-repo');
    assert.strictEqual(agent.file, path.join(root, '-a-repo', 'sess-1', 'subagents', 'agent-abc.jsonl'));
    assert.strictEqual(refs.find(t => t.id === 'sess-1')!.parentId, null);
  })) p++; else f++;

  if (test('a nested subagent transcript is never a session: listTranscripts and scanSessions ignore it', () => {
    const now = 1_700_000_000_000;
    const root = nestedRoot(now);
    assert.deepStrictEqual(scan.listTranscripts(root).map(t => t.id), ['sess-1']);
    const ids = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 },
      { root, now, liveCwds: null }).sessions.map(s => s.id);
    assert.deepStrictEqual(ids, ['sess-1']);
  })) p++; else f++;

  // bug-25: a parent parked on a subagent writes nothing while it waits, so the
  // ladder needs the subagent's own file as evidence. Every fixture below has
  // the parent's newest message 6 minutes old (activeWindowMin 5 → not recent).
  const subNow = 1_700_000_000_000;
  const subT6 = new Date(subNow - 6 * 60 * 1000).toISOString();
  const agentLaunch = (id: string) => ({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'Explore', description: 'look' } }], usage: { input_tokens: 1000 } } });
  const asyncAck = (id: string, hex: string) => ({ type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: hex },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Async agent launched successfully. agentId: ${hex}` }] } });
  const syncResult = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '[Request interrupted by user]' }] } });
  const notified = (hex: string) => ({ type: 'user',
    message: { role: 'user', content: `<task-notification>\n<task-id>${hex}</task-id>\n<status>completed</status>\n</task-notification>` } });
  /** Parent transcript + `<id>/subagents/agent-<hex>.jsonl`, the layout Claude Code writes. */
  function subRoot(id: string, cwd: string, parent: unknown[], sub: unknown[], subAgeMs: number, hex = 'a0b1c2d3'): { root: string; parentFile: string } {
    const dirName = '-a-' + id;
    const root = makeRoot([{ dirName, id, mtimeMs: subNow - 6 * 60 * 1000, records: [metaRec(cwd, 'main'), ...parent.map(r => at(r, subT6))] }]);
    const subDir = path.join(root, dirName, id, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subFile = path.join(subDir, `agent-${hex}.jsonl`);
    fs.writeFileSync(subFile, sub.map(r => JSON.stringify({ ...(r as object), isSidechain: true })).join('\n'));
    fs.writeFileSync(path.join(subDir, `agent-${hex}.meta.json`), '{}');
    const t = (subNow - subAgeMs) / 1000;
    fs.utimesSync(subFile, t, t);
    return { root, parentFile: path.join(root, dirName, id + '.jsonl') };
  }
  const subScan = (root: string, extra: object = {}) =>
    scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now: subNow, skipProcScan: true, ...extra }).sessions[0].status;
  const subBusy = [{ type: 'user', message: { role: 'user', content: 'go' } }, assistantPending()];
  const subDone = [{ type: 'user', message: { role: 'user', content: 'go' } }, assistantDone()];
  const bgParent = (hex = 'a0b1c2d3') => [agentLaunch('toolu_bg'), asyncAck('toolu_bg', hex), assistantDone()];
  const syncParent = () => [agentLaunch('toolu_sy')];

  if (test('subagent: background park with a fresh unfinished subagent reads working, not idle', () => {
    const { root } = subRoot('bgpark', '/a/bgpark', bgParent(), subBusy, 60 * 1000);
    assert.strictEqual(subScan(root), 'working');
  })) p++; else f++;

  if (test('subagent: background park turns idle once the parent records the completion', () => {
    const { root, parentFile } = subRoot('bgdone', '/a/bgdone', bgParent(), subBusy, 60 * 1000);
    assert.strictEqual(subScan(root), 'working');
    // The notification lands between turns and the main thread answers it; the
    // subagent file is still fresh and still ends mid-turn — only check 3 flips.
    fs.appendFileSync(parentFile, '\n' + [notified('a0b1c2d3'), assistantDone()].map(r => JSON.stringify(at(r, subT6))).join('\n'));
    assert.strictEqual(subScan(root), 'idle');
  })) p++; else f++;

  if (test('subagent: sync park with a fresh unfinished subagent reads working, not incomplete', () => {
    const { root } = subRoot('sypark', '/a/sypark', syncParent(), subBusy, 60 * 1000);
    assert.strictEqual(subScan(root), 'working');
  })) p++; else f++;

  if (test('subagent: a fresh subagent that ended its turn leaves the ladder unchanged', () => {
    assert.strictEqual(subScan(subRoot('syfin', '/a/syfin', syncParent(), subDone, 60 * 1000).root), 'incomplete');
    assert.strictEqual(subScan(subRoot('bgfin', '/a/bgfin', bgParent(), subDone, 60 * 1000).root), 'idle');
  })) p++; else f++;

  if (test('subagent: an unfinished subagent silent past SUBAGENT_STALL_MS is not evidence', () => {
    assert.strictEqual(scan.SUBAGENT_STALL_MS, 15 * 60 * 1000);
    assert.strictEqual(subScan(subRoot('systall', '/a/systall', syncParent(), subBusy, 16 * 60 * 1000).root), 'incomplete');
    assert.strictEqual(subScan(subRoot('bgstall', '/a/bgstall', bgParent(), subBusy, 16 * 60 * 1000).root), 'idle');
  })) p++; else f++;

  if (test('subagent: an interrupted sync launch (result recorded) vetoes a fresh unfinished subagent', () => {
    const { root } = subRoot('syint', '/a/syint', [...syncParent(), syncResult('toolu_sy')], subBusy, 60 * 1000);
    assert.strictEqual(subScan(root), 'incomplete');
  })) p++; else f++;

  // A SendMessage resume of a finished sync agent: the launch row is done, so only the
  // resume row can say the parent is parked on it.
  const sendMsg = (id: string, hex: string) => ({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to: hex, summary: 'fix round 2', message: 'x' } }], usage: { input_tokens: 1000 } } });
  const resumed = (id: string, hex: string) => ({ type: 'user', toolUseResult: { success: true, resumedAgentId: hex },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `{"success":true,"resumedAgentId":"${hex}"}` }] } });
  const resumeParent = (hex = 'a0b1c2d3') => [agentLaunch('toolu_sy'),
    { type: 'user', toolUseResult: { status: 'completed', agentId: hex }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sy', content: 'done' }] } },
    sendMsg('toolu_sm', hex), resumed('toolu_sm', hex), assistantDone()];

  if (test('subagent: parked on a SendMessage-resumed agent reads working', () => {
    assert.strictEqual(subScan(subRoot('smpark', '/a/smpark', resumeParent(), subBusy, 60 * 1000).root), 'working');
  })) p++; else f++;

  if (test('subagent: the resumed run\'s completion notification releases the park', () => {
    const { root } = subRoot('smdone', '/a/smdone', [...resumeParent(), notified('a0b1c2d3'), assistantDone()], subBusy, 60 * 1000);
    assert.strictEqual(subScan(root), 'idle');
  })) p++; else f++;

  if (test('subagent: no subagents/ directory leaves the ladder exactly as before', () => {
    const root = makeRoot([
      { dirName: '-a-nosub1', id: 'nosub1', mtimeMs: subNow - 6 * 60 * 1000, records: [metaRec('/a/nosub1', 'main'), ...syncParent().map(r => at(r, subT6))] },
      { dirName: '-a-nosub2', id: 'nosub2', mtimeMs: subNow - 7 * 60 * 1000, records: [metaRec('/a/nosub2', 'main'), ...bgParent().map(r => at(r, subT6))] }
    ]);
    const out = scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now: subNow, skipProcScan: true });
    assert.deepStrictEqual(out.sessions.map(s => [s.id, s.status]), [['nosub1', 'incomplete'], ['nosub2', 'idle']]);
    assert.strictEqual(scan.subagentRunning(path.join(root, '-a-nosub1', 'nosub1.jsonl'), 'nosub1', subNow), false);
  })) p++; else f++;

  if (test('subagent: a dead process still reads idle over a fresh unfinished subagent', () => {
    const { root } = subRoot('subdead', '/a/subdead', syncParent(), subBusy, 60 * 1000);
    assert.strictEqual(subScan(root, { skipProcScan: false, liveCwds: new Set(['/a/other']) }), 'idle');
  })) p++; else f++;


  // #541: the walks read each directory through dir-cache.ts and still stat every file.
  /** Every dir under (and including) `dir` gets its mtime moved 10 s into the past, so its listing is cacheable. */
  const ageTree = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) ageTree(path.join(dir, e.name));
    const t = (Date.now() - 10_000) / 1000;
    fs.utimesSync(dir, t, t);
  };
  /** The real `fs.readdirSync` calls `fn` makes on `root` or below it — every reader goes through this same default export. */
  const countReaddirs = <T>(root: string, fn: () => T): { readdirs: number; result: T } => {
    const real = fs.readdirSync;
    let readdirs = 0;
    (fs as any).readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
      const p = String(args[0]);
      if (p === root || p.startsWith(root + path.sep)) readdirs++;
      return (real as any)(...args);
    };
    try { return { result: fn(), readdirs }; }
    finally { (fs as any).readdirSync = real; }
  };

  if (test('dir cache: an append to an existing transcript shows on the next listTranscripts with no readdir', () => {
    const root = makeRoot([
      { dirName: '-a-one', id: 'one', records: [metaRec('/a/one', 'main')] },
      { dirName: '-a-two', id: 'two', records: [metaRec('/a/two', 'main')] }
    ]);
    ageTree(root);
    assert.strictEqual(countReaddirs(root, () => scan.listTranscripts(root)).readdirs, 3, 'cold: the root and both project dirs');
    const file = path.join(root, '-a-one', 'one.jsonl');
    fs.appendFileSync(file, '\n' + JSON.stringify(usageRec(7)));
    const st = fs.statSync(file);
    const { readdirs, result } = countReaddirs(root, () => scan.listTranscripts(root));
    const ref = result.find(t => t.id === 'one')!;
    assert.strictEqual(ref.size, st.size);
    assert.strictEqual(ref.mtimeMs, st.mtimeMs);
    assert.strictEqual(readdirs, 0, 'an append must not cost a readdir');
  })) p++; else f++;

  if (test('dir cache: a transcript created in a warm project dir is listed on the next listTranscripts', () => {
    const root = makeRoot([{ dirName: '-a-one', id: 'one', records: [metaRec('/a/one', 'main')] }]);
    ageTree(root);
    scan.listTranscripts(root);
    fs.writeFileSync(path.join(root, '-a-one', 'fresh.jsonl'), JSON.stringify(metaRec('/a/one', 'main')));
    assert.deepStrictEqual(scan.listTranscripts(root).map(t => t.id).sort(), ['fresh', 'one']);
  })) p++; else f++;

  /** Two project dirs; `s1` has two subagent files, `s2` is a session dir with no `subagents/`. */
  const usageRoot = (): string => {
    const root = makeRoot([
      { dirName: '-a-p1', id: 's1', records: [usageRec(1)] },
      { dirName: '-a-p2', id: 's2', records: [usageRec(2)] }
    ]);
    const sub = path.join(root, '-a-p1', 's1', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), JSON.stringify(usageRec(3)));
    fs.writeFileSync(path.join(sub, 'agent-b.jsonl'), JSON.stringify(usageRec(4)));
    fs.mkdirSync(path.join(root, '-a-p2', 's2'));
    return root;
  };
  /** The pre-#541 enumeration, rebuilt with plain readdirs: what listUsageTranscripts must still return. */
  const naiveUsage = (root: string) => {
    const out: { file: string; id: string; parentId: string | null }[] = [];
    for (const d of fs.readdirSync(root)) {
      for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith('.jsonl')) out.push({ file: path.join(root, d, e.name), id: e.name.slice(0, -6), parentId: null });
      }
    }
    for (const d of fs.readdirSync(root)) {
      for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const sub = path.join(root, d, e.name, 'subagents');
        if (!fs.existsSync(sub)) continue;
        for (const n of fs.readdirSync(sub)) if (n.endsWith('.jsonl')) out.push({ file: path.join(sub, n), id: n.slice(0, -6), parentId: e.name });
      }
    }
    return out;
  };
  const key = (r: { file: string; id: string; parentId: string | null }) => `${r.file}|${r.id}|${r.parentId}`;
  const usageKeys = (root: string) => scan.listUsageTranscripts(root).map(key).sort();

  if (test('dir cache: listUsageTranscripts returns the same refs as the plain enumeration, and a warm second call reads no dir', () => {
    const root = usageRoot();
    ageTree(root);
    const want = naiveUsage(root).map(key).sort();
    assert.strictEqual(want.length, 4);
    assert.deepStrictEqual(usageKeys(root), want);
    const warm = countReaddirs(root, () => usageKeys(root));
    assert.deepStrictEqual(warm.result, want);
    assert.strictEqual(warm.readdirs, 0, 'a warm tree costs 0 readdirs');
  })) p++; else f++;

  if (test('dir cache: five deleted sessions with subagents leave 2 entries held after the next usage walk, the root and the project', () => {
    resetDirCache();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-usage-deleted-'));
    const project = path.join(root, '-a-p1');
    const ids = ['s1', 's2', 's3', 's4', 's5'];
    for (const id of ids) {
      fs.mkdirSync(path.join(project, id, 'subagents'), { recursive: true });
      fs.writeFileSync(path.join(project, `${id}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(project, id, 'subagents', `agent-${id}.jsonl`), '{}\n');
    }
    ageTree(root);
    assert.strictEqual(scan.listUsageTranscripts(root).length, 10);
    assert.strictEqual(dirCacheStats().entries, 7);
    for (const id of ids) {
      fs.rmSync(path.join(project, id), { recursive: true });
      fs.rmSync(path.join(project, `${id}.jsonl`));
    }
    assert.strictEqual(scan.listUsageTranscripts(root).length, 0);
    assert.strictEqual(dirCacheStats().entries, 2);
  })) p++; else f++;

  if (test('dir cache: a subagent file written into a warm subagents/ dir appears with its parent id', () => {
    const root = usageRoot();
    ageTree(root);
    scan.listUsageTranscripts(root);
    fs.writeFileSync(path.join(root, '-a-p1', 's1', 'subagents', 'agent-x.jsonl'), JSON.stringify(usageRec(5)));
    const x = scan.listUsageTranscripts(root).find(t => t.id === 'agent-x');
    assert.ok(x, 'agent-x listed');
    assert.strictEqual(x!.parentId, 's1');
  })) p++; else f++;

  if (test('subagentRunning reuses an unchanged subagent file\'s verdict and re-reads it once it changes', () => {
    const { root, parentFile } = subRoot('subcache', '/a/subcache', bgParent(), subBusy, 60 * 1000);
    const reads = () => scan.subagentCheckStats().reads;
    const r0 = reads();
    assert.strictEqual(scan.subagentRunning(parentFile, 'subcache', subNow), true);
    assert.strictEqual(reads(), r0 + 1);
    assert.strictEqual(scan.subagentRunning(parentFile, 'subcache', subNow), true);
    assert.strictEqual(reads(), r0 + 1, 'unchanged file served from the verdict cache');
    fs.appendFileSync(path.join(root, '-a-subcache', 'subcache', 'subagents', 'agent-a0b1c2d3.jsonl'),
      '\n' + JSON.stringify({ ...assistantDone(), isSidechain: true }));
    assert.strictEqual(scan.subagentRunning(parentFile, 'subcache', subNow), false);
    assert.strictEqual(reads(), r0 + 2);
  })) p++; else f++;

  if (test('subagentRunning skips a subagent file past SUBAGENT_STALL_MS without reading it, and drops its held verdict', () => {
    const { root, parentFile } = subRoot('substale', '/a/substale', bgParent(), subBusy, 60 * 1000);
    assert.strictEqual(scan.subagentRunning(parentFile, 'substale', subNow), true);
    const { reads, entries } = scan.subagentCheckStats();
    const t = (subNow - scan.SUBAGENT_STALL_MS - 60 * 1000) / 1000;
    fs.utimesSync(path.join(root, '-a-substale', 'substale', 'subagents', 'agent-a0b1c2d3.jsonl'), t, t);
    assert.strictEqual(scan.subagentRunning(parentFile, 'substale', subNow), false);
    assert.strictEqual(scan.subagentCheckStats().reads, reads);
    assert.strictEqual(scan.subagentCheckStats().entries, entries - 1);
  })) p++; else f++;

  if (test('parentsWithFreshSubagents: a parent with a 1-minute-old agent file is returned; one past SUBAGENT_STALL_MS, none or a non-agent file is not', () => {
    const fresh = subRoot('pfresh', '/a/pfresh', bgParent(), subBusy, 60 * 1000);
    const ref = (root: string, id: string) => ({ file: path.join(root, '-a-' + id, id + '.jsonl'), id }) as scan.TranscriptRef;
    assert.deepStrictEqual(scan.parentsWithFreshSubagents([ref(fresh.root, 'pfresh')], subNow), [fresh.parentFile]);
    const stale = subRoot('pstale', '/a/pstale', bgParent(), subBusy, scan.SUBAGENT_STALL_MS + 1);
    assert.deepStrictEqual(scan.parentsWithFreshSubagents([ref(stale.root, 'pstale')], subNow), []);
    const bare = makeRoot([{ dirName: '-a-pbare', id: 'pbare', mtimeMs: subNow, records: [metaRec('/a/pbare', 'main')] }]);
    assert.deepStrictEqual(scan.parentsWithFreshSubagents([ref(bare, 'pbare')], subNow), []);
    const other = makeRoot([{ dirName: '-a-pother', id: 'pother', mtimeMs: subNow, records: [metaRec('/a/pother', 'main')] }]);
    const otherDir = path.join(other, '-a-pother', 'pother', 'subagents');
    fs.mkdirSync(otherDir, { recursive: true });
    const notAgent = path.join(otherDir, 'journal.jsonl');
    fs.writeFileSync(notAgent, JSON.stringify(assistantPending()));
    fs.utimesSync(notAgent, (subNow - 60 * 1000) / 1000, (subNow - 60 * 1000) / 1000);
    assert.deepStrictEqual(scan.parentsWithFreshSubagents([ref(other, 'pother')], subNow), []);
  })) p++; else f++;

  if (test('pruneSubagentVerdicts drops a verdict once its file is past SUBAGENT_STALL_MS, and keeps it at exactly the window', () => {
    const { parentFile } = subRoot('prune', '/a/prune', bgParent(), subBusy, 60 * 1000);
    scan.pruneSubagentVerdicts(Number.MAX_SAFE_INTEGER); // clear what earlier cases left, so this file's verdict is the only one held
    assert.strictEqual(scan.subagentRunning(parentFile, 'prune', subNow), true);
    const held = scan.subagentCheckStats().entries;
    assert.strictEqual(held, 1);
    const written = subNow - 60 * 1000;
    scan.pruneSubagentVerdicts(written + scan.SUBAGENT_STALL_MS);
    assert.strictEqual(scan.subagentCheckStats().entries, held, 'exactly at the window: kept');
    scan.pruneSubagentVerdicts(written + scan.SUBAGENT_STALL_MS + 1);
    assert.strictEqual(scan.subagentCheckStats().entries, held - 1, 'one ms past it: dropped');
  })) p++; else f++;

  if (test('a session that left the candidate pool has its verdicts dropped by a later scan past the window', () => {
    const { root } = subRoot('gone', '/a/gone', bgParent(), subBusy, 60 * 1000);
    scan.pruneSubagentVerdicts(Number.MAX_SAFE_INTEGER);
    const baseline = scan.subagentCheckStats().entries;
    assert.strictEqual(subScan(root), 'working');
    assert.strictEqual(scan.subagentCheckStats().entries, baseline + 1, 'the scan holds the subagent verdict');
    // Past the lookback the session is no candidate, so subagentRunning never visits its file again; only the per-scan prune can drop it.
    const later = subNow + 25 * 60 * 60 * 1000;
    for (let i = 0; i < 2; i++) scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now: later, skipProcScan: true });
    assert.strictEqual(scan.subagentCheckStats().entries, baseline);
  })) p++; else f++;

  // #368: the usage-limit record Claude Code appends to the session and to each of its subagents.
  const limitRec = { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', quotaLimits: { resetsAt: 1789749000, rateLimitType: 'five_hour' },
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', usage: { input_tokens: 0 }, content: [{ type: 'text', text: 'You\'ve hit your session limit' }] } };
  const subLimited = [{ type: 'user', message: { role: 'user', content: 'go' } }, limitRec];

  if (test('subagentRunning: a subagent ended by a usage limit is not running, though the parent\'s job says it is', () => {
    const limited = subRoot('sublim', '/a/sublim', bgParent(), subLimited, 60 * 1000);
    assert.strictEqual(scan.subagentRunning(limited.parentFile, 'sublim', subNow), false);
    // Same fixture but for the subagent's newest record, so the error record is what the guard turned on.
    const busy = subRoot('subbsy', '/a/subbsy', bgParent(), subBusy, 60 * 1000);
    assert.strictEqual(scan.subagentRunning(busy.parentFile, 'subbsy', subNow), true);
  })) p++; else f++;

  if (test('status: a parent parked on usage-limited subagents settles instead of reading working', () => {
    assert.strictEqual(subScan(subRoot('parlim', '/a/parlim', syncParent(), subLimited, 60 * 1000).root), 'incomplete');
  })) p++; else f++;

  if (test('subagentRunning: a subagent ended by an interrupt is not running, though the parent\'s job says it is', () => {
    const stopped = subRoot('subesc', '/a/subesc', bgParent(), [...subBusy, interruptRec], 60 * 1000);
    assert.strictEqual(scan.subagentRunning(stopped.parentFile, 'subesc', subNow), false);
    assert.strictEqual(subScan(stopped.root), 'idle');
    // The same parent over a subagent still mid-turn, so the interrupt record is what the answer turned on.
    assert.strictEqual(subScan(subRoot('subgo', '/a/subgo', bgParent(), subBusy, 60 * 1000).root), 'working');
  })) p++; else f++;

  if (test('sessionFromRef: a usage-limited session is pending while recent, idle once stale, and only then carries apiError', () => {
    const subT1 = new Date(subNow - 60 * 1000).toISOString();
    const root = makeRoot([
      { dirName: '-a-limfresh', id: 'limfresh', mtimeMs: subNow - 60 * 1000, records: [metaRec('/a/limfresh', 'main'), at(assistantPending(), subT1), at(limitRec, subT1)] },
      { dirName: '-a-limstale', id: 'limstale', mtimeMs: subNow - 6 * 60 * 1000, records: [metaRec('/a/limstale', 'main'), at(assistantPending(), subT6), at(limitRec, subT6)] },
      { dirName: '-a-limnone', id: 'limnone', mtimeMs: subNow - 60 * 1000, records: [metaRec('/a/limnone', 'main'), at(assistantDone(), subT1)] }
    ]);
    const row = (id: string) => scan.sessionFromRef(scan.findTranscript(root, id)!, { now: subNow, activeWindowMin: 5, liveCwds: null, lessons: null })!;
    const fresh = row('limfresh');
    assert.strictEqual(fresh.status, 'incomplete');
    assert.deepStrictEqual(fresh.apiError, { kind: 'rate_limit', text: 'You\'ve hit your session limit', resetsAtMs: 1789749000000 });
    assert.strictEqual(row('limstale').status, 'idle');
    assert.strictEqual(row('limstale').apiError?.kind, 'rate_limit');
    assert.strictEqual('apiError' in row('limnone'), false);
  })) p++; else f++;

  // #940: `incomplete` is two states, and only this key tells them apart. The cases that must not carry it check for the key, not for `false`.
  const turnOpenRow = (id: string, ageMin: number, ...records: any[]) => {
    const root = makeRoot([{ dirName: `-a-${id}`, id, mtimeMs: subNow - ageMin * 60 * 1000, records: [metaRec(`/a/${id}`, 'main'), ...records] }]);
    return scan.scanSessions({ maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 }, { root, now: subNow, skipProcScan: true }).sessions[0];
  };

  if (test('turnOpen: true on a row that went silent in the middle of its turn (stale + unfinished)', () => {
    const row = turnOpenRow('tosilent', 6, assistantPending());
    assert.strictEqual(row.status, 'incomplete');
    assert.strictEqual(row.turnOpen, true);
  })) p++; else f++;

  if (test('turnOpen: no key on an incomplete row whose turn ended, cleanly, on an API error or on an interrupt', () => {
    for (const [id, ...records] of [['todone', assistantDone()], ['tolimit', limitRec], ['toesc', assistantPending(), interruptRec]] as [string, ...any[]][]) {
      const row = turnOpenRow(id, 1, ...records);
      assert.strictEqual(row.status, 'incomplete', id);
      assert.strictEqual('turnOpen' in row, false, id);
    }
  })) p++; else f++;

  if (test('turnOpen: no key on a working or an idle row, a stale API-error row included', () => {
    for (const [id, ageMin, want, rec] of [
      ['tobusy', 1, 'working', assistantPending()], ['toidle', 30, 'idle', assistantDone()], ['tolimitidle', 30, 'idle', limitRec]
    ] as const) {
      const row = turnOpenRow(id, ageMin, rec);
      assert.strictEqual(row.status, want, id);
      assert.strictEqual('turnOpen' in row, false, id);
    }
  })) p++; else f++;

  if (test('turnOpen: no key on an unfinished turn whose process is gone, which reads idle', () => {
    const root = makeRoot([{ dirName: '-a-todead', id: 'todead', mtimeMs: subNow - 6 * 60 * 1000, records: [metaRec('/a/todead', 'main'), assistantPending()] }]);
    const row = scan.sessionFromRef(scan.findTranscript(root, 'todead')!, { now: subNow, activeWindowMin: 5, liveCwds: new Set(), lessons: null })!;
    assert.strictEqual(row.status, 'idle');
    assert.strictEqual('turnOpen' in row, false);
  })) p++; else f++;

  if (test('parsePsSessionIds: both flag spellings, claude lines only, charset-delimited', () => {
    const psOut = [
      '  111 /usr/local/bin/claude -p --session-id 11111111-1111-4111-8111-111111111111 --print',
      '  222 /usr/local/bin/claude -p --resume 22222222-2222-4222-8222-222222222222',
      '  333 /Users/x/Library/Application Support/Claude/claude-code/2.1.259/claude --session-id=33333333-3333-4333-8333-333333333333',
      '  444 /usr/bin/tail -f --resume 44444444-4444-4444-8444-444444444444',
      '  555 claude --resume a/b',
      ''
    ].join('\n');
    assert.deepStrictEqual(scan.parsePsSessionIds(psOut), new Set([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333'
    ]));
    assert.deepStrictEqual(scan.parsePsSessionIds(''), new Set());
  })) p++; else f++;

  if (test('parsePsSessionIds: a copy names its original with --resume but only runs its own id', () => {
    const O = '11111111-1111-4111-8111-111111111111';
    const N = '22222222-2222-4222-8222-222222222222';
    const ids = (args: string): string[] => [...scan.parsePsSessionIds(`  111 /usr/local/bin/claude -p ${args}`)];
    assert.deepStrictEqual(ids(`--resume ${O} --fork-session --session-id ${N} -n Copy of x`), [N]);
    assert.deepStrictEqual(ids(`--session-id ${N} --resume=${O} --fork-session`), [N]);
    assert.deepStrictEqual(ids(`--resume ${O} --session-id ${N}`), [O, N]);
    assert.deepStrictEqual(ids(`--resume ${O} --fork-session`), [], 'a terminal fork names no session of its own');
    assert.deepStrictEqual(ids(`--fork-session --resume ${O}`), []);
    assert.deepStrictEqual(ids(`why does --fork-session --resume ${O}`), [O], 'a prompt may come first as well');
    assert.deepStrictEqual(ids(`--resume ${O} why does --fork-session keep the id`), [O], 'a prompt is on the line too');
    assert.deepStrictEqual(ids(`--resume ${O} explain --resume ${N} --fork-session`), [O], 'each --resume is judged by its own neighbours');
    assert.deepStrictEqual([...scan.parsePsSessionIds(`1 claude --resume ${O} --fork-session --session-id ${N}\n2 claude --resume ${O}`)], [N, O]);
  })) p++; else f++;

  if (test('parsePsSessionIds: the short flag -r names a session as --resume does, with the same fork rules', () => {
    const O = '11111111-1111-4111-8111-111111111111';
    const N = '22222222-2222-4222-8222-222222222222';
    const ids = (cmd: string): string[] => [...scan.parsePsSessionIds(`  111 ${cmd}`)];
    assert.deepStrictEqual(ids(`claude -r ${O}`), [O]);
    assert.deepStrictEqual(ids(`claude -p -r ${O} hi`), [O]);
    assert.deepStrictEqual(ids(`claude -r ${O} --fork-session`), []);
    assert.deepStrictEqual(ids(`claude --fork-session -r ${O}`), []);
    assert.deepStrictEqual(ids(`claude -p -r ${O} --fork-session --session-id ${N}`), [N]);
  })) p++; else f++;

  if (test('parsePsSessionIds: -r counts only as a word of its own, before an id, on a claude line', () => {
    const O = '11111111-1111-4111-8111-111111111111';
    const ids = (cmd: string): string[] => [...scan.parsePsSessionIds(`  111 ${cmd}`)];
    assert.deepStrictEqual(ids(`claude --foo-r ${O}`), []);
    assert.deepStrictEqual(ids('claude -r'), []);
    assert.deepStrictEqual(ids('claude -r a/b'), []);
    assert.deepStrictEqual(ids(`grep -r ${O} .`), []);
  })) p++; else f++;

  if (test('parsePsSessionIds: a resume flag with no value (the picker) does not swallow the option after it', () => {
    const N = '22222222-2222-4222-8222-222222222222';
    for (const flag of ['-r', '--resume']) {
      assert.deepStrictEqual([...scan.parsePsSessionIds(`111 claude ${flag} --session-id ${N} --fork-session`)], [N], flag);
    }
  })) p++; else f++;

  if (test('liveSessionIds: a failing ps returns null — an unanswerable probe must never refuse', () => {
    scan.setPsRunner(() => { throw new Error('ps: command not found'); });
    try { assert.strictEqual(scan.liveSessionIds(), null); }
    finally { scan.setPsRunner(null); }
  })) p++; else f++;

  if (test('liveSessionIds: a working ps returns the ids its stdout names', () => {
    scan.setPsRunner(() => '  111 /usr/local/bin/claude -p --resume abc-1\n  222 /usr/bin/vim notes\n');
    try { assert.deepStrictEqual(scan.liveSessionIds(), new Set(['abc-1'])); }
    finally { scan.setPsRunner(null); }
  })) p++; else f++;


  /* ------------------------------------------ scanCandidates: the pool the poll's task warm folds (#721) */

  if (test('scanCandidates: archived, out-of-lookback and duplicate refs dropped; the maxSessions*2 newest left, newest first; every row among them', () => {
    const now = Date.now();
    const recs = (cwd: string) => [metaRec(cwd, 'main'), at(assistantDone(), new Date(now - 60_000).toISOString())];
    const root = makeRoot([
      { dirName: '-a', id: 'dup', records: recs('/x/alpha'), mtimeMs: now - 60_000 },
      { dirName: '-b', id: 'dup', records: recs('/x/alpha'), mtimeMs: now - 30_000 },
      { dirName: '-a', id: 'arch', records: recs('/x/alpha'), mtimeMs: now - 10_000 },
      { dirName: '-a', id: 'old', records: recs('/x/alpha'), mtimeMs: now - 100 * 3600_000 },
      ...[1, 2, 3, 4, 5].map(i => ({ dirName: '-a', id: `c${i}`, records: recs('/x/alpha'), mtimeMs: now - (60 + i) * 60_000 }))
    ]);
    const opts = { ...listingOpts, root, now, archivedIds: new Set(['arch']) };
    const cfg = { maxSessions: 2, lookbackHours: 48 };
    const pool = scan.scanCandidates(cfg, opts).candidates;
    assert.deepStrictEqual(pool.map(t => t.id), ['dup', 'c1', 'c2', 'c3']);
    assert.ok(pool[0]!.file.includes(path.sep + '-b' + path.sep), 'the newer half of the duplicated id');
    const rows = scan.scanSessions(cfg, opts).sessions;
    assert.ok(rows.length > 0);
    for (const r of rows) assert.ok(pool.some(t => t.id === r.id), r.id);
  })) p++; else f++;

  if (test('scanCandidates under a project filter: the wanted project\'s refs and unknown-project refs, each pool capped at maxSessions*2', () => {
    const now = Date.now();
    const iso = new Date(now - 60_000).toISOString();
    let k = 0;
    const spec = (id: string, records: unknown[]) => ({ dirName: '-p', id, records, mtimeMs: now - ++k * 60_000 });
    const root = makeRoot([
      ...[1, 2, 3, 4, 5].map(i => spec(`al${i}`, [metaRec('/x/alpha', 'main'), at(assistantDone(), iso)])),
      ...[1, 2, 3].map(i => spec(`be${i}`, [metaRec('/x/beta', 'main'), at(assistantDone(), iso)])),
      ...[1, 2, 3, 4, 5].map(i => spec(`un${i}`, [at(assistantDone(), iso)]))
    ]);
    const opts = { ...listingOpts, root, now, projects: new Set(['alpha']) };
    const pool = scan.scanCandidates({ maxSessions: 2, lookbackHours: 48 }, opts).candidates.map(t => t.id);
    assert.deepStrictEqual(pool.filter(id => id.startsWith('al')), ['al1', 'al2', 'al3', 'al4']);
    assert.deepStrictEqual(pool.filter(id => id.startsWith('un')), ['un1', 'un2', 'un3', 'un4']);
    assert.deepStrictEqual(pool.filter(id => id.startsWith('be')), []);
  })) p++; else f++;

  /** Two project dirs, three top-level transcripts, two `subagents/agent-*.jsonl` files and one file a level too deep. */
  const slicedRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-usage-sliced-'));
    fs.mkdirSync(path.join(root, '-a-p1', 's1', 'subagents', 'deeper'), { recursive: true });
    fs.mkdirSync(path.join(root, '-a-p2', 's3', 'subagents'), { recursive: true });
    for (const f of ['-a-p1/s1.jsonl', '-a-p1/s2.jsonl', '-a-p2/s3.jsonl', '-a-p1/s1/subagents/agent-a.jsonl', '-a-p2/s3/subagents/agent-b.jsonl',
      '-a-p1/s1/subagents/deeper/agent-x.jsonl']) fs.writeFileSync(path.join(root, f), '{}\n');
    return root;
  };

  if (await atest('listUsageTranscriptsInSlices deep-equals listUsageTranscripts: same refs, same order, parent ids, nothing deeper', async () => {
    const root = slicedRoot();
    const want = scan.listUsageTranscripts(root);
    assert.strictEqual(want.length, 5);
    assert.deepStrictEqual(await scan.listUsageTranscriptsInSlices(root), want);
    assert.deepStrictEqual(want.map(r => r.parentId), [null, null, null, 's1', 's3']);
    assert.ok(!want.some(r => r.id === 'agent-x'), 'a file under subagents/deeper/ is not listed');
  })) p++; else f++;

  if (await atest('listUsageTranscriptsInSlices yields to the event loop between units at a 0 ms slice', async () => {
    const root = slicedRoot();
    setWarmSliceMs(0);
    try {
      let ran = false;
      setImmediate(() => { ran = true; });
      const refs = await scan.listUsageTranscriptsInSlices(root);
      assert.strictEqual(refs.length, 5);
      assert.ok(ran, 'a setImmediate queued before the walk ran before it resolved');
    } finally {
      setWarmSliceMs(null);
    }
  })) p++; else f++;

  if (test('accountUuid: each row carries what the injected reader says of its evidence, and is absent without one', () => {
    const owned = (uuid: string) => ({ type: 'session-owner', accountUuid: uuid });
    const root = makeRoot([
      { dirName: '-p', id: 'a', records: [owned('A'), at(entryRec('cli'), '2026-07-01T10:00:00Z')] },
      { dirName: '-p', id: 'b', records: [owned('B'), at(entryRec('claude-desktop'), '2026-07-01T10:00:01Z')] },
      { dirName: '-p', id: 'c', records: [entryRec('cli')], mtimeMs: 5_000 }
    ]);
    const cfg = { maxSessions: 5, lookbackHours: 1e6, showAnalytics: false };
    const seen: unknown[] = [];
    const rows = scan.scanSessions(cfg, { root, accountOf: e => { seen.push(e); return e.owner; } }).sessions;
    assert.deepStrictEqual(Object.fromEntries(rows.map(r => [r.id, r.accountUuid])), { a: 'A', b: 'B', c: null });
    assert.deepStrictEqual(seen.sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1), [
      { sessionId: 'a', lastRecordMs: Date.parse('2026-07-01T10:00:00Z'), desktop: false, owner: 'A' },
      { sessionId: 'b', lastRecordMs: Date.parse('2026-07-01T10:00:01Z'), desktop: true, owner: 'B' },
      { sessionId: 'c', lastRecordMs: 5_000, desktop: false, owner: null }
    ]);
    assert.ok(scan.scanSessions(cfg, { root }).sessions.every(r => !('accountUuid' in r)));
  })) p++; else f++;

  /* ------------------------------------------ the account filter */
  // Newest first: five of A's, a row nobody claims, then three of B's: past the pool of a cap of 2 (4 refs), as an account used less is.
  const accNow = 1_700_000_000_000;
  const accountRoot = (): string => {
    const rec = (id: string, cwd: string, i: number, owner: string | null) => ({
      dirName: cwd.replaceAll('/', '-'), id, mtimeMs: accNow - i * 60_000,
      records: [...(owner ? [{ type: 'session-owner', accountUuid: owner }] : []), metaRec(cwd, 'main'), usageRec(1000)]
    });
    return makeRoot([
      ...[1, 2, 3, 4, 5].map(i => rec(`A${i}`, i === 2 ? '/a/beta' : '/a/alpha', i, 'A')),
      rec('X1', '/a/alpha', 6, null),
      rec('B1', '/a/alpha', 7, 'B'), rec('B2', '/a/beta', 8, 'B'), rec('B3', '/a/beta', 9, 'B')
    ]);
  };
  const accCfg = { maxSessions: 2, activeWindowMin: 5, lookbackHours: 24 };
  const ownerOf = (e: { owner: string | null }): string | null => e.owner;
  const idsOf = (over: Record<string, unknown>, cfg = accCfg): string[] =>
    scan.scanSessions(cfg, { root: accountRoot(), now: accNow, skipProcScan: true, accountOf: ownerOf, ...over }).sessions.map(s => s.id);

  if (test('scanSessions account filter is applied before the cap: an account whose rows are all older than the pool still fills it', () => {
    assert.deepStrictEqual(idsOf({}), ['A1', 'A2'], 'precondition: B is past the pool unfiltered');
    assert.deepStrictEqual(idsOf({ account: 'B' }), ['B1', 'B2']);
    assert.deepStrictEqual(idsOf({ account: null }), ['A1', 'A2']);
  })) p++; else f++;

  if (test('scanSessions account filter: a row no account claims is in no account\'s list', () => {
    const wide = { ...accCfg, maxSessions: 20 };
    assert.deepStrictEqual(idsOf({ account: 'A' }, wide), ['A1', 'A2', 'A3', 'A4', 'A5']);
    assert.deepStrictEqual(idsOf({ account: 'B' }, wide), ['B1', 'B2', 'B3']);
    assert.ok(idsOf({}, wide).includes('X1'));
  })) p++; else f++;

  if (test('scanSessions account filter: without a reader of accounts it filters nothing', () => {
    assert.deepStrictEqual(idsOf({ account: 'B', accountOf: undefined }), ['A1', 'A2']);
  })) p++; else f++;

  if (test('scanSessions account filter combines with the project filter, and neither narrows the project list', () => {
    assert.deepStrictEqual(idsOf({ account: 'B', projects: new Set(['beta']) }), ['B2', 'B3']);
    assert.deepStrictEqual(idsOf({ account: 'A', projects: new Set(['beta']) }), ['A2']);
    const out = scan.scanSessions(accCfg, { root: accountRoot(), now: accNow, skipProcScan: true, accountOf: ownerOf, account: 'B', projects: new Set(['beta']) });
    assert.deepStrictEqual(out.projects, ['alpha', 'beta']);
  })) p++; else f++;

  /* ------------------------------------------ #854: oversized records, command echoes, renewals */
  const okCfg = { maxSessions: 5, activeWindowMin: 5, lookbackHours: 24, showAnalytics: false };
  const bigResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(300_000) }] } };

  if (test('scanSessions: a session whose last record is a 300,000-character tool result keeps its row, working', () => {
    const now = 1_700_000_000_000;
    const root = makeRoot([{ dirName: '-a-big', id: 'big', mtimeMs: now - 1000, records: [metaRec('/a/big', 'main'), assistantPending(), bigResult] }]);
    const rows = scan.scanSessions(okCfg, { root, now, skipProcScan: true }).sessions;
    assert.deepStrictEqual(rows.map(r => [r.id, r.status, r.tokens]), [['big', 'working', 1000]]);
  })) p++; else f++;

  if (test('subagentRunning: a subagent whose last record is a 300,000-character tool result still runs', () => {
    const root = makeRoot([{
      dirName: '-a-par', id: 'par',
      records: [
        metaRec('/a/par', 'main'),
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Agent', input: { description: 'd', prompt: 'p' } }] } },
        { type: 'mode' }
      ]
    }]);
    const dir = path.join(root, '-a-par', 'par', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), [assistantPending(), bigResult].map(r => JSON.stringify(r)).join('\n') + '\n');
    assert.strictEqual(scan.subagentRunning(path.join(root, '-a-par', 'par.jsonl'), 'par', Date.now()), true);
    const parent = scan.findTranscript(root, 'par')!;
    assert.strictEqual(scan.sessionFromRef(parent, { now: Date.now(), activeWindowMin: 5, liveCwds: null, lessons: null })!.status, 'working');
  })) p++; else f++;

  if (test('scanSessions: /model after a finished turn reads incomplete, then idle — never working — and the session can be copied both times', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    resetListingCache();
    try {
      const cwd = path.join(home, 'proj');
      const id = '11111111-2222-4333-8444-555555555555';
      const root = path.join(home, '.claude', 'projects');
      fs.mkdirSync(path.join(root, '-proj'), { recursive: true });
      fs.mkdirSync(cwd);
      const now = Date.now();
      const said = (content: string) => ({ type: 'user', cwd, timestamp: new Date(now).toISOString(), message: { role: 'user', content } });
      fs.writeFileSync(path.join(root, '-proj', id + '.jsonl'), [
        { cwd, type: 'attachment' }, at(assistantDone(), new Date(now - 60_000).toISOString()),
        said('<command-name>/model</command-name>'), said('<local-command-stdout>Set model</local-command-stdout>')
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      for (const [when, want] of [[now, 'incomplete'], [now + 6 * 60_000, 'idle']] as const) {
        const { status } = scan.scanSessions(okCfg, { root, now: when, skipProcScan: true }).sessions[0]!;
        assert.strictEqual(status, want);
        assert.ok('t' in copyTarget(id, status, 'stands'), `copy refused while ${status}`);
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      resetListingCache();
    }
  })) p++; else f++;

  const renewals = (home: string, now: number) => Array.from({ length: 10 }, (_, i) =>
    ({ dirName: '-refresh', id: `r${i}`, mtimeMs: now - (i + 1) * 1000, records: [metaRec(refreshCwd(home), 'main'), usageRec(10)] }));

  if (test('scanCandidates: 10 renewals newer than 5 real sessions take no pool slot: 5 rows', () => {
    const now = 1_700_000_000_000;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const real = [1, 2, 3, 4, 5].map(i => ({ dirName: '-a-real', id: `x${i}`, mtimeMs: now - i * 60_000, records: [metaRec('/a/real', 'main'), usageRec(1000)] }));
    const opts = { root: makeRoot([...renewals(home, now), ...real]), now, homeDir: home, skipProcScan: true };
    assert.deepStrictEqual(scan.scanSessions(okCfg, opts).sessions.map(s => s.id), ['x1', 'x2', 'x3', 'x4', 'x5']);
    assert.deepStrictEqual(scan.scanCandidates(okCfg, opts).candidates.map(c => c.id), ['x1', 'x2', 'x3', 'x4', 'x5']);
  })) p++; else f++;

  if (test('scanCandidates with a project filter: renewals do not fill the pool of unknown projects either', () => {
    const now = 1_700_000_000_000;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const root = makeRoot([...renewals(home, now), { dirName: '-x-nocwd', id: 'u1', mtimeMs: now - 60_000, records: [usageRec(1000)] }]);
    const opts = { root, now, homeDir: home, skipProcScan: true, projects: new Set(['nocwd']) };
    assert.deepStrictEqual(scan.scanCandidates(okCfg, opts).candidates.map(c => c.id), ['u1']);
    assert.deepStrictEqual(scan.scanSessions(okCfg, opts).sessions.map(s => s.id), ['u1']);
  })) p++; else f++;

  if (test('scanCandidates with an account filter reads no renewal\'s tail', () => {
    const now = 1_700_000_000_000;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const asked: string[] = [];
    const root = makeRoot([...renewals(home, now), { dirName: '-a-real', id: 'x1', mtimeMs: now - 60_000, records: [metaRec('/a/real', 'main'), usageRec(1000)] }]);
    scan.scanCandidates(okCfg, { root, now, homeDir: home, skipProcScan: true, account: 'A', accountOf: e => { asked.push(e.sessionId); return 'A'; } });
    assert.deepStrictEqual(asked, ['x1']);
  })) p++; else f++;

  /* ------------------------------------------ #1084: the pool ranks by newest message, never by file mtime */
  const rankNow = 1_700_000_000_000;
  const MIN = 60_000;
  const rankCfg = { maxSessions: 5, activeWindowMin: 5, lookbackHours: 48, showAnalytics: false };
  const costState = { type: 'cost-state', totalCostUSD: 1 };
  /**
   * A session whose newest message is `saidMin` minutes old. With `touchedMin` Claude Code appended a `cost-state` record that long ago, with no turn run, so
   * the file is newer than anything said in it. `cwd: null` leaves the head without one; `owner` stamps the account.
   */
  const said = (id: string, saidMin: number, o: { touchedMin?: number; cwd?: string | null; rec?: object; owner?: string; dirName?: string } = {}): Spec => {
    const cwd = o.cwd === undefined ? '/a/alpha' : o.cwd;
    return {
      dirName: o.dirName ?? '-a-alpha', id, mtimeMs: rankNow - (o.touchedMin ?? saidMin) * MIN,
      records: [
        ...(o.owner ? [{ type: 'session-owner', accountUuid: o.owner }] : []),
        ...(cwd ? [metaRec(cwd, 'main')] : []),
        at(o.rec ?? assistantDone(), new Date(rankNow - saidMin * MIN).toISOString()),
        ...(o.touchedMin === undefined ? [] : [costState])
      ]
    };
  };
  const nine = (make: (i: number) => Spec): Spec[] => [1, 2, 3, 4, 5, 6, 7, 8, 9].map(make);
  const rankOpts = (specs: Spec[], over: Partial<scan.ScanOptions> = {}): scan.ScanOptions =>
    ({ root: makeRoot(specs), now: rankNow, liveCwds: null, ...over });
  const rowIds = (specs: Spec[], over: Partial<scan.ScanOptions> = {}, cfg = rankCfg): string[] =>
    scan.scanSessions(cfg, rankOpts(specs, over)).sessions.map(s => s.id);
  const poolIds = (specs: Spec[], over: Partial<scan.ScanOptions> = {}, cfg = rankCfg): string[] =>
    scan.scanCandidates(cfg, rankOpts(specs, over)).candidates.map(t => t.id);

  if (test('scanSessions: nine idle transcripts touched at once do not push a session waiting on a question off the board', () => {
    const opts = rankOpts([said('waiting', 10, { rec: assistantQuestion() }), ...nine(i => said(`idle${i}`, 120 + i * 60))]);
    const want = ['waiting', 'idle1', 'idle2', 'idle3', 'idle4'];
    assert.deepStrictEqual(scan.scanSessions(rankCfg, opts).sessions.map(s => s.id), want, 'precondition: before the touch');
    for (let i = 1; i <= 9; i++) {
      const file = path.join(opts.root!, '-a-alpha', `idle${i}.jsonl`);
      fs.appendFileSync(file, '\n' + JSON.stringify(costState));
      fs.utimesSync(file, (rankNow - MIN) / 1000, (rankNow - MIN) / 1000);
    }
    const after = scan.scanSessions(rankCfg, opts).sessions;
    assert.deepStrictEqual(after.map(s => s.id), want);
    assert.strictEqual(after[0]!.status, 'question');
  })) p++; else f++;

  if (test('scanSessions with nothing touched: the newest five, from exactly maxSessions*2 tails of 30 transcripts', () => {
    const opts = rankOpts(Array.from({ length: 30 }, (_, i) => said(`s${i + 1}`, (i + 1) * 10)));
    resetTranscriptMemo();
    assert.deepStrictEqual(scan.scanSessions(rankCfg, opts).sessions.map(s => s.id), ['s1', 's2', 's3', 's4', 's5']);
    assert.strictEqual(transcriptMemoStats().scans, 10);
  })) p++; else f++;

  if (test('scanCandidates: a touched transcript whose message is older than ten others is not in the pool', () => {
    const ten = Array.from({ length: 10 }, (_, i) => said(`s${i + 1}`, (i + 1) * 10));
    assert.deepStrictEqual(poolIds([said('touched', 600, { touchedMin: 1 }), ...ten]), ten.map(s => s.id));
  })) p++; else f++;

  if (test('scanSessions: two sessions whose message order is the reverse of their mtime order come back in message order', () => {
    assert.deepStrictEqual(rowIds([said('touched', 120, { touchedMin: 1 }), said('spoke', 60)]), ['spoke', 'touched']);
  })) p++; else f++;

  if (test('scanSessions: a transcript with no message time still ranks by its mtime', () => {
    const bare: Spec = { dirName: '-a-alpha', id: 'bare', mtimeMs: rankNow - 30 * MIN, records: [metaRec('/a/alpha', 'main'), usageRec(1000)] };
    assert.deepStrictEqual(rowIds([said('touched', 40, { touchedMin: 1 }), bare, said('newer', 20)]), ['newer', 'bare', 'touched']);
  })) p++; else f++;

  if (test('scanSessions project filter: nine touched sessions of the wanted project do not push out its waiting one', () => {
    const specs = [
      said('waiting', 10, { rec: assistantQuestion() }), ...nine(i => said(`idle${i}`, 120 + i * 60, { touchedMin: 1 })), said('other', 5, { cwd: '/b/beta' })
    ];
    assert.deepStrictEqual(rowIds(specs, { projects: new Set(['alpha']) }), ['waiting', 'idle1', 'idle2', 'idle3', 'idle4']);
  })) p++; else f++;

  if (test('scanSessions project filter: nor do nine touched files with no cwd in the head, which only the parsed row names', () => {
    const specs = [said('waiting', 10, { rec: assistantQuestion() }), ...nine(i => said(`idle${i}`, 120 + i * 60, { touchedMin: 1, cwd: null }))];
    assert.deepStrictEqual(rowIds(specs, { projects: new Set(['alpha']) }), ['waiting', 'idle1', 'idle2', 'idle3', 'idle4']);
  })) p++; else f++;

  if (test('scanSessions account filter: nine touched sessions of the account do not push out its waiting one', () => {
    const specs = [
      said('waiting', 10, { rec: assistantQuestion(), owner: 'B' }), ...nine(i => said(`idle${i}`, 120 + i * 60, { touchedMin: 1, owner: 'B' })),
      said('other', 5, { owner: 'A' })
    ];
    assert.deepStrictEqual(rowIds(specs, { account: 'B', accountOf: e => e.owner }), ['waiting', 'idle1', 'idle2', 'idle3', 'idle4']);
  })) p++; else f++;

  if (test('scanCandidates with an account filter asks no file of a closed pool for its account', () => {
    const asked: string[] = [];
    // alpha's pool of two closes at a2; the unknown pool stays open to u1, so the walk goes on past a3 and a4 without reading them.
    const specs = [
      said('a1', 1, { owner: 'A' }), said('a2', 2, { owner: 'A' }), said('a3', 3, { owner: 'A' }), said('a4', 4, { owner: 'A' }),
      said('u1', 5, { owner: 'A', cwd: null })
    ];
    const pool = poolIds(specs, { account: 'A', accountOf: e => { asked.push(e.sessionId); return e.owner; }, projects: new Set(['alpha']) },
      { ...rankCfg, maxSessions: 1 });
    assert.deepStrictEqual(pool, ['a1', 'a2', 'u1']);
    assert.deepStrictEqual(asked, ['a1', 'a2', 'u1']);
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
