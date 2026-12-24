import type { RuntimeReplica } from '../../runtime/types';

type BrowserAvailability =
  | { browserSafe: true; browserUnsafeReason?: never }
  | { browserSafe: false; browserUnsafeReason: string };

export type ScenarioMetadata = BrowserAvailability & {
  id: string;
  name: string;
  description: string;
  tags: string[];
  run: (env: RuntimeReplica) => Promise<RuntimeReplica | void>;
  provePersistence?: boolean;
  requiresStress?: boolean;
};

export const SCENARIOS: ScenarioMetadata[] = [
  {
    id: 'lending-lifecycle', name: 'Signed Lending Lifecycle',
    description: 'Bank facility, savings, partial repayment, exact default deadline and capped repayment',
    tags: ['lending', 'core', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Requires durable WAL export and verified recovery.',
    provePersistence: true,
    run: async (env) => (await import('../lending/lifecycle')).lendingLifecycle(env),
  },
  {
    id: 'lending-before-deadline', name: 'Lending Before Deadline',
    description: 'Independent signed lifecycle observed one millisecond before default',
    tags: ['lending', 'core', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Requires durable WAL export and verified recovery.', provePersistence: true,
    run: async (env) => (await import('../lending/lifecycle')).lendingLifecycle(env, -1),
  },
  {
    id: 'lending-after-deadline', name: 'Lending After Deadline',
    description: 'Independent signed lifecycle observed one millisecond after default',
    tags: ['lending', 'core', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Requires durable WAL export and verified recovery.', provePersistence: true,
    run: async (env) => (await import('../lending/lifecycle')).lendingLifecycle(env, 1),
  },
  {
    id: 'htlc-ack-recovery', name: 'Late HTLC ACK Recovery',
    description: 'Withheld upstream ACK, WAL reopen and real jurisdiction dispute', tags: ['htlc', 'dispute', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Closes and reopens the durable Runtime WAL.',
    run: async (env) => (await import('../payments/htlc-ack-recovery')).htlcAckRecovery(env),
  },
  {
    id: 'hub-preserved-reserve-refill', name: 'Preserved Hub Reserve Refill',
    description: 'Offline peer keeps a signed Account frame retained while the restored Hub refills reserves',
    tags: ['hub', 'reserve', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Closes and reopens the durable Runtime WAL.',
    run: async (env) => (await import('../payments/hub-preserved-reserve-refill')).hubPreservedReserveRefill(env),
  },
  {
    id: 'hub-quiesce-offline-peer', name: 'Hub Quiesce With Offline Peer',
    description: 'Node shutdown quiesce keeps a signed frame owed to an offline peer and recovers it from the WAL',
    tags: ['hub', 'quiesce', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Closes and reopens the durable Runtime WAL.',
    run: async (env) => (await import('../payments/hub-quiesce-offline-peer')).hubQuiesceOfflinePeer(env),
  },
  {
    id: 'wallet-away', name: 'Wallet Away During Payment and Dispute',
    description: 'A closed payer and a lost device come back, finish the payment and win a dispute that started without them',
    tags: ['htlc', 'dispute', 'recovery'],
    browserSafe: false, browserUnsafeReason: 'Closes and reopens the durable Runtime WAL.',
    run: async (env) => (await import('../disputes/wallet-away')).walletAway(env),
  },
  {
    id: 'rebalance', name: 'Reserve Rebalance',
    description: 'Reserve rebalancing through the settlement pipeline', tags: ['settlement', 'rebalance'],
    browserSafe: false, browserUnsafeReason: 'Requires the external RPC settlement adapter.',
    run: async (env) => (await import('../settlement/rebalance')).runRebalanceScenario(env),
  },
  {
    id: 'lock-ahb', name: 'HTLC Multi-Hop (A→H→B)',
    description: 'Onion-routed HTLC with secret propagation and fee collection', tags: ['htlc', 'routing', 'onion'],
    browserSafe: true, run: async (env) => (await import('../payments/lock-ahb')).lockAhb(env),
  },
  {
    id: 'htlc-lazy', name: 'Lazy-Entity HTLC',
    description: 'HTLC over lazy 1-of-1 entities on the TypeScript runtime', tags: ['htlc', 'routing'],
    browserSafe: false, browserUnsafeReason: 'Browser execution coverage is not established for this runner.',
    run: async (env) => (await import('../payments/htlc-lazy')).htlcLazy(env),
  },
  {
    id: 'ahb', name: 'Alice-Hub-Bob Triangle',
    description: 'Bilateral consensus, payments, settlement, rollback, and dispute lifecycle', tags: ['consensus', 'core', 'bilateral'],
    browserSafe: true, run: async (env) => { await (await import('../consensus/ahb')).ahb(env); },
  },
  {
    id: 'swap', name: 'Swap Orderbook',
    description: 'Bilateral orderbook with limit orders, partial fills, and cancellation', tags: ['swap', 'orderbook'],
    browserSafe: true, run: async (env) => (await import('../market/swap')).runSwapScenario(env),
  },
  {
    id: 'settle', name: 'Settlement Workspace',
    description: 'Settlement negotiation from proposal through execution or rejection', tags: ['settlement', 'core', 'bilateral'],
    browserSafe: true, run: async (env) => { await (await import('../settlement/settle')).runSettleScenario(env); },
  },
  {
    id: 'htlc-4hop', name: 'HTLC 4-Hop Chain',
    description: 'Four-hop onion payment with fee cascade verification', tags: ['htlc', 'routing'],
    browserSafe: false, browserUnsafeReason: 'Browser adapter coverage is not established for this four-hop runner.',
    run: async (env) => (await import('../payments/htlc-4hop')).htlc4hop(env),
  },
  {
    id: 'grid', name: 'Grid',
    description: 'Multi-entity topology and bilateral consensus grid', tags: ['consensus', 'topology'],
    browserSafe: true, run: async (env) => (await import('../consensus/grid')).grid(env),
  },
  {
    id: 'swap-market', name: 'Multi-Party Swap Market',
    description: 'Eight traders across three orderbooks', tags: ['swap', 'orderbook', 'stress'],
    browserSafe: true, run: async (env) => (await import('../market/swap-market')).swapMarket(env),
  },
  {
    id: 'multi-sig', name: 'Multi-Signer BFT',
    description: 'Two-of-three threshold consensus with offline-validator simulation', tags: ['consensus', 'bft', 'multi-sig'],
    browserSafe: false, browserUnsafeReason: 'Browser adapter coverage is not established for threshold-signature setup.',
    run: async (env) => (await import('../consensus/multi-sig')).multiSig(env),
  },
  {
    id: 'rapid-fire', name: 'Rapid-Fire Stress Test',
    description: 'Bidirectional high-load payments and rollback handling', tags: ['stress', 'bilateral'],
    browserSafe: true, requiresStress: true,
    run: async (env) => (await import('../consensus/rapid-fire')).rapidFire(env),
  },
  {
    id: 'settle-rebalance', name: 'Settlement Rebalance',
    description: 'Settlement followed by reserve rebalance', tags: ['settlement', 'rebalance'],
    browserSafe: false, browserUnsafeReason: 'Requires the external RPC settlement adapter.',
    run: async (env) => (await import('../settlement/settle-rebalance')).runSettleRebalance(env),
  },
  {
    id: 'processbatch', name: 'ProcessBatch Smoke',
    description: 'Hub batch build, broadcast, and on-chain finalization', tags: ['j-batch', 'rebalance', 'rpc'],
    browserSafe: false, browserUnsafeReason: 'Requires RPC contract deployment and on-chain finalization.',
    run: async (env) => (await import('../settlement/processbatch')).runProcessBatchScenario(env),
  },
  {
    id: 'dispute-lifecycle', name: 'Dispute Lifecycle',
    description: 'Unilateral dispute start, timeout, finalization, and resume', tags: ['dispute', 'safety'],
    browserSafe: true, run: async (env) => (await import('../disputes/lifecycle')).runDisputeLifecycle(env),
  },
  {
    id: 'bank-default', name: 'Bank Default and Debt Enforcement',
    description: 'Failed bank: unilateral exits, collateral payout, first-come on-chain debt paid as its reserve refills',
    tags: ['dispute', 'debt', 'safety'],
    browserSafe: true, run: async (env) => (await import('../disputes/bank-default')).runBankDefault(env),
  },
  {
    id: 'dispute-transformer', name: 'Programmable Dispute Transformer',
    description: 'Depository dispute with payment, HTLC, swaps, freeze, and late ACK', tags: ['dispute', 'htlc', 'swap', 'rpc'],
    browserSafe: false, browserUnsafeReason: 'Requires a real Depository RPC contract.',
    run: async (env) => (await import('../disputes/transformer')).runDisputeTransformer(env),
  },
  {
    id: 'live-registration', name: 'Live Token and Entity Registration',
    description: 'Tokens, a company and a hub registered after genesis, then deposit, payment, swap, dispute and withdrawal',
    tags: ['registry', 'settlement', 'dispute', 'swap', 'rpc'],
    browserSafe: false, browserUnsafeReason: 'Deploys ERC-20 contracts and lists them through the Foundation on a real RPC chain.',
    requiresStress: true,
    run: async (env) => (await import('../settlement/live-registration')).runLiveRegistration(env),
  },
  {
    id: 'cross-j', name: 'Cross-Jurisdiction Swap',
    description: 'Swap routed across jurisdiction adapters', tags: ['swap', 'cross-j', 'rpc'],
    browserSafe: false, browserUnsafeReason: 'Requires multiple external jurisdiction adapters.', requiresStress: true,
    run: async (env) => (await import('../cross-j')).crossJ(env),
  },
  {
    id: 'mm-mesh', name: 'Market-Maker Mesh',
    description: 'Multi-process market-maker mesh scenario', tags: ['market-maker', 'mesh', 'rpc'],
    browserSafe: false, browserUnsafeReason: 'Requires managed OS processes and RPC services.', requiresStress: true,
    run: async (env) => (await import('../cross-j/mm-mesh')).mmMesh(env),
  },
];

export const getScenario = (id: string): ScenarioMetadata | undefined =>
  SCENARIOS.find((scenario) => scenario.id === id);

export const getScenariosByTag = (tag: string): ScenarioMetadata[] =>
  SCENARIOS.filter((scenario) => scenario.tags.includes(tag));

export const getBrowserScenarios = (): ScenarioMetadata[] =>
  SCENARIOS.filter((scenario) => scenario.browserSafe);

const SMOKE_SCENARIOS = [
  'processbatch',
  'rebalance',
  'dispute-lifecycle',
  'dispute-transformer',
  'multi-sig',
] as const;

const PAYMENT_ROUTES = [
  'ahb', 'lock-ahb', 'htlc-lazy', 'htlc-4hop', 'htlc-ack-recovery',
] as const;
const PAYMENT_SCENARIOS = [...PAYMENT_ROUTES, 'swap', 'settle-rebalance', 'cross-j'] as const;

// New Runtime flows join the normal gate by default. Leave visual topology
// and dedicated load generators to the full release run.
const CORE_SCENARIOS = SCENARIOS
  .filter(({ id }) => !['grid', 'rapid-fire', 'mm-mesh'].includes(id))
  .map(({ id }) => id);

export const resolveScenarioSet = (set: string): readonly string[] => {
  if (set === 'smoke') return SMOKE_SCENARIOS;
  if (set === 'payments') return PAYMENT_SCENARIOS;
  if (set === 'core') return CORE_SCENARIOS;
  if (['all', 'everything', 'full', 'full-catalog'].includes(set)) {
    return SCENARIOS.map(scenario => scenario.id);
  }
  throw new Error(`UNKNOWN_SCENARIO_SET:${set}`);
};
