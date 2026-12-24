mod common;
#[allow(dead_code)]
mod htlc_support;

use num_bigint::BigInt;
use xln_rscore_engine::{
    AccountExecutionContext, AccountRejection, AccountTx, AccountVerdict, HtlcBoundaryError,
    HtlcHashlock, HtlcLockTx, HtlcRejection, HtlcResolveOutcome, HtlcResolveTx,
    OpaqueHtlcCiphertext, SequentialAccountEngine, Side, TokenId, TransitionError,
    ValidationRejection,
};

use htlc_support::{HASHLOCK, SECRET, commit_lock, execution_context, left_base, lock_tx};

fn rejected_message(
    base: &xln_rscore_engine::AccountReplica,
    proposer: Side,
    tx: &AccountTx,
    timestamp: u64,
    j_height: u64,
) -> (String, String) {
    // Locks are judged by the signed frame clock, resolves by the enforcement
    // clock; the fixture moves both together.
    let context = AccountExecutionContext::new(timestamp, timestamp, j_height, 7, j_height);
    let transition = SequentialAccountEngine::apply_with_context(base, proposer, tx, &context)
        .expect("deterministic HTLC rejection");
    let AccountVerdict::Rejected(rejection) = transition.verdict() else {
        assert!(
            transition.candidate().is_none(),
            "expected rejected transition"
        );
        return (String::new(), String::new());
    };
    assert!(transition.candidate().is_none());
    assert!(transition.outputs().is_empty());
    (rejection.code().into(), rejection.message())
}

fn resolve(lock_id: &str, outcome: HtlcResolveOutcome) -> AccountTx {
    AccountTx::HtlcResolve(HtlcResolveTx {
        lock_id: lock_id.into(),
        outcome,
    })
}

fn indexed_lock(index: u8, amount: BigInt) -> AccountTx {
    let hashlock = format!("0x{index:02x}{}", "00".repeat(31));
    let mut tx = lock_tx(&hashlock, amount);
    let AccountTx::HtlcLock(lock) = &mut tx else {
        unreachable!("fixture is an HTLC lock")
    };
    lock.hashlock = HtlcHashlock::parse(&hashlock).expect("indexed hashlock");
    tx
}

#[test]
fn decoder_boundaries_are_canonical_and_fail_loudly() {
    assert_eq!(
        HtlcHashlock::parse(HASHLOCK.to_ascii_uppercase().as_str()),
        Err(HtlcBoundaryError::InvalidHashlock(
            HASHLOCK.to_ascii_uppercase()
        ))
    );
    assert_eq!(
        OpaqueHtlcCiphertext::from_packed(vec![0; 47]),
        Err(HtlcBoundaryError::InvalidEnvelopeSize)
    );
    assert_eq!(
        OpaqueHtlcCiphertext::parse("wrong", &"A".repeat(64)),
        Err(HtlcBoundaryError::InvalidEnvelopeVersion("wrong".into()))
    );
    let canonical = OpaqueHtlcCiphertext::parse("xln:htlc-opaque:aes-gcm", &"A".repeat(64))
        .expect("canonical 48-byte envelope");
    assert_eq!(canonical.packed(), &[0; 48]);
}

#[test]
fn reveal_height_boundary_matches_typescript_safe_integer_range() {
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

    let base = left_base(100);
    let mut maximum_height = lock_tx(HASHLOCK, 10.into());
    let AccountTx::HtlcLock(lock) = &mut maximum_height else {
        unreachable!("fixture is an HTLC lock")
    };
    lock.reveal_before_height = MAX_SAFE_INTEGER;
    let accepted = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &maximum_height,
        &execution_context(1_000, 10),
    )
    .expect("Number.MAX_SAFE_INTEGER is a valid TypeScript integer boundary");
    assert_eq!(accepted.verdict(), &AccountVerdict::Applied);
    assert_eq!(
        accepted
            .candidate()
            .expect("accepted lock candidate")
            .state()
            .htlc_lock(HASHLOCK)
            .expect("committed maximum-height lock")
            .reveal_before_height(),
        MAX_SAFE_INTEGER,
    );

    let mut unsafe_height = lock_tx(HASHLOCK, 10.into());
    let AccountTx::HtlcLock(lock) = &mut unsafe_height else {
        unreachable!("fixture is an HTLC lock")
    };
    lock.reveal_before_height = MAX_SAFE_INTEGER + 1;
    let before_delta_root = base.state().deltas_root();
    let before_locks_root = base.state().htlc_locks_root();
    let result = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &unsafe_height,
        &execution_context(1_000, 10),
    );
    assert!(matches!(
        result,
        Err(TransitionError::HtlcBoundary(
            HtlcBoundaryError::RevealBeforeHeightUnsafe {
                value,
                maximum: MAX_SAFE_INTEGER,
            }
        )) if value == MAX_SAFE_INTEGER + 1
    ));
    assert_eq!(base.state().deltas_root(), before_delta_root);
    assert_eq!(base.state().htlc_locks_root(), before_locks_root);
}

#[test]
fn lock_validation_order_and_inclusive_deadlines_match_typescript() {
    let base = left_base(100);
    assert_eq!(
        rejected_message(&base, Side::Left, &lock_tx(HASHLOCK, 10.into()), 2_000, 10).1,
        "Timelock 2000 already expired (timestamp)"
    );
    assert_eq!(
        rejected_message(&base, Side::Left, &lock_tx(HASHLOCK, 10.into()), 1_999, 20).1,
        "revealBeforeHeight 20 already passed (current J height: 20)"
    );
    assert_eq!(
        rejected_message(&base, Side::Left, &lock_tx(HASHLOCK, 0.into()), 1_000, 10).1,
        "Invalid amount: 0 (min 1, max 115792089237316195423570985008687907853269984665640564039457584007913129639935)"
    );
    let too_large = BigInt::from(1_u8) << 256;
    assert_eq!(
        rejected_message(&base, Side::Left, &lock_tx(HASHLOCK, too_large), 1_000, 10).1,
        "Invalid amount: 115792089237316195423570985008687907853269984665640564039457584007913129639936 (min 1, max 115792089237316195423570985008687907853269984665640564039457584007913129639935)"
    );

    let accepted = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &lock_tx(HASHLOCK, 100.into()),
        &execution_context(1_000, 10),
    )
    .expect("capacity equality");
    assert_eq!(accepted.verdict(), &AccountVerdict::Applied);
    assert_eq!(
        rejected_message(&base, Side::Left, &lock_tx(HASHLOCK, 101.into()), 1_000, 10,).1,
        "Insufficient capacity: need 101, available 100"
    );

    let locked = commit_lock(&base, Side::Left, HASHLOCK);
    let duplicate = rejected_message(&locked, Side::Left, &lock_tx(HASHLOCK, 0.into()), 2_000, 20);
    assert_eq!(duplicate.0, "ACCOUNT_TX_VALIDATION");
    assert_eq!(duplicate.1, format!("Lock {HASHLOCK} already exists"));
}

/// Credit may stand on token 0; `HtlcLock::restore` refuses a lock there, so admission must too.
#[test]
fn a_lock_on_token_zero_is_refused_before_it_is_committed() {
    let zero = TokenId::new(0).expect("wire token");
    let base = common::replica(
        common::entity(0x11),
        common::entity(0x11),
        common::entity(0x22),
        vec![common::delta(zero, 0, 0, 0, 100, 0)],
    );
    let mut tx = lock_tx(HASHLOCK, 10.into());
    let AccountTx::HtlcLock(lock) = &mut tx else {
        unreachable!("fixture is an HTLC lock")
    };
    lock.token_id = zero;
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../core/__tests__/rscore/admission-domain-vectors.json"
    ))
    .expect("shared vectors");
    assert_eq!(
        rejected_message(&base, Side::Left, &tx, 1_000, 10),
        (
            "ACCOUNT_TX_VALIDATION".into(),
            vectors["htlcLockTokenZero"]
                .as_str()
                .expect("message")
                .into()
        )
    );
}

/// TS twin: `a full Account still answers token 0 first, and any other token with the limit`.
#[test]
fn a_full_account_still_answers_token_zero_first() {
    let mut full = left_base(100);
    for index in 1..=32 {
        let transition = SequentialAccountEngine::apply_with_context(
            &full,
            Side::Left,
            &indexed_lock(index, 1.into()),
            &execution_context(1_000, 10),
        )
        .expect("a lock within the limit");
        full = transition.candidate().expect("accepted lock").clone();
    }
    let mut tx = indexed_lock(33, 1.into());
    assert_eq!(
        rejected_message(&full, Side::Left, &tx, 1_000, 10).1,
        "Too many active HTLC locks: max 32"
    );
    let AccountTx::HtlcLock(lock) = &mut tx else {
        unreachable!("fixture is an HTLC lock")
    };
    lock.token_id = TokenId::new(0).expect("wire token");
    assert_eq!(
        rejected_message(&full, Side::Left, &tx, 1_000, 10).1,
        "Invalid tokenId: 0"
    );
}

#[test]
fn lock_amount_rejects_overflow_of_uint256_for_either_direction() {
    let base = left_base(0);
    let before_delta_root = base.state().deltas_root();
    for (sender, amount) in [
        (Side::Left, BigInt::from(1) << 256_usize),
        (Side::Right, BigInt::from(1) << 256_usize),
    ] {
        let transition = SequentialAccountEngine::apply_with_context(
            &base,
            sender,
            &lock_tx(HASHLOCK, amount),
            &execution_context(1_000, 10),
        )
        .expect("unsigned magnitude rejection");
        assert!(matches!(
            transition.verdict(),
            AccountVerdict::Rejected(AccountRejection::Validation(ValidationRejection::Htlc(
                HtlcRejection::Amount { .. }
            )))
        ));
        assert!(transition.candidate().is_none());
        assert_eq!(base.state().deltas_root(), before_delta_root);
    }
}

#[test]
fn thirty_third_lock_has_typed_capacity_disposition() {
    let mut current = left_base(100);
    for index in 0..32 {
        let tx = indexed_lock(index + 1, 1.into());
        current = SequentialAccountEngine::apply_with_context(
            &current,
            Side::Left,
            &tx,
            &execution_context(1_000, 10),
        )
        .expect("bounded HTLC lock")
        .committed()
        .expect("lock candidate");
    }
    assert_eq!(current.state().htlc_count(), 32);
    assert_eq!(
        rejected_message(&current, Side::Left, &indexed_lock(33, 1.into()), 1_000, 10,),
        (
            "ACCOUNT_HTLC_LOCK_CAPACITY".into(),
            "Too many active HTLC locks: max 32".into(),
        )
    );
}

#[test]
fn secret_validation_is_deadline_first_and_j_height_is_resolve_inclusive() {
    let base = left_base(100);
    let locked = commit_lock(&base, Side::Left, HASHLOCK);
    let at_height = SequentialAccountEngine::apply_with_context(
        &locked,
        Side::Right,
        &resolve(
            HASHLOCK,
            HtlcResolveOutcome::Secret {
                secret: SECRET.into(),
            },
        ),
        &execution_context(1_999, 20),
    )
    .expect("inclusive J boundary");
    assert_eq!(at_height.verdict(), &AccountVerdict::Applied);

    let malformed = resolve(
        HASHLOCK,
        HtlcResolveOutcome::Secret {
            secret: "not-hex".into(),
        },
    );
    assert_eq!(
        rejected_message(&locked, Side::Right, &malformed, 1_999, 10).1,
        "Invalid secret: HTLC secret must be 32-byte hex (got 7 chars)"
    );
    assert_eq!(
        rejected_message(&locked, Side::Right, &malformed, 2_000, 10).1,
        "Lock expired: timestamp=2000/2000 jHeight=10/20"
    );
    // Expiry is timestamp-only matching ClauseEvaluator.applyPayment: a higher
    // J height before timelock does not expire the lock, so secret validation runs.
    assert_eq!(
        rejected_message(&locked, Side::Right, &malformed, 1_999, 21).1,
        "Invalid secret: HTLC secret must be 32-byte hex (got 7 chars)"
    );

    let wrong_secret = "0x0202020202020202020202020202020202020202020202020202020202020202";
    assert_eq!(
        rejected_message(
            &locked,
            Side::Right,
            &resolve(
                HASHLOCK,
                HtlcResolveOutcome::Secret {
                    secret: wrong_secret.into(),
                },
            ),
            1_999,
            10,
        )
        .1,
        "Hash mismatch: expected 0xcebc88..., got 0xee4a07..."
    );
}

#[test]
fn error_authority_and_timeout_boundary_match_typescript() {
    let base = left_base(100);
    let locked = commit_lock(&base, Side::Left, HASHLOCK);
    let custom = resolve(
        HASHLOCK,
        HtlcResolveOutcome::Error {
            reason: Some("downstream".into()),
        },
    );
    assert_eq!(
        rejected_message(&locked, Side::Left, &custom, 1_999, 10).1,
        "Only beneficiary can release an active HTLC; payer can cancel only after expiry"
    );
    let timeout = resolve(
        HASHLOCK,
        HtlcResolveOutcome::Error {
            reason: Some("timeout".into()),
        },
    );
    assert_eq!(
        rejected_message(&locked, Side::Right, &timeout, 1_999, 20).1,
        "Lock not expired yet"
    );
    let expired_payer = SequentialAccountEngine::apply_with_context(
        &locked,
        Side::Left,
        &timeout,
        &execution_context(2_000, 20),
    )
    .expect("payer timeout at timestamp boundary");
    assert_eq!(expired_payer.verdict(), &AccountVerdict::Applied);
}

#[test]
fn typed_htlc_rejection_round_trip_is_not_a_string_fallback() {
    let base = left_base(100);
    let missing = rejected_message(
        &base,
        Side::Right,
        &resolve(
            "missing",
            HtlcResolveOutcome::Error {
                reason: Some("timeout".into()),
            },
        ),
        2_000,
        20,
    );
    assert_eq!(missing.1, "Lock missing not found");

    let transition = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Right,
        &resolve("missing", HtlcResolveOutcome::Error { reason: None }),
        &execution_context(1_000, 10),
    )
    .expect("typed rejection");
    assert!(matches!(
        transition.verdict(),
        AccountVerdict::Rejected(AccountRejection::Validation(ValidationRejection::Htlc(
            HtlcRejection::LockNotFound { lock_id }
        ))) if lock_id == "missing"
    ));
}

#[test]
fn explicit_lock_tx_type_has_no_implicit_timeout_variant() {
    let AccountTx::HtlcLock(HtlcLockTx { delivery_mode, .. }) = lock_tx(HASHLOCK, 1.into()) else {
        unreachable!("literal HTLC lock")
    };
    assert_eq!(delivery_mode, None);
}

#[test]
fn context_required_transitions_never_run_against_a_fake_zero_clock() {
    let error =
        SequentialAccountEngine::apply(&left_base(100), Side::Left, &lock_tx(HASHLOCK, 1.into()))
            .err()
            .expect("context-free HTLC must fail");
    assert_eq!(
        error,
        TransitionError::ExecutionContextRequired("htlc_lock")
    );
}

#[test]
fn restored_htlc_full_uint256_matches_admission_for_both_directions() {
    let maximum = (BigInt::from(1) << 256_usize) - 1_u8;
    for side in [Side::Left, Side::Right] {
        let restore = |amount| {
            xln_rscore_engine::HtlcLock::restore(
                HASHLOCK.into(),
                HtlcHashlock::parse(HASHLOCK).expect("hash"),
                2000.into(),
                20,
                amount,
                common::token(1),
                side,
                1,
                1000,
                None,
            )
        };
        assert_eq!(
            restore(maximum.clone())
                .expect("restore full asset lock")
                .amount(),
            &maximum
        );
        for invalid in [BigInt::from(0), BigInt::from(-1), &maximum + 1_u8] {
            assert!(restore(invalid).is_err());
        }
    }
}

#[test]
fn lock_timelock_beyond_the_safe_integer_ms_domain_is_a_typed_rejection() {
    // Parity: apply-account-tx-result.test.ts (TS validateHtlcLock). The TS
    // ProofBody deadline is a safe-integer second; Rust accepted a larger
    // timelock and the TS receiver threw while building the dispute proof.
    let base = left_base(100);
    let with_timelock = |timelock: u64| {
        let mut tx = lock_tx(HASHLOCK, 10.into());
        let AccountTx::HtlcLock(lock) = &mut tx else {
            unreachable!("fixture is an HTLC lock")
        };
        lock.timelock = BigInt::from(timelock);
        tx
    };
    assert_eq!(
        rejected_message(
            &base,
            Side::Left,
            &with_timelock(9_007_199_254_740_992),
            1_000,
            10
        ),
        (
            "ACCOUNT_TX_VALIDATION".to_string(),
            "Timelock 9007199254740992 exceeds maximum 9007199254740991".to_string()
        )
    );
    let at_maximum = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &with_timelock(87_441_000),
        &execution_context(1_000, 10),
    )
    .expect("maximum timelock");
    assert_eq!(at_maximum.verdict(), &AccountVerdict::Applied);
    let over_horizon = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &with_timelock(87_441_001),
        &execution_context(1_000, 10),
    )
    .unwrap();
    assert!(matches!(
        over_horizon.verdict(),
        AccountVerdict::Rejected(_)
    ));
}

#[test]
fn fixpay_6_ten_year_timelock_cannot_hold_hub_capacity() {
    let base = left_base(100);
    let mut tx = lock_tx(HASHLOCK, 10.into());
    let AccountTx::HtlcLock(lock) = &mut tx else {
        unreachable!()
    };
    lock.timelock = 315_360_000_000_u64.into();
    let result = SequentialAccountEngine::apply_with_context(
        &base,
        Side::Left,
        &tx,
        &execution_context(1_000, 10),
    )
    .unwrap();
    assert!(matches!(result.verdict(), AccountVerdict::Rejected(_)));
    assert!(result.candidate().is_none());
}
