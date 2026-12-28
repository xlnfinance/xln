# XLNC

XLNC is the reference EVM jurisdiction of XLN. Its Foundation is Entity 1 in **one pinned registry**.
The chain, genesis, registry, governance contract and class identify the investment.
Another registry's Entity 1 has its own treasury and voters. Hubs may quote both, with separate fills,
settlement proofs and risks. Buying one class never silently buys a basket.

**Status** — separate network required for the first mainnet launch. Acceptance remains open. No sale, shared validator
network, production update channel or authority to use real funds. The [four-process lab](xlnc-soft-mainnet.md)
still uses its original fixed-limit binary. Never mix the two builds or genesis files.

## Become a full node

There are two separate profiles. A public release still requires acceptance, a new signed deployment and a
published installation. Do not use the test genesis, RPC endpoints, contracts or balances for chain 2050.
No mainnet validator set, supply, wallet or deposit address is distributed here.

| Profile | Chain | Client | Source of the starting point |
| --- | --- | --- | --- |
| XLNC preparation | 2050 | Contract-governed QBFT | The public site's daily root plus the separately installed genesis and contract pins |
| Isolated rehearsal | 391337 | Fixed QBFT | Three of four private loopback authorities |

**Full desktop.** A configured installation starts an observer with the app and stops its own child at exit.
This is a non-voting full node. Neither the observer nor the app creates a chain or a validator.
Web and extension access to an active deployment uses only the site's RPC at
`https://xln.finance/rpc3`. They trust the site for RPC availability. A full desktop uses only
`http://127.0.0.1:19455` and waits for readiness. The native mobile shell has no bundled Besu process.
It requires a separate native integration before supporting this profile. No switch to a remote node
is permitted in a full app. A restored wallet keeps its payment and history checks.

**Manual start.** Install JDK 21.0.11 and the specific XLNC build from the corresponding client profile.
Set `JAVA_HOME` and `XLNC_BESU_BIN`. The launcher checks the QBFT and patched SNAP module digests. After receiving an
approved installation, run this in the XLN source directory with the desktop wallet closed.

```sh
bun run xlnc:node "$HOME/.xln/xlnc"
```

The argument defaults to `$XLNC_HOME`, then `~/.xln/xlnc`. The installed directory must include
`network/genesis.json` and `network/observer.json`. The latter pins the numeric chain ID, SHA-256 of the
exact genesis file (`genesisFileSha256`, lowercase hex), block zero (`genesisHash`), `entityRegistry`,
`depository`, `entityRegistryDeploymentBlock` and an allowed `peers` array of enode addresses.
Peers must serve SNAP data and admit this node. Never copy the operator's directory or a signer key.
The process creates only its own peer identity and data. Wait for `XLNC_OBSERVER_READY`. Use Ctrl-C
for a clean shutdown. Keep the observer database for the next start. Leave a mismatched directory
untouched and resolve the conflicting pins before proceeding.

**Trust and data.** The source is exactly `https://xln.finance/.well-known/xln/jurisdictions.json`.
The site attests a single root over the ordered deployments, their block commitments, UTC time and
previous root. A digest alone does not authenticate the site. TLS and separately installed release pins
are required. A consumer rejects tampering, future times, roots older than 36 hours and wrong deployment
identities. The observer records its last accepted root after sync. Adjacent days must link, a longer gap
requires a fresh observation from the trusted site. [Service installation](deployment/ops-runbook.md#daily-jurisdiction-root-on-xlnfinance).
Native TRON entries identify an RPC-confirmed block, with no EVM state root claim.

**What downloads.** The observer uses Besu SNAP sync, BONSAI storage and a bounded history.
The daily file identifies a checkpoint whose hash and state root must match before readiness.
SNAP retains pre-checkpoint headers for QBFT and skips historical bodies during snapshot sync. The actual world state comes from peers. Contract code and
storage alone are insufficient to execute new blocks. The EVM also needs accounts, balances, nonces
and authenticated state. Besu requires its recent QBFT header window and at least one epoch (30,000 blocks)
as a pruning horizon. This is a retention limit for ongoing operation, not a request to download that
many historical blocks. A very short network can catch up directly via block propagation.
A new wallet may need the original registry creation receipt. For 2050, an explicitly missing local
deployment block can be checked against the trusted site and its receipt proof. Missing wallet history,
unverified committee changes and conflicting headers must keep operations waiting.

### Mainnet parameters for review

Run `bun run xlnc:genesis path/to/genesis.json` for offline review. This does not sign, deploy or approve
a release. Chain 2050 starts at 10,000,000 gas per block with a target of 5,000,000 and a 30-second minimum
period. Keep the existing vote every 525,600 blocks with at most 5% per vote and 5,760 blocks of notice.
Recommend zero increase in year one, then at most 5% a year subject to device measurements. Two maximum
votes would compound to 10.25% per nominal year. Annual guidance does not alter consensus.

The proposed genesis format follows the one-authority ceremony in `governance/solo.ts`. Its governance
transition is a review assumption. The supply, roles, exact genesis, deployment sequence, signed artifacts,
peer admission, contract-mode validator history and independent replay require separate acceptance.
No instruction here replaces those decisions. The following rehearsal uses a different chain.

**Unsigned deployment plan.** Supply the public operator address and the proposed ABI-encoded
Foundation board as a 0x-prefixed hex file. The board design and deployment account require their
own approval. The planner checks the encoding length. Only a rehearsal can check the board rules.

```sh
bun run xlnc:plan genesis.json "$OPERATOR_ADDRESS" board.hex > proposed-plan.json
```

The output contains nine linked CREATE payloads and one registry binding. The first four creations
must be confirmed before block 4. Stop unless all receipts, code, active committee and gas rules
match before proceeding to the rest of the stack. This file contains no usable signatures or gas
estimates. It cannot authorize launch. The ordinary lab deployer uses a different creation order.

### Isolated deployment rehearsal

Build the pinned fixed-limit lab client, then use an empty private directory and free ports
19451–19455 and 29451–29455. Do not point these commands at an operating network.

```sh
lab=$(mktemp -d)
bun run jurisdiction native "$lab" --smoke
bun run jurisdiction native-show "$lab"
bun run xlnc:node "$lab"
# After stopping the observer
bun run jurisdiction native-stop "$lab"
bun run jurisdiction native-start "$lab"
```

Omit `--smoke` to use 30-second blocks. The rehearsal creates four local authorities, deploys the
eight-contract stack, checks the binding and writes the deployment evidence. These test keys and
test balances have no role in a public installation.

## Two markets and one committee

| Object | How it moves | What it controls |
| --- | --- | --- |
| C, 100 billion | Trade through a hub and settle into the owner's reserve | A strict majority of eligible historical circulating C can replace the Foundation Board under registry rules. No block signatures come with C. |
| D, 100 billion | Same market mechanics, independent price | Economic distributions under the charter. The registry also gives D a lower-priority Board proposal path. Holding D makes no payout automatic. |
| B | The Board commits an ordered list of signers, weights and threshold | A current Hanko authorizes Foundation actions. B has no order book, collateral or emission. |
| Validator seat | A separate pair of offline operator key and online QBFT key | One commit per server. No economic stake is measured. |
| Native balance | Pre-funded test deployer and gas-paying relayers | Pays for EVM execution. It has no governance rights. |

**Recommended split.** Start both classes in the issuer's treasury, as the constructor does.
Before an external C sale, settle 51 billion C to a founders Entity with independent signers and recovery.
Use the required C authority for subsequent releases. Selling 10 billion C then leaves 39 billion in
treasury. With 61 billion eligible, a majority needs 30,500,000,001 units and the founders have 83.61%.
One public C released first could be the entire voting supply. Check the on-chain voting denominator,
settled reserves and custody before opening orders. No side letter can preserve a majority after a sale
of that majority. Keep C liquid. A gift of C to an operator is optional compensation.

[The voting test](../core/__tests__/payments/swap/xlnc-control-vote.test.ts) releases 61 billion C
once to the founders and transfers 10 billion from their reserve to the buyer. It checks rejection of the
minority proposal and the 24-hour activation of the majority proposal. This fixture moves shares without
a purchase price. In a real secondary sale the seller receives proceeds. A primary sale needs direct
payment to the Foundation and separately authorized issuance from treasury.

Do not mirror this allocation mechanically for D. A distribution requires realized surplus after
operating costs, reserves, hub reimbursements and grants. State which D participates at the snapshot,
exclude the issuer, reconcile the actual settlement asset and cap each distribution at its funded amount.
No promised yield. At $0.10 each, 10 billion C and 10 billion D would require **$2 billion** of demand.
The two classes confer different rights. Quote each independently, measure small funded bids first and
avoid a fixed opening valuation. Prices in tests are fixtures.

The reference Board can sign a recommended catalog of jurisdictions and hubs. It has no signing power
over another stack's local budget or votes. Cache the last verified catalog and its timestamp. A reference
outage should delay recommendations only. Make inclusion criteria public and disclose hub conflicts.

### Paying in D

The cheapest implementation keeps the existing EVM accounting. A hub funds its signer from a budgeted
native float. The user signs a batch with a transfer and a fixed D fee to that hub. The hub pays the
network. Before submission it should check expiry, nonce, destination, balances, maximum cost and expected
D proceeds. Simulate the exact batch, limit outstanding unpaid submissions and reject negative-margin quotes.
Reverting an included transaction costs the signer gas. Neither D transfer survives that revert.

[The market test](../core/__tests__/payments/swap/xlnc-foundation-market.test.ts) exercises a local
genesis distribution to the founders through a signed contract batch. They sell 10 billion C and
200,000 D through one hub. The test reconciles the 51/10/39 C split, seller proceeds and buyer
withdrawals to reserves. These are secondary sales. No primary proceeds accrue to the Foundation.
The buyer can pay 100 D plus 2 D and spend zero native units on this submission. The quote is a fee,
independent of gas used. The authorization names the D recipient but does not bind the outer sender.
A production relayer still needs submission ownership, duplicate protection, reconciliation and fee
quotes. Keep a direct native exit and competing relayers. For users without D, include the first
submission cost in a funded hub quote in the payment asset. No unlimited free gas.

Native D would require a single authoritative ledger for EVM balances, custody and distribution
snapshots. A second minted representation creates double-counting risk. Burning C to execute transactions
would also move voting power with use. Keep the gas inventory visible to operators. No public third-token
sale is needed. Bootstrap each hub with its own capital or a capped, reconciled Foundation advance.
No external USDT is minted by this design. Cross-jurisdiction quotes still require a funded local leg.

## From the founder to nine operators

Use equal-weight PoA with [Besu QBFT](https://docs.besu-eth.org/private-networks/how-to/configure/consensus/qbft).
An equal-weight Board is the recommended appointment policy. The generic registry still accepts weighted
Boards. The operating set always counts one vote per key. An on-chain key cannot establish a unique human.

| Stage | Board example | Commits required | Byzantine faults covered | Stop if this many withhold |
| --- | --- | --- | --- | --- |
| Solo lab | 1 of 1 | 1 | 0 | 1 |
| Add three | 3 of 4 | 3 | 1 | 2 |
| Add five | 6 of 9 | 6 | 2 | 4 |
| Add one more | 7 of 10 | 7 | 3 | 4 |
| Candidate ceiling | separate Board | 21 of 31 | 10 | 11 |

[QBFT](https://entethalliance.org/specs/qbft/v1/) uses `ceil(2N/3)` commits. Withholding only affects
the count of available signatures. Safety and eventual progress require fewer than one third Byzantine
participants and suitable network conditions. Three offline out of nine leave six signatures possible.
Three *arbitrary faults* in nine exceed the guarantee. Ten is a better next milestone. No automatic
fallback to a lower threshold during a partition. Never use solo for public funds.

### Ceremony

1. The founder starts an isolated full node, appoints a distinct Board signer, an offline operator key
   and a server key. The server has no treasury permission. Publish the trusted genesis and client digest.
2. Invite three operators to replay as observers. Get signed evidence of a common finalized head, catch-up
   time, independent administration, hardware and recovery rehearsal. Admit candidates only after review.
   The Board or a circulating C majority can propose a new Board through EntityRegistry. The existing
   order is C, Board, D, Foundation with registry-specific delays. A Board update on its own changes no
   running server. The contract accepts the current Board regardless of the election lane.
3. The new Board signs `proposalHash` over the complete, validator-sorted pairs and expiry. Call `propose`.
   The [contract](../jurisdictions/solidity/xlnc/XLNCGovernance.sol) binds the chain, contracts, Board
   epoch, set epoch, action and nonce. Keep at least the previous quorum of unchanged pairs. Empty lists,
   duplicate or crossed keys, two- and three-person sets and wholesale purges fail. No simultaneous
   proposals. Sign a new proposal after a Board change, withdrawal or expiry.
4. Allow 5,760 blocks for inspection at a minimum of 30 seconds each. Use a lifetime of three to seven days
   measured from proposal inclusion. If late blocks exhaust that window, propose again. Select a finalized height at or after the notice boundary. Within 32 blocks,
   collect old operator quorum signatures in old-set order, then the operator of each new or changed
   pair in next-set order on
   `challenge(height,false)`. Each proposed server signs `challenge(height,true)` in next-set order.
   **Invariant** — a retained operator must explicitly accept a changed server. Only unchanged pairs
   can skip that extra approval. An operator who signed in the old quorum can repeat the same proof
   in the separate acceptance list. The extra entry adds no weight to the old quorum.
   Use EIP-191 over the 32 raw bytes. A receipt proves key possession. Check independent live replay
   and peer connectivity separately.
5. Submit `activate` with all proofs. The old set finalizes the transaction in block H. The contract supplies
   the set for H+1. Verify the first new-set commit and state root with independent observers before
   proposing another change. Repeat with the existing four plus five. For routine replacements, rotate
   one at a time. This last rate limit and first-commit check are operational requirements.
6. If the old quorum is unavailable, restore those operators. A C vote cannot repair a halted chain.
   A disaster fork requires explicit coordination, a named last common checkpoint, a new network
   identity, protected recovery and separate user acceptance. Never silently replay trades on both sides.

**Recruitment policy.** Publish a voluntary directory with operator name or alias, coarse country,
organization, provider group, signing history, term and conflicts. Omit exact locations and network
endpoints. Require independent sponsors and a public objection window. Reject common-control duplicates
and track correlated power by employer, legal exposure, cloud, key custodian and update pipeline.
At four aim for four independent domains. At nine avoid any one group controlling three. Controlling
one infrastructure supplier can neutralize many nominal countries. Start the next hundred participants
as verifiers and candidates. Benchmark bandwidth, missed rounds and correlated outages before expanding
the active set beyond 31. Pay a disclosed service stipend and priority fees. No referral votes or
mandatory C stake. A service bond requires separately specified evidence, disputes and exit accounting.

## Execution and upgrades

The block period stays at **30 seconds minimum**. Late rounds are possible. The initial limit is
10,000,000 and the EIP-1559 target is half the limit. A Foundation Hanko on `gasVoteHash` can commit
one even increase up to 5% at the next multiple of 525,600 with at least 5,760 blocks' notice. The first
vote is binding for that boundary. Without a vote the previous limit persists. No height-independent
admin override. Block time, VM changes and fee logic require an explicit coordinated client release.

The [client patch](../ops/xlnc/client/contract) reads `gasLimitAt(childHeight)` against the exact parent
when constructing and validating a block. Detached header checks only bound the possible value.
Attached validation must agree with executed state. A missing result fails closed. The original
[lab build](../ops/xlnc/client/build.sh) has its own digest and cannot join this network.
The Besu [validator provider](https://github.com/besu-eth/besu/blob/25.9.0/consensus/qbft/src/main/java/org/hyperledger/besu/consensus/qbft/validator/TransactionValidatorProvider.java#L65-L91)
resolves contract membership from the parent. A protocol change requires testing full replay from genesis.

### Signed releases

The [release verifier](../tools/xlnc/releases/cli.ts) handles two archives per version, node and React.
An independently installed local policy pins chain ID, genesis, registry, governance, full-node RPC port,
last installed sequence and a threshold of distinct [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final)
public keys. Use at least two independent custodians, even while solo. The verifier has no single-key mode.
Keep private signing keys off the publisher, node and web origin.

1. Build both archives from the reviewed commit. Reproduce their hashes on another host.
   `prepare` computes the exact manifest, its SHA-256 and a domain-separated signing input.
   Collect detached ML-DSA signatures. A local policy change requires separate owner authorization.
2. The Foundation signs `publicationHash` and publishes the digest on-chain. A new publication
   starts a fresh 48-hour window. Anyone may alert operators. A valid Foundation `cancel` withdraws
   the active sequence. A local hold is immediate and independent of the Board.
3. The verifier checks a trusted, synchronized loopback full node, publication block, head age,
   domain, sequence, signatures and both archives. After 48 hours of chain time `stage` creates a new
   private directory, rechecks the files and chain, and writes a receipt last. Missing receipt means
   unusable output. The receipt only records that head. Revalidate immediately before any future use.
   A localhost JSON-RPC response alone cannot establish the integrity of a node.
4. `auto` permits verification and staging when invoked. `hold` freezes staging locally.
   `ignore` skips the update path. Both refuse before network access. A pinned old client may serve
   historical data. Stop signing or proposing at an unsupported protocol boundary. Do not advertise
   old state as current, accept deposits on a stale head or silently create an alternate network.

**After the 0.2 release boundary.** The desired default is automatic installation after the review
window. The current tools never fetch, extract, execute, install or schedule updates. Keep one current
schema. No migration code in this release. The future installer needs an independently pinned bootstrap
outside the web origin, split signing roles, expiry, monotonic durable counters, signer rotation and
offline recovery. [The Update Framework](https://theupdateframework.github.io/specification/latest/)
provides a reference for these requirements.

For a compatible release stage on every node first. Restart validators in small groups while keeping
quorum, check a fresh head and resume proposals only after catch-up. For consensus changes preinstall
the binary, collect operator readiness and commit a future activation height separately. Keep both
sides of a partition from interpreting a local clock as a fork signal. Stagger restarts even when all
clients switch rules at the same height. Cancel before activation if readiness drops.

For React, an independently trusted shell verifies the entire local asset set before switching on an
idle reload. Keep pending user approvals and signed operations intact. A future data change needs
a verified backup, dry run on a copy, invariant checks, crash recovery and an atomic switch. Preserve
keys and access, separate test funds from real funds, and require launch approval. Roll back only
before incompatible writes or consensus activation. Afterwards stop and repair forward.

**Signature boundary.** ML-DSA protects release approval off chain. The present QBFT seals, operator
challenges and ordinary Board example remain classical. PQ account guardians and future consensus
signatures require independent end-to-end work. A signature also cannot make faulty code correct.

## Start your own network

Anybody can start a network of the same kind with their own authorities and use it in xln as an own
jurisdiction. The scripts, the client, the gas rules and the contracts are those of our testnet.
Build the client once as [below](xlnc-soft-mainnet.md#reproduce) and set `JAVA_HOME` and `XLNC_BESU_BIN`.

```sh
bun run jurisdiction:new acme --chain-id 3913370042 --validators 4
bun run jurisdiction show acme            # authorities, last block, configuration
bun run jurisdiction stop acme            # start brings it back
bun run jurisdiction add-authority acme   # a new key, admitted and voted in by the present ones
bun run jurisdiction test-tokens acme     # test USDC, WETH and USDT of the network's own operator
```

`jurisdiction:new` makes the keys and the genesis, starts the authorities, deploys the contracts,
checks their code and prints the configuration entry. With 30-second blocks this takes several minutes.
`--block-seconds 1` suits a trial, `--currency` names the native coin and `--port` moves the network
to other local ports. The files are in `~/.xln/networks/<name>`, or in `$XLN_HOME/networks/<name>`.
The keys there are readable only by the owner and are never printed. Back up that directory: whoever
holds `wallet.key` holds the genesis balance and the Foundation of this network.

To use the network, set `XLN_JURISDICTIONS_PATH` to the `jurisdictions.json` in that directory, or copy
the printed entry into the configuration of a hub or into the wallet's form for a new network.

- **The id is from 3913370000 to 3913379999.** The id tells a wallet to check the signatures of the
  authorities on every block. An id that the configuration or another network here has is refused.
- **Four authorities are the first useful number.** One of four may be down. With one to three, none may.
- **All authorities run on this machine.** The nodes listen on loopback only, as on our testnet.
  Authorities on other machines need an agreed address, firewall and key ceremony first.
- **The coins have no value that xln assumes.** Test money buttons stay off for an own network.
- **`add-authority` restarts the present nodes one by one** with the new list of allowed nodes. Four or
  more authorities keep making blocks meanwhile. Fewer pause for a moment.
- XLNC itself keeps its four pinned authorities. `add-authority` refuses it.

`bun run jurisdiction:proof` runs this whole life with a new name: it imports the printed entry, opens
an Account, pays with money locked on the network, adds a fifth authority and stops everything.

## Use a chain you already have

Besu is only for a new network of our kind. Any EVM network with an RPC can be a jurisdiction as it is.
One command deploys the contracts, checks their code on the chain and prints the configuration entry:

```sh
bun run jurisdiction:deploy mychain --rpc https://rpc.example --usdt 0x...   # the USDT of that chain
bun run jurisdiction:deploy trial --rpc http://127.0.0.1:8545 --usdt test --block-seconds 1
```

It asks for the private key that pays, shows the chain, the address and its balance, and deploys only
after you type the chain id. `DEPLOYER_PRIVATE_KEY` can hold the key instead. That address becomes the
Foundation of this jurisdiction, so keep its key. The chain must quote EIP-1559 fees.

The entry is saved in `~/.xln/deployed/<name>/jurisdictions.json`, or under `$XLN_HOME`. Start a hub with
`XLN_JURISDICTIONS_PATH` set to that file. The entry contains the RPC address: use one without a private
access key in it. The React wallet does the same on the form "Put the xln contracts on a network".

On such a chain xln trusts the RPC for the blocks. The signature check of the authorities exists only
for networks of our kind.

## Reproduce on a dedicated test host

Use the repository root with installed dependencies, Bun 1.4.3, JDK 21 and the shared stand free.
The build checks both [Besu 25.9.0](https://github.com/besu-eth/besu/releases/download/25.9.0/besu-25.9.0.tar.gz)
and [source](https://codeload.github.com/besu-eth/besu/tar.gz/refs/tags/25.9.0) archives, then the patched
module. Save them under the two input filenames below. Use a fresh private directory each time.

```sh
bun run stand:status
lab=$(mktemp -d)
bun run stand:run --reason xlnc-client --timeout-ms 180000 -- \
  bash ops/xlnc/client/contract/build.sh besu-25.9.0.tar.gz source-25.9.0.tar.gz "$lab/client"
bun run xlnc:solo "$lab/client/bin/besu" "$lab/one" devnet
```

[solo.ts](../tools/xlnc/governance/solo.ts) generates disposable identities, pins the Besu module,
checks its own node and test allocation, creates HankoVerifier, EntityRegistryOps, EntityRegistry and XLNCGovernance in
that order, and switches to contract membership at block 4. It checks the transition headers and block
5, then shuts down. It never starts an enduring public validator. The alternative `smoke` profile uses
one-second blocks and switches at 15. The keys are lab-only. Do not fund or reuse them.

The next commands exercise **different** boundaries. The EVM test advances the chain for the notice
periods and the gas-boundary votes. It does not run nine Besu processes. The Runtime cases check
ownership and settlement on BrowserVM. Release tests generate disposable independent ML-DSA keys.

```sh
bun run stand:run --reason xlnc-compile --timeout-ms 180000 -- bash scripts/sync-contract-artifacts.sh
bun run stand:run --reason xlnc-growth --timeout-ms 60000 -- \
  bash -c 'cd jurisdictions && ../node_modules/.bin/hardhat test mocha --no-compile test/governance/company/XLNCGovernance.test.ts'
bun run stand:run --reason xlnc-tests --timeout-ms 60000 -- \
  bun test tools/xlnc core/__tests__/payments/swap/xlnc-*.test.ts
```

For the operator rehearsal, compile once as above, then use a fresh directory outside the checkout.

```sh
lab=$(mktemp -d)
XLNC_REHEARSAL_DIR="$lab/operators" bun run xlnc:operators
```

The command runs the governance suite on an isolated Hardhat chain with accelerated time.
It verifies 1 → 4 → 9 transitions and writes a manifest plus nine operator directories.
Each directory contains public addresses and participation records. Preserve the printed manifest
digest separately. The signatures are checked in memory. The transcript describes a simulated
election and does not establish independence, availability or live consensus among Besu nodes.

For release engineering, keep the local policy and independently authenticated finalized state outside
the bundle. [The tests](../tools/xlnc/releases/release.test.ts) include the field layout. Archive names
are `xlnc-node-VERSION.tar.gz` and `xlnc-react-VERSION.tar.gz`. Offline custodians sign the exact bytes
of `signing-input.bin`. Store the signatures as a JSON object mapping lowercase SHA-256 of the public
SPKI DER to Base64 signatures in `release-signatures.json`. Only the local node path creates a receipt.

```sh
bun --no-env-file tools/xlnc/releases/cli.ts prepare "$policy" "$seq" "$version" "$commit" "$utc" "$bundle"
# Collect signatures and publish the exact manifest digest through the Board.
bun --no-env-file tools/xlnc/releases/cli.ts verify "$policy" "$finalized" "$bundle"
bun --no-env-file tools/xlnc/releases/cli.ts stage "$policy" "$bundle" "$new_directory"
```

## Acceptance before public operation

- Prove independent 1 → 4 → 9 server handovers with production timing, missed rounds, recovery,
  loss of quorum, first successor signatures and a fresh, unrelated full replay. Confirm alarms on
  censorship and prove that the legal and operational diversity policy matches real operators.
- Test the first voted gas increase end to end across live nodes, including an unchanged boundary,
  invalid proposals, state sync and replay. Adapt any remaining fixed-size monitoring and wallet
  header checks to the approved schedule before activation.
- Rehearse Board key loss, C and D replacement cases, unsigned release refusal, cancellation while
  offline, compromised publisher recovery, conflicting pins, stalled rollout and recovery from disk
  exhaustion. Require a clean check and the independent reviews on the exact candidate.
- Resolve direct primary issuance in Runtime. At the original base, reserve admission passed a
  20-byte treasury address to a 32-byte Entity ID validator when attempting to move issuer C to
  collateral. Check the registered issuance path, historical external circulation and treasury
  exceptions against DepositoryOps before opening a primary book. Never disable the statutory lock.
- Demonstrate funded quoting and withdrawals with multiple hubs, relayer risk limits, accounting for
  failed transactions, real distribution reconciliation and independent wallet recovery.
  No production issuer, investment terms or entitlement to sell are established by these tests.
