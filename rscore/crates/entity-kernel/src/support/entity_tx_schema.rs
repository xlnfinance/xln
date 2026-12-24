//! Field table of the plain Entity commands, the same rows as
//! `core/entity/tx-validation/{operation,payment,cross-j}-schemas.ts`.
//!
//! A command is checked here before anyone signs it. An Account frame cannot
//! carry a wider amount or token id, so such a command would be signed, refused
//! by the counterparty for ever, and block its Account.
use std::collections::BTreeMap;
use std::sync::OnceLock;

use xln_rscore_engine::cross_j_route::OpeningRefusal;
use xln_rscore_protocol::CanonicalValue;
use xln_rscore_protocol::hex_util::decode_canonical_hex_array;

use crate::{CanonicalEntityTx, EntityKernelError, EntityTxKind};

/// `LIMITS.MAX_OBSERVERS` of the TypeScript engine.
const MAX_OBSERVERS: usize = 16;

/// `name:kind`, `name?:kind` when optional, `=a|b` when only those values exist.
pub(crate) const SCHEMAS: &[(&str, &str)] = &[
    (
        "chatMessage",
        "message:string timestamp:integer metadata?:record",
    ),
    ("profile-update", "profile:record pinPublicAccount?:string"),
    (
        "j_event",
        "from:string jurisdictionRef:string baseHeight:integer scannedThroughHeight:integer tipBlockHash:string eventHistoryRoot:string rangeHash:string blocks:array signature:string observedAt:integer",
    ),
    (
        "openAccount",
        "targetEntityId:string disputeConfig:record accountDomain?:record watchSeed?:string creditAmount?:bigint tokenId?:tokenId pinPublic?:boolean rebalancePolicy?:record",
    ),
    (
        "e2r",
        "contractAddress:string amount:bigint targetEntityId?:string tokenType?:integer externalTokenId?:bigint internalTokenId?:tokenId",
    ),
    (
        "r2c",
        "counterpartyId:entityId tokenId:tokenId amount:bigint receivingEntityId?:entityId rebalanceQuoteId?:integer rebalanceFeeTokenId?:tokenId rebalanceFeeAmount?:bigint",
    ),
    (
        "htlcPayment",
        "targetEntityId:string tokenId:integer amount:positive maxSenderDebit:positive route:stringArray deliveryMode:string description?:string startedAtMs?:integer hashlock?:string",
    ),
    ("r2r", "toEntityId:entityId tokenId:tokenId amount:bigint"),
    (
        "r2e",
        "receivingEntity:entityId tokenId:tokenId amount:bigint",
    ),
    (
        "j_broadcast",
        "hankoSignature?:string feeOverrides?:record automatic?:boolean=true",
    ),
    (
        "entityRegistryTransfer",
        "to:string tokenId:bigint amount:bigint",
    ),
    (
        "entityRegistryReleaseControlShares",
        "recipientAddress:string controlAmount:bigint dividendAmount:bigint purpose:string",
    ),
    ("entityRegistryCancelAction", "actionHash:string"),
    (
        "entityRegistryProposeControlBoard",
        "targetEntityId:string board:record actionNonce:bigint supporterVotes?:array authority?:string",
    ),
    ("entityRegistryActivateBoard", "targetEntityId:string"),
    ("setObservers", "observers:observers"),
    ("j_rebroadcast", "gasBumpBps?:integer"),
    (
        "j_abort_sent_batch",
        "reason?:string requeueToCurrent?:boolean",
    ),
    ("j_clear_batch", "reason?:string"),
    (
        "extendCredit",
        "counterpartyEntityId:entityId tokenId:tokenId amount:bigint",
    ),
    (
        "requestCredit",
        "counterpartyEntityId:entityId tokenId:tokenId amount:bigint requestId:string",
    ),
    (
        "lendingOffer",
        "positionId:string hubEntityId:string tokenId:tokenId amount:bigint termId:string=1h|1d|1m|demand interestBps:integer",
    ),
    (
        "lendingSetTerms",
        "chainId:integer depositoryAddress:string tokenId:tokenId termId:string=1h|1d|1m|demand savingsInterestBps:integer loanInterestBps:integer loanLateMs:integer expiresAt:integer",
    ),
    (
        "lendingApprove",
        "borrowerEntityId:string tokenId:tokenId termId:string=1h|1d|1m maxPrincipal:bigint expiresAt:integer expectedJNonce?:integer",
    ),
    (
        "lendingRefuse",
        "borrowerEntityId:string requestId:string reason:string",
    ),
    (
        "lendingBorrow",
        "requestId:string hubEntityId:string tokenId:tokenId amount:bigint termId:string=1h|1d|1m maxInterestBps:integer maxLateMs:integer expiresAt:integer",
    ),
    (
        "lendingRepay",
        "hubEntityId:string loanId:string tokenId:tokenId amount:bigint",
    ),
    (
        "lendingClosePosition",
        "hubEntityId:string positionId:string",
    ),
    (
        "setAccountCreditPolicy",
        "counterpartyEntityId:entityId usdCreditLimitMinor:nullableBigint tokenHardLimits?:record maxRebalanceFeeBps?:integer expectedPolicyFingerprint?:string",
    ),
    (
        "setHubConfig",
        "termNoticePeriodSeconds?:integer hubName?:string matchingStrategy?:string=amount|time|fee policyVersion?:integer routingFeePPM?:integer baseFee?:bigint swapTakerFeeBps?:integer disputeAutoFinalizeMode?:string=auto|ignore minCollateralThreshold?:bigint c2rWithdrawSoftLimit?:bigint rebalanceBaseFee?:bigint rebalanceLiquidityFeeBps?:bigint rebalanceGasFee?:bigint rebalanceTimeoutMs?:integer",
    ),
    (
        "setRebalancePolicy",
        "counterpartyEntityId:entityId tokenId:tokenId r2cRequestSoftLimit:bigint hardLimit:bigint maxAcceptableFee:bigint",
    ),
    (
        "placeSwapOffer",
        "counterpartyEntityId:entityId offerId:string giveTokenId:tokenId giveTokenDecimals:integer giveAmount:bigint wantTokenId:tokenId wantTokenDecimals:integer wantAmount:bigint maxFee:bigint minNetReceive:bigint priceTicks?:bigint timeInForce?:integer=0|1|2",
    ),
    (
        "proposeCancelSwap",
        "counterpartyEntityId:entityId offerId:string",
    ),
    (
        "initOrderbookExt",
        "name:string spreadDistribution:record referenceTokenId:tokenId usdQuoteAuthorityEntityId:string minTradeSize:bigint",
    ),
    ("mintReserves", "tokenId:tokenId amount:bigint"),
    (
        "settle_propose",
        "counterpartyEntityId:entityId ops:array executorIsLeft?:boolean memo?:string continuation?:record",
    ),
    (
        "settle_update",
        "counterpartyEntityId:entityId ops:array executorIsLeft?:boolean memo?:string",
    ),
    (
        "settle_approve",
        "counterpartyEntityId:entityId workspaceHash:string",
    ),
    (
        "settle_execute",
        "counterpartyEntityId:entityId disableC2RShortcut?:boolean",
    ),
    (
        "settle_reject",
        "counterpartyEntityId:entityId reason?:string",
    ),
    (
        "directPayment",
        "targetEntityId:entityId tokenId:tokenId amount:bigint route:entityIdArray deliveryMode:string=direct|trusted senderAmount?:bigint description?:string trustedGatewayEntityId?:entityId",
    ),
    (
        "resolveHtlcLock",
        "counterpartyEntityId:entityId lockId:string secret:string description?:string",
    ),
    ("crossPullClose", "orderId:string binary:string"),
    (
        "requestCollateral",
        "counterpartyEntityId:entityId tokenId:tokenId amount:bigint feeAmount:bigint policyVersion:integer feeTokenId?:tokenId",
    ),
    (
        "prepareDispute",
        "counterpartyEntityId:entityId description?:string minCooldownMs?:integer crossJurisdictionRouteId?:string starterInitialArguments?:string",
    ),
    (
        "disputeStart",
        "counterpartyEntityId:entityId crossJurisdictionRouteId?:string starterInitialArguments?:string description?:string",
    ),
    (
        "disputeFinalize",
        "counterpartyEntityId:entityId description?:string",
    ),
    ("processHtlcTimeouts", "expiredLocks?:array"),
    ("registerCrossJurisdictionSwap", "route:record"),
    ("prepareCrossJurisdictionSwap", "route:record"),
    (
        "materializeCrossJurisdictionSwap",
        "proposerSignerId:string route:record",
    ),
    (
        "materializeCrossJurisdictionClear",
        "proposerSignerId:string orderId:string binary:string",
    ),
    (
        "crossJurisdictionFillNotice",
        "orderId:string fillSeq:integer cumulativeExecutionSourceAmount:bigint cumulativeExecutionTargetAmount:bigint cancelRemainder?:boolean",
    ),
    (
        "requestCrossJurisdictionClear",
        "orderId:string cancelRemainder?:boolean openingRefusal?:string",
    ),
    (
        "crossJurisdictionForceSiblingDispute",
        "routeId:string observedCounterpartyEntityId:string",
    ),
    ("orderbookSweepCrossJurisdiction", "orderId:string"),
    ("admitCrossJurisdictionBookOrder", "orderId:string"),
    ("removeCrossJurisdictionBookOrder", "orderId:string"),
];

struct Field {
    name: &'static str,
    optional: bool,
    kind: &'static str,
    literals: &'static str,
}

fn parse(row: &'static str) -> Vec<Field> {
    row.split_whitespace()
        .filter_map(|field| {
            let (name, rest) = field.split_once(':')?;
            let (kind, literals) = rest.split_once('=').unwrap_or((rest, ""));
            Some(Field {
                name: name.trim_end_matches('?'),
                optional: name.ends_with('?'),
                kind,
                literals,
            })
        })
        .collect()
}

/// Signer addresses in ascending order, each one once: the same people always make the same hash.
pub(crate) fn observer_list(value: &CanonicalValue) -> Option<Vec<String>> {
    let CanonicalValue::Array(items) = value else {
        return None;
    };
    let observers = items
        .iter()
        .map(|item| match item {
            CanonicalValue::String(id) if decode_canonical_hex_array::<20>(id).is_some() => {
                Some(id.clone())
            }
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    let ascending = observers.windows(2).all(|pair| pair[0] < pair[1]);
    (observers.len() <= MAX_OBSERVERS && ascending).then_some(observers)
}

fn holds(field: &Field, value: &CanonicalValue) -> bool {
    use CanonicalValue as V;
    let literal = |text: &str| {
        field.literals.is_empty() || field.literals.split('|').any(|allowed| allowed == text)
    };
    match (field.kind, value) {
        ("string", V::String(text)) => !text.is_empty() && literal(text),
        ("entityId", V::String(id)) => decode_canonical_hex_array::<32>(id).is_some(),
        ("bigint", V::BigInt(amount)) => amount.bits() <= 256,
        ("positive", V::BigInt(amount)) => amount.sign() == num_bigint::Sign::Plus,
        ("nullableBigint", V::Null) => true,
        ("nullableBigint", V::BigInt(amount)) => amount.bits() <= 256,
        ("tokenId", V::Number(id)) => id.as_str().parse::<u16>().is_ok(),
        ("integer", V::Number(number)) => {
            let safe = |value: u64| value <= 9_007_199_254_740_991;
            number.as_str().parse().is_ok_and(safe) && literal(number.as_str())
        }
        ("stringArray", V::Array(items)) => items
            .iter()
            .all(|item| matches!(item, V::String(text) if !text.is_empty())),
        ("entityIdArray", V::Array(items)) => items.iter().all(
            |item| matches!(item, V::String(id) if decode_canonical_hex_array::<32>(id).is_some()),
        ),
        ("observers", list) => observer_list(list).is_some(),
        ("boolean", V::Bool(flag)) => literal(if *flag { "true" } else { "false" }),
        ("record", V::Object(_)) | ("array", V::Array(_)) => true,
        _ => false,
    }
}

fn table() -> &'static BTreeMap<&'static str, Vec<Field>> {
    static TABLE: OnceLock<BTreeMap<&'static str, Vec<Field>>> = OnceLock::new();
    TABLE.get_or_init(|| SCHEMAS.iter().map(|(k, row)| (*k, parse(row))).collect())
}

pub(crate) fn covers(kind: EntityTxKind) -> bool {
    table().contains_key(kind.as_str())
}

/// Kinds outside the table have their own exact decoders.
pub fn require_entity_tx_schema(tx: &CanonicalEntityTx) -> Result<(), EntityKernelError> {
    let Some(schema) = table().get(tx.kind.as_str()) else {
        return Ok(());
    };
    let refuse = |name: &str| EntityKernelError::local(tx.kind.as_str(), format!("{name}:SCHEMA"));
    let CanonicalValue::Object(data) = &tx.wire_data else {
        return Err(refuse("data"));
    };
    for (name, value) in data {
        let field = schema.iter().find(|field| field.name == name);
        if !field.is_some_and(|field| holds(field, value)) {
            return Err(refuse(name));
        }
    }
    if let Some(missing) = schema
        .iter()
        .find(|field| !field.optional && !data.iter().any(|(name, _)| name == field.name))
    {
        return Err(refuse(missing.name));
    }
    if tx.kind == EntityTxKind::DirectPayment {
        let value = |key| data.iter().find(|(name, _)| name == key).map(|(_, v)| v);
        let trusted = matches!(value("deliveryMode"), Some(CanonicalValue::String(mode)) if mode == "trusted");
        if trusted != value("trustedGatewayEntityId").is_some() {
            return Err(refuse("trustedGatewayEntityId"));
        }
        if trusted != value("senderAmount").is_some() {
            return Err(refuse("senderAmount"));
        }
    }
    if let Some((name, CanonicalValue::String(reason))) =
        data.iter().find(|(name, _)| name == "openingRefusal")
        && OpeningRefusal::parse(reason).is_none()
    {
        return Err(refuse(name));
    }
    match data.iter().find(|(name, _)| name == "route") {
        Some((_, route)) if crate::is_cross_jurisdiction_entity_tx_kind(tx.kind) => {
            xln_rscore_engine::cross_j_route::require_route_shape(route)
                .map_err(|detail| EntityKernelError::local(tx.kind.as_str(), detail))
        }
        _ => Ok(()),
    }
}
