//! Exact shape of the Account txs that keep their canonical object.
//!
//! Parity target: `core/account/tx-validation/{special,payment-schemas}.ts`. A
//! peer's extra or mistyped field must die here: the engine reads only the
//! fields it knows, so it would commit and hash a frame TypeScript cannot decode.

use super::*;

#[derive(Clone, Copy)]
enum Kind {
    Text,
    Integer,
    Token,
    Flag,
    Amount,
    Record,
    Array,
}
use Kind::*;

type Fields<'a> = &'a [(&'static str, Kind)];
type Checked = Result<(), AccountInputJsonError>;
pub(super) type Check = fn(&Value, u64, &str) -> Checked;

fn check(value: &Value, kind: Kind, index: u64, path: &str) -> Checked {
    match kind {
        Text => text(value, index, path).map(drop),
        Integer => unsigned(value, index, path).map(drop),
        Token => token_id(value, index, path).map(drop),
        Flag => boolean(value, index, path).map(drop),
        Amount => tagged_bigint(value, index, path).map(drop),
        Record if value.get("__xlnType").is_none() => object(value, index, path).map(drop),
        Array if value.is_array() => Ok(()),
        Record | Array => Err(invalid(index, path, "SHAPE_INVALID")),
    }
}

fn exact(value: &Value, required: Fields, optional: Fields, index: u64, path: &str) -> Checked {
    let data = object(value, index, path)?;
    let names = |fields: Fields| fields.iter().map(|(name, _)| *name).collect::<Vec<_>>();
    exact_fields(data, &names(required), &names(optional), index, path)?;
    for (name, kind) in required.iter().chain(optional) {
        if let Some(value) = data.get(*name) {
            check(value, *kind, index, &format!("{path}.{name}"))?;
        }
    }
    Ok(())
}

pub(super) fn cross_pull_lock(value: &Value, index: u64, path: &str) -> Checked {
    let required = [
        ("pullId", Text),
        ("tokenId", Token),
        ("amount", Amount),
        ("fullHash", Text),
        ("partialRoot", Text),
        ("deadline", Integer),
        ("crossJurisdiction", Record),
        ("crossJurisdictionRoute", Record),
    ];
    exact(value, &required, &[], index, path)
}

pub(super) fn cross_pull_close(value: &Value, index: u64, path: &str) -> Checked {
    let required = [("pullId", Text), ("binary", Text), ("proof", Record)];
    exact(
        value,
        &required,
        &[("executionAmount", Amount)],
        index,
        path,
    )?;
    let path = format!("{path}.proof");
    let required = [
        ("orderId", Text),
        ("routeHash", Text),
        ("sourcePullId", Text),
        ("targetPullId", Text),
        ("fillRatio", Integer),
        ("cumulativeSourceAmount", Amount),
        ("cumulativeTargetAmount", Amount),
        ("binaryHash", Text),
        ("closeMode", Text),
    ];
    let proof = &value["proof"];
    exact(proof, &required, &[], index, &path)?;
    u16_value(&proof["fillRatio"], index, &format!("{path}.fillRatio"))?;
    match proof["closeMode"].as_str() {
        Some("full" | "partial_cancel_remainder" | "pure_cancel") => Ok(()),
        _ => Err(invalid(index, path, "CLOSE_MODE_INVALID")),
    }
}

pub(super) fn settle_transition(value: &Value, index: u64, path: &str) -> Checked {
    let common = [("kind", Text), ("revision", Integer)];
    let with = |fields: Fields| [common.as_slice(), fields].concat();
    match value["kind"].as_str() {
        Some("upsert") => {
            let required = with(&[("ops", Array), ("executorIsLeft", Flag)]);
            let optional = [("previousWorkspaceHash", Text), ("memo", Text)];
            exact(value, &required, &optional, index, path)?;
            let ops = value["ops"].as_array().filter(|ops| !ops.is_empty());
            ops.ok_or_else(|| invalid(index, path, "OPS_EMPTY"))?
                .iter()
                .try_for_each(|op| settlement_op(op, index, &format!("{path}.ops")))
        }
        Some("submit" | "clear") => {
            exact(value, &with(&[("workspaceHash", Text)]), &[], index, path)
        }
        Some("hanko") => {
            let required = with(&[
                ("workspaceHash", Text),
                ("settlementNonce", Integer),
                ("postProof", Record),
            ]);
            let optional = [("settlementHash", Text), ("settlementHanko", Text)];
            exact(value, &required, &optional, index, path)?;
            let required = [
                ("nonce", Integer),
                ("proposerIsLeft", Flag),
                ("proofBodyHash", Text),
                ("disputeHash", Text),
            ];
            let path = format!("{path}.postProof");
            exact(
                &value["postProof"],
                &required,
                &[("hanko", Text)],
                index,
                &path,
            )
        }
        _ => Err(invalid(index, path, "KIND_INVALID")),
    }
}

fn settlement_op(op: &Value, index: u64, path: &str) -> Checked {
    let common = [("type", Text), ("tokenId", Token)];
    let with = |fields: Fields| [common.as_slice(), fields].concat();
    match op["type"].as_str() {
        Some("r2c" | "c2r" | "r2r") => exact(op, &with(&[("amount", Amount)]), &[], index, path),
        Some("rawDiff") => {
            let required = with(&[
                ("leftDiff", Amount),
                ("rightDiff", Amount),
                ("collateralDiff", Amount),
                ("ondeltaDiff", Amount),
            ]);
            exact(op, &required, &[], index, path)
        }
        Some("forgive") => {
            let required = with(&[
                ("leftIsDebtor", Flag),
                ("debtIndex", Integer),
                ("createdSeq", Amount),
            ]);
            exact(op, &required, &[], index, path)?;
            let sequence = tagged_bigint(&op["createdSeq"], index, path)?;
            if sequence < 1.into() || sequence.bits() > 192 {
                return Err(invalid(index, path, "CREATED_SEQ_INVALID"));
            }
            Ok(())
        }
        _ => Err(invalid(index, path, "OP_TYPE_INVALID")),
    }
}
