use std::collections::BTreeMap;

use serde_json::{Value, json};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::*;
use crate::local_financial::{
    dispute_fixtures::{known_payment, messages},
    test_fixtures::{account_view, dispute_view},
};
use crate::scheduler::{CrontabTaskMethod, CrontabTaskState};
use crate::{EntityJOutput, JBatchState, LocalEntityControlTx};

pub(in crate::j_batch) const OWNER: &str =
    "0x1111111111111111111111111111111111111111111111111111111111111111";
const DEPOSITED: [u8; 32] = [0x22; 32];
const DISPUTED: [u8; 32] = [0x33; 32];

fn work_batch() -> JBatch {
    let deposit = |entity| crate::j_batch::EntityAmount {
        entity,
        amount: 10.into(),
    };
    let withdrawal = |nonce: u64| crate::j_batch::CollateralToReserve {
        counterparty: DEPOSITED,
        token_id: 1.into(),
        amount: 1.into(),
        nonce: nonce.into(),
        sig: vec![0x66],
    };
    JBatch {
        reserve_to_collateral: vec![crate::j_batch::ReserveToCollateral {
            token_id: 1.into(),
            receiving_entity: [0x11; 32],
            pairs: vec![deposit(DEPOSITED), deposit([0x44; 32])],
        }],
        collateral_to_reserve: vec![withdrawal(5), withdrawal(6)],
        dispute_finalizations: vec![crate::j_batch::FinalDisputeProof {
            counterentity: DISPUTED,
            initial_nonce: 1.into(),
            final_nonce: 2.into(),
            proposer_is_left: true,
            initial_proofbody_hash: [0x44; 32],
            final_proofbody: crate::j_batch::ProofBody {
                watch_seed: [0x55; 32],
                left_response_seconds: 1,
                right_response_seconds: 1,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: Vec::new(),
            },
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: vec![0x66],
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        }],
        ..JBatch::default()
    }
}

fn batch_state(name: &str) -> Option<JBatchState> {
    let batch = if name == "rebroadcast-empty" {
        JBatch::default()
    } else {
        work_batch()
    };
    let base = JBatchState {
        broadcast_count: 1,
        entity_nonce: Some(6),
        ..JBatchState::default()
    };
    match name {
        "clear-nothing" => None,
        "abort-nothing" | "clear-draft" => Some(JBatchState {
            batch,
            status: JBatchStatus::Accumulating,
            ..base
        }),
        _ => Some(JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                encoded_batch: crate::encode_j_batch(&batch).expect("batch"),
                batch,
                batch_hash: [0x88; 32],
                entity_nonce: 7,
                first_submitted_at: 1_000,
                last_submitted_at: 1_000,
                submit_attempts: 1,
                fee_overrides: match name {
                    "abort-requeues" => None,
                    "abort-requeues-approved" => Some(crate::j_batch::JBatchFeeOverrides {
                        max_fee_per_gas_wei: Some("30".into()),
                        ..Default::default()
                    }),
                    _ => Some(crate::j_batch::JBatchFeeOverrides {
                        gas_bump_bps: Some(250),
                        ..Default::default()
                    }),
                },
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: JBatchStatus::Sent,
            ..base
        }),
    }
}

fn command(name: &str) -> LocalEntityControlTx {
    match name {
        "abort-requeues"
        | "abort-requeues-approved"
        | "abort-requeues-raised"
        | "abort-nothing" => LocalEntityControlTx::JAbortSentBatch {
            reason: None,
            requeue_to_current: true,
        },
        "abort-drops" => LocalEntityControlTx::JAbortSentBatch {
            reason: Some("stuck".into()),
            requeue_to_current: false,
        },
        "clear-draft" => LocalEntityControlTx::JClearBatch {
            reason: Some("fresh".into()),
        },
        "clear-nothing" => LocalEntityControlTx::JClearBatch { reason: None },
        "rebroadcast-with-bump" => LocalEntityControlTx::JRebroadcast {
            gas_bump_bps: Some(500),
        },
        _ => LocalEntityControlTx::JRebroadcast { gas_bump_bps: None },
    }
}

fn views() -> AccountViews {
    let mut deposited = account_view();
    deposited.submitted_rebalance_tokens = vec![1, 3];
    deposited.dispute = Some(dispute_view());
    deposited.dispute.as_mut().expect("view").j_nonce = 5;
    let mut disputed = account_view();
    let mut view = dispute_view();
    view.status = "disputed".into();
    view.active_dispute = Some(CanonicalValue::Object(vec![(
        "finalizeQueued".into(),
        CanonicalValue::Bool(true),
    )]));
    disputed.dispute = Some(view);
    BTreeMap::from([
        (encode_hex_prefixed(&DEPOSITED), deposited),
        (encode_hex_prefixed(&DISPUTED), disputed),
    ])
}

pub(crate) fn authority() -> crate::EntityFrameAuthority {
    let text = |value: String| CanonicalValue::String(value);
    let chain = CanonicalNumber::try_from_u64(31_337).expect("chain");
    crate::EntityFrameAuthority {
        config: crate::EntityConsensusConfig {
            mode: crate::ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec!["validator".into()],
            shares: BTreeMap::from([("validator".into(), 1)]),
            jurisdiction: Some(CanonicalValue::Object(vec![
                ("name".into(), text("batch-recovery".into())),
                ("chainId".into(), CanonicalValue::Number(chain)),
                (
                    "depositoryAddress".into(),
                    text(format!("0x{}", "a1".repeat(20))),
                ),
            ])),
        },
        leader_state: crate::EntityLeaderState {
            active_validator_id: "validator".into(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

/// What the latches do to the two Accounts of `views`.
fn latched(latches: &Latches) -> (Vec<u32>, bool) {
    let mut submitted = vec![1, 3];
    let mut finalize_queued = true;
    for (account, latch) in latches {
        match latch {
            AccountEnvelopeMutation::SetRebalanceSubmittedAt {
                token_id,
                submitted_at: None,
            } if account == &encode_hex_prefixed(&DEPOSITED) => {
                submitted.retain(|token| token != token_id);
            }
            AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                status,
                active_dispute: Some(active),
                ..
            } if account == &encode_hex_prefixed(&DISPUTED) && status == "disputed" => {
                finalize_queued = active.bool_field("finalizeQueued").expect("flag");
            }
            other => panic!("unexpected latch for {account}: {other:?}"),
        }
    }
    (submitted, finalize_queued)
}

fn status_text(status: JBatchStatus) -> &'static str {
    match status {
        JBatchStatus::Empty => "empty",
        JBatchStatus::Accumulating => "accumulating",
        JBatchStatus::Sent => "sent",
        JBatchStatus::Failed => "failed",
    }
}

fn run(name: &str) -> Value {
    let mut state = EntityStateSlice::empty(OWNER, 1_000);
    state.known_accounts = views().keys().cloned().collect();
    state.j_batch_state = batch_state(name);
    let mut events = Vec::new();
    let result = crate::apply_local_entity_control_tx(
        &mut state,
        command(name),
        &mut events,
        &authority(),
        0,
        &views(),
    )
    .expect("operator command");
    let bump = |fees: &Option<crate::j_batch::JBatchFeeOverrides>| {
        fees.as_ref().and_then(|fees| fees.gas_bump_bps)
    };
    let intents = result.j_outputs.iter().map(|output| match output {
        EntityJOutput::BatchIntent { fee_overrides, .. } => bump(fee_overrides),
        other => panic!("unexpected output {other:?}"),
    });
    let (submitted, finalize_queued) = latched(&result.envelope_mutations);
    let batch = state.j_batch_state.as_ref();
    let recovered = batch.map_or(&[][..], |batch| &batch.recovery_batches);
    json!({
        "name": name,
        "events": messages(&events),
        "status": batch.map(|batch| status_text(batch.status)),
        "draftFinalizations": batch.map_or(0, |batch| batch.batch.dispute_finalizations.len()),
        "selfBroadcasts": result.self_broadcast.iter().map(|tx| {
            assert_eq!(tx.kind, crate::EntityTxKind::JBroadcast);
            "j_broadcast"
        }).collect::<Vec<_>>(),
        "draftReserveToCollateral": batch.map_or(0, |batch| batch.batch.reserve_to_collateral.len()),
        "draftNonces": state.j_batch_state.as_ref().map_or_else(Vec::new, |lane| {
            let withdrawals = lane.batch.collateral_to_reserve.iter();
            withdrawals.map(|op| op.nonce.as_u64()).collect()
        }),
        "recoveredNonces": recovered
            .iter()
            .flat_map(|batch| &batch.collateral_to_reserve)
            .map(|op| op.nonce.as_u64())
            .collect::<Vec<_>>(),
        "recoveredFinalizations": recovered
            .iter()
            .map(|batch| batch.dispute_finalizations.len())
            .sum::<usize>(),
        "sentGasBumpBps": batch
            .and_then(|batch| batch.sent_batch.as_ref())
            .and_then(|sent| bump(&sent.fee_overrides)),
        "intentGasBumpBps": intents.collect::<Vec<_>>(),
        "submittedTokens": submitted,
        "finalizeQueued": finalize_queued,
    })
}

fn abort_twice_in_kernel(
    authority: &crate::EntityFrameAuthority,
    accounts: &AccountViews,
    name: &str,
) -> Result<crate::kernel::EntityTransitionResult, EntityKernelError> {
    let mut state = EntityStateSlice::empty(OWNER, 1_000);
    state.known_accounts = accounts.keys().cloned().collect();
    state.j_batch_state = batch_state(name);
    let abort = crate::AdmittedLocalEntityTx {
        signer_id: authority.leader_state.active_validator_id.clone(),
        board_epoch: 0,
        tx: crate::LocalEntityTx::Control(command(name)),
    };
    crate::kernel::apply_entity_transitions(
        state,
        Default::default(),
        Vec::new(),
        &Default::default(),
        vec![abort.clone(), abort],
        accounts,
        &Default::default(),
        None,
        Some(authority),
        None,
        &crate::DeterministicContext::hlt_default(),
    )
}

#[test]
fn kernel_abort_routes_once_to_first_validator_after_leader_rotation() {
    let mut board = authority();
    board.config.validators.push("next".into());
    board.config.shares.insert("next".into(), 1);
    board.leader_state.active_validator_id = "next".into();
    board.leader_state.view = 1;
    let board = board.validate_and_normalize().expect("rotated board");
    for accounts in [views(), AccountViews::new()] {
        let result = abort_twice_in_kernel(&board, &accounts, "abort-requeues").expect("abort");
        assert!(result.j_outputs.is_empty());
        let lane = result.state.j_batch_state.expect("batch lane");
        assert_eq!(lane.recovery_batches.len(), 1);
        assert_eq!(lane.superseded_batches.len(), 1);
        let [output] = result.routed_entity_outputs.as_slice() else {
            panic!("one self-broadcast expected")
        };
        let bound = output
            .clone()
            .bind_projected_target_signer(OWNER, &board.leader_state.active_validator_id)
            .expect("bound output");
        assert_eq!(bound.entity_id, OWNER);
        assert_eq!(bound.target_signer_id.as_deref(), Some("validator"));
        assert!(matches!(
            bound.entity_txs.as_slice(),
            [crate::LocalEntityOutputTx::Projected(tx)] if tx.kind == crate::EntityTxKind::JBroadcast
        ));
    }
}

#[test]
fn kernel_abort_requires_a_first_validator_only_for_an_actual_broadcast() {
    for validators in [Vec::new(), vec![String::new(), "validator".into()]] {
        let mut board = authority();
        board.config.validators = validators;
        let accounts = AccountViews::new();
        assert!(matches!(
            abort_twice_in_kernel(&board, &accounts, "abort-requeues"),
            Err(EntityKernelError::InvalidLocalEntityTx { detail, .. })
                if detail == "J_BATCH_AUTO_BROADCAST_SIGNER_MISSING"
        ));
        let idle = abort_twice_in_kernel(&board, &accounts, "abort-nothing").expect("idle");
        assert!(idle.routed_entity_outputs.is_empty());
    }
}

#[test]
fn frame_shares_only_pure_self_broadcasts_and_latches_pending_work() {
    use crate::j_batch::broadcast::{Request, append, retain_first};

    let board = authority();
    let result = abort_twice_in_kernel(&board, &views(), "abort-requeues").expect("abort");
    let mut request = result.routed_entity_outputs[0].clone();
    request.target_signer_id = None;
    let mut remote = request.clone();
    remote.entity_id = "other".into();
    remote.target_signer_id = Some("peer".into());
    let mut mixed = request.clone();
    mixed.entity_txs.extend(request.entity_txs.clone());
    let mut state = result.state;
    let mut outputs = Vec::new();
    append(
        &mut state,
        Some(&board),
        Request::DeferredFinalize,
        [request.clone(), remote, mixed, request.clone()],
        &mut outputs,
    )
    .expect("deferred finalize");
    retain_first(&mut outputs, OWNER, false);
    assert_eq!(outputs.len(), 3);
    assert_eq!(outputs[0].target_signer_id.as_deref(), Some("validator"));
    assert_eq!(outputs[1].target_signer_id.as_deref(), Some("peer"));
    assert_eq!(outputs[2].target_signer_id, None);
    retain_first(&mut outputs, OWNER, true);
    assert_eq!(outputs.len(), 2);
    outputs.clear();
    append(
        &mut state,
        None,
        Request::DeferredFinalize,
        [request.clone()],
        &mut outputs,
    )
    .expect("optional first signer");
    assert!(outputs.is_empty());

    state.j_batch_state = batch_state("abort-requeues");
    for pending in [false, true] {
        if pending {
            state.j_batch_state.as_mut().unwrap().batch = work_batch();
        }
        append(
            &mut state,
            Some(&board),
            Request::Batch,
            [request.clone()],
            &mut outputs,
        )
        .expect("pending batch");
        assert!(outputs.is_empty());
        assert_eq!(
            state.j_batch_state.as_ref().unwrap().auto_broadcast_draft,
            pending
        );
    }
}

#[test]
fn operator_recovery_keeps_open_proofs_and_queues_only_the_aborted_work() {
    for name in ["abort-requeues", "abort-drops", "clear-draft"] {
        let mut state = EntityStateSlice::empty(OWNER, 1_000);
        let accounts = views();
        state.known_accounts = accounts.keys().cloned().collect();
        state.j_batch_state = batch_state(name);
        let result = crate::apply_local_entity_control_tx(
            &mut state,
            command(name),
            &mut Vec::new(),
            &authority(),
            0,
            &accounts,
        )
        .expect("operator command");
        assert!(result.j_outputs.is_empty());
        assert!(result.envelope_mutations.iter().all(|(_, change)| matches!(
            change,
            AccountEnvelopeMutation::SetRebalanceSubmittedAt { .. }
        )));
        let lane = state.j_batch_state.expect("lane");
        assert_eq!(lane.status, JBatchStatus::Accumulating, "{name}");
        let retained = if name == "clear-draft" {
            assert!(result.self_broadcast.is_none());
            assert!(lane.recovery_batches.is_empty());
            &lane.batch
        } else {
            let requeued = usize::from(name == "abort-requeues");
            assert_eq!(lane.recovery_batches.len(), requeued);
            let tx = result.self_broadcast.expect("self continuation");
            assert_eq!(tx.kind, crate::EntityTxKind::JBroadcast);
            let automatic = ("automatic".into(), CanonicalValue::Bool(true));
            assert_eq!(
                tx.frame_data(),
                Some(&CanonicalValue::Object(vec![automatic]))
            );
            &lane.batch
        };
        assert_eq!(
            retained.dispute_finalizations,
            work_batch().dispute_finalizations,
            "{name}"
        );
        if name != "abort-requeues" {
            assert_eq!(batch_op_count(retained), 1, "{name}");
        }
    }
}

#[test]
fn closed_exits_are_discarded_and_a_manual_draft_waits_for_its_operator() {
    let mut accounts = views();
    accounts
        .get_mut(&encode_hex_prefixed(&DISPUTED))
        .expect("account")
        .dispute = Some(dispute_view());
    for (name, auto) in [
        ("clear-draft", false),
        ("abort-drops", false),
        ("abort-drops", true),
        ("abort-nothing", true),
    ] {
        let mut state = EntityStateSlice::empty(OWNER, 1_000);
        state.known_accounts = accounts.keys().cloned().collect();
        let mut lane = batch_state(name).expect("lane");
        lane.auto_broadcast_draft = auto;
        if name == "abort-drops" {
            lane.batch = work_batch();
            lane.batch.dispute_finalizations.clear();
        }
        state.j_batch_state = Some(lane);
        let result = crate::apply_local_entity_control_tx(
            &mut state,
            command(name),
            &mut Vec::new(),
            &authority(),
            0,
            &accounts,
        )
        .expect("operator command");
        assert!(result.self_broadcast.is_none(), "{name}");
        let lane = state.j_batch_state.expect("lane");
        assert!(lane.recovery_batches.is_empty());
        if name == "clear-draft" {
            assert_eq!(lane.status, JBatchStatus::Empty);
            assert_eq!(lane.batch, JBatch::default());
        }
    }
}

#[test]
fn operator_batch_commands_match_the_typescript_vector() {
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../fixtures/entity-routing-semantics/j-batch-recovery-v1.json"
    ))
    .expect("vector");
    assert_eq!(vectors.len(), 10);
    for expected in vectors {
        let name = expected["name"].as_str().expect("name").to_string();
        assert_eq!(run(&name), expected, "{name}");
    }
}

/// A batch as its transfers (by amount), secrets (by byte) and Account operations (by peer byte, some with a nonce).
fn ops_batch(ops: &Value) -> JBatch {
    let rows = |name: &str| ops[name].as_array().cloned().unwrap_or_default();
    let word = |value: &Value| {
        let byte = value.as_str().expect("byte");
        [u8::from_str_radix(byte, 16).expect("hex"); 32]
    };
    let signed = |name: &str| {
        let rows = rows(name).into_iter();
        rows.map(|row| (word(&row[0]), row[1].as_u64().expect("nonce").into()))
            .collect::<Vec<_>>()
    };
    let exit = work_batch().dispute_finalizations[0].clone();
    let body = exit.final_proofbody.clone();
    let exits = |name: &str, at: Option<u64>| {
        rows(name)
            .iter()
            .map(|peer| crate::j_batch::FinalDisputeProof {
                counterentity: word(peer),
                submit_not_before_timestamp: at,
                ..exit.clone()
            })
            .collect::<Vec<_>>()
    };
    let pairs = rows("deposits")
        .iter()
        .map(|peer| crate::j_batch::EntityAmount {
            entity: word(peer),
            amount: 1.into(),
        })
        .collect::<Vec<_>>();
    JBatch {
        reserve_to_reserve: rows("transfers")
            .iter()
            .map(|amount| crate::j_batch::ReserveToReserve {
                receiving_entity: [0x22; 32],
                token_id: 1.into(),
                amount: amount.as_u64().expect("amount").into(),
            })
            .collect(),
        reveal_secrets: rows("reveals")
            .iter()
            .map(|secret| crate::j_batch::SecretReveal {
                transformer: [0x44; 20],
                secret: word(secret),
            })
            .collect(),
        counter_disputes: rows("answers")
            .iter()
            .map(|peer| crate::j_batch::CounterDisputeProof {
                counterentity: word(peer),
                initial_nonce: 1.into(),
                initial_proofbody_hash: [0x55; 32],
                counter_nonce: 2.into(),
                proposer_is_left: true,
                counter_proofbody: body.clone(),
                sig: vec![0x66],
            })
            .collect(),
        dispute_starts: rows("starts")
            .iter()
            .map(|peer| crate::j_batch::InitialDisputeProof {
                counterentity: word(peer),
                nonce: 1.into(),
                proposer_is_left: true,
                proofbody_hash: [0x55; 32],
                watch_seed: [0x66; 32],
                initial_proofbody: body.clone(),
                sig: vec![0x66],
                starter_initial_arguments: Vec::new(),
                starter_counter_arguments: Vec::new(),
                starter_counter_proofbody_hash: [0; 32],
            })
            .collect(),
        dispute_finalizations: [
            exits("waitingExits", Some(4_000_000_000)),
            exits("dueExits", None),
        ]
        .concat(),
        reserve_to_collateral: (!pairs.is_empty())
            .then(|| crate::j_batch::ReserveToCollateral {
                token_id: 1.into(),
                receiving_entity: [0x11; 32],
                pairs,
            })
            .into_iter()
            .collect(),
        collateral_to_reserve: signed("withdrawals")
            .into_iter()
            .map(
                |(counterparty, nonce)| crate::j_batch::CollateralToReserve {
                    counterparty,
                    token_id: 1.into(),
                    amount: 1.into(),
                    nonce,
                    sig: vec![0x66],
                },
            )
            .collect(),
        settlements: signed("settlements")
            .into_iter()
            .map(|(right_entity, nonce)| crate::j_batch::Settlement {
                left_entity: [0x11; 32],
                right_entity,
                diffs: Vec::new(),
                forgive_debts: Vec::new(),
                sig: vec![0x66],
                nonce,
            })
            .collect(),
        ..JBatch::default()
    }
}

fn batch_ops(batch: &JBatch) -> Value {
    let byte = |word: &[u8; 32]| format!("{:02x}", word[0]);
    let exits = |waiting: bool| {
        let rows = batch.dispute_finalizations.iter();
        rows.filter(|op| op.submit_not_before_timestamp.is_some() == waiting)
            .map(|op| byte(&op.counterentity))
            .collect::<Vec<_>>()
    };
    json!({
        "transfers": batch.reserve_to_reserve.iter().map(|op| op.amount.as_u64()).collect::<Vec<_>>(),
        "reveals": batch.reveal_secrets.iter().map(|op| byte(&op.secret)).collect::<Vec<_>>(),
        "answers": batch.counter_disputes.iter().map(|op| byte(&op.counterentity)).collect::<Vec<_>>(),
        "starts": batch.dispute_starts.iter().map(|op| byte(&op.counterentity)).collect::<Vec<_>>(),
        "dueExits": exits(false),
        "waitingExits": exits(true),
        "deposits": batch
            .reserve_to_collateral
            .iter()
            .flat_map(|op| &op.pairs)
            .map(|pair| byte(&pair.entity))
            .collect::<Vec<_>>(),
        "withdrawals": batch
            .collateral_to_reserve
            .iter()
            .map(|op| json!([byte(&op.counterparty), op.nonce.as_u64()]))
            .collect::<Vec<_>>(),
        "settlements": batch
            .settlements
            .iter()
            .map(|op| json!([byte(&op.right_entity), op.nonce.as_u64()]))
            .collect::<Vec<_>>(),
    })
}

/// The Account counts each of these steps as done and nobody drafts it again: without its start the Account stays frozen
/// for good (TS "no command drops the queued steps of an open dispute").
#[test]
fn no_command_drops_the_queued_steps_of_an_open_dispute() {
    let claim = crate::j_batch::HashLadderRegistration {
        full_hash: [0x44; 32],
        partial_root: [0x45; 32],
        witness: crate::j_batch::HashLadderWitness {
            fill_ratio: 0xffff,
            full_secret: [0x46; 32],
            reveals: [[0; 32]; 4],
        },
    };
    // Only 33 has an open dispute, and only the payment of 41 is still there.
    let mut batch = ops_batch(&json!({
        "transfers": [5], "reveals": ["41", "42"], "answers": ["33", "22"], "starts": ["33", "22"],
        "waitingExits": ["33"], "dueExits": ["22"],
    }));
    batch.hash_ladder_registrations = vec![claim.clone()];
    let mut kept = ops_batch(&json!({
        "reveals": ["41"], "answers": ["33"], "starts": ["33"], "waitingExits": ["33"],
    }));
    kept.hash_ladder_registrations = vec![claim];
    assert_eq!(
        recovery_accounts(&batch),
        BTreeSet::from([DEPOSITED, DISPUTED])
    );
    let start = ops_batch(&json!({ "starts": ["33"] }));
    assert_eq!(recovery_accounts(&start), BTreeSet::from([DISPUTED]));
    for name in ["abort-drops", "clear-draft"] {
        let mut state = EntityStateSlice::empty(OWNER, 1_000);
        state.known_accounts = views().keys().cloned().collect();
        let payment = known_payment(encode_hex_prefixed(&DISPUTED), [0x41; 32]);
        state.paybook = crate::PaybookState::from_entries([payment], 0.into()).expect("paybook");
        let mut lane = batch_state(name).expect("lane");
        match lane.sent_batch.as_mut() {
            Some(sent) => sent.batch = batch.clone(),
            None => lane.batch = batch.clone(),
        }
        state.j_batch_state = Some(lane);
        let result = crate::apply_local_entity_control_tx(
            &mut state,
            command(name),
            &mut Vec::new(),
            &authority(),
            0,
            &views(),
        )
        .expect("operator command");
        assert_eq!(result.self_broadcast.is_some(), name == "abort-drops");
        let lane = state.j_batch_state.expect("lane");
        assert_eq!(lane.batch, kept, "{name}");
        assert_eq!(lane.status, JBatchStatus::Accumulating, "{name}");
    }
}

/// TS reads the committed payments here, so a payment that the same frame opened or ended must not change the batch.
#[test]
fn a_payment_written_in_the_same_frame_does_not_change_what_a_clear_keeps() {
    let payment = |secret| known_payment(encode_hex_prefixed(&DISPUTED), [secret; 32]);
    let mut state = EntityStateSlice::empty(OWNER, 1_000);
    state.known_accounts = views().keys().cloned().collect();
    state.paybook = crate::PaybookState::from_entries([payment(0x41)], 0.into()).expect("paybook");
    let mut lane = batch_state("clear-draft").expect("lane");
    lane.batch = ops_batch(&json!({ "reveals": ["41", "42"] }));
    state.j_batch_state = Some(lane);
    let mut frame = crate::paybook::PaybookChanges::default();
    frame
        .remove(&state, &payment(0x41).hashlock)
        .expect("ended payment");
    frame.put(payment(0x42)).expect("opened payment");
    let clear = crate::AdmittedLocalEntityTx {
        signer_id: "validator".into(),
        board_epoch: 0,
        tx: crate::LocalEntityTx::Control(command("clear-draft")),
    };
    let result = crate::kernel::apply_entity_transitions(
        state,
        frame,
        Vec::new(),
        &Default::default(),
        vec![clear],
        &views(),
        &Default::default(),
        None,
        Some(&authority()),
        None,
        &crate::DeterministicContext::hlt_default(),
    )
    .expect("clear");
    assert_eq!(
        result.state.j_batch_state.expect("lane").batch,
        ops_batch(&json!({ "reveals": ["41"] }))
    );
}

/// The Accounts of the vectors: an answer against the first peer still counts, against the second no more.
fn broadcast_views() -> AccountViews {
    [(0x33, Some(2)), (0x44, Some(1)), (0x77, None)]
        .into_iter()
        .map(|(peer, timeout)| {
            let mut account = account_view();
            let mut view = dispute_view();
            view.j_nonce = 5;
            view.active_dispute = timeout.map(|timeout| {
                let timeout = CanonicalNumber::try_from_u64(timeout).expect("timeout");
                let timeout = CanonicalValue::Number(timeout);
                CanonicalValue::Object(vec![("disputeTimeout".into(), timeout)])
            });
            account.dispute = Some(view);
            (encode_hex_prefixed(&[peer; 32]), account)
        })
        .collect()
}

#[test]
fn broadcasts_take_and_drop_the_same_work_as_typescript() {
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../fixtures/entity-routing-semantics/broadcast-order-v1.json"
    ))
    .expect("vector");
    assert_eq!(vectors.len(), 14);
    for row in vectors {
        let recovery = row["recovery"].as_array().expect("queue");
        let views = broadcast_views();
        let mut state = EntityStateSlice::empty(OWNER, 1_000);
        state.known_accounts = views.keys().cloned().collect();
        state.j_batch_state = Some(JBatchState {
            batch: ops_batch(&row["draft"]),
            recovery_batches: recovery.iter().map(ops_batch).collect(),
            ordinary_next: row["ordinaryNext"].as_bool().expect("turn"),
            status: JBatchStatus::Accumulating,
            ..JBatchState::default()
        });
        let mut events = Vec::new();
        let broadcast = LocalEntityControlTx::JBroadcast {
            fee_overrides: None,
            automatic: row["automatic"].as_bool().unwrap_or(false),
        };
        let result = crate::apply_local_entity_control_tx(
            &mut state,
            broadcast,
            &mut events,
            &authority(),
            0,
            &views,
        )
        .expect("broadcast");
        let released = result.envelope_mutations.iter().map(|(account, latch)| {
            let submitted_at = None;
            let token_id = 1;
            assert_eq!(
                latch,
                &AccountEnvelopeMutation::SetRebalanceSubmittedAt {
                    token_id,
                    submitted_at
                }
            );
            account[2..4].to_string()
        });
        let released = released.collect::<std::collections::BTreeSet<_>>();
        let after = state.j_batch_state.expect("batch state");
        let sent = after.sent_batch.as_ref().map(|sent| batch_ops(&sent.batch));
        assert_eq!(
            json!({
                "sent": sent,
                "draft": batch_ops(&after.batch),
                "recovery": after.recovery_batches.iter().map(batch_ops).collect::<Vec<_>>(),
                "sendsDraftNext": after.auto_broadcast_draft,
                "ordinaryNext": after.ordinary_next,
                "released": released,
                "events": messages(&events),
            }),
            row["expected"],
            "{}",
            row["name"]
        );
    }
}

const STALE_WINDOW: u64 = crate::hub_rebalance::SENT_BATCH_STALE_MS / 1_000;

/// Runs the Entity's own wakes against a chain that never answers: `(wakes, aborts, broadcasts, superseded)`,
/// the middle two by their second (TS `runWithDeadChain`).
fn run_with_dead_chain(hub: bool, quarantined: bool) -> (usize, Vec<u64>, Vec<u64>, usize) {
    const START: u64 = 1_000_000;
    let stranded = ops_batch(&json!({ "transfers": [5] }));
    let mut state = EntityStateSlice::empty(OWNER, START);
    state.hub_rebalance_config = hub.then(|| CanonicalValue::Object(Vec::new()));
    // Nobody chose a price for it.
    let mut batch_state = batch_state("abort-requeues").expect("sent batch");
    batch_state.last_broadcast = START;
    let sent = batch_state.sent_batch.as_mut().expect("in flight");
    sent.batch = stranded.clone();
    sent.last_submitted_at = 0;
    sent.terminal_failure = quarantined.then(|| crate::j_batch::JBatchTerminalFailure {
        message: "J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH".into(),
        failed_at: START,
        failure: None,
    });
    state.j_batch_state = Some(batch_state);
    let mut crontab = crate::CrontabState::default();
    crontab.tasks.insert(
        CrontabTaskMethod::HubRebalance,
        CrontabTaskState {
            method: CrontabTaskMethod::HubRebalance,
            interval_ms: 1_000,
            last_run: START,
            enabled: true,
            params: BTreeMap::new(),
        },
    );
    let (mut wakes, mut aborts, mut broadcasts) = (0, Vec::new(), Vec::new());
    for second in 1..=5 * STALE_WINDOW + 5 {
        let now = START + second * 1_000;
        let from = crate::hub_rebalance_waits_until(&state, &authority(), || Ok(Vec::new()))
            .expect("wait");
        let due = crate::collect_due_scheduled_wake_jobs(&crontab, now, from).expect("jobs");
        if due.is_empty() {
            continue;
        }
        wakes += 1;
        state.timestamp = now;
        crontab
            .tasks
            .values_mut()
            .for_each(|task| task.last_run = now);
        let result = crate::hub_rebalance::apply_hub_rebalance(
            &mut state,
            &[],
            &crate::EntityTokenUsdAnchors::empty(),
            false,
        )
        .expect("rebalance");
        for tx in result
            .outputs
            .into_iter()
            .flat_map(|output| output.entity_txs)
        {
            let crate::LocalEntityOutputTx::Projected(tx) = tx else {
                panic!("projected output expected")
            };
            let control = crate::decode_local_entity_control_tx(&tx)
                .expect("decode")
                .expect("batch command");
            match tx.kind {
                crate::EntityTxKind::JAbortSentBatch => aborts.push(second),
                crate::EntityTxKind::JBroadcast => broadcasts.push(second),
                other => panic!("unexpected {other:?}"),
            }
            crate::apply_local_entity_control_tx(
                &mut state,
                control,
                &mut Vec::new(),
                &authority(),
                0,
                &AccountViews::new(),
            )
            .expect("batch command");
            let sent = state
                .j_batch_state
                .as_ref()
                .and_then(|batch| batch.sent_batch.as_ref());
            assert!(sent.is_none_or(|sent| sent.batch == stranded));
        }
    }
    let superseded = state
        .j_batch_state
        .map_or(0, |batch| batch.superseded_batches.len());
    (wakes, aborts, broadcasts, superseded)
}

#[test]
fn an_aborted_batch_goes_out_again_without_new_work_once_per_stale_window() {
    let (wakes, aborts, broadcasts, superseded) = run_with_dead_chain(true, false);
    assert!(!broadcasts.is_empty());
    assert_eq!(aborts.len(), broadcasts.len());
    assert_eq!(wakes, aborts.len() + broadcasts.len());
    assert!(
        broadcasts
            .windows(2)
            .all(|pair| pair[1] - pair[0] > STALE_WINDOW)
    );
    // The fixture batch and its one re-signed form, whatever the number of windows.
    assert_eq!(superseded, 2);
}

#[test]
fn a_batch_whose_nonce_the_chain_spent_is_never_sent_again_without_an_operator() {
    for hub in [false, true] {
        let idle = (0, Vec::new(), Vec::new(), 0);
        assert_eq!(run_with_dead_chain(hub, true), idle);
    }
}

#[test]
fn a_wallet_withdraws_a_batch_without_an_event_and_asks_to_send_it_again() {
    let (wakes, aborts, _, superseded) = run_with_dead_chain(false, false);
    assert_eq!(aborts, [STALE_WINDOW + 1]);
    assert_eq!((wakes, superseded), (1, 1));
}
