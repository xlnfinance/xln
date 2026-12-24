//! A deposit waits in the Account until the other side has seen it too.

use super::outbox_snapshot::{open, start};
use super::*;
use std::path::Path;

fn claim(height: u64) -> (u64, xln_rscore_engine::PendingJClaim) {
    let claim = xln_rscore_engine::PendingJClaim {
        claimed_by_left: true,
        j_block_hash: [0x41; 32],
        events_hash: [0x42; 32],
    };
    (height, claim)
}

fn restart(directory: &Path, height: u64, claims: usize) -> (NativeRuntimeStore, RuntimeReplica) {
    let mut store = open(directory);
    let sources = crate::restore::load_native_restore_sources(&mut store).unwrap();
    assert_eq!(sources.checkpoint.height, height);
    assert!(sources.wal.is_empty(), "the last commit was a checkpoint");
    let recovered = store.recover().unwrap().checkpoint.unwrap();
    let leaves = recovered
        .path_nodes
        .keys()
        .filter(|key| key[0] == 0x19 && key[65..67] == [7, 1])
        .count();
    assert_eq!(leaves, claims);
    let replica = restore_checkpoint(sources.checkpoint, SOURCE_SEED, ENTITY_SEED);
    (store, replica)
}

#[test]
fn a_waiting_claim_crosses_checkpoints_and_cold_restarts() {
    // Two claims also need a branch.
    for claims in [vec![claim(40)], vec![claim(40), claim(41)]] {
        let directory = path();
        let count = claims.len();
        let peer = EntityId::parse(&hex(&[0xff; 32])).unwrap();
        let replica =
            processor_replica_with_account(ENTITY_SEED, SOURCE_SEED, peer, false, false, claims);
        let accounts_root = entity_state(&replica).accounts_root;
        let routes = || EntityRouteTable::new([]).unwrap();
        let (mut processor, mut ingress) = start(replica, open(&directory), routes());
        processor.process(idle_input(200)).unwrap();
        ingress.shutdown().unwrap();
        drop(processor);

        let (store, replica) = restart(&directory, 1, count);
        assert_eq!(entity_state(&replica).accounts_root, accounts_root);
        let (mut processor, mut ingress) = start(replica, store, routes());
        processor.process(idle_input(300)).unwrap();
        processor.process(idle_input(400)).unwrap();
        ingress.shutdown().unwrap();
        drop(processor);

        let (_, replica) = restart(&directory, 3, count);
        assert_eq!(entity_state(&replica).accounts_root, accounts_root);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
