//! What a carrier of reveals and its payer see of a chain, as the compiled `Depository` puts it.
use std::sync::OnceLock;

use ethabi::{Contract, Token};

use super::*;
use crate::j_submit::prepared_wire::decode_prepared_transaction;
use crate::j_submit::{HashLadderRegistration, HashLadderWitness, Word};

#[derive(Clone, Default)]
pub(super) struct RevealChain {
    /// By ladder: every raise and its block.
    slots: BTreeMap<Word, Vec<(HashLadderWitness, u64)>>,
    /// The transactions of the payer, by nonce.
    accepted: Vec<Word>,
    /// Those that no block holds yet.
    pending: Vec<(Word, HashLadderRegistration)>,
    is_stuck: bool,
    is_tron: bool,
    requests: usize,
    /// The time of every solid block, after all windows unless a test says otherwise. The others are after them.
    pub(super) time: Option<u64>,
    /// What a TRON node shows in its pending state instead of the slot.
    shown: BTreeMap<Word, u64>,
    /// How many of the last blocks a TRON node does not call solid yet.
    unsolid: u64,
    /// A call that names no block is answered by a node that is far behind.
    is_behind: bool,
    /// Only every second question for a header by its height finds the block.
    is_patchy: bool,
    is_missing: bool,
    /// The block of a raise comes from a later state than its ratio.
    is_moving: bool,
    /// This read of the newest state comes from a node that does not have the last raise.
    stale: Option<&'static str>,
    /// The two calls of a TRON look come from two nodes, the second one a block back.
    is_split: bool,
}

impl FakeRpcServer {
    pub(crate) fn on_chain(chain_id: u64) -> Self {
        let server = Self::idle();
        server.mutate(|chain| chain.chain_id = chain_id);
        server
    }

    /// One block in which somebody registers these reveals.
    pub(crate) fn register(&self, registrations: &[HashLadderRegistration]) {
        self.mutate(|chain| {
            let transaction = Keccak256::digest(chain.head.to_be_bytes()).into();
            execute(chain, transaction, registrations);
        });
    }

    pub(crate) fn highest_reveal(&self, ladder_hash: Word) -> Option<HashLadderWitness> {
        self.mutate(|chain| Some(chain.reveals.slots.get(&ladder_hash)?.last()?.0.clone()))
    }

    pub(crate) fn transactions(&self) -> usize {
        self.mutate(|chain| chain.reveals.accepted.len())
    }

    pub(crate) fn requests(&self) -> usize {
        self.mutate(|chain| chain.reveals.requests)
    }

    /// Accepted transactions stay out of the blocks until the chain is released.
    pub(crate) fn hold_blocks(&self) {
        self.mutate(|chain| chain.reveals.is_stuck = true);
    }

    pub(crate) fn release_blocks(&self) {
        self.mutate(|chain| {
            chain.reveals.is_stuck = false;
            for (transaction, registration) in std::mem::take(&mut chain.reveals.pending) {
                execute(chain, transaction, &[registration]);
            }
        });
    }

    pub(crate) fn on_tron(chain_id: u64) -> Self {
        let server = Self::on_chain(chain_id);
        server.mutate(|chain| chain.reveals.is_tron = true);
        server
    }

    /// Somebody keeps a reveal pending that no block will hold.
    pub(crate) fn show_pending(&self, ladder_hash: Word, ratio: u64) {
        self.mutate(|chain| chain.reveals.shown.insert(ladder_hash, ratio));
    }

    /// The transaction of the last block, and how many blocks are not solid yet.
    pub(crate) fn set_unsolid(&self, blocks: u64) -> Word {
        self.mutate(|chain| {
            chain.reveals.unsolid = blocks;
            Keccak256::digest((chain.head - 1).to_be_bytes()).into()
        })
    }

    pub(crate) fn answer_calls_from_an_older_node(&self) {
        self.mutate(|chain| chain.reveals.is_behind = true);
    }

    pub(crate) fn miss_every_second_header(&self) {
        self.mutate(|chain| chain.reveals.is_patchy = true);
    }

    /// `read` is what the shared cases call it.
    pub(crate) fn answer_from_before_the_last_raise(&self, read: &str) {
        let stale = match read {
            "ratio" => "hashLadderReveals",
            "block" => "hashLadderRevealBlock",
            other => panic!("read {other}"),
        };
        self.mutate(|chain| chain.reveals.stale = Some(stale));
    }

    pub(crate) fn split_calls(&self) {
        self.mutate(|chain| chain.reveals.is_split = true);
    }

    pub(crate) fn move_between_calls(&self) {
        self.mutate(|chain| chain.reveals.is_moving = true);
    }

    pub(crate) fn set_time(&self, seconds: Option<u64>) {
        self.mutate(|chain| chain.reveals.time = seconds);
    }

    /// Another branch of the chain, in which nobody registered anything.
    pub(crate) fn reorganize(&self) {
        self.mutate(|chain| {
            chain.reveals.slots.clear();
            chain.reveals.accepted.clear();
            chain.receipts.clear();
        });
    }
}

fn depository() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        let artifact: Value = serde_json::from_str(include_str!(
            "../../../../../../frontend/static/contracts/Depository.json"
        ))
        .expect("artifact");
        Contract::load(artifact["abi"].to_string().as_bytes()).expect("ABI")
    })
}

/// The arguments of a call to this function, or `None` for another one.
fn arguments(name: &str, data: &[u8]) -> Option<Vec<Token>> {
    let function = depository().function(name).expect("compiled function");
    let input = data.strip_prefix(&function.short_signature())?;
    Some(function.decode_input(input).expect("canonical arguments"))
}

fn word(token: &Token) -> Word {
    let bytes = token.clone().into_fixed_bytes().expect("bytes32");
    bytes.try_into().expect("32 bytes")
}

fn number(token: &Token) -> u64 {
    token.clone().into_uint().expect("uint").as_u64()
}

fn registration(data: &[u8]) -> Option<HashLadderRegistration> {
    let tokens = arguments("registerHashLadderReveal", data)?;
    let [Token::Tuple(fields)] = &tokens[..] else {
        panic!("one registration: {tokens:?}");
    };
    let [full_hash, partial_root, Token::Tuple(witness)] = &fields[..] else {
        panic!("registration: {fields:?}");
    };
    let [fill_ratio, full_secret, Token::FixedArray(reveals)] = &witness[..] else {
        panic!("witness: {witness:?}");
    };
    Some(HashLadderRegistration {
        full_hash: word(full_hash),
        partial_root: word(partial_root),
        witness: HashLadderWitness {
            fill_ratio: number(fill_ratio).try_into().expect("uint16"),
            full_secret: word(full_secret),
            reveals: [0, 1, 2, 3].map(|digit| word(&reveals[digit])),
        },
    })
}

fn slot_of(chain: &FakeChain, ladder_hash: Word, at: u64) -> (u64, u64) {
    let raises = chain.reveals.slots.get(&ladder_hash);
    let highest = raises.and_then(|raises| raises.iter().rfind(|(_, block)| *block <= at));
    highest.map_or((0, 0), |(witness, block)| {
        (witness.fill_ratio.into(), *block)
    })
}

/// The highest ratio wins, and only a raise leaves an event.
fn execute(chain: &mut FakeChain, transaction: Word, registrations: &[HashLadderRegistration]) {
    let block = chain.head + 1;
    let mut logs = Vec::new();
    for registration in registrations {
        let ladder_hash = registration.ladder_hash();
        let witness = &registration.witness;
        let ratio = u64::from(witness.fill_ratio);
        if ratio <= slot_of(chain, ladder_hash, block).0 {
            continue;
        }
        chain
            .reveals
            .slots
            .entry(ladder_hash)
            .or_default()
            .push((witness.clone(), block));
        let event = depository().event("HashLadderRevealRegistered");
        let topic = event.expect("compiled event").signature();
        let topics = [topic.as_bytes(), &ladder_hash[..]].map(hex_text);
        let bytes32 = |word: &Word| Token::FixedBytes(word.to_vec());
        // Any second will do: the carrier reads the ratio and the witness.
        let raised_at = block + 1;
        let data = ethabi::encode(&[
            Token::Uint(raised_at.into()),
            Token::Uint(ratio.into()),
            bytes32(&witness.full_secret),
            Token::FixedArray(witness.reveals.iter().map(bytes32).collect()),
        ]);
        logs.push((topics.to_vec(), data));
    }
    mine(chain, transaction, &logs);
}

fn hex_text(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

fn transaction_hash(params: &Value) -> Word {
    let text = params[0].as_str().expect("transaction hash");
    let bytes = hex::decode(text.trim_start_matches("0x")).expect("hash hex");
    bytes.try_into().expect("32 bytes")
}

fn block_at(chain: &FakeChain, height: u64) -> Option<Value> {
    let mut block = chain.blocks.get(&height)?.clone();
    if chain.reveals.is_tron {
        // The first eight bytes of a TRON block id are its height.
        let hash = block["hash"].as_str().expect("hash")[18..].to_string();
        block["hash"] = json!(format!("0x{height:016x}{hash}"));
    }
    let older = u64::from(chain.reveals.is_tron && chain.reveals.is_behind);
    let is_solid = height + chain.reveals.unsolid + older <= chain.head;
    let time = chain.reveals.time.filter(|_| is_solid);
    let time = time.unwrap_or(u32::MAX.into());
    block["timestamp"] = json!(format!("0x{time:x}"));
    Some(block)
}

/// The solidity node of TRON reads the blocks and never the pending state.
pub(super) fn solidity_answer(chain: &mut FakeChain, request: &Value) -> Value {
    let solid = chain.head - chain.reveals.unsolid;
    let Some(selector) = request["function_selector"].as_str() else {
        let block = block_at(chain, solid).expect("solid block");
        let id = block["hash"].as_str().expect("hash");
        let seconds = safe_u64(&block["timestamp"], "time").expect("time");
        let raw = json!({"number":solid, "timestamp":seconds * 1_000});
        return json!({"blockID":&id[2..], "block_header":{"raw_data":raw}});
    };
    let to = chain.depository.trim_start_matches("0x");
    // Another node behind the same address, one block back.
    let is_block = selector == "hashLadderRevealBlock(bytes32)";
    let solid =
        solid - u64::from(chain.reveals.is_behind) - u64::from(is_block && chain.reveals.is_split);
    assert_eq!(request["contract_address"], format!("41{to}"));
    let parameter = request["parameter"].as_str().expect("parameter");
    let ladder: Word = hex::decode(&parameter[..64])
        .expect("ladder hash")
        .try_into()
        .expect("32 bytes");
    let (ratio, block) = slot_of(chain, ladder, solid);
    let value = match selector {
        "hashLadderReveals(bytes32,uint256)" => ratio,
        "hashLadderRevealBlock(bytes32)" => block + u64::from(chain.reveals.is_moving),
        other => panic!("selector {other}"),
    };
    // The call is a transaction on top of the state that it read.
    let block = block_at(chain, solid).expect("solid block");
    let id = block["hash"].as_str().expect("hash");
    let raw = json!({"ref_block_bytes":&id[14..18], "ref_block_hash":&id[18..34]});
    json!({"result":{"result":true}, "constant_result":[format!("{value:064x}")],
        "transaction":{"raw_data":raw}})
}

/// The answer to a request that the watcher itself never makes.
pub(super) fn answer(chain: &mut FakeChain, method: &str, params: &Value) -> Option<Value> {
    chain.reveals.requests += 1;
    let quantity = |value: u64| Some(json!(format!("0x{value:x}")));
    match method {
        "eth_getTransactionCount" => quantity(chain.reveals.accepted.len().try_into().ok()?),
        "eth_getBalance" | "eth_maxPriorityFeePerGas" => quantity(1),
        "eth_estimateGas" => quantity(100_000),
        "eth_getBlockByNumber" if params[0] == "latest" => {
            Some(json!({"baseFeePerGas":"0x1", "gasLimit":"0x1c9c380"}))
        }
        "eth_getBlockByNumber" => {
            let height = safe_u64(&params[0], "block").expect("block parameter");
            chain.reveals.is_missing ^= chain.reveals.is_patchy;
            if chain.reveals.is_missing {
                return Some(Value::Null);
            }
            block_at(chain, height)
        }
        "eth_call" => {
            let data = params[0]["data"].as_str().expect("call data");
            let data = hex::decode(data.trim_start_matches("0x")).expect("call hex");
            // Without a block another node behind the same address may answer.
            let at = safe_u64(&params[1], "block").unwrap_or(match chain.reveals.is_behind {
                true => 0,
                false => chain.head,
            });
            let slot = |name| {
                let tokens = arguments(name, &data)?;
                let ladder = word(&tokens[0]);
                Some(match chain.reveals.shown.get(&ladder) {
                    Some(ratio) => (*ratio, chain.head + 1),
                    None => {
                        let is_stale = params[1] == "latest" && chain.reveals.stale == Some(name);
                        let last = slot_of(chain, ladder, at);
                        match is_stale {
                            true => slot_of(chain, ladder, last.1.saturating_sub(1)),
                            false => last,
                        }
                    }
                })
            };
            let value = slot("hashLadderReveals").map(|(ratio, _)| ratio);
            let value = value.or_else(|| slot("hashLadderRevealBlock").map(|(_, block)| block));
            let answer = match value {
                Some(value) => ethabi::encode(&[Token::Uint(value.into())]),
                None => registration(&data).map(|_| Vec::new())?,
            };
            assert_eq!(params[0]["to"], chain.depository);
            Some(json!(hex_text(&answer)))
        }
        "eth_getLogs" => {
            let filter = &params[0];
            assert_eq!(filter["address"], chain.depository);
            let is_everywhere = filter["toBlock"] == "latest";
            let from = if is_everywhere {
                "0x0"
            } else {
                filter["toBlock"].as_str()?
            };
            assert_eq!(filter["fromBlock"], from);
            let receipts = chain.receipts.values();
            let logs = receipts.flat_map(|receipt| receipt["logs"].as_array().expect("logs"));
            let found = logs.filter(|log| {
                (is_everywhere || log["blockNumber"] == filter["fromBlock"])
                    && log["topics"] == filter["topics"]
            });
            Some(json!(found.collect::<Vec<_>>()))
        }
        "eth_getTransactionByHash" => {
            let hash = transaction_hash(params);
            if let Some(receipt) = chain.receipts.get(&hex_text(&hash)) {
                return Some(json!({"hash":params[0], "blockNumber":receipt["blockNumber"]}));
            }
            let is_pending = chain
                .reveals
                .pending
                .iter()
                .any(|(known, _)| *known == hash);
            Some(match is_pending {
                true => json!({"hash":params[0], "blockNumber":null}),
                false => Value::Null,
            })
        }
        "eth_sendRawTransaction" => {
            let raw = params[0].as_str().expect("raw transaction");
            let wire = decode_prepared_transaction(raw, false).expect("signed wire");
            let is_next = usize::try_from(wire.nonce) == Ok(chain.reveals.accepted.len());
            let reveal = registration(&wire.data);
            assert!(
                is_next || reveal.is_none(),
                "nonce of a reveal: {}",
                wire.nonce
            );
            if is_next {
                chain.reveals.accepted.push(wire.hash);
            }
            let reveal = reveal?;
            assert_eq!(wire.chain_id, Some(chain.chain_id));
            match chain.reveals.is_stuck {
                true => chain.reveals.pending.push((wire.hash, reveal)),
                false => execute(chain, wire.hash, &[reveal]),
            }
            Some(json!(hex_text(&wire.hash)))
        }
        _ => None,
    }
}
