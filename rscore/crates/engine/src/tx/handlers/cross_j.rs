//! Canonical cross-j Account transitions.
//!
//! The nested route/proof objects remain `CanonicalValue` so the Rust engine
//! commits exactly the TS bytes. Offer admission validates the exact TS route
//! shape before canonicalization; mutations remain Account-owned.

use num_bigint::BigInt;
use sha3::{Digest as _, Keccak256};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, encode_account_state_value};

use crate::swap::{MAX_ACCOUNT_CROSS_J_SWAP_OFFERS, MAX_ACCOUNT_SWAP_OFFERS};
use crate::tx::apply_types::MutationDecision;
use crate::tx::offdelta::validate_transfer;
use crate::{
    AccountRejection, AccountReplica, Side, StateError, TokenId, TransitionError,
    ValidationRejection,
};

const MAX_FILL_RATIO: u64 = 65_535;

type Fields = Vec<(String, CanonicalValue)>;

fn reject(message: impl Into<String>) -> MutationDecision {
    MutationDecision::rejected(AccountRejection::Validation(
        ValidationRejection::AccountTx {
            message: message.into(),
        },
    ))
}

fn fields(value: &CanonicalValue) -> Result<&Fields, String> {
    match value {
        CanonicalValue::Object(fields) => Ok(fields),
        _ => Err("Cross-j transaction data must be an object".into()),
    }
}

fn get<'a>(fields: &'a Fields, key: &str) -> Option<&'a CanonicalValue> {
    fields
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value)
}

fn required<'a>(fields: &'a Fields, key: &str) -> Result<&'a CanonicalValue, String> {
    get(fields, key).ok_or_else(|| format!("Cross-j field missing: {key}"))
}

fn object<'a>(fields: &'a Fields, key: &str) -> Result<&'a Fields, String> {
    self::fields(required(fields, key)?)
}

fn string(fields: &Fields, key: &str) -> Result<String, String> {
    match required(fields, key)? {
        CanonicalValue::String(value) => Ok(value.clone()),
        _ => Err(format!("Cross-j field must be string: {key}")),
    }
}

fn optional_string(fields: &Fields, key: &str) -> Result<Option<String>, String> {
    match get(fields, key) {
        None => Ok(None),
        Some(CanonicalValue::String(value)) => Ok(Some(value.clone())),
        _ => Err(format!("Cross-j field must be string: {key}")),
    }
}

fn bigint(fields: &Fields, key: &str) -> Result<BigInt, String> {
    match required(fields, key)? {
        CanonicalValue::BigInt(value) => Ok(value.clone()),
        _ => Err(format!("Cross-j field must be bigint: {key}")),
    }
}

fn number_u64(value: &CanonicalNumber, key: &str) -> Result<u64, String> {
    let text = value.as_str();
    if text.contains(['.', 'e', 'E']) {
        return Err(format!("Cross-j field must be integer: {key}"));
    }
    text.parse()
        .map_err(|_| format!("Cross-j field out of range: {key}"))
}

fn uint(fields: &Fields, key: &str) -> Result<u64, String> {
    match required(fields, key)? {
        CanonicalValue::Number(value) => number_u64(value, key),
        _ => Err(format!("Cross-j field must be number: {key}")),
    }
}

fn number(value: u64) -> Result<CanonicalValue, String> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| error.to_string())
}

fn hex_bytes(value: &str, expected: usize, field: &str) -> Result<Vec<u8>, String> {
    let payload = value
        .strip_prefix("0x")
        .filter(|payload| payload.len() == expected * 2)
        .ok_or_else(|| format!("Invalid {field}"))?;
    hex::decode(payload).map_err(|_| format!("Invalid {field}"))
}

fn variable_hex_bytes(value: &str, field: &str) -> Result<Vec<u8>, String> {
    let payload = value
        .strip_prefix("0x")
        .filter(|payload| payload.len() % 2 == 0)
        .ok_or_else(|| format!("Invalid {field}"))?;
    hex::decode(payload).map_err(|_| format!("Invalid {field}"))
}

fn normalized_hex(value: &str, expected: usize, field: &str) -> Result<String, String> {
    hex_bytes(value, expected, field)?;
    Ok(value.to_ascii_lowercase())
}

fn abs(value: &BigInt) -> BigInt {
    if value < &BigInt::from(0) {
        -value
    } else {
        value.clone()
    }
}

fn map_state(error: StateError) -> TransitionError {
    TransitionError::InvalidState(error)
}

fn binding_from_route(route: &Fields, leg: &str) -> Result<CanonicalValue, String> {
    let mut binding = vec![
        (
            "orderId".into(),
            CanonicalValue::String(string(route, "orderId")?),
        ),
        (
            "routeHash".into(),
            CanonicalValue::String(string(route, "routeHash")?),
        ),
        ("leg".into(), CanonicalValue::String(leg.into())),
    ];
    if let Some(value) = get(route, "status") {
        binding.push(("status".into(), value.clone()));
    }
    Ok(CanonicalValue::Object(binding))
}

fn same_canonical_object(left: &CanonicalValue, right: &CanonicalValue) -> Result<bool, String> {
    // Object insertion order is not protocol state: the canonical Account
    // encoder sorts keys in the same UTF-16 order as TypeScript. Comparing
    // `CanonicalValue::Object` directly would reject an exact wire value just
    // because its decoder emitted `[leg, orderId, ...]` while this module built
    // `[orderId, routeHash, leg, ...]`.
    let encode = |value: &CanonicalValue| {
        encode_account_state_value(value)
            .map_err(|error| format!("Cross-j canonical binding encode failed: {error}"))
    };
    Ok(encode(left)? == encode(right)?)
}

pub(crate) fn cross_market_source_is_base(
    policy: &crate::SwapMarketPolicy,
    route: &CanonicalValue,
) -> Result<bool, String> {
    let route = fields(route)?;
    let source = object(route, "source")?;
    let target = object(route, "target")?;
    let source_token =
        u32::try_from(uint(source, "tokenId")?).map_err(|_| "Cross-j source token invalid")?;
    let target_token =
        u32::try_from(uint(target, "tokenId")?).map_err(|_| "Cross-j target token invalid")?;
    let source_liquid = policy.liquid(source_token);
    let target_liquid = policy.liquid(target_token);
    if source_liquid != target_liquid {
        return Ok(!source_liquid);
    }
    let source_key = format!(
        "{}:{}",
        string(source, "jurisdiction")?.trim().to_ascii_lowercase(),
        source_token,
    );
    let target_key = format!(
        "{}:{}",
        string(target, "jurisdiction")?.trim().to_ascii_lowercase(),
        target_token,
    );
    Ok(source_key <= target_key)
}

pub(crate) fn validate_swap_offer_route(
    account: &AccountReplica,
    route_value: &CanonicalValue,
    offer_id: &str,
    give_token_id: u32,
    want_token_id: u32,
    proposer: Side,
) -> Result<Side, String> {
    super::cross_j_route_shape::validate(route_value)
        .map_err(|detail| format!("CROSS_J_SWAP_OFFER_ROUTE_INVALID:{detail}"))?;
    let route = fields(route_value)?;
    if string(route, "status")? != "resting"
        || get(route, "sourcePull").is_none()
        || get(route, "targetPull").is_none()
    {
        return Err("Cross-j swap must be prepared before entering the book".into());
    }
    let canonical_hash = canonical_offer_route_hash(route_value)?;
    let identity = account.state().identity();
    let left = identity.left().as_hex().to_ascii_lowercase();
    let right = identity.right().as_hex().to_ascii_lowercase();
    let maker = string(route, "makerEntityId")?.to_ascii_lowercase();
    let maker_side = if maker == left {
        Side::Left
    } else if maker == right {
        Side::Right
    } else {
        return Err("Cross-j swap maker is not an Account endpoint".into());
    };
    let proposer_id = identity.entity(proposer).as_hex().to_ascii_lowercase();
    let source = object(route, "source")?;
    if proposer_id != maker
        && proposer_id != string(source, "counterpartyEntityId")?.to_ascii_lowercase()
    {
        return Err("Cross-j swap proposer must be the maker or source hub".into());
    }
    if string(route, "orderId")? != offer_id {
        return Err("Cross-j offer id is not the route order id".into());
    }
    if uint(source, "tokenId")? != u64::from(give_token_id)
        || uint(object(route, "target")?, "tokenId")? != u64::from(want_token_id)
    {
        return Err("Cross-j offer token route mismatch".into());
    }
    let source_pull = object(route, "sourcePull")?;
    let pull_id = string(source_pull, "pullId")?;
    let paired = account
        .state()
        .pull(&pull_id)
        .ok_or("Cross-j swap offer requires paired source pull lock")?;
    let paired = fields(paired)?;
    if uint(paired, "tokenId")? != uint(source_pull, "tokenId")?
        || uint(paired, "tokenId")? != u64::from(give_token_id)
        || bigint(paired, "amount")? != bigint(source_pull, "signedAmount")?
        || !string(paired, "fullHash")?.eq_ignore_ascii_case(&string(source_pull, "fullHash")?)
        || uint(paired, "deadline")? != uint(source_pull, "deadline")?
        || !string(paired, "partialRoot")?
            .eq_ignore_ascii_case(&string(source_pull, "partialRoot")?)
    {
        return Err("Cross-j swap offer source pull mismatch".into());
    }
    let binding = object(paired, "crossJurisdiction")?;
    if string(binding, "leg")? != "source"
        || string(binding, "orderId")? != string(route, "orderId")?
        || !string(binding, "routeHash")?.eq_ignore_ascii_case(&canonical_hash)
    {
        return Err("Cross-j source pull binding mismatch".into());
    }
    Ok(maker_side)
}

/// Parity target: `validateCrossJurisdictionSourceBinding`
/// (core/account/tx/handlers/swap/offer/cross-j-binding.ts). The peer-authored
/// route is recomputed to its canonical hash; a claimed routeHash that is not
/// that hash, or a route that cannot be canonicalized, rejects this offer with
/// the TypeScript reason text. The binding is then judged against the
/// canonical hash, never against the peer's claim.
fn canonical_offer_route_hash(route_value: &CanonicalValue) -> Result<String, String> {
    let canonical = crate::cross_j_route::canonical_route(route_value)
        .map_err(|detail| format!("CROSS_J_SWAP_OFFER_ROUTE_INVALID:{detail}"))?;
    string(fields(&canonical)?, "routeHash")
}

fn route_leg<'a>(route: &'a Fields, leg: &str) -> Result<&'a Fields, String> {
    object(route, leg)
}

fn pull_leg<'a>(route: &'a Fields, leg: &str) -> Result<&'a Fields, String> {
    object(
        route,
        if leg == "source" {
            "sourcePull"
        } else {
            "targetPull"
        },
    )
}

fn live_cross_pull_count(account: &AccountReplica) -> usize {
    account
        .state()
        .pulls()
        .filter(|(_, pull)| {
            fields(pull)
                .ok()
                .is_some_and(|value| get(value, "crossJurisdiction").is_some())
        })
        .count()
}

struct AdmittedPull {
    pull_id: String,
    token_id: TokenId,
    amount: BigInt,
    pull: Vec<(String, CanonicalValue)>,
}

impl AdmittedPull {
    /// A negative amount names the left side as the payer.
    fn payer(&self) -> Side {
        if self.amount < BigInt::from(0) {
            Side::Left
        } else {
            Side::Right
        }
    }
}

/// Checks that need neither capacity nor gas, in the order of TS
/// `getPullLockCoreAdmissionError`: the first failure names the refusal.
fn admit_pull_lock(
    account: &AccountReplica,
    data: &CanonicalValue,
) -> Result<AdmittedPull, String> {
    let data = fields(data)?;
    let pull_id = string(data, "pullId")?;
    let token_raw = uint(data, "tokenId")?;
    let amount = bigint(data, "amount")?;
    let full_hash = string(data, "fullHash")?;
    let partial_root = string(data, "partialRoot")?;
    let binding = object(data, "crossJurisdiction")?;
    validate_pull_route(account, data, binding)?;
    validate_new_pull_slot(account, &pull_id)?;
    validate_pull_hashes(account, &full_hash, &partial_root, binding)?;
    let token_id = u32::try_from(token_raw)
        .ok()
        .and_then(|id| TokenId::new(id).ok())
        .ok_or("Invalid pull tokenId")?;
    if amount == BigInt::from(0) {
        return Err("Pull amount must be non-zero".into());
    }
    let absolute = abs(&amount);
    if absolute > (BigInt::from(1) << 256_usize) - 1_u8 {
        return Err(format!("Pull amount out of bounds: {absolute}"));
    }
    let pull = vec![
        ("pullId".into(), CanonicalValue::String(pull_id.clone())),
        ("tokenId".into(), number(token_raw)?),
        ("amount".into(), CanonicalValue::BigInt(amount.clone())),
        ("claimedRatio".into(), number(0)?),
        ("deadline".into(), number(uint(data, "deadline")?)?),
        ("fullHash".into(), CanonicalValue::String(full_hash)),
        ("partialRoot".into(), CanonicalValue::String(partial_root)),
        (
            "crossJurisdiction".into(),
            CanonicalValue::Object(binding.clone()),
        ),
    ];
    Ok(AdmittedPull {
        pull_id,
        token_id,
        amount,
        pull,
    })
}

/// TS `validateCrossJurisdictionPullRoute`.
fn validate_pull_route(
    account: &AccountReplica,
    data: &Fields,
    binding: &Fields,
) -> Result<(), String> {
    let route = object(data, "crossJurisdictionRoute")?;
    // TS `validateCrossJurisdictionPullRoute`: the supplied route must be
    // its own canonical form (defaults filled, routeHash recomputed).
    let supplied = CanonicalValue::Object(route.to_vec());
    super::cross_j_route_shape::validate(&supplied)
        .map_err(|detail| format!("Cross-j pull route invalid: {detail}"))?;
    let canonical = crate::cross_j_route::canonical_route(&supplied)
        .map_err(|detail| format!("Cross-j pull route invalid: {detail}"))?;
    if !same_canonical_object(&canonical, &supplied)? {
        return Err("Cross-j pull route is not canonical".into());
    }
    crate::cross_j_route::validate_pull_binding(&canonical)?;
    if string(binding, "status")? != "resting" || !super::cross_j_route_shape::is_opening(route) {
        return Err("Cross-j pull opening must be a zero-progress resting route".into());
    }
    let leg = string(binding, "leg")?;
    if leg != "source" && leg != "target" {
        return Err("Cross-j pull binding leg invalid".into());
    }
    if !same_canonical_object(
        &CanonicalValue::Object(binding.clone()),
        &binding_from_route(route, &leg)?,
    )? {
        return Err("Cross-j pull binding does not match route".into());
    }
    let route_pull = pull_leg(route, &leg)?;
    if string(route_pull, "pullId")? != string(data, "pullId")?
        || uint(route_pull, "tokenId")? != uint(data, "tokenId")?
        || bigint(route_pull, "signedAmount")? != bigint(data, "amount")?
        || uint(route_pull, "deadline")? != uint(data, "deadline")?
        || normalized_hex(&string(route_pull, "fullHash")?, 32, "route fullHash")?
            != string(data, "fullHash")?
        || normalized_hex(&string(route_pull, "partialRoot")?, 32, "route partialRoot")?
            != string(data, "partialRoot")?
    {
        return Err("Cross-j pull terms do not match route".into());
    }
    let route_leg = route_leg(route, &leg)?;
    let left = account
        .state()
        .identity()
        .left()
        .as_hex()
        .to_ascii_lowercase();
    let right = account
        .state()
        .identity()
        .right()
        .as_hex()
        .to_ascii_lowercase();
    let entity = string(route_leg, "entityId")?.to_ascii_lowercase();
    let counterparty = string(route_leg, "counterpartyEntityId")?.to_ascii_lowercase();
    if !matches!(entity.as_str(), value if value == left || value == right)
        || !matches!(counterparty.as_str(), value if value == left || value == right)
    {
        return Err("Cross-j pull Account endpoints do not match route leg".into());
    }
    let domain = account.state().identity().domain();
    let expected_stack = format!(
        "stack:{}:{}",
        domain.chain_id(),
        domain.depository_address().as_hex().to_ascii_lowercase(),
    );
    if string(route_leg, "jurisdiction")?.to_ascii_lowercase() != expected_stack {
        return Err("Cross-j pull jurisdiction does not match Account domain".into());
    }
    Ok(())
}

/// Cross-market orders this Account can still open beside its committed ones.
pub fn cross_j_free_places(account: &AccountReplica) -> usize {
    MAX_ACCOUNT_CROSS_J_SWAP_OFFERS.saturating_sub(live_cross_pull_count(account))
}

/// Whether this Account has a free place for one more pull.
pub fn validate_new_pull_slot(account: &AccountReplica, pull_id: &str) -> Result<(), String> {
    if pull_id.is_empty() || pull_id.contains(':') {
        return Err("Invalid pullId".into());
    }
    if account.state().pull(pull_id).is_some() {
        return Err(format!("Pull {pull_id} already exists"));
    }
    if account.state().pull_count() >= MAX_ACCOUNT_SWAP_OFFERS {
        return Err("Too many open pulls".into());
    }
    if live_cross_pull_count(account) >= MAX_ACCOUNT_CROSS_J_SWAP_OFFERS {
        return Err(format!(
            "Too many open cross-j pulls: max {MAX_ACCOUNT_CROSS_J_SWAP_OFFERS}"
        ));
    }
    Ok(())
}

fn validate_pull_hashes(
    account: &AccountReplica,
    full_hash: &str,
    partial_root: &str,
    binding: &Fields,
) -> Result<(), String> {
    // Preserve identical state bytes in TS/Rust: reject noncanonical case.
    if !crate::cross_j_route::canonical_pull_hash(full_hash)
        || !crate::cross_j_route::canonical_pull_hash(partial_root)
    {
        return Err("Invalid pull hashladder commitment".into());
    }
    let order_id = string(binding, "orderId")?;
    for (_, existing) in account.state().pulls() {
        let existing = fields(existing)?;
        let existing_binding =
            get(existing, "crossJurisdiction").and_then(|value| fields(value).ok());
        if existing_binding
            .is_some_and(|value| string(value, "orderId").ok().as_deref() == Some(&order_id))
        {
            continue;
        }
        if optional_string(existing, "fullHash")?
            .is_some_and(|value| value.eq_ignore_ascii_case(full_hash))
            || optional_string(existing, "partialRoot")?
                .is_some_and(|value| value.eq_ignore_ascii_case(partial_root))
        {
            return Err(format!(
                "Pull hash material collides with live pull {}",
                string(existing, "pullId")?
            ));
        }
    }
    Ok(())
}

/// Entity registration asks the Account's owner worker before it queues a lock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PullLockPreflight {
    pub payer: Side,
    pub token_id: TokenId,
    pub amount: BigInt,
    /// Committed capacity of the payer, before anything uncommitted.
    pub available: BigInt,
    pub gas_error: Option<String>,
}

impl PullLockPreflight {
    /// Same order as Account apply: capacity first, then dispute gas.
    pub fn refusal(&self, reserved: &BigInt) -> Option<String> {
        let available = &self.available - reserved;
        if self.amount > available {
            return Some(capacity_error(&self.amount, &available));
        }
        self.gas_error.clone()
    }
}

fn capacity_error(need: &BigInt, available: &BigInt) -> String {
    format!("Insufficient pull capacity: need {need}, available {available}")
}

fn opening_gas_error(
    account: &AccountReplica,
    token_id: TokenId,
) -> Result<Option<String>, StateError> {
    let new_token = usize::from(account.state().delta(token_id).is_none());
    crate::tx::dispute_gas_budget::projected_charge(account, new_token, 1)
        .map(crate::tx::dispute_gas_budget::budget_error)
}

/// Non-mutating; the inner error is a refusal that no capacity can lift.
pub fn pull_lock_preflight(
    account: &AccountReplica,
    data: &CanonicalValue,
) -> Result<Result<PullLockPreflight, String>, StateError> {
    let admitted = match admit_pull_lock(account, data) {
        Ok(admitted) => admitted,
        Err(error) => return Ok(Err(error)),
    };
    let payer = admitted.payer();
    let delta = account.state().delta_or_zero(admitted.token_id)?;
    Ok(Ok(PullLockPreflight {
        payer,
        token_id: admitted.token_id,
        amount: abs(&admitted.amount),
        available: delta.perspective(payer).out_capacity,
        gas_error: opening_gas_error(account, admitted.token_id)?,
    }))
}

pub(crate) fn apply_pull_lock(
    account: &mut AccountReplica,
    data: &CanonicalValue,
    _proposer: Side,
    current_height: u64,
    current_timestamp: u64,
) -> Result<MutationDecision, TransitionError> {
    let admitted = match admit_pull_lock(account, data) {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    let payer = admitted.payer();
    let absolute = abs(&admitted.amount);
    let mut delta = account
        .state()
        .delta_or_zero(admitted.token_id)
        .map_err(map_state)?;
    let available = delta.perspective(payer).out_capacity;
    if absolute > available {
        return Ok(MutationDecision::rejected(
            AccountRejection::ExposureCapacity {
                message: capacity_error(&absolute, &available),
            },
        ));
    }
    match opening_gas_error(account, admitted.token_id) {
        Ok(None) => {}
        Ok(Some(error)) => return Ok(reject(error)),
        Err(error) => return Ok(reject(error.to_string())),
    }
    if let Err(error) = delta.add_hold(payer, &absolute) {
        return Ok(reject(error.message()));
    }
    let mut pull = admitted.pull;
    for (key, value) in [
        ("createdHeight", current_height),
        ("createdTimestamp", current_timestamp),
    ] {
        match number(value) {
            Ok(value) => pull.push((key.into(), value)),
            Err(error) => return Ok(reject(error)),
        }
    }
    account.state_mut().put_delta(delta).map_err(map_state)?;
    account
        .state_mut()
        .put_pull(&admitted.pull_id, CanonicalValue::Object(pull))
        .map_err(map_state)?;
    Ok(MutationDecision::applied(vec![format!(
        "🪝 Pull locked: {}... amount {} token{}",
        crate::state::identity::js_prefix(&admitted.pull_id, 8),
        admitted.amount,
        admitted.token_id.get(),
    )]))
}

pub(crate) fn decode_ladder_ratio(binary: &str) -> Result<u64, String> {
    let bytes = variable_hex_bytes(binary, "cross-j close binary")?;
    match bytes.len() {
        0 => Ok(0),
        32 => Ok(MAX_FILL_RATIO),
        130 => {
            let ratio = u64::from(u16::from_be_bytes([bytes[0], bytes[1]]));
            if ratio == 0 || ratio == MAX_FILL_RATIO {
                return Err("HASHLADDER_PARTIAL_BINARY_RATIO_INVALID".into());
            }
            Ok(ratio)
        }
        length => Err(format!("HASHLADDER_BINARY_INVALID_LENGTH:{length}")),
    }
}

pub(crate) fn verify_ladder(
    full_hash: &str,
    partial_root: &str,
    binary: &str,
) -> Result<u64, String> {
    let bytes = variable_hex_bytes(binary, "cross-j close binary")?;
    if bytes.is_empty() {
        return Ok(0);
    }
    if bytes.len() == 32 {
        let actual: [u8; 32] = Keccak256::digest(&bytes).into();
        if format!("0x{}", hex::encode(actual)) != normalized_hex(full_hash, 32, "fullHash")? {
            return Err("HASHLADDER_BINARY_VERIFY_FAILED".into());
        }
        return Ok(MAX_FILL_RATIO);
    }
    if bytes.len() != 130 {
        return Err(format!("HASHLADDER_BINARY_INVALID_LENGTH:{}", bytes.len()));
    }
    let ratio = u64::from(u16::from_be_bytes([bytes[0], bytes[1]]));
    if ratio == 0 || ratio == MAX_FILL_RATIO {
        return Err("HASHLADDER_PARTIAL_BINARY_RATIO_INVALID".into());
    }
    let nibbles = [
        (ratio >> 12) & 15,
        (ratio >> 8) & 15,
        (ratio >> 4) & 15,
        ratio & 15,
    ];
    let mut roots = Vec::with_capacity(128);
    for (index, steps) in nibbles.into_iter().enumerate() {
        let mut node = bytes[2 + index * 32..2 + (index + 1) * 32].to_vec();
        for _ in 0..steps {
            node = Keccak256::digest(&node).to_vec();
        }
        roots.extend_from_slice(&node);
    }
    let actual: [u8; 32] = Keccak256::digest(&roots).into();
    if format!("0x{}", hex::encode(actual)) != normalized_hex(partial_root, 32, "partialRoot")? {
        return Err("HASHLADDER_BINARY_VERIFY_FAILED".into());
    }
    Ok(ratio)
}

/// A paid source close needs time to port the reveal. A zero fill releases the hold only.
fn source_close_expired(pull: &CanonicalValue, ratio: u64, timestamp: u64) -> Result<bool, String> {
    let pull = fields(pull)?;
    Ok(
        string(object(pull, "crossJurisdiction")?, "leg")? == "source"
            && ratio > 0
            && timestamp / 1_000 > uint(pull, "deadline")?,
    )
}

pub(crate) fn apply_pull_close(
    account: &mut AccountReplica,
    data: &CanonicalValue,
    proposer: Side,
    current_timestamp: u64,
) -> Result<MutationDecision, TransitionError> {
    let data = match fields(data) {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    let pull_id = match string(data, "pullId") {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    let Some(pull_value) = account.state().pull(&pull_id).cloned() else {
        return Ok(reject(format!(
            "Cross-j close pull missing: {}...",
            crate::state::identity::js_prefix(&pull_id, 8),
        )));
    };
    let proof = match object(data, "proof") {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    let ratio = match uint(proof, "fillRatio") {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    match source_close_expired(&pull_value, ratio, current_timestamp) {
        Ok(false) => {}
        Ok(true) => {
            return Ok(MutationDecision::rejected(
                AccountRejection::CrossJSourceCloseExpired,
            ));
        }
        Err(error) => return Ok(reject(error)),
    }
    let outcome = (|| -> Result<_, String> {
        let pull = fields(&pull_value)?;
        let binding = object(pull, "crossJurisdiction")?;
        let leg = string(binding, "leg")?;
        let order_id = string(binding, "orderId")?;
        if ratio > MAX_FILL_RATIO {
            return Err(format!(
                "Cross-j close proof ratio out of uint16 range: {ratio}"
            ));
        }
        let close_mode = string(proof, "closeMode")?;
        if !matches!(
            close_mode.as_str(),
            "full" | "partial_cancel_remainder" | "pure_cancel"
        ) {
            return Err(format!("Cross-j close mode invalid: {close_mode}"));
        }
        let proof_order_id = string(proof, "orderId")?;
        if proof_order_id != order_id {
            return Err(format!(
                "Cross-j close proof mismatch: order {proof_order_id} != {order_id}"
            ));
        }
        let proof_route_hash = string(proof, "routeHash")?;
        let binding_route_hash = string(binding, "routeHash")?;
        if !proof_route_hash.eq_ignore_ascii_case(&binding_route_hash) {
            return Err(format!(
                "Cross-j close proof mismatch: routeHash {proof_route_hash} != {binding_route_hash}"
            ));
        }
        let expected_pull = string(
            proof,
            if leg == "source" {
                "sourcePullId"
            } else {
                "targetPullId"
            },
        )?;
        if expected_pull != pull_id {
            return Err(format!(
                "Cross-j close proof mismatch: {leg} pull {expected_pull} != {pull_id}"
            ));
        }
        // Fill progress is Hub-internal and never reaches this binding, so the
        // close amounts are validated exactly as the chain settles a dispute at
        // this ratio: proportional amount*ratio/65535 on this leg. Mirrors
        // `crossProofMatchesBinding` in core/account/tx/handlers/settlement/pull.ts.
        let amount = bigint(pull, "amount")?;
        let absolute = abs(&amount);
        let expected_leg_amount = if ratio >= MAX_FILL_RATIO {
            absolute.clone()
        } else {
            &absolute * BigInt::from(ratio) / BigInt::from(MAX_FILL_RATIO)
        };
        let cumulative = bigint(
            proof,
            if leg == "source" {
                "cumulativeSourceAmount"
            } else {
                "cumulativeTargetAmount"
            },
        )?;
        if cumulative != expected_leg_amount {
            return Err(format!(
                "Cross-j close proof mismatch: {leg} amount {cumulative} != chain-proportional {expected_leg_amount}"
            ));
        }
        let binary = string(data, "binary")?;
        let actual_binary_hash: [u8; 32] =
            Keccak256::digest(variable_hex_bytes(&binary, "cross-j close binary")?).into();
        if format!("0x{}", hex::encode(actual_binary_hash))
            != normalized_hex(&string(proof, "binaryHash")?, 32, "binaryHash")?
        {
            return Err("Cross-j close binary hash mismatch".into());
        }
        if verify_ladder(
            &string(pull, "fullHash")?,
            &string(pull, "partialRoot")?,
            &binary,
        )? != ratio
        {
            return Err("Cross-j close ratio mismatch".into());
        }
        let beneficiary = if amount > BigInt::from(0) {
            Side::Left
        } else {
            Side::Right
        };
        let hub = if leg == "source" {
            beneficiary
        } else {
            beneficiary.opposite()
        };
        if proposer != hub {
            return Err(format!("Only the {leg} Hub can close cross-j pull"));
        }
        // The ratio remains the dispute ceiling. A cooperative buyer close may
        // spend less at the book execution price, like same-J swap_resolve.
        let execution = get(data, "executionAmount")
            .map(|_| bigint(data, "executionAmount"))
            .transpose()?;
        if let Some(executed) = &execution {
            let offer = account
                .state()
                .swap_offer(&order_id)
                .and_then(|offer| offer.cross_jurisdiction())
                .ok_or("Cross-j cooperative execution offer missing")?;
            if leg != "source"
                || crate::cross_j_route::canonical_source_is_base(offer)?
                || executed <= &BigInt::from(0)
                || executed > &cumulative
            {
                return Err("Cross-j cooperative execution amount invalid".into());
            }
        }
        let applied = execution.unwrap_or_else(|| cumulative.clone());
        let remaining = &absolute - &applied;
        let payer = beneficiary.opposite();
        let token_id = TokenId::new(
            u32::try_from(uint(pull, "tokenId")?).map_err(|_| "Invalid pull tokenId")?,
        )
        .map_err(|error| error.to_string())?;
        let mut delta = account
            .state()
            .delta_or_zero(token_id)
            .map_err(|error| error.to_string())?;
        let release = absolute.clone();
        if delta.hold(payer) < &release {
            return Err(format!(
                "Pull {} hold underflow",
                if payer == Side::Left { "left" } else { "right" }
            ));
        }
        delta
            .release_hold(payer, &release)
            .map_err(|error| error.to_string())?;
        Ok((delta, ratio, applied, remaining, leg, order_id, payer))
    })();
    let (mut delta, ratio, applied, remaining, leg, order_id, payer) = match outcome {
        Ok(value) => value,
        Err(error) => return Ok(reject(error)),
    };
    if let Err(rejection) = validate_transfer(account, &delta, payer, &applied, None) {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            rejection,
        )));
    }
    if applied > BigInt::from(0) {
        delta.apply_transfer(payer, &applied)?;
    }
    account.state_mut().put_delta(delta).map_err(map_state)?;
    account
        .state_mut()
        .remove_pull(&pull_id)
        .map_err(map_state)?;
    let mut events = vec![format!(
        "🪝 Cross-j pull closed: {}... ratio {ratio}/{MAX_FILL_RATIO} claimed {applied} released {remaining}",
        crate::state::identity::js_prefix(&pull_id, 8),
    )];
    // The source offer is bound to this pull; the close is the only Account tx
    // that retires it (fill progress never touches the Account offer).
    let bound_offer = (leg == "source")
        .then(|| account.state().swap_offer(&order_id))
        .flatten()
        .is_some_and(|offer| offer.cross_jurisdiction().is_some());
    if bound_offer {
        account
            .state_mut()
            .remove_swap_offer(&order_id)
            .map_err(map_state)?;
        events.push(format!(
            "🌉 Cross-j offer {} closed with pull",
            crate::state::identity::js_prefix(&order_id, 8),
        ));
    }
    Ok(MutationDecision::applied(events))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        AccountDisputeConfig, AccountDomain, AccountExecutionContext, AccountIdentity,
        AccountState, AccountTx, AccountVerdict, Delta, DepositoryAddress, EntityId,
        SequentialAccountEngine, SwapOffer, WatchSeed,
    };

    fn entity(byte: u8) -> EntityId {
        EntityId::parse(&format!("0x{}", format!("{byte:02x}").repeat(32))).expect("entity")
    }

    fn text(value: impl Into<String>) -> CanonicalValue {
        CanonicalValue::String(value.into())
    }

    fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect(),
        )
    }

    fn replica() -> AccountReplica {
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31_337,
                DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("address"),
            )
            .expect("domain"),
            entity(0x11),
            entity(0x22),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("seed"),
        )
        .expect("identity");
        let delta = Delta::new(
            TokenId::new(1).expect("token"),
            100.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
            0.into(),
        )
        .expect("delta");
        AccountReplica::new(
            entity(0x11),
            AccountState::new(
                identity,
                AccountDisputeConfig::new(10, 10).expect("config"),
                vec![delta],
            )
            .expect("state"),
        )
        .expect("replica")
    }

    const EXPIRY_MS: u64 = 120_000;
    const SOURCE_DEADLINE: u64 = EXPIRY_MS / 1_000 + crate::cross_j_route::CROSS_J_LEG_MARGIN;
    const TARGET_DEADLINE: u64 = SOURCE_DEADLINE + crate::cross_j_route::CROSS_J_LEG_MARGIN;
    const FULL_REVEAL: [u8; 32] = [0xbb; 32];

    fn binary_hash(binary: &[u8]) -> String {
        use sha3::Digest as _;
        format!("0x{}", hex::encode(Keccak256::digest(binary)))
    }

    fn lock_route() -> CanonicalValue {
        lock_route_with_amount(10.into())
    }

    fn lock_route_with_amount(amount: BigInt) -> CanonicalValue {
        let full_hash = binary_hash(&FULL_REVEAL);
        let partial_root = format!("0x{}", "cc".repeat(32));
        // Positive signedAmount pays LEFT (0x11); negative pays RIGHT (0x22).
        let (source_payer, source_beneficiary) = if amount >= BigInt::from(0) {
            (entity(0x22), entity(0x11))
        } else {
            (entity(0x11), entity(0x22))
        };
        let source = object(vec![
            (
                "jurisdiction",
                text(format!("stack:31337:0x{}", "88".repeat(20))),
            ),
            ("entityId", text(source_payer.as_hex())),
            ("counterpartyEntityId", text(source_beneficiary.as_hex())),
            ("tokenId", number(1).expect("number")),
            ("amount", CanonicalValue::BigInt(abs(&amount))),
        ]);
        let target = object(vec![
            (
                "jurisdiction",
                text(format!("stack:31338:0x{}", "77".repeat(20))),
            ),
            ("entityId", text(entity(0x33).as_hex())),
            ("counterpartyEntityId", text(entity(0x44).as_hex())),
            ("tokenId", number(2).expect("number")),
            ("amount", CanonicalValue::BigInt(20.into())),
        ]);
        let source_pull = object(vec![
            ("pullId", text("pull-1")),
            ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
            ("tokenId", number(1).expect("number")),
            ("amount", CanonicalValue::BigInt(abs(&amount))),
            ("signedAmount", CanonicalValue::BigInt(amount)),
            ("fullHash", text(full_hash.clone())),
            ("partialRoot", text(partial_root.clone())),
        ]);
        let target_pull = object(vec![
            ("pullId", text("pull-2")),
            ("deadline", number(TARGET_DEADLINE).expect("deadline")),
            ("tokenId", number(2).expect("number")),
            ("amount", CanonicalValue::BigInt(20.into())),
            ("signedAmount", CanonicalValue::BigInt((-20).into())),
            ("fullHash", text(full_hash.clone())),
            ("partialRoot", text(partial_root.clone())),
        ]);
        let dispute = || {
            object(vec![
                ("leftResponseSeconds", number(10).expect("number")),
                ("rightResponseSeconds", number(10).expect("number")),
            ])
        };
        // The Account layer admits only the canonical route (TS parity).
        let mut route = crate::cross_j_route::canonical_route(&object(vec![
            ("orderId", text("order-1")),
            ("makerEntityId", text(source_payer.as_hex())),
            ("expiresAt", number(EXPIRY_MS).expect("expiry")),
            ("source", source),
            ("target", target),
            ("sourcePull", source_pull),
            ("targetPull", target_pull),
            ("sourceDisputeConfig", dispute()),
            ("targetDisputeConfig", dispute()),
            ("status", text("resting")),
            ("createdAt", number(1).expect("number")),
            ("updatedAt", number(1).expect("number")),
        ]))
        .expect("canonical route");
        let hash = string(fields(&route).unwrap(), "routeHash").unwrap();
        let CanonicalValue::Object(ref mut entries) = route else {
            unreachable!()
        };
        for (name, leg) in [("sourcePull", "source"), ("targetPull", "target")] {
            let CanonicalValue::Object(pull) =
                &mut entries.iter_mut().find(|(key, _)| key == name).unwrap().1
            else {
                unreachable!()
            };
            pull.iter_mut().find(|(key, _)| key == "pullId").unwrap().1 =
                text(test_pull_id(&hash, leg));
        }
        route
    }

    fn test_pull_id(hash: &str, leg: &str) -> String {
        use sha3::{Digest, Keccak256};
        format!(
            "0x{}",
            hex::encode(Keccak256::digest(
                format!("xln:cross-j:pull-id:v1:{hash}:{leg}").as_bytes()
            ))
        )
    }

    fn lock_route_hash() -> String {
        string(fields(&lock_route()).expect("route"), "routeHash").expect("route hash")
    }

    fn lock_tx() -> AccountTx {
        lock_tx_with_amount(10.into())
    }

    #[test]
    fn review_2_cross_leg_ladder_substitution_rejects() {
        let AccountTx::CrossPullLock { mut data } = lock_tx() else {
            unreachable!()
        };
        let CanonicalValue::Object(ref mut entries) = data else {
            unreachable!()
        };
        let route = &mut entries
            .iter_mut()
            .find(|(key, _)| key == "crossJurisdictionRoute")
            .unwrap()
            .1;
        let CanonicalValue::Object(route) = route else {
            unreachable!()
        };
        let target = &mut route
            .iter_mut()
            .find(|(key, _)| key == "targetPull")
            .unwrap()
            .1;
        let CanonicalValue::Object(target) = target else {
            unreachable!()
        };
        target
            .iter_mut()
            .find(|(key, _)| key == "fullHash")
            .unwrap()
            .1 = text(format!("0x{}", "dd".repeat(32)));
        let result = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &AccountTx::CrossPullLock { data },
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .unwrap();
        assert!(
            result.committed().is_none(),
            "different source and target ladders must reject"
        );
    }

    #[test]
    fn review_2_non_derived_pull_ids_reject() {
        let AccountTx::CrossPullLock { mut data } = lock_tx() else {
            unreachable!()
        };
        let CanonicalValue::Object(ref mut entries) = data else {
            unreachable!()
        };
        entries
            .iter_mut()
            .find(|(key, _)| key == "pullId")
            .unwrap()
            .1 = text("forged-id");
        let CanonicalValue::Object(route) = &mut entries
            .iter_mut()
            .find(|(key, _)| key == "crossJurisdictionRoute")
            .unwrap()
            .1
        else {
            unreachable!()
        };
        let CanonicalValue::Object(pull) = &mut route
            .iter_mut()
            .find(|(key, _)| key == "sourcePull")
            .unwrap()
            .1
        else {
            unreachable!()
        };
        pull.iter_mut().find(|(key, _)| key == "pullId").unwrap().1 = text("forged-id");
        let result = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &AccountTx::CrossPullLock { data },
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .unwrap();
        assert!(result.committed().is_none(), "unbound pull IDs must reject");
    }

    #[test]
    fn review_6_uppercase_hash_is_rejected_not_normalized() {
        let AccountTx::CrossPullLock { mut data } = lock_tx() else {
            unreachable!()
        };
        let CanonicalValue::Object(ref mut entries) = data else {
            unreachable!()
        };
        entries
            .iter_mut()
            .find(|(key, _)| key == "fullHash")
            .unwrap()
            .1 = text(format!(
            "0x{}",
            binary_hash(&FULL_REVEAL)[2..].to_ascii_uppercase()
        ));
        let result = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &AccountTx::CrossPullLock { data },
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .unwrap();
        assert!(
            result.committed().is_none(),
            "case-changing storage would diverge from TS"
        );
    }

    #[test]
    fn a_pull_opening_carries_no_progress() {
        let secret = || {
            object(vec![
                ("fillRatio", number(1).expect("ratio")),
                ("fullSecret", text("0x")),
                ("reveals", CanonicalValue::Array(vec![text("0x"); 4])),
            ])
        };
        let record = || {
            object(vec![
                ("fillRatio", number(1).expect("ratio")),
                ("revealedAt", number(1).expect("time")),
            ])
        };
        for (field, value) in [
            ("cumulativeFillRatio", number(1).expect("ratio")),
            ("sourceRegistryRecord", record()),
            ("targetRegistryRecord", record()),
            ("pendingSourceRegistryReveal", secret()),
            ("pendingTargetRegistryReveal", secret()),
        ] {
            let AccountTx::CrossPullLock {
                data: CanonicalValue::Object(mut data),
            } = lock_tx()
            else {
                unreachable!()
            };
            let (_, CanonicalValue::Object(route)) = data
                .iter_mut()
                .find(|(key, _)| key == "crossJurisdictionRoute")
                .expect("route")
            else {
                unreachable!()
            };
            route.push((field.into(), value));
            let result = SequentialAccountEngine::apply_with_context(
                &replica(),
                Side::Left,
                &AccountTx::CrossPullLock {
                    data: CanonicalValue::Object(data),
                },
                &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
            )
            .unwrap();
            assert!(
                format!("{:?}", result.verdict()).contains("zero-progress"),
                "{field}: {:?}",
                result.verdict()
            );
        }
    }

    fn lock_tx_with_amount(amount: BigInt) -> AccountTx {
        let full_hash = binary_hash(&FULL_REVEAL);
        let partial_root = format!("0x{}", "cc".repeat(32));
        let route = lock_route_with_amount(amount.clone());
        let route_hash = string(fields(&route).expect("route"), "routeHash").expect("route hash");
        let binding = object(vec![
            ("orderId", text("order-1")),
            ("routeHash", text(route_hash.clone())),
            ("leg", text("source")),
            ("status", text("resting")),
        ]);
        AccountTx::CrossPullLock {
            data: object(vec![
                ("pullId", text(test_pull_id(&route_hash, "source"))),
                ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
                ("tokenId", number(1).expect("number")),
                ("amount", CanonicalValue::BigInt(amount)),
                ("fullHash", text(full_hash)),
                ("partialRoot", text(partial_root)),
                ("crossJurisdiction", binding),
                ("crossJurisdictionRoute", route),
            ]),
        }
    }

    /// One source-leg pull bound to its resting cross-J offer, with the
    /// payer (right) hold the lock would have placed.
    fn bound_offer_replica() -> AccountReplica {
        let base = replica();
        let identity = base.state().identity().clone();
        let route_hash =
            string(fields(&lock_route()).expect("route"), "routeHash").expect("route hash");
        let source_pull = object(vec![
            ("pullId", text("pull-1")),
            ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
            ("tokenId", number(1).expect("number")),
            ("amount", CanonicalValue::BigInt(100.into())),
            ("signedAmount", CanonicalValue::BigInt(100.into())),
            ("fullHash", text(binary_hash(&FULL_REVEAL))),
            ("partialRoot", text(format!("0x{}", "cc".repeat(32)))),
        ]);
        let route = object(vec![
            ("orderId", text("order-1")),
            ("routeHash", text(route_hash.clone())),
            ("makerEntityId", text(entity(0x11).as_hex())),
            (
                "source",
                object(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31337:0x{}", "88".repeat(20))),
                    ),
                    ("entityId", text(entity(0x11).as_hex())),
                    ("counterpartyEntityId", text(entity(0x22).as_hex())),
                    ("tokenId", number(1).expect("number")),
                    ("amount", CanonicalValue::BigInt(100.into())),
                ]),
            ),
            (
                "target",
                object(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31338:0x{}", "77".repeat(20))),
                    ),
                    ("entityId", text(entity(0x33).as_hex())),
                    ("counterpartyEntityId", text(entity(0x44).as_hex())),
                    ("tokenId", number(2).expect("number")),
                    ("amount", CanonicalValue::BigInt(200.into())),
                ]),
            ),
            ("sourcePull", source_pull.clone()),
            ("status", text("resting")),
        ]);
        let binding = object(vec![
            ("orderId", text("order-1")),
            ("routeHash", text(route_hash)),
            ("leg", text("source")),
            ("status", text("resting")),
        ]);
        let pull = object(vec![
            ("pullId", text("pull-1")),
            ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
            ("tokenId", number(1).expect("number")),
            ("amount", CanonicalValue::BigInt(100.into())),
            ("claimedRatio", number(0).expect("number")),
            ("fullHash", text(binary_hash(&FULL_REVEAL))),
            ("partialRoot", text(format!("0x{}", "cc".repeat(32)))),
            ("crossJurisdiction", binding),
            ("createdHeight", number(1).expect("number")),
            ("createdTimestamp", number(1).expect("number")),
        ]);
        let mut offer = SwapOffer::new(
            "order-1".into(),
            1,
            6,
            100.into(),
            2,
            6,
            200.into(),
            0.into(),
            200.into(),
            20_000.into(),
            None,
            true,
            1,
        );
        offer.set_cross_jurisdiction(Some(route));
        let state = AccountState::restore_full(crate::AccountStateSeed {
            identity,
            dispute_config: AccountDisputeConfig::new(10, 10).expect("config"),
            deltas: vec![
                Delta::new(
                    TokenId::new(1).expect("token"),
                    100.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    0.into(),
                    100.into(),
                )
                .expect("delta"),
            ],
            locks: Vec::new(),
            j_nonce: 0,
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: Vec::new(),
            swap_offers: vec![offer],
            lending_intents: Vec::new(),
            pulls: vec![("pull-1".into(), pull)],
            settlement_workspace: None,
        })
        .expect("bound offer state");
        AccountReplica::new(entity(0x11), state).expect("bound offer replica")
    }

    #[test]
    fn cross_pull_lock_gas_budget_rejects_without_hold_and_defers_the_paired_opening() {
        let mut account = replica();
        for id in 2..=10 {
            account = SequentialAccountEngine::apply(
                &account,
                Side::Left,
                &AccountTx::AddDelta {
                    token_id: TokenId::new(id).expect("token"),
                },
            )
            .expect("transition")
            .committed()
            .expect("admitted row");
        }
        let root = account.state().deltas_root();
        let tx = lock_tx_with_amount(10.into());
        let result = SequentialAccountEngine::apply_with_context(
            &account,
            Side::Left,
            &tx,
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .expect("transition");
        let crate::AccountVerdict::Rejected(reason) = result.verdict() else {
            panic!("over-budget pull admitted")
        };
        assert_eq!(
            reason.message(),
            "ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:5100000/5000000"
        );
        assert!(crate::tx::dispute_gas_budget::opening_deferred(
            &tx,
            &reason.message()
        ));
        assert!(result.candidate().is_none());
        assert!(result.outputs().is_empty());
        assert_eq!(account.state().deltas_root(), root);
        assert_eq!(account.state().pull_count(), 0);
    }

    #[test]
    fn cross_pull_lock_full_uint256_for_both_payers_builds_dispute_proof() {
        let maximum = (BigInt::from(1) << 256_usize) - 1_u8;
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 7, 10);
        for amount in [-&maximum, maximum.clone()] {
            let original = replica();
            let delta = Delta::new(
                TokenId::new(1).expect("token"),
                0.into(),
                0.into(),
                0.into(),
                maximum.clone(),
                maximum.clone(),
                0.into(),
                0.into(),
                0.into(),
                0.into(),
            )
            .expect("full asset credit");
            let state = AccountState::new(
                original.state().identity().clone(),
                AccountDisputeConfig::new(10, 10).expect("config"),
                vec![delta],
            )
            .expect("state");
            let base = AccountReplica::new(entity(0x11), state).expect("replica");
            let locked = SequentialAccountEngine::apply_with_context(
                &base,
                Side::Left,
                &lock_tx_with_amount(amount.clone()),
                &context,
            )
            .expect("transition")
            .committed()
            .expect("full magnitude pull");
            let payer = if amount < BigInt::from(0) {
                Side::Left
            } else {
                Side::Right
            };
            assert_eq!(
                locked
                    .state()
                    .delta(TokenId::new(1).expect("token"))
                    .expect("delta")
                    .hold(payer),
                &maximum
            );
            assert_eq!(locked.state().pull_count(), 1);
            crate::build_dispute_proof(&locked, &[0x77; 20], 1)
                .expect("full magnitude recovery proof");
        }
    }

    #[test]
    fn cross_pull_lock_zero_and_unrepresentable_magnitude_reject_atomically() {
        let boundary = BigInt::from(1) << 256_usize;
        // No canonical route carries such an amount, so the lock can only contradict its route.
        for amount in [BigInt::from(0), -&boundary, boundary] {
            let base = replica();
            let before = base.state().deltas_root();
            let mut transaction = lock_tx();
            let AccountTx::CrossPullLock {
                data: CanonicalValue::Object(data),
            } = &mut transaction
            else {
                panic!("pull fixture")
            };
            *data
                .iter_mut()
                .find_map(|(name, value)| (name == "amount").then_some(value))
                .expect("amount") = CanonicalValue::BigInt(amount.clone());
            let result = SequentialAccountEngine::apply_with_context(
                &base,
                Side::Left,
                &transaction,
                &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
            )
            .expect("typed rejection");
            let AccountVerdict::Rejected(reason) = result.verdict() else {
                panic!("invalid amount accepted")
            };
            assert_eq!(reason.message(), "Cross-j pull terms do not match route");
            assert!(result.candidate().is_none());
            assert!(result.outputs().is_empty());
            assert!(result.events().is_empty());
            assert_eq!(base.state().deltas_root(), before);
        }
    }

    #[test]
    fn cross_j_r6_h43_pull_created_height_uses_jurisdiction_height() {
        for frame_j_height in [24, 34] {
            // The signed frame owns the pull's clock. Account height and the
            // receiver's enforcement clock must not change its committed leaf.
            let context = AccountExecutionContext::new(1_000, 2_000, 99, 4, frame_j_height);
            let locked = SequentialAccountEngine::apply_with_context(
                &replica(),
                Side::Left,
                &lock_tx(),
                &context,
            )
            .expect("lock")
            .committed()
            .expect("lock candidate");
            let pull = fields(
                locked
                    .state()
                    .pull(&test_pull_id(&lock_route_hash(), "source"))
                    .expect("stored pull"),
            )
            .expect("pull fields");
            assert_eq!(uint(pull, "createdHeight").expect("height"), frame_j_height);
            assert_eq!(uint(pull, "createdTimestamp").expect("timestamp"), 1_000);
        }
    }

    #[test]
    fn pull_lock_and_zero_close_move_one_hold_and_persist_no_duplicate_body() {
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 7, 10);
        let locked = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &lock_tx(),
            &context,
        )
        .expect("lock")
        .committed()
        .expect("lock candidate");
        assert_eq!(locked.state().pull_count(), 1);
        assert_eq!(
            locked
                .state()
                .delta(TokenId::new(1).expect("token"))
                .expect("delta")
                .hold(Side::Right),
            &BigInt::from(10),
        );

        let source_id = test_pull_id(&lock_route_hash(), "source");
        let pull = fields(locked.state().pull(&source_id).expect("pull")).unwrap();
        let late = (uint(pull, "deadline").unwrap() + 1) * 1_000;
        let close = |ratio: u64| {
            let full = ratio > 0;
            let binary: &[u8] = if full { &FULL_REVEAL } else { &[] };
            AccountTx::CrossPullClose {
                data: object(vec![
                    ("pullId", text(&source_id)),
                    ("binary", text(format!("0x{}", hex::encode(binary)))),
                    (
                        "proof",
                        object(vec![
                            ("orderId", text("order-1")),
                            ("routeHash", text(lock_route_hash())),
                            ("sourcePullId", text(&source_id)),
                            (
                                "targetPullId",
                                text(test_pull_id(&lock_route_hash(), "target")),
                            ),
                            ("fillRatio", number(ratio).unwrap()),
                            (
                                "cumulativeSourceAmount",
                                CanonicalValue::BigInt(BigInt::from(if full { 10 } else { 0 })),
                            ),
                            (
                                "cumulativeTargetAmount",
                                CanonicalValue::BigInt(BigInt::from(if full { 20 } else { 0 })),
                            ),
                            ("binaryHash", text(binary_hash(binary))),
                            ("closeMode", text(if full { "full" } else { "pure_cancel" })),
                        ]),
                    ),
                ]),
            }
        };
        let apply = |ratio, now| {
            SequentialAccountEngine::apply_with_context(
                &locked,
                Side::Left,
                &close(ratio),
                &AccountExecutionContext::new(now, now, 11, 8, 11),
            )
            .expect("close")
        };
        // The same valid reveal succeeds through the last ms of the deadline second.
        assert_eq!(
            apply(MAX_FILL_RATIO, late - 1).verdict(),
            &AccountVerdict::Applied
        );
        let expired = apply(MAX_FILL_RATIO, late);
        assert_eq!(
            expired.verdict(),
            &AccountVerdict::Rejected(AccountRejection::CrossJSourceCloseExpired)
        );
        assert!(expired.candidate().is_none());
        // TS checks a positive source reveal's deadline before its evidence.
        let malformed = apply(MAX_FILL_RATIO + 1, late);
        assert_eq!(malformed.verdict(), expired.verdict());
        assert!(malformed.candidate().is_none());
        let timely = apply(MAX_FILL_RATIO + 1, late - 1);
        assert_ne!(timely.verdict(), expired.verdict());
        assert!(timely.candidate().is_none());
        for now in [late - 1, late] {
            let closed = apply(0, now).committed().expect("cancel");
            assert_eq!(closed.state().pull_count(), 0);
            let delta = closed.state().delta(TokenId::new(1).unwrap()).unwrap();
            assert_eq!(delta.hold(Side::Right), &BigInt::from(0));
            assert_eq!(delta.offdelta(), &BigInt::from(0));
        }
    }

    #[test]
    fn pull_lock_accepts_canonically_equal_reordered_binding_fields() {
        let mut transaction = lock_tx();
        let AccountTx::CrossPullLock {
            data: CanonicalValue::Object(data),
        } = &mut transaction
        else {
            panic!("cross-J lock fixture")
        };
        let binding = data
            .iter_mut()
            .find_map(|(key, value)| (key == "crossJurisdiction").then_some(value))
            .expect("cross-J binding");
        let CanonicalValue::Object(fields) = binding else {
            panic!("cross-J binding object")
        };
        fields.reverse();

        let context = AccountExecutionContext::new(1_000, 1_000, 10, 7, 10);
        let applied = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &transaction,
            &context,
        )
        .expect("reordered canonical binding");
        assert_eq!(applied.verdict(), &AccountVerdict::Applied);
        assert_eq!(
            applied.candidate().expect("candidate").state().pull_count(),
            1
        );
    }

    #[test]
    fn source_close_retires_bound_offer_as_swap_cancelled() {
        let close = AccountTx::CrossPullClose {
            data: object(vec![
                ("pullId", text("pull-1")),
                ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
                ("binary", text("0x")),
                (
                    "proof",
                    object(vec![
                        ("orderId", text("order-1")),
                        ("routeHash", text(lock_route_hash())),
                        ("sourcePullId", text("pull-1")),
                        ("targetPullId", text("target-pull")),
                        ("fillRatio", number(0).expect("number")),
                        ("cumulativeSourceAmount", CanonicalValue::BigInt(0.into())),
                        ("cumulativeTargetAmount", CanonicalValue::BigInt(0.into())),
                        (
                            "binaryHash",
                            text(
                                "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
                            ),
                        ),
                        ("closeMode", text("pure_cancel")),
                    ]),
                ),
            ]),
        };
        let applied = SequentialAccountEngine::apply_with_context(
            &bound_offer_replica(),
            Side::Left,
            &close,
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .expect("source close");
        assert_eq!(applied.verdict(), &AccountVerdict::Applied);
        assert!(applied.outputs().is_empty());
        let closed = applied.committed().expect("close candidate");
        assert_eq!(closed.state().pull_count(), 0);
        assert_eq!(closed.state().swap_offer_count(), 0);
        assert_eq!(
            closed
                .state()
                .delta(TokenId::new(1).expect("token"))
                .expect("delta")
                .hold(Side::Right),
            &BigInt::from(0),
        );
    }

    #[test]
    fn a_resolve_never_touches_a_cross_j_offer() {
        let account = bound_offer_replica();
        let tokens = [1, 2].map(|token_id| crate::SwapToken {
            token_id,
            decimals: 6,
            liquid: false,
        });
        let resolve = AccountTx::SwapResolve {
            offer_id: "order-1".into(),
            give_token_id: 1,
            want_token_id: 2,
            expected_resting_give_amount: BigInt::from(1),
            give_amount: BigInt::from(0),
            want_amount: BigInt::from(0),
            fee_amount: BigInt::from(0),
            cancel_remainder: true,
            comment: None,
        };
        let refused = SequentialAccountEngine::apply_with_context(
            &account,
            Side::Right,
            &resolve,
            &AccountExecutionContext::with_market(
                1_000,
                1_000,
                10,
                7,
                10,
                std::sync::Arc::new(crate::SwapMarketPolicy::new(tokens.to_vec(), vec![])),
            ),
        )
        .expect("resolve disposition");
        let AccountVerdict::Rejected(reason) = refused.verdict() else {
            panic!("a cross-j offer was resolved");
        };
        assert_eq!(reason.message(), "SWAP_RESOLVE_CROSS_J_OFFER");
    }

    #[test]
    fn source_close_rejects_amount_that_is_not_chain_proportional() {
        let close = AccountTx::CrossPullClose {
            data: object(vec![
                ("pullId", text("pull-1")),
                ("deadline", number(SOURCE_DEADLINE).expect("deadline")),
                ("binary", text("0x")),
                (
                    "proof",
                    object(vec![
                        ("orderId", text("order-1")),
                        ("routeHash", text(lock_route_hash())),
                        ("sourcePullId", text("pull-1")),
                        ("targetPullId", text("target-pull")),
                        ("fillRatio", number(0).expect("number")),
                        ("cumulativeSourceAmount", CanonicalValue::BigInt(1.into())),
                        ("cumulativeTargetAmount", CanonicalValue::BigInt(0.into())),
                        (
                            "binaryHash",
                            text(
                                "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
                            ),
                        ),
                        ("closeMode", text("pure_cancel")),
                    ]),
                ),
            ]),
        };
        let applied = SequentialAccountEngine::apply_with_context(
            &bound_offer_replica(),
            Side::Left,
            &close,
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .expect("source close");
        assert!(matches!(
            applied.verdict(),
            AccountVerdict::Rejected(AccountRejection::Validation(
                ValidationRejection::AccountTx { message }
            )) if message == "Cross-j close proof mismatch: source amount 1 != chain-proportional 0"
        ));
        let after_deadline = (SOURCE_DEADLINE + 1) * 1_000;
        let late = SequentialAccountEngine::apply_with_context(
            &bound_offer_replica(),
            Side::Left,
            &close,
            &AccountExecutionContext::new(after_deadline, after_deadline, 10, 7, 10),
        )
        .expect("late source close");
        // A zero ratio bypasses the clock only. The invalid amount is still rejected.
        assert_eq!(late.verdict(), applied.verdict());
        assert!(late.candidate().is_none());
    }

    #[test]
    fn a_pull_lock_above_the_payers_capacity_is_an_exposure_rejection() {
        let applied = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &lock_tx_with_amount(101.into()),
            &AccountExecutionContext::new(1_000, 1_000, 10, 7, 10),
        )
        .expect("uncovered source lock");
        assert_eq!(
            applied.verdict(),
            &AccountVerdict::Rejected(AccountRejection::ExposureCapacity {
                message: "Insufficient pull capacity: need 101, available 100".into(),
            })
        );
    }

    #[test]
    fn cross_pull_lock_rejects_flipped_payer_sign_or_mismatched_leg_terms() {
        let context = AccountExecutionContext::new(1_000, 1_000, 10, 7, 10);
        let mutate_source_pull = |field_name: &str,
                                  replacement: CanonicalValue,
                                  tx_amount: Option<BigInt>,
                                  tx_token: Option<u64>| {
            let AccountTx::CrossPullLock { mut data } = lock_tx() else {
                unreachable!()
            };
            let CanonicalValue::Object(ref mut entries) = data else {
                unreachable!()
            };
            if let Some(amount) = tx_amount {
                entries
                    .iter_mut()
                    .find(|(key, _)| key == "amount")
                    .unwrap()
                    .1 = CanonicalValue::BigInt(amount);
            }
            if let Some(token) = tx_token {
                entries
                    .iter_mut()
                    .find(|(key, _)| key == "tokenId")
                    .unwrap()
                    .1 = number(token).expect("token");
            }
            let CanonicalValue::Object(ref mut route) = entries
                .iter_mut()
                .find(|(key, _)| key == "crossJurisdictionRoute")
                .unwrap()
                .1
            else {
                unreachable!()
            };
            let CanonicalValue::Object(ref mut pull) = route
                .iter_mut()
                .find(|(key, _)| key == "sourcePull")
                .unwrap()
                .1
            else {
                unreachable!()
            };
            pull.iter_mut()
                .find(|(key, _)| key == field_name)
                .unwrap()
                .1 = replacement;
            AccountTx::CrossPullLock { data }
        };

        let flipped = mutate_source_pull(
            "signedAmount",
            CanonicalValue::BigInt((-10).into()),
            Some((-10).into()),
            None,
        );
        let flipped_result =
            SequentialAccountEngine::apply_with_context(&replica(), Side::Left, &flipped, &context)
                .expect("flipped sign");
        assert!(matches!(
            flipped_result.verdict(),
            AccountVerdict::Rejected(AccountRejection::Validation(
                ValidationRejection::AccountTx { message }
            )) if message == "Cross-j pull signedAmount does not match route"
        ));

        let inflated = mutate_source_pull("amount", CanonicalValue::BigInt(20.into()), None, None);
        let inflated_result = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &inflated,
            &context,
        )
        .expect("inflated amount");
        assert!(matches!(
            inflated_result.verdict(),
            AccountVerdict::Rejected(AccountRejection::Validation(
                ValidationRejection::AccountTx { message }
            )) if message == "Cross-j pull amount does not match route"
        ));

        let wrong_token = mutate_source_pull("tokenId", number(2).expect("token"), None, Some(2));
        let token_result = SequentialAccountEngine::apply_with_context(
            &replica(),
            Side::Left,
            &wrong_token,
            &context,
        )
        .expect("wrong token");
        assert!(matches!(
            token_result.verdict(),
            AccountVerdict::Rejected(AccountRejection::Validation(
                ValidationRejection::AccountTx { message }
            )) if message == "Cross-j pull tokenId does not match route"
        ));
    }
}
