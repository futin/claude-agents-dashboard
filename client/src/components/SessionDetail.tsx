import { useSessionDetail } from '../hooks/useSessionDetail';
import { agentTypeLabel } from '../lib/agentLabel';
import { fmtDuration } from '../lib/format';
import { serverNow } from '../lib/serverClock';
import { agentBar, agentMeta, timeRange } from '../lib/sessionDetail';

/** Expanded panel under a selected row: subagent counts + per-agent rows, each
 *  with its start→finish bar on the session's shared time axis. */
export function SessionDetail({ id }: { id: string }) {
  const { detail, failed } = useSessionDetail(id);

  // `failed` only when the first answer for this id failed: a later failure keeps the last good list on screen.
  if (!detail) {
    return <div className="detail"><div className="detail-empty">{failed ? 'Couldn’t read this session.' : 'Loading agents…'}</div></div>;
  }

  const now = serverNow();
  const range = timeRange(detail.agents, now);

  return (
    <div className="detail" onClick={e => e.stopPropagation()}>
      <div className="detail-sum">
        <span className="ds-run">{detail.running} running</span>
        <span>·</span>
        <span className="ds-done">{detail.finished} finished</span>
        <span className="ds-total">{detail.agents.length} agents</span>
      </div>
      {/* No empty-state line: the `0 agents` in the summary above already says it. */}
      {detail.agents.length > 0 && (
        <>
          <div className="agents">
            {detail.agents.map(a => {
              // Only an informative subagent_type earns a column here (bug-24).
              const typeLabel = agentTypeLabel(a.type);
              const bar = agentBar(a, range, now);
              return (
                <div key={a.id} className="agent-block">
                  <div className="agent">
                    <span className={`ag-pill ${a.status}`}>{a.status === 'running' ? 'running' : 'done'}</span>
                    {typeLabel && <span className="ag-type">{typeLabel}</span>}
                    <span className="ag-desc">{a.description}</span>
                    <span className="ag-dur">{agentMeta(a, now)}</span>
                  </div>
                  {bar && (
                    <div className="tl-track">
                      <div
                        className={`tl-bar${a.status === 'running' ? ' running' : ''}`}
                        style={{ left: bar.left + '%', width: bar.width + '%' }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {range && (
            <div className="tl-axis">
              <span>0s</span>
              <span>{fmtDuration(range.span)}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
