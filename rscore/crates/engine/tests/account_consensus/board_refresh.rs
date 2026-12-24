//! Parity target: `core/__tests__/security/authority/board-rotation-account-hanko-refresh.test.ts`.

use super::*;
use xln_rscore_engine::{
    IncomingFrameSecurityContext, apply_incoming_ack_with_authority,
    apply_incoming_frame_with_authority,
};

const EPOCH: u64 = 3;

const RETIRED: [u8; 32] = [0x34; 32];
const CURRENT: [u8; 32] = [0x35; 32];

/// The registered (not self-authorising) board of `party` run by `key`.
fn board(party: &Party, key: [u8; 32]) -> SigningIdentity {
    let entity = *party.identity.entity_id();
    SigningIdentity::from_key(key, "board", entity, 2, 2, BoardDelays::default())
}

fn board_hash(entity_id: [u8; 32], key: [u8; 32]) -> [u8; 32] {
    let address = xln_rscore_engine::address_of_private_key(&key).expect("signer address");
    let mut member = [0_u8; 32];
    member[12..].copy_from_slice(&address);
    hash_hanko_board_claim(&SemanticClaim {
        entity_id,
        members: vec![BoardMember {
            entity_id: member,
            weight: 2,
        }],
        threshold: 2,
        delays: BoardDelays::default(),
    })
}

/// The registry after `party` moved from `RETIRED` to `CURRENT`.
fn after_rotation(party: &Party) -> CertifiedBoardAuthority {
    let entity_id = *party.identity.entity_id();
    CertifiedBoardAuthority {
        entity_id,
        registered_board_hash: board_hash(entity_id, CURRENT),
        previous_board_hash: board_hash(entity_id, RETIRED),
        previous_board_valid_until: CLOCK.entity_timestamp / 1_000 + 60,
        previous_board_hash_2: [0; 32],
        previous_board_valid_until_2: 0,
        board_epoch: EPOCH,
    }
}

/// `(epoch, height)` of the refresh `party` keeps for its peer.
fn stored(party: &Party) -> Option<(String, String)> {
    let envelope = party.account.replica().envelope();
    let CanonicalValue::Object(fields) = envelope.field("counterpartyBoardHankoRefresh")? else {
        panic!("refresh object");
    };
    let number = |name: &str| match fields.iter().find(|(field, _)| field == name) {
        Some((_, CanonicalValue::Number(value))) => value.as_str().to_string(),
        other => panic!("{name}: {other:?}"),
    };
    Some((number("boardEpoch"), number("frameHeight")))
}

fn at(height: u64) -> Option<(String, String)> {
    Some((EPOCH.to_string(), height.to_string()))
}

/// The peer's new board signs the head and the proof `party` holds.
fn refresh_of(party: &Party, peer: &SigningIdentity) -> BoardHankoRefreshInput {
    let head = party.account.current().expect("committed frame");
    let held = party.account.counterparty_dispute().expect("peer proof");
    BoardHankoRefreshInput {
        height: head.frame.height,
        frame_hash: head.state_hash,
        frame_hanko: Some(peer.sign_frame(&head.state_hash).expect("frame Hanko")),
        dispute: Some(CounterpartyDispute {
            hanko: Some(peer.sign_frame(&held.hash).expect("proof Hanko")),
            ..held.clone()
        }),
        board_epoch: EPOCH,
    }
}

/// `None` when `party` applied the refresh, else the refusal; a refusal keeps the Account.
fn refresh(
    party: &mut Party,
    peer: &Party,
    input: BoardHankoRefreshInput,
    authority: Option<&CertifiedBoardAuthority>,
) -> Option<String> {
    let leaf = party.account.entity_account_leaf().expect("leaf");
    let envelope = envelope(&party.account, peer.identity.entity_id());
    let account = &mut party.account;
    match apply_board_hanko_refresh(account, &envelope, CLOCK, input, authority).expect("verdict") {
        StandaloneInputOutcome::Applied { events } => {
            assert_eq!(events.len(), 1, "{events:?}");
            None
        }
        StandaloneInputOutcome::Rejected { reason } => {
            assert_eq!(leaf, party.account.entity_account_leaf().expect("leaf"));
            Some(reason)
        }
        other => panic!("{other:?}"),
    }
}

/// `from` commits `proposed`; `party` takes the ACK under the certified board of `from`.
fn commit_under(
    party: &mut Party,
    from: &mut Party,
    proposed: &ProposedFrame,
    authority: &CertifiedBoardAuthority,
) {
    let incoming = incoming_with_dispute(proposed, &party.identity);
    let outcome = receive_frame(from, party, incoming);
    let IncomingOutcome::Committed {
        ack_hanko,
        ack_dispute,
        ..
    } = outcome
    else {
        panic!("expected a commit, got {outcome:?}");
    };
    let envelope = envelope(&party.account, from.identity.entity_id());
    let ack = IncomingAck {
        height: proposed.frame.height,
        frame_hash: proposed.state_hash,
        frame_hanko: Some(ack_hanko),
        dispute: ack_dispute.map(|draft| certify_dispute(&from.identity, &draft)),
    };
    let account = &mut party.account;
    let outcome =
        apply_incoming_ack_with_authority(account, &envelope, CLOCK, ack, Some(authority), false);
    assert!(
        matches!(outcome, Ok(AckOutcome::Committed { .. })),
        "{outcome:?}"
    );
}

#[test]
fn a_refresh_names_the_certified_epoch_and_replaces_every_held_witness() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    let proposed = propose_payment(&mut left, &right, 25);
    commit_proposal(&mut left, &mut right, &proposed);
    let authority = after_rotation(&left);
    let good = refresh_of(&right, &board(&left, CURRENT));

    let epoch = |board_epoch| BoardHankoRefreshInput {
        board_epoch,
        ..good.clone()
    };
    let unproven = BoardHankoRefreshInput {
        dispute: None,
        ..good.clone()
    };
    let cases = [
        (epoch(0), None, "BOARD_EPOCH_INVALID:0"),
        (epoch(3), None, "CERTIFIED_BOARD_MISSING"),
        (epoch(4), Some(&authority), "BOARD_EPOCH_MISMATCH:4:3"),
        (unproven, Some(&authority), "DISPUTE_HANKO_MISSING"),
    ];
    for (input, board, reason) in cases {
        assert_eq!(
            refresh(&mut right, &left, input, board),
            Some(format!("ACCOUNT_BOARD_HANKO_REFRESH_{reason}"))
        );
    }
    let proof = good.dispute.clone();
    // The transport may repeat a refresh we already hold.
    for _ in 0..2 {
        assert_eq!(
            refresh(&mut right, &left, good.clone(), Some(&authority)),
            None
        );
        assert_eq!(stored(&right), at(1));
        assert_eq!(right.account.counterparty_dispute(), proof.as_ref());
    }
    // An observer whose registry still certifies epoch 2 cannot roll it back.
    let lagging = CertifiedBoardAuthority {
        board_epoch: 2,
        ..authority
    };
    assert_eq!(
        refresh(&mut right, &left, epoch(2), Some(&lagging)).as_deref(),
        Some("ACCOUNT_BOARD_HANKO_REFRESH_BOARD_EPOCH_ORDER_INVALID:2:3")
    );
}

#[test]
fn a_commit_signed_by_the_current_board_is_a_refresh() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    right.identity = board(&right, CURRENT);
    let proposed = propose_payment(&mut left, &right, 25);
    let authority = after_rotation(&right);
    commit_under(&mut left, &mut right, &proposed, &authority);
    assert_eq!(stored(&left), at(1), "ACK");
    assert_eq!(stored(&right), None, "nobody certified LEFT's board yet");

    left.identity = board(&left, CURRENT);
    let proposed = propose_payment(&mut left, &right, 25);
    let incoming = incoming_with_dispute(&proposed, &left.identity);
    let envelope = envelope(&right.account, left.identity.entity_id());
    let authority = after_rotation(&left);
    let outcome = apply_incoming_frame_with_authority(
        &mut right.account,
        &right.identity,
        &envelope,
        incoming,
        &market(),
        IncomingFrameSecurityContext {
            clock: CLOCK,
            owning_entity_is_hub: false,
            peer_certified_board_authority: Some(&authority),
            local_certified_board_authority: None,
            refusal_reason: None,
        },
    );
    assert!(
        matches!(outcome, Ok(IncomingOutcome::Committed { .. })),
        "{outcome:?}"
    );
    assert_eq!(stored(&right), at(2), "proposal");
}

/// The retired board's ACK stays a valid certificate, but the peer still owes
/// the current board's signatures, also for a later frame of the same epoch.
#[test]
fn an_ack_by_the_retired_board_leaves_the_refresh_owed() {
    let (mut left, mut right) = parties_with_transformer(Some([0x77; 20]));
    right.identity = board(&right, RETIRED);
    let authority = after_rotation(&right);
    let proposed = propose_payment(&mut left, &right, 25);
    commit_under(&mut left, &mut right, &proposed, &authority);
    assert_eq!(stored(&left), None);

    for height in 1..=2 {
        let input = refresh_of(&left, &board(&right, CURRENT));
        assert_eq!(refresh(&mut left, &right, input, Some(&authority)), None);
        assert_eq!(stored(&left), at(height));
        let proposed = propose_payment(&mut left, &right, 25);
        commit_under(&mut left, &mut right, &proposed, &authority);
        assert_eq!(stored(&left), at(height), "late ACK of the retired board");
    }
}
