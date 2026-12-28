import { createBookIntentProgram } from '../../../entity/books/book-intents';
import { PersistentAccountStateMap } from "../../../account/state/persistent-state-map";
import { PersistentEntityAccountMap } from "../../../entity/state/persistent-account-map";
import { computeEntityAccountValueHash } from "../../../entity/consensus/state-root";
import { createEntityFrameCandidateState } from "../../../entity/state-clone";
import { expect, spyOn, test } from 'bun:test';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { prependUniqueMempoolTxs } from '../../../account/consensus/helpers';
import { computeAccountStateRoot, EMPTY_ACCOUNT_STATE_ROOT } from '../../../account/commitment/state-root';
import { LIMITS } from '../../../config/constants';
import { createOrderbookExtState, DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap';
import { applyEntityInput } from '../../../entity/consensus';
import { encodeBoard, generateLazyEntityId, hashBoard } from '../../../entity/factory';
import { provisionTestEntityEncryptionKey } from '../../helpers/cross-j';
import { catalogUsdReferenceTokens } from '../../helpers/j-replica';
import { isLeftEntity } from '../../../entity/id';
import { handleAccountInputEntityTx } from '../../../entity/tx/handlers/account/index';
import { handleOpenAccountEntityTx } from '../../../entity/tx/handlers/account/lifecycle/open-account';
import { MAX_PROFILE_ADVERTISED_ACCOUNTS } from '../../../entity/profile/profile-descriptor';
import { applyAccountSettledJEvent } from '../../../entity/tx/j-events-account-settled';
import { readEntityFrameEvents } from '../../../entity/frame-events';
import { createEmptyEnv } from '../../../runtime';
import { hydrateAccountDocFromStorage, hydrateEntityStateFromStorage } from '../../../node/storage/read/hydration';
import { projectAccountDoc, projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { validateStorageEntityCoreDocValue } from '../../../node/storage/schema/authoritative-schema';
import { signEntityHashes } from '../../../hanko/signing';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityTx } from '../../../types/entity-tx';
import { validateAccountReplica } from '../../../account/validation/state-validation';
import { attachAccountDraftHankosAsEntity } from '../../../qa/account/draft';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { appendAccountMempoolTxs } from '../../../account/input/mempool';
import { runAccountAuthorityEntityStage, type AccountAuthorityEntityStageProvider } from '../../../entity/consensus/account/execution-stage';
import { AccountFrameRejectionError } from '../../../entity/account/refused-input';
import {
  classifyEntityInputApplyFailure,
  entityInputFailureDisposition,
} from '../../../entity/tx/processing/invariant-errors';
import {
  isProposedAccountFrame,
  proposeAccountFrameMessage,
} from '../../../account/consensus/result';

const entityId = `0x${'11'.repeat(32)}`;
const counterpartyId = `0x${'22'.repeat(32)}`;
const watchSeed = `0x${'33'.repeat(32)}`;
const jurisdiction: JurisdictionConfig = {
  name: 'resource-bounds',
  address: 'http://localhost:8545',
  chainId: 31337,
  // Explicit test floor: fixtures sign short dispute windows.
  accountDisputeFloorSeconds: 10,
  depositoryAddress: `0x${'44'.repeat(20)}`,
  entityRegistryAddress: `0x${'55'.repeat(20)}`,
  usdReferenceTokens: catalogUsdReferenceTokens,
};

const makeAccount = (mempool: AccountTx[] = []): AccountReplica => ({
  state: {
    leftEntity: entityId,
    rightEntity: counterpartyId,
    domain: {
      chainId: jurisdiction.chainId,
      depositoryAddress: jurisdiction.depositoryAddress,
    },
    watchSeed,
    deltas: PersistentAccountStateMap.empty('deltas'),
    disputeConfig: { leftResponseSeconds: 576, rightResponseSeconds: 576 },
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    locks: PersistentAccountStateMap.empty('locks'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    pulls: PersistentAccountStateMap.empty('pulls'),
    pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
    lastFinalizedJHeight: 0,
    jNonce: 0,
  },
  status: 'active',
  mempool,
  currentFrame: {
    height: 0,
    timestamp: 0,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: '',
    accountStateRoot: EMPTY_ACCOUNT_STATE_ROOT,
    stateHash: '',
  },
  currentHeight: 0,
  rollbackCount: 0,
  proofHeader: { fromEntity: entityId, toEntity: counterpartyId, nextProofNonce: 1 },
  pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
  shadow: { rebalance: { policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'), submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted') } },
});

const makeState = (): EntityState => createEntityFrameCandidateState({
  entityId,
  entityEncryptionPublicKey: `0x${'66'.repeat(32)}`,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    validators: ['signer'],
    shares: { signer: 1n },
    threshold: 1n,
    jurisdiction,
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  profile: { name: 'bounds', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const memoTx = (index: number): AccountTx => ({
  type: 'add_delta',
  data: { tokenId: index + 1 },
});

test('storage hydration rejects an orderbook projection without its exact hub policy', () => {
  const core = {
    ...projectEntityCoreDoc(makeState()),
    orderbookReferrals: new Map(),
  };
  expect(() => hydrateEntityStateFromStorage({ core, accounts: new Map(), books: new Map() }))
    .toThrow(`STORAGE_ORDERBOOK_HUBPROFILE_MISSING:${entityId}`);
});

test('storage boundary rejects malformed committed orderbook pair dimensions', () => {
  const state = makeState();
  state.orderbookExt = createOrderbookExtState({
    entityId,
    name: 'bounds-hub',
    spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: entityId,
    minTradeSize: 1n,
  });
  state.orderbookExt.pairDimensions.set('1/2', {
    baseTokenDecimals: 18,
    quoteTokenDecimals: 6,
  });
  const core = projectEntityCoreDoc(state);
  expect(validateStorageEntityCoreDocValue(core).orderbookPairDimensions?.get('1/2'))
    .toEqual({ baseTokenDecimals: 18, quoteTokenDecimals: 6 });

  core.orderbookPairDimensions?.set('1/2', {
    baseTokenDecimals: 256,
    quoteTokenDecimals: 6,
  });
  expect(() => validateStorageEntityCoreDocValue(core))
    .toThrow('STORAGE_ENTITY_DOC_INVALID_ORDERBOOK_PAIR_DIMENSIONS_baseTokenDecimals');
});

test('local opening keeps H0 unsigned and admits tokens after seeding the Account policy', async () => {
  const env = createEmptyEnv('local-account-genesis');
  env.quietRuntimeLogs = true;
  const policy = { r2cRequestSoftLimit: 20n, hardLimit: 40n, maxAcceptableFee: 1n };
  const result = await handleOpenAccountEntityTx(createEntityFrameCandidateState(makeState()), {
    type: 'openAccount',
    data: {
      targetEntityId: counterpartyId,
      watchSeed,
      accountDomain: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
      },
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      rebalancePolicy: policy,
    },
  }, {} as never, { candidateEffects: [], accountConsensusContext: createAccountConsensusContext(env) });
  const account = result.newState.accounts.get(counterpartyId);
  if (!account) throw new Error('TEST_LOCAL_ACCOUNT_MISSING');
  expect(account.currentHeight).toBe(0);
  expect(account.currentFrame.height).toBe(0);
  expect(account.currentFrame.stateHash).toBe('');
  expect(account.currentFrame.accountTxs).toEqual([]);
  expect(account.currentFrame.accountStateRoot).toBe(computeAccountStateRoot(account.state));
  expect(account.state.deltas.size).toBe(0);
  expect(account.publicPinned).toBe(true);
  expect(account.shadow.rebalance.policy.get(1)).toEqual(policy);
  expect([...account.shadow.rebalance.policy.keys()].sort()).toEqual([1, 2, 3]);
  expect(account.mempool).toEqual([
    { type: 'add_delta', data: { tokenId: 1 } },
    { type: 'add_delta', data: { tokenId: 3 } },
    { type: 'add_delta', data: { tokenId: 2 } },
  ]);
});

test('an opening takes three exact policy amounts and opens nothing for token 0, as Rust does', async () => {
  const context = createAccountConsensusContext(createEmptyEnv('opening-policy-fields'));
  const amounts = { r2cRequestSoftLimit: 20n, hardLimit: 40n, maxAcceptableFee: 1n };
  const open = (rebalancePolicy: object, tokenId = 1) => handleOpenAccountEntityTx(createEntityFrameCandidateState(makeState()), {
    type: 'openAccount',
    data: {
      targetEntityId: counterpartyId,
      watchSeed,
      accountDomain: { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress },
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      rebalancePolicy: rebalancePolicy as typeof amounts,
      tokenId,
    },
  }, {} as never, { candidateEffects: [], accountConsensusContext: context });
  const account = (await open(amounts, 0)).newState.accounts.get(counterpartyId)!;
  expect([...account.shadow.rebalance.policy.keys()].sort()).toEqual([1, 2, 3]);
  expect(account.mempool.map(tx => tx.data)).toEqual([{ tokenId: 1 }, { tokenId: 3 }, { tokenId: 2 }]);
  for (const wrong of [{ ...amounts, note: 'x' }, { ...amounts, hardLimit: 40 }, { hardLimit: 40n }]) {
    await expect(open(wrong)).rejects.toThrow('REBALANCE_POLICY_INVALID:token=1');
  }
});

test('only advertised Accounts fill the ceiling of the profile, as in Rust', async () => {
  const env = createEmptyEnv('advertised-ceiling');
  env.quietRuntimeLogs = true;
  const context = createAccountConsensusContext(env);
  let state = makeState();
  let peers = 0;
  const open = async (pinPublic: boolean): Promise<boolean> => {
    peers += 1;
    const targetEntityId = `0x${peers.toString(16).padStart(64, '0')}`;
    state = (await handleOpenAccountEntityTx(createEntityFrameCandidateState(state), {
      type: 'openAccount',
      data: {
        targetEntityId,
        watchSeed,
        accountDomain: { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress },
        disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
        pinPublic,
      },
    }, {} as never, { candidateEffects: [], accountConsensusContext: context })).newState;
    return state.accounts.get(targetEntityId)?.publicPinned === true;
  };
  for (let count = 0; count < MAX_PROFILE_ADVERTISED_ACCOUNTS; count += 1) expect(await open(false)).toBe(false);
  for (let count = 0; count < MAX_PROFILE_ADVERTISED_ACCOUNTS; count += 1) expect(await open(true)).toBe(true);
  expect(await open(true)).toBe(false);
});

test('openAccount rejects identical parties before mutating the candidate', async () => {
  const state = makeState();
  const context = createAccountConsensusContext(createEmptyEnv('reject-self-account'));
  await expect((async () => handleOpenAccountEntityTx(state, {
    type: 'openAccount',
    data: {
      targetEntityId: state.entityId,
      watchSeed,
      accountDomain: { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress },
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    },
  }, {} as never, { candidateEffects: [], accountConsensusContext: context }))()).rejects.toThrow('ACCOUNT_PARTIES_INVALID');
  expect(state.accounts.size).toBe(0);
});

test('ordinary openAccount cannot replace a permanently disputed Account', async () => {
  const state = makeState();
  const finalized = makeAccount();
  finalized.status = 'disputed';
  delete finalized.activeDispute;
  state.accounts.set(counterpartyId, finalized);
  const env = createEmptyEnv('closed-account-open-rejected');
  env.state.eReplicas.set(`${counterpartyId}:peer`, {
    entityId: counterpartyId,
    signerId: 'peer',
    entityEncPubKey: '',
    isProposer: true,
    mempool: [],
    state: { ...makeState(), entityId: counterpartyId },
  } as EntityReplica);

  await expect((async () => handleOpenAccountEntityTx(createEntityFrameCandidateState(state), {
    type: 'openAccount',
    data: {
      targetEntityId: counterpartyId,
      watchSeed,
      accountDomain: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
      },
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    },
  }, {} as never, { candidateEffects: [], accountConsensusContext: createAccountConsensusContext(env) }))()).rejects.toThrow('OPEN_ACCOUNT_ALREADY_EXISTS');
  expect(state.accounts.get(counterpartyId)).toBe(finalized);
  expect(finalized.status).toBe('disputed');
});

test('settlements update Entity reserve without filling a permanently closed Account', () => {
  const state = makeState();
  const finalized = makeAccount();
  finalized.status = 'disputed';
  delete finalized.activeDispute;
  state.accounts.set(counterpartyId, finalized);
  const env = createEmptyEnv('closed-account-settlement-drain');
  const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
  const dirtyAccounts = new Set<string>();

  for (let index = 0; index < LIMITS.ACCOUNT_MEMPOOL_SIZE + 5; index += 1) {
    const reserve = BigInt(index + 1);
    const event: JurisdictionEvent = {
      blockNumber: index + 1,
      blockHash: `0x${BigInt(index + 1).toString(16).padStart(64, '0')}`,
      transactionHash: `0x${BigInt(index + 2).toString(16).padStart(64, '0')}`,
      logIndex: 0,
      type: 'AccountSettled',
      data: {
        leftEntity: entityId,
        rightEntity: counterpartyId,
        tokenId: 1,
        leftReserve: reserve,
        rightReserve: 0n,
        collateral: reserve,
        ondelta: 0n,
        nonce: index + 1,
      },
    };
    applyAccountSettledJEvent({
      newState: state,
      env,
      accountConsensusContext: createAccountConsensusContext(env),
      blockNumber: index + 1,
      transactionHash: event.transactionHash,
      accountTxs,
      outputs: [],
      dirtyAccounts,
      candidateEffects: [],
      ownSentBatchWillAck: false,
    }, event);
  }

  expect(state.reserves.get(1)).toBe(BigInt(LIMITS.ACCOUNT_MEMPOOL_SIZE + 5));
  expect(accountTxs).toEqual([]);
  expect(dirtyAccounts.size).toBe(0);
  expect(finalized.mempool).toEqual([]);
});

test('a settlement of a token outside the static catalog queues its claim without halting', () => {
  // EP share releases register token ids past 1..5. The OBSERVED status used
  // getTokenInfo and threw TOKEN_METADATA_UNAVAILABLE for them, halting any hub
  // a stranger deposited such a token with. Parity: Rust ingress.rs golden.
  const state = makeState();
  state.accounts.set(counterpartyId, makeAccount());
  const env = createEmptyEnv('unknown-token-settlement');
  const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
  const event: JurisdictionEvent = {
    blockNumber: 43,
    blockHash: `0x${'cc'.repeat(32)}`,
    transactionHash: `0x${'dd'.repeat(32)}`,
    logIndex: 1,
    type: 'AccountSettled',
    data: {
      leftEntity: entityId,
      rightEntity: counterpartyId,
      tokenId: 77,
      leftReserve: 0n,
      rightReserve: 0n,
      collateral: 1_000_000n,
      ondelta: 0n,
      nonce: 1,
    },
  };
  applyAccountSettledJEvent({
    newState: state,
    env,
    accountConsensusContext: createAccountConsensusContext(env),
    blockNumber: 43,
    transactionHash: event.transactionHash,
    accountTxs,
    outputs: [],
    dirtyAccounts: new Set<string>(),
      candidateEffects: [],
      ownSentBatchWillAck: false,
    }, event);
  expect(accountTxs.map(entry => entry.tx.type)).toEqual(['j_event_claim']);
  expect(readEntityFrameEvents(state).at(-1)).toEqual({
    type: 'status',
    message: '⚖️ OBSERVED: 2222 | coll=1000000 raw units of token #77 | j-block 43 (awaiting 2-of-2)',
  });
});

test('only an accepted signed genesis can reserve an Account slot', async () => {
  const env = createEmptyEnv('rejected-account-genesis');
  env.state.timestamp = 1_000;
  env.quietRuntimeLogs = true;
  const sourceSignerId = deriveSignerAddressSync(env.runtimeSeed!, 'source').toLowerCase();
  const targetSignerId = deriveSignerAddressSync(env.runtimeSeed!, 'target').toLowerCase();
  registerSignerKey(env, sourceSignerId, deriveSignerKeySync(env.runtimeSeed!, 'source'));
  registerSignerKey(env, targetSignerId, deriveSignerKeySync(env.runtimeSeed!, 'target'));
  const sourceEntityId = generateLazyEntityId([sourceSignerId], 1n).toLowerCase();
  const targetEntityId = generateLazyEntityId([targetSignerId], 1n).toLowerCase();
  env.state.jReplicas.set('resource-bounds', {
    name: 'resource-bounds',
    chainId: jurisdiction.chainId,
    rpcs: [],
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: `0x${'66'.repeat(20)}`,
      clauseEvaluator: `0x${'77'.repeat(20)}`,
    },
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  });
  const entityState = (id: string, signerId: string): EntityState => ({
    ...makeState(),
    entityId: id,
    config: {
      ...makeState().config,
      validators: [signerId],
      shares: { [signerId]: 1n },
    },
  });
  const sourceState = entityState(sourceEntityId, sourceSignerId);
  const targetState = entityState(targetEntityId, targetSignerId);
  env.state.eReplicas.set(`${sourceEntityId}:${sourceSignerId}`, {
    entityId: sourceEntityId,
    signerId: sourceSignerId,
    entityEncPubKey: '',
    isProposer: true,
    mempool: [],
    state: sourceState,
  });
  env.state.eReplicas.set(`${targetEntityId}:${targetSignerId}`, {
    entityId: targetEntityId,
    signerId: targetSignerId,
    entityEncPubKey: '',
    isProposer: true,
    mempool: [],
    state: targetState,
  });

  const proposer = makeAccount([
    { type: 'set_credit_limit', data: { tokenId: 1, amount: 100n } },
  ]);
  proposer.state.leftEntity = isLeftEntity(sourceEntityId, targetEntityId) ? sourceEntityId : targetEntityId;
  proposer.state.rightEntity = isLeftEntity(sourceEntityId, targetEntityId) ? targetEntityId : sourceEntityId;
  proposer.proofHeader = { fromEntity: sourceEntityId, toEntity: targetEntityId, nextProofNonce: 1 };
  proposer.currentFrame.accountStateRoot = computeAccountStateRoot(proposer.state);
  proposer.currentFrame.stateHash = proposer.currentFrame.accountStateRoot;

  const proposed = await proposeAccountFrame(createAccountConsensusContext(env), proposer, env.state.timestamp, 0);
  if (!isProposedAccountFrame(proposed) || !proposed.accountInput.proposal) {
    throw new Error(proposeAccountFrameMessage(proposed) || 'TEST_ACCOUNT_GENESIS_PROPOSAL_REQUIRED');
  }
  const hankoAttachedProposal = await attachAccountDraftHankosAsEntity(
    env,
    sourceEntityId,
    sourceSignerId,
    proposed,
  );
  const invalidInput = structuredClone(hankoAttachedProposal);
  invalidInput.proposal.frame.accountStateRoot = `0x${'99'.repeat(32)}`;
  invalidInput.proposal.frame.stateHash = computeFrameHash(invalidInput.proposal.frame);
  const [frameHanko] = await signEntityHashes(
    env,
    sourceEntityId,
    sourceSignerId,
    [invalidInput.proposal.frame.stateHash],
  );
  invalidInput.proposal.frameHanko = frameHanko!;

  const accountConsensusContext = createAccountConsensusContext(env);
  const malformedHankoInput = structuredClone(hankoAttachedProposal);
  malformedHankoInput.proposal.frameHanko = `0x${'55'.repeat(64)}`;
  await expect(handleAccountInputEntityTx(targetState, { type: 'accountInput', data: malformedHankoInput }, env, { accountConsensusContext, bookIntentSlot: createBookIntentProgram().openSlot(), candidateEffects: [], storageChanges: [] })).rejects.toMatchObject({
    name: 'MalformedEntityFrameInputError',
    rejection: expect.stringContaining('ACCOUNT_INPUT_INPUT_REJECTED:ACCOUNT_INPUT_FRAME_HANKO_INVALID'),
  });
  expect(targetState.accounts.size).toBe(0);

  await handleAccountInputEntityTx(targetState, { type: 'accountInput', data: invalidInput }, env, { accountConsensusContext, bookIntentSlot: createBookIntentProgram().openSlot(), candidateEffects: [], storageChanges: [] }).catch(() => undefined);
  expect(targetState.accounts.has(sourceEntityId)).toBe(false);
  expect(targetState.accounts.size).toBe(0);

  await handleAccountInputEntityTx(targetState, { type: 'accountInput', data: hankoAttachedProposal }, env, { accountConsensusContext, bookIntentSlot: createBookIntentProgram().openSlot(), candidateEffects: [], storageChanges: [] });
  expect(targetState.accounts.get(sourceEntityId)?.currentHeight).toBe(1);
  expect(targetState.accounts.size).toBe(1);
});

test('Account validation and storage hydration reject an undrainable mempool', () => {
  const account = makeAccount(
    Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE + 1 }, (_, index) => memoTx(index)),
  );
  expect(() => validateAccountReplica(account, 'oversizedAccount')).toThrow(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
  );
  expect(() => hydrateAccountDocFromStorage(projectAccountDoc(account))).toThrow(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
  );
});

test('Account state decoding never repairs missing or malformed replica fields', () => {
  const malformedTx = makeAccount([{
    type: 'direct_payment',
    data: { tokenId: 1, amount: 1n, extra: true },
  } as AccountTx]);
  expect(() => validateAccountReplica(malformedTx, 'malformedTx'))
    .toThrow('malformedTx.mempool_0_DATA_FIELDS');

  const fractionalHeight = makeAccount();
  fractionalHeight.currentHeight = 1.5;
  expect(() => validateAccountReplica(fractionalHeight, 'fractionalHeight'))
    .toThrow('fractionalHeight.currentHeight');
});

test('single and batch Account mempool enqueue reject atomically at the shared cap', async () => {
  const full = makeAccount(
    Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, index) => memoTx(index)),
  );
  const env = createEmptyEnv('account-resource-bounds');
  await expect(applyAccountInput(
    createAccountConsensusContext(env),
    full,
    { kind: 'enqueue', txs: [memoTx(20_000)] },
  )).rejects.toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
  expect(full.mempool).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE);

  const nearlyFull = makeAccount(
    Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, (_, index) => memoTx(index)),
  );
  const before = [...nearlyFull.mempool];
  expect(() => prependUniqueMempoolTxs(nearlyFull, [memoTx(30_000), memoTx(30_001)]))
    .toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
  expect(nearlyFull.mempool).toEqual(before);
});

test('opted-in committed Entity transition emits a size measurement without consumption changes', async () => {
  const env = createEmptyEnv('entity-size-every-commit');
  env.state.timestamp = 2_000;
  env.scenarioMode = true;
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'validator').toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, 'validator'));
  env.runtimeConfig = { ...env.runtimeConfig, entityConsensusStateWarningBytes: 1_000_000 };
  const state = makeState();
  state.config = {
    ...state.config,
    validators: [signerId],
    shares: { [signerId]: 1n },
  };
  state.entityId = hashBoard(encodeBoard(state.config)).toLowerCase();
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, state.entityId);
  const replica: EntityReplica = {
    entityId: state.entityId,
    signerId,
    state,
    mempool: [],
    isProposer: true,
  };
  env.state.eReplicas.set(`${state.entityId}:${signerId}`, replica);
  const previousLevel = process.env['XLN_LOG_LEVEL'];
  const previousScopes = process.env['XLN_LOG_SCOPES'];
  process.env['XLN_LOG_LEVEL'] = 'debug';
  process.env['XLN_LOG_SCOPES'] = 'entity';
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const result = await applyEntityInput(env, replica, {
      entityId: state.entityId,
      signerId,
      entityTxs: [{ type: 'chat', data: { from: signerId, message: 'measure me' } }],
    });
    expect(result.outcome.kind).toBe('committed');
    expect(log.mock.calls.flat().some((entry) => String(entry).includes('state.size'))).toBe(true);
  } finally {
    log.mockRestore();
    if (previousLevel === undefined) delete process.env['XLN_LOG_LEVEL'];
    else process.env['XLN_LOG_LEVEL'] = previousLevel;
    if (previousScopes === undefined) delete process.env['XLN_LOG_SCOPES'];
    else process.env['XLN_LOG_SCOPES'] = previousScopes;
  }
});

test('the proposer evicts every rejected tx before an honest one instead of halting', async () => {
  // Two peer runtimeOutputs naming an unknown cross-J order, then an honest
  // chat. The eviction loop re-read the shrinking proposal length as its
  // bound, stopped after floor(n/2)+1 evictions and threw a plain
  // ENTITY_PROPOSAL_EVICTION_LOOP_EXHAUSTED with the chat still untried.
  const env = createEmptyEnv('entity-eviction-loop-bound');
  env.state.timestamp = 2_000;
  env.scenarioMode = true;
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'validator').toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, 'validator'));
  const state = makeState();
  state.config = { ...state.config, validators: [signerId], shares: { [signerId]: 1n } };
  state.entityId = hashBoard(encodeBoard(state.config)).toLowerCase();
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, state.entityId);
  const unknownOrderNotice = (orderId: string): EntityTx => ({
    type: 'runtimeOutput',
    data: {
      protocol: 'cross-j',
      sourceEntityId: `0x${'71'.repeat(32)}`,
      sourceSignerId: `0x${'72'.repeat(20)}`,
      targetEntityId: state.entityId,
      entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { orderId, filledRatio: 1 } } as unknown as EntityTx],
    },
  });
  const rejectedA = unknownOrderNotice('unknown-a');
  const rejectedB = unknownOrderNotice('unknown-b');
  const replica: EntityReplica = {
    entityId: state.entityId,
    signerId,
    state,
    mempool: [rejectedA, rejectedB],
    isProposer: true,
  };
  env.state.eReplicas.set(`${state.entityId}:${signerId}`, replica);
  const result = await applyEntityInput(env, replica, {
    entityId: state.entityId,
    signerId,
    entityTxs: [{ type: 'chat', data: { from: signerId, message: 'honest' } }],
  });
  expect(result.outcome.kind).toBe('committed');
  expect(result.workingReplica.state.height).toBe(1);
  expect(result.workingReplica.mempool).not.toContain(rejectedA);
  expect(result.workingReplica.mempool).not.toContain(rejectedB);
});

test('cutover inbound divergence throws AccountFrameRejectionError (reject) instead of halting', async () => {
  const env = createEmptyEnv('entity-cutover-divergence-reject');
  env.state.timestamp = 2_000;
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'validator').toLowerCase();
  const state = makeState();
  state.config = { ...state.config, validators: [signerId], shares: { [signerId]: 1n } };
  state.entityId = hashBoard(encodeBoard(state.config)).toLowerCase();
  const account = makeAccount();
  account.state = {
    ...account.state,
    leftEntity: state.entityId < counterpartyId ? state.entityId : counterpartyId,
    rightEntity: state.entityId < counterpartyId ? counterpartyId : state.entityId,
  };
  account.proofHeader = { fromEntity: state.entityId, toEntity: counterpartyId, nextProofNonce: 1 };
  state.accounts.set(counterpartyId, account);

  const provider: AccountAuthorityEntityStageProvider = {
    executeAccountInboundBatch: async () => [],
    executeAccountOutboundBatch: async () => ({ proposals: [], generatedAdmissions: [] }),
    discardEntityFrameAttempt: async () => {},
    executeEntityBooksBatch: async () => {},
  };

  let caught: unknown;
  await runAccountAuthorityEntityStage(env, {
    ownerEntityId: state.entityId,
    ownerSignerId: signerId,
    occurrence: { kind: 'runtime-input', inputIndex: 0 },
    provider,
  }, async () => {
    await env.accountAuthorityEntityStage!.beginEntityAccountFrame({
      ownerEntityId: state.entityId,
      ownerSignerId: signerId,
      entityTimestamp: state.timestamp,
      finalizedJHeight: state.lastFinalizedJHeight,
      expectedAccountsRoot: state.accounts.rootHash(),
      entityState: state,
      entityContext: undefined as never,
      entityTxs: [],
      accountForWrite: id => state.accounts.get(id),
      createInboundAccount: () => { throw new Error('unused'); },
    });
    try {
      await handleAccountInputEntityTx(state, { type: 'accountInput', data: {
        kind: 'ack_frame',
        fromEntityId: counterpartyId,
        toEntityId: state.entityId,
        domain: {
          chainId: jurisdiction.chainId,
          depositoryAddress: jurisdiction.depositoryAddress,
        },
        disputeConfig: { leftResponseSeconds: 576, rightResponseSeconds: 576 },
      } }, env, { accountConsensusContext: createAccountConsensusContext(env), bookIntentSlot: createBookIntentProgram().openSlot(), candidateEffects: [], storageChanges: [] });
    } catch (error) {
      caught = error;
    }
  });

  expect(caught).toBeInstanceOf(AccountFrameRejectionError);
  expect((caught as AccountFrameRejectionError).rejection).toContain('ACCOUNT_AUTHORITY_INBOUND_NOT_PREPARED');
  expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(caught))).toBe('reject');
});

test('appendAccountMempoolTxs rejects mempool overflow with a typed FailureDispositionError', () => {
  const account = makeAccount(
    Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, index) => memoTx(index)),
  );
  let caught: unknown;
  try {
    appendAccountMempoolTxs(account, [memoTx(0)], 'test:overflow');
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FailureDispositionError);
  expect((caught as FailureDispositionError).disposition).toBe('reject');
  expect((caught as FailureDispositionError).code).toBe('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
  expect(account.mempool).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE);
});
