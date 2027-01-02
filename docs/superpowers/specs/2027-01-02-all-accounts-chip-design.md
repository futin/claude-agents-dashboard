# The header chip for All accounts

Approved 2027-01-02. Mockup: [all-accounts-chip-mockup.html](2027-01-02-all-accounts-chip-mockup.html), variant A. Replaces the *Header* row of D6 in
[the accounts design](2026-12-22-accounts-design.md).

## Why

With *All accounts* the chip drew the highest 5-hour window and the highest weekly window over all accounts. With one account at 6% / 99% and another at 16% / 32%
it read 16% / 99%: a pair no account has, which looks like nearly no room while the second account has plenty. The chip should say at a glance which account runs
out and whether another has room.

## Approaches

| Approach | Trade-off |
| - | - |
| **One meter per account, with the name (picked)** | Every number has an owner. An account's other limit is hidden until the list is open, and the chip grows with the number of accounts. |
| One meter per account, without the name | Narrower, but the chip no longer says that *All accounts* is the filter. |
| Both limits per account | Hides nothing, but repeats the list and does not fit the phone bar. |
| One account's pair: the one with most room, or the one new sessions run on | Constant width, but hides the account that is running out. |
| No meters | Nothing misleading, and nothing to see without opening the list. |

## Behaviour

- Each account shows its avatar and the limit with more of it used; the week on a tie, because it takes longer to reset.
- An account with no reading keeps its place with a dash and an empty bar. When no account has one, there are no meters and the avatars stand as before.
- The phone bar has room for two: from three accounts on it shows the fullest and the one with most room, then `+N` for the rest. An account nobody read is never
  the one with most room.
- The list's first row says *Chip shows each account's fuller limit*.

Not changed: the chip with one account picked, the readings, the server.
