# Bilateral consensus invariants

Normative determinism and safety invariants governing `Account`, `Entity`, and `Runtime` state transitions.

---

## 1. Asset admission versus unsolicited on-chain custody

`AccountSettled` authenticates on-chain collateral for an Account pair and may update an already admitted `Delta` row (including initial funding from zero), but it **never creates a new `Delta` row**. Because any third party can transfer collateral on-chain without bilateral consent, admitting arbitrary token rows from J-events would allow a griefing donor to inflate `ProofBody.deltas` past the 5,000,000-gas dispute ceiling ($n \le 10$ tokens when Clause-free $K = 0$; $n \le 9$ at $K = 1, N_{\text{cond}} = 1$, decreasing with additional Clause groups; see [clauses-and-books.md §2](core/clauses-and-books.md#2-sequential-group-allowances-and-dispute-gas-budget)).

Only bilateral `AccountTx` transitions admit token rows (including settlement workspace creation reserving its token slots before signatures are produced). Admitted rows persist across workspace clears and dispute finality so higher-nonce pre-signed settlements remain executable; unsolicited on-chain donations remain outside the bilateral `ProofBody`.

---

## 2. Frame-level canonical perspective (`byLeft`)

Every `AccountTx` handler derives participant roles exclusively from the frame-committed boolean `byLeft` (`leftEntity < rightEntity` lexicographically), **never** from local replica perspective (`isOurFrame` or persisted `proofHeader.fromEntity`):

- `set_credit_limit`: sets `rightCreditLimit` when `byLeft == true` (Left extending credit to Right), and `leftCreditLimit` when `byLeft == false`.
- `direct_payment` / fee transfers: `byLeft == true` decreases `offdelta`; `byLeft == false` increases `offdelta`.
- `htlc_lock`, `swap_offer`, `swap_cancel`, `swap_resolve`, `request_collateral`, `j_event_claim`: bind proposer/caller identity strictly to `byLeft`.

Local viewer perspective (`iAmLeft = leftEntity === ourEntityId`) is permitted only for non-committed display labels and `deriveDelta(delta, iAmLeft)` capacity projections.

---

## 3. Four-site Account transition symmetry

`account-consensus.ts` executes every `AccountTx` through identical deterministic inputs `(draftReplica, tx, byLeft, frameTimestamp, frameHeight, isValidation)` across all four lifecycle sites:

1. **Proposer validation** (draft clone): `byLeft = (leftEntity === proposerEntity)`
2. **Proposer commit** (live replica): `byLeft = pendingFrame.byLeft`
3. **Receiver validation** (draft clone): `byLeft = receivedFrame.byLeft`
4. **Receiver commit** (live replica): `byLeft = receivedFrame.byLeft`

Identical prior `AccountState` plus identical `(tx, byLeft, frameTimestamp, frameHeight)` yields byte-identical `AccountStateRoot` on both Entities.

---

## 4. Signed delta and credit orientation

For each admitted token row, total net position is $\Delta = \text{ondelta} + \text{offdelta}$:

- $\Delta > 0$: Right owes Left (backed up to $C$ by locked collateral; $\max(0, \Delta - C)$ is Right's unsecured debt to Left, bounded on new transitions by `rightCreditLimit`).
- $\Delta < 0$: Left owes Right (entirely unsecured debt $-\Delta$, bounded on new transitions by `leftCreditLimit`).
- Lowering a credit limit is strictly prospective: it blocks new transitions that increase unsecured exposure past the new ceiling without erasing or invalidating already co-signed debt.

---

## 5. Single settlement authority for cross-Jurisdiction `HashLadder`

`HashLadderRegistry` is the **sole** on-chain settlement authority for cross-Jurisdiction `Pull` Clauses on both Source and Target Jurisdictions:

- No Hanko-signed fill receipts exist. Off-chain fill notifications (`crossJurisdictionFillNotice`) are hub-internal informational progress and never gate a cooperative close or a dispute.
- The Source Hub discloses one ratio per ladder, because two could be mixed into a higher one. It does so in exactly two places: (a) bilateral cooperative `cross_pull_close` (releasing unused Source hold and crediting exact matched quote price improvement), or (b) on-chain `HashLadderRegistry` publication in `processBatch` on Source. Anyone may then copy that witness into the Target registry (`Depository.registerHashLadderReveal`).
- A registry slot `(ladderHash, deadline)` keeps the highest ratio proven by its deadline. Runtime merges a foreign registration into its route by maximum: it can raise the recorded ratio, never lower it, and never halt the Runtime.
- Carrying the Source witness to Target is not a transition: no Entity frame, batch or WAL record depends on it. Any valid witness is carried, regardless of whether its ratio runs ahead of the last informational fill message; when **both** the Source reveal ($\le D_{\text{source}}$) and a Target port by anyone ($\le D_{\text{target}}$) confirm on-chain in time, both Jurisdictions settle identical ratio $\rho$.

---

## 6. Board-activation frame isolation

An Entity consensus frame never combines a counterparty board-activation observation with an Account transition row for that same counterparty. Isolating board-authority updates into a preceding committed frame ensures every bilateral Hanko verification inside a frame evaluates against one unambiguous board epoch.

---

## 7. Zero automatic unsecured hub credit (`CREDIT_REQUEST_CAP_USD = 0n`)

An `openAccount` transition includes `creditAmount` (including `0n`) so counterparty Account notification fires deterministically, but canonical hub consensus grants **zero** automatic unsecured credit on `credit_request` (`CREDIT_REQUEST_CAP_USD = 0n` in `core/account/config/defaults.ts`). Unsecured credit lines require explicit `set_credit_limit` governance or an authenticated off-chain credit-policy service.
