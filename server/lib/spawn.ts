/**
 * spawn.ts — launching a headless `claude -p` session from the dashboard:
 * the pure request/argv core, plus the impure half that actually runs it.
 *
 * Pure core — synchronous, no filesystem or process access:
 *
 *   1. `clampPermission` — the permission mode a launch actually runs under,
 *      never higher than the server-configured ceiling.
 *   2. `parseSpawnRequest` — whether an untrusted POST body is safe to act on,
 *      and the sanitized `SpawnInput` if so.
 *   3. `buildSpawnArgs` — the exact argv `child_process.spawn` receives.
 *
 * Impure half — the cached CLI probe, the RAM-only launch store, and `launch`
 * itself:
 *
 *   4. `probeSpawn` — is a `claude` binary configured and runnable? Success
 *      (or a timeout) is cached for the process lifetime; a failure is retried
 *      once a minute, as `probeTranscribe` in `transcribe.ts` does (#764).
 *   5. `launch` — mints a session id, registers the store entry, spawns
 *      detached with the prompt piped to stdin, and returns immediately.
 *   6. `listLaunching` / `adoptLaunched` / `stopSession` — the store's read,
 *      adopt, and stop operations; see its own doc comment below for charter.
 *      The store keeps a spawned child's handle for as long as it lives, so a
 *      session can be stopped from the dashboard at any point, not just during
 *      its pre-adoption window. Every signal goes through one guarded helper
 *      (`signalGroup`) that only ever targets a process this server spawned.
 *
 * Two rules `buildSpawnArgs` and `launch` never break between them:
 *
 *  - The prompt is never an argv element. `claude -p` parses argv the way
 *    almost every CLI does: a value starting with `-`/`--` is read as a flag,
 *    not as data, regardless of what flag it happens to follow. A prompt is
 *    untrusted free text a user typed — `--dangerously-skip-permissions` is a
 *    perfectly ordinary-looking sentence to start a prompt with — so the only
 *    safe place for it is somewhere the CLI's flag parser never looks: stdin.
 *    `launch` pipes `input.prompt` in over stdin and ends the stream right
 *    after; this module just makes sure nothing here ever puts it in argv.
 *  - `child_process.spawn` is always called in array form, never with
 *    `shell: true`. `shell: true` hands the whole command line to `/bin/sh`,
 *    which re-tokenizes it — the exact step that turns a value into code if
 *    it contains a quote, `;`, `$(...)`, or a stray space. Array-form `spawn`
 *    hands the child each argv element directly, with no shell in between to
 *    reinterpret any of them.
 *
 * Every test spawns a fake process: `launch` takes its spawner from
 * `setSpawner`, which defaults to `node:child_process.spawn` only outside
 * tests. No test ever spawns a real `claude` CLI.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

import { folderEnv, type LoginFolder } from './account-folders.js';
import type { Config } from './config.js';
import { DASHBOARD_ENTRYPOINT } from './entrypoint.js';
import { recordWhenStarted } from './launch-account.js';
import { parsePluginList } from './plugin-trim.js';
import { scrubSecretText } from './redact.js';
import { isSafeSessionId } from './session-id.js';
import type { LaunchSurface, LaunchingSession, PermissionMode, ProjectRef, SpawnRequest, StopState } from '../../shared/types.js';

/** The permission ladder, lowest to highest. Array index order IS the ordering. */
export const PERMISSION_MODES = ['plan', 'acceptEdits', 'auto', 'bypassPermissions'] as const;

/** Models the launch form may request. */
export const MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const;

/** Effort levels the launch form may request. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Prompt length cap, in characters. Inclusive — exactly this many is fine. */
export const PROMPT_CAP = 4000;

/** Display-name length cap, in characters. Inclusive — exactly this many is fine. */
export const NAME_CAP = 60;

/**
 * Appended to a fresh desktop launch's system prompt (`SpawnInput.kickoff`), so its headless first turn ends quickly and the hand-over fires within
 * seconds instead of after the whole task (docs/subsystems/spawn-resume.md §Launching in the desktop app). Fixed text: it lands in argv, which `ps` shows.
 */
export const DESKTOP_KICKOFF_PROMPT =
  'This session moves to the Claude desktop app as soon as this turn ends, and the user continues it there. Keep this first turn short. ' +
  'If the request is a quick question you can answer in a few steps, answer it. Otherwise do not start the work: reply with a brief plan of how ' +
  'you will approach it and any question you need answered first, then end your turn. The user will tell you when to go ahead.';

/**
 * Appended (with `--system-prompt-snapshot off`) when `SpawnInput.suggestMarker` is set, so a turn that waits on the user ends with the `<!-- suggest: … -->`
 * comment `lib/suggest.ts` lifts into the chat composer's Tab suggestion. Fixed text: it lands in argv, which `ps` shows.
 */
export const SUGGEST_MARKER_PROMPT =
  'When you end your turn waiting on the user\'s decision, or offering a next step, make the very last line of your reply your recommended answer in ' +
  'the user\'s voice, short (80 characters at most), as <!-- suggest: the reply -->. Leave it out when you are not waiting on or offering anything. ' +
  'Never mention it.';

/**
 * Allowed charset for a session's display name: letters, digits, spaces, dots,
 * hyphens, underscores — and the **first** character must be a letter or digit.
 * Nothing here is a shell metacharacter or a path separator; the name ends up
 * as a single argv element (never shell-parsed, see the module doc comment
 * above), but it also flows into UI and, later, onto disk, so it is sanitized
 * on its own merits rather than piggy-backing on argv safety.
 *
 * Two deliberate details:
 *
 *  - **The leading character is constrained separately** so a name can never
 *    itself *look* like a flag: `-p` passed the old charset and became the
 *    value of `-n`. No escalation was possible even then (a name is always
 *    exactly one argv element, pinned by test), but the worst case — a name
 *    the CLI's own option parser chokes on — is not worth keeping for zero
 *    benefit.
 *  - **`.` is allowed** because the spec's charset (`/^[\w .\-]*$/`) has it and
 *    an ordinary name like `v1.2 release` was being silently dropped. A dot is
 *    not a path separator, and a name is never joined into a path.
 */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

/** `PERMISSION_MODES` index of `value`, or of `'auto'` when `value` isn't one of them. */
function modeIndex(value: unknown): number {
  const idx = (PERMISSION_MODES as readonly string[]).indexOf(value as string);
  return idx === -1 ? PERMISSION_MODES.indexOf('auto') : idx;
}

/**
 * The permission mode a launch actually runs under: never higher on the
 * ladder than `ceiling`, no matter what was requested. An unrecognized
 * `requested` or `ceiling` — including `undefined` — is treated as `'auto'`,
 * never as the top of the ladder, so a malformed value can only ever make the
 * result *less* permissive.
 */
export function clampPermission(requested: unknown, ceiling: unknown): PermissionMode {
  return PERMISSION_MODES[Math.min(modeIndex(requested), modeIndex(ceiling))];
}

/**
 * The mode a resume with no mode named runs under, from the one its transcript last recorded (#674, #764). A ladder mode is kept, clamped to `ceiling`.
 * `default` and `dontAsk` — a person approving each tool, or no tool beyond the read-only ones — are off the ladder and resume at `plan`, its floor:
 * the one mode that grants nothing they lacked. Anything else (`null`, an unknown value) keeps `fallback`, parse's `auto`-or-ceiling.
 */
export function resumePermission(recorded: string | null, ceiling: unknown, fallback: PermissionMode): PermissionMode {
  if (recorded !== null && (PERMISSION_MODES as readonly string[]).includes(recorded)) return clampPermission(recorded, ceiling);
  if (recorded === 'default' || recorded === 'dontAsk') return 'plan';
  return fallback;
}

/** Untrusted input for a new headless launch, once a `sessionId` has been assigned. */
export interface SpawnInput {
  sessionId: string;
  prompt: string;
  permissionMode: PermissionMode;
  name?: string;
  model?: string;
  effort?: string;
  /** Launch with `--remote-control`: registers with the account, so the phone app can drive it (docs/subsystems/spawn-options.md §Remote Control). */
  remoteControl?: boolean;
  /** Close when done: the child gets `CLAUDE_DASHBOARD_ONESHOT=1` in its env, never a CLI flag (docs/subsystems/spawn-options.md §Close when done). */
  oneShot?: boolean;
  /**
   * Resume `sessionId` instead of starting it fresh: argv carries
   * `--resume <sessionId>` and NO `--session-id` — the CLI refuses that pair
   * without `--fork-session`, and a fork is exactly what resume must not do
   * (verified on 2.1.233: plain `--resume` keeps the id and appends to the
   * same transcript, which is what makes the dashboard row wake up).
   */
  resume?: boolean;
  /**
   * Start `sessionId` as a copy of this session: `--resume <copyFrom> --fork-session` beside the new `--session-id`. The original is only read, so it may
   * belong to a terminal or the desktop app. Never with {@link resume}: a copy is a new session in every respect but its history.
   */
  copyFrom?: string;
  /**
   * With {@link resume}: the user moved this session to another account, so the CLI's refusal to send its history through a login it did not begin on is
   * answered with `--allow-account-switch`. Never set on the dashboard's own judgement: that refusal protects who gets to read the history.
   */
  allowAccountSwitch?: boolean;
  /**
   * A fresh desktop launch: append {@link DESKTOP_KICKOFF_PROMPT} to the system prompt with `--system-prompt-snapshot off`. The CLI otherwise
   * records the rendered system prompt and replays it on every resume (measured 2.1.319, 2026-11-10), so the desktop app's turns would keep the
   * instruction to stop early.
   */
  kickoff?: boolean;
  /**
   * Append {@link SUGGEST_MARKER_PROMPT} (same `--system-prompt-snapshot off` pair as the kickoff) so the turn ends with a `<!-- suggest: … -->` comment
   * the chat drawer lifts into its Tab suggestion. Ignored with `kickoff`: that launch moves to the app, which has wrap_up.
   */
  suggestMarker?: boolean;
  /**
   * A plugin-trimmed launch: argv ends `--settings <file>`, the file `server/lib/plugin-trim.ts` wrote. Set by `serveSpawn` only, never from the request
   * body — a client-sent path is dropped by {@link parseSpawnRequest} (docs/subsystems/spawn-options.md §Plugin trim).
   */
  settingsFile?: string;
  /**
   * Run in a git worktree of its own: argv ends `--worktree <name>`, and the CLI makes `.claude/worktrees/<name>`. Set by the start of a proposed task only,
   * never from the request body — {@link parseSpawnRequest} drops one.
   */
  worktree?: string;
  /** The login the child runs on (`launchAccount`), never from the request body. Null or absent: no account is known, and the environment stays as it is. */
  folder?: LoginFolder | null;
}

/** Result of validating an untrusted POST body against {@link SpawnInput}. */
export type ParseResult =
  | {
    ok: true; input: Omit<SpawnInput, 'sessionId'>; resumeId?: string; surface: LaunchSurface; trim?: { keep: string[] };
    account?: string; copy?: true;
  }
  | { ok: false; error: string };

/**
 * Turn an untrusted POST body into a safe {@link SpawnInput}, or a reason it
 * can't launch. Deliberately ignores `body.project`: resolving a project
 * needs config and the filesystem, which a pure function doesn't have — the
 * handler (Task 3) resolves it separately.
 *
 * Only the prompt, `surface`, `resume`, `account` and `copy` can fail the request outright. Everything else fails soft —
 * an unrecognized `model`, `effort` or `name`, or a `permissionMode` outside
 * the enum, is dropped or clamped rather than rejected, so a client sending a
 * field this server doesn't recognize (an old build, a future one) can still
 * launch with the rest of the request honored.
 */
export function parseSpawnRequest(body: unknown, ceiling: PermissionMode): ParseResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'request body must be a JSON object' };
  }
  // Typed over `SpawnRequest`'s keys, every value still `unknown`: a field renamed or dropped in `shared/types.ts` fails `tsc` here, not at runtime.
  const b = body as { [K in keyof SpawnRequest]?: unknown };

  // Rejects rather than drops, for the reason `resume` does below: a headless launch the user believed was going to the desktop app is worse than a 400.
  // Absent is `dashboard` — never the default setting, which only preselects the form (desktop-launch spec, decision 1).
  if (b.surface !== undefined && b.surface !== 'dashboard' && b.surface !== 'desktop') {
    return { ok: false, error: 'bad surface' };
  }
  const surface: LaunchSurface = b.surface === 'desktop' ? 'desktop' : 'dashboard';

  // These reject for the same reason: work silently charged to another account, or written into the original instead of a copy.
  if (b.account !== undefined && (typeof b.account !== 'string' || b.account === '')) {
    return { ok: false, error: 'bad account' };
  }
  if (b.copy !== undefined && typeof b.copy !== 'boolean') {
    return { ok: false, error: 'bad copy' };
  }
  const copy = b.copy === true;
  if (copy && (b.resume === undefined || b.account === undefined)) {
    return { ok: false, error: 'copy needs resume and account' };
  }
  if (b.account !== undefined && b.resume !== undefined && surface === 'desktop') {
    return { ok: false, error: 'account cannot be set on a hand-over' };
  }
  const on = { ...(b.account !== undefined ? { account: b.account } : {}), ...(copy ? { copy } : {}) };

  // The hand-over: `claude://resume` carries no prompt, so this one shape ignores `prompt` entirely, whatever it holds. Parsed before the prompt checks
  // so they never see it; every other shape keeps their errors in their order.
  if (b.resume !== undefined && surface === 'desktop') {
    if (!isSafeSessionId(b.resume)) {
      return { ok: false, error: 'bad resume id' };
    }
    return {
      ok: true,
      input: { prompt: '', permissionMode: clampPermission(b.permissionMode, ceiling), remoteControl: false, oneShot: false },
      resumeId: b.resume,
      surface
    };
  }

  if (typeof b.prompt !== 'string') {
    return { ok: false, error: 'prompt is required' };
  }
  const prompt = b.prompt.trim();
  if (prompt === '') {
    return { ok: false, error: 'prompt must not be empty' };
  }
  if (prompt.length > PROMPT_CAP) {
    return { ok: false, error: `prompt must be at most ${PROMPT_CAP} characters` };
  }

  const permissionMode = clampPermission(b.permissionMode, ceiling);
  const model = typeof b.model === 'string' && (MODELS as readonly string[]).includes(b.model)
    ? b.model
    : undefined;
  const effort = typeof b.effort === 'string' && (EFFORTS as readonly string[]).includes(b.effort)
    ? b.effort
    : undefined;
  const name = typeof b.name === 'string' && b.name.length <= NAME_CAP && NAME_RE.test(b.name)
    ? b.name
    : undefined;
  // Strictly `=== true`: anything else (absent, "yes", 1) fails soft to false,
  // the same drop-don't-reject rule the fields above follow.
  const remoteControl = b.remoteControl === true;
  const oneShot = b.oneShot === true;

  // `resume` REJECTS when present-but-malformed instead of dropping, as
  // `surface`, `account` and `copy` do above: silently ignoring it would
  // launch a fresh session somewhere the user never asked for, which is worse
  // than any 400. A valid one also forces the identity fields off — `-n` renames and
  // `--remote-control` registration on a resumed session are unverified CLI
  // combos, so they are never sent. `oneShot` goes too: resuming is the act of
  // wanting a conversation, so a resumed turn holds for a reply.
  if (b.resume !== undefined) {
    if (!isSafeSessionId(b.resume)) {
      return { ok: false, error: 'bad resume id' };
    }
    return {
      ok: true,
      input: { prompt, permissionMode, name: undefined, model, effort, remoteControl: false, oneShot: false },
      resumeId: b.resume,
      surface,
      ...on
    };
  }

  const trim = surface === 'dashboard' ? parseTrim(b.trimPlugins, b.keepPlugins) : undefined;
  return { ok: true, input: { prompt, permissionMode, name, model, effort, remoteControl, oneShot }, surface, ...on, ...(trim ? { trim } : {}) };
}

/**
 * A fresh headless launch's trim request: on only for literal `trimPlugins: true` (the `remoteControl` rule), with `keepPlugins` under the plugin-list
 * rule. A present-but-malformed `keepPlugins` turns the trim off and warns rather than 400ing — never trim on a misread, because a trim missing a needed
 * plugin breaks the session while a skipped one only costs tokens. A resume never reaches this: its plugin set is fixed by its first launch.
 */
function parseTrim(trimPlugins: unknown, keepPlugins: unknown): { keep: string[] } | undefined {
  if (trimPlugins !== true) return undefined;
  if (keepPlugins === undefined) return { keep: [] };
  const keep = parsePluginList(keepPlugins);
  if (!keep) {
    console.warn('[dashboard] plugin trim off for this launch: keepPlugins is not an array of at most 32 plugin names');
    return undefined;
  }
  return { keep };
}

/**
 * What a copy is called, so its row says where it came from. The original's name is not held to {@link NAME_RE}: it reaches the child as one argv element,
 * and only a control character could upset the terminal or log that prints it.
 */
export function copyName(sessionName: string | null, project: string): string {
  const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  const name = `Copy of ${clean(sessionName ?? '') || clean(project)}`;
  // Cut between characters: half an emoji would reach the child as a replacement character.
  return name.slice(0, NAME_CAP).replace(/[\ud800-\udbff]$/, '');
}

/**
 * The exact argv `child_process.spawn('claude', ...)` receives (Task 2).
 * Fixed element order, built the same way on every call: required flags
 * first, then each optional flag appended in the same declared order when
 * present. No branch ever reorders a flag already emitted — a later diff that
 * adds a new optional flag only ever appends to the end of this function.
 *
 * The prompt is deliberately absent: see the module doc comment.
 */
export function buildSpawnArgs(input: SpawnInput): string[] {
  // Resume swaps how the id is passed and nothing else: `--resume <id>` in
  // place of `--session-id <id>` (the CLI refuses the pair without
  // `--fork-session`). Every append below but the account switch stays mode-agnostic.
  const args = input.resume
    ? ['-p', '--resume', input.sessionId, '--permission-mode', input.permissionMode]
    : ['-p', ...(input.copyFrom ? ['--resume', input.copyFrom, '--fork-session'] : []), '--session-id', input.sessionId, '--permission-mode', input.permissionMode];
  // `claude -p` leaves AskUserQuestion out unless something can answer a prompt, and an answered question is the only way a push or a merge can be approved from
  // the dashboard (docs/subsystems/spawn-options.md §The question tool). Not on a desktop kickoff, whose first turn must end quickly and asks in prose.
  if (!input.kickoff) args.push('--permission-prompt-tool', 'stdio', '--disallowedTools', 'EnterPlanMode,ExitPlanMode');
  if (input.resume && input.allowAccountSwitch) args.push('--allow-account-switch');
  if (input.model) args.push('--model', input.model);
  if (input.effort) args.push('--effort', input.effort);
  if (input.name) args.push('-n', input.name);
  // `--remote-control [name]` takes its own optional name; without it the
  // account registration auto-names itself `<hostname>-N`. Reuse the form's
  // (already charset-validated) name so the phone app shows the same label.
  if (input.remoteControl) {
    args.push('--remote-control');
    if (input.name) args.push(input.name);
  }
  if (input.kickoff) args.push('--append-system-prompt', DESKTOP_KICKOFF_PROMPT, '--system-prompt-snapshot', 'off');
  else if (input.suggestMarker) args.push('--append-system-prompt', SUGGEST_MARKER_PROMPT, '--system-prompt-snapshot', 'off');
  // Exactly one `--settings`: the flags do not stack, only the last one applies (futin/backlog-manager#625, probe 1).
  if (input.settingsFile) args.push('--settings', input.settingsFile);
  if (input.worktree) args.push('--worktree', input.worktree);
  return args;
}

/* ------------------------------------------------------------------ probe */

/** Per-probe wall-clock ceiling. `claude --version` returns almost instantly; this is a safety rail, not an expected wait. */
const PROBE_TIMEOUT_MS = 5_000;

/** A failed probe is re-run on the first call at least this long after it, so a slow or missing CLI at boot cannot disable spawn until restart. */
const PROBE_RETRY_MS = 60_000;

/** `null` = not probed yet; `true` is final; a failure records when it was probed, for the backoff. */
let spawnProbed: true | { at: number } | null = null;
/** The probe running now, shared by every caller that arrives while it runs. */
let spawnInflight: Promise<boolean> | null = null;
let spawnProbeTimeoutMs = PROBE_TIMEOUT_MS;
let spawnProbeNow: () => number = Date.now;

/** Test seam: drop the cached probe and any run in flight. A running server never changes its CLI binary mid-flight. */
export function resetSpawnProbe(): void {
  spawnProbed = null;
  spawnInflight = null;
}

/** Test seam: a shorter probe ceiling, so the timeout path runs in milliseconds. `null` restores {@link PROBE_TIMEOUT_MS}. */
export function setSpawnProbeTimeoutMs(ms: number | null): void {
  spawnProbeTimeoutMs = ms ?? PROBE_TIMEOUT_MS;
}

/** Test seam: the clock the retry backoff reads, so a test need not sleep 60 s. `null` restores `Date.now`. */
export function setSpawnProbeClock(fn: (() => number) | null): void {
  spawnProbeNow = fn ?? Date.now;
}

type SpawnProbeResult = { ok: true; timedOut: boolean } | { ok: false };

/**
 * `claude --version` as an async child (#721): the request that first asks waits on it, the event loop does not. Exit 0 is present; a timeout means the
 * binary was exec'd and ran, just slowly — a cold start, so present too (the child is still killed); a spawn error or a non-zero exit is a failure.
 */
function computeSpawnProbe(config: Config): Promise<SpawnProbeResult> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = nodeSpawn(config.claudeBin, ['--version'], { stdio: 'ignore' });
    } catch {
      resolve({ ok: false });
      return;
    }
    let settled = false;
    const done = (r: SpawnProbeResult): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ ok: true, timedOut: true }); }, spawnProbeTimeoutMs);
    child.once('error', () => done({ ok: false }));
    child.once('exit', code => done(code === 0 ? { ok: true, timedOut: false } : { ok: false }));
  });
}

/**
 * Is spawning a new session available? Success is cached for the process lifetime — one spawn per server run in the normal case — and so is a
 * timeout, which counts as present. A failure is retried on the first call at least {@link PROBE_RETRY_MS} after it (#764), the policy
 * `probeTranscribe` follows, so a CLI that was slow or missing at boot comes back without a restart. Callers that arrive while a probe runs share it.
 * False, without ever invoking a process, when `config.claudeBin` is empty — the "unset means off" rule every optional feature in this config follows
 * (`whisperModel`, `ntfyTopic`, …). The server kicks it at startup, so the first request normally finds it settled.
 */
export function probeSpawn(config: Config): Promise<boolean> {
  if (!config.claudeBin) return Promise.resolve(false);
  if (spawnProbed === true) return Promise.resolve(true);
  if (spawnProbed !== null && spawnProbeNow() - spawnProbed.at < PROBE_RETRY_MS) return Promise.resolve(false);
  if (spawnInflight) return spawnInflight;
  const run = computeSpawnProbe(config).then(result => {
    if (result.ok) {
      if (result.timedOut) console.warn(`claude probe timed out after ${spawnProbeTimeoutMs / 1000}s; treating the binary as present`);
      spawnProbed = true;
      return true;
    }
    spawnProbed = { at: spawnProbeNow() };
    return false;
  }).finally(() => { if (spawnInflight === run) spawnInflight = null; });
  spawnInflight = run;
  return run;
}

/* ------------------------------------------------------------ launch store */

/**
 * Test seam for {@link launch}, mirroring `setIdleReader` in `messages.ts`:
 * same call shape as `node:child_process.spawn`, so a fake child (a recording
 * stdin, an emitter standing in for stderr/exit/error, a kill spy) can stand
 * in without any test spawning a real process.
 */
export type Spawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

let spawner: Spawner | null = null;

/** Test seam: swap the process spawner. `null` restores `node:child_process.spawn`. */
export function setSpawner(fn: Spawner | null): void {
  spawner = fn;
}

/** The spawner `launch` uses, for the other detached launches that must share its test seam (`routine-run.ts`). */
export const spawnProcess: Spawner = (command, args, options) => (spawner ?? nodeSpawn)(command, args, options);

/**
 * Delivers a signal. Receives the pid *already negated* into a process-group
 * target, exactly as `process.kill` would — so a test asserting `-pid` is
 * asserting the negation itself, not re-deriving it. See {@link setGroupKiller}.
 */
export type GroupKiller = (pid: number, signal: string) => void;

let groupKiller: GroupKiller | null = null;

/**
 * Test seam: swap what actually delivers a group signal. `null` restores
 * `process.kill`.
 *
 * Required, not a convenience, and the mirror of {@link setSpawner}: the
 * suite's fake children carry made-up pids, and without this seam every stop
 * test would hand one of them to the real `process.kill` — signalling whatever
 * unrelated process on the developer's machine happens to own that number.
 */
export function setGroupKiller(fn: GroupKiller | null): void {
  groupKiller = fn;
}

/**
 * Signal the whole process group behind `child` — the CLI, and every MCP
 * server, bash tool and grandchild it started. `launch` spawns `detached`, so
 * the child leads its own group and its pid *is* the pgid; the negation is what
 * POSIX reads as "the group", and it is why stopping a session actually stops
 * the work rather than orphaning six processes (measured: SIGTERM on the
 * negated pgid reaped a real `claude -p` plus five grandchildren in ~1.1s).
 *
 * Refuses unless all four hold, and every clause is load-bearing:
 *
 *  - **`typeof pid === 'number'` and `pid > 1`.** This is the dangerous one.
 *    POSIX `kill(0, sig)` signals *every process in the caller's own group*, so
 *    a pid of 0 — which is what an absent/zeroed pid coerces to — would take
 *    down this dashboard and the terminal that started it. `1` is init.
 *  - **`exitCode === null` and `signalCode === null`.** The child is still
 *    live. Signalling a reaped pgid is at best a no-op and at worst reaches a
 *    recycled group, and this is also what stops the escalation timer from
 *    firing SIGKILL at a session that already exited cleanly.
 *
 * The security rule the whole feature rests on lives here: only ever signal a
 * process this server spawned and still holds a handle to. No pid from a
 * request body, no `ps` scan.
 *
 * Returns whether a signal was actually delivered. A lost race throws ESRCH
 * (the group died between the liveness check and the call) — swallowed, since
 * no caller's verdict changes: the process the user asked to stop is gone.
 */
function signalGroup(child: ChildProcess | null, signal: string): boolean {
  const pid = signalablePid(child);
  if (pid === null) return false;
  const kill = groupKiller ?? ((p: number, s: string): void => { process.kill(p, s as NodeJS.Signals); });
  // Negated here, once, so exactly one line in this module turns a pid into a
  // process-group target — and so a test asserting `-pid` is asserting that
  // this line ran, rather than re-deriving the negation itself.
  try { kill(-pid, signal); } catch { /* ESRCH: already gone, which is the goal */ }
  return true;
}

/**
 * The pid whose group may be signalled for `child`, or null when it must not
 * be. The guard above, split out and returning the pid so the caller needs no
 * cast — and reused by {@link stopStates} and {@link stopSession}, because this
 * is also the honest definition of "stoppable": a session whose handle fails
 * these checks is exactly as unstoppable as one this server never held, so it
 * must be omitted from the map and answer `'not-found'` rather than have a stop
 * claimed for it that can never be delivered.
 */
function signalablePid(child: ChildProcess | null): number | null {
  if (!child) return null;
  const pid = child.pid;
  if (typeof pid !== 'number' || pid <= 1) return null;
  return childAlive(child) ? pid : null;
}

/**
 * RAM-only store of launches still being watched. Charter: explain the first
 * ~3 seconds of a launch, report ones that never became a real session — and,
 * since the Stop control, **hold the live `ChildProcess` handle for as long as
 * the child lives**, so a session this server started can be signalled later.
 *
 * That handle is the whole of the widening, and it is deliberately the *only*
 * widening. This is still NOT a session registry: the transcript stays the
 * single source of truth for what a session is and what it did, the same
 * division `pending.ts`/`plans.ts`/`messages.ts` keep small. What the store now
 * answers is narrower — "do I personally hold a killable handle for this id?" —
 * and it can only ever answer yes for a child this process spawned itself.
 *
 * Persisting pids instead (so a restart could still stop them) was refused:
 * pids are reused. A pid recorded before a restart may belong to something else
 * entirely by the time anyone presses Stop, and a stale record is indistinguishable
 * from a live one, so the failure mode is signalling an innocent process. A handle
 * cannot be stale — it dies with the process that holds it. The cost is stated
 * where the user can see it: after a dashboard restart the handle is gone, so
 * `stopStates()` omits the id and no Stop control renders on that row.
 *
 * A restart still drops every entry, live children included — `detached` +
 * `unref()` is deliberate, and restarting the dashboard while sessions work is
 * an ordinary thing to do, so there is no shutdown reaper.
 *
 * One timer, and only while a stop is in flight: {@link stopSession} arms the
 * SIGKILL escalation. It is `unref()`ed, so it can never hold the process open,
 * and {@link resetLaunches} clears any that are armed. Expiry is still lazy —
 * the client polls every 3s, so it is evaluated inside {@link listLaunching}.
 */
interface Entry {
  sessionId: string;
  projectName: string;
  projectPath: string;
  prompt: string;
  startedAtMs: number;
  /**
   * `'running'` is internal-only — an adopted (or TTL-promoted) child that is
   * still alive. {@link listLaunching} never emits one and {@link toPublic} is
   * never called for one, so the public `LaunchingSession.state` union stays
   * the two-state contract Tasks 3/4 already consume.
   */
  state: 'launching' | 'running' | 'failed';
  exitCode?: number;
  error?: string;
  /** When `state` became `'failed'`; undefined while still `'launching'`. Kept separate from `startedAtMs` so `FAIL_TTL_MS` measures time-since-failure, not time-since-launch. */
  failedAtMs?: number;
  /**
   * This launch resumes an existing session rather than starting one — its id
   * already names a transcript on disk, so `adoptLaunched` must skip it (the
   * first poll would otherwise delete it instantly, swallowing any failure).
   * It leaves the store via a clean (code 0) exit while `launching`, the same TTLs, `stopSession`, or a failure.
   */
  resume: boolean;
  /** The session this one is a copy of, and the account it runs on: a second click must not make a second copy ({@link copyLaunching}). */
  copyFrom?: string;
  accountUuid?: string;
  /** The live child, for {@link stopSession}. Null only in the (rare) synchronous-throw path. */
  child: ChildProcess | null;
  /**
   * When a graceful stop was asked for; undefined until then. Set on a
   * `'running'` entry only, and it is what makes {@link stopSession} idempotent
   * (a double-tap must not re-signal) and what {@link escalateStop} measures
   * `STOP_GRACE_MS` from.
   */
  stopRequestedAtMs?: number;
  /** The armed SIGKILL escalation, so {@link resetLaunches} can clear it. */
  escalateTimer?: ReturnType<typeof setTimeout>;
  /** {@link forceStopSession} signalled it. Kept apart from `stopRequestedAtMs`, which arms the graceful path's idempotence and escalation. */
  forceStopped?: boolean;
}

const entries = new Map<string, Entry>();

/**
 * Sessions this server stopped, as `sessionId → ms the child exited` (or the stop, for a launch killed before adoption). RAM-only, like `entries`.
 *
 * Why it exists: a Stop mid-turn leaves the transcript recent and unfinished, and the scan's liveness gate is per cwd, so any other `claude` in the same
 * folder keeps the row reading `working` for the whole active window — and the drawer offers resume only to `idle`/`incomplete`. The scan treats a marked
 * row as dead until a record newer than the mark lands. A restart drops the marks, which costs at most the rest of one active window.
 */
const stopped = new Map<string, number>();

/** Stderr tail kept on a failed launch, in characters. Bounds memory regardless of how much a crashing process writes. */
export const STDERR_TAIL_CAP = 2048;

/**
 * How long a `launching` entry survives with no adoption before `listLaunching`
 * stops treating it as a launch. Its child is not necessarily orphaned at that
 * point — if it is still alive the entry is *promoted* to `'running'` rather
 * than dropped (see {@link listLaunching}).
 */
export const LAUNCH_TTL_MS = 60_000;

/**
 * How long a graceful stop waits before {@link escalateStop} escalates to
 * SIGKILL.
 *
 * A constant, not a config setting: `LAUNCH_TTL_MS`, `FAIL_TTL_MS` and
 * `MAX_LAUNCHING` are all exported constants for the same reason — an env var
 * would drag `.env.example`, `README.md`, `docs/workflows/configuration.md` and
 * `config.ts` along for a number nobody tunes.
 *
 * 5 seconds, not the ~30 the idea first guessed. This grace is not "let real
 * work finish" — the user pressed Stop — it is only "let the CLI flush and exit
 * on SIGTERM before we SIGKILL it".
 */
export const STOP_GRACE_MS = 5_000;

/** How long a `failed` entry survives after failing, so a phone that never looks does not accumulate them. */
export const FAIL_TTL_MS = 5 * 60_000;

/** Characters of the prompt kept in the store for display. The child on stdin still gets the full, untruncated prompt. */
export const PROMPT_PREVIEW_CAP = 120;

/**
 * How many entries still in the `'launching'` state may sit in this store
 * before `serveSpawn` answers 429 (`api.ts`). The accident rail, not a security
 * boundary: a caller with launch rights can simply prompt one session into
 * spawning more, so this exists to stop a *mistake* — a retry loop, a flaky
 * phone connection, a double-tap that beats React's re-render — from becoming N
 * real `claude` processes burning the account's quota. `transcribe.ts`
 * single-flights its own child for the same reason.
 *
 * What it counts is deliberately narrow, on both axes:
 *
 *  - **`'launching'` only.** A `failed` entry lingers for `FAIL_TTL_MS`
 *    (5 minutes) purely so the UI can explain itself, and it holds no process
 *    at all — letting it hold a slot would lock a user out of launching for
 *    five minutes after four transient failures, with a 429 that explains
 *    nothing. The rail bounds concurrent *processes*, so it counts them.
 *  - **The pre-adoption window only** (~3s, until `adoptLaunched` sees the id
 *    on disk). It therefore bounds **rapid-fire POSTs**, not the number of live
 *    sessions — ten launches a minute apart all succeed, because each has left
 *    the store before the next arrives. Capping live sessions would need the
 *    session registry this store is explicitly not (see the charter above).
 *    A resume is never adopted (its transcript already exists), so it counts
 *    for its first {@link RESUME_RAIL_MS} instead, then leaves the count while
 *    its entry lives on (#764).
 */
export const MAX_LAUNCHING = 4;

/**
 * How long a resume entry counts toward {@link MAX_LAUNCHING}: one dashboard poll, the window a fresh launch holds before adoption. Past it the entry
 * stays `'launching'` — the per-id 409 `already resuming` and the `LAUNCH_TTL_MS` promotion still read it — but no longer holds a slot.
 */
export const RESUME_RAIL_MS = 3_000;

/**
 * The accident rail: N POSTs would otherwise be N live `claude` processes on the account's real quota. `listLaunching()` is also what expires stale
 * entries, so a burst that has already aged out doesn't hold the door shut. Only `'launching'` rows count: a `failed` one lingers for FAIL_TTL_MS
 * (5 min) so the UI can explain itself, holds no process, and must not lock the user out of launching. A resume row counts only for its first
 * {@link RESUME_RAIL_MS}: nothing adopts it, so otherwise it would hold a slot until it exits or the 60 s TTL (#764). Both spawn handlers ask it at
 * the same point — after their last await, so the count and `launch()` stay one synchronous step — and answer the 429
 * themselves.
 */
export function launchRailFull(now: number = Date.now()): boolean {
  return listLaunching(now).filter(e => e.state === 'launching' && (!e.resume || now - e.startedAtMs < RESUME_RAIL_MS)).length >= MAX_LAUNCHING;
}

/** Whether a copy of `original` onto this account is still starting, so its row is not there yet to show the first click worked. */
export function copyLaunching(original: string, accountUuid: string | undefined): boolean {
  listLaunching(); // expires stale entries
  return [...entries.values()].some(e => e.state === 'launching' && e.copyFrom === original && e.accountUuid === accountUuid);
}

/**
 * `state` is passed in rather than read off `e` so the compiler enforces what
 * the charter asserts: `'running'` is internal-only and never crosses into the
 * public `LaunchingSession` union. `listLaunching`, the sole caller, has already
 * skipped those entries, and narrowing at the call site is what proves it —
 * where reading `e.state` here would need a cast that asserts the invariant away.
 */
function toPublic(e: Entry, state: LaunchingSession['state']): LaunchingSession {
  const out: LaunchingSession = {
    sessionId: e.sessionId,
    projectName: e.projectName,
    projectPath: e.projectPath,
    prompt: e.prompt,
    startedAtMs: e.startedAtMs,
    state
  };
  if (e.exitCode !== undefined) out.exitCode = e.exitCode;
  if (e.error !== undefined) out.error = e.error;
  if (e.resume) out.resume = true;
  return out;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Is this child still running? Both codes are null until it ends, then exactly
 * one of them is set (`exitCode` for a normal exit, `signalCode` for a kill) —
 * so checking either alone misreads the other kind of death as still-alive.
 */
function childAlive(child: ChildProcess | null): boolean {
  return !!child && child.exitCode === null && child.signalCode === null;
}

/**
 * Drop a `'running'` entry (and disarm any escalation it had armed), reporting
 * whether it did. False for an unknown id or an entry in any other state, which
 * is what lets the exit handlers use it as a guard: `launching` and `failed`
 * entries fall through to the behaviour they have always had.
 */
function dropIfRunning(sessionId: string, child: ChildProcess): boolean {
  const entry = entries.get(sessionId);
  if (!entry || entry.state !== 'running') return false;
  if (!ownedBy(entry, child)) return false;
  // The child is already gone; an armed SIGKILL has nothing left to reach, and
  // leaving it armed keeps a dead entry's timer alive for the rest of the grace.
  if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
  entries.delete(sessionId);
  if (entry.stopRequestedAtMs !== undefined || entry.forceStopped) stopped.set(sessionId, Date.now());
  return true;
}

/**
 * Drop a `launching` resume entry whose child exited 0, reporting whether it did. A resume's transcript already existed, so a clean exit leaves
 * nothing for adoption to find — and `adoptLaunched` skips resumes anyway — so without this the entry lingered for `LAUNCH_TTL_MS`, refusing the next
 * resume with 409 `already resuming` and holding a `MAX_LAUNCHING` slot (#675). Same id-reuse guard as `dropIfRunning`.
 */
function dropCleanResume(sessionId: string, child: ChildProcess): boolean {
  const entry = entries.get(sessionId);
  if (!entry || !entry.resume || entry.state !== 'launching') return false;
  if (!ownedBy(entry, child)) return false;
  if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
  entries.delete(sessionId);
  return true;
}

/**
 * Does `entry` still belong to `child`?
 *
 * Every handler `launch` registers closes over a **session id**, not over the
 * entry, and re-looks it up when it fires. An id is not unique over time: a
 * resume reuses the transcript's id deliberately, so a second `launch` for the
 * same id can replace the entry while the first child is still alive. Without
 * this check the first child's eventual `'exit'` reaches whatever entry now
 * holds that id and deletes or fails it — a live session losing its handle
 * because an unrelated, older process finally died.
 *
 * That is precisely the promise the store's charter makes ("hold the live
 * handle for as long as the child lives"), so the check belongs on every path a
 * stale handler can reach: this, and {@link fail}.
 */
function ownedBy(entry: Entry, child: ChildProcess): boolean {
  return entry.child === child;
}

/**
 * Mark an entry failed. A no-op if it is already gone — adopted, or already
 * expired out of the map — so a late `exit`/`error` can never resurrect an
 * entry `adoptLaunched` already removed.
 */
function fail(sessionId: string, exitCode: number | undefined, error: string, child?: ChildProcess): void {
  const entry = entries.get(sessionId);
  if (!entry) return;
  // Same id-reuse guard as `dropIfRunning`: a stale handler must not mark a
  // *newer* entry failed, which would draw a red "launch failed" row for a
  // launch that is running perfectly well. `child` is omitted only on the
  // synchronous-throw path, where no child object exists to compare against and
  // the entry can only be the one just created.
  if (child && !ownedBy(entry, child)) return;
  entry.state = 'failed';
  entry.exitCode = exitCode;
  entry.error = scrubSecretText(error).slice(-STDERR_TAIL_CAP);
  entry.failedAtMs = Date.now();
}

/**
 * The env a launched child runs with. `serveSpawn` lists a trimmed launch's plugins under it too, so the inventory sees the `@inline` plugins
 * `CLAUDE_CODE_PLUGIN_DIRS` gives the child.
 *
 * The child inherits this server's environment — minus CLAUDE_CODE_ENTRYPOINT.
 * A server started from inside another Claude Code context (a desktop-app
 * terminal, a Claude-driven shell) carries that marker, and a child that
 * inherits it stamps it into the transcript instead of `sdk-cli` — losing the
 * `dashboard` pill and the right to be resumed (`sessionSurface`, scan.ts).
 * Measured both ways on CLI 2.1.233: with the variable the transcript says
 * `claude-desktop`; without it a `-p` run says `sdk-cli`. `delete`, not an
 * `undefined` assignment: this Node build happens to omit undefined-valued
 * keys (measured), but that is filtering behaviour to not lean on — an
 * absent key needs no guarantee at all. CLAUDE_DASHBOARD_ONESHOT is deleted
 * for the same reason: a server started inside a one-shot session's shell
 * would otherwise turn the reply hold off for every child it spawns. The one
 * value set back is this tool's own label, under SPAWN_OWN_ENTRYPOINT.
 *
 * With a `folder`, CLAUDE_CONFIG_DIR is that login's and never the server's own, which a server started inside another account's session carries.
 */
export function spawnEnv(config: Config, oneShot: boolean, handOverId?: string, folder?: LoginFolder | null): NodeJS.ProcessEnv {
  const env = folder ? folderEnv(process.env, folder.dir) : { ...process.env };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (config.spawnOwnEntrypoint) env.CLAUDE_CODE_ENTRYPOINT = DASHBOARD_ENTRYPOINT;
  delete env.CLAUDE_DASHBOARD_ONESHOT;
  if (oneShot) env.CLAUDE_DASHBOARD_ONESHOT = '1';
  // A desktop launch's first turn (`kickoff`): the Stop hook holds it for a phone reply when you are away, as it would a desktop-app turn, so a question
  // asked while you are gone reaches you (docs/subsystems/spawn-resume.md §Launching in the desktop app). The value is the session's own id, so a
  // `claude -p` the session starts inherits a marker that names some other session and gets nothing from it. Deleted first for the same reason as above.
  delete env.CLAUDE_DASHBOARD_HANDOVER;
  if (handOverId) env.CLAUDE_DASHBOARD_HANDOVER = handOverId;
  return env;
}

/**
 * Start a new headless `claude -p` session in `ref`'s directory. Mints the
 * session id (unless the caller passed `freshId`), registers the store entry *before* spawning (so a spawner that
 * throws synchronously still has somewhere to record the failure), spawns
 * detached with the prompt piped to stdin, and returns the id immediately —
 * the caller never waits on the child.
 *
 * Failure can reach the store from four independent places, and all four
 * route through {@link fail}, which is safe to call more than once (or after
 * the entry is gone): a synchronous throw from the spawner itself; the
 * child's own `'error'` event (e.g. a typo'd `CLAUDE_BIN` — async ENOENT,
 * which the cached probe never catches); an `'error'` on the `stdin`/`stderr`
 * streams themselves (a stream is its own `EventEmitter` — an unhandled
 * `'error'` there, e.g. a write-side EPIPE, throws and takes the whole
 * process down, independently of the child's own `'error'` handler); and a
 * nonzero/non-null `'exit'`. `'close'` only *refines* the exit-time message
 * once stdio has actually finished draining — see its handler below for why
 * it cannot simply replace `'exit'`.
 */
export function launch(
  config: Config, ref: ProjectRef, input: Omit<SpawnInput, 'sessionId'>, resumeId?: string, freshId?: string
): string {
  // A resume reuses the transcript's own id — minting one would tell the CLI
  // to fork, and the handler needs the same id back to keep the row stable.
  // `freshId` is a fresh launch's id minted by the caller, which names its
  // plugin-trim file before the child exists; it is never a resume.
  const sessionId = resumeId ?? freshId ?? randomUUID();
  const entry: Entry = {
    sessionId,
    projectName: ref.name,
    projectPath: ref.path,
    prompt: input.prompt.slice(0, PROMPT_PREVIEW_CAP),
    startedAtMs: Date.now(),
    state: 'launching',
    resume: resumeId !== undefined,
    ...(input.copyFrom ? { copyFrom: input.copyFrom } : {}),
    ...(input.folder ? { accountUuid: input.folder.accountUuid } : {}),
    child: null
  };
  // A resume reuses an existing id, so this `set` can replace a live entry —
  // the store is keyed by id and cannot hold two children for one. `serveSpawn`
  // is what stops that happening (it 409s on `hasLiveChild`); this only makes
  // sure the replaced entry cannot leave an armed SIGKILL behind with nothing
  // left able to clear it, since `dropIfRunning`/`resetLaunches` reach entries
  // by id and would never see it again.
  const replaced = entries.get(sessionId);
  if (replaced?.escalateTimer) clearTimeout(replaced.escalateTimer);
  entries.set(sessionId, entry);
  // A resume of a stopped session writes to the same transcript; its mark no longer describes it.
  stopped.delete(sessionId);

  const args = buildSpawnArgs({ ...input, sessionId, resume: resumeId !== undefined });
  const doSpawn = spawner ?? nodeSpawn;

  const env = spawnEnv(config, input.oneShot === true, input.kickoff === true ? sessionId : undefined, input.folder);

  let child: ChildProcess;
  try {
    child = doSpawn(config.claudeBin, args, { cwd: ref.path, env, detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (err) {
    fail(sessionId, undefined, errMessage(err));
    return sessionId;
  }
  entry.child = child;
  if (input.folder) {
    recordWhenStarted(child, {
      sessionId, accountUuid: input.folder.accountUuid, atMs: entry.startedAtMs, ...(input.copyFrom ? { copyOf: input.copyFrom } : {}),
      ...(resumeId !== undefined && input.allowAccountSwitch ? { switched: true as const } : {})
    });
  }

  // A stream is its own EventEmitter with its own 'error' event; the child's
  // 'error' handler further down does NOT cover it. Without a listener here,
  // an async EPIPE (the child dies, or never reads stdin, before the write
  // finishes) throws unhandled and takes this whole process down — observed
  // on Node 22. Attached before the write/end below on principle, though the
  // error, being async, cannot land synchronously inside them.
  child.stdin?.on('error', err => {
    fail(sessionId, undefined, errMessage(err), child);
  });
  child.stdin?.write(input.prompt);
  child.stdin?.end();

  // Twice what `fail` keeps: its cut comes after the secrets are redacted, so a cut inside a secret leaves no piece of it without its name (#1009).
  let stderrTail = '';
  // A read can end inside a character (#1008).
  const decoder = new StringDecoder('utf8');
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrTail = (stderrTail + decoder.write(chunk)).slice(-2 * STDERR_TAIL_CAP);
  });
  child.stderr?.on('error', err => {
    fail(sessionId, undefined, errMessage(err), child);
  });
  child.on('exit', (code, signal) => {
    // A `running` entry that exits is simply over — delete it, whatever the
    // code, and before any `fail` logic can see it. It was a real session with
    // a real row for however long it lived; resurrecting it as a red "launch
    // failed" phantom because it ended nonzero (or because the user stopped it,
    // which exits by signal) would be a lie about a launch that plainly worked.
    if (dropIfRunning(sessionId, child)) return;
    // A clean (code 0) exit of a fresh launch is left alone: a fast run can
    // finish before the next scan ever sees it, and the transcript — not the
    // exit — is what matters then. Adoption or the launching-state TTL settle
    // it from here. A resume has no such gap (its transcript already existed),
    // so its clean exit settles the entry now.
    if (code === 0) { dropCleanResume(sessionId, child); return; }
    fail(sessionId, code ?? undefined, stderrTail || (signal ? `terminated by signal ${signal}` : `exited with code ${code}`), child);
  });
  child.on('close', (code, signal) => {
    // Node documents 'exit' as able to fire before a child's stdio has
    // actually finished draining — `transcribe.ts`'s own child runner reads
    // on 'close' for exactly this reason — so stderrTail can still grow
    // between the 'exit' handler above and this one. This handler only
    // *refines* the message with whatever arrived since; it must not become
    // the sole path, because a spawn that never started at all (bad
    // `claudeBin`) fires no 'exit' and reaches 'close' with a synthetic
    // negative libuv code (e.g. -2 ENOENT, -13 EACCES) — refining on that
    // would clobber the far more useful message the 'error' handler below
    // already set. Guard on all three: a tail actually arrived, `code` is
    // not the signal-kill `null`, and `code` is a genuine positive exit code
    // (0 is deliberately excluded too — the same clean-exit rule as above,
    // since a process can write stray, non-fatal output to stderr and still
    // exit 0).
    // Same delete-first rule as 'exit'. Reached on its own when the child died
    // in a way that produced no 'exit' at all (a spawn that never started), and
    // harmless when 'exit' already dropped the entry — `dropIfRunning` is a
    // no-op for an id that has left the map.
    if (dropIfRunning(sessionId, child)) return;
    if (!stderrTail || code === null || code <= 0) return;
    fail(sessionId, code, stderrTail, child);
  });
  child.on('error', err => {
    fail(sessionId, undefined, errMessage(err), child);
  });

  child.unref();
  return sessionId;
}

/**
 * Every launch the store still remembers, minus whatever just expired.
 * Expiry is evaluated lazily here rather than on a timer: `pending.ts`/
 * `plans.ts`/`messages.ts` each need a reaper because nothing else would ever
 * read their entries, but the dashboard already polls every 3s, so the next
 * `listLaunching` call is strictly simpler and cannot hold the process open.
 *
 * `now` is a parameter, not `Date.now()` read internally, so a test can
 * simulate elapsed time without faking the clock.
 */
export function listLaunching(now: number = Date.now()): LaunchingSession[] {
  const out: LaunchingSession[] = [];
  for (const [id, entry] of entries) {
    // A `running` entry is a real session with a row of its own from the scan.
    // It is neither reported here (that would draw a second, phantom "launching"
    // row for it) nor TTL'd (its handle is the point — it leaves when the child
    // exits, not when a clock runs out).
    if (entry.state === 'running') continue;
    if (entry.state === 'launching' && now - entry.startedAtMs > LAUNCH_TTL_MS) {
      // Past the TTL this is no longer a *launch*, but that says nothing about
      // the child. If it is still alive, promote rather than drop: losing the
      // handle would silently make a live session unstoppable. This is also the
      // only route to `running` a resume entry has — `adoptLaunched` skips those
      // on purpose — so a resumed session becomes stoppable here, and not before
      // (the documented LAUNCH_TTL_MS blind spot).
      if (childAlive(entry.child)) entry.state = 'running';
      else entries.delete(id);
      continue;
    }
    if (entry.state === 'failed' && now - (entry.failedAtMs ?? entry.startedAtMs) > FAIL_TTL_MS) {
      entries.delete(id);
      continue;
    }
    out.push(toPublic(entry, entry.state));
  }
  return out;
}

/**
 * The sessions handler calls this with the ids it just scanned off disk, before
 * serializing its response — a launch that became a real session stops being
 * reported as one. It no longer *removes* the entry: the entry transitions to
 * `'running'` and keeps its child handle, which is what makes the session
 * stoppable for the rest of its life. `listLaunching` skips `running` entries,
 * so the visible effect is unchanged.
 *
 * Returns how many entries this call transitioned. An id already `running`
 * counts 0 — adoption happens once, and the dashboard re-scans the same id
 * every 3s thereafter.
 */
export function adoptLaunched(ids: string[]): number {
  let n = 0;
  for (const id of ids) {
    // A resume entry's id names a transcript that already exists, so seeing it
    // in a scan proves nothing — adopting it here would swallow a failure
    // before the user's next poll could ever render it. Resume entries reach
    // `running` from the other end, via the TTL promotion in `listLaunching`,
    // and otherwise leave through a clean exit, `stopSession` or a failure.
    const entry = entries.get(id);
    if (!entry || entry.resume || entry.state !== 'launching') continue;
    // A child that exited 0 while launching was left for adoption to settle (the `'exit'` handler). Promoting it would leak a `running` entry nothing
    // ever removes, and keep `launchEntryState` answering `running` for a dead child (#521) — drop it, as the TTL promotion in `listLaunching` does.
    if (!childAlive(entry.child)) {
      if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
      entries.delete(id);
      continue;
    }
    entry.state = 'running';
    n++;
  }
  return n;
}

/**
 * What a stop request did. `'stopping'` is the honest answer for the graceful
 * path: SIGTERM is a request, and whether the child honours it is not knowable
 * synchronously — the escalation to SIGKILL is what makes it eventually true.
 */
export type StopResult = 'not-found' | 'stopped' | 'stopping';

/**
 * Stop a session this server spawned. The one entry point for both halves of a
 * spawned child's life — a launch still inside its pre-adoption window, and a
 * session that has been running for an hour.
 *
 *  - unknown id, a `failed` entry, or an entry with no child handle →
 *    `'not-found'`. Nothing is signalled. This is also the post-restart case:
 *    the handle died with the old process, so there is nothing to stop.
 *  - a `launching` entry → the pre-adoption behaviour, unchanged: SIGTERM the
 *    *handle* (not the group) and remove the entry immediately, so a launch the
 *    user stopped vanishes from the list rather than lingering as a `failed`
 *    row for `FAIL_TTL_MS` labelled as an error they never hit. `'stopped'`.
 *  - a `running` entry with a stop already in flight → `'stopping'`, and **no
 *    second signal**. A double-tap on a phone must not re-signal, and must not
 *    push the escalation deadline back.
 *  - a `running` entry otherwise → record the request, SIGTERM the group, arm
 *    the SIGKILL escalation, `'stopping'`.
 *
 * `now` is a parameter for the same reason `listLaunching`'s is: the suite's
 * runner is synchronous, so a test drives the grace window by passing times
 * rather than by waiting.
 */
export function stopSession(id: string, now: number = Date.now()): StopResult {
  const entry = entries.get(id);
  if (!entry || !entry.child || entry.state === 'failed') return 'not-found';

  if (entry.state === 'launching') {
    entry.child.kill('SIGTERM');
    entries.delete(id);
    // No exit handler will see this entry again, so the mark is stamped now. A record the dying child writes after it lifts the mark early.
    stopped.set(id, now);
    return 'stopped';
  }

  if (entry.stopRequestedAtMs !== undefined) return 'stopping';
  // Checked before anything is recorded: marking an entry `stopping` when the
  // signal could never land would leave the row saying `stopping…` forever,
  // with no escalation able to finish it.
  if (signalablePid(entry.child) === null) return 'not-found';

  entry.stopRequestedAtMs = now;
  signalGroup(entry.child, 'SIGTERM');
  console.error(`[dashboard] stop: SIGTERM to group of ${id} (pid ${entry.child.pid})`);
  // The timer firing IS the evidence the grace elapsed, so its callback hands
  // `escalateStop` the due time rather than letting it re-read the wall clock.
  // Timers run on the loop's monotonic clock; a `Date.now()` read ahead of it
  // (an early fire, a WSL2 clock step) used to veto the SIGKILL, and nothing
  // re-armed it (bug-28). `stopStates` backstops any escalation still lost.
  const due = now + STOP_GRACE_MS;
  // unref'd so a pending escalation can never hold the process open — the same
  // rule every timer in this codebase follows. Cleared by `dropIfRunning` when
  // the child exits first, which is the ordinary case.
  entry.escalateTimer = setTimeout(() => { escalateStop(id, due); }, STOP_GRACE_MS);
  entry.escalateTimer.unref?.();
  return 'stopping';
}

/**
 * SIGKILL a running session's group outright, skipping the grace window — what
 * the UI's `force stop` sends when the user will not wait.
 *
 * `running` entries only. A `launching` entry answers `'not-found'`: that path
 * is already an immediate kill, so there is nothing to escalate past.
 *
 * Deletion is deliberately left to the `'exit'` handler rather than done here.
 * SIGKILL cannot be caught, so an exit always follows, and letting the one
 * handler own removal keeps a single path out of the store.
 */
export function forceStopSession(id: string): StopResult {
  const entry = entries.get(id);
  if (!entry || entry.state !== 'running') return 'not-found';
  if (!signalGroup(entry.child, 'SIGKILL')) return 'not-found';
  entry.forceStopped = true;
  return 'stopped';
}

/**
 * Escalate a graceful stop to SIGKILL once the grace has elapsed. Reports
 * whether it actually signalled.
 *
 * Exported, and taking `now`, so the synchronous test runner can drive it
 * directly — the armed timer's callback is nothing but a call to this, passing
 * its own due time as `now`, and {@link stopStates} calls it as the backstop.
 *
 * False (and silent) unless every one of these holds: the entry still exists,
 * it is `running`, a stop was actually requested, `STOP_GRACE_MS` has elapsed
 * since, and the child is still alive. That last clause is what keeps a
 * SIGKILL from being fired at a session that already exited on the SIGTERM —
 * by then the pgid may belong to something else entirely.
 */
export function escalateStop(id: string, now: number = Date.now()): boolean {
  const entry = entries.get(id);
  if (!entry || entry.state !== 'running') return false;
  if (entry.stopRequestedAtMs === undefined) return false;
  if (now - entry.stopRequestedAtMs < STOP_GRACE_MS) return false;
  const signalled = signalGroup(entry.child, 'SIGKILL');
  console.error(`[dashboard] stop: escalation for ${id} ${signalled ? `sent SIGKILL (pid ${entry.child?.pid})` : 'refused: child already gone'}`);
  return signalled;
}

/**
 * Which spawned sessions can be stopped right now, and whether a stop is
 * already under way. Injected into the scan by the sessions handler, the same
 * way `messageSessionIds()` is — a Map rather than a Set because the one field
 * carries two states.
 *
 * Not a pure read: it is also the backstop that SIGKILLs a stop past its grace
 * (see the loop). `now` is a parameter for the tests, like `escalateStop`'s.
 *
 * Only `running` entries with a live child appear. An id that is absent means
 * "not stoppable", which is the honest answer for a terminal-started session,
 * for a resume still inside its `LAUNCH_TTL_MS` window, and for anything
 * spawned before the last dashboard restart.
 */
export function stopStates(now: number = Date.now()): ReadonlyMap<string, StopState> {
  const out = new Map<string, StopState>();
  for (const [id, entry] of entries) {
    if (entry.state !== 'running' || signalablePid(entry.child) === null) continue;
    // The backstop for a lost escalation (bug-28): a stop past its grace whose
    // child is still alive gets its SIGKILL here, on the next 3 s poll, rather
    // than saying `stopping…` until someone presses Force stop. Lazy, like the
    // expiry `listLaunching` does on the same poll. Still listed as `stopping`
    // until the exit handler drops the entry.
    if (entry.stopRequestedAtMs !== undefined) escalateStop(id, now);
    out.set(id, entry.stopRequestedAtMs === undefined ? 'ready' : 'stopping');
  }
  return out;
}

/**
 * Does this server still hold a live child for `id`?
 *
 * The same predicate as "is it stoppable" ({@link stopStates}), exposed for the
 * one caller that needs it as a *refusal*: `serveSpawn`'s resume guard. That
 * guard's job is "don't put a second writer on a session that is still running",
 * and until this existed it could only see sessions holding a question, plan or
 * reply socket, plus ones still inside their pre-adoption window
 * (`listLaunching`). It could not see the case this store now knows about — an
 * adopted session, mid-tool-call or lingering after its turn, holding nothing
 * but a live process.
 *
 * Not the whole of that problem: this can only answer for children *this*
 * process spawned, so a terminal session, or one spawned before the last
 * restart, still answers false. What the CLI itself does with two writers on one
 * transcript is `bug-19`.
 */
export function hasLiveChild(id: string): boolean {
  const entry = entries.get(id);
  return !!entry && entry.state === 'running' && signalablePid(entry.child) !== null;
}

/**
 * Did this server spawn `id`, and is that child still alive — whether or not the scan has adopted it yet?
 *
 * The Stop hook's headless-hold gate (`serveMessageWait`, #781). A headless session can only be answered from the dashboard when the dashboard is
 * the one that launched it; any other program's `claude -p` is blocking on its exit with nobody to reply. Wider than {@link hasLiveChild} on purpose:
 * a fresh launch stays `launching` until adoption, and a resume for all of `LAUNCH_TTL_MS`, and a short resumed reply turn reaches its first Stop
 * inside that window. Answers false after a restart, which only costs a hold: the session stops normally and Resume still works.
 */
export function ownsLiveChild(id: string): boolean {
  const entry = entries.get(id);
  return !!entry && (entry.state === 'launching' || entry.state === 'running') && signalablePid(entry.child) !== null;
}

/**
 * The stop marks (see `stopped`), pruning any older than `ttlMs` first. The caller passes the scan's active window: past it the transcript reads stale
 * anyway, so the status ladder no longer needs the mark. `now` is a parameter for the tests, like `stopStates`'.
 */
export function stoppedSessions(now: number, ttlMs: number): ReadonlyMap<string, number> {
  for (const [id, at] of stopped) if (now - at > ttlMs) stopped.delete(id);
  return new Map(stopped);
}

/** The store's state for `id`, `null` once the entry has left it (adopted and exited, stopped, or expired). Read by the desktop hand-over watch. */
export function launchEntryState(id: string): Entry['state'] | null {
  return entries.get(id)?.state ?? null;
}

/** Test seam: drop every entry, disarming any escalation timers they had armed. */
export function resetLaunches(): void {
  for (const entry of entries.values()) {
    if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
  }
  entries.clear();
  stopped.clear();
}
