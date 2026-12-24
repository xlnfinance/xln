//! Exact inverse of the path-keyed certified-board registry (storage tag 0x2a).

use std::collections::BTreeMap;

use serde_json::Value;
use thiserror::Error;
use xln_rscore_entity_kernel::{
    CertifiedBoardRecord, CertifiedBoardSource, CertifiedBoardState, EntityKernelError,
};
use xln_rscore_protocol::hex_util::encode_hex_lower as hex;

use crate::json_read::{InvalidJson, exact_fields, object};
use crate::processor::{CERTIFIED_BOARD_GRAPH_TAG, certified_board_rows};
use crate::{StorageMessagePackError, decode_storage_payload};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Error)]
pub enum CertifiedBoardRegistryRestoreError {
    #[error("RRS_RESTORE_CERTIFIED_BOARD:{0}")]
    Invalid(#[from] InvalidJson),
    #[error(transparent)]
    Storage(#[from] StorageMessagePackError),
    #[error(transparent)]
    Kernel(#[from] EntityKernelError),
}

fn invalid(detail: impl Into<String>) -> CertifiedBoardRegistryRestoreError {
    CertifiedBoardRegistryRestoreError::Invalid(InvalidJson(detail.into()))
}

fn word(value: &Value, path: &str) -> Result<[u8; 32], CertifiedBoardRegistryRestoreError> {
    value
        .as_str()
        .and_then(xln_rscore_protocol::hex_util::decode_canonical_hex_array)
        .ok_or_else(|| invalid(format!("WORD:{path}")))
}

fn safe_u64(value: &Value, path: &str) -> Result<u64, CertifiedBoardRegistryRestoreError> {
    value
        .as_u64()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid(format!("SAFE_INTEGER:{path}")))
}

fn parse_record(value: &Value) -> Result<CertifiedBoardRecord, CertifiedBoardRegistryRestoreError> {
    let record = object(value, "node.record")?;
    exact_fields(
        record,
        &[
            "stackKey",
            "entityId",
            "boardHash",
            "boardEpoch",
            "previousBoardHash",
            "previousBoardValidUntil",
            "previousBoardHash2",
            "previousBoardValidUntil2",
            "source",
        ],
        "node.record",
    )?;
    let source = match record["source"].as_str() {
        Some("FoundationBootstrapped") => CertifiedBoardSource::FoundationBootstrapped,
        Some("EntityRegistered") => CertifiedBoardSource::EntityRegistered,
        Some("BoardActivated") => CertifiedBoardSource::BoardActivated,
        _ => return Err(invalid("RECORD_SOURCE")),
    };
    let record = CertifiedBoardRecord {
        stack_key: word(&record["stackKey"], "record.stackKey")?,
        entity_id: word(&record["entityId"], "record.entityId")?,
        board_hash: word(&record["boardHash"], "record.boardHash")?,
        board_epoch: safe_u64(&record["boardEpoch"], "record.boardEpoch")?,
        previous_board_hash: word(&record["previousBoardHash"], "record.previousBoardHash")?,
        previous_board_valid_until: safe_u64(
            &record["previousBoardValidUntil"],
            "record.previousBoardValidUntil",
        )?,
        previous_board_hash_2: word(&record["previousBoardHash2"], "record.previousBoardHash2")?,
        previous_board_valid_until_2: safe_u64(
            &record["previousBoardValidUntil2"],
            "record.previousBoardValidUntil2",
        )?,
        source,
    };
    let rotation = record.source == CertifiedBoardSource::BoardActivated;
    if rotation != (record.board_epoch > 0)
        || rotation
            != (record.previous_board_hash != [0_u8; 32] && record.previous_board_valid_until > 0)
    {
        return Err(invalid("RECORD_ROTATION_TUPLE"));
    }
    Ok(record)
}

/// Restore the board records and hold every stored 0x2a row against the tree that they build.
///
/// Only the leaves carry records. The kernel rebuilds the tree from them and refuses another root
/// than the one the Entity committed, so the rows that tree projects are the only valid ones.
/// `EntityState.certifiedBoardState` is the only board authority the process ever holds: both
/// Account verification and later `BoardActivated` J events read and update it.
pub(super) fn restore_certified_board_registry(
    rows: &BTreeMap<Vec<u8>, Vec<u8>>,
    owner: [u8; 32],
    state: Option<&mut CertifiedBoardState>,
) -> Result<(), CertifiedBoardRegistryRestoreError> {
    let mut stored = BTreeMap::new();
    for (key, bytes) in rows {
        if key.first() == Some(&CERTIFIED_BOARD_GRAPH_TAG) {
            stored.insert(key.as_slice(), decode_storage_payload(bytes)?);
        }
    }
    let Some(state) = state else {
        return if stored.is_empty() {
            Ok(())
        } else {
            Err(invalid("ROWS_WITHOUT_STATE"))
        };
    };
    let records = stored
        .iter()
        .filter(|(key, _)| key.get(33) == Some(&1))
        .map(|(_, row)| parse_record(&row["node"]["record"]))
        .collect::<Result<Vec<_>, _>>()?;
    state.restore_records(records)?;
    let expected = certified_board_rows(owner, state)
        .map_err(|error| invalid(format!("PROJECTION:{error}")))?;
    for (key, bytes) in &expected {
        if stored.remove(key.as_slice()) != Some(decode_storage_payload(bytes)?) {
            return Err(invalid(format!("ROW_MISMATCH:{}", hex(key))));
        }
    }
    match stored.keys().next() {
        Some(key) => Err(invalid(format!("ROW_UNREACHABLE:{}", hex(key)))),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_batch::{AccountInputBoardAuthority, CertifiedBoardAuthorityResolver};

    const OWNER: [u8; 32] = [0xaa; 32];
    const STACK: [u8; 32] = [0x11; 32];

    fn record(entity_id: [u8; 32], board_hash: [u8; 32]) -> CertifiedBoardRecord {
        CertifiedBoardRecord {
            stack_key: STACK,
            entity_id,
            board_hash,
            board_epoch: 7,
            previous_board_hash: [0x44; 32],
            previous_board_valid_until: 1_700_604_800,
            previous_board_hash_2: [0x55; 32],
            previous_board_valid_until_2: 1_700_604_700,
            source: CertifiedBoardSource::BoardActivated,
        }
    }

    /// The rows and the root that a checkpoint holds for these records.
    fn stored(records: &[CertifiedBoardRecord]) -> (BTreeMap<Vec<u8>, Vec<u8>>, [u8; 32]) {
        let mut state = CertifiedBoardState::empty(STACK);
        for record in records {
            state.put(*record).expect("record");
        }
        let rows = certified_board_rows(OWNER, &state).expect("rows");
        (rows, state.board_registry_root)
    }

    fn restore(
        rows: &BTreeMap<Vec<u8>, Vec<u8>>,
        root: [u8; 32],
    ) -> Result<CertifiedBoardState, CertifiedBoardRegistryRestoreError> {
        let mut state = CertifiedBoardState::empty(STACK);
        state.board_registry_root = root;
        restore_certified_board_registry(rows, OWNER, Some(&mut state)).map(|()| state)
    }

    fn encode(value: &Value) -> Vec<u8> {
        let canonical = crate::canonical_value_from_tagged_json(value).expect("canonical fixture");
        crate::encode_storage_payload(&canonical).expect("storage fixture")
    }

    #[test]
    fn ts_leaf_vector_restores_one_exact_certified_authority() {
        let (rows, root) = stored(&[record([0x22; 32], [0x33; 32])]);
        let key = rows.keys().next().expect("leaf row");
        assert_eq!(
            hex(&key[34..]),
            "c646548a89f4b9264600426c4503718f9d7abd25a12ed4681149653bbb779c27"
        );
        assert_eq!(
            hex(&root),
            "ac86d97234d88fee31437ea48b31c33ff44f99d17b335bb918185c304f6f2ff9"
        );
        let board_state = restore(&rows, root).expect("restored Entity records");
        assert_eq!(board_state.records().count(), 1);
        assert_eq!(board_state.board_registry_root, root);
        let authority = crate::CertifiedBoardAuthorityView::new(Some(&board_state));
        assert_eq!(authority.stack_key(), Some(STACK));
        assert_eq!(authority.root(), Some(root));
        assert!(matches!(
            authority
                .resolve_certified_board(&[0x22; 32])
                .expect("resolved"),
            AccountInputBoardAuthority::Certified(authority)
                if authority.entity_id == [0x22; 32]
                    && authority.registered_board_hash == [0x33; 32]
                    && authority.previous_board_hash == [0x44; 32]
                    && authority.previous_board_valid_until == 1_700_604_800
                    && authority.previous_board_hash_2 == [0x55; 32]
                    && authority.previous_board_valid_until_2 == 1_700_604_700
                    && authority.board_epoch == 7
        ));
        assert_eq!(
            authority
                .resolve_certified_board(&[0xfe; 32])
                .expect("authenticated absence"),
            AccountInputBoardAuthority::Lazy,
        );
    }

    #[test]
    fn only_the_rows_of_the_committed_tree_restore() {
        let records = [0x22, 0x23, 0x24].map(|id| record([id; 32], [0x33; 32]));
        let (rows, root) = stored(&records);
        assert_eq!(rows.len(), 5, "three leaves and two branches");
        restore(&rows, root).expect("undamaged registry");
        assert!(restore(&rows, [0x99; 32]).is_err(), "another root");
        assert!(restore(&BTreeMap::new(), root).is_err(), "no rows");
        assert!(restore(&rows, stored(&[]).1).is_err(), "empty root");
        assert!(restore_certified_board_registry(&rows, OWNER, None).is_err());
        restore_certified_board_registry(&BTreeMap::new(), OWNER, None).expect("no registry");

        for (key, bytes) in &rows {
            let mut missing = rows.clone();
            missing.remove(key);
            assert!(restore(&missing, root).is_err(), "missing {}", hex(key));
            // The same row under another owner, path kind or path.
            for at in [1, 33, 40] {
                let mut moved_key = key.clone();
                moved_key[at] ^= 1;
                let mut extra = rows.clone();
                extra.insert(moved_key.clone(), bytes.clone());
                assert!(restore(&extra, root).is_err(), "extra {}", hex(&moved_key));
                let mut moved = missing.clone();
                moved.insert(moved_key, bytes.clone());
                assert!(restore(&moved, root).is_err(), "moved {}", hex(key));
            }
            let row = decode_storage_payload(bytes).expect("row");
            let node = row["node"].as_object().expect("node");
            let mut damaged = vec![row.clone(), row.clone(), row.clone()];
            damaged[0]["version"] = 2.into();
            damaged[1]["hash"] = Value::String(format!("0x{}", hex(&[0x34; 32])));
            damaged[2]["unknown"] = true.into();
            for field in node.keys() {
                let mut row = row.clone();
                row["node"][field] = Value::String(format!("0x{}", hex(&[0x34; 32])));
                damaged.push(row);
            }
            for field in ["boardHash", "previousBoardHash", "previousBoardHash2"] {
                if node.contains_key("record") {
                    let mut row = row.clone();
                    row["node"]["record"][field] = Value::String(format!("0x{}", hex(&[0x34; 32])));
                    damaged.push(row);
                }
            }
            for value in damaged {
                let mut rows = rows.clone();
                rows.insert(key.clone(), encode(&value));
                assert!(restore(&rows, root).is_err(), "damaged {value}");
            }
        }
    }

    /// A root commits to whatever record was hashed, so the tuple rule needs its own check.
    #[test]
    fn a_record_that_no_event_writes_is_refused() {
        let mut impossible = record([0x22; 32], [0x33; 32]);
        impossible.source = CertifiedBoardSource::EntityRegistered;
        let (rows, root) = stored(&[impossible]);
        assert!(matches!(
            restore(&rows, root),
            Err(CertifiedBoardRegistryRestoreError::Invalid(InvalidJson(detail)))
                if detail == "RECORD_ROTATION_TUPLE"
        ));
    }

    #[test]
    fn hydrated_checkpoint_registry_installed_on_runtime_accepts_registered_board_frame() {
        use num_bigint::BigInt;
        use std::sync::Arc;
        use xln_rscore_batch::{AccountId, AccountInput, AccountInputKind, AccountInputRow};
        use xln_rscore_engine::{
            AccountConsensus, AccountDisputeConfig, AccountDomain, AccountIdentity,
            AccountInputEnvelope, AccountReplica, AccountState, AccountTx, BoardDelays,
            DeliveryMode, Delta, DepositoryAddress, EntityId, IncomingFrame, ProposalOutcome,
            SigningIdentity, SwapMarketPolicy, TokenId, WatchSeed, propose_account_frame,
        };
        use xln_rscore_entity_kernel::DeterministicContext;
        use xln_rscore_protocol::CanonicalValue;

        let peer_entity_id = [0xff_u8; 32];
        let owner_entity_id = crate::machine::tests::owner_bytes();
        let account_id = AccountId::from_bytes(peer_entity_id);
        let peer =
            EntityId::parse(&format!("0x{}", hex(&peer_entity_id))).expect("registered peer");
        let owner =
            EntityId::parse(&format!("0x{}", hex(&owner_entity_id))).expect("runtime owner");
        let (left, right) = if owner.to_string() < peer.to_string() {
            (owner, peer.clone())
        } else {
            (peer.clone(), owner)
        };
        let delta = Delta::new(
            TokenId::new(1).expect("token"),
            BigInt::from(1_000_000_000),
            BigInt::from(0),
            BigInt::from(0),
            BigInt::from(500_000_000),
            BigInt::from(500_000_000),
            BigInt::from(0),
            BigInt::from(0),
            BigInt::from(0),
            BigInt::from(0),
        )
        .expect("funded delta");
        let mut runtime = crate::machine::tests::replica_with_deltas(
            crate::RuntimeLimits::hlt(),
            vec![delta.clone()],
        )
        .expect("restart fixture");
        let initial_state = AccountState::new(
            AccountIdentity::new(
                AccountDomain::new(
                    31_337,
                    DepositoryAddress::parse(&format!("0x{}", "88".repeat(20)))
                        .expect("depository"),
                )
                .expect("domain"),
                left,
                right,
                WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
            )
            .expect("account identity"),
            AccountDisputeConfig::new(10, 10).expect("dispute config"),
            vec![delta],
        )
        .expect("initial account state");
        let mut peer_account =
            AccountConsensus::new(AccountReplica::new(peer, initial_state).expect("peer replica"));
        peer_account
            .admit_txs(
                vec![AccountTx::DirectPayment {
                    token_id: TokenId::new(1).expect("token"),
                    amount: BigInt::from(700),
                    forward_amount: None,
                    route: vec![format!("0x{}", hex(&owner_entity_id))],
                    description: None,
                    from_entity_id: format!("0x{}", hex(&peer_entity_id)),
                    to_entity_id: format!("0x{}", hex(&owner_entity_id)),
                    delivery_mode: DeliveryMode::Direct,
                    trusted_gateway_entity_id: None,
                }],
                "registered-board-restart",
            )
            .expect("peer admission");
        let peer_key = [0x31_u8; 32];
        let lazy_board = SigningIdentity::lazy_from_key(
            peer_key,
            "registered-peer",
            2,
            2,
            BoardDelays::default(),
        )
        .expect("board claim");
        let board_hash = *lazy_board.entity_id();
        let registered_signer = SigningIdentity::from_key(
            peer_key,
            "registered-peer",
            peer_entity_id,
            2,
            2,
            BoardDelays::default(),
        );
        let proposed = match propose_account_frame(
            &mut peer_account,
            &registered_signer,
            200,
            9,
            &Arc::new(SwapMarketPolicy::default()),
        )
        .expect("registered proposal")
        {
            ProposalOutcome::Proposed(proposed) => proposed,
            ProposalOutcome::Idle { .. } => panic!("registered proposal unexpectedly idle"),
        };
        let incoming = IncomingFrame {
            frame: proposed.frame,
            state_hash: proposed.state_hash,
            frame_hanko: Some(proposed.hanko),
            dispute: None,
            opening_refusal: None,
        };
        let (rows, root) = stored(&[record(peer_entity_id, board_hash)]);
        let board_state = restore(&rows, root).expect("checkpoint board records");
        let entity_key = runtime
            .state
            .e_replicas
            .keys()
            .next()
            .expect("fixture Entity key")
            .clone();
        runtime
            .state
            .e_replicas
            .get_mut(&entity_key)
            .expect("fixture Entity state")
            .entity
            .certified_board_state = Some(board_state);
        let row = AccountInputRow {
            operation_index: 77,
            account_id,
            genesis_policy: None,
            certified_board_authority: AccountInputBoardAuthority::Unresolved,
            local_certified_board_authority: AccountInputBoardAuthority::Unresolved,
            input: AccountInput {
                envelope: AccountInputEnvelope {
                    from_entity_id: peer_entity_id,
                    to_entity_id: owner_entity_id,
                    domain: AccountDomain::new(
                        31_337,
                        DepositoryAddress::parse(&format!("0x{}", "88".repeat(20)))
                            .expect("depository"),
                    )
                    .expect("domain"),
                    dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
                    watch_seed: Some(
                        WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
                    ),
                },
                kind: AccountInputKind::AckFrame {
                    ack: None,
                    frame: Box::new(incoming),
                },
            },
        };
        let input = crate::RuntimeInput {
            runtime_txs: Vec::new(),
            entity_inputs: vec![crate::RuntimeEntityInput::fixture_with_account_input(
                serde_json::json!({ "registeredBoardFrame": true }),
                row,
            )],
            frame: crate::RuntimeFrameContext {
                timestamp: 200,
                entity_contexts: BTreeMap::from([(
                    entity_key.clone(),
                    std::collections::VecDeque::from([crate::RuntimeEntityFrameContext {
                        execution: DeterministicContext::hlt_default(),
                        canonical: CanonicalValue::Object(Vec::new()),
                    }]),
                )]),
                failed_entity_proposals: Vec::new(),
            },
        };
        let initial_root = runtime
            .state
            .e_replicas
            .get(&entity_key)
            .expect("fixture Entity state")
            .accounts_root;
        let applied = crate::apply_runtime(runtime, input).expect("registered frame accepted");
        assert_eq!(applied.account_commits.len(), 1);
        assert_eq!(applied.account_commits[0].frame_height, 1);
        assert_ne!(
            applied
                .replica
                .state
                .e_replicas
                .get(&entity_key)
                .expect("applied Entity state")
                .accounts_root,
            initial_root
        );
    }
}
