/**
 * Where a question goes at the desk is said in one file, `client/src/lib/remoteAnswerText.ts`, and each sentence there names the exception: a session this
 * dashboard started has no terminal dialog (#965). Seven texts said the rule without it (#1046), after #1062 had already put the same rule right in the docs.
 *
 * It reads string literals, template parts and JSX text, not comments. Not found: a phrase cut by a tag or by a `+`. A text that says this in other words is
 * not found either; the guard pins where the sentence lives and that it names the exception, not its wording.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import * as home from '../../client/src/lib/remoteAnswerText.js';
import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const HOME = 'client/src/lib/remoteAnswerText.ts';

/** `to the terminal` or `the terminal dialog`, over any whitespace: a JSX text breaks its lines where it likes. */
const CLAIM = /to\s+the\s+terminal\b|the\s+terminal\s+dialog/i;

const isText = (node: ts.Node): boolean => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)
  || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);

/** Every text in `source` that makes the claim, as `<file>:<line>: <text>`, the line being the one the claim starts on. */
function claims(source: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isText(node)) {
      const text = node.getText(parsed);
      const hit = CLAIM.exec(text);
      if (hit) {
        const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed) + hit.index).line + 1;
        found.push(`${file}:${line}: ${text.replace(/\s+/g, ' ').trim()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

/** The names of the home's sentences that make the claim and do not name the exception. */
function withoutException(sentences: Record<string, unknown>): string[] {
  return Object.entries(sentences).filter(([, text]) => {
    assert.ok(typeof text === 'string', 'an export of the home that is not a string: read what it returns here too');
    return CLAIM.test(text) && !text.includes(home.DASHBOARD_SESSION);
  }).map(([name]) => name);
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const CASES: [name: string, source: string, lines: number[]][] = [
  ['a string literal', `const a = 1;\nconst b = 'It goes straight to the terminal.';`, [2]],
  ['a JSX attribute', `const a = (\n  <Row\n    hint="Then the terminal dialog appears."\n  />\n);`, [3]],
  ['JSX text broken over two lines', `const a = (\n  <p>\n    It gives the question to the\n    terminal dialog.\n  </p>\n);`, [3]],
  ['a template literal', 'const a = `${n}s\n  and then the Terminal Dialog`;', [2]],
  ['a template literal with no value in it', 'const a = `back to the terminal`;', [1]],
  ['two texts', `const a = ['to the terminal', 'here', 'the terminal dialog'];\nconst b = 'to the terminal';`, [1, 1, 2]],
  ['a line comment', `// It goes to the terminal dialog.\nconst a = 1;`, []],
  ['a block comment', `/**\n * It goes to the terminal dialog.\n */\nconst a = 1;`, []],
  ['a comment in JSX', `const a = <p>{/* to the terminal */}here</p>;`, []],
  ['another word that starts the same', `const a = 'to the terminals';`, []],
];

export function run(): number {
  console.log('\n=== where a question goes at the desk is said in one file ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  for (const [name, source, lines] of CASES) {
    tally(test(`${name}: ${lines.length > 0 ? 'found, with its line' : 'left alone'}`, () => {
      assert.deepStrictEqual(claims(source, 'x.tsx').map(c => Number(c.split(':')[1])), lines);
    }));
  }

  tally(test('a sentence of the home without the exception is found; one that names it, and one that makes no claim, are not', () => {
    assert.deepStrictEqual(withoutException({
      BARE: 'At the desk it goes to the terminal.',
      NAMED: `At the desk it goes to the terminal, except from ${home.DASHBOARD_SESSION}.`,
      OTHER: 'It waits here.',
    }), ['BARE']);
  }));

  tally(test(`every sentence of ${HOME} that makes the claim names the exception`, () => {
    assert.ok(Object.values(home).some(text => CLAIM.test(text)), 'the home makes the claim somewhere');
    assert.deepStrictEqual(withoutException(home), []);
  }));

  tally(test(`no other file under client/src says it; import the sentence from ${HOME}`, () => {
    const files = sourceFiles(path.join(root, 'client', 'src')).map(file => path.relative(root, file).split(path.sep).join('/'));
    assert.ok(files.includes(HOME), `${files.length} files read, the home not among them`);
    const found = files.filter(file => file !== HOME).flatMap(file => claims(fs.readFileSync(path.join(root, file), 'utf8'), file));
    assert.deepStrictEqual(found, [], '\n      ' + found.join('\n      '));
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
