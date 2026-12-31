import type { RemoteAnswerControl } from '../hooks/useRemoteAnswer';
import { REMOTE_OFF_TEXT, REMOTE_ON_TEXT } from '../lib/remoteAnswerText';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';

/**
 * The remote-answer switch in the status plate.
 *
 * On, it only *allows* remote answers — the hook still hands a question straight
 * to the terminal while you're at the keyboard, unless this dashboard started the
 * session and there is no terminal, so this reads "when I'm away" rather than
 * "instead of the terminal". Off releases anything already waiting.
 * The label never names a device: any browser can answer, a tab on this machine included, and the switch covers plans, replies and launches too.
 *
 * A switch rather than the old dot pill: it is the one control in the plate you
 * flip rather than read, and the plate's other occupants (the origin badge, the
 * counts, the clock) are all read-only. The kill-switch state keeps the pill
 * styling instead — a switch that cannot move is worse than a plain label.
 *
 * The hook is owned by `SessionsView` and passed in, so the sibling OriginBadge
 * can read the same `/api/health` snapshot instead of starting a second poll.
 */
export function RemoteAnswerToggle({ control }: { control: RemoteAnswerControl }) {
  const { state, busy, needsToken, readOnly, error, toggle } = control;
  if (!state) return null;

  if (!state.available) {
    return (
      <span className="ra-pill off" title="REMOTE_ANSWER=false in the server config">
        <span className="ra-dot" />Remote answers: disabled
      </span>
    );
  }

  // One at a time: a failure leaves the refusal flags as they were, so the newest reason outranks them.
  const refusal = error !== null
    ? { mark: 'failed', title: error }
    : readOnly
      ? { mark: 'read-only', title: READ_ONLY_TEXT }
      : needsToken
        ? { mark: 'token?', title: 'The server wants its ANSWER_TOKEN — open a question panel to enter it' }
        : null;
  const title = refusal?.title ?? (state.enabled ? REMOTE_ON_TEXT : REMOTE_OFF_TEXT);

  return (
    <button
      className={`ra-switch${state.enabled ? ' on' : ''}`}
      onClick={() => void toggle()}
      disabled={busy}
      role="switch"
      aria-checked={state.enabled}
      title={title}
    >
      <span>Remote answers</span>
      <span className="ra-track" aria-hidden="true"><i /></span>
      {state.enabled && !state.persisted && <span className="ra-warn" title="Couldn’t be saved — resets when the server restarts">*</span>}
      {refusal && <span className="ra-warn">{refusal.mark}</span>}
    </button>
  );
}
