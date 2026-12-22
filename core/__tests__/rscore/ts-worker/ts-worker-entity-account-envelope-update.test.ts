import { describe, expect, test } from 'bun:test';

import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import type { AccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import { applyEntityAccountEnvelopeUpdate } from '../../../entity/account-envelope-update';
import type { AccountAuthorityEntityStageCapability } from '../../../entity/runtime-context';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { handleSetRebalancePolicyEntityTx } from '../../../entity/tx/handlers/account/lifecycle/admin';
import {
  applyBoardRotationHankoRefreshMigrations,
  markBoardRotationHankoRefreshesPending,
} from '../../../entity/tx/state-effects/board-rotation-hanko-refresh';
import type { EntityState } from '../../../entity/types';
import { createEmptyEnv } from '../../../runtime';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createJReplica } from '../../../scenarios/harness/boot';
import {
  entity,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
} from '../../helpers/cross-j';
import { hankoEnvelope } from '../../helpers/consensus/hanko-envelope';

const OWNER = entity('11');
const COUNTERPARTY = entity('22');
const SIGNER = `0x${'44'.repeat(20)}`;
const JURISDICTION = makeJurisdiction('worker-envelope-update', 31_337, '55', '66');

const buildEntityState = (): EntityState => {
  const state = makeState(OWNER, SIGNER, JURISDICTION);
  const account = makeAccount(OWNER, COUNTERPARTY, JURISDICTION);
  account.currentHeight = 1;
  account.currentFrame = {
    ...account.currentFrame,
    height: 1,
    timestamp: 1,
    prevFrameHash: 'genesis',
  };
  account.currentFrame.stateHash = computeFrameHash(account.currentFrame);
  const workspace = {
    ops: [], compiledDiffs: [], compiledForgiveDebts: [], settlementHash: entity('85'), nonceAtSign: 9,
    lastModifiedByLeft: true, status: 'ready_to_submit' as const, revision: 1, createdAt: 1, lastUpdatedAt: 1,
    executorIsLeft: true, rightHanko: hankoEnvelope('84'),
    postSettlementDisputeProof: {
      nonce: 10, proposerIsLeft: true, proofBodyHash: entity('81'), disputeHash: entity('82'),
      leftHanko: hankoEnvelope('83'), rightHanko: hankoEnvelope('86'),
    },
  };
  account.state.settlementWorkspace = { ...workspace, workspaceHash: createSettlementWorkspaceHash(account.state, workspace) };
  openWritableEntityAccounts(state).set(COUNTERPARTY, account);
  return state;
};

type EntityWrite = (
  state: EntityState,
  env: ReturnType<typeof createEmptyEnv>,
) => void;

const rootAfter = async (workers: number, write: EntityWrite): Promise<string> => {
  const state = buildEntityState();
  const env = createEmptyEnv(`ts-worker-envelope-update-${workers}`);
  const jReplica = createJReplica(env, JURISDICTION.name, JURISDICTION.depositoryAddress);
  jReplica.chainId = JURISDICTION.chainId;
  if (workers === 0) {
    write(state, env);
    return state.accounts.rootHash();
  }

  const authority = new TsAccountWorkerAuthority(env, workers);
  const envelopeUpdates: Array<Readonly<{
    accountId: string;
    update: AccountEnvelopeUpdate;
  }>> = [];
  try {
    const common = {
      ownerEntityId: OWNER,
      ownerSignerId: SIGNER,
      unsupportedEntityTxTypes: ['entityCommand'] as const,
      occurrence: { kind: 'runtime-input' as const, inputIndex: 0 },
      deferProposal: false,
    };
    await authority.provider.executeAccountInboundBatch({
      ...common,
      expectedAccountsRoot: state.accounts.rootHash(),
      entityState: state,
      entityContext: undefined,
      requests: [],
    });
    env.accountAuthorityEntityStage = {
      recordAccountEnvelopeUpdate: (accountId, update) => {
        envelopeUpdates.push({ accountId, update });
      },
    } as AccountAuthorityEntityStageCapability;
    write(state, env);
    delete env.accountAuthorityEntityStage;
    await authority.provider.executeAccountOutboundBatch({
      ...common,
      entityState: state,
      entityHeight: state.height + 1,
      accountForWrite: accountId => getEntityAccountForWrite(state.accounts, accountId),
      admissions: [],
      proposals: [],
      envelopeUpdates,
      materializeAccountIds: [],
    });
    return state.accounts.rootHash();
  } finally {
    delete env.accountAuthorityEntityStage;
    await authority.close();
  }
};

const setRebalancePolicy: EntityWrite = (state, env) => {
  handleSetRebalancePolicyEntityTx(env, state, {
    type: 'setRebalancePolicy',
    data: {
      counterpartyEntityId: COUNTERPARTY,
      tokenId: 1,
      r2cRequestSoftLimit: 10n,
      hardLimit: 100n,
      maxAcceptableFee: 5n,
    },
  }, true);
};

const prepareAccountDispute: EntityWrite = (state, env) => {
  const account = getEntityAccountForWrite(state.accounts, COUNTERPARTY);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  applyEntityAccountEnvelopeUpdate(env, COUNTERPARTY, account, {
    type: 'replaceDisputeLifecycle',
    status: 'dispute_preparing',
    disputePrepare: {
      startedAt: Number(state.timestamp ?? 0),
      readyAfter: Number(state.timestamp ?? 0),
      reason: 'worker-envelope-update',
    },
  });
};

/**
 * The R2C "already submitted" marker is Entity-owned coordination that is still
 * hashed into the Entity Account leaf, so it moves as one narrow typed
 * transition. Stamping and releasing are the same transition with and without a
 * timestamp — there is no generic envelope field writer.
 */
const stampRebalanceSubmittedAt: EntityWrite = (state, env) => {
  const account = getEntityAccountForWrite(state.accounts, COUNTERPARTY);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  applyEntityAccountEnvelopeUpdate(env, COUNTERPARTY, account, {
    type: 'setRebalanceSubmittedAt',
    tokenId: 1,
    submittedAt: 1_700_000_000_000,
  });
};

const releaseRebalanceSubmittedAt: EntityWrite = (state, env) => {
  stampRebalanceSubmittedAt(state, env);
  const account = getEntityAccountForWrite(state.accounts, COUNTERPARTY);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  applyEntityAccountEnvelopeUpdate(env, COUNTERPARTY, account, {
    type: 'setRebalanceSubmittedAt',
    tokenId: 1,
  });
};

const adoptPostSettlementProof: EntityWrite = (state, env) => {
  const account = getEntityAccountForWrite(state.accounts, COUNTERPARTY);
  if (!account) throw new Error('TEST_ACCOUNT_MISSING');
  applyEntityAccountEnvelopeUpdate(env, COUNTERPARTY, account, { type: 'adoptPostSettlementProof' });
  if (account.counterpartyDisputeProofNonce !== 10) throw new Error('TEST_PROOF_NOT_ADOPTED');
};

const markBoardHankoRefreshPending: EntityWrite = (state, env) => {
  markBoardRotationHankoRefreshesPending(env, state, { entityId: OWNER.toLowerCase(), boardEpoch: 2 });
};

const clearBoardHankoRefresh: EntityWrite = (state, env) => {
  markBoardHankoRefreshPending(state, env);
  applyBoardRotationHankoRefreshMigrations(env, state, [{
    counterpartyId: COUNTERPARTY,
    marker: null,
  }]);
};

describe('Entity-owned Account envelope updates', () => {
  for (const [name, write] of [
    ['setRebalancePolicy', setRebalancePolicy],
    ['dispute preparation', prepareAccountDispute],
    ['proof that follows a signed settlement', adoptPostSettlementProof],
    ['rebalance submitted marker', stampRebalanceSubmittedAt],
    ['rebalance submitted release', releaseRebalanceSubmittedAt],
    ['board Hanko refresh marker', markBoardHankoRefreshPending],
    ['board Hanko refresh release', clearBoardHankoRefresh],
  ] as const) {
    test(`${name} has identical W0/W1/W4 roots`, async () => {
      const inline = await rootAfter(0, write);
      expect(await rootAfter(1, write)).toBe(inline);
      expect(await rootAfter(4, write)).toBe(inline);
    });
  }
});
