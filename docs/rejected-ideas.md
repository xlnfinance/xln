# Rejected ideas

Owner decisions. Do not propose these again; argue only with new evidence that changes the premise.

| Idea | Why it is rejected |
|---|---|
| Hub proof-of-solvency / proof-of-reserves | Cannot prove a withdrawal guarantee. Users rely on collateral in their own Account; the shared hub reserve is visible only as hope. |
| Batching or socializing mass exits so every user can dispute | Unilateral dispute already protects any secured claim exceeding the dispute fee (`claim - fee > 0`; only at `claim <= fee` is net recovery zero, while `~100x` fee is a `<1%`-drag rebalance ratio heuristic, not the protection floor). Lowering safety to socialize tiny exits drives security to zero; at or below the fee, an Account works on credit like a bank deposit. |
| "Only the rich are protected" framing | Wrong. Any secured balance above the dispute fee nets `> 0` on unilateral exit, and routine rebalancing becomes `<1%` drag around `~100x` fee; cheaper jurisdictions push both down by orders of magnitude. |
| Compliance as a delta transformer | Delta transformers are delta-change logic only. Compliance is a hub (bank) policy, copied from banking like credit and regulation. |
| Multilateral netting as a new feature | Already built into routing and rebalancing. |
| Framing xln as a better Lightning, Raiden or L2 | xln is a breakthrough in banking. Collateral-only channels are the degenerate credit = 0 case; rollups have a hard TPS cap and unproven data-availability trust. |
| Cutting launch scope (Pay, same-J Swap, Cross-J, Lending on EVM and native TRON) | The wide scope is deliberate: it buys generality forever. |
| Deleting the Svelte frontend | Its code stays: the site, the observer and the files the React wallet shares. Only `/ui/` is served as a wallet. |
| Assignable jurisdiction debts / distressed-claim market | Rejected by owner. |
| Selling provable payment authorization to corporate treasuries as the angle | Rejected by owner. |
| T+0 DvP for tokenized securities as a product direction | Rejected by owner. |
| Live dashboards of hub reserves or "exposure" as a selling point | Same premise as proof-of-solvency. |
| Restricting retired-board 7-day grace on virgin accounts, response windows, or shortfall recourse | Off-chain accounts are lazy (0 on-chain history/collateral) and proofs carry no wall-clock timestamp; signing an off-chain obligation is equivalent to obligating the Entity's Depository reserve, so 7-day non-repudiation grace inherently carries 7-day reserve-obligation power. |
| Protocol or contract rule that a board threshold must exceed half of total power | The threshold is the Entity owner's choice; a 1-of-4 board is allowed. A wallet may warn. |
| Deleting an outbox payload once its delivery is acknowledged | It loses the outbox at the heights before the acknowledgement. Every committed height stays recoverable; a body is stored once and removed only with the history that references it. |
| Locking the two legs of a Cross-J swap one after the other instead of as an atomic pair | It saves about 2,000 lines and loses either way. If the user may release Target early, the hub can still use the Source signature it kept, and the user loses the whole amount: `sequential_legs_loses` in [the Lean proof](../proofs/lean/CrossJ.lean). If the user may not, every cancelled order holds its Target capacity until a dispute ends, and a market maker that replaces its quotes runs out at once. Both locks or neither stays. |
| A time limit on a Cross-J order: an expiry, a term the user picks, a deadline inside the Pull, or a clock that anyone may start | It protects nobody and costs code. The one way to remove an order: the user asks the hub, the hub commands the orderbook and closes both Pulls; if the hub is silent, the user disputes. A limit cannot free a Pull the peer signed, and a hub that ignores a cancel would ignore a clock too. A deadline inside the Pull was built and removed: it is an expiry under another name, because trading has to stop before it and every filled order has to go to the chain. Only a dispute runs a clock: `order_never_expires`, `user_can_leave`. |
| Closing a partly filled Cross-J order by itself | It is an order like any other. The hub holds an option on it, as on every resting order. |
| A watchtower for Cross-J swaps, to start a dispute or to carry a reveal | A tower that may start a dispute can agree with the hub, start it with an old state and give the user's money away. A tower that only carries reveals cannot help a user who did not start the Source dispute. A cross-chain swap needs its user online, and both wallets say so. |
| A watchtower that starts a dispute for an offline user, also when the counterparty's old board signature is about to expire | Whoever starts a dispute chooses its state, so the tower could agree with the counterparty and take the user's money. The user must be online at least a day before the seven days of the old signature end. No wallet ever used this right. |
| Removing Trusted delivery, or a refund to the payer when the trusted hub cannot forward | It exists so that payments to an offline receiver work. The payer's leg is final at once, the hub holds the money on purpose and passes it on when the receiver opens the wallet. |
| Eliminating the ~2% cross-jurisdiction option-value griefing cap with complex mechanisms | Traditional exchanges and HFT venues carry 100% custody risk. A ~2% margin option is tolerable; revisit only if a simple, few-line construction solves it cleanly. |
| PTLC / adaptor signatures on current EVM | Current EVM lacks native secp256k1 point-addition and Schnorr precompiles. Documented in `ClauseEvaluator.sol` as a future L1-upgrade idea only. |
| Linear streaming clauses | Hard to cancel cleanly on chain; unbounded off-chain hash-lock micro-pushes already cover continuous streaming reliably. |
| Route blinding / dark-net receiver anonymity | XLN targets banking-grade compliance and auditability (where regulators can inspect endpoints), not dark-net obscurity. |
| Dispute spam penalties at `nonceDiff == 1` | When a peer is ahead by 1, it is impossible to prove fault on chain (an acknowledgment may simply have been lost in transit). Drop punitive penalties. |
| Enabling Foundation recovery override by default | Foundation recovery is strictly opt-in at entity birth (`>= 60 days`). Default is `0` (permanently sovereign and sealed forever; once `0`, it can never be re-enabled). |
| Featuring rollup L2s (Arbitrum, Optimism, Base, etc.) in XLN demos or jurisdiction spectrums | Never solves data availability and caps around ~100 TPS; keep rollups isolated to the Rollups/Sharding/Channels comparison doc only. |
| On-chain watchtower rewards or forced annual watchtower lock-in | Watchtower billing stays off-chain as a monthly subscription with a 1-month grace period so offline users stay protected without committing a full year up front. |
