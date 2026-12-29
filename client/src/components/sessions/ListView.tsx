import { Fragment } from 'react';

import type { LaunchingSession, Session } from '../../../../shared/types';
import { useContinueOffer } from '../../hooks/useContinueOffer';
import { formatAgo } from '../../lib/format';
import { modelLabel } from '../../lib/modelLabel';
import { projectName } from '../../lib/projectName';
import { AccountTag } from '../AccountTag';
import { ContinueOn } from '../ContinueOn';
import { ApiErrBadge, Bar, ChatButton, Dot, LaunchPill, Pct, StatusPill, TaskPill, Tok, ToolChip, keyActivate, launchState } from './atoms';
import { stopControl } from '../../lib/stopControl';
import { rowPill } from '../../lib/surface';
import { Expanded } from './Expanded';
import { SpentCell } from './Spent';
import type { ViewProps } from './views';

/**
 * One table. The open row expands underneath itself across every column, so
 * the timeline gets the full width the cards cannot give it.
 */
export function ListView({ sessions, launching, expanded, onToggle, onOpenChat, spawnAvailable }: ViewProps) {
  return (
    <div className="s-card ledger">
      <table>
        <colgroup>
          <col className="c-dot" /><col /><col className="c-proj" /><col className="c-model" /><col className="c-ctx" /><col className="c-spent" /><col className="c-state" /><col className="c-act" /><col className="c-last" /><col className="c-do" />
        </colgroup>
        <thead>
          <tr>
            <th /><th>Session</th><th className="proj">Project</th><th className="model">Model</th><th>Context</th><th className="spent-h">Spent</th><th className="state">State</th><th>Activity</th><th className="when">Last</th><th />
          </tr>
        </thead>
        <tbody>
          {launching.map(p => <LaunchRow key={p.sessionId} entry={p} />)}
          {sessions.map(s => {
            const open = expanded.has(s.id);
            return (
              <Fragment key={s.id}>
                <Row s={s} open={open} onToggle={() => onToggle(s.id)} onOpenChat={() => onOpenChat(s.id)} />
                <ContinueLine s={s} open={open} spawnAvailable={spawnAvailable} onOpenChat={onOpenChat} />
                {open && (
                  <tr className="expand"><td colSpan={10}><Expanded s={s} /></td></tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Its own line under the row: the last column has room for *Chat* and nothing wider. */
function ContinueLine({ s, open, spawnAvailable, onOpenChat }: { s: Session; open: boolean; spawnAvailable?: boolean; onOpenChat: (id: string) => void }) {
  const offer = useContinueOffer(s, spawnAvailable);
  return offer && (
    <tr className={`expand cont-line${open ? ' selected' : ''}`}><td colSpan={10}><ContinueOn s={s} offer={offer} onOpenChat={onOpenChat} /></td></tr>
  );
}

function Row({ s, open, onToggle, onOpenChat }: { s: Session; open: boolean; onToggle: () => void; onOpenChat: () => void }) {
  const surface = rowPill(s);
  const ctl = stopControl(s.stopState, false);
  const repo = projectName(s);
  // Shown only while the table is too narrow for the Project column. An unnamed main-checkout row is already titled with its repo.
  const sub = [s.sessionName || s.repo ? repo : null, s.gitBranch].filter(Boolean).join(' · ');
  return (
    <tr className={`${s.status}${open ? ' selected' : ''}`} onClick={onToggle} onKeyDown={keyActivate(onToggle)} tabIndex={0} aria-expanded={open}>
      <td><Dot status={s.status} /></td>
      <td>
        <div className="name">
          <span className="t"><AccountTag s={s} />{s.sessionName || s.project}</span>
          {surface && <span className={`ag-pill surface ${surface.cls}`} title={surface.title}>{surface.label}</span>}
          {s.kaizenLesson && <span className="ag-pill kaizen" title={s.kaizenLesson}>kaizen</span>}
          <TaskPill s={s} />
        </div>
        {sub && <div className="sub repo-sub">{sub}</div>}
      </td>
      <td className="proj">
        <div className="pn">{repo}</div>
        {s.gitBranch && <div className="sub">{s.gitBranch}</div>}
      </td>
      <td className="model">{modelLabel(s.model)}</td>
      <td>
        <div className="ctx"><Bar s={s} /><Pct s={s} /></div>
        <Tok s={s} />
      </td>
      <td className="spent-td"><SpentCell id={s.id} /></td>
      <td className="state"><StatusPill s={s} /></td>
      <td className="activity">
        <div className="act-line">
          <ToolChip s={s} />
          {ctl.render && ctl.badge && <span className="stop-badge">{ctl.badge}</span>}
          <ApiErrBadge s={s} />
        </div>
      </td>
      <td className="when">{formatAgo(s.updatedMs)} ago</td>
      <td className="do"><ChatButton s={s} onOpenChat={onOpenChat} /></td>
    </tr>
  );
}

function LaunchRow({ entry }: { entry: LaunchingSession }) {
  const { text, failed } = launchState(entry);
  return (
    <tr className={`launching${failed ? ' failed' : ''}`}>
      <td><Dot status={failed ? 'failed' : 'launching'} /></td>
      <td><div className="name">{entry.projectName}</div><div className="sub">claude -p · not interactive</div></td>
      <td className="proj"><span className="dash">—</span></td>
      <td className="model"><span className="dash">—</span></td>
      <td><span className="dash">—</span></td>
      <td className="spent-td"><span className="dash">—</span></td>
      <td className="state"><LaunchPill entry={entry} /></td>
      <td className="activity"><div className="act-line"><span className="act" title={text}>{text}</span></div></td>
      <td className="when"><span className="dash">—</span></td>
      <td className="do"><span className="dash">—</span></td>
    </tr>
  );
}
