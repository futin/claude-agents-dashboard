/** The header chip once this machine knows two or more accounts (`switchable`): every account's limits in one list, and the account Sessions and Usage show.
 * The pick never decides where a new session runs: that is *New sessions run on*, in Settings. */
import { useCallback, useRef, useState, type ReactNode } from 'react';

import type { AccountInfo, AccountsResponse } from '../../../shared/types';
import { useAccounts } from '../hooks/useAccounts';
import { accountFill, accountLine, chipAccounts, currentUsage, limitsOf, pickedAccount, signInNote, type AccountLimits, type ChipAccount } from '../lib/accounts';
import type { Section } from '../lib/sections';
import { serverNow } from '../lib/serverClock';
import { gaugeLevel, usageBars } from '../lib/usageGauge';
import Chevron from './Chevron';
import { ChipMeter, ChipMeters, UsageBar, type Meter } from './HeaderAccount';
import { useDismiss } from './Popover';

export function AccountSwitcher({ data, narrow, onGo }: {
  data: AccountsResponse;
  /** The phone bar, which has room for two accounts at most. */
  narrow: boolean;
  onGo: (s: Section) => void;
}) {
  const { picked, pick } = useAccounts();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(anchor, open, close);

  const nowMs = serverNow();
  const { accounts, usageShown } = data;
  const account = pickedAccount(data, picked);
  const main = accounts.find(a => a.accountUuid === data.defaultAccountUuid);
  const all = chipAccounts(accounts, narrow, nowMs);
  const metered = all.shown.length > 0;
  const usage = account && currentUsage(account, nowMs);
  // With all accounts shown, the one new sessions run on is the one whose sign-in matters.
  const meant = account ?? main;
  const warning = meant ? signInNote(meant) : null;
  const trouble = meant && warning ? `, ${account ? '' : `${meant.name}: `}${accountLine(meant, usageShown, nowMs)}` : '';
  const name = account?.name ?? 'All accounts';
  const go = (s: Section) => (): void => { onGo(s); close(); };

  return (
    <div className="acct-anchor" ref={anchor}>
      <button type="button" className="acct" aria-haspopup="dialog" aria-expanded={open} aria-label={`Account, ${name}${trouble}`} onClick={() => setOpen(v => !v)}>
        {account ? <Avatar account={account} />
          : metered ? null
          : narrow ? <Count n={accounts.length} />
          : <span className="avs">{accounts.map(a => <Avatar key={a.accountUuid} account={a} />)}</span>}
        <span className="nm">{name}</span>
        {warning && <span className="dotwarn" aria-hidden="true" />}
        {account ? <ChipMeters meters={metersOf(limitsOf(account, nowMs), '5H', 'WK')} /> : metered && <EachMeter {...all} />}
        <Chevron className="cv" />
      </button>
      {open && (
        <div className="acct-pop" role="dialog" aria-label="Accounts">
          <div className="alist">
            <Row on={!account} avatar={<Count n={accounts.length} />} name="All accounts"
              line={metered ? "Chip shows each account's fuller limit" : 'Shows every session'} limits={null} onPick={() => pick(null)} />
            {accounts.map(a => (
              <Row key={a.accountUuid} on={a === account} avatar={<Avatar account={a} />} name={a.name} line={accountLine(a, usageShown, nowMs)}
                limits={limitsOf(a, nowMs)} onPick={() => pick(a.accountUuid)} />
            ))}
          </div>
          {warning && <p className="acct-warn">{warning}</p>}
          <p className="scope">Applies to Sessions and Usage.</p>
          {usage && usageBars(usage).length > 0 && (
            <>
              <div className="gsep" />
              <div className="usage">{usageBars(usage).map(b => <UsageBar key={b.label} label={b.label} rl={b.rl} windowMs={b.windowMs} />)}</div>
            </>
          )}
          <div className="acct-foot">
            <button type="button" onClick={go('usage')}>Usage detail</button>
            <button type="button" onClick={go('settings')}>Settings</button>
          </div>
        </div>
      )}
    </div>
  );
}

function metersOf(l: AccountLimits | null, fiveHour: string, week: string): Meter[] {
  return [{ short: fiveHour, pct: l?.fiveHour ?? null }, { short: week, pct: l?.week ?? null }].filter((m): m is Meter => m.pct !== null);
}

function EachMeter({ shown, more }: { shown: ChipAccount[]; more: number }) {
  return (
    <span className="meters each">
      {shown.map(({ account, limit }) => (
        <span key={account.accountUuid} className="am">
          <Avatar account={account} />
          <ChipMeter short={limit ? (limit.window === 'week' ? 'WK' : '5H') : ''} pct={limit?.pct ?? null} />
        </span>
      ))}
      {more > 0 && <span className="more">+{more}</span>}
    </span>
  );
}

export function Avatar({ account }: { account: AccountInfo }) {
  return <span className="av" style={{ background: accountFill(account.color) }} aria-hidden="true">{account.badge}</span>;
}

function Count({ n }: { n: number }) {
  return <span className="av" aria-hidden="true">{n}</span>;
}

function Row({ on, avatar, name, line, limits, onPick }: {
  on: boolean;
  avatar: ReactNode;
  name: string;
  line: string;
  limits: AccountLimits | null;
  onPick: () => void;
}) {
  return (
    <button type="button" className={`arow${on ? ' on' : ''}`} aria-pressed={on} onClick={onPick}>
      {avatar}
      <span className="who"><b className="n">{name}</b><small>{line}</small></span>
      {limits && (
        <span className="mm">
          {metersOf(limits, '5h', 'wk').map(m => (
            <span key={m.short}>{m.short}<em><i className={gaugeLevel(m.pct)} style={{ width: `${m.pct}%` }} /></em><b>{m.pct}%</b></span>
          ))}
        </span>
      )}
      <svg className="tick" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10.5l4 4 8-9" /></svg>
    </button>
  );
}
