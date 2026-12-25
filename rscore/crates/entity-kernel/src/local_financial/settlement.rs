#[path = "payments/settlement_continuation.rs"]
mod continuation;
pub(crate) use continuation::{ContinuationDisposition, continuation_txs, select_continuation};
use ethabi::ethereum_types::U256;
use xln_rscore_engine::{
    AccountTx, SettlementExecutionError, Side, settlement_side_has_signed,
    settlement_workspace_body_hash, validate_settlement_ops,
};
use xln_rscore_protocol::hex_util::{decode_canonical_hex_array, decode_hex_array_ascii};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::j_batch::{CollateralToReserve, Settlement, SettlementDiff};
use crate::{
    EntityCanonicalCollection, EntityFrameEvent, EntityKernelError, EntityKernelOutput,
    EntityStateSlice,
};

use super::types::{
    LocalAccountFinancialView, SettleApproveEntityTx, SettleExecuteEntityTx, SettleProposeEntityTx,
    SettleRejectEntityTx, SettleUpdateEntityTx,
};

/// Corrupt committed evidence: the Runtime stops.
fn invalid(kind: &'static str, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local(kind, detail.into())
}

/// A user's wrong or late request: only this transaction is dropped.
fn refused(kind: &'static str, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::rejected(kind, detail)
}

fn view<'a>(
    views: &'a std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account: &str,
    kind: &'static str,
) -> Result<&'a LocalAccountFinancialView, EntityKernelError> {
    views
        .get(account)
        .ok_or_else(|| invalid(kind, format!("ACCOUNT_VIEW_MISSING:{account}")))
}

fn object<'a>(
    value: &'a CanonicalValue,
    kind: &'static str,
    detail: &'static str,
) -> Result<&'a [(String, CanonicalValue)], EntityKernelError> {
    match value {
        CanonicalValue::Object(fields) => Ok(fields),
        _ => Err(invalid(kind, detail)),
    }
}

fn field<'a>(fields: &'a [(String, CanonicalValue)], name: &str) -> Option<&'a CanonicalValue> {
    fields
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

fn is_unsigned_workspace(fields: &[(String, CanonicalValue)]) -> bool {
    let status_unsigned = matches!(
        field(fields, "status"),
        Some(CanonicalValue::String(status))
            if status == "draft" || status == "awaiting_counterparty"
    );
    status_unsigned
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
        .all(|key| field(fields, key).is_none())
}

fn required<'a>(
    fields: &'a [(String, CanonicalValue)],
    name: &'static str,
    kind: &'static str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    field(fields, name).ok_or_else(|| invalid(kind, format!("WORKSPACE_FIELD_MISSING:{name}")))
}

fn string<'a>(
    value: &'a CanonicalValue,
    kind: &'static str,
    detail: &'static str,
) -> Result<&'a str, EntityKernelError> {
    match value {
        CanonicalValue::String(value) => Ok(value),
        _ => Err(invalid(kind, detail)),
    }
}

fn boolean(
    value: &CanonicalValue,
    kind: &'static str,
    detail: &'static str,
) -> Result<bool, EntityKernelError> {
    match value {
        CanonicalValue::Bool(value) => Ok(*value),
        _ => Err(invalid(kind, detail)),
    }
}

fn number(
    value: &CanonicalValue,
    kind: &'static str,
    detail: &'static str,
) -> Result<u64, EntityKernelError> {
    let CanonicalValue::Number(value) = value else {
        return Err(invalid(kind, detail));
    };
    value
        .as_str()
        .parse::<u64>()
        .ok()
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or_else(|| invalid(kind, detail))
}

/// Why a continuation cannot run later: a proposer is refused with it, and a stored one is corrupt.
/// The reasons are the TypeScript ones (`settlementContinuationIssue`).
pub(crate) fn check_continuation(value: &CanonicalValue, executor: &str) -> Result<(), String> {
    let refuse = |detail: String| format!("SETTLEMENT_CONTINUATION_{detail}");
    let CanonicalValue::Object(fields) = value else {
        return Err(refuse("FIELDS_INVALID".into()));
    };
    let Some(CanonicalValue::Array(actions)) = field(fields, "actions") else {
        return Err(refuse("ACTIONS_INVALID".into()));
    };
    if actions.len() > 1 {
        return Err(refuse(format!("ACTION_LIMIT_EXCEEDED:{}", actions.len())));
    }
    if !matches!(field(fields, "broadcast"), Some(CanonicalValue::Bool(_))) {
        return Err(refuse("BROADCAST_INVALID".into()));
    }
    if fields.len() != 2 {
        return Err(refuse("FIELDS_INVALID".into()));
    }
    for (index, action) in actions.iter().enumerate() {
        let refuse = |reason: &str| refuse(format!("{reason}:{index}"));
        let CanonicalValue::Object(action) = action else {
            return Err(refuse("ACTION_INVALID"));
        };
        let (recipient, optional) = match field(action, "type") {
            Some(CanonicalValue::String(kind)) => match kind.as_str() {
                "r2r" => ("toEntityId", None),
                "r2e" => ("receivingEntity", None),
                "r2c" => ("counterpartyId", Some("receivingEntityId")),
                _ => return Err(refuse("ACTION_INVALID")),
            },
            _ => return Err(refuse("ACTION_INVALID")),
        };
        if action.iter().any(|(key, _)| {
            key != recipient
                && Some(key.as_str()) != optional
                && !matches!(key.as_str(), "type" | "tokenId" | "amount")
        }) {
            return Err(refuse("ACTION_INVALID"));
        }
        let token = field(action, "tokenId").and_then(|token| number(token, "", "").ok());
        if token.is_none_or(|token| !(1..=u64::from(u16::MAX)).contains(&token)) {
            return Err(refuse("TOKEN_INVALID"));
        }
        if !matches!(field(action, "amount"), Some(CanonicalValue::BigInt(amount))
            if amount > &0.into() && amount.bits() <= 256)
        {
            return Err(refuse("AMOUNT_INVALID"));
        }
        let entity = |value: &CanonicalValue| match value {
            CanonicalValue::String(id) => decode_canonical_hex_array::<32>(id),
            _ => None,
        };
        // The Depository refuses an R2R to Entity 0 and an R2E past an address, so a signed continuation must not hold them.
        let recipient_id = field(action, recipient).and_then(entity);
        let recipient_holds = recipient_id.is_some_and(|id| match recipient {
            "toEntityId" => id != [0; 32],
            "receivingEntity" => crate::local_control::is_external_recipient(&id),
            _ => true,
        });
        let optional_holds = optional.is_none_or(|name| {
            let receiving = match field(action, name) {
                Some(value) => entity(value),
                None => decode_canonical_hex_array::<32>(executor),
            };
            receiving.is_some() && receiving != recipient_id
        });
        if !recipient_holds || !optional_holds {
            return Err(refuse("ENTITY_INVALID"));
        }
    }
    Ok(())
}

fn local_is_left(state: &EntityStateSlice, peer: &str) -> bool {
    state.entity_id.as_str() < peer
}

fn pending(view: &LocalAccountFinancialView, kind: &'static str) -> Result<(), EntityKernelError> {
    if view.settlement_transition_pending {
        Err(refused(kind, "SETTLEMENT_TRANSITION_ALREADY_PENDING"))
    } else {
        Ok(())
    }
}

/// A stored workspace next to its canonical hash, which every request and pinned intent names.
struct StoredWorkspace<'a> {
    fields: &'a [(String, CanonicalValue)],
    hash: String,
}

/// The stored workspace is judged before the request: a corrupt one stops the Runtime whatever the
/// request says. TS `committedWorkspace`.
fn stored_workspace<'a>(
    state: &EntityStateSlice,
    peer: &str,
    view: &'a LocalAccountFinancialView,
    kind: &'static str,
) -> Result<Option<StoredWorkspace<'a>>, EntityKernelError> {
    let Some(value) = view.settlement_workspace.as_ref() else {
        return Ok(None);
    };
    let own = state.entity_id.as_str();
    let (left, right) = if own < peer { (own, peer) } else { (peer, own) };
    let hash = xln_rscore_engine::verify_settlement_workspace(left, right, value)
        .map_err(|detail| invalid(kind, detail))?;
    let fields = object(value, kind, "SETTLEMENT_WORKSPACE_OBJECT_REQUIRED")?;
    Ok(Some(StoredWorkspace { fields, hash }))
}

fn number_value(value: u64, kind: &'static str) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| invalid(kind, error.to_string()))
}

pub(crate) fn apply_committed_settlement_followup(
    state: &mut EntityStateSlice,
    counterparty: &str,
    tx: &AccountTx,
    is_last_settlement_transition: bool,
    proposer_is_left: bool,
    view: Option<&LocalAccountFinancialView>,
) -> Result<bool, EntityKernelError> {
    const KIND: &str = "settle_transition";
    let AccountTx::SettleTransition { data } = tx else {
        return Ok(false);
    };
    let transition = object(data, KIND, "SETTLEMENT_TRANSITION_OBJECT")?;
    let transition_kind = string(
        required(transition, "kind", KIND)?,
        KIND,
        "SETTLEMENT_TRANSITION_KIND",
    )?;
    if !matches!(transition_kind, "upsert" | "hanko") || !is_last_settlement_transition {
        return Ok(true);
    }
    let view = view.ok_or_else(|| invalid(KIND, format!("ACCOUNT_VIEW_MISSING:{counterparty}")))?;
    let workspace_value = view.settlement_workspace.as_ref();
    let workspace_value =
        workspace_value.ok_or_else(|| invalid(KIND, "COMMITTED_WORKSPACE_MISSING"))?;
    let StoredWorkspace {
        fields: workspace,
        hash: workspace_hash,
    } = stored_workspace(state, counterparty, view, KIND)?.expect("present above");
    let revision = number(required(workspace, "revision", KIND)?, KIND, "REVISION")?;
    let transition_revision = number(
        required(transition, "revision", KIND)?,
        KIND,
        "TRANSITION_REVISION",
    )?;
    if revision != transition_revision {
        return Err(invalid(
            KIND,
            format!("COMMITTED_VERSION_MISMATCH:{revision}:{transition_revision}"),
        ));
    }
    let local_is_left = local_is_left(state, counterparty);
    if view.settlement_transition_pending {
        return Ok(true);
    }
    let local_post_hanko = field(workspace, "postSettlementDisputeProof")
        .and_then(|proof| object(proof, KIND, "POST_SETTLEMENT_PROOF_OBJECT").ok())
        .and_then(|proof| {
            field(
                proof,
                if local_is_left {
                    "leftHanko"
                } else {
                    "rightHanko"
                },
            )
        })
        .is_some();
    let release_due = xln_rscore_engine::settlement_release_due(workspace_value, view.owner_side)
        .map_err(|detail| invalid(KIND, detail))?;
    if !release_due && (local_post_hanko || proposer_is_left == local_is_left) {
        return Ok(true);
    }
    let last_modified_by_left = boolean(
        required(workspace, "lastModifiedByLeft", KIND)?,
        KIND,
        "LAST_MODIFIED_BY_LEFT",
    )?;
    let locally_authored = last_modified_by_left == local_is_left;
    let CanonicalValue::Array(ops) = required(workspace, "ops", KIND)? else {
        return Err(invalid(KIND, "WORKSPACE_OPS_ARRAY"));
    };
    let auto_approvable = match view.settlement_auto_approvable.as_ref() {
        Some(result) => result
            .as_ref()
            .copied()
            .map_err(|detail| invalid(KIND, detail.clone()))?,
        None => xln_rscore_engine::can_auto_approve_settlement_ops(
            ops,
            last_modified_by_left,
            local_is_left,
        )
        .map_err(|detail| invalid(KIND, detail))?,
    };
    if !release_due && !locally_authored && !auto_approvable {
        return Ok(true);
    }
    let deferred = state
        .deferred_account_proposals
        .get_or_insert_with(EntityCanonicalCollection::empty);
    // Parity target: processCommittedSettlementTransitionFollowup (settle.ts).
    // A newer committed workspace replaces a still-deferred approval of the
    // old one; erroring here failed the frame after the peer's commit.
    deferred.insert(
        counterparty.to_string(),
        CanonicalValue::String(workspace_hash),
    )?;
    Ok(true)
}

pub(super) fn apply_propose(
    state: &mut EntityStateSlice,
    tx: SettleProposeEntityTx,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
    outputs: &mut Vec<EntityKernelOutput>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "settle_propose";
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        return Err(refused(KIND, "SETTLEMENT_ACCOUNT_MISSING"));
    }
    let account = view(views, &tx.counterparty_entity_id, KIND)?;
    if let Some(stored) = stored_workspace(state, &tx.counterparty_entity_id, account, KIND)? {
        let revision = number(required(stored.fields, "revision", KIND)?, KIND, "REVISION")?;
        events.push(EntityFrameEvent::Status {
            message: format!(
                "⏭️ Settlement propose skipped: workspace already exists (v{revision})"
            ),
        });
        // The rest of the command stays, so nothing else tells the person that this withdrawal did not start.
        outputs.push(EntityKernelOutput::SettlementRefused {
            entity_id: state.entity_id.clone(),
            counterparty_id: tx.counterparty_entity_id,
            reason: "workspace_exists".into(),
        });
        return Ok(());
    }
    pending(account, KIND)?;
    let proposer_is_left = local_is_left(state, &tx.counterparty_entity_id);
    validate_settlement_ops(&tx.ops, proposer_is_left).map_err(|detail| refused(KIND, detail))?;
    let executor_is_left = tx.executor_is_left.unwrap_or(proposer_is_left);
    if let Some(continuation) = tx.continuation.as_ref() {
        check_continuation(continuation, &state.entity_id).map_err(|issue| refused(KIND, issue))?;
        if executor_is_left != proposer_is_left {
            return Err(refused(
                KIND,
                "SETTLEMENT_CONTINUATION_REQUIRES_LOCAL_EXECUTOR",
            ));
        }
        let (left, right) = if proposer_is_left {
            (state.entity_id.as_str(), tx.counterparty_entity_id.as_str())
        } else {
            (tx.counterparty_entity_id.as_str(), state.entity_id.as_str())
        };
        let workspace_hash = settlement_workspace_body_hash(
            left,
            right,
            1,
            &tx.ops,
            proposer_is_left,
            executor_is_left,
            tx.memo.as_deref(),
        )
        .map_err(|detail| invalid(KIND, detail))?;
        let continuation_fields = object(continuation, KIND, "CONTINUATION_OBJECT")?;
        let value = CanonicalValue::Object(vec![
            (
                "workspaceHash".into(),
                CanonicalValue::String(workspace_hash),
            ),
            (
                "actions".into(),
                required(continuation_fields, "actions", KIND)?.clone(),
            ),
            (
                "broadcast".into(),
                required(continuation_fields, "broadcast", KIND)?.clone(),
            ),
        ]);
        let continuations = state
            .settlement_continuations
            .get_or_insert_with(EntityCanonicalCollection::empty);
        if continuations.get(&tx.counterparty_entity_id).is_some() {
            return Err(refused(KIND, "SETTLEMENT_CONTINUATION_ALREADY_PENDING"));
        }
        continuations.insert(tx.counterparty_entity_id.clone(), value)?;
    }
    let mut data = vec![
        ("kind".into(), CanonicalValue::String("upsert".into())),
        ("revision".into(), number_value(1, KIND)?),
        ("ops".into(), CanonicalValue::Array(tx.ops)),
        (
            "executorIsLeft".into(),
            CanonicalValue::Bool(executor_is_left),
        ),
    ];
    if let Some(memo) = tx.memo {
        data.push(("memo".into(), CanonicalValue::String(memo)));
    }
    account_txs.push((
        tx.counterparty_entity_id,
        AccountTx::SettleTransition {
            data: CanonicalValue::Object(data),
        },
    ));
    events.push(EntityFrameEvent::Status {
        message: "⚖️ Settlement proposal queued for bilateral Account consensus".into(),
    });
    Ok(())
}

pub(super) fn apply_update(
    state: &EntityStateSlice,
    tx: SettleUpdateEntityTx,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "settle_update";
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        return Err(refused(KIND, "SETTLEMENT_ACCOUNT_MISSING"));
    }
    let account = view(views, &tx.counterparty_entity_id, KIND)?;
    let StoredWorkspace { fields, hash } =
        stored_workspace(state, &tx.counterparty_entity_id, account, KIND)?
            .ok_or_else(|| refused(KIND, "SETTLEMENT_WORKSPACE_MISSING"))?;
    pending(account, KIND)?;
    if !is_unsigned_workspace(fields) {
        return Err(refused(KIND, "SETTLEMENT_WORKSPACE_ALREADY_SIGNED"));
    }
    let proposer_is_left = local_is_left(state, &tx.counterparty_entity_id);
    validate_settlement_ops(&tx.ops, proposer_is_left).map_err(|detail| refused(KIND, detail))?;
    let revision = number(required(fields, "revision", KIND)?, KIND, "REVISION")?
        .checked_add(1)
        .ok_or_else(|| invalid(KIND, "REVISION_OVERFLOW"))?;
    let executor = tx.executor_is_left.unwrap_or(boolean(
        required(fields, "executorIsLeft", KIND)?,
        KIND,
        "EXECUTOR_IS_LEFT",
    )?);
    let effective_memo = tx.memo.or_else(|| {
        field(fields, "memo").and_then(|value| match value {
            CanonicalValue::String(value) => Some(value.clone()),
            _ => None,
        })
    });
    let mut data = vec![
        ("kind".into(), CanonicalValue::String("upsert".into())),
        ("revision".into(), number_value(revision, KIND)?),
        ("previousWorkspaceHash".into(), CanonicalValue::String(hash)),
        ("ops".into(), CanonicalValue::Array(tx.ops)),
        ("executorIsLeft".into(), CanonicalValue::Bool(executor)),
    ];
    if let Some(memo) = effective_memo {
        data.push(("memo".into(), CanonicalValue::String(memo)));
    }
    account_txs.push((
        tx.counterparty_entity_id,
        AccountTx::SettleTransition {
            data: CanonicalValue::Object(data),
        },
    ));
    events.push(EntityFrameEvent::Status {
        message: format!("⚖️ Settlement update v{revision} queued for bilateral Account consensus"),
    });
    Ok(())
}

pub(super) fn apply_approve(
    state: &mut EntityStateSlice,
    tx: SettleApproveEntityTx,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "settle_approve";
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        return Err(refused(KIND, "SETTLEMENT_ACCOUNT_MISSING"));
    }
    let account = view(views, &tx.counterparty_entity_id, KIND)?;
    let StoredWorkspace { fields, hash } =
        stored_workspace(state, &tx.counterparty_entity_id, account, KIND)?
            .ok_or_else(|| refused(KIND, "SETTLEMENT_WORKSPACE_MISSING"))?;
    pending(account, KIND)?;
    if string(required(fields, "status", KIND)?, KIND, "WORKSPACE_STATUS")? == "submitted" {
        events.push(EntityFrameEvent::Status {
            message: "⏭️ settle_execute skipped: workspace already submitted".into(),
        });
        return Ok(());
    }
    if hash != tx.workspace_hash {
        return Err(refused(
            KIND,
            format!(
                "SETTLEMENT_APPROVAL_WORKSPACE_HASH_MISMATCH:{}:{}",
                tx.workspace_hash, hash
            ),
        ));
    }
    let side = if local_is_left(state, &tx.counterparty_entity_id) {
        Side::Left
    } else {
        Side::Right
    };
    let workspace = account.settlement_workspace.as_ref();
    let signed = workspace.map(|workspace| settlement_side_has_signed(workspace, side));
    if signed.transpose().map_err(|detail| invalid(KIND, detail))? == Some(true) {
        events.push(EntityFrameEvent::Status {
            message: "⏭️ settle_approve skipped: this side has already signed".into(),
        });
        return Ok(());
    }
    let deferred = state
        .deferred_account_proposals
        .get_or_insert_with(EntityCanonicalCollection::empty);
    // The requested hash equals the current workspace; any other deferred hash
    // names a replaced workspace. Parity target: settle.ts settle_approve.
    deferred.insert(tx.counterparty_entity_id, CanonicalValue::String(hash))?;
    events.push(EntityFrameEvent::Status {
        message: "⚖️ Settlement approval accepted; waiting for prior Account work".into(),
    });
    Ok(())
}

pub(super) fn apply_reject(
    state: &EntityStateSlice,
    tx: SettleRejectEntityTx,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "settle_reject";
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        return Err(refused(KIND, "SETTLEMENT_ACCOUNT_MISSING"));
    }
    let account = view(views, &tx.counterparty_entity_id, KIND)?;
    let Some(StoredWorkspace { fields, hash }) =
        stored_workspace(state, &tx.counterparty_entity_id, account, KIND)?
    else {
        return Ok(());
    };
    pending(account, KIND)?;
    if [
        "settlementHash",
        "leftHanko",
        "rightHanko",
        "postSettlementDisputeProof",
    ]
    .iter()
    .any(|name| field(fields, name).is_some())
    {
        return Err(refused(KIND, "SETTLEMENT_REJECT_SIGNED_FORBIDDEN"));
    }
    let revision = number(required(fields, "revision", KIND)?, KIND, "REVISION")?;
    account_txs.push((
        tx.counterparty_entity_id,
        AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("clear".into())),
                ("revision".into(), number_value(revision, KIND)?),
                ("workspaceHash".into(), CanonicalValue::String(hash)),
            ]),
        },
    ));
    events.push(EntityFrameEvent::Status {
        message: match tx.reason {
            Some(reason) => format!("❌ Settlement clear queued: {reason}"),
            None => "❌ Settlement clear queued".into(),
        },
    });
    Ok(())
}

fn entity_word(value: &str, kind: &'static str) -> Result<[u8; 32], EntityKernelError> {
    decode_hex_array_ascii::<32>(value).ok_or_else(|| invalid(kind, "ENTITY_ID_INVALID"))
}

fn positive_u256(
    value: &num_bigint::BigInt,
    kind: &'static str,
) -> Result<U256, EntityKernelError> {
    if value <= &num_bigint::BigInt::from(0) {
        return Err(invalid(kind, "SETTLEMENT_C2R_AMOUNT_INVALID"));
    }
    U256::from_dec_str(&value.to_string())
        .map_err(|_| invalid(kind, "SETTLEMENT_C2R_AMOUNT_INVALID"))
}

fn add_settlement_to_batch(
    state: &mut EntityStateSlice,
    counterparty: &str,
    disable_c2r_shortcut: bool,
    prepared: &xln_rscore_engine::PreparedSettlementExecution,
) -> Result<bool, EntityKernelError> {
    const KIND: &str = "settle_execute";
    let local_is_left = local_is_left(state, counterparty);
    let (left_text, right_text) = if local_is_left {
        (state.entity_id.as_str(), counterparty)
    } else {
        (counterparty, state.entity_id.as_str())
    };
    let left_entity = entity_word(left_text, KIND)?;
    let right_entity = entity_word(right_text, KIND)?;
    let candidate = Settlement {
        left_entity,
        right_entity,
        diffs: prepared
            .diffs
            .iter()
            .map(|diff| SettlementDiff {
                token_id: U256::from(diff.token_id.get()),
                left_diff: diff.left_diff.clone(),
                right_diff: diff.right_diff.clone(),
                collateral_diff: diff.collateral_diff.clone(),
                ondelta_diff: diff.ondelta_diff.clone(),
            })
            .collect(),
        forgive_debts: prepared
            .forgive_debts
            .iter()
            .map(|fg| crate::j_batch::DebtForgiveness {
                left_is_debtor: fg.left_is_debtor,
                token_id: U256::from(fg.token_id.get()),
                debt_index: U256::from(fg.debt_index),
                created_seq: positive_u256(&fg.created_seq, KIND)
                    .expect("validated positive uint192 created_seq"),
            })
            .collect(),
        sig: prepared.counterparty_hanko.clone(),
        nonce: U256::from(prepared.nonce),
    };
    if candidate.diffs.len() > 32 || candidate.forgive_debts.len() > 32 {
        return Err(invalid(KIND, "J_BATCH_SETTLEMENT_ROW_LIMIT_EXCEEDED"));
    }
    let batch = state
        .j_batch_state
        .get_or_insert_with(crate::JBatchState::default);
    if batch.sent_batch.is_some() {
        return Ok(false);
    }
    if let Some(existing) = batch.batch.settlements.iter().find(|existing| {
        existing.left_entity == left_entity && existing.right_entity == right_entity
    }) {
        if existing == &candidate {
            return Ok(true);
        }
        return Err(invalid(KIND, "J_BATCH_SETTLEMENT_CONFLICT"));
    }

    let zero = num_bigint::BigInt::from(0);
    let pure_c2r = if candidate.diffs.len() == 1 && candidate.forgive_debts.is_empty() {
        let diff = &candidate.diffs[0];
        if diff.collateral_diff < zero {
            let amount = -&diff.collateral_diff;
            if diff.left_diff == amount && diff.right_diff == zero && diff.ondelta_diff == -&amount
            {
                Some((true, diff.token_id, amount))
            } else if diff.left_diff == zero
                && diff.right_diff == amount
                && diff.ondelta_diff == zero
            {
                Some((false, diff.token_id, amount))
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    let shortcut = pure_c2r.filter(|(withdrawer_is_left, _, _)| {
        !disable_c2r_shortcut && *withdrawer_is_left == local_is_left
    });
    let pair_counterparty = shortcut
        .as_ref()
        .map(|(withdrawer_is_left, _, _)| {
            if *withdrawer_is_left {
                right_entity
            } else {
                left_entity
            }
        })
        .unwrap_or(if local_is_left {
            right_entity
        } else {
            left_entity
        });
    if let Some(existing) = batch
        .batch
        .collateral_to_reserve
        .iter()
        .find(|existing| existing.counterparty == pair_counterparty)
    {
        let exact = shortcut.as_ref().is_some_and(|(_, token, amount)| {
            positive_u256(amount, KIND).is_ok_and(|amount| {
                existing.token_id == *token
                    && existing.amount == amount
                    && existing.nonce == candidate.nonce
                    && existing.sig == candidate.sig
            })
        });
        if exact {
            return Ok(true);
        }
        return Err(invalid(KIND, "J_BATCH_SETTLEMENT_CONFLICT"));
    }
    if crate::j_batch::ordinary_batch_is_full(&batch.batch) {
        return Err(invalid(KIND, "J_BATCH_LIMIT_EXCEEDED:total_ops:51/50"));
    }
    if let Some((withdrawer_is_left, token_id, amount)) = shortcut {
        batch.batch.collateral_to_reserve.push(CollateralToReserve {
            counterparty: if withdrawer_is_left {
                right_entity
            } else {
                left_entity
            },
            token_id,
            amount: positive_u256(&amount, KIND)?,
            nonce: candidate.nonce,
            sig: candidate.sig,
        });
    } else {
        if batch.batch.settlements.len() >= crate::j_batch::MAX_SETTLEMENTS {
            return Err(invalid(KIND, "J_BATCH_LIMIT_EXCEEDED:settlements:33/32"));
        }
        batch.batch.settlements.push(candidate);
    }
    batch.note_draft_work();
    Ok(true)
}

/// Every Hanko was verified when the workspace took it, but a board rotation since then retires it
/// and the chain would refuse the batch. The settlement itself moves money now, so only the current
/// board may release it; the proof after it is evidence, so a retired board still holds within its
/// grace. A skip leaves no trace. TS `areSettlementExecutionHankosCurrent`.
fn execution_hankos_are_current(
    state: &EntityStateSlice,
    counterparty: &str,
    prepared: &xln_rscore_engine::PreparedSettlementExecution,
) -> Result<bool, EntityKernelError> {
    const KIND: &str = "settle_execute";
    let board = |entity: &[u8; 32]| state.board_authority(entity);
    let holds = |entity: &str, hanko: &[u8], digest: &[u8; 32], allow_previous_board: bool| {
        let entity = entity_word(entity, KIND)?;
        Ok::<_, EntityKernelError>(
            xln_rscore_engine::verify_hanko_with_boards(
                hanko,
                digest,
                &entity,
                &board,
                state.timestamp,
                allow_previous_board,
            )
            .is_ok(),
        )
    };
    let (left, right) = if local_is_left(state, counterparty) {
        (state.entity_id.as_str(), counterparty)
    } else {
        (counterparty, state.entity_id.as_str())
    };
    let (settlement, proof) = (&prepared.settlement_hash, &prepared.post_proof);
    Ok(holds(
        counterparty,
        &prepared.counterparty_hanko,
        settlement,
        false,
    )? && holds(left, &proof.left_hanko, &proof.dispute_hash, true)?
        && holds(right, &proof.right_hanko, &proof.dispute_hash, true)?)
}

pub(super) fn apply_execute(
    state: &mut EntityStateSlice,
    tx: SettleExecuteEntityTx,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    account_txs: &mut Vec<(String, AccountTx)>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "settle_execute";
    if !state.known_accounts.contains(&tx.counterparty_entity_id) {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "⏭️ settle_execute skipped: no account with {}",
                &tx.counterparty_entity_id[tx.counterparty_entity_id.len() - 4..]
            ),
        });
        return Ok(());
    }
    let account = view(views, &tx.counterparty_entity_id, KIND)?;
    let Some(StoredWorkspace { fields, hash }) =
        stored_workspace(state, &tx.counterparty_entity_id, account, KIND)?
    else {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "⏭️ settle_execute skipped: no workspace with {}",
                &tx.counterparty_entity_id[tx.counterparty_entity_id.len() - 4..]
            ),
        });
        return Ok(());
    };
    // A signed user execute may race the hub scheduler after both observed
    // ready_to_submit. Reject before touching the batch or signed workspace;
    // an ordinary duplicate request has no authority to halt the Runtime.
    pending(account, KIND)?;
    if string(required(fields, "status", KIND)?, KIND, "WORKSPACE_STATUS")? == "submitted" {
        events.push(EntityFrameEvent::Status {
            message: "⏭️ settle_execute skipped: settlement already submitted".into(),
        });
        return Ok(());
    }
    let local_left = local_is_left(state, &tx.counterparty_entity_id);
    let executor = boolean(
        required(fields, "executorIsLeft", KIND)?,
        KIND,
        "EXECUTOR_IS_LEFT",
    )?;
    if executor != local_left {
        let side = if executor { "left" } else { "right" };
        return Err(refused(
            KIND,
            format!("SETTLEMENT_EXECUTOR_MISMATCH:expected={side}"),
        ));
    }
    let peer_hanko = if local_left {
        "rightHanko"
    } else {
        "leftHanko"
    };
    if field(fields, peer_hanko).is_none() {
        events.push(EntityFrameEvent::Status {
            message: "⏭️ settle_execute skipped: missing counterparty signature".into(),
        });
        return Ok(());
    }
    let prepared = account
        .settlement_execution
        .as_ref()
        .map_err(|error| match error {
            SettlementExecutionError::NotReady(detail) => refused(KIND, detail),
            SettlementExecutionError::Corrupt(detail) => invalid(KIND, detail),
        })?;
    if !execution_hankos_are_current(state, &tx.counterparty_entity_id, prepared)? {
        return Ok(());
    }
    if !add_settlement_to_batch(
        state,
        &tx.counterparty_entity_id,
        tx.disable_c2r_shortcut,
        prepared,
    )? {
        events.push(EntityFrameEvent::Status {
            message: "⏭️ settle_execute skipped: jBatch sentBatch pending".into(),
        });
        return Ok(());
    }
    account_txs.push((
        tx.counterparty_entity_id,
        AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("submit".into())),
                ("revision".into(), number_value(prepared.revision, KIND)?),
                ("workspaceHash".into(), CanonicalValue::String(hash)),
            ]),
        },
    ));
    events.push(EntityFrameEvent::Status {
        message: format!(
            "✅ Settlement submission queued ({} diffs) - use j_broadcast to commit",
            prepared.diffs.len()
        ),
    });
    Ok(())
}

#[cfg(test)]
mod committed_tests {
    use std::collections::BTreeMap;

    use super::*;

    fn n(value: u64) -> CanonicalValue {
        CanonicalValue::Number(CanonicalNumber::try_from_u64(value).expect("safe number"))
    }

    #[test]
    fn a_wrong_continuation_rejects_the_proposal_with_the_typescript_reason() {
        let executor = format!("0x{}", "11".repeat(32));
        let check_continuation = |plan: &CanonicalValue| super::check_continuation(plan, &executor);
        let text = |value: &str| CanonicalValue::String(value.into());
        let continuation = |fields: Vec<(&str, CanonicalValue)>| {
            let mut action = vec![
                ("tokenId", n(1)),
                ("amount", CanonicalValue::BigInt(5.into())),
            ];
            for (key, value) in fields {
                action.retain(|(name, _)| *name != key);
                action.push((key, value));
            }
            let action = action
                .into_iter()
                .map(|(key, value)| (key.to_string(), value));
            CanonicalValue::Object(vec![
                (
                    "actions".into(),
                    CanonicalValue::Array(vec![CanonicalValue::Object(action.collect())]),
                ),
                ("broadcast".into(), CanonicalValue::Bool(false)),
            ])
        };
        let id = |byte: &str| text(&format!("0x{}", byte.repeat(32)));
        for (kind, name) in [
            ("r2r", "toEntityId"),
            ("r2e", "receivingEntity"),
            ("r2c", "counterpartyId"),
        ] {
            let with = |value| continuation(vec![("type", text(kind)), (name, value)]);
            let address = text(&format!("0x{}{}", "00".repeat(12), "22".repeat(20)));
            assert_eq!(check_continuation(&with(address)), Ok(()));
            // Only an R2E pays an address; the others name an Entity.
            let entity = check_continuation(&with(id("22")));
            assert_eq!(entity.is_ok(), kind != "r2e");
            for wrong in [id("AB"), id("é"), text("0x22"), n(1)] {
                assert_eq!(
                    check_continuation(&with(wrong)),
                    Err("SETTLEMENT_CONTINUATION_ENTITY_INVALID:0".into())
                );
            }
        }
        let local = |peer| continuation(vec![("type", text("r2c")), ("counterpartyId", peer)]);
        let same_entity = Err("SETTLEMENT_CONTINUATION_ENTITY_INVALID:0".into());
        assert_eq!(check_continuation(&local(id("22"))), Ok(()));
        assert_eq!(check_continuation(&local(id("11"))), same_entity);
        let deposit = |recipient| {
            continuation(vec![
                ("type", text("r2c")),
                ("counterpartyId", id("22")),
                ("receivingEntityId", recipient),
            ])
        };
        assert_eq!(check_continuation(&deposit(id("33"))), Ok(()));
        assert_eq!(check_continuation(&deposit(id("22"))), same_entity);
        for (field, value, reason) in [
            ("toEntityId", id("00"), "ENTITY_INVALID:0"),
            ("tokenId", text("1"), "TOKEN_INVALID:0"),
            ("tokenId", n(0), "TOKEN_INVALID:0"),
            ("tokenId", n(65_536), "TOKEN_INVALID:0"),
            (
                "amount",
                CanonicalValue::BigInt(num_bigint::BigInt::from(1) << 256),
                "AMOUNT_INVALID:0",
            ),
            (
                "amount",
                CanonicalValue::BigInt(0.into()),
                "AMOUNT_INVALID:0",
            ),
            ("extra", n(1), "ACTION_INVALID:0"),
        ] {
            let mut fields = vec![("type", text("r2r")), ("toEntityId", id("22"))];
            fields.push((field, value));
            let refused = check_continuation(&continuation(fields));
            assert_eq!(refused, Err(format!("SETTLEMENT_CONTINUATION_{reason}")));
        }
    }

    /// A stored workspace between Entity 0x11… (left) and 0x22…, with its real hash.
    fn stored(
        revision: u64,
        status: &str,
        executor_is_left: bool,
        amount: u8,
        extra: &[(&str, CanonicalValue)],
    ) -> (CanonicalValue, String) {
        let [left, right] = ["11", "22"].map(|byte| format!("0x{}", byte.repeat(32)));
        let ops = vec![CanonicalValue::Object(vec![
            ("type".into(), CanonicalValue::String("r2r".into())),
            ("tokenId".into(), n(1)),
            ("amount".into(), CanonicalValue::BigInt(amount.into())),
        ])];
        let hash = xln_rscore_engine::settlement_workspace_body_hash(
            &left,
            &right,
            revision,
            &ops,
            false,
            executor_is_left,
            None,
        )
        .expect("workspace hash");
        let mut fields = vec![
            ("revision", n(revision)),
            ("workspaceHash", CanonicalValue::String(hash.clone())),
            ("lastModifiedByLeft", CanonicalValue::Bool(false)),
            ("executorIsLeft", CanonicalValue::Bool(executor_is_left)),
            ("status", CanonicalValue::String(status.into())),
            ("ops", CanonicalValue::Array(ops)),
        ];
        for (name, value) in extra {
            fields.retain(|(known, _)| known != name);
            fields.push((name, value.clone()));
        }
        let fields = fields.into_iter().map(|(name, value)| (name.into(), value));
        (CanonicalValue::Object(fields.collect()), hash)
    }

    #[test]
    fn a_corrupt_stored_workspace_stops_the_runtime_whatever_the_command_says() {
        let [local, peer] = ["11", "22"].map(|byte| format!("0x{}", byte.repeat(32)));
        let text = |value: String| CanonicalValue::String(value);
        let (_, right_hash) = stored(1, "awaiting_counterparty", true, 10, &[]);
        let wrong_hash = format!("0x{}", "ab".repeat(32));
        for (corrupt, reason) in [
            (
                ("workspaceHash", text(wrong_hash.clone())),
                "SETTLEMENT_WORKSPACE_HASH_CORRUPTION:",
            ),
            (
                ("status", text("proposed".into())),
                "SETTLEMENT_WORKSPACE_PHASE_INVALID:proposed",
            ),
        ] {
            let (workspace, _) = stored(1, "awaiting_counterparty", true, 10, &[corrupt]);
            let views = BTreeMap::from([(peer.clone(), financial_view(workspace))]);
            let mut state = EntityStateSlice::empty(local.clone(), 1_000);
            state.known_accounts = [peer.clone()].into_iter().collect();
            let before = state.clone();
            let (mut txs, mut events) = (Vec::new(), Vec::new());
            let mut results = Vec::new();
            for hash in [&right_hash, &wrong_hash] {
                let approve = SettleApproveEntityTx {
                    counterparty_entity_id: peer.clone(),
                    workspace_hash: hash.clone(),
                };
                results.push(apply_approve(&mut state, approve, &views, &mut events));
            }
            let update = SettleUpdateEntityTx {
                counterparty_entity_id: peer.clone(),
                ops: Vec::new(),
                executor_is_left: None,
                memo: None,
            };
            results.push(apply_update(&state, update, &views, &mut txs, &mut events));
            let reject = SettleRejectEntityTx {
                counterparty_entity_id: peer.clone(),
                reason: None,
            };
            results.push(apply_reject(&state, reject, &views, &mut txs, &mut events));
            let execute = SettleExecuteEntityTx {
                counterparty_entity_id: peer.clone(),
                disable_c2r_shortcut: false,
            };
            results.push(apply_execute(
                &mut state,
                execute,
                &views,
                &mut txs,
                &mut events,
            ));
            for result in results {
                assert!(
                    matches!(&result, Err(EntityKernelError::InvalidLocalEntityTx { detail, .. })
                        if detail.starts_with(reason)),
                    "{result:?}"
                );
            }
            assert_eq!(state, before);
            assert!(txs.is_empty() && events.is_empty());
        }
    }

    fn financial_view(workspace: CanonicalValue) -> LocalAccountFinancialView {
        LocalAccountFinancialView {
            stage1_settled_outbound_lock_ids: Default::default(),
            dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
            lending: Default::default(),
            active: true,
            owner_side: xln_rscore_engine::Side::Left,
            owner_out_capacity: BTreeMap::new(),
            owner_peer_credit_limit: BTreeMap::new(),
            signed_peer_credit_limit: BTreeMap::new(),
            public_pinned: false,
            settlement_workspace: Some(workspace),
            settlement_transition_pending: false,
            settlement_sent: false,
            settlement_auto_approvable: None,
            queued_debits: Default::default(),
            settlement_execution: Err("not executable yet".into()),
            auto_rebalance: Vec::new(),
            rebalance_active_quote: None,
            submitted_rebalance_tokens: Vec::new(),
            htlc_locks: BTreeMap::new(),
            pending_htlc_lock_ids: Default::default(),
            pulls: BTreeMap::new(),
            pending_cross_pull_close_ids: Default::default(),
            queued_order_ids: Default::default(),
            outstanding_txs: 0,
            staged: Vec::new(),
            pull_preflights: Vec::new(),
            delta_token_ids: Vec::new(),
            dispute: None,
        }
    }

    #[test]
    fn peer_committed_safe_final_workspace_defers_exact_account_approval() {
        let local = format!("0x{}", "11".repeat(32));
        let peer = format!("0x{}", "22".repeat(32));
        let (workspace, workspace_hash) = stored(1, "awaiting_counterparty", false, 10, &[]);
        let view = financial_view(workspace);
        let tx = AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("upsert".into())),
                ("revision".into(), n(1)),
            ]),
        };
        let mut state = EntityStateSlice::empty(local, 1_000);
        assert!(
            apply_committed_settlement_followup(&mut state, &peer, &tx, true, false, Some(&view),)
                .expect("committed settlement followup")
        );
        assert_eq!(
            state
                .deferred_account_proposals
                .as_ref()
                .and_then(|entries| entries.get(&peer)),
            Some(&CanonicalValue::String(workspace_hash))
        );

        // Parity: settlement-transition.test.ts. The peer replaces the workspace
        // before our approval materializes; the newer workspace takes the slot
        // instead of failing APPROVAL_ALREADY_DEFERRED after commit.
        let (replaced, replaced_hash) = stored(2, "awaiting_counterparty", false, 5, &[]);
        let replaced = financial_view(replaced);
        let replacement = AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("upsert".into())),
                ("revision".into(), n(2)),
            ]),
        };
        assert!(
            apply_committed_settlement_followup(
                &mut state,
                &peer,
                &replacement,
                true,
                false,
                Some(&replaced),
            )
            .expect("replacement followup")
        );
        assert_eq!(
            state
                .deferred_account_proposals
                .as_ref()
                .and_then(|entries| entries.get(&peer)),
            Some(&CanonicalValue::String(replaced_hash))
        );
    }

    #[test]
    fn duplicate_settle_execute_rejection_precedes_all_mutations() {
        let local = format!("0x{}", "11".repeat(32));
        let peer = format!("0x{}", "22".repeat(32));
        let mut state = EntityStateSlice::empty(local, 1_000);
        state.known_accounts = [peer.clone()].into_iter().collect();
        let hankos = [("leftHanko", "0x1234"), ("rightHanko", "0x5678")]
            .map(|(name, hanko)| (name, CanonicalValue::String(hanko.into())));
        let (workspace, _) = stored(1, "ready_to_submit", true, 10, &hankos);
        let mut pending_view = financial_view(workspace);
        pending_view.settlement_transition_pending = true;
        let mut views = BTreeMap::from([(peer.clone(), pending_view)]);
        let before = state.clone();
        let views_before = views.clone();
        let execute = SettleExecuteEntityTx {
            counterparty_entity_id: peer.clone(),
            disable_c2r_shortcut: false,
        };
        let mut account_txs = Vec::new();
        let mut events = Vec::new();
        assert_eq!(
            apply_execute(
                &mut state,
                execute.clone(),
                &views,
                &mut account_txs,
                &mut events
            ),
            Err(EntityKernelError::RejectedEntityTx {
                kind: "settle_execute",
                detail: "SETTLEMENT_TRANSITION_ALREADY_PENDING".into(),
            }),
        );
        assert_eq!(state, before);
        assert_eq!(views, views_before);
        assert!(account_txs.is_empty());
        assert!(events.is_empty());
        // The side that may not execute is an ordinary wrong request.
        let (workspace, _) = stored(1, "ready_to_submit", false, 10, &hankos);
        views.insert(peer.clone(), financial_view(workspace));
        let execute = SettleExecuteEntityTx {
            counterparty_entity_id: peer,
            disable_c2r_shortcut: false,
        };
        assert_eq!(
            apply_execute(&mut state, execute, &views, &mut account_txs, &mut events),
            Err(EntityKernelError::RejectedEntityTx {
                kind: "settle_execute",
                detail: "SETTLEMENT_EXECUTOR_MISMATCH:expected=right".into(),
            }),
        );
        assert_eq!(state, before);
        assert!(account_txs.is_empty());
    }

    #[test]
    fn unsafe_raw_diff_never_auto_approves() {
        let ops = vec![CanonicalValue::Object(vec![
            ("type".into(), CanonicalValue::String("rawDiff".into())),
            ("tokenId".into(), n(1)),
            ("leftDiff".into(), CanonicalValue::BigInt(0.into())),
            ("rightDiff".into(), CanonicalValue::BigInt(0.into())),
            ("collateralDiff".into(), CanonicalValue::BigInt(0.into())),
            ("ondeltaDiff".into(), CanonicalValue::BigInt((-1).into())),
        ])];
        assert!(
            !xln_rscore_engine::can_auto_approve_settlement_ops(&ops, false, true)
                .expect("auto-approve policy")
        );
    }
}
