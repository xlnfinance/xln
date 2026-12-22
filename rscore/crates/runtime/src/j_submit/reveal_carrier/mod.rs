//! Carries disclosed hash-ladder reveals to the Target registry for the users of this Runtime: a
//! watchtower of their own, on the same plan as the real one. TS `registration/reveal-carrier`.
//!
//! It is no part of any transition. The committed routes say what is open and the two registry
//! slots say what is left to do, so nothing goes through a frame or the WAL and a restart loses
//! nothing. A failure belongs to one order and only delays it.
use std::collections::BTreeMap;
use std::fmt::Display;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread::{Builder, JoinHandle};
use std::time::Duration;

use serde_json::json;
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::{
    EntityStateSlice, RevealPortOrder, due_reveal_ports, is_reveal_worth_carrying,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::{Address, HashLadderRegistration, HashLadderWitness, JSubmitError, RegistrySlot, Word};
use crate::j_watcher::{
    HASH_LADDER_REVEAL_REGISTERED_TOPIC, HttpJsonRpc, JWatcherError, JsonRpc, RpcLog,
    decode_static_words, safe_u64,
};

const SCAN_MS: u64 = 5_000;
const RETRY_MS: u64 = 30_000;
/// The longest wait for one answer of a node.
pub(crate) const RPC_TIMEOUT: Duration = Duration::from_secs(10);

/// What a carrier reads from one chain, always at its latest block.
pub(crate) struct RevealRegistry {
    pub rpc: HttpJsonRpc,
    pub depository: Address,
}

impl RevealRegistry {
    fn view(&self, signature: &str, slot: RegistrySlot) -> Result<u64, JWatcherError> {
        let [ladder_hash, deadline] = slot_words(slot);
        let selector = Keccak256::digest(signature);
        let data = [&selector[..4], &ladder_hash, &deadline].concat();
        let call = json!({"to":hex(&self.depository), "data":hex(&data)});
        let value = self.rpc.call("eth_call", json!([call, "latest"]))?;
        safe_u64(&value, "hashLadderSlot")
    }

    fn fill_ratio(&self, slot: RegistrySlot) -> Result<u64, JWatcherError> {
        self.view("hashLadderReveals(bytes32,uint256)", slot)
    }

    /// The slot keeps a ratio, and the event in the block that raised it keeps the witness.
    fn highest_reveal(&self, slot: RegistrySlot) -> Result<HashLadderWitness, JWatcherError> {
        let block = self.view("hashLadderRevealBlock(bytes32,uint256)", slot)?;
        let [ladder_hash, deadline] = slot_words(slot).map(|word| hex(&word));
        let logs = self.rpc.call(
            "eth_getLogs",
            json!([{"address":hex(&self.depository),
                "topics":[HASH_LADDER_REVEAL_REGISTERED_TOPIC, ladder_hash, deadline],
                "fromBlock":format!("0x{block:x}"), "toBlock":format!("0x{block:x}")}]),
        )?;
        let logs: Vec<RpcLog> = serde_json::from_value(logs)
            .map_err(|error| JWatcherError::RpcResponse(error.to_string()))?;
        logs.iter()
            .map(|log| decode_static_words(log, 2, 6)?.hash_ladder_witness())
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .max_by_key(|witness| witness.fill_ratio)
            .ok_or_else(|| {
                let place = format!("{ladder_hash}:block={block}");
                JWatcherError::RpcResponse(format!("CROSS_J_REVEAL_EVENT_NOT_FOUND:{place}"))
            })
    }

    /// Whether the node holds this transaction and no block does. Native TRON reports the block of
    /// a pending one as "0x".
    fn is_pending(&self, hash: &Word) -> Result<bool, JWatcherError> {
        let call = json!([hex(hash)]);
        let transaction = self.rpc.call("eth_getTransactionByHash", call)?;
        let block = safe_u64(&transaction["blockNumber"], "revealBlock").unwrap_or(0);
        Ok(transaction.is_object() && block == 0)
    }
}

/// A slot as calldata and topics name it.
fn slot_words((ladder_hash, deadline): RegistrySlot) -> [Word; 2] {
    let mut word = [0; 32];
    word[24..].copy_from_slice(&deadline.to_be_bytes());
    [ladder_hash, word]
}

/// What is left to carry for one order: `None`, or the registration to send to the Target registry.
/// The two slots are the whole evidence, so a restart, a chain reorganization or another carrier
/// needs no bookkeeping. TS `planRevealPort`.
fn plan_reveal_port(
    order: &RevealPortOrder,
    source: &RevealRegistry,
    target: &RevealRegistry,
    now_seconds: u64,
) -> Result<Option<HashLadderRegistration>, JWatcherError> {
    let source_slot = (order.ladder_hash(), order.source_deadline);
    let target_slot = (source_slot.0, order.target_deadline());
    let disclosed = source.fill_ratio(source_slot)?;
    if disclosed == 0 {
        return Ok(None);
    }
    let carried = target.fill_ratio(target_slot)?;
    let is_source_closed = now_seconds > order.source_deadline;
    if !is_reveal_worth_carrying(disclosed, carried, is_source_closed) {
        return Ok(None);
    }
    Ok(Some(HashLadderRegistration {
        full_hash: order.full_hash,
        partial_root: order.partial_root,
        deadline: target_slot.1,
        witness: source.highest_reveal(source_slot)?,
    }))
}

type Finding = (
    RevealPortOrder,
    Result<HashLadderRegistration, JWatcherError>,
);

struct Attempt {
    started_at: u64,
    /// The last transaction for this order.
    sent: Option<Word>,
}

pub(crate) struct RevealCarrier {
    scanned_at: Option<u64>,
    /// The last attempt for every order that is still due.
    attempts: BTreeMap<RevealPortOrder, Attempt>,
    /// One for each pair of chains, so a chain that does not answer holds up only its own orders.
    readers: BTreeMap<(String, String), JoinHandle<()>>,
    /// Without room for one: a reader goes on to its next order only when the last finding was
    /// taken, so no reveal is sent on slots that were read many transactions ago.
    findings: (SyncSender<Finding>, Receiver<Finding>),
}

impl RevealCarrier {
    pub(crate) fn new() -> Self {
        Self {
            scanned_at: None,
            attempts: BTreeMap::new(),
            readers: BTreeMap::new(),
            findings: sync_channel(0),
        }
    }

    /// Every five seconds: starts to read each due order that was not tried for half a minute.
    pub(crate) fn scan<'state>(
        &mut self,
        entities: impl Iterator<Item = &'state EntityStateSlice> + Clone,
        now_ms: u64,
        connect: impl Fn(&str) -> Result<RevealRegistry, JSubmitError>,
    ) {
        let is_recent = |at: u64, pause: u64| now_ms.abs_diff(at) < pause;
        if self.scanned_at.is_some_and(|at| is_recent(at, SCAN_MS)) {
            return;
        }
        self.scanned_at = Some(now_ms);
        let now_seconds = now_ms / 1_000;
        let due = match due_reveal_ports(entities, now_seconds) {
            Ok(due) => due,
            Err(error) => return eprintln!("REVEAL_CARRIER_PASS_FAILED:{error}"),
        };
        self.attempts.retain(|order, _| due.contains(order));
        self.readers.retain(|_, reader| !reader.is_finished());
        let mut work = BTreeMap::<_, Vec<_>>::new();
        for order in due {
            let chains = (order.source.clone(), order.target.clone());
            let last = self.attempts.get(&order);
            if self.readers.contains_key(&chains)
                || last.is_some_and(|last| is_recent(last.started_at, RETRY_MS))
            {
                continue;
            }
            let sent = last.and_then(|last| last.sent);
            let started_at = now_ms;
            self.attempts
                .insert(order.clone(), Attempt { started_at, sent });
            work.entry(chains).or_default().push((order, sent));
        }
        for (chains, orders) in work {
            let findings = self.findings.0.clone();
            let reader = connect(&chains.0).and_then(|source| {
                let target = connect(&chains.1)?;
                Builder::new()
                    .name("xln-reveal-reader".into())
                    .spawn(move || read(&orders, &source, &target, now_seconds, &findings))
                    .map_err(|error| JSubmitError::Rpc(error.to_string()))
            });
            match reader {
                Ok(reader) => {
                    self.readers.insert(chains, reader);
                }
                Err(error) => eprintln!("REVEAL_CARRIER_NOT_CONNECTED:{chains:?}:{error}"),
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn is_idle(&self) -> bool {
        self.readers.values().all(JoinHandle::is_finished)
    }

    /// The next reveal to send.
    pub(crate) fn next_finding(&self) -> Option<(RevealPortOrder, HashLadderRegistration)> {
        while let Ok((order, found)) = self.findings.1.try_recv() {
            match found {
                Ok(registration) => return Some((order, registration)),
                Err(error) => log("RETRY_LATER", &order, error),
            }
        }
        None
    }

    pub(crate) fn finish(&mut self, order: &RevealPortOrder, sent: Result<Word, impl Display>) {
        match sent {
            Ok(hash) => {
                log("SENT", order, hex(&hash));
                if let Some(attempt) = self.attempts.get_mut(order) {
                    attempt.sent = Some(hash);
                }
            }
            Err(error) => log("RETRY_LATER", order, error),
        }
    }
}

fn log(event: &str, order: &RevealPortOrder, detail: impl Display) {
    let ladder_hash = hex(&order.ladder_hash());
    eprintln!(
        "REVEAL_CARRIER_{event}:{}:{ladder_hash}:{detail}",
        order.target
    );
}

/// An order whose last transaction still waits for a block is not paid for again.
fn read(
    orders: &[(RevealPortOrder, Option<Word>)],
    source: &RevealRegistry,
    target: &RevealRegistry,
    now_seconds: u64,
    findings: &SyncSender<Finding>,
) {
    for (order, sent) in orders {
        let is_pending = sent.map_or(Ok(false), |hash| target.is_pending(&hash));
        let plan = is_pending.and_then(|is_pending| match is_pending {
            true => Ok(None),
            false => plan_reveal_port(order, source, target, now_seconds),
        });
        if let Some(found) = plan.transpose()
            && findings.send((order.clone(), found)).is_err()
        {
            // The service is gone.
            return;
        }
    }
}
