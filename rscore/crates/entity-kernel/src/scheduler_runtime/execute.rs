use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use thiserror::Error;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::scheduler::{
    CrontabState, CrontabTaskMethod, ScheduledHook, ScheduledHookKind, cancel_hook, schedule_hook,
};
use crate::{CanonicalEntityTx, EntityTxKind, JBatch, JBatchState};

pub const MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS: usize = 1_000;
/// A job id is a fixed prefix before a protocol id, and a protocol id may take 256 characters.
const MAX_SCHEDULED_WAKE_JOB_ID_LENGTH: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ScheduledWakeJobKind {
    Hook,
    Task,
}

impl ScheduledWakeJobKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Hook => "hook",
            Self::Task => "task",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledWakeJob {
    pub kind: ScheduledWakeJobKind,
    pub id: String,
    pub due_at: u64,
}

impl Ord for ScheduledWakeJob {
    fn cmp(&self, other: &Self) -> Ordering {
        self.due_at
            .cmp(&other.due_at)
            .then_with(|| self.kind.as_str().cmp(other.kind.as_str()))
            .then_with(|| self.id.cmp(&other.id))
    }
}

impl PartialOrd for ScheduledWakeJob {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledWake {
    pub version: u8,
    pub proposer_signer_id: String,
    pub due_at: u64,
    /// A bounded diagnostic prefix. Execution never trusts this list.
    pub jobs: Vec<ScheduledWakeJob>,
}

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CROSS_J_SOURCE_CLAIM: &str = "auto-prepare-dispute-before-cross-j-deadline";
const SECRET_ACK_TIMEOUT: &str = "auto-prepare-dispute-after-secret-ack-timeout";
const BOARD_REFRESH_EXPIRED: &str = "counterparty-board-hanko-refresh-deadline-expired";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SchedulerCommand {
    /// Accounts in the order their deadlines fired, each with its reason.
    PrepareDisputes {
        accounts: Vec<(String, &'static str)>,
    },
    DeferSecretAck {
        hashlock: String,
    },
    ProcessHtlcTimeouts {
        expired_locks: Vec<(String, String)>,
    },
    /// Loans whose committed term passed unpaid, in derived-deadline order.
    SettleOverdueLending {
        loans: Vec<crate::OverdueLendingLoan>,
    },
    AutoFinalizeDispute {
        counterparty_entity_id: String,
    },
    BroadcastQueuedDisputeFinalization,
    CrossJOrderbookSweep {
        order_id: String,
    },
    HubRebalance,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SchedulerExecution {
    pub crontab: CrontabState,
    pub commands: Vec<SchedulerCommand>,
    /// Entity-owned Account envelope mutations produced by scheduled hooks.
    /// They are applied by the same Account stage as ordinary Entity inputs.
    pub account_envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
}

pub struct CrontabExecutionContext<'a> {
    pub owner_entity_id: [u8; 32],
    pub expected_proposer_signer_id: &'a str,
    pub now: u64,
    /// Committed HTLC locks whose timelock has passed, in (timelock, lockId)
    /// order; derived from Account state by the caller, never from hooks.
    pub expired_htlc_locks: &'a [(String, String)],
    /// Overdue loans derived from committed lending state by the caller, in
    /// `(due_at, loan id)` order; never from hooks.
    pub overdue_lending_loans: &'a [crate::OverdueLendingLoan],
    /// Verified active locks with their exact derived trigger, hashlock and peer.
    pub secret_acks_requiring_dispute: &'a [(u64, String, String)],
    /// Due active source pulls as (trigger time, pull ID, counterparty).
    pub source_claims: &'a [(u64, String, String)],
    pub dispute_views: &'a BTreeMap<String, xln_rscore_batch::ResidentAccountDisputeView>,
    /// Disputes that this Entity, as the non-starter, closes before their timeout.
    pub finalize_before_timeout: &'a BTreeSet<String>,
    pub j_batch_state: Option<&'a JBatchState>,
    pub dispute_auto_finalize: bool,
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum SchedulerError {
    #[error("SCHEDULED_WAKE_PROPOSER_MISMATCH")]
    ProposerMismatch,
    #[error("SCHEDULED_WAKE_INVALID_PAYLOAD:{detail}")]
    InvalidWake { detail: String },
    #[error("CRONTAB_TIMESTAMP_OVERFLOW:{method}")]
    TimestampOverflow { method: &'static str },
    #[error("CRONTAB_TASK_UNSUPPORTED:{method}")]
    UnsupportedTask { method: String },
    #[error("CRONTAB_HOOK_UNSUPPORTED:{kind}:{id}")]
    UnsupportedHook { kind: &'static str, id: String },
    #[error("CRONTAB_HOOK_KEY_MISMATCH:key={key}:id={id}")]
    HookKeyMismatch { key: String, id: String },
    #[error("CRONTAB_HOOK_COMMITMENT:{detail}")]
    HookCommitment { detail: String },
}

fn task_due_at(last_run: u64, interval_ms: u64) -> Result<u64, SchedulerError> {
    last_run
        .checked_add(interval_ms)
        .ok_or(SchedulerError::TimestampOverflow {
            method: "hubRebalance",
        })
}

fn canonical_number(field: &'static str, value: u64) -> Result<CanonicalValue, SchedulerError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| SchedulerError::InvalidWake {
            detail: field.to_string(),
        })
}

/// Exact consensus transaction synthesized by Runtime for Entity
/// certification. This is data-only; executing it still requires
/// `execute_crontab` against the pre-command Entity state.
pub fn scheduled_wake_entity_tx(wake: &ScheduledWake) -> Result<CanonicalEntityTx, SchedulerError> {
    let jobs = wake
        .jobs
        .iter()
        .map(|job| {
            Ok(CanonicalValue::Object(vec![
                (
                    "kind".to_string(),
                    CanonicalValue::String(job.kind.as_str().to_string()),
                ),
                ("id".to_string(), CanonicalValue::String(job.id.clone())),
                (
                    "dueAt".to_string(),
                    canonical_number("job.dueAt", job.due_at)?,
                ),
            ]))
        })
        .collect::<Result<Vec<_>, SchedulerError>>()?;
    let data = CanonicalValue::Object(vec![
        (
            "version".to_string(),
            canonical_number("version", u64::from(wake.version))?,
        ),
        (
            "proposerSignerId".to_string(),
            CanonicalValue::String(wake.proposer_signer_id.clone()),
        ),
        ("dueAt".to_string(), canonical_number("dueAt", wake.due_at)?),
        ("jobs".to_string(), CanonicalValue::Array(jobs)),
    ]);
    CanonicalEntityTx::from_frame_projection(EntityTxKind::ScheduledWake, data).map_err(|_| {
        SchedulerError::InvalidWake {
            detail: "ENTITY_TX_PROJECTION".to_string(),
        }
    })
}

/// Canonical Runtime-side due-set calculation. The full set is sorted by
/// `(dueAt, kind, id)` exactly like TypeScript; callers may put only the first
/// 1,000 rows in a signed diagnostic wake. The Hub's periodic task has no work
/// before `rebalance_from`, and none at all without it.
pub fn collect_due_scheduled_wake_jobs(
    state: &CrontabState,
    now: u64,
    rebalance_from: Option<u64>,
) -> Result<Vec<ScheduledWakeJob>, SchedulerError> {
    let mut jobs = state
        .hooks
        .due(now)
        .map(|hook| ScheduledWakeJob {
            kind: ScheduledWakeJobKind::Hook,
            id: hook.id.clone(),
            due_at: hook.trigger_at,
        })
        .collect::<Vec<_>>();

    for task in state.tasks.values() {
        let Some(rebalance_from) = rebalance_from.filter(|_| task.enabled) else {
            continue;
        };
        match task.method {
            CrontabTaskMethod::HubRebalance => {
                let due_at = task_due_at(task.last_run, task.interval_ms)?.max(rebalance_from);
                if due_at <= now {
                    jobs.push(ScheduledWakeJob {
                        kind: ScheduledWakeJobKind::Task,
                        id: task.method.as_str().to_string(),
                        due_at,
                    });
                }
            }
        }
    }
    jobs.sort();
    Ok(jobs)
}

pub(crate) fn validate_scheduled_wake(
    wake: &ScheduledWake,
    expected_proposer_signer_id: &str,
    now: u64,
) -> Result<(), SchedulerError> {
    if !wake
        .proposer_signer_id
        .eq_ignore_ascii_case(expected_proposer_signer_id)
    {
        return Err(SchedulerError::ProposerMismatch);
    }
    if wake.version != 1
        || wake.jobs.is_empty()
        || wake.jobs.len() > MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS
        || wake.due_at > now
    {
        return Err(SchedulerError::InvalidWake {
            detail: "HEADER".to_string(),
        });
    }
    let mut canonical = wake.jobs.clone();
    canonical.sort();
    if canonical != wake.jobs || canonical[0].due_at != wake.due_at {
        return Err(SchedulerError::InvalidWake {
            detail: "ORDER".to_string(),
        });
    }
    let mut unique = BTreeSet::new();
    for job in &wake.jobs {
        if job.id.is_empty()
            || job.id.len() > MAX_SCHEDULED_WAKE_JOB_ID_LENGTH
            || job.due_at > now
            || !unique.insert((job.kind, job.id.as_str(), job.due_at))
        {
            return Err(SchedulerError::InvalidWake {
                detail: "JOB".to_string(),
            });
        }
    }
    Ok(())
}

fn unsupported_hook(hook: &ScheduledHook, kind: &'static str) -> SchedulerError {
    SchedulerError::UnsupportedHook {
        kind,
        id: hook.id.clone(),
    }
}

fn replace_object_bool(
    value: &CanonicalValue,
    field: &'static str,
    next: bool,
) -> Result<CanonicalValue, SchedulerError> {
    let CanonicalValue::Object(fields) = value else {
        return Err(SchedulerError::InvalidWake {
            detail: format!("ACTIVE_DISPUTE_{field}"),
        });
    };
    let mut fields = fields.clone();
    if let Some((_, value)) = fields.iter_mut().find(|(name, _)| name == field) {
        *value = CanonicalValue::Bool(next);
    } else {
        fields.push((field.to_string(), CanonicalValue::Bool(next)));
    }
    Ok(CanonicalValue::Object(fields))
}

pub(crate) fn dispute_finalize_queued_mutation(
    account_id: &str,
    view: &xln_rscore_batch::ResidentAccountDisputeView,
    active_dispute: &CanonicalValue,
    finalize_queued: bool,
) -> Result<(String, crate::AccountEnvelopeMutation), SchedulerError> {
    Ok((
        account_id.to_string(),
        crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: view.status.clone(),
            // TypeScript's replaceDisputeLifecycle omits disputePrepare here,
            // which canonically deletes it rather than preserving stale setup.
            dispute_prepare: None,
            active_dispute: Some(replace_object_bool(
                active_dispute,
                "finalizeQueued",
                finalize_queued,
            )?),
        },
    ))
}

fn dispute_finalizations<'a>(
    batch: &'a JBatch,
    counterparty: &str,
) -> impl Iterator<Item = &'a crate::j_batch::FinalDisputeProof> {
    let counterparty =
        xln_rscore_protocol::hex_util::decode_hex_array_ascii::<32>(&counterparty.to_lowercase());
    batch
        .dispute_finalizations
        .iter()
        .filter(move |row| Some(row.counterentity) == counterparty)
}

/// When the chain accepts the earliest finalization that waits for this Account.
fn queued_finalization_time(state: &JBatchState, counterparty: &str) -> Option<u64> {
    dispute_finalizations(&state.batch, counterparty)
        .map(|row| row.submit_not_before_timestamp.unwrap_or(0))
        .min()
}

/// Fire this one-shot hook again after `delay` ms.
fn rearm(
    crontab: &mut CrontabState,
    hook: &ScheduledHook,
    now: u64,
    delay: u64,
) -> Result<(), SchedulerError> {
    schedule_hook(
        crontab,
        ScheduledHook {
            trigger_at: now.saturating_add(delay).min(MAX_SAFE_INTEGER),
            ..hook.clone()
        },
    )
    .map_err(|error| SchedulerError::HookCommitment {
        detail: error.to_string(),
    })
}

/// Disputes that this wake prepares: one per Account, in the order of their first
/// deadline and with the reason of their last one.
#[derive(Default)]
struct PlannedDisputes(Vec<(String, &'static str)>);

impl PlannedDisputes {
    fn contains(&self, account: &str) -> bool {
        self.0.iter().any(|(known, _)| known == account)
    }

    fn set(&mut self, account: &str, reason: &'static str) {
        match self.0.iter_mut().find(|(known, _)| known == account) {
            Some(row) => row.1 = reason,
            None => self.0.push((account.to_string(), reason)),
        }
    }
}

/// Execute one signed scheduled wake atomically.
///
/// A clone is mutated and returned only on success. An unsupported due hook
/// cannot be removed from live state before its error reaches the Runtime.
pub fn execute_crontab(
    state: &CrontabState,
    wake: &ScheduledWake,
    context: CrontabExecutionContext<'_>,
) -> Result<SchedulerExecution, SchedulerError> {
    let CrontabExecutionContext {
        owner_entity_id,
        expected_proposer_signer_id,
        now,
        expired_htlc_locks,
        overdue_lending_loans,
        secret_acks_requiring_dispute,
        source_claims,
        dispute_views,
        finalize_before_timeout,
        j_batch_state,
        dispute_auto_finalize,
    } = context;
    validate_scheduled_wake(wake, expected_proposer_signer_id, now)?;
    let mut next = state.clone();
    let due_hooks = next.hooks.due(now).cloned().collect::<Vec<_>>();

    for hook in &due_hooks {
        cancel_hook(&mut next, &hook.id).map_err(|error| SchedulerError::HookCommitment {
            detail: error.to_string(),
        })?;
    }

    let expired_locks = expired_htlc_locks.to_vec();
    let mut dispute_finalize_planned = false;
    let mut dispute_broadcast_planned = false;
    let mut commands = Vec::new();
    let mut prepares = PlannedDisputes::default();
    let starts = j_batch_state.map_or(0, |value| value.batch.dispute_starts.len());
    // disputeStart halts when the draft already holds the limit, and every
    // prepare planned here may start in this frame.
    let starts_full = |prepares: &PlannedDisputes, account: &str| {
        !prepares.contains(account)
            && starts + prepares.0.len() >= crate::j_batch::MAX_DISPUTE_STARTS
    };
    enum DueDeadline<'a> {
        SourceClaim(&'a str),
        SecretAck(&'a String, &'a String),
        Hook(&'a ScheduledHook),
    }
    // Drain every deadline in TS (triggerAt, id) order. The order determines
    // both the admitted disputes and the reason for a repeated counterparty.
    let mut due = due_hooks
        .iter()
        .map(|hook| (hook.trigger_at, hook.id.clone(), DueDeadline::Hook(hook)))
        .chain(source_claims.iter().map(|(trigger_at, pull_id, account)| {
            (
                *trigger_at,
                format!("cross-j-source-claim:{pull_id}"),
                DueDeadline::SourceClaim(account),
            )
        }))
        .chain(
            secret_acks_requiring_dispute
                .iter()
                .map(|(trigger_at, hashlock, peer)| {
                    (
                        *trigger_at,
                        format!("htlc-secret-ack:{hashlock}"),
                        DueDeadline::SecretAck(hashlock, peer),
                    )
                }),
        )
        .collect::<Vec<_>>();
    due.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    let mut account_envelope_mutations = Vec::new();
    for (_, _, deadline) in due {
        let hook = match deadline {
            DueDeadline::SourceClaim(account) => {
                // Still-open pulls regenerate this deadline at the next wake.
                if !starts_full(&prepares, account) {
                    prepares.set(account, CROSS_J_SOURCE_CLAIM);
                }
                continue;
            }
            DueDeadline::SecretAck(hashlock, counterparty) => {
                if starts_full(&prepares, counterparty) {
                    commands.push(SchedulerCommand::DeferSecretAck {
                        hashlock: hashlock.clone(),
                    });
                } else {
                    prepares.set(counterparty, SECRET_ACK_TIMEOUT);
                }
                continue;
            }
            DueDeadline::Hook(hook) => hook,
        };
        match &hook.kind {
            ScheduledHookKind::HubRebalanceKick { .. } => {
                let task = next.tasks.get_mut(&CrontabTaskMethod::HubRebalance).ok_or(
                    SchedulerError::UnsupportedTask {
                        method: "hubRebalance".to_string(),
                    },
                )?;
                task.last_run = 0;
            }
            // TypeScript intentionally treats these two legacy hooks as no-op.
            ScheduledHookKind::SettlementWindow | ScheduledHookKind::Watchdog => {}
            ScheduledHookKind::DisputeDeadline { account_id } => {
                let Some(view) = dispute_views.get(account_id) else {
                    continue;
                };
                if view.status == "dispute_preparing" {
                    prepares.set(account_id, SECRET_ACK_TIMEOUT);
                    continue;
                }
                let Some(active) = view.active_dispute.as_ref() else {
                    continue;
                };
                if !dispute_auto_finalize {
                    continue;
                }
                let timeout = active.u64_field("disputeTimeout").unwrap_or(0);
                if active.bool_field("observedOnChain") != Some(true) || timeout == 0 {
                    rearm(&mut next, hook, now, 5_000)?;
                    continue;
                }
                // One wake at T: a secret learnt meanwhile has its own deadline.
                if now / 1_000 < timeout && !finalize_before_timeout.contains(account_id) {
                    rearm(&mut next, hook, now, timeout.saturating_mul(1_000) - now)?;
                    continue;
                }
                if let Some(sent) = j_batch_state.and_then(|state| state.sent_batch.as_ref()) {
                    let sent_has_finalize = dispute_finalizations(&sent.batch, account_id)
                        .next()
                        .is_some();
                    account_envelope_mutations.push(dispute_finalize_queued_mutation(
                        account_id,
                        view,
                        active,
                        sent_has_finalize || active.bool_field("finalizeQueued") == Some(true),
                    )?);
                    if !dispute_broadcast_planned
                        && crate::j_batch::has_refused_sent_batch_ops(
                            owner_entity_id,
                            now / 1_000,
                            j_batch_state,
                            dispute_views,
                        )
                    {
                        dispute_broadcast_planned = true;
                        commands.push(SchedulerCommand::BroadcastQueuedDisputeFinalization);
                    }
                    rearm(&mut next, hook, now, 1_000)?;
                    continue;
                }
                let ready_at =
                    j_batch_state.and_then(|state| queued_finalization_time(state, account_id));
                if let Some(ready_at) = ready_at.filter(|ready_at| *ready_at > now / 1_000) {
                    let delay = ready_at.saturating_mul(1_000).saturating_sub(now);
                    rearm(&mut next, hook, now, delay.max(1))?;
                    continue;
                }
                if ready_at.is_some() {
                    account_envelope_mutations.push(dispute_finalize_queued_mutation(
                        account_id, view, active, true,
                    )?);
                    if !dispute_broadcast_planned {
                        dispute_broadcast_planned = true;
                        commands.push(SchedulerCommand::BroadcastQueuedDisputeFinalization);
                    }
                } else {
                    if active.bool_field("finalizeQueued") == Some(true) {
                        account_envelope_mutations.push(dispute_finalize_queued_mutation(
                            account_id, view, active, false,
                        )?);
                    }
                    if dispute_finalize_planned {
                        // The chain takes one defensive finalization per batch.
                        rearm(&mut next, hook, now, 1)?;
                    } else {
                        dispute_finalize_planned = true;
                        commands.push(SchedulerCommand::AutoFinalizeDispute {
                            counterparty_entity_id: account_id.clone(),
                        });
                    }
                }
            }
            ScheduledHookKind::CrossJOrderbookSweep { order_id } => {
                commands.push(SchedulerCommand::CrossJOrderbookSweep {
                    order_id: order_id.clone(),
                });
            }
            ScheduledHookKind::BoardHankoRefresh { .. } => {
                return Err(unsupported_hook(hook, "board_hanko_refresh"));
            }
            // The peer rotated its board and its old signatures expire: without
            // fresh ones this Account must settle while they still hold.
            ScheduledHookKind::CounterpartyBoardHankoRefreshDeadline {
                account_id,
                board_epoch,
            } => {
                let Some(view) = dispute_views.get(account_id) else {
                    continue;
                };
                if view.current_height == 0
                    || view.counterparty_refresh_epoch >= *board_epoch
                    || view.active_dispute.is_some()
                    || view.dispute_prepare.is_some()
                {
                    continue;
                }
                if starts_full(&prepares, account_id) {
                    rearm(&mut next, hook, now, 1)?;
                } else {
                    prepares.set(account_id, BOARD_REFRESH_EXPIRED);
                }
            }
        }
    }

    // Resident admission executes these collective actions in this order in
    // the certified Entity frame, before wake-owned lending admissions.
    if !expired_locks.is_empty() {
        commands.push(SchedulerCommand::ProcessHtlcTimeouts { expired_locks });
    }
    if !prepares.0.is_empty() {
        commands.push(SchedulerCommand::PrepareDisputes {
            accounts: prepares.0,
        });
    }
    if !overdue_lending_loans.is_empty() {
        commands.push(SchedulerCommand::SettleOverdueLending {
            loans: overdue_lending_loans.to_vec(),
        });
    }

    // Periodic tasks execute after hooks, so a due kick above is visible in
    // this same pass. Updating last_run after the handler matches TypeScript.
    for task in next.tasks.values_mut() {
        // Pending-work membership only decides whether Runtime synthesizes a
        // wake. Once a signed due wake is accepted, TS executes the task and
        // advances `lastRun` even if Stage 1 consumed the last Account item.
        if !task.enabled {
            continue;
        }
        match task.method {
            CrontabTaskMethod::HubRebalance => {
                if task_due_at(task.last_run, task.interval_ms)? <= now {
                    commands.push(SchedulerCommand::HubRebalance);
                    task.last_run = now;
                }
            }
        }
    }
    Ok(SchedulerExecution {
        crontab: next,
        commands,
        account_envelope_mutations,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use xln_rscore_protocol::encode_canonical_consensus_bytes;

    use super::*;
    use crate::scheduler::{CrontabTaskParam, CrontabTaskState};

    fn secret_ack_accounts(peers: &[&str]) -> Vec<(String, &'static str)> {
        peers
            .iter()
            .map(|peer| (peer.to_string(), SECRET_ACK_TIMEOUT))
            .collect()
    }

    fn state() -> CrontabState {
        CrontabState {
            tasks: BTreeMap::from([(
                CrontabTaskMethod::HubRebalance,
                CrontabTaskState {
                    method: CrontabTaskMethod::HubRebalance,
                    interval_ms: 1_000,
                    last_run: 100,
                    enabled: true,
                    params: BTreeMap::<String, CrontabTaskParam>::new(),
                },
            )]),
            hooks: crate::ScheduledHookMap::empty(),
        }
    }

    fn add_hook(state: &mut CrontabState, hook: ScheduledHook) {
        crate::schedule_hook(state, hook).expect("schedule test hook");
    }

    fn wake(jobs: Vec<ScheduledWakeJob>) -> ScheduledWake {
        ScheduledWake {
            version: 1,
            proposer_signer_id: "hub".to_string(),
            due_at: jobs[0].due_at,
            jobs,
        }
    }

    fn dispute_view(
        observed_on_chain: bool,
        dispute_timeout: u64,
    ) -> xln_rscore_batch::ResidentAccountDisputeView {
        xln_rscore_batch::ResidentAccountDisputeView {
            status: "disputed".into(),
            active_dispute: Some(CanonicalValue::Object(vec![
                (
                    "observedOnChain".into(),
                    CanonicalValue::Bool(observed_on_chain),
                ),
                (
                    "disputeTimeout".into(),
                    CanonicalValue::Number(
                        CanonicalNumber::try_from_u64(dispute_timeout).expect("timeout"),
                    ),
                ),
            ])),
            proof_body: Ok(xln_rscore_engine::DisputeProofBody {
                watch_seed: [0; 32],
                left_response_seconds: 0,
                right_response_seconds: 0,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: Vec::new(),
            }),
            ..crate::local_financial::test_fixtures::dispute_view()
        }
    }

    fn dispute_view_with_finalize_queued(
        finalize_queued: bool,
    ) -> xln_rscore_batch::ResidentAccountDisputeView {
        let mut view = dispute_view(true, 9);
        let Some(CanonicalValue::Object(fields)) = view.active_dispute.as_mut() else {
            panic!("active dispute fixture");
        };
        fields.push((
            "finalizeQueued".into(),
            CanonicalValue::Bool(finalize_queued),
        ));
        view
    }

    fn final_dispute(counterentity: [u8; 32]) -> crate::j_batch::FinalDisputeProof {
        crate::j_batch::FinalDisputeProof {
            counterentity,
            initial_nonce: ethabi::ethereum_types::U256::zero(),
            final_nonce: ethabi::ethereum_types::U256::from(1),
            proposer_is_left: true,
            initial_proofbody_hash: [0x44; 32],
            final_proofbody: crate::j_batch::ProofBody {
                watch_seed: [0x55; 32],
                left_response_seconds: 1,
                right_response_seconds: 1,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: Vec::new(),
            },
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: vec![0x66; 65],
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        }
    }

    #[test]
    fn source_claims_share_order_and_capacity_with_secret_acks() {
        let run = |claims: &[(u64, String, String)], pending: &[(u64, String, String)]| {
            execute_crontab(
                &state(),
                &wake(vec![ScheduledWakeJob {
                    kind: ScheduledWakeJobKind::Hook,
                    id: "cross-j-source-claim:a".into(),
                    due_at: 1_000,
                }]),
                CrontabExecutionContext {
                    owner_entity_id: [0u8; 32],
                    expected_proposer_signer_id: "HUB",
                    now: 1_000,
                    expired_htlc_locks: &[],
                    overdue_lending_loans: &[],
                    secret_acks_requiring_dispute: pending,
                    source_claims: claims,
                    dispute_views: &BTreeMap::new(),
                    finalize_before_timeout: &BTreeSet::new(),
                    j_batch_state: None,
                    dispute_auto_finalize: true,
                },
            )
            .unwrap()
            .commands
        };
        let claims = [
            (1_000, "b".into(), "peer-b".into()),
            (1_000, "a".into(), "peer-a".into()),
        ];
        let acks = [(1_000, "lock".into(), "peer-a".into())];
        assert_eq!(
            run(&claims, &acks),
            [SchedulerCommand::PrepareDisputes {
                accounts: vec![
                    ("peer-a".into(), SECRET_ACK_TIMEOUT),
                    ("peer-b".into(), CROSS_J_SOURCE_CLAIM)
                ],
            }]
        );
        let full = (0..crate::j_batch::MAX_DISPUTE_STARTS)
            .map(|idx| (999, format!("lock-{idx:02}"), format!("peer-{idx}")))
            .collect::<Vec<_>>();
        assert_eq!(
            run(&claims, &full),
            [SchedulerCommand::PrepareDisputes {
                accounts: full
                    .iter()
                    .map(|(_, _, peer)| (peer.clone(), SECRET_ACK_TIMEOUT))
                    .collect(),
            }]
        );
        assert_eq!(
            run(&claims, &[]),
            [SchedulerCommand::PrepareDisputes {
                accounts: vec![
                    ("peer-a".into(), CROSS_J_SOURCE_CLAIM),
                    ("peer-b".into(), CROSS_J_SOURCE_CLAIM)
                ],
            }]
        );
    }

    #[test]
    fn secret_ack_timeout_does_not_halt_the_runtime() {
        let crontab = state();
        let pending = vec![(1_000, "hashlock".to_string(), "upstream".to_string())];
        let result = execute_crontab(
            &crontab,
            &wake(vec![ScheduledWakeJob {
                kind: ScheduledWakeJobKind::Hook,
                id: "htlc-secret-ack:hashlock".into(),
                due_at: 1_000,
            }]),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "HUB",
                now: 1_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &pending,
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        );
        assert!(
            result.is_ok(),
            "withheld ACK must queue recovery, not halt: {result:?}"
        );
        assert_eq!(
            result.expect("recovery").commands,
            vec![SchedulerCommand::PrepareDisputes {
                accounts: secret_ack_accounts(&["upstream"]),
            }]
        );
    }

    #[test]
    fn secret_ack_disputes_preserve_deadline_order_and_defer_overflow() {
        let pending = (0..9)
            .map(|index| (1_000, format!("lock-{index}"), format!("upstream-{index}")))
            .collect::<Vec<_>>();
        let result = execute_crontab(
            &state(),
            &wake(vec![ScheduledWakeJob {
                kind: ScheduledWakeJobKind::Hook,
                id: "htlc-secret-ack:lock-0".into(),
                due_at: 1_000,
            }]),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "HUB",
                now: 1_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &pending,
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("bounded recovery");
        assert_eq!(
            result.commands,
            vec![
                SchedulerCommand::DeferSecretAck {
                    hashlock: "lock-8".into()
                },
                SchedulerCommand::PrepareDisputes {
                    accounts: pending[..8]
                        .iter()
                        .map(|(_, _, peer)| (peer.clone(), SECRET_ACK_TIMEOUT))
                        .collect(),
                },
            ]
        );
    }

    fn draft_with_starts(queued_starts: usize) -> JBatchState {
        let mut batch = JBatchState::default();
        for index in 0..queued_starts {
            let proof = final_dispute([index as u8; 32]);
            batch
                .batch
                .dispute_starts
                .push(crate::j_batch::InitialDisputeProof {
                    counterentity: proof.counterentity,
                    nonce: proof.final_nonce,
                    proposer_is_left: true,
                    proofbody_hash: proof.initial_proofbody_hash,
                    watch_seed: proof.final_proofbody.watch_seed,
                    initial_proofbody: proof.final_proofbody,
                    sig: proof.sig,
                    starter_initial_arguments: Vec::new(),
                    starter_counter_arguments: Vec::new(),
                    starter_counter_proof_commitment: [0; 32],
                });
        }
        batch
    }

    fn mixed_dispute_deadlines(
        queued_starts: usize,
        hook_at: u64,
        ack_at: u64,
    ) -> SchedulerExecution {
        let mut crontab = state();
        add_hook(
            &mut crontab,
            ScheduledHook {
                id: "dispute-deadline:pull-peer".into(),
                trigger_at: hook_at,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: "pull-peer".into(),
                },
            },
        );
        let mut preparing = dispute_view(false, 0);
        preparing.status = "dispute_preparing".into();
        preparing.active_dispute = None;
        let views = BTreeMap::from([("pull-peer".into(), preparing)]);
        let pending = vec![(ack_at, "hashlock".to_string(), "ack-peer".to_string())];
        let batch = draft_with_starts(queued_starts);
        execute_crontab(
            &crontab,
            &wake(vec![ScheduledWakeJob {
                kind: ScheduledWakeJobKind::Hook,
                id: "dispute-deadline:pull-peer".into(),
                due_at: 1_000,
            }]),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "HUB",
                now: 1_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &pending,
                source_claims: &[],
                dispute_views: &views,
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: Some(&batch),
                dispute_auto_finalize: true,
            },
        )
        .expect("mixed deadline wake")
    }

    #[test]
    fn mixed_dispute_deadlines_use_trigger_at_then_id() {
        // Mirrors the TS one-wake counterexample; the hook id sorts first.
        assert_eq!(
            mixed_dispute_deadlines(0, 1_000, 1_000).commands,
            vec![SchedulerCommand::PrepareDisputes {
                accounts: secret_ack_accounts(&["pull-peer", "ack-peer"]),
            },]
        );
    }

    #[test]
    fn mixed_dispute_deadlines_use_time_before_id() {
        for (hook_at, ack_at, peers) in [
            (1_000, 999, ["ack-peer", "pull-peer"]),
            (999, 1_000, ["pull-peer", "ack-peer"]),
        ] {
            assert_eq!(
                mixed_dispute_deadlines(0, hook_at, ack_at).commands,
                vec![SchedulerCommand::PrepareDisputes {
                    accounts: secret_ack_accounts(&peers)
                }]
            );
        }
    }

    #[test]
    fn mixed_dispute_deadlines_count_hook_prepare_before_secret_ack() {
        assert_eq!(
            mixed_dispute_deadlines(7, 1_000, 1_000).commands,
            vec![
                SchedulerCommand::DeferSecretAck {
                    hashlock: "hashlock".into()
                },
                SchedulerCommand::PrepareDisputes {
                    accounts: secret_ack_accounts(&["pull-peer"]),
                },
            ]
        );
    }

    #[test]
    fn derived_htlc_timeouts_drain_in_caller_order_not_only_diagnostic_prefix() {
        let state = state();
        let expired = [
            ("account-a".to_string(), "a".to_string()),
            ("account-b".to_string(), "b".to_string()),
        ];
        let result = execute_crontab(
            &state,
            &wake(vec![ScheduledWakeJob {
                kind: ScheduledWakeJobKind::Hook,
                id: "htlc-timeout:a".to_string(),
                due_at: 800,
            }]),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "HUB",
                now: 1_000,
                expired_htlc_locks: &expired,
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("execution");
        assert!(result.crontab.hooks.is_empty());
        assert_eq!(
            result.commands,
            vec![SchedulerCommand::ProcessHtlcTimeouts {
                expired_locks: expired.to_vec(),
            }]
        );
    }

    /// One wake carrying both an expired HTLC lock and an overdue loan.
    /// `append_scheduled_account_txs` consumes `commands` in order, so this list
    /// *is* the emitted Account-transaction order, and TypeScript emits the
    /// htlc_resolve first (measured in
    /// core/__tests__/entity/scheduler/scheduled-wake-account-tx-order.test.ts).
    #[test]
    fn one_wake_emits_htlc_timeouts_before_overdue_lending_settlement() {
        let state = state();
        let expired = [("borrower".to_string(), "lock-1".to_string())];
        let overdue = [crate::OverdueLendingLoan {
            loan_id: "loan-1".to_string(),
            borrower_entity_id: "borrower".to_string(),
            token_id: xln_rscore_engine::TokenId::new(1).expect("token"),
            committed_credit_limit: num_bigint::BigInt::from(22_500),
        }];
        let result = execute_crontab(
            &state,
            &wake(vec![ScheduledWakeJob {
                kind: ScheduledWakeJobKind::Hook,
                id: "htlc-timeout:lock-1".to_string(),
                due_at: 800,
            }]),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "HUB",
                now: 1_000,
                expired_htlc_locks: &expired,
                overdue_lending_loans: &overdue,
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("execution");
        assert_eq!(
            result.commands,
            vec![
                SchedulerCommand::ProcessHtlcTimeouts {
                    expired_locks: expired.to_vec(),
                },
                SchedulerCommand::SettleOverdueLending {
                    loans: overdue.to_vec(),
                },
            ]
        );
    }

    #[test]
    fn stale_dispute_deadline_is_consumed_without_an_active_dispute() {
        let mut state = state();
        add_hook(
            &mut state,
            ScheduledHook {
                id: "dispute:x".to_string(),
                trigger_at: 10,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: "x".to_string(),
                },
            },
        );
        let jobs = collect_due_scheduled_wake_jobs(&state, 10, None).expect("due jobs");
        let result = execute_crontab(
            &state,
            &wake(jobs),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 10,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("stale dispute hook");
        assert!(result.commands.is_empty());
        assert!(!result.crontab.hooks.contains_key("dispute:x"));
    }

    #[test]
    fn dispute_deadline_retries_then_queues_canonical_finalize() {
        let mut state = state();
        add_hook(
            &mut state,
            ScheduledHook {
                id: "dispute-deadline:peer".into(),
                trigger_at: 1_000,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: "peer".into(),
                },
            },
        );
        let jobs = collect_due_scheduled_wake_jobs(&state, 1_000, None).expect("due jobs");
        let waiting = execute_crontab(
            &state,
            &wake(jobs),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 1_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([("peer".into(), dispute_view(false, 9))]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("waiting deadline");
        assert!(waiting.commands.is_empty());
        assert_eq!(
            waiting
                .crontab
                .hooks
                .iter()
                .find(|(_, hook)| hook.id == "dispute-deadline:peer")
                .map(|(_, hook)| hook.trigger_at),
            Some(6_000),
        );

        let jobs = collect_due_scheduled_wake_jobs(&state, 10_000, None).expect("due jobs");
        let ready = execute_crontab(
            &state,
            &wake(jobs),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 10_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([("peer".into(), dispute_view(true, 9))]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("ready deadline");
        assert_eq!(
            ready.commands,
            vec![
                SchedulerCommand::AutoFinalizeDispute {
                    counterparty_entity_id: "peer".into(),
                },
                SchedulerCommand::HubRebalance,
            ]
        );
        assert_eq!(
            ready
                .crontab
                .tasks
                .get(&CrontabTaskMethod::HubRebalance)
                .expect("hub task")
                .last_run,
            10_000,
        );
        assert!(!ready.crontab.hooks.contains_key("dispute-deadline:peer"));
    }

    #[test]
    fn exact_h2002_dispute_deadline_waits_for_its_timeout_without_envelope_mutation() {
        const NOW: u64 = 1_788_305_492_894;
        const ACCOUNT: &str = "0xaf20cc5f04ae693bc4a558e550aa391753a86d5b8faee49a5040d0c7edd75aff";
        const PROPOSER: &str = "0xc65745c5f0bbec9cb6dd3726daf375c38f488fb6";
        let mut state = state();
        state.tasks.clear();
        add_hook(
            &mut state,
            ScheduledHook {
                id: format!("dispute-deadline:{ACCOUNT}"),
                trigger_at: NOW,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: ACCOUNT.into(),
                },
            },
        );
        let jobs = collect_due_scheduled_wake_jobs(&state, NOW, None).expect("H2002 jobs");
        let result = execute_crontab(
            &state,
            &ScheduledWake {
                version: 1,
                proposer_signer_id: PROPOSER.into(),
                due_at: NOW,
                jobs,
            },
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: PROPOSER,
                now: NOW,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([(
                    ACCOUNT.into(),
                    dispute_view(true, 1_788_395_489),
                )]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("exact H2002 execution");
        assert!(result.commands.is_empty());
        assert!(result.account_envelope_mutations.is_empty());
        assert_eq!(
            result
                .crontab
                .hooks
                .iter()
                .find(|(_, hook)| hook.id == format!("dispute-deadline:{ACCOUNT}"))
                .map(|(_, hook)| hook.trigger_at),
            Some(1_788_395_489_000),
        );
    }

    #[test]
    fn dispute_deadline_clears_stale_finalize_latch_before_auto_finalize() {
        let mut state = state();
        state.tasks.clear();
        add_hook(
            &mut state,
            ScheduledHook {
                id: "dispute-deadline:peer".into(),
                trigger_at: 10_000,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: "peer".into(),
                },
            },
        );
        let jobs = collect_due_scheduled_wake_jobs(&state, 10_000, None).expect("due jobs");
        let result = execute_crontab(
            &state,
            &wake(jobs),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 10_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([(
                    "peer".into(),
                    dispute_view_with_finalize_queued(true),
                )]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("clear stale finalize latch");
        assert_eq!(
            result.commands,
            vec![SchedulerCommand::AutoFinalizeDispute {
                counterparty_entity_id: "peer".into(),
            }]
        );
        let [
            (
                account_id,
                crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                    status,
                    dispute_prepare,
                    active_dispute: Some(active),
                },
            ),
        ] = result.account_envelope_mutations.as_slice()
        else {
            panic!("one lifecycle mutation");
        };
        assert_eq!(account_id, "peer");
        assert_eq!(status, "disputed");
        assert_eq!(dispute_prepare, &None);
        assert_eq!(active.bool_field("finalizeQueued"), Some(false));
    }

    #[test]
    fn dispute_deadline_sets_latch_for_queued_draft_before_broadcast() {
        let account_word = [0x22; 32];
        let account_id = format!("0x{}", hex::encode(account_word));
        let mut state = state();
        state.tasks.clear();
        add_hook(
            &mut state,
            ScheduledHook {
                id: format!("dispute-deadline:{account_id}"),
                trigger_at: 10_000,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: account_id.clone(),
                },
            },
        );
        let mut j_batch_state = JBatchState::default();
        j_batch_state
            .batch
            .dispute_finalizations
            .push(final_dispute(account_word));
        let result = execute_crontab(
            &state,
            &wake(collect_due_scheduled_wake_jobs(&state, 10_000, None).expect("due jobs")),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 10_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([(
                    account_id.clone(),
                    dispute_view_with_finalize_queued(false),
                )]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: Some(&j_batch_state),
                dispute_auto_finalize: true,
            },
        )
        .expect("queued draft deadline");
        assert_eq!(
            result.commands,
            vec![SchedulerCommand::BroadcastQueuedDisputeFinalization]
        );
        let [
            (
                mutated_account,
                crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                    active_dispute: Some(active),
                    ..
                },
            ),
        ] = result.account_envelope_mutations.as_slice()
        else {
            panic!("one queued lifecycle mutation");
        };
        assert_eq!(mutated_account, &account_id);
        assert_eq!(active.bool_field("finalizeQueued"), Some(true));
    }

    #[test]
    fn dispute_deadline_materializes_latch_while_any_batch_is_sent() {
        let account_id = format!("0x{}", hex::encode([0x22; 32]));
        let mut state = state();
        state.tasks.clear();
        add_hook(
            &mut state,
            ScheduledHook {
                id: format!("dispute-deadline:{account_id}"),
                trigger_at: 10_000,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: account_id.clone(),
                },
            },
        );
        let j_batch_state = JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                batch: JBatch::default(),
                batch_hash: [0; 32],
                encoded_batch: Vec::new(),
                entity_nonce: 1,
                first_submitted_at: 1,
                last_submitted_at: 1,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            ..Default::default()
        };
        let result = execute_crontab(
            &state,
            &wake(collect_due_scheduled_wake_jobs(&state, 10_000, None).expect("due jobs")),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 10_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([(account_id.clone(), dispute_view(true, 9))]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: Some(&j_batch_state),
                dispute_auto_finalize: true,
            },
        )
        .expect("sent batch deadline");
        assert!(result.commands.is_empty());
        let [
            (
                mutated_account,
                crate::AccountEnvelopeMutation::ReplaceDisputeLifecycle {
                    active_dispute: Some(active),
                    ..
                },
            ),
        ] = result.account_envelope_mutations.as_slice()
        else {
            panic!("one sent lifecycle mutation");
        };
        assert_eq!(mutated_account, &account_id);
        assert_eq!(active.bool_field("finalizeQueued"), Some(false));
        assert_eq!(
            result
                .crontab
                .hooks
                .iter()
                .find(|(_, hook)| hook.id == format!("dispute-deadline:{account_id}"))
                .map(|(_, hook)| hook.trigger_at),
            Some(11_000),
        );
    }

    /// One due hook of `peer` at `now`; returns the execution and its next trigger.
    fn fire(
        kind: ScheduledHookKind,
        now: u64,
        peer: &str,
        view: xln_rscore_batch::ResidentAccountDisputeView,
        batch: &JBatchState,
    ) -> (SchedulerExecution, Option<u64>) {
        let mut crontab = state();
        crontab.tasks.clear();
        let hook = ScheduledHook {
            id: "hook".into(),
            trigger_at: now,
            kind,
        };
        add_hook(&mut crontab, hook);
        let result = execute_crontab(
            &crontab,
            &wake(collect_due_scheduled_wake_jobs(&crontab, now, None).expect("due jobs")),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::from([(peer.to_string(), view)]),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: Some(batch),
                dispute_auto_finalize: true,
            },
        )
        .expect("wake");
        let next = result.crontab.hooks.iter().next();
        let next = next.map(|(_, hook)| hook.trigger_at);
        (result, next)
    }

    #[test]
    fn an_open_dispute_wakes_once_at_its_timeout() {
        let kind = || ScheduledHookKind::DisputeDeadline {
            account_id: "peer".into(),
        };
        for (timeout, next) in [(0, 15_000), (100, 100_000), (30, 30_000)] {
            let view = dispute_view(true, timeout);
            let (result, trigger) = fire(kind(), 10_000, "peer", view, &JBatchState::default());
            assert_eq!(
                (result.commands, trigger),
                (vec![], Some(next)),
                "{timeout}"
            );
        }
    }

    #[test]
    fn a_queued_finalization_waits_for_its_submission_time() {
        let peer = format!("0x{}", hex::encode([0x22; 32]));
        let mut batch = JBatchState::default();
        let mut proof = final_dispute([0x22; 32]);
        proof.submit_not_before_timestamp = Some(40);
        batch.batch.dispute_finalizations.push(proof);
        for (now, commands, next) in [
            (10_500, vec![], Some(40_000)),
            (39_999, vec![], Some(40_000)),
            (
                40_000,
                vec![SchedulerCommand::BroadcastQueuedDisputeFinalization],
                None,
            ),
        ] {
            let kind = ScheduledHookKind::DisputeDeadline {
                account_id: peer.clone(),
            };
            let (result, trigger) = fire(kind, now, &peer, dispute_view(true, 9), &batch);
            assert_eq!((result.commands, trigger), (commands, next), "now={now}");
        }
    }

    #[test]
    fn a_rotated_peer_without_fresh_hankos_is_disputed_at_its_deadline() {
        let kind = || ScheduledHookKind::CounterpartyBoardHankoRefreshDeadline {
            account_id: "peer".into(),
            board_epoch: 2,
        };
        let stale = || {
            let mut view = dispute_view(true, 9);
            view.active_dispute = None;
            view.status = "active".into();
            view.counterparty_refresh_epoch = 1;
            view
        };
        let prepare = SchedulerCommand::PrepareDisputes {
            accounts: vec![("peer".into(), BOARD_REFRESH_EXPIRED)],
        };
        let idle = JBatchState::default();
        let (result, next) = fire(kind(), 1_000, "peer", stale(), &idle);
        assert_eq!((result.commands, next), (vec![prepare], None));
        // The draft takes no further start: ask again in the next frame.
        let full = draft_with_starts(crate::j_batch::MAX_DISPUTE_STARTS);
        let (result, next) = fire(kind(), 1_000, "peer", stale(), &full);
        assert_eq!((result.commands, next), (vec![], Some(1_001)));

        let settled: [fn(&mut xln_rscore_batch::ResidentAccountDisputeView); 4] = [
            |view| view.counterparty_refresh_epoch = 2,
            |view| view.current_height = 0,
            |view| view.active_dispute = Some(CanonicalValue::Object(Vec::new())),
            |view| view.dispute_prepare = Some(CanonicalValue::Object(Vec::new())),
        ];
        for settle in settled {
            let mut view = stale();
            settle(&mut view);
            let (result, next) = fire(kind(), 1_000, "peer", view, &idle);
            assert_eq!((result.commands, next), (vec![], None));
        }
    }

    #[test]
    fn hook_kick_runs_rebalance_in_the_same_pass() {
        let mut state = state();
        add_hook(
            &mut state,
            ScheduledHook {
                id: "kick:x".to_string(),
                trigger_at: 1_500,
                kind: ScheduledHookKind::HubRebalanceKick {
                    reason: "test".to_string(),
                    counterparty_id: "x".to_string(),
                },
            },
        );
        let jobs = collect_due_scheduled_wake_jobs(&state, 1_500, Some(0)).expect("due jobs");
        let result = execute_crontab(
            &state,
            &wake(jobs),
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 1_500,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect("execution");
        assert_eq!(result.commands, vec![SchedulerCommand::HubRebalance]);
        assert_eq!(
            result
                .crontab
                .tasks
                .get(&CrontabTaskMethod::HubRebalance)
                .map(|task| task.last_run),
            Some(1_500),
        );
    }

    #[test]
    fn forged_wake_signer_is_rejected_without_consuming_crontab() {
        let mut state = state();
        add_hook(
            &mut state,
            ScheduledHook {
                id: "dispute-deadline:account-a".to_string(),
                trigger_at: 800,
                kind: ScheduledHookKind::DisputeDeadline {
                    account_id: "account-a".to_string(),
                },
            },
        );
        let original = state.clone();
        let jobs = collect_due_scheduled_wake_jobs(&state, 1_000, None).expect("due jobs");
        let mut forged = wake(jobs);
        forged.proposer_signer_id = "attacker".to_string();
        let error = execute_crontab(
            &state,
            &forged,
            CrontabExecutionContext {
                owner_entity_id: [0u8; 32],
                expected_proposer_signer_id: "hub",
                now: 1_000,
                expired_htlc_locks: &[],
                overdue_lending_loans: &[],
                secret_acks_requiring_dispute: &[],
                source_claims: &[],
                dispute_views: &BTreeMap::new(),
                finalize_before_timeout: &BTreeSet::new(),
                j_batch_state: None,
                dispute_auto_finalize: true,
            },
        )
        .expect_err("forged signer");
        assert_eq!(error, SchedulerError::ProposerMismatch);
        assert_eq!(state, original);
    }

    #[test]
    fn scheduled_wake_entity_tx_matches_typescript_consensus_bytes() {
        let wake = ScheduledWake {
            version: 1,
            proposer_signer_id: "hub".to_string(),
            due_at: 1_700_000_060_000,
            jobs: vec![
                ScheduledWakeJob {
                    kind: ScheduledWakeJobKind::Hook,
                    id: "htlc-timeout:0xabab".to_string(),
                    due_at: 1_700_000_060_000,
                },
                ScheduledWakeJob {
                    kind: ScheduledWakeJobKind::Task,
                    id: "hubRebalance".to_string(),
                    due_at: 1_700_000_060_000,
                },
            ],
        };
        let tx = scheduled_wake_entity_tx(&wake).expect("scheduled wake tx");
        let value = CanonicalValue::Object(vec![
            (
                "type".to_string(),
                CanonicalValue::String(tx.kind.as_str().to_string()),
            ),
            (
                "data".to_string(),
                tx.frame_data().expect("scheduled wake frame data").clone(),
            ),
        ]);
        let mut bytes = vec![3_u8];
        bytes.extend(encode_canonical_consensus_bytes(&value).expect("canonical bytes"));
        assert_eq!(
            hex::encode(bytes),
            "03d4724092a464617461a474797065d4724194a56475654174a46a6f6273b070726f706f7365725369676e65724964a776657273696f6ecb4278bcfe6526000092d4724293a56475654174a26964a46b696e64cb4278bcfe65260000b368746c632d74696d656f75743a307861626162a4686f6f6b42cb4278bcfe65260000ac687562526562616c616e6365a47461736ba368756201ad7363686564756c656457616b65"
        );
    }
}
