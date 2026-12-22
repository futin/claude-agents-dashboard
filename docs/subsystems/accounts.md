# Accounts

Several Claude logins on one machine, each in its own config folder. The dashboard finds them, starts and continues sessions on any of them, and tells which
one a session belongs to.

## Login folders

`server/lib/account-folders.ts` finds them; nothing is typed in.

## Shared setup

`server/lib/account-links.ts` links a second folder's setup to `~/.claude`.

## Names, numbers and the default

`~/.claude/dashboard/accounts.json`, written by `server/lib/account-store.ts`.

## The launch log

`~/.claude/dashboard/account-launches.jsonl`, written by `server/lib/account-launches.ts`.

## Which account a session belongs to

`server/lib/account-of.ts`.

## Limits and recording

`server/lib/account-usage.ts`.

## Signing in

`server/lib/account-login.ts`.
