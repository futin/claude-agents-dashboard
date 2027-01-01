import { useState } from 'react';

import Chevron from './Chevron';
import { SessionLink } from './Markdown';
import { PanelHead } from './PanelChrome';
import ReadAllBlock from './ReadAllBlock';
import TokenPrompt from './TokenPrompt';
import { useNarrow } from '../hooks/useNarrow';
import type { TaskProposalsState } from '../hooks/useTaskProposals';
import { HIDE_TOOLTIP, currentTask, folderParts } from '../lib/taskProposals';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';
import type { TaskProposal } from '../../../shared/types';

const BADGE = 'suggested task';

/** A started task: what became of it, and the way there once its session is known. */
function StartedRow({ task }: { task: TaskProposal }) {
  return (
    <div className="qpanel task min">
      <span className="qp-badge">{task.startedIn === 'app' ? 'started in the app' : 'started'}</span>
      <span className="qp-hint one">{task.title}</span>
      {task.sessionId && <SessionLink id={task.sessionId}>open chat</SessionLink>}
    </div>
  );
}

/** An open task on one line. The title opens it; `caret` marks the one the minimise button folded, as on the other panels. */
function TaskRow({ task, busy, caret, onOpen, onStart }: {
  task: TaskProposal;
  busy: 'start' | 'hide' | undefined;
  caret: boolean;
  onOpen: () => void;
  onStart: () => void;
}) {
  return (
    <div className="qpanel task min">
      <span className="qp-badge">{BADGE}</span>
      <button type="button" className="qp-minrow" aria-expanded={false} aria-label={`Expand this panel — ${task.title}`} onClick={onOpen}>
        <span className="qp-hint one">{task.title}</span>
        {caret && <span className="qp-min" aria-hidden="true"><Chevron dir="up" /></span>}
      </button>
      {!task.blocked && (
        <button type="button" className="qp-send sm" disabled={!!busy} aria-label={`Start session — ${task.title}`} onClick={onStart}>
          {busy === 'start' ? 'starting…' : 'start'}
        </button>
      )}
    </div>
  );
}

/**
 * The tasks a session proposed for sessions of their own, oldest at the top. One open task shows in full; every other one, and each started one, is a line.
 *
 * Unlike the wait panels, a new proposal does not open this one again after it was folded, nor take the place of a task the user opened: nothing waits on
 * an answer here, and what is being read must not change under the reader.
 */
export default function TaskPanel({ state, crowded, onDoHere, composerBusy = false }: {
  state: TaskProposalsState;
  /** A question, a plan or a reply window is showing: on a phone this panel then starts folded. */
  crowded: boolean;
  /** Puts the task in the reply composer; null while none is on screen. */
  onDoHere: ((title: string) => void) | null;
  /** The composer is sending, so its text must stay as it is. */
  composerBusy?: boolean;
}) {
  const { proposals, busy, refused, needsToken, readOnly, start, hide, setToken } = state;
  const narrow = useNarrow();
  /** The task the user opened; without one the newest is open. */
  const [picked, setPicked] = useState<string | null>(null);
  /** The user's own fold; null until there is one. */
  const [folded, setFolded] = useState<boolean | null>(null);
  const [unfolded, setUnfolded] = useState<string | null>(null);

  const isFolded = folded ?? (narrow && crowded);
  const current = currentTask(proposals, picked);

  const open = (taskId: string) => {
    setPicked(taskId);
    setFolded(false);
  };
  // A refusal is only drawn on the open task, so that one opens. A start that worked keeps the place too: if the launch fails later, its reason shows.
  const run = async (write: Promise<boolean>, taskId: string) => {
    if (await write) setPicked(cur => cur ?? taskId);
    else open(taskId);
  };

  const panel = (task: TaskProposal) => {
    const writing = busy.get(task.taskId);
    const where = folderParts(task);
    const problem = refused[task.taskId] ?? task.startError;
    const title = <span className="qp-qtext">{task.title}</span>;
    return (
      <div className="qpanel task" key={task.taskId}>
        <PanelHead badge={BADGE} hint="runs as its own session" onMinimise={() => setFolded(true)} locked={!!writing} />

        {task.brief ? (
          <ReadAllBlock
            what="brief"
            head={title}
            text={task.brief}
            open={unfolded === task.taskId}
            onToggle={() => {
              open(task.taskId);
              setUnfolded(cur => (cur === task.taskId ? null : task.taskId));
            }}
          />
        ) : title}

        {where && <div className="qp-hint">{where.lead}<b>{where.project}</b>{where.tail}</div>}
        {task.baseNote && <div className="qp-hint">{task.baseNote}</div>}

        {task.blocked && <div className="qp-token"><span className="qp-note qp-refused">{task.blocked}</span></div>}
        {problem && <div className="qp-token"><span className="qp-note qp-refused">{problem}</span></div>}
        {readOnly && <div className="qp-token"><span className="qp-note">{READ_ONLY_TEXT}</span></div>}
        {needsToken && <TokenPrompt onSave={setToken} />}

        <div className="qp-actions">
          {!task.blocked && (
            <button type="button" className="qp-send" disabled={!!writing} onClick={() => void run(start(task.taskId), task.taskId)}>
              {writing === 'start' ? 'starting…' : 'start session'}
            </button>
          )}
          {onDoHere && (
            <button type="button" className="qp-term" disabled={!!writing || composerBusy} onClick={() => onDoHere(task.title)}>do it here</button>
          )}
          <button type="button" className="qp-term" title={HIDE_TOOLTIP} disabled={!!writing} onClick={() => void run(hide(task.taskId), task.taskId)}>hide</button>
        </div>
      </div>
    );
  };

  return (
    <>
      {[...proposals].reverse().map(task => {
        if (task.state === 'started') return <StartedRow key={task.taskId} task={task} />;
        if (task === current && !isFolded) return panel(task);
        return (
          <TaskRow
            key={task.taskId} task={task} busy={busy.get(task.taskId)} caret={task === current}
            onOpen={() => open(task.taskId)} onStart={() => void run(start(task.taskId), task.taskId)}
          />
        );
      })}
    </>
  );
}
