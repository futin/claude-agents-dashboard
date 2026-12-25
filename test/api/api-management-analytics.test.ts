/**
 * The read-only config/report endpoints, driven through the real route table:
 * `GET /api/configs`, `GET /api/configs/project`, `GET /api/configs/file`,
 * `GET /api/analytics`.
 *
 * These three share one design rule that is invisible from their readers'
 * tests: **a path is never joined, always resolved against an enumerated set**.
 * `?dir=` is looked up in the recent-project list and `?path=` in the servable
 * set, so a traversal attempt is a 400/403/404 rather than a file. Everything
 * else here is fail-open behaviour — an unreadable `~/.claude` must answer an
 * honest empty payload with `error: true`, never a 500 that blanks the section.
 *
 * `serveConfigsFile` is not in task-7's list of thirteen; it is covered here
 * anyway because it is the one route in this group that reads arbitrary
 * absolute paths, and its 403 is the guard that stops it.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, withServer } from '../api-harness.js';
import { appSessionsRoot, resetArchivedCache } from '../../server/lib/archived.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

/** The directory `harness.plant` writes into — the dirName these routes see. */
const PROJECT_DIR = '-fake-proj';

export async function run(): Promise<number> {
  // Every fixture cwd sits under os.tmpdir(), a Claude root the API now drops from every project list; lifted for the suite, restored at its end.
  overrideClaudeRoots([]);
  console.log('\n=== management + analytics endpoints (api.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  /* ------------------------------------------------------- /api/configs */

  check(await testAsync('GET /api/configs is 200 with a global scope and a project list', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/configs');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.error, undefined, 'a readable home is not an error');
      assert.ok(reply.json?.generatedAt, 'the payload is stamped');
      const global = reply.json?.global as { scope: string };
      assert.equal(global.scope, 'global');
      assert.ok(Array.isArray(reply.json?.projects));
    });
  }));

  check(await testAsync('GET /api/configs lists a project with a recent transcript', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/configs');
      const projects = reply.json?.projects as Array<{ dirName: string; path: string }>;
      assert.deepEqual(projects.map(p => p.dirName), [PROJECT_DIR]);
      assert.equal(projects[0].path, h.home, "the ref's path comes from the transcript's cwd");
    });
  }));

  check(await testAsync('GET /api/configs drops a project whose only recent session was archived', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      h.plant(ID);
      const dir = path.join(appSessionsRoot(h.home), 'install-1', 'account-1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `local_${ID}.json`),
        JSON.stringify({ sessionId: `local_${ID}`, cliSessionId: ID, isArchived: true })
      );
      const reply = await h.req('/api/configs');
      assert.equal(reply.status, 200);
      const dirNames = (reply.json?.projects as { dirName: string }[]).map(p => p.dirName);
      assert.equal(dirNames.includes(PROJECT_DIR), false, 'archived-only project is not recently active');
    });
  }));

  /* ----------------------------------------------- /api/configs/project */

  check(await testAsync('GET /api/configs/project resolves an enumerated dirName', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req(`/api/configs/project?dir=${PROJECT_DIR}`);
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.error, undefined);
      assert.equal(reply.json?.scope, 'project');
      assert.equal(reply.json?.root, h.home);
    });
  }));

  check(await testAsync('GET /api/configs/project for an unknown project is 404', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/configs/project?dir=-no-such-project');
      assert.equal(reply.status, 404, 'a dirName nobody has is a miss, not a server fault');
      assert.equal(reply.json?.error, true);
      assert.equal(reply.json?.scope, 'project', 'the empty payload is still well-formed');
    });
  }));

  check(await testAsync('GET /api/configs/project with a traversal-shaped dir is 400', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      for (const dir of ['../../etc', '/etc/passwd', 'a/b', '']) {
        const reply = await h.req(`/api/configs/project?dir=${encodeURIComponent(dir)}`);
        assert.equal(reply.status, 400, `dir=${JSON.stringify(dir)} must fail ID_RE`);
        assert.equal(reply.json?.error, true);
      }
    });
  }));

  /* -------------------------------------------------- /api/configs/file */

  check(await testAsync('GET /api/configs/file serves an enumerated file', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const claudeMd = path.join(h.home, '.claude', 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# fake rules\n');
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(claudeMd)}`);
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.error, undefined);
      assert.equal(reply.json?.content, '# fake rules\n');
    });
  }));

  check(await testAsync('GET /api/configs/file serves a file created after a first request, never a stale 403 (#540)', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const claudeMd = path.join(h.home, '.claude', 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# fake rules\n');
      assert.equal((await h.req(`/api/configs/file?path=${encodeURIComponent(claudeMd)}`)).status, 200);
      const skill = path.join(h.home, '.claude', 'skills', 'late', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, '---\nname: late\ndescription: added after the first request\n---\n# body\n');
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(skill)}`);
      assert.equal(reply.status, 200);
      assert.match(String(reply.json?.content), /name: late/);
    });
  }));

  check(await testAsync('GET /api/configs/file scrubs a hook script for a tokenless peer and keeps the name readable (#628)', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const script = path.join(h.home, '.claude', 'hooks', 'notify.sh');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, "#!/bin/sh\nTOKEN=SEKRIT_value_1234\ncurl -H 'Authorization: Bearer abc.def.ghi' https://x\n");
      fs.writeFileSync(path.join(h.home, '.claude', 'settings.json'),
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: script }] }] } }));
      // GETs carry no token gate: this plain request is the tokenless LAN/tailnet peer.
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(script)}`);
      assert.equal(reply.status, 200);
      assert.ok(!reply.raw.includes('SEKRIT_value_1234'), reply.raw);
      assert.ok(!reply.raw.includes('abc.def.ghi'), reply.raw);
      assert.ok(reply.raw.includes('TOKEN='), reply.raw);
    });
  }));

  check(await testAsync('GET /api/configs/file scrubs `API_TOKEN = "hunter2"` out of a hook script read without a token (#851)', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const script = path.join(h.home, '.claude', 'hooks', 'notify.py');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, '#!/usr/bin/env python3\nAPI_TOKEN = "hunter2"\n');
      fs.writeFileSync(path.join(h.home, '.claude', 'settings.json'),
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: script }] }] } }));
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(script)}`);
      assert.equal(reply.status, 200);
      assert.ok(!reply.raw.includes('hunter2'), reply.raw);
      assert.ok(reply.raw.includes('API_TOKEN'), reply.raw);
    });
  }));

  check(await testAsync('GET /api/configs/file is 403 for a real file outside the servable set', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      // Exists and is readable — the only thing stopping it is the allowlist.
      const secret = path.join(h.home, 'secret.txt');
      fs.writeFileSync(secret, 'do not serve me');
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(secret)}`);
      assert.equal(reply.status, 403);
      assert.equal(reply.json?.error, true);
      assert.equal(reply.json?.content, '');
    });
  }));

  check(await testAsync('GET /api/configs/file is 403 for ~/.claude.json even though it declares MCP servers', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const claudeJson = path.join(h.home, '.claude.json');
      fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { s: { command: 'x', env: { TOKEN: 'SEKRIT' } } } }));
      const listed = await h.req('/api/configs');
      const global = listed.json?.global as { mcpServers: Array<{ name: string; declaredIn: string }> };
      assert.deepEqual(global.mcpServers.map(m => [m.name, m.declaredIn]), [['s', claudeJson]], 'the server is listed');
      assert.ok(!JSON.stringify(listed.json).includes('SEKRIT'), 'env values stay server-side');
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(claudeJson)}`);
      assert.equal(reply.status, 403);
      assert.equal(reply.json?.content, '');
    });
  }));

  check(await testAsync('GET /api/configs/file redacts a settings file env value and keeps its key name', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const settings = path.join(h.home, '.claude', 'settings.json');
      fs.writeFileSync(settings, JSON.stringify({ env: { GITHUB_TOKEN: 'SEKRIT' } }));
      const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(settings)}`);
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.error, undefined);
      assert.ok(!reply.raw.includes('SEKRIT'), 'the value never reaches the wire');
      assert.ok(reply.raw.includes('GITHUB_TOKEN'), 'the key name stays readable');
    });
  }));

  check(await testAsync('GET /api/configs/file is 400 for a relative or dot-dot path', async () => {
    await withServer(ENV, async h => {
      for (const p of ['', 'relative/path', '/etc/../etc/passwd']) {
        const reply = await h.req(`/api/configs/file?path=${encodeURIComponent(p)}`);
        assert.equal(reply.status, 400, `path=${JSON.stringify(p)} must be refused`);
        assert.equal(reply.json?.error, true);
      }
    });
  }));

  check(await testAsync('GET /api/management (the dropped old path) is a 404 JSON, not the SPA shell', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/management');
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'not found');
      assert.equal(reply.headers['cache-control'], 'no-store');
    });
  }));

  // The CodeGraph view was removed; an old tab or script still calling its routes gets the generic miss, never the old answer or the SPA shell.
  check(await testAsync('GET /api/codegraph (the removed CodeGraph read) is a 404 JSON', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/codegraph');
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'not found');
    });
  }));

  check(await testAsync('POST /api/codegraph/run (the removed CodeGraph write) is a 404 JSON, not a write-gate 403', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/codegraph/run', { method: 'POST', body: JSON.stringify({ dirName: 'x', kind: 'sync' }), headers: { 'content-type': 'application/json' } });
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'not found');
    });
  }));

  /* ------------------------------------------- unknown /api/* routing (#681) */

  check(await testAsync('an unknown /api path is 404 JSON under any method, and bare /api too', async () => {
    await withServer(ENV, async h => {
      for (const [method, p] of [['GET', '/api/nope'], ['POST', '/api/nope'], ['DELETE', '/api/nope/deeper'], ['GET', '/api']] as const) {
        const reply = await h.req(p, { method });
        assert.equal(reply.status, 404, `${method} ${p}`);
        assert.equal(reply.json?.error, 'not found', `${method} ${p}`);
      }
    });
  }));

  check(await testAsync('POST /api/sessions/<id>/nope is 404, not the session detail answering 200', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req(`/api/sessions/${ID}/nope`, { method: 'POST' });
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'not found');
    });
  }));

  check(await testAsync('GET /api/sessions/<id> is still the detail route, with or without a query', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      for (const p of [`/api/sessions/${ID}`, `/api/sessions/${ID}?x=1`]) {
        const reply = await h.req(p);
        assert.equal(reply.status, 200, p);
        assert.ok(reply.json && reply.json.error === undefined, `${p}: ${reply.raw.slice(0, 80)}`);
      }
    });
  }));

  check(await testAsync('GET /api/sessions?limit=5 is still the list; /api/sessionsX is not', async () => {
    await withServer(ENV, async h => {
      const list = await h.req('/api/sessions?limit=5');
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json?.sessions));
      const near = await h.req('/api/sessionsX');
      assert.equal(near.status, 404);
      assert.equal(near.json?.error, 'not found');
    });
  }));

  check(await testAsync('a non-API path still reaches the static handler (SPA shell when built, the build hint when not)', async () => {
    await withServer(ENV, async h => {
      for (const p of ['/', '/some/spa/route']) {
        const reply = await h.req(p);
        const builtShell = reply.status === 200 && reply.raw.startsWith('<!DOCTYPE html>');
        const buildHint = reply.status === 404 && reply.raw.startsWith('Not found. Run `pnpm build`');
        assert.ok(builtShell || buildHint, `${p}: status ${reply.status}, body ${JSON.stringify(reply.raw.slice(0, 80))}`);
      }
    });
  }));

  /* -------------------------------------------------------- /api/analytics */

  check(await testAsync('GET /api/analytics is 200 and well-formed with no log at all', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/analytics');
      assert.equal(reply.status, 200, 'a missing log is an empty list, not a 500');
      assert.ok(reply.json?.generatedAt);
      assert.deepEqual(reply.json?.reports, []);
      assert.equal(reply.json?.error, undefined);
      assert.equal(typeof reply.json?.keep, 'number');
    });
  }));

  check(await testAsync('GET /api/analytics reports the configured ANALYTICS_KEEP', async () => {
    await withServer(`${ENV}ANALYTICS_KEEP=3\n`, async h => {
      const reply = await h.req('/api/analytics');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.keep, 3);
    });
  }));

  check(await testAsync('GET /api/analytics returns the entries /kaizen has logged', async () => {
    await withServer(ENV, async h => {
      // The one producer of this file is the /kaizen skill; the reader is
      // covered in analytics.test.ts. What this asserts is only that the
      // endpoint hands the parsed list through rather than swallowing it.
      const log = path.join(h.home, '.claude', 'session-analytics-log.md');
      fs.writeFileSync(log,
        '- 2026-07-12 [demo] abc12345: 160 billable (1.16k ctx), top cost Read. Lesson: keep it tight.\n');
      const reply = await h.req('/api/analytics');
      assert.equal(reply.status, 200);
      const reports = reply.json?.reports as Array<{ sessionId: string; lesson: string; project: string }>;
      assert.equal(reports.length, 1, 'the logged session is listed');
      assert.equal(reports[0].sessionId, 'abc12345');
      assert.equal(reports[0].project, 'demo');
      assert.equal(reports[0].lesson, 'keep it tight.');
    });
  }));

  console.log(`\n  ${ok}/${total} passed`);
  overrideClaudeRoots(null);
  return total - ok;
}
