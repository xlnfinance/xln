/** Grades from 0 (red) to 4 (dark green), as the account holder sees it. A cell states the design of a system, not its popularity. */
export type Grade = 0 | 1 | 2 | 3 | 4;
export type SystemId = 'bank' | 'broker' | 'cex' | 'xln' | 'l1' | 'big' | 'rollup' | 'channel';
export type Cell = readonly [grade: Grade, text: string, source?: number];
export type Row = Readonly<{ name: string; cells: Readonly<Record<SystemId, Cell>> }>;

export const SYSTEMS = [
  { id: 'bank', name: 'Bank', example: 'insured US deposit', world: 'traditional' },
  { id: 'broker', name: 'Broker', example: 'US securities', world: 'traditional' },
  { id: 'cex', name: 'Crypto exchange', example: 'keeps your coins', world: 'traditional' },
  { id: 'xln', name: 'xln', example: 'signed Accounts', world: 'both' },
  { id: 'l1', name: 'Layer 1', example: 'Ethereum', world: 'defi' },
  { id: 'big', name: 'Big blocks', example: 'Solana', world: 'defi' },
  { id: 'rollup', name: 'Rollup', example: 'optimistic, Arbitrum', world: 'defi' },
  { id: 'channel', name: 'Channels', example: 'Lightning', world: 'defi' },
] as const satisfies readonly Readonly<{ id: SystemId; name: string; example: string; world: string }>[];

const row = (name: string, bank: Cell, broker: Cell, cex: Cell, xln: Cell, l1: Cell, big: Cell, rollup: Cell, channel: Cell): Row =>
  ({ name, cells: { bank, broker, cex, xln, l1, big, rollup, channel } });

export const GROUPS: readonly Readonly<{ name: string; rows: readonly Row[] }>[] = [
  { name: 'Speed', rows: [
    row('A payment is final', [2, 'Seconds to days, by rail'], [1, 'Next business day for shares', 1], [4, 'At once, inside the exchange'], [4, 'One signed round trip per hop'],
      [1, 'About 13 minutes', 2], [3, 'Seconds'], [2, 'Seconds soft, minutes on layer 1'], [4, 'One signed round trip per hop']),
    row('Nights and weekends', [2, 'Some rails only'], [1, 'Market hours'], [4, 'Always'], [4, 'Always'], [4, 'Always'], [4, 'Always'], [4, 'Always'], [4, 'Always']),
  ] },
  { name: 'Capacity', rows: [
    row('Who processes your payment', [4, 'The banks on the route'], [3, 'Broker and clearing house'], [4, 'The exchange'], [4, 'Only the parties on the route'],
      [0, 'Every full node'], [0, 'Every validator'], [1, 'Sequencer, validators, data on layer 1', 3], [4, 'Only the parties on the route']),
    row('Shared ceiling', [4, 'None, each bank has its own'], [2, 'The clearing house'], [2, 'One matching engine'], [4, 'None for payments, only disputes share a chain'],
      [0, 'One block for all, 22 operations a second seen', 4], [1, 'One chain for all, 1,584 a second seen in July 2026', 5], [1, 'Its own blocks and shared data space', 6], [4, 'None, channels run in parallel']),
    row('To grow, you add', [3, 'Computers of one bank'], [3, 'Computers of one broker'], [3, 'Computers of one exchange'], [4, 'Another hub with its capital, no vote'],
      [0, 'Load on every node'], [1, 'Hardware for all: 256 GB, 2 Gbit/s', 7], [2, 'A bigger rollup, or one more'], [4, 'Another node']),
  ] },
  { name: 'Exit', rows: [
    row('Leave without their help', [0, 'No, the bank has to act'], [0, 'No, the broker has to act'], [0, 'No, the exchange has to act'], [4, 'Yes, with your last signed state'],
      [4, 'Nobody to leave'], [4, 'Nobody to leave'], [3, 'Yes, through layer 1', 3], [4, 'Yes, with your last signed state']),
    row('How long if they refuse', [0, 'Regulator or court'], [0, 'Regulator or court'], [0, 'Court, often for years'], [3, '48 hours by default'],
      [4, 'One transaction'], [4, 'One transaction'], [1, 'About 7 days', 3], [3, 'A day or more', 8]),
    row('What proves your balance', [1, 'A statement'], [1, 'A statement'], [1, 'A statement'], [4, 'A state both sides signed'],
      [4, 'The chain'], [4, 'The chain'], [4, 'Data on layer 1'], [4, 'A state both sides signed']),
  ] },
  { name: 'Proof', rows: [
    row('Who must watch for fraud', [3, 'The bank and its regulator'], [3, 'The broker and its regulator'], [1, 'The exchange itself'], [3, 'Each side its own Account, or a watchtower'],
      [4, 'Every full node checks everything'], [3, 'Every validator, on costly machines', 7], [1, 'Somebody must check everybody, nobody has to', 16], [3, 'Each side its own channel, or a watchtower', 8]),
    row('Where the data for an exit lives', [0, 'With the bank'], [0, 'With the broker'], [0, 'With the exchange'], [4, 'With you: the last signed state'],
      [4, 'On every full node'], [4, 'On every validator'], [2, 'Published on layer 1, in blobs for about 18 days', 3], [4, 'With you: the last signed state']),
  ] },
  { name: 'Custody', rows: [
    row('Who can move your money', [0, 'The bank'], [1, 'The broker, segregated by law'], [0, 'The exchange'], [4, 'Nobody without your signature'],
      [4, 'Nobody without your key'], [4, 'Nobody without your key'], [3, 'Your key, and those who may upgrade it'], [4, 'Nobody without your signature']),
    row('What stands behind it', [3, 'Bank assets, insured to $250,000', 9], [3, 'Your securities, SIPC to $500,000', 10], [1, 'Depends on the exchange'], [3, 'Contract collateral, and the credit you accept'],
      [4, 'The asset itself'], [4, 'The asset itself'], [3, 'The bridge contract'], [4, 'The locked asset']),
    row('A board signs for a company', [2, 'Paper mandates'], [2, 'Paper mandates'], [2, 'Settings at the exchange'], [4, 'Built in, boards inside boards'],
      [3, 'Contract wallets'], [3, 'Contract wallets'], [3, 'Contract wallets'], [1, 'Rare']),
  ] },
  { name: 'Credit', rows: [
    row('Receive with nothing locked first', [4, 'Yes'], [4, 'Yes'], [4, 'Yes'], [4, 'Yes, up to the limit you set'],
      [4, 'Yes'], [4, 'Yes'], [4, 'Yes'], [0, 'No, needs inbound capacity', 11]),
    row('A credit line in the account', [4, 'Overdraft'], [4, 'Margin'], [3, 'Margin, on its terms'], [4, 'Both ways, per counterparty'],
      [1, 'Only against larger collateral'], [1, 'Only against larger collateral'], [1, 'Only against larger collateral'], [0, 'No']),
  ] },
  { name: 'Liquidity', rows: [
    row('Money needed to pay', [4, 'Balance or overdraft'], [4, 'Cash or margin'], [3, 'Deposit or margin'], [4, 'Balance or credit'],
      [2, 'The whole amount'], [2, 'The whole amount'], [2, 'The whole amount, bridged in'], [1, 'Room in every channel on the way', 12]),
    row('Where orders meet', [2, 'At its dealing desk'], [4, 'Linked public markets'], [4, 'One order book'], [3, 'The order book of a hub, collateral net per Account'],
      [4, 'Shared pools'], [4, 'Shared pools'], [2, 'Pools of that rollup only'], [1, 'Few markets']),
    row('Trade between two chains', [0, 'Not offered by most'], [0, 'Not offered by most'], [3, 'Yes, in its own books'], [3, 'Both legs locked, no bridge, you stay online'],
      [2, 'Bridge, hash locks or a third party'], [2, 'Bridge, hash locks or a third party'], [2, 'Bridge, hash locks or a third party'], [2, 'Hash locks, few markets']),
  ] },
  { name: 'Privacy', rows: [
    row('Who sees a payment', [3, 'The banks on the route'], [3, 'Broker and clearing house'], [3, 'The exchange'], [4, 'The hubs on the route'],
      [0, 'Everybody, for ever'], [0, 'Everybody, for ever'], [0, 'Everybody'], [4, 'The nodes on the route']),
    row('Who can trade ahead of you', [3, 'The desk, under law'], [3, 'The venue, under law'], [1, 'The exchange'], [3, 'Hubs on the route, no strangers'],
      [0, 'Anyone who watches the queue'], [1, 'Block producers and searchers'], [2, 'The sequencer', 13], [4, 'No public queue']),
  ] },
  { name: 'Cost', rows: [
    row('One more payment', [2, 'Merchant pays $0.34 for US debit, on average', 14], [2, 'Spread or commission'], [4, 'Often free inside'], [4, 'Hub fee, no gas'],
      [0, 'Gas, and more when it is busy'], [3, 'Usually below a cent'], [3, 'Usually cents or less'], [4, 'Routing fee, no gas']),
  ] },
  { name: 'Programmability', rows: [
    row('Terms inside the balance', [1, 'Paper contracts and staff'], [2, 'Listed products'], [2, 'Products of the exchange'], [3, 'Payment, swap and loan'],
      [4, 'Any program'], [4, 'Any program'], [4, 'Any program'], [2, 'Hash locks']),
    row('Both legs or neither', [1, 'Only through a third party'], [3, 'The clearing house stands between'], [3, 'In its own books'], [4, 'One signed update for each fill'],
      [4, 'One transaction'], [4, 'One transaction'], [4, 'One transaction'], [3, 'Hash locks']),
  ] },
  { name: 'Compliance', rows: [
    row('Operator can know its customers', [4, 'Required'], [4, 'Required'], [4, 'By licence'], [4, 'Each hub sets its own policy'],
      [1, 'Only in applications'], [1, 'Only in applications'], [1, 'Only in applications'], [2, 'Direct peers only']),
    row('Records for an auditor', [3, 'Internal ledger'], [3, 'Internal ledger'], [1, 'Internal ledger, varies'], [3, 'Signed states that each side keeps'],
      [4, 'Public ledger'], [4, 'Public ledger'], [4, 'Public ledger'], [2, 'Each node keeps its own']),
  ] },
  { name: 'If the operator fails', rows: [
    row('What you get back', [3, 'Insured part soon, the rest later', 9], [3, 'Securities returned, within limits', 10], [1, 'By its custody terms, often in court'], [3, 'Collateral, then what the hub has free, the rest as debt'],
      [4, 'No operator'], [4, 'No operator'], [3, 'All, if the exit path works'], [4, 'Your balance, by contract']),
    row('Who else has to stop', [3, 'Its own customers'], [3, 'Its own customers'], [1, 'All its customers'], [4, 'Only Accounts with that hub'],
      [3, 'Everyone, if the chain stops'], [1, 'Everyone. 5 hours in February 2024', 15], [2, 'Fast path for all, layer 1 path stays', 13], [4, 'Only channels with that node']),
  ] },
];

export const ROW_COUNT = GROUPS.reduce((sum, group) => sum + group.rows.length, 0);
export const darkGreen = (id: SystemId): number => GROUPS.flatMap(group => group.rows).filter(entry => entry.cells[id][0] === 4).length;

/** Numbered from 1 in the order of the table. All were read on the date below. */
export const SOURCES_READ = '24 December 2026';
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
  { text: 'Solana: report on the outage of 6 February 2024', url: 'https://solana.com/news/02-06-24-solana-mainnet-beta-outage-report' },
  { text: 'Mamageishvili and Felten, Incentive Schemes for Rollup Validators, August 2023: why validators need an incentive to check results. This is about optimistic rollups; a rollup with validity proofs has no such duty', url: 'https://arxiv.org/abs/2308.02880' },
];

/** What the greens of xln rest on. It stands right under the table on every variant of the page. */
export const COSTS = [
  { title: 'Somebody has to watch', text: 'If the other side files an old state, you or your watchtower must answer in time. The default window is 48 hours, 24 for each side. A swap between two chains needs you online. Leaving takes longer while such a swap or a payment is open, or if the other side shows a newer state.' },
  { title: 'Hubs need capital', text: 'Collateral is real money, locked for one Account. A hub decides how much of it to put up, and charges for it.' },
  { title: 'Credit is a promise', text: 'Money above the collateral depends on the other side, and so does a Trusted payment that waits at the hub because its sender chose that way. The contract records what is missing as a debt. It cannot make anybody solvent, and there is no deposit insurance.' },
  { title: 'A forced exit costs gas', text: 'It took about 1.6 million gas in our tests, so it does not pay for very small balances. If many people leave at once, they share the space in the blocks.' },
  { title: 'It is early', text: 'xln runs on test networks. The table compares designs, not years of service.' },
] as const;
