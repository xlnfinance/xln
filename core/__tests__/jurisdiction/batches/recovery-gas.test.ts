import { expect, test } from 'bun:test';
import { createEmptyBatch, initJBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { collectGasFacts, readGasCheck } from '../../../runtime/j-submit/gas/gas-check';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const entityId = entity('11');
const signerId = addr('22');
const transfer = (count: number): JBatch => ({
  ...createEmptyBatch(),
  reserveToReserve: Array.from({ length: count }, () => ({ receivingEntity: entity('33'), tokenId: 1, amount: 1n })),
});
const deposit: JBatch = {
  ...createEmptyBatch(),
  externalTokenToReserve: [{
    entity: entityId, internalTokenId: 1, amount: 1n, contractAddress: addr('55'), tokenType: 0, externalTokenId: 0n,
  }],
};

const collect = (batch: JBatch, ...recoveryBatches: JBatch[]) => {
  const state = makeState(entityId, signerId, makeJurisdiction('gas', 31337, 'aa', 'bb'));
  state.reserves.set(1, 8n);
  state.jBatchState = { ...initJBatch(), batch, recoveryBatches };
  const replica = { entityId, signerId, state, mempool: [], isProposer: true };
  return collectGasFacts(createEmptyEnv('recovery-gas'), replica);
};

test('only the first recovered call is quoted when there is no sent batch or unsigned draft', async () => {
  const facts = collect(createEmptyBatch(), transfer(6), transfer(6));
  expect(facts.gasUnits).toEqual([1_000_000n, 1_000_000n]);
  expect(facts.draft?.charges).toBe(1);
  expect(facts.draft?.maxFeeByToken.get(1)).toBe(2n);
  expect(facts.draft?.reserveChanges.get(1)).toBe(-6n);
  const check = await readGasCheck(facts);
  expect(check.sentFoundationFee).toBeUndefined();
  expect(check.foundationFee).toEqual({ entityId, height: 0, estimate: 'unavailable' });
  expect(collect(createEmptyBatch(), transfer(5), transfer(1)).draft?.charges).toBe(0);
  expect((await readGasCheck(collect(createEmptyBatch()))).foundationFee).toBeUndefined();
});

test('a recovered external deposit uses the signer even when the draft is empty', async () => {
  const facts = collect(createEmptyBatch(), deposit);
  expect(facts.signerPays).toBe(true);
  expect((await readGasCheck(facts)).foundationFee).toEqual({ entityId, height: 0, estimate: null });
});

test('a later draft cannot change the next payer or inherit the recovered fee', () => {
  const depositLast = collect(deposit, transfer(6));
  expect(depositLast.signerPays).toBe(false);
  expect(depositLast.draft).toBeNull();
  const depositFirst = collect(transfer(6), deposit);
  expect(depositFirst.signerPays).toBe(true);
  expect(depositFirst.draft?.charges).toBe(1);
});

test('a deadline call precedes the deposit in a mixed draft and has its own payer', () => {
  const batch = { ...deposit, revealSecrets: [{ transformer: addr('77'), secret: entity('88') }] };
  const facts = collect(batch);
  expect(facts.gasUnits).toEqual([1_000_000n, 1_000_000n]);
  expect(facts.signerPays).toBe(false);
});
