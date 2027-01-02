/**
 * routines.ts — the Routines section's view logic, apart from React so `test/routines/routines-view.test.ts` can drive it: what a ledger row says, how
 * the Runs list groups by day, how the stats band formats, and the Repos helper's two directions over a job file's `foreach:` / `cwd:` lines.
 *
 * Everything takes `now` and formats with fixed English names, so the output is the same in every locale a test runs under. A time is shown on the clock
 * of the machine the job runs on, because cron text is that clock: in the host's zone when the server names one (`RoutinesResponse.timeZone`, passed as
 * `tz`), else in local time — the browser's, which is the host's in the single-machine case.
 */
import { isManualCron, nextAfter, parseCron } from '../../../shared/cron';
import { frontmatterFence, writeFrontmatterLine } from '../../../shared/frontmatter';
import { LABEL_PREFIX, NAME_RE, PERMISSION_MODES, RESERVED, clampPermission, inlineList, matchPin, readKey, type JobError, type PinSnapshot, type RoutineMode } from '../../../shared/routine-file';
import type {
  PermissionMode, ReconcileChange, RoutineJob, RoutineJobRow, RoutineRun, RoutineRunConflict, RoutineRunResponse, RoutineRunsFilter, RoutineRunsQuery, RoutineStats, RoutineStep, RoutineWriteError,
  RoutinesResponse,
} from '../../../shared/types';
import { copyText } from './clipboard';
import { compactTok } from './format';
import { READ_ONLY_TEXT, guardRefusalText, needsTokenText, refusalKind } from './writeRefusal';

/** The chip colours a pill may take; `run` is the cyan "in flight" one the mock draws, `dim` the dashed one. */
export type PillTone = 'green' | 'amber' | 'red' | 'mustard' | 'run' | 'dim';
export interface Pill { text: string; tone: PillTone }

/** The Runs page's first page, and how many more each `Show 100 more` asks for. */
export const RUNS_PAGE = 100;
/** The most runs the server sends (`RUNS_LIMIT.max`, `server/api.ts`; `test/guards/client-server-caps.test.ts` holds the two together). */
export const RUNS_MAX = 1000;

/** The query string for `GET /api/routines/runs`: `days` and `limit` always, an empty filter or focus left out. */
export function runsQueryString(q: RoutineRunsQuery): string {
  const params = new URLSearchParams({ days: String(q.days), limit: String(q.limit) });
  if (q.job) params.set('job', q.job);
  if (q.outcome) params.set('outcome', q.outcome);
  if (q.runner) params.set('runner', q.runner);
  if (q.focus) params.set('focus', q.focus);
  return `?${params.toString()}`;
}

export { createPollSeq } from './pollSeq';

/** The routine writes in flight, plus `key` — a new set, so React sees the change. */
export function busyAdd(busy: ReadonlySet<string>, key: string): ReadonlySet<string> {
  return new Set(busy).add(key);
}

/** The routine writes in flight, less `key`. An absent key returns `busy` itself, so a stale settle re-renders nothing. */
export function busyRemove(busy: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!busy.has(key)) return busy;
  const next = new Set(busy);
  next.delete(key);
  return next;
}

/** What a Run now that was accepted says under the toolbar: null when the reply names the run, since the ledger row then shows it. */
export function runNowNote(body: unknown): string | null {
  const reply = body as Partial<RoutineRunResponse> | null | undefined;
  return reply?.run === null ? 'Run now was sent, but the job has not reported a start yet. The Runs page will show it.' : null;
}

/** The Runs page's note when a deep link's run is not in the list it loaded (outside the window, or filtered out); null when there is nothing to say. */
export function focusRunNote(focusRun: string | null, runs: readonly Pick<RoutineRun, 'id'>[], q: RoutineRunsFilter): string | null {
  if (!focusRun || runs.some(r => r.id === focusRun)) return null;
  const filtered = q.outcome !== '' || q.runner !== '' || q.job !== '';
  return `The linked run is not in the last ${q.days}d${filtered ? ' that match the filters' : ''}.`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A moment's wall-clock reading; `month` is 0-based and `weekday` 0 is Sunday, as `Date`'s getters give them. */
interface Wall { year: number; month: number; day: number; weekday: number; hours: number; minutes: number }

const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

/** The formatter for `tz`, built once; null for a zone `Intl` rejects. */
function zoneFormat(tz: string): Intl.DateTimeFormat | null {
  let f = zoneFormats.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: 'numeric'
      });
    } catch { f = null; }
    zoneFormats.set(tz, f);
  }
  return f;
}

/** `d` on the clock of `tz`; with no zone, or one `Intl` rejects, on the local clock. */
function wall(d: Date, tz?: string): Wall {
  const f = tz ? zoneFormat(tz) : null;
  if (!f) return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), weekday: d.getDay(), hours: d.getHours(), minutes: d.getMinutes() };
  const part: Record<string, string> = {};
  for (const p of f.formatToParts(d)) part[p.type] = p.value;
  return {
    year: Number(part.year), month: Number(part.month) - 1, day: Number(part.day), weekday: WEEKDAYS.indexOf(part.weekday),
    hours: Number(part.hour), minutes: Number(part.minute)
  };
}

/** Whole calendar days on `tz`'s clock from `a` to `b` (positive when `b` is later). DST-proof: compares the date parts, not 24h spans. */
function dayDiff(a: Date, b: Date, tz?: string): number {
  const wa = wall(a, tz), wb = wall(b, tz);
  return Math.round((Date.UTC(wb.year, wb.month, wb.day) - Date.UTC(wa.year, wa.month, wa.day)) / 86_400_000);
}

/** `6:00`, `22:00` — the 24h clock with no padded hour, as the mock's rows write it. */
function clock(d: Date, tz?: string): string {
  const w = wall(d, tz);
  return `${w.hours}:${String(w.minutes).padStart(2, '0')}`;
}

/** `06:00`, `22:00` — the padded 24h clock. */
function clock2(d: Date, tz?: string): string {
  const w = wall(d, tz);
  return `${String(w.hours).padStart(2, '0')}:${String(w.minutes).padStart(2, '0')}`;
}

/** `38s`, `6m`, `1h 5m`: a ledger line's duration, coarser than the fold's. */
function spanText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${Math.max(0, s)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}

/** When a finished run started, against `now`: `6:00 today`, `yesterday 22:00`, `12d ago`, then `Oct 1` once it is a fortnight old. */
function whenText(at: Date, now: Date, tz?: string): string {
  const back = dayDiff(at, now, tz);
  if (back <= 0) return `${clock(at, tz)} today`;
  if (back === 1) return `yesterday ${clock(at, tz)}`;
  if (back < 14) return `${back}d ago`;
  const w = wall(at, tz);
  return `${MONTHS[w.month]} ${w.day}`;
}

/** When the next fire is: `today 22:00`, `tomorrow 07:00`, `Nov 1 09:30` (a stack of two short lines in the mock, one ellipsizable line here). */
export function nextText(at: Date, now: Date, tz?: string): string {
  const ahead = dayDiff(now, at, tz);
  const time = clock2(at, tz);
  if (ahead <= 0) return `today ${time}`;
  if (ahead === 1) return `tomorrow ${time}`;
  const w = wall(at, tz);
  return `${MONTHS[w.month]} ${w.day} ${time}`;
}

/**
 * The schedule form's next fire. The job fires by the host's clock, so the host's `nextAt` for this text wins; a reading made here only fills in until that
 * answer arrives (or from an older server that sends none) — that is, only while `hostNext` is `undefined`. That reading evaluates the cron on `tz`'s wall
 * clock (a local `Date` holding the host's wall time, since `nextAfter` reads local getters) and prints it unconverted, so it never mixes two zones.
 */
export function nextFire(cron: string, now: Date, hostNext: string | null | undefined, tz?: string): string {
  if (hostNext !== undefined) return hostNext === null ? '—' : nextText(new Date(hostNext), now, tz);
  const p = parseCron(cron);
  if (!p.ok) return '—';
  const w = wall(now, tz);
  const hostNow = new Date(w.year, w.month, w.day, w.hours, w.minutes, now.getSeconds(), now.getMilliseconds());
  const at = nextAfter(p.cron, hostNow);
  return at ? nextText(at, hostNow) : '—';
}

function runCost(run: RoutineRun): number | null {
  const costs = run.steps.map(s => s.costUsd).filter((c): c is number => c !== null);
  return costs.length ? costs.reduce((a, b) => a + b, 0) : null;
}

/** The pill a finished run reads as: `14 ok` (a fan-out) or `ok`, `2 of 12 failed` (amber) or `failed` (red), `lost` and `not run` in mustard. */
function finishedPill(run: RoutineRun): Pill {
  if (run.state === 'lost') return { text: 'lost', tone: 'mustard' };
  if (run.state === 'refused') return { text: 'not run', tone: 'mustard' };
  if (run.state === 'failed') {
    if (run.error !== null || run.total <= 1) return { text: 'failed', tone: 'red' };
    // Some steps still ran fine: amber is "look at it", red is "nothing worked".
    return { text: `${run.failed} of ${run.total} failed`, tone: run.failed >= run.total ? 'red' : 'amber' };
  }
  return { text: run.total > 1 ? `${run.ok} ok` : 'ok', tone: 'green' };
}

function runningPill(run: RoutineRun): Pill {
  if (run.total > 1) return { text: `running · ${run.steps.filter(s => s.outcome !== null).length} of ${run.total}`, tone: 'run' };
  const repo = run.steps[0]?.repo;
  return { text: repo ? `running · ${repo}` : 'running', tone: 'run' };
}

/**
 * What one ledger row says in its three stacked cells. `lastLine` goes under the pill (it is empty when there is nothing to say), `nextLine` is the Next
 * column. A paused one reads `paused` there; a file that does not parse reads
 * `invalid` so the row still draws. A `manual` job never reads `paused`: it has no clock to pause.
 */
export function rowText(job: RoutineJobRow, now: Date, tz?: string): { lastLine: string; nextLine: string; pill: Pill } {
  const parsed = job.job;
  if (parsed === null) return { lastLine: '', nextLine: '—', pill: { text: 'invalid', tone: 'red' } };
  const nextLine = isManualCron(parsed.cron) ? 'manual' : !parsed.enabled ? 'paused' : job.nextAt !== null && Number.isFinite(Date.parse(job.nextAt)) ? nextText(new Date(job.nextAt), now, tz) : '—';

  if (job.running) {
    const run = job.running;
    const startedMs = Date.parse(run.startedAt);
    const so = Number.isFinite(startedMs) ? spanText(now.getTime() - startedMs) : '';
    // The mock words a routine run's elapsed time "3m so far" and a manual one's plain "20s".
    const lastLine = run.trigger === 'manual'
      ? ['by hand', so].filter(Boolean).join(' · ')
      : [Number.isFinite(startedMs) ? clock(new Date(startedMs), tz) : '', so ? `${so} so far` : ''].filter(Boolean).join(' · ');
    return { lastLine, nextLine, pill: runningPill(run) };
  }
  const last = job.last;
  if (!last) return { lastLine: '', nextLine, pill: { text: 'never run', tone: 'dim' } };

  const at = Date.parse(last.startedAt);
  const cost = runCost(last);
  const lastLine = [
    Number.isFinite(at) ? whenText(new Date(at), now, tz) : '',
    last.ms !== null ? spanText(last.ms) : '',
    cost !== null ? `$${cost.toFixed(2)}` : ''
  ].filter(Boolean).join(' · ');
  return { lastLine, nextLine, pill: finishedPill(last) };
}

function dayKey(d: Date, tz?: string): string {
  const w = wall(d, tz);
  return `${w.year}-${w.month}-${w.day}`;
}

/**
 * The Runs list's day groups, in the order the runs arrive (the server sends newest first): `Today · Sun 19`, `Yesterday · Sat 18`, then `Wed 15` for
 * anything older. A run with no readable start time lands in a `—` group rather than vanishing.
 */
export function groupRunsByDay(runs: RoutineRun[], now: Date, tz?: string): Array<{ label: string; runs: RoutineRun[] }> {
  const groups = new Map<string, { label: string; runs: RoutineRun[] }>();
  for (const run of runs) {
    const t = Date.parse(run.startedAt);
    const d = Number.isFinite(t) ? new Date(t) : null;
    const key = d ? dayKey(d, tz) : '—';
    let group = groups.get(key);
    if (!group) {
      let label = '—';
      if (d) {
        const w = wall(d, tz);
        const short = `${WEEKDAYS[w.weekday]} ${w.day}`;
        const back = dayDiff(d, now, tz);
        label = back === 0 ? `Today · ${short}` : back === 1 ? `Yesterday · ${short}` : short;
      }
      group = { label, runs: [] };
      groups.set(key, group);
    }
    group.runs.push(run);
  }
  return [...groups.values()];
}

/** `$24.10`, `4.1M` / `310k` / `850`, `5h 12m` / `5m 40s` / `38s`, `85%` — the stats band's four number shapes. A non-finite input reads `—`. */
export function formatStat(n: number, kind: 'usd' | 'tokens' | 'ms' | 'pct'): string {
  if (!Number.isFinite(n)) return '—';
  if (kind === 'usd') return `$${n.toFixed(2)}`;
  if (kind === 'pct') return `${Math.round(n * 100)}%`;
  if (kind === 'tokens') return compactTok(n, n < 1e5 ? 1 : 0, 1).replace(/\.0(?=[kM]$)/, '');
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = Math.round(n / 1000);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return sec % 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec / 60}m`;
  const min = Math.round(n / 60_000);
  return min % 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min / 60}h`;
}

export type ForeachMode = 'all' | 'pick' | 'cwd';

/**
 * The `foreach:` line the Repos helper writes for a mode: `foreach: pinned` for All pinned, `foreach: [a, b]` for Pick, and `''` for Single cwd — the caller
 * removes the line and writes `cwd:` instead, since a file may name only one of the two.
 */
export function foreachLine(mode: ForeachMode, picks: string[]): string {
  if (mode === 'all') return 'foreach: pinned';
  if (mode === 'pick') return `foreach: [${picks.join(', ')}]`;
  return '';
}

/**
 * What the file's frontmatter says about its repos, the inverse of {@link foreachLine}: `foreach: pinned` → all, `foreach: [a, b]` → pick with the names,
 * anything else (a `cwd:` line, or neither) → cwd. A quoted value (`foreach: "pinned"`) reads like the bare one, as the validator reads it. Reads the first
 * `foreach:` line only and never looks past the frontmatter, so a prompt that quotes the key does not change the helper's reading.
 */
export function readForeach(text: string): { mode: ForeachMode; picks: string[] } {
  const fence = frontmatterFence(text);
  const value = fence && readKey(fence, 'foreach')?.value;
  if (!value) return { mode: 'cwd', picks: [] };
  if (value === 'pinned') return { mode: 'all', picks: [] };
  const list = inlineList(value);
  if (!list) return { mode: 'cwd', picks: [] };
  return { mode: 'pick', picks: list.filter(x => x !== '') };
}

/**
 * The Repos helper's write side: set the frontmatter to `mode`, touching only the `foreach:` / `cwd:` lines. All and Pick write `foreach:` (in place, its
 * trailing comment kept, or after `run:`) and drop a `cwd:` line, since a file may name only one; Single cwd drops `foreach:` and leaves any `cwd:` as it
 * is, so the default (your home folder) applies until the file names one. Comment lines are never touched; text with no frontmatter is returned
 * unchanged.
 */
export function setRepos(text: string, mode: ForeachMode, picks: string[]): string {
  const fence = frontmatterFence(text);
  if (!fence || fence.close === -1) return text;
  // Every `key:` line inside the fence goes, not just the first: a duplicated key is the validator's to report.
  const drop = (key: string) => fence.lines.filter((l, i) => !(i > 0 && i < fence.close && l.startsWith(`${key}:`)));
  if (mode === 'cwd') return drop('foreach').join('\n');
  const kept = drop('cwd').join('\n');
  return writeFrontmatterLine(kept, 'foreach', foreachLine(mode, picks).replace(/^foreach: /, ''), 'run');
}

/** The Jobs subtitle: a job file lives in one machine's folder and is installed only there, so there is nothing to say about syncing. */
export function jobsSubtitle(dir: string, machine: 'mac' | 'wsl'): string {
  return `Jobs defined in ${dir}, run by ${machine === 'mac' ? 'launchd' : 'cron'} on this machine. They belong to this machine only — nothing syncs.`;
}

/** The drawer's three kinds; each is a whole file, so picking one replaces the text. */
export type JobKind = 'shell' | 'prompt' | 'skill';

const CLAUDE_HEAD = `---
cron: "0 22 * * *"            # five fields, local time of the machine that runs it
run: claude                   # shell | claude
foreach: pinned               # absent = run once in \`cwd\`; pinned = every pinned repo; [a, b] = only these pins, by name
# cwd: ~/Documents/x          # only without foreach; default = your home folder
enabled: true                 # absent = true
model: opus                   # claude only; absent = CLI default
effort: medium                # claude only
permission-mode: acceptEdits  # claude only; plan | acceptEdits | auto; default = the Sync button's (\`SYNC_PERMISSION_MODE\`, \`auto\`)
allowed-tools: [Bash, Read]   # claude only; absent = CLI default
max-turns: 60                 # claude only
timeout: 30m                  # both; 30s | 30m | 2h; wrapper kills the step after this; default 60m
---
`;

/** Shell is the mock's template; both Claude kinds are the spec's example file, the skill one verbatim and the prompt one with the mock's multi-step body. */
export function jobTemplate(kind: JobKind): string {
  if (kind === 'skill') return `${CLAUDE_HEAD}/git-sync\n`;
  if (kind === 'prompt') {
    return `${CLAUDE_HEAD}Weekly housekeeping for this repo, in order:
1. Run the git-sync skill. Stop here if it reports a diverged trunk.
2. Run docs-sync. Re-baseline only the docs it rewrote.
3. If anything changed, open one \`docs:\` PR titled
   "docs: weekly sync" and put the docs-sync report in the body.
Reply with one line per step: done, skipped (why) or failed (why).
`;
  }
  return `---
# Every weekday at 07:00; five cron fields.
cron: "0 7 * * 1-5"
run: shell
foreach: pinned   # pinned = every pinned repo; a list = only these, by folder name
enabled: true
---
\`\`\`bash
git pull --ff-only --quiet
\`\`\`
`;
}

/** The Name field's live check, the same rules the server applies (pattern, reserved route segments, an existing file); null when the name is usable. */
export function nameProblem(name: string, existing: readonly string[]): string | null {
  if (name === '') return 'Name the job; it becomes the filename.';
  if (!NAME_RE.test(name)) return 'Lowercase letters, digits and - only.';
  if (RESERVED.has(name)) return `${name} is reserved.`;
  if (existing.includes(name)) return `A job named ${name} already exists.`;
  return null;
}

/** What the runner falls back to and clamps by, baked from config: `SYNC_PERMISSION_MODE` and `SPAWN_MAX_PERMISSION`, read off `/api/health`. */
export interface PermissionDefaults { mode: PermissionMode; ceiling: PermissionMode }

/**
 * The mode a claude job's file runs under, as `run-routine.mjs` picks it: the file's own `permission-mode`, else the host default, clamped to the ceiling.
 * Read off the frontmatter through the shared fence, so it follows the text mid-edit and a BOM reads as the parser reads it. Null for a shell job (it runs
 * no claude) and for text with no closed frontmatter.
 */
export function routinePermission(text: string, defaults: PermissionDefaults): RoutineMode | null {
  const fence = frontmatterFence(text);
  if (!fence || fence.close === -1 || readKey(fence, 'run')?.value !== 'claude') return null;
  const own = readKey(fence, 'permission-mode')?.value;
  return clampPermission(PERMISSION_MODES.find(m => m === own) ?? defaults.mode, defaults.ceiling);
}

const REFUSED = 'bypassPermissions is refused here.';
const LOWER = 'Set permission-mode: plan or acceptEdits to lower it.';

/** The drawer's amber note for a rung that acts without asking; null for `plan`, a shell job and unreadable text. */
export function permissionNote(text: string, defaults: PermissionDefaults): string | null {
  const mode = routinePermission(text, defaults);
  if (mode === 'acceptEdits') return `permission-mode acceptEdits: the run can edit files in each repo without asking. ${REFUSED}`;
  if (mode !== 'auto') return null;
  const fence = frontmatterFence(text)!;
  const own = PERMISSION_MODES.some(m => m === readKey(fence, 'permission-mode')?.value);
  return own
    ? `permission-mode auto: the run approves edits and commands on its own. ${LOWER} ${REFUSED}`
    : `No permission-mode here, so the run takes the host default, auto: it approves edits and commands on its own. ${LOWER} ${REFUSED}`;
}

/** Copy a job's launchd label through `copyText`, which falls back to `execCommand` where `navigator.clipboard` is missing, and say either way how it went. */
export async function copyLabel(label: string, setNote: (note: { text: string; tone: 'ok' | 'warn' }) => void): Promise<void> {
  setNote(await copyText(label)
    ? { text: `Copied ${label}`, tone: 'ok' }
    : { text: `Could not copy; the label is ${label}`, tone: 'warn' });
}

/** `nextLine` as the Next cell's two stacked lines: what day, then the clock. A line with no space (`paused`, `—`) is one line. */
export function splitNext(line: string): [string, string | null] {
  const at = line.lastIndexOf(' ');
  return at < 0 ? [line, null] : [line.slice(0, at), line.slice(at + 1)];
}

/** A row's or a Runs line's text with `late` after its first part (the time), for a routine run that fired after its slot. */
export function withLate(line: string, late: boolean): string {
  if (!late) return line;
  if (line === '') return 'late';
  const parts = line.split(' · ');
  return [parts[0], 'late', ...parts.slice(1)].join(' · ');
}

/** The other routine write codes `writeFailureText` words, each checked against the shared union so a reworded code fails the typecheck here and in `server/api.ts`. */
const WRITE_ERROR = {
  notOwner: 'not-owner', notRunning: 'not-running', exists: 'exists', changed: 'changed', badOnly: 'bad-only', spawnFailed: 'spawn-failed',
} as const satisfies Record<string, RoutineWriteError>;

/** Run now's 409s, keyed by the shared union so a code the server adds fails the typecheck here. */
const RUN_CONFLICT_TEXT: Record<RoutineRunConflict, (what: string) => string> = {
  'already-running': what => `${what}: the job is already running.`,
  invalid: what => `${what}: the job file has errors — fix them before running it.`,
  'no-plugin': what => `${what} needs the dashboard plugin installed on this machine.`,
};

/** The one line a refused write leaves under the toolbar. `what` names the action (`Run now`, `Save`); `status` 0 is a fetch that never answered. */
export function writeFailureText(what: string, status: number, body: unknown): string {
  const kind = refusalKind(status, body);
  if (kind === 'read-only') return READ_ONLY_TEXT;
  if (kind === 'token') return needsTokenText(what);
  if (status === 0) return `${what} failed: the server did not answer.`;
  const guard = status === 403 ? guardRefusalText(body) : null;
  if (guard !== null) return `${what} failed: ${guard}`;
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (status === 409 && error === WRITE_ERROR.notOwner) return 'Another server owns the routines on this machine; this one only reads.';
  if (status === 409 && typeof error === 'string' && Object.hasOwn(RUN_CONFLICT_TEXT, error)) return RUN_CONFLICT_TEXT[error as RoutineRunConflict](what);
  if (status === 409 && error === WRITE_ERROR.notRunning) return `${what}: the job is not running.`;
  if (status === 409 && error === WRITE_ERROR.exists) return `${what}: a job with that name already exists.`;
  if (status === 409 && error === WRITE_ERROR.changed) return `${what}: the file changed on disk since it was opened — reload it first.`;
  if (status === 404) return `${what}: no such job.`;
  if (status === 422) return `${what}: the file has errors.`;
  if (status === 400 && error === WRITE_ERROR.badOnly) return `${what}: the steps picked to run were not valid.`;
  if (status === 500 && error === WRITE_ERROR.spawnFailed) return `${what} failed: the job could not be launched.`;
  if (status === 501) return `${what} needs macOS.`;
  return `${what} failed (HTTP ${status}).`;
}

/** The cost tile's second line: the change against the window before, `up` (red) when it grew. */
export function costDelta(stats: RoutineStats, days: number): { text: string; dir: 'up' | 'dn' | null } {
  if (stats.prev.runs === 0 && stats.prev.costUsd === 0) return { text: `nothing in the previous ${days}d`, dir: null };
  const d = stats.costUsd - stats.prev.costUsd;
  if (Math.abs(d) < 0.005) return { text: `same as previous ${days}d`, dir: null };
  return { text: `${d > 0 ? '↑' : '↓'} $${Math.abs(d).toFixed(2)} vs previous ${days}d`, dir: d > 0 ? 'up' : 'dn' };
}

/** ok over every finished run, lost counted against it; NaN (which `formatStat` reads `—`) when nothing finished. */
export function successRate(stats: RoutineStats): number {
  const finished = stats.ok + stats.failed + stats.lost;
  return finished > 0 ? stats.ok / finished : Number.NaN;
}

/** The job whose runs used most of the window's tokens, and its share, when more than one job used any. */
export function topTokenShare(byJob: RoutineStats['byJob']): { job: string; share: number } | null {
  const used = byJob.filter(j => j.tokens > 0);
  if (used.length < 2) return null;
  const top = used.reduce((a, b) => (b.tokens > a.tokens ? b : a));
  return { job: top.job, share: top.tokens / used.reduce((sum, j) => sum + j.tokens, 0) };
}

/** A run fans out over repos when it planned more than one step or a step names a repo. */
export function isFanOut(run: RoutineRun): boolean {
  return run.total > 1 || run.steps.some(s => s.repo !== null);
}

/** The fold's kicker over one run: `Yesterday 22:00 · by schedule · late · 12 repos · 11m 4s · $0.84`, or `Now · by hand · 1 repo · 20s so far`. */
export function runKicker(run: RoutineRun, now: Date, tz?: string): string {
  const t = Date.parse(run.startedAt);
  let when = '—';
  if (run.state === 'running') when = 'Now';
  else if (Number.isFinite(t)) {
    const d = new Date(t);
    const back = dayDiff(d, now, tz);
    const w = wall(d, tz);
    const day = back <= 0 ? 'Today' : back === 1 ? 'Yesterday' : `${MONTHS[w.month]} ${w.day}`;
    when = `${day} ${clock2(d, tz)}`;
  }
  const cost = runCost(run);
  const took = run.state === 'running'
    ? Number.isFinite(t) ? `${formatStat(now.getTime() - t, 'ms')} so far` : ''
    : run.ms !== null ? formatStat(run.ms, 'ms') : '';
  return [
    when,
    run.trigger === 'manual' ? 'by hand' : 'by schedule',
    run.late ? 'late' : '',
    isFanOut(run) ? `${run.total} repo${run.total === 1 ? '' : 's'}` : '',
    took,
    cost !== null ? `$${cost.toFixed(2)}` : ''
  ].filter(Boolean).join(' · ');
}

/** One step's pill. A failure reads its exit code when it has a non-zero one; a step with no outcome is in flight, or lost with its run. */
export function stepPill(step: RoutineStep, runState: RoutineRun['state']): Pill {
  switch (step.outcome) {
    case 'ok': return { text: 'ok', tone: 'green' };
    case 'failed': return { text: step.exit !== null && step.exit !== 0 ? `exit ${step.exit}` : 'failed', tone: 'red' };
    case 'timeout': return { text: 'timeout', tone: 'red' };
    case 'stopped': return { text: 'stopped', tone: 'mustard' };
    case 'skipped': return { text: 'skipped', tone: 'dim' };
    default: return runState === 'running' ? { text: 'running', tone: 'run' } : { text: 'lost', tone: 'mustard' };
  }
}

/** A run's own pill on the Runs page: the ledger's finished reading, or `running · n of N`. */
export function runPill(run: RoutineRun): Pill {
  return run.state === 'running' ? runningPill(run) : finishedPill(run);
}

/**
 * Which steps a fold lists and how many ok ones it only counts: every step that is not ok (failures, skips, in flight) always shows, then ok steps fill up
 * to `keepOk` lines. Steps keep their order.
 */
export function splitSteps(steps: RoutineStep[], keepOk: number): { shown: RoutineStep[]; hiddenOk: number } {
  const notOk = steps.filter(s => s.outcome !== 'ok').length;
  let room = Math.max(0, keepOk - notOk);
  let hiddenOk = 0;
  const shown = steps.filter(s => {
    if (s.outcome !== 'ok') return true;
    if (room > 0) { room--; return true; }
    hiddenOk++;
    return false;
  });
  return { shown, hiddenOk };
}

/** The Runs page's When cell: `22:00`, `22:00 · late`. */
export function runClock(run: RoutineRun, tz?: string): string {
  const t = Date.parse(run.startedAt);
  if (!Number.isFinite(t)) return '—';
  return withLate(clock2(new Date(t), tz), run.late);
}

/** The launchd label a job is installed under (spec §Reconcile), what the menu's Copy puts on the clipboard. */
export function launchdLabel(name: string): string {
  return `${LABEL_PREFIX}${name}`;
}

/** A plan's changes counted: `pending` ones are deferred by a running job, so they are not among those Apply would make. The chip and the preview share it. */
function changeCounts(changes: readonly ReconcileChange[]): { toApply: number; pending: number } {
  const pending = changes.filter(c => c.action === 'pending').length;
  return { toApply: changes.length - pending, pending };
}

/**
 * The toolbar's reconcile chip. A server that does not own the routines says whose they are (`owned by <cwd>:<port>`), or `not owner` when it never opted
 * in; the owner reads its reconcile verdict.
 */
export function reconcileChip(data: Pick<RoutinesResponse, 'owner' | 'reconcile' | 'jobs'>): Pill {
  if (data.owner !== 'owner') return { text: data.owner.ownedBy ? `owned by ${data.owner.ownedBy}` : 'not owner', tone: 'dim' };
  const { state, changes } = data.reconcile;
  switch (state) {
    case 'in-sync': return { text: `${data.jobs.filter(j => j.installed).length} installed · in sync`, tone: 'green' };
    case 'drift': return { text: `drift · ${changeCounts(changes).toApply} to apply`, tone: 'amber' };
    case 'pending': return { text: `${changes.length} pending`, tone: 'mustard' };
    case 'failed': return { text: 'reconcile failed', tone: 'red' };
    case 'no-plugin': return { text: 'plugin not installed', tone: 'red' };
    case 'cron-down': return { text: 'cron is not running', tone: 'red' };
    case 'bad-machine': return { text: 'bad ROUTINE_MACHINE', tone: 'red' };
    case 'no-claude': return { text: 'claude CLI not found', tone: 'red' };
    default: return { text: 'not owner', tone: 'dim' };
  }
}

/** What the first Reconcile click shows before anything is applied: one row per planned change, a summary line, and whether Apply has work to do. */
export interface ReconcilePreview {
  summary: string;
  rows: Array<{ key: string; name: string; action: ReconcileChange['action']; why: string }>;
  error: string | null;
  canApply: boolean;
}

/**
 * The dry plan `POST /api/routines/reconcile` answers without `apply`, as the preview shows it; null when the body is not a report. A `pending` change is
 * deferred, so it is listed but does not count toward Apply; the nameless change is the crontab block's unrecognised lines.
 */
export function reconcilePreview(body: unknown): ReconcilePreview | null {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { changes?: unknown }).changes)) return null;
  const { changes, unchanged, error } = body as { changes: ReconcileChange[]; unchanged?: unknown; error?: unknown };
  const { toApply, pending } = changeCounts(changes);
  const parts: string[] = [];
  if (toApply > 0) parts.push(`${toApply} change${toApply === 1 ? '' : 's'} to apply`);
  if (pending > 0) parts.push(`${pending} pending`);
  if (parts.length === 0) parts.push('Nothing to do');
  if (typeof unchanged === 'number' && unchanged > 0) parts.push(`${unchanged} unchanged`);
  return {
    summary: parts.join(' · '),
    rows: changes.map((c, i) => ({ key: `${i}:${c.name}`, name: c.name || 'crontab block', action: c.action, why: c.why })),
    error: typeof error === 'string' && error !== '' ? error : null,
    canApply: toApply > 0
  };
}

/** Whether the ledger draws a job as paused: disabled, and not manual (a manual job is never installed, so `enabled` changes nothing about it). */
export function pausedLook(job: RoutineJob | null): boolean {
  return job !== null && !job.enabled && !isManualCron(job.cron);
}

/** The ledger's and the Runs page's status dot, read off the row's pill: a paused job is `off` whatever its last run said. */
export function dotTone(pill: Pill, enabled: boolean): 'ok' | 'warn' | 'bad' | 'live' | 'off' | 'lost' | '' {
  if (pill.tone === 'run') return 'live';
  if (!enabled) return 'off';
  switch (pill.tone) {
    case 'green': return 'ok';
    case 'amber': return 'warn';
    case 'red': return 'bad';
    case 'mustard': return 'lost';
    default: return '';
  }
}

/** One validator error as the drawer, the fold and the ledger show it: `line N: message`, or the bare message for a file-level error (line 0). */
export function jobErrorText(e: JobError): string {
  return e.line > 0 ? `line ${e.line}: ${e.message}` : e.message;
}

/** A file's validator errors on one line, each through `jobErrorText`, joined with ` · `. */
export function jobErrorsText(errors: readonly JobError[]): string {
  return errors.map(jobErrorText).join(' · ');
}

/**
 * The fold's run list: the live run first, then the fetched history without the live run's own copy (the live object carries the current step state),
 * cut to `cap`. `fetched` undefined is a runs query that has not answered yet.
 */
export function foldRuns(running: RoutineRun | null, fetched: readonly RoutineRun[] | undefined, cap: number): RoutineRun[] {
  const rest = (fetched ?? []).filter(r => r.id !== running?.id);
  return (running ? [running, ...rest] : rest).slice(0, cap);
}

/** The runs a row's fold asks for, and the lines it draws of them at most; few, because the answer is fetched again on every poll. */
export const FOLD_RUNS = 16;
export const FOLD_LINES = 8;

export type SaidTone = '' | 'bad' | 'warn';
/** What a run log line or step row says; `aside` is the muted text after it, a model or a repo. */
export interface Said { text: string; tone: SaidTone; aside: string | null }

/** The `.rtn-dot` modifiers the run log draws; the ledger's amber is not one of them. */
export type LogDot = 'live' | 'lost' | 'bad' | 'off' | 'ok';

function stepFailed(step: RoutineStep): boolean {
  return step.outcome === 'failed' || step.outcome === 'timeout';
}

/**
 * A step row's text, by its run's state: null when there is none to show (an ok step without output, or one still running). A step that is not ok reads its
 * word and reason, with its repo as `aside` for a one-step run's line; a step row already has the name and does not draw it.
 */
export function stepSaid(step: RoutineStep, runState: RoutineRun['state']): Said | null {
  if (step.outcome === 'ok') {
    const out = stepOutLine(step);
    return out === null ? null : { text: out, tone: '', aside: null };
  }
  if (step.outcome === null) return runState === 'running' ? null : { text: 'lost', tone: 'warn', aside: null };
  const word = step.outcome;
  const reason = stepErrText(step) ?? (step.exit !== null && step.exit !== 0 ? `exit ${step.exit}` : null);
  return {
    text: reason !== null && reason !== word ? `${word}: ${reason}` : word,
    tone: stepFailed(step) ? 'bad' : word === 'stopped' ? 'warn' : '',
    aside: word === 'skipped' ? null : step.repo
  };
}

/** A step row's dot; no outcome yet is live only while its run is, else the step was lost with it. */
export function stepDot(step: RoutineStep, runState: RoutineRun['state']): LogDot {
  if (stepFailed(step)) return 'bad';
  switch (step.outcome) {
    case 'ok': return 'ok';
    case 'stopped': return 'lost';
    case 'skipped': return 'off';
    default: return runState === 'running' ? 'live' : 'lost';
  }
}

/** A failed run that no step explains (a damaged log lost a `step-end` record): it must not read as ok. A stop explains its own `failed`. */
function unexplained(run: RoutineRun): boolean {
  return run.state === 'failed' && !run.stopped && !run.steps.some(stepFailed);
}

/** What a run did, as its line says it; the first rule that matches wins. `total` over 1 is a run of several repos. */
export function runSaid(run: RoutineRun): Said {
  const say = (text: string, tone: SaidTone = '', aside: string | null = null): Said => ({ text, tone, aside });
  if (run.state === 'running') return say(runningPill(run).text);
  const gone = run.state === 'lost' ? 'lost' : run.state === 'refused' ? 'not run' : null;
  const err = runErrLine(run);
  if (gone !== null) return say(err === null ? gone : `${gone}: ${err}`, 'warn');
  if (err !== null) return say(`failed: ${err}`, 'bad');
  if (unexplained(run)) return say('failed', 'bad');

  const several = run.total > 1;
  const failed = run.steps.filter(stepFailed);
  const ok = run.steps.filter(s => s.outcome === 'ok').length;
  const skipped = run.steps.filter(s => s.outcome === 'skipped').length;
  if (several && failed.length > 0) {
    const names = failed.map(s => stepName(s, run)).join(', ');
    return say(`${failed.length} of ${run.total} repos failed: ${names}${run.stopped ? ', then stopped' : ''}`, 'bad');
  }
  if (several && run.stopped) return say(`stopped after ${ok + skipped} of ${run.total} repos`, 'warn');
  const step = run.steps[0];
  if (!step) return run.stopped ? say('stopped', 'warn') : say('no steps ran');
  if (several) {
    if (ok === 0) return say(`${skipped} repos skipped`);
    return say(`${ok} repo${ok === 1 ? '' : 's'} ok${skipped > 0 ? `, ${skipped} skipped` : ''}`);
  }
  const own = stepSaid(step, run.state) ?? say(`${stepName(step, run)} ok`, '', step.model);
  // A stop can land after the step finished and before it settled: the text then has to name the state its mustard dot shows.
  return run.stopped && own.tone === '' ? say(own.text, 'warn', 'stopped') : own;
}

/** A line's dot; the first match wins. A stopped run is mustard whether the log recorded it `ok` or `failed`, unless a step of it failed. */
export function runDot(run: RoutineRun): LogDot {
  if (run.state === 'running') return 'live';
  if (run.state === 'lost' || run.state === 'refused') return 'lost';
  if (run.error !== null || run.steps.some(stepFailed) || unexplained(run)) return 'bad';
  if (run.stopped) return 'lost';
  return run.steps.length > 0 && run.steps.every(s => s.outcome === 'skipped') ? 'off' : 'ok';
}

/** One line of the run log: one run, or a repeat folded into its newest. */
export interface RunLine {
  /** Newest first. */
  runs: RoutineRun[];
  /** The day heading above this line, when the log has headings and this is the first line of its day. */
  heading: string | null;
  /** The day in the time column, when the log has no headings. */
  day: string | null;
  clock: string;
  took: string;
  /** The newest run's; null when no step of it has one. A run with a cost never folds. */
  cost: number | null;
  byHand: boolean;
  /** `3 runs since 10:44` on a fold, else null. */
  repeat: string | null;
  opens: boolean;
}

function startOf(run: RoutineRun): Date | null {
  const t = Date.parse(run.startedAt);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Whether a run may be part of a repeat at all: nothing in it that folding could hide. */
function mayFold(run: RoutineRun): boolean {
  return run.state === 'ok' && !run.stopped && run.steps.length > 0
    && run.steps.every(s => s.outcome === 'ok' && s.sessionId === null && s.costUsd === null);
}

/** Whether `older` repeats `newer`: both may fold, on one day of `tz`'s clock, with the same repos giving exactly the same output. */
function repeats(newer: RoutineRun, older: RoutineRun, tz?: string): boolean {
  const a = startOf(newer), b = startOf(older);
  return a !== null && b !== null && dayKey(a, tz) === dayKey(b, tz) && mayFold(newer) && mayFold(older)
    && newer.steps.length === older.steps.length
    && newer.steps.every((s, i) => s.repo === older.steps[i].repo && s.tail === older.steps[i].tail);
}

function logDay(d: Date, now: Date, tz?: string): string {
  const back = dayDiff(d, now, tz);
  if (back <= 0) return 'Today';
  if (back === 1) return 'Yesterday';
  const w = wall(d, tz);
  return `${WEEKDAYS[w.weekday]} ${w.day} ${MONTHS[w.month]}`;
}

/**
 * The lines of a row's run log from its loaded runs, newest first, and how many runs they hold. `older` says that runs exist which are not in `runs`: a
 * repeat reaching the oldest loaded one then counts `3+`. The day is a heading once any two loaded runs, drawn or not, share one; the running run is left
 * out of that test and never has a day.
 */
export function buildRunLines(runs: readonly RoutineRun[], opts: { now: Date; tz?: string; older: boolean }): { lines: RunLine[]; drawn: number } {
  const { now, tz } = opts;
  const groups: RoutineRun[][] = [];
  for (const run of runs) {
    const group = groups.at(-1);
    if (group && repeats(group[0], run, tz)) group.push(run);
    else groups.push([run]);
  }

  const days = runs.flatMap(r => {
    const d = r.state === 'running' ? null : startOf(r);
    return d ? [dayKey(d, tz)] : [];
  });
  const headings = new Set(days).size < days.length;

  let headed: string | null = null;
  const lines = groups.slice(0, FOLD_LINES).map((group): RunLine => {
    const head = group[0];
    const oldest = group[group.length - 1];
    const running = head.state === 'running';
    const start = startOf(head);
    const day = start && !running ? logDay(start, now, tz) : null;
    const heading = headings && day !== headed ? day : null;
    if (heading !== null) headed = heading;

    const since = startOf(oldest);
    const more = opts.older && oldest === runs[runs.length - 1] ? '+' : '';
    const took = running
      ? start ? `${formatStat(now.getTime() - start.getTime(), 'ms')} so far` : ''
      : head.ms !== null ? formatStat(head.ms, 'ms') : '';
    return {
      runs: group,
      heading,
      day: headings ? null : day,
      clock: running ? 'Now' : start ? clock2(start, tz) : '—',
      took,
      cost: runCost(head),
      byHand: group.every(r => r.trigger === 'manual'),
      repeat: group.length > 1 && since ? `${group.length}${more} runs since ${clock2(since, tz)}` : null,
      opens: group.length > 1 || (head.total > 1 && head.steps.length > 0)
    };
  });
  return { lines, drawn: lines.reduce((sum, l) => sum + l.runs.length, 0) };
}

/** The job's matching runs, as the foot link counts them: the answer's `matched`, plus a live run the answer does not hold yet. */
export function runTotal(running: RoutineRun | null, fetched: readonly RoutineRun[] | undefined, matched: number): number {
  return running && !fetched?.some(r => r.id === running.id) ? matched + 1 : matched;
}

/**
 * Whether a line is open, and whether the user chose that. The choice of its newest run that has one counts; without one, only a line of several repos with
 * a failed or timed-out step starts open, whatever its run's state.
 */
export function lineOpen(choices: ReadonlyMap<string, boolean>, line: RunLine): { open: boolean; chosen: boolean } {
  for (const run of line.runs) {
    const open = choices.get(run.id);
    if (open !== undefined) return { open, chosen: true };
  }
  const head = line.runs[0];
  return { open: head.total > 1 && head.steps.some(stepFailed), chosen: false };
}

/** The choices with this one stored for every run the line holds, so it outlives a newer repeat joining and the oldest loaded run dropping out. */
export function chooseLine(choices: ReadonlyMap<string, boolean>, line: RunLine, open: boolean): ReadonlyMap<string, boolean> {
  const next = new Map(choices);
  for (const run of line.runs) next.set(run.id, open);
  return next;
}

/** The Success tile's second line: the job behind most of the window's failed or lost runs, `7 of 9 failures: lookout`; null when none failed. */
export function topFailure(byJob: RoutineStats['byJob']): string | null {
  const total = byJob.reduce((sum, j) => sum + j.failed, 0);
  if (total === 0) return null;
  const top = byJob.reduce((a, b) => (b.failed > a.failed ? b : a));
  return top.failed === total ? `all ${total} from ${top.job}` : `${top.failed} of ${total} failures: ${top.job}`;
}

/** A pin as a list draws it: `where` is shown beside the name, and set only when another row of the list has the same name. */
export interface PinLabel { name: string; where: string | null }
/** One repo of a job. `key` is what identifies it, here and in a run's `only`: the pin's dirName, or the file's entry when it means no one pin. */
export interface JobPin extends PinLabel { key: string; path: string | null }

/** The {@link PinLabel} of each of `rows`: the path (the dirName or entry when there is none) beside every name two rows share. */
export function pinLabels(rows: readonly { key: string; name: string; path: string | null }[]): PinLabel[] {
  return rows.map(r => ({ name: r.name, where: rows.filter(o => o.name === r.name).length > 1 ? r.path ?? r.key : null }));
}

/** What a `foreach` entry means on this machine: its pin, listed or not, or the entry itself when it matches no pin or is ambiguous. */
export function entryPin(entry: string, pinned: PinSnapshot[]): { key: string; name: string; path: string | null } {
  const hit = matchPin(entry, pinned);
  const pin = hit === null || 'ambiguous' in hit ? null : 'pin' in hit ? hit.pin : hit.unlisted;
  return pin ? { key: pin.dirName, name: pin.name, path: pin.path } : { key: entry, name: entry, path: null };
}

/**
 * The pins a fan-out job runs over, for the Run-now popover and the editor: every listed pin for `foreach: pinned`, the file's own list otherwise (an entry
 * not pinned here still shows; the wrapper skips it), one row per pin. Empty for a single-cwd job.
 */
export function jobPins(foreach: 'pinned' | string[] | null, pinned: PinSnapshot[]): JobPin[] {
  const all = foreach === 'pinned' ? pinned.filter(p => p.listed).map(p => ({ key: p.dirName, name: p.name, path: p.path }))
    : (foreach ?? []).map(entry => entryPin(entry, pinned));
  const rows = all.filter((r, i) => all.findIndex(o => o.key === r.key) === i);
  return pinLabels(rows).map((label, i) => ({ ...label, key: rows[i].key, path: rows[i].path }));
}

/** Whether `job` runs once per repo as its file stands now; {@link isFanOut} answers it for a past run. */
export function jobFansOut(job: Pick<RoutineJob, 'foreach'>): boolean {
  return job.foreach !== null;
}

/**
 * The fan-out chip: `× 14 pinned` (`× 14` on a phone), `× 3` for a list, or the cwd a single-cwd job runs in. Takes the pins list rather than the whole
 * `RoutineCtl`, so this module needs no hook type.
 */
export function fanChip(
  foreach: 'pinned' | string[] | null, cwd: string | null, pinned: readonly { name: string; listed: boolean }[],
): { long: string; short: string } | null {
  if (foreach === 'pinned') {
    const n = pinned.filter(p => p.listed).length;
    return { long: `× ${n} pinned`, short: `× ${n}` };
  }
  if (Array.isArray(foreach)) return { long: `× ${foreach.length}`, short: `× ${foreach.length}` };
  if (cwd) {
    const base = cwd.replace(/\/+$/, '').split('/').pop() ?? cwd;
    return { long: `…/${base}`, short: base };
  }
  return null;
}

/** The Wall time tile's shell share: the summed `ms` of the `run: 'shell'` jobs. */
export function shellJobMs(byJob: RoutineStats['byJob'], jobs: readonly RoutineJobRow[]): number {
  const shell = new Set(jobs.filter(j => j.job?.run === 'shell').map(j => j.name));
  return byJob.reduce((sum, j) => sum + (shell.has(j.job) ? j.ms : 0), 0);
}

/**
 * The Runs tile's day bars: an empty day is tone `none` with no height; any other is `bad` when a run failed, and its height is its share of the busiest day,
 * floored at 10% so a quiet day stays visible. The peak is at least 1, so an all-empty window divides by nothing.
 */
export function dayBars(byDay: RoutineStats['byDay']): Array<{ day: string; tone: 'none' | 'bad' | ''; heightPct: number | null }> {
  const peak = Math.max(1, ...byDay.map(d => d.ok + d.failed));
  return byDay.map(d => {
    const n = d.ok + d.failed;
    if (n === 0) return { day: d.day, tone: 'none', heightPct: null };
    return { day: d.day, tone: d.failed > 0 ? 'bad' : '', heightPct: Math.max(10, Math.round((n / peak) * 100)) };
  });
}

/** The Runs tile's `failed` figure: a lost run counts as failed. */
export function failedCount(s: Pick<RoutineStats, 'failed' | 'lost'>): number {
  return s.failed + s.lost;
}

/**
 * The step of `last` that a pin's row shows: the one that ran in the pin's path. A repo that moved, or an entry with no pin, is found by name while no other
 * row has that name; a step whose folder is still a pin's own belongs to that pin and never matches by name.
 */
function pinStep(last: RoutineRun | null, pin: JobPin, pinned: PinSnapshot[]): RoutineStep | undefined {
  const steps = last?.steps ?? [];
  const own = steps.find(s => s.cwd !== null && s.cwd === pin.path);
  if (own || pin.where !== null) return own;
  return steps.find(s => s.repo === pin.name && !pinned.some(p => p.path !== null && p.path === s.cwd));
}

/** Each pin's last outcome in the job's newest finished run, for the popover's middle column; null for a pin that run never reached. */
export function pinOutcome(last: RoutineRun | null, pin: JobPin, pinned: PinSnapshot[]): Pill | null {
  const step = pinStep(last, pin, pinned);
  return step ? stepPill(step, last!.state) : null;
}

/**
 * Whether `Run the N failed` includes this pin. Narrower than a red {@link pinOutcome}: a step found by name in another folder may be a moved repo or a
 * different one of the same name, so it is shown, but it does not start a run.
 */
export function pinFailed(last: RoutineRun | null, pin: JobPin, pinned: PinSnapshot[]): boolean {
  const step = pinStep(last, pin, pinned);
  return step !== undefined && (step.cwd === null || step.cwd === pin.path) && stepPill(step, last!.state).tone === 'red';
}

/**
 * The `only` of a step's `run again`: the dirName of the pin the step ran in, since its repo name can belong to two pins. Null when the step's folder is no
 * pin's: the name could then only mean another folder, also while `pinned` is empty because the pins are not read yet. A step with no folder sends the name.
 */
export function runAgainOnly(step: RoutineStep, pinned: PinSnapshot[]): string[] | null {
  if (step.repo === null) return null;
  const here = pinned.filter(p => p.path !== null && p.path === step.cwd);
  const pin = here.find(p => p.listed) ?? here[0];
  if (pin) return [pin.dirName];
  return step.cwd === null ? [step.repo] : null;
}

/**
 * The last non-blank line of a shell step's output, or its `why`: the one mono line a failed step shows under its name. A skipped step and a `when:`
 * gate's verdict show `why` — the runner already pulled the reason out of the gate's output, which `tail` holds raw (a JSON line, for a tick).
 */
export function stepErrLine(step: RoutineStep): string | null {
  if (step.why && (step.outcome === 'skipped' || step.why.startsWith('when: '))) return step.why;
  const tail = step.tail?.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop();
  return tail ?? step.why ?? null;
}

/** The error line under a step's name, in the Jobs fold and the Runs list alike: any finished step that is not `ok` shows {@link stepErrLine}. */
export function stepErrText(step: RoutineStep): string | null {
  return step.outcome !== null && step.outcome !== 'ok' ? stepErrLine(step) : null;
}

/**
 * An ok step's last non-blank output line, or null: the outcome a shell routine prints last (`ui-kit: deleted 2 docs, PR …`), shown muted where a
 * failed step shows {@link stepErrText}. Only an ok step with a `tail` has one — a claude step keeps no tail.
 */
export function stepOutLine(step: RoutineStep): string | null {
  if (step.outcome !== 'ok') return null;
  return step.tail?.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop() ?? null;
}

/** A step's line under its name: {@link stepErrText}, else {@link stepOutLine}; `err` says which, for its class. */
export function stepNote(step: RoutineStep): { text: string; err: boolean } | null {
  const err = stepErrText(step);
  if (err !== null) return { text: err, err: true };
  const out = stepOutLine(step);
  return out !== null ? { text: out, err: false } : null;
}

/** A step's duration: its own `ms`, else the time since it started while its run is in flight and it has no outcome yet, else `—`. */
export function stepTook(step: RoutineStep, run: Pick<RoutineRun, 'state'>, now: Date): string {
  if (step.ms !== null) return formatStat(step.ms, 'ms');
  if (run.state === 'running' && step.outcome === null) return formatStat(now.getTime() - Date.parse(step.startedAt), 'ms');
  return '—';
}

/** A step's name: its repo, else the last segment of its cwd, else the job's name. */
export function stepName(step: RoutineStep, run: Pick<RoutineRun, 'job'>): string {
  return step.repo ?? step.cwd?.replace(/\/+$/, '').split('/').pop() ?? run.job;
}

/** A run's one error line: its own `error`, else the `why` of a lost or refused run — the only states that set one. */
export function runErrLine(run: RoutineRun): string | null {
  return run.error ?? (run.state === 'lost' || run.state === 'refused' ? run.why : null);
}

/** The Runs list's run row: {@link runErrLine}, else, for a run that is not a fan-out, its only step's error. */
export function runRowErr(run: RoutineRun): string | null {
  const only = !isFanOut(run) ? run.steps[0] ?? null : null;
  return runErrLine(run) ?? (only ? stepErrText(only) : null);
}

/**
 * The Runs list run row's line: {@link runRowErr}, else a one-step run's (fan-out of one included) {@link stepOutLine}, so a single-repo routine's
 * outcome reads without unfolding. A run of two or more steps shows each step's line in its fold instead.
 */
export function runRowNote(run: RoutineRun): { text: string; err: boolean } | null {
  const err = runRowErr(run);
  if (err !== null) return { text: err, err: true };
  const out = run.steps.length === 1 && run.total <= 1 ? stepOutLine(run.steps[0]) : null;
  return out !== null ? { text: out, err: false } : null;
}

/**
 * Whether a step offers `run again` on its repo alone: a failed or timed-out repo step of a job this owner can run, still a fan-out, not running now, whose
 * repo {@link runAgainOnly} can name.
 */
export function canRunAgain(step: RoutineStep, row: RoutineJobRow | null, owner: boolean, pinned: PinSnapshot[]): boolean {
  return stepFailed(step) && runAgainOnly(step, pinned) !== null && row !== null && owner && row.job !== null && jobFansOut(row.job) && !row.running;
}

/** A pill as its chip's classes: the Git tab's four `.git-chip` tones, plus the red and running ones Routines adds. */
export function chipClass(tone: PillTone): string {
  if (tone === 'red') return 'git-chip rtn-red';
  if (tone === 'run') return 'git-chip rtn-runner';
  return `git-chip ${tone}`;
}
