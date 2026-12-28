//! Parity target: `core/__tests__/entity/account/refused-frame.test.ts`.

use super::credit_policy::creditor;
use super::*;
use xln_rscore_engine::apply_incoming_ack_frame as apply_exact_incoming_ack_frame;

const START: u64 = CLOCK.entity_timestamp;
/// First receiver clock that refuses terms signed at `START`.
const LATE: u64 = START + xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS + 1;

fn policy(version: u64, fee: i64) -> AccountTx {
    AccountTx::RebalancePolicy {
        token_id: 1,
        policy_version: version,
        base_fee: fee.into(),
        liquidity_fee_bps: 0.into(),
        gas_fee: 0.into(),
        notice_period_seconds: Some(86_400),
    }
}

/// `(proposer, receiver)` behind one committed policy with proof nonces 1 and 2.
fn announced(proposer_is_left: bool) -> (Party, Party) {
    let (left, right) = parties_with_transformer(Some([0x77; 20]));
    let (mut proposer, mut receiver) = if proposer_is_left {
        (left, right)
    } else {
        (right, left)
    };
    certified_recovery_round(&mut proposer, &mut receiver, policy(1, 1));
    (proposer, receiver)
}

fn propose(party: &mut Party, txs: Vec<AccountTx>, at: u64) -> Box<ProposedFrame> {
    party
        .account
        .admit_txs(txs, "refused-frame")
        .expect("admit");
    let outcome = propose_account_frame(&mut party.account, &party.identity, at, 7, &market())
        .expect("propose");
    let ProposalOutcome::Proposed(frame) = outcome else {
        panic!("expected a proposal, got {outcome:?}");
    };
    frame
}

fn receive(party: &mut Party, from: &Party, incoming: IncomingFrame, at: u64) -> IncomingOutcome {
    let clock = ReceiverClock {
        entity_timestamp: at,
        ..CLOCK
    };
    let from = from.identity.entity_id();
    let (account, identity) = (&mut party.account, &party.identity);
    apply_incoming_frame(account, identity, from, clock, incoming, &market()).expect("receive")
}

fn refusal(outcome: IncomingOutcome) -> CounterpartyDispute {
    let IncomingOutcome::Refused { events, proof, .. } = outcome else {
        panic!("expected a refusal, got {outcome:?}");
    };
    let last = events.last().expect("refusal event");
    let text = "⏳ Refused a frame, signed the committed state again: ";
    assert!(last.starts_with(text), "{last}");
    *proof
}

/// The events of an accepted standalone proof, and whether it ended our frame.
fn submit(
    party: &mut Party,
    from: &Party,
    proof: &CounterpartyDispute,
    at: u64,
) -> (Vec<String>, bool) {
    let clock = ReceiverClock {
        entity_timestamp: at,
        ..CLOCK
    };
    let envelope = envelope(&party.account, from.identity.entity_id());
    let outcome =
        apply_standalone_dispute(&mut party.account, &envelope, clock, proof.clone(), None);
    match outcome.expect("standalone verdict") {
        StandaloneInputOutcome::Applied { events } => (events, false),
        StandaloneInputOutcome::Withdrawn { events, .. } => (events, true),
        rejected @ StandaloneInputOutcome::Rejected { .. } => panic!("{rejected:?}"),
    }
}

type Fingerprint = ([u8; 32], u64, Option<[u8; 32]>, Vec<AccountTx>);

fn fingerprint(party: &Party) -> Fingerprint {
    let account = &party.account;
    (
        account.entity_account_leaf().expect("leaf"),
        account.next_proof_nonce(),
        account.pending().map(|pending| pending.state_hash),
        account.mempool().to_vec(),
    )
}

#[test]
fn a_stale_frame_is_withdrawn_by_the_proof_one_nonce_above_it() {
    for proposer_is_left in [true, false] {
        let (mut proposer, mut receiver) = announced(proposer_is_left);
        let stale = propose(&mut proposer, vec![policy(2, 9)], START);
        let stale = incoming_with_dispute(&stale, &proposer.identity);
        let nonce = stale.dispute.as_ref().expect("frame proof").nonce;

        let proof = refusal(receive(&mut receiver, &proposer, stale.clone(), LATE));
        assert_eq!(
            (proof.nonce, proof.proposer_is_left),
            (nonce + 1, proposer_is_left)
        );
        assert_eq!(receiver.account.current_height(), 1);
        // A lost answer goes out once more, byte for byte.
        let after_first = fingerprint(&receiver);
        let again = refusal(receive(&mut receiver, &proposer, stale, LATE + 1));
        assert_eq!(
            (again, fingerprint(&receiver)),
            (proof.clone(), after_first)
        );

        let rollback = "🔄 ROLLBACK: Discarded our frame 2, restored 1/1 txs to mempool";
        assert_eq!(
            submit(&mut proposer, &receiver, &proof, LATE),
            (vec![rollback.into()], true)
        );
        assert_eq!(proposer.account.counterparty_dispute(), Some(&proof));
        let withdrawn = fingerprint(&proposer);
        assert_eq!(
            submit(&mut proposer, &receiver, &proof, LATE),
            (Vec::new(), false)
        );
        assert_eq!(fingerprint(&proposer), withdrawn);

        // The peer's next message carries the same refusal. It adds nothing now and
        // is no conflict.
        let pay = payment(&receiver.entity_id, &proposer.entity_id, 5);
        let mut answered = receiver.account.clone();
        std::mem::swap(&mut answered, &mut receiver.account);
        let reply = propose(&mut receiver, vec![pay], LATE);
        let ack = reply.bundled_ack.clone().expect("bundled ACK");
        let ack = IncomingAck {
            height: ack.height,
            frame_hash: ack.frame_hash,
            frame_hanko: Some(ack.frame_hanko),
            dispute: ack
                .dispute
                .map(|draft| certify_dispute(&receiver.identity, &draft)),
        };
        assert_eq!(ack.dispute.as_ref(), Some(&proof));
        let mut peer = proposer.account.clone();
        let outcome = apply_exact_incoming_ack_frame(
            &mut peer,
            &proposer.identity,
            &envelope(&proposer.account, receiver.identity.entity_id()),
            ReceiverClock {
                entity_timestamp: LATE,
                ..CLOCK
            },
            ack,
            incoming_with_dispute(&reply, &receiver.identity),
            &market(),
            false,
        )
        .expect("ACK and frame");
        assert!(
            matches!(&outcome, AckFrameOutcome::Applied { frame, .. }
                if matches!(**frame, IncomingOutcome::Committed { .. })),
            "{outcome:?}"
        );
        receiver.account = answered;

        // Signed again with a fresh clock, the same terms commit.
        let fresh = propose(&mut proposer, Vec::new(), LATE);
        assert_eq!(fresh.frame.txs, [policy(2, 9)]);
        let fresh = incoming_with_dispute(&fresh, &proposer.identity);
        let outcome = receive(&mut receiver, &proposer, fresh, LATE);
        assert!(
            matches!(outcome, IncomingOutcome::Committed { .. }),
            "{outcome:?}"
        );
    }
}

/// The refused frame and the next committed one share a height and a parent. So once
/// another frame commits, no copy of the refused one is judged again, and one number
/// never signs two states.
#[test]
fn a_copy_after_the_next_commit_gets_no_second_refusal() {
    for proposer_is_left in [true, false] {
        let (mut proposer, mut receiver) = announced(proposer_is_left);
        let stale = propose(&mut proposer, vec![policy(2, 9)], START);
        let stale = incoming_with_dispute(&stale, &proposer.identity);
        let proof = refusal(receive(&mut receiver, &proposer, stale.clone(), LATE));

        let pay = payment(&receiver.entity_id, &proposer.entity_id, 5);
        let next = propose(&mut receiver, vec![pay], LATE);
        assert_eq!(next.frame.height, stale.frame.height);
        assert!(submit(&mut proposer, &receiver, &proof, LATE).1);
        let next = incoming_with_dispute(&next, &receiver.identity);
        let (height, state_hash) = (next.frame.height, next.state_hash);
        let committed = receive(&mut proposer, &receiver, next, LATE);
        let IncomingOutcome::Committed { ack_hanko, .. } = committed else {
            panic!("{committed:?}");
        };
        let ack = proposer
            .account
            .outbound_ack()
            .expect("ACK")
            .dispute
            .clone();
        let ack = ack.map(|draft| certify_dispute(&proposer.identity, &draft));
        let from = proposer.identity.entity_id();
        let outcome = apply_incoming_ack(
            &mut receiver.account,
            from,
            height,
            &state_hash,
            &ack_hanko,
            ack,
        )
        .expect("ACK");
        assert!(
            matches!(outcome, AckOutcome::Committed { .. }),
            "{outcome:?}"
        );

        let before = fingerprint(&receiver);
        for at in [LATE + 1, LATE + 2] {
            let outcome = receive(&mut receiver, &proposer, stale.clone(), at);
            assert!(
                matches!(&outcome, IncomingOutcome::Rejected { reason, .. }
                    if reason.starts_with("ACCOUNT_INPUT_FRAME_HEIGHT_GAP")),
                "{outcome:?}"
            );
            assert_eq!(fingerprint(&receiver), before);
        }

        // A changed peer signs a new late frame and puts its old proof beside it. An
        // answer would sign the new state at a number that already signed the old one.
        let forged = propose(&mut proposer, Vec::new(), START);
        let mut forged = incoming_with_dispute(&forged, &proposer.identity);
        forged.dispute = stale.dispute.clone();
        let known = receiver
            .account
            .counterparty_dispute()
            .expect("proof")
            .nonce;
        let outcome = receive(&mut receiver, &proposer, forged, 2 * LATE);
        if proposer_is_left {
            assert!(
                matches!(outcome, IncomingOutcome::Rejected { .. }),
                "{outcome:?}"
            );
            assert_eq!(fingerprint(&receiver), before);
        } else {
            // LEFT counts above every proof of RIGHT, whatever RIGHT puts beside its frame.
            assert_eq!(refusal(outcome).nonce, known + 1);
        }
    }
}

/// The peer's message with its next frame and the ACK that this frame carries.
fn receive_with_ack(
    party: &mut Party,
    from: &Party,
    sent: &ProposedFrame,
    change: impl FnOnce(&mut IncomingAck),
) -> AckFrameOutcome {
    let ack = sent.bundled_ack.clone().expect("bundled ACK");
    let mut ack = IncomingAck {
        height: ack.height,
        frame_hash: ack.frame_hash,
        frame_hanko: Some(ack.frame_hanko),
        dispute: ack
            .dispute
            .map(|draft| certify_dispute(&from.identity, &draft)),
    };
    change(&mut ack);
    let envelope = envelope(&party.account, from.identity.entity_id());
    apply_exact_incoming_ack_frame(
        &mut party.account,
        &party.identity,
        &envelope,
        ReceiverClock {
            entity_timestamp: LATE,
            ..CLOCK
        },
        ack,
        incoming_with_dispute(sent, &from.identity),
        &market(),
        false,
    )
    .expect("ACK and frame")
}

/// The refusal is lost and the refuser signs the first step of a settlement, which
/// counts from it. The ACK of that frame carries the refusal, so RIGHT drops its own
/// frame first and then takes the step. LEFT proposed the head itself and signs it
/// again; a Hanko of anything else is no ACK.
#[test]
fn the_next_frame_carries_a_lost_refusal() {
    for left_proposed_head in [true, false] {
        let (mut right, mut left) = announced(false);
        if left_proposed_head {
            certified_recovery_round(&mut left, &mut right, settlement_upsert());
            assert!(left.account.outbound_ack().is_none());
        } else {
            certified_recovery_round(&mut right, &mut left, settlement_upsert());
        }
        let stale = propose(&mut right, vec![policy(2, 9)], START);
        let stale_hash = stale.state_hash;
        let stale = incoming_with_dispute(&stale, &right.identity);
        let lost = refusal(receive(&mut left, &right, stale, LATE));
        let head = left
            .account
            .outbound_ack()
            .expect("ACK of the head")
            .clone();
        assert_eq!(
            Some(head.frame_hash),
            left.account.current().map(|now| now.state_hash)
        );
        let step = own_settlement_proof(&left);
        let mut step = propose(&mut left, vec![step], LATE);

        let before = fingerprint(&right);
        for other in [stale_hash, [0x11; 32]] {
            let hanko = left.identity.sign_frame(&other).expect("Hanko");
            let outcome = receive_with_ack(&mut right, &left, &step, |ack| {
                ack.frame_hanko = Some(hanko);
            });
            assert!(
                matches!(outcome, AckFrameOutcome::Rejected { .. }),
                "{outcome:?}"
            );
            assert_eq!(fingerprint(&right), before);
        }

        // The refusal stands even when the frame that carries it is rejected.
        step.frame.timestamp = LATE + 2 * xln_rscore_engine::ACCOUNT_NETWORK_ALLOWANCE_MS;
        let kept = right.account.clone();
        let outcome = receive_with_ack(&mut right, &left, &step, |_| {});
        assert!(
            matches!(&outcome, AckFrameOutcome::Applied { ack, frame }
                if matches!(**ack, AckOutcome::Withdrawn { .. })
                    && matches!(**frame, IncomingOutcome::Rejected { .. })),
            "{outcome:?}"
        );
        assert!(right.account.pending().is_none());
        right.account = kept;
        step.frame.timestamp = LATE;

        let outcome = receive_with_ack(&mut right, &left, &step, |ack| {
            assert_eq!(ack.dispute.as_ref(), Some(&lost));
        });
        assert!(
            matches!(&outcome, AckFrameOutcome::Applied { ack, frame }
                if matches!(**ack, AckOutcome::Withdrawn { .. })
                    && matches!(**frame, IncomingOutcome::Committed { .. })),
            "{outcome:?}"
        );
        assert!(right.account.pending().is_none());
        assert_eq!(right.account.mempool(), [policy(2, 9)]);
    }
}

/// Signing a refused frame again at once would be refused again, at network speed.
#[test]
fn a_fresh_frame_waits_for_the_next_resend() {
    let (mut proposer, mut receiver) = announced(true);
    let frame = propose(&mut proposer, vec![policy(2, 9)], START);
    let frame = incoming_with_dispute(&frame, &proposer.identity);
    let proof = refusal(receive(&mut receiver, &proposer, frame, LATE));
    let before = fingerprint(&proposer);
    let waits = "⏳ Frame 2 refused while fresh: the clocks disagree, waiting for the next resend";
    assert_eq!(
        submit(&mut proposer, &receiver, &proof, START + 9_999),
        (vec![waits.into()], false)
    );
    assert_eq!(fingerprint(&proposer), before);
    submit(&mut proposer, &receiver, &proof, START + 10_000);
    assert!(proposer.account.pending().is_none());
}

/// The refused frame is never replayed, so its nonce is only a claim.
#[test]
fn one_frame_cannot_spend_the_nonces_of_the_account() {
    let (mut proposer, mut receiver) = announced(true);
    let frame = propose(&mut proposer, vec![policy(2, 9)], START);
    let mut frame = incoming_with_dispute(&frame, &proposer.identity);
    let highest = receiver.account.next_proof_nonce() + 1_000;
    for (nonce, refused) in [(highest + 1, false), (highest, true)] {
        let claimed = frame.dispute.as_mut().expect("frame proof");
        claimed.nonce = nonce;
        resign_dispute(&receiver.account, &proposer.identity, claimed);
        let before = fingerprint(&receiver);
        let outcome = receive(&mut receiver, &proposer, frame.clone(), LATE);
        if refused {
            assert_eq!(refusal(outcome).nonce, nonce + 1);
        } else {
            assert!(
                matches!(outcome, IncomingOutcome::Rejected { .. }),
                "{outcome:?}"
            );
            assert_eq!(fingerprint(&receiver), before);
        }
    }
}

#[test]
fn terms_a_clock_can_refuse_never_share_a_frame_with_other_work() {
    let (mut left, mut right) = announced(true);
    let pay = payment(&left.entity_id, &right.entity_id, 3);
    let queue = vec![pay.clone(), policy(2, 9), policy(3, 9), pay.clone()];
    left.account
        .admit_txs(queue, "refused-frame")
        .expect("admit");
    let mut order = Vec::new();
    while !left.account.mempool().is_empty() {
        let proposed = propose(&mut left, Vec::new(), START);
        order.push(
            proposed
                .frame
                .txs
                .iter()
                .map(AccountTx::wire_name)
                .collect::<Vec<_>>(),
        );
        let mut mixed = proposed.frame.clone();
        mixed.txs = vec![pay.clone(), policy(4, 9)];
        let outcome = receive(&mut right, &left, signed_by_left(&left, mixed), START);
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason } if reason
                == "ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:CLOCK_REFUSABLE_TX_NOT_ISOLATED: direct_payment,rebalance_policy"),
            "{outcome:?}"
        );
        let frame = incoming_with_dispute(&proposed, &left.identity);
        let outcome = receive(&mut right, &left, frame, START);
        let IncomingOutcome::Committed {
            ack_hanko,
            ack_dispute: Some(draft),
            ..
        } = outcome
        else {
            panic!("expected a commit, got {outcome:?}");
        };
        apply_incoming_ack(
            &mut left.account,
            right.identity.entity_id(),
            proposed.frame.height,
            &proposed.state_hash,
            &ack_hanko,
            Some(certify_dispute(&right.identity, &draft)),
        )
        .expect("ACK");
    }
    assert_eq!(
        order,
        [
            vec!["direct_payment"],
            vec!["rebalance_policy"; 2],
            vec!["direct_payment"]
        ]
    );
}

/// LEFT must not replace its own frame as an answer to F: RIGHT may already have
/// accepted it, so a second LEFT frame would never commit.
#[test]
fn left_keeps_its_own_frame_and_ignores_the_stale_frame_of_right() {
    let (mut right, mut left) = announced(false);
    let stale = propose(&mut right, vec![policy(2, 9)], START);
    let pay = payment(&left.entity_id, &right.entity_id, 5);
    propose(&mut left, vec![pay], START);
    let before = fingerprint(&left);
    let stale = incoming_with_dispute(&stale, &right.identity);
    let outcome = receive(&mut left, &right, stale, LATE);
    assert!(
        matches!(outcome, IncomingOutcome::CollisionIgnored { .. }),
        "{outcome:?}"
    );
    assert_eq!(fingerprint(&left), before);
}

/// A policy frame of LEFT came too late for RIGHT, which has a payment in flight.
struct Crossed {
    left: Party,
    right: Party,
    stale: IncomingFrame,
    payment: IncomingFrame,
    refusal: CounterpartyDispute,
}

fn crossed() -> Crossed {
    let (mut left, mut right) = announced(true);
    let stale = propose(&mut left, vec![policy(2, 9)], START);
    let stale = incoming_with_dispute(&stale, &left.identity);
    let pay = payment(&right.entity_id, &left.entity_id, 5);
    let payment = propose(&mut right, vec![pay], START);
    let payment = incoming_with_dispute(&payment, &right.identity);
    let refusal = refusal(receive(&mut right, &left, stale.clone(), LATE));
    Crossed {
        left,
        right,
        stale,
        payment,
        refusal,
    }
}

const ROLLED_BACK: &str = "🔄 ROLLBACK: Discarded our frame 2, restored 1/1 txs to mempool";

/// LEFT may enforce the frame that RIGHT signed, so only a proof of LEFT above the
/// refusal ends it. Here LEFT has no frame of its own and signs the old state again.
#[test]
fn right_keeps_its_frame_until_left_signs_above_the_refusal() {
    let Crossed {
        mut left,
        mut right,
        stale,
        payment,
        refusal: first,
    } = crossed();
    let pending = right.account.pending().expect("kept payment");
    assert_eq!(pending.state_hash, payment.state_hash);
    let kept_proof = pending.proposal_dispute().expect("kept proof");
    assert!(kept_proof.hanko.is_some());
    // The kept frame must not lend its Hanko to the newer proof.
    let own = right.account.dispute().expect("refusal draft");
    assert_eq!((own.hash, &own.hanko), (first.hash, &None));
    let before = fingerprint(&right);
    let repeated = refusal(receive(&mut right, &left, stale, LATE + 1));
    assert_eq!((&repeated, fingerprint(&right)), (&first, before));

    assert!(submit(&mut left, &right, &first, LATE).1);
    let above = refusal(receive(&mut left, &right, payment.clone(), START));
    assert_eq!(
        (above.nonce, above.proposer_is_left),
        (first.nonce + 1, false)
    );
    assert_eq!(refusal(receive(&mut left, &right, payment, START)), above);
    // No age rule: the frame is dead, whatever the clocks say.
    let withdrawn = submit(&mut right, &left, &above, START);
    assert_eq!(withdrawn, (vec![ROLLED_BACK.into()], true));
    let fresh = propose(&mut right, Vec::new(), LATE);
    assert_eq!(fresh.frame.txs[0].wire_name(), "direct_payment");
    let fresh = incoming_with_dispute(&fresh, &right.identity);
    let outcome = receive(&mut left, &right, fresh, LATE);
    assert!(
        matches!(outcome, IncomingOutcome::Committed { .. }),
        "{outcome:?}"
    );
}

/// The frame that LEFT signs again carries a proof above the refusal and wins the
/// height. Without that proof LEFT could still enforce what RIGHT signed.
#[test]
fn only_a_frame_with_a_higher_proof_replaces_ours_below_a_refusal() {
    for proven in [true, false] {
        let Crossed {
            mut left,
            mut right,
            refusal: first,
            ..
        } = crossed();
        submit(&mut left, &right, &first, LATE);
        let fresh = propose(&mut left, Vec::new(), LATE);
        let mut fresh = incoming_with_dispute(&fresh, &left.identity);
        if !proven {
            fresh.dispute = None;
        }
        match receive(&mut right, &left, fresh, LATE) {
            IncomingOutcome::Committed { rolled_back, .. } => {
                assert!(proven);
                assert_eq!(rolled_back.expect("our payment").event(), ROLLED_BACK);
            }
            IncomingOutcome::DisputeRequired { reason, .. } => {
                assert!(!proven);
                let nonce = first.nonce;
                assert_eq!(
                    reason,
                    format!("DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce={nonce}")
                );
                assert!(right.account.pending().is_some());
            }
            outcome => panic!("{outcome:?}"),
        }
    }
}

/// Both frames leave one proof body. Signed no higher than the old state, the frame
/// of LEFT would let it dispute with that old state.
#[test]
fn the_same_state_under_a_weaker_proof_never_replaces_our_frame() {
    let (mut left, mut right) = announced(true);
    let ours = propose(&mut right, vec![policy(1, 3)], START);
    let own_nonce = ours.dispute.as_ref().expect("our proof").nonce;
    let theirs = propose(&mut left, vec![policy(2, 9)], START);
    let mut theirs = incoming_with_dispute(&theirs, &left.identity);
    for (nonce, replaces) in [(own_nonce - 1, false), (own_nonce, true)] {
        let proof = theirs.dispute.as_mut().expect("their proof");
        assert_eq!(
            proof.proof_body_hash,
            ours.dispute.as_ref().expect("our proof").proof_body_hash
        );
        proof.nonce = nonce;
        resign_dispute(&right.account, &left.identity, proof);
        let outcome = receive(&mut right, &left, theirs.clone(), START);
        assert_eq!(
            matches!(outcome, IncomingOutcome::Committed { .. }),
            replaces,
            "{outcome:?}"
        );
    }
}

/// LEFT holds our newer Hanko for the old state. A commit of the payment would let
/// it dispute with that state against our older proof.
#[test]
fn no_ack_commits_a_frame_below_our_refusal() {
    let Crossed {
        left,
        mut right,
        payment,
        refusal: first,
        ..
    } = crossed();
    let hanko = left.identity.sign_frame(&payment.state_hash).expect("ACK");
    let mut own = payment.dispute.expect("payment proof");
    own.nonce = first.nonce + 1;
    resign_dispute(&right.account, &left.identity, &mut own);
    let before = fingerprint(&right);
    for proof in [None, Some(own)] {
        let outcome = apply_incoming_ack(
            &mut right.account,
            left.identity.entity_id(),
            2,
            &payment.state_hash,
            &hanko,
            proof,
        )
        .expect("ACK verdict");
        assert!(
            matches!(&outcome, AckOutcome::Rejected { reason }
                if reason == "ACK_FOR_FRAME_BELOW_OWN_REFUSAL"),
            "{outcome:?}"
        );
        assert_eq!(fingerprint(&right), before);
    }
}

/// LEFT could submit the settlement and then dispute with the old balances that a
/// refusal signs above it.
#[test]
fn right_never_signs_the_old_state_above_its_settlement_hanko() {
    let (mut left, mut right) = announced(true);
    certified_recovery_round(&mut left, &mut right, settlement_upsert());
    let first = own_settlement_proof(&left);
    certified_recovery_round(&mut left, &mut right, first);
    let draft = right.account.settlement_hanko_draft().expect("draft");
    let sign = |hash: [u8; 32]| right.identity.sign_frame(&hash).expect("signature");
    let settlement = sign(
        draft
            .settlement_hash
            .expect("RIGHT releases the settlement"),
    );
    let proof = draft.dispute_hash.map(sign);
    let release = xln_rscore_engine::attach_settlement_hanko_witnesses(
        draft,
        Some(&settlement),
        proof.as_deref(),
    )
    .expect("signed settlement");
    propose(&mut right, vec![release], START);
    // An honest LEFT signs no terms now. A lying one puts old terms into another frame.
    let claim = deferred_j_claim(&left.entity_id, &right.entity_id);
    let stale = propose(&mut left, vec![claim], START);
    let mut stale = incoming_with_dispute(&stale, &left.identity);
    stale.frame.txs = vec![policy(2, 9)];
    stale.state_hash = stale.frame.hash().expect("frame hash");
    stale.frame_hanko = Some(left.identity.sign_frame(&stale.state_hash).expect("sign"));
    let before = fingerprint(&right);
    let outcome = receive(&mut right, &left, stale, LATE);
    assert!(
        matches!(&outcome, IncomingOutcome::Rejected { reason }
            if reason.starts_with("ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:")),
        "{outcome:?}"
    );
    assert_eq!(fingerprint(&right), before);
}

/// The first step hands over nothing to submit, so RIGHT answers, above the dispute
/// proof that the step carries. Repeats raise no number. LEFT withdraws its frame.
#[test]
fn right_refuses_above_the_dispute_proof_of_its_first_settlement_step() {
    let (mut left, mut right) = announced(true);
    certified_recovery_round(&mut left, &mut right, settlement_upsert());
    let step = own_settlement_proof(&right);
    let step = propose(&mut right, vec![step], START);
    let step = incoming_with_dispute(&step, &right.identity);
    let stale = propose(&mut left, vec![policy(2, 9)], START);
    let stale = incoming_with_dispute(&stale, &left.identity);
    let nonce = stale.dispute.as_ref().expect("proof").nonce;
    let answer = refusal(receive(&mut right, &left, stale.clone(), LATE));
    assert_eq!(answer.nonce, nonce + 2);
    let before = fingerprint(&right);
    for _ in 0..3 {
        assert_eq!(
            refusal(receive(&mut right, &left, stale.clone(), LATE)),
            answer
        );
        assert_eq!(fingerprint(&right), before);
    }
    assert!(submit(&mut left, &right, &answer, LATE).1);
    assert!(left.account.pending().is_none());

    // LEFT has no frame of its own to send. It refuses the step that RIGHT sends behind
    // its answer, and that frees RIGHT to sign the step again above both.
    let freed = refusal(receive(&mut left, &right, step, LATE));
    assert_eq!(freed.nonce, answer.nonce + 1);
    assert!(submit(&mut right, &left, &freed, LATE).1);
    assert!(right.account.pending().is_none());
    assert!(
        right
            .account
            .stale_settlement_hanko()
            .expect("stale check")
            .is_some()
    );
    right
        .account
        .drop_stale_settlement_hankos()
        .expect("drop stale hankos");
    assert!(right.account.mempool().is_empty());
    let again = own_settlement_proof(&right);
    let again = propose(&mut right, vec![again], LATE);
    let again = incoming_with_dispute(&again, &right.identity);
    let outcome = receive(&mut left, &right, again, LATE);
    assert!(
        matches!(outcome, IncomingOutcome::Committed { .. }),
        "{outcome:?}"
    );
}

/// RIGHT refused first and signed its step above the refusal. A repeat gets that same
/// refusal, below the step, and LEFT withdraws its frame by it.
#[test]
fn a_repeat_below_a_first_settlement_step_gets_the_first_refusal_again() {
    let (mut left, mut right) = announced(true);
    certified_recovery_round(&mut left, &mut right, settlement_upsert());
    let stale = propose(&mut left, vec![policy(2, 9)], START);
    let stale = incoming_with_dispute(&stale, &left.identity);
    let lost = refusal(receive(&mut right, &left, stale.clone(), LATE));
    let step = own_settlement_proof(&right);
    propose(&mut right, vec![step], LATE);
    let before = fingerprint(&right);
    assert_eq!(refusal(receive(&mut right, &left, stale, LATE)), lost);
    assert_eq!(fingerprint(&right), before);
    assert!(submit(&mut left, &right, &lost, LATE).1);
}

/// An old copy is refused again. That must never take the nonce of a frame that the
/// peer has signed in the meantime: neither proof would beat the other.
#[test]
fn an_old_copy_never_takes_the_nonce_of_the_next_frame() {
    let Crossed {
        mut left,
        mut right,
        stale,
        payment,
        refusal: first,
    } = crossed();
    assert!(submit(&mut left, &right, &first, LATE).1);
    let second = refusal(receive(&mut left, &right, payment.clone(), LATE));
    assert!(submit(&mut right, &left, &second, LATE).1);
    // LEFT: RIGHT repeats its first refusal and signs nothing above it.
    let before = fingerprint(&right);
    assert_eq!(refusal(receive(&mut right, &left, stale, LATE)), first);
    assert_eq!(fingerprint(&right), before);

    let fresh = propose(&mut left, Vec::new(), LATE);
    let fresh = incoming_with_dispute(&fresh, &left.identity);
    let proof = fresh.dispute.clone().expect("fresh proof");
    let third = refusal(receive(&mut right, &left, fresh, LATE + 30_001));
    assert_eq!(third.nonce, proof.nonce + 1);
    assert!(submit(&mut left, &right, &third, LATE + 30_001).1);
    // RIGHT: a payment signed before the latest refusal of LEFT is refused too,
    // however small its nonce is, and never disputed.
    let again = refusal(receive(&mut left, &right, payment, LATE + 30_001));
    assert_eq!(again.nonce, third.nonce + 1);
}

fn forged(by: &Party, body: [u8; 32], nonce: u64, proposer_is_left: bool) -> CounterpartyDispute {
    let mut proof = CounterpartyDispute {
        hanko: None,
        hash: [0; 32],
        proof_body_hash: body,
        nonce,
        proposer_is_left,
    };
    resign_dispute(&by.account, &by.identity, &mut proof);
    proof
}

fn refused_proof(party: &mut Party, from: &Party, proof: CounterpartyDispute) -> String {
    let before = fingerprint(party);
    let envelope = envelope(&party.account, from.identity.entity_id());
    let outcome = apply_standalone_dispute(&mut party.account, &envelope, CLOCK, proof, None);
    let StandaloneInputOutcome::Rejected { reason } = outcome.expect("standalone verdict") else {
        panic!("expected a rejection");
    };
    assert_eq!(fingerprint(party), before);
    reason
}

/// Counterexample: a peer signs the committed state at the last nonce. We can answer
/// once; the next frame, sent without any proof, halts our Runtime.
#[test]
fn a_peer_cannot_spend_the_nonces_of_its_account_with_one_proof() {
    let (mut left, right) = announced(true);
    let body = left.account.dispute().expect("proof").proof_body_hash;
    for nonce in [9_007_199_254_740_991 - 3, 5_000] {
        let proof = forged(&right, body, nonce, false);
        let reason = refused_proof(&mut left, &right, proof);
        assert!(
            reason.contains("DISPUTE_HANKO_NONCE_SKIPS_AHEAD"),
            "{reason}"
        );
    }
}

/// Counterexample: the peer refuses F, then signs the state of the dropped F. Stored
/// as our exit proof, it would let a later frame that reaches the same state commit
/// below our own Hanko on the old one.
#[test]
fn a_proof_of_a_dropped_frame_never_replaces_the_committed_state() {
    let (mut left, mut right) = announced(true);
    let pay = payment(&right.entity_id, &left.entity_id, 200);
    certified_recovery_round(&mut right, &mut left, pay);
    let fund = AccountTx::LendingFund {
        position_id: "lend-1111111111111111".into(),
        hub_entity_id: right.entity_id.as_hex(),
        lender_entity_id: left.entity_id.as_hex(),
        token_id: TokenId::new(1).expect("token"),
        amount: 100.into(),
        term_id: xln_rscore_engine::LendingTermId::OneDay,
        interest_bps: 500,
    };
    let frame = propose(&mut left, vec![fund], START);
    let dropped = frame.dispute.clone().expect("frame proof").proof_body_hash;
    let frame = incoming_with_dispute(&frame, &left.identity);
    let first = refusal(receive(&mut right, &left, frame, LATE));
    assert_ne!(first.proof_body_hash, dropped);
    assert!(submit(&mut left, &right, &first, LATE).1);
    let proof = forged(&right, dropped, first.nonce + 1, false);
    let reason = refused_proof(&mut left, &right, proof);
    assert!(
        reason.contains("DISPUTE_HANKO_PROOFBODY_MISMATCH"),
        "{reason}"
    );
}

/// `(saver, bank, deposit)`, with money of the saver behind two committed frames.
fn saver_and_bank(saver_is_left: bool) -> (Party, Party, AccountTx) {
    let (mut saver, mut bank) = announced(saver_is_left);
    let pay = payment(&bank.entity_id, &saver.entity_id, 200);
    certified_recovery_round(&mut bank, &mut saver, pay);
    let fund = AccountTx::LendingFund {
        position_id: "lend-1111111111111111".into(),
        hub_entity_id: bank.entity_id.as_hex(),
        lender_entity_id: saver.entity_id.as_hex(),
        token_id: TokenId::new(1).expect("token"),
        amount: 100.into(),
        term_id: xln_rscore_engine::LendingTermId::OneDay,
        interest_bps: 500,
    };
    (saver, bank, fund)
}

fn refused_terms(bank: &mut Party, saver: &Party, frame: &ProposedFrame) -> CounterpartyDispute {
    let envelope = envelope(&bank.account, saver.identity.entity_id());
    let outcome = xln_rscore_engine::apply_incoming_frame_with_authority(
        &mut bank.account,
        &bank.identity,
        &envelope,
        incoming_with_dispute(frame, &saver.identity),
        &market(),
        xln_rscore_engine::IncomingFrameSecurityContext {
            clock: CLOCK,
            owning_entity_is_hub: true,
            peer_certified_board_authority: None,
            local_certified_board_authority: None,
            refusal_reason: Some("LENDING_SAVINGS_RATE_NOT_APPROVED"),
        },
    );
    refusal(outcome.expect("receive"))
}

/// A bank refuses a deposit for its terms, however fresh the frame is. The saver cannot take the
/// frame back alone: it signs once more, and the second refusal drops the deposit.
#[test]
fn a_deposit_that_the_bank_refuses_frees_the_account() {
    for saver_is_left in [true, false] {
        let (mut saver, mut bank, fund) = saver_and_bank(saver_is_left);
        let mut frame = propose(&mut saver, vec![fund.clone()], START);
        for event in [
            "🔄 ROLLBACK: Discarded our frame 3, restored 1/1 txs to mempool",
            "🚫 REFUSED: Discarded our frame 3, evicted 1 tx(s)",
        ] {
            assert_eq!(frame.frame.txs, std::slice::from_ref(&fund));
            let proof = refused_terms(&mut bank, &saver, &frame);
            // The bank may publish the old terms again, but its Hanko above this frame stays.
            let copy = incoming_with_dispute(&frame, &saver.identity);
            assert_eq!(refusal(receive(&mut bank, &saver, copy, START)), proof);
            assert_eq!(bank.account.current_height(), 2);
            assert_eq!(
                submit(&mut saver, &bank, &proof, START),
                (vec![event.into()], true)
            );
            assert!(saver.account.pending().is_none());
            if !saver.account.mempool().is_empty() {
                frame = propose(&mut saver, Vec::new(), START);
            }
        }
        assert!(saver.account.pending().is_none() && saver.account.mempool().is_empty());
        let pay = payment(&saver.entity_id, &bank.entity_id, 10);
        let next = propose(&mut saver, vec![pay], START);
        let next = incoming_with_dispute(&next, &saver.identity);
        let outcome = receive(&mut bank, &saver, next, START);
        assert!(
            matches!(outcome, IncomingOutcome::Committed { .. }),
            "{outcome:?}"
        );
    }
}

/// Only the deposit goes. The Entity frame commits the event, so TypeScript writes the same text.
#[test]
fn a_refused_deposit_leaves_the_loan_request_of_its_frame_to_the_next_one() {
    for saver_is_left in [true, false] {
        let (mut saver, mut bank, fund) = saver_and_bank(saver_is_left);
        let loan = AccountTx::LendingBorrowRequest {
            request_id: "borrow-1111111111111111".into(),
            hub_entity_id: bank.entity_id.as_hex(),
            borrower_entity_id: saver.entity_id.as_hex(),
            token_id: TokenId::new(1).expect("token"),
            amount: 10.into(),
            term_id: xln_rscore_engine::LendingTermId::OneDay,
            max_interest_bps: 500,
            expires_at: LATE,
            max_late_ms: 0,
        };
        let mut frame = propose(&mut saver, vec![fund, loan.clone()], START);
        for event in [
            "🔄 ROLLBACK: Discarded our frame 3, restored 2/2 txs to mempool",
            "🚫 REFUSED: Discarded our frame 3, evicted 1 credit tx(s), \
             restored 1 tx(s) to mempool",
        ] {
            assert_eq!(frame.frame.txs.len(), 2);
            let proof = refused_terms(&mut bank, &saver, &frame);
            assert_eq!(
                submit(&mut saver, &bank, &proof, START),
                (vec![event.into()], true)
            );
            frame = propose(&mut saver, Vec::new(), START);
        }
        assert_eq!(frame.frame.txs, std::slice::from_ref(&loan));
        let next = incoming_with_dispute(&frame, &saver.identity);
        let outcome = receive(&mut bank, &saver, next, START);
        assert!(
            matches!(outcome, IncomingOutcome::Committed { .. }),
            "{outcome:?}"
        );
    }
}

/// Counterexample: RIGHT loses a collision to LEFT at nonce N and holds LEFT's proof
/// (N, LEFT), which beats its own dropped (N, RIGHT). LEFT then signs the same state
/// as (N, RIGHT). Stored, that one no longer beats the dropped frame.
#[test]
fn a_proof_that_names_the_other_side_as_proposer_is_refused() {
    for left_proposes in [true, false] {
        let (mut proposer, mut receiver) = announced(left_proposes);
        let frame = propose(&mut proposer, vec![policy(2, 9)], START);
        let mut frame = incoming_with_dispute(&frame, &proposer.identity);
        let honest = frame.clone();
        let proof = frame.dispute.as_mut().expect("frame proof");
        proof.proposer_is_left = !left_proposes;
        resign_dispute(&receiver.account, &proposer.identity, proof);
        let before = fingerprint(&receiver);
        let outcome = receive(&mut receiver, &proposer, frame, START);
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason }
                if reason.contains("DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH")),
            "{outcome:?}"
        );
        assert_eq!(fingerprint(&receiver), before);
        let outcome = receive(&mut receiver, &proposer, honest, START);
        assert!(matches!(outcome, IncomingOutcome::Committed { .. }));
    }
}

/// Before H=1 no signed state exists, so there is nothing to sign again.
#[test]
fn a_stale_first_frame_is_only_refused() {
    let (left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let frame = xln_rscore_engine::AccountFrame {
        height: 1,
        timestamp: START,
        j_height: 7,
        txs: vec![AccountTx::RequestCollateral {
            token_id: TokenId::new(1).expect("token"),
            amount: 10.into(),
            fee_token_id: None,
            fee_amount: 1.into(),
            policy_version: 1,
        }],
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: [0x31; 32],
    };
    let outcome = receive(&mut right, &left, signed_by_left(&left, frame), LATE);
    assert!(
        matches!(&outcome, IncomingOutcome::Rejected { reason } if reason
            == &format!("ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:ACCOUNT_CLOCK_BACKDATED_FOR_TERMS: type=request_collateral frame={START} receiver={LATE}")),
        "{outcome:?}"
    );
}

/// The refusal is lost and RIGHT signs a payment above it. A repeat then gets the same
/// refusal, not a dispute, and LEFT drops the payment that the limit forbids.
#[test]
fn a_lost_credit_refusal_is_repeated_below_the_next_frame_of_right() {
    let (mut user, mut hub) =
        parties_with_collateral_and_transformer(0, Some([0x77; 20]), false, None);
    hub.account.set_creditor_context(Some(creditor(100)));
    let owed = payment(&user.entity_id, &hub.entity_id, 100);
    certified_recovery_round(&mut user, &mut hub, owed);
    hub.account.set_creditor_context(Some(creditor(0)));
    let over = payment(&user.entity_id, &hub.entity_id, 1);
    let over = propose(&mut user, vec![over], START + 1);
    let over = incoming_with_dispute(&over, &user.identity);
    let lost = refusal(receive(&mut hub, &user, over.clone(), START + 1));
    let repayment = payment(&hub.entity_id, &user.entity_id, 1);
    propose(&mut hub, vec![repayment], START + 2);
    let before = fingerprint(&hub);
    for _ in 0..3 {
        assert_eq!(
            refusal(receive(&mut hub, &user, over.clone(), START + 3)),
            lost
        );
        assert_eq!(fingerprint(&hub), before);
    }
    assert!(submit(&mut user, &hub, &lost, START + 4).1);
    assert!(user.account.mempool().is_empty());
}

#[test]
fn credit_policy_refusal_evicts_without_requeue_and_allows_repayment() {
    for (user_is_left, collision) in [(true, false), (false, false), (true, true)] {
        let (left, right) =
            parties_with_collateral_and_transformer(0, Some([0x77; 20]), false, None);
        let (mut user, mut hub) = if user_is_left {
            (left, right)
        } else {
            (right, left)
        };
        hub.account.set_creditor_context(Some(creditor(100)));
        let pay_100 = payment(&user.entity_id, &hub.entity_id, 100);
        certified_recovery_round(&mut user, &mut hub, pay_100);
        hub.account.set_creditor_context(Some(creditor(0)));
        let pay_1 = payment(&user.entity_id, &hub.entity_id, 1);
        let over = propose(&mut user, vec![pay_1], START + 1);
        let over_in = incoming_with_dispute(&over, &user.identity);
        if collision {
            let repayment = payment(&hub.entity_id, &user.entity_id, 1);
            let _ = propose(&mut hub, vec![repayment], START + 1);
        }
        let proof = refusal(receive(&mut hub, &user, over_in.clone(), START + 1));
        assert_eq!(proof.nonce, over.dispute.as_ref().expect("proof").nonce + 1);
        let again = refusal(receive(&mut hub, &user, over_in, START + 2));
        assert_eq!(again, proof);
        if collision {
            assert!(hub.account.pending().is_some());
            assert_eq!(hub.account.next_proof_nonce(), proof.nonce + 1);
            continue;
        }
        let envelope = envelope(&user.account, hub.identity.entity_id());
        let outcome =
            apply_standalone_dispute(&mut user.account, &envelope, CLOCK, proof.clone(), None)
                .expect("withdrawn");
        if user_is_left {
            assert!(
                matches!(&outcome, StandaloneInputOutcome::Withdrawn { evicted_txs, .. } if evicted_txs.len() == 1),
                "{outcome:?}"
            );
            assert!(user.account.pending().is_none());
            assert!(user.account.mempool().is_empty());
        } else {
            // RIGHT rolls back once on a !below_own refusal in case LEFT used is_below_refusal;
            // a second refusal after re-signing evicts cleanly without requeue.
            assert!(
                matches!(&outcome, StandaloneInputOutcome::Withdrawn { evicted_txs, .. } if evicted_txs.is_empty()),
                "{outcome:?}"
            );
            assert!(user.account.pending().is_none());
            assert_eq!(user.account.mempool().len(), 1);
            let retry = propose(&mut user, Vec::new(), START + 2);
            let retry_in = incoming_with_dispute(&retry, &user.identity);
            let proof2 = refusal(receive(&mut hub, &user, retry_in, START + 2));
            let outcome2 =
                apply_standalone_dispute(&mut user.account, &envelope, CLOCK, proof2, None)
                    .expect("evicted on retry");
            assert!(
                matches!(&outcome2, StandaloneInputOutcome::Withdrawn { evicted_txs, .. } if evicted_txs.len() == 1),
                "{outcome2:?}"
            );
            assert!(user.account.pending().is_none());
            assert!(user.account.mempool().is_empty());
        }
        let repay_100 = payment(&hub.entity_id, &user.entity_id, 100);
        let repay = propose(&mut hub, vec![repay_100], START + 3);
        let repay_in = incoming_with_dispute(&repay, &hub.identity);
        let IncomingOutcome::Committed {
            ack_hanko,
            ack_dispute,
            ..
        } = receive(&mut user, &hub, repay_in, START + 3)
        else {
            panic!("expected repayment commit");
        };
        let ack_dispute = ack_dispute
            .as_ref()
            .map(|d| certify_dispute(&user.identity, d));
        let ack = apply_incoming_ack(
            &mut hub.account,
            user.identity.entity_id(),
            repay.frame.height,
            &repay.state_hash,
            &ack_hanko,
            ack_dispute,
        )
        .expect("repay ack");
        assert!(matches!(ack, AckOutcome::Committed { .. }), "{ack:?}");
        assert_eq!(hub.account.current_height(), 2);
        assert_eq!(user.account.current_height(), 2);
        assert_eq!(
            hub.account
                .replica()
                .state()
                .payment_profile_account_state_root()
                .expect("hub root"),
            user.account
                .replica()
                .state()
                .payment_profile_account_state_root()
                .expect("user root"),
        );
    }
}

/// The payer has paid the hub's leg already, so a payee that takes no more debt of the hub gets it
/// later: it stays queued, is not sent again into the same refusal, and other work passes it.
#[test]
fn a_refused_trusted_forward_waits_in_the_queue_until_the_payee_takes_it() {
    for hub_is_left in [true, false] {
        let (left, right) =
            parties_with_collateral_and_transformer(0, Some([0x77; 20]), false, None);
        let (mut hub, mut payee) = if hub_is_left {
            (left, right)
        } else {
            (right, left)
        };
        payee.account.set_creditor_context(Some(creditor(100)));
        let pay_100 = payment(&hub.entity_id, &payee.entity_id, 100);
        certified_recovery_round(&mut hub, &mut payee, pay_100);
        payee.account.set_creditor_context(Some(creditor(0)));
        let mut forward = payment(&hub.entity_id, &payee.entity_id, 1);
        let AccountTx::DirectPayment {
            delivery_mode,
            trusted_gateway_entity_id,
            ..
        } = &mut forward
        else {
            unreachable!()
        };
        *delivery_mode = DeliveryMode::Trusted;
        *trusted_gateway_entity_id = Some(hub.entity_id.to_string());
        let mut queued = vec![forward.clone()];
        // RIGHT signs a refused frame once more before it believes the refusal.
        for _ in 0..if hub_is_left { 1 } else { 2 } {
            assert!(!hub.account.held_forward_waits(&forward));
            let sent = propose(&mut hub, std::mem::take(&mut queued), START + 1);
            let sent = incoming_with_dispute(&sent, &hub.identity);
            let proof = refusal(receive(&mut payee, &hub, sent, START + 1));
            let envelope = envelope(&hub.account, payee.identity.entity_id());
            let outcome = apply_standalone_dispute(&mut hub.account, &envelope, CLOCK, proof, None)
                .expect("withdrawn");
            assert!(
                matches!(&outcome, StandaloneInputOutcome::Withdrawn { evicted_txs, .. } if evicted_txs.is_empty()),
                "{outcome:?}"
            );
            assert_eq!(hub.account.mempool(), std::slice::from_ref(&forward));
        }
        assert!(hub.account.held_forward_waits(&forward));
        assert_eq!(
            hub.account.held_forward_room(),
            xln_rscore_engine::MAX_HELD_TRUSTED_PAYMENTS - 1
        );
        let policy_frame = propose(&mut hub, vec![policy(1, 1)], START + 2);
        assert_eq!(policy_frame.frame.txs, vec![policy(1, 1)]);
        assert_eq!(hub.account.mempool(), std::slice::from_ref(&forward));
    }
}

fn swap_market() -> std::sync::Arc<xln_rscore_engine::SwapMarketPolicy> {
    let token = |token_id, liquid| xln_rscore_engine::SwapToken {
        token_id,
        decimals: 6,
        liquid,
    };
    std::sync::Arc::new(xln_rscore_engine::SwapMarketPolicy::new(
        vec![token(1, true), token(2, false)],
        vec![],
    ))
}

/// The arguments of a dispute have room for every order of one Account, because no Account holds more
/// than 32. One more is refused at the frame of the peer, whatever the copy of the peer holds.
#[test]
fn a_peer_cannot_sign_one_order_more_than_an_account_may_hold() {
    let order = |index: usize| AccountTx::SwapOffer {
        offer_id: format!("order-{index}"),
        give_token_id: 1,
        give_token_decimals: 6,
        give_amount: 100.into(),
        want_token_id: 2,
        want_token_decimals: 6,
        want_amount: 100.into(),
        max_fee: 0.into(),
        min_net_receive: 100.into(),
        time_in_force: None,
        price_ticks: None,
    };
    let (mut left, mut right) = parties();
    let receive = |right: &mut Party, left: &Party, incoming| {
        let from = left.identity.entity_id();
        let (account, identity) = (&mut right.account, &right.identity);
        apply_incoming_frame(account, identity, from, CLOCK, incoming, &swap_market())
            .expect("verdict")
    };
    let token_id = TokenId::new(2).expect("token");
    let mut txs = vec![
        AccountTx::AddDelta { token_id },
        AccountTx::SetCreditLimit {
            token_id,
            amount: 10_000.into(),
        },
    ];
    txs.extend((0..32).map(order));
    left.account.admit_txs(txs, "orders").expect("admit");
    let ProposalOutcome::Proposed(full) =
        propose_account_frame(&mut left.account, &left.identity, START, 7, &swap_market())
            .expect("propose")
    else {
        panic!("expected a proposal");
    };
    let state_root = full.frame.account_state_root;
    let committed = receive(&mut right, &left, signed_by_left(&left, full.frame));
    assert!(matches!(committed, IncomingOutcome::Committed { .. }));
    assert_eq!(right.account.replica().state().swap_offers().count(), 32);

    let before = right.account.entity_account_leaf().expect("leaf");
    let frame = xln_rscore_engine::AccountFrame {
        height: 2,
        timestamp: START + 1,
        j_height: 7,
        txs: vec![order(32)],
        prev_frame_hash: right.account.prev_frame_hash(),
        account_state_root: state_root,
    };
    let outcome = receive(&mut right, &left, signed_by_left(&left, frame));
    let IncomingOutcome::DisputeRequired { reason, .. } = outcome else {
        panic!("expected a refusal, got {outcome:?}");
    };
    assert_eq!(
        reason,
        "Frame application failed: Too many open same-j swap offers: max 32"
    );
    assert_eq!(right.account.entity_account_leaf().expect("leaf"), before);
}

#[test]
fn credit_policy_refuses_and_evicts_standalone_swap_offer() {
    let swap_market = swap_market();
    let (mut user, mut hub) =
        parties_with_collateral_and_transformer(0, Some([0x77; 20]), false, None);
    certified_recovery_round(&mut user, &mut hub, policy(1, 1));
    let t2 = TokenId::new(2).expect("token 2");
    certified_recovery_round(&mut user, &mut hub, AccountTx::AddDelta { token_id: t2 });
    certified_recovery_round(
        &mut user,
        &mut hub,
        AccountTx::SetCreditLimit {
            token_id: t2,
            amount: BigInt::from(1_000),
        },
    );
    let before_height = user.account.current_height();
    hub.account.set_creditor_context(Some(creditor(0)));
    let offer = AccountTx::SwapOffer {
        offer_id: "rc6-offer".into(),
        give_token_id: 1,
        give_token_decimals: 6,
        give_amount: BigInt::from(100),
        want_token_id: 2,
        want_token_decimals: 6,
        want_amount: BigInt::from(100),
        max_fee: BigInt::from(0),
        min_net_receive: BigInt::from(100),
        time_in_force: None,
        price_ticks: None,
    };
    user.account
        .admit_txs(vec![offer], "rc6-swap-offer")
        .expect("admit");
    let ProposalOutcome::Proposed(over) = propose_account_frame(
        &mut user.account,
        &user.identity,
        START + 1,
        7,
        &swap_market,
    )
    .expect("propose") else {
        panic!("expected proposal");
    };
    let over_in = incoming_with_dispute(&over, &user.identity);
    let proof = refusal(
        apply_incoming_frame_for_role(
            &mut hub.account,
            &hub.identity,
            user.identity.entity_id(),
            ReceiverClock {
                entity_timestamp: START + 1,
                ..CLOCK
            },
            over_in,
            &swap_market,
            false,
        )
        .expect("refuse"),
    );
    let env = envelope(&user.account, hub.identity.entity_id());
    let outcome =
        apply_standalone_dispute(&mut user.account, &env, CLOCK, proof, None).expect("withdrawn");
    assert!(
        matches!(&outcome, StandaloneInputOutcome::Withdrawn { evicted_txs, .. } if evicted_txs.len() == 1),
        "{outcome:?}"
    );
    assert_eq!(user.account.current_height(), before_height);
    assert!(user.account.pending().is_none());
    assert!(user.account.mempool().is_empty());
}

/// Recovery drill: a Hub that serves from an older copy of its store signs a second state at a
/// height and a proof nonce that it has used before. The user neither signs it nor loses the
/// newer state, and the Hub refuses that newer state without a change of its own.
#[test]
fn a_hub_restored_from_an_older_copy_cannot_take_a_newer_state() {
    for (hub_is_left, newer) in [(true, 1), (true, 2), (false, 1), (false, 2)] {
        let (left, right) = parties_with_transformer(Some([0x77; 20]));
        let (mut hub, mut user) = if hub_is_left {
            (left, right)
        } else {
            (right, left)
        };
        let opening = propose_payment(&mut hub, &user, 25);
        commit_proposal(&mut hub, &mut user, &opening);
        let copy = hub.account.clone();
        let mut signed = Vec::new();
        for _ in 0..newer {
            let proposed = propose_payment(&mut hub, &user, 10);
            commit_proposal(&mut hub, &mut user, &proposed);
            signed.push(proposed);
        }
        let first = incoming_with_dispute(&signed[0], &hub.identity);
        hub.account = copy;

        let second = propose_payment(&mut hub, &user, 20);
        let second = incoming_with_dispute(&second, &hub.identity);
        assert_eq!(second.frame.height, first.frame.height);
        assert_ne!(second.state_hash, first.state_hash);
        let nonce = |incoming: &IncomingFrame| incoming.dispute.as_ref().expect("proof").nonce;
        assert_eq!(nonce(&second), nonce(&first));

        let kept = fingerprint(&user);
        let outcome = receive(&mut user, &hub, second, START);
        assert!(
            matches!(
                outcome,
                IncomingOutcome::Rejected { .. } | IncomingOutcome::Stale { .. }
            ),
            "{outcome:?}"
        );
        assert_eq!(fingerprint(&user), kept);

        let from_user = propose_payment(&mut user, &hub, 5);
        let from_user = incoming_with_dispute(&from_user, &user.identity);
        let held = fingerprint(&hub);
        let outcome = receive(&mut hub, &user, from_user, START);
        assert!(
            matches!(outcome, IncomingOutcome::Rejected { .. }),
            "{outcome:?}"
        );
        assert_eq!(fingerprint(&hub), held);
    }
}

fn opening_market() -> std::sync::Arc<xln_rscore_engine::SwapMarketPolicy> {
    use xln_rscore_engine::{SwapMarketPolicy, SwapToken};
    let token = |token_id, liquid| SwapToken {
        token_id,
        decimals: 6,
        liquid,
    };
    let tokens = vec![token(1, true), token(2, false)];
    std::sync::Arc::new(SwapMarketPolicy::new(tokens, Vec::new()))
}

/// The source lock of an order that the user on the right side opened at `START`.
fn opening_lock(hub: &Party, user: &Party) -> AccountTx {
    use sha3::{Digest as _, Keccak256};
    use xln_rscore_engine::cross_j_route;
    let text = |value: &str| CanonicalValue::String(value.into());
    let number = |value: u64| {
        let value = xln_rscore_protocol::CanonicalNumber::try_from_u64(value);
        CanonicalValue::Number(value.expect("number"))
    };
    let object = |fields: Vec<(&str, CanonicalValue)>| {
        let fields = fields.into_iter();
        CanonicalValue::Object(fields.map(|(name, value)| (name.into(), value)).collect())
    };
    let other = |byte: &str| format!("0x{}", byte.repeat(32));
    let side = |chain: &str, [from, to]: [String; 2], token: u64, amount: i64| {
        object(vec![
            ("jurisdiction", text(chain)),
            ("entityId", text(&from)),
            ("counterpartyEntityId", text(&to)),
            ("tokenId", number(token)),
            ("amount", CanonicalValue::BigInt(amount.into())),
        ])
    };
    let ladder = format!("0x{}", hex::encode(Keccak256::digest([0xbb; 32])));
    // A negative amount names the left side as the payer.
    let pull = |id: &str, token: u64, signed: i64| {
        object(vec![
            ("pullId", text(id)),
            ("tokenId", number(token)),
            ("amount", CanonicalValue::BigInt(signed.abs().into())),
            ("signedAmount", CanonicalValue::BigInt(signed.into())),
            ("fullHash", text(&ladder)),
            ("partialRoot", text(&other("cc"))),
        ])
    };
    let accounts = [user, hub].map(|party| party.entity_id.as_hex().to_string());
    let route = |source_pull: &str, target_pull: &str| {
        let target = [other("33"), other("44")];
        let route = object(vec![
            ("orderId", text("order-1")),
            (
                "source",
                side(
                    &format!("stack:31337:0x{}", "88".repeat(20)),
                    accounts.clone(),
                    1,
                    150,
                ),
            ),
            (
                "target",
                side(
                    &format!("stack:31338:0x{}", "77".repeat(20)),
                    target,
                    2,
                    1_000_000_000_000,
                ),
            ),
            ("sourcePull", pull(source_pull, 1, 150)),
            ("targetPull", pull(target_pull, 2, -1_000_000_000_000)),
            ("status", text("resting")),
            ("createdAt", number(START)),
            ("updatedAt", number(START)),
        ]);
        cross_j_route::canonical_route(&route).expect("canonical route")
    };
    let draft = route("pull-1", "pull-2");
    let route_hash = cross_j_route::text(&draft, "routeHash").expect("routeHash");
    let pull_id = |leg: &str| {
        let preimage = format!("xln:cross-j:pull-id:v1:{route_hash}:{leg}");
        format!("0x{}", hex::encode(Keccak256::digest(preimage.as_bytes())))
    };
    let route = route(&pull_id("source"), &pull_id("target"));
    AccountTx::CrossPullLock {
        data: object(vec![("leg", text("source")), ("route", route)]),
    }
}

/// Counterexample: the Hub sends one half twice. The wallet refuses the first copy and signs a payment at the same
/// height, and the Hub takes that payment. Whatever the wallet has against the second copy, it must repeat its first
/// answer and keep the payment: the Hub may have committed it already.
#[test]
fn a_late_copy_of_a_refused_half_leaves_our_own_frame_alone() {
    use xln_rscore_engine::cross_j_route::OpeningRefusal;
    const DAY: u64 = 24 * 60 * 60 * 1_000;
    let market = opening_market();
    let (mut hub, mut wallet) = announced(true);
    let lock = opening_lock(&hub, &wallet);
    hub.account.admit_txs(vec![lock], "opening").expect("admit");
    let outcome =
        propose_account_frame(&mut hub.account, &hub.identity, START, 7, &market).expect("propose");
    let ProposalOutcome::Proposed(half) = outcome else {
        panic!("expected a proposal, got {outcome:?}");
    };
    let half = incoming_with_dispute(&half, &hub.identity);
    let answer = |wallet: &mut Party, copy: IncomingFrame, at: u64| {
        let clock = ReceiverClock {
            entity_timestamp: at,
            ..CLOCK
        };
        let from = hub.identity.entity_id();
        let (account, identity) = (&mut wallet.account, &wallet.identity);
        let outcome = apply_incoming_frame(account, identity, from, clock, copy, &market);
        let IncomingOutcome::Refused {
            events,
            proof,
            ended_openings,
            ..
        } = outcome.expect("verdict")
        else {
            panic!("the half must be refused");
        };
        assert_eq!(ended_openings.len(), 1);
        let (order_id, reason) = &ended_openings[0];
        assert_eq!(order_id, "order-1");
        let reason = reason.as_str();
        let text = format!("⏳ Refused a frame, signed the committed state again: {reason}");
        assert_eq!(events, [text]);
        (*proof, reason)
    };
    let (first, reason) = answer(&mut wallet, half.clone(), START + DAY);
    assert_eq!(reason, "too-late");

    let pay = payment(&wallet.entity_id, &hub.entity_id, 5);
    let payment = propose(&mut wallet, vec![pay], START + DAY);
    let before = fingerprint(&wallet);
    let late = answer(&mut wallet, half.clone(), START + DAY);
    assert_eq!(late, (first.clone(), "too-late"));
    for reason in OpeningRefusal::ALL {
        let mut told = half.clone();
        told.opening_refusal = Some(reason);
        let repeated = answer(&mut wallet, told, START + 1);
        assert_eq!(repeated, (first.clone(), reason.as_str()));
    }
    // Fresh and without a word from the Hub, the copy is still signed below our own refusal.
    let fresh = answer(&mut wallet, half, START + 1);
    assert_eq!(fresh, (first.clone(), "invalid"));
    assert_eq!(fingerprint(&wallet), before);

    // The Hub takes its half back at once, whatever the clocks say, and the payment commits once.
    assert!(submit(&mut hub, &wallet, &first, START).1);
    assert!(hub.account.mempool().is_empty());
    let sent = incoming_with_dispute(&payment, &wallet.identity);
    let outcome = receive(&mut hub, &wallet, sent, START + DAY);
    let IncomingOutcome::Committed {
        ack_hanko,
        ack_dispute: Some(draft),
        ..
    } = outcome
    else {
        panic!("expected a commit, got {outcome:?}");
    };
    let ack = apply_incoming_ack(
        &mut wallet.account,
        hub.identity.entity_id(),
        2,
        &payment.state_hash,
        &ack_hanko,
        Some(certify_dispute(&hub.identity, &draft)),
    )
    .expect("ACK");
    assert!(matches!(ack, AckOutcome::Committed { .. }), "{ack:?}");
    assert_eq!(wallet.account.current_height(), 2);
}
