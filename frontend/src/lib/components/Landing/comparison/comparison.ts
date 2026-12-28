/** Grades from 0 (red) to 4 (dark green), as the account holder sees it. A cell states the design of a system, not its popularity. */
export type Grade = 0 | 1 | 2 | 3 | 4;
export type SystemId = 'bank' | 'broker' | 'cex' | 'xln' | 'l1' | 'big' | 'rollup' | 'channel';
export type Cell = readonly [grade: Grade, text: string, source?: number | readonly number[]];
export type Row = Readonly<{ name: string; cells: Readonly<Record<SystemId, Cell>> }>;

/** `general` is the source for the cells of a column that carry no number of their own. */
export const SYSTEMS: readonly Readonly<{ id: SystemId; name: string; example: string; world: string; general?: number }>[] = [
  { id: 'bank', name: 'Bank', example: 'insured US deposit', world: 'traditional', general: 45 },
  { id: 'broker', name: 'Broker', example: 'US securities', world: 'traditional', general: 21 },
  { id: 'cex', name: 'Crypto exchange', example: 'keeps your coins', world: 'traditional', general: 22 },
  { id: 'xln', name: 'xln', example: 'signed Accounts', world: 'both' },
  { id: 'l1', name: 'Layer 1', example: 'Ethereum', world: 'defi', general: 44 },
  { id: 'big', name: 'Big blocks', example: 'Solana', world: 'defi', general: 33 },
  { id: 'rollup', name: 'Rollup', example: 'optimistic, Arbitrum', world: 'defi', general: 3 },
  { id: 'channel', name: 'Channels', example: 'Lightning', world: 'defi', general: 12 },
];

const row = (name: string, bank: Cell, broker: Cell, cex: Cell, xln: Cell, l1: Cell, big: Cell, rollup: Cell, channel: Cell): Row =>
  ({ name, cells: { bank, broker, cex, xln, l1, big, rollup, channel } });

export const GROUPS: readonly Readonly<{ name: string; rows: readonly Row[] }>[] = [
  { name: 'Speed', rows: [
    row('A payment is final', [2, 'Hours to two days by ACH, near real time by FedNow', [18, 19]], [1, 'Next business day for shares', 1], [4, 'At once, inside the exchange', 22], [4, 'Once every hop has signed it'],
      [1, 'About 13 minutes', 2], [4, 'Under a second, typically 0.4 s', 17], [2, 'Soft in under a second, minutes on layer 1', 13], [4, 'Once every hop has signed it', 23]),
    row('Nights and weekends', [2, 'Some rails only', 18], [2, 'Weekdays and most nights, no weekends', 40], [4, 'Online service, about 10 outages in 2025', 22], [4, 'Always'], [4, 'Always', 26], [4, 'While the chain runs', 15], [4, 'While the chain runs', 13], [4, 'Always']),
  ] },
  { name: 'Capacity', rows: [
    row('Who processes your payment', [4, 'The banks on the route'], [3, 'Broker and clearing house', 20], [4, 'The exchange', 22], [4, 'Only the parties on the route'],
      [0, 'Every full node', 44], [0, 'Every validator', 33], [1, 'Sequencer, validators, data on layer 1', 3], [4, 'Only the parties on the route', 24]),
    row('Shared ceiling', [4, 'None, each bank has its own'], [2, 'The clearing house', 20], [2, 'One matching engine', 41], [4, 'None for payments. Funding and disputes share a chain'],
      [0, 'One block for all, 22 operations a second seen', 4], [1, 'One chain for all, 1,584 a second seen in July 2026', 5], [1, 'Its own blocks and shared data space', 6], [4, 'None, channels run in parallel', 12]),
    row('To grow, you add', [3, 'Computers of one bank'], [3, 'Computers of one broker'], [3, 'Computers of one exchange'], [4, 'Another hub with its capital, no vote'],
      [0, 'Load on every node', 44], [1, 'Hardware for all: 256 GB, 2 Gbit/s', 7], [2, 'A bigger rollup, or one more', 6], [4, 'Another node with its capital', 11]),
  ] },
  { name: 'Exit', rows: [
    row('Leave without their help', [0, 'No, the bank has to act'], [0, 'No, the broker has to act', 21], [0, 'No, the exchange has to act', 22], [3, 'Yes, up to locked collateral (remainder is debt)'],
      [4, 'Nobody to leave'], [4, 'Nobody to leave'], [3, 'Yes, through layer 1', 3], [4, 'Yes, with your last signed state', 12]),
    row('How long if they refuse', [0, 'Regulator or court', 37], [0, 'Regulator or court'], [0, 'Court. Mt. Gox failed in 2014 and still repays', 38], [3, '48 hours by default'],
      [4, 'One transaction'], [4, 'One transaction'], [1, 'About 7 days', 3], [3, 'A day or more', 8]),
    row('What proves your balance', [1, 'A statement'], [1, 'A statement', 21], [1, 'A statement'], [4, 'A state both sides signed'],
      [4, 'The chain', 44], [4, 'The chain'], [4, 'Data on layer 1', 3], [4, 'A state both sides signed', 23]),
  ] },
  { name: 'Proof', rows: [
    row('Who must watch for fraud', [3, 'The bank and its regulator'], [3, 'The broker and its regulator'], [1, 'The exchange itself'], [3, 'Each side its own Account, or a watchtower'],
      [4, 'Every full node checks everything', 44], [3, 'Every validator, on costly machines', 7], [1, 'Somebody must check everybody, nobody has to', 16], [3, 'Each side its own channel, or a watchtower', 8]),
    row('Where the data for an exit lives', [0, 'With the bank'], [0, 'With the broker'], [0, 'With the exchange', 22], [4, 'With you: the last signed state'],
      [4, 'On every full node', 44], [4, 'On every validator'], [2, 'Published on layer 1, in blobs for about 18 days', 3], [4, 'With you: the last signed state', 8]),
  ] },
  { name: 'Custody', rows: [
    row('Who can move your money', [0, 'The bank'], [1, 'The broker, segregated by law', 21], [0, 'The exchange', 22], [3, 'Collateral: nobody without your signature. The unsecured part rests on the hub'],
      [4, 'Nobody without your key'], [4, 'Nobody without your key'], [3, 'Your key, and those who may upgrade it', 31], [4, 'Nobody without your signature', 23]),
    row('What stands behind it', [3, 'Bank assets, insured to $250,000', 9], [3, 'Your securities, SIPC to $500,000', 10], [1, 'The exchange and its custody terms', 22], [3, 'Contract collateral, and the credit you accept'],
      [4, 'The asset itself'], [4, 'The asset itself'], [3, 'The bridge contract', 31], [4, 'The locked asset', 12]),
    row('A board signs for a company', [2, 'Signing rules that the bank keeps'], [2, 'Signing rules that the broker keeps'], [2, 'Signing rules that the exchange keeps'], [4, 'Hierarchical threshold multisig'],
      [3, 'Contract wallets', 30], [3, 'Contract wallets', 32], [3, 'Contract wallets', 30], [1, 'One key signs for each side', 23]),
  ] },
  { name: 'Credit', rows: [
    row('Receive with nothing locked first', [4, 'Yes'], [4, 'Yes'], [4, 'Yes'], [3, 'Yes, as unsecured credit up to your limit'],
      [4, 'Yes'], [4, 'Yes'], [4, 'Yes'], [0, 'No, needs inbound capacity', 11]),
    row('A credit line in the account', [4, 'Overdraft', 39], [4, 'Margin', 21], [3, 'For some customers, on its terms', 22], [4, 'Both ways, per counterparty'],
      [1, 'Only against collateral', 26], [1, 'Only against collateral', 26], [1, 'Only against collateral', 26], [0, 'No', 12]),
  ] },
  { name: 'Liquidity', rows: [
    row('Money needed to pay', [4, 'Balance or overdraft', 39], [4, 'Cash or margin', 21], [3, 'Deposit, or credit where offered', 22], [4, 'Balance or credit'],
      [2, 'The whole amount'], [2, 'The whole amount'], [2, 'The whole amount, bridged in', 28], [1, 'Room in every channel on the way', 11]),
    row('Where orders meet', [2, 'With the bank, at its price'], [4, 'Public markets', 40], [4, 'One order book', 41], [3, 'The order book of a hub, collateral net per Account'],
      [4, 'Shared pools', 26], [4, 'Shared pools', 26], [2, 'Pools of that rollup', 28], [1, 'No order book in the protocol', 23]),
    row('Trade between two chains', [0, 'Its accounts are not on a chain'], [0, 'Its accounts are not on a chain'], [3, 'Yes, in its own books', 22], [3, 'Both legs locked, no bridge, you stay online'],
      [2, 'Bridge, hash locks or a third party', 28], [2, 'Bridge, hash locks or a third party', 28], [2, 'Bridge, hash locks or a third party', 28], [2, 'Hash locks', 28]),
  ] },
  { name: 'Privacy', rows: [
    row('Who sees a payment', [3, 'The banks on the route'], [3, 'Broker and clearing house', 20], [3, 'The exchange', 22], [4, 'The hubs on the route'],
      [0, 'Everybody, for ever', 27], [0, 'Everybody, for ever'], [0, 'Everybody', 3], [4, 'The nodes on the route', 24]),
    row('Who can trade ahead of you', [3, 'The desk could, under law'], [3, 'The venue could, under law'], [1, 'The exchange could'], [3, 'Hubs on the route could, no strangers'],
      [0, 'Anyone who watches the queue', 25], [1, 'Block producers and searchers', 34], [2, 'The sequencer', 13], [4, 'No public queue', 24]),
  ] },
  { name: 'Cost', rows: [
    row('One more payment', [2, 'Merchant pays $0.34 for US debit, on average', 14], [2, 'Often a commission', 21], [4, 'No gas inside', 22], [4, 'Hub fee, no gas'],
      [0, 'Gas, and more when it is busy', 29], [3, '0.000005 SOL, and a tip when it is busy', 35], [3, 'Its own gas and a share of layer 1 data', 42], [4, 'Routing fee, no gas', 12]),
  ] },
  { name: 'Programmability', rows: [
    row('Terms inside the balance', [1, 'Paper contracts and staff'], [2, 'Listed products'], [2, 'Products of the exchange'], [3, 'Payment, swap and loan'],
      [4, 'Any program', 44], [4, 'Any program', 33], [4, 'Any program', 3], [2, 'Hash locks', 23]),
    row('Both legs or neither', [1, 'Only through a third party'], [3, 'The clearing house stands between', 20], [3, 'In its own books', 41], [4, 'One signed update for each fill'],
      [4, 'One transaction'], [4, 'One transaction', 33], [4, 'One transaction'], [3, 'Hash locks', 23]),
  ] },
  { name: 'Compliance', rows: [
    row('Operator can know its customers', [4, 'Required', 46], [4, 'Required', 21], [4, 'Required in the US', 43], [2, 'A hub knows the IDs of its own Accounts, no identity check is built in'],
      [1, 'Only in applications'], [1, 'Only in applications'], [1, 'Only in applications'], [2, 'Direct peers only', 24]),
    row('Records for an auditor', [3, 'Internal ledger'], [3, 'Internal ledger', 21], [1, 'Internal ledger, varies', 22], [3, 'Signed states that each side keeps'],
      [4, 'Public ledger', 27], [4, 'Public ledger'], [4, 'Public ledger', 3], [2, 'Each node keeps its own', 8]),
  ] },
  { name: 'If the operator fails', rows: [
    row('What you get back', [3, 'Insured part soon, the rest perhaps over years', 36], [3, 'Securities returned, within limits', 10], [1, 'By its custody terms, often in court', 38], [3, 'Collateral, then what the hub has free, the rest as debt'],
      [4, 'No operator'], [4, 'No operator'], [3, 'All, if the exit path works', 3], [4, 'Your balance, by contract', 12]),
    row('Who else has to stop', [3, 'Its own customers'], [3, 'Its own customers'], [1, 'All its customers', 38], [4, 'Only Accounts with that hub'],
      [3, 'Everyone, if the chain stops'], [1, 'Everyone. 5 hours in February 2024', 15], [2, 'Fast path for all, layer 1 path stays', 13], [4, 'Only channels with that node', 12]),
  ] },
];

export const ROW_COUNT = GROUPS.reduce((sum, group) => sum + group.rows.length, 0);
export const darkGreen = (id: SystemId): number => GROUPS.flatMap(group => group.rows).filter(entry => entry.cells[id][0] === 4).length;

/** Numbered from 1 in the order of the table. All were read on the date below. */
export const SOURCES_READ = '25 December 2026';
export const SOURCES: readonly Readonly<{ text: string; url: string }>[] = [
  { text: 'SEC: US trades settle one business day after execution, since 28 May 2024', url: 'https://www.sec.gov/newsroom/press-releases/2024-62' },
  { text: 'ethereum.org: slots of 12 seconds, epochs of 32 slots, final after two epochs, October 2026', url: 'https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/' },
  { text: 'ethereum.org: optimistic rollups, a challenge period of about seven days, data on layer 1, blobs pruned after about 18 days, November 2026', url: 'https://ethereum.org/en/developers/docs/scaling/optimistic-rollups/' },
  { text: 'ETHBeat, formerly L2BEAT: Ethereum 22.26 user operations a second over the past day, December 2026. This is use, not the maximum', url: 'https://ethbeat.org/layer2s/activity' },
  { text: 'Solana Compass with Blockworks data: 1,584 non-vote transactions a second on average, July 2026. This is use, not the maximum', url: 'https://solanacompass.com/news/solana-july-2026-monthly-transaction-record-4-2b-non-vote-txns-up-91-since-december' },
  { text: 'ethereum.org: scaling and the number of data blobs in a block, November 2026', url: 'https://ethereum.org/en/roadmap/scaling/' },
  { text: 'Anza: hardware for a Solana validator with stake', url: 'https://docs.anza.xyz/operations/requirements' },
  { text: 'Lightning Labs: watchtowers and the delay of a forced close, for example 144 blocks', url: 'https://docs.lightning.engineering/the-lightning-network/payment-channels/watchtowers' },
  { text: 'FDIC: deposit insurance of $250,000 per depositor, bank and ownership category', url: 'https://www.fdic.gov/resources/deposit-insurance/understanding-deposit-insurance' },
  { text: 'SIPC: up to $500,000 per customer, of which $250,000 in cash', url: 'https://www.sipc.org/for-investors/what-sipc-protects' },
  { text: 'Lightning Labs: to receive, a node needs inbound capacity', url: 'https://docs.lightning.engineering/the-lightning-network/liquidity/understanding-liquidity' },
  { text: 'ethereum.org: channels lock funds for as long as they are open, June 2026', url: 'https://ethereum.org/en/developers/docs/scaling/state-channels/' },
  { text: 'Arbitrum: the sequencer sets the order; without it a user can force inclusion after up to 24 hours', url: 'https://docs.arbitrum.io/how-arbitrum-works/deep-dives/sequencer' },
  { text: 'Federal Reserve: average US debit interchange in 2023, $0.34 or 0.73% of the value', url: 'https://www.federalreserve.gov/paymentsystems/2023-interchange-fee.htm' },
  { text: 'The Block: Solana stopped for about five hours on 6 February 2024', url: 'https://www.theblock.co/news/ecosystems/2024-02-06-solana-network-restarts-after-outage-that-lasted-five-hours-276237' },
  { text: 'Mamageishvili and Felten, Incentive Schemes for Rollup Validators, August 2023: why validators need an incentive to check results. This is about optimistic rollups; a rollup with validity proofs has no such duty', url: 'https://arxiv.org/abs/2308.02880' },
  { text: 'crypto.news with OpenChainBench data: Solana final in 404 ms at the median and 765 ms at the 99th percentile over 24 hours, October 2026', url: 'https://crypto.news/solanas-faster-finality-is-live-what-changes-for-users/' },
  { text: 'Nacha: ACH payments settle on banking days, the same day or up to two days later, 2026', url: 'https://www.nacha.org/content/ach-payments-fact-sheet' },
  { text: 'Federal Reserve: FedNow works around the clock, every day, July 2023', url: 'https://www.federalreserve.gov/paymentsystems/fednow_about.htm' },
  { text: 'DTCC: NSCC clears US shares, stands between buyer and seller and nets their trades, 2026', url: 'https://www.dtcc.com/products-and-services/clearing-settlement-services/equities-clearing' },
  { text: 'FINRA: brokerage accounts, commissions, margin, separation of customer assets and proof of identity, 2026', url: 'https://www.finra.org/investors/investing/investment-accounts/brokerage-accounts' },
  { text: 'Coinbase, annual report for 2025: custody, internal ledger, financing for institutions, outages, and what a bankruptcy could mean for customers', url: 'https://www.sec.gov/Archives/edgar/data/1679788/000167978826000015/coin-20251231.htm' },
  { text: 'Lightning BOLT 3: a channel is a 2-of-2 output with one key for each side, and its only conditional payment is a hash lock', url: 'https://github.com/lightning/bolts/blob/master/03-transactions.md' },
  { text: 'Lightning BOLT 4: a node on the route learns only the node before it and the node after it', url: 'https://github.com/lightning/bolts/blob/master/04-onion-routing.md' },
  { text: 'ethereum.org: bots watch the public queue of transactions, November 2026', url: 'https://ethereum.org/en/developers/docs/mev/' },
  { text: 'ethereum.org: DeFi is open around the clock, trades with pools and lends against collateral, October 2026', url: 'https://ethereum.org/en/defi/' },
  { text: 'ethereum.org: the ledger is public, November 2026', url: 'https://ethereum.org/en/privacy/' },
  { text: 'ethereum.org: kinds of bridges and atomic swaps, November 2026', url: 'https://ethereum.org/en/developers/docs/bridges/' },
  { text: 'ethereum.org: the base fee rises when blocks are full, November 2026', url: 'https://ethereum.org/en/developers/docs/gas/' },
  { text: 'ethereum.org: contracts that need several signatures, February 2026', url: 'https://ethereum.org/en/developers/docs/smart-contracts/' },
  { text: 'ETHBeat, Arbitrum One: 9 of 12 members of its Security Council can upgrade the contracts at once, December 2026', url: 'https://ethbeat.org/layer2s/projects/arbitrum' },
  { text: 'Squads: accounts on Solana with several keys and an approval threshold', url: 'https://docs.squads.xyz/' },
  { text: 'Anza: how a Solana validator runs programs, and all instructions of a transaction or none, 2026', url: 'https://docs.anza.xyz/validator/runtime' },
  { text: 'Helius: who trades ahead of others on Solana, data to January 2025', url: 'https://www.helius.dev/blog/solana-mev-report' },
  { text: 'Helius: the base fee on Solana is 0.000005 SOL for each signature, a priority fee comes on top', url: 'https://www.helius.dev/blog/solana-fees-in-theory-and-practice' },
  { text: 'FDIC: payments on the uninsured part may take several years, April 2023', url: 'https://www.fdic.gov/consumers/banking/facts/priority.html' },
  { text: 'CFPB: a company answers a complaint in 15 days, in some cases in 60, October 2026', url: 'https://www.consumerfinance.gov/complaint/process/' },
  { text: 'Mt. Gox: the deadline for repayments moved to 31 October 2027, October 2026', url: 'https://www.mtgox.com/' },
  { text: 'CFPB: what an overdraft is, November 2026', url: 'https://www.consumerfinance.gov/ask-cfpb/what-is-an-overdraft-en-1035/' },
  { text: 'NYSE: trading hours, with an overnight session from Sunday to Thursday', url: 'https://www.nyse.com/trade/hours-calendars' },
  { text: 'Coinbase Exchange: one continuous order book, by price and then by time', url: 'https://docs.cdp.coinbase.com/exchange/concepts/matching-engine' },
  { text: 'Arbitrum: a fee is gas on the rollup plus a share of the data cost on layer 1', url: 'https://docs.arbitrum.io/how-arbitrum-works/deep-dives/gas-and-fees' },
  { text: 'FinCEN: a US business that exchanges virtual currency is a money transmitter, with duties to register, report and keep records, March 2013', url: 'https://www.fincen.gov/resources/statutes-regulations/guidance/application-fincens-regulations-persons-administering' },
  { text: 'ethereum.org: every node keeps the same state and runs any program, October 2026', url: 'https://ethereum.org/en/developers/docs/intro-to-ethereum/' },
  { text: 'Federal Reserve: banks settle with each other through their accounts at the Reserve Banks, December 2024', url: 'https://www.federalreserve.gov/paymentsystems/fedach_about.htm' },
  { text: 'US rule 31 CFR 1020.220: a bank must identify its customers', url: 'https://www.law.cornell.edu/cfr/text/31/1020.220' },
];

/**
 * Two measurements: receipts of start, finalization and withdrawal on a local chain (552,062 gas,
 * docs/evidence/local-evm-gas-161a5b046.json), and the Foundry baseline of docs/core/uft.md (1.59M gas).
 */
export const FORCED_EXIT_GAS = 'about 0.5M gas in the simplest measured case, 1.6M in our conservative baseline';

/** What the greens of xln rest on. It stands right under the table on every variant of the page. */
export const COSTS = [
  { title: 'Somebody has to watch', text: 'If the other side files an old state, you or your watchtower must answer in time. A watchtower only answers: it cannot start a dispute for you. The default window is 48 hours, 24 for each side. A swap between two chains needs you online. Leaving takes longer while such a swap or a payment is open, or if the other side shows a newer state.' },
  { title: 'Hubs need capital', text: 'Collateral is real money, locked for one Account. A hub decides how much of it to put up, and charges for it.' },
  { title: 'Credit is a promise', text: 'Money above the collateral depends on the other side, and so does a Trusted payment that waits at the hub because its sender chose that way. The contract records what is missing as a debt. It cannot make anybody solvent, and there is no deposit insurance.' },
  { title: 'A forced exit costs gas', text: `It takes ${FORCED_EXIT_GAS}. Open terms and debts add to it, so it does not pay for very small balances. If many people leave at once, they share the space in the blocks.` },
  { title: 'It is early', text: 'xln runs on test networks. The table compares designs, not years of service.' },
] as const;
