import { useState } from 'react';
import type { ReactNode, SelectHTMLAttributes } from 'react';

import type { SettingsScope } from '../../lib/settings';

/**
 * One labelled setting: name + explanation on the left, the control on the
 * right. `below` is for a control too wide for the right-hand slot — the theme
 * swatches — which then spans the row under the label instead.
 */
export function SettingsRow({
  name, hint, below, children, className, lead, rowRef
}: {
  name: string; hint?: ReactNode; below?: ReactNode; children?: ReactNode;
  /** Appended to the root's `set-row`, for a row with its own sizing (Management › Projects' `pj-srw`). */
  className?: string;
  /** Drawn before the label: Management › Projects' pin grip, or the empty cell that holds its place. */
  lead?: ReactNode;
  rowRef?: (el: HTMLDivElement | null) => void;
}) {
  return (
    <div className={className ? `set-row ${className}` : 'set-row'} ref={rowRef}>
      {lead}
      <div className="set-label">
        <span className="set-name">{name}</span>
        {hint && <span className="set-hint">{hint}</span>}
        {below}
      </div>
      {children && <div className="set-control">{children}</div>}
    </div>
  );
}

/**
 * A sub-category of settings as one card: title + one-line subtitle, then the
 * rows. The card is the reference design's pattern (DESIGN.md §7, "title +
 * subtitle pair"), so `sub` is required — a card with a bare title reads as
 * unfinished there.
 */
export function SettingsGroup({
  title, sub, children, className, aside
}: {
  title: string; sub: string; children: ReactNode;
  /** Appended to the root's `set-group`, for a card used outside a Settings page (Management › Projects' `pj-listcard`). */
  className?: string;
  /** Drawn beside the title: Management › Projects' `Saved` after a pin reorder. */
  aside?: ReactNode;
}) {
  return (
    <section className={className ? `set-group ${className}` : 'set-group'}>
      <div className="set-group-title">{title}{aside}</div>
      <div className="set-group-sub">{sub}</div>
      <div className="set-rows">{children}</div>
    </section>
  );
}

/**
 * The page header of a Settings page — on the app ground, not in a card: the
 * scope as the title, a pill saying what that scope means in storage terms,
 * one line under. The Local/Shared switch is not here — it is the nav's tree,
 * at every width (`SideRail`).
 */
export function SettingsBand({
  scope, title, sub
}: { scope: SettingsScope; title: string; sub: string }) {
  return (
    <div className="set-band">
      <div>
        <div className="set-band-title">
          {title}
          <ScopePill scope={scope} />
        </div>
        <div className="set-band-sub">{sub}</div>
      </div>
    </div>
  );
}

/** Where a scope's settings live, in the user's terms — the one word the two pages differ by. */
function ScopePill({ scope }: { scope: SettingsScope }) {
  return (
    <span className={scope === 'shared' ? 'set-scope shared' : 'set-scope'}>
      <i aria-hidden="true" />
      {scope === 'shared' ? 'every device' : 'this browser'}
    </span>
  );
}

/**
 * Segmented picker. Used instead of a `<select>` wherever there are two to
 * six options and seeing them all at once is worth the width — density, text
 * scale, on/off, the git-fetch interval — and, on the phone, as the sub-view
 * switch of a section.
 */
export function Segmented<T extends string | number>({
  value, options, onChange, disabled, className
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  /** For a setting the server can't act on — the switch would flip and do nothing. */
  disabled?: boolean;
  /** Appended to the root's `set-seg`, for a picker that needs its own sizing (the six-option git-fetch interval). */
  className?: string;
}) {
  return (
    <div className={className ? `set-seg ${className}` : 'set-seg'} role="group">
      {options.map(o => (
        <button
          key={String(o.value)}
          className={o.value === value ? 'on' : undefined}
          aria-pressed={o.value === value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A `<select>` in the board's control family. The wrapper exists for the
 * chevron: a native select cannot carry a pseudo-element, and a background
 * SVG would need a literal colour, which the theme system forbids — so the
 * span's `::after` draws it from `--ink2` and the select goes `appearance:none`.
 */
export function Select({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="set-select">
      <select {...props}>{children}</select>
    </span>
  );
}

/**
 * The number a NumberField's raw text holds, or null when it holds none: a blank box (or text `Number` cannot read) would otherwise commit
 * `Number('') === 0`, which on "Away after" silently switches the away check off (#519).
 */
export function parseNumberDraft(raw: string): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * The number a NumberField commits for its raw text: the parsed draft rounded to an integer and clamped to `[min, max]` — the value the store keeps,
 * so the box can show what was stored — or null when the text holds no number.
 */
export function commitNumberDraft(raw: string, min: number, max: number): number | null {
  const n = parseNumberDraft(raw);
  if (n === null) return null;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * A bounded integer input. Commits on blur so half-typed numbers never clamp
 * mid-keystroke. The typed text is a draft only while the box is being edited:
 * on blur it is dropped, so the box shows the stored value again — the clamped
 * or rounded number, the server's own after a refused save, the committed one
 * for a blank box. The unit sits inside the box, so the box is the wrapper and
 * the input inside it is borderless.
 */
export function NumberField({
  value, min, max, unit, onCommit
}: { value: number; min: number; max: number; unit?: string; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <span className="set-field">
      <input
        type="number"
        value={draft ?? String(value)}
        min={min}
        max={max}
        onChange={e => setDraft(e.currentTarget.value)}
        onBlur={e => {
          const n = commitNumberDraft(e.currentTarget.value, min, max);
          setDraft(null);
          // An unchanged number commits nothing, so tabbing through Settings fires no writes.
          if (n !== null && n !== value) onCommit(n);
        }}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
      {unit && <span className="set-unit">{unit}</span>}
    </span>
  );
}
