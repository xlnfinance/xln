import { ethers } from 'ethers';
import { verifyHankoForHash } from '../../hanko/signing';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { encodeBoard, hashBoard } from '../factory';
import { createEntityFrameHashFromStateRoot } from '../consensus/frame';
import {
  computeAuthorityBoardHash,
  computeBoardConsensusBounds,
  verifyEntityBftQC,
} from '../consensus/leader/bft-votes';
import {
  buildEntityFrameAuthority,
  buildEntityFrameAuthorityFromConfig,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../consensus/state-root';
import type { EntityRuntimeContext } from '../runtime-context';
import type {
  BoardConsensusBounds,
  ConsensusConfig,
  EntityFrame,
  EntityLeaderState,
  EntityReplica,
  EntityState,
} from '../types';

export type TrustedObserverAuthority =
  | Readonly<{ kind: 'lazy'; expectedEntityId: string }>
  | Readonly<{ kind: 'registered'; expectedEntityId: string; certifiedBoardHash: string; certifiedBoardEpoch: number }>;

/**
 * Keyless, consensus-isolated projection for 0-vote observers and shareholders.
 * Strictly forbidden from holding signing keys, BFT vote state, or entering `eReplicas`.
 */
export type EntityObserverRecord = Readonly<{
  entityId: string;
  authorityKind: TrustedObserverAuthority['kind'];
  certifiedBoardHash: string;
  certifiedBoardEpoch: number;
  height: number;
  prevFrameHash: string;
  timestamp: number;
  stateRoot: string;
  authorityRoot: string;
  config: ConsensusConfig;
  leaderState: EntityLeaderState;
  bounds: BoardConsensusBounds;
  txsCount: number;
  events: EntityFrame['events'];
  lastVerifiedAt: number;
}>;

type ObservedFrameResult =
  | Readonly<{ status: 'advanced'; record: EntityObserverRecord }>
  | Readonly<{ status: 'noop'; record: EntityObserverRecord }>;

const resolveTrustedBoardHash = (
  env: EntityRuntimeContext,
  entityId: string,
  config: ConsensusConfig,
  authority: TrustedObserverAuthority,
): { boardHash: string; boardEpoch: number } => {
  const actualBoardHash = computeAuthorityBoardHash(env, config);
  const expectedEntityId = normalizeEntityRef(authority.expectedEntityId);
  if (authority.kind === 'lazy') {
    const derivedEntityId = hashBoard(encodeBoard(config, env)).toLowerCase();
    if (normalizeEntityRef(entityId) !== expectedEntityId || derivedEntityId !== expectedEntityId) {
      throw new Error(`OBSERVER_LAZY_BOARD_MISMATCH:${derivedEntityId}:${expectedEntityId}`);
    }
    return { boardHash: actualBoardHash, boardEpoch: 0 };
  }
  if (normalizeEntityRef(entityId) !== expectedEntityId) {
    throw new Error(`OBSERVER_REGISTERED_ENTITY_MISMATCH:${normalizeEntityRef(entityId)}:${expectedEntityId}`);
  }
  const expectedBoardHash = normalizeEntityRef(authority.certifiedBoardHash);
  if (actualBoardHash !== expectedBoardHash) {
    throw new Error(`OBSERVER_REGISTERED_BOARD_MISMATCH:${actualBoardHash}:${expectedBoardHash}`);
  }
  return { boardHash: expectedBoardHash, boardEpoch: authority.certifiedBoardEpoch };
};

const verifyObservedFrameProof = async (
  env: EntityRuntimeContext,
  entityId: string,
  config: ConsensusConfig,
  boardHash: string,
  boardEpoch: number,
  authorityKind: TrustedObserverAuthority['kind'],
  frame: EntityFrame,
): Promise<void> => {
  if (frame.commitQC) {
    const qc = frame.commitQC;
    const bodyMatch =
      normalizeEntityRef(qc.entityId) === entityId &&
      qc.parentFrameHash === frame.parentFrameHash &&
      qc.height === frame.height &&
      normalizeEntityRef(qc.frameHash) === normalizeEntityRef(frame.hash);
    if (bodyMatch && verifyEntityBftQC(env, config, boardHash, qc, 'commit')) {
      return;
    }
    throw new Error(`OBSERVER_COMMIT_QC_INVALID:${frame.height}:${frame.hash}`);
  }
  const hanko = frame.hankos?.[0];
  if (!hanko) {
    throw new Error(`OBSERVER_FINALITY_PROOF_MISSING:${frame.height}:${frame.hash}`);
  }
  const verified = await verifyHankoForHash(
    hanko,
    frame.hash,
    entityId,
    env,
    authorityKind === 'registered'
      ? {
          registeredBoardHash: boardHash,
          ...(config.jurisdiction ? { jurisdiction: config.jurisdiction } : {}),
          certifiedBoardRecord: {
            entityId,
            boardHash,
            boardEpoch,
            previousBoardHash: ethers.ZeroHash,
            previousBoardValidUntil: 0,
            previousBoardHash2: ethers.ZeroHash,
            previousBoardValidUntil2: 0,
          },
          allowPreviousBoard: false,
        }
      : undefined,
  );
  if (!verified.valid) {
    throw new Error(`OBSERVER_HANKO_INVALID:${frame.height}:${frame.hash}`);
  }
};

const projectRecord = (
  entityId: string,
  authorityKind: TrustedObserverAuthority['kind'],
  boardHash: string,
  boardEpoch: number,
  config: ConsensusConfig,
  leaderState: EntityLeaderState,
  frame: EntityFrame,
  observedAt: number,
): EntityObserverRecord => ({
  entityId,
  authorityKind,
  certifiedBoardHash: boardHash,
  certifiedBoardEpoch: boardEpoch,
  height: frame.height,
  prevFrameHash: normalizeEntityRef(frame.hash),
  timestamp: frame.timestamp,
  stateRoot: frame.stateRoot,
  authorityRoot: frame.authorityRoot,
  config: structuredClone(config),
  leaderState: structuredClone(leaderState),
  bounds: computeBoardConsensusBounds(config),
  txsCount: frame.txs.length,
  events: structuredClone(frame.events),
  lastVerifiedAt: observedAt,
});

const resolveObservedLeaderState = (
  current: EntityObserverRecord | undefined,
  frame: EntityFrame,
  config: ConsensusConfig,
  explicitLeaderState?: EntityLeaderState,
): EntityLeaderState => {
  if (frame.txs.some(tx => tx.type === 'boardHandover')) {
    return buildEntityFrameAuthorityFromConfig(config, {
      activeValidatorId: normalizeEntityRef(config.validators[0] ?? ''),
      view: 0,
      changedAtHeight: frame.height,
    }).leaderState;
  }
  if (frame.leader.certificate) {
    return buildEntityFrameAuthorityFromConfig(config, {
      activeValidatorId: normalizeEntityRef(frame.leader.certificate.nextLeaderId),
      view: frame.leader.certificate.toView,
      changedAtHeight: frame.height,
    }).leaderState;
  }
  return buildEntityFrameAuthorityFromConfig(
    config,
    explicitLeaderState ?? current?.leaderState ?? {
      activeValidatorId: normalizeEntityRef(config.validators[0] ?? ''),
      view: 0,
      changedAtHeight: 0,
    },
  ).leaderState;
};

/** Verify frame hash, external board authority, lineage, and finality proof before advancing an observer view. */
export const applyObservedEntityFrame = async (
  env: EntityRuntimeContext,
  current: EntityObserverRecord | undefined,
  frame: EntityFrame,
  config: ConsensusConfig,
  authority: TrustedObserverAuthority,
  leaderState?: EntityLeaderState,
): Promise<ObservedFrameResult> => {
  const entityId = normalizeEntityRef(frame.entityContext.entityId);
  if (current && normalizeEntityRef(current.entityId) !== entityId) {
    throw new Error(`OBSERVER_ENTITY_MISMATCH:${entityId}:${current.entityId}`);
  }
  const { boardHash, boardEpoch } = resolveTrustedBoardHash(env, entityId, config, authority);
  if (current && frame.height === current.height) {
    if (normalizeEntityRef(frame.hash) === normalizeEntityRef(current.prevFrameHash)) {
      return { status: 'noop', record: current };
    }
    throw new Error(`OBSERVER_FRAME_FORK_DETECTED:${frame.height}:${frame.hash}`);
  }
  if (current && frame.height !== current.height + 1) {
    throw new Error(`OBSERVER_HEIGHT_GAP:${frame.height}:${current.height + 1}`);
  }
  if (!current && frame.height < 1) {
    throw new Error(`OBSERVER_HEIGHT_INVALID:${frame.height}`);
  }
  const expectedParent = current ? current.prevFrameHash : 'genesis';
  if (!current && frame.height === 1 && frame.parentFrameHash !== expectedParent) {
    throw new Error(`OBSERVER_PARENT_MISMATCH:${frame.parentFrameHash}:${expectedParent}`);
  }
  if (current && normalizeEntityRef(frame.parentFrameHash) !== normalizeEntityRef(expectedParent)) {
    throw new Error(`OBSERVER_PARENT_MISMATCH:${frame.parentFrameHash}:${expectedParent}`);
  }
  const resolvedLeaderState = resolveObservedLeaderState(current, frame, config, leaderState);
  const expectedAuthorityRoot = computeEntityFrameAuthorityRoot(
    buildEntityFrameAuthorityFromConfig(config, resolvedLeaderState),
  );
  if (normalizeEntityRef(expectedAuthorityRoot) !== normalizeEntityRef(frame.authorityRoot)) {
    throw new Error(`OBSERVER_AUTHORITY_ROOT_MISMATCH:${expectedAuthorityRoot}:${frame.authorityRoot}`);
  }
  const recomputed = createEntityFrameHashFromStateRoot(
    frame.parentFrameHash,
    frame.height,
    frame.timestamp,
    frame.txs,
    frame.events,
    entityId,
    frame.stateRoot,
    frame.authorityRoot,
    frame.entityContext,
    frame.jPrefixCertificate,
  );
  if (normalizeEntityRef(recomputed) !== normalizeEntityRef(frame.hash)) {
    throw new Error(`OBSERVER_FRAME_HASH_MISMATCH:${recomputed}:${frame.hash}`);
  }
  await verifyObservedFrameProof(env, entityId, config, boardHash, boardEpoch, authority.kind, frame);
  return {
    status: 'advanced',
    record: projectRecord(entityId, authority.kind, boardHash, boardEpoch, config, resolvedLeaderState, frame, env.state.timestamp),
  };
};

/**
 * Anti-circular snapshot anchor: recompute stateRoot & authorityRoot from `state`
 * and verify `checkpointFrame` against external `TrustedObserverAuthority`.
 */
export const verifyObservedEntitySnapshot = async (
  env: EntityRuntimeContext,
  state: EntityState,
  checkpointFrame: EntityFrame,
  authority: TrustedObserverAuthority,
): Promise<EntityObserverRecord> => {
  const entityId = normalizeEntityRef(state.entityId);
  if (entityId !== normalizeEntityRef(checkpointFrame.entityContext.entityId)) {
    throw new Error(`OBSERVER_SNAPSHOT_ENTITY_MISMATCH:${entityId}`);
  }
  if (state.height !== checkpointFrame.height) {
    throw new Error(`OBSERVER_SNAPSHOT_HEIGHT_MISMATCH:${state.height}:${checkpointFrame.height}`);
  }
  if (normalizeEntityRef(state.prevFrameHash ?? '') !== normalizeEntityRef(checkpointFrame.hash)) {
    throw new Error(`OBSERVER_SNAPSHOT_HEAD_MISMATCH:${String(state.prevFrameHash)}:${checkpointFrame.hash}`);
  }
  const { boardHash, boardEpoch } = resolveTrustedBoardHash(env, entityId, state.config, authority);
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  if (stateRoot !== checkpointFrame.stateRoot) {
    throw new Error(`OBSERVER_SNAPSHOT_STATE_ROOT_MISMATCH:${stateRoot}:${checkpointFrame.stateRoot}`);
  }
  const frameAuthority = buildEntityFrameAuthority(state);
  const authorityRoot = computeEntityFrameAuthorityRoot(frameAuthority);
  if (authorityRoot !== checkpointFrame.authorityRoot) {
    throw new Error(`OBSERVER_SNAPSHOT_AUTHORITY_ROOT_MISMATCH:${authorityRoot}:${checkpointFrame.authorityRoot}`);
  }
  const recomputed = createEntityFrameHashFromStateRoot(
    checkpointFrame.parentFrameHash,
    checkpointFrame.height,
    checkpointFrame.timestamp,
    checkpointFrame.txs,
    checkpointFrame.events,
    entityId,
    checkpointFrame.stateRoot,
    checkpointFrame.authorityRoot,
    checkpointFrame.entityContext,
    checkpointFrame.jPrefixCertificate,
  );
  if (normalizeEntityRef(recomputed) !== normalizeEntityRef(checkpointFrame.hash)) {
    throw new Error(`OBSERVER_SNAPSHOT_FRAME_HASH_MISMATCH:${recomputed}:${checkpointFrame.hash}`);
  }
  await verifyObservedFrameProof(env, entityId, state.config, boardHash, boardEpoch, authority.kind, checkpointFrame);
  return projectRecord(
    entityId,
    authority.kind,
    boardHash,
    boardEpoch,
    state.config,
    frameAuthority.leaderState,
    checkpointFrame,
    env.state.timestamp,
  );
};

export const assertObserverIsolatedFromReplicas = (
  replicas: ReadonlyMap<string, EntityReplica>,
  entityId: string,
): void => {
  const normalized = normalizeEntityRef(entityId);
  for (const replica of replicas.values()) {
    if (normalizeEntityRef(replica.entityId || replica.state.entityId) === normalized) {
      throw new Error(`OBSERVER_REPLICA_ISOLATION_VIOLATION:${normalized}`);
    }
  }
};
