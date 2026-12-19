import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { Transaction } from 'ethers';
import type { Page } from 'playwright';
import { prepareMetaMask } from '../../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { safeStringify } from '../../../../core/protocol/serialization';
import { evidenceFromWires, inspectWires } from '../../approval-wal';
import { isEndpoint, nextResponse, openReact, selectAnvil, signIn, timeout, type Wallet } from '../../metamask-browser';
import { observeRpc } from '../../rpc-observer';
import { driveInitialAnchors } from '../anchors';
import { clickUntilIdle, fundR2C, nextAction, switchWallet } from '../flow';
import { waitSourceReceipt } from '../flow/source-receipt';
import { readDisplayedOffer } from '../flow/fee-regression';
import { expectedJourneyProbeFailure, readStatus, type Stand } from '../flow/recovery/status';
import { selectSepoliaRpc } from '../metamask-network';
import { startJourneyStand } from '../stand';
import { verifyExpiredOpening } from './expired-opening';

type Ingress = ReturnType<typeof observeRpc>;
const hashes = (probe: Ingress) => probe.rawTransactions.map(raw => Transaction.from(raw).hash);

async function fundSource(wallet: Wallet, page: Page, stand: Stand, ingress: Ingress, pauseAtDeposit: boolean) {
  let action = '';
  for (let count = 0; count < 100; count++) {
    action = await nextAction(page, action);
    console.log('R2C_SETUP', action);
    if (pauseAtDeposit && action === 'Sign R2C command') {
      const state = await readStatus(wallet, stand);
      assert.equal(ingress.rawTransactions.length, 2);
      assert.deepEqual(hashes(stand.upstream), hashes(ingress));
      assert(state.r2c.depositCertified && state.r2c.deposit?.hash === hashes(ingress)[1]);
      return state;
    }
    if (action === 'Prepare Cross-J intent') {
      assert.equal(ingress.rawTransactions.length, 3);
      assert.deepEqual(hashes(stand.upstream), hashes(ingress));
      const state = await readStatus(wallet, stand);
      assert(state.r2c.status === 'certified' && state.r2c.collateral === 1_000_000n);
      assert.equal(state.r2c.receipt?.hash, hashes(ingress)[2]);
      assert.equal(state.cross.status, 'notSubmitted');
      return state;
    }
    assert.notEqual(action, 'done');
    await switchWallet(wallet, page, stand, /\btarget\b/.test(action) ? 'target' : 'source');
    if (action === 'Fund source collateral') {
      await fundR2C(wallet, page, stand, ingress);
    } else {
      assert(await clickUntilIdle(wallet, page, action));
      await waitSourceReceipt(page, stand, action);
    }
  }
  throw new Error('R2C did not reach certified collateral');
}

async function review(wallet: Wallet, page: Page, stand: Stand) {
  let action = '';
  for (let count = 0; count < 20; count++) {
    action = await nextAction(page, action);
    console.log('R2C_RESUME', action);
    if (action === 'Review run terms') break;
    assert.match(action, /^(Sign J-(prefix|event)|Publish (source|target) route)$/);
    await switchWallet(wallet, page, stand, action.includes('target') ? 'target' : 'source');
    assert(await clickUntilIdle(wallet, page, action));
  }
  assert.equal(action, 'Review run terms');
  await switchWallet(wallet, page, stand, 'source');
  const pending = nextResponse(page, 'journey/terms');
  assert(await clickUntilIdle(wallet, page, action));
  const offer = await readDisplayedOffer(await pending);
  assert.equal(offer.stage, stage);
  assert.equal(await nextAction(page, action), 'Authorize this run');
  assert(await clickUntilIdle(wallet, page, 'Authorize this run'));
  const status = await readStatus(wallet, stand);
  assert.equal(status.authorization.status, 'authorized');
  assert.equal(status.cross.status, 'notSubmitted');
  return offer.digest;
}

async function restore(wallet: Wallet, stand: Stand, ingress: Ingress, prior: Awaited<ReturnType<typeof fundSource>>) {
  const guard = await stand.publication.recoverCollateral(ingress.rawTransactions.slice(), stage);
  const logs = await stand.crashSource();
  await expect.poll(() => logs().some(e => e.message === 'ready'), { timeout }).toBe(true);
  const replay = logs().find(e => e.message === 'recovery.replay_complete');
  assert(replay && replay.runtimeId === prior.runtimeId && replay.height >= prior.runtimeHeight);
  assert.equal(replay.height, replay.checkpointHeight + replay.replayedFrameCount);
  await guard.restore();
  console.log('R2C_REPLAYED', safeStringify(replay));
  const noAttempt = (url: string, status: number) => beforeR2C && status === 409 && isEndpoint(url, 'r2c/transaction');
  const { page, audit } = await openReact(wallet, stand, noAttempt);
  const probes: Promise<unknown>[] = [];
  page.on('response', response => {
    if (noAttempt(response.url(), response.status())) probes.push(response.json());
  });
  await signIn(wallet, page, stand, true);
  const current = await readStatus(wallet, stand);
  assert.equal(current.runId, prior.runId);
  assert.equal(current.savedStep, beforeR2C ? 'deposit' : 'r2c');
  assert.equal(current.authorization.status, 'required');
  assert(current.r2c.depositCertified);
  assert.deepEqual(current.r2c.deposit, prior.r2c.deposit);
  assert.equal(current.r2c.status, prior.r2c.status);
  assert.equal(current.r2c.collateral, prior.r2c.collateral);
  assert.deepEqual(current.r2c.receipt, prior.r2c.receipt);
  assert.equal(current.cross.status, 'notSubmitted');
  const result = await guard.verify(await review(wallet, page, stand));
  if (beforeR2C) {
    const funded = await fundSource(wallet, page, stand, ingress, false);
    assert.equal(funded.r2c.status, 'certified');
    assert.equal(funded.r2c.receipt?.hash, hashes(ingress)[2]);
    assert.deepEqual(hashes(ingress).slice(0, 2), result.hashes);
  }
  // A freshly restored deposit has no signed R2C transaction yet.
  for (const body of await Promise.all(probes)) assert.deepEqual(body, { error: 'HOSTED_E2R_ATTEMPT_NOT_PENDING' });
  assert.deepEqual(audit.unexpected, []);
  await page.close();
  return { ...result, hashes: hashes(ingress), replayHeight: replay.height };
}

async function exercise(wallet: Wallet, stand: Stand, ingress: Ingress, target: Ingress) {
  await stand.publication.watch(wallet);
  const { page, audit } = await openReact(
    wallet,
    stand,
    (url, status) =>
      expectedJourneyProbeFailure(url, status) ||
      (expireOpening && status === 409 && isEndpoint(url, 'cross-j/accounts/commit')),
  );
  await selectAnvil(page, wallet, { rpc: target.rpc, chainId: stand.targetChainId });
  await selectSepoliaRpc(wallet, page, ingress.rpc);
  await signIn(wallet, page, stand, true);
  await driveInitialAnchors(wallet, page, stand);
  const prior = await fundSource(wallet, page, stand, ingress, beforeR2C);
  if (expireOpening) {
    await verifyExpiredOpening(wallet, page, stand);
    assert.deepEqual(audit.unexpected, []);
    assert.equal(hashes(ingress).length, 3);
    assert.deepEqual(hashes(stand.upstream), hashes(ingress));
    assert.deepEqual(hashes(target), []);
    assert.deepEqual(hashes(stand.targetUpstream), []);
    return;
  }
  await page.close();
  assert.deepEqual(audit.unexpected, []);
  const result = await restore(wallet, stand, ingress, prior);
  await stand.stop();
  assert.deepEqual(hashes(ingress), result.hashes);
  assert.deepEqual(hashes(stand.upstream), result.hashes);
  assert.deepEqual(hashes(target), []);
  assert.deepEqual(hashes(stand.targetUpstream), []);
  const wires = evidenceFromWires(await inspectWires(stand.directory, stand.config, stand.evidence.baselineHeight));
  assert.deepEqual(
    wires.approvals.map(a => a.hash),
    result.hashes.slice(0, 1),
  );
  assert.deepEqual(
    wires.deposits.map(d => d.hash),
    result.hashes.slice(1),
  );
  assert.equal(wires.deposits.length, 2);
  assert(wires.deposits[0]!.height <= result.replayHeight);
  assert.equal(wires.deposits[1]!.height > result.replayHeight, beforeR2C);
  console.log(
    'R2C_RECOVERY_CONFIRMED',
    safeStringify({ runId: stand.runId, directory: stand.directory, wires, ...result }),
  );
}

const extension = process.argv[2];
const beforeR2C = process.argv[4] === '--before-r2c';
const stage = beforeR2C ? 'r2c' : 'cross-j';
const expireOpening = process.argv[4] === '--expire-opening';
assert(
  extension && (process.argv.length <= 4 || (process.argv.length === 5 && (expireOpening || beforeR2C))),
  'Usage: bun recover-collateral.ts <MetaMask extension> [compiled app] [--expire-opening|--before-r2c]',
);
const stand = await startJourneyStand(resolve(process.argv[3] ?? join(import.meta.dir, '../../../dist')), true);
try {
  const profile = await mkdtemp(join(tmpdir(), 'xln-r2c-recovery-'));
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
