import type { DictationState } from '../hooks/useDictation';
import MicButton from './MicButton';

/**
 * The mic of a take that no composer on screen shows: its panel was minimised, its window ended, its reply was sent, or the resume box went. A recording always
 * has a stop button in sight, and a take that failed here says why until discard.
 */
export default function TakeRow({ dictation }: { dictation: DictationState }) {
  return (
    <div className="qpanel">
      <div className="qp-actions">
        <MicButton dictation={dictation} />
        {dictation.live && <span className="qp-hint">{dictation.phase === 'recording' ? 'recording your follow-up' : 'transcribing your follow-up'}</span>}
        {dictation.error && <button type="button" className="qp-term" onClick={dictation.clearError}>discard</button>}
      </div>
    </div>
  );
}
