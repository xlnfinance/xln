import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { safeStringify } from '../../../core/protocol/serialization';
import type { DepositView } from '../../src/hosted';
import { timeout, type Wallet } from '../metamask-browser';
import { readHost, switchWallet } from './flow';
import { assertSpendingFenced } from './payout-fence';
import type { Status } from './payout';
import type { Stand } from './flow/recovery/status';
export type HostedRestart = Awaited<ReturnType<Stand['restart']>>;

export const heights = (status: Status) => status.prefixes.map(view => ({
  chainId: view.chainId,
  scanned: view.scannedThroughHeight,
  certified: view.certifiedThroughHeight,
}));

export const pendingProof = (view: DepositView) => view.pendingJEvent?.signingRequest ?? view.pending?.signingRequests[0];

function checkReopenedStatus(stand: Stand, previous: Status, restored: Status) {
  assert.equal(restored.runId, stand.runId);
  assert.equal(restored.runtimeId, previous.runtimeId);
  assert.equal(restored.savedStep, previous.savedStep);
  assert.equal(restored.nextAction, 'certify-target');
  assert.deepEqual(restored.receipts, previous.receipts);
  assert.deepEqual(restored.authorization, { status: 'required', expiresAt: null });
  for (const [index, prefix] of restored.prefixes.entries()) {
    const prior = previous.prefixes[index]!;
    assert.equal(prefix.chainId, prior.chainId);
    assert.equal(prefix.certifiedThroughHeight, prior.certifiedThroughHeight);
    assert(prefix.scannedThroughHeight >= prior.scannedThroughHeight);
  }
  const proof = pendingProof(previous.prefixes[1]);
  assert(proof);
  assert.equal(pendingProof(restored.prefixes[1])?.digest, proof.digest);
  return proof.digest;
}

export async function assertRecoveryOffered(wallet: Wallet, page: Page, stand: Stand, paused: Status, restart: HostedRestart) {
  const restored = await readHost<Status>(wallet, stand, 'journey/status', {});
  const statusObservedMs = restart.elapsedMs();
  const pendingDigest = checkReopenedStatus(stand, paused, restored);
  const replay = restart.logs().find(event => event.message === 'recovery.replay_complete');
  assert(replay, 'No structured log for same-WAL replay');
  assert.equal(replay.runtimeId, restored.runtimeId);
  assert.equal(replay.height, restart.walHeightAtStop);
  assert.equal(replay.replayedFrameCount, replay.height - replay.checkpointHeight);
  await switchWallet(wallet, page, stand, 'target');
  await expect(page.getByTestId('request-digest')).toHaveText(pendingDigest, { timeout });
  await expect(page.getByRole('button', { name: /^Sign target (?:J-prefix|J-event)$/ })).toBeEnabled({ timeout });
  const recoveryOfferedMs = restart.elapsedMs();
  const spendingDenied = await assertSpendingFenced(wallet, page, stand, 'catchup');
  console.log('PAYOUT_RESUMED', safeStringify({
    runId: restored.runId, runtimeId: restored.runtimeId, wallet: stand.wallet.address,
    replay, statusObservedMs, recoveryOfferedMs, spendingFenceObservedMs: restart.elapsedMs(),
    heights: heights(restored), authorization: restored.authorization, pendingDigest, spendingDenied,
  }));
  return restored;
}

export async function recordCatchupAndSpendFence(wallet: Wallet, page: Page, stand: Stand, restart: HostedRestart) {
  const termsReviewOfferedMs = restart.elapsedMs();
  const spendingDenied = await assertSpendingFenced(wallet, page, stand, 'unauthorized');
  await expect.poll(() => restart.logs().some(event => event.message === 'ready'), { timeout }).toBe(true);
  const events = restart.logs();
  const ready = events.find(event => event.message === 'ready');
  const catchup = events.filter(event => event.message === 'watcher.startup_progress').find(event => event.complete);
  const chains = events.filter(event => event.message === 'watcher.startup_chain_complete');
  assert(ready && catchup, 'Missing durable watcher catch-up and server-ready logs');
  assert.equal(chains.length, 2);
  assert.deepEqual(new Set(chains.map(event => event.chainId)), new Set([stand.chainId, stand.targetChainId]));
  const afterRestartMs = (event: { ts: string }) => Date.parse(event.ts) - restart.startedAt;
  const caughtUpMs = afterRestartMs(catchup);
  const serverReadyMs = afterRestartMs(ready);
  const status = await readHost<Status>(wallet, stand, 'journey/status', {});
  console.log('PAYOUT_CATCHUP_COMPLETE', safeStringify({
    runId: stand.runId, caughtUpMs, serverReadyMs, termsReviewOfferedMs, spendingDenied,
    heights: heights(status), chains: chains.map(event => ({ ...event, afterRestartMs: afterRestartMs(event) })),
  }));
}

export async function recordNewSpendingEligible(wallet: Wallet, page: Page, stand: Stand, restart: HostedRestart) {
  await expect(page.getByRole('button', { name: 'Prepare target withdrawal', exact: true })).toBeEnabled({ timeout });
  const spendingEligibleMs = restart.elapsedMs();
  const status = await readHost<Status>(wallet, stand, 'journey/status', {});
  assert.equal(status.nextAction, 'withdrawal');
  assert.equal(status.authorization.status, 'authorized');
  assert(status.authorization.expiresAt !== null && status.authorization.expiresAt > Date.now());
  console.log('PAYOUT_NEW_SPENDING_READY', safeStringify({
    runId: stand.runId, spendingEligibleMs, authorization: status.authorization, heights: heights(status),
  }));
}
