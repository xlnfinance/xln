import { expect, test } from 'bun:test';
import {
  applyBookIntentProgram,
  createBookIntentProgram,
} from '../../../entity/books/book-intents';
import { initCrontab } from '../../../entity/scheduler';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { applyCommittedAccountFrameFollowups } from '../../../entity/tx/handlers/account/committed-frame-followups';
import { applyHtlcSecretFollowups } from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { programPaymentTermination } from '../../../books/pay/lifecycle';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';

const id = (byte: string): string => `0x${byte.repeat(64)}`;

test('Book program preserves create -> secret/fee -> delete read-your-writes order', () => {
  const hashlock = id('4');
  const inboundEntity = id('1');
  const state = {
    entityId: id('2'),
    timestamp: 100,
    paybook: { entries: new Map(), feesEarned: 0n },
    accounts: new Map(),
    crontabState: initCrontab(),
  } as any;
  const program = createBookIntentProgram();
  program.openSlot().putPaybookEntry(state, hashlock, {
    hashlock,
    tokenId: 1,
    amount: 10n,
    inboundEntity,
    outboundEntity: id('3'),
    pendingFee: 1n,
    createdTimestamp: 1,
  });
  const accountTxs: Array<{ accountId: string; tx: unknown }> = [];
  applyHtlcSecretFollowups({
    env: {},
    state,
    newState: state,
    outputs: [],
    accountTxs,
    candidateEffects: [],
    bookIntentSlot: program.openSlot(),
  } as never, [{ secret: id('7'), hashlock }]);
  programPaymentTermination(state, hashlock, program.openSlot());

  expect(state.paybook).toEqual({ entries: new Map(), feesEarned: 0n });
  expect(accountTxs).toEqual([{
    accountId: inboundEntity,
    tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret: id('7') } },
  }]);
  expect(program.slots().map(slot => [slot.position, slot.intents.map(intent => intent.kind)]))
    .toEqual([
      [0, ['paybookSet']],
      [1, ['paybookSet', 'paybookFeesSet']],
      [2, ['paybookDelete']],
    ]);

  applyBookIntentProgram(state, program);
  expect(state.paybook).toEqual({ entries: new Map(), feesEarned: 1n });
  expect(collectDerivedDeadlines(state).some((deadline) => deadline.id === `htlc-secret-ack:${hashlock}`)).toBe(false);
});

test('committed resolve followups observe earlier settled flags before deleting route', () => {
  const secret = id('7');
  const hashlock = hashHtlcSecret(secret);
  const inboundEntity = id('1');
  const outboundEntity = id('3');
  const state = {
    entityId: id('2'),
    timestamp: 100,
    paybook: { entries: new Map([[hashlock, {
      hashlock,
      tokenId: 1,
      amount: 10n,
      originated: true,
      inboundEntity,
      outboundEntity,
      createdTimestamp: 1,
    }]]), feesEarned: 0n },
    accounts: new Map(),
  } as any;
  const program = createBookIntentProgram();
  const committedFrame = {
    height: 1,
    stateHash: id('9'),
    accountTxs: [{
      type: 'htlc_resolve',
      data: { lockId: hashlock, outcome: 'secret', secret },
    }],
  } as any;

  applyCommittedAccountFrameFollowups(
    state, inboundEntity, committedFrame, true, [], undefined, [], program.openSlot(),
  );
  expect(program.slots()[0]?.intents).toMatchObject([{ kind: 'paybookSet' }]);
  applyCommittedAccountFrameFollowups(
    state, outboundEntity, committedFrame, true, [], undefined, [], program.openSlot(),
  );
  expect(program.slots()[1]?.intents.map(intent => intent.kind)).toEqual([
    'paybookSet',
    'paybookDelete',
  ]);
  expect(state.paybook.entries.has(hashlock)).toBe(true);

  applyBookIntentProgram(state, program);
  expect(state.paybook.entries.has(hashlock)).toBe(false);
});

test('J-event reveal observes an earlier Book slot and records secret plus fee positionally', () => {
  const secret = id('7');
  const hashlock = hashHtlcSecret(secret);
  const inboundEntity = id('1');
  const state = {
    entityId: id('2'),
    timestamp: 100,
    paybook: { entries: new Map(), feesEarned: 0n },
    accounts: new Map(),
  } as any;
  const program = createBookIntentProgram();
  program.openSlot().putPaybookEntry(state, hashlock, {
    hashlock,
    tokenId: 1,
    amount: 10n,
    inboundEntity,
    pendingFee: 2n,
    createdTimestamp: 1,
  });
  const accountTxs: Array<{ accountId: string; tx: unknown }> = [];

  expect(applyKnownHtlcSecret(
    state,
    accountTxs as never,
    [],
    hashlock,
    secret,
    12,
    'SecretRevealed',
    program.openSlot(),
  )).toBe(true);
  expect(state.paybook).toEqual({ entries: new Map(), feesEarned: 0n });
  expect(program.slots().map(slot => [slot.position, slot.intents.map(intent => intent.kind)]))
    .toEqual([
      [0, ['paybookSet']],
      [1, ['paybookSet', 'paybookFeesSet']],
    ]);
  expect(accountTxs).toEqual([{
    accountId: inboundEntity,
    tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } },
  }]);

  applyBookIntentProgram(state, program);
  expect(state.paybook.feesEarned).toBe(2n);
  expect(state.paybook.entries.get(hashlock)).toMatchObject({ secret });
  expect(state.paybook.entries.get(hashlock)?.pendingFee).toBeUndefined();
});

test('Book writable view isolates top-level mutation without cloning immutable relay data', () => {
  const hashlock = id('4');
  const relay = {
    routeId: id('8'), targetEntityId: id('5'), targetCounterpartyEntityId: id('6'),
    targetLockId: id('7'), targetSignerId: id('9'), fillRatio: 1,
  } as any;
  const original = { hashlock, secretAckPending: true, crossJurisdictionRelay: relay };
  const state = {
    paybook: { entries: new Map([[hashlock, original]]), feesEarned: 0n },
  } as any;
  const slot = createBookIntentProgram().openSlot();
  const writable = slot.getPaybookEntryForWrite(state, hashlock);
  if (!writable) throw new Error('TEST_WRITABLE_PAYBOOK_ENTRY_MISSING');
  writable.secretAckPending = false;

  expect(original.secretAckPending).toBe(true);
  expect(writable).not.toBe(original);
  expect(writable.crossJurisdictionRelay).toBe(relay);
});

test('nested book rollback restores an older slot, tombstones, fees and repeated debits', () => {
  const state = { paybook: { entries: new Map(), feesEarned: 5n } } as Parameters<typeof applyBookIntentProgram>[0];
  const program = createBookIntentProgram();
  const first = program.openSlot();
  const key = id('a');
  const entry = { hashlock: key, tokenId: 1, amount: 20n, createdTimestamp: 1 };
  first.putPaybookEntry(state, key, entry);
  first.reserveFrameOutboundDebit(id('1'), 1, 7n);
  const outer = program.checkpoint();
  first.deletePaybookEntry(state, key);
  first.addPaybookFees(state, 3n);
  const inner = program.checkpoint();
  const second = program.openSlot();
  second.putPaybookEntry(state, key, { ...entry, amount: 30n });
  second.reserveFrameOutboundDebit(id('1'), 1, 9n);
  second.reserveFrameOutboundDebit(id('2'), 1, 4n);
  first.addPaybookFees(state, 4n);
  program.rollbackTo(inner);
  expect(first.getPaybookEntry(state, key)).toBeUndefined();
  expect(first.getFrameOutboundDebit(id('1'), 1)).toBe(7n);
  expect(first.getFrameOutboundDebit(id('2'), 1)).toBe(0n);
  expect(program.slots()).toHaveLength(1);
  first.addPaybookFees(state, 1n);
  expect(program.slots()[0]?.intents.at(-1)).toEqual({ kind: 'paybookFeesSet', feesEarned: 9n });
  program.rollbackTo(outer);
  expect(first.getPaybookEntry(state, key)).toBe(entry);
  expect(program.slots()[0]?.intents).toHaveLength(1);
  first.addPaybookFees(state, 2n);
  applyBookIntentProgram(state, program);
  expect(state.paybook.feesEarned).toBe(7n);
  expect(state.paybook.entries.get(key)).toEqual(entry);
});

test('book checkpoints never inspect the prefix of completed slots', () => {
  const program = createBookIntentProgram();
  let reads = 0;
  for (let i = 0; i < 128; i += 1) {
    program.openSlot().reserveFrameOutboundDebit(id('1'), i, 1n);
    const slot = program.slots()[i]!;
    const intents = slot.intents;
    Object.defineProperty(slot, 'intents', { get: () => { reads += 1; return intents; } });
    program.checkpoint();
  }
  expect(reads).toBe(0);
});
