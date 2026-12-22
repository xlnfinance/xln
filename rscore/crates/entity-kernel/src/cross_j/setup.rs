//! Commands that open a cross-market order. Their sender writes every route
//! field, so a Hub answers with a status line or a typed reject and never
//! stops. Parity target: core/entity/tx/handlers/cross-j/setup.ts.

use super::*;
use xln_rscore_engine::cross_j_route::{canonical_dispute_config, is_canonical_liquid_token};

pub(super) type AccountViews =
    std::collections::BTreeMap<String, crate::local_financial::LocalAccountFinancialView>;

/// Hub-local ceiling per leg; it bounds one uint16 fill step to under 100 USD.
const MAX_USD_MICROS: u64 = 6_500_000_000_000;

fn status(message: String) -> CrossJurisdictionApplyResult {
    CrossJurisdictionApplyResult {
        events: vec![EntityFrameEvent::Status { message }],
        ..Default::default()
    }
}

/// The status line for a route this Entity can take no part in.
pub(super) fn opening_refusal(
    state: &EntityStateSlice,
    tx: &CanonicalEntityTx,
    authority: &EntityFrameAuthority,
) -> Result<Option<String>, EntityKernelError> {
    let register = tx.kind == EntityTxKind::RegisterCrossJurisdictionSwap;
    if register {
        require_opening_route(tx)?;
    }
    let verb = if register { "register" } else { "prepare" };
    let route = match route(tx) {
        Ok(route) => route,
        Err(EntityKernelError::InvalidLocalEntityTx { detail, .. }) => {
            return Ok(Some(format!("❌ Cross-j {verb} invalid route: {detail}")));
        }
        Err(error) => return Err(error),
    };
    validate_route_identity(tx.kind, &route)?;
    let order_id = route_order_id(tx.kind, &route)?;
    let local = normalized(&state.entity_id);
    let is_local = |leg, side| {
        nested_text(&route, leg, side).is_some_and(|entity| normalized(entity) == local)
    };
    let takes_part = is_local("source", "entityId")
        || is_local("source", "counterpartyEntityId")
        || is_local("target", "counterpartyEntityId")
        || (register && is_local("target", "entityId"));
    if !takes_part {
        return Ok(Some(if register {
            format!("❌ Cross-j register {order_id} routed to non-participant entity")
        } else {
            format!("❌ Cross-j prepare {order_id} wrong source hub")
        }));
    }
    if let Some(error) = local_binding_error(state, &route, authority, tx.kind)? {
        return Ok(Some(format!(
            "❌ Cross-j {verb} {order_id} blocked: {error}"
        )));
    }
    if register {
        require_known_tokens(&route, tx.kind)?;
    }
    Ok(None)
}

fn require_opening_route(tx: &CanonicalEntityTx) -> Result<(), EntityKernelError> {
    let incoming = tx
        .frame_data()
        .and_then(|data| field(data, "route"))
        .ok_or_else(|| invalid(tx.kind, "ROUTE_MISSING"))?;
    let order_id = route_order_id(tx.kind, incoming)?;
    // The route hash covers no progress, so a Hub learns traded amounts from the book only.
    if !xln_rscore_engine::cross_j_route::is_opening_route(incoming) {
        return Err(rejected(
            tx.kind,
            format!("CROSS_J_REGISTER_ROUTE_NOT_OPENING:{order_id}"),
        ));
    }
    if field(incoming, "sourcePull").is_none() || field(incoming, "targetPull").is_none() {
        return Err(rejected(
            tx.kind,
            format!("CROSS_J_REGISTER_OPENING_PULLS_MISSING:{order_id}"),
        ));
    }
    Ok(())
}

/// Both legs are priced through the token catalog, so an unknown id must not be stored.
pub(super) fn require_known_tokens(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<(), EntityKernelError> {
    for leg in ["source", "target"] {
        let leg = field(route, leg).ok_or_else(|| invalid(kind, "LEG_MISSING"))?;
        let token = required_u32(leg, "tokenId", kind)?;
        if crate::canonical_token_decimals(token).is_none() {
            let order_id = route_order_id(kind, route)?;
            return Err(rejected(
                kind,
                format!("CROSS_J_TOKEN_METADATA_UNAVAILABLE:{order_id}:{token}"),
            ));
        }
    }
    Ok(())
}

/// Why no Account ever accepts this order, whatever its state. Asked before the intent is stored.
fn permanent_offer_refusal(
    route: &CanonicalValue,
    order_id: &str,
    source_user: &str,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    if text(route, "makerEntityId").map(normalized).as_deref() != Some(source_user) {
        return Ok(Some("Cross-j swap maker must be the source user".into()));
    }
    let terms = |leg| {
        let leg = field(route, leg).ok_or_else(|| invalid(kind, "LEG_MISSING"))?;
        let decimals = crate::canonical_token_decimals(required_u32(leg, "tokenId", kind)?)
            .ok_or_else(|| invalid(kind, "TOKEN_METADATA_MISSING"))?;
        Ok::<_, EntityKernelError>((required_bigint(leg, "amount", kind)?, decimals))
    };
    let (source, source_decimals) = terms("source")?;
    let (target, target_decimals) = terms("target")?;
    let source_is_base = xln_rscore_engine::cross_j_route::canonical_source_is_base(route)
        .map_err(|detail| rejected(kind, detail))?;
    Ok(xln_rscore_engine::cross_j_offer_terms_error(
        order_id,
        source_is_base,
        (&source, source_decimals),
        (&target, target_decimals),
    ))
}

/// The route must quote the clock this exact source Account committed.
fn source_clock_error(
    account_views: &AccountViews,
    route: &CanonicalValue,
    peer: &str,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    let order_id = route_order_id(kind, route)?;
    let Some(view) = account_views.get(peer) else {
        return Ok(Some(format!(
            "CROSS_J_PREPARED_SOURCE_ACCOUNT_MISSING:{order_id}"
        )));
    };
    let expected = canonical_dispute_config(route, "sourceDisputeConfig")
        .map_err(|detail| rejected(kind, detail))?;
    let actual = (
        view.dispute_config.left_response_seconds(),
        view.dispute_config.right_response_seconds(),
    );
    Ok((actual != expected).then(|| {
        format!(
            "CROSS_J_PREPARED_SOURCE_ACCOUNT_CLOCK_MISMATCH:{order_id}:actual={},{}:route={},{}",
            actual.0, actual.1, expected.0, expected.1
        )
    }))
}

/// Why the proposer's Pulls do not open the stored intent, or `None`.
/// TS `validatePreparedCrossJurisdictionRoute`.
pub(super) fn prepared_route_error(
    state: &EntityStateSlice,
    account_views: &AccountViews,
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    if text(route, "status") != Some("target_prepared") {
        return Ok(Some("CROSS_J_PREPARED_STATUS_INVALID".into()));
    }
    let Some(prepared_at) = unsigned(route, "updatedAt").filter(|at| *at > 0) else {
        return Ok(Some("CROSS_J_PREPARED_TIMESTAMP_INVALID".into()));
    };
    // Validators have no common millisecond clock.
    if prepared_at > state.timestamp.saturating_add(crate::TIMESTAMP_DRIFT_MS) {
        return Ok(Some("CROSS_J_PREPARED_TIMESTAMP_FUTURE".into()));
    }
    if let Err(error) = xln_rscore_engine::cross_j_route::validate_pull_binding(route) {
        return Ok(Some(error));
    }
    let source_user = nested_text(route, "source", "entityId")
        .map(normalized)
        .unwrap_or_default();
    source_clock_error(account_views, route, &source_user, kind)
}

fn canonical_bytes(
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<Vec<u8>, EntityKernelError> {
    encode_canonical_consensus_bytes(route)
        .map_err(|error| invalid(kind, format!("ROUTE_ENCODE:{error}")))
}

pub(super) fn same_route(
    left: &CanonicalValue,
    right: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<bool, EntityKernelError> {
    Ok(canonical_bytes(left, kind)? == canonical_bytes(right, kind)?)
}

/// Every byte of the stored intent except the pulls and the progress marks.
/// The route hash alone omits fields, so it cannot prove this.
pub(super) fn names_stored_intent(
    route: &CanonicalValue,
    stored: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<bool, EntityKernelError> {
    let mut intent = route.clone();
    remove(&mut intent, "sourcePull")?;
    remove(&mut intent, "targetPull")?;
    for name in ["status", "updatedAt"] {
        if let Some(value) = field(stored, name) {
            set(&mut intent, name, value.clone())?;
        }
    }
    same_route(&intent, stored, kind)
}

pub(super) fn apply_prepare(
    state: &mut EntityStateSlice,
    account_views: &AccountViews,
    tx: &CanonicalEntityTx,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let route = route(tx)?;
    let party = |leg, side| normalized(nested_text(&route, leg, side).unwrap_or_default());
    let local = normalized(&state.entity_id);
    let source_user = party("source", "entityId");
    if local == source_user || local == party("target", "counterpartyEntityId") {
        let source_hub = party("source", "counterpartyEntityId");
        let source_hub = (local == source_user).then_some(source_hub);
        return authorize_intent(state, account_views, &route, source_hub, tx.kind);
    }
    prepare_intent(state, account_views, route, &source_user, tx.kind)
}

/// The user's own Entity records what it signed; the source leg also asks the Hub.
fn authorize_intent(
    state: &mut EntityStateSlice,
    account_views: &AccountViews,
    route: &CanonicalValue,
    source_hub: Option<String>,
    kind: EntityTxKind,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let order_id = route_order_id(kind, route)?.to_string();
    let refuse = |code: &str| Err(rejected(kind, format!("{code}:{order_id}")));
    if field(route, "sourcePull").is_some() {
        return refuse("CROSS_J_USER_AUTH_PREPARED_FORBIDDEN");
    }
    if text(route, "status") != Some("intent") {
        return refuse("CROSS_J_USER_AUTH_INTENT_INVALID");
    }
    if let Some(error) = route_lifetime::expiry_error(route, state.timestamp) {
        return Err(rejected(
            kind,
            format!("CROSS_J_USER_AUTH_EXPIRY:{order_id}:{error}"),
        ));
    }
    if let Some(hub) = &source_hub
        && let Some(error) = source_clock_error(account_views, route, hub, kind)?
    {
        return Err(invalid(kind, error));
    }
    // A sibling dispute needs every participant's signer later.
    for signer in [
        "sourceSignerId",
        "sourceHubSignerId",
        "targetHubSignerId",
        "targetSignerId",
    ] {
        if text(route, signer).is_none_or(|signer| trim_ecmascript(signer).is_empty()) {
            return refuse(&format!("CROSS_J_{signer}_MISSING"));
        }
    }
    // Opening consumed the first permission. A second one would let the same Pulls lock again
    // after their secrets are public.
    let opened = state.cross_jurisdiction_swaps.as_ref();
    if opened.is_some_and(|routes| routes.get(&order_id).is_some()) {
        return refuse("CROSS_J_USER_AUTH_ALREADY_OPENED");
    }
    let inserted = insert_exact(
        &mut state.cross_jurisdiction_authorizations,
        &order_id,
        route.clone(),
        kind,
    )?;
    let role = if source_hub.is_some() {
        "source"
    } else {
        "target"
    };
    let mut result = status(if inserted {
        format!("🌉 Cross-j swap {order_id} authorized by {role} user")
    } else {
        format!("🌉 Cross-j swap {order_id} auth retry re-emitted by {role} user")
    });
    if let Some(hub) = source_hub {
        let request = route_tx(EntityTxKind::PrepareCrossJurisdictionSwap, route)?;
        result.outputs = vec![routed_for_route(route, &hub, vec![request], kind)?];
    }
    Ok(result)
}

/// The source Hub stores the intent; its proposer adds the pulls in a later command.
fn prepare_intent(
    state: &mut EntityStateSlice,
    account_views: &AccountViews,
    route: CanonicalValue,
    source_user: &str,
    kind: EntityTxKind,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let order_id = route_order_id(kind, &route)?.to_string();
    if field(&route, "sourcePull").is_some() {
        return Ok(status(format!(
            "❌ Cross-j prepare {order_id} rejected: prepared payloads require the hub proposer lane"
        )));
    }
    if text(&route, "status") != Some("intent") {
        return Err(rejected(
            kind,
            format!("CROSS_J_RAW_PREPARE_STATUS_INVALID:{order_id}"),
        ));
    }
    require_known_tokens(&route, kind)?;
    if let Some(refusal) = permanent_offer_refusal(&route, &order_id, source_user, kind)? {
        return Err(rejected(
            kind,
            format!("CROSS_J_RAW_PREPARE_OFFER_INVALID:{refusal}"),
        ));
    }
    if let Some(error) = route_lifetime::expiry_error(&route, state.timestamp) {
        return Ok(status(format!(
            "❌ Cross-j prepare {order_id} blocked: {error}"
        )));
    }
    if let Some(error) = source_clock_error(account_views, &route, source_user, kind)? {
        return Ok(status(format!(
            "❌ Cross-j prepare {order_id} blocked: {error}"
        )));
    }
    let swaps = collection(&mut state.cross_jurisdiction_swaps);
    if let Some(stored) = swaps.get(&order_id) {
        return answer_repeated_intent(stored, &route, &order_id, kind);
    }
    if let Some(error) = route_lifetime::waiting_place_error(state, account_views, source_user) {
        return Ok(status(format!(
            "❌ Cross-j prepare {order_id} blocked: {error}"
        )));
    }
    route_lifetime::store(state, route)?;
    let mut result = status(format!(
        "🌉 Cross-j swap {order_id} awaiting source-hub proposer commitments"
    ));
    let local = normalized(&state.entity_id);
    result.outputs = vec![LocalEntityOutput::non_mutating_wake(local)];
    Ok(result)
}

/// A user resends his intent until he sees the offer, so a repeat is honest and
/// changes nothing. The same order id with other terms is a typed reject.
fn answer_repeated_intent(
    stored: &CanonicalValue,
    route: &CanonicalValue,
    order_id: &str,
    kind: EntityTxKind,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let opened = field(stored, "sourcePull").is_some() || field(stored, "targetPull").is_some();
    let honest = if opened {
        text(stored, "routeHash") == text(route, "routeHash")
    } else if terminal_route(stored) {
        names_stored_intent(route, stored, kind)?
    } else {
        same_route(route, stored, kind)?
    };
    if !honest {
        return Err(rejected(kind, format!("CONFLICT:{order_id}")));
    }
    Ok(if opened {
        status(format!(
            "🌉 Cross-j prepare {order_id} already materialized; replay ignored"
        ))
    } else {
        Default::default()
    })
}

/// Why the source Hub refuses an order of this size before any Account lock.
/// Without a committed authority ask there is no price, and no limit: price
/// discovery must not stop swaps.
pub(super) fn usd_cap_error(
    state: &EntityStateSlice,
    route: &CanonicalValue,
    kind: EntityTxKind,
) -> Result<Option<String>, EntityKernelError> {
    let source = field(route, "source").ok_or_else(|| invalid(kind, "SOURCE_MISSING"))?;
    let token = required_u32(source, "tokenId", kind)?;
    let Some(price) = usd_price_ticks(state, token, kind)? else {
        return Ok(None);
    };
    let decimals = crate::canonical_token_decimals(token)
        .ok_or_else(|| invalid(kind, "GIVE_TOKEN_METADATA_MISSING"))?;
    let unit = BigInt::from(10).pow(decimals) * crate::ORDERBOOK_PRICE_SCALE;
    let scaled = required_bigint(source, "amount", kind)? * price * 1_000_000;
    let micros = (scaled + &unit - 1) / unit;
    if micros <= MAX_USD_MICROS.into() {
        return Ok(None);
    }
    let order_id = route_order_id(kind, route)?;
    Ok(Some(format!(
        "CROSS_J_BOOK_USD_CAP_EXCEEDED:order={order_id}:leg=source:usdMicros={micros}:cap={MAX_USD_MICROS}"
    )))
}

fn usd_price_ticks(
    state: &EntityStateSlice,
    token: u32,
    kind: EntityTxKind,
) -> Result<Option<BigInt>, EntityKernelError> {
    if is_canonical_liquid_token(token) {
        return Ok(Some(crate::ORDERBOOK_PRICE_SCALE.into()));
    }
    let (Some(orderbook), Some(metadata)) = (&state.orderbook, &state.orderbook_metadata) else {
        return Ok(None);
    };
    let reference = metadata.hub_profile.reference_token_id;
    if !is_canonical_liquid_token(reference) {
        return Err(invalid(
            kind,
            format!("CROSS_J_BOOK_USD_REFERENCE_INVALID:token={reference}"),
        ));
    }
    let pair = format!("{}/{}", token.min(reference), token.max(reference));
    let ask = orderbook.books.get(&pair);
    let ask = ask.map(|book| &book.last_accepted_usd_ask_price_ticks);
    Ok(ask.filter(|ticks| ticks.sign() == Sign::Plus).cloned())
}
