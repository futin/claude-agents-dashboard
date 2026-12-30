/**
 * `server/lib/account.ts` — the signed-in profile behind the header chip.
 *
 * Two layers, split the way `api-usage-rates.test.ts` splits its own: the
 * mapping rules go against the pure `shapeProfile`/`planLabel`/`seatLabel`, and
 * the disk behaviour (missing, torn, re-read after a write) goes against
 * `readAccountProfile` over a tmpdir home. Nothing here touches the developer's
 * real `~/.claude.json`, which would otherwise decide a case by whose machine
 * ran it.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearAccountCache, planLabel, readAccountProfile, seatLabel, shapeProfile
} from '../../server/lib/account.js';
import { failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** The real record's shape, field for field. */
const RECORD = {
  accountUuid: 'd9081eff-ae22-4549-8092-ccd6e8ed31a0',
  emailAddress: 'someone@example.com',
  hasExtraUsageEnabled: true,
  seatTier: 'team_tier_1',
  displayName: 'Sam',
  fullName: 'Sam Rivers',
  organizationName: 'Example Co',
  organizationType: 'claude_team',
  organizationRateLimitTier: 'default_raven',
  userRateLimitTier: 'default_claude_max_5x'
};

/** A throwaway home holding `.claude.json` with `body` as its whole content. */
function fixtureHome(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-'));
  fs.writeFileSync(path.join(dir, '.claude.json'), body);
  return dir;
}

export function run(): number {
  console.log('\n=== account profile ===\n');
  let p = 0, f = 0;

  if (test('plan labels cover the four subscription tiers', () => {
    assert.equal(planLabel('default_claude_free'), 'Free');
    assert.equal(planLabel('default_claude_pro'), 'Pro');
    assert.equal(planLabel('default_claude_max_5x'), 'Max 5×');
    assert.equal(planLabel('default_claude_max_20x'), 'Max 20×');
  })) p++; else f++;

  if (test('an unrecognised tier gets no plan label rather than a guess', () => {
    // The org-side codename, which must never reach a screen.
    assert.equal(planLabel('default_raven'), '');
    assert.equal(planLabel('default_claude_max_50x'), '');
    assert.equal(planLabel(''), '');
    assert.equal(planLabel(undefined), '');
    assert.equal(planLabel(7), '');
  })) p++; else f++;

  if (test('seat tiers are spaced into sentence case', () => {
    assert.equal(seatLabel('team_tier_1'), 'Team tier 1');
    assert.equal(seatLabel('enterprise'), 'Enterprise');
    assert.equal(seatLabel(''), '');
    assert.equal(seatLabel(null), '');
  })) p++; else f++;

  if (test('a full record maps field for field', () => {
    assert.deepEqual(shapeProfile(RECORD), {
      name: 'Sam Rivers',
      email: 'someone@example.com',
      organization: 'Example Co',
      plan: 'Max 5×',
      seat: 'Team tier 1',
      extraUsage: true
    });
  })) p++; else f++;

  if (test('the name falls back to displayName, and blanks stay blank', () => {
    const shaped = shapeProfile({ ...RECORD, fullName: '  ' });
    assert.equal(shaped?.name, 'Sam');
    const personal = shapeProfile({
      emailAddress: 'solo@example.com', fullName: 'Solo', seatTier: '', userRateLimitTier: 'x'
    });
    assert.deepEqual(personal, {
      name: 'Solo', email: 'solo@example.com', organization: '', plan: '', seat: '', extraUsage: false
    });
  })) p++; else f++;

  if (test('a record identifying nobody is null, not a profile of blanks', () => {
    // `usageStatus: 'signed-out'` already draws this state, and two drawings of
    // it is one too many — see HeaderAccount.
    assert.equal(shapeProfile({ seatTier: 'team_tier_1', hasExtraUsageEnabled: true }), null);
    assert.equal(shapeProfile({ fullName: '   ', emailAddress: '' }), null);
    assert.equal(shapeProfile(null), null);
    assert.equal(shapeProfile('nope'), null);
    assert.equal(shapeProfile(42), null);
  })) p++; else f++;

  if (test('extraUsage is true only for a literal true', () => {
    assert.equal(shapeProfile({ ...RECORD, hasExtraUsageEnabled: 'yes' })?.extraUsage, false);
    assert.equal(shapeProfile({ ...RECORD, hasExtraUsageEnabled: 1 })?.extraUsage, false);
    assert.equal(shapeProfile({ ...RECORD, hasExtraUsageEnabled: undefined })?.extraUsage, false);
  })) p++; else f++;

  if (test('reads oauthAccount out of a real-shaped file', () => {
    clearAccountCache();
    const home = fixtureHome(JSON.stringify({ numStartups: 4, oauthAccount: RECORD, projects: {} }));
    assert.equal(readAccountProfile(home)?.name, 'Sam Rivers');
    assert.equal(readAccountProfile(home)?.plan, 'Max 5×');
  })) p++; else f++;

  if (test('a missing file, a torn write and a file without the key all fail open', () => {
    clearAccountCache();
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'account-'));
    assert.equal(readAccountProfile(gone), null, 'no ~/.claude.json at all');
    clearAccountCache();
    assert.equal(readAccountProfile(fixtureHome('{"oauthAccount":{"emailAdd')), null, 'torn write');
    clearAccountCache();
    assert.equal(readAccountProfile(fixtureHome('{"numStartups":4}')), null, 'no oauthAccount key');
    clearAccountCache();
    assert.equal(readAccountProfile(fixtureHome('[]')), null, 'not an object at the root');
  })) p++; else f++;

  if (test('a write invalidates the memo, so a login is visible on the next poll', () => {
    clearAccountCache();
    const home = fixtureHome(JSON.stringify({ projects: {} }));
    assert.equal(readAccountProfile(home), null, 'signed out to begin with');
    const file = path.join(home, '.claude.json');
    // Same call, new content: the memo is keyed on mtime+size, and both move.
    fs.writeFileSync(file, JSON.stringify({ projects: {}, oauthAccount: RECORD }));
    // mtime resolution can be coarse enough to collide inside one tick; the
    // size change alone still has to be enough, so assert with the clock left
    // deliberately untouched.
    assert.equal(readAccountProfile(home)?.name, 'Sam Rivers', 'the new profile must be read');
  })) p++; else f++;

  if (test('without a folder and with CLAUDE_CONFIG_DIR set, the profile is read from inside that folder, else from beside ~/.claude', () => {
    clearAccountCache();
    const home = fixtureHome(JSON.stringify({ oauthAccount: { ...RECORD, fullName: 'Beside Home' } }));
    const dir = path.join(home, '.claude-work');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { ...RECORD, fullName: 'Inside Folder' } }));
    const before = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    try {
      process.env.HOME = home;
      process.env.CLAUDE_CONFIG_DIR = dir;
      assert.equal(readAccountProfile()?.name, 'Inside Folder');
      delete process.env.CLAUDE_CONFIG_DIR;
      assert.equal(readAccountProfile()?.name, 'Beside Home');
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  })) p++; else f++;

  if (test('a malformed file is read once for two calls; one that cannot be read is read again (#949)', () => {
    clearAccountCache();
    const torn = fixtureHome('{"oauthAccount": {');
    // Counts the reads and lets every one through.
    const counted = (home: string): { reads: () => number; restore: () => void } => {
      let reads = 0;
      const { restore } = failReads(q => { if (q === path.join(home, '.claude.json')) reads++; return false; });
      return { reads: () => reads, restore };
    };
    const c = counted(torn);
    try {
      assert.equal(readAccountProfile(torn), null);
      assert.equal(readAccountProfile(torn), null);
    } finally { c.restore(); }
    assert.equal(c.reads(), 1);

    const home = fixtureHome(JSON.stringify({ oauthAccount: RECORD }));
    const broken = failReads(q => q === path.join(home, '.claude.json'));
    try { assert.equal(readAccountProfile(home), null); } finally { broken.restore(); }
    assert.equal(readAccountProfile(home)?.name, 'Sam Rivers');
  })) p++; else f++;

  console.log(`\naccount profile: ${p} passed, ${f} failed`);
  return f;
}
