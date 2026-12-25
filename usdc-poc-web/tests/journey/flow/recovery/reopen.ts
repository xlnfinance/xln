import { strict as assert } from 'node:assert';
import { TypedDataEncoder } from 'ethers';
import type { Page, Request, Response } from 'playwright';
import { buildCollectiveEntityProposalTx } from '../../../../../core/entity/auth/authorization';
import { hashEntityCommandTxs } from '../../../../../core/entity/command/command-codec';
import { getCertifiedBoardStackKey } from '../../../../../core/jurisdiction/machine/board-registry';
import { deserializeTaggedJson } from '../../../../../core/protocol/serialization';
import type { SigningRequest } from '../../../../src/hosted';
import { isEndpoint, openReact, timeout, type Wallet } from '../../../metamask-browser';
import { expectedJourneyProbeFailure } from './status';
import type { Stand, Status } from './status';

type ReopenStand = Pick<Stand,"runId"|"wallet"|"chainId"|"origin"|"rpc"|"entityId"|"evidence">;
type VisibleStatus = { at: number; heights: number[] };
type Timings = {
  status: VisibleStatus | null;
  eligible: { at: number; digest: string } | null;
};
declare global {
  interface Window {
    xlnRecoveryTiming: Timings;
  }
}
type WarmScope = { runId: string; savedStep: string; minimumHeights: number[] };
const statusPath = 'journey/status';
const preparePath = 'r2c/prepare';
const measuredEndpoints = [
  'session', 'login', 'j-anchor/prepare', 'j-prefix/prepare', statusPath, 'journey/terms', preparePath,
];

type HostedTiming = { endpoint: string; startedAt: number; headersAt?: number; endedAt?: number; status?: number };

function observeHostedRequests(page: Page, timings: Map<Request, HostedTiming>, start: number) {
  const now = () => performance.now() - start;
  page.on('request', request => {
    const endpoint = measuredEndpoints.find(path => isEndpoint(request.url(), path));
    if (endpoint) timings.set(request, { endpoint, startedAt: now() });
  });
  page.on('response', response => {
    const trace = timings.get(response.request());
    if (!trace) return;
    trace.headersAt = now();
    trace.status = response.status();
  });
  const finish = (request: Request) => {
    const trace = timings.get(request);
    if (trace) trace.endedAt = now();
  };
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
}

function recordTimings({ runId, savedStep, minimumHeights }: WarmScope) {
  const marks: Timings = { status: null, eligible: null };
  window.xlnRecoveryTiming = marks;
  const find = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
  const observe = () => {
    if (find('run-id')?.textContent !== runId || find('saved-step')?.textContent !== savedStep) return;
    const values = [
      'source-scan-height',
      'source-certified-height',
      'target-scan-height',
      'target-certified-height',
    ].map(id => Number.parseInt(find(id)?.textContent ?? '', 10));
    if (!marks.status && values.every((height, index) => height >= minimumHeights[index]!))
      marks.status = { at: performance.now(), heights: values };
    const action = find('journey-action') as HTMLButtonElement | null;
    const digest = action?.dataset['requestDigest'];
    if (!marks.eligible && action?.textContent === 'Sign R2C command' && !action.disabled && digest)
      marks.eligible = { at: performance.now(), digest };
  };
  new MutationObserver(observe).observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  observe();
}

export async function openTimedReopen(
  wallet: Wallet, stand: ReopenStand, paused: Status, { fresh = false, continuesJourney = false, trace = false } = {},
) {
  const responses: Response[] = [];
  const jCatchup: string[] = [];
  const httpTimings = new Map<Request, HostedTiming>();
  const minimumHeights = paused.prefixes.flatMap(view => [view.scannedThroughHeight, view.certifiedThroughHeight]);
  const opened = await openReact(wallet, stand, continuesJourney ? expectedJourneyProbeFailure : undefined, async page => {
    if (trace) observeHostedRequests(page, httpTimings, performance.now());
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/j[-/]catch-?up|\/j-history\b/i.test(path)) jCatchup.push(path);
    });
    page.on('response', response => {
      if ([statusPath, preparePath, 'session', 'login'].some(path => isEndpoint(response.url(), path)))
        responses.push(response);
    });
    await page.addInitScript(recordTimings, { runId: stand.runId, savedStep: paused.savedStep, minimumHeights });
  });
  return { ...opened, responses, jCatchup, fresh, trace, httpTimings };
}

async function assertWalletContext(page: Page, stand: ReopenStand) {
  const wallet = await page.evaluate(async () => {
    const { ethereum } = window as Window & { ethereum?: { request(input: object): Promise<unknown> } };
    if (!ethereum) throw new Error('MetaMask provider was not injected');
    return {
      accounts: await ethereum.request({ method: 'eth_accounts' }),
      chain: await ethereum.request({ method: 'eth_chainId' }),
    };
  });
  assert(Array.isArray(wallet.accounts));
  assert.equal(wallet.accounts[0]?.toLowerCase(), stand.wallet.address.toLowerCase());
  assert.equal(Number(wallet.chain), stand.chainId);
}

async function assertPreparedCommand(response: Response, paused: Status, stand: ReopenStand, digest: string) {
  const { source } = paused.targets;
  assert.deepEqual(response.request().postDataJSON(), {
    entityId: source.entityId,
    tokenId: source.tokenId,
    amount: '1000000',
    counterpartyId: source.hubEntityId,
  });
  const request = deserializeTaggedJson(await response.text()) as SigningRequest;
  const {
    domain,
    message,
    primaryType,
    types: { EIP712Domain: _domain, ...types },
  } = request.typedData;
  const signer = stand.wallet.address.toLowerCase();
  assert.equal(request.digest, digest);
  assert.equal(TypedDataEncoder.hash(domain, types, message), digest);
  assert.equal(TypedDataEncoder.from(types).primaryType, primaryType);
  assert.equal(primaryType, 'EntityCommand');
  assert.equal(domain.name, 'XLN');
  assert.equal(domain.version, '1');
  assert.equal(message.entityId, source.entityId);
  assert.equal(message.authorSignerId, signer);
  assert.equal(message.authorSigner?.toLowerCase(), signer);
  assert.equal(message.stackKey, getCertifiedBoardStackKey(source));
  assert.equal(
    message.txsHash,
    hashEntityCommandTxs([
      buildCollectiveEntityProposalTx(signer, [
        { type: 'r2c', data: { counterpartyId: source.hubEntityId, tokenId: source.tokenId, amount: 1_000_000n } },
        { type: 'j_broadcast', data: {} },
      ]),
    ]),
  );
}

async function checkResponses(responses: Response[], fresh: boolean, paused: Status, stand: ReopenStand, digest: string) {
  const matching = (path: string) => responses.filter(response => isEndpoint(response.url(), path));
  const sessions = matching('session');
  assert(sessions.some(response => response.status() === (fresh ? 401 : 200)));
  assert.equal(matching('login').length, fresh ? 1 : 0);
  const status = matching(statusPath).find(response => response.ok());
  assert(status, 'Committed journey status was not read from the hosted Runtime');
  const view = deserializeTaggedJson(await status.text()) as Status;
  assert.equal(view.runId, paused.runId);
  assert.equal(view.runtimeId, paused.runtimeId);
  assert.equal(view.savedStep, paused.savedStep);
  assert.equal(view.r2c.deposit?.hash, paused.r2c.deposit?.hash);
  const prepare = matching(preparePath).find(response => response.ok());
  assert(prepare, 'R2C signing control had no successful hosted prepare response');
  await assertPreparedCommand(prepare, paused, stand, digest);
}

export async function measureReopen(reopen: Awaited<ReturnType<typeof openTimedReopen>>, paused: Status, stand: ReopenStand) {
  const { page, audit, responses, jCatchup, fresh, trace, httpTimings } = reopen;
  await page.waitForFunction(
    isFresh => {
      const timing = window.xlnRecoveryTiming;
      return timing.eligible !== null || (!isFresh && performance.now() >= 5000);
    },
    fresh,
    { timeout },
  );
  const { timing, origin } = await page.evaluate(isFresh => {
    const login = performance
      .getEntriesByName(new URL('/api/hosted-wallet/login', location.href).href, 'resource')
      .at(-1);
    return {
      timing: window.xlnRecoveryTiming,
      origin: isFresh && login instanceof PerformanceResourceTiming ? login.responseEnd : 0,
    };
  }, fresh);
  assert(!fresh || origin > 0, 'Fresh profile did not complete SIWE');
  const statusMs = timing.status && timing.status.at - origin;
  const eligibleMs = timing.eligible && timing.eligible.at - origin;
  if (trace) console.log('JOURNEY_RECOVERY_HTTP_TIMINGS', JSON.stringify({
    runId: paused.runId, fresh, statusMs, eligibleMs, endpoints: [...httpTimings.values()],
  }));
  assert(
    timing.status && statusMs !== null && statusMs >= 0 && (fresh || statusMs <= 2000),
    `Committed status took ${statusMs} ms`,
  );
  assert(
    timing.eligible && eligibleMs !== null && eligibleMs >= statusMs && (fresh || eligibleMs <= 5000),
    `Validated R2C request took ${eligibleMs} ms; browser status was committed in ${statusMs} ms`,
  );
  await checkResponses(responses, fresh, paused, stand, timing.eligible.digest);
  await assertWalletContext(page, stand);
  assert.deepEqual(audit.unexpected, []);
  assert.deepEqual(jCatchup, []);
  return {
    statusMs,
    eligibleMs,
    heights: timing.status.heights,
    digest: timing.eligible.digest,
    jCatchupRequests: jCatchup.length,
  };
}
