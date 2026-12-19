import { expect, test } from 'bun:test';
import { keccak256, getAddress, zeroPadValue } from 'ethers';
import { readHostedEvmBatchOperation } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import { readJourneyFeeCeilings, withinJourneyFees } from '../../../api/server/hosted-wallet/journey/fees';
import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { safeStringify } from '../../../protocol/serialization';
import {
  authorizedSlots,
  checkDepositRecovery,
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
  for (const skip of [0, 1, 3, 4]) {
    expect(() => authorizedSlots(terms, { ...reserve, slots: plan.slice(skip) }, 1n)).toThrow();
  }
  const collateral = { ...approval, stage: 'cross-j' as const, slots: plan.slice(3) };
  expect(authorizedSlots(terms, collateral, 1n).slice(3)).toEqual(plan.slice(3));
  for (const skip of [0, 1, 2, 4]) {
    expect(() => authorizedSlots(terms, { ...collateral, slots: plan.slice(skip) }, 1n)).toThrow();
  }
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
