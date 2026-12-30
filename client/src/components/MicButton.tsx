import type { DictationState } from '../hooks/useDictation';
import { useTranscribeAvailable } from '../hooks/useTranscribeAvailable';
import { fmtElapsed } from '../lib/dictation';

/**
 * Tap-to-record mic for a text composer: the control only. The take is `dictation`, held by whoever holds the text it fills, so it goes on when this button
 * leaves the screen (#1013).
 *
 * Two suppressed states, and the difference matters. No engine installed → not
 * rendered at all, because an explanation would be noise on every panel. No
 * secure context → rendered but disabled and labelled, because that is the
 * phone-over-plain-http case this feature exists for, and a silently dead
 * button is the worst outcome there.
 */
export default function MicButton({ dictation, disabled = false }: { dictation: DictationState; disabled?: boolean }) {
  const available = useTranscribeAvailable();
  const { phase, elapsed, error, toggle } = dictation;

  // A take that is on proves the engine, so its stop button does not wait for a new button's own answer.
  if (!available && phase === 'idle' && !error) return null;

  const secure = typeof window !== 'undefined' && window.isSecureContext;
  if (!secure) {
    return (
      <button type="button" className="qp-mic" disabled title="needs HTTPS — run `pnpm tunnel`">
        🎙 https only
      </button>
    );
  }

  const busy = phase === 'requesting' || phase === 'transcribing';
  const label =
    phase === 'recording' ? fmtElapsed(elapsed)
    : phase === 'transcribing' ? '…'
    : '🎙';

  return (
    <>
      <button
        type="button"
        className={`qp-mic${phase === 'recording' ? ' rec' : ''}`}
        aria-pressed={phase === 'recording'}
        aria-label={phase === 'recording' ? 'stop recording' : 'record a spoken reply'}
        disabled={disabled || busy}
        onClick={toggle}
      >
        {label}
      </button>
      {error && <span className="qp-note">{error}</span>}
    </>
  );
}
