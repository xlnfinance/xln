//! Anyone may write the reveal registry, for any ladder, and may raise one slot as often as there are ratios. TS:
//! `hash-ladder-reveal-audience`.
use super::super::abi::HASH_LADDER_REVEAL_REGISTERED_TOPIC;
use super::super::watcher::build_block_batch;
use super::dispute::{block_with, log};
use super::{config, hex_repeat};
use xln_rscore_engine::{HashLadderRevealRegisteredEvent, JurisdictionEvent};

const LADDER: [u8; 32] = [0x21; 32];
const OTHER: [u8; 32] = [0x22; 32];
const RAISED_AT: u64 = 7_261;

fn word(value: u64) -> [u8; 32] {
    let mut word = [0; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

/// What an Entity reads of one block with these raises: ladder, ratio.
fn read(raises: &[([u8; 32], u64)]) -> Vec<HashLadderRevealRegisteredEvent> {
    let hash = hex_repeat(0x99, 32);
    let logs = raises.iter().zip(0..).map(|((ladder, ratio), index)| {
        let topics = vec![
            HASH_LADDER_REVEAL_REGISTERED_TOPIC.to_string(),
            format!("0x{}", hex::encode(ladder)),
        ];
        let mut data = [word(RAISED_AT), word(*ratio), [0; 32]].concat();
        data.extend((1..=4).flat_map(|byte| [byte; 32]));
        log(&hash, index, topics, data)
    });
    let (block, receipts) = block_with(&hash, logs.collect());
    let batch = build_block_batch(&config(), &block, &receipts).expect("nobody stops the watcher");
    let events = batch.into_iter().flat_map(|batch| batch.events);
    events
        .map(|event| match event {
            JurisdictionEvent::HashLadderRevealRegistered(event) => event,
            other => panic!("only reveals were written: {other:?}"),
        })
        .collect()
}

#[test]
fn an_entity_reads_the_second_and_the_witness_of_a_raise() {
    let read = read(&[(OTHER, 1), (LADDER, 0x1000)]);
    let slots = read.iter().map(|event| event.ladder_hash);
    assert_eq!(slots.collect::<Vec<_>>(), [OTHER, LADDER]);
    let event = &read[1];
    assert_eq!(event.metadata.log_index, Some(1));
    assert_eq!(event.raised_at, RAISED_AT);
    assert_eq!((event.fill_ratio, event.full_secret), (0x1000, [0; 32]));
    assert_eq!(event.reveals, [[1; 32], [2; 32], [3; 32], [4; 32]]);
}

#[test]
fn a_slot_that_rises_many_times_in_one_block_is_read_once_with_its_last_reveal() {
    let read = read(&[(LADDER, 1), (LADDER, 2), (OTHER, 5), (LADDER, 0xffff)]);
    let last = read
        .iter()
        .map(|event| (event.metadata.log_index, event.fill_ratio));
    assert_eq!(last.collect::<Vec<_>>(), [(Some(2), 5), (Some(3), 0xffff)]);
}
