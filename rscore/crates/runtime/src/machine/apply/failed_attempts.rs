//! Failed attempts in the WAL, as `core/entity/consensus/proposal/infra-context.ts` keeps them.
//!
//! An attempt with payment work reads live routes, profiles and liveness. The WAL holds the context of the
//! committed frame only, so replay repeats the recorded outcome of such an attempt. Every other failure
//! depends on State alone, and replay derives it again.

use xln_rscore_engine::AccountTx;
use xln_rscore_entity_kernel::EntityConsensusConfig;

use super::cross_j_commit_phase::CommitPhaseWorkSelection;
use super::*;

/// What one attempt refused. It leaves the mempool, and the others are tried again.
#[derive(Debug)]
pub(super) struct RefusedWork {
    /// Positions in the attempt, ascending.
    pub(super) indices: Vec<usize>,
    pub(super) kind: &'static str,
    pub(super) detail: String,
}

#[derive(Debug)]
pub(super) enum AttemptError {
    Refused(RefusedWork),
    Halt(RuntimeMachineError),
}

impl<E: Into<RuntimeMachineError>> From<E> for AttemptError {
    fn from(error: E) -> Self {
        Self::Halt(error.into())
    }
}

// The attempts of a Runtime frame that refused a peer, also those that the journal leaves to replay.
#[cfg(test)]
thread_local! {
    pub(crate) static REFUSED_ATTEMPTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Impossible terms and contradicting locks are their sender's fault.
pub(super) fn context_error(
    work: &VecDeque<EntityPendingWork>,
    error: crate::FreshEntityContextError,
) -> AttemptError {
    let (crate::FreshEntityContextError::InboundHtlcInvalid { rows }
    | crate::FreshEntityContextError::InboundHtlcConflict { rows }) = &error
    else {
        return RuntimeMachineError::EntityContextMaterialization(error.to_string()).into();
    };
    let account_rows = work
        .iter()
        .enumerate()
        .filter(|(_, work)| matches!(work, EntityPendingWork::Account { .. }))
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    match rows
        .iter()
        .map(|row| account_rows.get(*row).copied())
        .collect()
    {
        Some(indices) => AttemptError::Refused(RefusedWork {
            indices,
            kind: "accountInput",
            detail: error.to_string(),
        }),
        None => RuntimeMachineError::InputCountOverflow.into(),
    }
}

/// TS `proposalNeedsHtlcInfra`: only these attempts read anything outside of State.
pub(super) fn reads_outside_state(
    board: &EntityConsensusConfig,
    work: &VecDeque<EntityPendingWork>,
) -> bool {
    work.iter()
        .any(|work| work_reads_outside_state(board, work))
}

fn work_reads_outside_state(board: &EntityConsensusConfig, work: &EntityPendingWork) -> bool {
    match work {
        EntityPendingWork::Account { row, .. } => match &row.input.kind {
            AccountInputKind::AckFrame { frame, .. } => frame
                .frame
                .txs
                .iter()
                .any(|tx| matches!(tx, AccountTx::HtlcLock(_) | AccountTx::HtlcResolve(_))),
            _ => false,
        },
        _ => !started_payments(board, work).is_empty(),
    }
}

/// TS `getEffectiveHtlcFrameTxs`: the payments that one transaction starts.
pub(super) fn started_payments<'a>(
    board: &EntityConsensusConfig,
    work: &'a EntityPendingWork,
) -> Vec<&'a CanonicalValue> {
    match work {
        EntityPendingWork::LocalBatch { projected, .. } => projected
            .iter()
            .flat_map(|tx| payments_of(board, tx.kind.as_str(), &tx.wire_data))
            .collect(),
        EntityPendingWork::Command { projected, .. } => {
            payments_of(board, projected.kind.as_str(), &projected.wire_data)
        }
        EntityPendingWork::Account { .. }
        | EntityPendingWork::LocalOpenAccount(_)
        | EntityPendingWork::ProposerMaterialized { .. }
        | EntityPendingWork::Projected(_) => Vec::new(),
    }
}

/// A payment, also inside a signed command or a collective action that its proposer can decide alone.
fn payments_of<'a>(
    board: &EntityConsensusConfig,
    kind: &str,
    data: &'a CanonicalValue,
) -> Vec<&'a CanonicalValue> {
    let txs = match kind {
        "htlcPayment" => return vec![data],
        "entityCommand" => canonical_field(data, "txs"),
        "propose" => match canonical_field(data, "proposer") {
            Some(CanonicalValue::String(proposer))
                if board.shares.get(&proposer.trim().to_lowercase()) >= Some(&board.threshold) =>
            {
                canonical_field(data, "action")
                    .and_then(|action| canonical_field(action, "data"))
                    .and_then(|data| canonical_field(data, "txs"))
            }
            _ => None,
        },
        _ => None,
    };
    let Some(CanonicalValue::Array(txs)) = txs else {
        return Vec::new();
    };
    txs.iter()
        .filter_map(
            |tx| match (canonical_field(tx, "type"), canonical_field(tx, "data")) {
                (Some(CanonicalValue::String(kind)), Some(data)) => Some((kind, data)),
                _ => None,
            },
        )
        .flat_map(|(kind, data)| payments_of(board, kind, data))
        .collect()
}

/// TS admission drops a repeat, a cancelled nonce slot and a nonce that cannot follow, so none of them
/// is ever part of an attempt.
pub(super) fn drop_stale_commands(
    slot: &EntityApplySlot,
    work: &mut CommitPhaseWorkSelection,
) -> Result<(), RuntimeMachineError> {
    if !work
        .selected
        .iter()
        .any(|work| matches!(work, EntityPendingWork::Command { .. }))
    {
        return Ok(());
    }
    let board = command_board(slot)?;
    let mut nonces = slot.state.entity.entity_command_nonces.clone();
    normalize_entity_command_nonce_board(&mut nonces, &board)?;
    let mut index = 0;
    while let Some(next) = work.selected.get(index) {
        let current = match next {
            EntityPendingWork::Command { command, .. } => matches!(
                advance_entity_command_nonce(&mut nonces, &board, command),
                Ok(EntityCommandDisposition::Next)
            ),
            // This Hub signs it inside the attempt, with its own next nonce.
            EntityPendingWork::LocalBatch { projected, .. } => {
                let (command, _) = build_locally_authored_entity_command(
                    &slot.replica.entity_signer,
                    &board,
                    nonces.as_ref(),
                    &render_word(&slot.replica.entity_id),
                    projected,
                )?;
                advance_entity_command_nonce(&mut nonces, &board, &command)?;
                true
            }
            _ => true,
        };
        if current {
            index += 1;
        } else {
            work.remove_selected(index)?;
        }
    }
    Ok(())
}

/// Failed attempts of one Runtime frame, in execution order.
pub(super) struct FailedAttempts {
    /// What replay must repeat; empty while live.
    journaled: Vec<FailedEntityProposal>,
    repeated: usize,
    recorded: Vec<FailedEntityProposal>,
    /// A flush took a transaction out of an Entity queue without framing it.
    pub(super) queued_tx_refused: bool,
}

impl FailedAttempts {
    pub(super) fn new(journaled: Vec<FailedEntityProposal>) -> Self {
        Self {
            journaled,
            repeated: 0,
            recorded: Vec::new(),
            queued_tx_refused: false,
        }
    }

    /// When the next journaled failure is this attempt, cut it the same way and refuse the same transaction.
    pub(super) fn repeat(
        &mut self,
        key: &RuntimeEntityKey,
        height: u64,
        work: &mut CommitPhaseWorkSelection,
    ) -> Result<Option<RefusedWork>, RuntimeMachineError> {
        let Some(failed) = self.journaled.get(self.repeated).filter(|failed| {
            failed.entity_id == key.entity_id
                && failed.signer_id == key.signer_id
                && failed.height == height
        }) else {
            return Ok(None);
        };
        self.repeated += 1;
        let position = |value: u64| {
            usize::try_from(value).map_err(|_| RuntimeMachineError::InputCountOverflow)
        };
        work.keep_prefix(position(failed.tx_count)?)?;
        let index = position(failed.rejected_index)?;
        if index >= work.selected.len() {
            return Err(RuntimeMachineError::EntityStateMap(format!(
                "ENTITY_REPLAY_FAILED_PROPOSAL_TX_MISSING:{}:{height}:{index}",
                render_word(&key.entity_id)
            )));
        }
        Ok(Some(RefusedWork {
            indices: vec![index],
            kind: "journal",
            detail: "ENTITY_PROPOSAL_REJECTED_IN_JOURNAL".into(),
        }))
    }

    /// One record for each transaction that the attempt refused, as TS `recordFailedEntityProposal`.
    pub(super) fn record(
        &mut self,
        key: &RuntimeEntityKey,
        height: u64,
        board: &EntityConsensusConfig,
        work: &VecDeque<EntityPendingWork>,
        refused: &[usize],
    ) {
        let mut outside = work
            .iter()
            .filter(|work| work_reads_outside_state(board, work))
            .count();
        for (removed, index) in refused.iter().enumerate() {
            // Replay runs the attempt itself once the rest reads State alone, and refuses the others there.
            if removed > 0 && outside == 0 {
                return;
            }
            self.recorded.push(FailedEntityProposal {
                entity_id: key.entity_id,
                signer_id: key.signer_id.clone(),
                height,
                tx_count: (work.len() - removed) as u64,
                rejected_index: (index - removed) as u64,
            });
            if work
                .get(*index)
                .is_some_and(|work| work_reads_outside_state(board, work))
            {
                outside -= 1;
            }
        }
    }

    pub(super) fn recorded_count(&self) -> usize {
        self.recorded.len()
    }

    /// The WAL does not hold a withdrawn pair, so replay makes none of its attempts.
    pub(super) fn forget_after(&mut self, count: usize) {
        self.recorded.truncate(count);
    }

    pub(super) fn finish(
        self,
        is_replay: bool,
    ) -> Result<Vec<FailedEntityProposal>, RuntimeMachineError> {
        if is_replay && self.recorded != self.journaled {
            return Err(RuntimeMachineError::EntityStateMap(format!(
                "RUNTIME_REPLAY_FAILED_PROPOSALS_MISMATCH:{}:{}",
                self.recorded.len(),
                self.journaled.len()
            )));
        }
        Ok(self.recorded)
    }
}
