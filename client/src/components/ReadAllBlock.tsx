import { useId, type ReactNode } from 'react';

import Chevron from './Chevron';
import { Markdown } from './Markdown';

/**
 * A long text inside a pinned panel: `head` and a "read all" fold on one row, then the text, clipped under a fade until it is opened. The whole box is a
 * control too. The fold's state stays with the panel, which decides what resets it.
 */
export default function ReadAllBlock({ what, head, text, cut = false, open, onToggle, children }: {
  /** What the text is, for the box's label: `plan`, `brief`. */
  what: string;
  head: ReactNode;
  text: string;
  /** The text is not the whole of it, so the fold does not promise that. */
  cut?: boolean;
  open: boolean;
  onToggle: () => void;
  /** Drawn under the box. */
  children?: ReactNode;
}) {
  const boxId = useId();
  return (
    <div className="qp-planblock">
      <div className="qp-planhead">
        {head}
        <button
          type="button"
          className="qp-fold"
          aria-expanded={open}
          aria-controls={boxId}
          onClick={onToggle}
        >
          {open ? 'collapse' : cut ? 'read more' : 'read all'}
          <span className="cv" aria-hidden="true"><Chevron dir={open ? 'up' : 'down'} /></span>
        </button>
      </div>
      {/* A div rather than a <button>: the markdown carries links, and an
          <a> inside a <button> is both invalid and unreachable. The click
          guards let a link, and a drag-select inside an open text, win over
          the fold — collapsing the thing you were mid-sentence in is the one
          way "the whole box is the control" turns hostile. */}
      <div
        id={boxId}
        className={`qp-plan${open ? '' : ' clip'}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={open ? `Collapse the ${what}` : cut ? `Read the ${what}` : `Read the whole ${what}`}
        onClick={e => {
          if ((e.target as HTMLElement).closest('a')) return;
          if (window.getSelection()?.toString()) return;
          onToggle();
        }}
        onKeyDown={e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          // The same link guard the click handler carries, for the same
          // reason: Enter on a focused link inside the text must follow the
          // link, not preventDefault it and fold the box under the reader.
          if ((e.target as HTMLElement).closest('a')) return;
          e.preventDefault();
          onToggle();
        }}
      >
        <div className="cmsg-text">
          <Markdown text={text} />
        </div>
      </div>
      {children}
    </div>
  );
}
