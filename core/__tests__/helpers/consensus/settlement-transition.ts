import { accountTransitionView, beginAccountTransition, commitAccountTransition, discardAccountTransition } from '../../../account/state/candidate-overlay';
import { applyAccountTx } from '../../../account/tx/apply';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { attachHankoWitnessesToState } from '../../../entity/consensus/input/hanko-witness';
import { EntityAccountCandidateMap, PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { buildSettlementHankoDraft, processCommittedSettlementTransitionFollowup } from '../../../entity/tx/handlers/payments/settle';
import { signEntityHashes } from '../../../hanko/signing';
import { addReplica, addr, openWritableEntityAccounts } from '../cross-j';
import { expect } from 'bun:test';
import type { HankoWitnessEntry } from '../../../entity/consensus/input/hanko-witness';
import type { EntityState, HashToSign } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountReplica, AccountTx } from '../../../types/account';

export const TEST_CLAUSE_EVALUATOR = addr('d1');
export const TEST_ACCOUNT_CONTRACT = addr('c1');

export const transition = (data: Record<string, unknown>): AccountTx => ({
  type: 'settle_transition',
  data,
} as unknown as AccountTx);

export const writableAccount = (state: EntityState, counterpartyId: string): AccountReplica => {
  const replica = openWritableEntityAccounts(state).getForWrite(counterpartyId);
  if (!replica) throw new Error(`TEST_ACCOUNT_MISSING:${counterpartyId}`);
  return replica;
};

export const applyEntityAccountTx = async (
  state: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  byLeft: boolean,
  timestamp: number,
  consensusContext?: ReturnType<typeof createAccountConsensusContext>,
  isValidation = false,
  counterpartyCertifiedBoardHash?: string,
) => {
  const base = state.accounts.get(counterpartyId);
  if (!base) throw new Error(`TEST_ACCOUNT_MISSING:${counterpartyId}`);
  const owner = beginAccountTransition(base);
  const result = await applyAccountTx(
    accountTransitionView(owner),
    accountTx,
    byLeft,
    timestamp,
    0,
    isValidation,
    consensusContext,
    counterpartyCertifiedBoardHash,
  );
  if (!result.ok) {
    discardAccountTransition(owner);
    return result;
  }
  const committed = commitAccountTransition(owner);
  if (state.accounts instanceof PersistentEntityAccountMap) {
    state.accounts = state.accounts.updated(counterpartyId, committed.account);
  } else if (state.accounts instanceof EntityAccountCandidateMap) {
    state.accounts.set(counterpartyId, committed.account);
  } else {
    throw new Error('TEST_ENTITY_ACCOUNT_MAP_INVALID');
  }
  return result;
};

export const installProofStack = (env: RuntimeReplica, state: EntityState): void => {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error('TEST_PROOF_JURISDICTION_MISSING');
  if (![...env.state.eReplicas.values()].some((replica) => replica.entityId === state.entityId)) {
    const signerId = state.config.validators[0];
    if (!signerId) throw new Error('TEST_PROOF_SIGNER_MISSING');
    addReplica(env, state, signerId);
  }
  env.state.jReplicas.set(jurisdiction.name, {
    name: jurisdiction.name,
    chainId: jurisdiction.chainId,
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: TEST_ACCOUNT_CONTRACT,
      clauseEvaluator: TEST_CLAUSE_EVALUATOR,
    },
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  });
};

export const attachSettlementHankoWitness = async (
  env: RuntimeReplica,
  state: EntityState,
  counterpartyId: string,
  tx: Extract<AccountTx, { type: 'settle_transition' }>,
  hashesToSign: readonly HashToSign[],
  entityHeight: number,
): Promise<Extract<AccountTx, { type: 'settle_transition' }>> => {
  const signerId = state.config.validators[0];
  if (!signerId) throw new Error('TEST_SETTLEMENT_SIGNER_MISSING');
  const hankos = await signEntityHashes(
    env,
    state.entityId,
    signerId,
    hashesToSign.map(({ hash }) => hash),
  );
  const witness = new Map<string, HankoWitnessEntry>();
  hashesToSign.forEach((entry, index) => {
    const hanko = hankos[index];
    if (!hanko || (entry.type !== 'settlement' && entry.type !== 'dispute')) {
      throw new Error(`TEST_SETTLEMENT_WITNESS_INVALID:${entry.type}`);
    }
    witness.set(entry.hash, {
      hanko,
      type: entry.type,
      entityHeight,
      createdAt: state.timestamp,
    });
  });
  const account = writableAccount(state, counterpartyId);
  account.mempool.push(tx);
  const releases = tx.data.kind === 'hanko' && tx.data.settlementHash !== undefined;
  expect(attachHankoWitnessesToState(state, witness, entityHeight, [counterpartyId])).toBe(releases ? 2 : 1);
  return account.mempool.at(-1) as Extract<AccountTx, { type: 'settle_transition' }>;
};

/** Draft, sign and commit one side's next settlement step in both replicas. */
export const commitHankoStep = async (
  env: RuntimeReplica, source: EntityState, peer: EntityState, timestamp: number,
  contextOf = (_state: EntityState) => createAccountConsensusContext(env),
) => {
  const sourceIsLeft = source.entityId < peer.entityId;
  const { tx, hashesToSign } = buildSettlementHankoDraft(
    source.accounts.get(peer.entityId)!, source, peer.entityId, env,
  );
  const signed = await attachSettlementHankoWitness(env, source, peer.entityId, tx, hashesToSign, timestamp);
  writableAccount(source, peer.entityId).mempool.pop();
  if (signed.data.kind !== 'hanko') throw new Error('TEST_SETTLEMENT_HANKO_STEP_INVALID');
  for (const [state, counterparty] of [[source, peer.entityId], [peer, source.entityId]] as const) {
    const context = contextOf(state);
    expect((await applyEntityAccountTx(state, counterparty, signed, sourceIsLeft, timestamp, context)).ok).toBe(true);
    const account = writableAccount(state, counterparty);
    const frame = { ...account.currentFrame, height: 1, timestamp, accountTxs: [signed] };
    await processCommittedSettlementTransitionFollowup(account, signed, frame, sourceIsLeft, counterparty, state, env);
  }
  return { data: signed.data, signs: hashesToSign.map(({ type }) => type) };
};
