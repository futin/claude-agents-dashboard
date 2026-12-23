import { useAccounts } from '../../hooks/useAccounts';
import { useSettings } from '../../hooks/useSettings';
import { pickedAccount, signInNote, switchable } from '../../lib/accounts';
import { USAGE_TAB_OPTIONS, type UsageTab } from '../../lib/settings';
import { Band } from './Sheet';
import { UsageAccounts } from './UsageAccounts';
import { UsageHistory } from './UsageHistory';
import { UsageProfile } from './UsageProfile';
import { UsageRates } from './UsageRates';

/**
 * The Usage section — what the dashboard has learned about your account usage,
 * and what it predicts from it.
 *
 * Its own rail entry rather than a block inside Analytics: Analytics is about
 * *sessions* (the `/kaizen` report cards), and this is about the *account*. They
 * share no data, no endpoint and no cadence — Analytics re-reads transcripts,
 * this reads a profile that moves once a week.
 *
 * **Sub-views rather than a stack.** Each tab runs to several sheets on its own,
 * so stacking them would bury whichever one you did not come for behind a
 * scroll. Only the active sub-view mounts, which also means each one's
 * single-fetch-per-mount hook fires exactly when its tab is opened — not on
 * every visit to the section.
 *
 * The choice persists per device through the same localStorage settings the
 * rest of the app uses: the phone on the desk tends to sit on one of these and
 * the laptop on the other.
 *
 * **The switch lives in the nav, not on the page.** These are three views of the
 * section, which makes them navigation: they are the tree under Usage in
 * `SideRail`, on the desktop rail and in the phone menu alike. The page used to
 * carry a phone-only copy of it, from when the phone nav was a horizontal strip
 * that could not draw a tree; the menu draws one, so there is one control.
 *
 * Default export → its own lazy chunk, like every section but Sessions.
 */

const SUBS: Record<UsageTab, string> = {
  forecast: 'The duty cycle behind the weekly projection in the header · recorded on this '
    + 'machine, folded weekly',
  rates: 'What one percent of the 5-hour window costs, per model · measured on this machine only',
  history: '5-hour and weekly utilization as recorded on this machine · gaps are time nothing was recording'
};

const ACCOUNT_SUB = 'Only this account\'s sessions and limits';
const ALL_SUB = 'Each account has its own limits and its own reset times';

const VIEWS = { forecast: UsageProfile, rates: UsageRates, history: UsageHistory } satisfies Record<UsageTab, unknown>;

export default function UsageView() {
  const { settings } = useSettings();
  const { data, asked, picked } = useAccounts();
  const tab = settings.usageTab;
  const account = pickedAccount(data, picked) ?? undefined;
  const all = !account && switchable(data) ? data : null;
  const forecastSub = account ? ACCOUNT_SUB : all ? ALL_SUB : SUBS.forecast;
  const warning = account && signInNote(account);
  const label = USAGE_TAB_OPTIONS.find(t => t.value === tab)?.label ?? tab;
  const View = VIEWS[tab];

  return (
    <div className="usage-section">
      <Band title={['Usage', label, account?.name].filter(Boolean).join(' · ')} sub={tab === 'forecast' ? forecastSub : SUBS[tab]} />
      {warning && <p className="usg-warn">{warning}</p>}
      {/* Keyed by account: a switch starts from nothing, so no number of the one before can stand under the new name. */}
      {all ? <UsageAccounts data={all} tab={tab} /> : asked && <View key={account?.accountUuid ?? ''} account={account} />}
    </div>
  );
}
