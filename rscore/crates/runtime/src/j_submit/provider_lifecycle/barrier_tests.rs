use super::*;
use crate::RuntimeTx;
use xln_rscore_entity_kernel::{EntityRegistryActionState, hash_entity_registry_action};
use xln_rscore_protocol::CanonicalValue;

fn attempt() -> (RuntimeReplica, RetryEntityRegistryActionData, Value) {
    let mut replica = crate::machine::tests::replica(crate::RuntimeLimits::default()).unwrap();
    let key = replica.e_replicas.keys().next().unwrap().clone();
    let mut intent = EntityRegistryActionIntent {
        entity_id: hex(&key.entity_id),
        entity_number: U256::from_big_endian(&key.entity_id),
        chain_id: U256::from(31_337_u64),
        entity_registry_address: [0x22; 20],
        board_epoch: U256::one(),
        action_nonce: U256::one(),
        action_hash: [0; 32],
        generation: 1,
        created_at: 100,
        payload: EntityRegistryActionPayload::Transfer {
            to: [0x33; 20],
            token_id: U256::one(),
            amount: U256::from(2_u8),
        },
    };
    intent.action_hash = hash_entity_registry_action(&intent);
    let retry = RetryEntityRegistryActionData {
        entity_id: intent.entity_id.clone(),
        signer_id: key.signer_id.clone(),
        jurisdiction_name: "SimNet".into(),
        action_hash: hex(&intent.action_hash),
        action_nonce: intent.action_nonce,
        generation: intent.generation,
    };
    let (state, live) = replica
        .entity_slot_mut(&key.entity_id, &key.signer_id)
        .unwrap();
    state.entity.entity_registry_action_state = Some(EntityRegistryActionState {
        confirmed_nonce: U256::zero(),
        generation: 1,
        pending: Some(intent),
    });
    live.entity_consensus.state.authority.config.jurisdiction =
        Some(CanonicalValue::Object(vec![(
            "name".into(),
            CanonicalValue::String("SimNet".into()),
        )]));
    live.replica_metadata["hankoWitness"] = json!({
        "__xlnType": "Map", "value": [[retry.action_hash, {
            "type":"entityRegistryAction","hanko":"0xcc","entityHeight":1,"createdAt":100
        }]]
    });
    let first = apply_entity_registry_action_retry(&mut replica, &retry, 101)
        .unwrap()
        .unwrap();
    let data = json!({
        "entityId": retry.entity_id, "signerId": retry.signer_id, "jurisdictionName":"SimNet",
        "actionHash": retry.action_hash, "actionNonce":{"__xlnType":"BigInt","value":"1"},
        "generation":1,"attemptNumber":1,"attemptId":first.attempt_id,"attemptedAt":101,
        "outcome":"eventBarrier","message":"authenticated-j-events-before-submit"
    });
    (replica, retry, data)
}

fn local(replica: &mut RuntimeReplica) -> &mut Value {
    &mut replica
        .e_replicas
        .values_mut()
        .next()
        .unwrap()
        .replica_metadata["entityRegistryActionSubmitState"]
}

fn due(replica: &RuntimeReplica, now: u64) -> Result<Vec<RuntimeTx>, JSubmitLifecycleError> {
    collect_due_registry_barriers(replica, now, &[], |_| true)
}

#[test]
fn registry_event_barrier_replays_and_unblocks_only_its_own_attempt() {
    let (mut replica, retry, data) = attempt();
    let result = decode_entity_registry_action_result(&data).unwrap();
    assert_eq!(
        encode_entity_registry_action_result(&result).unwrap(),
        json!({
            "type":"recordEntityRegistryActionSubmitResult", "data":data
        })
    );
    let tx_hash = hex(&[8; 32]);
    local(&mut replica)["txHash"] = json!(tx_hash);
    local(&mut replica)["lastFailure"] = json!({"message":"previous","failedAt":100});
    apply_entity_registry_action_result(&mut replica, &result, 110).unwrap();
    apply_entity_registry_action_result(&mut replica, &result, 111).unwrap();
    let state = local(&mut replica);
    assert_eq!(state["lastResultOutcome"], "eventBarrier");
    assert_eq!(state["lastResultAt"], 110);
    assert_eq!(state["txHash"], tx_hash);
    assert!(state.get("lastFailure").is_none());
    assert_eq!(state["lastResultFingerprint"], stable_json(&data).unwrap());
    assert_eq!(state["resultFingerprintOrder"], json!([result.attempt_id]));
    assert!(due(&replica, 109).unwrap().is_empty());
    assert!(
        apply_entity_registry_action_retry(&mut replica, &retry, 109)
            .unwrap()
            .is_none()
    );
    let queued = due(&replica, 110).unwrap();
    assert_eq!(
        queued,
        vec![RuntimeTx::RetryEntityRegistryAction(retry.clone())]
    );
    assert!(
        collect_due_registry_barriers(&replica, 110, &queued, |_| true)
            .unwrap()
            .is_empty()
    );
    assert!(
        collect_due_registry_barriers(&replica, 110, &[], |_| false)
            .unwrap()
            .is_empty()
    );
    let mut equivalent = retry.clone();
    equivalent.jurisdiction_name.make_ascii_uppercase();
    equivalent.action_hash.make_ascii_uppercase();
    let queued_alias = [RuntimeTx::RetryEntityRegistryAction(equivalent)];
    assert!(
        collect_due_registry_barriers(&replica, 110, &queued_alias, |_| true)
            .unwrap()
            .is_empty()
    );
    let second = apply_entity_registry_action_retry(&mut replica, &retry, 110)
        .unwrap()
        .unwrap();
    assert_eq!(second.attempt_number, 2);
    assert_ne!(second.attempt_id, result.attempt_id);
    assert!(
        apply_entity_registry_action_retry(&mut replica, &retry, 110)
            .unwrap()
            .is_none()
    );
    assert!(due(&replica, 110 + RETRY_MS).unwrap().is_empty());

    // Isolate the clock guard from the committed-outbox guard. The first
    // barrier remains journaled while attempt two has no result.
    assert!(remove_pending_provider_attempt(&mut replica, &second.attempt_id).unwrap());
    assert!(due(&replica, 110).unwrap().is_empty());
    assert!(
        apply_entity_registry_action_retry(&mut replica, &retry, 110)
            .unwrap()
            .is_none()
    );
    assert_eq!(due(&replica, 110 + RETRY_MS).unwrap(), queued);
    assert_eq!(
        apply_entity_registry_action_retry(&mut replica, &retry, 110 + RETRY_MS)
            .unwrap()
            .unwrap()
            .attempt_number,
        3
    );
}

#[test]
fn registry_event_barrier_rejects_submit_evidence_and_missing_result_time() {
    let (mut replica, retry, data) = attempt();
    for (field, value) in [
        ("txHash", json!(hex(&[9; 32]))),
        (
            "adapterFailure",
            json!({"code":"RPC","category":"transient","message":data["message"]}),
        ),
    ] {
        let mut invalid = data.clone();
        invalid[field] = value;
        assert!(decode_entity_registry_action_result(&invalid).is_err());
    }
    let mut result = decode_entity_registry_action_result(&data).unwrap();
    result.transaction_hash = Some(hex(&[9; 32]));
    assert!(apply_entity_registry_action_result(&mut replica, &result, 110).is_err());
    result.transaction_hash = None;
    apply_entity_registry_action_result(&mut replica, &result, 110).unwrap();
    local(&mut replica)
        .as_object_mut()
        .unwrap()
        .remove("lastResultAt");
    assert!(due(&replica, 110).is_err());
    assert!(apply_entity_registry_action_retry(&mut replica, &retry, 110).is_err());
}

#[test]
fn registry_awaiting_authenticated_evidence_keeps_backoff() {
    let (mut replica, retry, mut data) = attempt();
    data["outcome"] = json!("transientFailure");
    data["message"] = json!("entity-registry-action-awaiting-authenticated-event");
    let result = decode_entity_registry_action_result(&data).unwrap();
    apply_entity_registry_action_result(&mut replica, &result, 110).unwrap();
    assert!(due(&replica, 110).unwrap().is_empty());
    assert!(
        apply_entity_registry_action_retry(&mut replica, &retry, 110)
            .unwrap()
            .is_none()
    );
    assert!(
        apply_entity_registry_action_retry(&mut replica, &retry, 101 + RETRY_MS)
            .unwrap()
            .is_some()
    );
}
