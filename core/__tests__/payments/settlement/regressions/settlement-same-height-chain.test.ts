import { afterEach, expect, test } from 'bun:test';
import { ZeroHash } from 'ethers';
import * as xln from '../../../../runtime';
import { deriveSignerKeySync } from '../../../../account/crypto';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { accountAfterOwnProposal } from '../../../../entity/dispute-arguments';
import { prepareSignedBatch } from '../../../../hanko/batch';
import { createJAdapter } from '../../../../jurisdiction/adapter';
import { buildJEventObservationInput } from '../../../../jurisdiction/adapter/events/event-observation';
import { appendJHistoryRange, buildJHistoryRangeRuntimeInput } from '../../../../jurisdiction/adapter/events/history-ingress';
import { createEmptyBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { boardNetwork, closeDevices, type Device } from '../../../helpers/consensus/board-devices';
import { approve, openPair, pay, propose, race, settle, state, submit } from '../../../helpers/consensus/settlement-race';

afterEach(closeDevices);

const word = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;

/** The race of `settlement-same-height.test.ts` over a deployed Depository, where RIGHT pays 5 in the frame that loses. */
const openOnChain = async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: boardNetwork.chainId });
  await adapter.deployStack();
  const { depository, entityRegistry, account, clauseEvaluator } = adapter.addresses;
  const pair = await openPair({ ...boardNetwork, depositoryAddress: depository, entityRegistryAddress: entityRegistry }, { account, clauseEvaluator });
  const { left, right } = pair;
  const nonces = new Map([[left, 0n], [right, 0n]]);
  const mine = async (device: Device, batch: JBatch) => {
    const signed = prepareSignedBatch(batch, device.personal, `0x${Buffer.from(deriveSignerKeySync(device.seed, '1')).toString('hex')}`,
      BigInt(boardNetwork.chainId), depository, nonces.get(device)!);
    const receipt = await adapter.processBatch(device.personal, signed.encodedBatch, signed.hankoData, signed.nextNonce);
    nonces.set(device, signed.nextNonce);
    return receipt;
  };
  await adapter.debugFundReserves(right.personal, 1, 200n);
  const deposit = createEmptyBatch();
  deposit.reserveToCollateral.push({ tokenId: 1, receivingEntity: right.personal, pairs: [{ entity: left.personal, amount: 100n }] });
  await mine(right, deposit);

  const { release } = await race('payment', pair);
  const proposer = pair.accounts()[1];
  const losing = proposer.pendingAccountInput!.proposal.disputeHanko!;
  const losingState = (await accountAfterOwnProposal(proposer, createAccountConsensusContext(right.env, state(right))))!;
  const losingBody = buildAccountProofBodyFromJurisdictions(right.env.state, losingState);
  expect(losingBody.proofBodyHash).toBe(losing.proofBodyHash);
  release();
  await settle(pair.devices);

  await submit(right, { type: 'settle_execute', data: { counterpartyEntityId: left.personal } });
  const settlement = createEmptyBatch();
  settlement.settlements.push(...state(right).jBatchState!.batch.settlements);
  expect(settlement.settlements.map(row => row.nonce)).toEqual([losing.proofNonce]);

  /** LEFT enforces the frame of RIGHT that lost: RIGHT has signed its proof. */
  const startLosing = createEmptyBatch();
  startLosing.disputeStarts.push({
    counterentity: right.personal, nonce: losing.proofNonce, proposerIsLeft: false, sig: losing.hanko!,
    proofbodyHash: losingBody.proofBodyHash, initialProofbody: losingBody.proofBodyStruct, watchSeed: losingBody.proofBodyStruct.watchSeed.toString(),
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
  });
  const money = async () => ({
    left: await adapter.getReserves(left.personal, 1), right: await adapter.getReserves(right.personal, 1),
    collateral: await adapter.getCollateral(left.personal, right.personal, 1),
  });
  return { adapter, pair, mine, settlement, startLosing, losing, losingBody, money };
};

type OnChain = Awaited<ReturnType<typeof openOnChain>>;

/** Both sides read one block of the chain, as the watcher of each reports it. */
const observe = async ({ pair }: OnChain, receipt: Awaited<ReturnType<OnChain['mine']>>, blockNumber: number): Promise<void> => {
  const block = { blockNumber, blockHash: word(blockNumber) };
  const events = receipt.events.map(event => ({ ...event, ...block, transactionHash: word(1_000 + blockNumber) }));
  for (const { env } of pair.devices) {
    const observed = buildJEventObservationInput(env, events, { ...block, adapterLabel: 'test' })!.input;
    xln.enqueueRuntimeInput(env, appendJHistoryRange(observed, buildJHistoryRangeRuntimeInput(env, [observed], blockNumber, block.blockHash,
      undefined, [{ jHeight: blockNumber, jBlockHash: block.blockHash }])?.input ?? null));
  }
  await settle(pair.devices);
};

test('after the settlement the losing proof of RIGHT is worth nothing, and the Account goes on', async () => {
  const chain = await openOnChain();
  const { adapter, pair, mine, settlement, startLosing, money } = chain;
  try {
    expect(await money()).toEqual({ left: 0n, right: 100n, collateral: 100n });
    const receipt = await mine(pair.right, settlement);
    expect(await money()).toEqual({ left: 4n, right: 96n, collateral: 100n });
    await expect(mine(pair.left, startLosing)).rejects.toThrow('E2()');
    expect(await money()).toEqual({ left: 4n, right: 96n, collateral: 100n });

    await observe(chain, receipt, 1);
    const [left, right] = pair.accounts();
    expect([left.state.settlementWorkspace, right.state.settlementWorkspace]).toEqual([undefined, undefined]);
    expect(right.mempool).toEqual([]);
    expect(right.currentFrame.stateHash).toBe(left.currentFrame.stateHash);
    // The payment of the losing frame has gone after the settlement, once.
    const paid = right.state.deltas.get(1)!.offdelta;
    expect(paid === 5n || paid === -5n).toBe(true);
    await pay(pair.left, pair.right, 2n);
    await pay(pair.right, pair.left, 3n);
    await settle(pair.devices);
    await propose(pair, 6n);
    await approve(pair.left, pair.right);
    await settle(pair.devices);
    await submit(pair.right, { type: 'settle_execute', data: { counterpartyEntityId: pair.left.personal } });
    const next = createEmptyBatch();
    next.settlements.push(state(pair.right).jBatchState!.batch.settlements.at(-1)!);
    await mine(pair.right, next);
    expect(await money()).toEqual({ left: 10n, right: 90n, collateral: 100n });
  } finally { await adapter.close(); }
}, 120_000);

test('a dispute with the losing proof stops the settlement, and the proof of the winning frame answers it', async () => {
  const { adapter, pair, mine, settlement, startLosing, losing, losingBody, money } = await openOnChain();
  try {
    await mine(pair.left, startLosing);
    await expect(mine(pair.right, settlement)).rejects.toThrow('E6()');
    // RIGHT answers as in every tie: LEFT has signed a newer state, in which RIGHT has not paid.
    const right = pair.accounts()[1];
    const agreed = buildAccountProofBodyFromJurisdictions(pair.right.env.state, right);
    expect(agreed.proofBodyHash).toBe(right.counterpartyDisputeProofBodyHash!);
    const answer = createEmptyBatch();
    answer.disputeFinalizations.push({
      counterentity: pair.left.personal, initialNonce: losing.proofNonce, finalNonce: right.counterpartyDisputeProofNonce!,
      proposerIsLeft: right.counterpartyDisputeProofProposerIsLeft!, initialProofbodyHash: losingBody.proofBodyHash,
      finalProofbody: agreed.proofBodyStruct, starterArguments: '0x', otherArguments: '0x',
      sig: right.counterpartyDisputeProofHanko!, startedByLeft: true, cooperative: false,
    });
    await mine(pair.right, answer);
    await expect(mine(pair.right, settlement)).rejects.toThrow('E2()');
    expect(await money()).toEqual({ left: 0n, right: 200n, collateral: 0n });
  } finally { await adapter.close(); }
}, 120_000);
