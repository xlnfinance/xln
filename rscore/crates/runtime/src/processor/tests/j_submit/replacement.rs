use super::*;
use crate::j_submit::{
    apply_j_prepared_replacement, apply_j_prepared_transaction, apply_j_submit_result,
    apply_j_submit_retry, decode_pending_j_submit_attempts,
};
use serde_json::json;

#[test]
fn rejected_replacement_hash_survives_result_commit_restore_and_next_retry() {
    let server = crate::j_watcher::tests::FakeRpcServer::submission_market();
    let (mut replica, initial, retry, mut wire, key) = crate::j_submit::unsigned_prepared_attempt();
    replica.durable.j_replicas_mut()[0][1]["rpcs"] = json!([server.endpoint]);
    replica.durable.j_replicas_mut()[0][1]["contracts"]["entityRegistry"] =
        json!(format!("0x{}", "23".repeat(20)));
    wire.max_fee_per_gas = 100.into();
    wire.max_priority_fee_per_gas = 10.into();
    let raw = format!("0x{}", hex::encode(wire.sign(&key).unwrap().raw));
    let (rpc, config, _) = live_submit_context(&replica, "SimNet", key).unwrap();
    let prepared = JSubmitter::new(&rpc, config)
        .unwrap()
        .prepared_record("SimNet", &initial.attempt_id, raw, None)
        .unwrap();
    let original = apply_j_prepared_transaction(&mut replica, &prepared)
        .unwrap()
        .unwrap();
    replica.state.timestamp = 100;
    let RuntimeTx::RecordJSubmitResult(original_result) =
        submit_committed_attempt(&replica, key, &original, None, None, None)
    else {
        panic!("initial broadcast")
    };
    apply_j_submit_result(&mut replica, &original_result, 101).unwrap();
    replica.state.timestamp = 120101;
    let current = apply_j_submit_retry(&mut replica, &retry, 120101)
        .unwrap()
        .unwrap();
    let RuntimeTx::ReplaceJPreparedTransaction(replacement) =
        submit_committed_attempt(&replica, key, &current, None, None, None)
    else {
        panic!("market replacement")
    };
    let replaced = apply_j_prepared_replacement(&mut replica, &replacement, 120101)
        .unwrap()
        .unwrap();
    let replaced_wire = crate::j_submit::prepared_wire::decode_prepared_transaction(
        replaced.raw_transaction.as_ref().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(
        (replaced_wire.max_fee, replaced_wire.priority_fee),
        (113.into(), 12.into())
    );
    server.reject_underpriced();
    let RuntimeTx::RecordJSubmitResult(failure) =
        submit_committed_attempt(&replica, key, &replaced, None, None, None)
    else {
        panic!("rejected replacement")
    };
    let rejected_hash = format!("0x{}", hex::encode(replaced_wire.hash));
    assert_eq!(failure.outcome, JSubmitResultOutcome::TransientFailure);
    assert_eq!(
        failure.transaction_hash.as_deref(),
        Some(rejected_hash.as_str())
    );
    apply_j_submit_result(&mut replica, &failure, 120102).unwrap();
    let (_, local) = replica
        .entity_slot_mut(&initial.sealed.entity_id, &retry.signer_id)
        .unwrap();
    assert_eq!(
        local.replica_metadata()["jSubmitState"]["txHash"],
        rejected_hash
    );
    // Recovery uses only the committed replica envelope and signed outbox, never RPC memory.
    let restored_meta =
        serde_json::from_slice(&serde_json::to_vec(local.replica_metadata()).unwrap()).unwrap();
    local.install_replica_metadata(restored_meta).unwrap();
    let restored =
        serde_json::from_slice(&serde_json::to_vec(replica.durable.infrastructure()).unwrap())
            .unwrap();
    *replica.durable.infrastructure_mut() = restored;
    assert_eq!(
        decode_pending_j_submit_attempts(replica.durable.infrastructure()).unwrap(),
        vec![replaced]
    );
    replica.state.timestamp = 180102;
    let successor = apply_j_submit_retry(&mut replica, &retry, 180102)
        .unwrap()
        .unwrap();
    let RuntimeTx::ReplaceJPreparedTransaction(next) =
        submit_committed_attempt(&replica, key, &successor, None, None, None)
    else {
        panic!("rejection must force next bump without a market increase")
    };
    let next = apply_j_prepared_replacement(&mut replica, &next, 180102)
        .unwrap()
        .unwrap();
    let next_wire = crate::j_submit::prepared_wire::decode_prepared_transaction(
        next.raw_transaction.as_ref().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(
        (next_wire.max_fee, next_wire.priority_fee),
        (128.into(), 14.into())
    );
    assert_eq!(next_wire.nonce, replaced_wire.nonce);
    assert_eq!(next.competing_transactions.len(), 2);
}

#[test]
fn a_replaced_batch_leaves_its_wire_to_its_successor_until_the_entity_nonce_is_spent() {
    let (mut replica, attempt, retry, wire, key) = crate::j_submit::unsigned_prepared_attempt();
    let contracts = &mut replica.durable.j_replicas_mut()[0][1];
    contracts["rpcs"] = json!(["http://127.0.0.1:1"]);
    contracts["contracts"]["entityRegistry"] = json!(format!("0x{}", "23".repeat(20)));
    let raw = format!("0x{}", hex::encode(wire.sign(&key).unwrap().raw));
    let (rpc, config, _) = live_submit_context(&replica, "SimNet", key).unwrap();
    let prepared = JSubmitter::new(&rpc, config)
        .unwrap()
        .prepared_record("SimNet", &attempt.attempt_id, raw.clone(), None)
        .unwrap();
    let signed = apply_j_prepared_transaction(&mut replica, &prepared)
        .unwrap()
        .unwrap();
    let signed_by_payer =
        |replica: &crate::RuntimeReplica| signed_nonces(replica, None, 31337, &key).unwrap();
    assert_eq!(signed_by_payer(&replica), [7].into());
    let result = JSubmitResultData {
        entity_id: retry.entity_id.clone(),
        signer_id: retry.signer_id.clone(),
        jurisdiction_name: retry.jurisdiction_name.clone(),
        batch_hash: retry.batch_hash.clone(),
        entity_nonce: retry.entity_nonce,
        batch_generation: retry.batch_generation,
        attempt_id: signed.attempt_id.clone(),
        attempt_number: signed.attempt_number,
        attempted_at: signed.attempted_at,
        outcome: JSubmitResultOutcome::TransientFailure,
        message: Some("J_SUBMIT_TRANSACTION_NOT_MINED".into()),
        adapter_failure: None,
        transaction_hash: None,
    };
    apply_j_submit_result(&mut replica, &result, 101).unwrap();

    // The operator or the scheduler withdraws the batch, and the next one holds a dispute answer.
    let entity = attempt.sealed.entity_id;
    let (state, _) = replica.entity_slot_mut(&entity, &retry.signer_id).unwrap();
    let batches = state.entity.j_batch_state.as_mut().unwrap();
    let mut answer = batches.sent_batch.clone().unwrap();
    answer.batch_hash = [0x55; 32];
    batches.superseded_batches = batches.sent_batch.replace(answer).into_iter().collect();
    crate::j_submit::prune_completed_prepared_attempts(&mut replica).unwrap();
    let mut successor = signed;
    successor.batch_hash = format!("0x{}", "55".repeat(32));
    assert_eq!(
        superseded_batch_wires(&replica, &successor).unwrap(),
        vec![raw]
    );
    assert_eq!(signed_by_payer(&replica), BTreeSet::new());

    // The chain spent the Entity nonce, so nothing competes for it any more.
    let (state, _) = replica.entity_slot_mut(&entity, &retry.signer_id).unwrap();
    let batches = state.entity.j_batch_state.as_mut().unwrap();
    batches.superseded_batches.clear();
    crate::j_submit::prune_completed_prepared_attempts(&mut replica).unwrap();
    assert!(
        decode_pending_j_submit_attempts(replica.durable.infrastructure())
            .unwrap()
            .is_empty()
    );
}
