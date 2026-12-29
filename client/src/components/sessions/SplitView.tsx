import type { LaunchingSession, Session } from '../../../../shared/types';
import { formatAgo } from '../../lib/format';
import { projectName } from '../../lib/projectName';
import { AccountTag } from '../AccountTag';
import { ContinueRow } from '../ContinueOn';
import { ActLine, Bar, ChatButton, Dot, GonePill, LaunchPill, Pct, StatusPill, Tags, Tok, ToolChip, keyActivate, launchState } from './atoms';
import { Expanded } from './Expanded';
import { SpentKv } from './Spent';

/**
 * A compact list and one inspector. Selection is the list's, not the shared
 * expanded set: exactly one session is open here, and it is whichever row
 * was clicked last — or the first row, so the inspector is never blank while
 * there is something to show.
 */
export function SplitView({ sessions, launching, selectedId, onSelect, onOpenChat, spawnAvailable }: {
  sessions: Session[];
  launching: LaunchingSession[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onOpenChat: (id: string) => void;
  spawnAvailable?: boolean;
}) {
  const selected = sessions.find(s => s.id === selectedId) ?? sessions[0] ?? null;
  return (
    <div className="split">
      <div className="s-card list">
        <div className="list-h">
          <span className="ct">Sessions</span>
          <span className="proj-pill">{sessions.length + launching.length}</span>
        </div>
        {launching.map(p => <LaunchRow key={p.sessionId} entry={p} />)}
        {sessions.map(s => (
          <div
            key={s.id}
            className={`lrow ${s.status}${selected?.id === s.id ? ' selected' : ''}`}
            onClick={() => onSelect(s.id)}
            onKeyDown={keyActivate(() => onSelect(s.id))}
            tabIndex={0}
            role="button"
            aria-pressed={selected?.id === s.id}
          >
            <Dot status={s.status} />
            <span className="nm">
              <span className="t"><AccountTag s={s} />{s.sessionName || s.project}</span>
              {s.sessionName && <span className="proj-pill">{projectName(s)}</span>}
              <GonePill s={s} />
            </span>
            <Pct s={s} />
            <ActLine s={s} />
            <Bar s={s} />
          </div>
        ))}
      </div>
      {selected ? (
        // Keyed by id: a new selection remounts the inspector, so an armed "Really stop?" or a stop error never carries over to the next session.
        <Inspector key={selected.id} s={selected} onOpenChat={onOpenChat} spawnAvailable={spawnAvailable} />
      ) : (
        <div className="s-card inspect"><div className="cs">Pick a session on the left.</div></div>
      )}
    </div>
  );
}

function Inspector({ s, onOpenChat, spawnAvailable }: { s: Session; onOpenChat: (id: string) => void; spawnAvailable?: boolean }) {
  return (
    <div className="s-card inspect">
      <div className="ins-head">
        <div className="who2">
          <div className="ct"><AccountTag s={s} />{s.sessionName || s.project}</div>
          <div className="ins-meta"><Dot status={s.status} /><StatusPill s={s} /><Tags s={s} withTitle={false} /></div>
        </div>
        <ChatButton s={s} onOpenChat={() => onOpenChat(s.id)} />
      </div>
      <ContinueRow s={s} spawnAvailable={spawnAvailable} onOpenChat={onOpenChat} />
      <div className="ins-ctx">
        <div className="kv">
          <div className="k">Context</div>
          <div className="v"><Pct s={s} big /><span className="u"><Tok s={s} /></span></div>
          <Bar s={s} track />
        </div>
        <SpentKv id={s.id} />
        <div className="kv">
          <div className="k">Now · {formatAgo(s.updatedMs)} ago</div>
          <div className="now"><ToolChip s={s} /></div>
          {s.version && <div className="cap">Claude Code {s.version}</div>}
        </div>
      </div>
      <Expanded s={s} />
    </div>
  );
}

function LaunchRow({ entry }: { entry: LaunchingSession }) {
  const { text, failed } = launchState(entry);
  return (
    <div className={`lrow launching${failed ? ' failed' : ''}`}>
      <Dot status={failed ? 'failed' : 'launching'} />
      <span className="nm"><span className="t">{entry.projectName}</span><LaunchPill entry={entry} /></span>
      <span />
      <span className="prompt" title={text}>{text}</span>
    </div>
  );
}
