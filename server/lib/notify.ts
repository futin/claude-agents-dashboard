/**
 * notify.ts — server-sent ntfy pushes for "a session needs you".
 *
 * Why the server sends rather than the hooks: three of the four events already
 * arrive here as hook POSTs (`/api/questions/wait`, `/api/plans/wait`,
 * `/api/permissions/notify`), each at the moment it happens and with the
 * granularity the user picks events at. Delivering from here keeps the whole
 * policy in one testable place instead of re-implementing it in four shell
 * scripts — which is exactly what this replaces.
 *
 * Why this and not in-browser notifications: WebKit exposes no `Notification`
 * API in a tab at all (Safari *and* Chrome-on-iOS), so a browser alert could
 * never reach an iPhone — the device most likely to be watching this. The
 * dashboard used to ship one anyway, alongside a beep and a tab-title count, and
 * it was deleted once this landed: on a Mac it merely repeated the CLI's own
 * notification, and on iOS it did nothing. ntfy already holds a native push
 * connection; the dashboard only has to decide when to publish. This is now the
 * *only* channel that reaches you when you are not looking at the dashboard.
 *
 * Which *device* it reaches is a second question, answered by `NTFY_TOPIC_DESK`:
 * with one set, a push raised while you are at the keyboard goes to a topic a
 * browser on this machine is subscribed to instead. The desk push carries no deep
 * link — tapping it only dismisses (see {@link deskClickUrl}). Exclusive, and off
 * unless that topic is set.
 *
 * It stays zero-dependency (`node:http` or `node:https`, by the scheme of
 * `NTFY_SERVER`), fire-and-forget, and can never fail or delay the request that
 * triggered it. A push that was not delivered leaves one line in the server's
 * output ({@link sendPush}).
 *
 * See `docs/subsystems/push-notify.md`.
 */

import http from 'node:http';
import https from 'node:https';
import type { ClientRequest } from 'node:http';

import { getState } from './remoteState.js';
import { findTranscript, projectsRoot } from './scan.js';
import { buildSessionRowAsync } from './session-row.js';
import { atDesk, readIdleSecs, type IdleReading } from './idle.js';
import { readReply } from './http-reply.js';
import { getSettings } from './settings.js';
import { staleEnvKeys } from './config.js';
import type { Config } from './config.js';
import type { DeepLinkView, NotifyEvent, NotifyPolicy, NotifyTestResponse, RoutineRun } from '../../shared/types.js';
import type { UsageAlertKind } from './usage-alerts.js';

/**
 * Permission modes that count as "running unattended".
 *
 * Deliberately duplicated from `MODES` in `scripts/remote-decision-hook.sh`
 * rather than shared: one is TypeScript and the other is bash, and three words
 * of rule is not worth coupling a shell script to a module. Change one, change
 * the other — `test/guards/auto-modes.test.ts` fails until both match.
 */
export const AUTO_MODES: ReadonlySet<string> = new Set(['auto', 'bypassPermissions', 'dontAsk']);

export interface PredicateContext {
  /** `remoteState.getState().remoteAnswer` — the env gate AND the UI toggle. */
  remoteAnswer: boolean;
  /** `settings.idleSecs` — the same threshold the remote-answer hooks use. */
  thresholdSecs: number;
  /** From the hook payload. Absent on paths that cannot see it. */
  permissionMode?: string;
  /**
   * Seconds since the last HID event, or null when unreadable. A thunk, not a
   * value: reading it spawns `ioreg`, and the whole point of the clause order
   * below is that a policy without `requireAfk` never pays for that. The real
   * reader answers a promise; a synchronous test fake is accepted as is.
   */
  readIdle: () => IdleReading;
}

/**
 * The policy's four free clauses, in order: master switch, event checkbox,
 * `requireRemoteAnswer`, `requireAutoMode`. Synchronous and never reads idle, so
 * the unattended pushes — which force `requireAfk` off — decide without waiting.
 */
export function notifyGateOpen(
  event: NotifyEvent,
  policy: NotifyPolicy,
  ctx: Pick<PredicateContext, 'remoteAnswer' | 'permissionMode'>
): boolean {
  if (!policy.enabled) return false;
  if (!policy.events[event]) return false;
  if (policy.requireRemoteAnswer && !ctx.remoteAnswer) return false;
  if (policy.requireAutoMode && !AUTO_MODES.has(ctx.permissionMode ?? '')) return false;
  return true;
}

/** The `requireAfk` clause alone — the one clause that reads idle. */
async function afkClausePasses(policy: NotifyPolicy, ctx: PredicateContext): Promise<boolean> {
  if (!policy.requireAfk) return true;
  const idle = await ctx.readIdle();
  // Unreadable (Docker, non-macOS) → push anyway. Failing silent here would
  // reintroduce the missed-notification bug this feature exists to fix, and a
  // wrong guess costs one extra push rather than a hidden dialog — which is
  // why this fails the opposite way to `ask-remote-hook.sh`.
  return !(idle !== null && idle < ctx.thresholdSecs);
}

/**
 * The whole policy: {@link notifyGateOpen}, then the `requireAfk` clause. The
 * clauses short-circuit, so `readIdle` is called only when every free check has
 * already passed.
 */
export async function shouldNotify(event: NotifyEvent, policy: NotifyPolicy, ctx: PredicateContext): Promise<boolean> {
  return notifyGateOpen(event, policy, ctx) && afkClausePasses(policy, ctx);
}

/* -------------------------------------------------- delivery */

/**
 * What reaches ntfy. Deliberately has no field that could carry work content —
 * `click` is the single exception, and carries only a session id and this
 * dashboard's own address so the notification can be tapped through.
 */
export interface NotifyPayload {
  title: string;
  body: string;
  tags: string;
  /** Tap-through URL, or '' when no public URL is configured. */
  click: string;
  /**
   * Which ntfy topic to publish to. Absent means `config.ntfyTopic` — the phone.
   *
   * On the payload rather than as a second `Sender` argument on purpose: that
   * keeps the `Sender` type unchanged, and `setSender` is the seam every
   * delivery test uses.
   */
  topic?: string;
}

/**
 * What a transport can report back about one delivery.
 *
 * `sendTest` answers the page with it; every real send only prints a failure
 * ({@link sendPush}), because a notification must never delay or fail the request
 * that triggered it.
 */
export interface SendResult {
  ok: boolean;
  /** HTTP status, or `0` when the request never got an answer — DNS, TLS, offline, timeout. */
  status: number;
  /** Why it failed, in the server's own words. Empty on success. */
  detail: string;
}

/**
 * A transport. Returning nothing is the fire-and-forget contract — the test
 * button then falls back to reporting only that the send was attempted.
 */
export type Sender = (payload: NotifyPayload, config: Config) => void | Promise<SendResult>;

/** One phrase per event, the session push's body line. The only prose the user receives. */
const PHRASE: Record<NotifyEvent, string> = {
  question: 'Question waiting',
  plan: 'Plan waiting for review',
  permission: 'Permission dialog open',
  stop: 'Task finished',
  'routine-failed': 'routine failed',
  'tick-capped': 'backlog tick blocked',
  'usage-limit': '5-hour limit reached',
  'usage-reset': '5-hour limit reset'
};

const TAGS: Record<NotifyEvent, string> = {
  question: 'question',
  plan: 'clipboard',
  permission: 'lock',
  stop: 'white_check_mark',
  'routine-failed': 'warning',
  'tick-capped': 'hourglass',
  'usage-limit': 'no_entry',
  'usage-reset': 'arrows_counterclockwise'
};

/**
 * The `StopFailure` hook's `error` value → the label its push names. The CLI enum, measured on 2.1.333 (2026-12-03); `unknown` and any value not
 * listed fall to `API error` in {@link failurePhrase}.
 */
const FAILURE_LABELS: Record<string, string> = {
  rate_limit: 'rate limit',
  overloaded: 'API overloaded',
  server_error: 'API server error',
  authentication_failed: 'auth failed',
  oauth_org_not_allowed: 'auth failed',
  account_on_hold: 'account on hold',
  verification_required: 'verification required',
  billing_error: 'billing error',
  invalid_request: 'invalid request',
  model_not_found: 'model not found',
  max_output_tokens: 'output token limit',
  cloud_credential_error: 'cloud credentials'
};

/**
 * The body line of a failed turn's push: `Turn failed — <label>`. The input is only ever a lookup key — it never appears in the output, so whatever
 * a hook sends cannot reach the phone. `Object.hasOwn` keeps `__proto__` and `constructor` from resolving through the prototype.
 */
export function failurePhrase(kind: string): string {
  return `Turn failed — ${Object.hasOwn(FAILURE_LABELS, kind) ? FAILURE_LABELS[kind] : 'API error'}`;
}

/** From the request to the end of ntfy's reply. */
const SEND_TIMEOUT_MS = 2000;

/** The request call `ntfySend` makes — the shape `http.request` and `https.request` share, narrowed to the one overload it uses. */
type RequestFn = (url: URL, options: https.RequestOptions) => ClientRequest;

let sender: Sender | null = null;
/** A test's replacement for both modules' `request`; `null` chooses by the address. */
let request: RequestFn | null = null;
let labelResolver: ((config: Config, sessionId: string) => SessionLabel | Promise<SessionLabel>) | null = null;
let idleSource: (() => IdleReading) | null = null;
/** Deferred sends — those awaiting an idle reading or a session label — that have not yet delivered or given up: what {@link notifySettled} waits on. */
const deferred = new Set<Promise<void>>();

/** Test seam: swap the transport so no test opens a socket. `null` restores the real one. */
export function setSender(fn: Sender | null): void {
  sender = fn;
}

/**
 * Test seam: swap the request call under the real transport, for `http:` and `https:` alike. Unlike {@link setSender}, `ntfySend` itself still runs — its
 * scheme check, status mapping, body cap and timeout. `null` goes back to choosing the module by the address.
 */
export function setRequest(fn: RequestFn | null): void {
  request = fn;
}

/**
 * Test seam: swap the label lookup. Without it every delivery test would read
 * the real `~/.claude/projects` — dependent on whatever sessions the developer
 * happens to have on disk.
 */
export function setLabelResolver(fn: ((config: Config, sessionId: string) => SessionLabel | Promise<SessionLabel>) | null): void {
  labelResolver = fn;
}

/**
 * Test seam: swap what `maybeSend` reads idle seconds from, so no test spawns
 * `ioreg`. `null` restores the real reader.
 *
 * Distinct from `setIdleReader` in `idle.ts` despite the near-identical job:
 * that one overrides `backAtDesk`'s reading for the three wait stores, this one
 * overrides the push path's. They are separate module state on purpose — a test
 * that fixes one must not silently move the other.
 */
export function setIdleSource(fn: (() => IdleReading) | null): void {
  idleSource = fn;
}

/** Test seam: resolves once every deferred send started so far has delivered or given up. A send on the synchronous fast path is never deferred. */
export async function notifySettled(): Promise<void> {
  await Promise.all([...deferred]);
}

export function resetNotify(): void {
  sender = null;
  request = null;
  labelResolver = null;
  idleSource = null;
}

/** What a session push names: `repo` is its title, `name` (the session's custom title, when it has one) its body's second line. */
export interface SessionLabel {
  repo: string;
  name: string | null;
}

/**
 * Human label for a session. Every caller has an id and none has a name — the
 * hooks cannot know it and the registration handlers never needed it — so it is
 * resolved the way `GET /api/sessions/:id/row` does: the one transcript
 * `findTranscript` names, built into one row with no liveness probe, no wait sets
 * and no list skips. No scan, so a session outside the list's top rows or its
 * lookback still gets its name. Called only after the predicate has passed, so
 * the read is never paid for a push that will not be sent. `root` is a test seam.
 *
 * Async (#790): {@link buildSessionRowAsync}, the same builder that route uses, warms the row's readers in slices, so a whole transcript is never folded
 * inside the hook POST's turn. Never rejects.
 */
export async function resolveSessionLabelAsync(config: Config, sessionId: string, root = projectsRoot()): Promise<SessionLabel> {
  try {
    if (labelResolver) return await labelResolver(config, sessionId);
    const ref = findTranscript(root, sessionId);
    const row = ref ? await buildSessionRowAsync(ref, { now: Date.now(), activeWindowMin: config.activeWindowMin, liveCwds: null, lessons: null }) : null;
    // `repo` names a worktree's main checkout, so a push from `zen-joliot-19719c` reads as the repo it belongs to.
    if (row) return { repo: row.repo ?? row.project, name: row.sessionName };
  } catch {
    /* read failed — a poor label beats no push */
  }
  return { repo: sessionId.slice(0, 8), name: null };
}

/**
 * A session push: the repo as title, the event as body, and the session's name on a second line when it has one that differs from the repo. No fixed
 * 'Claude Code' title — the receiving app's icon already says that, and a watch shows little more than the title.
 */
export function sessionPayload(label: SessionLabel, phrase: string): { title: string; body: string } {
  const name = label.name && label.name !== label.repo ? label.name : null;
  return { title: label.repo, body: name ? `${phrase}\n${name}` : phrase };
}

/**
 * Where tapping the notification lands: this session's chat drawer, which is
 * where every action surface already lives (`QuestionPanel`, `PlanPanel`,
 * `PermissionBanner`). Consumed once on load by `client/src/lib/deepLink.ts`.
 *
 * Empty when no public URL is configured, which drops the header rather than
 * shipping a localhost link a phone cannot follow.
 */
export function clickUrl(config: Config, sessionId: string): string {
  if (!config.publicUrl) return '';
  return `${config.publicUrl}/?session=${encodeURIComponent(sessionId)}`;
}

/**
 * A `?view=` deep link under `base` (`''` for a same-origin path), with `extra` params URI-encoded after it. Every `?view=` link the server builds goes
 * through here, so its view is a `DeepLinkView` the client's `readViewParam` parses.
 */
export function viewUrl(base: string, view: DeepLinkView, extra: Record<string, string> = {}): string {
  const tail = Object.entries(extra).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
  return `${base}/?view=${view}${tail}`;
}

/** Where a routine push lands: the Routines view with that run's fold open. Empty without a public URL, like {@link clickUrl}. */
export function routineClickUrl(config: Config, runId: string): string {
  if (!config.publicUrl) return '';
  return viewUrl(config.publicUrl, 'routines', { run: runId });
}

/** A usage alert's phone tap-through: the Usage view. `''` without a public URL. */
export function usageClickUrl(config: Config): string {
  if (!config.publicUrl) return '';
  return viewUrl(config.publicUrl, 'usage');
}

/**
 * A `tick-capped` push's phone tap-through: the backlog board (`BACKLOG_BOARD_URL`), where the plans awaiting review are approved; else this dashboard's
 * Routines view; else `''`.
 */
export function tickCappedClickUrl(config: Config): string {
  if (config.backlogBoardUrl) return `${config.backlogBoardUrl}/`;
  if (!config.publicUrl) return '';
  return viewUrl(config.publicUrl, 'routines');
}

/**
 * The desk push's tap-through: a page that closes the tab it opened in.
 *
 * **Deliberately not a deep link.** ntfy's service worker always acts on a click
 * — with a `Click` header it `openWindow`s that URL, and without one it opens its
 * own topic page and leaves that tab behind, so "no action" is not on the menu.
 * Pointing at `/api/dismiss` is the closest thing: the tab flashes and vanishes.
 *
 * A deep link that opened the session's drawer in an already-open dashboard tab
 * did work (see git history for `lib/focus.ts`), and was dropped as more
 * machinery than the feature earned.
 *
 * Never returns '' the way `clickUrl` can: `localUrl` always has a value, so the
 * desk channel needs no `DASHBOARD_PUBLIC_URL` and no tunnel at all.
 */
export function deskClickUrl(config: Config): string {
  return `${config.localUrl}/api/dismiss`;
}

/**
 * Which topic this push goes to, and where tapping it lands.
 *
 * Exclusive, not both: `settings.idleSecs` is already tuned for the remote-answer
 * hooks, and a double-buzz on every alert is a worse default than the rare
 * missed one. The desk topic mirrors the phone's `NotifyPolicy` events — this is
 * routing, not a second policy.
 *
 * `ntfyTopicDesk` is checked before `readIdle()` so an unset desk topic never
 * pays for the `ioreg` spawn.
 */
export function routePush(
  config: Config,
  sessionId: string,
  thresholdSecs: number,
  readIdle: () => IdleReading
): Promise<Route> {
  return routeTo(config, clickUrl(config, sessionId), thresholdSecs, readIdle);
}

interface Route { topic: string; click: string; desk: boolean }

/** `routePush` with the phone's tap-through already chosen, so a push that has no session id (a routine run) shares the desk decision. */
async function routeTo(config: Config, phoneClick: string, thresholdSecs: number, readIdle: () => IdleReading): Promise<Route> {
  if (config.ntfyTopicDesk && atDesk(await readIdle(), thresholdSecs)) {
    return { topic: config.ntfyTopicDesk, click: deskClickUrl(config), desk: true };
  }
  return { topic: config.ntfyTopic, click: phoneClick, desk: false };
}

/**
 * The request headers for one ntfy publish.
 *
 * Node writes a header value as latin1, so a title with any non-ASCII char (a routine title's `·`) would reach ntfy as invalid UTF-8 and show a
 * replacement char on the phone. Such a title goes out RFC 2047 encoded (`=?UTF-8?B?…?=`), which ntfy decodes; an ASCII one goes out as is.
 */
export function ntfyHeaders(payload: NotifyPayload): Record<string, string> {
  const headers: Record<string, string> = {
    Title: /^[\x20-\x7e]*$/.test(payload.title) ? payload.title : `=?UTF-8?B?${Buffer.from(payload.title, 'utf8').toString('base64')}?=`,
    Tags: payload.tags,
    'Content-Type': 'text/plain'
  };
  // ntfy opens this when the notification is tapped. Omitted rather than sent
  // empty: an empty Click is a malformed header, not a no-op.
  if (payload.click) headers.Click = payload.click;
  return headers;
}

/**
 * The default transport. Resolves with what ntfy actually said and **never
 * rejects**, so fire-and-forget callers stay unable to fail while `sendTest` can
 * still tell a dropped packet from a delivered one. The scheme of `NTFY_SERVER`
 * picks the module: `https.request` throws on an `http:` address (#856).
 */
async function ntfySend(payload: NotifyPayload, config: Config): Promise<SendResult> {
  let req: ClientRequest;
  try {
    const url = new URL(`${config.ntfyServer}/${payload.topic || config.ntfyTopic}`);
    // `ntfy.lan:8080` lands here too: without a scheme, `URL` reads the host as one.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, status: 0, detail: 'NTFY_SERVER must start with http:// or https://' };
    }
    const send: RequestFn = request ?? (url.protocol === 'http:' ? http.request : https.request);
    req = send(url, { method: 'POST', headers: ntfyHeaders(payload) });
    req.end(payload.body);
  } catch (err) {
    /* malformed URL from a hand-edited .env */
    return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) };
  }
  // The body is kept only to explain a refusal — ntfy puts the reason there (unknown topic, rate limit, auth). Capped: a broken server could answer with
  // anything, and this string ends up in the UI.
  const reply = await readReply(req, SEND_TIMEOUT_MS, 500);
  // A reply that was cut has still said whether ntfy took the push, so only one without a status, or without an end, counts as not sent.
  if (reply.failed === 'timeout' || reply.failed === 'error') return { ok: false, status: 0, detail: reply.detail };
  const { status } = reply;
  const ok = status >= 200 && status < 300;
  return { ok, status, detail: ok ? '' : ((reply.failed ? '' : reply.body).trim().split('\n')[0] || `HTTP ${status}`) };
}

function deliver(payload: NotifyPayload, config: Config): void | Promise<SendResult> {
  return (sender ?? ntfySend)(payload, config);
}

/**
 * How a log line and the test push's reply name `NTFY_SERVER`: its origin, so a login or a path in the address stays out. An address `URL` cannot parse, or
 * gives no origin (`ntfy.lan:8080`), is shown as set, minus the same two parts. An `@` after the first `/`, `?`, `#` or `\` leaves open
 * where the host is: it can sit in a path (`ntfy.lan:8080/a@b`) or end a password that holds that character (`http://user:p/w@host:99999`). Such an
 * address is named by its setting only.
 */
function serverName(server: string): string {
  try {
    const { origin } = new URL(server);
    if (origin !== 'null') return origin;
  } catch {
    /* not a URL: named below */
  }
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.exec(server)?.[0] ?? '';
  const rest = server.slice(scheme.length);
  const authority = /^[^/?#\\]*/.exec(rest)?.[0] ?? '';
  if (!authority || rest.includes('@', authority.length)) return 'NTFY_SERVER';
  const at = authority.lastIndexOf('@');
  return at < 0 ? scheme + authority : authority.slice(at + 1) || 'NTFY_SERVER';
}

/**
 * Deliver one real push — every send but `sendTest` goes through here, and `test/guards/outbound.test.ts` holds that. A push that was not delivered
 * prints one line, because nobody reads the outcome of a real push. The line carries the server's origin and the status or connection error only: the
 * topic is a secret, and the server's own answer may repeat it. The promise never rejects; a sender that throws at once is printed and rethrown, so
 * {@link sendRoutineEvent} can still answer `false`.
 */
function sendPush(payload: NotifyPayload, config: Config): Promise<void> {
  const failed = (why: string): void => console.error(`[dashboard] push not delivered to ${serverName(config.ntfyServer)}: ${why}`);
  const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  let result: void | Promise<SendResult>;
  try {
    result = deliver(payload, config);
  } catch (err) {
    failed(reason(err));
    throw err;
  }
  return Promise.resolve(result).then(
    sent => { if (sent && !sent.ok) failed(sent.status === 0 ? sent.detail : `HTTP ${sent.status}`); },
    err => failed(reason(err))
  );
}

/** Run a send that must await an idle reading off the caller's tick. Its rejection is caught: a notification never fails anything. */
function defer(send: () => Promise<void>): void {
  const p: Promise<void> = send()
    .then(() => undefined, () => undefined)
    .finally(() => { deferred.delete(p); });
  deferred.add(p);
}

type PushBody = Omit<NotifyPayload, 'click' | 'topic'>;

/**
 * Route one push and deliver it, fire-and-forget. Without a desk topic there is no routing to read idle for, so a push whose payload is ready is delivered
 * in the caller's tick, exactly as before idle went async (spec A1's fast path); a payload that is a promise (a session push, whose label reads the
 * transcript) and any push with a desk topic run deferred. Throws only on that fast path, when the transport itself throws.
 */
function routeAndDeliver(
  config: Config,
  phoneClick: string,
  thresholdSecs: number,
  readIdle: () => IdleReading,
  payload: () => PushBody | Promise<PushBody>
): void {
  if (!config.ntfyTopicDesk) {
    const body = payload();
    if (body instanceof Promise) {
      defer(async () => { await sendPush({ ...(await body), click: phoneClick, topic: config.ntfyTopic }, config); });
      return;
    }
    void sendPush({ ...body, click: phoneClick, topic: config.ntfyTopic }, config);
    return;
  }
  defer(async () => {
    const route = await routeTo(config, phoneClick, thresholdSecs, readIdle);
    await sendPush({ ...(await payload()), click: route.click, topic: route.topic }, config);
  });
}

/**
 * Evaluate the policy and, if it passes, send. Returns immediately and never
 * throws: every caller is a request handler that must not be delayed or failed
 * by a notification. Every send finishes in a caught async continuation (`defer`): the session's label reads its transcript
 * (`resolveSessionLabelAsync`, #790), so even a push that needs no idle reading is delivered after this returns, never inside the handler's turn.
 *
 * `ctx.phrase` and `ctx.tags` replace the event's own body line and ntfy tags: a failed turn rides `stop`'s gate with {@link failurePhrase} and `warning`.
 */
export function maybeSend(
  config: Config,
  event: NotifyEvent,
  ctx: { sessionId: string; permissionMode?: string; phrase?: string; tags?: string }
): void {
  try {
    if (!config.ntfyTopic) return;
    const settings = getSettings();
    // Two consumers now want the same reading — the `requireAfk` clause and the
    // desk routing below — and it costs an `ioreg` spawn (~40ms). Memoised, so
    // wanting it twice cannot spawn twice; still a thunk, so a policy without
    // `requireAfk` and a run without a desk topic never spawn at all. That last
    // property is the whole reason `shouldNotify` takes a thunk rather than a
    // value, and `test/notify/notify.test.ts` counts the calls to hold it.
    let idleValue: Promise<number | null> | null = null;
    const readIdle = (): Promise<number | null> => (idleValue ??= Promise.resolve((idleSource ?? readIdleSecs)()));
    const pctx: PredicateContext = {
      remoteAnswer: getState(config).remoteAnswer,
      thresholdSecs: settings.idleSecs,
      permissionMode: ctx.permissionMode,
      readIdle
    };
    if (!notifyGateOpen(event, settings.notify, pctx)) return;

    // Exactly one publish, to exactly one topic — see `routePush`.
    const phoneClick = clickUrl(config, ctx.sessionId);
    const payload = async (): Promise<PushBody> =>
      ({ ...sessionPayload(await resolveSessionLabelAsync(config, ctx.sessionId), ctx.phrase ?? PHRASE[event]), tags: ctx.tags ?? TAGS[event] });
    if (!settings.notify.requireAfk) {
      routeAndDeliver(config, phoneClick, settings.idleSecs, readIdle, payload);
      return;
    }
    defer(async () => {
      if (!(await afkClausePasses(settings.notify, pctx))) return;
      const route = await routeTo(config, phoneClick, settings.idleSecs, readIdle);
      await sendPush({ ...(await payload()), click: route.click, topic: route.topic }, config);
    });
  } catch {
    /* a notification must never break the request that triggered it */
  }
}

/**
 * The routine sibling of {@link maybeSend}: a failed run instead of a session. Same master switch, per-event checkbox, desk/phone routing and transport,
 * but exempt from `requireAfk`, `requireRemoteAnswer` and `requireAutoMode` — those gate interactive sessions and a 22:00 job has none. `title` and `body`
 * come from `pushableEvents`; this only delivers. Returns whether a push was handed to the transport, and never throws.
 */
export function sendRoutineEvent(event: { run: RoutineRun; title: string; body: string }, config: Config): boolean {
  try {
    if (!config.ntfyTopic) return false;
    const settings = getSettings();
    const open = { ...settings.notify, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false };
    if (!notifyGateOpen('routine-failed', open, { remoteAnswer: false })) return false;

    const idle = (): IdleReading => (idleSource ?? readIdleSecs)();
    routeAndDeliver(config, routineClickUrl(config, event.run.id), settings.idleSecs, idle,
      () => ({ title: event.title, body: event.body, tags: TAGS['routine-failed'] }));
    return true;
  } catch {
    return false;
  }
}

const USAGE_EVENT: Record<UsageAlertKind, 'usage-limit' | 'usage-reset'> = { reached: 'usage-limit', reset: 'usage-reset' };

/** The gate of a push with no session behind it: topic, master switch and the event's checkbox — the session-only `require*` clauses do not apply. */
function unattendedOpen(event: NotifyEvent, config: Config): { idleSecs: number; idle: () => IdleReading } | null {
  if (!config.ntfyTopic) return null;
  const settings = getSettings();
  const open = { ...settings.notify, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false };
  if (!notifyGateOpen(event, open, { remoteAnswer: false })) return null;
  return { idleSecs: settings.idleSecs, idle: () => (idleSource ?? readIdleSecs)() };
}

/** Would a usage alert of this kind go out now? The detector records the answer, so a hit seen with the checkbox off never earns a reset. */
export function usageCanSend(kind: UsageAlertKind, config: Config): boolean {
  try {
    return unattendedOpen(USAGE_EVENT[kind], config) !== null;
  } catch {
    return false;
  }
}

/**
 * The usage sibling of {@link sendRoutineEvent}: same gate and desk/phone routing, the phone tapping through to the Usage view. Returns whether a push was
 * handed to the transport, and never throws.
 */
export function sendUsageEvent(event: { kind: 'usage-limit' | 'usage-reset'; title: string; body: string }, config: Config): boolean {
  try {
    const gate = unattendedOpen(event.kind, config);
    if (!gate) return false;
    routeAndDeliver(config, usageClickUrl(config), gate.idleSecs, gate.idle, () => ({ title: event.title, body: event.body, tags: TAGS[event.kind] }));
    return true;
  } catch {
    return false;
  }
}

/** Would a `tick-capped` push go out now? The detector records the answer, so an episode seen with the checkbox off is never pushed later. */
export function tickCanSend(config: Config): boolean {
  try {
    return unattendedOpen('tick-capped', config) !== null;
  } catch {
    return false;
  }
}

/**
 * The backlog-tick sibling of {@link sendUsageEvent}: same gate and desk/phone routing, the phone tapping through to {@link tickCappedClickUrl}. Returns
 * whether a push was handed to the transport, and never throws.
 */
export function sendTickCappedEvent(event: { title: string; body: string }, config: Config): boolean {
  try {
    const gate = unattendedOpen('tick-capped', config);
    if (!gate) return false;
    routeAndDeliver(config, tickCappedClickUrl(config), gate.idleSecs, gate.idle, () => ({ title: event.title, body: event.body, tags: TAGS['tick-capped'] }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Env keys this feature reads. A change to any of them makes the running process
 * publish somewhere other than where `.env` now says — the failure `staleEnvKeys`
 * exists to catch, and the reason it is repeated in the test button's answer
 * rather than only on the Settings page: this string is what someone reads when
 * they are asking "why did nothing arrive?".
 */
const PUSH_ENV_KEYS = ['NTFY_TOPIC', 'NTFY_TOPIC_DESK', 'NTFY_SERVER', 'DASHBOARD_PUBLIC_URL', 'DASHBOARD_LOCAL_URL', 'BACKLOG_BOARD_URL'];

/**
 * Fire one push regardless of policy and say what happened.
 *
 * Every failure in this feature is invisible from the outside — an off switch, a
 * missing topic and a dropped packet all look identical — so the only honest
 * answer to "is this working?" is to fire one and report.
 *
 * This is the one send that waits for ntfy's answer. A topic that does not exist
 * or a server that is down would otherwise read exactly like a success, which
 * would make the one control built to prove delivery incapable of failing. It
 * still cannot prove a phone is *subscribed* — nothing server-side can, so that
 * last step stays the user's eyes on their own device.
 *
 * It does now catch the case that looks exactly like a subscription problem and
 * is not: a `.env` edited after this process read it, leaving the push going to
 * the previous topic. See {@link staleEnvKeys}.
 */
export async function sendTest(config: Config): Promise<NotifyTestResponse> {
  // Still `ntfyTopic` specifically: a desk topic with no phone topic behind it is
  // a misconfiguration, not a supported mode.
  if (!config.ntfyTopic) return { ok: false, outcome: 'no NTFY_TOPIC set in .env — nothing to send to' };
  const server = serverName(config.ntfyServer);
  try {
    // Routed exactly as a real push would route *right now*, so the button
    // proves the routing and not merely the transport — `route.click` included,
    // or the one control built to prove delivery would prove a tap-through the
    // real pushes do not use. `''` as the session id: this is not a real
    // session, and the phone branch's `?session=` is then empty, which
    // `client/src/lib/deepLink.ts` reads as "no deep link" and ignores.
    const route = await routePush(config, '', getSettings().idleSecs, idleSource ?? readIdleSecs);
    const result = await deliver(
      {
        title: 'Test push',
        body: 'Notifications are working',
        tags: 'robot',
        click: route.click,
        topic: route.topic
      },
      config
    );
    // A transport that reports nothing is the fire-and-forget contract: the send
    // was made and there is nothing more to say about it.
    if (result && !result.ok) {
      return {
        ok: false,
        outcome: result.status === 0
          ? `couldn't reach ${server}: ${result.detail}`
          : `${server} refused it (HTTP ${result.status}): ${result.detail} — check ${route.desk ? 'NTFY_TOPIC_DESK' : 'NTFY_TOPIC'}`
      };
    }
    // The desk branch has no no-URL warning to give: `localUrl` is never empty,
    // and the tap-through is inert by design rather than a link that could be
    // missing (see {@link deskClickUrl}).
    // A 2xx proves ntfy accepted it, not that it went where you think: if the
    // topic was edited after this process started, it went to the old one and
    // your browser is subscribed to the new one. Nothing downstream can see that
    // — only this comparison can.
    const stale = staleEnvKeys().filter(key => PUSH_ENV_KEYS.includes(key));
    const warn = stale.length
      ? ` · ⚠️ ${stale.join(', ')} changed in .env since this server started — it sent to the OLD value; restart to use the new one`
      : '';
    // The stale-env warning rides in the outcome and leaves `ok` alone: ntfy did accept the push.
    if (route.desk) return { ok: true, outcome: `sent to ${server} (desk topic) · taps only dismiss${warn}` };
    return {
      ok: true,
      outcome: (config.publicUrl
        ? `sent to ${server} (phone topic) · taps open ${config.publicUrl}`
        : `sent to ${server} (phone topic) · no DASHBOARD_PUBLIC_URL, so taps won't open the dashboard`) + warn
    };
  } catch (err) {
    return { ok: false, outcome: `send failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
