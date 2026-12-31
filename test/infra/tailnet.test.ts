/**
 * `scripts/tailnet.ts` — the tailnet publisher, and the one place the served
 * port is decided.
 *
 * The bug this file exists to prevent: `pnpm tunnel` used to be the literal
 * one-liner `tailscale serve --bg 5174`, while the port the dashboard actually
 * holds comes out of `.env` as `WEB_PORT`, through `loadConfig`. A
 * `tailscale serve` registration stores a *copy* of that number inside
 * tailscaled — outside this repo, outside git, surviving reboots — so the moment
 * `.env` moved, the copy kept pointing at the old port and the phone got a bare
 * 502 from Tailscale, which reads as a Tailscale fault rather than a stale
 * mapping. This machine's `.env` already sits on a non-default `WEB_PORT`, so it
 * was not hypothetical; `docs/subsystems/remote-access.md` carried a standing
 * "keep them in sync" warning as the only defence.
 *
 * So the assertions below are less about a CLI's output format than about two
 * properties: every port in the emitted command came from `loadConfig`, and the
 * script contains no port literal of its own for one to drift away from.
 *
 * Three parts. The pure helpers are imported and called directly. The command
 * dispatch runs as a real CLI under `--dry-run`, because that is where the argv
 * parsing and the exit codes live — and a test that reconfigured this machine's
 * network to prove a string would be a worse test than no test. The live paths of `up`, `down` and `status` run against a stub CLI whose absolute path is
 * passed in through `COMMANDS`. A stub on `PATH` would not do: `findCli` reads only absolute paths, so it would find the real CLI whatever `PATH` says.
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { captured, type Captured } from '../captured-output.js';
import { loadConfig } from '../../server/lib/config.js';
import {
  CLI_CANDIDATES,
  COMMANDS,
  main,
  notRunning,
  offArgs,
  parseArgs,
  resolvePort,
  serveArgs,
  serveUrl,
  shownCli
} from '../../scripts/tailnet.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(REPO, 'scripts', 'tailnet.ts');

/** A port no real config here uses, so a leak from `.env` cannot fake a pass. */
const WEB_PORT = '5199';

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the CLI with `WEB_PORT` pinned: the repo's own `.env` holds a real value
 * for it, and a developer who also exports one must not decide this suite.
 * `process.env` beats the file inside `loadConfig`, so setting it here fixes the
 * port these cases assert on.
 */
function tailnet(args: string[], extraEnv: Record<string, string> = {}): Result {
  const env = { ...process.env, WEB_PORT, ...extraEnv };
  const r = spawnSync(TSX, [SCRIPT, ...args, '--dry-run'], { encoding: 'utf8', env });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** `count` different ports nothing listens on: all are held at once, then let go. */
async function freePorts(count: number): Promise<number[]> {
  const probes = Array.from({ length: count }, () => net.createServer());
  for (const probe of probes) await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const ports = probes.map(probe => (probe.address() as net.AddressInfo).port);
  for (const probe of probes) await new Promise<void>(resolve => probe.close(() => resolve()));
  return ports;
}

const freePort = async (): Promise<number> => (await freePorts(1))[0];

/** Run `fn` with a listener on `port`. */
async function withListener(port: number, fn: () => Promise<void>): Promise<void> {
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  try { await fn(); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

/** What the message after a refused `serve` must say, in either mode; the last one is for HTTPS alone. Written out here, never read from the script. */
const REMEDIES = ['Logged out.', 'tailscale status', 'sudo tailscale set --operator=$USER', 'tailscale up'];
const CERTIFICATE_REMEDY = 'https://login.tailscale.com/admin/dns';

/** One listener as `serve status --json` holds it: `scheme` is the listener's, `handler` what answers on `/`. */
interface Listener { port: number; scheme: 'HTTP' | 'HTTPS'; handler: Record<string, string> }
const proxy = (port: number): Record<string, string> => ({ Proxy: `http://127.0.0.1:${port}` });
/** The shape `up --http` leaves behind: plain HTTP, listener and target with one number. */
const plain = (port: number): Listener => ({ port, scheme: 'HTTP', handler: proxy(port) });

/** These listeners as one configuration, in the shape of Tailscale's `ipn/serve.go`. */
const serveConfig = (listeners: Listener[]): object => ({
  TCP: Object.fromEntries(listeners.map(l => [l.port, { [l.scheme]: true }])),
  Web: Object.fromEntries(listeners.map(l => [`box.tail.ts.net:${l.port}`, { Handlers: { '/': l.handler } }]))
});

/** The stub's answer to `serve status --json` for these listeners. */
const listJson = (...listeners: Listener[]): string => `printf '%s' '${JSON.stringify(serveConfig(listeners))}'`;
/** The same for listeners held by a `tailscale serve` without `--bg`: tailscaled keeps those apart, one configuration per session. */
const foregroundJson = (...listeners: Listener[]): string =>
  `printf '%s' '${JSON.stringify({ Foreground: Object.fromEntries(listeners.map((l, i) => [`session${i}`, serveConfig([l])])) })}'`;

/** The one printed line that holds `text`. */
function lineWith(out: string, text: string): string {
  const lines = out.split('\n').filter(line => line.includes(text));
  assert.strictEqual(lines.length, 1, `expected one line with ${text} in: ${out}`);
  return lines[0];
}

const statusJson = (dnsName: string, ips: string[] = []): string => `printf '%s' '${JSON.stringify({ Self: { DNSName: dnsName, TailscaleIPs: ips } })}'`;

export async function run(): Promise<number> {
  console.log('\n=== tailnet.ts (publishing the dashboard to the tailnet) ===\n');
  let p = 0, f = 0;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tailnet-'));
  const envFile = (body: string): string => {
    const file = path.join(dir, `env-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(file, body);
    return file;
  };
  const source = fs.readFileSync(SCRIPT, 'utf8');
  /** The script minus its comments — where a stray literal would actually bite. */
  const code = source
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

  const r = (ok: boolean): void => { ok ? p++ : f++; };

  /**
   * A stand-in for the tailscale CLI: logs its arguments, one call per line, then runs the shell line given for that call. `list` answers
   * `serve status --json`, `serve` every other `serve …`, `status` the node's own `status …`. `mode` 0644 makes it a file the system will not start.
   */
  const stub = ({ serve = 'exit 0', status = 'exit 0', list = "printf '{}'", version = 'exit 0', mode = 0o755 }:
    { serve?: string; status?: string; list?: string; version?: string; mode?: number }): { cli: string; calls: () => string[] } => {
    const home = fs.mkdtempSync(path.join(dir, 'stub-'));
    const cli = path.join(home, 'tailscale');
    const log = path.join(home, 'calls.log');
    fs.writeFileSync(cli, `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n  'serve status --json') ${list} ;;\n  serve*) ${serve} ;;\n  status*) ${status} ;;\n  version) ${version} ;;\nesac\n`, { mode });
    return { cli, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
  };

  // --- the emitted commands -------------------------------------------------

  r(test('defaults to HTTPS on 443 fronting WEB_PORT, with no port in the URL', () => {
    const { status, stdout } = tailnet([]);
    assert.strictEqual(status, 0, stdout);
    // 443 is the listener and WEB_PORT is the target: unlike the http mode the
    // two numbers are deliberately different, because 443 is the one HTTPS port
    // that needs no number in the URL.
    assert.strictEqual(
      // Everything after the CLI, whose own path may be quoted and hold a space.
      stdout.trim().replace(/^("[^"]*"|\S+) /, ''),
      `serve --bg --https=443 http://127.0.0.1:${WEB_PORT}`
    );
  }));

  r(test('--http mirrors the local port onto the tailnet side', () => {
    const { status, stdout } = tailnet(['--http']);
    assert.strictEqual(status, 0, stdout);
    // One number, both sides: tailscaled answers this machine's tailnet address
    // and the dev server answers 127.0.0.1, so they never contend for a socket.
    assert.match(stdout, new RegExp(`serve --bg --http=${WEB_PORT} http://127\\.0\\.0\\.1:${WEB_PORT}`));
  }));

  r(test('never fronts prod PORT — WEB_PORT is the only target there is', () => {
    // Deliberately no second target: a choice of ports would put a second
    // number back into the script, and prod static-serves the built client so
    // nothing appears there until `pnpm build` plus a restart.
    const { status, stderr } = tailnet(['prod'], { PORT: '4399' });
    assert.notStrictEqual(status, 0);
    assert.match(stderr, /prod/);
    assert.strictEqual(tailnet([], { PORT: '4399' }).stdout.includes('4399'), false);
  }));

  r(test('down removes the listener it created, in either mode', () => {
    // `off` takes the *listener's* port, not the target's — a mismatch here
    // would leave a serve registered that `pnpm tailnet down` could never undo.
    assert.match(tailnet(['down']).stdout, /serve --https=443 off/);
    assert.match(tailnet(['down', '--http']).stdout, new RegExp(`serve --http=${WEB_PORT} off`));
  }));

  r(test('status asks tailscaled rather than guessing', () => {
    const { status, stdout } = tailnet(['status']);
    assert.strictEqual(status, 0, stdout);
    assert.match(stdout, /serve status/);
  }));

  // --- argv parsing ---------------------------------------------------------

  r(test('drops the bare -- that pnpm forwards, rather than reading it as a command', () => {
    // `pnpm tailnet -- --http` is how a flag reaches the script through pnpm,
    // and the separator arrives as its own argv entry. Reading it as the
    // subcommand made the documented invocation exit 2 in the ported original.
    const { status, stdout } = tailnet(['--', '--http']);
    assert.strictEqual(status, 0, stdout);
    assert.match(stdout, new RegExp(`serve --bg --http=${WEB_PORT}`));
  }));

  r(test('rejects an unknown argument by name instead of guessing', () => {
    const { status, stderr } = tailnet(['sideways']);
    assert.notStrictEqual(status, 0);
    assert.match(stderr, /sideways/);
    assert.match(stderr, /usage:/);
  }));

  r(test('refuses --http and --https together', () => {
    const { status, stderr } = tailnet(['--http', '--https']);
    assert.notStrictEqual(status, 0);
    assert.match(stderr, /--http/);
  }));

  r(test('parseArgs defaults, and every part optional', () => {
    assert.deepStrictEqual(parseArgs([]), { command: 'up', mode: 'https', dryRun: false });
    assert.deepStrictEqual(parseArgs(['down', '--http', '--dry-run']),
      { command: 'down', mode: 'http', dryRun: true });
    // Order is not significant: the flag and the command interleave freely.
    assert.deepStrictEqual(parseArgs(['--http', 'status']),
      { command: 'status', mode: 'http', dryRun: false });
    assert.deepStrictEqual(parseArgs(['--https', '--https']),
      { command: 'up', mode: 'https', dryRun: false });
    assert.ok('error' in parseArgs(['up', 'down']), 'two commands is not a thing');
  }));

  // --- the port comes from .env, through loadConfig -------------------------

  r(test('reads the port out of .env, so the target never has to be kept in sync', () => {
    // The property the whole script exists for. Not a second parser: the same
    // loadConfig the server and vite.config.ts use, so there is one reader.
    const file = envFile('# comment\nWEB_PORT=5211\nPORT=4211\n');
    assert.strictEqual(resolvePort(loadConfig({ envPath: file })), 5211);
  }));

  r(test('an exported variable beats the file, as it does for the server itself', () => {
    const file = envFile('WEB_PORT=5211\n');
    const before = process.env.WEB_PORT;
    process.env.WEB_PORT = '5222';
    try {
      assert.strictEqual(resolvePort(loadConfig({ envPath: file })), 5222);
    } finally {
      if (before === undefined) delete process.env.WEB_PORT; else process.env.WEB_PORT = before;
    }
  }));

  r(test('a missing .env is not an error — the defaults are the answer', () => {
    // The ordinary case on a fresh checkout: .env is gitignored, and that is
    // precisely when the compiled-in defaults have to apply.
    const before = process.env.WEB_PORT;
    delete process.env.WEB_PORT;
    try {
      const config = loadConfig({ envPath: path.join(dir, 'absent', '.env') });
      assert.strictEqual(resolvePort(config), 5174);
    } finally {
      if (before !== undefined) process.env.WEB_PORT = before;
    }
  }));

  r(test('refuses a port that is not a port, naming the key', () => {
    // A caller passing a hand-built config, or a future loader that stops
    // sanitising: better a named error here than a tailscale complaint about
    // flags.
    const config = loadConfig({ envPath: envFile('') });
    for (const bad of [0, -1, 70000, Number.NaN, 5184.5]) {
      assert.throws(() => resolvePort({ ...config, webPort: bad }), /WEB_PORT/);
    }
  }));

  // --- invariants over the source ------------------------------------------

  r(test('hardcodes no dashboard port of its own', () => {
    // The one invariant worth asserting against the source text: any dashboard
    // port literal in here is a second place the number lives, which is exactly
    // the drift that produced the 502.
    for (const port of ['5173', '5174', '5184', '4173', WEB_PORT]) {
      assert.strictEqual(code.match(new RegExp(`\\b${port}\\b`)), null,
        `port ${port} is hardcoded in scripts/tailnet.ts`);
    }
    // 443 is allowed, and only as the named constant: it is a Tailscale
    // listener number, not a dashboard port, and --https accepts nothing else
    // that omits the port from the URL.
    assert.match(code, /HTTPS_LISTEN_PORT = 443/);
  }));

  r(test('the serve URL carries a port only when it needs one', () => {
    const host = 'box.example.ts.net';
    // 443 is implicit in https://, and the certificate is issued for the DNS
    // name — printing :443 would invite someone to type it into the http form.
    assert.strictEqual(serveUrl('https', host, 5211), `https://${host}`);
    assert.strictEqual(serveUrl('http', host, 5211), `http://${host}:5211`);
  }));

  r(test('both args builders agree on the listener, per mode', () => {
    assert.deepStrictEqual(serveArgs('https', 5211), ['serve', '--bg', '--https=443', 'http://127.0.0.1:5211']);
    assert.deepStrictEqual(offArgs('https', 5211), ['serve', '--https=443', 'off']);
    assert.deepStrictEqual(serveArgs('http', 5211), ['serve', '--bg', '--http=5211', 'http://127.0.0.1:5211']);
    assert.deepStrictEqual(offArgs('http', 5211), ['serve', '--http=5211', 'off']);
  }));

  r(test('finds the Windows-side CLI under WSL, after every native one, and prints its path quoted', () => {
    const windows = '/mnt/c/Program Files/Tailscale/tailscale.exe';
    assert.strictEqual(CLI_CANDIDATES.at(-1), windows);
    assert.strictEqual(shownCli(windows), `"${windows}"`);
    assert.strictEqual(shownCli('/usr/bin/tailscale'), '/usr/bin/tailscale');
    assert.strictEqual(shownCli(undefined), 'tailscale');
  }));

  // --- the live paths, against a stub CLI ------------------------------------

  r(await testAsync('up: a refused https serve returns the CLI\'s code, claims nothing, and names every remedy', async () => {
    // The failure a fresh WSL node actually hits: `tailscale serve` prints the
    // single word `Logged out.` and nothing else, and a message offering only
    // --operator sends you after a permission problem you do not have. The
    // certificate remedy is the https-mode equivalent — a tailnet that never
    // enabled HTTPS refuses 443 and the fix is a one-time admin-console switch,
    // not anything on this machine.
    const port = await freePort();
    const { cli, calls } = stub({ serve: 'exit 7' });
    const { code, stdout, stderr } = await captured(() => COMMANDS.up({ mode: 'https', port, cli, dryRun: false }));
    assert.strictEqual(code, 7);
    assert.deepStrictEqual(calls(), [`serve --bg --https=443 http://127.0.0.1:${port}`, 'version']);
    assert.ok(!stdout.includes('serving '), stdout);
    for (const remedy of [...REMEDIES, CERTIFICATE_REMEDY]) assert.ok(stderr.includes(remedy), `failure message lost its ${remedy} remedy`);
    // 443 held by another project: HTTPS on another port keeps dictation working, so it comes before plain http. Only Funnel is limited to three ports.
    const byHand = stderr.search(new RegExp(`tailscale serve --bg --https=<[^>]+> http://127\\.0\\.0\\.1:${port}\\b`));
    assert.ok(byHand >= 0, `no HTTPS on another port in the message: ${stderr}`);
    assert.ok(stderr.indexOf('--http`', byHand) > byHand, 'plain http is offered after it');
    assert.doesNotMatch(stderr, /slots|8443|10000/);
  }));

  r(await testAsync('up: a refused http serve names the same remedies but not the certificate one', async () => {
    const port = await freePort();
    const { cli, calls } = stub({ serve: 'exit 7' });
    const { code, stderr } = await captured(() => COMMANDS.up({ mode: 'http', port, cli, dryRun: false }));
    assert.strictEqual(code, 7);
    assert.deepStrictEqual(calls(), [`serve --bg --http=${port} http://127.0.0.1:${port}`, 'version']);
    for (const remedy of REMEDIES) assert.ok(stderr.includes(remedy), `failure message lost its ${remedy} remedy`);
    assert.ok(!stderr.includes(CERTIFICATE_REMEDY), 'plain http needs no certificate');
  }));

  r(await testAsync('a CLI ended by a signal has no exit code, still counts as a failure, and gets no advice', async () => {
    const port = await freePort();
    for (const command of ['up', 'down', 'status'] as const) {
      const { cli, calls } = stub({ serve: 'kill -9 $$' });
      const { code, stderr } = await captured(() => COMMANDS[command]({ mode: 'https', port, cli, dryRun: false }));
      assert.strictEqual(code, 1, command);
      assert.ok(stderr.includes('SIGKILL'), `${command}: ${stderr}`);
      assert.ok(!stderr.includes('Logged out.'), `${command}: ${stderr}`);
      assert.ok(!calls().includes('version'), `${command} asked a CLI that did start whether it starts`);
    }
  }));

  r(await testAsync('up, down, status: a CLI the system will not start is reported with the reason, never as a refusal', async () => {
    const port = await freePort();
    for (const command of ['up', 'down', 'status'] as const) {
      const { cli } = stub({ mode: 0o644 });
      const { code, stdout, stderr } = await captured(() => COMMANDS[command]({ mode: 'http', port, cli, dryRun: false }));
      assert.strictEqual(code, 2, command);
      for (const part of ['could not start', cli, 'EACCES']) assert.ok(stderr.includes(part), `${command} lost ${part}: ${stderr}`);
      for (const advice of ['refused', 'Logged out.', '--operator']) assert.ok(!stderr.includes(advice), `${command} says ${advice}: ${stderr}`);
      if (command === 'status') assert.ok(stdout.includes(`127.0.0.1:${port}: nothing there`), stdout);
    }
  }));

  r(await testAsync('up, down, status: a CLI that starts and then runs nothing is reported the same way', async () => {
    // WSL with Windows programs switched off: the system refuses tailscale.exe as a bad format, spawnSync hands the file to /bin/sh, and the only sign left is
    // a code that is not 0. That `version` fails too is what tells it from a refusal.
    const port = await freePort();
    for (const command of ['up', 'down', 'status'] as const) {
      const { cli } = stub({ serve: 'exit 127', version: 'exit 127' });
      const { code, stdout, stderr } = await captured(() => COMMANDS[command]({ mode: 'https', port, cli, dryRun: false }));
      assert.strictEqual(code, 2, command);
      for (const part of ['could not start', cli]) assert.ok(stderr.includes(part), `${command} lost ${part}: ${stderr}`);
      for (const advice of ['refused', ...REMEDIES, CERTIFICATE_REMEDY]) assert.ok(!stderr.includes(advice), `${command} says ${advice}: ${stderr}`);
      if (command === 'status') assert.ok(stdout.includes(`127.0.0.1:${port}: nothing there`), stdout);
    }
  }));

  r(test('a CLI that does not run gets the WSL hint only on a Windows path', () => {
    assert.match(notRunning('/mnt/c/Program Files/Tailscale/tailscale.exe'), /WSL may start Windows programs/);
    assert.ok(!notRunning('/usr/bin/tailscale').includes('WSL'));
  }));

  r(await testAsync('up: an https serve prints the MagicDNS URL without its final dot, and no port', async () => {
    const { cli } = stub({ status: statusJson('box.tail.ts.net.') });
    const port = await freePort();
    const { code, stdout, stderr } = await captured(() => COMMANDS.up({ mode: 'https', port, cli, dryRun: false }));
    assert.strictEqual(code, 0);
    assert.ok(stdout.includes('serving https://box.tail.ts.net to your tailnet'), stdout);
    assert.strictEqual(stderr, '');
  }));

  r(await testAsync('up: with MagicDNS off an http serve prints the first tailnet IP, and says dictation is off', async () => {
    const { cli } = stub({ status: statusJson('', ['100.64.0.9', 'fd7a::1']) });
    const port = await freePort();
    const { code, stdout } = await captured(() => COMMANDS.up({ mode: 'http', port, cli, dryRun: false }));
    assert.strictEqual(code, 0);
    assert.ok(stdout.includes(`serving http://100.64.0.9:${port} to your tailnet`), stdout);
    assert.ok(stdout.includes('plain HTTP is not a secure context'), stdout);
  }));

  r(await testAsync('up: a host it cannot read is a placeholder in the URL, not a failure', async () => {
    const port = await freePort();
    for (const answer of ['exit 1', "echo 'not json'"]) {
      const { cli } = stub({ status: answer });
      const { code, stdout } = await captured(() => COMMANDS.up({ mode: 'https', port, cli, dryRun: false }));
      assert.strictEqual(code, 0, answer);
      assert.ok(stdout.includes('<this-machine>.<your-tailnet>.ts.net'), `${answer}: ${stdout}`);
    }
  }));

  r(await testAsync('up: warns when nothing listens on the target port, and only then', async () => {
    const port = await freePort();
    const { cli } = stub({ status: statusJson('box.tail.ts.net.') });
    const up = (): Promise<Captured> => captured(() => COMMANDS.up({ mode: 'https', port, cli, dryRun: false }));
    const warning = `warning: nothing is listening on 127.0.0.1:${port}`;
    assert.ok((await up()).stdout.includes(warning), 'no listener');
    await withListener(port, async () => { assert.ok(!(await up()).stdout.includes('warning:'), 'a listener'); });
  }));

  r(await testAsync('up --http: names a listener left from an earlier WEB_PORT, and not the one it just made', async () => {
    const [old, port] = await freePorts(2);
    const { cli, calls } = stub({ list: listJson(plain(old), plain(port)) });
    const { code, stdout } = await captured(() => COMMANDS.up({ mode: 'http', port, cli, dryRun: false }));
    assert.strictEqual(code, 0);
    assert.ok(stdout.includes(`${cli} serve --http=${old} off`), stdout);
    assert.ok(!stdout.includes(`serve --http=${port} off`), stdout);
    assert.ok(!calls().some(call => call.endsWith(' off')), 'up switched a listener off');
  }));

  r(await testAsync('down --http: switches off its own port, and only names an older listener — it may be another project\'s', async () => {
    const [old, port] = await freePorts(2);
    const { cli, calls } = stub({ list: listJson(plain(old)) });
    const { code, stdout } = await captured(() => COMMANDS.down({ mode: 'http', port, cli, dryRun: false }));
    assert.strictEqual(code, 0);
    assert.ok(stdout.includes(`${cli} serve --http=${old} off`), stdout);
    assert.ok(stdout.includes('another project'), stdout);
    assert.deepStrictEqual(calls().filter(call => call.endsWith(' off')), [`serve --http=${port} off`]);
  }));

  r(await testAsync('down --http: with nothing registered on the port it says so, and still names an older listener', async () => {
    const [old, port] = await freePorts(2);
    const empty = await captured(() => COMMANDS.down({ mode: 'http', port, cli: stub({ serve: 'exit 1' }).cli, dryRun: false }));
    assert.strictEqual(empty.code, 1);
    assert.ok(empty.stderr.includes(`nothing is registered for HTTP on ${port}`), empty.stderr);
    assert.ok(!empty.stderr.includes('Logged out.'), empty.stderr);
    assert.ok(!empty.stdout.includes(' off'), empty.stdout);
    const left = await captured(() => COMMANDS.down({ mode: 'http', port, cli: stub({ serve: 'exit 1', list: listJson(plain(old)) }).cli, dryRun: false }));
    assert.strictEqual(left.code, 1);
    assert.ok(left.stderr.includes(`nothing is registered for HTTP on ${port}`), left.stderr);
    assert.ok(left.stdout.includes(`serve --http=${old} off`), left.stdout);
  }));

  r(await testAsync('down: a refusal for a listener that is there keeps the operator advice', async () => {
    const port = await freePort();
    const https: Listener = { port: 443, scheme: 'HTTPS', handler: proxy(port) };
    for (const [mode, list, listener] of [['http', listJson(plain(port)), `HTTP on ${port}`], ['https', listJson(https), 'HTTPS on 443']] as const) {
      const { code, stderr } = await captured(() => COMMANDS.down({ mode, port, cli: stub({ serve: 'exit 3', list }).cli, dryRun: false }));
      assert.strictEqual(code, 3);
      assert.ok(stderr.includes(`could not switch off ${listener}`), stderr);
      assert.ok(stderr.includes('sudo tailscale set --operator=$USER'), stderr);
      assert.ok(!stderr.includes('nothing is registered'), stderr);
    }
  }));

  r(await testAsync('down: a listener held by a foreground `tailscale serve` is there, and neither `off` nor a permission ends it', async () => {
    const [other, port] = await freePorts(2);
    const on443: Listener = { port: 443, scheme: 'HTTPS', handler: proxy(port) };
    for (const [mode, held, listener] of [['http', plain(port), `HTTP on ${port}`], ['https', on443, 'HTTPS on 443']] as const) {
      const down = (list: string): Promise<Captured> =>
        captured(() => COMMANDS.down({ mode, port, cli: stub({ serve: 'exit 1', list }).cli, dryRun: false }));
      const { code, stderr } = await down(foregroundJson(plain(other), held));
      assert.strictEqual(code, 1);
      assert.ok(!stderr.includes('nothing is registered'), stderr);
      assert.match(lineWith(stderr, listener), /foreground `tailscale serve`.*stop that command/);
      for (const advice of REMEDIES) assert.ok(!stderr.includes(advice), `says ${advice}: ${stderr}`);
      // A session on some other port says nothing about this one.
      const elsewhere = await down(foregroundJson(plain(other)));
      assert.ok(elsewhere.stderr.includes(`nothing is registered for ${listener}`), elsewhere.stderr);
    }
  }));

  r(await testAsync('down: passes on the CLI\'s code, and a list it cannot read is not an empty one', async () => {
    const port = await freePort();
    const ok = stub({});
    const done = await captured(() => COMMANDS.down({ mode: 'https', port, cli: ok.cli, dryRun: false }));
    assert.deepStrictEqual([done.code, done.stderr], [0, '']);
    assert.deepStrictEqual(ok.calls(), ['serve --https=443 off']);
    for (const list of ['exit 1', "echo 'not json'"]) {
      const refused = stub({ serve: 'exit 3', list });
      const failed = await captured(() => COMMANDS.down({ mode: 'https', port, cli: refused.cli, dryRun: false }));
      assert.strictEqual(failed.code, 3, list);
      assert.ok(failed.stderr.includes('could not switch off HTTPS on 443'), failed.stderr);
      assert.ok(failed.stderr.includes('sudo tailscale set --operator=$USER'), failed.stderr);
      assert.ok(!failed.stderr.includes('nothing is registered'), failed.stderr);
      assert.ok(!failed.stderr.includes(CERTIFICATE_REMEDY), 'an off needs no certificate');
      assert.deepStrictEqual(refused.calls(), ['serve --https=443 off', 'version', 'serve status --json']);
    }
  }));

  r(await testAsync('status: asks the CLI, then says whether the target port answers', async () => {
    const port = await freePort();
    const { cli, calls } = stub({});
    const status = (): Promise<Captured> => captured(() => COMMANDS.status({ mode: 'https', port, cli, dryRun: false }));
    const dead = await status();
    assert.strictEqual(dead.code, 0);
    assert.deepStrictEqual(calls(), ['serve status', 'serve status --json']);
    assert.ok(dead.stdout.includes(`127.0.0.1:${port}: nothing there`), dead.stdout);
    await withListener(port, async () => {
      const alive = await status();
      assert.ok(alive.stdout.includes(`127.0.0.1:${port}: listening`), alive.stdout);
    });
  }));

  r(await testAsync('status: passes on the CLI\'s code, and still says whether the target port answers', async () => {
    const port = await freePort();
    const { cli } = stub({ serve: 'exit 3' });
    const { code, stdout, stderr } = await captured(() => COMMANDS.status({ mode: 'https', port, cli, dryRun: false }));
    assert.strictEqual(code, 3);
    assert.ok(stdout.includes(`127.0.0.1:${port}: nothing there`), stdout);
    assert.ok(stderr.includes('tailscale could not list'), stderr);
  }));

  r(await testAsync('status: names a listener left from an earlier WEB_PORT in either mode, and whether something is behind it', async () => {
    const [old, port] = await freePorts(2);
    const { cli } = stub({ list: listJson(plain(old)) });
    for (const mode of ['http', 'https'] as const) {
      const line = async (): Promise<string> =>
        lineWith((await captured(() => COMMANDS.status({ mode, port, cli, dryRun: false }))).stdout, `serve --http=${old} off`);
      assert.match(await line(), /nothing there/);
      await withListener(old, async () => { assert.match(await line(), /listening/); });
    }
  }));

  r(await testAsync('status: only plain HTTP onto its own number counts as left over', async () => {
    const [other, port] = await freePorts(2);
    const cases: [string, Listener][] = [
      ['HTTPS on 443', { port: 443, scheme: 'HTTPS', handler: proxy(443) }],
      ['a target with another number', { port: other, scheme: 'HTTP', handler: proxy(port) }],
      ['a folder, no proxy', { port: other, scheme: 'HTTP', handler: { Path: '/srv' } }]
    ];
    for (const [name, listener] of cases) {
      const { code, stdout } = await captured(() => COMMANDS.status({ mode: 'http', port, cli: stub({ list: listJson(listener) }).cli, dryRun: false }));
      assert.strictEqual(code, 0, name);
      assert.ok(!stdout.includes(' off'), `${name}: ${stdout}`);
    }
  }));

  r(await testAsync('status: says where 443 points when that is not WEB_PORT, and nothing about it when it is', async () => {
    const [other, port] = await freePorts(2);
    const on443 = (handler: Record<string, string>): Promise<Captured> => captured(() =>
      COMMANDS.status({ mode: 'https', port, cli: stub({ list: listJson({ port: 443, scheme: 'HTTPS', handler }) }).cli, dryRun: false }));
    const stale = lineWith((await on443(proxy(other))).stdout, 'HTTPS on 443');
    assert.ok(stale.includes(`http://127.0.0.1:${other}`), stale);
    assert.ok(stale.includes('pnpm tailnet') && stale.includes(`127.0.0.1:${port}`), stale);
    assert.match(lineWith((await on443({ Path: '/srv' })).stdout, 'HTTPS on 443'), /no proxy/);
    assert.ok(!(await on443(proxy(port))).stdout.includes('HTTPS on 443'));
  }));

  r(await testAsync('status: names every foreground listener, which the CLI\'s own list leaves out, and does not offer to move 443 off one', async () => {
    const [other, port] = await freePorts(2);
    for (const target of [other, port]) {
      const list = foregroundJson({ port: 443, scheme: 'HTTPS', handler: proxy(target) }, { port: 8443, scheme: 'HTTPS', handler: { Path: '/srv' } });
      const { code, stdout } = await captured(() => COMMANDS.status({ mode: 'https', port, cli: stub({ list }).cli, dryRun: false }));
      assert.strictEqual(code, 0);
      assert.match(lineWith(stdout, 'HTTPS on 443'), new RegExp(`points at http://127\\.0\\.0\\.1:${target};.*foreground .*stop that command`));
      assert.match(lineWith(stdout, 'HTTPS on 8443'), /no proxy on \/;.*foreground/);
      assert.ok(!stdout.includes('would point it at'), stdout);
    }
  }));

  r(await testAsync('up, down, status: a foreground plain-HTTP listener is no left-over, and gets no `off` that would fail', async () => {
    const [old, port] = await freePorts(2);
    for (const command of ['up', 'down', 'status'] as const) {
      const { cli } = stub({ list: foregroundJson(plain(old)) });
      const { code, stdout } = await captured(() => COMMANDS[command]({ mode: 'http', port, cli, dryRun: false }));
      assert.strictEqual(code, 0, command);
      assert.ok(!stdout.includes(`--http=${old} off`), `${command}: ${stdout}`);
      if (command === 'status') assert.match(lineWith(stdout, `HTTP on ${old}`), /foreground/);
    }
  }));

  r(await testAsync('status: a list that holds nothing, or lacks a part, is no crash and no line about listeners', async () => {
    const port = await freePort();
    for (const list of ['null', '{}', '[]', '{"TCP":null,"Web":null}', '{"Foreground":null}', '{"Foreground":{"session0":null}}', `{"TCP":{"${port + 1}":{"HTTP":true}}}`, `{"TCP":{"${port + 1}":null}}`]) {
      const { code, stdout, stderr } = await captured(() =>
        COMMANDS.status({ mode: 'http', port, cli: stub({ list: `printf '%s' '${list}'` }).cli, dryRun: false }));
      assert.deepStrictEqual([code, stdout, stderr], [0, `\n127.0.0.1:${port}: nothing there\n`, ''], list);
    }
  }));

  r(await testAsync('without a CLI it exits 2 and lists where it looked', async () => {
    // `status`, because it only reads: were the candidate list ignored, the real CLI would run, and must change nothing.
    const { code, stderr } = await captured(() => main(['status'], ['/no/such/tailscale']));
    assert.strictEqual(code, 2);
    assert.ok(stderr.includes('tailscale CLI not found'), stderr);
    assert.ok(stderr.includes('/no/such/tailscale'), stderr);
  }));

  r(test('never suggests Funnel', () => {
    // Deliberate: every read endpoint here is unauthenticated and /api/spawn
    // starts a real Claude Code session on this machine. The tailnet is the
    // perimeter, and `tailscale funnel` is exactly the command that removes it.
    assert.strictEqual(code.match(/funnel/i), null);
  }));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
