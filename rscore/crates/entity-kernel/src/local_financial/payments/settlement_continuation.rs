use super::*;
use crate::{AdmittedLocalEntityTx, CanonicalEntityTx, EntityTxKind};

pub(crate) enum ContinuationDisposition {
    Wait,
    Discard(&'static str),
    Execute,
}

fn admitted(
    kind: EntityTxKind,
    data: Vec<(String, CanonicalValue)>,
    signer: &str,
) -> Result<AdmittedLocalEntityTx, EntityKernelError> {
    let tx = CanonicalEntityTx::from_frame_projection(kind, CanonicalValue::Object(data))
        .map_err(|error| invalid("settlementContinuation", error.to_string()))?;
    Ok(AdmittedLocalEntityTx {
        signer_id: signer.into(),
        // These derived financial operations cannot create governance proposals;
        // their reducers do not read the command board epoch.
        board_epoch: 0,
        tx: crate::decode_local_entity_tx(&tx)?
            .ok_or_else(|| invalid("settlementContinuation", "DERIVED_TX_UNSUPPORTED"))?,
    })
}

pub(crate) fn select_continuation(
    state: &EntityStateSlice,
    counterparty: &str,
    continuation: &CanonicalValue,
    views: &std::collections::BTreeMap<String, LocalAccountFinancialView>,
    queued_transition: bool,
    txs: &[AdmittedLocalEntityTx],
) -> Result<ContinuationDisposition, EntityKernelError> {
    const KIND: &str = "settlementContinuation";
    let owner = entity_word(&state.entity_id, KIND)?;
    let peer = entity_word(counterparty, KIND)?;
    let account = view(views, counterparty, KIND)?;
    if queued_transition || account.settlement_transition_pending {
        return Ok(ContinuationDisposition::Wait);
    }
    let Some(StoredWorkspace {
        fields: workspace,
        hash,
    }) = stored_workspace(state, counterparty, account, KIND)?
    else {
        return Ok(ContinuationDisposition::Discard("workspace missing"));
    };
    let fields = object(continuation, KIND, "CONTINUATION_OBJECT")?;
    if required(fields, "workspaceHash", KIND)? != &CanonicalValue::String(hash) {
        return Ok(ContinuationDisposition::Discard("workspace changed"));
    }
    let status = string(required(workspace, "status", KIND)?, KIND, "STATUS")?;
    if status == "submitted" {
        return Ok(ContinuationDisposition::Discard("already submitted"));
    }
    if status != "ready_to_submit" {
        return Ok(ContinuationDisposition::Wait);
    }
    if boolean(
        required(workspace, "executorIsLeft", KIND)?,
        KIND,
        "EXECUTOR",
    )? != local_is_left(state, counterparty)
    {
        return Err(invalid(KIND, "SETTLEMENT_CONTINUATION_EXECUTOR_MISMATCH"));
    }
    // A recovered batch leaves first and spends reserve that this simulation cannot see.
    if state.j_batch_state.as_ref().is_some_and(|batch| {
        batch.sent_batch.is_some()
            || !batch.recovery_batches.is_empty()
            || !crate::j_batch::batch_is_empty(&batch.batch)
    }) {
        return Ok(ContinuationDisposition::Wait);
    }
    let nonce = field(workspace, "nonceAtSign").map(|nonce| number(nonce, KIND, "NONCE_AT_SIGN"));
    let deposit = txs.iter().find_map(|tx| match &tx.tx {
        crate::LocalEntityTx::Control(crate::LocalEntityControlTx::R2c {
            receiving_entity,
            counterparty,
            ..
        }) => Some((receiving_entity.unwrap_or(owner), *counterparty)),
        _ => None,
    });
    // A signed workspace without its nonce is damaged; `settle_execute` stops over it.
    if let Some(nonce) = nonce.transpose()?
        && crate::j_batch::chain_refuses_settlement(owner, views, &peer, nonce, deposit)
    {
        return Ok(ContinuationDisposition::Wait);
    }
    Ok(ContinuationDisposition::Execute)
}

/// The settlement, what depends on it and the broadcast, in the order of the signed intent.
pub(crate) fn continuation_txs(
    counterparty: &str,
    continuation: &CanonicalValue,
    signer: &str,
) -> Result<Vec<AdmittedLocalEntityTx>, EntityKernelError> {
    const KIND: &str = "settlementContinuation";
    let fields = object(continuation, KIND, "CONTINUATION_OBJECT")?;
    let CanonicalValue::Array(actions) = required(fields, "actions", KIND)? else {
        return Err(invalid(KIND, "ACTIONS_ARRAY"));
    };
    let mut execute = vec![(
        "counterpartyEntityId".into(),
        CanonicalValue::String(counterparty.into()),
    )];
    if !actions.is_empty() {
        execute.push(("disableC2RShortcut".into(), CanonicalValue::Bool(true)));
    }
    let mut txs = vec![admitted(EntityTxKind::SettleExecute, execute, signer)?];
    for action in actions {
        let action = object(action, KIND, "ACTION_OBJECT")?;
        let action_type = string(required(action, "type", KIND)?, KIND, "ACTION_TYPE")?;
        let (kind, target) = match action_type {
            "r2r" => (EntityTxKind::R2r, "toEntityId"),
            "r2e" => (EntityTxKind::R2e, "receivingEntity"),
            "r2c" => (EntityTxKind::R2c, "counterpartyId"),
            _ => return Err(invalid(KIND, "ACTION_TYPE")),
        };
        let mut data = vec![
            (target.into(), required(action, target, KIND)?.clone()),
            ("tokenId".into(), required(action, "tokenId", KIND)?.clone()),
            ("amount".into(), required(action, "amount", KIND)?.clone()),
        ];
        if kind == EntityTxKind::R2c
            && let Some(value) = field(action, "receivingEntityId")
        {
            data.push(("receivingEntityId".into(), value.clone()));
        }
        txs.push(admitted(kind, data, signer)?);
    }
    if boolean(required(fields, "broadcast", KIND)?, KIND, "BROADCAST")? {
        txs.push(admitted(EntityTxKind::JBroadcast, vec![], signer)?);
    }
    Ok(txs)
}
