//! Canonical cross-j Entity transitions.
//!
//! Values remain the exact TypeScript consensus shape inside persistent radix
//! collections. This module owns transition validation and ordered routed
//! outputs; Runtime only binds transport after WAL fsync.

mod committed;
mod settlement;
mod setup;
pub(crate) use settlement::terminalize_finalized_routes;
#[cfg(test)]
mod group_d_parity;
mod opening_proposal;
mod salvage_binary;

pub(crate) use committed::apply_committed_account_tx_followup;
pub use opening_proposal::{
    CrossJOpeningProposalSelection, CrossJOpeningSelectionError, CrossJOpeningSiblingEntityView,
    can_propose_beside_waiting_legs, select_cross_j_opening_proposal,
};

use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use ethabi::{ParamType, Token};
use num_bigint::{BigInt, BigUint, Sign};
use sha3::{Digest as _, Keccak256};
use xln_rscore_engine::cross_j_route::canonical_market_assets;
use xln_rscore_engine::{AccountTx, HashLadderRevealRegisteredEvent};
use xln_rscore_protocol::hex_util::encode_hex_lower as hex;
pub(crate) use xln_rscore_protocol::trim_ecmascript;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, encode_canonical_consensus_bytes};

use crate::{
    AccountProposalWork, CanonicalEntityTx, CrossJurisdictionRuntimeOutput,
    EntityCanonicalCollection, EntityFrameAuthority, EntityFrameEvent, EntityKernelError,
    EntityStateSlice, EntityTxKind, LocalEntityOutput, LocalEntityOutputTx, PairDimensions,
    SameJOffer, Side,
};

use crate::local_tx::is_self_runtime_continuation_kind;
use crate::swapbook::SameJOutputDelta;

#[derive(Clone, Debug, Default)]
pub struct CrossJurisdictionApplyResult {
    pub j_outputs: Vec<crate::EntityJOutput>,
    pub hashes_to_sign: Vec<crate::HashToSign>,
    pub outputs: Vec<LocalEntityOutput>,
    pub proposal_work: Vec<AccountProposalWork>,
    pub(crate) events: Vec<EntityFrameEvent>,
    pub(crate) orderbook_deltas: Vec<SameJOutputDelta>,
    pub(crate) account_envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct HashLadderRevealApplyResult {
    pub outputs: Vec<LocalEntityOutput>,
    pub matching_recovery_pull_ids: Vec<String>,
    pub port_lane_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CrossJurisdictionAccountViewRequest {
    pub account_id: String,
    pub pull_ids: Vec<String>,
    pub swap_offer_ids: Vec<String>,
    /// Wire data of the locks these transactions are about to queue.
    pub pull_locks: Vec<CanonicalValue>,
    pub dispute: bool,
}

/// One canonical projection of a cross-j route into the shared orderbook.
/// This is derived on demand from the route; it is never stored as a second
/// book, index or settlement record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CrossJurisdictionMarket {
    pub book_owner: String,
    pub source_asset_key: String,
    pub target_asset_key: String,
    pub pair_id: String,
    pub side: Side,
    pub dimensions: PairDimensions,
    pub base_token_id: u32,
    pub quote_token_id: u32,
    pub base_amount: BigInt,
    pub quote_amount: BigInt,
    pub price_ticks: BigInt,
    pub maker_id: String,
    pub source_total: BigInt,
    pub target_total: BigInt,
    pub filled_source: BigInt,
    pub filled_target: BigInt,
    pub executed_source: BigInt,
    pub executed_target: BigInt,
    pub previous_fill_ratio: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct CrossJurisdictionBookFill {
    pub route: CanonicalValue,
    /// Hub-internal ladder ratio and cumulative book execution.
    pub data: CanonicalValue,
}

/// One dispute-preparation decision for a cross-j Account offer. The route is
/// canonicalized here, where all other cross-j outputs are constructed, so
/// dispute handling cannot grow a second route/hash/signer implementation.
pub(crate) enum DisputeBookRemovalPlan {
    Local { source_entity_id: String },
    Remote { output: LocalEntityOutput },
}

fn invalid(kind: EntityTxKind, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::InvalidLocalEntityTx {
        kind: kind.as_str(),
        detail: detail.into(),
    }
}

fn cooperative_source_spend(
    route: &CanonicalValue,
    proof: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<Option<CanonicalValue>, EntityKernelError> {
    let gross = required_bigint(proof, "cumulativeSourceAmount", kind)?;
    if xln_rscore_engine::cross_j_route::canonical_source_is_base(route)
        .map_err(|detail| invalid(kind, detail))?
        || gross == BigInt::from(0)
    {
        return Ok(None);
    }
    let exact = required_bigint(route, "executionSourceAmount", kind)?;
    if exact <= BigInt::from(0) || exact > gross {
        return Err(invalid(
            kind,
            format!("SOURCE_EXECUTION_INVALID:exact={exact}:gross={gross}"),
        ));
    }
    Ok(Some(CanonicalValue::BigInt(exact)))
}

fn source_close_data(
    route: &CanonicalValue,
    pull_id: &str,
    binary: &str,
    proof: CanonicalValue,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    let exact = cooperative_source_spend(route, &proof, kind)?;
    let mut fields = vec![
        ("pullId".into(), string(pull_id)),
        ("binary".into(), string(binary)),
        ("proof".into(), proof),
    ];
    if let Some(exact) = exact {
        fields.push(("executionAmount".into(), exact));
    }
    Ok(CanonicalValue::Object(fields))
}

/// TS `MalformedEntityFrameInputError`: the command is wrong, not the runtime.
fn rejected(kind: EntityTxKind, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::rejected(kind.as_str(), detail)
}

fn object(value: &CanonicalValue) -> Option<&[(String, CanonicalValue)]> {
    match value {
        CanonicalValue::Object(fields) => Some(fields),
        _ => None,
    }
}

fn object_mut(value: &mut CanonicalValue) -> Option<&mut Vec<(String, CanonicalValue)>> {
    match value {
        CanonicalValue::Object(fields) => Some(fields),
        _ => None,
    }
}

fn field<'a>(value: &'a CanonicalValue, name: &str) -> Option<&'a CanonicalValue> {
    object(value)?
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

fn text<'a>(value: &'a CanonicalValue, name: &str) -> Option<&'a str> {
    match field(value, name)? {
        CanonicalValue::String(value) => Some(value),
        _ => None,
    }
}

fn nested_text<'a>(value: &'a CanonicalValue, parent: &str, name: &str) -> Option<&'a str> {
    text(field(value, parent)?, name)
}

fn unsigned(value: &CanonicalValue, name: &str) -> Option<u64> {
    match field(value, name)? {
        CanonicalValue::Number(value) => value.as_str().parse().ok(),
        _ => None,
    }
}

fn bigint(value: &CanonicalValue, name: &str) -> Option<BigInt> {
    match field(value, name)? {
        CanonicalValue::BigInt(value) => Some(value.clone()),
        CanonicalValue::Number(value) => value.as_str().parse().ok(),
        _ => None,
    }
}

fn required_u32(
    value: &CanonicalValue,
    name: &'static str,
    kind: EntityTxKind,
) -> Result<u32, EntityKernelError> {
    unsigned(value, name)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| invalid(kind, format!("{name}:U32")))
}

fn required_bigint(
    value: &CanonicalValue,
    name: &'static str,
    kind: EntityTxKind,
) -> Result<BigInt, EntityKernelError> {
    bigint(value, name).ok_or_else(|| invalid(kind, format!("{name}:BIGINT")))
}

fn set(
    value: &mut CanonicalValue,
    key: &str,
    next: CanonicalValue,
) -> Result<(), EntityKernelError> {
    let fields = object_mut(value).ok_or_else(|| EntityKernelError::CommitmentEncoding {
        detail: "CROSS_J_OBJECT_REQUIRED".into(),
    })?;
    if let Some((_, value)) = fields.iter_mut().find(|(field, _)| field == key) {
        *value = next;
    } else {
        fields.push((key.to_string(), next));
    }
    Ok(())
}

fn remove(value: &mut CanonicalValue, key: &str) -> Result<(), EntityKernelError> {
    let fields = object_mut(value).ok_or_else(|| EntityKernelError::CommitmentEncoding {
        detail: "CROSS_J_OBJECT_REQUIRED".into(),
    })?;
    fields.retain(|(field, _)| field != key);
    Ok(())
}

fn string(value: impl Into<String>) -> CanonicalValue {
    CanonicalValue::String(value.into())
}

fn number(
    value: u64,
    kind: EntityTxKind,
    name: &'static str,
) -> Result<CanonicalValue, EntityKernelError> {
    Ok(CanonicalValue::Number(
        CanonicalNumber::try_from_u64(value)
            .map_err(|_| invalid(kind, format!("{name}:UNSAFE")))?,
    ))
}

fn parse_stack(value: &str, kind: EntityTxKind) -> Result<(u64, String), EntityKernelError> {
    xln_rscore_engine::cross_j_route::parse_stack(value).map_err(|detail| invalid(kind, detail))
}

fn canonical_book_and_venue(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(String, String), EntityKernelError> {
    xln_rscore_engine::cross_j_route::canonical_book_and_venue(route)
        .map_err(|detail| invalid(kind, detail))
}

fn canonical_route(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    if object(route).is_none() {
        return Err(invalid(kind, "ROUTE_OBJECT"));
    }
    if kind == EntityTxKind::PrepareCrossJurisdictionSwap
        && nested_text(route, "source", "jurisdiction").map(normalized)
            == nested_text(route, "target", "jurisdiction").map(normalized)
    {
        return Err(rejected(kind, "DISTINCT_STACKS_REQUIRED"));
    }
    xln_rscore_engine::cross_j_route::canonical_route(route).map_err(|detail| invalid(kind, detail))
}

fn route(tx: &CanonicalEntityTx) -> Result<CanonicalValue, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let route = field(data, "route").ok_or_else(|| invalid(tx.kind, "ROUTE_MISSING"))?;
    if object(route).is_none() {
        return Err(invalid(tx.kind, "ROUTE_OBJECT"));
    }
    canonical_route(route, tx.kind)
}

/// A route another Hub wrote: one we cannot canonicalize costs that Hub its message.
fn peer_route(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    canonical_route(route, kind).map_err(|error| rejected(kind, format!("ROUTE_INVALID:{error}")))
}

fn route_order_id(kind: EntityTxKind, route: &CanonicalValue) -> Result<&str, EntityKernelError> {
    text(route, "orderId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "ORDER_ID_MISSING"))
}

fn normalized(value: &str) -> String {
    trim_ecmascript(value).to_ascii_lowercase()
}

fn cross_j_event_invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::JEventInvalid {
        detail: detail.into(),
    }
}

fn canonical_event_number(
    value: u64,
    field: &'static str,
) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| cross_j_event_invalid(format!("{field}:SAFE_INTEGER")))
}

fn canonical_hex32(value: &str, field: &'static str) -> Result<[u8; 32], EntityKernelError> {
    let value = value.strip_prefix("0x").unwrap_or(value);
    let bytes = ::hex::decode(value).map_err(|_| cross_j_event_invalid(format!("{field}:HEX")))?;
    bytes
        .try_into()
        .map_err(|_| cross_j_event_invalid(format!("{field}:BYTES32")))
}

fn pull_ladder_hash(pull: &CanonicalValue) -> Result<[u8; 32], EntityKernelError> {
    let full_hash = canonical_hex32(
        text(pull, "fullHash")
            .ok_or_else(|| cross_j_event_invalid("CROSS_J_PULL_FULL_HASH_MISSING"))?,
        "CROSS_J_PULL_FULL_HASH",
    )?;
    let partial_root = canonical_hex32(
        text(pull, "partialRoot")
            .ok_or_else(|| cross_j_event_invalid("CROSS_J_PULL_PARTIAL_ROOT_MISSING"))?,
        "CROSS_J_PULL_PARTIAL_ROOT",
    )?;
    let mut encoded = [0_u8; 64];
    encoded[..32].copy_from_slice(&full_hash);
    encoded[32..].copy_from_slice(&partial_root);
    Ok(Keccak256::digest(encoded).into())
}

fn hash_ladder_binary(event: &HashLadderRevealRegisteredEvent) -> String {
    if event.fill_ratio == u16::MAX {
        return format!("0x{}", hex(&event.full_secret));
    }
    let mut bytes = Vec::with_capacity(130);
    bytes.extend_from_slice(&event.fill_ratio.to_be_bytes());
    for reveal in event.reveals {
        bytes.extend_from_slice(&reveal);
    }
    format!("0x{}", hex(&bytes))
}

fn terminal_route(route: &CanonicalValue) -> bool {
    matches!(
        text(route, "status"),
        Some("settled" | "cancelled" | "expired")
    )
}

fn route_runtime_expired(route: &CanonicalValue, now_ms: u64) -> bool {
    let deadline = unsigned(route, "expiresAt")
        .or_else(|| {
            field(route, "timePolicy").and_then(|policy| unsigned(policy, "runtimeExpiresAtMs"))
        })
        .unwrap_or(0);
    deadline > 0 && deadline <= now_ms
}

/// Stop offering off-chain reveals as soon as the source claim is due.
fn source_claim_due(route: &CanonicalValue, now_ms: u64) -> bool {
    field(route, "sourcePull")
        .and_then(|pull| unsigned(pull, "deadline"))
        .is_some_and(|deadline| {
            now_ms >= xln_rscore_engine::cross_j_route::source_claim_at_ms(deadline)
        })
}

fn prefixed_hex(bytes: &[u8]) -> String {
    format!("0x{}", hex(bytes))
}

fn keccak_text(value: &str) -> [u8; 32] {
    Keccak256::digest(value.as_bytes()).into()
}

fn hash_steps(mut value: [u8; 32], steps: u8) -> [u8; 32] {
    for _ in 0..steps {
        value = Keccak256::digest(value).into();
    }
    value
}

struct HashLadderProof {
    full_secret: [u8; 32],
    nibble_bases: [[u8; 32]; 4],
    full_hash: [u8; 32],
    partial_root: [u8; 32],
}

fn hash_ladder_proof(runtime_seed: &str, route_hash: &str) -> HashLadderProof {
    let runtime_seed = trim_ecmascript(runtime_seed);
    let private_seed = prefixed_hex(&keccak_text(&format!(
        "xln:cross-j:hashladder-private-seed:v1:{runtime_seed}:{route_hash}"
    )));
    let secret = |suffix: &str| keccak_text(&format!("{private_seed}:{suffix}"));
    let full_secret = secret("full");
    let nibble_bases = [secret("n0"), secret("n1"), secret("n2"), secret("n3")];
    let roots = nibble_bases.map(|base| hash_steps(base, 15));
    let mut packed = [0_u8; 128];
    for (index, root) in roots.iter().enumerate() {
        packed[index * 32..(index + 1) * 32].copy_from_slice(root);
    }
    HashLadderProof {
        full_secret,
        nibble_bases,
        full_hash: Keccak256::digest(full_secret).into(),
        partial_root: Keccak256::digest(packed).into(),
    }
}

fn pull_id(route_hash: &str, leg: &str) -> String {
    prefixed_hex(&keccak_text(&format!(
        "xln:cross-j:pull-id:v1:{route_hash}:{leg}"
    )))
}

fn signed_beneficiary_amount(beneficiary: &str, counterparty: &str, amount: &BigInt) -> BigInt {
    if normalized(beneficiary) < normalized(counterparty) {
        amount.clone()
    } else {
        -amount
    }
}

fn prepared_route(
    route: &CanonicalValue,
    runtime_seed: &str,
    now: u64,
) -> Result<CanonicalValue, EntityKernelError> {
    let kind = EntityTxKind::MaterializeCrossJurisdictionSwap;
    let mut route = canonical_route(route, kind)?;
    let expires = unsigned(&route, "expiresAt").unwrap_or(0);
    if expires <= now {
        return Err(invalid(kind, format!("EXPIRES_AT_INVALID:{expires}:{now}")));
    }
    let route_hash = text(&route, "routeHash")
        .ok_or_else(|| invalid(kind, "ROUTE_HASH_MISSING"))?
        .to_string();
    let deadlines = xln_rscore_engine::cross_j_route::absolute_deadlines(&route)
        .map_err(|error| invalid(kind, error))?;
    let proof = hash_ladder_proof(runtime_seed, &route_hash);
    let source = field(&route, "source")
        .cloned()
        .ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
    let target = field(&route, "target")
        .cloned()
        .ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
    let source_amount = required_bigint(&source, "amount", kind)?;
    let target_amount = required_bigint(&target, "amount", kind)?;
    let pull = |leg: &CanonicalValue,
                leg_name: &str,
                amount: &BigInt|
     -> Result<CanonicalValue, EntityKernelError> {
        let beneficiary = text(leg, "counterpartyEntityId")
            .ok_or_else(|| invalid(kind, "PULL_BENEFICIARY_MISSING"))?;
        let counterparty =
            text(leg, "entityId").ok_or_else(|| invalid(kind, "PULL_COUNTERPARTY_MISSING"))?;
        Ok(CanonicalValue::Object(vec![
            ("pullId".into(), string(pull_id(&route_hash, leg_name))),
            (
                "deadline".into(),
                number(
                    if leg_name == "source" {
                        deadlines.0.get()
                    } else {
                        deadlines.1.get()
                    },
                    kind,
                    "DEADLINE",
                )?,
            ),
            (
                "tokenId".into(),
                field(leg, "tokenId")
                    .cloned()
                    .ok_or_else(|| invalid(kind, "PULL_TOKEN_MISSING"))?,
            ),
            ("amount".into(), CanonicalValue::BigInt(amount.clone())),
            (
                "signedAmount".into(),
                CanonicalValue::BigInt(signed_beneficiary_amount(
                    beneficiary,
                    counterparty,
                    amount,
                )),
            ),
            ("fullHash".into(), string(prefixed_hex(&proof.full_hash))),
            (
                "partialRoot".into(),
                string(prefixed_hex(&proof.partial_root)),
            ),
        ]))
    };
    set(
        &mut route,
        "sourcePull",
        pull(&source, "source", &source_amount)?,
    )?;
    set(
        &mut route,
        "targetPull",
        pull(&target, "target", &target_amount)?,
    )?;
    set(&mut route, "status", string("target_prepared"))?;
    set(&mut route, "updatedAt", number(now, kind, "TIMESTAMP")?)?;
    Ok(route)
}

fn reveal_binary(proof: &HashLadderProof, fill_ratio: u16) -> String {
    if fill_ratio == 0 {
        return "0x".into();
    }
    if fill_ratio == u16::MAX {
        return prefixed_hex(&proof.full_secret);
    }
    let digits = [
        ((fill_ratio >> 12) & 0x0f) as u8,
        ((fill_ratio >> 8) & 0x0f) as u8,
        ((fill_ratio >> 4) & 0x0f) as u8,
        (fill_ratio & 0x0f) as u8,
    ];
    let reveals = std::array::from_fn::<_, 4, _>(|index| {
        hash_steps(proof.nibble_bases[index], 15 - digits[index])
    });
    let mut binary = Vec::with_capacity(130);
    binary.extend_from_slice(&fill_ratio.to_be_bytes());
    for reveal in reveals {
        binary.extend_from_slice(&reveal);
    }
    prefixed_hex(&binary)
}

pub fn proposer_materialization_key(tx: &CanonicalEntityTx) -> Option<String> {
    match tx.kind {
        EntityTxKind::MaterializeCrossJurisdictionSwap => tx
            .frame_data()
            .and_then(|data| field(data, "route"))
            .and_then(|route| text(route, "orderId"))
            .map(|order_id| format!("setup:{order_id}")),
        EntityTxKind::MaterializeCrossJurisdictionClear => tx
            .frame_data()
            .and_then(|data| text(data, "orderId"))
            .map(|order_id| format!("clear:{order_id}")),
        _ => None,
    }
}

/// Resolve the local Account that must start its sibling dispute after an
/// authenticated DisputeStarted event on the other route leg. This is the one
/// role resolver used both to request the worker-owned Account view and to
/// execute the Entity transition; duplicating this four-party mapping risks
/// starting the observed Account again instead of its sibling.
pub(crate) fn force_sibling_dispute_counterparty(
    state: &EntityStateSlice,
    route_id: &str,
    observed_counterparty_entity_id: &str,
) -> Result<String, EntityKernelError> {
    let kind = EntityTxKind::CrossJurisdictionForceSiblingDispute;
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(route_id))
        .ok_or_else(|| invalid(kind, format!("ROUTE_MISSING:{route_id}")))?;
    if field(route, "sourcePull").is_none() || field(route, "targetPull").is_none() {
        return Err(invalid(kind, format!("PULLS_MISSING:{route_id}")));
    }
    let self_id = normalized(&state.entity_id);
    let observed = normalized(observed_counterparty_entity_id);
    let source = [
        nested_text(route, "source", "entityId").map(normalized),
        nested_text(route, "source", "counterpartyEntityId").map(normalized),
    ];
    let target = [
        nested_text(route, "target", "entityId").map(normalized),
        nested_text(route, "target", "counterpartyEntityId").map(normalized),
    ];
    if source.iter().any(Option::is_none) || target.iter().any(Option::is_none) {
        return Err(invalid(
            kind,
            format!("ROUTE_PARTICIPANT_MISSING:{route_id}"),
        ));
    }
    let source = source.map(Option::unwrap);
    let target = target.map(Option::unwrap);
    let on_source = source.contains(&self_id);
    let on_target = target.contains(&self_id);
    if on_source == on_target {
        return Err(invalid(
            kind,
            format!("NOT_UNIQUE_PARTICIPANT:{route_id}:{self_id}"),
        ));
    }
    let (local_leg, other_leg) = if on_source {
        (&source, &target)
    } else {
        (&target, &source)
    };
    if observed == self_id || !other_leg.contains(&observed) {
        return Err(invalid(
            kind,
            format!("OBSERVED_LEG_INVALID:{route_id}:{observed}:{self_id}"),
        ));
    }
    local_leg
        .iter()
        .find(|participant| **participant != self_id)
        .cloned()
        .ok_or_else(|| invalid(kind, format!("LOCAL_COUNTERPARTY_MISSING:{route_id}")))
}

/// The Accounts these commands will read. Planning never judges a command: a
/// peer may have written it, so one it cannot read asks for nothing and the
/// handler answers it.
pub(crate) fn cross_jurisdiction_account_view_requests(
    state: &EntityStateSlice,
    txs: &[CanonicalEntityTx],
) -> Result<Vec<CrossJurisdictionAccountViewRequest>, EntityKernelError> {
    let mut requests =
        std::collections::BTreeMap::<String, CrossJurisdictionAccountViewRequest>::new();
    for tx in txs {
        let data = tx
            .frame_data()
            .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
        let mut add = |account_id: String,
                       pull_id: Option<String>,
                       offer_id: Option<String>,
                       dispute: bool| {
            if !state.known_accounts.contains(&account_id) {
                return;
            }
            let request = requests.entry(account_id.clone()).or_insert_with(|| {
                CrossJurisdictionAccountViewRequest {
                    account_id,
                    ..Default::default()
                }
            });
            if let Some(pull_id) = pull_id
                && !request.pull_ids.contains(&pull_id)
            {
                request.pull_ids.push(pull_id);
            }
            if let Some(offer_id) = offer_id
                && !request.swap_offer_ids.contains(&offer_id)
            {
                request.swap_offer_ids.push(offer_id);
            }
            request.dispute |= dispute;
        };
        match tx.kind {
            EntityTxKind::PrepareCrossJurisdictionSwap => {
                let Ok(route) = route(tx) else { continue };
                let local = normalized(&state.entity_id);
                let user = nested_text(&route, "source", "entityId").map(normalized);
                let hub = nested_text(&route, "source", "counterpartyEntityId").map(normalized);
                if user.as_deref() == Some(local.as_str()) {
                    if let Some(hub) = hub {
                        add(hub, None, None, false);
                    }
                } else if hub.as_deref() == Some(local.as_str())
                    && let Some(user) = user
                {
                    add(user, None, None, false);
                }
            }
            EntityTxKind::AdmitCrossJurisdictionBookOrder => {
                let Ok(route) = route(tx) else { continue };
                if let Some(user) = nested_text(&route, "source", "entityId").map(normalized) {
                    add(user, None, None, false);
                }
            }
            EntityTxKind::RegisterCrossJurisdictionSwap => {
                // A route that yields no lock is judged by apply itself.
                let work = route(tx).and_then(|route| registration_work(state, &route, tx.kind));
                for lane in work.unwrap_or_default() {
                    let request = requests.entry(lane.account_id.clone()).or_default();
                    request.account_id = lane.account_id;
                    let locks = lane.txs.into_iter().filter_map(|tx| match tx {
                        AccountTx::CrossPullLock { data } => Some(data),
                        _ => None,
                    });
                    request.pull_locks.extend(locks);
                }
            }
            EntityTxKind::CrossPullClose => {
                let account = text(data, "counterpartyEntityId").map(normalized);
                if let (Some(account), Some(pull_id)) = (account, text(data, "pullId")) {
                    add(account, Some(pull_id.into()), None, false);
                }
            }
            EntityTxKind::CrossJurisdictionBookOrderRemoved => {
                let account = text(data, "sourceAccountId").map(normalized);
                if let (Some(account), Some(order_id)) = (account, text(data, "orderId")) {
                    add(account, None, Some(order_id.into()), true);
                }
            }
            EntityTxKind::RequestCrossJurisdictionClear
            | EntityTxKind::MaterializeCrossJurisdictionClear
            | EntityTxKind::CrossJurisdictionFillNotice => {
                let Some((order_id, route)) = semantic_order_id(tx).and_then(|order_id| {
                    let routes = state.cross_jurisdiction_swaps.as_ref()?;
                    Some((order_id, routes.get(order_id)?))
                }) else {
                    continue;
                };
                let local = normalized(&state.entity_id);
                let source_user = nested_text(route, "source", "entityId").map(normalized);
                let source_hub =
                    nested_text(route, "source", "counterpartyEntityId").map(normalized);
                let account = if source_hub.as_deref() == Some(local.as_str()) {
                    source_user
                } else {
                    source_hub.filter(|_| source_user.as_deref() == Some(local.as_str()))
                };
                let Some(account) = account else { continue };
                let pull_id = field(route, "sourcePull")
                    .and_then(|pull| text(pull, "pullId"))
                    .map(str::to_string);
                add(account, pull_id, Some(order_id.into()), true);
            }
            EntityTxKind::CrossJurisdictionSalvage => {
                let Some(route) = text(data, "routeId")
                    .and_then(|route_id| state.cross_jurisdiction_swaps.as_ref()?.get(route_id))
                else {
                    continue;
                };
                let local = normalized(&state.entity_id);
                if nested_text(route, "target", "counterpartyEntityId")
                    .is_some_and(|value| normalized(value) == local)
                    && let Some(target_hub) =
                        nested_text(route, "target", "entityId").map(normalized)
                {
                    add(target_hub, None, None, true);
                }
            }
            EntityTxKind::OrderbookSweepCrossJurisdiction => {
                let local = normalized(&state.entity_id);
                let routes = state
                    .cross_jurisdiction_swaps
                    .as_ref()
                    .map(EntityCanonicalCollection::text_entries)
                    .transpose()?
                    .unwrap_or_default();
                for (order_id, route) in routes {
                    if terminal_route(&route)
                        || !route_runtime_expired(&route, state.timestamp)
                        || nested_text(&route, "source", "counterpartyEntityId")
                            .is_none_or(|value| normalized(value) != local)
                    {
                        continue;
                    }
                    let source_user = nested_text(&route, "source", "entityId")
                        .map(normalized)
                        .ok_or_else(|| invalid(tx.kind, "SOURCE_USER_MISSING"))?;
                    let pull_id = field(&route, "sourcePull")
                        .and_then(|pull| text(pull, "pullId"))
                        .map(str::to_string);
                    add(source_user, pull_id, Some(order_id), false);
                }
            }
            _ => {}
        }
    }
    Ok(requests.into_values().collect())
}

/// One lock an intent still has to place: who pays, on whose Account, in which token.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CrossJOpeningLeg {
    /// The target Hub's `(entity, signer)`; `None` is the proposing source Hub itself.
    pub target_hub: Option<(String, String)>,
    pub peer_entity_id: String,
    pub payer_entity_id: String,
    pub token_id: u32,
}

/// Capacity and free places with everything uncommitted already taken.
/// A leg without an Account has no row and so no room.
pub type CrossJOpeningRoom = std::collections::BTreeMap<CrossJOpeningLeg, (BigInt, usize)>;

fn opening_legs(
    route: &CanonicalValue,
) -> Result<[(CrossJOpeningLeg, BigInt); 2], EntityKernelError> {
    let kind = EntityTxKind::MaterializeCrossJurisdictionSwap;
    let leg = |name: &'static str| {
        field(route, name).ok_or_else(|| invalid(kind, format!("{name}:MISSING")))
    };
    let entity = |leg: &CanonicalValue, name: &'static str| {
        text(leg, name)
            .map(normalized)
            .ok_or_else(|| invalid(kind, format!("{name}:MISSING")))
    };
    let (source, target) = (leg("source")?, leg("target")?);
    let source_user = entity(source, "entityId")?;
    let target_hub = entity(target, "entityId")?;
    let hub_signer = normalized(text(route, "targetHubSignerId").unwrap_or_default());
    Ok([
        (
            CrossJOpeningLeg {
                target_hub: None,
                peer_entity_id: source_user.clone(),
                payer_entity_id: source_user,
                token_id: required_u32(source, "tokenId", kind)?,
            },
            required_bigint(source, "amount", kind)?,
        ),
        (
            CrossJOpeningLeg {
                target_hub: Some((target_hub.clone(), hub_signer)),
                peer_entity_id: entity(target, "counterpartyEntityId")?,
                payer_entity_id: target_hub,
                token_id: required_u32(target, "tokenId", kind)?,
            },
            required_bigint(target, "amount", kind)?,
        ),
    ])
}

/// An intent this source Hub may still materialize now.
fn open_intent(route: &CanonicalValue, local: &str, runtime_timestamp: u64) -> bool {
    text(route, "status") == Some("intent")
        && field(route, "sourcePull").is_none()
        && field(route, "targetPull").is_none()
        && !route_runtime_expired(route, runtime_timestamp)
        && nested_text(route, "source", "counterpartyEntityId")
            .is_some_and(|value| normalized(value) == local)
}

/// Every leg whose room decides a materialization on this wake.
pub fn proposer_opening_legs(
    state: &EntityStateSlice,
    runtime_timestamp: u64,
) -> Result<std::collections::BTreeSet<CrossJOpeningLeg>, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let mut legs = std::collections::BTreeSet::new();
    for (_, route) in state
        .cross_jurisdiction_swaps
        .iter()
        .flat_map(|routes| routes.keyed_values())
    {
        if open_intent(route, &local, runtime_timestamp) {
            legs.extend(opening_legs(route)?.map(|(leg, _)| leg));
        }
    }
    Ok(legs)
}

/// Registration refuses a leg without room, and the pair's other leg would then
/// wait alone forever. So an intent opens only while both legs have capacity and a
/// place beside everything uncommitted and every opening on its way to registration.
struct OpeningBudget<'a> {
    room: &'a CrossJOpeningRoom,
    planned: std::collections::BTreeMap<(String, String, u32), BigInt>,
    planned_places: std::collections::BTreeMap<(String, String), usize>,
}

impl OpeningBudget<'_> {
    fn key(leg: &CrossJOpeningLeg) -> (String, String, u32) {
        (
            leg.payer_entity_id.clone(),
            leg.peer_entity_id.clone(),
            leg.token_id,
        )
    }

    fn place_key(leg: &CrossJOpeningLeg) -> (String, String) {
        (leg.payer_entity_id.clone(), leg.peer_entity_id.clone())
    }

    fn reserve(&mut self, route: &CanonicalValue) -> Result<(), EntityKernelError> {
        for (leg, amount) in opening_legs(route)? {
            *self
                .planned_places
                .entry(Self::place_key(&leg))
                .or_default() += 1;
            *self.planned.entry(Self::key(&leg)).or_default() += amount;
        }
        Ok(())
    }

    fn fits(&self, route: &CanonicalValue) -> Result<bool, EntityKernelError> {
        Ok(opening_legs(route)?.iter().all(|(leg, amount)| {
            let planned = self
                .planned
                .get(&Self::key(leg))
                .cloned()
                .unwrap_or_default();
            let taken = self.planned_places.get(&Self::place_key(leg));
            self.room.get(leg).is_some_and(|(room, places)| {
                amount + planned <= *room && taken.copied().unwrap_or_default() < *places
            })
        }))
    }
}

pub fn proposer_materialization_account_view_requests(
    state: &EntityStateSlice,
) -> Result<Vec<CrossJurisdictionAccountViewRequest>, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let mut requests = Vec::new();
    for (order_id, route) in state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default()
    {
        if text(&route, "status") != Some("clear_requested")
            || nested_text(&route, "source", "counterpartyEntityId")
                .is_none_or(|value| normalized(value) != local)
        {
            continue;
        }
        let source_user = nested_text(&route, "source", "entityId")
            .map(normalized)
            .ok_or_else(|| {
                invalid(
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "SOURCE_USER_MISSING",
                )
            })?;
        let source_pull = field(&route, "sourcePull")
            .and_then(|pull| text(pull, "pullId"))
            .map(str::to_string)
            .ok_or_else(|| {
                invalid(
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "SOURCE_PULL_MISSING",
                )
            })?;
        requests.push(CrossJurisdictionAccountViewRequest {
            account_id: source_user,
            pull_ids: vec![source_pull],
            swap_offer_ids: vec![order_id],
            ..Default::default()
        });
    }
    Ok(requests)
}

#[allow(clippy::too_many_arguments)]
pub fn build_proposer_materializations(
    state: &EntityStateSlice,
    runtime_seed: &str,
    runtime_timestamp: u64,
    proposer_signer_id: &str,
    authority: &EntityFrameAuthority,
    account_views: &std::collections::BTreeMap<
        String,
        xln_rscore_batch::ResidentCrossJMaterializationView,
    >,
    opening_room: &CrossJOpeningRoom,
    pending_keys: &std::collections::BTreeSet<String>,
    commit_phase: bool,
) -> Result<Vec<CanonicalEntityTx>, EntityKernelError> {
    let proposer = authority
        .config
        .validators
        .first()
        .map(|value| normalized(value))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            invalid(
                EntityTxKind::MaterializeCrossJurisdictionSwap,
                "DEFAULT_PROPOSER_MISSING",
            )
        })?;
    if normalized(proposer_signer_id) != proposer || commit_phase {
        return Ok(Vec::new());
    }
    if trim_ecmascript(runtime_seed).is_empty() {
        return Err(invalid(
            EntityTxKind::MaterializeCrossJurisdictionSwap,
            "RUNTIME_SEED_MISSING",
        ));
    }
    let local = normalized(&state.entity_id);
    let routes = state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default();
    let mut budget = OpeningBudget {
        room: opening_room,
        planned: std::collections::BTreeMap::new(),
        planned_places: std::collections::BTreeMap::new(),
    };
    let setup_pending = |order_id: &str| pending_keys.contains(&format!("setup:{order_id}"));
    for (order_id, route) in &routes {
        let registering = match text(route, "status") {
            Some("target_prepared") => true,
            Some("intent") => setup_pending(order_id),
            _ => false,
        };
        if registering && !route_runtime_expired(route, runtime_timestamp) {
            budget.reserve(route)?;
        }
    }
    let mut additions = Vec::new();
    for (order_id, route) in &routes {
        if !open_intent(route, &local, runtime_timestamp)
            || setup_pending(order_id)
            || !budget.fits(route)?
        {
            continue;
        }
        budget.reserve(route)?;
        additions.push(projected(
            EntityTxKind::MaterializeCrossJurisdictionSwap,
            CanonicalValue::Object(vec![
                ("proposerSignerId".into(), string(&proposer)),
                (
                    "route".into(),
                    // TS uses env.state.timestamp here. The last certified
                    // Entity timestamp may predate this wake (R4 h45).
                    prepared_route(route, runtime_seed, runtime_timestamp)?,
                ),
            ]),
        )?);
    }
    let has_source_reveal_queued = |route: &CanonicalValue, source_user: &str| -> bool {
        if field(route, "sourceRegistryFillRatio").is_some()
            || field(route, "pendingSourceRegistryReveal").is_some()
        {
            return true;
        }
        let Some(pull) = field(route, "sourcePull") else {
            return false;
        };
        let Some(j_state) = state.j_batch_state.as_ref() else {
            return false;
        };
        let (Some(full_hash), Some(partial_root)) = (
            text(pull, "fullHash").and_then(|h| {
                word(
                    h,
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "FULL_HASH",
                )
                .ok()
            }),
            text(pull, "partialRoot").and_then(|h| {
                word(
                    h,
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "PARTIAL_ROOT",
                )
                .ok()
            }),
        ) else {
            return false;
        };
        let Ok(peer) = word(
            source_user,
            EntityTxKind::MaterializeCrossJurisdictionClear,
            "PEER",
        ) else {
            return false;
        };
        std::iter::once(&j_state.batch)
            .chain(j_state.sent_batch.as_ref().map(|sent| &sent.batch))
            .chain(j_state.recovery_batches.iter())
            .any(|batch| {
                batch.hash_ladder_registrations.iter().any(|reg| {
                    !reg.target_role
                        && reg.counterparty_entity == peer
                        && reg.full_hash == full_hash
                        && reg.partial_root == partial_root
                })
            })
    };
    for (order_id, route) in &routes {
        if text(route, "status") != Some("clear_requested")
            || field(route, "sourcePull").is_none()
            || field(route, "targetPull").is_none()
            || pending_keys.contains(&format!("clear:{order_id}"))
            || nested_text(route, "source", "counterpartyEntityId")
                .is_none_or(|value| normalized(value) != local)
        {
            continue;
        }
        let (ratio, _, _) =
            committed_fill_amounts(route, EntityTxKind::MaterializeCrossJurisdictionClear)?;
        if ratio == 0 {
            continue;
        }
        let source_user = nested_text(route, "source", "entityId")
            .map(normalized)
            .ok_or_else(|| {
                invalid(
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "SOURCE_USER_MISSING",
                )
            })?;
        let source_pull_id = field(route, "sourcePull")
            .and_then(|pull| text(pull, "pullId"))
            .ok_or_else(|| {
                invalid(
                    EntityTxKind::MaterializeCrossJurisdictionClear,
                    "SOURCE_PULL_MISSING",
                )
            })?;
        let Some(view) = account_views.get(&source_user) else {
            continue;
        };
        // The Account offer is removed by the pull close itself. Waiting for
        // its absence prevents the proposer reveal and deadlocks a filled route.
        if !view.pull_ids.contains(source_pull_id)
            || view.pending_cross_pull_close_ids.contains(source_pull_id)
        {
            continue;
        }
        if view.active {
            if source_claim_due(route, runtime_timestamp) {
                continue;
            }
        } else if view.disputed_with_active {
            let deadline = field(route, "sourcePull")
                .and_then(|pull| unsigned(pull, "deadline"))
                .unwrap_or(0);
            if runtime_timestamp / 1_000 > deadline || has_source_reveal_queued(route, &source_user)
            {
                continue;
            }
        } else {
            continue;
        }
        let route_hash = text(route, "routeHash").ok_or_else(|| {
            invalid(
                EntityTxKind::MaterializeCrossJurisdictionClear,
                "ROUTE_HASH_MISSING",
            )
        })?;
        let ratio = u16::try_from(ratio).map_err(|_| {
            invalid(
                EntityTxKind::MaterializeCrossJurisdictionClear,
                "FILL_RATIO_U16",
            )
        })?;
        let binary = reveal_binary(&hash_ladder_proof(runtime_seed, route_hash), ratio);
        additions.push(projected(
            EntityTxKind::MaterializeCrossJurisdictionClear,
            CanonicalValue::Object(vec![
                ("proposerSignerId".into(), string(&proposer)),
                ("orderId".into(), string(order_id)),
                ("binary".into(), string(&binary)),
                (
                    "proof".into(),
                    build_close_proof(
                        route,
                        &binary,
                        EntityTxKind::MaterializeCrossJurisdictionClear,
                    )?,
                ),
            ]),
        )?);
    }
    Ok(additions)
}

pub(crate) fn validate_cross_jurisdiction_dispute_route(
    state: &EntityStateSlice,
    counterparty_entity_id: &str,
    route_id: &str,
) -> Result<(), EntityKernelError> {
    let kind = EntityTxKind::DisputeStart;
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(route_id))
        .filter(|route| text(route, "orderId") == Some(route_id))
        .ok_or_else(|| {
            invalid(
                kind,
                format!("DISPUTE_START_CROSS_J_ROUTE_MISSING:{route_id}"),
            )
        })?;
    let local = normalized(&state.entity_id);
    let counterparty = normalized(counterparty_entity_id);
    let pair_matches = |leg: &str| {
        let left = nested_text(route, leg, "entityId").map(normalized);
        let right = nested_text(route, leg, "counterpartyEntityId").map(normalized);
        matches!((left, right), (Some(left), Some(right)) if
            (left == local && right == counterparty)
                || (right == local && left == counterparty))
    };
    if pair_matches("source") == pair_matches("target") {
        return Err(invalid(
            kind,
            format!("DISPUTE_START_CROSS_J_ROUTE_ROLE_MISMATCH:{route_id}"),
        ));
    }
    if terminal_route(route) {
        return Err(invalid(
            kind,
            format!(
                "DISPUTE_START_CROSS_J_ROUTE_INACTIVE:{route_id}:{}",
                text(route, "status").unwrap_or_default()
            ),
        ));
    }
    if field(route, "sourcePull").is_none() || field(route, "targetPull").is_none() {
        return Err(invalid(
            kind,
            format!("DISPUTE_START_CROSS_J_PULLS_MISSING:{route_id}"),
        ));
    }
    Ok(())
}

pub(crate) fn target_recovery_route_ids(
    state: &EntityStateSlice,
    counterparty_entity_id: &str,
    dispute: &xln_rscore_batch::ResidentAccountDisputeView,
) -> Result<Vec<String>, EntityKernelError> {
    let self_id = normalized(&state.entity_id);
    let counterparty = normalized(counterparty_entity_id);
    let frozen = dispute
        .pull_ids
        .iter()
        .collect::<std::collections::BTreeSet<_>>();
    let mut routes = Vec::new();
    for (route_id, route) in state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default()
    {
        let target_pull_id = field(&route, "targetPull").and_then(|pull| text(pull, "pullId"));
        if !terminal_route(&route)
            && nested_text(&route, "target", "counterpartyEntityId")
                .is_some_and(|value| normalized(value) == self_id)
            && nested_text(&route, "target", "entityId")
                .is_some_and(|value| normalized(value) == counterparty)
            && target_pull_id.is_some_and(|pull_id| frozen.contains(&pull_id.to_string()))
        {
            routes.push(route_id);
        }
    }
    routes.sort();
    Ok(routes)
}

pub(crate) fn target_recovery_value(
    state: &EntityStateSlice,
    counterparty_entity_id: &str,
    dispute: &xln_rscore_batch::ResidentAccountDisputeView,
    current: Option<&CanonicalValue>,
) -> Result<Option<CanonicalValue>, EntityKernelError> {
    let route_ids = target_recovery_route_ids(state, counterparty_entity_id, dispute)?;
    if route_ids.is_empty() {
        return Ok(None);
    }
    let route_set = route_ids.iter().collect::<std::collections::BTreeSet<_>>();
    let required = dispute
        .pull_ids
        .iter()
        .filter(|pull_id| {
            state
                .cross_jurisdiction_swaps
                .as_ref()
                .is_some_and(|routes| {
                    route_set.iter().any(|route_id| {
                        routes
                            .get(route_id)
                            .and_then(|route| field(route, "targetPull"))
                            .and_then(|pull| text(pull, "pullId"))
                            == Some(pull_id.as_str())
                    })
                })
        })
        .cloned()
        .collect::<Vec<_>>();
    let required_set = required.iter().collect::<std::collections::BTreeSet<_>>();
    let retained_results = current
        .and_then(|recovery| field(recovery, "resultsByPullId"))
        .and_then(object)
        .map(|fields| {
            fields
                .iter()
                .filter(|(pull_id, _)| required_set.contains(pull_id))
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(Some(CanonicalValue::Object(vec![
        (
            "requiredPullIds".into(),
            CanonicalValue::Array(required.into_iter().map(string).collect()),
        ),
        (
            "resultsByPullId".into(),
            CanonicalValue::Object(retained_results),
        ),
    ])))
}

pub(crate) fn queue_sibling_dispute_fanout(
    state: &mut EntityStateSlice,
    counterparty_entity_id: &str,
    observed_at: u64,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Vec<LocalEntityOutput>, EntityKernelError> {
    let kind = EntityTxKind::CrossJurisdictionForceSiblingDispute;
    let local = normalized(&state.entity_id);
    let counterparty = normalized(counterparty_entity_id);
    let routes = state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default();
    let mut batches = std::collections::BTreeMap::<(String, String), Vec<CanonicalEntityTx>>::new();
    for (route_id, mut route) in routes {
        if terminal_route(&route) {
            continue;
        }
        let source_user = nested_text(&route, "source", "entityId")
            .map(normalized)
            .ok_or_else(|| invalid(kind, "SOURCE_USER_MISSING"))?;
        let source_hub = nested_text(&route, "source", "counterpartyEntityId")
            .map(normalized)
            .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?;
        let target_hub = nested_text(&route, "target", "entityId")
            .map(normalized)
            .ok_or_else(|| invalid(kind, "TARGET_HUB_MISSING"))?;
        let target_user = nested_text(&route, "target", "counterpartyEntityId")
            .map(normalized)
            .ok_or_else(|| invalid(kind, "TARGET_USER_MISSING"))?;
        let touches = ((local == source_user && counterparty == source_hub)
            || (local == source_hub && counterparty == source_user))
            || ((local == target_user && counterparty == target_hub)
                || (local == target_hub && counterparty == target_user));
        if !touches {
            continue;
        }
        if field(&route, "sourcePull").is_none() || field(&route, "targetPull").is_none() {
            if text(&route, "status") == Some("intent")
                && field(&route, "sourcePull").is_none()
                && field(&route, "targetPull").is_none()
            {
                set(&mut route, "status", string("cancelled"))?;
                set(
                    &mut route,
                    "updatedAt",
                    number(state.timestamp, kind, "TIMESTAMP")?,
                )?;
                collection(&mut state.cross_jurisdiction_swaps).insert(route_id, route)?;
                continue;
            }
            return Err(invalid(
                kind,
                format!("SIBLING_DISPUTE_PULLS_MISSING:{route_id}"),
            ));
        }
        let (target, signer_field) = if local == source_user {
            (target_user, "targetSignerId")
        } else if local == target_user {
            (source_user, "sourceSignerId")
        } else if local == source_hub {
            (target_hub, "targetHubSignerId")
        } else if local == target_hub {
            (source_hub, "sourceHubSignerId")
        } else {
            return Err(invalid(
                kind,
                format!("SIBLING_DISPUTE_ROLE:{route_id}:{local}"),
            ));
        };
        let target_signer = text(&route, signer_field)
            .map(normalized)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                invalid(
                    kind,
                    format!("SIBLING_DISPUTE_SIGNER_MISSING:{route_id}:{signer_field}"),
                )
            })?;
        batches
            .entry((target, target_signer))
            .or_default()
            .push(projected(
                kind,
                CanonicalValue::Object(vec![
                    ("routeId".into(), string(route_id)),
                    (
                        "observedCounterpartyEntityId".into(),
                        string(counterparty.clone()),
                    ),
                    (
                        "observedAt".into(),
                        number(observed_at, kind, "OBSERVED_AT")?,
                    ),
                ]),
            )?);
    }
    if !batches.is_empty() {
        events.push(EntityFrameEvent::Status {
            message: format!(
                "⚔️ Cross-j dispute observed vs {}: fanning out to {} sibling lane(s)",
                &counterparty[counterparty.len().saturating_sub(4)..],
                batches.len()
            ),
        });
    }
    Ok(batches
        .into_iter()
        .map(|((entity_id, signer_id), txs)| routed(&entity_id, Some(signer_id), txs))
        .collect())
}

fn registry_record(
    route: &CanonicalValue,
    event: &HashLadderRevealRegisteredEvent,
    target_role: bool,
    order_id: &str,
) -> Result<CanonicalValue, EntityKernelError> {
    if event.revealed_at == 0 {
        return Err(cross_j_event_invalid(format!(
            "CROSS_J_REGISTRY_REVEALED_AT_INVALID:{order_id}:{}",
            event.revealed_at
        )));
    }
    let field_name = if target_role {
        "targetRegistryRecord"
    } else {
        "sourceRegistryRecord"
    };
    if let Some(existing) = field(route, field_name) {
        let old_ratio = unsigned(existing, "fillRatio").ok_or_else(|| {
            cross_j_event_invalid(format!("CROSS_J_REGISTRY_RECORD_INVALID:{order_id}"))
        })?;
        let old_time = unsigned(existing, "revealedAt").ok_or_else(|| {
            cross_j_event_invalid(format!("CROSS_J_REGISTRY_RECORD_INVALID:{order_id}"))
        })?;
        let next_ratio = u64::from(event.fill_ratio);
        if old_ratio == next_ratio {
            if old_time != event.revealed_at {
                return Err(cross_j_event_invalid(format!(
                    "CROSS_J_REGISTRY_RETRY_TIME_CONFLICT:{order_id}"
                )));
            }
            if event.revealed_at < old_time {
                return Err(cross_j_event_invalid(format!(
                    "CROSS_J_REGISTRY_RECORD_TIME_REGRESSION:{order_id}"
                )));
            }
        } else {
            return Err(cross_j_event_invalid(format!(
                "CROSS_J_REGISTRY_RECORD_CONFLICT:{order_id}:{old_ratio}:{next_ratio}"
            )));
        }
    }
    Ok(CanonicalValue::Object(vec![
        (
            "fillRatio".into(),
            canonical_event_number(u64::from(event.fill_ratio), "CROSS_J_REGISTRY_FILL_RATIO")?,
        ),
        (
            "revealedAt".into(),
            canonical_event_number(event.revealed_at, "CROSS_J_REGISTRY_REVEALED_AT")?,
        ),
    ]))
}

/// Apply the Entity-owned part of one authenticated registry event. The one
/// Patricia collection remains the only route authority; the scan is required
/// because the on-chain event intentionally identifies a ladder, not an order.
pub(crate) fn apply_hash_ladder_reveal_registered(
    state: &mut EntityStateSlice,
    event: &HashLadderRevealRegisteredEvent,
) -> Result<HashLadderRevealApplyResult, EntityKernelError> {
    let self_id = normalized(&state.entity_id);
    let writer = normalized(&event.entity);
    let counterparty = normalized(&event.counterparty_entity);
    let writer_is_self = writer == self_id;
    let Some(routes) = state.cross_jurisdiction_swaps.as_ref() else {
        return Ok(HashLadderRevealApplyResult::default());
    };

    let binary = (event.fill_ratio > 0 && !event.target_role).then(|| hash_ladder_binary(event));
    let mut updates = Vec::<(String, CanonicalValue)>::new();
    let mut recovery_pull_ids = Vec::new();
    let mut port_batches =
        std::collections::BTreeMap::<(String, String), Vec<CanonicalEntityTx>>::new();

    for (order_id, found) in routes.text_entries()? {
        let role_pull_name = if event.target_role {
            "targetPull"
        } else {
            "sourcePull"
        };
        if writer_is_self
            && let Some(pull) = field(&found, role_pull_name)
            && pull_ladder_hash(pull)? == event.ladder_hash
            && let Some(pull_id) = text(pull, "pullId")
        {
            recovery_pull_ids.push(pull_id.to_string());
        }

        // Bilateral close can precede registry finality. Project the slot even
        // on terminal routes to release Runtime's retained signed reveal, but
        // never generate new financial work or ports from a terminal route.
        if !terminal_route(&found)
            && let Some(binary) = binary.as_ref()
            && nested_text(&found, "source", "entityId")
                .is_some_and(|value| normalized(value) == self_id)
            && nested_text(&found, "source", "counterpartyEntityId")
                .is_some_and(|value| normalized(value) == writer)
            && counterparty == self_id
            && field(&found, "sourcePull").is_some()
            && field(&found, "targetPull").is_some()
            && pull_ladder_hash(field(&found, "sourcePull").expect("checked source pull"))?
                == event.ladder_hash
        {
            let target_pull = field(&found, "targetPull").expect("checked target pull");
            let full_hash = text(target_pull, "fullHash")
                .ok_or_else(|| cross_j_event_invalid("CROSS_J_TARGET_PULL_FULL_HASH_MISSING"))?;
            let partial_root = text(target_pull, "partialRoot")
                .ok_or_else(|| cross_j_event_invalid("CROSS_J_TARGET_PULL_PARTIAL_ROOT_MISSING"))?;
            let verified =
                xln_rscore_engine::verify_hash_ladder_binary(full_hash, partial_root, binary)
                    .map_err(cross_j_event_invalid)?;
            if verified != u64::from(event.fill_ratio) {
                return Err(cross_j_event_invalid(format!(
                    "CROSS_J_REVEAL_PORT_RATIO_MISMATCH:{order_id}:event={}:verified={verified}",
                    event.fill_ratio
                )));
            }
            let target = nested_text(&found, "target", "counterpartyEntityId")
                .map(normalized)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    cross_j_event_invalid(format!("CROSS_J_REVEAL_PORT_LANE_MISSING:{order_id}"))
                })?;
            let data = CanonicalValue::Object(vec![
                ("routeId".into(), string(order_id.clone())),
                ("binary".into(), string(binary.clone())),
                (
                    "fillRatio".into(),
                    canonical_event_number(u64::from(event.fill_ratio), "CROSS_J_PORT_FILL_RATIO")?,
                ),
                (
                    "sourceEntityId".into(),
                    string(
                        nested_text(&found, "source", "entityId").ok_or_else(|| {
                            cross_j_event_invalid("CROSS_J_SOURCE_ENTITY_MISSING")
                        })?,
                    ),
                ),
                (
                    "sourceCounterpartyEntityId".into(),
                    string(
                        nested_text(&found, "source", "counterpartyEntityId").ok_or_else(|| {
                            cross_j_event_invalid("CROSS_J_SOURCE_COUNTERPARTY_MISSING")
                        })?,
                    ),
                ),
                (
                    "observedAt".into(),
                    canonical_event_number(
                        event.metadata.block_number.unwrap_or_default(),
                        "CROSS_J_PORT_OBSERVED_AT",
                    )?,
                ),
            ]);
            let target_signer = route_signer(&found, &target).ok_or_else(|| {
                cross_j_event_invalid(format!("CROSS_J_REVEAL_PORT_SIGNER_MISSING:{order_id}"))
            })?;
            port_batches
                .entry((target, target_signer))
                .or_default()
                .push(projected(EntityTxKind::CrossJurisdictionSalvage, data)?);
        }

        let Some(role_pull) = field(&found, role_pull_name) else {
            continue;
        };
        let role_leg_name = if event.target_role {
            "target"
        } else {
            "source"
        };
        let role_leg = field(&found, role_leg_name).ok_or_else(|| {
            cross_j_event_invalid(format!("CROSS_J_ROUTE_LEG_MISSING:{order_id}"))
        })?;
        if pull_ladder_hash(role_pull)? != event.ladder_hash
            || text(role_leg, "counterpartyEntityId")
                .is_none_or(|value| normalized(value) != writer)
            || text(role_leg, "entityId").is_none_or(|value| normalized(value) != counterparty)
        {
            continue;
        }

        let mut route = found;
        if writer_is_self {
            let latch = if event.target_role {
                "targetRegistryFillRatio"
            } else {
                "sourceRegistryFillRatio"
            };
            if !event.target_role
                && let Some(prior) = unsigned(&route, latch)
                && prior != u64::from(event.fill_ratio)
            {
                return Err(cross_j_event_invalid(format!(
                    "CROSS_J_SOURCE_REGISTRY_CONFLICT:{order_id}:{prior}:{}",
                    event.fill_ratio
                )));
            }
            set(
                &mut route,
                latch,
                canonical_event_number(u64::from(event.fill_ratio), "CROSS_J_REGISTRY_LATCH")?,
            )?;
        }
        let record_name = if event.target_role {
            "targetRegistryRecord"
        } else {
            "sourceRegistryRecord"
        };
        let record = registry_record(&route, event, event.target_role, &order_id)?;
        set(&mut route, record_name, record)?;
        updates.push((order_id, route));
    }

    let routes = collection(&mut state.cross_jurisdiction_swaps);
    for (order_id, route) in updates {
        routes.insert(order_id, route)?;
    }
    let outputs = port_batches
        .into_iter()
        .map(|((entity_id, signer_id), txs)| routed(&entity_id, Some(signer_id), txs))
        .collect::<Vec<_>>();
    recovery_pull_ids.sort();
    recovery_pull_ids.dedup();
    Ok(HashLadderRevealApplyResult {
        port_lane_count: outputs.len(),
        outputs,
        matching_recovery_pull_ids: recovery_pull_ids,
    })
}

fn runtime_invalid(detail: impl Into<String>) -> EntityKernelError {
    invalid(EntityTxKind::RuntimeOutput, detail)
}

fn route_book_owner(route: &CanonicalValue) -> String {
    [
        text(route, "bookOwnerEntityId"),
        nested_text(route, "source", "counterpartyEntityId"),
        text(route, "hubEntityId"),
    ]
    .into_iter()
    .flatten()
    .map(normalized)
    .find(|value| !value.is_empty())
    .unwrap_or_default()
}

fn route_participants(route: &CanonicalValue) -> [String; 6] {
    [
        nested_text(route, "source", "entityId"),
        nested_text(route, "source", "counterpartyEntityId"),
        nested_text(route, "target", "entityId"),
        nested_text(route, "target", "counterpartyEntityId"),
        text(route, "bookOwnerEntityId"),
        text(route, "hubEntityId"),
    ]
    .map(|value| value.map(normalized).unwrap_or_default())
}

fn route_signer(route: &CanonicalValue, entity_id: &str) -> Option<String> {
    let entity_id = normalized(entity_id);
    let roles = [
        (nested_text(route, "source", "entityId"), "sourceSignerId"),
        (
            nested_text(route, "source", "counterpartyEntityId"),
            "sourceHubSignerId",
        ),
        (
            nested_text(route, "target", "entityId"),
            "targetHubSignerId",
        ),
        (
            nested_text(route, "target", "counterpartyEntityId"),
            "targetSignerId",
        ),
    ];
    for (participant, signer) in roles {
        if participant.is_some_and(|participant| normalized(participant) == entity_id) {
            return text(route, signer)
                .map(normalized)
                .filter(|value| !value.is_empty());
        }
    }
    let book_owner = route_book_owner(route);
    if book_owner != entity_id {
        return None;
    }
    if nested_text(route, "source", "counterpartyEntityId")
        .is_some_and(|value| normalized(value) == book_owner)
    {
        return text(route, "sourceHubSignerId")
            .map(normalized)
            .filter(|value| !value.is_empty());
    }
    if nested_text(route, "target", "entityId").is_some_and(|value| normalized(value) == book_owner)
    {
        return text(route, "targetHubSignerId")
            .map(normalized)
            .filter(|value| !value.is_empty());
    }
    None
}

fn authority_jurisdiction_ref(
    authority: &EntityFrameAuthority,
    kind: EntityTxKind,
) -> Result<String, EntityKernelError> {
    let jurisdiction = authority
        .config
        .jurisdiction
        .as_ref()
        .ok_or_else(|| invalid(kind, "LOCAL_JURISDICTION_UNKNOWN"))?;
    let chain_id = unsigned(jurisdiction, "chainId")
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid(kind, "LOCAL_JURISDICTION_CHAIN_ID"))?;
    let depository = text(jurisdiction, "depositoryAddress")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "LOCAL_JURISDICTION_DEPOSITORY"))?;
    parse_stack(&format!("stack:{chain_id}:{depository}"), kind)?;
    Ok(format!("stack:{chain_id}:{depository}"))
}

/// Why a route is not bound to the exact committed authority of the Entity
/// applying it. Route signer hints are not authority: they are accepted only
/// when the committed validator set proves them, and the local stack identity
/// comes from the committed jurisdiction config rather than Runtime routing data.
fn local_binding_error(
    state: &EntityStateSlice,
    route: &CanonicalValue,
    authority: &EntityFrameAuthority,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let on_leg = |leg: &&str| {
        ["entityId", "counterpartyEntityId"]
            .into_iter()
            .filter_map(|side| nested_text(route, leg, side))
            .any(|participant| normalized(participant) == local)
    };
    let Some(leg) = ["source", "target"].into_iter().find(on_leg) else {
        return Ok(None);
    };
    let stack = nested_text(route, leg, "jurisdiction").unwrap_or_default();
    if normalized(stack) != authority_jurisdiction_ref(authority, kind)? {
        let jurisdiction = authority.config.jurisdiction.as_ref();
        let name = jurisdiction.and_then(|value| text(value, "name"));
        return Ok(Some(format!(
            "route jurisdiction {} does not match local jurisdiction {}",
            trim_ecmascript(stack),
            name.unwrap_or_default()
        )));
    }
    let committed = |signer: &String| {
        let mut validators = authority.config.validators.iter();
        validators.any(|validator| &normalized(validator) == signer)
    };
    Ok(route_signer(route, &local)
        .filter(|signer| !committed(signer))
        .map(|signer| format!("route signer {signer} is not a validator for local entity")))
}

fn validate_materialize_proposer(
    tx: &CanonicalEntityTx,
    admitted_signer_id: Option<&str>,
    authority: &EntityFrameAuthority,
) -> Result<(), EntityKernelError> {
    if !matches!(
        tx.kind,
        EntityTxKind::MaterializeCrossJurisdictionSwap
            | EntityTxKind::MaterializeCrossJurisdictionClear
    ) {
        return Ok(());
    }
    let expected = authority
        .config
        .validators
        .first()
        .map(|value| normalized(value))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "MATERIALIZE_PROPOSER_MISSING"))?;
    let claimed = tx
        .frame_data()
        .and_then(|data| text(data, "proposerSignerId"))
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "MATERIALIZE_PROPOSER_CLAIM_MISSING"))?;
    let admitted = admitted_signer_id
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "MATERIALIZE_ADMITTED_SIGNER_MISSING"))?;
    if claimed != expected || admitted != claimed {
        // TS CROSS_J_CLEAR_MATERIALIZE_PROPOSER_INVALID: rejected, never a halt.
        return Err(rejected(
            tx.kind,
            format!("MATERIALIZE_PROPOSER_INVALID:{admitted}:{claimed}:{expected}"),
        ));
    }
    Ok(())
}

fn apply_materialize_clear(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let order_id = text(data, "orderId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "ORDER_ID_MISSING"))?
        .to_string();
    let binary = text(data, "binary").ok_or_else(|| invalid(tx.kind, "BINARY_MISSING"))?;
    let proof = field(data, "proof").ok_or_else(|| invalid(tx.kind, "PROOF_MISSING"))?;
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(&order_id))
        .cloned()
        .ok_or_else(|| rejected(tx.kind, format!("ROUTE_MISSING:{order_id}")))?;
    if text(&route, "status") != Some("clear_requested") {
        return Err(invalid(tx.kind, format!("CLEAR_INTENT_MISSING:{order_id}")));
    }
    let local = normalized(&state.entity_id);
    let source_user = nested_text(&route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "SOURCE_USER_MISSING"))?;
    let source_hub = nested_text(&route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "SOURCE_HUB_MISSING"))?;
    if local != source_hub {
        return Err(invalid(
            tx.kind,
            format!("SOURCE_HUB_MISMATCH:{order_id}:{local}"),
        ));
    }
    let source_pull =
        field(&route, "sourcePull").ok_or_else(|| invalid(tx.kind, "SOURCE_PULL_MISSING"))?;
    if field(&route, "targetPull").is_none() {
        return Err(invalid(tx.kind, "TARGET_PULL_MISSING"));
    }
    let source_pull_id = text(source_pull, "pullId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "SOURCE_PULL_ID_MISSING"))?
        .to_string();
    let (ratio, _, _) = committed_fill_amounts(&route, tx.kind)?;
    if ratio == 0 {
        return Err(invalid(tx.kind, format!("FILL_MISSING:{order_id}")));
    }
    let verified = xln_rscore_engine::verify_hash_ladder_binary(
        text(source_pull, "fullHash").unwrap_or(""),
        text(source_pull, "partialRoot").unwrap_or(""),
        binary,
    )
    .map_err(|detail| invalid(tx.kind, detail))?;
    if verified != ratio {
        return Err(invalid(
            tx.kind,
            format!("BINARY_RATIO_MISMATCH:{order_id}:{verified}:{ratio}"),
        ));
    }
    let expected_proof = build_close_proof(&route, binary, tx.kind)?;
    if !close_proofs_match(&expected_proof, proof) {
        return Err(invalid(tx.kind, format!("PROOF_MISMATCH:{order_id}")));
    }
    let view = account_views
        .get(&source_user)
        .ok_or_else(|| invalid(tx.kind, format!("ACCOUNT_VIEW_MISSING:{source_user}")))?;
    if !view.pulls.contains_key(&source_pull_id) {
        return Err(invalid(
            tx.kind,
            format!("SOURCE_PULL_ACCOUNT_MISSING:{order_id}"),
        ));
    }
    if view.pending_cross_pull_close_ids.contains(&source_pull_id) {
        return Err(invalid(
            tx.kind,
            format!("SOURCE_CLOSE_ALREADY_QUEUED:{order_id}"),
        ));
    }
    if !view.active {
        let deadline = unsigned(source_pull, "deadline").unwrap_or(0);
        if view
            .dispute
            .as_ref()
            .is_some_and(|dispute| dispute.status == "disputed" && dispute.active_dispute.is_some())
            && field(&route, "sourceRegistryFillRatio").is_none()
            && field(&route, "pendingSourceRegistryReveal").is_none()
            && state.timestamp / 1_000 <= deadline
        {
            let witness = salvage_witness(binary, ratio, tx.kind)?;
            let queued = queue_source_reveal(state, &order_id, &source_user, witness, tx.kind)?;
            let mut outputs = Vec::new();
            if queued == RevealQueueResult::Queued {
                crate::j_events::queue_j_broadcast(state, &mut outputs)?;
            }
            let queued_label = match queued {
                RevealQueueResult::Queued => "queued",
                RevealQueueResult::AlreadyQueued => "already-queued",
                RevealQueueResult::Deferred => "deferred-batch-pending",
                RevealQueueResult::WindowExpired => "source-window-expired",
            };
            let tail = &source_user[source_user.len().saturating_sub(4)..];
            return Ok(CrossJurisdictionApplyResult {
                outputs,
                events: vec![EntityFrameEvent::Status {
                    message: format!(
                        "🌉 Cross-j clear {order_id} queued on-chain source reveal ({queued_label}) for disputed Account {tail}"
                    ),
                }],
                ..CrossJurisdictionApplyResult::default()
            });
        }
        // Never disclose the hash-ladder binary through cross_pull_close while
        // the source Account is frozen/disputed; the on-chain dispute owns it.
        let tail = &source_user[source_user.len().saturating_sub(4)..];
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!(
                    "🌉 Cross-j clear {order_id} deferred: source Account {tail} is not active"
                ),
            }],
            ..CrossJurisdictionApplyResult::default()
        });
    }
    set(&mut route, "sourceCloseProof", expected_proof.clone())?;
    set(&mut route, "status", string("clearing"))?;
    set(
        &mut route,
        "updatedAt",
        number(state.timestamp, tx.kind, "TIMESTAMP")?,
    )?;
    let target = queue_target_close(
        &route,
        binary,
        &expected_proof,
        format!("Cross-j {order_id} paired target close {ratio}/65535"),
        tx.kind,
    )?;
    let account_txs = vec![AccountTx::CrossPullClose {
        data: source_close_data(&route, &source_pull_id, binary, expected_proof, tx.kind)?,
    }];
    collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), route)?;
    Ok(CrossJurisdictionApplyResult {
        outputs: vec![target, LocalEntityOutput::non_mutating_wake(local)],
        proposal_work: vec![AccountProposalWork {
            account_id: source_user,
            txs: account_txs,
        }],
        events: vec![EntityFrameEvent::Status {
            message: format!(
                "🌉 Cross-j clear {order_id} queued atomic Hub source+target close ratio={ratio}/65535"
            ),
        }],
        ..CrossJurisdictionApplyResult::default()
    })
}

fn semantic_order_id(tx: &CanonicalEntityTx) -> Option<&str> {
    let data = tx.frame_data()?;
    match tx.kind {
        EntityTxKind::CrossPullClose => {
            field(data, "proof").and_then(|proof| text(proof, "orderId"))
        }
        EntityTxKind::CrossJurisdictionFillNotice
        | EntityTxKind::RemoveCrossJurisdictionBookOrder
        | EntityTxKind::CrossJurisdictionBookOrderRemoved
        | EntityTxKind::RequestCrossJurisdictionClear
        | EntityTxKind::MaterializeCrossJurisdictionClear => text(data, "orderId"),
        EntityTxKind::CrossJurisdictionSalvage
        | EntityTxKind::CrossJurisdictionForceSiblingDispute => text(data, "routeId"),
        EntityTxKind::ResolveHtlcLock | EntityTxKind::DisputeStart => {
            text(data, "crossJurisdictionRouteId")
        }
        _ => field(data, "route").and_then(|route| text(route, "orderId")),
    }
}

fn semantic_route<'a>(
    state: &'a EntityStateSlice,
    tx: &'a CanonicalEntityTx,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    let order_id = semantic_order_id(tx)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            rejected(
                EntityTxKind::RuntimeOutput,
                "RUNTIME_OUTPUT_ROUTE_MISSING:missing",
            )
        })?;
    let supplied = tx.frame_data().and_then(|data| field(data, "route"));
    let stored = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(order_id));
    let route = stored.or(supplied).ok_or_else(|| {
        rejected(
            EntityTxKind::RuntimeOutput,
            format!("RUNTIME_OUTPUT_ROUTE_MISSING:{order_id}"),
        )
    })?;
    if text(route, "orderId") != Some(order_id) {
        return Err(runtime_invalid(format!(
            "RUNTIME_OUTPUT_ROUTE_MISSING:{order_id}"
        )));
    }
    if let (Some(stored), Some(supplied)) = (stored, supplied) {
        let stored_hash = text(stored, "routeHash")
            .map(normalized)
            .unwrap_or_default();
        let supplied_hash = text(supplied, "routeHash")
            .map(normalized)
            .unwrap_or_default();
        if stored_hash.is_empty() || supplied_hash.is_empty() || stored_hash != supplied_hash {
            return Err(runtime_invalid(format!(
                "RUNTIME_OUTPUT_ROUTE_HASH_MISMATCH:{order_id}:{supplied_hash}:{stored_hash}"
            )));
        }
    }
    Ok(route)
}

fn assert_source(
    kind: EntityTxKind,
    source: &str,
    expected: impl IntoIterator<Item = String>,
) -> Result<(), EntityKernelError> {
    let expected = expected
        .into_iter()
        .map(|value| normalized(&value))
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    if expected.iter().any(|value| value == source) {
        return Ok(());
    }
    Err(runtime_invalid(format!(
        "RUNTIME_OUTPUT_SEMANTIC_SOURCE_MISMATCH:{}:{source}:{}",
        kind.as_str(),
        expected.join(",")
    )))
}

fn assert_target(
    kind: EntityTxKind,
    target: &str,
    expected: &str,
) -> Result<(), EntityKernelError> {
    let expected = normalized(expected);
    if !expected.is_empty() && target == expected {
        return Ok(());
    }
    Err(runtime_invalid(format!(
        "RUNTIME_OUTPUT_SEMANTIC_TARGET_MISMATCH:{}:{target}:{expected}",
        kind.as_str()
    )))
}

fn required_text(
    value: &CanonicalValue,
    name: &'static str,
    tx: &CanonicalEntityTx,
) -> Result<String, EntityKernelError> {
    text(value, name)
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| runtime_invalid(format!("{}:{name}:MISSING", tx.kind.as_str())))
}

fn authorize_semantic_role(
    _state: &EntityStateSlice,
    source: &str,
    target: &str,
    tx: &CanonicalEntityTx,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| runtime_invalid("RUNTIME_OUTPUT_TX_DATA_MISSING"))?;
    let source_user = nested_text(route, "source", "entityId")
        .map(normalized)
        .unwrap_or_default();
    let source_hub = nested_text(route, "source", "counterpartyEntityId")
        .map(normalized)
        .unwrap_or_default();
    let target_hub = nested_text(route, "target", "entityId")
        .map(normalized)
        .unwrap_or_default();
    let target_user = nested_text(route, "target", "counterpartyEntityId")
        .map(normalized)
        .unwrap_or_default();
    let book_owner = route_book_owner(route);
    match tx.kind {
        EntityTxKind::AdmitCrossJurisdictionBookOrder => {
            assert_source(tx.kind, source, [source_hub])?;
            assert_target(tx.kind, target, &book_owner)
        }
        EntityTxKind::CrossJurisdictionFillNotice => {
            if target != source_hub {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_CROSS_J_PROGRESS_TARGET_INVALID:{target}"
                )));
            }
            assert_source(tx.kind, source, [book_owner])
        }
        EntityTxKind::CrossPullClose => {
            let counterparty = required_text(data, "counterpartyEntityId", tx)?;
            if counterparty != target_user {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_CROSS_PULL_COUNTERPARTY_MISMATCH:{counterparty}:{target_user}"
                )));
            }
            assert_source(tx.kind, source, [source_hub])?;
            assert_target(tx.kind, target, &target_hub)
        }
        EntityTxKind::RemoveCrossJurisdictionBookOrder => {
            let claimed_source = required_text(data, "sourceEntityId", tx)?;
            if claimed_source != source_user {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_BOOK_SOURCE_ENTITY_MISMATCH:{claimed_source}:{source_user}"
                )));
            }
            assert_source(tx.kind, source, [source_hub])?;
            assert_target(tx.kind, target, &book_owner)
        }
        EntityTxKind::CrossJurisdictionBookOrderRemoved => {
            let claimed_source = required_text(data, "sourceEntityId", tx)?;
            let claimed_account = required_text(data, "sourceAccountId", tx)?;
            if claimed_source != source_user || claimed_account != source_user {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_BOOK_REMOVAL_SOURCE_MISMATCH:{claimed_source}:{claimed_account}:{source_user}"
                )));
            }
            assert_source(tx.kind, source, [book_owner])?;
            assert_target(tx.kind, target, &source_hub)
        }
        EntityTxKind::RequestCrossJurisdictionClear => {
            assert_source(
                tx.kind,
                source,
                [source_hub.clone(), target_hub, book_owner],
            )?;
            assert_target(tx.kind, target, &source_hub)
        }
        EntityTxKind::CrossJurisdictionForceSiblingDispute => {
            // The finalized Account observer notifies its same-role sibling,
            // and must name its own Account counterparty, never another leg.
            let edges = [
                (&source_user, &target_user, &source_hub),
                (&source_hub, &target_hub, &source_user),
                (&target_user, &source_user, &target_hub),
                (&target_hub, &source_hub, &target_user),
            ];
            let (_, sibling, expected_observed) = edges
                .into_iter()
                .find(|(emitter, _, _)| emitter.as_str() == source)
                .ok_or_else(|| {
                    runtime_invalid(format!(
                        "RUNTIME_OUTPUT_SIBLING_DISPUTE_SOURCE_INVALID:{source}"
                    ))
                })?;
            assert_target(tx.kind, target, sibling)?;
            let observed = required_text(data, "observedCounterpartyEntityId", tx)?;
            if &observed != expected_observed {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_SIBLING_DISPUTE_OBSERVED_MISMATCH:{observed}:{expected_observed}"
                )));
            }
            Ok(())
        }
        EntityTxKind::CrossJurisdictionSalvage => {
            let claimed_source = required_text(data, "sourceEntityId", tx)?;
            let claimed_hub = required_text(data, "sourceCounterpartyEntityId", tx)?;
            if claimed_source != source_user || claimed_hub != source_hub {
                return Err(runtime_invalid("RUNTIME_OUTPUT_SALVAGE_ROUTE_MISMATCH"));
            }
            if target == target_user {
                assert_source(tx.kind, source, [source_user])
            } else if target == source_user {
                assert_source(tx.kind, source, [target_user])
            } else {
                Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_SALVAGE_TARGET_INVALID:{target}"
                )))
            }
        }
        EntityTxKind::ResolveHtlcLock => {
            let counterparty = required_text(data, "counterpartyEntityId", tx)?;
            if counterparty != target_hub {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_CROSS_J_HTLC_COUNTERPARTY_MISMATCH:{}",
                    semantic_order_id(tx).unwrap_or_default()
                )));
            }
            assert_source(tx.kind, source, [source_user])?;
            assert_target(tx.kind, target, &target_user)
        }
        EntityTxKind::DisputeStart => {
            let counterparty = required_text(data, "counterpartyEntityId", tx)?;
            if counterparty != source_hub {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_CROSS_J_DISPUTE_COUNTERPARTY_MISMATCH:{counterparty}:{source_hub}"
                )));
            }
            assert_source(tx.kind, source, [target_user])?;
            assert_target(tx.kind, target, &source_user)
        }
        EntityTxKind::PrepareCrossJurisdictionSwap => {
            assert_source(tx.kind, source, [source_user])?;
            assert_target(tx.kind, target, &source_hub)
        }
        EntityTxKind::RegisterCrossJurisdictionSwap => {
            assert_source(tx.kind, source, [source_hub.clone()])?;
            if target == source_hub || target == target_hub {
                Ok(())
            } else {
                Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_SEMANTIC_TARGET_MISMATCH:{}:{target}:{source_hub},{target_hub}",
                    tx.kind.as_str()
                )))
            }
        }
        _ => Err(runtime_invalid(format!(
            "RUNTIME_OUTPUT_SEMANTIC_VARIANT_FORBIDDEN:{}",
            tx.kind.as_str()
        ))),
    }
}

/// Validate the exact TS Runtime-output boundary before any nested transition
/// touches state. Source signer authority comes from the route, never from the
/// target EntityInput envelope or from transport routing metadata.
/// Successful self-addressed control work consumes its precommitted counts.
pub fn authorize_runtime_output(
    state: &mut EntityStateSlice,
    output: &CrossJurisdictionRuntimeOutput,
    authority: &EntityFrameAuthority,
) -> Result<(), EntityKernelError> {
    let source = normalized(&output.source_entity_id);
    let source_signer = normalized(&output.source_signer_id);
    let target = normalized(&output.target_entity_id);
    if source.is_empty()
        || source_signer.is_empty()
        || target.is_empty()
        || target != normalized(&state.entity_id)
    {
        return Err(runtime_invalid(format!(
            "RUNTIME_OUTPUT_TARGET_MISMATCH:{target}:{}",
            state.entity_id
        )));
    }
    if output.entity_txs.is_empty() {
        return Err(runtime_invalid("RUNTIME_OUTPUT_TXS_MISSING"));
    }
    if source == target
        && output
            .entity_txs
            .iter()
            .all(|tx| is_self_runtime_continuation_kind(tx.kind))
    {
        let normalized_authority = authority.validate_and_normalize().map_err(|error| {
            runtime_invalid(format!("RUNTIME_OUTPUT_AUTHORITY_INVALID:{error}"))
        })?;
        if !normalized_authority
            .config
            .validators
            .iter()
            .any(|validator| validator == &source_signer)
        {
            return Err(runtime_invalid(format!(
                "RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:{source}:{source_signer}:current-board"
            )));
        }
        for tx in &output.entity_txs {
            if tx.kind != EntityTxKind::RequestCrossJurisdictionClear {
                continue;
            }
            let route = semantic_route(state, tx)?;
            let participants = route_participants(route);
            if !participants.iter().any(|value| value == &source) {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN:{}:{source}:{target}",
                    tx.kind.as_str()
                )));
            }
            let expected = route_signer(route, &source).unwrap_or_default();
            if expected.is_empty() || expected != source_signer {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:{source}:{source_signer}:{expected}"
                )));
            }
            authorize_semantic_role(state, &source, &target, tx, route)?;
        }
        return state.consume_self_continuations(&output.entity_txs);
    }
    let authorize_sibling = || -> Result<(), EntityKernelError> {
        if source == target
            && !output.entity_txs.iter().all(|tx| {
                tx.kind == EntityTxKind::RegisterCrossJurisdictionSwap
                    && tx
                        .frame_data()
                        .and_then(|data| field(data, "route"))
                        .and_then(|route| nested_text(route, "source", "counterpartyEntityId"))
                        .is_some_and(|value| normalized(value) == source)
            })
        {
            return Err(runtime_invalid(format!(
                "RUNTIME_OUTPUT_SELF_FORBIDDEN:{source}"
            )));
        }
        for tx in &output.entity_txs {
            let route = semantic_route(state, tx)?;
            let participants = route_participants(route);
            if !participants.iter().any(|value| value == &source)
                || !participants.iter().any(|value| value == &target)
            {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN:{}:{source}:{target}",
                    tx.kind.as_str()
                )));
            }
            let expected = route_signer(route, &source).unwrap_or_default();
            if expected.is_empty() || expected != source_signer {
                return Err(runtime_invalid(format!(
                    "RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:{source}:{source_signer}:{expected}"
                )));
            }
            authorize_semantic_role(state, &source, &target, tx, route)?;
        }
        Ok(())
    };
    authorize_sibling().map_err(sibling_output_rejected)
}

/// A sibling Entity's output is that sender's input: a failed route or role
/// binding (unknown or retired order, wrong role, wrong signer) rejects
/// exactly this runtimeOutput tx, as TS assertRuntimeOutputAuthorization does.
/// This Entity's own continuations return earlier and stay fatal.
fn sibling_output_rejected(error: EntityKernelError) -> EntityKernelError {
    match error {
        EntityKernelError::InvalidLocalEntityTx { kind, detail }
            if kind == EntityTxKind::RuntimeOutput.as_str() =>
        {
            EntityKernelError::rejected(kind, detail)
        }
        other => other,
    }
}

fn collection(value: &mut Option<EntityCanonicalCollection>) -> &mut EntityCanonicalCollection {
    value.get_or_insert_with(EntityCanonicalCollection::empty)
}

fn insert_exact(
    target: &mut Option<EntityCanonicalCollection>,
    key: &str,
    value: CanonicalValue,
    kind: EntityTxKind,
) -> Result<bool, EntityKernelError> {
    let target = collection(target);
    if let Some(existing) = target.get(key) {
        if setup::same_route(existing, &value, kind)? {
            return Ok(false);
        }
        // A different route reusing one orderId is the submitter's fault
        // (TS CROSS_J_USER_AUTH_CONFLICT / CROSS_J_RAW_PREPARE_CONFLICT).
        return Err(rejected(kind, format!("CONFLICT:{key}")));
    }
    target.insert(key.to_string(), value)?;
    Ok(true)
}

fn projected(
    kind: EntityTxKind,
    data: CanonicalValue,
) -> Result<CanonicalEntityTx, EntityKernelError> {
    CanonicalEntityTx::from_frame_projection(kind, data)
        .map_err(|error| invalid(kind, error.to_string()))
}

fn routed(
    entity_id: &str,
    target_signer_id: Option<String>,
    txs: Vec<CanonicalEntityTx>,
) -> LocalEntityOutput {
    LocalEntityOutput {
        entity_id: normalized(entity_id),
        target_signer_id,
        entity_txs: txs
            .into_iter()
            .map(LocalEntityOutputTx::Projected)
            .collect(),
    }
}

fn routed_for_route(
    route: &CanonicalValue,
    entity_id: &str,
    txs: Vec<CanonicalEntityTx>,
    kind: EntityTxKind,
) -> Result<LocalEntityOutput, EntityKernelError> {
    let signer = route_signer(route, entity_id).ok_or_else(|| {
        invalid(
            kind,
            format!("CROSS_J_TARGET_SIGNER_MISSING:{}", normalized(entity_id)),
        )
    })?;
    Ok(routed(entity_id, Some(signer), txs))
}

pub(crate) fn plan_dispute_book_removal(
    local_entity_id: &str,
    counterparty_entity_id: &str,
    offer_id: &str,
    route_value: &CanonicalValue,
) -> Result<DisputeBookRemovalPlan, EntityKernelError> {
    let kind = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let route = canonical_route(route_value, kind)?;
    let book_owner = route_book_owner(&route);
    if book_owner.is_empty() {
        return Err(invalid(kind, "BOOK_OWNER_MISSING"));
    }
    let source_entity_id = nested_text(&route, "source", "entityId")
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "SOURCE_ENTITY_ID_MISSING"))?;
    if book_owner == normalized(local_entity_id) {
        return Ok(DisputeBookRemovalPlan::Local { source_entity_id });
    }
    if route_signer(&route, &book_owner).is_none() {
        return Err(invalid(
            kind,
            format!(
                "DISPUTE_CROSS_J_BOOK_OWNER_SIGNER_MISSING:order={offer_id}:owner={book_owner}:source={source_entity_id}"
            ),
        ));
    }
    let data = CanonicalValue::Object(vec![
        (
            "orderId".into(),
            CanonicalValue::String(offer_id.to_string()),
        ),
        (
            "sourceEntityId".into(),
            CanonicalValue::String(source_entity_id),
        ),
        (
            "sourceAccountId".into(),
            CanonicalValue::String(normalized(counterparty_entity_id)),
        ),
        ("route".into(), route.clone()),
        (
            "reason".into(),
            CanonicalValue::String("account_dispute_prepare".into()),
        ),
    ]);
    Ok(DisputeBookRemovalPlan::Remote {
        output: routed_for_route(&route, &book_owner, vec![projected(kind, data)?], kind)?,
    })
}

fn route_tx(
    kind: EntityTxKind,
    route: &CanonicalValue,
) -> Result<CanonicalEntityTx, EntityKernelError> {
    projected(
        kind,
        CanonicalValue::Object(vec![("route".into(), route.clone())]),
    )
}

fn route_hash_matches(data: &CanonicalValue, route: &CanonicalValue) -> bool {
    match (
        text(data, "routeHash").filter(|value| !value.is_empty()),
        text(route, "routeHash").filter(|value| !value.is_empty()),
    ) {
        (Some(actual), Some(expected)) => normalized(actual) == normalized(expected),
        _ => true,
    }
}

fn mark_admission_closed(
    admission: &mut CanonicalValue,
    closed_at: u64,
    reason: &str,
    kind: EntityTxKind,
) -> Result<(), EntityKernelError> {
    let now = number(closed_at, kind, "TIMESTAMP")?;
    set(admission, "status", string("closed"))?;
    set(admission, "closedAt", now.clone())?;
    set(admission, "closeReason", string(reason))?;
    set(admission, "updatedAt", now)?;
    Ok(())
}

/// Book-owner projection of Hub-internal fill progress (TS
/// `applyCrossJurisdictionBookFillToState`). Applied in the same Entity frame
/// that matched (or cancelled) the order; never an Account tx. Returns the
/// orderbook deltas that keep the local book row equal to the route remainder.
fn apply_book_fill_to_state(
    state: &mut EntityStateSlice,
    source_entity: &str,
    data: &CanonicalValue,
) -> Result<Vec<SameJOutputDelta>, EntityKernelError> {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let order_id = text(data, "orderId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "ORDER_ID_MISSING"))?
        .to_string();
    let admission_key = format!("{source_entity}:{order_id}");
    let mut admission = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|values| values.get(&admission_key))
        .cloned()
        .ok_or_else(|| {
            invalid(
                kind,
                format!("CROSS_J_BOOK_PROGRESS_ADMISSION_MISSING:{order_id}:{source_entity}"),
            )
        })?;
    let status = text(&admission, "status").unwrap_or("");
    // The book owner already closed this order (terminal fill or an earlier
    // cancel); a repeated cancel request has nothing left to decide.
    if status == "closed" && canonical_bool(data, "cancelRemainder") {
        return Ok(Vec::new());
    }
    if status != "admitted" && status != "resolving" {
        return Err(invalid(
            kind,
            format!("CROSS_J_BOOK_PROGRESS_ADMISSION_NOT_ADMITTED:{order_id}:{status}"),
        ));
    }
    let admitted = field(&admission, "route")
        .ok_or_else(|| invalid(kind, format!("ADMISSION_ROUTE_MISSING:{order_id}")))?;
    let mut route = canonical_route(admitted, kind)?;
    let local = normalized(&state.entity_id);
    let owner = route_book_owner(&route);
    if owner != local {
        return Err(invalid(
            kind,
            format!("CROSS_J_BOOK_PROGRESS_WRONG_OWNER:{order_id}:{owner}:{local}"),
        ));
    }
    let now = number(state.timestamp, kind, "TIMESTAMP")?;
    let (current_ratio, _, _) = committed_fill(&route, kind)?;
    let current_seq = unsigned(&route, "fillSeq").unwrap_or(0);
    let incoming_seq =
        unsigned(data, "fillSeq").ok_or_else(|| invalid(kind, "FILL_SEQ_MISSING"))?;
    let ratio =
        unsigned(data, "cumulativeFillRatio").ok_or_else(|| invalid(kind, "FILL_RATIO_MISSING"))?;
    let cancel = canonical_bool(data, "cancelRemainder");
    if current_seq == incoming_seq
        && current_ratio == ratio
        && committed::same_execution(&route, data, kind)?
    {
        set(&mut admission, "updatedAt", now.clone())?;
        if cancel {
            mark_admission_closed(&mut admission, state.timestamp, "cancel_request", kind)?;
        }
        collection(&mut state.cross_jurisdiction_book_admissions)
            .insert(admission_key, admission)?;
        if !cancel {
            return Ok(Vec::new());
        }
        // A remote book owner keeps its informational mirror coherent (TS).
        let source_hub = nested_text(&route, "source", "counterpartyEntityId")
            .map(normalized)
            .unwrap_or_default();
        if source_hub != local
            && let Some(mut mirror) = state
                .cross_jurisdiction_swaps
                .as_ref()
                .and_then(|routes| routes.get(&order_id))
                .cloned()
            && matches!(
                text(&mirror, "status"),
                Some("resting" | "partially_filled")
            )
        {
            set(&mut mirror, "status", string("clear_requested"))?;
            set(&mut mirror, "clearingPolicy", string("cancel_and_clear"))?;
            set(&mut mirror, "updatedAt", now)?;
            collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), mirror)?;
        }
        return Ok(vec![SameJOutputDelta::Remove {
            account_id: source_entity.to_string(),
            offer_id: order_id,
        }]);
    }
    if incoming_seq <= current_seq {
        return Err(invalid(
            kind,
            format!("CROSS_J_BOOK_PROGRESS_STALE:{order_id}:{incoming_seq}:{current_seq}"),
        ));
    }
    committed::with_fill_progress(
        &mut route,
        data,
        incoming_seq,
        ratio,
        state.timestamp,
        kind,
        "CROSS_J_BOOK_PROGRESS_INVALID",
    )?;
    if cancel {
        set(&mut route, "status", string("clear_requested"))?;
        set(&mut route, "updatedAt", now.clone())?;
        set(&mut route, "clearingPolicy", string("cancel_and_clear"))?;
    }
    set(&mut admission, "route", route.clone())?;
    set(&mut admission, "updatedAt", now)?;
    // The source Hub owns its route mirror and applies the same progress right
    // after this (locally or from the fill notice); only a remote book owner
    // keeps its mirror coherent here for salvage/UI.
    let source_hub = nested_text(&route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?;
    if source_hub != local
        && let Some(mirror) = state
            .cross_jurisdiction_swaps
            .as_ref()
            .and_then(|routes| routes.get(&order_id))
            .cloned()
    {
        let merged = committed::merge_route(Some(&mirror), &route)?;
        collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), merged)?;
    }
    let partially_filled = text(&route, "status") == Some("partially_filled");
    let deltas = if partially_filled {
        let (account_id, offer) = cross_jurisdiction_working_offer(&route)?;
        vec![SameJOutputDelta::Upsert {
            account_id,
            offer: Box::new(offer),
        }]
    } else {
        mark_admission_closed(
            &mut admission,
            state.timestamp,
            if cancel {
                "cancel_request"
            } else {
                "fill_closed"
            },
            kind,
        )?;
        vec![SameJOutputDelta::Remove {
            account_id: source_entity.to_string(),
            offer_id: order_id,
        }]
    };
    collection(&mut state.cross_jurisdiction_book_admissions).insert(admission_key, admission)?;
    Ok(deltas)
}

/// Hub-side handling of a committed user `swap_cancel_request` for a cross-j
/// order (TS `routeRemoteCrossJurisdictionBookCancels` +
/// `processOrderbookCancels`). The user only asks; the book owner removes the
/// row and the source Hub clears the pull pair at the committed progress.
pub(crate) fn apply_cross_jurisdiction_cancel_request(
    state: &mut EntityStateSlice,
    account_id: &str,
    offer_id: &str,
    account_view: Option<&crate::local_financial::LocalAccountFinancialView>,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let kind = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(offer_id))
        .cloned()
        .ok_or_else(|| invalid(kind, format!("ROUTE_MISSING:{offer_id}")))?;
    let local = normalized(&state.entity_id);
    let source_hub = nested_text(&route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?;
    // Only the source Hub acts on a cross-j cancel request (TS collectSwapEvents).
    if local != source_hub {
        return Ok(CrossJurisdictionApplyResult::default());
    }
    let source_entity = nested_text(&route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "SOURCE_ENTITY_MISSING"))?;
    let admission_key = format!("{source_entity}:{offer_id}");
    let owner = route_book_owner(&route);
    if owner.is_empty() {
        return Err(invalid(
            kind,
            format!("CROSS_J_CANCEL_BOOK_OWNER_MISSING:{offer_id}"),
        ));
    }
    if owner != local {
        if route_signer(&route, &owner).is_none() {
            return Err(invalid(
                kind,
                format!("CROSS_J_CANCEL_BOOK_OWNER_SIGNER_MISSING:{offer_id}:{owner}"),
            ));
        }
        if let Some(mut admission) = state
            .cross_jurisdiction_book_admissions
            .as_ref()
            .and_then(|values| values.get(&admission_key))
            .cloned()
            && text(&admission, "status") != Some("closed")
        {
            let now = number(state.timestamp, kind, "TIMESTAMP")?;
            set(&mut admission, "status", string("resolving"))?;
            set(&mut admission, "resolvingAt", now.clone())?;
            set(&mut admission, "updatedAt", now)?;
            collection(&mut state.cross_jurisdiction_book_admissions)
                .insert(admission_key, admission)?;
        }
        return Ok(CrossJurisdictionApplyResult {
            outputs: vec![routed_for_route(
                &route,
                &owner,
                vec![projected(
                    kind,
                    CanonicalValue::Object(vec![
                        ("orderId".into(), string(offer_id)),
                        ("sourceEntityId".into(), string(&source_entity)),
                        ("sourceAccountId".into(), string(account_id)),
                        ("route".into(), route.clone()),
                        ("reason".into(), string("cancel_request")),
                    ]),
                )?],
                kind,
            )?],
            ..CrossJurisdictionApplyResult::default()
        });
    }
    // Local book: only the matcher owns the canonical book (TS returns without
    // an orderbook extension), and a cancel for an offer that is already gone
    // is a no-op.
    if state.orderbook.is_none()
        || !account_view.is_some_and(|view| view.swap_offers.contains_key(offer_id))
    {
        return Ok(CrossJurisdictionApplyResult::default());
    }
    // A late opening never enters this Hub's book; its scheduled sweep clears the order.
    let Some(admission) = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|values| values.get(&admission_key))
    else {
        return Ok(CrossJurisdictionApplyResult::default());
    };
    let admitted = field(admission, "route").cloned().unwrap_or(route);
    let local_views =
        account_view.map(|view| BTreeMap::from([(source_entity.clone(), view.clone())]));
    commit_cross_jurisdiction_book_fill(
        state,
        build_cross_jurisdiction_cancel_fill(offer_id, admitted)?,
        local_views.as_ref(),
    )
}

/// TS `buildCrossJurisdictionCancelInstruction`: cancel the remainder at the
/// committed progress (same fillSeq, same ratio). The book row leaves when the
/// fill commits (`apply_book_fill_to_state`).
pub(crate) fn build_cross_jurisdiction_cancel_fill(
    offer_id: &str,
    route: CanonicalValue,
) -> Result<CrossJurisdictionBookFill, EntityKernelError> {
    let kind = EntityTxKind::RemoveCrossJurisdictionBookOrder;
    let (ratio, claimed_source, claimed_target) = committed_fill_amounts(&route, kind)?;
    let mut fields = vec![("orderId".into(), string(offer_id))];
    if let Some(route_hash) = text(&route, "routeHash").filter(|value| !value.is_empty()) {
        fields.push(("routeHash".into(), string(route_hash)));
    }
    fields.extend([
        (
            "fillSeq".into(),
            number(unsigned(&route, "fillSeq").unwrap_or(0), kind, "FILL_SEQ")?,
        ),
        (
            "cumulativeFillRatio".into(),
            number(ratio, kind, "FILL_RATIO")?,
        ),
        // TS buildCrossJurisdictionFillProgressData adds zero on a cancel.
        // Each absent execution total independently defaults to its claim.
        (
            "cumulativeExecutionSourceAmount".into(),
            CanonicalValue::BigInt(
                bigint(&route, "executionSourceAmount").unwrap_or(claimed_source),
            ),
        ),
        (
            "cumulativeExecutionTargetAmount".into(),
            CanonicalValue::BigInt(
                bigint(&route, "executionTargetAmount").unwrap_or(claimed_target),
            ),
        ),
        ("cancelRemainder".into(), CanonicalValue::Bool(true)),
    ]);
    Ok(CrossJurisdictionBookFill {
        route,
        data: CanonicalValue::Object(fields),
    })
}

/// Book-owner entry point for a matched or cancelled cross-j order (TS
/// `applyCrossJurisdictionOrderbookFill`). Applies the progress to the admitted
/// route and book row, then hands the same progress to the source Hub: locally
/// when it is this Entity, otherwise as a durable sibling output. Nothing here
/// touches an Account frame.
pub(crate) fn commit_cross_jurisdiction_book_fill(
    state: &mut EntityStateSlice,
    fill: CrossJurisdictionBookFill,
    account_views: Option<&BTreeMap<String, crate::local_financial::LocalAccountFinancialView>>,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    let source_entity = nested_text(&fill.route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "SOURCE_ENTITY_MISSING"))?;
    let source_hub = nested_text(&fill.route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?;
    let mut result = CrossJurisdictionApplyResult {
        orderbook_deltas: apply_book_fill_to_state(state, &source_entity, &fill.data)?,
        ..CrossJurisdictionApplyResult::default()
    };
    if normalized(&state.entity_id) == source_hub {
        if let Some(applied) =
            committed::apply_source_hub_fill_progress(state, account_views, &fill.data, kind)?
        {
            extend_cross_jurisdiction_result(&mut result, applied);
        }
        return Ok(result);
    }
    result.outputs.push(routed_for_route(
        &fill.route,
        &source_hub,
        vec![projected(kind, fill.data)?],
        kind,
    )?);
    Ok(result)
}

fn validate_route_identity(
    kind: EntityTxKind,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    let order_id = route_order_id(kind, route)?;
    // Match Account swap_offer admission before authorizing any lock. Otherwise
    // a rejected offer leaves a lone lock and transport must halt publication.
    if order_id.contains(':') {
        return Err(rejected(
            kind,
            format!("CROSS_J_ORDER_ID_INVALID:{order_id}"),
        ));
    }

    let status = text(route, "status").ok_or_else(|| rejected(kind, "STATUS_MISSING"))?;
    if !matches!(
        status,
        "intent"
            | "target_prepared"
            | "resting"
            | "partially_filled"
            | "clear_requested"
            | "clearing"
            | "settled"
            | "cancelled"
            | "expired"
    ) {
        return Err(rejected(kind, format!("STATUS:{order_id}:{status}")));
    }
    for field in ["makerEntityId", "hubEntityId"] {
        if text(route, field)
            .filter(|value| !value.is_empty())
            .is_none()
        {
            return Err(rejected(kind, format!("{field}:MISSING")));
        }
    }
    for (leg, fields) in [
        (
            "source",
            ["jurisdiction", "entityId", "counterpartyEntityId"],
        ),
        (
            "target",
            ["jurisdiction", "entityId", "counterpartyEntityId"],
        ),
    ] {
        let value = field(route, leg).ok_or_else(|| rejected(kind, format!("{leg}:MISSING")))?;
        for name in fields {
            if text(value, name)
                .filter(|value| !value.is_empty())
                .is_none()
            {
                return Err(rejected(kind, format!("{leg}.{name}:MISSING")));
            }
        }
    }
    Ok(())
}

fn apply_materialize_swap(
    state: &mut EntityStateSlice,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let route = route(tx)?.clone();
    validate_route_identity(tx.kind, &route)?;
    let order_id = route_order_id(tx.kind, &route)?.to_string();
    let prior = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|values| values.get(&order_id))
        .ok_or_else(|| invalid(tx.kind, format!("INTENT_MISSING:{order_id}")))?;
    let retired_intent = terminal_route(prior)
        && field(prior, "sourcePull").is_none()
        && field(prior, "targetPull").is_none();
    if text(prior, "status") != Some("intent") && !retired_intent {
        return Err(invalid(tx.kind, format!("INTENT_STATUS:{order_id}")));
    }
    if field(prior, "sourcePull").is_some() || field(prior, "targetPull").is_some() {
        return Err(invalid(
            tx.kind,
            format!("INTENT_ALREADY_MATERIALIZED:{order_id}"),
        ));
    }
    if field(&route, "sourcePull").is_none() || field(&route, "targetPull").is_none() {
        return Err(invalid(tx.kind, format!("PULLS_MISSING:{order_id}")));
    }
    if !setup::names_stored_intent(&route, prior, tx.kind)? {
        return Err(invalid(tx.kind, format!("INTENT_MISMATCH:{order_id}")));
    }
    // J events precede proposer work: absorb only byte-exact retired intent work.
    if retired_intent {
        return Ok(CrossJurisdictionApplyResult::default());
    }
    if let Some(error) = setup::usd_cap_error(state, &route, tx.kind)? {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!(
                    "🌉 Cross-j materialization {order_id} rejected before Account lock: {error}"
                ),
            }],
            ..Default::default()
        });
    }
    collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), route.clone())?;
    let mut ready = route;
    set(
        &mut ready,
        "status",
        CanonicalValue::String("resting".into()),
    )?;
    let source_hub = nested_text(&ready, "source", "counterpartyEntityId")
        .ok_or_else(|| invalid(tx.kind, "SOURCE_HUB_MISSING"))?;
    let target_hub = nested_text(&ready, "target", "entityId")
        .ok_or_else(|| invalid(tx.kind, "TARGET_HUB_MISSING"))?;
    let register = route_tx(EntityTxKind::RegisterCrossJurisdictionSwap, &ready)?;
    Ok(CrossJurisdictionApplyResult {
        outputs: vec![
            routed_for_route(&ready, source_hub, vec![register.clone()], tx.kind)?,
            routed_for_route(&ready, target_hub, vec![register], tx.kind)?,
        ],
        events: vec![EntityFrameEvent::Status {
            message: format!(
                "🌉 Cross-j swap {order_id} paired source and target proposals requested by hub"
            ),
        }],
        ..CrossJurisdictionApplyResult::default()
    })
}

fn pull_binding(
    route: &CanonicalValue,
    leg: &'static str,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    let mut fields = vec![
        (
            "orderId".into(),
            CanonicalValue::String(route_order_id(kind, route)?.to_string()),
        ),
        (
            "routeHash".into(),
            CanonicalValue::String(
                text(route, "routeHash")
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| invalid(kind, "ROUTE_HASH_MISSING"))?
                    .to_string(),
            ),
        ),
        ("leg".into(), CanonicalValue::String(leg.into())),
    ];
    if let Some(value) = field(route, "status") {
        fields.push(("status".into(), value.clone()));
    }
    Ok(CanonicalValue::Object(fields))
}

fn cross_pull_lock(
    route: &CanonicalValue,
    leg_name: &'static str,
    kind: EntityTxKind,
) -> Result<AccountTx, EntityKernelError> {
    let pull = field(
        route,
        if leg_name == "source" {
            "sourcePull"
        } else {
            "targetPull"
        },
    )
    .ok_or_else(|| invalid(kind, format!("{leg_name}:PULL_MISSING")))?;
    let mut data = Vec::new();
    for name in ["pullId", "tokenId", "fullHash", "partialRoot", "deadline"] {
        let value =
            field(pull, name).ok_or_else(|| invalid(kind, format!("{leg_name}.{name}:MISSING")))?;
        data.push((name.into(), value.clone()));
    }
    let signed_amount = field(pull, "signedAmount")
        .ok_or_else(|| invalid(kind, format!("{leg_name}.signedAmount:MISSING")))?;
    // The committed route calls the signed leg amount `signedAmount`, while
    // the canonical Account `cross_pull_lock` wire calls the same value
    // `amount`. Preserve the value exactly and change only its schema key.
    data.push(("amount".into(), signed_amount.clone()));
    data.push((
        "crossJurisdiction".into(),
        pull_binding(route, leg_name, kind)?,
    ));
    data.push(("crossJurisdictionRoute".into(), route.clone()));
    Ok(AccountTx::CrossPullLock {
        data: CanonicalValue::Object(data),
    })
}

/// The route's user picks this Hub, so a missing Account is his refusal.
fn registration_account(
    state: &EntityStateSlice,
    route: &CanonicalValue,
    peer: &str,
    kind: EntityTxKind,
) -> Result<String, EntityKernelError> {
    if state.known_accounts.contains(peer) {
        return Ok(peer.to_string());
    }
    let order_id = route_order_id(kind, route)?;
    Err(rejected(
        kind,
        format!("CROSS_J_REGISTER_ACCOUNT_MISSING:{order_id}:{peer}"),
    ))
}

fn registration_work(
    state: &EntityStateSlice,
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<Vec<AccountProposalWork>, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let source_hub = normalized(
        nested_text(route, "source", "counterpartyEntityId")
            .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?,
    );
    let target_hub = normalized(
        nested_text(route, "target", "entityId")
            .ok_or_else(|| invalid(kind, "TARGET_HUB_MISSING"))?,
    );
    if local == source_hub {
        let source = field(route, "source").ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
        let target = field(route, "target").ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
        let account_id =
            text(source, "entityId").ok_or_else(|| invalid(kind, "SOURCE_USER_MISSING"))?;
        let account_id = registration_account(state, route, account_id, kind)?;
        let give_token_id = required_u32(source, "tokenId", kind)?;
        let want_token_id = required_u32(target, "tokenId", kind)?;
        let give_amount = required_bigint(source, "amount", kind)?;
        let want_amount = required_bigint(target, "amount", kind)?;
        return Ok(vec![AccountProposalWork {
            account_id,
            txs: vec![
                cross_pull_lock(route, "source", kind)?,
                AccountTx::SwapOffer {
                    offer_id: route_order_id(kind, route)?.to_string(),
                    give_token_id,
                    give_token_decimals: crate::canonical_token_decimals(give_token_id)
                        .ok_or_else(|| invalid(kind, "GIVE_TOKEN_METADATA_MISSING"))?,
                    give_amount,
                    want_token_id,
                    want_token_decimals: crate::canonical_token_decimals(want_token_id)
                        .ok_or_else(|| invalid(kind, "WANT_TOKEN_METADATA_MISSING"))?,
                    want_amount: want_amount.clone(),
                    max_fee: BigInt::from(0),
                    min_net_receive: want_amount,
                    time_in_force: Some(0),
                    price_ticks: bigint(route, "priceTicks"),
                    cross_jurisdiction: Some(route.clone()),
                },
            ],
        }]);
    }
    if local == target_hub {
        let target = field(route, "target").ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
        let account_id = text(target, "counterpartyEntityId")
            .ok_or_else(|| invalid(kind, "TARGET_USER_MISSING"))?;
        let account_id = registration_account(state, route, account_id, kind)?;
        return Ok(vec![AccountProposalWork {
            account_id,
            txs: vec![cross_pull_lock(route, "target", kind)?],
        }]);
    }
    Ok(Vec::new())
}

/// Exact Account ids whose committed cross-J routes may hold an opening
/// mempool or pending cohort. This transient projection never scans unrelated
/// Accounts or reads future Entity-mempool work.
pub fn cross_j_opening_account_ids(
    state: &EntityStateSlice,
) -> Result<Vec<String>, EntityKernelError> {
    let mut account_ids = BTreeSet::new();
    for (_, route) in state
        .cross_jurisdiction_swaps
        .iter()
        .flat_map(|routes| routes.keyed_values())
    {
        // TS selects an opening cohort from Account mempool legs. A committed
        // intent without its two materialized pulls has no such legs yet and
        // must not be interpreted as registration work while the materialize
        // Entity frame is still being prepared.
        if field(route, "sourcePull").is_none() || field(route, "targetPull").is_none() {
            continue;
        }
        account_ids.extend(
            registration_work(state, route, EntityTxKind::RegisterCrossJurisdictionSwap)?
                .into_iter()
                .map(|work| work.account_id),
        );
    }
    Ok(account_ids.into_iter().collect())
}

/// A lock this Hub refuses to queue: the Account could only drop it later, and
/// the pair's other leg would then wait alone forever.
fn registration_refusal(
    state: &EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    order_id: &str,
    work: &AccountProposalWork,
) -> Result<Option<String>, EntityKernelError> {
    let kind = EntityTxKind::RegisterCrossJurisdictionSwap;
    let Some(AccountTx::CrossPullLock { data }) = work.txs.first() else {
        return Err(invalid(kind, format!("PULL_TX_MISSING:{order_id}")));
    };
    let (staged, verdict) = account_views
        .get(&work.account_id)
        .and_then(|view| {
            let (_, verdict) = view.pull_preflights.iter().find(|(lock, _)| lock == data)?;
            Some((&view.staged, verdict))
        })
        .ok_or_else(|| invalid(kind, format!("PULL_PREFLIGHT_MISSING:{order_id}")))?;
    Ok(match verdict {
        Err(error) => Some(error.clone()),
        // Every opening and payment we queued earlier takes its capacity first.
        Ok(preflight) => preflight.refusal(&crate::swapbook::staged_token_debit(
            state,
            staged,
            &work.account_id,
            u32::from(preflight.token_id.get()),
            preflight.payer,
        )),
    })
}

fn apply_register(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let route = route(tx)?;
    let order_id = route_order_id(tx.kind, &route)?.to_string();
    let existing = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(&order_id));
    let transition_error = existing.and_then(|prior| route_transition_error(prior, &route));
    if let Some(error) = transition_error {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("❌ Cross-j swap {order_id} register blocked: {error}"),
            }],
            ..Default::default()
        });
    }
    // Registration retry never replays opening Account work or resurrects finality.
    let opening = existing
        .is_none_or(|prior| matches!(text(prior, "status"), Some("intent" | "target_prepared")));
    let proposal_work = if opening && text(&route, "status") == Some("resting") {
        // Only hubs admit signed Account work; users only store the mirror.
        let work = registration_work(state, &route, tx.kind)?;
        for lane in &work {
            let refusal = registration_refusal(state, account_views, &order_id, lane)?;
            if let Some(detail) = refusal {
                return Ok(CrossJurisdictionApplyResult {
                    events: vec![EntityFrameEvent::Status {
                        message: format!(
                            "❌ Cross-j register {order_id} rejected before Account queue: {detail}"
                        ),
                    }],
                    ..Default::default()
                });
            }
        }
        work
    } else {
        Vec::new()
    };
    let mut merged = existing.cloned().unwrap_or_else(|| route.clone());
    for (key, value) in object(&route).unwrap() {
        set(&mut merged, key, value.clone())?;
    }
    collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), merged)?;
    Ok(CrossJurisdictionApplyResult {
        proposal_work,
        events: vec![EntityFrameEvent::Status {
            message: format!("🌉 Cross-j swap {order_id} registered"),
        }],
        ..Default::default()
    })
}

fn route_transition_error(prior: &CanonicalValue, next: &CanonicalValue) -> Option<String> {
    let (from, to) = (text(prior, "status"), text(next, "status"));
    if text(prior, "routeHash").map(normalized) != text(next, "routeHash").map(normalized) {
        return Some("route hash mismatch".to_string());
    }
    if terminal_route(prior) {
        return Some(format!("terminal state {}", from.unwrap_or_default()));
    }
    (!route_transition_allowed(from, to)).then(|| {
        let (from, to) = (from.unwrap_or_default(), to.unwrap_or_default());
        format!("invalid transition {from}->{to}")
    })
}

fn route_transition_allowed(current: Option<&str>, next: Option<&str>) -> bool {
    matches!(
        (current, next),
        (None, _)
            | (_, None)
            | (
                Some("intent"),
                Some("intent" | "target_prepared" | "resting" | "cancelled" | "expired"),
            )
            | (
                Some("target_prepared"),
                Some("target_prepared" | "resting" | "clearing" | "cancelled" | "expired"),
            )
            | (
                Some("resting"),
                Some(
                    "resting"
                        | "partially_filled"
                        | "clear_requested"
                        | "clearing"
                        | "cancelled"
                        | "expired",
                ),
            )
            | (
                Some("partially_filled"),
                Some("partially_filled" | "clear_requested" | "clearing" | "cancelled" | "expired"),
            )
            | (
                Some("clear_requested"),
                Some("clear_requested" | "clearing" | "cancelled" | "expired"),
            )
            | (
                Some("clearing"),
                Some("clearing" | "settled" | "cancelled" | "expired")
            )
    )
}

fn status_rank(status: Option<&str>) -> u8 {
    match status {
        Some("intent") => 0,
        Some("target_prepared") => 1,
        Some("resting") => 2,
        Some("partially_filled") => 3,
        Some("clear_requested") => 4,
        Some("clearing") => 5,
        Some("settled") | Some("cancelled") | Some("expired") => 6,
        _ => 0,
    }
}

/// One order on its book: what later messages may add, and never take back.
fn merge_admission_route(
    prior: Option<&CanonicalValue>,
    next: &CanonicalValue,
) -> Result<CanonicalValue, EntityKernelError> {
    let Some(prior) = prior else {
        return Ok(next.clone());
    };
    if terminal_route(prior) {
        return Ok(prior.clone());
    }
    let mut merged = committed::merge_route(Some(prior), next)?;
    let mut kept = Vec::new();
    if status_rank(text(prior, "status")) > status_rank(text(next, "status")) {
        kept.push("status");
    }
    if unsigned(prior, "fillSeq") > unsigned(next, "fillSeq") {
        kept.extend([
            "fillSeq",
            "cumulativeFillRatio",
            "fillNumerator",
            "fillDenominator",
            "filledSourceAmount",
            "filledTargetAmount",
            "executionSourceAmount",
            "executionTargetAmount",
        ]);
    }
    for name in kept {
        if let Some(value) = field(prior, name) {
            set(&mut merged, name, value.clone())?;
        }
    }
    Ok(merged)
}

/// Parity target: `handleAdmitCrossJurisdictionBookOrderEntityTx`
/// (core/entity/tx/handlers/cross-j/book-order.ts). The source Hub wrote this
/// route, so every refusal is a typed reject.
fn apply_admit(
    state: &mut EntityStateSlice,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let refuse = |code: &str| rejected(tx.kind, format!("CROSS_J_BOOK_ADMIT_{code}"));
    let canonical = route(tx).map_err(|error| refuse(&format!("ROUTE_INVALID:{error}")))?;
    validate_route_identity(tx.kind, &canonical)?;
    setup::require_known_tokens(&canonical, tx.kind)?;
    let order_id = route_order_id(tx.kind, &canonical)?.to_string();
    let source_entity = nested_text(&canonical, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| refuse("SOURCE_ENTITY_MISSING"))?;
    let book_owner = route_book_owner(&canonical);
    if book_owner != normalized(&state.entity_id) {
        return Err(refuse(&format!("WRONG_OWNER:{order_id}:{book_owner}")));
    }
    let route_hash = text(&canonical, "routeHash")
        .map(normalized)
        .ok_or_else(|| refuse("ROUTE_HASH_MISSING"))?;
    let admission_key = format!("{source_entity}:{order_id}");
    let existing = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|values| values.get(&admission_key))
        .cloned();
    if let Some(existing) = &existing {
        if text(existing, "routeHash").map(normalized) != Some(route_hash.clone()) {
            return Err(refuse(&format!("ROUTE_INVALID:{order_id}")));
        }
        if let Some(status @ ("closed" | "resolving")) = text(existing, "status") {
            return Ok(CrossJurisdictionApplyResult {
                events: vec![EntityFrameEvent::Status {
                    message: format!("🌉 Cross-j book admit {order_id}: duplicate {status}"),
                }],
                ..Default::default()
            });
        }
    }
    let prior_route = existing.as_ref().and_then(|row| field(row, "route"));
    let admitted_route = merge_admission_route(prior_route, &canonical)?;
    if field(&admitted_route, "sourcePull").is_none()
        || field(&admitted_route, "targetPull").is_none()
        || route_runtime_expired(&admitted_route, state.timestamp)
    {
        return Err(refuse(&format!("REJECTED:{order_id}")));
    }
    let swaps = collection(&mut state.cross_jurisdiction_swaps);
    let mirror = swaps.get(&order_id).filter(|route| !terminal_route(route));
    if let Some(mirror) = mirror {
        let ahead = status_rank(text(mirror, "status")) > status_rank(text(&canonical, "status"))
            && text(mirror, "routeHash").map(normalized) == Some(route_hash.clone());
        if !ahead && let Some(error) = route_transition_error(mirror, &canonical) {
            return Err(refuse(&format!("ROUTE_INVALID:{order_id}:{error}")));
        }
        let merged = if ahead {
            committed::merge_route(Some(&canonical), mirror)?
        } else {
            committed::merge_route(Some(mirror), &canonical)?
        };
        swaps.insert(order_id.clone(), merged)?;
    } else if swaps.get(&order_id).is_none() {
        swaps.insert(order_id.clone(), canonical)?;
    }
    let now = CanonicalValue::Number(
        CanonicalNumber::try_from_u64(state.timestamp)
            .map_err(|_| invalid(tx.kind, "TIMESTAMP_UNSAFE"))?,
    );
    let mut admission = existing.unwrap_or_else(|| CanonicalValue::Object(Vec::new()));
    for (name, value) in [
        ("orderId", string(&order_id)),
        ("routeHash", string(&route_hash)),
        ("sourceEntityId", string(&source_entity)),
        ("bookOwnerEntityId", string(&book_owner)),
        ("status", string("admitted")),
        ("route", admitted_route.clone()),
        ("updatedAt", now.clone()),
    ] {
        set(&mut admission, name, value)?;
    }
    if field(&admission, "admittedAt").is_none() {
        set(&mut admission, "admittedAt", now)?;
    }
    if let Some(crontab) = state.crontab.as_mut()
        && let Some(expires_at) = unsigned(&admitted_route, "expiresAt")
        && expires_at > 0
    {
        crate::schedule_hook(
            crontab,
            crate::ScheduledHook {
                id: format!("cross-j-expiry:{order_id}"),
                trigger_at: expires_at,
                kind: crate::ScheduledHookKind::CrossJOrderbookSweep {
                    reason: format!("cross-j-expiry:{order_id}"),
                },
            },
        )?;
    }
    collection(&mut state.cross_jurisdiction_book_admissions).insert(admission_key, admission)?;
    let (account_id, offer) = cross_jurisdiction_working_offer(&admitted_route)?;
    let reason = tx
        .frame_data()
        .and_then(|data| text(data, "reason"))
        .filter(|reason| !reason.is_empty());
    let suffix = reason.map_or_else(String::new, |reason| format!(": {reason}"));
    Ok(CrossJurisdictionApplyResult {
        j_outputs: Vec::new(),
        hashes_to_sign: Vec::new(),
        outputs: Vec::new(),
        proposal_work: Vec::new(),
        events: vec![EntityFrameEvent::Status {
            message: format!("🌉 Cross-j book admit {order_id}{suffix}"),
        }],
        // TS accepts the admission without materializing an orderbook when
        // this Entity has no orderbook extension. The admission and route are
        // still committed; there is simply no local matcher projection.
        orderbook_deltas: state
            .orderbook
            .is_some()
            .then(|| SameJOutputDelta::Upsert {
                account_id,
                offer: Box::new(offer),
            })
            .into_iter()
            .collect(),
        account_envelope_mutations: Vec::new(),
    })
}

fn apply_remove_book_order(
    state: &mut EntityStateSlice,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let supplied_route = field(data, "route").ok_or_else(|| invalid(tx.kind, "ROUTE_MISSING"))?;
    let route = peer_route(supplied_route, tx.kind)?;
    let order_id = required_text(data, "orderId", tx)?;
    let source_entity = required_text(data, "sourceEntityId", tx)?;
    let source_account = text(data, "sourceAccountId").filter(|value| !value.is_empty());
    let reason = text(data, "reason").unwrap_or("cancel_request");
    let namespaced_order_id = format!("{source_entity}:{order_id}");
    let order_present = state.orderbook.as_ref().is_some_and(|orderbook| {
        orderbook
            .pair_by_order
            .get(&namespaced_order_id)
            .and_then(|pair| orderbook.books.get(pair))
            .is_some_and(|book| book.orders.contains_key(&namespaced_order_id))
    });
    let removal_message = format!(
        "🌉 Cross-j book remove {order_id}{} {}",
        if reason.is_empty() {
            String::new()
        } else {
            format!(": {reason}")
        },
        if order_present {
            "removed"
        } else {
            "not-present"
        },
    );
    if route_order_id(tx.kind, &route)? != order_id
        || nested_text(&route, "source", "entityId").map(normalized) != Some(source_entity.clone())
        || route_book_owner(&route) != normalized(&state.entity_id)
    {
        return Err(rejected(tx.kind, "CROSS_J_BOOK_REMOVAL_ROUTE_MISMATCH"));
    }
    let route_hash = text(&route, "routeHash")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "ROUTE_HASH_MISSING"))?;
    let admission_key = format!("{source_entity}:{order_id}");
    let admission = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|values| values.get(&admission_key))
        .cloned();
    if let Some(admission) = &admission
        && text(admission, "routeHash").map(normalized) != Some(route_hash)
    {
        return Err(rejected(tx.kind, "CROSS_J_CANCEL_ADMISSION_ROUTE_MISMATCH"));
    }
    let now = CanonicalValue::Number(
        CanonicalNumber::try_from_u64(state.timestamp)
            .map_err(|_| invalid(tx.kind, "TIMESTAMP_UNSAFE"))?,
    );
    // TS acks only a cancel-request removal (it carries sourceAccountId);
    // settlement removals carry none and get no ack.
    // ACK with this book's own progress: the requester's copy may be stale.
    let ack_route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|values| values.get(&order_id))
        .cloned()
        .unwrap_or_else(|| route.clone());
    let outputs = match source_account {
        Some(source_account) => {
            let route = &ack_route;
            let source_hub = nested_text(route, "source", "counterpartyEntityId")
                .map(normalized)
                .ok_or_else(|| invalid(tx.kind, "SOURCE_HUB_MISSING"))?;
            if source_hub.is_empty() || source_hub == normalized(&state.entity_id) {
                return Err(invalid(tx.kind, "CROSS_J_BOOK_REMOVAL_ACK_TARGET_INVALID"));
            }
            if route_signer(route, &source_hub).is_none() {
                return Err(invalid(tx.kind, "CROSS_J_BOOK_REMOVAL_ACK_SIGNER_MISSING"));
            }
            let ack = projected(
                EntityTxKind::CrossJurisdictionBookOrderRemoved,
                CanonicalValue::Object(vec![
                    ("orderId".into(), string(&order_id)),
                    ("sourceEntityId".into(), string(&source_entity)),
                    ("sourceAccountId".into(), string(source_account)),
                    ("route".into(), route.clone()),
                    ("removedAt".into(), now.clone()),
                    ("reason".into(), string(reason)),
                ]),
            )?;
            vec![routed_for_route(route, &source_hub, vec![ack], tx.kind)?]
        }
        None => Vec::new(),
    };
    if let Some(mut admission) = admission {
        set(&mut admission, "status", string("closed"))?;
        set(&mut admission, "closedAt", now.clone())?;
        set(&mut admission, "closeReason", string(reason))?;
        set(&mut admission, "updatedAt", now)?;
        collection(&mut state.cross_jurisdiction_book_admissions)
            .insert(admission_key, admission)?;
    }
    Ok(CrossJurisdictionApplyResult {
        j_outputs: Vec::new(),
        hashes_to_sign: Vec::new(),
        outputs,
        proposal_work: Vec::new(),
        events: vec![EntityFrameEvent::Status {
            message: removal_message,
        }],
        orderbook_deltas: vec![SameJOutputDelta::Remove {
            account_id: source_entity,
            offer_id: order_id,
        }],
        account_envelope_mutations: Vec::new(),
    })
}

fn apply_book_order_removed(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let supplied_route = field(data, "route").ok_or_else(|| invalid(tx.kind, "ROUTE_MISSING"))?;
    let route = peer_route(supplied_route, tx.kind)?;
    let order_id = required_text(data, "orderId", tx)?;
    let source_entity = required_text(data, "sourceEntityId", tx)?;
    let source_account = required_text(data, "sourceAccountId", tx)?;
    let removed_at =
        unsigned(data, "removedAt").ok_or_else(|| invalid(tx.kind, "REMOVED_AT_MISSING"))?;
    let reason = text(data, "reason").unwrap_or("cancel_request");
    let source_hub = nested_text(&route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "SOURCE_HUB_MISSING"))?;
    if source_hub != normalized(&state.entity_id)
        || route_order_id(tx.kind, &route)? != order_id
        || nested_text(&route, "source", "entityId").map(normalized) != Some(source_entity.clone())
    {
        return Err(rejected(tx.kind, "CROSS_J_BOOK_REMOVAL_ACK_ROUTE_MISMATCH"));
    }
    let current = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|values| values.get(&order_id))
        .cloned()
        .ok_or_else(|| rejected(tx.kind, "CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING"))?;
    if text(&current, "routeHash").map(normalized) != text(&route, "routeHash").map(normalized) {
        return Err(rejected(
            tx.kind,
            "CROSS_J_BOOK_REMOVAL_ACK_ROUTE_HASH_MISMATCH",
        ));
    }
    let pending_dispute_removal = account_views
        .get(&source_account)
        .and_then(|view| view.dispute.as_ref())
        .filter(|dispute| dispute.status == "dispute_preparing")
        .and_then(|dispute| dispute.dispute_prepare.as_ref())
        .and_then(|prepare| field(prepare, "pendingOrderbookRemovalIds"))
        .is_some_and(|ids| {
            matches!(ids, CanonicalValue::Array(values) if values.iter().any(|value| value == &string(&order_id)))
        });
    // The remote book owner removed the row: the same cancel progress the local
    // book owner would have applied, so one function decides the clear.
    if pending_dispute_removal {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j dispute book removal confirmed {order_id}"),
            }],
            account_envelope_mutations: vec![(
                source_account,
                crate::AccountEnvelopeMutation::ConfirmDisputeBookRemoval { order_id },
            )],
            ..Default::default()
        });
    }
    // Exact removal ACKs can race the atomic close/finality that retires the
    // source offer. Once the route is terminal there is no remaining removal
    // to confirm, and another clear output would resurrect completed work.
    if terminal_route(&current) {
        return Ok(CrossJurisdictionApplyResult::default());
    }
    if account_views
        .get(&source_account)
        .and_then(|view| view.swap_offers.get(&order_id))
        .is_none_or(|offer| offer.cross_jurisdiction.is_none())
    {
        return Err(rejected(
            tx.kind,
            "CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING",
        ));
    }
    let admission_key = format!("{source_entity}:{order_id}");
    if let Some(mut admission) = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|values| values.get(&admission_key))
        .cloned()
    {
        let now = CanonicalValue::Number(
            CanonicalNumber::try_from_u64(removed_at)
                .map_err(|_| invalid(tx.kind, "REMOVED_AT_UNSAFE"))?,
        );
        set(&mut admission, "status", string("closed"))?;
        set(&mut admission, "closedAt", now.clone())?;
        set(&mut admission, "closeReason", string(reason))?;
        set(&mut admission, "updatedAt", now)?;
        collection(&mut state.cross_jurisdiction_book_admissions)
            .insert(admission_key, admission)?;
    }
    // The ACK carries the book owner's committed progress; it may be ahead of
    // this mirror when its fill notice is still in flight. Cancel from the
    // later of the two so the clear never settles below what the book filled.
    let current_seq = unsigned(&current, "fillSeq").unwrap_or(0);
    let carried_seq = unsigned(&route, "fillSeq").unwrap_or(0);
    let progress = if carried_seq > current_seq {
        &route
    } else {
        &current
    };
    let (ratio, _, _) = committed_fill(progress, tx.kind)?;
    let mut fields = vec![("orderId".into(), string(&order_id))];
    if let Some(route_hash) = text(&current, "routeHash").filter(|value| !value.is_empty()) {
        fields.push(("routeHash".into(), string(route_hash)));
    }
    fields.extend([
        (
            "fillSeq".into(),
            number(
                if carried_seq > current_seq {
                    current_seq + 1
                } else {
                    current_seq
                },
                tx.kind,
                "FILL_SEQ",
            )?,
        ),
        (
            "cumulativeFillRatio".into(),
            number(ratio, tx.kind, "FILL_RATIO")?,
        ),
        (
            "cumulativeExecutionSourceAmount".into(),
            CanonicalValue::BigInt(bigint(progress, "executionSourceAmount").unwrap_or_default()),
        ),
        (
            "cumulativeExecutionTargetAmount".into(),
            CanonicalValue::BigInt(bigint(progress, "executionTargetAmount").unwrap_or_default()),
        ),
        ("cancelRemainder".into(), CanonicalValue::Bool(true)),
    ]);
    let applied = committed::apply_source_hub_fill_progress(
        state,
        Some(account_views),
        &CanonicalValue::Object(fields),
        tx.kind,
    )?;
    let message = if applied.is_some() {
        format!("🌉 Cross-j book removal committed {order_id}")
    } else {
        format!("🌉 Cross-j book removal already cleared {order_id}")
    };
    let mut result = CrossJurisdictionApplyResult::default();
    if let Some(applied) = applied {
        extend_cross_jurisdiction_result(&mut result, applied);
    }
    result.events.push(EntityFrameEvent::Status { message });
    Ok(result)
}

fn close_binary_hash(binary: &str, kind: EntityTxKind) -> Result<String, EntityKernelError> {
    let payload = binary
        .strip_prefix("0x")
        .filter(|value| value.len() % 2 == 0)
        .ok_or_else(|| invalid(kind, "CLOSE_BINARY_HEX"))?;
    let bytes = ::hex::decode(payload).map_err(|_| invalid(kind, "CLOSE_BINARY_HEX"))?;
    Ok(format!("0x{}", hex(&Keccak256::digest(bytes))))
}

/// TS `withCrossJurisdictionCloseProofProgress`: the proof ratio and amounts
/// become the mirror's committed progress, with the exact fraction.
pub(super) fn apply_close_proof_fields(
    route: &mut CanonicalValue,
    proof: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(), EntityKernelError> {
    let ratio = unsigned(proof, "fillRatio")
        .ok_or_else(|| invalid(kind, "PROOF_FIELD_MISSING:fillRatio"))?;
    for (target, source) in [
        ("cumulativeFillRatio", "fillRatio"),
        ("claimedRatio", "fillRatio"),
        ("filledSourceAmount", "cumulativeSourceAmount"),
        ("filledTargetAmount", "cumulativeTargetAmount"),
        ("sourceClaimed", "cumulativeSourceAmount"),
        ("targetClaimed", "cumulativeTargetAmount"),
    ] {
        set(
            route,
            target,
            field(proof, source)
                .cloned()
                .ok_or_else(|| invalid(kind, format!("PROOF_FIELD_MISSING:{source}")))?,
        )?;
    }
    set(
        route,
        "fillNumerator",
        CanonicalValue::BigInt(BigInt::from(ratio)),
    )?;
    set(
        route,
        "fillDenominator",
        CanonicalValue::BigInt(BigInt::from(65_535u64)),
    )?;
    Ok(())
}

fn close_proofs_match(left: &CanonicalValue, right: &CanonicalValue) -> bool {
    for name in [
        "orderId",
        "sourcePullId",
        "targetPullId",
        "fillRatio",
        "cumulativeSourceAmount",
        "cumulativeTargetAmount",
        "closeMode",
    ] {
        if field(left, name) != field(right, name) {
            return false;
        }
    }
    ["routeHash", "binaryHash"]
        .into_iter()
        .all(|name| text(left, name).map(normalized) == text(right, name).map(normalized))
}

fn build_close_proof(
    route: &CanonicalValue,
    binary: &str,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    let order_id = route_order_id(kind, route)?;
    let route_hash = text(route, "routeHash")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "ROUTE_HASH_MISSING"))?;
    let source_pull =
        field(route, "sourcePull").ok_or_else(|| invalid(kind, "SOURCE_PULL_MISSING"))?;
    let target_pull =
        field(route, "targetPull").ok_or_else(|| invalid(kind, "TARGET_PULL_MISSING"))?;
    let source_pull_id = text(source_pull, "pullId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "SOURCE_PULL_ID_MISSING"))?;
    let target_pull_id = text(target_pull, "pullId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "TARGET_PULL_ID_MISSING"))?;
    let (fill_ratio, source_amount, target_amount) = committed_fill_amounts(route, kind)?;
    let close_mode = if fill_ratio >= 65_535 {
        "full"
    } else if fill_ratio == 0 {
        "pure_cancel"
    } else {
        "partial_cancel_remainder"
    };
    Ok(CanonicalValue::Object(vec![
        ("orderId".into(), string(order_id)),
        ("routeHash".into(), string(route_hash)),
        ("sourcePullId".into(), string(source_pull_id)),
        ("targetPullId".into(), string(target_pull_id)),
        ("fillRatio".into(), number(fill_ratio, kind, "FILL_RATIO")?),
        (
            "cumulativeSourceAmount".into(),
            CanonicalValue::BigInt(source_amount),
        ),
        (
            "cumulativeTargetAmount".into(),
            CanonicalValue::BigInt(target_amount),
        ),
        (
            "binaryHash".into(),
            string(close_binary_hash(binary, kind)?),
        ),
        ("closeMode".into(), string(close_mode)),
    ]))
}

fn apply_cross_pull_close(
    state: &mut EntityStateSlice,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let counterparty = text(data, "counterpartyEntityId")
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "COUNTERPARTY_ENTITY_ID_MISSING"))?;
    let pull_id = text(data, "pullId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "PULL_ID_MISSING"))?;
    let binary = text(data, "binary").ok_or_else(|| invalid(tx.kind, "BINARY_MISSING"))?;
    let proof = field(data, "proof").ok_or_else(|| invalid(tx.kind, "PROOF_MISSING"))?;
    let order_id = text(proof, "orderId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "PROOF_ORDER_ID_MISSING"))?
        .to_string();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(&order_id))
        .cloned()
        .ok_or_else(|| rejected(tx.kind, format!("ROUTE_MISSING:{order_id}")))?;
    let local = normalized(&state.entity_id);
    let source_pull =
        field(&route, "sourcePull").ok_or_else(|| invalid(tx.kind, "SOURCE_PULL_MISSING"))?;
    let target_pull =
        field(&route, "targetPull").ok_or_else(|| invalid(tx.kind, "TARGET_PULL_MISSING"))?;
    let source_role = nested_text(&route, "source", "counterpartyEntityId")
        .is_some_and(|value| normalized(value) == local)
        && nested_text(&route, "source", "entityId")
            .is_some_and(|value| normalized(value) == counterparty)
        && text(source_pull, "pullId") == Some(pull_id);
    let target_role = nested_text(&route, "target", "entityId")
        .is_some_and(|value| normalized(value) == local)
        && nested_text(&route, "target", "counterpartyEntityId")
            .is_some_and(|value| normalized(value) == counterparty)
        && text(target_pull, "pullId") == Some(pull_id);
    if source_role == target_role {
        return Err(invalid(
            tx.kind,
            format!("PULL_ROLE_INVALID:{order_id}:{pull_id}"),
        ));
    }
    if !state.known_accounts.contains(&counterparty) {
        return Err(invalid(tx.kind, format!("ACCOUNT_MISSING:{counterparty}")));
    }
    let blocked = |message: String| CrossJurisdictionApplyResult {
        events: vec![EntityFrameEvent::Status { message }],
        ..Default::default()
    };
    let leg = if source_role { "source" } else { "target" };
    let short_pull: String = pull_id.chars().take(8).collect();
    let status = text(&route, "status").unwrap_or("");
    if terminal_route(&route) {
        return Ok(blocked(format!(
            "❌ Cross-j {leg} pull close {short_pull} blocked: route {status}"
        )));
    }
    if source_role && !matches!(status, "clearing" | "clear_requested") {
        return Ok(blocked(format!(
            "❌ Cross-j source pull close {short_pull} blocked: route {status}"
        )));
    }
    if text(proof, "routeHash").map(normalized) != text(&route, "routeHash").map(normalized)
        || text(proof, "orderId") != Some(order_id.as_str())
        || text(proof, "sourcePullId") != text(source_pull, "pullId")
        || text(proof, "targetPullId") != text(target_pull, "pullId")
        || text(proof, "binaryHash").map(normalized)
            != Some(normalized(&close_binary_hash(binary, tx.kind)?))
    {
        return Err(invalid(tx.kind, format!("CLOSE_PROOF_BINDING:{order_id}")));
    }
    if let Some(command_route) = field(data, "route")
        && (text(command_route, "orderId") != Some(order_id.as_str())
            || text(command_route, "routeHash").map(normalized)
                != text(proof, "routeHash").map(normalized)
            || field(command_route, "sourcePull").and_then(|pull| text(pull, "pullId"))
                != text(proof, "sourcePullId")
            || field(command_route, "targetPull").and_then(|pull| text(pull, "pullId"))
                != text(proof, "targetPullId"))
    {
        return Err(invalid(
            tx.kind,
            format!("COMMAND_ROUTE_MISMATCH:{order_id}"),
        ));
    }
    let commitment = if source_role {
        source_pull
    } else {
        target_pull
    };
    let verified = xln_rscore_engine::verify_hash_ladder_binary(
        text(commitment, "fullHash").unwrap_or(""),
        text(commitment, "partialRoot").unwrap_or(""),
        binary,
    )
    .map_err(|detail| invalid(tx.kind, detail))?;
    if unsigned(proof, "fillRatio") != Some(verified) {
        return Err(invalid(tx.kind, format!("PROOF_RATIO:{order_id}")));
    }
    if target_role {
        let source_proof = field(&route, "sourceCloseProof")
            .or_else(|| field(data, "route").and_then(|value| field(value, "sourceCloseProof")))
            .ok_or_else(|| invalid(tx.kind, format!("SOURCE_CLOSE_PROOF_MISSING:{order_id}")))?;
        if !close_proofs_match(source_proof, proof) {
            return Err(invalid(
                tx.kind,
                format!("SOURCE_CLOSE_PROOF_MISMATCH:{order_id}"),
            ));
        }
    }
    let (route_ratio, _, _) = committed_fill(&route, tx.kind)?;
    if verified < route_ratio {
        return Err(invalid(
            tx.kind,
            format!("PROOF_RATIO_ROLLBACK:{order_id}:{verified}:{route_ratio}"),
        ));
    }
    if source_role || route_ratio > 0 {
        // Off-chain progress never gates the close: the hub's real fill may
        // run ahead of this mirror, so the expectation is built at the
        // proof's ratio (TS `proofRouteError`).
        let mut projected = route.clone();
        apply_close_proof_fields(&mut projected, proof, tx.kind)?;
        let expected = build_close_proof(&projected, binary, tx.kind)?;
        if !close_proofs_match(&expected, proof) {
            return Err(invalid(
                tx.kind,
                format!("CLOSE_PROOF_ECONOMICS:{order_id}"),
            ));
        }
    }
    set(&mut route, "sourceCloseProof", proof.clone())?;
    if target_role {
        apply_close_proof_fields(&mut route, proof, tx.kind)?;
        set(&mut route, "clearingPolicy", string("cancel_and_clear"))?;
        if field(&route, "pendingClearRequestedAt").is_none() {
            set(
                &mut route,
                "pendingClearRequestedAt",
                number(state.timestamp, tx.kind, "TIMESTAMP")?,
            )?;
        }
        set(&mut route, "status", string("clearing"))?;
        set(
            &mut route,
            "updatedAt",
            number(state.timestamp, tx.kind, "TIMESTAMP")?,
        )?;
    }
    let account_close_data = if source_role {
        source_close_data(&route, pull_id, binary, proof.clone(), tx.kind)?
    } else {
        CanonicalValue::Object(vec![
            ("pullId".into(), string(pull_id)),
            ("binary".into(), string(binary)),
            ("proof".into(), proof.clone()),
        ])
    };
    collection(&mut state.cross_jurisdiction_swaps).insert(order_id, route)?;
    Ok(CrossJurisdictionApplyResult {
        outputs: vec![LocalEntityOutput::non_mutating_wake(local)],
        proposal_work: vec![AccountProposalWork {
            account_id: counterparty,
            txs: vec![AccountTx::CrossPullClose {
                data: account_close_data,
            }],
        }],
        ..CrossJurisdictionApplyResult::default()
    })
}

fn word(
    value: &str,
    kind: EntityTxKind,
    field: &'static str,
) -> Result<[u8; 32], EntityKernelError> {
    let payload = value
        .strip_prefix("0x")
        .filter(|value| value.len() == 64)
        .ok_or_else(|| invalid(kind, format!("{field}:BYTES32")))?;
    let bytes = ::hex::decode(payload).map_err(|_| invalid(kind, format!("{field}:HEX")))?;
    bytes
        .try_into()
        .map_err(|_| invalid(kind, format!("{field}:BYTES32")))
}

fn salvage_witness(
    binary: &str,
    verified_ratio: u64,
    kind: EntityTxKind,
) -> Result<crate::j_batch::HashLadderWitness, EntityKernelError> {
    let bytes = ::hex::decode(
        binary
            .strip_prefix("0x")
            .filter(|value| value.len() % 2 == 0)
            .ok_or_else(|| invalid(kind, "BINARY_HEX"))?,
    )
    .map_err(|_| invalid(kind, "BINARY_HEX"))?;
    let fill_ratio = u16::try_from(verified_ratio).map_err(|_| invalid(kind, "FILL_RATIO_U16"))?;
    let mut full_secret = [0_u8; 32];
    let mut reveals = [[0_u8; 32]; 4];
    if bytes.len() == 32 {
        full_secret.copy_from_slice(&bytes);
    } else if bytes.len() == 130 {
        for (index, reveal) in reveals.iter_mut().enumerate() {
            reveal.copy_from_slice(&bytes[2 + index * 32..2 + (index + 1) * 32]);
        }
    } else {
        return Err(invalid(kind, format!("BINARY_LENGTH:{}", bytes.len())));
    }
    Ok(crate::j_batch::HashLadderWitness {
        fill_ratio,
        full_secret,
        reveals,
    })
}

fn pending_witness_value(
    witness: &crate::j_batch::HashLadderWitness,
    kind: EntityTxKind,
) -> Result<CanonicalValue, EntityKernelError> {
    Ok(CanonicalValue::Object(vec![
        (
            "fillRatio".into(),
            number(u64::from(witness.fill_ratio), kind, "FILL_RATIO")?,
        ),
        (
            "fullSecret".into(),
            string(format!("0x{}", hex(&witness.full_secret))),
        ),
        (
            "reveals".into(),
            CanonicalValue::Array(
                witness
                    .reveals
                    .iter()
                    .map(|value| string(format!("0x{}", hex(value))))
                    .collect(),
            ),
        ),
    ]))
}

fn pending_witness(
    value: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<crate::j_batch::HashLadderWitness, EntityKernelError> {
    let fill_ratio = unsigned(value, "fillRatio")
        .and_then(|value| u16::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid(kind, "PENDING_REVEAL_FILL_RATIO"))?;
    let full_secret = word(
        text(value, "fullSecret").ok_or_else(|| invalid(kind, "PENDING_REVEAL_SECRET"))?,
        kind,
        "PENDING_REVEAL_SECRET",
    )?;
    let CanonicalValue::Array(values) =
        field(value, "reveals").ok_or_else(|| invalid(kind, "PENDING_REVEAL_REVEALS"))?
    else {
        return Err(invalid(kind, "PENDING_REVEAL_REVEALS"));
    };
    if values.len() != 4 {
        return Err(invalid(kind, "PENDING_REVEAL_REVEALS_LENGTH"));
    }
    let mut reveals = [[0_u8; 32]; 4];
    for (index, value) in values.iter().enumerate() {
        let CanonicalValue::String(value) = value else {
            return Err(invalid(kind, "PENDING_REVEAL_REVEAL"));
        };
        reveals[index] = word(value, kind, "PENDING_REVEAL_REVEAL")?;
    }
    Ok(crate::j_batch::HashLadderWitness {
        fill_ratio,
        full_secret,
        reveals,
    })
}

/// TS `HashLadderRevealQueueResult`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RevealQueueResult {
    Queued,
    AlreadyQueued,
    /// The draft is full; the witness waits on its route.
    Deferred,
    WindowExpired,
}

/// One committed Source claim frozen by an Account dispute.
pub(crate) struct SourceClaim {
    pub(crate) route_id: String,
    pub(crate) fill_ratio: u16,
    pub(crate) result: RevealQueueResult,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SignedProofPull {
    amount: BigInt,
    claimed_ratio: u16,
    deadline: u64,
    full_hash: [u8; 32],
    partial_root: [u8; 32],
    target_role: bool,
}

fn signed_amount(token: Token, kind: EntityTxKind) -> Result<BigInt, EntityKernelError> {
    let Token::Tuple(fields) = token else {
        return Err(invalid(kind, "CANONICAL_DELTA_PULL_AMOUNT"));
    };
    let [Token::Bool(negative), Token::Uint(magnitude)] = fields.as_slice() else {
        return Err(invalid(kind, "CANONICAL_DELTA_PULL_AMOUNT"));
    };
    if *negative && magnitude.is_zero() {
        return Err(invalid(kind, "CANONICAL_DELTA_PULL_NEGATIVE_ZERO"));
    }
    let mut bytes = [0_u8; 32];
    magnitude.to_big_endian(&mut bytes);
    let amount = BigInt::from(BigUint::from_bytes_be(&bytes));
    Ok(if *negative { -amount } else { amount })
}

pub(crate) fn delta_batch_param() -> ParamType {
    ParamType::Tuple(vec![
        ParamType::Array(Box::new(ParamType::Tuple(vec![
            ParamType::Uint(256),
            ParamType::Tuple(vec![ParamType::Bool, ParamType::Uint(256)]),
            ParamType::Uint(256),
            ParamType::FixedBytes(32),
        ]))),
        ParamType::Array(Box::new(ParamType::Tuple(vec![
            ParamType::Uint(8),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
        ]))),
        ParamType::Array(Box::new(ParamType::Tuple(vec![
            ParamType::Uint(256),
            ParamType::Tuple(vec![ParamType::Bool, ParamType::Uint(256)]),
            ParamType::Uint(16),
            ParamType::Uint(256),
            ParamType::FixedBytes(32),
            ParamType::FixedBytes(32),
            ParamType::Bool,
        ]))),
        ParamType::Array(Box::new(ParamType::Tuple(vec![
            ParamType::Uint(256),
            ParamType::Bool,
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
            ParamType::Uint(256),
        ]))),
    ])
}

/// The canonical clauses of a signed body that may still be revealed while a dispute is open. A
/// custom transformer stays opaque; malformed bytes for the canonical one fail, as on chain.
#[derive(Default)]
struct SignedClauses {
    pulls: Vec<SignedProofPull>,
    payment_deadlines: Vec<u64>,
}

fn reveal_deadline(token: &Token, kind: EntityTxKind) -> Result<u64, EntityKernelError> {
    match token {
        Token::Uint(value)
            if !value.is_zero() && *value <= U256::from(9_007_199_254_740_991_u64) =>
        {
            Ok(value.as_u64())
        }
        _ => Err(invalid(kind, "CANONICAL_DELTA_REVEAL_DEADLINE")),
    }
}

fn decode_signed_clauses(
    body: &crate::j_batch::ProofBody,
    clause_evaluator: [u8; 20],
    kind: EntityTxKind,
) -> Result<SignedClauses, EntityKernelError> {
    let mut clauses = SignedClauses::default();
    for (clause_index, clause) in body.transformers.iter().enumerate() {
        if clause.transformer_address != clause_evaluator {
            continue;
        }
        let mut decoded =
            ethabi::decode(&[delta_batch_param()], &clause.encoded_batch).map_err(|error| {
                invalid(
                    kind,
                    format!("CANONICAL_DELTA_BATCH_INVALID:{clause_index}:{error}"),
                )
            })?;
        let Token::Tuple(mut batch) = decoded
            .pop()
            .ok_or_else(|| invalid(kind, "CANONICAL_DELTA_BATCH_MISSING"))?
        else {
            return Err(invalid(kind, "CANONICAL_DELTA_BATCH_TUPLE"));
        };
        if batch.len() != 4 {
            return Err(invalid(kind, "CANONICAL_DELTA_BATCH_FIELDS"));
        }
        let (Token::Array(rows), Token::Array(payments)) = (batch.remove(2), batch.remove(0))
        else {
            return Err(invalid(kind, "CANONICAL_DELTA_CLAUSE_ARRAY"));
        };
        for payment in payments {
            let Token::Tuple(fields) = payment else {
                return Err(invalid(kind, "CANONICAL_DELTA_PAYMENT_TUPLE"));
            };
            let deadline = fields
                .get(2)
                .ok_or_else(|| invalid(kind, "CANONICAL_DELTA_PAYMENT_FIELDS"))?;
            clauses
                .payment_deadlines
                .push(reveal_deadline(deadline, kind)?);
        }
        for (pull_index, row) in rows.into_iter().enumerate() {
            let Token::Tuple(mut fields) = row else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_TUPLE"));
            };
            if fields.len() != 7 {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_FIELDS"));
            }
            let Token::Bool(target_role) = fields.pop().expect("seven fields") else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_ROLE"));
            };
            let Token::FixedBytes(partial_root) = fields.pop().expect("seven fields") else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_PARTIAL_ROOT"));
            };
            let Token::FixedBytes(full_hash) = fields.pop().expect("seven fields") else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_FULL_HASH"));
            };
            let deadline = reveal_deadline(&fields.pop().expect("seven fields"), kind)?;
            let Token::Uint(claimed_ratio) = fields.pop().expect("seven fields") else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_RATIO"));
            };
            let amount = signed_amount(fields.pop().expect("seven fields"), kind)?;
            let Token::Uint(_) = fields.pop().expect("seven fields") else {
                return Err(invalid(kind, "CANONICAL_DELTA_PULL_INDEX"));
            };
            if claimed_ratio > U256::from(u16::MAX) {
                return Err(invalid(
                    kind,
                    format!("CANONICAL_DELTA_PULL_RATIO_RANGE:{clause_index}:{pull_index}"),
                ));
            }
            clauses.pulls.push(SignedProofPull {
                amount,
                claimed_ratio: claimed_ratio.as_u32() as u16,
                deadline,
                full_hash: full_hash
                    .try_into()
                    .map_err(|_| invalid(kind, "CANONICAL_DELTA_PULL_FULL_HASH_LENGTH"))?,
                partial_root: partial_root
                    .try_into()
                    .map_err(|_| invalid(kind, "CANONICAL_DELTA_PULL_PARTIAL_ROOT_LENGTH"))?,
                target_role,
            });
        }
    }
    Ok(clauses)
}

/// Mirrors `ClauseEvaluator.maxRevealDeadline`. Until then evidence of a Payment or Pull may still
/// arrive, so nobody finalizes the dispute and a newer proof must be locked on chain before T.
pub(crate) fn proof_body_reveal_deadline(
    body: &crate::j_batch::ProofBody,
    clause_evaluator: [u8; 20],
) -> Result<Option<u64>, EntityKernelError> {
    let clauses = decode_signed_clauses(body, clause_evaluator, EntityTxKind::DisputeFinalize)?;
    Ok(clauses
        .pulls
        .iter()
        .map(|pull| pull.deadline)
        .chain(clauses.payment_deadlines)
        .max())
}

pub(crate) fn proof_body_has_signed_pulls(
    body: &crate::j_batch::ProofBody,
    clause_evaluator: [u8; 20],
) -> Result<bool, EntityKernelError> {
    let clauses = decode_signed_clauses(body, clause_evaluator, EntityTxKind::DisputeStart)?;
    Ok(!clauses.pulls.is_empty())
}

fn exact_signed_pull(
    pulls: &[SignedProofPull],
    expected: &CanonicalValue,
    target_role: bool,
    kind: EntityTxKind,
) -> Result<Option<SignedProofPull>, EntityKernelError> {
    let amount = required_bigint(expected, "signedAmount", kind)?;
    let full_hash = word(
        text(expected, "fullHash").ok_or_else(|| invalid(kind, "PULL_FULL_HASH_MISSING"))?,
        kind,
        "PULL_FULL_HASH",
    )?;
    let partial_root = word(
        text(expected, "partialRoot").ok_or_else(|| invalid(kind, "PULL_PARTIAL_ROOT_MISSING"))?,
        kind,
        "PULL_PARTIAL_ROOT",
    )?;
    let matching = pulls
        .iter()
        .filter(|pull| {
            pull.deadline == unsigned(expected, "deadline").unwrap_or(0)
                && pull.target_role == target_role
                && pull.amount == amount
                && pull.full_hash == full_hash
                && pull.partial_root == partial_root
        })
        .cloned()
        .collect::<Vec<_>>();
    if matching.len() > 1 {
        return Err(invalid(kind, "SIGNED_PULL_AMBIGUOUS"));
    }
    Ok(matching.into_iter().next())
}

fn queue_hash_ladder_registration(
    state: &mut EntityStateSlice,
    registration: crate::j_batch::HashLadderRegistration,
    deadline: u64,
    kind: EntityTxKind,
) -> Result<RevealQueueResult, EntityKernelError> {
    if registration.target_role {
        return Err(invalid(
            kind,
            "TARGET_REVEAL_REQUIRES_STANDALONE_PUBLICATION",
        ));
    }
    // Exact membership precedes conflict checks across confirmed, pending and
    // batched evidence: a retry must never refresh the first revealedAt.
    let mut ratios = BTreeSet::new();
    for (_, route) in state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default()
    {
        let Some(pull) = field(&route, "sourcePull") else {
            continue;
        };
        let Some(peer) = route_leg_counterparty(state, &route, "source", kind)? else {
            continue;
        };
        if word(&peer, kind, "REGISTRY_PEER")? != registration.counterparty_entity
            || word(text(pull, "fullHash").unwrap_or(""), kind, "REGISTRY_HASH")?
                != registration.full_hash
            || word(
                text(pull, "partialRoot").unwrap_or(""),
                kind,
                "REGISTRY_ROOT",
            )? != registration.partial_root
        {
            continue;
        }
        if let Some(ratio) = unsigned(&route, "sourceRegistryFillRatio") {
            ratios.insert(
                u16::try_from(ratio).map_err(|_| invalid(kind, "CONFIRMED_RATIO_INVALID"))?,
            );
        }
        if let Some(pending) = field(&route, "pendingSourceRegistryReveal") {
            ratios.insert(pending_witness(pending, kind)?.fill_ratio);
        }
    }
    let j_state = state.j_batch_state.get_or_insert_with(Default::default);
    let matching = |value: &crate::j_batch::HashLadderRegistration| {
        value.target_role == registration.target_role
            && value.counterparty_entity == registration.counterparty_entity
            && value.full_hash == registration.full_hash
            && value.partial_root == registration.partial_root
    };
    for value in j_state
        .batch
        .hash_ladder_registrations
        .iter()
        .chain(
            j_state
                .sent_batch
                .iter()
                .flat_map(|sent| sent.batch.hash_ladder_registrations.iter()),
        )
        .filter(|value| matching(value))
    {
        ratios.insert(value.witness.fill_ratio);
    }
    if ratios.contains(&registration.witness.fill_ratio) {
        return Ok(RevealQueueResult::AlreadyQueued);
    }
    if let Some(ratio) = ratios.last()
        && registration.witness.fill_ratio != *ratio
    {
        return Err(invalid(
            kind,
            format!(
                "REGISTRATION_RATIO_CONFLICT:{ratio}:{}",
                registration.witness.fill_ratio
            ),
        ));
    }
    if state.timestamp / 1_000 > deadline {
        return Ok(RevealQueueResult::WindowExpired);
    }
    if let Some(existing) = j_state
        .batch
        .hash_ladder_registrations
        .iter_mut()
        .find(|value| matching(value))
    {
        *existing = registration;
    } else if j_state.batch.hash_ladder_registrations.len()
        < crate::j_batch::MAX_HASH_LADDER_REGISTRATIONS
    {
        j_state.batch.hash_ladder_registrations.push(registration);
    } else {
        if j_state.sent_batch.is_some() && !crate::j_batch::batch_is_empty(&j_state.batch) {
            j_state.auto_broadcast_draft = true;
        }
        return Ok(RevealQueueResult::Deferred);
    }
    j_state.note_draft_work();
    if j_state.sent_batch.is_some() {
        j_state.auto_broadcast_draft = true;
    }
    Ok(RevealQueueResult::Queued)
}

/// Queue the reveal of one Source Pull. A full draft keeps the witness on its route.
fn queue_source_reveal(
    state: &mut EntityStateSlice,
    route_id: &str,
    counterparty: &str,
    witness: crate::j_batch::HashLadderWitness,
    kind: EntityTxKind,
) -> Result<RevealQueueResult, EntityKernelError> {
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(route_id))
        .cloned()
        .ok_or_else(|| invalid(kind, format!("CROSS_J_ROUTE_MISSING:{route_id}")))?;
    let pull = field(&route, "sourcePull")
        .ok_or_else(|| invalid(kind, format!("SOURCE_PULL_MISSING:{route_id}")))?;
    let registration = crate::j_batch::HashLadderRegistration {
        counterparty_entity: word(counterparty, kind, "SOURCE_COUNTERPARTY")?,
        target_role: false,
        full_hash: word(
            text(pull, "fullHash").ok_or_else(|| invalid(kind, "SOURCE_PULL_FULL_HASH"))?,
            kind,
            "SOURCE_PULL_FULL_HASH",
        )?,
        partial_root: word(
            text(pull, "partialRoot").ok_or_else(|| invalid(kind, "SOURCE_PULL_PARTIAL_ROOT"))?,
            kind,
            "SOURCE_PULL_PARTIAL_ROOT",
        )?,
        witness: witness.clone(),
    };
    let deadline =
        unsigned(pull, "deadline").ok_or_else(|| invalid(kind, "PULL_DEADLINE_MISSING"))?;
    let result = queue_hash_ladder_registration(state, registration, deadline, kind)?;
    if result == RevealQueueResult::Deferred {
        set(
            &mut route,
            "pendingSourceRegistryReveal",
            pending_witness_value(&witness, kind)?,
        )?;
        set(
            &mut route,
            "updatedAt",
            number(state.timestamp, kind, "TIMESTAMP")?,
        )?;
        collection(&mut state.cross_jurisdiction_swaps).insert(route_id.to_string(), route)?;
    }
    Ok(result)
}

/// Queue the Source Hub reveal committed by the exact signed Account
/// ProofBody. The Runtime seed stays transient; only the derived public
/// witness enters the canonical jBatch.
pub(crate) fn queue_source_hub_claim_registrations(
    state: &mut EntityStateSlice,
    counterparty: &str,
    runtime_seed: &str,
    body: &crate::j_batch::ProofBody,
    clause_evaluator: [u8; 20],
) -> Result<Vec<SourceClaim>, EntityKernelError> {
    let kind = EntityTxKind::DisputeStart;
    let local = normalized(&state.entity_id);
    let counterparty = normalized(counterparty);
    let routes = state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default();
    let mut signed_pulls = None;
    let mut claims = Vec::new();
    for (route_id, route) in routes {
        let Some(pull) = field(&route, "sourcePull").filter(|_| !terminal_route(&route)) else {
            continue;
        };
        if nested_text(&route, "source", "counterpartyEntityId").map(normalized)
            != Some(local.clone())
            || nested_text(&route, "source", "entityId").map(normalized)
                != Some(counterparty.clone())
        {
            continue;
        }
        let (ratio, _, _) = committed_fill(&route, kind)?;
        if ratio == 0 {
            continue;
        }
        let fill_ratio = u16::try_from(ratio).map_err(|_| invalid(kind, "SOURCE_CLAIM_RATIO"))?;
        if signed_pulls.is_none() {
            signed_pulls = Some(decode_signed_clauses(body, clause_evaluator, kind)?.pulls);
        }
        let signed = signed_pulls.as_deref().expect("initialized signed pulls");
        if exact_signed_pull(signed, pull, false, kind)?.is_none() {
            continue;
        }
        let deadline =
            unsigned(pull, "deadline").ok_or_else(|| invalid(kind, "PULL_DEADLINE_MISSING"))?;
        let result = if state.timestamp / 1_000 > deadline {
            RevealQueueResult::WindowExpired
        } else {
            if trim_ecmascript(runtime_seed).is_empty() {
                return Err(invalid(kind, "RUNTIME_SEED_MISSING"));
            }
            let route_hash =
                text(&route, "routeHash").ok_or_else(|| invalid(kind, "ROUTE_HASH_MISSING"))?;
            let binary = reveal_binary(&hash_ladder_proof(runtime_seed, route_hash), fill_ratio);
            let witness = salvage_witness(&binary, ratio, kind)?;
            queue_source_reveal(state, &route_id, &counterparty, witness, kind)?
        };
        claims.push(SourceClaim {
            route_id,
            fill_ratio,
            result,
        });
    }
    Ok(claims)
}

fn route_leg_counterparty(
    state: &EntityStateSlice,
    route: &CanonicalValue,
    leg: &str,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let entity = nested_text(route, leg, "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(kind, format!("{}_ENTITY_MISSING", leg.to_ascii_uppercase())))?;
    let counterparty = nested_text(route, leg, "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| {
            invalid(
                kind,
                format!("{}_COUNTERPARTY_MISSING", leg.to_ascii_uppercase()),
            )
        })?;
    if entity == local {
        Ok(Some(counterparty))
    } else if counterparty == local {
        Ok(Some(entity))
    } else {
        Ok(None)
    }
}

/// Move every waiting Source witness into the writable draft, for one Account or
/// for all. Returns how many entered it; the caller owns the broadcast.
pub(crate) fn flush_deferred_hash_ladder_reveals(
    state: &mut EntityStateSlice,
    only_account: Option<&str>,
) -> Result<usize, EntityKernelError> {
    let kind = EntityTxKind::DisputeStart;
    if state
        .j_batch_state
        .as_ref()
        .is_some_and(|batch| batch.sent_batch.is_some())
    {
        return Ok(0);
    }
    let only_account = only_account.map(normalized);
    let routes = state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default();
    let mut flushed = 0_usize;
    for (route_id, mut route) in routes {
        let Some(pending) = field(&route, "pendingSourceRegistryReveal") else {
            continue;
        };
        let witness = pending_witness(pending, kind)?;
        let Some(counterparty) = route_leg_counterparty(state, &route, "source", kind)? else {
            continue;
        };
        if only_account
            .as_ref()
            .is_some_and(|only| *only != counterparty)
        {
            continue;
        }
        remove(&mut route, "pendingSourceRegistryReveal")?;
        collection(&mut state.cross_jurisdiction_swaps).insert(route_id.clone(), route)?;
        let result = queue_source_reveal(state, &route_id, &counterparty, witness, kind)?;
        flushed += usize::from(result == RevealQueueResult::Queued);
    }
    Ok(flushed)
}

pub(crate) fn deferred_hash_ladder_reveal_count(
    state: &EntityStateSlice,
) -> Result<usize, EntityKernelError> {
    Ok(state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default()
        .iter()
        .filter(|(_, route)| field(route, "pendingSourceRegistryReveal").is_some())
        .count())
}

fn apply_salvage(
    state: &mut EntityStateSlice,
    _account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
    authority: &EntityFrameAuthority,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let route_id = text(data, "routeId")
        .ok_or_else(|| invalid(tx.kind, "ROUTE_ID_MISSING"))?
        .to_string();
    let binary = text(data, "binary").ok_or_else(|| invalid(tx.kind, "BINARY_MISSING"))?;
    let Some(CanonicalValue::Number(claim)) = field(data, "fillRatio") else {
        return Err(invalid(tx.kind, "FILL_RATIO_INVALID"));
    };
    let numeric_claim = claim
        .as_str()
        .parse::<f64>()
        .map_err(|_| invalid(tx.kind, "FILL_RATIO_INVALID"))?;
    let claimed_ratio = numeric_claim.floor();
    // Floor the untrusted numeric claim like TS before comparing it to the
    // verified uint16; negative and fractional claims must not fail unsigned
    // decoding. Nonpositive claims are ignored before route lookup;
    // oversized claims reach binary verification and the
    // mismatch status. Neither may mask owned-route corruption after lookup.
    if binary.is_empty() || claimed_ratio <= 0.0 {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j reveal port ignored for {route_id}: invalid result"),
            }],
            ..Default::default()
        });
    }
    let local = normalized(&state.entity_id);
    let Some(mut route) = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(&route_id))
        .filter(|route| {
            nested_text(route, "target", "counterpartyEntityId")
                .is_some_and(|target_user| normalized(target_user) == local)
        })
        .cloned()
    else {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j reveal port {route_id} skipped: route not owned here"),
            }],
            ..Default::default()
        });
    };
    let target_pull = field(&route, "targetPull")
        .ok_or_else(|| invalid(tx.kind, format!("TARGET_PULL_MISSING:{route_id}")))?;
    // Owned mirror corruption stays fatal even after finality, as in TS.
    if terminal_route(&route) {
        return Ok(CrossJurisdictionApplyResult::default());
    }
    if binary == "0x" {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j reveal port ignored for {route_id}: empty result"),
            }],
            ..Default::default()
        });
    }
    let binary = binary.to_lowercase();
    let target_hub = nested_text(&route, "target", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "TARGET_HUB_MISSING"))?;
    let full_hash = text(target_pull, "fullHash")
        .ok_or_else(|| invalid(tx.kind, "TARGET_PULL_FULL_HASH_MISSING"))?;
    let partial_root = text(target_pull, "partialRoot")
        .ok_or_else(|| invalid(tx.kind, "TARGET_PULL_PARTIAL_ROOT_MISSING"))?;
    // Ported peer evidence is not committed authority. Invalid binary/ratio
    // must leave the route intact, exactly like the TS salvage handler.
    let (binary, verified) = match salvage_binary::normalize(&binary).and_then(|binary| {
        xln_rscore_engine::verify_hash_ladder_binary(full_hash, partial_root, &binary)
            .map(|ratio| (binary, ratio))
    }) {
        Ok(verified) => verified,
        Err(detail) => {
            return Ok(CrossJurisdictionApplyResult {
                events: vec![EntityFrameEvent::Status {
                    message: format!(
                        "❌ Cross-j reveal port {route_id} invalid pull binary: {detail}"
                    ),
                }],
                ..Default::default()
            });
        }
    };
    if verified == 0 {
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j reveal port ignored for {route_id}: zero fill"),
            }],
            ..Default::default()
        });
    }
    // Verification returns a uint16 ratio in a u64 container, exactly
    // representable as a JS Number; the claim never enters committed state.
    if verified as f64 != claimed_ratio {
        // Integral claims already carry JS's exact rendering (including 1e+21).
        // A positive fractional Number is below 2^52, so its floor is decimal.
        let claimed_text = if claimed_ratio == numeric_claim {
            claim.as_str().to_string()
        } else {
            claimed_ratio.to_string()
        };
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!(
                    "❌ Cross-j reveal port {route_id} fill mismatch: claimed {claimed_text}, verified {verified}"
                ),
            }],
            ..Default::default()
        });
    }
    let witness = salvage_witness(&binary, verified, tx.kind)?;
    let registration = crate::j_batch::HashLadderRegistration {
        counterparty_entity: word(&target_hub, tx.kind, "TARGET_COUNTERPARTY")?,
        target_role: true,
        full_hash: word(full_hash, tx.kind, "FULL_HASH")?,
        partial_root: word(partial_root, tx.kind, "PARTIAL_ROOT")?,
        witness,
    };
    let existing = field(&route, "pendingTargetRegistryReveal")
        .and_then(|pending| unsigned(pending, "fillRatio"))
        .or_else(|| unsigned(&route, "targetRegistryFillRatio"));
    if let Some(existing) = existing.filter(|ratio| *ratio > 0) {
        if existing != verified {
            return Err(invalid(tx.kind, "J_HASH_LADDER_REGISTRATION_CONFLICT"));
        }
        return Ok(CrossJurisdictionApplyResult::default());
    }
    let jurisdiction = authority
        .config
        .jurisdiction
        .as_ref()
        .ok_or_else(|| invalid(tx.kind, "JURISDICTION_MISSING"))?;
    let name =
        text(jurisdiction, "name").ok_or_else(|| invalid(tx.kind, "JURISDICTION_NAME_MISSING"))?;
    let signer = &authority.leader_state.active_validator_id;
    let (chain, address) = parse_stack(
        nested_text(&route, "target", "jurisdiction")
            .ok_or_else(|| invalid(tx.kind, "TARGET_JURISDICTION_MISSING"))?,
        tx.kind,
    )?;
    let address: [u8; 20] = hex::decode(address.trim_start_matches("0x"))
        .map_err(|_| invalid(tx.kind, "DEPOSITORY"))?
        .try_into()
        .map_err(|_| invalid(tx.kind, "DEPOSITORY"))?;
    let entity_id = word(&local, tx.kind, "BENEFICIARY")?;
    let reveal_hash = crate::j_batch::hash_target_reveal(chain, address, entity_id, &registration);
    set(
        &mut route,
        "pendingTargetRegistryReveal",
        pending_witness_value(&registration.witness, tx.kind)?,
    )?;
    collection(&mut state.cross_jurisdiction_swaps).insert(route_id.clone(), route)?;
    Ok(CrossJurisdictionApplyResult {
        j_outputs: vec![crate::EntityJOutput::TargetReveal {
            jurisdiction_name: name.into(),
            entity_id,
            registration,
            reveal_hash,
            signer_id: signer.clone(),
            timestamp: state.timestamp,
        }],
        hashes_to_sign: vec![crate::HashToSign {
            hash: format!("0x{}", hex::encode(reveal_hash)),
            kind: crate::HashType::HashLadderReveal,
            context: format!("targetReveal:{route_id}"),
        }],
        ..Default::default()
    })
}

fn queue_target_close(
    route: &CanonicalValue,
    binary: &str,
    proof: &CanonicalValue,
    description: String,
    kind: EntityTxKind,
) -> Result<LocalEntityOutput, EntityKernelError> {
    let target_hub = nested_text(route, "target", "entityId")
        .ok_or_else(|| invalid(kind, "TARGET_HUB_MISSING"))?;
    let target_user = nested_text(route, "target", "counterpartyEntityId")
        .ok_or_else(|| invalid(kind, "TARGET_USER_MISSING"))?;
    let target_pull =
        field(route, "targetPull").ok_or_else(|| invalid(kind, "TARGET_PULL_MISSING"))?;
    let target_pull_id = text(target_pull, "pullId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "TARGET_PULL_ID_MISSING"))?;
    routed_for_route(
        route,
        target_hub,
        vec![projected(
            EntityTxKind::CrossPullClose,
            CanonicalValue::Object(vec![
                ("counterpartyEntityId".into(), string(target_user)),
                ("pullId".into(), string(target_pull_id)),
                ("binary".into(), string(binary)),
                ("proof".into(), proof.clone()),
                ("route".into(), route.clone()),
                ("description".into(), string(description)),
            ]),
        )?],
        kind,
    )
}

fn apply_clear_request(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let order_id = text(data, "orderId").unwrap_or_default().to_string();
    let mut route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|values| values.get(&order_id))
        .cloned()
        .ok_or_else(|| rejected(tx.kind, format!("ROUTE_MISSING:{order_id}")))?;
    let cancel_remainder = matches!(
        field(data, "cancelRemainder"),
        Some(CanonicalValue::Bool(true))
    );
    let status_only = |message: String| CrossJurisdictionApplyResult {
        events: vec![EntityFrameEvent::Status { message }],
        ..CrossJurisdictionApplyResult::default()
    };
    if terminal_route(&route) {
        // A replayed cancel or a late sweep after the close: nothing left to decide.
        return Ok(status_only(format!(
            "🌉 Cross-j clear {order_id} ignored: route {}",
            text(&route, "status").unwrap_or("")
        )));
    }
    let local = normalized(&state.entity_id);
    let source_user = nested_text(&route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "SOURCE_USER_MISSING"))?;
    let source_hub = nested_text(&route, "source", "counterpartyEntityId")
        .map(normalized)
        .ok_or_else(|| invalid(tx.kind, "SOURCE_HUB_MISSING"))?;
    if local != source_hub {
        if local != source_user {
            return Err(invalid(
                tx.kind,
                format!("SOURCE_PARTICIPANT_REQUIRED:{order_id}:{local}"),
            ));
        }
        let view = account_views
            .get(&source_hub)
            .ok_or_else(|| invalid(tx.kind, format!("ACCOUNT_VIEW_MISSING:{source_hub}")))?;
        if view
            .swap_offers
            .get(&order_id)
            .and_then(|offer| offer.cross_jurisdiction.as_ref())
            .is_none()
        {
            return Err(invalid(tx.kind, format!("SOURCE_OFFER_MISSING:{order_id}")));
        }
        if !cancel_remainder && committed_fill_amounts(&route, tx.kind)?.0 == 0 {
            return Ok(status_only(format!(
                "🌉 Cross-j clear {order_id} ignored: no pending fill"
            )));
        }
        set(&mut route, "status", string("clear_requested"))?;
        set(
            &mut route,
            "updatedAt",
            number(state.timestamp, tx.kind, "TIMESTAMP")?,
        )?;
        set(
            &mut route,
            "pendingClearRequestedAt",
            number(state.timestamp, tx.kind, "TIMESTAMP")?,
        )?;
        set(
            &mut route,
            "clearingPolicy",
            string(if cancel_remainder {
                "cancel_and_clear"
            } else {
                "manual"
            }),
        )?;
        collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), route)?;
        return Ok(CrossJurisdictionApplyResult {
            proposal_work: vec![AccountProposalWork {
                account_id: source_hub,
                txs: vec![AccountTx::SwapCancelRequest {
                    offer_id: order_id.clone(),
                }],
            }],
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j clear {order_id} queued through source Account"),
            }],
            ..CrossJurisdictionApplyResult::default()
        });
    }

    if field(&route, "sourcePull").is_none() || field(&route, "targetPull").is_none() {
        // A user can cancel before proposer materialization. No pull exists to
        // clear; only a later status missing pulls is committed corruption.
        if text(&route, "status") == Some("intent") {
            return Err(rejected(
                tx.kind,
                format!("CROSS_J_CLEAR_INTENT_UNMATERIALIZED:{order_id}"),
            ));
        }
        return Err(invalid(
            tx.kind,
            format!("CROSS_J_CLEAR_CORRUPT_ROUTE:{order_id}"),
        ));
    }
    if text(&route, "status") == Some("clearing") {
        // The paired close is already queued; a later cancel or removal ACK has
        // nothing left to decide.
        return Ok(CrossJurisdictionApplyResult {
            events: vec![EntityFrameEvent::Status {
                message: format!("🌉 Cross-j clear {order_id} ignored: close already queued"),
            }],
            ..CrossJurisdictionApplyResult::default()
        });
    }
    let (ratio, _, _) = committed_fill_amounts(&route, tx.kind)?;
    let view = account_views.get(&source_user);
    // The user-side Account offer stays open until the pull close deletes it;
    // only a still-resting local book row has to leave before the reveal.
    let mut prelude = CrossJurisdictionApplyResult::default();
    if view.is_some()
        && state.orderbook.as_ref().is_some_and(|orderbook| {
            orderbook
                .pair_by_order
                .contains_key(&format!("{source_user}:{order_id}"))
        })
    {
        prelude.orderbook_deltas.push(SameJOutputDelta::Remove {
            account_id: source_user.clone(),
            offer_id: order_id.clone(),
        });
        prelude.events.push(EntityFrameEvent::Status {
            message: format!("🌉 Cross-j clear {order_id} removed live book order"),
        });
    }
    let tail = (|| -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
        let source_pull_id = field(&route, "sourcePull")
            .and_then(|pull| text(pull, "pullId"))
            .filter(|value| !value.is_empty())
            .ok_or_else(|| invalid(tx.kind, "SOURCE_PULL_ID_MISSING"))?
            .to_string();
        if ratio == 0 {
            // An inactive or disputed source Account cannot process off-chain `cross_pull_close`;
            // defer here and let the L1 dispute settle the pull instead of queuing a dead tx.
            if let Some(account) = view
                && !account.active
            {
                let tail = &source_user[source_user.len().saturating_sub(4)..];
                return Ok(status_only(format!(
                    "🌉 Cross-j clear {order_id} deferred: source Account {tail} is not active"
                )));
            }
            if !cancel_remainder {
                return Ok(status_only(format!(
                    "🌉 Cross-j clear {order_id} ignored: no pending fill"
                )));
            }
            if view.is_none_or(|account| !account.pulls.contains_key(&source_pull_id)) {
                return Ok(status_only(format!(
                    "🌉 Cross-j clear {order_id} waiting for source close proof"
                )));
            }
            let proof = build_close_proof(&route, "0x", tx.kind)?;
            set(&mut route, "sourceCloseProof", proof.clone())?;
            set(&mut route, "status", string("clearing"))?;
            set(
                &mut route,
                "updatedAt",
                number(state.timestamp, tx.kind, "TIMESTAMP")?,
            )?;
            // TS builds the paired target close from the route before recording
            // the local clear request policy on the stored mirror.
            let target = queue_target_close(
                &route,
                "0x",
                &proof,
                format!("Cross-j {order_id} paired pure-cancel target close"),
                tx.kind,
            )?;
            set(
                &mut route,
                "pendingClearRequestedAt",
                number(state.timestamp, tx.kind, "TIMESTAMP")?,
            )?;
            set(&mut route, "clearingPolicy", string("cancel_and_clear"))?;
            collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), route)?;
            return Ok(CrossJurisdictionApplyResult {
                outputs: vec![target, LocalEntityOutput::non_mutating_wake(local)],
                proposal_work: vec![AccountProposalWork {
                    account_id: source_user,
                    txs: vec![AccountTx::CrossPullClose {
                        data: CanonicalValue::Object(vec![
                            ("pullId".into(), string(source_pull_id)),
                            ("binary".into(), string("0x")),
                            ("proof".into(), proof),
                        ]),
                    }],
                }],
                events: vec![EntityFrameEvent::Status {
                    message: format!(
                        "🌉 Cross-j clear {order_id} queued atomic Hub pure-cancel close"
                    ),
                }],
                ..CrossJurisdictionApplyResult::default()
            });
        }
        // Only a filled order needs a timely reveal. A pure cancel pays nobody.
        if view.as_ref().is_none_or(|v| v.active) && source_claim_due(&route, state.timestamp) {
            return Ok(status_only(format!(
                "🌉 Cross-j clear {order_id} ignored: the fill is claimed on the source chain"
            )));
        }
        let Some(view) = view else {
            return Ok(status_only(format!(
                "❌ Cross-j clear {order_id} blocked: no source account with {source_user}"
            )));
        };
        let can_register_on_chain_reveal = view.dispute.as_ref().is_some_and(|dispute| {
            dispute.status == "disputed" && dispute.active_dispute.is_some()
        }) && ratio > 0
            && field(&route, "sourcePull").is_some_and(|pull| {
                unsigned(pull, "deadline")
                    .is_some_and(|deadline| state.timestamp / 1_000 <= deadline)
            })
            && field(&route, "sourceRegistryFillRatio").is_none()
            && field(&route, "pendingSourceRegistryReveal").is_none();
        if !view.active && !can_register_on_chain_reveal {
            // Never disclose the hash-ladder binary through cross_pull_close while
            // the source Account is frozen/disputed; the on-chain dispute owns it.
            let tail = &source_user[source_user.len().saturating_sub(4)..];
            return Ok(CrossJurisdictionApplyResult {
                events: vec![EntityFrameEvent::Status {
                    message: format!(
                        "🌉 Cross-j clear {order_id} deferred: source Account {tail} is not active"
                    ),
                }],
                ..CrossJurisdictionApplyResult::default()
            });
        }
        if !view.pulls.contains_key(&source_pull_id) {
            return Ok(status_only(format!(
                "🌉 Cross-j clear {order_id} ignored: source pull already closed"
            )));
        }
        if view.pending_cross_pull_close_ids.contains(&source_pull_id) {
            return Ok(status_only(format!(
                "🌉 Cross-j clear {order_id} ignored: source pull close already queued"
            )));
        }
        set(&mut route, "status", string("clear_requested"))?;
        set(
            &mut route,
            "updatedAt",
            number(state.timestamp, tx.kind, "TIMESTAMP")?,
        )?;
        set(
            &mut route,
            "pendingClearRequestedAt",
            number(state.timestamp, tx.kind, "TIMESTAMP")?,
        )?;
        set(
            &mut route,
            "clearingPolicy",
            string(if cancel_remainder || ratio < 65_535 {
                "cancel_and_clear"
            } else {
                "full_fill"
            }),
        )?;
        collection(&mut state.cross_jurisdiction_swaps).insert(order_id.clone(), route)?;
        Ok(CrossJurisdictionApplyResult {
            outputs: vec![LocalEntityOutput::non_mutating_wake(local)],
            events: vec![EntityFrameEvent::Status {
                message: format!(
                    "🌉 Cross-j clear {order_id} awaiting proposer reveal ratio={ratio}/65535"
                ),
            }],
            ..CrossJurisdictionApplyResult::default()
        })
    })()?;
    extend_cross_jurisdiction_result(&mut prelude, tail);
    Ok(prelude)
}

fn extend_cross_jurisdiction_result(
    target: &mut CrossJurisdictionApplyResult,
    next: CrossJurisdictionApplyResult,
) {
    target.j_outputs.extend(next.j_outputs);
    target.hashes_to_sign.extend(next.hashes_to_sign);
    target.outputs.extend(next.outputs);
    target.proposal_work.extend(next.proposal_work);
    target.events.extend(next.events);
    target.orderbook_deltas.extend(next.orderbook_deltas);
    target
        .account_envelope_mutations
        .extend(next.account_envelope_mutations);
}

fn apply_orderbook_sweep(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let local = normalized(&state.entity_id);
    let routes = state
        .cross_jurisdiction_swaps
        .as_ref()
        .map(EntityCanonicalCollection::text_entries)
        .transpose()?
        .unwrap_or_default();
    let mut combined = CrossJurisdictionApplyResult::default();
    let mut expired_routes = 0_u64;
    let mut closed_offers = 0_u64;
    let mut waiting_routes = 0_u64;
    for (order_id, route) in routes {
        if terminal_route(&route) {
            continue;
        }
        if !route_runtime_expired(&route, state.timestamp) {
            waiting_routes += 1;
            continue;
        }
        expired_routes += 1;
        let source_hub = nested_text(&route, "source", "counterpartyEntityId")
            .map(normalized)
            .ok_or_else(|| {
                invalid(
                    EntityTxKind::OrderbookSweepCrossJurisdiction,
                    format!("SOURCE_HUB_MISSING:{order_id}"),
                )
            })?;
        if source_hub != local {
            waiting_routes += 1;
            continue;
        }
        // An unmaterialized intent (no pulls) holds no book order or lock:
        // nothing to clear (TS sweep). Still counted as expired above.
        if field(&route, "sourcePull").is_none() || field(&route, "targetPull").is_none() {
            continue;
        }
        let clear = projected(
            EntityTxKind::RequestCrossJurisdictionClear,
            CanonicalValue::Object(vec![
                ("orderId".into(), string(order_id)),
                ("cancelRemainder".into(), CanonicalValue::Bool(true)),
            ]),
        )?;
        let cleared = apply_clear_request(state, account_views, &clear)?;
        if cleared.proposal_work.iter().any(|work| {
            work.txs
                .iter()
                .any(|tx| matches!(tx, AccountTx::CrossPullClose { .. }))
        }) {
            closed_offers += 1;
        }
        extend_cross_jurisdiction_result(&mut combined, cleared);
    }
    let reason = tx
        .frame_data()
        .and_then(|data| text(data, "reason"))
        .filter(|reason| !reason.is_empty());
    let suffix = reason.map_or_else(String::new, |reason| format!(": {reason}"));
    combined.events.push(EntityFrameEvent::Status {
        message: format!(
            "🌉 Cross-j orderbook sweep{suffix} expired={expired_routes} closedOffers={closed_offers} waiting={waiting_routes}"
        ),
    });
    Ok(combined)
}

pub(crate) fn exact_fill(
    value: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(BigInt, BigInt, u64), EntityKernelError> {
    let numerator = bigint(value, "fillNumerator")
        .ok_or_else(|| invalid(kind, "EXACT_FILL_NUMERATOR_MISSING"))?;
    let denominator = bigint(value, "fillDenominator")
        .ok_or_else(|| invalid(kind, "EXACT_FILL_DENOMINATOR_MISSING"))?;
    if numerator.sign() == Sign::Minus || denominator <= BigInt::from(0) || numerator > denominator
    {
        return Err(invalid(
            kind,
            format!("EXACT_FILL_RATIO_INVALID:{numerator}:{denominator}"),
        ));
    }
    let ratio_big = if numerator == BigInt::from(0) {
        BigInt::from(0)
    } else if numerator >= denominator {
        BigInt::from(65_535_u32)
    } else {
        (&numerator * BigInt::from(65_535_u32) + &denominator - BigInt::from(1)) / &denominator
    };
    let ratio = u64::try_from(ratio_big).map_err(|_| invalid(kind, "EXACT_FILL_RATIO_U16"))?;
    if let Some(coarse) = unsigned(value, "cumulativeFillRatio")
        && coarse.min(65_535) != ratio
    {
        return Err(invalid(
            kind,
            format!("COARSE_EXACT_RATIO_MISMATCH:{coarse}:{ratio}"),
        ));
    }
    Ok((numerator, denominator, ratio))
}

fn scaled_amount(total: &BigInt, numerator: &BigInt, denominator: &BigInt) -> BigInt {
    if numerator >= denominator {
        total.clone()
    } else {
        total * numerator / denominator
    }
}

/// TS `exactFillRatioToUint16`: the smallest uint16 whose floor projection of
/// `denominator` reaches `numerator`.
pub(super) fn exact_fill_ratio_to_u16(numerator: &BigInt, denominator: &BigInt) -> u64 {
    const MAX: u64 = 65_535;
    if numerator <= &BigInt::from(0) {
        return 0;
    }
    if numerator >= denominator {
        return MAX;
    }
    let max = BigInt::from(MAX);
    let mut coarse =
        u64::try_from((numerator * &max + denominator - BigInt::from(1)) / denominator)
            .unwrap_or(MAX)
            .min(MAX);
    while coarse > 0 && (denominator * BigInt::from(coarse - 1)) / &max >= *numerator {
        coarse -= 1;
    }
    while coarse < MAX && (denominator * BigInt::from(coarse)) / &max < *numerator {
        coarse += 1;
    }
    coarse
}

/// TS computeCrossJurisdictionFillPlan. Every execution advances the sequence.
/// The ladder advances only when both rounded claims increase.
pub(crate) fn build_cross_jurisdiction_book_fill(
    offer_id: &str,
    route: CanonicalValue,
    market: &CrossJurisdictionMarket,
    execution_source_amount: &BigInt,
    execution_target_amount: &BigInt,
    cancel_remainder: bool,
) -> Result<CrossJurisdictionBookFill, EntityKernelError> {
    let kind = EntityTxKind::CrossJurisdictionFillNotice;
    if execution_source_amount.sign() != Sign::Plus || execution_target_amount.sign() != Sign::Plus
    {
        return Err(invalid(kind, "CROSS_J_FILL_EXECUTION_NON_POSITIVE"));
    }
    let next_source = &market.executed_source + execution_source_amount;
    let next_target = &market.executed_target + execution_target_amount;
    if next_source > market.source_total || next_target > market.target_total {
        return Err(invalid(
            kind,
            format!(
                "CROSS_J_EXECUTION_EXCEEDS_ROUTE:order={offer_id}:source={}+{}/{}:target={}+{}/{}",
                market.executed_source,
                execution_source_amount,
                market.source_total,
                market.executed_target,
                execution_target_amount,
                market.target_total,
            ),
        ));
    }
    let ratio = exact_fill_ratio_to_u16(&next_target, &market.target_total);
    let numerator = BigInt::from(ratio);
    let denominator = BigInt::from(65_535u64);
    let stepped = ratio > market.previous_fill_ratio
        && scaled_amount(&market.source_total, &numerator, &denominator) > market.filled_source
        && scaled_amount(&market.target_total, &numerator, &denominator) > market.filled_target;
    let fill_ratio = if stepped {
        ratio
    } else {
        market.previous_fill_ratio
    };

    // Dust depends on the reserved remainder (max of executed and rounded claim),
    // matching `cross_jurisdiction_market` so no unexecutable stub stays open.
    let projected_source = scaled_amount(&market.source_total, &numerator, &denominator);
    let projected_target = scaled_amount(&market.target_total, &numerator, &denominator);
    let (eff_source, eff_target) = if stepped {
        (
            (&projected_source).max(&next_source),
            (&projected_target).max(&next_target),
        )
    } else {
        (
            (&market.filled_source).max(&next_source),
            (&market.filled_target).max(&next_target),
        )
    };
    let source_left = (&market.source_total - eff_source).max(BigInt::from(0));
    let target_left = (&market.target_total - eff_target).max(BigInt::from(0));
    let (base, quote) = match market.side {
        Side::Ask => (source_left, target_left),
        Side::Bid => (target_left, source_left),
    };
    let cancel_remainder = cancel_remainder
        || ((!stepped || ratio < 65_535)
            && crate::swapbook::cross_executable_qty_lots(market, &base, &quote)?
                == BigInt::from(0));
    let fill_seq = unsigned(&route, "fillSeq").unwrap_or(0).saturating_add(1);
    let mut fields = vec![("orderId".into(), string(offer_id))];
    if let Some(route_hash) = text(&route, "routeHash").filter(|value| !value.is_empty()) {
        fields.push(("routeHash".into(), string(route_hash)));
    }
    fields.extend([
        ("fillSeq".into(), number(fill_seq, kind, "FILL_SEQ")?),
        (
            "cumulativeFillRatio".into(),
            number(fill_ratio, kind, "FILL_RATIO")?,
        ),
        (
            "cancelRemainder".into(),
            CanonicalValue::Bool(cancel_remainder),
        ),
        (
            "cumulativeExecutionSourceAmount".into(),
            CanonicalValue::BigInt(next_source),
        ),
        (
            "cumulativeExecutionTargetAmount".into(),
            CanonicalValue::BigInt(next_target),
        ),
    ]);
    Ok(CrossJurisdictionBookFill {
        route,
        data: CanonicalValue::Object(fields),
    })
}

/// TS getCrossJurisdictionCommittedFillAmounts checks explicit claims even
/// when the proof ratio alone would default to zero.
fn committed_fill_amounts(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(u64, BigInt, BigInt), EntityKernelError> {
    let fill = committed_fill(route, kind)?;
    if field(route, "fillNumerator").is_none() {
        for name in [
            "filledSourceAmount",
            "filledTargetAmount",
            "sourceClaimed",
            "targetClaimed",
        ] {
            if bigint(route, name).is_some_and(|amount| amount.sign() != Sign::NoSign) {
                return Err(invalid(kind, "EXACT_FILL_RATIO_REQUIRED"));
            }
        }
    }
    Ok(fill)
}

fn committed_fill(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(u64, BigInt, BigInt), EntityKernelError> {
    let has_numerator = field(route, "fillNumerator").is_some();
    let has_denominator = field(route, "fillDenominator").is_some();
    if !has_numerator && !has_denominator {
        if unsigned(route, "cumulativeFillRatio").unwrap_or(0) > 0
            || unsigned(route, "claimedRatio").unwrap_or(0) > 0
        {
            return Err(invalid(kind, "EXACT_FILL_RATIO_REQUIRED"));
        }
        return Ok((0, BigInt::from(0), BigInt::from(0)));
    }
    let (numerator, denominator, ratio) = exact_fill(route, kind)?;
    for name in ["cumulativeFillRatio", "claimedRatio"] {
        if let Some(coarse) = unsigned(route, name)
            && coarse.min(65_535) != ratio
        {
            return Err(invalid(
                kind,
                format!("COARSE_EXACT_RATIO_MISMATCH:{name}:{coarse}:{ratio}"),
            ));
        }
    }
    let source = field(route, "source").ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
    let target = field(route, "target").ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
    let source_amount = required_bigint(source, "amount", kind)?;
    let target_amount = required_bigint(target, "amount", kind)?;
    let filled_source = scaled_amount(&source_amount, &numerator, &denominator);
    let filled_target = scaled_amount(&target_amount, &numerator, &denominator);
    for (name, expected) in [
        ("filledSourceAmount", &filled_source),
        ("sourceClaimed", &filled_source),
        ("filledTargetAmount", &filled_target),
        ("targetClaimed", &filled_target),
    ] {
        if let Some(actual) = bigint(route, name)
            && &actual != expected
        {
            return Err(invalid(
                kind,
                format!("COMMITTED_AMOUNT_MISMATCH:{name}:{actual}:{expected}"),
            ));
        }
    }
    Ok((ratio, filled_source, filled_target))
}

fn ten_pow(decimals: u32) -> BigInt {
    BigInt::from(10_u8).pow(decimals)
}

pub(crate) fn cross_jurisdiction_market(
    route: &CanonicalValue,
) -> Result<CrossJurisdictionMarket, EntityKernelError> {
    let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    let canonical = canonical_route(route, kind)?;
    let (_, pair_id) = canonical_book_and_venue(&canonical, kind)?;
    let source = field(&canonical, "source").ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
    let target = field(&canonical, "target").ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
    let source_token = required_u32(source, "tokenId", kind)?;
    let target_token = required_u32(target, "tokenId", kind)?;
    let source_j =
        text(source, "jurisdiction").ok_or_else(|| invalid(kind, "SOURCE_JURISDICTION"))?;
    let target_j =
        text(target, "jurisdiction").ok_or_else(|| invalid(kind, "TARGET_JURISDICTION"))?;
    let source_stack = parse_stack(source_j, kind)?;
    let target_stack = parse_stack(target_j, kind)?;
    let (source_key, target_key, source_is_base) =
        canonical_market_assets(&source_stack, source_token, &target_stack, target_token);
    let source_total = required_bigint(source, "amount", kind)?;
    let target_total = required_bigint(target, "amount", kind)?;
    let (previous_fill_ratio, filled_source, filled_target) =
        committed_fill_amounts(&canonical, kind)?;
    // TS getCrossJurisdictionRouteRemainingAmounts reserves both executed
    // liquidity and the rounded claims. Only execution feeds the next fill.
    let executed_source =
        bigint(&canonical, "executionSourceAmount").unwrap_or_else(|| filled_source.clone());
    let executed_target =
        bigint(&canonical, "executionTargetAmount").unwrap_or_else(|| filled_target.clone());
    let source_remaining = &source_total - (&filled_source).max(&executed_source);
    let target_remaining = &target_total - (&filled_target).max(&executed_target);
    if source_remaining <= BigInt::from(0) || target_remaining <= BigInt::from(0) {
        return Err(invalid(kind, "CROSS_J_ROUTE_REMAINDER_EMPTY"));
    }
    let (side, base_token_id, quote_token_id, base_amount, quote_amount) = if source_is_base {
        (
            Side::Ask,
            source_token,
            target_token,
            source_remaining,
            target_remaining,
        )
    } else {
        (
            Side::Bid,
            target_token,
            source_token,
            target_remaining,
            source_remaining,
        )
    };
    let dimensions = PairDimensions {
        base_token_decimals: crate::canonical_token_decimals(base_token_id)
            .ok_or_else(|| invalid(kind, "BASE_TOKEN_METADATA_MISSING"))?,
        quote_token_decimals: crate::canonical_token_decimals(quote_token_id)
            .ok_or_else(|| invalid(kind, "QUOTE_TOKEN_METADATA_MISSING"))?,
    };
    let (policy, _) = crate::canonical_pair_policy(base_token_id, quote_token_id, dimensions);
    let step = BigInt::from(policy.price_step_ticks.max(1));
    // Separately rounded partial claims must not change the original limit price.
    let price_base = if source_is_base {
        &source_total
    } else {
        &target_total
    };
    let price_quote = if source_is_base {
        &target_total
    } else {
        &source_total
    };
    let numerator =
        price_quote * ten_pow(dimensions.base_token_decimals) * BigInt::from(10_000_u32);
    let denominator = price_base * ten_pow(dimensions.quote_token_decimals);
    let mut price_ticks = &numerator / &denominator;
    if side == Side::Ask {
        if &numerator % &denominator != BigInt::from(0) {
            price_ticks += 1;
        }
        price_ticks = (&price_ticks + &step - BigInt::from(1)) / &step * &step;
    } else {
        price_ticks = &price_ticks / &step * &step;
    }
    if price_ticks <= BigInt::from(0) {
        return Err(invalid(kind, "CROSS_J_PRICE_INVALID"));
    }
    Ok(CrossJurisdictionMarket {
        book_owner: route_book_owner(&canonical),
        source_asset_key: source_key,
        target_asset_key: target_key,
        pair_id,
        side,
        dimensions,
        base_token_id,
        quote_token_id,
        base_amount,
        quote_amount,
        price_ticks,
        maker_id: text(&canonical, "makerEntityId")
            .map(normalized)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| invalid(kind, "MAKER_ENTITY_MISSING"))?,
        source_total,
        target_total,
        filled_source,
        filled_target,
        executed_source,
        executed_target,
        previous_fill_ratio,
    })
}

pub(crate) fn cross_jurisdiction_working_offer(
    route: &CanonicalValue,
) -> Result<(String, SameJOffer), EntityKernelError> {
    let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
    let market = cross_jurisdiction_market(route)?;
    let source = field(route, "source").ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
    let target = field(route, "target").ok_or_else(|| invalid(kind, "TARGET_MISSING"))?;
    let source_entity = text(source, "entityId")
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "SOURCE_ENTITY_MISSING"))?;
    let source_hub = text(source, "counterpartyEntityId")
        .map(normalized)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(kind, "SOURCE_HUB_MISSING"))?;
    let source_token = required_u32(source, "tokenId", kind)?;
    let target_token = required_u32(target, "tokenId", kind)?;
    let offer_id = route_order_id(kind, route)?.to_string();
    let (give_amount, want_amount) = match market.side {
        Side::Ask => (market.base_amount, market.quote_amount),
        Side::Bid => (market.quote_amount, market.base_amount),
    };
    Ok((
        source_entity.clone(),
        SameJOffer {
            offer_id,
            left_entity: source_entity,
            right_entity: source_hub,
            give_token_id: source_token,
            give_token_decimals: crate::canonical_token_decimals(source_token)
                .ok_or_else(|| invalid(kind, "GIVE_TOKEN_METADATA_MISSING"))?,
            give_amount: give_amount.clone(),
            want_token_id: target_token,
            want_token_decimals: crate::canonical_token_decimals(target_token)
                .ok_or_else(|| invalid(kind, "WANT_TOKEN_METADATA_MISSING"))?,
            want_amount: want_amount.clone(),
            max_fee: BigInt::from(0),
            min_net_receive: want_amount.clone(),
            price_ticks: market.price_ticks,
            time_in_force: Some(0),
            maker_is_left: true,
            created_height: 0,
            quantized_give: give_amount,
            quantized_want: want_amount,
            cross_jurisdiction: Some(route.clone()),
        },
    ))
}

fn canonical_bool(value: &CanonicalValue, name: &str) -> bool {
    matches!(field(value, name), Some(CanonicalValue::Bool(true)))
}

/// Hub-internal fill progress delivered from the canonical book owner to the
/// source Hub (sibling Entities of one Runtime). The source Hub owns the ladder
/// seed, so it alone decides when the order is terminal and asks its proposer
/// for the reveal. Users learn the outcome from the pull close.
fn apply_fill_notice(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let data = tx
        .frame_data()
        .ok_or_else(|| invalid(tx.kind, "DATA_MISSING"))?;
    let order_id = text(data, "orderId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(tx.kind, "ORDER_ID_MISSING"))?
        .to_string();
    let seq = unsigned(data, "fillSeq").ok_or_else(|| invalid(tx.kind, "FILL_SEQ_MISSING"))?;
    let ratio = unsigned(data, "cumulativeFillRatio")
        .ok_or_else(|| invalid(tx.kind, "FILL_RATIO_MISSING"))?;
    let applied =
        committed::apply_source_hub_fill_progress(state, Some(account_views), data, tx.kind)?;
    let message = if applied.is_some() {
        format!("🌉 Cross-j fill notice {order_id} applied {ratio}")
    } else {
        format!("🌉 Cross-j fill notice {order_id} duplicate seq {seq}")
    };
    let mut result = applied.unwrap_or_default();
    result.events.push(EntityFrameEvent::Status { message });
    Ok(result)
}

/// Apply one ordered list of cross-j Entity transactions. Each accepted input
/// mutates the one radix-owned state and appends outputs in input order.
pub fn apply_cross_jurisdiction_entity_txs(
    state: &mut EntityStateSlice,
    account_views: &std::collections::BTreeMap<
        String,
        crate::local_financial::LocalAccountFinancialView,
    >,
    txs: &[CanonicalEntityTx],
    admitted_signer_id: Option<&str>,
    authority: &EntityFrameAuthority,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let mut combined = CrossJurisdictionApplyResult::default();
    for tx in txs {
        match tx.kind {
            EntityTxKind::OrderbookSweepCrossJurisdiction => {}
            EntityTxKind::PrepareCrossJurisdictionSwap
            | EntityTxKind::RegisterCrossJurisdictionSwap => {
                if let Some(message) = setup::opening_refusal(state, tx, authority)? {
                    combined.events.push(EntityFrameEvent::Status { message });
                    continue;
                }
            }
            _ => {}
        }
        validate_materialize_proposer(tx, admitted_signer_id, authority)?;
        let result = match tx.kind {
            EntityTxKind::AdmitCrossJurisdictionBookOrder => {
                let mut applied = apply_admit(state, tx)?;
                // The admission stands, but a frozen Account cannot settle a fill.
                applied.orderbook_deltas.retain(|delta| match delta {
                    SameJOutputDelta::Upsert { account_id, .. } => {
                        account_views.get(account_id).is_none_or(|view| view.active)
                    }
                    _ => true,
                });
                applied
            }
            EntityTxKind::PrepareCrossJurisdictionSwap => {
                setup::apply_prepare(state, account_views, tx)?
            }
            EntityTxKind::MaterializeCrossJurisdictionSwap => apply_materialize_swap(state, tx)?,
            EntityTxKind::MaterializeCrossJurisdictionClear => {
                apply_materialize_clear(state, account_views, tx)?
            }
            EntityTxKind::RegisterCrossJurisdictionSwap => {
                apply_register(state, account_views, tx)?
            }
            EntityTxKind::CrossPullClose => apply_cross_pull_close(state, tx)?,
            EntityTxKind::CrossJurisdictionSalvage => {
                apply_salvage(state, account_views, tx, authority)?
            }
            EntityTxKind::RequestCrossJurisdictionClear => {
                apply_clear_request(state, account_views, tx)?
            }
            EntityTxKind::OrderbookSweepCrossJurisdiction => {
                apply_orderbook_sweep(state, account_views, tx)?
            }
            EntityTxKind::CrossJurisdictionFillNotice => {
                apply_fill_notice(state, account_views, tx)?
            }
            EntityTxKind::RemoveCrossJurisdictionBookOrder => apply_remove_book_order(state, tx)?,
            EntityTxKind::CrossJurisdictionBookOrderRemoved => {
                apply_book_order_removed(state, account_views, tx)?
            }
            other => return Err(invalid(other, "HANDLER_NOT_IMPLEMENTED")),
        };
        extend_cross_jurisdiction_result(&mut combined, result);
    }
    Ok(combined)
}

#[cfg(test)]
mod tests {
    mod review_counterexamples;
    mod sub_step;
    use super::*;

    #[test]
    fn target_port_bypasses_pending_batch_at_1149() {
        let kind = EntityTxKind::CrossJurisdictionSalvage;
        let user = format!("0x{}", "44".repeat(32));
        let hub = format!("0x{}", "33".repeat(32));
        let mut raw = route("resting", false);
        let mut target = field(&raw, "target").unwrap().clone();
        set(&mut target, "entityId", string(&hub)).unwrap();
        set(&mut target, "counterpartyEntityId", string(&user)).unwrap();
        set(&mut raw, "target", target).unwrap();
        set(
            &mut raw,
            "expiresAt",
            number(1_000_000, kind, "EXPIRY").unwrap(),
        )
        .unwrap();
        let prepared = prepared_route(&raw, "pending-batch", 1000).unwrap();
        let proof = hash_ladder_proof("pending-batch", text(&prepared, "routeHash").unwrap());
        let binary = reveal_binary(&proof, 65535);
        let mut state = EntityStateSlice::empty(user, 1_149_000);
        collection(&mut state.cross_jurisdiction_swaps)
            .insert("order-1".into(), prepared)
            .unwrap();
        let batch = crate::j_batch::JBatch::default();
        state.j_batch_state = Some(crate::JBatchState {
            sent_batch: Some(crate::j_batch::SentJBatch {
                batch,
                batch_hash: [1; 32],
                encoded_batch: Vec::new(),
                entity_nonce: 1,
                first_submitted_at: 1_148_000,
                last_submitted_at: 1_148_000,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            ..Default::default()
        });
        let before = state.j_batch_state.clone();
        let tx = CanonicalEntityTx::from_frame_projection(
            kind,
            obj(vec![
                ("routeId", string("order-1")),
                ("binary", string(&binary)),
                ("fillRatio", number(65535, kind, "RATIO").unwrap()),
            ]),
        )
        .unwrap();
        let mut authority = authority(
            "target-signer",
            2,
            "0x2222222222222222222222222222222222222222",
        );
        set(
            authority.config.jurisdiction.as_mut().unwrap(),
            "name",
            string("Target"),
        )
        .unwrap();
        authority
            .config
            .validators
            .insert(0, "previous-signer".into());
        let result = apply_salvage(&mut state, &BTreeMap::new(), &tx, &authority).unwrap();
        assert!(
            matches!(&result.j_outputs[..], [crate::EntityJOutput::TargetReveal { signer_id, .. }] if signer_id == "target-signer")
        );
        assert_eq!(result.hashes_to_sign.len(), 1);
        assert_eq!(state.j_batch_state, before);
        assert!(result.outputs.is_empty());
    }

    #[test]
    fn absolute_deadline_admission_rejects_missing_and_reversed_authority() {
        let kind = EntityTxKind::PrepareCrossJurisdictionSwap;
        let mut missing = route("intent", false);
        remove(&mut missing, "expiresAt").unwrap();
        assert!(canonical_route(&missing, kind).is_err());
        let mut prepared =
            prepared_route(&route("intent", false), "deadline-vector", 1000).unwrap();
        let mut target = field(&prepared, "targetPull").unwrap().clone();
        set(
            &mut target,
            "deadline",
            number(61 + 3_600 + 3_599, kind, "DEADLINE").unwrap(),
        )
        .unwrap();
        set(&mut prepared, "targetPull", target).unwrap();
        assert!(canonical_route(&prepared, kind).is_err());
    }

    #[test]
    fn opening_account_ids_read_nothing_without_committed_routes() {
        let state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        assert_eq!(
            cross_j_opening_account_ids(&state).expect("empty projection"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn opening_account_ids_ignore_unmaterialized_intent_without_pulls() {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        collection(&mut state.cross_jurisdiction_swaps)
            .insert("order-1".into(), route("intent", false))
            .expect("intent");
        assert_eq!(
            cross_j_opening_account_ids(&state).expect("unmaterialized intent projection"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn pull_detection_ignores_absent_and_custom_transformers_but_rejects_malformed_canonical() {
        let canonical = [0x11; 20];
        let bare = crate::j_batch::ProofBody {
            watch_seed: [0; 32],
            left_response_seconds: 1,
            right_response_seconds: 1,
            offdeltas: Vec::new(),
            token_ids: Vec::new(),
            transformers: Vec::new(),
        };
        assert!(!proof_body_has_signed_pulls(&bare, canonical).expect("pull-free proof"));

        let mut custom_only = bare.clone();
        custom_only
            .transformers
            .push(crate::j_batch::TransformerClause {
                transformer_address: [0x22; 20],
                encoded_batch: vec![0xff],
                allowances: Vec::new(),
            });
        assert!(
            !proof_body_has_signed_pulls(&custom_only, canonical)
                .expect("opaque custom transformer")
        );

        let mut malformed_canonical = bare;
        malformed_canonical
            .transformers
            .push(crate::j_batch::TransformerClause {
                transformer_address: canonical,
                encoded_batch: vec![0xff],
                allowances: Vec::new(),
            });
        let error = proof_body_has_signed_pulls(&malformed_canonical, canonical)
            .expect_err("malformed canonical transformer must fail");
        assert!(error.to_string().contains("CANONICAL_DELTA_BATCH_INVALID"));
    }

    pub(super) fn source_clock_view(
        left: u32,
        right: u32,
    ) -> crate::local_financial::LocalAccountFinancialView {
        let mut view = review_counterexamples::account_view();
        view.dispute_config =
            xln_rscore_engine::AccountDisputeConfig::new(u64::from(left), u64::from(right))
                .unwrap();
        view
    }

    fn source_clock_views() -> BTreeMap<String, crate::local_financial::LocalAccountFinancialView> {
        BTreeMap::from([
            (
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
                source_clock_view(3600, 86400),
            ),
            (
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                source_clock_view(3600, 86400),
            ),
        ])
    }

    fn opening_room(state: &EntityStateSlice, available: i64) -> CrossJOpeningRoom {
        proposer_opening_legs(state, state.timestamp)
            .unwrap()
            .into_iter()
            .map(|leg| (leg, (available.into(), 18)))
            .collect()
    }

    fn obj(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    }

    fn string(value: &str) -> CanonicalValue {
        CanonicalValue::String(value.into())
    }

    fn route(status: &str, pulls: bool) -> CanonicalValue {
        let mut route = obj(vec![
            ("orderId", string("order-1")),
            (
                "makerEntityId",
                string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
            ),
            (
                "hubEntityId",
                string("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"),
            ),
            (
                "source",
                obj(vec![
                    (
                        "jurisdiction",
                        string("stack:1:0x1111111111111111111111111111111111111111"),
                    ),
                    (
                        "entityId",
                        string(
                            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                        ),
                    ),
                    (
                        "counterpartyEntityId",
                        string(
                            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                        ),
                    ),
                    (
                        "tokenId",
                        number(2, EntityTxKind::PrepareCrossJurisdictionSwap, "TOKEN").unwrap(),
                    ),
                    (
                        "amount",
                        CanonicalValue::BigInt(BigInt::from(1_000_000_000_000_000_000_u64)),
                    ),
                ]),
            ),
            (
                "target",
                obj(vec![
                    (
                        "jurisdiction",
                        string("stack:2:0x2222222222222222222222222222222222222222"),
                    ),
                    (
                        "entityId",
                        string(
                            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                        ),
                    ),
                    (
                        "counterpartyEntityId",
                        string(
                            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                        ),
                    ),
                    (
                        "tokenId",
                        number(1, EntityTxKind::PrepareCrossJurisdictionSwap, "TOKEN").unwrap(),
                    ),
                    (
                        "amount",
                        CanonicalValue::BigInt(BigInt::from(2_000_000_u64)),
                    ),
                ]),
            ),
            (
                "sourceDisputeConfig",
                obj(vec![
                    (
                        "leftResponseSeconds",
                        number(3_600, EntityTxKind::PrepareCrossJurisdictionSwap, "CLOCK").unwrap(),
                    ),
                    (
                        "rightResponseSeconds",
                        number(86_400, EntityTxKind::PrepareCrossJurisdictionSwap, "CLOCK")
                            .unwrap(),
                    ),
                ]),
            ),
            (
                "targetDisputeConfig",
                obj(vec![
                    (
                        "leftResponseSeconds",
                        number(3_600, EntityTxKind::PrepareCrossJurisdictionSwap, "CLOCK").unwrap(),
                    ),
                    (
                        "rightResponseSeconds",
                        number(86_400, EntityTxKind::PrepareCrossJurisdictionSwap, "CLOCK")
                            .unwrap(),
                    ),
                ]),
            ),
            ("status", string(status)),
            (
                "createdAt",
                number(1_000, EntityTxKind::PrepareCrossJurisdictionSwap, "TIME").unwrap(),
            ),
            (
                "updatedAt",
                number(1_000, EntityTxKind::PrepareCrossJurisdictionSwap, "TIME").unwrap(),
            ),
            (
                "expiresAt",
                number(61_000, EntityTxKind::PrepareCrossJurisdictionSwap, "TIME").unwrap(),
            ),
            ("sourceSignerId", string("source-user-signer")),
            ("sourceHubSignerId", string("source-hub-signer")),
            ("targetHubSignerId", string("target-hub-signer")),
            ("targetSignerId", string("target-user-signer")),
        ]);
        if pulls {
            set(
                &mut route,
                "sourcePull",
                obj(vec![
                    ("pullId", string("source-pull")),
                    (
                        "deadline",
                        number(
                            3_661,
                            EntityTxKind::PrepareCrossJurisdictionSwap,
                            "DEADLINE",
                        )
                        .unwrap(),
                    ),
                ]),
            )
            .expect("source pull");
            set(
                &mut route,
                "targetPull",
                obj(vec![
                    ("pullId", string("target-pull")),
                    (
                        "deadline",
                        number(
                            7_261,
                            EntityTxKind::PrepareCrossJurisdictionSwap,
                            "DEADLINE",
                        )
                        .unwrap(),
                    ),
                ]),
            )
            .expect("target pull");
        }
        route
    }

    fn tx(kind: EntityTxKind, route: CanonicalValue) -> CanonicalEntityTx {
        let mut data = vec![("route", route)];
        if kind == EntityTxKind::MaterializeCrossJurisdictionSwap {
            data.insert(0, ("proposerSignerId", string("source-hub-signer")));
        }
        CanonicalEntityTx::from_frame_projection(kind, obj(data)).expect("canonical tx")
    }

    fn authority(signer: &str, chain_id: u64, depository: &str) -> EntityFrameAuthority {
        EntityFrameAuthority {
            config: crate::EntityConsensusConfig {
                mode: crate::ConsensusMode::ProposerBased,
                threshold: 1,
                validators: vec![signer.into()],
                shares: std::collections::BTreeMap::from([(signer.into(), 1)]),
                jurisdiction: Some(obj(vec![
                    (
                        "chainId",
                        number(
                            chain_id,
                            EntityTxKind::PrepareCrossJurisdictionSwap,
                            "CHAIN",
                        )
                        .unwrap(),
                    ),
                    ("depositoryAddress", string(depository)),
                    (
                        "entityRegistryAddress",
                        string("0x3333333333333333333333333333333333333333"),
                    ),
                ])),
            },
            leader_state: crate::EntityLeaderState {
                active_validator_id: signer.into(),
                view: 0,
                changed_at_height: 0,
            },
        }
    }

    #[test]
    fn market_requires_exact_progress_for_each_nonzero_claim() {
        let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
        for name in [
            "claimedRatio",
            "cumulativeFillRatio",
            "filledSourceAmount",
            "filledTargetAmount",
            "sourceClaimed",
            "targetClaimed",
        ] {
            let mut raw = route("resting", true);
            let value = |n| {
                if name.ends_with("Ratio") {
                    number(n, kind, "RATIO").unwrap()
                } else {
                    CanonicalValue::BigInt(n.into())
                }
            };
            set(&mut raw, name, value(0)).unwrap();
            let market = cross_jurisdiction_market(&raw).unwrap();
            assert_eq!(market.previous_fill_ratio, 0);
            set(&mut raw, name, value(1)).unwrap();
            assert_eq!(
                cross_jurisdiction_market(&raw).unwrap_err(),
                invalid(kind, "EXACT_FILL_RATIO_REQUIRED"),
                "{name}"
            );
        }
    }

    #[test]
    fn partial_cross_j_remainder_preserves_original_limit_price() {
        let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
        let mut raw = route("resting", true);
        let mut source = field(&raw, "source").unwrap().clone();
        let mut target = field(&raw, "target").unwrap().clone();
        set(
            &mut source,
            "amount",
            CanonicalValue::BigInt(BigInt::from(40_000_000_000_000_000u64)),
        )
        .unwrap();
        set(
            &mut target,
            "amount",
            CanonicalValue::BigInt(BigInt::from(100_000_000u64)),
        )
        .unwrap();
        set(&mut raw, "source", source).unwrap();
        set(&mut raw, "target", target).unwrap();
        let initial = cross_jurisdiction_market(&raw).expect("initial market");
        set(&mut raw, "status", string("partially_filled")).unwrap();
        set(
            &mut raw,
            "fillNumerator",
            CanonicalValue::BigInt(BigInt::from(16_383)),
        )
        .unwrap();
        set(
            &mut raw,
            "fillDenominator",
            CanonicalValue::BigInt(BigInt::from(65_535)),
        )
        .unwrap();
        set(
            &mut raw,
            "cumulativeFillRatio",
            number(16_383, kind, "RATIO").unwrap(),
        )
        .unwrap();
        let partial = cross_jurisdiction_market(&raw).expect("partial market");
        assert_eq!(initial.price_ticks, BigInt::from(25_000_000));
        assert_eq!(partial.price_ticks, initial.price_ticks);
    }

    #[test]
    fn cross_j_r6_h67_trade_preview_preserves_committed_book_until_fill_progress() {
        use crate::swapbook::{
            apply_cross_jurisdiction_fill_deltas, install_orderbook_outputs,
            prepare_orderbook_outputs, validate_orderbook_outputs,
        };

        let kind = EntityTxKind::AdmitCrossJurisdictionBookOrder;
        let mut ask_raw = route("resting", true);
        let mut ask_target = field(&ask_raw, "target").unwrap().clone();
        set(
            &mut ask_target,
            "amount",
            CanonicalValue::BigInt(BigInt::from(2_500_000_000_u64)),
        )
        .unwrap();
        set(&mut ask_raw, "target", ask_target).unwrap();
        let ask = canonical_route(&ask_raw, kind).expect("canonical resting ask route");
        let mut bid_raw = ask_raw.clone();
        let mut bid_source = field(&ask_raw, "target").unwrap().clone();
        set(
            &mut bid_source,
            "entityId",
            string("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
        )
        .unwrap();
        set(
            &mut bid_source,
            "counterpartyEntityId",
            string("0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"),
        )
        .unwrap();
        let mut bid_target = field(&ask_raw, "source").unwrap().clone();
        set(
            &mut bid_target,
            "entityId",
            string("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"),
        )
        .unwrap();
        set(
            &mut bid_target,
            "counterpartyEntityId",
            string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
        )
        .unwrap();
        for (name, value) in [
            ("orderId", string("order-2")),
            (
                "makerEntityId",
                string("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
            ),
            ("source", bid_source),
            ("target", bid_target),
            ("sourceSignerId", string("target-user-signer")),
            ("sourceHubSignerId", string("target-hub-signer")),
            ("targetHubSignerId", string("source-hub-signer")),
            ("targetSignerId", string("source-user-signer")),
        ] {
            set(&mut bid_raw, name, value).unwrap();
        }
        let bid = canonical_route(&bid_raw, kind).expect("canonical reciprocal bid route");
        let mut tail_raw = ask_raw;
        set(&mut tail_raw, "orderId", string("order-3")).unwrap();
        set(
            &mut tail_raw,
            "makerEntityId",
            string("0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"),
        )
        .unwrap();
        let mut tail_source = field(&tail_raw, "source").unwrap().clone();
        set(
            &mut tail_source,
            "entityId",
            string("0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"),
        )
        .unwrap();
        set(&mut tail_raw, "source", tail_source).unwrap();
        let tail = canonical_route(&tail_raw, kind).expect("canonical later resting route");
        let context = crate::DeterministicContext::hlt_default();
        let match_orders = |book: &mut crate::OrderbookState, deltas: &[SameJOutputDelta]| {
            let mut prepared = prepare_orderbook_outputs(
                book,
                deltas,
                &context,
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                None,
                None,
                &Default::default(),
                &Default::default(),
                0,
            )
            .expect("prepare canonical matcher");
            let results = prepared
                .take_jobs()
                .into_iter()
                .map(|job| job.apply(&context))
                .collect();
            let validated =
                validate_orderbook_outputs(prepared, results).expect("validate canonical matcher");
            install_orderbook_outputs(book, validated)
        };
        let mut owner = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        owner.orderbook = Some(crate::OrderbookState::empty(10_000));
        let first = apply_admit(&mut owner, &tx(kind, ask)).expect("admit resting ask");
        let first_effects =
            match_orders(owner.orderbook.as_mut().unwrap(), &first.orderbook_deltas);
        assert!(first_effects.cross_jurisdiction_fills.is_empty());
        let before = owner
            .orderbook
            .as_ref()
            .unwrap()
            .books
            .values()
            .next()
            .unwrap()
            .clone();
        let bid = apply_admit(&mut owner, &tx(kind, bid)).expect("admit crossing bid");
        let tail = apply_admit(&mut owner, &tx(kind, tail)).expect("admit later resting offer");
        let mut deltas = bid.orderbook_deltas;
        deltas.extend(tail.orderbook_deltas);
        let effects = match_orders(owner.orderbook.as_mut().unwrap(), &deltas);
        assert_eq!(
            effects.cross_jurisdiction_fills.len(),
            2,
            "both reciprocal fills are produced"
        );
        assert_eq!(
            effects.matched_swaps, 0,
            "a speculative Cross-J match must not emit a committed SwapMatched effect"
        );
        let previewed = owner
            .orderbook
            .as_ref()
            .unwrap()
            .books
            .values()
            .next()
            .unwrap();
        assert_eq!(
            previewed.trade_count, before.trade_count,
            "speculative crossing must not publish trade counters"
        );
        assert_eq!(
            previewed, &before,
            "TS publishes neither the trade preview nor later resting commands after the first speculative trade in the same pair job",
        );
        for fill in effects.cross_jurisdiction_fills {
            let committed = commit_cross_jurisdiction_book_fill(&mut owner, fill, None)
                .expect("commit canonical fill progress");
            apply_cross_jurisdiction_fill_deltas(
                owner.orderbook.as_mut().unwrap(),
                &committed.orderbook_deltas,
            )
            .expect("apply canonical fill book projection");
        }
        let final_book = owner
            .orderbook
            .as_ref()
            .unwrap()
            .books
            .values()
            .next()
            .unwrap();
        assert!(
            final_book.orders.is_empty(),
            "terminal fill removes the committed maker"
        );
        assert_eq!(final_book.trade_count, before.trade_count);
        assert_eq!(final_book.trade_qty_sum, before.trade_qty_sum);
        assert_eq!(
            final_book.last_trade_price_ticks,
            before.last_trade_price_ticks
        );
        assert_eq!(final_book.next_seq, before.next_seq);
        assert_ne!(
            final_book.event_hash, before.event_hash,
            "canonical maker removal records its cancellation event"
        );
    }

    #[test]
    fn cross_j_r4_h44_source_hub_prepare_events_follow_accepted_intent_order() {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        let order_ids = ["order-3", "order-1", "order-2"];
        let txs = order_ids.map(|order_id| {
            let mut intent = route("intent", false);
            set(&mut intent, "orderId", string(order_id)).unwrap();
            let intent = canonical_route(&intent, EntityTxKind::PrepareCrossJurisdictionSwap)
                .expect("exact route hash binding");
            tx(EntityTxKind::PrepareCrossJurisdictionSwap, intent)
        });
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &source_clock_views(),
            &txs,
            Some("source-hub-signer"),
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("accepted source-hub intents");
        assert_eq!(
            result.events,
            order_ids.map(|order_id| EntityFrameEvent::Status {
                message: format!(
                    "🌉 Cross-j swap {order_id} awaiting source-hub proposer commitments"
                ),
            }),
        );
        assert_eq!(result.outputs.len(), order_ids.len());
        assert!(result.outputs.iter().all(|output| {
            output.entity_id == "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
                && output.entity_txs.is_empty()
        }));
        let root = state.cross_jurisdiction_swaps.as_ref().unwrap().root_hash();
        let duplicate = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &source_clock_views(),
            &txs,
            Some("source-hub-signer"),
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("exact intent retries");
        assert!(duplicate.events.is_empty() && duplicate.outputs.is_empty());
        assert_eq!(
            state.cross_jurisdiction_swaps.as_ref().unwrap().root_hash(),
            root
        );
    }

    #[test]
    fn source_user_authorization_is_radix_owned_and_routes_prepare() {
        let mut state = EntityStateSlice::empty(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            1,
        );
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &source_clock_views(),
            &[tx(
                EntityTxKind::PrepareCrossJurisdictionSwap,
                route("intent", false),
            )],
            Some("source-user-signer"),
            &authority(
                "source-user-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("prepare");
        assert!(
            state
                .cross_jurisdiction_authorizations
                .as_ref()
                .and_then(|values| values.get("order-1"))
                .is_some()
        );
        assert_eq!(result.outputs.len(), 1);
        assert_eq!(
            result.outputs[0].entity_id,
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
        );
        assert!(matches!(
            result.outputs[0].entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(projected)]
                if projected.kind == EntityTxKind::PrepareCrossJurisdictionSwap
        ));
    }

    #[test]
    fn force_sibling_dispute_targets_local_leg_and_rejects_observed_local_leg() {
        let mut state = EntityStateSlice::empty(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            1,
        );
        collection(&mut state.cross_jurisdiction_swaps)
            .insert("order-1".into(), route("resting", true))
            .expect("route");
        assert_eq!(
            force_sibling_dispute_counterparty(
                &state,
                "order-1",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"
            )
            .expect("sibling counterparty"),
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
        );
        let error = force_sibling_dispute_counterparty(
            &state,
            "order-1",
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
        )
        .expect_err("observed local leg must fail");
        assert!(error.to_string().contains("OBSERVED_LEG_INVALID"));
    }

    #[test]
    fn source_cross_pull_close_uses_proof_order_for_point_lookup_and_queues_one_account_tx() {
        let mut stored = canonical_route(
            &route("clear_requested", true),
            EntityTxKind::CrossPullClose,
        )
        .expect("canonical route");
        let proof =
            build_close_proof(&stored, "0x", EntityTxKind::CrossPullClose).expect("close proof");
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        state
            .known_accounts
            .insert("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into());
        state.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), stored.clone())])
                .expect("routes"),
        );
        let close = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::CrossPullClose,
            obj(vec![
                (
                    "counterpartyEntityId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                ("pullId", string("source-pull")),
                ("binary", string("0x")),
                ("proof", proof.clone()),
                ("route", stored.clone()),
            ]),
        )
        .expect("close tx");
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &std::collections::BTreeMap::new(),
            &[close],
            Some("source-hub-signer"),
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("source close");
        assert!(matches!(
            result.proposal_work.as_slice(),
            [AccountProposalWork { account_id, txs }]
                if account_id == "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"
                    && matches!(txs.as_slice(), [AccountTx::CrossPullClose { .. }])
        ));
        stored = state
            .cross_jurisdiction_swaps
            .as_ref()
            .and_then(|routes| routes.get("order-1"))
            .cloned()
            .expect("updated route");
        assert_eq!(field(&stored, "sourceCloseProof"), Some(&proof));
    }

    #[test]
    fn route_hash_matches_typescript_abi_vector_and_materializes_defaults() {
        // The shared TS vector uses canonical bytes32 parties, preserving the
        // original source-hub < source-user < target-hub < target-user ordering.
        fn canonical_parties(value: &mut CanonicalValue) {
            match value {
                CanonicalValue::String(text) => {
                    let byte = match text.as_str() {
                        "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1" => {
                            "11"
                        }
                        "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2" => {
                            "22"
                        }
                        "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3" => {
                            "33"
                        }
                        "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4" => {
                            "44"
                        }
                        _ => return,
                    };
                    *text = format!("0x{}", byte.repeat(32));
                }
                CanonicalValue::Object(fields) => {
                    fields.iter_mut().for_each(|(_, v)| canonical_parties(v))
                }
                CanonicalValue::Array(values) => values.iter_mut().for_each(canonical_parties),
                _ => {}
            }
        }
        let mut raw = route("intent", false);
        canonical_parties(&mut raw);
        let canonical = canonical_route(&raw, EntityTxKind::PrepareCrossJurisdictionSwap)
            .expect("canonical route");
        assert_eq!(
            text(&canonical, "routeHash"),
            Some("0x64af903419431eedc0dcba34221c1f60cdb004beba15f258c50f4c9a96eb7538")
        );
        assert_eq!(
            text(&canonical, "bookOwnerEntityId"),
            Some("0x1111111111111111111111111111111111111111111111111111111111111111")
        );
        assert_eq!(
            text(&canonical, "venueId"),
            Some(
                "cross:stack:1:0x1111111111111111111111111111111111111111:2/stack:2:0x2222222222222222222222222222222222222222:1"
            )
        );
    }

    #[test]
    fn cross_j_r6_h68_absent_book_order_reports_not_present() {
        let kind = EntityTxKind::RemoveCrossJurisdictionBookOrder;
        let canonical = canonical_route(&route("settled", true), kind).expect("route");
        let mut owner = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        owner.orderbook = Some(crate::swapbook::OrderbookState::empty(10_000));
        let removal = CanonicalEntityTx::from_frame_projection(
            kind,
            obj(vec![
                ("orderId", string("order-1")),
                (
                    "sourceEntityId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                ("route", canonical),
                ("reason", string("settled")),
            ]),
        )
        .expect("settlement removal");
        let result = apply_remove_book_order(&mut owner, &removal).expect("remove absent order");
        assert!(result.outputs.is_empty());
        assert!(matches!(
            result.orderbook_deltas.as_slice(),
            [SameJOutputDelta::Remove { account_id, offer_id }]
                if account_id == "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2" && offer_id == "order-1"
        ));
        assert_eq!(
            result.events,
            [EntityFrameEvent::Status {
                message: "🌉 Cross-j book remove order-1: settled not-present".into(),
            }]
        );
    }

    #[test]
    fn dispute_remote_book_removal_uses_one_canonical_ack_route() {
        let mut route = route("resting", true);
        set(
            &mut route,
            "bookOwnerEntityId",
            string("0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"),
        )
        .expect("book owner");
        let canonical =
            canonical_route(&route, EntityTxKind::AdmitCrossJurisdictionBookOrder).expect("route");
        let mut owner = EntityStateSlice::empty(
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            2_000,
        );
        apply_admit(
            &mut owner,
            &tx(
                EntityTxKind::AdmitCrossJurisdictionBookOrder,
                canonical.clone(),
            ),
        )
        .expect("admit");
        let removal = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::RemoveCrossJurisdictionBookOrder,
            obj(vec![
                ("orderId", string("order-1")),
                (
                    "sourceEntityId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                (
                    "sourceAccountId",
                    string("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
                ),
                ("route", canonical),
                ("reason", string("account_dispute_prepare")),
            ]),
        )
        .expect("removal");
        let result = apply_remove_book_order(&mut owner, &removal).expect("remove");
        assert_eq!(result.outputs.len(), 1);
        assert_eq!(
            result.outputs[0].entity_id,
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
        );
        assert!(matches!(
            result.outputs[0].entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(projected)]
                if projected.kind == EntityTxKind::CrossJurisdictionBookOrderRemoved
        ));
        assert!(matches!(
            result.orderbook_deltas.as_slice(),
            [SameJOutputDelta::Remove { account_id, offer_id }]
                if account_id == "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2" && offer_id == "order-1"
        ));
    }

    #[test]
    fn dispute_book_removal_ack_becomes_one_typed_account_envelope_update() {
        let mut route = route("resting", true);
        set(
            &mut route,
            "bookOwnerEntityId",
            string("0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"),
        )
        .expect("book owner");
        let canonical = canonical_route(&route, EntityTxKind::CrossJurisdictionBookOrderRemoved)
            .expect("route");
        let mut source_hub = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        source_hub.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), canonical.clone())])
                .expect("routes"),
        );
        let ack = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::CrossJurisdictionBookOrderRemoved,
            obj(vec![
                ("orderId", string("order-1")),
                (
                    "sourceEntityId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                (
                    "sourceAccountId",
                    string("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
                ),
                ("route", canonical),
                (
                    "removedAt",
                    number(
                        2_000,
                        EntityTxKind::CrossJurisdictionBookOrderRemoved,
                        "TIME",
                    )
                    .unwrap(),
                ),
                ("reason", string("account_dispute_prepare")),
            ]),
        )
        .expect("ack");
        // TS confirms the removal only for an Account whose dispute
        // preparation still waits on this exact orderbook removal.
        let views = BTreeMap::from([(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4".to_string(),
            crate::local_financial::LocalAccountFinancialView {
                stage1_settled_outbound_lock_ids: Default::default(),
                dispute_config: xln_rscore_engine::AccountDisputeConfig::new(10, 10).unwrap(),
                lending: Default::default(),
                active: false,
                owner_side: xln_rscore_engine::Side::Left,
                owner_out_capacity: BTreeMap::new(),
                owner_peer_credit_limit: BTreeMap::new(),
                settlement_workspace: None,
                settlement_transition_pending: false,
                settlement_auto_approvable: None,
                queued_debits: Default::default(),
                settlement_execution: Err("unused".into()),
                auto_rebalance: Vec::new(),
                rebalance_active_quote: None,
                submitted_rebalance_tokens: Vec::new(),
                htlc_locks: BTreeMap::new(),
                pending_htlc_lock_ids: Default::default(),
                pulls: BTreeMap::new(),
                swap_offers: BTreeMap::new(),
                pending_cross_pull_close_ids: Default::default(),
                outstanding_txs: 0,
                staged: Vec::new(),
                pull_preflights: Vec::new(),
                delta_token_ids: Vec::new(),
                dispute: Some(xln_rscore_batch::ResidentAccountDisputeView {
                    status: "dispute_preparing".into(),
                    dispute_prepare: Some(obj(vec![(
                        "pendingOrderbookRemovalIds",
                        CanonicalValue::Array(vec![string("order-1")]),
                    )])),
                    ..crate::local_financial::test_fixtures::dispute_view()
                }),
            },
        )]);
        apply_book_order_removed(&mut source_hub, &BTreeMap::new(), &ack)
            .expect_err("no dispute waits and no offer is left");
        let result = apply_book_order_removed(&mut source_hub, &views, &ack).expect("apply ack");
        assert!(matches!(
            result.account_envelope_mutations.as_slice(),
            [(account, crate::AccountEnvelopeMutation::ConfirmDisputeBookRemoval { order_id })]
                if account == "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4" && order_id == "order-1"
        ));
    }

    #[test]
    fn terminal_book_removal_ack_is_an_exact_idempotent_noop() {
        let mut route = route("cancelled", true);
        set(
            &mut route,
            "bookOwnerEntityId",
            string("0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"),
        )
        .expect("book owner");
        let canonical = canonical_route(&route, EntityTxKind::CrossJurisdictionBookOrderRemoved)
            .expect("route");
        let mut source_hub = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        source_hub.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), canonical.clone())])
                .expect("routes"),
        );
        let ack = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::CrossJurisdictionBookOrderRemoved,
            obj(vec![
                ("orderId", string("order-1")),
                (
                    "sourceEntityId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                (
                    "sourceAccountId",
                    string("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                ),
                ("route", canonical),
                (
                    "removedAt",
                    number(
                        2_000,
                        EntityTxKind::CrossJurisdictionBookOrderRemoved,
                        "TIME",
                    )
                    .unwrap(),
                ),
                ("reason", string("cancel_request")),
            ]),
        )
        .expect("ack");
        let before = source_hub
            .cross_jurisdiction_swaps
            .as_ref()
            .expect("routes")
            .root_hash();
        for _ in 0..2 {
            let result = apply_book_order_removed(&mut source_hub, &BTreeMap::new(), &ack)
                .expect("terminal ack");
            assert!(result.outputs.is_empty());
            assert!(result.events.is_empty());
            assert!(result.account_envelope_mutations.is_empty());
            assert_eq!(
                source_hub
                    .cross_jurisdiction_swaps
                    .as_ref()
                    .expect("routes")
                    .root_hash(),
                before,
            );
        }
    }

    #[test]
    fn materialization_routes_one_register_to_each_hub_in_source_target_order() {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        apply_cross_jurisdiction_entity_txs(
            &mut state,
            &source_clock_views(),
            &[tx(
                EntityTxKind::PrepareCrossJurisdictionSwap,
                route("intent", false),
            )],
            Some("source-hub-signer"),
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("intent");
        let prepared = canonical_route(
            &route("intent", true),
            EntityTxKind::MaterializeCrossJurisdictionSwap,
        )
        .expect("prepared route");
        let result = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &source_clock_views(),
            &[tx(EntityTxKind::MaterializeCrossJurisdictionSwap, prepared)],
            Some("source-hub-signer"),
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("materialize");
        assert_eq!(
            result
                .outputs
                .iter()
                .map(|output| output.entity_id.as_str())
                .collect::<Vec<_>>(),
            [
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"
            ]
        );
        assert_eq!(
            result
                .outputs
                .iter()
                .map(|output| output.target_signer_id.as_deref())
                .collect::<Vec<_>>(),
            [Some("source-hub-signer"), Some("target-hub-signer")]
        );
        assert!(result.outputs.iter().all(|output| matches!(
            output.entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(projected)]
                if projected.kind == EntityTxKind::RegisterCrossJurisdictionSwap
        )));
    }

    #[test]
    fn cross_j_r6_h67_clear_materializes_with_live_pull_and_account_offer() {
        let authority = authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        );
        let mut prepared =
            prepared_route(&route("intent", false), "runtime-seed", 1_000).expect("prepared route");
        let market = cross_jurisdiction_market(&prepared).unwrap();
        let fill = build_cross_jurisdiction_book_fill(
            "order-1",
            prepared.clone(),
            &market,
            &market.source_total,
            &market.target_total,
            false,
        )
        .unwrap();
        committed::with_fill_progress(
            &mut prepared,
            &fill.data,
            1,
            u64::from(u16::MAX),
            2_000,
            EntityTxKind::CrossJurisdictionFillNotice,
            "COMMITTED_FILL",
        )
        .expect("terminal committed fill");
        assert_eq!(text(&prepared, "status"), Some("clear_requested"));
        let pull_id = field(&prepared, "sourcePull")
            .and_then(|pull| text(pull, "pullId"))
            .expect("source pull")
            .to_string();
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            2_000,
        );
        state.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), prepared)])
                .expect("committed route"),
        );
        let view = xln_rscore_batch::ResidentCrossJMaterializationView {
            pull_ids: [pull_id.clone()].into_iter().collect(),
            swap_offer_ids: ["order-1".into()].into_iter().collect(),
            pending_cross_pull_close_ids: Default::default(),
            active: true,
            disputed_with_active: false,
        };
        let materialize = |view, signer| {
            build_proposer_materializations(
                &state,
                "runtime-seed",
                state.timestamp,
                signer,
                &authority,
                &[(
                    "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
                    view,
                )]
                .into_iter()
                .collect(),
                &Default::default(),
                &Default::default(),
                false,
            )
            .expect("clear materialization")
        };
        let mut missing_pull = view.clone();
        missing_pull.pull_ids.clear();
        assert!(materialize(missing_pull, "source-hub-signer").is_empty());
        let mut queued_close = view.clone();
        queued_close
            .pending_cross_pull_close_ids
            .insert(pull_id.clone());
        assert!(materialize(queued_close, "source-hub-signer").is_empty());
        assert!(materialize(view.clone(), "attacker").is_empty());

        // Pull-close removes the Account offer. Its presence cannot prevent
        // the authorized proposer from revealing a committed terminal fill.
        let additions = materialize(view, "source-hub-signer");
        assert_eq!(additions.len(), 1, "live source pull must schedule clear");
        assert_eq!(
            additions[0].kind,
            EntityTxKind::MaterializeCrossJurisdictionClear
        );
        let data = additions[0].frame_data().expect("clear data");
        assert_eq!(text(data, "orderId"), Some("order-1"));
        assert_eq!(text(data, "proposerSignerId"), Some("source-hub-signer"));
        assert!(field(data, "proof").is_some());
        assert!(text(data, "binary").is_some_and(|binary| binary != "0x"));

        // The account can change after proposal. Apply checks the live pull
        // before it can defer an inactive account or queue a disputed reveal.
        let mut account = source_clock_view(3_600, 86_400);
        account.active = false;
        let apply = |view| {
            let mut candidate = state.clone();
            let result = apply_cross_jurisdiction_entity_txs(
                &mut candidate,
                &BTreeMap::from([(
                    "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
                    view,
                )]),
                &additions,
                Some("source-hub-signer"),
                &authority,
            );
            assert_eq!(candidate, state);
            result
        };
        let kind = EntityTxKind::MaterializeCrossJurisdictionClear;
        assert_eq!(
            apply(account.clone()).unwrap_err(),
            invalid(kind, "SOURCE_PULL_ACCOUNT_MISSING:order-1")
        );
        account.pulls.insert(pull_id.clone(), CanonicalValue::Null);
        let deferred = apply(account.clone()).unwrap();
        assert!(deferred.proposal_work.is_empty());
        assert!(deferred.outputs.is_empty());
        account.pending_cross_pull_close_ids.insert(pull_id);
        assert_eq!(
            apply(account).unwrap_err(),
            invalid(kind, "SOURCE_CLOSE_ALREADY_QUEUED:order-1")
        );
    }

    #[test]
    fn default_proposer_materialization_matches_typescript_hash_ladder_vector() {
        let authority = authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        );
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1_000,
        );
        let route = canonical_route(
            &route("intent", false),
            EntityTxKind::PrepareCrossJurisdictionSwap,
        )
        .expect("canonical intent");
        state.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), route)]).expect("routes"),
        );
        let materialized = build_proposer_materializations(
            &state,
            "runtime-seed",
            state.timestamp,
            "source-hub-signer",
            &authority,
            &BTreeMap::new(),
            &opening_room(&state, i64::MAX),
            &BTreeSet::new(),
            false,
        )
        .expect("materialization");
        assert_eq!(materialized.len(), 1);
        let route = materialized[0]
            .frame_data()
            .and_then(|data| field(data, "route"))
            .expect("prepared route");
        let source_pull = field(route, "sourcePull").expect("source pull");
        let target_pull = field(route, "targetPull").expect("target pull");
        assert_eq!(
            text(source_pull, "pullId"),
            Some("0x42e91ec54cc7ff00fe54225971adac86f35e887a6617753c39c2c6e17510f0ee")
        );
        assert_eq!(
            text(target_pull, "pullId"),
            Some("0x392c27d2b3c807c587f3e9f62fa0e69df33c22430958d6252ba5363d118dbf6d")
        );
        for pull in [source_pull, target_pull] {
            assert_eq!(
                text(pull, "fullHash"),
                Some("0x081cda0ac2489dcee6706fc183c6383ef232e1f8356dea1ce425a8fce99a12bd")
            );
            assert_eq!(
                text(pull, "partialRoot"),
                Some("0x52672875d91188fdf6d2fc586ac5d537b8dacd5f0a600a0383435229c1b5a113")
            );
        }
    }

    #[test]
    fn late_source_ack_schedules_cancellation_without_admitting_the_offer() {
        let raw = route("intent", false);
        let prepared = prepared_route(&raw, "runtime-seed", 1_000).unwrap();
        let at = unsigned(&prepared, "expiresAt").unwrap();
        let tx = cross_pull_lock(
            &prepared,
            "source",
            EntityTxKind::RegisterCrossJurisdictionSwap,
        )
        .unwrap();
        for now in [at, at + 1] {
            let mut state = EntityStateSlice::empty(
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                now,
            );
            state.crontab = Some(Default::default());
            let result = apply_committed_account_tx_followup(
                &mut state,
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                now,
                &tx,
            )
            .unwrap()
            .unwrap();
            assert!(result.outputs.is_empty());
            assert!(result.orderbook_deltas.is_empty());
            assert_eq!(
                result.events,
                [EntityFrameEvent::Status {
                    message: "🌉 Cross-j swap order-1 committed by both Account legs".into(),
                }]
            );
            let hooks = &state.crontab.as_ref().unwrap().hooks;
            assert_eq!(hooks.due(now).count(), 0);
            let mut due = hooks.due(now + 1);
            assert_eq!(due.next().unwrap().id, "cross-j-expiry:order-1");
            assert!(due.next().is_none());
        }
    }

    #[test]
    fn source_claim_registration_uses_exact_signed_pull_and_runtime_seed() {
        let source_user = format!("0x{}", "11".repeat(32));
        let source_hub = format!("0x{}", "22".repeat(32));
        let target_hub = format!("0x{}", "33".repeat(32));
        let target_user = format!("0x{}", "44".repeat(32));
        let mut raw = route("intent", false);
        let mut source = field(&raw, "source").cloned().expect("source");
        set(&mut source, "entityId", string(&source_user)).expect("source user");
        set(&mut source, "counterpartyEntityId", string(&source_hub)).expect("source hub");
        set(&mut raw, "source", source).expect("source leg");
        let mut target = field(&raw, "target").cloned().expect("target");
        set(&mut target, "entityId", string(&target_hub)).expect("target hub");
        set(&mut target, "counterpartyEntityId", string(&target_user)).expect("target user");
        set(&mut raw, "target", target).expect("target leg");
        set(&mut raw, "makerEntityId", string(&source_user)).expect("maker");
        set(&mut raw, "hubEntityId", string(&source_hub)).expect("hub");
        let canonical = canonical_route(&raw, EntityTxKind::PrepareCrossJurisdictionSwap)
            .expect("canonical route");
        let mut prepared =
            prepared_route(&canonical, "runtime-seed", 1_000).expect("prepared route");
        set(
            &mut prepared,
            "fillNumerator",
            CanonicalValue::BigInt(BigInt::from(1)),
        )
        .expect("fill numerator");
        set(
            &mut prepared,
            "fillDenominator",
            CanonicalValue::BigInt(BigInt::from(2)),
        )
        .expect("fill denominator");
        let source_pull = field(&prepared, "sourcePull").expect("source pull");
        let signed_amount =
            required_bigint(source_pull, "signedAmount", EntityTxKind::DisputeStart)
                .expect("signed amount");
        let full_hash = word(
            text(source_pull, "fullHash").expect("full hash"),
            EntityTxKind::DisputeStart,
            "FULL_HASH",
        )
        .expect("full hash word");
        let partial_root = word(
            text(source_pull, "partialRoot").expect("partial root"),
            EntityTxKind::DisputeStart,
            "PARTIAL_ROOT",
        )
        .expect("partial root word");
        let transformer = [0x55_u8; 20];
        let (amount_sign, amount_bytes) = signed_amount.to_bytes_be();
        let encoded_batch = ethabi::encode(&[Token::Tuple(vec![
            Token::Array(Vec::new()),
            Token::Array(Vec::new()),
            Token::Array(vec![Token::Tuple(vec![
                Token::Uint(U256::from(0)),
                Token::Tuple(vec![
                    Token::Bool(amount_sign == num_bigint::Sign::Minus),
                    Token::Uint(U256::from_big_endian(&amount_bytes)),
                ]),
                Token::Uint(U256::from(0)),
                Token::Uint(U256::from(unsigned(source_pull, "deadline").unwrap())),
                Token::FixedBytes(full_hash.to_vec()),
                Token::FixedBytes(partial_root.to_vec()),
                Token::Bool(false),
            ])]),
            Token::Array(Vec::new()),
        ])]);
        let body = crate::j_batch::ProofBody {
            watch_seed: [0; 32],
            left_response_seconds: 10,
            right_response_seconds: 20,
            offdeltas: Vec::new(),
            token_ids: Vec::new(),
            transformers: vec![crate::j_batch::TransformerClause {
                transformer_address: transformer,
                encoded_batch,
                allowances: Vec::new(),
            }],
        };
        let first_late_ms = (unsigned(source_pull, "deadline").unwrap() + 1) * 1_000;
        let mut state = EntityStateSlice::empty(source_hub.clone(), 1_000);
        state.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([("order-1".into(), prepared)])
                .expect("routes"),
        );
        let mut late = state.clone();
        late.timestamp = first_late_ms;
        let missed = queue_source_hub_claim_registrations(
            &mut late,
            &source_user,
            "runtime-seed",
            &body,
            transformer,
        )
        .unwrap();
        assert!(
            matches!(missed.as_slice(), [claim] if claim.result == RevealQueueResult::WindowExpired)
        );
        assert_eq!(late.j_batch_state, state.j_batch_state);
        let claims = queue_source_hub_claim_registrations(
            &mut state,
            &source_user,
            "runtime-seed",
            &body,
            transformer,
        )
        .expect("source registration");
        assert!(matches!(claims.as_slice(), [claim]
            if claim.result == RevealQueueResult::Queued && claim.fill_ratio == 32_768));
        let registrations = &state
            .j_batch_state
            .as_ref()
            .expect("jBatch")
            .batch
            .hash_ladder_registrations;
        assert!(matches!(registrations.as_slice(), [registration]
            if !registration.target_role
                && registration.counterparty_entity == [0x11; 32]
                && registration.witness.fill_ratio == 32_768));
    }

    #[test]
    fn runtime_output_binds_source_signer_and_semantic_edge_before_apply() {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        let prepare = tx(
            EntityTxKind::PrepareCrossJurisdictionSwap,
            route("intent", false),
        );
        authorize_runtime_output(
            &mut state,
            &CrossJurisdictionRuntimeOutput {
                source_entity_id:
                    "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
                source_signer_id: "source-user-signer".into(),
                target_entity_id:
                    "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                entity_txs: vec![prepare.clone()],
            },
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect("authorized source-user -> source-hub edge");
        let error = authorize_runtime_output(
            &mut state,
            &CrossJurisdictionRuntimeOutput {
                source_entity_id:
                    "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
                source_signer_id: "attacker".into(),
                target_entity_id:
                    "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                entity_txs: vec![prepare],
            },
            &authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            ),
        )
        .expect_err("wrong route signer must fail");
        assert!(
            error
                .to_string()
                .contains("RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH")
        );
        // A sibling's failed binding is that sender's input: a typed reject
        // the Runtime evicts, never a fatal kernel fault.
        assert!(matches!(
            error,
            EntityKernelError::RejectedEntityTx {
                kind: "runtimeOutput",
                ..
            }
        ));
    }

    #[test]
    fn sibling_dispute_output_binds_observer_target_and_observed_account() {
        for (source, target, observed) in [
            (
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            ),
            (
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            ),
            (
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            ),
            (
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            ),
        ] {
            let mut state = EntityStateSlice::empty(target, 1);
            collection(&mut state.cross_jurisdiction_swaps)
                .insert("order-1".into(), route("resting", true))
                .expect("route");
            let nested = |account: &str| {
                projected(
                    EntityTxKind::CrossJurisdictionForceSiblingDispute,
                    obj(vec![
                        ("routeId", string("order-1")),
                        ("observedCounterpartyEntityId", string(account)),
                    ]),
                )
                .expect("tx")
            };
            let output =
                |emitter: &str, signer: &str, account: &str| CrossJurisdictionRuntimeOutput {
                    source_entity_id: emitter.into(),
                    source_signer_id: signer.into(),
                    target_entity_id: target.into(),
                    entity_txs: vec![nested(account)],
                };
            let signer_of = |entity: &str| match &entity[2..4] {
                "f1" => "source-hub-signer",
                "f2" => "source-user-signer",
                "f3" => "target-hub-signer",
                _ => "target-user-signer",
            };
            let board = authority(
                "source-hub-signer",
                1,
                "0x1111111111111111111111111111111111111111",
            );
            authorize_runtime_output(
                &mut state,
                &output(source, signer_of(source), observed),
                &board,
            )
            .expect("exact observer sibling edge");
            let wrong_account = authorize_runtime_output(
                &mut state,
                &output(source, signer_of(source), target),
                &board,
            )
            .expect_err("observed account cannot be spoofed");
            assert!(
                wrong_account
                    .to_string()
                    .contains("SIBLING_DISPUTE_OBSERVED_MISMATCH")
            );
            let wrong_role = authorize_runtime_output(
                &mut state,
                &output(observed, signer_of(observed), source),
                &board,
            )
            .expect_err("wrong observer role");
            assert!(wrong_role.to_string().contains("SEMANTIC_TARGET_MISMATCH"));
            let wrong_signer =
                authorize_runtime_output(&mut state, &output(source, "attacker", observed), &board)
                    .expect_err("wrong observer signer");
            assert!(wrong_signer.to_string().contains("SOURCE_SIGNER_MISMATCH"));
        }
    }

    #[test]
    fn self_runtime_continuations_require_current_board_and_route_authority() {
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        state.cross_jurisdiction_swaps = Some(
            EntityCanonicalCollection::from_entries([(
                "order-1".into(),
                route("clear_requested", true),
            )])
            .expect("routes"),
        );
        let current = authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        );
        let output = |source_signer_id: &str, entity_txs: Vec<CanonicalEntityTx>| {
            CrossJurisdictionRuntimeOutput {
                source_entity_id:
                    "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                source_signer_id: source_signer_id.into(),
                target_entity_id:
                    "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1".into(),
                entity_txs,
            }
        };
        let projected = |kind, data| {
            CanonicalEntityTx::from_frame_projection(kind, data).expect("canonical tx")
        };

        let broadcast = projected(EntityTxKind::JBroadcast, obj(vec![]));
        let clear = projected(
            EntityTxKind::RequestCrossJurisdictionClear,
            obj(vec![
                ("orderId", string("order-1")),
                ("cancelRemainder", CanonicalValue::Bool(true)),
            ]),
        );
        state
            .record_emitted_self_continuations(&[routed(
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                None,
                vec![broadcast.clone(), clear.clone()],
            )])
            .expect("previous frame outputs");
        authorize_runtime_output(
            &mut state,
            &output("source-hub-signer", vec![broadcast]),
            &current,
        )
        .expect("current validator may run the committed self continuation");
        assert_eq!(state.pending_self_continuations.len(), 1);
        authorize_runtime_output(
            &mut state,
            &output("source-hub-signer", vec![clear]),
            &current,
        )
        .expect("route signer may continue its own clear");
        assert!(state.pending_self_continuations.is_empty());

        let attacker = authorize_runtime_output(
            &mut state,
            &output(
                "attacker",
                vec![projected(EntityTxKind::JBroadcast, obj(vec![]))],
            ),
            &current,
        )
        .expect_err("non-validator self continuation must fail");
        assert!(
            attacker
                .to_string()
                .contains("RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH")
        );
        // A self continuation is this Entity's own output: stays fatal.
        assert!(matches!(
            attacker,
            EntityKernelError::InvalidLocalEntityTx {
                kind: "runtimeOutput",
                ..
            }
        ));

        let arbitrary = authorize_runtime_output(
            &mut state,
            &output(
                "source-hub-signer",
                vec![projected(EntityTxKind::SetHubConfig, obj(vec![]))],
            ),
            &current,
        )
        .expect_err("ordinary self command must fail");
        assert!(
            arbitrary
                .to_string()
                .contains("RUNTIME_OUTPUT_SELF_FORBIDDEN")
        );
    }

    #[test]
    fn materialization_requires_default_proposer_payload_and_admission_signer() {
        let authority = authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        );
        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            1,
        );
        apply_cross_jurisdiction_entity_txs(
            &mut state,
            &std::collections::BTreeMap::new(),
            &[tx(
                EntityTxKind::PrepareCrossJurisdictionSwap,
                route("intent", false),
            )],
            Some("source-hub-signer"),
            &authority,
        )
        .expect("intent");
        let before = state.clone();
        let prepared = canonical_route(
            &route("intent", true),
            EntityTxKind::MaterializeCrossJurisdictionSwap,
        )
        .expect("prepared route");
        let error = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &std::collections::BTreeMap::new(),
            &[tx(
                EntityTxKind::MaterializeCrossJurisdictionSwap,
                prepared.clone(),
            )],
            Some("attacker"),
            &authority,
        )
        .expect_err("admission signer mismatch");
        assert!(error.to_string().contains("MATERIALIZE_PROPOSER_INVALID"));
        assert_eq!(state, before);

        let claimed_attacker = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::MaterializeCrossJurisdictionSwap,
            obj(vec![
                ("proposerSignerId", string("attacker")),
                ("route", prepared),
            ]),
        )
        .expect("materialize projection");
        let error = apply_cross_jurisdiction_entity_txs(
            &mut state,
            &std::collections::BTreeMap::new(),
            &[claimed_attacker],
            Some("source-hub-signer"),
            &authority,
        )
        .expect_err("payload proposer mismatch");
        assert!(error.to_string().contains("MATERIALIZE_PROPOSER_INVALID"));
        assert_eq!(state, before);
    }

    #[test]
    fn request_cross_j_clear_requests_dispute_state() {
        let mut state = EntityStateSlice::empty("0xhub", 1);
        state.known_accounts.insert("0xuser".into());
        let route = obj(vec![
            (
                "source",
                obj(vec![
                    ("entityId", string("0xuser")),
                    ("counterpartyEntityId", string("0xhub")),
                ]),
            ),
            ("sourcePull", obj(vec![("pullId", string("pull-1"))])),
        ]);
        let mut swaps = crate::EntityCanonicalCollection::empty();
        swaps.insert("ord-1".into(), route).unwrap();
        state.cross_jurisdiction_swaps = Some(swaps);
        let tx = crate::CanonicalEntityTx::from_frame_projection(
            EntityTxKind::RequestCrossJurisdictionClear,
            obj(vec![("orderId", string("ord-1"))]),
        )
        .unwrap();
        let reqs = cross_jurisdiction_account_view_requests(&state, &[tx]).unwrap();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].account_id, "0xuser");
        assert!(reqs[0].dispute);

        for kind in [
            EntityTxKind::MaterializeCrossJurisdictionClear,
            EntityTxKind::CrossJurisdictionFillNotice,
        ] {
            let tx = crate::CanonicalEntityTx::from_frame_projection(
                kind,
                obj(vec![("orderId", string("ord-1"))]),
            )
            .unwrap();
            let reqs = cross_jurisdiction_account_view_requests(&state, &[tx]).unwrap();
            assert_eq!(reqs.len(), 1);
            assert_eq!(reqs[0].account_id, "0xuser");
            assert!(reqs[0].dispute, "{kind:?} must request dispute state");
        }

        let removed = crate::CanonicalEntityTx::from_frame_projection(
            EntityTxKind::CrossJurisdictionBookOrderRemoved,
            obj(vec![
                ("sourceAccountId", string("0xuser")),
                ("orderId", string("ord-1")),
            ]),
        )
        .unwrap();
        let reqs = cross_jurisdiction_account_view_requests(&state, &[removed]).unwrap();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].account_id, "0xuser");
        assert!(reqs[0].dispute);
    }

    #[test]
    fn request_cross_j_clear_allows_disputed_source_account_past_source_claim_due() {
        let authority = authority(
            "source-hub-signer",
            1,
            "0x1111111111111111111111111111111111111111",
        );
        let source_deadline = 3_661_u64;
        let claim_due_ms = xln_rscore_engine::cross_j_route::source_claim_at_ms(source_deadline);
        let now_ms = claim_due_ms + 100_000;
        assert!(now_ms / 1_000 <= source_deadline);

        let mut prepared = route("active", true);
        set(
            &mut prepared,
            "fillNumerator",
            CanonicalValue::BigInt(BigInt::from(1)),
        )
        .unwrap();
        set(
            &mut prepared,
            "fillDenominator",
            CanonicalValue::BigInt(BigInt::from(1)),
        )
        .unwrap();
        set(
            &mut prepared,
            "filledSourceAmount",
            CanonicalValue::BigInt(BigInt::from(1_000_000_000_000_000_000_u64)),
        )
        .unwrap();
        set(
            &mut prepared,
            "filledTargetAmount",
            CanonicalValue::BigInt(BigInt::from(2_000_000_u64)),
        )
        .unwrap();
        let mut source_pull = field(&prepared, "sourcePull").unwrap().clone();
        set(
            &mut source_pull,
            "fullHash",
            string(&format!("0x{}", "55".repeat(32))),
        )
        .unwrap();
        set(
            &mut source_pull,
            "partialRoot",
            string(&format!("0x{}", "66".repeat(32))),
        )
        .unwrap();
        set(&mut prepared, "sourcePull", source_pull).unwrap();
        let mut target_pull = field(&prepared, "targetPull").unwrap().clone();
        set(
            &mut target_pull,
            "fullHash",
            string(&format!("0x{}", "55".repeat(32))),
        )
        .unwrap();
        set(
            &mut target_pull,
            "partialRoot",
            string(&format!("0x{}", "66".repeat(32))),
        )
        .unwrap();
        set(&mut prepared, "targetPull", target_pull).unwrap();
        let prepared =
            canonical_route(&prepared, EntityTxKind::RequestCrossJurisdictionClear).unwrap();

        let mut state = EntityStateSlice::empty(
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            now_ms,
        );
        state
            .known_accounts
            .insert("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into());
        let mut swaps = crate::EntityCanonicalCollection::empty();
        swaps.insert("order-1".into(), prepared).unwrap();
        state.cross_jurisdiction_swaps = Some(swaps);

        let mut view = crate::local_financial::test_fixtures::account_view();
        view.active = false;
        let mut dispute = crate::local_financial::test_fixtures::dispute_view();
        dispute.status = "disputed".into();
        dispute.active_dispute = Some(obj(vec![("observedOnChain", CanonicalValue::Bool(true))]));
        view.dispute = Some(dispute);
        view.pulls.insert("source-pull".into(), obj(vec![]));
        let accounts = std::collections::BTreeMap::from([(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".into(),
            view,
        )]);
        let clear_tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::RequestCrossJurisdictionClear,
            obj(vec![("orderId", string("order-1"))]),
        )
        .unwrap();
        apply_cross_jurisdiction_entity_txs(
            &mut state,
            &accounts,
            &[clear_tx],
            Some("source-hub-signer"),
            &authority,
        )
        .expect("disputed clear past source_claim_due must succeed");
        let updated = state
            .cross_jurisdiction_swaps
            .as_ref()
            .unwrap()
            .get("order-1")
            .unwrap();
        assert_eq!(text(updated, "status"), Some("clear_requested"));
    }
}

#[cfg(test)]
mod money_pull_abi_tests {
    use super::*;
    #[test]
    fn signed_pull_amount_preserves_uint256_max_and_rejects_noncanonical_zero() {
        for negative in [false, true] {
            let amount = signed_amount(
                Token::Tuple(vec![Token::Bool(negative), Token::Uint(U256::MAX)]),
                EntityTxKind::DisputeStart,
            )
            .expect("full magnitude");
            let max = (BigInt::from(1) << 256_u32) - 1_u8;
            assert_eq!(amount, if negative { -max } else { max });
        }
        assert!(
            signed_amount(
                Token::Tuple(vec![Token::Bool(true), Token::Uint(U256::zero())]),
                EntityTxKind::DisputeStart
            )
            .is_err()
        );
        assert!(signed_amount(Token::Int(U256::one()), EntityTxKind::DisputeStart).is_err());
    }
}
