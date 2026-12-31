/**
 * PanelChrome.tsx — the head row every pinned panel shares, and the one-line stub
 * it collapses to.
 *
 * Split out of the four panels (question / plan / message / resume) so the caret sits in
 * the same corner in each: the reader learns "top-right shrinks this" once.
 *
 * The state itself stays in each panel, reset whenever its pending id changes
 * (the resume panel has none: it unmounts while the session works) — so a NEW ask
 * always arrives expanded. Minimising is a decision about the ask
 * in front of you, never a standing preference; a collapsed panel that outlived
 * its question would be a wait you can miss. No heuristic collapses one by
 * itself, for the same reason.
 */

import type { ReactNode } from 'react';
import Chevron from './Chevron';

export function PanelHead({ badge, hint, onMinimise, locked = false }: {
  badge: string;
  /** Right of the badge — the same short line the panel showed before. */
  hint: ReactNode;
  onMinimise: () => void;
  /** Holds the panel open while a request is out whose refusal only the expanded panel can show. */
  locked?: boolean;
}) {
  return (
    <div className="qp-head">
      <span className="qp-badge">{badge}</span>
      <span className="qp-hint">{hint}</span>
      <span className="spacer" />
      <button
        type="button"
        className="qp-min"
        aria-expanded={true}
        aria-label="Minimise this panel"
        title="Minimise — read the chat, then expand to answer"
        disabled={locked}
        onClick={onMinimise}
      >
        <Chevron />
      </button>
    </div>
  );
}

/**
 * The collapsed panel: badge, `collapsedSummary()` text, caret. The whole row is
 * the expand button, since on a phone a caret-sized target is a miss waiting to
 * happen.
 *
 * `tone` is the panel's own modifier (`plan` / `msg` / `resume`), so a stub
 * keeps the badge colour its expanded form had — the badge is how you tell
 * which kind of wait you collapsed.
 */
export function MinimisedPanel({ badge, summary, tone, onExpand }: {
  badge: string;
  summary: string;
  tone?: string;
  onExpand: () => void;
}) {
  return (
    <div className={`qpanel min${tone ? ' ' + tone : ''}`}>
      <span className="qp-badge">{badge}</span>
      <button
        type="button"
        className="qp-minrow"
        aria-expanded={false}
        aria-label={`Expand this panel — ${summary}`}
        onClick={onExpand}
      >
        <span className="qp-hint">{summary}</span>
        <span className="spacer" />
        <span className="qp-min" aria-hidden="true"><Chevron dir="up" /></span>
      </button>
    </div>
  );
}
