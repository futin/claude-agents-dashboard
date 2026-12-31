// Tests for SKILL.md itself (Task 14): the frontmatter Claude Code reads to decide when the skill fires, that every engine call the procedure names
// is a real subcommand (and none is left out), and that the four hard rules survive editing word for word — they are what keeps the model from
// improvising around the engine, so a paraphrase is a regression.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SUBCOMMANDS, rounds } from '../tools/git-sync.mjs'

const SKILL_PATH = fileURLToPath(new URL('../SKILL.md', import.meta.url))
const skill = () => fs.readFileSync(SKILL_PATH, 'utf8')

// Just enough YAML for this file's own frontmatter: `key: value` lines, plus a folded `key: >` block whose indented lines join with single spaces
// (YAML's folding for plain prose). Anything fancier in the frontmatter would itself be a sign the file drifted from the house style.
function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text)
  assert.ok(m, 'SKILL.md starts with a --- frontmatter block')
  const out = {}
  const lines = m[1].split('\n')
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    if (kv[2] === '>') {
      const block = []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim())
      out[kv[1]] = block.join(' ')
    } else out[kv[1]] = kv[2]
  }
  return out
}

test('T14.1 frontmatter: name, trigger, and a description within 1024 bytes', () => {
  const fm = frontmatter(skill())
  assert.equal(fm.name, 'git-sync')
  assert.equal(fm.trigger, '/git-sync')
  assert.ok(fm.description && fm.description.length > 0, 'description is present')
  assert.ok(Buffer.byteLength(fm.description) <= 1024, `description is ${Buffer.byteLength(fm.description)} bytes`)
})

test('T14.2 every `git-sync.mjs <word>` names a subcommand, and every subcommand is named', () => {
  // The closing quote is optional: the plugin form is `node "${CLAUDE_PLUGIN_ROOT}/…/git-sync.mjs" <sub>`, quoted because the path is substituted.
  const named = [...skill().matchAll(/git-sync\.mjs"?\s+([A-Za-z-]+)/g)].map((m) => m[1])
  assert.ok(named.length > 0, 'SKILL.md calls the engine')
  for (const word of named) assert.ok(SUBCOMMANDS.includes(word), `${word} is not a subcommand`)
  for (const cmd of SUBCOMMANDS) assert.ok(named.includes(cmd), `${cmd} is never called`)
})

test('T14.3 the four hard rules appear verbatim', () => {
  const text = skill()
  for (const rule of [
    'Never work around a stop.',
    'The only git command you run yourself is git commit -F -, in phase 1, with the message on stdin.',
    'Without AskUserQuestion, plan with survey.unattended unchanged, run every phase, and ask the rest in prose after the report.',
    'Never kill a process by pattern.',
  ]) {
    assert.ok(text.includes(rule), `missing: ${rule}`)
  }
})

// A survey holding one candidate of every kind `rounds()` can ask about, so every fixed label the decision round can show is emitted at least once.
// Branch labels are the branch names themselves; everything else is a fixed label SKILL.md's answers table has to map.
function everyKindSurvey() {
  const rec = (name, fields) => ({ name, local: { sha: 'a'.repeat(40), date: 0, upstream: null, gone: false, ahead: 0 }, remote: null,
    bucket: 'active', proof: null, reason: 'recent', unpushed: null, worktree: null, openPr: null, ...fields })
  const branches = [
    rec('done', { bucket: 'merged', proof: 'M1', reason: 'merged', remote: { sha: 'a'.repeat(40), date: 0 } }),
    rec('old', { bucket: 'abandoned', reason: 'old' }),
    rec('sup', { bucket: 'superseded', reason: 'superseded: no changed files since it left main', superseded: { files: 0 } }),
    rec('solo', { unpushed: 'local-only' }),
    rec('kept', {}),
  ]
  const worktrees = [{ path: '/wt/kept', branch: 'kept', head: 'a'.repeat(40), dirty: 0, locked: false, prunable: false, inProgress: null }]
  const stashes = [{ sha: 'c'.repeat(40), base: 'main', files: 1, date: 0 }]
  const carry = { branch: 'sync/main-20261015-1200', ahead: 2, tip: 'b'.repeat(40), title: 'chore(git-sync): carry 2 local main commits', commits: [] }
  return { trunk: 'main', downgraded: false, trunkPrOnly: true, carry, branches, worktrees, stashes, mergedSet: ['done'] }
}

test('T14.6 every fixed label the decision round emits is mapped in SKILL.md, and every question id prefix is named', () => {
  const s = everyKindSurvey()
  const r = rounds(s)
  const qs = r.rounds.flat().concat(r.followups.merged.flat())
  const names = new Set(s.branches.map((b) => b.name))
  const prefixes = new Set(qs.map((q) => q.id.split(':')[0]))
  assert.deepEqual([...prefixes].sort(), ['asked', 'carry', 'merged', 'merged-pick', 'push', 'stash', 'superseded', 'worktree'], 'the fixture reaches every kind')
  const text = skill()
  // The carry question's second label names the trunk; SKILL.md writes it with the placeholder.
  const asWritten = (l) => (l === `Leave on ${s.trunk}` ? 'Leave on <trunk>' : l)
  for (const label of new Set(qs.flatMap((q) => q.options.map((o) => asWritten(o.label))).filter((l) => !names.has(l)))) {
    assert.ok(text.includes(`\`${label}\``), `label not mapped in SKILL.md: ${label}`)
  }
  for (const prefix of prefixes) assert.ok(text.includes(`\`${prefix}`), `question id not named in SKILL.md: ${prefix}`)
})

// R49: a dashboard question nobody answered takes the preset, one the user skipped keeps everything. Swapped, a skip would delete branches.
test('T14.10 nobody there plans the preset, a skip never does (R49)', () => {
  const text = skill().replace(/\s+/g, ' ')
  const nobody = text.slice(text.indexOf('**Nobody was there**'), text.indexOf('**The user skipped it**'))
  const skipped = text.slice(text.indexOf('**The user skipped it**'), text.indexOf('Any other failure or refusal'))
  for (const words of ['`Nobody answered this question on the dashboard`', '`Stream closed`', 'run `plan --unattended`']) assert.ok(nobody.includes(words), words)
  for (const words of ['`The user skipped this question on the dashboard`', 'is kept', 'never use `plan --unattended`']) assert.ok(skipped.includes(words), words)
  assert.ok(text.includes('Any other failure or refusal of a call is a skip, never the preset.'))
})

test('T14.7 the state dir comes from preflight (R31) and exit 1 is split into usage vs engine failure (R33)', () => {
  const text = skill()
  assert.ok(!text.includes('gitdir:'), 'SKILL.md must not derive the state dir itself')
  assert.ok(!text.includes('.git/git-sync'), 'SKILL.md must not spell the state dir path')
  assert.ok(text.includes("preflight's `stateDir`"), "SKILL.md reads the state dir from preflight's payload")
  assert.ok(text.includes('`Usage:`'), 'SKILL.md tells a usage error apart by its stderr')
  assert.ok(text.includes('engine failure'), 'SKILL.md names the other exit 1 as an engine failure')
})

// R34: `report` has nothing of this run to read after `not-a-repo` (no repo) or `linked-worktree` (R32 writes nothing, so it would show the main
// tree's own run or nothing at all). Both rows must say to relay the envelope and not run `report`.
test('T14.8 not-a-repo and linked-worktree are relayed directly, never through report (R34)', () => {
  const rows = skill().split('\n').filter((l) => l.startsWith('|'))
  for (const stop of ['not-a-repo', 'linked-worktree']) {
    const row = rows.find((l) => l.startsWith(`| \`${stop}\` |`))
    assert.ok(row, `stop table has a ${stop} row`)
    assert.ok(row.includes('do not run `report`'), `${stop} row says not to run report: ${row}`)
  }
})

// #931: a stop without a row leaves the model to improvise. Read from the engine's source, so a new stop needs its row.
test('T14.11 every stop the engine throws has a row in the stop table', () => {
  const engine = fs.readFileSync(fileURLToPath(new URL('../tools/git-sync.mjs', import.meta.url)), 'utf8')
  const stops = new Set([...engine.matchAll(/new Stop\('([a-z-]+)'/g)].map((m) => m[1]))
  for (const stop of ['trunk-held', 'checkout-failed', 'rebase-refused', 'abort-failed']) assert.ok(stops.has(stop), `the engine throws ${stop}`)
  for (const stop of stops) assert.ok(skill().includes(`\n| \`${stop}\` |`), `no stop table row for ${stop}`)
})

// The skill ships in the dashboard plugin, so every engine call goes through the plugin root Claude Code substitutes into the skill text at load time.
// The braced form is the one substituted; a bare `$CLAUDE_PLUGIN_ROOT` reaches Bash unexpanded and empty, and `~/.claude/skills/` is the old home.
test('T14.9 every engine call goes through the plugin root', () => {
  const text = skill()
  const calls = [...text.matchAll(/node\s+(\S*git-sync\.mjs"?)/g)].map((m) => m[1])
  assert.ok(calls.length > 0, 'SKILL.md calls the engine')
  for (const p of calls) assert.equal(p, '"${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs"')
  assert.ok(!text.includes('~/.claude/skills/'), 'SKILL.md must not name the old ~/.claude/skills home')
  assert.ok(!/\$CLAUDE_PLUGIN_ROOT/.test(text), 'SKILL.md must use the braced ${CLAUDE_PLUGIN_ROOT}')
  assert.ok(!text.includes('CLAUDE_SKILL_DIR'), 'SKILL.md must not use CLAUDE_SKILL_DIR')
})

// #465: Claude Code guards `.git/`, where the state dir lives, so an unattended session's file write there is refused and the run ends without a
// report. The procedure hands the commit message and the answers over stdin instead, and never asks the model to author a file at all.
test('T14.10 SKILL.md never has the model write a file: the commit message and the answers go over stdin', () => {
  const text = skill()
  for (const name of ['answers.json', 'commit-msg.txt']) assert.ok(!text.includes(name), `SKILL.md still names ${name}`)
  for (const call of ['commit -F -', 'plan --answers -', 'plan --unattended']) assert.ok(text.includes(call), `SKILL.md never names ${call}`)
})

// R59: no commit in phase 1 is not the end of the run. Without these words the model stops there and cleans nothing up.
test('T14.12 a commit that was not made goes on to sync, and skips only verify and push-trunk (R59)', () => {
  const text = skill().replace(/\s+/g, ' ')
  const commit = text.slice(text.indexOf('1. **Commit.**'), text.indexOf('2. **Sync the trunk.**'))
  assert.ok(commit.includes('go on with phase 2'), 'phase 1 says where a run without a commit goes')
  assert.ok(commit.includes('--no-verify'), 'a refused commit is still never forced')
  assert.ok(text.includes('skip phases 5 and 6'))
  assert.ok(!text.includes('`dirty-tree` | sync'), 'a dirty tree is not a stop any more')
})

// R66: the one deletion that no merge proof backs. The flag is the user's approval for it, so the text has to name the flag wherever it says what may go.
test('T14.18 --source github is an option, its branches are named, and the hard rule on destructive operations covers it (R66)', () => {
  const text = skill()
  const section = (from, to) => text.slice(text.indexOf(from), text.indexOf(to))
  assert.ok(section('\n## Options\n', '\n## Procedure\n').includes('`--source github`'), 'the Options section names the flag')
  assert.ok(section('3. **Survey.**', '4. **Decision round.**').includes('`--source github`'), 'phase 3 passes it')
  assert.ok(text.includes('`survey.issueDoneSet`'), 'the text names where the branches are')
  const rule = section('- **Destructive operations happen only in `apply`', '- **Ask the survey')
  assert.ok(rule.length > 0 && rule.includes('`--source github`'), 'the hard rule names the flag')
})

// R66: `plan` takes these branches whatever the answers hold, so a user who wants to keep one has no answer to give. Without a stated way, a session goes on.
test('T14.19 the branches of issueDoneSet are named to the user, and keeping one has a stated way (R66)', () => {
  const text = skill().replace(/\s+/g, ' ')
  const survey = text.slice(text.indexOf('3. **Survey.**'), text.indexOf('4. **Decision round.**'))
  assert.ok(survey.includes('name every one of them'), 'phase 3 names the branches, not only their number')
  assert.ok(survey.includes('which of them are only on `origin` (`local` is null in `survey.branches`)'), 'and which have no local copy (R78)')
  const round = text.slice(text.indexOf('4. **Decision round.**'), text.indexOf('5. **Verify.**'))
  assert.ok(round.includes('run `survey` again without `--source github`'), 'phase 4 says how a branch is kept')
  assert.ok(round.includes('never go on to `apply`'), 'and that an objection stops the run before the deletion')
})

// R70: a session that did not know the mode would ask anyway, or take `plan --unattended` for its answers.
test('T14.20 --no-questions is an option, phase 3 passes it, and phase 4 asks nothing with it (R70)', () => {
  const text = skill().replace(/\s+/g, ' ')
  const section = (from, to) => text.slice(text.indexOf(from), text.indexOf(to))
  assert.ok(section('## Options', '## Procedure').includes('`--no-questions`'), 'the Options section names the flag')
  assert.ok(section('3. **Survey.**', '4. **Decision round.**').includes('`--no-questions`'), 'phase 3 passes it')
  assert.ok(section('4. **Decision round.**', '5. **Verify.**').includes('With `--no-questions`, never call AskUserQuestion'), 'phase 4 asks nothing')
})
