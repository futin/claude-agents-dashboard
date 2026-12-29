/**
 * The dashboard's Lookout hub widgets (hub-widgets spec §4): `usage` (gauge), `sessions` (list) and `git` (list), declared through `lookout-widgets` and
 * fed by injected getters, so nothing here touches the network, the real transcript dir or a real repo.
 */

import assert from 'node:assert';

import { checkWidgets } from 'lookout-widgets/testkit';

import { testAsync } from '../api-harness.js';
import { createDashboardHub } from '../../server/lib/hub-widgets.js';
import type { Config } from '../../server/lib/config.js';
import type { UsageState } from '../../server/lib/usage.js';
import type { RateLimit, RepoGitStats, Session, UsageLimits } from '../../shared/types.js';

const cfg = (showUsage: boolean): Config => ({ showUsage }) as Config;
const win = (utilization: number | null, resetsAt: string | null): RateLimit => ({ utilization, resetsAt }) as RateLimit;
const limits = (five: RateLimit, seven: RateLimit): UsageLimits => ({ fiveHour: five, sevenDay: seven });
const OK: UsageState = { usage: limits(win(42, '2026-10-08T05:00:00Z'), win(10, '2026-10-12T00:00:00Z')), status: 'ok' };

const session = (over: Partial<Session>): Session =>
  ({ id: 'abc', project: 'dash', sessionName: null, gitBranch: null, model: 'opus', contextPct: 41.6, status: 'idle', ...over }) as Session;

type Ok = Extract<RepoGitStats, { state: 'ok' }>;

/** A clean, level repo on main with an origin and no upstream chip: the baseline every git case overrides one field of. */
const okRepo = (name: string, over: Partial<Ok> = {}): Ok => ({
  dirName: `-p-${name}`, name, path: `/p/${name}`, state: 'ok', toplevel: `/p/${name}`,
  branch: 'main', detachedSha: null, onTrunk: true, uncommitted: 0,
  trunk: 'main', hasOrigin: true, originUrl: null,
    trunkVsOrigin: { ahead: 0, behind: 0 }, trunkRefs: { local: true, origin: true }, trunkCheckedOutElsewhere: false, mainWorktree: null, syncBlocked: null, currentVsUpstream: null,
  fetchedAtMs: null, lastFetch: null, branches: [], unmergedTotal: 0, mergedCount: 0,
  ...over,
});
const onFeat = (upstream: string, counts: { ahead: number; behind: number } | null): Partial<Ok> =>
  ({ branch: 'feat/x', onTrunk: false, currentVsUpstream: { upstream, counts } });

const get = (usage: UsageState, sessions: Session[] = [session({})], showUsage = true) =>
  (path: string) => createDashboardHub(cfg(showUsage), { usage: () => usage, sessions: () => sessions, git: async () => [], watchGit: () => {} })
    .handle({ method: 'GET', path, query: new URLSearchParams() });

type GitRow = { id: string; title: string; subtitle: string; status: string; open: string };
const gitRows = async (repos: RepoGitStats[], watchGit: () => void = () => {}): Promise<GitRow[]> => {
  const r = await createDashboardHub(cfg(false), { sessions: () => [], git: async () => repos, watchGit })
    .handle({ method: 'GET', path: '/api/hub/widgets/git', query: new URLSearchParams() });
  assert.equal(r?.status, 200);
  return (r?.json as { rows: GitRow[] }).rows;
};
const subs = (rows: GitRow[]) => rows.map(x => [x.title, x.subtitle, x.status]);

export async function run(): Promise<number> {
  console.log('\n=== hub widgets (lookout-widgets) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('checkWidgets over all three widgets finds nothing wrong', async () => {
    const git = async (): Promise<RepoGitStats[]> => [okRepo('a', { uncommitted: 1 }), { dirName: 'b', name: 'b', path: null, state: 'missing' }];
    const hub = createDashboardHub(cfg(true), { usage: () => OK, sessions: () => [session({}), session({ id: 'x/y', status: 'working' })], git, watchGit: () => {} });
    assert.deepStrictEqual(await checkWidgets(hub), []);
  }));

  check(await testAsync('a null weekly window is omitted; 5-hour carries its resetsAt', async () => {
    const r = await get({ usage: limits(win(42, '2026-10-08T05:00:00Z'), win(null, '2026-10-12T00:00:00Z')), status: 'ok' })('/api/hub/widgets/usage');
    assert.equal(r?.status, 200);
    assert.deepStrictEqual((r?.json as { bars: unknown }).bars, [{ label: '5-hour', percent: 42, resetsAt: '2026-10-08T05:00:00Z' }]);
  }));

  check(await testAsync('both windows give two bars in order; a null resetsAt leaves no key', async () => {
    const r = await get({ usage: limits(win(42, '2026-10-08T05:00:00Z'), win(10, null)), status: 'ok' })('/api/hub/widgets/usage');
    assert.deepStrictEqual((r?.json as { bars: unknown }).bars, [
      { label: '5-hour', percent: 42, resetsAt: '2026-10-08T05:00:00Z' },
      { label: 'Weekly', percent: 10 }
    ]);
  }));

  check(await testAsync('both windows null is 500 usage has no windows', async () => {
    const r = await get({ usage: limits(win(null, null), win(null, null)), status: 'ok' })('/api/hub/widgets/usage');
    assert.deepStrictEqual(r, { status: 500, json: { error: 'usage has no windows' } });
  }));

  for (const [state, error] of [
    [{ usage: null, status: 'unavailable' }, 'usage unavailable'],
    [{ usage: OK.usage, status: 'token-expired' }, 'usage token-expired'],
    [{ usage: null, status: 'ok' }, 'usage ok']
  ] as [UsageState, string][]) {
    check(await testAsync(`${JSON.stringify(state.status)} with usage ${state.usage === null ? 'null' : 'set'} is 500 ${error}`, async () => {
      assert.deepStrictEqual(await get(state)('/api/hub/widgets/usage'), { status: 500, json: { error } });
    }));
  }

  check(await testAsync('a sessions source returning a promise renders the same rows as a sync one', async () => {
    const rows = [session({}), session({ id: 'b', sessionName: 'Fix', gitBranch: 'main', status: 'working' })];
    const read = (sessions: () => Session[] | Promise<Session[]>) =>
      createDashboardHub(cfg(false), { sessions, git: async () => [], watchGit: () => {} })
        .handle({ method: 'GET', path: '/api/hub/widgets/sessions', query: new URLSearchParams() });
    const sync = await read(() => rows);
    const async_ = await read(async () => rows);
    assert.equal(async_?.status, 200);
    // Each render stamps updatedAt from the wall clock, so the two bodies differ whenever a millisecond ticks between them (#545): compare the rows.
    type Body = { rows: unknown[]; updatedAt: unknown };
    const [s, a] = [sync?.json as Body, async_?.json as Body];
    assert.deepStrictEqual(a.rows, s.rows);
    assert.equal(a.rows.length, 2);
    assert.equal(typeof s.updatedAt, 'string');
    assert.equal(typeof a.updatedAt, 'string');
  }));

  check(await testAsync('showUsage false serves only sessions; usage is 404', async () => {
    const g = get(OK, [session({})], false);
    assert.deepStrictEqual(((await g('/api/hub/widgets'))?.json as { widgets: { id: string }[] }).widgets.map(w => w.id), ['sessions', 'git']);
    assert.equal((await g('/api/hub/widgets/usage'))?.status, 404);
  }));

  check(await testAsync('one session per status maps to running, warn, error, idle in scan order', async () => {
    const r = await get(OK, (['working', 'question', 'incomplete', 'idle'] as const).map((status, i) => session({ id: `s${i}`, status })))('/api/hub/widgets/sessions');
    assert.deepStrictEqual((r?.json as { rows: { status: string }[] }).rows.map(x => x.status), ['running', 'warn', 'error', 'idle']);
  }));

  check(await testAsync('title falls back to project; subtitle drops null parts and rounds ctx', async () => {
    const r = await get(OK, [session({}), session({ id: 'b', sessionName: 'Fix', gitBranch: 'main' })])('/api/hub/widgets/sessions');
    const rows = (r?.json as { rows: { title: string; subtitle: string }[] }).rows;
    assert.deepStrictEqual(rows.map(x => [x.title, x.subtitle]), [['dash', 'opus · ctx 42%'], ['Fix', 'main · opus · ctx 42%']]);
  }));

  check(await testAsync("subtitle drops an empty model: scan sends '' before the first assistant record, never null", async () => {
    const r = await get(OK, [session({ model: '', gitBranch: 'main' }), session({ id: 'b', model: '', gitBranch: null })])('/api/hub/widgets/sessions');
    const rows = (r?.json as { rows: { subtitle: string }[] }).rows;
    assert.deepStrictEqual(rows.map(x => x.subtitle), ['main · ctx 42%', 'ctx 42%']);
  }));

  check(await testAsync('row open is /?session=<encoded id>; no total, no actions', async () => {
    const r = await get(OK, [session({}), session({ id: 'a b' })])('/api/hub/widgets/sessions');
    const json = r?.json as { rows: Record<string, unknown>[] };
    assert.deepStrictEqual(json.rows.map(x => x.open), ['/?session=abc', '/?session=a%20b']);
    assert.equal('total' in json, false);
    assert.equal(json.rows.some(x => 'actions' in x), false);
  }));

  // ── account choice ───────────────────────────────────────────────────────────
  type Accounts = { accountUuid: string; name: string }[];
  const two = (): Accounts => [{ accountUuid: 'u-a', name: 'Main' }, { accountUuid: 'u-b', name: 'Spare' }];
  const reading = (five: number, seven: number): UsageState => ({ usage: limits(win(five, null), win(seven, null)), status: 'ok' });
  const READINGS: Record<string, UsageState> = { default: reading(42, 10), 'u-a': reading(11, 12), 'u-b': reading(21, 22) };
  const bars = (five: number, seven: number) => [{ label: '5-hour', percent: five }, { label: 'Weekly', percent: seven }];
  /** A hub over two accounts that notes which account each getter was asked for. */
  const accountsHub = (over: Parameters<typeof createDashboardHub>[1] = {}, showUsage = true) => {
    const asked: (string | null)[] = [];
    const hub = createDashboardHub(cfg(showUsage), {
      accounts: two, usage: a => { asked.push(a); return READINGS[a ?? 'default']!; }, sessions: () => [], git: async () => [], watchGit: () => {}, ...over
    });
    return { hub, asked, ask: (path: string, query = '') => hub.handle({ method: 'GET', path: `/api/hub/widgets${path}`, query: new URLSearchParams(query) }) };
  };
  const paramsOf = async (ask: ReturnType<typeof accountsHub>['ask'], id: string): Promise<unknown> =>
    ((await ask(''))?.json as { widgets: { id: string; params?: unknown }[] }).widgets.find(w => w.id === id)?.params;
  const accountParam = (widget: string) =>
    [{ id: 'account', label: 'Account', type: 'choice', optionsFrom: `/api/hub/widgets/${widget}/params/account/options`, optional: true }];
  const TWO_OPTIONS = { options: [{ value: 'u-a', label: 'Main' }, { value: 'u-b', label: 'Spare' }] };

  check(await testAsync('usage offers an optional Account choice', async () => {
    assert.deepStrictEqual(await paramsOf(accountsHub().ask, 'usage'), accountParam('usage'));
  }));

  check(await testAsync('the options follow the account list while the server runs; none known is an empty list', async () => {
    let list = two();
    const { ask } = accountsHub({ accounts: () => list });
    const options = async () => (await ask('/usage/params/account/options'))?.json;
    assert.deepStrictEqual(await options(), TWO_OPTIONS);
    list = [{ accountUuid: 'u-a', name: 'Work' }, list[1]!, { accountUuid: 'u-c', name: 'Third' }];
    assert.deepStrictEqual(await options(), { options: [{ value: 'u-a', label: 'Work' }, { value: 'u-b', label: 'Spare' }, { value: 'u-c', label: 'Third' }] });
    list = [];
    assert.deepStrictEqual(await options(), { options: [] });
  }));

  check(await testAsync('usage serves the chosen account, and the default one for no choice or an empty one', async () => {
    const { ask, asked } = accountsHub();
    const served = async (query: string) => ((await ask('/usage', query))?.json as { bars: unknown }).bars;
    assert.deepStrictEqual(await served(''), bars(42, 10));
    assert.deepStrictEqual(await served('account='), bars(42, 10));
    assert.deepStrictEqual(await served('account=u-a'), bars(11, 12));
    assert.deepStrictEqual(await served('account=u-b'), bars(21, 22));
    assert.deepStrictEqual(asked, [null, null, 'u-a', 'u-b']);
  }));

  check(await testAsync('usage for an account the machine does not list is 500 unknown account, and nothing is read', async () => {
    const { ask, asked } = accountsHub();
    assert.deepStrictEqual(await ask('/usage', 'account=u-x'), { status: 500, json: { error: 'unknown account' } });
    assert.deepStrictEqual(asked, []);
  }));

  check(await testAsync('usage for a signed-out account is 500 usage signed-out', async () => {
    const { ask } = accountsHub({ usage: a => a === 'u-b' ? { usage: null, status: 'signed-out' } : READINGS.default! });
    assert.deepStrictEqual(await ask('/usage', 'account=u-b'), { status: 500, json: { error: 'usage signed-out' } });
  }));

  /** The sessions getter of a two-account machine: notes who was asked for and hands back `rows` whatever the answer, as the scan is what filters. */
  const sessionsHub = (rows: Session[], over: Parameters<typeof createDashboardHub>[1] = {}) => {
    const wanted: (string | null)[] = [];
    const { ask } = accountsHub({ sessions: a => { wanted.push(a); return rows; }, ...over });
    return { wanted, ask, subtitles: async (query = '') => ((await ask('/sessions', query))?.json as { rows: { subtitle: string }[] }).rows.map(x => x.subtitle) };
  };

  check(await testAsync('sessions offers the same choice, also with usage switched off', async () => {
    const { ask } = accountsHub({}, false);
    assert.equal(await paramsOf(ask, 'usage'), undefined);
    assert.deepStrictEqual(await paramsOf(ask, 'sessions'), accountParam('sessions'));
    assert.deepStrictEqual((await ask('/sessions/params/account/options'))?.json, TWO_OPTIONS);
  }));

  check(await testAsync("an unfiltered row starts with its account's name as it is now; a row that names none stays as it was", async () => {
    let list = two();
    const { subtitles } = sessionsHub([
      session({ accountUuid: 'u-a', gitBranch: 'main' }), session({ accountUuid: 'u-b' }), session({ accountUuid: null }), session({ accountUuid: 'u-x' }), session({})
    ], { accounts: () => list });
    const rest = ['Spare · opus · ctx 42%', 'Unknown account · opus · ctx 42%', 'Unknown account · opus · ctx 42%', 'opus · ctx 42%'];
    assert.deepStrictEqual(await subtitles(), ['Main · main · opus · ctx 42%', ...rest]);
    list = [{ accountUuid: 'u-a', name: 'Work' }, list[1]!];
    assert.deepStrictEqual(await subtitles(), ['Work · main · opus · ctx 42%', ...rest]);
  }));

  check(await testAsync('rows that carry no account, as on a machine that knows one, are served without asking for the list', async () => {
    const { subtitles } = sessionsHub([session({})], { accounts: () => { throw new Error('asked'); } });
    assert.deepStrictEqual(await subtitles(), ['opus · ctx 42%']);
  }));

  check(await testAsync('sessions asks for the chosen account and then leaves its name out of the rows', async () => {
    const { subtitles, wanted } = sessionsHub([session({ accountUuid: 'u-b' })]);
    assert.deepStrictEqual(await subtitles('account=u-b'), ['opus · ctx 42%']);
    assert.deepStrictEqual(await subtitles('account='), ['Spare · opus · ctx 42%']);
    assert.deepStrictEqual(await subtitles(), ['Spare · opus · ctx 42%']);
    assert.deepStrictEqual(wanted, ['u-b', null, null]);
  }));

  check(await testAsync('sessions for an account the machine does not list is 500 unknown account, and no scan runs', async () => {
    const { ask, wanted } = sessionsHub([session({})]);
    assert.deepStrictEqual(await ask('/sessions', 'account=u-x'), { status: 500, json: { error: 'unknown account' } });
    assert.deepStrictEqual(wanted, []);
  }));

  const oneRemoved = () => [two()[0]!, { ...two()[1]!, removed: true }];

  check(await testAsync('the options leave a removed account out', async () => {
    const { ask } = accountsHub({ accounts: oneRemoved });
    for (const widget of ['usage', 'sessions']) {
      assert.deepStrictEqual((await ask(`/${widget}/params/account/options`))?.json, { options: [{ value: 'u-a', label: 'Main' }] });
    }
  }));

  check(await testAsync('a tile that names a removed account keeps its sessions, and its usage reads as signed out', async () => {
    const { wanted, subtitles } = sessionsHub([session({ accountUuid: 'u-b' })], { accounts: oneRemoved });
    assert.deepStrictEqual(await subtitles('account=u-b'), ['opus · ctx 42%']);
    assert.deepStrictEqual(await subtitles(), ['Spare · opus · ctx 42%']);
    assert.deepStrictEqual(wanted, ['u-b', null]);
    const { ask } = accountsHub({ accounts: oneRemoved, usage: () => ({ usage: null, status: 'signed-out' }) });
    assert.deepStrictEqual(await ask('/usage', 'account=u-b'), { status: 500, json: { error: 'usage signed-out' } });
  }));

  check(await testAsync('checkWidgets finds nothing wrong with and without an account', async () => {
    const cases = ['usage', 'sessions'].flatMap((widget): NonNullable<Parameters<typeof checkWidgets>[1]> => [{ widget, params: {} }, { widget, params: { account: 'u-b' } }]);
    assert.deepStrictEqual(await checkWidgets(accountsHub().hub, cases), []);
  }));

  // ── git ──────────────────────────────────────────────────────────────────────
  check(await testAsync('git is a list "Git pending", every 30s, opening /?view=git', async () => {
    const widgets = ((await get(OK)('/api/hub/widgets'))?.json as { widgets: Record<string, unknown>[] }).widgets;
    const git = widgets.find(w => w.id === 'git');
    assert.deepStrictEqual([git?.title, git?.render, git?.refreshSeconds, git?.open], ['Git pending', 'list', 30, '/?view=git']);
  }));

  check(await testAsync('a clean, level repo has no row; no total is sent', async () => {
    const r = await createDashboardHub(cfg(false), { sessions: () => [], git: async () => [okRepo('a'), okRepo('b', { trunkVsOrigin: null })], watchGit: () => {} })
      .handle({ method: 'GET', path: '/api/hub/widgets/git', query: new URLSearchParams() });
    assert.deepStrictEqual((r?.json as { rows: unknown[] }).rows, []);
    assert.equal('total' in (r?.json as object), false);
  }));

  check(await testAsync('uncommitted work reads "N changed", running', async () => {
    assert.deepStrictEqual(subs(await gitRows([okRepo('a', { uncommitted: 3 })])), [['a', '3 changed', 'running']]);
  }));

  check(await testAsync('a trunk ahead of origin reads ↑N, running; behind reads ↓N, warn', async () => {
    assert.deepStrictEqual(subs(await gitRows([okRepo('a', { trunkVsOrigin: { ahead: 2, behind: 0 } })])), [['a', '↑2', 'running']]);
    assert.deepStrictEqual(subs(await gitRows([okRepo('a', { trunkVsOrigin: { ahead: 0, behind: 4 } })])), [['a', '↓4', 'warn']]);
  }));

  check(await testAsync('the current branch against its upstream counts both ways', async () => {
    assert.deepStrictEqual(subs(await gitRows([okRepo('a', onFeat('origin/feat/x', { ahead: 1, behind: 2 }))])), [['a', '↑1 · ↓2', 'warn']]);
  }));

  check(await testAsync('trunk and upstream counts add up; all parts join changed · ↑ · ↓', async () => {
    const r = okRepo('a', { uncommitted: 3, trunkVsOrigin: { ahead: 1, behind: 1 }, ...onFeat('origin/feat/x', { ahead: 2, behind: 0 }) });
    assert.deepStrictEqual(subs(await gitRows([r])), [['a', '3 changed · ↑3 · ↓1', 'warn']]);
  }));

  check(await testAsync('an upstream of origin/<trunk> and a gone upstream raise nothing', async () => {
    assert.deepStrictEqual(await gitRows([okRepo('a', onFeat('origin/main', { ahead: 5, behind: 3 })), okRepo('b', onFeat('origin/feat/x', null))]), []);
  }));

  check(await testAsync('an unreadable repo is an error row with a short reason', async () => {
    const rows = await gitRows([
      { dirName: 'm', name: 'm', path: '/m', state: 'missing' },
      { dirName: 'u', name: 'u', path: null, state: 'missing' },
      { dirName: 'n', name: 'n', path: '/n', state: 'not-git' },
      { dirName: 't', name: 't', path: '/t', state: 'error', message: 'git status timed out after 5s' },
      { dirName: 'g', name: 'g', path: '/g', state: 'error', message: 'git not found' },
    ]);
    assert.deepStrictEqual(subs(rows), [
      ['m', 'folder missing', 'error'], ['u', 'folder unknown', 'error'], ['n', 'not a git repo', 'error'], ['t', 'timed out', 'error'], ['g', 'git error', 'error'],
    ]);
  }));

  check(await testAsync('rows go pull, then commit/push, then unreadable, pin order within each', async () => {
    const rows = await gitRows([
      okRepo('push1', { uncommitted: 1 }),
      { dirName: 'bad', name: 'bad', path: null, state: 'missing' },
      okRepo('pull1', { trunkVsOrigin: { ahead: 0, behind: 1 } }),
      okRepo('clean'),
      okRepo('push2', { trunkVsOrigin: { ahead: 1, behind: 0 } }),
      okRepo('pull2', { uncommitted: 2, ...onFeat('origin/feat/x', { ahead: 0, behind: 1 }) }),
    ]);
    assert.deepStrictEqual(rows.map(x => x.title), ['pull1', 'pull2', 'push1', 'push2', 'bad']);
  }));

  check(await testAsync('a row is keyed by dirName, titled by name and opens /?view=git', async () => {
    const [row] = await gitRows([okRepo('lookout', { uncommitted: 1 })]);
    assert.deepStrictEqual([row.id, row.title, row.open], ['-p-lookout', 'lookout', '/?view=git']);
  }));

  check(await testAsync('each data read marks the Git view watched; the catalog does not', async () => {
    let n = 0;
    const hub = createDashboardHub(cfg(false), { sessions: () => [], git: async () => [], watchGit: () => { n++; } });
    await hub.handle({ method: 'GET', path: '/api/hub/widgets', query: new URLSearchParams() });
    assert.equal(n, 0);
    await hub.handle({ method: 'GET', path: '/api/hub/widgets/git', query: new URLSearchParams() });
    assert.equal(n, 1);
  }));

  console.log(`\nhub widgets: ${ok}/${total} passed`);
  return total - ok;
}
