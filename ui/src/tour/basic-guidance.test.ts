import { expect, test } from 'bun:test';
import type { AccountView } from '../runtime/views';
import { walletCanCloseSafely } from '../runtime/financial/sovereignty';
import { wallet, owner } from '../testing/wallet';
import { t } from '../i18n';
import { cross, endDispute, readAccount } from './basic';
import type { TourContext } from './step';

const makeHubAccount = (input: {
  id: string;
  label: string;
  outCollateral: bigint;
  dispute?: AccountView['dispute'];
  startedByLeft?: boolean;
  disputeTimeout?: number;
  pullsSize?: number;
  locksSize?: number;
}): AccountView =>
  ({
    counterpartyId: input.id,
    label: input.label,
    isHub: true,
    isLeft: true,
    dispute: input.dispute ?? 'none',
    tokens: [
      {
        tokenId: 1,
        signed: 100n,
        delta: { collateral: input.outCollateral },
        derived: { outCollateral: input.outCollateral, outPeerCredit: 100n - input.outCollateral },
      },
    ],
    doc: {
      state: {
        disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
        pulls: new Map(Array.from({ length: input.pullsSize ?? 0 }, (_, i) => [`p${i}`, {}])),
        locks: new Map(Array.from({ length: input.locksSize ?? 0 }, (_, i) => [`l${i}`, {}])),
      },
      activeDispute: input.dispute === 'active'
        ? {
            disputeTimeout: input.disputeTimeout ?? (Math.floor(Date.now() / 1000) + 172_800),
            observedOnChain: true,
            startedByLeft: input.startedByLeft ?? true,
          }
        : undefined,
    },
  }) as unknown as AccountView;

const makeCtx = (
  accounts: AccountView[],
  pathname: string,
  overrides?: {
    summaries?: TourContext['wallet']['summaries'];
    accountsPage?: TourContext['wallet']['accountsPage'];
    crossJurisdictionSwaps?: ReadonlyMap<string, { status: string }>;
  },
): TourContext => ({
  wallet: {
    ...wallet({
      accounts,
      summaries: overrides?.summaries ?? ([{ entityId: owner, signerId: 'signer' }] as unknown as TourContext['wallet']['summaries']),
      ...(overrides && 'accountsPage' in overrides
        ? (overrides.accountsPage ? { accountsPage: overrides.accountsPage } : {})
        : { accountsPage: { totalItems: accounts.length, nextCursor: null, pageCount: 1 } }),
    }),
    ...(overrides?.crossJurisdictionSwaps
      ? { frame: { activeEntity: { core: { crossJurisdictionSwaps: overrides.crossJurisdictionSwaps } } } as unknown as TourContext['wallet']['frame'] }
      : {}),
  },
  pathname,
  openingHub: false,
  events: [],
  before: 0n,
  gas: 0n,
  vault: null,
  note: undefined,
  passed: () => true,
  dom: {
    has: () => false,
    value: () => '',
    text: () => '',
    expanded: () => true,
    pressed: () => false,
    ready: () => false,
  },
});

test('readAccount inspects the selected hub account collateral rather than the whole wallet', () => {
  const unsecuredHub = makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n });
  const securedOther = makeHubAccount({ id: 'h2', label: 'H2', outCollateral: 50n });
  const guidance = readAccount(makeCtx([unsecuredHub, securedOther], '/'));
  expect(guidance.text).toContain('All of it is violet');
  expect(guidance.text).not.toContain('The green part is');
});

test('endDispute uses combined answerSeconds and allows closing only when safe', () => {
  const peerStarted = makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'active', startedByLeft: false });
  expect(endDispute(makeCtx([peerStarted], '/sovereignty')).text).toContain('2 days to answer');
  expect(endDispute(makeCtx([peerStarted], '/sovereignty')).text).not.toContain('You can close the wallet');
  expect(endDispute(makeCtx([peerStarted], '/sovereignty')).text).toContain('Keep this wallet open and online');

  const withPull = makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'active', startedByLeft: true, pullsSize: 1 });
  expect(endDispute(makeCtx([withPull], '/sovereignty')).text).toContain('2 days to answer');
  expect(endDispute(makeCtx([withPull], '/sovereignty')).text).not.toContain('You can close the wallet');

  const safeOwn = makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'active', startedByLeft: true });
  expect(endDispute(makeCtx([safeOwn], '/sovereignty')).text).toContain('2 days to answer');
  expect(endDispute(makeCtx([safeOwn], '/sovereignty')).text).toContain('You can close the wallet now');

  const unconfirmed = {
    ...makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'sent', startedByLeft: true }),
    doc: {
      ...makeHubAccount({ id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'sent', startedByLeft: true }).doc,
      activeDispute: {
        disputeTimeout: 0,
        observedOnChain: false,
        startedByLeft: true,
      },
    },
  } as unknown as AccountView;
  expect(endDispute(makeCtx([unconfirmed], '/sovereignty')).text).not.toContain('You can close the wallet');
  expect(endDispute(makeCtx([unconfirmed], '/sovereignty')).text).toContain('Keep this wallet open and online');

  // Reordering two simultaneous disputes (own-started + peer-started) must never advise closing the wallet.
  expect(endDispute(makeCtx([safeOwn, peerStarted], '/sovereignty')).text).not.toContain('You can close the wallet');
  expect(endDispute(makeCtx([peerStarted, safeOwn], '/sovereignty')).text).not.toContain('You can close the wallet');

  // Expired disputeTimeout must never advise closing and returning in 2 days even when the finalize dialog is closed.
  const expiredOwn = makeHubAccount({
    id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'active', startedByLeft: true,
    disputeTimeout: Math.floor(Date.now() / 1000) - 60,
  });
  expect(endDispute(makeCtx([expiredOwn], '/sovereignty')).text).toContain('The time to answer is over');
  expect(endDispute(makeCtx([expiredOwn], '/sovereignty')).text).not.toContain('You can close the wallet');

  // Non-terminal cross-Jurisdiction swap requires staying online even if local pull maps are empty.
  const ctxWithOpenSwap = makeCtx([safeOwn], '/sovereignty', {
    crossJurisdictionSwaps: new Map([['x1', { status: 'resting' }]]),
  });
  expect(endDispute(ctxWithOpenSwap).text).not.toContain('You can close the wallet');
  expect(endDispute(ctxWithOpenSwap).text).toContain('Keep this wallet open and online');

  // Second signed Entity (another Jurisdiction not loaded in this view-frame) must forbid closing.
  const ctxTwoEntities = makeCtx([safeOwn], '/sovereignty', {
    summaries: [
      { entityId: owner, signerId: 'signer' },
      { entityId: `0x${'b'.repeat(64)}`, signerId: 'signer' },
    ] as unknown as TourContext['wallet']['summaries'],
  });
  expect(endDispute(ctxTwoEntities).text).not.toContain('You can close the wallet');
  expect(endDispute(ctxTwoEntities).text).toContain('Keep this wallet open and online');

  // Partial Account page (nextCursor !== null or totalItems > accounts.length or missing accountsPage) must forbid closing.
  const ctxPartialCursor = makeCtx([safeOwn], '/sovereignty', {
    accountsPage: { totalItems: 51, nextCursor: 'cursor-50', pageCount: 2 },
  });
  expect(endDispute(ctxPartialCursor).text).not.toContain('You can close the wallet');
  const ctxMissingPage = makeCtx([safeOwn], '/sovereignty', { accountsPage: undefined });
  expect(endDispute(ctxMissingPage).text).not.toContain('You can close the wallet');

  // Two own-started disputes where the 2nd is expired must report expiry regardless of account order.
  expect(endDispute(makeCtx([safeOwn, expiredOwn], '/sovereignty')).text).toContain('The time to answer is over');
  expect(endDispute(makeCtx([safeOwn, expiredOwn], '/sovereignty')).text).not.toContain('You can close the wallet');
  expect(endDispute(makeCtx([expiredOwn, safeOwn], '/sovereignty')).text).toContain('The time to answer is over');
  expect(endDispute(makeCtx([expiredOwn, safeOwn], '/sovereignty')).text).not.toContain('You can close the wallet');

  // An own-started dispute whose end is already queued in the J-batch must not advise closing the wallet.
  const queuedOwn = {
    ...safeOwn,
    doc: {
      ...safeOwn.doc,
      activeDispute: {
        ...safeOwn.doc.activeDispute,
        finalizeQueued: true,
      },
    },
  } as unknown as AccountView;
  expect(endDispute(makeCtx([queuedOwn], '/sovereignty')).text).not.toContain('You can close the wallet');
  expect(endDispute(makeCtx([queuedOwn], '/sovereignty')).text).toContain('Keep this wallet open and online');

  // Non-finite clock or timeout must fail closed.
  const safeCtx = makeCtx([safeOwn], '/sovereignty');
  expect(walletCanCloseSafely(safeCtx.wallet, Number.NaN)).toBe(false);
  const infOwn = makeHubAccount({
    id: 'h1', label: 'H1', outCollateral: 0n, dispute: 'active', startedByLeft: true,
    disputeTimeout: Number.POSITIVE_INFINITY,
  });
  expect(walletCanCloseSafely(makeCtx([infOwn], '/sovereignty').wallet, Date.now())).toBe(false);
});

test('cross tutorial step uses the same translation key as the swap-cross-mode button', () => {
  const ctx = makeCtx([], '/swap');
  expect(cross(ctx)).toEqual({
    target: 'swap-cross-mode',
    text: `Choose ${t('swap.acrossJurisdictions')}.`,
    waiting: 'Waiting for both networks to settle',
  });
});
