//! The board of a company comes from its activation on chain. The TypeScript
//! twin is `core/__tests__/registration/invariants/board-activation.test.ts`.

use ethabi::{Token, ethereum_types::U256};
use xln_rscore_engine::{BoardActivatedEvent, JEventMetadata, JurisdictionEvent};
use xln_rscore_entity_kernel::{
    CertifiedBoardRecord, CertifiedBoardSource, CertifiedBoardState, FinalizedJEventBatch,
    certified_board_stack_key, project_finalized_j_event_batch,
};

use super::*;
use crate::RuntimeTx;
use crate::j_watcher::ObserveJRange;

type Word = [u8; 32];

fn keccak(bytes: &[u8]) -> Word {
    Keccak256::digest(bytes).into()
}

/// `abi.encode(Board)` of the contract, which also accepts boards that this engine cannot serve.
fn encoded_board(threshold: u16, member: Word, power: u16, delay: u32) -> Vec<u8> {
    let uint = |value: u64| Token::Uint(U256::from(value));
    ethabi::encode(&[Token::Tuple(vec![
        uint(threshold.into()),
        Token::Array(vec![Token::FixedBytes(member.to_vec())]),
        Token::Array(vec![uint(power.into())]),
        uint(delay.into()),
        uint(0),
        uint(0),
    ])])
}

struct Company {
    runtime: Option<RuntimeReplica>,
    template: ObserveJRange,
    key: RuntimeEntityKey,
    signer: Word,
    /// Hash of the board that the chain activated last.
    board: Word,
    epoch: u8,
}

impl Company {
    fn new() -> Self {
        let (mut runtime, input) = super::tests::ordered_observation_fixture();
        let Some(RuntimeTx::ObserveJRange(template)) = input.runtime_txs.into_iter().next() else {
            panic!("fixture observation");
        };
        let key = RuntimeEntityKey::new(*template.entity_id.as_bytes(), &template.signer_id)
            .expect("entity key");
        let mut signer = [0; 32];
        signer[12..].copy_from_slice(&parse_hex20(&key.signer_id).expect("signer address"));
        let board = keccak(&encoded_board(1, signer, 1, 0));
        let (state, live) = runtime
            .entity_slot_mut(&key.entity_id, &key.signer_id)
            .expect("entity slot");
        let jurisdiction = live
            .entity_consensus
            .state
            .authority
            .config
            .jurisdiction
            .as_ref();
        let stack_key =
            certified_board_stack_key(jurisdiction.expect("jurisdiction")).expect("stack key");
        let mut registry = CertifiedBoardState::empty(stack_key);
        registry
            .put(CertifiedBoardRecord {
                stack_key,
                entity_id: key.entity_id,
                board_hash: board,
                board_epoch: 0,
                previous_board_hash: [0; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: CertifiedBoardSource::EntityRegistered,
            })
            .expect("registration");
        state.entity.certified_board_state = Some(registry);
        Self {
            runtime: Some(runtime),
            template,
            key,
            signer,
            board,
            epoch: 0,
        }
    }

    fn activate(&mut self, height: u8, encoded_board: Vec<u8>) -> FinalizedJEventBatch {
        self.epoch += 1;
        let previous_board_hash = std::mem::replace(&mut self.board, keccak(&encoded_board));
        let event = JurisdictionEvent::BoardActivated(BoardActivatedEvent {
            metadata: JEventMetadata {
                block_number: Some(height.into()),
                block_hash: Some([height; 32]),
                transaction_hash: Some([0x55; 32]),
                log_index: Some(0),
                event_index: None,
            },
            entity_id: self.template.entity_id.clone(),
            previous_board_hash,
            new_board_hash: self.board,
            previous_board_valid_until: 1_700_604_800_u64.into(),
            board_epoch: self.epoch.into(),
            encoded_board,
        });
        project_finalized_j_event_batch(
            &self.template.entity_id,
            height.into(),
            [height; 32],
            vec![event],
            Vec::new(),
        )
        .expect("activation batch")
    }

    fn apply(&mut self, runtime_txs: Vec<RuntimeTx>, entity_inputs: Vec<RuntimeEntityInput>) {
        let runtime = self.runtime.take().expect("runtime");
        let timestamp = runtime.state.timestamp + 1_001;
        let applied = super::apply_runtime_live(
            runtime,
            RuntimeLiveInput {
                runtime_txs,
                entity_inputs,
                timestamp,
            },
            &mut crate::CanonicalEntityInfraMaterializer::new(),
        )
        .expect("a chain event never stops the Runtime");
        self.runtime = Some(applied.replica);
    }

    /// The watcher read every block through `through`, and the owner says something meanwhile.
    fn observe(&mut self, from: u8, through: u8, batches: Vec<FinalizedJEventBatch>) -> bool {
        let observation = ObserveJRange {
            scanned_through_height: through.into(),
            tip_block_hash: [through; 32],
            covered_from: Some(from.into()),
            headers: None,
            batches,
            ..self.template.clone()
        };
        let prefix = build_local_j_prefix_entity_input(
            self.runtime.as_ref().expect("runtime"),
            &observation,
        )
        .expect("local J prefix");
        let voted = prefix.is_some();
        let chat = RuntimeEntityInput::decode(serde_json::json!({
            "entityId": render_word(&self.key.entity_id),
            "signerId": self.key.signer_id,
            "entityTxs": [{"type": "chat", "data": {
                "from": self.key.signer_id, "message": "waits for the new board",
            }}],
        }))
        .expect("chat");
        self.apply(
            vec![
                RuntimeTx::ObserveJRange(ObserveJRange {
                    covered_from: None,
                    ..observation.clone()
                }),
                RuntimeTx::ObserveJRange(ObserveJRange {
                    batches: Vec::new(),
                    ..observation
                }),
            ],
            std::iter::once(chat).chain(prefix).collect(),
        );
        voted
    }

    /// Entity height, finalized J height, threshold and queue length.
    fn status(&self) -> (u64, u64, u16, usize) {
        let runtime = self.runtime.as_ref().expect("runtime");
        let (state, live) = runtime
            .entity_slot(&self.key.entity_id, &self.key.signer_id)
            .expect("entity slot");
        (
            state.entity.height,
            state.entity.last_finalized_j_height,
            live.entity_consensus.state.authority.config.threshold,
            live.entity_mempool.len(),
        )
    }

    fn head_kinds(&self) -> Vec<EntityTxKind> {
        let runtime = self.runtime.as_ref().expect("runtime");
        let live = &runtime.e_replicas[&self.key];
        let head = live.entity_consensus.certified_frame_head.as_ref();
        let txs = &head.expect("certified frame").frame.txs;
        txs.iter().map(|tx| tx.kind).collect()
    }
}

#[test]
fn the_new_board_certifies_the_frame_of_its_activation_and_everything_after_it() {
    for second_height in [None, Some(38)] {
        let mut company = Company::new();
        let first = encoded_board(2, company.signer, 2, 0);
        let mut batches = vec![company.activate(36, first)];
        if let Some(height) = second_height {
            let last = encoded_board(3, company.signer, 4, 0);
            batches.push(company.activate(height, last));
        }
        let (height, threshold) = second_height.map_or((36, 2), |height| (height, 3));
        // The watcher is already past the activation.
        assert!(company.observe(36, 40, batches));
        assert_eq!(company.status(), (1, height.into(), threshold, 1));
        assert_eq!(company.head_kinds(), [EntityTxKind::JEvent]);

        company.apply(Vec::new(), Vec::new());
        let (entity_height, _, threshold_after, queued) = company.status();
        assert_eq!((entity_height, threshold_after, queued), (2, threshold, 0));
        assert!(company.head_kinds().contains(&EntityTxKind::EntityCommand));
    }
}

#[test]
fn a_board_that_nobody_here_can_sign_for_stops_the_entity_and_never_the_runtime() {
    let mut numbered_entity = [0; 32];
    numbered_entity[31] = 5;
    let mut other_signer = [0; 32];
    other_signer[12..].fill(0x7a);
    for (member, delay) in [
        (numbered_entity, 0),
        ([0xc3; 32], 0),
        (other_signer, 0),
        (Company::new().signer, 60),
    ] {
        let mut company = Company::new();
        let foreign = company.activate(36, encoded_board(1, member, 1, delay));
        assert!(!company.observe(36, 37, vec![foreign]));
        // A due wake may not repeat the attempt either.
        company.apply(Vec::new(), Vec::new());
        assert_eq!(company.status(), (0, 35, 1, 0));

        let readable = encoded_board(2, company.signer, 2, 0);
        let readable = company.activate(39, readable);
        assert!(company.observe(38, 40, vec![readable]));
        assert_eq!(company.status(), (1, 39, 2, 1));
    }
}
