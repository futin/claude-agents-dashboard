import assert from 'node:assert';
import fs from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';

import os from 'node:os';

import { allowedHostsWarning } from '../../server/lib/config.js';
import { classifyAddress, classifyOrigin, normalizeAddress, rebindableHost, resolvePeer, tailnetLocalAddresses } from '../../server/lib/origin.js';
import type { ConnectionOrigin } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type Ifaces = ReturnType<typeof os.networkInterfaces>;

/** An `os.networkInterfaces()` reading: one interface per `[address, netmask, prefix]` row, so nothing here depends on the machine running it. */
function ifacesOf(...rows: [address: string, netmask: string, prefix: number][]): Ifaces {
  return Object.fromEntries(rows.map(([address, netmask, prefix], i) => [`if${i}`, [{
    address, netmask, cidr: `${address}/${prefix}`, mac: '00:00:00:00:00:00', internal: false,
    ...(address.includes(':') ? { family: 'IPv6' as const, scopeid: 0 } : { family: 'IPv4' as const })
  }]]));
}

const V4_HOST = '255.255.255.255';
const V6_HOST = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff';
const V6_64 = 'ffff:ffff:ffff:ffff::';
/** This machine on a tailnet: both addresses are host routes, the shape Tailscale assigns. */
const ON_TAILNET = ifacesOf(['100.100.5.5', V4_HOST, 32], ['fd7a:115c:a1e0::5', V6_HOST, 128], ['192.168.1.5', '255.255.255.0', 24]);
/** This machine on a carrier or hotel network that leases RFC 6598 addresses: same range, but a subnet mask. */
const ON_HOTSPOT = ifacesOf(['100.70.0.9', '255.255.0.0', 16]);

/** Assert a whole table of address → origin in one case. */
function expectAll(table: [string | undefined, ConnectionOrigin][]): void {
  for (const [addr, want] of table) {
    assert.strictEqual(classifyAddress(addr), want, `${String(addr)} → ${want}`);
  }
}

function xff(value: string | string[]): IncomingHttpHeaders {
  return { 'x-forwarded-for': value };
}

export function run(): number {
  console.log('\n=== origin.ts ===\n');
  let p = 0, f = 0;

  if (test('loopback, in every spelling Node might report', () => {
    expectAll([
      ['127.0.0.1', 'local'],
      ['127.5.5.5', 'local'],
      ['::1', 'local'],
      ['0:0:0:0:0:0:0:1', 'local'],
      ['::ffff:127.0.0.1', 'local']
    ]);
  })) p++; else f++;

  if (test('tailnet: the CGNAT range 100.64.0.0/10', () => {
    expectAll([
      ['100.64.0.1', 'tailnet'],
      ['100.100.5.9', 'tailnet'],
      ['100.127.255.255', 'tailnet'],
      ['::ffff:100.90.1.2', 'tailnet']
    ]);
  })) p++; else f++;

  if (test('tailnet: fd7a:115c:a1e0::/48 wins over the generic ULA check', () => {
    // The ordering guard. Tailscale's v6 range is inside fc00::/7, so a
    // LAN-first classifier would call all of these `lan`.
    expectAll([
      ['fd7a:115c:a1e0::1', 'tailnet'],
      ['fd7a:115c:a1e0:ab12::4', 'tailnet'],
      ['fd7a:115c:a1e0:b1a:cafe:beef:1:2', 'tailnet'],
      ['[fd7a:115c:a1e0::9]', 'tailnet']
    ]);
  })) p++; else f++;

  if (test('the CGNAT range stops where it should', () => {
    expectAll([
      ['100.63.0.1', 'unknown'],
      ['100.128.0.1', 'unknown'],
      ['100.255.0.1', 'unknown']
    ]);
  })) p++; else f++;

  if (test('private + link-local ranges are lan', () => {
    expectAll([
      ['10.0.0.4', 'lan'],
      ['172.16.0.1', 'lan'],
      ['172.31.255.254', 'lan'],
      ['192.168.1.7', 'lan'],
      ['169.254.1.1', 'lan'],
      ['fe80::1', 'lan'],
      ['fe80::1%en0', 'lan'],
      ['[fe80::1]', 'lan'],
      ['fd00::1', 'lan'],
      ['fdff::5', 'lan']
    ]);
  })) p++; else f++;

  if (test('the 172.16/12 boundary is exact', () => {
    expectAll([
      ['172.15.0.1', 'unknown'],
      ['172.32.0.1', 'unknown']
    ]);
  })) p++; else f++;

  if (test('public addresses are unknown', () => {
    expectAll([
      ['8.8.8.8', 'unknown'],
      ['203.0.113.9', 'unknown'],
      ['2606:4700::1111', 'unknown']
    ]);
  })) p++; else f++;

  if (test('garbage in never throws', () => {
    expectAll([
      [undefined, 'unknown'],
      ['', 'unknown'],
      ['   ', 'unknown'],
      ['garbage', 'unknown'],
      ['::ffff:', 'unknown'],
      ['999.1.1.1', 'unknown'],
      ['1.2.3', 'unknown'],
      ['fd7a:115c:a1e0:::1', 'unknown']
    ]);
    assert.strictEqual(classifyAddress(42 as unknown as string), 'unknown');
  })) p++; else f++;

  if (test('normalizeAddress unwraps brackets, zones and IPv4-mapped forms', () => {
    assert.strictEqual(normalizeAddress('::FFFF:192.168.1.9'), '192.168.1.9');
    assert.strictEqual(normalizeAddress('[fe80::1]'), 'fe80::1');
    assert.strictEqual(normalizeAddress('fe80::1%utun3'), 'fe80::1');
    assert.strictEqual(normalizeAddress('  127.0.0.1  '), '127.0.0.1');
    assert.strictEqual(normalizeAddress(undefined), '');
  })) p++; else f++;

  if (test('a loopback socket defers to X-Forwarded-For (the pnpm tunnel path)', () => {
    assert.strictEqual(classifyOrigin('127.0.0.1', xff('100.90.1.2')), 'tailnet');
    assert.strictEqual(classifyOrigin('::1', xff('192.168.1.9')), 'lan');
    assert.strictEqual(classifyOrigin('127.0.0.1', xff('8.8.8.8')), 'unknown');
  })) p++; else f++;

  if (test('the right-most non-loopback hop wins, in string or array form', () => {
    // Each loopback proxy appends the address it accepted, so only the right end is written by something on this machine.
    assert.strictEqual(classifyOrigin('127.0.0.1', xff('100.90.1.2, 127.0.0.1')), 'tailnet');
    assert.strictEqual(classifyOrigin('127.0.0.1', xff(['192.168.1.9'])), 'lan');
    assert.strictEqual(classifyOrigin('127.0.0.1', xff(['100.90.1.2, 10.0.0.1'])), 'lan');
  })) p++; else f++;

  if (test('an absent forwarded header is local; an unusable one is unknown', () => {
    assert.strictEqual(classifyOrigin('127.0.0.1', xff('not-an-ip')), 'unknown');
    assert.strictEqual(classifyOrigin('127.0.0.1', xff('')), 'unknown');
    assert.strictEqual(classifyOrigin('127.0.0.1', {}), 'local');
    assert.strictEqual(classifyOrigin('127.0.0.1', undefined), 'local');
    assert.strictEqual(classifyOrigin('127.0.0.1'), 'local');
  })) p++; else f++;

  if (test('resolvePeer: every proxy chain the write gate meets', () => {
    const table: [string | undefined, string | string[] | null, ConnectionOrigin][] = [
      ['127.0.0.1', null, 'local'],
      ['::1', null, 'local'],
      ['::ffff:127.0.0.1', '127.0.0.1', 'local'],
      ['127.0.0.1', '100.101.102.103,127.0.0.1', 'tailnet'],
      ['127.0.0.1', '100.101.102.103, 127.0.0.1', 'tailnet'],
      ['127.0.0.1', '100.101.102.103', 'tailnet'],
      ['127.0.0.1', 'fd7a:115c:a1e0::5', 'tailnet'],
      // A LAN client forging a tailnet or loopback entry through Vite: Vite appends the real address on the right.
      ['127.0.0.1', '100.64.0.1,192.168.1.5', 'lan'],
      ['127.0.0.1', '127.0.0.1,192.168.1.5', 'lan'],
      ['127.0.0.1', '::ffff:192.168.1.5', 'lan'],
      ['127.0.0.1', '100.90.1.2, 10.0.0.1', 'lan'],
      ['127.0.0.1', 'not-an-ip', 'unknown'],
      ['127.0.0.1', '', 'unknown'],
      ['127.0.0.1', '100.101.102.103, ,127.0.0.1', 'unknown'],
      ['127.0.0.1', '  ', 'unknown'],
      ['127.0.0.1', ['100.101.102.103', '127.0.0.1'], 'tailnet'],
      ['127.0.0.1', '8.8.8.8', 'unknown'],
      ['192.168.1.5', '100.101.102.103', 'lan'],
      [undefined, '100.101.102.103', 'unknown']
    ];
    for (const [socket, header, want] of table) {
      const headers = header === null ? {} : xff(header);
      assert.strictEqual(resolvePeer(socket, headers), want, `${String(socket)} + ${JSON.stringify(header)} → ${want}`);
    }
  })) p++; else f++;

  if (test('classifyOrigin and resolvePeer agree, so the badge never disagrees with the gate', () => {
    for (const [socket, header] of [['127.0.0.1', '100.64.0.1,192.168.1.5'], ['127.0.0.1', 'garbage'], ['192.168.1.5', '100.101.102.103']]) {
      assert.strictEqual(classifyOrigin(socket, xff(header)), resolvePeer(socket, xff(header)));
    }
  })) p++; else f++;

  if (test('X-Forwarded-For is ignored when the socket is NOT loopback', () => {
    // Only something already on the machine can steer the badge.
    assert.strictEqual(classifyOrigin('192.168.1.9', xff('100.90.1.2')), 'lan');
    assert.strictEqual(classifyOrigin('100.90.1.2', xff('192.168.1.9'), { localAddress: '100.100.5.5', ifaces: ON_TAILNET }), 'tailnet');
    assert.strictEqual(classifyOrigin('8.8.8.8', xff('127.0.0.1')), 'unknown');
  })) p++; else f++;

  if (test('an unclassifiable socket stays unknown regardless of headers', () => {
    assert.strictEqual(classifyOrigin(undefined, xff('100.90.1.2')), 'unknown');
    assert.strictEqual(classifyOrigin('', xff('192.168.1.9')), 'unknown');
  })) p++; else f++;

  if (test('a loopback request whose Host a LAN peer can answer for is not local (DNS rebinding, audit 2026-11-23)', () => {
    const own = ['mybox'];
    const table: [string, IncomingHttpHeaders, ConnectionOrigin][] = [
      // mDNS and LLMNR names re-pointed at 127.0.0.1, direct and through Vite's xfwd proxy.
      ['127.0.0.1', { host: 'evil.local:4173' }, 'unknown'],
      ['127.0.0.1', { host: 'EVIL.LOCAL.:4173' }, 'unknown'],
      ['127.0.0.1', { host: 'evil:4173' }, 'unknown'],
      ['::1', { host: 'evil' }, 'unknown'],
      ['127.0.0.1', { host: 'evil.local:5174', 'x-forwarded-for': '127.0.0.1' }, 'unknown'],
      // Names nobody else can answer stay local.
      ['127.0.0.1', { host: 'localhost:4173' }, 'local'],
      ['127.0.0.1', { host: 'app.localhost:4173' }, 'local'],
      ['127.0.0.1', { host: '127.0.0.1:4173' }, 'local'],
      ['127.0.0.1', { host: '[::1]:4173' }, 'local'],
      ['127.0.0.1', { host: 'mybox:4173' }, 'local'],
      ['127.0.0.1', { host: 'mybox.tail1234.ts.net' }, 'local'],
      ['127.0.0.1', {}, 'local'],
      // The Host only ever takes `local` away: other verdicts are untouched.
      ['192.168.1.5', { host: 'evil.local:4173' }, 'lan'],
      ['127.0.0.1', { host: 'mybox:4173', 'x-forwarded-for': '100.101.102.103' }, 'tailnet'],
      ['127.0.0.1', { host: 'evil:4173', 'x-forwarded-for': '192.168.1.5' }, 'lan']
    ];
    for (const [socket, headers, want] of table) {
      assert.strictEqual(resolvePeer(socket, headers, { ownNames: own }), want, `${socket} + ${JSON.stringify(headers)} → ${want}`);
    }
    assert.strictEqual(rebindableHost(undefined, own), false);
    assert.strictEqual(rebindableHost('', own), false);
  })) p++; else f++;

  if (test('ALLOWED_HOSTS=* never earns local for a dotted name only * admitted (DNS rebinding, #562)', () => {
    const own = ['mybox'];
    const table: [string, IncomingHttpHeaders, string[], ConnectionOrigin][] = [
      ['127.0.0.1', { host: 'evil.example:4173' }, ['*'], 'unknown'],
      ['127.0.0.1', { host: 'evil.example:4173' }, [' * '], 'unknown'],
      ['127.0.0.1', { host: 'evil.example:4173' }, [], 'unknown'],
      ['127.0.0.1', { host: 'evil.example:5174', 'x-forwarded-for': '127.0.0.1' }, ['*'], 'unknown'],
      // A name the user listed is one they own, not one an attacker can rebind.
      ['127.0.0.1', { host: 'dash.example.com' }, ['dash.example.com'], 'local'],
      ['127.0.0.1', { host: 'a.ngrok.app' }, ['.ngrok.app', '*'], 'local'],
      // Names that pass the Host guard on its built-in rules stay local beside *.
      ['127.0.0.1', { host: 'localhost:4173' }, ['*'], 'local'],
      ['127.0.0.1', { host: '127.0.0.1:4173' }, ['*'], 'local'],
      ['127.0.0.1', { host: '[::1]:4173' }, ['*'], 'local'],
      ['127.0.0.1', {}, ['*'], 'local'],
      ['127.0.0.1', { host: 'mybox.tail1234.ts.net' }, ['*'], 'local'],
      ['127.0.0.1', { host: 'app.localhost' }, ['*'], 'local'],
      // * only ever removes local: a tunnel client, a tailnet hop and a LAN socket keep their verdicts.
      ['127.0.0.1', { host: 'evil.example', 'x-forwarded-for': '8.8.8.8' }, ['*'], 'unknown'],
      ['127.0.0.1', { host: 'evil.example', 'x-forwarded-for': '100.101.102.103' }, ['*'], 'tailnet'],
      ['192.168.1.5', { host: 'evil.example' }, ['*'], 'lan']
    ];
    for (const [socket, headers, allowed, want] of table) {
      assert.strictEqual(resolvePeer(socket, headers, { ownNames: own, allowedHosts: allowed }), want, `${socket} + ${JSON.stringify(headers)} + ${JSON.stringify(allowed)} → ${want}`);
    }
    const full = os.hostname().toLowerCase();
    assert.strictEqual(resolvePeer('127.0.0.1', { host: `${full}:4173` }, { allowedHosts: ['*'] }), 'local');
  })) p++; else f++;

  if (test('classifyOrigin and resolvePeer agree under ALLOWED_HOSTS=*', () => {
    const cases: IncomingHttpHeaders[] = [
      { host: 'evil.example:4173' }, { host: 'localhost:4173' }, { host: '127.0.0.1:4173' }, { host: '[::1]:4173' }, {},
      { host: 'mybox.tail1234.ts.net' }, { host: 'app.localhost' }, { host: 'evil.example', 'x-forwarded-for': '100.101.102.103' }
    ];
    for (const headers of cases) {
      for (const socket of ['127.0.0.1', '192.168.1.5']) {
        assert.strictEqual(classifyOrigin(socket, headers, { allowedHosts: ['*'] }), resolvePeer(socket, headers, { allowedHosts: ['*'] }), `${socket} + ${JSON.stringify(headers)}`);
      }
    }
    assert.strictEqual(classifyOrigin('127.0.0.1', { host: 'evil.example' }, { allowedHosts: ['*'] }), 'unknown');
    assert.strictEqual(classifyOrigin('127.0.0.1', { host: 'dash.example.com' }, { allowedHosts: ['dash.example.com'] }), 'local');
  })) p++; else f++;

  if (test('allowedHostsWarning speaks only for *', () => {
    const warning = allowedHostsWarning(['.ngrok.app', '*']);
    assert.ok(warning && warning.includes('ANSWER_TOKEN'), String(warning));
    assert.ok(allowedHostsWarning(['*']));
    assert.strictEqual(allowedHostsWarning(['.ngrok.app']), null);
    assert.strictEqual(allowedHostsWarning([]), null);
  })) p++; else f++;

  if (test("this machine's own hostname, bare or short, stays local by default", () => {
    const full = os.hostname().toLowerCase();
    assert.strictEqual(resolvePeer('127.0.0.1', { host: `${full}:4173` }), 'local');
    assert.strictEqual(resolvePeer('127.0.0.1', { host: `${full.split('.')[0]}:4173` }), 'local');
  })) p++; else f++;

  if (test('tailnetLocalAddresses keeps only tailnet-range addresses assigned as host routes (#804)', () => {
    const found = tailnetLocalAddresses(ifacesOf(
      ['100.100.5.5', V4_HOST, 32], ['100.70.0.9', '255.255.0.0', 16], ['fd7a:115c:a1e0::5', V6_HOST, 128],
      ['fd7a:115c:a1e0::6', V6_64, 64], ['192.168.1.5', '255.255.255.0', 24], ['192.168.7.7', V4_HOST, 32]
    ));
    assert.deepStrictEqual([...found].sort(), ['100.100.5.5', 'fd7a:115c:a1e0::5']);
    assert.strictEqual(tailnetLocalAddresses({}).size, 0);
  })) p++; else f++;

  if (test('a direct tailnet-range peer is tailnet only when it arrived on this machine\'s Tailscale address (#804)', () => {
    const v6Subnet = ifacesOf(['fd7a:115c:a1e0::5', V6_64, 64]);
    const table: [string, string | undefined, Ifaces, ConnectionOrigin][] = [
      ['100.101.1.2', '100.100.5.5', ON_TAILNET, 'tailnet'],
      ['::ffff:100.101.1.2', '::ffff:100.100.5.5', ON_TAILNET, 'tailnet'],
      ['fd7a:115c:a1e0::2', 'fd7a:115c:a1e0::5', ON_TAILNET, 'tailnet'],
      // The same range on any other interface is a stranger's network.
      ['100.70.1.2', '100.70.0.9', ON_HOTSPOT, 'unknown'],
      ['100.70.1.2', '192.168.1.5', ON_TAILNET, 'unknown'],
      ['100.101.1.2', undefined, ON_TAILNET, 'unknown'],
      ['100.101.1.2', '100.100.5.5', {}, 'unknown'],
      ['fd7a:115c:a1e0::2', 'fd7a:115c:a1e0::5', v6Subnet, 'unknown'],
      // The check only ever takes `tailnet` away.
      ['192.168.1.9', '100.100.5.5', ON_TAILNET, 'lan'],
      ['192.168.1.9', undefined, ON_HOTSPOT, 'lan'],
      ['127.0.0.1', '100.70.0.9', ON_HOTSPOT, 'local'],
      ['127.0.0.1', undefined, {}, 'local'],
      ['8.8.8.8', '100.100.5.5', ON_TAILNET, 'unknown']
    ];
    for (const [peer, localAddress, ifaces, want] of table) {
      assert.strictEqual(resolvePeer(peer, {}, { localAddress, ifaces }), want, `${peer} on ${String(localAddress)} → ${want}`);
      assert.strictEqual(classifyOrigin(peer, {}, { localAddress, ifaces }), want, `badge: ${peer} on ${String(localAddress)} → ${want}`);
    }
  })) p++; else f++;

  if (test('a forwarded tailnet peer is checked against the address the dev proxy accepted it on (#804)', () => {
    const table: [string, string | string[] | undefined, Ifaces, ConnectionOrigin][] = [
      // Straight to Vite: on the Tailscale address, on the LAN, on a CGNAT hotspot.
      ['100.101.1.2', '100.100.5.5', ON_TAILNET, 'tailnet'],
      ['100.101.1.2', '::ffff:100.100.5.5', ON_TAILNET, 'tailnet'],
      ['100.101.1.2', '192.168.1.5', ON_TAILNET, 'unknown'],
      ['100.70.1.2', '100.70.0.9', ON_HOTSPOT, 'unknown'],
      // serve → Vite: Vite accepted it over loopback, and serve appended the entry.
      ['100.101.1.2,127.0.0.1', '127.0.0.1', ON_TAILNET, 'tailnet'],
      ['100.101.1.2,::1', '::1', ON_TAILNET, 'tailnet'],
      // serve → API: no Vite, so no stamp.
      ['100.101.1.2', undefined, ON_TAILNET, 'tailnet'],
      // A stamp that names no address fails closed.
      ['100.101.1.2', 'not-an-ip', ON_TAILNET, 'unknown'],
      ['100.101.1.2', '', ON_TAILNET, 'unknown'],
      ['100.101.1.2', '127.0.0.1, 192.168.1.5', ON_TAILNET, 'unknown'],
      // It can only take `tailnet` away, never grant it.
      ['192.168.1.9', '100.100.5.5', ON_TAILNET, 'lan'],
      ['127.0.0.1', '192.168.1.5', ON_TAILNET, 'local'],
      ['8.8.8.8', '127.0.0.1', ON_TAILNET, 'unknown']
    ];
    for (const [forwarded, stamp, ifaces, want] of table) {
      const headers: IncomingHttpHeaders = { 'x-forwarded-for': forwarded, ...(stamp === undefined ? {} : { 'x-dashboard-local-address': stamp }) };
      assert.strictEqual(resolvePeer('127.0.0.1', headers, { localAddress: '127.0.0.1', ifaces }), want, `${forwarded} stamped ${String(stamp)} → ${want}`);
    }
    // A client on a direct socket cannot vouch for itself with the header.
    const forged = { 'x-dashboard-local-address': '127.0.0.1' };
    assert.strictEqual(resolvePeer('100.70.1.2', forged, { localAddress: '100.70.0.9', ifaces: ON_HOTSPOT }), 'unknown');
  })) p++; else f++;

  // What the stamp does on the wire is `test/infra/vite-proxy.test.ts`; this only names the two settings the verdicts above rest on.
  if (test('the dev proxy stamps the address it accepted the client on (#804)', () => {
    const source = fs.readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8');
    const proxy = source.slice(source.indexOf("'/api': {"), source.indexOf('build: {'));
    assert.match(proxy, /xfwd: true/);
    assert.match(proxy, /configure[\s\S]*req\.headers\['x-dashboard-local-address'\] = req\.socket\.localAddress \?\? ''/);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
