import { expect, test } from 'bun:test';
import { decodeRlp, encodeRlp, id, toQuantity } from 'ethers';
import { sealedHeader } from '../../core/__tests__/helpers/jurisdiction/sealed-header';
import { XLNC_CHAIN_ID } from '../../core/jurisdiction/adapter/chain-ids';
import { ethereumHeaderHash } from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { cloneEntityState } from '../../core/__tests__/helpers/entity-account-map';
import { hankoReceiptFixture } from './receipt.fixture';
import { assertVerifiedHankoBatch, verifyHankoBatchReceipt } from './receipt';

const input = {
  issuer: id('payer'),
  batchHash: id('batch'),
  nonce: 1n << 92n,
  chainId: 31337,
  depository: '0x' + '4a'.repeat(20),
  height: 96,
  timestamp: 1_796_000_000,
};

test('a finalized proof binds the exact Depository log, stack, height and timestamp for type 0 and typed receipts', async () => {
  for (const type of [0, 2]) {
    const [observer, evidence] = await hankoReceiptFixture({ ...input, type });
    const receipt = await verifyHankoBatchReceipt(observer, evidence);
    expect(receipt).toMatchObject({
      ...input,
      blockHash: evidence.header['hash'],
      stackKey: observer.certifiedBoardState?.stackKey,
    });
    expect(Object.isFrozen(receipt)).toBe(true);
    assertVerifiedHankoBatch(receipt, observer);
    expect(() => assertVerifiedHankoBatch({ ...receipt }, observer)).toThrow('NOT_VERIFIED');
    expect(() => assertVerifiedHankoBatch(receipt, cloneEntityState(observer))).toThrow('NOT_VERIFIED');
    const board = observer.certifiedBoardState;
    if (!board) throw new Error('MISSING_TEST_BOARD');
    board.boardRegistryRoot = id('new board');
    expect(() => assertVerifiedHankoBatch(receipt, observer)).toThrow('NOT_VERIFIED');
  }
});

test('a valid proof from another header cannot choose its own root, timestamp, height or transaction index', async () => {
  const [state, evidence] = await hankoReceiptFixture(input);
  const [, other] = await hankoReceiptFixture({ ...input, nonce: 2n });
  await expect(verifyHankoBatchReceipt(state, other)).rejects.toThrow('HEADER_MISMATCH');
  for (const change of [{ timestamp: '0x1' }, { number: '0x1' }, { receiptsRoot: other.proof.receiptsRoot }]) {
    const header = { ...evidence.header, ...change };
    await expect(verifyHankoBatchReceipt(state, { ...evidence, header })).rejects.toThrow('HEADER_MISMATCH');
  }
  for (const change of [
    { transactionIndex: 1 },
    { proofNodes: [] },
    { encodedReceipt: other.proof.encodedReceipt },
    { receiptLogIndex: 0 },
    { receiptLogIndex: 2 },
    { receiptLogIndex: -1 },
  ]) {
    const proof = { ...evidence.proof, ...change };
    await expect(verifyHankoBatchReceipt(state, { ...evidence, proof })).rejects.toThrow();
  }
});

test('membership cannot turn a failed receipt, a different emitter or a zero nonce into an execution', async () => {
  for (const change of [{ status: 0 }, { emitter: '0x' + '73'.repeat(20) }, { nonce: 0n }]) {
    const [state, evidence] = await hankoReceiptFixture({ ...input, ...change });
    await expect(verifyHankoBatchReceipt(state, evidence)).rejects.toThrow('CUSTODY_RECEIPT_');
  }
});

test('only the committed local finality and matching board can authenticate the receipt', async () => {
  const [state, evidence] = await hankoReceiptFixture(input);
  const { jurisdiction } = state.config;
  const board = state.certifiedBoardState;
  if (!jurisdiction || !board) throw new Error('MISSING_TEST_STACK');
  const absent = cloneEntityState(state);
  delete absent.jHistoryFinality;
  absent.lastFinalizedJHeight = 0;
  await expect(verifyHankoBatchReceipt(absent, evidence)).rejects.toThrow('ANCHOR_MISMATCH');
  for (const candidate of [
    { ...state, lastFinalizedJHeight: input.height + 1 },
    { ...state, config: { ...state.config, jurisdiction: { ...jurisdiction, chainId: 1 } } },
    { ...state, certifiedBoardState: { ...board, finalizedJBlockHash: id('other') } },
    { ...state, certifiedBoardState: { ...board, eventHistoryRoot: id('other') } },
  ])
    await expect(verifyHankoBatchReceipt(candidate, evidence)).rejects.toThrow();
  const checking = verifyHankoBatchReceipt(state, evidence);
  board.boardRegistryRoot = id('board changed while verifying the MPT proof');
  await expect(checking).rejects.toThrow('NOT_VERIFIED');
});

test('an older receipt keeps its own timestamp and must reach the certified tip via every parent hash', async () => {
  const [state, evidence] = await hankoReceiptFixture(input);
  const history = state.jHistoryFinality;
  const board = state.certifiedBoardState;
  if (!history || !board) throw new Error('MISSING_TEST_STACK');
  const receiptHash = history.tipBlockHash;
  function child(offset: number, parentHash: string) {
    const header = sealedHeader({ number: input.height + offset, parentHash, stateRoot: id('state' + offset) });
    header['timestamp'] = toQuantity(input.timestamp + offset * 30);
    header.hash = ethereumHeaderHash(header);
    return header;
  }
  const path = [];
  for (let i = 1; i <= 256; ++i) {
    const next = child(i, history.tipBlockHash);
    path.push(next);
    history.tipBlockHash = board.finalizedJBlockHash = next.hash;
  }
  state.lastFinalizedJHeight = history.finalizedThroughHeight = board.finalizedJHeight = input.height + path.length;
  const result = await verifyHankoBatchReceipt(state, { ...evidence, descendants: path });
  expect(result).toMatchObject({ ...input, blockHash: receiptHash });
  for (const descendants of [[], path.slice(1), path.toReversed(), [child(1, id('fork')), ...path.slice(1)]]) {
    await expect(verifyHankoBatchReceipt(state, { ...evidence, descendants })).rejects.toThrow();
  }
  const extra = child(257, history.tipBlockHash);
  await expect(verifyHankoBatchReceipt(state, { ...evidence, descendants: [...path, extra] })).rejects.toThrow(
    'RECEIPT_RANGE',
  );
});

test('the trusted XLNC chain selects QBFT header validation, including the seals omitted from its block ID', async () => {
  const [state, evidence] = await hankoReceiptFixture({ ...input, chainId: XLNC_CHAIN_ID });
  const result = await verifyHankoBatchReceipt(state, evidence);
  expect(result.chainId).toBe(XLNC_CHAIN_ID);
  const extra = evidence.header['extraData'];
  if (typeof extra !== 'string') throw new Error('MISSING_QBFT_EXTRA');
  const decoded = decodeRlp(extra);
  if (!Array.isArray(decoded) || !Array.isArray(decoded[4])) throw new Error('MISSING_QBFT_SEALS');
  decoded[4].pop();
  evidence.header['extraData'] = encodeRlp(decoded);
  await expect(verifyHankoBatchReceipt(state, evidence)).rejects.toThrow('XLNC_HEADER_QUORUM');
});

test('H13 consecutive blocks sharing the same second timestamp are accepted', async () => {
  const [state, evidence] = await hankoReceiptFixture(input);
  const history = state.jHistoryFinality;
  const board = state.certifiedBoardState;
  if (!history || !board) throw new Error('MISSING_TEST_STACK');
  const child = sealedHeader({ number: input.height + 1, parentHash: history.tipBlockHash, stateRoot: id('same-sec') });
  child['timestamp'] = toQuantity(input.timestamp);
  child.hash = ethereumHeaderHash(child);
  history.tipBlockHash = board.finalizedJBlockHash = child.hash;
  state.lastFinalizedJHeight = history.finalizedThroughHeight = board.finalizedJHeight = input.height + 1;
  const result = await verifyHankoBatchReceipt(state, { ...evidence, descendants: [child] });
  expect(result).toMatchObject({ ...input, blockHash: evidence.header['hash'] });
});
