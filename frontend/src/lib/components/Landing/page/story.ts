/** The words that every variant of the front page shares. */
export const STEPS = [
  { name: 'Proofs', title: 'Both sides sign', text: 'Every change carries two signatures, and each side keeps the latest one. A contract accepts it as evidence, so you can leave without asking.',
    bar: { promise: 100 }, label: 'An Account that is signed by both sides and unsecured in full', caption: 'Signed by both, still unsecured' },
  { name: 'Collateral', title: 'Money stands behind it', text: 'Collateral is locked in a contract for this one Account. It pays out by the signed state, up to the locked amount, whatever the other side has left.',
    bar: { own: 72, promise: 28 }, label: 'An Account that is mostly collateralized, the rest is unsecured', caption: 'Green is collateralized' },
  { name: 'Clauses', title: 'Terms live inside', text: 'A payment, a swap or a loan is a signed term in the Account. If the other side goes silent halfway, the contract applies that same term.',
    bar: { own: 46, clause: 30, promise: 24 }, label: 'An Account with a swap in motion inside it', caption: 'Striped is a swap in motion' },
] as const;

/** One hub on one machine, measured on 25 December 2026. Change them only together with their conditions. */
export const LOAD = {
  rate: '400 a second on one hub',
  conditions: 'Payments in our load test: 99% arrived within 2 seconds, none were lost. Rust engine; the TypeScript engine reached 100. Hub and 50 wallets shared 6 processor cores. By design, more hubs add up.',
} as const;

export const DOORS = [
  { href: '/install', name: 'Join xln', text: 'Run your own node, use the application or start a hub.' },
  { href: '/docs', name: 'Docs', text: 'The theory, the invariant and the protocol in full.' },
  { href: '/stack', name: 'Stack', text: 'Contracts, addresses and interfaces, network by network.' },
  { href: '/ui/', name: 'Wallet', text: 'See an Account from the inside, in the browser.' },
] as const;

export const PAPERS = [
  ['intro', '5-minute overview', 'What xln is, before the details'],
  ['core/uft', 'Unified Financial Theory', 'J / E / A decomposition, finality boundaries, and secured vs. unsecured slices'],
  ['core/jea-machines', 'J / E / A Machines', 'Central banks, RTGS, CSDs, blockchains, hubs, and bilateral accounts'],
  ['core/invariant', 'RCPAN Invariant', 'Int512 / Int768 domain bounds, unilateral R2C, and the Unilateral Exit Theorem'],
  ['core/clauses-and-books', 'Clauses & Books', 'WideMath.fill, SwapFill, Entity Books, and resting-order option bounds'],
  ['core/rjea-architecture', 'R → E → A → J Cascade', 'Three-stage Runtime transitions, WAL commit, and external finality'],
  ['glossary', 'Glossary', 'TradFi ↔ DeFi ↔ UFT term mapping and state-machine vocabulary'],
] as const;
