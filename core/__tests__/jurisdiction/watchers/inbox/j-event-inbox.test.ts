import { watcherLogFilters, matchesLogFilter, approvalTopic, transferTopic } from '../../../../jurisdiction/adapter/receipt/log-filters';
import { expect, test } from 'bun:test';
import { createEntityInboxes } from '../../../../jurisdiction/adapter/watcher/entity-inbox';
import { RpcTransportUnavailableError } from '../../../../jurisdiction/adapter/kernel/failure';
import { selectLogQuorum, type IndexedLogs } from '../../../../jurisdiction/adapter/receipt/log-quorum';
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

test('a quorum may outvote an offline index but cannot mask an internal failure', async () => {
  const vote = { keys: [], hits: new Set<number>() };
  const failed = new Error('LOG_DECODER_INVARIANT');
  const broken = await Promise.allSettled([vote, vote, Promise.reject(failed)]);
  expect(() => selectLogQuorum(broken, 2)).toThrow(failed);
  const offline = await Promise.allSettled([vote, vote, Promise.reject(new RpcTransportUnavailableError('RPC_BATCH_TIMEOUT'))]);
  expect(selectLogQuorum(offline, 2)).toEqual(vote);
});

test('two matching indexes beat an omission, split votes and missing quorum retry', () => {
  const select = (votes: IndexedLogs[], min: number) =>
    selectLogQuorum(votes.map(value => ({ status: 'fulfilled', value })), min);
  const empty = { keys: [], hits: new Set<number>() };
  const hit = { keys: ['log'], hits: new Set([7]) };
  expect(select([empty, hit, structuredClone(hit)], 2)).toEqual(hit);
  expect(() => select([empty, hit], 2)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => select([empty, hit], 1)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => select([{ ...hit, keys: ['a', 'b'] }, { ...hit, keys: ['a,b'] }], 2))
    .toThrow('J_LOG_QUORUM_UNAVAILABLE');
  expect(() => select([hit], 2)).toThrow('J_LOG_QUORUM_UNAVAILABLE');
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
