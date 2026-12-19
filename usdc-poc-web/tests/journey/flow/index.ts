import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import { Transaction } from 'ethers';
import type { Page } from 'playwright';
import { confirmInMetaMask } from '../../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { deserializeTaggedJson, safeStringify } from '../../../../core/protocol/serialization';
import { nextResponse, reconnect, signButton, timeout } from '../../metamask-browser';
import type { Wallet } from '../../metamask-browser';
import { observeRpc, rawWire, reached } from '../../rpc-observer';
import type { R2CStatus, Targets } from '../../../src/journey/terms';
import { reloadCertifiedPosition, verifySepoliaBacking } from './backing';
import { readDisplayedOffer, verifyReviewedFeeCaps } from './fee-regression';
import { recoverClosedDeposit, verifyRecoveryReopens } from './recovery';
import { waitSourceReceipt } from './source-receipt';
import { readHost, type ReactAudit, type Stand } from './recovery/status';
import type { startJourneyStand } from '../stand';

type InitialStand = Pick<Awaited<ReturnType<typeof startJourneyStand>>, 'changeTargetBacking'>;
type JourneyStand = Stand & (InitialStand | { approved: { digest: string; payout: bigint } });
type Observer = ReturnType<typeof observeRpc>;

export { readHost };

export async function switchWallet(
  wallet: Wallet,
  page: Page,
  stand: Pick<Stand, 'chainId' | 'targetChainId'>,
  role: 'source' | 'target',
) {
  const target = role === 'source' ? stand.chainId : stand.targetChainId;
  const chain = () =>
    page.evaluate(async () => {
      if (
        !('ethereum' in window) ||
        !window.ethereum ||
        typeof window.ethereum !== 'object' ||
        !('request' in window.ethereum) ||
        typeof window.ethereum.request !== 'function'
      )
        throw Error('MetaMask unavailable');
      return Number(await window.ethereum.request({ method: 'eth_chainId' }));
    });
  if ((await chain()) === target) return;
  await signButton(page, `Use ${role} network`).click({ timeout });
  await confirmInMetaMask(wallet, expect.poll(chain, { timeout }).toBe(target));
}

export async function clickUntilIdle(wallet: Wallet, page: Page, label: string, expectedHold?: RegExp) {
  const control = signButton(page, label);
  if (!(await control.isVisible())) return false;
  await control.click({ timeout });
  const waiting = page.getByText('Waiting for the Runtime or MetaMask.', { exact: true });
  await confirmInMetaMask(wallet, waiting.waitFor({ state: 'hidden', timeout }));
  const errors = await page.getByRole('alert').allTextContents();
  if (expectedHold) assert.match(errors.join(' | '), expectedHold, label);
  else assert.deepEqual(errors, [], label);
  return true;
}

export async function fundR2C(wallet: Wallet, page: Page, stand: Stand, ingress: Observer) {
  const before = stand.commitHeights().at(-1) ?? 0;
  const publication = stand.upstream.pause(call => rawWire(call) !== undefined);
  const prepared = nextResponse(page, 'r2c/transaction', 'any');
  await signButton(page, 'Fund source collateral').click({ timeout });
  const response = await prepared;
  const pending = await response.json();
  assert.equal(response.status(), 200, JSON.stringify(pending));
  assert.equal(pending.status, 'awaitingTransaction');
  const call = await confirmInMetaMask(wallet, reached(publication.seen, 'committed R2C reaching upstream'));
  const raw = rawWire(call);
  assert(raw && ingress.rawTransactions.at(-1) === raw);
  const tx = Transaction.from(raw);
  assert(tx.hash);
  assert.equal(tx.data, pending.transaction.data);
  assert.equal(tx.from?.toLowerCase(), stand.wallet.address.toLowerCase());
  assert.equal(tx.to?.toLowerCase(), stand.depositoryAddress.toLowerCase());
  assert.equal(tx.nonce, Number(pending.transaction.nonce));
  assert.equal(tx.chainId, BigInt(stand.chainId));
  assert.equal(await stand.provider.getTransaction(tx.hash), null);
  const after = stand.commitHeights().at(-1);
  assert(after && after > before);
  publication.resume(true);
  await expect(page.getByTestId('r2c-hash')).toHaveText(tx.hash, { timeout });
  const receipt = await stand.provider.waitForTransaction(tx.hash, 1, timeout);
  assert(receipt?.status === 1);
  console.log(
    'R2C_PUBLISHED',
    JSON.stringify({
      runId: stand.runId,
      hash: tx.hash,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      gasPriceWei: receipt.gasPrice.toString(),
      attemptId: pending.attemptId,
      observedWalHeight: after,
    }),
  );
  return { receipt, raw, before, after };
}

export async function nextAction(page: Page, previous: string) {
  const action = page.getByTestId('journey-action');
  const outcome = await page.waitForFunction(
    ({ previous }) => {
      if (document.querySelector('[data-testid="next-step"]')) return 'done';
      const alert = document.querySelector<HTMLElement>('[role="alert"]');
      if (alert?.innerText) return 'error';
      const label = document.querySelector<HTMLButtonElement>('[data-testid="journey-action"]:enabled')?.innerText;
      const signing = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        button =>
          /^Sign (J-prefix|J-event|Entity frame|Account frame|Account dispute|Entity profile)$/.test(
            button.innerText,
          ) && !button.disabled,
      );
      if (signing && signing.innerText !== previous) return signing.innerText;
      return label && label !== previous ? label : null;
    },
    { previous },
    { timeout },
  );
  const value = (await outcome.jsonValue()) as string;
  if (value === 'error')
    throw new Error(
      await page
        .getByRole('alert')
        .allTextContents()
        .then(messages => messages.join(' | ')),
    );
  if (
    value !== 'done' &&
    !/^Sign (J-prefix|J-event|Entity frame|Account frame|Account dispute|Entity profile)$/.test(value)
  ) {
    await expect(action).toHaveText(value);
  }
  return value;
}

export async function driveJourney(wallet: Wallet, page: Page, stand: JourneyStand, ingress: Observer, extension: string) {
  let action = '';
  let r2c: Awaited<ReturnType<typeof fundR2C>> | undefined;
  let reviewedOffer: Awaited<ReturnType<typeof readDisplayedOffer>> | undefined;
  let depositHash: string | undefined;
  let position: R2CStatus | undefined;
  let testedBacking = false;
  let testedFeeRise = false;
  let reopenedAfterCertification = false;
  const recoveryAudits: ReactAudit[] = [];
  for (let count = 0; count < 100; count++) {
    action = await nextAction(page, action).catch(async error => {
      throw new Error(`Waiting after ${action}\n${await page.locator('main').innerText()}`, { cause: error });
    });
    if (action === 'done') {
      assert(r2c && position && ingress.rawTransactions.length === 3);
      return { ...r2c, position, page, recoveryAudits };
    }
    const stack = /\btarget\b/.test(action) ? 'target' : 'source';
    await switchWallet(wallet, page, stand, stack);
    console.log('JOURNEY_ACTION', JSON.stringify({ runId: stand.runId, action }));
    if (action === 'Sign R2C command' && !reopenedAfterCertification) {
      assert(depositHash);
      const resumed = await verifyRecoveryReopens({ wallet, page, stand, ingress, extension, depositHash });
      page = resumed.page;
      recoveryAudits.push(...resumed.audits);
      reopenedAfterCertification = true;
    }
    if (action === 'Review run terms') {
      const { accounts } = await readHost<Targets>(wallet, stand, 'journey/targets', {});
      assert.equal(accounts.source.status, 'ready');
      assert.equal(accounts.target.status, 'ready');
      console.log('JOURNEY_ACCOUNTS_READY', JSON.stringify({ runId: stand.runId, accounts }));
      if ('approved' in stand) {
        // Reloading the certified position clears React's copy of the offer.
        // Re-read the same live grant without requesting another signature.
        assert(testedBacking && ingress.rawTransactions.length === 3);
        const offered = nextResponse(page, 'journey/terms');
        assert(await clickUntilIdle(wallet, page, action));
        const active = deserializeTaggedJson(await (await offered).text()) as { digest: string; status: string };
        assert.equal(active.status, 'authorized');
        assert.equal(active.digest, stand.approved.digest);
        continue;
      }
      if (!testedFeeRise) {
        const offered = nextResponse(page, 'journey/terms');
        assert(await clickUntilIdle(wallet, page, action));
        reviewedOffer = await readDisplayedOffer(await offered);
        continue;
      }
    }
    if (action === 'Authorize this run') {
      assert(!('approved' in stand), 'Lost the approved run before settlement');
      const terms = page.getByTestId('journey-terms');
      for (const label of [
        'Source amount',
        'Target recipient',
        'Hub fee',
        'Source gas limit',
        'Expires',
        'Expected payout',
        'Minimum payout',
      ]) {
        await expect(terms.getByText(label, { exact: true })).toBeVisible({ timeout });
      }
      assert.equal(ingress.rawTransactions.length, testedBacking ? 3 : 0);
      console.log(
        'JOURNEY_REVIEWED_TERMS',
        JSON.stringify({
          runId: stand.runId,
          terms: await terms.innerText(),
          expiresAt: await terms.locator('time').getAttribute('datetime'),
        }),
      );
      if (!testedFeeRise) {
        assert(reviewedOffer);
        await verifyReviewedFeeCaps(wallet, page, stand, ingress, reviewedOffer);
        testedFeeRise = true;
        continue;
      }
    }
    if (action === 'Fund source collateral') {
      r2c = await fundR2C(wallet, page, stand, ingress);
    } else {
      if (action === 'Prepare Cross-J intent') {
        const targets = await readHost<Targets>(wallet, stand, 'journey/targets', {});
        const source = { entityId: stand.entityId, counterpartyId: targets.source.hubEntityId };
        position = await readHost<R2CStatus>(wallet, stand, 'r2c/status', {
          ...source,
        });
        assert(r2c && position.status === 'certified' && position.collateral === 1_000_000n);
        assert.equal(position.receipt?.hash, r2c.receipt.hash);
        console.log('R2C_CERTIFIED', safeStringify({ runId: stand.runId, position }));
        if (!testedBacking) {
          if (stand.sepoliaLimits) {
            const payout = 'approved' in stand ? stand.approved.payout : reviewedOffer?.terms.expectedPayout;
            assert(payout);
            await verifySepoliaBacking(
              wallet,
              page,
              stand,
              source,
              position,
              ingress,
              payout,
            );
            // This reload can return directly to the same unsubmitted intent.
            action = '';
          } else {
            assert('changeTargetBacking' in stand);
            await verifyBackingHold(wallet, page, stand, action, source, position, ingress);
          }
          testedBacking = true;
          await reconnect(wallet, page);
          continue;
        }
      }
      if (await clickUntilIdle(wallet, page, action)) {
        if (action === 'Deposit 1 USDC') {
          const deposit = await waitSourceReceipt(page, stand, action, () => page.close());
          assert(deposit);
          depositHash = deposit.hash;
          const resumed = await recoverClosedDeposit(wallet, stand, deposit);
          page = resumed.page;
          recoveryAudits.push(resumed.audit);
        } else await waitSourceReceipt(page, stand, action);
      }
    }
  }
  throw new Error('The browser journey exceeded 100 controls without reaching Hub cover.');
}

async function verifyBackingHold(
  wallet: Wallet,
  page: Page,
  stand: Stand & InitialStand,
  action: string,
  source: { entityId: string; counterpartyId: string },
  position: R2CStatus,
  ingress: Observer,
) {
  const before = ingress.rawTransactions.length;
  assert.equal(await stand.changeTargetBacking(-4_500_000n), 500_000n);
  try {
    assert(await clickUntilIdle(wallet, page, action, /USDC_EXECUTION_TARGET_BACKING_INSUFFICIENT/));
    const r2cHash = await reloadCertifiedPosition(wallet, page, stand, source, position);
    assert.equal(ingress.rawTransactions.length, before);
    console.log(
      'CROSS_J_BACKING_HOLD',
      JSON.stringify({
        runId: stand.runId,
        r2cHash,
        targetBacking: '500000',
        newWires: 0,
        reloaded: true,
      }),
    );
  } finally {
    assert.equal(await stand.changeTargetBacking(4_500_000n), 5_000_000n);
  }
}
