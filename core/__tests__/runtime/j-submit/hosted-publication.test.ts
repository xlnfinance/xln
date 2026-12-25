import { awaitingTargetObservation } from '../../../api/server/hosted-wallet/journey/view';
import { expect, test } from 'bun:test';
import { startRuntimeAdapterRpc } from '../../helpers/runtime-jadapter';
import { payoutLogPages, readMinedWithdrawal } from '../../../api/server/hosted-wallet/payout/logs';
import { JsonRpcProvider, keccak256, getAddress, zeroPadValue } from 'ethers';
import { readHostedEvmBatchOperation } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import { readJourneyFeeCeilings, withinJourneyFees } from '../../../api/server/hosted-wallet/journey/fees';
import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { safeStringify } from '../../../protocol/serialization';
import {
  authorizedSlots,
  checkDepositRecovery,
  checkRenewal,
  recoveryPrefix,
  sepoliaCeilings,
} from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import {
  checkBatch,
  orderedSlots,
  order,
  type Slot,
} from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/policy';
import { attemptUrl } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/writer';

const hub = '0x' + 'ab'.repeat(32);
const owner = '0x' + 'cd'.repeat(32);

test('only the single exact source refund can wait for a standalone wallet exit', () => {
  const payer = getAddress('0x' + 'ab'.repeat(20));
  const exit = { tokenId: 1, amount: 1_000_000n, receivingEntity: zeroPadValue(payer, 32).toLowerCase() };
  const batch = createEmptyBatch();
  const operation = () => readHostedEvmBatchOperation(batch, owner, payer);
  batch.reserveToExternalToken.push(exit);
  expect(operation()).toBe('refundExit');
  for (const change of [{ amount: 999_999n }, { tokenId: 2 }, { receivingEntity: hub }]) {
    batch.reserveToExternalToken[0] = { ...exit, ...change };
    expect(operation()).toBeUndefined();
  }
  batch.reserveToExternalToken[0] = exit;
  batch.reserveToExternalToken.push(exit);
  expect(operation()).toBeUndefined();
});

function cover(amount: bigint, counterparty = owner) {
  const batch = createEmptyBatch();
  batch.reserveToCollateral.push({
    tokenId: 1,
    receivingEntity: hub,
    pairs: [{ entity: counterparty, amount }],
  });
  return encodeJBatch(hub, batch);
}

test('Hosted cover uses the Hub WAL slot and commits one exact target before withdrawal', () => {
  expect(order).toEqual(['approval', 'e2r', 'r2c', 'cover', 'withdrawal']);
  const batch = cover(899_801n);
  const payer = getAddress('0x' + 'ba'.repeat(20));
  const slot: Slot = {
    step: order[3],
    position: 4,
    chainId: 421614,
    payer,
    nonce: 0,
    tokenId: 1,
    amountAtomic: '899801',
    txType: 2,
    valueWei: '0',
    gasLimit: '2000000',
    ...sepoliaCeilings.cover,
    maximumWei: '100000000000000',
    selector: '0x7a4ef025',
    call: {
      to: '0x' + 'fe'.repeat(20),
      entityId: hub,
      entityNonce: '1',
      batchHash: keccak256(batch),
      receivingEntity: hub,
      counterparty: owner,
    },
  };
  const url = attemptUrl(8080, slot);
  expect(url.href).toBe(
    'http://127.0.0.1:8080/api/control/evm-attempts?chainId=421614&nonce=0&payer=' + payer.toLowerCase(),
  );
  expect(checkBatch(slot, batch, 1n)).toBe(hub);
  expect(() => checkBatch(slot, batch, 2n)).toThrow();
  expect(() => checkBatch(slot, cover(899_802n), 1n)).toThrow();
  expect(() => checkBatch(slot, cover(899_801n, hub), 1n)).toThrow();
});

test('Sepolia cover and withdrawal cannot inherit the source tip allowance', () => {
  const caps = readJourneyFeeCeilings(safeStringify(sepoliaCeilings));
  const source = { maxFeePerGas: 23_000_000n, maxPriorityFeePerGas: 100n };
  expect(withinJourneyFees(source, caps.source)).toBe(true);
  expect(withinJourneyFees({ ...source, maxPriorityFeePerGas: 101n }, caps.source)).toBe(false);
  for (const limit of [caps.target, caps.cover]) {
    const target = { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 0n };
    expect(withinJourneyFees(target, limit)).toBe(true);
    expect(withinJourneyFees({ ...target, maxPriorityFeePerGas: 1n }, limit)).toBe(false);
    expect(withinJourneyFees({ ...target, maxFeePerGas: 50_000_001n }, limit)).toBe(false);
  }
});

test('Source recovery binds the original calls and only the unspent slots at each stage', () => {
  const payer = '0x' + 'ab'.repeat(20);
  const to = '0x' + 'cd'.repeat(20);
  const source = {
    entityId: owner,
    hubEntityId: hub,
    chainId: 11155111,
    tokenId: 1,
    tokenAddress: payer,
    depositoryAddress: to,
    entityProviderAddress: to,
  };
  const gas = { nonce: 0, gasLimit: 2000000n, maxFeePerGas: 50000000n, maxPriorityFeePerGas: 0n };
  const original = {
    runId: 'approved',
    runtimeId: payer,
    recipient: payer,
    source,
    target: { ...source, chainId: 421614 },
    amount: 1000000n,
    targetGross: 999900n,
    expectedPayout: 899801n,
    minimumPayout: 850000n,
    hubFee: 100099n,
    makerRouteHash: owner,
    makerExpiresAt: 1000,
    priceTicks: 1n,
    expiresAt: 200,
    policyVersion: 1,
    hubTariffHash: hub,
    sourceGas: { ...gas, approvalGasLimit: 280036n, maxFeePerGas: 23000000n, maxPriorityFeePerGas: 100n },
    coverPayer: to,
    targetGas: gas,
    coverGas: gas,
    calls: {
      approval: { to: payer, data: '0x' },
      e2r: { to, batchHash: owner, entityNonce: 1n },
      r2c: { to, batchHash: hub, entityNonce: 2n },
      withdrawal: { to, entityNonce: 1n },
    },
  };
  const input = { terms: original, approvalHash: owner, depositHash: hub, collateralHash: '0x' + 'ef'.repeat(32) };
  const recover = (coverHash: string) => recoveryPrefix({ stage: 'cross-j', input: { ...input, coverHash } });
  expect(() => recover(input.collateralHash)).toThrow('Duplicate recovery transaction');
  expect(() => recover('0x' + '12'.repeat(32))).toThrow('Covered recovery requires both Account closes');
  expect(recoveryPrefix({ stage: 'cross-j', input })).toEqual({
    hashes: [owner, hub, input.collateralHash],
    settlement: undefined,
  });
  const terms = { ...original, expiresAt: 400, sourceGas: { ...original.sourceGas, approvalGasLimit: 0n } };
  const plan = orderedSlots(original, 1n);
  const approval = {
    runId: original.runId,
    stage: 'e2r' as const,
    slots: plan.slice(1),
    digest: owner,
    expiresAt: 400,
  };
  expect(authorizedSlots(terms, approval, 1n).slice(1)).toEqual(plan.slice(1));
  expect(() => authorizedSlots(terms, { ...approval, slots: plan }, 1n)).toThrow();
  expect(() => authorizedSlots(terms, { ...approval, slots: plan.slice(2) }, 1n)).toThrow();
  const reserve = { ...approval, stage: 'r2c' as const, slots: plan.slice(2) };
  expect(authorizedSlots(terms, reserve, 1n).slice(2)).toEqual(plan.slice(2));
  // 13-09 rechecked nonce zero after restoring the deposited reserve, publishing
  // R2C and renewing for Cross-J. Only the original slot carries its mined gas.
  expect(authorizedSlots(terms, reserve, 1n)[0]!.gasLimit).toBe('0');
  expect(authorizedSlots(terms, reserve, 1n, original)).toEqual(plan);
  expect(authorizedSlots(terms, reserve, 1n, original)[0]!.gasLimit).toBe('280036');
  expect(() => authorizedSlots(terms, { ...reserve, slots: plan }, 1n, original)).toThrow();
  expect(() => authorizedSlots(terms, reserve, 1n, { ...original, recipient: to })).toThrow();
  for (const skip of [0, 1, 3, 4]) {
    expect(() => authorizedSlots(terms, { ...reserve, slots: plan.slice(skip) }, 1n)).toThrow();
  }
  const collateral = { ...approval, stage: 'cross-j' as const, slots: plan.slice(3) };
  expect(authorizedSlots(terms, collateral, 1n).slice(3)).toEqual(plan.slice(3));
  for (const skip of [0, 1, 2, 4]) {
    expect(() => authorizedSlots(terms, { ...collateral, slots: plan.slice(skip) }, 1n)).toThrow();
  }
  const cover = { ...collateral, stage: 'cover' as const };
  expect(() => authorizedSlots(terms, cover, 1n, original)).toThrow('COVER_REQUIRES_SETTLED_PREFIX');
  expect(() => authorizedSlots(terms, cover, 1n)).toThrow('COVER_REQUIRES_SETTLED_PREFIX');
  // A stopped Hub already owns the mined cover nonce. Only the wallet's
  // original withdrawal can follow, even if the opening deadline has passed.
  const closed = { makerRouteHash: hub, makerExpiresAt: 350 };
  const payout = { ...terms, ...closed, coverGas: { ...gas, nonce: 1 } };
  const last = { ...approval, stage: 'withdrawal' as const, slots: plan.slice(4) };
  checkRenewal(original, payout, closed);
  expect(authorizedSlots(payout, last, 1n).slice(4)).toEqual(last.slots);
  expect(() => authorizedSlots(payout, { ...last, slots: plan.slice(3) }, 1n)).toThrow();
  for (const change of [{ coverGas: gas }, { targetGas: { ...gas, nonce: 1 } }, { makerRouteHash: owner }])
    expect(() => checkRenewal(original, { ...payout, ...change }, closed)).toThrow();
  checkDepositRecovery(original, terms);
  for (const change of [
    { sourceGas: original.sourceGas },
    { recipient: to },
    { runId: 'different' },
    { makerRouteHash: hub },
    { calls: { ...terms.calls, e2r: { ...terms.calls.e2r, batchHash: hub } } },
    { sourceGas: { ...terms.sourceGas, maxFeePerGas: 23000001n } },
  ])
    expect(() => checkDepositRecovery(original, { ...terms, ...change })).toThrow();
});

test('13-09 payout bounds every log query and preserves competing sends across the full deployment history', () => {
  const first = 336046997;
  const head = 339105992;
  expect(payoutLogPages(first, head, 0).next()).toEqual({ done: true, value: [] });
  const sends = [first, first + 9, first + 10, head - 181, head - 10, head - 9, head, head];
  const scan = payoutLogPages(first, head, sends.length);
  let page = scan.next();
  let probes = 0;
  while (!page.done) {
    const at = page.value;
    expect(at).toBeGreaterThanOrEqual(first);
    expect(at).toBeLessThan(head);
    expect(++probes).toBeLessThan(200);
    page = scan.next(sends.filter(block => block <= at).length);
  }
  const pages = page.value;
  for (const [i, range] of pages.entries()) {
    expect(range.fromBlock).toBeGreaterThan(i ? pages[i - 1]!.toBlock : first - 1);
    expect(range.toBlock - range.fromBlock).toBeLessThan(10);
  }
  for (const block of sends)
    expect(pages.filter(p => p.fromBlock <= block && p.toBlock >= block)).toHaveLength(1);
  const moved = payoutLogPages(first, head, 1);
  expect(moved.next().value).toBe(head - 10);
  expect(() => moved.next(2)).toThrow('HOSTED_PAYOUT_LOG_NONCE_CHANGED');
});

test('a certified cover height shortens payout lookup without masking an additional send', () => {
  const block = 339111089;
  const tip = block + 55100;
  for (const sends of [[block], [block, tip - 1], [block - 50, block], [tip]]) {
    const scan = payoutLogPages(block - 3000000, tip, sends.length, block);
    let result = scan.next();
    let probes = 0;
    while (!result.done) {
      const height = result.value;
      probes++;
      result = scan.next(sends.filter(n => n <= height).length);
    }
    const pages = result.value;
    for (const n of sends) expect(pages.filter(p => p.fromBlock <= n && n <= p.toBlock)).toHaveLength(1);
    if (sends.length === 1 && sends[0] === block) expect(probes).toBe(2);
  }
  const bad = payoutLogPages(block - 10, tip, 1, block);
  expect(bad.next().value).toBe(block);
  expect(() => bad.next(2)).toThrow('HOSTED_PAYOUT_LOG_NONCE_CHANGED');
});

test('a pending Hub cover must not solicit a base ACK vote before its J event at block 914', () => {
  expect(awaitingTargetObservation(false, undefined, null, undefined, 900)).toBe(false);
  expect(awaitingTargetObservation(true, undefined, null, undefined, 900)).toBe(true);
  expect(awaitingTargetObservation(true, 914, null, undefined, 913)).toBe(true);
  expect(awaitingTargetObservation(true, 914, null, undefined, 914)).toBe(false);
  const withdrawal = '0x' + 'ab'.repeat(32);
  expect(awaitingTargetObservation(true, 914, withdrawal, undefined, 915)).toBe(true);
  expect(awaitingTargetObservation(true, 914, withdrawal, 920, 919)).toBe(true);
  expect(awaitingTargetObservation(true, 914, withdrawal, 920, 920)).toBe(false);
});

test('a later pending or mined wallet send cannot hide an earlier withdrawal receipt', async () => {
  const node = await startRuntimeAdapterRpc();
  const provider = new JsonRpcProvider(node.rpcUrl, 31337, { staticNetwork: true, cacheTimeout: -1 });
  try {
    await provider.send('anvil_setIntervalMining', [0]);
    await provider.send('evm_setAutomine', [true]);
    const signer = await provider.getSigner(0);
    const wallet = signer.address.toLowerCase();
    const first = await signer.sendTransaction({ to: wallet, value: 0n });
    const mined = await provider.getTransaction(first.hash);
    if (!mined?.blockNumber) throw new Error('EXPECTED_MINED_TRANSACTION');
    const height = mined.blockNumber;
    const inspect = () => readMinedWithdrawal(provider, wallet, mined, height);
    expect((await inspect()).hash).toBe(first.hash);
    await provider.send('evm_setAutomine', [false]);
    await signer.sendTransaction({ to: wallet, value: 0n });
    expect(await provider.getTransactionCount(wallet, 'pending')).toBe(mined.nonce + 2);
    expect((await inspect()).hash).toBe(first.hash);
    await provider.send('evm_mine', []);
    expect(await provider.getTransactionCount(wallet, 'latest')).toBe(mined.nonce + 2);
    expect((await inspect()).hash).toBe(first.hash);
    await expect(readMinedWithdrawal(provider, (await provider.getSigner(1)).address.toLowerCase(), mined, height))
      .rejects.toThrow('WITHDRAWAL_RECEIPT_INVALID');
    await expect(readMinedWithdrawal(provider, wallet, mined, height + 1)).rejects.toThrow('WITHDRAWAL_RECEIPT_INVALID');
  } finally {
    provider.destroy();
    await node.close();
  }
}, 30_000);
