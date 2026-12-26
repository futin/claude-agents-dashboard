/**
 * `withServer`'s isolation from the shell (`test/api-harness.ts`, `test/config-env.ts`): `loadConfig` lets `process.env` beat the `.env` file, so the harness
 * must take the config keys out before it builds a config, and put them back after.
 *
 * The cases read `h.cfg` and send no request: with the isolation broken, the config holds a real-looking topic and port, and a request could push.
 */
import assert from 'node:assert';

import { testAsync, withServer } from '../api-harness.js';
import { CONFIG_KEYS, clearConfigEnv } from '../config-env.js';
import { DEFAULTS } from '../../server/lib/config.js';

const SHELL = { ANSWER_TOKEN: 'shell-token', PORT: '1', SHOW_USAGE: 'true', NTFY_TOPIC: 'shell-topic', SCHEDULES_DIR: '/shell' };
const ENV_BODY = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

/** Run `fn` with `SHELL` as the only config keys in `process.env`, then put back what was there. */
async function inShell(fn: () => Promise<void>): Promise<void> {
  const restore = clearConfigEnv();
  Object.assign(process.env, SHELL);
  try { await fn(); } finally { restore(); }
}

export async function run(): Promise<number> {
  console.log('\n=== api-harness (the shell decides no config) ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean): void => { if (ok) p++; else f++; };

  r(await testAsync('withServer: a key the shell exports does not reach the config', () => inShell(() =>
    withServer(ENV_BODY, async ({ cfg }) => {
      assert.deepStrictEqual(
        { answerToken: cfg.answerToken, port: cfg.port, showUsage: cfg.showUsage, ntfyTopic: cfg.ntfyTopic, routinesDir: cfg.routinesDir },
        { answerToken: '', port: 4173, showUsage: false, ntfyTopic: '', routinesDir: '' });
    }))));

  r(await testAsync('withServer: the env body wins over the same key in the shell', () => inShell(() =>
    withServer(`${ENV_BODY}ANSWER_TOKEN=file-token\n`, async ({ cfg }) => { assert.strictEqual(cfg.answerToken, 'file-token'); }))));

  r(await testAsync('withServer: the keys stay out while the server runs, and are back as they were after it returns or throws', () => inShell(async () => {
    const back = (when: string): void => {
      assert.strictEqual(process.env.ANSWER_TOKEN, 'shell-token', when);
      assert.ok(!('WHISPER_BIN' in process.env), `${when}: an unset key stays unset, got ${process.env.WHISPER_BIN}`);
    };
    // staleEnvKeys reads process.env on each request, so the keys must be out for the server's whole life, not only while the config loads.
    await withServer(ENV_BODY, async () => { assert.ok(!('ANSWER_TOKEN' in process.env), 'out while the server runs'); });
    back('after a return');
    await assert.rejects(withServer(ENV_BODY, async () => { throw new Error('from the case'); }), /from the case/);
    back('after a throw');
  })));

  r(await testAsync('CONFIG_KEYS holds every key loadConfig reads, the ones DEFAULTS lacks included', async () => {
    const missing = [...Object.keys(DEFAULTS), 'SKIP_PROC_SCAN', 'SCHEDULES_OWNER'].filter((key) => !CONFIG_KEYS.includes(key));
    assert.deepStrictEqual(missing, []);
    assert.ok(CONFIG_KEYS.length >= 34, `${CONFIG_KEYS.length} keys — did the src('KEY') calls in server/lib/config.ts change shape?`);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
