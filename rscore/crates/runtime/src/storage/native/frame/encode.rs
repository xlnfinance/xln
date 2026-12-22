use serde_json::{Map, Value};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use crate::{RuntimePostStateCommitment, compute_storage_post_state_hash};

use super::super::codec::output_digest;
use super::super::{CheckpointGraph, EntityContextPayloadRows, RuntimeFrameCommit};
use super::rows::{canonical_entity_hashes, context_refs, sorted_strings, touched_accounts};
use super::types::{
    CanonicalRuntimeFrameDraft, CertifiedState, Digest, EncodedRuntimeFrame,
    RuntimeFrameCodecError, ValidatedRuntimeFrame,
};
use super::validate::{certify, validate_runtime_input};
use super::value::{number, object, parse_hash, text};
use super::{FRAME_DOMAIN, MAX_SAFE_INTEGER};

fn post_state_hash(
    draft: &CanonicalRuntimeFrameDraft,
    output_count: u64,
    outputs_digest: &Digest,
) -> Result<Digest, RuntimeFrameCodecError> {
    let mut components = draft.runtime_component_digests.clone();
    components.sort_by(|left, right| left.key.cmp(&right.key));
    if components.windows(2).any(|pair| pair[0].key == pair[1].key) {
        return Err(RuntimeFrameCodecError::Field("runtimeComponentDigests"));
    }
    for component in &components {
        parse_hash(&component.value_hash)
            .map_err(|_| RuntimeFrameCodecError::Field("runtimeComponentDigests.valueHash"))?;
    }
    parse_hash(&compute_storage_post_state_hash(
        &RuntimePostStateCommitment {
            height: draft.height,
            timestamp: draft.timestamp,
            replica_meta_digest: encode_hex_prefixed(&draft.replica_meta_digest),
            runtime_component_digests: components,
            runtime_output_count: output_count,
            runtime_outputs_digest: encode_hex_prefixed(outputs_digest),
        },
    )?)
}

fn validate_draft(draft: &CanonicalRuntimeFrameDraft) -> Result<(), RuntimeFrameCodecError> {
    if draft.height == 0 || draft.height > MAX_SAFE_INTEGER {
        return Err(RuntimeFrameCodecError::UnsafeNumber {
            field: "height",
            value: draft.height,
        });
    }
    if draft.timestamp > MAX_SAFE_INTEGER {
        return Err(RuntimeFrameCodecError::UnsafeNumber {
            field: "timestamp",
            value: draft.timestamp,
        });
    }
    validate_runtime_input(&draft.runtime_input)?;
    if draft.materialized_state && draft.certified_entities.is_none() {
        return Err(RuntimeFrameCodecError::MaterializedRootsRequired);
    }
    if draft.materialized_state && draft.runtime_machine_root.is_none() {
        return Err(RuntimeFrameCodecError::MachineRootRequired);
    }
    if !draft.materialized_state && draft.runtime_machine_root.is_some() {
        return Err(RuntimeFrameCodecError::MachineRootMaterializedOnly);
    }
    Ok(())
}

fn required_fields(
    draft: &mut CanonicalRuntimeFrameDraft,
    output_count: u64,
    outputs_digest: &Digest,
    post_state_hash: &Digest,
) -> Result<Map<String, Value>, RuntimeFrameCodecError> {
    Ok(Map::from_iter([
        ("height".into(), number("height", draft.height)?),
        ("timestamp".into(), number("timestamp", draft.timestamp)?),
        (
            "prevFrameHash".into(),
            text(encode_hex_prefixed(&draft.prev_frame_hash)),
        ),
        (
            "replicaMetaDigest".into(),
            text(encode_hex_prefixed(&draft.replica_meta_digest)),
        ),
        (
            "postStateHash".into(),
            text(encode_hex_prefixed(post_state_hash)),
        ),
        (
            "materializedState".into(),
            Value::Bool(draft.materialized_state),
        ),
        (
            "runtimeInput".into(),
            std::mem::take(&mut draft.runtime_input),
        ),
        (
            "runtimeOutputCount".into(),
            number("runtimeOutputCount", output_count)?,
        ),
        (
            "runtimeOutputsDigest".into(),
            text(encode_hex_prefixed(outputs_digest)),
        ),
        (
            "touchedEntities".into(),
            sorted_strings(&draft.touched_entities),
        ),
        (
            "touchedAccounts".into(),
            touched_accounts(&draft.touched_accounts),
        ),
        (
            "touchedBookEntities".into(),
            sorted_strings(&draft.touched_book_entities),
        ),
    ]))
}

fn add_optional_fields(
    fields: &mut Map<String, Value>,
    draft: &CanonicalRuntimeFrameDraft,
    entity_contexts: &EntityContextPayloadRows,
) -> Result<Option<CertifiedState>, RuntimeFrameCodecError> {
    let certified = match &draft.certified_entities {
        Some(rows) => {
            let certified = certify(draft.height, draft.timestamp, rows)?;
            fields.insert(
                "canonicalStateHash".into(),
                text(encode_hex_prefixed(&certified.root)),
            );
            fields.insert(
                "canonicalEntityHashes".into(),
                canonical_entity_hashes(rows)?,
            );
            Some(certified)
        }
        None => None,
    };
    if let Some(value) = context_refs(entity_contexts.frame_refs())? {
        fields.insert("entityContextRefs".into(), value);
    }
    if let Some(root) = &draft.runtime_machine_root {
        fields.insert(
            "runtimeMachineRoot".into(),
            object(vec![
                ("rootHash", text(encode_hex_prefixed(&root.root_hash))),
                (
                    "leafCount",
                    number("runtimeMachineRoot.leafCount", root.leaf_count)?,
                ),
            ]),
        );
    }
    Ok(certified)
}

pub fn build_runtime_frame_commit(
    mut draft: CanonicalRuntimeFrameDraft,
    entity_contexts: EntityContextPayloadRows,
    outputs: Vec<Vec<u8>>,
    checkpoint: Option<CheckpointGraph>,
) -> Result<EncodedRuntimeFrame, RuntimeFrameCodecError> {
    validate_draft(&draft)?;
    match (draft.materialized_state, checkpoint.is_some()) {
        (true, false) => return Err(RuntimeFrameCodecError::CheckpointGraphRequired),
        (false, true) => return Err(RuntimeFrameCodecError::CheckpointGraphMaterializedOnly),
        _ => {}
    }
    if outputs.len() > super::super::MAX_OUTPUT_ROWS {
        return Err(RuntimeFrameCodecError::Field("runtimeOutputCount"));
    }
    let mut optional = Map::new();
    let (certified, digest) = if outputs.len() >= 16 {
        std::thread::scope(|scope| {
            let fields =
                scope.spawn(|| add_optional_fields(&mut optional, &draft, &entity_contexts));
            let digest = output_digest(&outputs);
            let certified = fields
                .join()
                .map_err(|_| RuntimeFrameCodecError::Encoding("optional-fields-panic".into()))??;
            Ok::<_, RuntimeFrameCodecError>((certified, digest))
        })?
    } else {
        let certified = add_optional_fields(&mut optional, &draft, &entity_contexts)?;
        (certified, output_digest(&outputs))
    };
    let digest = digest.map_err(|_| RuntimeFrameCodecError::Field("runtimeOutputsDigest"))?;
    let output_count =
        u64::try_from(outputs.len()).map_err(|_| RuntimeFrameCodecError::UnsafeNumber {
            field: "runtimeOutputCount",
            value: u64::MAX,
        })?;
    let post_state_hash = post_state_hash(&draft, output_count, &digest)?;
    let mut fields = required_fields(&mut draft, output_count, &digest, &post_state_hash)?;
    fields.append(&mut optional);
    let (frame_hash, frame_bytes) =
        crate::transport::msgpack::encode_and_hash_framed_runtime_frame(&fields, FRAME_DOMAIN)
            .map_err(|error| RuntimeFrameCodecError::Encoding(error.to_string()))?;
    let validated = ValidatedRuntimeFrame {
        height: draft.height,
        timestamp: draft.timestamp,
        prev_frame_hash: draft.prev_frame_hash,
        frame_hash,
        materialized_state: draft.materialized_state,
        output_count: outputs.len(),
        output_digest: digest,
        certified,
        runtime_machine_root: draft.runtime_machine_root.clone(),
        entity_context_refs: entity_contexts.frame_refs().to_vec(),
    };
    Ok(EncodedRuntimeFrame {
        frame_hash,
        post_state_hash,
        output_digest: digest,
        validated,
        resident_output_values: None,
        commit: RuntimeFrameCommit {
            height: draft.height,
            frame_bytes,
            outputs,
            entity_contexts,
            checkpoint,
        },
    })
}
