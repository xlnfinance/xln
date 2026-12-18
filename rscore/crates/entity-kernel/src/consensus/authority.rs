//! Compact post-state authority commitment for Entity frame lineage.
//!
//! Mirrors `buildEntityFrameAuthority` and
//! `computeEntityFrameAuthorityRoot` in
//! `core/entity/consensus/state-root.ts`.

use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use thiserror::Error;
use xln_rscore_protocol::{CanonicalValue, encode_canonical_consensus_bytes};

use super::encoding::{EntityEncodingError, keccak_bytes, number, object, text};

const AUTHORITY_DOMAIN: &str = "xln.entity.frame-authority:binary";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConsensusMode {
    ProposerBased,
    GossipBased,
}

impl ConsensusMode {
    const fn as_str(self) -> &'static str {
        match self {
            Self::ProposerBased => "proposer-based",
            Self::GossipBased => "gossip-based",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityConsensusConfig {
    pub mode: ConsensusMode,
    pub threshold: u16,
    pub validators: Vec<String>,
    pub shares: BTreeMap<String, u16>,
    /// Exact durable TS `ConsensusConfig.jurisdiction`. The authority-root
    /// projection removes display/routing fields on demand; `postAuthority`
    /// retains the full canonical state, so there is only one source of truth.
    pub jurisdiction: Option<CanonicalValue>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityLeaderState {
    pub active_validator_id: String,
    pub view: u64,
    pub changed_at_height: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityFrameAuthority {
    pub config: EntityConsensusConfig,
    pub leader_state: EntityLeaderState,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EntityAuthorityError {
    #[error(transparent)]
    Encoding(#[from] EntityEncodingError),
    #[error("ENTITY_FRAME_AUTHORITY_VALIDATORS_EMPTY")]
    ValidatorsEmpty,
    #[error("ENTITY_FRAME_AUTHORITY_SIGNER_EMPTY")]
    SignerEmpty,
    #[error("ENTITY_FRAME_AUTHORITY_DUPLICATE_SIGNER:{0}")]
    DuplicateSigner(String),
    #[error("ENTITY_FRAME_AUTHORITY_SHARE_MISSING:{0}")]
    ShareMissing(String),
    #[error("ENTITY_FRAME_AUTHORITY_SHARE_OUTSIDE_VALIDATORS:{0}")]
    ShareOutsideValidators(String),
    #[error("ENTITY_FRAME_AUTHORITY_THRESHOLD_UNREACHABLE:threshold={threshold}:total={total}")]
    ThresholdUnreachable { threshold: u16, total: u64 },
    #[error("ENTITY_FRAME_AUTHORITY_LEADER_OUTSIDE_VALIDATORS:{0}")]
    LeaderOutsideValidators(String),
    #[error("ENTITY_FRAME_AUTHORITY_JURISDICTION:{0}")]
    Jurisdiction(String),
}

fn normalized_signer(value: &str) -> Result<String, EntityAuthorityError> {
    let signer = value.trim().to_lowercase();
    if signer.is_empty() {
        return Err(EntityAuthorityError::SignerEmpty);
    }
    Ok(signer)
}

/// Mirrors TS `MAX_ACCOUNT_DISPUTE_SECONDS` (365 days).
const MAX_ACCOUNT_DISPUTE_FLOOR_SECONDS: u64 = 365 * 24 * 60 * 60;

/// Validated USD reference rows committed by one Entity's jurisdiction config.
/// Twin of TS `entityTokenUsdAnchors` + `resolveTokenUsdAnchor`: a token id
/// with no committed row is unanchored; the built-in catalog never stands in.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EntityTokenUsdAnchors {
    anchors: Vec<xln_rscore_protocol::TokenUsdAnchor>,
    catalog_slot_token_ids: BTreeSet<u32>,
    raw_rebalance_policy_usd: Option<CanonicalValue>,
}

impl EntityTokenUsdAnchors {
    pub fn empty() -> Self {
        Self {
            anchors: Vec::new(),
            catalog_slot_token_ids: BTreeSet::new(),
            raw_rebalance_policy_usd: None,
        }
    }

    pub fn from_anchors(
        anchors: impl IntoIterator<Item = xln_rscore_protocol::TokenUsdAnchor>,
    ) -> Self {
        let anchors: Vec<_> = anchors.into_iter().collect();
        let catalog_slot_token_ids = anchors
            .iter()
            .copied()
            .filter(|anchor| {
                xln_rscore_protocol::catalog_token_anchor(anchor.token_id) == Some(*anchor)
            })
            .map(|anchor| anchor.token_id)
            .collect();
        Self {
            anchors,
            catalog_slot_token_ids,
            raw_rebalance_policy_usd: None,
        }
    }

    pub fn with_raw_rebalance_policy_usd(mut self, value: CanonicalValue) -> Self {
        self.raw_rebalance_policy_usd = Some(value);
        self
    }

    pub fn catalog_slot_token_ids(&self) -> &BTreeSet<u32> {
        &self.catalog_slot_token_ids
    }

    pub fn from_jurisdiction(
        jurisdiction: Option<&CanonicalValue>,
    ) -> Result<Self, EntityAuthorityError> {
        usd_token_anchors_from_jurisdiction(jurisdiction)
    }

    pub fn from_authority(
        authority: Option<&EntityFrameAuthority>,
    ) -> Result<Self, EntityAuthorityError> {
        match authority {
            Some(authority) => authority.usd_token_anchors(),
            None => Ok(Self::empty()),
        }
    }

    pub fn get(&self, token_id: u32) -> Option<xln_rscore_protocol::TokenUsdAnchor> {
        self.anchors
            .iter()
            .copied()
            .find(|anchor| anchor.token_id == token_id)
    }

    pub fn contains(&self, token_id: u32) -> bool {
        self.get(token_id).is_some()
    }

    pub fn is_empty(&self) -> bool {
        self.anchors.is_empty()
    }
}

/// Twin of TS `normalizeUsdReferenceTokens` in
/// `core/jurisdiction/machine/config/usd-reference-rate.ts`.
///
/// INVARIANT: the rows that price an Entity's USD rules enter the authority
/// root in one canonical form: known asset, unique token id and contract,
/// lowercase address, ascending token id. Counterexample this rejects: two
/// validators hold the same rows in a different order or letter case and sign
/// different roots for one frame.
fn parse_usd_reference_rows(
    value: &CanonicalValue,
) -> Result<Vec<(u64, String, String)>, EntityAuthorityError> {
    let invalid = |detail: String| EntityAuthorityError::Jurisdiction(detail);
    let CanonicalValue::Array(rows) = value else {
        return Err(invalid("USD_REFERENCE_TOKENS_ARRAY_REQUIRED".into()));
    };
    let mut ids = BTreeSet::new();
    let mut addresses = BTreeSet::new();
    let mut projected = Vec::with_capacity(rows.len());
    for row in rows {
        let CanonicalValue::Object(fields) = row else {
            return Err(invalid("USD_REFERENCE_TOKEN_OBJECT_REQUIRED".into()));
        };
        if fields.len() != 3 {
            return Err(invalid("USD_REFERENCE_TOKEN_FIELDS".into()));
        }
        let field = |name: &str| {
            fields
                .iter()
                .find_map(|(key, value)| (key == name).then_some(value))
        };
        let Some(CanonicalValue::String(asset)) = field("asset") else {
            return Err(invalid("USD_REFERENCE_TOKEN_FIELDS".into()));
        };
        if xln_rscore_protocol::usd_reference_asset_terms(asset).is_none() {
            return Err(invalid(format!(
                "USD_REFERENCE_TOKEN_ASSET_UNKNOWN:{asset}"
            )));
        }
        let token_id = match field("tokenId") {
            Some(CanonicalValue::Number(number)) => number
                .as_str()
                .parse::<u64>()
                .ok()
                .filter(|id| (1..=u64::from(u32::MAX)).contains(id)),
            _ => None,
        };
        let Some(token_id) = token_id.filter(|id| ids.insert(*id)) else {
            return Err(invalid("USD_REFERENCE_TOKEN_ID_INVALID".into()));
        };
        let Some(CanonicalValue::String(address)) = field("address") else {
            return Err(invalid("USD_REFERENCE_TOKEN_FIELDS".into()));
        };
        let address = address.to_ascii_lowercase();
        let digits = address.strip_prefix("0x").unwrap_or_default();
        let well_formed = digits.len() == 40
            && digits
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            && digits.bytes().any(|byte| byte != b'0');
        if !well_formed || !addresses.insert(address.clone()) {
            return Err(invalid(format!(
                "USD_REFERENCE_TOKEN_ADDRESS_INVALID:{token_id}"
            )));
        }
        projected.push((token_id, asset.clone(), address));
    }
    projected.sort_by_key(|(token_id, _, _)| *token_id);
    Ok(projected)
}

fn project_usd_reference_tokens(
    value: CanonicalValue,
) -> Result<Option<CanonicalValue>, EntityAuthorityError> {
    let rows = parse_usd_reference_rows(&value)?;
    if rows.is_empty() {
        return Ok(None);
    }
    let projected = rows
        .into_iter()
        .map(|(token_id, asset, address)| {
            Ok(CanonicalValue::Object(vec![
                ("asset".into(), CanonicalValue::String(asset)),
                (
                    "tokenId".into(),
                    number("usdReferenceTokens.tokenId", token_id)?,
                ),
                ("address".into(), CanonicalValue::String(address)),
            ]))
        })
        .collect::<Result<Vec<_>, EntityAuthorityError>>()?;
    Ok(Some(CanonicalValue::Array(projected)))
}

/// Resolve an Entity's committed `usdReferenceTokens` rows from its
/// jurisdiction config. Absent or empty rows yield no anchors.
pub fn usd_token_anchors_from_jurisdiction(
    jurisdiction: Option<&CanonicalValue>,
) -> Result<EntityTokenUsdAnchors, EntityAuthorityError> {
    let Some(jurisdiction) = jurisdiction else {
        return Ok(EntityTokenUsdAnchors::empty());
    };
    let CanonicalValue::Object(fields) = jurisdiction else {
        return Err(EntityAuthorityError::Jurisdiction("OBJECT_REQUIRED".into()));
    };
    let Some(value) = fields
        .iter()
        .find_map(|(key, value)| (key == "usdReferenceTokens").then_some(value))
    else {
        return Ok(EntityTokenUsdAnchors::empty());
    };
    let raw_rebalance_policy_usd = fields
        .iter()
        .find_map(|(key, value)| (key == "rebalancePolicyUsd").then_some(value.clone()));
    let rows = parse_usd_reference_rows(value)?;
    let mut catalog_slot_token_ids = BTreeSet::new();
    let anchors = rows
        .into_iter()
        .map(|(token_id, asset, _)| {
            let token_id = u32::try_from(token_id).map_err(|_| {
                EntityAuthorityError::Jurisdiction(format!(
                    "USD_REFERENCE_TOKEN_ID_INVALID:{token_id}"
                ))
            })?;
            let (decimals, usd_micros) = xln_rscore_protocol::usd_reference_asset_terms(&asset)
                .ok_or_else(|| {
                    EntityAuthorityError::Jurisdiction(format!(
                        "USD_REFERENCE_TOKEN_ASSET_UNKNOWN:{asset}"
                    ))
                })?;
            if xln_rscore_protocol::canonical_token_metadata(token_id)
                .is_some_and(|(_, symbol)| symbol == asset)
            {
                catalog_slot_token_ids.insert(token_id);
            }
            Ok(xln_rscore_protocol::TokenUsdAnchor {
                token_id,
                decimals,
                usd_micros,
            })
        })
        .collect::<Result<Vec<_>, EntityAuthorityError>>()?;
    Ok(EntityTokenUsdAnchors {
        anchors,
        catalog_slot_token_ids,
        raw_rebalance_policy_usd,
    })
}

const MAX_CANONICAL_DIGIT_SHIFT: i64 = 1024;

struct CanonicalNumberParts<'a> {
    negative: bool,
    integer: &'a str,
    fraction: &'a str,
    exponent: i64,
}

fn parse_canonical_number_parts(text: &str) -> Option<CanonicalNumberParts<'_>> {
    let bytes = text.as_bytes();
    let mut index = 0_usize;
    let negative = bytes.first() == Some(&b'-');
    if negative {
        index += 1;
    }
    let integer_start = index;
    while bytes.get(index).is_some_and(u8::is_ascii_digit) {
        index += 1;
    }
    let integer = &text[integer_start..index];
    if integer.is_empty() || (integer.len() > 1 && integer.as_bytes()[0] == b'0') {
        return None;
    }
    let fraction = if bytes.get(index) == Some(&b'.') {
        index += 1;
        let fraction_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        let fraction = &text[fraction_start..index];
        if fraction.is_empty() {
            return None;
        }
        fraction
    } else {
        ""
    };
    let exponent = if matches!(bytes.get(index), Some(b'e') | Some(b'E')) {
        index += 1;
        let exponent_negative = match bytes.get(index) {
            Some(b'+') => {
                index += 1;
                false
            }
            Some(b'-') => {
                index += 1;
                true
            }
            _ => false,
        };
        let exponent_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if index == exponent_start {
            return None;
        }
        let magnitude: i64 = text[exponent_start..index].parse().ok()?;
        if exponent_negative {
            -magnitude
        } else {
            magnitude
        }
    } else {
        0
    };
    (index == bytes.len()).then_some(CanonicalNumberParts {
        negative,
        integer,
        fraction,
        exponent,
    })
}

fn floor_canonical_decimal_text(text: &str, name: &str) -> Result<BigInt, EntityAuthorityError> {
    let invalid =
        || EntityAuthorityError::Jurisdiction(format!("REBALANCE_POLICY_USD_INVALID:{name}"));
    let parts = parse_canonical_number_parts(text).ok_or_else(invalid)?;
    if parts.negative {
        return Err(invalid());
    }
    let point = parts.integer.len() as i64 + parts.exponent;
    if point <= 0 {
        return Ok(BigInt::from(0_u8));
    }
    if point > MAX_CANONICAL_DIGIT_SHIFT {
        return Err(EntityAuthorityError::Jurisdiction(format!(
            "REBALANCE_POLICY_OVERFLOW:{name}"
        )));
    }
    let digits_len = parts.integer.len() + parts.fraction.len();
    let point = point as usize;
    let mut integer_digits = String::with_capacity(point);
    if point <= digits_len {
        integer_digits.push_str(parts.integer);
        integer_digits.push_str(parts.fraction);
        integer_digits.truncate(point);
    } else {
        integer_digits.push_str(parts.integer);
        integer_digits.push_str(parts.fraction);
        integer_digits.extend(std::iter::repeat_n('0', point - digits_len));
    }
    BigInt::parse_bytes(integer_digits.as_bytes(), 10).ok_or_else(invalid)
}

fn parse_policy_usd_defaults(
    value: &CanonicalValue,
) -> Result<(BigInt, BigInt, BigInt), EntityAuthorityError> {
    let invalid = |detail: String| EntityAuthorityError::Jurisdiction(detail);
    let CanonicalValue::Object(fields) = value else {
        return Err(invalid("REBALANCE_POLICY_OBJECT".into()));
    };
    let floor = |name: &str| -> Result<BigInt, EntityAuthorityError> {
        let value = fields
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value))
            .ok_or_else(|| invalid(format!("REBALANCE_POLICY_FIELD_MISSING:{name}")))?;
        match value {
            CanonicalValue::Number(num) => floor_canonical_decimal_text(num.as_str(), name),
            _ => Err(invalid(format!("REBALANCE_POLICY_NUMBER:{name}"))),
        }
    };
    Ok((
        floor("r2cRequestSoftLimit")?,
        floor("hardLimit")?,
        floor("maxFee")?,
    ))
}

/// Twin of TS `resolveJurisdictionRebalanceDefaults` and Rust
/// `inbound_genesis::shadow_policy_rows`: converts committed whole-USD policy
/// defaults (or the protocol default) through an anchored token.
pub fn default_rebalance_policy_row(
    usd_anchors: &EntityTokenUsdAnchors,
    anchor: xln_rscore_protocol::TokenUsdAnchor,
) -> Result<CanonicalValue, EntityAuthorityError> {
    let invalid = |detail: String| EntityAuthorityError::Jurisdiction(detail);
    let (soft_usd, hard_usd, max_fee_usd) = match usd_anchors.raw_rebalance_policy_usd.as_ref() {
        Some(raw) => parse_policy_usd_defaults(raw)?,
        None => {
            let (s, h, m) = xln_rscore_protocol::DEFAULT_REBALANCE_POLICY_USD;
            (BigInt::from(s), BigInt::from(h), BigInt::from(m))
        }
    };
    let convert = |dollars: BigInt| -> Result<BigInt, EntityAuthorityError> {
        xln_rscore_protocol::whole_usd_to_anchored_amount(anchor, &dollars)
            .map_err(|error| invalid(format!("REBALANCE_POLICY_USD:{error}")))
    };
    let soft = convert(soft_usd)?;
    let hard = convert(hard_usd)?;
    let max_fee = convert(max_fee_usd)?;
    if soft <= BigInt::from(0_u8) || hard < soft {
        return Err(invalid("REBALANCE_POLICY_USD_INVALID".into()));
    }
    Ok(CanonicalValue::Object(vec![
        ("r2cRequestSoftLimit".into(), CanonicalValue::BigInt(soft)),
        ("hardLimit".into(), CanonicalValue::BigInt(hard)),
        ("maxAcceptableFee".into(), CanonicalValue::BigInt(max_fee)),
    ]))
}

fn project_jurisdiction(value: CanonicalValue) -> Result<CanonicalValue, EntityAuthorityError> {
    let CanonicalValue::Object(entries) = value else {
        return Err(EntityAuthorityError::Jurisdiction("OBJECT_REQUIRED".into()));
    };
    let allowed = BTreeSet::from([
        "address",
        "name",
        "chainId",
        "depositoryAddress",
        "entityRegistryAddress",
        "registrationBlock",
        "entityRegistryDeploymentBlock",
        "blockTimeMs",
        "accountDisputeFloorSeconds",
        "rebalancePolicyUsd",
        "usdReferenceTokens",
    ]);
    let committed = BTreeSet::from([
        "chainId",
        "depositoryAddress",
        "entityRegistryAddress",
        "registrationBlock",
        "entityRegistryDeploymentBlock",
        "blockTimeMs",
        "accountDisputeFloorSeconds",
        "rebalancePolicyUsd",
        "usdReferenceTokens",
    ]);
    let mut projected = Vec::new();
    for (key, mut value) in entries {
        if !allowed.contains(key.as_str()) {
            return Err(EntityAuthorityError::Jurisdiction(format!(
                "EXTRA_PROPERTY:{key}"
            )));
        }
        if !committed.contains(key.as_str()) {
            continue;
        }
        if matches!(key.as_str(), "depositoryAddress" | "entityRegistryAddress") {
            let CanonicalValue::String(address) = value else {
                return Err(EntityAuthorityError::Jurisdiction(format!(
                    "ADDRESS_REQUIRED:{key}"
                )));
            };
            let address = address.trim().to_ascii_lowercase();
            if address.is_empty() {
                return Err(EntityAuthorityError::Jurisdiction(format!(
                    "ADDRESS_REQUIRED:{key}"
                )));
            }
            value = CanonicalValue::String(address);
        }
        if key == "accountDisputeFloorSeconds" {
            let valid = matches!(&value, CanonicalValue::Number(seconds)
            if seconds.as_str().parse::<u64>().is_ok_and(|seconds| {
                (1..=MAX_ACCOUNT_DISPUTE_FLOOR_SECONDS).contains(&seconds)
            }));
            if !valid {
                return Err(EntityAuthorityError::Jurisdiction(
                    "ACCOUNT_DISPUTE_FLOOR_SECONDS_INVALID".into(),
                ));
            }
        }
        if key == "rebalancePolicyUsd" {
            let CanonicalValue::Object(policy) = &value else {
                return Err(EntityAuthorityError::Jurisdiction(
                    "REBALANCE_POLICY_OBJECT_REQUIRED".into(),
                ));
            };
            if policy.iter().any(|(field, _)| {
                !matches!(
                    field.as_str(),
                    "r2cRequestSoftLimit" | "hardLimit" | "maxFee"
                )
            }) {
                return Err(EntityAuthorityError::Jurisdiction(
                    "REBALANCE_POLICY_EXTRA_PROPERTY".into(),
                ));
            }
        }
        if key == "usdReferenceTokens" {
            // No rows and an absent field are one state with one committed form.
            match project_usd_reference_tokens(value)? {
                Some(rows) => value = rows,
                None => continue,
            }
        }
        projected.push((key, value));
    }
    for required in ["depositoryAddress", "entityRegistryAddress"] {
        if !projected.iter().any(|(key, _)| key == required) {
            return Err(EntityAuthorityError::Jurisdiction(format!(
                "ADDRESS_REQUIRED:{required}"
            )));
        }
    }
    Ok(CanonicalValue::Object(projected))
}

impl EntityFrameAuthority {
    pub fn validate_and_normalize(&self) -> Result<Self, EntityAuthorityError> {
        if self.config.validators.is_empty() {
            return Err(EntityAuthorityError::ValidatorsEmpty);
        }
        let mut seen = BTreeSet::new();
        let mut validators = Vec::with_capacity(self.config.validators.len());
        for validator in &self.config.validators {
            let signer = normalized_signer(validator)?;
            if !seen.insert(signer.clone()) {
                return Err(EntityAuthorityError::DuplicateSigner(signer));
            }
            validators.push(signer);
        }

        let mut shares = BTreeMap::new();
        for (raw_signer, power) in &self.config.shares {
            let signer = normalized_signer(raw_signer)?;
            if shares.insert(signer.clone(), *power).is_some() {
                return Err(EntityAuthorityError::DuplicateSigner(signer));
            }
        }
        let mut total = 0_u64;
        for validator in &validators {
            let power = shares
                .get(validator)
                .copied()
                .filter(|power| *power > 0)
                .ok_or_else(|| EntityAuthorityError::ShareMissing(validator.clone()))?;
            total = total.checked_add(u64::from(power)).ok_or(
                EntityAuthorityError::ThresholdUnreachable {
                    threshold: self.config.threshold,
                    total: u64::MAX,
                },
            )?;
        }
        for signer in shares.keys() {
            if !seen.contains(signer) {
                return Err(EntityAuthorityError::ShareOutsideValidators(signer.clone()));
            }
        }
        if self.config.threshold == 0 || total < u64::from(self.config.threshold) {
            return Err(EntityAuthorityError::ThresholdUnreachable {
                threshold: self.config.threshold,
                total,
            });
        }
        let leader = normalized_signer(&self.leader_state.active_validator_id)?;
        if !seen.contains(&leader) {
            return Err(EntityAuthorityError::LeaderOutsideValidators(leader));
        }
        Ok(Self {
            config: EntityConsensusConfig {
                mode: self.config.mode,
                threshold: self.config.threshold,
                validators,
                shares,
                jurisdiction: self.config.jurisdiction.clone(),
            },
            leader_state: EntityLeaderState {
                active_validator_id: leader,
                view: self.leader_state.view,
                changed_at_height: self.leader_state.changed_at_height,
            },
        })
    }

    /// Values committed by Entity state-root hashing. Display/routing-only
    /// jurisdiction fields are deliberately projected out here, matching
    /// `projectConsensusConfigCommitment` in TypeScript.
    pub(crate) fn commitment_values(
        &self,
    ) -> Result<(CanonicalValue, CanonicalValue), EntityAuthorityError> {
        self.values(true)
    }

    /// Full durable Entity state. Storage must preserve this value exactly so
    /// either TS or Rust can resume the same live replica after a restart.
    pub(crate) fn storage_values(
        &self,
    ) -> Result<(CanonicalValue, CanonicalValue), EntityAuthorityError> {
        self.values(false)
    }

    fn values(
        &self,
        commitment: bool,
    ) -> Result<(CanonicalValue, CanonicalValue), EntityAuthorityError> {
        let authority = self.validate_and_normalize()?;
        let shares = CanonicalValue::Object(
            authority
                .config
                .shares
                .iter()
                .map(|(signer, power)| {
                    (signer.clone(), CanonicalValue::BigInt(BigInt::from(*power)))
                })
                .collect(),
        );
        let mut config = vec![
            ("mode", text(authority.config.mode.as_str())),
            (
                "threshold",
                CanonicalValue::BigInt(BigInt::from(authority.config.threshold)),
            ),
            (
                "validators",
                CanonicalValue::Array(authority.config.validators.into_iter().map(text).collect()),
            ),
            ("shares", shares),
        ];
        if let Some(jurisdiction) = authority.config.jurisdiction {
            let jurisdiction = if commitment {
                project_jurisdiction(jurisdiction)?
            } else {
                jurisdiction
            };
            config.push(("jurisdiction", jurisdiction));
        }
        let config = object(config);
        let leader_state = object(vec![
            (
                "activeValidatorId",
                text(authority.leader_state.active_validator_id),
            ),
            ("view", number("leader.view", authority.leader_state.view)?),
            (
                "changedAtHeight",
                number(
                    "leader.changedAtHeight",
                    authority.leader_state.changed_at_height,
                )?,
            ),
        ]);
        Ok((config, leader_state))
    }

    fn canonical_value(&self) -> Result<CanonicalValue, EntityAuthorityError> {
        let (config, leader_state) = self.values(true)?;
        Ok(object(vec![
            ("domain", text(AUTHORITY_DOMAIN)),
            (
                "authority",
                object(vec![("config", config), ("leaderState", leader_state)]),
            ),
        ]))
    }

    /// Exact durable `postAuthority` projection. Storage reuses the same
    /// normalized values as the authority-root builder; reconstructing this
    /// object in a parent crate would create a second consensus serializer.
    pub fn state_value(&self) -> Result<CanonicalValue, EntityAuthorityError> {
        let (config, leader_state) = self.values(false)?;
        Ok(object(vec![
            ("config", config),
            ("leaderState", leader_state),
        ]))
    }

    pub fn usd_token_anchors(&self) -> Result<EntityTokenUsdAnchors, EntityAuthorityError> {
        usd_token_anchors_from_jurisdiction(self.config.jurisdiction.as_ref())
    }

    pub fn root(&self) -> Result<String, EntityAuthorityError> {
        // Authority uses raw canonical MessagePack, unlike the separately
        // framed binary payload used by Entity-frame headers.
        let encoded = encode_canonical_consensus_bytes(&self.canonical_value()?)
            .map_err(EntityEncodingError::from)?;
        Ok(keccak_bytes(&encoded))
    }

    /// Canonical single-signer predicate (quorum verdict 2026-09-07, shared
    /// with TS `isSingleSignerEntity`): exactly one validator, and that
    /// validator's own share reaches the threshold. A weighted sole validator
    /// (share above threshold) is still a single signer; requiring
    /// `threshold == share` used to push it onto the multi-signer path.
    pub fn is_single_signer(&self) -> Result<bool, EntityAuthorityError> {
        let normalized = self.validate_and_normalize()?;
        let signer = normalized
            .config
            .validators
            .first()
            .ok_or(EntityAuthorityError::ValidatorsEmpty)?;
        let share = normalized
            .config
            .shares
            .get(signer)
            .copied()
            .ok_or_else(|| EntityAuthorityError::ShareMissing(signer.clone()))?;
        Ok(normalized.config.validators.len() == 1 && share >= normalized.config.threshold)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn authority() -> EntityFrameAuthority {
        EntityFrameAuthority {
            config: EntityConsensusConfig {
                mode: ConsensusMode::ProposerBased,
                threshold: 1,
                validators: vec!["H1-Hub".into()],
                shares: BTreeMap::from([("H1-Hub".into(), 1)]),
                jurisdiction: None,
            },
            leader_state: EntityLeaderState {
                active_validator_id: "H1-Hub".into(),
                view: 0,
                changed_at_height: 0,
            },
        }
    }

    #[test]
    fn matches_typescript_authority_root_golden() {
        assert_eq!(
            authority().root().expect("authority root"),
            "0xedc4ddb8ec2d8f0a4e4c83dc91d1c51c16e828fa4bea0a914b64fd57a4bbc704",
        );
        assert!(authority().is_single_signer().expect("single signer"));
    }

    #[test]
    fn matches_typescript_hex_signer_authority_root_golden() {
        let signer = format!("0x{}", "11".repeat(20));
        let authority = EntityFrameAuthority {
            config: EntityConsensusConfig {
                mode: ConsensusMode::ProposerBased,
                threshold: 1,
                validators: vec![signer.clone()],
                shares: BTreeMap::from([(signer.clone(), 1)]),
                jurisdiction: None,
            },
            leader_state: EntityLeaderState {
                active_validator_id: signer,
                view: 0,
                changed_at_height: 0,
            },
        };
        assert_eq!(
            authority.root().expect("authority root"),
            "0x88bc0b422d4d903a1630c3b2665df65fda9009e2a338c656d8bedc844f386081",
        );
    }

    #[test]
    fn is_single_signer_matches_typescript_for_weighted_sole_validator() {
        // Sole validator whose share exceeds the threshold: TS
        // `isSingleSignerEntity` (validators.length === 1 && share >= threshold
        // after the quorum alignment) says single signer; the old Rust
        // `threshold == share` said multi-signer.
        let mut weighted = authority();
        weighted.config.shares = BTreeMap::from([("H1-Hub".into(), 3)]);
        weighted.config.threshold = 2;
        assert!(
            weighted
                .is_single_signer()
                .expect("weighted sole validator")
        );
        weighted.config.threshold = 3;
        assert!(
            weighted
                .is_single_signer()
                .expect("exact-share sole validator")
        );
        weighted.config.threshold = 1;
        assert!(
            weighted
                .is_single_signer()
                .expect("threshold-1 sole validator")
        );
        // Two validators are never a single signer, whatever the threshold.
        let mut board = authority();
        board.config.validators.push("h1-user".into());
        board.config.shares.insert("h1-user".into(), 1);
        board.config.threshold = 1;
        assert!(!board.is_single_signer().expect("two-validator board"));
        board.config.threshold = 2;
        assert!(!board.is_single_signer().expect("two-validator quorum"));
    }

    #[test]
    fn rejects_duplicate_or_unreachable_authority() {
        let mut duplicate = authority();
        duplicate.config.validators.push("h1-hub".into());
        assert!(matches!(
            duplicate.root(),
            Err(EntityAuthorityError::DuplicateSigner(signer)) if signer == "h1-hub"
        ));
        let mut unreachable = authority();
        unreachable.config.threshold = 2;
        assert!(matches!(
            unreachable.root(),
            Err(EntityAuthorityError::ThresholdUnreachable {
                threshold: 2,
                total: 1
            })
        ));
    }

    const USD_REFERENCE_ANCHOR_VECTOR: &str =
        include_str!("../../../../fixtures/entity-kernel/usd-reference-anchor-v1.json");

    fn string_field(value: &serde_json::Value, name: &str) -> CanonicalValue {
        CanonicalValue::String(value[name].as_str().expect("vector string").to_string())
    }

    fn u64_field(value: &serde_json::Value, name: &'static str) -> CanonicalValue {
        number(name, value[name].as_u64().expect("vector number")).expect("safe number")
    }

    /// TS/Rust parity for the committed reference rows: every case of the
    /// shared vector yields the authority root TypeScript recorded.
    #[test]
    fn usd_reference_rows_match_the_typescript_authority_roots() {
        let vector: serde_json::Value =
            serde_json::from_str(USD_REFERENCE_ANCHOR_VECTOR).expect("vector json");
        let fixture = &vector["authority"];
        let validator = fixture["validator"]
            .as_str()
            .expect("validator")
            .to_string();
        let base = &fixture["jurisdiction"];
        let cases = fixture["cases"].as_array().expect("cases");
        assert_eq!(cases.len(), 5);
        for case in cases {
            let mut jurisdiction = vec![
                ("name".to_string(), string_field(base, "name")),
                ("address".to_string(), string_field(base, "address")),
                ("chainId".to_string(), u64_field(base, "chainId")),
                (
                    "depositoryAddress".to_string(),
                    string_field(base, "depositoryAddress"),
                ),
                (
                    "entityRegistryAddress".to_string(),
                    string_field(base, "entityRegistryAddress"),
                ),
            ];
            if let Some(rows) = case["usdReferenceTokens"].as_array() {
                let rows = rows
                    .iter()
                    .map(|row| {
                        CanonicalValue::Object(vec![
                            ("asset".to_string(), string_field(row, "asset")),
                            ("tokenId".to_string(), u64_field(row, "tokenId")),
                            ("address".to_string(), string_field(row, "address")),
                        ])
                    })
                    .collect();
                jurisdiction.push((
                    "usdReferenceTokens".to_string(),
                    CanonicalValue::Array(rows),
                ));
            }
            let authority = EntityFrameAuthority {
                config: EntityConsensusConfig {
                    mode: ConsensusMode::ProposerBased,
                    threshold: 1,
                    validators: vec![validator.clone()],
                    shares: BTreeMap::from([(validator.clone(), 1)]),
                    jurisdiction: Some(CanonicalValue::Object(jurisdiction)),
                },
                leader_state: EntityLeaderState {
                    active_validator_id: validator.clone(),
                    view: 0,
                    changed_at_height: 0,
                },
            };
            assert_eq!(
                authority.root().expect("authority root"),
                case["authorityRoot"].as_str().expect("root"),
                "case {}",
                case["name"],
            );
        }
    }

    #[test]
    fn rejects_reference_rows_typescript_rejects() {
        let row = |asset: &str, token_id: u64, address: &str| {
            CanonicalValue::Object(vec![
                (
                    "asset".to_string(),
                    CanonicalValue::String(asset.to_string()),
                ),
                (
                    "tokenId".to_string(),
                    number("tokenId", token_id).expect("number"),
                ),
                (
                    "address".to_string(),
                    CanonicalValue::String(address.to_string()),
                ),
            ])
        };
        let usdt = format!("0x{}", "a1".repeat(20));
        let other = format!("0x{}", "c2".repeat(20));
        for (rows, detail) in [
            (
                vec![row("DOGE", 1, &usdt)],
                "USD_REFERENCE_TOKEN_ASSET_UNKNOWN:DOGE",
            ),
            (
                vec![row("USDT", 0, &usdt)],
                "USD_REFERENCE_TOKEN_ID_INVALID",
            ),
            (
                vec![row("USDT", 1, &usdt), row("WETH", 1, &other)],
                "USD_REFERENCE_TOKEN_ID_INVALID",
            ),
            (
                vec![row("USDT", 1, &usdt), row("WETH", 2, &usdt)],
                "USD_REFERENCE_TOKEN_ADDRESS_INVALID:2",
            ),
            (
                vec![row("USDT", 1, &format!("0x{}", "00".repeat(20)))],
                "USD_REFERENCE_TOKEN_ADDRESS_INVALID:1",
            ),
        ] {
            assert!(matches!(
                project_usd_reference_tokens(CanonicalValue::Array(rows)),
                Err(EntityAuthorityError::Jurisdiction(found)) if found == detail
            ));
        }
    }
}
