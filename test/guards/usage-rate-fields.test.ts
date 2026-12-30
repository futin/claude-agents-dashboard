/**
 * Every field of the `GET /api/usage/rates` contract is there because a page draws it. Fields that lost their reader in a redesign stayed on the wire
 * unnoticed, and the docs went on saying the page disclosed them (#861). This guard reads the field names out of `shared/types.ts` and fails on each one no
 * client code names. It matches by name only, so a field sharing its name with one that is read passes.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT = path.join(ROOT, 'client', 'src');

const INTERFACES = [
  'UsageRatesResponse', 'ModelRateRow', 'ModelSurfaceRate', 'ModelWeeklyRate', 'ModelDayRate', 'UsageCoverage', 'UsageBoost', 'BoostHour', 'BoostWeekend'
];

/** Fields no page reads, on purpose, each with why it stays in the response. */
const UNREAD: Record<string, string> = {
  'UsageRatesResponse.externalSharePct': 'kept with its own denominator; the page reads the coverage bucket (docs/subsystems/usage-rates.md §Which intervals count)',
  'UsageRatesResponse.weeklyExternalSharePct': 'the weekly twin of externalSharePct, kept with it',
  'UsageBoost.rawRatio': 'a boost needs both ratios over the limit; the tests check the raw one through the response',
  'BoostWeekend.rawRatio': 'a boost needs both ratios over the limit; the tests check the raw one through the response'
};

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** `Interface.field` for every top-level field of the named interfaces. Throws on an interface it cannot find, so a rename does not empty the guard. */
export function contractFields(types: string, interfaces: string[]): string[] {
  const code = stripComments(types);
  return interfaces.flatMap(name => {
    const body = new RegExp(`^export interface ${name}\\b[^{]*\\{\\n([\\s\\S]*?)^\\}`, 'm').exec(code)?.[1];
    const fields = [...(body ?? '').matchAll(/^ {2}(\w+)\??:/gm)].map(m => `${name}.${m[1]}`);
    assert.ok(fields.length > 0, `no fields found for interface ${name} in shared/types.ts`);
    return fields;
  });
}

/** The fields whose name appears as a whole word in none of the sources, comments not counted. */
export function unreadFields(fields: string[], sources: string[]): string[] {
  const words = new Set(sources.flatMap(src => stripComments(src).match(/\w+/g) ?? []));
  return fields.filter(f => !words.has(f.split('.')[1]));
}

/** The text of every client source in the listing. With none, every field counts as unread and the exception case below would pass having read nothing. */
function clientSources(listing = fs.readdirSync(CLIENT, { recursive: true }) as string[]): string[] {
  const files = listing.filter(f => /\.tsx?$/.test(f));
  assert.ok(files.length > 0, 'no .ts or .tsx file found under client/src, so nothing was scanned');
  return files.map(f => fs.readFileSync(path.join(CLIENT, f), 'utf8'));
}

export function run(): number {
  console.log('\n=== usage rates contract: every field has a reader ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scan reads optional fields, skips comments, and matches whole words', () => {
    const types = '/** x */\nexport interface Row {\n  /** old: gone */\n  kept: number;\n  shown?: { inner: string };\n  part: number;\n}\n';
    const fields = contractFields(types, ['Row']);
    assert.deepStrictEqual(fields, ['Row.kept', 'Row.shown', 'Row.part']);
    assert.deepStrictEqual(unreadFields(fields, ['// kept\nrow.shown; row.partial;']), ['Row.kept', 'Row.part']);
    assert.throws(() => contractFields(types, ['Gone']), /Gone/);
  }));

  r(test('a listing with no client source is an error, not an empty scan', () => {
    assert.throws(() => clientSources([]), /no \.ts or \.tsx file found under client\/src/);
    assert.throws(() => clientSources(['styles.css']), /no \.ts or \.tsx file found under client\/src/);
  }));

  const fields = contractFields(fs.readFileSync(path.join(ROOT, 'shared', 'types.ts'), 'utf8'), INTERFACES);
  const unread = unreadFields(fields, clientSources());

  r(test('no field goes unread by the client', () => {
    const bad = unread.filter(name => !(name in UNREAD));
    assert.deepStrictEqual(bad, [], `sent by GET /api/usage/rates and read by no file in client/src — draw it or remove it: ${bad.join(', ')}`);
  }));

  r(test('every exception still exists and is still unread', () => {
    const stale = Object.keys(UNREAD).filter(name => !unread.includes(name));
    assert.deepStrictEqual(stale, [], `read by the client, or gone from shared/types.ts — drop the exception: ${stale.join(', ')}`);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
