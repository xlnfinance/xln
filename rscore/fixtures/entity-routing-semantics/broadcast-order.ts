import { createEmptyBatch, type JBatch } from '../../../core/jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../core/runtime';
import { readEntityFrameEvents } from '../../../core/entity/frame-events';
import { handleJBroadcast } from '../../../core/entity/tx/handlers/j-batch/j-broadcast';
import { addr, entity, installJurisdictions, makeJurisdiction, makeState } from '../../../core/__tests__/helpers/cross-j';

/** A batch as its transfers (by amount), reveals (by secret byte) and exits that are not due yet (by peer byte). */
type Ops = { transfers?: number[]; reveals?: string[]; waitingExits?: string[] };
type Case = { name: string; draft: Ops; recovery: Ops[] };

const NOT_DUE = 4_000_000_000;

const cases: Case[] = [
  { name: 'an aborted batch goes before an ordinary draft', draft: { transfers: [1] }, recovery: [{ transfers: [2] }, { transfers: [3] }] },
  { name: 'a reveal in the draft goes before an aborted batch', draft: { transfers: [1], reveals: ['61'] }, recovery: [{ transfers: [2] }] },
  { name: 'a reveal in an aborted batch waits for its turn', draft: { reveals: ['61'] }, recovery: [{ reveals: ['62'] }] },
  { name: 'an aborted exit that is not due yet holds back nothing', draft: { transfers: [1] }, recovery: [{ waitingExits: ['33'] }, { transfers: [2], waitingExits: ['44'] }, { transfers: [3] }] },
  { name: 'a draft goes out when no aborted batch has something to send', draft: { transfers: [1], waitingExits: ['33'] }, recovery: [{ waitingExits: ['44'] }] },
  { name: 'exits that are not due yet send nothing', draft: { waitingExits: ['33'] }, recovery: [{ waitingExits: ['44'] }] },
];

const buildBatch = ({ transfers = [], reveals = [], waitingExits = [] }: Ops): JBatch => ({
  ...createEmptyBatch(),
  reserveToReserve: transfers.map(amount => ({ receivingEntity: entity('22'), tokenId: 1, amount: BigInt(amount) })),
  revealSecrets: reveals.map(byte => ({ transformer: addr('44'), secret: entity(byte) })),
  disputeFinalizations: waitingExits.map(byte => ({
    counterentity: entity(byte), initialNonce: 1, finalNonce: 2, proposerIsLeft: true, initialProofbodyHash: entity('55'),
    finalProofbody: { watchSeed: entity('66'), leftResponseSeconds: 1, rightResponseSeconds: 1, offdeltas: [], tokenIds: [], transformers: [] },
    starterArguments: '0x', otherArguments: '0x', sig: '0x66', startedByLeft: true, cooperative: false, submitNotBeforeTimestamp: NOT_DUE,
  })),
});

const readBatch = (batch: JBatch): Required<Ops> => ({
  transfers: batch.reserveToReserve.map(op => Number(op.amount)),
  reveals: batch.revealSecrets.map(op => op.secret.slice(2, 4)),
  waitingExits: batch.disputeFinalizations.map(op => String(op.counterentity).slice(2, 4)),
});

/** Which batch a broadcast takes, and what it leaves in the draft and in the queue of aborted batches. */
export const executeBroadcastOrderVectors = async () => Promise.all(cases.map(async row => {
  const jurisdiction = makeJurisdiction('broadcast-order', 31337, 'a1', 'b2');
  const env = createEmptyEnv('broadcast-order');
  installJurisdictions(env, jurisdiction);
  const state = makeState(entity('11'), addr('35'), jurisdiction, entity('22'));
  state.jBatchState = {
    batch: buildBatch(row.draft), recoveryBatches: row.recovery.map(buildBatch), jurisdiction: null,
    lastBroadcast: 0, broadcastCount: 0, failedAttempts: 0, status: 'accumulating', entityNonce: 0,
  };
  const { newState } = await handleJBroadcast(state, { type: 'j_broadcast', data: {} }, env, true);
  const after = newState.jBatchState;
  if (!after) throw new Error('BROADCAST_ORDER_BATCH_STATE_MISSING');
  return {
    ...row,
    expected: {
      sent: after.sentBatch ? readBatch(after.sentBatch.batch) : null,
      draft: readBatch(after.batch),
      recovery: (after.recoveryBatches ?? []).map(readBatch),
      sendsDraftNext: after.autoBroadcastDraft === true,
      events: readEntityFrameEvents(newState).map(event => event.type === 'status' ? event.message : event.type),
    },
  };
}));
