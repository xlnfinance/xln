import { strict as assert } from 'node:assert';
import { Transaction } from 'ethers';
import { computeAccountKey } from '../../../core/jurisdiction/adapter/events/contract-codec';
import { requireWithdrawalTransfers, targetReceipts } from '../../../core/scenarios/usdc-poc/target-evidence';
import { Depository__factory, ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import type { Stand } from './flow/recovery/status';

const targetContracts = (stand: Stand) => ({
  provider: stand.targetProvider,
  depository: Depository__factory.connect(stand.targetDepositoryAddress, stand.targetProvider),
  token: ERC20Mock__factory.connect(stand.targetTokenAddress, stand.targetProvider),
});

export async function readPayoutAnchor(stand: Stand) {
  const { provider, token } = targetContracts(stand);
  const block = await provider.getBlockNumber();
  return {
    block,
    balance: await token.balanceOf(stand.wallet.address, { blockTag: block }),
    rawCount: stand.targetUpstream.rawTransactions.length,
  };
}

export const wirePayer = (raw: string) => Transaction.from(raw).from?.toLowerCase();

export async function readPayoutChain(
  stand: Stand,
  before: Awaited<ReturnType<typeof readPayoutAnchor>>,
  hashes: { cover: string; withdrawal: string },
  paid: bigint,
) {
  const contracts = targetContracts(stand);
  const recipient = stand.wallet.address.toLowerCase();
  const targetEntity = stand.evidence.targetEntityId;
  const hub = stand.targetHub;
  const head = await contracts.provider.getBlockNumber();
  const evidence = await targetReceipts(contracts, before.block + 1, head, [hub.entityId, targetEntity]);
  const [cover, withdrawal] = evidence.receipts;
  assert.equal(evidence.receipts.length, 2);
  assert(cover && withdrawal);
  assert.equal(cover.hash, hashes.cover);
  assert.equal(cover.payer, hub.signerId);
  assert.equal(withdrawal.hash, hashes.withdrawal);
  assert.equal(withdrawal.payer, recipient);
  assert.equal(cover.to, stand.targetDepositoryAddress.toLowerCase());
  assert.equal(withdrawal.to, stand.targetDepositoryAddress.toLowerCase());
  const transfers = requireWithdrawalTransfers(contracts, evidence, recipient, paid);
  assert.equal(transfers.find(transfer => transfer.to === recipient)?.transactionHash, withdrawal.hash);
  const balance = await contracts.token.balanceOf(recipient, { blockTag: head });
  assert.equal(balance - before.balance, paid);
  const accountKey = computeAccountKey(targetEntity, hub.entityId);
  const covered = await contracts.depository._collaterals(accountKey, 1, { blockTag: cover.blockNumber });
  assert.equal(covered.collateral, paid);
  assert.equal((await contracts.depository._collaterals(accountKey, 1)).collateral, 0n);
  assert.equal(await contracts.depository._reserves(targetEntity, 1), 0n);
  assert.equal(await contracts.depository.activeDebts(targetEntity), 0n);
  const wires = stand.targetUpstream.rawTransactions.slice(before.rawCount).map(raw => Transaction.from(raw));
  assert.deepEqual(wires.map(wire => wire.hash), [hashes.cover, hashes.withdrawal]);
  return { evidence, transfers, balanceBefore: before.balance, balanceAfter: balance, balanceIncrease: paid };
}
