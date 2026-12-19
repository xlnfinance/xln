import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { Transaction } from 'ethers';
import { confirmInMetaMask } from '../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { Depository__factory, ERC20Mock__factory } from '../../jurisdictions/typechain-types';
import { evidenceFromWires, inspectWires } from './approval-wal';
import { gatewayFor } from './approval-cuts';
import type { startApprovalStand } from './deposit-stand';
import type { DepositReceipt } from './deposit-wal';
import {
  clickWithMetaMask,
  nextResponse,
  readView,
  signButton,
  timeout,
  waitForStatus,
  type Wallet,
} from './metamask-browser';
import { observeRpc, rawWire, reached, sendRaw } from './rpc-observer';

type Stand = Awaited<ReturnType<typeof startApprovalStand>>;
type Observer = ReturnType<typeof observeRpc>;
const commit = 'j-prefix/j-event/commit';

async function signBatch(wallet: Wallet, page: Page) {
  const baseVote = signButton(page, 'Sign deposit base J-prefix');
  await signButton(page, 'Sign deposit command').click({ timeout });
  await confirmInMetaMask(wallet, baseVote.waitFor({ timeout }));
  const verified = await clickWithMetaMask(wallet, page, 'Sign deposit base J-prefix', 'e2r/verify', 'any');
  const draft = await verified.json();
  assert.equal(verified.status(), 200, JSON.stringify(draft));
  assert.equal(draft.status, 'awaitingFrameSignatures');
  assert.deepEqual(
    draft.manifest.map((row: { typedData: { primaryType: string } }) => row.typedData.primaryType),
    ['EntityFrameCertificate', 'DepositoryBatch'],
  );
  await signButton(page, 'Sign deposit Entity frame').click({ timeout });
  await confirmInMetaMask(wallet, signButton(page, 'Sign deposit batch').waitFor({ timeout }));
  const committed = await clickWithMetaMask(wallet, page, 'Sign deposit batch', 'command/commit');
  const receipt: DepositReceipt = await committed.json();
  assert.equal(receipt.status, 'committed');
  assert.equal(receipt.digest, draft.digest);
  assert.equal(receipt.frameHash, draft.frame.hash);
  assert.equal(receipt.entityHeight, draft.frame.height);
  return { receipt, batchHash: draft.manifest[1].hash as string };
}

async function signDeposit(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  ingress: Observer,
  upstream: Observer,
  command: Awaited<ReturnType<typeof signBatch>>,
) {
  const before = ingress.rawTransactions.length;
  const publication = upstream.pause(call => rawWire(call) !== undefined);
  const transaction = nextResponse(page, 'e2r/transaction');
  await signButton(page, 'Deposit 1 USDC').click({ timeout });
  const call = await confirmInMetaMask(wallet, reached(publication.seen, 'committed E2R reaching upstream publisher'));
  const prepared = await (await transaction).json();
  assert.equal(prepared.status, 'awaitingTransaction');
  const raw = rawWire(call);
  assert(raw);
  assert.equal(ingress.rawTransactions.length, before + 1);
  assert.equal(ingress.rawTransactions[before], raw);
  const tx = Transaction.from(raw);
  assert(tx.hash);
  assert.equal(tx.data, prepared.transaction.data);
  assert.equal(tx.to?.toLowerCase(), stand.depositoryAddress.toLowerCase());
  assert.equal(tx.from?.toLowerCase(), stand.wallet.address.toLowerCase());
  assert.equal(tx.nonce, Number(prepared.transaction.nonce));
  assert.equal(tx.chainId, BigInt(stand.chainId));
  assert.equal(await stand.provider.getTransaction(tx.hash), null);
  assert.equal(upstream.rawTransactions.length, 1);
  await expect
    .poll(() => stand.commitHeights().at(-1) ?? 0, { timeout: 5000 })
    .toBeGreaterThan(command.receipt.runtimeHeight);
  const wireWalHeight = stand.commitHeights().at(-1);
  assert(wireWalHeight);
  publication.resume(true);
  await expect(page.getByTestId('deposit-hash')).toHaveText(tx.hash, { timeout });
  assert.equal((await sendRaw(gatewayFor(stand), raw)).result, tx.hash);
  assert.equal(upstream.rawTransactions.length, 2);
  const receipt = await stand.provider.getTransactionReceipt(tx.hash);
  assert(receipt?.status === 1);
  const depository = Depository__factory.createInterface();
  const events = receipt.logs
    .filter(log => log.address.toLowerCase() === stand.depositoryAddress.toLowerCase())
    .map(log => depository.parseLog(log));
  const batches = events.filter(event => event?.name === 'HankoBatchProcessed');
  assert.equal(batches.length, 1);
  assert.deepEqual(Array.from(batches[0]!.args), [stand.entityId, command.batchHash, 1n]);
  const reserves = events.filter(event => event?.name === 'ReserveUpdated');
  assert.equal(reserves.length, 1);
  assert.deepEqual(Array.from(reserves[0]!.args), [
    stand.entityId,
    BigInt(stand.tokenId),
    BigInt(stand.baseline.reserve) + 1_000_000n,
  ]);
  const token = ERC20Mock__factory.connect(stand.tokenAddress, stand.provider);
  assert.equal(await token.balanceOf(stand.wallet.address), 1_000_000n);
  assert.equal(await token.allowance(stand.wallet.address, stand.depositoryAddress), 0n);
  const deposit = { transactionHash: tx.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
  stand.setDeposit(deposit);
  console.log(
    'E2R_RECEIPT',
    JSON.stringify({
      runId: stand.runId,
      ...deposit,
      from: receipt.from,
      to: receipt.to,
      status: receipt.status,
      gasUsed: String(receipt.gasUsed),
      attemptId: prepared.attemptId,
      command,
      wireWalHeight,
      upstreamSends: 1,
    }),
  );
  return { raw, deposit, wireWalHeight };
}

async function certifyDeposit(wallet: Wallet, page: Page, stand: Stand, block: number) {
  await expect.poll(async () => (await readView(wallet, stand)).scannedThroughHeight, { timeout }).toBe(block);
  const scanHead = await stand.mineLater();
  await expect.poll(async () => (await readView(wallet, stand)).scannedThroughHeight, { timeout }).toBe(scanHead);
  const pending = await readView(wallet, stand);
  assert.equal(pending.certifiedThroughHeight, stand.baseline.certified);
  const prefix = pending.pending?.signingRequests[0];
  assert(prefix?.typedData.primaryType === 'JPrefixAttestation');
  const voted = await clickWithMetaMask(wallet, page, 'Sign J-prefix', 'j-prefix/attest');
  assert.equal((await voted.json()).digest, prefix.digest);
  const verified = await clickWithMetaMask(wallet, page, 'Sign J-event', 'j-prefix/j-event/verify');
  const draft = await verified.json();
  assert.equal(draft.status, 'awaitingFrameSignatures');
  assert.deepEqual(
    draft.manifest.map((row: { typedData: { primaryType: string } }) => row.typedData.primaryType),
    ['EntityFrameCertificate'],
  );
  const committed = await clickWithMetaMask(wallet, page, 'Sign Entity frame', commit);
  const receipt: DepositReceipt = await committed.json();
  assert.equal(receipt.status, 'committed');
  assert.equal(receipt.digest, draft.digest);
  assert.equal(receipt.frameHash, draft.frame.hash);
  assert.equal(receipt.entityHeight, draft.frame.height);
  const retryResponse = nextResponse(page, commit);
  await signButton(page, 'Retry exact submission').click({ timeout });
  const retry = await retryResponse;
  assert.equal(retry.request().postData(), committed.request().postData());
  assert.deepEqual(await retry.json(), receipt);
  const certified = await readView(wallet, stand);
  assert.equal(certified.certifiedThroughHeight, block);
  assert.equal(certified.pending, null);
  assert.equal(certified.pendingJEvent, null);
  await waitForStatus(page, stand, certified);
  return receipt;
}

export async function driveE2R(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  ingress: Observer,
  upstream: Observer,
  approvalRaw: string,
) {
  const command = await signBatch(wallet, page);
  const { raw, deposit, wireWalHeight } = await signDeposit(wallet, page, stand, ingress, upstream, command);
  const receipt = await certifyDeposit(wallet, page, stand, deposit.blockNumber);
  const credit = await stand.verifyCredit(receipt);
  const wires = await inspectWires(stand.directory, stand.config, stand.baseline.walHeight);
  assert.deepEqual(
    wires.approvals.map(record => record.rawTransaction),
    [approvalRaw],
  );
  assert.deepEqual(
    wires.deposits.map(record => [record.height, record.rawTransaction]),
    [[wireWalHeight, raw]],
  );
  assert.deepEqual(upstream.rawTransactions, [approvalRaw, raw]);
  console.log(
    'E2R_CERTIFIED',
    JSON.stringify({
      runId: stand.runId,
      receipt,
      credit,
      wires: evidenceFromWires(wires),
      upstreamSends: upstream.rawTransactions.length,
    }),
  );
}
