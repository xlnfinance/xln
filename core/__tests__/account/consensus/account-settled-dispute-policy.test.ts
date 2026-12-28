import { expect, test } from 'bun:test';

import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { shouldSuppressReturnedAccountTx } from '../../../entity/consensus/frame/tx-effects';
import { handleSettleExecute } from '../../../entity/tx/handlers/payments/settle';
import { applyAccountSettledJEvent } from '../../../entity/tx/j-events-account-settled';
import type { FinalizedJEventContext } from '../../../entity/tx/j-events';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { applyJEventRange } from '../../helpers/j-history';
import {
  entity,
  addReplica,
  addr,
  installJurisdictions,
  makeJurisdiction,
  makeState,
  registerTestSigner,
  secret,
  openWritableEntityAccounts,
} from '../../helpers/cross-j';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { initJBatch } from '../../../jurisdiction/machine/batch';

test('persisted dispute preparation suppresses unbounded settlement claims without losing reserve finality', () => {
  const env = createEmptyEnv('account-settled-dispute-policy');
  env.quietRuntimeLogs = true;
  const jurisdiction = makeJurisdiction('claim-policy-j', 31_337, 'd1', 'e1');
  installJurisdictions(env, jurisdiction);
  const signerId = registerTestSigner(env, 'account-settled-dispute-policy');
  const entityId = entity('11');
  const counterpartyId = entity('22');
  const state = makeState(entityId, signerId, jurisdiction, counterpartyId);
  openWritableEntityAccounts(state);
  const account = getEntityAccountForWrite(state.accounts, counterpartyId)!;
  account.status = 'dispute_preparing';
  account.disputePrepare = {
    startedAt: 1,
    readyAfter: 1,
    reason: 'persisted-preparation',
  };
  const accountTxs: FinalizedJEventContext['accountTxs'] = [];
  const dirtyAccounts = new Set<string>();
  const candidateEffects = [];

  for (let blockNumber = 1; blockNumber <= 1_001; blockNumber += 1) {
    const event: JurisdictionEvent = {
      blockNumber,
      blockHash: secret('31'),
      transactionHash: secret('32'),
      logIndex: 0,
      type: 'AccountSettled',
      data: {
        leftEntity: account.state.leftEntity,
        rightEntity: account.state.rightEntity,
        tokenId: 1,
        leftReserve: String(blockNumber),
        rightReserve: '0',
        collateral: String(blockNumber),
        ondelta: '0',
        nonce: blockNumber,
      },
    };
    applyAccountSettledJEvent({
      newState: state,
      env,
      accountConsensusContext: createAccountConsensusContext(env),
      blockNumber,
      transactionHash: event.transactionHash!,
      accountTxs,
      outputs: [],
      dirtyAccounts,
      candidateEffects,
      ownSentBatchWillAck: false,
    }, event);
  }

  expect(state.reserves.get(1)).toBe(1_001n);
  expect(accountTxs).toEqual([]);
  expect(account.mempool).toEqual([]);
  expect(dirtyAccounts).toEqual(new Set());
});

test('one certified AccountSettled then DisputeStarted range cannot requeue a terminal claim', async () => {
  const env = createEmptyEnv('account-settled-dispute-same-range');
  env.quietRuntimeLogs = true;
  const jurisdiction = makeJurisdiction('claim-same-range-j', 31_337, 'd2', 'e2');
  installJurisdictions(env, jurisdiction);
  const signerId = registerTestSigner(env, 'account-settled-dispute-same-range');
  const entityId = entity('13');
  const counterpartyId = entity('23');
  const state = makeState(entityId, signerId, jurisdiction, counterpartyId);
  const account = state.accounts.get(counterpartyId)!;
  const proof = buildAccountProofBody(account, addr('99'));
  const blockNumber = 1;
  const blockHash = secret('71');
  const events: JurisdictionEvent[] = [
    {
      blockNumber,
      blockHash,
      transactionHash: secret('72'),
      logIndex: 0,
      type: 'AccountSettled',
      data: {
        leftEntity: account.state.leftEntity,
        rightEntity: account.state.rightEntity,
        tokenId: 1,
        leftReserve: '9',
        rightReserve: '0',
        collateral: '9',
        ondelta: '0',
        nonce: 1,
      },
    },
    {
      blockNumber,
      blockHash,
      transactionHash: secret('73'),
      logIndex: 1,
      type: 'DisputeStarted',
      data: {
        sender: entityId,
        counterentity: counterpartyId,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash: proof.proofBodyHash,
        initialProofbody: proof.proofBodyStruct,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: `0x${'00'.repeat(32)}`,
        disputeStartTimestamp: 100,
        disputeTimeout: 120,
        leftResponseSeconds: 10,
        rightResponseSeconds: 10,
        watchSeed: account.state.watchSeed,
      },
    },
  ];
  addReplica(env, state, signerId);
  const result = await applyJEventRange(state, {
    from: signerId,
    jurisdictionRef: '',
    event: events[0]!,
    events,
    observedAt: blockNumber,
    blockNumber,
    blockHash,
  }, env);

  const finalized = result.newState.accounts.get(counterpartyId)!;
  expect(finalized.status).toBe('disputed');
  expect(result.accountTxs).toHaveLength(1);
  expect(result.accountTxs.filter(() => !shouldSuppressReturnedAccountTx(finalized))).toEqual([]);
  expect(result.newState.reserves.get(1)).toBe(9n);
});

test('AccountSettled supersedes invalidated sentBatch settlement ops unless own batch will ack', () => {
  const setup = () => {
    const env = createEmptyEnv('account-settled-supersede');
    env.quietRuntimeLogs = true;
    const jurisdiction = makeJurisdiction('settled-supersede-j', 31_337, 'd3', 'e3');
    installJurisdictions(env, jurisdiction);
    const signerId = registerTestSigner(env, 'account-settled-supersede');
    const entityId = entity('14');
    const counterpartyId = entity('24');
    const state = makeState(entityId, signerId, jurisdiction, counterpartyId);
    openWritableEntityAccounts(state);
    const account = getEntityAccountForWrite(state.accounts, counterpartyId)!;
    const jBatchState = initJBatch();
    jBatchState.sentBatch = {
      batch: {
        ...jBatchState.batch,
        collateralToReserve: [{
          counterparty: counterpartyId,
          tokenId: 1,
          amount: 10n,
          nonce: 5,
          sig: '0x',
        }],
        reserveToReserve: [{
          receivingEntity: entity('25'),
          tokenId: 1,
          amount: 1n,
        }],
      },
      batchHash: secret('aa'),
      encodedBatch: '0x',
      entityNonce: 2,
      firstSubmittedAt: 1,
      lastSubmittedAt: 1,
      submitAttempts: 1,
    };
    state.jBatchState = jBatchState;
    const event: JurisdictionEvent = {
      blockNumber: 1,
      blockHash: secret('81'),
      transactionHash: secret('82'),
      logIndex: 0,
      type: 'AccountSettled',
      data: {
        leftEntity: account.state.leftEntity,
        rightEntity: account.state.rightEntity,
        tokenId: 1,
        leftReserve: '10',
        rightReserve: '0',
        collateral: '10',
        ondelta: '0',
        nonce: 5,
      },
    };
    const outputs: FinalizedJEventContext['outputs'] = [];
    return { env, state, event, outputs };
  };

  const competing = setup();
  applyAccountSettledJEvent({
    newState: competing.state,
    env: competing.env,
    accountConsensusContext: createAccountConsensusContext(competing.env),
    blockNumber: 1,
    transactionHash: competing.event.transactionHash!,
    accountTxs: [],
    outputs: competing.outputs,
    dirtyAccounts: new Set(),
      candidateEffects: [],
      ownSentBatchWillAck: false,
    }, competing.event);
  expect(competing.state.jBatchState?.sentBatch).toBeUndefined();
  expect(competing.state.jBatchState?.recoveryBatches?.[0]?.reserveToReserve).toHaveLength(1);
  expect(competing.state.jBatchState?.recoveryBatches?.[0]?.collateralToReserve ?? []).toEqual([]);
  expect(competing.outputs.some(out => out.entityTxs.some(tx => tx.type === 'j_broadcast'))).toBe(true);

  const acked = setup();
  applyAccountSettledJEvent({
    newState: acked.state,
    env: acked.env,
    accountConsensusContext: createAccountConsensusContext(acked.env),
    blockNumber: 1,
    transactionHash: acked.event.transactionHash!,
    accountTxs: [],
    outputs: acked.outputs,
    dirtyAccounts: new Set(),
      candidateEffects: [],
      ownSentBatchWillAck: true,
    }, acked.event);
  expect(acked.state.jBatchState?.sentBatch).toBeDefined();
  expect(acked.outputs).toEqual([]);
});

test('settle_execute skips cleanly on a dispute_preparing Account without mutating state', async () => {
  const env = createEmptyEnv('settle-skip-dispute-preparing');
  env.quietRuntimeLogs = true;
  const jurisdiction = makeJurisdiction('settle-skip-j', 31_337, 'd9', 'e9');
  installJurisdictions(env, jurisdiction);
  const signerId = registerTestSigner(env, 'settle-skip-dispute-preparing');
  const entityId = entity('41');
  const counterpartyId = entity('42');
  const state = makeState(entityId, signerId, jurisdiction, counterpartyId);
  openWritableEntityAccounts(state);
  const account = getEntityAccountForWrite(state.accounts, counterpartyId)!;
  account.status = 'dispute_preparing';
  const res = await handleSettleExecute(state, {
    type: 'settle_execute',
    data: { counterpartyEntityId: counterpartyId },
  }, env);
  expect(res.settlementQueued).toBe(false);
  expect(res.accountTxs).toEqual([]);
  expect(res.newState.jBatchState).toBeUndefined();
});
