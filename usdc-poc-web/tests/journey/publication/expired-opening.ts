import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { safeStringify } from '../../../../core/protocol/serialization';
import { api, isEndpoint, signButton, timeout, type Wallet } from '../../metamask-browser';
import { clickUntilIdle, nextAction, switchWallet } from '../flow';
import { readStatus, type Stand } from '../flow/recovery/status';

const commit = 'cross-j/accounts/commit';

// Hold the actual wallet-certified pair in transit. A prompt-time check alone
// cannot stop a request signed in time but received after the route expires.
async function delayedCommit(page: Page, expiresAt: number) {
  const url = '**' + api + commit;
  const response = page.waitForResponse(r => isEndpoint(r.url(), commit), {
    timeout: expiresAt - Date.now() + timeout,
  });
  let sentAt = 0;
  await page.route(
    url,
    async route => {
      sentAt = Date.now();
      await Bun.sleep(Math.max(0, expiresAt - sentAt + 50));
      await route.continue();
    },
    { times: 1 },
  );
  await signButton(page, 'Commit Cross-J Account frames').click({ timeout });
  const result = await response;
  assert(sentAt > 0 && sentAt < expiresAt && Date.now() >= expiresAt);
  assert.equal(result.status(), 409);
  assert.equal((await result.json()).error, 'HOSTED_CROSS_J_OPENING_EXPIRED');
  return expiresAt - sentAt;
}

async function checkExpired(wallet: Wallet, page: Page, stand: Stand) {
  const prior = await readStatus(wallet, stand);
  const expiresAt = prior.cross.route?.expiresAt;
  assert(expiresAt && prior.cross.accountPairReady && prior.cross.status === 'authorized');
  assert(prior.authorization.expiresAt && prior.authorization.expiresAt > expiresAt);
  const remainingMs = await delayedCommit(page, expiresAt);
  const retry = await wallet.context.request.post(stand.origin + api + 'cross-j/accounts/prepare', {
    headers: { origin: stand.origin },
    data: { entityId: stand.entityId },
  });
  assert.equal(retry.status(), 409);
  assert.equal((await retry.json()).error, 'HOSTED_CROSS_J_OPENING_EXPIRED');
  const after = await readStatus(wallet, stand);
  assert.equal(after.authorization.status, 'authorized');
  assert.equal(after.cross.route?.routeHash, prior.cross.route?.routeHash);
  assert.equal(after.cross.status, 'authorized');
  assert.equal(after.cross.accountPairReady, false);
  assert.equal(after.cross.accountPairExpired, true);
  assert.equal(after.r2c.collateral, 1_000_000n);
  await page.getByTestId('cross-j-expired').waitFor({ state: 'visible', timeout });
  console.log(
    'OPENING_EXPIRED',
    safeStringify({
      runId: stand.runId,
      remainingMs,
      expiresAt,
      grantRemainingMs: prior.authorization.expiresAt - Date.now(),
      commit: 409,
      prepare: 409,
    }),
  );
}

export async function verifyExpiredOpening(wallet: Wallet, page: Page, stand: Stand) {
  let action = '';
  for (let count = 0; count < 48; count++) {
    action = await nextAction(page, action);
    console.log('OPENING_ACTION', action);
    assert.notEqual(action, 'done');
    await switchWallet(wallet, page, stand, /\btarget\b/.test(action) ? 'target' : 'source');
    if (action === 'Commit Cross-J Account frames') return checkExpired(wallet, page, stand);
    assert(await clickUntilIdle(wallet, page, action));
  }
  throw new Error('Did not reach the opening pair');
}
