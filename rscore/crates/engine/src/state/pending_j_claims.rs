use super::*;
use crate::PendingJClaim;

const MAX_SAFE_HEIGHT: u64 = 9_007_199_254_740_991;

fn height_key(height: u64) -> Vec<u8> {
    let mut key = vec![0_u8; 32];
    key[24..].copy_from_slice(&height.to_be_bytes());
    key
}

fn decode_height_key(key: &[u8]) -> Result<u64, StateError> {
    match key.split_at_checked(24) {
        Some((zeros, height)) if zeros.iter().all(|byte| *byte == 0) => height
            .try_into()
            .map(u64::from_be_bytes)
            .map_err(|_| StateError::PersistentMap("J_CLAIM_KEY_SHAPE".into())),
        _ => Err(StateError::PersistentMap("J_CLAIM_KEY_SHAPE".into())),
    }
}

/// Claims at jurisdiction heights that only one side has confirmed.
impl AccountState {
    pub fn pending_j_claim(&self, height: u64) -> Option<&PendingJClaim> {
        self.pending_j_claims.get(&height_key(height))
    }

    pub fn pending_j_claims(&self) -> Result<Vec<(u64, PendingJClaim)>, StateError> {
        self.pending_j_claims
            .iter()
            .map(|(key, claim)| Ok((decode_height_key(key)?, claim.clone())))
            .collect()
    }

    pub fn pending_j_claims_root(&self) -> [u8; 32] {
        self.pending_j_claims.root_hash()
    }

    pub fn pending_j_claim_count(&self) -> usize {
        self.pending_j_claims.len()
    }

    pub fn pending_j_claim_node_records(&self) -> Vec<PersistentNodeRecord<PendingJClaim>> {
        self.pending_j_claims.node_records()
    }

    pub fn pending_j_claim_node_changes_since(
        &self,
        prior: &Self,
    ) -> PersistentNodeChanges<PendingJClaim> {
        self.pending_j_claims
            .node_changes_since(&prior.pending_j_claims)
    }

    pub(crate) fn put_pending_j_claim(
        &mut self,
        height: u64,
        claim: PendingJClaim,
    ) -> Result<(), StateError> {
        let digest = canonical_digest(claim.canonical())?;
        self.pending_j_claims = self
            .pending_j_claims
            .updated(height_key(height), claim, digest)
            .map_err(|error| StateError::PersistentMap(error.to_string()))?;
        Ok(())
    }

    /// Finality at a height settles every claim up to it; later claims keep waiting.
    pub(crate) fn prune_j_claims_through(&mut self, height: u64) -> Result<(), StateError> {
        for (claimed, _) in self.pending_j_claims()? {
            if claimed <= height {
                self.pending_j_claims = self
                    .pending_j_claims
                    .removed(&height_key(claimed))
                    .map_err(|error| StateError::PersistentMap(error.to_string()))?;
            }
        }
        Ok(())
    }

    /// Install stored claims. A height that is repeated, zero, already final or
    /// not a safe integer is a corrupt store, never an Account.
    pub fn restore_pending_j_claims(
        &mut self,
        entries: Vec<(u64, PendingJClaim)>,
    ) -> Result<(), StateError> {
        for (height, claim) in entries {
            if height <= self.last_finalized_j_height || height > MAX_SAFE_HEIGHT {
                return Err(StateError::JClaim(format!(
                    "ACCOUNT_J_CLAIM_STORED_HEIGHT_INVALID:{height}"
                )));
            }
            if self.pending_j_claim(height).is_some() {
                return Err(StateError::JClaim(format!(
                    "ACCOUNT_J_CLAIM_STORED_DUPLICATE:{height}"
                )));
            }
            self.put_pending_j_claim(height, claim)?;
        }
        Ok(())
    }
}
