import { expect } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { applyFinalizedAccountJEventsOnView } from '../../../../account/tx/handlers/j-events/finality';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { compileOps } from '../../../../protocol/settlement/operations';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../../jurisdiction/machine/board-registry';
import type { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import type { AccountReplica, AccountTx, Delta, SettlementOp } from '../../../../types/account';
import type { RebalanceRequestFeeState } from '../../../../types/finance/rebalance';
import type { EntityState, JurisdictionConfig } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import { requirePersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { commitEntityAccountCandidate } from '../../../../entity/state/candidate-map';
import {
  accountTransitionView,
  beginAccountTransition,
  discardAccountTransition,
  publishAccountTransition,
} from '../../../../account/state/candidate-overlay';
import { addr, entity, makeAccount } from '../../../helpers/cross-j';
import {
  transition,
  writableAccount,
  applyEntityAccountTx,
  TEST_CLAUSE_EVALUATOR,
} from '../../../helpers/consensus/settlement-transition';

export const LEFT = entity('11');
export const RIGHT = entity('22');
export const externalWallet = `0x${'00'.repeat(12)}${'44'.repeat(20)}`;

/** Atomic J finality on a committed replica, the way an Account transition applies it. */
export const applyFinalizedAccountJEvents = (
  account: AccountReplica,
  counterpartyId: string,
  events: readonly JurisdictionEvent[],
  clauseEvaluatorAddress: string,
): void => {
  const overlay = beginAccountTransition(account);
  try {
    applyFinalizedAccountJEventsOnView(
      accountTransitionView(overlay),
      counterpartyId,
      events,
      clauseEvaluatorAddress,
    );
    publishAccountTransition(account, overlay, 'jFinality');
  } catch (error) {
    if (overlay.lifecycle.status === 'active') discardAccountTransition(overlay);
    throw error;
  }
};

export const putDelta = (account: AccountReplica, delta: Delta): void => {
  account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas')
    .updated(delta.tokenId, delta);
};

export const putRequestedRebalance = (
  account: AccountReplica,
  tokenId: number,
  amount: bigint,
): void => {
  account.state.requestedRebalance = requirePersistentAccountStateMap(
    account.state.requestedRebalance,
    'requestedRebalance',
  ).updated(tokenId, amount);
};

export const putRequestedRebalanceFeeState = (
  account: AccountReplica,
  tokenId: number,
  feeState: RebalanceRequestFeeState,
): void => {
  account.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
    account.state.requestedRebalanceFeeState,
    'requestedRebalanceFeeState',
  ).updated(tokenId, feeState);
};

export const sealWritableAccounts = (state: EntityState): void => {
  state.accounts = commitEntityAccountCandidate(state.accounts);
};

export const upsert = async (
  account: ReturnType<typeof makeAccount>,
  data: {
    revision: number;
    previousWorkspaceHash?: string;
    ops: SettlementOp[];
    executorIsLeft: boolean;
    memo?: string;
  },
) => applyAccountTxToMutableReplica(account, transition({ kind: 'upsert', ...data }), true, 1_000);

export const upsertOnState = async (
  state: EntityState,
  counterpartyId: string,
  data: {
    revision: number;
    previousWorkspaceHash?: string;
    ops: SettlementOp[];
    executorIsLeft: boolean;
    memo?: string;
  },
  byLeft = true,
) => applyEntityAccountTx(state, counterpartyId, transition({ kind: 'upsert', ...data }), byLeft, 1_000);

export const applyOnEntity = async (
  state: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  byLeft: boolean,
  timestamp = 1_000,
  consensusContext?: ReturnType<typeof createAccountConsensusContext>,
) => {
  const result = await applyEntityAccountTx(
    state,
    counterpartyId,
    accountTx,
    byLeft,
    timestamp,
    consensusContext,
  );
  return { result, account: writableAccount(state, counterpartyId) };
};

export const signedWorkspaceAccount = async (nonceAtSign: number) => {
  const account = makeAccount(LEFT, RIGHT);
  expect((await upsert(account, {
    revision: 1,
    ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
    executorIsLeft: false,
  })).ok).toBe(true);
  const workspace = account.state.settlementWorkspace!;
  const compiled = compileOps(workspace.ops, true);
  workspace.compiledDiffs = compiled.diffs;
  workspace.compiledForgiveDebts = compiled.forgiveDebts;
  workspace.leftHanko = '0x1234';
  workspace.rightHanko = '0x5678';
  account.state.settlementWorkspace!.nonceAtSign = nonceAtSign;
  account.state.settlementWorkspace!.settlementHash = `0x${'81'.repeat(32)}`;
  const proofBodyHash = buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash;
  account.state.settlementWorkspace!.postSettlementDisputeProof = {
    leftHanko: '0x9abc',
    rightHanko: '0xdef0',
    disputeHash: `0x${'82'.repeat(32)}`,
    proofBodyHash,
    nonce: nonceAtSign + 1,
    proposerIsLeft: true,
  };
  return account;
};

export const accountSettledEvent = (nonce: number) => ({
  type: 'AccountSettled' as const,
  data: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    tokenId: 1,
    leftReserve: '0',
    rightReserve: '0',
    collateral: '0',
    ondelta: '0',
    nonce,
  },
});

export const installRegisteredBoard = (
  env: RuntimeReplica,
  observerState: EntityState,
  jurisdiction: JurisdictionConfig,
  boardHash: string,
  registeredEntityId = observerState.entityId,
): void => {
  const events: JurisdictionEvent[] = [{
    type: 'FoundationBootstrapped',
    data: {
      recipient: addr('f1'),
      boardHash: `0x${'f2'.repeat(32)}`,
      controlTokenId: '2',
      dividendTokenId: '3',
    },
    blockNumber: 1,
    blockHash: `0x${'01'.repeat(32)}`,
    transactionHash: `0x${'11'.repeat(32)}`,
    logIndex: 0,
  }, {
    type: 'EntityRegistered',
    data: {
      entityId: registeredEntityId,
      entityNumber: BigInt(registeredEntityId).toString(),
      boardHash,
    },
    blockNumber: 2,
    blockHash: `0x${'02'.repeat(32)}`,
    transactionHash: `0x${'12'.repeat(32)}`,
    logIndex: 0,
  }];
  for (const event of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      observerState.certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      event,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    observerState.certifiedBoardState = applied.state;
  }
};
