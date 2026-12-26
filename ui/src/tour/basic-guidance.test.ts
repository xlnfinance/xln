import { expect, test } from 'bun:test';
import type { AccountView } from '../runtime/views';
import { wallet } from '../testing/wallet';
import { endDispute, readAccount } from './basic';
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

const makeCtx = (accounts: AccountView[], pathname: string): TourContext => ({
  wallet: wallet({ accounts }),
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
  const ctxWithOpenSwap: TourContext = {
    ...makeCtx([safeOwn], '/sovereignty'),
    wallet: {
      ...wallet({ accounts: [safeOwn] }),
      frame: {
        activeEntity: {
          core: { crossJurisdictionSwaps: new Map([['x1', { status: 'resting' }]]) },
        },
      },
    } as unknown as TourContext['wallet'],
  };
  expect(endDispute(ctxWithOpenSwap).text).not.toContain('You can close the wallet');
  expect(endDispute(ctxWithOpenSwap).text).toContain('Keep this wallet open and online');
});
