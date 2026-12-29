import { describe, expect, test } from 'bun:test';

import { ethers } from 'ethers';

import { applyEntityTx } from '../../../entity/tx/apply';

import { applyAccountTxToMutableReplica as applyAccountTx } from '../../../account/tx/apply';

import { RESPONSE_SECONDS } from '../../../account/config/dispute-config';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';

import { applyEntityInput } from '../../../entity/consensus/index';

import { createEmptyEnv, submitCrossJurisdictionSwap } from '../../../runtime';


import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../entity/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';

import { generateLazyEntityId } from '../../../entity/factory';

import { scrubOpsSupersededByObservedCounter } from '../../../entity/tx/dispute-finalize-guards';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { initCrontab } from '../../../entity/scheduler';


import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
  getCrossJurisdictionCommittedFillAmounts,
  cloneCrossJurisdictionRoute,
} from '../../../extensions/cross-j/index';

import { createEmptyBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { applyHankoBatchProcessedEvent } from '../../../entity/tx/j-events-batch';
import { handleJBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';

import {
  buildAccountProofBody,
  hashProofBodyStruct,
  createDisputeProofHashWithNonce,
} from '../../../protocol/dispute/proof-builder';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';

import {
  buildDisputeArgumentsFromState,
} from '../../../protocol/dispute/arguments';



import {
  addReplica,
  addr,
  entity,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  getTestAccountForWrite,
  openWritableEntityAccounts,
  putTestAccountPull,
  putTestCrossPull,
  registerTestSigner,
  registryRevealEvent,
  secret,
  prepareJEventInput,
} from '../../helpers/cross-j';

import { applyJEventRange, buildJEventRangeData } from '../../helpers/j-history';



describe('cross-jurisdiction hashledger swap', () => {
  const applyExactTestFill = (route: CrossJurisdictionSwapRoute, ratio: number): void => {
    route.cumulativeFillRatio = ratio;
  };

  /** Both users of one swap in one Runtime. Each holds its locked Pull and a route that is partly filled. */
  const makeFilledSwap = (scenario: string) => {
    const env = createEmptyEnv(scenario);
    env.scenarioMode = true;
    env.state.timestamp = 30_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Ethereum', 1, '11', '12');
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceHub = entity('32');
    const targetHub = entity('33');
    const sourceSigner = registerTestSigner(env, scenario, '1');
    const targetSigner = registerTestSigner(env, scenario, '2');
    const sourceUser = generateLazyEntityId([sourceSigner], 1n).toLowerCase();
    const targetUser = generateLazyEntityId([targetSigner], 1n).toLowerCase();
    const sourceState = makeState(sourceUser, sourceSigner, sourceJ, sourceHub);
    const targetState = makeState(targetUser, targetSigner, targetJ, targetHub);
    sourceState.prevFrameHash = 'genesis';
    targetState.prevFrameHash = 'genesis';
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: `${scenario}-route`,
        sourceSignerId: sourceSigner,
        targetSignerId: targetSigner,
        source: {
          jurisdiction: jref(sourceJ),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(targetJ),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: scenario, now: env.state.timestamp },
    );
    const fillRatio = 0x1234;
    route.cumulativeFillRatio = fillRatio;
    sourceState.crossJurisdictionSwaps?.set(route.orderId, cloneCrossJurisdictionRoute(route));
    targetState.crossJurisdictionSwaps?.set(route.orderId, cloneCrossJurisdictionRoute(route));
    installJurisdictions(env, sourceJ, targetJ);
    addReplica(env, sourceState, sourceSigner);
    addReplica(env, targetState, targetSigner);
    const binary = buildCrossJurisdictionPullReveal(
      route,
      fillRatio,
      deriveCrossJurisdictionPrivateSeed(scenario, route),
    ).binary;
    const sourceAccount = openWritableEntityAccounts(sourceState).getForWrite(sourceHub)!;
    sourceAccount.state.pulls = (sourceAccount.state.pulls ?? PersistentAccountStateMap.empty('pulls')).updated(route.sourcePull!.pullId, {
      pullId: route.sourcePull!.pullId,
      tokenId: route.sourcePull!.tokenId,
      amount: route.sourcePull!.signedAmount,
      fullHash: route.sourcePull!.fullHash,
      partialRoot: route.sourcePull!.partialRoot,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
      createdHeight: 1,
      createdTimestamp: env.state.timestamp,
    });
    const targetAccount = openWritableEntityAccounts(targetState).getForWrite(targetHub)!;
    targetAccount.state.pulls = (targetAccount.state.pulls ?? PersistentAccountStateMap.empty('pulls')).updated(route.targetPull!.pullId, {
      pullId: route.targetPull!.pullId,
      tokenId: route.targetPull!.tokenId,
      amount: route.targetPull!.signedAmount,
      fullHash: route.targetPull!.fullHash,
      partialRoot: route.targetPull!.partialRoot,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
      createdHeight: 1,
      createdTimestamp: env.state.timestamp,
    });
    const targetProof = buildAccountProofBody(targetAccount, addr('99'));
    targetAccount.counterpartyDisputeProofBodyHash = targetProof.proofBodyHash;

    return { sourceUser, sourceHub, targetUser, sourceState, targetState, route, binary };
  };

  test('a Target close pays the user however old the order is', async () => {
    const { targetState, targetUser, route, binary } = makeFilledSwap('late-target-close');
    const account = getTestAccountForWrite(targetState, route.target.entityId);
    const pull = route.targetPull!;
    const delta = { ...account.state.deltas.get(pull.tokenId)! };
    if (pull.signedAmount > 0n) delta.rightHold = pull.signedAmount;
    else delta.leftHold = -pull.signedAmount;
    account.state.deltas = account.state.deltas.updated(pull.tokenId, delta);
    const result = await applyAccountTx(account, { type: 'cross_pull_close', data: {
      pullId: pull.pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'), binary,
    } }, route.target.entityId < targetUser, 200_000_000_000, 2);
    expect(result.ok, result.ok ? '' : result.rejection.message).toBe(true);
    expect(account.state.pulls.has(pull.pullId)).toBe(false);
  });

  test('source user queues cross-j Account cancel without a local orderbook extension', async () => {
    const env = createEmptyEnv('cross-cancel-no-orderbook-ext');
    env.scenarioMode = true;
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    installJurisdictions(env, eth, base);
    const sourceHub = entity('9b');
    const sourceHubSigner = addr('9e');
    const targetHub = entity('9c');
    const targetUser = entity('9d');
    const seed = 'cross-cancel-no-orderbook-ext seed alpha beta gamma';
    const signer = registerTestSigner(env, seed, '1');
    const sourceUser = generateLazyEntityId([signer], 1n).toLowerCase();
    env.gossip = {
      getProfiles: () => [
        {
          entityId: sourceHub,
          metadata: { board: { validators: [{ signerId: sourceHubSigner }] } },
        },
      ],
    } as typeof env.gossip;
    const state = makeState(sourceUser, signer, eth, sourceHub);
    state.prevFrameHash = 'genesis';
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-cancel-no-orderbook-ext',
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'cross-cancel-no-orderbook-ext', now: env.state.timestamp },
    );
    const account = getTestAccountForWrite(state, sourceHub);
    account.currentFrame.prevFrameHash = 'genesis';
    putTestCrossPull(account, { ...route, status: 'resting' });
    addReplica(env, state, signer);
    const replica = env.state.eReplicas.get(`${state.entityId}:${signer}`)!;

    const result = await applyEntityInput(env, replica, {
      entityId: sourceUser,
      signerId: signer,
      entityTxs: [
        {
          type: 'proposeCancelSwap',
          data: { counterpartyEntityId: sourceHub, offerId: route.orderId },
        },
      ],
    });

    expect(result.outcome.kind).toBe('committed');
    expect(
      result.outputs.some(
        output => output.entityId === sourceHub && output.entityTxs?.some(tx => tx.type === 'accountInput'),
      ),
    ).toBe(true);
    const workingAccount = result.workingReplica.state.accounts.get(sourceHub)!;
    expect(
      [...workingAccount.mempool, ...(workingAccount.pendingFrame?.accountTxs ?? [])].some(
        tx => tx.type === 'swap_resolve',
      ),
    ).toBe(false);
  });

  test('duplicate fill notice is idempotent and a foreign route hash is refused alone', async () => {
    const env = createEmptyEnv('cross-fill-notice-idempotent');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('c1');
    const sourceHub = entity('c2');
    const targetHub = entity('c3');
    const targetUser = entity('c4');
    const state = makeState(sourceHub, addr('c2'), eth, sourceUser);
    const route = {
      ...buildPreparedCrossJurisdictionRoute(
        {
          orderId: 'cross-fill-notice-idempotent',
          source: {
            jurisdiction: jref(eth),
            entityId: sourceUser,
            counterpartyEntityId: sourceHub,
            tokenId: 1,
            amount: 1_000n,
          },
          target: {
            jurisdiction: jref(base),
            entityId: targetHub,
            counterpartyEntityId: targetUser,
            tokenId: 1,
            amount: 900n,
          },
          status: 'resting',
          createdAt: env.state.timestamp,
          updatedAt: env.state.timestamp,
        },
        { runtimeSeed: 'cross-fill-notice-idempotent', now: env.state.timestamp },
      ),
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
      executionSourceAmount: 500n,
      executionTargetAmount: 450n,
    };
    state.crossJurisdictionSwaps?.set(route.orderId, route);

    const duplicate = await applyEntityTx(env, state, {
      type: 'crossJurisdictionFillNotice',
      data: { orderId: route.orderId, fillSeq: 1,
        cumulativeExecutionSourceAmount: 500n, cumulativeExecutionTargetAmount: 450n },
    });

    expect(duplicate.accountTxs ?? []).toHaveLength(0);
    const unchanged = duplicate.newState.crossJurisdictionSwaps!.get(route.orderId)!;
    expect(unchanged).toEqual(route);
    expect(getCrossJurisdictionCommittedFillAmounts(unchanged)).toMatchObject({
      fillRatio: 32_768, filledSourceAmount: 500n, filledTargetAmount: 450n,
    });
  });

  test('committed partial fill notice updates the source Hub route without an Account round trip', async () => {
    const seed = 'cross-fill-notice-owner-partial seed alpha beta';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    installJurisdictions(env, eth, base);
    env.activeJurisdiction = eth.name;
    const sourceUserSigner = registerTestSigner(env, seed, '1');
    const sourceHubSigner = registerTestSigner(env, seed, '2');
    const targetHubSigner = registerTestSigner(env, seed, '3');
    const sourceUser = generateLazyEntityId([sourceUserSigner], 1n).toLowerCase();
    const sourceHub = generateLazyEntityId([sourceHubSigner], 1n).toLowerCase();
    const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
    const targetUser = `0x${'4'.padStart(64, '0')}`;
    const sourceUserState = makeState(sourceUser, sourceUserSigner, eth, sourceHub);
    const sourceHubState = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
    sourceUserState.prevFrameHash = 'genesis';
    sourceHubState.prevFrameHash = 'genesis';
    const sourceTotal = 40_000_000_000_000_000n;
    const targetTotal = 100_000_000_000_000_000_000n;
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-fill-notice-owner-partial',
        targetHubSignerId: targetHubSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: sourceTotal,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: targetTotal,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: seed, now: env.state.timestamp },
    );

    for (const state of [sourceUserState, sourceHubState]) {
      state.crossJurisdictionSwaps?.set(route.orderId, { ...route, status: 'resting' });
      const counterparty = state.entityId === sourceUser ? sourceHub : sourceUser;
      const account = getTestAccountForWrite(state, counterparty);
      putTestCrossPull(account, { ...route, status: 'resting' });
    }

    addReplica(env, sourceUserState, sourceUserSigner);
    addReplica(env, sourceHubState, sourceHubSigner);
    const targetHubState = makeState(targetHub, targetHubSigner, base, targetUser);
    targetHubState.crossJurisdictionSwaps?.set(route.orderId, { ...route, status: 'resting' });
    addReplica(env, targetHubState, targetHubSigner);
    const hubReplica = env.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`)!;
    const hubResult = await applyEntityInput(env, hubReplica, {
      entityId: sourceHub,
      signerId: sourceHubSigner,
      entityTxs: [
        {
          type: 'crossJurisdictionFillNotice',
          data: { orderId: route.orderId, fillSeq: 1,
            cumulativeExecutionSourceAmount: sourceTotal / 4n, cumulativeExecutionTargetAmount: targetTotal / 4n },
        },
      ],
    });
    expect(
      hubResult.outputs.some(
        output => output.entityId === sourceUser && output.entityTxs?.some(tx => tx.type === 'accountInput'),
      ),
    ).toBe(false);

    const hubState = hubResult.workingReplica.state;
    expect(hubState.accounts.get(sourceUser)?.state.pulls?.has(route.sourcePull!.pullId)).toBe(true);
    const updatedRoute = hubState.crossJurisdictionSwaps?.get(route.orderId);
    expect(updatedRoute?.status).toBe('partially_filled');
    expect(updatedRoute?.cumulativeFillRatio).toBe(16_384);
    expect(updatedRoute?.fillSeq).toBe(1);
    expect(updatedRoute?.executionSourceAmount).toBe(sourceTotal / 4n);
    expect(updatedRoute?.executionTargetAmount).toBe(targetTotal / 4n);
    expect(getCrossJurisdictionCommittedFillAmounts(updatedRoute!)).toMatchObject({
      filledSourceAmount: (sourceTotal * 16_384n) / 65_535n,
      filledTargetAmount: (targetTotal * 16_384n) / 65_535n,
    });
  });

  test('submitCrossJurisdictionSwap rejects missing target receiving account', async () => {
    const env = createEmptyEnv('cross-submit-missing-target');
    env.scenarioMode = true;
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    env.state.jReplicas.set(eth.name, {
      name: eth.name,
      chainId: eth.chainId,
      rpcs: [eth.address],
      contracts: { depository: eth.depositoryAddress, entityRegistry: eth.entityRegistryAddress },
      blockTimeMs: eth.blockTimeMs,
    } as any);
    env.state.jReplicas.set(base.name, {
      name: base.name,
      chainId: base.chainId,
      rpcs: [base.address],
      contracts: { depository: base.depositoryAddress, entityRegistry: base.entityRegistryAddress },
      blockTimeMs: base.blockTimeMs,
    } as any);

    const sourceUser = entity('11');
    const sourceHub = entity('12');
    const targetHub = entity('13');
    const targetUser = entity('14');
    const sourceUserSigner = addr('41');
    const sourceHubSigner = addr('42');
    const targetHubSigner = addr('43');
    const targetUserSigner = addr('44');
    addReplica(env, makeState(sourceUser, sourceUserSigner, eth, sourceHub), sourceUserSigner);
    addReplica(env, makeState(sourceHub, sourceHubSigner, eth, sourceUser), sourceHubSigner);
    addReplica(env, makeState(targetHub, targetHubSigner, base, targetUser), targetHubSigner);
    addReplica(env, makeState(targetUser, targetUserSigner, base), targetUserSigner);

    await expect(
      submitCrossJurisdictionSwap(env, {
        orderId: 'cross-missing-target',
        sourceUserEntityId: sourceUser,
        sourceHubEntityId: sourceHub,
        targetHubEntityId: targetHub,
        targetUserEntityId: targetUser,
        sourceTokenId: 1,
        sourceAmount: 100n,
        targetTokenId: 1,
        targetAmount: 90n,
        sourceUserSignerId: sourceUserSigner,
        sourceHubSignerId: sourceHubSigner,
        targetHubSignerId: targetHubSigner,
        targetUserSignerId: targetUserSigner,
      }),
    ).rejects.toThrow(/CROSS_SWAP_TARGET_ACCOUNT_MISSING/);
  });

  test('a registry reveal records the payment secret locally without sending a second dispute or relay', async () => {
    const env = createEmptyEnv('cross-dispute-secret');
    env.scenarioMode = true;
    env.state.timestamp = 20_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const user = entity('21');
    const hub = entity('22');
    const signer = registerTestSigner(env, 'cross-dispute-secret', '1');
    const state = makeState(user, signer, eth, hub);
    installJurisdictions(env, eth);
    addReplica(env, state, signer);
    const revealedSecret = secret('77');
    const hashlock = hashHtlcSecret(revealedSecret);
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 100n,
      outboundEntity: hub,
      createdTimestamp: state.timestamp,
    });

    const abiCoder = ethers.AbiCoder.defaultAbiCoder();
    const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, state.accounts.get(hub)!.state);
    const disputeProof = buildAccountProofBody(state.accounts.get(hub)!, clauseEvaluator);
    const proofbodyWithEvaluator = {
      ...structuredClone(disputeProof.proofBodyStruct),
      transformers: [{ transformerAddress: clauseEvaluator, encodedBatch: abiCoder.encode([BATCH_ABI], [[[], [], [], []]]), allowances: [] }],
    };
    const proofbodyHash = hashProofBodyStruct(proofbodyWithEvaluator);
    state.jBatchState = initJBatch();
    state.jBatchState.autoBroadcastDraft = true;
    state.jBatchState.batch.disputeStarts.push({
      counterentity: hub,
      nonce: 1,
      proposerIsLeft: true,
      proofbodyHash,
      initialProofbody: proofbodyWithEvaluator,
      watchSeed: state.accounts.get(hub)!.state.watchSeed,
      sig: '0x',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    });
    const disputeStartedEvent: JurisdictionEvent = {
      type: 'DisputeStarted',
      data: {
        sender: hub,
        counterentity: user,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash,
        initialProofbody: proofbodyWithEvaluator,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        disputeTimeout: 1700000020,
        disputeStartTimestamp: 1700000000,
        leftResponseSeconds: 10,
        rightResponseSeconds: 10,
        watchSeed: state.accounts.get(hub)!.state.watchSeed,
      },
    };
    const events: JurisdictionEvent[] = [
      disputeStartedEvent,
      { type: 'SecretRevealed', data: { hashlock, revealer: hub, secret: revealedSecret } },
    ];
    const signed = prepareJEventInput(env, user, signer, {
      blockNumber: 2,
      blockHash: secret('7b'),
      transactionHash: secret('7c'),
      events,
      jurisdictionRef: jref(eth),
    });
    const result = await applyJEventRange(
      state,
      {
        from: signer,
        event: disputeStartedEvent,
        events,
        observedAt: env.state.timestamp,
        blockNumber: 2,
        blockHash: secret('7b'),
        transactionHash: secret('7c'),
        ...signed,
      },
      env,
    );

    expect(result.newState.paybook.entries.get(hashlock)).toMatchObject({
      secret: revealedSecret,
      revealedOnChain: true,
    });
    // The external start invalidates our duplicate mutable start, but the
    // mutable batch already has the durable j_broadcast continuation emitted
    // when it was queued. Emitting a second continuation here could arrive
    // after the first seals the batch and fail-stop on the active sentBatch.
    expect(result.newState.jBatchState?.batch.disputeStarts).toEqual([]);
    expect(result.outputs).toEqual([]);
  });

  test('newer Pull counter-proof queues its Source reveal in the same batch', async () => {
    const env = createEmptyEnv('cross-counter-source-window');
    env.scenarioMode = true;
    env.state.timestamp = 1_700_000_000_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    installJurisdictions(env, eth, base);
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const targetHub = entity('63');
    const targetUser = entity('64');
    const sourceHubSigner = registerTestSigner(env, 'cross-counter-source-window', '1');
    const state = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
    state.timestamp = env.state.timestamp;
    addReplica(env, state, sourceHubSigner);
    const account = getTestAccountForWrite(state, sourceUser);
    const sourceHubIsLeft = account.state.leftEntity.toLowerCase() === sourceHub.toLowerCase();
    account.state.disputeConfig = sourceHubIsLeft
      ? { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 }
      : { leftResponseSeconds: 86_400, rightResponseSeconds: 3_600 };
    const initialProof = buildAccountProofBody(account, addr('99'));

    const route = buildPreparedCrossJurisdictionRoute({
      orderId: 'cross-counter-source-window',
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: addr('63'),
      source: {
        jurisdiction: jref(eth),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 100n,
      },
      target: {
        jurisdiction: jref(base),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 1,
        amount: 90n,
      },
      status: 'resting',
      createdAt: env.state.timestamp,
      updatedAt: env.state.timestamp,
    }, { runtimeSeed: env.runtimeSeed, now: env.state.timestamp });
    applyExactTestFill(route, 0x2345);
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    putTestAccountPull(account, route.sourcePull!.pullId, {
      pullId: route.sourcePull!.pullId,
      tokenId: route.sourcePull!.tokenId,
      amount: route.sourcePull!.signedAmount,
      fullHash: route.sourcePull!.fullHash,
      partialRoot: route.sourcePull!.partialRoot,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
      createdHeight: 1,
      createdTimestamp: env.state.timestamp,
    });
    const counterProof = buildAccountProofBody(account, addr('99'));
    expect(counterProof.proofBodyHash).not.toBe(initialProof.proofBodyHash);
    const counterProposerIsLeft = account.state.leftEntity.toLowerCase() === sourceUser.toLowerCase();
    account.counterpartyDisputeProofBodyHash = counterProof.proofBodyHash;
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = counterProposerIsLeft;
    account.counterpartyDisputeProofHanko = '0x1234';
    account.counterpartyDisputeHash = createDisputeProofHashWithNonce(
      account.state,
      counterProof.proofBodyHash,
      { chainId: eth.chainId!, depositoryAddress: eth.depositoryAddress! },
      2,
      counterProposerIsLeft,
    );

    const startSec = 1_700_000_000;
    const disputeStartedEvent: JurisdictionEvent = {
      type: 'DisputeStarted',
      data: {
        sender: sourceUser,
        counterentity: sourceHub,
        nonce: '1',
        proposerIsLeft: counterProposerIsLeft,
        proofbodyHash: initialProof.proofBodyHash,
        initialProofbody: initialProof.proofBodyStruct,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: ethers.ZeroHash,
        disputeTimeout: startSec + 90_000,
        disputeStartTimestamp: startSec,
        leftResponseSeconds: account.state.disputeConfig.leftResponseSeconds,
        rightResponseSeconds: account.state.disputeConfig.rightResponseSeconds,
        watchSeed: account.state.watchSeed,
      },
    };
    const signed = prepareJEventInput(env, sourceHub, sourceHubSigner, {
      blockNumber: 2,
      blockHash: secret('d1'),
      transactionHash: secret('d2'),
      events: [disputeStartedEvent],
      jurisdictionRef: jref(eth),
    });
    const stateBehindSentBatch = createEntityFrameCandidateState(state);
    stateBehindSentBatch.jBatchState = initJBatch();
    stateBehindSentBatch.jBatchState.status = 'sent';
    stateBehindSentBatch.jBatchState.sentBatch = {
      batch: createEmptyBatch(),
      batchHash: secret('d3'),
      encodedBatch: '0x',
      entityNonce: 1,
      firstSubmittedAt: env.state.timestamp,
      lastSubmittedAt: env.state.timestamp,
      submitAttempts: 1,
    };
    const result = await applyJEventRange(state, {
      from: sourceHubSigner,
      event: disputeStartedEvent,
      observedAt: env.state.timestamp,
      blockNumber: 2,
      blockHash: secret('d1'),
      transactionHash: secret('d2'),
      ...signed,
    }, env);

    expect(result.newState.jBatchState?.batch.counterDisputes).toHaveLength(1);
    expect(result.newState.jBatchState?.batch.hashLadderRegistrations).toEqual([
      expect.objectContaining({
        fullHash: route.sourcePull!.fullHash,
        partialRoot: route.sourcePull!.partialRoot,
      }),
    ]);

    const deferred = await applyJEventRange(stateBehindSentBatch, {
      from: sourceHubSigner,
      event: disputeStartedEvent,
      observedAt: env.state.timestamp,
      blockNumber: 2,
      blockHash: secret('d1'),
      transactionHash: secret('d2'),
      ...signed,
    }, env);
    expect(deferred.newState.jBatchState?.batch.counterDisputes).toHaveLength(1);
    expect(deferred.newState.jBatchState?.autoBroadcastDraft).toBe(true);
    const ackOutputs: EntityInput[] = [];
    await applyHankoBatchProcessedEvent({
      newState: deferred.newState,
      event: {
        type: 'HankoBatchProcessed',
        data: { entityId: sourceHub, batchHash: secret('d3'), nonce: 1 },
      },
      blockNumber: 3,
      outputs: ackOutputs,
    });
    expect(deferred.newState.jBatchState?.batch.hashLadderRegistrations).toHaveLength(1);
    expect(ackOutputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type)).toEqual([
      'j_broadcast',
    ]);

    // The Hub slept past T. The chain then accepts only the starter's body, or the proof a watchtower registered.
    const asleep = createEntityFrameCandidateState(state);
    asleep.timestamp = (startSec + 90_000) * 1_000;
    const missed = await applyJEventRange(asleep, {
      from: sourceHubSigner, event: disputeStartedEvent, observedAt: asleep.timestamp,
      blockNumber: 2, blockHash: secret('d1'), transactionHash: secret('d2'), ...signed,
    }, env);
    const { batch: exit } = missed.newState.jBatchState!;
    expect(exit.counterDisputes).toEqual([]);
    expect(exit.disputeFinalizations).toMatchObject([
      { finalNonce: 1, finalProofbody: initialProof.proofBodyStruct, sig: '0x', otherArguments: '0x' },
    ]);
    const exitOf = (nonce: number) => {
      const batch = structuredClone(exit);
      scrubOpsSupersededByObservedCounter(batch, sourceUser, nonce, counterProposerIsLeft, counterProof.proofBodyHash, false);
      return batch.disputeFinalizations.length;
    };
    expect([exitOf(1), exitOf(2)]).toEqual([1, 0]);

    // Our own start lost the race. It leaves the batch in flight, and the answer queued after it must still go out.
    const ownStart = createEntityFrameCandidateState(stateBehindSentBatch);
    ownStart.jBatchState!.sentBatch!.batch.disputeStarts.push({
      counterentity: sourceUser, nonce: 2, proposerIsLeft: counterProposerIsLeft, proofbodyHash: counterProof.proofBodyHash,
      initialProofbody: counterProof.proofBodyStruct, watchSeed: account.state.watchSeed, sig: '0x',
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ethers.ZeroHash,
    });
    const raced = await applyJEventRange(ownStart, {
      from: sourceHubSigner, event: disputeStartedEvent, observedAt: env.state.timestamp,
      blockNumber: 2, blockHash: secret('d1'), transactionHash: secret('d2'), ...signed,
    }, env);
    expect(raced.newState.jBatchState?.sentBatch).toBeUndefined();
    expect(raced.newState.jBatchState?.batch.counterDisputes).toHaveLength(1);
    expect(raced.outputs?.flatMap(output => output.entityTxs ?? []).map(tx => tx.type)).toContain('j_broadcast');

    // Before T only the answer goes out. The starter's older body is our last exit, never an early consent to it.
    const { newState: answered } = await handleJBroadcast(createEntityFrameCandidateState(result.newState), { type: 'j_broadcast', data: {} }, env);
    expect(answered.jBatchState?.sentBatch?.batch).toMatchObject({ counterDisputes: [{ counterNonce: 2 }], disputeFinalizations: [] });
    expect(answered.jBatchState?.batch.disputeFinalizations).toMatchObject([{ finalNonce: 1, submitNotBeforeTimestamp: startSec + 90_000 }]);

    // The answer registered in time, but its event arrives after T: the exit leaves, and the close is due at once.
    Object.assign(answered, { timestamp: (startSec + 90_050) * 1_000, crontabState: initCrontab() });
    const registeredEvent: JurisdictionEvent = {
      type: 'CounterDisputeRegistered',
      data: {
        sender: sourceHub, counterentity: sourceUser, nonce: 2, proposerIsLeft: counterProposerIsLeft,
        proofbodyHash: counterProof.proofBodyHash, counterProofbody: counterProof.proofBodyStruct,
      },
    };
    const registration = { blockNumber: 3, blockHash: secret('d4'), transactionHash: secret('d5') };
    const { newState: registered } = await applyJEventRange(answered, {
      from: sourceHubSigner, event: registeredEvent, observedAt: answered.timestamp, ...registration,
      ...prepareJEventInput(env, sourceHub, sourceHubSigner, { ...registration, events: [registeredEvent], jurisdictionRef: jref(eth) }),
    }, env);
    expect(registered.jBatchState?.batch.disputeFinalizations).toEqual([]);
    expect(registered.crontabState?.hooks.get(`dispute-deadline:${sourceUser.toLowerCase()}`)?.triggerAt)
      .toBe(registered.timestamp + 1);

    // From the dispute timeout the answer can only revert, so it must not hold back the reveal beside it.
    raced.newState.timestamp = (startSec + 90_000) * 1_000;
    const { newState: late } = await handleJBroadcast(createEntityFrameCandidateState(raced.newState), { type: 'j_broadcast', data: {} }, env);
    expect(late.jBatchState?.sentBatch?.batch.counterDisputes).toEqual([]);
    expect(late.jBatchState?.batch.counterDisputes).toEqual([]);
    expect(late.jBatchState?.sentBatch?.batch.hashLadderRegistrations).toHaveLength(1);
    // The answer never registered, so the only body the chain still takes is the starter's, and its exit waits here.
    expect(late.jBatchState?.batch.disputeFinalizations).toMatchObject([
      { finalNonce: 1, finalProofbody: initialProof.proofBodyStruct, sig: '0x' },
    ]);
  });

  // An Entity has one batch in flight at a time. The claim may neither change that batch nor stay behind it, and other
  // work that waited longer may not go before it, because only the claim has a deadline.
  test('a Source claim waits for the submitted batch, then leaves once and first, inside its window', async () => {
    const seed = 'claim-behind-batch';
    const startSec = 1_700_000_000;
    const windowEnd = startSec + RESPONSE_SECONDS;
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.state.timestamp = startSec * 1_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    installJurisdictions(env, eth, base);
    const [sourceUser, sourceHub, targetHub, targetUser] = [entity('61'), entity('62'), entity('63'), entity('64')] as const;
    const signer = registerTestSigner(env, seed, '1');
    let hub = makeState(sourceHub, signer, eth, sourceUser);
    hub.timestamp = env.state.timestamp;
    hub.reserves.set(1, 100n);
    addReplica(env, hub, signer);
    const leg = { tokenId: 1, amount: 100n };
    const route = buildPreparedCrossJurisdictionRoute({
      orderId: seed, sourceHubSignerId: signer, targetHubSignerId: addr('63'),
      source: { ...leg, jurisdiction: jref(eth), entityId: sourceUser, counterpartyEntityId: sourceHub },
      target: { ...leg, jurisdiction: jref(base), entityId: targetHub, counterpartyEntityId: targetUser },
      status: 'resting', createdAt: env.state.timestamp, updatedAt: env.state.timestamp,
    }, { runtimeSeed: seed, now: env.state.timestamp });
    applyExactTestFill(route, 0x2345);
    hub.crossJurisdictionSwaps?.set(route.orderId, route);
    const account = getTestAccountForWrite(hub, sourceUser);
    const clock = { leftResponseSeconds: 86_400, rightResponseSeconds: 3_600 };
    account.state.disputeConfig = clock;
    putTestCrossPull(account, route);
    const { proofBodyHash: proofbodyHash, proofBodyStruct } = buildAccountProofBody(account, addr('99'));

    /** What each broadcast submitted: how many claims and how many reserve transfers. */
    const submitted: [claims: number, transfers: number][] = [];
    const broadcast = async (): Promise<void> => {
      const { newState, jOutputs } = await handleJBroadcast(createEntityFrameCandidateState(hub), { type: 'j_broadcast', data: {} }, env);
      hub = newState;
      for (const jTx of (jOutputs ?? []).flatMap(({ jTxs }) => jTxs)) {
        if (jTx.type !== 'batch') continue;
        const { hashLadderRegistrations, reserveToReserve } = jTx.data.batch;
        submitted.push([hashLadderRegistrations.length, reserveToReserve.length]);
      }
    };
    const transfer = async (): Promise<void> => {
      const { newState, skippedError } = await applyEntityTx(env, hub, {
        type: 'r2r', data: { toEntityId: targetHub, tokenId: 1, amount: 5n },
      });
      expect(skippedError).toBeUndefined();
      hub = newState;
    };
    /** Returns how often the Hub asked itself for a broadcast. */
    const observe = async (blockNumber: number, atSec: number, ...events: [JurisdictionEvent, ...JurisdictionEvent[]]): Promise<number> => {
      hub.timestamp = atSec * 1_000;
      const { newState, outputs } = await applyJEventRange(hub, {
        from: signer, jurisdictionRef: jref(eth), event: events[0], events, observedAt: hub.timestamp,
        blockNumber, blockHash: secret(`a${blockNumber}`), transactionHash: secret(`b${blockNumber}`),
      }, env);
      hub = newState;
      return outputs.flatMap(output => output.entityTxs ?? []).filter(tx => tx.type === 'j_broadcast').length;
    };
    const processed = ({ jBatchState }: EntityState): JurisdictionEvent => {
      const { batchHash, entityNonce } = jBatchState!.sentBatch!;
      return { type: 'HankoBatchProcessed', data: { entityId: sourceHub, batchHash, nonce: entityNonce } };
    };

    await transfer();
    await broadcast();
    await transfer();
    const pending = structuredClone(hub.jBatchState!.sentBatch);
    await observe(2, startSec, { type: 'DisputeStarted', data: {
      sender: sourceUser, counterentity: sourceHub, nonce: '1', proposerIsLeft: true,
      proofbodyHash, initialProofbody: proofBodyStruct, watchSeed: account.state.watchSeed,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ethers.ZeroHash,
      disputeStartTimestamp: startSec, disputeTimeout: startSec + 90_000, ...clock,
    } });
    await expect(broadcast()).rejects.toThrow('SENT_BATCH_PENDING');
    expect(hub.jBatchState!.sentBatch).toEqual(pending!);
    const [claim, secondClaim] = hub.jBatchState!.batch.hashLadderRegistrations;
    expect(claim).toMatchObject({ fullHash: route.sourcePull!.fullHash, witness: { fillRatio: 0x2345 } });
    expect(secondClaim).toBeUndefined();
    expect(submitted).toEqual([[0, 1]]);

    // The batch is mined a minute before the window closes, and that event alone sends the claim.
    expect(await observe(3, windowEnd - 60, processed(hub))).toBe(1);
    await broadcast();
    expect(submitted).toEqual([[0, 1], [1, 0]]);
    expect(await observe(
      4, windowEnd - 30, registryRevealEvent(route.sourcePull!, claim!.witness, windowEnd - 30), processed(hub),
    )).toBe(1);
    await observe(5, windowEnd - 10, { type: 'CounterDisputeRegistered', data: {
      sender: sourceHub, counterentity: sourceUser, nonce: 2, proposerIsLeft: true,
      proofbodyHash, counterProofbody: proofBodyStruct,
    } });
    await broadcast();
    expect(submitted).toEqual([[0, 1], [1, 0], [0, 1]]);
    expect(hub.jBatchState!.batch.hashLadderRegistrations).toEqual([]);
  });

  test('DisputeFinalized sidecar args are rejected unless the signer binds the evidence hash', async () => {
    const env = createEmptyEnv('cross-dispute-finalized-unsigned-sidecar');
    env.scenarioMode = true;
    env.state.timestamp = 32_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('39');
    const sourceHub = entity('3a');
    const targetHub = entity('3b');
    const targetUser = entity('3c');
    const signer = registerTestSigner(env, 'cross-dispute-finalized-unsigned-sidecar', '1');
    const state = makeState(sourceUser, signer, eth, sourceHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-pull-finalize-unsigned-sidecar',
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    route.cumulativeFillRatio = 0x1234;
    state.crossJurisdictionSwaps?.set(route.orderId, route);

    const binary = buildCrossJurisdictionPullReveal(
      route,
      0x2222,
      deriveCrossJurisdictionPrivateSeed('test-seed', route),
    ).binary;
    const crossPullArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills)'],
      [{ swapFills: [] }],
    );
    const finalProofbody = buildAccountProofBody(state.accounts.get(sourceHub)!, '').proofBodyStruct;
    const disputeFinalizationEvidence = [
      {
        sender: sourceHub,
        counterentity: sourceUser,
        initialNonce: '1',
        initialProofbodyHash: secret('aa'),
        finalProofbodyHash: secret('ab'),
        leftArguments: ethers.AbiCoder.defaultAbiCoder().encode(['bytes[]'], [[crossPullArgs]]),
        rightArguments: '0x',
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        revealedSecrets: [],
      },
    ];
    const finalizedEvent: JurisdictionEvent = {
      type: 'DisputeFinalized',
      data: {
        sender: sourceHub,
        counterentity: sourceUser,
        initialNonce: '1',
        initialProofbodyHash: secret('aa'),
        finalProofbodyHash: secret('ab'),
        finalizationEvidenceHash: secret('ad'),
        finalProofbody,
      },
    };
    const signedWithoutEvidence = prepareJEventInput(env, sourceUser, signer, {
      blockNumber: 4,
      blockHash: secret('ac'),
      transactionHash: secret('ad'),
      events: [finalizedEvent],
      jurisdictionRef: jref(eth),
    });

    const unsignedEvidenceRange = buildJEventRangeData(
      state,
      {
        from: signer,
        event: finalizedEvent,
        observedAt: env.state.timestamp,
        blockNumber: 4,
        blockHash: secret('ac'),
        transactionHash: secret('ad'),
        ...signedWithoutEvidence,
      },
      env,
    );
    unsignedEvidenceRange.blocks[0]!.disputeFinalizationEvidence = disputeFinalizationEvidence;

    await expect(
      applyEntityTx(env, state, {
        type: 'j_event',
        data: unsignedEvidenceRange,
      }),
    ).rejects.toThrow('J_RANGE_EVIDENCE_HASH_MISMATCH');
  });

  test('dispute arguments never carry pull evidence', () => {
    const env = createEmptyEnv('cross-no-pull-args');
    env.state.timestamp = 39_000;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('31');
    const sourceHub = entity('32');
    const sourceSigner = addr('60');
    const state = makeState(sourceUser, sourceSigner, eth, sourceHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-no-pull-args',
        sourceSignerId: sourceSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(makeJurisdiction('Base', 8453, '21', '22')),
          entityId: entity('33'),
          counterpartyEntityId: entity('34'),
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      {
        runtimeSeed: 'route-seed-cross-no-pull-args',
        now: env.state.timestamp,
      },
    );
    const account = getTestAccountForWrite(state, sourceHub);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        route.sourcePull!.pullId,
        {
          pullId: route.sourcePull!.pullId,
          tokenId: route.sourcePull!.tokenId,
          amount: route.sourcePull!.signedAmount,
          fullHash: route.sourcePull!.fullHash,
          partialRoot: route.sourcePull!.partialRoot,
          crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
          createdHeight: 1,
          createdTimestamp: env.state.timestamp,
        },
      ],
    ]);
    const proof = buildAccountProofBody(account, addr('99'));
    // The signed proof keeps the pull (it is account state), and the dispute
    // arguments for it carry nothing: pulls settle from the on-chain registry.
    expect(proof.runtimeProofBody.transformers[0]?.batch.pulls).toHaveLength(1);
    const built = buildDisputeArgumentsFromState(account);
    expect(built.leftArguments).toBe('0x');
    expect(built.rightArguments).toBe('0x');
  });

});
