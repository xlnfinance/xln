import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Page, type Request } from '@playwright/test';
import type { RuntimeAdapterViewFrame, RuntimeReplica, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { batchOperation, choose, openBatch, openSection, signBatch } from './wallet-ui';

type DebugWindow = Window & {
  __xln?: {
    adapter: () => RuntimeAdapter | null;
    env: () => RuntimeReplica | null;
    xln: () => Promise<XLNModule>;
    store: { getState: () => { activeEntityId: string | null } };
  };
};
export const AMOUNT = 100_000_000n;
export const WAIT = { timeout: 15_000, intervals: [100, 250, 500] };
export const readState = (page: Page, hubId: string) =>
  page.evaluate(async counterpartyId => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('Wallet diagnostics unavailable');
    const adapter = debug.adapter();
    const entityId = debug.store.getState().activeEntityId;
    if (!adapter || !entityId) throw new Error('Dispute owner unavailable');
    const frame = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId });
    const active = frame.activeEntity;
    if (!active || frame.activeEntityId !== entityId) throw new Error('Dispute Entity unavailable');
    const account = await adapter.read<
      NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number]
    >(`entity/${entityId}/account/${counterpartyId}`, { atHeight: frame.height });
    const delta = account.state.deltas.get(1);
    const jurisdiction = active.core.config.jurisdiction;
    if (!delta || !jurisdiction) throw new Error('Dispute USDC/J domain unavailable');
    const xln = await debug.xln();
    const derived = xln.deriveDelta(delta, xln.isLeftEntity(entityId, counterpartyId));
    const batch = active.core.jBatchState;
    return {
      entityId,
      signerId: active.core.signerId,
      height: frame.height,
      timestamp: active.core.timestamp,
      depository: jurisdiction.depositoryAddress,
      lastFinalizedJHeight: active.core.lastFinalizedJHeight,
      disputeConfig: account.state.disputeConfig,
      accountHeight: account.currentHeight,
      accountRoot: account.currentFrame.accountStateRoot,
      status: account.status,
      reserve: (active.core.reserves.get(1) ?? 0n).toString(),
      incomingDebt: (active.core.debtTotals.incoming.get(1) ?? 0n).toString(),
      collateral: delta.collateral.toString(),
      ondelta: delta.ondelta.toString(),
      offdelta: delta.offdelta.toString(),
      ownValue: (derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit).toString(),
      jNonce: account.state.jNonce,
      pending: Boolean(account.pendingFrame),
      mempool: account.mempoolCount,
      dispute: account.activeDispute ?? null,
      sentBatch: batch?.sentBatch
        ? {
            txHash: batch.sentBatch.txHash,
            batchHash: batch.sentBatch.batchHash,
            nonce: batch.sentBatch.entityNonce,
            lastFailure: batch.sentBatch.lastFailure,
            terminalFailure: batch.sentBatch.terminalFailure,
          }
        : null,
      batch: {
        operations: batch
          ? Object.values(batch.batch)
              .filter(Array.isArray)
              .reduce((sum, rows) => sum + rows.length, 0)
          : 0,
        sent: Boolean(batch?.sentBatch),
        finalizations: batch?.batch.disputeFinalizations.length ?? 0,
      },
    };
  }, hubId);

/** Replay the persisted journal into a separate replica even when the requested height is HEAD. */
export async function replayDispute(page: Page, hubId: string) {
  const { height, entityId, accountRoot, jNonce } = await readState(page, hubId);
  const result = await page.evaluate(async ({ height, entityId, hubId }) => {
    const debug = (window as DebugWindow).__xln;
    const env = debug?.env();
    if (!debug || !env) throw new Error('Dispute runtime unavailable');
    const xln = await debug.xln();
    const state = await xln.loadEntityStateFromStorageDb(env, entityId, height);
    const account = state?.accounts.get(hubId);
    if (!state || !account) throw new Error('Persisted dispute account unavailable');
    const debts = state.inDebtsByToken?.get(1);
    return {
      accountRoot: account.currentFrame.accountStateRoot,
      jNonce: account.state.jNonce,
      status: account.status,
      dispute: account.activeDispute ?? null,
      reserve: (state.reserves.get(1) ?? 0n).toString(),
      collateral: account.state.deltas.get(1)?.collateral.toString(),
      incomingDebt: Array.from(debts?.values() ?? []).reduce((sum, debt) => sum + debt.remainingAmount, 0n).toString(),
    };
  }, { height, entityId, hubId });
  expect(result).toMatchObject({ accountRoot, jNonce });
  return result;
}

export const readDisputeJournal = (page: Page, afterHeight: number, hubId: string) =>
  page.evaluate(
    async ({ afterHeight, hubId }) => {
      const debug = (window as DebugWindow).__xln;
      if (!debug) throw new Error('Wallet diagnostics unavailable');
      const env = debug.env();
      const entityId = debug.store.getState().activeEntityId;
      if (!env || !entityId) throw new Error('Dispute journal owner unavailable');
      const xln = await debug.xln();
      const latest = await xln.getPersistedLatestHeight(env);
      const finalizeInputs: { height: number; timestamp: number; description: string | undefined }[] = [];
      const deadlineWakes: { height: number; timestamp: number; frameHash: string; dueAt: number }[] = [];
      const submissions: {
        height: number;
        timestamp: number;
        attemptId: string;
        batchHash: string;
        entityNonce: number;
        txHash: string | undefined;
      }[] = [];
      for (let height = afterHeight + 1; height <= latest; height++) {
        // Accepted financial commands belong to canonical WAL, not the Activity log projection.
        const frame = await xln.readPersistedStorageFrameRecord(env, height);
        if (!frame) throw new Error(`DISPUTE_ACCEPTED_WAL_FRAME_MISSING:${height}`);
        for (const tx of frame.runtimeInput.runtimeTxs ?? [])
          if (tx.type === 'recordJSubmitResult' && tx.data.entityId === entityId && tx.data.outcome === 'submitted')
            submissions.push({
              height,
              timestamp: frame.timestamp,
              attemptId: tx.data.attemptId,
              batchHash: tx.data.batchHash,
              entityNonce: tx.data.entityNonce,
              txHash: tx.data.txHash,
            });
        for (const input of frame.runtimeInput.entityInputs)
          if (input.entityId === entityId) {
            for (const tx of input.entityTxs ?? []) {
              if (tx.type === 'disputeFinalize' && tx.data.counterpartyEntityId === hubId)
                finalizeInputs.push({ height, timestamp: frame.timestamp, description: tx.data.description });
              if (
                tx.type === 'scheduledWake' &&
                tx.data.jobs.some(job => job.kind === 'hook' && job.id === `dispute-deadline:${hubId}`)
              ) {
                if (!frame.frameHash) throw new Error(`DISPUTE_WAKE_FRAME_HASH_MISSING:${height}`);
                deadlineWakes.push({
                  height,
                  timestamp: frame.timestamp,
                  frameHash: frame.frameHash,
                  dueAt: tx.data.dueAt,
                });
              }
            }
          }
      }
      return { finalizeInputs, deadlineWakes, submissions };
    },
    { afterHeight, hubId },
  );
export async function faucet(page: Page, kind: 'gas' | 'reserve', amount: string): Promise<void> {
  await page.getByTestId('faucet-amount').fill(amount);
  const button = page.getByTestId(`faucet-${kind}`);
  await expect(button, `Test ${kind} faucet must be available`).toBeEnabled(WAIT);
  const matches = (request: Request) =>
    new URL(request.url()).pathname === `/api/faucet/${kind}` && request.method() === 'POST';
  let stage = 'before-request';
  const onRequest = (request: Request) => { if (matches(request)) stage = 'request-sent'; };
  const onFailure = (request: Request) => { if (matches(request)) stage = 'request-failed'; };
  page.on('request', onRequest);
  page.on('requestfailed', onFailure);
  try {
    const [result] = await Promise.all([
      page.waitForResponse(response => matches(response.request())),
      button.click(),
    ]);
    stage = `http-${result.status()}`;
    const payload = await result.json() as { success?: boolean };
    expect(result.ok() && payload.success === true, `Test ${kind} faucet request was not accepted`).toBe(true);
    await expect(button).toBeEnabled(WAIT);
  } catch (cause) {
    const notice = page.getByTestId('faucet-status');
    const role = await notice.getAttribute('role', { timeout: 250 }).catch(() => null);
    const missingNetwork = role === 'alert' && (await notice.textContent({ timeout: 250 }).catch(() => '')) ===
      'Select a network before requesting test funds.';
    const reason = missingNetwork ? 'network-unselected' : role ?? 'none';
    throw new Error(`WALLET_FAUCET_FAILED kind=${kind} stage=${stage} walletNotice=${reason}`, { cause });
  } finally {
    page.off('request', onRequest);
    page.off('requestfailed', onFailure);
  }
}

export async function fundCollateral(page: Page, hubId: string): Promise<void> {
  await flowStep('Get gas and 100 USDC on the chain and lock it as collateral in the Account.');
  await openSection(page, 'assets');
  await faucet(page, 'gas', '0.1');
  await faucet(page, 'reserve', '100');
  await expect.poll(async () => (await readState(page, hubId)).reserve, WAIT).toBe(AMOUNT.toString());
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-move').click();
  await page.getByTestId('move-from-reserve').click();
  await page.getByTestId('move-to-account').click();
  await choose(page.getByTestId('move-target-hub'), hubId);
  await page.getByTestId('move-amount').fill('100');
  await page.getByTestId('move-draft').click();
  await signBatch(page);
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expect(page.getByTestId('home-total')).toBeVisible(WAIT);
  await expect
    .poll(async () => {
      const s = await readState(page, hubId);
      return [s.reserve, s.collateral, s.ownValue, s.pending, s.mempool, s.batch];
    }, WAIT)
    .toEqual(['0', AMOUNT.toString(), AMOUNT.toString(), false, 0, { operations: 0, sent: false, finalizations: 0 }]);
}

export async function manageDispute(page: Page): Promise<void> {
  await flowStep('Open the dispute settings of the Account.');
  await page.getByTestId('account-manage').click();
  const part = page.getByTestId('manage-tab-dispute');
  if ((await part.getAttribute('aria-expanded')) !== 'true') await part.click();
}

export async function broadcast(page: Page, operation: string): Promise<void> {
  await flowStep(`Sign and send to the chain: ${operation}.`);
  await openBatch(page);
  await expect(batchOperation(page, operation)).toHaveCount(1, WAIT);
  await page.getByTestId('batch-broadcast').click();
  await expect(page.getByTestId('pending-batch')).toHaveCount(0, WAIT);
  await page.getByTestId('nav-home').locator('visible=true').first().click();
}

export async function finishSubmission(page: Page, hubId: string): Promise<void> {
  await flowStep('Finish the dispute after its deadline.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  // The canonical deadline scheduler may already have broadcast the UI request.
  // Only a remaining draft needs another user signature; receipt checks stay identical.
  await expect
    .poll(async () => {
      const s = await readState(page, hubId);
      return s.batch.finalizations > 0 || s.batch.sent || s.dispute === null;
    }, WAIT)
    .toBe(true);
  const state = await readState(page, hubId);
  if (state.batch.finalizations > 0 && !state.batch.sent) await broadcast(page, 'End the dispute');
}
