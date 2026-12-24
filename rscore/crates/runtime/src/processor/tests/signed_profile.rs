use super::*;
use crate::signed_profile::{ProfileTransportIdentity, signed_entity_profile};

fn advance_profile_frame(replica: RuntimeReplica, tx: Value, timestamp: u64) -> RuntimeReplica {
    let key = entity_key(&replica);
    let input = RuntimeEntityInput::decode(json!({
        "entityId": hex(&key.entity_id), "signerId": key.signer_id, "entityTxs": [tx],
    }))
    .expect("real local Entity input");
    let applied = crate::apply_runtime_live(
        replica,
        RuntimeLiveInput {
            runtime_txs: vec![],
            entity_inputs: vec![input],
            timestamp,
        },
        &mut CanonicalEntityInfraMaterializer::new(),
    )
    .expect("certified Entity transition");
    assert_eq!(applied.outputs.entities.len(), 1);
    applied.replica
}

fn profile_witness(replica: &RuntimeReplica) -> &Value {
    let key = entity_key(replica);
    let witness = &replica.e_replicas[&key].replica_metadata()["hankoWitness"];
    assert_eq!(witness["__xlnType"], "Map");
    let entries = witness["value"].as_array().expect("witness map");
    assert_eq!(entries.len(), 1, "retain only the current Profile");
    let entry = &entries[0];
    assert_eq!(entry[1]["type"], "profile");
    let digest: [u8; 32] = hex::decode(&entry[0].as_str().expect("profile hash")[2..])
        .expect("hex hash")
        .try_into()
        .expect("32-byte hash");
    let hanko =
        hex::decode(&entry[1]["hanko"].as_str().expect("profile Hanko")[2..]).expect("hex Hanko");
    xln_rscore_hanko::verify_canonical_hanko(&hanko, &digest, Some(&key.entity_id), None)
        .expect("witness is signed by the actual owner");
    entry
}

#[test]
fn certified_profile_witness_survives_idle_and_changes_with_hub_policy() {
    let replica = processor_replica();
    let key = entity_key(&replica);
    let chat = json!({"type":"chat","data":{"from":key.signer_id,"message":"profile test"}});
    let first = advance_profile_frame(replica, chat.clone(), 200);
    let original = profile_witness(&first).clone();
    assert_eq!(original[1]["entityHeight"], 1);
    assert_eq!(original[1]["createdAt"], 200);
    let second = advance_profile_frame(first, chat, 300);
    assert_eq!(entity_state(&second).entity.height, 2);
    assert_eq!(profile_witness(&second), &original);
    let config = json!({"type":"setHubConfig","data":{
        "hubName":"H1","matchingStrategy":"amount","routingFeePPM":7,
        "baseFee":{"__xlnType":"BigInt","value":"3"},"swapTakerFeeBps":9,
        "rebalanceLiquidityFeeBps":{"__xlnType":"BigInt","value":"2"},
        "rebalanceTimeoutMs":600000
    }});
    let third = advance_profile_frame(second, config, 400);
    let current = profile_witness(&third);
    assert_ne!(current[0], original[0]);
    assert_eq!(current[1]["entityHeight"], 3);
    assert_eq!(current[1]["createdAt"], 400);
    let transport = ProfileTransportIdentity {
        runtime_id: derive_local_runtime_id(SOURCE_SEED, SOURCE_SIGNER).unwrap(),
        runtime_encryption_public_key: hex(&[0x44; 32]),
        ws_url: "ws://127.0.0.1:8080/ws".into(),
    };
    let profile = signed_entity_profile(
        entity_state(&third),
        &third.e_replicas[&key],
        500,
        &transport,
        1,
        &BigInt::from(0),
        Vec::new(),
    )
    .expect("advertised descriptor");
    super::super::profile_route::verify_profile_route(&profile, &transport.runtime_id, None)
        .expect("verified signed route");
    let metadata = &profile["metadata"];
    assert_eq!(metadata["profileHanko"], current[1]["hanko"]);
    assert_eq!(metadata["routingFeePPM"], 7);
    assert_eq!(metadata["baseFee"]["value"], "3");
    assert_eq!(metadata["swapTakerFeeBps"], 9);
    assert_eq!(metadata["hubName"], "H1");
    assert_eq!(metadata["policyVersion"], 1);
    assert_eq!(metadata["rebalanceLiquidityFeeBps"], "2");
    assert_eq!(metadata["rebalanceGasFee"], "0");
    assert_eq!(metadata["rebalanceTimeoutMs"], 600000);
}

#[test]
fn a_new_board_signs_an_unchanged_profile_again() {
    use crate::signed_profile::changed_profile_hash_to_sign;
    use xln_rscore_entity_kernel::HashType;
    let hash = [0x76; 32];
    assert!(changed_profile_hash_to_sign(Some(hash), hash, false).is_none());
    let entry = changed_profile_hash_to_sign(Some(hash), hash, true).expect("new board");
    assert_eq!(entry.kind, HashType::Profile);
    assert_eq!(entry.hash, hex(&hash));
    assert_eq!(entry.context, format!("profile:{}", hex(&hash)));
}

#[test]
fn owned_profile_projection_preserves_bytes_and_verifies_real_signatures() {
    let mut replica = processor_replica();
    let key = entity_key(&replica);
    let state = replica.state.e_replicas.get_mut(&key).unwrap();
    state.entity.profile.name = "Owned profile".into();
    let transport = ProfileTransportIdentity {
        runtime_id: derive_local_runtime_id(SOURCE_SEED, SOURCE_SIGNER).unwrap(),
        runtime_encryption_public_key: format!("0x{}", "44".repeat(32)),
        ws_url: "ws://127.0.0.1:8080/ws".into(),
    };
    let state = &replica.state.e_replicas[&key];
    let live = &replica.e_replicas[&key];
    let profile = signed_entity_profile(
        state,
        live,
        100,
        &transport,
        1000,
        &BigInt::from(7),
        Vec::new(),
    )
    .unwrap();
    let verified =
        super::super::profile_route::verify_profile_route(&profile, &transport.runtime_id, None)
            .unwrap();
    assert_eq!(verified.entity_id, state.entity.entity_id);
    assert_eq!(verified.signer_id, key.signer_id);
    assert_eq!(profile["metadata"]["baseFee"]["value"], "7");
    let bytes = serde_json::to_vec(&profile).unwrap();
    use sha3::{Digest, Keccak256};
    assert_eq!(
        hex(&Keccak256::digest(&bytes)),
        "0x4ae43c518807cd642a0b156ec0b15ab924ae66c7e3f603ae10b8d41fc71e11c3"
    );
    let repeated = signed_entity_profile(
        state,
        live,
        100,
        &transport,
        1000,
        &BigInt::from(7),
        Vec::new(),
    )
    .unwrap();
    assert_eq!(bytes, serde_json::to_vec(&repeated).unwrap());
    for field in ["name", "wsUrl"] {
        let mut forged = profile.clone();
        forged[field] = Value::String("forged".into());
        assert!(
            super::super::profile_route::verify_profile_route(&forged, &transport.runtime_id, None)
                .is_err()
        );
    }
}

#[test]
fn pinned_account_profile_signs_domain_and_private_floored_liquidity() {
    use crate::signed_profile_accounts::project_account;
    use xln_rscore_engine::{AccountConsensus, AccountEnvelope};
    let mut replica = processor_replica();
    let key = entity_key(&replica);
    replica
        .state
        .e_replicas
        .get_mut(&key)
        .unwrap()
        .entity
        .profile
        .name = "Pinned owner".into();
    let owner = EntityId::parse(&hex(&key.entity_id)).unwrap();
    let peer = EntityId::parse(&format!("0x{}", "ff".repeat(32))).unwrap();
    let identity = AccountIdentity::new(
        AccountDomain::new(
            31337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap(),
        )
        .unwrap(),
        owner.clone(),
        peer.clone(),
        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).unwrap(),
    )
    .unwrap();
    let deltas = (1..=18)
        .map(|token| {
            Delta::new(
                TokenId::new(token).unwrap(),
                BigInt::from(2_000_999),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(1_000_999),
                BigInt::from(1_000_999),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
            )
            .unwrap()
        })
        .collect();
    let state =
        AccountState::new(identity, AccountDisputeConfig::new(10, 10).unwrap(), deltas).unwrap();
    let mut account = AccountReplica::new(owner, state).unwrap();
    assert_eq!(
        project_account(&AccountConsensus::new(account.clone())).unwrap(),
        CanonicalValue::Null
    );
    account.set_envelope(
        AccountEnvelope::new(
            vec![("publicPinned".into(), CanonicalValue::Bool(true))],
            Vec::new(),
        )
        .unwrap(),
    );
    let account = AccountConsensus::new(account);
    let mut disputed = account.clone();
    disputed
        .replace_entity_dispute_lifecycle("disputed", None, None)
        .unwrap();
    assert_eq!(project_account(&disputed).unwrap(), CanonicalValue::Null);
    let row = project_account(&account).unwrap();
    let state = account.replica().state();
    let side = state.identity().side_of(account.replica().owner()).unwrap();
    let actual = state.deltas().next().unwrap().perspective(side);
    assert_eq!(actual.in_capacity, BigInt::from(3_001_998));
    assert_eq!(actual.out_capacity, BigInt::from(1_000_999));
    let transport = ProfileTransportIdentity {
        runtime_id: derive_local_runtime_id(SOURCE_SEED, SOURCE_SIGNER).unwrap(),
        runtime_encryption_public_key: format!("0x{}", "44".repeat(32)),
        ws_url: "ws://127.0.0.1:8080/ws".into(),
    };
    let profile = signed_entity_profile(
        &replica.state.e_replicas[&key],
        &replica.e_replicas[&key],
        100,
        &transport,
        1,
        &BigInt::from(0),
        vec![(AccountId::from_bytes(*peer.as_bytes()), row)],
    )
    .unwrap();
    super::super::profile_route::verify_profile_route(&profile, &transport.runtime_id, None)
        .unwrap();
    let advertised = &profile["accounts"][0];
    assert_eq!(advertised["counterpartyId"], peer.as_hex());
    assert_eq!(advertised["domain"]["chainId"], 31337);
    assert_eq!(
        advertised["domain"]["depositoryAddress"],
        format!("0x{}", "88".repeat(20))
    );
    let capacities = advertised["tokenCapacities"].as_object().unwrap();
    assert_eq!(capacities.len(), 16);
    assert_eq!(capacities["1"]["inCapacity"]["value"], "3000000");
    assert_eq!(capacities["1"]["outCapacity"]["value"], "1000000");
    assert!(!capacities.contains_key("17"));
    assert!(!capacities.contains_key("18"));
    for value in capacities.values() {
        for field in ["inCapacity", "outCapacity"] {
            let amount = value[field]["value"]
                .as_str()
                .unwrap()
                .parse::<BigInt>()
                .unwrap();
            assert_eq!(amount % 1000, BigInt::from(0));
        }
    }
    assert_eq!(profile["publicAccounts"], json!([peer.as_hex()]));
    let mut forged = profile.clone();
    forged["accounts"][0]["domain"]["chainId"] = json!(31338);
    assert!(
        super::super::profile_route::verify_profile_route(&forged, &transport.runtime_id, None)
            .is_err()
    );
}

#[test]
fn registration_refreshes_the_witness_only_on_self_authority_transition() {
    use crate::signed_profile::{changed_profile_hash_to_sign, profile_authority_changed};
    use xln_rscore_engine::{
        EntityRegisteredEvent, FoundationBootstrappedEvent, JEventMetadata, JurisdictionEvent,
    };
    use xln_rscore_entity_kernel::{
        CanonicalEntityTx, CertifiedBoardState, EntityTxKind, current_entity_command_board_hash,
    };

    let replica = processor_replica();
    let key = entity_key(&replica);
    let authority = &replica.e_replicas[&key].entity_consensus.state.authority;
    let configured = current_entity_command_board_hash(authority, "").expect("configured board");
    let board_hash: [u8; 32] = hex::decode(&configured[2..]).unwrap().try_into().unwrap();
    let mut owner = [0u8; 32];
    owner[31] = 2;
    assert_ne!(board_hash, owner);
    let mut before = EntityStateSlice::empty(hex(&owner), 100);
    let mut after = EntityStateSlice::empty(hex(&owner), 100);
    let mut registry = CertifiedBoardState::empty([0x45; 32]);
    registry
        .apply_j_event(&JurisdictionEvent::FoundationBootstrapped(
            FoundationBootstrappedEvent {
                metadata: JEventMetadata {
                    block_number: Some(1),
                    block_hash: Some([0x11; 32]),
                    transaction_hash: Some([0x22; 32]),
                    log_index: Some(0),
                    event_index: None,
                },
                recipient: [0xcc; 20],
                board_hash: [0x33; 32],
                control_token_id: BigInt::from(1),
                dividend_token_id: BigInt::from(2),
            },
        ))
        .expect("foundation");
    before.certified_board_state = Some(registry.clone());
    registry
        .apply_j_event(&JurisdictionEvent::EntityRegistered(
            EntityRegisteredEvent {
                entity_id: EntityId::parse(&hex(&owner)).expect("numbered owner"),
                entity_number: BigInt::from(2),
                board_hash,
                metadata: JEventMetadata {
                    block_number: Some(5),
                    block_hash: Some([0xab; 32]),
                    transaction_hash: Some([0xac; 32]),
                    log_index: Some(1),
                    event_index: None,
                },
            },
        ))
        .expect("self registration");
    after.certified_board_state = Some(registry);
    let j = CanonicalEntityTx::from_frame_projection(
        EntityTxKind::JEvent,
        CanonicalValue::Object(vec![(
            "boardHash".into(),
            CanonicalValue::String(configured),
        )]),
    )
    .expect("J projection");
    let txs = std::slice::from_ref(&j);
    let refresh = |from, to, id| profile_authority_changed(txs, id, from, to, authority).unwrap();
    let unchanged = [0x76; 32];
    let requested =
        |changed| changed_profile_hash_to_sign(Some(unchanged), unchanged, changed).is_some();
    assert!(requested(refresh(&before, &after, &owner)));
    assert!(!requested(refresh(&after, &after, &owner)));
    assert!(!requested(refresh(&before, &after, &[0x77; 32])));
    assert!(!profile_authority_changed(&[], &owner, &before, &after, authority).unwrap());
}
