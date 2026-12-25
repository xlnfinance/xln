use std::collections::{BTreeSet, VecDeque};

use xln_rscore_entity_kernel::{
    CanonicalEntityTx, EntityTxKind, LocalEntityTx, decode_local_entity_tx,
    proposer_materialization_key,
};

use super::{EntityPendingWork, RuntimeMachineError};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct CrossJWorkFlags {
    account_transition: bool,
    setup: bool,
}

#[derive(Debug, Default)]
pub(super) struct MaterializationAdmission {
    pub(super) pending_keys: BTreeSet<String>,
    pub(super) commit_phase: bool,
    account_transition: bool,
    pub(super) setup: bool,
}

impl CrossJWorkFlags {
    /// What both hold together, unless that is a setup and an Account step: these never share a frame.
    pub(super) fn in_one_frame(self, next: Self) -> Option<Self> {
        let both = Self {
            account_transition: self.account_transition || next.account_transition,
            setup: self.setup || next.setup,
        };
        (!(both.account_transition && both.setup)).then_some(both)
    }
}

impl MaterializationAdmission {
    pub(super) fn requires_commit_phase_selection(&self) -> bool {
        self.account_transition && self.setup
    }
}

fn inspect_entity_tx(
    tx: &CanonicalEntityTx,
    admission: &mut MaterializationAdmission,
) -> Result<CrossJWorkFlags, RuntimeMachineError> {
    if let Some(key) = proposer_materialization_key(tx) {
        admission.pending_keys.insert(key);
    }
    let mut flags = CrossJWorkFlags {
        account_transition: matches!(
            tx.kind,
            EntityTxKind::AccountInput | EntityTxKind::CrossJurisdictionFillNotice
        ),
        setup: matches!(
            tx.kind,
            EntityTxKind::MaterializeCrossJurisdictionSwap
                | EntityTxKind::MaterializeCrossJurisdictionClear
                | EntityTxKind::RegisterCrossJurisdictionSwap
        ),
    };
    admission.commit_phase |=
        flags.account_transition || tx.kind == EntityTxKind::RegisterCrossJurisdictionSwap;
    if tx.kind == EntityTxKind::RuntimeOutput {
        let Some(LocalEntityTx::RuntimeOutput(output)) =
            decode_local_entity_tx(tx).map_err(RuntimeMachineError::EntityFinancial)?
        else {
            return Err(RuntimeMachineError::EntityTxExecutionUnsupported(
                tx.kind.as_str(),
            ));
        };
        for nested in &output.entity_txs {
            let nested_flags = inspect_entity_tx(nested, admission)?;
            flags.account_transition |= nested_flags.account_transition;
            flags.setup |= nested_flags.setup;
        }
    }
    admission.account_transition |= flags.account_transition;
    admission.setup |= flags.setup;
    Ok(flags)
}

fn inspect_local_tx(
    tx: &LocalEntityTx,
    admission: &mut MaterializationAdmission,
) -> Result<CrossJWorkFlags, RuntimeMachineError> {
    match tx {
        LocalEntityTx::CrossJurisdiction(tx) => inspect_entity_tx(tx, admission),
        LocalEntityTx::RuntimeOutput(output) => {
            let mut flags = CrossJWorkFlags::default();
            for nested in &output.entity_txs {
                let nested_flags = inspect_entity_tx(nested, admission)?;
                flags.account_transition |= nested_flags.account_transition;
                flags.setup |= nested_flags.setup;
            }
            Ok(flags)
        }
        LocalEntityTx::Financial(_) | LocalEntityTx::Control(_) => Ok(CrossJWorkFlags::default()),
    }
}

fn inspect_work(
    work: &EntityPendingWork,
    admission: &mut MaterializationAdmission,
) -> Result<CrossJWorkFlags, RuntimeMachineError> {
    match work {
        EntityPendingWork::Account { .. } => {
            admission.commit_phase = true;
            admission.account_transition = true;
            Ok(CrossJWorkFlags {
                account_transition: true,
                setup: false,
            })
        }
        EntityPendingWork::LocalBatch { native, .. } => {
            let mut flags = CrossJWorkFlags::default();
            for tx in native {
                let nested_flags = inspect_local_tx(tx, admission)?;
                flags.account_transition |= nested_flags.account_transition;
                flags.setup |= nested_flags.setup;
            }
            Ok(flags)
        }
        EntityPendingWork::Command { command, .. } => {
            let mut flags = CrossJWorkFlags::default();
            for tx in &command.native_txs {
                let nested_flags = inspect_local_tx(tx, admission)?;
                flags.account_transition |= nested_flags.account_transition;
                flags.setup |= nested_flags.setup;
            }
            Ok(flags)
        }
        EntityPendingWork::ProposerMaterialized { native, .. } => {
            inspect_local_tx(native, admission)
        }
        EntityPendingWork::Projected(projected)
        | EntityPendingWork::LocalOpenAccount(projected) => inspect_entity_tx(projected, admission),
    }
}

pub(super) fn materialization_admission<'a>(
    work: impl IntoIterator<Item = &'a EntityPendingWork>,
) -> Result<MaterializationAdmission, RuntimeMachineError> {
    let mut admission = MaterializationAdmission::default();
    for work in work {
        inspect_work(work, &mut admission)?;
    }
    Ok(admission)
}

pub(super) fn cross_j_flags(
    tx: &CanonicalEntityTx,
) -> Result<CrossJWorkFlags, RuntimeMachineError> {
    inspect_entity_tx(tx, &mut MaterializationAdmission::default())
}

fn command_author(command: &xln_rscore_entity_kernel::SignedEntityCommandV1) -> String {
    format!(
        "{}:{}:{}",
        command.board_hash, command.board_epoch, command.author_signer_id
    )
    .to_lowercase()
}

fn work_author(
    work: &EntityPendingWork,
    local_author: Option<&str>,
) -> Result<Option<String>, RuntimeMachineError> {
    match work {
        EntityPendingWork::Command { command, .. } => Ok(Some(command_author(command))),
        // LocalBatch is wrapped into one collective EntityCommand by
        // take_entity_prefix. ProposerMaterialized remains a bare protocol tx,
        // so it must not create an author deferral boundary.
        EntityPendingWork::LocalBatch { .. } => {
            local_author.map(str::to_owned).map(Some).ok_or_else(|| {
                RuntimeMachineError::EntityCommandContext(
                    "CROSS_J_COMMIT_PHASE_LOCAL_AUTHOR_REQUIRED".into(),
                )
            })
        }
        EntityPendingWork::Account { .. }
        | EntityPendingWork::ProposerMaterialized { .. }
        | EntityPendingWork::Projected(_)
        | EntityPendingWork::LocalOpenAccount(_) => Ok(None),
    }
}

type PositionedWork = VecDeque<(usize, EntityPendingWork)>;

pub(super) struct CommitPhaseWorkSelection {
    /// The transactions of the next attempt. A committed frame takes all of them.
    pub(super) selected: VecDeque<EntityPendingWork>,
    selected_positions: VecDeque<usize>,
    /// Stays queued for a later frame.
    deferred: PositionedWork,
    /// Refused in this flush, oldest first.
    refused: PositionedWork,
}

impl CommitPhaseWorkSelection {
    pub(super) fn remove_selected(
        &mut self,
        index: usize,
    ) -> Result<(usize, EntityPendingWork), RuntimeMachineError> {
        self.selected_positions
            .remove(index)
            .zip(self.selected.remove(index))
            .ok_or(RuntimeMachineError::InputCountOverflow)
    }

    pub(super) fn refuse_selected(&mut self, index: usize) -> Result<(), RuntimeMachineError> {
        let refused = self.remove_selected(index)?;
        self.refused.push_back(refused);
        Ok(())
    }

    /// Move one selected work item to the next frame instead of dropping it.
    /// `refuse_selected` retires rejected work; a frame-shape refusal is not the
    /// sender's fault, so the row returns to the Entity mempool in its original
    /// position through `into_remaining` and is proposed again once the board
    /// activation it collided with is committed.
    pub(super) fn defer_selected(&mut self, index: usize) -> Result<(), RuntimeMachineError> {
        let work = self.remove_selected(index)?;
        let at = self
            .deferred
            .partition_point(|(position, _)| *position < work.0);
        self.deferred.insert(at, work);
        Ok(())
    }

    /// Cut the attempt to its first `count` transactions. Its next round starts from that prefix.
    pub(super) fn keep_prefix(&mut self, count: usize) -> Result<(), RuntimeMachineError> {
        while self.selected.len() > count {
            self.defer_selected(self.selected.len() - 1)?;
        }
        Ok(())
    }

    /// The queue after a committed frame, or after a flush that refused a whole local command.
    pub(super) fn into_remaining(self) -> VecDeque<EntityPendingWork> {
        self.deferred.into_iter().map(|(_, work)| work).collect()
    }

    /// The queue after a flush that refused everything it tried. A flush without a frame leaves no
    /// trace, so of the commands only its last refusal counts, and the next one tries the others again.
    /// What the peers sent leaves at once: a retry would refuse it again, at the cost of a whole round each.
    pub(super) fn into_retry(mut self) -> VecDeque<EntityPendingWork> {
        self.refused.pop_back();
        self.refused
            .retain(|(_, work)| !matches!(work, EntityPendingWork::Account { .. }));
        self.deferred.extend(self.refused);
        self.deferred
            .make_contiguous()
            .sort_by_key(|(position, _)| *position);
        self.deferred.into_iter().map(|(_, work)| work).collect()
    }
}

pub(super) fn select_commit_phase_work(
    work: VecDeque<EntityPendingWork>,
    admission: &MaterializationAdmission,
    local_author: Option<&str>,
) -> Result<CommitPhaseWorkSelection, RuntimeMachineError> {
    // `admission` covers the whole queue. A sibling command runs alone, before what waits there, so only the work
    // offered now can force a split: with an Account input still waiting the command itself would be put off.
    let mut offered = MaterializationAdmission::default();
    if admission.requires_commit_phase_selection() {
        for item in &work {
            inspect_work(item, &mut offered)?;
        }
    }
    if !offered.requires_commit_phase_selection() {
        return Ok(CommitPhaseWorkSelection {
            selected_positions: (0..work.len()).collect(),
            selected: work,
            deferred: VecDeque::new(),
            refused: VecDeque::new(),
        });
    }
    let mut selected = VecDeque::new();
    let mut selected_positions = VecDeque::new();
    let mut deferred = VecDeque::new();
    let mut deferred_authors = BTreeSet::new();
    for (position, work) in work.into_iter().enumerate() {
        let mut work_admission = MaterializationAdmission::default();
        let flags = inspect_work(&work, &mut work_admission)?;
        let author = work_author(&work, local_author)?;
        let should_defer = match author {
            Some(author) if deferred_authors.contains(&author) || flags.setup => {
                deferred_authors.insert(author);
                true
            }
            Some(_) => false,
            None => flags.setup,
        };
        if should_defer {
            deferred.push_back((position, work));
        } else {
            selected_positions.push_back(position);
            selected.push_back(work);
        }
    }
    Ok(CommitPhaseWorkSelection {
        selected,
        selected_positions,
        deferred,
        refused: VecDeque::new(),
    })
}

#[cfg(test)]
mod tests;
