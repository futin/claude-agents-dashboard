import { useState, type ReactNode } from 'react';

import type { RoutineJobRow, RoutineRun, RoutineStep } from '../../../../shared/types';
import { useFloatingTip } from '../../hooks/useFloatingTip';
import { useRoutineRuns } from '../../hooks/useRoutineRuns';
import {
  buildRunLines, canRunAgain, chooseLine, FOLD_RUNS, foldRuns, formatStat, jobErrorsText, lineOpen, runAgainOnly, runClock, runDot, runSaid, runTotal, splitSteps,
  stepDot, stepName, stepSaid, stepTook, successRate, type RunLine, type Said
} from '../../lib/routines';
import Chevron from '../Chevron';
import type { RoutineCtl } from './ctl';
import SessionLink from './SessionLink';

/**
 * A row folded open: the job's own stats for the window, then its run log (`docs/subsystems/routine-runs.md`), one line per run with repeats folded into one.
 * A failed step of a fan-out job can be run again on its repo alone; a claude step opens its session.
 */
export default function JobFold({ row, ctl, runBtn }: { row: RoutineJobRow; ctl: RoutineCtl; runBtn: ReactNode }) {
  const { data, error } = useRoutineRuns({ days: ctl.days, job: row.name, outcome: '', runner: '', limit: FOLD_RUNS, focus: '' });
  const { tipRef, tipHandlers } = useFloatingTip();
  /** What the user opened or closed, by run id; it lasts while the row stays open. */
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const s = data?.stats;
  const runs = foldRuns(row.running, data?.runs, FOLD_RUNS);
  const total = data ? runTotal(row.running, data.runs, data.matched) : runs.length;
  const { lines, drawn } = buildRunLines(runs, { now: ctl.now, tz: ctl.timeZone, older: total > runs.length });
  const path = `${ctl.dir.replace(/\/+$/, '')}/${row.name}.md`;

  return (
    <div className="rtn-runs">
      <div className="up-tip" ref={tipRef} role="tooltip" aria-hidden="true" />
      {s ? (
        <div className="rtn-fstats">
          <span><b>{s.runs}</b> runs · {ctl.days}d</span>
          <span><b>{formatStat(successRate(s), 'pct')}</b> ok</span>
          {s.costUsd > 0 && <span><b>{formatStat(s.costUsd, 'usd')}</b></span>}
          {s.tokensIn > 0 && <span className="rtn-hide"><b>{formatStat(s.tokensIn, 'tokens')}</b> in · {formatStat(s.tokensOut, 'tokens')} out</span>}
          {data.runs.length > 0 && <span><b>{formatStat(s.medianMs ?? Number.NaN, 'ms')}</b> median</span>}
        </div>
      ) : (
        <div className="rtn-fstats rtn-muted">{error ? 'Couldn’t load this job’s runs.' : 'Loading runs…'}</div>
      )}
      {row.errors.length > 0 && (
        <div className="rtn-vmsg err">{jobErrorsText(row.errors)}</div>
      )}
      {data && runs.length === 0 && <div className="rtn-muted">No runs in the last {ctl.days}d.</div>}
      {lines.length > 0 && (
        <div className={`rtn-log${lines.some(l => l.day !== null) ? ' daily' : ''}`}>
          {/* Keyed by the oldest run: a newer repeat joins at the other end, and a remounted button would drop the keyboard focus. Once that run falls out of the
              loaded 16, the line does remount and loses it; what was opened survives. */}
          {lines.map(line => (
            <LogLine key={line.runs[line.runs.length - 1].id} line={line} {...lineOpen(choices, line)} row={row} ctl={ctl}
              onOpen={open => setChoices(c => chooseLine(c, line, open))} />
          ))}
        </div>
      )}
      <div className="rtn-foot">
        {data && runs.length > 0 && (
          <button type="button" className="git-link" onClick={() => ctl.allRuns(row.name)}>{drawn < total ? `All ${total} runs →` : 'Open in Runs →'}</button>
        )}
        <span className="rtn-file" role="note" tabIndex={0} aria-label={path} {...tipHandlers(path)}>{row.name}.md</span>
      </div>
      <div className="rtn-phone rtn-fbtns">
        {runBtn}
        <button type="button" className="rtn-btn rtn-sm" onClick={() => ctl.edit(row.name)}>{ctl.owner ? 'Edit' : 'View'}</button>
      </div>
    </div>
  );
}

/** One line of the log and what it lists while open. Only a line that cannot open may hold a link or a button of its own: one that can is a button. */
function LogLine({ line, open, chosen, row, ctl, onOpen }: {
  line: RunLine; open: boolean; chosen: boolean; row: RoutineJobRow; ctl: RoutineCtl; onOpen(open: boolean): void;
}) {
  const run = line.runs[0];
  const step = line.opens ? undefined : run.steps[0];
  const session = step?.sessionId ? <SessionLink id={step.sessionId} ctl={ctl} /> : null;
  const cost = line.cost !== null ? formatStat(line.cost, 'usd') : '';
  const phoneCost = line.opens ? '' : cost;
  const late = run.late ? 'late' : '';

  const cells = (
    <>
      <span className={`rtn-dot ${runDot(run)}`} />
      <span className="rtn-time">
        {line.day ?? line.clock} <small>{line.day === null ? late : [line.clock, late].filter(Boolean).join(' · ')}</small>
      </span>
      <span className="rtn-said">
        <SaidText said={runSaid(run)} />
        {line.repeat && <> <span className="rtn-more">{line.repeat}</span></>}
        {(line.byHand || session || phoneCost) && <span className="rtn-phone rtn-more"> {line.byHand && 'by hand '}{session} {phoneCost}</span>}
        {step && <RunAgain step={step} row={row} ctl={ctl} />}
      </span>
      <Side byHand={line.byHand} session={session} cost={<span className="rtn-hide">{cost}</span>} took={line.took}>
        {line.opens && <Chevron dir={open ? 'up' : 'down'} />}
      </Side>
    </>
  );

  return (
    <>
      {line.heading && <div className="rtn-lday">{line.heading}</div>}
      {line.opens
        ? <button type="button" className="rtn-lrow" aria-expanded={open} onClick={() => onOpen(!open)}>{cells}</button>
        : <div className="rtn-lrow">{cells}</div>}
      {line.opens && open && <Opened line={line} chosen={chosen} row={row} ctl={ctl} />}
    </>
  );
}

/** What an open line lists: a fold's runs, then the newest run's steps when they are several, which every run of the fold shares. */
function Opened({ line, chosen, row, ctl }: { line: RunLine; chosen: boolean; row: RoutineJobRow; ctl: RoutineCtl }) {
  const run = line.runs[0];
  const { shown, hiddenOk } = splitSteps(run.total > 1 ? run.steps : [], chosen ? Infinity : 0);
  return (
    <div className="rtn-steps">
      {line.runs.length > 1 && line.runs.map(r => {
        const byHand = r.trigger === 'manual';
        return (
          <div key={r.id}>
            <span className={`rtn-dot ${runDot(r)}`} />
            <span><span className="rtn-strong">{runClock(r, ctl.timeZone)}</span>{byHand && <span className="rtn-phone rtn-more"> by hand</span>}</span>
            <Side byHand={byHand} took={r.ms !== null ? formatStat(r.ms, 'ms') : ''} />
          </div>
        );
      })}
      {shown.map(step => <StepRow key={step.index} step={step} run={run} row={row} ctl={ctl} />)}
      {hiddenOk > 0 && <div><span /><span className="rtn-more">{hiddenOk} more ok</span></div>}
    </div>
  );
}

function StepRow({ step, run, row, ctl }: { step: RoutineStep; run: RoutineRun; row: RoutineJobRow; ctl: RoutineCtl }) {
  const said = stepSaid(step, run.state);
  const session = step.sessionId ? <SessionLink id={step.sessionId} ctl={ctl} /> : null;
  return (
    <div>
      <span className={`rtn-dot ${stepDot(step, run.state)}`} />
      <span>
        <span className="rtn-strong">{stepName(step, run)}</span>
        {step.model && <span className="rtn-hide rtn-more"> {step.model}</span>}
        {session && <span className="rtn-phone rtn-more"> {session}</span>}
      </span>
      <Side session={session} cost={<span>{step.costUsd !== null ? formatStat(step.costUsd, 'usd') : ''}</span>} took={stepTook(step, run, ctl.now)} />
      {said && <p><SaidText said={{ ...said, aside: null }} /> <RunAgain step={step} row={row} ctl={ctl} /></p>}
    </div>
  );
}

/**
 * The right-hand cells of a line and of every row under it: `by hand`, the session link, the cost, the duration, then a line's chevron. All are always there,
 * empty or not, because their order gives them the width that lines them up from row to row.
 */
function Side({ byHand = false, session = null, cost = <span />, took, children }: {
  byHand?: boolean; session?: ReactNode; cost?: ReactNode; took: string; children?: ReactNode;
}) {
  return (
    <span className="rtn-side">
      <span className="rtn-hide">{byHand && 'by hand'}</span>
      <span className="rtn-hide">{session}</span>
      {cost}
      <span>{took}</span>
      <span>{children}</span>
    </span>
  );
}

function SaidText({ said }: { said: Said }) {
  return <><span className={said.tone || undefined}>{said.text}</span>{said.aside !== null && <> <span className="rtn-more">{said.aside}</span></>}</>;
}

/** `run again` on a failed step's repo alone, where the job can still be run that way. */
function RunAgain({ step, row, ctl }: { step: RoutineStep; row: RoutineJobRow; ctl: RoutineCtl }) {
  const only = canRunAgain(step, row, ctl.owner, ctl.pins) ? runAgainOnly(step, ctl.pins) : null;
  if (only === null) return null;
  return (
    <button type="button" className="git-link" disabled={ctl.locked || ctl.busy.has(`run:${row.name}`)} onClick={() => ctl.runNow(row.name, only)}>run again</button>
  );
}
