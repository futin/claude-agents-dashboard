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

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

/** Run `fn` with a listener on `port`. */
async function withListener(port: number, fn: () => Promise<void>): Promise<void> {
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  try { await fn(); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

/** What the message after a refused `serve` must say, in either mode; the last one is for HTTPS alone. Written out here, never read from the script. */
const REMEDIES = ['Logged out.', 'tailscale status', 'sudo tailscale set --operator=$USER', 'tailscale up'];
const CERTIFICATE_REMEDY = 'https://login.tailscale.com/admin/dns';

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

  /** A stand-in for the tailscale CLI: logs its arguments, one call per line, then runs the shell line given for `serve …` or `status …`. */
  const stub = ({ serve = 'exit 0', status = 'exit 0' }: { serve?: string; status?: string }): { cli: string; calls: () => string[] } => {
    const home = fs.mkdtempSync(path.join(dir, 'stub-'));
    const cli = path.join(home, 'tailscale');
    const log = path.join(home, 'calls.log');
    fs.writeFileSync(cli, `#!/bin/sh\necho "$*" >> '${log}'\ncase "$1" in\n  serve) ${serve} ;;\n  status) ${status} ;;\nesac\n`, { mode: 0o755 });
    return { cli, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
  };

  // --- the emitted commands -------------------------------------------------

  r(test('defaults to HTTPS on 443 fronting WEB_PORT, with no port in the URL', () => {
    const { status, stdout } = tailnet([]);
    assert.strictEqual(status, 0, stdout);
    // 443 is the listener and WEB_PORT is the target: unlike the http mode the
    // two numbers are deliberately different, because --https takes only 443,
    // 8443 and 10000 and so can never mirror an arbitrary dev port.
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

  r(test('reads the port out of .env, so nothing has to be kept in sync', () => {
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
    assert.deepStrictEqual(calls(), [`serve --bg --https=443 http://127.0.0.1:${port}`]);
    assert.ok(!stdout.includes('serving '), stdout);
    for (const remedy of [...REMEDIES, CERTIFICATE_REMEDY]) assert.ok(stderr.includes(remedy), `failure message lost its ${remedy} remedy`);
  }));

  r(await testAsync('up: a refused http serve names the same remedies but not the certificate one', async () => {
    const port = await freePort();
    const { cli, calls } = stub({ serve: 'exit 7' });
    const { code, stderr } = await captured(() => COMMANDS.up({ mode: 'http', port, cli, dryRun: false }));
    assert.strictEqual(code, 7);
    assert.deepStrictEqual(calls(), [`serve --bg --http=${port} http://127.0.0.1:${port}`]);
    for (const remedy of REMEDIES) assert.ok(stderr.includes(remedy), `failure message lost its ${remedy} remedy`);
    assert.ok(!stderr.includes(CERTIFICATE_REMEDY), 'plain http needs no certificate');
  }));

  r(await testAsync('up: a CLI ended by a signal has no exit code, and still counts as a failure', async () => {
    const { cli } = stub({ serve: 'kill -9 $$' });
    const port = await freePort();
    assert.strictEqual((await captured(() => COMMANDS.up({ mode: 'https', port, cli, dryRun: false }))).code, 1);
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

  r(await testAsync('down: passes on the CLI\'s code, with the remedies on a refusal', async () => {
    const port = await freePort();
    const ok = stub({});
    const done = await captured(() => COMMANDS.down({ mode: 'https', port, cli: ok.cli, dryRun: false }));
    assert.deepStrictEqual([done.code, done.stderr], [0, '']);
    assert.deepStrictEqual(ok.calls(), ['serve --https=443 off']);
    const refused = stub({ serve: 'exit 3' });
    const failed = await captured(() => COMMANDS.down({ mode: 'https', port, cli: refused.cli, dryRun: false }));
    assert.strictEqual(failed.code, 3);
    assert.ok(failed.stderr.includes('sudo tailscale set --operator=$USER'), failed.stderr);
    assert.deepStrictEqual(refused.calls(), ['serve --https=443 off']);
  }));

  r(await testAsync('status: asks the CLI, then says whether the target port answers', async () => {
    const port = await freePort();
    const { cli, calls } = stub({});
    const status = (): Promise<Captured> => captured(() => COMMANDS.status({ mode: 'https', port, cli, dryRun: false }));
    const dead = await status();
    assert.strictEqual(dead.code, 0);
    assert.deepStrictEqual(calls(), ['serve status']);
    assert.ok(dead.stdout.includes(`127.0.0.1:${port}: nothing there`), dead.stdout);
    await withListener(port, async () => {
      const alive = await status();
      assert.ok(alive.stdout.includes(`127.0.0.1:${port}: listening`), alive.stdout);
    });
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
