//! RIGHT signs a settlement and loses the height to an ordinary frame of LEFT.
//! Parity target: `core/__tests__/payments/settlement/regressions/settlement-same-height.test.ts`.

mod fixture;

use num_bigint::BigInt;
use xln_rscore_batch::{
    AccountId, AccountInput, AccountInputBoardAuthority, AccountInputKind, AccountInputRow,
    AccountResponseObligation, AccountSeed, BatchAccountSelection, CertifiedSettlementHankoDraft,
    DeferredSettlementApproval, EngineGeneration, EntityInboundRequest, EntityOutboundRequest,
    ResidentConsensusEngine,
};
use xln_rscore_engine::{
    AccountExecutionContext, AccountReplica, AccountTx, SequentialAccountEngine, Side, TokenId,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

const TIMESTAMP: u64 = 1_700_000_000_000;

fn sign(signer: &str, hash: [u8; 32]) -> Vec<u8> {
    let identity = fixture::signing_identity(signer);
    identity.sign_frame(&hash).expect("signature")
}

struct Node {
    engine: ResidentConsensusEngine,
    signer: &'static str,
    owner: [u8; 32],
    account: AccountId,
}

impl Node {
    fn receive(&mut self, input: Option<AccountInput>) -> Vec<(AccountId, String)> {
        let rows = input.map(|input| AccountInputRow {
            operation_index: 0,
            account_id: self.account,
            genesis_policy: None,
            certified_board_authority: AccountInputBoardAuthority::Lazy,
            local_certified_board_authority: AccountInputBoardAuthority::Lazy,
            input,
        });
        self.engine
            .entity_inbound(EntityInboundRequest {
                owner_entity_id: self.owner,
                owning_entity_is_hub: false,
                expected_accounts_root: self.engine.accounts_root(),
                clock: fixture::clock(TIMESTAMP),
                rows: rows.into_iter().collect(),
                post_accounts: false,
            })
            .expect("inbound")
            .stale_settlement_hankos
    }

    fn outbound(
        &mut self,
        txs: Vec<AccountTx>,
        selection: BatchAccountSelection,
        ack: bool,
    ) -> Option<AccountInput> {
        let obligation = AccountResponseObligation {
            ack,
            ..Default::default()
        };
        let mut input = self
            .engine
            .entity_outbound(EntityOutboundRequest {
                owner_entity_id: self.owner,
                local_certified_board_authority: AccountInputBoardAuthority::Lazy,
                timestamp: TIMESTAMP,
                j_height: 100,
                creates: Vec::new(),
                envelope_updates: Vec::new(),
                proposal_work: vec![(self.account, txs, selection, obligation)],
                checkpoint_due: false,
                post_accounts: false,
            })
            .expect("outbound")
            .proposals
            .into_iter()
            .next()
            .and_then(|row| row.outbound_input)?;
        // The Entity signs every dispute proof before its output leaves.
        let (ack, frame) = match &mut input.kind {
            AccountInputKind::AckFrame { ack, frame } => (ack.as_mut(), Some(frame)),
            AccountInputKind::Ack(ack) => (Some(ack), None),
            other => panic!("{other:?}"),
        };
        let ack = ack.and_then(|ack| ack.dispute.as_mut());
        let frame = frame.and_then(|frame| frame.dispute.as_mut());
        for dispute in ack.into_iter().chain(frame) {
            dispute.hanko = Some(sign(self.signer, dispute.hash));
        }
        Some(input)
    }

    fn send(&mut self, txs: Vec<AccountTx>, ack: bool) -> Option<AccountInput> {
        self.outbound(txs, BatchAccountSelection::WholeMempool, ack)
    }

    /// Signs the workspace as the Entity frame does, and returns the number of the settlement.
    fn sign(&mut self, workspace_hash: &str) -> u64 {
        let request = (self.account, (workspace_hash.to_string(), None));
        let approval = self
            .engine
            .deferred_settlement_approvals(vec![request])
            .expect("approval")
            .remove(0);
        let DeferredSettlementApproval::Ready(pending) = approval else {
            panic!("{approval:?}");
        };
        let nonce = pending.draft.settlement_nonce;
        let queued = self.outbound(
            vec![pending.draft.tx.clone()],
            BatchAccountSelection::Defer,
            false,
        );
        assert!(queued.is_none(), "an unsigned step cannot go");
        let sign = |hash: [u8; 32]| sign(self.signer, hash);
        self.engine
            .attach_certified_settlement_hankos(vec![CertifiedSettlementHankoDraft {
                settlement_hanko: pending.draft.settlement_hash.map(sign),
                dispute_hanko: pending.draft.dispute_hash.map(sign),
                pending: *pending,
            }])
            .expect("attach");
        self.receive(None);
        nonce
    }

    fn queued(&mut self) -> usize {
        self.engine
            .account_status(self.account, Vec::new())
            .expect("status")
            .expect("account")
            .mempool_len
    }
}

/// LEFT, RIGHT and the settlement that LEFT proposes and carries out.
fn nodes(workers: usize) -> (Node, Node, AccountTx, String) {
    let pair = fixture::pair();
    let (left, right) = if pair.payer < pair.payee {
        (&pair.payer, &pair.payee)
    } else {
        (&pair.payee, &pair.payer)
    };
    let node = |entity: &xln_rscore_engine::EntityId| {
        let (signer, owner, account) = if entity == &pair.payer {
            ("payer-0", pair.payer_entity, pair.payer_account)
        } else {
            ("payee-0", pair.payee_entity, pair.payee_account)
        };
        let mut replica = AccountReplica::new(entity.clone(), fixture::account_state(left, right))
            .expect("replica");
        replica.set_clause_evaluator([0x77; 20]);
        let seed = AccountSeed {
            account_id: account,
            replica: replica.clone(),
            consensus: None,
        };
        let engine = ResidentConsensusEngine::restore(
            EngineGeneration::from_bytes([0x42; 8]),
            workers,
            0,
            fixture::signer_key(signer),
            signer.to_string(),
            fixture::market(),
            vec![seed],
        )
        .expect("resident");
        (
            Node {
                engine,
                signer,
                owner,
                account,
            },
            replica,
        )
    };
    let (mut left, replica) = node(left);
    let (mut right, _) = node(right);
    let text = |value: &str| CanonicalValue::String(value.into());
    let number = |value| CanonicalValue::Number(CanonicalNumber::from_u32(value));
    let upsert = AccountTx::SettleTransition {
        data: CanonicalValue::Object(vec![
            ("kind".into(), text("upsert")),
            ("revision".into(), number(1)),
            (
                "ops".into(),
                CanonicalValue::Array(vec![CanonicalValue::Object(vec![
                    ("type".into(), text("r2r")),
                    ("tokenId".into(), number(1)),
                    ("amount".into(), CanonicalValue::BigInt(10.into())),
                ])]),
            ),
            ("executorIsLeft".into(), CanonicalValue::Bool(true)),
        ]),
    };
    let context = AccountExecutionContext::new(TIMESTAMP, TIMESTAMP, 100, 0, 100);
    let planned =
        SequentialAccountEngine::apply_with_context(&replica, Side::Left, &upsert, &context)
            .expect("upsert")
            .committed()
            .expect("workspace");
    let Some(CanonicalValue::Object(fields)) = planned.state().settlement_workspace() else {
        panic!("settlement workspace");
    };
    let hash = fields.iter().find_map(|(key, value)| match value {
        CanonicalValue::String(hash) if key == "workspaceHash" => Some(hash.clone()),
        _ => None,
    });
    left.receive(None);
    right.receive(None);
    (left, right, upsert, hash.expect("workspace hash"))
}

#[test]
fn a_settlement_that_loses_the_height_is_signed_again_once() {
    let mut roots = Vec::new();
    for workers in [1, 4] {
        let (mut left, mut right, upsert, hash) = nodes(workers);
        let proposed = left.send(vec![upsert], false);
        assert!(proposed.is_some());
        right.receive(proposed);
        let ack = right.send(Vec::new(), true);
        left.receive(ack);

        // Both sign at one height, and the frame of LEFT wins.
        let lost = right.sign(&hash);
        let losing = right.send(Vec::new(), false).expect("settlement of RIGHT");
        let limit = AccountTx::SetCreditLimit {
            token_id: TokenId::new(1).expect("token"),
            amount: BigInt::from(900),
        };
        let winning = left.send(vec![limit], false).expect("frame of LEFT");
        left.receive(Some(losing));
        let stale = right.receive(Some(winning));
        assert_eq!(stale, [(right.account, hash.clone())]);
        assert_eq!(right.sign(&hash), lost + 1);
        assert_eq!(right.queued(), 1, "the old signature is gone");

        let signed = right.send(Vec::new(), true);
        left.receive(signed);
        let ack = left.send(Vec::new(), true);
        right.receive(ack);
        assert!(
            right.send(Vec::new(), false).is_none(),
            "nothing is left to send"
        );
        assert_eq!((left.queued(), right.queued()), (0, 0));
        roots.push((left.engine.accounts_root(), right.engine.accounts_root()));
    }
    assert_eq!(roots[0], roots[1]);
}
