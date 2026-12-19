import { expect, test } from 'bun:test';
import { hexlify, ZeroHash } from 'ethers';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { proposeAccountFrame } from '../../../account/consensus';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { attachHankoWitnessesToState, type HankoWitnessEntry } from '../../../entity/consensus/input/hanko-witness';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { generateLazyEntityId } from '../../../entity/factory';
import { handleCrossJurisdictionForceSiblingDisputeEntityTx as force } from '../../../entity/tx/handlers/cross-j/force-sibling-dispute';
import { handleDisputeStart, handlePrepareDispute } from '../../../entity/tx/handlers/dispute';
import { requiresPeerPullStart } from '../../../entity/tx/handlers/dispute/pending-pull';
import { collectDisputeEvidenceReadinessIssues } from '../../../entity/tx/handlers/dispute/shared';
import { buildCrossJurisdictionPullBinding, buildPreparedCrossJurisdictionRoute } from '../../../extensions/cross-j';
import { signEntityHashes } from '../../../hanko/signing';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import { decodeValidatedBuffer, encodeBuffer } from '../../../storage/codec/codec';
import {
  hydrateEntityStateFromStorage,
  projectPortableAccountDoc,
  projectEntityCoreDoc,
} from '../../../storage/read/projections';
import { validateStorageAccountDocValue } from '../../../storage/schema/authoritative-schema';
import { applyJEventRange } from '../../helpers/j-history';
import {
  addReplica,
  addr,
  entity,
  getTestAccountForWrite,
  installJurisdictions,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  registerTestSigner,
} from '../../helpers/cross-j';

const seed = 'pending-sibling-dispute';
const source = makeJurisdiction('source', 31337, '11', '12');
const target = makeJurisdiction('target', 31338, '21', '22');
const clock = { leftResponseSeconds: 10, rightResponseSeconds: 10 };
const now = 10_000;

function setup() {
  const env = createEmptyEnv(seed);
  env.state.timestamp = now;
  installJurisdictions(env, source, target);
  const hubSigner = registerTestSigner(env, seed, 'hub');
  const userSigner = registerTestSigner(env, seed, 'user');
  const hub = generateLazyEntityId([hubSigner], 1n).toLowerCase();
  const user = generateLazyEntityId([userSigner], 1n).toLowerCase();
  const state = makeState(hub, hubSigner, target, user);
  state.timestamp = now;
  addReplica(env, state, hubSigner);
  const prepared = buildPreparedCrossJurisdictionRoute(
    {
      orderId: 'pending-sibling',
      status: 'resting',
      makerEntityId: entity('01'),
      hubEntityId: entity('02'),
      sourceSignerId: addr('31'),
      sourceHubSignerId: addr('32'),
      targetSignerId: userSigner,
      targetHubSignerId: hubSigner,
      sourceDisputeConfig: clock,
      targetDisputeConfig: clock,
      source: {
        jurisdiction: jref(source),
        entityId: entity('01'),
        counterpartyEntityId: entity('02'),
        tokenId: 1,
        amount: 100n,
      },
      target: { jurisdiction: jref(target), entityId: hub, counterpartyEntityId: user, tokenId: 1, amount: 90n },
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000,
    },
    { runtimeSeed: seed, now },
  );
  const route = { ...prepared, status: 'resting' as const };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const account = getTestAccountForWrite(state, user);
  return { env, state, account, route, hub, user, hubSigner, userSigner };
}

async function opening() {
  const { env, state, account, route, hub, user, hubSigner, userSigner } = setup();
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account);
  const hash = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, 1, false);
  account.counterpartyDisputeProofNonce = 1;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proofBodyHash;
  account.counterpartyDisputeHash = hash;
  const [signature] = await signEntityHashes(env, user, userSigner, [hash]);
  if (!signature) throw new Error('PEER_PROOF_REQUIRED');
  account.counterpartyDisputeProofHanko = signature;
  account.proofHeader.nextProofNonce = 2;
  const pull = route.targetPull!;
  account.mempool = [
    {
      type: 'cross_pull_lock',
      data: {
        pullId: pull.pullId,
        tokenId: pull.tokenId,
        amount: pull.signedAmount,
        deadline: pull.deadline,
        fullHash: pull.fullHash,
        partialRoot: pull.partialRoot,
        crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
        crossJurisdictionRoute: route,
      },
    },
  ];
  const proposal = await proposeAccountFrame(createAccountConsensusContext(env), account, now, 0);
  if (!proposal.ok || proposal.outcome !== 'proposed') throw new Error('PENDING_PULL_PROPOSAL_REQUIRED');
  const hashes = proposal.hashesToSign!;
  const signatures = await signEntityHashes(
    env,
    hub,
    hubSigner,
    hashes.map(row => row.hash),
  );
  const witness = new Map<string, HankoWitnessEntry>();
  for (const [i, row] of hashes.entries()) {
    if (row.type !== 'accountFrame' && row.type !== 'dispute') throw new Error('UNEXPECTED_HANKO');
    witness.set(row.hash, { type: row.type, hanko: signatures[i]!, entityHeight: 1, createdAt: now });
  }
  attachHankoWitnessesToState(state, witness, 1, [user]);
  const request = {
    type: 'crossJurisdictionForceSiblingDispute' as const,
    data: { routeId: route.orderId, observedCounterpartyEntityId: route.source.entityId, observedAt: now },
  };
  return { env, state, user, request, account, route };
}

test('a Hub with an unacknowledged Pull freezes across recovery and cannot start from the old peer proof', async () => {
  const { env, state, user, request, account } = await opening();
  const first = await force(env, state, request);
  const frozen = first.newState.accounts.get(user)!;
  expect(frozen.status).toBe('dispute_preparing');
  expect(frozen.pendingFrame).toBeUndefined();
  expect(account.pendingFrame).toBeDefined();
  expect(first.outputs).toEqual([]);
  expect(collectDisputeEvidenceReadinessIssues(frozen, now)).toEqual(['awaitingPeerDisputeStart']);
  const restored = recover(first.newState, user);
  expect(computeEntityAccountValueHash(restored.accounts.get(user)!)).toBe(computeEntityAccountValueHash(frozen));
  const second = await force(env, restored, request);
  const retry = await handleDisputeStart(
    second.newState,
    { type: 'disputeStart', data: { counterpartyEntityId: user } },
    env,
  );
  expect(retry.newState.jBatchState?.batch.disputeStarts).toHaveLength(0);
  expect(retry.outputs).toEqual([]);
  expect(collectDisputeEvidenceReadinessIssues(retry.newState.accounts.get(user)!, now)).toEqual([
    'awaitingPeerDisputeStart',
  ]);
});

function recover(state: ReturnType<typeof setup>['state'], user: string) {
  const frozen = state.accounts.get(user)!;
  const recovered = decodeValidatedBuffer(
    encodeBuffer(projectPortableAccountDoc(frozen)),
    validateStorageAccountDocValue,
  );
  const restored = hydrateEntityStateFromStorage({
    core: projectEntityCoreDoc(state),
    accounts: new Map([[user, recovered]]),
    books: new Map(),
  });
  return restored;
}

test('preparing the same Account without a route id cannot bypass its pending Pull', async () => {
  const { env, state, user } = await opening();
  const result = await handlePrepareDispute(
    state,
    { type: 'prepareDispute', data: { counterpartyEntityId: user } },
    env,
  );
  expect(result.newState.jBatchState?.batch.disputeStarts ?? []).toHaveLength(0);
  expect(result.newState.accounts.get(user)?.disputePrepare?.startIntent?.awaitingPeerStart).toBe(true);
});

test('only the exact order can bind a sibling wait and the wait is committed by the Entity', async () => {
  const { env, state, account, request, user } = await opening();
  expect(await requiresPeerPullStart(env, state, account, user, 'different-order')).toBe(false);
  const result = await force(env, state, request);
  const frozen = result.newState.accounts.get(user)!;
  const committed = computeEntityAccountValueHash(frozen);
  const { awaitingPeerStart, ...startIntent } = frozen.disputePrepare!.startIntent!;
  expect(awaitingPeerStart).toBe(true);
  const stripped = { ...frozen, disputePrepare: { ...frozen.disputePrepare!, startIntent } };
  expect(computeEntityAccountValueHash(stripped)).not.toBe(committed);
});

test('a different Pull amount cannot put the Hub into a peer wait', async () => {
  const { env, state, request, route } = await opening();
  route.targetPull!.signedAmount += 1n;
  await expect(force(env, state, request)).rejects.toThrow('DISPUTE_PENDING_PULL_MISMATCH');
});

test('a different dispute nonce cannot put the Hub into a peer wait', async () => {
  const { env, state, request, account } = await opening();
  account.pendingAccountInput!.proposal.disputeHanko!.proofNonce += 1;
  await expect(force(env, state, request)).rejects.toThrow('DISPUTE_PENDING_PROOF_MISMATCH');
});

test('a dispute signature cannot stand in for the pending frame signature', async () => {
  const { env, state, request, account } = await opening();
  const proposal = account.pendingAccountInput!.proposal;
  const hanko = proposal.disputeHanko!.hanko;
  if (!hanko) throw new Error('LOCAL_PROOF_REQUIRED');
  proposal.frameHanko = hanko;
  await expect(force(env, state, request)).rejects.toThrow('DISPUTE_PENDING_HANKO_INVALID');
});

for (const exact of [true, false])
  test(`a certified peer start consumes the wait and retains only a matching exit (exact=${exact})`, async () => {
    const { env, state, request, account, user } = await opening();
    const proposal = account.pendingAccountInput!.proposal;
    const proof = proposal.disputeHanko!;
    const local = makeAccount(state.entityId, user, { chainId: 31338, depositoryAddress: addr('21') });
    const applied = await applyAccountTxToMutableReplica(
      local,
      proposal.frame.accountTxs[0]!,
      state.entityId === account.state.leftEntity,
      now,
      0,
    );
    expect(applied.ok).toBe(true);
    const { proofBodyStruct: body, proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, local);
    expect(proofBodyHash).toBe(proof.proofBodyHash);
    const first = await force(env, state, request);
    const event = {
      type: 'DisputeStarted' as const,
      data: {
        sender: user,
        counterentity: state.entityId,
        nonce: String(proof.proofNonce + (exact ? 0 : 1)),
        proposerIsLeft: proof.proposerIsLeft,
        proofbodyHash: proofBodyHash,
        initialProofbody: body,
        watchSeed: hexlify(body.watchSeed),
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ZeroHash,
        disputeStartTimestamp: 100,
        disputeTimeout: 100 + Number(body.leftResponseSeconds) + Number(body.rightResponseSeconds),
        leftResponseSeconds: Number(body.leftResponseSeconds),
        rightResponseSeconds: Number(body.rightResponseSeconds),
      },
    };
    const result = await applyJEventRange(
      recover(first.newState, user),
      {
        from: state.config.validators[0]!,
        jurisdictionRef: target.name,
        event,
        observedAt: now,
        blockNumber: 1,
        blockHash: entity('ab'),
      },
      env,
    );
    const observed = result.newState.accounts.get(user)!;
    expect(observed.disputePrepare).toBeUndefined();
    expect(observed.activeDispute?.observedOnChain).toBe(true);
    expect(observed.activeDispute?.initialProofbodyHash).toBe(proofBodyHash);
    expect(result.newState.jBatchState?.batch.disputeStarts ?? []).toHaveLength(0);
    const exits = result.newState.jBatchState?.batch.disputeFinalizations ?? [];
    expect(exits).toHaveLength(exact ? 1 : 0);
    if (exact) expect(exits[0]!.initialProofbodyHash).toBe(proofBodyHash);
  });
