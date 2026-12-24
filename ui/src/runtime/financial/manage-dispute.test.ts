import { expect, test } from 'bun:test';
import { describeSettlementOp, disputeView, finalizeWaitsUntil, settlementView } from './manage';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const OTHER = `0x${'33'.repeat(32)}`;
type DisputeDoc = NonNullable<Parameters<typeof disputeView>[0]>;
const account = (status: DisputeDoc['status']): DisputeDoc => ({
  status,
  state: { leftEntity: LEFT, rightEntity: RIGHT },
});
const placeholder: NonNullable<DisputeDoc['activeDispute']> = {
  startedByLeft: true,
  initialProofbodyHash: `0x${'44'.repeat(32)}`,
  initialNonce: 1,
  initialProposerIsLeft: true,
  disputeTimeout: 0,
  jNonce: 0,
  starterCounterProofCommitment: `0x${'00'.repeat(32)}`,
  observedOnChain: false,
  finalizeQueued: false,
};

test('finalized dispute stays closed when finality clears activeDispute but retains disputed status', () => {
  const finalized = account('disputed');
  const view = disputeView(finalized, true);
  expect(view.phase).toBe('closed');
  expect(view.timeout).toBe(0);
  expect(view.finalizeQueued).toBe(false);
  expect(finalized.status).toBe('disputed');
  expect(disputeView(finalized, false).phase).toBe('closed');
  expect(disputeView(finalized, true, { disputeStarts: [{ counterentity: OTHER }] }).phase).toBe('closed');
});

test('dispute lifecycle distinguishes preparation, its own batch, pending observation and the real response window', () => {
  expect(disputeView(account('active'), true).phase).toBe('none');
  const preparing = {
    ...account('dispute_preparing'),
    disputePrepare: { startedAt: 1_000, readyAfter: 2_000, reason: 'user requested dispute' },
  };
  expect(disputeView(preparing, true).phase).toBe('preparing');
  expect(disputeView(preparing, true).reason).toBe('user requested dispute');
  const pending = { ...account('disputed'), activeDispute: placeholder };
  expect(disputeView(pending, true).phase).toBe('sent');
  expect(disputeView(pending, true).observedOnChain).toBe(false);
  expect(disputeView(pending, true, { disputeStarts: [{ counterentity: OTHER }] }).phase).toBe('sent');
  expect(disputeView(pending, true, { disputeStarts: [{ counterentity: RIGHT }] }).phase).toBe('queued');
  expect(disputeView(pending, false, { disputeStarts: [{ counterentity: LEFT }] }).phase).toBe('queued');
  const observed = {
    ...pending,
    activeDispute: { ...placeholder, observedOnChain: true, disputeTimeout: 120, finalizeQueued: true },
  };
  expect(disputeView(observed, true)).toEqual({
    phase: 'active', startedByUs: true, timeout: 120, observedOnChain: true, finalizeQueued: true, reason: '',
  });
  expect(disputeView(observed, false).startedByUs).toBe(false);
});

test('after the window the wait is the moment the Entity set for itself, not its short retries', () => {
  const timeout = 1_800_000_000;
  const opensAt = (timeout + 86_400) * 1000;
  const core = (timestamp: number, triggerAt: number): Parameters<typeof finalizeWaitsUntil>[0] => ({
    timestamp,
    crontabState: {
      tasks: new Map(),
      hooks: new Map([[`dispute-deadline:${RIGHT}`, {
        id: `dispute-deadline:${RIGHT}`, type: 'dispute_deadline', triggerAt, data: { accountId: RIGHT },
      }]]),
    },
  });
  expect(finalizeWaitsUntil(core(timeout * 1000, opensAt), RIGHT, timeout)).toBe(opensAt);
  expect(finalizeWaitsUntil(core(opensAt, opensAt), RIGHT, timeout)).toBeNull();
  expect(finalizeWaitsUntil(core(timeout * 1000 - 1, opensAt), RIGHT, timeout)).toBeNull();
  expect(finalizeWaitsUntil(core(timeout * 1000, timeout * 1000 + 1_000), RIGHT, timeout)).toBeNull();
  expect(finalizeWaitsUntil(core(timeout * 1000, opensAt), OTHER, timeout)).toBeNull();
  expect(finalizeWaitsUntil({ timestamp: timeout * 1000 }, RIGHT, timeout)).toBeNull();
});

test('describeSettlementOp distinguishes multiple open debts in the same token', () => {
  const money = (tokenId: number, amount: bigint) => `${amount} T${tokenId}`;
  const first = describeSettlementOp(
    { type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n },
    money,
    true,
    true,
  );
  const second = describeSettlementOp(
    { type: 'forgive', leftIsDebtor: false, tokenId: 1, debtIndex: 2, createdSeq: 9n },
    money,
    true,
    true,
  );
  expect(first).toBe('forgive your debt #0 (seq 1) in token 1');
  expect(second).toBe('forgive their debt #2 (seq 9) in token 1');
  expect(first).not.toBe(second);
});

test('an open settlement is visible from both sides, and only an unsigned one can be cleared', () => {
  const settlement = {
    workspaceHash: `0x${'5e'.repeat(32)}`, ops: [{ type: 'c2r' as const, tokenId: 1, amount: 5n }], opCount: 1,
    lastModifiedByLeft: true, executorIsLeft: true, status: 'awaiting_counterparty' as const, revision: 1, memo: '',
    leftSigned: false, rightSigned: false, cancellable: true,
  };
  expect(settlementView({ settlement }, true)).toMatchObject({ phase: 'awaiting_them', proposedByUs: true, cancellable: true });
  expect(settlementView({ settlement }, false)).toMatchObject({ phase: 'awaiting_you', proposedByUs: false, cancellable: true });
  expect(settlementView({ settlement: { ...settlement, rightSigned: true, cancellable: false } }, true)).toMatchObject({ signedByThem: true, cancellable: false });
  expect(settlementView({ settlement: { ...settlement, opCount: 70 } }, false)?.hiddenOps).toBe(69);
  // The hub has not even taken the proposal: the Account is busy, and nothing can be cleared yet.
  expect(settlementView({ settlementPending: true }, true)).toMatchObject({ phase: 'awaiting_them', stepPending: true, cancellable: false });
  expect(settlementView({}, true)).toBeNull();
});
