# Atomic pair of a cross-chain swap: Lean 4 proof (C11)

- Subject: the commit that contains this file, files `CrossJ.lean`, `check.sh`, `crossj.test.ts`.
- Tool: Lean 4.37.1 (`6be762c4573d467cf3159beda61a8e74cc269a36`, aarch64-apple-darwin), core library only, no Mathlib.
- Commands: `LEAN=/path/to/lean proofs/lean/check.sh`, and `bun run check:proof-program` for the link to the code.
- Lean accepts the file only if every proof is complete. `check.sh` also refuses a warning, `sorry` and any axiom
  other than Lean's own `propext`, `Classical.choice` and `Quot.sound`.

## What is proved

For one order, any amounts, any age of the order and any number of steps in any order, within the model:

- `user_safe`: against any hub, once both Accounts are closed there is one ratio `r` such that Source took from
  the user at most `fill X r` and Target gave the user at least `fill Y r`.
- `hub_safe`: against any user, Source pays the hub what the order owes it, and Target pays out no more than the one
  ratio the hub disclosed.
- `order_never_expires`: after any time the order still closes at any ratio and pays both sides exactly. So the rules
  allow a swap, and the two safety theorems are not about an empty machine.
- `user_can_leave`: against a silent hub the user leaves at any time and pays nothing.
- `xln_sound`: one day and three days are windows the theorems accept.

The amounts and times are unbounded integers. This is not a finite search. It is still a statement about the model, and
the model is tied to the code by hand, by the table in [the invariants](../../docs/consensus-invariants.md#the-atomic-pair)
and by `crossj.test.ts`, which compares only the windows, the ratio and the theorem names.

## What is assumed

| | Assumption | If it fails |
|---|---|---|
| A1 | Both parties are online, and a transaction that an honest one sends is on its chain within 24 hours. The model has one clock, so a difference between the clocks of the two chains and the wallet counts as a part of these hours | An offline user can lose the filled part. No tower stands in, because one that may start a dispute can agree with the hub. A halted chain is a separate open decision |
| A2 | The newest state that both sides signed settles a dispute, because the honest side answers in time | Covered by the dispute protocol, not here |
| A3 | Nobody forges a signature or inverts a hash | |
| A4 | An honest party runs the code: it signs a pair as one step that survives a crash, and never replays an older state | C10, not proved |

Not covered: more than one order per Account, collateral and credit limits, gas, the matching engine, and equality of the
TypeScript and Rust engines.

## Calibration

Each refused design is the same machine with one rule changed, and Lean checks a run that loses the whole amount.
A Pull once carried its own deadline. The theorems about that design are gone with it.

| Changed rule | Run |
|---|---|
| The legs are signed one after the other | `sequential_legs_loses`, for all terms |
| Target waits less than three days | `short_target_window_loses` |
| The hub has less than a day to reveal on Source | `short_source_window_loses` |
| A witness leaves the hub before both answers to the opening | `eager_reveal_loses` |
| Two ratios are disclosed on one ladder | `two_witnesses_loses` |

The hub is safe because of when it discloses. The atomic pair is what protects the user.
