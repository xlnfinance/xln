use num_bigint::BigInt;
use sha3::{Digest as _, Keccak256};

use crate::tx::apply_types::MutationDecision;
use crate::tx::offdelta::{HtlcChange, validate_htlc_reachable, validate_transfer};
use crate::{
    AccountExecutionContext, AccountOutput, AccountRejection, AccountReplica, HtlcHashlock,
    HtlcLock, HtlcLockTx, HtlcRejection, HtlcResolveOutcome, HtlcResolveTx, Side, TransitionError,
    ValidationRejection,
};

const MAX_ACCOUNT_HTLC_LOCKS: usize = 32;
/// Parity target: `resolveHtlcTimingProfile` (core/config/constants.ts). Local
/// dev chains keep fast margins; every other chain needs time for finality.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HtlcTiming {
    pub hop_delta_ms: u64,
    pub reserve_ms: u64,
}

impl HtlcTiming {
    pub const fn for_chain(chain_id: Option<u64>) -> Self {
        match chain_id {
            None | Some(31_337 | 31_338) => Self {
                hop_delta_ms: 10_000,
                reserve_ms: 30_000,
            },
            Some(_) => Self {
                hop_delta_ms: 300_000,
                reserve_ms: 600_000,
            },
        }
    }

    /// The most time that an Instant payment can still have.
    /// A 24 hour payment keeps more at every hop.
    pub const fn max_instant_window_ms(self) -> u64 {
        100 * self.hop_delta_ms + self.reserve_ms + self.hop_delta_ms
    }

    /// The longest route a signed lock may still have in front of it.
    pub const fn max_horizon_ms(self) -> u64 {
        86_400_000 + self.max_instant_window_ms()
    }
}

/// Smallest timelock whose exclusive unix-second deadline `(t - 1) / 1000` is >= 1.
const MIN_HTLC_TIMELOCK_MS: u64 = 1_001;
/// JavaScript `Number.MAX_SAFE_INTEGER`, the TS UnixMs domain.
const MAX_HTLC_TIMELOCK_MS: u64 = 9_007_199_254_740_991;

pub(crate) fn apply_lock(
    replica: &mut AccountReplica,
    proposer: Side,
    tx: &HtlcLockTx,
    context: &AccountExecutionContext,
) -> Result<MutationDecision, TransitionError> {
    super::boundary::validate_reveal_before_height(tx.reveal_before_height)?;
    if tx.lock_id != tx.hashlock.as_str() {
        return Ok(rejected(HtlcRejection::LockIdMismatch {
            lock_id: tx.lock_id.clone(),
            hashlock: tx.hashlock.clone(),
        }));
    }
    if replica.state().htlc_lock(&tx.lock_id).is_some() {
        return Ok(rejected(HtlcRejection::LockExists {
            lock_id: tx.lock_id.clone(),
        }));
    }
    // Only the signed frame clock judges a lock. A receiver that was offline
    // must be able to commit a late lock and cancel it unrevealed: refusing it
    // by the receiver's clock leaves a frame that nobody can acknowledge or
    // withdraw, and both directions freeze.
    if BigInt::from(context.committed_timestamp) >= tx.timelock {
        return Ok(rejected(HtlcRejection::TimelockExpired {
            timelock: tx.timelock.clone(),
        }));
    }
    // Parity target: validateHtlcLock (core/account/tx/handlers/htlc/lock.ts).
    // The ProofBody deadline is a positive safe-integer unix second on the TS side,
    // so timelocks outside [1_001, MAX_SAFE_INTEGER] are refused before proof build.
    let minimum = BigInt::from(MIN_HTLC_TIMELOCK_MS);
    if tx.timelock < minimum {
        return Ok(rejected(HtlcRejection::TimelockBelowMinimum {
            timelock: tx.timelock.clone(),
            minimum,
        }));
    }
    let maximum = BigInt::from(MAX_HTLC_TIMELOCK_MS);
    if tx.timelock > maximum {
        return Ok(rejected(HtlcRejection::TimelockOutOfRange {
            timelock: tx.timelock.clone(),
            maximum,
        }));
    }
    // A signed peer lock may not freeze capacity beyond the bounded route horizon.
    let timing = HtlcTiming::for_chain(Some(replica.state().identity().domain().chain_id()));
    let maximum = BigInt::from(context.committed_timestamp) + timing.max_horizon_ms();
    if tx.timelock > maximum {
        return Ok(rejected(HtlcRejection::TimelockOutOfRange {
            timelock: tx.timelock.clone(),
            maximum,
        }));
    }
    if tx.reveal_before_height <= context.frame_j_height {
        return Ok(rejected(HtlcRejection::RevealHeightPassed {
            reveal_before_height: tx.reveal_before_height,
            current_j_height: context.frame_j_height,
        }));
    }
    let minimum = BigInt::from(1);
    // ClauseEvaluator SignedAmount carries the full asset magnitude for
    // either payer direction; only the uint256 representation bounds it.
    let maximum = (BigInt::from(1) << 256_usize) - 1_u8;
    if tx.amount < minimum || tx.amount > maximum {
        return Ok(rejected(HtlcRejection::Amount {
            amount: tx.amount.clone(),
            minimum,
            maximum,
        }));
    }
    // Credit may name token 0, a conditional claim may not: `HtlcLock::restore` refuses such a lock.
    if tx.token_id.get() == 0 {
        return Ok(rejected(HtlcRejection::TokenInvalid {
            token_id: tx.token_id,
        }));
    }
    if replica.state().htlc_count() >= MAX_ACCOUNT_HTLC_LOCKS {
        return Ok(MutationDecision::rejected(
            AccountRejection::HtlcLockCapacity {
                maximum: MAX_ACCOUNT_HTLC_LOCKS,
            },
        ));
    }

    let mut delta = replica.state().delta_or_zero(tx.token_id)?;
    let available = delta.perspective(proposer).out_capacity;
    if tx.amount > available {
        return Ok(rejected(HtlcRejection::InsufficientCapacity {
            required: tx.amount.clone(),
            available,
        }));
    }

    let lock = HtlcLock::new(
        tx.lock_id.clone(),
        tx.hashlock.clone(),
        tx.timelock.clone(),
        tx.reveal_before_height,
        tx.amount.clone(),
        tx.token_id,
        proposer,
        context.current_account_height,
        context.committed_timestamp,
        tx.envelope
            .as_ref()
            .map(|envelope| envelope.integrity_hash()),
    );
    if let Err(rejection) = validate_htlc_reachable(
        replica,
        &delta,
        Some(HtlcChange::Add {
            sender: proposer,
            amount: &tx.amount,
        }),
    ) {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            rejection,
        )));
    }
    if let Err(rejection) = delta.add_hold(proposer, &tx.amount) {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            rejection,
        )));
    }
    replica.state_mut().put_delta(delta)?;
    replica.state_mut().put_htlc_lock(lock)?;

    Ok(MutationDecision::applied(vec![format!(
        "🔒 HTLC locked: {} token {}, expires block {}, hash {}...",
        tx.amount,
        tx.token_id,
        tx.reveal_before_height,
        &tx.hashlock.as_str()[..16],
    )]))
}

pub(crate) fn apply_resolve(
    replica: &mut AccountReplica,
    proposer: Side,
    tx: &HtlcResolveTx,
    context: &AccountExecutionContext,
) -> Result<MutationDecision, TransitionError> {
    let Some(lock) = replica.state().htlc_lock(&tx.lock_id).cloned() else {
        return Ok(rejected(HtlcRejection::LockNotFound {
            lock_id: tx.lock_id.clone(),
        }));
    };
    let Some(mut delta) = replica.state().delta(lock.token_id()).cloned() else {
        return Ok(rejected(HtlcRejection::DeltaNotFound {
            token_id: lock.token_id(),
        }));
    };

    match &tx.outcome {
        HtlcResolveOutcome::Secret { secret } => {
            if let Err(reason) = validate_secret(&lock, secret, context) {
                return Ok(rejected(reason));
            }
        }
        HtlcResolveOutcome::Error { reason } => {
            if let Some(rejection) = error_rejection(&lock, proposer, reason.as_deref(), context) {
                return Ok(rejected(rejection));
            }
        }
    }

    let hold = delta.hold(lock.sender()).clone();
    if hold < *lock.amount() {
        return Ok(rejected(HtlcRejection::HoldUnderflow {
            side: lock.sender(),
            hold,
            amount: lock.amount().clone(),
        }));
    }
    delta.release_hold(lock.sender(), lock.amount())?;

    let (events, output) = match &tx.outcome {
        HtlcResolveOutcome::Secret { secret } => {
            if let Err(rejection) = validate_transfer(
                replica,
                &delta,
                lock.sender(),
                lock.amount(),
                Some(HtlcChange::Remove {
                    lock_id: lock.lock_id(),
                }),
            ) {
                return Ok(MutationDecision::rejected(AccountRejection::Validation(
                    rejection,
                )));
            }
            delta.apply_transfer(lock.sender(), lock.amount())?;
            (
                vec![format!(
                    "🔓 HTLC resolved (secret): {} token {}",
                    lock.amount(),
                    lock.token_id(),
                )],
                AccountOutput::HtlcSecret {
                    lock_id: lock.lock_id().into(),
                    hashlock: lock.hashlock().as_str().into(),
                    secret: secret.clone(),
                    token_id: lock.token_id(),
                    amount: lock.amount().clone(),
                },
            )
        }
        HtlcResolveOutcome::Error { reason } => {
            let display_reason = reason
                .as_deref()
                .filter(|value| !value.is_empty())
                .unwrap_or("unknown");
            (
                vec![format!(
                    "❌ HTLC resolved (error): {} token {} returned — {display_reason}",
                    lock.amount(),
                    lock.token_id(),
                )],
                AccountOutput::HtlcError {
                    lock_id: lock.lock_id().into(),
                    hashlock: lock.hashlock().as_str().into(),
                    token_id: lock.token_id(),
                    amount: lock.amount().clone(),
                    reason: reason.clone(),
                    sender: lock.sender(),
                },
            )
        }
    };

    if let Err(rejection) = validate_htlc_reachable(
        replica,
        &delta,
        Some(HtlcChange::Remove {
            lock_id: lock.lock_id(),
        }),
    ) {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            rejection,
        )));
    }
    replica.state_mut().put_delta(delta)?;
    replica.state_mut().remove_htlc_lock(lock.lock_id())?;
    Ok(MutationDecision::with_outputs(events, vec![output]))
}

fn validate_secret(
    lock: &HtlcLock,
    secret: &str,
    context: &AccountExecutionContext,
) -> Result<(), HtlcRejection> {
    if deadline_expired(lock, context) {
        return Err(HtlcRejection::DeadlineExpired {
            timestamp: context.enforcement_timestamp,
            timelock: lock.timelock().clone(),
            j_height: context.enforcement_j_height,
            reveal_before_height: lock.reveal_before_height(),
        });
    }
    let actual = match hash_secret(secret) {
        Ok(hashlock) => hashlock,
        Err(message) => {
            return Err(HtlcRejection::InvalidSecret { message });
        }
    };
    if &actual != lock.hashlock() {
        return Err(HtlcRejection::HashMismatch {
            expected: lock.hashlock().clone(),
            actual,
        });
    }
    Ok(())
}

fn error_rejection(
    lock: &HtlcLock,
    proposer: Side,
    reason: Option<&str>,
    context: &AccountExecutionContext,
) -> Option<HtlcRejection> {
    let expired = deadline_expired(lock, context);
    let beneficiary = proposer != lock.sender();
    let payer = proposer == lock.sender();
    if !(beneficiary || payer && expired) {
        return Some(HtlcRejection::ActivePayerCancellation);
    }
    if reason == Some("timeout") && !expired {
        return Some(HtlcRejection::TimeoutBeforeExpiry);
    }
    None
}

fn deadline_expired(lock: &HtlcLock, context: &AccountExecutionContext) -> bool {
    // Parity with TS `isHtlcDeadlineExpired` and Solidity `ClauseEvaluator.applyPayment`.
    BigInt::from(context.enforcement_timestamp) >= lock.timelock().clone()
}

pub(crate) fn hash_secret(secret: &str) -> Result<HtlcHashlock, String> {
    let Some(hex) = secret.strip_prefix("0x") else {
        return Err(secret_shape_error(secret));
    };
    if hex.len() != 64 || !hex.bytes().all(|value| value.is_ascii_hexdigit()) {
        return Err(secret_shape_error(secret));
    }
    let mut bytes = [0_u8; 32];
    for (index, pair) in hex.as_bytes().chunks_exact(2).enumerate() {
        let text = std::str::from_utf8(pair).map_err(|_| secret_shape_error(secret))?;
        bytes[index] = u8::from_str_radix(text, 16).map_err(|_| secret_shape_error(secret))?;
    }
    Ok(HtlcHashlock::from_bytes(Keccak256::digest(bytes).into()))
}

fn secret_shape_error(secret: &str) -> String {
    format!(
        "HTLC secret must be 32-byte hex (got {} chars)",
        secret.encode_utf16().count(),
    )
}

fn rejected(reason: HtlcRejection) -> MutationDecision {
    MutationDecision::rejected(AccountRejection::Validation(ValidationRejection::Htlc(
        reason,
    )))
}
