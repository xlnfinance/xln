use super::*;
use xln_rscore_entity_kernel::CanonicalEntityTx;

fn apply(
    replica: RuntimeReplica,
    inputs: Vec<RuntimeEntityInput>,
    timestamp: u64,
) -> crate::RuntimeApplyResult {
    crate::apply_runtime_live(
        replica,
        RuntimeLiveInput {
            runtime_txs: vec![],
            entity_inputs: inputs,
            timestamp,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("sender rejection must preserve healthy work")
}

fn deliver(
    result: &crate::RuntimeApplyResult,
    destination: &RuntimeEntityKey,
) -> Vec<RuntimeEntityInput> {
    result
        .outputs
        .entities
        .iter()
        .flat_map(|entity| {
            super::super::output::encode_local_entity_outputs(
                entity.local_entity_outputs.clone(),
                &hex(&entity.entity_id),
                &entity.signer_id,
            )
            .expect("canonical signed outputs")
        })
        .filter(|output| {
            output["entityId"] == hex(&destination.entity_id)
                && !output["entityTxs"].as_array().unwrap().is_empty()
        })
        .map(|mut output| {
            output["signerId"] = json!(destination.signer_id);
            RuntimeEntityInput::decode(output).expect("real signed Account input")
        })
        .collect()
}

fn replay_selected(
    receiver: RuntimeReplica,
    live: &crate::RuntimeApplyResult,
) -> crate::RuntimeApplyResult {
    let wal = live.applied_frame.as_ref().expect("selected Runtime frame");
    let mut frame = wal.frame.clone();
    for output in &live.outputs.entities {
        let canonical = output.entity_context.clone();
        let wire = crate::tagged_json_from_canonical_value(&canonical).expect("stored context");
        let owner = RuntimeEntityKey::new(output.entity_id, &output.signer_id).expect("owner");
        frame
            .entity_contexts
            .entry(owner)
            .or_default()
            .push_back(RuntimeEntityFrameContext {
                execution: crate::entity_context_json::decode_entity_frame_context(&wire)
                    .expect("WAL context decoder"),
                canonical,
            });
    }
    crate::apply_runtime(
        receiver,
        RuntimeInput {
            runtime_txs: wal.runtime_txs.clone(),
            entity_inputs: wal
                .entity_inputs
                .iter()
                .cloned()
                .map(RuntimeEntityInput::decode)
                .collect::<Result<Vec<_>, _>>()
                .expect("decode exact WAL"),
            frame,
        },
    )
    .expect("exact WAL replay")
}

fn certified_txs(result: &crate::RuntimeApplyResult) -> &[CanonicalEntityTx] {
    let slot = &result.replica.e_replicas[&entity_key(&result.replica)];
    &slot
        .entity_consensus
        .certified_frame_head
        .as_ref()
        .expect("certified head")
        .frame
        .txs
}

fn assert_signed_command_order(actual: &[CanonicalEntityTx], expected: &[CanonicalEntityTx]) {
    use xln_rscore_protocol::encode_canonical_consensus_bytes;
    assert_eq!(actual.len(), expected.len());
    for (received, signed) in actual.iter().zip(expected) {
        assert_eq!(received.kind, signed.kind);
        assert_eq!(
            encode_canonical_consensus_bytes(&received.wire_data).expect("received bytes"),
            encode_canonical_consensus_bytes(&signed.wire_data).expect("signed bytes"),
        );
    }
}

#[test]
fn repeated_runtime_origin_orders_signed_inputs_without_rewriting_the_wal() {
    let peer_seed = hex(&[0x7b; 32]);
    let receiver = || {
        processor_replica_with_peer(&peer_seed, "merge-receiver", signing_entity_id(ENTITY_SEED))
    };
    let sender =
        processor_replica_with_peer(ENTITY_SEED, SOURCE_SEED, signing_entity_id(&peer_seed));
    let key = entity_key(&receiver());
    let chat = |message: &str| {
        RuntimeEntityInput::decode(json!({
            "entityId": hex(&key.entity_id), "signerId": key.signer_id,
            "entityTxs": [{"type":"chat","data":{"from":key.signer_id,"message":message}}]
        }))
        .expect("local chat")
    };
    let signed = apply(receiver(), vec![chat("first"), chat("second")], 201);
    let commands = certified_txs(&signed);
    assert_eq!(commands.len(), 2);
    let payment = direct_payment_input(&sender);
    let sent = apply(sender, payment.entity_inputs, 200);
    let proposal = deliver(&sent, &key);
    assert_eq!(proposal.len(), 1);
    let route = |txs: Value, from: &str, height: u64| {
        RuntimeEntityInput::decode(json!({
            "entityId": hex(&key.entity_id), "signerId": key.signer_id,
            "from": from, "runtimeId": signed.replica.durable.runtime_id(),
            "sourceRuntimeFrame": {"height":height,"timestamp":199+height},
            "entityTxs": txs,
        }))
        .expect("authenticated input")
    };
    let command = |tx: &CanonicalEntityTx| {
        json!({
            "type": "entityCommand",
            "data": crate::tagged_json_from_canonical_value(&tx.wire_data).expect("signed command"),
        })
    };
    let origin_a = sent.replica.durable.runtime_id();
    let origin_b = derive_local_runtime_id("merge-second", SOURCE_SIGNER).expect("other Runtime");
    let account = route(proposal[0].canonical()["entityTxs"].clone(), origin_a, 1);
    let batch = Value::Array(commands.iter().map(command).collect());
    let first = route(batch, origin_a, 2);
    let rival = apply(receiver(), vec![chat("rival")], 201);
    let competing = &certified_txs(&rival)[0];
    let second = route(json!([command(competing)]), &origin_b, 1);
    let mut wake = chat("wake").canonical().clone();
    wake["entityTxs"] = json!([]);
    let continuation = RuntimeEntityInput::decode(wake).expect("bare wake");
    // Both envelopes start at the committed nonce. TS mergeEntityInputs
    // places A's [1, 2] first, cancelling B's competing 1 at admission.
    // The full Runtime WAL still includes the legitimate competing input.
    let inputs = vec![account, second, continuation, first, chat("third")];
    let mut without_rival = inputs.clone();
    without_rival.remove(1);
    let expected = apply(receiver(), without_rival, 202);
    let raw = inputs
        .iter()
        .map(|input| input.canonical().clone())
        .collect::<Vec<_>>();
    let wire_bytes = inputs
        .iter()
        .map(RuntimeEntityInput::canonical_wire_bytes)
        .sum::<usize>();
    let live = apply(receiver(), inputs, 202);
    let replay = replay_selected(receiver(), &live);
    for result in [&live, &replay] {
        assert_eq!(
            result.applied_frame.as_ref().expect("frame").entity_inputs,
            raw
        );
        let receipt = result.applied_input.as_ref().expect("receipt");
        assert_eq!(receipt.entity_inputs, 5);
        assert_eq!(receipt.account_inputs, 1);
        assert_eq!(receipt.canonical_wire_bytes, wire_bytes);
        assert_eq!(result.account_commits.len(), 1);
        let certified = certified_txs(result);
        assert_eq!(certified.len(), 4);
        assert_signed_command_order(&certified[1..3], commands);
        let actual = &result.outputs.entities[0];
        let reference = &expected.outputs.entities[0];
        assert_eq!(actual.accounts_root, reference.accounts_root);
        assert_eq!(actual.entity_frame_events, reference.entity_frame_events);
        assert_eq!(actual.entity_frame_hash, reference.entity_frame_hash);
    }
}

#[test]
fn mixed_payment_lending_request_commits_payment_and_signed_ack() {
    let peer_seed = hex(&[0x7b; 32]);
    let a_entity = signing_entity_id(ENTITY_SEED);
    let b_entity = signing_entity_id(&peer_seed);
    let sender = || processor_replica_with_peer(ENTITY_SEED, SOURCE_SEED, b_entity.clone());
    let receiver =
        || processor_replica_with_peer(&peer_seed, "lending-reject-peer", a_entity.clone());
    let a_key = entity_key(&sender());
    let b_key = entity_key(&receiver());
    let payment = direct_payment_input(&sender())
        .entity_inputs
        .remove(0)
        .canonical()
        .clone();
    let baseline = apply(
        sender(),
        vec![RuntimeEntityInput::decode(payment.clone()).unwrap()],
        200,
    );
    // Well-formed commands that only the Entity can refuse: no such bank, and
    // the sender is none itself.
    let bank = format!("0x{}", "53".repeat(32));
    let three = json!({"__xlnType":"BigInt","value":"3"});
    for (kind, data) in [
        (
            "lendingOffer",
            json!({"positionId":"lend-1111111111111111","hubEntityId":bank,
            "tokenId":1,"amount":three,"termId":"1h","interestBps":100}),
        ),
        (
            "lendingBorrow",
            json!({"requestId":"borrow-2222222222222222","hubEntityId":bank,
            "tokenId":1,"amount":three,"termId":"1h","maxInterestBps":200,
            "maxLateMs":3_600_000,"expiresAt":10_000_000}),
        ),
        (
            "lendingRepay",
            json!({"hubEntityId":bank,"loanId":"loan-3333333333333333",
            "tokenId":1,"amount":three}),
        ),
        (
            "lendingClosePosition",
            json!({"hubEntityId":bank,"positionId":"lend-1111111111111111"}),
        ),
        (
            "lendingApprove",
            json!({"borrowerEntityId":bank,"tokenId":1,"termId":"1h",
            "maxPrincipal":three,"expiresAt":10_000_000}),
        ),
        (
            "lendingSetTerms",
            json!({"chainId":31337,"depositoryAddress":format!("0x{}", "41".repeat(20)),
            "tokenId":1,"termId":"1h","savingsInterestBps":100,"loanInterestBps":200,
            "loanLateMs":3_600_000,"expiresAt":10_000_000}),
        ),
    ] {
        for lending_first in [false, true] {
            let lending = json!({"entityId":payment["entityId"],"signerId":payment["signerId"],
                "entityTxs":[{"type":kind,"data":data}]});
            // One adapter request, separate commands: rejection may evict only
            // lending, never the authenticated signer's neighbouring payment.
            let inputs = if lending_first {
                vec![lending, payment.clone()]
            } else {
                vec![payment.clone(), lending]
            };
            let request = json!({"input":{"runtimeTxs":[],"entityInputs":inputs,"jInputs":[]}});
            let decoded = request["input"]["entityInputs"]
                .as_array()
                .unwrap()
                .iter()
                .cloned()
                .map(RuntimeEntityInput::decode)
                .collect::<Result<Vec<_>, _>>()
                .expect("mixed adapter request must decode before per-command eviction");
            let proposed = apply(sender(), decoded, 200);
            assert_eq!(proposed.outputs.entities.len(), 1, "{kind}");
            assert_eq!(
                proposed.outputs.entities[0].entity_frame_hash,
                baseline.outputs.entities[0].entity_frame_hash,
                "{kind}"
            );
            assert_eq!(
                proposed.replica.state.e_replicas[&a_key].entity,
                baseline.replica.state.e_replicas[&a_key].entity,
                "rejected command consumes no nonce: {kind}"
            );
            let accepted = apply(receiver(), deliver(&proposed, &b_key), 201);
            assert_eq!(
                accepted.account_commits.len(),
                1,
                "receiver commits payment: {kind}"
            );
            let ack = deliver(&accepted, &a_key);
            assert_eq!(ack.len(), 1, "one signed ACK: {kind}");
            let mut committed = apply(proposed.replica, ack, 202);
            assert_eq!(
                committed.account_commits.len(),
                1,
                "sender commits payment: {kind}"
            );
            let status = committed
                .replica
                .e_replicas
                .get_mut(&a_key)
                .unwrap()
                .accounts
                .account_status(
                    AccountId::from_bytes(*b_entity.as_bytes()),
                    vec![TokenId::new(1).unwrap()],
                )
                .unwrap()
                .unwrap();
            assert_eq!(status.current_height, 1, "{kind}");
            assert_eq!(status.pending_frame_height, None, "{kind}");
            assert_eq!(status.mempool_len, 0, "{kind}");
            let expected = BigInt::from(if a_entity.as_bytes() < b_entity.as_bytes() {
                -7
            } else {
                7
            });
            assert_eq!(
                status.tokens[&TokenId::new(1).unwrap()]
                    .as_ref()
                    .unwrap()
                    .offdelta(),
                &expected,
                "exact payment committed: {kind}"
            );
        }
    }
}
