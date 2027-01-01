import { createContext, useContext, useMemo, type MouseEvent, type ReactNode } from 'react';

import type { SessionOpening } from '../hooks/useSessionOpening';
import { listTree, parseMarkdown, type Block, type Inline, type ListNode } from '../lib/markdown';

/** What a `#local_<uuid>` link can do where sessions can be opened. With none provided it is any other `#` link. */
export const SessionLinks = createContext<{
  /** The transcript id behind the desktop app's id, or null when no record names it. */
  idOf(localId: string): string | null;
  /** Shows that session's chat, at once or when it is there; false when it must not replace what is on screen. */
  open(id: string): boolean;
  /** The one `open` waits for, or has given up on. */
  opening: SessionOpening | null;
} | null>(null);

const OPENING = 'opening…';
const NOTHING_TO_OPEN = 'That session has no conversation to open yet.';

const SESSION_HREF_RE = /^#(local_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** Anchor to a session's chat: the drawer around it shows the chat itself, and where it may not, the browser opens the dashboard's own address for it. */
export function SessionLink({ id, about, children }: {
  id: string;
  /** What the session is about, for a screen reader, where several links read the same. */
  about?: string;
  children: ReactNode;
}) {
  const sessions = useContext(SessionLinks);
  const state = sessions?.opening?.id === id ? sessions.opening.state : null;
  const label = state === 'waiting' ? OPENING : children;
  const onClick = (e: MouseEvent) => {
    // A modified or middle click asks the browser for a tab or a window of its own.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // Refused: the browser follows the address in a new tab, and this chat keeps what it holds.
    if (sessions?.open(id)) e.preventDefault();
  };
  return (
    <>
      <a
        className="md-link" href={`?session=${id}`} target="_blank" rel="noreferrer noopener" onClick={onClick}
        aria-label={about && `${String(label)} — ${about}`}
      >{label}</a>
      {state === 'none' && <> <span className="qp-hint gone" role="status">{NOTHING_TO_OPEN}</span></>}
    </>
  );
}

/** A link; one to another session goes to that session's chat, or stays plain text when nothing knows the session. */
function Link({ href, children }: { href: string; children: ReactNode }) {
  const sessions = useContext(SessionLinks);
  const localId = sessions && SESSION_HREF_RE.exec(href)?.[1];
  if (!localId) return <a className="md-link" href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
  const id = sessions.idOf(localId);
  return id === null ? <span>{children}</span> : <SessionLink id={id}>{children}</SessionLink>;
}

/** Inline spans → elements. Recursive for strong/em/link children. */
function Spans({ spans }: { spans: Inline[] }) {
  return (
    <>
      {spans.map((s, i) => {
        switch (s.t) {
          case 'text': return <span key={i}>{s.v}</span>;
          case 'code': return <code key={i} className="md-code">{s.v}</code>;
          case 'strong': return <strong key={i}><Spans spans={s.kids} /></strong>;
          case 'em': return <em key={i}><Spans spans={s.kids} /></em>;
          case 'link':
            return <Link key={i} href={s.href}><Spans spans={s.kids} /></Link>;
          case 'path':
            return (
              <span key={i} className="md-path" title={s.target}>
                <Spans spans={s.kids} />
              </span>
            );
        }
      })}
    </>
  );
}

/** One list of a list tree, each child list inside its parent item — nesting gives the indent, and `start` keeps the written numbers (#519). */
function ListView({ node }: { node: ListNode }) {
  const items = node.items.map((it, i) => (
    <li key={i}>
      <Spans spans={it.spans} />
      {it.children.map((c, j) => <ListView key={j} node={c} />)}
    </li>
  ));
  return node.ordered
    ? <ol className="md-list" start={node.start ?? undefined}>{items}</ol>
    : <ul className="md-list">{items}</ul>;
}

function BlockView({ b }: { b: Block }) {
  switch (b.t) {
    case 'p':
      return <p className="md-p"><Spans spans={b.spans} /></p>;
    case 'h':
      return <div className={`md-h md-h${Math.min(b.level, 4)}`}><Spans spans={b.spans} /></div>;
    case 'code':
      // Wide code scrolls inside its own box — the drawer never scrolls sideways.
      return <pre className="md-pre"><code>{b.text}</code></pre>;
    case 'hr':
      return <div className="md-hr" />;
    case 'quote':
      return <blockquote className="md-quote"><Spans spans={b.spans} /></blockquote>;
    case 'list':
      return <ListView node={listTree(b.items)} />;
    case 'table':
      return (
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>{b.head.map((c, i) => (
                <th key={i} style={{ textAlign: b.align[i] === 'c' ? 'center' : b.align[i] === 'r' ? 'right' : 'left' }}>
                  <Spans spans={c} />
                </th>
              ))}</tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>{row.map((c, i) => (
                  <td key={i} style={{ textAlign: b.align[i] === 'c' ? 'center' : b.align[i] === 'r' ? 'right' : 'left' }}>
                    <Spans spans={c} />
                  </td>
                ))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** Render a markdown subset (see lib/markdown.ts) as elements — no raw HTML. */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{blocks.map((b, i) => <BlockView key={i} b={b} />)}</div>;
}
