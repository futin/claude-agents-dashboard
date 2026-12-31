import type { GitBranch, RepoGitStats, Session } from '../../../shared/types';
import { gitTracked, gitUpstreamShown } from '../../../shared/gitUpstream';
import { formatAgo } from './format';
import { fetchTroubleWord, gitShownFetchError, gitStateSentence, gitTrunkVsOriginText } from './gitStatsText';

/**
 * The Git view's one rule, replacing the Triage grouping: every repo is read into problems, each with a severity, and the worst severity is its level
 * (spec §5). Pure: no React, no DOM, and the caller passes `nowMs`; only `formatAgo` reads a clock (`serverNow()`). Every layout draws from these exports so
 * none can disagree about a repo.
 */

type OkRepo = Extract<RepoGitStats, { state: 'ok' }>;

export type GitLevel = 'needs' | 'look' | 'quiet' | 'dead';
export type GitProblemKey = 'gone' | 'notgit' | 'error' | 'fetch' | 'dirty' | 'upstream' | 'pull' | 'push' | 'trunk' | 'remote' | 'detached' | 'stale';

/** `sev` 3 needs you, 2 is worth a look, 1 is a note. `calm` marks a problem an agent is already handling, which the Sync key does not ask to fix. */
export interface GitProblem {
  sev: 1 | 2 | 3;
  k: GitProblemKey;
  short: string;
  text: string;
  calm?: true;
}

export type GitAgentKind = 'working' | 'waiting' | 'idle';
export interface GitAgent {
  kind: GitAgentKind;
  label: string;
  sessionId: string;
}

/**
 * One thing Sync would do, in the order git-sync does them. `calm` marks a commit of files an agent is working on: git-sync knows nothing of agents and
 * commits them all the same, so the menu names the step, but the key does not ask for it.
 */
export type GitSyncStep =
  | { k: 'commit'; files: number; calm?: true }
  | { k: 'pull' | 'push'; branches: string[] }
  | { k: 'prune'; count: number };

export interface GitAssessed {
  repo: RepoGitStats;
  problems: GitProblem[];
  level: GitLevel;
  weight: number;
  /** What Sync would do here; the Sync menu's text. */
  steps: GitSyncStep[];
  /** The same steps as the Sync key words them. */
  verbs: string[];
}

/** An assessed repo git could read: the only kind the Sync key and its menu draw for. */
export type OkAssessed = GitAssessed & { repo: OkRepo };

export function isOkAssessed(a: GitAssessed): a is OkAssessed {
  return a.repo.state === 'ok';
}

/** A branch this far behind the base, or untouched this long, is a candidate for deleting. */
export const STALE_BEHIND = 20;
export const STALE_IDLE_MS = 604_800_000;
/** The stale rule as the UI states it, built from {@link STALE_BEHIND} so a new threshold reaches every label. */
export const STALE_RULE_TEXT = `≥ ${STALE_BEHIND} behind or idle a week`;

export const GIT_LEVELS: { key: GitLevel; label: string }[] = [
  { key: 'needs', label: 'Needs you' },
  { key: 'look', label: 'Worth a look' },
  { key: 'quiet', label: 'All good' },
  { key: 'dead', label: "Can't read" },
];
/** The Inbox's tile filter read back from storage: anything that is not `'all'` or a level reads as `'all'`. */
export function gitInboxFilter(v: unknown): GitLevel | 'all' {
  return GIT_LEVELS.find(l => l.key === v)?.key ?? 'all';
}
export const GIT_LEVEL_STATUS: Record<GitLevel, string> = { needs: 'needs you', look: 'worth a look', quiet: 'all good', dead: "can't read" };
/** The modifier on `.git-dot`; the `look` level keeps the shipped `flight` colour. */
export const GIT_LEVEL_DOT: Record<GitLevel, string> = { needs: 'needs', look: 'flight', quiet: 'quiet', dead: 'dead' };
export const GIT_LEVEL_RANK: Record<GitLevel, number> = { needs: 0, look: 1, quiet: 2, dead: 3 };

/** "<n> <word>", with the plural of a word ending in ch, sh, s or x taking `es`. */
export function gitPlural(n: number, word: string): string {
  if (n === 1) return `${n} ${word}`;
  return `${n} ${word}${/(ch|sh|s|x)$/.test(word) ? 'es' : 's'}`;
}

export function isStaleBranch(b: GitBranch, nowMs: number): boolean {
  return (b.behind ?? 0) >= STALE_BEHIND || nowMs - b.lastCommitMs >= STALE_IDLE_MS;
}

/**
 * How many of a repo's unmerged branches are stale. The server lists only the newest ones, and the ones it cut are at least as old as the last listed: when
 * that one is idle long enough, they are all stale, and the count is exact. Otherwise nothing is known of them, and `n` is a minimum.
 */
export function gitStaleCount(repo: OkRepo, nowMs: number): { n: number; exact: boolean } {
  const n = repo.branches.filter(b => isStaleBranch(b, nowMs)).length;
  const cut = repo.unmergedTotal - repo.branches.length;
  if (cut <= 0) return { n, exact: true };
  const oldest = repo.branches.at(-1);
  return oldest !== undefined && nowMs - oldest.lastCommitMs >= STALE_IDLE_MS ? { n: n + cut, exact: true } : { n, exact: false };
}

/** A stale count as a figure: `60`, or `5+` for a minimum. */
export function gitStaleText(c: { n: number; exact: boolean }): string {
  return c.exact ? String(c.n) : `${c.n}+`;
}

/** The same with its noun: "1 stale branch", "60 stale branches", "1+ stale branches". */
export function gitStaleBranchesText(c: { n: number; exact: boolean }): string {
  return c.exact ? gitPlural(c.n, 'stale branch') : `${gitStaleText(c)} stale branches`;
}

export type GitBranchCol = 'agent' | 'ready' | 'drift' | 'stale' | 'notrunk';

/**
 * The Branches layout column for `b`: a live agent first, then stale, then by distance from the trunk. `behind === null` means the repo has no trunk, so
 * the distance is unknown and the branch is neither Ready nor Drifting.
 */
export function gitBranchColumn(repo: RepoGitStats, b: GitBranch, sessions: readonly Session[], nowMs: number): GitBranchCol {
  if (agentOn(repo, b.name, sessions)) return 'agent';
  if (isStaleBranch(b, nowMs)) return 'stale';
  if (b.behind === null) return 'notrunk';
  return b.behind === 0 ? 'ready' : 'drift';
}

/** Path containment by segment, so `/p/ab` is not under `/p/a`. */
function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root + '/');
}

const AGENT_ORDER: Partial<Record<Session['status'], number>> = { working: 0, question: 1, idle: 2 };

/**
 * The row's status for the join. An `incomplete` row whose turn is open (`turnOpen`) and whose process is alive is an agent in one long command, so it reads
 * as `working`: its files are not left behind. A terminal row carries no process evidence, so a silent one stays `incomplete`.
 */
function agentStatus(s: Session): Session['status'] {
  const processAlive = !!s.stopState || !!s.processLive;
  return s.status === 'incomplete' && !!s.turnOpen && processAlive ? 'working' : s.status;
}

/**
 * The session sitting on `branch` of this repo, or null (spec §5.2). The join is by path, not by name: a session counts when its launch directory lies under
 * the repo's toplevel, its pin path, its main worktree, or the worktree the branch is checked out in, and its own `gitBranch` is that branch. The main worktree
 * is asked for by name because `worktreePath` is null for a branch checked out there, which a pin on a linked worktree would miss. A working agent
 * ({@link agentStatus}) beats a waiting one beats an idle one, then the most recently active.
 */
export function agentOn(repo: RepoGitStats, branch: string | null, sessions: readonly Session[]): GitAgent | null {
  if (repo.state !== 'ok' || branch === null) return null;
  const worktree = repo.branches.find(b => b.name === branch)?.worktreePath ?? null;
  // `?? null`: an older server sends no field.
  const roots = [repo.toplevel, repo.path, repo.mainWorktree ?? null, worktree].filter(r => r !== null);
  let best: Session | null = null;
  let bestOrder = Infinity;
  for (const s of sessions) {
    const order = AGENT_ORDER[agentStatus(s)];
    if (s.gitBranch !== branch || s.projectPath === null || order === undefined) continue;
    const at = s.projectPath;
    if (!roots.some(root => within(at, root))) continue;
    if (best === null || order < bestOrder || (order === bestOrder && s.updatedMs > best.updatedMs)) { best = s; bestOrder = order; }
  }
  if (best === null) return null;
  switch (agentStatus(best)) {
    case 'working': return { kind: 'working', label: 'working', sessionId: best.id };
    case 'question': return { kind: 'waiting', label: 'needs answer', sessionId: best.id };
    default: return { kind: 'idle', label: `idle ${formatAgo(best.updatedMs)}`, sessionId: best.id };
  }
}

/** The spec §5.1 table: a repo's problems, worst first, ties in build order. A non-`ok` repo has one, and it fixes its level to `dead`. */
export function gitProblems(repo: RepoGitStats, sessions: readonly Session[], nowMs: number): GitProblem[] {
  switch (repo.state) {
    case 'missing': return [{ sev: 2, k: 'gone', short: repo.path === null ? 'folder unknown' : 'folder gone', text: gitStateSentence(repo) }];
    case 'not-git': return [{ sev: 1, k: 'notgit', short: 'not a repository', text: gitStateSentence(repo) }];
    case 'error': return [{ sev: 1, k: 'error', short: "couldn't read", text: gitStateSentence(repo) }];
  }
  const r: OkRepo = repo;
  const out: GitProblem[] = [];

  const fetchError = gitShownFetchError(r);
  if (fetchError !== null) {
    const word = fetchTroubleWord(fetchError);
    const what = word.replace(/^fetch /, '');
    out.push({
      sev: 3, k: 'fetch', short: word,
      text: r.fetchedAtMs === null ? `Fetch ${what}, and origin has never been fetched` : `Fetch ${what}, so the origin numbers are ${formatAgo(r.fetchedAtMs)} old`,
    });
  }

  if (r.uncommitted > 0) {
    const n = r.uncommitted;
    const short = `${n} uncommitted`;
    const changes = gitPlural(n, 'uncommitted change');
    out.push(agentOn(r, r.branch, sessions)?.kind === 'working'
      ? { sev: 1, k: 'dirty', calm: true, short, text: `${changes}, and an agent is working on this branch` }
      : { sev: 3, k: 'dirty', short, text: `${changes} on ${r.branch ?? 'the detached HEAD'}` });
  }

  const u = gitUpstreamShown(r);
  if (u !== null) {
    if (u.counts === null) out.push({ sev: 1, k: 'upstream', short: `${u.upstream} gone`, text: `${u.upstream} is gone, so ${r.branch} tracks nothing` });
    else {
      if (u.counts.behind > 0) out.push({ sev: 3, k: 'pull', short: `${u.counts.behind} to pull`, text: `${r.branch} is ${u.counts.behind} behind ${u.upstream}` });
      if (u.counts.ahead > 0) {
        out.push({ sev: 2, k: 'push', short: `${u.counts.ahead} unpushed`, text: `${gitPlural(u.counts.ahead, 'commit')} on ${r.branch} not pushed yet` });
      }
    }
  }

  const d = r.trunkVsOrigin;
  if (d && (d.ahead > 0 || d.behind > 0)) {
    const gap = d.ahead === 0 ? `${d.behind} behind` : d.behind === 0 ? `${d.ahead} ahead` : `${d.ahead} ahead, ${d.behind} behind`;
    out.push({ sev: 2, k: 'trunk', short: `${r.trunk} ${gap}`, text: `Local ${gitTrunkVsOriginText(r)}` });
  }

  if (!r.hasOrigin) out.push({ sev: 1, k: 'remote', short: 'no remote', text: 'No remote, so nothing here is backed up' });
  if (r.branch === null) out.push({ sev: 1, k: 'detached', short: `detached at ${r.detachedSha}`, text: `HEAD detached at ${r.detachedSha}` });

  const stale = gitStaleCount(r, nowMs);
  if (stale.n > 0) out.push({ sev: 1, k: 'stale', short: gitStaleBranchesText(stale), text: `${gitStaleBranchesText(stale)} (${STALE_RULE_TEXT})` });

  // Array.prototype.sort is stable, so equal severities keep the build order above.
  return out.sort((a, b) => b.sev - a.sev);
}

/** The worst severity decides: 3 needs you, 2 is worth a look, a note or nothing is quiet; anything unreadable is dead. */
export function gitLevelOf(repo: RepoGitStats, problems: readonly GitProblem[]): GitLevel {
  if (repo.state !== 'ok') return 'dead';
  const worst = problems.reduce((m, p) => Math.max(m, p.sev), 0);
  return worst >= 3 ? 'needs' : worst === 2 ? 'look' : 'quiet';
}

export interface BranchCount { branch: string; n: number }

/** Commits to push: the trunk's first, then the checked-out branch's, each only when it has some. */
export function pushParts(repo: OkRepo): BranchCount[] {
  return parts(repo, 'ahead');
}

/** Commits to pull, in the same order as `pushParts`. */
export function pullParts(repo: OkRepo): BranchCount[] {
  return parts(repo, 'behind');
}

function parts(repo: OkRepo, side: 'ahead' | 'behind'): BranchCount[] {
  const out: BranchCount[] = [];
  const t = repo.trunkVsOrigin;
  if (repo.trunk !== null && t !== null && t[side] > 0) out.push({ branch: repo.trunk, n: t[side] });
  const u = gitTracked(repo);
  if (repo.branch !== null && u !== null && u.counts !== null && u.counts[side] > 0) out.push({ branch: repo.branch, n: u.counts[side] });
  return out;
}

/**
 * What Sync would do here: the one list both the Sync key (`gitSyncVerbs`) and its menu (`syncPlanText`, `gitQuick.ts`) word, so they cannot disagree about
 * a repo. Built from the same parts as Matrix's Push and Pull cells, so it names only what the payload tells of: the trunk, the checked-out branch and merged
 * local branches. No step does not mean git-sync finds nothing: it also asks about other unpushed branches and about branches left on origin.
 */
export function gitSyncSteps(repo: RepoGitStats, problems: readonly GitProblem[]): GitSyncStep[] {
  if (repo.state !== 'ok') return [];
  const out: GitSyncStep[] = [];
  if (repo.uncommitted > 0) out.push({ k: 'commit', files: repo.uncommitted, ...(problems.some(p => p.k === 'dirty' && p.calm) && { calm: true as const }) });
  const pull = pullParts(repo).map(p => p.branch);
  if (pull.length > 0) out.push({ k: 'pull', branches: pull });
  const push = pushParts(repo).map(p => p.branch);
  if (push.length > 0) out.push({ k: 'push', branches: push });
  if (repo.mergedCount > 0) out.push({ k: 'prune', count: repo.mergedCount });
  return out;
}

/** The steps as the Sync key's verbs, in a fixed order. A calm commit is an agent's own work, so it adds none; the trunk's pull and push are one `update`. */
export function gitSyncVerbs(repo: RepoGitStats, steps: readonly GitSyncStep[]): string[] {
  if (repo.state !== 'ok') return [];
  const out: string[] = [];
  let trunk = false;
  for (const s of steps) {
    if (s.k === 'commit' && !s.calm) out.push('commit');
    if (s.k !== 'pull' && s.k !== 'push') continue;
    if (s.branches.some(b => b !== repo.trunk)) out.push(s.k);
    trunk ||= s.branches.some(b => b === repo.trunk);
  }
  if (trunk) out.push(`update ${repo.trunk}`);
  if (steps.some(s => s.k === 'prune')) out.push('prune');
  return out;
}

/**
 * Which of a repo's action keys lead (`GitKeys`). Retry shows only for a fetch problem. Sync leads only with no fetch to retry first and verbs to offer, in
 * every layout; outside `compact` (Matrix) the repo must also not be quiet, so a row with only merged branches to prune is amber in Matrix alone. `bare` drops
 * the primary styling; `compact` makes Retry primary only on a needs-you row.
 */
export function gitKeyRoles(a: GitAssessed, o: { bare: boolean; compact: boolean }): { retry: boolean; retryPrimary: boolean; syncPrimary: boolean } {
  const retry = a.problems.some(p => p.k === 'fetch');
  const retryPrimary = o.compact ? a.level === 'needs' : !o.bare;
  const syncPrimary = !retry && a.verbs.length > 0 && (o.compact || (!o.bare && a.level !== 'quiet'));
  return { retry, retryPrimary, syncPrimary };
}

export function assessGitRepo(repo: RepoGitStats, sessions: readonly Session[], nowMs: number): GitAssessed {
  const problems = gitProblems(repo, sessions, nowMs);
  const steps = gitSyncSteps(repo, problems);
  return {
    repo, problems, level: gitLevelOf(repo, problems),
    weight: problems.reduce((s, p) => s + p.sev, 0),
    steps, verbs: gitSyncVerbs(repo, steps),
  };
}

/** Level first, then the heavier pile of problems; equal repos keep pin order (the sort is stable). */
export function rankGitRepos(repos: readonly RepoGitStats[], sessions: readonly Session[], nowMs: number): GitAssessed[] {
  return repos.map(r => assessGitRepo(r, sessions, nowMs)).sort((a, b) => GIT_LEVEL_RANK[a.level] - GIT_LEVEL_RANK[b.level] || b.weight - a.weight);
}

/** A problem's text as a full sentence, for a place that reads it aloud. */
export function gitSentence(text: string): string {
  return text.endsWith('.') ? text : text + '.';
}
