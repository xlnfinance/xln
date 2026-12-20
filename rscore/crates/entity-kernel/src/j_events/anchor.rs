//! Entity transition for an internally proposed j_anchor. This verifies the
//! signed claim against the current board. It neither fetches storage proofs
//! nor admits a raw anchor as Runtime input or an EntityCommand.
mod decode;
mod roots;

use std::collections::BTreeMap;

use ethabi::ethereum_types::U256;
use num_bigint::BigInt;
use xln_rscore_engine::recover_signer_address;
use xln_rscore_protocol::{CanonicalValue as V, hex_util::encode_hex_prefixed as hex};

use super::ingress::{invalid, number};
use super::{JHistoryStorageAnchor, j_history_anchor_claim_digest, j_history_anchor_root};
use crate::{
    CanonicalEntityTx, CertifiedBoardState, EntityFrameAuthority, EntityKernelError,
    EntityStateSlice, EntityTxKind, command::assert_canonical_signature,
};

type Result<T> = std::result::Result<T, EntityKernelError>;

struct Anchor {
    entity: [u8; 32],
    chain: u64,
    depository: [u8; 20],
    registry: [u8; 20],
    signer: String,
    signature: [u8; 65],
    base: u64,
    claim: JHistoryStorageAnchor,
    token_count: U256,
    board: CertifiedBoardState,
    reserves: BTreeMap<u16, BigInt>,
    batch: u64,
    action: Option<U256>,
}

impl Anchor {
    fn authenticate(&self, state: &EntityStateSlice) -> Result<()> {
        if self.values_root(
            self.board.board_registry_root,
            &self.reserves,
            self.batch,
            self.action,
        )? != self.claim.proven_values_root
        {
            return Err(invalid("J_ANCHOR_VALUES_ROOT_MISMATCH"));
        }
        let digest =
            j_history_anchor_claim_digest(&state.entity_id, &self.signer, self.base, &self.claim)?;
        if assert_canonical_signature(&self.signature).is_err()
            || recover_signer_address(&digest, &self.signature)
                .map(|address| hex(&address))
                .as_ref()
                != Some(&self.signer)
        {
            return Err(invalid("J_ANCHOR_PROPOSER_SIGNATURE_INVALID"));
        }
        Ok(())
    }

    fn finality(&self, entity_height: u64, root: [u8; 32]) -> Result<V> {
        Ok(V::Object(vec![
            (
                "jurisdictionRef".into(),
                V::String(self.claim.jurisdiction_ref.clone()),
            ),
            ("baseHeight".into(), number(self.base, "baseHeight")?),
            (
                "finalizedThroughHeight".into(),
                number(self.claim.anchor_height, "anchorHeight")?,
            ),
            (
                "tipBlockHash".into(),
                V::String(hex(&self.claim.anchor_block_hash)),
            ),
            ("eventHistoryRoot".into(), V::String(hex(&root))),
            ("proposerSignerId".into(), V::String(self.signer.clone())),
            ("proposerSignature".into(), V::String(hex(&self.signature))),
            (
                "entityHeight".into(),
                number(entity_height, "entityHeight")?,
            ),
        ]))
    }

    fn check_local(
        &self,
        state: &EntityStateSlice,
        authority: &EntityFrameAuthority,
        has_active_account_locks_or_pulls: bool,
    ) -> Result<()> {
        if authority
            .config
            .jurisdiction
            .as_ref()
            .is_some_and(|jurisdiction| jurisdiction.field("registrationBlock").is_some())
        {
            return Err(invalid("J_ANCHOR_APPLY_REGISTRATION_BLOCK_SET"));
        }
        if [&state.in_debts_by_token, &state.out_debts_by_token]
            .into_iter()
            .flatten()
            .any(|ledger| !ledger.is_empty())
        {
            return Err(invalid("J_ANCHOR_APPLY_DEBT_PRESENT"));
        }
        if has_active_account_locks_or_pulls {
            return Err(invalid("J_ANCHOR_APPLY_ACCOUNT_LOCKS_OR_PULLS_PRESENT"));
        }
        if state.j_batch_state.as_ref().is_some_and(|batch| {
            batch.sent_batch.is_some()
                || !batch.superseded_batches.is_empty()
                || crate::local_control::has_queued_batch_work(batch)
        }) {
            return Err(invalid("J_ANCHOR_APPLY_SENT_BATCH_PRESENT"));
        }
        if state
            .entity_registry_action_state
            .as_ref()
            .is_some_and(|action| action.pending.is_some())
        {
            return Err(invalid("J_ANCHOR_APPLY_ACTION_PENDING"));
        }
        if state.certified_board_state.as_ref().is_some_and(|board| {
            board.board_registry_root
                != CertifiedBoardState::empty(self.board.stack_key).board_registry_root
        }) {
            return Err(invalid("J_ANCHOR_APPLY_BOARD_REGISTRY_NOT_EMPTY"));
        }
        Ok(())
    }

    // Build the changed families off-state. A newer local nonce, for example,
    // can invalidate the post-fold root even when the signed input is valid.
    fn install(
        mut self,
        state: &mut EntityStateSlice,
        authority: &EntityFrameAuthority,
        has_active_account_locks_or_pulls: bool,
    ) -> Result<()> {
        self.check_local(state, authority, has_active_account_locks_or_pulls)?;
        let proven = self
            .action
            .ok_or_else(|| invalid("J_ANCHOR_APPLY_ACTION_NONCE_UNPROVEN"))?;
        let mut action = state.entity_registry_action_state.clone();
        if action.is_some() || !proven.is_zero() {
            action.get_or_insert_default().confirmed_nonce = proven;
        }
        let mut batch = state.j_batch_state.clone();
        if batch.is_some() || self.batch > 0 {
            let draft = batch.get_or_insert_default();
            draft.entity_nonce = Some(draft.entity_nonce.unwrap_or_default().max(self.batch));
        }
        let root = j_history_anchor_root(&self.claim)?;
        self.board.advance_finality(
            self.claim.anchor_height,
            self.claim.anchor_block_hash,
            root,
        )?;
        let height = state
            .height
            .checked_add(1)
            .ok_or_else(|| invalid("J_ANCHOR_ENTITY_HEIGHT_OVERFLOW"))?;
        let finality = self.finality(height, root)?;
        let written = self.values_root(
            self.board.board_registry_root,
            &self.reserves,
            batch
                .as_ref()
                .and_then(|v| v.entity_nonce)
                .unwrap_or_default(),
            Some(
                action
                    .as_ref()
                    .map(|v| v.confirmed_nonce)
                    .unwrap_or_default(),
            ),
        )?;
        if written != self.claim.proven_values_root {
            return Err(invalid("J_ANCHOR_APPLY_VALUES_ROOT_MISMATCH"));
        }
        state.reserves = self.reserves;
        state.entity_registry_action_state = action;
        state.j_batch_state = batch;
        state.last_finalized_j_height = self.claim.anchor_height;
        state.j_history_finality = Some(finality);
        state.certified_board_state = Some(self.board);
        Ok(())
    }
}

/// Returns false only for authenticated redelivery already covered by finality.
/// No state or board nodes are published on failure.
pub fn apply_j_history_anchor(
    state: &mut EntityStateSlice,
    authority: &EntityFrameAuthority,
    tx: &CanonicalEntityTx,
) -> Result<bool> {
    apply_j_history_anchor_with_account_conditions(state, authority, tx, false)
}

pub fn apply_j_history_anchor_with_account_conditions(
    state: &mut EntityStateSlice,
    authority: &EntityFrameAuthority,
    tx: &CanonicalEntityTx,
    has_active_account_locks_or_pulls: bool,
) -> Result<bool> {
    if tx.kind != EntityTxKind::JAnchor || tx.frame_data() != Some(&tx.wire_data) {
        return Err(invalid("J_ANCHOR_TX_INVALID"));
    }
    let authority = authority
        .validate_and_normalize()
        .map_err(|e| invalid(e.to_string()))?;
    if authority.config.validators.len() != 1 {
        return Err(invalid("J_ANCHOR_SINGLE_SIGNER_ONLY"));
    }
    let anchor = Anchor::decode(state, &authority, &tx.wire_data)?;
    anchor.authenticate(state)?;
    if state.j_history_finality.is_some() {
        if anchor.claim.anchor_height <= state.last_finalized_j_height {
            return Ok(false);
        }
        return Err(invalid("J_ANCHOR_FINALITY_EXISTS"));
    }
    anchor.install(state, &authority, has_active_account_locks_or_pulls)?;
    Ok(true)
}
