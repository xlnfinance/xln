import { expect, test } from 'bun:test';
import {
  cloneIsolatedEntityInput,
  cloneIsolatedEntityLeaderCertificate,
  cloneIsolatedEntityLeaderTimeoutVote,
  cloneIsolatedProposedEntityFrame,
} from '../../../entity/state/input-clone';
import type { EntityFrame, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityOutput } from '../../../entity/types';

// The wire codec keeps `undefined`, so a peer can send it for each optional field at each depth.
const frame = (certificate?: EntityLeaderCertificate): EntityFrame => ({
  height: 1, hash: 'hash', txs: [], events: [], hashesToSign: [],
  commitQC: undefined, jPrefixCertificate: undefined, collectedSigs: undefined, hankos: undefined,
  leader: { proposerSignerId: 'a', view: 1, prepareSignature: undefined, relayCertificate: undefined, certificate },
}) as unknown as EntityFrame;
const vote = (preparedFrame: EntityFrame) => ({ voterId: 'a', signature: 's', preparedFrame }) as unknown as EntityLeaderTimeoutVote;
const certificate = (inner: EntityFrame) =>
  ({ votes: new Map([['a', 's']]), preparedVotes: new Map([['a', vote(inner)]]) }) as unknown as EntityLeaderCertificate;

const undefinedPaths = (value: unknown, path = ''): string[] => {
  if (value === undefined) return [path];
  if (value === null || typeof value !== 'object') return [];
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return entries.flatMap(([key, field]) => undefinedPaths(field, `${path}.${String(key)}`));
};

test('a kept frame, vote or certificate has no undefined field in any nested prepared frame', () => {
  const deep = certificate(frame(certificate(frame())));
  expect(undefinedPaths(deep).length).toBeGreaterThan(0);
  const input = { entityId: 'e', signerId: 's', leaderTimeoutVote: vote(frame(deep)) } as unknown as EntityOutput;
  for (const cloned of [
    cloneIsolatedProposedEntityFrame(frame(deep)),
    cloneIsolatedEntityLeaderTimeoutVote(vote(frame(deep))),
    cloneIsolatedEntityLeaderCertificate(deep),
    cloneIsolatedEntityInput(input),
  ]) expect(undefinedPaths(cloned)).toEqual([]);
});

test('a frame that contains itself is refused', () => {
  const cyclic = frame();
  cyclic.leader.certificate = certificate(cyclic);
  expect(() => cloneIsolatedProposedEntityFrame(cyclic)).toThrow('RUNTIME_INPUT_PREPARED_FRAME');
});
