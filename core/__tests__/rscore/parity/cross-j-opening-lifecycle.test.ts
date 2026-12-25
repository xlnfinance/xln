import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStringify } from '../../../protocol/serialization';
import {
  executeCrossJContestedOpeningVector,
  executeCrossJOpeningLifecycleVector,
} from '../../../../rscore/fixtures/cross-j-opening/lifecycle';
import { executeDisputeVector, executeJRangeVector, executePeerInputVector } from '../../../../rscore/fixtures/cross-j-opening/j-range';
import { executeCrossJEntityKindsGroupD } from '../../../../rscore/fixtures/cross-j-entity-kinds/group-d';
import { executeCrossJRefusals } from '../../../../rscore/fixtures/cross-j-entity-kinds/refusals';

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, '../../../../rscore/fixtures/cross-j-opening', name), 'utf8');

test('cross-J opening is one canonical three-Runtime-frame cascade', async () => {
  const actual = await executeCrossJOpeningLifecycleVector();
  expect(`${safeStringify(actual, 2)}\n`).toBe(fixture('lifecycle-v1.json'));
  expect(actual.frames.map(frame => frame.entityFrames.length)).toEqual([5, 2, 2]);
  expect(actual.frames.map(frame => frame.outbox.count)).toEqual([2, 2, 0]);
  expect(actual.frames[0]?.appliedEntityInputs).toHaveLength(1);
  expect(actual.frames[2]?.accounts.every(account =>
    account.currentHeight === 1 && account.pendingHeight === null,
  )).toBe(true);
}, 15_000);

test('two orders with room for one open exactly one on both Hubs', async () => {
  const actual = await executeCrossJContestedOpeningVector();
  expect(`${safeStringify(actual, 2)}\n`).toBe(fixture('contested-v1.json'));
  const refusals = actual.cases.map(row => safeStringify(row.frames).split('Insufficient pull capacity').length - 1);
  expect(refusals).toEqual([2, 2]);
  expect(actual.cases.every(row => row.frames[0]!.outbox.count === 2)).toBe(true);
}, 15_000);

test('derived work, due J ranges and hostile inputs take the stored frames', async () => {
  const own = await executeJRangeVector();
  expect(`${safeStringify(own, 2)}\n`).toBe(fixture('j-range-v1.json'));
  const peers = await executePeerInputVector();
  expect(`${safeStringify(peers, 2)}\n`).toBe(fixture('peer-inputs-v1.json'));
  const cases = [...own.cases, ...peers.cases];
  // Forged frames leave no byte behind: the honest work commits the frame that it commits alone.
  const committed = (name: string, frame = 0) => {
    const { entityFrames, canonicalRuntimeStateHash, outbox } = cases.find(row => row.name === name)!.frames[frame]!;
    return { entityFrames, canonicalRuntimeStateHash, outbox };
  };
  expect(committed('a burst of forged frames is refused beside honest work')).toEqual(committed('a lost frame is sent again'));
  // The next frame is good only after the ACK in front of it. It stays, wherever the forged ones stand.
  const pair = committed('an ACK and the next frame of one Account', 1);
  expect(pair.entityFrames[0]?.txTypes).toEqual(['accountInput', 'accountInput']);
  for (const name of ['an ACK and the next frame before forged ones', 'an ACK and the next frame after forged ones', 'forged frames between an ACK and the next frame']) {
    expect(committed(name, 1)).toEqual(pair);
  }
  expect(committed('a cancel that must wait for the recipient, beside a forged payment', 1))
    .toEqual(committed('a payment through the Hub, then honest work', 1));
}, 60_000);

test('disputes a node starts itself and locks beside a dispute take the stored frames', async () => {
  expect(`${safeStringify(await executeDisputeVector(), 2)}\n`).toBe(fixture('disputes-v1.json'));
}, 60_000);

const FIXTURES = join(import.meta.dir, '../../../../rscore/fixtures/cross-j-entity-kinds');

// Rust replays these files, so each must still be what the TypeScript handlers answer today.
test.each([
  ['group-d-v1.json', executeCrossJEntityKindsGroupD],
  ['refusals-v1.json', executeCrossJRefusals],
] as const)('%s is the answer of the current cross-j Entity handlers', async (name, execute) => {
  const stored: unknown = await Bun.file(join(FIXTURES, name)).json();
  expect(JSON.parse(safeStringify(await execute()))).toEqual(stored);
});
