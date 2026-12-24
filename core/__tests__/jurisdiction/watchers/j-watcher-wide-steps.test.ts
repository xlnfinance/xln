import { expect, test } from 'bun:test';
import { readAuthenticatedReceiptRange } from '../../../jurisdiction/adapter/receipt-root';
import { maxLogStepBlocks } from '../../../jurisdiction/adapter/receipt/log-pages';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { CHAIN_ID, DEPOSITORY, createCountingNode } from '../../helpers/jurisdiction/counting-node';

type Node = Awaited<ReturnType<typeof createCountingNode>>;

/** Reads a gap as the watcher does: each step asks for all that is left and goes on after what it really covered. */
const catchUp = async (node: Node, from: number, to: number) => {
  const widths = new Map<string, number>();
  const heights: number[] = [];
  const steps: { from: number; through: number; eventBlocks: number }[] = [];
  while (from <= to) {
    const parent = { height: from - 1, hash: node.headerAt(from - 1).hash, finalized: false };
    const range = await readAuthenticatedReceiptRange(node.send, from, to, [DEPOSITORY],
      { chainId: CHAIN_ID, expectedParent: parent, indexedEvents: { checkpoints: () => [], widths } }, node.sendBatch);
    const through = range.headers.at(-1)!.jHeight;
    expect(range.headers.at(-1)!.jBlockHash).toBe(node.headerAt(through).hash);
    const blocks = [...new Set(range.logs.map(log => log.blockNumber))];
    expect(blocks.every(height => height >= from && height <= through)).toBe(true);
    heights.push(...range.logs.map(log => log.blockNumber));
    steps.push({ from, through, eventBlocks: blocks.length });
    from = through + 1;
  }
  return { heights, steps, widths };
};

const twoLogsEach = (events: number[]): number[] => events.flatMap(height => [height, height]);

test('a gap of a million blocks with five events costs a few round trips', async () => {
  const events = [150, 400_000, 400_100, 777_777, 1_000_050];
  const node = await createCountingNode({ events });
  const { heights, steps } = await catchUp(node, 101, 1_000_100);
  expect(heights).toEqual(twoLogsEach(events));
  expect(steps).toEqual([{ from: 101, through: 1_000_100, eventBlocks: 5 }]);
  expect(node.pages).toEqual([1_000_000]);
  expect(node.roundTrips).toBeLessThanOrEqual(5);
});

test('a node that answers 50 blocks at a time is read in parallel pages and loses nothing', async () => {
  const events = [101, 5_000, 5_001, 19_999, 20_100];
  const node = await createCountingNode({ events, maxRange: 50 });
  const { heights, steps, widths } = await catchUp(node, 101, 20_100);
  expect(heights).toEqual(twoLogsEach(events));
  expect(steps.at(-1)!.through).toBe(20_100);
  const width = widths.get('')!;
  expect(width).toBeGreaterThan(25);
  expect(width).toBeLessThanOrEqual(50);
  // The width is found once, in single requests. After that only the last page of a step tries a wider one.
  expect(node.refused).toBeLessThanOrEqual(10 + steps.length);
  expect(node.peak).toBe(8);
  expect(steps.length).toBeLessThanOrEqual(Math.ceil(20_000 / (width * 63)));
});

test('the width grows again when the limit of a node has gone', async () => {
  const node = await createCountingNode({ events: [500_000], maxRange: 100 });
  const widths = new Map<string, number>();
  const read = (from: number) => readAuthenticatedReceiptRange(node.send, from, 1_000_000, [DEPOSITORY],
    { chainId: CHAIN_ID, indexedEvents: { checkpoints: () => [], widths } }, node.sendBatch);
  const first = (await read(1_001)).headers.at(-1)!.jHeight;
  const narrow = widths.get('')!;
  expect(narrow).toBeLessThanOrEqual(100);
  node.maxRange = Number.POSITIVE_INFINITY;
  await read(first + 1);
  expect(widths.get('')).toBe(narrow * 2);
});

test('a node that refuses even one block fails the step and leaves no width behind', async () => {
  const node = await createCountingNode({ events: [], maxRange: 0 });
  const widths = new Map<string, number>();
  await expect(readAuthenticatedReceiptRange(node.send, 2, 1_000_001, [DEPOSITORY],
    { chainId: CHAIN_ID, indexedEvents: { checkpoints: () => [], widths } }, node.sendBatch)).rejects.toThrow('limited to a 0 range');
  expect(node.pages).toHaveLength(20);
  expect(widths.size).toBe(0);
});

test('pressure halves what a step can really read from a narrow node, not a gap of millions', () => {
  expect(maxLogStepBlocks(new Map())).toBe(Number.MAX_SAFE_INTEGER);
  expect(maxLogStepBlocks(new Map([['', 39], ['https://peer.example', 1_000_000]]))).toBe(39 * 64);
});

test('a gap with 2000 blocks of events is read in bounded steps and loses none', async () => {
  const events = Array.from({ length: 2_000 }, (_, index) => 1_000 + index * 37);
  const node = await createCountingNode({ events });
  const { heights, steps } = await catchUp(node, 2, 100_000);
  expect(heights).toEqual(twoLogsEach(events));
  expect(Math.max(...steps.map(step => step.eventBlocks))).toBe(256);
  expect(steps).toHaveLength(8);
  // The quiet blocks after the last one that was read belong to the same step.
  expect(steps[0]).toEqual({ from: 2, through: events[256]! - 1, eventBlocks: 256 });
});

test('a list of logs that a node cuts silently inside a block never passes', async () => {
  const node = await createCountingNode({ events: [2_000, 3_000] });
  node.tamper = logs => logs.slice(0, -1);
  await expect(catchUp(node, 101, 1_000_000)).rejects.toThrow('J_RECEIPT_INDEX_MISMATCH');
});

test('an outage in one page fails the step and says nothing about the width', async () => {
  const node = await createCountingNode({ events: [], maxRange: 50 });
  const { widths } = await catchUp(node, 2, 1_000);
  const width = widths.get('')!;
  const { sendBatch } = node;
  const failing = async (calls: Parameters<typeof sendBatch>[0]) => {
    const query = calls.find(call => call.method === 'eth_getLogs')?.params[0] as { fromBlock: string } | undefined;
    if (query && Number(query.fromBlock) > 1_100) throw new RpcTransportUnavailableError('RPC_BATCH_HTTP_429');
    return sendBatch(calls);
  };
  await expect(readAuthenticatedReceiptRange(node.send, 1_001, 2_000, [DEPOSITORY],
    { chainId: CHAIN_ID, indexedEvents: { checkpoints: () => [], widths } }, failing)).rejects.toThrow('RPC_BATCH_HTTP_429');
  expect(widths.get('')).toBe(width);
});

test('the boundaries that a board signs follow the covered height, not the requested one', async () => {
  const events = Array.from({ length: 300 }, (_, index) => 1_000 + index * 10);
  const node = await createCountingNode({ events });
  const asked: number[] = [];
  const range = await readAuthenticatedReceiptRange(node.send, 2, 100_000, [DEPOSITORY], {
    chainId: CHAIN_ID,
    indexedEvents: { widths: new Map(), checkpoints: through => { asked.push(through); return [through - through % 100]; } },
  }, node.sendBatch);
  const through = events[256]! - 1;
  expect(asked).toEqual([through]);
  const heights = range.headers.map(header => header.jHeight);
  expect(heights.at(-1)).toBe(through);
  expect(heights).toContain(through - through % 100);
  expect(heights).toContain(events[0]! + 1);
});
