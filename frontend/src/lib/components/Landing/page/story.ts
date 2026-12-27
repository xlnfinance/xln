/** The words that every variant of the front page shares. */
export const STEPS = [
  { name: 'Proofs', title: 'Both sides sign', text: 'Every payment updates a shared balance signed by both sides. Either side can submit the latest signed state to the contract as proof.',
    bar: { promise: 100 }, label: 'An Account that is signed by both sides and unsecured in full', caption: 'Signed by both, still unsecured' },
  { name: 'Collateral', title: 'Locked reserves back it', text: 'Collateral locked in the smart contract covers this account alone. After the 48-hour challenge window (watch for stale claims, or delegate to a watchtower), it releases up to the locked amount even if the hub is insolvent.',
    bar: { own: 72, promise: 28 }, label: 'An Account that is mostly collateralized, the rest is unsecured', caption: 'Green is collateralized' },
  { name: 'Clauses', title: 'Open deals settle cleanly', text: 'Pending payments, swap orders, and loans sit inside the account as signed conditions. If one side disappears mid-deal, the contract resolves them by the exact rules you signed.',
    bar: { own: 46, clause: 30, promise: 24 }, label: 'An Account with a swap in motion inside it', caption: 'Striped is a swap in motion' },
] as const;

/** One hub on one machine, measured on 25 December 2026. Change them only together with their conditions. */
export const LOAD = {
  rate: '400 payments/sec on one hub',
  conditions: 'Single-hub load test: 99% settled within 2 seconds, zero lost (Rust engine; TypeScript engine reached 100/sec; hub + 50 wallets sharing 6 CPU cores). Independent hubs scale horizontally.',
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
  ['core/jea-machines', 'J / E / A Machines', 'Central banks, RTGS, CSDs, jurisdictions, hubs, and bilateral accounts'],
  ['core/invariant', 'RCPAN Invariant', 'Int512 / Int768 domain bounds, unilateral R2C, and the Unilateral Exit Theorem'],
  ['core/clauses-and-books', 'Clauses & Books', 'WideMath.fill, SwapFill, Entity Books, and resting-order option bounds'],
  ['core/rjea-architecture', 'R → E → A → J Cascade', 'Three-stage Runtime transitions, WAL commit, and external finality'],
  ['glossary', 'Glossary', 'TradFi ↔ DeFi ↔ UFT term mapping and state-machine vocabulary'],
] as const;
