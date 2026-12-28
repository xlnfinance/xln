# XLNC full-node test network

For the contract-governed candidate, read [XLNC](xlnc.md). The commands below describe
the original fixed four-validator network. The candidate uses a distinct module and genesis.

## Owner decisions · 2026-12-19

- **Block cadence & gas rules:** 30 s blocks, `5,000,000` gas target, `10,000,000` gas limit consensus rule, and EIP-1559 base fee consensus rule.
- **Block gas-limit raise:** authorized by an on-chain **general contract vote** (at most `+5%` once per `525,600` blocks / 6 months), not validator-only header voting.
- **Fee floor & recipient:** validators keep priority-fee tips with a 1 gwei minimum tip floor (no consensus minimum base fee).
- **Post-quantum security:** `PostQuantumGuardian1271` (`ERC-1271` `XMSS-Keccak256` pure-hash today, with an `EIP-8051` `ML-DSA-65` precompile roadmap).

## Current specification · 2026-12-19

XLNC is an isolated EVM settlement network for XLN. It settles contracts,
disputes and batches. A wallet payment can finish inside the XLN runtime
without creating an EVM transaction. This experiment has zero capital
authorization. Keep its generated addresses out of the public wallet catalog. The XLN adapter only accepts literal loopback URLs on the five lab ports for this chain ID. A loopback address alone gives no proof of replay.

| Rule | Implementation | Evidence required |
| --- | --- | --- |
| Identity | Chain 391337, Cancun at genesis. Pin genesis, the QBFT module and the code hash of every deployed contract. | Match the local manifest against all four RPCs before accepting the stack. |
| Consensus | Four named validators, [Besu QBFT](https://docs.besu-eth.org/private-networks/how-to/configure/consensus/qbft), three commits. Minimum block period 30 s, initial round timeout 60 s. | While one validator is down, a signed transfer must commit. With two down a pending transfer must wait. Restore both and compare the pre-halt and post-commit roots on all four. |
| Execution | Exactly 10,000,000 gas per header, a 5,000,000 gas target, the [EIP-1559](https://eips.ethereum.org/EIPS/eip-1559) base fee, zero blob budget. | Rebuild the QBFT module. Header tests accept full blocks and reject overuse, a limit off by one or raised by 5%, a base fee off by one wei, a pinned fee market and nonzero blob usage or excess. |
| Membership | Only allowlisted peers on loopback. Every launcher selects FULL replay and FOREST storage. | Compare the observer's executed hash and state root with at least three distinct validator RPC identities at the same recent height. Refuse a stale head or changed validator set. |
| Foundation | The EntityRegistry constructor creates entity 1. B weights are in its board hash. Its treasury starts with 100 billion C and 100 billion D. | Verify the deployment receipt, single bootstrap event, expected board, articles, epoch, balances and two-way Depository binding before registering entity 2. |

The four validators must keep producing while wallets sleep. At least three
must be online. This lab uses one machine and four keys. It tests process
loss and recovery. An outage of the machine stops all four. QBFT header
voting governs validator membership. The Foundation board governs XLN.
Each fresh lab has a disposable 1/1 board. A permanent Foundation needs
an independently approved board and distinct signing devices.

### Gas budget · owner decision 2026-12-19

| Parameter | Value | Enforced by |
| --- | --- | --- |
| Block period | 30 s, 2,880 blocks a day | Genesis (QBFT) and the timestamp rule |
| Block gas limit | 10,000,000, in every header | Consensus: header rule in the XLNC client |
| Block gas target | 5,000,000 (limit / 2) | Consensus: base fee rule |
| Base fee | EIP-1559: unchanged at the target, at most 1/8 up or down per block, burned | Consensus: base fee rule |
| Genesis base fee | 1 gwei | Genesis |
| Minimum tip | 1 gwei, paid to the validator that proposed the block | Each validator's own setting |

The [stock target gas limit](https://docs.besu-eth.org/public-networks/reference/options#target-gas-limit)
lets every proposer move the limit by 1/1024 per block, and the stock
[QBFT validation rules](https://github.com/besu-eth/besu/blob/25.9.0/consensus/qbft/src/main/java/org/hyperledger/besu/consensus/qbft/QbftBlockHeaderValidationRulesetFactory.java)
never compare a header's base fee with its parent. The dedicated build
changes both, for proposal validation and for block import. A header with
any other gas limit, or with a base fee that EIP-1559 does not derive
from its parent, is invalid for every node. The client also refuses to
start on a genesis that pins the fee (`fixedBaseFee`, `zeroBaseFee`):
those keys do not change the genesis hash. In the
[lab](evidence/xlnc-20261219/gas-lab.json) a validator started with a
10,500,000 target proposed 10,009,764. The other three refused every
such block and produced all twelve blocks of the period themselves. The
same validator proposed again once it ran with the constitutional limit.

**Daily budget.** At the target XLNC executes 2,880 × 5,000,000 =
14.4 billion gas a day. Ethereum used 217.9 billion gas a day on average
from 2026-10-18 to 2026-12-17 (minimum 215.5, maximum 219.1;
[Etherscan daily gas used](https://etherscan.io/chart/gasused)). The XLNC
target is 6.6% of that, about 15 times lighter. The hard limit is 28.8
billion gas a day, 13.2%, about 7.6 times lighter. The limit bounds a
burst, not a day: every full block raises the base fee by 1/8, so one
hour of full blocks multiplies it by more than a million. A sender can
buy a few full blocks. Sustained load settles at the target.

**Fees.** The sender pays in the native coin. The base fee is burned.
The tip goes to the address of the validator that proposed the block.
There is no block reward. Genesis gives the whole supply of 1,000,000
coins to the deployer, so a fee has no market price on this network yet.
The base fee has no consensus floor above the 7 wei where integer
division stops lowering it; an idle chain reaches that in about 150
blocks. The 1 gwei minimum tip is what keeps an outsider from filling
blocks to the target for nothing. It is each validator's setting. A
validator can still fill its own blocks, and pays only the burn.

**Contract stack.** Every deployment of the current stack fits one
block. Measured in the lab: EntityRegistry 5,648,142 gas (56.5% of a
block), Depository 5,282,626 (52.8%), Account 5,223,637 (52.2%),
ClauseEvaluator 1,907,291 (19.1%), HankoVerifier 1,856,469 (18.6%),
DepositoryOps 1,634,567 (16.3%), HashLadderRegistry 326,764 (3.3%). The
three largest each exceed the target, so each raises the base fee for
the next block.

### Growth rule · owner decision 2026-12-19

The block gas limit is a constitutional constant. It may be raised by a
vote, at most once every 525,600 blocks (six months at 30 seconds) and
by at most 5% per vote. It is never lowered and never raised any other
way. From 10,000,000 the first vote can reach 10,500,000; doubling takes
at least 15 votes, seven and a half years.

The fixed-profile client accepts exactly 10,000,000 and has no raise path. For
the first 525,599 blocks that is the whole rule. The raise needs a client
release that every node adopts before block 525,600. Its header rule,
checked by every node from the parent header alone:

- at a height that 525,600 does not divide, the limit equals the parent's;
- at a height that 525,600 divides, the limit is at least the parent's
  and at most `floor(parent × 105 / 100)`.

That rule alone would let the one proposer of the boundary block raise
the limit. The **owner decision (2026-12-19)** selects a **general
contract vote** (not validator-only): a contract on XLNC records the
limit approved by governance. The client reads it from the parent state
at the boundary, as Besu reads a validator set from a contract. Every
node checks the same stored value, so the voters need not be validators.
The [contract profile](xlnc.md#execution-and-upgrades) implements this vote and parent-state
reader separately. A raise
that fails its vote leaves the limit unchanged until the next boundary,
six months later.

### Post-quantum security · owner decision 2026-12-19

XLNC adopts a phased post-quantum account-authentication path:

- **Today:** `PostQuantumGuardian1271` implements `ERC-1271` signature
  verification using pure-hash `XMSS-Keccak256` with no custom precompile.
- **Roadmap:** migrate verification to a native `EIP-8051` `ML-DSA-65`
  precompile once standardized and included in a scheduled client upgrade.

### Live test deployment

The hosted chain described here still runs the earlier genesis: 6,000,000
gas per block and a fixed 1 gwei base fee. Moving it to the current
specification is a chain reset with the new client build.

On 2026-12-17 the four full nodes on one testnet host produced a
[new chain](evidence/xlnc-20261217/testnet-30.json). Each had three peers.
Through height 28 all 27 block intervals were 30 seconds. A fresh start
took longer to form the first block. Verify network identity by genesis
and registry address. The older isolated 12-second run shares a chain ID
and has a different genesis. Never import its stack or keys here.

The first seven CREATEs and binding initialized the stack. The next
three CREATEs deployed test USDC, WETH and USDT, registered in this order.
One unit of each entered the Foundation reserve, with zero remaining
allowances. We verified all 19 registry and Depository logs through block
28 against their receipt roots. The [real header](evidence/xlnc-20261217/qbft-30-header.json)
has three signatures. In [Besu block hashing](https://github.com/besu-eth/besu/blob/25.9.0/consensus/common/src/main/java/org/hyperledger/besu/consensus/common/bft/BftBlockHashing.java)
the signing digest uses the actual round and empty commit list. The block
ID uses round zero and an empty commit list. Check both under the
configured chain ID. The local FULL node enforces membership.

Two [settlement transfers](evidence/xlnc-20261217/payments-30.json)
moved 0.10 mock USDC to the custody reserve at block 38 and 0.20
to the same recipient's collateral with a hub at block 39. All four
nodes agreed on 0.70 remaining in the Foundation reserve and 1.00
in total backing. The receipt reader verified 25 events through block 39.
A custody account credit requires a separate proof and a payment tag.
A live observer at head 59 certified block 47. In a separate ledger both
transfers survived restart without a tag and credited once each on signed
attribution. Replay left the [two-event balance](evidence/xlnc-20261217/credit-30.json)
at 300,000 minor units. The public guest service is still on a different stack.

The live client returned storage keys 1, 2, 3, 5 for a proof request in
the order 5, 3, 2, 1. The reader requests unique slots, matches evidence by
key, rejects omitted or repeated keys, and verifies each path under the
authenticated state root. The result keeps the order of the request.

### Foundation and validator operations

The deployed board remains a test 1/1. Its signer is independent of the
four block keys. The following is an earlier bonded-seat proposal for comparison.
The [current candidate](xlnc.md#from-the-founder-to-nine-operators) permits additions in groups,
uses offline operator keys and does not require a service bond.

1. Circulating C holders elect four operator Entities as the Foundation
   board. Enforce a CONTROL election for this authority. The existing
   governance cascade also permits other replacement classes.
2. Each operator's local runtime signs an appointment for its server
   key. Bind the stack, board epoch, operator, complete set, nonce and
   expiry. Never grant a server key the ability to move treasury assets,
   collect collateral or appoint its successor.
3. C stays liquid. Buying, selling or depositing C never changes the live
   QBFT set directly. Each seat has one vote and an independent service
   bond. Model 1,000 mock USDC per seat for the test network. Track each
   seat and term separately, including past terms with unresolved claims.
   The bond has no governance rights. Only the operator's approved refund
   address can receive it.
4. Change one seat at an epoch boundary, finalized by the old quorum.
   Require a funded, synced successor and proof of the new key before
   activation. Wait for its first finalized signature before another
   change. Release the old bond once, at least seven days after this
   signature and only when all applicable disputes have closed.

`operator-set.ts` checks a snapshot and signatures. It authorizes no
updates. Before enabling rotation, persist the election class for the
activated board, test every 3-of-4 signing combination, implement the
escrow and dispute accounting, and verify the first successor signature
against finalized consensus data. A list of four nested Entity IDs is
insufficient under the current Hanko verifier's slot-zero rule. The
deployed board cannot safely rotate the pinned client validator list.
Separate roles draw on [Ethereum validator keys](https://ethereum.org/developers/docs/consensus-mechanisms/pos/keys/)
and [Lido operator bonds](https://docs.lido.fi/staking-modules/csm/join-csm/).
The C election and rotation rules are XLNC design choices.

### The daily budget

The clock covers preflight, JVM start, peering, full replay, checking the
advancing tip, flush, exit and preparing the next local marker. Stop as
soon as verification succeeds. At 600 seconds fail closed. A forced kill
cannot pass. The marker tracks a database fingerprint to detect reuse of
a database advanced outside the run. It gives local evidence only.

| Command | What it proves |
| --- | --- |
| `anchor` | Initial full sync of a fresh observer. Record the head at shutdown. |
| `smoke` | Restart the same database and execute at least one missed block. Discard the lab after this test. |
| `cycle` | At least 24 h between starts, 23 h 50 min offline and 2,860 missed blocks. |
| `day` | At least 24 h offline, 2,880 missed blocks and 24 h of chain time. `targetGasDay` is true when every block was loaded and the mean reached the 5,000,000 target. |

For `day`, pin the block at anchor + 2,880 before the observer starts.
Compare its hash and state root with at least three validator RPCs and
the local FULL history, even if the head advanced while waiting. Report
the timestamp difference separately. The loaded run fails if this interval
exceeds 86,400 seconds. Waiting for more blocks can establish replay
capacity but cannot make up for a missed slot. Check the continuous
receipts over the same interval and the remaining tail.

At 30 seconds per block a day at the target is 14.4 billion gas, and a
day of full blocks would be 28.8 billion. Up to 20 more blocks arrive
during a ten-minute window. Replaying a target day inside that window
needs 24 million gas/s, or 30 million with 120 seconds reserved for
other work. These are requirements. Measure each target device.

**Measured replay, 2026-12-18 UTC.** In the [lab](evidence/xlnc-20261219/gas-lab.json)
a stopped full node missed 240 consecutive full blocks,
2.4 billion gas. After restart it executed them in 53.6
seconds, 44.8 million gas/s, and 65.7 seconds passed from process start
to the matching head, 12 of them for JVM start and peering. At that
rate a missed day at the target takes 5.4 minutes. A day of full
blocks would take 10.7 minutes, and the base fee makes such a day
unaffordable.

The limits of this number:

- It is a server: an 8-core x86 host shared with other services, the
  whole lab of four JVMs held to two cores and each JVM to a 768 MB heap.
  Another test run was using the host at the same time. No laptop or phone was measured.
- It is full replay of every transaction with FOREST storage. There is
  no snapshot or state sync.
- The load is repeated hashing in one contract. It writes no storage.
  Blocks that grow or touch a large state will replay slower. Also test
  large inputs, slow disks, interrupted sync and simultaneous exits.
- Replay time grows with time offline. A month at the target is 432
  billion gas, 2.7 hours at this rate. A node that was away that
  long needs a verified snapshot, which does not exist yet.

A 5 million gas dispute fills one target block and half of a full one.
Two fit a full block. Measure inclusion delay and dispute safety over
missed wake cycles.

A new device must execute from genesis. Initial join cost grows with chain
age. A missed window requires full recovery. Stop financial activity when
the local node is stale. The private peer list limits who can join. It
cannot prove what software a third party runs. Public wallet integration
must require the device's own verified full node. No light, SNAP or
trusted RPC alternative is provided here.

### Reproduce

Use a fresh private directory on an isolated host. Build with Temurin
21.0.13.1 and the pinned [binary distribution](https://github.com/besu-eth/besu/releases/download/25.9.0/besu-25.9.0.tar.gz)
and [source archive](https://codeload.github.com/besu-eth/besu/tar.gz/refs/tags/25.9.0).
This client version is limited to the private experiment. Build against
the project's current Solidity artifacts and TypeChain outputs.

```sh
export JAVA_HOME=/path/to/jdk-21
lab=$(mktemp -d)
bash ops/xlnc/client/build.sh besu-25.9.0.tar.gz source-25.9.0.tar.gz "$lab/client"
export XLNC_BESU_BIN="$lab/client/bin/besu"
bun run stand:status
bun run xlnc:prototype "$lab/short"
```

The gas rules have their own lab on the same one-second network. It
needs a Linux host and about ten minutes:

```sh
bun --no-env-file tools/xlnc/sync/gas-lab.ts "$lab/gas" 240
```

The short test accelerates the period to one second and the timeout to
two seconds. Inspect `evidence.json` and `deployment.json`. The [local
receipt](evidence/xlnc-20261217/quorum.json) includes the gas actually
spent and the block where the waiting transaction was committed.
In the earlier 12-second [Linux rehearsal](evidence/xlnc-20261217/loaded-smoke.json), the
observer stopped at height 13 and rejoined at 17. It replayed three full
missed blocks plus one new block in 11.831 seconds, including startup and
shutdown. This covers 36 seconds offline. It gives no day-scale estimate.

On a fresh, deployed 30-second test stack, use the following commands
with the same directory. The first two submit transactions once. Wait for
12 more blocks after the second payment before running the credit test.
When running the bundle on another machine, install the pinned native
dependencies for the target platform, including classic-level and secp256k1.
The credit test uses an isolated ledger, the local runtime and signed
tags from the test issuer. Its evidence window is 256 certified blocks.

```sh
bun --no-env-file tools/xlnc/reserve-payments/tokens.ts DIR
bun --no-env-file tools/xlnc/reserve-payments/reserve-payments.ts DIR
bun --no-env-file tools/xlnc/reserve-payments/credit.ts DIR
```

Keep all key files and databases private. Never copy the experiment's
signer into a wallet.

For a persistent lab run `bun --no-env-file tools/xlnc/devnet.ts init DIR`
once. In four separate processes run `bun --no-env-file tools/xlnc/devnet.ts
run DIR N` with N from 1 through 4. After the first block, run
`bun --no-env-file tools/xlnc/deploy.ts DIR` once. Start the fifth process
with `bun --no-env-file tools/xlnc/sync/catch-up.ts anchor DIR`, followed by
the chosen check using the same directory. Never run the observer in
the gap. The devnet uses RPC ports 19451–19455 and P2P ports 29451–29455.

For the economic network run `bun --no-env-file tools/xlnc/reserve-payments/tokens.ts DIR`
after deployment from a host with the native `secp256k1/bindings` dependency.
Verify signer nonce, genesis, deployment, mint receipts, contract code,
amounts and allowances. Use separate fresh networks for token issuance and
the load generator. Both start at deployer nonce 9 after eight CREATEs
(including EntityRegistryOps) and one registry binding. Token issuance can
resume at nonce 12 after all three token CREATEs on the same network.

The unattended Linux test uses Bash 5.1+, Bun, GNU timeout and the same
client. Reserve a private network namespace and the test machine for
the duration. Package the contract artifacts with the verifier.

```sh
bash tools/xlnc/package.sh "$lab/package"
script="$lab/package/core/jurisdiction/adapter/stack-manager"
bun run stand:run --reason=xlnc-loaded-smoke --timeout-ms=540000 -- \
  bash -c 'cd "$1" && exec bash day.sh smoke "$2"' _ "$script" "$lab/loaded"
bun run stand:run --reason=xlnc-loaded-day --timeout-ms=93600000 -- \
  bash -c 'cd "$1" && exec bash day.sh day "$2"' _ "$script" "$lab/day"
```

The day test loads every block to exactly the 5,000,000 target, the
heaviest load a floating base fee lets anyone sustain. It waits for two
such blocks before taking the
anchor. It continues producing while the observer is off. Require a clean
exit, `targetGasDay: true`, `interval.onSchedule: true`, the receipt log with no gaps, elapsed time within
budget and matching state. Keep `anchor.json`, `day.json`, `day.log`,
`load.jsonl`, `disk-kib.txt` and the public deployment manifest. The
[release checklist](../todo.md) tracks the remaining gates.

## Historical design and measurements · 2026-10-10


The owner selects Ethereum, TRON and **XLNC** as the three launch jurisdictions.
A jurisdiction is the blockchain execution field; a stack is a concrete
Depository, EntityProvider and its linked contracts inside that field. Each
independently governed launch stack has its own EntityProvider Foundation #1
and onchain shares. Companies are ordinary multisig numbered Entities in the
existing EntityProvider, with its existing onchain CONTROL/DIVIDEND shares;
do not introduce a separate company factory, wrapper token or index product.

XLNC must have **four nodes** and a **10-fold lower per-block gas limit than
Ethereum mainnet**. The owner explicitly replaced the earlier 100-fold request
with 10-fold after seeing the deployment and dispute gas measurements. The
four-validator topology uses the existing Besu/QBFT prototype; four processes
on one host are not four independent failure domains. Pin the reference
Ethereum block/hash and gas limit in the final network manifest. A 60,000,000
reference gives **6,000,000 gas per XLNC block**; this is a reference calculation,
not a claim to have sampled a current Ethereum block. Block period and gas
price are separate parameters.

Use normal EVM deployment transactions at the selected limit. Genesis contract
predeployment, temporary higher limits and splitting disputes across transactions
are not the chosen implementation. Measure complete deployment receipts rather
than substituting bytecode-deposit lower bounds for actual gas use.

The earlier 600,000 budget could not fit the current contracts: runtime code
storage alone costs 3,802,600 gas for EntityProvider, 4,437,000 for Depository
and 4,548,400 for Account, before constructor execution and intrinsic gas.
These lower bounds do not block deployment at the new 6,000,000 limit.

The existing `BatchBoundsTest.test_gas_disputeFinalizeWithMaxProofTokens` measured
733,682 execution gas to start and 2,074,972 to finalize a valid 128-token proof,
plus transaction intrinsic gas. This particular shape no longer demonstrates
an impossible fit at 6,000,000. It does not close the more expensive mixed-proof
and correlated-exit gates recorded below. Keep those gates; do not silently
reduce accepted financial proof bounds or change EVM gas pricing.

The focused `test/governance/company/MultisigCompany.test.ts` contract scenario
proves 2-of-3 registration and onchain share allocation using the existing EP:
registration 246,829 gas, allocation 198,068 gas. It checks treasury issuance,
insufficient signatures, recipient substitution, replay rejection and exact
balances/nonces. This local contract scenario is not a browser journey or proof
that every possible company board fits XLNC.

The previous producer/verifier prototype and measurements below are historical
evidence, not compliance with the new four-validator launch target.

### Four-validator local evidence — 2026-10-10

The updated `xlnc:prototype` passed on Besu 25.9.0 with four separate validator
keys, four full-state processes, a static peer mesh, one-second QBFT blocks and
a 6,000,000 block gas limit throughout. Eight contracts deployed by ordinary
transactions; the ninth transaction bound the share Depository. The largest
receipt used 4,971,259 gas (Account); Depository used 4,905,451 gas. Every deployed
contract's code matched across all four nodes, as did the block hash/state root.
With validator 4 stopped, the remaining three committed a signed transaction;
validator 4 then restarted on its existing database, caught up and matched roots.
All processes were stopped at the end. No public deployment or real funds.

The first run reached deployment/root equality and chain progress during an
outage but exceeded the 60-second stand limit during restart. The correction
starts nodes concurrently with a full static mesh and sets `--sync-min-peers=1`:
Besu's default of five sync peers cannot be met by a four-node network. This
setting changes peer discovery/sync startup, not the QBFT signing quorum.

[Receipts and roots](evidence/xlnc-20261010/four-validators.json) and
[successful stand log](evidence/xlnc-20261010/four-validators.log) preserve the
local evidence. These same-host nodes do not prove independent-operator fault
tolerance. A separate, existing mixed-proof regression remains red:
`test_gas_mixedDefensiveFinalizeWithMaxAccountDimensions` uses 17,388,717
execution gas to finalize, before intrinsic gas, exceeding both 6M and its 15M
assertion. [Failure evidence](evidence/xlnc-20261010/mixed-exit-gas.log).
Reproduced on checkpoint `a00835725`: 96 `Account.addDebt` calls consume
8,919,840 execution gas (92,915 each), while settlement delta preparation consumes
4,936,366. Debt insertion alone exceeds the selected block budget. This measured
path requires investigation of debt representation and bounded settlement; a
transformer micro-optimization alone cannot close it. No contract behavior changed.
[Current decomposition](evidence/xlnc-20261010/mixed-exit-current.json).

The owner-selected 6M limit is unchanged; full financial launch readiness is
not claimed and no proof bounds or dispute semantics were weakened.

## Proof admission budget — owner decision, 2026-10-10

The owner now explicitly chooses **5,000,000 gas per EVM dispute transaction**
and admission before signing, superseding the earlier instruction to preserve
all independent dimension maxima. This is a gas ceiling, not a fixed ETH fee.
The optional 2M target is not selected: adversarial execution below measures 4.45M.

Both TS and Rust charge the same canonical stock proof:
`3,000,000 + 200,000*T + 10,000*C + (50,000 + 4,000*T)*K`, where T is token rows,
C is live HTLCs + same-J swaps + pulls, and K is the existing proof builder's
actual clause count. The 3M base reserves permitted 64-KiB starter arguments,
transaction overhead and authentication. A count-only lock estimate failed on
allowance-induced clause splits and was replaced with this canonical plan.
The charge is deterministic admission policy with measured conservative headroom;
it is not an RPC estimate or a mathematical bound for arbitrary programs.
Custom subcontracts without an established execution bound cannot admit new work.
No durable gas counter, alternate proof encoding or removed financial obligation.
Authoritative J claims remain an explicit exception: this admission policy does
not yet prove a universal 5M exit bound after adversarial onchain account growth.
That release gate must be tested and closed before claiming mainnet-wide bounded
exits; rejecting an authenticated chain fact would not solve it.

An over-budget candidate is discarded before signature. Pull registration checks
capacity before enqueueing. A cross-j opening already owned by a paired cohort
stays deferred if queue ordering exhausts the budget; no single leg is dropped
and no over-budget frame is signed. Chain observations and non-growing resolution
of existing obligations remain admitted. Old oversized proofs are not rewritten;
the 17.39M legacy fixture still requires more than the new RPC ceiling. Deploy this
policy with fresh test state, not as a claim that old 17M exits now fit 5M.

Account's transformer reserve is now `min(2M, 100K + 200K*T)` instead of a fixed
2M for every Account. The fixed reserve starved valid small proofs in the 5M call.
Reverts, missing code, malformed output and OOG still revert the full finalization.
The old large-proof forwarding allowance is preserved. Runtime bytecode is
22,791 bytes; only Account bytecode changes, all nine artifact ABIs are unchanged.
Generated artifacts and the Account factory were synchronized.
[Bytecode comparison](evidence/xlnc-20261010/dispute-budget-bytecode.json).

Verification: 40 Foundry tests across admission, legacy characterization and strict
transformer failures; the admission test includes 128 fuzz cases. Every admitted
transaction executes under a hard 5M call budget, with conservative nonzero-byte
intrinsic gas and the EIP-7623 floor counted as a floor, not double-counted.
Named finalizations: 5 tokens / 32 swaps / 18 pulls with a maximal starter payload,
3,907,784 gas; 7 token debts / 32 payments / 2,000 irrelevant secrets, 4,450,683 gas;
10 wide debts with maximal starter payload, 3,482,802 gas. These are local fixture
measurements, not a universal claim across future EVM revisions or arbitrary EP
boards. TS/Rust admission and actual React/Svelte receipt assertions complement them.
[Contract evidence](evidence/xlnc-20261010/dispute-budget-contracts.json),
[Svelte journey](evidence/xlnc-20261010/dispute-budget-svelte.json),
[React journey](evidence/xlnc-20261010/dispute-budget-react.json).

Date: 2026-09-05. Investigated SHA: `b97c454d605e750a08da7ff6baab645330175468`.
Status: proposal, no change to consensus, network configuration, or capital limits.
Owner scope clarified 2026-09-30: Ethereum, TRON and XLNC are the initial focus;
Base, Arbitrum and additional compatible EVM Js share the same financial model.
H1–H3 and MM are ours first. The earlier $1 000 proposal below is historical;
the later [launch design](launch-design.md) governs the capital ladder.
Name: **"limited mainnet / soft mainnet."**
This is a designation of risk scale, not proof of readiness or security.

## Decision

A **block producer** is the J node proposing blocks; consensus validators
check/vote on those blocks according to the chosen consensus. A verifier checks
the accepted history without participating in block production. These roles
are separate from Entity hubs, Account parties and their bilateral consensus.
The one-producer/separate-verifier artifact below is an experimental starting
point, not a decision about the production validator set or consensus engine.

- XLNC must fulfill the role of J: Entity registration/authority, reserves, collateral, settlement, disputes, and the needed evidence.
- Payments, routing, credit, and swaps remain in R/E/A. Do not record every payment on the global chain.
- Full local verification of XLNC is a useful goal. It does not mean full local verification of Ethereum, TRON, and Base.
- Reuse a mature consensus mechanism and contract execution; do not create new consensus mechanics now.
- Start with ordinary EVM execution and a smaller block gas budget. A custom XLN-only admission rule is not part of the selected direction.

## Conventional EVM direction — owner update 2026-09-30

XLNC is pronounced **“excellence”**. Its purpose is a compact programmable J
for reserves, rights and adjudication, with routine economic activity in accounts.
The owner selected conventional stateful EVM execution with roughly 10–20 times
less block gas capacity. Ordinary activity uses accounts; J serves rebalances
and disputes. Expensive ordinary J execution can reinforce this separation.

The proposed design has five requirements:

1. Pin an EVM revision and reuse a proven consensus core. An EVM interpreter
   supplies execution, not agreement on ordering or finality.
2. Set a substantially smaller block gas budget and measure ordinary execution,
   storage and network cost. Lower gas capacity bounds offered J execution;
   gas price is a separate steering mechanism. Keep the exact reference network,
   block interval and selected gas limit in the network manifest.
3. Run an ordinary stateful full node: store J state, verify blocks and use the
   selected client's normal synchronization. Measure phone/laptop continuous
   operation and catch-up of the last couple of days within five minutes.
   Account frames remain retained by their parties without per-payment J publication.
4. Reserve affordable gas and inclusion capacity for dispute start, counter,
   evidence publication and finalization under correlated hub failure. Price
   discretionary J traffic heavily without pricing users out of secured recovery.
5. Publish pinned genesis/domain, contract hashes, rule/upgrade policy and an
   explicit ordinary-client bootstrap path. Publish measured CPU, memory,
   disk, bandwidth and synchronization results for the intended devices.

No ZK execution, stateless client or execution-witness protocol is required.
The earlier witness proposal was an auditor suggestion rejected by the owner;
it is not the XLNC architecture.

The emergency sizing condition is concrete: remedies due within a protection
window must fit its reserved J execution and byte capacity. Account throughput
and low average J load do not prove this correlated-exit bound. Measure it at
the actual reduced block gas limit before admitting obligations.

This specification remains proposed. The first production artifact is the
producer/verifier round trip below; unrelated core recovery work retains priority.

## Measured prototype — 2026-09-30

The ordinary stateful Besu 25.9.0 prototype now runs through
`bun run xlnc:prototype <output-directory>` with `XLNC_BESU_BIN` and
`JAVA_HOME` set. It uses Cancun EVM, a 6M block gas limit and one-second
QBFT blocks. This is 10× below the existing local 60M _per-block_ ceiling;
its different block period prevents claiming 10× lower execution per second.

One producer and one full verifier on the same laptop matched the block hash,
state root and all four contract code hashes. Restart preserved the producer
root. Non-dev deployment created no development tokens; a zero EIP-1559
priority fee succeeded. This establishes a working local J prototype, not
production consensus, phone resources, two-day catch-up or correlated exits.
The complete first run produced `/tmp/xlnc-stateful-paid-gas-evidence/evidence.json`.
Later repeats matched contracts and roots but hit the 60-second stand limit
during node restart; the latest repeat is not green. Owned node process groups
are now terminated on interruption; both repeats with this cleanup left no
running node groups.

Exit capacity is an open release blocker. The cold maximum-token zero-delta
vector used 2,046,965 execution gas. A signed mixed proof with 128 tokens,
32 payments, 32 swaps and 18 unrevealed pulls finalized but used **17,363,517**
execution gas plus transaction intrinsic gas. Its regression deliberately fails
the existing 15M envelope; it also cannot fit 6M. This is one valid expensive
shape, not a universal upper bound. Current Account bounds must not be claimed
compatible with the reduced ceiling. Changing admission or J capacity requires
an owner decision; no contract limits were silently changed.

The `htlc-ack-recovery` real-RPC scenario separately proves that a late
preimage, withheld upstream ACK and WAL reopen reach an authenticated J dispute.
It uses three real Entity/Account machines and preserves the transport partition.
This verifies dispute start and retained evidence, not collateral payout or
TS/Rust equivalence of this complete recording.

The earlier `0b25d54ca` checkpoint failed the English-source gate. At
`1d39fe8e6`, `bun run check` passed, frozen core was unchanged, and the canonical
Chromium catalog recorded 138/138 targets with zero skips through catalog runs
and focused reruns. The final rebuilt ScenarioPlayer regression also passed.
See committed E2E evidence in [evidence/jea-20260930/e2e.json](evidence/jea-20260930/e2e.json).
The earlier manual localhost `/app` `effect_orphan` observation remains a separate,
untriaged development observation; it was not reported by those isolated builds.
These results do not close the XLNC exit-capacity or device-resource gates.

## What already exists

| Boundary     | Observation in code                                                                                             | Consequence                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| J → Entity   | [Canonical architecture](core/rjea-architecture.md), [J machine](runtime/jurisdiction.md)                       | External RPC does not become the reducer's authority; observations go through canonical validation      |
| Adapter      | [JAdapter](../core/jurisdiction/adapter/types.ts): `rpc`, `tron`, `anvil`, `browservm`                          | XLNC does not require a new Account/Entity financial path                                               |
| Finality     | [rpc-finality.ts](../core/jurisdiction/adapter/rpc/rpc-finality.ts): Ethereum 12 blocks, other EVM 2 by default | These numbers do not prove consensus finality; Base/XLNC must not be connected with an implicit default |
| Dev networks | [chain-ids.ts](../core/jurisdiction/adapter/chain-ids.ts): 31337/31338 enable dev behavior                      | XLNC gets its own chain ID, genesis hash, and release manifest; it is not a renamed Anvil               |
| Capital      | [Current policy](../ops/capped-testnet-policy.json): `riskCapUsd: null`, enforcement absent                     | $1 000 is currently an owner decision, not a programmatically enforced limit                            |

The verified production files contain no runnable XLNC validator/fullnode. The old `Xlnomy` types with EVM-engine names do not prove a network implementation.

## Minimal path: ordinary EVM with less global execution

Use an existing EVM client and consensus engine, the canonical xln contracts,
and a smaller block gas limit. This is the selected architectural direction,
not merely a temporary rig. No XLN-only opcode, transaction allowlist, native
financial interpreter or special execution-witness protocol is required.

Set the absolute gas limit and block interval in genesis/network rules. Measure
execution, state growth and catch-up with the ordinary client. Account activity
avoids per-payment J execution; pricing discourages discretionary J transfers.
The exact client and production consensus remain choices to resolve against
device measurements and independent-operator requirements.

Besu/QBFT is a concrete candidate for the rig: existing PoA and validator-set management. For Byzantine fault tolerance, Besu requires a minimum of four validators. This is not yet the choice of the XLNC engine. [QBFT](https://docs.besu-eth.org/private-networks/how-to/configure/consensus/qbft)
For a mass desktop bundle, Besu has a significant downside: the private-networks documentation states a minimum JVM of about 4 GB depending on the environment. Measure the real budget before choosing; a small J-load does not prove a small client. [Besu requirements](https://docs.besu-eth.org/private-networks/get-started/system-requirements)

## Full node at the user

```text
UI → local xln Runtime → JAdapter → local XLNC verifier → XLNC peers
                                      ↑
                   separate node process; no validator/private-wallet keys
```

- The desktop installer offers and enables the verifier by default, with explicit disk/memory disclosure. The user can stop it; the UI shows the loss of local-verification mode.
- The validator is a separate role with a separate key. A thousand fullnodes do not turn one validator into a thousand independent producers.
- Use the client's ordinary full-node synchronization and persist its verified state. Reopening after two days means catching up those two days, not replaying genesis. Fullnode and archive are different responsibilities. [Nodes and clients](https://ethereum.org/developers/docs/nodes-and-clients/)
- Specify the initial synchronization mode and any bootstrap trust separately from later incremental catch-up. A supplied snapshot must have the client's required verification; disclose any additional trusted checkpoint. This does not require a stateless execution design.
- A browser page does not install a desktop daemon by itself. BrowserVM is not a network XLNC fullnode; a browser-only client needs a separately proven verifier/connection to a local companion. Browser storage has quotas and persistence modes. [Storage Standard](https://storage.spec.whatwg.org/)

Show separately: `local verification`, `verified up to block`, `bootstrap source`, `lag`, `independent operators`.
If the node has fallen behind, do not silently switch financial authority to a remote RPC. Recovery/synchronization are available; new operations wait for the needed J readiness.

## What localhost protects

| Threat                                        | Effect of local full verification                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| RPC returns an incorrect balance/log/state    | The node rejects invalid history given a correct client and a trusted genesis                            |
| A single validator censors settlement/dispute | Does not solve this: a valid block may simply not contain our transaction                                |
| A validator signs two valid histories         | Can be detected upon receiving both; a single local verification cannot pick a common order for everyone |
| The node is isolated from honest peers        | Rules are checked, but the currency/availability of the history is not guaranteed                        |
| Malicious update, compromised host, or key    | Does not solve this; bundled monoculture increases the overall blast radius                              |

Design minimum: loopback-only bind; OS IPC with user permissions where supported; otherwise an authenticated loopback endpoint.
Check Host/Origin and WebSocket Origin, close wildcard CORS, restrict methods and request size/rate; separate out wallet signing and the validator/admin API.
A local port is accessible to other local processes. CORS does not replace authentication. Do not keep an unlocked signing account on an accessible RPC. [Geth RPC](https://geth.ethereum.org/docs/interacting-with-geth/rpc), [Besu RPC authentication](https://docs.besu-eth.org/public-networks/how-to/use-besu-api/authenticate)
Regression goal: a foreign Origin/Host, an unauthorized WS, and an admin method are rejected; the standard UI reads the chain and only submits an already-signed transaction.

## Availability, updates, and decentralization

- A single validator is acceptable as a disclosed centralized experiment: stopping it halts J, including withdrawals/disputes. Key backup and recovery do not provide Byzantine safety; two copies of the signing identity must not be run simultaneously.
- At the start, keep several replicas of full blocks on different machines and verify recovery from them. Different machines of one firm provide availability, not independent governance.
- Next stage: independent operators and a chosen quorum, a shared genesis/rules, and a proven validator-set change and single-party failure. For QBFT, an example is 4 independent validators with tolerance 1; 4 of our own processes do not provide independence. [QBFT](https://docs.besu-eth.org/private-networks/how-to/configure/consensus/qbft)
- Signed releases with fixed hashes, reproducible builds, staged rollout, and local manifest verification reduce supply-chain risk. An independent compatible verifier will later reduce the monoculture; a second consensus implementation is not P0 right now.
- Historical blocks must be available to a new node without a single server. Optional publication of the block hash on an external network proves the existence of a commitment, but by itself does not provide data, forced inclusion, exit, or rollup security.

XLNC stores J-operations and the necessary evidence; private Account frames and every off-chain hop are not published there.
Limit validation cost, block bytes/gas, and state growth. Cheap gas requires protection against disk filling; "free for everyone without limits" is incompatible with a node at every user.
Emergency exit requires an available J and inclusion. Do not promise that a local copy automatically withdraws funds when the single validator has stopped.

## Additional EVM jurisdictions and limited exposure

| Network           | Before admitting capital                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Ethereum          | Verified bytecode/address/domain, live J, withdrawal/dispute, explicit finality policy                |
| TRON              | Real TVM/write/receipt/resource paths and solidified head; Anvil is not evidence                      |
| Base              | Contract artifacts and separate unsafe/safe/finalized observations; two L2 blocks are not L1-finality |
| Arbitrum          | Verified deployment and chosen chain's DA/finality rules; real dispute and withdrawal behavior        |
| XLNC experimental | Genesis/rules/validator manifest, full-node verification, real assets and their issuer/backing        |

Base ties the finalized L2 head to L1-finality. Financial admission requires consciously choosing a risk level, not a "ready in N seconds" timer. [Base derivation](https://docs.base.org/base-chain/specs/protocol/consensus/derivation)
Additional networks add corridor pairs and directions; Ethereum/Base and our H1–H3/MM are not independent sources of risk. Base and Arbitrum require their own verified observation, finality, dispute and withdrawal boundaries rather than a presumed generic EVM default.
The first exercise is one minimal real round trip on each new boundary with a withdrawal; the full cross-J matrix remains the final gate.
Account for liquidity, gas/resource balances, dispute reserve and deployment fees within the admitted capital stage from [launch-design.md](launch-design.md); the asset limit is separate from the operating-expense limit.
Allocate capital using measured deployment costs, required reserves and useful liquidity across the admitted Js. Additional jurisdiction support does not automatically raise capital authorization.
An XLNC token named USDT does not become Tether USDT. An explicit issuer/redemption/collateral is needed; a bridge and a wrapped asset are additional risk, not a free integration.
Limits must be applied before admitting an obligation, including quotes/lease/credit and crash recovery; a single UI limit is not sufficient. Capital growth only after a measured round trip, reconciliation, and a separate owner decision.

## Next decisions and evidence

1. Select the existing client/consensus, absolute block gas limit and block interval; compare the stated 10–20× reduction against an explicit baseline.
2. Disclose the experimental single-producer trust model and recovery on stoppage; if independent exit is unavailable, label that limitation explicitly.
3. First XLNC artifact: genesis → 1 producer + 1 verifier → canonical deployment → reserve → Account collateral → payment → settlement → withdrawal → restart → identical roots/logs.
4. Before money: producer failure, a corrupted block, incompatible rules, an invalid snapshot, missing data, and an unavailable RPC produce an explainable halt. No automatic genesis reset.
5. Then verify each admitted J boundary, run the full check, and admit the authorized capital stage; XLNC R&D does not delay resolving the current production recovery divergence.

[MML](intro.md#mission) is accounts supporting 51% of world GDP made provable
by 2050, including activity not individually submitted to J. Payment turnover is
separate from GDP coverage. Measure unique completed operations for adoption
evidence: one payment once, one exchange without summing both legs, excluding
circular relays and tests. The method for attributing GDP coverage remains open.
The nearest useful numbers: successful withdrawals, losses/discrepancies, cost of a completed operation, capital tied up, recovery time, and the share of clients that actually verify locally.
