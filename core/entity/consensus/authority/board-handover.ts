import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { ConsensusConfig, EntityState } from '../../types';
import { encodeBoard, hashBoard } from '../../factory';
import { validateConsensusConfig } from '../config-validation';
import {
  FailureDispositionError,
  rejectFailure,
} from '../../../protocol/errors/failure-taxonomy';

type BoardHandoverTx = Extract<EntityTx, { type: 'boardHandover' }>;
type JEventTx = Extract<EntityTx, { type: 'j_event' }>;
type BoardActivatedEvent = Extract<JurisdictionEvent, { type: 'BoardActivated' }>;
type BoardAuthorityState = Pick<EntityState, 'entityId' | 'height' | 'config'>;

const canonicalSigner = (value: string): string => value.trim().toLowerCase();

const safeErrorDetail = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return String(error);
  }
  return 'UNKNOWN_ERROR';
};

const rejectBoardHandover = (code: string, detail?: string): never => {
  throw rejectFailure(code, detail ? `${code}:${detail}` : code);
};

const requireFirstValidator = (config: ConsensusConfig): string => {
  const validator = Array.isArray(config?.validators) ? config.validators[0] : undefined;
  if (!validator || typeof validator !== 'string') {
    return rejectBoardHandover('BOARD_HANDOVER_VALIDATOR_MISSING');
  }
  return validator;
};

const assertCanonicalConfig = (
  state: BoardAuthorityState,
  rawBoard: BoardHandoverTx['data']['board'],
): ConsensusConfig => {
  if (!rawBoard || typeof rawBoard !== 'object' || Array.isArray(rawBoard)) {
    return rejectBoardHandover('BOARD_HANDOVER_CONFIG_INVALID', 'missing board payload');
  }
  let config: ConsensusConfig;
  try {
    config = validateConsensusConfig({
      ...rawBoard,
      ...(state.config.jurisdiction
        ? { jurisdiction: structuredClone(state.config.jurisdiction) }
        : {}),
    }, 'BOARD_HANDOVER_CONFIG');
  } catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    return rejectBoardHandover(
      'BOARD_HANDOVER_CONFIG_INVALID',
      safeErrorDetail(error),
    );
  }
  if (config.mode !== state.config.mode) {
    return rejectBoardHandover(
      'BOARD_HANDOVER_MODE_CHANGE_FORBIDDEN',
      `${state.config.mode}:${config.mode}`,
    );
  }
  for (const validator of config.validators) {
    if (validator !== canonicalSigner(validator)) {
      return rejectBoardHandover('BOARD_HANDOVER_VALIDATOR_NON_CANONICAL', validator);
    }
  }
  for (const signer of Object.keys(config.shares)) {
    if (signer !== canonicalSigner(signer)) {
      return rejectBoardHandover('BOARD_HANDOVER_SHARE_SIGNER_NON_CANONICAL', signer);
    }
  }
  return structuredClone(config);
};

/**
 * encodeBoard enforces the on-chain Board shape (EOA proposer, resolvable
 * member ids, uint16 powers) with plain Errors. This runs during proposal
 * preauthentication, before any signature is checked, so a peer-supplied
 * board that the chain could never have activated is a reject, not a halt.
 */
const handoverBoardHash = (config: ConsensusConfig, env: EntityRuntimeContext): string => {
  try {
    return hashBoard(encodeBoard(config, env)).toLowerCase();
  } catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    return rejectBoardHandover(
      'BOARD_HANDOVER_CONFIG_INVALID',
      safeErrorDetail(error),
    );
  }
};

const selfBoardActivations = (
  state: BoardAuthorityState,
  tx: JEventTx,
): BoardActivatedEvent[] => {
  if (typeof state?.entityId !== 'string') return [];
  const blocks = tx?.data?.blocks;
  if (!Array.isArray(blocks)) return [];
  const entityId = state.entityId.toLowerCase();
  const matched: BoardActivatedEvent[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(blocks, i)) continue;
    const block = blocks[i];
    if (!block || typeof block !== 'object' || !Array.isArray(block.events)) continue;
    for (let j = 0; j < block.events.length; j++) {
      if (!Object.prototype.hasOwnProperty.call(block.events, j)) continue;
      const event = block.events[j];
      if (
        event &&
        typeof event === 'object' &&
        event.type === 'BoardActivated' &&
        typeof event.data?.entityId === 'string' &&
        event.data.entityId.toLowerCase() === entityId
      ) {
        matched.push(event);
      }
    }
  }
  return matched;
};

const describeTxTypes = (txs: readonly EntityTx[]): string => {
  const types: string[] = [];
  for (let i = 0; i < txs.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(txs, i)) {
      types.push('empty');
      continue;
    }
    const tx = txs[i];
    types.push(tx && typeof tx === 'object' && typeof tx.type === 'string' ? tx.type : 'invalid');
  }
  return types.join(',');
};

const singleHandoverTx = (txs: readonly EntityTx[]): BoardHandoverTx | null => {
  if (!Array.isArray(txs)) {
    return rejectBoardHandover('BOARD_HANDOVER_FRAME_SHAPE_INVALID', 'non-array');
  }
  const handovers: BoardHandoverTx[] = [];
  for (let i = 0; i < txs.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(txs, i)) continue;
    const tx = txs[i];
    if (tx && typeof tx === 'object' && tx.type === 'boardHandover') {
      handovers.push(tx);
    }
  }
  if (handovers.length === 0) return null;
  if (handovers.length > 1) {
    return rejectBoardHandover('BOARD_HANDOVER_COUNT_INVALID', String(handovers.length));
  }
  return handovers[0]!;
};

const requireSingleHandoverTx = (txs: readonly EntityTx[]): BoardHandoverTx | null => {
  const handover = singleHandoverTx(txs);
  if (!handover) return null;
  if (
    txs.length !== 2 ||
    !Object.prototype.hasOwnProperty.call(txs, 0) ||
    !Object.prototype.hasOwnProperty.call(txs, 1) ||
    txs[0]?.type !== 'j_event' ||
    txs[1]?.type !== 'boardHandover'
  ) {
    return rejectBoardHandover(
      'BOARD_HANDOVER_FRAME_SHAPE_INVALID',
      describeTxTypes(txs),
    );
  }
  return handover;
};

/**
 * Resolve the new authority only from a transition frame whose exact J range
 * proves a contiguous on-chain BoardActivated chain from the committed board.
 */
export const getBoardHandoverFrameConfig = (
  env: EntityRuntimeContext,
  state: BoardAuthorityState,
  txs: readonly EntityTx[],
): ConsensusConfig | null => {
  const handover = requireSingleHandoverTx(txs);
  if (!handover) return null;
  const rawBoard = handover.data && typeof handover.data === 'object'
    ? handover.data.board
    : (undefined as unknown as BoardHandoverTx['data']['board']);
  const config = assertCanonicalConfig(state, rawBoard);
  const activations = selfBoardActivations(state, txs[0] as JEventTx);
  if (activations.length === 0) {
    return rejectBoardHandover('BOARD_HANDOVER_ACTIVATION_MISSING');
  }
  let expectedPrevious = hashBoard(encodeBoard(state.config, env)).toLowerCase();
  for (const activation of activations) {
    if (
      typeof activation.data?.previousBoardHash !== 'string' ||
      typeof activation.data?.newBoardHash !== 'string'
    ) {
      return rejectBoardHandover('BOARD_HANDOVER_ACTIVATION_CHAIN_INVALID', 'missing-board-hash');
    }
    const receivedPrevious = activation.data.previousBoardHash.toLowerCase();
    if (receivedPrevious !== expectedPrevious) {
      return rejectBoardHandover(
        'BOARD_HANDOVER_ACTIVATION_CHAIN_INVALID',
        `${receivedPrevious}:${expectedPrevious}`,
      );
    }
    expectedPrevious = activation.data.newBoardHash.toLowerCase();
  }
  const configHash = handoverBoardHash(config, env);
  if (configHash !== expectedPrevious) {
    return rejectBoardHandover(
      'BOARD_HANDOVER_CONFIG_HASH_MISMATCH',
      `${configHash}:${expectedPrevious}`,
    );
  }
  return config;
};

export const getEntityFrameConsensusConfig = (
  env: EntityRuntimeContext,
  state: BoardAuthorityState,
  txs: readonly EntityTx[],
): ConsensusConfig => getBoardHandoverFrameConfig(env, state, txs) ?? state.config;

export const getBoardHandoverLeaderState = (
  env: EntityRuntimeContext,
  state: BoardAuthorityState,
  txs: readonly EntityTx[],
): NonNullable<EntityState['leaderState']> | null => {
  const config = getBoardHandoverFrameConfig(env, state, txs);
  return config
    ? {
        activeValidatorId: requireFirstValidator(config),
        view: 0,
        changedAtHeight: state.height + 1,
      }
    : null;
};

/**
 * Uncommitted local coordination only. It may select who assembles the
 * transition proof, but never authenticates a frame without BoardActivated.
 */
export const getPendingBoardHandoverConfig = (
  state: EntityState,
  txs: readonly EntityTx[],
): ConsensusConfig | null => {
  const handover = singleHandoverTx(txs);
  if (!handover) return null;
  const rawBoard = handover.data && typeof handover.data === 'object'
    ? handover.data.board
    : (undefined as unknown as BoardHandoverTx['data']['board']);
  return assertCanonicalConfig(state, rawBoard);
};

export const withBoardAuthority = (
  state: EntityState,
  config: ConsensusConfig,
  changedAtHeight = state.height + 1,
): EntityState => ({
  ...state,
  config,
  leaderState: {
    activeValidatorId: requireFirstValidator(config),
    view: 0,
    changedAtHeight,
  },
});
