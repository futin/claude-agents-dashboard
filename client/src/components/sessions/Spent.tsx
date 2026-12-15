import { useSessionSpend } from '../../hooks/useSessionSpend';
import { spendCaption, spendCard, type SpendCard } from '../../lib/sessionSpend';

/**
 * The session's tokens-spent figure on the Sessions views — the same number the chat drawer's "Tokens spent" card shows, off the same
 * spend poll (`useSessionSpend`): every mounted figure rides one batched `/api/spend` request per tick, and the server follows each transcript incrementally.
 * Every variant renders a `—` until the first answer, so a row never changes width when the figure lands.
 */
function useSpendCard(id: string): { card: SpendCard | null; caption: string | null } {
  const spend = useSessionSpend(id);
  return spend ? { card: spendCard(spend), caption: spendCaption(spend) } : { card: null, caption: null };
}

/** List's Spent column: the figure over a one-line caption. */
export function SpentCell({ id }: { id: string }) {
  const { card, caption } = useSpendCard(id);
  if (!card) return <span className="dash">—</span>;
  return (
    <>
      <div className="spent-fig" role="img" aria-label={card.ariaLabel}>{card.total}</div>
      <div className="spent-cap">{caption}</div>
    </>
  );
}

/** Tiles: a second metric at the end of the context line, figure over "spent". */
export function SpentSide({ id }: { id: string }) {
  const { card } = useSpendCard(id);
  return (
    <span className="spent-side">
      <span className="spent-fig" role="img" aria-label={card?.ariaLabel ?? 'tokens spent loading'}>{card?.total ?? '—'}</span>
      <span className="spent-cap">spent</span>
    </span>
  );
}

/**
 * The compact text form for the card and row views: `Σ 3.25M` on Board and Triage's quiet rows, `3.25M spent` in a Needs-you card's meta line.
 * The `Σ` form has no label of its own, so its aria-label carries the meaning.
 */
export function SpentInline({ id, form }: { id: string; form: 'sigma' | 'spent' }) {
  const { card } = useSpendCard(id);
  const fig = card?.total ?? '—';
  return (
    <span className="spent" role="img" aria-label={card?.ariaLabel ?? 'tokens spent loading'}>
      {form === 'sigma' ? <>Σ <b>{fig}</b></> : <><b>{fig}</b> spent</>}
    </span>
  );
}

/** Split's inspector: the drawer's card — total, then the main/subagents split when there is one. */
export function SpentKv({ id }: { id: string }) {
  const { card } = useSpendCard(id);
  return (
    <div className="kv">
      <div className="k">Tokens spent</div>
      <div className="v">
        <span className="metric" role="img" aria-label={card?.ariaLabel ?? 'tokens spent loading'}>{card?.total ?? '—'}</span>
      </div>
      <div className="cap">{card ? card.split ?? 'main agent only' : ' '}</div>
    </div>
  );
}
