import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from 'react';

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

const STARTING = 'starting…';
const startedText = (task: TaskProposal): string => (task.startedIn === 'app' ? 'started in the app' : 'started');

/** What each task's element takes so that the panel can keep the keyboard's place on it: see `focusOn`. */
type Place = { ref: (el: HTMLElement | null) => void; tabIndex: -1; onBlur: (e: FocusEvent<HTMLElement>) => void };

/** A started task: what became of it, and the way there once its session is known. */
function StartedRow({ task, place }: { task: TaskProposal; place: Place }) {
  return (
    <div className="qpanel task min" {...place}>
      <span className="qp-badge">{startedText(task)}</span>
      <span className="qp-hint one">{task.title}</span>
      {task.sessionId && <SessionLink id={task.sessionId} about={task.title}>open chat</SessionLink>}
    </div>
  );
}

/** An open task on one line. The title opens it; `caret` marks the one the minimise button folded, as on the other panels. */
function TaskRow({ task, place, problem, busy, caret, onOpen, onStart }: {
  task: TaskProposal;
  place: Place;
  /** Why the last start or hide failed. */
  problem: string | null;
  busy: 'start' | 'hide' | undefined;
  caret: boolean;
  onOpen: () => void;
  onStart: () => void;
}) {
  return (
    <div className="qpanel task min" {...place}>
      <span className="qp-badge">{BADGE}</span>
      <button type="button" className="qp-minrow" aria-expanded={false} aria-label={`Expand this panel — ${task.title}`} onClick={onOpen}>
        <span className="qp-hint one">{task.title}</span>
        {caret && <span className="qp-min" aria-hidden="true"><Chevron dir="up" /></span>}
      </button>
      {!task.blocked && (
        <button
          type="button" className="qp-send sm" disabled={!!busy}
          aria-label={`${busy === 'start' ? STARTING : 'Start session'} — ${task.title}`} onClick={onStart}
        >
          {busy === 'start' ? STARTING : 'start'}
        </button>
      )}
      {problem && <span className="qp-note qp-refused">{problem}</span>}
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
  const problemOf = (task: TaskProposal): string | null => refused[task.taskId] ?? task.startError;

  /** The task the user opened and has on screen. Read when a write ends, which can be long after the press. */
  const reading = useRef<string | null>(null);
  reading.current = !isFolded && current && current.taskId === picked ? picked : null;

  const places = useRef(new Map<string, HTMLElement>());
  /** The task whose control was pressed with the focus on it, as long as the focus stays there. */
  const focusOn = useRef<string | null>(null);
  const place = (taskId: string): Place => ({
    ref: el => { if (el) places.current.set(taskId, el); else places.current.delete(taskId); },
    tabIndex: -1,
    // A control that was taken away or switched off did not lose the focus by the user's doing.
    onBlur: e => {
      if (e.target.isConnected && !(e.target as HTMLElement & { disabled?: boolean }).disabled && !e.currentTarget.contains(e.relatedTarget)) focusOn.current = null;
    }
  });
  const follow = (taskId: string) => {
    if (places.current.get(taskId)?.contains(document.activeElement)) focusOn.current = taskId;
  };
  // Opening, folding and starting each replace the pressed control, and the focus would fall back to the page.
  useLayoutEffect(() => {
    const taskId = focusOn.current;
    if (taskId === null) return;
    const el = places.current.get(taskId);
    const at = document.activeElement as HTMLElement & { disabled?: boolean } | null;
    const held = !!el && !!at && at !== el && el.contains(at) && !at.disabled;
    const elsewhere = !!at && at !== document.body && !at.disabled && !el?.contains(at);
    if (!el || elsewhere) focusOn.current = null;
    // While a write is out the task's own element holds the focus, since its buttons are off.
    else if (!held) (busy.has(taskId) ? el : el.querySelector<HTMLElement>('button:not(:disabled), a[href]') ?? el).focus();
  });

  // One region for the whole panel, there before its text is: a line that arrives with its own `role` is often not read out.
  const [said, setSaid] = useState('');
  const states = useRef(new Map<string, string | null>());
  useEffect(() => {
    const now = new Map(proposals.map(task => [
      task.taskId, busy.get(task.taskId) === 'start' ? STARTING : task.state === 'started' ? startedText(task) : refused[task.taskId] ?? task.startError
    ]));
    for (const task of proposals) {
      const text = now.get(task.taskId);
      if (text && states.current.has(task.taskId) && states.current.get(task.taskId) !== text) setSaid(`${text} — ${task.title}`);
    }
    states.current = now;
  }, [proposals, busy, refused]);

  const open = (taskId: string) => {
    follow(taskId);
    setPicked(taskId);
    setFolded(false);
  };
  // A start that worked keeps the place: if the launch fails later, its reason shows. A refusal opens its task, unless the user has another one open: that
  // one must not change under the reader, and the refused task's line says why.
  const run = async (taskId: string, write: (taskId: string) => Promise<boolean>) => {
    follow(taskId);
    if (await write(taskId)) setPicked(cur => cur ?? taskId);
    else if (reading.current === null) open(taskId);
  };

  const panel = (task: TaskProposal) => {
    const writing = busy.get(task.taskId);
    const where = folderParts(task);
    const problem = problemOf(task);
    const title = <span className="qp-qtext">{task.title}</span>;
    return (
      <div className="qpanel task" key={task.taskId} {...place(task.taskId)}>
        <PanelHead
          badge={BADGE} hint="runs as its own session" locked={!!writing}
          onMinimise={() => { follow(task.taskId); setFolded(true); }}
        />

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
            <button type="button" className="qp-send" disabled={!!writing} onClick={() => void run(task.taskId, start)}>
              {writing === 'start' ? STARTING : 'start session'}
            </button>
          )}
          {onDoHere && (
            <button type="button" className="qp-term" disabled={!!writing || composerBusy} onClick={() => onDoHere(task.title)}>do it here</button>
          )}
          <button type="button" className="qp-term" title={HIDE_TOOLTIP} disabled={!!writing} onClick={() => void run(task.taskId, hide)}>hide</button>
        </div>
      </div>
    );
  };

  if (proposals.length === 0) return null;
  return (
    <>
      <div className="qp-live" role="status">{said}</div>
      {[...proposals].reverse().map(task => {
        if (task.state === 'started') return <StartedRow key={task.taskId} task={task} place={place(task.taskId)} />;
        if (task === current && !isFolded) return panel(task);
        return (
          <TaskRow
            key={task.taskId} task={task} place={place(task.taskId)} problem={problemOf(task)} busy={busy.get(task.taskId)} caret={task === current}
            onOpen={() => open(task.taskId)} onStart={() => void run(task.taskId, start)}
          />
        );
      })}
    </>
  );
}
