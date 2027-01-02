/**
 * `GET /api/routines` and `GET /api/routines/runs` — five job files, one per state the ledger tells apart (drawn sorted by name):
 * - broken-job: a file that does not parse, so the row draws its error and no routine.
 * - nightly-sync: a `claude` fan-out over the pins, installed, last run ok across both repos.
 * - pr-triage: a single-cwd `claude` job, installed, last run failed.
 * - prune-branches: a `shell` job, paused.
 * - weekly-report: a `claude` job running now.
 * The runs list carries one of each run state (running, ok, failed, lost, refused), newest first.
 * `foldedRuns` is a second answer to the runs request, for the shots of a row folded open.
 */
import type { RoutineJob, RoutineJobRow, RoutineRun, RoutineRunsResponse, RoutineStats, RoutineStep, RoutinesResponse } from '../../../shared/types.js';

import { DAY, EPOCH, HOUR, MIN, SEC, agoIso, ago } from './epoch.js';
import { HOME, PROJECTS, SESSION_IDS } from './sessions.js';

const DIR = `${HOME}/.claude/routines/jobs`;

function job(over: Partial<RoutineJob> & Pick<RoutineJob, 'name' | 'cron' | 'run'>): RoutineJob {
  return {
    foreach: null,
    cwd: null,
    enabled: true,
    model: null,
    effort: null,
    permissionMode: null,
    allowedTools: null,
    maxTurns: null,
    timeoutMs: 30 * MIN,
    when: null,
    body: '',
    script: null,
    ...over
  };
}

function step(over: Partial<RoutineStep> & Pick<RoutineStep, 'index' | 'startedAt'>): RoutineStep {
  return {
    repo: null,
    cwd: null,
    endedAt: null,
    outcome: null,
    ms: null,
    exit: null,
    why: null,
    tail: null,
    costUsd: null,
    tokensIn: null,
    tokensOut: null,
    turns: null,
    model: null,
    sessionId: null,
    ...over
  };
}

/** A claude step that finished `endAgo` before EPOCH after running `ms`. */
function claudeStep(index: number, repo: string | null, endAgo: number, ms: number, outcome: RoutineStep['outcome'], extra: Partial<RoutineStep> = {}): RoutineStep {
  return step({
    index, repo, cwd: repo ? `${HOME}/code/${repo}` : `${HOME}/code/${PROJECTS.aurora.name}`,
    startedAt: agoIso(endAgo + ms), endedAt: agoIso(endAgo), outcome, ms, exit: outcome === 'ok' ? 0 : 1,
    costUsd: 0.42 + index * 0.17, tokensIn: 184_200 + index * 21_000, tokensOut: 6_400 + index * 900, turns: 14 + index * 3, model: 'claude-sonnet-5-5',
    ...extra
  });
}

function run(over: Partial<RoutineRun> & Pick<RoutineRun, 'id' | 'job' | 'startedAt' | 'state'>): RoutineRun {
  return {
    machine: 'mac',
    trigger: 'schedule',
    endedAt: null,
    ms: null,
    late: false,
    ok: 0,
    failed: 0,
    skipped: 0,
    total: 1,
    stopped: false,
    error: null,
    why: null,
    steps: [],
    ...over
  };
}

const weeklyRunning = run({
  id: 'b1f0c2d3-0001-4a00-8000-000000000001', job: 'weekly-report', startedAt: agoIso(4 * MIN), state: 'running', total: 1,
  steps: [step({ index: 0, cwd: PROJECTS.aurora.path, startedAt: agoIso(4 * MIN), model: 'claude-sonnet-5-5', sessionId: SESSION_IDS.working })]
});

const prTriageFailed = run({
  id: 'b1f0c2d3-0002-4a00-8000-000000000002', job: 'pr-triage', startedAt: agoIso(30 * MIN), endedAt: agoIso(25 * MIN), ms: 5 * MIN, state: 'failed', failed: 1,
  steps: [claudeStep(0, null, 25 * MIN, 5 * MIN, 'failed', {
    why: 'max turns reached', tail: 'Stopped: --max-turns 20 reached before the summary was written', sessionId: SESSION_IDS.idle
  })]
});

const nightlyOk = run({
  id: 'b1f0c2d3-0003-4a00-8000-000000000003', job: 'nightly-sync', startedAt: agoIso(11 * HOUR), endedAt: agoIso(10 * HOUR + 51 * MIN), ms: 9 * MIN,
  state: 'ok', ok: 2, total: 2,
  steps: [
    claudeStep(0, PROJECTS.aurora.name, 10 * HOUR + 56 * MIN, 4 * MIN, 'ok', { sessionId: SESSION_IDS.question }),
    claudeStep(1, PROJECTS.harbor.name, 10 * HOUR + 51 * MIN, 5 * MIN, 'ok', { sessionId: SESSION_IDS.incomplete })
  ]
});

const nightlyLost = run({
  id: 'b1f0c2d3-0004-4a00-8000-000000000004', job: 'nightly-sync', startedAt: agoIso(DAY + 11 * HOUR), state: 'lost', ok: 1, total: 2,
  why: 'wrapper gone, no end record',
  steps: [claudeStep(0, PROJECTS.aurora.name, DAY + 10 * HOUR + 56 * MIN, 4 * MIN, 'ok')]
});

const pruneRefused = run({
  id: `refused-mac-prune-branches-${ago(2 * DAY + 5 * HOUR)}`, job: 'prune-branches', startedAt: agoIso(2 * DAY + 5 * HOUR), endedAt: agoIso(2 * DAY + 5 * HOUR), ms: 0, state: 'refused',
  total: 0, why: 'previous run still holds the lock'
});

const pruneOk = run({
  id: 'b1f0c2d3-0005-4a00-8000-000000000005', job: 'prune-branches', startedAt: agoIso(9 * DAY + 2 * MIN), endedAt: agoIso(9 * DAY), ms: 2 * MIN,
  state: 'ok', ok: 1, trigger: 'manual',
  steps: [step({
    index: 0, cwd: PROJECTS.harbor.path, startedAt: agoIso(9 * DAY + 2 * MIN), endedAt: agoIso(9 * DAY), outcome: 'ok', ms: 2 * MIN, exit: 0,
    tail: 'Deleted branch fix/flaky-ci (was 7a8b9c0).'
  })]
});

const NIGHTLY = job({
  name: 'nightly-sync', cron: '0 3 * * *', run: 'claude', foreach: 'pinned', model: 'claude-sonnet-5-5', permissionMode: 'acceptEdits', maxTurns: 40,
  body: 'Sync this repo with its upstream and summarise what changed.'
});
const PR_TRIAGE = job({
  name: 'pr-triage', cron: '*/30 9-18 * * 1-5', run: 'claude', cwd: PROJECTS.aurora.path, model: 'claude-sonnet-5-5', permissionMode: 'plan', maxTurns: 20,
  body: 'Triage the open pull requests and label each one.'
});
const PRUNE = job({
  name: 'prune-branches', cron: '0 9 * * 1', run: 'shell', cwd: PROJECTS.harbor.path, enabled: false, timeoutMs: 5 * MIN,
  body: '```bash\ngit fetch --prune && git branch --merged main | grep -v main | xargs -r git branch -d\n```',
  script: 'git fetch --prune && git branch --merged main | grep -v main | xargs -r git branch -d'
});
const WEEKLY = job({
  name: 'weekly-report', cron: '0 14 * * 3', run: 'claude', cwd: PROJECTS.aurora.path, model: 'claude-sonnet-5-5', effort: 'high',
  body: 'Write the weekly report from the merged pull requests.'
});

const MTIME = ago(3 * DAY);

/** A ledger row; `text` is a plausible file, never parsed by the client for these shots. */
function row(j: RoutineJob, over: Partial<RoutineJobRow> = {}): RoutineJobRow {
  return {
    name: j.name,
    text: `---\ncron: "${j.cron}"\nrun: ${j.run}\n---\n${j.body}\n`,
    job: j,
    errors: [],
    mtimeMs: MTIME,
    installed: j.enabled,
    nextAt: null,
    last: null,
    running: null,
    ...over
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();

export const routines: RoutinesResponse = {
  machine: 'mac',
  dir: DIR,
  owner: 'owner',
  reconcile: { state: 'in-sync', changes: [], unchanged: 3, error: null, at: agoIso(2 * MIN) },
  jobs: [
    row(job({ name: 'broken-job', cron: '', run: 'shell' }), {
      text: '---\ncron: every morning\nrun: shell\n---\n',
      job: null,
      errors: [{ line: 2, message: 'cron: expected five fields, got "every morning"' }],
      installed: false
    }),
    row(NIGHTLY, { nextAt: iso(EPOCH + 13 * HOUR), last: nightlyOk }),
    row(PR_TRIAGE, { nextAt: iso(EPOCH + 3 * MIN), last: prTriageFailed }),
    row(PRUNE, { last: pruneRefused }),
    row(WEEKLY, { nextAt: iso(EPOCH + 7 * DAY), last: null, running: weeklyRunning })
  ]
};

/** 30 UTC days ending on EPOCH's, oldest first, with a quiet weekend shape and a few failures. */
function byDay(): RoutineStats['byDay'] {
  return Array.from({ length: 30 }, (_, i) => {
    const day = new Date(EPOCH - (29 - i) * DAY);
    const weekend = day.getUTCDay() === 0 || day.getUTCDay() === 6;
    const ok = weekend ? 1 : 3 + (i % 4);
    return { day: day.toISOString().slice(0, 10), ok, failed: i % 7 === 3 ? 1 : 0 };
  });
}

const days = byDay();

export const routineRuns: RoutineRunsResponse = {
  runs: [weeklyRunning, prTriageFailed, nightlyOk, nightlyLost, pruneRefused, pruneOk],
  matched: 6,
  stats: {
    runs: days.reduce((n, d) => n + d.ok + d.failed, 0),
    ok: days.reduce((n, d) => n + d.ok, 0),
    failed: days.reduce((n, d) => n + d.failed, 0) - 1,
    lost: 1,
    costUsd: 38.17,
    tokensIn: 41_820_000,
    tokensOut: 1_264_000,
    wallMs: 14 * HOUR + 22 * MIN + 41 * SEC,
    medianMs: 210_000,
    byDay: days,
    byJob: [
      { job: 'weekly-report', failed: 0, tokens: 0, ms: 0 },
      { job: 'pr-triage', failed: 1, tokens: 190_600, ms: 5 * MIN },
      { job: 'nightly-sync', failed: 1, tokens: 593_700, ms: 9 * MIN },
      { job: 'prune-branches', failed: 0, tokens: 0, ms: 2 * MIN }
    ],
    prev: { costUsd: 31.4, runs: 88 }
  }
};

/** The repos the opened row's fan-out runs cover. Only the two pinned ones have a pin's folder, which is what offers `run again`. */
const FOLD_REPOS = [PROJECTS.aurora.name, PROJECTS.harbor.name, 'atlas-docs', 'lumen-cli', 'orbit-gateway', 'pixel-site'];

const nightly = (n: number, startAgo: number, over: Partial<RoutineRun>): RoutineRun =>
  run({
    id: `b1f0c2d3-01${String(n).padStart(2, '0')}-4a00-8000-000000000000`, job: 'nightly-sync', startedAt: agoIso(startAgo), state: 'ok', ...over
  });

/** A step that ran no claude, so it has no cost and no session: what lets its run fold. */
const shellStep = (index: number, repo: string, startAgo: number, tail: string, over: Partial<RoutineStep> = {}): RoutineStep =>
  step({
    index, repo, cwd: `${HOME}/code/${repo}`, startedAt: agoIso(startAgo), endedAt: agoIso(startAgo - 6 * SEC), outcome: 'ok', ms: 6 * SEC, exit: 0, tail, ...over
  });

/** Same repos, folders and output as its neighbours: only the time, the duration and who started it differ. */
const repeat = (n: number, startAgo: number, took: number, trigger: RoutineRun['trigger']): RoutineRun =>
  nightly(n, startAgo, {
    endedAt: agoIso(startAgo - took), ms: took, trigger, ok: 3, total: 3,
    steps: FOLD_REPOS.slice(0, 3).map((repo, i) => shellStep(i, repo, startAgo - i * 6 * SEC, 'Already up to date.'))
  });

/** One URL and nothing to break it at, which the phone has to wrap anyway. */
const LONG_URL = 'https://ci.example.test/aurora-api/pipelines/nightly-sync/runs/20260928-2200/artifacts/reports/dependency-audit-summary-full.html';

/**
 * The runs of the opened `nightly-sync` row, newest first, holding what the log draws differently. Several share a day in the shots' zone (UTC), so it has day
 * headings, and `matched` counts runs the answer leaves out, so the fold at the end reads `3+` and the foot links to them all.
 */
export const foldedRuns: RoutineRunsResponse = {
  runs: [
    // Today 13:00, late.
    nightly(1, HOUR, {
      endedAt: agoIso(HOUR - 7 * MIN), ms: 7 * MIN, late: true, ok: 2, skipped: 1, total: 3,
      steps: [
        claudeStep(0, PROJECTS.aurora.name, HOUR - 4 * MIN, 4 * MIN, 'ok', { sessionId: SESSION_IDS.question }),
        claudeStep(1, PROJECTS.harbor.name, HOUR - 7 * MIN, 3 * MIN, 'ok', { sessionId: SESSION_IDS.incomplete }),
        step({ index: 2, repo: 'atlas-docs', startedAt: agoIso(HOUR - 7 * MIN), outcome: 'skipped', why: 'not pinned on this machine' })
      ]
    }),
    // Today 11:00: one paid step with a session and no output, started by hand.
    nightly(2, 3 * HOUR, {
      endedAt: agoIso(3 * HOUR - 5 * MIN - 8 * SEC), ms: 5 * MIN + 8 * SEC, trigger: 'manual', ok: 1,
      steps: [claudeStep(0, PROJECTS.aurora.name, 3 * HOUR - 5 * MIN - 8 * SEC, 5 * MIN + 8 * SEC, 'ok', { sessionId: SESSION_IDS.working })]
    }),
    // Today 10:00: the one step was skipped.
    nightly(3, 4 * HOUR, {
      endedAt: agoIso(4 * HOUR - SEC), ms: SEC, skipped: 1,
      steps: [shellStep(0, PROJECTS.harbor.name, 4 * HOUR, '', { outcome: 'skipped', tail: null, why: 'held: five-hour usage is above 80%' })]
    }),
    // Yesterday 22:00: one of six failed, so the line starts open.
    nightly(4, 16 * HOUR, {
      endedAt: agoIso(16 * HOUR - 24 * MIN), ms: 24 * MIN, state: 'failed', ok: 5, failed: 1, total: 6,
      steps: FOLD_REPOS.map((repo, i) => claudeStep(i, repo, 16 * HOUR - (i + 1) * 4 * MIN, 4 * MIN, i === 1 ? 'failed' : 'ok', {
        sessionId: i === 1 ? SESSION_IDS.idle : null,
        ...(i === 1 && { why: 'main not synced, 2 uncommitted paths left in the tree (notes/todo.md, scripts/local.sh)' })
      }))
    }),
    // Yesterday 03:00, lost.
    nightlyLost,
    // Mon 28 Sep 22:00.
    nightly(5, DAY + 16 * HOUR, {
      endedAt: agoIso(DAY + 16 * HOUR - 6 * SEC), ms: 6 * SEC, ok: 1,
      steps: [shellStep(0, PROJECTS.aurora.name, DAY + 16 * HOUR, LONG_URL)]
    }),
    // Mon 28 Sep 12:00, 11:00 and 10:44: one line.
    repeat(6, 2 * DAY + 2 * HOUR, 23 * SEC, 'schedule'),
    repeat(7, 2 * DAY + 3 * HOUR, 19 * SEC, 'manual'),
    repeat(8, 2 * DAY + 3 * HOUR + 16 * MIN, 21 * SEC, 'schedule')
  ],
  matched: 19,
  // The page's stats band asks the same pathname, so this answer feeds it too.
  stats: routineRuns.stats
};
