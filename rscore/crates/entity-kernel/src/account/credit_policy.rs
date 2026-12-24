//! Local Entity settings are checkpointed independently of bilateral state.
//! Storage uses unsigned decimal text, signed commands use native BigInt.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use num_bigint::BigInt;
use xln_rscore_engine::TokenId;
use xln_rscore_engine::credit_policy::{
    CreditPolicy, CreditorContext, DEFAULT_MAX_REBALANCE_FEE_BPS,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue as Value, TokenUsdAnchor};

type Fields = Vec<(String, Value)>;
type Checked<T> = Result<T, String>;

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct CreditState {
    // Preserve absence vs an empty object and exact stored decimal text.
    policies: Option<Arc<Value>>,
}

fn object(value: &Value) -> Checked<&Fields> {
    let Value::Object(fields) = value else {
        return Err("CREDIT_OBJECT".into());
    };
    let mut names = BTreeSet::new();
    if fields
        .iter()
        .any(|(k, _)| k.trim().is_empty() || !names.insert(k))
    {
        return Err("CREDIT_FIELD".into());
    }
    Ok(fields)
}

fn exact(value: &Value, required: &[&str], optional: &[&str]) -> Checked<()> {
    if object(value)?
        .iter()
        .any(|(key, _)| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
        || required.iter().any(|name| value.field(name).is_none())
    {
        return Err("CREDIT_FIELDS".into());
    }
    Ok(())
}

fn number(row: &Value, name: &str) -> Checked<u64> {
    row.u64_field(name)
        .filter(|v| *v <= 9_007_199_254_740_991)
        .ok_or_else(|| format!("CREDIT_NUMBER:{name}"))
}

fn unsigned(raw: &str) -> Checked<BigInt> {
    if raw.is_empty()
        || raw.len() > 1 && raw.starts_with('0')
        || !raw.bytes().all(|c| c.is_ascii_digit())
    {
        return Err("CREDIT_DECIMAL".into());
    }
    raw.parse().map_err(|_| "CREDIT_DECIMAL".into())
}

fn amount(raw: &Value) -> Checked<BigInt> {
    let Value::String(s) = raw else {
        return Err("CREDIT_AMOUNT".into());
    };
    unsigned(s)
}

/// A cap may name only an id that a token can have.
pub(crate) fn cap_token(raw: &str) -> Checked<u16> {
    raw.parse::<u16>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == raw)
        .ok_or_else(|| "CREDIT_TOKEN_ID".into())
}

fn parse_policy(value: &Value) -> Checked<CreditPolicy> {
    exact(
        value,
        &["usdCreditLimitMinor", "updatedAt"],
        &["maxRebalanceFeeBps", "tokenHardLimits"],
    )?;
    number(value, "updatedAt")?;
    let usd_limit_minor = match value.field("usdCreditLimitMinor") {
        Some(Value::Null) => None,
        Some(s) => Some(amount(s)?),
        None => return Err("CREDIT_LIMIT".into()),
    };
    let mut token_hard_limits = BTreeMap::new();
    if let Some(caps) = value.field("tokenHardLimits") {
        for (k, v) in object(caps)? {
            token_hard_limits.insert(cap_token(k)?, amount(v)?);
        }
    }
    let fee = value
        .field("maxRebalanceFeeBps")
        .map(|_| number(value, "maxRebalanceFeeBps"))
        .transpose()?
        .unwrap_or(u64::from(DEFAULT_MAX_REBALANCE_FEE_BPS));
    if fee > 10_000 {
        return Err("CREDIT_PARAMETERS".into());
    }
    Ok(CreditPolicy {
        usd_limit_minor,
        token_hard_limits,
        max_rebalance_fee_bps: fee as u16,
    })
}

fn stored_number(n: u64) -> Checked<Value> {
    CanonicalNumber::try_from_u64(n)
        .map(Value::Number)
        .map_err(|e| e.to_string())
}

fn decimal(value: &Value) -> Checked<Value> {
    match value {
        Value::BigInt(amount) if *amount >= BigInt::ZERO => Ok(Value::String(amount.to_string())),
        _ => Err("CREDIT_EXPECTED_UNSIGNED_AMOUNT".into()),
    }
}

fn policy_fingerprint(record: Option<&Value>) -> Checked<String> {
    let Some(record) = record else {
        return Ok("unconfigured".into());
    };
    let CreditPolicy {
        usd_limit_minor,
        token_hard_limits,
        max_rebalance_fee_bps,
    } = parse_policy(record)?;
    let usd = usd_limit_minor.map_or_else(|| "null".into(), |limit| limit.to_string());
    let fee = record
        .field("maxRebalanceFeeBps")
        .map_or_else(String::new, |_| max_rebalance_fee_bps.to_string());
    let updated_at = number(record, "updatedAt")?;
    let caps = token_hard_limits
        .iter()
        .map(|(id, limit)| format!("{id}:{limit}"))
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!("usd={usd}|fee={fee}|ts={updated_at}|caps={caps}"))
}

impl CreditState {
    pub fn from_storage(policies: Option<&Value>) -> Checked<Self> {
        if let Some(value) = policies {
            for (peer, policy) in object(value)? {
                if !peer.starts_with("0x")
                    || peer.len() != 66
                    || !peer[2..]
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                {
                    return Err("CREDIT_COUNTERPARTY".into());
                }
                parse_policy(policy)?;
            }
        }
        Ok(Self {
            policies: policies.cloned().map(Arc::new),
        })
    }

    pub fn policies(&self) -> Option<&Value> {
        self.policies.as_deref()
    }

    fn record(&self, peer: &str) -> Option<&Value> {
        self.policies()?.field(peer)
    }

    pub(crate) fn max_rebalance_fee_bps(&self, peer: &str) -> Checked<u16> {
        let policy = self.record(peer).map(parse_policy).transpose()?;
        Ok(policy.map_or(DEFAULT_MAX_REBALANCE_FEE_BPS, |p| p.max_rebalance_fee_bps))
    }

    pub(crate) fn token_hard_limit(&self, peer: &str, token: TokenId) -> Checked<Option<BigInt>> {
        let policy = self.record(peer).map(parse_policy).transpose()?;
        Ok(policy.and_then(|mut p| p.token_hard_limits.remove(&token.get())))
    }

    pub(crate) fn configure(
        &mut self,
        peer: &str,
        command: &Value,
        now: u64,
    ) -> Checked<CreditPolicy> {
        let limit = match command.field("usdCreditLimitMinor") {
            Some(Value::Null) => Value::Null,
            Some(value) => decimal(value)?,
            None => return Err("CREDIT_LIMIT".into()),
        };
        let mut row = vec![
            ("usdCreditLimitMinor".into(), limit),
            ("updatedAt".into(), stored_number(now)?),
        ];
        if let Some(value) = command.field("tokenHardLimits") {
            let caps = object(value)?
                .iter()
                .map(|(id, v)| Ok((id.clone(), decimal(v)?)))
                .collect::<Checked<Fields>>()?;
            if !caps.is_empty() {
                row.push(("tokenHardLimits".into(), Value::Object(caps)));
            }
        }
        if let Some(expected) = command.field("expectedPolicyFingerprint") {
            let Value::String(expected) = expected else {
                return Err("ACCOUNT_CREDIT_POLICY_EXPECTED_FINGERPRINT_INVALID".into());
            };
            if expected != &policy_fingerprint(self.record(peer))? {
                return Err("ACCOUNT_CREDIT_POLICY_STALE_REVISION".into());
            }
        }
        if let Some(fee) = command.field("maxRebalanceFeeBps") {
            row.push(("maxRebalanceFeeBps".into(), fee.clone()));
        }
        let record = Value::Object(row);
        let policy = parse_policy(&record)?;
        let mut records = BTreeMap::new();
        if let Some(value) = self.policies() {
            records.extend(object(value)?.iter().cloned());
        }
        records.insert(peer.into(), record);
        self.policies = Some(Arc::new(Value::Object(records.into_iter().collect())));
        Ok(policy)
    }

    pub(crate) fn contexts(
        &self,
        anchors: &crate::EntityTokenUsdAnchors,
    ) -> Checked<BTreeMap<xln_rscore_batch::AccountId, Arc<CreditorContext>>> {
        let Some(policies) = self.policies() else {
            return Ok(BTreeMap::new());
        };
        let anchors: Arc<[TokenUsdAnchor]> = anchors.rows().into();
        object(policies)?
            .iter()
            .map(|(peer, record)| {
                let entity = xln_rscore_engine::EntityId::parse(peer).map_err(|e| e.to_string())?;
                let context = CreditorContext {
                    policy: parse_policy(record)?,
                    anchors: Arc::clone(&anchors),
                };
                Ok((
                    xln_rscore_batch::AccountId::from_bytes(*entity.as_bytes()),
                    Arc::new(context),
                ))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    fn command(limit: u64, more: &[(&str, Value)]) -> Value {
        let limit = [("usdCreditLimitMinor", Value::BigInt(limit.into()))];
        Value::Object(
            limit
                .iter()
                .chain(more)
                .map(|(name, value)| ((*name).into(), value.clone()))
                .collect(),
        )
    }

    #[test]
    fn configure_rejects_stale_expected_policy_fingerprint() {
        let peer = peer("bb");
        let mut state = CreditState::default();
        let caps = Value::Object(
            [10u32, 2]
                .map(|id| (id.to_string(), Value::BigInt(id.into())))
                .into(),
        );
        let first = [
            ("tokenHardLimits", caps),
            ("maxRebalanceFeeBps", stored_number(25).unwrap()),
            (
                "expectedPolicyFingerprint",
                Value::String("unconfigured".into()),
            ),
        ];
        state
            .configure(&peer, &command(50_000_000_000, &first), 1_000)
            .unwrap();
        let edit = |expected: &str| {
            let fields = [
                ("usdCreditLimitMinor", Value::Null),
                ("expectedPolicyFingerprint", Value::String(expected.into())),
            ];
            Value::Object(fields.map(|(name, value)| (name.into(), value)).into())
        };
        assert_eq!(
            state.configure(&peer, &edit("unconfigured"), 2_000),
            Err("ACCOUNT_CREDIT_POLICY_STALE_REVISION".into())
        );
        let current = "usd=50000000000|fee=25|ts=1000|caps=2:2,10:10";
        state.configure(&peer, &edit(current), 2_000).unwrap();
        assert_eq!(
            policy_fingerprint(state.record(&peer)).as_deref(),
            Ok("usd=null|fee=|ts=2000|caps=")
        );
    }

    #[test]
    fn every_hub_keeps_its_own_policy_whatever_the_order() {
        let hubs = [("aa", 50_000_000_000), ("bb", 51_000_000_000)];
        let configured = |order: [usize; 2]| {
            let mut state = CreditState::default();
            for (hub, limit) in order.map(|index| hubs[index]) {
                let command = command(limit, &[]);
                state.configure(&peer(hub), &command, 1_000).unwrap();
            }
            state
        };
        let state = configured([0, 1]);
        assert_eq!(state.policies(), configured([1, 0]).policies());
        for (hub, limit) in hubs {
            let policy = parse_policy(state.record(&peer(hub)).unwrap()).unwrap();
            assert_eq!(policy.usd_limit_minor, Some(limit.into()));
        }
    }

    #[test]
    fn full_replace_without_fingerprint_clears_omitted_fee_bps() {
        let peer = peer("cc");
        let mut state = CreditState::default();
        let fee = stored_number(100).unwrap();
        let initial = command(50_000_000_000, &[("maxRebalanceFeeBps", fee)]);
        state.configure(&peer, &initial, 1_000).unwrap();
        assert_eq!(state.max_rebalance_fee_bps(&peer), Ok(100));
        let replace = command(50_000_000_000, &[]);
        state.configure(&peer, &replace, 2_000).unwrap();
        assert_eq!(
            state.max_rebalance_fee_bps(&peer),
            Ok(DEFAULT_MAX_REBALANCE_FEE_BPS)
        );
    }
}
