# Atomic pair of a cross-chain swap: Lean 4 proof (C11)

- Subject: `444e3febd0cac3edd85ec7f8d9c3c93b87321ccd`, files `CrossJ.lean`, `check.sh`, `crossj.test.ts`.
- Tool: Lean 4.37.1 (`6be762c4573d467cf3159beda61a8e74cc269a36`, aarch64-apple-darwin), core library only, no Mathlib.
- Commands: `LEAN=/path/to/lean proofs/lean/check.sh`, and `bun run check:proof-program` for the link to the code.
- Lean accepts the file only if every proof is complete. `check.sh` also refuses a warning, `sorry` and any axiom
  other than Lean's own `propext`, `Classical.choice` and `Quot.sound`.

## What is proved

For one order, any amounts, any signing time and any number of steps in any order, within the model:

- `user_safe`: against any hub, once the Target deadline has passed there is one ratio `r` such that Source took from
  the user at most `fill X r` and Target gave the user at least `fill Y r`.
- `hub_safe`: against any user, Source pays the hub what the order owes it, and Target pays out no more than the one
  ratio the hub disclosed.
- `user_never_stuck`, `hub_never_stuck`: the response-time assumption never asks for a transaction the chain refuses.
- `honest_swap`: the rules allow a swap at every ratio, so the two safety theorems are not about an empty machine.

The amounts and times are unbounded integers. This is not a finite search. It is still a statement about the model, and
the model is tied to the code by hand, by the table in [the invariants](../../docs/consensus-invariants.md#the-atomic-pair)
and by `crossj.test.ts`, which compares only the deadlines, the ratio and the theorem names.

## What is assumed

| | Assumption | If it fails |
|---|---|---|
| A1 | A transaction that an honest party or its tower sends is on its chain within 24 hours | Any chain protocol with deadlines loses here. A halted chain is a separate open decision |
| A2 | The newest state that both sides signed settles a dispute, because the honest side answers in time | Covered by the dispute protocol, not here |
| A3 | Nobody forges a signature or inverts a hash | |
| A4 | An honest party runs the code: it signs a pair as one step that survives a crash, and never replays an older state | C10, not proved |

Not covered: more than one order per Account, collateral and credit limits, gas, the matching engine, and equality of the
TypeScript and Rust engines.

## Calibration

Each refused design is the same machine with one rule changed, and Lean checks a run that loses the whole amount.
`late_claim_loses` is a bug that shipped: the hub's claim once started 12 hours before the Source deadline.
`short_gap_loses` covers the gap of one hour that once lay between the two deadlines.
`late_open_loses` is a bug that shipped too, and the first version of this proof hid it: its clock made the user carry a
reveal of an order that the user had never seen. Now the hub may publish before it offers the pair.

| Changed rule | Run |
|---|---|
| The legs are signed one after the other | `sequential_legs_loses`, for all terms |
| Less than 24 hours between the deadlines | `short_gap_loses` |
| The user signs a pair after the Source deadline | `late_open_loses`, for all terms |
| The claim starts less than 24 hours before the Source deadline | `late_claim_loses` |
| A witness leaves the hub before both answers to the opening | `eager_reveal_loses` |
| Two ratios are disclosed on one ladder | `two_witnesses_loses` |

The hub is safe because of when it discloses and claims. The atomic pair is what protects the user.
