import { useEffect, useState, type ReactNode } from 'react';

import { AccountsCard } from './AccountsCard';
import { NumberField, Segmented, Select, SettingsBand, SettingsGroup, SettingsRow } from './SettingsRow';
import { useNarrow } from '../../hooks/useNarrow';
import { useAnswerToken } from '../../hooks/useAnswerToken';
import { useRemoteAnswer } from '../../hooks/useRemoteAnswer';
import { useServerSettings } from '../../hooks/useServerSettings';
import { NOTIFY_EVENT_ROWS, USAGE_HIDDEN_NOTE, afkStillGatesRemote, notifyRowState } from '../../lib/notifyRows';
import { useSettings } from '../../hooks/useSettings';
import {
  fireTestNotification, openWebNotifyPrompt, requestWebNotifyPermission, unlockAudio,
  webNotifyPermission, webNotifySupported
} from '../../hooks/useWebNotify';
import {
  FONT_SCALES, LANDING_OPTIONS, LIMITS, REFRESH_CHOICES, THEMES,
  formatInterval, layoutForWidth, layoutOptions,
  type ContentWidth, type DefaultLayout, type Landing,
  type SpawnDefaultEffort, type SpawnDefaultModel
} from '../../lib/settings';
import { GIT_FETCH_OPTIONS } from '../../lib/gitClock';
import { READ_ONLY_TEXT, TOKEN_SETTING } from '../../lib/writeRefusal';
import { SAVE_NOT_ON_DISK_TEXT, distinctRefusals, type SaveRefusal } from '../../lib/serverSettingsSave';
import { postWrite } from '../../lib/postWrite';
import { webNotifyWarning } from '../../lib/webNotify';
import { pushTestText } from '../../lib/pushTest';
import { ANSWER_SECS_MAX, ANSWER_SECS_MIN, IDLE_SECS_MAX } from '../../lib/settingsBounds';
import { MAX_COVERED_ANSWER_SECS, needsHookTimeoutRaise, requiredHookTimeout } from '../../lib/answerWindow';
import { CHAT_MESSAGES_HINT } from '../../lib/textCaps';
import { writeStatusLine } from '../../lib/writeStatus';
import { EFFORTS, MODELS, PERMISSION_MODE_LABEL } from '../../lib/spawnOptions';
import { SUGGESTION_SOURCE_HINT } from '../../lib/composer';
import { LAUNCH_DEFAULT_DESKTOP_MISSING, LAUNCH_DEFAULT_DESKTOP_NOTE, LAUNCH_DEFAULT_HINT } from '../../lib/launchSurface';
import type { LaunchSurface, SuggestionSource } from '../../../../shared/types';

const ON_OFF = [{ value: 'off' as const, label: 'Off' }, { value: 'on' as const, label: 'On' }];

/** A token refusal's line. The token itself is per browser, so it lives on the other page: say where. */
const TOKEN_REFUSED = <>The server refused the request. Set the <b>Answer token</b> under <b>{TOKEN_SETTING}</b> and try again.</>;

function refusalText(refusal: SaveRefusal): ReactNode {
  if ('text' in refusal) return refusal.text;
  if (refusal.kind === 'not-on-disk') return SAVE_NOT_ON_DISK_TEXT;
  return refusal.kind === 'token' ? TOKEN_REFUSED : READ_ONLY_TEXT;
}

/**
 * Why a card's last writes did not land or are not on disk, one warning per reason. `of` holds the refusals of that card's own settings; `drawn` is one the
 * card shows already.
 */
function Refusals({ of, drawn }: { of: readonly (SaveRefusal | null)[]; drawn?: SaveRefusal | null }) {
  return distinctRefusals(of, drawn).map(refusal => (
    <div key={'text' in refusal ? refusal.text : refusal.kind} className="set-warn"><span>⚠</span><span>{refusalText(refusal)}</span></div>
  ));
}

/** Two options, so a segmented pair rather than a select — both fit on the row. */
const WIDTHS: { value: ContentWidth; label: string }[] = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'full', label: 'Fullscreen' }
];

/**
 * The Settings section: two pages, one per storage backend.
 *
 * **Local** is `localStorage['dashboard.settings']` — set again on the next
 * phone or laptop. **Shared** is the server's `.dashboard-settings.json` — the
 * things a separate process (the remote-answer hooks, the push notifier, the
 * usage recorder) has to agree on, so one change shows up on every device. The
 * page *is* the scope: nothing on either mixes the two, which is why the answer
 * token sits under Local › Connection rather than beside the remote-answer
 * switch it unlocks.
 *
 * Which page is showing is itself per-device (`settingsTab`), picked from the
 * tree under Settings in the nav at every width, so it has exactly one control;
 * Usage does the same, see `UsageView`.
 */
export default function SettingsView() {
  const { settings, update, reset } = useSettings();
  const server = useServerSettings();
  const remote = useRemoteAnswer();
  const writeAccessLine = writeStatusLine(remote.state?.origin, remote.state?.writeAccess, server.state?.trustTailnet);
  const [token, setToken] = useAnswerToken();
  const [confirmReset, setConfirmReset] = useState(false);
  const [pushTestResult, setPushTestResult] = useState<string | null>(null);
  const [webTestResult, setWebTestResult] = useState<string | null>(null);
  const [webPermission, setWebPermission] = useState(() => webNotifyPermission());
  /** The browser's permission prompt is open, so `default` is not an answer yet and its warning waits. */
  const [askingWeb, setAskingWeb] = useState(() => openWebNotifyPrompt() !== null);
  const webWarning = askingWeb ? null : webNotifyWarning(settings.notifyBrowser, webPermission);

  async function followWebPrompt(prompt: Promise<NotificationPermission>): Promise<void> {
    setAskingWeb(true);
    setWebPermission(await prompt);
    setAskingWeb(openWebNotifyPrompt() !== null);
  }

  // The prompt does not block the page, so Settings can be left and opened again before it is answered.
  useEffect(() => {
    const open = openWebNotifyPrompt();
    if (open) void followWebPrompt(open);
  }, []);

  const notify = server.state?.notify;
  const scope = settings.settingsTab;
  // Both pages are this one mounted view, so the hook's own read on mount is not repeated by coming back to Shared: a read that failed is sent again here.
  const { load } = server;
  const unread = server.state === null;
  useEffect(() => {
    if (scope === 'shared' && unread) void load();
  }, [scope, unread, load]);
  // The Remote answers switch writes through its own hook, so its refusal is its own too. One at a time, the newest reason first: a failure leaves the
  // flags as they were. A refusal another save of the same card holds as well is drawn once, under the switch.
  const remoteRefusal: SaveRefusal | null = remote.error !== null ? { kind: 'failed', text: remote.error }
    : remote.readOnly ? { kind: 'read-only' }
    : remote.needsToken ? { kind: 'token' }
    : null;
  /**
   * The phone measure drops List and Split from the view picker, and rewrites
   * the setting when it is already one of them — a `<select>` whose value is
   * not among its options renders blank, and a blank control is worse than a
   * moved default. The write is the trade the picker makes openly: this is a
   * per-device setting, and on this device those two shapes do not exist.
   */
  const narrow = useNarrow();
  useEffect(() => {
    const fit = layoutForWidth(settings.defaultLayout, narrow);
    if (fit !== settings.defaultLayout) update({ defaultLayout: fit });
  }, [narrow, settings.defaultLayout, update]);
  /**
   * No `NTFY_TOPIC` on the server, so every switch below would flip, persist and
   * send nothing. Gated rather than hidden: the rows are how you find out the
   * feature exists. Stays false while the settings are still loading — an
   * unanswered fetch is not evidence of a missing topic.
   */
  const pushUnconfigured = !!server.state && !server.state.notifyAvailable;

  /**
   * `.env` settings edited after the server started. It is running on the old
   * values and no other surface says so — a push then goes to the previous topic,
   * ntfy accepts it, and the only symptom is a notification that never arrives.
   * Names only; the server never sends the values (they are credentials).
   */
  const staleEnv = server.state?.staleEnvKeys ?? [];

  // Pushes on, "Only when I'm away" off, yet question/plan still wait for AFK — the hooks gate them before the server sees them (`afkStillGatesRemote`).
  const afkWarning = afkStillGatesRemote({ pushUnconfigured, notify, idleSecs: server.state?.idleSecs });

  /**
   * Both the permission prompt and resuming the AudioContext are gesture-gated,
   * so they have to ride the click that flipped the switch — `unlockAudio` first
   * and un-awaited, because awaiting it would spend the activation before the
   * prompt asks for it. The setting is stored on either way: a denied or
   * dismissed prompt still leaves the beep, and `webNotifyWarning` says so
   * rather than letting the switch read On while being silently impossible.
   */
  async function toggleWebNotify(on: boolean): Promise<void> {
    update({ notifyBrowser: on });
    if (!on) return;
    void unlockAudio();
    await followWebPrompt(requestWebNotifyPermission());
  }

  async function sendTestNotification(): Promise<void> {
    setWebTestResult('sending…');
    setWebTestResult(await fireTestNotification());
    setWebPermission(webNotifyPermission());
  }

  /**
   * An off switch, a missing topic and a dropped packet all look identical from
   * here, so the server reports what it actually did rather than the button
   * pretending. The one honest answer to "is this working?" is to fire one.
   */
  async function sendTestPush(): Promise<void> {
    setPushTestResult('sending…');
    setPushTestResult(pushTestText(await postWrite('/api/notify/test', { token })));
  }


  if (scope === 'shared') {
    return (
      <div className="set">
        <SettingsBand
          scope="shared"
          title="Settings · Shared"
          sub="Stored by the dashboard server. One change here shows up on every device, and steers the hooks that run outside any browser."
        />
        {/* Every server-backed control below is drawn only once the server's settings are read; this says why they are missing. */}
        {server.loadFailed && (
          <div className="set-warn">
            <span>⚠</span>
            <span>
              Couldn’t read the server’s settings, so these controls are hidden rather than shown with values the server may not hold.
              Reopen this page to retry.
            </span>
          </div>
        )}

        {/* About the whole settings file, so it is here and not in a card: it is all a reload or another device sees of a save that is not on disk. */}
        {server.state?.persisted === false && (
          <div className="set-warn">
            <span>⚠</span>
            <span>The last change couldn't be written to disk — settings changed here hold until the server restarts.</span>
          </div>
        )}

        {/* Hand-balanced: the nine push rows on their own, the shorter
            cards stacked beside them. */}
        <div className="set-cols">
          <div className="set-col">
            <AccountsCard />

            {/* Server-backed, hence Shared: the policy lives on the server and
                the server sends, so nothing here depends on a tab being open.
                This is the app's only way of telling you something needs you
                when you are not looking at the dashboard. */}
            <SettingsGroup title="Push notifications" sub="Sent by the server through ntfy — arrives with the browser closed">
              <SettingsRow
                name="Send push notifications"
                hint={
                  pushUnconfigured
                    ? 'Unavailable until ntfy is configured on the server.'
                    : 'Pushes to your phone through ntfy, so alerts arrive with the browser closed. Tapping one opens that session’s chat.'
                }
              >
                {notify && (
                  <Segmented
                    value={notify.enabled ? 'on' : 'off'}
                    options={ON_OFF}
                    disabled={pushUnconfigured}
                    onChange={v => void server.saveNotify({ enabled: v === 'on' })}
                  />
                )}
              </SettingsRow>

              {/* The one thing the server can check for free: whether a topic is set at
                  all. Whether a phone is actually subscribed to it is unknowable from
                  here — that is what the test push at the bottom is for. */}
              {pushUnconfigured && (
                <div className="set-warn">
                  <span>⚠</span>
                  <span>
                    No ntfy topic on the server, so nothing below can send. Set{' '}
                    <code>NTFY_TOPIC</code> in <code>.env</code> and restart it. Treat the topic as a
                    secret — it is both the address and the credential, so anyone who learns it can
                    read your notifications and publish to your phone. Set{' '}
                    <code>DASHBOARD_PUBLIC_URL</code> too, or tapping a push won’t open this dashboard.
                  </span>
                </div>
              )}

              {NOTIFY_EVENT_ROWS.map(row => {
                // Unread: no note for the hint, and the control below is not drawn at all.
                const state = server.state ? notifyRowState(row.key, server.state) : { disabled: false, note: null };
                return (
                  <SettingsRow key={row.key} name={row.name} hint={state.note ?? row.hint}>
                    {notify && (
                      <Segmented
                        value={notify.events[row.key] ? 'on' : 'off'}
                        options={ON_OFF}
                        disabled={state.disabled}
                        onChange={v => void server.saveNotify({ events: { [row.key]: v === 'on' } })}
                      />
                    )}
                  </SettingsRow>
                );
              })}

              <SettingsRow
                name="Only while accepting remote answers"
                hint="Ties pushes to the Remote answers switch, so one toggle covers both."
              >
                {notify && (
                  <Segmented
                    value={notify.requireRemoteAnswer ? 'on' : 'off'}
                    options={ON_OFF}
                    disabled={pushUnconfigured}
                    onChange={v => void server.saveNotify({ requireRemoteAnswer: v === 'on' })}
                  />
                )}
              </SettingsRow>

              <SettingsRow
                name="Only when I'm away"
                hint={`No push until you've been away from the keyboard for ${server.state?.idleSecs ?? 60}s — the same threshold the remote-answer hooks use.`}
              >
                {notify && (
                  <Segmented
                    value={notify.requireAfk ? 'on' : 'off'}
                    options={ON_OFF}
                    disabled={pushUnconfigured}
                    onChange={v => void server.saveNotify({ requireAfk: v === 'on' })}
                  />
                )}
              </SettingsRow>

              {afkWarning && (
                <div className="set-warn">
                  <span>⚠</span>
                  <span>
                    Off here, but <b>Question waiting</b> and <b>Plan waiting for review</b> still only
                    push once you are away. Those two are sent when the remote-answer hook hands the
                    question to the dashboard, and that hook stops at the desk on its own: under{' '}
                    <b>{server.state?.idleSecs ?? 60}s</b> of idle it gives the question to the terminal
                    dialog instead, so there is nothing here to push about. Set <b>Away after</b> to 0 to
                    drop that gate too. <b>Permission dialog open</b> and <b>Task finished</b> have no
                    such gate and push whenever they fire.
                  </span>
                </div>
              )}

              <SettingsRow
                name="Only in auto permission modes"
                hint="Limits pushes to sessions running as auto, bypassPermissions or dontAsk. Older CLIs don't report the mode, so permission-dialog pushes stop too."
              >
                {notify && (
                  <Segmented
                    value={notify.requireAutoMode ? 'on' : 'off'}
                    options={ON_OFF}
                    disabled={pushUnconfigured}
                    onChange={v => void server.saveNotify({ requireAutoMode: v === 'on' })}
                  />
                )}
              </SettingsRow>

              {staleEnv.length > 0 && (
                <div className="set-warn">
                  <span>⚠</span>
                  <span>
                    <b>{staleEnv.join(', ')}</b> changed in <code>.env</code> after this server started.
                    Config is read once, at startup, so it is still using the old value. A changed topic
                    is the quiet case: the push goes to the previous topic, ntfy accepts it, and nothing
                    arrives. <b>Restart the server</b> to pick the new value up.
                  </span>
                </div>
              )}

              <SettingsRow
                name="Test push"
                hint={
                  pushTestResult ??
                  (pushUnconfigured
                    ? 'Nothing to send to until NTFY_TOPIC is set.'
                    : 'Sends one push right now, ignoring every switch above, and waits for ntfy’s answer before saying what happened. Only your phone can confirm the last step.')
                }
              >
                <button disabled={pushUnconfigured} onClick={() => void sendTestPush()}>Send test push</button>
              </SettingsRow>
              <Refusals of={[server.refusalOf('notify')]} />
            </SettingsGroup>
          </div>

          <div className="set-col">
            <SettingsGroup title="Remote answers" sub="Questions wait here instead of the terminal while you are away">
              <SettingsRow
                name="Remote answers"
                hint={
                  remote.state && !remote.state.available
                    ? <>Disabled by <code>REMOTE_ANSWER=false</code> in the server config — a UI toggle can’t override the kill switch.</>
                    : 'On, a question asked while you are away from the keyboard waits here instead of the terminal. At your desk it still goes straight to the terminal.'
                }
              >
                {remote.state && (
                  <Segmented
                    value={remote.state.available && remote.state.enabled ? 'on' : 'off'}
                    options={ON_OFF}
                    onChange={v => {
                      if (!remote.state?.available || remote.busy) return;
                      if ((v === 'on') !== remote.state.enabled) void remote.toggle();
                    }}
                  />
                )}
              </SettingsRow>
              <Refusals of={[remoteRefusal]} />

              {server.state && (
                <>
                  <SettingsRow
                    name="Away after"
                    hint="Keyboard and mouse idle before you count as away from the desk. Below it a question goes straight to the terminal dialog — and no question or plan push is sent, whatever the push switches say. 0 skips the check entirely."
                  >
                    <NumberField
                      value={server.state.idleSecs}
                      min={0}
                      max={IDLE_SECS_MAX}
                      unit="sec"
                      onCommit={idleSecs => void server.save({ idleSecs })}
                    />
                    {server.isSaving('idleSecs') && <span className="set-saving">saving…</span>}
                  </SettingsRow>
                  {server.state.idleOverride && (
                    <div className="set-warn">
                      <span>⚠</span>
                      <span>
                        This is being overridden. <code>CLAUDE_DASHBOARD_IDLE_SECS={server.state.idleOverride.value}</code>{' '}
                        {server.state.idleOverride.source === 'settings.json'
                          ? <>is set in the <code>env</code> block of <code>{server.state.idleOverride.path}</code>, and the hooks read that first.</>
                          : <>is exported in the shell, and the hooks read that first.</>}
                        {' '}Remove it for the value above to take effect. The dashboard won’t edit that file for you.
                      </span>
                    </div>
                  )}
                  <SettingsRow
                    name="Answer window"
                    hint="How long a question or plan stays answerable here before it gives up and the terminal dialog appears instead. Applies from the moment it is asked."
                  >
                    <NumberField
                      value={server.state.answerSecs}
                      min={ANSWER_SECS_MIN}
                      max={ANSWER_SECS_MAX}
                      unit="sec"
                      onCommit={answerSecs => void server.save({ answerSecs })}
                    />
                    {server.isSaving('answerSecs') && <span className="set-saving">saving…</span>}
                  </SettingsRow>
                  {server.state.answerOverride && (
                    <div className="set-warn">
                      <span>⚠</span>
                      <span>
                        This is being overridden. <code>CLAUDE_DASHBOARD_ANSWER_TIMEOUT={server.state.answerOverride.value}</code>{' '}
                        {server.state.answerOverride.source === 'settings.json'
                          ? <>is set in the <code>env</code> block of <code>{server.state.answerOverride.path}</code>, and the hooks read that first.</>
                          : <>is exported in the shell, and the hooks read that first.</>}
                        {' '}Remove it for the value above to take effect. The dashboard won’t edit that file for you.
                      </span>
                    </div>
                  )}
                  {needsHookTimeoutRaise(server.state.answerSecs) && (
                    <div className="set-warn">
                      <span>⚠</span>
                      <span>
                        Above {MAX_COVERED_ANSWER_SECS}s the CLI kills the hook before the window closes, unless you also raise{' '}
                        <code>timeout</code> on the hook entry in <code>~/.claude/settings.json</code> to at least{' '}
                        <code>{requiredHookTimeout(server.state.answerSecs)}</code>. Until then it falls back to the terminal dialog early.
                      </span>
                    </div>
                  )}
                </>
              )}
              <Refusals of={[server.refusalOf('idleSecs'), server.refusalOf('answerSecs')]} drawn={remoteRefusal} />
            </SettingsGroup>

            <SettingsGroup title="Write access" sub="Who may change things without the answer token">
              <SettingsRow
                name="Trust tailnet devices"
                hint="Writes from any device on your tailnet need no token, tagged devices and users this machine is shared with included. Lookout reaches the dashboard over the tailnet, so with this off it needs its token."
              >
                {server.state && (
                  <Segmented
                    value={server.state.trustTailnet ? 'on' : 'off'}
                    options={ON_OFF}
                    onChange={v => void server.save({ trustTailnet: v === 'on' })}
                  />
                )}
              </SettingsRow>
              <Refusals of={[server.refusalOf('trustTailnet')]} />
            </SettingsGroup>

            <SettingsGroup title="Usage forecast" sub="Feeds the weekly projection on the Usage page">
              <SettingsRow
                name="Record usage history"
                hint={server.state && !server.state.usageAvailable
                  ? USAGE_HIDDEN_NOTE
                  : 'Samples your account usage to disk so the weekly forecast can learn which hours you actually work. While on, the server contacts Anthropic about once a minute even with no browser open. Needs ~2 weeks of data before the forecast improves.'}
              >
                {server.state && (
                  <Segmented
                    value={server.state.recordUsageHistory ? 'on' : 'off'}
                    options={ON_OFF}
                    disabled={!server.state.usageAvailable}
                    onChange={v => void server.save({ recordUsageHistory: v === 'on' })}
                  />
                )}
              </SettingsRow>
              <Refusals of={[server.refusalOf('recordUsageHistory')]} />
            </SettingsGroup>

            <SettingsGroup title="Git fetch" sub="How Management › Git learns what landed on origin">
              <SettingsRow
                name="Auto-fetch"
                hint={'Runs git fetch origin for each pinned repo on this interval, only while a Git view is open on some device. Never pulls, never asks for a password or passphrase: a repo that needs one shows "needs auth".'}
              >
                {server.state && (
                  <Segmented
                    value={server.state.gitFetchSecs}
                    options={GIT_FETCH_OPTIONS}
                    className="git-fetch-seg"
                    onChange={v => void server.save({ gitFetchSecs: v })}
                  />
                )}
              </SettingsRow>
              <Refusals of={[server.refusalOf('gitFetchSecs')]} />
            </SettingsGroup>

            <SettingsGroup title="New sessions" sub="Where the launch form opens a session unless you pick otherwise">
              <SettingsRow
                name="New sessions open in"
                hint={`${LAUNCH_DEFAULT_HINT} ${remote.state?.desktopAvailable === true ? LAUNCH_DEFAULT_DESKTOP_NOTE : LAUNCH_DEFAULT_DESKTOP_MISSING}`}
              >
                {server.state && (
                  <Select
                    value={server.state.launchSurfaceDefault}
                    onChange={e => void server.save({ launchSurfaceDefault: e.target.value as LaunchSurface })}
                  >
                    <option value="dashboard">Dashboard</option>
                    <option value="desktop">Desktop</option>
                  </Select>
                )}
              </SettingsRow>
              <SettingsRow name="Reply suggestion" hint={SUGGESTION_SOURCE_HINT}>
                {server.state && (
                  <Select
                    value={server.state.suggestionSource}
                    onChange={e => void server.save({ suggestionSource: e.target.value as SuggestionSource })}
                  >
                    <option value="off">Off</option>
                    <option value="echo">Echo the closing question</option>
                    <option value="marker">Model-written marker</option>
                  </Select>
                )}
              </SettingsRow>
              <Refusals of={[server.refusalOf('launchSurfaceDefault'), server.refusalOf('suggestionSource')]} />
            </SettingsGroup>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="set">
      <SettingsBand
        scope="local"
        title="Settings · Local"
        sub="Kept in this browser's storage and never sent anywhere. A phone on the desk and the laptop each keep their own — set these again on the next device."
      />

      <div className="set-cols">
        <div className="set-col">
          <SettingsGroup title="Display" sub="How the board looks in this browser">
            <SettingsRow
              name="Theme"
              hint={THEMES.find(t => t.id === settings.theme)?.hint}
              below={
                <div className="set-themes">
                  {THEMES.map(t => (
                    <button
                      key={t.id}
                      className={t.id === settings.theme ? 'set-theme on' : 'set-theme'}
                      aria-pressed={t.id === settings.theme}
                      onClick={() => update({ theme: t.id })}
                    >
                      {/* The attribute gives the three bars that theme's own tokens, so the preview cannot drift from the theme. */}
                      <span className="set-swatch" data-theme={t.id}><i /><i /><i /></span>
                      <span className="set-theme-name">{t.label}</span>
                    </button>
                  ))}
                </div>
              }
            />

            <SettingsRow name="Density" hint="Compact tightens row padding and spacing — more sessions per screen.">
              <Segmented
                value={settings.density}
                options={[{ value: 'comfortable' as const, label: 'Comfortable' }, { value: 'compact' as const, label: 'Compact' }]}
                onChange={density => update({ density })}
              />
            </SettingsRow>

            <SettingsRow name="Text size" hint="Scales the whole board, not just type.">
              <Segmented
                value={settings.fontScale}
                options={FONT_SCALES.map(v => ({ value: v, label: `${v}%` }))}
                onChange={fontScale => update({ fontScale })}
              />
            </SettingsRow>

            <SettingsRow
              name="Content width"
              hint="Fixed keeps the drawn measure — 820px, or 1280px where a section has two columns. Fullscreen drops the cap and lets every section span the window."
            >
              <Segmented
                value={settings.contentWidth}
                options={WIDTHS}
                onChange={contentWidth => update({ contentWidth })}
              />
            </SettingsRow>

            <SettingsRow name="Opens on" hint="Which section this browser lands on when you load the page.">
              <Select value={settings.landing} onChange={e => update({ landing: e.target.value as Landing })}>
                {LANDING_OPTIONS.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
              </Select>
            </SettingsRow>

            <SettingsRow
              name="Default session view"
              hint={narrow
                ? 'Which shape the Sessions list opens in. Last used reopens whatever the toolbar\'s switcher was left on; pick a shape instead and every load comes back to it, however you switched around in between. List and Split are not offered at this width — neither fits a phone.'
                : 'Which of the five shapes the Sessions list opens in. Last used reopens whatever the toolbar\'s switcher was left on; pick a shape instead and every load comes back to it, however you switched around in between.'}
            >
              <Select
                value={settings.defaultLayout}
                onChange={e => update({ defaultLayout: e.target.value as DefaultLayout })}
              >
                {layoutOptions(narrow).map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
              </Select>
            </SettingsRow>

            <SettingsRow
              name="Chat messages"
              hint={CHAT_MESSAGES_HINT}
            >
              <Segmented
                value={settings.chatFullText ? 'full' : 'cut'}
                options={[{ value: 'cut' as const, label: 'Truncated' }, { value: 'full' as const, label: 'Full' }]}
                onChange={v => update({ chatFullText: v === 'full' })}
              />
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title="New sessions" sub="Preselected in the launch panel; override per launch">
            <SettingsRow
              name="Default model"
              hint="Preselected in the launch panel's model picker. “CLI default” sends no --model flag, letting Claude Code pick. You can still override it per launch."
            >
              <Select
                value={settings.spawnDefaultModel}
                onChange={e => update({ spawnDefaultModel: e.target.value as SpawnDefaultModel })}
              >
                <option value="">CLI default</option>
                {MODELS.map(m => <option key={m} value={m}>{m}</option>)}
              </Select>
            </SettingsRow>

            <SettingsRow
              name="Default effort"
              hint="Preselected in the launch panel's effort picker. “CLI default” sends no --effort flag."
            >
              <Select
                value={settings.spawnDefaultEffort}
                onChange={e => update({ spawnDefaultEffort: e.target.value as SpawnDefaultEffort })}
              >
                <option value="">CLI default</option>
                {EFFORTS.map(f => <option key={f} value={f}>{f}</option>)}
              </Select>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title="Git Sync" sub="Used by the Sync button on Management › Git; no launch sheet">
            <SettingsRow name="Model" hint="“CLI default” sends no --model flag. Separate from New sessions, so a sync can run on a cheaper model.">
              <Select value={settings.syncModel} onChange={e => update({ syncModel: e.target.value as SpawnDefaultModel })}>
                <option value="">CLI default</option>
                {MODELS.map(m => <option key={m} value={m}>{m}</option>)}
              </Select>
            </SettingsRow>

            <SettingsRow name="Effort" hint="“CLI default” sends no --effort flag.">
              <Select value={settings.syncEffort} onChange={e => update({ syncEffort: e.target.value as SpawnDefaultEffort })}>
                <option value="">CLI default</option>
                {EFFORTS.map(f => <option key={f} value={f}>{f}</option>)}
              </Select>
            </SettingsRow>

            {/* Read-only: the host decides these two, so the card says where each comes from instead of offering a control that would not hold. */}
            <SettingsRow name="Permission mode" hint="Set on the host by SYNC_PERMISSION_MODE in .env, capped by SPAWN_MAX_PERMISSION.">
              <span className="set-fixed">{remote.state?.syncPermissionMode ? PERMISSION_MODE_LABEL[remote.state.syncPermissionMode] : '—'}</span>
            </SettingsRow>

            <SettingsRow name="Remote control" hint="Follows Remote answers under Shared, so a sync can be answered from the phone exactly when the dashboard can.">
              <span className="set-fixed">{remote.state ? (remote.state.remoteAnswer ? 'On' : 'Off') : '—'}</span>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title="Reset" sub="Local only — the server and ~/.claude are untouched">
            <SettingsRow
              name="Reset this browser"
              hint="Puts every Local setting back to its default and clears saved filters, sort, the chat filter and the Claude Configs pane state. Keeps the answer token. Doesn’t touch the server or anything in ~/.claude."
            >
              {confirmReset ? (
                <>
                  <button className="set-danger" onClick={() => { reset(); setConfirmReset(false); }}>
                    Confirm reset
                  </button>
                  <button onClick={() => setConfirmReset(false)}>Cancel</button>
                </>
              ) : (
                <button className="set-danger" onClick={() => setConfirmReset(true)}>Reset…</button>
              )}
            </SettingsRow>
          </SettingsGroup>
        </div>

        <div className="set-col">
          <SettingsGroup title="Live data" sub="How hard this browser polls the transcripts">
            <SettingsRow
              name="Refresh rate"
              hint="How often the sessions list, subagent detail and open chat re-read the transcripts. Faster costs more disk reads, not tokens."
            >
              <Select
                value={settings.refreshMs}
                onChange={e => update({ refreshMs: Number(e.target.value) })}
              >
                {REFRESH_CHOICES.map(ms => (
                  <option key={ms} value={ms}>every {formatInterval(ms)}</option>
                ))}
              </Select>
            </SettingsRow>

            <SettingsRow
              name="Sessions shown"
              hint="Most-recently-active first. Each one costs a transcript tail-read per refresh, so this is the knob that matters on a slow link."
            >
              <NumberField
                value={settings.maxSessions}
                min={LIMITS.maxSessions.min}
                max={LIMITS.maxSessions.max}
                unit="rows"
                onCommit={maxSessions => update({ maxSessions })}
              />
            </SettingsRow>

            <SettingsRow name="Lookback" hint="Ignore sessions whose transcript hasn't changed in this long.">
              <NumberField
                value={settings.lookbackHours}
                min={LIMITS.lookbackHours.min}
                max={LIMITS.lookbackHours.max}
                unit="hours"
                onCommit={lookbackHours => update({ lookbackHours })}
              />
            </SettingsRow>

            <SettingsRow name="Active window" hint={'A session counts as "recent" if its last message is newer than this. Drives working vs idle.'}>
              <NumberField
                value={settings.activeWindowMin}
                min={LIMITS.activeWindowMin.min}
                max={LIMITS.activeWindowMin.max}
                unit="min"
                onCommit={activeWindowMin => update({ activeWindowMin })}
              />
            </SettingsRow>
          </SettingsGroup>

          {/* Local, and narrow on purpose: a session spawned from the dashboard
              has no terminal in front of it, so it is the one class with no
              desk-side channel at all. Absent entirely where `Notification`
              does not exist (iOS in a tab) — a switch that reads On while
              nothing can fire was the bug that got the old alerts layer deleted. */}
          {webNotifySupported() && (
            <SettingsGroup title="Notify this browser" sub="For sessions launched from the dashboard — they have no terminal">
              <SettingsRow
                name="Notify this browser"
                hint="An OS banner and one beep when a session launched from here — the ones carrying the dashboard pill — has a question, a plan waiting for review, or an open reply window. Nothing else announces those: there is no terminal in front of them. Only fires while this tab is open on Sessions."
              >
                <Segmented
                  value={settings.notifyBrowser ? 'on' : 'off'}
                  options={ON_OFF}
                  onChange={v => void toggleWebNotify(v === 'on')}
                />
              </SettingsRow>

              {webWarning && (
                <div className="set-warn">
                  <span>⚠</span>
                  <span>{webWarning}</span>
                </div>
              )}

              <SettingsRow
                name="Test notification"
                hint={
                  webTestResult ??
                  'Fires one banner and one beep right now, ignoring the switch above, and says what the browser did with each.'
                }
              >
                <button onClick={() => void sendTestNotification()}>Send test notification</button>
              </SettingsRow>
            </SettingsGroup>
          )}

          <SettingsGroup title="Connection" sub="How this browser talks to the server">
            {writeAccessLine && <SettingsRow name="This device" hint={writeAccessLine} />}
            <SettingsRow
              name="Answer token"
              hint={<>Only needed when the status line above says so, or when the server runs with <code>ANSWER_TOKEN</code> set and shows none. Stored in this browser and sent with every write.</>}
            >
              <input
                type="text"
                value={token}
                placeholder="none"
                onChange={e => setToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </SettingsRow>
          </SettingsGroup>
        </div>
      </div>
    </div>
  );
}
