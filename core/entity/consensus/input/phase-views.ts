import type { EntityInput } from '../../types';

export const ENTITY_INPUT_FIELD_PHASE = {
  entityId: 'identity',
  signerId: 'identity',
  runtimeId: 'routing',
  from: 'routing',
  entityTxs: 'transactions',
  proposedFrame: 'proposal',
  hashPrecommitFrame: 'precommit',
  hashPrecommits: 'precommit',
  jPrefixAttestations: 'j_prefix',
  leaderTimeoutVote: 'leader_timeout',
  bftMessage: 'bft',
} as const satisfies Record<
  keyof EntityInput,
  'identity' | 'routing' | 'transactions' | 'proposal' | 'precommit' | 'j_prefix' | 'leader_timeout' | 'bft'
>;

const CONSENSUS_FIELDS = [
  'proposedFrame',
  'hashPrecommitFrame',
  'hashPrecommits',
  'jPrefixAttestations',
  'leaderTimeoutVote',
  'bftMessage',
] as const satisfies readonly (keyof EntityInput)[];

/** Does the input carry more than transactions and a wake? */
export const hasConsensusEvidence = (input: Partial<EntityInput>): boolean =>
  CONSENSUS_FIELDS.some(field => input[field] !== undefined);

const carriesOnly = (input: EntityInput, lane: (typeof CONSENSUS_FIELDS)[number]): boolean =>
  input[lane] !== undefined && input.entityTxs === undefined &&
  CONSENSUS_FIELDS.every(field => field === lane || input[field] === undefined);

export const isEntityLeaderTimeoutInput = (input: EntityInput): boolean => carriesOnly(input, 'leaderTimeoutVote');

export const getEntityInputPhaseCombinationError = (
  input: EntityInput,
): string | null => {
  if (input.leaderTimeoutVote && !isEntityLeaderTimeoutInput(input)) {
    return 'ENTITY_INPUT_LEADER_TIMEOUT_LANE_MIXED';
  }
  if (input.bftMessage && !carriesOnly(input, 'bftMessage')) {
    return 'ENTITY_INPUT_BFT_MESSAGE_LANE_MIXED';
  }
  if ((input.hashPrecommitFrame === undefined) !== (input.hashPrecommits === undefined)) {
    return 'ENTITY_INPUT_PRECOMMIT_PAIR_INCOMPLETE';
  }
  // Delivery emits the precommit and J-prefix lanes only in this shape
  // (splitRoutedOutputByDeliveryLane), and the input merge key relies on it:
  // an empty bundle lands in the bare lane and strips the frame reference
  // from the honest input it merges into; a multi-signer attestation map
  // throws inside the Runtime reducer after mutation started.
  if (input.hashPrecommits !== undefined && input.hashPrecommits.size === 0) {
    return 'ENTITY_INPUT_PRECOMMIT_BUNDLE_EMPTY';
  }
  if (input.jPrefixAttestations !== undefined && input.jPrefixAttestations.size !== 1) {
    return 'ENTITY_INPUT_J_PREFIX_MUST_BE_SPLIT';
  }
  return null;
};
