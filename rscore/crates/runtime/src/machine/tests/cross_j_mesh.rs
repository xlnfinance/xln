//! Orders between several networks. This engine makes its own wakes, so it must write the frames that TypeScript wrote.
use super::cross_j_lifecycle_fixture::runtime_from_initial;
use crate::{
    CanonicalEntityInfraMaterializer, RuntimeEntityInput, RuntimeLiveInput, apply_runtime_live,
};
use serde_json::{Value, json};

const VECTOR: &str = include_str!("../../../../../fixtures/cross-j-mesh/mesh-v1.json");

fn run(name: &str) {
    let vector: Value = serde_json::from_str(VECTOR).unwrap();
    let cases = vector["cases"].as_array().unwrap();
    let case = cases.iter().find(|case| case["name"] == name).unwrap();
    let mut runtime = runtime_from_initial(case, "hub").unwrap();
    for (index, frame) in case["frames"].as_array().unwrap().iter().enumerate() {
        let inputs = frame["inputs"].as_array().unwrap().iter().cloned();
        let input = RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: inputs
                .map(|input| RuntimeEntityInput::decode(input).unwrap())
                .collect(),
            timestamp: 10_000,
        };
        let mut infra = CanonicalEntityInfraMaterializer::new();
        let applied = apply_runtime_live(runtime, input, &mut infra)
            .unwrap_or_else(|error| panic!("{name}: frame {index}: {error}"));
        let hash = |bytes: &[u8]| format!("0x{}", hex::encode(bytes));
        let frames = applied.outputs.entities.iter().map(|entity| {
            json!([
                hash(&entity.entity_id),
                entity.entity_frame_height,
                entity.entity_frame_hash
            ])
        });
        let expected = frame["entityFrames"].as_array().unwrap().iter();
        let expected = expected.map(|row| json!([row["entityId"], row["height"], row["hash"]]));
        assert_eq!(
            frames.collect::<Vec<_>>(),
            expected.collect::<Vec<_>>(),
            "{name}: Entity frames of {index}"
        );
        let accounts = applied.outputs.touches.accounts.iter();
        let mut written = accounts
            .map(|account| json!([account.entity_id, account.counterparty_id]))
            .collect::<Vec<_>>();
        let mut seen = std::collections::BTreeSet::new();
        written.retain(|row| seen.insert(row.to_string()));
        assert_eq!(
            json!(written),
            frame["writtenAccounts"],
            "{name}: written Accounts of {index}"
        );
        runtime = applied.replica;
    }
}

#[test]
fn an_entity_with_an_input_gets_no_wake_behind_it() {
    run("an Entity with an input in the queue gets no wake behind it");
}

#[test]
fn a_sibling_command_runs_before_a_waiting_account_input() {
    run("a sibling command runs before an Account input that waits");
}

#[test]
fn a_waiting_command_moves_up_when_a_sibling_takes_its_number() {
    run("a sibling command takes the number of one that waits");
}

#[test]
fn a_command_from_another_device_never_moves_up() {
    run("a command from another device keeps its number and is late");
}

#[test]
fn waiting_orders_open_by_the_text_of_their_ids() {
    run("waiting orders open by the text of their ids");
}

#[test]
fn a_setup_frame_writes_no_account_that_waits() {
    run("a setup frame writes no Account that waits");
}

#[test]
fn a_waiting_order_opens_beside_an_account_input() {
    run("a waiting order opens although only an Account input comes");
}

#[test]
fn a_sibling_hears_a_setup_and_a_fill_of_one_frame() {
    run("a sibling hears a setup and a fill of one frame");
}

#[test]
fn a_late_command_from_another_device_makes_no_frame() {
    run("a command from another device that is late makes no frame");
}

#[test]
fn two_entities_that_wake_together_go_by_their_ids() {
    run("two Entities that wake together go by their ids");
}
