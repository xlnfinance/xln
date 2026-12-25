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

/// An open swap that pays this Entity: the Hub of its Target Account, if the route can name it, and what to copy.
pub type OpenTargetSwap = (Option<[u8; 32]>, Result<RevealCarry, EntityKernelError>);

/// Every open swap that pays this Entity. One that cannot be read says nothing about the others. TS `listOpenClaims`
/// before it reads the dispute.
pub fn open_target_swaps(state: &EntityStateSlice) -> Vec<OpenTargetSwap> {
    routes_as(state, "target", "counterpartyEntityId")
        .filter(|route| !terminal_route(route))
        .filter_map(|route| Some((route, field(route, "targetPull")?)))
        .map(|(route, pull)| {
            let hub = nested_text(route, "target", "entityId")
                .and_then(|hub| canonical_hex32(hub, "CROSS_J_TARGET_HUB").ok());
            (hub, reveal_carry(route, pull))
        })
        .collect()
}

fn reveal_carry(
    route: &CanonicalValue,
    pull: &CanonicalValue,
) -> Result<RevealCarry, EntityKernelError> {
    let (full_hash, partial_root) = pull_ladder(pull)?;
    let chain_of = |leg| {
        nested_text(route, leg, "jurisdiction")
            .map(str::to_ascii_lowercase)
            .ok_or_else(|| {
                cross_j_event_invalid(format!("CROSS_J_LEG_FIELD_MISSING:{leg}:jurisdiction"))
            })
    };
    Ok(RevealCarry {
        full_hash,
        partial_root,
        source: chain_of("source")?,
        target: chain_of("target")?,
    })
}
