import type { EntityFrame, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityOutput } from '../types';
import type { EntityTx } from '../../types/entity-tx';
import { cloneIsolatedProtocolValue } from '../../protocol/state/isolated-value-clone';
import { omitUndefined } from '../../support/omit-undefined';
import { cloneEntityBftMessage } from '../consensus/leader/bft-votes';

const PREPARED_FRAME = 'RUNTIME_INPUT_PREPARED_FRAME';

export const cloneIsolatedEntityTxs = (txs: readonly EntityTx[]): EntityTx[] =>
  txs.map(tx => cloneIsolatedProtocolValue(tx, 'ENTITY_TX_CLONE'));

// A peer may spell a missing optional field as `undefined`; a frame that this Entity keeps has no such field, however
// deep in the votes of a certificate it is. These run on an isolated copy: the clone has already refused a cycle.
const tidyVote = (vote: EntityLeaderTimeoutVote): EntityLeaderTimeoutVote =>
  omitUndefined({ ...vote, preparedFrame: vote.preparedFrame && tidyFrame(vote.preparedFrame) });

const tidyCertificate = (certificate: EntityLeaderCertificate): EntityLeaderCertificate => omitUndefined({
  ...certificate,
  preparedVotes: certificate.preparedVotes
    && new Map([...certificate.preparedVotes].map(([id, vote]) => [id, tidyVote(vote)])),
});

const tidyFrame = (frame: EntityFrame): EntityFrame => {
  const { certificate, relayCertificate } = frame.leader;
  return omitUndefined({
    ...frame,
    leader: omitUndefined({
      ...frame.leader,
      certificate: certificate && tidyCertificate(certificate),
      relayCertificate: relayCertificate && tidyCertificate(relayCertificate),
    }),
  });
};

export const cloneIsolatedProposedEntityFrame = (frame: EntityFrame): EntityFrame =>
  tidyFrame(cloneIsolatedProtocolValue(frame, PREPARED_FRAME));

export const cloneIsolatedEntityLeaderTimeoutVote = (vote: EntityLeaderTimeoutVote): EntityLeaderTimeoutVote =>
  tidyVote(cloneIsolatedProtocolValue(vote, PREPARED_FRAME));

export const cloneIsolatedEntityLeaderCertificate = (certificate: EntityLeaderCertificate): EntityLeaderCertificate =>
  tidyCertificate(cloneIsolatedProtocolValue(certificate, PREPARED_FRAME));

/** Isolate one input whose shape isEntityInputWellFormed has accepted. */
export const cloneIsolatedEntityInput = <T extends EntityOutput>(input: T): T => {
  const { proposedFrame, leaderTimeoutVote, bftMessage } = input;
  const cloned = { ...input };
  for (const key of Object.keys(input) as (keyof T)[]) {
    if (key !== 'proposedFrame' && key !== 'leaderTimeoutVote' && key !== 'bftMessage') {
      cloned[key] = cloneIsolatedProtocolValue(input[key], 'ENTITY_INPUT_CLONE');
    }
  }
  return {
    ...cloned,
    ...(proposedFrame && { proposedFrame: cloneIsolatedProposedEntityFrame(proposedFrame) }),
    ...(leaderTimeoutVote && { leaderTimeoutVote: cloneIsolatedEntityLeaderTimeoutVote(leaderTimeoutVote) }),
    ...(bftMessage && { bftMessage: cloneEntityBftMessage(bftMessage) }),
  };
};
