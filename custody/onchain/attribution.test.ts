import { expect, test } from 'bun:test';
import { id, toBeHex, toQuantity } from 'ethers';
import { cloneEntityState } from '../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../core/__tests__/helpers/jurisdiction/sealed-header';
import { deriveSignerAddressSync } from '../../core/account/crypto';
import type { EntityState } from '../../core/entity/types';
import { signEntityHashes, verifyHankoForHash } from '../../core/hanko/signing';
import { ethereumHeaderHash } from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { computeBatchHankoHash, encodeJBatch } from '../../core/jurisdiction/machine/batch';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../core/jurisdiction/machine/board-registry';
import { createEmptyEnv } from '../../core/runtime';
import {
  assertVerifiedReserveDeposit,
  assertVerifiedReserveTransfer,
  decodeVerifiedReserveTransfer,
  reserveAttributionDigest,
  verifyReserveAttribution,
} from './attribution';
import { verifyHankoBatchReceipt, type HankoReceiptEvidence } from './receipt';
import { hankoReceiptFixture } from './receipt.fixture';
import { fixture, reserveExample, single } from './attribution.fixture';

const { seed, issuer, custodyEntityId, hubEntityId, chainId, depository, amount } = reserveExample;
const note = 'Coffee · INV-7 | uid:usr_alice';

function advance(observer: EntityState, evidence: HankoReceiptEvidence) {
  const next = cloneEntityState(observer);
  const history = next.jHistoryFinality!;
  const board = next.certifiedBoardState!;
  const number = next.lastFinalizedJHeight + 1;
  const header = sealedHeader({ number, parentHash: history.tipBlockHash, stateRoot: id('next-state') });
  const timestamp = Number(evidence.header['timestamp']) + 1;
  header['timestamp'] = toQuantity(timestamp);
  header.hash = ethereumHeaderHash(header);
  next.timestamp = timestamp * 1000;
  next.lastFinalizedJHeight = history.finalizedThroughHeight = board.finalizedJHeight = number;
  history.tipBlockHash = board.finalizedJBlockHash = header.hash;
  return { next, proof: { ...evidence, descendants: [header] } };
}

for (const kind of ['r2r', 'r2c'] as const) {
  test(`${kind} keeps a proven transfer pending until the paying Entity signs the exact note`, async () => {
    const encoded = encodeJBatch(single(kind));
    const { receipt, context, sign } = await fixture(encoded);
    const pending = decodeVerifiedReserveTransfer(receipt, encoded, context);
    assertVerifiedReserveTransfer(pending);
    expect(pending).toMatchObject({
      kind,
      payer: issuer,
      amountMinor: amount,
      tokenId: 2,
      receivingEntity: custodyEntityId,
      encodedBatch: encoded,
      batchHash: receipt.batchHash,
      hubEntityId: kind === 'r2r' ? null : hubEntityId,
    });
    expect(Object.isFrozen(pending)).toBe(true);
    expect(() => assertVerifiedReserveDeposit(pending)).toThrow('TAG_REQUIRED');
    expect(() => assertVerifiedReserveTransfer({ ...pending })).toThrow('UNVERIFIED');
    const claim = await sign(note);
    for (const description of ['uid:usr_alice', 'Coffee · INV-7 | uid:usr_bob']) {
      await expect(verifyReserveAttribution(pending, { ...claim, description }, context)).rejects.toThrow(
        'TAG_SIGNATURE',
      );
    }
    const credited = await verifyReserveAttribution(pending, claim, context);
    assertVerifiedReserveDeposit(credited);
    expect(credited).toMatchObject({ eventKey: pending.eventKey, userId: 'usr_alice', description: note });
    expect(() => assertVerifiedReserveDeposit({ ...credited })).toThrow('UNVERIFIED');
    const retagged = await verifyReserveAttribution(pending, await sign('uid:usr_bob'), context);
    expect(retagged.eventKey).toBe(credited.eventKey);
  });
}

test('an execution is identified independently of block time and hex casing, and a different nonce needs a new tag', async () => {
  const encoded = encodeJBatch(single('r2r'));
  const a = await fixture(encoded);
  const b = await fixture(encoded, 7n, 124);
  const c = await fixture(encoded, 8n, 125);
  const first = decodeVerifiedReserveTransfer(a.receipt, encoded, a.context);
  const again = decodeVerifiedReserveTransfer(b.receipt, '0x' + encoded.slice(2).toUpperCase(), b.context);
  const other = decodeVerifiedReserveTransfer(c.receipt, encoded, c.context);
  expect(first.eventKey).toBe(again.eventKey);
  expect(first.eventKey).not.toBe(other.eventKey);
  const claim = await a.sign(note);
  await expect(verifyReserveAttribution(first, claim, b.context)).rejects.toThrow('RECEIPT_NOT_VERIFIED');
  const { next, proof } = advance(a.context.observerState, a.evidence);
  const context = { ...a.context, observerState: next };
  const laterReceipt = await verifyHankoBatchReceipt(next, proof);
  const rechecked = decodeVerifiedReserveTransfer(laterReceipt, first.encodedBatch, context);
  const delayed = await verifyReserveAttribution(rechecked, claim, context);
  expect(delayed).toMatchObject({ eventKey: first.eventKey, timestamp: first.timestamp, height: first.height });
  await expect(verifyReserveAttribution(other, claim, c.context)).rejects.toThrow('TAG_SIGNATURE');
  await expect(verifyReserveAttribution(other, claim, a.context)).rejects.toThrow('RECEIPT_NOT_VERIFIED');
});

test('the receipt commits the canonical batch, the beneficiary and exactly one collateral pair', async () => {
  const encoded = encodeJBatch(single('r2c'));
  const { receipt, context } = await fixture(encoded);
  expect(() => decodeVerifiedReserveTransfer(receipt, encodeJBatch(single('r2r')), context)).toThrow('BATCH_HASH');
  expect(() => decodeVerifiedReserveTransfer(receipt, encoded, { ...context, hubEntityId: issuer })).toThrow('PAIR');
  expect(() => decodeVerifiedReserveTransfer(receipt, encoded, { ...context, custodyEntityId: issuer })).toThrow(
    'OBSERVER',
  );
  const extraPair = single('r2c');
  extraPair.reserveToCollateral[0]!.pairs.push({ entity: issuer, amount });
  const multiple = single('r2r');
  multiple.reserveToCollateral = single('r2c').reserveToCollateral;
  const wrongOwner = single('r2r');
  wrongOwner.reserveToReserve[0]!.receivingEntity = issuer;
  const otherAsset = single('r2r');
  otherAsset.reserveToReserve[0]!.tokenId = 10001;
  const zero = single('r2r');
  zero.reserveToReserve[0]!.amount = 0n;
  for (const [bytes, reason] of [
    [encoded + '00', 'BATCH_ENCODING'],
    [encodeJBatch(extraPair), 'COLLATERAL_PAIR'],
    [encodeJBatch(multiple), 'SINGLE_OPERATION'],
    [encodeJBatch(wrongOwner), 'RECIPIENT'],
    [encodeJBatch(otherAsset), 'ASSET'],
    [encodeJBatch(zero), 'AMOUNT'],
  ] as const) {
    const proof = await fixture(bytes);
    expect(() => decodeVerifiedReserveTransfer(proof.receipt, bytes, proof.context)).toThrow(reason);
  }
});

test('missing, truncated, duplicate or noncanonical attribution cannot name a user', async () => {
  const encoded = encodeJBatch(single('r2r'));
  const { receipt, context, sign } = await fixture(encoded);
  const pending = decodeVerifiedReserveTransfer(receipt, encoded, context);
  const { hanko } = await sign(note);
  await expect(verifyReserveAttribution(pending, { description: note, hanko: '' }, context)).rejects.toThrow(
    'TAG_SIGNATURE',
  );
  for (const description of ['', 'uid:', 'uid:a | uid:b', 'uid:a.b', 'x uid:a', 'uid:a\n', 'uid:' + 'a'.repeat(97)]) {
    await expect(verifyReserveAttribution(pending, { description, hanko }, context)).rejects.toThrow('TAG_INVALID');
  }
  expect(() => assertVerifiedReserveDeposit(pending)).toThrow('TAG_REQUIRED');
});

test('a retired registered board within its grace window cannot direct a fresh custody credit', async () => {
  const env = createEmptyEnv(seed);
  const encoded = encodeJBatch(single('r2r'));
  const payer = toBeHex(1n, 32);
  const batchHash = computeBatchHankoHash(BigInt(chainId), depository, payer, encoded, 1n);
  const [observerState, evidence] = await hankoReceiptFixture({
    issuer: payer,
    batchHash,
    nonce: 1n,
    chainId,
    depository,
    height: 123,
    observerEntityId: custodyEntityId,
  });
  const jurisdiction = observerState.config.jurisdiction!;
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const nodes = getCertifiedBoardNodeStore(env);
  const genesis = applyCertifiedBoardRegistryEvent(undefined, nodes, jurisdiction, {
    type: 'FoundationBootstrapped',
    blockNumber: 1,
    blockHash: id('first'),
    transactionHash: id('deploy'),
    logIndex: 0,
    data: { recipient: signer, boardHash: issuer, controlTokenId: '1', dividendTokenId: String((1n << 255n) + 1n) },
  });
  cacheCertifiedBoardNodes(env, genesis.newNodes);
  observerState.certifiedBoardState!.boardRegistryRoot = genesis.state.boardRegistryRoot;
  const receipt = await verifyHankoBatchReceipt(observerState, evidence);
  const context = { env, observerState, custodyEntityId };
  const transfer = decodeVerifiedReserveTransfer(receipt, encoded, context);
  const digest = reserveAttributionDigest(receipt, note);
  const [hanko] = await signEntityHashes(env, payer, '1', [digest], {
    ...observerState,
    entityId: payer,
    config: { ...observerState.config, validators: [signer], shares: { [signer]: 1n } },
  });
  if (!hanko) throw new Error('SIGNATURE_MISSING');
  const claim = { description: note, hanko };
  assertVerifiedReserveDeposit(await verifyReserveAttribution(transfer, claim, context));
  const rotated = applyCertifiedBoardRegistryEvent(genesis.state, nodes, jurisdiction, {
    type: 'BoardActivated',
    blockNumber: 124,
    blockHash: id('second'),
    transactionHash: id('rotate'),
    logIndex: 0,
    data: {
      entityId: payer,
      previousBoardHash: issuer,
      newBoardHash: id('new-board'),
      previousBoardValidUntil: '1000',
      boardEpoch: '1',
      encodedBoard: '0x',
    },
  });
  cacheCertifiedBoardNodes(env, rotated.newNodes);
  const { next, proof } = advance(observerState, evidence);
  next.certifiedBoardState!.boardRegistryRoot = rotated.state.boardRegistryRoot;
  const active = { ...context, observerState: next };
  const latest = decodeVerifiedReserveTransfer(await verifyHankoBatchReceipt(next, proof), encoded, active);
  expect((await verifyHankoForHash(hanko, digest, payer, env, { observerState: next })).usedPreviousBoard).toBe(true);
  await expect(verifyReserveAttribution(latest, claim, active)).rejects.toThrow('TAG_SIGNATURE');
});
