import { useState } from 'react';

import type { RoutineJobRow } from '../../../../shared/types';
import { chipClass, pinFailed, pinOutcome, type JobPin } from '../../lib/routines';
import type { RoutineCtl } from './ctl';
import PinName from './PinName';

/**
 * Run now on one repo (spec §UI, screen 5b): each of the job's pins with its outcome in the job's last run, a Run per pin and `Run the N failed`. Under
 * 640 px it is a bottom sheet with checkboxes, since a row of small Run buttons is too tight to tap. Run all sends no `only`; a pick sends the pins' keys, and
 * an empty pick is never sent — the server reads `only: []` as a caller bug.
 */
export default function RunNowPopover({ row, pins, ctl, onClose }: { row: RoutineJobRow; pins: JobPin[]; ctl: RoutineCtl; onClose(): void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const outcomes = pins.map(pin => ({ pin, key: pin.key, pill: pinOutcome(row.last, pin, ctl.pins) }));
  const failed = pins.filter(pin => pinFailed(row.last, pin, ctl.pins)).map(pin => pin.key);
  const none = pins.length === 0 && <div className="rtn-prow"><span className="rtn-muted">No pinned repos on this machine.</span></div>;
  const disabled = ctl.locked || ctl.busy.has(`run:${row.name}`);
  const run = (only?: string[]) => { onClose(); ctl.runNow(row.name, only); };

  if (ctl.phone) {
    const flip = (key: string) => setPicked(cur => (cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key]));
    return (
      <div className="rtn-sheet-back" onClick={onClose}>
        <div className="rtn-sheet" role="dialog" aria-label={`Run ${row.name} on some repos`} onClick={e => e.stopPropagation()}>
          <div className="rtn-kick">Run {row.name} on · last run shown</div>
          <div className="rtn-sheet-list">
            {none}
            {outcomes.map(o => (
              <label key={o.key} className="rtn-prow">
                <input type="checkbox" checked={picked.includes(o.key)} onChange={() => flip(o.key)} />
                <span className="rtn-pname"><PinName pin={o.pin} /></span>
                {o.pill ? <span className={chipClass(o.pill.tone)}>{o.pill.text}</span> : <span className="rtn-muted">not run</span>}
              </label>
            ))}
          </div>
          <div className="rtn-pfoot">
            <button type="button" className="rtn-btn rtn-primary" disabled={disabled || picked.length === 0} onClick={() => run(picked)}>
              {picked.length > 0 ? `Run ${picked.length} selected` : 'Run selected'}
            </button>
            {failed.length > 0 && <button type="button" className="rtn-btn" disabled={disabled} onClick={() => run(failed)}>Run the {failed.length} failed</button>}
            <span className="rtn-spacer" />
            <button type="button" className="rtn-btn" onClick={onClose}>Cancel</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rtn-pop" role="dialog" aria-label={`Run ${row.name} on one repo`}>
      <div className="rtn-kick">Run now on one repo · last run shown</div>
      <div className="rtn-plist">
        {none}
        {outcomes.map(o => (
          <div key={o.key} className="rtn-prow">
            <span className="rtn-pname"><PinName pin={o.pin} /></span>
            {o.pill ? <span className={chipClass(o.pill.tone)}>{o.pill.text}</span> : <span className="rtn-muted">not run</span>}
            <button type="button" className="rtn-btn rtn-sm" disabled={disabled} onClick={() => run([o.key])}>Run</button>
          </div>
        ))}
      </div>
      <div className="rtn-pfoot">
        <span className="rtn-muted">Runs the file as saved, cwd set to that repo.</span>
        <span className="rtn-spacer" />
        {failed.length > 0 && <button type="button" className="rtn-btn rtn-sm" disabled={disabled} onClick={() => run(failed)}>Run the {failed.length} failed</button>}
        <button type="button" className="rtn-btn rtn-sm" disabled={disabled} onClick={() => run()}>Run all</button>
      </div>
    </div>
  );
}
