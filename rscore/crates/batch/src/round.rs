//! One Entity input's two visits to the Account layer.
//!
//! An Entity frame touches its accounts exactly twice. On the way in it hands
//! over everything that arrived from peers; the accounts apply it, sharded by
//! account across the pool, and hand back what happened. The Entity then runs
//! its own payment and order-book logic on those events, and on the way out it
//! hands over the transactions that logic produced and names the accounts that
//! should now propose. The second visit returns what to send onward.
//!
//! There is no per-operation call between the two. The inbound visit may return
//! the changed Account bodies because Entity order-book and routing logic read
//! that post-inbound state. The outbound visit returns the final bodies and
//! effects that the parent commits and routes.

use std::collections::BTreeSet;

use xln_rscore_engine::{AccountDomain, AccountTx, ReceiverClock};
use xln_rscore_protocol::CanonicalValue;

use crate::checkpoint::{AccountCheckpointRows, AccountsCheckpoint};
use crate::consensus::{AccountAdmissionResult, AccountInputResult, AccountInputRow, ProposalRow};
use crate::types::{AccountId, AccountSeed};

/// Which Account proposal window the parent Entity selected for one row.
///
/// `Defer` retains admissions without signing a frame. A newly created Account
/// waits for the next Entity round; a cross-jurisdiction cohort waits until
/// its sibling is ready. Both preserve the exact Account mempool order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BatchAccountSelection {
    WholeMempool,
    Defer,
    Selected(Vec<AccountTx>),
    /// Openings, and the closes of these orders, still wait for their sibling; everything else goes now.
    WithoutHeldLegs(BTreeSet<String>),
}

/// Everything one Entity input carries inward.
#[derive(Debug)]
pub struct EntityInboundRequest {
    /// The Entity that owns every named account. Checked, never trusted.
    pub owner_entity_id: [u8; 32],
    /// The Account-forest root held by the parent Entity before this attempt.
    /// A prior path-copy candidate is accepted or dropped from this assertion;
    /// there is deliberately no separate Commit/Abort command.
    pub expected_accounts_root: [u8; 32],
    /// The clock this Entity judges arrivals with.
    pub clock: ReceiverClock,
    /// Transient role certified by the parent Entity state. It is never part
    /// of Account committed state.
    pub owning_entity_is_hub: bool,
    pub rows: Vec<AccountInputRow>,
    pub post_accounts: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityAccountGenesisPolicy {
    pub expected_domain: AccountDomain,
    pub shadow_policy_root: [u8; 32],
    /// Canonical value-bearing policy rows behind `shadow_policy_root`.
    /// Carrying only the root made a freshly-created Account impossible to
    /// restore without consulting TypeScript state outside the Runtime WAL.
    pub shadow_policy_rows: Vec<(u32, CanonicalValue)>,
    pub clause_evaluator: [u8; 20],
    /// Kept explicit in the typed boundary so an eventual pinned-account
    /// policy change cannot silently alter H=0 leaves. Inbound peer genesis is
    /// currently never public-pinned and any true value is rejected.
    pub public_pinned: bool,
    /// Lowest own-side response window the owner accepts from a peer-proposed
    /// genesis: its committed `accountDisputeFloorSeconds`, else
    /// `RESPONSE_SECONDS`. Never peer-derived; always at least one second.
    pub min_own_response_seconds: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountEnvelopeUpdate {
    PinPublicAccount,
    ClearRebalanceActiveQuote,
    SetRejectedFrameEvidence {
        reason: String,
        frame_hash: [u8; 32],
        frame_hanko: Vec<u8>,
    },
    SetRebalancePolicy {
        token_id: u32,
        policy: CanonicalValue,
    },
    /// `submitted_at: None` releases the marker for that token.
    SetRebalanceSubmittedAt {
        token_id: u32,
        submitted_at: Option<u64>,
    },
    AdoptPostSettlementDispute,
    ReplaceDisputeLifecycle {
        status: String,
        dispute_prepare: Option<CanonicalValue>,
        active_dispute: Option<CanonicalValue>,
    },
    ApplyDisputeStarted(xln_rscore_engine::AccountDisputeStartedFinality),
    ApplyDisputeFinality(xln_rscore_engine::AccountDisputeFinality),
    ConfirmDisputeBookRemoval {
        order_id: String,
    },
}

/// One frame-local Account response obligation, mirroring the TypeScript
/// `forcedAccountInputs` entry that travels beside the worklist force bit.
///
/// Only the obligation crosses the coordinator: the exact response bytes stay
/// worker-resident, because rebuilding them from a stale Entity-side Account
/// mirror would make the Rust cutover non-authoritative.
///
/// * `ack` — the ordinary bilateral duty created by an inbound frame.
/// * `resend_pending_proposal` — the `proposeAccountsNow` recovery marker or our
///   refusal of a peer frame asks for the exact retained bytes again: the
///   pending proposal, or the last ACK.
///   The Account may hold nothing; that is ordinary progress and emits nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AccountResponseObligation {
    pub ack: bool,
    pub resend_pending_proposal: bool,
}

impl AccountResponseObligation {
    pub const NONE: Self = Self {
        ack: false,
        resend_pending_proposal: false,
    };
    pub const ACK: Self = Self {
        ack: true,
        resend_pending_proposal: false,
    };
    pub const RESEND: Self = Self {
        ack: false,
        resend_pending_proposal: true,
    };

    /// One Account may be named by several lanes in the same frame. An
    /// obligation is never erased by a later lane that simply does not have it.
    pub fn merge(&mut self, other: Self) {
        self.ack |= other.ack;
        self.resend_pending_proposal |= other.resend_pending_proposal;
    }

    pub const fn is_empty(self) -> bool {
        !self.ack && !self.resend_pending_proposal
    }
}

/// Everything one Entity input carries outward.
#[derive(Debug)]
pub struct EntityOutboundRequest {
    pub owner_entity_id: [u8; 32],
    /// Current local board authority resolved by the parent Entity registry.
    /// `Unresolved` is rejected; this transient fact is never Account state.
    pub local_certified_board_authority: crate::AccountInputBoardAuthority,
    /// The clock this Entity stamps the frames it proposes with.
    pub timestamp: u64,
    pub j_height: u64,
    /// Accounts created at financial genesis by this Entity input.
    pub creates: Vec<AccountSeed>,
    /// Entity-owned Account envelope mutations applied on the same worker and
    /// in the same candidate as admissions/proposals. They never enter the
    /// bilateral Account frame, but their root is part of the Entity leaf.
    pub envelope_updates: Vec<(AccountId, Vec<AccountEnvelopeUpdate>)>,
    /// One canonical final Account-stage worklist. Each Account appears once;
    /// Entity supplies new admissions and its independent exact proposal
    /// selection. The resident worker admits first, then derives ACK/proposal
    /// behavior from the Account state it exclusively owns and seals the final
    /// leaf. The obligation is the same-round response duty and remains
    /// independent of selection.
    pub proposal_work: Vec<(
        AccountId,
        Vec<AccountTx>,
        BatchAccountSelection,
        AccountResponseObligation,
    )>,
    /// Export every Account changed since the previous durable checkpoint.
    /// Export itself is repeatable and non-acknowledging. The next inbound
    /// expected root implicitly advances the worker-local durable baseline
    /// only when it names the latest exported root.
    pub checkpoint_due: bool,
    pub post_accounts: bool,
}

/// One exact same-round rollback generated only after an actual downstream
/// HTLC lock was removed. The parent Entity resolves `hashlock` by a point
/// lookup in Paybook; no Account worker scans or stores Entity routing state.
#[derive(Clone, Debug)]
pub struct FailedHtlcFollowup {
    pub failed_account_id: AccountId,
    pub hashlock: [u8; 32],
    pub upstream_account_id: AccountId,
    pub tx: AccountTx,
    pub reason: String,
}

/// What one visit changed.
#[derive(Default)]
pub struct EntityRoundResult {
    pub revision: u64,
    pub accounts_root: [u8; 32],
    pub applied: Vec<AccountInputResult>,
    pub admissions: Vec<AccountAdmissionResult>,
    pub proposals: Vec<ProposalRow>,
    /// Every named account whose leaf moved, with the leaf it now commits.
    pub touched: Vec<(AccountId, [u8; 32])>,
    /// Node changes for the touched accounts, when the caller asked for them.
    pub post_accounts: Vec<AccountCheckpointRows>,
    /// Exact worker-resident changes since the previous exported checkpoint.
    /// `None` means no checkpoint was requested; `Some` is a complete manifest
    /// even when no Account row moved, because its tokens still bind the exact
    /// revision, root, signer configuration and Account count.
    pub checkpoint: Option<AccountsCheckpoint>,
    /// Exact state immediately after an authenticated first H=1 commit for an
    /// Account that was absent at the start of this inbound visit. This is
    /// separate from `post_accounts`: later rows for the same Account may move
    /// its final leaf again before the Entity finishes processing the input.
    pub created_accounts: Vec<AccountCheckpointRows>,
    /// Accounts whose queued settlement Hanko fell behind the proof nonce, with
    /// the workspace the Entity must approve again.
    pub stale_settlement_hankos: Vec<(AccountId, String)>,
}
