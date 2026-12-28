# Glossary

**[← Index](readme.md)** | **[Prev: RJEA Cascade](core/rjea-architecture.md)**

[JEA](#jea) is a unified superset of the financial roles of blockchains, DAOs and channels. XLN uses three names for those roles.

- Blockchain → [Jurisdiction](#jurisdiction)
- DAO → [Entity](#entity)
- Two-party channel → [Account](#account)

## Terms

### 1-of-1 board

A signing policy with one authorized signer whose approval is sufficient. Losing access to that signer can prevent the owner from approving new actions.

**Related** [Board](#board) · [Signer](#signer) · [Quorum](#quorum)

### Account

A signed agreement between two Entities that tracks what each owes the other. A fully funded payment channel is the case with both credit limits set to zero. The same Account can support credit, several tokens and conditional payments.

**Examples** Payment channel · Two-party state channel · Correspondent banking

**Related** [Entity](#entity) · [Collateral](#collateral) · [Credit limit](#credit-limit) · [Dispute](#dispute) · [JEA](#jea)

### Account frame

A group of changes to one bilateral agreement at a particular step. Both parties sign the agreed update. Later they can use that signed state to establish what they owe.

**Related** [Account](#account) · [Frame](#frame) · [ACK](#ack) · [Off-chain](#off-chain)

### Account proposal work

A request for a worker to prepare an outgoing Account proposal during the third stage of frame processing. It can identify which queued transactions to include.

**Related** [Worker](#worker) · [Mempool](#mempool) · [Proposal](#proposal)

### Accrued interest

Interest earned or owed for the time that has passed under the signed terms. XLN calculates simple interest on the remaining principal, so unpaid interest earns no further interest.

**Related** [Interest rate](#interest-rate) · [Principal](#principal) · [Late period](#late-period)

### ACK

A signed acknowledgement accepting an Account proposal at a specific height and frame hash. The ack message carries this acceptance on its own.

**Related** [Proposal](#proposal) · [ACK frame](#ack-frame) · [Counterparty](#counterparty)

### ACK frame

The ack_frame message carries a new Account proposal. When it also includes an ACK, the recipient applies the acceptance of the previous frame first.

**Related** [ACK](#ack) · [Proposal](#proposal) · [Input](#input)

### Address

A network identifier for a destination such as a user-controlled account or a contract. Check the chosen network before using it as a payment destination.

**Related** [External balance](#external-balance) · [Token](#token) · [Entity ID](#entity-id)

### Allowance

The amount of a particular token that you let the Depository contract transfer from your external address. Approving an allowance leaves the tokens at your address until a transfer takes place.

**Related** [External balance](#external-balance) · [Unlimited allowance](#unlimited-allowance) · [Move](#move)

### Ask

An offer to sell the base token at a stated price. The lowest ask is the best price currently offered to a buyer.

**Related** [Bid](#bid) · [Order book](#order-book) · [Quote token](#quote-token)

### Asset

Something of value that a party can own or transfer. XLN tracks each asset in its own units and records which network and contract define it.

**Related** [Token](#token) · [Token ID](#token-id) · [Jurisdiction](#jurisdiction)

### Async payment

A payment that gives an offline recipient up to 24 hours to collect. Keep the sending wallet open so it can confirm within two minutes after collection.

**Related** [HTLC](#htlc) · [Instant payment](#instant-payment) · [Hold](#hold)

### Automatic collateral

A wallet setting that requests collateral from a hub when its unsecured debt to you reaches a threshold and the fee fits your limits. The request can cost a fee before the hub deposits the collateral.

**Related** [Soft limit](#soft-limit) · [Hard limit](#hard-limit) · [Fee](#fee)

### Bandwidth

The TRON resource used to send transaction data, measured in bytes. XLN estimates a charge for the full transaction if neither the free nor the staked allowance covers its size.

**Related** [TRON](#tron) · [Energy](#energy) · [Fee](#fee)

### Base fee

The price per unit of gas set by a block on networks that use this pricing rule. The sender's fee limit must cover it for the transaction to be included.

**Related** [Gas price](#gas-price) · [Priority fee](#priority-fee) · [Block](#block)

### Base token

The token whose quantity the order book lists. In a market priced in USDC per WETH, WETH is the base token.

**Related** [Quote token](#quote-token) · [Order book](#order-book) · [Limit order](#limit-order)

### BatchScratch

The contract’s working record of changes for each token during one batch. It lets eligible incoming and outgoing amounts offset each other before balances are committed.

**Related** [J-batch](#j-batch) · [Reserve](#reserve) · [Settlement](#settlement)

### Besu

The software XLNC uses to run an EVM node. The desktop launcher checks the installed build before starting the local observer.

**Related** [Full node](#full-node) · [QBFT](#qbft) · [XLNC](#xlnc)

### Bid

An offer to buy the base token at a stated price. The highest bid is the best price currently offered to a seller.

**Related** [Ask](#ask) · [Order book](#order-book) · [Base token](#base-token)

### Bilateral netting

Two parties offset what they owe in the same token. If one owes 70 and the other owes 50, they can settle the difference of 20 in a single direction.

**Related** [Account](#account) · [Net balance](#net-balance) · [Settlement](#settlement)

### Block

A numbered step in a Jurisdiction's history that records an ordered group of transactions. One transaction can carry several XLN operations in a J-batch.

**Related** [Block header](#block-header) · [Block body](#block-body) · [J-batch](#j-batch)

### Block body

The part of a block containing its ordered transactions. An XLNC node using SNAP sync can keep older headers without downloading all the corresponding bodies.

**Related** [Block header](#block-header) · [SNAP sync](#snap-sync) · [Historical data](#historical-data)

### Block hash

The identifier calculated from a block's header under that chain's rules. It lets XLN distinguish different blocks reported at the same height.

**Related** [Block header](#block-header) · [Block height](#block-height) · [Checkpoint](#checkpoint)

### Block header

The compact part of a block that identifies its parent and summarizes its contents. On EVM networks it includes the state root and a separate value used to check transaction receipts.

**Related** [Block body](#block-body) · [State root](#state-root) · [Receipt proof](#receipt-proof)

### Block height

A block's position in a chain, starting at zero for the genesis block. XLN uses both height and hash to identify the block it checked.

**Related** [Genesis](#genesis) · [Block hash](#block-hash) · [Scanned height](#scanned-height)

### Board

An Entity’s rule for deciding whose approvals count and how much each is worth. A two-of-three multisig wallet is one example. Another Board might give one director twice the voting weight of another.

**Examples** Multisig · Signing policy

**Related** [Hanko](#hanko) · [Quorum](#quorum) · [Signer](#signer) · [Governance](#governance)

### Book

The records and rules a party uses to coordinate actions across several Accounts. For example, an exchange can match orders from different customers while keeping their individual balances separate.

**Related** [Paybook](#paybook) · [Order book](#order-book) · [Lendbook](#lendbook) · [Clearing](#clearing)

### C2R

Collateral to reserve. Both parties sign to release agreed funds from an Account’s locked collateral into a reserve.

**Related** [Collateral](#collateral) · [Reserve](#reserve) · [R2C](#r2c)

### Candidate

The proposed next state and outputs a machine prepares before commit. Entity validators can replay a candidate while the previous state remains in force.

**Related** [State](#state) · [Precommit](#precommit) · [Validator](#validator)

### Chain ID

A number identifying the network a transaction targets. XLN also checks the expected contracts when attaching to a Jurisdiction because one chain can host several deployments.

**Related** [Jurisdiction](#jurisdiction) · [Genesis](#genesis) · [XLNC](#xlnc)

### Checkpoint

A known point in history used to start or verify recovery. XLNC checks a block's height, hash and state root, while the Runtime uses a saved state to replay later frames.

**Related** [Block hash](#block-hash) · [Snapshot](#snapshot) · [Replay](#replay)

### Clause

A condition in a signed agreement that can change what the parties owe. A payment might depend on someone revealing a specific secret before a deadline.

**Related** [ClauseEvaluator](#clauseevaluator) · [HTLC](#htlc) · [Account](#account)

### ClauseEvaluator

The contract component that calculates the effect of a condition when an agreement goes to dispute. It uses the signed terms and the evidence provided by the parties.

**Related** [Clause](#clause) · [Court](#court) · [ProofBody](#proofbody)

### Clearing

The process of working out who owes what before funds move. A clearinghouse can act as one Entity with a separate Account for each member.

**Related** [Bilateral netting](#bilateral-netting) · [Entity](#entity) · [Settlement](#settlement)

### Collateral

Tokens locked in a Jurisdiction for one Account. They serve an escrow function. With 100 tokens locked, the parties’ secured shares always add up to 100. Any further credit depends on the borrower’s ability to repay.

**Examples** Escrow · Initial margin

**Related** [Secured balance](#secured-balance) · [R2C](#r2c) · [C2R](#c2r)

### Confirmation

Evidence that a transaction has entered the chain and gained the required depth. XLN's watcher can wait for a configured number of later blocks before processing an event.

**Related** [Block height](#block-height) · [RPC watcher](#rpc-watcher) · [Finality](#finality)

### Consensus

The rules for agreeing on a change. Two counterparties agree on an Account frame, while an Entity needs approval from its configured set of signers under its voting rules.

**Related** [Counterparty](#counterparty) · [Board](#board) · [ACK](#ack)

### Contract address

The location of deployed code on one network. Two deployments of the same code can hold different funds and enforce separate agreements.

**Related** [Address](#address) · [Depository](#depository) · [Jurisdiction](#jurisdiction)

### Control shares

Shares that carry voting power over an organization’s governance. The number of these shares a holder controls determines their weight in the applicable shareholder votes.

**Related** [Board](#board) · [Dividend shares](#dividend-shares) · [EntityRegistry](#entityregistry)

### Counter-dispute

A response filed before a dispute deadline, for example to present a newer signed balance. An authorized service can submit this response for an offline party.

**Related** [Dispute](#dispute) · [Watchtower](#watchtower) · [ProofBody](#proofbody)

### Counterparty

The other Entity in a bilateral Account. Each party can propose a change and check the proposal received from the other.

**Related** [Account](#account) · [Entity](#entity) · [Proposal](#proposal)

### Court

The part of the contract system that resolves a disagreement using signed Account data. It checks the claims and applies the result to collateral, reserves and any remaining debt.

**Related** [Dispute](#dispute) · [ProofBody](#proofbody) · [Clause](#clause)

### Credit limit

The largest unsecured amount one party agrees the other may owe in a particular token. A bank granting an overdraft of 50 lets its customer borrow up to 50. Cutting that limit affects new borrowing. It leaves existing debt in place.

**Examples** Overdraft · Credit line

**Related** [Exposure](#exposure) · [Unsecured balance](#unsecured-balance) · [Reserve–credit bound](#reservecredit-bound)

### Crontab

The Entity's schedule of recurring tasks and one-time actions, such as a dispute deadline. It uses recorded frame time so replay triggers the same work.

**Related** [Frame timestamp](#frame-timestamp) · [Dispute](#dispute) · [Replay](#replay)

### Cross-swap

An exchange in which you pay from an Account in one Jurisdiction and receive in another. The two sides are linked so the same fraction of the order settles on each network.

**Related** [Swap](#swap) · [Jurisdiction](#jurisdiction) · [Partial fill](#partial-fill)

### Custody

The arrangement that determines who has the authority to move an asset. A custodian may control a signing key, while a self-custody wallet leaves that authority with its owner.

**Related** [Signer](#signer) · [Wallet](#wallet) · [Allowance](#allowance)

### Daily root

A single hash summarizing the deployments, observed blocks and available state roots in the daily record from xln.finance. The planned XLNC startup compares that record with the local network settings.

**Related** [Checkpoint](#checkpoint) · [State root](#state-root) · [XLNC](#xlnc)

### Default

A failure to pay an obligation when it is due. Locked funds can cover part of the amount. The lender still bears the risk that the borrower cannot repay the rest.

**Related** [Collateral](#collateral) · [Exposure](#exposure) · [Enforceable debt](#enforceable-debt)

### Delta

The signed position of the Left party for one token in an Account. Between zero and the collateral amount, it is Left’s share of the collateral. Values outside that interval represent credit in use.

**Related** [Left and Right](#left-and-right) · [Credit limit](#credit-limit) · [Collateral](#collateral)

### Demand savings

Savings you can ask to withdraw at any time with the simple interest earned so far. The signed rate covers up to 365 days and both parties must agree to renew it for further interest.

**Related** [Savings](#savings) · [Accrued interest](#accrued-interest) · [Withdrawal queue](#withdrawal-queue)

### Depository

The contract that holds reserves and collateral and applies approved transfers. A change in its balances becomes visible to the wallet as the network confirms the transaction.

**Related** [Reserve](#reserve) · [Collateral](#collateral) · [J-batch](#j-batch)

### Determinism

The rule that the same starting state, ordered input and recorded context must produce identical state and outputs on every run.

**Related** [State](#state) · [Replay](#replay) · [JOIN](#join)

### Direct payment

A payment between two Entities that already share an Account. The parties update that Account without routing the payment through a hub.

**Related** [Account](#account) · [Payment route](#payment-route) · [Trusted payment](#trusted-payment)

### Dispute

A request for the contracts to enforce a signed agreement when the parties cannot settle together. The other party has a limited time to respond with evidence.

**Related** [Court](#court) · [Counter-dispute](#counter-dispute) · [Watchtower](#watchtower) · [Unilateral exit](#unilateral-exit)

### Dispute window

The time allowed to submit a competing signed Account state. A separate call finalizes the dispute. Some payment or swap conditions require the parties to wait for a later deadline.

**Related** [Dispute](#dispute) · [Watchtower](#watchtower) · [Counter-dispute](#counter-dispute)

### Dividend shares

Shares that give their holders a claim on distributions made for that class. Holding these shares alone grants no votes assigned to the control class.

**Related** [Control shares](#control-shares) · [EntityRegistry](#entityregistry) · [Asset](#asset)

### Energy

The TRON resource used to run smart contracts. XLN estimates how much of a call the available Energy covers and how much the signer may have to pay in TRX.

**Related** [TRON](#tron) · [Bandwidth](#bandwidth) · [Signer](#signer)

### Enforceable debt

The shortfall recorded when collateral and the debtor’s available reserve cannot cover a dispute outcome. The Depository collects the debt from the debtor’s reserve of the same token, in queue order.

**Related** [Reserve](#reserve) · [Outstanding debt](#outstanding-debt) · [Court](#court)

### Enforcement

Applying the rules of a signed agreement when the parties stop cooperating. For example, either party can ask the Court to decide how to distribute the tokens locked for their Account.

**Related** [Jurisdiction](#jurisdiction) · [Dispute](#dispute) · [Court](#court)

### Entity

A party that can hold reserves, authorize actions and enter agreements in its own name. A person can act alone. A decentralized autonomous organization (DAO) can act through a group whose approvals carry different weights. Both are Entities.

**Examples** DAO · Individual · Company · Clearinghouse

**Related** [Account](#account) · [Board](#board) · [Hanko](#hanko) · [JEA](#jea)

### Entity ID

The identifier XLN uses for a party to a payment or agreement. It can identify an organization even if the people authorized to sign for it change.

**Related** [Entity](#entity) · [EntityRegistry](#entityregistry) · [Signer](#signer)

### EntityRegistry

The contract that records registered identities and the rules for who may act on their behalf. It also records the shares associated with an organization.

**Related** [Numbered Entity](#numbered-entity) · [Board](#board) · [Control shares](#control-shares) · [Jurisdiction identity](#jurisdiction-identity)

### ERC-20

A common interface for tokens on EVM networks. It defines actions such as transferring tokens and granting an address permission to spend up to a stated amount.

**Related** [Allowance](#allowance) · [Token](#token) · [EVM](#evm)

### EVM

The Ethereum Virtual Machine runs smart contracts on compatible networks. XLN uses it to execute operations such as moving funds into a reserve or settling an Account.

**Related** [Jurisdiction](#jurisdiction) · [Gas](#gas) · [Settlement](#settlement)

### EVM nonce

The sequence number of a transaction from one sending address on an EVM network. When replacing a pending transaction to offer a higher fee, XLN keeps the same sender, nonce and contract call.

**Related** [EVM](#evm) · [Signer](#signer) · [Priority fee](#priority-fee)

### Exposure

The amount one party stands to lose if the other fails to pay. If a claim for 80 tokens has 60 tokens of backing, 20 tokens are exposed to the other party’s default.

**Related** [Credit limit](#credit-limit) · [Collateral](#collateral) · [Default](#default)

### External balance

The amount of a token held at your own address on a network. The Assets screen lists it separately from money in your reserve and Accounts.

**Related** [Reserve](#reserve) · [Allowance](#allowance) · [Move](#move)

### Fee

An amount charged for a service or transaction. A hub can charge for forwarding a payment, while a network charges separately for executing a transaction.

**Related** [Route fee](#route-fee) · [Foundation fee](#foundation-fee) · [Gas](#gas)

### Finality

The point at which a network's rules treat a block as settled. XLN also tracks how much of that history each Entity has accepted into its own state.

**Related** [Confirmation](#confirmation) · [QBFT](#qbft) · [Finalized height](#finalized-height)

### Finalized height

The latest Jurisdiction block through which an Entity has committed its view of chain history. Different Entities can reach this point at different times.

**Related** [Entity](#entity) · [Scanned height](#scanned-height) · [Watcher cursor](#watcher-cursor)

### Fixed-term savings

Savings held for an agreed period to earn the stated return. Withdrawing early returns the principal without the interest for that term.

**Related** [Principal](#principal) · [Interest rate](#interest-rate) · [Demand savings](#demand-savings)

### Foundation

Entity number 1 in a specific registry. Its authority, assets and fees belong to that deployment, so another registry’s first Entity is a separate organization.

**Related** [Numbered Entity](#numbered-entity) · [Foundation fee](#foundation-fee) · [Board](#board)

### Foundation fee

When the fee is enabled, the submitting Entity pays a fixed amount in a reserve token once per batch with at least six eligible operations. Entity 1 is exempt. Each reserve-to-reserve transfer, collateral addition, collateral release or settlement counts once, regardless of its value.

**Related** [J-batch](#j-batch) · [Foundation](#foundation) · [Fee](#fee)

### Frame

An ordered record of one step in a machine's history. A RuntimeFrame records the applied input, the resulting state hash and a digest of the outgoing messages.

**Related** [Height](#height) · [Frame timestamp](#frame-timestamp) · [Output](#output) · [Account frame](#account-frame)

### Frame timestamp

The time recorded for a frame. Every validator uses that same time when checking deadlines and replaying the work.

**Related** [Frame](#frame) · [Crontab](#crontab) · [Replay](#replay)

### Full node

Software that keeps local chain state and checks new blocks. The XLNC desktop design uses a non-voting full node that can discard older block data.

**Related** [Besu](#besu) · [SNAP sync](#snap-sync) · [Historical data](#historical-data)

### Gas

A unit of work for an EVM transaction. XLN estimates the gas needed for a contract call and quotes any Foundation charge separately.

**Related** [Gas price](#gas-price) · [Gas limit](#gas-limit) · [Foundation](#foundation)

### Gas limit

The most gas a transaction or block may use. XLN checks the current block limit and any lower transaction limit that applies to the network.

**Related** [Gas](#gas) · [Block](#block) · [Chain ID](#chain-id)

### Gas price

The amount of the network's own coin paid for each unit of gas used. XLN uses the network quote and the payer's spending limit to estimate the funds needed before signing.

**Related** [Gas](#gas) · [Base fee](#base-fee) · [Priority fee](#priority-fee)

### Genesis

The first block of a chain and the initial settings used to create it. The XLNC observer compares the first block's hash with the expected network identity before accepting a checkpoint.

**Related** [Chain ID](#chain-id) · [Block hash](#block-hash) · [Checkpoint](#checkpoint)

### Governance

The rules for choosing who can act for an organization and how those rules can change. A vote can propose a new Board. The change takes effect when the proposal is activated after the required delay.

**Related** [Entity](#entity) · [Board](#board) · [Control shares](#control-shares)

### Hanko

A record showing that an Entity approved a particular action under its signing rules. It serves the role of a corporate seal and can combine approvals from people or other Entities.

**Examples** Corporate seal · Board resolution

**Related** [Board](#board) · [Quorum](#quorum) · [Signer](#signer)

### Hard limit

The most unsecured debt you agree to accept from the other party in a given token. Lowering this limit can restrict new payments while existing debt remains due.

**Related** [Soft limit](#soft-limit) · [Credit limit](#credit-limit) · [Receive capacity](#receive-capacity)

### HashLadder

A commitment used when a trade spans two networks. The evidence revealed on one network lets the other side establish what fraction of the trade was filled.

**Related** [Cross-swap](#cross-swap) · [Partial fill](#partial-fill) · [Pull clause](#pull-clause)

### Height

The sequence number of a frame or block within one history. An Account frame and a Jurisdiction block can have different heights for the same payment.

**Related** [Frame](#frame) · [Jurisdiction](#jurisdiction) · [Finalized height](#finalized-height)

### Historical data

Older blocks, transactions and receipts that XLN may need to check a past event. A node can be current while lacking the receipt for the original contract deployment.

**Related** [Full node](#full-node) · [Block body](#block-body) · [Transaction receipt](#transaction-receipt)

### Hold

A temporary reservation of capacity for an operation such as a pending payment or an open order. If the operation ends without spending the full amount, the unused capacity becomes available again.

**Related** [Send capacity](#send-capacity) · [HTLC](#htlc) · [Resting order](#resting-order)

### Hop

One step from an Entity to the next through their shared Account. A route through one hub has two hops.

**Related** [Payment route](#payment-route) · [Account](#account) · [Route fee](#route-fee)

### HTLC

A hash time-locked contract reserves a payment until someone reveals a matching secret before the deadline. The terms also specify how the parties can release the hold if time runs out.

**Related** [Clause](#clause) · [Hold](#hold) · [Payment route](#payment-route)

### Hub

A party that opens Accounts with many others and can forward payments, exchange assets or offer loans. Its available balances, fees and credit policy determine which requests it can serve.

**Related** [Payment route](#payment-route) · [Lending](#lending) · [Swap](#swap)

### Hub invitation

A link that identifies a party and its network so the recipient can review opening an Account. The recipient still decides whether to open it and how much credit to offer.

**Related** [Hub](#hub) · [Account](#account) · [Credit limit](#credit-limit)

### Input

A message or batch that tells one machine what to process. A RuntimeInput can carry local commands, EntityInput messages for specific signers and JInput batches for named Jurisdictions.

**Related** [Tx](#tx) · [Output](#output) · [Runtime](#runtime)

### Instant payment

A payment mode for two wallets that are online together. The route holds funds until the payment succeeds or the lock is released.

**Related** [HTLC](#htlc) · [Async payment](#async-payment) · [Hold](#hold)

### Interest rate

The percentage used to calculate interest on principal. XLN quotes demand savings per year and fixed savings or loans for the selected term.

**Related** [Principal](#principal) · [Accrued interest](#accrued-interest) · [Term loan](#term-loan)

### Invoice

A request for payment that names the recipient, network and token and can include an amount and a note. Leaving the amount open lets the payer choose how much to send.

**Related** [Payment link](#payment-link) · [Payment receipt](#payment-receipt) · [Receive capacity](#receive-capacity)

### J-batch

A group of instructions a party submits to a Jurisdiction together. One submission can transfer reserves, change collateral and settle several Accounts.

**Related** [Foundation fee](#foundation-fee) · [Settlement](#settlement) · [BatchScratch](#batchscratch)

### JEA

Jurisdiction, Entity and Account are the three financial roles in XLN. A Jurisdiction enforces agreements, an Entity authorizes actions and an Account records what two Entities agree to. For example, when two shops trade, each shop is an Entity. They sign the balance of their Account and can ask a Jurisdiction to settle it.

**Related** [Jurisdiction](#jurisdiction) · [Entity](#entity) · [Account](#account) · [RJEA](#rjea)

### JEvent

A Jurisdiction event decoded from a contract log and identified by its block number, block hash and transaction hash. An Entity can use it to apply a confirmed settlement.

**Related** [Jurisdiction](#jurisdiction) · [RPC watcher](#rpc-watcher) · [Settlement](#settlement)

### JOIN

The point where the engine waits for parallel work to finish and restores results to their original input positions. This keeps the outcome independent of which worker finished first.

**Related** [Worker](#worker) · [Determinism](#determinism) · [Input](#input)

### Journal tail

The ordered frames after a particular checkpoint. A recovery bundle identifies the base checkpoint by height and hash so the frames apply to the right history.

**Related** [Recovery bundle](#recovery-bundle) · [Checkpoint](#checkpoint) · [Height](#height)

### Jurisdiction

The system that holds reserves, settles transfers and enforces signed agreements. A blockchain can host several Jurisdictions, each with its own settlement contracts. An interbank settlement system and a court perform parts of the same role.

**Examples** Blockchain · Rollup · Interbank settlement system

**Related** [Entity](#entity) · [Depository](#depository) · [Court](#court) · [Jurisdiction identity](#jurisdiction-identity) · [JEA](#jea) · [Enforcement](#enforcement)

### Jurisdiction identity

The chain ID and the address of the Depository together identify a settlement system in XLN. Two deployments on one blockchain can have different contracts and separate balances. Changing the RPC alone leaves the identity unchanged.

**Related** [Jurisdiction](#jurisdiction) · [Chain ID](#chain-id) · [Depository](#depository) · [RPC](#rpc) · [On-chain](#on-chain)

### Late period

The agreed time after a loan comes due during which simple interest can continue to accrue. When it ends, the borrower still owes the unpaid balance.

**Related** [Term loan](#term-loan) · [Accrued interest](#accrued-interest) · [Repayment](#repayment)

### Lazy Entity

An identity derived from its initial signing rules. It lets a party begin signing without first paying for a registration transaction.

**Related** [Board](#board) · [Hanko](#hanko) · [Numbered Entity](#numbered-entity)

### Left and Right

The two sides of an Account, ordered by Entity ID so both parties calculate the same result. The side with the smaller identifier is Left, regardless of who started the payment.

**Related** [Account](#account) · [Delta](#delta) · [Entity ID](#entity-id)

### Lendbook

The Entity's record of savings and loans. It tracks which funds are committed to borrowers and which repayments or withdrawals remain due for each token.

**Related** [Book](#book) · [Token](#token) · [Credit limit](#credit-limit)

### Lending

The wallet screen for comparing hub rates, saving funds and requesting or repaying loans. Each hub reports savings and loans separately for each token.

**Related** [Savings](#savings) · [Term loan](#term-loan) · [Hub](#hub)

### Lending facility

A hub's approval for a specific borrower to request a loan in one token for an agreed term, up to a set amount and before expiry. The borrower still has to request the payout.

**Related** [Term loan](#term-loan) · [Principal](#principal) · [Receive capacity](#receive-capacity)

### Limit order

An instruction to trade at a specified price or better. A buyer sets the highest acceptable price and a seller sets the lowest.

**Related** [Order book](#order-book) · [Resting order](#resting-order) · [Partial fill](#partial-fill)

### Liquidity

The amount available to carry out a transfer or trade now. A hub may hold funds overall but lack capacity in the required token or on the requested route.

**Related** [Hub](#hub) · [Send capacity](#send-capacity) · [Receive capacity](#receive-capacity)

### Logical shard

One of 4,096 stable groups of Accounts selected by the first three hexadecimal digits of the Account key. Changing the number of workers leaves those groups intact.

**Related** [Account](#account) · [Worker](#worker) · [JOIN](#join)

### Mainnet

A production network where transactions can move real assets. XLNC's planned mainnet has chain ID 2050 and requires a separate deployment and launch approval.

**Related** [XLNC](#xlnc) · [Chain ID](#chain-id) · [Testnet](#testnet)

### Materialization

The process of writing the current state to storage at a known height. Recovery can start there and replay just the later frames.

**Related** [Checkpoint](#checkpoint) · [Storage head](#storage-head) · [Replay](#replay)

### Mempool

The queue of work waiting for a machine to process. An Account can keep transactions here while it waits for the counterparty to accept an earlier proposal.

**Related** [Input](#input) · [Proposal](#proposal) · [ACK](#ack)

### Minimum received

The least you agree to receive after the hub's trading fee for a full swap at your limit price. A partial fill covers only the portion that trades.

**Related** [Swap](#swap) · [Limit order](#limit-order) · [Partial fill](#partial-fill)

### MML

The Roman numeral for 2050. In XLN it names the goal of making a majority of active financial relationships between independent parties signed and enforceable by that year.

**Related** [XLN](#xln) · [Account](#account) · [Dispute](#dispute)

### Move

The wallet screen for transferring funds between an external address, a reserve and an Account. The route you choose determines whether the transfer goes directly to the network or into a batch for signing.

**Related** [External balance](#external-balance) · [Reserve](#reserve) · [J-batch](#j-batch)

### Multisignature

A signing arrangement that involves several authorized keys. For example, a treasury can require two of its three directors to approve a payment.

**Related** [Board](#board) · [Quorum](#quorum) · [Hanko](#hanko)

### Net balance

For one token, the wallet adds your external balance, reserve and amounts due to you in Accounts, then subtracts what you owe. A debt awaiting collection from someone else's reserve counts only after payment.

**Related** [External balance](#external-balance) · [Outstanding debt](#outstanding-debt) · [Send capacity](#send-capacity)

### Network invitation

A link that fills in details of an existing Jurisdiction for someone else to review. The recipient checks the network, connection and contract addresses before adding it.

**Related** [Jurisdiction](#jurisdiction) · [RPC](#rpc) · [Address](#address)

### Numbered Entity

An identity assigned a number by a specific registry contract. The same number in another registry can refer to a different organization.

**Related** [Entity ID](#entity-id) · [EntityRegistry](#entityregistry) · [Foundation](#foundation)

### Off-chain

An update that the parties agree to without submitting a transaction to a blockchain. For example, two parties can sign a series of payments and submit only their final settlement.

**Related** [Account frame](#account-frame) · [On-chain](#on-chain) · [Bilateral netting](#bilateral-netting)

### On-chain

An action that a blockchain records and executes. Moving tokens from an Entity’s reserve into collateral is one example. Each party can check the resulting transaction receipt.

**Related** [Jurisdiction](#jurisdiction) · [Off-chain](#off-chain) · [Transaction receipt](#transaction-receipt)

### Operator

A person or organization responsible for running a service. In XLNC governance, an operator can use a separate approval key from the one a validator uses to produce blocks.

**Related** [Hub](#hub) · [Validator](#validator) · [XLNC](#xlnc)

### Order book

An Entity’s list of buy and sell orders for an asset pair. The Orderbook engine matches compatible offers and keeps the unfilled quantity at each price.

**Related** [Bid](#bid) · [Ask](#ask) · [Base token](#base-token)

### Outbox

The durable record of outgoing messages saved with a Runtime frame. If the process stops before delivery, recovery can resume sending the pending messages.

**Related** [WAL](#wal) · [Output](#output) · [Peer](#peer)

### Output

A result that one machine passes to its parent. For example, an AccountOutput tells an Entity how much of an offer remains after a trade.

**Related** [Input](#input) · [Frame](#frame) · [Order book](#order-book)

### Outstanding debt

The part of a dispute award that remains unpaid after the available collateral and reserve are used. The Depository pays the oldest debts first from the debtor’s reserve of the same token.

**Related** [Reserve](#reserve) · [Dispute](#dispute) · [Net balance](#net-balance)

### Overlay

A temporary record of changes waiting to be written to storage. The Runtime uses it to identify which Entities, Accounts and Books need updating.

**Related** [Transients](#transients) · [Materialization](#materialization) · [State](#state)

### Partial fill

A trade that completes only part of an order. For example, if a buyer orders ten tokens and receives four, six remain unfilled.

**Related** [Limit order](#limit-order) · [Order book](#order-book) · [Cross-swap](#cross-swap)

### Paybook

The Entity's record of payments in progress. It links incoming and outgoing payment locks so a forwarding Hub can tell when a refund is safe.

**Related** [Book](#book) · [Hub](#hub) · [HTLC](#htlc)

### Payment link

A shareable link that opens an invoice in the payer's wallet for review. Scanning its QR code opens the same request and the payer still chooses whether to send.

**Related** [Invoice](#invoice) · [Payment route](#payment-route) · [Wallet](#wallet)

### Payment receipt

The wallet's record of a payment outcome after it has saved the result. A pending submission can still fail, so check the outcome before treating an invoice as paid.

**Related** [Invoice](#invoice) · [Settlement](#settlement) · [Wallet](#wallet)

### Payment route

The sequence of Accounts a payment uses to reach its recipient. The sender and recipient can share one Account or connect through one or more hubs.

**Related** [Hop](#hop) · [Route quote](#route-quote) · [Hub](#hub)

### Peer

The other endpoint of a network connection. A peer can relay a message on behalf of an Account counterparty.

**Related** [Runtime](#runtime) · [Counterparty](#counterparty) · [Outbox](#outbox)

### Precommit

A validator's signed support for a specific proposed Entity frame and the associated items it must authorize. The proposer collects these signatures to meet the required voting threshold.

**Related** [Validator](#validator) · [Hanko](#hanko) · [Candidate](#candidate)

### Principal

The amount saved or borrowed before interest. On a loan, the remaining principal falls as payments cover the interest due and then reduce the amount borrowed.

**Related** [Accrued interest](#accrued-interest) · [Repayment](#repayment) · [Savings](#savings)

### Priority fee

The tip per unit of gas offered to the block producer on networks that support it. XLN can raise the tip on a pending transaction within the payer's approved limits.

**Related** [Base fee](#base-fee) · [Gas price](#gas-price) · [EVM nonce](#evm-nonce)

### Private key

Secret data used to produce signatures for an address. Anyone who obtains it can sign as that key holder.

**Related** [Signer](#signer) · [Recovery phrase](#recovery-phrase) · [Address](#address)

### Proof

Evidence that lets someone check a specific claim. A proof of inclusion, for example, connects one transaction receipt to a value recorded in a block header.

**Related** [Receipt proof](#receipt-proof) · [Hanko](#hanko) · [Dispute](#dispute)

### ProofBody

The Account data presented in a dispute, including token amounts, conditions and each party's response time. The dispute proof carries the sequence number separately.

**Related** [Proof](#proof) · [Dispute](#dispute) · [Clause](#clause)

### Proposal

A candidate Account frame sent to the counterparty for review and signing. It includes the ordered transactions and the expected state root.

**Related** [Account](#account) · [Counterparty](#counterparty) · [ACK](#ack)

### Pull clause

A signed condition that lets one party claim an amount when it supplies the agreed evidence. In a trade across networks that evidence can specify a partial fill.

**Related** [Clause](#clause) · [HashLadder](#hashladder) · [Cross-swap](#cross-swap)

### QBFT

The agreement rules XLNC uses to accept blocks signed by enough distinct validators. In the isolated four-validator network, three signatures are required for a new block.

**Related** [Validator](#validator) · [Block](#block) · [Finality](#finality)

### Quorum

The minimum approval needed for a decision. For example, a board of three people with equal votes might require any two of them to sign.

**Related** [Board](#board) · [Consensus](#consensus) · [Validator](#validator)

### Quote token

The token used to express the price of one base token. A price of 3,000 USDC per WETH makes USDC the quote token.

**Related** [Base token](#base-token) · [Bid](#bid) · [Ask](#ask)

### R2C

Reserve to collateral. A party locks some of its reserve to back an Account and can do so without waiting for the counterparty to sign.

**Related** [Reserve](#reserve) · [Collateral](#collateral) · [C2R](#c2r)

### R2R

Reserve to reserve. The Depository moves tokens from one party’s reserve to another party’s reserve on the same network.

**Related** [Reserve](#reserve) · [J-batch](#j-batch) · [R2C](#r2c)

### RCPAN

Reserve–Credit Provable Account Network is the model behind an XLN Account. Collateral and credit limits determine how much new debt each party can take on for each token.

**Related** [Reserve](#reserve) · [Credit limit](#credit-limit) · [Collateral](#collateral) · [Reserve–credit bound](#reservecredit-bound)

### Rebalance

A change that restores a useful split of funds between reserves and Accounts. A hub can add collateral to a busy Account so more payments can go through.

**Related** [Automatic collateral](#automatic-collateral) · [R2C](#r2c) · [Liquidity](#liquidity)

### Receipt proof

Evidence that a particular transaction receipt belongs to an EVM block. The verifier checks it against the receipts root in the block header.

**Related** [Proof](#proof) · [JEvent](#jevent) · [RPC watcher](#rpc-watcher)

### Receive capacity

How much of a token an Account can accept for you now. A payment that would increase what the other party owes you must fit within your remaining credit limits.

**Related** [Credit limit](#credit-limit) · [Send capacity](#send-capacity) · [Unsecured balance](#unsecured-balance)

### Recovery bundle

A signed package containing a Runtime snapshot or a sequence of later frames. Restoration verifies the package and checks that the available history reaches the requested height consistently.

**Related** [Snapshot](#snapshot) · [Journal tail](#journal-tail) · [Replay](#replay)

### Recovery phrase

An ordered list of words from which a wallet can recreate its signing keys. Restoring current signed agreements may also require a backup of Account data.

**Related** [Private key](#private-key) · [Recovery bundle](#recovery-bundle) · [Account](#account)

### Reorganization

A change in which recent blocks a node considers part of the chain. A wallet may need to check an event again if the block that contained it has been replaced.

**Related** [Finality](#finality) · [RPC watcher](#rpc-watcher) · [Block hash](#block-hash)

### Repayment

A payment toward a loan that covers accrued interest first and then reduces the principal. A partial repayment keeps the original due date.

**Related** [Principal](#principal) · [Accrued interest](#accrued-interest) · [Term loan](#term-loan)

### Replay

The process of applying recorded inputs in order from a known starting state. The engine compares the result with saved hashes before resuming live work.

**Related** [Checkpoint](#checkpoint) · [WAL](#wal) · [Determinism](#determinism)

### Replica

A running local instance of a state machine. It holds the committed state together with work in progress, such as queued transactions and proposals awaiting approval.

**Related** [State](#state) · [Mempool](#mempool) · [Candidate](#candidate)

### Reserve

Tokens a party holds in the Depository on a particular network. This balance can fund other transfers or collateral, subject to any debts the contract must collect first.

**Related** [Depository](#depository) · [External balance](#external-balance) · [Outstanding debt](#outstanding-debt)

### Reserve–credit bound

The range that limits new credit exposure for one token. Locked collateral covers the middle of the range. Each party can extend the range on one side by granting credit to the other. With both limits at zero, only collateral backs new payments. Parties can still repay or offset debt above a reduced limit.

**Related** [RCPAN](#rcpan) · [Delta](#delta) · [Credit limit](#credit-limit) · [Collateral](#collateral)

### Resting order

An order already on a hub's order book that is waiting for a matching trade. The open amount ties up capacity until the order fills or closes.

**Related** [Limit order](#limit-order) · [Hold](#hold) · [Waiting order](#waiting-order)

### RJEA

Runtime, Jurisdiction, Entity and Account describe how XLN runs. The Runtime stores data, schedules work and carries messages. The other three roles determine who can act, what the parties agree to and where they can enforce it.

**Related** [Runtime](#runtime) · [JEA](#jea) · [Frame](#frame)

### Route fee

The total that hubs charge to forward a payment along the selected route. The wallet adds it to the amount intended for the recipient.

**Related** [Sender amount](#sender-amount) · [Route quote](#route-quote) · [Hub](#hub)

### Route quote

A preview of a payment path showing what the recipient gets, what the hubs charge and what the sender pays. Available capacity can change before the payment starts.

**Related** [Payment route](#payment-route) · [Route fee](#route-fee) · [Sender amount](#sender-amount)

### RPC

Remote procedure call, a way for XLN to ask a node for data or submit a signed transaction. For example, the wallet can ask which block contains a settlement.

**Related** [Full node](#full-node) · [RPC watcher](#rpc-watcher) · [Transaction receipt](#transaction-receipt)

### RPC watcher

The component that reads blocks and events from a Jurisdiction through RPC. It checks the required evidence and passes relevant observations to local Entity replicas.

**Related** [RPC](#rpc) · [JEvent](#jevent) · [Watcher cursor](#watcher-cursor)

### Runtime

The local engine that runs Entity and Account replicas. It records each frame before sending messages or submitting work to a Jurisdiction.

**Related** [Replica](#replica) · [Frame](#frame) · [WAL](#wal) · [RJEA](#rjea)

### Saved block

The latest network height that an Entity has confirmed and stored. On restart the wallet checks that saved point against the network before trusting newer events.

**Related** [Scanned height](#scanned-height) · [Finalized height](#finalized-height) · [RPC watcher](#rpc-watcher)

### Savings

Money you lend to a hub from your own funds in an Account. The hub owes you under the signed savings terms even if one of its borrowers falls behind.

**Related** [Demand savings](#demand-savings) · [Fixed-term savings](#fixed-term-savings) · [Principal](#principal)

### Scanned height

The latest block the watcher has checked in its current scan. An Entity may still be processing observations from those blocks.

**Related** [RPC watcher](#rpc-watcher) · [Finalized height](#finalized-height) · [Watcher cursor](#watcher-cursor)

### Secured balance

The portion of an Account balance covered by locked collateral. The parties can release the collateral together, or either party can start a dispute so the contracts can distribute it.

**Related** [Collateral](#collateral) · [Unsecured balance](#unsecured-balance) · [Settlement](#settlement)

### Send capacity

How much of a token you can send through an Account after allowing for funds already on hold. The total can include credit available to you, so using it all may leave you owing money.

**Related** [Hold](#hold) · [Credit limit](#credit-limit) · [Receive capacity](#receive-capacity)

### Sender amount

The total the payer needs to send through the first Account on a route. If the recipient gets 10 tokens and the route fee is 0.02 tokens, the sender pays 10.02 tokens.

**Related** [Route fee](#route-fee) · [Send capacity](#send-capacity) · [Hop](#hop)

### Settlement

A change agreed by both parties that makes their balance or collateral adjustment effective on the network. Many earlier payments can contribute to one settlement.

**Related** [Account](#account) · [J-batch](#j-batch) · [Dispute](#dispute) · [Bilateral netting](#bilateral-netting)

### Signer

A person, device or program that uses a key to authorize a specific action. The rules of an Entity determine when this signature is sufficient.

**Related** [Hanko](#hanko) · [Board](#board) · [Private key](#private-key)

### Smallest unit

The smallest amount of a token that can move or appear in a signed balance. One unit of a token with six decimals is 0.000001 tokens.

**Related** [Token decimals](#token-decimals) · [Asset](#asset)

### Smart contract

A program stored on a network that applies rules when a transaction calls it. The XLN Depository is one example.

**Related** [Contract address](#contract-address) · [EVM](#evm) · [Depository](#depository)

### SNAP sync

A way for a node to catch up by downloading recent chain state from peers. The XLNC observer checks a checkpoint and can skip older block bodies during this download.

**Related** [Snapshot](#snapshot) · [Checkpoint](#checkpoint) · [Block body](#block-body)

### Snapshot

A copy of state at a particular height. XLN can restore the Runtime from a saved snapshot and then replay later changes, while a node can download chain state from peers.

**Related** [Checkpoint](#checkpoint) · [Journal tail](#journal-tail) · [SNAP sync](#snap-sync)

### Soft limit

The amount a hub can owe you without collateral before your wallet starts checking whether to request it automatically. The wallet can wait longer if the fee would exceed your settings.

**Related** [Automatic collateral](#automatic-collateral) · [Hard limit](#hard-limit) · [Unsecured balance](#unsecured-balance)

### State

The data a machine commits when it accepts a frame. For example, AccountState records balances, locks and open offers shared by both parties.

**Related** [Replica](#replica) · [Frame](#frame) · [State root](#state-root)

### State root

A single hash summarizing a particular state. XLN can compare the state root in a block header with a checkpoint, or compare an Account's state with the root in its signed frame.

**Related** [State](#state) · [Block header](#block-header) · [Checkpoint](#checkpoint)

### Storage head

The saved record of the latest committed Runtime height and the most recent materialized state and snapshot heights. It tells recovery how far the local history should extend.

**Related** [Materialization](#materialization) · [Snapshot](#snapshot) · [WAL](#wal)

### Swap

An exchange of one asset for another at an agreed price. The hub matches orders and the wallet shows how much of your order has traded.

**Related** [Order book](#order-book) · [Limit order](#limit-order) · [Cross-swap](#cross-swap)

### Target height

The network height the wallet is trying to reach during synchronization. The target can advance while new blocks arrive.

**Related** [Scanned height](#scanned-height) · [Saved block](#saved-block) · [Block height](#block-height)

### Term loan

An amount a hub pays into your Account with an agreed repayment date and interest rate. The payout leaves your Account credit limit unchanged.

**Related** [Lending facility](#lending-facility) · [Interest rate](#interest-rate) · [Repayment](#repayment)

### Testnet

A network for trying wallet actions and contract changes with test funds. XLNC keeps its test balances, contracts and network history separate from the proposed mainnet.

**Related** [XLNC](#xlnc) · [Chain ID](#chain-id) · [Mainnet](#mainnet)

### Token

A unit of an asset on a network. Two tokens with the same display symbol can have different issuers, contracts or numbers of decimal places.

**Related** [Asset](#asset) · [Token decimals](#token-decimals) · [Token ID](#token-id)

### Token decimals

The number of decimal places a token supports. For a token with six decimals, the wallet records 1.25 tokens as 1,250,000 whole units.

**Related** [Smallest unit](#smallest-unit) · [Token](#token)

### Token ID

The number a Depository uses to identify one registered asset. Compare the network and Depository as well as the number before treating two balances as the same asset.

**Related** [Token](#token) · [Depository](#depository) · [Lending](#lending)

### Transaction receipt

The network record of a transaction's execution, including whether it succeeded and which events the contracts emitted. XLN uses these events to track settlement.

**Related** [Receipt proof](#receipt-proof) · [JEvent](#jevent) · [Settlement](#settlement)

### Transients

Temporary data used only by a running process, such as open connections, timers and performance counters. A restart creates these again.

**Related** [Replica](#replica) · [State](#state) · [Replay](#replay)

### TRON

A network XLN connects to through a dedicated adapter. The adapter estimates contract costs in Energy and Bandwidth and reads confirmed events using TRON's own rules.

**Related** [Energy](#energy) · [Bandwidth](#bandwidth) · [Jurisdiction](#jurisdiction)

### Trusted payment

A payment that gives one hub control of the funds for delivery. The hub can hold the funds until the recipient comes online.

**Related** [Hub](#hub) · [Async payment](#async-payment) · [Route fee](#route-fee)

### Tx

Short for transaction, a request to change one machine's state. An EntityTx can ask for a payment that generates several AccountTx operations across different Accounts.

**Related** [Input](#input) · [Frame](#frame) · [Account](#account)

### UFT

Unified Financial Theory describes financial arrangements through the roles of a settlement system, an acting party and an agreement between two parties. XLN calls those roles Jurisdiction, Entity and Account.

**Related** [JEA](#jea) · [RCPAN](#rcpan) · [Settlement](#settlement)

### Unilateral exit

Either party can start a dispute to recover its share of the funds backing an Account if the other party stops cooperating. The party that opens the dispute must wait for a response. The other party can accept the initial proof immediately if it contains no conditional payments or pulls.

**Related** [Account](#account) · [Dispute window](#dispute-window) · [Enforcement](#enforcement)

### Unlimited allowance

Permission for the Depository contract to transfer up to the maximum amount the token supports. It can cover future deposits as well as the one you are preparing.

**Related** [Allowance](#allowance) · [External balance](#external-balance)

### Unsecured balance

The part of your balance in an Account that the other party owes you without collateral backing it. You can limit how much of this exposure you accept.

**Related** [Secured balance](#secured-balance) · [Credit limit](#credit-limit) · [Automatic collateral](#automatic-collateral)

### Validator

A participant authorized to check and sign proposed changes. An Entity validator checks Entity frames, while an XLNC validator votes on blocks.

**Related** [Consensus](#consensus) · [QBFT](#qbft) · [Frame](#frame)

### Waiting order

A signed cross-swap order that a hub has yet to open. The wallet allows for the promised amounts when you place another order, even before any funds are locked.

**Related** [Cross-swap](#cross-swap) · [Resting order](#resting-order) · [Hold](#hold)

### WAL

The write-ahead log, an ordered record of committed Runtime frames. After a restart the engine reads the frames following its last saved state to recover later changes.

**Related** [Runtime](#runtime) · [Replay](#replay) · [Checkpoint](#checkpoint)

### Wallet

The application you use to manage identities, inspect balances and authorize actions. It shows where funds are held and what each proposed transfer would change.

**Related** [Entity](#entity) · [Account](#account) · [Signer](#signer) · [JEA](#jea)

### Watcher cursor

The saved block height from which a watcher can resume. It advances only as far as both the scan and the relevant local signers' committed histories allow.

**Related** [RPC watcher](#rpc-watcher) · [Scanned height](#scanned-height) · [Finalized height](#finalized-height)

### Watchtower

A service a party can authorize to answer a dispute while it is offline. That permission alone gives the service no right to start a dispute or withdraw funds.

**Related** [Counter-dispute](#counter-dispute) · [Signer](#signer) · [Account](#account)

### Withdrawal queue

The list of signed savings withdrawal requests waiting for a hub to pay them. The hub considers requests in the order it accepted them. A smaller request can be paid first if the Account lacks capacity for an earlier one.

**Related** [Savings](#savings) · [Send capacity](#send-capacity) · [Hub](#hub)

### Worker

An execution thread that processes work for assigned groups of Accounts. Several workers can handle independent Accounts in parallel.

**Related** [Logical shard](#logical-shard) · [Account proposal work](#account-proposal-work) · [JOIN](#join)

### Workflow

The steps that carry a request from input to completion. A payment can span several frames while the parties agree on Account changes and return the result to the sender.

**Related** [Input](#input) · [ACK](#ack) · [Output](#output)

### XLN

A financial network where parties sign updates to their agreements. They can pay one another many times, then settle the difference or take a disagreement to the system that holds their funds.

**Related** [JEA](#jea) · [Runtime](#runtime) · [RCPAN](#rcpan)

### XLNC

XLN's reference EVM network for settlement and disputes. Its isolated test network uses chain ID 391337, and 2050 is reserved for a separate proposed mainnet.

**Related** [EVM](#evm) · [Testnet](#testnet) · [Mainnet](#mainnet)

## Part I — Financial ontology (`J / E / A`)

### Term mapping (`TradFi ↔ DeFi ↔ UFT`)

| Traditional finance | Crypto / DeFi | UFT term | Definition |
|---|---|---|---|
| Central bank + RTGS + CSD + court | L1 blockchain / rollup | [Jurisdiction](#jurisdiction) (J) | Asset registry, custody, net settlement, and dispute court (`Depository`, `Court`, `EntityRegistry`, `ClauseEvaluator`) |
| Individual, firm, bank, broker, CCP | EOA, multisig, DAO, pool | [Entity](#entity) (E) | Economic principal with internal authority (Hanko), J-reserves, risk policy, and Books |
| Corporate seal, board resolution | ECDSA signature, account abstraction | Hanko | Recursive weighted quorum witness proving an Entity authorized specific bytes ([hanko.md](architecture/hanko.md)) |
| Directors / voting Class A / economic Class B | Governance token / LP share | Board / Control / Dividend | Executive quorum (`Board`), fixed-supply governance shares (`Control`), and fixed-supply economic shares (`Dividend`) ([contracts.md §3](architecture/contracts.md#3-corporate-governance-board-control-dividend)) |
| Deposit, nostro/vostro, margin account | Payment/state channel, escrow | [Account](#account) (A) | Bilateral signed contract between two Entities (`Left < Right`) governed by `−L_L ≤ Δ ≤ C + L_R` |
| Central-bank reserve balance | Direct vault balance | J-Reserve | Direct asset balance in `Depository._reserves`, spendable net of `debtOutstanding` for that token |
| Initial margin / two-party escrow | Locked channel collateral | Collateral ($C$) | Two-party custody locked in J backing the secured Account interval `[0, C]` |
| Credit line, overdraft | Zero in a fully funded payment channel | Credit Limit ($L_L, L_R$) | Maximum unsecured counterparty exposure accepted off-chain ($L_L$: Right lends to Left; $L_R$: Left lends to Right) |
| Judgment lien / bankruptcy claim | *(socialized loss / slashing)* | Enforceable Debt | Unpaid same-token shortfall recorded in `Depository._debts` FIFO queue and swept before subsequent outflows |
| Contract covenant, letter of credit, repo | "Smart contract", HTLC | Clause | Stateless conditional $\Delta$ term inside an Account, evaluated by `ClauseEvaluator.sol` only on dispute |
| Core banking engine, matching book | Router, AMM pool, lending pool | Book | Entity-owned Paybook, Orderbook, or Lendbook coordinating Clauses across Accounts |

### Financial primitives

- RCPAN (Reserve–Credit Provable Account Network): bilateral Account protocol governed by the Reserve–Credit Bound $-L_L \le \Delta \le C + L_R$ ([invariant.md](core/invariant.md)).
- `HashLadder`: single-shot base-16 nibble commitment (`fullHash` + `partialRoot`) used by cross-jurisdiction Pull Clauses to prove a `uint16` fill ratio across two Jurisdictions ([hashladder-registry-spec.md](hashladder-registry-spec.md)).
- `R2C` (`ReserveToCollateral`) and `C2R` (`CollateralToReserve`): `Depository` transfers between an Entity's J-reserve and an Account's 2-of-2 collateral $C$ (`R2C` is unilateral; `C2R` is co-signed).
- `BatchScratch`: per-token intra-batch netting ledger in `Depository.processBatch` allowing temporary intra-batch reserve deficits when `debtOutstanding == 0` provided net deficit closes at zero ([contracts.md §2.1](architecture/contracts.md#21-processbatch-execution-order)).
- `ProofBody`: co-signed Account state payload (sorted `tokenIds`, `offdeltas`, `TransformerClause` groups, response windows) submitted to `Court.sol` during a dispute. The enclosing initial dispute proof carries the nonce separately.
- Watchtower: delegated service authorized to answer a dispute with `watchtowerCounterDispute` on J for an offline user, never to start one, without withdrawal custody ([recovery-watchtower-protocol.md](recovery-watchtower-protocol.md)).
- MML (Roman numeral for 2050): the 2050 mission and `MML edges` value-weighted proxy defined in [intro.md §3](intro.md#3-mission-mml) and [xln1000.md](xln1000.md).

---

## Part II — Engine consensus, shards, and type rules

For the `Runtime / Entity / Account / Jurisdiction` layer matrix (`*Replica`, `*State`, `*Input`, `*Tx`, `*Frame`, `*Output`) and nested input cascade, see [rjea-architecture.md](core/rjea-architecture.md#vocabulary).

### Account wire and scheduling terms

- Proposal: candidate `AccountFrame` sent to the counterparty for bilateral signing.
- ACK: acceptance of the preceding proposal identified by Account-frame height and hash.
- `ack`: `AccountInput` carrying only an ACK (wire tag `1`).
- `ack_frame`: proposal-carrying `AccountInput` (wire tag `0`); applies an optional ACK first, then the new proposal.
- Account proposal work: Stage-3 sharded worker request (`TsProposeAccountFramesRequest.proposals` alongside `txs` in `core/runtime/workers/account/protocol.ts`).
- Paybook / Orderbook / Lendbook: Entity engines in `core/books/{pay,swap,lend}/` coupling bilateral Clauses across Accounts ([clauses-and-books.md §3](core/clauses-and-books.md#3-entity-books)).
- Crontab: deterministic scheduled work indexed by controlled Runtime-frame timestamp.
- Logical shard: deterministic state partition (`4,096` Account shards) independent of CPU worker count; `Worker` is an execution thread in the shared pool; `JOIN` is the stage barrier ([parallel.md](parallel.md)).
- WAL: ordered write-ahead log paired with the path-keyed checkpoint database ([wal.md](wal.md)).

### Forbidden type synonyms

- Never introduce `channel`, `wave`, `round`, `receipt`, `delivery sequence`, or `projection` as names for Runtime, Entity, or Account state types.
- Use `counterparty` for the other Entity in an Account; reserve `peer` for transport connections, and never place `peer` in `AccountInput` type or field names.
- `inbound` and `outbound` may describe payment or message direction in prose, never replace Runtime, Entity, or Account type names.
