import type { EntityInput, EntityLeaderTimeoutVote } from '../../types';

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

export type EntityLeaderTimeoutInput = EntityInput & {
  leaderTimeoutVote: EntityLeaderTimeoutVote;
  entityTxs?: never;
  proposedFrame?: never;
  hashPrecommitFrame?: never;
  hashPrecommits?: never;
  jPrefixAttestations?: never;
  bftMessage?: never;
};

export const isEntityLeaderTimeoutInput = (
  input: EntityInput,
): input is EntityLeaderTimeoutInput => input.leaderTimeoutVote !== undefined
  && input.entityTxs === undefined
  && input.proposedFrame === undefined
  && input.hashPrecommitFrame === undefined
  && input.hashPrecommits === undefined
  && input.jPrefixAttestations === undefined
  && input.bftMessage === undefined;

const isStandaloneBftMessageInput = (input: EntityInput): boolean =>
  input.bftMessage !== undefined
  && input.entityTxs === undefined
  && input.proposedFrame === undefined
  && input.hashPrecommitFrame === undefined
  && input.hashPrecommits === undefined
  && input.jPrefixAttestations === undefined
  && input.leaderTimeoutVote === undefined;

export const getEntityInputPhaseCombinationError = (
  input: EntityInput,
): string | null => {
  if (input.leaderTimeoutVote && !isEntityLeaderTimeoutInput(input)) {
    return 'ENTITY_INPUT_LEADER_TIMEOUT_LANE_MIXED';
  }
  if (input.bftMessage && !isStandaloneBftMessageInput(input)) {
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
