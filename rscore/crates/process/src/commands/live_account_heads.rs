//! Exact read-only evidence for a bounded set of bilateral accounts on H1.
use serde_json::{Value, json};
use xln_rscore_batch::AccountId;
use xln_rscore_engine::{AccountConsensus, StateError};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue as V};
use xln_rscore_runtime::{
    ResidentRuntimeService, RuntimeEntityKey, tagged_json_from_canonical_value,
};

fn project(account: &AccountConsensus) -> Result<V, StateError> {
    let number = |n| {
        CanonicalNumber::try_from_u64(n)
            .map(V::Number)
            .map_err(|error| StateError::Envelope(error.to_string()))
    };
    let replica = account.replica();
    let identity = replica.state().identity();
    // The signed proposal and its candidate frame form a single PendingFrame
    // in Rust. Neither is the current bilateral commitment.
    let pending = account.pending().is_some();
    let hash = account
        .current()
        .map(|frame| encode_hex_prefixed(&frame.state_hash))
        .unwrap_or_default();
    Ok(V::Object(vec![
        (
            "counterpartyEntityId".into(),
            V::String(replica.counterparty().to_string()),
        ),
        (
            "accountKey".into(),
            V::String(format!("{}:{}", identity.left(), identity.right())),
        ),
        ("currentHeight".into(), number(account.current_height())?),
        ("currentStateHash".into(), V::String(hash)),
        ("pendingFrame".into(), V::Bool(pending)),
        ("pendingProposal".into(), V::Bool(pending)),
        ("mempool".into(), number(account.mempool().len() as u64)?),
    ]))
}

fn ordered_rows(
    owner: &[u8; 32],
    peers: &[AccountId],
    rows: Vec<(AccountId, V)>,
) -> Result<Vec<Value>, String> {
    if peers.len() != rows.len() {
        return Err("RRS_ACCOUNT_HEADS_COUNT".into());
    }
    let hub = encode_hex_prefixed(owner);
    peers
        .iter()
        .zip(rows)
        .map(|(requested, (id, row))| {
            let peer = encode_hex_prefixed(id.as_bytes());
            let key = if owner < id.as_bytes() {
                format!("{hub}:{peer}")
            } else {
                format!("{peer}:{hub}")
            };
            let value =
                tagged_json_from_canonical_value(&row).map_err(|error| error.to_string())?;
            if requested != &id
                || value["counterpartyEntityId"] != peer
                || value["accountKey"] != key
            {
                return Err("RRS_ACCOUNT_HEADS_IDENTITY".into());
            }
            Ok(value)
        })
        .collect()
}

/// Freeze the *restored* shard heads before ingress or a timer can append a
/// frame. Only the local managed H1 uses this projection. Unrelated live
/// commands must never change the evidence returned for the cold restart.
pub(super) fn capture(
    service: &mut ResidentRuntimeService,
    owner: &RuntimeEntityKey,
) -> Result<std::collections::BTreeMap<AccountId, Value>, String> {
    let replica = service.processor().replica().map_err(|e| e.to_string())?;
    let (state, live) = super::entity_slot(replica, owner)?;
    if state.accounts_root != live.accounts.accounts_root() {
        return Err("RRS_ACCOUNT_HEADS_UNCOMMITTED".into());
    }
    let ids = state
        .entity
        .known_accounts
        .iter()
        .map(|id| super::parse_hex32(id, "ACCOUNT_PEER").map(AccountId::from_bytes))
        .collect::<Result<Vec<_>, _>>()?;
    let mut accounts = std::collections::BTreeMap::new();
    for batch in ids.chunks(256) {
        let rows = service
            .read_account_views(owner, batch.to_vec(), project)
            .map_err(|e| format!("RRS_ACCOUNT_HEADS_CAPTURE:{e}"))?;
        accounts.extend(
            batch
                .iter()
                .copied()
                .zip(ordered_rows(&owner.entity_id, batch, rows)?),
        );
    }
    Ok(accounts)
}

pub(super) fn read(
    service: &mut ResidentRuntimeService,
    owner: &RuntimeEntityKey,
    peers: Vec<AccountId>,
) -> Result<Value, String> {
    // ResidentRuntimeService::read_account_views calls sync_committed() before
    // touching the shards. This writer cannot advance during the batch or
    // between its projection and the durable header read below.
    let rows = service
        .read_account_views(owner, peers.clone(), project)
        .map_err(|error| format!("RRS_ACCOUNT_HEADS_READ:{error}"))?;
    let replica = service
        .processor()
        .replica()
        .map_err(|error| error.to_string())?;
    let (state, live) = super::entity_slot(replica, owner)?;
    if replica.state.height == 0 || state.accounts_root != live.accounts.accounts_root() {
        return Err("RRS_ACCOUNT_HEADS_UNCOMMITTED".into());
    }
    let accounts = ordered_rows(&owner.entity_id, &peers, rows)?;
    Ok(json!({
        "ok": true,
        "hubEntityId": encode_hex_prefixed(&owner.entity_id),
        "runtimeHeight": replica.state.height,
        "runtimeFrameHash": encode_hex_prefixed(&replica.durable.prev_frame_hash()),
        "accountsRoot": encode_hex_prefixed(&state.accounts_root),
        "accounts": accounts,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_engine::{
        AccountDisputeConfig, AccountDomain, AccountIdentity, AccountInputEnvelope, AccountReplica,
        AccountState, AccountTx, BoardDelays, DeliveryMode, Delta, DepositoryAddress, EntityId,
        IncomingAck, IncomingFrame, IncomingOutcome, ProposalOutcome, ReceiverClock,
        SigningIdentity, TokenId, WatchSeed, apply_incoming_ack, apply_incoming_frame,
        propose_account_frame,
    };

    fn row(account: &AccountConsensus) -> Value {
        let owner = account.replica().owner().as_bytes();
        let id = AccountId::from_bytes(*account.replica().counterparty().as_bytes());
        ordered_rows(owner, &[id], vec![(id, project(account).unwrap())])
            .unwrap()
            .remove(0)
    }

    #[test]
    fn account_heads_only_advance_on_signed_bilateral_commit() {
        let signer = |label| {
            SigningIdentity::lazy_from_seed("stand heads", label, 1, 1, BoardDelays::default())
                .unwrap()
        };
        let mut a = signer("1");
        let mut b = signer("2");
        if a.entity_id() > b.entity_id() {
            std::mem::swap(&mut a, &mut b);
        }
        let entity = |signer: &SigningIdentity| {
            EntityId::parse(&encode_hex_prefixed(signer.entity_id())).unwrap()
        };
        let left = entity(&a);
        let right = entity(&b);
        let token = TokenId::new(1).unwrap();
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap(),
            )
            .unwrap(),
            left.clone(),
            right.clone(),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).unwrap(),
        )
        .unwrap();
        let state = AccountState::new(
            identity,
            AccountDisputeConfig::new(10, 10).unwrap(),
            vec![
                Delta::new(
                    token,
                    1_000_000.into(),
                    0.into(),
                    0.into(),
                    500_000.into(),
                    500_000.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                )
                .unwrap(),
            ],
        )
        .unwrap();
        let envelope = |from: &SigningIdentity, to: &SigningIdentity| AccountInputEnvelope {
            from_entity_id: *from.entity_id(),
            to_entity_id: *to.entity_id(),
            domain: state.identity().domain().clone(),
            dispute_config: state.dispute_config(),
            watch_seed: Some(state.identity().watch_seed().clone()),
        };
        let mut sender =
            AccountConsensus::new(AccountReplica::new(left.clone(), state.clone()).unwrap());
        let mut receiver =
            AccountConsensus::new(AccountReplica::new(right.clone(), state.clone()).unwrap());
        sender
            .admit_txs(
                vec![AccountTx::DirectPayment {
                    token_id: token,
                    amount: 25.into(),
                    forward_amount: None,
                    route: vec![right.to_string()],
                    description: None,
                    from_entity_id: left.to_string(),
                    to_entity_id: right.to_string(),
                    delivery_mode: DeliveryMode::Direct,
                    trusted_gateway_entity_id: None,
                }],
                "test",
            )
            .unwrap();
        assert_eq!(row(&sender)["mempool"], 1);
        let market = std::sync::Arc::new(xln_rscore_runtime::canonical_swap_market_policy());
        let timestamp = 1_700_000_000_000;
        let ProposalOutcome::Proposed(proposal) =
            propose_account_frame(&mut sender, &a, timestamp, 7, &market).unwrap()
        else {
            panic!("proposal required");
        };
        let hash = proposal.state_hash;
        let before = row(&sender);
        assert_eq!(before["currentHeight"], 0);
        assert_eq!(before["currentStateHash"], "");
        assert_eq!(before["pendingProposal"], true);
        assert_eq!(before["pendingFrame"], true);
        let IncomingOutcome::Committed { ack_hanko, .. } = apply_incoming_frame(
            &mut receiver,
            &b,
            &envelope(&a, &b),
            ReceiverClock {
                entity_timestamp: timestamp + 10,
                finalized_j_height: 7,
            },
            IncomingFrame {
                frame: proposal.frame,
                state_hash: hash,
                frame_hanko: Some(proposal.hanko),
                dispute: None,
                opening_refusal: None,
            },
            &market,
            false,
        )
        .unwrap() else {
            panic!("peer commitment required")
        };
        assert_eq!(row(&sender), before);
        apply_incoming_ack(
            &mut sender,
            &envelope(&b, &a),
            IncomingAck {
                height: 1,
                frame_hash: hash,
                frame_hanko: Some(ack_hanko),
                dispute: None,
            },
            false,
        )
        .unwrap();
        let final_row = row(&sender);
        assert_eq!(
            final_row,
            json!({
                "counterpartyEntityId": right.to_string(),
                "accountKey": format!("{left}:{right}"),
                "currentHeight":1,
                "currentStateHash": encode_hex_prefixed(&hash),
                "pendingFrame": false, "pendingProposal": false, "mempool":0,
            })
        );
        assert_eq!(
            final_row["currentStateHash"],
            row(&receiver)["currentStateHash"]
        );
        let peer = AccountId::from_bytes(*b.entity_id());
        assert!(ordered_rows(a.entity_id(), &[peer], vec![]).is_err());
        assert!(
            ordered_rows(
                a.entity_id(),
                &[peer],
                vec![(peer, project(&receiver).unwrap())]
            )
            .is_err()
        );
    }
}
