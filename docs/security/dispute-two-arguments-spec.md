# Bilateral dispute argument commitments

Status: canonical on-chain and Runtime dispute protocol (`Court.sol`, `Depository.sol`, `core/protocol/dispute/`).

---

## 1. Problem and dual-blob commitment

A co-signed `ProofBody` commits deterministic Clause bytecode and parameters (`ClauseEvaluator.sol`), while dynamic execution witnesses (2D `SwapFill(give, want)` tuples) may become known only after that `ProofBody` is signed. Positional dynamic arguments must remain strictly bound to the exact `ProofBody` finalized; reconstructing arguments from newer live `AccountState` can shift Clause indices and apply valid witnesses to the wrong signed program.

At `startDispute`, `InitialDisputeProof` therefore commits the full `initialProofbody` (checking structural bounds and `ProofBody <= 176 KiB` byte ceilings on-chain, while Runtime `dispute-gas-budget.ts` enforces the 5,000,000-gas worst-case evaluation bound pre-sign) plus **two** starter-owned argument blobs:

1. `starterInitialArguments`: dynamic arguments bound to `initialProofbody` (`proofbodyHash`).
2. `starterCounterArguments`: dynamic arguments bound to at most **one** different, newer `ProofBody` already co-signed by the starter, named by its hash in `starterCounterProofbodyHash` (zero when there is none).

Every argument commitment hashes `(argumentsBytes, startedByLeft, disputeStartTimestamp)`, preventing role reflection or cross-dispute replay.

---

## 2. Stored dispute state and finalization selection (`Court.sol`)

`AccountInfo` and `disputeHash` commit:

- `nonce` (initial dispute nonce; every settlement signed at $\le \text{nonce}$ is permanently invalidated), `disputeStartedByLeft`, and `disputeInitialProposerIsLeft`;
- Unix-second `disputeStartTimestamp` ($S$), `leftResponseSeconds` ($W_L$), `rightResponseSeconds` ($W_R$), and `disputeTimeout` ($T = S + W_L + W_R$);
- `disputeInitialProofbodyHash`, both starter argument commitments, `starterCounterProofbodyHash`, and any pre-locked counter-dispute tuple `(disputeCounterNonce, disputeCounterProofbodyHash, disputeCounterProposerIsLeft)`.

At finalization (`FinalDisputeProof`), `Court.sol` selects starter arguments deterministically:

- Finalizing `initialProofbody`, under the initial nonce or under any newer proof of the same body, verifies `starterArguments` against `starterInitialArgumentsCommitment`.
- Finalizing the body named by `starterCounterProofbodyHash`, under any signed nonce, verifies `starterArguments` against `starterCounterArgumentsCommitment`.
- Finalizing any other body with a valid winning counter-proof (`finalNonce > nonce`, or equal-nonce `LEFT` overriding `RIGHT`) succeeds with empty starter-side arguments (`""`), preventing both stale-state vetoes and cross-program argument mispairing.
- Malformed dynamic argument wrappers soft-decode to empty witnesses inside `ClauseEvaluator.sol`, whereas missing code, OOG, or reverting Clause batches revert finalization and leave the active dispute intact.
- Payment secrets and cross-Jurisdiction `Pull` witnesses never travel in `starterArguments` or `otherArguments`; `ClauseEvaluator.applyPayment` and `applyPull` read the Depository reveal registries directly.

---

## 3. Response-window bounds and four-regime finalization floor

All Jurisdiction clocks are Unix seconds; Runtime schedules in milliseconds and floors to seconds at the contract boundary.

- **Contract ABI ceiling vs. Runtime admission:** Raw `Court.sol` accepts $0 \le W_L + W_R \le 365\text{ days}$ (`uint64` overflow checked). Canonical Runtime Account admission configures strictly positive response windows (`W_hub = 3,600 s`, `W_user = 86,400 s`): the Unilateral Exit Theorem requires $W_{\text{own}} \ge 1\text{ s}$ (and $W_{\text{own}} > W_{\text{lastResort}}$ for Watchtower delegation).
- **Four-regime `minFinalizeTime` (`Court.sol:710-802` & `ClauseEvaluator.sol:416-420`):** Let $D = \max_k D_k$ be `_proofBodyMaxRevealDeadline(finalProofbody)`, the last deadline of a `Payment` or `Pull` ($D = 0$ when the proof holds neither and is *reveal-free*):

| Finalizing party & proof | Reveal-free ($D = 0$) | With a `Payment` or `Pull` ($D > 0$) | Rationale |
|---|---|---|---|
| **Non-starter** on reveal-free / initial proof (no pre-locked counter-proof) | $S$ | $\max(T, D) + 1$ | At $\ge S$, non-starter may accept starter's initial proof or pass a higher-nonce reveal-free `FinalDisputeProof` directly; if $D > 0$, `applyPull` waits past $\max(T, D)$ and `applyPayment` refuses an unrevealed `Payment` until $D$ has passed. |
| **Non-starter** finalizing a registered counter-proof (`< T`) | $T = S + W_L + W_R$ | $\max(T, D) + 1$ | Counter-proof must be locked via `processCounterDisputes` before $T$ to prevent miner-ordering races at $T$. |
| **Starter** finalizing own initial proof (no counter-proof) | $T = S + W_L + W_R$ | $\max(T, D) + 1 + W_{\text{nonStarter}}$ | `_starterMinFinalizeTime` grants the non-starter an exclusive response window after $\max(T, D) + 1$. |
| **Starter** finalizing a registered counter-proof (`< T`) | $T + W_{\text{nonStarter}}$ | $\max(T, D) + 1 + W_{\text{nonStarter}}$ | `Court._starterMinFinalizeTime(..., true)` (`Court.sol:799`) adds $W_{\text{nonStarter}}$ so the non-starter can supply `otherArguments`. |

---

## 4. Runtime snapshot and verification gates

Runtime constructs dispute arguments exclusively from immutable snapshots indexed by `proofbodyHash`—never from live `AccountState`—and fails closed on missing or ambiguous snapshots. Verification covers contract/Runtime `disputeHash` byte parity, starter/non-starter finalization asymmetry, `_starterMinFinalizeTime` post-`Pull` response windows, and `HashLadderRegistry` absolute deadline ($D$ vs. $D + 1$) settlement vectors.
