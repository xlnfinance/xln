use super::*;
use xln_rscore_engine::{
    AccountFrame, AccountStateSeed, CommittedFrame, ConsensusSnapshot, HankoBatchProcessedEvent,
};
use xln_rscore_entity_kernel::{
    EntityCanonicalCollection, EntityKernelError, JBatch, JBatchState, JBatchStatus,
    ResidentEntityResult, SentJBatch, decode_local_entity_tx,
};

fn canonical(value: &serde_json::Value) -> CanonicalValue {
    match value {
        serde_json::Value::Null => CanonicalValue::Null,
        serde_json::Value::Bool(v) => CanonicalValue::Bool(*v),
        serde_json::Value::String(v) => CanonicalValue::String(v.clone()),
        serde_json::Value::Number(v) => CanonicalValue::Number(
            CanonicalNumber::try_from_u64(v.as_u64().expect("unsigned")).expect("safe"),
        ),
        serde_json::Value::Array(v) => CanonicalValue::Array(v.iter().map(canonical).collect()),
        serde_json::Value::Object(v)
            if v.get("__xlnType").and_then(|v| v.as_str()) == Some("BigInt") =>
        {
            CanonicalValue::BigInt(integer(value))
        }
        serde_json::Value::Object(v) => {
            CanonicalValue::Object(v.iter().map(|(k, v)| (k.clone(), canonical(v))).collect())
        }
    }
}

fn integer(value: &serde_json::Value) -> BigInt {
    let digits = value["value"].as_str().expect("BigInt text");
    digits.parse().expect("BigInt")
}

fn big(value: u64) -> serde_json::Value {
    serde_json::json!({"__xlnType": "BigInt", "value": value.to_string()})
}

const SEED_TEXT: &str = "entity-settlement-semantic-fixture";

/// The TypeScript settlement case with real signatures, ready for its executor.
struct Ready {
    setup: serde_json::Value,
    workspace: serde_json::Value,
    owner: EntityId,
    peer: EntityId,
    /// An earlier peer that still owes its signature.
    silent: EntityId,
    /// A peer whose Account has a signed first frame, so collateral may enter it.
    funded: EntityId,
    /// The last nonce that the chain spent on the settlement's Account.
    spent_nonce: u64,
    /// The peer whose dispute the chain has shown.
    disputed: Option<EntityId>,
}

impl Ready {
    fn new() -> Self {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../fixtures/entity-settlement/settlement-v1.json"
        ))
        .expect("TypeScript settlement fixture");
        let mut cases = fixture["cases"].as_array().expect("cases").iter();
        let case = cases
            .find(|case| case["name"] == "settle_execute")
            .expect("settle_execute");
        let setup = case["setup"].clone();
        let id = |text: &str| EntityId::parse(text).expect("Entity id");
        Self {
            owner: id(setup["entityId"].as_str().expect("owner")),
            peer: id(setup["counterpartyEntityId"].as_str().expect("peer")),
            silent: id(&format!("0x{:064x}", 1)),
            funded: id(&format!("0x{:064x}", 2)),
            workspace: case["accountView"]["settlementWorkspace"].clone(),
            spent_nonce: 0,
            disputed: None,
            setup,
        }
    }

    fn watch_seed(&self) -> WatchSeed {
        WatchSeed::parse(self.setup["watchSeed"].as_str().expect("watch seed")).expect("watch seed")
    }

    fn account(&self, peer: &EntityId, workspace: Option<&serde_json::Value>) -> AccountReplica {
        let deltas = self.setup["offdeltas"].as_array().expect("deltas").iter();
        let deltas = deltas.map(|row| {
            let token = row["tokenId"].as_u64().expect("token") as u32;
            Delta::new(
                TokenId::new(token).expect("token"),
                integer(&row["collateral"]),
                0.into(),
                integer(&row["offdelta"]),
                0.into(),
                0.into(),
                0.into(),
                0.into(),
                0.into(),
                0.into(),
            )
            .expect("delta")
        });
        let state = AccountState::restore_full(AccountStateSeed {
            identity: AccountIdentity::new(
                domain(),
                peer.clone(),
                self.owner.clone(),
                self.watch_seed(),
            )
            .expect("identity"),
            dispute_config: AccountDisputeConfig::new(86400, 3600).expect("dispute config"),
            deltas: deltas.collect(),
            locks: vec![],
            j_nonce: if peer == &self.peer {
                self.spent_nonce
            } else {
                0
            },
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: vec![],
            swap_offers: vec![],
            lending_intents: vec![],
            pulls: vec![],
            settlement_workspace: workspace.map(canonical),
        })
        .expect("Account state");
        let mut replica = AccountReplica::new(self.owner.clone(), state).expect("replica");
        replica.set_clause_evaluator([0x77; 20]);
        if self.disputed.as_ref() == Some(peer) {
            let active = canonical(&serde_json::json!({
                "startedByLeft": false, "initialNonce": 1, "disputeTimeout": 9_999_999,
                "observedOnChain": true,
            }));
            let mut envelope = replica.envelope().clone();
            envelope
                .set_field("activeDispute".into(), active)
                .expect("dispute");
            replica.set_envelope(envelope);
        }
        replica
    }

    fn waiting_hash(&self) -> String {
        let CanonicalValue::Array(ops) = canonical(&self.workspace["ops"]) else {
            panic!("ops")
        };
        xln_rscore_engine::settlement_workspace_body_hash(
            &self.silent.to_string(),
            &self.owner.to_string(),
            1,
            &ops,
            false,
            false,
            None,
        )
        .expect("workspace hash")
    }

    /// The settlement's Account, one before it that waits for its peer, and one funded.
    fn accounts(&self) -> Vec<AccountSeed> {
        let mut waiting = self.workspace.clone();
        waiting["status"] = "awaiting_counterparty".into();
        waiting["workspaceHash"] = self.waiting_hash().into();
        let mut funded = self.account(&self.funded, None);
        let mut envelope = funded.envelope().clone();
        let quote = serde_json::json!({
            "quoteId": 1900, "feeTokenId": 1, "feeAmount": big(5), "accepted": true,
        });
        let empty = format!("0x{}", hex::encode(xln_rscore_protocol::EMPTY_RADIX_ROOT));
        let shadow = canonical(&serde_json::json!({"rebalance": {
            "policyRoot": empty, "submittedAtByTokenRoot": empty, "activeQuote": quote,
        }}));
        envelope.set_field("shadow".into(), shadow).expect("quote");
        funded.set_envelope(envelope);
        let root = funded.state().payment_profile_account_state_root();
        let frame = AccountFrame {
            height: 1,
            timestamp: 1,
            j_height: 0,
            txs: Vec::new(),
            prev_frame_hash: "genesis".into(),
            account_state_root: root.expect("state root"),
        };
        let mut signed = ConsensusSnapshot {
            current: Some(CommittedFrame {
                state_hash: frame.hash().expect("frame hash"),
                frame,
            }),
            counterparty_frame_hanko: Some(vec![1]),
            local_committed_frame_hanko: Some(vec![1]),
            ..AccountConsensus::new(funded.clone()).consensus_snapshot()
        };
        mark_peer_signed(&mut signed, &funded);
        [
            (
                &self.silent,
                self.account(&self.silent, Some(&waiting)),
                None,
            ),
            (&self.funded, funded, Some(signed)),
            (
                &self.peer,
                self.account(&self.peer, Some(&self.workspace)),
                None,
            ),
        ]
        .map(|(peer, replica, consensus)| AccountSeed {
            account_id: AccountId::from_bytes(*peer.as_bytes()),
            replica,
            consensus,
        })
        .into()
    }

    /// One Entity frame: `commands`, one outer command each, after the receipt that frees the
    /// batch. Both settlements have a continuation with `actions`.
    fn round(
        &self,
        actions: serde_json::Value,
        commands: Vec<Vec<serde_json::Value>>,
    ) -> Result<ResidentEntityResult, ResidentEntityError> {
        let signing =
            SigningIdentity::lazy_from_seed(SEED_TEXT, "local", 1, 1, BoardDelays::default())
                .expect("signer");
        let signer = signing.signer_id().to_string();
        let mut accounts = ResidentConsensusEngine::restore(
            EngineGeneration::from_bytes([1; 8]),
            1,
            0,
            derive_signer_key(SEED_TEXT, "local").expect("key"),
            signer.clone(),
            support::market(),
            self.accounts(),
        )
        .expect("Accounts");
        let mut state = EntityStateSlice::empty(self.owner.to_string(), 2000);
        state
            .known_accounts
            .extend([&self.silent, &self.funded, &self.peer].map(ToString::to_string));
        state.reserves.insert(1, 1_000_000.into());
        let signed = self.workspace["workspaceHash"].as_str().expect("hash");
        let continuations = [
            (&self.silent, self.waiting_hash()),
            (&self.peer, signed.to_ascii_lowercase()),
        ]
        .map(|(peer, hash)| {
            let value = serde_json::json!({
                "workspaceHash": hash, "actions": actions, "broadcast": false,
            });
            (peer.to_string(), canonical(&value))
        });
        state.settlement_continuations =
            Some(EntityCanonicalCollection::from_entries(continuations).expect("continuations"));
        state.j_batch_state = Some(JBatchState {
            sent_batch: Some(SentJBatch {
                batch: JBatch::default(),
                batch_hash: [0x44; 32],
                encoded_batch: vec![],
                entity_nonce: 1,
                first_submitted_at: 1,
                last_submitted_at: 1,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: JBatchStatus::Sent,
            ..Default::default()
        });
        let receipt = JurisdictionEvent::HankoBatchProcessed(HankoBatchProcessedEvent {
            metadata: JEventMetadata {
                block_number: Some(1),
                block_hash: Some([0x11; 32]),
                transaction_hash: Some([0x55; 32]),
                log_index: Some(0),
                event_index: None,
            },
            entity_id: self.owner.clone(),
            batch_hash: [0x44; 32],
            nonce: 1,
        });
        let operations = commands.into_iter().map(|txs| {
            let txs = txs.into_iter().map(|tx| {
                let kind = tx["type"].as_str().expect("kind");
                let kind = EntityTxKind::parse(kind).expect("known kind");
                let tx = CanonicalEntityTx::from_frame_projection(kind, canonical(&tx["data"]))
                    .expect("projection");
                AdmittedLocalEntityTx {
                    signer_id: signer.clone(),
                    board_epoch: 0,
                    tx: decode_local_entity_tx(&tx)
                        .expect("decoded")
                        .expect("local tx"),
                }
            });
            ResidentEntityOperation::Local(txs.collect())
        });
        let expected_accounts_root = accounts.accounts_root();
        apply_resident_entity_round(
            &mut accounts,
            state,
            ResidentEntityRequest {
                inbound: EntityInboundRequest {
                    owner_entity_id: *self.owner.as_bytes(),
                    owning_entity_is_hub: false,
                    expected_accounts_root,
                    clock: ReceiverClock {
                        entity_timestamp: 2000,
                        finalized_j_height: 0,
                    },
                    rows: vec![],
                    post_accounts: false,
                },
                local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
                entity_height: 1,
                outbound_timestamp: 2000,
                outbound_j_height: 1,
                checkpoint_due: false,
                post_accounts: false,
                runtime_seed: Some(SEED_TEXT.into()),
                scheduled_wake: None,
                propose_accounts_now: vec![],
                expected_proposer_signer_id: signer.clone(),
                finalized_j_events: Some(ResidentJEventProjection {
                    scanned_through: 1,
                    runtime_seed: SEED_TEXT.into(),
                    proposer_signer_id: signer.clone(),
                    proposer_signature: "0x".into(),
                    claim: xln_rscore_entity_kernel::JPrefixRangeClaim {
                        jurisdiction_ref: "fixture".into(),
                        base_height: 0,
                        scanned_through_height: 1,
                        tip_block_hash: format!("0x{}", "11".repeat(32)),
                        event_history_root: format!("0x{}", "22".repeat(32)),
                        range_hash: format!("0x{}", "33".repeat(32)),
                        blocks: vec![],
                    },
                    batches: vec![FinalizedJEventBatch {
                        j_height: 1,
                        j_block_hash: [0x11; 32],
                        events: vec![receipt],
                        reserve_updates: vec![],
                        account_claims: vec![],
                        dispute_finalization_evidence: vec![],
                    }],
                }),
                entity_authority: Some(single_signer_authority(&signer)),
                local_account_genesis_policy: Some(EntityAccountGenesisPolicy {
                    expected_domain: domain(),
                    shadow_policy_root: xln_rscore_protocol::EMPTY_RADIX_ROOT,
                    shadow_policy_rows: Vec::new(),
                    clause_evaluator: [0x77; 20],
                    public_pinned: false,
                    min_own_response_seconds: 1,
                }),
                cross_j_opening_sibling_views: vec![],
                operations: operations.collect(),
            },
            &DeterministicContext::hlt_default(),
        )
    }

    /// Whether the ready continuation ran. One that waits is kept whole and leaves no trace.
    fn executes(&self, actions: serde_json::Value, commands: Vec<Vec<serde_json::Value>>) -> bool {
        let deposits = actions.as_array().expect("actions").len();
        let result = self.round(actions, commands).expect("one Entity frame");
        let left = result.state.settlement_continuations.as_ref();
        let left = left.expect("the silent peer keeps its own");
        assert!(left.get(&self.silent.to_string()).is_some());
        let ran = left.get(&self.peer.to_string()).is_none();
        let batch = &result.state.j_batch_state.as_ref().expect("batch").batch;
        assert_eq!(batch.settlements.len(), usize::from(ran));
        let expected = if ran { deposits } else { 0 };
        assert_eq!(batch.reserve_to_collateral.len(), expected);
        ran
    }
}

fn deposit(counterparty: &EntityId) -> serde_json::Value {
    serde_json::json!({"type": "r2c", "counterpartyId": counterparty.to_string(), "tokenId": 1, "amount": big(1)})
}

fn command(kind: &str, data: serde_json::Value) -> serde_json::Value {
    serde_json::json!({"type": kind, "data": data})
}

/// A later step of the frame reads what the earlier commands did to its Account.
#[test]
fn a_receipt_runs_the_ready_continuation_unless_one_of_its_steps_cannot_run() {
    let ready = Ready::new();
    let nothing = serde_json::json!([]);
    assert!(ready.executes(nothing, vec![]));
    let funding = serde_json::json!([deposit(&ready.funded)]);
    assert!(ready.executes(funding.clone(), vec![]));
    // Nobody opened this Account.
    let unopened = EntityId::parse(&format!("0x{}", "ee".repeat(32))).expect("stranger");
    assert!(!ready.executes(serde_json::json!([deposit(&unopened)]), vec![]));
    // Its dispute began in this very frame.
    let prepare = command(
        "prepareDispute",
        serde_json::json!({"counterpartyEntityId": ready.funded.to_string()}),
    );
    assert!(!ready.executes(funding, vec![vec![prepare]]));
}

/// A broadcast takes out what the chain refuses and sends the rest, so an intent with such a part
/// waits whole. Parity: "a continuation that the chain would refuse in part waits whole" (TS).
#[test]
fn a_continuation_that_the_chain_refuses_in_part_waits_whole() {
    let nothing = || serde_json::json!([]);
    let mut spent = Ready::new();
    spent.spent_nonce = 1;
    assert!(!spent.executes(nothing(), vec![]));

    let mut frozen = Ready::new();
    frozen.disputed = Some(frozen.peer.clone());
    assert!(!frozen.executes(nothing(), vec![]));

    let mut other = Ready::new();
    other.disputed = Some(other.funded.clone());
    let inward = serde_json::json!([deposit(&other.funded)]);
    assert!(!other.executes(inward, vec![]));
    let mut remote = deposit(&other.owner);
    remote["receivingEntityId"] = other.funded.to_string().into();
    assert!(!other.executes(serde_json::json!([remote]), vec![]));
    // The dispute of an Account that the intent does not touch holds nothing back.
    assert!(other.executes(nothing(), vec![]));
}

/// Parity: "a second approval of the same workspace is answered and defers nothing" (TS).
#[test]
fn a_second_approval_of_the_same_workspace_defers_nothing() {
    let ready = Ready::new();
    let approve = command(
        "settle_approve",
        serde_json::json!({
            "counterpartyEntityId": ready.peer.to_string(),
            "workspaceHash": ready.workspace["workspaceHash"],
        }),
    );
    let result = ready
        .round(serde_json::json!([]), vec![vec![approve]])
        .expect("answered");
    let events = format!("{:?}", result.entity_frame_events);
    assert!(events.contains("already signed"), "{events}");
    let deferred = result.state.deferred_account_proposals.as_ref();
    assert!(deferred.is_none_or(|deferred| deferred.get(&ready.peer.to_string()).is_none()));
}

/// A restored Account holds every field that its phase pins, as in TypeScript.
#[test]
fn a_stored_workspace_without_its_pinned_evidence_is_refused() {
    let ready = Ready::new();
    let [left, right] = [&ready.peer, &ready.owner].map(ToString::to_string);
    let verify = |workspace: &serde_json::Value| {
        xln_rscore_engine::verify_stored_settlement_workspace(&left, &right, &canonical(workspace))
    };
    verify(&ready.workspace).expect("signed workspace");
    for name in [
        "compiledDiffs",
        "compiledForgiveDebts",
        "leftHanko",
        "nonceAtSign",
        "postSettlementDisputeProof",
        "settlementHash",
    ] {
        let mut damaged = ready.workspace.clone();
        damaged
            .as_object_mut()
            .expect("workspace")
            .remove(name)
            .unwrap_or_else(|| panic!("{name} is written"));
        assert!(verify(&damaged).is_err(), "{name}");
    }
    for status in ["ready_to_submit", "submitted"] {
        let mut signed = ready.workspace.clone();
        signed["status"] = status.into();
        verify(&signed).expect(status);
    }
    // No settlement Hanko waits: the executor sends none, and the peer's makes the workspace ready.
    let mut waiting = ready.workspace.clone();
    waiting["status"] = "awaiting_counterparty".into();
    let fields = waiting.as_object_mut().expect("workspace");
    let hanko = fields.remove("leftHanko").expect("peer Hanko");
    verify(&waiting).expect("both proofs, no settlement Hanko");
    for proofs in [2, 1] {
        for side in ["leftHanko", "rightHanko"] {
            let mut damaged = waiting.clone();
            damaged[side] = hanko.clone();
            assert!(verify(&damaged).is_err(), "{proofs} proofs, {side}");
        }
        let proof = waiting["postSettlementDisputeProof"].as_object_mut();
        proof.expect("proof").remove("leftHanko");
    }
}

/// Parity: `refuses a stored Hanko that does not decode, wherever the workspace holds one`
/// (settlement-workspace-views.test.ts).
#[test]
fn a_stored_hanko_that_does_not_decode_is_damage() {
    let ready = Ready::new();
    let [left, right] = [&ready.peer, &ready.owner].map(ToString::to_string);
    let verify = |workspace: &serde_json::Value| {
        xln_rscore_engine::verify_stored_settlement_workspace(&left, &right, &canonical(workspace))
    };
    let envelope = ready.workspace["leftHanko"].as_str().expect("Hanko text");
    let mut submitted = ready.workspace.clone();
    submitted["status"] = "submitted".into();
    let mut waiting = ready.workspace.clone();
    waiting["status"] = "awaiting_counterparty".into();
    waiting
        .as_object_mut()
        .expect("workspace")
        .remove("leftHanko");
    let damage = [
        serde_json::json!(""),
        serde_json::json!("0x"),
        serde_json::json!("0x1"),
        serde_json::json!("0xzz"),
        serde_json::json!("0x11"),
        serde_json::json!(envelope.replacen("0x", "0X", 1)),
        serde_json::json!(format!("{envelope}00")),
        serde_json::Value::Null,
        serde_json::json!(7),
        serde_json::json!({}),
    ];
    for workspace in [ready.workspace.clone(), submitted, waiting] {
        verify(&workspace).expect("undamaged workspace");
        for hanko in &damage {
            for side in ["leftHanko", "rightHanko"] {
                let mut outer = workspace.clone();
                outer[side] = hanko.clone();
                let mut inner = workspace.clone();
                inner["postSettlementDisputeProof"][side] = hanko.clone();
                for damaged in [outer, inner] {
                    let error = verify(&damaged).expect_err("damage went unnoticed");
                    assert!(error.contains("HANKO_"), "{side} {hanko}: {error}");
                }
            }
        }
    }
}

/// Two deposits of one frame name the same fee quote: the first spends it.
#[test]
fn a_fee_quote_pays_for_one_deposit() {
    let ready = Ready::new();
    let deposit = command(
        "r2c",
        serde_json::json!({
            "counterpartyId": ready.funded.to_string(), "tokenId": 1, "amount": big(100),
            "rebalanceQuoteId": 1900, "rebalanceFeeTokenId": 1, "rebalanceFeeAmount": big(5),
        }),
    );
    for commands in [
        vec![vec![deposit.clone(), deposit.clone()]],
        vec![vec![deposit.clone()], vec![deposit.clone()]],
    ] {
        let result = ready
            .round(serde_json::json!([]), commands)
            .expect("answered");
        let batch = &result.state.j_batch_state.as_ref().expect("batch").batch;
        assert_eq!(batch.reserve_to_collateral.len(), 1);
        let pairs = &batch.reserve_to_collateral[0].pairs;
        assert_eq!(
            pairs
                .iter()
                .map(|pair| pair.amount.as_u64())
                .collect::<Vec<_>>(),
            [100]
        );
        let events = format!("{:?}", result.entity_frame_events);
        assert!(events.contains("no active quote"), "{events}");
    }
}

#[test]
fn a_stored_workspace_hash_is_one_hash_in_any_letter_case() {
    let mut ready = Ready::new();
    let hash = ready.workspace["workspaceHash"].as_str().expect("hash");
    ready.workspace["workspaceHash"] = format!("0x{}", hash[2..].to_ascii_uppercase()).into();
    assert!(ready.executes(serde_json::json!([]), vec![]));
}

/// Parity: settlement-execute-atomicity.test.ts, a genuine Hanko of the peer over another hash.
#[test]
fn a_peer_hanko_that_no_longer_verifies_keeps_the_intent_and_moves_nothing() {
    let mut ready = Ready::new();
    let other = ready.workspace["postSettlementDisputeProof"]["leftHanko"].clone();
    ready.workspace["leftHanko"] = other;
    assert!(!ready.executes(serde_json::json!([deposit(&ready.funded)]), vec![]));
}

/// Only this Runtime writes the signed workspace, so evidence that contradicts it is damage.
#[test]
fn damaged_signed_evidence_stops_the_runtime() {
    let wrong = serde_json::json!(format!("0x{}", "ab".repeat(32)));
    let not_hex = serde_json::json!("0xzz");
    let not_hanko = serde_json::json!("0x11");
    for (name, value) in [
        ("/settlementHash", &wrong),
        ("/nonceAtSign", &serde_json::json!(7)),
        ("/postSettlementDisputeProof/proofBodyHash", &wrong),
        ("/postSettlementDisputeProof/disputeHash", &wrong),
        ("/postSettlementDisputeProof/leftHanko", &not_hex),
        ("/postSettlementDisputeProof/rightHanko", &not_hex),
        ("/leftHanko", &not_hex),
        ("/leftHanko", &serde_json::json!("")),
        ("/leftHanko", &not_hanko),
        ("/postSettlementDisputeProof/leftHanko", &not_hanko),
        ("/rightHanko", &not_hanko),
    ] {
        let mut ready = Ready::new();
        let (parent, field) = name.rsplit_once('/').expect("path");
        ready.workspace.pointer_mut(parent).expect("evidence")[field] = value.clone();
        let failure = ready.round(serde_json::json!([]), vec![]).err();
        let failure = failure.unwrap_or_else(|| panic!("{name} went unnoticed"));
        assert!(
            matches!(
                failure,
                ResidentEntityError::Entity(EntityKernelError::InvalidLocalEntityTx { .. })
                    // The Account view reads the peer's proof before the settlement does.
                    | ResidentEntityError::Account(xln_rscore_batch::BatchError::FinancialView(_))
            ),
            "{name}: {failure:?}"
        );
    }
}

/// `[openAccount(P), X(P)]` in one command and in two commands of one frame: X reads the new
/// Account, as in TypeScript, instead of finding no view of an Account that the Entity knows.
#[test]
fn an_account_opened_in_this_frame_answers_the_next_command() {
    let ready = Ready::new();
    let opened = EntityId::parse(&format!("0x{}", "ee".repeat(32))).expect("new peer");
    let open = command(
        "openAccount",
        serde_json::json!({
            "targetEntityId": opened.to_string(),
            "disputeConfig": {"leftResponseSeconds": 86400, "rightResponseSeconds": 3600},
            "accountDomain": {"chainId": 31337, "depositoryAddress": format!("0x{}", "88".repeat(20))},
            "watchSeed": format!("0x{}", "99".repeat(32)),
        }),
    );
    let word = |byte: &str| format!("0x{}", byte.repeat(32));
    let peer = || opened.to_string();
    let ops = serde_json::json!([{"type": "r2c", "tokenId": 1, "amount": big(1)}]);
    // The answers of the TypeScript handlers.
    let followers = [
        (
            command(
                "resolveHtlcLock",
                serde_json::json!({
                    "counterpartyEntityId": peer(), "lockId": word("aa"), "secret": word("bb"),
                }),
            ),
            Err("HTLC_RESOLVE_LOCK_MISSING"),
        ),
        (
            command(
                "settle_execute",
                serde_json::json!({"counterpartyEntityId": peer()}),
            ),
            Ok("settle_execute skipped: no workspace"),
        ),
        (
            command(
                "settle_approve",
                serde_json::json!({
                    "counterpartyEntityId": peer(), "workspaceHash": word("aa"),
                }),
            ),
            Err("SETTLEMENT_WORKSPACE_MISSING"),
        ),
        (
            command(
                "r2c",
                serde_json::json!({
                    "counterpartyId": peer(), "tokenId": 1, "amount": big(1),
                }),
            ),
            Err("wait for counterparty"),
        ),
        (
            command(
                "settle_propose",
                serde_json::json!({
                    "counterpartyEntityId": peer(), "ops": ops, "executorIsLeft": true,
                    "continuation": {"actions": [deposit(&opened)], "broadcast": false},
                }),
            ),
            Ok("Settlement proposal queued"),
        ),
    ];
    for (next, answer) in followers {
        let kind = next["type"].clone();
        let rounds = [
            vec![vec![open.clone(), next.clone()]],
            vec![vec![open.clone()], vec![next.clone()]],
        ]
        .map(|commands| ready.round(serde_json::json!([]), commands));
        match (rounds, answer) {
            ([Ok(together), Ok(apart)], Ok(message)) => {
                assert_eq!(together.state, apart.state, "{kind}");
                assert_eq!(together.commitments, apart.commitments, "{kind}");
                assert!(together.state.known_accounts.contains(&opened.to_string()));
                let events = format!("{:?}", together.entity_frame_events);
                assert!(events.contains(message), "{kind}: {events}");
                let intents = together.state.settlement_continuations.as_ref();
                let kept = intents.is_some_and(|kept| kept.get(&opened.to_string()).is_some());
                assert_eq!(kept, kind == "settle_propose");
            }
            (rounds, Err(reason)) => {
                for round in rounds {
                    let Err(ResidentEntityError::LocalCommandRejected { detail, .. }) = round
                    else {
                        panic!("{kind}: {:?}", round.err());
                    };
                    assert!(detail.contains(reason), "{kind}: {detail}");
                }
            }
            (rounds, answer) => {
                panic!("{kind} {answer:?}: {:?}", rounds.map(Result::err));
            }
        }
    }
}

/// The state of the settlement decides first. A wrong hash in the request matters only while the
/// workspace can still be signed, and a damaged stored one is never blamed on the request.
/// The person learns which withdrawal ended.
#[test]
fn the_stored_workspace_answers_before_the_request_is_read() {
    let mut ready = Ready::new();
    ready.workspace["status"] = "submitted".into();
    let peer = ready.peer.to_string();
    let request = |kind: &str, field: &str, value: serde_json::Value| {
        command(
            kind,
            serde_json::json!({"counterpartyEntityId": peer, field: value}),
        )
    };
    let requests = [
        request("settle_approve", "workspaceHash", "0x12".into()),
        request("settle_propose", "ops", serde_json::json!([])),
    ];
    // The stored intent of the submitted settlement ends in the same frame.
    let refusals = [
        vec!["already_submitted"],
        vec!["workspace_exists", "already_submitted"],
    ];
    for (request, expected) in requests.iter().zip(refusals) {
        let result = ready
            .round(serde_json::json!([]), vec![vec![request.clone()]])
            .expect("skipped");
        let events = format!("{:?}", result.entity_frame_events);
        assert!(events.contains("skipped"), "{events}");
        let refused = result.outputs.iter().filter_map(|output| match output {
            EntityKernelOutput::SettlementRefused {
                entity_id,
                counterparty_id,
                reason,
            } => {
                assert_eq!(
                    (entity_id, counterparty_id),
                    (&ready.owner.to_string(), &peer)
                );
                Some(reason.as_str())
            }
            _ => None,
        });
        assert_eq!(refused.collect::<Vec<_>>(), expected);
    }
    ready.workspace["workspaceHash"] = format!("0x{}", "ab".repeat(32)).into();
    for request in requests {
        let failure = ready
            .round(serde_json::json!([]), vec![vec![request]])
            .err();
        let failure = failure.expect("damaged workspace");
        assert!(
            matches!(failure, ResidentEntityError::Entity(_)),
            "{failure:?}"
        );
    }
}
