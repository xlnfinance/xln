import { afterEach, expect, test } from 'bun:test';
import * as xln from '../../../../runtime';
import { deriveSignerKeySync } from '../../../../account/crypto';
import { prepareSignedBatch } from '../../../../hanko/batch';
import { createJAdapter } from '../../../../jurisdiction/adapter';
import { buildJEventObservationInput } from '../../../../jurisdiction/adapter/events/event-observation';
import { appendJHistoryRange, buildJHistoryRangeRuntimeInput } from '../../../../jurisdiction/adapter/events/history-ingress';
import { createEmptyBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { buildMoveTxs } from '../../../../../ui/src/runtime/financial/move';
import type { EntityTx } from '../../../../types/entity-tx';
import { boardNetwork, closeDevices, type Device } from '../../../helpers/consensus/board-devices';
import { approve, openPair, pay, settle, state, submit } from '../../../helpers/consensus/settlement-race';

afterEach(closeDevices);

const word = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;

/**
 * Two devices over a deployed Depository (in this process). OWNER has 100 of collateral in the Account with PEER and
 * asks for 10 back with the wallet's own Move. Both sides sign; the settlement waits in the unsigned J-batch draft.
 */
const openWithdrawal = async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: boardNetwork.chainId });
  await adapter.deployStack();
  const { depository, entityRegistry, account, clauseEvaluator } = adapter.addresses;
  const pair = await openPair({ ...boardNetwork, depositoryAddress: depository, entityRegistryAddress: entityRegistry }, { account, clauseEvaluator });
  const { left: peer, right: owner, devices } = pair;
  let nonce = 0n;
  let height = 0;
  const mineAndObserve = async (device: Device, batch: JBatch): Promise<void> => {
    const signed = prepareSignedBatch(batch, device.personal, `0x${Buffer.from(deriveSignerKeySync(device.seed, '1')).toString('hex')}`,
      BigInt(boardNetwork.chainId), depository, nonce);
    const receipt = await adapter.processBatch(device.personal, signed.encodedBatch, signed.hankoData, signed.nextNonce);
    nonce = signed.nextNonce;
    height += 1;
    const block = { blockNumber: height, blockHash: word(height) };
    const events = receipt.events.map(event => ({ ...event, ...block, transactionHash: word(1_000 + height) }));
    for (const { env } of devices) {
      const observed = buildJEventObservationInput(env, events, { ...block, adapterLabel: 'test' })!.input;
      xln.enqueueRuntimeInput(env, appendJHistoryRange(observed, buildJHistoryRangeRuntimeInput(env, [observed], height, block.blockHash,
        undefined, [{ jHeight: height, jBlockHash: block.blockHash }])?.input ?? null));
    }
    await settle(devices);
  };
  await adapter.debugFundReserves(owner.personal, 1, 200n);
  const deposit = createEmptyBatch();
  deposit.reserveToCollateral.push({ tokenId: 1, receivingEntity: owner.personal, pairs: [{ entity: peer.personal, amount: 100n }] });
  await mineAndObserve(owner, deposit);
  const accountOf = () => state(owner).accounts.get(peer.personal)!;
  const draft = () => state(owner).jBatchState!.batch;
  expect(accountOf().state.deltas.get(1)!.collateral).toBe(100n);

  // The wallet sends exactly this for "Account -> Reserve".
  const [move] = buildMoveTxs(owner.personal, {
    from: 'account', to: 'reserve', tokenId: 1, amount: 10n, sourceAccountId: peer.personal,
    targetHubId: '', targetEntityId: owner.personal, reserveRecipientId: owner.personal, externalRecipient: '', tokenAddress: '',
  } as unknown as Parameters<typeof buildMoveTxs>[1]);
  await submit(owner, move!);
  await settle(devices);
  if (accountOf().state.settlementWorkspace?.status !== 'submitted') {
    await approve(peer, owner);
    await settle(devices);
  }
  expect(accountOf().state.settlementWorkspace?.status).toBe('submitted');
  expect(draft().settlements.length + draft().collateralToReserve.length).toBe(1);
  return { adapter, pair, owner, peer, accountOf, draft, mineAndObserve };
};

const offdelta = (account: { state: { deltas: ReadonlyMap<number, { offdelta: bigint }> } }): bigint => account.state.deltas.get(1)!.offdelta;
const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => 'accepted', (error: Error) => error.message.slice(0, 200));

test('control: the withdrawal that stays in the draft settles on chain, and the Account pays again', async () => {
  const { adapter, pair, owner, peer, accountOf, draft, mineAndObserve } = await openWithdrawal();
  try {
    const batch = createEmptyBatch();
    batch.settlements.push(...draft().settlements);
    batch.collateralToReserve.push(...draft().collateralToReserve);
    await mineAndObserve(owner, batch);
    expect(accountOf().state.settlementWorkspace).toBeUndefined();
    const before = offdelta(accountOf());
    await pay(owner, peer, 5n);
    await settle(pair.devices);
    expect([offdelta(accountOf()) - before, before - offdelta(accountOf())]).toContain(5n);
  } finally { await adapter.close(); }
}, 120_000);

test('"Remove all" on the J-batch page leaves an Account that can still pay or still settle', async () => {
  const { adapter, pair, owner, peer, accountOf, draft } = await openWithdrawal();
  try {
    await submit(owner, { type: 'j_clear_batch', data: { reason: 'wallet' } } as EntityTx);
    await settle(pair.devices);
    const left = () => draft().settlements.length + draft().collateralToReserve.length;
    console.log('AFTER_CLEAR', { operations: left(), workspace: accountOf().state.settlementWorkspace?.status });

    // Every way out that the owner and the peer have, short of a dispute.
    const tried: Record<string, string> = {};
    const counterpartyEntityId = peer.personal;
    tried['settle_execute'] = await refusal(submit(owner, { type: 'settle_execute', data: { counterpartyEntityId } }));
    await settle(pair.devices);
    tried['settle_reject'] = await refusal(submit(owner, { type: 'settle_reject', data: { counterpartyEntityId } }));
    tried['peer settle_reject'] = await refusal(submit(peer, { type: 'settle_reject', data: { counterpartyEntityId: owner.personal } }));
    const c2r = { ops: [{ type: 'c2r' as const, tokenId: 1, amount: 10n }], executorIsLeft: owner.personal < peer.personal };
    tried['settle_propose'] = await refusal(submit(owner, { type: 'settle_propose', data: { counterpartyEntityId, ...c2r } }));
    await settle(pair.devices);
    const before = offdelta(accountOf());
    tried['payment'] = await refusal(pay(owner, peer, 5n));
    tried['peer payment'] = await refusal(pay(peer, owner, 7n));
    await settle(pair.devices);
    console.log('TRIED', tried, {
      messages: (state(owner) as unknown as { messages?: string[] }).messages?.slice(-8),
      mempool: accountOf().mempool.map(tx => tx.type), peerMempool: state(peer).accounts.get(owner.personal)!.mempool.map(tx => tx.type),
      halted: [owner, peer].map(({ env }) => env.infrastructure!.operatorStatus ?? 'no'),
    });
    expect({
      settlementQueued: left() === 1,
      paymentsCommitted: offdelta(accountOf()) !== before,
      workspace: accountOf().state.settlementWorkspace?.status,
    }).not.toEqual({ settlementQueued: false, paymentsCommitted: false, workspace: 'submitted' });
  } finally { await adapter.close(); }
}, 120_000);

test('j_abort_sent_batch(requeueToCurrent: false) can be re-queued via settle_execute and settled on chain', async () => {
  const { adapter, pair, owner, peer, accountOf, draft, mineAndObserve } = await openWithdrawal();
  try {
    const left = () => draft().settlements.length + draft().collateralToReserve.length;
    expect(left()).toBe(1);
    await submit(owner, { type: 'j_broadcast', data: {} } as EntityTx);
    await settle(pair.devices);
    expect(state(owner).jBatchState?.sentBatch).toBeDefined();
    expect(left()).toBe(0);

    await submit(owner, { type: 'j_abort_sent_batch', data: { requeueToCurrent: false, reason: 'test-drop' } } as EntityTx);
    await settle(pair.devices);
    expect(state(owner).jBatchState?.sentBatch).toBeUndefined();
    expect(left()).toBe(0);
    expect(accountOf().state.settlementWorkspace?.status).toBe('submitted');

    await submit(owner, { type: 'settle_execute', data: { counterpartyEntityId: peer.personal } } as EntityTx);
    await settle(pair.devices);
    expect(left()).toBe(1);

    const batch = createEmptyBatch();
    batch.settlements.push(...draft().settlements);
    batch.collateralToReserve.push(...draft().collateralToReserve);
    await mineAndObserve(owner, batch);
    expect(accountOf().state.settlementWorkspace).toBeUndefined();
    const before = offdelta(accountOf());
    await pay(owner, peer, 5n);
    await settle(pair.devices);
    expect([offdelta(accountOf()) - before, before - offdelta(accountOf())]).toContain(5n);
  } finally { await adapter.close(); }
}, 120_000);
