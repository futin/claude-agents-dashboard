import type { LaunchingSession, Session } from '../../../../shared/types';
import { fmtTok, fmtWindow } from '../../lib/format';
import { AccountTag } from '../AccountTag';
import { ContinueRow } from '../ContinueOn';
import { ActLine, Bar, ChatButton, Dot, LaunchPill, Pct, Tags, keyActivate, launchState } from './atoms';
import { Expanded } from './Expanded';
import { SpentSide } from './Spent';
import type { ViewProps } from './views';

/**
 * Every session a metric card, the context percentage as its figure (DESIGN.md
 * §7). The open tile spans two columns; a phantom launch is a dashed
 * drop-target tile (§5), since it is a session that does not exist yet.
 */
export function TilesView({ sessions, launching, expanded, onToggle, onOpenChat, spawnAvailable }: ViewProps) {
  return (
    <div className="tiles">
      {launching.map(p => <LaunchTile key={p.sessionId} entry={p} />)}
      {sessions.map(s => (
        <Tile key={s.id} s={s} open={expanded.has(s.id)} onToggle={() => onToggle(s.id)} onOpenChat={onOpenChat} spawnAvailable={spawnAvailable} />
      ))}
    </div>
  );
}

function Tile({ s, open, onToggle, onOpenChat, spawnAvailable }: {
  s: Session; open: boolean; onToggle: () => void; onOpenChat: (id: string) => void; spawnAvailable?: boolean;
}) {
  return (
    <div className={`s-card sm tile ${s.status}${open ? ' selected' : ''}`} onClick={onToggle} onKeyDown={keyActivate(onToggle)} tabIndex={0} role="button" aria-expanded={open}>
      <div className="tile-h">
        <Dot status={s.status} />
        <span className="nm"><AccountTag s={s} />{s.sessionName || s.project}</span>
        <ChatButton s={s} onOpenChat={() => onOpenChat(s.id)} />
      </div>
      <div className="tile-sub"><Tags s={s} withTitle={false} /></div>
      <div className="tile-metric">
        <Pct s={s} big />
        <span className="of">{fmtTok(s.tokens)} / {fmtWindow(s.contextWindow)} context</span>
        <SpentSide id={s.id} />
      </div>
      <Bar s={s} track />
      <ActLine s={s} />
      <ContinueRow s={s} spawnAvailable={spawnAvailable} onOpenChat={onOpenChat} />
      {open && <Expanded s={s} />}
    </div>
  );
}

function LaunchTile({ entry }: { entry: LaunchingSession }) {
  const { text, failed } = launchState(entry);
  return (
    <div className={`s-card sm tile launching${failed ? ' failed' : ''}`}>
      <div className="tile-h"><Dot status={failed ? 'failed' : 'launching'} /><span className="nm">{entry.projectName}</span><LaunchPill entry={entry} /></div>
      <div className="tile-sub"><span className="model">claude -p · launching from the dashboard</span></div>
      <div className="prompt">{text}</div>
    </div>
  );
}
