import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _analyticsCacheSize, _resetAnalyticsCache, listReports, reviewStatus } from '../../server/lib/analytics.js';
import { analyzeSession } from '../../server/lib/analyze.js';
import { _resetSessionSpendCache } from '../../server/lib/session-spend.js';
import { failListings, failReads, failStats } from '../fs-bytes.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Build a tmp fake home with a session-analytics-log + N transcripts. */
function fakeHome(opts: { sessionAnalyticsLog?: string; transcripts?: Record<string, unknown[]> } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-analytics-'));
  const projDir = path.join(home, '.claude', 'projects', '-tmp-demo');
  fs.mkdirSync(projDir, { recursive: true });
  for (const [id, records] of Object.entries(opts.transcripts ?? {})) {
    fs.writeFileSync(path.join(projDir, `${id}.jsonl`), records.map(r => JSON.stringify(r)).join('\n'));
  }
  if (opts.sessionAnalyticsLog !== undefined) {
    fs.writeFileSync(path.join(home, '.claude', 'session-analytics-log.md'), opts.sessionAnalyticsLog);
  }
  return home;
}

/** Minimal assistant turn with usage + a tool_use. */
function turn(cwd: string, iso: string) {
  return {
    cwd,
    timestamp: iso,
    message: {
      role: 'assistant',
      model: 'claude-opus-4-8',
      usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 1000 },
      content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]
    }
  };
}

const logLine = (date: string, project: string, id: string, lesson: string) =>
  `- ${date} [${project}] ${id}: 160 billable (1.16k ctx), top cost Read. Lesson: ${lesson}`;

export async function run(): Promise<number> {
  console.log('analytics.test.ts');
  let ok = 0, n = 0;
  // Cases run in order, each after the one before it settled: they share the module's analysis cache.
  let chain = Promise.resolve();
  const t = (name: string, fn: () => void | Promise<void>) => { chain = chain.then(async () => { n++; if (await test(name, fn)) ok++; }); };

  t('logged session → enriched report (lesson + live analysis)', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: logLine('2026-07-12', 'demo', 'abc12345', 'keep it tight.'),
      transcripts: { 'abc12345-0000-1111-2222-333344445555': [turn('/tmp/demo', '2026-07-12T10:00:00.000Z')] }
    });
    const reports = await listReports(5, { homeDir: home });
    assert.equal(reports.length, 1);
    const r = reports[0];
    assert.equal(r.sessionId, 'abc12345-0000-1111-2222-333344445555'); // resolved from prefix
    assert.equal(r.project, 'demo');
    assert.equal(r.lesson, 'keep it tight.');
    assert.equal(r.loggedAt, '2026-07-12');
    assert.ok(r.analysis, 'analysis present');
    assert.equal(r.analysis!.totals.billableApprox, 160); // 100+50+10
  });

  // #312: a session split across two project dirs (a `cd` into a worktree) resolves to its live half, whichever
  // dir `readdirSync` yields first — so run it with the halves' dir names both ways round.
  for (const [oldDir, newDir] of [['-a-old', '-z-new'], ['-z-old', '-a-new']]) {
    t(`split session → the newer half's cwd (old half in ${oldDir})`, async () => {
      const home = fakeHome({ sessionAnalyticsLog: logLine('2026-07-12', 'demo', 'split123', 'one id, two dirs.') });
      const id = 'split123-0000-1111-2222-333344445555';
      const write = (dirName: string, cwd: string, mtimeSec: number) => {
        const dir = path.join(home, '.claude', 'projects', dirName);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${id}.jsonl`);
        fs.writeFileSync(file, JSON.stringify(turn(cwd, '2026-07-12T10:00:00.000Z')));
        fs.utimesSync(file, mtimeSec, mtimeSec);
      };
      write(oldDir, '/old', 1_000_000);
      write(newDir, '/new', 2_000_000);
      const reports = await listReports(5, { homeDir: home });
      assert.equal(reports.length, 1);
      assert.equal(reports[0].cwd, '/new');
    });
  }

  t('missing transcript → lesson kept, analysis null, project from log', async () => {
    const home = fakeHome({ sessionAnalyticsLog: logLine('2026-07-12', 'ghostproj', 'deadbeef', 'still logged.') });
    const reports = await listReports(5, { homeDir: home });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].analysis, null);
    assert.equal(reports[0].lesson, 'still logged.');
    assert.equal(reports[0].project, 'ghostproj');
    assert.equal(reports[0].sessionId, 'deadbeef'); // falls back to the prefix
  });

  t('newest-first, deduped by session, capped by limit', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: [
        logLine('2026-07-10', 'demo', 'aaaa1111', 'old lesson for a.'),
        logLine('2026-07-11', 'demo', 'bbbb2222', 'lesson b.'),
        logLine('2026-07-12', 'demo', 'cccc3333', 'lesson c.'),
        logLine('2026-07-13', 'demo', 'aaaa1111', 'NEW lesson for a.')
      ].join('\n')
    });
    const all = await listReports(10, { homeDir: home });
    assert.deepEqual(all.map(r => r.sessionId), ['aaaa1111', 'cccc3333', 'bbbb2222']); // a newest (re-logged), deduped
    assert.equal(all[0].lesson, 'NEW lesson for a.');
    const capped = await listReports(2, { homeDir: home });
    assert.deepEqual(capped.map(r => r.sessionId), ['aaaa1111', 'cccc3333']);
  });

  t('no session-analytics-log → []', async () => {
    const home = fakeHome({});
    assert.deepEqual(await listReports(5, { homeDir: home }), []);
  });

  // --- lesson lifecycle + review sweep ------------------------------------

  t('status line rides along on the report; unstatused lesson stays open', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: [
        logLine('2026-07-12', 'demo', 'abc12345', 'keep it tight.'),
        logLine('2026-07-13', 'demo', 'dddd4444', 'no status for this one.'),
        '- 2026-08-01 [demo] abc12345: status actioned — added to project CLAUDE.md'
      ].join('\n'),
      transcripts: { 'abc12345-0000-1111-2222-333344445555': [turn('/tmp/demo', '2026-07-12T10:00:00.000Z')] }
    });
    const byId = Object.fromEntries((await listReports(5, { homeDir: home })).map(r => [r.sessionId.slice(0, 8), r]));
    // Matched against the RESOLVED full session id, not just the logged prefix.
    assert.deepEqual(byId['abc12345'].lessonStatus, {
      status: 'actioned', date: '2026-08-01', note: 'added to project CLAUDE.md'
    });
    assert.equal(byId['dddd4444'].lessonStatus, null);
  });

  t('verdict line rides along on the report; a session without one carries null', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: [
        logLine('2026-07-12', 'demo', 'abc12345', 'keep it tight.'),
        logLine('2026-07-13', 'demo', 'dddd4444', 'no verdict for this one.'),
        '- 2026-08-01 [demo] abc12345: status actioned — added to project CLAUDE.md',
        '- 2026-08-20 [demo] abc12345: verdict helped — errorSignals.retries median 4 → 1 over 5 sessions (before 5)'
      ].join('\n'),
      transcripts: { 'abc12345-0000-1111-2222-333344445555': [turn('/tmp/demo', '2026-07-12T10:00:00.000Z')] }
    });
    const byId = Object.fromEntries((await listReports(5, { homeDir: home })).map(r => [r.sessionId.slice(0, 8), r]));
    assert.deepEqual(byId['abc12345'].lessonVerdict, {
      verdict: 'helped', date: '2026-08-20', note: 'errorSignals.retries median 4 → 1 over 5 sessions (before 5)'
    });
    assert.equal(byId['abc12345'].lessonStatus?.status, 'actioned');
    assert.equal(byId['dddd4444'].lessonVerdict, null);
  });

  t('a status line alone never creates a report', async () => {
    const home = fakeHome({ sessionAnalyticsLog: '- 2026-08-01 [demo] abc12345: status actioned — no lesson logged' });
    assert.deepEqual(await listReports(5, { homeDir: home }), []);
  });

  t('reviewStatus: empty log is never due', async () => {
    const home = fakeHome({});
    assert.deepEqual(reviewStatus({ homeDir: home, now: new Date('2026-08-09T00:00:00Z') }), {
      lastReviewAt: null, reviewDue: false
    });
  });

  t('reviewStatus: lessons but no marker → due', async () => {
    const home = fakeHome({ sessionAnalyticsLog: logLine('2026-07-12', 'demo', 'abc12345', 'x.') });
    const s = reviewStatus({ homeDir: home, now: new Date('2026-08-09T00:00:00Z') });
    assert.equal(s.lastReviewAt, null);
    assert.equal(s.reviewDue, true);
  });

  t('reviewStatus: 7-day boundary', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: [
        logLine('2026-07-12', 'demo', 'abc12345', 'x.'),
        '- 2026-08-01 review: swept 3 lessons'
      ].join('\n')
    });
    const at = (iso: string) => reviewStatus({ homeDir: home, now: new Date(iso) });
    assert.equal(at('2026-08-08T00:00:00Z').reviewDue, false); // exactly 7 days — still fresh
    assert.equal(at('2026-08-08T12:00:00Z').reviewDue, true);  // past 7 days
    assert.equal(at('2026-08-08T12:00:00Z').lastReviewAt, '2026-08-01');
  });

  t('reviewStatus: `none` lessons are born closed — a log of only them is never due', async () => {
    const nones = [
      logLine('2026-07-12', 'demo', 'abc12345', 'none — routine, nothing new.'),
      logLine('2026-07-13', 'demo', 'dddd4444', 'None - x')
    ];
    const now = new Date('2026-08-09T00:00:00Z');
    assert.equal(reviewStatus({ homeDir: fakeHome({ sessionAnalyticsLog: nones.join('\n') }), now }).reviewDue, false);
    const withOne = [...nones, logLine('2026-07-14', 'demo', 'eeee5555', 'batch the reads.')].join('\n');
    assert.equal(reviewStatus({ homeDir: fakeHome({ sessionAnalyticsLog: withOne }), now }).reviewDue, true);
  });

  t('report: a tailed lesson carries its fields and clean text; a none lesson is flagged, not open', async () => {
    const home = fakeHome({
      sessionAnalyticsLog: [
        logLine('2026-07-12', 'demo', 'abc12345',
          'read less. ‖ cue: big reads · component: habit · evidence: byTool[Read] · confidence: low (one session)'),
        logLine('2026-07-13', 'demo', 'dddd4444', 'none — nothing new.')
      ].join('\n')
    });
    const byId = Object.fromEntries((await listReports(5, { homeDir: home })).map(r => [r.sessionId.slice(0, 8), r]));
    assert.equal(byId['abc12345'].lesson, 'read less.');
    assert.deepEqual(byId['abc12345'].lessonFields, {
      cue: 'big reads', component: 'habit', evidence: 'byTool[Read]', confidence: 'low', confidenceReason: 'one session'
    });
    assert.equal(byId['abc12345'].lessonNone, undefined);
    assert.equal(byId['dddd4444'].lessonNone, true);
    assert.equal(byId['dddd4444'].lessonFields, undefined);
    assert.equal(byId['dddd4444'].lesson, 'none — nothing new.');
  });

  // ── #459: the analysis is memoised per transcript, keyed on the main file and its subagents/ dir ──
  const SID = 'abc12345-0000-1111-2222-333344445555';
  const cacheHome = (records: unknown[], log = logLine('2026-07-12', 'demo', 'abc12345', 'keep it tight.')) => {
    _resetAnalyticsCache();
    const home = fakeHome({ sessionAnalyticsLog: log, transcripts: { [SID]: records } });
    const file = path.join(home, '.claude', 'projects', '-tmp-demo', `${SID}.jsonl`);
    return { home, file, subDir: path.join(file.replace(/\.jsonl$/, ''), 'subagents') };
  };
  const first = async (home: string) => (await listReports(5, { homeDir: home }))[0];
  const appendRec = (file: string, rec: unknown) => fs.appendFileSync(file, '\n' + JSON.stringify(rec));
  /** A finished sync Agent launch the subagent file `agent-sub1.jsonl` belongs to. */
  const agentWorld = () => [
    turn('/tmp/demo', '2026-07-12T10:00:00.000Z'),
    { timestamp: '2026-07-12T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_S', name: 'Agent', input: { subagent_type: 'Explore', description: 'look' } }] } },
    { timestamp: '2026-07-12T10:00:09.000Z', toolUseResult: { agentId: 'sub1', totalTokens: 10 },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_S', content: 'done' }] } }
  ];
  const subUsage = (id: string, inp: number) =>
    JSON.stringify({ isSidechain: true, timestamp: '2026-07-12T10:00:05.000Z', message: { role: 'assistant', id, usage: { input_tokens: inp, output_tokens: 0 }, content: [] } });

  t('cache: an unchanged transcript returns the memoised analysis object', async () => {
    const { home, file } = cacheHome([turn('/tmp/demo', '2026-07-12T10:00:00.000Z')]);
    const a1 = (await first(home)).analysis;
    const a2 = (await first(home)).analysis;
    assert.ok(a1);
    assert.strictEqual(a2, a1);
    assert.deepStrictEqual(a1, analyzeSession(file, SID));
  });

  t('cache: appending to the main transcript re-runs the analysis', async () => {
    const { home, file } = cacheHome([turn('/tmp/demo', '2026-07-12T10:00:00.000Z')]);
    const a1 = (await first(home)).analysis!;
    appendRec(file, {
      timestamp: '2026-07-12T10:01:00.000Z',
      message: { role: 'assistant', id: 'msg_more', model: 'claude-opus-4-8', usage: { input_tokens: 100 }, content: [] }
    });
    const a2 = (await first(home)).analysis!;
    assert.notStrictEqual(a2, a1);
    assert.equal(a2.totals.input, a1.totals.input + 100);
    assert.equal(a2.perTurn.count, a1.perTurn.count + 1);
  });

  t('cache: a subagent file alone re-runs the analysis, and so does appending to it', async () => {
    const { home, file, subDir } = cacheHome(agentWorld());
    const st = fs.statSync(file);
    const a1 = (await first(home)).analysis!;
    assert.equal(a1.subagentTotals.usage.combined, 0);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'agent-sub1.jsonl'), subUsage('m1', 700));
    assert.equal(fs.statSync(file).mtimeMs, st.mtimeMs);
    assert.equal(fs.statSync(file).size, st.size);
    const a2 = (await first(home)).analysis!;
    assert.notStrictEqual(a2, a1);
    assert.equal(a2.subagentTotals.usage.combined, 700);
    fs.appendFileSync(path.join(subDir, 'agent-sub1.jsonl'), '\n' + subUsage('m2', 50));
    const a3 = (await first(home)).analysis!;
    assert.notStrictEqual(a3, a2);
    assert.equal(a3.subagentTotals.usage.combined, 750);
  });

  t('cache: a .meta.json sidecar alone re-runs the analysis', async () => {
    const { home, subDir } = cacheHome(agentWorld());
    const a1 = (await first(home)).analysis;
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'agent-sub1.meta.json'), JSON.stringify({ toolUseId: 'toolu_S' }));
    assert.notStrictEqual((await first(home)).analysis, a1);
  });

  t('cache: a null analysis is never stored — an unreadable transcript is retried', async () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root reads a 000 file)'); return; }
    const { home, file } = cacheHome([turn('/tmp/demo', '2026-07-12T10:00:00.000Z')]);
    const before = fs.statSync(file);
    fs.chmodSync(file, 0o000);
    try {
      assert.equal((await first(home)).analysis, null);
      assert.equal(_analyticsCacheSize(), 0);
    } finally {
      fs.chmodSync(file, 0o644);
    }
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
    assert.ok((await first(home)).analysis);
  });

  t('cache: an analysis made while the subagent folder or a sidecar could not be read is not stored (#949)', async () => {
    const world = agentWorld() as any[];
    delete world[2].toolUseResult.agentId; // so only the sidecar pairs the launch with its transcript
    for (const breaks of [
      (subDir: string) => failListings(p => p === subDir, 1), // the first listing is the memo key's
      (subDir: string) => failReads(p => p.startsWith(subDir) && p.endsWith('.meta.json')),
      (subDir: string) => failStats(p => p.startsWith(subDir) && p.endsWith('.meta.json'))
    ]) {
      _resetSessionSpendCache();
      const { home, subDir } = cacheHome(world);
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'agent-sub1.jsonl'), subUsage('m1', 700));
      fs.writeFileSync(path.join(subDir, 'agent-sub1.meta.json'), JSON.stringify({ toolUseId: 'toolu_S' }));
      const totals = async () => (await first(home)).analysis!.subagentTotals;
      const broken = breaks(subDir);
      let lacking: unknown;
      try { lacking = await totals(); } finally { broken.restore(); }
      assert.ok(broken.failures() > 0);
      assert.equal(_analyticsCacheSize(), 0);
      const whole = await totals();
      assert.notDeepEqual(whole, lacking, 'the case hid nothing');
      assert.equal(whole.usage.combined, 700);
      assert.equal(_analyticsCacheSize(), 1);
    }
  });

  t('cache: bounded to the sessions the latest call looked up', async () => {
    _resetAnalyticsCache();
    const ids = ['aaaa1111', 'bbbb2222', 'cccc3333'];
    const home = fakeHome({
      sessionAnalyticsLog: ids.map((id, i) => logLine(`2026-07-1${i + 1}`, 'demo', id, `lesson ${i}.`)).join('\n'),
      transcripts: Object.fromEntries(ids.map(id => [`${id}-0000-1111-2222-333344445555`, [turn('/tmp/demo', '2026-07-12T10:00:00.000Z')]]))
    });
    const all = await listReports(3, { homeDir: home });
    assert.equal(_analyticsCacheSize(), 3);
    const one = await listReports(1, { homeDir: home });
    assert.equal(_analyticsCacheSize(), 1);
    assert.strictEqual(one[0].analysis, all.find(r => r.sessionId === one[0].sessionId)!.analysis); // the newest one kept its memo
  });

  t('cache: only the analysis is memoised — report fields read the log live', async () => {
    const { home } = cacheHome([turn('/tmp/demo', '2026-07-12T10:00:00.000Z')]);
    const r1 = (await first(home));
    assert.equal(r1.lessonStatus, null);
    fs.appendFileSync(path.join(home, '.claude', 'session-analytics-log.md'), '\n- 2026-08-01 [demo] abc12345: status actioned — done');
    const r2 = (await first(home));
    assert.strictEqual(r2.analysis, r1.analysis);
    assert.equal(r2.lessonStatus?.status, 'actioned');
  });

  await chain;
  console.log(`  ${ok}/${n}`);
  return n - ok;
}
