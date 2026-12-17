import { describe, expect, test } from 'bun:test';
import { collectBoardsBehindChain } from '../../../runtime/j-submit/j-submit-state';
import { commitJSubmitAttempt, signerId } from '../../fixtures/jurisdiction/j-submit-durability-fixture';

const other = `0x${'42'.repeat(20)}`;

const sharedBoardWithCommittedBatch = async () => {
  const fixture = await commitJSubmitAttempt();
  const { state } = fixture.replica;
  state.height = 1;
  state.config = { ...state.config, threshold: 2n, validators: [signerId, other], shares: { [signerId]: 1n, [other]: 1n } };
  state.lastFinalizedJHeight = 10;
  return fixture;
};

describe('shared board that waited for its other device', () => {
  test('a board with very many unfinalized event blocks still reopens', async () => {
    const { env, replica } = await sharedBoardWithCommittedBatch();
    const count = 2_000_000;
    const eventBlocks = new Map<number, unknown>();
    for (let height = 11; height < 11 + count; height++) eventBlocks.set(height, {});
    replica.jHistory = { scannedThroughHeight: 11 + count, eventBlocks } as never;
    expect(() => collectBoardsBehindChain(env)).not.toThrow();
  });
});
