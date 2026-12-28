use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::{
    decode_canonical_hex_bytes, decode_hex_array_ascii, encode_hex_prefixed as hex_bytes,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, encode_account_state_value};

use crate::consensus::signing::{
    verify_dispute_hanko_with_authority, verify_frame_hanko_with_authority, verify_saved_hanko,
};
use crate::tx::apply_types::MutationDecision;
use crate::{
    AccountExecutionContext, AccountRejection, AccountReplica, AccountTx, Side, TokenId,
    TransitionError,
};

const WORKSPACE_DOMAIN: &str = "xln:settlement-workspace:v1";
const MERKLE_LEAF_DOMAIN: &str = "xln.storage.merkle.leaf.v1";
const MAX_SETTLEMENT_ROWS: usize = 32;

#[derive(Clone)]
struct OpDiff {
    token_id: TokenId,
    left: BigInt,
    right: BigInt,
    collateral: BigInt,
    ondelta: BigInt,
}

struct CompiledOps {
    diffs: Vec<OpDiff>,
    forgive: Vec<PreparedDebtForgiveness>,
}

struct WorkspaceView<'a> {
    fields: &'a [(String, CanonicalValue)],
    revision: u64,
    workspace_hash: &'a str,
    ops: &'a [CanonicalValue],
    last_modified_by_left: bool,
    executor_is_left: bool,
    status: &'a str,
    memo: Option<&'a str>,
}

impl WorkspaceView<'_> {
    const fn executor(&self) -> Side {
        if self.executor_is_left {
            Side::Left
        } else {
            Side::Right
        }
    }
}

pub(crate) fn apply(
    account: &mut AccountReplica,
    data: &CanonicalValue,
    proposer: Side,
    context: &AccountExecutionContext,
) -> Result<MutationDecision, TransitionError> {
    if let Some(stored) = account.state().settlement_workspace() {
        let identity = account.state().identity();
        let (left, right) = (identity.left().to_string(), identity.right().to_string());
        verify_settlement_workspace(&left, &right, stored)
            .map_err(crate::StateError::SettlementWorkspaceCorrupt)?;
    }
    let fields = match object(data, "SETTLEMENT_TRANSITION_DATA_OBJECT") {
        Ok(fields) => fields,
        Err(message) => return Ok(rejected(message)),
    };
    let kind = match required(fields, "kind")
        .and_then(|value| string(value, "SETTLEMENT_TRANSITION_KIND"))
    {
        Ok(kind) => kind,
        Err(message) => return Ok(rejected(message)),
    };
    let result = match kind {
        "upsert" => apply_upsert(account, fields, proposer, context.committed_timestamp)
            .map_err(AccountRejection::from),
        "hanko" => apply_hanko(account, fields, proposer, context),
        "submit" => apply_submit(account, fields, proposer, context.committed_timestamp)
            .map_err(AccountRejection::from),
        "clear" => apply_clear(account, fields).map_err(AccountRejection::from),
        _ => Err(format!("SETTLEMENT_TRANSITION_KIND_INVALID:{kind}").into()),
    };
    Ok(match result {
        Ok(event) => MutationDecision::applied(vec![event]),
        Err(rejection) => MutationDecision::rejected(rejection),
    })
}

/// The pinned nonce of a signed workspace and the tokens it moves, in op order.
pub(crate) fn signed_settlement_tokens(
    account: &AccountReplica,
) -> Result<Option<(u64, Vec<TokenId>)>, String> {
    let Some(stored) = account.state().settlement_workspace() else {
        return Ok(None);
    };
    let workspace = workspace_view(stored)?;
    let Some(nonce) = field(workspace.fields, "nonceAtSign") else {
        return Ok(None);
    };
    let nonce = positive_safe_number(nonce, "SETTLEMENT_SIGNED_NONCE_MISSING")?;
    let tokens = workspace
        .ops
        .iter()
        .enumerate()
        .map(|(index, value)| {
            op_token(
                object(
                    value,
                    &format!("SETTLEMENT_WORKSPACE_OP_INVALID:index={index}"),
                )?,
                index,
            )
        })
        .collect::<Result<_, _>>()?;
    Ok(Some((nonce, tokens)))
}

/// A peer frame signed over a nonce that our own proof has passed since, while
/// its workspace is still unsigned. The peer rebuilds that Hanko, so the frame
/// is dropped and is not evidence for a dispute.
///
/// Parity target: `isRefreshableStaleIncomingSettlementHanko`
/// (core/account/consensus/index.ts). `minimum_nonce` is the pre-frame value.
pub(crate) fn is_refreshable_stale_hanko(
    account: &AccountReplica,
    minimum_nonce: u64,
    txs: &[AccountTx],
    rejection: &AccountRejection,
) -> bool {
    let AccountRejection::SettlementHankoNonce {
        supplied,
        required,
        account_basis: true,
        ..
    } = rejection
    else {
        return false;
    };
    let Some(Ok(workspace)) = account.state().settlement_workspace().map(workspace_view) else {
        return false;
    };
    if supplied >= required
        || *required != minimum_nonce
        || field(workspace.fields, "nonceAtSign").is_some()
    {
        return false;
    }
    let matching = txs
        .iter()
        .filter(|tx| hanko_nonce_for(tx, &workspace) == Some(*supplied));
    matching.count() == 1
}

/// Whether this transaction hands over a settlement Hanko.
pub(crate) fn is_settlement_hanko(tx: &AccountTx) -> bool {
    matches!(tx, AccountTx::SettleTransition { data: CanonicalValue::Object(fields) }
        if optional_nonempty_string(fields, "kind") == Some("hanko"))
}

/// Whether that Hanko is the settlement itself, which the peer can submit.
pub(crate) fn releases_settlement(tx: &AccountTx) -> bool {
    is_settlement_hanko(tx)
        && matches!(tx, AccountTx::SettleTransition { data: CanonicalValue::Object(fields) }
            if field(fields, "settlementHash").is_some())
}

/// The settlement nonce of a Hanko transition for exactly this workspace.
fn hanko_nonce_for(tx: &AccountTx, workspace: &WorkspaceView<'_>) -> Option<u64> {
    let AccountTx::SettleTransition {
        data: CanonicalValue::Object(fields),
    } = tx
    else {
        return None;
    };
    (optional_nonempty_string(fields, "kind") == Some("hanko")
        && number_u64(fields, "revision") == Some(workspace.revision)
        && optional_nonempty_string(fields, "workspaceHash")
            .is_some_and(|hash| hash.eq_ignore_ascii_case(workspace.workspace_hash)))
    .then(|| number_u64(fields, "settlementNonce"))
    .flatten()
}

/// Our queued Hanko for the still unsigned workspace, signed over a nonce that
/// a peer frame has passed since. Returns the workspace hash to approve again.
///
/// Parity target: `refreshStaleUncommittedSettlementHankos`
/// (core/entity/consensus/frame/application.ts).
pub(crate) fn stale_queued_hanko(
    account: &AccountReplica,
    minimum_nonce: u64,
    queued: &[AccountTx],
) -> Result<Option<String>, String> {
    let Some(raw) = account.state().settlement_workspace() else {
        return Ok(None);
    };
    let workspace = workspace_view(raw)?;
    Ok((field(workspace.fields, "nonceAtSign").is_none()
        && queued
            .iter()
            .any(|tx| is_stale_hanko(tx, &workspace, minimum_nonce)))
    .then(|| workspace.workspace_hash.to_ascii_lowercase()))
}

fn is_stale_hanko(tx: &AccountTx, workspace: &WorkspaceView<'_>, minimum_nonce: u64) -> bool {
    hanko_nonce_for(tx, workspace).is_some_and(|nonce| nonce != minimum_nonce)
}

pub(crate) fn drop_stale_hankos(
    account: &AccountReplica,
    minimum_nonce: u64,
    queued: &mut Vec<AccountTx>,
) -> Result<bool, String> {
    let active_workspace = match account.state().settlement_workspace() {
        Some(value) => {
            let workspace = workspace_view(value)?;
            let expected_nonce = match field(workspace.fields, "nonceAtSign") {
                Some(raw) => positive_safe_number(raw, "SETTLEMENT_SIGNED_NONCE")?,
                None => minimum_nonce,
            };
            Some((workspace, expected_nonce))
        }
        None => None,
    };
    let before = queued.len();
    queued.retain(|tx| {
        if !is_settlement_hanko(tx) {
            return true;
        }
        let Some((workspace, expected_nonce)) = active_workspace.as_ref() else {
            return false;
        };
        hanko_nonce_for(tx, workspace) == Some(*expected_nonce)
    });
    Ok(before != queued.len())
}

/// Consume one finalized Depository settlement against the exact signed
/// workspace already committed by Account consensus.  The returned effect is
/// replica-envelope work (proof/Hanko authority), not another stored state:
/// the AccountConsensus caller consumes it before it publishes the candidate.
pub(crate) fn apply_finalized_account_settlement(
    account: &mut AccountReplica,
    finalized_nonce: u64,
) -> Result<Option<crate::tx::apply_types::AccountConsensusEffect>, String> {
    let Some(stored) = account.state().settlement_workspace().cloned() else {
        return Ok(None);
    };
    let workspace = workspace_view(&stored)?;
    if !is_signed(workspace.fields) {
        clear_finalized_workspace(account, &workspace)?;
        return Ok(None);
    }
    let signed_nonce = positive_safe_number(
        required(workspace.fields, "nonceAtSign")?,
        "SETTLEMENT_SIGNED_NONCE_MISSING",
    )?;
    if finalized_nonce < signed_nonce {
        return Ok(None);
    }
    if finalized_nonce > signed_nonce {
        clear_finalized_workspace(account, &workspace)?;
        return Ok(None);
    }
    let proof = object(
        required(workspace.fields, "postSettlementDisputeProof")?,
        "POST_SETTLEMENT_PROOF_MISSING",
    )?;
    let (local, counterparty) = post_settlement_halves(account, proof)?;
    let proof_nonce = local.nonce;
    if proof_nonce != signed_nonce.saturating_add(1) {
        return Err(format!(
            "POST_SETTLEMENT_PROOF_NONCE_MISMATCH:{proof_nonce}:{}",
            signed_nonce.saturating_add(1)
        ));
    }
    let transformer = account
        .clause_evaluator()
        .ok_or("SETTLEMENT_CLAUSE_EVALUATOR_MISSING")?;
    let finalized_body =
        crate::proof_body_hash(account, transformer).map_err(|error| error.to_string())?;
    if finalized_body != local.proof_body_hash {
        return Err(format!(
            "POST_SETTLEMENT_FINALIZED_PROOF_BODY_MISMATCH:{}:{}",
            hex_hash(local.proof_body_hash),
            hex_hash(finalized_body)
        ));
    }
    // The chain needs only the settlement Hanko, so the executor can reach nonce
    // N and withhold its own half of proof N+1. That is the peer's choice, never
    // a halt here: the proofs travel as they are and only an existing half is
    // installed. A side left with a proof at or below N then refuses peer frames
    // until one carries a fresh dispute Hanko.
    clear_finalized_workspace(account, &workspace)?;
    Ok(Some(
        crate::tx::apply_types::AccountConsensusEffect::ActivatePostSettlementProof {
            local,
            counterparty: Box::new(counterparty),
            next_proof_nonce: proof_nonce
                .saturating_add(1)
                .max(finalized_nonce.saturating_add(1)),
        },
    ))
}

/// Our own and the peer's half of the proof that follows a signed settlement.
fn post_settlement_halves(
    account: &AccountReplica,
    proof: &[(String, CanonicalValue)],
) -> Result<(crate::DisputeDraft, crate::CounterpartyDispute), String> {
    let nonce = positive_safe_number(
        required(proof, "nonce")?,
        "POST_SETTLEMENT_PROOF_NONCE_MISMATCH",
    )?;
    let hash = decode_hash(
        optional_nonempty_string(proof, "disputeHash")
            .ok_or("POST_SETTLEMENT_DISPUTE_HASH_MISSING")?,
    )?;
    let proof_body_hash = decode_hash(
        optional_nonempty_string(proof, "proofBodyHash")
            .ok_or("POST_SETTLEMENT_PROOF_BODY_HASH_MISSING")?,
    )?;
    let proposer_is_left = boolean(
        required(proof, "proposerIsLeft")?,
        "POST_SETTLEMENT_PROPOSER_INVALID",
    )?;
    let half = |side: Side| {
        optional_nonempty_string(proof, side_hanko(side))
            .map(decode_hanko)
            .transpose()
    };
    let local = crate::DisputeDraft {
        hanko: half(account.owner_side())?,
        hash,
        proof_body_hash,
        nonce,
        proposer_is_left,
    };
    let counterparty = crate::CounterpartyDispute {
        hanko: half(account.owner_side().opposite())?,
        hash,
        proof_body_hash,
        nonce,
        proposer_is_left,
    };
    Ok((local, counterparty))
}

/// The peer's half of the proof that follows a signed settlement, before the chain mined it.
pub(crate) fn pending_post_settlement_dispute(
    account: &AccountReplica,
) -> Result<Option<crate::CounterpartyDispute>, String> {
    let Some(CanonicalValue::Object(workspace)) = account.state().settlement_workspace() else {
        return Ok(None);
    };
    let Some(CanonicalValue::Object(proof)) = field(workspace, "postSettlementDisputeProof") else {
        return Ok(None);
    };
    let (_, counterparty) = post_settlement_halves(account, proof)?;
    Ok(counterparty.hanko.is_some().then_some(counterparty))
}

fn clear_finalized_workspace(
    account: &mut AccountReplica,
    workspace: &WorkspaceView<'_>,
) -> Result<(), String> {
    let mut planned = BTreeMap::new();
    if workspace.status != "submitted" {
        plan_hold_release(account, workspace, &mut planned)?;
    }
    publish_deltas(account, planned)?;
    account.state_mut().clear_settlement_workspace();
    Ok(())
}

fn apply_upsert(
    account: &mut AccountReplica,
    fields: &[(String, CanonicalValue)],
    proposer: Side,
    timestamp: u64,
) -> Result<String, String> {
    let revision = positive_safe_number(
        required(fields, "revision")?,
        "SETTLEMENT_WORKSPACE_VERSION_INVALID",
    )?;
    let ops_value = required(fields, "ops")?;
    let ops = array(ops_value, "SETTLEMENT_WORKSPACE_OPS_EMPTY")?;
    if ops.is_empty() {
        return Err("SETTLEMENT_WORKSPACE_OPS_EMPTY".into());
    }
    let executor = boolean(
        required(fields, "executorIsLeft")?,
        "SETTLEMENT_WORKSPACE_EXECUTOR_INVALID",
    )?;
    let memo = optional_string(fields, "memo", "SETTLEMENT_WORKSPACE_MEMO_INVALID")?;
    let current = account.state().settlement_workspace().cloned();
    validate_upsert_predecessor(account, current.as_ref(), fields, revision)?;
    let compiled = compile_ops(ops, proposer == Side::Left)?;
    // Reject impossible peer withdrawals before publishing a workspace that
    // deferred Entity auto-approval would otherwise attempt to sign.
    for diff in &compiled.diffs {
        project_delta(account, diff)?;
    }
    let workspace = unsigned_workspace(
        account,
        revision,
        ops_value.clone(),
        proposer == Side::Left,
        executor,
        memo,
        current.as_ref(),
        timestamp,
    )?;
    let mut planned = BTreeMap::new();
    if let Some(previous) = current.as_ref() {
        plan_hold_release(account, &workspace_view(previous)?, &mut planned)?;
    }
    // Commit the token footprint before a Hanko can escape. A later older
    // dispute may clear the workspace while its higher-nonce signature remains
    // executable; canonical zero rows keep that future exit budget reserved.
    for token in compiled
        .diffs
        .iter()
        .map(|diff| diff.token_id)
        .chain(compiled.forgive.iter().map(|fg| fg.token_id))
    {
        if account.state().delta(token).is_none() {
            planned.insert(
                token,
                account
                    .state()
                    .delta_or_zero(token)
                    .map_err(|error| error.to_string())?,
            );
        }
    }
    plan_hold_add(account, &compiled.diffs, &mut planned)?;
    publish_deltas(account, planned)?;
    account.state_mut().set_settlement_workspace(workspace);
    Ok(format!("Settlement workspace v{revision} committed"))
}

fn apply_hanko(
    account: &mut AccountReplica,
    fields: &[(String, CanonicalValue)],
    proposer: Side,
    context: &AccountExecutionContext,
) -> Result<String, AccountRejection> {
    let binding = context
        .settlement
        .as_ref()
        .ok_or("SETTLEMENT_HANKO_CONTEXT_MISSING")?;
    let stored = account
        .state()
        .settlement_workspace()
        .cloned()
        .ok_or("SETTLEMENT_WORKSPACE_MISSING")?;
    let workspace = current_workspace(account, &stored, fields)?;
    if workspace.status == "submitted" {
        return Err("SETTLEMENT_HANKO_SUBMITTED_FORBIDDEN".into());
    }
    let settlement_nonce = positive_safe_number(
        required(fields, "settlementNonce")?,
        "SETTLEMENT_HANKO_NONCE_INVALID",
    )?;
    assert_settlement_nonce(account, &workspace, settlement_nonce, binding)?;
    let compiled = compile_ops(workspace.ops, workspace.last_modified_by_left)?;
    let expected_settlement_hash = settlement_hash(account, &compiled, settlement_nonce)?;
    let releases = field(fields, "settlementHash").is_some();
    if let Some(supplied) =
        optional_string_ref(fields, "settlementHash", "SETTLEMENT_HANKO_HASH_INVALID")?
    {
        let supplied = hex32(supplied, "SETTLEMENT_HANKO_HASH_INVALID")?;
        if supplied != expected_settlement_hash {
            return Err(format!(
                "SETTLEMENT_HANKO_HASH_MISMATCH:{supplied}:{expected_settlement_hash}"
            )
            .into());
        }
        if !nonexecutor_may_release(&workspace, proposer)? {
            return Err("SETTLEMENT_RELEASE_BEFORE_EXECUTOR_PROOF".into());
        }
    }
    if let Some(pinned) = optional_string_ref(
        workspace.fields,
        "settlementHash",
        "SETTLEMENT_HANKO_PINNED_HASH_INVALID",
    )? && pinned.to_ascii_lowercase() != expected_settlement_hash
    {
        return Err(format!(
            "SETTLEMENT_HANKO_PINNED_HASH_MISMATCH:{pinned}:{expected_settlement_hash}"
        )
        .into());
    }
    let post = object(
        required(fields, "postProof")?,
        "POST_SETTLEMENT_PROOF_INVALID",
    )?;
    let post_nonce = positive_safe_number(
        required(post, "nonce")?,
        "POST_SETTLEMENT_PROOF_NONCE_INVALID",
    )?;
    if settlement_nonce.checked_add(1) != Some(post_nonce) {
        return Err(format!(
            "POST_SETTLEMENT_PROOF_NONCE_MISMATCH:{post_nonce}:{}",
            settlement_nonce.saturating_add(1)
        )
        .into());
    }
    let proposer_is_left = boolean(
        required(post, "proposerIsLeft")?,
        "POST_SETTLEMENT_PROOF_PROPOSER_INVALID",
    )?;
    // Parity target: transition.ts prepareSettlementHanko. Honest builders
    // use the workspace's last modifier; accepting another value pinned a
    // proof the counterparty's deferred Hanko could never match, freezing the
    // Account until a dispute.
    if proposer_is_left != workspace.last_modified_by_left {
        return Err(format!(
            "POST_SETTLEMENT_PROOF_PROPOSER_MISMATCH:{proposer_is_left}:{}",
            workspace.last_modified_by_left
        )
        .into());
    }
    let proof_body_hash = projected_proof_body_hash(account, &compiled)?;
    let supplied_body = hex32(
        string(
            required(post, "proofBodyHash")?,
            "POST_SETTLEMENT_PROOF_BODY_HASH_INVALID",
        )?,
        "POST_SETTLEMENT_PROOF_BODY_HASH_INVALID",
    )?;
    let expected_body = hex_hash(proof_body_hash);
    if supplied_body != expected_body {
        return Err(format!(
            "POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH:{supplied_body}:{expected_body}"
        )
        .into());
    }
    let identity = account.state().identity();
    let expected_dispute = crate::dispute_proof_hash(
        identity.domain().chain_id(),
        identity.domain().depository_address().bytes(),
        identity.left().as_bytes(),
        identity.right().as_bytes(),
        post_nonce,
        proposer_is_left,
        &proof_body_hash,
        identity.watch_seed().bytes(),
    );
    let expected_dispute_hash = hex_hash(expected_dispute);
    let supplied_dispute = hex32(
        string(
            required(post, "disputeHash")?,
            "POST_SETTLEMENT_DISPUTE_HASH_INVALID",
        )?,
        "POST_SETTLEMENT_DISPUTE_HASH_INVALID",
    )?;
    if supplied_dispute != expected_dispute_hash {
        return Err(format!(
            "POST_SETTLEMENT_DISPUTE_HASH_MISMATCH:{supplied_dispute}:{expected_dispute_hash}"
        )
        .into());
    }
    assert_pinned_post_proof(
        &workspace,
        post_nonce,
        &expected_body,
        &expected_dispute_hash,
        proposer_is_left,
    )?;
    let source = account.state().identity().entity(proposer);
    let post_hanko_text = exact_hanko_text(post, "hanko", "POST_SETTLEMENT_PROOF_HANKO_MISSING")?;
    let post_hanko = decode_hanko(post_hanko_text)?;
    if binding.replays_own_proposal {
        verify_saved_hanko(&post_hanko, &expected_dispute, source.as_bytes())
    } else {
        verify_dispute_hanko_with_authority(
            &post_hanko,
            &expected_dispute,
            source.as_bytes(),
            binding.proposer_board_authority.as_ref(),
            context.committed_timestamp,
            true,
        )
        .map(|_| ())
    }
    .map_err(|_| "POST_SETTLEMENT_PROOF_HANKO_INVALID".to_string())?;
    if !releases && field(fields, "settlementHanko").is_some() {
        return Err("SETTLEMENT_HANKO_WITHOUT_HASH".into());
    }
    let settlement_hanko_text = releases
        .then(|| {
            exact_hanko_text(
                fields,
                "settlementHanko",
                "SETTLEMENT_NONEXECUTOR_HANKO_MISSING",
            )
        })
        .transpose()?;
    if let Some(text) = settlement_hanko_text {
        let hanko = decode_hanko(text)?;
        let digest = decode_hash(&expected_settlement_hash)?;
        if binding.replays_own_proposal {
            verify_saved_hanko(&hanko, &digest, source.as_bytes())
        } else {
            verify_frame_hanko_with_authority(
                &hanko,
                &digest,
                source.as_bytes(),
                binding.proposer_board_authority.as_ref(),
            )
        }
        .map_err(|_| "SETTLEMENT_NONEXECUTOR_HANKO_INVALID".to_string())?;
    }
    let next = commit_hanko(
        &workspace,
        proposer,
        context.committed_timestamp,
        settlement_nonce,
        &compiled,
        &expected_settlement_hash,
        &expected_body,
        &expected_dispute_hash,
        post_nonce,
        proposer_is_left,
        post_hanko_text,
        settlement_hanko_text,
    )?;
    account.state_mut().set_settlement_workspace(next);
    Ok(format!(
        "Settlement workspace v{} Hanko attached",
        workspace.revision
    ))
}

impl crate::SettlementExecutionContext {
    /// Signing our proposal moved the proof cursors past the nonce its settlement Hanko used, and a
    /// refusal may have moved them again. A replay of the signed proposal starts below that nonce.
    /// Parity: TS `rewindOwnProposalProofCursors`.
    pub(crate) fn before_own_proposal(mut self, txs: &[crate::AccountTx]) -> Self {
        self.replays_own_proposal = true;
        first_settlement_hanko_nonce(txs).map_or(self, |nonce| self.rewound_to(nonce))
    }

    /// The frame of LEFT that beats ours was signed before LEFT saw ours, so LEFT numbered its
    /// settlement from what both had agreed. RIGHT judges that number by its cursors from before its
    /// own losing frame: the first number that frame used. If RIGHT has signed another proof since,
    /// a refusal, nothing is turned back.
    /// Parity: TS `rewindLosingProposalProofCursors`.
    pub(crate) fn before_losing_proposal(
        self,
        txs: &[crate::AccountTx],
        signed: &crate::DisputeDraft,
        last_signed: Option<&crate::DisputeDraft>,
    ) -> Self {
        if last_signed.is_none_or(|last| last.hash != signed.hash) {
            return self;
        }
        let settlement = first_settlement_hanko_nonce(txs);
        self.rewound_to(settlement.map_or(signed.nonce, |nonce| nonce.min(signed.nonce)))
    }

    /// Makes `nonce` the first one that this side has not used.
    fn rewound_to(mut self, nonce: u64) -> Self {
        self.next_proof_nonce = self.next_proof_nonce.min(nonce);
        self.current_dispute_proof_nonce = self
            .current_dispute_proof_nonce
            .map(|current| current.min(nonce - 1));
        self
    }
}

fn first_settlement_hanko_nonce(txs: &[crate::AccountTx]) -> Option<u64> {
    txs.iter().find_map(|tx| match tx {
        crate::AccountTx::SettleTransition {
            data: CanonicalValue::Object(fields),
        } if matches!(field(fields, "kind"), Some(CanonicalValue::String(kind)) if kind == "hanko") => {
            positive_safe_number(field(fields, "settlementNonce")?, "").ok()
        }
        _ => None,
    })
}

fn assert_settlement_nonce(
    account: &AccountReplica,
    workspace: &WorkspaceView<'_>,
    supplied: u64,
    binding: &crate::SettlementExecutionContext,
) -> Result<(), AccountRejection> {
    if let Some(pinned) = field(workspace.fields, "nonceAtSign") {
        let pinned = positive_safe_number(pinned, "SETTLEMENT_HANKO_NONCE_INVALID")?;
        return if pinned == supplied {
            Ok(())
        } else {
            Err(AccountRejection::SettlementHankoNonce {
                message: format!("SETTLEMENT_HANKO_NONCE_MISMATCH:{pinned}:{supplied}"),
                supplied,
                required: pinned,
                account_basis: false,
            })
        };
    }
    let required = minimum_settlement_nonce(account, binding);
    if supplied != required {
        return Err(AccountRejection::SettlementHankoNonce {
            message: format!(
                "SETTLEMENT_HANKO_NONCE_MISMATCH:{supplied}:{required}:j={}:next={}:local={}:peer={}",
                account.state().j_nonce(),
                binding.next_proof_nonce,
                binding.current_dispute_proof_nonce.unwrap_or(0),
                binding.counterparty_dispute_proof_nonce.unwrap_or(0),
            ),
            supplied,
            required,
            account_basis: true,
        });
    }
    Ok(())
}

/// Parity target: `getMinimumSafeSettlementNonce`
/// (core/protocol/settlement/operations.ts).
pub(crate) fn minimum_settlement_nonce(
    account: &AccountReplica,
    binding: &crate::SettlementExecutionContext,
) -> u64 {
    [
        account.state().j_nonce(),
        binding.current_dispute_proof_nonce.unwrap_or(0),
        binding.counterparty_dispute_proof_nonce.unwrap_or(0),
    ]
    .into_iter()
    .map(|nonce| nonce.saturating_add(1))
    .fold(binding.next_proof_nonce, u64::max)
}

const fn side_hanko(side: Side) -> &'static str {
    match side {
        Side::Left => "leftHanko",
        Side::Right => "rightHanko",
    }
}

fn post_proof_hanko<'a>(
    workspace: &WorkspaceView<'a>,
    side: Side,
) -> Result<Option<&'a str>, String> {
    Ok(
        match field(workspace.fields, "postSettlementDisputeProof") {
            Some(proof) => optional_nonempty_string(
                object(proof, "POST_SETTLEMENT_PROOF_INVALID")?,
                side_hanko(side),
            ),
            None => None,
        },
    )
}

/// Every Hanko was verified when it came in. One that is present and no longer decodes is damage,
/// not a retired board; whether one may be absent is for the phase to say.
/// TS `assertSettlementHankosDecode`.
fn assert_hankos_decode(workspace: &WorkspaceView<'_>) -> Result<(), String> {
    let proof = match field(workspace.fields, "postSettlementDisputeProof") {
        Some(proof) => object(proof, "POST_SETTLEMENT_PROOF_INVALID")?,
        None => &[],
    };
    for fields in [workspace.fields, proof] {
        for side in [Side::Left, Side::Right] {
            let text = optional_string_ref(fields, side_hanko(side), "SETTLEMENT_HANKO_INVALID")?;
            if let Some(text) = text {
                xln_rscore_hanko::decode_hanko_envelope(&decode_hanko(text)?)
                    .map_err(|error| format!("SETTLEMENT_HANKO_INVALID:{error}"))?;
            }
        }
    }
    Ok(())
}

/// The executor can broadcast as soon as it holds the peer's settlement Hanko,
/// and the settlement voids every older dispute proof. The peer therefore hands
/// it over only after Account consensus pinned the executor's new proof;
/// otherwise an executor that then falls silent leaves the peer with no exit.
///
/// Parity target: `nonexecutorMayRelease`
/// (core/account/tx/handlers/settlement/transition.ts).
fn nonexecutor_may_release(workspace: &WorkspaceView<'_>, source: Side) -> Result<bool, String> {
    let executor = workspace.executor();
    Ok(source != executor && post_proof_hanko(workspace, executor)?.is_some())
}

/// This side has handed over every Hanko that the workspace takes from it in its current phase.
/// TS `settlementSideHasSigned`.
fn side_has_signed(workspace: &WorkspaceView<'_>, side: Side) -> Result<bool, String> {
    Ok(post_proof_hanko(workspace, side)?.is_some()
        && (!nonexecutor_may_release(workspace, side)?
            || optional_nonempty_string(workspace.fields, side_hanko(side)).is_some()))
}

pub fn settlement_side_has_signed(workspace: &CanonicalValue, side: Side) -> Result<bool, String> {
    side_has_signed(&workspace_view(workspace)?, side)
}

/// Nobody has signed, so either side may still clear it. TS `isUnsignedSettlementWorkspace`.
pub fn settlement_is_unsigned(workspace: &CanonicalValue) -> Result<bool, String> {
    Ok(is_unsigned(&workspace_view(workspace)?))
}

/// Our own proof already approved this exact frozen workspace; the executor's
/// proof is what our settlement Hanko was still waiting for.
pub fn settlement_release_due(workspace: &CanonicalValue, local: Side) -> Result<bool, String> {
    let workspace = workspace_view(workspace)?;
    Ok(post_proof_hanko(&workspace, local)?.is_some()
        && nonexecutor_may_release(&workspace, local)?
        && optional_nonempty_string(workspace.fields, side_hanko(local)).is_none())
}

fn project_delta(account: &AccountReplica, diff: &OpDiff) -> Result<crate::Delta, String> {
    let mut delta = account
        .state()
        .delta_or_zero(diff.token_id)
        .map_err(|error| error.to_string())?;
    let collateral = delta.collateral() + &diff.collateral;
    let ondelta = delta.ondelta() + &diff.ondelta;
    if collateral < BigInt::from(0) || collateral > crate::state::delta::uint_max(256) {
        return Err(format!(
            "SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token={}",
            diff.token_id.get()
        ));
    }
    let bound = BigInt::from(1) << 511usize;
    if ondelta < -&bound || ondelta >= bound {
        return Err(format!(
            "SETTLEMENT_PROJECTED_ONDELTA_RANGE:token={}",
            diff.token_id.get()
        ));
    }
    delta
        .apply_j_settlement(&collateral, &ondelta)
        .map_err(|error| error.to_string())?;
    Ok(delta)
}

fn projected_proof_body_hash(
    account: &AccountReplica,
    compiled: &CompiledOps,
) -> Result<[u8; 32], String> {
    let transformer = account
        .clause_evaluator()
        .ok_or("SETTLEMENT_CLAUSE_EVALUATOR_MISSING")?;
    let mut projected = account.clone();
    for diff in &compiled.diffs {
        let delta = project_delta(&projected, diff)?;
        projected
            .state_mut()
            .put_delta(delta)
            .map_err(|error| error.to_string())?;
    }
    for fg in &compiled.forgive {
        if projected.state().delta(fg.token_id).is_none() {
            let delta = projected
                .state()
                .delta_or_zero(fg.token_id)
                .map_err(|error| error.to_string())?;
            projected
                .state_mut()
                .put_delta(delta)
                .map_err(|error| error.to_string())?;
        }
    }
    crate::proof_body_hash(&projected, transformer).map_err(|error| error.to_string())
}

fn abi_u256(value: &BigInt) -> Result<[u8; 32], String> {
    let (sign, bytes) = value.to_bytes_be();
    if sign == num_bigint::Sign::Minus || bytes.len() > 32 {
        return Err("SETTLEMENT_FORGIVENESS_CREATED_SEQ_INVALID".into());
    }
    let mut word = [0; 32];
    word[32 - bytes.len()..].copy_from_slice(&bytes);
    Ok(word)
}

fn settlement_hash(
    account: &AccountReplica,
    compiled: &CompiledOps,
    nonce: u64,
) -> Result<String, String> {
    let identity = account.state().identity();
    let head_size = 7 * 32;
    let account_key_size = 32 + 64;
    let diffs_size = 32 + compiled.diffs.len() * 9 * 32;
    let mut encoded = Vec::with_capacity(
        head_size + account_key_size + diffs_size + 32 + compiled.forgive.len() * 4 * 32,
    );
    encoded.extend_from_slice(&abi_u64(0));
    encoded.extend_from_slice(&abi_u64(identity.domain().chain_id()));
    encoded.extend_from_slice(&abi_address(identity.domain().depository_address().bytes()));
    encoded.extend_from_slice(&abi_u64(head_size as u64));
    encoded.extend_from_slice(&abi_u64(nonce));
    encoded.extend_from_slice(&abi_u64((head_size + account_key_size) as u64));
    encoded.extend_from_slice(&abi_u64((head_size + account_key_size + diffs_size) as u64));
    encoded.extend_from_slice(&abi_u64(64));
    encoded.extend_from_slice(identity.left().as_bytes());
    encoded.extend_from_slice(identity.right().as_bytes());
    encoded.extend_from_slice(&abi_u64(compiled.diffs.len() as u64));
    for diff in &compiled.diffs {
        encoded.extend_from_slice(&abi_u64(u64::from(diff.token_id.get())));
        encoded.extend_from_slice(&abi_movement(&diff.left)?);
        encoded.extend_from_slice(&abi_movement(&diff.right)?);
        encoded.extend_from_slice(&abi_movement(&diff.collateral)?);
        encoded.extend_from_slice(&abi_movement(&diff.ondelta)?);
    }
    encoded.extend_from_slice(&abi_u64(compiled.forgive.len() as u64));
    for fg in &compiled.forgive {
        encoded.extend_from_slice(&abi_u64(u64::from(fg.left_is_debtor)));
        encoded.extend_from_slice(&abi_u64(u64::from(fg.token_id.get())));
        encoded.extend_from_slice(&abi_u64(fg.debt_index));
        encoded.extend_from_slice(&abi_u256(&fg.created_seq)?);
    }
    Ok(hex_hash(Keccak256::digest(encoded).into()))
}

#[allow(clippy::too_many_arguments)]
fn commit_hanko(
    workspace: &WorkspaceView<'_>,
    proposer: Side,
    timestamp: u64,
    settlement_nonce: u64,
    compiled: &CompiledOps,
    settlement_hash: &str,
    proof_body_hash: &str,
    dispute_hash: &str,
    post_nonce: u64,
    proposer_is_left: bool,
    post_hanko: &str,
    settlement_hanko: Option<&str>,
) -> Result<CanonicalValue, String> {
    let prior_post = field(workspace.fields, "postSettlementDisputeProof")
        .map(|value| object(value, "POST_SETTLEMENT_PROOF_PIN_MISMATCH"))
        .transpose()?;
    let post_side = side_hanko(proposer);
    assert_same_hanko(
        prior_post.and_then(|proof| optional_nonempty_string(proof, post_side)),
        post_hanko,
        "POST_SETTLEMENT_PROOF_EQUIVOCATION",
    )?;
    let settlement_side = side_hanko(proposer);
    if let Some(hanko) = settlement_hanko {
        assert_same_hanko(
            optional_nonempty_string(workspace.fields, settlement_side),
            hanko,
            "SETTLEMENT_HANKO_EQUIVOCATION",
        )?;
    }
    let mut post_fields = vec![
        (
            "disputeHash".into(),
            CanonicalValue::String(dispute_hash.into()),
        ),
        (
            "proofBodyHash".into(),
            CanonicalValue::String(proof_body_hash.into()),
        ),
        ("nonce".into(), number(post_nonce)?),
        (
            "proposerIsLeft".into(),
            CanonicalValue::Bool(proposer_is_left),
        ),
    ];
    for side in ["leftHanko", "rightHanko"] {
        if let Some(hanko) = prior_post.and_then(|proof| optional_nonempty_string(proof, side)) {
            post_fields.push((side.into(), CanonicalValue::String(hanko.into())));
        }
    }
    if let Some(value) = field_mut(&mut post_fields, post_side) {
        *value = CanonicalValue::String(post_hanko.into());
    } else {
        post_fields.push((post_side.into(), CanonicalValue::String(post_hanko.into())));
    }
    let compiled_diffs = CanonicalValue::Array(
        compiled
            .diffs
            .iter()
            .map(canonical_diff)
            .collect::<Result<_, _>>()?,
    );
    let forgive = CanonicalValue::Array(
        compiled
            .forgive
            .iter()
            .map(|fg| -> Result<CanonicalValue, String> {
                Ok(CanonicalValue::Object(vec![
                    (
                        "leftIsDebtor".into(),
                        CanonicalValue::Bool(fg.left_is_debtor),
                    ),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u16(fg.token_id.get())),
                    ),
                    ("debtIndex".into(), number(fg.debt_index)?),
                    (
                        "createdSeq".into(),
                        CanonicalValue::BigInt(fg.created_seq.clone()),
                    ),
                ]))
            })
            .collect::<Result<_, _>>()?,
    );
    let mut replacements = vec![
        ("compiledDiffs", compiled_diffs),
        ("compiledForgiveDebts", forgive),
        ("nonceAtSign", number(settlement_nonce)?),
        (
            "settlementHash",
            CanonicalValue::String(settlement_hash.into()),
        ),
        (
            "postSettlementDisputeProof",
            CanonicalValue::Object(post_fields.clone()),
        ),
        ("lastUpdatedAt", number(timestamp)?),
    ];
    if let Some(hanko) = settlement_hanko {
        replacements.push((settlement_side, CanonicalValue::String(hanko.into())));
    }
    let nonexecutor_side = side_hanko(workspace.executor().opposite());
    let has_nonexecutor = replacements.iter().any(|(key, value)| {
        *key == nonexecutor_side
            && matches!(value, CanonicalValue::String(text) if !text.is_empty())
    }) || optional_nonempty_string(workspace.fields, nonexecutor_side)
        .is_some();
    let post_left = optional_nonempty_string(&post_fields, "leftHanko").is_some();
    let post_right = optional_nonempty_string(&post_fields, "rightHanko").is_some();
    replacements.push((
        "status",
        CanonicalValue::String(
            if has_nonexecutor && post_left && post_right {
                "ready_to_submit"
            } else {
                "awaiting_counterparty"
            }
            .into(),
        ),
    ));
    Ok(replace_fields(workspace.fields, &replacements))
}

fn assert_pinned_post_proof(
    workspace: &WorkspaceView<'_>,
    nonce: u64,
    body: &str,
    dispute: &str,
    proposer_is_left: bool,
) -> Result<(), String> {
    let Some(value) = field(workspace.fields, "postSettlementDisputeProof") else {
        return Ok(());
    };
    let proof = object(value, "POST_SETTLEMENT_PROOF_PIN_MISMATCH")?;
    let exact = safe_number(
        required(proof, "nonce")?,
        "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
    )? == nonce
        && hex32(
            string(
                required(proof, "proofBodyHash")?,
                "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
            )?,
            "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
        )? == body
        && hex32(
            string(
                required(proof, "disputeHash")?,
                "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
            )?,
            "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
        )? == dispute
        && boolean(
            required(proof, "proposerIsLeft")?,
            "POST_SETTLEMENT_PROOF_PIN_MISMATCH",
        )? == proposer_is_left;
    if exact {
        Ok(())
    } else {
        Err("POST_SETTLEMENT_PROOF_PIN_MISMATCH".into())
    }
}

fn canonical_diff(diff: &OpDiff) -> Result<CanonicalValue, String> {
    Ok(CanonicalValue::Object(vec![
        (
            "tokenId".into(),
            CanonicalValue::Number(CanonicalNumber::from_u16(diff.token_id.get())),
        ),
        ("leftDiff".into(), CanonicalValue::BigInt(diff.left.clone())),
        (
            "rightDiff".into(),
            CanonicalValue::BigInt(diff.right.clone()),
        ),
        (
            "collateralDiff".into(),
            CanonicalValue::BigInt(diff.collateral.clone()),
        ),
        (
            "ondeltaDiff".into(),
            CanonicalValue::BigInt(diff.ondelta.clone()),
        ),
    ]))
}

fn assert_same_hanko(existing: Option<&str>, supplied: &str, error: &str) -> Result<(), String> {
    if existing.is_some_and(|value| value != supplied) {
        Err(error.into())
    } else {
        Ok(())
    }
}

fn exact_hanko_text<'a>(
    fields: &'a [(String, CanonicalValue)],
    key: &str,
    error: &str,
) -> Result<&'a str, String> {
    let value = optional_nonempty_string(fields, key).ok_or(error)?;
    if value == "0x" {
        return Err(error.into());
    }
    decode_hanko(value).map(|_| value).map_err(|_| error.into())
}

fn decode_hanko(value: &str) -> Result<Vec<u8>, String> {
    decode_canonical_hex_bytes(value)
        .filter(|bytes| !bytes.is_empty())
        .ok_or_else(|| "SETTLEMENT_HANKO_HEX_INVALID".into())
}

fn decode_hash(value: &str) -> Result<[u8; 32], String> {
    decode_hex_array_ascii(value).ok_or_else(|| "SETTLEMENT_HASH_LENGTH_INVALID".into())
}

fn abi_u64(value: u64) -> [u8; 32] {
    let mut word = [0; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

fn abi_address(value: &[u8; 20]) -> [u8; 32] {
    let mut word = [0; 32];
    word[12..].copy_from_slice(value);
    word
}

fn abi_movement(value: &BigInt) -> Result<[u8; 64], String> {
    // The signer authorizes one full uint256 movement with an explicit sign.
    // Magnitude bytes never truncate; zero always has the false sign bit.
    let (sign, bytes) = value.to_bytes_be();
    if bytes.len() > 32 {
        return Err("SETTLEMENT_SIGNED_AMOUNT_RANGE".into());
    }
    let mut words = [0; 64];
    words[..32].copy_from_slice(&abi_u64(u64::from(sign == num_bigint::Sign::Minus)));
    words[64 - bytes.len()..].copy_from_slice(&bytes);
    Ok(words)
}

fn apply_submit(
    account: &mut AccountReplica,
    fields: &[(String, CanonicalValue)],
    proposer: Side,
    timestamp: u64,
) -> Result<String, String> {
    let stored = account
        .state()
        .settlement_workspace()
        .cloned()
        .ok_or("SETTLEMENT_WORKSPACE_MISSING")?;
    let current = current_workspace(account, &stored, fields)?;
    if current.status == "submitted" {
        return Err("SETTLEMENT_WORKSPACE_ALREADY_SUBMITTED".into());
    }
    if (proposer == Side::Left) != current.executor_is_left {
        return Err("SETTLEMENT_SUBMIT_EXECUTOR_MISMATCH".into());
    }
    let counterparty_hanko = if proposer == Side::Left {
        "rightHanko"
    } else {
        "leftHanko"
    };
    if optional_nonempty_string(current.fields, counterparty_hanko).is_none() {
        return Err("SETTLEMENT_SUBMIT_COUNTERPARTY_HANKO_MISSING".into());
    }
    let proof = field(current.fields, "postSettlementDisputeProof")
        .and_then(|value| object(value, "SETTLEMENT_SUBMIT_POST_PROOF_INCOMPLETE").ok());
    if current.status != "ready_to_submit"
        || proof
            .and_then(|value| optional_nonempty_string(value, "leftHanko"))
            .is_none()
        || proof
            .and_then(|value| optional_nonempty_string(value, "rightHanko"))
            .is_none()
    {
        return Err("SETTLEMENT_SUBMIT_POST_PROOF_INCOMPLETE".into());
    }
    let mut planned = BTreeMap::new();
    plan_hold_release(account, &current, &mut planned)?;
    let submitted = replace_fields(
        current.fields,
        &[
            ("status", CanonicalValue::String("submitted".into())),
            ("lastUpdatedAt", number(timestamp)?),
        ],
    );
    publish_deltas(account, planned)?;
    account.state_mut().set_settlement_workspace(submitted);
    Ok(format!(
        "Settlement workspace v{} submitted",
        current.revision
    ))
}

fn apply_clear(
    account: &mut AccountReplica,
    fields: &[(String, CanonicalValue)],
) -> Result<String, String> {
    let stored = account
        .state()
        .settlement_workspace()
        .cloned()
        .ok_or("SETTLEMENT_WORKSPACE_MISSING")?;
    let current = current_workspace(account, &stored, fields)?;
    if current.status == "submitted" {
        return Err("SETTLEMENT_CLEAR_SUBMITTED_FORBIDDEN".into());
    }
    if !is_unsigned(&current) {
        return Err("SETTLEMENT_CLEAR_SIGNED_FORBIDDEN".into());
    }
    let mut planned = BTreeMap::new();
    plan_hold_release(account, &current, &mut planned)?;
    publish_deltas(account, planned)?;
    account.state_mut().clear_settlement_workspace();
    Ok(format!(
        "Settlement workspace v{} cleared",
        current.revision
    ))
}

fn validate_upsert_predecessor(
    account: &AccountReplica,
    current: Option<&CanonicalValue>,
    fields: &[(String, CanonicalValue)],
    revision: u64,
) -> Result<(), String> {
    if revision == 1 {
        if current.is_some() {
            return Err("SETTLEMENT_WORKSPACE_ALREADY_EXISTS".into());
        }
        if field(fields, "previousWorkspaceHash").is_some() {
            return Err("SETTLEMENT_WORKSPACE_PREVIOUS_HASH_UNEXPECTED".into());
        }
        return Ok(());
    }
    let current = current.ok_or("SETTLEMENT_WORKSPACE_PREVIOUS_MISSING")?;
    let view = workspace_view(current)?;
    if !is_unsigned(&view) {
        return Err("SETTLEMENT_WORKSPACE_SIGNED_UPDATE_FORBIDDEN".into());
    }
    if view.revision.checked_add(1) != Some(revision) {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_NON_CONTIGUOUS_VERSION:{}:{revision}",
            view.revision
        ));
    }
    let current_hash = assert_workspace_hash(account, &view)?;
    let previous = hex32(
        string(
            required(fields, "previousWorkspaceHash")?,
            "SETTLEMENT_WORKSPACE_PREVIOUS_HASH_INVALID",
        )?,
        "SETTLEMENT_WORKSPACE_PREVIOUS_HASH_INVALID",
    )?;
    if current_hash != previous {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_PREVIOUS_HASH_MISMATCH:{current_hash}:{previous}"
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn unsigned_workspace(
    account: &AccountReplica,
    revision: u64,
    ops: CanonicalValue,
    last_modified_by_left: bool,
    executor_is_left: bool,
    memo: Option<String>,
    current: Option<&CanonicalValue>,
    timestamp: u64,
) -> Result<CanonicalValue, String> {
    let created_at = current
        .map(workspace_view)
        .transpose()?
        .map_or(timestamp, |workspace| {
            number_u64(workspace.fields, "createdAt").unwrap_or(timestamp)
        });
    let mut fields = vec![
        (
            "workspaceHash".into(),
            CanonicalValue::String(String::new()),
        ),
        ("ops".into(), ops),
        (
            "lastModifiedByLeft".into(),
            CanonicalValue::Bool(last_modified_by_left),
        ),
        (
            "status".into(),
            CanonicalValue::String("awaiting_counterparty".into()),
        ),
    ];
    if let Some(memo) = memo {
        fields.push(("memo".into(), CanonicalValue::String(memo)));
    }
    fields.extend([
        ("revision".into(), number(revision)?),
        ("createdAt".into(), number(created_at)?),
        ("lastUpdatedAt".into(), number(timestamp)?),
        (
            "executorIsLeft".into(),
            CanonicalValue::Bool(executor_is_left),
        ),
    ]);
    let mut workspace = CanonicalValue::Object(fields);
    let view = workspace_view(&workspace)?;
    let hash = create_workspace_hash(account, &view)?;
    if let CanonicalValue::Object(fields) = &mut workspace {
        *field_mut(fields, "workspaceHash").expect("workspaceHash") = CanonicalValue::String(hash);
    }
    Ok(workspace)
}

fn current_workspace<'a>(
    account: &AccountReplica,
    workspace: &'a CanonicalValue,
    transition: &[(String, CanonicalValue)],
) -> Result<WorkspaceView<'a>, String> {
    let revision = positive_safe_number(
        required(transition, "revision")?,
        "SETTLEMENT_WORKSPACE_VERSION_INVALID",
    )?;
    let target = hex32(
        string(
            required(transition, "workspaceHash")?,
            "SETTLEMENT_WORKSPACE_TARGET_HASH_INVALID",
        )?,
        "SETTLEMENT_WORKSPACE_TARGET_HASH_INVALID",
    )?;
    let view = workspace_view(workspace)?;
    let current = assert_workspace_hash(account, &view)?;
    if view.revision != revision {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_VERSION_MISMATCH:{}:{revision}",
            view.revision
        ));
    }
    if current != target {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_TARGET_HASH_MISMATCH:{current}:{target}"
        ));
    }
    Ok(view)
}

fn workspace_view(value: &CanonicalValue) -> Result<WorkspaceView<'_>, String> {
    let fields = object(value, "SETTLEMENT_WORKSPACE_OBJECT_REQUIRED")?;
    let ops = array(required(fields, "ops")?, "SETTLEMENT_WORKSPACE_OPS_EMPTY")?;
    let view = WorkspaceView {
        fields,
        revision: positive_safe_number(
            required(fields, "revision")?,
            "SETTLEMENT_WORKSPACE_VERSION_INVALID",
        )?,
        workspace_hash: string(
            required(fields, "workspaceHash")?,
            "SETTLEMENT_WORKSPACE_HASH_INVALID",
        )?,
        ops,
        last_modified_by_left: boolean(
            required(fields, "lastModifiedByLeft")?,
            "SETTLEMENT_WORKSPACE_PHASE_INVALID",
        )?,
        executor_is_left: boolean(
            required(fields, "executorIsLeft")?,
            "SETTLEMENT_WORKSPACE_PHASE_INVALID",
        )?,
        status: string(
            required(fields, "status")?,
            "SETTLEMENT_WORKSPACE_PHASE_INVALID",
        )?,
        memo: optional_string_ref(fields, "memo", "SETTLEMENT_WORKSPACE_MEMO_INVALID")?,
    };
    match view.status {
        "draft" | "awaiting_counterparty" | "ready_to_submit" | "submitted" => Ok(view),
        status => Err(format!("SETTLEMENT_WORKSPACE_PHASE_INVALID:{status}")),
    }
}

/// Only this Runtime writes the stored workspace, so a broken one is a local fault and never a
/// wrong request. Returns the canonical hash, which every later comparison uses instead of the
/// stored text. TS `assertCanonicalSettlementWorkspace`.
pub fn verify_settlement_workspace(
    left_entity: &str,
    right_entity: &str,
    workspace: &CanonicalValue,
) -> Result<String, String> {
    let view = workspace_view(workspace)?;
    let stored = hex32(view.workspace_hash, "SETTLEMENT_WORKSPACE_HASH_INVALID")?;
    let expected = settlement_workspace_body_hash(
        &left_entity.to_lowercase(),
        &right_entity.to_lowercase(),
        view.revision,
        view.ops,
        view.last_modified_by_left,
        view.executor_is_left,
        view.memo,
    )?;
    if stored != expected {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_HASH_CORRUPTION:{stored}:{expected}"
        ));
    }
    Ok(expected)
}

/// A workspace read back from storage also holds every field that its phase pins, so a restored
/// Account never lacks evidence that a live one has. TS `assertSettlementWorkspacePhase`.
pub fn verify_stored_settlement_workspace(
    left_entity: &str,
    right_entity: &str,
    workspace: &CanonicalValue,
) -> Result<(), String> {
    verify_settlement_workspace(left_entity, right_entity, workspace)?;
    let view = workspace_view(workspace)?;
    let holds = |name: &str| field(view.fields, name).is_some();
    let text = |name: &str| optional_nonempty_string(view.fields, name).is_some();
    let rows = |name: &str| matches!(field(view.fields, name), Some(CanonicalValue::Array(_)));
    let pinned = rows("compiledDiffs")
        && rows("compiledForgiveDebts")
        && text("settlementHash")
        && number_u64(view.fields, "nonceAtSign").is_some_and(|nonce| nonce > 0)
        && holds("postSettlementDisputeProof");
    assert_hankos_decode(&view)?;
    let left_proof = post_proof_hanko(&view, Side::Left)?.is_some();
    let right_proof = post_proof_hanko(&view, Side::Right)?.is_some();
    // The executor never sends a settlement Hanko. The peer's comes last, and with it the workspace
    // becomes ready in the same transition.
    let peer_signed = holds(side_hanko(view.executor().opposite()));
    let executor_signed = holds(side_hanko(view.executor()));
    let unsigned = [
        "compiledDiffs",
        "compiledForgiveDebts",
        "leftHanko",
        "rightHanko",
        "settlementHash",
        "nonceAtSign",
        "postSettlementDisputeProof",
    ]
    .iter()
    .all(|name| !holds(name));
    let complete = match view.status {
        "draft" => unsigned,
        "awaiting_counterparty" => {
            unsigned || (pinned && (left_proof || right_proof) && !peer_signed && !executor_signed)
        }
        _ => pinned && left_proof && right_proof && peer_signed && !executor_signed,
    };
    if complete {
        Ok(())
    } else {
        Err(format!(
            "SETTLEMENT_WORKSPACE_PHASE_INVALID:{}",
            view.status
        ))
    }
}

fn assert_workspace_hash(
    account: &AccountReplica,
    workspace: &WorkspaceView<'_>,
) -> Result<String, String> {
    let stored = hex32(
        workspace.workspace_hash,
        "SETTLEMENT_WORKSPACE_HASH_INVALID",
    )?;
    let expected = create_workspace_hash(account, workspace)?;
    if stored != expected {
        return Err(format!(
            "SETTLEMENT_WORKSPACE_HASH_CORRUPTION:{stored}:{expected}"
        ));
    }
    Ok(expected)
}

fn create_workspace_hash(
    account: &AccountReplica,
    workspace: &WorkspaceView<'_>,
) -> Result<String, String> {
    let identity = account.state().identity();
    settlement_workspace_body_hash(
        &identity.left().to_string().to_lowercase(),
        &identity.right().to_string().to_lowercase(),
        workspace.revision,
        workspace.ops,
        workspace.last_modified_by_left,
        workspace.executor_is_left,
        workspace.memo,
    )
}

/// Canonical settlement workspace identity shared by Entity admission and the
/// Account transition.  Entity must pin continuation/deferred work before the
/// Account frame commits, so both layers call this one protocol function
/// instead of carrying a second hash implementation.
pub fn settlement_workspace_body_hash(
    left_entity: &str,
    right_entity: &str,
    revision: u64,
    ops: &[CanonicalValue],
    last_modified_by_left: bool,
    executor_is_left: bool,
    memo: Option<&str>,
) -> Result<String, String> {
    let mut body = vec![
        (
            "domain".into(),
            CanonicalValue::String(WORKSPACE_DOMAIN.into()),
        ),
        (
            "leftEntity".into(),
            CanonicalValue::String(left_entity.to_string()),
        ),
        (
            "rightEntity".into(),
            CanonicalValue::String(right_entity.to_string()),
        ),
        ("revision".into(), number(revision)?),
        ("ops".into(), CanonicalValue::Array(ops.to_vec())),
        (
            "lastModifiedByLeft".into(),
            CanonicalValue::Bool(last_modified_by_left),
        ),
        (
            "executorIsLeft".into(),
            CanonicalValue::Bool(executor_is_left),
        ),
    ];
    if let Some(memo) = memo {
        body.push(("memo".into(), CanonicalValue::String(memo.into())));
    }
    let value = encode_account_state_value(&CanonicalValue::Object(body))
        .map_err(|error| error.to_string())?;
    let key: [u8; 32] = Keccak256::digest(b"xln.settlement.workspace.body").into();
    let domain = MERKLE_LEAF_DOMAIN.as_bytes();
    let mut preimage = Vec::with_capacity(2 + domain.len() + 32 + value.len());
    preimage.extend_from_slice(&(domain.len() as u16).to_be_bytes());
    preimage.extend_from_slice(domain);
    preimage.extend_from_slice(&key);
    preimage.extend_from_slice(&value);
    Ok(hex_hash(Keccak256::digest(preimage).into()))
}

/// Validate the exact typed operation compiler without mutating an Account.
/// Entity uses this before admission because TS rejects malformed settlement
/// bodies in the Entity frame, while Account calls the same compiler again at
/// the bilateral trust boundary.
pub fn validate_settlement_ops(
    ops: &[CanonicalValue],
    proposer_is_left: bool,
) -> Result<(), String> {
    // Entity admission shares the Account upsert requirement: an empty
    // workspace cannot become a signed proposal.
    if ops.is_empty() {
        return Err("SETTLEMENT_WORKSPACE_OPS_EMPTY".into());
    }
    compile_ops(ops, proposer_is_left).map(|_| ())
}

/// Exact TypeScript `canAutoApproveWorkspace` policy. Entity calls this only
/// after the bilateral Account frame has committed the workspace body.
pub fn can_auto_approve_settlement_ops(
    ops: &[CanonicalValue],
    proposer_is_left: bool,
    viewer_is_left: bool,
) -> Result<bool, String> {
    for (index, value) in ops.iter().enumerate() {
        let fields = object(
            value,
            &format!("SETTLEMENT_WORKSPACE_OP_INVALID:index={index}"),
        )?;
        if matches!(
            string(
                required(fields, "type")?,
                &format!("SETTLEMENT_WORKSPACE_OP_INVALID:index={index}"),
            )?,
            "forgive" | "rawDiff"
        ) {
            return Ok(false);
        }
    }
    let compiled = compile_ops(ops, proposer_is_left)?;
    Ok(compiled.diffs.iter().all(|diff| {
        let reserve = if viewer_is_left {
            &diff.left
        } else {
            &diff.right
        };
        let collateral_share = if viewer_is_left {
            diff.ondelta.clone()
        } else {
            &diff.collateral - &diff.ondelta
        };
        reserve >= &BigInt::from(0) && collateral_share >= BigInt::from(0)
    }))
}

// Matches TS `deriveDelta` collateral/peer-credit partition over `total = ondelta + offdelta + shift`.
// Both sides clamp at `[0, collateral]` for physical collateral and spill any excess into peer credit.
fn side_collateral_and_peer_credit(
    collateral: &BigInt,
    ondelta: &BigInt,
    offdelta: &BigInt,
    viewer_is_left: bool,
    shift: &BigInt,
) -> (BigInt, BigInt) {
    let total = ondelta + offdelta + shift;
    let zero = BigInt::from(0);
    if viewer_is_left {
        let out_collateral = if total > zero {
            total.clone().min(collateral.clone())
        } else {
            zero.clone()
        };
        let out_peer_credit = if &total > collateral {
            total - collateral
        } else {
            zero
        };
        (out_collateral, out_peer_credit)
    } else {
        let out_collateral = if total > zero {
            if collateral > &total {
                collateral - &total
            } else {
                zero.clone()
            }
        } else {
            collateral.clone()
        };
        let out_peer_credit = if total < zero { -total } else { zero };
        (out_collateral, out_peer_credit)
    }
}

/// Full Account-aware auto-approve predicate mirroring TS `canAutoApproveWorkspace`.
pub fn can_auto_approve_settlement_workspace(
    account: &AccountReplica,
    viewer_is_left: bool,
) -> Result<bool, String> {
    let Some(workspace_value) = account.state().settlement_workspace() else {
        return Ok(false);
    };
    let view = workspace_view(workspace_value)?;
    if !can_auto_approve_settlement_ops(view.ops, view.last_modified_by_left, viewer_is_left)? {
        return Ok(false);
    }
    if account.state().has_opaque_subcontracts() {
        return Ok(false);
    }
    let compiled = compile_ops(view.ops, view.last_modified_by_left)?;
    let mut projected = account.clone();
    if view.status != "submitted" {
        let mut hold_released = BTreeMap::new();
        plan_hold_release(&projected, &view, &mut hold_released)?;
        publish_deltas(&mut projected, hold_released)?;
    }
    for diff in &compiled.diffs {
        let delta = project_delta(&projected, diff)?;
        projected
            .state_mut()
            .put_delta(delta)
            .map_err(|error| error.to_string())?;
    }
    let claims = account
        .state()
        .lending_claims()
        .map_err(|error| error.to_string())?;
    let peer_side = if viewer_is_left {
        Side::Right
    } else {
        Side::Left
    };
    let zero = BigInt::from(0);
    for diff in &compiled.diffs {
        let before = account
            .state()
            .delta_or_zero(diff.token_id)
            .map_err(|error| error.to_string())?;
        let after = projected
            .state()
            .delta(diff.token_id)
            .ok_or_else(|| format!("SETTLEMENT_PROJECTED_DELTA_MISSING:token={}", diff.token_id))?;
        let (before_coll, before_peer) = side_collateral_and_peer_credit(
            before.collateral(),
            before.ondelta(),
            before.offdelta(),
            viewer_is_left,
            &zero,
        );
        let (after_coll, after_peer) = side_collateral_and_peer_credit(
            after.collateral(),
            after.ondelta(),
            after.offdelta(),
            viewer_is_left,
            &zero,
        );
        if after_coll < before_coll || after_peer > before_peer {
            return Ok(false);
        }
        let peer_non_workspace_hold = after.hold(peer_side).clone();
        let mut peer_lending_obligation = zero.clone();
        for (_, claim) in &claims {
            if claim.token_id == u32::from(diff.token_id.get())
                && claim.creditor_is_left == viewer_is_left
            {
                peer_lending_obligation += claim.maximum();
            }
        }
        let mut peer_swap_want_obligation = zero.clone();
        for offer in account.state().swap_offers() {
            if offer.maker_is_left() == viewer_is_left
                && offer.want_token_id() == u32::from(diff.token_id.get())
            {
                peer_swap_want_obligation += offer.want_amount();
            }
        }
        let obligations_to_us = before.allowance(peer_side)
            + peer_non_workspace_hold
            + peer_lending_obligation
            + peer_swap_want_obligation;
        if obligations_to_us <= zero {
            continue;
        }
        // Check all piecewise breakpoints of side_collateral_and_peer_credit in
        // (0, obligations_to_us] so an untaken resting swapOffer want can never
        // mask an unsafe intermediate shift.
        let d_before = before.ondelta() + before.offdelta();
        let d_after = after.ondelta() + after.offdelta();
        let mut breakpoints = vec![obligations_to_us.clone()];
        let dir = if viewer_is_left { 1_i32 } else { -1_i32 };
        for target in [
            -&d_before,
            before.collateral() - &d_before,
            -&d_after,
            after.collateral() - &d_after,
        ] {
            let s = target * dir;
            if s > zero && s < obligations_to_us && !breakpoints.contains(&s) {
                breakpoints.push(s);
            }
        }
        for s in breakpoints {
            let shift = if viewer_is_left { s } else { -s };
            let (before_ob_coll, before_ob_peer) = side_collateral_and_peer_credit(
                before.collateral(),
                before.ondelta(),
                before.offdelta(),
                viewer_is_left,
                &shift,
            );
            let (after_ob_coll, after_ob_peer) = side_collateral_and_peer_credit(
                after.collateral(),
                after.ondelta(),
                after.offdelta(),
                viewer_is_left,
                &shift,
            );
            if after_ob_coll < before_ob_coll || after_ob_peer > before_ob_peer {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettlementHankoDraft {
    pub tx: crate::AccountTx,
    /// Set only when this step also hands the settlement to its executor.
    pub settlement_hash: Option<[u8; 32]>,
    /// Absent when the workspace already holds our proof Hanko and reuses it.
    pub dispute_hash: Option<[u8; 32]>,
    pub settlement_nonce: u64,
    pub proof_nonce: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedSettlementDiff {
    pub token_id: TokenId,
    pub left_diff: BigInt,
    pub right_diff: BigInt,
    pub collateral_diff: BigInt,
    pub ondelta_diff: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedDebtForgiveness {
    pub left_is_debtor: bool,
    pub token_id: TokenId,
    pub debt_index: u64,
    pub created_seq: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedSettlementExecution {
    pub revision: u64,
    pub workspace_hash: String,
    pub nonce: u64,
    pub diffs: Vec<PreparedSettlementDiff>,
    pub forgive_debts: Vec<PreparedDebtForgiveness>,
    pub counterparty_hanko: Vec<u8>,
    pub settlement_hash: [u8; 32],
    pub post_proof: PreparedPostProof,
}

/// The dispute proof of the state after the settlement, signed by both sides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedPostProof {
    pub dispute_hash: [u8; 32],
    pub left_hanko: Vec<u8>,
    pub right_hanko: Vec<u8>,
}

/// Why a stored workspace cannot be submitted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettlementExecutionError {
    /// A signature is still missing: only the request is wrong.
    NotReady(String),
    /// The signed evidence contradicts its own workspace: a local fault.
    Corrupt(String),
}

impl<T: Into<String>> From<T> for SettlementExecutionError {
    fn from(detail: T) -> Self {
        Self::Corrupt(detail.into())
    }
}

pub fn attach_settlement_hanko_witnesses(
    mut draft: SettlementHankoDraft,
    settlement_hanko: Option<&[u8]>,
    dispute_hanko: Option<&[u8]>,
) -> Result<crate::AccountTx, String> {
    if draft.settlement_hash.is_some() != settlement_hanko.is_some()
        || draft.dispute_hash.is_some() != dispute_hanko.is_some()
    {
        return Err("SETTLEMENT_MANIFEST_WITNESS_LAYOUT_INVALID".into());
    }
    let crate::AccountTx::SettleTransition { data } = &mut draft.tx else {
        return Err("SETTLEMENT_DRAFT_TX_INVALID".into());
    };
    let fields = match data {
        CanonicalValue::Object(fields) => fields,
        _ => return Err("SETTLEMENT_DRAFT_DATA_INVALID".into()),
    };
    if let Some(hanko) = settlement_hanko {
        fields.push((
            "settlementHanko".into(),
            CanonicalValue::String(hex_bytes(hanko)),
        ));
    }
    let post = field_mut(fields, "postProof").ok_or("SETTLEMENT_DRAFT_POST_PROOF_MISSING")?;
    let post = match post {
        CanonicalValue::Object(fields) => fields,
        _ => return Err("SETTLEMENT_DRAFT_POST_PROOF_INVALID".into()),
    };
    if let Some(hanko) = dispute_hanko {
        post.push(("hanko".into(), CanonicalValue::String(hex_bytes(hanko))));
    }
    Ok(draft.tx)
}

/// Build the unsigned local settlement-Hanko Account transaction and the exact
/// Entity-manifest digests that must authorize it. Witness bytes are attached
/// only after the containing Entity frame commits; this function never signs
/// and never mutates Account state or mempool.
pub fn build_settlement_hanko_draft(
    account: &AccountReplica,
    context: &crate::SettlementExecutionContext,
) -> Result<SettlementHankoDraft, String> {
    let stored = account
        .state()
        .settlement_workspace()
        .ok_or("SETTLEMENT_WORKSPACE_MISSING")?;
    let workspace = workspace_view(stored)?;
    if workspace.status == "submitted" {
        return Err("SETTLEMENT_HANKO_SUBMITTED_FORBIDDEN".into());
    }
    let local_side = account.owner_side();
    let existing_hanko = post_proof_hanko(&workspace, local_side)?;
    let releases = nonexecutor_may_release(&workspace, local_side)?;
    if side_has_signed(&workspace, local_side)? {
        return Err("SETTLEMENT_SIDE_HANKO_ALREADY_ATTACHED".into());
    }
    let workspace_hash = assert_workspace_hash(account, &workspace)?;
    let settlement_nonce = field(workspace.fields, "nonceAtSign")
        .map(|value| positive_safe_number(value, "SETTLEMENT_HANKO_NONCE_INVALID"))
        .transpose()?
        .unwrap_or_else(|| minimum_settlement_nonce(account, context));
    let compiled = compile_ops(workspace.ops, workspace.last_modified_by_left)?;
    let settlement_hash_text = settlement_hash(account, &compiled, settlement_nonce)?;
    let settlement_hash = decode_hash(&settlement_hash_text)?;
    if let Some(pinned) = optional_nonempty_string(workspace.fields, "settlementHash")
        && pinned.to_ascii_lowercase() != settlement_hash_text
    {
        return Err(format!(
            "SETTLEMENT_SIGNED_HASH_MISMATCH:{pinned}:{settlement_hash_text}"
        ));
    }
    let proof_body_hash = projected_proof_body_hash(account, &compiled)?;
    let proof_nonce = settlement_nonce
        .checked_add(1)
        .ok_or("POST_SETTLEMENT_PROOF_NONCE_OVERFLOW")?;
    let identity = account.state().identity();
    let dispute_hash = crate::dispute_proof_hash(
        identity.domain().chain_id(),
        identity.domain().depository_address().bytes(),
        identity.left().as_bytes(),
        identity.right().as_bytes(),
        proof_nonce,
        workspace.last_modified_by_left,
        &proof_body_hash,
        identity.watch_seed().bytes(),
    );
    assert_pinned_post_proof(
        &workspace,
        proof_nonce,
        &hex_hash(proof_body_hash),
        &hex_hash(dispute_hash),
        workspace.last_modified_by_left,
    )?;
    let mut data = vec![
        ("kind".into(), CanonicalValue::String("hanko".into())),
        ("revision".into(), number(workspace.revision)?),
        (
            "workspaceHash".into(),
            CanonicalValue::String(workspace_hash),
        ),
        ("settlementNonce".into(), number(settlement_nonce)?),
    ];
    if releases {
        data.push((
            "settlementHash".into(),
            CanonicalValue::String(settlement_hash_text),
        ));
    }
    let mut post_proof = vec![
        (
            "proofBodyHash".into(),
            CanonicalValue::String(hex_hash(proof_body_hash)),
        ),
        (
            "disputeHash".into(),
            CanonicalValue::String(hex_hash(dispute_hash)),
        ),
        ("nonce".into(), number(proof_nonce)?),
        (
            "proposerIsLeft".into(),
            CanonicalValue::Bool(workspace.last_modified_by_left),
        ),
    ];
    if let Some(hanko) = existing_hanko {
        post_proof.push(("hanko".into(), CanonicalValue::String(hanko.into())));
    }
    data.push(("postProof".into(), CanonicalValue::Object(post_proof)));
    Ok(SettlementHankoDraft {
        tx: crate::AccountTx::SettleTransition {
            data: CanonicalValue::Object(data),
        },
        settlement_hash: releases.then_some(settlement_hash),
        dispute_hash: existing_hanko.is_none().then_some(dispute_hash),
        settlement_nonce,
        proof_nonce,
    })
}

pub fn prepare_settlement_execution(
    account: &AccountReplica,
) -> Result<PreparedSettlementExecution, SettlementExecutionError> {
    let stored = account
        .state()
        .settlement_workspace()
        .ok_or("SETTLEMENT_WORKSPACE_MISSING")?;
    let workspace = workspace_view(stored)?;
    let workspace_hash = assert_workspace_hash(account, &workspace)?;
    let compiled = compile_ops(workspace.ops, workspace.last_modified_by_left)?;
    if let Some(cached) = field(workspace.fields, "compiledDiffs") {
        assert_compiled_diffs(
            array(cached, "SETTLEMENT_COMPILED_DIFFS_INVALID")?,
            &compiled,
        )?;
    }
    let nonce = positive_safe_number(
        required(workspace.fields, "nonceAtSign")?,
        "SETTLEMENT_SIGNED_NONCE_MISSING",
    )?;
    let expected_hash = settlement_hash(account, &compiled, nonce)?;
    let stored_hash = optional_nonempty_string(workspace.fields, "settlementHash")
        .ok_or("SETTLEMENT_SIGNED_HASH_MISSING")?;
    if stored_hash.to_ascii_lowercase() != expected_hash {
        return Err(
            format!("SETTLEMENT_SIGNED_HASH_MISMATCH:{stored_hash}:{expected_hash}").into(),
        );
    }
    if workspace.status != "ready_to_submit" {
        return Err(SettlementExecutionError::NotReady(format!(
            "SETTLEMENT_HANKOS_INCOMPLETE:{}",
            workspace.status
        )));
    }
    assert_hankos_decode(&workspace)?;
    let counterparty_hanko_field = if account.owner_side() == Side::Left {
        "rightHanko"
    } else {
        "leftHanko"
    };
    let counterparty_hanko = decode_hanko(exact_hanko_text(
        workspace.fields,
        counterparty_hanko_field,
        "SETTLEMENT_COUNTERPARTY_HANKO_MISSING",
    )?)?;
    let post = object(
        required(workspace.fields, "postSettlementDisputeProof")?,
        "POST_SETTLEMENT_PROOF_MISSING",
    )?;
    let post_nonce = positive_safe_number(
        required(post, "nonce")?,
        "POST_SETTLEMENT_PROOF_NONCE_MISMATCH",
    )?;
    if post_nonce != nonce.saturating_add(1) {
        return Err(format!(
            "POST_SETTLEMENT_PROOF_NONCE_MISMATCH:{post_nonce}:{}",
            nonce.saturating_add(1)
        )
        .into());
    }
    let post_hanko = |side| {
        decode_hanko(exact_hanko_text(
            post,
            side,
            "POST_SETTLEMENT_PROOF_HANKO_MISSING",
        )?)
    };
    let (left_hanko, right_hanko) = (post_hanko("leftHanko")?, post_hanko("rightHanko")?);
    let expected_body = projected_proof_body_hash(account, &compiled)?;
    let stored_body = decode_hash(
        optional_nonempty_string(post, "proofBodyHash")
            .ok_or("POST_SETTLEMENT_PROOF_BODY_HASH_MISSING")?,
    )?;
    if stored_body != expected_body {
        return Err("POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH".into());
    }
    let proposer_is_left = boolean(
        required(post, "proposerIsLeft")?,
        "POST_SETTLEMENT_PROPOSER_INVALID",
    )?;
    let identity = account.state().identity();
    let expected_dispute = crate::dispute_proof_hash(
        identity.domain().chain_id(),
        identity.domain().depository_address().bytes(),
        identity.left().as_bytes(),
        identity.right().as_bytes(),
        post_nonce,
        proposer_is_left,
        &expected_body,
        identity.watch_seed().bytes(),
    );
    let stored_dispute = decode_hash(
        optional_nonempty_string(post, "disputeHash")
            .ok_or("POST_SETTLEMENT_DISPUTE_HASH_MISSING")?,
    )?;
    if stored_dispute != expected_dispute {
        return Err("POST_SETTLEMENT_PROOF_HASH_MISMATCH".into());
    }
    Ok(PreparedSettlementExecution {
        revision: workspace.revision,
        workspace_hash,
        nonce,
        diffs: compiled
            .diffs
            .into_iter()
            .map(|diff| PreparedSettlementDiff {
                token_id: diff.token_id,
                left_diff: diff.left,
                right_diff: diff.right,
                collateral_diff: diff.collateral,
                ondelta_diff: diff.ondelta,
            })
            .collect(),
        forgive_debts: compiled.forgive,
        counterparty_hanko,
        settlement_hash: decode_hash(&expected_hash)?,
        post_proof: PreparedPostProof {
            dispute_hash: expected_dispute,
            left_hanko,
            right_hanko,
        },
    })
}

/// The diffs that were cached at signing are the ones that the operations compile to now.
fn assert_compiled_diffs(cached: &[CanonicalValue], compiled: &CompiledOps) -> Result<(), String> {
    let (next, previous) = (compiled.diffs.len(), cached.len());
    if next != previous {
        return Err(format!(
            "Recompiled diffs length mismatch: {next} vs {previous}"
        ));
    }
    for (index, (next, previous)) in compiled.diffs.iter().zip(cached).enumerate() {
        let CanonicalValue::Object(next) = canonical_diff(next)? else {
            unreachable!("a diff is an object")
        };
        let previous = object(previous, "SETTLEMENT_COMPILED_DIFFS_INVALID")?;
        if next
            .iter()
            .any(|(name, value)| field(previous, name) != Some(value))
        {
            return Err(format!("Recompiled diff mismatch at index {index}"));
        }
    }
    Ok(())
}

fn op_token(fields: &[(String, CanonicalValue)], index: usize) -> Result<TokenId, String> {
    let invalid = format!("SETTLEMENT_TOKEN_INVALID:workspace-op={index}");
    let value = safe_number(required(fields, "tokenId")?, &invalid)?;
    let value = u32::try_from(value).map_err(|_| invalid.clone())?;
    TokenId::new(value).map_err(|_| invalid)
}

fn compile_ops(ops: &[CanonicalValue], proposer_is_left: bool) -> Result<CompiledOps, String> {
    // TypeScript's Map preserves the first occurrence of every token. This
    // order is part of the ABI settlement hash, so a BTreeMap here would
    // silently re-sort otherwise valid user operations and break parity.
    let mut diffs = Vec::<OpDiff>::new();
    let mut forgive = Vec::<PreparedDebtForgiveness>::new();
    let mut forgiven = BTreeSet::<(bool, TokenId, u64)>::new();
    let uint192_max = (BigInt::from(1) << 192usize) - 1;
    for (index, value) in ops.iter().enumerate() {
        let fields = object(
            value,
            &format!("SETTLEMENT_WORKSPACE_OP_INVALID:index={index}"),
        )?;
        let kind = string(
            required(fields, "type")?,
            &format!("SETTLEMENT_WORKSPACE_OP_INVALID:index={index}"),
        )?;
        let token = op_token(fields, index)?;
        if kind == "forgive" {
            let left_is_debtor = boolean(
                required(fields, "leftIsDebtor")
                    .map_err(|_| format!("SETTLEMENT_FORGIVENESS_SIDE_INVALID:op={index}"))?,
                &format!("SETTLEMENT_FORGIVENESS_SIDE_INVALID:op={index}"),
            )?;
            let debt_index = safe_number(
                required(fields, "debtIndex")
                    .map_err(|_| format!("SETTLEMENT_FORGIVENESS_DEBT_INDEX_INVALID:op={index}"))?,
                &format!("SETTLEMENT_FORGIVENESS_DEBT_INDEX_INVALID:op={index}"),
            )?;
            let created_seq = match required(fields, "createdSeq")
                .map_err(|_| format!("SETTLEMENT_FORGIVENESS_CREATED_SEQ_INVALID:op={index}"))?
            {
                CanonicalValue::BigInt(v) if v >= &BigInt::from(1) && v <= &uint192_max => {
                    v.clone()
                }
                _ => {
                    return Err(format!(
                        "SETTLEMENT_FORGIVENESS_CREATED_SEQ_INVALID:op={index}"
                    ));
                }
            };
            if !forgiven.insert((left_is_debtor, token, debt_index)) {
                return Err(format!(
                    "SETTLEMENT_DUPLICATE_FORGIVENESS_SLOT:{left_is_debtor}:{token}:{debt_index}"
                ));
            }
            forgive.push(PreparedDebtForgiveness {
                left_is_debtor,
                token_id: token,
                debt_index,
                created_seq,
            });
            continue;
        }
        let position = diffs
            .iter()
            .position(|diff| diff.token_id == token)
            .unwrap_or_else(|| {
                diffs.push(OpDiff {
                    token_id: token,
                    left: 0.into(),
                    right: 0.into(),
                    collateral: 0.into(),
                    ondelta: 0.into(),
                });
                diffs.len() - 1
            });
        let diff = &mut diffs[position];
        if kind == "rawDiff" {
            diff.left += bigint(required(fields, "leftDiff")?, index)?;
            diff.right += bigint(required(fields, "rightDiff")?, index)?;
            diff.collateral += bigint(required(fields, "collateralDiff")?, index)?;
            diff.ondelta += bigint(required(fields, "ondeltaDiff")?, index)?;
            continue;
        }
        let amount = bigint(required(fields, "amount")?, index)?;
        if amount <= BigInt::from(0) {
            return Err(format!("SETTLEMENT_WORKSPACE_AMOUNT_INVALID:index={index}"));
        }
        match (kind, proposer_is_left) {
            ("r2c", true) => {
                diff.left -= &amount;
                diff.collateral += &amount;
                diff.ondelta += amount;
            }
            ("r2c", false) => {
                diff.right -= &amount;
                diff.collateral += amount;
            }
            ("c2r", true) => {
                diff.collateral -= &amount;
                diff.left += &amount;
                diff.ondelta -= amount;
            }
            ("c2r", false) => {
                diff.collateral -= &amount;
                diff.right += amount;
            }
            ("r2r", true) => {
                diff.left -= &amount;
                diff.right += amount;
            }
            ("r2r", false) => {
                diff.right -= &amount;
                diff.left += amount;
            }
            _ => {
                return Err(format!(
                    "SETTLEMENT_WORKSPACE_OP_INVALID:index={index}:type={kind}"
                ));
            }
        }
    }
    if diffs.len() > MAX_SETTLEMENT_ROWS {
        return Err(format!(
            "SETTLEMENT_DIFF_LIMIT_EXCEEDED:{}:{MAX_SETTLEMENT_ROWS}",
            diffs.len()
        ));
    }
    if forgive.len() > MAX_SETTLEMENT_ROWS {
        return Err(format!(
            "SETTLEMENT_FORGIVENESS_LIMIT_EXCEEDED:{}:{MAX_SETTLEMENT_ROWS}",
            forgive.len()
        ));
    }
    let max = (BigInt::from(1) << 256usize) - 1;
    let min = -&max;
    for diff in &diffs {
        for (name, value) in [
            ("leftDiff", &diff.left),
            ("rightDiff", &diff.right),
            ("collateralDiff", &diff.collateral),
            ("ondeltaDiff", &diff.ondelta),
        ] {
            if value < &min || value > &max {
                return Err(format!(
                    "SETTLEMENT_SIGNED_AMOUNT_RANGE:{name}:token={}",
                    diff.token_id
                ));
            }
        }
        let sum = &diff.left + &diff.right + &diff.collateral;
        if sum != BigInt::from(0) {
            return Err(format!(
                "SETTLEMENT_INVARIANT_VIOLATION:tokenId={}:sum={sum}",
                diff.token_id
            ));
        }
    }
    Ok(CompiledOps { diffs, forgive })
}

fn plan_hold_release(
    account: &AccountReplica,
    workspace: &WorkspaceView<'_>,
    planned: &mut BTreeMap<TokenId, crate::Delta>,
) -> Result<(), String> {
    for diff in compile_ops(workspace.ops, workspace.last_modified_by_left)?.diffs {
        for (side, amount) in hold_plan(&diff) {
            if amount == BigInt::from(0) {
                continue;
            }
            let delta = planned_delta(account, planned, diff.token_id, "release")?;
            if delta.hold(side) < &amount {
                let label = if side == Side::Left { "left" } else { "right" };
                return Err(format!(
                    "SETTLEMENT_HOLD_UNDERFLOW:{label}:token={}:hold={}:release={amount}",
                    diff.token_id,
                    delta.hold(side)
                ));
            }
            delta
                .release_hold(side, &amount)
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn plan_hold_add(
    account: &AccountReplica,
    diffs: &[OpDiff],
    planned: &mut BTreeMap<TokenId, crate::Delta>,
) -> Result<(), String> {
    for diff in diffs {
        let holds = hold_plan(diff);
        if holds.iter().all(|(_, amount)| amount == &BigInt::from(0)) {
            continue;
        }
        let delta = planned_delta(account, planned, diff.token_id, "add")?;
        if delta.collateral() + &diff.collateral < BigInt::from(0) {
            return Err(format!(
                "SETTLEMENT_HOLD_COLLATERAL:token={}",
                diff.token_id
            ));
        }
        // TS validates both capacities before either hold representation.
        for (side, amount) in &holds {
            if amount > &delta.perspective(*side).out_capacity {
                let label = if *side == Side::Left { "left" } else { "right" };
                return Err(format!(
                    "SETTLEMENT_HOLD_CAPACITY:{label}:token={}",
                    diff.token_id
                ));
            }
        }
        for (side, amount) in holds {
            delta
                .add_hold(side, &amount)
                .map_err(|error| error.message())?;
        }
    }
    Ok(())
}

fn hold_plan(diff: &OpDiff) -> [(Side, BigInt); 2] {
    [
        (
            Side::Left,
            if diff.ondelta < BigInt::from(0) {
                -&diff.ondelta
            } else {
                0.into()
            },
        ),
        (
            Side::Right,
            if diff.collateral < diff.ondelta {
                &diff.ondelta - &diff.collateral
            } else {
                0.into()
            },
        ),
    ]
}

fn planned_delta<'a>(
    account: &AccountReplica,
    planned: &'a mut BTreeMap<TokenId, crate::Delta>,
    token: TokenId,
    operation: &str,
) -> Result<&'a mut crate::Delta, String> {
    match planned.entry(token) {
        std::collections::btree_map::Entry::Occupied(entry) => Ok(entry.into_mut()),
        std::collections::btree_map::Entry::Vacant(entry) => {
            let delta = account.state().delta(token).ok_or_else(|| {
                format!("SETTLEMENT_HOLD_DELTA_MISSING:{operation}:token={token}")
            })?;
            Ok(entry.insert(delta.clone()))
        }
    }
}

fn publish_deltas(
    account: &mut AccountReplica,
    planned: BTreeMap<TokenId, crate::Delta>,
) -> Result<(), String> {
    for delta in planned.into_values() {
        account
            .state_mut()
            .put_delta(delta)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Parity target: `getSignedSettlementWorkspaceTxError`
/// (core/account/tx/handlers/settlement/transition.ts). A workspace is signed
/// once either side attached evidence to it; empty strings and `null` count as
/// absent exactly like the TypeScript truthiness check.
fn is_signed(workspace: &[(String, CanonicalValue)]) -> bool {
    optional_nonempty_string(workspace, "settlementHash").is_some()
        || optional_nonempty_string(workspace, "leftHanko").is_some()
        || optional_nonempty_string(workspace, "rightHanko").is_some()
        || field(workspace, "postSettlementDisputeProof")
            .is_some_and(|proof| !matches!(proof, CanonicalValue::Null))
}

/// Parity target: `getSignedSettlementWorkspaceTxError` (same file), which
/// core/account/tx/mutation.ts applies right after the dispute status and
/// before routing any AccountTx. Once the workspace is signed only the
/// transitions that finish that settlement (`hanko`, `submit`) and J-event
/// claims may touch the Account; every other kind is frozen until the
/// Depository result is observed. Both sides evaluate this on the same
/// committed state, so a proposer that skipped it would build frames its
/// TypeScript validator rejects.
pub(crate) fn signed_workspace_freeze(
    account: &AccountReplica,
    tx: &AccountTx,
) -> Option<AccountRejection> {
    let Some(CanonicalValue::Object(workspace)) = account.state().settlement_workspace() else {
        return None;
    };
    if !is_signed(workspace) {
        return None;
    }
    let exempt = match tx {
        AccountTx::JEventClaim(_) => true,
        AccountTx::SettleTransition { data } => matches!(
            object(data, "").ok().and_then(|fields| field(fields, "kind")),
            Some(CanonicalValue::String(kind)) if kind == "hanko" || kind == "submit"
        ),
        _ => false,
    };
    (!exempt).then(|| AccountRejection::SettlementSignedAccountFrozen {
        tx_type: tx.wire_name(),
    })
}

fn is_unsigned(workspace: &WorkspaceView<'_>) -> bool {
    matches!(workspace.status, "draft" | "awaiting_counterparty")
        && [
            "compiledDiffs",
            "compiledForgiveDebts",
            "leftHanko",
            "rightHanko",
            "settlementHash",
            "nonceAtSign",
            "postSettlementDisputeProof",
        ]
        .iter()
        .all(|key| field(workspace.fields, key).is_none())
}

fn replace_fields(
    fields: &[(String, CanonicalValue)],
    replacements: &[(&str, CanonicalValue)],
) -> CanonicalValue {
    let mut next = fields.to_vec();
    for (key, value) in replacements {
        if let Some(current) = field_mut(&mut next, key) {
            *current = value.clone();
        } else {
            next.push(((*key).into(), value.clone()));
        }
    }
    CanonicalValue::Object(next)
}

fn rejected(message: String) -> MutationDecision {
    MutationDecision::rejected(message.into())
}

fn object<'a>(
    value: &'a CanonicalValue,
    error: &str,
) -> Result<&'a [(String, CanonicalValue)], String> {
    match value {
        CanonicalValue::Object(fields) => Ok(fields),
        _ => Err(error.into()),
    }
}
fn array<'a>(value: &'a CanonicalValue, error: &str) -> Result<&'a [CanonicalValue], String> {
    match value {
        CanonicalValue::Array(values) => Ok(values),
        _ => Err(error.into()),
    }
}
fn field<'a>(fields: &'a [(String, CanonicalValue)], key: &str) -> Option<&'a CanonicalValue> {
    fields
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value)
}
fn field_mut<'a>(
    fields: &'a mut [(String, CanonicalValue)],
    key: &str,
) -> Option<&'a mut CanonicalValue> {
    fields
        .iter_mut()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value)
}
fn required<'a>(
    fields: &'a [(String, CanonicalValue)],
    key: &str,
) -> Result<&'a CanonicalValue, String> {
    field(fields, key).ok_or_else(|| format!("SETTLEMENT_FIELD_MISSING:{key}"))
}
fn string<'a>(value: &'a CanonicalValue, error: &str) -> Result<&'a str, String> {
    match value {
        CanonicalValue::String(value) => Ok(value),
        _ => Err(error.into()),
    }
}
fn boolean(value: &CanonicalValue, error: &str) -> Result<bool, String> {
    match value {
        CanonicalValue::Bool(value) => Ok(*value),
        _ => Err(error.into()),
    }
}
fn safe_number(value: &CanonicalValue, error: &str) -> Result<u64, String> {
    match value {
        CanonicalValue::Number(value) => value.as_str().parse::<u64>().map_err(|_| error.into()),
        _ => Err(error.into()),
    }
}
fn positive_safe_number(value: &CanonicalValue, error: &str) -> Result<u64, String> {
    let value = safe_number(value, error)?;
    if value == 0 {
        Err(error.into())
    } else {
        Ok(value)
    }
}
fn number(value: u64) -> Result<CanonicalValue, String> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| error.to_string())
}
fn bigint(value: &CanonicalValue, index: usize) -> Result<BigInt, String> {
    match value {
        CanonicalValue::BigInt(value) => Ok(value.clone()),
        _ => Err(format!(
            "SETTLEMENT_WORKSPACE_RAW_DIFF_INVALID:index={index}"
        )),
    }
}
fn optional_string(
    fields: &[(String, CanonicalValue)],
    key: &str,
    error: &str,
) -> Result<Option<String>, String> {
    optional_string_ref(fields, key, error).map(|value| value.map(str::to_owned))
}
fn optional_string_ref<'a>(
    fields: &'a [(String, CanonicalValue)],
    key: &str,
    error: &str,
) -> Result<Option<&'a str>, String> {
    field(fields, key)
        .map(|value| string(value, error))
        .transpose()
}
fn optional_nonempty_string<'a>(
    fields: &'a [(String, CanonicalValue)],
    key: &str,
) -> Option<&'a str> {
    field(fields, key).and_then(|value| match value {
        CanonicalValue::String(value) if !value.is_empty() => Some(value.as_str()),
        _ => None,
    })
}
fn number_u64(fields: &[(String, CanonicalValue)], key: &str) -> Option<u64> {
    field(fields, key).and_then(|value| safe_number(value, key).ok())
}
fn hex32(value: &str, error: &str) -> Result<String, String> {
    let lower = value.to_ascii_lowercase();
    if lower.len() == 66
        && lower.starts_with("0x")
        && lower[2..].bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        Ok(lower)
    } else {
        Err(format!("{error}:{value}"))
    }
}
fn hex_hash(value: [u8; 32]) -> String {
    hex_bytes(&value)
}

pub(crate) fn lending_risk_deltas(
    account: &AccountReplica,
) -> Result<Vec<crate::Delta>, crate::StateError> {
    let mut deltas = account
        .state()
        .deltas()
        .map(|d| (d.token_id(), d.clone()))
        .collect::<std::collections::BTreeMap<_, _>>();
    if let Some(value) = account.state().settlement_workspace() {
        let work = workspace_view(value).map_err(crate::StateError::AccountStateRoot)?;
        let compiled = compile_ops(work.ops, work.last_modified_by_left)
            .map_err(crate::StateError::AccountStateRoot)?;
        for diff in compiled.diffs {
            let entry = match deltas.entry(diff.token_id) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(account.state().delta_or_zero(diff.token_id)?)
                }
            };
            if work.status != "submitted" {
                continue;
            }
            for (side, reduction) in hold_plan(&diff) {
                if reduction > BigInt::from(0) {
                    entry
                        .add_hold(side, &reduction)
                        .map_err(|error| crate::StateError::AccountStateRoot(error.message()))?;
                }
            }
        }
        for fg in compiled.forgive {
            if let std::collections::btree_map::Entry::Vacant(entry) = deltas.entry(fg.token_id) {
                entry.insert(account.state().delta_or_zero(fg.token_id)?);
            }
        }
    }
    Ok(deltas.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        AccountDisputeConfig, AccountDomain, AccountIdentity, AccountState, Delta,
        DepositoryAddress, EntityId, WatchSeed,
    };

    fn entity(byte: u8) -> EntityId {
        EntityId::parse(&format!("0x{}", format!("{byte:02x}").repeat(32))).expect("entity")
    }

    fn replica() -> AccountReplica {
        replica_of(entity(0x11))
    }

    fn replica_of(left: EntityId) -> AccountReplica {
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
            )
            .expect("domain"),
            left.clone(),
            entity(0x22),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("seed"),
        )
        .expect("identity");
        let delta = Delta::new(
            TokenId::new(1).expect("token"),
            0.into(),
            0.into(),
            0.into(),
            100.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .expect("delta");
        AccountReplica::new(
            left,
            AccountState::new(
                identity,
                AccountDisputeConfig::new(10, 10).expect("dispute"),
                vec![delta],
            )
            .expect("state"),
        )
        .expect("replica")
    }

    fn upsert() -> CanonicalValue {
        CanonicalValue::Object(vec![
            ("kind".into(), CanonicalValue::String("upsert".into())),
            ("revision".into(), number(1).expect("number")),
            (
                "ops".into(),
                CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                    ("type".into(), CanonicalValue::String("r2r".into())),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u16(1)),
                    ),
                    ("amount".into(), CanonicalValue::BigInt(10.into())),
                ])]),
            ),
            ("executorIsLeft".into(), CanonicalValue::Bool(true)),
            ("memo".into(), CanonicalValue::String("unit".into())),
        ])
    }

    #[test]
    fn reserve_only_upsert_and_clear_preserve_channel_capacity() {
        let mut account = replica();
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(&mut account, &upsert(), Side::Left, &context).expect("apply"),
            MutationDecision::Applied { .. }
        ));
        assert_eq!(
            account
                .state()
                .delta(TokenId::new(1).expect("token"))
                .expect("delta")
                .hold(Side::Left),
            &BigInt::from(0)
        );
        let workspace = workspace_view(account.state().settlement_workspace().expect("workspace"))
            .expect("view");
        assert_eq!(
            workspace.workspace_hash,
            "0x8bb1e2e3599f041fae795125505f6d6f0d3899db89c40e6f52c9f1a0f6b9284c",
            "TypeScript createSettlementWorkspaceHash vector",
        );
        let clear = CanonicalValue::Object(vec![
            ("kind".into(), CanonicalValue::String("clear".into())),
            (
                "revision".into(),
                number(workspace.revision).expect("number"),
            ),
            (
                "workspaceHash".into(),
                CanonicalValue::String(workspace.workspace_hash.into()),
            ),
        ]);
        assert!(matches!(
            apply(&mut account, &clear, Side::Left, &context).expect("clear"),
            MutationDecision::Applied { .. }
        ));
        assert_eq!(
            account
                .state()
                .delta(TokenId::new(1).expect("token"))
                .expect("delta")
                .hold(Side::Left),
            &BigInt::from(0)
        );
        assert!(account.state().settlement_workspace().is_none());
    }

    #[test]
    fn collateral_withdrawal_holds_the_withdrawing_side_until_clear() {
        for side in [Side::Left, Side::Right] {
            let mut account = replica();
            let token = TokenId::new(1).expect("token");
            account
                .state_mut()
                .put_delta(
                    Delta::new(
                        token,
                        100.into(),
                        60.into(),
                        0.into(),
                        0.into(),
                        0.into(),
                        0.into(),
                        0.into(),
                        0.into(),
                        0.into(),
                    )
                    .expect("funded delta"),
                )
                .expect("delta");
            let template = upsert();
            let withdrawal = replace_fields(
                object(&template, "upsert").expect("fields"),
                &[(
                    "ops",
                    CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                        ("type".into(), CanonicalValue::String("c2r".into())),
                        ("tokenId".into(), number(1).expect("token")),
                        ("amount".into(), CanonicalValue::BigInt(10.into())),
                    ])]),
                )],
            );
            let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
            assert!(matches!(
                apply(&mut account, &withdrawal, side, &context).expect("withdraw"),
                MutationDecision::Applied { .. }
            ));
            assert_eq!(
                account.state().delta(token).expect("delta").hold(side),
                &BigInt::from(10)
            );
            let workspace =
                workspace_view(account.state().settlement_workspace().expect("workspace"))
                    .expect("view");
            let clear = CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("clear".into())),
                (
                    "revision".into(),
                    number(workspace.revision).expect("revision"),
                ),
                (
                    "workspaceHash".into(),
                    CanonicalValue::String(workspace.workspace_hash.into()),
                ),
            ]);
            assert!(matches!(
                apply(&mut account, &clear, side, &context).expect("clear"),
                MutationDecision::Applied { .. }
            ));
            assert_eq!(
                account.state().delta(token).expect("delta").hold(side),
                &BigInt::from(0)
            );
        }
    }

    #[test]
    fn upsert_rejects_credit_backed_collateral_withdrawal_without_mutation() {
        for side in [Side::Left, Side::Right] {
            let mut account = replica();
            let before = account
                .state()
                .payment_profile_account_state_root()
                .expect("root");
            let template = upsert();
            let withdrawal = replace_fields(
                object(&template, "upsert").expect("fields"),
                &[(
                    "ops",
                    CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                        ("type".into(), CanonicalValue::String("c2r".into())),
                        ("tokenId".into(), number(1).expect("token")),
                        ("amount".into(), CanonicalValue::BigInt(1.into())),
                    ])]),
                )],
            );
            let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
            let MutationDecision::Rejected { rejection, .. } =
                apply(&mut account, &withdrawal, side, &context).expect("typed result")
            else {
                panic!("credit-backed withdrawal must be rejected");
            };
            // Same code TS asserts in settlement-transition.test.ts.
            assert_eq!(
                rejection.message(),
                "SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1"
            );
            assert_eq!(
                account
                    .state()
                    .payment_profile_account_state_root()
                    .expect("root"),
                before
            );
            assert!(account.state().settlement_workspace().is_none());
        }
    }

    #[test]
    fn account_settled_finality_clears_unsigned_workspace_and_releases_hold() {
        let mut account = replica();
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(&mut account, &upsert(), Side::Left, &context).expect("apply"),
            MutationDecision::Applied { .. }
        ));
        let effect = apply_finalized_account_settlement(&mut account, 1).expect("finality");
        assert!(effect.is_none());
        assert!(account.state().settlement_workspace().is_none());
        assert_eq!(
            account
                .state()
                .delta(TokenId::new(1).expect("token"))
                .expect("delta")
                .hold(Side::Left),
            &BigInt::from(0)
        );
    }

    #[test]
    fn account_settled_finality_activates_exact_post_settlement_proof_effect() {
        let mut account = replica();
        let transformer = [0x77; 20];
        account.set_clause_evaluator(transformer);
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(&mut account, &upsert(), Side::Left, &context).expect("apply"),
            MutationDecision::Applied { .. }
        ));
        let body = crate::proof_body_hash(&account, &transformer).expect("proof body");
        let dispute = [0x66; 32];
        let workspace = workspace_view(account.state().settlement_workspace().expect("workspace"))
            .expect("view");
        let signed = replace_fields(
            workspace.fields,
            &[
                ("status", CanonicalValue::String("submitted".into())),
                (
                    "settlementHash",
                    CanonicalValue::String(hex_hash([0x55; 32])),
                ),
                ("nonceAtSign", number(3).expect("number")),
                (
                    "postSettlementDisputeProof",
                    CanonicalValue::Object(vec![
                        (
                            "disputeHash".into(),
                            CanonicalValue::String(hex_hash(dispute)),
                        ),
                        (
                            "proofBodyHash".into(),
                            CanonicalValue::String(hex_hash(body)),
                        ),
                        ("nonce".into(), number(4).expect("number")),
                        ("proposerIsLeft".into(), CanonicalValue::Bool(true)),
                        ("leftHanko".into(), CanonicalValue::String("0x01".into())),
                        ("rightHanko".into(), CanonicalValue::String("0x02".into())),
                    ]),
                ),
            ],
        );
        account.state_mut().set_settlement_workspace(signed);
        let effect = apply_finalized_account_settlement(&mut account, 3)
            .expect("finality")
            .expect("activation");
        let crate::tx::apply_types::AccountConsensusEffect::ActivatePostSettlementProof {
            local,
            counterparty,
            next_proof_nonce,
        } = effect
        else {
            unreachable!()
        };
        assert_eq!(local.hanko, Some(vec![1]));
        assert_eq!(counterparty.hanko, Some(vec![2]));
        assert_eq!(local.hash, dispute);
        assert_eq!(local.proof_body_hash, body);
        assert_eq!(local.nonce, 4);
        assert_eq!(next_proof_nonce, 5);
        assert!(account.state().settlement_workspace().is_none());
    }

    #[test]
    fn first_hanko_cannot_choose_the_post_settlement_proposer_side() {
        // Parity: settlement-transition.test.ts. Both builders use the
        // workspace's last modifier; another value pinned a proof the
        // counterparty's deferred Hanko could never match.
        let mut account = replica();
        account.set_clause_evaluator([0x77; 20]);
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(&mut account, &upsert(), Side::Left, &context).expect("upsert"),
            MutationDecision::Applied { .. }
        ));
        let settlement = crate::SettlementExecutionContext {
            next_proof_nonce: 1,
            current_dispute_proof_nonce: None,
            counterparty_dispute_proof_nonce: None,
            proposer_board_authority: None,
            replays_own_proposal: false,
        };
        let draft = build_settlement_hanko_draft(&account, &settlement).expect("draft");
        let crate::AccountTx::SettleTransition {
            data: CanonicalValue::Object(fields),
        } = draft.tx
        else {
            panic!("draft is a settle_transition object");
        };
        let Some(CanonicalValue::Object(post)) = field(&fields, "postProof").cloned() else {
            panic!("draft carries postProof");
        };
        assert_eq!(
            field(&post, "proposerIsLeft"),
            Some(&CanonicalValue::Bool(true))
        );
        let forged = replace_fields(
            &fields,
            &[(
                "postProof",
                replace_fields(&post, &[("proposerIsLeft", CanonicalValue::Bool(false))]),
            )],
        );
        let before = account.state().settlement_workspace().cloned();
        let MutationDecision::Rejected { rejection, .. } = apply(
            &mut account,
            &forged,
            Side::Left,
            &context.clone().with_settlement(settlement),
        )
        .expect("typed result") else {
            panic!("forged post-settlement proposer accepted");
        };
        assert_eq!(
            rejection.message(),
            "POST_SETTLEMENT_PROOF_PROPOSER_MISMATCH:false:true"
        );
        assert_eq!(account.state().settlement_workspace().cloned(), before);
    }

    #[test]
    fn a_settlement_hanko_has_one_text() {
        // Parity: `decodeHankoEnvelope`. Two texts of one Hanko are not the same Hanko.
        for (written, valid) in [
            ("0xab", true),
            ("0xAB", false),
            ("0Xab", false),
            ("0x", false),
        ] {
            let fields = vec![("hanko".into(), CanonicalValue::String(written.into()))];
            assert_eq!(
                exact_hanko_text(&fields, "hanko", "MISSING").is_ok(),
                valid,
                "{written}"
            );
        }
        assert!(assert_same_hanko(Some("0xab"), "0xab", "OTHER").is_ok());
        assert!(assert_same_hanko(Some("0xab"), "0xAB", "OTHER").is_err());
    }

    #[test]
    fn account_root_excludes_only_hanko_witness_bytes() {
        let mut account = replica();
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        let _ = apply(&mut account, &upsert(), Side::Left, &context).expect("apply");
        let root = account
            .state()
            .payment_profile_account_state_root()
            .expect("root");
        let mut fields = object(
            account.state().settlement_workspace().expect("workspace"),
            "workspace",
        )
        .expect("object")
        .to_vec();
        fields.push(("leftHanko".into(), CanonicalValue::String("0x0102".into())));
        account
            .state_mut()
            .set_settlement_workspace(CanonicalValue::Object(fields));
        assert_eq!(
            account
                .state()
                .payment_profile_account_state_root()
                .expect("hanko root"),
            root
        );
        let mut fields = object(
            account.state().settlement_workspace().expect("workspace"),
            "workspace",
        )
        .expect("object")
        .to_vec();
        *field_mut(&mut fields, "memo").expect("memo") = CanonicalValue::String("changed".into());
        account
            .state_mut()
            .set_settlement_workspace(CanonicalValue::Object(fields));
        assert_ne!(
            account
                .state()
                .payment_profile_account_state_root()
                .expect("changed root"),
            root
        );
    }

    #[test]
    fn cooperative_settlement_hash_matches_typescript_abi_vector() {
        let account = replica();
        let ops = match field(object(&upsert(), "upsert").expect("object"), "ops").expect("ops") {
            CanonicalValue::Array(ops) => ops.clone(),
            _ => panic!("ops"),
        };
        let compiled = compile_ops(&ops, true).expect("compile");
        assert_eq!(
            settlement_hash(&account, &compiled, 5).expect("hash"),
            "0x1255ab84e7da58de46ff5c763eda46bf036a27541d633a8b1e0a5bcedb19e14f",
        );
    }

    #[test]
    fn cooperative_settlement_full_uint256_matches_independent_ethers() {
        let account = replica();
        let maximum = (BigInt::from(1) << 256_usize) - 1_u8;
        let op = CanonicalValue::Object(vec![
            ("type".into(), CanonicalValue::String("r2r".into())),
            (
                "tokenId".into(),
                CanonicalValue::Number(CanonicalNumber::from_u16(1)),
            ),
            ("amount".into(), CanonicalValue::BigInt(maximum.clone())),
        ]);
        let compiled = compile_ops(std::slice::from_ref(&op), true).expect("full asset movement");
        assert_eq!(
            settlement_hash(&account, &compiled, 5).expect("hash"),
            "0x1a57b542c6bceb74e532b38d147c927efed7619fb495519a8ae3aba697cb16ee"
        );
        assert_eq!(
            abi_movement(&BigInt::from(0)).expect("canonical zero"),
            [0; 64]
        );
        assert!(
            compile_ops(&[op.clone(), op], true).is_err(),
            "sum does not fit one asset movement"
        );
        assert!(abi_movement(&(maximum + 1_u8)).is_err());
    }

    #[test]
    fn compiled_rows_preserve_typescript_map_insertion_order() {
        let op = |token: u16| {
            CanonicalValue::Object(vec![
                ("type".into(), CanonicalValue::String("r2r".into())),
                (
                    "tokenId".into(),
                    CanonicalValue::Number(CanonicalNumber::from_u16(token)),
                ),
                ("amount".into(), CanonicalValue::BigInt(1.into())),
            ])
        };
        let compiled = compile_ops(&[op(2), op(1), op(2)], true).expect("compile");
        assert_eq!(
            compiled
                .diffs
                .iter()
                .map(|diff| diff.token_id.get())
                .collect::<Vec<_>>(),
            vec![2, 1],
        );
    }

    #[test]
    fn malformed_transition_is_a_rejection_not_a_fail_stop() {
        let mut account = replica();
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(
                &mut account,
                &CanonicalValue::Object(Vec::new()),
                Side::Left,
                &context,
            )
            .expect("transition"),
            MutationDecision::Rejected { .. }
        ));
    }

    /// Parity target: `getSignedSettlementWorkspaceTxError`
    /// (core/account/tx/handlers/settlement/transition.ts:636-648) — the
    /// exact marker fields, exempt kinds and truthiness of that rule.
    #[test]
    fn signed_workspace_freeze_matches_typescript_markers_and_exemptions() {
        let settle = |kind: &str| AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![(
                "kind".into(),
                CanonicalValue::String(kind.into()),
            )]),
        };
        let payment = AccountTx::DirectPayment {
            token_id: TokenId::new(1).expect("token"),
            amount: 1.into(),
            forward_amount: None,
            route: vec![format!("0x{}", "22".repeat(32))],
            description: None,
            from_entity_id: format!("0x{}", "11".repeat(32)),
            to_entity_id: format!("0x{}", "22".repeat(32)),
            delivery_mode: crate::DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };
        let claim = AccountTx::JEventClaim(crate::JEventClaimTx {
            j_height: 8,
            j_block_hash: [0x88; 32],
            events: Vec::new(),
        });
        let frozen = |tx_type: &'static str| {
            Some(AccountRejection::SettlementSignedAccountFrozen { tx_type })
        };

        // No workspace and an unsigned workspace freeze nothing.
        let mut account = replica();
        assert_eq!(signed_workspace_freeze(&account, &payment), None);
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        assert!(matches!(
            apply(&mut account, &upsert(), Side::Left, &context).expect("apply"),
            MutationDecision::Applied { .. }
        ));
        assert_eq!(signed_workspace_freeze(&account, &payment), None);
        assert_eq!(signed_workspace_freeze(&account, &settle("clear")), None);
        let unsigned = account
            .state()
            .settlement_workspace()
            .expect("workspace")
            .clone();
        let unsigned_fields = object(&unsigned, "workspace").expect("object");

        // Empty strings and null are absent, exactly like TypeScript `!value`.
        for absent in [
            ("settlementHash", CanonicalValue::String(String::new())),
            ("leftHanko", CanonicalValue::String(String::new())),
            ("postSettlementDisputeProof", CanonicalValue::Null),
        ] {
            let mut fields = unsigned_fields.to_vec();
            fields.push((absent.0.into(), absent.1));
            account
                .state_mut()
                .set_settlement_workspace(CanonicalValue::Object(fields));
            assert_eq!(
                signed_workspace_freeze(&account, &payment),
                None,
                "{} must not count as signed",
                absent.0
            );
        }

        // Any one marker freezes every kind except j_event_claim and the
        // settle_transition kinds that finish the signed settlement.
        for marker in [
            (
                "settlementHash",
                CanonicalValue::String(hex_hash([0x55; 32])),
            ),
            ("leftHanko", CanonicalValue::String("0x01".into())),
            ("rightHanko", CanonicalValue::String("0x02".into())),
            (
                "postSettlementDisputeProof",
                CanonicalValue::Object(Vec::new()),
            ),
        ] {
            let mut fields = unsigned_fields.to_vec();
            fields.push((marker.0.into(), marker.1));
            account
                .state_mut()
                .set_settlement_workspace(CanonicalValue::Object(fields));
            assert_eq!(
                signed_workspace_freeze(&account, &payment),
                frozen("direct_payment"),
                "{}",
                marker.0
            );
            assert_eq!(
                signed_workspace_freeze(
                    &account,
                    &AccountTx::SetCreditLimit {
                        token_id: TokenId::new(1).expect("token"),
                        amount: 5.into(),
                    }
                ),
                frozen("set_credit_limit"),
            );
            assert_eq!(
                signed_workspace_freeze(&account, &settle("upsert")),
                frozen("settle_transition"),
            );
            assert_eq!(
                signed_workspace_freeze(&account, &settle("clear")),
                frozen("settle_transition"),
            );
            assert_eq!(
                signed_workspace_freeze(
                    &account,
                    &AccountTx::SettleTransition {
                        data: CanonicalValue::Object(Vec::new()),
                    }
                ),
                frozen("settle_transition"),
                "a settle_transition without a kind is not a completion kind",
            );
            assert_eq!(signed_workspace_freeze(&account, &settle("hanko")), None);
            assert_eq!(signed_workspace_freeze(&account, &settle("submit")), None);
            assert_eq!(signed_workspace_freeze(&account, &claim), None);
        }
        assert_eq!(
            frozen("direct_payment").expect("rejection").message(),
            "SETTLEMENT_SIGNED_ACCOUNT_FROZEN:direct_payment",
            "core/__tests__/payments/settlement/settlement-transition.test.ts vector",
        );
    }

    /// A restart holds no board registry, and only the registry names the board of a numbered Entity.
    #[test]
    fn a_replay_accepts_our_own_hanko_of_a_registered_board() {
        let mut numbered = [0; 32];
        numbered[31] = 7;
        let left = EntityId::parse(&hex_hash(numbered)).expect("numbered entity");
        let board = crate::SigningIdentity::from_key(
            [0x31; 32],
            "board",
            numbered,
            2,
            2,
            crate::BoardDelays::default(),
        );
        let mut account = replica_of(left);
        account.set_clause_evaluator([0x77; 20]);
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        let _ = apply(&mut account, &upsert(), Side::Left, &context).expect("upsert");
        let settlement = crate::SettlementExecutionContext {
            next_proof_nonce: 1,
            current_dispute_proof_nonce: None,
            counterparty_dispute_proof_nonce: None,
            proposer_board_authority: None,
            replays_own_proposal: false,
        };
        let draft = crate::build_settlement_hanko_draft(&account, &settlement).expect("draft");
        let digest = draft.dispute_hash.expect("post proof");
        let hanko = board.sign_frame(&digest).expect("board signs");
        let tx = crate::attach_settlement_hanko_witnesses(draft, None, Some(&hanko))
            .expect("signed step");
        let crate::AccountTx::SettleTransition { data } = &tx else {
            panic!("a settlement step");
        };
        let run = |settlement| {
            let context = context.clone().with_settlement(settlement);
            apply(&mut account.clone(), data, Side::Left, &context).expect("verdict")
        };
        assert!(matches!(run(settlement), MutationDecision::Rejected { .. }));
        let replay = settlement.before_own_proposal(std::slice::from_ref(&tx));
        assert!(matches!(run(replay), MutationDecision::Applied { .. }));
    }

    /// Only a Hanko moves the proof cursors, so another settlement step in the same proposal does not
    /// hide the nonce the Hanko used.
    #[test]
    fn a_replay_rewinds_to_the_nonce_of_the_hanko_step() {
        let step = |kind: &str, nonce: u16| crate::AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String(kind.into())),
                (
                    "settlementNonce".into(),
                    CanonicalValue::Number(CanonicalNumber::from_u16(nonce)),
                ),
            ]),
        };
        let signed = crate::SettlementExecutionContext {
            next_proof_nonce: 9,
            current_dispute_proof_nonce: Some(8),
            counterparty_dispute_proof_nonce: None,
            proposer_board_authority: None,
            replays_own_proposal: false,
        };
        let replayed = signed.before_own_proposal(&[step("submitted", 2), step("hanko", 7)]);
        assert_eq!(replayed.next_proof_nonce, 7);
        assert_eq!(replayed.current_dispute_proof_nonce, Some(6));
        assert_eq!(
            signed
                .before_own_proposal(&[step("submitted", 2)])
                .next_proof_nonce,
            9
        );
        // The same proposal loses to a frame of LEFT: the settlement took the first number, its proof a later one.
        let identity = replica().state().identity().clone();
        let proof = |nonce| crate::DisputeDraft::unsigned(&identity, [0x44; 32], nonce, false);
        let own = [step("submitted", 2), step("hanko", 7)];
        let lost = |txs: &[crate::AccountTx], last: Option<u64>| {
            signed.before_losing_proposal(txs, &proof(8), last.map(proof).as_ref())
        };
        let cursors = |view: crate::SettlementExecutionContext| {
            assert!(
                !view.replays_own_proposal,
                "a Hanko of the peer is judged as always"
            );
            (view.next_proof_nonce, view.current_dispute_proof_nonce)
        };
        assert_eq!(cursors(lost(&own, Some(8))), (7, Some(6)));
        assert_eq!(cursors(lost(&own[..1], Some(8))), (8, Some(7)));
        // RIGHT has signed a refusal since, or nothing at all.
        assert_eq!(cursors(lost(&own, Some(9))), (9, Some(8)));
        assert_eq!(cursors(lost(&own, None)), (9, Some(8)));
    }

    #[test]
    fn drop_stale_hankos_evicts_orphaned_and_mismatched_hankos() {
        let make_hanko = |revision: u16, hash: &str, nonce: u16| AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("hanko".into())),
                (
                    "revision".into(),
                    CanonicalValue::Number(CanonicalNumber::from_u16(revision)),
                ),
                (
                    "workspaceHash".into(),
                    CanonicalValue::String(hash.to_string()),
                ),
                (
                    "settlementNonce".into(),
                    CanonicalValue::Number(CanonicalNumber::from_u16(nonce)),
                ),
            ]),
        };
        let non_hanko = AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![(
                "kind".into(),
                CanonicalValue::String("clear".into()),
            )]),
        };

        // 1. Missing workspace: drop every queued hanko, keep non-hanko.
        let empty = replica();
        let mut queue = vec![make_hanko(1, "0xdead", 4), non_hanko.clone()];
        assert!(drop_stale_hankos(&empty, 4, &mut queue).expect("empty ok"));
        assert_eq!(queue.len(), 1);
        assert!(!is_settlement_hanko(&queue[0]));

        // 2. Unsigned workspace: keep only exact revision + workspaceHash + minimum_nonce.
        let mut account = replica();
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 0, 10);
        let _ = apply(&mut account, &upsert(), Side::Left, &context).expect("upsert");
        let ws = workspace_view(account.state().settlement_workspace().expect("workspace"))
            .expect("valid workspace");
        let good = make_hanko(ws.revision as u16, ws.workspace_hash, 4);
        let bad_nonce = make_hanko(ws.revision as u16, ws.workspace_hash, 3);
        let bad_rev = make_hanko((ws.revision + 1) as u16, ws.workspace_hash, 4);
        let bad_hash = make_hanko(ws.revision as u16, "0xbeef", 4);
        let mut queue = vec![
            good.clone(),
            bad_nonce,
            bad_rev,
            bad_hash.clone(),
            non_hanko.clone(),
        ];
        assert!(drop_stale_hankos(&account, 4, &mut queue).expect("unsigned ok"));
        assert_eq!(queue.len(), 2);
        assert!(is_settlement_hanko(&queue[0]));
        assert!(!is_settlement_hanko(&queue[1]));

        // 3. Signed workspace (pinned nonceAtSign): keep only pinned nonce, drop minimum_nonce != pinned.
        let ws_rev = ws.revision as u16;
        let ws_hash = ws.workspace_hash.to_string();
        let mut signed_fields = ws.fields.to_vec();
        signed_fields.push((
            "nonceAtSign".into(),
            CanonicalValue::Number(CanonicalNumber::from_u16(9)),
        ));
        account
            .state_mut()
            .set_settlement_workspace(CanonicalValue::Object(signed_fields));
        let pinned = make_hanko(ws_rev, &ws_hash, 9);
        let mut queue = vec![pinned, good, bad_hash, non_hanko.clone()];
        assert!(drop_stale_hankos(&account, 4, &mut queue).expect("signed ok"));
        assert_eq!(queue.len(), 2);
        assert!(is_settlement_hanko(&queue[0]));
        assert!(!is_settlement_hanko(&queue[1]));

        // 4. Corrupt workspace fails loudly instead of looking missing.
        account
            .state_mut()
            .set_settlement_workspace(CanonicalValue::Object(Vec::new()));
        let mut queue = vec![non_hanko];
        assert!(drop_stale_hankos(&account, 4, &mut queue).is_err());
        assert!(stale_queued_hanko(&account, 4, &queue).is_err());
    }
}
