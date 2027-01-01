/**
 * One failed read is not remembered as the answer (#949). A file that is absent or holds rubbish says the same until it changes; a read that failed says
 * nothing about the file, so whoever keeps it answers wrongly until a restart. The same cause was repaired one site at a time in #713 and #764, so
 * this finds the sites in the source: each `server/` file that remembers what it read ({@link remembersReads}) has either a case in `CASES`, which is run, or a line in
 * `RIGHT_AS_IS` with the reason. A case fails the first read with `EMFILE`, asks again, and wants what a fresh process answers.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import type { KnownAccounts } from '../../server/lib/account-store.js';
import type { Config } from '../../server/lib/config.js';
import { clearAccountCache, readAccountProfile } from '../../server/lib/account.js';
import { accountContext } from '../../server/lib/account-of.js';
import { listLoginFolders } from '../../server/lib/account-folders.js';
import { _resetAnalyticsCache, listReports } from '../../server/lib/analytics.js';
import { archivedSessionIds, resetArchivedCache, tasksStartedInApp, warmDesktopStore } from '../../server/lib/archived.js';
import {
  frozenCompactWindow, resetCompactWindowCache, setCompactWindowHome, setManagedSettingsPath
} from '../../server/lib/compact-window.js';
import { desktopAvailable, overrideDesktop, resetDesktopProbe } from '../../server/lib/desktop.js';
import { encodeProjectDir, listRecentProjects, readProjectScope, resetProjectCwdsCache } from '../../server/lib/management.js';
import { resetNotify, setSender } from '../../server/lib/notify.js';
import { getState, resetState, STATE_FILE } from '../../server/lib/remoteState.js';
import { subagentRunning } from '../../server/lib/scan.js';
import { _resetSessionSpendCache } from '../../server/lib/session-spend.js';
import { getSettings, resetSettings, setSettings, SETTINGS_FILE } from '../../server/lib/settings.js';
import { _resetSubagentFactsMemo, readSubagentFacts } from '../../server/lib/subagent-facts.js';
import { foldTickCaps, resetTickCapsMemory, setTickCapsFile, setTickCapsOwner, setTickHome } from '../../server/lib/tick-caps.js';
import { readTranscript, resetOriginCache, resetTranscriptMemo } from '../../server/lib/transcript.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { createRecorder, emptyState, saveProfileState } from '../../server/lib/usage-history.js';
import { readLedgerSince, recordLedgerTick, resetLedgerRecorder } from '../../server/lib/usage-ledger.js';
import { clearRepoNameMemo, repoNameFor } from '../../server/lib/worktree-repo.js';
import { failReads } from '../fs-bytes.js';
import { findRepoRoot } from './docs-links.test.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/* ---------------------------------------------------------------- the scanner */

const isEquality = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node)
  && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken);

const isMtime = (node: ts.Node): boolean => ts.isPropertyAccessExpression(node) && node.name.text === 'mtimeMs';

/**
 * Whether `src` keeps an answer and gives it out again: it compares an `mtimeMs` with another or builds a key from one, it fills a variable on first use
 * (`if (x === null) x = …`), or it takes a value out of a module-level map and asks whether that is `undefined`. Parsed, so comments and strings do not count.
 */
export function remembersReads(src: string): boolean {
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true);
  const maps = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (d.initializer && ts.isNewExpression(d.initializer) && d.initializer.expression.getText(file) === 'Map') maps.add(d.name.getText(file));
    }
  }
  const taken = new Set<string>();
  const every = (node: ts.Node, visit: (n: ts.Node) => void): void => { visit(node); ts.forEachChild(node, child => every(child, visit)); };
  every(file, node => {
    if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isCallExpression(node.initializer)) return;
    const callee = node.initializer.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'get' && maps.has(callee.expression.getText(file))) taken.add(node.name.getText(file));
  });
  let found = false;
  every(file, node => {
    if (isEquality(node) && isMtime(node.left) && isMtime(node.right)) found = true;
    if (ts.isTemplateExpression(node) && node.templateSpans.some(span => isMtime(span.expression))) found = true;
    if (isEquality(node) && taken.has(node.left.getText(file)) && node.right.getText(file) === 'undefined') found = true;
    if (ts.isIfStatement(node) && isEquality(node.expression) && node.expression.right.kind === ts.SyntaxKind.NullKeyword) {
      const name = node.expression.left.getText(file);
      every(node.thenStatement, n => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(file) === name) found = true;
      });
    }
  });
  return found;
}

/** What is wrong with `files` (repo-relative path → text) against the files that have a case and those that have a reason, one line each. */
export function memoFaults(files: Record<string, string>, cased: ReadonlySet<string>, reasons: Record<string, string>): string[] {
  const found = new Set(Object.keys(files).filter(rel => remembersReads(files[rel]!)));
  const faults: string[] = [];
  for (const rel of found) {
    if (!cased.has(rel) && !reasons[rel]) faults.push(`${rel} remembers what it read; add a case, or a reason why a failed read is not kept`);
    if (cased.has(rel) && reasons[rel]) faults.push(`${rel} has a case and a reason; remove the reason`);
  }
  for (const rel of [...cased, ...Object.keys(reasons)]) if (!found.has(rel)) faults.push(`${rel} is listed but remembers nothing now; remove the row`);
  return faults.sort();
}

/** Files that remember something and are right as they are. */
const RIGHT_AS_IS: Record<string, string> = {
  'server/api.ts': 'rejectLogged holds when a refusal was last logged; nothing is read',
  'server/index.ts': 'a packed file whose read or gzip failed is deleted from the map',
  'server/lib/account-launches.ts': 'the read throws before the cache is assigned',
  'server/lib/dir-cache.ts': 'a directory that cannot be stat-ed or read answers [] and holds nothing',
  'server/lib/permissions.ts': 'handoffs holds when a dialog was handed over; nothing is read',
  'server/lib/plan-progress.ts': 'the catch deletes the entry',
  'server/lib/routine-store.ts': 'the mtime is compared with the one the client saw, to refuse a save over a newer file; nothing is held',
  'server/lib/session-spend.ts': 'a sidecar that cannot be read is tried again; only one that names no id is remembered',
  'server/lib/sessionAnalyticsLog.ts': 'the catch deletes the entry',
  'server/lib/token-refresh.ts': 'states holds the renewals that run and when the last one failed; nothing is read',
};

/* ------------------------------------------------------------------ the cases */

interface Case {
  /** The file under `server/` whose memory the case tests. */
  file: string;
  what: string;
  /** What a call answers while the read fails: the same as before #949. */
  failed: unknown;
  /** What the next call answers, and a fresh process. */
  fresh: unknown;
  /** Builds the fixture under `dir`. `ask` is the call; `reads` accepts the path whose reads fail, or `breaks` breaks something else and returns its repair. */
  make(dir: string): {
    ask: () => unknown;
    reset: () => void;
    reads?: (p: string) => boolean;
    /** Reads of that path to let through first. */
    from?: number;
    breaks?: () => () => void;
  };
}

const write = (file: string, body: unknown): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
};
const lines = (records: unknown[]): string => records.map(r => JSON.stringify(r)).join('\n') + '\n';
const is = (file: string) => (p: string): boolean => p === file;
/** A new mtime with the same bytes: what makes a cache with no reset read again. */
const touch = (file: string): void => { const { mtimeMs } = fs.statSync(file); fs.utimesSync(file, mtimeMs / 1000 + 5, mtimeMs / 1000 + 5); };

const NOW = Date.UTC(2026, 11, 26, 12);
const ACCOUNT = { accountUuid: '11111111-2222-4333-8444-555555555555', emailAddress: 'someone@example.com' };
const toolUse = (name: string, input: unknown, id = 'toolu_1') =>
  ({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10 } } });
const remoteOn = { remoteAnswer: true, answerToken: '' } as Config;

/** A session with one subagent in the middle of a turn. */
function parked(dir: string): { main: string; transcript: string; meta: string } {
  const main = write(path.join(dir, 'sess.jsonl'), lines([
    { type: 'user', cwd: '/x', message: { role: 'user', content: 'go' } }, toolUse('Agent', { description: 'd', prompt: 'p' })
  ]));
  const sub = path.join(dir, 'sess', 'subagents');
  return {
    main,
    transcript: write(path.join(sub, 'agent-a1.jsonl'), lines([{ type: 'user', message: { role: 'user', content: 'go' } }, toolUse('Read', { file_path: '/x/y.ts' })])),
    meta: write(path.join(sub, 'agent-a1.meta.json'), { requestShape: 'background', model: 'claude-opus-5' })
  };
}

function compactHome(dir: string): string {
  setManagedSettingsPath(path.join(dir, 'no-managed.json'));
  setCompactWindowHome(dir);
  return write(path.join(dir, '.claude', 'settings.json'), { autoCompactWindow: 200_000 });
}

/** One project whose transcript is an hour old. */
function oneProject(dir: string): { root: string; transcript: string; cwd: string } {
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd);
  const root = path.join(dir, 'projects');
  const transcript = write(path.join(root, encodeProjectDir(cwd), 's1.jsonl'), lines([{ type: 'user', cwd, message: { role: 'user', content: 'hi' } }]));
  fs.utimesSync(transcript, NOW / 1000 - 3600, NOW / 1000 - 3600);
  return { root, transcript, cwd };
}

/** A transcript far longer than the tail window, launched in `/launch`. Its tail holds a whole turn, so the first read is the only one there: the second is of the head. */
function longTranscript(dir: string): string {
  const user = (cwd: string, content: string) => ({ type: 'user', cwd, message: { role: 'user', content } });
  const done = { type: 'assistant', cwd: '/moved', message: { role: 'assistant', model: 'claude-opus-5', stop_reason: 'end_turn', content: [], usage: { input_tokens: 10 } } };
  return write(path.join(dir, 'long.jsonl'), lines([user('/launch', 'hi'), ...Array.from({ length: 40 }, () => user('/moved', 'x'.repeat(10_000))), done]));
}

const CASES: readonly Case[] = [
  {
    file: 'server/lib/subagent-facts.ts', what: 'the last tool of a subagent', failed: null, fresh: 'Read(/x/y.ts)',
    make: dir => {
      const s = parked(dir);
      return { ask: () => readSubagentFacts(s.main, 'a1', false).lastTool, reset: _resetSubagentFactsMemo, reads: is(s.transcript) };
    }
  },
  {
    file: 'server/lib/subagent-facts.ts', what: 'background and model from a subagent’s meta file', failed: [null, null], fresh: [true, 'claude-opus-5'],
    make: dir => {
      const s = parked(dir);
      const ask = (): unknown => { const f = readSubagentFacts(s.main, 'a1', false); return [f.background, f.model]; };
      return { ask, reset: _resetSubagentFactsMemo, reads: is(s.meta) };
    }
  },
  {
    file: 'server/lib/scan.ts', what: 'whether a subagent is still running', failed: false, fresh: true,
    make: dir => {
      const s = parked(dir);
      return { ask: () => subagentRunning(s.main, 'sess', Date.now()), reset: () => touch(s.transcript), reads: is(s.transcript) };
    }
  },
  {
    file: 'server/lib/account.ts', what: 'the profile of the account', failed: undefined, fresh: ACCOUNT.emailAddress,
    make: dir => {
      const file = write(path.join(dir, '.claude.json'), { oauthAccount: ACCOUNT });
      return { ask: () => readAccountProfile(dir)?.email, reset: clearAccountCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/account-folders.ts', what: 'the login folders', failed: [], fresh: [ACCOUNT.accountUuid],
    make: dir => {
      const file = write(path.join(dir, '.claude.json'), { oauthAccount: ACCOUNT });
      return { ask: () => listLoginFolders(dir, {}).map(f => f.accountUuid), reset: () => touch(file), reads: is(file) };
    }
  },
  {
    file: 'server/lib/compact-window.ts', what: 'the compact window in a settings file', failed: null, fresh: 200_000,
    make: dir => {
      const file = compactHome(dir);
      let asked = 0; // a new transcript per call, so no pin answers for the settings file
      return { ask: () => frozenCompactWindow(path.join(dir, `s${++asked}.jsonl`), 10, null), reset: resetCompactWindowCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/compact-window.ts', what: 'the compact window a session is pinned to', failed: null, fresh: 200_000,
    make: dir => {
      const file = compactHome(dir);
      return { ask: () => frozenCompactWindow(path.join(dir, 's.jsonl'), 10, null), reset: resetCompactWindowCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/compact-window.ts', what: 'the login folder a pinned session’s window comes from', failed: null, fresh: 300_000,
    make: dir => {
      compactHome(dir);
      write(path.join(dir, '.claude', 'settings.json'), {});
      write(path.join(dir, '.claude-b', 'settings.json'), { autoCompactWindow: 300_000 });
      const file = write(path.join(dir, '.claude-b', '.claude.json'), { oauthAccount: ACCOUNT });
      return { ask: () => frozenCompactWindow(path.join(dir, 's.jsonl'), 10, null, null, ACCOUNT.accountUuid), reset: resetCompactWindowCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/worktree-repo.ts', what: 'the repo a worktree belongs to', failed: null, fresh: 'repo',
    make: dir => {
      const wt = path.join(dir, 'elsewhere');
      const file = write(path.join(wt, '.git'), `gitdir: ${path.join(dir, 'repo', '.git', 'worktrees', 'elsewhere')}\n`);
      return { ask: () => repoNameFor(wt), reset: clearRepoNameMemo, reads: is(file) };
    }
  },
  {
    file: 'server/lib/management.ts', what: 'the project list on Configs', failed: 0, fresh: 1,
    make: dir => {
      const { root, transcript } = oneProject(dir);
      const ask = (): unknown => {
        resetTranscriptMemo();
        return listRecentProjects({ lookbackHours: 24 }, { root, now: NOW, claudeRoots: [] }).length;
      };
      return { ask, reset: resetProjectCwdsCache, reads: is(transcript) };
    }
  },
  {
    file: 'server/lib/management.ts', what: 'the MCP servers a project has in .claude.json', failed: 0, fresh: 1,
    make: dir => {
      const project = path.join(dir, 'work');
      fs.mkdirSync(project);
      const file = write(path.join(dir, '.claude.json'), { projects: { [project]: { mcpServers: { s: { command: 'x' } } } } });
      return { ask: async () => (await readProjectScope(project, undefined, dir)).mcpServers.length, reset: () => touch(file), reads: is(file) };
    }
  },
  {
    file: 'server/lib/archived.ts', what: 'an archived record of the desktop app', failed: [], fresh: ['sess-1'],
    make: dir => {
      const file = write(path.join(dir, 'account', 'org', 'local_1.json'), { cliSessionId: 'sess-1', isArchived: true });
      return { ask: () => [...archivedSessionIds({ root: dir })], reset: resetArchivedCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/archived.ts', what: 'an archived record the startup warm reads', failed: 'warmed', fresh: ['sess-1'],
    make: dir => {
      const file = write(path.join(dir, 'account', 'org', 'local_1.json'), { cliSessionId: 'sess-1', isArchived: true });
      let warmed = false;
      const ask = async (): Promise<unknown> => {
        if (warmed) return [...archivedSessionIds({ root: dir })];
        warmed = true;
        await warmDesktopStore({ root: dir });
        return 'warmed';
      };
      return { ask, reset: resetArchivedCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/archived.ts', what: 'the task a session of the desktop app was started from', failed: [], fresh: ['task_1a2b3c4d'],
    make: dir => {
      const file = write(path.join(dir, 'account', 'org', 'local_1.json'), { spawnedFrom: { taskId: 'task_1a2b3c4d' } });
      return { ask: async () => [...(await tasksStartedInApp(0, { root: dir })).keys()], reset: resetArchivedCache, reads: is(file) };
    }
  },
  {
    file: 'server/lib/desktop.ts', what: 'the desktop app, installed after the server started', failed: false, fresh: true,
    make: dir => {
      const app = path.join(dir, 'Claude.app');
      overrideDesktop({ platform: 'darwin', appPath: app });
      return { ask: desktopAvailable, reset: resetDesktopProbe, breaks: () => () => { fs.mkdirSync(app); } };
    }
  },
  {
    file: 'server/lib/remoteState.ts', what: 'the remote-answer switch, stored as off', failed: true, fresh: false,
    make: dir => ({ ask: () => getState(remoteOn).enabled, reset: resetState, reads: is(write(path.join(dir, STATE_FILE), { enabled: false })) })
  },
  {
    file: 'server/lib/settings.ts', what: '.dashboard-settings.json', failed: [60, false, false], fresh: [300, true, false],
    make: dir => {
      const file = write(path.join(dir, SETTINGS_FILE), { idleSecs: 300, recordUsageHistory: true, trustTailnet: false });
      const ask = (): unknown => { const s = getSettings(dir); return [s.idleSecs, s.recordUsageHistory, s.trustTailnet]; };
      return { ask, reset: resetSettings, reads: is(file) };
    }
  },
  {
    file: 'server/lib/usage-history.ts', what: 'the learned usage profile', failed: [], fresh: ['2026-W50', '2026-W51'],
    make: dir => {
      saveProfileState({ ...emptyState(), observedWeeks: ['2026-W50', '2026-W51'] }, dir);
      const recorder = createRecorder(dir);
      return { ask: () => recorder.profileSnapshot().observedWeeks, reset: recorder.resetRecorder, reads: p => path.dirname(p) === dir };
    }
  },
  {
    file: 'server/lib/tick-caps.ts', what: 'the last decide of a backlog tick', failed: 0, fresh: 1,
    make: dir => {
      const at = new Date(NOW - 60_000).toISOString();
      const file = write(path.join(dir, 'tick', encodeURIComponent('/x/proj'), 'last-decide.json'), { at, caps: { planReview: 3, maxPlans: 3 } });
      const ledger = path.join(dir, 'tick-capped.json');
      let sent = 0;
      setSender(() => { sent++; });
      setTickHome(path.join(dir, 'tick'));
      setTickCapsFile(ledger);
      setTickCapsOwner(() => true);
      setSettings({ notify: { enabled: true, events: { 'tick-capped': true } } });
      const ask = (): unknown => {
        foldTickCaps({ ntfyTopic: 't', ntfyServer: 'https://ntfy.example', publicUrl: '', backlogBoardUrl: '' } as Config, NOW);
        return sent;
      };
      return { ask, reset: () => { resetTickCapsMemory(); fs.rmSync(ledger); sent = 0; }, reads: is(file) };
    }
  },
  {
    file: 'server/lib/transcript.ts', what: 'the launch folder of a long transcript', failed: null, fresh: '/launch',
    make: dir => {
      const file = longTranscript(dir);
      return { ask: () => readTranscript(file)?.originCwd, reset: () => { resetTranscriptMemo(); resetOriginCache(); }, reads: is(file), from: 1 };
    }
  },
  {
    file: 'server/lib/analytics.ts', what: 'what a session’s subagents spent', failed: 0, fresh: 700,
    make: dir => {
      const id = 'abc12345-0000-1111-2222-333344445555';
      write(path.join(dir, '.claude', 'session-analytics-log.md'), '- 2026-07-12 [demo] abc12345: 160 billable (1.16k ctx), top cost Read. Lesson: keep it tight.\n');
      const project = path.join(dir, '.claude', 'projects', '-demo');
      write(path.join(project, `${id}.jsonl`), lines([{ ...toolUse('Agent', { description: 'd', prompt: 'p' }), timestamp: '2026-07-12T10:00:01.000Z' },
        { timestamp: '2026-07-12T10:00:09.000Z', toolUseResult: { agentId: 'a1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } }]));
      const sub = write(path.join(project, id, 'subagents', 'agent-a1.jsonl'),
        lines([{ isSidechain: true, message: { role: 'assistant', id: 'm1', content: [], usage: { input_tokens: 700, output_tokens: 0 } } }]));
      const ask = async (): Promise<unknown> => (await listReports(1, { homeDir: dir }))[0]?.analysis?.subagentTotals.usage.combined;
      return { ask, reset: _resetAnalyticsCache, reads: is(sub) };
    }
  },
  {
    file: 'server/lib/usage-ledger.ts', what: 'the account a session’s tokens belong to', failed: ['unknown'], fresh: ['unknown', 'a'],
    make: dir => {
      setSettings({ recordUsageHistory: true });
      const root = path.join(dir, 'projects');
      const transcript = write(path.join(root, '-p', 'sess.jsonl'), lines([{ type: 'session-owner', accountUuid: 'a' }]));
      process.env.CLAUDE_CONFIG_DIR = dir;
      const known = { accounts: [{ accountUuid: 'a', number: 1, addedAtMs: 0 }], mainUuid: 'a' } as unknown as KnownAccounts;
      const ctx = accountContext({ known, desktopAccounts: new Map() })!;
      let minute = 0;
      const owners = {
        accounts: ['a'], dirOf: (u: string | null) => path.join(dir, u ?? 'unknown'), copied: () => false,
        accountAt: (r: { owner: string | null }) => r.owner, ownerOf: ctx.ownerOf
      };
      const tick = (): Promise<void> => recordLedgerTick({ root, nowMs: NOW + minute * 60_000, owners });
      const spent = (u: string): boolean => readLedgerSince(0, path.join(dir, u)).some(l => Object.keys(l.tok).length > 0);
      const ask = async (): Promise<unknown> => {
        if (minute === 0) await tick();
        minute++;
        const usage = { input_tokens: 500, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        const timestamp = new Date(NOW + minute * 60_000 - 1000).toISOString();
        fs.appendFileSync(transcript, lines([{ type: 'assistant', timestamp, message: { role: 'assistant', id: `m${minute}`, model: 'opus-5', usage } }]));
        await tick();
        return ['unknown', 'a'].filter(spent);
      };
      // The first read is the ledger's own, of the new record; the owner takes a second one.
      return { ask, reset: () => {}, reads: is(transcript), from: 1 };
    }
  },
];

/** Every seam a case moves, back at its default. */
function restoreAll(): void {
  for (const reset of [
    _resetSubagentFactsMemo, clearAccountCache, resetCompactWindowCache, clearRepoNameMemo, resetProjectCwdsCache, resetArchivedCache, resetState, resetSettings,
    resetTickCapsMemory, resetTranscriptMemo, resetOriginCache, resetListingCache, resetLedgerRecorder, resetNotify,
    _resetAnalyticsCache, _resetSessionSpendCache
  ]) reset();
  overrideDesktop({ platform: null, appPath: null });
  setManagedSettingsPath(null);
  setCompactWindowHome(null);
  setTickHome(null);
  setTickCapsFile(null);
  setTickCapsOwner(null);
}

async function runCase(c: Case): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-failread-'));
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.DASHBOARD_STATE_DIR = dir;
  restoreAll();
  try {
    const { ask, reset, reads, from, breaks } = c.make(dir);
    const broken = reads ? failReads(reads, from) : null;
    const repair = broken ? broken.restore : breaks!();
    let first: unknown;
    try { first = await ask(); } finally { repair(); }
    if (broken) assert.ok(broken.failures() > 0, `${c.file}: the case broke no read`);
    assert.deepStrictEqual(first, c.failed, `${c.file}: the answer while the read fails`);
    assert.deepStrictEqual(await ask(), c.fresh, `${c.file} kept the answer of a failed read`);
    reset();
    assert.deepStrictEqual(await ask(), c.fresh, `${c.file}: the answer after a reset`);
  } finally {
    restoreAll();
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function serverFiles(): Record<string, string> {
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files: Record<string, string> = {};
  for (const name of fs.readdirSync(path.join(root, 'server'), { recursive: true, encoding: 'utf8' })) {
    if (name.endsWith('.ts')) files[`server/${name.split(path.sep).join('/')}`] = fs.readFileSync(path.join(root, 'server', name), 'utf8');
  }
  return files;
}

export async function run(): Promise<number> {
  console.log('\n=== a failed read is not remembered ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean): void => { if (ok) p++; else f++; };

  const sources: [string, string, boolean][] = [
    ['two mtimes compared', 'if (hit.mtimeMs === st.mtimeMs) use(hit);', true],
    ['a key made of an mtime', 'const key = `${st.mtimeMs}:${st.size}`;', true],
    ['a variable filled on first use', 'let x = null; function get() { if (x === null) x = load(); return x; }', true],
    ['the same in a block', 'let x = null; function get() { if (x === null) { x = load(); } return x; }', true],
    ['a held value given out', 'const m = new Map(); function get(k) { const hit = m.get(k); if (hit !== undefined) return hit; }', true],
    ['a held value replaced when there is none', 'const m = new Map(); function get(k) { let v = m.get(k); if (v === undefined) m.set(k, v = load(k)); return v; }', true],
    ['a map made in a function', 'function f() { const m = new Map(); const hit = m.get(1); return hit !== undefined; }', false],
    ['an mtime compared with a time', 'if (now - st.mtimeMs > MAX) drop();', false],
    ['a null check that fills nothing', 'if (x === null) return;', false],
    ['comments and strings', '// a.mtimeMs === b.mtimeMs\nconst s = "a.mtimeMs === b.mtimeMs";', false],
  ];
  for (const [name, src, want] of sources) r(await test(`scanner: ${name}`, () => assert.strictEqual(remembersReads(src), want)));

  r(await test('a file that remembers needs a case or a reason, and a row whose file no longer does is named', () => {
    const files = { 'server/a.ts': 'if (a.mtimeMs === b.mtimeMs) use(a);', 'server/b.ts': 'export {};' };
    assert.deepStrictEqual(memoFaults(files, new Set(), {}), ['server/a.ts remembers what it read; add a case, or a reason why a failed read is not kept']);
    assert.deepStrictEqual(memoFaults(files, new Set(['server/a.ts']), {}), []);
    assert.deepStrictEqual(memoFaults(files, new Set(), { 'server/a.ts': 'why' }), []);
    assert.deepStrictEqual(memoFaults(files, new Set(['server/a.ts', 'server/b.ts']), { 'server/gone.ts': 'why' }), [
      'server/b.ts is listed but remembers nothing now; remove the row',
      'server/gone.ts is listed but remembers nothing now; remove the row',
    ]);
  }));

  r(await test('server/: every file that remembers what it read has a case or a reason', () => {
    const faults = memoFaults(serverFiles(), new Set(CASES.map(c => c.file)), RIGHT_AS_IS);
    assert.deepStrictEqual(faults, [], faults.join('\n    '));
  }));

  for (const c of CASES) r(await test(`${c.what}: a failed read is asked again (${path.basename(c.file)})`, () => runCase(c)));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
