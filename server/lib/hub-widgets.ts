// The dashboard's Lookout hub widgets, served under /api/hub/widgets by lookout-widgets. The contract (v1) is Lookout's, §5 of the lookout repo's
// `2026-10-07-lookout-design.md`; the package derives the paths from it and checks every reply with the validator Lookout runs. No widget declares an action, on purpose: a
// tile only reads what the dashboard already shows.
import { createHubHandler, type GaugeBar, type HubHandler, type RowStatus, type WidgetDecl } from 'lookout-widgets';

import { gitUpstreamShown } from '../../shared/gitUpstream.js';
import type { RepoGitStats, Session } from '../../shared/types.js';
import type { Config } from './config.js';
import { markGitWatched } from './git-fetch.js';
import { viewUrl } from './notify.js';
import { readGitStats } from './git-stats.js';
import { scanSnapshot } from './scan-snapshot.js';
import { machineAccounts } from './account-of.js';
import type { KnownAccount } from './account-store.js';
import { accountUsage, defaultUsage } from './account-usage.js';
import type { UsageState } from './usage.js';

type HubAccount = Pick<KnownAccount, 'accountUuid' | 'name'> & Partial<Pick<KnownAccount, 'removed'>>;

/** `account` is an `accountUuid` the list holds, or null for a tile that names none. */
export interface HubSources {
  accounts?: () => readonly HubAccount[];
  usage?: (account: string | null) => UsageState;
  sessions?: (account: string | null) => Session[] | Promise<Session[]>;
  git?: () => Promise<RepoGitStats[]>;
  /** Called on every `git` data read, so a placed tile keeps the fetch timer running the way an open Git view does. */
  watchGit?: () => void;
}

const STATUS: Record<Session['status'], RowStatus> = { working: 'running', question: 'warn', incomplete: 'error', idle: 'idle' };

/**
 * Throws, which the hub answers as a 500, when there is no number to draw: a made-up 0 % would read as "nothing used". On a 500 Lookout keeps a tile's last
 * good gauge and marks it stale after three missed intervals; a tile that never had one says "No data yet".
 */
function usageBars({ usage, status }: UsageState): { bars: GaugeBar[] } {
  if (usage === null || status !== 'ok') throw new Error(`usage ${status}`);
  const bars: GaugeBar[] = [];
  for (const [label, w] of [['5-hour', usage.fiveHour], ['Weekly', usage.sevenDay]] as const) {
    if (w.utilization === null) continue;
    bars.push(w.resetsAt === null ? { label, percent: w.utilization } : { label, percent: w.utilization, resetsAt: w.resetsAt });
  }
  if (bars.length === 0) throw new Error('usage has no windows');
  return { bars };
}

/** `account` is the name to start the row with, null to leave it out. First, because Lookout cuts a long subtitle at its end. */
function sessionRow(s: Session, account: string | null) {
  // `model` is '' (never null) until the first assistant record names one, so an empty part is dropped too.
  const subtitle = [account, s.gitBranch, s.model, `ctx ${Math.round(s.contextPct)}%`].filter((p): p is string => p !== null && p !== '').join(' · ');
  return { id: s.id, title: s.sessionName ?? s.project, subtitle, status: STATUS[s.status], open: `/?session=${encodeURIComponent(s.id)}` };
}

type GitRow = { id: string; title: string; subtitle: string; status: RowStatus; open: string };

const GIT_OPEN = viewUrl('', 'git');

function unreadableReason(r: Exclude<RepoGitStats, { state: 'ok' }>): string {
  if (r.state === 'missing') return r.path === null ? 'folder unknown' : 'folder missing';
  if (r.state === 'not-git') return 'not a git repo';
  return /timed out/.test(r.message) ? 'timed out' : 'git error';
}

/**
 * One row per pinned repo with something to commit, push or pull, plus one per repo the reader could not read; clean repos are left out. Ahead and behind
 * add the local trunk against `origin/<trunk>` to the current branch against its upstream, where the upstream counts only as far as `gitUpstreamShown`
 * (the board's upstream chip) shows it: an upstream of `origin/<trunk>` (that is "unmerged", not "unpushed") and a gone upstream count for nothing. Unlike
 * the Git view's triage, which never raises a repo for an ahead-only upstream, an upstream ahead here is a push row — this tile lists what to push too.
 * Rows go pull (warn), then commit/push (running), then unreadable (error), each group in pin order, so a small tile's first rows are the most urgent.
 */
export function gitPendingRows(repos: RepoGitStats[]): GitRow[] {
  const pull: GitRow[] = [], push: GitRow[] = [], bad: GitRow[] = [];
  for (const r of repos) {
    const row = { id: r.dirName, title: r.name, open: GIT_OPEN };
    if (r.state !== 'ok') {
      bad.push({ ...row, subtitle: unreadableReason(r), status: 'error' });
      continue;
    }
    let ahead = r.trunkVsOrigin?.ahead ?? 0, behind = r.trunkVsOrigin?.behind ?? 0;
    const up = gitUpstreamShown(r)?.counts;
    if (up) {
      ahead += up.ahead;
      behind += up.behind;
    }
    const parts = [r.uncommitted > 0 ? `${r.uncommitted} changed` : null, ahead > 0 ? `↑${ahead}` : null, behind > 0 ? `↓${behind}` : null];
    const subtitle = parts.filter((p): p is string => p !== null).join(' · ');
    if (subtitle === '') continue;
    if (behind > 0) pull.push({ ...row, subtitle, status: 'warn' });
    else push.push({ ...row, subtitle, status: 'running' });
  }
  return [...pull, ...push, ...bad];
}

/** Getters default to the live usage cache and a fresh session scan; tests inject fixtures. */
export function createDashboardHub(config: Config, sources: HubSources = {}): HubHandler {
  const accounts = sources.accounts ?? (() => machineAccounts().accounts);
  const usage = sources.usage ?? (account => (account === null ? defaultUsage() : accountUsage(account)));
  // The scan's filter is the only one on the rows: on a machine that knows one account they carry no `accountUuid`, so a second here would empty the tile.
  const sessions = sources.sessions ?? (async account => (await scanSnapshot(config, { account })).sessions);
  const git = sources.git ?? (async () => (await readGitStats(config)).repos);
  const watchGit = sources.watchGit ?? markGitWatched;
  // Loaded, not static: the catalog is built once, and an account added or renamed later has to be offered without a restart.
  // The value is the uuid, so that a rename does not break a tile.
  const params: WidgetDecl['params'] = [{
    id: 'account', label: 'Account', type: 'choice', optional: true,
    loadOptions: () => accounts().filter(a => !a.removed).map(a => ({ value: a.accountUuid, label: a.name }))
  }];
  /**
   * The account a tile names, checked here because the package lets any value of a loaded choice through and `scanSnapshot` drops one it does not know,
   * which would put every account's sessions under this one's title. A removed one passes, though it is no longer offered: a tile placed before the removal
   * goes on showing its sessions.
   */
  const chosen = ({ account }: Record<string, string>): string | null => {
    if (!account) return null;
    if (!accounts().some(a => a.accountUuid === account)) throw new Error('unknown account');
    return account;
  };
  /** The name a row starts with: none in a tile that is one account's, nor on a machine that knows one account, where no row says which it is on. */
  const sessionRows = (rows: Session[], account: string | null) => {
    if (account !== null || rows.every(s => s.accountUuid === undefined)) return rows.map(s => sessionRow(s, null));
    const names = new Map(accounts().map(a => [a.accountUuid, a.name]));
    return rows.map(s => sessionRow(s, s.accountUuid === undefined ? null : names.get(s.accountUuid ?? '') ?? 'Unknown account'));
  };
  const widgets: WidgetDecl[] = [];
  // 60 s, the usage cache's own age (`CACHE_TTL_MS` in usage.ts): a faster poll would read the same numbers.
  if (config.showUsage) widgets.push({ id: 'usage', title: 'Claude usage', render: 'gauge', refreshSeconds: 60, params, load: p => usageBars(usage(chosen(p))) });
  widgets.push({
    id: 'sessions', title: 'Sessions', render: 'list', refreshSeconds: 10, open: '/', params,
    load: async p => {
      const account = chosen(p);
      return { rows: sessionRows(await sessions(account), account) };
    }
  });
  widgets.push({
    id: 'git', title: 'Git pending', render: 'list', refreshSeconds: 30, open: GIT_OPEN,
    load: async () => {
      watchGit();
      try {
        return { rows: gitPendingRows(await git()) };
      } catch (e) {
        console.error('[dashboard] git stats read failed:', (e as Error).message);
        throw e;
      }
    }
  });
  return createHubHandler({ app: { name: 'Claude Agents Dashboard' }, widgets });
}
