use super::*;
use crate::machine::types::FailedEntityProposal;
use xln_rscore_engine::{
    AccountConsensus, AccountExecutionContext, AccountTx, SequentialAccountEngine, Side,
};

pub(crate) fn pending_replica() -> RuntimeReplica {
    let mut runtime = replica_with_account_setup(RuntimeLimits::hlt(), Vec::new(), |seed| {
        let base = seed.replica;
        let data = crate::canonical_value_from_tagged_json(&serde_json::json!({
            "kind": "upsert", "revision": 1, "executorIsLeft": true,
            "ops": [{"type": "forgive", "leftIsDebtor": true, "tokenId": 1, "debtIndex": 0, "createdSeq": {"__xlnType": "BigInt", "value": "1"}}]
        }))
        .expect("canonical upsert");
        let account = SequentialAccountEngine::apply_with_context(
            &base,
            Side::Left,
            &AccountTx::SettleTransition { data },
            &AccountExecutionContext::new(100, 100, 0, 0, 0),
        )
        .expect("workspace transition")
        .committed()
        .expect("workspace applied");
        let CanonicalValue::Object(workspace) =
            account.state().settlement_workspace().expect("workspace")
        else {
            panic!("workspace object")
        };
        let hash = workspace
            .iter()
            .find(|(key, _)| key == "workspaceHash")
            .expect("hash")
            .1
            .clone();
        let mut next = crate::canonical_value_from_tagged_json(&serde_json::json!({
            "kind":"upsert","revision":2,"executorIsLeft":true,
            "ops":[{"type":"forgive","leftIsDebtor":true,"tokenId":1,"debtIndex":0,"createdSeq":{"__xlnType":"BigInt","value":"1"}}]
        }))
        .expect("next upsert");
        let CanonicalValue::Object(fields) = &mut next else {
            panic!("upsert object")
        };
        fields.push(("previousWorkspaceHash".into(), hash));
        let mut consensus = AccountConsensus::new(account);
        consensus
            .admit_txs(
                vec![AccountTx::SettleTransition { data: next }],
                "settlement-regression",
            )
            .expect("admit pending transition");
        let identity = SigningIdentity::lazy_from_seed(SEED, SIGNER, 1, 1, BoardDelays::default())
            .expect("signer");
        xln_rscore_engine::propose_account_frame(
            &mut consensus,
            &identity,
            100,
            0,
            &Arc::new(SwapMarketPolicy::default()),
        )
        .expect("signed pending proposal");
        AccountSeed {
            account_id: seed.account_id,
            replica: consensus.replica().clone(),
            consensus: Some(consensus.consensus_snapshot()),
        }
    })
    .expect("runtime");
    let status = runtime
        .e_replicas
        .get_mut(&entity_key())
        .expect("replica")
        .accounts
        .account_status(AccountId::from_bytes([0xff; 32]), Vec::new())
        .expect("status")
        .expect("account");
    assert!(status.settlement_workspace_hash.is_some());
    assert!(status.pending_frame_height.is_some());
    runtime
}

pub(crate) fn input(txs: serde_json::Value) -> RuntimeEntityInput {
    RuntimeEntityInput::decode(serde_json::json!({
        "entityId": hex32(owner_bytes()), "signerId": entity_signer_id(), "entityTxs": txs,
    }))
    .expect("input")
}

#[test]
fn rejected_settlement_outer_command_preserves_healthy_command_and_nonce() {
    let owner = hex32(owner_bytes());
    let bad = input(serde_json::json!([
        {"type": "profile-update", "data": {"profile": {"entityId":owner,"name":"must-rollback"}}},
        {"type": "settle_execute", "data": {"counterpartyEntityId":format!("0x{}", "ff".repeat(32))}}
    ]));
    let healthy = input(serde_json::json!([
        {"type":"chat","data":{"from":entity_signer_id(),"message":"healthy"}}
    ]));
    let run = |inputs| {
        apply_runtime_live(
            pending_replica(),
            RuntimeLiveInput {
                runtime_txs: Vec::new(),
                entity_inputs: inputs,
                timestamp: 200,
            },
            &mut CanonicalEntityInfraMaterializer::new(),
        )
    };
    let baseline = run(vec![healthy.clone()]).expect("healthy baseline");
    let result = run(vec![bad, healthy]).expect("reject whole outer command without halting");
    let key = entity_key();
    assert_eq!(
        result.replica.state.e_replicas[&key].entity,
        baseline.replica.state.e_replicas[&key].entity
    );
    assert_eq!(
        result.replica.state.e_replicas[&key].accounts_root,
        baseline.replica.state.e_replicas[&key].accounts_root
    );
    assert_eq!(
        result.outputs.entities.len(),
        baseline.outputs.entities.len()
    );
    assert_eq!(
        result.outputs.entities[0].entity_frame_hash,
        baseline.outputs.entities[0].entity_frame_hash
    );
    assert_eq!(
        result.outputs.entities[0].entity_frame_events,
        baseline.outputs.entities[0].entity_frame_events
    );
}

#[test]
fn a_rejected_only_command_has_no_entity_frame_and_replays() {
    let id = |byte: &str| format!("0x{}", byte.repeat(32));
    let amount = serde_json::json!({"__xlnType":"BigInt","value":"5"});
    let ops = serde_json::json!([{"type":"r2c","tokenId":1,"amount":amount}]);
    let healthy = || {
        input(
            serde_json::json!([{"type":"chat","data":{"from":entity_signer_id(),"message":"healthy"}}]),
        )
    };
    let run = |inputs| {
        apply_runtime_live(
            pending_replica(),
            RuntimeLiveInput {
                runtime_txs: Vec::new(),
                entity_inputs: inputs,
                timestamp: 200,
            },
            &mut CanonicalEntityInfraMaterializer::new(),
        )
        .expect("only the bad command is refused")
    };
    let entity = |replica: &RuntimeReplica| {
        let entry = &replica.state.e_replicas[&entity_key()];
        (entry.entity.clone(), entry.accounts_root)
    };
    let baseline = run(vec![healthy()]);
    // A refused payment also leaves its attempt in the WAL, because it reads live routes.
    let payment = serde_json::json!({"type":"htlcPayment","data":{"targetEntityId":"0xab","tokenId":1,"amount":amount,
            "maxSenderDebit":amount,"route":["0xab"],"deliveryMode":"soon"}});
    let mixed = run(vec![input(serde_json::json!([payment])), healthy()]);
    assert_eq!(entity(&mixed.replica), entity(&baseline.replica));
    // Both commands were one attempt of the first frame; the payment, its first one, was refused.
    let applied = mixed.applied_frame.as_ref().expect("journalled");
    assert_eq!(
        applied.frame.failed_entity_proposals,
        [FailedEntityProposal {
            entity_id: owner_bytes(),
            signer_id: entity_signer_id(),
            height: 1,
            tx_count: 2,
            rejected_index: 0,
        }]
    );
    assert_replay_matches_live(pending_replica(), &mixed).expect("replay refuses it again");
    for tx in [
        serde_json::json!({"type":"settle_execute","data":{"counterpartyEntityId":id("ff")}}),
        // The peer's transition is still pending.
        serde_json::json!({"type":"settle_update","data":{"counterpartyEntityId":id("ff"),"ops":ops}}),
        serde_json::json!({"type":"settle_approve","data":{"counterpartyEntityId":id("ff"),"workspaceHash":id("aa")}}),
        // Nobody opened this Account.
        serde_json::json!({"type":"settle_propose","data":{"counterpartyEntityId":id("ee"),"ops":ops}}),
        serde_json::json!({"type":"settle_approve","data":{"counterpartyEntityId":id("ee"),"workspaceHash":id("aa")}}),
        serde_json::json!({"type":"directPayment","data":{"targetEntityId":id("ee"),"tokenId":1,"amount":amount,
            "route":[hex32(owner_bytes()),id("ee")],"deliveryMode":"direct"}}),
        serde_json::json!({"type":"r2r","data":{"toEntityId":id("00"),"tokenId":1,"amount":amount}}),
        serde_json::json!({"type":"r2c","data":{"counterpartyId":id("ee"),"tokenId":1,"amount":amount}}),
        serde_json::json!({"type":"r2c","data":{"counterpartyId":hex32(owner_bytes()),"tokenId":1,"amount":amount}}),
        serde_json::json!({"type":"r2c","data":{"counterpartyId":hex32(owner_bytes()),"tokenId":1,"amount":amount,"rebalanceQuoteId":1}}),
        serde_json::json!({"type":"requestCredit","data":{"counterpartyEntityId":id("ee"),"tokenId":1,"amount":amount,
            "requestId":"credit-1111111111111111"}}),
        serde_json::json!({"type":"proposeCancelSwap","data":{"counterpartyEntityId":id("ee"),"offerId":"offer"}}),
        serde_json::json!({"type":"placeSwapOffer","data":{"counterpartyEntityId":id("ee"),"offerId":"offer",
            "giveTokenId":1,"giveTokenDecimals":6,"giveAmount":amount,"wantTokenId":2,"wantTokenDecimals":18,
            "wantAmount":amount,"maxFee":amount,"minNetReceive":amount}}),
        serde_json::json!({"type":"resolveHtlcLock","data":{"counterpartyEntityId":id("ee"),"lockId":id("aa"),"secret":id("bb")}}),
        serde_json::json!({"type":"setAccountCreditPolicy","data":{"counterpartyEntityId":id("ee"),"usdCreditLimitMinor":amount}}),
        // Values past the schema: TypeScript records the command and refuses it inside the frame.
        serde_json::json!({"type":"settle_propose","data":{"counterpartyEntityId":id("ee"),"ops":[]}}),
        serde_json::json!({"type":"settle_approve","data":{"counterpartyEntityId":id("ff"),"workspaceHash":"0xab"}}),
        serde_json::json!({"type":"setAccountCreditPolicy","data":{"counterpartyEntityId":id("ff"),
            "usdCreditLimitMinor":{"__xlnType":"BigInt","value":"-1"}}}),
    ] {
        let bad = input(serde_json::json!([tx]));
        let mixed = run(vec![bad.clone(), healthy()]);
        assert_eq!(entity(&mixed.replica), entity(&baseline.replica), "{tx}");
        assert_rejected_alone_and_replayed(bad, pending_replica);
    }
}

/// The stored workspace answers before the new operations are read (TS `handleSettlePropose`), so
/// the rest of the command stays.
#[test]
fn a_proposal_over_a_workspace_is_skipped_with_its_command_kept() {
    let command = input(serde_json::json!([
        {"type":"profile-update","data":{"profile":{"entityId":hex32(owner_bytes()),"name":"kept"}}},
        {"type":"settle_propose","data":{"counterpartyEntityId":format!("0x{}", "ff".repeat(32)),"ops":[]}},
    ]));
    let result = apply_runtime_live(
        pending_replica(),
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: vec![command],
            timestamp: 200,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("skipped, not refused");
    let events = format!("{:?}", result.outputs.entities[0].entity_frame_events);
    assert!(events.contains("Settlement propose skipped"), "{events}");
    let entity = &result.replica.state.e_replicas[&entity_key()].entity;
    assert_eq!(entity.profile.name, "kept");
    let nonces = entity.entity_command_nonces.as_ref().expect("nonces");
    assert_eq!(nonces.by_signer[&entity_signer_id()].nonce, 1.into());
}

#[test]
fn a_dispute_against_an_unopened_account_is_answered_and_the_runtime_goes_on() {
    let prepare = serde_json::json!({
        "type":"prepareDispute","data":{"counterpartyEntityId":format!("0x{}", "ee".repeat(32))}
    });
    let result = apply_runtime_live(
        pending_replica(),
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: vec![input(serde_json::json!([prepare]))],
            timestamp: 200,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("the handler answers, the Runtime goes on");
    let events = format!("{:?}", result.outputs.entities[0].entity_frame_events);
    assert!(events.contains("No account with eeee"), "{events}");
}

fn assert_rejected_alone_and_replayed(bad: RuntimeEntityInput, initial: fn() -> RuntimeReplica) {
    let before = initial();
    let key = entity_key();
    let before_entity = before.state.e_replicas[&key].entity.clone();
    let before_root = before.state.e_replicas[&key].accounts_root;
    let mut result = apply_runtime_live(
        before,
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: vec![bad],
            timestamp: 200,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("evict only command");
    assert!(result.outputs.entities.is_empty());
    assert!(result.account_commits.is_empty());
    assert_eq!(result.replica.state.e_replicas[&key].entity, before_entity);
    assert_eq!(
        result.replica.state.e_replicas[&key].accounts_root,
        before_root
    );
    assert_eq!(result.replica.state.height, 1);
    let applied = result
        .applied_frame
        .take()
        .expect("Runtime input remains journalled");
    assert_eq!(applied.entity_inputs.len(), 1);
    assert_eq!(applied.entity_frame_count, 0);
    assert!(applied.frame.entity_contexts.is_empty());
    assert!(applied.frame.failed_entity_proposals.is_empty());
    let replay = apply_runtime(
        initial(),
        RuntimeInput {
            runtime_txs: applied.runtime_txs,
            entity_inputs: applied
                .entity_inputs
                .into_iter()
                .map(RuntimeEntityInput::decode)
                .collect::<Result<_, _>>()
                .expect("recorded inputs"),
            frame: applied.frame,
        },
    )
    .expect("the same WAL input is rejected again");
    assert!(replay.outputs.entities.is_empty());
    assert_eq!(replay.replica.state.e_replicas[&key].entity, before_entity);
    assert_eq!(
        replay.replica.state.e_replicas[&key].accounts_root,
        before_root
    );
}

/// Two attempts of one Entity in one Runtime frame, held apart by a real cross-market ACK pair of
/// two other Entities, which flushes whatever waits in front of it.
pub(crate) fn separated_attempts(reject_last: bool) -> (RuntimeReplica, Vec<RuntimeEntityInput>) {
    let (mut runtime, pair) = super::cross_j_pairs::opened();
    let mut owner = pending_replica();
    let key = entity_key();
    let (state, live) = owner
        .take_entity_slot(&key.entity_id, &key.signer_id)
        .expect("owner slot");
    runtime
        .install_entity_slot(key, state, live)
        .expect("install owner");
    let chat = |message: &str| {
        input(serde_json::json!([
            {"type":"chat","data":{"from":entity_signer_id(),"message":message}}
        ]))
    };
    // Establish the owner's head through a real signed frame before testing a Runtime frame that
    // may leave its height unchanged.
    runtime = apply_runtime_live(
        runtime,
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: vec![chat("establish head")],
            timestamp: 10_000,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("signed owner head")
    .replica;
    let bad = input(
        serde_json::json!([{"type":"settle_execute","data":{"counterpartyEntityId":format!("0x{}", "ff".repeat(32))}}]),
    );
    let last = if reject_last {
        bad.clone()
    } else {
        chat("after rejected segment")
    };
    let [target, source] = pair.map(|leg| RuntimeEntityInput::decode(leg).expect("ACK leg"));
    (runtime, vec![bad, target, source, last])
}

#[test]
fn invalid_settlement_proposals_reject_without_losing_healthy_inputs() {
    let owner = hex32(owner_bytes());
    let before = serde_json::json!({"type":"profile-update","data":{"profile":{"entityId":owner,"name":"healthy-before-reject"}}});
    let bad = serde_json::json!({"type":"settle_propose","data":{"counterpartyEntityId":format!("0x{}", "ff".repeat(32)),"ops":[{"type":"r2r","tokenId":1,"amount":{"__xlnType":"BigInt","value":"-1"}}]}});
    let after = serde_json::json!({"type":"profile-update","data":{"profile":{"entityId":owner,"bio":"healthy-after-reject"}}});
    let run = |inputs| {
        apply_runtime_live(
            replica_with_account_setup(RuntimeLimits::hlt(), Vec::new(), |seed| seed).unwrap(),
            RuntimeLiveInput {
                runtime_txs: Vec::new(),
                entity_inputs: inputs,
                timestamp: 200,
            },
            &mut CanonicalEntityInfraMaterializer::new(),
        )
    };
    let expected = run(vec![
        input(serde_json::json!([before])),
        input(serde_json::json!([after])),
    ])
    .unwrap();
    let poison = serde_json::json!({"type":"profile-update","data":{"profile":{"entityId":owner,"name":"must-rollback"}}});
    let remote = serde_json::json!({"type":"settle_propose","data":{
        "counterpartyEntityId":format!("0x{}", "ff".repeat(32)), "executorIsLeft":false,
        "ops":[{"type":"c2r","tokenId":1,"amount":{"__xlnType":"BigInt","value":"4"}}],
        "continuation":{"actions":[], "broadcast":false}
    }});
    assert_rejected_alone_and_replayed(input(serde_json::json!([remote])), || {
        replica_with_account_setup(RuntimeLimits::hlt(), Vec::new(), |seed| seed).unwrap()
    });
    for bad in [bad, remote] {
        let actual = run(vec![
            input(serde_json::json!([before])),
            input(serde_json::json!([poison, bad])),
            input(serde_json::json!([after])),
        ])
        .expect("bad proposal cannot halt runtime");
        assert_eq!(
            actual.replica.state.e_replicas[&entity_key()].entity,
            expected.replica.state.e_replicas[&entity_key()].entity
        );
        assert_eq!(
            actual.replica.state.e_replicas[&entity_key()].accounts_root,
            expected.replica.state.e_replicas[&entity_key()].accounts_root
        );
    }
}
