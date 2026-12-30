/**
 * A store that keeps a value it could not write to disk tells the user so. `settings.ts` and `remoteState.ts` note a failed write in a module-level
 * `persisted` flag and carry on in memory, so the reply to the write is the only place that can say the change is gone after a restart. The pin routes were
 * added to the settings store without the field, and a pin that was never written was shown as saved (#1012).
 *
 * This finds each server module that sets `persisted = false` and holds it against `STORES`: every exported function that writes, the routes that call it, and
 * the reply type each route sends, whose contract must carry the field in `REPLIES`. Source text, not behaviour: that the field is filled from the flag is
 * each route's own suite.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const FLAG = 'persisted';

/** Each reply that answers a write to one of the stores: the field that says the write did not reach the disk, and the text by which a route sends it. */
const REPLIES: Record<string, { field: string; sentBy: string }> = {
  ServerSettings: { field: FLAG, sentBy: 'settingsBody(' },
  PinsResponse: { field: FLAG, sentBy: 'sendPinsSaved(' },
  RemoteAnswerToggleResponse: { field: FLAG, sentBy: 'satisfies RemoteAnswerToggleResponse' },
};

/** Store module → each exported function that writes → each function that calls it, by the reply it sends. */
const STORES: Record<string, Record<string, Record<string, string>>> = {
  'server/lib/settings.ts': {
    setSettings: { serveSettingsWrite: 'ServerSettings' },
    setPinned: { servePinsWrite: 'PinsResponse' },
    setPinOrder: { servePinsOrder: 'PinsResponse' },
  },
  'server/lib/remoteState.ts': {
    setEnabled: { serveRemoteAnswerToggle: 'RemoteAnswerToggleResponse' },
  },
};

const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** The top-level functions of a source, name → text from its declaration to the next top-level one. Comments must be stripped. */
function functionsOf(code: string): Map<string, { exported: boolean; text: string }> {
  const heads = [...code.matchAll(/^(export )?(?:async )?function (\w+)/gm)];
  return new Map(heads.map((h, i) => [h[2]!, { exported: h[1] !== undefined, text: code.slice(h.index, heads[i + 1]?.index) }]));
}

const setsFlagFalse = (code: string): boolean => new RegExp(`^let ${FLAG}\\b`, 'm').test(code) && new RegExp(`\\b${FLAG} = false\\b`).test(code);

/** The exported functions of a store that write: they set the flag themselves, or call the store's own function that does. */
function writersOf(code: string): string[] {
  const fns = functionsOf(code);
  const sets = (text: string): boolean => new RegExp(`\\b${FLAG} = false\\b`).test(text);
  const inner = [...fns].filter(([, f]) => !f.exported && sets(f.text)).map(([name]) => name);
  return [...fns].filter(([, f]) => f.exported && (sets(f.text) || inner.some(name => f.text.includes(`${name}(`)))).map(([name]) => name);
}

/** Does the interface `name` declare `field: boolean`, itself or through what it extends? Optional does not count: a reply could then leave it out. */
function declares(types: string, name: string, field: string): boolean {
  const m = new RegExp(`^export interface ${name}\\b(?: extends (\\w+))? \\{([\\s\\S]*?)\\}`, 'm').exec(types);
  if (!m) return false;
  return new RegExp(`\\b${field}: boolean\\b`).test(m[2]!) || (m[1] !== undefined && declares(types, m[1], field));
}

/** What is wrong with `sources` (repo path → text, `shared/types.ts` among them), one line each; empty when every failed write can be told. */
function problems(sources: Map<string, string>, replies = REPLIES, stores = STORES): string[] {
  const out: string[] = [];
  const code = new Map([...sources].map(([file, src]) => [file, stripComments(src)]));
  const types = code.get('shared/types.ts') ?? '';
  for (const [name, { field }] of Object.entries(replies)) {
    if (field !== FLAG) out.push(`${name}: REPLIES names no ${FLAG} field, so its reader cannot tell a change that is not on disk`);
    else if (!declares(types, name, field)) out.push(`${name}: shared/types.ts does not declare ${field}: boolean on it`);
  }
  for (const [file, src] of code) {
    if (!file.startsWith('server/') || !setsFlagFalse(src)) continue;
    const listed = stores[file];
    if (!listed) { out.push(`${file}: notes a failed write in ${FLAG} but is not in STORES — send the flag in each reply to its writes and list it`); continue; }
    const writers = writersOf(src);
    for (const w of Object.keys(listed)) if (!writers.includes(w)) out.push(`${file}: ${w} no longer writes — drop it from STORES`);
    for (const w of writers) {
      const routes = listed[w];
      if (!routes) { out.push(`${file}: ${w} writes but is not in STORES — list the routes that call it and their reply`); continue; }
      const callers = [...code].filter(([other]) => other.startsWith('server/') && other !== file)
        .flatMap(([other, text]) => {
          const calls = (t: string): number => t.match(new RegExp(`\\b${w}\\(`, 'g'))?.length ?? 0;
          const hits = [...functionsOf(text)].filter(([, f]) => calls(f.text) > 0);
          if (hits.reduce((n, [, f]) => n + calls(f.text), 0) !== calls(text)) out.push(`${other}: calls ${w} outside a top-level function`);
          return hits;
        });
      for (const r of Object.keys(routes)) if (!callers.some(([name]) => name === r)) out.push(`${file}: ${r} no longer calls ${w} — drop it from STORES`);
      for (const [name, f] of callers) {
        const reply = routes[name] === undefined ? undefined : replies[routes[name]];
        if (!reply) out.push(`${file}: ${name} calls ${w} but STORES names no reply for it that carries ${FLAG}`);
        else if (!f.text.includes(reply.sentBy)) out.push(`${file}: ${name} calls ${w} but does not send ${routes[name]} (${reply.sentBy})`);
      }
    }
  }
  for (const file of Object.keys(stores)) if (!setsFlagFalse(code.get(file) ?? '')) out.push(`${file}: is in STORES but sets no ${FLAG} = false`);
  return out;
}

export function run(): number {
  console.log('\n=== unwritten settings: every reply to a write can say it is not on disk ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files = (fs.readdirSync(path.join(root, 'server'), { recursive: true }) as string[]).filter(file => file.endsWith('.ts'))
    .map(file => `server/${file.split(path.sep).join('/')}`);
  const sources = new Map([...files, 'shared/types.ts'].map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]));

  tally(test('every write to a store that keeps what it could not store is answered with a reply that carries persisted, and no entry is stale', () => {
    assert.deepStrictEqual(problems(sources), []);
  }));

  tally(test('a reply without the field, a new writer, a new caller, a new store, a route with another reply and a stale entry are each reported', () => {
    const SETTINGS = 'server/lib/settings.ts', API = 'server/api.ts', TYPES = 'shared/types.ts';
    const edited = (file: string, edit: (src: string) => string): Map<string, string> => {
      const next = edit(sources.get(file) ?? '');
      assert.notStrictEqual(next, sources.get(file), `the edit of ${file} changed nothing`);
      return new Map([...sources, [file, next]]);
    };
    const one = (found: string[], part: string): void => assert.ok(found.length === 1 && found[0]!.includes(part), JSON.stringify(found));

    one(problems(sources, { ...REPLIES, PinsResponse: { ...REPLIES.PinsResponse!, field: '' } }), 'PinsResponse: REPLIES names no persisted');
    one(problems(edited(TYPES, s => s.replace(/(export interface PinsResponse \{[\s\S]*?)persisted: boolean/, '$1persisted?: boolean'))), 'PinsResponse: shared/types.ts');
    one(problems(edited(TYPES, s => s.replace(/(export interface RemoteAnswerState \{[\s\S]*?)persisted: boolean;/, '$1'))), 'RemoteAnswerToggleResponse: shared/types.ts');
    one(problems(edited(SETTINGS, s => `${s}\nexport function setNew(): void {\n  persist(base());\n}\n`)), 'setNew writes but is not in STORES');
    one(problems(edited(API, s => `${s}\nexport function serveNew(): void {\n  setPinned('-a', true);\n}\n`)), 'serveNew calls setPinned');
    one(problems(edited(API, s => `${s}\nconst later = () => {\n  setPinned('-a', true);\n};\n`).set(API, `setPinned('-a', true);\n${sources.get(API)}`)), 'outside a top-level function');
    one(problems(edited(API, s => s.replace(/(function servePinsOrder[\s\S]*?)await sendPinsSaved\(config, res\)/, '$1sendJson(res, 200, { ok: true })'))), 'servePinsOrder calls setPinOrder but does not send');
    one(problems(new Map([...sources, ['server/lib/new.ts', 'let persisted = true;\nexport function save(): void { persisted = false; }\n']])), 'server/lib/new.ts: notes a failed write');
    one(problems(sources, REPLIES, { ...STORES, 'server/lib/gone.ts': {} }), 'server/lib/gone.ts: is in STORES');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
