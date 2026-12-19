import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { prepareMetaMask } from '../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { safeStringify } from '../../../core/protocol/serialization';
import { evidenceFromWires, inspectWires } from '../approval-wal';
import { isEndpoint, openReact, selectAnvil, signIn, timeout, type Wallet } from '../metamask-browser';
import type { Request, Response } from 'playwright';
import { observeRpc } from '../rpc-observer';
import { driveInitialAnchors } from './anchors';
import { driveJourney, readHost } from './flow';
import { expectedJourneyProbeFailure } from './flow/recovery/status';
import { selectSepoliaRpc } from './metamask-network';
import { drivePayout } from './payout';
import { inspectPayoutWal } from './payout-wal';
import { startJourneyStand } from './stand';
import type { Close } from '../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { inspectCoverWal } from './publication/cover-wal';

const commitPair = 'cross-j/accounts/commit';

// Delay only actual Anvil reads while the signed route is being opened.
// The extension, Hosted checks, Account delivery and both commits stay live.
function observeOpening(wallet: Wallet, stand: Awaited<ReturnType<typeof startJourneyStand>>) {
  const configured = process.env['XLN_JOURNEY_OPENING_RPC_DELAY_MS'];
  const ms = configured === undefined ? 0 : Number(configured);
  assert(configured === undefined || (Number.isSafeInteger(ms) && ms > 0), 'Invalid opening delay');
  let release: (() => number[]) | undefined;
  let preparedAt = 0;
  let submittedAt = 0;
  let statusReads = 0;
  const request = (r: Request) => {
    if (ms && !release && isEndpoint(r.url(), 'cross-j/prepare')) {
      const resume = [stand.upstream.delayReads(ms), stand.targetUpstream.delayReads(ms)];
      release = () => resume.map(stop => stop().length);
    }
    if (!preparedAt || submittedAt) return;
    if (isEndpoint(r.url(), 'journey/status')) statusReads++;
    if (isEndpoint(r.url(), commitPair)) submittedAt = Date.now();
  };
  wallet.context.on('request', request);
  return (response: Response) => {
    if (isEndpoint(response.url(), 'cross-j/accounts/prepare')) preparedAt = Date.now();
    if (!isEndpoint(response.url(), commitPair)) return;
    wallet.context.off('request', request);
    const batches = release?.();
    const signingMs = submittedAt - preparedAt;
    return { preparedAt, submittedAt, statusReads, batches, ms, signingMs };
  };
}

function observePairs(wallet: Wallet, stand: Awaited<ReturnType<typeof startJourneyStand>>) {
  const observe = observeOpening(wallet, stand);
  let timing: ReturnType<typeof observe>;
  const commits: { response: Response; receivedAt: number }[] = [];
  const record = (response: Response) => {
    if (commits.length === 0 && response.status() === 200) timing = observe(response);
    if (response.status() === 200 && isEndpoint(response.url(), commitPair)) {
      commits.push({ response, receivedAt: Date.now() });
    }
  };
  wallet.context.on('response', record);
  return async (expiresAt: number) => {
    wallet.context.off('response', record);
    assert.equal(commits.length, 2);
    const [opening] = commits;
    assert(opening && opening.receivedAt < expiresAt);
    const original = await opening.response.json();
    assert.equal(original.frames.length, 2);
    const body = opening.response.request().postDataJSON();
    assert(timing && timing.preparedAt > 0 && timing.submittedAt > timing.preparedAt);
    console.log('OPENING_READS', safeStringify(timing));
    if (timing.ms) assert(timing.batches?.every(count => count > 0));
    const proofs = body.frames.flatMap((frame: { signatures: string[] }) => frame.signatures);
    assert(timing.statusReads < proofs.length, 'Opening must not reload the full journey for each signature');
    return { body, original, remainingMs: expiresAt - opening.receivedAt };
  };
}

const extension = process.argv[2];
assert(extension, 'Usage: bun run.ts <pinned MetaMask extension directory> [compiled app directory]');
const staticDir = resolve(process.argv[3] ?? join(import.meta.dir, '../../dist'));
const profile = await mkdtemp(join(tmpdir(), 'xln-cross-j-browser-'));
let stand: Awaited<ReturnType<typeof startJourneyStand>> | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
let ingress: ReturnType<typeof observeRpc> | undefined;
let targetIngress: ReturnType<typeof observeRpc> | undefined;
try {
  assert(process.argv.length <= 4 || (process.argv.length === 5 && process.argv[4] === '--sepolia-limits'));
  stand = await startJourneyStand(staticDir, process.argv[4] === '--sepolia-limits');
  ingress = observeRpc(stand.rpc);
  targetIngress = observeRpc(stand.targetGateway);
  wallet = await prepareMetaMask(extension, profile, stand.wallet.phrase);
  await stand.publication.watch(wallet);
  const jCatchupRequests: string[] = [];
  wallet.context.on('request', request => {
    const url = new URL(request.url());
    if (/j[-/]catch-?up|\/j-history\b/i.test(url.pathname)) jCatchupRequests.push(url.pathname);
  });
  const { page: initialPage, audit } = await openReact(wallet, stand, expectedJourneyProbeFailure);
  let page = initialPage;
  await selectAnvil(page, wallet, { rpc: targetIngress.rpc, chainId: stand.targetChainId });
  await selectSepoliaRpc(wallet, page, ingress.rpc);
  const session = await signIn(wallet, page, stand, true);
  assert.equal(session.entities.length, 2);
  console.log('JOURNEY_SIWE', safeStringify(session));
  const cdp = await page.context().newCDPSession(page);
  const browser = (await cdp.send('Browser.getVersion')).product;
  await cdp.detach();
  try {
    const anchors = await driveInitialAnchors(wallet, page, stand);
    assert.deepEqual(ingress.rawTransactions, []);
    assert.deepEqual(targetIngress.rawTransactions, []);
    const readPairs = observePairs(wallet, stand);
    const r2c = await driveJourney(wallet, page, stand, ingress, extension);
    page = r2c.page;
    await expect(page.getByTestId('run-id')).toHaveText(stand.runId, { timeout });
    await expect(page.getByTestId('next-step')).toHaveText('Next step: Hub cover', { timeout });
    const close = await readHost<Close>(wallet, stand, 'cross-j/evidence', { entityId: stand.entityId });
    assert(close.route && close.remaining && close.hubCommits);
    assert.equal(close.status, 'settled');
    assert.equal(close.runId, stand.runId);
    assert.equal(close.remaining.sourceRemaining, 0n);
    assert.equal(close.remaining.targetRemaining, 0n);
    assert.equal(close.sourceClose.stateHash, close.hubCommits.source.stateHash);
    assert.equal(close.targetClose.stateHash, close.hubCommits.target.stateHash);
    stand.publication.matchedCloses(close);
    console.log('CROSS_J_CLOSED', safeStringify(close));
    assert(close.route.expiresAt);
    const opening = await readPairs(close.route.expiresAt);
    const payout = await drivePayout(wallet, page, stand, targetIngress);
    // The restarted server must return the original pair from WAL, even
    // when it would now refuse a new opening with the same route deadline.
    const duplicate = await readHost(wallet, stand, commitPair, opening.body);
    assert.deepEqual(duplicate, opening.original);
    console.log(
      'OPENING_RECEIPT_REPLAY',
      safeStringify({
        runtimeHeight: opening.original.runtimeHeight,
        remainingMs: opening.remainingMs,
        expiredAtReplay: Date.now() >= close.route.expiresAt,
      }),
    );
    const audits = [audit, ...r2c.recoveryAudits, payout.audit];
    assert.deepEqual(
      audits.flatMap(entry => entry.unexpected),
      [],
    );
    assert.deepEqual(jCatchupRequests, []);
    console.log(
      'BROWSER_CONSOLE',
      safeStringify({
        browser,
        wallet: wallet.version,
        prompts: wallet.prompts,
        unexpected: audits.flatMap(entry => entry.unexpected),
        walletWarnings: audits.flatMap(entry => entry.walletWarnings),
        requests: audits.map(entry => entry.statuses),
        browserJCatchupRequests: jCatchupRequests.length,
      }),
    );
    const sent = await stand.publication.complete();
    await stand.stop();
    const wires = await inspectWires(stand.directory, stand.config, stand.evidence.baselineHeight);
    const records = evidenceFromWires(wires);
    for (const row of [...records.approvals, ...records.deposits]) {
      const observed = sent.find(item => item.hash === row.hash);
      assert(observed?.hostedHead && row.height <= observed.hostedHead, 'Hosted WAL did not precede publication');
    }
    assert.equal(sent[3]?.hash, payout.cover.hash);
    assert.deepEqual(
      wires.approvals.map(record => record.rawTransaction),
      [ingress.rawTransactions[0]],
    );
    assert.deepEqual(
      wires.deposits.map(record => record.rawTransaction),
      [...ingress.rawTransactions.slice(1), payout.wire.raw],
    );
    assert.equal(wires.deposits.length, 3);
    console.log('JOURNEY_BROWSER_WIRES', safeStringify(evidenceFromWires(wires)));
    const wire = wires.deposits.find(record => record.rawTransaction === r2c.raw);
    assert(wire && wire.height > r2c.before && wire.height <= r2c.after);
    console.log(
      'R2C_WAL_RECEIPT',
      safeStringify({
        runId: stand.runId,
        hash: r2c.receipt.hash,
        status: r2c.receipt.status,
        blockNumber: r2c.receipt.blockNumber,
        runtimeHeight: wire.height,
        attemptId: wire.attemptId,
        signedBytes: (wire.rawTransaction.length - 2) / 2,
        position: r2c.position,
      }),
    );
    const withdrawal = wires.deposits.find(record => record.rawTransaction === payout.wire.raw);
    assert(withdrawal && withdrawal.height > payout.wire.beforeCommit && withdrawal.height <= payout.wire.afterCommit);
    assert.equal(withdrawal.attemptId, payout.wire.attemptId);
    const proof = await inspectPayoutWal(stand.directory, {
      baseline: stand.evidence,
      anchors,
      signer: stand.wallet.address.toLowerCase(),
      orderId: close.route.orderId,
      cover: payout.cover.hash,
      withdrawal: payout.wire.hash,
    });
    console.log(
      'PAYOUT_WAL_RECEIPT',
      safeStringify({
        runId: stand.runId,
        directory: stand.directory,
        coverHash: payout.cover.hash,
        withdrawalHash: payout.wire.hash,
        withdrawalWireHeight: withdrawal.height,
        attemptId: withdrawal.attemptId,
        signedBytes: (withdrawal.rawTransaction.length - 2) / 2,
        proof,
      }),
    );
    await stand.close();
    const coverWal = await inspectCoverWal(join(stand.directory, '..', 'hub', 'runtime'), stand.hubRuntimeId, payout.cover.hash);
    console.log('HUB_COVER_WAL', safeStringify(coverWal));
  } catch (error) {
    console.error(
      'JOURNEY_BROWSER_FAILURE',
      safeStringify({
        audit: { ...audit, entries: audit.entries.slice(-40) },
        stand: stand.directory,
        body: page.isClosed() ? '<closed for hosted recovery>' : await page.locator('main').innerText(),
      }),
    );
    throw error;
  }
} finally {
  ingress?.close();
  targetIngress?.close();
  await wallet?.context.close();
  await stand?.close();
  await rm(profile, { recursive: true, force: true });
}
