import { openAccount } from './open-account';
import { expect, flowStep, test } from './test';
import { ZeroHash, keccak256 } from 'ethers';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { computeAccountKey } from '../../core/jurisdiction/adapter/events/contract-codec';
import { safeStringify } from '../../core/protocol/serialization';
import { privateChain, chainMoney } from './dispute-chain';
import { AMOUNT, WAIT, fundCollateral, readState } from './dispute-wallet';
import { signedDisputePage, startStaleDispute } from './dispute-stale';
import { enterStack, fundFromHub, reopenStack } from './stack';

const missingDisputeRpc = !process.env['XLN_UI_DISPUTE_PRIVATE_RPC'];
const isCi = Boolean(process.env['CI']) && process.env['CI'] !== '0' && process.env['CI'] !== 'false';
test.beforeAll(() => {
  if (isCi && missingDisputeRpc) {
    throw new Error('CI_STRICT_STAND_ENV_REQUIRED: XLN_UI_DISPUTE_PRIVATE_RPC');
  }
});
test.skip(!isCi && missingDisputeRpc, 'requires the private dispute stand');

test(
  'P6 appointed tower counters a stale signed state while the React wallet is offline and finalizes its full collateral',
  { tag: '@resilience' },
  async ({ page, context, baseURL }, testInfo) => {
    test.setTimeout(90_000);
    const provider = privateChain(baseURL);
    try {
      const wallet = await enterStack(page);
      await openAccount(page.getByTestId('account-row').first());
      const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
      if (!hubId) throw new Error('P6_HUB_ACCOUNT_MISSING');
      await fundCollateral(page, hubId);
      await flowStep('Pay 25 USDC to hub H1.');
      await page.getByTestId('home-pay').click();
      await page.getByTestId('pay-to').fill('H1');
      await page.getByTestId('pay-amount').fill('25');
      await expect(page.getByTestId('pay-submit')).toBeEnabled(WAIT);
      await page.getByTestId('pay-submit').click();
      await page.getByTestId('receipt-open').click();
      await expect(page.getByTestId('receipt-kicker')).toHaveText('Paid', WAIT);
      await page.getByTestId('receipt-done').click();
      await expect.poll(async () => (await readState(page, hubId)).ownValue, WAIT).toBe('75000000');
      const stale = await signedDisputePage(page, hubId);
      const tower = process.env['UI_E2E_TOWER_URL'];
      if (!tower) throw new Error('P6_TOWER_URL_MISSING');
      const healthResponse = await fetch(`${tower}/api/tower/healthz`);
      expect(healthResponse.ok).toBe(true);
      const health = (await healthResponse.json()) as { signerAddress: string; sweep: { enabled: boolean } };
      expect(health.sweep.enabled).toBe(true);
      await flowStep('Give the backup to the tower.');
      await page.getByTestId('home-sovereignty').click();
      await page.getByTestId('watchtower-url').fill(tower);
      await page.getByTestId('watchtower-add').click();
      await expect(page.getByTestId('sovereignty-watchtower')).toHaveAttribute('data-covered', 'yes', WAIT);
      const scope = page.getByTestId('protection-scope');
      await scope.locator('summary').click();
      await expect(scope).toContainText(hubId.toLowerCase());
      await expect(page.getByTestId('protection-state')).toContainText('No tower protects an account yet');
      await flowStep('Appoint the tower to answer disputes.');
      await page.getByTestId('protection-appoint').click();
      await expect(page.getByTestId('protection-state')).toContainText('Accounts that a tower protects: 2', WAIT);
      // The two Accounts are with hubs on two networks. A closed row already says which one it is.
      const networks = page.getByTestId('protection-receipt').locator('summary b + .note');
      await expect(networks).toHaveCount(2);
      expect(new Set(await networks.allTextContents()).size).toBe(2);
      await expect(networks.filter({ hasText: new URL(tower).host })).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      const accepted = page.getByTestId('watchtower-coverage-lastresort').locator('details');
      await expect(accepted.filter({ hasText: stale.hash })).toHaveCount(1, WAIT);

      // Leave the appointment screen and reload. The newer proof must reach the tower without a second click.
      await page.getByRole('link', { name: 'Home' }).first().click();
      await flowStep('Reload the wallet page.');
      await page.reload();
      await reopenStack(page, wallet);
      await fundFromHub(page, '25');
      await expect
        .poll(async () => {
          const s = await readState(page, hubId);
          return [s.ownValue, s.pending, s.mempool];
        }, WAIT)
        .toEqual([AMOUNT.toString(), false, 0]);
      const latest = await signedDisputePage(page, hubId);
      expect(latest.peerNonce).toBeGreaterThan(stale.nonce);
      expect(latest.hash).not.toBe(stale.hash);
      const before = await readState(page, hubId);
      const contract = Depository__factory.connect(before.depository, provider);
      await flowStep('Check that the tower has the newer proof.');
      await page.getByTestId('home-sovereignty').click();
      await expect(accepted.filter({ hasText: latest.hash })).toHaveCount(1, WAIT);
      await expect(accepted.filter({ hasText: stale.hash })).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByTestId('protection-notice')).toHaveCount(0);
      const ownerNonce = await provider.getTransactionCount(before.signerId);
      await flowStep('Close the wallet and go offline.');
      await page.close();

      await flowStep('The hub starts a dispute with an old state.');
      const start = await startStaleDispute(provider, before.depository, hubId, stale);
      const key = computeAccountKey(wallet.entityId, hubId);
      const started = await contract._accounts(key);
      expect(started.disputeHash).not.toBe(ZeroHash);
      expect(started.disputeCounterNonce).toBe(0n);
      const window = Number(stale.body.leftResponseSeconds) + Number(stale.body.rightResponseSeconds);
      const timeout = Number(started.disputeTimeout);
      const registrationOpens = timeout - Math.floor(window / 2);
      await provider.send('evm_setNextBlockTimestamp', [registrationOpens]);
      await provider.send('evm_mine', []);
      await flowStep('The tower answers with the newer state.');
      await expect
        .poll(async () => (await contract._accounts(key)).disputeCounterNonce, WAIT)
        .toBe(BigInt(latest.peerNonce));
      const counters = await contract.queryFilter(
        contract.filters.CounterDisputeRegistered(wallet.entityId, hubId),
        start.blockNumber,
      );
      expect(counters).toHaveLength(1);
      const counter = counters[0]!;
      expect(counter.args.nonce).toBe(BigInt(latest.peerNonce));
      expect(counter.args.proofbodyHash).toBe(latest.hash);
      expect(keccak256(counter.args.proofbody)).toBe(counter.args.proofbodyHash);
      const counterReceipt = await provider.getTransactionReceipt(counter.transactionHash);
      expect(counterReceipt?.from.toLowerCase()).toBe(health.signerAddress.toLowerCase());
      expect(counterReceipt?.gasUsed).toBeLessThanOrEqual(5_000_000n);
      const registered = await provider.getBlock(counter.blockNumber);
      if (!registered) throw new Error('P6_REGISTRATION_BLOCK_MISSING');
      expect(registered.timestamp).toBeGreaterThanOrEqual(registrationOpens);
      expect(registered.timestamp).toBeLessThan(timeout);

      await flowStep('Wait for the end of the dispute.');
      // This transfer is settled. No pending reveal extends the execution clock.
      const ownerSeconds = Number(started.disputeStartedByLeft ? started.rightResponseSeconds : started.leftResponseSeconds);
      const executionOpens = timeout + Math.ceil(ownerSeconds / 2);
      await provider.send('evm_setNextBlockTimestamp', [executionOpens]);
      await provider.send('evm_mine', []);
      await expect
        .poll(async () => (await chainMoney(contract, wallet.entityId, hubId)).reserve, WAIT)
        .toBe(AMOUNT.toString());
      const final = await chainMoney(contract, wallet.entityId, hubId);
      expect([final.disputeHash, final.collateral]).toEqual([ZeroHash, '0']);
      expect(await provider.getTransactionCount(before.signerId)).toBe(ownerNonce);
      const finalizations = await contract.queryFilter(
        contract.filters.DisputeFinalized(wallet.entityId, hubId),
        start.blockNumber,
      );
      expect(finalizations).toHaveLength(1);
      expect(finalizations[0]!.args.proofbody).toBe('0x');
      expect(finalizations[0]!.args.finalProofbodyHash).toBe(counter.args.proofbodyHash);
      expect(finalizations[0]!.args.finalization.sig).toBe('0x');
      const finalReceipt = await provider.getTransactionReceipt(finalizations[0]!.transactionHash);
      const executed = await provider.getBlock(finalizations[0]!.blockNumber);
      if (!executed) throw new Error('P6_EXECUTION_BLOCK_MISSING');
      expect(executed.timestamp).toBeGreaterThanOrEqual(executionOpens);
      expect(finalReceipt?.from.toLowerCase()).toBe(health.signerAddress.toLowerCase());
      expect(finalReceipt?.gasUsed).toBeLessThanOrEqual(5_000_000n);

      await flowStep('Come back online.');
      const returned = await context.newPage();
      await returned.goto('/');
      await reopenStack(returned, wallet);
      await flowStep('See the full money in the wallet.');
      await expect
        .poll(async () => {
          const s = await readState(returned, hubId);
          return [s.status, s.reserve, s.dispute];
        }, WAIT)
        .toEqual(['disputed', AMOUNT.toString(), null]);
      await returned.getByTestId('mode-pro').click();
      await expect(returned.getByTestId('holdings-reserve').getByRole('heading').locator('.num')).toHaveText('$100.00');
      await expect(returned.getByTestId('home-risk').locator('strong')).toHaveText('$0.00');
      await testInfo.attach('p6-offline-defence', {
        body: safeStringify({
          oldNonce: stale.nonce,
          newNonce: latest.peerNonce,
          ownerNonce,
          tower: health.signerAddress,
          start: { hash: start.hash, gas: start.gasUsed },
          counter: { hash: counterReceipt?.hash, gas: counterReceipt?.gasUsed },
          finalize: { hash: finalReceipt?.hash, gas: finalReceipt?.gasUsed },
          final,
        }),
        contentType: 'application/json',
      });
    } finally {
      provider.destroy();
    }
  },
);
