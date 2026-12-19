import { expect, test } from 'bun:test';
import { keccak256, Transaction, Wallet, zeroPadValue } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import { requireCall, requireJourneyWire } from '../../../api/server/hosted-wallet/journey/chain';
import { readJourneyFeeCeilings, withinJourneyFees } from '../../../api/server/hosted-wallet/journey/fees';
import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { safeStringify } from '../../../protocol/serialization';
import { compileOps } from '../../../protocol/settlement/operations';
import { isHostedWithdrawalBatch } from '../../../runtime/j-submit/evm/hosted-wallet-batch';

const entityId = `0x${'01'.repeat(32)}`;
const hubEntityId = `0x${'02'.repeat(32)}`;
const token = `0x${'03'.repeat(20)}`;
const depository = `0x${'04'.repeat(20)}`;
const codec = Depository__factory.createInterface();

test('hosted fees use separate configured maxima for the source wallet, withdrawal wallet, and Hub', () => {
  const config = {
    source: { maxFeePerGasWei: '1000000', maxPriorityFeePerGasWei: '100' },
    target: { maxFeePerGasWei: '80000000', maxPriorityFeePerGasWei: '0' },
    cover: { maxFeePerGasWei: '40000000', maxPriorityFeePerGasWei: '0' },
  };
  const caps = readJourneyFeeCeilings(safeStringify(config));
  const risenEstimate = { maxFeePerGas: 40_488_000n, maxPriorityFeePerGas: 0n };
  expect(withinJourneyFees(risenEstimate, caps.target)).toBe(true);
  expect(withinJourneyFees(risenEstimate, caps.cover)).toBe(false);
  expect(withinJourneyFees(caps.source, caps.source)).toBe(true);
  expect(withinJourneyFees({ ...risenEstimate, maxPriorityFeePerGas: 1n }, caps.target)).toBe(false);
  expect(() => readJourneyFeeCeilings(safeStringify({ source: config.source, target: config.target }))).toThrow();
  expect(() => readJourneyFeeCeilings(safeStringify({
    ...config, cover: { maxFeePerGasWei: '0', maxPriorityFeePerGasWei: '0' },
  }))).toThrow('HOSTED_JOURNEY_MAX_FEE_INVALID');
});

test('hosted R2C binds the exact Entity, Hub, amount, and batch nonce', () => {
  const data = (amount: bigint, target = hubEntityId) => {
    const batch = createEmptyBatch();
    batch.reserveToCollateral.push({ tokenId: 1, receivingEntity: entityId, pairs: [{ entity: target, amount }] });
    return encodeJBatch(entityId, batch);
  };
  const batch = data(1_000_000n);
  const calls = {
    approval: { to: token, data: '0x' },
    e2r: { to: depository, entityNonce: 1n, batchHash: keccak256('0x') },
    r2c: { to: depository, entityNonce: 2n, batchHash: keccak256(batch) },
  };
  const check = (encodedBatch: string, nonce: bigint) =>
    requireCall(calls, 'r2c', {
      to: depository,
      data: codec.encodeFunctionData('processBatch', [encodedBatch, '0x', nonce]),
    });
  expect(() => check(batch, 2n)).not.toThrow();
  expect(() => check(batch, 1n)).toThrow('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
  expect(() => check(data(999_999n), 2n)).toThrow('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
  expect(() => check(data(1_000_000n, entityId), 2n)).toThrow('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
});

test('hosted EVM wire binds the payer, chain, nonce slot, and gas and fee bounds', async () => {
  const wallet = Wallet.createRandom();
  const gas = { nonce: 2, gasLimit: 120_000n, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n };
  const chainId = 11155111;
  const payer = wallet.address.toLowerCase();
  const sign = async (overrides = {}) =>
    Transaction.from(
      await wallet.signTransaction({
        type: 2,
        to: depository,
        chainId,
        ...gas,
        ...overrides,
      }),
    );
  const accepted = await sign();
  expect(() => requireJourneyWire(accepted, payer, chainId, gas)).not.toThrow();
  for (const fields of [
    { nonce: 3 },
    { chainId: 421614 },
    { gasLimit: 120_001n },
    { maxFeePerGas: 101n },
    { maxPriorityFeePerGas: 11n },
    { value: 1n },
  ]) {
    const wire = await sign(fields);
    expect(() => requireJourneyWire(wire, payer, chainId, gas)).toThrow('HOSTED_JOURNEY_WIRE_LIMITS_CHANGED');
  }
  expect(() => requireJourneyWire(accepted, depository, chainId, gas)).toThrow('HOSTED_JOURNEY_WIRE_LIMITS_CHANGED');
});

test('hosted withdrawal binds C2R and the R2E continuation on both Account sides', () => {
  const payer = `0x${'07'.repeat(20)}`;
  const amount = 899_801n;
  for (const [user, hub] of [[entityId, hubEntityId], [hubEntityId, entityId]] as const) {
    const batch = createEmptyBatch();
    const { diffs, forgiveTokenIds } = compileOps([{ type: 'c2r', tokenId: 1, amount }], user < hub);
    const settlement = { leftEntity: entityId, rightEntity: hubEntityId, nonce: 1, sig: '0x',
      diffs, forgiveDebtsInTokenIds: forgiveTokenIds };
    const exit = { receivingEntity: zeroPadValue(payer, 32), tokenId: 1, amount };
    batch.settlements.push(settlement);
    batch.reserveToExternalToken.push(exit);
    const matches = () => isHostedWithdrawalBatch(batch, user, hub, payer, amount);
    expect(matches()).toBe(true);
    expect(isHostedWithdrawalBatch(batch, user, `0x${'08'.repeat(32)}`, payer, amount)).toBe(false);
    expect(isHostedWithdrawalBatch(batch, user, hub, depository, amount)).toBe(false);
    expect(isHostedWithdrawalBatch(batch, user, hub, payer, amount + 1n)).toBe(false);
    batch.reserveToExternalToken[0] = { ...exit, tokenId: 2 };
    expect(matches()).toBe(false);
    batch.reserveToExternalToken[0] = exit;
    batch.settlements[0] = { ...settlement, forgiveDebtsInTokenIds: [1] };
    expect(matches()).toBe(false);
    const [diff] = diffs;
    if (!diff) throw new Error('TEST_C2R_DIFF_MISSING');
    batch.settlements[0] = { ...settlement, diffs: [{ ...diff, rightDiff: diff.rightDiff + 1n }] };
    expect(matches()).toBe(false);
    batch.settlements[0] = settlement;
    batch.reserveToReserve.push({ tokenId: 1, receivingEntity: hub, amount: 1n });
    expect(matches()).toBe(false);
  }
});
