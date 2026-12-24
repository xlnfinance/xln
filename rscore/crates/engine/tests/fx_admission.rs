//! FX-1/FX-2 admission parity (proofs/fixes.md, decisions D2/D3).
//!
//! Verdict mapping to the TypeScript twin
//! (core/__tests__/proofs/fx-admission.test.ts) — same accept/reject
//! classification per case, different transport for the same verdict:
//!
//! - local admission: malformed fields retain their exact typed error and leave
//!   the mempool unchanged; FX-2 lending is now inside the production profile
//!   (9acd5e3e6 completed the overdue-loan settlement), so both engines admit
//!   every lending kind and the profile exclusion set is empty in both.
//! - incoming peer frame: `apply_incoming_frame` returns `Rejected` whose
//!   reason carries the same message as TypeScript before signature work or
//!   replay; a lending frame now passes the profile check and is judged on its
//!   own semantics.
//! - boundary accept (policyVersion 0 and MAX): both engines admit; the
//!   golden `matches_typescript_rebalance_policy_bytes_and_hashes` in
//!   consensus/frame/hash.rs already pins MAX hashing identically.

use num_bigint::BigInt;
use xln_rscore_engine::{
    AccountConsensus, AccountDisputeConfig, AccountDomain, AccountFrame, AccountIdentity,
    AccountReplica, AccountState, AccountTx, BoardDelays, CanonicalValue, DeliveryMode, Delta,
    DepositoryAddress, EntityId, HtlcHashlock, HtlcLockTx, IncomingFrame, IncomingOutcome,
    MAX_POLICY_VERSION, ProposalOutcome, ReceiverClock, SigningIdentity, TokenId, WatchSeed,
    apply_incoming_frame, canonical_tx_value, propose_account_frame,
};

const CLOCK: ReceiverClock = ReceiverClock {
    entity_timestamp: 1_700_000_000_010,
    finalized_j_height: 7,
};

const SEED: &str = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";

struct Party {
    account: AccountConsensus,
    identity: SigningIdentity,
    entity_id: EntityId,
}

fn entity_hex(bytes: &[u8; 32]) -> String {
    use std::fmt::Write as _;
    let mut output = String::with_capacity(66);
    output.push_str("0x");
    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn account_state(left: &EntityId, right: &EntityId) -> AccountState {
    let domain = AccountDomain::new(
        31_337,
        DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
    )
    .expect("domain");
    let identity = AccountIdentity::new(
        domain,
        left.clone(),
        right.clone(),
        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
    )
    .expect("identity");
    let delta = Delta::new(
        TokenId::new(1).expect("token"),
        BigInt::from(1_000_000),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(500_000),
        BigInt::from(500_000),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(0),
        BigInt::from(0),
    )
    .expect("delta");
    AccountState::new(
        identity,
        AccountDisputeConfig::new(10, 10).expect("dispute config"),
        vec![delta],
    )
    .expect("state")
}

fn parties() -> (Party, Party) {
    let first = SigningIdentity::lazy_from_seed(SEED, "1", 1, 1, BoardDelays::default())
        .expect("identity 1");
    let second = SigningIdentity::lazy_from_seed(SEED, "2", 1, 1, BoardDelays::default())
        .expect("identity 2");
    let first_entity = EntityId::parse(&entity_hex(first.entity_id())).expect("entity 1");
    let second_entity = EntityId::parse(&entity_hex(second.entity_id())).expect("entity 2");
    let (left_entity, right_entity, left_identity, right_identity) =
        if first_entity.to_string() < second_entity.to_string() {
            (first_entity, second_entity, first, second)
        } else {
            (second_entity, first_entity, second, first)
        };
    let state = account_state(&left_entity, &right_entity);
    (
        Party {
            account: AccountConsensus::new(
                AccountReplica::new(left_entity.clone(), state.clone()).expect("left replica"),
            ),
            identity: left_identity,
            entity_id: left_entity,
        },
        Party {
            account: AccountConsensus::new(
                AccountReplica::new(right_entity.clone(), state).expect("right replica"),
            ),
            identity: right_identity,
            entity_id: right_entity,
        },
    )
}

fn market() -> std::sync::Arc<xln_rscore_engine::SwapMarketPolicy> {
    std::sync::Arc::default()
}

fn rebalance_policy(policy_version: u64) -> AccountTx {
    AccountTx::RebalancePolicy {
        notice_period_seconds: None,
        token_id: 1,
        policy_version,
        base_fee: BigInt::from(1),
        liquidity_fee_bps: BigInt::from(375),
        gas_fee: BigInt::from(1),
    }
}

fn set_credit_limit(amount: i64) -> AccountTx {
    AccountTx::SetCreditLimit {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(amount),
    }
}

fn htlc_lock(byte: u8) -> AccountTx {
    let hex_byte = format!("{byte:02x}");
    let lock_id = format!("0x{}", hex_byte.repeat(32));
    AccountTx::HtlcLock(HtlcLockTx {
        lock_id: lock_id.clone(),
        hashlock: HtlcHashlock::parse(&lock_id).expect("hashlock"),
        timelock: BigInt::from(1_700_000_900_000_u64),
        reveal_before_height: 100,
        amount: BigInt::from(50),
        token_id: TokenId::new(1).expect("token"),
        delivery_mode: None,
        envelope: None,
    })
}

fn extended_transactions() -> Vec<(&'static str, AccountTx)> {
    let token = TokenId::new(1).expect("token");
    vec![
        (
            "lending_fund",
            AccountTx::LendingFund {
                position_id: "position-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                lender_entity_id: "0xlender".to_string(),
                token_id: token,
                amount: BigInt::from(10),
                term_id: xln_rscore_engine::LendingTermId::OneDay,
                interest_bps: 100,
            },
        ),
        (
            "lending_borrow_request",
            AccountTx::LendingBorrowRequest {
                request_id: "request-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                borrower_entity_id: "0xborrower".to_string(),
                token_id: token,
                amount: BigInt::from(10),
                term_id: xln_rscore_engine::LendingTermId::OneDay,
                max_interest_bps: 100,
                expires_at: 5_000,
                max_late_ms: 86_400_000,
            },
        ),
        (
            "lending_repay",
            AccountTx::LendingRepay {
                loan_id: "loan-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                borrower_entity_id: "0xborrower".to_string(),
                token_id: token,
                amount: BigInt::from(10),
                claim_hash: format!("0x{}", "cc".repeat(32)),
            },
        ),
        (
            "lending_disburse",
            AccountTx::LendingDisburse {
                loan_id: "loan-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                borrower_entity_id: "0xborrower".to_string(),
                token_id: token,
                amount: BigInt::from(10),
                term_id: xln_rscore_engine::LendingTermId::OneDay,
                interest_bps: 100,
                request_id: "request-1".to_string(),
                max_interest_bps: 100,
                expires_at: 5_000,
                max_late_ms: 86_400_000,
                late_ms: 0,
            },
        ),
        (
            "lending_close_request",
            AccountTx::LendingCloseRequest {
                position_id: "position-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                lender_entity_id: "0xlender".to_string(),
            },
        ),
        (
            "lending_close_payout",
            AccountTx::LendingClosePayout {
                position_id: "position-1".to_string(),
                hub_entity_id: "0xhub".to_string(),
                lender_entity_id: "0xlender".to_string(),
                token_id: token,
                amount: BigInt::from(10),
            },
        ),
    ]
}

fn payment(from: &EntityId, to: &EntityId, amount: i64) -> AccountTx {
    AccountTx::DirectPayment {
        token_id: TokenId::new(1).expect("token"),
        amount: BigInt::from(amount),
        forward_amount: None,
        route: vec![to.to_string()],
        description: None,
        from_entity_id: from.to_string(),
        to_entity_id: to.to_string(),
        delivery_mode: DeliveryMode::Direct,
        trusted_gateway_entity_id: None,
    }
}

/// A frame the receiver cannot hash. The Hanko is genuine (over the claimed
/// digest), so the rejection that follows names the transaction itself, not
/// the signature: `AccountFrame::hash` refuses what canonical form cannot
/// express.
fn unhashable_incoming(right: &Party, tx: AccountTx) -> (AccountFrame, [u8; 32]) {
    let frame = AccountFrame {
        height: right.account.current_height() + 1,
        timestamp: CLOCK.entity_timestamp,
        j_height: 7,
        txs: vec![tx],
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: [0x99; 32],
    };
    (frame, [0x77; 32])
}

fn incoming_from_left(
    left: &Party,
    right: &Party,
    tx: AccountTx,
) -> (xln_rscore_engine::AccountInputEnvelope, IncomingFrame) {
    let state = right.account.replica().state();
    let (frame, claimed_digest) = unhashable_incoming(right, tx);
    (
        xln_rscore_engine::AccountInputEnvelope {
            from_entity_id: *left.identity.entity_id(),
            to_entity_id: *right.account.replica().owner().as_bytes(),
            domain: state.identity().domain().clone(),
            dispute_config: state.dispute_config(),
            watch_seed: Some(state.identity().watch_seed().clone()),
        },
        IncomingFrame {
            frame,
            dispute: None,
            state_hash: claimed_digest,
            frame_hanko: Some(
                left.identity
                    .sign_frame(&claimed_digest)
                    .expect("sign claimed digest"),
            ),
            opening_refusal: None,
        },
    )
}

/// The same peer frame, but with the digest the receiver will actually compute,
/// so a hashable transaction reaches replay instead of stopping at the hash.
fn hashed_incoming_from_left(
    left: &Party,
    right: &Party,
    tx: AccountTx,
) -> (xln_rscore_engine::AccountInputEnvelope, IncomingFrame) {
    let (envelope, mut incoming) = incoming_from_left(left, right, tx);
    let digest = incoming.frame.hash().expect("hashable frame");
    incoming.state_hash = digest;
    incoming.frame_hanko = Some(left.identity.sign_frame(&digest).expect("sign digest"));
    (envelope, incoming)
}

#[test]
fn admits_policy_version_at_both_bounds() {
    let (mut left, _right) = parties();
    for version in [0_u64, MAX_POLICY_VERSION] {
        left.account
            .admit_txs(vec![rebalance_policy(version)], "test")
            .unwrap_or_else(|error| panic!("version {version} must admit: {error}"));
    }
    assert_eq!(left.account.mempool().len(), 2);
}

#[test]
fn rejects_out_of_range_policy_version_before_the_mempool() {
    for version in [MAX_POLICY_VERSION + 1, 2_u64.pow(54), u64::MAX] {
        let (mut left, _right) = parties();
        let error = left
            .account
            .admit_txs(vec![rebalance_policy(version)], "test")
            .expect_err("out-of-range policyVersion must not admit");
        assert_eq!(
            error,
            xln_rscore_engine::StateError::PolicyVersionOutOfRange {
                version,
                maximum: MAX_POLICY_VERSION,
            },
            "version {version}"
        );
        assert_eq!(
            error.to_string(),
            format!("ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE:{version}:{MAX_POLICY_VERSION}"),
        );
        assert!(left.account.mempool().is_empty());
    }
}

fn assert_lifecycle_retry_is_idempotent_across_batch_queue_and_pending_frame(lifecycle: AccountTx) {
    let (mut left, _right) = parties();

    let batch = left
        .account
        .admit_txs(vec![lifecycle.clone(), lifecycle.clone()], "test")
        .expect("exact lifecycle retry in one batch");
    assert_eq!((batch.admitted, batch.duplicates), (1, 1));
    assert_eq!(left.account.mempool(), std::slice::from_ref(&lifecycle));

    let queued = left
        .account
        .admit_txs(vec![lifecycle.clone()], "test")
        .expect("exact queued lifecycle retry");
    assert_eq!((queued.admitted, queued.duplicates), (0, 1));
    assert_eq!(left.account.mempool(), std::slice::from_ref(&lifecycle));

    let ProposalOutcome::Proposed(_) = propose_account_frame(
        &mut left.account,
        &left.identity,
        1_700_000_000_000,
        7,
        &market(),
    )
    .expect("propose lifecycle row") else {
        panic!("expected pending lifecycle frame");
    };
    assert!(left.account.mempool().is_empty());

    let pending = left
        .account
        .admit_txs(vec![lifecycle], "test")
        .expect("exact pending-frame lifecycle retry");
    assert_eq!((pending.admitted, pending.duplicates), (0, 1));
    assert!(left.account.mempool().is_empty());
}

#[test]
fn lifecycle_retry_vector_matches_typescript_across_all_queue_locations() {
    for lifecycle in [set_credit_limit(750_000), rebalance_policy(7)] {
        assert_lifecycle_retry_is_idempotent_across_batch_queue_and_pending_frame(lifecycle);
    }
}

#[test]
fn lifecycle_dedupe_keeps_htlc_payment_multiplicity_and_positions() {
    let (mut left, right) = parties();
    let lock = htlc_lock(0x31);
    let payment = payment(&left.entity_id, &right.entity_id, 5);
    let credit = set_credit_limit(750_000);

    let admission = left
        .account
        .admit_txs(
            vec![
                lock.clone(),
                payment.clone(),
                lock.clone(),
                credit.clone(),
                payment.clone(),
                credit.clone(),
            ],
            "test",
        )
        .expect("mixed lifecycle and payment admission");

    assert_eq!((admission.admitted, admission.duplicates), (4, 2));
    assert_eq!(
        left.account.mempool(),
        &[lock, payment.clone(), credit, payment],
    );
}

#[test]
fn direct_payment_admission_preserves_identical_authorized_intents() {
    let (mut left, right) = parties();
    let payment = payment(&left.entity_id, &right.entity_id, 5);
    let admission = left
        .account
        .admit_txs(vec![payment.clone(), payment], "test")
        .expect("separately authorized identical payments");
    assert_eq!((admission.admitted, admission.duplicates), (2, 0));
    assert_eq!(left.account.mempool().len(), 2);
}

#[test]
fn settlement_witnesses_remain_distinct_local_admission_intents() {
    let settlement = |witness: &str| AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            (
                "kind".to_string(),
                CanonicalValue::String("hanko".to_string()),
            ),
            (
                "postProof".to_string(),
                CanonicalValue::Object(vec![(
                    "hanko".to_string(),
                    CanonicalValue::String(witness.to_string()),
                )]),
            ),
            (
                "settlementHanko".to_string(),
                CanonicalValue::String(witness.to_string()),
            ),
        ]),
    };
    let first = settlement("0x11");
    let second = settlement("0x22");
    assert_eq!(
        canonical_tx_value(&first).expect("first frame projection"),
        canonical_tx_value(&second).expect("second frame projection"),
        "post-commit witnesses are deliberately absent from the frame hash",
    );

    let (mut left, _right) = parties();
    let admission = left
        .account
        .admit_txs(vec![first, second], "test")
        .expect("distinct certified settlement envelopes");
    assert_eq!((admission.admitted, admission.duplicates), (2, 0));
    assert_eq!(left.account.mempool().len(), 2);
}

#[test]
fn idempotent_retry_does_not_consume_mempool_capacity() {
    let (mut left, right) = parties();
    let policy = rebalance_policy(9);
    let mut full = Vec::with_capacity(xln_rscore_engine::ACCOUNT_MEMPOOL_SIZE);
    full.push(policy.clone());
    full.extend(
        (1..xln_rscore_engine::ACCOUNT_MEMPOOL_SIZE)
            .map(|amount| payment(&left.entity_id, &right.entity_id, amount as i64)),
    );
    left.account
        .admit_txs(full, "test")
        .expect("fill queue to its exact bound");

    let retry = left
        .account
        .admit_txs(vec![policy], "test")
        .expect("duplicate is removed before the capacity check");
    assert_eq!((retry.admitted, retry.duplicates), (0, 1));
    assert_eq!(
        left.account.mempool().len(),
        xln_rscore_engine::ACCOUNT_MEMPOOL_SIZE,
    );
}

#[test]
fn a_rejected_batch_admits_nothing() {
    let (mut left, right) = parties();
    let error = left
        .account
        .admit_txs(
            vec![
                payment(&left.entity_id, &right.entity_id, 5),
                rebalance_policy(2_u64.pow(54)),
            ],
            "test",
        )
        .expect_err("whole batch must be refused");
    assert!(matches!(
        error,
        xln_rscore_engine::StateError::PolicyVersionOutOfRange { .. }
    ));
    assert!(left.account.mempool().is_empty());
}

#[test]
fn out_of_range_policy_version_reaching_the_hash_is_an_admission_bug() {
    let frame = AccountFrame {
        height: 1,
        timestamp: 1,
        j_height: 0,
        txs: vec![rebalance_policy(MAX_POLICY_VERSION + 1)],
        prev_frame_hash: "genesis".to_string(),
        account_state_root: [0xcd; 32],
    };
    assert_eq!(
        frame.hash().expect_err("must refuse to hash"),
        xln_rscore_engine::StateError::PolicyVersionOutOfRange {
            version: MAX_POLICY_VERSION + 1,
            maximum: MAX_POLICY_VERSION,
        },
    );
}

/// Current lending is admitted to the canonical queue without committing money.
#[test]
fn admits_every_lending_kind_to_the_mempool() {
    for (kind, tx) in extended_transactions() {
        let (mut left, _right) = parties();
        let before = left.account.entity_account_leaf().expect("before leaf");
        left.account
            .admit_txs(vec![tx.clone()], "test")
            .expect(kind);
        assert_eq!(left.account.mempool(), std::slice::from_ref(&tx), "{kind}");
        assert_eq!(
            left.account.entity_account_leaf().expect("after leaf"),
            before,
            "{kind}"
        );
        assert!(xln_rscore_engine::is_frame_hashable(&tx), "{kind}");
    }
}

/// The profile no longer refuses an incoming lending frame, so the peer frame
/// reaches replay and is judged on lending semantics — the same shift as the
/// TypeScript `incoming %s is no longer refused by the admission profile`.
#[test]
fn an_incoming_lending_frame_is_judged_by_lending_semantics_not_the_profile() {
    let (left, mut right) = parties();
    for (kind, tx) in extended_transactions() {
        let before_leaf = right
            .account
            .entity_account_leaf()
            .expect("preflight Account leaf");
        let (envelope, incoming) = hashed_incoming_from_left(&left, &right, tx);
        // Same shape as the TypeScript twin: a sender-caused lending fault is
        // a typed frame rejection that names lending, never the profile and
        // never an engine error that would halt the Runtime.
        let reason = match apply_incoming_frame(
            &mut right.account,
            &right.identity,
            &envelope,
            CLOCK,
            incoming,
            &market(),
            false,
        ) {
            Ok(IncomingOutcome::Rejected { reason }) => reason,
            Ok(outcome) => panic!("{kind} must not be accepted, got {outcome:?}"),
            Err(error) => panic!("{kind} must be a typed rejection, not a halt: {error}"),
        };
        assert!(
            reason.contains("LENDING_"),
            "{kind} must be judged by its lending semantics: {reason}",
        );
        assert_eq!(right.account.current_height(), 0);
        assert!(right.account.mempool().is_empty(), "{kind}");
        assert!(right.account.pending().is_none(), "{kind}");
        assert_eq!(
            right
                .account
                .entity_account_leaf()
                .expect("unchanged Account leaf"),
            before_leaf,
            "{kind}",
        );
    }
}

#[test]
fn an_incoming_frame_with_an_out_of_range_policy_version_is_rejected_before_replay() {
    let (left, mut right) = parties();
    let version = 2_u64.pow(54);
    let (envelope, incoming) = incoming_from_left(&left, &right, rebalance_policy(version));
    let outcome = apply_incoming_frame(
        &mut right.account,
        &right.identity,
        &envelope,
        CLOCK,
        incoming,
        &market(),
        false,
    )
    .expect("a range violation is a rejection, not a fault");
    let IncomingOutcome::Rejected { reason } = outcome else {
        panic!("expected rejection, got {outcome:?}");
    };
    assert_eq!(
        reason,
        format!("ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE:{version}:{MAX_POLICY_VERSION}"),
    );
    assert_eq!(right.account.current_height(), 0);
}

/// A peer chooses both rebalance fees. One above uint256 used to commit and
/// only fail at the Account leaf size limit (ACCOUNT_STATE_LEAF_TOO_LARGE);
/// it is now this frame's typed rejection, as in TypeScript
/// `handleRebalancePolicy`, and the receiver Account is unchanged.
#[test]
fn an_incoming_rebalance_policy_fee_above_uint256_is_a_typed_rejection() {
    let max = (BigInt::from(1) << 256) - 1;
    for (base_fee, gas_fee) in [(&max + 1, BigInt::from(1)), (BigInt::from(1), &max + 1)] {
        let (left, mut right) = parties();
        let tx = AccountTx::RebalancePolicy {
            notice_period_seconds: None,
            token_id: 1,
            policy_version: 1,
            base_fee,
            liquidity_fee_bps: BigInt::from(375),
            gas_fee,
        };
        let (envelope, incoming) = hashed_incoming_from_left(&left, &right, tx);
        let outcome = apply_incoming_frame(
            &mut right.account,
            &right.identity,
            &envelope,
            CLOCK,
            incoming,
            &market(),
            false,
        )
        .expect("oversized fee is a frame rejection, not an engine error");
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason }
                if reason == "ACCOUNT_INPUT_FRAME_GENESIS_INVALID:Frame application failed: rebalance_policy: invalid fee terms for token 1"),
            "{outcome:?}"
        );
        assert_eq!(right.account.current_height(), 0);
    }
}
