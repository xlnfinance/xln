import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import type { Page, Route } from 'playwright';
import { confirmInMetaMask, prepareMetaMask } from '../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import type { hostedFrameReceipt } from '../../core/api/server/hosted-wallet/receipt';
import { startDepositStand } from './deposit-stand';

import {
  api,
  clickWithMetaMask,
  isEndpoint,
  nextResponse,
  openReact,
  prepare,
  readView,
  reconnect,
  signButton,
  signIn,
  timeout,
  waitForStatus,
  type Wallet,
} from './metamask-browser';

type Stand = Awaited<ReturnType<typeof startDepositStand>>;
type Receipt = ReturnType<typeof hostedFrameReceipt>;
const prefix = 'j-prefix/attest';
const verify = 'j-prefix/j-event/verify';
const commit = 'j-prefix/j-event/commit';

async function holdStaleProof(wallet: Wallet, page: Page) {
  const intercepted = Promise.withResolvers<Route>();
  await page.route(`**${api}${verify}`, intercepted.resolve, { times: 1 });
  const request = page.waitForRequest(req => isEndpoint(req.url(), verify), { timeout });
  // The competing tab uses the real signed proof. Delay only its network delivery.
  await signButton(page, 'Sign J-event').click({ timeout });
  const [route] = await confirmInMetaMask(wallet, Promise.all([intercepted.promise, request]));
  return async () => {
    const response = nextResponse(page, verify, 409);
    await route.continue();
    assert.deepEqual(await (await response).json(), { error: 'HOSTED_J_EVENT_STALE' });
    await expect(page.getByText('Signing request changed. Hosted state refreshed.', { exact: true })).toBeVisible({
      timeout,
    });
  };
}

async function certifyDeposit(wallet: Wallet, page: Page, stand: Stand, warmWallet: Wallet, warmPage: Page) {
  const before = await readView(wallet, stand);
  const prefixRequest = before.pending?.signingRequests[0];
  assert(prefixRequest && prefixRequest.typedData.primaryType === 'JPrefixAttestation');
  await expect(page.getByTestId('request-digest')).toHaveText(prefixRequest.digest, { timeout });
  const intent = { entityId: stand.entityId, tokenId: stand.tokenId, amount: '1000000' };
  const refused = await wallet.context.request.post(stand.origin + api + 'e2r/prepare', {
    headers: { origin: stand.origin },
    data: intent,
  });
  assert.equal(refused.status(), 503, await refused.text());
  assert.deepEqual(await refused.json(), { error: 'RUNTIME_COMMAND_NOT_READY:j-catchup' });
  const vote = await clickWithMetaMask(wallet, page, 'Sign J-prefix', prefix);
  assert.equal((await vote.json()).digest, prefixRequest.digest);

  const range = (await readView(wallet, stand)).pendingJEvent?.signingRequest;
  assert(range && range.typedData.primaryType === 'JEventRange');
  await expect(page.getByTestId('request-digest')).toHaveText(range.digest, { timeout });
  const releaseStale = await holdStaleProof(warmWallet, warmPage);
  const staged = await clickWithMetaMask(wallet, page, 'Sign J-event', verify);
  const frame = await staged.json();
  assert.equal(frame.digest, range.digest);
  assert.equal(frame.status, 'awaitingFrameSignatures');
  assert.deepEqual(
    frame.manifest.map((request: { typedData: { primaryType: string } }) => request.typedData.primaryType),
    ['EntityFrameCertificate'],
  );
  await expect(page.getByTestId('request-digest')).toHaveText(frame.manifest[0].hash, { timeout });

  const committed = await clickWithMetaMask(wallet, page, 'Sign Entity frame', commit);
  const receipt: Receipt = await committed.json();
  assert.deepEqual(receipt, {
    status: 'committed',
    digest: range.digest,
    frameHash: frame.frame.hash,
    entityHeight: frame.frame.height,
    runtimeHeight: receipt.runtimeHeight,
  });
  assert(receipt.runtimeHeight > stand.baseline.walHeight);
  await expect(page.getByTestId('wal-height')).toHaveText(String(receipt.runtimeHeight), { timeout });
  await releaseStale();
  return {
    receipt,
    body: committed.request().postData(),
    signingDigests: [prefixRequest.digest, range.digest, frame.manifest[0].hash],
  };
}

async function assertRetry(page: Page, result: Awaited<ReturnType<typeof certifyDeposit>>) {
  const response = nextResponse(page, commit);
  await page.getByRole('button', { name: 'Retry exact submission', exact: true }).click({ timeout });
  const duplicate = await response;
  assert.equal(duplicate.request().postData(), result.body);
  assert.deepEqual(await duplicate.json(), result.receipt);
  await expect(page.getByText('Original commit receipt returned.', { exact: true })).toBeVisible({ timeout });
}

async function browserVersion(page: Page) {
  const session = await page.context().newCDPSession(page);
  try {
    return (await session.send('Browser.getVersion')).product;
  } finally {
    await session.detach();
  }
}

async function resumeDeposit(stand: Stand, first: Wallet, fresh: Wallet) {
  const initial = await openReact(first, stand);
  await signIn(first, initial.page, stand);
  const before = await readView(first, stand);
  assert.equal(before.certifiedThroughHeight, stand.baseline.certified);
  assert(before.certifiedThroughHeight < stand.deposit.blockNumber);
  const pending = before.pending?.signingRequests[0];
  assert(pending);
  await waitForStatus(initial.page, stand, before);
  await expect(initial.page.getByTestId('request-digest')).toHaveText(pending.digest, { timeout });
  const chromium = await browserVersion(initial.page);
  await initial.page.close();
  assert(!first.context.pages().some(page => page.url().startsWith(stand.origin)));

  const target = await stand.mineLater();
  await expect.poll(async () => (await readView(first, stand)).scannedThroughHeight, { timeout }).toBe(target);
  const observed = await readView(first, stand);
  assert(observed.scannedThroughHeight > stand.deposit.blockNumber);
  assert.equal(observed.certifiedThroughHeight, before.certifiedThroughHeight);
  assert.deepEqual(observed.pending, before.pending);
  const warm = await openReact(first, stand);
  await waitForStatus(warm.page, stand, observed);
  await expect(warm.page.getByTestId('request-digest')).toHaveText(pending.digest, { timeout });
  assert(!warm.audit.entries.some(entry => entry.endpoint === 'login'));
  await reconnect(first, warm.page);
  console.log(
    'BROWSER_WARM_RESUME',
    JSON.stringify({
      runId: stand.runId,
      chromium,
      before: before.scannedThroughHeight,
      scanned: observed.scannedThroughHeight,
      certified: observed.certifiedThroughHeight,
      digest: pending.digest,
    }),
  );

  const restored = await openReact(fresh, stand);
  await signIn(fresh, restored.page, stand);
  await waitForStatus(restored.page, stand, observed);
  await expect(restored.page.getByTestId('request-digest')).toHaveText(pending.digest, { timeout });
  assert(restored.audit.entries.some(entry => entry.endpoint === 'login' && entry.status === 200));
  console.log('BROWSER_FRESH_PROFILE_SIWE', JSON.stringify({ runId: stand.runId, digest: pending.digest }));
  return { initial, warm, restored, observed };
}

async function run(stand: Stand, first: Wallet, fresh: Wallet) {
  const { initial, warm, restored, observed } = await resumeDeposit(stand, first, fresh);
  const result = await certifyDeposit(fresh, restored.page, stand, first, warm.page);
  const after = await readView(fresh, stand);
  assert(after.certifiedThroughHeight >= stand.deposit.blockNumber);
  assert.equal(after.runId, stand.runId);
  assert.equal(after.pending, null);
  assert.equal(after.pendingJEvent, null);
  await waitForStatus(restored.page, stand, after);
  await waitForStatus(warm.page, stand, after);
  await assertRetry(restored.page, result);
  const staleIndex = warm.audit.entries.findIndex(entry => entry.endpoint === verify && entry.status === 409);
  assert(
    staleIndex >= 0 &&
      warm.audit.entries.slice(staleIndex + 1).some(entry => entry.endpoint === prepare && entry.status === 200),
  );
  const audits = [initial.audit, warm.audit, restored.audit];
  assert.deepEqual(
    audits.flatMap(audit => audit.unexpected),
    [],
  );
  console.log(
    'BROWSER_DEPOSIT_RECEIPT',
    JSON.stringify({
      runId: stand.runId,
      before: {
        scanned: observed.scannedThroughHeight,
        certified: observed.certifiedThroughHeight,
      },
      after: { scanned: after.scannedThroughHeight, certified: after.certifiedThroughHeight },
      wallet: fresh.version,
      receipt: result.receipt,
      signingDigests: result.signingDigests,
      signingPrompts: 3,
      staleSigningPrompts: 1,
      exactRetryMatched: true,
      recoveryWhileSpendingFenced: true,
      staleRefresh: true,
      browserJCatchupRequests: 0,
      browserUnexpectedConsoleMessages: 0,
      responseStatuses: audits.map(audit => audit.statuses),
    }),
  );
  return result;
}

const extension = process.argv[2];
assert(extension, 'Usage: bun run deposit-browser.ts <pinned MetaMask extension directory> [compiled app directory]');
const staticDir = resolve(process.argv[3] ?? join(import.meta.dir, '../dist'));
assert(await Bun.file(join(staticDir, 'index.html')).exists(), `Build the React application at ${staticDir} first`);
const profiles = await mkdtemp(join(tmpdir(), 'xln-deposit-browser-'));
let stand: Stand | undefined;
let first: Wallet | undefined;
let fresh: Wallet | undefined;
try {
  stand = await startDepositStand(staticDir);
  assert.equal(stand.baseline.walletKeyPresent, false);
  first = await prepareMetaMask(extension, join(profiles, 'first'), stand.wallet.phrase);
  fresh = await prepareMetaMask(extension, join(profiles, 'fresh'), stand.wallet.phrase);
  const result = await run(stand, first, fresh);
  const wal = await stand.verifyCredit(result.receipt);
  console.log(
    'BROWSER_DEPOSIT_WAL',
    JSON.stringify({ runId: stand.runId, deposit: stand.deposit, baseline: stand.baseline, ...wal }),
  );
} finally {
  await Promise.allSettled([fresh?.context.close(), first?.context.close()]);
  await stand?.close();
  await rm(profiles, { recursive: true, force: true });
}
