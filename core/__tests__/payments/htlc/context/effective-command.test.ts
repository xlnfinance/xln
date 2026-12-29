import { expect, test } from 'bun:test';
import { createEffectiveFrameReader } from '../../../../books/pay/materialize-context';
import { advanceEntityCommandNonce, buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';

test('only a kept command consumes its number in the frame reader', () => {
  const board = createEntityProposalFixture('effective-command');
  const { env, replica, signerId } = board.createValidator('1');
  const message = { type: 'chat' as const, data: { from: signerId, message: 'next' } };
  const first = buildSignedEntityCommand(env, replica.state, signerId, [message]);
  const afterFirst = advanceEntityCommandNonce(replica.state, first);
  const second = buildSignedEntityCommand(env, afterFirst, signerId, [message]);

  for (const deferred of [first, second]) {
    const reader = createEffectiveFrameReader(replica.state);
    expect(reader.read(signedEntityCommandTx(deferred))).toHaveLength(1);
    // No keep. Neither a duplicate nor a higher number should hide the first command.
    expect(reader.read(signedEntityCommandTx(first)).map(item => item.tx)).toEqual([message]);
    reader.keep();
    expect(reader.read(signedEntityCommandTx(first))).toEqual([]);
    expect(reader.read(signedEntityCommandTx(second))).toHaveLength(1);
  }
  expect(createEffectiveFrameReader(afterFirst).read(signedEntityCommandTx(first))).toEqual([]);
});
