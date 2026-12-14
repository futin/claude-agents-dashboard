/**
 * The per-area half of `pnpm test:coverage`'s gate (#687): reads the json-summary c8 just wrote and fails when an area's total falls under its floor.
 *
 * `.c8rc.json`'s floors gate the whole merged report, which nothing is excluded from. That total mixes two very different areas: the view layer
 * (`client/src/components/`, `App.tsx`, `main.tsx`), which no unit suite mounted until the component suites began, and everything else, which the
 * node-assert and hook suites already cover. On 2026-12-04 the merged report read 78.47% statements overall: 95.47% for everything else, 3.95% for the views.
 * One floor over both either lets the covered code slide under cover of the views or never moves. So each area carries its own floors here: `non-view` at
 * 90 on all four metrics, and `views` as a ratchet raised as component suites land, until it too reaches 90 and the split can go (#744).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const METRICS = ['statements', 'branches', 'functions', 'lines'] as const;
export type Metric = (typeof METRICS)[number];

/** One file's entry in c8's `coverage-summary.json` (the istanbul json-summary shape), the slice this check reads. */
export type SummaryEntry = Record<Metric, { total: number; covered: number }>;
export type Summary = Record<string, SummaryEntry>;

export interface Area {
  name: string;
  /** Floors in percent, one per metric. */
  floors: Record<Metric, number>;
}

/** True for a repo-relative path in the view layer: React components and the two files that mount them. */
export function isView(rel: string): boolean {
  return rel.startsWith('client/src/components/') || rel === 'client/src/App.tsx' || rel === 'client/src/main.tsx';
}

export const AREAS: Area[] = [
  { name: 'non-view', floors: { statements: 90, branches: 90, functions: 90, lines: 90 } },
  // Measured 2026-12-14, rounded down: 53.37 / 86.75 / 71.57 / 53.37, once the top-level components' suites landed.
  // Raise these as component suites land (#744).
  { name: 'views', floors: { statements: 53, branches: 86, functions: 71, lines: 53 } }
];

export type Totals = Record<Metric, { total: number; covered: number; pct: number }>;

/** Sums the summary's file entries into one total per area. The `total` key is skipped; a path outside `root` is kept as given. */
export function areaTotals(summary: Summary, root: string): Record<string, Totals> {
  const prefix = root.replace(/\/?$/, '/');
  const out: Record<string, Totals> = {};
  for (const name of ['non-view', 'views']) {
    out[name] = Object.fromEntries(METRICS.map(m => [m, { total: 0, covered: 0, pct: 100 }])) as Totals;
  }
  for (const [file, entry] of Object.entries(summary)) {
    if (file === 'total') continue;
    const rel = file.startsWith(prefix) ? file.slice(prefix.length) : file;
    const t = out[isView(rel) ? 'views' : 'non-view'];
    for (const m of METRICS) {
      t[m].total += entry[m].total;
      t[m].covered += entry[m].covered;
    }
  }
  for (const t of Object.values(out)) {
    for (const m of METRICS) t[m].pct = t[m].total === 0 ? 100 : (100 * t[m].covered) / t[m].total;
  }
  return out;
}

/** Every `<area> <metric> <pct> < <floor>` breach, in AREAS then METRICS order; empty when every area clears its floors. */
export function breaches(totals: Record<string, Totals>, areas: Area[] = AREAS): string[] {
  const out: string[] = [];
  for (const a of areas) {
    for (const m of METRICS) {
      const pct = totals[a.name][m].pct;
      if (pct < a.floors[m]) out.push(`${a.name} ${m} ${pct.toFixed(2)}% < ${a.floors[m]}%`);
    }
  }
  return out;
}

function main(argv: string[]): number {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rc = JSON.parse(fs.readFileSync(path.join(root, '.c8rc.json'), 'utf8')) as { 'report-dir': string };
  const file = argv[0] || path.join(root, rc['report-dir'], 'coverage-summary.json');
  if (!fs.existsSync(file)) { console.error(`coverage-areas: no ${file} — run it after c8's json-summary report`); return 2; }
  const totals = areaTotals(JSON.parse(fs.readFileSync(file, 'utf8')) as Summary, root);
  for (const a of AREAS) {
    console.log(`coverage-areas: ${a.name.padEnd(8)} ` + METRICS.map(m => `${m} ${totals[a.name][m].pct.toFixed(2)}% (floor ${a.floors[m]})`).join(', '));
  }
  const bad = breaches(totals);
  if (bad.length === 0) return 0;
  for (const b of bad) console.error(`coverage-areas: ${b}`);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
