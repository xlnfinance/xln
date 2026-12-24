/** TypeScript production-reducer oracle for Entity control/governance semantics. */
import { createHash } from 'node:crypto';
import { AbiCoder, zeroPadValue } from 'ethers';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../core/account/crypto';
import { computeEntityAccountValueHash, computeEntityConsensusSectionDigestsCold, computeCanonicalEntityConsensusStateHashCold } from '../../../core/entity/consensus/state-root';
import { readEntityFrameEvents, clearEntityFrameEvents } from '../../../core/entity/frame-events';
import { initCrontab } from '../../../core/entity/scheduler';
import { PersistentEntityAccountMap } from '../../../core/entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../core/entity/state/persistent-collection-map';
import { applyEntityTx } from '../../../core/entity/tx/apply';
import type { EntityRuntimeContext } from '../../../core/entity/runtime-context';
import type { ConsensusConfig, EntityState } from '../../../core/entity/types';
import type { EntityTx } from '../../../core/types/entity-tx';
import { safeStringify } from '../../../core/protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../core/protocol/serialization/binary-codec';
import { hashBoard, encodeBoard } from '../../../core/entity/factory';
import { getFrameAuthorityState } from '../../../core/entity/consensus/authority/board-activation';
import { FailureDispositionError } from '../../../core/protocol/errors/failure-taxonomy';
import type { JurisdictionEvent } from '../../../core/types/jurisdiction-events';
import { buildSignedEntityCommand, assertSignedEntityCommand, advanceEntityCommandNonce } from '../../../core/entity/command';
import { createEmptyEnv } from '../../../core/runtime';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../core/jurisdiction/machine/board-registry';
import type { RuntimeReplica } from '../../../core/runtime/types';

const ENTITY = `0x${'11'.repeat(32)}`;
const QUOTE = `0x${'22'.repeat(32)}`;
const OBSERVERS = [`0x${'33'.repeat(20)}`, `0x${'44'.repeat(20)}`];
const JURISDICTION = {
  name: 'EntityControlFixture',
  address: 'rpc://entity-control-fixture',
  chainId: 31_337,
  blockTimeMs: 1_000,
  depositoryAddress: `0x${'88'.repeat(20)}`,
  entityRegistryAddress: `0x${'99'.repeat(20)}`,
};

const digest = (value: unknown): string =>
  `0x${createHash('sha256').update(encodeCanonicalConsensusBytes(value)).digest('hex')}`;

const env = (config?: ConsensusConfig): EntityRuntimeContext => {
  const runtimeSeed = 'entity-control-semantic-fixture';
  const context: EntityRuntimeContext = {
    state: { eReplicas: new Map(), jReplicas: new Map(), height: 0, timestamp: 2_000 },
    runtimeSeed,
    activeJurisdiction: JURISDICTION.name,
    infrastructure: { certifiedBoardNodes: new Map() },
    error: () => undefined,
    info: () => undefined,
  };
  context.state.jReplicas.set(JURISDICTION.name, {
    name: JURISDICTION.name,
    chainId: JURISDICTION.chainId,
    rpcs: [JURISDICTION.address],
    contracts: {
      depository: JURISDICTION.depositoryAddress,
      entityRegistry: JURISDICTION.entityRegistryAddress,
    },
    blockTimeMs: JURISDICTION.blockTimeMs,
  } as never);
  for (const signer of config?.validators ?? []) {
    if (!/^0x[0-9a-f]{40}$/.test(signer)) continue;
    const label = signer === config?.validators[0] ? 'alice' : 'bob';
    registerSignerKey(context, signer, deriveSignerKeySync(runtimeSeed, label));
  }
  return context;
};

const baseState = (config?: ConsensusConfig): EntityState => ({
  entityId: ENTITY,
  entityEncryptionPublicKey: `0x${'55'.repeat(32)}`,
  height: 0,
  timestamp: 2_000,
  nonces: new Map(),
  proposals: new Map(),
  config: config ?? {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [ENTITY],
    shares: { [ENTITY]: 1n },
    jurisdiction: JURISDICTION,
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(ENTITY, computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  profile: { name: 'entity-kernel-fixture', isHub: true, avatar: '', bio: '', website: '' },
  paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
  crontabState: initCrontab(),
  hubRebalanceConfig: {
    matchingStrategy: 'amount',
    policyVersion: 1,
    routingFeePPM: 1,
    baseFee: 0n,
    swapTakerFeeBps: 1,
    rebalanceLiquidityFeeBps: 1n,
  },
});

const projectState = (state: EntityState) => ({
  root: computeCanonicalEntityConsensusStateHashCold(state),
  sections: computeEntityConsensusSectionDigestsCold(state),
});

const changedSections = (
  before: ReturnType<typeof projectState>,
  after: ReturnType<typeof projectState>,
): string[] => {
  const beforeByField = new Map(before.sections.map(({ field, digest }) => [field, digest]));
  return after.sections
    .filter(({ field, digest }) => beforeByField.get(field) !== digest)
    .map(({ field }) => field);
};

const setup = (state: EntityState) => ({
  entityId: state.entityId,
  config: state.config,
  timestamp: state.timestamp,
});

const canonicalJson = (value: unknown): unknown => JSON.parse(safeStringify(value));

const applyCase = async (
  name: string,
  tx: EntityTx,
  state = baseState(),
  context = env(state.config),
  options: Parameters<typeof applyEntityTx>[3] = { mutableFrameState: true },
) => {
  clearEntityFrameEvents(state);
  const before = projectState(state);
  const stateSetup = setup(state);
  const result = await applyEntityTx(context, state, tx, options);
  const after = projectState(result.newState);
  const evidence = {
    events: readEntityFrameEvents(result.newState),
    outputs: result.outputs,
    jOutputs: result.jOutputs ?? [],
    hashesToSign: result.hashesToSign ?? [],
    candidateEffects: result.candidateEffects,
    approvedEntityTxs: result.approvedEntityTxs ?? [],
  };
  return canonicalJson({
    name,
    tx,
    setup: stateSetup,
    before,
    after,
    changedSections: changedSections(before, after),
    evidence,
    evidenceDigest: digest(evidence),
  });
};

const simpleCases = async () => Promise.all([
  applyCase('chat', { type: 'chat', data: { from: ' Alice ', message: 'hello' } }),
  applyCase('chatMessage', { type: 'chatMessage', data: { message: 'ready', timestamp: 2_000 } }),
  applyCase('profile-update', { type: 'profile-update', data: { profile: {
    entityId: ENTITY, name: '  Example  ', entityKind: 'company', sectors: ['finance'],
    avatar: 'avatar', bio: 'bio', website: 'https://example.test',
  } } }),
  applyCase('initOrderbookExt', { type: 'initOrderbookExt', data: {
    name: 'H1',
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: QUOTE,
    minTradeSize: 10n,
  } }),
  applyCase('setHubConfig', { type: 'setHubConfig', data: {
    hubName: 'H1', matchingStrategy: 'fee', policyVersion: 2, routingFeePPM: 7,
    baseFee: 3n, swapTakerFeeBps: 9, disputeAutoFinalizeMode: 'ignore',
    minCollateralThreshold: 11n, rebalanceLiquidityFeeBps: 13n, rebalanceTimeoutMs: 17_000,
  } }),
  applyCase('setObservers', { type: 'setObservers', data: { observers: OBSERVERS } }),
  applyCase('removeObservers', { type: 'setObservers', data: { observers: [] } }, { ...baseState(), observers: OBSERVERS }),
  applyCase('mintReserves', { type: 'mintReserves', data: { tokenId: 7, amount: 19n } }),
]);

const proposalCases = async () => {
  const runtimeSeed = 'entity-control-semantic-fixture';
  const alice = deriveSignerAddressSync(runtimeSeed, 'alice').toLowerCase();
  const bob = deriveSignerAddressSync(runtimeSeed, 'bob').toLowerCase();
  const config: ConsensusConfig = {
    mode: 'proposer-based', threshold: 2n, validators: [alice, bob], shares: { [alice]: 1n, [bob]: 1n },
  };
  const makeState = () => {
    const state = baseState(config);
    state.entityId = hashBoard(encodeBoard(config));
    state.accounts = PersistentEntityAccountMap.empty(state.entityId, computeEntityAccountValueHash);
    return state;
  };
  const context = env(config);
  const propose: EntityTx = { type: 'propose', data: {
    proposer: alice,
    action: { type: 'collective_message', data: { message: 'ship' } },
  } };
  const proposed = await applyCase('propose', propose, makeState(), context);
  const applied = await applyEntityTx(context, makeState(), propose, { mutableFrameState: true });
  const proposalId = [...applied.newState.proposals.keys()][0];
  if (!proposalId) throw new Error('ENTITY_CONTROL_FIXTURE_PROPOSAL_MISSING');
  const voted = await applyCase('vote', {
    type: 'vote', data: { proposalId, voter: bob, choice: 'yes', comment: 'ok' },
  }, applied.newState, context);
  return [proposed, voted];
};

const entityCommandCase = async () => {
  const runtimeSeed = 'entity-control-semantic-fixture';
  const signer = deriveSignerAddressSync(runtimeSeed, 'alice').toLowerCase();
  const config: ConsensusConfig = {
    mode: 'proposer-based', threshold: 1n, validators: [signer], shares: { [signer]: 1n },
  };
  const state = baseState(config);
  state.entityId = hashBoard(encodeBoard(config));
  state.accounts = PersistentEntityAccountMap.empty(state.entityId, computeEntityAccountValueHash);
  const context = env(config);
  const inner: EntityTx = { type: 'chat', data: { from: signer, message: 'signed' } };
  const command = buildSignedEntityCommand(context, state, signer, [inner]);
  const before = projectState(state);
  const authorized = assertSignedEntityCommand(context, state, command);
  const applied = await applyEntityTx(context, state, authorized.txs[0]!, { mutableFrameState: true });
  const afterState = advanceEntityCommandNonce(applied.newState, authorized);
  const evidence = { events: readEntityFrameEvents(afterState), commandHash: command.txsHash };
  return canonicalJson({
    name: 'entityCommand', tx: { type: 'entityCommand', data: command }, setup: setup(state), before,
    after: projectState(afterState), changedSections: changedSections(before, projectState(afterState)),
    evidence, evidenceDigest: digest(evidence),
  });
};

const numberedEntityId = (value: bigint): string => `0x${value.toString(16).padStart(64, '0')}`;
const blockHash = (byte: string): string => `0x${byte.repeat(32)}`;
const PROPOSED_SIGNER = `0x${'7a'.repeat(20)}`;
const PROPOSED_BOARD = { threshold: 1n, validators: [PROPOSED_SIGNER], shares: { [PROPOSED_SIGNER]: 1n } };

const applyBoardEvent = (
  context: RuntimeReplica,
  state: EntityState,
  event: Parameters<typeof applyCertifiedBoardRegistryEvent>[3],
) => {
  const applied = applyCertifiedBoardRegistryEvent(
    state.certifiedBoardState,
    getCertifiedBoardNodeStore(context),
    JURISDICTION,
    event,
  );
  cacheCertifiedBoardNodes(context, applied.newNodes);
  state.certifiedBoardState = applied.state;
};

const providerSetup = (label: string) => {
  const context = createEmptyEnv(`entity-control-provider:${label}`);
  context.state.timestamp = 2_000;
  context.activeJurisdiction = JURISDICTION.name;
  const signer = deriveSignerAddressSync(context.runtimeSeed!, 'validator').toLowerCase();
  registerSignerKey(context, signer, deriveSignerKeySync(context.runtimeSeed!, 'validator'));
  context.runtimeId = signer;
  const config: ConsensusConfig = {
    mode: 'proposer-based', threshold: 1n, validators: [signer], shares: { [signer]: 1n },
    jurisdiction: JURISDICTION,
  };
  const state = baseState(config);
  state.entityId = numberedEntityId(2n);
  state.accounts = PersistentEntityAccountMap.empty(state.entityId, computeEntityAccountValueHash);
  const boardHash = hashBoard(encodeBoard(config, context));
  applyBoardEvent(context, state, {
    type: 'FoundationBootstrapped',
    data: { recipient: signer, boardHash, controlTokenId: '2', dividendTokenId: '3' },
    blockNumber: 1, blockHash: blockHash('11'), transactionHash: blockHash('21'), logIndex: 0,
  });
  applyBoardEvent(context, state, {
    type: 'EntityRegistered',
    data: { entityId: state.entityId, entityNumber: '2', boardHash },
    blockNumber: 2, blockHash: blockHash('12'), transactionHash: blockHash('22'), logIndex: 0,
  });
  context.state.jReplicas.set(JURISDICTION.name, {
    name: JURISDICTION.name,
    chainId: JURISDICTION.chainId,
    contracts: { depository: JURISDICTION.depositoryAddress, entityRegistry: JURISDICTION.entityRegistryAddress },
  } as never);
  return { context, state, signer };
};

const installProviderTarget = (fixture: ReturnType<typeof providerSetup>) => {
  const targetEntityId = numberedEntityId(3n);
  const initialBoardHash = hashBoard(encodeBoard(fixture.state.config, fixture.context));
  applyBoardEvent(fixture.context, fixture.state, {
    type: 'EntityRegistered',
    data: { entityId: targetEntityId, entityNumber: '3', boardHash: initialBoardHash },
    blockNumber: 3, blockHash: blockHash('13'), transactionHash: blockHash('23'), logIndex: 0,
  });
  applyBoardEvent(fixture.context, fixture.state, {
    type: 'BoardActivated',
    data: { entityId: targetEntityId, previousBoardHash: initialBoardHash,
      newBoardHash: blockHash('55'), previousBoardValidUntil: '1700604800', boardEpoch: '1', encodedBoard: '0x' },
    blockNumber: 4, blockHash: blockHash('14'), transactionHash: blockHash('24'), logIndex: 0,
  });
  return targetEntityId;
};

const providerCases = async () => {
  const transfer = providerSetup('transfer');
  const release = providerSetup('release');
  const cancel = providerSetup('cancel');
  const pending = await applyEntityTx(cancel.context, cancel.state, {
    type: 'entityRegistryTransfer', data: { to: `0x${'b1'.repeat(20)}`, tokenId: 7n, amount: 11n },
  }, { mutableFrameState: true });
  const pendingHash = pending.newState.entityRegistryActionState?.pending?.actionHash;
  if (!pendingHash) throw new Error('ENTITY_CONTROL_FIXTURE_PENDING_ACTION_MISSING');
  const propose = providerSetup('propose-board');
  const proposeTarget = installProviderTarget(propose);
  const replace = providerSetup('propose-own-board');
  const activate = providerSetup('activate-board');
  const activateTarget = installProviderTarget(activate);
  return Promise.all([
    applyCase('entityRegistryTransfer', {
      type: 'entityRegistryTransfer', data: { to: `0x${'b1'.repeat(20)}`, tokenId: 7n, amount: 11n },
    }, transfer.state, transfer.context),
    applyCase('entityRegistryReleaseControlShares', {
      type: 'entityRegistryReleaseControlShares', data: {
        recipientAddress: `0x${'b2'.repeat(20)}`, controlAmount: 5n, dividendAmount: 7n, purpose: 'fixture',
      },
    }, release.state, release.context),
    applyCase('entityRegistryCancelAction', {
      type: 'entityRegistryCancelAction', data: { actionHash: pendingHash },
    }, pending.newState, cancel.context),
    applyCase('entityRegistryProposeControlBoard', {
      type: 'entityRegistryProposeControlBoard', data: {
        targetEntityId: proposeTarget, board: PROPOSED_BOARD, actionNonce: 7n, authority: 'control',
      },
    }, propose.state, propose.context),
    applyCase('proposeOwnBoard', {
      type: 'entityRegistryProposeControlBoard', data: {
        targetEntityId: replace.state.entityId, board: PROPOSED_BOARD, actionNonce: 1n, authority: 'board',
      },
    }, replace.state, replace.context),
    applyCase('entityRegistryActivateBoard', {
      type: 'entityRegistryActivateBoard', data: { targetEntityId: activateTarget },
    }, activate.state, activate.context),
  ]);
};

/** The authority of the frame that finalizes these activations, or the code of its typed reject. */
const activationCases = () => {
  const seat = (label: string): string =>
    deriveSignerAddressSync('entity-control-semantic-fixture', label).toLowerCase();
  const board = (threshold: bigint, labels: string): ConsensusConfig => ({
    mode: 'proposer-based',
    threshold,
    validators: [...labels].map(seat),
    shares: Object.fromEntries([...labels].map(label => [seat(label), 1n])),
    jurisdiction: JURISDICTION,
  });
  const entityId = numberedEntityId(2n);
  const activated = (previous: string, encodedBoard: string, blockNumber: number, target = entityId): JurisdictionEvent => ({
    type: 'BoardActivated',
    data: {
      entityId: target,
      previousBoardHash: previous,
      newBoardHash: hashBoard(encodedBoard).toLowerCase(),
      previousBoardValidUntil: '1700604800',
      boardEpoch: String(blockNumber - 2),
      encodedBoard,
    },
    blockNumber, blockHash: blockHash('15'), transactionHash: blockHash('25'), logIndex: 0,
  });
  const foreign = (member: string, delay: number): string => AbiCoder.defaultAbiCoder().encode(
    ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'],
    [[1, [member], [1], delay, 0, 0]],
  );
  const run = (name: string, current: ConsensusConfig, events: JurisdictionEvent[]) => {
    const state = { ...baseState(current), entityId };
    const blocks = events.map(event => ({ blockNumber: event.blockNumber, blockHash: event.blockHash, events: [event] }));
    const outcome = (() => {
      try {
        const next = getFrameAuthorityState(env(), state, [{ type: 'j_event', data: { blocks } } as unknown as EntityTx]);
        return {
          config: next.config,
          sections: computeEntityConsensusSectionDigestsCold(next)
            .filter(({ field }) => field === 'config' || field === 'leaderState'),
        };
      } catch (error) {
        if (!(error instanceof FailureDispositionError)) throw error;
        return { error: error.code };
      }
    })();
    return canonicalJson({ name, setup: { entityId, config: current }, events, outcome });
  };
  const hashOf = (config: ConsensusConfig): string => hashBoard(encodeBoard(config)).toLowerCase();
  const one = board(1n, 'a');
  const both = board(2n, 'bc');
  const middle = board(1n, 'b');
  const replacement = activated(hashOf(one), encodeBoard(both), 3);
  if (replacement.type !== 'BoardActivated') throw new Error('ENTITY_CONTROL_FIXTURE_ACTIVATION_MISSING');
  return [
    run('one seat', one, [activated(hashOf(one), encodeBoard(middle), 3)]),
    run('two of two', board(2n, 'ab'), [activated(hashOf(board(2n, 'ab')), encodeBoard(board(2n, 'cd')), 3)]),
    run('two of three', board(2n, 'abc'), [activated(hashOf(board(2n, 'abc')), encodeBoard(board(2n, 'ade')), 3)]),
    run('two activations', one, [
      activated(hashOf(one), encodeBoard(middle), 3), activated(hashOf(middle), encodeBoard(both), 4),
    ]),
    run('back to the current board', one, [
      activated(hashOf(one), encodeBoard(middle), 3), activated(hashOf(middle), encodeBoard(one), 4),
    ]),
    run('another company', one, [activated(hashOf(one), encodeBoard(middle), 3, numberedEntityId(3n))]),
    run('broken chain', one, [activated(hashOf(both), encodeBoard(middle), 3)]),
    run('other bytes', one, [{ ...replacement, data: { ...replacement.data, encodedBoard: encodeBoard(middle) } }]),
    run('company as a member', one, [activated(hashOf(one), foreign(numberedEntityId(5n), 0), 3)]),
    run('word as a member', one, [activated(hashOf(one), foreign(blockHash('c3'), 0), 3)]),
    run('delayed board', one, [activated(hashOf(one), foreign(zeroPadValue(seat('b'), 32), 60), 3)]),
  ];
};

const fixture = {
  version: 1,
  canonicalSource: 'TypeScript production Entity control reducers',
  cases: [
    ...await simpleCases(),
    ...await proposalCases(),
    await entityCommandCase(),
    ...await providerCases(),
  ],
  activations: activationCases(),
};

await Bun.write(new URL('./group-b-v1.json', import.meta.url), `${safeStringify(fixture, 2)}\n`);
