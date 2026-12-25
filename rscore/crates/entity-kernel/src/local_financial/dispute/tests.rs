use std::collections::BTreeMap;

use ethabi::Token;
use xln_rscore_engine::{BoardDelays, CounterpartyDispute, DisputeProofBody, SigningIdentity};

use super::super::dispute_fixtures::{
    TRANSFORMER, clause, draft, known_payment, messages, signed_amount as amount,
};
use super::super::test_fixtures::{account_view, dispute_view};
use super::super::types::DisputeFinalizeEntityTx;
use super::*;
use crate::j_batch::{HashLadderRegistration, HashLadderWitness, SecretReveal, SentJBatch};
use crate::{CanonicalEntityTx, EntityTxKind};

const OWNER: &str = "0x0101010101010101010101010101010101010101010101010101010101010101";
const PEER: &str = "0x0202020202020202020202020202020202020202020202020202020202020202";
const SECRET: [u8; 32] = [0x61; 32];

fn peer_signer(entity_id: Option<[u8; 32]>) -> SigningIdentity {
    const SEED: &str = "dispute-peer";
    let delays = BoardDelays::default();
    match entity_id {
        Some(entity_id) => SigningIdentity::from_seed(SEED, "1", entity_id, 1, 1, delays),
        None => SigningIdentity::lazy_from_seed(SEED, "1", 1, 1, delays),
    }
    .expect("peer signer")
}

/// One Account of OWNER (left) with PEER, and everything a command wrote.
struct Case {
    state: EntityStateSlice,
    view: ResidentAccountDisputeView,
    mutations: Vec<(String, AccountEnvelopeMutation)>,
    outputs: Vec<LocalEntityOutput>,
    events: Vec<EntityFrameEvent>,
}

impl Case {
    fn new(timestamp: u64) -> Self {
        let mut state = EntityStateSlice::empty(OWNER, timestamp);
        let mut boards = crate::CertifiedBoardState::empty([0x77; 32]);
        boards
            .put(crate::CertifiedBoardRecord {
                stack_key: [0x77; 32],
                entity_id: [2; 32],
                board_hash: *peer_signer(None).entity_id(),
                board_epoch: 1,
                previous_board_hash: [0; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: crate::CertifiedBoardSource::EntityRegistered,
            })
            .expect("peer board");
        state.certified_board_state = Some(boards);
        let mut view = dispute_view();
        view.clause_evaluator = Some(TRANSFORMER);
        view.proof_body = Ok(DisputeProofBody {
            watch_seed: [0x11; 32],
            left_response_seconds: 10,
            right_response_seconds: 20,
            offdeltas: vec![0.into()],
            token_ids: vec![1],
            transformers: Vec::new(),
        });
        Self {
            state,
            view,
            mutations: Vec::new(),
            outputs: Vec::new(),
            events: Vec::new(),
        }
    }

    fn body_hash(&self) -> [u8; 32] {
        committed_body(&self.view, "test").expect("body").1
    }

    /// The peer signed our committed body with this nonce.
    fn peer_signed(mut self, nonce: u64, proposer_is_left: bool) -> Self {
        let proof_body_hash = self.body_hash();
        let rank = (nonce, proposer_is_left);
        let seed = [0x11; 32];
        let hash = proof_digest(&self.state, &self.view, PEER, rank, &proof_body_hash, &seed)
            .expect("digest");
        let hanko = peer_signer(Some([2; 32])).sign_frame(&hash).expect("sign");
        self.view.counterparty_dispute = Some(CounterpartyDispute {
            hanko: Some(hanko),
            hash,
            proof_body_hash,
            nonce,
            proposer_is_left,
        });
        self
    }

    fn with_clause(mut self, payments: Vec<Token>, pulls: Vec<Token>) -> Self {
        self.view.proof_body.as_mut().unwrap().transformers = vec![clause(payments, pulls)];
        self
    }

    fn with_pull(self, is_source: bool) -> Self {
        self.with_clause(
            Vec::new(),
            vec![Token::Tuple(vec![
                Token::Uint(0.into()),
                amount(1),
                Token::Bool(is_source),
                Token::FixedBytes(vec![0x41; 32]),
                Token::FixedBytes(vec![0x42; 32]),
            ])],
        )
    }

    /// The Account has a payment whose preimage this Entity knows.
    fn with_known_payment(mut self) -> Self {
        let hashlock = <sha3::Keccak256 as sha3::Digest>::digest(SECRET);
        self.state.paybook =
            crate::PaybookState::from_entries([known_payment(PEER.into(), SECRET)], 0.into())
                .expect("paybook");
        self.with_clause(
            vec![Token::Tuple(vec![
                Token::Uint(0.into()),
                amount(10),
                Token::Uint(1_000.into()),
                Token::FixedBytes(hashlock.to_vec()),
            ])],
            Vec::new(),
        )
    }

    /// The peer owns one resting order, and our fill of it is queued.
    fn with_queued_fill(mut self) -> Self {
        let mut filled = clause(Vec::new(), Vec::new());
        filled.encoded_batch = ethabi::encode(&[Token::Tuple(vec![
            Token::Array(Vec::new()),
            Token::Array(vec![Token::Tuple(vec![
                Token::Uint(0.into()),
                Token::Uint(0.into()),
                Token::Uint(100.into()),
                Token::Uint(0.into()),
                Token::Uint(200.into()),
            ])]),
            Token::Array(Vec::new()),
            Token::Array(Vec::new()),
        ])]);
        self.view.proof_body.as_mut().unwrap().transformers = vec![filled];
        self.view.swap_offers = vec![xln_rscore_engine::SwapOfferSnapshot {
            offer_id: "offer".into(),
            left_entity: OWNER.into(),
            right_entity: PEER.into(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: 100.into(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: 200.into(),
            max_fee: 0.into(),
            min_net_receive: 0.into(),
            price_ticks: 0.into(),
            time_in_force: None,
            maker_is_left: false,
            created_height: 1,
        }];
        self.view.pending_swap_fills = BTreeMap::from([("offer".into(), (50.into(), 100.into()))]);
        self
    }

    /// The chain shows a dispute that started with this nonce and body.
    fn disputed(mut self, started_by_left: bool, nonce: u64, hash: [u8; 32], timeout: u64) -> Self {
        self.view.status = "disputed".into();
        self.view.active_dispute = Some(CanonicalValue::Object(vec![
            (
                "startedByLeft".into(),
                CanonicalValue::Bool(started_by_left),
            ),
            (
                "initialProofbodyHash".into(),
                CanonicalValue::String(hex(&hash)),
            ),
            ("initialNonce".into(), number(nonce, "test").unwrap()),
            ("initialProposerIsLeft".into(), CanonicalValue::Bool(false)),
            ("disputeTimeout".into(), number(timeout, "test").unwrap()),
            ("observedOnChain".into(), CanonicalValue::Bool(true)),
        ]));
        self
    }

    fn set_active(&mut self, name: &str, value: CanonicalValue) {
        set_object_field(
            self.view.active_dispute.as_mut().unwrap(),
            name,
            Some(value),
        );
    }

    fn preparing(mut self, fields: Vec<(String, CanonicalValue)>) -> Self {
        self.view.status = "dispute_preparing".into();
        self.view.dispute_prepare = Some(CanonicalValue::Object(fields));
        self
    }

    fn views(&self) -> BTreeMap<String, LocalAccountFinancialView> {
        let view = LocalAccountFinancialView {
            dispute: Some(self.view.clone()),
            ..account_view()
        };
        BTreeMap::from([(PEER.to_string(), view)])
    }

    fn start(&mut self) -> Result<(), EntityKernelError> {
        let views = self.views();
        self.start_with(&views, None)
    }

    fn start_with(
        &mut self,
        views: &BTreeMap<String, LocalAccountFinancialView>,
        route_id: Option<&str>,
    ) -> Result<(), EntityKernelError> {
        let tx = DisputeStartEntityTx {
            counterparty_entity_id: PEER.into(),
            description: None,
            cross_jurisdiction_route_id: route_id.map(str::to_string),
            starter_initial_arguments: None,
        };
        apply_start(
            &mut self.state,
            tx,
            views,
            None,
            &mut self.mutations,
            &mut self.outputs,
            &mut self.events,
        )
    }

    fn prepare(&mut self, min_cooldown_ms: u64) {
        self.try_prepare(min_cooldown_ms, None).expect("prepare");
    }

    fn try_prepare(
        &mut self,
        min_cooldown_ms: u64,
        route_id: Option<&str>,
    ) -> Result<(), EntityKernelError> {
        let views = self.views();
        apply_prepare(
            &mut self.state,
            PrepareDisputeEntityTx {
                counterparty_entity_id: PEER.into(),
                description: Some("test".into()),
                min_cooldown_ms,
                cross_jurisdiction_route_id: route_id.map(str::to_string),
                starter_initial_arguments: None,
            },
            &views,
            None,
            &mut self.mutations,
            &mut self.outputs,
            &mut self.events,
            &mut Vec::new(),
            &mut Vec::new(),
            &mut crate::paybook::PaybookChanges::default(),
            &mut Vec::new(),
        )
    }

    fn finalize(&mut self) -> Result<(), EntityKernelError> {
        let views = self.views();
        apply_finalize(
            &mut self.state,
            DisputeFinalizeEntityTx {
                counterparty_entity_id: PEER.into(),
                description: Some("test".into()),
            },
            &views,
            &mut self.mutations,
            &mut self.outputs,
            &mut self.events,
        )
    }

    fn closes_at_once(&mut self) -> bool {
        let peer = PEER.to_string();
        let views = BTreeMap::from([(peer.clone(), self.view.clone())]);
        let now = self.state.timestamp;
        closes_at_once(&views, [&peer].into_iter(), now, &mut self.events)
            .expect("closing rule")
            .contains(PEER)
    }

    fn batch(&self) -> JBatch {
        draft(&self.state)
    }

    fn messages(&self) -> Vec<&str> {
        messages(&self.events)
    }

    fn hook_at(&self) -> Option<u64> {
        let crontab = self.state.crontab.as_ref()?;
        let id = format!("dispute-deadline:{PEER}");
        let (_, hook) = crontab.hooks.iter().find(|(_, hook)| hook.id == id)?;
        Some(hook.trigger_at)
    }
}

/// `(status, has a preparation, has an active dispute)` of a lifecycle change.
fn lifecycle(mutation: &(String, AccountEnvelopeMutation)) -> (&str, bool, bool) {
    let AccountEnvelopeMutation::ReplaceDisputeLifecycle {
        status,
        dispute_prepare,
        active_dispute,
    } = &mutation.1
    else {
        panic!("dispute lifecycle change expected")
    };
    (status, dispute_prepare.is_some(), active_dispute.is_some())
}

fn active_of(mutation: &(String, AccountEnvelopeMutation)) -> &CanonicalValue {
    let AccountEnvelopeMutation::ReplaceDisputeLifecycle {
        active_dispute: Some(active),
        ..
    } = &mutation.1
    else {
        panic!("active dispute expected")
    };
    active
}

fn sent(batch: JBatch) -> SentJBatch {
    SentJBatch {
        batch_hash: [0x88; 32],
        encoded_batch: crate::encode_j_batch(&batch).unwrap(),
        batch,
        entity_nonce: 1,
        first_submitted_at: 1_000,
        last_submitted_at: 0,
        submit_attempts: 0,
        fee_overrides: None,
        transaction_hash: None,
        last_failure: None,
        terminal_failure: None,
    }
}

fn ready() -> Vec<(String, CanonicalValue)> {
    vec![("readyAfter".into(), number(0, "test").unwrap())]
}

#[test]
fn start_wire_rejects_a_counter_commitment_override() {
    let tx = CanonicalEntityTx::from_frame_projection(
        EntityTxKind::DisputeStart,
        CanonicalValue::Object(vec![
            (
                "counterpartyEntityId".into(),
                CanonicalValue::String(PEER.into()),
            ),
            (
                "starterCounterProofbodyHash".into(),
                CanonicalValue::String(format!("0x{}", "11".repeat(32))),
            ),
        ]),
    )
    .expect("canonical wire projection");
    let error = crate::local_financial::decode::decode_local_entity_financial_tx(&tx)
        .expect_err("a counter commitment is not an EntityTx input");
    assert!(error.to_string().contains("disputeStart:DATA_FIELDS"));
}

#[test]
fn start_without_an_account_only_says_so() {
    let mut case = Case::new(1_000);
    case.start_with(&BTreeMap::new(), None).expect("no-op");
    assert_eq!(case.state.j_batch_state, Some(JBatchState::default()));
    assert!(case.mutations.is_empty() && case.outputs.is_empty());
    assert_eq!(
        case.messages(),
        ["❌ No account with 0202 - cannot start dispute"]
    );

    let mut case = Case::new(1_000);
    let error = case
        .start_with(&BTreeMap::new(), Some("missing-route"))
        .expect_err("an unknown route is refused before the Account is read");
    assert!(
        error
            .to_string()
            .contains("DISPUTE_START_CROSS_J_ROUTE_MISSING")
    );
    assert!(case.state.j_batch_state.is_none() && case.events.is_empty());
}

#[test]
fn start_waits_for_cooldown_and_book_removals() {
    let pending = |ready_after, ids: &[&str]| {
        let ids = ids.iter().map(|id| CanonicalValue::String((*id).into()));
        vec![
            ("readyAfter".into(), number(ready_after, "test").unwrap()),
            (
                "pendingOrderbookRemovalIds".into(),
                CanonicalValue::Array(ids.collect()),
            ),
        ]
    };
    let mut case = Case::new(1_000).preparing(pending(1_100, &["offer-1"]));
    case.start().expect("no-op");
    assert_eq!(
        case.messages(),
        [
            "⏳ disputeStart blocked until evidence is stable for 0202: cooldown:100ms; orderbookRemovals:1"
        ]
    );

    // Orders can rest indefinitely. Time alone never acknowledges a removal.
    let mut case = Case::new(1_000);
    let preparation = CanonicalValue::Object(pending(1_000, &["offer-1", "offer-2"]));
    for now in [1_000, 1_000 + 365 * 86_400_000] {
        case.state.timestamp = now;
        assert_eq!(
            readiness_issues(&case.state, Some(&preparation)).expect("issues"),
            ["orderbookRemovals:2"]
        );
    }

    // A removal ACK drafts the start by itself once it was the last one.
    for (ids, expected) in [
        (&["offer-2"][..], None),
        (
            &[][..],
            Some("❌ Missing counterparty dispute hanko - cannot start dispute"),
        ),
    ] {
        let mut case = Case::new(1_000).preparing(pending(900, ids));
        let views = case.views();
        draft_prepared_dispute_start(
            &mut case.state,
            PEER,
            &views,
            None,
            &mut case.mutations,
            &mut case.outputs,
            &mut case.events,
        )
        .expect("draft");
        assert_eq!(case.messages(), expected.into_iter().collect::<Vec<_>>());
    }
}

#[test]
fn prepare_without_cooldown_queues_one_start() {
    let mut case = Case::new(1_000).peer_signed(1, false);
    case.prepare(0);
    assert_eq!(case.batch().dispute_starts.len(), 1);
    // TS commits the prepared envelope before the ready start replaces it.
    assert_eq!(
        case.mutations.iter().map(lifecycle).collect::<Vec<_>>(),
        [
            ("dispute_preparing", true, false),
            ("disputed", false, true)
        ]
    );
    assert_eq!(
        case.messages(),
        [
            "⏳ Dispute prepared vs 0202; evidence currently stable, queue disputeStart when ready",
            "⚔️ Dispute started vs 0202 (test) - account frozen, use jBroadcast to commit",
        ]
    );

    let mut case = Case::new(1_000).peer_signed(1, false);
    case.prepare(50);
    assert!(case.state.j_batch_state.is_none());
    assert_eq!(
        case.mutations.iter().map(lifecycle).collect::<Vec<_>>(),
        [("dispute_preparing", true, false)]
    );
}

/// A frozen Account refuses every frame and signature of the peer, so this one could never leave the freeze again.
/// Parity: "prepareDispute leaves an Account open that the peer has not signed yet" (TS).
#[test]
fn prepare_leaves_an_account_open_that_the_peer_has_not_signed_yet() {
    for (hanko, cooldown) in [(None, 0), (Some(Vec::new()), 50)] {
        let mut case = Case::new(1_000).peer_signed(1, false);
        case.view.counterparty_dispute.as_mut().unwrap().hanko = hanko;
        let before = case.state.clone();
        case.prepare(cooldown);
        assert_eq!(
            case.messages(),
            ["❌ Missing counterparty dispute hanko - cannot start dispute"]
        );
        assert_eq!(case.state, before);
        assert!(case.mutations.is_empty() && case.outputs.is_empty());
    }
}

/// Parity: "a cooldown past the last safe timestamp refuses only the command" (TS).
#[test]
fn a_cooldown_past_the_last_safe_timestamp_refuses_only_the_command() {
    let last = xln_rscore_protocol::JS_MAX_SAFE_INTEGER - 1_000;
    for cooldown in [last + 1, u64::MAX] {
        let mut case = Case::new(1_000).peer_signed(1, false);
        let before = case.state.clone();
        let refused = case.try_prepare(cooldown, None);
        assert!(
            matches!(&refused, Err(EntityKernelError::RejectedEntityTx { detail, .. })
                if detail == "PREPARE_DISPUTE_COOLDOWN_INVALID"),
            "{refused:?}"
        );
        assert_eq!(case.state, before);
        assert!(case.mutations.is_empty() && case.events.is_empty());
    }
    Case::new(1_000).peer_signed(1, false).prepare(last);
}

#[test]
fn an_unknown_route_does_not_freeze_the_account() {
    let mut case = Case::new(1_000).peer_signed(1, false);
    let before = case.state.clone();
    let refused = case.try_prepare(1_000, Some("gone"));
    assert!(
        matches!(&refused, Err(EntityKernelError::RejectedEntityTx { detail, .. })
            if detail == "DISPUTE_START_CROSS_J_ROUTE_MISSING:gone"),
        "{refused:?}"
    );
    assert_eq!(case.state, before);
    assert!(case.mutations.is_empty() && case.events.is_empty());
}

/// The peer's board needs its signer and another registered Entity, which signs through its
/// own board.
/// Parity: `verifyHankoForHash` with `observerState`.
#[test]
fn a_proof_signed_through_a_registered_member_entity_verifies() {
    use xln_rscore_hanko::abi::word_from_usize as word;
    use xln_rscore_hanko::codec::{
        WireClaim, pack_hanko_signatures, recover_hanko_signatures, unpack_hanko_signatures,
    };
    use xln_rscore_hanko::{
        BoardMember, HankoEnvelope, SemanticClaim, decode_hanko_envelope, encode_hanko_envelope,
        hash_hanko_board_claim,
    };
    const CHILD: [u8; 32] = [3; 32];
    let delays = BoardDelays::default();
    let seat = |entity_id| BoardMember {
        entity_id,
        weight: 1,
    };
    let claim = |entity_id, members: &[usize]| WireClaim {
        entity_id,
        entity_indexes: members.iter().copied().map(word).collect(),
        weights: vec![word(1); members.len()],
        threshold: word(members.len()),
        board_change_delay: delays.board_change_delay,
        control_change_delay: delays.control_change_delay,
        dividend_change_delay: delays.dividend_change_delay,
    };
    for child_known in [true, false] {
        let mut case = Case::new(1_000).peer_signed(3, false).preparing(ready());
        let proof = case.view.counterparty_dispute.as_mut().expect("proof");
        // The same key signs; only the claims around its signature differ.
        let single = decode_hanko_envelope(proof.hanko.as_ref().expect("Hanko")).expect("envelope");
        let signatures = unpack_hanko_signatures(&single.packed_signatures).expect("signature");
        let signer = recover_hanko_signatures(&proof.hash, &single.packed_signatures)
            .expect("signer")[0]
            .signer_entity_id;
        let parent_board = hash_hanko_board_claim(&SemanticClaim {
            entity_id: [2; 32],
            members: vec![seat(signer), seat(CHILD)],
            threshold: 2,
            delays,
        });
        proof.hanko = Some(
            encode_hanko_envelope(&HankoEnvelope {
                placeholders: vec![],
                packed_signatures: pack_hanko_signatures(&signatures).expect("packed"),
                // Index 0 is the signer, 1 the first claim.
                claims: vec![claim(CHILD, &[0]), claim([2; 32], &[0, 1])],
                member_signatures: vec![],
            })
            .expect("nested envelope"),
        );
        let boards = case.state.certified_board_state.as_mut().expect("boards");
        let known = *boards.resolve(&[2; 32]).expect("peer board");
        let child_board = known.board_hash;
        boards
            .put(crate::CertifiedBoardRecord {
                board_hash: parent_board,
                board_epoch: known.board_epoch + 1,
                ..known
            })
            .expect("parent board");
        if child_known {
            boards
                .put(crate::CertifiedBoardRecord {
                    entity_id: CHILD,
                    board_hash: child_board,
                    ..known
                })
                .expect("child board");
        }
        case.start().expect("answered");
        assert_eq!(
            case.batch().dispute_starts.len(),
            usize::from(child_known),
            "{:?}",
            case.messages()
        );
    }
}

#[test]
fn start_needs_a_fresh_proof_that_still_verifies() {
    let stale = "❌ Stale dispute proof nonce 3 (on-chain=3) - reopen required";
    let mut case = Case::new(1_000).peer_signed(3, false).preparing(ready());
    case.view.j_nonce = 3;
    case.start().expect("stale");
    assert_eq!(case.messages(), [stale]);

    // The board that signed it is gone and has no grace left.
    let mut case = Case::new(1_000).peer_signed(3, false).preparing(ready());
    case.state.certified_board_state = None;
    case.start().expect("unverifiable");
    assert_eq!(
        case.messages(),
        [
            "❌ Counterparty dispute proof invalid for current account snapshot; nonce=3 onChain=0 source=counterpartyHanko"
        ]
    );
    assert!(case.mutations.is_empty() && case.batch().dispute_starts.is_empty());

    // A digest other than the one we verified is our own corruption.
    let mut case = Case::new(1_000).peer_signed(3, false).preparing(ready());
    case.view.counterparty_dispute.as_mut().unwrap().hash = [0x33; 32];
    let error = case.start().expect_err("corrupt digest");
    assert!(error.to_string().contains("DISPUTE_STORED_HASH_MISMATCH"));
}

#[test]
fn start_is_queued_once_across_every_batch() {
    let mut case = Case::new(1_000).peer_signed(1, false).preparing(ready());
    case.start().expect("start");
    case.events.clear();
    case.mutations.clear();
    let j_state = case.state.j_batch_state.as_mut().unwrap();
    let batch = std::mem::take(&mut j_state.batch);
    j_state.sent_batch = Some(sent(batch));
    case.start().expect("repeat");
    assert_eq!(
        case.messages(),
        [
            "ℹ️ disputeStart queued to current batch while sentBatch nonce=1 is still pending",
            "ℹ️ disputeStart already queued for 0202 (awaiting batch lifecycle)",
        ]
    );
    assert!(case.mutations.is_empty() && case.batch().dispute_starts.is_empty());
}

/// Parity target: `keeps given evidence in one spelling, as Rust does` in
/// `core/__tests__/security/dispute/dispute-arguments.test.ts`.
#[test]
fn start_reads_given_evidence_in_capitals() {
    let evidence = ethabi::encode(&[Token::Array(vec![Token::Bytes(vec![0xab])])]);
    let capitals = hex(&evidence).to_uppercase().replacen("0X", "0x", 1);
    let mut case = Case::new(1_000).peer_signed(1, false).preparing(ready());
    let views = case.views();
    apply_start(
        &mut case.state,
        DisputeStartEntityTx {
            counterparty_entity_id: PEER.into(),
            description: None,
            cross_jurisdiction_route_id: None,
            starter_initial_arguments: Some(capitals),
        },
        &views,
        None,
        &mut case.mutations,
        &mut case.outputs,
        &mut case.events,
    )
    .expect("start");
    let start = case.batch().dispute_starts.remove(0);
    assert_eq!(start.starter_initial_arguments, evidence);
}

/// TS "the secret of a payment that pays us leaves in the batch before the start".
#[test]
fn start_publishes_the_secrets_we_know_ahead_of_itself() {
    let mut case = Case::new(1_000)
        .with_known_payment()
        .peer_signed(1, false)
        .preparing(ready());
    case.start().expect("start");
    let batch = case.batch();
    let reveal = SecretReveal {
        transformer: TRANSFORMER,
        secret: SECRET,
    };
    assert_eq!(batch.reveal_secrets, [reveal]);
    assert!(batch.dispute_starts[0].starter_initial_arguments.is_empty());
    assert_eq!(case.outputs.len(), 1, "one broadcast request");
    assert_eq!(
        case.messages()[0],
        "🔓 Queued 1 immediate payment reveal(s) for disputed 0202"
    );
    let j_state = case.state.j_batch_state.as_ref().unwrap();
    assert!(j_state.auto_broadcast_draft);
    let next = crate::local_control::next_broadcast(j_state, 1, true)
        .unwrap()
        .expect("deadline batch");
    assert_eq!(next.selected.reveal_secrets, batch.reveal_secrets);
    assert!(next.selected.dispute_starts.is_empty());
    assert_eq!(next.draft.dispute_starts, batch.dispute_starts);
}

#[test]
fn repeated_pull_starts_share_one_kernel_broadcast_or_wait_for_the_receipt() {
    use crate::{
        AdmittedLocalEntityTx, LocalEntityControlTx, LocalEntityFinancialTx, LocalEntityTx,
    };

    let mut board = crate::j_batch::recovery::tests::authority();
    board.config.validators.push("next".into());
    board.config.shares.insert("next".into(), 1);
    board.leader_state.active_validator_id = "next".into();
    board.leader_state.view = 1;
    let admitted = |tx| AdmittedLocalEntityTx {
        signer_id: board.leader_state.active_validator_id.clone(),
        board_epoch: 0,
        tx,
    };
    let start = admitted(LocalEntityTx::Financial(
        LocalEntityFinancialTx::DisputeStart(DisputeStartEntityTx {
            counterparty_entity_id: PEER.into(),
            description: None,
            cross_jurisdiction_route_id: None,
            starter_initial_arguments: None,
        }),
    ));
    let broadcast = admitted(LocalEntityTx::Control(LocalEntityControlTx::JBroadcast {
        fee_overrides: None,
        automatic: false,
    }));
    for (inputs, expected) in [
        (
            vec![broadcast.clone(), start.clone()],
            "ENTITY_J_BROADCAST_MUST_BE_LAST",
        ),
        (
            vec![broadcast.clone(), broadcast.clone()],
            "ENTITY_J_BROADCAST_DUPLICATE",
        ),
        (
            vec![broadcast.clone(), start.clone(), broadcast],
            "ENTITY_J_BROADCAST_DUPLICATE",
        ),
    ] {
        let result = crate::kernel::apply_entity_transitions(
            Case::new(1_000).state,
            Default::default(),
            Vec::new(),
            &Default::default(),
            inputs,
            &Default::default(),
            &Default::default(),
            None,
            Some(&board),
            None,
            &crate::DeterministicContext::hlt_default(),
        );
        assert!(
            matches!(result, Err(crate::EntityKernelError::RejectedEntityTx {kind: "j_broadcast", detail}) if detail == expected)
        );
    }
    for (pending, manual) in [(false, false), (true, false), (false, true)] {
        let mut case = Case::new(1_000)
            .with_pull(true)
            .peer_signed(1, false)
            .preparing(ready());
        let mut lane = JBatchState::default();
        lane.batch
            .reserve_to_reserve
            .push(crate::j_batch::ReserveToReserve {
                receiving_entity: [0x55; 32],
                token_id: 1.into(),
                amount: 1.into(),
            });
        lane.status = crate::JBatchStatus::Accumulating;
        if pending {
            lane.sent_batch = Some(sent(lane.batch.clone()));
            lane.status = crate::JBatchStatus::Sent;
        }
        let original_sent = lane.sent_batch.clone();
        case.state.j_batch_state = Some(lane);
        case.state.known_accounts.insert(PEER.into());
        let views = case.views();
        let mut inputs = vec![start.clone(), start.clone()];
        if manual {
            inputs.push(admitted(LocalEntityTx::Control(
                LocalEntityControlTx::JBroadcast {
                    fee_overrides: None,
                    automatic: false,
                },
            )));
        }
        let result = crate::kernel::apply_entity_transitions(
            case.state,
            Default::default(),
            Vec::new(),
            &Default::default(),
            inputs,
            &views,
            &Default::default(),
            None,
            Some(&board),
            None,
            &crate::DeterministicContext::hlt_default(),
        )
        .expect("one start");
        let lane = result.state.j_batch_state.expect("batch");
        let said = messages(&result.local_events);
        let started = said
            .iter()
            .filter(|text| text.contains("Dispute started vs"));
        assert_eq!(started.count(), 1);
        if manual {
            // The start leaves ahead of the transfer, which was signed with it and follows by itself.
            assert_eq!(result.j_outputs.len(), 1);
            let sent = lane.sent_batch.expect("sent").batch;
            assert_eq!(sent.dispute_starts.len(), 1);
            assert!(sent.reserve_to_reserve.is_empty());
            assert_eq!(lane.recovery_batches.len(), 1);
            assert!(lane.auto_broadcast_draft);
        } else {
            assert_eq!(lane.batch.dispute_starts.len(), 1);
            assert_eq!(lane.sent_batch, original_sent);
            assert!(lane.auto_broadcast_draft);
            assert!(result.j_outputs.is_empty());
        }
        if pending || manual {
            assert!(result.routed_entity_outputs.is_empty());
        } else {
            let [output] = result.routed_entity_outputs.as_slice() else {
                panic!("expected one leader request")
            };
            let bound = output
                .clone()
                .bind_projected_target_signer(OWNER, &board.leader_state.active_validator_id)
                .unwrap();
            assert_eq!(bound.target_signer_id.as_deref(), Some("next"));
            assert!(crate::j_batch::broadcast::is_self_broadcast(&bound, OWNER));
        }
    }
}

/// The executor may mine a signed settlement any time. Then nonce 3 is spent, and a start signed with it reverts for
/// ever: our money stays locked, and every batch that carries this start fails with it.
#[test]
fn start_takes_the_proof_that_follows_a_signed_settlement() {
    let mut case = Case::new(1_000).peer_signed(5, true);
    case.view.post_settlement_dispute = case.view.counterparty_dispute.take();
    let mut case = case.peer_signed(3, false).preparing(ready());
    case.start().expect("start");
    let start = &case.batch().dispute_starts[0];
    assert_eq!((start.nonce, start.proposer_is_left), (5.into(), true));
    let [(account, adopt), (_, lifecycle)] = case.mutations.as_slice() else {
        panic!("the proof moves before the status")
    };
    assert_eq!(account, PEER);
    assert_eq!(adopt, &AccountEnvelopeMutation::AdoptPostSettlementDispute);
    assert!(matches!(
        lifecycle,
        AccountEnvelopeMutation::ReplaceDisputeLifecycle { .. }
    ));
    adopt.project_dispute(&mut case.view);
    assert_eq!(case.view.counterparty_dispute.expect("proof").nonce, 5);
    assert!(case.view.post_settlement_dispute.is_none());
}

#[test]
fn pull_start_joins_a_busy_draft_and_asks_the_active_leader_to_send_it() {
    let busy = || {
        let mut case = Case::new(1_000)
            .with_pull(true)
            .peer_signed(1, false)
            .preparing(ready());
        let mut lane = JBatchState::default();
        lane.batch
            .reserve_to_reserve
            .push(crate::j_batch::ReserveToReserve {
                receiving_entity: [0x55; 32],
                token_id: 1.into(),
                amount: 1.into(),
            });
        case.state.j_batch_state = Some(lane);
        case
    };
    let mut case = busy();
    case.start().expect("start");
    assert_eq!(case.batch().dispute_starts.len(), 1);
    assert_eq!(case.batch().reserve_to_reserve.len(), 1);
    let [output] = case.outputs.as_slice() else {
        panic!("an idle draft needs an actual broadcast")
    };
    let output = output.clone();
    assert!(
        output
            .clone()
            .bind_projected_target_signer(OWNER, "")
            .is_err()
    );
    let leader = format!("0x{}", "32".repeat(20));
    let bound = output.bind_projected_target_signer(OWNER, &leader).unwrap();
    assert_eq!(bound.target_signer_id, Some(leader));
    let crate::LocalEntityOutputTx::Projected(tx) = &bound.entity_txs[0] else {
        panic!("expected projected broadcast")
    };
    assert_eq!(tx.kind, EntityTxKind::JBroadcast);

    // The receipt of a sent batch owns the next broadcast.
    let mut case = busy();
    let sent = sent(case.batch());
    case.state.j_batch_state.as_mut().unwrap().sent_batch = Some(sent.clone());
    case.start().expect("start behind a sent batch");
    assert!(case.outputs.is_empty());
    assert_eq!(case.batch().dispute_starts.len(), 1);
    let lane = case.state.j_batch_state.as_ref().unwrap();
    assert_eq!(lane.sent_batch, Some(sent));
    assert!(lane.auto_broadcast_draft);
}

#[test]
fn nonstarter_accepts_the_started_state_at_once() {
    let mut case = Case::new(1_000);
    let hash = case.body_hash();
    case = case.disputed(false, 1, hash, 0);
    case.finalize().expect("finalize");
    let batch = case.batch();
    let [queued] = batch.dispute_finalizations.as_slice() else {
        panic!("one finalization")
    };
    assert_eq!(
        (queued.initial_nonce, queued.final_nonce),
        (1.into(), 1.into())
    );
    assert!(!queued.proposer_is_left && !queued.started_by_left && !queued.cooperative);
    assert_eq!(queued.submit_not_before_timestamp, None);
    assert_eq!(queued.initial_proofbody_hash, hash);
    assert_eq!(proof_body_hash(&queued.final_proofbody).unwrap(), hash);
    assert!(queued.sig.is_empty() && queued.starter_arguments.is_empty());
    assert!(queued.other_arguments.is_empty());
    assert_eq!(lifecycle(&case.mutations[0]), ("disputed", false, true));
    assert_eq!(
        active_of(&case.mutations[0]).bool_field("finalizeQueued"),
        Some(true)
    );
    assert_eq!(
        case.messages(),
        ["⚖️ Dispute finalized vs 0202 (test) - use jBroadcast to commit"]
    );
}

#[test]
fn a_body_the_chain_chose_and_we_never_committed_waits_for_its_holder() {
    let hash = [0x5a; 32];
    let mut case = Case::new(1_000).disputed(false, 1, hash, 0);
    case.finalize().expect("never fatal");
    assert!(case.mutations.is_empty() && case.batch().dispute_finalizations.is_empty());
    let expected = format!(
        "⏳ Dispute final body {} is not our committed state; its holder finalizes",
        hex(&hash)
    );
    assert_eq!(case.messages(), [expected]);
}

/// The other way into a batch: `an_end_that_reads_a_target_pull_enters_no_batch_before_its_day`.
#[test]
fn nobody_asks_for_an_end_that_reads_a_target_pull_before_its_day() {
    let shared: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/dispute-end-awaits-reveal-v1.json"
    ))
    .unwrap();
    let row = &shared["queuedEnd"];
    let at = |name: &str| {
        row.pointer(name)
            .and_then(serde_json::Value::as_u64)
            .unwrap()
    };
    for (started_by_us, asked) in [
        (false, "/startedByHub/asked"),
        (true, "/startedByUser/asked"),
    ] {
        for (now, queued) in [
            (at("/carryAfter") + 1, 0),
            (at(asked) - 1, 0),
            (at(asked), 1),
        ] {
            let mut case = Case::new(now * 1_000).with_pull(false);
            let hash = case.body_hash();
            case = case.disputed(started_by_us, 7, hash, at("/timeout"));
            case.set_active(
                "disputeStartTimestamp",
                number(at("/start"), "test").unwrap(),
            );
            case.finalize().expect("an answer");
            let count = case.batch().dispute_finalizations.len();
            assert_eq!(count, queued, "{asked} at {now}: {:?}", case.messages());
        }
    }
}

#[test]
fn an_unregistered_pull_counter_never_finalizes() {
    let mut case = Case::new(86_402_000).with_pull(true).peer_signed(8, false);
    let hash = case.body_hash();
    case = case.disputed(false, 7, hash, 100);
    case.set_active("disputeStartTimestamp", number(1, "test").unwrap());
    case.finalize().expect("wait");
    assert!(case.batch().dispute_finalizations.is_empty());
    assert!(case.mutations.is_empty(), "must not latch finalizeQueued");
    assert_eq!(
        case.messages(),
        ["⏳ Counter-proof must be locked on-chain before finalization"]
    );
}

#[test]
fn starter_waits_for_the_timeout_and_for_the_peer_after_a_counter() {
    let mut case = Case::new(99_000);
    let hash = case.body_hash();
    case = case.disputed(true, 1, hash, 100);
    case.finalize().expect("too early");
    assert_eq!(
        case.messages(),
        ["❌ disputeFinalize too early: nowSec=99, timeoutSec=100, starter-unilateral"]
    );
    case.state.timestamp = 100_000;
    case.finalize().expect("at the timeout");
    assert_eq!(
        case.batch().dispute_finalizations[0].submit_not_before_timestamp,
        Some(100)
    );

    // The chain selected a counter: the peer gets its 20 s first.
    let mut case = Case::new(100_000).disputed(true, 1, [9; 32], 100);
    case.set_active("selectedCounterNonce", number(2, "test").unwrap());
    case.set_active("selectedCounterProposerIsLeft", CanonicalValue::Bool(true));
    let selected = CanonicalValue::String(hex(&case.body_hash()));
    case.set_active("selectedCounterProofbodyHash", selected);
    case.finalize().expect("grace");
    assert_eq!(
        case.messages(),
        ["⏳ Starter waits for non-starter counter-proof grace until 120"]
    );
    assert_eq!(case.hook_at(), Some(120_000));
    case.state.timestamp = 120_000;
    case.finalize().expect("after grace");
    let batch = case.batch();
    let queued = &batch.dispute_finalizations[0];
    assert_eq!(queued.submit_not_before_timestamp, Some(120));
    assert_eq!(
        (queued.initial_nonce, queued.final_nonce),
        (1.into(), 2.into())
    );
    assert!(queued.sig.is_empty(), "the chain already holds the counter");
}

#[test]
fn reveals_leave_before_a_finalization() {
    let mut case = Case::new(1_000);
    let hash = case.body_hash();
    case = case.disputed(false, 1, hash, 100);
    let mut batch = JBatchState::default();
    batch
        .batch
        .hash_ladder_registrations
        .push(HashLadderRegistration {
            full_hash: [1; 32],
            partial_root: [2; 32],
            witness: HashLadderWitness {
                fill_ratio: 1,
                full_secret: [0; 32],
                reveals: [[0; 32]; 4],
            },
        });
    case.state.j_batch_state = Some(batch);
    case.finalize().expect("deferred");
    assert!(case.batch().dispute_finalizations.is_empty() && case.mutations.is_empty());
    assert_eq!(case.outputs.len(), 1);
    assert_eq!(case.hook_at(), Some(2_000));
    assert_eq!(
        case.messages(),
        ["⏳ disputeFinalize deferred: 1 hashLadderReveal(s) must broadcast first"]
    );
}

#[test]
fn nonstarter_answers_an_old_start_before_the_timeout() {
    // Our newer proof has other money in it.
    let mut case = Case::new(50_000)
        .peer_signed(8, false)
        .disputed(false, 7, [9; 32], 100);
    assert!(case.closes_at_once());
    case.finalize().expect("early");
    let batch = case.batch();
    let queued = &batch.dispute_finalizations[0];
    assert_eq!(
        (queued.initial_nonce, queued.final_nonce),
        (7.into(), 8.into())
    );
    assert!(!queued.sig.is_empty());
    assert_eq!(queued.submit_not_before_timestamp, None);

    // The same body under a newer nonce settles equally at the timeout.
    let mut case = Case::new(50_000).peer_signed(8, false);
    let hash = case.body_hash();
    case = case.disputed(false, 7, hash, 100);
    assert!(!case.closes_at_once());

    // At the timeout the ordinary path takes over.
    let mut case = Case::new(100_000)
        .peer_signed(8, false)
        .disputed(false, 7, [9; 32], 100);
    assert!(!case.closes_at_once());
}

/// A payer that closed at once would take back a payment that its Hub still owes downstream.
#[test]
fn a_payment_that_may_still_be_revealed_holds_the_dispute_open() {
    for with_payment in [false, true] {
        let mut case = Case::new(50_000);
        if with_payment {
            case = case.with_known_payment();
        }
        let mut case = case.peer_signed(8, false).disputed(false, 7, [9; 32], 100);
        assert_eq!(case.closes_at_once(), !with_payment);
        case.finalize().expect("decision");
        assert_eq!(case.batch().dispute_finalizations.is_empty(), with_payment);
        if with_payment {
            // The payment ends at 1,000 s, long after T.
            assert_eq!(case.hook_at(), Some(1_001_000));
            assert_eq!(case.messages(), ["⏳ Finalization waits until 1001"]);
        }
    }
}

/// Which starter arguments a final proof takes. The Court test and TypeScript read the same file.
#[test]
fn a_final_proof_takes_the_starter_arguments_that_the_court_expects() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../../core/__tests__/rscore/starter-arguments-vectors.json"
    ))
    .expect("vectors");
    let body = |value: &serde_json::Value| match value.as_str().expect("body") {
        "initial" => [1; 32],
        "newer" => [2; 32],
        "third" => [3; 32],
        other => panic!("unknown body {other}"),
    };
    let started = &vectors["started"];
    let cases = vectors["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let nonce = started["nonce"].as_u64().expect("nonce");
        let mut row = Case::new(0).disputed(true, nonce, body(&started["body"]), 100);
        let text = |value: &str| CanonicalValue::String(value.into());
        row.set_active("starterInitialArguments", text("0x11"));
        if !case["named"].is_null() {
            row.set_active("starterCounterArguments", text("0x22"));
            row.set_active(
                "starterCounterProofbodyHash",
                text(&hex(&body(&case["named"]))),
            );
        }
        let active = finalize::ActiveDispute::read(row.view.active_dispute.as_ref().unwrap())
            .expect("active dispute");
        let expected: &[u8] = match case["takes"].as_str().expect("takes") {
            "initial" => &[0x11],
            "counter" => &[0x22],
            "none" => &[],
            other => panic!("unknown arguments {other}"),
        };
        assert_eq!(
            active.starter_arguments_for(&body(&case["final"]["body"])),
            expected,
            "{}",
            case["name"]
        );
    }
}

/// The peer may answer our start with our unanswered proposal, so the start binds our arguments to it.
#[test]
fn start_binds_our_arguments_to_our_unanswered_proposal() {
    let start = |nonce, proposer_is_left, same_body: bool, rebuilt: bool| {
        let mut case = Case::new(1_000)
            .with_queued_fill()
            .peer_signed(7, false)
            .preparing(ready());
        let mut next = case.view.proof_body.clone();
        if !same_body {
            next.as_mut().unwrap().offdeltas = vec![1.into()];
        }
        let next_hash = hashed_body(&next, "test").expect("next body").1;
        case.view.pending_dispute = Some(proposal((nonce, proposer_is_left), next_hash));
        case.view.post_pending = Some(xln_rscore_batch::PostPendingDisputeView {
            proof_body: if rebuilt {
                next
            } else {
                case.view.proof_body.clone()
            },
            swap_offers: case.view.swap_offers.clone(),
            mempool_swap_fills: case.view.pending_swap_fills.clone(),
        });
        case.start().expect("start");
        let proof = case.batch().dispute_starts.remove(0);
        assert!(!proof.starter_initial_arguments.is_empty());
        let bound = proof.starter_counter_proofbody_hash;
        let expected = if bound == ZERO_WORD {
            Vec::new()
        } else {
            proof.starter_initial_arguments
        };
        assert_eq!(proof.starter_counter_arguments, expected);
        (bound, next_hash)
    };
    let (bound, expected) = start(8, true, false, true);
    assert_eq!(bound, expected);
    // At one nonce the left proposer wins, as in the court.
    let (bound, expected) = start(7, true, false, true);
    assert_eq!(bound, expected);
    // The chain takes the initial arguments for the committed body, so the start does not name it.
    assert_eq!(start(8, true, true, true).0, ZERO_WORD);
    // It does not outrank the peer's proof, or it cannot be rebuilt.
    assert_eq!(start(7, false, false, true).0, ZERO_WORD);
    assert_eq!(start(8, true, false, false).0, ZERO_WORD);
}

fn proposal(
    (nonce, proposer_is_left): (u64, bool),
    proof_body_hash: [u8; 32],
) -> xln_rscore_engine::DisputeDraft {
    xln_rscore_engine::DisputeDraft {
        hanko: None,
        hash: [0x88; 32],
        nonce,
        proposer_is_left,
        proof_body_hash,
    }
}

/// Both argument sets share one contract limit. The initial ones stay.
#[test]
fn counter_arguments_that_do_not_fit_are_left_out() {
    let mut case = Case::new(1_000).with_queued_fill().peer_signed(7, false);
    let hash = case.body_hash();
    case.view.pending_dispute = Some(proposal((8, true), hash));
    case.view.post_pending = Some(xln_rscore_batch::PostPendingDisputeView {
        proof_body: case.view.proof_body.clone(),
        swap_offers: case.view.swap_offers.clone(),
        mempool_swap_fills: case.view.pending_swap_fills.clone(),
    });
    let own = own_arguments(&case.view).expect("own arguments");
    let mut lost = case.view.clone();
    lost.post_pending = None;
    let without = counter_evidence(&lost, (7, false), &[9; 32], &[1]).expect("a start goes out");
    assert_eq!(without, (Vec::new(), ZERO_WORD));
    let evidence = |bytes: usize| {
        counter_evidence(&case.view, (7, false), &[9; 32], &vec![1; bytes])
            .expect("counter evidence")
    };
    let room = MAX_ARGUMENT_BYTES - own.len();
    assert_eq!(evidence(room), (own, hash));
    assert_eq!(evidence(room + 1), (Vec::new(), ZERO_WORD));
}
