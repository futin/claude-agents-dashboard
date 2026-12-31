import { useEffect, useRef, useState, type RefObject } from 'react';

import type { RoutineJobRow, RoutineRun, RoutineRunsFilter, RoutineStep } from '../../../../shared/types';
import { useRoutineRuns } from '../../hooks/useRoutineRuns';
import {
  RUNS_MAX, RUNS_PAGE, canRunAgain, chipClass, dotTone, focusRunNote, formatStat, groupRunsByDay, isFanOut, runAgainOnly, runClock, runPill, runRowNote, splitSteps, stepNote, stepName,
  stepPill, stepTook
} from '../../lib/routines';
import Chevron from '../Chevron';
import type { RoutineCtl } from './ctl';
import SessionLink from './SessionLink';

/**
 * The Runs page (spec §UI, screen 3): the window's newest {@link RUNS_PAGE} runs, grouped by day, and a page more per `Show 100 more`. A fan-out run is one row with its steps folded; a run with a
 * failed step starts open with only the failures listed and the ok ones counted. `focusRun` (a deep link's `&run=`) starts open and is scrolled to once per
 * page load — the first time it is in the list, so widening the window or clearing a filter still reaches it; until then a note says it is not in the list.
 * `takeReveal` answers true for that one scroll and is held outside this component, so coming back to Runs does not jump to the run again.
 */
export default function RunsList({ query, rows, ctl, focusRun, takeReveal, onClearFilters }: {
  query: RoutineRunsFilter; rows: RoutineJobRow[]; ctl: RoutineCtl; focusRun: string | null; takeReveal: () => boolean; onClearFilters: () => void;
}) {
  // Tied to the filter in state rather than by a `key` on this component: a remount would forget the folds.
  const filterKey = JSON.stringify([query.days, query.job, query.outcome, query.runner]);
  const [page, setPage] = useState({ filterKey, limit: RUNS_PAGE });
  if (page.filterKey !== filterKey) setPage({ filterKey, limit: RUNS_PAGE });
  const { data, error } = useRoutineRuns({ ...query, limit: page.limit, focus: focusRun ?? '' });
  const [flip, setFlip] = useState<Record<string, boolean>>({});
  const focusRef = useRef<HTMLDivElement>(null);
  const byName = new Map(rows.map(r => [r.name, r]));

  useEffect(() => {
    // Taken last, once the row is mounted: a first answer without the run must leave a later, wider one free to scroll.
    if (!focusRun || !data || !focusRef.current || !takeReveal()) return;
    focusRef.current.scrollIntoView({ block: 'center' });
  }, [data, focusRun]);

  if (data === null) return <div className="git-empty">{error ? 'Couldn’t load the runs.' : 'Loading runs…'}</div>;

  const filtered = query.outcome !== '' || query.runner !== '' || query.job !== '';
  const note = focusRunNote(focusRun, data.runs, query);
  const noteRow = note && (
    <div className="rtn-muted rtn-focus-note" role="status">
      {note}
      {filtered && <> <button type="button" className="git-link" onClick={onClearFilters}>Clear filters</button></>}
    </div>
  );
  if (data.runs.length === 0) {
    return <>{noteRow}<div className="git-empty">No runs in the last {query.days}d{filtered ? ' that match' : ''}.</div></>;
  }

  const failedRuns = data.stats.failed + data.stats.lost;
  return (
    <>
      {noteRow}
      <div className="rtn-card rtn-clip">
        <div className="rtn-runrow rtn-head" aria-hidden="true">
          <span /><span>When</span><span>Job</span><span>Outcome</span><span>Took</span><span>Cost</span><span>Trigger</span><span />
        </div>
        {groupRunsByDay(data.runs, ctl.now, ctl.timeZone).map(group => (
          <div key={group.label}>
            <div className="rtn-day">{group.label}</div>
            {group.runs.map(run => {
              const auto = run.id === focusRun || (isFanOut(run) && run.failed > 0);
              const open = flip[run.id] ?? auto;
              return (
                <RunRow key={run.id} run={run} row={byName.get(run.job) ?? null} ctl={ctl} open={open} manual={flip[run.id] === true || (run.id === focusRun && flip[run.id] === undefined)}
                  onFlip={() => setFlip(f => ({ ...f, [run.id]: !open }))} focusRef={run.id === focusRun ? focusRef : undefined} />
              );
            })}
          </div>
        ))}
      </div>
      <div className="rtn-legend">
        <span className="rtn-muted">{failedRuns} failed run{failedRuns === 1 ? '' : 's'} in {query.days}d · {data.stats.runs} total</span>
        {data.matched > data.runs.length && (
          <>
            <span className="rtn-muted">showing {data.runs.length} of {data.matched}</span>
            {page.limit < RUNS_MAX
              ? <button type="button" className="git-link" onClick={() => setPage({ filterKey, limit: page.limit + RUNS_PAGE })}>Show {RUNS_PAGE} more</button>
              : <span className="rtn-muted">pick a job or a shorter window to see older runs</span>}
          </>
        )}
      </div>
    </>
  );
}

function RunRow({ run, row, ctl, open, manual, onFlip, focusRef }: {
  run: RoutineRun; row: RoutineJobRow | null; ctl: RoutineCtl; open: boolean; manual: boolean; onFlip(): void;
  focusRef?: RefObject<HTMLDivElement | null>;
}) {
  const pill = runPill(run);
  const fan = isFanOut(run);
  const only = !fan ? run.steps[0] ?? null : null;
  const cost = run.steps.reduce<number | null>((sum, s) => (s.costUsd === null ? sum : (sum ?? 0) + s.costUsd), null);
  const took = run.ms !== null ? formatStat(run.ms, 'ms') : run.state === 'running' ? `${formatStat(ctl.now.getTime() - Date.parse(run.startedAt), 'ms')} so far` : '—';
  const note = runRowNote(run);
  // Opened by default, a fold lists the failures and counts the rest; opened by hand, it lists every step.
  const { shown, hiddenOk } = splitSteps(run.steps, manual ? run.steps.length : 0);
  const trigger = run.trigger === 'manual' ? 'manual' : 'schedule';

  return (
    <>
      <div className={`rtn-runrow${open && fan ? ' rtn-folded' : ''}${fan && run.steps.length > 0 ? ' rtn-foldable' : ''}`} ref={focusRef}
        onClick={fan && run.steps.length > 0 ? onFlip : undefined}>
        <span className={`rtn-dot ${dotTone(pill, true)}`} />
        <span className="rtn-hide">{runClock(run, ctl.timeZone)}</span>
        <span className="rtn-cell">
          <span className="rtn-strong">
            {run.job} <span className="rtn-phone rtn-muted">{runClock(run, ctl.timeZone)}</span>
          </span>
          {note && <span className={note.err ? 'rtn-err' : 'rtn-out'}>{note.text}</span>}
          <span className="rtn-phone rtn-pline">
            <span className={chipClass(pill.tone)}>{pill.text}</span>
            <span className="rtn-muted">{[took, cost !== null ? formatStat(cost, 'usd') : '', run.trigger === 'manual' ? 'manual' : ''].filter(Boolean).join(' · ')}</span>
          </span>
        </span>
        <span className="rtn-hide"><span className={chipClass(pill.tone)}>{pill.text}</span></span>
        <span className="rtn-hide">{took}</span>
        <span className="rtn-hide">{cost !== null ? formatStat(cost, 'usd') : <span className="rtn-muted">{'—'}</span>}</span>
        <span className="rtn-hide rtn-muted">{trigger}</span>
        <span className="rtn-links">
          {fan && run.steps.length > 0 && (
            <button type="button" className="git-link" aria-expanded={open} aria-label={`${open ? 'Fold' : 'Unfold'} the steps of ${run.job}`}
              onClick={e => { e.stopPropagation(); onFlip(); }}>
              <span className="rtn-hide">fold </span><Chevron dir={open ? 'up' : 'down'} />
            </button>
          )}
          {only?.sessionId && <SessionLink id={only.sessionId} ctl={ctl} />}
        </span>
      </div>
      {open && fan && shown.map(step => <StepRow key={step.index} step={step} run={run} row={row} ctl={ctl} />)}
      {open && fan && hiddenOk > 0 && (
        <div className="rtn-runrow">
          <span /><span className="rtn-hide" /><span className="rtn-step rtn-muted">{hiddenOk} more ok</span>
        </div>
      )}
    </>
  );
}

function StepRow({ step, run, row, ctl }: { step: RoutineStep; run: RoutineRun; row: RoutineJobRow | null; ctl: RoutineCtl }) {
  const pill = stepPill(step, run.state);
  const note = stepNote(step);
  const again = canRunAgain(step, row, ctl.owner, ctl.pins) ? runAgainOnly(step, ctl.pins) : null;
  return (
    <div className="rtn-runrow">
      <span />
      <span className="rtn-hide" />
      <span className="rtn-cell rtn-step">
        <span>{stepName(step, run)} <span className="rtn-phone"><span className={chipClass(pill.tone)}>{pill.text}</span></span></span>
        {note && <span className={note.err ? 'rtn-err' : 'rtn-out'}>{note.text}</span>}
      </span>
      <span className="rtn-hide"><span className={chipClass(pill.tone)}>{pill.text}</span></span>
      <span className="rtn-hide">{stepTook(step, run, ctl.now)}</span>
      <span className="rtn-hide">{step.costUsd !== null ? formatStat(step.costUsd, 'usd') : ''}</span>
      <span className="rtn-hide" />
      <span className="rtn-links">
        {again && <button type="button" className="git-link" disabled={ctl.locked || ctl.busy.has(`run:${run.job}`)} onClick={() => ctl.runNow(run.job, again)}>run again</button>}
        {step.sessionId && <SessionLink id={step.sessionId} ctl={ctl} />}
      </span>
    </div>
  );
}
