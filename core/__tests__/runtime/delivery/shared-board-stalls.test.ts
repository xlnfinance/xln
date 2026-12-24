import { describe, expect, test } from 'bun:test';
import { replicaDrainStatus } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { closeInfraDb } from '../../../runtime';
import { collectBoardsBehindChain } from '../../../runtime/j-submit/j-submit-state';
import { commitJSubmitAttempt, signerId } from '../../fixtures/jurisdiction/j-submit-durability-fixture';
import { createCompany, registeredEntityId } from '../../helpers/jurisdiction/board-activation';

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

  /** The questions of a held seat are timers, and those rest until the wallet has caught up with the chain. */
  test.each([
    ['a founder', { A: 1n }, false],
    // The other one could sign alone as well. His device is silent, so this one waits until the day after the change ends.
    ['one of two directors', { A: 1n, B: 1n }, true],
  ])('a wallet of %s that was closed while the board was replaced opens again', async (name, seats, waitsOneDay) => {
    const company = createCompany(`reopen:${name}`, 1n, seats);
    const next = company.board(1n, { A: 1n, C: 1n });
    const a = company.open('A');
    const key = `${registeredEntityId}:${company.seat('A')}`;
    await company.observe(a, [company.activate(company.firstBoard, next, { height: 5 })], 7);
    expect(a.replica.memberSync).toBeDefined();
    expect(replicaDrainStatus(key, a.replica, a.env)).toMatchObject({ localScannedThrough: 7, pendingDueFinality: false });
    // Chain submissions of this company alone wait for the frame of its new board.
    expect([...collectBoardsBehindChain(a.env)]).toEqual([[registeredEntityId, 5]]);
    await company.askAll();
    expect(a.replica.memberSync !== undefined).toBe(waitsOneDay);
    if (waitsOneDay) {
      a.env.state.timestamp = 1_700_086_400_000;
      await company.askAll();
    }
    expect(a.replica.state.lastFinalizedJHeight).toBeGreaterThanOrEqual(5);
    a.env.state.eReplicas.set(key, a.replica);
    expect([...collectBoardsBehindChain(a.env)]).toEqual([]);
    await closeInfraDb(a.env);
  });
});
