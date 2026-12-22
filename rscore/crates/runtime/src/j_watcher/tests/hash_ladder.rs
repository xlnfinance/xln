//! Anyone may write the reveal registry, for any ladder and any deadline a uint256 can hold, and may
//! raise one slot as often as there are ratios. TS: `hash-ladder-reveal-audience`.
use super::super::abi::HASH_LADDER_REVEAL_REGISTERED_TOPIC;
use super::super::types::MAX_SAFE_INTEGER;
use super::super::watcher::build_block_batch;
use super::dispute::{block_with, log};
use super::{config, hex_repeat};
use xln_rscore_engine::{HashLadderRevealRegisteredEvent, JurisdictionEvent};

const LADDER: [u8; 32] = [0x21; 32];
const DEADLINE: u64 = 7_261;

fn word(value: u64) -> [u8; 32] {
    let mut word = [0; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

/// What an Entity reads of one block with these raises: ladder, deadline, ratio.
fn read(raises: &[([u8; 32], [u8; 32], u64)]) -> Vec<HashLadderRevealRegisteredEvent> {
    let hash = hex_repeat(0x99, 32);
    let logs = raises
        .iter()
        .zip(0..)
        .map(|((ladder, deadline, ratio), index)| {
            let topics = [ladder, deadline].map(|word| format!("0x{}", hex::encode(word)));
            let topics =
                std::iter::once(HASH_LADDER_REVEAL_REGISTERED_TOPIC.to_string()).chain(topics);
            let mut data = word(*ratio).to_vec();
            data.extend([0; 32]);
            data.extend((1..=4).flat_map(|byte| [byte; 32]));
            log(&hash, index, topics.collect(), data)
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
fn an_entity_reads_every_slot_that_a_pull_can_have_whatever_it_knows() {
    // A cut to u64 would turn this deadline into a valid one.
    let mut wraps = word(DEADLINE);
    wraps[23] = 1;
    let read = read(&[
        (LADDER, [0xff; 32], 1),
        (LADDER, wraps, 1),
        (LADDER, word(MAX_SAFE_INTEGER + 1), 1),
        (LADDER, word(MAX_SAFE_INTEGER), 1),
        ([0x22; 32], word(DEADLINE), 1),
        (LADDER, word(DEADLINE), 0x1000),
    ]);
    let slots = read.iter().map(|event| (event.ladder_hash, event.deadline));
    assert_eq!(
        slots.collect::<Vec<_>>(),
        [
            (LADDER, MAX_SAFE_INTEGER),
            ([0x22; 32], DEADLINE),
            (LADDER, DEADLINE)
        ]
    );
    let event = &read[2];
    assert_eq!(event.metadata.log_index, Some(5));
    assert_eq!((event.fill_ratio, event.full_secret), (0x1000, [0; 32]));
    assert_eq!(event.reveals, [[1; 32], [2; 32], [3; 32], [4; 32]]);
}

#[test]
fn a_slot_that_rises_many_times_in_one_block_is_read_once_with_its_last_reveal() {
    let [slot, other] = [word(DEADLINE), word(DEADLINE + 1)];
    let read = read(&[
        (LADDER, slot, 1),
        (LADDER, other, 0x0fff),
        (LADDER, slot, 2),
        ([0x22; 32], slot, 5),
        (LADDER, slot, 0xffff),
    ]);
    let last = read
        .iter()
        .map(|event| (event.metadata.log_index, event.fill_ratio));
    assert_eq!(
        last.collect::<Vec<_>>(),
        [(Some(1), 0x0fff), (Some(3), 5), (Some(4), 0xffff)]
    );
}
