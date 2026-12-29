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

`core/account/consensus` executes every `AccountTx` through identical deterministic inputs `(draftReplica, tx, byLeft, frameTimestamp, frameJHeight, isValidation)` across all four lifecycle sites:

1. **Proposer validation** (draft clone): `byLeft = (leftEntity === proposerEntity)`
2. **Proposer commit** (live replica): `byLeft = pendingFrame.byLeft`. It may publish the candidate kept from
   site 1 instead of a second execution, after its `AccountStateRoot` is checked against the frame.
3. **Receiver validation** (draft clone): `byLeft = receivedFrame.byLeft`
4. **Receiver commit** (live replica): `byLeft = receivedFrame.byLeft`

Identical prior `AccountState` plus identical `(tx, byLeft, frameTimestamp, frameJHeight)` yields byte-identical `AccountStateRoot` on both Entities.

---

### One end per hashlock in a frame

An HTLC lock id equals its hashlock, and both sides of an Account can lock the same hashlock. So an end names its payment only together with the sender of the lock.

- One Account frame never ends a lock and then opens another with the same hashlock. The receiver refuses such a frame before replay (`HTLC_LOCK_REOPENED_IN_FRAME`), and the proposer leaves the new lock for its next frame.
- Each committed frame reports `ownLocksEnded`, the locks that this Entity sent and this frame ended. A committed end closes the outbound leg only for one of those; the end of a peer's lock closes only the inbound leg. Without such a commit, the outbound leg ends when our lock never became one (a refused proposal, or a freeze that drops it unsent) or at the finality of a dispute.
- The Paybook keeps a payment until both legs have ended, or until the forward has failed and our end for the payer is queued. That waiting end keeps the hashlock taken in the payer's Account.
- After a rollback the peer may still hold our signature on queued work. While `rollbackCount` is above zero, a freeze ends only work that the Account did not hold before the current Entity frame.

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
- A registry slot `ladderHash` keeps the highest ratio proven and the second it last rose. A Source Pull ignores a slot that rose later than one day after the Source dispute started. Runtime merges a foreign registration into its route by maximum: it can raise the recorded ratio, never lower it, and never halt the Runtime.
- Carrying the Source witness to Target is not a transition: no Entity frame, batch or WAL record depends on it. Any valid witness is carried, regardless of whether its ratio runs ahead of the last informational fill message. Both Jurisdictions then settle the same ratio $\rho$ ([windows](hashladder-registry-spec.md#2-an-order-has-no-term-a-dispute-has-windows)).
- An order and its Pulls name no time. Only a dispute runs a clock. A cross-chain swap needs its user online: no watchtower starts its dispute or carries its reveal, because a tower that may start a dispute can agree with the hub and start it with an old state.

### The atomic pair

Off chain the two legs of a swap commit together or not at all. [CrossJ.lean](../proofs/lean/CrossJ.lean) proves for one order that this protects an honest user against any hub (`user_safe`) and an honest hub against any user (`hub_safe`), given that both are online, that a transaction lands within 24 hours and that an honest party answers a dispute with its newest signed state. Each rule below is needed: the theorem in the last column is a run that loses the whole amount without it.

| Rule | Code | Test | Without it |
|---|---|---|---|
| The user signs both legs or neither, at the opening and at the close | `applyAtomicEntityInputPair`, Rust `cross_j_pairs.rs` | `cross-jurisdiction-swap-part-1`, `cross-j-overlapping-openings`, `cross-j-opening-once` | `sequential_legs_loses` |
| The hub discloses a witness only after both answers to the opening | `queueBookAdmissionOnCommittedPull` | `audit-failfast-regressions-part-1` | `eager_reveal_loses` |
| The hub discloses one ratio per ladder | `clear.ts`, `materializeCrossJurisdictionClear` | `hash-ladder-single-shot` | `two_witnesses_loses` |
| The hub has a full day after the Source dispute starts to reveal | `ClauseEvaluator._pullWindowEnd`, `crossJPullWindowEnd` | `ClauseEvaluator.test`, `hash-ladder-reveal-queue` | `short_source_window_loses` |
| Target waits three days: a day to start Source, a day for the hub, a day to copy the ratio | `ClauseEvaluator._pullWindowEnd`, `crossJCarryAfter` | `ClauseEvaluator.test`, `cross-jurisdiction-reveal-carrier` | `short_target_window_loses` |

The clock never ends an order (`order_never_expires`), and a silent hub holds nobody (`user_can_leave`). An opening is refused one day after its signed creation time (`isCrossJOpeningLate`, Rust `is_opening_late`). That keeps an old price from being opened, and no theorem needs it.

Anyone may publish a witness: a lower ratio changes nothing (`lower_reveal_is_harmless`), and one witness never yields a higher one (`one_witness_never_rises`).

---

## 6. Board-activation frame isolation

An Entity consensus frame never combines a counterparty board-activation observation with an Account transition row for that same counterparty. Isolating board-authority updates into a preceding committed frame ensures every bilateral Hanko verification inside a frame evaluates against one unambiguous board epoch.

The board of an Entity changes only by its own `BoardActivated` events. The frame that finalizes the activation holds exactly that J range, takes the board from the event bytes, whose hash must equal the new board hash, and is certified by the new board. Everything else waits in the mempool for the next frame. The consensus mode and the jurisdiction stay. If the Runtime cannot represent the activated board, this Entity stops producing frames until a later activation; the Runtime and its other Entities continue.

A seat that voted to commit a frame signs for no other board at that height. The vote ends one day after its board was replaced, checked with each page that the watcher records: the other old seats may be gone or hostile, and the new board may need this seat. One day is the time every honest seat has to send a frame that did commit.

### No seat signs two frames at one height

A seat [is held](../core/entity/consensus/authority/member-sync.ts) when its replica may not know every certified frame or every vote of its own. It takes frames and the full state, and signs nothing. A device that may have forgotten its votes may also have forgotten which command numbers it has used, and a command with a used number does nothing. So what a person asks for on it meanwhile waits in its queue without a signature, and the seat signs it when the hold ends.

1. A hold starts after an invitation or a restored backup, when the watcher shows another board and when a frame above the own height is proven. A seat that was alone on its board asks too: its wallet may come from a backup that is older than the new board. A seat that loses its place while its vote to commit is open is not held by that change: it can only finish that frame, and the new board may need a member that is locked to it.
2. Only a proof raises the height that a held seat needs, and nothing lowers it. A board with several seats proves a frame by its commit certificate, a one-seat board by its signature of the frame hash. The board must be one that the own watcher shows. A frame that is proven holds the seat also when the full state that came with it is refused.
3. Only answers to the present series of questions count. A restore, a new board and an invitation start a new series. The votes that a seat lost reach it before the answer that releases it.
4. The hold ends when the seat has the highest proven frame and every other seat has answered, or after six questions in a row, ten seconds apart, when those that answered can sign with it. Silence is counted in questions and not in time: a closed wallet, a shut catch-up fence and a sleeping device ask nothing, so their time counts nothing. Only the seat's own wake ends a hold by silence, never an answer or a connection of a member.
5. The first frame of a new board needs more, because the replaced board may have certified frames that no new member knows. One of two conditions is enough. Either so many seats of every replaced board promised to sign nothing more for it that none of its quorums can do without them, and none of them has a higher frame or an open vote to commit; a seat that stays on the board counts itself. Or one day has passed since the last activation, and six questions asked after that day brought no higher frame. Counterexample for silence alone: two observers have frame 1000, the old board is at 1400 and offline. Both are elected, answer each other "1000" and sign a second frame 1001.

Silence and unproven claims therefore cost one minute of a running Runtime, and one day after a change of the board. A proven frame whose only holder keeps the full state holds the seat until somebody hands it over.

One limit is accepted. When no device of the old board answers for one day, the new board goes on from the newest state that it has. A frame that only those devices knew is lost. No rule removes this without giving the outgoing board a veto, and shareholders replace a board exactly when it must have none. The loss is bounded: the old board signed those payments itself, a peer can prove them in a dispute for seven days, and the new board learns the result from the chain.

Some smaller limits follow. Until the first frame of the new board, a quorum of the outgoing board still decides what the state is, so it can also hold the new seats with a frame whose full state it keeps. It had the whole company during the one-day delay anyway. And the order to ask after the import of a recording is not stored before the first new frame: a Runtime that stops between the two loses it.

A seat that the board replaced and that comes back from a backup while it holds an open vote to commit counts as an absent seat, for one day at most. It stays held and does not help to finish that frame, because the backup may be older than a later vote of its own.

A device that is awake but has no network counts its questions although nobody could hear them. Its wallet has just read the chain, so its network worked seconds before.

A new board that shares no member with the old one cannot start while the whole old board is away and the unfinalized chain history of the company is larger than one frame may carry (10 MiB, tens of thousands of events): the first part belongs to the old board.

A board of people whose devices have no state cannot start either, until a device that has it serves them.

### Observers

The board names up to 16 [observers](../core/entity/consensus/authority/board-seats.ts) with `setObservers`, which replaces the whole list. An observer gets every certified frame and the full state, asks for what it missed and answers like a seat. It signs nothing, no quorum counts it and no hold waits for it. The full state goes only to a seat of the board that the chain names, or to an observer of the giver's last certified frame. Any device that has it may hand it over, also one of a replaced board: after an election of strangers nobody else has it. For this, a board of several seats, and one seat with observers, also signs with every frame the parts of the Accounts that the state root leaves out. A seat alone signs them only when it hands the state over.

A future director starts as an observer, so on the day of the election the device already has the full state and no old device has to help. The contract knows no observers and elects anybody.

An observer reads everything that the Entity has. Taking it off the list stops new frames and takes nothing back, and nothing tells its device that it was taken off.

Devices of one Entity exchange frames only in the TypeScript engine. The Rust engine has the same list in the state and serves no observer.

---

## 7. Zero automatic unsecured hub credit (`CREDIT_REQUEST_CAP_USD = 0n`)

An `openAccount` transition includes `creditAmount` (including `0n`) so counterparty Account notification fires deterministically, but canonical hub consensus grants **zero** automatic unsecured credit on `credit_request` (`CREDIT_REQUEST_CAP_USD = 0n` in `core/account/config/defaults.ts`). Unsecured credit lines require explicit `set_credit_limit` governance or an authenticated off-chain credit-policy service.
