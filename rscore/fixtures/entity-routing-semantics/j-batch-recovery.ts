import { createEmptyBatch, encodeJBatch, type JBatch } from '../../../core/jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../core/runtime';
import { handleJAbortSentBatch } from '../../../core/entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleJClearBatch } from '../../../core/entity/tx/handlers/j-batch/j-clear-batch';
import { handleJRebroadcast } from '../../../core/entity/tx/handlers/j-batch/j-rebroadcast';
import { PersistentAccountStateMap } from '../../../core/account/state/persistent-state-map';
import { readEntityFrameEvents } from '../../../core/entity/frame-events';
import type { EntityState } from '../../../core/entity/types';
import type { EntityTx } from '../../../core/types/entity-tx';
import {
  addr,
  entity,
  getTestAccountForWrite,
  installJurisdictions,
  makeAccount,
  makeJurisdiction,
  makeState,
} from '../../../core/__tests__/helpers/cross-j';

const OWNER = entity('11');
const DEPOSITED = entity('22');
const DISPUTED = entity('33');

const workBatch = (): JBatch => ({
  ...createEmptyBatch(),
  reserveToCollateral: [{
    tokenId: 1,
    receivingEntity: OWNER,
    pairs: [{ entity: DEPOSITED, amount: 10n }, { entity: entity('44'), amount: 10n }],
  }],
  collateralToReserve: [5, 6].map(nonce => ({
    counterparty: DEPOSITED, tokenId: 1, amount: 1n, nonce, sig: '0x66',
  })),
  disputeFinalizations: [{
    counterentity: DISPUTED,
    initialNonce: 1,
    finalNonce: 2,
    proposerIsLeft: true,
    initialProofbodyHash: entity('44'),
    finalProofbody: {
      watchSeed: entity('55'),
      leftResponseSeconds: 1,
      rightResponseSeconds: 1,
      offdeltas: [],
      tokenIds: [],
      transformers: [],
    },
    starterArguments: '0x',
    otherArguments: '0x',
    sig: '0x66',
    startedByLeft: true,
    cooperative: false,
  }],
});

type Placement = 'none' | 'draft' | 'sent';
type Fees = NonNullable<NonNullable<EntityState['jBatchState']>['sentBatch']>['feeOverrides'];
type Case = { name: string; batch: JBatch; placement: Placement; tx: EntityTx; fees?: Fees | null };

const cases: Case[] = [
  // Nobody chose a price for it, so its moves are signed again by themselves.
  { name: 'abort-requeues', batch: workBatch(), placement: 'sent', tx: { type: 'j_abort_sent_batch', data: {} }, fees: null },
  { name: 'abort-requeues-approved', batch: workBatch(), placement: 'sent', tx: { type: 'j_abort_sent_batch', data: {} }, fees: { maxFeePerGasWei: '30' } },
  { name: 'abort-requeues-raised', batch: workBatch(), placement: 'sent', tx: { type: 'j_abort_sent_batch', data: {} } },
  { name: 'abort-drops', batch: workBatch(), placement: 'sent', tx: { type: 'j_abort_sent_batch', data: { reason: 'stuck', requeueToCurrent: false } } },
  { name: 'abort-nothing', batch: workBatch(), placement: 'draft', tx: { type: 'j_abort_sent_batch', data: {} } },
  { name: 'clear-draft', batch: workBatch(), placement: 'draft', tx: { type: 'j_clear_batch', data: { reason: 'fresh' } } },
  { name: 'clear-nothing', batch: workBatch(), placement: 'none', tx: { type: 'j_clear_batch', data: {} } },
  { name: 'rebroadcast', batch: workBatch(), placement: 'sent', tx: { type: 'j_rebroadcast', data: {} } },
  { name: 'rebroadcast-with-bump', batch: workBatch(), placement: 'sent', tx: { type: 'j_rebroadcast', data: { gasBumpBps: 500 } } },
  { name: 'rebroadcast-empty', batch: createEmptyBatch(), placement: 'sent', tx: { type: 'j_rebroadcast', data: {} } },
];

const prepare = ({ batch, placement, fees = { gasBumpBps: 250 } }: Case): EntityState => {
  const jurisdiction = makeJurisdiction('batch-recovery', 31337, 'a1', 'b2');
  const state = makeState(OWNER, addr('35'), jurisdiction, DEPOSITED);
  const { chainId, depositoryAddress } = jurisdiction;
  if (!chainId || !depositoryAddress) throw new Error('BATCH_RECOVERY_JURISDICTION_INCOMPLETE');
  state.accounts.set(DISPUTED, makeAccount(OWNER, DISPUTED, { chainId, depositoryAddress }));
  const deposited = getTestAccountForWrite(state, DEPOSITED);
  deposited.state.jNonce = 5;
  deposited.shadow.rebalance.submittedAtByToken = PersistentAccountStateMap.fromEntries('rebalanceShadowSubmitted', [[1, 900], [3, 901]]);
  const disputed = getTestAccountForWrite(state, DISPUTED);
  disputed.status = 'disputed';
  disputed.activeDispute = {
    startedByLeft: true,
    initialProofbodyHash: entity('44'),
    initialNonce: 1,
    initialProposerIsLeft: true,
    disputeTimeout: 100,
    jNonce: 1,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofCommitment: entity('00'),
    finalizeQueued: true,
  };
  if (placement === 'none') return state;
  state.jBatchState = {
    batch: placement === 'draft' ? batch : createEmptyBatch(),
    jurisdiction: null,
    lastBroadcast: 0,
    broadcastCount: 1,
    failedAttempts: 0,
    status: placement === 'draft' ? 'accumulating' : 'sent',
    entityNonce: 6,
  };
  if (placement === 'sent') {
    state.jBatchState.sentBatch = {
      batch,
      batchHash: entity('88'),
      encodedBatch: encodeJBatch(batch),
      entityNonce: 7,
      firstSubmittedAt: 1_000,
      lastSubmittedAt: 1_000,
      submitAttempts: 1,
      ...(fees ? { feeOverrides: fees } : {}),
    };
  }
  return state;
};

const run = async (state: EntityState, tx: EntityTx) => {
  const env = createEmptyEnv('batch-recovery');
  if (state.config.jurisdiction) installJurisdictions(env, state.config.jurisdiction);
  if (tx.type === 'j_abort_sent_batch') return handleJAbortSentBatch(state, tx, env, true);
  if (tx.type === 'j_clear_batch') return handleJClearBatch(state, tx, env, true);
  if (tx.type === 'j_rebroadcast') return handleJRebroadcast(state, tx, env, true);
  throw new Error(`BATCH_RECOVERY_CASE_INVALID:${tx.type}`);
};

/** What an operator's abort, clear or rebroadcast leaves behind: text, queues and released latches. */
export const executeJBatchRecoveryVectors = async () => Promise.all(cases.map(async row => {
  const { newState, outputs, jOutputs } = await run(prepare(row), row.tx);
  const batch = newState.jBatchState;
  const sentFees = batch?.sentBatch?.feeOverrides?.gasBumpBps ?? null;
  const submitted = newState.accounts.get(DEPOSITED)?.shadow.rebalance.submittedAtByToken;
  return {
    name: row.name,
    events: readEntityFrameEvents(newState).map(event => event.type === 'status' ? event.message : event.type),
    status: batch?.status ?? null,
    draftFinalizations: batch?.batch.disputeFinalizations.length ?? 0,
    selfBroadcasts: outputs.flatMap(output => {
      if (output.entityId !== newState.entityId || output.signerId !== newState.config.validators[0]) {
        throw new Error('BATCH_RECOVERY_UNEXPECTED_RECIPIENT');
      }
      if (!output.entityTxs?.length) throw new Error('BATCH_RECOVERY_TX_MISSING');
      return output.entityTxs.map(tx => tx.type);
    }),
    draftReserveToCollateral: batch?.batch.reserveToCollateral.length ?? 0,
    draftNonces: (batch?.batch.collateralToReserve ?? []).map(op => op.nonce),
    recoveredNonces: (batch?.recoveryBatches ?? []).flatMap(recovered => recovered.collateralToReserve.map(op => op.nonce)),
    recoveredFinalizations: (batch?.recoveryBatches ?? []).flatMap(recovered => recovered.disputeFinalizations).length,
    sentGasBumpBps: sentFees,
    intentGasBumpBps: jOutputs.flatMap(output => output.jTxs).map(jTx =>
      jTx.type === 'batch' ? jTx.data.feeOverrides?.gasBumpBps ?? null : null),
    submittedTokens: [...submitted?.keys() ?? []].sort((left, right) => left - right),
    finalizeQueued: newState.accounts.get(DISPUTED)?.activeDispute?.finalizeQueued ?? null,
  };
}));
