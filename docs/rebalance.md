# Collateral rebalance specification

Bilateral Accounts separate off-chain payment velocity from on-chain settlement by allowing bounded unsecured exposure up to a peer's granted credit limit, then periodically converting accumulated unsecured exposure into locked 2-of-2 collateral (`R → C`) and recycling surplus collateral back into hub reserves (`C → R`) inside a single `Depository.processBatch` call.

---

## 1. State and tariff model (`core/types/finance/rebalance.ts`)

All rebalance fee tariffs and pending collateral requests live inside deterministic `AccountState` so proposer and receiver derive identical transitions without reading live RPC gas prices inside consensus:

| State surface | Location | Role |
|---|---|---|
| `BilateralRebalanceFeePolicy` | `account.state.rebalanceFeePolicies` (`tokenId → { left?, right? }`) | Committed `RebalanceFeePolicySnapshot` per side: `policyVersion`, `baseFee`, `liquidityFeeBps` ($\le 10{,}000$), `gasFee`, `updatedAt`, `noticePeriodSeconds`, `effectiveAt`, and optional `previous` snapshot |
| `requestedRebalance` | `account.state.requestedRebalance` (`tokenId → bigint`) | Immutable net `R → C` collateral deposit owed by the counterparty for the active cycle |
| `requestedRebalanceFeeState` | `account.state.requestedRebalanceFeeState` (`tokenId → RebalanceRequestFeeState`) | Tracks `requestId`, `feeTokenId`, `feePaidUpfront`, `requestedAmount`, `policyVersion`, `requestedAt`, `requestedByLeft`, and partial/full `refund` progress |
| `AccountRebalanceShadowState` | `account.shadow.rebalance` (`policy`, `submittedAtByToken`) | Local per-token trigger thresholds (`RebalancePolicy`: `r2cRequestSoftLimit`, `hardLimit`, `maxAcceptableFee`) and local batch-submission dedup markers (`submittedAtByToken`) |

### Canonical USD defaults (`core/account/config/defaults.ts`)

Default thresholds exist only for catalog tokens with committed USD reference rates (`hasRebalanceTokenMetadata(tokenId)`):

- `r2cRequestSoftLimit`: **\$500** equivalent in raw token units (auto-triggers `request_collateral` when uncollateralized peer debt reaches this threshold)
- `hardLimit`: **\$10,000** equivalent ceiling (caps maximum uncollateralized peer credit exposure accepted by auto-policy before blocking new credit-increasing draws)
- `maxAcceptableFee`: **\$15** equivalent ceiling for automatic fee prepayment
- `rebalanceBaseFee`: **\$0.10** (`100,000` USD micros)

---

## 2. Prospective tariff publication (`rebalance_policy`)

Each Account party owns its side (`left` or `right`, derived strictly from frame-level `byLeft`) of `rebalanceFeePolicies`:

1. **Monotonic version & clock:** `policyVersion` must be a positive integer. Lower versions are ignored as stale; equal versions with identical terms are idempotent retries, whereas equal versions with altered terms reject with `REBALANCE_POLICY_EQUIVOCATION`. Newer versions with `committedTimestamp < current.updatedAt` reject with `REBALANCE_POLICY_TIMESTAMP_REGRESSION`.
2. **Adverse-change notice window (`term-notice.ts`):** Fee reductions take effect immediately (`effectiveAt = committedTimestamp`). Any adverse change (higher `baseFee`, `liquidityFeeBps`, or `gasFee`, or shorter `noticePeriodSeconds`) retains the prior terms in `previous` until `effectiveAt = committedTimestamp + current.noticePeriodSeconds * 1000`, preventing a hub from front-running an in-flight `request_collateral` with a sudden tariff spike.

---

## 3. Prepaid `R → C` lifecycle (`request_collateral` & `rebalance_refund`)

```mermaid
sequenceDiagram
  participant U as User Account Replica
  participant H as Hub Account / Scheduler
  participant J as Depository.sol

  H->>U: Frame: rebalance_policy (v_k, baseFee, liquidityFeeBps, gasFee, notice)
  Note over U: outPeerCredit >= r2cRequestSoftLimit ($500)
  U->>H: Frame: request_collateral (amount, feeAmount, policyVersion = v_k)
  Note over U,H: offdelta shifts upfront (-feeAmount to Hub); stores net amount - feeAmount
  H->>J: processBatch(collateralToReserve[], reserveToCollateral[])
  J-->>U: ReserveToCollateral / AccountSettled J-event
  Note over U,H: j_event_claim clears requestedRebalance cycle (or Hub sends rebalance_refund)
```

### 3.1 Upfront fee deduction (`handleRequestCollateral`)

When `deriveDelta(delta, iAmLeft).outPeerCredit >= r2cRequestSoftLimit` (and total tariff $\le \text{maxAcceptableFee}$), the creditor queues `request_collateral`:

1. **Counterparty policy binding:** Validation reads the **opposite** side's `RebalanceFeePolicySnapshot` evaluated at `frameTimestamp` (`effectiveRebalanceTerms`). `policyVersion` must match exactly, and `feeTokenId` (if present) must equal `tokenId` so tariffs priced in asset $A$ can never be paid in raw base units of a differently scaled asset $B$.
2. **Tariff formula:**

$$\text{requiredFee} = \text{baseFee} + \text{gasFee} + \left\lfloor \frac{\text{amount} \cdot \text{liquidityFeeBps}}{10{,}000} \right\rfloor$$

   Admission rejects `feeAmount < requiredFee` or `feeAmount > requesterOutCapacity`.
3. **Single active request & transient exposure window:** If `requestedRebalance.get(tokenId) > 0n` or `effectiveRequest = amount - feeAmount <= 0n` (`request-collateral.ts:108-115`), the handler skips both the `offdelta` fee debit and request creation so duplicate cycles and zero-net-collateral requests never charge a tariff. Otherwise, `offdelta` shifts immediately in the same bilateral frame to pay `feeAmount` to the hub, and `AccountState` records `effectiveRequest = amount - feeAmount` under `requestId = rebalance:<left|right>:<tokenId>:<nextHeight>`. Note that committing `request_collateral` prepays the tariff and queues the intent, while the underlying balance **remains unsecured until the hub's `ReserveToCollateral` transaction confirms on-chain** (and only the non-requesting hub side can emit `rebalance_refund`). Because `Depository.reserveToCollateral` requires no counterparty signature and never increments `account.nonce` (increasing `C` and `ondelta` for a left beneficiary, or `C` alone for a right beneficiary; see [invariant.md](core/invariant.md#2-credit-direction-inbound-capacity-and-unilateral-r2c)), the hub batches the on-chain deposit asynchronously without freezing off-chain payments.

### 3.2 Bilateral fee refund (`handleRebalanceRefund`)

If the hub cannot or does not fulfill a pending `request_collateral` (reasons: `'policy_mismatch' | 'timeout' | 'fee_too_low' | 'manual'`), only the non-requesting side (`byLeft !== feeState.requestedByLeft`) may emit `rebalance_refund`:

- Shifts `offdelta` back to the original requester up to `outstanding = feePaidUpfront - refundedAmount`.
- When `nextRefunded === feePaidUpfront`, deletes `requestedRebalance`, `requestedRebalanceFeeState`, and `shadow.rebalance.submittedAtByToken` atomically so subsequent exposure can trigger a fresh request.

The hub scheduler sends the refund itself: a request older than the hub's `rebalanceTimeoutMs` that got no deposit, while the hub has no free reserve of the token, gets `rebalance_refund` with reason `'timeout'` for the whole fee. It never refunds a request that it put into a batch itself or that was served in part; a deposit drafted by hand does not hold the refund back. The refund waits while the hub lacks the capacity to pay the fee back, or while more than half of the Account mempool is in use. A request that covers more than the hub owes keeps waiting until the hub owes more, and a token without a reference rate keeps waiting for a manual deposit.

If the hub fails to deposit collateral or issue `rebalance_refund`, the creditor always retains unilateral on-chain dispute exit (`Court.sol`) over the full co-signed `AccountState` (while the small prepaid tariff itself remains an off-chain credit exposure until refunded or exited).

---

## 4. Surplus `C → R` recycling via `SettlementWorkspace`

When an Account holds surplus locked collateral relative to the hub's net obligation ($\text{excess} = C - \max(0, \text{hubDebt}) > \text{c2rWithdrawSoftLimit}$), the hub recycles capital back to its reserve without introducing a separate `AccountTx` family:

1. Hub scheduler emits `settle_propose`, creating a bilateral `SettlementWorkspace` with negative collateral diff (`collateralToReserve`) at `account.nonce + 1`.
2. Counterparty verifies that its post-withdrawal secured entitlement remains intact (`canAutoApproveWorkspace`) and returns its per-settlement Hanko signature.
3. Hub packs `collateralToReserve[]` alongside outbound `reserveToCollateral[]` operations in a single `Depository.processBatch`. Because `processBatch` executes `C2R` inflows ahead of `R2C` outflows inside the `BatchScratch` (`Types.sol`) intra-batch ledger, recycled collateral from net-payer accounts funds new `R2C` collateralization for net-receiver accounts atomically in one transaction (see the interactive scratchpad waterfall in [architecture/contracts.md](architecture/contracts.md#21-processbatch-execution-order)).
