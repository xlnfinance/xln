//! Copies the final Source ratio of a disputed cross-chain swap to the Target registry, for the Entities of this Runtime.
//! The user must be online for it. No watchtower does it instead: one that may act in a dispute can agree with the Hub
//! and give the user's money away. TS `registration/reveal-carrier`, and the reasons in `extensions/cross-j/deadlines.ts`.
//!
//! It is no part of any transition. The committed Target dispute says when to look and the two registry slots say what
//! is left to do, so nothing goes through a frame or the WAL and a restart loses nothing. A failure belongs to one swap
//! and only delays it.
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread::{Builder, JoinHandle};
use std::time::Duration;

use serde_json::json;
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::RevealCarry;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::{Address, HashLadderRegistration, HashLadderWitness, JSubmitError, Word};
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
    fn view(&self, signature: &str, words: &[Word]) -> Result<u64, JWatcherError> {
        let data = [&Keccak256::digest(signature)[..4], &words.concat()].concat();
        let call = json!({"to":hex(&self.depository), "data":hex(&data)});
        let value = self.rpc.call("eth_call", json!([call, "latest"]))?;
        safe_u64(&value, "hashLadderSlot")
    }

    fn fill_ratio(&self, ladder_hash: Word) -> Result<u64, JWatcherError> {
        let any_time = [0xff; 32];
        let signature = "hashLadderReveals(bytes32,uint256)";
        self.view(signature, &[ladder_hash, any_time])
    }

    /// The slot keeps a ratio, and the event in the block that raised it keeps the witness.
    fn highest_reveal(&self, ladder_hash: Word) -> Result<HashLadderWitness, JWatcherError> {
        let block = self.view("hashLadderRevealBlock(bytes32)", &[ladder_hash])?;
        let ladder_hash = hex(&ladder_hash);
        let logs = self.rpc.call(
            "eth_getLogs",
            json!([{"address":hex(&self.depository),
                "topics":[HASH_LADDER_REVEAL_REGISTERED_TOPIC, ladder_hash],
                "fromBlock":format!("0x{block:x}"), "toBlock":format!("0x{block:x}")}]),
        )?;
        let logs: Vec<RpcLog> = serde_json::from_value(logs)
            .map_err(|error| JWatcherError::RpcResponse(error.to_string()))?;
        logs.iter()
            .map(|log| Ok(decode_static_words(log, 1, 7)?.hash_ladder_reveal()?.1))
            .collect::<Result<Vec<_>, JWatcherError>>()?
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

/// What is left to copy: `None`, or the registration to send to the Target registry. The two slots are the whole
/// evidence, so a restart or a chain reorganization needs no bookkeeping.
fn plan_carry(
    carry: &RevealCarry,
    source: &RevealRegistry,
    target: &RevealRegistry,
) -> Result<Option<HashLadderRegistration>, JWatcherError> {
    let ladder_hash = carry.ladder_hash();
    if source.fill_ratio(ladder_hash)? <= target.fill_ratio(ladder_hash)? {
        return Ok(None);
    }
    Ok(Some(HashLadderRegistration {
        full_hash: carry.full_hash,
        partial_root: carry.partial_root,
        witness: source.highest_reveal(ladder_hash)?,
    }))
}

type Finding = (RevealCarry, Result<HashLadderRegistration, JWatcherError>);

struct Attempt {
    started_at: u64,
    /// The last transaction for this slot.
    sent: Option<Word>,
}

pub(crate) struct RevealCarrier {
    scanned_at: Option<u64>,
    /// The last attempt for every slot that is still due.
    attempts: BTreeMap<RevealCarry, Attempt>,
    /// One for each pair of chains, so a chain that does not answer holds up only its own swaps.
    readers: BTreeMap<(String, String), JoinHandle<()>>,
    /// Without room for one: a reader goes on to its next slot only when the last finding was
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

    /// Whether five seconds went by since the last pass.
    pub(crate) fn starts_scan(&mut self, now_ms: u64) -> bool {
        let waits = self
            .scanned_at
            .is_some_and(|at| now_ms.abs_diff(at) < SCAN_MS);
        if !waits {
            self.scanned_at = Some(now_ms);
        }
        !waits
    }

    /// Starts to read each due slot that was not tried for half a minute.
    pub(crate) fn scan(
        &mut self,
        due: BTreeSet<RevealCarry>,
        now_ms: u64,
        connect: impl Fn(&str) -> Result<RevealRegistry, JSubmitError>,
    ) {
        self.attempts.retain(|carry, _| due.contains(carry));
        self.readers.retain(|_, reader| !reader.is_finished());
        let mut work = BTreeMap::<_, Vec<_>>::new();
        for carry in due {
            let chains = (carry.source.clone(), carry.target.clone());
            let last = self.attempts.get(&carry);
            if self.readers.contains_key(&chains)
                || last.is_some_and(|last| now_ms.abs_diff(last.started_at) < RETRY_MS)
            {
                continue;
            }
            let sent = last.and_then(|last| last.sent);
            let started_at = now_ms;
            self.attempts
                .insert(carry.clone(), Attempt { started_at, sent });
            work.entry(chains).or_default().push((carry, sent));
        }
        for (chains, carries) in work {
            let findings = self.findings.0.clone();
            let reader = connect(&chains.0).and_then(|source| {
                let target = connect(&chains.1)?;
                Builder::new()
                    .name("xln-reveal-reader".into())
                    .spawn(move || read(&carries, &source, &target, &findings))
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
    pub(crate) fn next_finding(&self) -> Option<(RevealCarry, HashLadderRegistration)> {
        while let Ok((carry, found)) = self.findings.1.try_recv() {
            match found {
                Ok(registration) => return Some((carry, registration)),
                Err(error) => log("RETRY_LATER", &carry, error),
            }
        }
        None
    }

    pub(crate) fn finish(&mut self, carry: &RevealCarry, sent: Result<Word, impl Display>) {
        match sent {
            Ok(hash) => {
                log("SENT", carry, hex(&hash));
                if let Some(attempt) = self.attempts.get_mut(carry) {
                    attempt.sent = Some(hash);
                }
            }
            Err(error) => log("RETRY_LATER", carry, error),
        }
    }
}

fn log(event: &str, carry: &RevealCarry, detail: impl Display) {
    let ladder_hash = hex(&carry.ladder_hash());
    eprintln!(
        "REVEAL_CARRIER_{event}:{}:{ladder_hash}:{detail}",
        carry.target
    );
}

/// A slot whose last transaction still waits for a block is not paid for again.
fn read(
    carries: &[(RevealCarry, Option<Word>)],
    source: &RevealRegistry,
    target: &RevealRegistry,
    findings: &SyncSender<Finding>,
) {
    for (carry, sent) in carries {
        let is_pending = sent.map_or(Ok(false), |hash| target.is_pending(&hash));
        let plan = is_pending.and_then(|is_pending| match is_pending {
            true => Ok(None),
            false => plan_carry(carry, source, target),
        });
        if let Some(found) = plan.transpose()
            && findings.send((carry.clone(), found)).is_err()
        {
            // The service is gone.
            return;
        }
    }
}
