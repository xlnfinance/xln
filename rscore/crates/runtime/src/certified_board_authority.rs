//! Entity-certified board authority read by Account verification.
//!
//! The authority is resolved straight from the Entity-committed
//! `certified_board_state`, the same tree the checkpoint graph is projected
//! from. Nothing is copied into the live replica, so a `BoardActivated`
//! committed by frame N is visible to frame N+1 inside the same process,
//! exactly like the TypeScript `resolveObserverCertifiedBoardRecord`.
//! Account input bytes never select or supply a board, and a missing exact
//! record means the peer is a lazy Entity rather than an implicit
//! compatibility fallback.

use xln_rscore_batch::{AccountInputBoardAuthority, BatchError, CertifiedBoardAuthorityResolver};
use xln_rscore_engine::CertifiedBoardAuthority;
use xln_rscore_entity_kernel::{CertifiedBoardRecord, CertifiedBoardState};

/// Borrowed view over one Entity's committed certified board tree. It owns no
/// records: every lookup reads the committed state, so the live process can
/// never answer with a board that a committed rotation already replaced.
#[derive(Clone, Copy, Debug, Default)]
pub struct CertifiedBoardAuthorityView<'a> {
    state: Option<&'a CertifiedBoardState>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct EntityCommandCertifiedBoard {
    pub board_hash: [u8; 32],
    pub board_epoch: u64,
}

impl<'a> CertifiedBoardAuthorityView<'a> {
    pub fn new(state: Option<&'a CertifiedBoardState>) -> Self {
        Self { state }
    }

    pub fn stack_key(&self) -> Option<[u8; 32]> {
        self.state.map(|state| state.stack_key)
    }

    pub fn root(&self) -> Option<[u8; 32]> {
        self.state.map(|state| state.board_registry_root)
    }

    fn record(&self, entity_id: &[u8; 32]) -> Option<&'a CertifiedBoardRecord> {
        self.state?.resolve(entity_id)
    }

    /// Exact currently registered board accepted by Depository for outer
    /// `processBatch` authorization. Historical boards are deliberately not
    /// returned: their seven-day window is dispute evidence only.
    pub fn current_board_hash(&self, entity_id: &[u8; 32]) -> Option<[u8; 32]> {
        self.record(entity_id).map(|record| record.board_hash)
    }

    pub(crate) fn current_authority(
        &self,
        entity_id: &[u8; 32],
    ) -> Option<CertifiedBoardAuthority> {
        self.record(entity_id).map(CertifiedBoardRecord::authority)
    }

    pub(crate) fn entity_command_board(
        &self,
        entity_id: &[u8; 32],
    ) -> Option<EntityCommandCertifiedBoard> {
        self.record(entity_id)
            .map(|record| EntityCommandCertifiedBoard {
                board_hash: record.board_hash,
                board_epoch: record.board_epoch,
            })
    }
}

impl CertifiedBoardAuthorityResolver for CertifiedBoardAuthorityView<'_> {
    type Error = BatchError;

    fn resolve_certified_board(
        &self,
        peer_entity_id: &[u8; 32],
    ) -> Result<AccountInputBoardAuthority, Self::Error> {
        Ok(match self.record(peer_entity_id) {
            Some(record) => AccountInputBoardAuthority::Certified(record.authority()),
            None => AccountInputBoardAuthority::Lazy,
        })
    }
}

/// The registered board of one Entity on the network that its profile names,
/// over every local Entity. Registries all count from 1, so the same id in
/// another registry is another company and never answers. Local Entities read
/// the chain at their own pace: the registry counts one epoch per activation, so
/// the highest epoch is the board of now and only two boards of it conflict.
pub(crate) fn current_authority_on_stack<'a>(
    boards: impl Iterator<Item = CertifiedBoardAuthorityView<'a>>,
    stack_key: Option<[u8; 32]>,
    entity_id: &[u8; 32],
) -> Result<Option<CertifiedBoardAuthority>, String> {
    let mut authority: Option<CertifiedBoardAuthority> = None;
    for candidate in boards
        .filter(|view| view.stack_key() == stack_key)
        .filter_map(|view| view.current_authority(entity_id))
    {
        let known_epoch = authority.map(|current| current.board_epoch);
        if known_epoch > Some(candidate.board_epoch) {
            continue;
        }
        if known_epoch == Some(candidate.board_epoch) && authority != Some(candidate) {
            return Err(format!(
                "RRS_PROFILE_ROUTE_AUTHORITY_CONFLICT:{}",
                hex::encode(entity_id)
            ));
        }
        authority = Some(candidate);
    }
    Ok(authority)
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_entity_kernel::CertifiedBoardSource;

    fn registry(stack_key: [u8; 32], board_hash: [u8; 32]) -> CertifiedBoardState {
        registry_at(stack_key, board_hash, 0)
    }

    fn registry_at(
        stack_key: [u8; 32],
        board_hash: [u8; 32],
        board_epoch: u64,
    ) -> CertifiedBoardState {
        let mut state = CertifiedBoardState::empty(stack_key);
        state
            .put(CertifiedBoardRecord {
                stack_key,
                entity_id: company(),
                board_hash,
                board_epoch,
                previous_board_hash: [0; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: CertifiedBoardSource::EntityRegistered,
            })
            .expect("registration");
        state
    }

    fn company() -> [u8; 32] {
        let mut id = [0; 32];
        id[31] = 2;
        id
    }

    #[test]
    fn the_same_number_on_two_networks_is_two_companies() {
        let states = [
            registry([0xa1; 32], [0x11; 32]),
            registry([0xb2; 32], [0x22; 32]),
        ];
        let board = |stack_key| {
            let views = states
                .iter()
                .map(|state| CertifiedBoardAuthorityView::new(Some(state)));
            current_authority_on_stack(views, stack_key, &company())
                .map(|found| found.map(|authority| authority.registered_board_hash))
        };
        assert_eq!(board(Some([0xa1; 32])), Ok(Some([0x11; 32])));
        assert_eq!(board(Some([0xb2; 32])), Ok(Some([0x22; 32])));
        assert_eq!(board(Some([0xc3; 32])), Ok(None));
        assert_eq!(board(None), Ok(None));
    }

    #[test]
    fn a_local_entity_that_reads_the_chain_late_is_no_conflict() {
        let late = registry_at([0xa1; 32], [0x11; 32], 1);
        let current = registry_at([0xa1; 32], [0x22; 32], 2);
        for states in [[&late, &current], [&current, &late]] {
            let views = states
                .into_iter()
                .map(|state| CertifiedBoardAuthorityView::new(Some(state)));
            let found = current_authority_on_stack(views, Some([0xa1; 32]), &company());
            assert_eq!(
                found.map(|authority| authority.map(|board| board.registered_board_hash)),
                Ok(Some([0x22; 32]))
            );
        }
    }

    #[test]
    fn two_boards_inside_one_network_stay_a_conflict() {
        let states = [
            registry([0xa1; 32], [0x11; 32]),
            registry([0xa1; 32], [0x22; 32]),
        ];
        let views = states
            .iter()
            .map(|state| CertifiedBoardAuthorityView::new(Some(state)));
        let refused = current_authority_on_stack(views, Some([0xa1; 32]), &company());
        assert!(refused.unwrap_err().contains("AUTHORITY_CONFLICT"));
    }
}
