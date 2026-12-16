use serde_json::{Value, json};

use super::{RemoteRow, bytes, delivery_units, merge_rows};

fn output(height: u64, proposal: u64) -> Value {
    json!({"runtimeId":format!("0x{}", "11".repeat(20)),
        "entityId":format!("0x{}", "22".repeat(32)), "signerId":"signer",
        "from":format!("0x{}", "33".repeat(20)),
        "sourceRuntimeFrame":{"height":height,"timestamp":height * 100},
        "entityTxs":[{"type":"accountInput","data":{"kind":"ack_frame",
            "fromEntityId":format!("0x{}", "44".repeat(32)),
            "toEntityId":format!("0x{}", "22".repeat(32)),
            "ack":{"height":proposal-1,"frameHash":"ack-hash","frameHanko":"ack-proof"},
            "proposal":{"frame":{"height":proposal,"stateHash":"proposal-hash",
                "accountTxs":[{"type":"request_collateral","data":{"amount":"7"}}]},
                "frameHanko":"proposal-proof"}}}]})
}

#[test]
fn cross_j_r6_h72_pending_merge_selects_whole_proof_in_the_first_slot() {
    let retained = output(71, 6);
    let middle = output(72, 7);
    let mut stronger = retained.clone();
    stronger["entityTxs"][0]["data"]["proposal"]["disputeHanko"] =
        json!({"hash":"proof","hanko":"signature"});
    stronger["sourceRuntimeFrame"] = json!({"height":70,"timestamp":7000});
    assert_eq!(
        merge_rows(vec![retained.clone(), middle.clone(), stronger.clone()]).unwrap(),
        vec![stronger.clone(), middle.clone()]
    );
    let mut newer = retained.clone();
    newer["sourceRuntimeFrame"] = json!({"height":72,"timestamp":7200});
    assert_eq!(
        merge_rows(vec![retained.clone(), middle, newer.clone()]).unwrap()[0],
        newer
    );
    let mut tie = retained.clone();
    tie["entityTxs"][0]["data"]["proposal"]["frameHanko"] = json!("alternate-proof");
    let expected = if bytes(&retained).unwrap() <= bytes(&tie).unwrap() {
        retained.clone()
    } else {
        tie.clone()
    };
    assert_eq!(
        merge_rows(vec![retained.clone(), tie]).unwrap(),
        vec![expected]
    );
    assert_eq!(
        merge_rows(vec![stronger.clone(), retained.clone()]).unwrap(),
        vec![stronger]
    );
    let mut other_route = retained.clone();
    other_route["runtimeId"] = json!(format!("0x{}", "bb".repeat(20)));
    assert_eq!(merge_rows(vec![retained, other_route]).unwrap().len(), 2);
}

#[test]
fn cross_j_r6_h72_pending_merge_splits_lanes_and_rejects_precommit_equivocation() {
    let mut combined = output(72, 6);
    combined["proposedFrame"] = json!({"height":9,"hash":"entity-hash"});
    combined["hashPrecommitFrame"] = json!({"height":9,"frameHash":"entity-hash"});
    combined["hashPrecommits"] = json!({"__xlnType":"Map","value":[["Signer",["signature"]]]});
    let split = merge_rows(vec![combined]).unwrap();
    assert_eq!(split.len(), 3);
    assert!(split[0].get("proposedFrame").is_some());
    assert!(split[1].get("hashPrecommits").is_some());
    assert!(split[2].get("entityTxs").is_some());
    let merged = merge_rows(vec![split[1].clone(), split[1].clone()]).unwrap();
    assert_eq!(merged.len(), 1);
    assert_eq!(
        merged[0]["hashPrecommits"]["value"],
        json!([["signer", ["signature"]]])
    );
    let mut forged = split[1].clone();
    forged["hashPrecommits"]["value"][0][1] = json!(["forged"]);
    assert!(
        merge_rows(vec![split[1].clone(), forged])
            .unwrap_err()
            .contains("PRECOMMIT_EQUIVOCATION")
    );
    let mut commit = split[0].clone();
    commit["proposedFrame"]["hankos"] = json!(["quorum"]);
    assert_eq!(
        merge_rows(vec![split[0].clone(), commit.clone()]).unwrap(),
        vec![commit]
    );
    let mut ack = output(72, 6);
    ack["entityTxs"][0]["data"]["kind"] = json!("ack");
    ack["entityTxs"][0]["data"]
        .as_object_mut()
        .unwrap()
        .remove("proposal");
    let merged = merge_rows(vec![ack.clone(), ack.clone()]).unwrap();
    assert_eq!(
        merged[0]["entityTxs"],
        json!([ack["entityTxs"][0], ack["entityTxs"][0]])
    );
}

/// Both halves of one real opening, from the stored outbox of a Hub.
fn opening() -> [Value; 2] {
    use base64::Engine as _;
    let capsule: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/runtime-transport/r7-h44-atomic.json"
    )))
    .unwrap();
    [0, 1].map(|index| {
        let row = capsule["rowsBase64"][index].as_str().unwrap();
        let row = base64::engine::general_purpose::STANDARD.decode(row);
        crate::decode_storage_payload(&row.unwrap()).unwrap()
    })
}

/// A later plain proposal of the Account that `half` belongs to.
fn later_on(half: &Value) -> Value {
    let mut later = half.clone();
    later["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"] =
        json!([{"type":"request_collateral","data":{"amount":"7"}}]);
    later
}

/// Units in delivery order: the places of their rows, and whether they wait.
fn units(values: &[&Value]) -> Result<Vec<(Vec<usize>, bool)>, String> {
    let rows = values.iter().enumerate().map(|(index, value)| RemoteRow {
        index,
        target: value["runtimeId"].as_str().unwrap().to_owned(),
        frame: (index as u64, 1),
        pair: None,
        value: (*value).clone(),
    });
    let units = delivery_units(&rows.collect::<Vec<_>>())?;
    Ok(units
        .into_iter()
        .map(|unit| (unit.rows, unit.held))
        .collect())
}

#[test]
fn a_lone_half_holds_only_later_rows_of_its_account_until_its_sibling_comes() {
    let [source, target] = opening();
    let (same_account, sibling_account) = (later_on(&source), later_on(&target));
    let mut elsewhere = later_on(&source);
    elsewhere["runtimeId"] = json!(format!("0x{}", "bb".repeat(20)));
    let waiting = [&sibling_account, &source, &same_account, &elsewhere];
    assert_eq!(
        units(&waiting).unwrap(),
        [
            (vec![0], false),
            (vec![1], true),
            (vec![2], true),
            (vec![3], false),
        ]
    );
    let completed = [&source, &same_account, &target];
    assert_eq!(
        units(&completed).unwrap(),
        [(vec![0, 2], false), (vec![1], false)]
    );
}

#[test]
fn a_row_that_waits_holds_its_other_accounts_too() {
    let [source, target] = opening();
    let mut both = later_on(&source);
    let other = later_on(&target);
    let txs = both["entityTxs"].as_array_mut().unwrap();
    txs.push(other["entityTxs"][0].clone());
    assert_eq!(
        units(&[&source, &both, &other]).unwrap(),
        [(vec![0], true), (vec![1], true), (vec![2], true)]
    );
}

#[test]
fn the_halves_of_a_pair_for_two_runtimes_are_an_error() {
    let [source, mut target] = opening();
    target["runtimeId"] = json!(format!("0x{}", "bb".repeat(20)));
    let error = units(&[&source, &target]).unwrap_err();
    assert!(error.contains("CROSS_J_SIBLING_RUNTIME_SPLIT"), "{error}");
}
