import { useRef, useState } from 'react';

import type { GitBranch, RepoGitStats, Session } from '../../../../shared/types';
import { formatAgo } from '../../lib/format';
import { fetchKeyStateOf } from '../../lib/gitClock';
import { gitBarWidth } from '../../lib/gitBar';
import { gitBranchChipText, gitBranchCounts } from '../../lib/gitStatsText';
import type { GitQuickControl } from '../../hooks/useGitQuick';
import type { GitSyncControl } from '../../hooks/useGitSync';
import { quickMenu, quickSyncState } from '../../lib/gitQuick';
import { GIT_LEVEL_DOT, agentOn, gitKeyRoles, isOkAssessed, isStaleBranch, type GitAgent, type GitAssessed, type GitLevel, type OkAssessed } from '../../lib/gitLevels';
import { canSync, syncKeyDisabled, syncKeyLabel, syncOffText, type OkRepo } from '../../lib/gitSync';
import type { GitLayoutProps } from './gitLayoutProps';
import { GitQuickMenu, type GitQuickMenuItem } from './GitQuickMenu';

/**
 * The pieces the four Git layouts (Inbox, Matrix, Inspector, Branches) share: the level dot, agent chip, divergence figures and bar, the branch label and row,
 * and the action keys. The layouts differ only in how they arrange these.
 */

export type { OkRepo };

export function GitBranchChip({ repo }: { repo: OkRepo }) {
  return <span className="git-chip branch">{gitBranchChipText(repo)}</span>;
}

export function GitWorktreeBadge({ b }: { b: GitBranch }) {
  return b.worktreePath === null ? null : <span className="git-chip wt">worktree</span>;
}

/** Two arrows chasing, not the band's ↻: that one re-reads the stats, this one spends a session. Turns while a sync runs (`.git-sync.on`). */
export function GitSyncGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 0 1-9.4 3.9M2.5 8a5.5 5.5 0 0 1 9.4-3.9" />
      <path d="M12 1.5v3h-3M4 14.5v-3h3" />
    </svg>
  );
}

/**
 * The repo's Sync button (spec §9): a raised key, square where the fact chips are round, so the two never read alike. Nothing while the host cannot spawn
 * or git-sync would refuse the repo. Idle it launches; running it opens the chat; launching, unseen or mid-POST it is disabled. Its click never bubbles, so
 * a clickable row it sits in does not toggle. Given `quick`, it is the left half of a split key whose caret opens Pull · Push · Sync with Claude (quick
 * pull/push spec §The UI); the split draws even where the host cannot spawn or Sync is off for the repo (`syncOffText`), since Pull and Push need no
 * session and the menu says why; a plain key has no place for the reason, so it does not draw. Nor has it a quick control to read, so its caller passes
 * `blocked` while a quick op runs on the repo; the split works that out itself and ignores it.
 */
export function GitSyncButton({ a, sync, verbs, primary, label, quick, blocked }: {
  a: GitAssessed;
  sync: GitSyncControl;
  verbs?: readonly string[];
  primary?: boolean;
  label?: string;
  quick?: GitQuickControl;
  blocked?: boolean;
}) {
  if (!isOkAssessed(a) || !canSync(a.repo)) return null;
  const { repo } = a;
  if (quick) return <GitSyncSplit a={a} sync={sync} verbs={verbs} primary={primary} label={label} quick={quick} />;
  if (!sync.available || syncOffText(repo) !== null) return null;
  return <GitSyncKey repo={repo} sync={sync} verbs={verbs} primary={primary} label={label} blocked={blocked} />;
}

function GitSyncKey({ repo, sync, verbs, primary, label, blocked = false }: {
  repo: OkRepo;
  sync: GitSyncControl;
  verbs?: readonly string[];
  primary?: boolean;
  label?: string;
  /** Disabled for a reason the sync phase does not carry: a quick op running on this repo or, in the split, no spawn here or Sync off for the repo. */
  blocked?: boolean;
}) {
  const phase = sync.phaseFor(repo);
  const running = phase?.kind === 'running' ? phase : null;
  return (
    <button
      type="button"
      className={`git-sync${running ? ' on' : primary ? ' primary' : ''}`}
      disabled={syncKeyDisabled(phase, { pending: sync.pending, blocked })}
      aria-label={running ? `Open the git-sync chat for ${repo.name}` : `Sync ${repo.name}`}
      onClick={e => {
        e.stopPropagation();
        if (running) sync.openChat(running.session.id);
        else sync.start(repo);
      }}
    >
      <GitSyncGlyph />
      {syncKeyLabel(phase, sync.starting === repo.toplevel, { verbs, label })}
    </button>
  );
}

function GitSyncSplit({ a, sync, verbs, primary, label, quick }: {
  a: OkAssessed;
  sync: GitSyncControl;
  verbs?: readonly string[];
  primary?: boolean;
  label?: string;
  quick: GitQuickControl;
}) {
  const { repo } = a;
  const [open, setOpen] = useState(false);
  const caret = useRef<HTMLButtonElement | null>(null);
  const op = quick.runningFor(repo);
  const syncState = quickSyncState(sync.phaseFor(repo), sync.starting === repo.toplevel);
  const menu = quickMenu(a, {
    writeAccess: sync.writeAccess, tokenRequired: sync.tokenRequired, tokenStored: quick.tokenStored, syncAvailable: sync.available, syncState,
    quickRunning: op !== null, syncPending: sync.pending,
  });
  const phase = sync.phaseFor(repo);
  const items: GitQuickMenuItem[] = [
    { key: 'pull', label: 'Pull', ...menu.pull, run: () => quick.run(repo, 'pull') },
    { key: 'push', label: 'Push', ...menu.push, run: () => quick.run(repo, 'push') },
    {
      key: 'sync', label: 'Sync with Claude', ...menu.sync,
      run: () => (phase?.kind === 'running' ? sync.openChat(phase.session.id) : sync.start(repo)),
    },
  ];
  const off = syncOffText(repo) !== null;
  const lead = primary && !off;
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) caret.current?.focus();
  };
  return (
    <span className="git-split">
      <GitSyncKey repo={repo} sync={sync} verbs={verbs} primary={lead} label={label} blocked={!sync.available || off || op !== null} />
      <button
        ref={caret}
        type="button"
        className={`git-split-caret${op !== null ? ' on' : syncState === 'running' ? ' on' : lead ? ' primary' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={op !== null}
        aria-label={op === null ? `More sync options for ${repo.name}` : `${op === 'pull' ? 'Pulling' : 'Pushing'} ${repo.name}`}
        onClick={e => {
          e.stopPropagation();
          if (op === null) setOpen(o => !o);
        }}
      >
        {op !== null ? <GitSyncGlyph /> : <GitCaretGlyph />}
      </button>
      {open && op === null && <GitQuickMenu anchor={caret} items={items} label={`Sync options for ${repo.name}`} onClose={close} />}
    </span>
  );
}

function GitCaretGlyph() {
  return (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2 3.5l3 3 3-3" />
    </svg>
  );
}

/* The parts of Inbox | Matrix | Inspector | Branches (management-redesign spec §4.2). */

export function GitLevelDot({ level }: { level: GitLevel }) {
  return <span className={`git-dot ${GIT_LEVEL_DOT[level]}`} aria-hidden="true" />;
}

export function GitAgentChip({ agent }: { agent: GitAgent | null }) {
  return agent ? <span className={`git-sess ${agent.kind}`}>{agent.label}</span> : null;
}

/** Behind then ahead as words-free arrows; a zero is muted so the eye lands on the side that has something. */
export function GitDv({ ahead, behind }: { ahead: number; behind: number }) {
  return (
    <span className="git-dv" aria-label={`${behind} behind, ${ahead} ahead`}>
      <span className={behind ? 'b' : 'z'}>↓{behind}</span>
      <span className={ahead ? 'a' : 'z'}>↑{ahead}</span>
    </span>
  );
}

/** Each half is `GIT_BAR_HALF_PX` wide, the same as `.git-dvbar`'s side columns. */
export function GitDvBar({ ahead, behind, max }: { ahead: number; behind: number; max: number }) {
  return (
    <span className="git-dvbar" aria-hidden="true">
      <i className="bb" style={{ width: gitBarWidth(behind, max) }} />
      <i className="bc" />
      <i className="ba" style={{ width: gitBarWidth(ahead, max) }} />
    </span>
  );
}

export function GitBranchDv({ b }: { b: GitBranch }) {
  const c = gitBranchCounts(b);
  return c ? <GitDv ahead={c.ahead} behind={c.behind} /> : <span className="git-dv"><span className="z">—</span></span>;
}

/** The count-less case keeps the element so the grid column and the phone rule that hides the bar still apply. */
export function GitBranchDvBar({ b, max }: { b: GitBranch; max: number }) {
  const c = gitBranchCounts(b);
  return c ? <GitDvBar ahead={c.ahead} behind={c.behind} max={max} /> : <span className="git-dvbar" aria-hidden="true" />;
}

export function GitBranchLabel({ repo, b, sessions }: { repo: RepoGitStats; b: GitBranch; sessions: readonly Session[] }) {
  return (
    <span className="git-bname">
      <span className="git-bname-t">{b.name}</span>
      <GitWorktreeBadge b={b} />
      <GitAgentChip agent={agentOn(repo, b.name, sessions)} />
    </span>
  );
}

/**
 * The action keys of a repo, shared by every layout. `bare` drops the primary styling and the verb list (a row that already carries its own call to action),
 * `compact` (Matrix) shortens Retry and lets Sync take the primary whenever the row has `work`: any Working tree / Push / Pull / Prune cell set, so a repo
 * whose only chore is pruning merged branches still lights the key. A dead repo gets Unpin and nothing else. Retry runs Fetch all: no route fetches one repo.
 */
export function GitKeys({ a, ctx, bare = false, compact = false, work = false }: {
  a: GitAssessed; ctx: GitLayoutProps; bare?: boolean; compact?: boolean; work?: boolean;
}) {
  if (a.level === 'dead') {
    return (
      <button
        type="button"
        className={`git-key${bare ? '' : ' primary'}`}
        disabled={ctx.unpin.busy !== null}
        onClick={e => {
          e.stopPropagation();
          ctx.unpin.run(a.repo.dirName);
        }}
      >
        {ctx.unpin.busy === a.repo.dirName ? 'Unpinning…' : 'Unpin'}
      </button>
    );
  }
  const { retry, retryPrimary, syncPrimary } = gitKeyRoles(a, { bare, compact, work });
  return (
    <>
      {retry && (
        <button
          type="button"
          className={`git-key${retryPrimary ? ' primary' : ''}`}
          disabled={fetchKeyStateOf(ctx.fetchCtl, ctx.sync.tokenRequired, ctx.sync.writeAccess, ctx.clock).disabled}
          onClick={e => {
            e.stopPropagation();
            ctx.fetchCtl.start();
          }}
        >
          {compact ? 'Retry' : 'Retry fetch'}
        </button>
      )}
      <GitSyncButton a={a} sync={ctx.sync} verbs={bare || compact ? [] : a.verbs} primary={syncPrimary} quick={ctx.quick} />
    </>
  );
}

// The shared upstream rule, re-exported for Inspector.
export { gitTracked } from '../../../../shared/gitUpstream';

export function GitInBranchRow({ repo, b, max, nowMs, sessions }: { repo: OkRepo; b: GitBranch; max: number; nowMs: number; sessions: readonly Session[] }) {
  return (
    <div className={`git-in-br${isStaleBranch(b, nowMs) ? ' stale' : ''}`}>
      <GitBranchLabel repo={repo} b={b} sessions={sessions} />
      <GitBranchDvBar b={b} max={max} />
      <GitBranchDv b={b} />
      <span className="git-age">{formatAgo(b.lastCommitMs)}</span>
    </div>
  );
}
