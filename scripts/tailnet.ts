/**
 * tailnet.ts — publish the dashboard onto this machine's tailnet.
 *
 *   pnpm tailnet                  # HTTPS on 443 → the local port
 *   pnpm tailnet -- --http        # plain HTTP, tailnet port == local port
 *   pnpm tailnet:local            # the same, without the `--` dance
 *   pnpm tailnet status
 *   pnpm tailnet down             # and `pnpm tailnet:local down`
 *   pnpm tailnet -- --dry-run     # print the tailscale command, run nothing
 *
 * `pnpm tunnel` is the same script under its older name. `pnpm tailnet:local`
 * is it with `--http` already applied — `parseArgs` is order-independent, so
 * any subcommand or flag you add lands after it (`pnpm tailnet:local status`,
 * `pnpm tailnet:local down`, `pnpm tailnet:local --dry-run`).
 *
 * ## Why a script rather than the one-liner it replaces
 *
 * `pnpm tunnel` used to be literally `tailscale serve --bg 5174`. A serve
 * registration typed by hand stores a *copy* of the port inside tailscaled —
 * outside this repo, outside git, and surviving reboots. But which port the
 * dashboard actually holds comes from `.env`, as `WEB_PORT`, read through
 * `loadConfig`. This machine's `.env` already sits on a
 * non-default `WEB_PORT`, so the two had drifted apart, and
 * `docs/subsystems/remote-access.md` carried a standing "keep them in sync"
 * warning as the only defence. The symptom of losing that race is a bare 502
 * from Tailscale on the phone, which reads as a Tailscale fault rather than a
 * stale mapping.
 *
 * So the number lives in exactly one place — `.env`, read by the same
 * `loadConfig` the server and `vite.config.ts` read — and this script asks for
 * it, so no target is ever typed by hand. `test/infra/tailnet.test.ts` asserts
 * against this file's own source text that no dashboard port literal appears
 * in here at all.
 *
 * What is already registered still outlives a change of `WEB_PORT`. On 443 the next `up` replaces the old target, and `status` says where it points until then.
 * A plain-HTTP listener carries its old number itself, so a later `up` or `down` does not touch it: all three commands name such listeners, with the command
 * that removes each. The script keeps no record of its own, which would be a second number to keep in sync, and never removes one by itself: backlog-manager
 * registers the same shape on the same node, and nothing in tailscaled says whose it is.
 *
 * A `tailscale serve` that someone runs without `--bg` holds its listener only while it runs. No `off` ends it and no `up` may replace it, so it is never a
 * left-over: a failed `down` says what holds the listener, and `status` names every one, because `tailscale serve status` itself leaves them out.
 *
 * Ported from backlog-manager's `scripts/tailnet.mjs`, which exists for the
 * same reason one variable over.
 *
 * ## Why two modes, and why HTTPS is the default
 *
 * backlog-manager serves plain HTTP with the tailnet port and the loopback port
 * carrying the same number, which is a genuinely nicer property: one number per
 * project, identical wherever you type it. Over HTTPS this script gives that up
 * for 443, the one port that needs no number in the URL.
 *
 * Here that trade lands the other way round, because of one feature:
 * [dictation](../docs/subsystems/dictation.md)'s `getUserMedia` refuses to run
 * outside a secure context, so over a plain-http tailnet URL the phone can
 * never record. HTTPS on 443 is therefore the default — `https://<host>.<your
 * tailnet>.ts.net`, no port, a real browser-trusted certificate — and `--http`
 * opts into the matching-port shape for the case HTTPS cannot serve: a tailnet
 * that has never had HTTPS certificates enabled in the admin console. When a
 * second project on this node already holds 443, HTTPS on another port, typed by
 * hand, comes first: it keeps dictation working, and `--http` does not.
 *
 * The two are not exclusive. The listeners are 443 and `<port>`, so both can be
 * registered at once; `down` takes the same flag as the `up` that made it, and for
 * plain HTTP the same `WEB_PORT` too, since that is the listener's own number.
 *
 * ## What is safe to expose this way
 *
 * Never Funnel. Every read endpoint here is open — full transcripts, chat
 * history, `/api/git-stats` repo paths and branch names, `/api/configs/file`
 * config bodies — and with `CLAUDE_BIN` set,
 * `/api/spawn` starts a real Claude Code session on this machine. A tailnet is
 * private WireGuard between your own devices and device identity is the auth,
 * which is why tailnet peers write without `ANSWER_TOKEN` while Settings › Shared ›
 * Trust tailnet devices is on, and why a public front must not lean on that. See
 * `../docs/subsystems/remote-access.md`.
 *
 * The plain-HTTP mode is not a hole in that: the hop from the phone to this
 * machine is WireGuard-encrypted end to end, and the HTTP exists only inside
 * that tunnel, between tailscaled and a loopback socket. What it costs is the
 * browser's secure-context flag, and so dictation, and nothing else.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, type Config } from '../server/lib/config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where the tailscale CLI lives. Linux first, because that is what this repo
 * runs on; the Homebrew paths cover a Mac, and the fourth is the CLI embedded in
 * the GUI app, which is what you have if Tailscale came from the App Store —
 * there the binary is never on PATH, and `which tailscale` finding nothing is
 * not the same as Tailscale being absent. The last is Tailscale installed on the
 * Windows side of WSL, where no Linux CLI exists: Windows forwards its own loopback
 * into WSL, so a serve registered there reaches the same 127.0.0.1 port.
 */
export const CLI_CANDIDATES = [
  '/usr/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/mnt/c/Program Files/Tailscale/tailscale.exe'
];

/**
 * The only port literal this file is allowed to contain, and it is not a
 * dashboard port: it is the one HTTPS listener that needs no port in the URL.
 */
const HTTPS_LISTEN_PORT = 443;

export type Mode = 'https' | 'http';

/**
 * The one port this script fronts: `WEB_PORT`, the port `pnpm dev` serves the UI
 * on. Deliberately not offered a choice of prod `PORT` as well — the tailnet
 * route exists to be iterated against, prod static-serves the built
 * `client/dist` and so shows no change until `pnpm build` plus a `pnpm start`
 * restart, and a second target would put a second number back into a script
 * whose whole point is that there is only ever one.
 */
export function resolvePort(config: Config): number {
  const port = config.webPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`WEB_PORT is not a usable port: ${JSON.stringify(port)}`);
  }
  return port;
}

/** What a listener is proxied to. */
const localTarget = (port: number): string => `http://127.0.0.1:${port}`;

/**
 * In `http` mode the tailnet side and the loopback side carry the same number on
 * purpose: tailscaled answers this machine's tailnet address, the dev server
 * answers 127.0.0.1, and the two never contend for one socket.
 */
export function serveArgs(mode: Mode, port: number): string[] {
  const listen = mode === 'https' ? `--https=${HTTPS_LISTEN_PORT}` : `--http=${port}`;
  return ['serve', '--bg', listen, localTarget(port)];
}

/** Undoes the above. `off` takes the *listener's* port, not the target's. */
export function offArgs(mode: Mode, port: number): string[] {
  const listen = mode === 'https' ? `--https=${HTTPS_LISTEN_PORT}` : `--http=${port}`;
  return ['serve', listen, 'off'];
}

/** The URL to type into the phone. HTTPS on 443 needs no port; HTTP does. */
export function serveUrl(mode: Mode, host: string, port: number): string {
  return mode === 'https' ? `https://${host}` : `http://${host}:${port}`;
}

/** The CLI as `--dry-run` prints it: quoted when the path holds a space (the Windows one does), so the line can be pasted into a shell. */
export const shownCli = (cli = 'tailscale'): string => (cli.includes(' ') ? `"${cli}"` : cli);

export const findCli = (candidates: string[] = CLI_CANDIDATES): string | undefined =>
  candidates.find(candidate => fs.existsSync(candidate));

/** What came of one run of the CLI. `unstartable` means it never ran as tailscale, so nothing about the tailnet can explain it. */
type Outcome =
  | { kind: 'worked'; stdout: string }
  | { kind: 'unstartable'; reason: string }
  | { kind: 'killed'; signal: string }
  | { kind: 'failed'; code: number };

/** Why a CLI that is there and executable still counts as not started. */
export const notRunning = (cli: string): string =>
  'the file is there, but it does not run: `version` fails too'
  + (cli.startsWith('/mnt/') ? ' — check that WSL may start Windows programs' : '');

/**
 * The one place the CLI is run. `quiet` collects its output instead of showing it, and is for the script's own questions, which are best effort.
 *
 * `spawnSync` reports a program the system will not start in `.error`, but not always: a file in a format the system refuses (`tailscale.exe` with Windows
 * programs switched off in WSL) is handed to `/bin/sh`, and all that is left is a code. So a shown call that fails with a code also asks for `version`, which
 * needs no daemon and no login: when that fails too, the CLI does not run at all.
 */
function runCli(cli: string, args: string[], { quiet = false } = {}): Outcome {
  const { error, signal, status, stdout } = spawnSync(cli, args, { encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' });
  if (error) return { kind: 'unstartable', reason: (error as NodeJS.ErrnoException).code ?? error.message };
  if (signal) return { kind: 'killed', signal };
  if (status === 0) return { kind: 'worked', stdout: stdout ?? '' };
  if (!quiet && runCli(cli, ['version'], { quiet: true }).kind !== 'worked') return { kind: 'unstartable', reason: notRunning(cli) };
  return { kind: 'failed', code: status ?? 1 };
}

/** The failures that say nothing about the tailnet, so no login, operator, certificate or port advice follows. Returns the exit code; 2 is also "not found". */
function reportNotRun(cli: string, outcome: Extract<Outcome, { kind: 'unstartable' | 'killed' }>): number {
  if (outcome.kind === 'killed') {
    process.stderr.write(`\ntailscale was ended by ${outcome.signal} before it finished.\n`);
    return 1;
  }
  process.stderr.write(`\ncould not start ${shownCli(cli)}: ${outcome.reason}\n`);
  return 2;
}

interface Listener {
  port: number;
  mode: Mode;
  /** What `/` is proxied to; undefined when it serves something else, such as a folder. */
  target: string | undefined;
  /** Held by a running `tailscale serve` without `--bg`. */
  foreground: boolean;
}

/** The part of `serve status --json` read here (Tailscale's `ipn/serve.go`); any of it may be missing. `Foreground` is keyed by session. */
interface ServeConfig {
  TCP?: Record<string, { HTTP?: boolean; HTTPS?: boolean } | null> | null;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string } | null> | null } | null> | null;
  Foreground?: Record<string, ServeConfig | null> | null;
}

/** The web listeners of one configuration: the background one, or that of one foreground session. */
function listenersOf(config: ServeConfig | null, foreground: boolean): Listener[] {
  const web = Object.entries(config?.Web ?? {});
  return Object.entries(config?.TCP ?? {}).flatMap(([port, tcp]) => {
    const mode: Mode | undefined = tcp?.HTTPS ? 'https' : tcp?.HTTP ? 'http' : undefined;
    if (!mode) return [];
    // Keyed `<host>:<port>`.
    const target = web.filter(([key]) => key.slice(key.lastIndexOf(':') + 1) === port).map(([, site]) => site?.Handlers?.['/']?.Proxy).find(Boolean);
    return [{ port: Number(port), mode, target, foreground }];
  });
}

/** What tailscaled has registered on this node, by any project. Undefined when it cannot be told, which is not the same as an empty list. */
function registered(cli: string): Listener[] | undefined {
  const answer = runCli(cli, ['serve', 'status', '--json'], { quiet: true });
  if (answer.kind !== 'worked') return undefined;
  let config: ServeConfig | null;
  try {
    config = JSON.parse(answer.stdout) as ServeConfig | null;
  } catch {
    return undefined;
  }
  return [...listenersOf(config, false), ...Object.values(config?.Foreground ?? {}).flatMap(session => listenersOf(session, true))];
}

const FOREGROUND_HOLDER = 'held by a foreground `tailscale serve` (one without --bg): stop that command to end it, `off` does not';

const shownTarget = ({ target }: Listener): string => (target ? `points at ${target}` : 'has no proxy on /');

/** Name the listeners an earlier `WEB_PORT` may have left: the shape `up --http` makes, on another number. Only named, never removed (see the header). */
async function printLeftOvers(cli: string, port: number, listeners: Listener[] | undefined): Promise<void> {
  const left = (listeners ?? []).filter(l => !l.foreground && l.mode === 'http' && l.port !== port && l.target === localTarget(l.port));
  if (left.length === 0) return;
  const lines = ['', 'plain HTTP is also registered on these ports, by an earlier WEB_PORT or by another project — remove only what is yours:'];
  for (const { port: old } of left) {
    lines.push(`  ${old}: ${(await listening(old)) ? 'listening' : 'nothing there'} — ${shownCli(cli)} ${offArgs('http', old).join(' ')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Is anything actually behind the port? `serve` registers happily against a dead
 * target and the failure surfaces on the phone as a bare 502, so it is worth one
 * connect attempt and a warning here. A refused connection is the answer, not an
 * error — hence the promise resolving either way.
 */
function listening(port: number, timeout = 400): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * This machine's MagicDNS name, so the script can print the URL rather than
 * leaving you to reconstruct it. Best-effort: MagicDNS can be off, in which case
 * the tailnet IP is the honest answer — and note that an IP can only ever be
 * used with `--http`, since the certificate is issued for the DNS name.
 */
function tailnetHost(cli: string): string | undefined {
  const answer = runCli(cli, ['status', '--json'], { quiet: true });
  if (answer.kind !== 'worked') return undefined;
  try {
    const self = JSON.parse(answer.stdout).Self ?? {};
    const dns = String(self.DNSName || '').replace(/\.$/, '');
    return dns || (self.TailscaleIPs ?? [])[0];
  } catch {
    return undefined;
  }
}

const shownListener = (mode: Mode, port: number): string => (mode === 'https' ? `HTTPS on ${HTTPS_LISTEN_PORT}` : `HTTP on ${port}`);

/** For any change to the node's serve configuration, `off` included. */
const LOGIN_AND_OPERATOR_ADVICE = [
  'If it said `Logged out.`, this node has no tailnet identity yet — check',
  'with `tailscale status`, then:',
  '  sudo tailscale set --operator=$USER   # once, so the rest needs no sudo',
  '  tailscale up                          # opens a browser login',
  '',
  'If it complained about access, this user is not the tailscaled operator:',
  '  sudo tailscale set --operator=$USER',
  ''
];

/**
 * `serve` is an operator-only operation: it edits the node's configuration, so
 * tailscaled refuses it from a user who is neither root nor the declared
 * operator. The remedy is one command, but this script will not run it — a
 * helper that silently escalates to change your machine's network config is
 * worse than an error message. Print the fix, let the human decide.
 *
 * Four causes, because the CLI's own output does not always name the one you
 * have. The logged-out case comes first: it answers with `Logged out.` and
 * nothing else, and the operator advice is then the wrong fix — there is no
 * tailnet identity for a serve to hang off yet, so no amount of permission
 * helps. `up` needs root as well, so the two remedies are ordered: claim the
 * operator flag once, then log in without sudo forever after.
 */
function reportServeFailure(mode: Mode, port: number): void {
  const lines = ['', `tailscale refused to serve ${shownListener(mode, port)}.`, '', ...LOGIN_AND_OPERATOR_ADVICE];
  if (mode === 'https') {
    lines.push(
      'If it complained about HTTPS or a certificate, this tailnet has never had',
      'HTTPS certificates enabled — a one-time switch on the admin DNS page:',
      '  https://login.tailscale.com/admin/dns',
      'Until then use `pnpm tailnet -- --http`, which needs no certificate (and',
      'no secure context, so dictation stays disabled on it).',
      ''
    );
  }
  lines.push(
    `If it complained about the port, something else may already hold that`,
    'listener on the tailnet side — `pnpm tailnet status` lists what is',
    'registered. A node\'s ports are shared across every project on it.',
    ''
  );
  if (mode === 'https') {
    lines.push(
      `If another project holds ${HTTPS_LISTEN_PORT}, serve HTTPS on another port by hand, which keeps`,
      'dictation working:',
      `  tailscale serve --bg --https=<another port> http://127.0.0.1:${port}`,
      'or use `pnpm tailnet -- --http`, where dictation stays disabled.',
      ''
    );
  }
  process.stderr.write(lines.join('\n'));
}

/**
 * An `off` that failed. Tailscale refuses one for a listener it does not hold in the background, and no permission fixes that, so the list has the answer when
 * it lacks the listener or has it only in the foreground.
 */
function reportOffFailure(mode: Mode, port: number, listeners: Listener[] | undefined): void {
  const listener = shownListener(mode, port);
  const listenPort = mode === 'https' ? HTTPS_LISTEN_PORT : port;
  const held = listeners?.filter(l => l.mode === mode && l.port === listenPort);
  let lines = ['', `tailscale could not switch off ${listener}.`, '', ...LOGIN_AND_OPERATOR_ADVICE];
  if (held?.length === 0) lines = ['', `nothing is registered for ${listener}.`, ''];
  else if (held?.every(l => l.foreground)) lines = ['', `${listener} is ${FOREGROUND_HOLDER}.`, ''];
  process.stderr.write(lines.join('\n'));
}

interface Ctx {
  mode: Mode;
  /** The local port being fronted — the target of the proxy, never the listener. */
  port: number;
  cli: string | undefined;
  dryRun: boolean;
}

async function up({ mode, port, cli: found, dryRun }: Ctx): Promise<number> {
  if (dryRun) {
    process.stdout.write(`${shownCli(found)} ${serveArgs(mode, port).join(' ')}\n`);
    return 0;
  }
  const cli = found as string;

  if (!(await listening(port))) {
    // Not fatal: registering before the dashboard is up is a reasonable order to
    // work in, and the registration persists across reboots. Worth saying out
    // loud, though, because the symptom on the phone gives no hint of the cause.
    process.stdout.write(
      `warning: nothing is listening on 127.0.0.1:${port} — start it with \`pnpm dev\`\n`
    );
  }

  const outcome = runCli(cli, serveArgs(mode, port));
  if (outcome.kind === 'failed') {
    reportServeFailure(mode, port);
    return outcome.code;
  }
  if (outcome.kind !== 'worked') return reportNotRun(cli, outcome);

  const host = tailnetHost(cli) ?? '<this-machine>.<your-tailnet>.ts.net';
  process.stdout.write(`\nserving ${serveUrl(mode, host, port)} to your tailnet\n`);
  process.stdout.write(`  → 127.0.0.1:${port}\n`);
  // This machine being awake is the actual day-to-day failure mode, and no
  // amount of correct configuration survives it.
  process.stdout.write(
    'reachable from anywhere you are logged into the tailnet, while this machine is awake\n'
  );
  if (mode === 'http') {
    process.stdout.write(
      'note: plain HTTP is not a secure context, so dictation renders disabled on this URL\n'
    );
    // The moment an old listener is left behind: this one took today's number and the last one kept its own.
    await printLeftOvers(cli, port, registered(cli));
  }
  return 0;
}

async function down({ mode, port, cli: found, dryRun }: Ctx): Promise<number> {
  if (dryRun) {
    process.stdout.write(`${shownCli(found)} ${offArgs(mode, port).join(' ')}\n`);
    return 0;
  }
  const cli = found as string;
  const outcome = runCli(cli, offArgs(mode, port));
  if (outcome.kind === 'unstartable') return reportNotRun(cli, outcome);

  const listeners = mode === 'http' || outcome.kind === 'failed' ? registered(cli) : undefined;
  let code = 0;
  if (outcome.kind === 'failed') {
    reportOffFailure(mode, port, listeners);
    code = outcome.code;
  } else if (outcome.kind === 'killed') {
    code = reportNotRun(cli, outcome);
  }
  if (mode === 'http') await printLeftOvers(cli, port, listeners);
  return code;
}

async function status({ port, cli: found, dryRun }: Ctx): Promise<number> {
  if (dryRun) {
    process.stdout.write(`${shownCli(found)} serve status\n`);
    return 0;
  }
  const cli = found as string;
  const outcome = runCli(cli, ['serve', 'status']);
  const alive = await listening(port);
  process.stdout.write(`\n127.0.0.1:${port}: ${alive ? 'listening' : 'nothing there'}\n`);
  if (outcome.kind === 'failed') {
    process.stderr.write(`\ntailscale could not list what is registered (exit code ${outcome.code}).\n`);
    return outcome.code;
  }
  if (outcome.kind !== 'worked') return reportNotRun(cli, outcome);

  const listeners = registered(cli);
  // Said as a fact, not a fault: another project may hold 443 on purpose.
  const https = listeners?.find(l => !l.foreground && l.mode === 'https' && l.port === HTTPS_LISTEN_PORT);
  if (https && https.target !== localTarget(port)) {
    process.stdout.write(`${shownListener('https', port)} ${shownTarget(https)}; \`pnpm tailnet\` would point it at ${localTarget(port)} (WEB_PORT)\n`);
  }
  // Whatever they point at: the CLI's list above does not show them, and tailscaled refuses `up` on a port one of them holds.
  for (const l of listeners?.filter(l => l.foreground) ?? []) {
    process.stdout.write(`${l.mode.toUpperCase()} on ${l.port} ${shownTarget(l)}; ${FOREGROUND_HOLDER}\n`);
  }
  await printLeftOvers(cli, port, listeners);
  return 0;
}

/** Exported for the suite, which runs each one live against a stub CLI: the path comes in with the context, so `findCli` and the real one are never reached. */
export const COMMANDS = { up, down, status };
type Command = keyof typeof COMMANDS;

const isCommand = (value: string): value is Command => Object.hasOwn(COMMANDS, value);

export interface ParsedArgs {
  command: Command;
  mode: Mode;
  dryRun: boolean;
}

/**
 * `[up|down|status] [--http|--https] [--dry-run]`, every part optional. A bare
 * `--` is dropped rather than read as the command: `pnpm tailnet -- --http` is
 * how pnpm forwards a flag, and the separator arrives here as its own argv entry
 * — reading it as the subcommand made the documented invocation exit 2 in the
 * script this was ported from.
 */
export function parseArgs(argv: string[]): ParsedArgs | { error: string } {
  let command: Command = 'up';
  let mode: Mode | undefined;
  let dryRun = false;
  let sawCommand = false;

  for (const arg of argv) {
    if (arg === '--' || arg === '') continue;
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--http' || arg === '--https') {
      const next = arg.slice(2) as Mode;
      if (mode !== undefined && mode !== next) return { error: 'pick one of --http or --https' };
      mode = next;
    } else if (!sawCommand && isCommand(arg)) {
      command = arg;
      sawCommand = true;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }

  return { command, mode: mode ?? 'https', dryRun };
}

/**
 * The one reader of the port. `.env` is resolved from the repo root rather than
 * `process.cwd()` so the script behaves the same run from a subdirectory as it
 * does through `pnpm`, which always starts at the root.
 */
function loadRepoConfig(): Config {
  return loadConfig({ envPath: path.join(REPO_ROOT, '.env') });
}

/** `candidates` is where to look for the CLI. */
export async function main(argv: string[], candidates: string[] = CLI_CANDIDATES): Promise<number> {
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    process.stderr.write('usage: tailnet [up|down|status] [--http|--https] [--dry-run]\n');
    return 2;
  }
  const { command, mode, dryRun } = parsed;

  let port: number;
  try {
    port = resolvePort(loadRepoConfig());
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }

  // Resolved after the port so that --dry-run works on a machine without
  // Tailscale at all: the command it would run is a fact about this repo's
  // configuration, not about what happens to be installed.
  const cli = findCli(candidates);
  if (!cli && !dryRun) {
    process.stderr.write(
      `tailscale CLI not found. Looked in:\n${candidates.map(p => `  ${p}`).join('\n')}\n`
    );
    return 2;
  }

  return COMMANDS[command]({ mode, port, cli, dryRun });
}

// Guarded so the suite can import the helpers without registering anything as a
// side effect.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
