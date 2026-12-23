/**
 * The one list of what a person does with xln and which browser tests prove it.
 * A test is a spec file or `file::exact title`. A wallet with no tests is a visible gap, not an omission.
 */
export type Wallet = 'react' | 'svelte';
export const WALLETS: readonly Wallet[] = ['react', 'svelte'];

export type Flow = Readonly<{
  id: string;
  name: string;
  react: readonly string[];
  svelte: readonly string[];
}>;
type FlowGroup = Readonly<{ id: string; name: string; flows: readonly Flow[] }>;

const flow = (id: string, name: string, tests: Partial<Record<Wallet, readonly string[]>> = {}): Flow =>
  ({ id, name, react: tests.react ?? [], svelte: tests.svelte ?? [] });

export const FLOW_GROUPS: readonly FlowGroup[] = [
  { id: 'start', name: 'Start and restore a wallet', flows: [
    flow('create', 'Create a wallet', { react: ['ui/tests/e2e-wallet-entry.spec.ts'] }),
    flow('reopen', 'Close the wallet and open it again', {
      react: ['ui/tests/e2e-demo-sync.spec.ts', 'ui/tests/e2e-recovery.spec.ts',
        'tests/e2e/runtime/e2e-runtime-persistence.spec.ts'],
    }),
    flow('release-build', 'Use the release build from first import to restore', {
      react: ['ui/tests/e2e-production-wallet.spec.ts'],
    }),
    flow('restore-file', 'Restore a wallet from a backup file', { react: ['ui/tests/e2e-file-restore.spec.ts'] }),
    flow('brainvault', 'Create a wallet from a name and password', {
      react: ['tests/e2e/recovery/e2e-brainvault-parity.spec.ts'],
    }),
    flow('two-tabs', 'Open the same wallet in two tabs', {
      react: ['tests/e2e/runtime/e2e-active-tab-lock.spec.ts::React wallet transfers ownership only after the previous Runtime drains'],
      svelte: [
        'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::second /app tab takes ownership and first becomes inactive',
        'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::inactive tab stays inert until explicit active-lock claim',
        'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::pay deeplink path also participates in ownership handoff',
        'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::projection route cannot evict an active embedded Runtime owner',
      ],
    }),
    flow('tour', 'Learn the wallet with the guide', {
      react: ['ui/tests/e2e-tour.spec.ts'], svelte: ['ui/tests/e2e-svelte-tutorial.spec.ts'],
    }),
    flow('look', 'Change how the wallet looks', {
      react: ['ui/tests/e2e-appearance.spec.ts', 'ui/tests/e2e-ledger-home.spec.ts', 'ui/tests/e2e-wallet-skins.spec.ts'],
      svelte: ['ui/tests/e2e-wallet-skins.spec.ts'],
    }),
  ] },
  { id: 'payments', name: 'Receive and pay', flows: [
    flow('faucet', 'Get test money', {
      react: ['ui/tests/e2e-home-faucet.spec.ts', 'ui/tests/e2e-repeat-faucet.spec.ts'],
    }),
    flow('pay', 'Pay another person', {
      react: ['ui/tests/e2e-payment.spec.ts'], svelte: ['ui/tests/e2e-svelte-pay.spec.ts'],
    }),
    flow('pay-both-ways', 'Two people pay each other', {
      react: ['tests/e2e-payment.spec.ts', 'tests/e2e/payments/e2e-ahb-payment.spec.ts',
        'tests/e2e/payments/e2e-payment-smoke.spec.ts', 'tests/e2e/runtime/e2e-ahb-isolated.spec.ts'],
    }),
    flow('pay-request', 'Pay a shared link or a QR code', {
      react: ['tests/e2e/payments/e2e-invoice-qr.spec.ts', 'tests/e2e/payments/e2e-pay-deeplink.spec.ts'],
    }),
    flow('pay-across-hubs', 'Pay someone at another hub', {
      react: ['tests/e2e/payments/e2e-three-hub-payment.spec.ts', 'tests/e2e/payments/e2e-multiroute-load.spec.ts'],
    }),
    flow('notifications', 'Notice an incoming payment', {
      react: ['ui/tests/e2e-notifications.spec.ts'], svelte: ['ui/tests/e2e-notifications.spec.ts'],
    }),
    flow('move', 'Move money between the chain and the hub', {
      react: ['ui/tests/e2e-reserve-funding.spec.ts', 'ui/tests/e2e-move.spec.ts', 'tests/e2e/payments/e2e-move.spec.ts'],
      svelte: ['tests/e2e/payments/e2e-move.spec.ts::Svelte account to remote reserve credits the selected React wallet'],
    }),
  ] },
  { id: 'swaps', name: 'Swap', flows: [
    flow('swap', 'Swap two assets on one network', {
      react: ['ui/tests/e2e-swap.spec.ts'], svelte: ['ui/tests/e2e-svelte-swap-notification.spec.ts'],
    }),
    flow('swap-cancel', 'Cancel an open order', { react: ['ui/tests/e2e-swap-cancel.spec.ts'] }),
    flow('swap-book', 'Trade from the order book', { react: ['tests/e2e/swap/e2e-swap.spec.ts'] }),
    flow('swap-people', 'Trade with another person', {
      react: ['tests/e2e/swap/e2e-swap-isolated.spec.ts', 'tests/e2e/swap/e2e-three-hub-swap.spec.ts'],
    }),
  ] },
  { id: 'cross-swaps', name: 'Cross-swap', flows: [
    flow('cross-swap', 'Swap between two networks', {
      react: ['ui/tests/e2e-cross-swap.spec.ts', 'tests/e2e-cross-j-swap.spec.ts'],
      svelte: ['ui/tests/e2e-svelte-cross-tutorial.spec.ts'],
    }),
    flow('cross-swap-partial', 'Close a partly filled cross-swap', {
      react: ['ui/tests/e2e-cross-swap-partial.spec.ts'],
    }),
  ] },
  { id: 'lend', name: 'Lend', flows: [
    flow('loan', 'Save, borrow and repay', {
      react: ['ui/tests/lending/e2e-principal.spec.ts', 'ui/tests/e2e-lending.spec.ts'],
      svelte: ['ui/tests/lending/e2e-svelte-principal.spec.ts'],
    }),
    flow('savings', 'Keep savings and withdraw on demand', { react: ['ui/tests/lending/e2e-demand.spec.ts'] }),
    flow('bank', 'Approve and refuse borrowers as a bank', {
      react: ['ui/tests/lending/e2e-bank-policy.spec.ts', 'ui/tests/lending/e2e-unfunded.spec.ts'],
    }),
    flow('loan-refused', 'Enter a wrong loan amount', {
      react: ['ui/tests/e2e-lending-availability.spec.ts', 'tests/e2e/product/e2e-lending.spec.ts'],
    }),
  ] },
  { id: 'credit', name: 'Credit and collateral', flows: [
    flow('accounts', 'Open Accounts with several hubs', { react: ['tests/e2e/product/e2e-user-journey.spec.ts'] }),
    flow('credit-limit', 'Set the credit limit of a hub', { react: ['ui/tests/e2e-account-credit.spec.ts'] }),
    flow('direct-credit', 'Give credit to a person without a hub', { react: ['ui/tests/e2e-direct-credit.spec.ts'] }),
    flow('collateral', 'Ask the hub to lock collateral', { react: ['ui/tests/e2e-collateral.spec.ts'] }),
    flow('rebalance', 'Let the hub lock collateral by itself', {
      react: ['tests/e2e/payments/e2e-rebalance-bar.spec.ts'],
    }),
  ] },
  { id: 'disputes', name: 'Dispute and exit', flows: [
    flow('dispute', 'Dispute an Account and take the money out', {
      react: ['ui/tests/e2e-dispute-finality.spec.ts', 'tests/e2e-dispute.spec.ts'],
      svelte: ['ui/tests/e2e-svelte-dispute-finality.spec.ts'],
    }),
    flow('debt', 'See the debt left by a failed hub', { react: ['tests/e2e/product/e2e-debt-ledger.spec.ts'] }),
  ] },
  { id: 'offline', name: 'Offline and tower', flows: [
    flow('tower-restore', 'Restore a lost device from the tower', {
      react: ['ui/tests/e2e-tower-restore.spec.ts', 'tests/e2e/recovery/e2e-watchtower-recovery.spec.ts'],
      svelte: ['ui/tests/e2e-svelte-tower-restore.spec.ts'],
    }),
    flow('tower-protects', 'The tower answers a dishonest hub while you are offline', {
      react: ['ui/tests/e2e-dispute-protection.spec.ts'],
    }),
    flow('protection', 'Check who protects your money', { react: ['ui/tests/e2e-sovereignty.spec.ts'] }),
    flow('hub-down', 'Leave while the hub, its server and the tower are down', {
      react: ['ui/tests/e2e-hub-outage-exit.spec.ts'],
    }),
  ] },
  { id: 'companies', name: 'Company', flows: [
    flow('company', 'Create a company and issue its shares', {
      react: ['ui/tests/e2e-tutorial-company.spec.ts::company lesson registers a real Entity, releases both share classes, then another wallet can open'],
    }),
    flow('board', 'Run a company with two directors', {
      react: ['ui/tests/e2e-tutorial-company.spec.ts::two independent BrainVaults form a registered 2-of-2 board and sign together'],
    }),
    flow('shares-trade', 'Trade company shares'),
    flow('board-replace', 'Replace the board'),
  ] },
  { id: 'custody', name: 'Custody exchange', flows: [
    flow('custody-login', 'Sign in to the exchange with the wallet', { react: ['ui/tests/e2e-bridge-login.spec.ts'] }),
    flow('custody-shop', 'Pay a shop order', { react: ['ui/tests/e2e-bridge-shop.spec.ts'] }),
    flow('custody-money', 'Deposit to the exchange, trade and withdraw', { react: ['tests/e2e-custody.spec.ts'] }),
  ] },
];

export const FLOWS: readonly Flow[] = FLOW_GROUPS.flatMap(group => group.flows);

/** Browser specs that check something other than what a wallet user does, each with its reason. */
export const OTHER_SPECS: Readonly<Record<string, string>> = {
  'frontend/tests/brainvault-default.spec.ts': 'BrainVault site',
  'frontend/tests/brainvault-recovery-choice.spec.ts': 'BrainVault site',
  'frontend/tests/qa-panel.spec.ts': 'this control panel',
  'frontend/tests/qa-recordings.spec.ts': 'load test recordings',
  'frontend/tests/runtime-command-journal.spec.ts': 'remote operator commands',
  'frontend/tests/tools.spec.ts': 'tools directory',
  'tests/e2e/product/e2e-ui-screenshots.spec.ts': 'screenshots of every screen',
  'tests/e2e/recovery/e2e-storage-writer-lock.spec.ts': 'browser storage without a wallet screen',
  'tests/e2e/runtime/demo/e2e-embed-demo.spec.ts': 'presenter demo',
  'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts': 'operator access to a remote Runtime',
  'tests/e2e/runtime/e2e-radapter-remote-part-2.spec.ts': 'operator access to a remote Runtime',
  'tests/e2e/runtime/e2e-runtime-ingress-debug.spec.ts': 'malformed input from a developer page',
  'tests/sites/dockview.spec.ts': 'public site',
  'tests/sites/docs-site.spec.ts': 'public site',
  'tests/sites/install-site.spec.ts': 'public site',
  'tests/sites/rcpan-site.spec.ts': 'public site',
  'tests/sites/stack-site.spec.ts': 'public site',
  'tests/sites/xln-mascot.spec.ts': 'public site',
  'ui/tests/e2e-hub-outage-payout.spec.ts': 'two phases separated by the real dispute period',
  'ui/tests/e2e-ledger-entry.spec.ts': 'checks a downloaded release archive',
  'ui/tests/e2e-visual-pipeline.spec.ts': 'screenshots of every screen',
};

/** Problems of the list itself: a spec in no flow, a test that does not exist, a repeated id. */
export const catalogProblems = (
  specs: readonly string[],
  tests: readonly { file: string; title: string }[],
): string[] => {
  const files = new Set(specs);
  const ids = new Set(tests.map(test => `${test.file}::${test.title}`));
  const problems: string[] = [];
  const listed = new Set<string>(Object.keys(OTHER_SPECS));
  for (const spec of listed) if (!files.has(spec)) problems.push(`FLOW_SPEC_MISSING:${spec}`);
  // A flow and a group are both named on the command line.
  const seen = new Set<string>(FLOW_GROUPS.map(group => group.id));
  for (const item of FLOWS) {
    if (seen.has(item.id)) problems.push(`FLOW_ID_REPEATED:${item.id}`);
    seen.add(item.id);
    for (const spec of [...item.react, ...item.svelte]) {
      if (!(spec.includes('::') ? ids : files).has(spec)) problems.push(`FLOW_TEST_MISSING:${item.id}:${spec}`);
      const [file = ''] = spec.split('::');
      if (Object.hasOwn(OTHER_SPECS, file)) problems.push(`FLOW_SPEC_EXCLUDED_AND_USED:${file}`);
      listed.add(file);
    }
  }
  for (const file of files) if (!listed.has(file)) problems.push(`FLOW_MISSING_FOR_SPEC:${file}`);
  // A file listed by title must have every one of its tests in some flow.
  const all = new Set(FLOWS.flatMap(item => [...item.react, ...item.svelte]));
  const byTitle = new Set([...all].filter(spec => spec.includes('::')).map(spec => spec.split('::')[0]));
  for (const test of tests) {
    if (byTitle.has(test.file) && !all.has(test.file) && !all.has(`${test.file}::${test.title}`)) {
      problems.push(`FLOW_MISSING_FOR_TEST:${test.file}::${test.title}`);
    }
  }
  return problems;
};
