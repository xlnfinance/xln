//! What a carrier of reveals and its payer see of a chain, as the compiled `Depository` puts it.
use std::sync::OnceLock;

use ethabi::{Contract, Token};

use super::*;
use crate::j_submit::prepared_wire::decode_prepared_transaction;
use crate::j_submit::{HashLadderRegistration, HashLadderWitness, Word};

#[derive(Clone, Default)]
pub(super) struct RevealChain {
    /// By ladder: the highest reveal and the block that raised it.
    slots: BTreeMap<Word, (HashLadderWitness, u64)>,
    /// The transactions of the payer, by nonce.
    accepted: Vec<Word>,
    /// Those that no block holds yet.
    pending: Vec<(Word, HashLadderRegistration)>,
    is_stuck: bool,
    requests: usize,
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
        self.mutate(|chain| Some(chain.reveals.slots.get(&ladder_hash)?.0.clone()))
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

fn slot_of(chain: &FakeChain, ladder_hash: Word) -> (u64, u64) {
    let highest = chain.reveals.slots.get(&ladder_hash);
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
        if ratio <= slot_of(chain, ladder_hash).0 {
            continue;
        }
        chain
            .reveals
            .slots
            .insert(ladder_hash, (witness.clone(), block));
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
        "eth_call" => {
            let data = params[0]["data"].as_str().expect("call data");
            let data = hex::decode(data.trim_start_matches("0x")).expect("call hex");
            let slot = |name| {
                let tokens = arguments(name, &data)?;
                Some(slot_of(chain, word(&tokens[0])))
            };
            let value = slot("hashLadderReveals").map(|(ratio, _)| ratio);
            let value = value.or_else(|| slot("hashLadderRevealBlock").map(|(_, block)| block));
            let answer = match value {
                Some(value) => ethabi::encode(&[Token::Uint(value.into())]),
                None => registration(&data).map(|_| Vec::new())?,
            };
            assert_eq!(params[0]["to"], chain.depository);
            assert_eq!(params[1], "latest");
            Some(json!(hex_text(&answer)))
        }
        "eth_getLogs" => {
            let filter = &params[0];
            assert_eq!(filter["address"], chain.depository);
            assert_eq!(filter["fromBlock"], filter["toBlock"]);
            let receipts = chain.receipts.values();
            let logs = receipts.flat_map(|receipt| receipt["logs"].as_array().expect("logs"));
            let found = logs.filter(|log| {
                log["blockNumber"] == filter["fromBlock"] && log["topics"] == filter["topics"]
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
