import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';

import { generateLazyEntityId } from '../../../entity/factory';
import { prepareSignedBatch } from '../../../hanko/batch';
import { createJAdapter, createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import { decodeInt768, decodeUint768, encodeInt768 } from '../../../protocol/crypto/abi-money';
import { encodeClauseEvaluatorArgs } from '../../../protocol/dispute/arguments';
import { applyProofClauses, disputeEvidenceKeys, previewDispute, type DisputeEvidence } from '../../../protocol/dispute/preview';
import { buildAccountProofBody, buildCanonicalProofBatches } from '../../../protocol/dispute/proof-builder';
import { buildHashLadderProof, revealHashLadder } from '../../../protocol/htlc/hash-ladder';
import { ladderHashForPull, revealWitness } from '../../../protocol/htlc/registry-slot';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountReplica, Delta } from '../../../types/account';
import { batchNonce, startShortfallDispute, type DisputeParty } from '../../fixtures/jurisdiction/real-dispute-shortfall';
import { startLocalChain } from '../../helpers/jurisdiction/local-chain';

// The preview that a wallet animates equals the reserves and debts that the real
// Depository holds after it settled the same signed state.
const CHAIN_ID = 31_337;
const TOKEN = 1;
let anvil: ChildProcess;
let adapter: JAdapter;
let provider: ethers.JsonRpcProvider;

beforeAll(async () => {
  const chain = await startLocalChain(CHAIN_ID);
  anvil = chain.process;
  provider = createXlnJsonRpcProvider(chain.rpcUrl);
  adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: chain.rpcUrl });
  await adapter.deployStack();
}, 60_000);

afterAll(async () => {
  await provider?.destroy();
  anvil?.kill('SIGKILL');
});

type Clauses = Partial<Record<'locks' | 'swapOffers' | 'pulls' | 'subcontracts', Map<string, unknown>>>;
const accountOf = (deltas: Array<Partial<Delta> & { tokenId: number }>, clauses: Clauses = {}): AccountReplica => ({
  mempool: [],
  state: {
    deltas: new Map(deltas.map(delta => [delta.tokenId, {
      collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n, ...delta,
    }])),
    locks: new Map(), swapOffers: new Map(), pulls: new Map(), subcontracts: new Map(),
    watchSeed: `0x${'c4'.repeat(32)}`, disputeConfig: { leftResponseSeconds: 15, rightResponseSeconds: 15 },
    ...clauses,
  },
}) as unknown as AccountReplica;

const parties = (): [DisputeParty, DisputeParty] => {
  const [left, right] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()]
    .map(wallet => ({ wallet, entityId: generateLazyEntityId([wallet.address], 1n).toLowerCase() }))
    .sort((a, b) => (a.entityId < b.entityId ? -1 : 1));
  return [left!, right!];
};
const reserveOf = async (entityId: string) => ({
  amount: BigInt(await adapter.depository._reserves(entityId, TOKEN)),
  debt: decodeUint768(await adapter.depository.debtOutstanding(entityId, TOKEN)),
});
const nothingPublished = { revealedAt: new Map<string, bigint>(), ladderFill: new Map<string, number>(), startedAtMs: 0 };

const settle = async (terms: { collateral: bigint; allocation: bigint; leftReserve: bigint; rightReserve: bigint; clauses?: Clauses }, seed: string, secret?: string) => {
  const [left, right] = parties();
  await adapter.debugFundReserves(left.entityId, TOKEN, terms.leftReserve + terms.collateral);
  if (terms.rightReserve > 0n) await adapter.debugFundReserves(right.entityId, TOKEN, terms.rightReserve);
  if (terms.collateral > 0n) {
    const batch = createEmptyBatch();
    batch.reserveToCollateral.push({ tokenId: TOKEN, receivingEntity: left.entityId, pairs: [{ entity: right.entityId, amount: terms.collateral }] });
    const signed = prepareSignedBatch(batch, left.entityId, left.wallet.privateKey, BigInt(CHAIN_ID), adapter.addresses.depository, 0n);
    await adapter.processBatch(left.entityId, signed.encodedBatch, signed.hankoData, signed.nextNonce);
  }
  // Collateral that LEFT locked for itself is its own: ondelta equals it, and offdelta brings the allocation.
  const offdelta = terms.allocation - terms.collateral;
  const account = accountOf([{ tokenId: TOKEN, collateral: terms.collateral, ondelta: terms.collateral, offdelta }], terms.clauses);
  const { transformers } = buildAccountProofBody(account, adapter.addresses.clauseEvaluator).proofBodyStruct;
  const finalize = await startShortfallDispute(adapter, CHAIN_ID, left, right, offdelta, seed, BigInt(TOKEN), 1n, transformers);
  const startedAtMs = (await provider.getBlock('latest'))!.timestamp * 1000;
  if (secret) await (await adapter.depository.revealSecret(secret)).wait();
  const { secrets, ladders } = disputeEvidenceKeys(account);
  expect(ladders).toEqual([]);
  const evidence: DisputeEvidence = {
    ...nothingPublished, startedAtMs,
    revealedAt: new Map(await Promise.all(secrets.map(async hash => [hash, BigInt(await adapter.depository.secretReveals(hash))] as const))),
    reserves: new Map([[TOKEN, { left: await reserveOf(left.entityId), right: await reserveOf(right.entityId) }]]),
  };
  const preview = previewDispute(account, evidence);
  await provider.send('evm_increaseTime', [4_000]);
  await provider.send('evm_mine', []);
  await finalize();
  const result = preview.tokens.get(TOKEN)!;
  expect(result.after.reserves).toEqual({ left: (await reserveOf(left.entityId)).amount, right: (await reserveOf(right.entityId)).amount });
  expect(result.after.debtOutstanding).toEqual({ left: (await reserveOf(left.entityId)).debt, right: (await reserveOf(right.entityId)).debt });
  expect(result.conservation.conserved).toBe(true);
  return { result, preview };
};

test.each([
  ['full collateral is split', { collateral: 300n, allocation: 210n, leftReserve: 40n, rightReserve: 5n }, { newDebt: [0n, 0n], paid: [0n, 0n], split: [210n, 90n] }, 'a1'],
  ['zero collateral, the left side owes and its reserve is too small', { collateral: 0n, allocation: -500n, leftReserve: 120n, rightReserve: 0n }, { newDebt: [380n, 0n], paid: [120n, 0n], split: [0n, 0n] }, 'a2'],
  ['the right side owes beyond collateral and its reserve pays it all', { collateral: 300n, allocation: 450n, leftReserve: 0n, rightReserve: 200n }, { newDebt: [0n, 0n], paid: [0n, 150n], split: [300n, 0n] }, 'a3'],
  ['the right side owes beyond collateral and a debt remains', { collateral: 300n, allocation: 1_000n, leftReserve: 7n, rightReserve: 200n }, { newDebt: [0n, 500n], paid: [0n, 200n], split: [300n, 0n] }, 'a4'],
  ['the left side owes beyond collateral and a debt remains', { collateral: 300n, allocation: -1_000n, leftReserve: 700n, rightReserve: 0n }, { newDebt: [300n, 0n], paid: [700n, 0n], split: [0n, 300n] }, 'a5'],
] as const)('%s, as the real Depository settles it', async (_name, terms, expected, seed) => {
  const { result } = await settle(terms, seed);
  expect([result.newDebt.leftToRight, result.newDebt.rightToLeft]).toEqual([...expected.newDebt]);
  expect([result.reservePaid.leftToRight, result.reservePaid.rightToLeft]).toEqual([...expected.paid]);
  expect([result.collateralAllocation.left, result.collateralAllocation.right]).toEqual([...expected.split]);
}, 60_000);

test('a payment with a published secret, one without, and a loan settle as the real contracts settle them', async () => {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const now = (await provider.getBlock('latest'))!.timestamp;
  const lock = (amount: bigint, senderIsLeft: boolean, hashlock: string) => ({ tokenId: TOKEN, amount, senderIsLeft, hashlock, timelock: BigInt(now + 2_000) * 1000n });
  const { result, preview } = await settle({
    collateral: 300n, allocation: 100n, leftReserve: 50n, rightReserve: 10n,
    clauses: {
      locks: new Map([['known', lock(60n, false, hashHtlcSecret(secret))], ['unknown', lock(45n, true, ethers.hexlify(ethers.randomBytes(32)))]]),
      subcontracts: new Map([['lend-0011223344556677', {
        kind: 'savings', tokenId: TOKEN, creditorIsLeft: true, principal: 400n, interestBps: 1_000, openedAt: (now - 5_000) * 1000, accruedAt: (now - 5_000) * 1000,
        accruedInterest: 0n, interestRemainder: 0n, termMs: 10_000_000, lateMs: 0,
      }]]),
    },
  }, 'a6', secret);
  // 100 + 60 of the known payment + 400 of savings with about half of the 40 of interest.
  expect(result.finalDelta).toBeGreaterThanOrEqual(580n);
  expect(result.finalDelta).toBeLessThan(585n);
  expect(result.reservePaid.rightToLeft).toBe(10n);
  expect(preview.open).toEqual({ payments: 1, orders: 0, pulls: 0 });
}, 60_000);

test('orders and cross-network pulls move what the ClauseEvaluator of the chain moves', async () => {
  const offer = (makerIsLeft: boolean, timeInForce: number) => ({ giveTokenId: 1, wantTokenId: 2, giveAmount: 1_000n, wantAmount: 500n, makerIsLeft, timeInForce });
  const [published, silent] = ['published', 'silent'].map(buildHashLadderProof);
  const pull = (ladder: typeof published, amount: bigint) => ({ tokenId: 2, amount, fullHash: ladder!.fullHash, partialRoot: ladder!.partialRoot, crossJurisdiction: { leg: 'target' } });
  const reveal = revealHashLadder(published!, 20_000);
  await (await adapter.depository.registerHashLadderReveal({ fullHash: published!.fullHash, partialRoot: published!.partialRoot, witness: revealWitness(reveal) })).wait();
  const account = accountOf([{ tokenId: 1, offdelta: 900n }, { tokenId: 2, offdelta: -70n }], {
    pulls: new Map<string, unknown>([['p', pull(published, -1_001n)], ['q', pull(silent, 400n)]]),
    swapOffers: new Map<string, unknown>([['a', offer(true, 0)], ['b', offer(false, 0)], ['c', offer(true, 2)], ['d', offer(true, 0)], ['e', offer(true, 0)]]),
  });
  const fills = {
    left: [{ give: 200n, want: 100n }],
    // A partial fill, a partial fill of an order that wants all or nothing, a price below the signed one, a whole fill.
    right: [{ give: 401n, want: 201n }, { give: 10n, want: 5n }, { give: 100n, want: 49n }, { give: 1_000n, want: 500n }],
  };
  const batches = buildCanonicalProofBatches(account);
  const before = [900n, -70n];
  const { ladders } = disputeEvidenceKeys(account);
  expect(ladders).toEqual([ladderHashForPull(published!), ladderHashForPull(silent!)]);
  const ladderFill = new Map(await Promise.all(ladders.map(async hash => [hash, Number(await adapter.depository.hashLadderReveals(hash, ethers.MaxUint256))] as const)));
  const { deltas, open } = applyProofClauses(before, batches, fills, { ...nothingPublished, ladderFill });
  const { transformers, tokenIds } = buildAccountProofBody(account, adapter.addresses.clauseEvaluator).proofBodyStruct;
  expect(transformers).toHaveLength(batches.length);
  let settled: bigint[] = before;
  // Each clause starts from what the clause before it left, and takes only the fills of its own orders.
  for (const [index, { encodedBatch }] of transformers.entries()) {
    const own = batches[index]!.swaps.length > 0 ? fills : { left: [], right: [] };
    settled = (await adapter.clauseEvaluator.connect(provider).applyBatch.staticCall(
      settled.map(encodeInt768), tokenIds, encodedBatch, encodeClauseEvaluatorArgs(own.left), encodeClauseEvaluatorArgs(own.right),
      ethers.ZeroHash, ethers.ZeroHash, 1, 31, 15, 15,
      // The evaluator asks its caller for published evidence, and in a dispute the caller is the Depository.
      { from: adapter.addresses.depository },
    )).map(decodeInt768);
  }
  expect(deltas).toEqual(settled);
  expect(deltas).toEqual([900n - 401n + 200n - 1_000n, -70n + 201n - 100n + 500n - (1_001n * 20_000n) / 65_535n]);
  expect(open).toEqual({ payments: 0, orders: 2, pulls: 1 });
});
