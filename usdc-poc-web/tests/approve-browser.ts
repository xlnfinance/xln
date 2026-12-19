import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepareMetaMask } from '../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { driveApprovalCuts, gatewayFor } from './approval-cuts';
import { startApprovalStand } from './deposit-stand';
import { driveE2R } from './e2r-browser';
import { observeRpc } from './rpc-observer';

const extension = process.argv[2];
assert(extension, 'Usage: bun approve-browser.ts <pinned MetaMask extension directory> [compiled app directory]');
const staticDir = resolve(process.argv[3] ?? join(import.meta.dir, '../dist'));
const profile = await mkdtemp(join(tmpdir(), 'xln-approval-browser-'));
let stand: Awaited<ReturnType<typeof startApprovalStand>> | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
let upstream: ReturnType<typeof observeRpc> | undefined;
let ingress: ReturnType<typeof observeRpc> | undefined;
try {
  stand = await startApprovalStand(staticDir, rpc => (upstream = observeRpc(rpc)));
  assert(upstream);
  ingress = observeRpc(gatewayFor(stand));
  wallet = await prepareMetaMask(extension, profile, stand.wallet.phrase);
  const { page, audits, approvalRaw } = await driveApprovalCuts(stand, wallet, ingress, upstream);
  console.log(
    'HOSTED_BINDING',
    JSON.stringify({
      runId: stand.runId,
      runtimeId: stand.config.runtimeId,
      payer: stand.wallet.address,
      entityId: stand.entityId,
      chainId: stand.chainId,
      tokenAddress: stand.tokenAddress,
      depository: stand.depositoryAddress,
    }),
  );
  const cdp = await page.context().newCDPSession(page);
  const browser = (await cdp.send('Browser.getVersion')).product;
  await cdp.detach();
  try {
    await driveE2R(wallet, page, stand, ingress, upstream, approvalRaw);
  } catch (error) {
    console.error('BROWSER_FAILURE', JSON.stringify({ audits, body: await page.locator('main').innerText() }));
    throw error;
  }
  const unexpected = audits.flatMap(audit => audit.unexpected);
  const walletWarnings = audits.flatMap(audit => audit.walletWarnings);
  assert.deepEqual(unexpected, []);
  console.log(
    'BROWSER_CONSOLE',
    JSON.stringify({
      browser,
      wallet: wallet.version,
      unexpected: unexpected.length,
      walletWarnings: walletWarnings.length,
      walletWarningKinds: [...new Set(walletWarnings)],
      requests: audits.map(audit => audit.statuses),
    }),
  );
} finally {
  ingress?.close();
  await wallet?.context.close();
  await stand?.close();
  await rm(profile, { recursive: true, force: true });
}
