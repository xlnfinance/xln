//! Resident Entity+Account composition with no intermediate process calls.
//!
//! One call performs the canonical two Account visits: Account inputs enter the
//! resident Account shards, committed transactions feed the Entity paybook and
//! orderbook, and the resulting Account transactions leave through the same
//! shards as signed proposals. The parent supplies its previous Account root
//! on the next call; that root implicitly accepts or discards the prior
//! candidate, so this API has no commit/abort messages.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;
use std::time::Instant;

use thiserror::Error;
use xln_rscore_batch::{
    AccountId, AccountInputVerdict, AccountResponseObligation, AccountSeed, BatchAccountSelection,
    BatchError, EntityInboundRequest, EntityOutboundRequest, EntityRoundResult, FailedHtlcFollowup,
    PreparedEntityOutbound, ProposalRow, ResidentConsensusEngine,
};
use xln_rscore_engine::{
    AccountTx, CommittedFrameEvidence, Disposition, EndedOpening, EntityId, HtlcResolveOutcome,
    HtlcResolveTx, JurisdictionEvent,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, SlotOutcome, SlotWork};

use crate::commitment::compute_commitments;
use crate::j_events::apply_finalized_j_event_batches_in_frame;
use crate::kernel::{
    PreparedEntityBookStage, apply_entity_transitions, finish_orderbook_stage,
    prepare_orderbook_stage,
};
use crate::local_financial::LocalAccountFinancialView;
use crate::paybook::{
    PaybookChanges, SecretAction, paybook_entry, terminate_route, terminate_route_in_frame,
};
use crate::scheduler_runtime::validate_scheduled_wake;
use crate::swapbook::{OrderbookPairJob, OrderbookPairResult};
use crate::unsafe_account_frame::{
    UnsafeAccountFrame, collect_unsafe_account_frames, consume_unsafe_account_frames,
    unsafe_account_view_requests,
};
use crate::{
    AccountProposalWork, CommittedAccountTransition, CrontabExecutionContext, DeterministicContext,
    EntityFrameEvent, EntityKernelCommitments, EntityKernelError, EntityKernelOutput,
    EntityStateSlice, FinalizedJEventBatch, HashToSign, HashType, LocalEntityFinancialTx,
    OrderedAccountCommit, PresignedManifest, PresignedManifestEntry, ScheduledHookKind,
    ScheduledWake, SchedulerCommand, SchedulerError, execute_crontab,
};

fn profile_resident_round() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("XLN_RSCORE_PROFILE_ENTITY").as_deref() == Ok("1"))
}

fn report_resident_round_profile(
    phases: [u128; 11],
    total: u128,
    account_ranges: usize,
    local_operations: usize,
    failed_followups: usize,
    deferred_settlement_hankos: usize,
) {
    if !profile_resident_round() {
        return;
    }
    eprintln!(
        "RSCORE_ENTITY_PHASE inbound={} commits={} entityApply={} bookStage={} jIngress={} worklist={} proposable={} prepareOutbound={} failedRoutes={} outbound={} finalize={} total={} accountRanges={} localOperations={} failedFollowups={} deferredSettlementHankos={}",
        phases[0],
        phases[1],
        phases[2],
        phases[3],
        phases[4],
        phases[5],
        phases[6],
        phases[7],
        phases[8],
        phases[9],
        phases[10],
        total,
        account_ranges,
        local_operations,
        failed_followups,
        deferred_settlement_hankos,
    );
}

enum BookStageJob {
    Paybook {
        slot: usize,
        work: SlotWork<crate::PaybookEntry>,
        pending: Vec<crate::paybook::PendingPaybookMutation>,
    },
    Orderbook {
        position: usize,
        job: Box<OrderbookPairJob>,
    },
}

enum BookStageResult {
    Paybook {
        slot: usize,
        outcome: Result<SlotOutcome<crate::PaybookEntry>, EntityKernelError>,
    },
    Orderbook {
        position: usize,
        outcome: OrderbookPairResult,
    },
}

type PaybookSlotResults = [SlotOutcome<crate::PaybookEntry>; 256];
type PendingPaybookSlots = [Vec<crate::paybook::PendingPaybookMutation>; 256];

fn partition_paybook_pending(
    pending: Vec<crate::paybook::PendingPaybookMutation>,
) -> Result<PendingPaybookSlots, EntityKernelError> {
    let mut pending_slots: PendingPaybookSlots = std::array::from_fn(|_| Vec::new());
    for row in pending {
        let slot =
            usize::from(
                *row.0
                    .first()
                    .ok_or_else(|| EntityKernelError::CommitmentEncoding {
                        detail: "PAYBOOK_SHARD_KEY_EMPTY".into(),
                    })?,
            );
        pending_slots[slot].push(row);
    }
    Ok(pending_slots)
}

fn apply_paybook_slot(
    slot: usize,
    mut work: SlotWork<crate::PaybookEntry>,
    pending: Vec<crate::paybook::PendingPaybookMutation>,
) -> Result<SlotOutcome<crate::PaybookEntry>, EntityKernelError> {
    for row in pending {
        let mutation = crate::paybook::build_paybook_mutation(row)?;
        work.push_two_level_mutation(slot, mutation)
            .map_err(|error| EntityKernelError::CommitmentEncoding {
                detail: error.to_string(),
            })?;
    }
    work.apply()
        .map_err(|error| EntityKernelError::CommitmentEncoding {
            detail: error.to_string(),
        })
}

fn dispatch_book_stage(
    accounts: &mut ResidentConsensusEngine,
    paybook_slots: Option<([SlotWork<crate::PaybookEntry>; 256], PendingPaybookSlots)>,
    orderbook_jobs: Vec<OrderbookPairJob>,
    context: &DeterministicContext,
) -> Result<(Option<PaybookSlotResults>, Vec<OrderbookPairResult>), ResidentEntityError> {
    let mut jobs = Vec::new();
    let mut paybook_outcomes = paybook_slots.map(|(slots, pending_slots)| {
        let mut outcomes = (0..slots.len())
            .map(|_| None)
            .collect::<Vec<Option<Result<SlotOutcome<_>, EntityKernelError>>>>();
        for (slot, (work, pending)) in slots.into_iter().zip(pending_slots).enumerate() {
            if !pending.is_empty() {
                jobs.push(BookStageJob::Paybook {
                    slot,
                    work,
                    pending,
                });
            } else {
                outcomes[slot] =
                    Some(
                        work.apply()
                            .map_err(|error| EntityKernelError::CommitmentEncoding {
                                detail: error.to_string(),
                            }),
                    );
            }
        }
        outcomes
    });
    let orderbook_count = orderbook_jobs.len();
    jobs.extend(
        orderbook_jobs
            .into_iter()
            .enumerate()
            .map(|(position, job)| BookStageJob::Orderbook {
                position,
                job: Box::new(job),
            }),
    );
    let mut orderbook_outcomes = (0..orderbook_count)
        .map(|_| None)
        .collect::<Vec<Option<OrderbookPairResult>>>();
    if !jobs.is_empty() {
        for result in accounts.map_entity_stage_ordered(jobs, {
            let context = context.clone();
            move |job| match job {
                BookStageJob::Paybook {
                    slot,
                    work,
                    pending,
                } => BookStageResult::Paybook {
                    slot,
                    outcome: apply_paybook_slot(slot, work, pending),
                },
                BookStageJob::Orderbook { position, job } => BookStageResult::Orderbook {
                    position,
                    outcome: job.apply(&context),
                },
            }
        })? {
            match result {
                BookStageResult::Paybook { slot, outcome } => {
                    let outcomes = paybook_outcomes.as_mut().ok_or_else(|| {
                        EntityKernelError::CommitmentEncoding {
                            detail: "BOOK_STAGE_UNEXPECTED_PAYBOOK_RESULT".into(),
                        }
                    })?;
                    if slot >= outcomes.len() || outcomes[slot].replace(outcome).is_some() {
                        return Err(EntityKernelError::CommitmentEncoding {
                            detail: format!("BOOK_STAGE_PAYBOOK_SLOT_INVALID:{slot}"),
                        }
                        .into());
                    }
                }
                BookStageResult::Orderbook { position, outcome } => {
                    let slot = orderbook_outcomes.get_mut(position).ok_or_else(|| {
                        EntityKernelError::orderbook(format!(
                            "BOOK_STAGE_ORDERBOOK_SLOT_INVALID:{position}"
                        ))
                    })?;
                    if slot.replace(outcome).is_some() {
                        return Err(EntityKernelError::orderbook(format!(
                            "BOOK_STAGE_ORDERBOOK_SLOT_DUPLICATE:{position}"
                        ))
                        .into());
                    }
                }
            }
        }
    }
    let paybook_outcomes = paybook_outcomes
        .map(|outcomes| {
            let returned = outcomes.iter().filter(|outcome| outcome.is_some()).count();
            outcomes
                .into_iter()
                .map(|outcome| {
                    outcome
                        .ok_or(BatchError::ResidentWorkerResultCount {
                            expected: 256,
                            actual: returned,
                        })?
                        .map_err(ResidentEntityError::from)
                })
                .collect::<Result<Vec<_>, ResidentEntityError>>()?
                .try_into()
                .map_err(|outcomes: Vec<_>| BatchError::ResidentWorkerResultCount {
                    expected: 256,
                    actual: outcomes.len(),
                })
                .map_err(ResidentEntityError::from)
        })
        .transpose()?;
    let returned = orderbook_outcomes
        .iter()
        .filter(|outcome| outcome.is_some())
        .count();
    let orderbook_outcomes = orderbook_outcomes
        .into_iter()
        .map(|outcome| {
            outcome.ok_or_else(|| {
                EntityKernelError::orderbook(format!(
                    "BOOK_STAGE_ORDERBOOK_RESULT_COUNT:{returned}:{orderbook_count}"
                ))
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((paybook_outcomes, orderbook_outcomes))
}

fn commit_book_stage(
    accounts: &mut ResidentConsensusEngine,
    kernel: &mut crate::kernel::EntityTransitionResult,
    changes: PaybookChanges,
    mut prepared: PreparedEntityBookStage,
    context: &DeterministicContext,
    scheduled_commands: &[SchedulerCommand],
) -> Result<(), ResidentEntityError> {
    let pending = changes.into_pending();
    let paybook_slots = if pending.is_empty() {
        None
    } else {
        let slots = kernel
            .state
            .paybook
            .entries
            .prepare_two_level_slots()
            .map_err(|error| EntityKernelError::CommitmentEncoding {
                detail: error.to_string(),
            })?;
        let pending_slots = partition_paybook_pending(pending)?;
        Some((slots, pending_slots))
    };
    let (paybook_results, orderbook_results) = dispatch_book_stage(
        accounts,
        paybook_slots,
        prepared.take_orderbook_jobs(),
        context,
    )?;
    let updated = match paybook_results {
        Some(results) => kernel
            .state
            .paybook
            .entries
            .reconnect_two_level_slots(results.map(Ok))
            .map_err(|error| EntityKernelError::CommitmentEncoding {
                detail: error.to_string(),
            })?,
        None => kernel.state.paybook.entries.clone(),
    };
    finish_orderbook_stage(kernel, prepared, orderbook_results, scheduled_commands)?;
    kernel.state.paybook.entries = updated;
    Ok(())
}

#[derive(Debug, Error)]
pub enum ResidentEntityError {
    /// `row_index` is the refused row that `detail` describes, `with_rows` the others of the same round.
    #[error("ENTITY_INBOUND_ADMISSION_REJECTED:row={row_index}:{detail}")]
    InboundAdmissionRejected {
        row_index: usize,
        detail: String,
        with_rows: Vec<usize>,
    },
    /// Every fault that a peer can cause is a typed refusal, so this one is ours: nothing goes on.
    #[error("ENTITY_INBOUND_ACCOUNT_FAULT:row={row_index}:{detail}")]
    InboundAccountFault { row_index: usize, detail: String },
    #[error("ENTITY_OUTER_COMMAND_REJECTED:operation={operation_index}:{kind}:{detail}")]
    LocalCommandRejected {
        operation_index: usize,
        kind: &'static str,
        detail: String,
    },
    #[error(transparent)]
    Account(#[from] BatchError),
    #[error(transparent)]
    Output(#[from] crate::EntityOutputError),
    #[error(transparent)]
    Entity(#[from] EntityKernelError),
    #[error(transparent)]
    CrossJOpening(#[from] crate::CrossJOpeningSelectionError),
    #[error("ENTITY_RESIDENT_OWNER_MISMATCH:state={state}:request={request}")]
    OwnerMismatch { state: String, request: String },
    #[error("ENTITY_RESIDENT_ACCOUNT_ID_INVALID:{value}")]
    InvalidAccountId { value: String },
    #[error("ENTITY_RESIDENT_CROSS_J_LOCAL_ACCOUNT_VIEW_MISSING:{account_id}")]
    CrossJLocalAccountViewMissing { account_id: String },
    #[error("ENTITY_RESIDENT_FRAME_HASH:{detail}")]
    FrameHash { detail: String },
    #[error("ENTITY_RESIDENT_FRAME_HASH_MISMATCH:account={account_id}:height={height}")]
    FrameHashMismatch { account_id: String, height: u64 },
    #[error(
        "ENTITY_RESIDENT_OUTPUT_BINDING:account={account_id}:height={height}:txs={txs}:rows={rows}"
    )]
    OutputBinding {
        account_id: String,
        height: u64,
        txs: usize,
        rows: usize,
    },
    #[error("ENTITY_RESIDENT_CRONTAB_MISSING")]
    CrontabMissing,
    #[error("ENTITY_RESIDENT_MANIFEST_WITNESS_DUPLICATE:{0}")]
    ManifestWitnessDuplicate(String),
    #[error("ENTITY_RESIDENT_OPERATION_PLAN:{0}")]
    OperationPlan(String),
    /// Forbidden frame shape, refused before any mutation: this frame's
    /// certified J range activates a counterparty's board AND the same frame
    /// carries an inbound Account row from that counterparty. The Runtime
    /// defers exactly that row's parent `accountInput` to the next frame and
    /// rebuilds; it never halts. TS refuses the same shape at proposal
    /// (`withoutCounterpartyBoardActivationConflicts`) and at frame validation
    /// (`PROPOSAL_COUNTERPARTY_BOARD_ACTIVATION_MIXED`).
    #[error(
        "ENTITY_FRAME_COUNTERPARTY_BOARD_ACTIVATION_MIXED:row={row_index}:counterparty={counterparty}"
    )]
    CounterpartyBoardActivationMixed {
        row_index: usize,
        counterparty: String,
    },
    #[error(transparent)]
    Scheduler(#[from] SchedulerError),
}

const fn is_preserved_bundled_ack(ack: &AccountInputVerdict) -> bool {
    matches!(
        ack,
        AccountInputVerdict::AckCommitted { .. } | AccountInputVerdict::DisputeApplied { .. }
    )
}

fn rejected_inbound_verdict(verdict: &AccountInputVerdict) -> Option<(&'static str, String)> {
    match verdict {
        AccountInputVerdict::FrameRejected { reason } => Some(("FrameRejected", reason.clone())),
        AccountInputVerdict::AckRejected { reason } => Some(("AckRejected", reason.clone())),
        AccountInputVerdict::AckFrameRejected { phase, reason } => {
            Some(("AckFrameRejected", format!("{phase}:{reason}")))
        }
        AccountInputVerdict::DisputeRejected { reason } => {
            Some(("DisputeRejected", reason.clone()))
        }
        AccountInputVerdict::BoardHankoRefreshRejected { reason } => {
            Some(("BoardHankoRefreshRejected", reason.clone()))
        }
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            // Preserve a committed ACK strictly when its bundled proposal half
            // is rejected; any other error or internal Fault aborts the row.
            if let Some(err) = rejected_inbound_verdict(ack) {
                return Some(err);
            }
            if is_preserved_bundled_ack(ack)
                && matches!(frame.as_ref(), AccountInputVerdict::FrameRejected { .. })
            {
                return None;
            }
            rejected_inbound_verdict(frame)
        }
        AccountInputVerdict::FrameCommitted { .. }
        | AccountInputVerdict::FrameCollisionIgnored { .. }
        | AccountInputVerdict::FrameDuplicate { .. }
        | AccountInputVerdict::FrameStale { .. }
        | AccountInputVerdict::FrameDisputeRequired { .. }
        | AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::AckCommitted { .. }
        | AccountInputVerdict::AckAccepted { .. }
        | AccountInputVerdict::AckStale { .. }
        | AccountInputVerdict::DisputeApplied { .. }
        | AccountInputVerdict::BoardHankoRefreshApplied { .. }
        | AccountInputVerdict::FrozenDropped { .. } => None,
        AccountInputVerdict::Failed(_) => None,
    }
}

fn account_fault(verdict: &AccountInputVerdict) -> Option<&str> {
    match verdict {
        AccountInputVerdict::Failed(reason) => Some(reason),
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            account_fault(ack).or_else(|| account_fault(frame))
        }
        _ => None,
    }
}

/// The rows the Account stage refused, by their positions in
/// `EntityInboundRequest::rows`. They end the round before any Entity work: the
/// Runtime evicts exactly their parent `accountInput` transactions and rebuilds
/// the frame once, like TS `buildEntityProposalEvictingRejected`. A round for
/// each of them let one customer hold the Hub with a burst of bad frames.
/// The rows `refused` beforehand leave with them, as in TS.
fn refuse_rejected_inbound_input(
    rows: &[xln_rscore_batch::AccountInputResult],
    refused: &BTreeMap<u64, String>,
) -> Result<(), ResidentEntityError> {
    if let Some((row_index, detail)) = rows
        .iter()
        .enumerate()
        .find_map(|(index, row)| Some((index, account_fault(&row.verdict)?)))
    {
        return Err(ResidentEntityError::InboundAccountFault {
            row_index,
            detail: detail.into(),
        });
    }
    let mut rejected = rows.iter().enumerate().filter_map(|(index, row)| {
        rejected_inbound_verdict(&row.verdict).map(|refusal| (index, refusal))
    });
    let Some((row_index, (verdict, reason))) = rejected.next() else {
        return Ok(());
    };
    Err(ResidentEntityError::InboundAdmissionRejected {
        row_index,
        detail: format!("{verdict}:{reason}"),
        with_rows: rejected
            .map(|(index, _)| Ok(index))
            .chain(refused.keys().map(|row| usize::try_from(*row)))
            .collect::<Result<_, _>>()
            .map_err(|_| ResidentEntityError::OperationPlan("ACCOUNT_INDEX_OVERFLOW".into()))?,
    })
}

/// Runtime-owned facts that surround one Entity transition. Account state is
/// deliberately absent: replicas and their Patricia nodes already reside in
/// `ResidentConsensusEngine`.
#[derive(Clone, Debug)]
pub enum ResidentEntityOperation {
    /// One contiguous WAL-ordered run of AccountInput transactions. All rows
    /// in the run enter the shard workers together, then their returned
    /// effects fold before the next operation.
    AccountRange { start: usize, len: usize },
    /// One authenticated Entity command expanded to its native transactions.
    /// The wrapper remains one Entity-frame tx; these children execute at that
    /// exact positional point.
    Local(Vec<crate::AdmittedLocalEntityTx>),
}

fn validate_operation_plan(
    operations: &[ResidentEntityOperation],
    row_count: usize,
) -> Result<(), ResidentEntityError> {
    let mut next_row = 0_usize;
    for operation in operations {
        match operation {
            ResidentEntityOperation::AccountRange { start, len } => {
                if *start != next_row || *len == 0 {
                    return Err(ResidentEntityError::OperationPlan(format!(
                        "ACCOUNT_RANGE:{start}:{len}:EXPECTED:{next_row}"
                    )));
                }
                next_row = start.checked_add(*len).ok_or_else(|| {
                    ResidentEntityError::OperationPlan("ACCOUNT_RANGE_OVERFLOW".into())
                })?;
                if next_row > row_count {
                    return Err(ResidentEntityError::OperationPlan(format!(
                        "ACCOUNT_RANGE_END:{next_row}:ROWS:{row_count}"
                    )));
                }
            }
            ResidentEntityOperation::Local(_) => {}
        }
    }
    if next_row != row_count {
        return Err(ResidentEntityError::OperationPlan(format!(
            "ACCOUNT_ROWS_UNCOVERED:{next_row}:{row_count}"
        )));
    }
    Ok(())
}

pub struct ResidentEntityRequest {
    pub inbound: EntityInboundRequest,
    /// Parent-registry authority for this local Entity's current board.
    pub local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority,
    pub entity_height: u64,
    pub outbound_timestamp: u64,
    pub outbound_j_height: u64,
    pub checkpoint_due: bool,
    pub post_accounts: bool,
    /// Transient operator seed used only by the default proposer to derive
    /// public cross-J ladder witnesses. It is never committed or checkpointed.
    pub runtime_seed: Option<String>,
    pub scheduled_wake: Option<ScheduledWake>,
    /// `proposeAccountsNow` recovery markers carried by this frame, in frame
    /// order. Each one asks this Entity to re-send Account proposals a peer
    /// never received; none of them mutates Entity or Account state.
    pub propose_accounts_now: Vec<crate::ProposeAccountsNow>,
    pub expected_proposer_signer_id: String,
    /// One receipt-root-authenticated J prefix selected by Runtime priority.
    /// Runtime must place it in an Entity-only frame; this layer merges the
    /// resulting Account claims into the existing single outbound visit.
    pub finalized_j_events: Option<ResidentJEventProjection>,
    /// Current certified Entity authority. Required by governance txs and
    /// rejected loudly when absent from a proposal/vote frame.
    pub entity_authority: Option<crate::EntityFrameAuthority>,
    /// Runtime-derived owner policy for locally-created H=0 Accounts. Peer
    /// bytes never choose this value.
    pub local_account_genesis_policy: Option<xln_rscore_batch::EntityAccountGenesisPolicy>,
    /// Runtime-projected live sibling Account envelopes used only to choose
    /// the next atomic cross-J opening cohort. Never committed or persisted.
    pub cross_j_opening_sibling_views: Vec<crate::CrossJOpeningSiblingEntityView>,
    /// Exact positional execution plan over `inbound.rows` and authenticated
    /// local commands. It is transient and never enters committed state.
    pub operations: Vec<ResidentEntityOperation>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentJEventProjection {
    pub scanned_through: u64,
    pub batches: Vec<FinalizedJEventBatch>,
    pub runtime_seed: String,
    pub claim: crate::JPrefixRangeClaim,
    pub proposer_signer_id: String,
    pub proposer_signature: String,
}

pub(crate) fn merge_proposal_work(
    target: &mut Vec<AccountProposalWork>,
    appended: Vec<AccountProposalWork>,
) {
    let mut positions = target
        .iter()
        .enumerate()
        .map(|(index, work)| (work.account_id.clone(), index))
        .collect::<BTreeMap<_, _>>();
    for work in appended {
        if let Some(index) = positions.get(&work.account_id).copied() {
            target[index].txs.extend(work.txs);
            continue;
        }
        positions.insert(work.account_id.clone(), target.len());
        target.push(work);
    }
}

fn j_word(value: &str, field: &'static str) -> Result<[u8; 32], EntityKernelError> {
    xln_rscore_protocol::hex_util::decode_hex_array_ascii::<32>(value).ok_or_else(|| {
        EntityKernelError::JEventInvalid {
            detail: format!("J_FINALITY_{field}"),
        }
    })
}

fn j_number(value: u64) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| EntityKernelError::JEventInvalid {
            detail: "J_FINALITY_NUMBER".into(),
        })
}

fn commit_j_range_finality(
    state: &mut EntityStateSlice,
    authority: Option<&crate::EntityFrameAuthority>,
    entity_height: u64,
    projection: &ResidentJEventProjection,
) -> Result<(), EntityKernelError> {
    let claim = &projection.claim;
    if claim.scanned_through_height != projection.scanned_through
        || state.last_finalized_j_height != projection.scanned_through
    {
        return Err(EntityKernelError::JEventInvalid {
            detail: "J_FINALITY_HEIGHT_BINDING".into(),
        });
    }
    let jurisdiction = authority
        .and_then(|authority| authority.config.jurisdiction.as_ref())
        .ok_or_else(|| EntityKernelError::JEventInvalid {
            detail: "CERTIFIED_BOARD_ENTITY_JURISDICTION_MISSING".into(),
        })?;
    let stack_key = crate::certified_board_stack_key(jurisdiction)?;
    let tip = j_word(&claim.tip_block_hash, "TIP")?;
    let history_root = j_word(&claim.event_history_root, "ROOT")?;
    let registry = state
        .certified_board_state
        .get_or_insert_with(|| crate::CertifiedBoardState::empty(stack_key));
    if registry.stack_key != stack_key {
        return Err(EntityKernelError::JEventInvalid {
            detail: "CERTIFIED_BOARD_STACK_MISMATCH".into(),
        });
    }
    registry.advance_finality(projection.scanned_through, tip, history_root)?;
    state.j_history_finality = Some(CanonicalValue::Object(vec![
        (
            "jurisdictionRef".into(),
            CanonicalValue::String(claim.jurisdiction_ref.clone()),
        ),
        ("baseHeight".into(), j_number(claim.base_height)?),
        (
            "finalizedThroughHeight".into(),
            j_number(claim.scanned_through_height)?,
        ),
        (
            "tipBlockHash".into(),
            CanonicalValue::String(claim.tip_block_hash.clone()),
        ),
        (
            "eventHistoryRoot".into(),
            CanonicalValue::String(claim.event_history_root.clone()),
        ),
        (
            "proposerSignerId".into(),
            CanonicalValue::String(projection.proposer_signer_id.clone()),
        ),
        (
            "proposerSignature".into(),
            CanonicalValue::String(projection.proposer_signature.clone()),
        ),
        ("entityHeight".into(), j_number(entity_height)?),
    ]));
    Ok(())
}

/// Exact result of the fused Entity+Account transition. `inbound` and
/// `outbound` remain separate evidence so parity diagnostics can identify the
/// phase without adding another execution path.
pub struct ResidentEntityResult {
    pub state: EntityStateSlice,
    pub outputs: Vec<EntityKernelOutput>,
    pub entity_frame_events: Vec<EntityFrameEvent>,
    pub secondary_hashes: Vec<HashToSign>,
    pub commitments: EntityKernelCommitments,
    pub inbound: EntityRoundResult,
    pub outbound: EntityRoundResult,
    pub non_mutating_wake_targets: Vec<String>,
    pub routed_entity_outputs: Vec<crate::LocalEntityOutput>,
    pub j_outputs: Vec<crate::EntityJOutput>,
}

/// Production result before canonical Entity commitments are materialized.
/// The authoritative RRS path computes those sections directly from this
/// state; replay may additionally inspect the same roots as diagnostics.
pub struct ResidentEntityCoreResult {
    pub state: EntityStateSlice,
    pub outputs: Vec<EntityKernelOutput>,
    /// Exact Account status rows in Entity execution order. These are signed
    /// Entity-frame bytes, not operational logs that Runtime may reword.
    pub entity_frame_events: Vec<EntityFrameEvent>,
    /// Exact Account-frame/dispute manifest entries the Entity signer must
    /// certify alongside its own frame.
    pub secondary_hashes: Vec<HashToSign>,
    /// Account workers already signed Account-frame entries while updating
    /// their resident replicas. Entity certification consumes these exact
    /// bytes instead of serially signing every digest again.
    pub presigned_manifest: PresignedManifest,
    pub inbound: EntityRoundResult,
    pub outbound: EntityRoundResult,
    /// Exact TS empty self EntityInputs emitted by local direct/swap handlers.
    /// They are non-mutating and unsigned, but their outbox slots are real.
    pub non_mutating_wake_targets: Vec<String>,
    /// Cross-j EntityInputs already authorized by the Entity transition.
    pub routed_entity_outputs: Vec<crate::LocalEntityOutput>,
    pub j_outputs: Vec<crate::EntityJOutput>,
    /// Account leaves in canonical TS `storageChanges` first-touch order.
    /// Worker completion order is deliberately excluded: execution may run in
    /// parallel, while the Runtime frame hash commits deterministic input and
    /// Entity-transition order.
    pub account_touch_order: Vec<AccountId>,
    pub pending_settlement_hankos: Vec<xln_rscore_batch::PendingSettlementHankoDraft>,
    proposal_work: Vec<crate::AccountProposalWork>,
}

impl ResidentEntityCoreResult {
    pub fn with_canonical_commitments(self) -> Result<ResidentEntityResult, ResidentEntityError> {
        let commitments = compute_commitments(&self.state, &self.proposal_work, &self.outputs)?;
        Ok(ResidentEntityResult {
            state: self.state,
            outputs: self.outputs,
            entity_frame_events: self.entity_frame_events,
            secondary_hashes: self.secondary_hashes,
            commitments,
            inbound: self.inbound,
            outbound: self.outbound,
            non_mutating_wake_targets: self.non_mutating_wake_targets,
            routed_entity_outputs: self.routed_entity_outputs,
            j_outputs: self.j_outputs,
        })
    }
}

fn account_text(account_id: AccountId) -> String {
    encode_hex_prefixed(account_id.as_bytes())
}

pub(crate) fn account_id(value: &str) -> Result<AccountId, ResidentEntityError> {
    EntityId::parse(value)
        .map(|entity| AccountId::from_bytes(*entity.as_bytes()))
        .map_err(|_| ResidentEntityError::InvalidAccountId {
            value: value.to_string(),
        })
}

/// What each Account owes after all its inputs: the last decision counts.
fn forced_responses(
    applied: &[xln_rscore_batch::AccountInputResult],
) -> BTreeMap<AccountId, AccountResponseObligation> {
    let mut forced = BTreeMap::new();
    for result in applied {
        if let Some(response) = result.response {
            forced.insert(result.account_id, response);
        }
    }
    forced.retain(|_, response| !response.is_empty());
    forced
}

type AccountProposalRow = (AccountId, Vec<AccountTx>, AccountResponseObligation);
type SelectedAccountProposalRow = (
    AccountId,
    Vec<AccountTx>,
    BatchAccountSelection,
    AccountResponseObligation,
);

fn cross_j_setup_kind(kind: crate::EntityTxKind) -> bool {
    matches!(
        kind,
        crate::EntityTxKind::MaterializeCrossJurisdictionSwap
            | crate::EntityTxKind::MaterializeCrossJurisdictionClear
            | crate::EntityTxKind::RegisterCrossJurisdictionSwap
    )
}

fn local_tx_contains_cross_j_setup(tx: &crate::LocalEntityTx) -> bool {
    match tx {
        crate::LocalEntityTx::CrossJurisdiction(tx) => cross_j_setup_kind(tx.kind),
        crate::LocalEntityTx::RuntimeOutput(output) => output
            .entity_txs
            .iter()
            .any(|tx| cross_j_setup_kind(tx.kind)),
        crate::LocalEntityTx::Financial(_) | crate::LocalEntityTx::Control(_) => false,
    }
}

fn frame_contains_cross_j_setup(operations: &[ResidentEntityOperation]) -> bool {
    operations.iter().any(|operation| match operation {
        ResidentEntityOperation::Local(txs) => {
            txs.iter().any(|tx| local_tx_contains_cross_j_setup(&tx.tx))
        }
        ResidentEntityOperation::AccountRange { .. } => false,
    })
}

fn suppress_setup_frame_proposals(
    rows: Vec<AccountProposalRow>,
) -> Vec<SelectedAccountProposalRow> {
    rows.into_iter()
        .map(|(account, admissions, obligation)| {
            (
                account,
                admissions,
                BatchAccountSelection::Defer,
                obligation,
            )
        })
        .collect()
}

fn select_cross_j_proposal_work(
    accounts: &mut ResidentConsensusEngine,
    state: &EntityStateSlice,
    rows: Vec<AccountProposalRow>,
    held_accounts: &BTreeSet<AccountId>,
    siblings: &[crate::CrossJOpeningSiblingEntityView],
    setup_barrier: bool,
) -> Result<Vec<SelectedAccountProposalRow>, ResidentEntityError> {
    if setup_barrier {
        return Ok(suppress_setup_frame_proposals(rows));
    }
    // The proposal sees this frame's admissions behind the resident mempool.
    let requests = rows
        .iter()
        .filter(|(account, _, _)| !held_accounts.contains(account))
        .map(|(account, staged, _)| (*account, xln_rscore_batch::cross_j_leg_txs(staged)))
        .collect();
    let mut views = accounts
        .cross_j_opening_account_views(requests)?
        .into_iter();
    rows.into_iter()
        .map(|(account, admissions, obligation)| {
            // A new Account's genesis txs and an unsigned settlement draft are
            // admitted now; the Account work after this frame proposes them.
            if held_accounts.contains(&account) {
                return Ok((
                    account,
                    admissions,
                    BatchAccountSelection::Defer,
                    obligation,
                ));
            }
            let view =
                views
                    .next()
                    .ok_or_else(|| ResidentEntityError::CrossJLocalAccountViewMissing {
                        account_id: account_text(account),
                    })?;
            let selection = match crate::select_cross_j_opening_proposal(
                &state.entity_id,
                state.cross_jurisdiction_swaps.as_ref(),
                &view,
                siblings,
                state.timestamp,
            )? {
                crate::CrossJOpeningProposalSelection::Ordinary => {
                    BatchAccountSelection::WholeMempool
                }
                crate::CrossJOpeningProposalSelection::Wait { held_orders } => {
                    BatchAccountSelection::WithoutHeldLegs(held_orders)
                }
                crate::CrossJOpeningProposalSelection::Selected(txs) => {
                    BatchAccountSelection::Selected(txs)
                }
            };
            Ok((account, admissions, selection, obligation))
        })
        .collect()
}

fn order_proposal_work_by_first_touch(
    rows: Vec<AccountProposalRow>,
    initially_proposable: &[AccountId],
    touch_order: &[AccountId],
) -> Result<Vec<AccountProposalRow>, ResidentEntityError> {
    let mut positions = HashMap::<AccountId, usize>::with_capacity(rows.len());
    for (index, (account_id, _, _)) in rows.iter().enumerate() {
        if positions.insert(*account_id, index).is_some() {
            return Err(ResidentEntityError::OperationPlan(format!(
                "DUPLICATE_ACCOUNT_PROPOSAL_WORK:{}",
                account_text(*account_id),
            )));
        }
    }
    let mut slots = rows.into_iter().map(Some).collect::<Vec<_>>();
    let mut ordered = Vec::with_capacity(slots.len());
    for account_id in initially_proposable.iter().chain(touch_order) {
        let Some(position) = positions.get(account_id).copied() else {
            continue;
        };
        if let Some(row) = slots[position].take() {
            ordered.push(row);
        }
    }
    // Accounts first discovered by a post-input stage retain the order in
    // which that stage admitted them. Account ids are lookup keys only and
    // never choose a new publication position.
    ordered.extend(slots.into_iter().flatten());
    Ok(ordered)
}

/// TS records an inbound commit's local effects (HTLC forwards, resolves)
/// inside that EntityTx's `storageChanges`, so a forward target is first
/// touched right after the input that produced it — not after every input of
/// the frame. Move each origin-bearing candidate to that position; anything
/// without an inbound origin keeps its stage order.
fn interleave_account_touch_positions(
    candidates: impl IntoIterator<Item = (AccountId, Option<usize>)>,
    proposal_origins: &[(String, usize)],
) -> Result<Vec<AccountId>, ResidentEntityError> {
    let mut by_origin = BTreeMap::<usize, Vec<AccountId>>::new();
    let mut placed = BTreeSet::<AccountId>::new();
    for (account, position) in proposal_origins {
        let account = account_id(account)?;
        if placed.insert(account) {
            by_origin.entry(*position).or_default().push(account);
        }
    }
    let mut ordered = Vec::new();
    for (account, position) in candidates {
        ordered.push(account);
        if let Some(targets) = position.and_then(|position| by_origin.remove(&position)) {
            ordered.extend(targets);
        }
    }
    ordered.extend(by_origin.into_values().flatten());
    Ok(ordered)
}

fn canonical_account_touch_order(
    candidates: impl IntoIterator<Item = AccountId>,
    changed: &BTreeSet<AccountId>,
    dirty: impl IntoIterator<Item = AccountId>,
) -> Vec<AccountId> {
    let mut seen = BTreeSet::new();
    candidates
        .into_iter()
        .filter(|account_id| changed.contains(account_id))
        // buildEntityFrameResult appends dirty keys after explicit storage changes.
        .chain(dirty)
        .filter(|account_id| seen.insert(*account_id))
        .collect()
}

fn canonical_entity_tx_account_changes(
    account_ids: impl IntoIterator<Item = AccountId>,
) -> Vec<AccountId> {
    let mut account_ids = account_ids.into_iter().collect::<Vec<_>>();
    // TS emits one EntityTx's `accountChanges` as a sorted unique vector
    // before appending it to frame storage changes. Event arrival order may
    // choose transition order, but it must not choose this frame-hash field.
    account_ids.sort();
    account_ids.dedup();
    account_ids
}

fn proposal_records_account_change(row: &ProposalRow) -> bool {
    row.proposed.is_some()
        || row
            .dropped
            .iter()
            .any(|dropped| dropped.disposition == Disposition::Removed)
}

/// The Account that only the sender's own words name. Every other Account in a view request comes
/// from committed state.
fn user_named_account(tx: &LocalEntityFinancialTx) -> Option<String> {
    match tx {
        LocalEntityFinancialTx::QuoteBackedR2c(tx) => Some(encode_hex_prefixed(&tx.counterparty)),
        LocalEntityFinancialTx::PrepareDispute(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::DisputeStart(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::DisputeFinalize(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::ResolveHtlcLock(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::SettleApprove(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::SettleExecute(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::SettlePropose(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::SettleReject(tx) => Some(tx.counterparty_entity_id.clone()),
        LocalEntityFinancialTx::SettleUpdate(tx) => Some(tx.counterparty_entity_id.clone()),
        _ => None,
    }
}

fn local_financial_view_requests(
    state: &EntityStateSlice,
    txs: &[LocalEntityFinancialTx],
    commits: &[OrderedAccountCommit],
    context: &DeterministicContext,
) -> Result<
    Vec<(
        AccountId,
        xln_rscore_batch::ResidentAccountFinancialViewRequest,
    )>,
    ResidentEntityError,
> {
    #[derive(Default)]
    struct RequestedView {
        auto_rebalance_at: Option<u64>,
        rebalance_policy_tokens: Vec<u32>,
        token_ids: BTreeSet<xln_rscore_engine::TokenId>,
        htlc_lock_ids: BTreeSet<String>,
        pull_ids: BTreeSet<String>,
        order_ids: BTreeSet<String>,
        dispute: bool,
    }
    let mut requested = BTreeMap::<AccountId, RequestedView>::new();
    for tx in txs {
        // A user may name an Account nobody opened. Its handler answers that one
        // transaction; asking the engine for the missing row would stop the Runtime.
        // An Account that committed state names must exist, so it is never skipped here.
        if user_named_account(tx).is_some_and(|account| !state.known_accounts.contains(&account)) {
            continue;
        }
        match tx {
            LocalEntityFinancialTx::SetRebalancePolicy(tx)
                if state.hub_rebalance_config.is_none()
                    && state.known_accounts.contains(&tx.counterparty_entity_id) =>
            {
                let view = requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
                view.auto_rebalance_at = Some(state.timestamp);
                view.rebalance_policy_tokens
                    .push(u32::from(tx.token_id.get()));
            }
            LocalEntityFinancialTx::SetAccountCreditPolicy { counterparty, .. }
                if state.hub_rebalance_config.is_none()
                    && state.known_accounts.contains(counterparty) =>
            {
                requested
                    .entry(account_id(counterparty)?)
                    .or_default()
                    .auto_rebalance_at = Some(state.timestamp);
            }
            LocalEntityFinancialTx::ExtendCredit(tx)
                if state.known_accounts.contains(&tx.counterparty_entity_id) =>
            {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default()
                    .token_ids
                    .insert(tx.token_id);
            }
            LocalEntityFinancialTx::CrossJurisdictionForceSiblingDispute(tx) => {
                // Planning never judges a command: the handler refuses this one.
                let Ok(counterparty) = crate::cross_j::force_sibling_dispute_counterparty(
                    state,
                    &tx.route_id,
                    &tx.observed_counterparty_entity_id,
                ) else {
                    continue;
                };
                requested
                    .entry(account_id(&counterparty)?)
                    .or_default()
                    .dispute = true;
            }
            LocalEntityFinancialTx::DirectPayment(tx) => {
                if let Some(next) = tx.route.get(1)
                    && state.known_accounts.contains(next)
                {
                    requested
                        .entry(account_id(next)?)
                        .or_default()
                        .token_ids
                        .insert(tx.token_id);
                }
            }
            LocalEntityFinancialTx::ProcessHtlcTimeouts(tx) => {
                for (_, hashlock) in &tx.expired_locks {
                    if let Some(route) = state.paybook.entry(hashlock)?
                        && let Some(peer) = &route.outbound_entity
                    {
                        requested
                            .entry(account_id(peer)?)
                            .or_default()
                            .htlc_lock_ids
                            .insert(hashlock.clone());
                    }
                }
            }
            LocalEntityFinancialTx::HtlcPayment(tx) => {
                let Some(prepared) = context.originated_htlcs.get(&tx.tx_hash) else {
                    continue;
                };
                if state.known_accounts.contains(&prepared.next_hop_entity_id) {
                    requested
                        .entry(account_id(&prepared.next_hop_entity_id)?)
                        .or_default()
                        .token_ids
                        .insert(tx.token_id);
                }
            }
            LocalEntityFinancialTx::LendingCommand(tx) => {
                use crate::lendbook::state::{number, optional, string};
                let peer = optional(&tx.wire_data, "hubEntityId")
                    .or_else(|| optional(&tx.wire_data, "borrowerEntityId"))
                    .and_then(|v| string(v).ok());
                if let Some(peer) = peer.filter(|peer| state.known_accounts.contains(peer)) {
                    let request = requested.entry(account_id(peer)?).or_default();
                    if let Some(token) = number(&tx.wire_data, "tokenId")
                        .ok()
                        .and_then(crate::lendbook::state::account_token)
                    {
                        request.token_ids.insert(token);
                    }
                }
            }
            // Planned with every other deposit in `BatchReads`.
            LocalEntityFinancialTx::QuoteBackedR2c(_) => {}
            LocalEntityFinancialTx::PrepareDispute(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default()
                    .dispute = true;
            }
            LocalEntityFinancialTx::DisputeStart(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default()
                    .dispute = true;
            }
            LocalEntityFinancialTx::DisputeFinalize(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default()
                    .dispute = true;
            }
            LocalEntityFinancialTx::ResolveHtlcLock(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default()
                    .htlc_lock_ids
                    .insert(tx.lock_id.clone());
            }
            LocalEntityFinancialTx::SettleApprove(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
            }
            LocalEntityFinancialTx::SettleExecute(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
            }
            LocalEntityFinancialTx::SettlePropose(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
            }
            LocalEntityFinancialTx::SettleReject(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
            }
            LocalEntityFinancialTx::SettleUpdate(tx) => {
                requested
                    .entry(account_id(&tx.counterparty_entity_id)?)
                    .or_default();
            }
            _ => {}
        }
    }
    for commit in commits {
        for transition in &commit.transitions {
            // The id of a committed cancel may name a cross-chain order. Without the view of its
            // source Pull the Hub would take it for a same-chain offer and leave the order trading.
            if let AccountTx::SwapCancelRequest { offer_id } = &transition.tx {
                requested
                    .entry(account_id(&commit.account_id)?)
                    .or_default()
                    .order_ids
                    .insert(offer_id.clone());
                continue;
            }
            if matches!(transition.tx, AccountTx::SettleTransition { .. }) {
                requested
                    .entry(account_id(&commit.account_id)?)
                    .or_default();
                continue;
            }
            if let AccountTx::HtlcLock(lock) = &transition.tx {
                if let Some(next_hop) = crate::paybook::forward_hop(commit, lock, context)
                    && state.known_accounts.contains(next_hop)
                {
                    requested
                        .entry(account_id(next_hop)?)
                        .or_default()
                        .token_ids
                        .insert(lock.token_id);
                }
                continue;
            }
            if let AccountTx::DirectPayment {
                delivery_mode: xln_rscore_engine::DeliveryMode::Trusted,
                route,
                token_id,
                ..
            } = &transition.tx
            {
                if let Some(next_hop) = route.get(1)
                    && state.known_accounts.contains(next_hop)
                {
                    requested
                        .entry(account_id(next_hop)?)
                        .or_default()
                        .token_ids
                        .insert(*token_id);
                }
                continue;
            }
            let token = match &transition.tx {
                AccountTx::LendingBorrowRequest { token_id, .. }
                | AccountTx::LendingRepay { token_id, .. }
                | AccountTx::LendingFund { token_id, .. }
                | AccountTx::LendingRate { token_id, .. }
                | AccountTx::LendingDisburse { token_id, .. }
                | AccountTx::LendingClosePayout { token_id, .. }
                | AccountTx::CreditRequest { token_id, .. } => Some(*token_id),
                AccountTx::LendingCloseRequest { .. } => None,
                _ => continue,
            };
            let entry = &mut requested
                .entry(account_id(&commit.account_id)?)
                .or_default()
                .token_ids;
            if let Some(token) = token {
                entry.insert(token);
            }
        }
    }
    // Ensure committed_available_outbound_capacity can distinguish committed
    // outbound HTLC locks (already reflected in owner_out_capacity) from
    // unsettled paybook obligations not yet on the Account.
    if !requested.is_empty() {
        for (_, entry) in state.paybook.entries.iter() {
            if entry.outbound_settled || entry.secret.is_some() {
                continue;
            }
            let (Some(peer), Some(token)) = (entry.outbound_entity.as_deref(), entry.token_id)
            else {
                continue;
            };
            let peer_id = account_id(peer)?;
            if let Some(req) = requested.get_mut(&peer_id) {
                req.htlc_lock_ids.insert(entry.hashlock.clone());
                if let Ok(token_id) = xln_rscore_engine::TokenId::new(u32::from(token)) {
                    req.token_ids.insert(token_id);
                }
            }
        }
    }
    Ok(requested
        .into_iter()
        .map(|(account_id, request)| {
            (
                account_id,
                xln_rscore_batch::ResidentAccountFinancialViewRequest {
                    auto_rebalance_at: request.auto_rebalance_at,
                    rebalance_policy_tokens: request.rebalance_policy_tokens,
                    token_ids: request.token_ids.into_iter().collect(),
                    htlc_lock_ids: request.htlc_lock_ids.into_iter().collect(),
                    pull_ids: request.pull_ids.into_iter().collect(),
                    order_ids: request.order_ids.into_iter().collect(),
                    dispute: request.dispute,
                    ..Default::default()
                },
            )
        })
        .collect())
}

fn validate_effect_binding(
    account_id: &str,
    state_hash: &[u8; 32],
    evidence: &CommittedFrameEvidence,
) -> Result<(), ResidentEntityError> {
    if evidence.frame.txs.len() != evidence.outputs_by_tx.len() {
        return Err(ResidentEntityError::OutputBinding {
            account_id: account_id.to_string(),
            height: evidence.frame.height,
            txs: evidence.frame.txs.len(),
            rows: evidence.outputs_by_tx.len(),
        });
    }
    if &evidence.state_hash != state_hash {
        return Err(ResidentEntityError::FrameHashMismatch {
            account_id: account_id.to_string(),
            height: evidence.frame.height,
        });
    }
    Ok(())
}

fn ordered_commit(
    account_id: AccountId,
    state_hash: &[u8; 32],
    evidence: &mut CommittedFrameEvidence,
    inbound_position: usize,
) -> Result<OrderedAccountCommit, ResidentEntityError> {
    let account_id = account_text(account_id);
    validate_effect_binding(&account_id, state_hash, evidence)?;
    let transitions = std::mem::take(&mut evidence.frame.txs)
        .into_iter()
        .zip(std::mem::take(&mut evidence.outputs_by_tx))
        .map(|(tx, outputs)| CommittedAccountTransition { tx, outputs })
        .collect();
    Ok(OrderedAccountCommit {
        account_id,
        domain: evidence.domain.clone(),
        committed_via_new_frame: evidence.committed_via_new_frame,
        frame_state_hash: encode_hex_prefixed(state_hash),
        inbound_position,
        frame_height: evidence.frame.height,
        frame_timestamp: evidence.frame.timestamp,
        transitions,
    })
}

fn collect_verdict_commits(
    account_id: AccountId,
    verdict: &mut AccountInputVerdict,
    commits: &mut Vec<OrderedAccountCommit>,
    inbound_position: usize,
) -> Result<(), ResidentEntityError> {
    match verdict {
        AccountInputVerdict::FrameCommitted {
            state_hash,
            committed_frame,
            ..
        }
        | AccountInputVerdict::AckCommitted {
            state_hash,
            committed_frame,
            ..
        } => commits.push(ordered_commit(
            account_id,
            state_hash,
            committed_frame,
            inbound_position,
        )?),
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            // TS applies the ACK half before the peer-frame half.
            collect_verdict_commits(account_id, ack, commits, inbound_position)?;
            collect_verdict_commits(account_id, frame, commits, inbound_position)?;
        }
        _ => {}
    }
    Ok(())
}

fn account_hash_context(account_id: AccountId, phase: &str, height: u64) -> String {
    let account = account_text(account_id);
    let suffix = account
        .get(account.len().saturating_sub(8)..)
        .unwrap_or(&account);
    format!("account:{suffix}:{phase}:{height}")
}

fn dispute_hash_context(account_id: AccountId, phase: &str) -> String {
    let account = account_text(account_id);
    let suffix = account
        .get(account.len().saturating_sub(8)..)
        .unwrap_or(&account);
    format!("account:{suffix}:{phase}")
}

fn append_status_events(target: &mut Vec<EntityFrameEvent>, events: &[String]) {
    target.extend(
        events
            .iter()
            .cloned()
            .map(|message| EntityFrameEvent::Status { message }),
    );
}

fn append_rollback_events(
    target: &mut Vec<EntityFrameEvent>,
    accepted_height: u64,
    rolled_back: Option<xln_rscore_engine::RolledBackProposal>,
) {
    let Some(rolled_back) = rolled_back else {
        return;
    };
    target.push(EntityFrameEvent::Status {
        message: rolled_back.event(),
    });
    target.push(EntityFrameEvent::Status {
        message: format!(
            "📥 Accepted LEFT's frame {accepted_height} (we are RIGHT, deterministic tiebreaker)"
        ),
    });
}

/// A LEFT-WINS collision whose "pending txs" count TS reports from the
/// Account mempool as it stands when that input is applied — including work
/// queued earlier in the same frame. The inbound phase runs before that work,
/// so the fold adds it to `queued`, and the inputs from `range_start` up to
/// `position` count once their own transition has run.
struct CollisionFixup {
    account_id: AccountId,
    range_start: usize,
    position: usize,
    queued: usize,
}

const LEFT_WINS_PREFIX: &str = "📤 LEFT-WINS: Ignored RIGHT's frame ";
const LEFT_PENDING_PREFIX: &str = "⚠️ LEFT has ";

fn apply_collision_fixups(
    events: &mut Vec<EntityFrameEvent>,
    collisions: &[CollisionFixup],
    proposal_tx_origins: &[(String, usize)],
) -> Result<(), ResidentEntityError> {
    if collisions.is_empty() {
        return Ok(());
    }
    let mut origins_by_account = BTreeMap::<AccountId, Vec<usize>>::new();
    for (account, position) in proposal_tx_origins {
        origins_by_account
            .entry(account_id(account)?)
            .or_default()
            .push(*position);
    }
    let mut next_collision = 0;
    let mut index = 0;
    while index < events.len() {
        let is_left_wins = matches!(
            &events[index],
            EntityFrameEvent::Status { message } if message.starts_with(LEFT_WINS_PREFIX)
        );
        if is_left_wins {
            let Some(fixup) = collisions.get(next_collision) else {
                return Err(ResidentEntityError::OperationPlan(
                    "COLLISION_FIXUP_EVENT_WITHOUT_RECORD".into(),
                ));
            };
            next_collision += 1;
            let earlier_forwards =
                origins_by_account
                    .get(&fixup.account_id)
                    .map_or(0, |positions| {
                        positions
                            .iter()
                            .filter(|p| (fixup.range_start..fixup.position).contains(p))
                            .count()
                    });
            let total = fixup.queued + earlier_forwards;
            let has_warning = matches!(
                events.get(index + 1),
                Some(EntityFrameEvent::Status { message }) if message.starts_with(LEFT_PENDING_PREFIX)
            );
            if total > 0 {
                let message = format!(
                    "{LEFT_PENDING_PREFIX}{total} pending txs while waiting for RIGHT's ACK"
                );
                if has_warning {
                    events[index + 1] = EntityFrameEvent::Status { message };
                } else {
                    events.insert(index + 1, EntityFrameEvent::Status { message });
                }
                index += 1;
            }
        }
        index += 1;
    }
    if next_collision != collisions.len() {
        return Err(ResidentEntityError::OperationPlan(
            "COLLISION_FIXUP_RECORD_WITHOUT_EVENT".into(),
        ));
    }
    Ok(())
}

fn append_collision_ignored_events(target: &mut Vec<EntityFrameEvent>, height: u64, queued: usize) {
    target.push(EntityFrameEvent::Status {
        message: format!("📤 LEFT-WINS: Ignored RIGHT's frame {height} (waiting for their ACK)"),
    });
    if queued > 0 {
        target.push(EntityFrameEvent::Status {
            message: format!("⚠️ LEFT has {queued} pending txs while waiting for RIGHT's ACK"),
        });
    }
}

fn collect_verdict_certification(
    account_id: AccountId,
    verdict: &AccountInputVerdict,
    events: &mut Vec<EntityFrameEvent>,
    hashes: &mut Vec<HashToSign>,
    presigned: &mut PresignedManifest,
    collisions: &mut Vec<CollisionFixup>,
    position: usize,
) -> Result<(), ResidentEntityError> {
    match verdict {
        AccountInputVerdict::FrozenDropped { event, .. } => {
            append_status_events(events, std::slice::from_ref(event));
        }
        AccountInputVerdict::AckStale {
            height,
            current_height,
        } => events.push(EntityFrameEvent::Status {
            message: format!("ℹ️ Ignored stale ACK {height} (current={current_height})"),
        }),
        AccountInputVerdict::FrameDuplicate { height, .. } => {
            events.push(EntityFrameEvent::Status {
                message: format!("↩️ Re-sent ACK for duplicate committed frame {height}"),
            });
        }
        AccountInputVerdict::FrameCollisionIgnored { height, queued } => {
            append_collision_ignored_events(events, *height, *queued);
            collisions.push(CollisionFixup {
                account_id,
                range_start: 0,
                position,
                queued: *queued,
            });
        }
        AccountInputVerdict::FrameCommitted {
            height,
            state_hash,
            ack_signature,
            ack_hanko,
            ack_dispute_signature,
            ack_dispute_hanko,
            events: committed_events,
            rolled_back,
            ack_dispute,
            ..
        } => {
            append_rollback_events(events, *height, *rolled_back);
            append_status_events(events, committed_events);
            let counterparty = account_text(account_id);
            let suffix = counterparty
                .get(counterparty.len().saturating_sub(4)..)
                .unwrap_or(&counterparty);
            events.push(EntityFrameEvent::Status {
                message: format!("🤝 Accepted frame {height} from Entity {suffix}"),
            });
            let hash = encode_hex_prefixed(state_hash);
            hashes.push(HashToSign {
                hash: hash.clone(),
                kind: HashType::AccountFrame,
                context: account_hash_context(account_id, "ack", *height),
            });
            if presigned
                .insert(
                    hash.clone(),
                    PresignedManifestEntry::account(*ack_signature, ack_hanko.clone()),
                )
                .is_some()
            {
                return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
            }
            if let Some(dispute) = ack_dispute.as_ref().filter(|draft| draft.hanko.is_none()) {
                let signature =
                    ack_dispute_signature.ok_or_else(|| ResidentEntityError::FrameHash {
                        detail: "ACCOUNT_ACK_DISPUTE_SIGNATURE_MISSING".into(),
                    })?;
                let hanko =
                    ack_dispute_hanko
                        .clone()
                        .ok_or_else(|| ResidentEntityError::FrameHash {
                            detail: "ACCOUNT_ACK_DISPUTE_HANKO_MISSING".into(),
                        })?;
                let hash = encode_hex_prefixed(&dispute.hash);
                hashes.push(HashToSign {
                    hash: hash.clone(),
                    kind: HashType::Dispute,
                    context: dispute_hash_context(account_id, "ack-dispute"),
                });
                if presigned
                    .insert(
                        hash.clone(),
                        PresignedManifestEntry::dispute(signature, hanko),
                    )
                    .is_some()
                {
                    return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
                }
            } else if ack_dispute_signature.is_some() || ack_dispute_hanko.is_some() {
                return Err(ResidentEntityError::FrameHash {
                    detail: "ACCOUNT_ACK_DISPUTE_WITNESS_UNEXPECTED".into(),
                });
            }
        }
        AccountInputVerdict::AckCommitted {
            events: committed_events,
            ..
        }
        | AccountInputVerdict::DisputeApplied {
            events: committed_events,
            ..
        }
        | AccountInputVerdict::BoardHankoRefreshApplied {
            events: committed_events,
        } => append_status_events(events, committed_events),
        AccountInputVerdict::FrameRefused {
            events: refusal_events,
            proof,
            signature,
            head,
            ..
        } => {
            append_status_events(events, refusal_events);
            let hash = encode_hex_prefixed(&proof.hash);
            hashes.push(HashToSign {
                hash: hash.clone(),
                kind: HashType::Dispute,
                context: dispute_hash_context(account_id, "refusal"),
            });
            let hanko = proof.hanko.clone().unwrap_or_default();
            presigned.insert(hash, PresignedManifestEntry::dispute(**signature, hanko));
            if let Some(head) = head {
                let hash = encode_hex_prefixed(&head.state_hash);
                hashes.push(HashToSign {
                    hash: hash.clone(),
                    kind: HashType::AccountFrame,
                    context: account_hash_context(account_id, "ack", head.height),
                });
                let witness = PresignedManifestEntry::account(head.signature, head.hanko.clone());
                presigned.insert(hash, witness);
            }
        }
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            let bundled = is_preserved_bundled_ack(ack)
                && matches!(frame.as_ref(), AccountInputVerdict::FrameRejected { .. });
            if bundled {
                // The event is part of the signed frame, and TS words a bad signature its own way.
                events.push(EntityFrameEvent::Status {
                    message: "❌ Rejected bundled account frame".into(),
                });
            }
            collect_verdict_certification(
                account_id, ack, events, hashes, presigned, collisions, position,
            )?;
            // Alone such a frame leaves no event. TS answers it before it looks for an ACK.
            if let AccountInputVerdict::FrameStale {
                height,
                current_height,
            } = frame.as_ref()
                && height < current_height
            {
                events.push(EntityFrameEvent::Status {
                    message: format!("ℹ️ Ignored stale frame {height} (current={current_height})"),
                });
            }
            if !bundled {
                collect_verdict_certification(
                    account_id, frame, events, hashes, presigned, collisions, position,
                )?;
            }
        }
        _ => {}
    }
    Ok(())
}

type VerdictDisputeFailures<'a> = (
    &'a [(AccountTx, String)],
    &'a [xln_rscore_batch::FailedHtlcLockRow],
);

fn verdict_dispute_failures(verdict: &AccountInputVerdict) -> Option<VerdictDisputeFailures<'_>> {
    match verdict {
        AccountInputVerdict::DisputeApplied {
            failed_direct_payments,
            failed_htlc_locks,
            ..
        } if !failed_direct_payments.is_empty() || !failed_htlc_locks.is_empty() => {
            Some((failed_direct_payments, failed_htlc_locks))
        }
        AccountInputVerdict::AckFrameApplied { ack, .. } => verdict_dispute_failures(ack),
        _ => None,
    }
}

/// A frame that gets an answer of its own: a dispute, a refusal, or failed
/// credit-refused intents whose followups must keep exact positional order.
fn answered_apart(verdict: &AccountInputVerdict) -> bool {
    match verdict {
        AccountInputVerdict::FrameDisputeRequired { .. }
        | AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::FrozenDropped { .. } => true,
        AccountInputVerdict::DisputeApplied { .. } => {
            verdict_dispute_failures(verdict).is_some() || !ended_openings(verdict).is_empty()
        }
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            answered_apart(ack) || answered_apart(frame)
        }
        _ => false,
    }
}

/// The orders that one input ended in its Account.
fn ended_openings(verdict: &AccountInputVerdict) -> Vec<EndedOpening> {
    match verdict {
        AccountInputVerdict::DisputeApplied { ended_openings, .. }
        | AccountInputVerdict::FrameRefused { ended_openings, .. } => ended_openings.clone(),
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            [ended_openings(ack), ended_openings(frame)].concat()
        }
        _ => Vec::new(),
    }
}

/// An order whose lock its Account gave up for good is over in the Entity too.
fn end_openings(
    accounts: &mut ResidentConsensusEngine,
    state: &mut EntityStateSlice,
    account_id: AccountId,
    ended: &[EndedOpening],
) -> Result<(Vec<crate::LocalEntityOutput>, Vec<EntityFrameEvent>), ResidentEntityError> {
    let account = account_text(account_id);
    let (mut outputs, mut events) = (Vec::new(), Vec::new());
    for (order_id, reason) in ended {
        let pull_ids = crate::cross_j::unanswered_pulls(state, order_id);
        let mut is_unanswered = !pull_ids.is_empty();
        if is_unanswered {
            let request = xln_rscore_batch::ResidentAccountFinancialViewRequest {
                pull_ids,
                ..Default::default()
            };
            let views = accounts.local_financial_views(vec![(account_id, request)])?;
            is_unanswered = views.iter().all(|(_, view)| view.pulls.is_empty());
        }
        let account = Some(account.as_str());
        let result = crate::cross_j::end_opening(state, order_id, *reason, account, is_unanswered)?;
        outputs.extend(result.outputs);
        events.extend(result.events);
    }
    Ok((outputs, events))
}

/// Fold such a row alone, so its events and outputs keep their place between
/// those of its neighbours, like one TS transaction after another.
fn isolate_answered_rows(
    applied: &[Option<xln_rscore_batch::AccountInputResult>],
    start: usize,
    len: usize,
) -> Vec<ResidentEntityOperation> {
    let mut ranges = Vec::new();
    let mut open = start;
    for (index, row) in applied.iter().enumerate().skip(start).take(len) {
        if row.as_ref().is_some_and(|row| answered_apart(&row.verdict)) {
            ranges.extend([(open, index - open), (index, 1)]);
            open = index + 1;
        }
    }
    ranges.push((open, start + len - open));
    ranges
        .into_iter()
        .filter(|(_, len)| *len > 0)
        .map(|(start, len)| ResidentEntityOperation::AccountRange { start, len })
        .collect()
}

/// Inputs ran on the Account status from before the frame. When an earlier
/// transaction of the frame froze or reopened the Account of one in this
/// `segment`, it is refused, and all `later` ones that such a change meets
/// leave with it (TS `refuseStatusChange`). An input `refused` beforehand ran
/// on no Account: a freeze drops it, or it is refused here.
fn refuse_input_after_status_change(
    mutations: &[(String, crate::AccountEnvelopeMutation)],
    segment: &[xln_rscore_batch::AccountInputResult],
    later: &[Option<xln_rscore_batch::AccountInputResult>],
    refused: &BTreeMap<u64, String>,
    start: usize,
) -> Result<(), ResidentEntityError> {
    let activity = account_activity(mutations);
    let refusal = |row: &xln_rscore_batch::AccountInputResult| {
        let account = account_text(row.account_id);
        let dropped = matches!(row.verdict, AccountInputVerdict::FrozenDropped { .. });
        let frozen = activity.get(account.as_str()).map(|active| !active);
        match (frozen, refused.get(&row.operation_index)) {
            (Some(true), None) if !dropped => {
                Some(format!("ACCOUNT_AUTHORITY_PREPARED_INPUT_FROZEN:{account}"))
            }
            (Some(false), None) if dropped => {
                Some(format!("ACCOUNT_AUTHORITY_INBOUND_NOT_PREPARED:{account}"))
            }
            (Some(false) | None, Some(detail)) => Some(detail.clone()),
            _ => None,
        }
    };
    let Some((index, detail)) = segment
        .iter()
        .enumerate()
        .find_map(|(index, row)| Some((index, refusal(row)?)))
    else {
        return Ok(());
    };
    let rest = segment[index + 1..].iter().chain(later.iter().flatten());
    let with_rows = rest
        .filter(|row| refusal(row).is_some())
        .map(|row| row.operation_index)
        .chain(refused.keys().copied())
        .map(usize::try_from)
        .collect::<Result<_, _>>()
        .map_err(|_| ResidentEntityError::OperationPlan("ACCOUNT_INDEX_OVERFLOW".into()))?;
    Err(ResidentEntityError::InboundAdmissionRejected {
        row_index: start + index,
        detail,
        with_rows,
    })
}

/// Inputs ran on the Accounts from before the frame, where a sent frame still waited.
fn name_drops_after_dispute_start(
    mutations: &[(String, crate::AccountEnvelopeMutation)],
    segment: &mut [xln_rscore_batch::AccountInputResult],
) {
    for row in segment {
        if let AccountInputVerdict::FrozenDropped {
            event,
            event_after_start,
        } = &mut row.verdict
            && let Some(after_start) = event_after_start.take()
        {
            let account = account_text(row.account_id);
            if mutations
                .iter()
                .any(|(id, mutation)| *id == account && mutation.starts_dispute())
            {
                *event = after_start;
            }
        }
    }
}

fn refusal_output(verdict: &AccountInputVerdict) -> Option<crate::LocalEntityOutput> {
    match verdict {
        AccountInputVerdict::FrameRefused { input, .. } => Some(crate::LocalEntityOutput {
            entity_id: encode_hex_prefixed(&input.envelope.to_entity_id),
            target_signer_id: None,
            entity_txs: vec![crate::LocalEntityOutputTx::AccountInput(input.clone())],
        }),
        AccountInputVerdict::AckFrameApplied { frame, .. } => refusal_output(frame),
        _ => None,
    }
}

fn collect_round_certification(
    inbound: &EntityRoundResult,
    outbound: &EntityRoundResult,
    local_events: Vec<EntityFrameEvent>,
    ended_openings: &mut BTreeMap<AccountId, Vec<EntityFrameEvent>>,
    collisions: &mut Vec<CollisionFixup>,
) -> Result<(Vec<EntityFrameEvent>, Vec<HashToSign>, PresignedManifest), ResidentEntityError> {
    let mut events = Vec::new();
    let mut hashes = Vec::new();
    let mut presigned = PresignedManifest::new();
    for row in &inbound.applied {
        let position = usize::try_from(row.operation_index).map_err(|_| {
            ResidentEntityError::OperationPlan(format!(
                "INBOUND_POSITION_OVERFLOW:{}",
                row.operation_index
            ))
        })?;
        collect_verdict_certification(
            row.account_id,
            &row.verdict,
            &mut events,
            &mut hashes,
            &mut presigned,
            collisions,
            position,
        )?;
    }
    events.extend(local_events);
    for row in &outbound.proposals {
        // What a proposal gave up stands before what it signed.
        events.extend(ended_openings.remove(&row.account_id).unwrap_or_default());
        let Some(proposed) = &row.proposed else {
            continue;
        };
        append_status_events(&mut events, &proposed.events);
        let hash = encode_hex_prefixed(&proposed.state_hash);
        hashes.push(HashToSign {
            hash: hash.clone(),
            kind: HashType::AccountFrame,
            context: account_hash_context(row.account_id, "frame", proposed.frame_height),
        });
        if presigned
            .insert(
                hash.clone(),
                PresignedManifestEntry::account(proposed.signature, proposed.hanko.clone()),
            )
            .is_some()
        {
            return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
        }
        if let Some(dispute) = proposed
            .dispute
            .as_ref()
            .filter(|draft| draft.hanko.is_none())
        {
            let signature =
                proposed
                    .dispute_signature
                    .ok_or_else(|| ResidentEntityError::FrameHash {
                        detail: "ACCOUNT_DISPUTE_SIGNATURE_MISSING".into(),
                    })?;
            let hanko =
                proposed
                    .dispute_hanko
                    .clone()
                    .ok_or_else(|| ResidentEntityError::FrameHash {
                        detail: "ACCOUNT_DISPUTE_HANKO_MISSING".into(),
                    })?;
            let hash = encode_hex_prefixed(&dispute.hash);
            hashes.push(HashToSign {
                hash: hash.clone(),
                kind: HashType::Dispute,
                context: dispute_hash_context(row.account_id, "dispute"),
            });
            if presigned
                .insert(
                    hash.clone(),
                    PresignedManifestEntry::dispute(signature, hanko),
                )
                .is_some()
            {
                return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
            }
        } else if proposed.dispute_signature.is_some() || proposed.dispute_hanko.is_some() {
            return Err(ResidentEntityError::FrameHash {
                detail: "ACCOUNT_DISPUTE_WITNESS_UNEXPECTED".into(),
            });
        }
    }
    Ok((events, hashes, presigned))
}

fn account_input_succeeded(verdict: &AccountInputVerdict) -> bool {
    match verdict {
        AccountInputVerdict::FrameCommitted { .. }
        | AccountInputVerdict::FrameCollisionIgnored { .. }
        | AccountInputVerdict::FrameDuplicate { .. }
        | AccountInputVerdict::FrameStale { .. }
        | AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::AckCommitted { .. }
        | AccountInputVerdict::AckAccepted { .. }
        | AccountInputVerdict::AckStale { .. }
        | AccountInputVerdict::DisputeApplied { .. }
        | AccountInputVerdict::BoardHankoRefreshApplied { .. } => true,
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            (account_input_succeeded(ack) && account_input_succeeded(frame))
                || (is_preserved_bundled_ack(ack)
                    && matches!(frame.as_ref(), AccountInputVerdict::FrameRejected { .. }))
        }
        AccountInputVerdict::FrameDisputeRequired { .. }
        | AccountInputVerdict::FrameRejected { .. }
        | AccountInputVerdict::AckRejected { .. }
        | AccountInputVerdict::AckFrameRejected { .. }
        | AccountInputVerdict::DisputeRejected { .. }
        | AccountInputVerdict::BoardHankoRefreshRejected { .. }
        | AccountInputVerdict::FrozenDropped { .. }
        | AccountInputVerdict::Failed(_) => false,
    }
}

fn schedule_committed_account_work(
    state: &mut EntityStateSlice,
    rows: &[xln_rscore_batch::AccountInputResult],
) -> Result<(), EntityKernelError> {
    if state.hub_rebalance_config.is_none() {
        return Ok(());
    }
    let Some(crontab) = state.crontab.as_mut() else {
        return Ok(());
    };
    if crontab
        .tasks
        .get(&crate::CrontabTaskMethod::HubRebalance)
        .is_some_and(|task| task.last_run >= state.timestamp)
    {
        return Ok(());
    }
    for row in rows {
        if !row.rebalance_work_after_input || !account_input_succeeded(&row.verdict) {
            continue;
        }
        // Readiness belongs to this successful input, not the final Account
        // batch. A later input may clear it; that must not erase the earlier
        // kick. Original row order also owns replacement of the shared hook.
        crate::schedule_hook(
            crontab,
            crate::ScheduledHook {
                id: "hub-rebalance-kick".into(),
                trigger_at: state.timestamp,
                kind: ScheduledHookKind::HubRebalanceKick {
                    reason: "account_frame_committed".into(),
                    counterparty_id: account_text(row.account_id),
                },
            },
        )?;
    }
    Ok(())
}

/// A refused peer frame names its own input, so only that input is dropped.
fn inbound_transition_error(error: EntityKernelError) -> ResidentEntityError {
    match error {
        EntityKernelError::RejectedInboundFrame { position, detail } => {
            ResidentEntityError::InboundAdmissionRejected {
                row_index: position,
                detail,
                with_rows: Vec::new(),
            }
        }
        error => ResidentEntityError::Entity(error),
    }
}

fn ordered_commits(
    inbound: &mut EntityRoundResult,
) -> Result<Vec<OrderedAccountCommit>, ResidentEntityError> {
    let mut commits = Vec::new();
    for row in &mut inbound.applied {
        let inbound_position = usize::try_from(row.operation_index).map_err(|_| {
            ResidentEntityError::OperationPlan(format!(
                "INBOUND_POSITION_OVERFLOW:{}",
                row.operation_index
            ))
        })?;
        collect_verdict_commits(
            row.account_id,
            &mut row.verdict,
            &mut commits,
            inbound_position,
        )?;
    }
    Ok(commits)
}

#[derive(Clone, Copy)]
enum AdmissionOwner {
    Local(usize),
    Inbound(usize),
}

#[derive(Default)]
struct EntityTransitionAccumulator {
    frozen: crate::kernel::FrozenAccounts,
    /// Writable shells in the current TS candidate with no explicit admission.
    unadmitted_writes: Vec<AccountId>,
    admission_owners: BTreeMap<String, Vec<Option<AdmissionOwner>>>,
    account_creates: Vec<AccountSeed>,
    proposal_work: Vec<AccountProposalWork>,
    proposal_origins: Vec<(String, usize)>,
    proposal_tx_origins: Vec<(String, usize)>,
    outputs: Vec<EntityKernelOutput>,
    local_events: Vec<crate::EntityFrameEvent>,
    non_mutating_wake_targets: Vec<String>,
    routed_entity_outputs: Vec<crate::LocalEntityOutput>,
    j_outputs: Vec<crate::EntityJOutput>,
    local_hashes_to_sign: Vec<crate::HashToSign>,
    account_envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
    paybook_changes: PaybookChanges,
    orderbook_deltas: Vec<crate::swapbook::SameJOutputDelta>,
}

impl EntityTransitionAccumulator {
    fn project(&self, views: &mut BTreeMap<String, LocalAccountFinancialView>) {
        project_frame_work(views, &self.account_envelope_mutations, &self.proposal_work);
    }

    // Only admitted work can claim an explicit storage position or count in a LEFT-WINS event.
    fn stage_local_work(
        &mut self,
        accounts: &mut ResidentConsensusEngine,
        next: &mut crate::kernel::EntityTransitionResult,
        operation_index: usize,
        new_candidate: bool,
    ) -> Result<(), ResidentEntityError> {
        // An atomic command snapshots the preceding candidate. Its explicit
        // storageChanges survive, but its writable shells become the new base.
        if new_candidate {
            self.unadmitted_writes.clear();
        }
        if next.proposal_work.is_empty() {
            return Ok(());
        }
        let mut requests = Vec::new();
        for work in &mut next.proposal_work {
            let id = account_id(&work.account_id)?;
            let staged = self
                .proposal_work
                .iter()
                .find(|prior| prior.account_id == work.account_id)
                .map_or(&[][..], |prior| prior.txs.as_slice());
            requests.push((id, (staged.to_vec(), std::mem::take(&mut work.txs))));
        }
        let mut planned = accounts
            .plan_local_admissions(
                requests,
                self.account_creates.iter().chain(&next.account_creates),
            )
            .map_err(|error| match error {
                BatchError::AccountMempoolAdmissionRejected {
                    account_id,
                    tx_index,
                    maximum,
                } => ResidentEntityError::LocalCommandRejected {
                    operation_index,
                    kind: "accountInput",
                    detail: format!(
                        "ACCOUNT_MEMPOOL_ADMISSION_REJECTED:{account_id}:{tx_index}:{maximum}"
                    ),
                },
                error => ResidentEntityError::Account(error),
            })?;
        for work in &mut next.proposal_work {
            let id = account_id(&work.account_id)?;
            work.txs = planned
                .remove(&id)
                .ok_or(BatchError::CandidateAccountNotFound(id))?;
            // tx-effects.ts claims the active Account before checking admission.
            if work.txs.is_empty() {
                self.unadmitted_writes.push(id);
            }
        }
        for (earlier, _) in &mut next.resends {
            *earlier = next
                .proposal_work
                .iter()
                .take(*earlier)
                .filter(|work| !work.txs.is_empty())
                .count();
        }
        next.proposal_work.retain(|work| !work.txs.is_empty());
        Ok(())
    }

    fn merge(
        &mut self,
        next: crate::kernel::EntityTransitionResult,
        operation: Option<usize>,
    ) -> EntityStateSlice {
        let mut inbound_owners = BTreeMap::<&str, Vec<usize>>::new();
        for (account, position) in &next.proposal_tx_origins {
            inbound_owners.entry(account).or_default().push(*position);
        }
        for work in &next.proposal_work {
            let owners = self
                .admission_owners
                .entry(work.account_id.clone())
                .or_default();
            for index in 0..work.txs.len() {
                owners.push(operation.map(AdmissionOwner::Local).or_else(|| {
                    inbound_owners
                        .get(work.account_id.as_str())
                        .and_then(|rows| rows.get(index))
                        .copied()
                        .map(AdmissionOwner::Inbound)
                }));
            }
        }
        let crate::kernel::EntityTransitionResult {
            state,
            mut account_creates,
            proposal_work,
            mut proposal_origins,
            mut proposal_tx_origins,
            mut outputs,
            mut local_events,
            mut non_mutating_wake_targets,
            mut routed_entity_outputs,
            mut j_outputs,
            mut local_hashes_to_sign,
            mut account_envelope_mutations,
            paybook_changes,
            mut orderbook_deltas,
            // The operation took them already: only it knows their place among the touches.
            resends: _,
        } = next;
        self.frozen.observe(&account_envelope_mutations);
        self.account_creates.append(&mut account_creates);
        merge_proposal_work(&mut self.proposal_work, proposal_work);
        self.proposal_origins.append(&mut proposal_origins);
        self.proposal_tx_origins.append(&mut proposal_tx_origins);
        self.outputs.append(&mut outputs);
        self.local_events.append(&mut local_events);
        self.non_mutating_wake_targets
            .append(&mut non_mutating_wake_targets);
        self.routed_entity_outputs
            .append(&mut routed_entity_outputs);
        self.j_outputs.append(&mut j_outputs);
        self.local_hashes_to_sign.append(&mut local_hashes_to_sign);
        self.account_envelope_mutations
            .append(&mut account_envelope_mutations);
        self.paybook_changes = paybook_changes;
        self.orderbook_deltas.append(&mut orderbook_deltas);
        state
    }
}

fn account_activity(
    mutations: &[(String, crate::AccountEnvelopeMutation)],
) -> BTreeMap<&str, bool> {
    mutations
        .iter()
        .filter_map(|(id, mutation)| Some((id.as_str(), mutation.active()?)))
        .collect()
}

fn orderbook_capacity(
    accounts: &mut ResidentConsensusEngine,
    kernel: &crate::kernel::EntityTransitionResult,
    debits: &mut crate::swapbook::OrderbookDebits,
) -> Result<crate::OrderbookCapacity, ResidentEntityError> {
    let requested = crate::swapbook::collect_orderbook_capacity_targets(
        kernel.state.orderbook.as_ref(),
        &kernel.orderbook_deltas,
        debits,
    )?;
    if requested.is_empty() {
        return Ok(crate::OrderbookCapacity::new());
    }
    let requests = requested
        .into_iter()
        .map(|(account, tokens)| {
            Ok((
                account_id(&account)?,
                xln_rscore_batch::ResidentAccountFinancialViewRequest {
                    token_ids: tokens
                        .into_iter()
                        .map(xln_rscore_engine::TokenId::new)
                        .collect::<Result<_, _>>()
                        .map_err(|_| EntityKernelError::orderbook("ORDERBOOK_TOKEN_INVALID"))?,
                    ..Default::default()
                },
            ))
        })
        .collect::<Result<Vec<_>, ResidentEntityError>>()?;
    // Account envelopes are committed after the mixed book stage. Match against
    // the effective lifecycle of this frame, including a just-finalized J range.
    let activity = account_activity(&kernel.account_envelope_mutations);
    // Read the finalized post-inbound Delta perspective, exactly as TS does.
    let mut capacity = accounts
        .local_financial_views(requests)?
        .into_iter()
        .flat_map(|(account, view)| {
            let account = account_text(account);
            let active = activity
                .get(account.as_str())
                .copied()
                .unwrap_or(view.active);
            debits.observe_account(
                &account,
                active,
                view.settlement_transition_pending,
                view.pending_debit_tokens,
            );
            let queued = view.queued_debits;
            view.owner_out_capacity
                .into_iter()
                .map(move |(token, amount)| {
                    let available = amount - queued.get(&token).cloned().unwrap_or_default();
                    ((account.clone(), u32::from(token.get())), available)
                })
        })
        .collect();
    debits.observe_staged(&mut capacity, &kernel.state, kernel.proposal_work.iter());
    Ok(capacity)
}

/// `opened` are the Accounts that this frame opened so far: the workers do not hold them yet.
#[expect(
    clippy::too_many_arguments,
    reason = "every source of a frame view is named at the call"
)]
fn local_account_views(
    accounts: &mut ResidentConsensusEngine,
    opened: &[AccountSeed],
    state: &EntityStateSlice,
    local_txs: &[crate::AdmittedLocalEntityTx],
    commits: &[OrderedAccountCommit],
    unsafe_frames: &[UnsafeAccountFrame],
    prior_mutations: &[(String, crate::AccountEnvelopeMutation)],
    pre_stage1_outbound_locks: &BTreeMap<String, BTreeSet<String>>,
    context: &DeterministicContext,
) -> Result<BTreeMap<String, LocalAccountFinancialView>, ResidentEntityError> {
    let opened = opened
        .iter()
        .map(|seed| (seed.account_id, seed))
        .collect::<BTreeMap<_, _>>();
    let holds = |id| accounts.contains_account(id) || opened.contains_key(&id);
    let mut financial = Vec::new();
    let mut cross_jurisdiction = Vec::new();
    let mut batch_reads = BatchReads::default();
    for admitted in local_txs {
        collect_account_view_txs(
            state,
            &admitted.tx,
            true,
            &mut financial,
            &mut cross_jurisdiction,
            &mut batch_reads,
        )?;
    }
    let mut requests = local_financial_view_requests(state, &financial, commits, context)?;
    // Earlier local operations can introduce a shadow token before the
    // Account worker receives its first envelope write in the outbound stage.
    for (id, view) in &mut requests {
        if view.auto_rebalance_at.is_none() || prior_mutations.is_empty() {
            continue;
        }
        let account = account_text(*id);
        for (peer, mutation) in prior_mutations {
            if peer == &account
                && let crate::AccountEnvelopeMutation::SetRebalancePolicy { token_id, .. } =
                    mutation
            {
                view.rebalance_policy_tokens.push(*token_id);
            }
        }
    }
    if let Some(book) = &state.lending {
        use crate::lendbook::state::{number, text};
        for (_, position) in &book.savings {
            if matches!(text(position, "status")?, "open" | "queued") {
                let id = account_id(text(position, "lenderEntityId")?)?;
                let Some(token) =
                    crate::lendbook::state::account_token(number(position, "tokenId")?)
                else {
                    continue;
                };
                if let Some((_, request)) = requests.iter_mut().find(|(key, _)| *key == id) {
                    if !request.token_ids.contains(&token) {
                        request.token_ids.push(token);
                    }
                } else {
                    requests.push((
                        id,
                        xln_rscore_batch::ResidentAccountFinancialViewRequest {
                            token_ids: vec![token],
                            ..Default::default()
                        },
                    ));
                }
            }
        }
    }
    let mut positions = requests
        .iter()
        .enumerate()
        .map(|(index, (account, _))| (*account, index))
        .collect::<BTreeMap<_, _>>();
    if batch_reads.all_deltas {
        for account in state.known_accounts.iter() {
            let id = account_id(account)?;
            if !holds(id) {
                continue;
            }
            if let Some(index) = positions.get(&id).copied() {
                requests[index].1.all_delta_token_ids = true;
            } else {
                positions.insert(id, requests.len());
                requests.push((
                    id,
                    xln_rscore_batch::ResidentAccountFinancialViewRequest {
                        all_delta_token_ids: true,
                        ..Default::default()
                    },
                ));
            }
        }
    }
    for (account, requested) in unsafe_account_view_requests(unsafe_frames) {
        let view = if let Some(index) = positions.get(&account).copied() {
            &mut requests[index].1
        } else {
            positions.insert(account, requests.len());
            requests.push((account, Default::default()));
            &mut requests.last_mut().expect("inserted unsafe request").1
        };
        view.htlc_lock_ids.extend(requested.htlc_lock_ids);
        view.htlc_lock_ids.sort();
        view.htlc_lock_ids.dedup();
        view.dispute = true;
    }
    // Profile consent reads the committed height and domain of one named peer.
    for account in batch_reads.profile_accounts {
        if holds(account) {
            let index = *positions.entry(account).or_insert_with(|| {
                requests.push((account, Default::default()));
                requests.len() - 1
            });
            requests[index].1.dispute = true;
        }
    }
    if batch_reads.advertised {
        let mut advertised = accounts.active_public_pinned_accounts().clone();
        advertised.extend(opened.keys());
        for (peer, mutation) in prior_mutations {
            if matches!(mutation, crate::AccountEnvelopeMutation::PinPublicAccount) {
                advertised.insert(account_id(peer)?);
            }
        }
        for account in advertised {
            positions.entry(account).or_insert_with(|| {
                requests.push((account, Default::default()));
                requests.len() - 1
            });
        }
    }
    // A deposit reads whether the peer signed this Account with this token.
    for account in batch_reads
        .funded_accounts
        .into_iter()
        .map(AccountId::from_bytes)
    {
        if holds(account) {
            let index = *positions.entry(account).or_insert_with(|| {
                requests.push((account, Default::default()));
                requests.len() - 1
            });
            requests[index].1.dispute = true;
            requests[index].1.all_delta_token_ids = true;
        }
    }
    // What the chain refuses of a waiting batch depends on the Account that it names.
    if batch_reads.queue {
        let lane = state.j_batch_state.iter();
        let batches = lane.flat_map(|lane| {
            let sent = lane.sent_batch.iter().map(|sent| &sent.batch);
            std::iter::once(&lane.batch)
                .chain(&lane.recovery_batches)
                .chain(sent)
        });
        batch_reads
            .accounts
            .extend(batches.flat_map(crate::j_batch::recovery::recovery_accounts));
    }
    for account in batch_reads.accounts.into_iter().map(AccountId::from_bytes) {
        if !holds(account) {
            continue;
        }
        let index = *positions.entry(account).or_insert_with(|| {
            requests.push((account, Default::default()));
            requests.len() - 1
        });
        requests[index].1.dispute = true;
    }
    for request in
        crate::cross_j::cross_jurisdiction_account_view_requests(state, &cross_jurisdiction)?
    {
        let account = account_id(&request.account_id)?;
        let view = if let Some(index) = positions.get(&account).copied() {
            &mut requests[index].1
        } else {
            positions.insert(account, requests.len());
            requests.push((account, Default::default()));
            &mut requests.last_mut().expect("inserted request").1
        };
        view.pull_ids.extend(request.pull_ids);
        view.order_ids.extend(request.order_ids);
        view.pull_locks.extend(request.pull_locks);
        view.dispute |= request.dispute;
    }
    if requests.is_empty() {
        return Ok(BTreeMap::new());
    }
    for (account, request) in &mut requests {
        if let Some(pre_locks) = pre_stage1_outbound_locks.get(&account_text(*account)) {
            request.htlc_lock_ids.extend(pre_locks.iter().cloned());
            request.htlc_lock_ids.sort();
            request.htlc_lock_ids.dedup();
        }
    }
    let (new, committed): (Vec<_>, Vec<_>) = requests
        .into_iter()
        .partition(|(account, _)| opened.contains_key(account));
    let mut views: BTreeMap<String, LocalAccountFinancialView> = accounts
        .local_financial_views(committed)?
        .into_iter()
        .map(|(account_id, view)| {
            (
                account_text(account_id),
                LocalAccountFinancialView::from(view),
            )
        })
        .collect();
    for (account, _) in new {
        views.insert(
            account_text(account),
            LocalAccountFinancialView::of_opened(opened[&account])?,
        );
    }
    for (peer, pre_locks) in pre_stage1_outbound_locks {
        if let Some(view) = views.get_mut(peer) {
            for lock_id in pre_locks {
                if !view
                    .htlc_locks
                    .keys()
                    .any(|key| key.eq_ignore_ascii_case(lock_id))
                {
                    view.stage1_settled_outbound_lock_ids
                        .insert(lock_id.clone());
                }
            }
        }
    }
    Ok(views)
}

/// The Account views that `txs` read after everything the frame did so far.
fn frame_views(
    accounts: &mut ResidentConsensusEngine,
    kernel: &crate::kernel::EntityTransitionResult,
    txs: &[crate::AdmittedLocalEntityTx],
    context: &DeterministicContext,
) -> Result<BTreeMap<String, LocalAccountFinancialView>, ResidentEntityError> {
    let mut views = local_account_views(
        accounts,
        &kernel.account_creates,
        &kernel.state,
        txs,
        &[],
        &[],
        &kernel.account_envelope_mutations,
        &BTreeMap::new(),
        context,
    )?;
    project_frame_work(
        &mut views,
        &kernel.account_envelope_mutations,
        &kernel.proposal_work,
    );
    Ok(views)
}

fn queues_settlement(work: &[AccountProposalWork], counterparty: &str) -> bool {
    let mut own = work.iter().filter(|work| work.account_id == counterparty);
    own.any(|work| {
        let mut txs = work.txs.iter();
        txs.any(|tx| matches!(tx, AccountTx::SettleTransition { .. }))
    })
}

/// Later work of a frame reads each Account as the earlier work left it.
fn project_frame_work(
    views: &mut BTreeMap<String, LocalAccountFinancialView>,
    mutations: &[(String, crate::AccountEnvelopeMutation)],
    queued: &[AccountProposalWork],
) {
    for (account, mutation) in mutations {
        if let Some(view) = views.get_mut(account) {
            mutation.project(view);
        }
    }
    for work in queued {
        if let Some(view) = views.get_mut(&work.account_id) {
            work.txs.iter().for_each(|tx| view.stage(tx));
        }
    }
}

/// What the batch commands of one operation read beside their own payload.
#[derive(Default)]
struct BatchReads {
    all_deltas: bool,
    profile_accounts: BTreeSet<AccountId>,
    /// An opening counts the Accounts that the signed profile may name already.
    advertised: bool,
    /// A broadcast, an abort or a clear judges every operation that waits.
    queue: bool,
    /// Accounts of the settlements and deposits that this operation queues itself.
    accounts: BTreeSet<[u8; 32]>,
    /// Peers whose signed Account a deposit needs.
    funded_accounts: BTreeSet<[u8; 32]>,
}

/// Collect only the point-read plans needed by financial transactions that
/// may execute in this Entity transition. `Propose`/`Vote` remain the sole
/// authority decision in `apply_local_entity_control_tx`; looking through
/// their action here neither approves nor mutates anything. It only prevents
/// an approved transaction from reaching financial apply with an empty
/// Account view set.
fn collect_account_view_txs(
    state: &EntityStateSlice,
    tx: &crate::LocalEntityTx,
    strict: bool,
    financial: &mut Vec<LocalEntityFinancialTx>,
    cross_jurisdiction: &mut Vec<crate::CanonicalEntityTx>,
    batch_reads: &mut BatchReads,
) -> Result<(), ResidentEntityError> {
    match tx {
        crate::LocalEntityTx::Financial(tx) => {
            if let LocalEntityFinancialTx::QuoteBackedR2c(deposit) = tx {
                batch_reads.funded_accounts.insert(deposit.counterparty);
            }
            if let LocalEntityFinancialTx::OpenAccount(open) = tx {
                batch_reads.advertised |= open.pin_public;
            }
            if let LocalEntityFinancialTx::SettleExecute(settle) = tx {
                let peer = account_id(&settle.counterparty_entity_id)?;
                batch_reads.accounts.insert(*peer.as_bytes());
            }
            financial.push(tx.clone());
        }
        crate::LocalEntityTx::CrossJurisdiction(tx) => cross_jurisdiction.push(tx.clone()),
        crate::LocalEntityTx::RuntimeOutput(output) => {
            for nested in &output.entity_txs {
                match crate::decode_local_entity_tx(nested) {
                    Ok(Some(nested)) => collect_account_view_txs(
                        state,
                        &nested,
                        strict,
                        financial,
                        cross_jurisdiction,
                        batch_reads,
                    )?,
                    Ok(None) => {}
                    Err(error) if strict => return Err(error.into()),
                    // A proposal that has not reached threshold is allowed to
                    // retain an action that will fail only if later executed.
                    // View planning must not make that speculative action fail
                    // earlier than the canonical control transition.
                    Err(_) => {}
                }
            }
        }
        crate::LocalEntityTx::Control(control) => {
            match control {
                crate::LocalEntityControlTx::ProfileUpdate(update) => {
                    if let Some(pin) = &update.pin_public_account
                        && let Ok(account) = account_id(pin)
                    {
                        batch_reads.profile_accounts.insert(account);
                    }
                }
                crate::LocalEntityControlTx::SetHubConfig(_) => batch_reads.all_deltas = true,
                crate::LocalEntityControlTx::JAbortSentBatch { .. }
                | crate::LocalEntityControlTx::JClearBatch { .. } => {
                    batch_reads.all_deltas = true;
                    batch_reads.queue = true;
                }
                crate::LocalEntityControlTx::JBroadcast { .. } => batch_reads.queue = true,
                crate::LocalEntityControlTx::R2c {
                    receiving_entity,
                    counterparty,
                    ..
                } => {
                    batch_reads.accounts.insert(*counterparty);
                    batch_reads.funded_accounts.insert(*counterparty);
                    batch_reads.accounts.extend(*receiving_entity);
                }
                _ => {}
            }
            let action = match control {
                crate::LocalEntityControlTx::Propose(proposal) => Some(&proposal.action),
                crate::LocalEntityControlTx::Vote(vote)
                    if vote.choice == crate::EntityVoteChoice::Yes =>
                {
                    state
                        .proposals
                        .get(&vote.proposal_id)
                        .map(|proposal| &proposal.action)
                }
                _ => None,
            };
            if let Some(action) = action
                && let Ok(approved) = crate::proposal::decode_approved_entity_txs(action)
            {
                for approved in &approved {
                    collect_account_view_txs(
                        state,
                        approved,
                        false,
                        financial,
                        cross_jurisdiction,
                        batch_reads,
                    )?;
                }
            }
        }
    }
    Ok(())
}

/// The Account stage drops a queued Hanko that a peer frame outran; only the
/// Entity quorum can sign the same workspace at the new nonce.
///
/// Parity target: `refreshStaleUncommittedSettlementHankos`
/// (core/entity/consensus/frame/application.ts).
fn approve_stale_settlement_hankos_again(
    state: &mut EntityStateSlice,
    stale: &[(AccountId, String)],
) -> Result<(), ResidentEntityError> {
    for (account_id, workspace_hash) in stale {
        let account = account_text(*account_id);
        let approval = CanonicalValue::String(workspace_hash.clone());
        let deferred = state
            .deferred_account_proposals
            .get_or_insert_with(crate::EntityCanonicalCollection::empty);
        if deferred
            .get(&account)
            .is_some_and(|existing| *existing != approval)
        {
            return Err(EntityKernelError::local(
                "settle_approve",
                format!("SETTLEMENT_REFRESH_DEFERRED_CONFLICT:{account}:{workspace_hash}"),
            )
            .into());
        }
        deferred.insert(account, approval)?;
    }
    Ok(())
}

/// A signature must cover the proof after this frame's runnable work drains.
fn materialize_deferred_settlement_approvals(
    accounts: &mut ResidentConsensusEngine,
    state: &mut EntityStateSlice,
    staged: &[AccountProposalWork],
    siblings: &[crate::CrossJOpeningSiblingEntityView],
    events: &mut Vec<EntityFrameEvent>,
    hashes: &mut Vec<HashToSign>,
) -> Result<Vec<xln_rscore_batch::PendingSettlementHankoDraft>, ResidentEntityError> {
    let Some(deferred) = state.deferred_account_proposals.as_ref() else {
        return Ok(Vec::new());
    };
    let approvals = deferred
        .text_entries()?
        .into_iter()
        .map(|(account, value)| {
            let CanonicalValue::String(workspace_hash) = value else {
                return Err(EntityKernelError::local(
                    "settle_approve",
                    "SETTLEMENT_DEFERRED_HASH_INVALID",
                )
                .into());
            };
            Ok((account_id(&account)?, workspace_hash))
        })
        .collect::<Result<Vec<_>, ResidentEntityError>>()?;
    let queued = |id| {
        let peer = account_text(id);
        staged
            .iter()
            .find(|work| work.account_id == peer)
            .map_or(&[][..], |work| work.txs.as_slice())
    };
    let accounts_only = approvals
        .iter()
        .map(|(id, _)| (*id, xln_rscore_batch::cross_j_leg_txs(queued(*id))))
        .collect();
    let views = accounts.cross_j_opening_account_views(accounts_only)?;
    let requests = approvals
        .into_iter()
        .zip(&views)
        .map(|((id, hash), view)| {
            let selection = crate::select_cross_j_opening_proposal(
                &state.entity_id,
                state.cross_jurisdiction_swaps.as_ref(),
                view,
                siblings,
                state.timestamp,
            )?;
            let held_orders = match selection {
                crate::CrossJOpeningProposalSelection::Wait { held_orders } => held_orders,
                _ => BTreeSet::new(),
            };
            let queue = xln_rscore_batch::SettlementQueue {
                staged: queued(id).to_vec(),
                held_orders,
                timestamp: state.timestamp,
            };
            Ok((id, (hash, Some(queue))))
        })
        .collect::<Result<Vec<_>, ResidentEntityError>>()?;
    let dispositions = accounts.deferred_settlement_approvals(requests)?;
    let mut ready = Vec::new();
    for disposition in dispositions {
        match disposition {
            xln_rscore_batch::DeferredSettlementApproval::Wait { .. } => {}
            xln_rscore_batch::DeferredSettlementApproval::Invalid { account_id } => {
                let account = account_text(account_id);
                state
                    .deferred_account_proposals
                    .as_mut()
                    .expect("deferred collection exists")
                    .remove(&account)?;
                events.push(EntityFrameEvent::Status {
                    message: "⚠️ Settlement approval expired because the workspace changed".into(),
                });
            }
            xln_rscore_batch::DeferredSettlementApproval::Ready(pending) => {
                let account = account_text(pending.account_id);
                let suffix = account
                    .get(account.len().saturating_sub(8)..)
                    .unwrap_or(&account);
                if let Some(hash) = pending.draft.settlement_hash {
                    hashes.push(HashToSign {
                        hash: encode_hex_prefixed(&hash),
                        kind: HashType::Settlement,
                        context: format!(
                            "settlement:{suffix}:nonce:{}",
                            pending.draft.settlement_nonce
                        ),
                    });
                }
                if let Some(hash) = pending.draft.dispute_hash {
                    hashes.push(HashToSign {
                        hash: encode_hex_prefixed(&hash),
                        kind: HashType::Dispute,
                        context: format!(
                            "settlement:{suffix}:post-dispute:nonce:{}",
                            pending.draft.proof_nonce
                        ),
                    });
                }
                state
                    .deferred_account_proposals
                    .as_mut()
                    .expect("deferred collection exists")
                    .remove(&account)?;
                ready.push(*pending);
            }
        }
    }
    Ok(ready)
}

#[derive(Default)]
struct ScheduledWakeResult {
    commands: Vec<SchedulerCommand>,
    envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
    events: Vec<EntityFrameEvent>,
}

fn is_scheduled_collective_output(owner: &str, output: &crate::LocalEntityOutput) -> bool {
    output.entity_id.eq_ignore_ascii_case(owner)
        && !output.entity_txs.is_empty()
        && output.entity_txs.iter().all(|tx| {
            let crate::LocalEntityOutputTx::Projected(tx) = tx else {
                return false;
            };
            !crate::is_individual_entity_command_tx_kind(tx.kind)
                && !matches!(
                    tx.kind,
                    crate::EntityTxKind::AccountInput
                        | crate::EntityTxKind::EntityCommand
                        | crate::EntityTxKind::JEvent
                        | crate::EntityTxKind::ProposeAccountsNow
                        | crate::EntityTxKind::RuntimeOutput
                        | crate::EntityTxKind::ScheduledWake
                )
        })
}

fn append_scheduled_dispute_outputs(
    state: &EntityStateSlice,
    commands: &[SchedulerCommand],
    outputs: &mut Vec<crate::LocalEntityOutput>,
) -> Result<(), EntityKernelError> {
    let mut entity_txs = Vec::new();
    let mut broadcast = false;
    for command in commands {
        match command {
            SchedulerCommand::AutoFinalizeDispute {
                counterparty_entity_id,
            } => {
                entity_txs.push(crate::LocalEntityOutputTx::Projected(
                    crate::CanonicalEntityTx::from_frame_projection(
                        crate::EntityTxKind::DisputeFinalize,
                        CanonicalValue::Object(vec![
                            (
                                "counterpartyEntityId".into(),
                                CanonicalValue::String(counterparty_entity_id.clone()),
                            ),
                            (
                                "description".into(),
                                CanonicalValue::String("auto-finalize-after-timeout".into()),
                            ),
                        ]),
                    )
                    .map_err(|error| {
                        EntityKernelError::local("scheduledWake", error.to_string())
                    })?,
                ));
                broadcast = true;
            }
            SchedulerCommand::BroadcastQueuedDisputeFinalization
            | SchedulerCommand::PrepareDisputes { .. } => broadcast = true,
            // Resident admission already applied the cross-j collective action
            // in this frame, before dispatching the canonical Book jobs.
            SchedulerCommand::ProcessHtlcTimeouts { .. }
            | SchedulerCommand::DeferSecretAck { .. }
            | SchedulerCommand::SettleOverdueLending { .. }
            | SchedulerCommand::CrossJOrderbookSweep { .. }
            | SchedulerCommand::HubRebalance => {}
        }
    }
    if broadcast {
        entity_txs.push(crate::LocalEntityOutputTx::Projected(
            crate::j_batch::broadcast::automatic()?,
        ));
    }
    if !entity_txs.is_empty() {
        outputs.push(crate::LocalEntityOutput {
            entity_id: state.entity_id.clone(),
            target_signer_id: None,
            entity_txs,
        });
    }
    Ok(())
}

/// All due work shares one draft, so it shares one trailing broadcast. Two of
/// them, or one behind a pending sent batch, reject the wake itself: its hooks
/// never fire, and a peer that times two deadlines together blocks every later
/// dispute start and finalization of this Entity.
fn share_one_trailing_broadcast(
    state: &mut EntityStateSlice,
    txs: &mut Vec<crate::AdmittedLocalEntityTx>,
    manual_broadcast_in_input: bool,
) {
    let broadcasts = |tx: &crate::AdmittedLocalEntityTx| {
        matches!(
            tx.tx,
            crate::LocalEntityTx::Control(crate::LocalEntityControlTx::JBroadcast { .. })
        )
    };
    // The rebalancing of a Hub asks for its deposits too, and that send also takes the dispute work.
    let explicit =
        |tx: &&crate::AdmittedLocalEntityTx| crate::j_batch::broadcast::is_explicit(&tx.tx);
    let requested = || txs.iter().filter(|tx| broadcasts(tx));
    let Some(shared) = requested()
        .find(explicit)
        .or_else(|| requested().next())
        .cloned()
    else {
        return;
    };
    txs.retain(|tx| !broadcasts(tx));
    if manual_broadcast_in_input {
        return;
    }
    match state.j_batch_state.as_mut() {
        Some(batch) if batch.sent_batch.is_some() => batch.auto_broadcast_draft = true,
        _ => txs.push(shared),
    }
}

fn scheduled_collective_txs(
    state: &EntityStateSlice,
    request: &ResidentEntityRequest,
    outputs: &mut Vec<crate::LocalEntityOutput>,
) -> Result<Vec<crate::AdmittedLocalEntityTx>, ResidentEntityError> {
    let mut approved = Vec::new();
    let mut external = Vec::new();
    for output in std::mem::take(outputs) {
        if !is_scheduled_collective_output(&state.entity_id, &output) {
            external.push(output);
            continue;
        }
        for tx in output.entity_txs {
            let crate::LocalEntityOutputTx::Projected(tx) = tx else {
                unreachable!("collective output classification excludes AccountInput");
            };
            approved.push(crate::decode_local_entity_tx(&tx)?.ok_or_else(|| {
                EntityKernelError::local(
                    "scheduledWake",
                    format!("ENTITY_TX_NATIVE_UNSUPPORTED:{}", tx.kind.as_str()),
                )
            })?);
        }
    }
    *outputs = external;
    if approved.is_empty() {
        return Ok(Vec::new());
    }
    let board_epoch = match request.local_certified_board_authority {
        xln_rscore_batch::AccountInputBoardAuthority::Lazy => 0,
        xln_rscore_batch::AccountInputBoardAuthority::Certified(authority) => {
            state
                .certified_board_state
                .as_ref()
                .and_then(|registry| registry.resolve(&authority.entity_id))
                .ok_or_else(|| {
                    EntityKernelError::local("scheduledWake", "CERTIFIED_BOARD_RECORD_REQUIRED")
                })?
                .board_epoch
        }
        xln_rscore_batch::AccountInputBoardAuthority::Unresolved => {
            return Err(
                EntityKernelError::local("scheduledWake", "BOARD_AUTHORITY_UNRESOLVED").into(),
            );
        }
    };
    // The certified, due scheduledWake authorizes only its own all-collective
    // outputs. They execute in this signed frame, without a new command nonce;
    // routing JBroadcast through Runtime instead creates a stale extra frame.
    Ok(approved
        .into_iter()
        .map(|tx| crate::AdmittedLocalEntityTx {
            signer_id: request.expected_proposer_signer_id.clone(),
            board_epoch,
            tx,
        })
        .collect())
}

// The Account stage has already removed these locks. Their Paybook receipts
// still belong to the corresponding ordered Account commits after the wake.
fn collect_committed_secrets<'a>(
    account: AccountId,
    verdict: &'a AccountInputVerdict,
    settled: &mut BTreeSet<(AccountId, &'a str)>,
) {
    match verdict {
        AccountInputVerdict::AckCommitted {
            committed_frame, ..
        }
        | AccountInputVerdict::FrameCommitted {
            committed_frame, ..
        } => {
            for output in committed_frame.outputs_by_tx.iter().flatten() {
                if let xln_rscore_engine::AccountOutput::HtlcSecret { hashlock, .. } = output {
                    settled.insert((account, hashlock.as_str()));
                }
            }
        }
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            collect_committed_secrets(account, ack, settled);
            collect_committed_secrets(account, frame, settled);
        }
        _ => {}
    }
}

fn apply_scheduled_wake(
    accounts: &mut ResidentConsensusEngine,
    state: &mut EntityStateSlice,
    paybook: &mut PaybookChanges,
    inbound: &[xln_rscore_batch::AccountInputResult],
    wake: Option<&ScheduledWake>,
    expected_proposer_signer_id: &str,
    payment: crate::PaymentTiming,
) -> Result<ScheduledWakeResult, ResidentEntityError> {
    let Some(wake) = wake else {
        return Ok(ScheduledWakeResult::default());
    };
    let now = state.timestamp;
    let reserve_ms = payment.margins.reserve_ms;
    let j_clock = payment
        .block_time_ms
        .map(|ms| (state.timestamp, state.last_finalized_j_height, ms));
    // Expired HTLC locks are derived from committed Account state, in
    // (timelock, lockId) order — the key the hook map used to drain by.
    let expired_locks = accounts
        .expired_htlc_locks(now, j_clock)?
        .into_iter()
        .map(|(account, lock_id, _)| (account_text(account), lock_id))
        .filter(|(account, _)| state.known_accounts.contains(account))
        .collect::<Vec<_>>();

    let waiting_locks = paybook.waiting_secret_locks(state)?;
    let secret_accounts = accounts.secret_due_accounts(waiting_locks, None)?;
    let due_secrets = paybook.due_secrets(state, now, &secret_accounts, reserve_ms)?;
    // `due` yields hooks in the (triggerAt, id) order in which TS fires them.
    let due_dispute_accounts = state
        .crontab
        .as_ref()
        .ok_or(ResidentEntityError::CrontabMissing)?
        .hooks
        .due(now)
        .filter_map(|hook| match &hook.kind {
            ScheduledHookKind::DisputeDeadline { account_id } => Some(account_id.clone()),
            _ => None,
        })
        .collect::<Vec<_>>();
    let due_board_refreshes = state
        .crontab
        .iter()
        .flat_map(|crontab| crontab.hooks.due(now))
        .filter_map(|hook| match &hook.kind {
            ScheduledHookKind::CounterpartyBoardHankoRefreshDeadline { account_id, .. } => {
                Some(account_id.clone())
            }
            _ => None,
        });
    let dispute_account_ids = due_dispute_accounts
        .iter()
        .cloned()
        .chain(due_board_refreshes)
        .chain(due_secrets.iter().map(|due| due.counterparty.clone()))
        .filter(|account| state.known_accounts.contains(account))
        .collect::<BTreeSet<_>>();
    let dispute_views = accounts
        .local_financial_views(
            dispute_account_ids
                .iter()
                .map(|account| {
                    Ok((
                        account_id(account)?,
                        xln_rscore_batch::ResidentAccountFinancialViewRequest {
                            dispute: true,
                            ..Default::default()
                        },
                    ))
                })
                .collect::<Result<Vec<_>, ResidentEntityError>>()?,
        )?
        .into_iter()
        .filter_map(|(account, view)| view.dispute.map(|view| (account_text(account), view)))
        .collect::<BTreeMap<_, _>>();

    let mut withheld_acks = Vec::new();
    let mut reveals_queued = false;
    let mut settled = BTreeSet::new();
    if due_secrets
        .iter()
        .any(|due| due.action == SecretAction::Terminate)
    {
        for row in inbound {
            collect_committed_secrets(row.account_id, &row.verdict, &mut settled);
        }
    }
    for due in due_secrets {
        match due.action {
            SecretAction::Terminate => {
                if !settled.contains(&(account_id(&due.counterparty)?, due.hashlock.as_str())) {
                    terminate_route_in_frame(state, paybook, &due.hashlock)?;
                }
            }
            SecretAction::Dispute => {
                withheld_acks.push((due.trigger_at, due.hashlock, due.counterparty));
            }
            SecretAction::Reveal(secret) => {
                let view = dispute_views.get(&due.counterparty).ok_or_else(|| {
                    EntityKernelError::local("scheduledWake", "DISPUTE_VIEW_MISSING")
                })?;
                let evaluator = crate::local_financial::clause_evaluator(view, "scheduledWake")?;
                let j_state = state.j_batch_state.get_or_insert_with(Default::default);
                j_state.add_secret_reveal(evaluator, secret);
                reveals_queued = true;
            }
        }
    }

    let overdue_lending = crate::lendbook::servicing::overdue(state)?;
    let auto_finalize = state
        .hub_rebalance_config
        .as_ref()
        .and_then(|config| match config {
            CanonicalValue::Object(fields) => fields
                .iter()
                .find_map(|(name, value)| (name == "disputeAutoFinalizeMode").then_some(value)),
            _ => None,
        })
        .is_none_or(|value| value != &CanonicalValue::String("ignore".into()));
    let mut events = Vec::new();
    let closing = if auto_finalize {
        crate::local_financial::closes_at_once(
            &dispute_views,
            due_dispute_accounts.iter(),
            now,
            &mut events,
        )?
    } else {
        BTreeSet::new()
    };
    let owner_entity_id = *account_id(&state.entity_id)?.as_bytes();
    let mut execution = execute_crontab(
        state
            .crontab
            .as_ref()
            .ok_or(ResidentEntityError::CrontabMissing)?,
        wake,
        CrontabExecutionContext {
            owner_entity_id,
            expected_proposer_signer_id,
            now: state.timestamp,
            expired_htlc_locks: &expired_locks,
            overdue_lending_loans: &overdue_lending,
            secret_acks_requiring_dispute: &withheld_acks,
            dispute_views: &dispute_views,
            finalize_before_timeout: &closing,
            j_batch_state: state.j_batch_state.as_ref(),
            dispute_auto_finalize: auto_finalize,
        },
    )?;
    if reveals_queued {
        execution
            .commands
            .push(SchedulerCommand::BroadcastQueuedDisputeFinalization);
    }
    for command in &execution.commands {
        if let SchedulerCommand::DeferSecretAck { hashlock } = command {
            let mut entry = paybook
                .entry(state, hashlock)?
                .cloned()
                .ok_or_else(|| EntityKernelError::htlc("SECRET_ACK_DEFER_ROUTE_MISSING"))?;
            entry.secret_ack_deadline_at = Some(
                now.checked_add(1)
                    .ok_or_else(|| EntityKernelError::htlc("HTLC_SECRET_ACK_DEADLINE_OVERFLOW"))?,
            );
            paybook.put(entry)?;
        }
    }
    state.crontab = Some(execution.crontab);
    Ok(ScheduledWakeResult {
        commands: execution.commands,
        envelope_mutations: execution.account_envelope_mutations,
        events,
    })
}

fn collect_failed_intents(
    state: &mut EntityStateSlice,
    mut paybook: Option<&mut PaybookChanges>,
    account_id_val: AccountId,
    failed_direct_payments: &[(AccountTx, String)],
    failed_htlc_locks: &[xln_rscore_batch::FailedHtlcLockRow],
    outputs: &mut Vec<EntityKernelOutput>,
    followups: &mut Vec<FailedHtlcFollowup>,
) -> Result<(), ResidentEntityError> {
    outputs.extend(failed_direct_payments.iter().filter_map(|(tx, reason)| {
        crate::local_financial::payment_failed(&state.entity_id, tx, reason)
    }));
    for failed in failed_htlc_locks {
        let hashlock = encode_hex_prefixed(&failed.hashlock);
        if failed.lock_id != hashlock {
            return Err(ResidentEntityError::Entity(EntityKernelError::htlc(
                "PAYBOOK_FAILED_LOCK_ID_MISMATCH",
            )));
        }
        let route = match paybook.as_deref() {
            Some(changes) => changes.entry(state, &hashlock)?.cloned(),
            None => paybook_entry(state, &hashlock)?.cloned(),
        };
        let Some(route) = route else {
            continue;
        };
        let outbound_account = account_text(account_id_val);
        if route.outbound_entity.as_deref() != Some(outbound_account.as_str()) {
            return Err(ResidentEntityError::Entity(EntityKernelError::htlc(
                "PAYBOOK_FAILED_OUTBOUND_ACCOUNT_MISMATCH",
            )));
        }
        if let Some(inbound_entity) = route.inbound_entity.as_ref() {
            let reason = format!("forward_failed:{}", failed.reason);
            followups.push(FailedHtlcFollowup {
                failed_account_id: account_id_val,
                hashlock: failed.hashlock,
                upstream_account_id: account_id(inbound_entity)?,
                tx: AccountTx::HtlcResolve(HtlcResolveTx {
                    lock_id: hashlock.clone(),
                    outcome: HtlcResolveOutcome::Error {
                        reason: Some(reason.clone()),
                    },
                }),
                reason,
            });
            if let Some(changes) = paybook.as_deref_mut() {
                crate::paybook::terminate_route_in_frame(state, changes, &hashlock)?;
            } else {
                terminate_route(state, &hashlock)?;
            }
            continue;
        }
        if let Some(changes) = paybook.as_deref_mut() {
            crate::paybook::terminate_route_in_frame(state, changes, &hashlock)?;
        } else {
            terminate_route(state, &hashlock)?;
        }
        outputs.push(EntityKernelOutput::HtlcFailed {
            entity_id: state.entity_id.clone(),
            hashlock: hashlock.clone(),
            lock_id: Some(hashlock),
            reason: failed.reason.clone(),
            description: route.description,
        });
    }
    Ok(())
}

/// Resolve only hashlocks that an Account worker actually removed pre-signing
/// during outbound proposal. Inbound `DisputeApplied` refusals are processed
/// positionally inside the `AccountRange` fold before later local ops and Wave 1.
fn failed_proposal_followups(
    state: &mut EntityStateSlice,
    outbound: &PreparedEntityOutbound,
    outputs: &mut Vec<EntityKernelOutput>,
) -> Result<Vec<FailedHtlcFollowup>, ResidentEntityError> {
    let mut followups = Vec::new();
    for proposal in outbound.proposals() {
        crate::lendbook::free_refused_draws(state, &proposal.refused_lending_draws)?;
        collect_failed_intents(
            state,
            None,
            proposal.account_id,
            &proposal.failed_direct_payments,
            &proposal.failed_htlc_locks,
            outputs,
            &mut followups,
        )?;
    }
    Ok(followups)
}

/// Apply one Entity transition over resident Account shards.
pub fn apply_resident_entity_round(
    accounts: &mut ResidentConsensusEngine,
    state: EntityStateSlice,
    request: ResidentEntityRequest,
    context: &DeterministicContext,
) -> Result<ResidentEntityResult, ResidentEntityError> {
    apply_resident_entity_round_core(accounts, state, request, context)?
        .with_canonical_commitments()
        .or_else(|error| {
            accounts.abort_entity_round()?;
            Err(error)
        })
}

/// Apply the production Entity transition without computing the additional
/// shadow paybook/orderbook/outbox digests. Runtime consensus commits the
/// canonical Entity sections instead.
pub fn apply_resident_entity_round_core(
    accounts: &mut ResidentConsensusEngine,
    state: EntityStateSlice,
    request: ResidentEntityRequest,
    context: &DeterministicContext,
) -> Result<ResidentEntityCoreResult, ResidentEntityError> {
    // Starting a round is what makes the previous one final.
    accounts.complete_entity_round();
    apply_resident_entity_round_core_attempt(accounts, state, request, context).or_else(|error| {
        accounts.abort_entity_round()?;
        Err(error)
    })
}

/// Flatten every `proposeAccountsNow` marker in this frame into the exact
/// counterparty order its reducers emitted. The marker carries no authority of
/// its own beyond "the committed active leader authored it", so that is the
/// only check made here; the retained bytes are read later, from the Account
/// worker that owns them.
fn resolve_propose_accounts_now(
    request: &ResidentEntityRequest,
) -> Result<Vec<String>, ResidentEntityError> {
    let mut counterparties = Vec::new();
    for marker in &request.propose_accounts_now {
        let leader = request
            .entity_authority
            .as_ref()
            .map(|authority| authority.leader_state.active_validator_id.as_str());
        crate::assert_propose_accounts_now_matches_state(leader, marker)
            .map_err(|error| EntityKernelError::local("proposeAccountsNow", error.to_string()))?;
        counterparties.extend(marker.counterparties.iter().cloned());
    }
    Ok(counterparties)
}

/// Certified boards this frame's J range activates for someone other than the
/// owner. The owner's own activation replaces the board of this frame instead.
pub fn counterparty_board_activations(
    owner_entity_id: &[u8; 32],
    batches: &[FinalizedJEventBatch],
) -> BTreeSet<[u8; 32]> {
    let mut activated = BTreeSet::new();
    for event in batches.iter().flat_map(|batch| &batch.events) {
        let JurisdictionEvent::BoardActivated(event) = event else {
            continue;
        };
        let entity_id = *event.entity_id.as_bytes();
        if &entity_id != owner_entity_id {
            activated.insert(entity_id);
        }
    }
    activated
}

/// Frame-shape validation, judged before any mutation and from the frame alone.
///
/// One frame must not both activate a counterparty's certified board and carry
/// an `accountInput` from that counterparty: `resolve_certified_boards` is the
/// only Entity-state read an inbound Account row makes, and the two engines read
/// it on opposite sides of the frame's J ingress. Rust resolves the row from
/// start-of-frame state (`runtime/src/machine/apply.rs`) and applies the J
/// events after the whole Account ingress wave (below), so the row is judged
/// against the RETIRED board; TypeScript walks frame transactions in order with
/// the certified J range first, so the identical row is judged against the NEW
/// board. Both outcomes are rejects on different branches, so the fork is
/// silent. Recorded by `05a90c88e`; the owner forbade the shape.
///
/// Signer/authority: the counterparty signs its Account frame Hanko under one
/// certified board; nonce/lineage is the Account frame height inside the row.
/// Old state is the registered board, new state the activated board.
/// Adversarial counterexample: a proposer that wants a peer's refresh judged
/// against the retired board packs the activation into the same frame, and the
/// two engines commit opposite verdicts with neither of them halting.
/// Frame-shape validation, judged before any mutation and from the frame alone.
///
/// One frame must not update a counterparty's local credit policy before an
/// `accountInput` from that same counterparty: Stage-1 Account ingress runs
/// against start-of-frame policy while inline TS applies txs sequentially.
/// Ordering `[accountInput(P), setAccountCreditPolicy(P)]` remains valid.
fn check_action_credit_policy_conflict(
    state: &EntityStateSlice,
    action: &xln_rscore_protocol::CanonicalValue,
    in_frame_proposals: &BTreeMap<String, xln_rscore_protocol::CanonicalValue>,
    updated: &mut BTreeSet<String>,
    short_circuit: bool,
) -> Option<String> {
    let items = action.field("data")?.field("txs")?;
    let xln_rscore_protocol::CanonicalValue::Array(items) = items else {
        return None;
    };
    let mut first_conflict = None;
    for item in items {
        if item.text_field("type") == Some("accountInput") {
            if let Some(raw) = item
                .field("data")
                .and_then(|d| d.text_field("fromEntityId"))
            {
                let peer = raw.trim().to_ascii_lowercase();
                if updated.contains(&peer) && first_conflict.is_none() {
                    if short_circuit {
                        return Some(peer);
                    }
                    first_conflict = Some(peer);
                }
            }
            continue;
        }
        if let Some(kind_text) = item.text_field("type")
            && let Ok(kind) = crate::EntityTxKind::parse(kind_text)
            && let Some(data) = item.field("data")
            && let Ok(canonical) =
                crate::CanonicalEntityTx::from_frame_projection(kind, data.clone())
            && let Ok(Some(decoded)) = crate::decode_local_entity_tx(&canonical)
            && let Some(peer) = check_local_tx_credit_policy_conflict(
                state,
                &decoded,
                in_frame_proposals,
                updated,
                short_circuit,
            )
            && first_conflict.is_none()
        {
            if short_circuit {
                return Some(peer);
            }
            first_conflict = Some(peer);
        }
    }
    first_conflict
}

/// Mirrors TS `application.ts:1411` (`findCounterpartyCreditPolicyConflict`)
/// frame-shape parity: in a 1-of-1 `apply_propose` (`proposer_power >= threshold`)
/// frame that executes immediately, updating a counterparty's credit policy and
/// admitting an `accountInput` for that same counterparty in the same frame is a
/// conflict so the policy applies before any subsequent input from that peer.
fn check_local_tx_credit_policy_conflict(
    state: &EntityStateSlice,
    tx: &crate::LocalEntityTx,
    in_frame_proposals: &BTreeMap<String, xln_rscore_protocol::CanonicalValue>,
    updated: &mut BTreeSet<String>,
    short_circuit: bool,
) -> Option<String> {
    match tx {
        crate::LocalEntityTx::Financial(LocalEntityFinancialTx::SetAccountCreditPolicy {
            counterparty,
            ..
        }) => {
            let peer = counterparty.trim().to_ascii_lowercase();
            if !peer.is_empty() {
                updated.insert(peer);
            }
            None
        }
        crate::LocalEntityTx::RuntimeOutput(output) => {
            let mut first_conflict = None;
            for nested in &output.entity_txs {
                if nested.kind == crate::EntityTxKind::AccountInput {
                    if let Some(raw) = nested.wire_data.text_field("fromEntityId") {
                        let peer = raw.trim().to_ascii_lowercase();
                        if updated.contains(&peer) && first_conflict.is_none() {
                            if short_circuit {
                                return Some(peer);
                            }
                            first_conflict = Some(peer);
                        }
                    }
                    continue;
                }
                if let Ok(Some(decoded)) = crate::decode_local_entity_tx(nested)
                    && let Some(peer) = check_local_tx_credit_policy_conflict(
                        state,
                        &decoded,
                        in_frame_proposals,
                        updated,
                        short_circuit,
                    )
                    && first_conflict.is_none()
                {
                    if short_circuit {
                        return Some(peer);
                    }
                    first_conflict = Some(peer);
                }
            }
            first_conflict
        }
        crate::LocalEntityTx::Control(control) => {
            let action = match control {
                crate::LocalEntityControlTx::Propose(proposal) => Some(&proposal.action),
                crate::LocalEntityControlTx::Vote(vote)
                    if vote.choice == crate::EntityVoteChoice::Yes =>
                {
                    state
                        .proposals
                        .get(&vote.proposal_id)
                        .map(|proposal| &proposal.action)
                        .or_else(|| in_frame_proposals.get(&vote.proposal_id))
                }
                _ => None,
            };
            let action = action?;
            check_action_credit_policy_conflict(
                state,
                action,
                in_frame_proposals,
                updated,
                short_circuit,
            )
        }
        _ => None,
    }
}

pub fn local_tx_credit_policy_conflict(
    state: &EntityStateSlice,
    tx: &crate::LocalEntityTx,
    updated: &mut BTreeSet<String>,
) -> Option<String> {
    check_local_tx_credit_policy_conflict(state, tx, &BTreeMap::new(), updated, true)
}

pub fn collect_local_credit_policy_counterparties(
    state: &EntityStateSlice,
    tx: &crate::LocalEntityTx,
    out: &mut BTreeSet<String>,
) {
    let _ = check_local_tx_credit_policy_conflict(state, tx, &BTreeMap::new(), out, false);
}

fn record_in_frame_proposals(
    tx: &crate::LocalEntityTx,
    in_frame_proposals: &mut BTreeMap<String, xln_rscore_protocol::CanonicalValue>,
) {
    match tx {
        crate::LocalEntityTx::Control(crate::LocalEntityControlTx::Propose(proposal)) => {
            if let Ok(action_hash) = crate::hash_entity_proposal_action(&proposal.action)
                && let Ok(proposal_id) = crate::generate_entity_proposal_id(
                    &action_hash,
                    &proposal.proposer,
                    &proposal.board_hash,
                    proposal.board_epoch,
                    &proposal.command_nonce,
                )
            {
                in_frame_proposals.insert(proposal_id, proposal.action.clone());
            }
        }
        crate::LocalEntityTx::RuntimeOutput(output) => {
            for nested in &output.entity_txs {
                if let Ok(Some(decoded)) = crate::decode_local_entity_tx(nested) {
                    record_in_frame_proposals(&decoded, in_frame_proposals);
                }
            }
        }
        _ => {}
    }
}

fn refuse_counterparty_credit_policy_mix(
    state: &EntityStateSlice,
    request: &ResidentEntityRequest,
) -> Result<(), ResidentEntityError> {
    let mut updated = BTreeSet::<String>::new();
    let mut in_frame_proposals = BTreeMap::new();
    for operation in &request.operations {
        match operation {
            ResidentEntityOperation::AccountRange { start, len } => {
                for row_index in *start..(*start + *len) {
                    let row = &request.inbound.rows[row_index];
                    let peer = encode_hex_prefixed(&row.input.envelope.from_entity_id);
                    if updated.contains(&peer) {
                        return Err(ResidentEntityError::OperationPlan(format!(
                            "COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED:{peer}"
                        )));
                    }
                }
            }
            ResidentEntityOperation::Local(local_txs) => {
                for admitted in local_txs {
                    if let Some(peer) = check_local_tx_credit_policy_conflict(
                        state,
                        &admitted.tx,
                        &in_frame_proposals,
                        &mut updated,
                        true,
                    ) {
                        return Err(ResidentEntityError::OperationPlan(format!(
                            "COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED:{peer}"
                        )));
                    }
                    record_in_frame_proposals(&admitted.tx, &mut in_frame_proposals);
                }
            }
        }
    }
    Ok(())
}

fn refuse_counterparty_board_activation_mix(
    request: &ResidentEntityRequest,
) -> Result<(), ResidentEntityError> {
    let Some(projection) = request.finalized_j_events.as_ref() else {
        return Ok(());
    };
    let activated =
        counterparty_board_activations(&request.inbound.owner_entity_id, &projection.batches);
    if activated.is_empty() {
        return Ok(());
    }
    for (row_index, row) in request.inbound.rows.iter().enumerate() {
        let from = row.input.envelope.from_entity_id;
        if activated.contains(&from) {
            return Err(ResidentEntityError::CounterpartyBoardActivationMixed {
                row_index,
                counterparty: encode_hex_prefixed(&from),
            });
        }
    }
    Ok(())
}

/// TS `isPreRejectedInboundProposal`: the proposals that no worker runs, judged on
/// the state from before the frame. A frozen Account drops its inputs anyway.
fn refused_beforehand(
    accounts: &mut ResidentConsensusEngine,
    state: &EntityStateSlice,
    rows: &[xln_rscore_batch::AccountInputRow],
) -> Result<BTreeMap<u64, String>, ResidentEntityError> {
    let mut refused = BTreeMap::new();
    protect_inbound_payment_timeouts(accounts, state, rows, &mut refused)?;
    let mut active = BTreeMap::new();
    for (index, detail) in refused {
        let row = &rows[index];
        if accounts
            .account_status(row.account_id, vec![])?
            .is_some_and(|status| status.active)
        {
            active.insert(row.operation_index, detail);
        }
    }
    Ok(active)
}

// Parent-owned route facts never enter Account state. A payer refund cannot
// race a downstream reveal that the finalized J prefix has not covered yet.
fn protect_inbound_payment_timeouts(
    accounts: &mut ResidentConsensusEngine,
    state: &EntityStateSlice,
    rows: &[xln_rscore_batch::AccountInputRow],
    refused: &mut BTreeMap<usize, String>,
) -> Result<(), ResidentEntityError> {
    let mut checks = Vec::new();
    let mut requests = BTreeMap::<AccountId, BTreeSet<String>>::new();
    for (index, row) in rows.iter().enumerate() {
        let xln_rscore_batch::AccountInputKind::AckFrame { frame, .. } = &row.input.kind else {
            continue;
        };
        let peer = account_text(row.account_id);
        for tx in &frame.frame.txs {
            let xln_rscore_engine::AccountTx::HtlcResolve(resolve) = tx else {
                continue;
            };
            if !matches!(
                resolve.outcome,
                xln_rscore_engine::HtlcResolveOutcome::Error { .. }
            ) {
                continue;
            }
            let Some(route) = state.paybook.entry(&resolve.lock_id)? else {
                continue;
            };
            if route.inbound_entity.as_deref() != Some(peer.as_str()) {
                continue;
            }
            let outbound = route
                .outbound_entity
                .as_ref()
                .map(|peer| account_id(peer))
                .transpose()?;
            requests
                .entry(row.account_id)
                .or_default()
                .insert(resolve.lock_id.clone());
            if let Some(outbound) = outbound {
                requests
                    .entry(outbound)
                    .or_default()
                    .insert(resolve.lock_id.clone());
            }
            checks.push((
                index,
                row.account_id,
                resolve.lock_id.clone(),
                outbound,
                route.secret.is_some(),
            ));
        }
    }
    if checks.is_empty() {
        return Ok(());
    }
    let views = accounts.head_htlc_locks(
        requests
            .into_iter()
            .map(|(account, ids)| (account, ids.into_iter().collect()))
            .collect(),
    )?;
    for (index, inbound, hashlock, outbound, known_secret) in checks {
        let Some((owner_side, locks)) = views.get(&inbound) else {
            continue;
        };
        let Some(lock) = locks.get(&hashlock) else {
            continue;
        };
        if *lock == *owner_side {
            continue;
        }
        let awaiting = outbound
            .and_then(|id| views.get(&id))
            .and_then(|(_, locks)| locks.get(&hashlock))
            .is_some();
        if known_secret || awaiting {
            let reason = if known_secret {
                "SECRET_KNOWN"
            } else {
                "AWAITING_DOWNSTREAM_RESOLUTION"
            };
            refused
                .entry(index)
                .or_insert_with(|| format!("HTLC_INBOUND_TIMEOUT_{reason}:{hashlock}"));
        }
    }
    Ok(())
}

/// Why this hub does not take a Trusted payment (TS `trustedPaymentAdmissionError`): its fee is
/// higher now, or it would owe the payee money that it cannot pass on.
fn trusted_payment_refusal(
    accounts: &mut ResidentConsensusEngine,
    state: &EntityStateSlice,
    payee: &str,
    (token_id, amount, forward_amount): (
        xln_rscore_engine::TokenId,
        &num_bigint::BigInt,
        &num_bigint::BigInt,
    ),
    taken: &mut BTreeMap<AccountId, usize>,
) -> Result<Option<&'static str>, ResidentEntityError> {
    let payee = account_id(payee)?;
    let Some(status) = accounts
        .account_status(payee, vec![token_id])?
        .filter(|status| status.active)
    else {
        return Ok(Some("TRUSTED_PAYEE_ACCOUNT_UNAVAILABLE"));
    };
    let none = num_bigint::BigInt::from(0);
    let room = |side: &BTreeMap<xln_rscore_engine::TokenId, num_bigint::BigInt>| {
        side.get(&token_id).unwrap_or(&none).clone()
    };
    let (ppm, base) = crate::hub_rebalance::routing_terms(state)?;
    let fee = crate::prepared_context::required_hub_fee(
        (ppm, &base),
        amount,
        (
            &room(&status.owner_out_capacity),
            &room(&status.owner_in_capacity),
        ),
    );
    if amount - forward_amount < fee {
        return Ok(Some("TRUSTED_FEE_BELOW_POLICY"));
    }
    let count = taken.entry(payee).or_default();
    if *count >= status.held_forward_room {
        return Ok(Some("TRUSTED_PAYEE_QUEUE_FULL"));
    }
    *count += 1;
    Ok(None)
}

/// TS `refusedAccountFrames`: the savings deposits and Trusted payments that this bank never
/// countersigns, with the reason. The payer cannot take a signed frame back alone, so the Account
/// answers it like a late frame. All are judged in order on the state from before the frame.
fn refused_account_frames(
    accounts: &mut ResidentConsensusEngine,
    state: &EntityStateSlice,
    rows: &[xln_rscore_batch::AccountInputRow],
) -> Result<BTreeMap<u64, String>, ResidentEntityError> {
    use crate::lendbook::state::{find, number};
    let mut refused = BTreeMap::new();
    let mut opened = BTreeSet::new();
    let mut taken: BTreeMap<AccountId, usize> = BTreeMap::new();
    for row in rows {
        let xln_rscore_batch::AccountInputKind::AckFrame { frame, .. } = &row.input.kind else {
            continue;
        };
        let Some(status) = accounts.account_status(row.account_id, vec![])? else {
            continue;
        };
        if frame.frame.height <= status.current_height {
            continue;
        }
        let mut payees = Vec::new();
        let mut positions = Vec::new();
        let mut refusal = None;
        for tx in &frame.frame.txs {
            if let AccountTx::DirectPayment {
                token_id,
                amount,
                forward_amount,
                route,
                ..
            } = tx
                && tx.is_trusted_payer_leg()
                && let [_, payee] = route.as_slice()
            {
                refusal = trusted_payment_refusal(
                    accounts,
                    state,
                    payee,
                    (
                        *token_id,
                        amount,
                        forward_amount
                            .as_ref()
                            .unwrap_or(&num_bigint::BigInt::from(0)),
                    ),
                    &mut taken,
                )?;
                if refusal.is_some() {
                    break;
                }
                payees.push(account_id(payee)?);
            }
            let AccountTx::LendingFund {
                position_id,
                hub_entity_id,
                token_id,
                term_id,
                interest_bps,
                ..
            } = tx
            else {
                continue;
            };
            if hub_entity_id != &state.entity_id {
                continue;
            }
            let domain = &row.input.envelope.domain;
            let term = match term_id {
                xln_rscore_engine::LendingTermId::OneHour => "1h",
                xln_rscore_engine::LendingTermId::OneDay => "1d",
                xln_rscore_engine::LendingTermId::OneMonth => "1m",
                xln_rscore_engine::LendingTermId::Demand => "demand",
            };
            let key = format!(
                "{}:0x{}:{}:{term}",
                domain.chain_id(),
                hex::encode(domain.depository_address().bytes()),
                token_id.get()
            );
            let book = state.lending.as_ref();
            let terms = book
                .and_then(|b| b.terms.as_ref())
                .and_then(|t| find(t, &key));
            let max_ts = state.timestamp.max(frame.frame.timestamp);
            refusal = if opened.contains(position_id)
                || book.is_some_and(|b| find(&b.savings, position_id).is_some())
            {
                Some("LENDING_POSITION_ALREADY_EXISTS")
            } else {
                match terms {
                    None => Some("LENDING_BANK_TERMS_UNAVAILABLE"),
                    Some(terms_val) if number(terms_val, "expiresAt")? <= max_ts => {
                        Some("LENDING_BANK_TERMS_UNAVAILABLE")
                    }
                    Some(terms_val)
                        if i64::try_from(number(terms_val, "savingsInterestBps")?).ok()
                            != Some(*interest_bps) =>
                    {
                        Some("LENDING_SAVINGS_RATE_NOT_APPROVED")
                    }
                    Some(_) => None,
                }
            };
            if refusal.is_some() {
                break;
            }
            opened.insert(position_id);
            positions.push(position_id);
        }
        let Some(reason) = refusal else {
            continue;
        };
        refused.insert(row.operation_index, reason.to_owned());
        // Nothing of a refused frame commits, so the places that it asked for are free again.
        for payee in payees {
            *taken.entry(payee).or_default() -= 1;
        }
        for position in positions {
            opened.remove(position);
        }
    }
    Ok(refused)
}

/// TS `applyJEvent`: the certified range is the first transaction after the
/// scheduled wake, so all later work of the frame reads the state it leaves.
fn apply_j_ingress(
    accounts: &mut ResidentConsensusEngine,
    state: &mut EntityStateSlice,
    accumulated: &mut EntityTransitionAccumulator,
    request: &ResidentEntityRequest,
    j_events: &ResidentJEventProjection,
) -> Result<crate::EntityJEventIngress, ResidentEntityError> {
    if j_events.scanned_through != request.outbound_j_height {
        return Err(EntityKernelError::JEventInvalid {
            detail: format!(
                "RUNTIME_J_HEIGHT_BINDING:{}:{}",
                j_events.scanned_through, request.outbound_j_height
            ),
        }
        .into());
    }
    let claim_account_ids = j_events
        .batches
        .iter()
        .flat_map(|batch| batch.account_claims.iter())
        .filter(|claim| state.known_accounts.contains(&claim.account_id.as_hex()))
        .map(|claim| AccountId::from_bytes(*claim.account_id.as_bytes()))
        .collect::<BTreeSet<_>>();
    let active_account_ids = accounts
        .active_account_ids(claim_account_ids.iter().copied().collect())?
        .into_iter()
        .map(account_text)
        .collect::<BTreeSet<_>>();
    let moved = accumulated
        .account_envelope_mutations
        .iter()
        .map(|(account, _)| account)
        .collect::<BTreeSet<_>>();
    let status_account_ids = claim_account_ids
        .into_iter()
        .map(account_text)
        .filter(|account| !active_account_ids.contains(account) || moved.contains(account));
    let events = || {
        j_events
            .batches
            .iter()
            .flat_map(|batch| batch.events.iter())
    };
    let stack = crate::cross_j::own_stack(request.entity_authority.as_ref());
    let mut revealed_account_ids = Vec::new();
    for event in events() {
        if let xln_rscore_engine::JurisdictionEvent::HashLadderRevealRegistered(reveal) = event {
            revealed_account_ids.extend(crate::cross_j::revealed_accounts(state, reveal, &stack)?);
        }
    }
    let dispute_account_ids = events()
        .filter_map(|event| disputed_counterparty(&state.entity_id, event))
        .chain(revealed_account_ids)
        .chain(
            counterparty_board_activations(&request.inbound.owner_entity_id, &j_events.batches)
                .iter()
                .map(|entity| encode_hex_prefixed(entity)),
        )
        .chain(status_account_ids)
        .filter(|account| state.known_accounts.contains(account))
        .collect::<BTreeSet<_>>();
    let mut dispute_views = accounts
        .local_financial_views(
            dispute_account_ids
                .iter()
                .map(|account| {
                    Ok((
                        account_id(account)?,
                        xln_rscore_batch::ResidentAccountFinancialViewRequest {
                            dispute: true,
                            ..Default::default()
                        },
                    ))
                })
                .collect::<Result<Vec<_>, ResidentEntityError>>()?,
        )?
        .into_iter()
        .filter_map(|(account, view)| view.dispute.map(|view| (account_text(account), view)))
        .collect::<BTreeMap<_, _>>();
    // Chain events see what the wake already did to the disputed Accounts.
    for (account, mutation) in &accumulated.account_envelope_mutations {
        if let Some(view) = dispute_views.get_mut(account) {
            mutation.project_dispute(view);
        }
    }
    let ingress = apply_finalized_j_event_batches_in_frame(
        state,
        j_events.scanned_through,
        &j_events.batches,
        &j_events.runtime_seed,
        request.entity_authority.as_ref(),
        &active_account_ids,
        dispute_views,
        &mut accumulated.paybook_changes,
        &mut |hashlock| {
            let payers = accounts
                .inbound_htlc_lock_accounts(hashlock)
                .map_err(|error| EntityKernelError::JEventInvalid {
                    detail: error.to_string(),
                })?;
            Ok(payers.into_iter().map(account_text).collect())
        },
    )?;
    commit_j_range_finality(
        state,
        request.entity_authority.as_ref(),
        request.entity_height,
        j_events,
    )?;
    Ok(ingress)
}

/// The peer of `owner` in a dispute event.
fn disputed_counterparty(
    owner: &str,
    event: &xln_rscore_engine::JurisdictionEvent,
) -> Option<String> {
    use xln_rscore_engine::JurisdictionEvent as Event;
    let (sender, counter) = match event {
        Event::DisputeStarted(value) => (&value.sender, &value.counterentity),
        Event::DisputeFinalized(value) => (&value.sender, &value.counterentity),
        Event::CounterDisputeRegistered(value) => (&value.sender, &value.counterentity),
        _ => return None,
    };
    let peer = if sender.eq_ignore_ascii_case(owner) {
        counter
    } else {
        sender
    };
    Some(peer.to_ascii_lowercase())
}

fn apply_resident_entity_round_core_attempt(
    accounts: &mut ResidentConsensusEngine,
    mut state: EntityStateSlice,
    mut request: ResidentEntityRequest,
    context: &DeterministicContext,
) -> Result<ResidentEntityCoreResult, ResidentEntityError> {
    let total_started = Instant::now();
    let owner_entity_id = request.inbound.owner_entity_id;
    let request_owner = encode_hex_prefixed(&owner_entity_id);
    if state.entity_id != request_owner {
        return Err(ResidentEntityError::OwnerMismatch {
            state: state.entity_id,
            request: request_owner,
        });
    }
    let owning_entity_is_hub = state.hub_rebalance_config.is_some();
    if request.inbound.owning_entity_is_hub != owning_entity_is_hub {
        return Err(ResidentEntityError::OperationPlan(format!(
            "OWNER_HUB_ROLE_MISMATCH:{}:{}",
            request.inbound.owning_entity_is_hub, owning_entity_is_hub
        )));
    }
    state.height = request.entity_height;
    state.timestamp = request.outbound_timestamp;
    validate_operation_plan(&request.operations, request.inbound.rows.len())?;
    refuse_counterparty_board_activation_mix(&request)?;
    refuse_counterparty_credit_policy_mix(&state, &request)?;
    if let Some(wake) = request.scheduled_wake.as_ref() {
        validate_scheduled_wake(wake, &request.expected_proposer_signer_id, state.timestamp)?;
    }
    // Judged before any mutation, from committed authority alone: a validator
    // replaying this proposed frame never sees the proposer's transport.
    let resend_pending_proposals = resolve_propose_accounts_now(&request)?;
    let mut touch_candidates = request
        .inbound
        .rows
        .iter()
        .map(|row| row.account_id)
        .collect::<Vec<_>>();
    let owner_entity_id = request.inbound.owner_entity_id;
    let clock = request.inbound.clock;
    let expected_root = request.inbound.expected_accounts_root;
    let mut rows = std::mem::take(&mut request.inbound.rows);
    let mut first_row_by_account = BTreeMap::new();
    for (index, row) in rows.iter_mut().enumerate() {
        row.operation_index = u64::try_from(index)
            .map_err(|_| ResidentEntityError::OperationPlan("ACCOUNT_INDEX_OVERFLOW".into()))?;
        first_row_by_account.entry(row.account_id).or_insert(index);
    }
    let refused = refused_beforehand(accounts, &state, &rows)?;
    let refused_frames = refused_account_frames(accounts, &state, &rows)?;
    let operations = std::mem::take(&mut request.operations);
    let cross_j_setup_in_frame = frame_contains_cross_j_setup(&operations);
    let manual_broadcast_in_input = operations.iter().any(|operation| {
        matches!(
            operation,
            ResidentEntityOperation::Local(txs)
                if txs.iter().any(|tx| crate::j_batch::broadcast::is_explicit(&tx.tx))
        )
    });
    let account_ranges = operations
        .iter()
        .filter(|operation| matches!(operation, ResidentEntityOperation::AccountRange { .. }))
        .count();
    let local_operations = operations.len().saturating_sub(account_ranges);
    // Stage 1 is one global Account ingress wave. The positional operation
    // plan controls only the later Entity fold: local/book work intentionally
    // observes the final Stage-1 Account candidates.
    let phase_started = Instant::now();
    let creditor_anchors =
        crate::EntityTokenUsdAnchors::from_authority(request.entity_authority.as_ref())
            .map_err(|error| EntityKernelError::output(error.to_string()))?;
    accounts.set_credit_contexts(
        state
            .credit
            .contexts(&creditor_anchors)
            .map_err(EntityKernelError::output)?,
    );
    let mut pre_stage1_outbound_locks = BTreeMap::<String, BTreeSet<String>>::new();
    let mut unsettled_outbound_paybook = BTreeSet::<(AccountId, String)>::new();
    let row_accounts: BTreeSet<AccountId> = rows.iter().map(|row| row.account_id).collect();
    if !row_accounts.is_empty() {
        let mut pre_req = BTreeMap::<AccountId, Vec<String>>::new();
        for (_, entry) in state.paybook.entries.iter() {
            if entry.outbound_settled || entry.secret.is_some() {
                continue;
            }
            let Some(peer) = entry.outbound_entity.as_deref() else {
                continue;
            };
            let peer_id = account_id(peer)?;
            if row_accounts.contains(&peer_id) {
                let lower_hashlock = entry.hashlock.to_ascii_lowercase();
                unsettled_outbound_paybook.insert((peer_id, lower_hashlock.clone()));
                pre_req.entry(peer_id).or_default().push(lower_hashlock);
            }
        }
        if !pre_req.is_empty() {
            for (peer_id, locks) in
                accounts.committed_outbound_htlc_lock_ids(pre_req.into_iter().collect())?
            {
                if !locks.is_empty() {
                    pre_stage1_outbound_locks.insert(account_text(peer_id), locks);
                }
            }
        }
    }
    let inbound = accounts.entity_inbound_unsealed(
        EntityInboundRequest {
            owner_entity_id,
            expected_accounts_root: expected_root,
            clock,
            owning_entity_is_hub,
            rows,
            post_accounts: false,
        },
        refused.keys().copied().collect(),
        refused_frames,
        false,
    );
    let mut inbound = match inbound {
        Err(BatchError::InboundGenesisRefused {
            operation_indices,
            detail,
        }) => {
            let mut with_rows = operation_indices
                .into_iter()
                .chain(refused.keys().copied())
                .map(usize::try_from)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| ResidentEntityError::OperationPlan("ACCOUNT_INDEX_OVERFLOW".into()))?;
            return Err(ResidentEntityError::InboundAdmissionRejected {
                row_index: with_rows.remove(0),
                detail: format!("ACCOUNT_INPUT_FRAME_GENESIS_INVALID:{detail}"),
                with_rows,
            });
        }
        inbound => inbound?,
    };
    refuse_rejected_inbound_input(&inbound.applied, &refused)?;
    fn collect_stage1_outbound_locks(
        account_id: AccountId,
        verdict: &AccountInputVerdict,
        unsettled: &BTreeSet<(AccountId, String)>,
        out: &mut BTreeMap<String, BTreeSet<String>>,
    ) {
        match verdict {
            AccountInputVerdict::AckCommitted {
                committed_frame, ..
            } => {
                for tx in &committed_frame.frame.txs {
                    if let AccountTx::HtlcLock(lock) = tx {
                        let lower = lock.hashlock.as_str().to_ascii_lowercase();
                        if unsettled.contains(&(account_id, lower.clone())) {
                            out.entry(account_text(account_id))
                                .or_default()
                                .insert(lower);
                        }
                    }
                }
            }
            AccountInputVerdict::DisputeApplied {
                failed_htlc_locks, ..
            } => {
                for failed in failed_htlc_locks {
                    out.entry(account_text(account_id))
                        .or_default()
                        .insert(encode_hex_prefixed(&failed.hashlock));
                }
            }
            AccountInputVerdict::AckFrameApplied { ack, frame } => {
                collect_stage1_outbound_locks(account_id, ack, unsettled, out);
                collect_stage1_outbound_locks(account_id, frame, unsettled, out);
            }
            _ => {}
        }
    }
    for row in &inbound.applied {
        collect_stage1_outbound_locks(
            row.account_id,
            &row.verdict,
            &unsettled_outbound_paybook,
            &mut pre_stage1_outbound_locks,
        );
    }
    // TS primes the frame-local Account worklist after the inbound Account
    // stage (prepare → primeEntityFrameAccountWork): an ACK admitted this
    // frame already made its Account proposable, and that sorted post-inbound
    // set is the publication prefix. Preserve it separately: the active
    // proposable set is a membership index and cannot recover first-touch
    // order after all three Entity stages have completed.
    let initially_proposable =
        accounts.selected_proposable_account_ids(request.inbound.expected_accounts_root)?;
    let inbound_micros = phase_started.elapsed().as_micros();
    let created_position_by_account = inbound
        .created_accounts
        .iter()
        .map(|created| {
            first_row_by_account
                .get(&created.account_id)
                .copied()
                .map(|position| (created.account_id, position))
                .ok_or_else(|| {
                    ResidentEntityError::OperationPlan(format!(
                        "CREATED_ACCOUNT_WITHOUT_INPUT:{}",
                        account_text(created.account_id)
                    ))
                })
        })
        .collect::<Result<BTreeMap<_, _>, ResidentEntityError>>()?;
    let mut commits_micros = 0_u128;
    let mut entity_apply_micros = 0_u128;
    let mut book_stage_micros = 0_u128;
    let mut accumulated = EntityTransitionAccumulator {
        frozen: crate::kernel::FrozenAccounts::new(
            accounts.frozen_accounts().iter().copied().map(account_text),
        ),
        ..Default::default()
    };
    let mut book_debits = crate::swapbook::OrderbookDebits::default();
    let mut ordered_events = Vec::new();
    let mut ordered_hashes = Vec::new();
    let mut ordered_presigned = PresignedManifest::new();
    let mut collisions = Vec::<CollisionFixup>::new();
    // Stage 1 physically applies every inbound Account first. TS adds new
    // Account work and history touches in original EntityTx order: an earlier
    // extendCredit admission precedes a later inbound touch (R4 h28/h34).
    // Already-proposable Accounts retain their separately captured prefix.
    let mut leading_work = Vec::<AccountId>::new();

    let ScheduledWakeResult {
        commands: scheduled_commands,
        envelope_mutations: scheduled_envelope_mutations,
        events: scheduled_events,
    } = apply_scheduled_wake(
        accounts,
        &mut state,
        &mut accumulated.paybook_changes,
        &inbound.applied,
        request.scheduled_wake.as_ref(),
        &request.expected_proposer_signer_id,
        context.payment,
    )?;
    let mut applied_slots = std::mem::take(&mut inbound.applied)
        .into_iter()
        .map(Some)
        .collect::<Vec<_>>();
    let mut ordered_applied = Vec::with_capacity(applied_slots.len());
    accumulated.local_events.extend(scheduled_events);
    // TS reports every Account that the wake itself rewrites as one sorted set.
    let mut wake_account_changes = scheduled_envelope_mutations
        .iter()
        .map(|(account, _)| account_id(account))
        .collect::<Result<Vec<_>, _>>()?;
    accumulated.frozen.observe(&scheduled_envelope_mutations);
    accumulated
        .account_envelope_mutations
        .extend(scheduled_envelope_mutations);
    // A certified wake admits due cross-j hooks before periodic self-actions,
    // using the current board and proposer. Like TS handleScheduledWakeEntityTx,
    // these actions share this signed frame and need no new command nonce.
    // Routing them back through Runtime would consume the hook before its
    // expiry transition and let unrelated frames overtake the clear request.
    let mut scheduled_outputs = Vec::new();
    for command in &scheduled_commands {
        if let SchedulerCommand::CrossJOrderbookSweep { order_id } = command {
            scheduled_outputs.push(crate::LocalEntityOutput {
                entity_id: state.entity_id.clone(),
                target_signer_id: Some(request.expected_proposer_signer_id.clone()),
                entity_txs: vec![crate::LocalEntityOutputTx::Projected(
                    crate::CanonicalEntityTx::from_frame_projection(
                        crate::EntityTxKind::OrderbookSweepCrossJurisdiction,
                        CanonicalValue::Object(vec![(
                            "orderId".into(),
                            CanonicalValue::String(order_id.clone()),
                        )]),
                    )
                    .map_err(|error| {
                        EntityKernelError::local("scheduledWake", error.to_string())
                    })?,
                )],
            });
        }
    }
    // Batched hook actions precede periodic work. Use the same collective
    // decoder and transition as an explicit command, without an extra Runtime
    // frame or command nonce. HTLC timeout admissions must precede prepare.
    for command in &scheduled_commands {
        let txs = match command {
            SchedulerCommand::ProcessHtlcTimeouts { expired_locks } => {
                vec![crate::CanonicalEntityTx::from_frame_projection(
                    crate::EntityTxKind::ProcessHtlcTimeouts,
                    CanonicalValue::Object(vec![(
                        "expiredLocks".into(),
                        CanonicalValue::Array(
                            expired_locks
                                .iter()
                                .map(|(account, lock)| {
                                    CanonicalValue::Object(vec![
                                        (
                                            "accountId".into(),
                                            CanonicalValue::String(account.clone()),
                                        ),
                                        ("lockId".into(), CanonicalValue::String(lock.clone())),
                                    ])
                                })
                                .collect(),
                        ),
                    )]),
                )]
            }
            SchedulerCommand::PrepareDisputes { accounts } => accounts
                .iter()
                .map(|(account, reason)| {
                    crate::CanonicalEntityTx::from_frame_projection(
                        crate::EntityTxKind::PrepareDispute,
                        CanonicalValue::Object(vec![
                            (
                                "counterpartyEntityId".into(),
                                CanonicalValue::String(account.clone()),
                            ),
                            (
                                "description".into(),
                                CanonicalValue::String((*reason).into()),
                            ),
                        ]),
                    )
                })
                .collect(),
            _ => continue,
        };
        scheduled_outputs.push(crate::LocalEntityOutput {
            entity_id: state.entity_id.clone(),
            target_signer_id: Some(request.expected_proposer_signer_id.clone()),
            entity_txs: txs
                .into_iter()
                .map(|tx| tx.map(crate::LocalEntityOutputTx::Projected))
                .collect::<Result<_, _>>()
                .map_err(|error| EntityKernelError::local("scheduledWake", error.to_string()))?,
        });
    }
    // TS batches due finalize actions after timeout/prepare and before periodic
    // actions. Consume them here, inside this certified Entity frame, rather
    // than appending a stale self-output during the later Book stage.
    append_scheduled_dispute_outputs(&state, &scheduled_commands, &mut scheduled_outputs)?;
    let mut scheduled_local_txs =
        scheduled_collective_txs(&state, &request, &mut scheduled_outputs)?;
    accumulated
        .routed_entity_outputs
        .append(&mut scheduled_outputs);
    let mut scheduled_refunds = Vec::new();
    if scheduled_commands
        .iter()
        .any(|command| matches!(command, SchedulerCommand::HubRebalance))
    {
        let account_ids = accounts.rebalance_account_ids()?;
        let activity = account_activity(&accumulated.account_envelope_mutations);
        let views = accounts
            .hub_rebalance_views(account_ids)?
            .into_iter()
            .filter(|(account_id, view)| {
                let changed = activity.get(account_text(*account_id).as_str());
                changed.copied().unwrap_or(view.active)
            })
            .map(|(account_id, view)| {
                crate::hub_rebalance::HubRebalanceAccountView::new(account_text(account_id), view)
            })
            .collect::<Result<Vec<_>, EntityKernelError>>()?;
        let usd_anchors =
            crate::EntityTokenUsdAnchors::from_authority(request.entity_authority.as_ref())
                .map_err(|error| EntityKernelError::output(error.to_string()))?;
        let mut rebalance = crate::hub_rebalance::apply_hub_rebalance(
            &mut state,
            &views,
            &usd_anchors,
            manual_broadcast_in_input,
        )?;
        // The scheduled rebalance explicitly returns submitted Accounts in
        // TS accountChanges. Other envelope writes (such as prepareDispute)
        // still do not create Account-history rows merely because a leaf moved.
        let submitted_accounts = rebalance
            .envelope_mutations
            .iter()
            .filter(|(_, update)| {
                matches!(
                    update,
                    crate::AccountEnvelopeMutation::SetRebalanceSubmittedAt { .. }
                )
            })
            .map(|(account, _)| account_id(account))
            .collect::<Result<Vec<_>, _>>()?;
        wake_account_changes.extend(submitted_accounts);
        scheduled_local_txs.extend(scheduled_collective_txs(
            &state,
            &request,
            &mut rebalance.outputs,
        )?);
        accumulated
            .routed_entity_outputs
            .append(&mut rebalance.outputs);
        accumulated
            .account_envelope_mutations
            .append(&mut rebalance.envelope_mutations);
        accumulated.outputs.append(&mut rebalance.effects);
        scheduled_refunds = rebalance.refunds;
    }
    // The wake and the J range run before every input of the frame.
    let mut leading_touches = canonical_entity_tx_account_changes(wake_account_changes);
    share_one_trailing_broadcast(
        &mut state,
        &mut scheduled_local_txs,
        manual_broadcast_in_input,
    );
    let mut scheduled_views = local_account_views(
        accounts,
        &accumulated.account_creates,
        &state,
        &scheduled_local_txs,
        &[],
        &[],
        &accumulated.account_envelope_mutations,
        &pre_stage1_outbound_locks,
        context,
    )?;
    accumulated.project(&mut scheduled_views);
    let phase_started = Instant::now();
    let mut scheduled_transition = apply_entity_transitions(
        state,
        std::mem::take(&mut accumulated.paybook_changes),
        Vec::new(),
        &BTreeSet::new(),
        scheduled_local_txs,
        &scheduled_views,
        &accumulated.frozen,
        request.local_account_genesis_policy.as_ref(),
        request.entity_authority.as_ref(),
        request.runtime_seed.as_deref(),
        context,
    )?;
    entity_apply_micros = entity_apply_micros.saturating_add(phase_started.elapsed().as_micros());
    // TS queues the Account work of the wake itself behind the actions that the wake approved.
    let mut frozen = accumulated.frozen.clone();
    frozen.observe(&scheduled_transition.account_envelope_mutations);
    frozen.drop_work(&mut scheduled_refunds, 0, |work| &work.account_id);
    merge_proposal_work(&mut scheduled_transition.proposal_work, scheduled_refunds);
    // Wake is the canonical first EntityTx after physical Account ingress.
    // Keep its evidence before the untouched positional local/Account fold.
    // Where a frame goes out once more, by its place among the touches of this frame.
    let mut resends = Vec::<(usize, AccountId)>::new();
    let first = leading_work.len();
    for (earlier, account) in std::mem::take(&mut scheduled_transition.resends) {
        resends.push((first + earlier, account_id(&account)?));
    }
    for work in &scheduled_transition.proposal_work {
        leading_work.push(account_id(&work.account_id)?);
    }
    leading_work.extend(
        scheduled_transition
            .account_creates
            .iter()
            .map(|seed| seed.account_id),
    );
    leading_touches.extend(&leading_work);
    ordered_events.append(&mut scheduled_transition.local_events);
    ordered_hashes.append(&mut scheduled_transition.local_hashes_to_sign);
    state = accumulated.merge(scheduled_transition, None);

    let j_ingress_started = Instant::now();
    if let Some(j_events) = request.finalized_j_events.as_ref() {
        let mut ingress =
            apply_j_ingress(accounts, &mut state, &mut accumulated, &request, j_events)?;
        // TS returns J-event `dirtyAccounts` as `accountChanges`, so these
        // envelope writes are part of Runtime Account history. Ordinary local
        // Entity envelope writes deliberately do not have that contract.
        let changed = ingress
            .account_envelope_mutations
            .iter()
            .map(|(account, _)| account_id(account))
            .collect::<Result<Vec<_>, _>>()?;
        leading_touches.extend(canonical_entity_tx_account_changes(changed));
        // The range is one transaction: a settlement may stand in it before the start of a dispute.
        let mut frozen = accumulated.frozen.clone();
        frozen.observe(&ingress.account_envelope_mutations);
        frozen.drop_work(&mut ingress.proposal_work, 0, |work| &work.account_id);
        for work in &ingress.proposal_work {
            let account = account_id(&work.account_id)?;
            leading_touches.push(account);
            leading_work.push(account);
        }
        ordered_events.append(&mut ingress.frame_events);
        let mut next = crate::kernel::EntityTransitionResult::unchanged(
            state,
            std::mem::take(&mut accumulated.paybook_changes),
        );
        next.proposal_work = ingress.proposal_work;
        next.account_envelope_mutations = ingress.account_envelope_mutations;
        next.routed_entity_outputs = ingress.routed_entity_outputs;
        next.orderbook_deltas = ingress.orderbook_deltas;
        next.outputs = ingress.failed_payments;
        state = accumulated.merge(next, None);
    }
    let j_ingress_micros = j_ingress_started.elapsed().as_micros();
    let mut input_touch_positions = leading_work
        .into_iter()
        .map(|account| (account, None))
        .collect::<Vec<_>>();

    let operations = operations
        .into_iter()
        .enumerate()
        .flat_map(|(index, operation)| {
            let parts = match operation {
                ResidentEntityOperation::AccountRange { start, len } => {
                    isolate_answered_rows(&applied_slots, start, len)
                }
                local @ ResidentEntityOperation::Local(_) => vec![local],
            };
            parts.into_iter().map(move |part| (index, part))
        })
        .collect::<Vec<_>>();
    for (operation_index, operation) in operations {
        match operation {
            ResidentEntityOperation::AccountRange { start, len } => {
                input_touch_positions.extend(
                    (start..start + len)
                        .map(|position| (touch_candidates[position], Some(position))),
                );
                let mut segment_applied = applied_slots[start..start + len]
                    .iter_mut()
                    .enumerate()
                    .map(|(index, applied)| {
                        applied.take().ok_or_else(|| {
                            ResidentEntityError::OperationPlan(format!(
                                "ACCOUNT_ROW_REUSED:{}",
                                start + index
                            ))
                        })
                    })
                    .collect::<Result<Vec<_>, ResidentEntityError>>()?;
                refuse_input_after_status_change(
                    &accumulated.account_envelope_mutations,
                    &segment_applied,
                    &applied_slots[start + len..],
                    &refused,
                    start,
                )?;
                name_drops_after_dispute_start(
                    &accumulated.account_envelope_mutations,
                    &mut segment_applied,
                );
                let mut segment = EntityRoundResult {
                    applied: segment_applied,
                    ..EntityRoundResult::default()
                };
                let earlier_collisions = collisions.len();
                let (mut events, mut hashes, mut presigned) = collect_round_certification(
                    &segment,
                    &EntityRoundResult::default(),
                    Vec::new(),
                    &mut BTreeMap::new(),
                    &mut collisions,
                )?;
                for collision in &mut collisions[earlier_collisions..] {
                    let account = account_text(collision.account_id);
                    collision.range_start = start;
                    collision.queued += accumulated
                        .proposal_work
                        .iter()
                        .find(|work| work.account_id == account)
                        .map_or(0, |work| work.txs.len());
                }
                ordered_events.append(&mut events);
                // At-least-once transport may bring one late frame twice. Both
                // get the same proof, which the manifest names once.
                hashes.retain(|entry| {
                    let witness = ordered_presigned.get(&entry.hash);
                    let repeated = witness.is_some()
                        && witness == presigned.get(&entry.hash)
                        && ordered_hashes.contains(entry);
                    if repeated {
                        presigned.remove(&entry.hash);
                    }
                    !repeated
                });
                ordered_hashes.append(&mut hashes);
                for (hash, witness) in presigned {
                    if ordered_presigned.insert(hash.clone(), witness).is_some() {
                        return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
                    }
                }
                // Apply DisputeApplied (including AckFrameApplied::ack) before this
                // segment's commits/frame phase. `isolate_answered_rows` guarantees any
                // row with failed intents runs alone (`len == 1`), so TS order holds:
                // prior rows -> this row's ack failures -> this row's frame -> later rows.
                let mut inbound_followups = Vec::new();
                for row in &segment.applied {
                    if let Some((failed_direct_payments, failed_htlc_locks)) =
                        verdict_dispute_failures(&row.verdict)
                    {
                        collect_failed_intents(
                            &mut state,
                            Some(&mut accumulated.paybook_changes),
                            row.account_id,
                            failed_direct_payments,
                            failed_htlc_locks,
                            &mut accumulated.outputs,
                            &mut inbound_followups,
                        )?;
                    }
                }
                for followup in inbound_followups {
                    let upstream = account_text(followup.upstream_account_id);
                    input_touch_positions.push((followup.upstream_account_id, None));
                    accumulated
                        .admission_owners
                        .entry(upstream.clone())
                        .or_default()
                        .push(None);
                    merge_proposal_work(
                        &mut accumulated.proposal_work,
                        vec![AccountProposalWork {
                            account_id: upstream,
                            txs: vec![followup.tx],
                        }],
                    );
                }
                let phase_started = Instant::now();
                let created_accounts = created_position_by_account
                    .iter()
                    .filter(|(_, position)| **position >= start && **position < start + len)
                    .map(|(account_id, _)| account_text(*account_id))
                    .collect::<BTreeSet<_>>();
                let unsafe_frames = collect_unsafe_account_frames(&segment.applied);
                let mut commits = ordered_commits(&mut segment)?;
                if let Some(book) = &state.orderbook {
                    book_debits.observe_acknowledgements(book, &commits);
                }
                for account in &created_accounts {
                    state.known_accounts.insert(account.clone());
                }
                let mut views = local_account_views(
                    accounts,
                    &accumulated.account_creates,
                    &state,
                    &[],
                    &commits,
                    &unsafe_frames,
                    &[],
                    &pre_stage1_outbound_locks,
                    context,
                )?;
                accumulated.project(&mut views);
                commits_micros = commits_micros.saturating_add(phase_started.elapsed().as_micros());
                let empty_created_accounts = BTreeSet::new();
                let mut base_transition_pending = true;
                for frame in &unsafe_frames {
                    let starts_before = state
                        .j_batch_state
                        .as_ref()
                        .map_or(0, |j| j.batch.dispute_starts.len());
                    let unsafe_effects = consume_unsafe_account_frames(
                        &mut state,
                        &mut accumulated.paybook_changes,
                        std::slice::from_ref(frame),
                        &views,
                        &request.expected_proposer_signer_id,
                    )?;
                    let phase_started = Instant::now();
                    let mut next = apply_entity_transitions(
                        state,
                        std::mem::take(&mut accumulated.paybook_changes),
                        std::mem::take(&mut commits),
                        if base_transition_pending {
                            &created_accounts
                        } else {
                            &empty_created_accounts
                        },
                        unsafe_effects.local_txs,
                        &views,
                        &accumulated.frozen,
                        request.local_account_genesis_policy.as_ref(),
                        request.entity_authority.as_ref(),
                        request.runtime_seed.as_deref(),
                        context,
                    )
                    .map_err(inbound_transition_error)?;
                    base_transition_pending = false;
                    let mut evidence_mutations = unsafe_effects.envelope_mutations;
                    evidence_mutations.append(&mut next.account_envelope_mutations);
                    next.account_envelope_mutations = evidence_mutations;
                    let mut evidence_work = unsafe_effects.proposal_work;
                    let mut frozen = accumulated.frozen.clone();
                    frozen.observe(&next.account_envelope_mutations);
                    frozen.drop_work(&mut evidence_work, 0, |work| &work.account_id);
                    merge_proposal_work(&mut evidence_work, next.proposal_work);
                    next.proposal_work = evidence_work;
                    // Account envelopes are written once by the outbound owner below. This
                    // frame-local projection gives the next unsafe input TS-style read-your-
                    // writes semantics without creating a second durable state path.
                    project_frame_work(
                        &mut views,
                        &next.account_envelope_mutations,
                        &next.proposal_work,
                    );
                    let starts_after = next
                        .state
                        .j_batch_state
                        .as_ref()
                        .map_or(0, |j| j.batch.dispute_starts.len());
                    let dispute_started = starts_after > starts_before;
                    next.local_events.push(EntityFrameEvent::Status {
                        message: if dispute_started {
                            "⚠️ Unsafe account frame rejected; dispute start queued".into()
                        } else {
                            "⚠️ Unsafe account frame rejected; no dispute start queued".into()
                        },
                    });
                    if dispute_started && let Some(j_state) = next.state.j_batch_state.as_mut() {
                        j_state.auto_broadcast_draft = true;
                        if j_state.sent_batch.is_none() {
                            next.routed_entity_outputs.push(crate::LocalEntityOutput {
                                entity_id: next.state.entity_id.clone(),
                                target_signer_id: None,
                                entity_txs: vec![crate::LocalEntityOutputTx::Projected(
                                    crate::j_batch::broadcast::automatic()?,
                                )],
                            });
                        }
                    }
                    ordered_events.append(&mut next.local_events);
                    ordered_hashes.append(&mut next.local_hashes_to_sign);
                    entity_apply_micros =
                        entity_apply_micros.saturating_add(phase_started.elapsed().as_micros());
                    state = accumulated.merge(next, None);
                }
                if base_transition_pending {
                    let phase_started = Instant::now();
                    let mut next = apply_entity_transitions(
                        state,
                        std::mem::take(&mut accumulated.paybook_changes),
                        commits,
                        &created_accounts,
                        Vec::new(),
                        &views,
                        &accumulated.frozen,
                        request.local_account_genesis_policy.as_ref(),
                        request.entity_authority.as_ref(),
                        request.runtime_seed.as_deref(),
                        context,
                    )
                    .map_err(inbound_transition_error)?;
                    ordered_events.append(&mut next.local_events);
                    ordered_hashes.append(&mut next.local_hashes_to_sign);
                    entity_apply_micros =
                        entity_apply_micros.saturating_add(phase_started.elapsed().as_micros());
                    state = accumulated.merge(next, None);
                }
                for row in &segment.applied {
                    let ended = ended_openings(&row.verdict);
                    let (outputs, events) =
                        end_openings(accounts, &mut state, row.account_id, &ended)?;
                    accumulated.routed_entity_outputs.extend(outputs);
                    ordered_events.extend(events);
                }
                schedule_committed_account_work(&mut state, &segment.applied)?;
                accumulated.routed_entity_outputs.extend(
                    segment
                        .applied
                        .iter()
                        .filter_map(|row| refusal_output(&row.verdict)),
                );
                ordered_applied.append(&mut segment.applied);
            }
            ResidentEntityOperation::Local(local_txs) => {
                // Planning validates sender-selected route IDs before the reducer.
                // Preserve the owning operation so only that command is evicted;
                // storage and malformed committed-state errors remain fail-stop.
                let mut views = local_account_views(
                    accounts,
                    &accumulated.account_creates,
                    &state,
                    &local_txs,
                    &[],
                    &[],
                    &accumulated.account_envelope_mutations,
                    &pre_stage1_outbound_locks,
                    context,
                )
                .map_err(|error| match error {
                    ResidentEntityError::Entity(EntityKernelError::RejectedEntityTx {
                        kind,
                        detail,
                    }) => ResidentEntityError::LocalCommandRejected {
                        operation_index,
                        kind,
                        detail,
                    },
                    error => error,
                })?;
                accumulated.project(&mut views);
                // Only a single-child runtimeOutput runs directly in the parent candidate.
                let new_candidate = !matches!(
                    local_txs.as_slice(),
                    [crate::AdmittedLocalEntityTx {
                        tx: crate::LocalEntityTx::RuntimeOutput(output),
                        ..
                    }] if output.entity_txs.len() == 1
                );
                let phase_started = Instant::now();
                let mut next = apply_entity_transitions(
                    state,
                    std::mem::take(&mut accumulated.paybook_changes),
                    Vec::new(),
                    &BTreeSet::new(),
                    local_txs,
                    &views,
                    &accumulated.frozen,
                    request.local_account_genesis_policy.as_ref(),
                    request.entity_authority.as_ref(),
                    request.runtime_seed.as_deref(),
                    context,
                )
                .map_err(|error| match error {
                    EntityKernelError::RejectedEntityTx { kind, detail } => {
                        ResidentEntityError::LocalCommandRejected {
                            operation_index,
                            kind,
                            detail,
                        }
                    }
                    error => ResidentEntityError::Entity(error),
                })?;
                accumulated.stage_local_work(
                    accounts,
                    &mut next,
                    operation_index,
                    new_candidate,
                )?;
                let first = input_touch_positions.len();
                for (earlier, account) in std::mem::take(&mut next.resends) {
                    resends.push((first + earlier, account_id(&account)?));
                }
                for work in &next.proposal_work {
                    input_touch_positions.push((account_id(&work.account_id)?, None));
                }
                input_touch_positions.extend(
                    next.account_creates
                        .iter()
                        .map(|seed| (seed.account_id, None)),
                );
                ordered_events.append(&mut next.local_events);
                ordered_hashes.append(&mut next.local_hashes_to_sign);
                entity_apply_micros =
                    entity_apply_micros.saturating_add(phase_started.elapsed().as_micros());
                state = accumulated.merge(next, Some(operation_index));
            }
        }
    }
    if applied_slots.iter().any(Option::is_some) {
        return Err(ResidentEntityError::OperationPlan(
            "ACCOUNT_ROWS_UNCONSUMED".into(),
        ));
    }
    inbound.applied = ordered_applied;
    let forced_responses = forced_responses(&inbound.applied);
    let final_views = local_account_views(
        accounts,
        &accumulated.account_creates,
        &state,
        &[],
        &[],
        &[],
        &[],
        &BTreeMap::new(),
        context,
    )?;
    let phase_started = Instant::now();
    let final_transition = apply_entity_transitions(
        state,
        std::mem::take(&mut accumulated.paybook_changes),
        Vec::new(),
        &BTreeSet::new(),
        Vec::new(),
        &final_views,
        &accumulated.frozen,
        request.local_account_genesis_policy.as_ref(),
        request.entity_authority.as_ref(),
        request.runtime_seed.as_deref(),
        context,
    )?;
    entity_apply_micros = entity_apply_micros.saturating_add(phase_started.elapsed().as_micros());
    let state = accumulated.merge(final_transition, None);
    let admission_owners = std::mem::take(&mut accumulated.admission_owners);
    let mut kernel = crate::kernel::EntityTransitionResult {
        state,
        account_creates: accumulated.account_creates,
        proposal_work: accumulated.proposal_work,
        proposal_origins: accumulated.proposal_origins,
        proposal_tx_origins: accumulated.proposal_tx_origins,
        outputs: accumulated.outputs,
        local_events: accumulated.local_events,
        non_mutating_wake_targets: accumulated.non_mutating_wake_targets,
        routed_entity_outputs: accumulated.routed_entity_outputs,
        j_outputs: accumulated.j_outputs,
        local_hashes_to_sign: accumulated.local_hashes_to_sign,
        account_envelope_mutations: accumulated.account_envelope_mutations,
        paybook_changes: std::mem::take(&mut accumulated.paybook_changes),
        orderbook_deltas: std::mem::take(&mut accumulated.orderbook_deltas),
        resends: Vec::new(),
    };
    // A signed continuation becomes executable only after the ordered inputs, including the J receipt,
    // have committed its workspace. Reuse the ordinary financial reducers;
    // derived work is not a new Entity command or a second durable queue.
    let mut continuations = kernel
        .state
        .settlement_continuations
        .as_ref()
        .map(|rows| rows.text_entries())
        .transpose()?
        .unwrap_or_default();
    continuations.sort_by(|left, right| left.0.cmp(&right.0));
    // One peer that still owes its signature must not block the next one.
    for (counterparty, continuation) in &continuations {
        let txs = crate::local_financial::continuation_txs(
            counterparty,
            continuation,
            &request.expected_proposer_signer_id,
        )?;
        let views = frame_views(accounts, &kernel, &txs, context)?;
        let queued_transition = queues_settlement(&kernel.proposal_work, counterparty);
        match crate::local_financial::select_continuation(
            &kernel.state,
            counterparty,
            continuation,
            &views,
            queued_transition,
            &txs,
        )? {
            crate::local_financial::ContinuationDisposition::Wait => continue,
            crate::local_financial::ContinuationDisposition::Discard(reason) => {
                kernel
                    .state
                    .settlement_continuations
                    .as_mut()
                    .expect("selected continuation")
                    .remove(counterparty)?;
                kernel.local_events.push(EntityFrameEvent::Status {
                    message: format!("Settlement continuation cleared: {reason}"),
                });
                // Two proposals can cross on the way, and the peer may clear ours: the person learns that the withdrawal is over.
                kernel.outputs.push(EntityKernelOutput::SettlementRefused {
                    entity_id: kernel.state.entity_id.clone(),
                    counterparty_id: counterparty.clone(),
                    reason: reason.replace(' ', "_"),
                });
            }
            crate::local_financial::ContinuationDisposition::Execute => {
                let attempt = apply_entity_transitions(
                    kernel.state.clone(),
                    kernel.paybook_changes.clone(),
                    Vec::new(),
                    &BTreeSet::new(),
                    txs,
                    &views,
                    &accumulated.frozen,
                    request.local_account_genesis_policy.as_ref(),
                    request.entity_authority.as_ref(),
                    request.runtime_seed.as_deref(),
                    context,
                );
                // Nobody sent these steps now, so nobody can be refused. When one of them cannot
                // run, none does, and the signed intent waits as it does for a signature.
                let mut next = match attempt {
                    Ok(next) if queues_settlement(&next.proposal_work, counterparty) => next,
                    Ok(_) | Err(EntityKernelError::RejectedEntityTx { .. }) => break,
                    Err(error) => return Err(error.into()),
                };
                accumulated.unadmitted_writes.clear();
                next.state
                    .settlement_continuations
                    .as_mut()
                    .expect("executed continuation")
                    .remove(counterparty)?;
                kernel.state = next.state;
                kernel.account_creates.append(&mut next.account_creates);
                merge_proposal_work(&mut kernel.proposal_work, next.proposal_work);
                kernel.proposal_origins.append(&mut next.proposal_origins);
                kernel
                    .proposal_tx_origins
                    .append(&mut next.proposal_tx_origins);
                kernel.outputs.append(&mut next.outputs);
                kernel.local_events.append(&mut next.local_events);
                kernel
                    .non_mutating_wake_targets
                    .append(&mut next.non_mutating_wake_targets);
                kernel
                    .routed_entity_outputs
                    .append(&mut next.routed_entity_outputs);
                kernel.j_outputs.append(&mut next.j_outputs);
                kernel
                    .local_hashes_to_sign
                    .append(&mut next.local_hashes_to_sign);
                kernel
                    .account_envelope_mutations
                    .append(&mut next.account_envelope_mutations);
                kernel.paybook_changes = next.paybook_changes;
                kernel.orderbook_deltas.append(&mut next.orderbook_deltas);
            }
        }
        break;
    }

    let book_stage_started = Instant::now();
    let capacity = orderbook_capacity(accounts, &kernel, &mut book_debits)?;
    let prepared_book_stage = prepare_orderbook_stage(
        &mut kernel,
        context,
        request.entity_authority.as_ref(),
        &capacity,
        &book_debits,
    )?;
    let paybook_changes = std::mem::take(&mut kernel.paybook_changes);
    commit_book_stage(
        accounts,
        &mut kernel,
        paybook_changes,
        prepared_book_stage,
        context,
        &scheduled_commands,
    )?;
    book_stage_micros = book_stage_micros.saturating_add(book_stage_started.elapsed().as_micros());
    approve_stale_settlement_hankos_again(&mut kernel.state, &inbound.stale_settlement_hankos)?;
    let pending_settlement_hankos = materialize_deferred_settlement_approvals(
        accounts,
        &mut kernel.state,
        &kernel.proposal_work,
        &request.cross_j_opening_sibling_views,
        &mut kernel.local_events,
        &mut kernel.local_hashes_to_sign,
    )?;
    // An unsigned draft is admitted now and proposed only after this frame is certified.
    merge_proposal_work(
        &mut kernel.proposal_work,
        pending_settlement_hankos
            .iter()
            .map(|pending| crate::AccountProposalWork {
                account_id: account_text(pending.account_id),
                txs: vec![pending.draft.tx.clone()],
            })
            .collect(),
    );
    let awaits_certification = pending_settlement_hankos
        .iter()
        .map(|pending| pending.account_id);
    let held_accounts = kernel
        .account_creates
        .iter()
        .map(|seed| seed.account_id)
        .chain(awaits_certification)
        .collect::<BTreeSet<_>>();

    let lending_views = frame_views(accounts, &kernel, &[], context)?;
    for (peer, tx) in crate::lendbook::servicing::withdrawals(&kernel.state, &lending_views)? {
        merge_proposal_work(
            &mut kernel.proposal_work,
            vec![crate::AccountProposalWork {
                account_id: peer,
                txs: vec![tx],
            }],
        );
    }
    for (time, peer, tx) in crate::lendbook::servicing::renewals(&kernel.state, &lending_views)? {
        if time <= kernel.state.timestamp {
            merge_proposal_work(
                &mut kernel.proposal_work,
                vec![crate::AccountProposalWork {
                    account_id: peer,
                    txs: vec![tx],
                }],
            );
        }
    }

    let phase_started = Instant::now();
    let envelope_updates = std::mem::take(&mut kernel.account_envelope_mutations)
        .into_iter()
        .map(|(account, update)| {
            let update = match update {
                crate::AccountEnvelopeMutation::PinPublicAccount => {
                    xln_rscore_batch::AccountEnvelopeUpdate::PinPublicAccount
                }
                crate::AccountEnvelopeMutation::ClearRebalanceActiveQuote => {
                    xln_rscore_batch::AccountEnvelopeUpdate::ClearRebalanceActiveQuote
                }
                crate::AccountEnvelopeMutation::SetRejectedFrameEvidence {
                    reason,
                    frame_hash,
                    frame_hanko,
                } => xln_rscore_batch::AccountEnvelopeUpdate::SetRejectedFrameEvidence {
                    reason,
                    frame_hash,
                    frame_hanko,
                },
                crate::AccountEnvelopeMutation::SetRebalancePolicy { token_id, policy } => {
                    xln_rscore_batch::AccountEnvelopeUpdate::SetRebalancePolicy { token_id, policy }
                }
                crate::AccountEnvelopeMutation::SetRebalanceSubmittedAt {
                    token_id,
                    submitted_at,
                } => xln_rscore_batch::AccountEnvelopeUpdate::SetRebalanceSubmittedAt {
                    token_id,
                    submitted_at,
                },
                crate::AccountEnvelopeMutation::AdoptPostSettlementDispute => {
                    xln_rscore_batch::AccountEnvelopeUpdate::AdoptPostSettlementDispute
                }
                crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                    status,
                    dispute_prepare,
                    active_dispute,
                } => xln_rscore_batch::AccountEnvelopeUpdate::ReplaceDisputeLifecycle {
                    status,
                    dispute_prepare,
                    active_dispute,
                },
                crate::AccountEnvelopeMutation::ApplyDisputeStarted(finality) => {
                    xln_rscore_batch::AccountEnvelopeUpdate::ApplyDisputeStarted(finality)
                }
                crate::AccountEnvelopeMutation::ApplyDisputeFinality(finality) => {
                    xln_rscore_batch::AccountEnvelopeUpdate::ApplyDisputeFinality(finality)
                }
                crate::AccountEnvelopeMutation::ConfirmDisputeBookRemoval { order_id } => {
                    xln_rscore_batch::AccountEnvelopeUpdate::ConfirmDisputeBookRemoval { order_id }
                }
            };
            Ok((account_id(&account)?, vec![update]))
        })
        .collect::<Result<Vec<_>, ResidentEntityError>>()?;
    let envelope_writes = envelope_updates
        .iter()
        .map(|(account, _)| *account)
        .collect::<Vec<_>>();
    let proposable_started = Instant::now();
    let propose = accounts.proposable_account_ids()?;
    let proposable_micros = proposable_started.elapsed().as_micros();
    let prepare_outbound_started = Instant::now();
    // One final Account-stage set. Keep the existing canonical proposal order,
    // merge Entity AccountTxs into it, then append inbound-only Accounts that
    // need their final leaf sealed. Only the transient response obligation
    // crosses the coordinator; exact ACK/proposal bytes stay worker-resident
    // until emission.
    let mut proposal_positions = HashMap::<AccountId, usize>::new();
    let mut proposal_work = Vec::<AccountProposalRow>::new();
    for target in propose {
        proposal_positions.insert(target, proposal_work.len());
        proposal_work.push((target, Vec::new(), AccountResponseObligation::NONE));
    }
    for work in &kernel.proposal_work {
        let target = account_id(&work.account_id)?;
        touch_candidates.push(target);
        if let Some(position) = proposal_positions.get(&target).copied() {
            proposal_work[position].1.extend(work.txs.iter().cloned());
        } else {
            proposal_positions.insert(target, proposal_work.len());
            proposal_work.push((target, work.txs.clone(), AccountResponseObligation::NONE));
        }
    }
    // TS `openAccount` returns the created Account in `accountChanges` even
    // before its first proposal. Keep creation explicit instead of relying on
    // the usual genesis AccountTxs to happen to name the same leaf.
    touch_candidates.extend(kernel.account_creates.iter().map(|seed| seed.account_id));
    for (target, response) in forced_responses {
        if let Some(position) = proposal_positions.get(&target).copied() {
            proposal_work[position].2 = response;
        } else {
            proposal_positions.insert(target, proposal_work.len());
            proposal_work.push((target, Vec::new(), response));
        }
    }
    // `proposeAccountsNow` recovery, in the exact reducer emission order the
    // marker listed. Ids never choose publication order, so a counterparty
    // discovered only here keeps the position this loop appends it at.
    let mut resent = Vec::with_capacity(resend_pending_proposals.len() + resends.len());
    for counterparty in &resend_pending_proposals {
        if !kernel.state.known_accounts.contains(counterparty) {
            // No Account for this counterparty is ordinary progress: nothing
            // is owed, so nothing is emitted. TS logs the same skip.
            eprintln!(
                "RSCORE_PROPOSE_ACCOUNTS_NOW_SKIP entity={} account={counterparty} reason=no_account",
                kernel.state.entity_id,
            );
            continue;
        }
        resent.push(account_id(counterparty)?);
    }
    resent.extend(resends.iter().map(|(_, account)| *account));
    for target in resent {
        if let Some(position) = proposal_positions.get(&target).copied() {
            proposal_work[position].2.resend_pending_proposal = true;
        } else {
            proposal_positions.insert(target, proposal_work.len());
            proposal_work.push((target, Vec::new(), AccountResponseObligation::RESEND));
        }
    }
    for (target, _) in &inbound.touched {
        if !proposal_positions.contains_key(target) {
            proposal_positions.insert(*target, proposal_work.len());
            proposal_work.push((*target, Vec::new(), AccountResponseObligation::NONE));
        }
    }
    // The workers return values to fixed positions, but `propose` above is a
    // post-stage membership set. Reapply the canonical TS queue: work already
    // pending at frame start, then each Account's first accepted input/local
    // touch. A BTree/radix key order must never become flat-outbox order.
    // A frame that only goes out once more changes no Account: it takes its place here, and none in
    // the history of the touched Accounts.
    let mut proposal_order = Vec::new();
    if !resends.is_empty() {
        let mut positions = input_touch_positions.clone();
        for (position, account) in resends.iter().rev() {
            positions.insert(*position, (*account, None));
        }
        proposal_order = interleave_account_touch_positions(positions, &kernel.proposal_origins)?;
    }
    let mut touch_candidates =
        interleave_account_touch_positions(input_touch_positions, &kernel.proposal_origins)?
            .into_iter()
            .chain(touch_candidates)
            .collect::<Vec<_>>();
    proposal_order.extend(&touch_candidates);
    let proposal_work =
        order_proposal_work_by_first_touch(proposal_work, &initially_proposable, &proposal_order)?;
    let proposal_work = select_cross_j_proposal_work(
        accounts,
        &kernel.state,
        proposal_work,
        &held_accounts,
        &request.cross_j_opening_sibling_views,
        cross_j_setup_in_frame,
    )?;
    let prepare_outbound_micros = prepare_outbound_started.elapsed().as_micros();
    let worklist_micros = phase_started.elapsed().as_micros();
    let phase_started = Instant::now();
    accounts.set_credit_contexts(
        kernel
            .state
            .credit
            .contexts(&creditor_anchors)
            .map_err(EntityKernelError::output)?,
    );
    let prepared = accounts
        .prepare_entity_outbound(EntityOutboundRequest {
            owner_entity_id,
            local_certified_board_authority: request.local_certified_board_authority,
            timestamp: request.outbound_timestamp,
            j_height: kernel.state.last_finalized_j_height,
            creates: std::mem::take(&mut kernel.account_creates),
            envelope_updates,
            proposal_work,
            checkpoint_due: request.checkpoint_due,
            post_accounts: request.post_accounts,
        })
        .map_err(|error| match error {
            BatchError::AccountMempoolAdmissionRejected {
                account_id: account,
                tx_index,
                maximum,
            } => {
                match admission_owners
                    .get(&account_text(account))
                    .and_then(|owners| owners.get(tx_index))
                    .copied()
                    .flatten()
                {
                    Some(AdmissionOwner::Local(operation_index)) => {
                        ResidentEntityError::LocalCommandRejected {
                            operation_index,
                            kind: "accountInput",
                            detail: format!(
                                "ACCOUNT_MEMPOOL_ADMISSION_REJECTED:{account}:{tx_index}:{maximum}"
                            ),
                        }
                    }
                    Some(AdmissionOwner::Inbound(row_index)) => {
                        ResidentEntityError::InboundAdmissionRejected {
                            row_index,
                            detail: format!(
                                "ACCOUNT_MEMPOOL_ADMISSION_REJECTED:{account}:{tx_index}:{maximum}"
                            ),
                            with_rows: Vec::new(),
                        }
                    }
                    None => {
                        ResidentEntityError::Account(BatchError::AccountMempoolAdmissionRejected {
                            account_id: account,
                            tx_index,
                            maximum,
                        })
                    }
                }
            }
            error => ResidentEntityError::Account(error),
        })?;
    let failed_routes_started = Instant::now();
    let followups = failed_proposal_followups(&mut kernel.state, &prepared, &mut kernel.outputs)?;
    let failed_followups = followups.len();
    let ended = prepared.proposals().iter();
    let ended = ended
        .filter(|row| !row.ended_openings.is_empty())
        .map(|row| (row.account_id, row.ended_openings.clone()))
        .collect::<Vec<_>>();
    let mut ended_events = BTreeMap::new();
    for (account, ended) in ended {
        let (outputs, events) = end_openings(accounts, &mut kernel.state, account, &ended)?;
        kernel.routed_entity_outputs.extend(outputs);
        ended_events.insert(account, events);
    }
    let failed_routes_micros = failed_routes_started.elapsed().as_micros();
    let mut outbound = accounts.finish_entity_outbound(prepared, followups)?;
    for row in &mut outbound.proposals {
        if let Some(input) = &mut row.outbound_input {
            crate::cross_j::mark_ended_opening(&kernel.state, input);
        }
    }
    let outbound_micros = phase_started.elapsed().as_micros();
    let phase_started = Instant::now();
    let (mut final_events, mut final_hashes, final_presigned) = collect_round_certification(
        &EntityRoundResult::default(),
        &outbound,
        std::mem::take(&mut kernel.local_events),
        &mut ended_events,
        &mut collisions,
    )?;
    final_hashes.extend(std::mem::take(&mut kernel.local_hashes_to_sign));
    ordered_events.append(&mut final_events);
    ordered_hashes.append(&mut final_hashes);
    for (hash, witness) in final_presigned {
        if ordered_presigned.insert(hash.clone(), witness).is_some() {
            return Err(ResidentEntityError::ManifestWitnessDuplicate(hash));
        }
    }
    let mut entity_frame_events = ordered_events;
    apply_collision_fixups(
        &mut entity_frame_events,
        &collisions,
        &kernel.proposal_tx_origins,
    )?;
    let secondary_hashes = ordered_hashes;
    let presigned_manifest = ordered_presigned;
    // Worklist membership alone is not a TS history touch: an Entity envelope
    // update can freeze an initially-proposable Account before the proposal
    // phase. Local admissions (including same-round HTLC followups) are always
    // explicit storage changes. Proposal attempts count only when TS returns
    // `accountChanged`: Proposed, or Idle after removing rejected txs. A fully
    // deferred/pending/forced-ACK Idle row leaves Account storage unchanged.
    touch_candidates.extend(outbound.admissions.iter().map(|row| row.account_id));
    touch_candidates.extend(
        outbound
            .proposals
            .iter()
            .filter(|row| proposal_records_account_change(row))
            .map(|row| row.account_id),
    );
    let actual_touches = inbound
        .touched
        .iter()
        .chain(outbound.touched.iter())
        .map(|(account_id, _)| *account_id)
        .collect::<BTreeSet<_>>();
    // TS names the Accounts of each phase first. Every other one that the frame claimed follows, a resent
    // one too: the signed root covers it, so the next checkpoint must hold it. A marker claims no Account
    // that has nothing to send again. A cross-market setup frame proposes nothing and claims only what its
    // handlers named: an Account that merely waits is not written there.
    let sends = outbound.proposals.iter().map(|row| row.account_id);
    let sends = sends.collect::<BTreeSet<_>>();
    let mut idle = BTreeSet::new();
    for counterparty in &resend_pending_proposals {
        idle.insert(account_id(counterparty)?);
    }
    idle.extend(resends.iter().map(|(_, account)| *account));
    let account_touch_order = canonical_account_touch_order(
        leading_touches
            .into_iter()
            .chain(touch_candidates)
            .chain(envelope_writes)
            .chain(
                actual_touches
                    .iter()
                    .copied()
                    .filter(|_| !cross_j_setup_in_frame)
                    .filter(|id| !idle.contains(id) || sends.contains(id)),
            ),
        &actual_touches,
        accumulated.unadmitted_writes,
    );
    let finalize_micros = phase_started.elapsed().as_micros();
    report_resident_round_profile(
        [
            inbound_micros,
            commits_micros,
            entity_apply_micros,
            book_stage_micros,
            j_ingress_micros,
            worklist_micros,
            proposable_micros,
            prepare_outbound_micros,
            failed_routes_micros,
            outbound_micros,
            finalize_micros,
        ],
        total_started.elapsed().as_micros(),
        account_ranges,
        local_operations,
        failed_followups,
        pending_settlement_hankos.len(),
    );
    let current_entity_id = kernel.state.entity_id.clone();
    crate::j_batch::broadcast::retain_first(
        &mut kernel.routed_entity_outputs,
        &current_entity_id,
        // Individual command lists already handled their own final broadcast.
        // A no-op in an earlier command cannot own a later command's draft.
        manual_broadcast_in_input
            && kernel
                .state
                .j_batch_state
                .as_ref()
                .is_some_and(|lane| lane.sent_batch.is_some()),
    );
    let routed_entity_outputs = std::mem::take(&mut kernel.routed_entity_outputs)
        .into_iter()
        .map(|output| {
            output.bind_projected_target_signer(
                &current_entity_id,
                &request.expected_proposer_signer_id,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    kernel
        .state
        .record_emitted_self_continuations(&routed_entity_outputs)?;
    Ok(ResidentEntityCoreResult {
        state: kernel.state,
        outputs: kernel.outputs,
        entity_frame_events,
        secondary_hashes,
        presigned_manifest,
        inbound,
        outbound,
        non_mutating_wake_targets: kernel.non_mutating_wake_targets,
        routed_entity_outputs,
        j_outputs: kernel.j_outputs,
        account_touch_order,
        pending_settlement_hankos,
        proposal_work: kernel.proposal_work,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use num_bigint::BigInt;
    use xln_rscore_batch::{
        AccountAdmissionVerdict, AccountSeed, DroppedRow, EngineGeneration, EntityRoundResult,
        ProposalRow, ProposedRow,
    };
    use xln_rscore_engine::{
        AccountConsensus, AccountDisputeConfig, AccountDomain, AccountIdentity, AccountReplica,
        AccountState, BoardDelays, DepositoryAddress, DisputeDraft, OutboundAck, ReceiverClock,
        SigningIdentity, SwapMarketPolicy, TokenId, WatchSeed, derive_signer_key,
    };

    use super::*;

    #[test]
    fn same_frame_j_dispute_overrides_earlier_active_book_view() {
        use crate::AccountEnvelopeMutation as Mutation;
        let local = [
            (
                "bid".to_owned(),
                Mutation::ReplaceDisputeLifecycle {
                    status: "active".into(),
                    dispute_prepare: None,
                    active_dispute: None,
                },
            ),
            (
                "ask".to_owned(),
                Mutation::ReplaceDisputeLifecycle {
                    status: "dispute_preparing".into(),
                    dispute_prepare: None,
                    active_dispute: None,
                },
            ),
        ];
        let ingress = [
            (
                "bid".to_owned(),
                Mutation::ApplyDisputeStarted(xln_rscore_engine::AccountDisputeStartedFinality {
                    j_nonce: 2,
                    active_dispute: xln_rscore_protocol::CanonicalValue::Null,
                }),
            ),
            (
                "final".to_owned(),
                Mutation::ApplyDisputeFinality(xln_rscore_engine::AccountDisputeFinality {
                    finalized_j_nonce: 2,
                    finalized_token_ids: vec![],
                }),
            ),
            ("peer".to_owned(), Mutation::ClearRebalanceActiveQuote),
        ];
        assert_eq!(
            account_activity(&[&local[..], &ingress].concat()),
            BTreeMap::from([("bid", false), ("ask", false), ("final", false)])
        );
    }

    #[test]
    fn lending_view_requests_never_truncate_peer_tokens() {
        use crate::{CanonicalEntityTx, EntityTxKind};
        let peer = format!("0x{}", "22".repeat(32));
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1000);
        state.known_accounts.insert(peer.clone());
        for kind in [
            EntityTxKind::LendingOffer,
            EntityTxKind::LendingApprove,
            EntityTxKind::LendingRepay,
        ] {
            for raw in [1, 65535, 65536, 65537, 4294967297, 9007199254740991] {
                let key = if kind == EntityTxKind::LendingApprove {
                    "borrowerEntityId"
                } else {
                    "hubEntityId"
                };
                let tx = CanonicalEntityTx::from_frame_projection(
                    kind,
                    crate::lendbook::state::obj(vec![
                        (key, crate::lendbook::state::s(&peer)),
                        ("tokenId", crate::lendbook::state::n(raw)),
                    ]),
                )
                .unwrap();
                let requests = local_financial_view_requests(
                    &state,
                    &[LocalEntityFinancialTx::LendingCommand(tx)],
                    &[],
                    &DeterministicContext::hlt_default(),
                )
                .unwrap();
                assert_eq!(requests.len(), 1);
                let expected = crate::lendbook::state::account_token(raw)
                    .into_iter()
                    .collect::<Vec<_>>();
                assert_eq!(requests[0].1.token_ids, expected, "{kind:?} token {raw}");
            }
        }
    }

    #[test]
    fn a_credit_change_reads_the_signed_limit_of_its_own_token() {
        let peer = format!("0x{}", "22".repeat(32));
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1000);
        let token_id = xln_rscore_engine::TokenId::new(7).expect("token");
        let change = LocalEntityFinancialTx::ExtendCredit(crate::ExtendCreditEntityTx {
            counterparty_entity_id: peer.clone(),
            token_id,
            amount: 1.into(),
        });
        let context = DeterministicContext::hlt_default();
        let requested = |state: &EntityStateSlice| {
            local_financial_view_requests(state, std::slice::from_ref(&change), &[], &context)
                .expect("requests")
        };
        assert!(requested(&state).is_empty(), "an unknown Account");
        state.known_accounts.insert(peer);
        let requests = requested(&state);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].1.token_ids, [token_id]);
    }

    #[test]
    fn cross_j_r6_h69_scheduled_collective_partition_preserves_external_and_mixed_outputs() {
        let projected = |kind| {
            crate::LocalEntityOutputTx::Projected(
                crate::CanonicalEntityTx::from_frame_projection(
                    kind,
                    CanonicalValue::Object(Vec::new()),
                )
                .unwrap(),
            )
        };
        let mut output = crate::LocalEntityOutput {
            entity_id: "HUB".into(),
            target_signer_id: None,
            entity_txs: vec![projected(crate::EntityTxKind::JBroadcast)],
        };
        assert!(is_scheduled_collective_output("hub", &output));
        output.entity_id = "peer".into();
        assert!(!is_scheduled_collective_output("hub", &output));
        output.entity_id = "hub".into();
        for kind in [
            crate::EntityTxKind::Chat,
            crate::EntityTxKind::MaterializeCrossJurisdictionClear,
            crate::EntityTxKind::RuntimeOutput,
            crate::EntityTxKind::ScheduledWake,
        ] {
            output.entity_txs.push(projected(kind));
            assert!(
                !is_scheduled_collective_output("hub", &output),
                "mixed outputs must remain whole in the external lane: {kind:?}"
            );
            output.entity_txs.pop();
        }
        output.entity_txs.clear();
        assert!(!is_scheduled_collective_output("hub", &output));
    }

    #[test]
    fn cross_j_r6_h68_committed_account_kick_uses_each_successful_input_in_order() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 2_000);
        state.hub_rebalance_config = Some(CanonicalValue::Object(Vec::new()));
        let row = |position, account, ready| xln_rscore_batch::AccountInputResult {
            operation_index: position,
            account_id: AccountId::from_bytes([account; 32]),
            verdict: AccountInputVerdict::AckAccepted { height: 1 },
            response: None,
            rebalance_work_after_input: ready,
        };
        let first = row(0, 0xbb, true);
        let cleared_later = row(1, 0xbb, false);
        schedule_committed_account_work(&mut state, &[first, cleared_later]).unwrap();
        let hook = state
            .crontab
            .as_ref()
            .unwrap()
            .hooks
            .values()
            .next()
            .unwrap();
        assert_eq!(hook.trigger_at, 2_000);
        assert_eq!(
            hook.kind,
            ScheduledHookKind::HubRebalanceKick {
                reason: "account_frame_committed".into(),
                counterparty_id: format!("0x{}", "bb".repeat(32)),
            }
        );
        let later = row(2, 0xaa, true);
        schedule_committed_account_work(&mut state, std::slice::from_ref(&later)).unwrap();
        let expected = state.crontab.clone();
        assert_eq!(expected.as_ref().unwrap().hooks.len(), 1);
        assert!(
            matches!(expected.as_ref().unwrap().hooks.values().next().unwrap().kind,
            ScheduledHookKind::HubRebalanceKick { ref counterparty_id, .. }
                if counterparty_id == &format!("0x{}", "aa".repeat(32)))
        );

        let mut rejected = row(3, 0xcc, true);
        rejected.verdict = AccountInputVerdict::AckRejected {
            reason: "invalid signature".into(),
        };
        schedule_committed_account_work(&mut state, &[rejected]).unwrap();
        assert_eq!(state.crontab, expected);
        state
            .crontab
            .as_mut()
            .unwrap()
            .tasks
            .get_mut(&crate::CrontabTaskMethod::HubRebalance)
            .unwrap()
            .last_run = state.timestamp;
        let already_ran = state.crontab.clone();
        schedule_committed_account_work(&mut state, &[row(4, 0xdd, true)]).unwrap();
        assert_eq!(
            state.crontab, already_ran,
            "same logical tick cannot rearm the task"
        );
        let mut non_hub = EntityStateSlice::empty(state.entity_id.clone(), state.timestamp);
        let before = non_hub.crontab.clone();
        schedule_committed_account_work(&mut non_hub, &[later]).unwrap();
        assert_eq!(non_hub.crontab, before);
    }

    fn admitted_cross_j(kind: crate::EntityTxKind) -> crate::AdmittedLocalEntityTx {
        crate::AdmittedLocalEntityTx {
            signer_id: "signer".into(),
            board_epoch: 1,
            tx: crate::LocalEntityTx::CrossJurisdiction(
                crate::CanonicalEntityTx::from_frame_projection(
                    kind,
                    CanonicalValue::Object(Vec::new()),
                )
                .expect("canonical setup marker"),
            ),
        }
    }

    fn admitted_cross_j_runtime_output(kind: crate::EntityTxKind) -> crate::AdmittedLocalEntityTx {
        crate::AdmittedLocalEntityTx {
            signer_id: "target-signer".into(),
            board_epoch: 1,
            tx: crate::LocalEntityTx::RuntimeOutput(crate::CrossJurisdictionRuntimeOutput {
                source_entity_id: "source-entity".into(),
                source_signer_id: "source-signer".into(),
                target_entity_id: "target-entity".into(),
                entity_txs: vec![
                    crate::CanonicalEntityTx::from_frame_projection(
                        kind,
                        CanonicalValue::Object(Vec::new()),
                    )
                    .expect("canonical nested setup marker"),
                ],
            }),
        }
    }

    #[test]
    fn cross_j_setup_predicate_matches_typescript_setup_kinds() {
        for kind in [
            crate::EntityTxKind::MaterializeCrossJurisdictionSwap,
            crate::EntityTxKind::MaterializeCrossJurisdictionClear,
            crate::EntityTxKind::RegisterCrossJurisdictionSwap,
        ] {
            assert!(frame_contains_cross_j_setup(&[
                ResidentEntityOperation::Local(vec![admitted_cross_j(kind)])
            ]));
            assert!(frame_contains_cross_j_setup(&[
                ResidentEntityOperation::Local(vec![admitted_cross_j_runtime_output(kind)])
            ]));
        }
        assert!(!frame_contains_cross_j_setup(&[
            ResidentEntityOperation::Local(vec![admitted_cross_j(
                crate::EntityTxKind::CrossJurisdictionFillNotice
            )])
        ]));
    }

    fn setup_barrier_test_accounts() -> (ResidentConsensusEngine, EntityId, AccountId) {
        const SEED: &str = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
        const SIGNER: &str = "setup-barrier-owner";
        let signer = SigningIdentity::lazy_from_seed(SEED, SIGNER, 1, 1, BoardDelays::default())
            .expect("signer");
        let owner =
            EntityId::parse(&format!("0x{}", hex::encode(signer.entity_id()))).expect("owner");
        let peer = EntityId::parse(&format!("0x{}", "22".repeat(32))).expect("peer");
        let account_id = AccountId::from_bytes(*peer.as_bytes());
        let (left, right) = if owner < peer {
            (owner.clone(), peer)
        } else {
            (peer, owner.clone())
        };
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31_337,
                DepositoryAddress::parse("0x8888888888888888888888888888888888888888")
                    .expect("depository"),
            )
            .expect("domain"),
            left,
            right,
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
        )
        .expect("identity");
        let replica = AccountReplica::new(
            owner.clone(),
            AccountState::new(
                identity,
                AccountDisputeConfig::new(10, 10).expect("dispute config"),
                Vec::new(),
            )
            .expect("state"),
        )
        .expect("replica");
        let consensus = AccountConsensus::new(replica);
        let seed = AccountSeed {
            account_id,
            replica: consensus.replica().clone(),
            consensus: Some(consensus.consensus_snapshot()),
        };
        let accounts = ResidentConsensusEngine::restore(
            EngineGeneration::from_bytes([0x53; 8]),
            1,
            0,
            derive_signer_key(SEED, SIGNER).expect("signer key"),
            SIGNER.into(),
            Arc::new(SwapMarketPolicy::default()),
            vec![seed],
        )
        .expect("resident accounts");
        (accounts, owner, account_id)
    }

    fn enter_setup_barrier_test_round(
        accounts: &mut ResidentConsensusEngine,
        owner: &EntityId,
        expected_accounts_root: [u8; 32],
    ) {
        accounts
            .entity_inbound(EntityInboundRequest {
                owner_entity_id: *owner.as_bytes(),
                expected_accounts_root,
                clock: ReceiverClock {
                    entity_timestamp: 1_700_000_000_000,
                    finalized_j_height: 100,
                },
                owning_entity_is_hub: false,
                rows: Vec::new(),
                post_accounts: false,
            })
            .expect("enter Account round");
    }

    fn setup_barrier_test_outbound(
        owner: &EntityId,
        proposal_work: Vec<SelectedAccountProposalRow>,
    ) -> EntityOutboundRequest {
        EntityOutboundRequest {
            owner_entity_id: *owner.as_bytes(),
            local_certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Lazy,
            timestamp: 1_700_000_000_000,
            j_height: 100,
            creates: Vec::new(),
            envelope_updates: Vec::new(),
            proposal_work,
            checkpoint_due: false,
            post_accounts: false,
        }
    }

    fn local_account_effects(
        owner: &EntityId,
        peer: AccountId,
        txs: Vec<AccountTx>,
    ) -> crate::kernel::EntityTransitionResult {
        let mut next = crate::kernel::EntityTransitionResult::unchanged(
            EntityStateSlice::empty(owner.to_string(), 0),
            PaybookChanges::default(),
        );
        next.proposal_work.push(AccountProposalWork {
            account_id: account_text(peer),
            txs,
        });
        next
    }

    #[test]
    fn repeated_credit_claims_the_candidate_without_staging_another_tx() {
        let (mut accounts, owner, peer) = setup_barrier_test_accounts();
        let root = accounts.accounts_root();
        enter_setup_barrier_test_round(&mut accounts, &owner, root);
        let credit = AccountTx::SetCreditLimit {
            token_id: TokenId::new(1).unwrap(),
            amount: 7.into(),
        };
        let command = || local_account_effects(&owner, peer, vec![credit.clone()]);
        let mut frame = EntityTransitionAccumulator::default();
        let mut first = command();
        frame
            .stage_local_work(&mut accounts, &mut first, 0, true)
            .unwrap();
        assert_eq!(first.proposal_work, command().proposal_work);
        assert!(frame.unadmitted_writes.is_empty());
        frame.merge(first, Some(0));
        let mut duplicate = command();
        frame
            .stage_local_work(&mut accounts, &mut duplicate, 1, true)
            .unwrap();
        assert!(duplicate.proposal_work.is_empty());
        assert_eq!(frame.unadmitted_writes, [peer]);

        let sent = accounts
            .entity_outbound(setup_barrier_test_outbound(
                &owner,
                vec![(
                    peer,
                    frame.proposal_work.remove(0).txs,
                    BatchAccountSelection::WholeMempool,
                    AccountResponseObligation::NONE,
                )],
            ))
            .unwrap();
        assert!(sent.proposals[0].proposed.is_some());
        accounts.complete_entity_round();
        enter_setup_barrier_test_round(&mut accounts, &owner, sent.accounts_root);
        let mut pending = command();
        let mut frame = EntityTransitionAccumulator::default();
        frame
            .stage_local_work(&mut accounts, &mut pending, 0, true)
            .unwrap();
        assert!(pending.proposal_work.is_empty());
        let other = AccountId::from_bytes([0x33; 32]);
        let changed = BTreeSet::from([other]);
        let dirty = frame.unadmitted_writes.iter().copied();
        let touches = canonical_account_touch_order([other], &changed, dirty);
        assert_eq!(touches, [other, peer]);
        // A bare protocol step keeps the shell. A new command snapshots it.
        frame
            .stage_local_work(&mut accounts, &mut pending, 1, false)
            .unwrap();
        assert_eq!(frame.unadmitted_writes, [peer]);
        frame
            .stage_local_work(&mut accounts, &mut pending, 2, true)
            .unwrap();
        assert!(frame.unadmitted_writes.is_empty());
    }

    #[test]
    fn conflicting_claim_refuses_only_its_row_and_keeps_the_write() {
        use xln_rscore_engine::{AccountSettledEvent, JEventClaimTx, JEventMetadata};

        let (mut accounts, owner, peer) = setup_barrier_test_accounts();
        let root = accounts.accounts_root();
        enter_setup_barrier_test_round(&mut accounts, &owner, root);
        let other = EntityId::parse(&account_text(peer)).unwrap();
        let (left, right) = if owner < other {
            (owner.clone(), other)
        } else {
            (other, owner.clone())
        };
        let event = JurisdictionEvent::AccountSettled(AccountSettledEvent {
            metadata: JEventMetadata::default(),
            left_entity: left,
            right_entity: right,
            token_id: TokenId::new(1).unwrap(),
            left_reserve: 0.into(),
            right_reserve: 0.into(),
            collateral: 100.into(),
            ondelta: 0.into(),
            nonce: 1,
        });
        let claim = |hash| {
            AccountTx::JEventClaim(JEventClaimTx {
                j_height: 8,
                j_block_hash: [hash; 32],
                events: vec![event.clone()],
            })
        };
        let mut frame = EntityTransitionAccumulator::default();
        let mut mixed = local_account_effects(&owner, peer, vec![claim(1), claim(2)]);
        frame
            .stage_local_work(&mut accounts, &mut mixed, 0, true)
            .unwrap();
        assert_eq!(mixed.proposal_work[0].txs, [claim(1)]);
        frame.merge(mixed, Some(0));
        let mut refused = local_account_effects(&owner, peer, vec![claim(2)]);
        frame
            .stage_local_work(&mut accounts, &mut refused, 1, true)
            .unwrap();
        assert!(refused.proposal_work.is_empty());
        assert_eq!(frame.unadmitted_writes, [peer]);
        let changed = BTreeSet::from([peer]);
        let touches = canonical_account_touch_order([peer], &changed, frame.unadmitted_writes);
        assert_eq!(touches, [peer]);
    }

    #[test]
    fn profile_public_account_updates_the_owning_worker_without_a_proposal() {
        let (mut accounts, owner, peer) = setup_barrier_test_accounts();
        let base = accounts.accounts_root();
        enter_setup_barrier_test_round(&mut accounts, &owner, base);
        assert!(accounts.active_public_pinned_accounts().is_empty());
        let mut request = setup_barrier_test_outbound(&owner, Vec::new());
        request.envelope_updates.push((
            peer,
            vec![xln_rscore_batch::AccountEnvelopeUpdate::PinPublicAccount],
        ));
        let result = accounts.entity_outbound(request).unwrap();
        assert!(result.proposals.is_empty());
        assert_ne!(base, result.accounts_root);
        assert!(accounts.active_public_pinned_accounts().contains(&peer));
        accounts.complete_entity_round();
        assert!(accounts.active_public_pinned_accounts().contains(&peer));

        // The opening of another Account counts this one, though the command does not name it.
        enter_setup_barrier_test_round(&mut accounts, &owner, result.accounts_root);
        let depository = DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).unwrap();
        let open = crate::local_financial::OpenAccountEntityTx {
            target_entity_id: format!("0x{}", "33".repeat(32)),
            dispute_config: AccountDisputeConfig::new(10, 10).unwrap(),
            account_domain: AccountDomain::new(31_337, depository).unwrap(),
            watch_seed: WatchSeed::parse(&format!("0x{}", "99".repeat(32))).unwrap(),
            credit_amount: None,
            token_id: TokenId::new(1).unwrap(),
            pin_public: true,
            rebalance_policy: None,
        };
        let opening = crate::AdmittedLocalEntityTx {
            signer_id: "owner".into(),
            board_epoch: 0,
            tx: crate::LocalEntityTx::Financial(LocalEntityFinancialTx::OpenAccount(open)),
        };
        let views = local_account_views(
            &mut accounts,
            &[],
            &EntityStateSlice::empty(owner.to_string(), 0),
            &[opening],
            &[],
            &[],
            &[],
            &BTreeMap::new(),
            &DeterministicContext::hlt_default(),
        )
        .unwrap();
        assert!(views[&account_text(peer)].public_pinned);
    }

    #[test]
    fn setup_barrier_keeps_admissions_and_releases_the_next_account_work_frame() {
        let (mut accounts, owner, account) = setup_barrier_test_accounts();
        let admitted = AccountTx::AddDelta {
            token_id: TokenId::new(7).expect("token"),
        };
        let base_root = accounts.accounts_root();
        enter_setup_barrier_test_round(&mut accounts, &owner, base_root);
        let held = select_cross_j_proposal_work(
            &mut accounts,
            &EntityStateSlice::empty(owner.to_string(), 0),
            vec![(
                account,
                vec![admitted.clone()],
                AccountResponseObligation::NONE,
            )],
            &BTreeSet::new(),
            &[],
            true,
        )
        .expect("setup barrier selection");
        assert_eq!(held[0].1, vec![admitted]);
        assert_eq!(held[0].2, BatchAccountSelection::Defer);
        let setup_result = accounts
            .entity_outbound(setup_barrier_test_outbound(&owner, held))
            .expect("setup-frame outbound");
        assert!(matches!(
            setup_result.admissions[0].verdict,
            AccountAdmissionVerdict::Admitted { count: 1 }
        ));
        assert!(setup_result.proposals.is_empty());
        accounts.complete_entity_round();

        enter_setup_barrier_test_round(&mut accounts, &owner, setup_result.accounts_root);
        let released = select_cross_j_proposal_work(
            &mut accounts,
            &EntityStateSlice::empty(owner.to_string(), 0),
            vec![(account, Vec::new(), AccountResponseObligation::NONE)],
            &BTreeSet::new(),
            &[],
            false,
        )
        .expect("next-frame selection");
        assert_eq!(released[0].2, BatchAccountSelection::WholeMempool);
        let next_result = accounts
            .entity_outbound(setup_barrier_test_outbound(&owner, released))
            .expect("next-frame outbound");
        assert_eq!(next_result.proposals.len(), 1);
        assert!(next_result.proposals[0].proposed.is_some());
    }

    #[test]
    fn rollback_status_events_match_typescript_order_and_text() {
        let mut events = Vec::new();
        append_rollback_events(
            &mut events,
            4,
            Some(xln_rscore_engine::RolledBackProposal {
                height: 4,
                restored: 1,
                proposed: 1,
            }),
        );
        assert_eq!(
            events,
            vec![
                EntityFrameEvent::Status {
                    message: "🔄 ROLLBACK: Discarded our frame 4, restored 1/1 txs to mempool"
                        .into(),
                },
                EntityFrameEvent::Status {
                    message: "📥 Accepted LEFT's frame 4 (we are RIGHT, deterministic tiebreaker)"
                        .into(),
                },
            ],
        );
    }

    #[test]
    fn collision_winner_status_events_match_typescript_order_and_text() {
        let mut events = Vec::new();
        append_collision_ignored_events(&mut events, 4, 2);
        assert_eq!(
            events,
            vec![
                EntityFrameEvent::Status {
                    message: "📤 LEFT-WINS: Ignored RIGHT's frame 4 (waiting for their ACK)".into(),
                },
                EntityFrameEvent::Status {
                    message: "⚠️ LEFT has 2 pending txs while waiting for RIGHT's ACK".into(),
                },
            ],
        );
    }

    #[test]
    fn proposal_work_preserves_h324_first_touch_output_order() {
        let first =
            account_id("0x08286d512d51f32c654f7fba4570fe654d1042bf327218e8811040bdae81ec74")
                .expect("first H324 target");
        let second =
            account_id("0xb08ede7cef128e8ea974eb0cafb00b35127a2563f4f08bab4c1b7ef0b26fdb12")
                .expect("second H324 target");
        let post_stage_membership_order = vec![
            (second, Vec::new(), AccountResponseObligation::NONE),
            (first, Vec::new(), AccountResponseObligation::ACK),
        ];

        let ordered =
            order_proposal_work_by_first_touch(post_stage_membership_order, &[], &[first, second])
                .expect("positional proposal order");

        assert_eq!(
            ordered
                .iter()
                .map(|(account_id, _, _)| account_text(*account_id))
                .collect::<Vec<_>>(),
            vec![account_text(first), account_text(second)],
        );
        assert!(
            ordered[0].2.ack,
            "the first-touch forced ACK keeps its slot"
        );
    }

    #[test]
    fn cross_j_r4_h28_credit_before_inbound_first_touch_keeps_primed_prefix() {
        let credit =
            account_id("0xe9607455f42b2e29f49728922dd42b798a068a09c691d1c631bb0ea5cbc9fcf5")
                .unwrap();
        let inbound =
            account_id("0xeb3418da09e219acab1d25cd97c4b948a706a27f6ce8b9fdb0fcbadfc3c715f3")
                .unwrap();
        let changed = BTreeSet::from([credit, inbound]);
        let touches = interleave_account_touch_positions(
            [
                (credit, None),
                (credit, None),
                (credit, None),
                (inbound, Some(0)),
            ],
            &[],
        )
        .unwrap();
        assert_eq!(
            canonical_account_touch_order(touches.iter().copied(), &changed, []),
            vec![credit, inbound]
        );
        let primed = AccountId::from_bytes([0x11; 32]);
        let proposals = order_proposal_work_by_first_touch(
            vec![
                (inbound, Vec::new(), AccountResponseObligation::ACK),
                (credit, Vec::new(), AccountResponseObligation::NONE),
                (primed, Vec::new(), AccountResponseObligation::NONE),
            ],
            &[primed],
            &touches,
        )
        .unwrap();
        assert_eq!(
            proposals
                .iter()
                .map(|(account, _, _)| *account)
                .collect::<Vec<_>>(),
            vec![primed, credit, inbound],
            "initially-ready work precedes new work in original EntityTx order",
        );
        assert!(proposals[2].2.ack, "the later inbound keeps its forced ACK");

        let forwarded = AccountId::from_bytes([0x33; 32]);
        let later = AccountId::from_bytes([0x44; 32]);
        assert_eq!(
            interleave_account_touch_positions(
                [(credit, None), (inbound, Some(0)), (later, Some(1))],
                &[(account_text(forwarded), 0)],
            )
            .unwrap(),
            vec![credit, inbound, forwarded, later]
        );
    }

    #[test]
    fn envelope_only_leaf_change_is_not_a_runtime_account_history_touch() {
        let envelope_only = AccountId::from_bytes([0x11; 32]);
        let inbound_account = AccountId::from_bytes([0x22; 32]);
        let proposed_account = AccountId::from_bytes([0x33; 32]);
        // `changed` is the Account-forest evidence: all three leaves moved and
        // therefore all three contribute to the committed Entity root.
        let changed = BTreeSet::from([envelope_only, inbound_account, proposed_account]);

        // TS storageChanges names the genuine Account input and proposal, but
        // not an Entity-owned ReplaceDisputeLifecycle envelope mutation.
        let touches = canonical_account_touch_order(
            [inbound_account, proposed_account, inbound_account],
            &changed,
            [],
        );

        assert_eq!(touches, vec![inbound_account, proposed_account]);
        assert!(!touches.contains(&envelope_only));
    }

    #[test]
    fn idle_proposal_alone_does_not_claim_a_writable_account() {
        let changed_input = AccountId::from_bytes([0x44; 32]);
        let no_op_proposal = AccountId::from_bytes([0x55; 32]);
        let changed = BTreeSet::from([changed_input]);

        assert_eq!(
            canonical_account_touch_order([changed_input, no_op_proposal], &changed, []),
            vec![changed_input],
        );
    }

    #[test]
    fn one_entity_tx_account_changes_match_typescript_sorted_unique_order() {
        let lower = AccountId::from_bytes([0x11; 32]);
        let higher = AccountId::from_bytes([0xee; 32]);
        assert_eq!(
            canonical_entity_tx_account_changes([higher, lower, higher]),
            vec![lower, higher],
        );
    }

    #[test]
    fn an_idle_proposal_signs_nothing_and_records_only_removed_transactions() {
        let row = |disposition| ProposalRow {
            account_id: AccountId::from_bytes([0x66; 32]),
            outbound_input: None,
            proposed: None,
            dropped: vec![DroppedRow {
                index: 0,
                tx_digest: [0x77; 32],
                code: "TEST",
                message: "test".into(),
                disposition,
            }],
            failed_htlc_locks: Vec::new(),
            failed_direct_payments: Vec::new(),
            refused_lending_draws: Vec::new(),
            ended_openings: Vec::new(),
        };

        assert!(!proposal_records_account_change(&row(
            Disposition::Deferred
        )));
        assert!(proposal_records_account_change(&row(Disposition::Removed)));

        // Same rule as TypeScript: an attempt without a frame signs nothing.
        let outbound = EntityRoundResult {
            proposals: vec![row(Disposition::Deferred), row(Disposition::Removed)],
            ..EntityRoundResult::default()
        };
        let (events, hashes, presigned) = collect_round_certification(
            &EntityRoundResult::default(),
            &outbound,
            Vec::new(),
            &mut BTreeMap::new(),
            &mut Vec::new(),
        )
        .expect("certification");
        assert!(events.is_empty() && hashes.is_empty() && presigned.is_empty());
    }

    fn pending_route(hash_byte: u8) -> crate::PaybookEntry {
        crate::PaybookEntry {
            hashlock: format!("0x{}", format!("{hash_byte:02x}").repeat(32)),
            description: None,
            token_id: Some(1),
            amount: Some(BigInt::from(1)),
            sender_lock_amount: None,
            started_at_ms: Some(1),
            originated: true,
            inbound_entity: None,
            outbound_entity: None,
            inbound_settled: false,
            outbound_settled: false,
            secret: None,
            secret_ack_pending: false,
            secret_ack_started_at: None,
            secret_ack_deadline_at: None,
            revealed_on_chain: false,
            pending_fee: None,
            created_timestamp: 1,
        }
    }

    #[test]
    fn only_a_user_named_account_may_be_absent_from_the_view_requests() {
        let peer = format!("0x{}", "33".repeat(32));
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 2);
        let mut entry = pending_route(0xaa);
        entry.outbound_entity = Some(peer.clone());
        let hashlock = entry.hashlock.clone();
        let mut changes = PaybookChanges::default();
        changes.put(entry).expect("paybook entry");
        changes.commit_sequential(&mut state).expect("commit");
        let requested = |state: &EntityStateSlice, tx| {
            local_financial_view_requests(state, &[tx], &[], &DeterministicContext::hlt_default())
                .expect("requests")
                .into_iter()
                .map(|(account, _)| account_text(account))
                .collect::<Vec<_>>()
        };
        let prepare = LocalEntityFinancialTx::PrepareDispute(
            crate::local_financial::PrepareDisputeEntityTx {
                counterparty_entity_id: peer.clone(),
                description: None,
                min_cooldown_ms: 0,
                cross_jurisdiction_route_id: None,
                starter_initial_arguments: None,
            },
        );
        // The committed route names this peer, so a missing Account must reach the engine and stop.
        let timeouts = LocalEntityFinancialTx::ProcessHtlcTimeouts(
            crate::local_financial::ProcessHtlcTimeoutsEntityTx {
                expired_locks: vec![(peer.clone(), hashlock)],
            },
        );
        assert_eq!(requested(&state, prepare.clone()), Vec::<String>::new());
        assert_eq!(requested(&state, timeouts), std::slice::from_ref(&peer));
        state.known_accounts.insert(peer.clone());
        assert_eq!(requested(&state, prepare), [peer]);
    }

    #[test]
    fn paybook_hashlocks_create_independent_stage_two_jobs() {
        let mut changes = PaybookChanges::default();
        for hash_byte in [0x00, 0x7f, 0xff] {
            changes.put(pending_route(hash_byte)).expect("route");
        }
        let slots = partition_paybook_pending(changes.into_pending()).expect("slots");
        let active = slots
            .iter()
            .enumerate()
            .filter_map(|(slot, rows)| (!rows.is_empty()).then_some(slot))
            .collect::<Vec<_>>();

        assert_eq!(active, vec![0x00, 0x7f, 0xff]);
    }

    #[test]
    fn transition_accumulator_preserves_uncommitted_paybook_writes() {
        let hashlock = format!("0x{}", "ab".repeat(32));
        let state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1_000);
        let mut paybook_changes = PaybookChanges::default();
        paybook_changes
            .put(crate::PaybookEntry {
                hashlock: hashlock.clone(),
                description: None,
                token_id: Some(1),
                amount: Some(BigInt::from(10)),
                sender_lock_amount: None,
                started_at_ms: Some(1_000),
                originated: true,
                inbound_entity: None,
                outbound_entity: Some(format!("0x{}", "22".repeat(32))),
                inbound_settled: false,
                outbound_settled: false,
                secret: None,
                secret_ack_pending: false,
                secret_ack_started_at: None,
                secret_ack_deadline_at: None,
                revealed_on_chain: false,
                pending_fee: None,
                created_timestamp: 1_000,
            })
            .expect("pending route");
        let transition = crate::kernel::EntityTransitionResult::unchanged(state, paybook_changes);
        let mut accumulated = EntityTransitionAccumulator::default();
        let state = accumulated.merge(transition, None);

        assert!(
            state
                .paybook
                .entry(&hashlock)
                .expect("state read")
                .is_none()
        );
        assert!(
            accumulated
                .paybook_changes
                .entry(&state, &hashlock)
                .expect("overlay read")
                .is_some()
        );
    }

    #[test]
    fn committed_settlement_transition_requests_the_post_commit_account_view() {
        let peer = format!("0x{}", "22".repeat(32));
        let commit = OrderedAccountCommit {
            account_id: peer,
            domain: AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            committed_via_new_frame: true,
            frame_state_hash: format!("0x{}", "44".repeat(32)),
            frame_height: 2,
            frame_timestamp: 2,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx: AccountTx::SettleTransition {
                    data: CanonicalValue::Object(vec![]),
                },
                outputs: Vec::new(),
            }],
        };
        let requests = local_financial_view_requests(
            &EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 2),
            &[],
            &[commit],
            &DeterministicContext::hlt_default(),
        )
        .expect("view request");
        assert_eq!(requests.len(), 1);
    }

    #[test]
    fn committed_swap_cancel_requests_its_offer_for_cross_j_book_removal() {
        let peer = format!("0x{}", "22".repeat(32));
        let commit = OrderedAccountCommit {
            account_id: peer.clone(),
            domain: AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).unwrap(),
            )
            .unwrap(),
            committed_via_new_frame: true,
            frame_state_hash: format!("0x{}", "44".repeat(32)),
            frame_height: 2,
            frame_timestamp: 2,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx: AccountTx::SwapCancelRequest {
                    offer_id: "partial-cross-j".into(),
                },
                outputs: Vec::new(),
            }],
        };
        let requests = local_financial_view_requests(
            &EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 2),
            &[],
            &[commit],
            &DeterministicContext::hlt_default(),
        )
        .unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, account_id(&peer).unwrap());
        assert_eq!(requests[0].1.order_ids, ["partial-cross-j"]);
    }

    #[test]
    fn certified_bundled_ack_dispute_does_not_reenter_the_entity_hanko_manifest() {
        let account_id = AccountId::from_bytes([0xaa; 32]);
        let dispute = DisputeDraft {
            hanko: Some(vec![0x24]),
            hash: [0x22; 32],
            proof_body_hash: [0x23; 32],
            nonce: 4,
            proposer_is_left: true,
        };
        let proposed = ProposedRow {
            frame_height: 2,
            state_hash: [0x11; 32],
            signature: [0x41; 65],
            hanko: vec![0x42],
            dispute_signature: None,
            dispute_hanko: None,
            dispute: None,
            events: Vec::new(),
            outputs_by_tx: std::sync::Arc::new(Vec::new()),
            bundled_ack: Some(OutboundAck {
                height: 1,
                frame_hash: [0x51; 32],
                frame_hanko: vec![0x52],
                dispute: Some(dispute.clone()),
            }),
        };
        let outbound = EntityRoundResult {
            proposals: vec![ProposalRow {
                account_id,
                outbound_input: None,
                proposed: Some(proposed),
                failed_htlc_locks: Vec::new(),
                failed_direct_payments: Vec::new(),
                refused_lending_draws: Vec::new(),
                ended_openings: Vec::new(),
                dropped: Vec::new(),
            }],
            ..EntityRoundResult::default()
        };
        let (_, hashes, _) = collect_round_certification(
            &EntityRoundResult::default(),
            &outbound,
            Vec::new(),
            &mut BTreeMap::new(),
            &mut Vec::new(),
        )
        .expect("manifest");
        assert!(!hashes.iter().any(|entry| {
            entry.hash == encode_hex_prefixed(&dispute.hash)
                && entry.kind == HashType::Dispute
                && entry.context.ends_with(":ack-dispute")
        }));
    }

    #[test]
    fn ack_frame_preserves_committed_ack_when_bundled_frame_is_rejected() {
        let ack_ok = AccountInputVerdict::AckCommitted {
            height: 5,
            state_hash: [0x11; 32],
            events: Vec::new(),
            committed_frame: Box::new(xln_rscore_batch::CommittedFrameEvidence {
                frame: xln_rscore_engine::AccountFrame {
                    height: 5,
                    timestamp: 1,
                    j_height: 0,
                    txs: Vec::new(),
                    prev_frame_hash: encode_hex_prefixed(&[0; 32]),
                    account_state_root: [0; 32],
                },
                state_hash: [0x11; 32],
                domain: AccountDomain::new(
                    1,
                    DepositoryAddress::parse(&format!("0x{}", "00".repeat(20)))
                        .expect("depository"),
                )
                .expect("domain"),
                outputs_by_tx: Vec::new(),
                committed_via_new_frame: false,
            }),
        };
        let bundled_rejected = AccountInputVerdict::AckFrameApplied {
            ack: Box::new(ack_ok.clone()),
            frame: Box::new(AccountInputVerdict::FrameRejected {
                reason: "LOCAL_CREDIT".into(),
            }),
        };
        assert_eq!(rejected_inbound_verdict(&bundled_rejected), None);
        assert!(account_input_succeeded(&bundled_rejected));
        let bundled_fault = AccountInputVerdict::AckFrameApplied {
            ack: Box::new(ack_ok.clone()),
            frame: Box::new(AccountInputVerdict::Failed("BOOM".into())),
        };
        assert_eq!(rejected_inbound_verdict(&bundled_fault), None);
        assert_eq!(account_fault(&bundled_fault), Some("BOOM"));
        assert!(!account_input_succeeded(&bundled_fault));
        let bundled_dispute = AccountInputVerdict::AckFrameApplied {
            ack: Box::new(ack_ok),
            frame: Box::new(AccountInputVerdict::FrameDisputeRequired {
                reason: "BAD_NONCE".into(),
                signed_frame: xln_rscore_engine::SignedIncomingFrame {
                    frame: xln_rscore_engine::AccountFrame {
                        height: 6,
                        timestamp: 1,
                        j_height: 0,
                        txs: Vec::new(),
                        prev_frame_hash: encode_hex_prefixed(&[0x11; 32]),
                        account_state_root: [0; 32],
                    },
                    state_hash: [0x22; 32],
                    frame_hanko: Vec::new(),
                },
                evidence_secrets: Vec::new(),
            }),
        };
        assert!(!account_input_succeeded(&bundled_dispute));
        let ack_rejected = AccountInputVerdict::AckFrameApplied {
            ack: Box::new(AccountInputVerdict::AckRejected {
                reason: "BAD_ACK".into(),
            }),
            frame: Box::new(AccountInputVerdict::FrameRejected {
                reason: "LOCAL_CREDIT".into(),
            }),
        };
        assert_eq!(
            rejected_inbound_verdict(&ack_rejected),
            Some(("AckRejected", "BAD_ACK".into()))
        );
        assert!(!account_input_succeeded(&ack_rejected));

        let dispute_ok = AccountInputVerdict::DisputeApplied {
            events: Vec::new(),
            pending_frame_withdrawn: true,
            failed_direct_payments: Vec::new(),
            failed_htlc_locks: Vec::new(),
            ended_openings: Vec::new(),
        };
        assert!(is_preserved_bundled_ack(&dispute_ok));
        let bundled_dispute_rejected = AccountInputVerdict::AckFrameApplied {
            ack: Box::new(dispute_ok),
            frame: Box::new(AccountInputVerdict::FrameRejected {
                reason: "LOCAL_CREDIT".into(),
            }),
        };
        assert_eq!(rejected_inbound_verdict(&bundled_dispute_rejected), None);
        assert!(account_input_succeeded(&bundled_dispute_rejected));
    }

    #[test]
    fn committed_forwarded_direct_payment_and_htlc_lock_request_next_hop_views_and_paybook_locks() {
        let local = format!("0x{}", "11".repeat(32));
        let source = format!("0x{}", "22".repeat(32));
        let next_hop = format!("0x{}", "33".repeat(32));
        let hashlock = format!("0x{}", "aa".repeat(32));
        let domain = AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "44".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let mut state = EntityStateSlice::empty(local.clone(), 2);
        state.known_accounts.insert(next_hop.clone());
        let mut entry = pending_route(0xaa);
        entry.outbound_entity = Some(next_hop.clone());
        entry.token_id = Some(7);
        entry.outbound_settled = false;
        entry.secret = None;
        let mut paybook_changes = PaybookChanges::default();
        paybook_changes.put(entry).expect("paybook entry");
        paybook_changes
            .commit_sequential(&mut state)
            .expect("commit paybook entry");

        let direct_commit = OrderedAccountCommit {
            account_id: source.clone(),
            domain: domain.clone(),
            committed_via_new_frame: true,
            frame_state_hash: format!("0x{}", "55".repeat(32)),
            frame_height: 2,
            frame_timestamp: 2,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx: AccountTx::DirectPayment {
                    token_id: TokenId::new(1).expect("token 1"),
                    amount: BigInt::from(50),
                    forward_amount: Some(BigInt::from(50)),
                    // The sender strips itself from the entity route before committing.
                    route: vec![local.clone(), next_hop.clone()],
                    description: None,
                    from_entity_id: source.clone(),
                    to_entity_id: local.clone(),
                    delivery_mode: xln_rscore_engine::DeliveryMode::Trusted,
                    trusted_gateway_entity_id: Some(local.clone()),
                },
                outputs: Vec::new(),
            }],
        };
        let requests = local_financial_view_requests(
            &state,
            &[],
            &[direct_commit],
            &DeterministicContext::hlt_default(),
        )
        .expect("direct forward view request");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, account_id(&next_hop).unwrap());
        assert!(requests[0].1.token_ids.contains(&TokenId::new(1).unwrap()));
        assert!(requests[0].1.token_ids.contains(&TokenId::new(7).unwrap()));
        assert_eq!(requests[0].1.htlc_lock_ids, vec![hashlock.clone()]);

        let frame_hash = format!("0x{}", "77".repeat(32));
        let mut context = DeterministicContext::hlt_default();
        context.prepared_htlcs.insert(
            (frame_hash.clone(), hashlock.clone()),
            crate::PreparedHtlcEntry {
                binding: crate::HtlcPreparedBinding {
                    from_entity_id: source.clone(),
                    to_entity_id: local.clone(),
                    domain: domain.clone(),
                    account_frame_hash: frame_hash.clone(),
                    account_height: 3,
                    envelope_hash: format!("0x{}", "88".repeat(32)),
                    hashlock: hashlock.clone(),
                    token_id: 2,
                    amount: BigInt::from(100),
                    timelock: BigInt::from(50_000),
                    reveal_before_height: 100,
                },
                outcome: crate::HtlcPreparedOutcome::Forward {
                    next_hop_entity_id: next_hop.clone(),
                    forward_amount: BigInt::from(90),
                    inner_envelope: xln_rscore_engine::OpaqueHtlcCiphertext::from_packed(vec![
                        0x55;
                        48
                    ])
                    .expect("inner"),
                },
            },
        );
        let htlc_commit = OrderedAccountCommit {
            account_id: source,
            domain,
            committed_via_new_frame: true,
            frame_state_hash: frame_hash,
            frame_height: 3,
            frame_timestamp: 3,
            inbound_position: 0,
            transitions: vec![CommittedAccountTransition {
                tx: AccountTx::HtlcLock(xln_rscore_engine::HtlcLockTx {
                    lock_id: hashlock.clone(),
                    hashlock: xln_rscore_engine::HtlcHashlock::parse(&hashlock).expect("hashlock"),
                    timelock: BigInt::from(50_000),
                    reveal_before_height: 100,
                    amount: BigInt::from(100),
                    token_id: TokenId::new(2).expect("token 2"),
                    delivery_mode: None,
                    envelope: None,
                }),
                outputs: Vec::new(),
            }],
        };
        let requests = local_financial_view_requests(&state, &[], &[htlc_commit], &context)
            .expect("htlc forward view request");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, account_id(&next_hop).unwrap());
        assert!(requests[0].1.token_ids.contains(&TokenId::new(2).unwrap()));
        assert!(requests[0].1.token_ids.contains(&TokenId::new(7).unwrap()));
        assert_eq!(requests[0].1.htlc_lock_ids, vec![hashlock]);
    }

    #[test]
    fn refuse_credit_policy_before_same_peer_account_input_only() {
        let owner = AccountId::from_bytes([0x01; 32]);
        let peer = AccountId::from_bytes([0x02; 32]);
        let other = AccountId::from_bytes([0x03; 32]);
        let state = EntityStateSlice::empty(account_text(owner), 1);
        let policy_op = ResidentEntityOperation::Local(vec![crate::AdmittedLocalEntityTx {
            signer_id: "s1".into(),
            board_epoch: 1,
            tx: crate::LocalEntityTx::Financial(LocalEntityFinancialTx::SetAccountCreditPolicy {
                counterparty: account_text(peer),
                data: CanonicalValue::Object(Vec::new()),
            }),
        }]);
        let make_row = |from: AccountId| xln_rscore_batch::AccountInputRow {
            operation_index: 0,
            account_id: from,
            genesis_policy: None,
            certified_board_authority: xln_rscore_batch::AccountInputBoardAuthority::Unresolved,
            local_certified_board_authority:
                xln_rscore_batch::AccountInputBoardAuthority::Unresolved,
            input: xln_rscore_batch::AccountInput {
                envelope: xln_rscore_engine::AccountInputEnvelope {
                    from_entity_id: *from.as_bytes(),
                    to_entity_id: *owner.as_bytes(),
                    domain: AccountDomain::new(
                        1,
                        DepositoryAddress::parse(&format!("0x{}", "00".repeat(20)))
                            .expect("depository"),
                    )
                    .expect("domain"),
                    dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
                    watch_seed: None,
                },
                kind: xln_rscore_batch::AccountInputKind::Ack(xln_rscore_engine::IncomingAck {
                    height: 1,
                    frame_hash: [0x11; 32],
                    frame_hanko: None,
                    dispute: None,
                }),
            },
        };
        let req_with = |ops, rows| ResidentEntityRequest {
            entity_height: 2,
            outbound_timestamp: 10,
            outbound_j_height: 0,
            local_certified_board_authority:
                xln_rscore_batch::AccountInputBoardAuthority::Unresolved,
            inbound: EntityInboundRequest {
                owner_entity_id: *owner.as_bytes(),
                expected_accounts_root: [0; 32],
                clock: xln_rscore_engine::ReceiverClock {
                    entity_timestamp: 10,
                    finalized_j_height: 0,
                },
                owning_entity_is_hub: false,
                rows,
                post_accounts: false,
            },
            operations: ops,
            scheduled_wake: None,
            propose_accounts_now: Vec::new(),
            finalized_j_events: None,
            local_account_genesis_policy: None,
            entity_authority: None,
            runtime_seed: None,
            expected_proposer_signer_id: "s1".into(),
            checkpoint_due: false,
            post_accounts: false,
            cross_j_opening_sibling_views: Vec::new(),
        };
        let mixed = req_with(
            vec![
                policy_op.clone(),
                ResidentEntityOperation::AccountRange { start: 0, len: 1 },
            ],
            vec![make_row(peer)],
        );
        let err = refuse_counterparty_credit_policy_mix(&state, &mixed).unwrap_err();
        assert!(
            matches!(err, ResidentEntityError::OperationPlan(ref msg) if msg.starts_with("COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED:")),
            "{err:?}"
        );
        let valid_order = req_with(
            vec![
                ResidentEntityOperation::AccountRange { start: 0, len: 1 },
                policy_op.clone(),
            ],
            vec![make_row(peer)],
        );
        assert!(refuse_counterparty_credit_policy_mix(&state, &valid_order).is_ok());
        let distinct_peer = req_with(
            vec![
                policy_op,
                ResidentEntityOperation::AccountRange { start: 0, len: 1 },
            ],
            vec![make_row(other)],
        );
        assert!(refuse_counterparty_credit_policy_mix(&state, &distinct_peer).is_ok());
    }

    #[test]
    fn inbound_dispute_failed_htlc_terminates_paybook_and_queues_upstream_resolve() {
        let owner = AccountId::from_bytes([0x01; 32]);
        let upstream = AccountId::from_bytes([0x02; 32]);
        let downstream = AccountId::from_bytes([0x03; 32]);
        let hashlock_bytes = [0xab; 32];
        let hashlock = encode_hex_prefixed(&hashlock_bytes);
        let mut state = EntityStateSlice::empty(account_text(owner), 1);
        let mut paybook = PaybookChanges::default();
        paybook
            .put(crate::PaybookEntry {
                hashlock: hashlock.clone(),
                description: None,
                token_id: Some(1),
                amount: Some(BigInt::from(100)),
                sender_lock_amount: Some(BigInt::from(100)),
                started_at_ms: None,
                originated: false,
                inbound_entity: Some(account_text(upstream)),
                outbound_entity: Some(account_text(downstream)),
                inbound_settled: false,
                outbound_settled: false,
                secret: None,
                secret_ack_pending: false,
                secret_ack_started_at: None,
                secret_ack_deadline_at: None,
                revealed_on_chain: false,
                pending_fee: None,
                created_timestamp: 1,
            })
            .expect("put");
        paybook.commit_sequential(&mut state).expect("commit");
        let mut paybook = PaybookChanges::default();
        let failed = vec![xln_rscore_batch::FailedHtlcLockRow {
            hashlock: hashlock_bytes,
            lock_id: hashlock.clone(),
            reason: "ACCOUNT_CREDIT_POLICY_EXCEEDED".into(),
            upstream_resolution: None,
        }];
        let mut outputs = Vec::new();
        let mut followups = Vec::new();
        collect_failed_intents(
            &mut state,
            Some(&mut paybook),
            downstream,
            &[],
            &failed,
            &mut outputs,
            &mut followups,
        )
        .expect("collect");
        assert!(paybook.entry(&state, &hashlock).expect("entry").is_none());
        assert_eq!(followups.len(), 1);
        assert_eq!(followups[0].upstream_account_id, upstream);
        assert!(matches!(
            &followups[0].tx,
            AccountTx::HtlcResolve(resolve)
                if resolve.lock_id == hashlock
                    && matches!(resolve.outcome, HtlcResolveOutcome::Error { .. })
        ));
    }
}
