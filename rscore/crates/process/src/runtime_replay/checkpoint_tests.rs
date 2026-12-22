use super::*;

#[test]
fn accounts_roots_preserve_every_entity_and_signer_owner() {
    use xln_rscore_entity_kernel::EntityStateSlice;
    use xln_rscore_runtime::{RuntimeEntityKey, RuntimeState};

    let slots = [
        ([1; 32], "alice", [11; 32]),
        ([2; 32], "bob", [22; 32]),
        ([1; 32], "carol", [33; 32]),
    ];
    let mut state = RuntimeState {
        height: 22,
        timestamp: 1_788_569_031_627,
        e_replicas: slots
            .iter()
            .map(|(entity_id, signer, root)| {
                (
                    RuntimeEntityKey::new(*entity_id, signer).unwrap(),
                    RuntimeEntityState {
                        accounts_root: *root,
                        entity: EntityStateSlice::empty(
                            encode_hex_prefixed(entity_id),
                            1_788_569_031_627,
                        ),
                    },
                )
            })
            .collect(),
    };
    let expected = BTreeMap::from([
        (
            format!("{}:alice", encode_hex_prefixed(&[1; 32])),
            encode_hex_prefixed(&[11; 32]),
        ),
        (
            format!("{}:bob", encode_hex_prefixed(&[2; 32])),
            encode_hex_prefixed(&[22; 32]),
        ),
        (
            format!("{}:carol", encode_hex_prefixed(&[1; 32])),
            encode_hex_prefixed(&[33; 32]),
        ),
    ]);
    assert_eq!(accounts_roots(&state), expected);
    state
        .e_replicas
        .remove(&RuntimeEntityKey::new([2; 32], "bob").unwrap());
    assert_ne!(
        accounts_roots(&state),
        expected,
        "restart must detect an omitted second owner"
    );
}
