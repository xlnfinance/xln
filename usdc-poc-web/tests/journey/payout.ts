import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import { formatUnits, Transaction } from 'ethers';
import type { Page, Response } from 'playwright';
import { confirmInMetaMask } from '../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { safeStringify } from '../../../core/protocol/serialization';
import type { DepositView } from '../../src/hosted';
import { api, nextResponse, openReact, signButton, signIn, timeout, type Wallet } from '../metamask-browser';
import { rawWire, reached, sendRaw, type observeRpc } from '../rpc-observer';
import { clickUntilIdle, readHost, switchWallet } from './flow';
import { readPayoutAnchor, readPayoutChain, wirePayer } from './payout-chain';
import { expirePayoutGrant } from './payout-fence';
import { assertRecoveryOffered, heights, pendingProof, recordCatchupAndSpendFence, recordNewSpendingEligible, type HostedRestart } from './payout-recovery';
import type { Stand } from './flow/recovery/status';
type Observer = ReturnType<typeof observeRpc>;
type Receipt = { hash: string; blockNumber: number; certified: boolean };
export type Status = {
  runId: string;
  runtimeId: string;
  savedStep: string;
  nextAction: string;
  authorization: { status: 'authorized' | 'expired' | 'required'; expiresAt: number | null };
  targets: { accounts: { source: { ackPending: boolean }; target: { ackPending: boolean } } };
  prefixes: [DepositView, DepositView];
  receipts: { cover: Receipt | null; withdrawal: Receipt | null };
  payout: { recipient: string; amount: bigint; balanceIncrease: bigint } | null;
};

const coverRoute = 'command/commit';
const recoveryRoute = 'j-prefix/j-event/commit';
const withdrawalRoute = 'withdrawal/transaction';
export const readStatus = (wallet: Wallet, stand: Stand) => readHost<Status>(wallet, stand, 'journey/status', {});

const scanReadyFor = (view: Status, receipt: Receipt | null) => Boolean(
  receipt && view.nextAction === 'certify-target' &&
  view.prefixes[1].scannedThroughHeight >= receipt.blockNumber && pendingProof(view.prefixes[1]),
);

async function statusWhen(wallet: Wallet, stand: Stand, predicate: (status: Status) => boolean) {
  let observed: Status | undefined;
  await expect.poll(async () => {
    observed = await readStatus(wallet, stand);
    return predicate(observed);
  }, { timeout }).toBe(true);
  assert(observed);
  return observed;
}

async function nextControl(page: Page, previous: string, field: string) {
  const outcome = await page.waitForFunction(
    ({ previous, field }) => {
      if (document.querySelector(`[data-testid="${field}"]`)?.textContent?.trim()) return 'done';
      const error = document.querySelector<HTMLElement>('[role="alert"]');
      if (error?.innerText) throw new Error(error.innerText);
      const action = document.querySelector<HTMLButtonElement>('[data-testid="journey-action"]:enabled')?.innerText;
      const recovery = Array.from(document.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')).find(
        button => /^Sign (?:(?:source|target) )?(J-prefix|J-event|Entity frame|Account frame|Account dispute|Entity profile)$/.test(
          button.innerText,
        ),
      )?.innerText;
      return recovery && previous !== recovery ? recovery : action && previous !== action ? action : null;
    },
    { previous, field },
    { timeout },
  );
  return (await outcome.jsonValue()) as string;
}

function trackCommits(page: Page, stand: Stand, routes: string[]) {
  const entries: Response[] = [];
  page.on('response', response => {
    if (response.status() !== 200 || !routes.some(route => new URL(response.url()).pathname === api + route)) return;
    if (response.request().postDataJSON().entityId === stand.evidence.targetEntityId) entries.push(response);
  });
  return entries;
}

async function retryCommit(wallet: Wallet, stand: Stand, original: Response) {
  const expected = await original.json();
  const route = new URL(original.url()).pathname.slice(api.length);
  const response = await wallet.context.request.post(stand.origin + api + route, {
    headers: { origin: stand.origin, 'content-type': 'application/json' },
    data: original.request().postData()!,
  });
  assert.equal(response.status(), 200, await response.text());
  assert.deepEqual(await response.json(), expected);
  return expected;
}

async function confirmWithdrawal(wallet: Wallet, page: Page, stand: Stand, ingress: Observer, action: string) {
  const walletAddress = stand.wallet.address.toLowerCase();
  const before = (await readStatus(wallet, stand)).prefixes[1].certifiedThroughHeight;
  const beforeCommit = stand.commitHeights().at(-1) ?? 0;
  const publication = stand.targetUpstream.pause(call => {
    const raw = rawWire(call);
    return Boolean(raw && wirePayer(raw) === walletAddress);
  });
  const prepared = nextResponse(page, withdrawalRoute);
  let wire: { raw: string; hash: string; attemptId: string; beforeCommit: number; afterCommit: number } | undefined;
  try {
    await signButton(page, action).click({ timeout });
    const pending = await (await prepared).json();
    assert.equal(pending.status, 'awaitingTransaction');
    const call = await confirmInMetaMask(wallet, reached(publication.seen, 'committed withdrawal reaching upstream'));
    const raw = rawWire(call);
    assert(raw && ingress.rawTransactions.at(-1) === raw);
    const tx = Transaction.from(raw);
    assert(tx.hash);
    assert.equal(tx.data, pending.transaction.data);
    assert.equal(tx.from?.toLowerCase(), walletAddress);
    assert.equal(tx.to?.toLowerCase(), stand.targetDepositoryAddress.toLowerCase());
    assert.equal(tx.nonce, Number(pending.transaction.nonce));
    assert.equal(tx.chainId, BigInt(stand.targetChainId));
    assert.equal(await stand.targetProvider.getTransaction(tx.hash), null);
    assert(!stand.targetUpstream.rawTransactions.includes(raw));
    const afterCommit = stand.commitHeights().at(-1);
    assert(afterCommit && afterCommit > beforeCommit);
    wire = { raw, hash: tx.hash, attemptId: pending.attemptId, beforeCommit, afterCommit };
  } finally {
    publication.resume(Boolean(wire));
  }
  assert(wire);
  const receipt = await stand.targetProvider.waitForTransaction(wire.hash, 1, timeout);
  assert.equal(receipt?.status, 1);
  const hash = wire.hash;
  const mined = await statusWhen(wallet, stand, view =>
    view.receipts.withdrawal?.hash === hash && scanReadyFor(view, view.receipts.withdrawal));
  assert.equal(mined.prefixes[1].certifiedThroughHeight, before);
  assert.equal(mined.savedStep, 'withdrawal-mined');
  assert.equal(mined.receipts.withdrawal?.certified, false);
  assert.equal(mined.nextAction, 'certify-target');
  await expect(page.getByTestId('withdrawal-hash')).toHaveText(wire.hash, { timeout });
  await expect(page.getByTestId('withdrawal-status')).toContainText(/Runtime certification/i, { timeout });
  console.log('WITHDRAWAL_MINED', safeStringify({
    runId: stand.runId, receipt: mined.receipts.withdrawal, heights: heights(mined), wireWalHeight: wire.afterCommit,
  }));
  return wire;
}

async function markCoverAndRestart(wallet: Wallet, page: Page, stand: Stand, gateway: Observer) {
  const coverCommits = trackCommits(page, stand, [coverRoute]);
  const anchor = await readPayoutAnchor(stand);
  const coverAction = 'Fund Hub cover';
  await switchWallet(wallet, page, stand, 'target');
  assert(await clickUntilIdle(wallet, page, coverAction), coverAction);
  let action = coverAction;
  for (let count = 0; count < 10; count++) {
    action = await nextControl(page, action, 'cover-hash');
    if (action === 'done') break;
    assert.match(action, /cover|base J-prefix/i);
    assert(await clickUntilIdle(wallet, page, action), action);
    if (coverCommits.length) break;
  }
  const paused = await statusWhen(wallet, stand, view => scanReadyFor(view, view.receipts.cover));
  const cover = paused.receipts.cover;
  assert(cover && paused.prefixes[1].certifiedThroughHeight < cover.blockNumber);
  assert.equal(paused.savedStep, 'cover-mined');
  assert.equal(cover.certified, false);
  assert(paused.prefixes[1].scannedThroughHeight >= cover.blockNumber);
  assert.equal(paused.receipts.withdrawal, null);
  assert.deepEqual(gateway.rawTransactions, []);
  await expect(page.getByTestId('cover-hash')).toHaveText(cover.hash, { timeout });
  await expect(page.getByTestId('cover-status')).toContainText(/Runtime certification/i, { timeout });
  const pendingDigest = pendingProof(paused.prefixes[1])!.digest;
  await expect(page.getByTestId('request-digest')).toHaveText(pendingDigest, { timeout });
  await expect(page.getByRole('button', { name: /^Sign target (?:J-prefix|J-event)$/ })).toBeEnabled({ timeout });
  const original = coverCommits.at(-1);
  assert(original, 'Hub cover request was committed through a MetaMask-signed frame');
  const request = original.request().postData()!;
  const receipt = await original.json();
  await page.close();
  const restart = await stand.restart();
  console.log('COVER_MINED_AND_INTERRUPTED', safeStringify({
    runId: stand.runId, directory: stand.directory, cover, receipt, pendingDigest, heights: heights(paused),
    outageMs: restart.outageMs, apiReadyMs: restart.apiReadyMs, walHeightAtStop: restart.walHeightAtStop,
    startedAt: new Date(restart.startedAt).toISOString(),
    headsAtStop: restart.headsAtStop, headsBeforeRestart: restart.headsBeforeRestart,
    savedStep: paused.savedStep, nextAction: paused.nextAction,
  }));
  return { anchor, paused, cover, coverCommit: { request, receipt }, restart };
}

export async function drivePayout(wallet: Wallet, page: Page, stand: Stand, ingress: Observer) {
  const { anchor, paused, cover, coverCommit, restart } = await markCoverAndRestart(wallet, page, stand, ingress);
  const resumed = await openReact(wallet, stand);
  try {
    await signIn(wallet, resumed.page, stand, true);
    const restored = await assertRecoveryOffered(wallet, resumed.page, stand, paused, restart);
    await expect(resumed.page.getByTestId('cover-hash')).toHaveText(cover.hash, { timeout });
    await expect(resumed.page.getByTestId('saved-step')).toHaveText('cover-mined');
    await expect(resumed.page.getByTestId('next-step')).toHaveText('Next step: Certify target evidence');
    for (const [index, role] of (['source', 'target'] as const).entries()) {
      const { scannedThroughHeight, certifiedThroughHeight } = restored.prefixes[index]!;
      await expect(resumed.page.getByTestId(`${role}-certified-height`)).toHaveText(String(certifiedThroughHeight));
      await expect.poll(async () => Number(await resumed.page.getByTestId(`${role}-scan-height`).textContent()))
        .toBeGreaterThanOrEqual(scannedThroughHeight);
    }
    const duplicateCover = await wallet.context.request.post(stand.origin + api + coverRoute, {
      headers: { origin: stand.origin, 'content-type': 'application/json' }, data: coverCommit.request,
    });
    assert.equal(duplicateCover.status(), 200, await duplicateCover.text());
    assert.deepEqual(await duplicateCover.json(), coverCommit.receipt);
    const commits = trackCommits(resumed.page, stand, [recoveryRoute]);
    const wire = await finishWithdrawal(wallet, resumed.page, stand, ingress, restored, restart);
    const complete = await statusWhen(wallet, stand, view => view.nextAction === 'complete');
    assert(complete.payout && complete.receipts.withdrawal);
    assert.equal(complete.savedStep, 'complete');
    assert.equal(complete.payout.recipient.toLowerCase(), stand.wallet.address.toLowerCase());
    assert.equal(complete.receipts.withdrawal.hash, wire.hash);
    assert.equal(complete.receipts.cover?.hash, cover.hash);
    assert.equal(complete.receipts.cover?.blockNumber, cover.blockNumber);
    assert.equal(complete.receipts.cover?.certified, true);
    assert.equal(complete.receipts.withdrawal.certified, true);
    assert.equal(complete.payout.balanceIncrease, complete.payout.amount);
    assert(complete.payout.amount >= 850_000n);
    assert(complete.prefixes[1].certifiedThroughHeight >= complete.receipts.withdrawal.blockNumber);
    assert.equal(complete.targets.accounts.source.ackPending, false);
    assert.equal(complete.targets.accounts.target.ackPending, false);
    const label = `${formatUnits(complete.payout.amount, 6)} USDC`;
    await expect(resumed.page.getByTestId('payout-amount')).toHaveText(label, { timeout });
    await expect(resumed.page.getByTestId('payout-balance-increase')).toHaveText(label, { timeout });
    const lastCertification = commits.at(-1);
    assert(lastCertification, 'No withdrawal certification commit was recorded');
    const certificationReceipt = await retryCommit(wallet, stand, lastCertification);
    assert.deepEqual(ingress.rawTransactions, [wire.raw]);
    assert.equal((await sendRaw(ingress.rpc, wire.raw)).result, wire.hash);
    const retry = await readStatus(wallet, stand);
    assert.deepEqual(retry.receipts, complete.receipts);
    assert.deepEqual(retry.payout, complete.payout);
    const chain = await readPayoutChain(stand, anchor, { cover: cover.hash, withdrawal: wire.hash }, complete.payout.amount);
    console.log('PAYOUT_COMPLETE', safeStringify({
      ...complete, chain, exactCoverRetry: true, exactWithdrawalRetry: true, certificationReceipt,
    }));
    return { ...resumed, cover, wire, complete };
  } catch (error) {
    console.error('PAYOUT_BROWSER_FAILURE', JSON.stringify({
      body: await resumed.page.locator('main').innerText(),
      audit: { ...resumed.audit, entries: resumed.audit.entries.slice(-40) },
    }));
    throw error;
  }
}

async function finishWithdrawal(wallet: Wallet, page: Page, stand: Stand, ingress: Observer, restored: Status, restart: HostedRestart) {
  let previous = '';
  let testedExpiry = false;
  let wire: Awaited<ReturnType<typeof confirmWithdrawal>> | undefined;
  const completeField = 'payout-amount';
  for (let count = 0; count < 75; count++) {
    const action = await nextControl(page, previous, completeField);
    if (action === 'done') {
      assert(wire, 'Completed without a new MetaMask-signed withdrawal');
      return wire;
    }
    const sourceAction = /source|review payout|authorize/i.test(action);
    await switchWallet(wallet, page, stand, sourceAction ? 'source' : 'target');
    console.log('PAYOUT_ACTION', JSON.stringify({ runId: stand.runId, action }));
    if (count === 0) assert(restored.nextAction === 'certify-target' && /^Sign target /.test(action));
    if (action === 'Review payout terms' && !testedExpiry) {
      await recordCatchupAndSpendFence(wallet, page, stand, restart);
      await expirePayoutGrant(wallet, page, stand, () => readStatus(wallet, stand), restart.elapsedMs);
      testedExpiry = true;
      previous = '';
      continue;
    } else if (action === 'Withdraw to MetaMask') {
      assert(testedExpiry, 'Withdrawal proceeded without testing an expired payout grant');
      assert(!wire, 'React offered a second withdrawal');
      wire = await confirmWithdrawal(wallet, page, stand, ingress, action);
    } else {
      if (action === 'Prepare target withdrawal') await recordNewSpendingEligible(wallet, page, stand, restart);
      assert(await clickUntilIdle(wallet, page, action), action);
    }
    previous = action;
  }
  throw new Error('The target browser journey exceeded 75 controls without completing the payout.');
}
