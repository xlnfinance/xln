//! Copies the final Source ratio of a disputed cross-chain swap to the Target registry, for the Entities of this Runtime.
//! The user must be online for it. No watchtower does it instead: one that may act in a dispute can agree with the Hub
//! and give the user's money away. TS `registration/reveal-carrier`, and the reasons in `extensions/cross-j/deadlines.ts`.
//!
//! It is no part of any transition. The committed Target dispute says when to look and the two registry slots say what
//! is left to do, so nothing goes through a frame or the WAL and a restart loses nothing.
//!
//! An empty Target slot pays nothing, so the end of a dispute waits for its swaps. INVARIANTS:
//! - "Settled" is a fact and never taken back. The Source chain has a final block after its window, so a later raise pays
//!   the hub nothing there (ClauseEvaluator.applyPull reads the slot at the end of the window). The copy is in a final
//!   Target block, and a slot never falls (HashLadderRegistry.registerReveal).
//! - The end is not asked for before that (`hold_ends`), so it enters no batch and holds nothing else. An Entity has one
//!   batch in flight, and an answer in another dispute has a deadline of its own.
//! - Only the side that is paid waits, and only with this dispute.
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread::{Builder, JoinHandle};

use serde_json::json;
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::RevealCarry;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::{Address, HashLadderRegistration, HashLadderWitness, JSubmitError, Word};
use crate::j_watcher::{
    HASH_LADDER_REVEAL_REGISTERED_TOPIC, HttpJsonRpc, JWatcherError, JsonRpc, RpcLog,
    decode_static_words, safe_u64, tron,
};

const SCAN_MS: u64 = 5_000;
const RETRY_MS: u64 = 30_000;

/// What a carrier reads from one chain: its latest block, or on TRON the latest solid one.
pub(crate) struct RevealRegistry {
    pub rpc: HttpJsonRpc,
    pub depository: Address,
    /// What the watcher of this chain waits for before it calls a block final.
    pub confirmation_depth: u64,
}

impl RevealRegistry {
    fn view(&self, signature: &str, words: &[Word]) -> Result<u64, JWatcherError> {
        // A call to the full node of TRON answers from the pending state, where anybody can show a reveal that no block
        // will ever hold.
        if self.rpc.tron_rpc_attested() {
            let to = hex(&self.depository);
            let parameter = hex(&words.concat());
            let value = tron::solid_word(&self.rpc, &to, &to, signature, &parameter[2..])?;
            return safe_u64(&value, "hashLadderSlot");
        }
        let data = [&Keccak256::digest(signature)[..4], &words.concat()].concat();
        let call = json!({"to":hex(&self.depository), "data":hex(&data)});
        let value = self.rpc.call("eth_call", json!([call, "latest"]))?;
        safe_u64(&value, "hashLadderSlot")
    }

    /// The highest ratio that a block holds, and a block that is not older than its raise: the ratio is read first.
    fn slot(&self, ladder_hash: Word) -> Result<(u64, u64), JWatcherError> {
        let any_time = [0xff; 32];
        let signature = "hashLadderReveals(bytes32,uint256)";
        let ratio = self.view(signature, &[ladder_hash, any_time])?;
        let block = self.view("hashLadderRevealBlock(bytes32)", &[ladder_hash])?;
        Ok((ratio, block))
    }

    /// On TRON the client answers with the solidified block.
    fn final_height(&self) -> Result<Option<u64>, JWatcherError> {
        let head = self.rpc.call("eth_blockNumber", json!([]))?;
        Ok(safe_u64(&head, "revealHead")?.checked_sub(self.confirmation_depth))
    }

    /// By the clock of the chain: this machine may be right while its node is days behind and still answers zero.
    fn is_over(&self, source_end: u64) -> Result<bool, JWatcherError> {
        let Some(height) = self.final_height()? else {
            return Ok(false);
        };
        let place = json!([format!("0x{height:x}"), false]);
        let block = self.rpc.call("eth_getBlockByNumber", place)?;
        Ok(safe_u64(&block["timestamp"], "revealClock")? > source_end)
    }

    /// The slot keeps a ratio, and the event in the block that raised it keeps the witness.
    fn highest_reveal(
        &self,
        ladder_hash: Word,
        block: u64,
    ) -> Result<HashLadderWitness, JWatcherError> {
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

    /// Whether this transaction may still raise the slot that `view` reads: no block holds it, or on TRON no solid one.
    /// Native TRON reports the block of a pending one as "0x".
    fn is_on_its_way(&self, hash: &Word) -> Result<bool, JWatcherError> {
        let call = json!([hex(hash)]);
        let transaction = self.rpc.call("eth_getTransactionByHash", call)?;
        let block = safe_u64(&transaction["blockNumber"], "revealBlock").unwrap_or(0);
        let is_solid =
            !self.rpc.tron_rpc_attested() || self.final_height()?.is_some_and(|last| block <= last);
        Ok(transaction.is_object() && (block == 0 || !is_solid))
    }
}

/// What one look says about a slot.
enum Look {
    /// Nothing is left to copy, for good.
    Settled,
    /// The Source window or the copy is not in a final block yet.
    Unconfirmed,
    /// To send to the Target registry.
    Copy(Box<HashLadderRegistration>),
    /// No chain takes this proof, so it can never be copied and does not hold the other swaps of the dispute.
    Refused(String),
}

/// The registry of every chain runs this check and has no other reason to refuse, so a proof that fails here never lands.
fn check_opens(registration: &HashLadderRegistration) -> Result<u64, String> {
    let witness = &registration.witness;
    let binary = xln_rscore_engine::encode_hash_ladder_binary(
        witness.fill_ratio,
        &witness.full_secret,
        &witness.reveals,
    );
    xln_rscore_engine::verify_hash_ladder_binary(
        &hex(&registration.full_hash),
        &hex(&registration.partial_root),
        &hex(&binary),
    )
}

/// The two slots are the whole evidence, so a restart or a chain reorganization needs no bookkeeping.
fn plan_carry(
    carry: &RevealCarry,
    source_end: u64,
    sent: Option<Word>,
    source: &RevealRegistry,
    target: &RevealRegistry,
) -> Result<Look, JWatcherError> {
    let ladder_hash = carry.ladder_hash();
    // The clock first, so that the ratio read after it holds every raise that counts.
    let is_over = source.is_over(source_end)?;
    let (ratio, block) = source.slot(ladder_hash)?;
    let (copied, copied_at) = target.slot(ladder_hash)?;
    if ratio <= copied {
        let is_final = || Ok(target.final_height()?.is_some_and(|last| copied_at <= last));
        let stands = is_over && (ratio == 0 || is_final()?);
        return Ok(match stands {
            true => Look::Settled,
            false => Look::Unconfirmed,
        });
    }
    // A copy that still waits for a block is not paid for again.
    if let Some(hash) = sent
        && target.is_on_its_way(&hash)?
    {
        return Ok(Look::Unconfirmed);
    }
    let registration = HashLadderRegistration {
        full_hash: carry.full_hash,
        partial_root: carry.partial_root,
        witness: source.highest_reveal(ladder_hash, block)?,
    };
    Ok(match check_opens(&registration) {
        Ok(_) => Look::Copy(Box::new(registration)),
        // Until its window is over the hub may still show a better proof.
        Err(_) if !is_over => Look::Unconfirmed,
        Err(reason) => Look::Refused(reason),
    })
}

type Finding = (RevealCarry, Result<Look, JWatcherError>);

struct Attempt {
    started_at: u64,
    /// The last transaction for this slot.
    sent: Option<Word>,
}

pub(crate) struct RevealCarrier {
    scanned_at: Option<u64>,
    /// The last attempt for every slot that is still due.
    attempts: BTreeMap<RevealCarry, Attempt>,
    /// The slots of which nothing is left to copy, for good. A new process has to look first.
    settled: BTreeSet<RevealCarry>,
    held_at: Option<u64>,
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
            settled: BTreeSet::new(),
            held_at: None,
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

    /// Whether the held ends are older than five seconds. No clause can pay before the Source window has been over for a
    /// day, so a new dispute is seen in time.
    pub(crate) fn starts_hold(&mut self, now_ms: u64) -> bool {
        let waits = self.held_at.is_some_and(|at| now_ms.abs_diff(at) < SCAN_MS);
        if !waits {
            self.held_at = Some(now_ms);
        }
        !waits
    }

    /// Starts to read each due slot that was not tried for half a minute. Each has the end of its Source window.
    pub(crate) fn scan(
        &mut self,
        due: BTreeMap<RevealCarry, u64>,
        now_ms: u64,
        connect: impl Fn(&str) -> Result<RevealRegistry, JSubmitError>,
    ) {
        self.attempts.retain(|carry, _| due.contains_key(carry));
        self.settled.retain(|carry| due.contains_key(carry));
        self.readers.retain(|_, reader| !reader.is_finished());
        let mut work = BTreeMap::<_, Vec<_>>::new();
        for (carry, source_end) in due {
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
            work.entry(chains)
                .or_default()
                .push((carry, source_end, sent));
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

    /// Whether the end of the Target dispute may leave as far as this slot goes.
    pub(crate) fn is_settled(&self, carry: &RevealCarry) -> bool {
        self.settled.contains(carry)
    }

    /// The next reveal to send.
    pub(crate) fn next_finding(&mut self) -> Option<(RevealCarry, HashLadderRegistration)> {
        while let Ok((carry, found)) = self.findings.1.try_recv() {
            match found {
                Ok(Look::Settled) => {
                    self.settled.insert(carry);
                }
                Ok(Look::Refused(reason)) => {
                    log("REFUSED", &carry, reason);
                    self.settled.insert(carry);
                }
                Ok(Look::Unconfirmed) => {}
                Ok(Look::Copy(registration)) => return Some((carry, *registration)),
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

fn read(
    carries: &[(RevealCarry, u64, Option<Word>)],
    source: &RevealRegistry,
    target: &RevealRegistry,
    findings: &SyncSender<Finding>,
) {
    for (carry, source_end, sent) in carries {
        let found = plan_carry(carry, *source_end, *sent, source, target);
        if findings.send((carry.clone(), found)).is_err() {
            // The service is gone.
            return;
        }
    }
}
