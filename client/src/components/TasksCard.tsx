import { useLayoutEffect, useRef, useState } from 'react';

import { planName, scrollTargetId, taskLine, taskProgress } from '../lib/tasks';
import type { SessionTask } from '../../../shared/types';
import Chevron from './Chevron';

const GLYPH = { done: '✓', todo: '○' } as const;

function kindOf(t: SessionTask): 'done' | 'live' | 'todo' {
  return t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'live' : 'todo';
}

/**
 * One DOM for both widths: on a phone the sidecar is a band and `.folded` hides the list, on desktop the stylesheet shows the list regardless and hides
 * the folded line, so the head row and the folded line each carry `done/total` for exactly one width (docs spec §4.2).
 */
export function TasksCard({ tasks, plan }: { tasks: SessionTask[] | null; plan: string | null }) {
  const p = taskProgress(tasks);
  const [folded, setFolded] = useState(true);
  const listRef = useRef<HTMLOListElement>(null);
  // Set by the reader's first touch of the list: from then on nothing here may move it.
  const taken = useRef(false);
  const targetId = p ? scrollTargetId(p) : null;
  const target = useRef(targetId);
  target.current = targetId;
  const hasTarget = targetId !== null;

  // Centres on open, then again whenever the box or the font settles: the cards beside this one answer their own requests and take their height from the
  // list, so one write on open is measured against a box that is about to shrink. A new live task is no reason to scroll, hence `hasTarget`, not the id.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!hasTarget || !list) return;
    const centre = () => {
      // A display:none list has no geometry and ignores scrollTop, so a folded phone waits for the unfold.
      if (taken.current || list.clientHeight === 0) return;
      const li = Array.from(list.children).find(c => (c as HTMLElement).dataset.taskId === target.current) as HTMLElement | undefined;
      // scrollTop, not scrollIntoView: that one scrolls every ancestor, and here it would drag the drawer and the page.
      if (li) list.scrollTop = li.offsetTop - (list.clientHeight - li.offsetHeight) / 2;
    };
    centre();
    const ro = new ResizeObserver(centre);
    ro.observe(list);
    // A font swap changes row heights without resizing the list's own box.
    document.fonts?.addEventListener('loadingdone', centre);
    return () => {
      ro.disconnect();
      document.fonts?.removeEventListener('loadingdone', centre);
    };
  }, [hasTarget, folded]);

  // Input, not `scroll`: our own writes, clamping and scroll anchoring all fire that one too.
  const take = () => { taken.current = true; };

  if (!p) return null;
  const line = taskLine(p);
  const status = p.allDone ? '✓ All tasks done' : p.done === 0 && p.live.length === 0 ? 'Not started' : null;

  return (
    <div className={`kv tasks-kv${folded ? ' folded' : ''}`}>
      <div className="k">
        <span title={plan ?? undefined}>{plan === null ? 'Tasks' : `Plan · ${planName(plan)}`}</span>
        <span>{p.done} / {p.total}</span>
      </div>
      <button type="button" className="task-fold" aria-expanded={!folded} onClick={() => setFolded(f => !f)}>
        <span className="tf-k">{plan === null ? 'Tasks' : 'Plan'}</span>
        <span className="tf-n">{p.done}/{p.total}</span>
        <span className={`tf-line ${line.kind}`}>{line.text}</span>
        <span className="tf-cue"><Chevron dir={folded ? 'down' : 'up'} /> list</span>
      </button>
      <div className="track">
        <div className={`fill${p.allDone ? ' done' : ''}`} style={{ width: `${p.pct}%` }} />
      </div>
      {status && <div className={`task-status${p.allDone ? '' : ' idle'}`}>{status}</div>}
      <ol className="task-list" ref={listRef} onWheel={take} onTouchMove={take} onPointerDown={take} onKeyDown={take}>
        {(tasks ?? []).map(t => {
          const kind = kindOf(t);
          return (
            <li key={t.id} className={kind} data-task-id={t.id} aria-current={kind === 'live' ? 'step' : undefined}>
              <span className="g" aria-hidden="true">{kind === 'live' ? <span className="task-dot" /> : GLYPH[kind]}</span>
              <span className="tsub">{t.subject}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
