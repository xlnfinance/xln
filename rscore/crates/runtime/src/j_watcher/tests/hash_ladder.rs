//! Anyone may write the reveal registry, for any ladder and any deadline a uint256 can hold.
use super::super::abi::HASH_LADDER_REVEAL_REGISTERED_TOPIC;
use super::super::watcher::build_block_batch;
use super::dispute::{block_with, log};
use super::{config, hex_repeat};
use xln_rscore_engine::JurisdictionEvent;

const LADDER: [u8; 32] = [0x21; 32];
const DEADLINE: u64 = 7_261;

fn word(value: u64) -> [u8; 32] {
    let mut word = [0; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

#[test]
fn only_the_slot_of_a_stored_route_is_read_and_no_stranger_stops_the_watcher() {
    let mut config = config();
    let hash = hex_repeat(0x99, 32);
    // A cut to u64 would turn this deadline into the stored one.
    let mut wraps_to_the_stored_deadline = word(DEADLINE);
    wraps_to_the_stored_deadline[23] = 1;
    let slots = [
        (LADDER, [0xff; 32]),
        (LADDER, wraps_to_the_stored_deadline),
        (LADDER, word(0)),
        (LADDER, word(DEADLINE - 1)),
        (LADDER, word(DEADLINE + 1)),
        ([0x22; 32], word(DEADLINE)),
        (LADDER, word(DEADLINE)),
    ];
    let logs = slots
        .iter()
        .zip(0..)
        .map(|((ladder, deadline), index)| {
            let topics = [ladder, deadline].map(|word| format!("0x{}", hex::encode(word)));
            let topics = std::iter::once(HASH_LADDER_REVEAL_REGISTERED_TOPIC.to_string())
                .chain(topics)
                .collect();
            let mut data = word(0x1000).to_vec();
            data.extend([0; 32]);
            data.extend((1..=4).flat_map(|byte| [byte; 32]));
            log(&hash, index, topics, data)
        })
        .collect();
    let (block, receipts) = block_with(&hash, logs);
    let read = |config: &super::JWatcherConfig| {
        build_block_batch(config, &block, &receipts).expect("no stranger stops the watcher")
    };
    assert!(read(&config).is_none());
    config.registry_slots = [(LADDER, DEADLINE)].into();
    let batch = read(&config).expect("the stored slot");
    let [JurisdictionEvent::HashLadderRevealRegistered(event)] = &batch.events[..] else {
        panic!("one event: {:?}", batch.events);
    };
    assert_eq!(event.metadata.log_index, Some(6));
    assert_eq!((event.ladder_hash, event.deadline), (LADDER, DEADLINE));
    assert_eq!((event.fill_ratio, event.full_secret), (0x1000, [0; 32]));
    assert_eq!(event.reveals, [[1; 32], [2; 32], [3; 32], [4; 32]]);
}
