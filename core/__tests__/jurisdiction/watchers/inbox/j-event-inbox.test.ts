import { watcherLogFilters, matchesLogFilter, approvalTopic, transferTopic } from '../../../../jurisdiction/adapter/receipt/log-filters';
import { expect, test } from 'bun:test';
import { createEntityInboxes } from '../../../../jurisdiction/adapter/events/entity-inbox';
import { selectLogQuorum } from '../../../../jurisdiction/adapter/receipt/log-quorum';
import { recordValidatorJHistory } from '../../../../jurisdiction/machine/local-history';

const sender = `0x${'aa'.repeat(32)}`;
const counterentity = `0x${'bb'.repeat(32)}`;
const other = `0x${'cc'.repeat(32)}`;
const depository = `0x${'dd'.repeat(20)}`;

test('both dispute participants see every phase, even with no local signer', () => {
  const stream = createEntityInboxes(1);
  const readers = [sender, counterentity, other].map(stream.follow);
  const phases = ['DisputeStarted', 'CounterDisputeRegistered', 'DisputeFinalized'];
  const events = phases.map((name, logIndex) => ({
    name, args: { sender, counterentity }, blockNumber: 14, blockHash: other, logIndex, transactionHash: sender,
  }));
  stream.publish(depository, 1, 14, events);
  stream.publish(depository, 14, 14, events);
  expect(readers.map(reader => reader.drain().entries.map(entry => entry.type))).toEqual([phases, phases, []]);
  const bad = { ...events[0]!, args: { sender, counterentity, get details(): string { throw new Error('decode'); } } };
  stream.publish(depository, 14, 14, [bad, events[1]!]);
  expect(readers[0]!.drain()).toMatchObject({ dropped: 1, entries: [{ type: phases[1] }] });
  readers.forEach(reader => reader.close());
  expect(stream.active()).toBe(false);
});

test('two matching indexes beat an omission, split votes and missing quorum retry', () => {
  const empty = { through: 9, logs: new Map<string, number>() };
  const hit = { through: 9, logs: new Map([['log', 7]]) };
  expect(selectLogQuorum([empty, hit, structuredClone(hit)], 2)).toEqual(hit);
  expect(() => selectLogQuorum([empty, hit], 2)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => selectLogQuorum([empty, hit], 1)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => selectLogQuorum([{ ...hit, logs: new Map([['a', 7], ['b', 7]]) }, { ...hit, logs: new Map([['a,b', 7]]) }], 2))
    .toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => selectLogQuorum([hit], 2)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
});

test('indexes that reach differently far agree as far as enough of them reach, and a short one still objects', () => {
  const vote = (through: number, ...logs: [string, number][]) => ({ through, logs: new Map(logs) });
  const wide = vote(1_000, ['a', 7], ['b', 900]);
  // Two wide indexes are not held back by a narrow one, whether it agrees or omits a log.
  expect(selectLogQuorum([wide, structuredClone(wide), vote(50, ['a', 7])], 2)).toEqual(wide);
  expect(selectLogQuorum([wide, structuredClone(wide), vote(50)], 2)).toEqual(wide);
  // One wide index has its second vote only as far as the narrow one reaches.
  expect(selectLogQuorum([wide, vote(50, ['a', 7])], 2)).toEqual(vote(50, ['a', 7]));
  expect(() => selectLogQuorum([wide, vote(50)], 2)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  // Where one vote is enough, a contradiction is a split over the shared blocks and never a win for the wider index.
  expect(() => selectLogQuorum([wide, vote(50)], 1)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(selectLogQuorum([wide, vote(50, ['a', 7])], 1)).toEqual(wide);
});

test('a million empty blocks cost one local anchor, a later isolated receipt cannot fill a hole', () => {
  const page = { jurisdictionRef: 'stack:1:' + depository, tipBlockHash: other, blocks: [] };
  const first = recordValidatorJHistory(undefined, { ...page, coveredFrom: 1, scannedThroughHeight: 1_000_000 });
  expect(first.blockHashes.size).toBe(1);
  const ahead = recordValidatorJHistory(first, { ...page, scannedThroughHeight: 2_000_000 });
  expect(ahead.contiguousThroughHeight).toBe(1_000_000);
  expect(() => recordValidatorJHistory(ahead, {
    ...page, coveredFrom: 1_000_002, scannedThroughHeight: 2_000_000,
  })).toThrow('J_HISTORY_LOCAL_RANGE_GAP');
});

test('token traffic is limited to tracked owners in either direction', () => {
  const token = `0x${'ee'.repeat(20)}`;
  const addresses = new Set([depository, token]);
  const owner = `0x${'00'.repeat(12)}${'ff'.repeat(20)}`;
  const wallet = { tokens: [token], owners: [] as string[] };
  expect(watcherLogFilters(addresses, 1, 12, wallet).map(f => f.address)).toEqual([[depository]]);
  wallet.owners.push('0x' + owner.slice(-40));
  const filters = watcherLogFilters(addresses, 1, 12, wallet);
  const hits = (...topics: string[]) =>
    filters.filter(filter => matchesLogFilter({ address: token, topics, data: '0x' }, filter)).length;
  expect(hits(transferTopic, sender, counterentity)).toBe(0);
  expect(hits(transferTopic, sender, owner)).toBe(1);
  expect(hits(transferTopic, owner, sender)).toBe(1);
  expect(hits(transferTopic, owner, owner)).toBe(2);
  expect(hits(approvalTopic, sender, owner)).toBe(0);
  expect(hits(approvalTopic, owner, sender)).toBe(1);
});
