import type { LaunchingSession, Session } from '../../../../shared/types';
import { apiErrorLabel } from '../../lib/apiError';
import { isAgentTool } from '../../lib/agentTool';
import { ctxWarn } from '../../lib/contextWarn';
import { fmtTok, fmtWindow, formatAgo } from '../../lib/format';
import { STATUS_LABEL } from '../../lib/filterSort';
import { modelLabel } from '../../lib/modelLabel';
import { projectName } from '../../lib/projectName';
import { chatTab } from '../../lib/holds';
import { serverNow } from '../../lib/serverClock';
import { stopControl } from '../../lib/stopControl';
import { folderPill, rowPill } from '../../lib/surface';
import { taskProgress } from '../../lib/tasks';
import { AccountTag } from '../AccountTag';
import Chevron from '../Chevron';

/**
 * The pieces every view draws a session out of. State rides on the element
 * itself (`.sdot.working`, `.spill.question`) rather than on an ancestor row,
 * because the same session sits in a card, a table cell, a list row and a tile.
 */

/**
 * Enter or Space on a clickable container does what a click does. The four
 * views that open a session on click give their container `tabIndex={0}` and
 * this handler, so the board is reachable without a pointer.
 */
export function keyActivate(fn: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;   // a button inside handles its own keys
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
  };
}

export function Dot({ status }: { status: Session['status'] | 'launching' | 'failed' }) {
  return <span className={`sdot ${status}`} aria-hidden="true" />;
}

export function StatusPill({ s }: { s: Session }) {
  return <span className={`spill ${s.status}`}>{STATUS_LABEL[s.status]}</span>;
}

/** The session's name (custom title, else project) as the row's lead. */
export function Title({ s }: { s: Session }) {
  return <span className="sname"><AccountTag s={s} />{s.sessionName || s.project}</span>;
}

/**
 * Project pill (only when a custom title leads), branch, model, and the two
 * optional pills — surface and kaizen. Same rule as before: the pills carry no
 * handler of their own, so a click on them does what a click on the row does.
 */
export function Tags({ s, withTitle = true }: { s: Session; withTitle?: boolean }) {
  const surface = rowPill(s);
  return (
    <>
      {withTitle && <Title s={s} />}
      {s.sessionName && <span className="proj-pill">{projectName(s)}</span>}
      {s.gitBranch && <span className="branch" title={s.gitBranch}>{s.gitBranch}</span>}
      <span className="model">{modelLabel(s.model)}</span>
      {surface && <span className={`ag-pill surface ${surface.cls}`} title={surface.title}>{surface.label}</span>}
      {s.kaizenLesson && <span className="ag-pill kaizen" title={s.kaizenLesson}>kaizen</span>}
      <TaskPill s={s} />
    </>
  );
}

/** For the two narrow rows (Triage's queue, Split's list), which leave the surface out: a session that cannot be resumed is worth the width there too. */
export function GonePill({ s }: { s: Session }) {
  const gone = folderPill(s);
  return gone && <span className={`ag-pill surface ${gone.cls}`} title={gone.title}>{gone.label}</span>;
}

/** Checklist progress, rendered last at both pill sites (Tags and ListView, which never uses Tags). No handler, like the other pills. */
export function TaskPill({ s }: { s: Session }) {
  const p = taskProgress(s.tasks);
  if (!p) return null;
  return (
    <span className={`ag-pill tasks${p.allDone ? ' all-done' : ''}`} role="img" aria-label={`${p.done} of ${p.total} tasks done`}>
      {p.done}/{p.total}
      {p.allDone ? ' ✓' : <span className="mini"><i style={{ width: `${p.pct}%` }} /></span>}
    </span>
  );
}

export function Tok({ s }: { s: Session }) {
  return <span className="tok">{fmtTok(s.tokens)} / {fmtWindow(s.contextWindow)}</span>;
}

export function Pct({ s, big = false }: { s: Session; big?: boolean }) {
  const cls = big ? 'metric' : 'pct';
  return <span className={`${cls}${ctxWarn(s) ? ' warn' : ''}`}>{s.contextPct || 0}%</span>;
}

/** The 8px context bar (10px as `track` in the metric tiles and the inspector). */
export function Bar({ s, track = false }: { s: Session; track?: boolean }) {
  const pct = Math.min(100, s.contextPct || 0);
  return (
    <div className={track ? 'track' : 'bar'}>
      <div className={`fill${ctxWarn(s) ? ' warn' : ''}`} style={{ width: pct + '%' }} />
    </div>
  );
}

/** The current tool call, or "no tool activity". */
export function Act({ s }: { s: Session }) {
  if (!s.activity) return <span className="act none">no tool activity</span>;
  return (
    <span className="act">
      <span className={`tool${isAgentTool(s.activity.tool) ? ' task' : ''}`}>{s.activity.tool}</span>
      {s.activity.detail ? ' ' + s.activity.detail : ''}
    </span>
  );
}

/**
 * The tool *name* alone — what a collapsed row can actually hold. The argument
 * is the half a one-line ellipsis always ate ("Bash npm run bui…" says nothing
 * about what is running), so it waits in the open body as {@link ActFull},
 * where there is width to wrap it.
 */
export function ToolChip({ s }: { s: Session }) {
  if (!s.activity) return <span className="act none">no tool activity</span>;
  return (
    <span className="act">
      <span className={`tool${isAgentTool(s.activity.tool) ? ' task' : ''}`}>{s.activity.tool}</span>
    </span>
  );
}

/** The same tool call with its argument, wrapped rather than cut — open body only. */
export function ActFull({ s }: { s: Session }) {
  if (!s.activity) return <div className="act-full none">no tool activity</div>;
  return (
    <div className="act-full">
      <span className={`tool${isAgentTool(s.activity.tool) ? ' task' : ''}`}>{s.activity.tool}</span>
      {s.activity.detail && <span className="arg">{s.activity.detail}</span>}
    </div>
  );
}

/** Why the session stopped, as visible text for the same reason as the `stopping…` badge. */
export function ApiErrBadge({ s }: { s: Session }) {
  if (!s.apiError) return null;
  return <span className="api-err-badge">{apiErrorLabel(s.apiError, serverNow())}</span>;
}

/**
 * Status pill, tool name, (stopping…), API error, ago. The `stopping…` badge is
 * visible text, never a `title` — a tooltip is dead on touch, and the phone is
 * the surface the stop control exists for.
 */
export function ActLine({ s, ago = true }: { s: Session; ago?: boolean }) {
  const ctl = stopControl(s.stopState, false);
  return (
    <div className="act-line">
      <StatusPill s={s} />
      <ToolChip s={s} />
      {ctl.render && ctl.badge && <span className="stop-badge">{ctl.badge}</span>}
      <ApiErrBadge s={s} />
      {ago && <span className="ago">{formatAgo(s.updatedMs)} ago</span>}
    </div>
  );
}

/**
 * The way into a session's chat drawer, and where it names a hold. Stops the
 * click from reaching the card it sits in, so opening the drawer never also
 * toggles the row.
 */
export function ChatButton({ s, onOpenChat, wide = false }: { s: Session; onOpenChat: () => void; wide?: boolean }) {
  const tab = chatTab(s);
  return (
    <button
      type="button"
      className={`cbtn${tab.tone ? ' ' + tab.tone : ''}${wide ? ' wide' : ''}`}
      onClick={e => { e.stopPropagation(); onOpenChat(); }}
      title={tab.title}
      aria-label={tab.title}
    >
      {tab.label} <span className="rc-mark" aria-hidden="true"><Chevron dir="right" /></span>
    </button>
  );
}

/** The state word on a phantom launch, and the line under it. */
export function launchState(entry: LaunchingSession): { word: string; text: string; failed: boolean } {
  const failed = entry.state === 'failed';
  return {
    failed,
    word: failed ? 'failed' : 'starting…',
    text: failed ? (entry.error || 'launch failed') : entry.prompt
  };
}

export function LaunchPill({ entry }: { entry: LaunchingSession }) {
  const { word, failed } = launchState(entry);
  return <span className={`spill ${failed ? 'failed' : 'launching'}`}>{word}</span>;
}
