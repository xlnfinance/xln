//! Raw Account-output publication.
//!
//! AccountInput is authorized by bilateral Account Hankos and is emitted raw
//! after Runtime WAL fsync. Generic mutating cross-Entity outputs are outside
//! the native Runtime feature set and must fail before reaching this module.

use std::collections::BTreeMap;

use thiserror::Error;
use xln_rscore_batch::{AccountInput, AccountInputKind};

use super::frame::{CanonicalEntityTx, HashType};

/// Exact Entity-local output before Runtime binds validator/runtime routing.
/// This is the Rust equivalent of TS `EntityOutput`: target Entity plus one
/// or more typed Entity transactions, with no transport fields mixed in.
#[derive(Clone, Debug)]
pub struct LocalEntityOutput {
    pub entity_id: String,
    /// Exact validator selected by the canonical cross-J route. This stays in
    /// RAM until Runtime binds the existing outer `signerId`; it is not part
    /// of Entity state, frame hashing, or a new wire field.
    pub target_signer_id: Option<String>,
    pub entity_txs: Vec<LocalEntityOutputTx>,
}

#[derive(Clone, Debug)]
pub enum LocalEntityOutputTx {
    AccountInput(Box<AccountInput>),
    /// Canonical Entity transaction routed to a different Runtime. This is
    /// the same `{type,data}` payload committed in the producing Entity frame;
    /// Runtime adds transport routing only after WAL fsync.
    Projected(CanonicalEntityTx),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityHankoWitness {
    pub kind: HashType,
    pub hanko: Vec<u8>,
}

pub type EntityHankoWitnessMap = BTreeMap<String, EntityHankoWitness>;

fn bytes32_text(bytes: &[u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(66);
    output.push_str("0x");
    for byte in bytes {
        output.push(DIGITS[usize::from(byte >> 4)] as char);
        output.push(DIGITS[usize::from(byte & 0x0f)] as char);
    }
    output
}

impl LocalEntityOutput {
    pub fn non_mutating_wake(entity_id: String) -> Self {
        Self {
            entity_id,
            target_signer_id: None,
            entity_txs: Vec::new(),
        }
    }

    pub fn account_input(
        mut input: AccountInput,
        witnesses: &EntityHankoWitnessMap,
    ) -> Result<Self, EntityOutputError> {
        attach_account_input_hankos(&mut input, witnesses)?;
        Ok(Self {
            entity_id: bytes32_text(&input.envelope.to_entity_id),
            target_signer_id: None,
            entity_txs: vec![LocalEntityOutputTx::AccountInput(Box::new(input))],
        })
    }

    /// Bind self-addressed projected output to the Entity frame's exact
    /// current authority. Remote projected outputs must already carry the
    /// signer committed in their cross-J route; using the local signer there
    /// would silently address a different Entity replica.
    pub fn bind_projected_target_signer(
        mut self,
        current_entity_id: &str,
        current_signer_id: &str,
    ) -> Result<Self, EntityOutputError> {
        if self.entity_txs.is_empty()
            || !self
                .entity_txs
                .iter()
                .all(|tx| matches!(tx, LocalEntityOutputTx::Projected(_)))
        {
            return Ok(self);
        }
        if let Some(signer) = self.target_signer_id.take() {
            let signer = crate::cross_j::trim_ecmascript(&signer).to_ascii_lowercase();
            if signer.is_empty() {
                return Err(EntityOutputError::ProjectedTargetSignerMissing {
                    entity_id: self.entity_id,
                });
            }
            self.target_signer_id = Some(signer);
            return Ok(self);
        }
        if !self.entity_id.eq_ignore_ascii_case(current_entity_id) {
            return Err(EntityOutputError::ProjectedTargetSignerMissing {
                entity_id: self.entity_id,
            });
        }
        let signer = crate::cross_j::trim_ecmascript(current_signer_id).to_ascii_lowercase();
        if signer.is_empty() {
            return Err(EntityOutputError::CurrentSignerMissing);
        }
        self.target_signer_id = Some(signer);
        Ok(self)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EntityOutputError {
    #[error("ENTITY_OUTPUT_PROJECTED_DATA_MISSING:{0}")]
    ProjectedDataMissing(&'static str),
    #[error("ENTITY_OUTPUT_PROJECTED_TARGET_SIGNER_MISSING:{entity_id}")]
    ProjectedTargetSignerMissing { entity_id: String },
    #[error("ENTITY_OUTPUT_CURRENT_SIGNER_MISSING")]
    CurrentSignerMissing,
    #[error("ACCOUNT_OUTPUT_HANKO_WITNESS_MISSING:{kind}:{hash}")]
    AccountHankoMissing { kind: &'static str, hash: String },
    #[error("ACCOUNT_OUTPUT_HANKO_WITNESS_TYPE:{hash}:expected={expected}:actual={actual:?}")]
    AccountHankoType {
        hash: String,
        expected: &'static str,
        actual: HashType,
    },
    #[error("ACCOUNT_OUTPUT_HANKO_WITNESS_MISMATCH:{kind}:{hash}")]
    AccountHankoMismatch { kind: &'static str, hash: String },
}

fn attach_or_assert_hanko(
    current: &mut Option<Vec<u8>>,
    witness: &[u8],
    digest: &[u8; 32],
    label: &'static str,
) -> Result<(), EntityOutputError> {
    match current {
        Some(existing) if existing.as_slice() != witness => {
            Err(EntityOutputError::AccountHankoMismatch {
                kind: label,
                hash: bytes32_text(digest),
            })
        }
        Some(_) => Ok(()),
        None => {
            *current = Some(witness.to_vec());
            Ok(())
        }
    }
}

fn attach_frame_hankos(
    frame: &mut xln_rscore_engine::IncomingFrame,
    witnesses: &EntityHankoWitnessMap,
) -> Result<(), EntityOutputError> {
    let frame_hash = bytes32_text(&frame.state_hash);
    if let Some(witness) = witnesses.get(&frame_hash) {
        if witness.kind != HashType::AccountFrame {
            return Err(EntityOutputError::AccountHankoType {
                hash: frame_hash,
                expected: "accountFrame",
                actual: witness.kind.clone(),
            });
        }
        attach_or_assert_hanko(
            &mut frame.frame_hanko,
            &witness.hanko,
            &frame.state_hash,
            "accountFrame",
        )?;
    } else if frame.frame_hanko.as_ref().is_none_or(Vec::is_empty) {
        return Err(EntityOutputError::AccountHankoMissing {
            kind: "accountFrame",
            hash: frame_hash,
        });
    }
    if let Some(dispute) = &mut frame.dispute {
        attach_dispute_hanko(dispute, witnesses)?;
    }
    Ok(())
}

fn attach_ack_hankos(
    ack: &mut xln_rscore_engine::IncomingAck,
    witnesses: &EntityHankoWitnessMap,
) -> Result<(), EntityOutputError> {
    let frame_hash = bytes32_text(&ack.frame_hash);
    if let Some(witness) = witnesses.get(&frame_hash) {
        if witness.kind != HashType::AccountFrame {
            return Err(EntityOutputError::AccountHankoType {
                hash: frame_hash,
                expected: "accountFrame",
                actual: witness.kind.clone(),
            });
        }
        attach_or_assert_hanko(
            &mut ack.frame_hanko,
            &witness.hanko,
            &ack.frame_hash,
            "accountFrame",
        )?;
    } else if ack.frame_hanko.as_ref().is_none_or(Vec::is_empty) {
        return Err(EntityOutputError::AccountHankoMissing {
            kind: "accountFrame",
            hash: frame_hash,
        });
    }

    if let Some(dispute) = &mut ack.dispute {
        attach_dispute_hanko(dispute, witnesses)?;
    }
    Ok(())
}

fn attach_dispute_hanko(
    dispute: &mut xln_rscore_engine::CounterpartyDispute,
    witnesses: &EntityHankoWitnessMap,
) -> Result<(), EntityOutputError> {
    let dispute_hash = bytes32_text(&dispute.hash);
    if let Some(witness) = witnesses.get(&dispute_hash) {
        if witness.kind != HashType::Dispute {
            return Err(EntityOutputError::AccountHankoType {
                hash: dispute_hash,
                expected: "dispute",
                actual: witness.kind.clone(),
            });
        }
        attach_or_assert_hanko(&mut dispute.hanko, &witness.hanko, &dispute.hash, "dispute")?;
    } else if dispute.hanko.as_ref().is_none_or(Vec::is_empty) {
        return Err(EntityOutputError::AccountHankoMissing {
            kind: "dispute",
            hash: dispute_hash,
        });
    }
    Ok(())
}

fn attach_account_input_hankos(
    input: &mut AccountInput,
    witnesses: &EntityHankoWitnessMap,
) -> Result<(), EntityOutputError> {
    match &mut input.kind {
        AccountInputKind::AckFrame { ack, frame } => {
            if let Some(ack) = ack {
                attach_ack_hankos(ack, witnesses)?;
            }
            attach_frame_hankos(frame, witnesses)
        }
        AccountInputKind::Ack(ack) => attach_ack_hankos(ack, witnesses),
        AccountInputKind::Dispute(dispute) => attach_dispute_hanko(dispute, witnesses),
        AccountInputKind::BoardHankoRefresh(refresh) => {
            let frame_hash = bytes32_text(&refresh.frame_hash);
            if let Some(witness) = witnesses.get(&frame_hash) {
                if witness.kind != HashType::AccountFrame {
                    return Err(EntityOutputError::AccountHankoType {
                        hash: frame_hash,
                        expected: "accountFrame",
                        actual: witness.kind.clone(),
                    });
                }
                attach_or_assert_hanko(
                    &mut refresh.frame_hanko,
                    &witness.hanko,
                    &refresh.frame_hash,
                    "accountFrame",
                )?;
            } else if refresh.frame_hanko.as_ref().is_none_or(Vec::is_empty) {
                return Err(EntityOutputError::AccountHankoMissing {
                    kind: "accountFrame",
                    hash: frame_hash,
                });
            }
            if let Some(dispute) = &mut refresh.dispute {
                attach_dispute_hanko(dispute, witnesses)?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use xln_rscore_batch::AccountInputKind;
    use xln_rscore_engine::{
        AccountDisputeConfig, AccountDomain, AccountFrame, AccountInputEnvelope,
        CounterpartyDispute, DepositoryAddress, IncomingFrame, WatchSeed,
    };
    use xln_rscore_protocol::CanonicalValue;

    use super::*;

    fn projected_output(entity_id: &str) -> LocalEntityOutput {
        LocalEntityOutput {
            entity_id: entity_id.into(),
            target_signer_id: None,
            entity_txs: vec![LocalEntityOutputTx::Projected(
                CanonicalEntityTx::from_frame_projection(
                    crate::EntityTxKind::JBroadcast,
                    CanonicalValue::Object(Vec::new()),
                )
                .expect("projected output"),
            )],
        }
    }

    #[test]
    fn projected_output_binds_only_the_exact_current_entity_authority() {
        let local = projected_output("entity-a")
            .bind_projected_target_signer("ENTITY-A", "Signer-A")
            .expect("self authority");
        assert_eq!(local.target_signer_id.as_deref(), Some("signer-a"));

        let error = projected_output("entity-b")
            .bind_projected_target_signer("entity-a", "signer-a")
            .expect_err("remote signer cannot be guessed from local authority");
        assert!(matches!(
            error,
            EntityOutputError::ProjectedTargetSignerMissing { .. }
        ));
    }

    #[test]
    fn account_output_receives_the_current_frame_and_dispute_hankos() {
        let frame_hash = [0x11_u8; 32];
        let dispute_hash = [0x22_u8; 32];
        let frame_hanko = vec![0x31, 0x32];
        let dispute_hanko = vec![0x41, 0x42];
        let input = AccountInput {
            envelope: AccountInputEnvelope {
                from_entity_id: [0xaa; 32],
                to_entity_id: [0xbb; 32],
                domain: AccountDomain::new(
                    1,
                    DepositoryAddress::parse(&format!("0x{}", "cc".repeat(20)))
                        .expect("depository"),
                )
                .expect("domain"),
                dispute_config: AccountDisputeConfig::new(10, 20).expect("dispute config"),
                watch_seed: Some(
                    WatchSeed::parse(&format!("0x{}", "dd".repeat(32))).expect("watch seed"),
                ),
            },
            kind: AccountInputKind::AckFrame {
                ack: None,
                frame: Box::new(IncomingFrame {
                    frame: AccountFrame {
                        height: 1,
                        timestamp: 2,
                        j_height: 3,
                        txs: Vec::new(),
                        prev_frame_hash: "genesis".into(),
                        account_state_root: [0xee; 32],
                    },
                    state_hash: frame_hash,
                    frame_hanko: Some(frame_hanko.clone()),
                    dispute: Some(CounterpartyDispute {
                        hanko: None,
                        hash: dispute_hash,
                        proof_body_hash: [0x23; 32],
                        nonce: 4,
                        proposer_is_left: true,
                    }),
                }),
            },
        };
        let witnesses = EntityHankoWitnessMap::from([
            (
                bytes32_text(&frame_hash),
                EntityHankoWitness {
                    kind: HashType::AccountFrame,
                    hanko: frame_hanko,
                },
            ),
            (
                bytes32_text(&dispute_hash),
                EntityHankoWitness {
                    kind: HashType::Dispute,
                    hanko: dispute_hanko.clone(),
                },
            ),
        ]);
        let output = LocalEntityOutput::account_input(input, &witnesses).expect("certified output");
        let LocalEntityOutputTx::AccountInput(input) = &output.entity_txs[0] else {
            panic!("account input expected")
        };
        let AccountInputKind::AckFrame { ack: None, frame } = &input.kind else {
            panic!("frame output");
        };
        assert_eq!(frame.frame_hanko.as_ref(), Some(&vec![0x31, 0x32]));
        assert_eq!(
            frame
                .dispute
                .as_ref()
                .and_then(|proof| proof.hanko.as_ref()),
            Some(&dispute_hanko),
        );
    }

    #[test]
    fn account_output_reuses_certified_frame_and_dispute_hankos_without_resigning() {
        let frame_hanko = vec![0x31, 0x32];
        let dispute_hanko = vec![0x41, 0x42];
        let input = AccountInput {
            envelope: AccountInputEnvelope {
                from_entity_id: [0xaa; 32],
                to_entity_id: [0xbb; 32],
                domain: AccountDomain::new(
                    1,
                    DepositoryAddress::parse(&format!("0x{}", "cc".repeat(20)))
                        .expect("depository"),
                )
                .expect("domain"),
                dispute_config: AccountDisputeConfig::new(10, 20).expect("dispute config"),
                watch_seed: None,
            },
            kind: AccountInputKind::AckFrame {
                ack: None,
                frame: Box::new(IncomingFrame {
                    frame: AccountFrame {
                        height: 1,
                        timestamp: 2,
                        j_height: 3,
                        txs: Vec::new(),
                        prev_frame_hash: "genesis".into(),
                        account_state_root: [0xee; 32],
                    },
                    state_hash: [0x11; 32],
                    frame_hanko: Some(frame_hanko.clone()),
                    dispute: Some(CounterpartyDispute {
                        hanko: Some(dispute_hanko.clone()),
                        hash: [0x22; 32],
                        proof_body_hash: [0x23; 32],
                        nonce: 4,
                        proposer_is_left: true,
                    }),
                }),
            },
        };
        let output = LocalEntityOutput::account_input(input, &EntityHankoWitnessMap::new())
            .expect("historical certified witnesses remain valid");
        let LocalEntityOutputTx::AccountInput(input) = &output.entity_txs[0] else {
            panic!("account input expected")
        };
        let AccountInputKind::AckFrame { ack: None, frame } = &input.kind else {
            panic!("frame output");
        };
        assert_eq!(frame.frame_hanko.as_ref(), Some(&frame_hanko));
        assert_eq!(
            frame
                .dispute
                .as_ref()
                .and_then(|proof| proof.hanko.as_ref()),
            Some(&dispute_hanko),
        );
    }
}
