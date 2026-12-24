import { SigningKey, computeAddress } from 'ethers';

import { deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { applyEntityInput } from '../../../entity/consensus';
import { getMemberSyncDueAt } from '../../../entity/consensus/authority/member-sync';
import { encodeBoard, generateNumberedEntityId, hashBoard } from '../../../entity/factory';
import { commitEntityFrameCandidateState } from '../../../entity/state-clone';
import type { ConsensusConfig, EntityOutput, EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import { markLocalJAuthorityRuntimeTx } from '../../../jurisdiction/machine/registration-evidence';
import { buildJHistoryRangeRuntimeInput } from '../../../jurisdiction/adapter/events/history-ingress';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../jurisdiction/machine/board-registry';
import { canonicalJurisdictionEventsHash, getJEventJurisdictionRef } from '../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT, foldJHistoryRoot } from '../../../jurisdiction/machine/history-consensus';
import { closeInfraDb, createEmptyEnv } from '../../../runtime';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { addr, makeState } from '../cross-j';
import { deliverBftOutputs } from '../entity-proposal-fixture';

export const entityRegistryAddress = addr('e1');
export const depositoryAddress = addr('d1');
export const jurisdiction = {
  name: 'Certified registry',
  address: 'http://127.0.0.1:8545',
  chainId: 31_337,
  depositoryAddress,
  entityRegistryAddress,
  entityRegistryDeploymentBlock: 1,
  registrationBlock: 2,
} satisfies JurisdictionConfig;
export const registeredEntityId = generateNumberedEntityId(2).toLowerCase();
export const blockHash = (byte: string): string => `0x${byte.repeat(32)}`;

const jBlockHash = (height: number): string => height < 256
  ? blockHash(height.toString(16).padStart(2, '0'))
  : `0x${height.toString(16).padStart(64, '0')}`;

export const boardEvent = (
  type: 'FoundationBootstrapped' | 'EntityRegistered' | 'BoardActivated',
  boardHash: string,
  options: {
    entityId?: string;
    height?: number;
    logIndex?: number;
    previousBoardHash?: string;
    previousBoardValidUntil?: number;
    boardEpoch?: number;
    encodedBoard?: string;
  } = {},
): JurisdictionEvent => {
  const height = options.height ?? (type === 'FoundationBootstrapped' ? 1 : 2);
  const logIndex = options.logIndex ?? 0;
  const common = {
    blockNumber: height,
    blockHash: jBlockHash(height),
    transactionHash: jBlockHash(height + logIndex + 32),
    logIndex,
  };
  if (type === 'FoundationBootstrapped') return {
    type,
    data: { recipient: addr('f1'), boardHash, controlTokenId: '2', dividendTokenId: '3' },
    ...common,
  };
  const entityId = options.entityId ?? registeredEntityId;
  if (type === 'EntityRegistered') return {
    type,
    data: { entityId, entityNumber: BigInt(entityId).toString(), boardHash },
    ...common,
  };
  return {
    type,
    data: {
      entityId,
      previousBoardHash: options.previousBoardHash ?? blockHash('32'),
      newBoardHash: boardHash,
      previousBoardValidUntil: String(options.previousBoardValidUntil ?? 1_700_604_800),
      boardEpoch: String(options.boardEpoch ?? 1),
      encodedBoard: options.encodedBoard ?? '0x',
    },
    ...common,
  };
};

export const installEvents = (
  env: RuntimeReplica,
  state: EntityState,
  events: JurisdictionEvent[],
): void => {
  const network = state.config.jurisdiction;
  if (!network) throw new Error(`TEST_JURISDICTION_MISSING:${state.entityId}`);
  for (const item of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      state.certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      network,
      item,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    state.certifiedBoardState = applied.state;
  }
};

export const certifyEventPrefix = (
  state: EntityState,
  events: JurisdictionEvent[],
): void => {
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  let eventHistoryRoot = EMPTY_J_HISTORY_ROOT;
  state.jBlockChain = events.map((item) => {
    const eventsHash = canonicalJurisdictionEventsHash([item]);
    const block = {
      jurisdictionRef,
      jHeight: item.blockNumber,
      jBlockHash: item.blockHash,
      eventsHash,
      events: [item],
      finalizedAt: 1,
      proposerSignerId: addr('77'),
      proposerSignature: blockHash('f1'),
    };
    eventHistoryRoot = foldJHistoryRoot(eventHistoryRoot, [block]);
    return block;
  });
  const last = events.at(-1)!;
  state.lastFinalizedJHeight = last.blockNumber;
  state.jHistoryFinality = {
    jurisdictionRef,
    baseHeight: 0,
    finalizedThroughHeight: last.blockNumber,
    tipBlockHash: last.blockHash,
    eventHistoryRoot,
    proposerSignerId: addr('77'),
    proposerSignature: blockHash('f1'),
    entityHeight: 1,
  };
  state.certifiedBoardState = {
    ...state.certifiedBoardState!,
    finalizedJHeight: last.blockNumber,
    finalizedJBlockHash: last.blockHash,
    eventHistoryRoot,
  };
};

type Node = { env: RuntimeReplica; replica: EntityReplica };
type Seats = Readonly<Record<string, bigint>>;

const openedRuntimes: RuntimeReplica[] = [];
/** Every device that a test opened, also one that never came back. */
export const closeCompanies = async (): Promise<void> => {
  for (const env of openedRuntimes.splice(0)) await closeInfraDb(env);
};

/** One registered company whose seats run on separate devices, driven through the production watcher input. */
export const createCompany = (seed: string, firstThreshold: bigint, firstSeats: Seats) => {
  const key = (label: string): Uint8Array => deriveSignerKeySync(seed, label);
  const seat = (label: string): string =>
    computeAddress(new SigningKey(key(label)).publicKey).toLowerCase();
  const board = (threshold: bigint, seats: Seats): ConsensusConfig => ({
    mode: 'proposer-based',
    threshold,
    validators: Object.keys(seats).map(seat),
    shares: Object.fromEntries(Object.entries(seats).map(([label, weight]) => [seat(label), weight])),
    jurisdiction,
  });
  const boardHash = (config: ConsensusConfig): string => hashBoard(encodeBoard(config)).toLowerCase();
  const firstBoard = board(firstThreshold, firstSeats);
  const activate = (
    previous: ConsensusConfig,
    next: ConsensusConfig,
    options: { height?: number; logIndex?: number; boardEpoch?: number; previousBoardValidUntil?: number } = {},
  ): JurisdictionEvent => boardEvent('BoardActivated', boardHash(next), {
    height: 3,
    previousBoardHash: boardHash(previous),
    encodedBoard: encodeBoard(next),
    ...options,
  });
  const nodes = new Map<string, Node>();
  const open = (label: string): Node => {
    const env = createEmptyEnv(`${seed}:${label}`);
    openedRuntimes.push(env);
    env.state.timestamp = 1_001;
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    registerSignerKey(env, seat(label), key(label));
    const state = makeState(registeredEntityId, firstBoard.validators[0]!, jurisdiction);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, registeredEntityId).publicKey;
    state.config = firstBoard;
    const prefix = [
      boardEvent('FoundationBootstrapped', blockHash('31')),
      boardEvent('EntityRegistered', boardHash(firstBoard)),
    ];
    installEvents(env, state, prefix);
    certifyEventPrefix(state, prefix);
    const node: Node = {
      env,
      replica: {
        entityId: registeredEntityId,
        signerId: seat(label),
        state: commitEntityFrameCandidateState(state),
        mempool: [],
        isProposer: label === Object.keys(firstSeats)[0],
      },
    };
    nodes.set(seat(label), node);
    return node;
  };
  /** The watcher of this device scans these events; returns what the device then sends. */
  const observe = async (node: Node, events: readonly JurisdictionEvent[], through?: number): Promise<EntityOutput[]> => {
    const { env } = node;
    const { entityId, signerId } = node.replica;
    const scannedThroughHeight = through ?? events.at(-1)!.blockNumber;
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const heights = [...new Set(events.map(event => event.blockNumber))];
    env.state.eReplicas.set(`${entityId}:${signerId}`, node.replica);
    const observation = markLocalJAuthorityRuntimeTx({
      type: 'observeJRange' as const,
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        coveredFrom: node.replica.state.lastFinalizedJHeight + 1,
        scannedThroughHeight,
        tipBlockHash: jBlockHash(scannedThroughHeight),
        // A shared board votes only from a history that holds the first header after its finality.
        headers: [...new Set([node.replica.state.lastFinalizedJHeight + 1, ...heights])]
          .map(jHeight => ({ jHeight, jBlockHash: jBlockHash(jHeight) })),
        blocks: heights.map(jHeight => {
          const blockEvents = events.filter(event => event.blockNumber === jHeight);
          return {
            jurisdictionRef,
            jHeight,
            jBlockHash: jBlockHash(jHeight),
            eventsHash: canonicalJurisdictionEventsHash(blockEvents),
            events: blockEvents,
          };
        }),
      },
    });
    const range = buildJHistoryRangeRuntimeInput(
      env, [{ runtimeTxs: [observation], entityInputs: [] }], scannedThroughHeight, jBlockHash(scannedThroughHeight),
      undefined, [], undefined, 'observed',
    );
    for (const tx of [observation, ...(range?.input.runtimeTxs ?? [])]) await applyRuntimeTx(env, tx);
    const outputs: EntityOutput[] = [];
    for (const input of range?.input.entityInputs ?? []) {
      const result = await applyEntityInput(env, node.replica, input);
      node.replica = result.workingReplica;
      outputs.push(...result.outputs);
    }
    env.state.eReplicas.set(`${entityId}:${signerId}`, node.replica);
    return outputs;
  };
  const deliver = (outputs: readonly EntityOutput[], options?: Parameters<typeof deliverBftOutputs>[2]) =>
    deliverBftOutputs(nodes, outputs, options);
  const nodeOf = (label: string): Node => {
    const node = nodes.get(seat(label));
    if (!node) throw new Error(`TEST_DEVICE_UNKNOWN:${label}`);
    return node;
  };
  /** The wallet of this seat gives one command. Returns what its device sends, before any of it arrives. */
  const command = async (label: string, tx: EntityTx): Promise<EntityOutput[]> => {
    const node = nodeOf(label);
    const { signerId } = node.replica;
    const result = await applyEntityInput(node.env, node.replica, { entityId: registeredEntityId, signerId, entityTxs: [tx] });
    node.replica = result.workingReplica;
    return result.outputs;
  };
  /** The same, and everything arrives. Returns every message that the devices sent each other. */
  const submit = async (label: string, tx: EntityTx): Promise<EntityOutput[]> =>
    (await deliver(await command(label, tx))).allOutputs;
  const chat = (label: string, message: string): EntityTx => ({ type: 'chat', data: { from: seat(label), message } });
  const say = (label: string, message: string): Promise<EntityOutput[]> => submit(label, chat(label, message));
  const askOrder = ({ replica: { signerId } }: Node): EntityOutput =>
    ({ entityId: registeredEntityId, signerId, bftMessage: { kind: 'sync', signerId, ask: 'again' } });
  /** The device asks every other seat, as its Runtime does when the seat is held, and all answers arrive. */
  const ask = async (node: Node, options?: Parameters<typeof deliverBftOutputs>[2]) => deliver([askOrder(node)], options);
  const sixWakes = Array.from({ length: 6 }, () => 10_000);
  /** The device stays awake for the minute that a silent seat has, and asks at each of its own wakes. */
  const askForMinute = async (node: Node, options?: Parameters<typeof deliverBftOutputs>[2]): Promise<void> => {
    for (const wait of sixWakes) {
      if (!node.replica.memberSync) return;
      node.env.state.timestamp += wait;
      await ask(node, options);
    }
  };
  /** Every held seat asks. The seats that are still held ask again after the minute that a silent seat has. */
  const askAll = async (): Promise<void> => {
    for (const wait of [0, ...sixWakes]) {
      const held = [...nodes.values()].filter(({ env, replica }) => getMemberSyncDueAt(env, replica) !== null);
      if (held.length > 0) for (const { env } of nodes.values()) env.state.timestamp += wait;
      for (const node of held) await ask(node);
    }
  };
  const setLatestTime = ({ env }: Node): void => {
    env.state.timestamp = Math.max(...[...nodes.values()].map(node => node.env.state.timestamp));
  };
  /** A device without a state of its own joins by an invitation: a director, an observer, or a member who lost the device. */
  const join = async (label: string, signsFrom: number, events: readonly JurisdictionEvent[], through?: number): Promise<Node> => {
    const node = open(label);
    setLatestTime(node);
    node.replica.memberSync = { signsFrom, answers: new Map() };
    await observe(node, events, through);
    return node;
  };
  /** The device leaves the network. What is sent to it meanwhile is lost. */
  const goOffline = (label: string): Node => {
    const node = nodeOf(label);
    nodes.delete(seat(label));
    return node;
  };
  /** The device is back with what it held. Its clock went on meanwhile. */
  const goOnline = (node: Node): void => {
    nodes.set(node.replica.signerId, node);
    setLatestTime(node);
  };
  return {
    activate, ask, askAll, askForMinute, askOrder, board, boardHash, chat, command, deliver, firstBoard, goOffline, goOnline, join,
    nodeOf, nodes, observe, open, say, seat, submit,
  };
};
