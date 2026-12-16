use num_bigint::{BigInt, Sign};
use sha2::{Digest as _, Sha256};
use sha3::Keccak256;
use xln_rscore_engine::JurisdictionEvent;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
use xln_rscore_protocol::{
    CanonicalNumber, CanonicalValue, PersistentRadixMap, encode_canonical_consensus_bytes,
};

use crate::EntityKernelError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CertifiedBoardSource {
    FoundationBootstrapped,
    EntityRegistered,
    BoardActivated,
}

impl CertifiedBoardSource {
    fn text(self) -> &'static str {
        match self {
            Self::FoundationBootstrapped => "FoundationBootstrapped",
            Self::EntityRegistered => "EntityRegistered",
            Self::BoardActivated => "BoardActivated",
        }
    }

    fn code(self) -> u64 {
        match self {
            Self::FoundationBootstrapped => 1,
            Self::EntityRegistered => 2,
            Self::BoardActivated => 3,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CertifiedBoardRecord {
    pub stack_key: [u8; 32],
    pub entity_id: [u8; 32],
    pub board_hash: [u8; 32],
    pub board_epoch: u64,
    pub previous_board_hash: [u8; 32],
    pub previous_board_valid_until: u64,
    pub previous_board_hash_2: [u8; 32],
    pub previous_board_valid_until_2: u64,
    pub source: CertifiedBoardSource,
}

impl CertifiedBoardRecord {
    /// What Hanko verification needs of this record.
    pub fn authority(&self) -> xln_rscore_engine::CertifiedBoardAuthority {
        xln_rscore_engine::CertifiedBoardAuthority {
            entity_id: self.entity_id,
            registered_board_hash: self.board_hash,
            previous_board_hash: self.previous_board_hash,
            previous_board_valid_until: self.previous_board_valid_until,
            previous_board_hash_2: self.previous_board_hash_2,
            previous_board_valid_until_2: self.previous_board_valid_until_2,
            board_epoch: self.board_epoch,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CertifiedBoardStoragePath {
    Branch { bit: u16, prefix: [u8; 32] },
    Leaf([u8; 32]),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertifiedBoardStorageNode {
    pub path: CertifiedBoardStoragePath,
    pub hash: [u8; 32],
    pub node: CanonicalValue,
}

#[derive(Clone)]
pub struct CertifiedBoardState {
    pub stack_key: [u8; 32],
    pub board_registry_root: [u8; 32],
    pub finalized_j_height: u64,
    pub finalized_j_block_hash: [u8; 32],
    pub event_history_root: [u8; 32],
    records: PersistentRadixMap<CertifiedBoardRecord>,
}

impl std::fmt::Debug for CertifiedBoardState {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CertifiedBoardState")
            .field("stack_key", &self.stack_key)
            .field("board_registry_root", &self.board_registry_root)
            .field("finalized_j_height", &self.finalized_j_height)
            .field("records", &self.records.len())
            .finish()
    }
}

impl PartialEq for CertifiedBoardState {
    fn eq(&self, other: &Self) -> bool {
        self.stack_key == other.stack_key
            && self.board_registry_root == other.board_registry_root
            && self.finalized_j_height == other.finalized_j_height
            && self.finalized_j_block_hash == other.finalized_j_block_hash
            && self.event_history_root == other.event_history_root
            && self.records.iter().eq(other.records.iter())
    }
}

impl Eq for CertifiedBoardState {}

fn invalid(detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::CommitmentEncoding {
        detail: format!("CERTIFIED_BOARD:{}", detail.into()),
    }
}

fn canonical_address(value: &CanonicalValue, field: &str) -> Result<[u8; 20], EntityKernelError> {
    let CanonicalValue::String(value) = value else {
        return Err(invalid(format!("STACK_{field}_ADDRESS")));
    };
    let body = value
        .strip_prefix("0x")
        .filter(|body| body.len() == 40)
        .ok_or_else(|| invalid(format!("STACK_{field}_ADDRESS")))?;
    let mut bytes = [0_u8; 20];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&body[index * 2..index * 2 + 2], 16)
            .map_err(|_| invalid(format!("STACK_{field}_ADDRESS")))?;
    }
    Ok(bytes)
}

fn jurisdiction_field<'a>(
    value: &'a CanonicalValue,
    field: &str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    let CanonicalValue::Object(fields) = value else {
        return Err(invalid("STACK_JURISDICTION_OBJECT"));
    };
    fields
        .iter()
        .find_map(|(name, value)| (name == field).then_some(value))
        .ok_or_else(|| invalid(format!("STACK_{field}_MISSING")))
}

/// Exact TS `getCertifiedBoardStackKey` ABI word encoding.
pub fn certified_board_stack_key(
    jurisdiction: &CanonicalValue,
) -> Result<[u8; 32], EntityKernelError> {
    let chain_id = match jurisdiction_field(jurisdiction, "chainId")? {
        CanonicalValue::Number(value) => value.as_str().parse::<u64>().ok(),
        _ => None,
    }
    .filter(|value| *value > 0 && *value <= 9_007_199_254_740_991)
    .ok_or_else(|| invalid("STACK_CHAIN_ID"))?;
    let depository = canonical_address(
        jurisdiction_field(jurisdiction, "depositoryAddress")?,
        "DEPOSITORY",
    )?;
    let provider = canonical_address(
        jurisdiction_field(jurisdiction, "entityRegistryAddress")?,
        "ENTITY_REGISTRY",
    )?;
    let mut encoded = [0_u8; 128];
    encoded[..32].copy_from_slice(&domain(b"xln.certified-board.stack.v1"));
    encoded[56..64].copy_from_slice(&chain_id.to_be_bytes());
    encoded[76..96].copy_from_slice(&depository);
    encoded[108..128].copy_from_slice(&provider);
    Ok(Keccak256::digest(encoded).into())
}

fn number(value: u64) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| invalid(error.to_string()))
}

fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

pub fn canonical_certified_board_record(
    record: &CertifiedBoardRecord,
) -> Result<CanonicalValue, EntityKernelError> {
    Ok(object(vec![
        ("stackKey", CanonicalValue::String(hex(&record.stack_key))),
        ("entityId", CanonicalValue::String(hex(&record.entity_id))),
        ("boardHash", CanonicalValue::String(hex(&record.board_hash))),
        ("boardEpoch", number(record.board_epoch)?),
        (
            "previousBoardHash",
            CanonicalValue::String(hex(&record.previous_board_hash)),
        ),
        (
            "previousBoardValidUntil",
            number(record.previous_board_valid_until)?,
        ),
        (
            "previousBoardHash2",
            CanonicalValue::String(hex(&record.previous_board_hash_2)),
        ),
        (
            "previousBoardValidUntil2",
            number(record.previous_board_valid_until_2)?,
        ),
        (
            "source",
            CanonicalValue::String(record.source.text().to_string()),
        ),
    ]))
}

pub fn canonical_certified_board_state(
    state: &CertifiedBoardState,
) -> Result<CanonicalValue, EntityKernelError> {
    Ok(object(vec![
        ("stackKey", CanonicalValue::String(hex(&state.stack_key))),
        (
            "boardRegistryRoot",
            CanonicalValue::String(hex(&state.board_registry_root)),
        ),
        ("finalizedJHeight", number(state.finalized_j_height)?),
        (
            "finalizedJBlockHash",
            CanonicalValue::String(hex(&state.finalized_j_block_hash)),
        ),
        (
            "eventHistoryRoot",
            CanonicalValue::String(hex(&state.event_history_root)),
        ),
    ]))
}

fn fields<'a>(
    value: &'a CanonicalValue,
    expected: &[&str],
) -> Result<&'a [(String, CanonicalValue)], EntityKernelError> {
    let CanonicalValue::Object(fields) = value else {
        return Err(invalid("STATE_OBJECT"));
    };
    if fields.len() != expected.len()
        || expected
            .iter()
            .any(|name| !fields.iter().any(|(field, _)| field == name))
    {
        return Err(invalid("STATE_FIELDS"));
    }
    Ok(fields)
}

fn field<'a>(
    fields: &'a [(String, CanonicalValue)],
    name: &str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    fields
        .iter()
        .find_map(|(field, value)| (field == name).then_some(value))
        .ok_or_else(|| invalid(format!("{name}:MISSING")))
}

fn word(value: &CanonicalValue, name: &str) -> Result<[u8; 32], EntityKernelError> {
    let CanonicalValue::String(value) = value else {
        return Err(invalid(format!("{name}:STRING")));
    };
    let payload = value
        .strip_prefix("0x")
        .filter(|payload| payload.len() == 64)
        .ok_or_else(|| invalid(format!("{name}:HEX32")))?;
    let mut output = [0_u8; 32];
    for (index, byte) in output.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&payload[index * 2..index * 2 + 2], 16)
            .map_err(|_| invalid(format!("{name}:HEX32")))?;
    }
    if hex(&output) != *value {
        return Err(invalid(format!("{name}:CANONICAL")));
    }
    Ok(output)
}

fn safe_u64(value: &CanonicalValue, name: &str) -> Result<u64, EntityKernelError> {
    let CanonicalValue::Number(value) = value else {
        return Err(invalid(format!("{name}:NUMBER")));
    };
    value
        .as_str()
        .parse()
        .map_err(|_| invalid(format!("{name}:SAFE_U64")))
}

pub fn decode_canonical_certified_board_state(
    value: &CanonicalValue,
) -> Result<CertifiedBoardState, EntityKernelError> {
    let fields = fields(
        value,
        &[
            "stackKey",
            "boardRegistryRoot",
            "finalizedJHeight",
            "finalizedJBlockHash",
            "eventHistoryRoot",
        ],
    )?;
    Ok(CertifiedBoardState {
        stack_key: word(field(fields, "stackKey")?, "stackKey")?,
        board_registry_root: word(field(fields, "boardRegistryRoot")?, "boardRegistryRoot")?,
        finalized_j_height: safe_u64(field(fields, "finalizedJHeight")?, "finalizedJHeight")?,
        finalized_j_block_hash: word(field(fields, "finalizedJBlockHash")?, "finalizedJBlockHash")?,
        event_history_root: word(field(fields, "eventHistoryRoot")?, "eventHistoryRoot")?,
        records: PersistentRadixMap::empty(),
    })
}

fn digest(value: &CanonicalValue) -> Result<[u8; 32], EntityKernelError> {
    Ok(Sha256::digest(
        encode_canonical_consensus_bytes(value).map_err(|error| invalid(error.to_string()))?,
    )
    .into())
}

fn domain(value: &[u8]) -> [u8; 32] {
    Keccak256::digest(value).into()
}

fn uint_slot(value: u64) -> [u8; 32] {
    let mut slot = [0_u8; 32];
    slot[24..].copy_from_slice(&value.to_be_bytes());
    slot
}

fn hash_slots(slots: &[[u8; 32]]) -> [u8; 32] {
    let mut hash = Keccak256::new();
    for slot in slots {
        hash.update(slot);
    }
    hash.finalize().into()
}

impl CertifiedBoardRecord {
    /// The v3 ABI words committed by TypeScript hashCertifiedBoardRecord.
    pub fn commitment_hash(&self) -> [u8; 32] {
        hash_slots(&[
            domain(b"xln.certified-board.record.v3"),
            self.stack_key,
            self.entity_id,
            self.board_hash,
            uint_slot(self.board_epoch),
            self.previous_board_hash,
            uint_slot(self.previous_board_valid_until),
            self.previous_board_hash_2,
            uint_slot(self.previous_board_valid_until_2),
            uint_slot(self.source.code()),
        ])
    }
}

fn entity_key(stack_key: [u8; 32], entity_id: [u8; 32]) -> [u8; 32] {
    hash_slots(&[domain(b"xln.certified-board.key.v1"), stack_key, entity_id])
}

fn key_bit(key: &[u8; 32], bit: usize) -> bool {
    key[bit / 8] & (1 << (7 - bit % 8)) != 0
}

fn masked_prefix(mut key: [u8; 32], bit: u16) -> [u8; 32] {
    let bit = usize::from(bit);
    let whole = bit / 8;
    let remainder = bit % 8;
    if remainder == 0 {
        key[whole..].fill(0);
    } else {
        key[whole] &= u8::MAX << (8 - remainder);
        key[whole + 1..].fill(0);
    }
    key
}

fn project_subtree(
    rows: &[([u8; 32], &CertifiedBoardRecord)],
    nodes: &mut Vec<CertifiedBoardStorageNode>,
) -> Result<[u8; 32], EntityKernelError> {
    if rows.len() == 1 {
        let hash = hash_slots(&[
            domain(b"xln.certified-board.leaf.v1"),
            uint_slot(1),
            rows[0].0,
            rows[0].1.commitment_hash(),
        ]);
        nodes.push(CertifiedBoardStorageNode {
            path: CertifiedBoardStoragePath::Leaf(rows[0].0),
            hash,
            node: object(vec![
                ("version", number(1)?),
                ("type", CanonicalValue::String("leaf".into())),
                ("key", CanonicalValue::String(hex(&rows[0].0))),
                ("record", canonical_certified_board_record(rows[0].1)?),
            ]),
        });
        return Ok(hash);
    }
    let first = rows[0].0;
    let last = rows[rows.len() - 1].0;
    let bit = (0..256)
        .find(|bit| key_bit(&first, *bit) != key_bit(&last, *bit))
        .expect("distinct sorted board keys differ");
    let split = rows
        .iter()
        .position(|(key, _)| key_bit(key, bit))
        .expect("differing bit has right subtree");
    let bit = u16::try_from(bit).map_err(|_| invalid("BRANCH_BIT"))?;
    let left = project_subtree(&rows[..split], nodes)?;
    let right = project_subtree(&rows[split..], nodes)?;
    let hash = hash_slots(&[
        domain(b"xln.certified-board.branch.v1"),
        uint_slot(1),
        uint_slot(u64::from(bit)),
        left,
        right,
    ]);
    nodes.push(CertifiedBoardStorageNode {
        path: CertifiedBoardStoragePath::Branch {
            bit,
            prefix: masked_prefix(rows[0].0, bit),
        },
        hash,
        node: object(vec![
            ("version", number(1)?),
            ("type", CanonicalValue::String("branch".into())),
            ("bit", number(u64::from(bit))?),
            ("left", CanonicalValue::String(hex(&left))),
            ("right", CanonicalValue::String(hex(&right))),
        ]),
    });
    Ok(hash)
}

pub fn project_certified_board_storage_nodes(
    state: &CertifiedBoardState,
) -> Result<Vec<CertifiedBoardStorageNode>, EntityKernelError> {
    let mut rows = state
        .records
        .iter()
        .map(|(_, record)| (entity_key(state.stack_key, record.entity_id), record))
        .collect::<Vec<_>>();
    rows.sort_unstable_by_key(|(key, _)| *key);
    if rows.is_empty() {
        if state.board_registry_root != domain(b"xln.certified-board.empty.v1") {
            return Err(invalid("EMPTY_ROOT_MISMATCH"));
        }
        return Ok(Vec::new());
    }
    let mut nodes = Vec::with_capacity(rows.len().saturating_mul(2).saturating_sub(1));
    let root = project_subtree(&rows, &mut nodes)?;
    if root != state.board_registry_root {
        return Err(invalid("PROJECTED_ROOT_MISMATCH"));
    }
    Ok(nodes)
}

impl CertifiedBoardState {
    pub fn empty(stack_key: [u8; 32]) -> Self {
        Self {
            stack_key,
            board_registry_root: domain(b"xln.certified-board.empty.v1"),
            finalized_j_height: 0,
            finalized_j_block_hash: [0; 32],
            event_history_root: [0; 32],
            records: PersistentRadixMap::empty(),
        }
    }

    pub fn resolve(&self, entity_id: &[u8; 32]) -> Option<&CertifiedBoardRecord> {
        self.records.get(entity_id)
    }

    pub fn records(&self) -> impl Iterator<Item = (&[u8], &CertifiedBoardRecord)> {
        self.records.iter()
    }

    pub fn put(&mut self, record: CertifiedBoardRecord) -> Result<(), EntityKernelError> {
        if record.stack_key != self.stack_key {
            return Err(invalid("STACK_MISMATCH"));
        }
        let value = canonical_certified_board_record(&record)?;
        self.records = self
            .records
            .updated(record.entity_id.to_vec(), record, digest(&value)?)
            .map_err(|error| invalid(error.to_string()))?;
        let mut rows = self
            .records
            .iter()
            .map(|(_, record)| (entity_key(self.stack_key, record.entity_id), record))
            .collect::<Vec<_>>();
        rows.sort_unstable_by_key(|(key, _)| *key);
        let mut nodes = Vec::new();
        self.board_registry_root = project_subtree(&rows, &mut nodes)?;
        Ok(())
    }

    pub fn restore_records(
        &mut self,
        records: impl IntoIterator<Item = CertifiedBoardRecord>,
    ) -> Result<(), EntityKernelError> {
        let expected_root = self.board_registry_root;
        self.records = PersistentRadixMap::empty();
        self.board_registry_root = domain(b"xln.certified-board.empty.v1");
        for record in records {
            if self.resolve(&record.entity_id).is_some() {
                return Err(invalid("RESTORE_ENTITY_DUPLICATE"));
            }
            self.put(record)?;
        }
        if self.board_registry_root != expected_root {
            return Err(invalid("RESTORE_ROOT_MISMATCH"));
        }
        Ok(())
    }

    pub fn advance_finality(
        &mut self,
        finalized_j_height: u64,
        finalized_j_block_hash: [u8; 32],
        event_history_root: [u8; 32],
    ) -> Result<(), EntityKernelError> {
        if finalized_j_height < self.finalized_j_height {
            return Err(invalid(format!(
                "FINALITY_REWIND:{}:{finalized_j_height}",
                self.finalized_j_height
            )));
        }
        self.finalized_j_height = finalized_j_height;
        self.finalized_j_block_hash = finalized_j_block_hash;
        self.event_history_root = event_history_root;
        Ok(())
    }

    pub fn apply_j_event(&mut self, event: &JurisdictionEvent) -> Result<(), EntityKernelError> {
        // Event position is committed by eventsHash -> eventHistoryRoot, not
        // by the leaf: the leaf holds only what EntityRegistry storage proves.
        let metadata = event.metadata();
        metadata
            .block_number
            .filter(|height| *height > 0)
            .ok_or_else(|| invalid("J_HEIGHT"))?;
        metadata.block_hash.ok_or_else(|| invalid("BLOCK_HASH"))?;
        metadata
            .transaction_hash
            .ok_or_else(|| invalid("TRANSACTION_HASH"))?;
        u32::try_from(metadata.log_index.ok_or_else(|| invalid("LOG_INDEX"))?)
            .map_err(|_| invalid("LOG_INDEX"))?;
        let foundation_id = {
            let mut id = [0_u8; 32];
            id[31] = 1;
            id
        };
        let record = match event {
            JurisdictionEvent::FoundationBootstrapped(event) => CertifiedBoardRecord {
                stack_key: self.stack_key,
                entity_id: foundation_id,
                board_hash: event.board_hash,
                board_epoch: 0,
                previous_board_hash: [0; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: CertifiedBoardSource::FoundationBootstrapped,
            },
            JurisdictionEvent::EntityRegistered(event) => {
                if self.resolve(&foundation_id).is_none() {
                    return Err(invalid("STACK_NOT_BOOTSTRAPPED"));
                }
                let entity_id = *event.entity_id.as_bytes();
                let entity_number = BigInt::from_bytes_be(Sign::Plus, &entity_id);
                if event.entity_number != entity_number || event.entity_number <= BigInt::from(0) {
                    return Err(invalid("ENTITY_NUMBER_MISMATCH"));
                }
                CertifiedBoardRecord {
                    stack_key: self.stack_key,
                    entity_id,
                    board_hash: event.board_hash,
                    board_epoch: 0,
                    previous_board_hash: [0; 32],
                    previous_board_valid_until: 0,
                    previous_board_hash_2: [0; 32],
                    previous_board_valid_until_2: 0,
                    source: CertifiedBoardSource::EntityRegistered,
                }
            }
            JurisdictionEvent::BoardActivated(event) => {
                let entity_id = *event.entity_id.as_bytes();
                let prior = self
                    .resolve(&entity_id)
                    .copied()
                    .ok_or_else(|| invalid("ACTIVATION_BEFORE_REGISTRATION"))?;
                // EntityRegistry increments boardEpochs[entityId] once per
                // activation and emits the result, so the epoch alone orders
                // activations.
                let board_epoch = event.board_epoch.to_u64_digits();
                if board_epoch.0 != Sign::Plus
                    || board_epoch.1.len() != 1
                    || board_epoch.1[0] > 9_007_199_254_740_991
                {
                    return Err(invalid("EPOCH_INVALID"));
                }
                let board_epoch = board_epoch.1[0];
                let order = board_epoch.cmp(&prior.board_epoch);
                if order.is_lt() {
                    return Err(invalid("ACTIVATION_STALE"));
                }
                if order.is_gt() && prior.board_epoch.checked_add(1) != Some(board_epoch) {
                    return Err(invalid("ACTIVATION_EPOCH_GAP"));
                }
                let previous_board_valid_until = event.previous_board_valid_until.to_u64_digits();
                if previous_board_valid_until.0 == Sign::Minus
                    || previous_board_valid_until.1.len() != 1
                    || previous_board_valid_until.1[0] == 0
                    || previous_board_valid_until.1[0] > 9_007_199_254_740_991
                {
                    return Err(invalid("PREVIOUS_EXPIRY_INVALID"));
                }
                let record = CertifiedBoardRecord {
                    stack_key: self.stack_key,
                    entity_id,
                    board_hash: event.new_board_hash,
                    board_epoch,
                    previous_board_hash: event.previous_board_hash,
                    previous_board_valid_until: previous_board_valid_until.1[0],
                    // A duplicate activation must not advance the retirement window twice.
                    previous_board_hash_2: if order.is_eq() {
                        prior.previous_board_hash_2
                    } else {
                        prior.previous_board_hash
                    },
                    previous_board_valid_until_2: if order.is_eq() {
                        prior.previous_board_valid_until_2
                    } else {
                        prior.previous_board_valid_until
                    },
                    source: CertifiedBoardSource::BoardActivated,
                };
                if order.is_eq() {
                    if record != prior {
                        return Err(invalid("ACTIVE_CONFLICT"));
                    }
                    return Ok(());
                }
                if record.previous_board_hash != prior.board_hash {
                    return Err(invalid("PREVIOUS_HASH_MISMATCH"));
                }
                record
            }
            _ => return Ok(()),
        };
        if let Some(existing) = self.resolve(&record.entity_id) {
            if existing == &record {
                return Ok(());
            }
            if record.source != CertifiedBoardSource::BoardActivated {
                return Err(invalid("REGISTRATION_CONFLICT"));
            }
        }
        self.put(record)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xln_rscore_engine::{
        BoardActivatedEvent, EntityId, EntityRegisteredEvent, FoundationBootstrappedEvent,
        JEventMetadata,
    };

    fn bytes(value: &str) -> [u8; 32] {
        word(&CanonicalValue::String(value.to_string()), "test").expect("word")
    }

    #[test]
    fn registry_record_and_root_match_typescript_golden() {
        let stack = bytes("0xc1d4b2fb7c36fa7083234ab620075fdec39eea7961d90c9facb36e78e5acb017");
        let mut state = CertifiedBoardState::empty(stack);
        assert_eq!(
            state.board_registry_root,
            bytes("0x8e5d9c40132e5ace5d28b5be7e67e734eb0169df12afe81e07f435723290baac")
        );
        let record = CertifiedBoardRecord {
            stack_key: stack,
            entity_id: [0x11; 32],
            board_hash: [0x44; 32],
            board_epoch: 0,
            previous_board_hash: [0; 32],
            previous_board_valid_until: 0,
            previous_board_hash_2: [0; 32],
            previous_board_valid_until_2: 0,
            source: CertifiedBoardSource::EntityRegistered,
        };
        assert_eq!(
            record.commitment_hash(),
            bytes("0x34784f122723411f2c290f42789e3365b1ce6accc4d51ce5bf454ba6ea0828f2")
        );
        state.put(record).expect("insert");
        assert_eq!(
            state.board_registry_root,
            bytes("0xc0dcfb66a01f92e9d33794a9f9bbbbc6441026b664a9ca15b62f887fcf66ce57")
        );
        let nodes = project_certified_board_storage_nodes(&state).expect("project one leaf");
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].hash, state.board_registry_root);
        assert!(matches!(nodes[0].path, CertifiedBoardStoragePath::Leaf(_)));

        let expected_root = state.board_registry_root;
        let records = state
            .records()
            .map(|(_, record)| *record)
            .collect::<Vec<_>>();
        let mut restored = CertifiedBoardState {
            stack_key: state.stack_key,
            board_registry_root: expected_root,
            finalized_j_height: state.finalized_j_height,
            finalized_j_block_hash: state.finalized_j_block_hash,
            event_history_root: state.event_history_root,
            records: PersistentRadixMap::empty(),
        };
        restored
            .restore_records(records)
            .expect("restore exact records");
        assert_eq!(restored, state);

        let mut multi = CertifiedBoardState::empty(stack);
        for byte in [0x33_u8, 0x11, 0x22] {
            multi
                .put(CertifiedBoardRecord {
                    stack_key: stack,
                    entity_id: [byte; 32],
                    board_hash: [0x44; 32],
                    board_epoch: 0,
                    previous_board_hash: [0; 32],
                    previous_board_valid_until: 0,
                    previous_board_hash_2: [0; 32],
                    previous_board_valid_until_2: 0,
                    source: CertifiedBoardSource::EntityRegistered,
                })
                .expect("insert");
        }
        assert_eq!(
            multi.board_registry_root,
            bytes("0xef1b0398337eae19f8bdd96e67c1e63c4021d711174f9d8837f7c734ad5eba08")
        );
        let nodes = project_certified_board_storage_nodes(&multi).expect("project tree");
        assert_eq!(nodes.len(), 5);
        assert_eq!(
            nodes.last().expect("root node").hash,
            multi.board_registry_root
        );
    }

    #[test]
    fn stack_and_registration_event_sequence_match_typescript_golden() {
        let jurisdiction = CanonicalValue::Object(vec![
            (
                "chainId".into(),
                CanonicalValue::Number(CanonicalNumber::from_u32(31_337)),
            ),
            (
                "depositoryAddress".into(),
                CanonicalValue::String(format!("0x{}", "88".repeat(20))),
            ),
            (
                "entityRegistryAddress".into(),
                CanonicalValue::String(format!("0x{}", "99".repeat(20))),
            ),
        ]);
        let stack = certified_board_stack_key(&jurisdiction).expect("stack");
        assert_eq!(
            stack,
            bytes("0xb4f6c4ac068d635fd2a654a727e971a2fe1e16c3c7a6a20c434dd50b587040b9")
        );
        let metadata = |height, block, transaction| JEventMetadata {
            block_number: Some(height),
            block_hash: Some([block; 32]),
            transaction_hash: Some([transaction; 32]),
            log_index: Some(0),
            event_index: None,
        };
        let mut state = CertifiedBoardState::empty(stack);
        state
            .apply_j_event(&JurisdictionEvent::FoundationBootstrapped(
                FoundationBootstrappedEvent {
                    metadata: metadata(1, 0xaa, 0xbb),
                    recipient: [0xcc; 20],
                    board_hash: [0x11; 32],
                    control_token_id: BigInt::from(1),
                    dividend_token_id: BigInt::from(2),
                },
            ))
            .expect("foundation");
        let entity_id = EntityId::parse(&format!("0x{}", "22".repeat(32))).expect("entity");
        state
            .apply_j_event(&JurisdictionEvent::EntityRegistered(
                EntityRegisteredEvent {
                    metadata: metadata(2, 0xab, 0xbc),
                    entity_number: BigInt::from_bytes_be(Sign::Plus, entity_id.as_bytes()),
                    entity_id,
                    board_hash: [0x33; 32],
                },
            ))
            .expect("registration");
        assert_eq!(
            state.board_registry_root,
            bytes("0x9e4c5551bac4f9289b490a3dbd46021dc546fce2f33f54fe6ccc23e8fa1b21e5")
        );
    }

    #[test]
    fn board_activation_is_ordered_by_emitted_epoch() {
        let metadata = |height, transaction| JEventMetadata {
            block_number: Some(height),
            block_hash: Some([height as u8; 32]),
            transaction_hash: Some([transaction; 32]),
            log_index: Some(0),
            event_index: None,
        };
        let entity_id = EntityId::parse(&format!("0x{}", "22".repeat(32))).expect("entity");
        let activation = |height, transaction, previous, next, epoch: u64| {
            JurisdictionEvent::BoardActivated(BoardActivatedEvent {
                metadata: metadata(height, transaction),
                entity_id: entity_id.clone(),
                previous_board_hash: [previous; 32],
                new_board_hash: [next; 32],
                previous_board_valid_until: BigInt::from(height + 100),
                board_epoch: BigInt::from(epoch),
            })
        };
        let rejected = |state: &mut CertifiedBoardState, event: &JurisdictionEvent| {
            let root = state.board_registry_root;
            let error = state
                .apply_j_event(event)
                .expect_err("rejected")
                .to_string();
            assert_eq!(state.board_registry_root, root);
            error
        };
        let mut state = CertifiedBoardState::empty([0x77; 32]);
        state
            .apply_j_event(&JurisdictionEvent::FoundationBootstrapped(
                FoundationBootstrappedEvent {
                    metadata: metadata(1, 0xb1),
                    recipient: [0xcc; 20],
                    board_hash: [0x11; 32],
                    control_token_id: BigInt::from(1),
                    dividend_token_id: BigInt::from(2),
                },
            ))
            .expect("foundation");
        state
            .apply_j_event(&JurisdictionEvent::EntityRegistered(
                EntityRegisteredEvent {
                    metadata: metadata(2, 0xb2),
                    entity_number: BigInt::from_bytes_be(Sign::Plus, entity_id.as_bytes()),
                    entity_id: entity_id.clone(),
                    board_hash: [0xaa; 32],
                },
            ))
            .expect("registration");
        let a_to_b = activation(3, 0xb3, 0xaa, 0xbb, 1);
        state.apply_j_event(&a_to_b).expect("A->B at epoch 1");
        let after_first = state.board_registry_root;
        state.apply_j_event(&a_to_b).expect("re-delivered epoch 1");
        assert_eq!(state.board_registry_root, after_first);
        assert!(
            rejected(&mut state, &activation(4, 0xb4, 0xaa, 0xcc, 1)).contains("ACTIVE_CONFLICT")
        );
        assert!(
            rejected(&mut state, &activation(4, 0xb4, 0xbb, 0xaa, 3))
                .contains("ACTIVATION_EPOCH_GAP")
        );
        assert!(
            rejected(&mut state, &activation(4, 0xb4, 0xbb, 0xaa, 0)).contains("EPOCH_INVALID")
        );
        assert!(
            rejected(&mut state, &activation(4, 0xb4, 0xcc, 0xaa, 2))
                .contains("PREVIOUS_HASH_MISMATCH")
        );

        state
            .apply_j_event(&activation(5, 0xb5, 0xbb, 0xaa, 2))
            .expect("B->A at epoch 2");
        let record = state.resolve(entity_id.as_bytes()).expect("active");
        assert_eq!((record.board_hash, record.board_epoch), ([0xaa; 32], 2));
        assert_eq!(record.previous_board_hash, [0xbb; 32]);
        assert_eq!(record.previous_board_valid_until, 105);
        assert_eq!(record.previous_board_hash_2, [0xaa; 32]);
        assert_eq!(record.previous_board_valid_until_2, 103);
        let after_second =
            bytes("0x1468abc4f1aedb057d26978355c0c199d16044a1b367f007a2d8bf9c20058447");
        assert_eq!(state.board_registry_root, after_second);
        state
            .apply_j_event(&activation(5, 0xb5, 0xbb, 0xaa, 2))
            .expect("re-delivered epoch 2");
        assert_eq!(state.board_registry_root, after_second);
        assert_ne!(state.board_registry_root, after_first);
        assert!(rejected(&mut state, &a_to_b).contains("ACTIVATION_STALE"));
        assert!(
            rejected(&mut state, &activation(6, 0xb6, 0xaa, 0xbb, 4))
                .contains("ACTIVATION_EPOCH_GAP")
        );
        state
            .apply_j_event(&activation(7, 0xb7, 0xaa, 0xcc, 3))
            .expect("A->C at epoch 3");
        let record = state.resolve(entity_id.as_bytes()).expect("active");
        assert_eq!(record.previous_board_hash, [0xaa; 32]);
        assert_eq!(record.previous_board_valid_until, 107);
        assert_eq!(record.previous_board_hash_2, [0xbb; 32]);
        assert_eq!(record.previous_board_valid_until_2, 105);
    }
}
