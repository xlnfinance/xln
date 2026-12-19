import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { Transaction, type TransactionReceipt } from 'ethers';
import type { Page } from 'playwright';
import {
  confirmInMetaMask,
  prepareMetaMask,
} from '../../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { safeStringify } from '../../../../core/protocol/serialization';
import { Depository__factory, ERC20Mock__factory } from '../../../../jurisdictions/typechain-types';
import { evidenceFromWires, inspectWires } from '../../approval-wal';
import {
  api,
  nextResponse,
  openReact,
  selectAnvil,
  signButton,
  signIn,
  timeout,
  type Wallet,
} from '../../metamask-browser';
import { observeRpc, rawWire, reached } from '../../rpc-observer';
import { driveInitialAnchors } from '../anchors';
import { clickUntilIdle, nextAction, readHost, switchWallet } from '../flow';
import { waitSourceReceipt } from '../flow/source-receipt';
import { readDisplayedOffer } from '../flow/fee-regression';
import { expectedJourneyProbeFailure, readStatus, type Stand } from '../flow/recovery/status';
import { selectSepoliaRpc } from '../metamask-network';
import { startJourneyStand } from '../stand';

type Ingress = ReturnType<typeof observeRpc>;
const hashes = (probe: Ingress) => probe.rawTransactions.map(raw => Transaction.from(raw).hash);

async function prepareDeposit(wallet: Wallet, page: Page, stand: Stand) {
  let action = '';
  let approval: TransactionReceipt | undefined;
  for (let count = 0; count < 80; count++) {
    action = await nextAction(page, action);
    console.log('E2R_SETUP', action);
    await switchWallet(wallet, page, stand, /\btarget\b/.test(action) ? 'target' : 'source');
    if (action === 'Deposit 1 USDC') {
      assert(approval);
      return approval;
    }
    assert(action !== 'done' && action !== 'Fund source collateral');
    assert(await clickUntilIdle(wallet, page, action));
    if (action === 'Approve 1 USDC') {
      assert(!approval);
      approval = await waitSourceReceipt(page, stand, action);
    }
  }
  throw new Error('Deposit did not become available');
}

async function interrupt(wallet: Wallet, page: Page, stand: Stand, ingress: Ingress, approval: TransactionReceipt) {
  const cut = stand.upstream.pause(call => rawWire(call) !== undefined);
  try {
    const pending = nextResponse(page, 'e2r/transaction');
    await signButton(page, 'Deposit 1 USDC').click({ timeout });
    const request = await (await pending).json();
    assert.equal(request.status, 'awaitingTransaction');
    const call = await confirmInMetaMask(wallet, reached(cut.seen, 'E2R before publication'));
    const raw = rawWire(call);
    assert(raw && ingress.rawTransactions.at(-1) === raw);
    const tx = Transaction.from(raw);
    assert(tx.hash && tx.nonce === 1 && tx.data === request.transaction.data);
    assert.deepEqual(hashes(ingress), [approval.hash, tx.hash]);
    assert.deepEqual(hashes(stand.upstream), [approval.hash]);
    assert.equal(await stand.provider.getTransaction(tx.hash), null);
    await page.close();
    const guard = await stand.publication.recoverDeposit(approval.hash, tx.hash);
    const logs = await stand.crashSource(() => cut.resume(false));
    await expect.poll(() => logs().some(e => e.message === 'ready'), { timeout }).toBe(true);
    const replay = logs().find(e => e.message === 'recovery.replay_complete');
    assert(replay && replay.runtimeId === stand.evidence.runtimeId);
    assert.equal(replay.height, replay.checkpointHeight + replay.replayedFrameCount);
    await guard.restore();
    console.log('E2R_HELD_AFTER_REPLAY', safeStringify({ approval: approval.hash, deposit: tx.hash, replay }));
    return { guard, deposit: tx.hash, attemptId: request.attemptId, replayHeight: replay.height };
  } finally {
    cut.resume(false);
  }
}

async function authorize(wallet: Wallet, page: Page, stand: Stand) {
  await signIn(wallet, page, stand, true);
  const prior = await readStatus(wallet, stand);
  assert.equal(prior.authorization.status, 'required');
  assert.equal(prior.runId, stand.runId);
  const denied = await wallet.context.request.post(stand.origin + api + 'e2r/transaction', {
    headers: { origin: stand.origin },
    data: { entityId: stand.entityId },
  });
  assert.equal(denied.status(), 409);
  assert.equal((await denied.json()).error, 'HOSTED_JOURNEY_AUTHORIZATION_REQUIRED');
  let action = '';
  for (let count = 0; count < 20; count++) {
    action = await nextAction(page, action);
    console.log('E2R_RESUME', action);
    if (action === 'Review run terms') break;
    assert.match(action, /^(Sign J-(prefix|event)|Publish (source|target) route)$/);
    await switchWallet(wallet, page, stand, action.includes('target') ? 'target' : 'source');
    assert(await clickUntilIdle(wallet, page, action));
  }
  assert.equal(action, 'Review run terms');
  await switchWallet(wallet, page, stand, 'source');
  const terms = nextResponse(page, 'journey/terms');
  assert(await clickUntilIdle(wallet, page, action));
  const offer = await readDisplayedOffer(await terms);
  assert.equal(offer.stage, 'e2r');
  assert.equal(await nextAction(page, action), 'Authorize this run');
  assert(await clickUntilIdle(wallet, page, 'Authorize this run'));
  assert.equal((await readStatus(wallet, stand)).authorization.status, 'authorized');
  return offer.digest;
}

async function receipt(stand: Stand, hash: string) {
  const mined = await stand.provider.waitForTransaction(hash, 1, timeout);
  assert(mined && mined.status === 1 && mined.hash === hash);
  const block = await stand.provider.getBlock(mined.blockNumber);
  assert(block && block.hash === mined.blockHash && block.transactions[mined.index] === hash);
  assert.equal(mined.from.toLowerCase(), stand.wallet.address.toLowerCase());
  assert.equal(mined.to?.toLowerCase(), stand.depositoryAddress.toLowerCase());
  const token = ERC20Mock__factory.connect(stand.tokenAddress, stand.provider);
  const depository = Depository__factory.connect(stand.depositoryAddress, stand.provider);
  const at = { blockTag: mined.blockNumber };
  const moves = mined.logs.filter(
    log =>
      log.address.toLowerCase() === stand.tokenAddress.toLowerCase() &&
      log.topics[0] === token.interface.getEvent('Transfer').topicHash,
  );
  assert.equal(moves.length, 1);
  const [from, to, amount] = token.interface.parseLog(moves[0]!)!.args;
  assert(from === mined.from && to === mined.to && amount === 1_000_000n);
  assert.equal(await token.balanceOf(mined.from, at), 0n);
  assert.equal(await token.allowance(mined.from, mined.to!, at), 0n);
  assert.equal(await depository._reserves(stand.entityId, 1, at), 1_000_000n);
  assert.equal(await depository.entityNonces(stand.entityId, at), 1n);
  assert.equal(await stand.provider.getTransactionCount(mined.from, 'pending'), 2);
  return { hash, block: mined.blockNumber, blockHash: mined.blockHash, status: mined.status };
}

async function recover(wallet: Wallet, stand: Stand, interrupted: Awaited<ReturnType<typeof interrupt>>) {
  const { guard, deposit } = interrupted;
  const { page, audit } = await openReact(wallet, stand);
  const digest = await authorize(wallet, page, stand);
  await guard.checkHeld();
  const prompts = wallet.prompts.actions.length;
  guard.resume();
  const saved = await readHost<{ status: string; hash: string }>(wallet, stand, 'e2r/transaction', {
    entityId: stand.entityId,
  });
  assert.equal(saved.status, 'wireCommitted');
  assert.equal(saved.hash, deposit);
  const mined = await receipt(stand, deposit);
  await guard.verify();
  assert.equal(wallet.prompts.actions.length, prompts);
  assert.deepEqual(audit.unexpected, []);
  await page.close();
  return { digest, mined };
}

async function exercise(wallet: Wallet, stand: Stand, ingress: Ingress, target: Ingress) {
  await stand.publication.watch(wallet);
  const { page, audit } = await openReact(wallet, stand, expectedJourneyProbeFailure);
  await selectAnvil(page, wallet, { rpc: target.rpc, chainId: stand.targetChainId });
  await selectSepoliaRpc(wallet, page, ingress.rpc);
  await signIn(wallet, page, stand, true);
  await driveInitialAnchors(wallet, page, stand);
  const approval = await prepareDeposit(wallet, page, stand);
  const interrupted = await interrupt(wallet, page, stand, ingress, approval);
  const result = await recover(wallet, stand, interrupted);
  await stand.stop();
  assert.deepEqual(audit.unexpected, []);
  assert.deepEqual(hashes(target), []);
  // MetaMask can retry the failed HTTP request while Hosted is offline.
  // Every retry must be byte-identical. Only one may reach the chain.
  const [approvalRaw, depositRaw, ...retries] = ingress.rawTransactions;
  assert(approvalRaw && depositRaw && retries.every(raw => raw === depositRaw));
  assert.deepEqual(hashes(stand.upstream), [approval.hash, interrupted.deposit]);
  assert.deepEqual(stand.upstream.rawTransactions, [approvalRaw, depositRaw]);
  const wires = await inspectWires(stand.directory, stand.config, stand.evidence.baselineHeight);
  assert.deepEqual(
    wires.approvals.map(a => a.rawTransaction),
    ingress.rawTransactions.slice(0, 1),
  );
  assert.deepEqual(
    wires.deposits.map(d => d.rawTransaction),
    [depositRaw],
  );
  assert.equal(wires.deposits[0]!.attemptId, interrupted.attemptId);
  assert(wires.deposits[0]!.height <= interrupted.replayHeight);
  console.log(
    'E2R_RECOVERY_CONFIRMED',
    safeStringify({
      runId: stand.runId,
      directory: stand.directory,
      wires: evidenceFromWires(wires),
      ...result,
      walletRequests: ingress.rawTransactions.length,
      identicalRetries: retries.length,
      forwarded: stand.upstream.rawTransactions.length,
    }),
  );
}

const extension = process.argv[2];
assert(extension && process.argv.length <= 4, 'Usage: bun recover-deposit.ts <MetaMask extension> [compiled app]');
const stand = await startJourneyStand(resolve(process.argv[3] ?? join(import.meta.dir, '../../../dist')), true);
try {
  const profile = await mkdtemp(join(tmpdir(), 'xln-e2r-recovery-'));
  const ingress = observeRpc(stand.rpc);
  const target = observeRpc(stand.targetGateway);
  let wallet: Wallet | undefined;
  try {
    wallet = await prepareMetaMask(extension, profile, stand.wallet.phrase);
    await exercise(wallet, stand, ingress, target);
  } finally {
    ingress.close();
    target.close();
    await wallet?.context.close();
    await rm(profile, { recursive: true, force: true });
  }
} finally {
  await stand.close();
}
