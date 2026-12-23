//! Incoming HTLC deadline admission.
//!
//! Parity target: `core/account/consensus/dispute/deadline-policy.ts`.
//! The signed frame clock is consensus data, but it is not the receiver's
//! enforcement clock. This scan is speculative and cannot mutate the live
//! Account: a frame rejected here must leave the replica byte-identical.

use std::collections::BTreeMap;

use crate::tx::handlers::rebalance::policy::{RebalancePolicyTx, announced_policy};
use crate::{RebalanceFeePolicySnapshot, TokenId};
use num_bigint::BigInt;

use crate::{
    AccountFrame, AccountState, AccountTx, HtlcHashlock, HtlcResolveOutcome, HtlcTiming,
    ReceiverClock, Side,
};

/// `ACCOUNT_NETWORK_ALLOWANCE_MS` (core/account/consensus/constants.ts). A peer
/// chooses its own frame timestamp, so a frame from the future could satisfy
/// payer-side deadlines early. Old signed frames stay legal: exact
/// retransmission must survive an outage of any length.
pub const ACCOUNT_NETWORK_ALLOWANCE_MS: u64 = 30_000;

/// Terms priced by the frame clock. Parity target: `isClockPricedAccountTx`.
const fn is_clock_priced(tx: &AccountTx) -> bool {
    matches!(
        tx,
        AccountTx::RequestCollateral { .. }
            | AccountTx::LendingRate { .. }
            | AccountTx::LendingFund { .. }
            | AccountTx::LendingBorrowRequest { .. }
            | AccountTx::LendingDisburse { .. }
            | AccountTx::LendingRepay { .. }
            | AccountTx::LendingCloseRequest { .. }
            | AccountTx::LendingClosePayout { .. }
    )
}

/// A receiver clock can refuse these for good, and the proposer then withdraws
/// the whole frame. They never share one with other work: a withdrawn
/// `[settle_transition(hanko), request_collateral]` would leave the peer with
/// the settlement Hanko while the next frame signs a second one.
pub(crate) const fn is_clock_refusable(tx: &AccountTx) -> bool {
    is_clock_priced(tx) || matches!(tx, AccountTx::RebalancePolicy { .. })
}

/// Pure risk-increasing proposals a peer may refuse under its local USD credit
/// policy without starting a dispute. Eviction removes `DirectPayment` (via
/// `failed_direct_payments`), `HtlcLock` (via `failed_htlc_locks`),
/// `SwapOffer` (zero pre-commit Entity book state), and `SettleTransition`
/// `upsert` (pending continuation discarded when transition clears).
/// Parity target: `isCreditRefusableAccountTx`.
pub(crate) fn is_credit_refusable(tx: &AccountTx) -> bool {
    matches!(
        tx,
        AccountTx::DirectPayment { .. } | AccountTx::HtlcLock(_) | AccountTx::SwapOffer { .. }
    ) || matches!(
        tx,
        AccountTx::SettleTransition { data }
            if crate::cross_j_route::text(data, "kind") == Some("upsert")
    )
}

/// An opening that nobody may sign any more, by the receiver's own clock: the Hub chooses the
/// frame clock. Both halves of a pair name one Source deadline, so a user that refuses one half
/// refuses the other too. Parity target: `isLateOpeningAccountTx`.
pub(crate) fn is_late_opening(tx: &AccountTx, now_ms: u64) -> bool {
    matches!(tx, AccountTx::CrossPullLock { data }
        if crate::tx::handlers::cross_j::is_opening_late(data, now_ms))
}

/// Clock-priced risk-increasing proposals that follow the clock-refusable path
/// (one rollback for possible clock skew, then eviction on the second refusal).
/// Parity target: `isClockCreditRefusableAccountTx`.
pub(crate) const fn is_clock_credit_refusable(tx: &AccountTx) -> bool {
    matches!(
        tx,
        AccountTx::RequestCollateral { .. } | AccountTx::LendingFund { .. }
    )
}

/// Non-evictable cross-jurisdiction risk-increasing proposals gated by the
/// receiver's local creditor policy. They are rejected outright instead of
/// emitting a refusal proof because they cannot be evicted cleanly on rollback.
pub(crate) fn is_non_evictable_cross_j_credit_tx(tx: &AccountTx) -> bool {
    matches!(tx, AccountTx::CrossPullLock { .. })
}

/// Unsolicited incoming proposals gated by the receiver's local creditor risk
/// policy. Parity target: `isIncomingCreditGatedAccountTx`.
pub(crate) fn is_incoming_credit_gated(tx: &AccountTx) -> bool {
    is_credit_refusable(tx)
        || is_clock_credit_refusable(tx)
        || is_non_evictable_cross_j_credit_tx(tx)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HtlcEvidenceSecret {
    pub hashlock: String,
    pub secret: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IncomingDeadlineViolation {
    Reject {
        reason: String,
    },
    /// Can only get worse: our clock grows and the committed state stays.
    Stale {
        reason: String,
    },
    Dispute {
        reason: String,
        evidence_secrets: Vec<HtlcEvidenceSecret>,
    },
}

#[derive(Clone)]
struct DeadlineLock {
    hashlock: HtlcHashlock,
    timelock: BigInt,
    sender: Side,
}

fn deadline_expired(timestamp: u64, _j_height: u64, lock: &DeadlineLock) -> bool {
    // Parity with TS `isHtlcDeadlineExpired` and Solidity `ClauseEvaluator.applyPayment`:
    // on-chain HTLC enforcement uses unix timestamp only, never J-block height.
    BigInt::from(timestamp) >= lock.timelock
}

fn reject(reason: String) -> IncomingDeadlineViolation {
    IncomingDeadlineViolation::Reject { reason }
}

fn valid_secret(lock: &DeadlineLock, secret: &str) -> bool {
    crate::tx::handlers::htlc::hash_secret(secret).is_ok_and(|actual| actual == lock.hashlock)
}

fn inspect_policy_notice(
    policies: &mut BTreeMap<u32, RebalanceFeePolicySnapshot>,
    state: &AccountState,
    frame: &AccountFrame,
    proposer: Side,
    clock: ReceiverClock,
    tx: &AccountTx,
) -> Option<IncomingDeadlineViolation> {
    let AccountTx::RebalancePolicy {
        token_id,
        policy_version,
        base_fee,
        liquidity_fee_bps,
        gas_fee,
        notice_period_seconds,
    } = tx
    else {
        return None;
    };
    let token = TokenId::new(*token_id).ok()?;
    let current = policies.get(token_id).or_else(|| {
        state
            .rebalance_policy(token)
            .and_then(|entry| entry.side(proposer))
    });
    if current.is_some_and(|old| {
        *policy_version <= old.policy_version() || frame.timestamp < old.updated_at()
    }) {
        return None;
    }
    let next = announced_policy(
        current,
        &RebalancePolicyTx {
            token_id: *token_id,
            policy_version: *policy_version,
            base_fee,
            liquidity_fee_bps,
            gas_fee,
            notice_period_seconds: *notice_period_seconds,
        },
        frame.timestamp,
    )?;
    // The peer's signed clock cannot spend notice during an idle interval.
    // Only this frame's ordered policy prefix is held speculatively here.
    if let Some(active) = next.previous() {
        let earliest = clock
            .entity_timestamp
            .checked_add(active.notice_period_seconds() * 1000);
        if earliest.is_none_or(|earliest| next.effective_at() < earliest) {
            return Some(IncomingDeadlineViolation::Stale {
                reason: format!(
                    "REBALANCE_POLICY_NOTICE_TOO_SHORT: token={token_id} version={policy_version}"
                ),
            });
        }
    }
    policies.insert(*token_id, next);
    None
}

/// A backdated peer clock cannot open a loan in the past or pick superseded
/// collateral fees. Certified duplicates bypass this new-frame guard.
fn inspect_clock_priced(
    tx: &AccountTx,
    frame: &AccountFrame,
    clock: ReceiverClock,
    previous: Option<u64>,
) -> Option<IncomingDeadlineViolation> {
    if !is_clock_priced(tx) {
        return None;
    }
    let (kind, at, receiver) = (tx.wire_name(), frame.timestamp, clock.entity_timestamp);
    if at.saturating_add(ACCOUNT_NETWORK_ALLOWANCE_MS) < receiver {
        return Some(IncomingDeadlineViolation::Stale {
            reason: format!(
                "ACCOUNT_CLOCK_BACKDATED_FOR_TERMS: type={kind} frame={at} receiver={receiver}"
            ),
        });
    }
    if let Some(previous) = previous.filter(|previous| at < *previous) {
        return Some(reject(format!(
            "ACCOUNT_CLOCK_REGRESSED_FOR_TERMS: type={kind} frame={at} previous={previous}"
        )));
    }
    // The borrower's consent ends by our clock, not only by the bank's.
    match tx {
        AccountTx::LendingDisburse { expires_at, .. } if receiver >= *expires_at => {
            Some(reject(format!(
                "LENDING_BORROW_AUTHORIZATION_EXPIRED_AT_RECEIVER: receiver={receiver} expiresAt={expires_at}"
            )))
        }
        _ => None,
    }
}

/// Return the first canonical deadline violation in transaction order.
pub fn incoming_deadline_violation(
    state: &AccountState,
    frame: &AccountFrame,
    proposer: Side,
    clock: ReceiverClock,
    previous_frame_timestamp: Option<u64>,
) -> Option<IncomingDeadlineViolation> {
    // New frames cannot spend either side's notice using a signed future clock,
    // even without a policy tx. A replacement could otherwise erase the old
    // terms as an "improvement" before the receiver reaches activation.
    // Certified duplicates are handled before this guard, as in TypeScript.
    for policy in state.rebalance_policies() {
        for side in [Side::Left, Side::Right] {
            if let Some(pending) = policy.side(side)
                && pending.previous().is_some()
                && clock.entity_timestamp < pending.effective_at()
                && pending.effective_at() <= frame.timestamp
            {
                let side = if side == Side::Left { "left" } else { "right" };
                return Some(reject(format!(
                    "REBALANCE_POLICY_ACTIVATION_BEFORE_RECEIVER: side={side} version={}",
                    pending.policy_version()
                )));
            }
        }
    }
    let mut policies = BTreeMap::new();
    let reserve_ms = HtlcTiming::for_chain(Some(state.identity().domain().chain_id())).reserve_ms;
    let mut locks: BTreeMap<String, DeadlineLock> = state
        .htlc_locks()
        .map(|lock| {
            (
                lock.lock_id().to_owned(),
                DeadlineLock {
                    hashlock: lock.hashlock().clone(),
                    timelock: lock.timelock().clone(),
                    sender: lock.sender(),
                },
            )
        })
        .collect();

    for tx in &frame.txs {
        if is_late_opening(tx, clock.entity_timestamp) {
            return Some(IncomingDeadlineViolation::Stale {
                reason: format!(
                    "CROSS_J_OPENING_AFTER_SOURCE_DEADLINE: receiver={}",
                    clock.entity_timestamp
                ),
            });
        }
        if let Some(violation) = inspect_clock_priced(tx, frame, clock, previous_frame_timestamp)
            .or_else(|| inspect_policy_notice(&mut policies, state, frame, proposer, clock, tx))
        {
            return Some(violation);
        }
        match tx {
            AccountTx::HtlcLock(tx) => {
                if locks.contains_key(&tx.lock_id) {
                    continue;
                }
                // Only the payer's signed frame clock may refuse a lock. One
                // that is late here commits and is cancelled unrevealed with
                // `deadline_unsafe`; it costs its beneficiary nothing.
                if BigInt::from(frame.timestamp) >= tx.timelock
                    || tx.reveal_before_height <= frame.j_height
                {
                    return Some(reject(format!(
                        "HTLC_LOCK_FRAME_CLOCK_EXPIRED: lock={} frameTimestamp={} frameJHeight={}",
                        tx.lock_id, frame.timestamp, frame.j_height,
                    )));
                }
                locks.insert(
                    tx.lock_id.clone(),
                    DeadlineLock {
                        hashlock: tx.hashlock.clone(),
                        timelock: tx.timelock.clone(),
                        sender: proposer,
                    },
                );
            }
            AccountTx::HtlcResolve(tx) => {
                let Some(lock) = locks.get(&tx.lock_id).cloned() else {
                    continue;
                };
                match &tx.outcome {
                    HtlcResolveOutcome::Secret { secret } => {
                        if !valid_secret(&lock, secret) {
                            continue;
                        }
                        if deadline_expired(
                            clock.entity_timestamp.saturating_add(reserve_ms),
                            clock.finalized_j_height,
                            &lock,
                        ) {
                            // Only the beneficiary's late reveal threatens us: we
                            // owe that lock. Its payer can only give its own money
                            // away, and the last signed state may not hold the lock.
                            if proposer == lock.sender {
                                return Some(reject(format!(
                                    "HTLC_SECRET_REVEALED_BY_PAYER: lock={}",
                                    tx.lock_id
                                )));
                            }
                            return Some(IncomingDeadlineViolation::Dispute {
                                reason: format!(
                                    "HTLC_SECRET_ENFORCEMENT_WINDOW_TOO_SHORT: lock={} reserve={}ms localTimestamp={}",
                                    tx.lock_id, reserve_ms, clock.entity_timestamp,
                                ),
                                evidence_secrets: vec![HtlcEvidenceSecret {
                                    hashlock: lock.hashlock.as_str().to_owned(),
                                    secret: secret.clone(),
                                }],
                            });
                        }
                        if deadline_expired(frame.timestamp, frame.j_height, &lock) {
                            return Some(reject(format!(
                                "HTLC_SECRET_FRAME_CLOCK_EXPIRED: lock={} frameTimestamp={} frameJHeight={}",
                                tx.lock_id, frame.timestamp, frame.j_height,
                            )));
                        }
                        locks.remove(&tx.lock_id);
                    }
                    HtlcResolveOutcome::Error { reason } => {
                        let proposer_is_payer = proposer == lock.sender;
                        let requires_expiry =
                            proposer_is_payer || reason.as_deref() == Some("timeout");
                        let locally_expired = deadline_expired(
                            clock.entity_timestamp,
                            clock.finalized_j_height,
                            &lock,
                        );
                        if requires_expiry && !locally_expired {
                            let reason = if proposer_is_payer {
                                "HTLC_PAYER_CANCEL_BEFORE_LOCAL_EXPIRY"
                            } else {
                                "HTLC_TIMEOUT_BEFORE_LOCAL_EXPIRY"
                            };
                            return Some(reject(format!(
                                "{reason}: lock={} localTimestamp={} localJHeight={}",
                                tx.lock_id, clock.entity_timestamp, clock.finalized_j_height,
                            )));
                        }
                        if requires_expiry
                            && !deadline_expired(frame.timestamp, frame.j_height, &lock)
                        {
                            return Some(reject(format!(
                                "HTLC_TIMEOUT_FRAME_CLOCK_NOT_EXPIRED: lock={} frameTimestamp={} frameJHeight={}",
                                tx.lock_id, frame.timestamp, frame.j_height,
                            )));
                        }
                        locks.remove(&tx.lock_id);
                    }
                }
            }
            _ => {}
        }
    }
    None
}
