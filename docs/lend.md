# Lendbook: savings, credit facilities, and TermLoan Clauses

`Lendbook` (`core/books/lend/`) implements common-pool bank savings and facility-backed term loans over bilateral Reserve–Credit Accounts across the canonical TypeScript engine, both wallet shells (React `/ui/` and Svelte `/app`), and EVM and native TRON Jurisdictions. Every position executes through the standard bilateral Account transition and unilateral `ClauseEvaluator.sol` dispute path—never a separate balance engine, saver-to-borrower matcher, or oracle-liquidation pool.

---

## 1. Balance-sheet separation and authority boundaries

A lending hub acts as debtor on `LendingSavings` liabilities and creditor on `LendingLoan` receivables (`core/types/finance/lending.ts`):

```mermaid
flowchart LR
  S1["Saver A Account<br/>Independent savings covenant"] -->|"Principal transfer"| B["Bank Entity (Lendbook)<br/>Common-pool terms · facilities · servicing"]
  S2["Saver B Account<br/>Independent savings covenant"] -->|"Principal transfer"| B
  B -->|"Facility-gated disburse"| L1["Borrower C Account<br/>Independent loan covenant"]
```

1. **No saver-to-borrower pairing:** Funding enters the bank's common pool per `(chainId, depositoryAddress, tokenId)`. A loan never references a saver position; a borrower delinquency or default never alters a saver's signed principal-plus-interest claim against the bank. Conversely, portfolio principal totals are contractual claims, not spendable cash: every withdrawal or disbursement still requires real bilateral `outCapacity` on the target Account.
2. **Zero automatic consensus credit (`CREDIT_REQUEST_CAP_USD = 0n`):** Canonical hub consensus grants `0n` automatic unsecured credit in response to an unauthenticated `credit_request` (`core/account/config/defaults.ts`; `undefined` for non-catalog tokens), preventing sybil credit drains. Credit limits require explicit `set_credit_limit` governance or an authenticated off-chain credit policy, while loan draws additionally require a named, unexpired `LendingFacility`.
   A request that needs a person waits in the bank's committed state (`lending.requests`, newest per borrower, token and term). The bank sees it on its Lending screen and answers with `extendCredit`, `lendingApprove` or `lendingRefuse` with a reason. The newest answer stands: a grant that covers a refused request turns it into `approved`. The borrower reads the answer from `GET /api/lending/state`, like the bank's terms. A refusal that follows from the terms or the Account is recorded with its reason at once; a draw without published bank terms is not recorded.
3. **Dual admission gate for borrower draws:** Originating a loan requires:
   - An authenticated bank `LendingFacility` (`borrowerEntityId`, `chainId`, `depositoryAddress`, `jNonce`, `tokenId`, `termId`, `maxPrincipal`, `expiresAt`) plus a single-use borrower-signed draw intent (`requestId`, `maxRate`, `maxLateMs`, `expiry`) bound to the same `(chainId, depositoryAddress)` and the same dispute epoch (`jNonce >> 40`). A settlement by agreement keeps the approval; only a dispute ends it.
   - Bilateral Account risk room (`core/account/validation/lending-risk.ts`) reserving the **full maximum** contracted `principal + term + late` obligation (`lendingMaximumAmount`) against the debtor's own money, the Account credit limit and pending collateral withdrawals. The principal pays for itself, so a borrower needs own money or a limit only for the interest. Lowering a credit limit is prospective and never erases an active covenant.

---

## 2. Exact integer accrual and payment waterfall (`lending-covenant.ts`)

Fixed-term savings (`kind: 'savings'`), demand savings (`kind: 'demand'`), and term loans (`kind: 'loan'`) share one 11-field `AccountLendingCovenant` (`kind`, `tokenId`, `creditorIsLeft`, `principal`, `interestBps`, `openedAt`, `accruedAt`, `accruedInterest`, `interestRemainder`, `termMs`, `lateMs`):

- **Rate basis (`termMs`):** For fixed-term savings and loans (`termId` $\in \{\text{'1h'} \text{ (1 hour)},\; \text{'1d'} \text{ (1 day)},\; \text{'1m'} \text{ (30-day month)}\}$), `interestBps` ($r \in [0, 10{,}000]$) is simple interest over the contracted `termMs` ($T$), with `lateMs = 0` for savings and $0 \le \text{lateMs}$ for loans. For demand savings (`kind: 'demand'`), `termMs` is pinned to `LENDING_YEAR_MS = 365 * 86,400 * 1,000 ms`, so $r$ quotes simple annual interest on a 365-day denominator over a finite 1-year signed window.
- **Clamped integer accrual:** At evaluation timestamp $t$ (milliseconds), let $t_{\text{eff}} = \max(\text{accruedAt},\; \min(t,\; \text{openedAt} + T + \text{lateMs}))$, elapsed $e = t_{\text{eff}} - \text{accruedAt}$, and $D = 10{,}000 \cdot T$:

$$N = P \cdot r \cdot e + R, \qquad A' = A + \left\lfloor \frac{N}{D} \right\rfloor, \qquad R' = N \bmod D, \qquad \text{Claim}(t) = P + A'$$

  Rounding is strictly floor (never inflating the signed rate), unpaid interest never compounds, and neither partial payment nor delinquency extends `openedAt + T + lateMs`.
- **Interest-first partial repayment (`settleLendingPayment`):** A borrower's `lending_repay` signs the exact preceding `claimHash` and a `maximum` debit. At committed frame timestamp $t$, the Account transfers $\text{paid} = \min(\text{maximum},\; P + A')$, retiring accrued whole interest $A'$ first, reducing remaining principal $P$, and carrying $(A' - \text{interestPaid},\; R')$ forward (`R' = 0` once $P = 0$) so repeated micro-payments cannot erase sub-unit interest.
- **Dispute-start freeze:** On unilateral exit, `ClauseEvaluator.sol` evaluates `Claim(1000 * disputeStartTimestamp)`. Delaying finalization after `disputeStartTimestamp` accrues zero extra interest.
- **Prospective demand renewal (`renewDemandSavings`):** Demand rate amendments sign the prior `claimHash`, checkpoint $(A', R')$ without capitalizing interest into $P$, and open a fresh 365-day coverage window. If unrenewed while offline, accrual halts at the signed window end without inventing gap interest.

```xln-sim
kind: termloan-accrual
```

---

## 3. Canonical state machines and withdrawal servicing

`Lendbook` persists two root-bound status enums (`core/types/finance/lending.ts`):

| Object | Canonical `status` enum | Semantics |
|---|---|---|
| `LendingSavings` | `'open' \| 'queued' \| 'closed' \| 'disputed'` | A signed withdrawal transitions `'open' → 'queued'`, freezing `updatedAt` (and root-bound `closeOrder` tie-breaker). Serviced by due timestamp then `closeOrder`; new borrower draws on the same Account/asset cannot jump ahead of a `'queued'` withdrawal. Only committed payout transitions to `'closed'`. |
| `LendingLoan` | `'opening' \| 'active' \| 'closing' \| 'repaid' \| 'defaulted' \| 'disputed'` | `'defaulted'` remains repayable at the contracted simple rate $r$ over the signed `lateMs` window (`openedAt + T + lateMs`). `'disputed'` retires old-epoch Account subcontracts upon authenticated J-finality (`dispute-close`) without fabricating cash collection or altering saver liabilities. |

**Read-time wallet projections:** Client display labels such as `processing` (signed borrow intent submitted, prior to bank `'opening'` commit) and `not-funded` (refused or expired request scoped by request nonce) are pure read-time derivations over the current Account receipt and `LendingState`—never extra persisted `LendingLoanStatus` states or Account-history scans.
