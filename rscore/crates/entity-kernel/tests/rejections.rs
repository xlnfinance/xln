mod support;

use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use support::{MAKER, commit, token};
use xln_rscore_batch::{
    AccountId, AccountInput, AccountInputKind, AccountInputRow, AccountSeed, EngineGeneration,
    EntityInboundRequest, ResidentConsensusEngine,
};
use xln_rscore_engine::{
    AccountDisputeConfig, AccountDomain, AccountIdentity, AccountInputEnvelope, AccountReplica,
    AccountState, AccountTx, BoardDelays, DeliveryMode, Delta, DepositoryAddress, EntityId,
    IncomingAck, RebalanceRefundReason, ReceiverClock, SigningIdentity, TokenId, WatchSeed,
    derive_signer_key,
};
use xln_rscore_entity_kernel::{
    AdmittedLocalEntityTx, ConsensusMode, DeterministicContext, DirectPaymentEntityTx,
    EntityConsensusConfig, EntityFrameAuthority, EntityFrameEvent, EntityKernelError,
    EntityKernelOutput, EntityLeaderState, EntityStateSlice, LocalEntityControlTx,
    LocalEntityFinancialTx, LocalEntityTx, ProfileUpdate, ResidentEntityError,
    ResidentEntityOperation, ResidentEntityRequest, ResidentEntityResult, apply_entity_kernel,
    apply_resident_entity_round,
};

const SEED: &str = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
const TIMESTAMP: u64 = 1_700_000_000_000;
const HUB_SIGNER: &str = "reject-hub";

#[test]
fn state_only_transactions_are_inert_but_cross_j_fails_loudly() {
    let mut state = EntityStateSlice::empty(support::HUB, 1);
    state.known_accounts = BTreeSet::from([MAKER.to_string()]).into();
    let unknown = commit(
        MAKER,
        0x61,
        1,
        AccountTx::AddDelta { token_id: token(1) },
        Vec::new(),
    );
    let applied = apply_entity_kernel(
        state.clone(),
        &[unknown],
        &DeterministicContext::hlt_default(),
        &Default::default(),
    )
    .expect("Account-only genesis transaction has no Entity effect");
    assert_eq!(applied.state, state);
    assert!(applied.outputs.is_empty());
    assert!(applied.proposal_work.is_empty());

    for tx in [
        AccountTx::RequestCollateral {
            token_id: token(1),
            amount: BigInt::from(100),
            fee_token_id: Some(token(1)),
            fee_amount: BigInt::from(1),
            policy_version: 1,
        },
        AccountTx::RebalanceRefund {
            request_id: "refund-1".into(),
            request_token_id: token(1),
            amount: BigInt::from(100),
            reason: RebalanceRefundReason::Timeout,
        },
    ] {
        let account_only = commit(MAKER, 0x63, 2, tx, Vec::new());
        let applied = apply_entity_kernel(
            state.clone(),
            &[account_only],
            &DeterministicContext::hlt_default(),
            &Default::default(),
        )
        .expect("committed Account-only transition must not invent an Entity effect");
        assert_eq!(applied.state, state);
        assert!(applied.outputs.is_empty());
        assert!(applied.proposal_work.is_empty());
    }
}

// ---------------------------------------------------------------------------
// Owner canon (AGENTS.md REJECT POLICY): a sender-caused failure is a typed
// reject decided inside the transition without reading env; the Runtime loop
// applies fail-fast/drop once, outside the state machine; granularity is per
// transaction (one evicted frame tx, the rest of the queue certified).
// ---------------------------------------------------------------------------

fn identity(label: &str) -> SigningIdentity {
    SigningIdentity::lazy_from_seed(SEED, label, 1, 1, BoardDelays::default())
        .expect("signing identity")
}

fn entity(identity: &SigningIdentity) -> EntityId {
    EntityId::parse(&format!("0x{}", hex::encode(identity.entity_id()))).expect("entity")
}

fn domain() -> AccountDomain {
    AccountDomain::new(
        31_337,
        DepositoryAddress::parse("0x8888888888888888888888888888888888888888").expect("depository"),
    )
    .expect("domain")
}

fn hub_authority() -> EntityFrameAuthority {
    EntityFrameAuthority {
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold: 1,
            validators: vec![HUB_SIGNER.to_string()],
            shares: BTreeMap::from([(HUB_SIGNER.to_string(), 1)]),
            jurisdiction: None,
        },
        leader_state: EntityLeaderState {
            active_validator_id: HUB_SIGNER.to_string(),
            view: 0,
            changed_at_height: 0,
        },
    }
}

fn engine(seeds: Vec<AccountSeed>) -> ResidentConsensusEngine {
    ResidentConsensusEngine::restore(
        EngineGeneration::from_bytes([0x71; 8]),
        2,
        0,
        derive_signer_key(SEED, HUB_SIGNER).expect("hub key"),
        HUB_SIGNER.to_string(),
        support::market(),
        seeds,
    )
    .expect("resident accounts")
}

fn account_state(first: &EntityId, second: &EntityId) -> AccountState {
    let (left, right) = if first < second {
        (first.clone(), second.clone())
    } else {
        (second.clone(), first.clone())
    };
    let capacity = BigInt::from(10_u8).pow(30);
    let deltas = [1, 2]
        .into_iter()
        .map(|token_id| {
            Delta::new(
                TokenId::new(token_id).expect("token"),
                capacity.clone(),
                BigInt::from(0),
                BigInt::from(0),
                capacity.clone(),
                capacity.clone(),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
            )
            .expect("delta")
        })
        .collect();
    AccountState::new(
        AccountIdentity::new(
            domain(),
            left,
            right,
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
        )
        .expect("account identity"),
        AccountDisputeConfig::new(10, 10).expect("dispute config"),
        deltas,
    )
    .expect("account state")
}

/// One resident Entity round over a fresh engine, exactly as the Runtime loop
/// drives one attempt: the Entity state is passed by value, so a rejected
/// attempt leaves nothing behind for the retry.
fn run_round(
    accounts: &mut ResidentConsensusEngine,
    hub: &EntityId,
    state: EntityStateSlice,
    rows: Vec<AccountInputRow>,
    operations: Vec<ResidentEntityOperation>,
) -> Result<ResidentEntityResult, ResidentEntityError> {
    let expected_accounts_root = accounts.accounts_root();
    let has_rows = !rows.is_empty();
    let mut operations = operations;
    if has_rows {
        operations.insert(
            0,
            ResidentEntityOperation::AccountRange {
                start: 0,
                len: rows.len(),
            },
        );
    }
    apply_resident_entity_round(
        accounts,
        state,
        ResidentEntityRequest {
            inbound: EntityInboundRequest {
                owner_entity_id: *hub.as_bytes(),
                owning_entity_is_hub: false,
                expected_accounts_root,
                clock: ReceiverClock {
                    entity_timestamp: TIMESTAMP,
                    finalized_j_height: 100,
                },
                rows,
                post_accounts: false,
            },
            local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
            entity_height: 1,
            outbound_timestamp: TIMESTAMP,
            outbound_j_height: 100,
            checkpoint_due: false,
            post_accounts: false,
            runtime_seed: None,
            scheduled_wake: None,
            propose_accounts_now: Vec::new(),
            expected_proposer_signer_id: HUB_SIGNER.to_string(),
            finalized_j_events: None,
            entity_authority: Some(hub_authority()),
            local_account_genesis_policy: None,
            cross_j_opening_sibling_views: Vec::new(),
            operations,
        },
        &DeterministicContext::hlt_default(),
    )
}

fn local(tx: LocalEntityTx) -> ResidentEntityOperation {
    ResidentEntityOperation::Local(vec![AdmittedLocalEntityTx {
        signer_id: HUB_SIGNER.to_string(),
        board_epoch: 1,
        tx,
    }])
}

fn chat(message: &str) -> LocalEntityTx {
    LocalEntityTx::Control(LocalEntityControlTx::ChatMessage {
        message: message.to_string(),
    })
}

/// A well-formed wire tx whose route is empty: TS `directPaymentInvariant`
/// (`rejectFailure`) territory, i.e. a user error, never a kernel fault.
fn malformed_direct_payment() -> LocalEntityTx {
    LocalEntityTx::Financial(LocalEntityFinancialTx::DirectPayment(
        DirectPaymentEntityTx {
            target_entity_id: MAKER.to_string(),
            token_id: token(1),
            amount: BigInt::from(1),
            sender_amount: None,
            route: Vec::new(),
            description: None,
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        },
    ))
}

fn status_messages(result: &ResidentEntityResult) -> Vec<String> {
    result
        .entity_frame_events
        .iter()
        .filter_map(|event| match event {
            EntityFrameEvent::Status { message } => Some(message.clone()),
            _ => None,
        })
        .collect()
}

fn ack_row(hub: &EntityId, peer: &EntityId) -> AccountInputRow {
    AccountInputRow {
        operation_index: 0,
        account_id: AccountId::from_bytes(*peer.as_bytes()),
        genesis_policy: None,
        certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
        local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
        input: AccountInput {
            envelope: AccountInputEnvelope {
                from_entity_id: *peer.as_bytes(),
                to_entity_id: *hub.as_bytes(),
                domain: domain(),
                dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
                watch_seed: Some(
                    WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
                ),
            },
            // No frame is pending on this Account: the ACK matches nothing.
            kind: AccountInputKind::Ack(IncomingAck {
                height: 1,
                frame_hash: [0x42; 32],
                frame_hanko: None,
                dispute: None,
            }),
        },
    }
}

fn account_state_with_out_capacity(
    first: &EntityId,
    second: &EntityId,
    out_capacity: u64,
) -> AccountState {
    let (left, right) = if first < second {
        (first.clone(), second.clone())
    } else {
        (second.clone(), first.clone())
    };
    let limit = BigInt::from(out_capacity);
    let deltas = [1, 2]
        .into_iter()
        .map(|token_id| {
            Delta::new(
                TokenId::new(token_id).expect("token"),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
                limit.clone(),
                limit.clone(),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
                BigInt::from(0),
            )
            .expect("delta")
        })
        .collect();
    AccountState::new(
        AccountIdentity::new(
            domain(),
            left,
            right,
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
        )
        .expect("account identity"),
        AccountDisputeConfig::new(10, 10).expect("dispute config"),
        deltas,
    )
    .expect("account state")
}

fn direct_payment(hub: &EntityId, peer: &EntityId, amount: u64) -> AdmittedLocalEntityTx {
    AdmittedLocalEntityTx {
        signer_id: HUB_SIGNER.to_string(),
        board_epoch: 1,
        tx: LocalEntityTx::Financial(LocalEntityFinancialTx::DirectPayment(
            DirectPaymentEntityTx {
                target_entity_id: peer.to_string(),
                token_id: token(1),
                amount: BigInt::from(amount),
                sender_amount: None,
                route: vec![hub.to_string(), peer.to_string()],
                description: None,
                delivery_mode: DeliveryMode::Direct,
                trusted_gateway_entity_id: None,
            },
        )),
    }
}

/// One multi-leg `ResidentEntityOperation::Local` mirrors TS
/// `applyAtomicCommandTxs` (`txs.length > 1` -> `atomicCommand = true`):
/// capacity shortfall on the second leg rejects the whole command with no
/// committed Account mutation, while a standalone 1-leg `directPayment`
/// preserves `PaymentFailed`.
#[test]
fn multi_leg_direct_payment_rejects_atomically_while_single_leg_emits_payment_failed() {
    let hub = entity(&identity(HUB_SIGNER));
    let peer = entity(&identity("reject-atomic-capacity-peer"));
    let seed = || AccountSeed {
        account_id: AccountId::from_bytes(*peer.as_bytes()),
        replica: AccountReplica::new(
            hub.clone(),
            account_state_with_out_capacity(&hub, &peer, 100),
        )
        .expect("replica"),
        consensus: None,
    };
    let mut state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);
    state.known_accounts.insert(peer.to_string());

    // 2-leg command (70 + 70) against out_capacity = 100 rejects atomically.
    let mut accounts = engine(vec![seed()]);
    let root_before = accounts.accounts_root();
    let multi = run_round(
        &mut accounts,
        &hub,
        state.clone(),
        Vec::new(),
        vec![ResidentEntityOperation::Local(vec![
            direct_payment(&hub, &peer, 70),
            direct_payment(&hub, &peer, 70),
        ])],
    );
    assert!(
        matches!(
            &multi,
            Err(ResidentEntityError::LocalCommandRejected {
                operation_index: 0,
                kind: "directPayment",
                detail,
            }) if detail.contains("OUTBOUND_CAPACITY_INSUFFICIENT")
        ),
        "expected atomic OUTBOUND_CAPACITY_INSUFFICIENT reject, got {:?}",
        multi.err()
    );
    assert_eq!(accounts.accounts_root(), root_before);

    // 1-leg command (110) against out_capacity = 100 emits PaymentFailed.
    let mut accounts = engine(vec![seed()]);
    let root_before = accounts.accounts_root();
    let single = run_round(
        &mut accounts,
        &hub,
        state,
        Vec::new(),
        vec![ResidentEntityOperation::Local(vec![direct_payment(
            &hub, &peer, 110,
        )])],
    )
    .expect("standalone 1-leg directPayment over capacity must emit PaymentFailed");
    assert!(single.outputs.contains(&EntityKernelOutput::PaymentFailed {
        entity_id: hub.to_string(),
        target_entity_id: peer.to_string(),
        token_id: 1,
        amount: BigInt::from(110),
        reason: "insufficient_capacity".into(),
    }));
    assert!(single.outbound.admissions.is_empty());
    assert!(single.outbound.proposals.is_empty());
    assert_eq!(single.outbound.accounts_root, root_before);
    assert_eq!(accounts.accounts_root(), root_before);
}

/// Signer queue [valid, malformed, valid]: the kernel returns the typed reject
/// for exactly the malformed frame tx (`operation_index` 1) and the Runtime
/// loop (`apply.rs` `LocalCommandRejected` arm) evicts only that tx and
/// retries, so the certified round carries tx0 and tx2. No lane is dropped.
#[test]
fn reject_evicts_exactly_malformed_tx() {
    let hub = entity(&identity(HUB_SIGNER));
    let state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);
    let queue = || {
        vec![
            local(chat("tx0")),
            local(malformed_direct_payment()),
            local(chat("tx2")),
        ]
    };

    let mut accounts = engine(Vec::new());
    let attempt = run_round(&mut accounts, &hub, state.clone(), Vec::new(), queue());
    let Err(ResidentEntityError::LocalCommandRejected {
        operation_index,
        kind,
        detail,
    }) = attempt
    else {
        panic!("malformed user tx must be a typed per-tx reject");
    };
    assert_eq!(
        (operation_index, kind, detail.as_str()),
        (1, "directPayment", "ROUTE")
    );

    // Runtime-loop eviction: drop exactly the rejected operation, retry.
    let mut retry = queue();
    retry.remove(operation_index);
    let certified = run_round(&mut accounts, &hub, state, Vec::new(), retry)
        .expect("the rest of the signer queue certifies");
    assert_eq!(status_messages(&certified), vec!["tx0", "tx2"]);
}

/// The reject disposition is decided by the transition, never by process env:
/// `NODE_ENV=production` and an unset env produce byte-identical outcomes
/// (same typed reject, same certified state and events after eviction, same
/// recorded inbound reject) and neither halts the round.
#[test]
fn reject_disposition_env_independent() {
    let hub_identity = identity(HUB_SIGNER);
    let hub = entity(&hub_identity);
    let peer = entity(&identity("reject-env-peer"));
    let state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);
    let queue = || {
        vec![
            local(chat("tx0")),
            local(malformed_direct_payment()),
            local(chat("tx2")),
        ]
    };
    let seed = || AccountSeed {
        account_id: AccountId::from_bytes(*peer.as_bytes()),
        replica: AccountReplica::new(hub.clone(), account_state(&hub, &peer)).expect("replica"),
        consensus: None,
    };
    let mut known = state.clone();
    known.known_accounts.insert(peer.to_string());

    let observe = || {
        let mut accounts = engine(Vec::new());
        let attempt = run_round(&mut accounts, &hub, state.clone(), Vec::new(), queue());
        let rejected = match attempt {
            Err(ResidentEntityError::LocalCommandRejected {
                operation_index,
                kind,
                detail,
            }) => (operation_index, kind, detail),
            other => panic!("expected a typed reject, got {:?}", other.err()),
        };
        let mut retry = queue();
        retry.remove(rejected.0);
        let certified = run_round(&mut accounts, &hub, state.clone(), Vec::new(), retry)
            .expect("retry certifies");
        let mut inbound_engine = engine(vec![seed()]);
        let root_before = inbound_engine.accounts_root();
        let inbound = run_round(
            &mut inbound_engine,
            &hub,
            known.clone(),
            vec![ack_row(&hub, &peer)],
            Vec::new(),
        )
        .err()
        .map(|error| error.to_string());
        assert_eq!(inbound_engine.accounts_root(), root_before);
        let statuses = status_messages(&certified);
        (
            rejected,
            certified.state,
            statuses,
            certified.commitments,
            inbound,
        )
    };

    // Env is process-global; this crate's transitions never read it, so the
    // order of these two observations is irrelevant to the outcome.
    // SAFETY: single-threaded within this test; no other test in this binary
    // reads NODE_ENV or XLN_REJECT_FAIL_FAST.
    unsafe {
        std::env::set_var("NODE_ENV", "production");
        std::env::remove_var("XLN_REJECT_FAIL_FAST");
    }
    let production = observe();
    unsafe {
        std::env::remove_var("NODE_ENV");
    }
    let unset = observe();

    assert_eq!(production.0, (1, "directPayment", "ROUTE".to_string()));
    assert_eq!(production.0, unset.0);
    assert_eq!(production.1, unset.1, "certified Entity state");
    assert_eq!(production.2, unset.2, "certified frame events");
    assert_eq!(production.3, unset.3, "canonical commitments");
    assert_eq!(production.4, unset.4, "recorded inbound rejects");
    assert!(
        production
            .4
            .is_some_and(|error| error.contains("AckRejected"))
    );
}

/// User-authored Financial and Control txs that fail handler validation are
/// the typed reject class (`EntityKernelError::into_user_reject`), while a
/// genuine kernel/context fault under the same error variant stays fatal.
#[test]
fn reject_user_invalid_financial_control_typed_reject() {
    let hub = entity(&identity(HUB_SIGNER));
    let state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);

    // Financial: TS `directPaymentInvariant` is `rejectFailure`.
    let mut accounts = engine(Vec::new());
    let financial = run_round(
        &mut accounts,
        &hub,
        state.clone(),
        Vec::new(),
        vec![local(malformed_direct_payment())],
    );
    assert!(matches!(
        financial,
        Err(ResidentEntityError::LocalCommandRejected {
            operation_index: 0,
            kind: "directPayment",
            ref detail,
        }) if detail == "ROUTE"
    ));

    // Control: a profile update addressed to another entity.
    let mut accounts = engine(Vec::new());
    let control = run_round(
        &mut accounts,
        &hub,
        state.clone(),
        Vec::new(),
        vec![local(LocalEntityTx::Control(
            LocalEntityControlTx::ProfileUpdate(ProfileUpdate {
                entity_id: format!("0x{}", "ab".repeat(32)),
                pin_public_account: None,
                name: Some("intruder".into()),
                entity_kind: None,
                sectors: None,
                avatar: None,
                bio: None,
                website: None,
            }),
        ))],
    );
    assert!(matches!(
        control,
        Err(ResidentEntityError::LocalCommandRejected {
            operation_index: 0,
            kind: "profile-update",
            ref detail,
        }) if detail.starts_with("INVALID_ENTITY:")
    ));

    // Kernel/context fault under the same variant stays fatal: j_broadcast
    // needs a jurisdiction on the certified authority, which is Runtime
    // context, not user data.
    let mut accounts = engine(Vec::new());
    let mut state = state;
    let mut draft = xln_rscore_entity_kernel::JBatchState::default();
    draft
        .batch
        .reserve_to_reserve
        .push(xln_rscore_entity_kernel::j_batch::ReserveToReserve {
            receiving_entity: [0xab; 32],
            token_id: 1.into(),
            amount: 1.into(),
        });
    state.j_batch_state = Some(draft);
    let fatal = run_round(
        &mut accounts,
        &hub,
        state,
        Vec::new(),
        vec![local(LocalEntityTx::Control(
            LocalEntityControlTx::JBroadcast {
                fee_overrides: None,
                automatic: false,
            },
        ))],
    );
    assert!(matches!(
        fatal,
        Err(ResidentEntityError::Entity(
            EntityKernelError::InvalidLocalEntityTx {
                kind: "j_broadcast",
                ..
            }
        ))
    ));
}

/// A refused ACK changes no Account and names its exact row, so the Runtime
/// evicts one peer transaction instead of halting. One round names every row it
/// refuses: a round for each of them let one customer hold the Hub.
#[test]
fn standalone_ack_rejection_is_a_typed_eviction() {
    let hub = entity(&identity(HUB_SIGNER));
    let peer = entity(&identity("reject-ack-peer"));
    let seed = AccountSeed {
        account_id: AccountId::from_bytes(*peer.as_bytes()),
        replica: AccountReplica::new(hub.clone(), account_state(&hub, &peer)).expect("replica"),
        consensus: None,
    };
    let mut accounts = engine(vec![seed]);
    let root_before = accounts.accounts_root();
    let mut state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);
    state.known_accounts.insert(peer.to_string());

    let refused = run_round(
        &mut accounts,
        &hub,
        state,
        vec![ack_row(&hub, &peer); 3],
        vec![local(chat("healthy neighbour tx"))],
    );
    assert!(
        matches!(
            &refused,
            Err(ResidentEntityError::InboundAdmissionRejected { row_index: 0, detail, with_rows })
                if detail.starts_with("AckRejected:") && with_rows == &[1, 2]
        ),
        "{:?}",
        refused.err()
    );
    assert_eq!(accounts.accounts_root(), root_before);
}

/// A stranger picks every byte of its first input. Whatever it sends may only
/// cost it that transaction: the Hub keeps its base and runs the next round.
#[test]
fn a_strangers_bad_first_input_is_evicted_and_the_next_round_runs() {
    let hub = entity(&identity(HUB_SIGNER));
    let stranger = entity(&identity("reject-stranger"));
    let known = entity(&identity("reject-known-peer"));
    let seed = AccountSeed {
        account_id: AccountId::from_bytes(*known.as_bytes()),
        replica: AccountReplica::new(hub.clone(), account_state(&hub, &known)).expect("replica"),
        consensus: None,
    };
    let mut accounts = engine(vec![seed]);
    let root_before = accounts.accounts_root();
    let mut state = EntityStateSlice::empty(hub.to_string(), TIMESTAMP);
    state.known_accounts.insert(known.to_string());
    let policy = || xln_rscore_batch::EntityAccountGenesisPolicy {
        expected_domain: ack_row(&hub, &stranger).input.envelope.domain,
        shadow_policy_root: xln_rscore_protocol::EMPTY_RADIX_ROOT,
        shadow_policy_rows: Vec::new(),
        clause_evaluator: [0x77; 20],
        public_pinned: false,
        min_own_response_seconds: 1,
    };
    let without_frame = || xln_rscore_batch::AccountInputRow {
        genesis_policy: Some(policy()),
        ..ack_row(&hub, &stranger)
    };
    let mut unsigned_frame = without_frame();
    unsigned_frame.input.envelope.watch_seed =
        Some(xln_rscore_engine::WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("seed"));
    unsigned_frame.input.kind = AccountInputKind::AckFrame {
        ack: None,
        frame: Box::new(xln_rscore_engine::IncomingFrame {
            frame: xln_rscore_engine::AccountFrame {
                height: 1,
                timestamp: TIMESTAMP,
                j_height: 0,
                txs: Vec::new(),
                prev_frame_hash: "genesis".into(),
                account_state_root: [0x31; 32],
            },
            state_hash: [0x32; 32],
            frame_hanko: None,
            dispute: None,
            opening_refusal: None,
        }),
    };

    for row in [without_frame(), unsigned_frame] {
        let refused = run_round(&mut accounts, &hub, state.clone(), vec![row], Vec::new());
        assert!(
            matches!(
                refused,
                Err(ResidentEntityError::InboundAdmissionRejected { row_index: 0, .. })
            ),
            "{:?}",
            refused.err()
        );
        assert_eq!(accounts.accounts_root(), root_before);
    }
    // Only the first row of a stranger carries the policy; the second becomes its first.
    let mut other = without_frame();
    other.account_id = AccountId::from_bytes([0xa1; 32]);
    other.input.envelope.from_entity_id = [0xa1; 32];
    let refused = run_round(
        &mut accounts,
        &hub,
        state.clone(),
        vec![without_frame(), ack_row(&hub, &stranger), other],
        Vec::new(),
    );
    assert!(
        matches!(
            &refused,
            Err(ResidentEntityError::InboundAdmissionRejected { row_index: 0, with_rows, .. })
                if with_rows == &[1, 2]
        ),
        "{:?}",
        refused.err()
    );
    run_round(
        &mut accounts,
        &hub,
        state,
        Vec::new(),
        vec![local(chat("still alive"))],
    )
    .expect("the Hub survives every refused stranger");
}
