//! Failed attempts in the WAL, as `core/entity/consensus/proposal/infra-context.ts` keeps them.
//!
//! An attempt with payment work reads live routes, profiles and liveness. The WAL holds the context of the
//! committed frame only, so replay repeats the recorded outcome of such an attempt. Every other failure
//! depends on State alone, and replay derives it again.

use num_bigint::BigInt;
use xln_rscore_engine::AccountTx;
use xln_rscore_entity_kernel::{
    EntityConsensusConfig, EntityProposals, EntityVoteChoice, LocalEntityFinancialTx, LocalEntityTx,
};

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

/// Impossible terms and contradicting locks are their sender's fault, a payment that cannot start its command's.
pub(super) fn context_error(
    deciders: &Deciders<'_>,
    work: &VecDeque<EntityPendingWork>,
    error: crate::FreshEntityContextError,
) -> AttemptError {
    if let crate::FreshEntityContextError::PaymentRejected { tx_hash, .. } = &error
        && let Some(index) = work.iter().position(|work| {
            deciders
                .started_payments(work)
                .is_ok_and(|hashes| hashes.contains(tx_hash))
        })
    {
        return AttemptError::Refused(RefusedWork {
            indices: vec![index],
            kind: "htlcPayment",
            detail: error.to_string(),
        });
    }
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

/// Who decides for the Entity, and what waits for a decision.
pub(super) struct Deciders<'a> {
    pub(super) config: &'a EntityConsensusConfig,
    pub(super) proposals: &'a EntityProposals,
    /// Signs the local work of this seat.
    pub(super) signer_id: &'a str,
}

impl<'a> Deciders<'a> {
    pub(super) fn of(slot: &'a EntityApplySlot) -> Self {
        Self {
            config: &slot.replica.entity_consensus.state.authority.config,
            proposals: &slot.state.entity.proposals,
            signer_id: &slot.replica.signer_id,
        }
    }

    /// What a transaction does in this frame, also inside a signed command.
    fn effective_txs<'w>(&self, work: &'w EntityPendingWork) -> Vec<(&'w str, &'w CanonicalValue)>
    where
        'a: 'w,
    {
        match work {
            // The seat signs its collective work as one proposal.
            EntityPendingWork::LocalBatch { projected, .. }
                if self.share(self.signer_id) < Some(self.config.threshold)
                    && projected.first().is_some_and(|tx| {
                        !xln_rscore_entity_kernel::is_individual_entity_command_tx_kind(tx.kind)
                    }) =>
            {
                Vec::new()
            }
            EntityPendingWork::LocalBatch { projected, .. } => projected
                .iter()
                .flat_map(|tx| self.expand(tx.kind.as_str(), &tx.wire_data))
                .collect(),
            EntityPendingWork::Command { projected, .. } => {
                self.expand(projected.kind.as_str(), &projected.wire_data)
            }
            EntityPendingWork::Account { .. }
            | EntityPendingWork::LocalOpenAccount(_)
            | EntityPendingWork::ProposerMaterialized { .. }
            | EntityPendingWork::Projected(_) => Vec::new(),
        }
    }

    pub(super) fn effective_kinds<'w>(&self, work: &'w EntityPendingWork) -> Vec<&'w str>
    where
        'a: 'w,
    {
        self.effective_txs(work)
            .into_iter()
            .map(|(kind, _)| kind)
            .collect()
    }

    fn share(&self, signer: &str) -> Option<u16> {
        let signer = signer.trim().to_lowercase();
        self.config.shares.get(&signer).copied()
    }

    /// A collective action counts only when this proposal or vote decides it.
    fn expand<'w>(
        &self,
        kind: &'w str,
        data: &'w CanonicalValue,
    ) -> Vec<(&'w str, &'w CanonicalValue)>
    where
        'a: 'w,
    {
        let text = |name| match canonical_field(data, name) {
            Some(CanonicalValue::String(value)) => value.as_str(),
            _ => "",
        };
        let action_txs =
            |action| canonical_field(action, "data").and_then(|data| canonical_field(data, "txs"));
        let txs = match kind {
            "entityCommand" => canonical_field(data, "txs"),
            "propose" if self.share(text("proposer")) >= Some(self.config.threshold) => {
                canonical_field(data, "action").and_then(action_txs)
            }
            "vote" if text("choice") == "yes" => self
                .proposals
                .get(text("proposalId"))
                .filter(|proposal| {
                    let voter = text("voter").trim().to_lowercase();
                    let before = proposal
                        .votes
                        .iter()
                        .filter(|(_, vote)| vote.choice == EntityVoteChoice::Yes)
                        .map(|(signer, _)| signer.as_str());
                    // A repeated vote adds nothing.
                    let now = (!proposal.votes.contains_key(&voter)).then_some(voter.as_str());
                    let power = before
                        .chain(now)
                        .map(|signer| u64::from(self.share(signer).unwrap_or(0)))
                        .sum::<u64>();
                    power >= u64::from(self.config.threshold)
                })
                .and_then(|proposal| action_txs(&proposal.action)),
            "propose" | "vote" => None,
            _ => return vec![(kind, data)],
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
            .flat_map(|(kind, data)| self.expand(kind, data))
            .collect()
    }

    /// The kernel refuses a transaction that nobody can read, so the context leaves it out. An error
    /// here would let one director stop the Runtime.
    pub(super) fn financial_txs(&self, work: &EntityPendingWork) -> Vec<LocalEntityFinancialTx> {
        self.effective_txs(work)
            .into_iter()
            .filter_map(|(kind, data)| {
                let kind = EntityTxKind::parse(kind).ok()?;
                let tx = CanonicalEntityTx::from_frame_projection(kind, data.clone()).ok()?;
                match decode_local_entity_tx(&tx) {
                    Ok(Some(LocalEntityTx::Financial(tx))) => Some(tx),
                    _ => None,
                }
            })
            .collect()
    }

    /// The hashes of the payments that a transaction starts, readable or not.
    pub(super) fn started_payments(
        &self,
        work: &EntityPendingWork,
    ) -> Result<Vec<String>, RuntimeMachineError> {
        self.effective_txs(work)
            .into_iter()
            .filter(|(kind, _)| *kind == "htlcPayment")
            .map(|(_, data)| {
                CanonicalEntityTx::from_frame_projection(EntityTxKind::HtlcPayment, data.clone())
                    .map(|tx| tx.raw_hash())
                    .map_err(|error| EntityTransitionError::from(error).into())
            })
            .collect()
    }

    fn work_reads_outside_state(&self, work: &EntityPendingWork) -> bool {
        match work {
            EntityPendingWork::Account { row, .. } => match &row.input.kind {
                AccountInputKind::AckFrame { frame, .. } => frame
                    .frame
                    .txs
                    .iter()
                    .any(|tx| matches!(tx, AccountTx::HtlcLock(_) | AccountTx::HtlcResolve(_))),
                _ => false,
            },
            _ => self
                .effective_txs(work)
                .iter()
                .any(|(kind, _)| *kind == "htlcPayment"),
        }
    }

    /// TS `proposalNeedsHtlcInfra`: only these attempts read anything outside of State.
    pub(super) fn reads_outside_state(&self, work: &VecDeque<EntityPendingWork>) -> bool {
        work.iter().any(|work| self.work_reads_outside_state(work))
    }
}

/// TS admission drops a repeat, a cancelled nonce slot and a nonce that cannot follow, so none of them
/// is ever part of an attempt. Returns whether one was here.
pub(super) fn drop_stale_commands(
    slot: &EntityApplySlot,
    work: &mut CommitPhaseWorkSelection,
) -> Result<bool, RuntimeMachineError> {
    if !work
        .selected
        .iter()
        .any(|work| matches!(work, EntityPendingWork::Command { .. }))
    {
        return Ok(false);
    }
    let board = command_board(slot)?;
    let mut nonces = slot.state.entity.entity_command_nonces.clone();
    normalize_entity_command_nonce_board(&mut nonces, &board)?;
    let mut dropped = false;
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
            dropped = true;
        }
    }
    Ok(dropped)
}

/// The numbers that the waiting requests of this seat hold.
///
/// On a board of one, a waiting request holds the number that follows the committed one and every command in front of
/// it in the queue. That number is final only when its frame commits, because no signature has left the device before:
/// - a command that commits without passing the queue takes the next number, and the waiting requests move up;
/// - a refused request leaves the queue, and those behind it move down;
/// - a command signed on another device never changes. One that arrives with a number that a request holds already is
///   a repeat and is dropped. One whose number another command has committed is dropped as late.
///
/// TypeScript signs at admission (`signIntoEntityQueue`, `removeFromEntityQueue`), this engine at selection.
pub(super) fn numbers_of_waiting_requests(
    slot: &EntityApplySlot,
    pending: &[EntityPendingWork],
) -> Result<BTreeSet<CommandNumber>, RuntimeMachineError> {
    let mut numbers = BTreeSet::new();
    let queue = &slot.replica.entity_mempool;
    // An opening is a batch of its own here: `materialize_local_open_accounts` runs before the queue.
    let own = |work: &EntityPendingWork| matches!(work, EntityPendingWork::LocalBatch { .. });
    if !pending.iter().any(|work| command_number(work).is_some()) || !queue.iter().any(own) {
        return Ok(numbers);
    }
    let board = command_board(slot)?;
    let mut nonces = slot.state.entity.entity_command_nonces.clone();
    normalize_entity_command_nonce_board(&mut nonces, &board)?;
    let mut next: BigInt = nonces
        .as_ref()
        .and_then(|state| state.by_signer.get(&board.signer_id))
        .map_or_else(BigInt::default, |latest| latest.nonce.clone())
        + 1;
    let entity_id = render_word(&slot.replica.entity_id);
    for work in queue {
        let number = (
            entity_id.clone(),
            board.stack_key.clone(),
            board.board_hash.clone(),
            board.board_epoch,
            board.signer_id.clone(),
            next.clone(),
        );
        if own(work) {
            numbers.insert(number);
        } else if command_number(work).as_ref() != Some(&number) {
            continue;
        }
        next += 1;
    }
    Ok(numbers)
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
        deciders: &Deciders<'_>,
        work: &VecDeque<EntityPendingWork>,
        refused: &[usize],
    ) {
        let mut outside = work
            .iter()
            .filter(|work| deciders.work_reads_outside_state(work))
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
                .is_some_and(|work| deciders.work_reads_outside_state(work))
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
