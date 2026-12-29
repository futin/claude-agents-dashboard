/** The Usage pages while *All accounts* is shown: the accounts with their own limits and forecast, and on Forecast what each spent. There is no figure for
 * all of them together, since every account has its own limit. */
import type { AccountInfo, AccountsResponse, RemovedAccount } from '../../../../shared/types';
import { useAccounts } from '../../hooks/useAccounts';
import { useUsageByAccount } from '../../hooks/useUsageByAccount';
import { accountFill, accountLine, limitsOf, removedAccounts } from '../../lib/accounts';
import { fmtTok, formatResetTime } from '../../lib/format';
import { serverNow } from '../../lib/serverClock';
import type { UsageTab } from '../../lib/settings';
import { forecastOf, tokenShare } from '../../lib/usageAccounts';
import { gaugeLevel } from '../../lib/usageGauge';
import { USAGE_OFF_TEXT, notRecording } from '../../lib/usageRecording';
import { Avatar } from '../AccountSwitcher';
import { RowHead, Sheet } from './Sheet';

const HEADS: Record<UsageTab, { title: string; sub: string }> = {
  forecast: { title: 'Limits by account', sub: 'Pick one for its full forecast' },
  rates: { title: 'Pick an account', sub: 'Each account has its own limit, so what one percent costs is worked out per account' },
  history: { title: 'Pick an account', sub: 'Each account has its own recorded limits' }
};

export function UsageAccounts({ data, tab }: { data: AccountsResponse; tab: UsageTab }) {
  const { pick } = useAccounts();
  const nowMs = serverNow();
  return (
    <div className="up">
      <Sheet>
        <RowHead {...HEADS[tab]} />
        <div className="urows">
          {data.accounts.map(a => <Row key={a.accountUuid} account={a} usageShown={data.usageShown} nowMs={nowMs} onPick={() => pick(a.accountUuid)} />)}
        </div>
      </Sheet>
      {tab === 'forecast' && <Tokens accounts={data.accounts} removed={removedAccounts(data)} />}
    </div>
  );
}

function Row({ account, usageShown, nowMs, onPick }: { account: AccountInfo; usageShown: boolean; nowMs: number; onPick: () => void }) {
  const limits = limitsOf(account, nowMs);
  const forecast = forecastOf(account, usageShown, nowMs);
  return (
    <button type="button" className="urow" onClick={onPick}>
      <span className="id">
        <Avatar account={account} />
        <span><b>{account.name}</b><small>{accountLine(account, usageShown, nowMs)}</small></span>
      </span>
      <Gauge label="5-hour" pct={limits?.fiveHour ?? null} />
      <Gauge label="Week" pct={limits?.week ?? null} />
      <span className="fc"><b className={forecast.out ? 'out' : undefined}>{forecast.head}</b><small>{forecast.sub}</small></span>
    </button>
  );
}

function Gauge({ label, pct }: { label: string; pct: number | null }) {
  if (pct === null) return null;
  return (
    <span className={label === 'Week' ? 'g wk' : 'g'}>
      <span>{label}<b>{pct}%</b></span>
      <span className="u-bar"><span className={`u-fill ${gaugeLevel(pct)}`.trim()} style={{ width: `${pct}%` }} /></span>
    </span>
  );
}

function Tokens({ accounts, removed }: { accounts: AccountInfo[]; removed: RemovedAccount[] }) {
  const { tokens, loading } = useUsageByAccount();
  const shares = tokens ? tokenShare(tokens, accounts, removed) : [];
  const notice = tokens && notRecording(tokens);
  const spent = shares.filter(s => s.tokens > 0);
  return (
    <Sheet>
      <RowHead title="Tokens on this machine, last 7 days" sub="Counted from session transcripts, so claude.ai use is not included" />
      {!tokens && <p className="note">{loading ? 'adding up the tokens…' : 'The token counts could not be read.'}</p>}
      {tokens && spent.length === 0 && <p className="note">No tokens recorded in the last 7 days.</p>}
      {spent.length > 0 && (
        <>
          <div className="share" aria-hidden="true">
            {spent.map(s => <i key={s.key} style={{ width: `${s.pct}%`, background: s.tag ? accountFill(s.tag.color) : 'var(--ink3)' }} />)}
          </div>
          <div className="skey">
            {shares.map(s => (
              <span key={s.key}>
                {s.tag && <span className="atag" aria-hidden="true"><i style={{ background: accountFill(s.tag.color) }}>{s.tag.badge}</i></span>}
                {s.name} <b>{fmtTok(s.tokens)}</b>
              </span>
            ))}
          </div>
        </>
      )}
      {tokens && tokens.fromT !== null && (
        <p className="note">Recorded since {formatResetTime(new Date(tokens.fromT).toISOString())}, so this is less than 7 days.</p>
      )}
      {notice === 'setting' && <p className="note">Usage recording is off, so nothing new is counted.</p>}
      {notice === 'usage-off' && <p className="note">{USAGE_OFF_TEXT}</p>}
    </Sheet>
  );
}
