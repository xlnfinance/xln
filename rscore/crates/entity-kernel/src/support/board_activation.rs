//! The board of an Entity changes only by its own `BoardActivated` events.
//! Parity target: `core/entity/consensus/authority/board-activation.ts`.

use std::collections::BTreeMap;

use xln_rscore_engine::{BoardActivatedEvent, JurisdictionEvent};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::command::{board_hash, encode_board};
use crate::{
    ConsensusMode, EntityConsensusConfig, EntityFrameAuthority, EntityKernelError,
    EntityLeaderState, FinalizedJEventBatch, current_entity_command_board_hash,
};

/// `LIMITS.MAX_VALIDATORS` of the TypeScript engine.
const MAX_VALIDATORS: usize = 100;

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::BoardActivationInvalid {
        detail: detail.into(),
    }
}

fn own_activations<'a>(
    entity_id: &'a [u8; 32],
    batches: &'a [FinalizedJEventBatch],
) -> impl DoubleEndedIterator<Item = (u64, &'a BoardActivatedEvent)> {
    batches.iter().flat_map(move |batch| {
        batch.events.iter().filter_map(move |event| match event {
            JurisdictionEvent::BoardActivated(event) if event.entity_id.as_bytes() == entity_id => {
                Some((batch.j_height, event))
            }
            _ => None,
        })
    })
}

/// The authority that EntityRegistry bytes name, or `None` when this engine
/// cannot represent it exactly: members are addresses, not Entities, and a
/// board has no delays. Encoding the result must give the same bytes again.
fn decode_board(
    encoded: &[u8],
    current: &EntityFrameAuthority,
    changed_at_height: u64,
) -> Option<EntityFrameAuthority> {
    let (words, []) = encoded.as_chunks::<32>() else {
        return None;
    };
    let count = words.len().checked_sub(9)? / 2;
    if count > MAX_VALIDATORS {
        return None;
    }
    let members = words.get(8..8 + count)?;
    let powers = words.get(9 + count..9 + 2 * count)?;
    let validators = members
        .iter()
        // An id below 2^64 is a numbered Entity, not an address.
        .map(|id| {
            (id[..12] == [0; 12] && id[12..24] != [0; 12]).then(|| encode_hex_prefixed(&id[12..]))
        })
        .collect::<Option<Vec<_>>>()?;
    let uint16 = |word: &[u8; 32]| u16::from_be_bytes([word[30], word[31]]);
    let authority = EntityFrameAuthority {
        leader_state: EntityLeaderState {
            active_validator_id: validators.first()?.clone(),
            view: 0,
            changed_at_height,
        },
        config: EntityConsensusConfig {
            mode: current.config.mode,
            threshold: uint16(&words[1]),
            shares: validators
                .iter()
                .cloned()
                .zip(powers.iter().map(uint16))
                .collect::<BTreeMap<_, _>>(),
            validators,
            jurisdiction: current.config.jurisdiction.clone(),
        },
    };
    (encode_board(&authority).ok()? == encoded).then_some(authority)
}

/// EntityRegistry bytes of a proposed board. Only a board that this engine can
/// serve after its activation may be proposed from here.
pub(crate) fn encode_proposed_board(
    threshold: u16,
    validators: Vec<String>,
    shares: BTreeMap<String, u16>,
) -> Option<Vec<u8>> {
    let proposed = EntityFrameAuthority {
        leader_state: EntityLeaderState {
            active_validator_id: validators.first()?.clone(),
            view: 0,
            changed_at_height: 0,
        },
        config: EntityConsensusConfig {
            mode: ConsensusMode::ProposerBased,
            threshold,
            validators,
            shares,
            jurisdiction: None,
        },
    };
    let encoded = encode_board(&proposed).ok()?;
    (decode_board(&encoded, &proposed, 0)? == proposed).then_some(encoded)
}

/// The J height at which this range last replaces the current board, or `None`
/// when it leaves that board in charge.
pub fn board_activation_height(
    current: &EntityFrameAuthority,
    entity_id: &[u8; 32],
    batches: &[FinalizedJEventBatch],
) -> Result<Option<u64>, EntityKernelError> {
    let Some((height, target)) = own_activations(entity_id, batches).next_back() else {
        return Ok(None);
    };
    let current = current_entity_command_board_hash(current, "")
        .map_err(|error| invalid(error.to_string()))?;
    Ok((encode_hex_prefixed(&target.new_board_hash) != current).then_some(height))
}

/// The board that certifies the next frame when it finalizes this J range: the
/// last one the range activates, or the current one. The contract accepts boards
/// that this engine cannot represent; that stops the Entity, never the Runtime.
pub fn resolve_activated_authority(
    current: &EntityFrameAuthority,
    entity_id: &[u8; 32],
    next_height: u64,
    batches: &[FinalizedJEventBatch],
) -> Result<EntityFrameAuthority, EntityKernelError> {
    if board_activation_height(current, entity_id, batches)?.is_none() {
        return Ok(current.clone());
    }
    let mut expected = current_entity_command_board_hash(current, "")
        .map_err(|error| invalid(error.to_string()))?;
    let mut encoded: &[u8] = &[];
    for (_, event) in own_activations(entity_id, batches) {
        if encode_hex_prefixed(&event.previous_board_hash) != expected {
            return Err(invalid("BOARD_ACTIVATION_CHAIN_INVALID"));
        }
        expected = encode_hex_prefixed(&event.new_board_hash);
        encoded = &event.encoded_board;
    }
    if encode_hex_prefixed(&board_hash(encoded)) != expected {
        return Err(invalid("BOARD_ACTIVATION_HASH_MISMATCH"));
    }
    decode_board(encoded, current, next_height)
        .ok_or_else(|| invalid("BOARD_ACTIVATION_UNREPRESENTABLE"))
}
