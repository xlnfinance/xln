//! Copies the final Source ratio of a disputed cross-chain swap to the Target registry, for the Entities of this Runtime.
//! The user must be online for it. No watchtower does it instead: one that may act in a dispute can agree with the Hub
//! and give the user's money away. TS `registration/reveal-carrier`, and the reasons in `extensions/cross-j/deadlines.ts`.
//!
//! It is no part of any transition. The committed Target dispute says when to look and the two registry slots say what
//! is left to do, so nothing goes through a frame or the WAL and a restart loses nothing.
//!
//! An empty Target slot pays nothing, so the end of a dispute waits for its swaps. INVARIANTS:
//! - There is one question, `awaits_fill`: may the fill of this claim still be missing on Target? It is asked for a
//!   claim, which has the window of its own dispute, and never for a slot, which claims with other windows can share.
//! - Before the Source window of the claim is over the answer is no. A Target Pull pays a day later at the earliest
//!   (ClauseEvaluator.applyPull), and a state without one may close at once.
//! - An end that reads a Target Pull is never broadcast before that later day: it can wait in the draft, but it has its
//!   first second (`submit_not_before_timestamp`), and `next_broadcast` leaves it there until then. So none can be on its
//!   way when the window closes.
//! - After it the answer is yes until one look found the fill final: a final Source block of that time shows no higher
//!   ratio than a final Target block. That is a fact about every window before that Source block and never taken back. A
//!   later raise pays the hub nothing there, and a slot never falls (HashLadderRegistry.registerReveal).
//! - No news is no permission: neither a chain that cannot be read, nor a new process, nor a wake that does not name the
//!   end.
//! - Every door asks it: the wake (`hold_ends`), the person and the board (`assert_ends_may_be_asked`), and every
//!   signature and broadcast (`awaited_reveal`). Two ends can still reach a batch and hold it: one that a wake named,
//!   a board approved or a batch took before the window was over, and one that a new process finds there. The person
//!   can sign again.
//! - Only the side that is paid waits, and only with this dispute.
//! - SEND ON ANY EVIDENCE, SETTLE ONLY ON FINAL EVIDENCE. One address can stand for several nodes, and one of them can be
//!   behind. A copy that was not needed costs a fee, so a ratio that any node shows is enough to send it, and no failed
//!   read of a final block stops that. An end that goes too early costs the fill, so the answer changes only by ratios
//!   that belong to a final block whose own time is known: EVM reads the slot in that block, and the solidity node of
//!   TRON, which takes no block, names the one it answered from.
//! - A route without a hub never enters a State (TS `route-shape.ts`). Here it holds every end of its Entity, and in
//!   TypeScript the look at it throws.
//! - One process does not pay again for a copy that may still land. A new one may, for one more fee.
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread::{Builder, JoinHandle};

use serde_json::json;
use sha3::{Digest, Keccak256};
use xln_rscore_engine::cross_j_route::carry_after;
use xln_rscore_entity_kernel::RevealCarry;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::{Address, HashLadderRegistration, HashLadderWitness, JSubmitError, Word};
use crate::j_watcher::{
    HASH_LADDER_REVEAL_REGISTERED_TOPIC, HttpJsonRpc, JWatcherError, JsonRpc, RpcLog,
    decode_static_words, safe_u64,
    tron::{self, NamedBlock},
};

const SCAN_MS: u64 = 5_000;
const RETRY_MS: u64 = 30_000;

/// What a carrier reads from one chain.
pub(crate) struct RevealRegistry {
    pub rpc: HttpJsonRpc,
    pub depository: Address,
    /// What the watcher of this chain waits for before it calls a block final.
    pub confirmation_depth: u64,
}

impl RevealRegistry {
    /// EVM answers from this block. TRON takes none and names the last solid block of that node.
    fn view(
        &self,
        signature: &str,
        words: &[Word],
        at: &str,
    ) -> Result<(u64, Option<NamedBlock>), JWatcherError> {
        // A call to the full node of TRON answers from the pending state, where anybody can show a reveal that no block
        // will ever hold.
        if self.rpc.tron_rpc_attested() {
            let to = hex(&self.depository);
            let parameter = hex(&words.concat());
            let (value, block) = tron::solid_word(&self.rpc, &to, &to, signature, &parameter[2..])?;
            return Ok((safe_u64(&value, "hashLadderSlot")?, block));
        }
        let data = [&Keccak256::digest(signature)[..4], &words.concat()].concat();
        let call = json!({"to":hex(&self.depository), "data":hex(&data)});
        let value = self.rpc.call("eth_call", json!([call, at]))?;
        Ok((safe_u64(&value, "hashLadderSlot")?, None))
    }

    fn slot(&self, ladder_hash: Word, at: &str) -> Result<Slot, JWatcherError> {
        let any_time = [0xff; 32];
        let signature = "hashLadderReveals(bytes32,uint256)";
        let (ratio, named) = self.view(signature, &[ladder_hash, any_time], at)?;
        let (block, _) = self.view("hashLadderRevealBlock(bytes32)", &[ladder_hash], at)?;
        Ok(Slot {
            ratio,
            block,
            named,
        })
    }

    /// A slot in a final block, and the time of that block. The clock of this machine says nothing about what a node has
    /// seen.
    fn final_slot(&self, ladder_hash: Word) -> Result<FinalSlot, JWatcherError> {
        let Some(head) = self.final_height()? else {
            return Ok(FinalSlot::default());
        };
        let slot = self.slot(ladder_hash, &format!("0x{head:x}"))?;
        if self.rpc.tron_rpc_attested() && slot.named.is_none() {
            return Err(JWatcherError::RpcResponse("REVEAL_CALL_BLOCK".into()));
        }
        let height = slot.named.map_or(head, |block| block.height(head));
        let at = json!([format!("0x{height:x}"), false]);
        let header = self.rpc.call("eth_getBlockByNumber", at)?;
        if slot
            .named
            .is_some_and(|block| !block.is_hash(&header["hash"]))
        {
            let text = format!("REVEAL_BLOCK_UNKNOWN:{height}");
            return Err(JWatcherError::RpcResponse(text));
        }
        let time = safe_u64(&header["timestamp"], "revealClock")?;
        Ok(FinalSlot { slot, height, time })
    }

    /// On TRON `HttpJsonRpc::call` asks the solidity node for this one, and `for_committed_j` takes no depth but 0.
    fn final_height(&self) -> Result<Option<u64>, JWatcherError> {
        let head = self.rpc.call("eth_blockNumber", json!([]))?;
        Ok(safe_u64(&head, "revealHead")?.checked_sub(self.confirmation_depth))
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

    /// Whether this transaction may still raise the slot: no block holds it, or none that is final. Native TRON reports
    /// the block of a pending one as "0x". An expired one ends the wait: with its next block the node checks every
    /// pending transaction again, drops that one, and answers null.
    fn is_on_its_way(&self, hash: &Word, shown: &Slot) -> Result<bool, JWatcherError> {
        let call = json!([hex(hash)]);
        let transaction = self.rpc.call("eth_getTransactionByHash", call)?;
        let block = safe_u64(&transaction["blockNumber"], "revealBlock").unwrap_or(0);
        if !transaction.is_object() || block == 0 {
            return Ok(transaction.is_object());
        }
        let last = match shown.named {
            Some(named) => Some(named.height(block)),
            None => self.final_height()?,
        };
        Ok(last.is_none_or(|last| block > last))
    }
}

/// The highest ratio, the block of that raise, and on TRON the block that the answer belongs to.
#[derive(Default)]
struct Slot {
    ratio: u64,
    block: u64,
    named: Option<NamedBlock>,
}

#[derive(Default)]
struct FinalSlot {
    slot: Slot,
    height: u64,
    time: u64,
}

/// For which Source windows nothing is missing on Target, and the final Source ratio with the time of its block.
#[derive(Default)]
struct Settled {
    until: u64,
    time: u64,
    ratio: u64,
}

/// What one look says about a slot. The two decisions do not wait for each other: neither a failed read nor a failed copy
/// takes the other away.
struct Look {
    /// Nothing is missing on Target for every Source window that ended before this second.
    settled_until: u64,
    /// To send to the Target registry.
    copy: Option<Box<HashLadderRegistration>>,
    problem: Option<String>,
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

fn settled(
    ladder_hash: Word,
    source: &RevealRegistry,
    target: &RevealRegistry,
) -> Result<Settled, JWatcherError> {
    let FinalSlot { slot, time, .. } = source.final_slot(ladder_hash)?;
    let ratio = slot.ratio;
    let is_paid = ratio == 0 || {
        let copy = target.final_slot(ladder_hash)?;
        ratio <= copy.slot.ratio && copy.slot.block <= copy.height
    };
    let until = if is_paid { time } else { 0 };
    Ok(Settled { until, time, ratio })
}

/// Copies the ratio that a node of Source shows, if a node of Target does not show it. The two slots are the whole
/// evidence, so a restart or a chain reorganization needs no bookkeeping.
fn plan_copy(
    carry: &RevealCarry,
    sent: Option<Word>,
    source: &RevealRegistry,
    target: &RevealRegistry,
) -> Result<Option<HashLadderRegistration>, JWatcherError> {
    let ladder_hash = carry.ladder_hash();
    let Slot { ratio, block, .. } = source.slot(ladder_hash, "latest")?;
    if ratio == 0 {
        return Ok(None);
    }
    let copy = target.slot(ladder_hash, "latest")?;
    if ratio <= copy.ratio {
        return Ok(None);
    }
    if let Some(hash) = sent
        && target.is_on_its_way(&hash, &copy)?
    {
        return Ok(None);
    }
    Ok(Some(HashLadderRegistration {
        full_hash: carry.full_hash,
        partial_root: carry.partial_root,
        witness: source.highest_reveal(ladder_hash, block)?,
    }))
}

fn look(
    carry: &RevealCarry,
    sent: Option<Word>,
    source: &RevealRegistry,
    target: &RevealRegistry,
) -> Look {
    let (settled, mut problem) = match settled(carry.ladder_hash(), source, target) {
        Ok(settled) => (settled, None),
        Err(error) => (Settled::default(), Some(error.to_string())),
    };
    let mut settled_until = settled.until;
    let mut copy = None;
    match plan_copy(carry, sent, source, target) {
        Ok(None) => {}
        Ok(Some(registration)) => match check_opens(&registration) {
            Ok(_) => copy = Some(Box::new(registration)),
            // No chain takes this proof, so it can never be copied and does not hold the other swaps of the dispute.
            Err(reason) => {
                if u64::from(registration.witness.fill_ratio) == settled.ratio {
                    settled_until = settled.time;
                }
                problem = Some(format!("REFUSED:{reason}"));
            }
        },
        Err(error) => problem = Some(error.to_string()),
    }
    Look {
        settled_until,
        copy,
        problem,
    }
}

type Finding = (RevealCarry, Look);

struct Attempt {
    started_at: u64,
    /// The last transaction for this slot.
    sent: Option<Word>,
}

pub(crate) struct RevealCarrier {
    scanned_at: Option<u64>,
    /// The last attempt for every slot that is still due.
    attempts: BTreeMap<RevealCarry, Attempt>,
    /// For which Source windows nothing is missing on Target: all that ended before this second.
    settled: BTreeMap<RevealCarry, u64>,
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
            settled: BTreeMap::new(),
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

    /// Starts to read each due slot that was not tried for half a minute.
    pub(crate) fn scan(
        &mut self,
        due: BTreeSet<RevealCarry>,
        now_ms: u64,
        connect: impl Fn(&str) -> Result<RevealRegistry, JSubmitError>,
    ) {
        self.attempts.retain(|carry, _| due.contains(carry));
        self.settled.retain(|carry, _| due.contains(carry));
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

    /// The one question: may the fill of a claim on this slot still be missing on Target? The claim has the window of its
    /// own dispute. TS `awaitsFill`.
    pub(crate) fn awaits_fill(&self, carry: &RevealCarry, started_at: u64, now: u64) -> bool {
        let source_end = carry_after(started_at);
        now > source_end
            && self
                .settled
                .get(carry)
                .is_none_or(|until| *until <= source_end)
    }

    fn settle(&mut self, carry: RevealCarry, until: u64) {
        let known = self.settled.entry(carry).or_default();
        *known = until.max(*known);
    }

    /// The next reveal to send.
    pub(crate) fn next_finding(&mut self) -> Option<(RevealCarry, HashLadderRegistration)> {
        while let Ok((carry, found)) = self.findings.1.try_recv() {
            self.settle(carry.clone(), found.settled_until);
            if let Some(problem) = found.problem {
                log("RETRY_LATER", &carry, problem);
            }
            if let Some(registration) = found.copy {
                return Some((carry, *registration));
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
    carries: &[(RevealCarry, Option<Word>)],
    source: &RevealRegistry,
    target: &RevealRegistry,
    findings: &SyncSender<Finding>,
) {
    for (carry, sent) in carries {
        let found = look(carry, *sent, source, target);
        if findings.send((carry.clone(), found)).is_err() {
            // The service is gone.
            return;
        }
    }
}
