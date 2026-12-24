import { PersistentAccountStateMap } from '../../../core/account/state/persistent-state-map';
import { createEmptyBatch, type JBatch } from '../../../core/jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../core/runtime';
import { readEntityFrameEvents } from '../../../core/entity/frame-events';
import { handleJBroadcast } from '../../../core/entity/tx/handlers/j-batch/j-broadcast';
import {
  addr, entity, getTestAccountForWrite, installJurisdictions, makeAccount, makeJurisdiction, makeState,
} from '../../../core/__tests__/helpers/cross-j';

/** A batch as its transfers (by amount), secrets (by byte) and Account operations (by peer byte, some with a nonce). */
type Ops = {
  transfers?: number[];
  reveals?: string[];
  answers?: string[];
  starts?: string[];
  dueExits?: string[];
  waitingExits?: string[];
  deposits?: string[];
  withdrawals?: [string, number][];
  settlements?: [string, number][];
};
type Case = { name: string; automatic?: true; ordinaryNext: boolean; draft: Ops; recovery: Ops[] };

const OWNER = entity('11');
const NOW_SECONDS = 1;
const NOT_DUE = 4_000_000_000;
/** The chain takes an answer against the first peer still, against the second no more. */
const DISPUTES: Record<string, number> = { '33': 2, '44': 1 };
const HEALTHY = '77';

const upTo = (count: number): number[] => Array.from({ length: count }, (_, at) => at + 1);

const cases: Case[] = [
  { name: 'an aborted batch goes before an ordinary draft', ordinaryNext: false, draft: { transfers: [1] }, recovery: [{ transfers: [2] }, { transfers: [3] }] },
  { name: 'evidence goes before all that a peer can make revert', ordinaryNext: true, draft: { transfers: [1], reveals: ['61'], answers: ['33'], starts: ['55'], dueExits: ['44'] }, recovery: [{ transfers: [2] }] },
  { name: 'starts and one due exit leave without ordinary work', ordinaryNext: false, draft: { transfers: [1], starts: ['55', '66'], waitingExits: ['33'], dueExits: ['44', '88'] }, recovery: [] },
  { name: 'ordinary work has the next turn', ordinaryNext: true, draft: { transfers: [1], starts: ['55'], dueExits: ['44'] }, recovery: [{ transfers: [2] }] },
  { name: 'a turn without work passes to the other class', ordinaryNext: true, draft: { dueExits: ['44'] }, recovery: [] },
  { name: 'an exit that is not due yet holds back nothing', ordinaryNext: false, draft: { transfers: [1], waitingExits: ['33'] }, recovery: [] },
  { name: 'exits that are not due yet send nothing', ordinaryNext: false, draft: { waitingExits: ['33', '44'] }, recovery: [] },
  { name: 'what the chain refuses by now leaves every batch', ordinaryNext: false, draft: { answers: ['44'], deposits: ['33', '77'], withdrawals: [['33', 9], ['77', 5], ['77', 6]], settlements: [['44', 9], ['77', 7]] }, recovery: [{ settlements: [['77', 5]] }, { transfers: [2], deposits: ['44'] }] },
  { name: 'a send that nobody signed takes evidence and leaves unsigned work', automatic: true, ordinaryNext: true, draft: { transfers: [1], reveals: ['61'], deposits: ['77'], withdrawals: [['77', 6]], settlements: [['77', 7]] }, recovery: [] },
  { name: 'unsigned work holds no start and no exit', automatic: true, ordinaryNext: true, draft: { transfers: [1], starts: ['55'], dueExits: ['44'] }, recovery: [] },
  { name: 'a send that nobody signed takes work signed before', automatic: true, ordinaryNext: false, draft: { transfers: [1] }, recovery: [{ transfers: [2] }, { transfers: [3] }] },
  { name: 'unsigned work alone sends nothing', automatic: true, ordinaryNext: false, draft: { transfers: [1], waitingExits: ['33'] }, recovery: [] },
  { name: 'moves that do not fit one batch leave in the next, in the order of the contract', ordinaryNext: false, draft: { transfers: upTo(40), withdrawals: upTo(15).map(at => ['77', 5 + at]), deposits: ['77'] }, recovery: [] },
  { name: 'what a settlement brings waits for it', ordinaryNext: false, draft: { transfers: [1], settlements: upTo(33).map(at => ['77', 5 + at]), deposits: ['77'] }, recovery: [] },
];

const EMPTY_BODY = { watchSeed: entity('66'), leftResponseSeconds: 1, rightResponseSeconds: 1, offdeltas: [], tokenIds: [], transformers: [] };

const exit = (byte: string, submitNotBeforeTimestamp?: number): JBatch['disputeFinalizations'][number] => ({
  counterentity: entity(byte), initialNonce: 1, finalNonce: 2, proposerIsLeft: true, initialProofbodyHash: entity('55'),
  finalProofbody: EMPTY_BODY, starterArguments: '0x', otherArguments: '0x', sig: '0x66', startedByLeft: true, cooperative: false,
  ...(submitNotBeforeTimestamp ? { submitNotBeforeTimestamp } : {}),
});

const buildBatch = (ops: Ops): JBatch => ({
  ...createEmptyBatch(),
  reserveToReserve: (ops.transfers ?? []).map(amount => ({ receivingEntity: entity('22'), tokenId: 1, amount: BigInt(amount) })),
  revealSecrets: (ops.reveals ?? []).map(byte => ({ transformer: addr('44'), secret: entity(byte) })),
  counterDisputes: (ops.answers ?? []).map(byte => ({
    counterentity: entity(byte), initialNonce: 1, initialProofbodyHash: entity('55'), counterNonce: 2, proposerIsLeft: true,
    counterProofbody: EMPTY_BODY, sig: '0x66',
  })),
  disputeStarts: (ops.starts ?? []).map(byte => ({
    counterentity: entity(byte), nonce: 1, proposerIsLeft: true, proofbodyHash: entity('55'), watchSeed: entity('66'), sig: '0x66',
    initialProofbody: EMPTY_BODY, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: entity('00'),
  })),
  disputeFinalizations: [...(ops.waitingExits ?? []).map(byte => exit(byte, NOT_DUE)), ...(ops.dueExits ?? []).map(byte => exit(byte))],
  reserveToCollateral: ops.deposits?.length
    ? [{ tokenId: 1, receivingEntity: OWNER, pairs: ops.deposits.map(byte => ({ entity: entity(byte), amount: 1n })) }]
    : [],
  collateralToReserve: (ops.withdrawals ?? []).map(([byte, nonce]) => ({ counterparty: entity(byte), tokenId: 1, amount: 1n, nonce, sig: '0x66' })),
  settlements: (ops.settlements ?? []).map(([byte, nonce]) => ({
    leftEntity: OWNER, rightEntity: entity(byte), diffs: [], forgiveDebts: [], sig: '0x66', nonce,
  })),
});

const byteOf = (id: string): string => id.slice(2, 4);

const readBatch = (batch: JBatch): Required<Ops> => ({
  transfers: batch.reserveToReserve.map(op => Number(op.amount)),
  reveals: batch.revealSecrets.map(op => byteOf(op.secret)),
  answers: batch.counterDisputes.map(op => byteOf(op.counterentity)),
  starts: batch.disputeStarts.map(op => byteOf(op.counterentity)),
  dueExits: batch.disputeFinalizations.filter(op => !op.submitNotBeforeTimestamp).map(op => byteOf(op.counterentity)),
  waitingExits: batch.disputeFinalizations.filter(op => op.submitNotBeforeTimestamp).map(op => byteOf(op.counterentity)),
  deposits: batch.reserveToCollateral.flatMap(op => op.pairs.map(pair => byteOf(pair.entity))),
  withdrawals: batch.collateralToReserve.map(op => [byteOf(op.counterparty), op.nonce]),
  settlements: batch.settlements.map(op => [byteOf(op.rightEntity), op.nonce]),
});

/** Which batch a broadcast takes, what it drops, and what it leaves in the draft and in the queue of aborted batches. */
export const executeBroadcastOrderVectors = async () => Promise.all(cases.map(async row => {
  const jurisdiction = makeJurisdiction('broadcast-order', 31337, 'a1', 'b2');
  const env = createEmptyEnv('broadcast-order');
  installJurisdictions(env, jurisdiction);
  const state = makeState(OWNER, addr('35'), jurisdiction, entity('22'));
  state.timestamp = NOW_SECONDS * 1_000;
  const { chainId, depositoryAddress } = jurisdiction;
  if (!chainId || !depositoryAddress) throw new Error('BROADCAST_ORDER_JURISDICTION_INCOMPLETE');
  const peers = [...Object.keys(DISPUTES), HEALTHY];
  for (const peer of peers) {
    state.accounts.set(entity(peer), makeAccount(OWNER, entity(peer), { chainId, depositoryAddress }));
    const account = getTestAccountForWrite(state, entity(peer));
    account.state.jNonce = 5;
    account.shadow.rebalance.submittedAtByToken = PersistentAccountStateMap.fromEntries('rebalanceShadowSubmitted', [[1, 900]]);
    const disputeTimeout = DISPUTES[peer];
    if (disputeTimeout === undefined) continue;
    account.status = 'disputed';
    account.activeDispute = {
      startedByLeft: true, initialProofbodyHash: entity('55'), initialNonce: 1, initialProposerIsLeft: true, disputeTimeout,
      jNonce: 5, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: entity('00'),
    };
  }
  state.jBatchState = {
    batch: buildBatch(row.draft), recoveryBatches: row.recovery.map(buildBatch), jurisdiction: null,
    lastBroadcast: 0, broadcastCount: 0, failedAttempts: 0, status: 'accumulating', entityNonce: 0,
    ...(row.ordinaryNext ? { ordinaryNext: true as const } : {}),
  };
  const { newState } = await handleJBroadcast(state, { type: 'j_broadcast', data: row.automatic ? { automatic: true } : {} }, env, true);
  const after = newState.jBatchState;
  if (!after) throw new Error('BROADCAST_ORDER_BATCH_STATE_MISSING');
  return {
    ...row,
    expected: {
      sent: after.sentBatch ? readBatch(after.sentBatch.batch) : null,
      draft: readBatch(after.batch),
      recovery: (after.recoveryBatches ?? []).map(readBatch),
      sendsDraftNext: after.autoBroadcastDraft === true,
      ordinaryNext: after.ordinaryNext === true,
      released: peers.filter(peer => newState.accounts.get(entity(peer))?.shadow.rebalance.submittedAtByToken.size === 0),
      events: readEntityFrameEvents(newState).map(event => event.type === 'status' ? event.message : event.type),
    },
  };
}));
