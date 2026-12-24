use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use num_bigint::{BigInt, Sign};
use xln_rscore_batch::{
    AccountId, BatchError, ResidentHubRebalanceAccountView, ResidentHubRebalanceFeeState,
};
use xln_rscore_engine::{
    ACCOUNT_MEMPOOL_SIZE, AccountTx, Delta, RebalanceRefundReason, Side, TokenId,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::j_batch::{
    JBatchState, SentJBatch, draft_free_reserves, has_reserve_to_collateral_room,
    scheduled_batch_room,
};
use crate::local_control::{CollateralDraft, scheduled_collateral_draft};
use crate::{
    AccountEnvelopeMutation, AccountProposalWork, CanonicalEntityTx, EntityFrameAuthority,
    EntityKernelError, EntityKernelOutput, EntityStateSlice, EntityTokenUsdAnchors, EntityTxKind,
    LocalEntityOutput, LocalEntityOutputTx, ResidentEntityError,
};

/// Above the normal 12-block finality of Ethereum, so a batch that is only waiting for its blocks is left alone.
pub(crate) const SENT_BATCH_STALE_MS: u64 = 300_000;
const HUB_MAX_R2C_PER_TICK: usize = 10;
const HUB_MAX_C2R_PER_TICK: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HubRebalanceFeeState {
    pub(crate) request_id: String,
    pub(crate) fee_paid_upfront: BigInt,
    pub(crate) requested_amount: BigInt,
    pub(crate) requested_by_left: bool,
    pub(crate) policy_version: u64,
    pub(crate) requested_at: u64,
    pub(crate) refund: bool,
    pub(crate) refunded_amount: Option<BigInt>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HubRebalanceAccountView {
    pub(crate) account_id: String,
    pub(crate) owner_side: Side,
    pub(crate) pending_frame: bool,
    pub(crate) settlement_transition_pending: bool,
    /// Requests whose refund waits in the mempool or in the pending frame.
    pub(crate) queued_refunds: BTreeSet<TokenId>,
    /// Free places for optional local work (TS `accountMempoolHeadroom`).
    pub(crate) mempool_headroom: usize,
    pub(crate) settlement_workspace: Option<CanonicalValue>,
    pub(crate) requested_rebalance: BTreeMap<TokenId, BigInt>,
    pub(crate) fee_state: BTreeMap<TokenId, HubRebalanceFeeState>,
    pub(crate) submitted_at_by_token: BTreeMap<TokenId, u64>,
    pub(crate) deltas: BTreeMap<TokenId, Delta>,
}

impl HubRebalanceAccountView {
    pub(crate) fn new(
        account_id: String,
        view: ResidentHubRebalanceAccountView,
    ) -> Result<Self, EntityKernelError> {
        let fee = |fee: ResidentHubRebalanceFeeState| HubRebalanceFeeState {
            request_id: fee.request_id,
            fee_paid_upfront: fee.fee_paid_upfront,
            requested_amount: fee.requested_amount,
            requested_by_left: fee.requested_by_left,
            policy_version: fee.policy_version,
            requested_at: fee.requested_at,
            refund: fee.refund,
            refunded_amount: fee.refunded_amount,
        };
        let submitted_at_by_token = view
            .submitted_at_by_token
            .into_iter()
            .map(|(token_id, submitted_at)| {
                TokenId::new(token_id)
                    .map(|token_id| (token_id, submitted_at))
                    .map_err(|error| EntityKernelError::local("hubRebalance", error.to_string()))
            })
            .collect::<Result<_, EntityKernelError>>()?;
        Ok(Self {
            account_id,
            owner_side: view.owner_side,
            pending_frame: view.pending_frame,
            settlement_transition_pending: view.settlement_transition_pending,
            queued_refunds: view.queued_refunds,
            mempool_headroom: view.mempool_headroom,
            settlement_workspace: view.settlement_workspace,
            requested_rebalance: view.requested_rebalance.into_iter().collect(),
            fee_state: view
                .requested_fee_state
                .into_iter()
                .map(|(token_id, state)| (token_id, fee(state)))
                .collect(),
            submitted_at_by_token,
            deltas: view
                .deltas
                .into_iter()
                .map(|delta| (delta.token_id(), delta))
                .collect(),
        })
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct HubRebalanceResult {
    pub(crate) outputs: Vec<LocalEntityOutput>,
    pub(crate) envelope_mutations: Vec<(String, AccountEnvelopeMutation)>,
    pub(crate) effects: Vec<EntityKernelOutput>,
    pub(crate) refunds: Vec<AccountProposalWork>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MatchingStrategy {
    Amount,
    Time,
    Fee,
}

#[derive(Clone, Debug)]
struct R2cTarget {
    account_id: String,
    token_id: TokenId,
    amount: BigInt,
    requested_at: u64,
    fee_paid_upfront: BigInt,
}

struct RequestRefund {
    due_at: u64,
    account_id: String,
    token_id: TokenId,
    request_id: String,
    amount: BigInt,
}

#[derive(Default)]
struct R2cScan {
    funded: Vec<R2cTarget>,
    /// Refunds whose time has come.
    refunds: Vec<AccountProposalWork>,
    /// The time of the first refund, come or not.
    refund_at: Option<u64>,
    effects: Vec<EntityKernelOutput>,
}

#[derive(Clone, Debug)]
struct C2rPlan {
    account_id: String,
    ops: Vec<CanonicalValue>,
    total_amount: BigInt,
}

fn projected(
    kind: EntityTxKind,
    data: CanonicalValue,
) -> Result<LocalEntityOutputTx, EntityKernelError> {
    CanonicalEntityTx::from_frame_projection(kind, data)
        .map(LocalEntityOutputTx::Projected)
        .map_err(|error| EntityKernelError::local("hubRebalance", error.to_string()))
}

fn diagnostic(
    state: &EntityStateSlice,
    step: u32,
    status: &'static str,
    event: &'static str,
    mut detail: Vec<(String, CanonicalValue)>,
) -> EntityKernelOutput {
    let mut payload = vec![
        ("level".into(), CanonicalValue::String("info".into())),
        ("code".into(), CanonicalValue::String("REB_STEP".into())),
        (
            "hubId".into(),
            CanonicalValue::String(state.entity_id.clone()),
        ),
        (
            "step".into(),
            CanonicalValue::Number(CanonicalNumber::from_u32(step)),
        ),
        ("status".into(), CanonicalValue::String(status.into())),
        ("event".into(), CanonicalValue::String(event.into())),
    ];
    payload.append(&mut detail);
    EntityKernelOutput::Debug {
        payload: CanonicalValue::Object(payload),
    }
}

fn number_u64(value: u64) -> Result<CanonicalValue, EntityKernelError> {
    Ok(CanonicalValue::Number(
        CanonicalNumber::try_from_u64(value)
            .map_err(|_| EntityKernelError::local("hubRebalance", "NUMBER_UNSAFE"))?,
    ))
}

/// The first millisecond at which a batch in flight counts as lost.
fn stale_at(batch_state: &JBatchState, sent: &SentJBatch) -> u64 {
    let sent_at = match sent.last_submitted_at {
        0 => batch_state.last_broadcast,
        submitted_at => submitted_at,
    };
    sent_at + SENT_BATCH_STALE_MS + 1
}

/// When the Hub's periodic task has work again, if it has any (TS `hubTaskWorkAt`). A batch in
/// flight blocks all batch work, and a committed Account frame kicks the task itself: until the
/// batch is stale, polling would only sign one empty Entity frame per second.
pub fn hub_rebalance_waits_until(
    state: &EntityStateSlice,
    authority: &EntityFrameAuthority,
    account_views: impl FnOnce()
        -> Result<Vec<(AccountId, ResidentHubRebalanceAccountView)>, BatchError>,
) -> Result<Option<u64>, ResidentEntityError> {
    let batch_state = state.j_batch_state.as_ref();
    if let Some((lane, sent)) = batch_state.and_then(|lane| Some((lane, lane.sent_batch.as_ref()?)))
    {
        let lost_at = stale_at(lane, sent);
        return Ok(sent.terminal_failure.is_none().then_some(lost_at));
    }
    if state.hub_rebalance_config.is_none() {
        return Ok(None);
    }
    if batch_state.is_some_and(|lane| !lane.recovery_batches.is_empty()) {
        return Ok(Some(0));
    }
    let views = account_views()?
        .into_iter()
        .map(|(account_id, view)| {
            HubRebalanceAccountView::new(encode_hex_prefixed(account_id.as_bytes()), view)
        })
        .collect::<Result<Vec<_>, _>>()?;
    if views.is_empty() {
        return Ok(None);
    }
    let usd_anchors = EntityTokenUsdAnchors::from_authority(Some(authority))
        .map_err(|error| EntityKernelError::output(error.to_string()))?;
    Ok(rebalance_work_at(state, &views, &usd_anchors)?)
}

/// The first moment at which a tick moves something in these Accounts (TS `hubRebalanceWorkAt`):
/// 0 is now, None is never while this state stands.
///
/// INVARIANT: a wake finds work, because this asks the handler's own functions. A request that only
/// the peer, the chain or a new reserve can move gives None: waking for it signs one empty Entity
/// frame per second, for ever. Each of those events commits another Entity state, and Runtime then
/// asks again.
fn rebalance_work_at(
    state: &EntityStateSlice,
    views: &[HubRebalanceAccountView],
    usd_anchors: &EntityTokenUsdAnchors,
) -> Result<Option<u64>, EntityKernelError> {
    let found = collect_r2c_targets(state, views, config(state)?, usd_anchors)?;
    for target in &found.funded {
        // A refused target leaves the draft as it is, so the first admitted one is judged by this draft too.
        if !matches!(admit_deposit(state, target)?, DepositAdmission::Refused) {
            return Ok(Some(0));
        }
    }
    let empty = JBatchState::default();
    let lane = state.j_batch_state.as_ref().unwrap_or(&empty);
    let room = scheduled_batch_room(&lane.batch);
    let (plans, executable, waits_for_room) =
        collect_c2r(state, views, true, room, usd_anchors, &mut Vec::new())?;
    if !plans.is_empty() || !executable.is_empty() || waits_for_room {
        return Ok(Some(0));
    }
    Ok(found.refund_at)
}

/// A reverted batch leaves no event, and nothing else goes on chain while it counts as in flight: not even the answer
/// to a dispute or its exit. So every Entity, not only a Hub, withdraws a stale batch and signs its operations again.
/// The chain may have spent the nonce of a failed one on the same transfers; only an operator can tell.
fn withdraw_stale_batch(
    state: &EntityStateSlice,
) -> Result<Option<LocalEntityOutput>, EntityKernelError> {
    let Some(batch_state) = state.j_batch_state.as_ref() else {
        return Ok(None);
    };
    let sent = batch_state.sent_batch.as_ref();
    let Some(sent) = sent.filter(|sent| sent.terminal_failure.is_none()) else {
        return Ok(None);
    };
    if state.timestamp < stale_at(batch_state, sent) {
        return Ok(None);
    }
    let reason = CanonicalValue::String("no chain event".into());
    let abort = projected(
        EntityTxKind::JAbortSentBatch,
        CanonicalValue::Object(vec![
            ("reason".into(), reason),
            ("requeueToCurrent".into(), CanonicalValue::Bool(true)),
        ]),
    )?;
    Ok(Some(LocalEntityOutput {
        entity_id: state.entity_id.clone(),
        target_signer_id: None,
        entity_txs: vec![abort],
    }))
}

fn object<'a>(
    value: &'a CanonicalValue,
    detail: &'static str,
) -> Result<&'a [(String, CanonicalValue)], EntityKernelError> {
    match value {
        CanonicalValue::Object(fields) => Ok(fields),
        _ => Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: detail.into(),
        }),
    }
}

fn field<'a>(fields: &'a [(String, CanonicalValue)], name: &str) -> Option<&'a CanonicalValue> {
    fields
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

fn config(state: &EntityStateSlice) -> Result<MatchingStrategy, EntityKernelError> {
    let fields = object(
        state.hub_rebalance_config.as_ref().ok_or_else(|| {
            EntityKernelError::HubRebalanceConfigInvalid {
                detail: "MISSING".into(),
            }
        })?,
        "OBJECT",
    )?;
    for forbidden in [
        "rebalanceBaseFee",
        "c2rWithdrawSoftLimit",
        "rebalanceGasFee",
    ] {
        if field(fields, forbidden).is_some() {
            return Err(EntityKernelError::HubRebalanceConfigInvalid {
                detail: format!("TOKENLESS_RAW_OVERRIDE_FORBIDDEN:{forbidden}"),
            });
        }
    }
    let strategy = match field(fields, "matchingStrategy") {
        Some(CanonicalValue::String(value)) if value == "time" => MatchingStrategy::Time,
        Some(CanonicalValue::String(value)) if value == "fee" => MatchingStrategy::Fee,
        _ => MatchingStrategy::Amount,
    };
    Ok(strategy)
}

fn usd_amount(
    amount: Result<BigInt, xln_rscore_protocol::UsdAmountError>,
) -> Result<BigInt, EntityKernelError> {
    amount.map_err(|error| EntityKernelError::HubRebalanceConfigInvalid {
        detail: error.to_string(),
    })
}

/// TS `getDefaultRebalancePolicy(anchor).r2cRequestSoftLimit`.
fn default_soft_limit(
    anchor: xln_rscore_protocol::TokenUsdAnchor,
) -> Result<BigInt, EntityKernelError> {
    let (soft_usd, _, _) = xln_rscore_protocol::DEFAULT_REBALANCE_POLICY_USD;
    usd_amount(xln_rscore_protocol::whole_usd_to_anchored_amount(
        anchor,
        &BigInt::from(soft_usd),
    ))
}

fn positive_u256(value: &BigInt) -> Result<U256, EntityKernelError> {
    let (sign, bytes) = value.to_bytes_be();
    if sign != Sign::Plus || bytes.len() > 32 {
        return Err(EntityKernelError::local("hubRebalance", "AMOUNT_UINT256"));
    }
    Ok(U256::from_big_endian(&bytes))
}

fn delta_parts(delta: &Delta, side: Side) -> (BigInt, BigInt, BigInt) {
    let total = delta.ondelta() + delta.offdelta();
    let zero = BigInt::from(0_u8);
    let collateral = delta.collateral().max(&zero).clone();
    let left_in_collateral = if total > zero {
        (&collateral - &total).max(zero.clone())
    } else {
        collateral.clone()
    };
    let left_out_collateral = if total > zero {
        total.clone().min(collateral.clone())
    } else {
        zero.clone()
    };
    let left_in_own_credit = (-&total).max(zero.clone());
    let left_out_peer_credit = (&total - &collateral).max(zero);
    match side {
        Side::Left => (
            left_out_peer_credit,
            left_out_collateral,
            delta.hold(Side::Left).clone(),
        ),
        Side::Right => (
            left_in_own_credit,
            left_in_collateral,
            delta.hold(Side::Right).clone(),
        ),
    }
}

/// The published fee of this hub; an Entity without a hub configuration takes the default one.
pub(crate) fn routing_terms(state: &EntityStateSlice) -> Result<(u32, BigInt), EntityKernelError> {
    let Some(config) = state.hub_rebalance_config.as_ref() else {
        return Ok((1, BigInt::from(0)));
    };
    let config = object(config, "OBJECT")?;
    let invalid = |detail: &str| EntityKernelError::HubRebalanceConfigInvalid {
        detail: detail.into(),
    };
    let ppm = match field(config, "routingFeePPM") {
        None => 1,
        Some(CanonicalValue::Number(value)) => value
            .as_str()
            .parse::<u32>()
            .map_err(|_| invalid("ROUTING_FEE_PPM"))?,
        Some(_) => return Err(invalid("ROUTING_FEE_PPM")),
    };
    let base = match field(config, "baseFee") {
        None => BigInt::from(0),
        Some(CanonicalValue::BigInt(value)) => value.clone(),
        Some(_) => return Err(invalid("ROUTING_BASE_FEE")),
    };
    Ok((ppm, base))
}

/// The age at which a request without a deposit gets its fee back (TS `rebalanceTimeoutMs`).
fn refund_timeout_ms(state: &EntityStateSlice) -> Result<Option<u64>, EntityKernelError> {
    let Some(config) = state.hub_rebalance_config.as_ref() else {
        return Ok(None);
    };
    let Some(value) = field(object(config, "OBJECT")?, "rebalanceTimeoutMs") else {
        return Ok(None);
    };
    let timeout = match value {
        CanonicalValue::Number(value) => value.as_str().parse::<u64>().ok(),
        _ => None,
    };
    if timeout.is_none() {
        return Err(EntityKernelError::HubRebalanceConfigInvalid {
            detail: "REBALANCE_TIMEOUT_MS".into(),
        });
    }
    Ok(timeout)
}

/// docs/rebalance.md 3.2: a hub that cannot lock the money in time gives the whole prepaid fee back.
/// The full refund also ends the request, so the next debt can ask again.
fn refund_of_request(
    state: &EntityStateSlice,
    view: &HubRebalanceAccountView,
    token_id: TokenId,
) -> Result<Option<RequestRefund>, EntityKernelError> {
    let fee = view.fee_state.get(&token_id);
    let (Some(fee), Some(delta)) = (fee, view.deltas.get(&token_id)) else {
        return Err(EntityKernelError::local(
            "hubRebalance",
            format!(
                "REBALANCE_TARGET_STATE_CHANGED:{}:{}",
                view.account_id,
                token_id.get()
            ),
        ));
    };
    let Some(timeout_ms) = refund_timeout_ms(state)? else {
        return Ok(None);
    };
    // A hub is also a customer of another hub, and nobody refunds its own request.
    if fee.requested_by_left == (view.owner_side == Side::Left) {
        return Ok(None);
    }
    // A request that got a part of its deposit used the fee, and its rest goes on waiting.
    if view.requested_rebalance.get(&token_id) != Some(&fee.requested_amount) {
        return Ok(None);
    }
    let amount = fee.fee_paid_upfront.clone();
    // The fee is paid in the token of the request. Without capacity the refund waits for a later tick.
    if amount <= BigInt::from(0_u8) || delta.perspective(view.owner_side).out_capacity < amount {
        return Ok(None);
    }
    // A silent peer can fill the mempool, and one transaction too many fails the whole wake of the hub.
    if view.mempool_headroom < ACCOUNT_MEMPOOL_SIZE / 2 {
        return Ok(None);
    }
    Ok(Some(RequestRefund {
        due_at: fee.requested_at.saturating_add(timeout_ms),
        account_id: view.account_id.clone(),
        token_id,
        request_id: fee.request_id.clone(),
        amount,
    }))
}

impl RequestRefund {
    fn queue(self, state: &EntityStateSlice, found: &mut R2cScan) {
        found.refund_at = Some(
            found
                .refund_at
                .map_or(self.due_at, |due_at| due_at.min(self.due_at)),
        );
        if state.timestamp < self.due_at {
            return;
        }
        found.effects.push(diagnostic(
            state,
            2,
            "ok",
            "request_refund_queued",
            vec![
                (
                    "counterpartyId".into(),
                    CanonicalValue::String(self.account_id.clone()),
                ),
                (
                    "tokenId".into(),
                    CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                        self.token_id.get(),
                    ))),
                ),
                (
                    "requestId".into(),
                    CanonicalValue::String(self.request_id.clone()),
                ),
                (
                    "amount".into(),
                    CanonicalValue::String(self.amount.to_string()),
                ),
            ],
        ));
        found.refunds.push(AccountProposalWork {
            account_id: self.account_id,
            txs: vec![AccountTx::RebalanceRefund {
                request_id: self.request_id,
                request_token_id: self.token_id,
                amount: self.amount,
                reason: RebalanceRefundReason::Timeout,
            }],
        });
    }
}

fn collect_r2c_targets(
    state: &EntityStateSlice,
    views: &[HubRebalanceAccountView],
    strategy: MatchingStrategy,
    usd_anchors: &EntityTokenUsdAnchors,
) -> Result<R2cScan, EntityKernelError> {
    let mut found = R2cScan::default();
    let mut targets = Vec::new();
    for view in views {
        for (token_id, requested_raw) in &view.requested_rebalance {
            if requested_raw <= &BigInt::from(0_u8) {
                continue;
            }
            let fee = view.fee_state.get(token_id).ok_or_else(|| {
                EntityKernelError::local(
                    "hubRebalance",
                    format!(
                        "REBALANCE_REQUEST_FEE_STATE_MISSING:{}:{}",
                        view.account_id,
                        token_id.get()
                    ),
                )
            })?;
            if fee.refund {
                found.effects.push(diagnostic(
                    state,
                    2,
                    "blocked",
                    "request_refund_in_progress",
                    vec![
                        (
                            "counterpartyId".into(),
                            CanonicalValue::String(view.account_id.clone()),
                        ),
                        (
                            "tokenId".into(),
                            CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                                token_id.get(),
                            ))),
                        ),
                        (
                            "requestId".into(),
                            CanonicalValue::String(fee.request_id.clone()),
                        ),
                        (
                            "refundedAmount".into(),
                            CanonicalValue::String(
                                fee.refunded_amount
                                    .as_ref()
                                    .cloned()
                                    .unwrap_or_default()
                                    .to_string(),
                            ),
                        ),
                    ],
                ));
                continue;
            }
            let submitted_at = view
                .submitted_at_by_token
                .get(token_id)
                .copied()
                .unwrap_or(0);
            // Exact-once latch, not a lease. Redrafting on elapsed time can
            // execute the same request twice when J succeeded but the peer's
            // bilateral AccountSettled claim is delayed. Sent-batch recovery
            // retries the sealed batch; finality or explicit drop clears this.
            if submitted_at > 0 {
                continue;
            }
            // A refund on its way ends this request, so a deposit now would be a gift.
            if view.queued_refunds.contains(token_id) {
                continue;
            }
            // INVARIANT: the hub deposits collateral on its own only for an
            // anchored token; a request in an unanchored token waits for a
            // manual deposit (TS validateR2CRequestPolicy).
            if usd_anchors.get(u32::from(token_id.get())).is_none() {
                found.effects.push(diagnostic(
                    state,
                    2,
                    "blocked",
                    "token_metadata_unavailable_manual",
                    vec![
                        (
                            "counterpartyId".into(),
                            CanonicalValue::String(view.account_id.clone()),
                        ),
                        (
                            "tokenId".into(),
                            CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                                token_id.get(),
                            ))),
                        ),
                    ],
                ));
                continue;
            }
            // The authenticated Account transition already certified and
            // transferred the fee. Repricing after announcement strands a
            // paid request; fulfillment must honor that committed admission.
            let Some(delta) = view.deltas.get(token_id) else {
                found.effects.push(diagnostic(
                    state,
                    2,
                    "error",
                    "request_missing_delta",
                    vec![
                        (
                            "counterpartyId".into(),
                            CanonicalValue::String(view.account_id.clone()),
                        ),
                        (
                            "tokenId".into(),
                            CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                                token_id.get(),
                            ))),
                        ),
                    ],
                ));
                continue;
            };
            let (uncollateralized, _, _) = delta_parts(
                delta,
                match view.owner_side {
                    Side::Left => Side::Right,
                    Side::Right => Side::Left,
                },
            );
            if uncollateralized <= BigInt::from(0_u8) {
                found.effects.push(diagnostic(
                    state,
                    2,
                    "blocked",
                    "request_waiting_bilateral_resolution",
                    vec![
                        (
                            "counterpartyId".into(),
                            CanonicalValue::String(view.account_id.clone()),
                        ),
                        (
                            "tokenId".into(),
                            CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                                token_id.get(),
                            ))),
                        ),
                    ],
                ));
                continue;
            }
            let requested = requested_raw.min(&uncollateralized).clone();
            targets.push(R2cTarget {
                account_id: view.account_id.clone(),
                token_id: *token_id,
                amount: requested,
                requested_at: fee.requested_at,
                fee_paid_upfront: fee.fee_paid_upfront.clone(),
            });
        }
    }
    if targets.is_empty() {
        return Ok(found);
    }
    targets.sort_by(|left, right| match strategy {
        MatchingStrategy::Amount => right
            .amount
            .cmp(&left.amount)
            .then(left.requested_at.cmp(&right.requested_at)),
        MatchingStrategy::Fee => right
            .fee_paid_upfront
            .cmp(&left.fee_paid_upfront)
            .then(right.amount.cmp(&left.amount)),
        MatchingStrategy::Time => left
            .requested_at
            .cmp(&right.requested_at)
            .then(right.amount.cmp(&left.amount)),
    });
    let draft = state.j_batch_state.as_ref().map(|lane| lane.batch.clone());
    let mut reserves = draft_free_reserves(
        fixed_entity_id(&state.entity_id)?,
        &state.reserves,
        &draft.unwrap_or_default(),
        state.out_debts_by_token.as_ref(),
    )?;
    for mut target in targets {
        if found.funded.len() == HUB_MAX_R2C_PER_TICK {
            break;
        }
        let reserve = reserves
            .get(&target.token_id.get())
            .cloned()
            .unwrap_or_default();
        let amount = target.amount.clone().min(reserve.clone());
        if amount <= BigInt::from(0_u8) {
            found.effects.push(diagnostic(
                state,
                2,
                "blocked",
                "hub_reserve_zero",
                vec![
                    (
                        "counterpartyId".into(),
                        CanonicalValue::String(target.account_id.clone()),
                    ),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                            target.token_id.get(),
                        ))),
                    ),
                    (
                        "requestedAmount".into(),
                        CanonicalValue::String(target.amount.to_string()),
                    ),
                ],
            ));
            let view = views
                .iter()
                .find(|view| view.account_id == target.account_id)
                .expect("a target comes from its view");
            if let Some(refund) = refund_of_request(state, view, target.token_id)? {
                refund.queue(state, &mut found);
            }
            continue;
        }
        reserves.insert(target.token_id.get(), reserve - &amount);
        target.amount = amount;
        found.funded.push(target);
    }
    Ok(found)
}

enum DepositAdmission {
    Fits(Box<CollateralDraft>),
    WaitsForRoom,
    Refused,
}

/// Whether a funded target enters the draft. What does not stays requested (TS `admitDeposit`).
fn admit_deposit(
    state: &EntityStateSlice,
    target: &R2cTarget,
) -> Result<DepositAdmission, EntityKernelError> {
    let receiving = fixed_entity_id(&state.entity_id)?;
    let counterparty = fixed_entity_id(&target.account_id)?;
    let token_id = u64::from(target.token_id.get());
    if state.j_batch_state.as_ref().is_some_and(|lane| {
        !has_reserve_to_collateral_room(&lane.batch, receiving, counterparty, U256::from(token_id))
    }) {
        return Ok(DepositAdmission::WaitsForRoom);
    }
    let amount = positive_u256(&target.amount)?;
    let draft = scheduled_collateral_draft(state, receiving, counterparty, token_id, amount)?;
    Ok(draft.map_or(DepositAdmission::Refused, |draft| {
        DepositAdmission::Fits(Box::new(draft))
    }))
}

fn workspace_fields(value: &CanonicalValue) -> Option<&[(String, CanonicalValue)]> {
    match value {
        CanonicalValue::Object(fields) => Some(fields),
        _ => None,
    }
}

fn bool_field(fields: &[(String, CanonicalValue)], name: &str) -> Option<bool> {
    match field(fields, name) {
        Some(CanonicalValue::Bool(value)) => Some(*value),
        _ => None,
    }
}

fn truthy(value: Option<&CanonicalValue>) -> bool {
    match value {
        None | Some(CanonicalValue::Null) => false,
        Some(CanonicalValue::Bool(value)) => *value,
        Some(CanonicalValue::String(value)) => !value.is_empty(),
        Some(CanonicalValue::Number(value)) => value.as_str() != "0",
        Some(CanonicalValue::BigInt(value)) => value != &BigInt::from(0_u8),
        Some(
            CanonicalValue::Array(_)
            | CanonicalValue::Map(_)
            | CanonicalValue::Set(_)
            | CanonicalValue::Object(_),
        ) => true,
    }
}

fn c2r_workspace_executable(view: &HubRebalanceAccountView, can_touch_batch: bool) -> bool {
    let Some(fields) = view
        .settlement_workspace
        .as_ref()
        .and_then(workspace_fields)
    else {
        return false;
    };
    let owner_is_left = view.owner_side == Side::Left;
    let Some(CanonicalValue::Array(ops)) = field(fields, "ops") else {
        return false;
    };
    can_touch_batch
        && bool_field(fields, "lastModifiedByLeft") == Some(owner_is_left)
        && bool_field(fields, "executorIsLeft") == Some(owner_is_left)
        && matches!(field(fields, "status"), Some(CanonicalValue::String(status)) if status == "ready_to_submit")
        && !ops.is_empty()
        && ops.iter().all(|op| matches!(op, CanonicalValue::Object(fields) if matches!(field(fields, "type"), Some(CanonicalValue::String(kind)) if kind == "c2r")))
        && truthy(field(
            fields,
            if owner_is_left {
                "rightHanko"
            } else {
                "leftHanko"
            },
        ))
}

fn c2r_op(token_id: TokenId, amount: BigInt) -> CanonicalValue {
    CanonicalValue::Object(vec![
        ("type".into(), CanonicalValue::String("c2r".into())),
        (
            "tokenId".into(),
            CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(token_id.get()))),
        ),
        ("amount".into(), CanonicalValue::BigInt(amount)),
    ])
}

fn collect_c2r(
    state: &EntityStateSlice,
    views: &[HubRebalanceAccountView],
    can_touch_batch: bool,
    room: usize,
    usd_anchors: &EntityTokenUsdAnchors,
    effects: &mut Vec<EntityKernelOutput>,
) -> Result<(Vec<C2rPlan>, Vec<String>, bool), EntityKernelError> {
    let mut plans = Vec::new();
    let mut executable = Vec::new();
    for view in views {
        if view.pending_frame || view.settlement_transition_pending {
            continue;
        }
        if view.settlement_workspace.is_some() {
            // The signed intent executes its settlement together with what depends on it.
            let intended = state
                .settlement_continuations
                .as_ref()
                .is_some_and(|rows| rows.get(&view.account_id).is_some());
            if !intended && c2r_workspace_executable(view, can_touch_batch) {
                executable.push(view.account_id.clone());
            }
            continue;
        }
        let mut ops = Vec::new();
        let mut total_amount = BigInt::from(0_u8);
        for (token_id, delta) in &view.deltas {
            if view
                .requested_rebalance
                .get(token_id)
                .is_some_and(|amount| amount > &BigInt::from(0_u8))
            {
                continue;
            }
            let (_, out_collateral, out_hold) = delta_parts(delta, view.owner_side);
            let free = (&out_collateral - &out_hold).max(BigInt::from(0_u8));
            // INVARIANT: the soft limit is a USD amount, so only an anchored
            // token can exceed it (TS collectC2RAccountWork).
            let Some(anchor) = usd_anchors.get(u32::from(token_id.get())) else {
                continue;
            };
            let soft_limit = default_soft_limit(anchor)?;
            if free <= soft_limit {
                continue;
            }
            effects.push(diagnostic(
                state,
                2,
                "ok",
                "c2r_withdraw_overcollateralized",
                vec![
                    (
                        "counterpartyId".into(),
                        CanonicalValue::String(view.account_id.clone()),
                    ),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                            token_id.get(),
                        ))),
                    ),
                    (
                        "outCollateral".into(),
                        CanonicalValue::String(out_collateral.to_string()),
                    ),
                    (
                        "outHold".into(),
                        CanonicalValue::String(out_hold.to_string()),
                    ),
                    (
                        "freeOutCollateral".into(),
                        CanonicalValue::String(free.to_string()),
                    ),
                    (
                        "c2rWithdrawSoftLimit".into(),
                        CanonicalValue::String(soft_limit.to_string()),
                    ),
                    (
                        "withdrawAmount".into(),
                        CanonicalValue::String(free.to_string()),
                    ),
                ],
            ));
            total_amount += &free;
            ops.push(c2r_op(*token_id, free));
        }
        if !ops.is_empty() && total_amount > BigInt::from(0_u8) {
            plans.push(C2rPlan {
                account_id: view.account_id.clone(),
                ops,
                total_amount,
            });
        }
    }
    plans.sort_by(|left, right| right.total_amount.cmp(&left.total_amount));
    plans.truncate(HUB_MAX_C2R_PER_TICK);
    let waits_for_room = executable.len() > room;
    executable.truncate(HUB_MAX_C2R_PER_TICK.min(room));
    Ok((plans, executable, waits_for_room))
}

fn self_output(state: &EntityStateSlice, txs: Vec<LocalEntityOutputTx>) -> Vec<LocalEntityOutput> {
    if txs.is_empty() {
        Vec::new()
    } else {
        vec![LocalEntityOutput {
            entity_id: state.entity_id.clone(),
            target_signer_id: None,
            entity_txs: txs,
        }]
    }
}

pub(crate) fn apply_hub_rebalance(
    state: &mut EntityStateSlice,
    views: &[HubRebalanceAccountView],
    usd_anchors: &EntityTokenUsdAnchors,
    manual_broadcast_in_input: bool,
) -> Result<HubRebalanceResult, EntityKernelError> {
    if let Some(withdrawal) = withdraw_stale_batch(state)? {
        return Ok(HubRebalanceResult {
            outputs: vec![withdrawal],
            ..HubRebalanceResult::default()
        });
    }
    if state.hub_rebalance_config.is_none() {
        return Ok(HubRebalanceResult::default());
    }
    let strategy = config(state)?;
    let lane = state.j_batch_state.get_or_insert_with(Default::default);
    let can_touch_batch = lane.sent_batch.is_none();
    // A recovered batch leaves first and spends reserve that the draft cannot see.
    let can_fund = can_touch_batch && lane.recovery_batches.is_empty();
    let mut envelope_mutations = Vec::new();
    let R2cScan {
        funded: targets,
        refunds,
        mut effects,
        ..
    } = collect_r2c_targets(state, views, strategy, usd_anchors)?;
    let mut queued_r2c = 0_usize;
    let mut waits_for_room = false;
    if can_fund {
        for target in targets {
            let account_id = target.account_id.clone();
            match admit_deposit(state, &target)? {
                DepositAdmission::Fits(draft) => draft.queue(state)?,
                DepositAdmission::WaitsForRoom => {
                    waits_for_room = true;
                    continue;
                }
                DepositAdmission::Refused => continue,
            }
            envelope_mutations.push((
                target.account_id,
                AccountEnvelopeMutation::SetRebalanceSubmittedAt {
                    token_id: u32::from(target.token_id.get()),
                    submitted_at: Some(state.timestamp),
                },
            ));
            effects.push(diagnostic(
                state,
                2,
                "ok",
                "batch_add",
                vec![
                    ("counterpartyId".into(), CanonicalValue::String(account_id)),
                    (
                        "tokenId".into(),
                        CanonicalValue::Number(CanonicalNumber::from_u32(u32::from(
                            target.token_id.get(),
                        ))),
                    ),
                    (
                        "amount".into(),
                        CanonicalValue::String(target.amount.to_string()),
                    ),
                    ("requestedAt".into(), number_u64(target.requested_at)?),
                ],
            ));
            queued_r2c += 1;
        }
    }
    let room = state
        .j_batch_state
        .as_ref()
        .map_or(0, |lane| scheduled_batch_room(&lane.batch));
    let (plans, executable, c2r_waits_for_room) = collect_c2r(
        state,
        views,
        can_touch_batch,
        room,
        usd_anchors,
        &mut effects,
    )?;
    let mut txs = Vec::new();
    for plan in plans {
        let account_id = plan.account_id.clone();
        let op_count = plan.ops.len();
        let total_amount = plan.total_amount.clone();
        let executor_is_left = views
            .iter()
            .find(|view| view.account_id == plan.account_id)
            .is_some_and(|view| view.owner_side == Side::Left);
        txs.push(projected(
            EntityTxKind::SettlePropose,
            CanonicalValue::Object(vec![
                (
                    "counterpartyEntityId".into(),
                    CanonicalValue::String(plan.account_id),
                ),
                ("ops".into(), CanonicalValue::Array(plan.ops)),
                (
                    "executorIsLeft".into(),
                    CanonicalValue::Bool(executor_is_left),
                ),
                (
                    "memo".into(),
                    CanonicalValue::String("auto-c2r-rebalance".into()),
                ),
            ]),
        )?);
        effects.push(diagnostic(
            state,
            2,
            "ok",
            "c2r_settle_propose_queued",
            vec![
                ("counterpartyId".into(), CanonicalValue::String(account_id)),
                (
                    "ops".into(),
                    number_u64(
                        u64::try_from(op_count).map_err(|_| {
                            EntityKernelError::local("hubRebalance", "OPS_OVERFLOW")
                        })?,
                    )?,
                ),
                (
                    "amount".into(),
                    CanonicalValue::String(total_amount.to_string()),
                ),
            ],
        ));
    }
    for account_id in &executable {
        txs.push(projected(
            EntityTxKind::SettleExecute,
            CanonicalValue::Object(vec![(
                "counterpartyEntityId".into(),
                CanonicalValue::String(account_id.clone()),
            )]),
        )?);
        effects.push(diagnostic(
            state,
            2,
            "ok",
            "c2r_settle_execute_queued",
            vec![(
                "counterpartyId".into(),
                CanonicalValue::String(account_id.clone()),
            )],
        ));
    }
    // An aborted batch is the only copy of requests whose submitted marker forbids a new draft.
    // Nothing else sends it again, so waiting for unrelated work would strand it.
    let recovered = state
        .j_batch_state
        .as_ref()
        .is_some_and(|batch| !batch.recovery_batches.is_empty());
    // Work that found no room waits for the draft, so the draft leaves.
    let has_batch_work = queued_r2c > 0
        || !executable.is_empty()
        || recovered
        || waits_for_room
        || c2r_waits_for_room;
    let sent_batch_pending = state
        .j_batch_state
        .as_ref()
        .is_some_and(|batch| batch.sent_batch.is_some());
    if has_batch_work && can_touch_batch && !manual_broadcast_in_input && !sent_batch_pending {
        // Not an automatic send: that one takes no deposit. It sends the whole draft, so an operation that an
        // operator of this Hub added and has not signed leaves with it. Accepted for release 3.
        txs.push(projected(
            EntityTxKind::JBroadcast,
            CanonicalValue::Object(Vec::new()),
        )?);
        effects.push(diagnostic(
            state,
            3,
            "ok",
            "j_broadcast_queued",
            vec![
                (
                    "queuedCount".into(),
                    number_u64(u64::try_from(queued_r2c + executable.len()).map_err(|_| {
                        EntityKernelError::local("hubRebalance", "COUNT_OVERFLOW")
                    })?)?,
                ),
                ("sentBatchPending".into(), CanonicalValue::Bool(false)),
            ],
        ));
    } else if has_batch_work {
        effects.push(diagnostic(
            state,
            3,
            "blocked",
            "j_broadcast_skipped",
            vec![
                (
                    "queuedCount".into(),
                    number_u64(u64::try_from(queued_r2c + executable.len()).map_err(|_| {
                        EntityKernelError::local("hubRebalance", "COUNT_OVERFLOW")
                    })?)?,
                ),
                (
                    "sentBatchPending".into(),
                    CanonicalValue::Bool(sent_batch_pending),
                ),
            ],
        ));
    }
    Ok(HubRebalanceResult {
        outputs: self_output(state, txs),
        envelope_mutations,
        effects,
        refunds,
    })
}

fn fixed_entity_id(value: &str) -> Result<[u8; 32], EntityKernelError> {
    xln_rscore_protocol::hex_util::decode_hex_array_ascii(value)
        .ok_or_else(|| EntityKernelError::local("hubRebalance", "ENTITY_ID_HEX"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JBatchState, SentJBatch};

    fn hub_state(now: u64) -> EntityStateSlice {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), now);
        state.hub_rebalance_config = Some(CanonicalValue::Object(vec![
            (
                "matchingStrategy".into(),
                CanonicalValue::String("amount".into()),
            ),
            (
                "policyVersion".into(),
                CanonicalValue::Number(CanonicalNumber::from_u32(1)),
            ),
            (
                "rebalanceLiquidityFeeBps".into(),
                CanonicalValue::BigInt(BigInt::from(0_u8)),
            ),
        ]));
        state
    }

    fn state_with_sent(now: u64, submitted_at: u64) -> EntityStateSlice {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), now);
        let mut batch = JBatchState::default();
        batch.sent_batch = Some(SentJBatch {
            batch: Default::default(),
            batch_hash: [0; 32],
            encoded_batch: Vec::new(),
            entity_nonce: 1,
            first_submitted_at: submitted_at,
            last_submitted_at: submitted_at,
            submit_attempts: 1,
            fee_overrides: None,
            transaction_hash: None,
            last_failure: None,
            terminal_failure: None,
        });
        state.j_batch_state = Some(batch);
        state
    }

    fn diagnostic_event(output: &EntityKernelOutput) -> &str {
        let EntityKernelOutput::Debug {
            payload: CanonicalValue::Object(fields),
        } = output
        else {
            panic!("debug output")
        };
        match field(fields, "event") {
            Some(CanonicalValue::String(value)) => value,
            _ => panic!("debug event"),
        }
    }

    fn r2c_view(account_byte: u8, requested: u64, requested_at: u64) -> HubRebalanceAccountView {
        r2c_view_for_token(1, account_byte, requested, requested_at)
    }

    fn r2c_view_for_token(
        token_id: u32,
        account_byte: u8,
        requested: u64,
        requested_at: u64,
    ) -> HubRebalanceAccountView {
        let token = TokenId::new(token_id).expect("token");
        let amount = BigInt::from(requested);
        let delta = Delta::new(
            token,
            BigInt::from(0_u8),
            -amount.clone(),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
        )
        .expect("delta");
        HubRebalanceAccountView {
            account_id: format!("0x{}", format!("{account_byte:02x}").repeat(32)),
            owner_side: Side::Left,
            pending_frame: false,
            settlement_transition_pending: false,
            queued_refunds: BTreeSet::new(),
            mempool_headroom: ACCOUNT_MEMPOOL_SIZE,
            settlement_workspace: None,
            requested_rebalance: [(token, amount)].into_iter().collect(),
            fee_state: [(
                token,
                HubRebalanceFeeState {
                    request_id: format!("request-{account_byte:02x}"),
                    fee_paid_upfront: BigInt::from(1_000_000_u64),
                    requested_amount: BigInt::from(requested),
                    requested_by_left: false,
                    policy_version: 1,
                    requested_at,
                    refund: false,
                    refunded_amount: None,
                },
            )]
            .into_iter()
            .collect(),
            submitted_at_by_token: BTreeMap::new(),
            deltas: [(token, delta)].into_iter().collect(),
        }
    }

    fn catalog_anchors() -> EntityTokenUsdAnchors {
        EntityTokenUsdAnchors::from_anchors(
            (1..=5).filter_map(xln_rscore_protocol::catalog_token_anchor),
        )
    }

    #[test]
    fn paid_old_terms_request_is_not_repriced_against_the_current_hub_config() {
        let mut state = hub_state(100);
        state.reserves.insert(1, BigInt::from(600_u64));
        let CanonicalValue::Object(fields) = state.hub_rebalance_config.as_mut().unwrap() else {
            panic!("config")
        };
        for (name, value) in fields {
            if name == "policyVersion" {
                *value = number_u64(2).unwrap();
            }
            if name == "rebalanceLiquidityFeeBps" {
                *value = CanonicalValue::BigInt(9000.into());
            }
        }
        let view = r2c_view(0x22, 400, 1);
        let result = apply_hub_rebalance(&mut state, &[view], &catalog_anchors(), false)
            .expect("fulfill paid request");
        assert_eq!(result.envelope_mutations.len(), 1);
        let batch = &state.j_batch_state.as_ref().unwrap().batch;
        assert_eq!(
            batch.reserve_to_collateral[0].pairs[0].amount,
            ethabi::ethereum_types::U256::from(400)
        );
    }

    #[test]
    fn amount_priority_funds_later_larger_request_first_when_reserve_is_scarce() {
        let mut state = hub_state(100);
        state.reserves.insert(1, BigInt::from(600_u64));
        let views = [r2c_view(0x22, 400, 1), r2c_view(0x33, 900, 2)];

        let R2cScan {
            funded: targets,
            effects,
            ..
        } = collect_r2c_targets(&state, &views, MatchingStrategy::Amount, &catalog_anchors())
            .expect("targets");

        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].account_id, format!("0x{}", "33".repeat(32)));
        assert_eq!(targets[0].amount, BigInt::from(600_u64));
        assert_eq!(
            effects.iter().map(diagnostic_event).collect::<Vec<_>>(),
            ["hub_reserve_zero"]
        );
    }

    // Parity: "a hub without reserve gives the prepaid fee back once" (TS).
    #[test]
    fn a_hub_without_reserve_gives_the_prepaid_fee_back_once() {
        let token = TokenId::new(1).expect("token");
        let state_at = |now: u64, reserve: u64| {
            let mut state = hub_state(now);
            state.reserves.insert(1, BigInt::from(reserve));
            let Some(CanonicalValue::Object(fields)) = state.hub_rebalance_config.as_mut() else {
                panic!("config")
            };
            fields.push(("rebalanceTimeoutMs".into(), number_u64(600_000).unwrap()));
            state
        };
        let request = || {
            let mut view = r2c_view(0x22, 400, 1_000);
            // The hub got the fee, so it has what it gives back.
            let fee = view.fee_state.get_mut(&token).expect("fee");
            fee.fee_paid_upfront = BigInt::from(5_u8);
            view.deltas.insert(
                token,
                Delta::new(
                    token,
                    BigInt::from(0_u8),
                    BigInt::from(0_u8),
                    BigInt::from(-400),
                    BigInt::from(1_000_u64),
                    BigInt::from(0_u8),
                    BigInt::from(0_u8),
                    BigInt::from(0_u8),
                    BigInt::from(0_u8),
                    BigInt::from(0_u8),
                )
                .expect("delta"),
            );
            view
        };
        let refunds = |now: u64, reserve: u64, view: HubRebalanceAccountView| {
            apply_hub_rebalance(
                &mut state_at(now, reserve),
                &[view],
                &catalog_anchors(),
                false,
            )
            .expect("a hub without reserve never stops the wake")
        };
        assert!(refunds(600_999, 0, request()).refunds.is_empty());

        let due = refunds(601_000, 0, request());
        assert_eq!(
            due.refunds,
            [AccountProposalWork {
                account_id: format!("0x{}", "22".repeat(32)),
                txs: vec![AccountTx::RebalanceRefund {
                    request_id: "request-22".into(),
                    request_token_id: token,
                    amount: BigInt::from(5_u8),
                    reason: RebalanceRefundReason::Timeout,
                }],
            }]
        );
        let events = due.effects.iter().map(diagnostic_event);
        assert_eq!(
            events.collect::<Vec<_>>(),
            ["hub_reserve_zero", "request_refund_queued"]
        );

        // The refund waits for the peer: no second refund, and no deposit when the reserve is back.
        let mut queued = request();
        queued.queued_refunds.insert(token);
        let waiting = refunds(700_000, 1_000, queued);
        assert!(waiting.refunds.is_empty());
        assert!(waiting.envelope_mutations.is_empty());

        // A full mempool has no place for it.
        let mut full = request();
        full.mempool_headroom = 0;
        assert!(refunds(700_000, 0, full).refunds.is_empty());

        // The hub has the money, a part of the deposit was made, or the request is its own.
        let mut served = request();
        let rest = BigInt::from(100_u8);
        served.requested_rebalance.insert(token, rest);
        let mut own = request();
        let fee = own.fee_state.get_mut(&token).expect("fee");
        fee.requested_by_left = true;
        let funded = refunds(700_000, 1_000, request());
        assert_eq!(funded.envelope_mutations.len(), 1);
        assert!(funded.refunds.is_empty());
        assert!(refunds(700_000, 0, served).refunds.is_empty());
        assert!(refunds(700_000, 0, own).refunds.is_empty());
    }

    #[test]
    fn r2c_request_for_a_non_catalog_token_blocks_instead_of_halting() {
        // A delta may hold any u16 token id. Pricing the default fee of one
        // without catalog metadata returned TOKEN_METADATA_UNAVAILABLE and
        // halted the hub; it now blocks with the TS diagnostic.
        let mut state = hub_state(100);
        state.reserves.insert(77, BigInt::from(600_u64));
        let views = [r2c_view_for_token(77, 0x22, 400, 1)];

        let R2cScan {
            funded: targets,
            effects,
            ..
        } = collect_r2c_targets(&state, &views, MatchingStrategy::Amount, &catalog_anchors())
            .expect("targets");

        assert!(targets.is_empty());
        assert_eq!(
            effects.iter().map(diagnostic_event).collect::<Vec<_>>(),
            ["token_metadata_unavailable_manual"]
        );
    }

    #[test]
    fn unanchored_catalog_slot_is_blocked_for_r2c_and_skipped_for_c2r() {
        let mut state = hub_state(100);
        let token = TokenId::new(1).expect("token");
        state.reserves.insert(1, BigInt::from(1_000_000_u64));
        let R2cScan {
            funded: targets,
            mut effects,
            ..
        } = collect_r2c_targets(
            &state,
            &[r2c_view(0x22, 400, 1)],
            MatchingStrategy::Amount,
            &EntityTokenUsdAnchors::empty(),
        )
        .expect("targets");
        assert!(targets.is_empty());
        assert_eq!(
            effects.iter().map(diagnostic_event).collect::<Vec<_>>(),
            ["token_metadata_unavailable_manual"]
        );
        let delta = Delta::new(
            token,
            BigInt::from(1_000_000_000_u64),
            BigInt::from(600_000_000_u64),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
        )
        .expect("delta");
        let view = HubRebalanceAccountView {
            account_id: format!("0x{}", "22".repeat(32)),
            owner_side: Side::Left,
            pending_frame: false,
            settlement_transition_pending: false,
            queued_refunds: BTreeSet::new(),
            mempool_headroom: ACCOUNT_MEMPOOL_SIZE,
            settlement_workspace: None,
            requested_rebalance: BTreeMap::new(),
            fee_state: BTreeMap::new(),
            submitted_at_by_token: BTreeMap::new(),
            deltas: [(token, delta)].into_iter().collect(),
        };
        effects.clear();
        let (plans, executable, _) = collect_c2r(
            &state,
            &[view],
            true,
            50,
            &EntityTokenUsdAnchors::empty(),
            &mut effects,
        )
        .expect("c2r");
        assert!(plans.is_empty());
        assert!(executable.is_empty());
        assert!(effects.is_empty());
    }

    #[test]
    fn fresh_sent_batch_is_a_noop_but_stale_batch_queues_one_abort() {
        let fresh = withdraw_stale_batch(&state_with_sent(SENT_BATCH_STALE_MS, 1)).expect("fresh");
        assert!(fresh.is_none());

        let stale = withdraw_stale_batch(&state_with_sent(SENT_BATCH_STALE_MS + 2, 1))
            .expect("stale")
            .expect("handled");
        assert!(matches!(
            stale.entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(tx)] if tx.kind == EntityTxKind::JAbortSentBatch
        ));
    }

    #[test]
    fn fresh_sent_batch_still_queues_c2r_proposal_from_account_work() {
        let mut state = hub_state(100);
        state.j_batch_state = state_with_sent(100, 50).j_batch_state;
        let token = TokenId::new(1).expect("token");
        let delta = Delta::new(
            token,
            BigInt::from(1_000_000_000_u64),
            BigInt::from(600_000_000_u64),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
        )
        .expect("delta");
        let account_id = format!("0x{}", "22".repeat(32));
        let view = HubRebalanceAccountView {
            account_id,
            owner_side: Side::Left,
            pending_frame: false,
            settlement_transition_pending: false,
            queued_refunds: BTreeSet::new(),
            mempool_headroom: ACCOUNT_MEMPOOL_SIZE,
            settlement_workspace: None,
            requested_rebalance: BTreeMap::new(),
            fee_state: BTreeMap::new(),
            submitted_at_by_token: BTreeMap::new(),
            deltas: [(token, delta)].into_iter().collect(),
        };
        let result =
            apply_hub_rebalance(&mut state, &[view], &catalog_anchors(), false).expect("rebalance");
        assert!(result.envelope_mutations.is_empty());
        assert!(matches!(
            result.outputs[0].entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(tx)] if tx.kind == EntityTxKind::SettlePropose
        ));
        assert_eq!(
            result
                .effects
                .iter()
                .map(diagnostic_event)
                .collect::<Vec<_>>(),
            [
                "c2r_withdraw_overcollateralized",
                "c2r_settle_propose_queued"
            ]
        );
    }

    #[test]
    fn r2c_request_queues_batch_marker_and_broadcast_atomically() {
        let mut state = hub_state(100);
        let token = TokenId::new(1).expect("token");
        state
            .reserves
            .insert(token.get(), BigInt::from(1_000_000_u64));
        let delta = Delta::new(
            token,
            BigInt::from(0_u8),
            BigInt::from(-1_000_000_i64),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
        )
        .expect("delta");
        let account_id = format!("0x{}", "22".repeat(32));
        let view = HubRebalanceAccountView {
            account_id: account_id.clone(),
            owner_side: Side::Left,
            pending_frame: false,
            settlement_transition_pending: false,
            queued_refunds: BTreeSet::new(),
            mempool_headroom: ACCOUNT_MEMPOOL_SIZE,
            settlement_workspace: None,
            requested_rebalance: [(token, BigInt::from(500_000_u64))].into_iter().collect(),
            fee_state: [(
                token,
                HubRebalanceFeeState {
                    request_id: "request-1".into(),
                    fee_paid_upfront: BigInt::from(100_000_u64),
                    requested_amount: BigInt::from(500_000_u64),
                    requested_by_left: false,
                    policy_version: 1,
                    requested_at: 1,
                    refund: false,
                    refunded_amount: None,
                },
            )]
            .into_iter()
            .collect(),
            submitted_at_by_token: BTreeMap::new(),
            deltas: [(token, delta)].into_iter().collect(),
        };
        let result =
            apply_hub_rebalance(&mut state, &[view], &catalog_anchors(), false).expect("rebalance");
        assert!(matches!(
            result.envelope_mutations.as_slice(),
            [(target, AccountEnvelopeMutation::SetRebalanceSubmittedAt { token_id: 1, submitted_at: Some(100) })]
                if target == &account_id
        ));
        assert!(matches!(
            result.outputs[0].entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(tx)] if tx.kind == EntityTxKind::JBroadcast
        ));
        assert_eq!(
            state
                .j_batch_state
                .as_ref()
                .expect("batch")
                .batch
                .reserve_to_collateral
                .len(),
            1
        );
        assert_eq!(
            result
                .effects
                .iter()
                .map(diagnostic_event)
                .collect::<Vec<_>>(),
            ["batch_add", "j_broadcast_queued"]
        );
    }

    /// A signed withdrawal that the hub may execute.
    fn ready_c2r_view() -> HubRebalanceAccountView {
        let mut ready = r2c_view(0x33, 1, 1);
        ready.requested_rebalance.clear();
        ready.settlement_workspace = Some(CanonicalValue::Object(vec![
            (
                "ops".into(),
                CanonicalValue::Array(vec![c2r_op(
                    TokenId::new(1).expect("token"),
                    BigInt::from(1_u8),
                )]),
            ),
            ("lastModifiedByLeft".into(), CanonicalValue::Bool(true)),
            ("executorIsLeft".into(), CanonicalValue::Bool(true)),
            (
                "status".into(),
                CanonicalValue::String("ready_to_submit".into()),
            ),
            ("rightHanko".into(), CanonicalValue::String("0x12".into())),
        ]));
        ready
    }

    /// A deposit into the Account 0x22 that waits in the draft with the money it spends.
    fn drafted_deposit(
        token_id: U256,
        amount: U256,
    ) -> (
        crate::j_batch::ExternalTokenToReserve,
        crate::j_batch::ReserveToCollateral,
    ) {
        let credit = crate::j_batch::ExternalTokenToReserve {
            entity: [0x11; 32],
            contract_address: [0x22; 20],
            external_token_id: U256::zero(),
            token_type: 0,
            internal_token_id: token_id,
            amount,
        };
        let collateral = crate::j_batch::ReserveToCollateral {
            token_id,
            receiving_entity: [0x11; 32],
            pairs: vec![crate::j_batch::EntityAmount {
                entity: [0x22; 32],
                amount,
            }],
        };
        (credit, collateral)
    }

    fn decimal(row: &serde_json::Value, name: &str, default: i64) -> BigInt {
        row[name].as_str().map_or_else(
            || BigInt::from(default),
            |text| text.parse().expect("decimal"),
        )
    }

    fn vector_view(row: &serde_json::Value, token: TokenId) -> HubRebalanceAccountView {
        let request = &row["request"];
        let asked = request.is_object();
        let mut view = r2c_view_for_token(u32::from(token.get()), 0x22, 400, 1_000);
        if row["settlement"].is_string() {
            view.settlement_workspace = ready_c2r_view().settlement_workspace;
        }
        if row["queueFull"] == true {
            view.mempool_headroom = 0;
        }
        view.deltas.clear();
        if row["row"] != false {
            let zero = || BigInt::from(0_u8);
            let delta = Delta::new(
                token,
                decimal(row, "collateral", 0),
                zero(),
                -decimal(row, "debt", if asked { 400 } else { 0 }),
                decimal(row, "credit", 1_000),
                zero(),
                zero(),
                zero(),
                zero(),
                zero(),
            );
            view.deltas.insert(token, delta.expect("delta"));
        }
        if !asked {
            view.requested_rebalance.clear();
            view.fee_state.clear();
            return view;
        }
        let left = decimal(request, "left", 400);
        view.requested_rebalance.insert(token, left);
        let fee = view.fee_state.get_mut(&token).expect("fee");
        fee.fee_paid_upfront = decimal(request, "fee", 5);
        fee.requested_at = request["requestedAt"].as_u64().unwrap_or(1_000);
        fee.requested_by_left = request["byHub"] == true;
        fee.refund = request["refunded"].is_string();
        if request["submitted"] == true {
            view.submitted_at_by_token.insert(token, 5);
        }
        if request["refundQueued"] == true {
            view.queued_refunds.insert(token);
        }
        view
    }

    // Parity: "one hour of a hub with %s signs no frame without work" (TS), over the same vectors.
    #[test]
    fn a_hub_wakes_only_for_work_that_a_tick_can_move() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../core/__tests__/rscore/hub-rebalance-wake-vectors.json"
        ))
        .expect("vectors");
        let now = vectors["timestamp"].as_u64().expect("timestamp");
        let timeout = vectors["refundTimeoutMs"].as_u64().expect("timeout");
        for row in vectors["cases"].as_array().expect("cases") {
            let name = row["name"].as_str().expect("name");
            let token_id = u16::try_from(row["token"].as_u64().unwrap_or(1)).expect("token");
            let token = TokenId::new(u32::from(token_id)).expect("token");
            let mut state = hub_state(now);
            let Some(CanonicalValue::Object(fields)) = state.hub_rebalance_config.as_mut() else {
                panic!("config")
            };
            fields.push(("rebalanceTimeoutMs".into(), number_u64(timeout).unwrap()));
            state
                .reserves
                .insert(token.get(), decimal(row, "reserve", 0));
            let view = vector_view(row, token);
            let mut lane = JBatchState::default();
            let word = |name| positive_u256(&decimal(row, name, 0)).expect("word");
            if row["spent"].is_string() {
                let transfer = crate::j_batch::ReserveToReserve {
                    receiving_entity: [0x77; 32],
                    token_id: U256::from(token_id),
                    amount: word("spent"),
                };
                lane.batch.reserve_to_reserve.push(transfer);
            }
            if row["drafted"].is_string() {
                let (credit, collateral) = drafted_deposit(U256::from(token_id), word("drafted"));
                lane.batch.external_token_to_reserve.push(credit);
                lane.batch.reserve_to_collateral.push(collateral);
            }
            state.j_batch_state = Some(lane);
            if row["settlement"] == "intended" {
                let intent = (view.account_id.clone(), CanonicalValue::Null);
                state.settlement_continuations =
                    Some(crate::EntityCanonicalCollection::from_entries([intent]).expect("intent"));
            }
            let views = [view];
            let work_at = rebalance_work_at(&state, &views, &catalog_anchors()).expect(name);
            assert_eq!(work_at, row["workAt"].as_u64(), "{name}");
            // The answer is the one of the handler, not a second opinion.
            state.timestamp = work_at.map_or(now + 3_600_000, |at| at.max(now + 1_000));
            let tick = apply_hub_rebalance(&mut state, &views, &catalog_anchors(), false);
            let tick = tick.expect(name);
            let moved = tick.outputs.len() + tick.refunds.len() + tick.envelope_mutations.len() > 0;
            assert_eq!(moved, work_at.is_some(), "{name}");
        }
    }

    // Parity: "a deposit past one uint256 waits and an intended settlement is left alone" (TS).
    #[test]
    fn a_deposit_past_one_uint256_waits_and_an_intended_settlement_is_left_alone() {
        let near = U256::MAX - U256::from(1_u8);
        for (drafted, intended, deposited, submitted, executed) in [
            (U256::MAX, false, U256::MAX, false, 1),
            (near, false, U256::MAX, true, 1),
            (U256::zero(), true, U256::from(1_u8), true, 0),
        ] {
            let mut state = hub_state(100);
            state.reserves.insert(1, BigInt::from(1_u8));
            let mut lane = JBatchState::default();
            if drafted > U256::zero() {
                let (credit, collateral) = drafted_deposit(U256::from(1_u8), drafted);
                lane.batch.external_token_to_reserve.push(credit);
                lane.batch.reserve_to_collateral.push(collateral);
            }
            state.j_batch_state = Some(lane);
            let ready = ready_c2r_view();
            if intended {
                let row = (ready.account_id.clone(), CanonicalValue::Null);
                state.settlement_continuations = Some(
                    crate::EntityCanonicalCollection::from_entries([row]).expect("continuation"),
                );
            }
            let views = [r2c_view(0x22, 1, 1), ready];
            let result = apply_hub_rebalance(&mut state, &views, &catalog_anchors(), false)
                .expect("a request that does not fit never stops the wake");
            let batch = &state.j_batch_state.as_ref().expect("batch").batch;
            let [operation] = batch.reserve_to_collateral.as_slice() else {
                panic!("one deposit operation");
            };
            assert_eq!(operation.pairs.len(), 1);
            assert_eq!(operation.pairs[0].amount, deposited);
            assert_eq!(result.envelope_mutations.len(), usize::from(submitted));
            let events = result.effects.iter().map(diagnostic_event);
            let count = events.filter(|event| *event == "c2r_settle_execute_queued");
            assert_eq!(count.count(), executed);
        }
    }

    #[test]
    fn scheduled_work_takes_only_what_the_draft_leaves_free() {
        // (transfers in the draft, amount of each, recovered batch, request, deposit, executes, broadcast)
        for (queued, spent, recovered, request, deposit, executed, broadcast) in [
            (48, 1, false, true, 400, 1, true),
            (49, 1, false, true, 400, 0, true),
            (50, 1, false, true, 0, 0, true),
            (50, 1, false, false, 0, 0, false),
            (1, 900, false, true, 100, 1, true),
            (1, 1_000, false, true, 0, 1, true),
            (0, 0, true, true, 0, 1, true),
        ] {
            let mut state = hub_state(100);
            state.reserves.insert(1, BigInt::from(1_000_u64));
            let transfer = crate::j_batch::ReserveToReserve {
                receiving_entity: [0x77; 32],
                token_id: U256::from(1),
                amount: U256::from(spent),
            };
            let mut lane = JBatchState::default();
            lane.batch.reserve_to_reserve = vec![transfer.clone(); queued];
            // It leaves first and may spend the same reserve, so nothing is drafted beside it.
            if recovered {
                lane.recovery_batches = vec![crate::j_batch::JBatch {
                    reserve_to_reserve: vec![crate::j_batch::ReserveToReserve {
                        amount: U256::from(900),
                        ..transfer
                    }],
                    ..Default::default()
                }];
            }
            state.j_batch_state = Some(lane);
            let ready = ready_c2r_view();
            let views = if request {
                vec![r2c_view(0x22, 400, 1), ready]
            } else {
                Vec::new()
            };
            let result = apply_hub_rebalance(&mut state, &views, &catalog_anchors(), false)
                .expect("a spent or full draft never stops the wake");
            let batch = &state.j_batch_state.as_ref().expect("batch").batch;
            let pairs = batch
                .reserve_to_collateral
                .iter()
                .flat_map(|operation| operation.pairs.iter().map(|pair| pair.amount))
                .collect::<Vec<_>>();
            let expected = if deposit > 0 {
                vec![U256::from(deposit)]
            } else {
                Vec::new()
            };
            assert_eq!(pairs, expected, "draft of {queued} x {spent}");
            assert_eq!(result.envelope_mutations.len(), usize::from(deposit > 0));
            let events = result.effects.iter().map(diagnostic_event);
            let count = |name| events.clone().filter(|event| *event == name).count();
            assert_eq!(count("c2r_settle_execute_queued"), executed);
            // Work that found no room needs the draft to leave.
            assert_eq!(count("j_broadcast_queued"), usize::from(broadcast));
        }
    }

    #[test]
    fn old_submitted_request_remains_exact_once_latched() {
        let mut state = hub_state(1_000_000);
        let token = TokenId::new(1).expect("token");
        state
            .reserves
            .insert(token.get(), BigInt::from(1_000_000_u64));
        let delta = Delta::new(
            token,
            BigInt::from(0_u8),
            BigInt::from(-500_000_i64),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
            BigInt::from(0_u8),
        )
        .expect("delta");
        let account_id = format!("0x{}", "22".repeat(32));
        let view = HubRebalanceAccountView {
            account_id,
            owner_side: Side::Left,
            pending_frame: false,
            settlement_transition_pending: false,
            queued_refunds: BTreeSet::new(),
            mempool_headroom: ACCOUNT_MEMPOOL_SIZE,
            settlement_workspace: None,
            requested_rebalance: [(token, BigInt::from(500_000_u64))].into_iter().collect(),
            fee_state: [(
                token,
                HubRebalanceFeeState {
                    request_id: "already-submitted-request".into(),
                    fee_paid_upfront: BigInt::from(100_000_u64),
                    requested_amount: BigInt::from(500_000_u64),
                    requested_by_left: false,
                    policy_version: 1,
                    requested_at: 1,
                    refund: false,
                    refunded_amount: None,
                },
            )]
            .into_iter()
            .collect(),
            submitted_at_by_token: [(token, 1)].into_iter().collect(),
            deltas: [(token, delta)].into_iter().collect(),
        };

        let result =
            apply_hub_rebalance(&mut state, &[view], &catalog_anchors(), false).expect("rebalance");

        assert!(result.envelope_mutations.is_empty());
        assert!(result.outputs.is_empty());
        assert!(
            state
                .j_batch_state
                .as_ref()
                .expect("batch")
                .batch
                .reserve_to_collateral
                .is_empty()
        );
    }
}
