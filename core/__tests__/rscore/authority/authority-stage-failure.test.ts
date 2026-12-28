import { expect, test } from 'bun:test';
import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { entityTokenUsdAnchors } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { resolveInboundAccount } from '../../../entity/tx/handlers/account/inbound-account';
import {
  runAccountAuthorityEntityStage,
  type AccountAuthorityEntityBatchInbound,
} from '../../../entity/consensus/account/execution-stage';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createEmptyEnv } from '../../../runtime';
import { createJReplica } from '../../../scenarios/harness/boot';
import {
  AccountTxAdmissionError,
  MAX_POLICY_VERSION,
} from '../../../account/tx/admission-policy';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';
import type { AccountTx } from '../../../types/account';

/**
 * The trigger is an inadmissible `rebalance_policy` version. It used to be
 * `lending_fund`, which is now inside the production profile and admits — the
 * subject here is the worker stage reporting an apply failure cleanly on its
 * own, and together with a failed discard when cleanup collides.
 */
const INADMISSIBLE_TX: AccountTx = {
  type: 'rebalance_policy',
  data: {
    tokenId: 1,
    policyVersion: MAX_POLICY_VERSION + 1,
    baseFee: 1n,
    liquidityFeeBps: 375n,
    gasFee: 1n,
  },
};

const setupStageFixture = () => {
  const env = createEmptyEnv('account-authority-stage-boundary');
  const owner = entity('11');
  const hub = entity('22');
  const signerId = addr('33');
  const jurisdiction = makeJurisdiction('lending-ui-boundary', 31337, '44', '55');
  const j = createJReplica(env, jurisdiction.name, jurisdiction.depositoryAddress);
  j.chainId = jurisdiction.chainId;
  j.contracts = { ...j.contracts, depository: jurisdiction.depositoryAddress,
    entityRegistry: jurisdiction.entityRegistryAddress, account: addr('66'), clauseEvaluator: addr('77') };
  const state = makeState(owner, signerId, jurisdiction, hub);
  const account = getEntityAccountForWrite(state.accounts, hub);
  if (!account) throw new Error('ACCOUNT_AUTHORITY_STAGE_ACCOUNT_MISSING');
  const rootBefore = state.accounts.rootHash();
  const entityContext: AccountAuthorityEntityBatchInbound['entityContext'] = {
    version: 1, entityId: owner, proposerSignerId: signerId,
    proposerReplicaId: `${owner}:${signerId}`, parentFrameHash: state.prevFrameHash,
    height: 1, gossipProfiles: [], peerAssertions: [], htlc: { version: 1, entries: [], originated: [] },
  };
  return { env, owner, hub, signerId, state, account, rootBefore, entityContext };
};

test('an inadmissible tx rejects cleanly before enqueue when discard succeeds', async () => {
  const { env, owner, hub, signerId, state, account, rootBefore, entityContext } = setupStageFixture();
  const context = createAccountConsensusContext(env);
  const authority = new TsAccountWorkerAuthority(env, 1);
  let caught: unknown;
  try {
    await runAccountAuthorityEntityStage(env, {
      ownerEntityId: owner, ownerSignerId: signerId, provider: authority.provider,
      occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
    }, async () => {
      const stage = env.accountAuthorityEntityStage;
      if (!stage) throw new Error('ACCOUNT_AUTHORITY_STAGE_MISSING');
      await stage.beginEntityAccountFrame({ ownerEntityId: owner,
        expectedAccountsRoot: rootBefore, entityState: state, entityContext,
        entityTxs: [], accounts: state.accounts,
        accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
        createInboundAccount: input => {
          const resolution = resolveInboundAccount(state, input, Boolean(accountInputAck(input)), Boolean(accountInputProposal(input)), entityTokenUsdAnchors(state.config.jurisdiction));
          return { account: resolution.account,
            clauseEvaluator: requireAccountClauseEvaluatorAddress(context, resolution.account.state) };
        },
        entityTimestamp: state.timestamp, finalizedJHeight: 0,
      });
      await stage.executeEntityBooks({ entityState: state, slots: [] });
      await stage.executeAccountInput({ account,
        input: { kind: 'enqueue', txs: [structuredClone(INADMISSIBLE_TX)] },
        entityTimestamp: state.timestamp, finalizedJHeight: 0 });
      await stage.prepareEntityAccountOutbound({ entityState: state, entityHeight: 1,
        accounts: state.accounts, accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
        proposalAccountIds: [hub], timestamp: state.timestamp, jHeight: 0 });
    });
  } catch (error) { caught = error; }
  finally { await authority.close(); }
  expect(caught).toBeInstanceOf(AccountTxAdmissionError);
  expect((caught as Error).message).toContain('ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE:rebalance_policy');
  expect(account.mempool).toHaveLength(0);
  expect(account.pendingFrame).toBeUndefined();
  expect(state.accounts.rootHash()).toBe(rootBefore);
  expect(env.accountAuthorityEntityStage).toBeUndefined();
});

test('an inadmissible tx keeps both the worker apply and discard errors in the logged message', async () => {
  const { env, owner, hub, signerId, state, account, rootBefore, entityContext } = setupStageFixture();
  const context = createAccountConsensusContext(env);
  const authority = new TsAccountWorkerAuthority(env, 1);
  let caught: unknown;
  try {
    await runAccountAuthorityEntityStage(env, {
      ownerEntityId: owner, ownerSignerId: signerId, provider: authority.provider,
      occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
    }, async () => {
      const stage = env.accountAuthorityEntityStage;
      if (!stage) throw new Error('ACCOUNT_AUTHORITY_STAGE_MISSING');
      await stage.beginEntityAccountFrame({ ownerEntityId: owner,
        expectedAccountsRoot: rootBefore, entityState: state, entityContext,
        entityTxs: [], accounts: state.accounts,
        accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
        createInboundAccount: input => {
          const resolution = resolveInboundAccount(state, input, Boolean(accountInputAck(input)), Boolean(accountInputProposal(input)), entityTokenUsdAnchors(state.config.jurisdiction));
          return { account: resolution.account,
            clauseEvaluator: requireAccountClauseEvaluatorAddress(context, resolution.account.state) };
        },
        entityTimestamp: state.timestamp, finalizedJHeight: 0,
      });
      await stage.executeEntityBooks({ entityState: state, slots: [] });
      try {
        await stage.executeAccountInput({ account,
          input: { kind: 'enqueue', txs: [structuredClone(INADMISSIBLE_TX)] },
          entityTimestamp: state.timestamp, finalizedJHeight: 0 });
      } catch (error) {
        // Collide provider cleanup with a newer open attempt so stage discard fails too.
        await authority.provider.discardEntityFrameAttempt({
          ownerEntityId: owner,
          ownerSignerId: signerId,
          occurrence: { kind: 'runtime-input', inputIndex: 0 },
        });
        await authority.provider.executeAccountInboundBatch({
          ownerEntityId: owner,
          ownerSignerId: signerId,
          occurrence: { kind: 'runtime-input', inputIndex: 1 },
          deferProposal: false,
          unsupportedEntityTxTypes: [],
          expectedAccountsRoot: rootBefore,
          entityState: state,
          entityContext,
          requests: [],
        });
        throw error;
      }
      await stage.prepareEntityAccountOutbound({ entityState: state, entityHeight: 1,
        accounts: state.accounts, accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
        proposalAccountIds: [hub], timestamp: state.timestamp, jHeight: 0 });
    });
  } catch (error) { caught = error; }
  finally { await authority.close(); }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error('ACCOUNT_AUTHORITY_STAGE_AGGREGATE_REQUIRED');
  expect(caught.errors).toHaveLength(2);
  expect(caught.message).toContain('ACCOUNT_AUTHORITY_ENTITY_STAGE_APPLY_DISCARD_FAILED');
  expect(caught.message).toContain('ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE:rebalance_policy');
  expect(caught.message).toContain('TS_ACCOUNT_WORKER_DISCARD_FRAME_MISMATCH');
  expect(caught.message).toContain('"apply"');
  expect(caught.message).toContain('"discard"');
  expect(account.mempool).toHaveLength(0);
  expect(account.pendingFrame).toBeUndefined();
  expect(state.accounts.rootHash()).toBe(rootBefore);
  expect(env.accountAuthorityEntityStage).toBeUndefined();
});
