import type { RoutineJobRow, RoutineRunsResponse } from '../../../../shared/types';
import { costDelta, dayBars, failedCount, formatStat, shellJobMs, successRate, topFailure, topTokenShare } from '../../lib/routines';

/**
 * The Jobs page's band: the window summed over every job (spec §UI, screen 1). Five tiles, Runs and Cost only at phone width. Until the runs answer the
 * tiles draw with dashes, so the ledger under them does not jump when they land.
 */
export default function StatsBand({ data, days, jobs }: { data: RoutineRunsResponse | null; days: number; jobs: RoutineJobRow[] }) {
  const s = data?.stats ?? null;
  const byJob = s?.byJob ?? [];
  const delta = s ? costDelta(s, days) : null;
  const fail = topFailure(byJob);
  const share = topTokenShare(byJob);
  const shellMs = shellJobMs(byJob, jobs);
  const dash = '—';

  return (
    <div className="rtn-stats">
      <div className="rtn-stat">
        <div className="rtn-k">Runs · {days}d</div>
        <div className="rtn-v">
          {s ? s.runs : dash}
          {s && <small>{s.ok} ok · {failedCount(s)} failed</small>}
        </div>
        {s && (
          <div className="rtn-bars rtn-hide" aria-hidden="true">
            {dayBars(s.byDay).map(d => <i key={d.day} className={d.tone} style={d.heightPct === null ? undefined : { height: `${d.heightPct}%` }} />)}
          </div>
        )}
      </div>
      <div className="rtn-stat rtn-hide">
        <div className="rtn-k">Success</div>
        <div className="rtn-v">{s ? formatStat(successRate(s), 'pct') : dash}</div>
        {fail && <div className="rtn-d">{fail}</div>}
      </div>
      <div className="rtn-stat">
        <div className="rtn-k">Claude cost · {days}d</div>
        <div className="rtn-v">{s ? formatStat(s.costUsd, 'usd') : dash}</div>
        {delta && <div className={`rtn-d${delta.dir ? ` ${delta.dir}` : ''}`}>{delta.text}</div>}
      </div>
      <div className="rtn-stat rtn-hide">
        <div className="rtn-k">Tokens</div>
        <div className="rtn-v">
          {s ? formatStat(s.tokensIn, 'tokens') : dash}
          {s && <small>in · {formatStat(s.tokensOut, 'tokens')} out</small>}
        </div>
        {share && <div className="rtn-d">{share.job} is {formatStat(share.share, 'pct')} of it</div>}
      </div>
      <div className="rtn-stat rtn-hide">
        <div className="rtn-k">Wall time</div>
        <div className="rtn-v">{s ? formatStat(s.wallMs, 'ms') : dash}</div>
        {s && shellMs > 0 && <div className="rtn-d">shell jobs: {formatStat(shellMs, 'ms')} of it</div>}
      </div>
    </div>
  );
}
