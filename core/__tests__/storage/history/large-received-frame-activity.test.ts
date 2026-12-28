import { afterEach, expect, test } from 'bun:test';
import * as xln from '../../../runtime';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { readRuntimeActivityViewStatus } from '../../../node/storage/history/runtime-activity-view';
import { readRuntimeFrameReceipts } from '../../../node/api/runtime-adapter/frame-receipts';
import type { EntityTx } from '../../../types/entity-tx';
import { closeDevices } from '../../helpers/consensus/board-devices';
import { openPair, pay, settle } from '../../helpers/consensus/settlement-race';

afterEach(closeDevices);

const read = <T>(run: () => Promise<T>): Promise<T | string> => run().catch((error: Error) => error.message);

/** PEER sends `count` ordinary payments of 1 at once, so its Runtime puts them into one Account frame. */
test.each([5, 44, 45, 300])('the history of the receiver goes past one received frame of %i payments', async count => {
  const { left: peer, right: receiver, devices, accounts } = await openPair();
  const { env } = receiver;
  const before = accounts()[1].currentHeight;
  const payment: EntityTx = { type: 'directPayment', data: {
    targetEntityId: receiver.personal, tokenId: 1, amount: 1n, route: [peer.personal, receiver.personal], deliveryMode: 'direct',
  } };
  await xln.processRuntime(peer.env, [{ entityId: peer.personal, signerId: peer.signer, entityTxs: Array.from({ length: count }, () => structuredClone(payment)) }]);
  let largest = 0;
  const frames = new Map<number, number>();
  for (let round = 0; round < 40; round += 1) {
    for (const device of devices) await xln.processRuntime(device.env, []);
    const { currentFrame, currentHeight } = accounts()[1];
    if (currentHeight > before) frames.set(currentHeight, currentFrame.accountTxs.length);
    largest = Math.max(largest, encodeBuffer(currentFrame.accountTxs).byteLength);
  }
  await settle(devices);
  // One more ordinary payment: the view must also serve what comes later.
  await pay(peer, receiver, 1n);
  await settle(devices);
  const { offdelta } = accounts()[1].state.deltas.get(1)!;
  expect(offdelta === BigInt(count + 1) || offdelta === BigInt(-count - 1)).toBe(true);
  expect(env.infrastructure!.operatorStatus).toBeUndefined();

  const latest = await xln.getPersistedLatestHeight(env);
  const delivered = new Set<string>();
  for (let height = 1; height <= latest;) {
    const page = await readRuntimeFrameReceipts({
      latestHeight: () => xln.getPersistedLatestHeight(env),
      journals: (from, to) => xln.readPersistedRuntimeActivityJournals(env, from, to),
    }, { fromHeight: height, entityId: receiver.personal, eventNames: ['DirectPaymentReceived'] });
    for (const receipt of page.receipts) for (const log of receipt.logs) {
      expect(log.data).toMatchObject({ entityId: receiver.personal, fromEntity: peer.personal, tokenId: 1, amount: '1' });
      expect(log.data?.['description']).toBeUndefined();
      const id = log.data?.['paymentId'];
      if (typeof id !== 'string') throw new Error('RECEIPT_PAYMENT_ID_MISSING');
      delivered.add(id);
    }
    height = page.toHeight + 1;
  }
  expect(delivered.size).toBe(count + 1);
  const receipts = (): Promise<unknown> => read(async () => {
    let height = 1;
    let total = 0;
    while (height <= latest) {
      const page = await readRuntimeFrameReceipts({
        latestHeight: () => xln.getPersistedLatestHeight(env),
        journals: (from, to) => xln.readPersistedRuntimeActivityJournals(env, from, to),
      }, { fromHeight: height, limit: 200, entityId: receiver.personal });
      total += page.receipts.length;
      height = page.toHeight + 1;
    }
    return total > 0 ? 'read' : 'empty';
  });
  const live = { failure: env.infrastructure!.runtimeActivityViewFailure, head: (await readRuntimeActivityViewStatus(env))?.latestHeight };
  const page = await read(async () => (await xln.readPersistedRuntimeActivityPage(env, { limit: 20 })).latestHeight);
  const again = await read(async () => (await xln.readPersistedRuntimeActivityPage(env, { limit: 20 })).latestHeight);
  const head = (await readRuntimeActivityViewStatus(env))?.latestHeight;
  console.log('ACTIVITY', { count, frames: [...frames], largestTxBytes: largest, latest, live, page, again, head, receipts: await receipts() });
  expect({ page, again, receipts: await receipts(), head }).toEqual({ page: latest, again: latest, receipts: 'read', head: latest });
}, 60_000);
