/**
 * `GET/POST /api/settings`, driven through the real route table: the `ANSWER_TOKEN` gate on the write (#202) — every other settings test runs with the
 * token unset, so the 403 branch of `serveSettingsWrite` never ran — and the read's promise never to return the ntfy topic, which is both the address
 * and the credential.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, withServer } from '../api-harness.js';
import type { Harness } from '../api-harness.js';
import { failReads } from '../fs-bytes.js';
import { SETTINGS_FILE, getSettings, resetSettings } from '../../server/lib/settings.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
const TOKEN = 's3cret';
const GATED = ENV + `ANSWER_TOKEN=${TOKEN}\n`;

function post(h: Harness, body: unknown, headers: Record<string, string> = {}) {
  return h.req('/api/settings', { method: 'POST', body: JSON.stringify(body), headers });
}

/** A handler that throws never answers, and the harness request has no timeout: this turns that into one failed case. */
function answered<T>(reply: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const hung = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no response within 2000ms')), 2000); });
  return Promise.race([reply, hung]).finally(() => clearTimeout(timer));
}

/** Each case starts from default settings and leaves them that way. */
async function withSettings(env: string, fn: (h: Harness) => Promise<void>): Promise<void> {
  await withServer(env, async h => {
    resetSettings();
    try { await fn(h); } finally { resetSettings(); }
  });
}

/** A LAN peer as a loopback proxy delivers one: the harness listens on loopback, and a loopback peer writes with no token at all. */
const LAN = { 'X-Forwarded-For': '192.168.1.5' };

export async function run(): Promise<number> {
  console.log('\n=== settings endpoints (api.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  for (const [label, headers] of [
    ['no Authorization header', LAN],
    ['a wrong bearer', { ...LAN, Authorization: 'Bearer nope' }],
    ['the token without the Bearer scheme', { ...LAN, Authorization: TOKEN }]
  ] as const) {
    check(await testAsync(`POST /api/settings with ANSWER_TOKEN set and ${label} is 403 and writes nothing`, async () => {
      await withSettings(GATED, async h => {
        const before = getSettings().idleSecs;
        const reply = await post(h, { idleSecs: before + 60 }, headers);
        assert.equal(reply.status, 403);
        assert.equal(reply.json?.error, 'bad token');
        assert.equal(getSettings().idleSecs, before);
        assert.ok(!fs.existsSync(path.join(h.home, SETTINGS_FILE)), 'nothing written to disk');
      });
    }));
  }

  check(await testAsync('POST /api/settings with ANSWER_TOKEN set and the right bearer is 200 and applies the patch', async () => {
    await withSettings(GATED, async h => {
      const next = getSettings().idleSecs + 60;
      const reply = await post(h, { idleSecs: next }, { ...LAN, Authorization: `Bearer ${TOKEN}` });
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.idleSecs, next);
      assert.equal(getSettings().idleSecs, next);
      const onDisk = JSON.parse(fs.readFileSync(path.join(h.home, SETTINGS_FILE), 'utf8')) as { idleSecs: number };
      assert.equal(onDisk.idleSecs, next);
    });
  }));

  check(await testAsync('GET /api/settings never returns either ntfy topic, only whether one is configured', async () => {
    await withSettings(ENV + 'NTFY_TOPIC=topic-main-x1\nNTFY_TOPIC_DESK=topic-desk-x2\n', async h => {
      const reply = await h.req('/api/settings');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.notifyAvailable, true);
      assert.ok(!reply.raw.includes('topic-main-x1'), reply.raw);
      assert.ok(!reply.raw.includes('topic-desk-x2'), reply.raw);
    });
  }));

  check(await testAsync('GET /api/settings reports usageAvailable from SHOW_USAGE', async () => {
    await withSettings('SHOW_USAGE=true\nSKIP_PROC_SCAN=true\n', async h => {
      assert.equal((await h.req('/api/settings')).json?.usageAvailable, true);
    });
    await withSettings(ENV, async h => {
      assert.equal((await h.req('/api/settings')).json?.usageAvailable, false);
    });
  }));

  check(await testAsync('POST /api/settings with launchSurfaceDefault desktop is 200 and echoes it', async () => {
    await withSettings(ENV, async h => {
      const reply = await post(h, { launchSurfaceDefault: 'desktop' });
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.launchSurfaceDefault, 'desktop');
      assert.equal(getSettings().launchSurfaceDefault, 'desktop');
    });
  }));

  check(await testAsync('POST /api/settings with an unknown launchSurfaceDefault is 400 and the error names the allowed values', async () => {
    await withSettings(ENV, async h => {
      const reply = await post(h, { launchSurfaceDefault: 'x' });
      assert.equal(reply.status, 400);
      assert.ok(String(reply.json?.error).includes("launchSurfaceDefault?: 'dashboard'|'desktop'"), reply.raw);
      assert.equal(getSettings().launchSurfaceDefault, 'dashboard');
    });
  }));

  check(await testAsync('suggestionSource: default echo on GET, POST marker echoes and reaches health, bogus is 400 and changes nothing', async () => {
    await withSettings(ENV, async h => {
      assert.equal((await h.req('/api/settings')).json?.suggestionSource, 'echo');
      assert.equal((await h.req('/api/health')).json?.suggestionSource, 'echo');
      const ok = await post(h, { suggestionSource: 'marker' });
      assert.equal(ok.status, 200);
      assert.equal(ok.json?.suggestionSource, 'marker');
      assert.equal((await h.req('/api/health')).json?.suggestionSource, 'marker');
      const bad = await post(h, { suggestionSource: 'bogus' });
      assert.equal(bad.status, 400);
      assert.equal(getSettings().suggestionSource, 'marker');
    });
  }));

  check(await testAsync('GET /api/health carries the launchSurfaceDefault in force', async () => {
    await withSettings(ENV, async h => {
      assert.equal((await h.req('/api/health')).json?.launchSurfaceDefault, 'dashboard');
      await post(h, { launchSurfaceDefault: 'desktop' });
      assert.equal((await h.req('/api/health')).json?.launchSurfaceDefault, 'desktop');
    });
  }));

  check(await testAsync('POST /api/settings while the settings file cannot be read is 503 and leaves the file alone; afterwards it is 200 (#949)', async () => {
    await withSettings(ENV, async h => {
      const file = path.join(h.home, SETTINGS_FILE);
      const stored = JSON.stringify({ idleSecs: 300 });
      fs.writeFileSync(file, stored);
      const broken = failReads(p => p === file);
      try {
        const reply = await answered(post(h, { answerSecs: 120 }));
        assert.equal(reply.status, 503);
        assert.deepEqual(reply.json, { error: 'cannot read the settings file' });
        assert.equal((await post(h, { idleSecs: 'soon' })).status, 400, 'a bad body is still the caller’s mistake');
      } finally {
        broken.restore();
      }
      assert.equal(fs.readFileSync(file, 'utf8'), stored);
      const reply = await post(h, { answerSecs: 120 });
      assert.equal(reply.status, 200);
      assert.deepEqual([reply.json?.answerSecs, reply.json?.idleSecs], [120, 300]);
    });
  }));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
