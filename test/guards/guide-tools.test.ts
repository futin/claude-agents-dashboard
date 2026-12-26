/**
 * Runs every study guide's and tutor deck's own checker, so a change that moves code a guide or deck quotes fails a suite instead of leaving the excerpt
 * quietly wrong. Discovery, not a list: each `docs/guides/learning/<guide>/tools/{citations,check}.mjs` and every deck `*.html` under
 * `docs/guides/tutor/` outside `tools/` (through `tutor/tools/verify-deck.mjs`), so a new guide or deck is checked with no edit here.
 *
 * The checkers are tested too: a checker that always exits 0 would turn every case above green. Each guide's `citations.mjs` runs on a copy of its guide
 * with a moved label, a gone citation and a rewritten excerpt, and `--fix` on the moved one; `verify-deck.mjs` runs on a copy of a deck with a wrong
 * excerpt line, a gone citation and a moved range. Every mutation must exit non-zero, and every unmutated copy must exit 0 (#772). Each guide's `check.mjs`
 * runs on a copy of its guide whose README gained a line the page was not rebuilt with, or whose page gained one of the things that checker looks for (a dead
 * anchor, leaked markdown, an asset from outside the page), and must exit 1 naming that exact problem: dictation's notes print `leaked markdown: none` and
 * `fidelity: 0 words missing` on a clean page, so a loose match would prove nothing.
 *
 * `check.mjs` compares words, so a changed number, or a word that is elsewhere on the page, passes it on a page nobody rebuilt. So each guide's
 * `build.mjs` also runs on a copy, and the page it writes must equal the committed one byte for byte (#918).
 *
 * The working tree is checked, not each doc's stamped commit: the labels track HEAD (#612, #647 re-pointed them while the stamps stayed), so a stamp-checked
 * gate would be red for good. The fix for a red case never moves a stamp — only a full `/study` or `/tutor` refresh may re-certify a doc at HEAD.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message.split('\n').join('\n    ')); return false; }
}

/** The floor discovery must reach (2026-12-03: 2 guides, 5 decks), so a moved `docs/guides` tree fails loudly instead of checking nothing. */
const MIN_GUIDES = 2;
const MIN_DECKS = 5;

interface Check { name: string; args: string[]; fix: string }

/** Every guide checker and deck verification under `guidesDir`, repo-relative paths in the args. */
export function discover(root: string, guidesDir: string): { guides: string[]; decks: string[]; checks: Check[] } {
  const rel = (p: string): string => path.relative(root, p);
  const learning = path.join(guidesDir, 'learning');
  const guides = fs.existsSync(learning)
    ? fs.readdirSync(learning, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(learning, d.name))
      .filter((g) => fs.existsSync(path.join(g, 'tools'))).sort()
    : [];
  const checks: Check[] = [];
  for (const g of guides) {
    const citations = path.join(g, 'tools', 'citations.mjs');
    const check = path.join(g, 'tools', 'check.mjs');
    if (fs.existsSync(citations)) {
      checks.push({ name: `citations: ${rel(g)}`, args: [rel(citations)], fix: `node ${rel(citations)} --fix, then node ${rel(path.join(g, 'tools', 'build.mjs'))}` });
    }
    if (fs.existsSync(check)) {
      checks.push({ name: `check: ${rel(g)}`, args: [rel(check)], fix: `node ${rel(path.join(g, 'tools', 'build.mjs'))}, then re-run ${rel(check)}` });
    }
  }
  const tutor = path.join(guidesDir, 'tutor');
  const verify = path.join(tutor, 'tools', 'verify-deck.mjs');
  const decks: string[] = [];
  const walk = (dir: string): void => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (d.name !== 'tools') walk(p); } else if (d.name.endsWith('.html')) decks.push(p);
    }
  };
  if (fs.existsSync(tutor)) walk(tutor);
  decks.sort();
  if (fs.existsSync(verify)) {
    for (const deck of decks) {
      checks.push({
        name: `deck: ${rel(deck)}`, args: [rel(verify), rel(deck), root],
        fix: 're-copy each failing <pre> excerpt verbatim from the current source and correct its file:N-M label; never move the deck\'s provenance stamp'
      });
    }
  }
  return { guides, decks, checks };
}

/** The lines of a checker's output that name a problem — its FAIL / stale / MOVED / gone rows — else its last few lines. */
function problemLines(out: string): string {
  const lines = out.split('\n');
  const hits = lines.filter((l) => /\b(FAIL|stale|MOVED|gone|missing)\b|✗/.test(l) && !/\b0 (gone|missing)\b/.test(l));
  return (hits.length > 0 ? hits : lines.filter((l) => l.trim()).slice(-8)).join('\n');
}

const node = (args: string[], cwd: string): { status: number | null; out: string } => {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};

/** A fence label `# path:N-M` / `// path:N-M` with no parenthetical, so citations.mjs checks it in full. */
const FENCE_LABEL = /^(\s*(?:#|\/\/)\s*)([\w./-]+):(\d+)-(\d+)\s*$/;

/**
 * A scratch repo that sees the real sources: the repo's `package.json` copied (citations.mjs walks up to it) and every other top-level entry but `docs`
 * symlinked, with `guide` copied in at its own repo-relative path. Returns the copy's directory.
 */
function mirrorGuide(root: string, guide: string, tmp: string): string {
  fs.copyFileSync(path.join(root, 'package.json'), path.join(tmp, 'package.json'));
  for (const e of fs.readdirSync(root)) {
    if (e === 'docs' || e === 'package.json' || e.startsWith('.')) continue;
    fs.symlinkSync(path.join(root, e), path.join(tmp, e));
  }
  const copy = path.join(tmp, path.relative(root, guide));
  fs.cpSync(guide, copy, { recursive: true });
  return copy;
}

/** The first checked fence label in a doc `citations.mjs` reads (its source names the doc), as the doc's path and the label's line index. */
function firstLabel(guide: string): { doc: string; at: number } {
  const tool = fs.readFileSync(path.join(guide, 'tools', 'citations.mjs'), 'utf8');
  const docs = [path.join(guide, 'README.md'), ...fs.readdirSync(path.join(guide, 'guide')).map((d) => path.join(guide, 'guide', d))]
    .filter((d) => d.endsWith('.md') && tool.includes(`'${path.relative(guide, d)}'`));
  for (const doc of docs) {
    const lines = fs.readFileSync(doc, 'utf8').split('\n');
    const at = lines.findIndex((l, i) => i > 0 && /^```/.test(lines[i - 1]) && FENCE_LABEL.test(l));
    if (at > 0) return { doc, at };
  }
  throw new Error(`no checked fence label in ${guide}`);
}

/** Rewrites line `at` of `file` through `fn`. */
function editLine(file: string, at: number, fn: (line: string) => string): void {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[at] = fn(lines[at]);
  fs.writeFileSync(file, lines.join('\n'));
}

/** Each mutation of one guide's citations.mjs, run on a fresh mirror; throws on the first that exits wrong. */
function proveCitations(root: string, guide: string): void {
  const cases: { name: string; mutate: (doc: string, at: number) => void; says?: RegExp; fix?: boolean }[] = [
    { name: 'unmutated', mutate: () => {} },
    { name: 'moved label', says: /\b1 (?:stale|moved)\b/, mutate: (doc, at) => editLine(doc, at, (l) => l.replace(FENCE_LABEL, (_m, pre, rel, a, b) => `${pre}${rel}:${+a + 40}-${+b + 40}`)), fix: true },
    { name: 'gone citation', says: /\b1 gone\b/, mutate: (doc, at) => editLine(doc, at, (l) => l.replace(FENCE_LABEL, (_m, pre, _rel, a, b) => `${pre}server/no-such-file.ts:${a}-${b}`)) },
    {
      name: 'wrong excerpt', says: /\b1 gone\b/, mutate: (doc, at) => {
        const lines = fs.readFileSync(doc, 'utf8').split('\n');
        for (let i = at + 1; i < lines.length && !/^```/.test(lines[i]); i++) lines[i] = `// drifted excerpt line ${i}`;
        fs.writeFileSync(doc, lines.join('\n'));
      },
    },
  ];
  for (const c of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-tools-'));
    try {
      const copy = mirrorGuide(root, guide, tmp);
      const { doc, at } = firstLabel(copy);
      c.mutate(doc, at);
      const tool = path.join(copy, 'tools', 'citations.mjs');
      const r = node([tool], tmp);
      const want = c.name === 'unmutated' ? 0 : 1;
      if (r.status !== want) throw new Error(`${c.name}: exit ${r.status}, want ${want}\n${problemLines(r.out)}`);
      if (c.says && !c.says.test(r.out)) throw new Error(`${c.name}: failed, but not with ${c.says}\n${problemLines(r.out)}`);
      if (c.fix) {
        const fixed = node([tool, '--fix'], tmp);
        if (fixed.status !== 0) throw new Error(`${c.name}: --fix exit ${fixed.status}\n${problemLines(fixed.out)}`);
        const after = node([tool], tmp);
        if (after.status !== 0) throw new Error(`${c.name}: still failing after --fix\n${problemLines(after.out)}`);
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}

interface Planted { name: string; html: string; says: RegExp }

/** What only one guide's `check.mjs` looks for, by guide folder: planted in the page, and the failure it must print. */
const PLANTED_BY_GUIDE: Record<string, Planted[]> = {
  dictation: [
    { name: 'leaked backtick', html: '<p>a `word` here</p>', says: /leaked markdown \(backtick\)/ },
    { name: 'remote link', html: '<a href="https://example.com/">x</a>', says: /offline guarantee broken: remote url/ },
  ],
  hooks: [
    { name: 'leaked table row', html: '\n| a | b |', says: /leaked markdown \(table pipe\)/ },
    { name: 'remote url() in CSS', html: '<style>a{background:url(https://e.com/x)}</style>', says: /external asset: remote url\(\) in CSS/ },
    { name: 'CSS @import', html: '<style>@import "x.css";</style>', says: /external asset: CSS @import/ },
    { name: 'NUL placeholder', html: '<p>\u0000</p>', says: /NUL placeholder leaked into the page/ },
  ],
};

/**
 * Each mutation of one guide's check.mjs, run on a fresh mirror; throws on the first that exits wrong. The two checkers word a failure differently, so
 * each pattern names both wordings — and names the failure itself, since the clean-page notes also say "leaked markdown" and "fidelity".
 */
function proveCheck(root: string, guide: string): void {
  const beforeBody = (snippet: string) => (copy: string): void => {
    const page = path.join(copy, 'index.html');
    const html = fs.readFileSync(page, 'utf8');
    const at = html.lastIndexOf('</body>');
    if (at < 0) throw new Error(`no </body> in ${page}`);
    fs.writeFileSync(page, html.slice(0, at) + snippet + '\n' + html.slice(at));
  };
  const cases: { name: string; mutate: (copy: string) => void; says?: RegExp }[] = [
    { name: 'unmutated', mutate: () => {} },
    {
      // The drift #812 names: the markdown moved on and index.html was not rebuilt.
      name: 'README line missing from the page', says: /fidelity: \d+\/\d+ markdown line|missing from page \(README\.md\)/,
      mutate: (copy) => fs.appendFileSync(path.join(copy, 'README.md'), '\nZebrafish quokka xylophone marzipan wombat.\n'),
    },
    { name: 'dead anchor', says: /dead in-page anchor|anchors with no target/, mutate: beforeBody('<a href="#no-such-anchor">x</a>') },
    { name: 'leaked bold', says: /leaked markdown \(bold/, mutate: beforeBody('<p>**leaked**</p>') },
    { name: 'external image', says: /external asset: <img> element|offline guarantee broken: image file/, mutate: beforeBody('<img src="x.png">') },
    { name: 'link to a guide document', says: /in-guide \.md links survived|\.md link\(s\) survived/, mutate: beforeBody('<a href="README.md">x</a>') },
    { name: 'leaked link', says: /leaked markdown \(link/, mutate: beforeBody('<p>[text](x)</p>') },
    {
      name: 'external script', says: /offline guarantee broken: external script|external asset: external <script src>/,
      mutate: beforeBody('<script src="x.js"></script>'),
    },
    {
      name: 'external stylesheet', says: /offline guarantee broken: external stylesheet|external asset: external stylesheet/,
      mutate: beforeBody('<link rel="stylesheet" href="x.css">'),
    },
    ...(PLANTED_BY_GUIDE[path.basename(guide)] ?? []).map(({ name, html, says }) => ({ name, says, mutate: beforeBody(html) })),
  ];
  for (const c of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-tools-check-'));
    try {
      const copy = mirrorGuide(root, guide, tmp);
      c.mutate(copy);
      const r = node([path.join(copy, 'tools', 'check.mjs')], tmp);
      const want = c.name === 'unmutated' ? 0 : 1;
      if (r.status !== want) throw new Error(`${c.name}: exit ${r.status}, want ${want}\n${problemLines(r.out)}`);
      if (c.says && !c.says.test(r.out)) throw new Error(`${c.name}: failed, but not with ${c.says}\n${problemLines(r.out)}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}

/** The first line where two texts differ, as `line N`, then both versions. */
function firstDifference(committed: string, built: string): string {
  const a = committed.split('\n'), b = built.split('\n');
  const at = a.findIndex((line, i) => line !== b[i]);
  const i = at < 0 ? a.length : at;
  const show = (line: string | undefined): string => (line === undefined ? '(no such line)' : line.trim().slice(0, 200));
  return `line ${i + 1}\n  committed: ${show(a[i])}\n  built:     ${show(b[i])}`;
}

/**
 * Builds a mirror of `guide` with the mirror's own `build.mjs`, which writes beside itself and so never into the real tree, and throws unless the page equals
 * the committed `index.html`. `edit` changes the mirror's markdown first.
 */
function assertPageIsFresh(root: string, guide: string, edit: (copy: string, tmp: string) => void = () => {}): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-tools-build-'));
  try {
    const copy = mirrorGuide(root, guide, tmp);
    edit(copy, tmp);
    const r = node([path.join(copy, 'tools', 'build.mjs')], tmp);
    if (r.status !== 0) throw new Error(`build.mjs: exit ${r.status}\n${problemLines(r.out)}`);
    const committed = fs.readFileSync(path.join(guide, 'index.html'));
    const built = fs.readFileSync(path.join(copy, 'index.html'));
    if (!built.equals(committed)) {
      throw new Error(`index.html is not what its markdown builds, first at ${firstDifference(committed.toString('utf8'), built.toString('utf8'))}\n`
        + `fix: node ${path.relative(root, guide)}/tools/build.mjs`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** Per guide folder, a changed number `check.mjs` cannot see on a page that was not rebuilt. */
const UNSEEN_EDITS: Record<string, { doc: string; from: string; to: string }> = {
  dictation: { doc: 'guide/recorder-lifecycle.md', from: 'number hit 120.', to: 'number hit 240.' },
  hooks: { doc: 'guide/config.md', from: 'Above 615 (the', to: 'Above 915 (the' },
};

/** The build comparison catches the stale page that `check.mjs` passes. */
function proveFreshness(root: string, guide: string): void {
  const { doc, from, to } = UNSEEN_EDITS[path.basename(guide)];
  const failure = (() => {
    try {
      assertPageIsFresh(root, guide, (copy, tmp) => {
        const file = path.join(copy, doc);
        const md = fs.readFileSync(file, 'utf8');
        if (!md.includes(from)) throw new Error(`${doc} no longer says "${from}": pick another number in it for UNSEEN_EDITS`);
        fs.writeFileSync(file, md.replace(from, to));
        const check = node([path.join(copy, 'tools', 'check.mjs')], tmp);
        if (check.status !== 0) throw new Error(`check.mjs sees this edit (exit ${check.status}), so it proves nothing here\n${problemLines(check.out)}`);
      });
      return 'the edited markdown built the committed page';
    } catch (e) { return (e as Error).message; }
  })();
  if (!failure.startsWith('index.html is not what its markdown builds')) throw new Error(failure);
}

/** The first `<pre>` labelled with a full range and no "(compacted here)", as its label's offsets in `html`. */
function firstPreLabel(html: string): { at: number; label: string; ref: string; from: number; to: number } {
  const re = /<pre>\n?(\s*\/\/\s*)([\w./-]+):(\d+)-(\d+)\n/g;
  const m = re.exec(html);
  if (!m) throw new Error('no full-range <pre> label in the deck');
  const label = m[0].slice(m[0].indexOf(m[1]));
  return { at: m.index + m[0].indexOf(m[1]), label, ref: m[2], from: +m[3], to: +m[4] };
}

/** Each mutation of one deck, verified against the real repo from a scratch copy; throws on the first that exits wrong. */
function proveDeck(root: string, verify: string, deck: string): void {
  const html = fs.readFileSync(deck, 'utf8');
  const { at, label, ref, from, to } = firstPreLabel(html);
  const prefix = label.match(/^\s*\/\/\s*/)![0];
  const swap = (next: string): string => html.slice(0, at) + next + html.slice(at + label.length);
  const span = to - from + 1;
  const cases: { name: string; text: string; says?: RegExp }[] = [
    { name: 'unmutated', text: html },
    // The excerpt's first line, edited: a quote that no longer matches its source.
    { name: 'wrong excerpt', says: /FAIL .*not found verbatim/, text: html.slice(0, at + label.length) + html.slice(at + label.length).replace(/\n/, ' /* drifted */\n') },
    { name: 'gone citation', says: /FAIL .*cannot read server\/no-such-file\.ts/, text: swap(`${prefix}server/no-such-file.ts:${from}-${to}\n`) },
    { name: 'moved label', says: /FAIL .*(?:not found verbatim|out of bounds)/, text: swap(`${prefix}${ref}:${from + span}-${to + span}\n`) },
  ];
  for (const c of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-tools-deck-'));
    try {
      const copy = path.join(tmp, path.basename(deck));
      fs.writeFileSync(copy, c.text);
      const r = node([verify, copy, root], root);
      const ok = c.name === 'unmutated' ? r.status === 0 : r.status !== 0 && r.status !== null;
      if (!ok) throw new Error(`${c.name}: exit ${r.status}\n${problemLines(r.out)}`);
      if (c.says && !c.says.test(r.out)) throw new Error(`${c.name}: failed, but not with ${c.says}\n${problemLines(r.out)}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}

export function run(): number {
  console.log('\n=== guide-tools (study guide and tutor deck checkers) ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const { guides, decks, checks } = discover(root, path.join(root, 'docs', 'guides'));

  tally(test(`discovery finds at least ${MIN_GUIDES} guides and ${MIN_DECKS} decks`, () => {
    if (guides.length < MIN_GUIDES || decks.length < MIN_DECKS) {
      throw new Error(`found ${guides.length} guides and ${decks.length} decks under docs/guides — did the tree move?`);
    }
  }));

  for (const c of checks) {
    tally(test(c.name, () => {
      const r = spawnSync(process.execPath, c.args, { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) {
        throw new Error(`exit ${r.status ?? r.signal}:\n${problemLines((r.stdout ?? '') + (r.stderr ?? ''))}\nfix: ${c.fix}`);
      }
    }));
  }

  for (const g of guides.filter((d) => fs.existsSync(path.join(d, 'tools', 'citations.mjs')))) {
    tally(test(`citations.mjs fails on a moved label, a gone citation and a wrong excerpt, and --fix repairs the move: ${path.relative(root, g)}`, () => {
      proveCitations(root, g);
    }));
  }

  for (const g of guides.filter((d) => fs.existsSync(path.join(d, 'tools', 'check.mjs')))) {
    tally(test(`check.mjs fails on README drift, a dead anchor, leaked markdown and an outside asset: ${path.relative(root, g)}`, () => {
      proveCheck(root, g);
    }));
  }

  const built = guides.filter((d) => fs.existsSync(path.join(d, 'tools', 'build.mjs')));
  tally(test(`at least ${MIN_GUIDES} guides have a build.mjs, and every per-guide table names a guide that is there`, () => {
    if (built.length < MIN_GUIDES) throw new Error(`found ${built.length}`);
    const names = guides.map((g) => path.basename(g));
    const gone = [...Object.keys(UNSEEN_EDITS), ...Object.keys(PLANTED_BY_GUIDE)].filter((k) => !names.includes(k));
    if (gone.length > 0) throw new Error(`no such guide: ${gone.join(', ')}`);
  }));

  for (const g of built) {
    tally(test(`the committed page is what build.mjs writes: ${path.relative(root, g)}`, () => assertPageIsFresh(root, g)));
  }

  for (const g of built.filter((d) => path.basename(d) in UNSEEN_EDITS)) {
    tally(test(`a changed number passes check.mjs and fails the build comparison: ${path.relative(root, g)}`, () => proveFreshness(root, g)));
  }

  const verify = path.join(root, 'docs', 'guides', 'tutor', 'tools', 'verify-deck.mjs');
  tally(test('verify-deck.mjs fails on a wrong excerpt, a gone citation and a moved label', () => {
    if (decks.length === 0) throw new Error('no deck to mutate');
    proveDeck(root, verify, decks[0]);
  }));

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}
