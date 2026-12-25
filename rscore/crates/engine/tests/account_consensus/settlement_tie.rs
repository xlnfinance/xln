//! LEFT signs a settlement while RIGHT signs another frame of the same height.
//! Parity target: `core/__tests__/payments/settlement/regressions/settlement-same-height.test.ts`.

use super::*;
use xln_rscore_engine::ConsensusSnapshot;

fn proposed_settlement() -> AccountTx {
    let text = |value: &str| CanonicalValue::String(value.into());
    let number =
        |value| CanonicalValue::Number(xln_rscore_engine::CanonicalNumber::from_u16(value));
    AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            ("kind".into(), text("upsert")),
            ("revision".into(), number(1)),
            (
                "ops".into(),
                CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                    ("type".into(), text("r2r")),
                    ("tokenId".into(), number(1)),
                    ("amount".into(), CanonicalValue::BigInt(10.into())),
                ])]),
            ),
            ("executorIsLeft".into(), CanonicalValue::Bool(false)),
        ]),
    }
}

/// Both frames of the tie. Only `offset` separates the number of LEFT from the agreed one.
fn tie(offset: i64) -> (Party, Party, IncomingFrame, u64) {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    certified_recovery_round(&mut right, &mut left, proposed_settlement());
    let agreed = left.account.next_proof_nonce();
    if offset != 0 {
        let mut snapshot = left.account.consensus_snapshot();
        snapshot.next_proof_nonce = agreed.checked_add_signed(offset).expect("number");
        left.account = restored(&left, snapshot);
    }
    let draft = left.account.settlement_hanko_draft().expect("draft");
    let settlement = draft.settlement_nonce;
    let sign = |hash: [u8; 32]| left.identity.sign_frame(&hash).expect("signature");
    let (settlement_hanko, proof_hanko) = (
        draft.settlement_hash.map(sign),
        draft.dispute_hash.map(sign),
    );
    let signed = xln_rscore_engine::attach_settlement_hanko_witnesses(
        draft,
        settlement_hanko.as_deref(),
        proof_hanko.as_deref(),
    )
    .expect("signed settlement");
    propose_recovery_frame(&mut right, credit_limit_tx(900));
    let frame = propose_recovery_frame(&mut left, signed);
    let incoming = incoming_with_dispute(&frame, &left.identity);
    (left, right, incoming, settlement)
}

fn restored(party: &Party, snapshot: ConsensusSnapshot) -> AccountConsensus {
    AccountConsensus::restore_from_checkpoint(party.account.replica().clone(), snapshot, &market())
        .expect("restart")
}

fn receive(left: &Party, right: &mut Party, incoming: IncomingFrame) -> IncomingOutcome {
    apply_incoming_frame(
        &mut right.account,
        &right.identity,
        left.identity.entity_id(),
        CLOCK,
        incoming,
        &market(),
    )
    .expect("verdict")
}

#[test]
fn a_signed_settlement_beats_an_ordinary_frame_of_right_also_after_a_restart() {
    let mut leaves = Vec::new();
    for restart in [false, true] {
        let (left, mut right, incoming, settlement) = tie(0);
        let own = right.account.dispute().expect("own proof").nonce;
        assert_eq!(
            own, settlement,
            "both numbers come from the same agreed state"
        );
        let used = right.account.next_proof_nonce();
        if restart {
            right.account = restored(&right, right.account.consensus_snapshot());
        }
        let outcome = receive(&left, &mut right, incoming);
        assert!(
            matches!(outcome, IncomingOutcome::Committed { .. }),
            "{outcome:?}"
        );
        assert!(right.account.pending().is_none());
        assert_eq!(right.account.mempool(), [credit_limit_tx(900)]);
        assert!(
            right.account.next_proof_nonce() >= used,
            "a used number never comes back"
        );
        leaves.push(right.account.entity_account_leaf().expect("leaf"));
    }
    assert_eq!(leaves[0], leaves[1]);
}

#[test]
fn another_number_leaves_right_as_it_was() {
    let (left, mut right, incoming, settlement) = tie(1);
    let before = (
        right.account.entity_account_leaf().expect("leaf"),
        right.account.next_proof_nonce(),
        right.account.pending().map(|pending| pending.state_hash),
    );
    let outcome = receive(&left, &mut right, incoming);
    let IncomingOutcome::DisputeRequired { reason, .. } = outcome else {
        panic!("{outcome:?}");
    };
    let expected = format!(
        "SETTLEMENT_HANKO_NONCE_MISMATCH:{settlement}:{}",
        settlement - 1
    );
    assert!(reason.contains(&expected), "{reason}");
    let after = (
        right.account.entity_account_leaf().expect("leaf"),
        right.account.next_proof_nonce(),
        right.account.pending().map(|pending| pending.state_hash),
    );
    assert_eq!(after, before);
}
