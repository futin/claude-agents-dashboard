# Accounts in the Lookout tiles — design

Status: approach picked by the user on 2026-12-23, reviewed once. Size: a small change, one PR in this repo. Builds on
[several Claude accounts](2026-12-22-accounts-design.md) and [the hub widgets](2026-10-08-lookout-widgets-producer-design.md).

## Why

The user has two Claude accounts and watches the dashboard from Lookout, the phone hub. Its usage tile reports the default account only, so the second
account's limits cannot be seen there, and changing the default changes what the tile shows without a word. Its sessions tile mixes both accounts' sessions and
does not say which is which.

## Goals

1. A usage tile can show the limits of one chosen account, so two tiles show two accounts side by side.
2. A sessions tile can show one chosen account's sessions, and an unfiltered one says which account each row is on.
3. Tiles that are already placed keep working without being touched.

**Not in this change:** a tile that starts, continues or moves a session, or changes the default account; a combined tile for all accounts; a choice on the
`git` tile, which has nothing to do with accounts; any change to Lookout or to the `lookout-widgets` contract.

**This fails if** a tile set to one account ever shows another account's numbers or sessions.

## Approaches

| Way | Trade-off | |
| - | - | - |
| **An optional account choice on the widgets** | One tile per account, placed and titled by hand. Lookout's Tile settings already draws such a choice. | **Picked** |
| One usage tile with every account's bars | Nothing to set, but four bars in the half-width tiles the user has. Lookout keeps thresholds by bar label, so renaming an account would lose them. | No |
| Lookout reads `/api/accounts` | Free choice of layout, but it puts one app's own API into a hub that is generic on purpose. | No |

## Design

### The choice

`usage` and `sessions` each declare one param: id `account`, label "Account", type `choice`, optional, its options loaded on request. The options are the accounts
`machineAccounts()` lists, in number order: `value` the `accountUuid`, `label` the name.

- The value is the uuid, not the name, so renaming an account does not break a tile.
- The options are loaded, not static, because the catalog is built once when the server starts. An account added or renamed later is offered without a restart.
- For the same reason the choice is always declared. On a machine with one account Tile settings offers that one account, and leaving it empty is right.
  With no known account it offers nothing.
- An account with no login on this machine is offered too: its sessions can be listed, and a usage tile for it answers `usage signed-out`.
- The package does not check a value against loaded options, so each widget checks it itself (below). The reason is for whoever reads the route: a
  tile that never had data says "Claude Agents Dashboard answered 500".

### `usage`

| `account` | Served |
| - | - |
| empty | the default account's limits, exactly as today |
| a listed account | that account's limits (`accountUsage`), through the same mapping and the same errors: a signed-out one is 500 `usage signed-out` |
| anything else | 500 `unknown account` |

Bar labels stay "5-hour" and "Weekly" for every account, so thresholds set on a tile survive a change of account.

### `sessions`

| `account` | Rows |
| - | - |
| empty | every account's, as today |
| a listed account | that account's only, filtered by `scanSnapshot(config, { account })` before the row limit, as `/api/sessions?account=` does |
| anything else | 500 `unknown account` |

**The check has to come before the scan.** `scanSnapshot` ignores an account this machine does not list and returns every session. That suits the board, whose
pick may come from another machine, but here it would show other accounts' sessions under one account's title. The scan reads the account list again, so an
account that leaves the list between the two still slips through; that takes an accounts file breaking within the same request, and is accepted.

The scan's filter is the only one. On a machine with one account its rows carry no `accountUuid`, so filtering them a second time here would empty the tile.

With no account chosen, a row that carries `accountUuid` starts its subtitle with the account's name: `Timify Main · main · opus · ctx 42%`. It comes first
because Lookout cuts a long subtitle at its end. A null or unlisted `accountUuid` reads "Unknown account", the board's words for it. A row without the field, which is
every row on a machine that knows one account, stays as it is today. With an account chosen the name is left out, since the whole tile is that account.

### What the user does afterwards

In Lookout, set *Account* on a usage tile and title it, then place a second one for the other account. Each machine's dashboard offers its own accounts, and only
once it runs this version.

## Checks that must exist

- With no `account`, `usage` answers as before the change, also when several accounts exist.
- `usage` with account B serves B's numbers while A is the default; B signed out is 500 `usage signed-out`, never A's numbers.
- An unknown account is 500 `unknown account` on both widgets, and the session scan is not run for it.
- `sessions` with account B passes B to the scan, and its rows carry no account name.
- Unfiltered rows: a known account's name first; "Unknown account" for null and for an unlisted uuid; a row without the field unchanged.
- The options route returns uuid and name in number order, for both widgets, and shows an account added after the handler was created.
- `checkWidgets` finds nothing wrong, without a param and with one.
- With `SHOW_USAGE` off, `usage` is still absent and `sessions` still offers the choice.
- By hand: two usage tiles in Lookout, one per account, show the numbers the dashboard's header list shows.

## Left to the builder

How the getters in `HubSources` take the account, as long as tests can still inject every source. Docs to bring up to date in the same PR:
`docs/subsystems/hub-widgets.md`, and the sentence in `docs/subsystems/accounts.md` that says the hub reports the default account. The
comment on `defaultUsage` in `server/lib/account-usage.ts` says it too.

The usage pages per account (branch `claude/accounts-usage-5c6d55`) are open at the same time and touch `server/lib/account-usage.ts` and `accounts.md`, not
`hub-widgets.ts`. Whichever merges second takes in the other.
