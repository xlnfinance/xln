//! Which reveals a user has to copy to a Target registry. TS `runtime/registration/reveal-carrier`.
use super::*;
use xln_rscore_batch::AccountId;

/// The slot of one hash ladder in the registries of two chains. Its content is its name, and two routes on one slot are
/// one entry.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct RevealCarry {
    pub full_hash: [u8; 32],
    pub partial_root: [u8; 32],
    pub source: String,
    pub target: String,
}

impl RevealCarry {
    pub fn ladder_hash(&self) -> [u8; 32] {
        crate::j_batch::ladder_hash(&self.full_hash, &self.partial_root)
    }
}

/// The Source Accounts of the Hub whose dispute window limits the reveals of the batch. TS `evidenceDeadlines`.
pub fn source_accounts_of_reveals(
    state: &EntityStateSlice,
    batch: &crate::JBatch,
) -> Result<BTreeSet<AccountId>, EntityKernelError> {
    let mut accounts = BTreeSet::new();
    if batch.hash_ladder_registrations.is_empty() {
        return Ok(accounts);
    }
    for route in stored_routes(state) {
        let Some(pull) = field(route, "sourcePull") else {
            continue;
        };
        let ladder = pull_ladder(pull)?;
        if !batch
            .hash_ladder_registrations
            .iter()
            .any(|reveal| (reveal.full_hash, reveal.partial_root) == ladder)
        {
            continue;
        }
        if let Some(peer) = source_account(state, route) {
            let peer = canonical_hex32(&peer, "CROSS_J_SOURCE_PEER")?;
            accounts.insert(AccountId::from_bytes(peer));
        }
    }
    Ok(accounts)
}

/// Every open swap that pays this Entity, with the Hub of its Target Account. TS `listDueSlots` before it reads the dispute.
pub fn open_target_swaps(
    state: &EntityStateSlice,
) -> Result<Vec<([u8; 32], RevealCarry)>, EntityKernelError> {
    let mut open = Vec::new();
    for route in routes_as(state, "target", "counterpartyEntityId") {
        let Some(pull) = field(route, "targetPull").filter(|_| !terminal_route(route)) else {
            continue;
        };
        let (full_hash, partial_root) = pull_ladder(pull)?;
        let of_leg = |leg, name| {
            nested_text(route, leg, name)
                .map(str::to_ascii_lowercase)
                .ok_or_else(|| {
                    cross_j_event_invalid(format!("CROSS_J_LEG_FIELD_MISSING:{leg}:{name}"))
                })
        };
        let carry = RevealCarry {
            full_hash,
            partial_root,
            source: of_leg("source", "jurisdiction")?,
            target: of_leg("target", "jurisdiction")?,
        };
        let hub = canonical_hex32(&of_leg("target", "entityId")?, "CROSS_J_TARGET_HUB")?;
        open.push((hub, carry));
    }
    Ok(open)
}
