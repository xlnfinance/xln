//! Mirrors `core/account/state`.

pub(crate) mod account_replica_shell;
pub(crate) mod delta;
/// No TypeScript twin file: the account's parties, chain and depository live
/// in `core/types/account.ts`, and this module keeps them validated.
pub(crate) mod identity;
pub(crate) mod settlement;

use std::collections::BTreeSet;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use xln_rscore_protocol::{
    CanonicalNumber, CanonicalValue, PersistentNodeChanges, PersistentNodeRecord,
    PersistentRadixMap, RlpWriter, encode_account_state_value, encode_raw_text_key,
    write_account_state_value,
};

use crate::state::delta::MAX_ACCOUNT_TOKEN_ROWS;
use crate::swap::SwapOffer;
use crate::tx::handlers::rebalance::BilateralRebalanceFeePolicy;
use crate::{AccountIdentity, Delta, EntityId, HtlcLock, Side, StateError, TokenId};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RebalanceRefundState {
    pub reason: crate::RebalanceRefundReason,
    pub refunded_amount: num_bigint::BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RebalanceRequestFeeState {
    pub request_id: String,
    pub fee_token_id: TokenId,
    pub fee_paid_upfront: num_bigint::BigInt,
    pub requested_amount: num_bigint::BigInt,
    pub policy_version: u64,
    pub requested_at: u64,
    pub requested_by_left: bool,
    pub refund: Option<RebalanceRefundState>,
}

const MAX_ACCOUNT_DISPUTE_SECONDS: u64 = 365 * 24 * 60 * 60;
const MAX_ACCOUNT_HTLC_LOCKS: usize = 32;
pub(crate) const MAX_ACCOUNT_STATE_LEAF_BYTES: usize = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccountDisputeConfig {
    left_response_seconds: u32,
    right_response_seconds: u32,
}

impl AccountDisputeConfig {
    pub fn new(
        left_response_seconds: u64,
        right_response_seconds: u64,
    ) -> Result<Self, StateError> {
        let left_response_seconds = response_seconds("LEFT", left_response_seconds)?;
        let right_response_seconds = response_seconds("RIGHT", right_response_seconds)?;
        let total = u64::from(left_response_seconds) + u64::from(right_response_seconds);
        if total > MAX_ACCOUNT_DISPUTE_SECONDS {
            return Err(StateError::DisputeResponseTotalExceeded(total));
        }
        Ok(Self {
            left_response_seconds,
            right_response_seconds,
        })
    }

    pub const fn left_response_seconds(self) -> u32 {
        self.left_response_seconds
    }

    pub const fn right_response_seconds(self) -> u32 {
        self.right_response_seconds
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LendingIntentKind {
    Fund,
    Borrow,
    Repay,
    Disburse,
    CloseRequest,
    CloseEarly,
    CloseMature,
    DisputeClose,
    ClosePayout,
    CreditRequest,
}

impl LendingIntentKind {
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::Fund => "fund",
            Self::Borrow => "borrow",
            Self::Repay => "repay",
            Self::Disburse => "disburse",
            Self::CloseRequest => "close-request",
            Self::CloseEarly => "close-early",
            Self::CloseMature => "close-mature",
            Self::DisputeClose => "dispute-close",
            Self::ClosePayout => "close-payout",
            Self::CreditRequest => "credit-request",
        }
    }
}

#[derive(Clone)]
pub struct AccountState {
    identity: AccountIdentity,
    dispute_config: AccountDisputeConfig,
    deltas: PersistentRadixMap<Delta>,
    locks: PersistentRadixMap<HtlcLock>,
    lending_intents: Option<PersistentRadixMap<LendingIntentKind>>,
    subcontracts: PersistentRadixMap<crate::lending::LendingCovenant>,
    /// Per-token bilateral fee registers. Owned and interpreted here, unlike
    /// the carried sections below.
    rebalance_fee_policies: PersistentRadixMap<BilateralRebalanceFeePolicy>,
    requested_rebalance: Option<PersistentRadixMap<num_bigint::BigInt>>,
    requested_rebalance_fee_state: Option<PersistentRadixMap<RebalanceRequestFeeState>>,
    /// Cross-j pull commitments, keyed by canonical pullId.
    pulls: PersistentRadixMap<CanonicalValue>,
    /// Resting same-jurisdiction offers, keyed by offer id.
    swap_offers: PersistentRadixMap<SwapOffer>,
    /// Exact shared settlement workspace, including witness Hankos. Account
    /// state commitment projects the same body without Hankos as TypeScript;
    /// the witnesses remain here because submit and crash recovery need the
    /// exact bytes selected by bilateral consensus.
    settlement_workspace: Option<CanonicalValue>,
    j_nonce: u64,
    last_finalized_j_height: u64,
    /// Opaque section roots plus the J-claim accumulators now owned by the
    /// native transition. See `CarriedSections` for the ownership split.
    carried: crate::commitment::CarriedSections,
    /// Content-addressed J-claim proof nodes. `Arc` makes the overwhelmingly
    /// common payment candidate clone O(1); only a J claim path-copies this
    /// small per-Account store through `Arc::make_mut`.
    j_claim_store: Arc<crate::JClaimStore>,
    /// Derived, never compared: the per-section memo for this account's state
    /// root. A payment moves one section; the other four are byte-identical to
    /// the previous commit and are reused instead of being rebuilt, encoded
    /// and hashed again.
    root_cache: crate::commitment::AccountRootCache,
}

/// Everything a checkpoint carries for one account, in the same shape the
/// process seed decodes it from the wire.
pub struct AccountStateSeed {
    pub identity: AccountIdentity,
    pub dispute_config: AccountDisputeConfig,
    pub deltas: Vec<Delta>,
    pub locks: Vec<HtlcLock>,
    pub j_nonce: u64,
    pub last_finalized_j_height: u64,
    pub carried: crate::commitment::CarriedSections,
    pub rebalance_fee_policies: Vec<(TokenId, BilateralRebalanceFeePolicy)>,
    pub swap_offers: Vec<SwapOffer>,
    /// Open lending intents, keyed the way the handlers key them. Empty for a
    /// fresh account; a checkpoint restore hands back exactly what it saved.
    pub lending_intents: Vec<(String, LendingIntentKind)>,
    pub pulls: Vec<(String, CanonicalValue)>,
    pub settlement_workspace: Option<CanonicalValue>,
}

mod lending;

impl AccountState {
    pub fn new(
        identity: AccountIdentity,
        dispute_config: AccountDisputeConfig,
        deltas: Vec<Delta>,
    ) -> Result<Self, StateError> {
        Self::restore(identity, dispute_config, deltas, Vec::new())
    }

    pub fn restore(
        identity: AccountIdentity,
        dispute_config: AccountDisputeConfig,
        deltas: Vec<Delta>,
        locks: Vec<HtlcLock>,
    ) -> Result<Self, StateError> {
        Self::restore_with_journal(identity, dispute_config, deltas, locks, 0, 0)
    }

    /// Restore with the bilateral J journal counters. The payment profile
    /// commits them verbatim; snapshots taken after J events (faucet
    /// reserve-to-collateral, settlements) restore root-identically.
    pub fn restore_with_journal(
        identity: AccountIdentity,
        dispute_config: AccountDisputeConfig,
        deltas: Vec<Delta>,
        locks: Vec<HtlcLock>,
        j_nonce: u64,
        last_finalized_j_height: u64,
    ) -> Result<Self, StateError> {
        Self::restore_full(AccountStateSeed {
            identity,
            dispute_config,
            deltas,
            locks,
            j_nonce,
            last_finalized_j_height,
            carried: crate::commitment::CarriedSections::default(),
            rebalance_fee_policies: Vec::new(),
            swap_offers: Vec::new(),
            lending_intents: Vec::new(),
            pulls: Vec::new(),
            settlement_workspace: None,
        })
    }

    pub fn restore_full(seed: AccountStateSeed) -> Result<Self, StateError> {
        let AccountStateSeed {
            identity,
            dispute_config,
            deltas,
            locks,
            j_nonce,
            last_finalized_j_height,
            carried,
            rebalance_fee_policies,
            swap_offers,
            lending_intents,
            pulls,
            settlement_workspace,
        } = seed;
        if deltas.len() > MAX_ACCOUNT_TOKEN_ROWS {
            return Err(StateError::DeltaRowLimitExceeded {
                context: "decode",
                attempted: deltas.len(),
                maximum: MAX_ACCOUNT_TOKEN_ROWS,
            });
        }
        let mut seen = BTreeSet::new();
        let mut map = PersistentRadixMap::empty();
        for delta in deltas {
            if !seen.insert(delta.token_id()) {
                return Err(StateError::DuplicateToken(delta.token_id()));
            }
            map = put_delta_map(&map, delta)?;
        }
        if locks.len() > MAX_ACCOUNT_HTLC_LOCKS {
            return Err(StateError::HtlcRestoreLimitExceeded {
                actual: locks.len(),
                maximum: MAX_ACCOUNT_HTLC_LOCKS,
            });
        }
        let mut seen_locks = BTreeSet::new();
        let mut lock_map = PersistentRadixMap::empty();
        for lock in locks {
            lock.validate_for_restore()?;
            if !seen_locks.insert(lock.lock_id().to_owned()) {
                return Err(StateError::DuplicateHtlcLock(lock.lock_id().to_owned()));
            }
            lock_map = put_htlc_map(&lock_map, lock)?;
        }
        let mut policy_map = PersistentRadixMap::empty();
        let mut seen_policies = BTreeSet::new();
        for (token_id, policy) in rebalance_fee_policies {
            if !seen_policies.insert(token_id) {
                return Err(StateError::DuplicateToken(token_id));
            }
            policy_map = put_policy_map(&policy_map, token_id, policy)?;
        }
        let mut offer_map = PersistentRadixMap::empty();
        for offer in swap_offers {
            offer_map = put_swap_offer_map(&offer_map, offer)?;
        }
        let mut intent_map = if lending_intents.is_empty() {
            None
        } else {
            Some(PersistentRadixMap::empty())
        };
        for (key, kind) in lending_intents {
            let raw_key = text_key(&key)?;
            let digest = canonical_digest(CanonicalValue::String(kind.wire_name().into()))?;
            let map = intent_map.take().unwrap_or_else(PersistentRadixMap::empty);
            intent_map = Some(
                map.updated(raw_key, kind, digest)
                    .map_err(|error| StateError::PersistentMap(error.to_string()))?,
            );
        }
        let mut pull_map = PersistentRadixMap::empty();
        let mut seen_pulls = BTreeSet::new();
        for (pull_id, pull) in pulls {
            if !seen_pulls.insert(pull_id.clone()) {
                return Err(StateError::AccountStateRoot(format!(
                    "DUPLICATE_PULL:{pull_id}"
                )));
            }
            pull_map = put_canonical_map(&pull_map, &pull_id, pull)?;
        }
        if carried.pulls_root != [0; 32] && pull_map.root_hash() != carried.pulls_root {
            return Err(StateError::AccountStateRoot(
                "PULL_BODY_ROOT_MISMATCH".into(),
            ));
        }
        let requested_rebalance =
            (carried.requested_rebalance_root == [0; 32]).then(PersistentRadixMap::empty);
        let requested_rebalance_fee_state =
            (carried.requested_rebalance_fee_state_root == [0; 32]).then(PersistentRadixMap::empty);
        Ok(Self {
            identity,
            dispute_config,
            deltas: map,
            locks: lock_map,
            lending_intents: intent_map,
            subcontracts: PersistentRadixMap::empty(),
            rebalance_fee_policies: policy_map,
            requested_rebalance,
            requested_rebalance_fee_state,
            pulls: pull_map,
            swap_offers: offer_map,
            settlement_workspace,
            j_nonce,
            last_finalized_j_height,
            carried,
            j_claim_store: Arc::new(crate::JClaimStore::new()),
            root_cache: crate::commitment::AccountRootCache::default(),
        })
    }

    pub const fn identity(&self) -> &AccountIdentity {
        &self.identity
    }

    pub const fn dispute_config(&self) -> AccountDisputeConfig {
        self.dispute_config
    }

    /// Exact TypeScript AccountStateRoot for the isolated payment profile.
    ///
    /// The engine owns payments, swaps, rebalance policy and J-claim progress.
    /// Pulls, subcontracts, requested-rebalance bodies and settlement
    /// workspaces remain explicit integration boundaries; a transition that
    /// would need an opaque body fails loudly.
    /// Section roots this account currently commits.
    fn payment_roots(&self) -> crate::commitment::PaymentAccountRoots {
        crate::commitment::PaymentAccountRoots {
            deltas: self.deltas.root_hash(),
            locks: self.locks.root_hash(),
            lending_intents: self
                .lending_intents
                .as_ref()
                .map_or([0; 32], PersistentRadixMap::root_hash),
            rebalance_fee_policies: self.rebalance_fee_policies.root_hash(),
            swap_offers: self.swap_offers.root_hash(),
            requested_rebalance: self.requested_rebalance.as_ref().map_or(
                self.carried.requested_rebalance_root,
                PersistentRadixMap::root_hash,
            ),
            requested_rebalance_fee_state: self.requested_rebalance_fee_state.as_ref().map_or(
                self.carried.requested_rebalance_fee_state_root,
                PersistentRadixMap::root_hash,
            ),
            pulls: self.pulls.root_hash(),
        }
    }

    fn journal(&self) -> crate::commitment::AccountJournal {
        crate::commitment::AccountJournal {
            j_nonce: self.j_nonce,
            last_finalized_j_height: self.last_finalized_j_height,
        }
    }

    /// Recompute exactly the sections whose inputs moved and refresh the memo.
    ///
    /// Called once per candidate, after its transitions are applied: from then
    /// on every read of this account's state root — the leaf digest, the query
    /// page, the parity check — is a memo hit.
    pub fn refresh_account_state_root(&mut self) -> Result<[u8; 32], StateError> {
        let roots = self.payment_roots();
        let journal = self.journal();
        crate::commitment::refresh_payment_account_state_root(
            &mut self.root_cache,
            &self.identity,
            self.dispute_config,
            &roots,
            &journal,
            &self.carried,
            self.settlement_workspace.as_ref(),
        )
    }

    pub fn payment_profile_account_state_root(&self) -> Result<[u8; 32], StateError> {
        if let Some(root) = crate::commitment::cached_payment_account_state_root(
            &self.root_cache,
            self.dispute_config,
            &self.payment_roots(),
            &self.journal(),
            &self.carried,
            self.settlement_workspace.as_ref(),
        ) {
            return Ok(root);
        }
        crate::commitment::payment_account_state_root(
            &self.identity,
            self.dispute_config,
            self.payment_roots(),
            self.journal(),
            &self.carried,
            self.settlement_workspace.as_ref(),
        )
    }

    pub fn delta(&self, token_id: TokenId) -> Option<&Delta> {
        self.deltas.get(&token_id.radix_key())
    }

    /// Every delta row in ascending token order, the order a frame lists them.
    pub fn deltas(&self) -> impl Iterator<Item = &Delta> {
        self.deltas.iter().map(|(_, delta)| delta)
    }

    pub fn delta_count(&self) -> usize {
        self.deltas.len()
    }

    pub fn deltas_root(&self) -> [u8; 32] {
        self.deltas.root_hash()
    }

    pub fn lending_intents_root(&self) -> Option<[u8; 32]> {
        self.lending_intents
            .as_ref()
            .map(PersistentRadixMap::root_hash)
    }

    pub fn lending_intent_count(&self) -> usize {
        self.lending_intents
            .as_ref()
            .map_or(0, PersistentRadixMap::len)
    }

    pub fn rebalance_policy(&self, token_id: TokenId) -> Option<&BilateralRebalanceFeePolicy> {
        self.rebalance_fee_policies.get(&token_id.radix_key())
    }

    pub(crate) fn rebalance_policies(&self) -> impl Iterator<Item = &BilateralRebalanceFeePolicy> {
        self.rebalance_fee_policies.iter().map(|(_, policy)| policy)
    }

    pub fn rebalance_fee_policies_root(&self) -> [u8; 32] {
        self.rebalance_fee_policies.root_hash()
    }

    pub fn rebalance_fee_policy_count(&self) -> usize {
        self.rebalance_fee_policies.len()
    }

    pub fn requested_rebalance(&self, token_id: TokenId) -> Option<&num_bigint::BigInt> {
        self.requested_rebalance
            .as_ref()?
            .get(&token_id.radix_key())
    }

    /// Every requested collateral amount in ascending token order.
    ///
    /// The parent Entity derives its runnable rebalance work index from the
    /// exact Account leaf. Exposing the resident values avoids a parallel
    /// scheduler cache or a checkpoint-only projection.
    pub fn requested_rebalance_amounts(&self) -> impl Iterator<Item = &num_bigint::BigInt> {
        self.requested_rebalance
            .iter()
            .flat_map(|amounts| amounts.iter())
            .map(|(_, amount)| amount)
    }

    pub fn requested_rebalance_entries(
        &self,
    ) -> Result<Vec<(TokenId, num_bigint::BigInt)>, StateError> {
        let Some(amounts) = self.requested_rebalance.as_ref() else {
            return Ok(Vec::new());
        };
        amounts
            .iter()
            .map(|(key, amount)| Ok((decode_token_radix_key(key)?, amount.clone())))
            .collect()
    }

    pub fn requested_rebalance_fee_entries(
        &self,
    ) -> Result<Vec<(TokenId, RebalanceRequestFeeState)>, StateError> {
        let Some(fees) = self.requested_rebalance_fee_state.as_ref() else {
            return Ok(Vec::new());
        };
        fees.iter()
            .map(|(key, fee)| Ok((decode_token_radix_key(key)?, fee.clone())))
            .collect()
    }

    pub fn requested_rebalance_fee_state(
        &self,
        token_id: TokenId,
    ) -> Option<&RebalanceRequestFeeState> {
        self.requested_rebalance_fee_state
            .as_ref()?
            .get(&token_id.radix_key())
    }

    pub fn requested_rebalance_root(&self) -> [u8; 32] {
        self.requested_rebalance.as_ref().map_or(
            self.carried.requested_rebalance_root,
            PersistentRadixMap::root_hash,
        )
    }

    pub fn requested_rebalance_count(&self) -> usize {
        self.requested_rebalance
            .as_ref()
            .map_or(0, PersistentRadixMap::len)
    }

    pub fn requested_rebalance_fee_state_root(&self) -> [u8; 32] {
        self.requested_rebalance_fee_state.as_ref().map_or(
            self.carried.requested_rebalance_fee_state_root,
            PersistentRadixMap::root_hash,
        )
    }

    pub fn requested_rebalance_fee_state_count(&self) -> usize {
        self.requested_rebalance_fee_state
            .as_ref()
            .map_or(0, PersistentRadixMap::len)
    }

    pub fn install_requested_rebalance(
        &mut self,
        amounts: Vec<(TokenId, num_bigint::BigInt)>,
        fees: Vec<(TokenId, RebalanceRequestFeeState)>,
    ) -> Result<(), StateError> {
        let mut amount_map = PersistentRadixMap::empty();
        for (token_id, amount) in amounts {
            amount_map = put_requested_rebalance_map(&amount_map, token_id, amount)?;
        }
        let mut fee_map = PersistentRadixMap::empty();
        for (token_id, fee) in fees {
            fee_map = put_requested_rebalance_fee_map(&fee_map, token_id, fee)?;
        }
        if amount_map.root_hash() != self.carried.requested_rebalance_root
            || fee_map.root_hash() != self.carried.requested_rebalance_fee_state_root
        {
            return Err(StateError::AccountStateRoot(
                "REQUESTED_REBALANCE_BODY_ROOT_MISMATCH".into(),
            ));
        }
        self.requested_rebalance = Some(amount_map);
        self.requested_rebalance_fee_state = Some(fee_map);
        Ok(())
    }

    pub fn swap_offer(&self, offer_id: &str) -> Option<&SwapOffer> {
        let raw_key = encode_raw_text_key(offer_id).ok()?;
        self.swap_offers.get(&raw_key)
    }

    pub fn pull(&self, pull_id: &str) -> Option<&CanonicalValue> {
        let raw_key = encode_raw_text_key(pull_id).ok()?;
        self.pulls.get(&raw_key)
    }

    pub fn pulls(&self) -> impl Iterator<Item = (&[u8], &CanonicalValue)> {
        self.pulls.iter()
    }

    pub fn pull_ids(&self) -> Result<Vec<String>, StateError> {
        self.pulls
            .iter()
            .map(|(key, _)| decode_raw_text_key(key))
            .collect()
    }

    pub fn pull_count(&self) -> usize {
        self.pulls.len()
    }

    pub fn pulls_root(&self) -> [u8; 32] {
        self.pulls.root_hash()
    }

    pub const fn settlement_workspace(&self) -> Option<&CanonicalValue> {
        self.settlement_workspace.as_ref()
    }

    pub(crate) fn set_settlement_workspace(&mut self, workspace: CanonicalValue) {
        self.settlement_workspace = Some(workspace);
    }

    pub(crate) fn clear_settlement_workspace(&mut self) {
        self.settlement_workspace = None;
    }

    pub fn swap_offers(&self) -> impl Iterator<Item = &SwapOffer> {
        self.swap_offers.iter().map(|(_, offer)| offer)
    }

    pub fn swap_offer_count(&self) -> usize {
        self.swap_offers.len()
    }

    pub fn swap_offers_root(&self) -> [u8; 32] {
        self.swap_offers.root_hash()
    }

    pub fn htlc_lock(&self, lock_id: &str) -> Option<&HtlcLock> {
        let raw_key = encode_raw_text_key(lock_id).ok()?;
        self.locks.get(&raw_key)
    }

    pub fn htlc_count(&self) -> usize {
        self.locks.len()
    }

    /// Whether another lock must wait for an existing lock to resolve.
    pub fn htlc_slots_full(&self) -> bool {
        self.locks.len() >= MAX_ACCOUNT_HTLC_LOCKS
    }

    pub fn htlc_locks_root(&self) -> [u8; 32] {
        self.locks.root_hash()
    }

    pub fn lending_intent(&self, key: &str) -> Option<LendingIntentKind> {
        let raw_key = encode_raw_text_key(key).ok()?;
        self.lending_intents
            .as_ref()
            .and_then(|intents| intents.get(&raw_key))
            .copied()
    }

    pub fn delta_node_changes_since(&self, previous: &Self) -> PersistentNodeChanges<Delta> {
        self.deltas.node_changes_since(&previous.deltas)
    }

    pub fn lending_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<LendingIntentKind> {
        let empty = PersistentRadixMap::empty();
        let current = self.lending_intents.as_ref().unwrap_or(&empty);
        let prior = previous.lending_intents.as_ref().unwrap_or(&empty);
        current.node_changes_since(prior)
    }

    pub fn htlc_node_changes_since(&self, previous: &Self) -> PersistentNodeChanges<HtlcLock> {
        self.locks.node_changes_since(&previous.locks)
    }

    pub fn swap_offer_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<SwapOffer> {
        self.swap_offers.node_changes_since(&previous.swap_offers)
    }

    pub fn pull_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<CanonicalValue> {
        self.pulls.node_changes_since(&previous.pulls)
    }

    pub fn rebalance_policy_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<BilateralRebalanceFeePolicy> {
        self.rebalance_fee_policies
            .node_changes_since(&previous.rebalance_fee_policies)
    }

    pub fn requested_rebalance_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<num_bigint::BigInt> {
        let empty = PersistentRadixMap::empty();
        let current = self.requested_rebalance.as_ref().unwrap_or(&empty);
        let prior = previous.requested_rebalance.as_ref().unwrap_or(&empty);
        current.node_changes_since(prior)
    }

    pub fn requested_rebalance_fee_node_changes_since(
        &self,
        previous: &Self,
    ) -> PersistentNodeChanges<RebalanceRequestFeeState> {
        let empty = PersistentRadixMap::empty();
        let current = self
            .requested_rebalance_fee_state
            .as_ref()
            .unwrap_or(&empty);
        let prior = previous
            .requested_rebalance_fee_state
            .as_ref()
            .unwrap_or(&empty);
        current.node_changes_since(prior)
    }

    /// Every node of one section, for an account the checkpoint has never
    /// seen: there is no prior tree to diff against, so the whole tree is the
    /// change.
    pub fn delta_node_records(&self) -> Vec<PersistentNodeRecord<Delta>> {
        self.deltas.node_records()
    }

    pub fn htlc_node_records(&self) -> Vec<PersistentNodeRecord<HtlcLock>> {
        self.locks.node_records()
    }

    pub fn lending_node_records(&self) -> Vec<PersistentNodeRecord<LendingIntentKind>> {
        self.lending_intents
            .as_ref()
            .map(PersistentRadixMap::node_records)
            .unwrap_or_default()
    }

    pub fn swap_offer_node_records(&self) -> Vec<PersistentNodeRecord<SwapOffer>> {
        self.swap_offers.node_records()
    }

    pub fn pull_node_records(&self) -> Vec<PersistentNodeRecord<CanonicalValue>> {
        self.pulls.node_records()
    }

    pub fn rebalance_policy_node_records(
        &self,
    ) -> Vec<PersistentNodeRecord<BilateralRebalanceFeePolicy>> {
        self.rebalance_fee_policies.node_records()
    }

    pub fn requested_rebalance_node_records(
        &self,
    ) -> Vec<PersistentNodeRecord<num_bigint::BigInt>> {
        self.requested_rebalance
            .as_ref()
            .map(PersistentRadixMap::node_records)
            .unwrap_or_default()
    }

    pub fn requested_rebalance_fee_node_records(
        &self,
    ) -> Vec<PersistentNodeRecord<RebalanceRequestFeeState>> {
        self.requested_rebalance_fee_state
            .as_ref()
            .map(PersistentRadixMap::node_records)
            .unwrap_or_default()
    }

    pub fn htlc_locks(&self) -> impl Iterator<Item = &HtlcLock> {
        self.locks.iter().map(|(_, lock)| lock)
    }

    /// The intents with their original text keys. `encode_raw_text_key` is a
    /// length prefix over the UTF-8 bytes, so the key a checkpoint restores is
    /// the key the handler wrote.
    pub fn lending_intent_entries(&self) -> Result<Vec<(String, LendingIntentKind)>, StateError> {
        let Some(intents) = self.lending_intents.as_ref() else {
            return Ok(Vec::new());
        };
        let mut entries = Vec::with_capacity(intents.len());
        for (key, kind) in intents.iter() {
            entries.push((decode_raw_text_key(key)?, *kind));
        }
        Ok(entries)
    }

    pub fn rebalance_fee_policy_entries(
        &self,
    ) -> Result<Vec<(TokenId, BilateralRebalanceFeePolicy)>, StateError> {
        let mut entries = Vec::with_capacity(self.rebalance_fee_policies.len());
        for (key, policy) in self.rebalance_fee_policies.iter() {
            entries.push((decode_token_radix_key(key)?, policy.clone()));
        }
        Ok(entries)
    }

    pub const fn j_nonce(&self) -> u64 {
        self.j_nonce
    }

    pub const fn last_finalized_j_height(&self) -> u64 {
        self.last_finalized_j_height
    }

    pub const fn carried(&self) -> &crate::commitment::CarriedSections {
        &self.carried
    }

    pub fn j_claim_node_entries(&self) -> Vec<([u8; 32], crate::JClaimNode)> {
        self.j_claim_store
            .iter()
            .map(|(hash, node)| (*hash, node.clone()))
            .collect()
    }

    pub fn j_claim_node_changes_since(&self, base: &Self) -> crate::JClaimNodeChanges {
        let new_nodes = self
            .j_claim_store
            .iter()
            .filter(|(hash, node)| base.j_claim_store.get(*hash) != Some(*node))
            .map(|(hash, node)| (*hash, node.clone()))
            .collect();
        let replaced_node_hashes = base
            .j_claim_store
            .keys()
            .filter(|hash| !self.j_claim_store.contains_key(*hash))
            .copied()
            .collect();
        crate::JClaimNodeChanges {
            new_nodes,
            replaced_node_hashes,
        }
    }

    /// Install the exact checkpoint store and prove that both committed roots
    /// are completely reachable before changing live state.
    pub fn restore_j_claim_nodes(
        &mut self,
        entries: Vec<([u8; 32], crate::JClaimNode)>,
    ) -> Result<(), StateError> {
        let mut store = crate::JClaimStore::new();
        for (hash, node) in entries {
            if crate::hash_j_claim_node(&node)? != hash || store.insert(hash, node).is_some() {
                return Err(StateError::JClaim(
                    "ACCOUNT_J_CLAIM_STORE_ENTRY_INVALID".into(),
                ));
            }
        }
        crate::j_claims::validate_store_for_roots(
            &store,
            &[
                self.carried.left_pending_j_claims.clone(),
                self.carried.right_pending_j_claims.clone(),
            ],
        )?;
        self.j_claim_store = Arc::new(store);
        Ok(())
    }

    pub(crate) fn j_claim_store(&self) -> &crate::JClaimStore {
        &self.j_claim_store
    }

    pub(crate) fn j_claim_store_mut(&mut self) -> &mut crate::JClaimStore {
        Arc::make_mut(&mut self.j_claim_store)
    }

    pub(crate) fn set_j_claim_accumulators(
        &mut self,
        left: crate::commitment::JClaimAccumulator,
        right: crate::commitment::JClaimAccumulator,
    ) {
        self.carried.left_pending_j_claims = left;
        self.carried.right_pending_j_claims = right;
    }

    pub(crate) fn set_j_nonce(&mut self, nonce: u64) {
        self.j_nonce = nonce;
    }

    pub(crate) fn apply_dispute_finality(
        &mut self,
        finalized_token_ids: &BTreeSet<TokenId>,
        finalized_j_nonce: u64,
        had_active_dispute: bool,
    ) -> Result<(), StateError> {
        let mut deltas = self.deltas.clone();
        for (_, current) in self.deltas.iter() {
            let mut next = current.clone();
            next.apply_dispute_finality(finalized_token_ids.contains(&next.token_id()));
            if &next != current {
                deltas = put_delta_map(&deltas, next)?;
            }
        }
        for (id, _) in self.lending_claims()? {
            self.put_intent(format!("dispute:{id}"), LendingIntentKind::DisputeClose)?;
            self.remove_lending_claim(&id)?;
        }
        if had_active_dispute || self.j_nonce < finalized_j_nonce {
            self.identity.rotate_watch_seed(finalized_j_nonce);
        }
        self.j_nonce = finalized_j_nonce;
        self.deltas = deltas;
        self.settlement_workspace = None;
        self.swap_offers = PersistentRadixMap::empty();
        self.locks = PersistentRadixMap::empty();
        self.pulls = PersistentRadixMap::empty();
        Ok(())
    }

    pub(crate) fn set_last_finalized_j_height(&mut self, height: u64) {
        self.last_finalized_j_height = height;
    }

    pub(crate) fn delta_or_zero(&self, token_id: TokenId) -> Result<Delta, StateError> {
        if let Some(delta) = self.delta(token_id) {
            return Ok(delta.clone());
        }
        if self.deltas.len() >= MAX_ACCOUNT_TOKEN_ROWS {
            return Err(StateError::DeltaRowLimitExceeded {
                context: "insert",
                attempted: self.deltas.len() + 1,
                maximum: MAX_ACCOUNT_TOKEN_ROWS,
            });
        }
        Ok(Delta::zero(token_id))
    }

    pub(crate) fn put_delta(&mut self, delta: Delta) -> Result<(), StateError> {
        self.deltas = put_delta_map(&self.deltas, delta)?;
        Ok(())
    }

    pub(crate) fn put_rebalance_policy(
        &mut self,
        token_id: TokenId,
        policy: BilateralRebalanceFeePolicy,
    ) -> Result<(), StateError> {
        self.rebalance_fee_policies =
            put_policy_map(&self.rebalance_fee_policies, token_id, policy)?;
        Ok(())
    }

    pub(crate) fn put_requested_rebalance(
        &mut self,
        token_id: TokenId,
        amount: num_bigint::BigInt,
    ) -> Result<(), StateError> {
        let map = self.requested_rebalance.take().ok_or_else(|| {
            StateError::AccountStateRoot("REQUESTED_REBALANCE_BODY_REQUIRED".into())
        })?;
        self.requested_rebalance = Some(put_requested_rebalance_map(&map, token_id, amount)?);
        Ok(())
    }

    pub(crate) fn put_requested_rebalance_fee_state(
        &mut self,
        token_id: TokenId,
        value: RebalanceRequestFeeState,
    ) -> Result<(), StateError> {
        let map = self.requested_rebalance_fee_state.take().ok_or_else(|| {
            StateError::AccountStateRoot("REQUESTED_REBALANCE_FEE_BODY_REQUIRED".into())
        })?;
        self.requested_rebalance_fee_state =
            Some(put_requested_rebalance_fee_map(&map, token_id, value)?);
        Ok(())
    }

    pub(crate) fn remove_requested_rebalance(
        &mut self,
        token_id: TokenId,
    ) -> Result<(), StateError> {
        let amount_map = self.requested_rebalance.take().ok_or_else(|| {
            StateError::AccountStateRoot("REQUESTED_REBALANCE_BODY_REQUIRED".into())
        })?;
        let fee_map = self.requested_rebalance_fee_state.take().ok_or_else(|| {
            StateError::AccountStateRoot("REQUESTED_REBALANCE_FEE_BODY_REQUIRED".into())
        })?;
        self.requested_rebalance = Some(
            amount_map
                .removed(&token_id.radix_key())
                .map_err(|error| StateError::PersistentMap(error.to_string()))?,
        );
        self.requested_rebalance_fee_state = Some(
            fee_map
                .removed(&token_id.radix_key())
                .map_err(|error| StateError::PersistentMap(error.to_string()))?,
        );
        Ok(())
    }

    pub(crate) fn put_swap_offer(&mut self, offer: SwapOffer) -> Result<(), StateError> {
        self.swap_offers = put_swap_offer_map(&self.swap_offers, offer)?;
        Ok(())
    }

    pub(crate) fn put_pull(
        &mut self,
        pull_id: &str,
        pull: CanonicalValue,
    ) -> Result<(), StateError> {
        self.pulls = put_canonical_map(&self.pulls, pull_id, pull)?;
        Ok(())
    }

    pub(crate) fn remove_pull(&mut self, pull_id: &str) -> Result<(), StateError> {
        let key = text_key(pull_id)?;
        self.pulls = self
            .pulls
            .removed(&key)
            .map_err(|error| StateError::PersistentMap(error.to_string()))?;
        Ok(())
    }

    pub(crate) fn remove_swap_offer(&mut self, offer_id: &str) -> Result<(), StateError> {
        let key = text_key(offer_id)?;
        self.swap_offers = self
            .swap_offers
            .removed(&key)
            .map_err(|error| StateError::PersistentMap(error.to_string()))?;
        Ok(())
    }

    pub(crate) fn put_htlc_lock(&mut self, lock: HtlcLock) -> Result<(), StateError> {
        self.locks = put_htlc_map(&self.locks, lock)?;
        Ok(())
    }

    pub(crate) fn remove_htlc_lock(&mut self, lock_id: &str) -> Result<(), StateError> {
        let key = crate::htlc_lock_radix_key(lock_id)?;
        self.locks = self
            .locks
            .removed(&key)
            .map_err(|error| StateError::PersistentMap(error.to_string()))?;
        Ok(())
    }

    pub(crate) fn has_intent(&self, key: &str) -> Result<bool, StateError> {
        let raw_key = text_key(key)?;
        Ok(self
            .lending_intents
            .as_ref()
            .is_some_and(|intents| intents.get(&raw_key).is_some()))
    }

    pub(crate) fn put_intent(
        &mut self,
        key: String,
        kind: LendingIntentKind,
    ) -> Result<(), StateError> {
        let raw_key = text_key(&key)?;
        let digest = canonical_digest(CanonicalValue::String(kind.wire_name().into()))?;
        let intents = self
            .lending_intents
            .as_ref()
            .cloned()
            .unwrap_or_else(PersistentRadixMap::empty);
        self.lending_intents = Some(
            intents
                .updated(raw_key, kind, digest)
                .map_err(|error| StateError::PersistentMap(error.to_string()))?,
        );
        Ok(())
    }
}

#[derive(Clone)]
pub struct AccountReplica {
    owner: EntityId,
    owner_side: Side,
    state: AccountState,
    /// The replica shell the Entity commits around this state: mempool, frame
    /// bindings, hankos, acks. Carried verbatim until the engine derives it.
    /// Parent-owned shell is immutable during every Account transaction.
    /// `execute_window` snapshots the replica before each fallible tx so a
    /// rejection cannot leak partial state; sharing this shell keeps that
    /// transactional snapshot O(1). Consensus metadata writes use COW below.
    envelope: Arc<crate::AccountEnvelope>,
    /// The jurisdiction's `ClauseEvaluator`, when this session builds its own
    /// recovery proofs.
    clause_evaluator: Option<[u8; 20]>,
}

impl AccountReplica {
    pub fn new(owner: EntityId, state: AccountState) -> Result<Self, StateError> {
        let owner_side = state
            .identity
            .side_of(&owner)
            .ok_or_else(|| StateError::InvalidReplicaOwner(owner.to_string()))?;
        Ok(Self {
            owner,
            owner_side,
            state,
            envelope: Arc::new(crate::AccountEnvelope::default()),
            clause_evaluator: None,
        })
    }

    /// Replace the replica shell. The authority hands it over with the last
    /// transition of the frame that produced it.
    pub fn set_envelope(&mut self, envelope: crate::AccountEnvelope) {
        self.envelope = Arc::new(envelope);
    }

    /// Stop carrying one shell field, because the engine now owns what it
    /// said.
    pub fn forget_envelope_field(&mut self, name: &str) {
        Arc::make_mut(&mut self.envelope).forget_field(name);
    }

    pub(crate) fn set_envelope_field(
        &mut self,
        name: &str,
        value: xln_rscore_protocol::CanonicalValue,
    ) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .set_field(name.to_string(), value)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub(crate) fn set_rebalance_shadow_submitted(
        &mut self,
        token_id: TokenId,
        submitted_at: u64,
    ) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .set_rebalance_shadow_submitted(token_id, submitted_at)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub(crate) fn clear_rebalance_shadow_submitted(
        &mut self,
        token_id: TokenId,
    ) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .clear_rebalance_shadow_submitted(token_id)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub fn set_rebalance_shadow_policy(
        &mut self,
        token_id: TokenId,
        policy: xln_rscore_protocol::CanonicalValue,
    ) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .set_rebalance_shadow_policy(token_id, policy)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub fn clear_rebalance_active_quote(&mut self) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .clear_rebalance_active_quote()
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub fn set_rejected_frame_evidence(
        &mut self,
        reason: String,
        frame_hash: [u8; 32],
        frame_hanko: Vec<u8>,
    ) -> Result<(), StateError> {
        Arc::make_mut(&mut self.envelope)
            .set_rejected_frame_evidence(reason, frame_hash, frame_hanko)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    /// The `ClauseEvaluator` this account's jurisdiction runs, which the
    /// recovery proof names. Absent only when the Account's jurisdiction
    /// defines no transformer.
    pub const fn clause_evaluator(&self) -> Option<&[u8; 20]> {
        self.clause_evaluator.as_ref()
    }

    pub const fn set_clause_evaluator(&mut self, address: [u8; 20]) {
        self.clause_evaluator = Some(address);
    }

    pub fn restore_j_claim_nodes(
        &mut self,
        entries: Vec<([u8; 32], crate::JClaimNode)>,
    ) -> Result<(), StateError> {
        self.state.restore_j_claim_nodes(entries)
    }

    pub fn envelope(&self) -> &crate::AccountEnvelope {
        self.envelope.as_ref()
    }

    /// The leaf this replica occupies in the Entity's accounts tree: the whole
    /// shell plus the engine's own financial root. Without an envelope there
    /// is nothing to commit beyond the financial root, and the payment-profile
    /// root is the leaf.
    pub fn entity_account_leaf(&self) -> Result<[u8; 32], StateError> {
        let account_state_root = self.state.payment_profile_account_state_root()?;
        if self.envelope.is_empty() {
            return Ok(account_state_root);
        }
        self.envelope
            .entity_account_leaf(&account_state_root)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    pub const fn owner(&self) -> &EntityId {
        &self.owner
    }

    pub const fn state(&self) -> &AccountState {
        &self.state
    }

    /// Refresh this replica's memoized account state root after a candidate
    /// finished its transitions.
    pub fn refresh_account_state_root(&mut self) -> Result<[u8; 32], StateError> {
        self.state.refresh_account_state_root()
    }

    pub(crate) fn state_mut(&mut self) -> &mut AccountState {
        &mut self.state
    }

    pub const fn owner_side(&self) -> Side {
        self.owner_side
    }

    pub fn counterparty(&self) -> &EntityId {
        self.state.identity.entity(self.owner_side().opposite())
    }
}

fn put_delta_map(
    map: &PersistentRadixMap<Delta>,
    delta: Delta,
) -> Result<PersistentRadixMap<Delta>, StateError> {
    let key = delta.token_id().radix_key();
    let digest = delta_digest(&delta)?;
    map.updated(key, delta, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_htlc_map(
    map: &PersistentRadixMap<HtlcLock>,
    lock: HtlcLock,
) -> Result<PersistentRadixMap<HtlcLock>, StateError> {
    let key = crate::htlc_lock_radix_key(lock.lock_id())?;
    let digest = crate::htlc_lock_value_digest(&lock)?;
    map.updated(key, lock, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_swap_offer_map(
    map: &PersistentRadixMap<SwapOffer>,
    offer: SwapOffer,
) -> Result<PersistentRadixMap<SwapOffer>, StateError> {
    let key = text_key(offer.offer_id())?;
    let digest = canonical_digest(offer.canonical()?)?;
    map.updated(key, offer, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_canonical_map(
    map: &PersistentRadixMap<CanonicalValue>,
    key_text: &str,
    value: CanonicalValue,
) -> Result<PersistentRadixMap<CanonicalValue>, StateError> {
    let key = text_key(key_text)?;
    let digest = canonical_digest(value.clone())?;
    map.updated(key, value, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_policy_map(
    map: &PersistentRadixMap<BilateralRebalanceFeePolicy>,
    token_id: TokenId,
    policy: BilateralRebalanceFeePolicy,
) -> Result<PersistentRadixMap<BilateralRebalanceFeePolicy>, StateError> {
    let digest = canonical_digest(policy.canonical()?)?;
    map.updated(token_id.radix_key(), policy, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_requested_rebalance_map(
    map: &PersistentRadixMap<num_bigint::BigInt>,
    token_id: TokenId,
    amount: num_bigint::BigInt,
) -> Result<PersistentRadixMap<num_bigint::BigInt>, StateError> {
    let digest = canonical_digest(CanonicalValue::BigInt(amount.clone()))?;
    map.updated(token_id.radix_key(), amount, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn put_requested_rebalance_fee_map(
    map: &PersistentRadixMap<RebalanceRequestFeeState>,
    token_id: TokenId,
    value: RebalanceRequestFeeState,
) -> Result<PersistentRadixMap<RebalanceRequestFeeState>, StateError> {
    let mut fields = vec![
        (
            "requestId".into(),
            CanonicalValue::String(value.request_id.clone()),
        ),
        (
            "feeTokenId".into(),
            CanonicalValue::Number(CanonicalNumber::from_u16(value.fee_token_id.get())),
        ),
        (
            "feePaidUpfront".into(),
            CanonicalValue::BigInt(value.fee_paid_upfront.clone()),
        ),
        (
            "requestedAmount".into(),
            CanonicalValue::BigInt(value.requested_amount.clone()),
        ),
        (
            "policyVersion".into(),
            CanonicalValue::Number(
                CanonicalNumber::try_from_u64(value.policy_version)
                    .map_err(|error| StateError::AccountStateRoot(error.to_string()))?,
            ),
        ),
        (
            "requestedAt".into(),
            CanonicalValue::Number(
                CanonicalNumber::try_from_u64(value.requested_at)
                    .map_err(|error| StateError::AccountStateRoot(error.to_string()))?,
            ),
        ),
        (
            "requestedByLeft".into(),
            CanonicalValue::Bool(value.requested_by_left),
        ),
    ];
    if let Some(refund) = &value.refund {
        fields.push((
            "refund".into(),
            CanonicalValue::Object(vec![
                (
                    "reason".into(),
                    CanonicalValue::String(refund.reason.wire_name().into()),
                ),
                (
                    "refundedAmount".into(),
                    CanonicalValue::BigInt(refund.refunded_amount.clone()),
                ),
            ]),
        ));
    }
    let digest = canonical_digest(CanonicalValue::Object(fields))?;
    map.updated(token_id.radix_key(), value, digest)
        .map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn delta_digest(delta: &Delta) -> Result<[u8; 32], StateError> {
    let mut fields = vec![(
        "tokenId".into(),
        CanonicalValue::Number(CanonicalNumber::from_u16(delta.token_id().get())),
    )];
    fields.extend(
        delta
            .commitment_fields()
            .map(|(name, value)| (name.into(), CanonicalValue::BigInt(value))),
    );
    canonical_digest(CanonicalValue::Object(fields))
}

fn canonical_digest(value: CanonicalValue) -> Result<[u8; 32], StateError> {
    // This is the mutation-side leaf commitment used by every Account radix
    // section. The legacy allocating encoder built and recopied one Vec per
    // nested scalar before hashing it. The canonical streaming writer emits
    // the exact same RLP bytes into one buffer; keep the size admission here
    // so switching encoders cannot weaken the Account leaf bound.
    let mut writer = RlpWriter::with_capacity(256);
    write_account_state_value(&mut writer, &value)
        .map_err(|error| StateError::PersistentMap(error.to_string()))?;
    validate_account_state_leaf_size(writer.as_slice().len())?;
    Ok(Sha256::digest(writer.as_slice()).into())
}

pub(crate) fn encode_account_state_leaf(value: &CanonicalValue) -> Result<Vec<u8>, StateError> {
    let bytes = encode_account_state_value(value)
        .map_err(|error| StateError::PersistentMap(error.to_string()))?;
    validate_account_state_leaf_size(bytes.len())?;
    Ok(bytes)
}

fn validate_account_state_leaf_size(actual: usize) -> Result<(), StateError> {
    if actual > MAX_ACCOUNT_STATE_LEAF_BYTES {
        return Err(StateError::AccountStateLeafTooLarge {
            actual,
            maximum: MAX_ACCOUNT_STATE_LEAF_BYTES,
        });
    }
    Ok(())
}

fn text_key(value: &str) -> Result<Vec<u8>, StateError> {
    encode_raw_text_key(value).map_err(|error| StateError::PersistentMap(error.to_string()))
}

fn response_seconds(side: &'static str, value: u64) -> Result<u32, StateError> {
    u32::try_from(value).map_err(|_| StateError::InvalidDisputeResponseSeconds { side, value })
}

/// Inverse of `encode_raw_text_key`, for the sections a checkpoint restores by
/// key rather than by value.
fn decode_raw_text_key(key: &[u8]) -> Result<String, StateError> {
    if key.len() < 2 {
        return Err(StateError::PersistentMap(format!(
            "TEXT_KEY_TOO_SHORT:{}",
            key.len()
        )));
    }
    let length = usize::from(u16::from_be_bytes([key[0], key[1]]));
    if key.len() != length + 2 {
        return Err(StateError::PersistentMap(format!(
            "TEXT_KEY_LENGTH:{}:{}",
            length,
            key.len() - 2
        )));
    }
    String::from_utf8(key[2..].to_vec())
        .map_err(|_| StateError::PersistentMap("TEXT_KEY_UTF8".to_string()))
}

/// Inverse of `TokenId::radix_key`: 32 bytes, the id in the last two.
fn decode_token_radix_key(key: &[u8]) -> Result<TokenId, StateError> {
    if key.len() != 32 || key[..30].iter().any(|byte| *byte != 0) {
        return Err(StateError::PersistentMap(format!(
            "TOKEN_KEY_SHAPE:{}",
            key.len()
        )));
    }
    TokenId::new(u32::from(u16::from_be_bytes([key[30], key[31]])))
}

#[cfg(test)]
mod leaf_limit_tests {
    use super::{MAX_ACCOUNT_STATE_LEAF_BYTES, canonical_digest, encode_account_state_leaf};
    use crate::StateError;
    use sha2::{Digest, Sha256};
    use xln_rscore_protocol::{CanonicalValue, encode_account_state_value};

    fn encoded_string_with_size(target: usize) -> CanonicalValue {
        (target.saturating_sub(32)..target)
            .map(|length| CanonicalValue::String("a".repeat(length)))
            .find(|value| {
                encode_account_state_value(value).is_ok_and(|encoded| encoded.len() == target)
            })
            .expect("canonical string with target encoded size")
    }

    #[test]
    fn account_leaf_limit_matches_typescript_boundary_exactly() {
        let accepted = encoded_string_with_size(MAX_ACCOUNT_STATE_LEAF_BYTES);
        assert_eq!(
            encode_account_state_leaf(&accepted)
                .expect("10,000-byte canonical leaf")
                .len(),
            MAX_ACCOUNT_STATE_LEAF_BYTES
        );
        let rejected = encoded_string_with_size(MAX_ACCOUNT_STATE_LEAF_BYTES + 1);
        assert_eq!(
            encode_account_state_leaf(&rejected),
            Err(StateError::AccountStateLeafTooLarge {
                actual: 10_001,
                maximum: 10_000,
            })
        );
    }

    #[test]
    fn streaming_leaf_digest_matches_canonical_allocating_bytes() {
        let value = CanonicalValue::Object(vec![
            ("amount".into(), CanonicalValue::BigInt(42.into())),
            ("kind".into(), CanonicalValue::String("payment".into())),
        ]);
        let bytes = encode_account_state_leaf(&value).expect("canonical bytes");
        assert_eq!(
            canonical_digest(value).expect("streaming digest"),
            <[u8; 32]>::from(Sha256::digest(bytes)),
        );
    }
}
