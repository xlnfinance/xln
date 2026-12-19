import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import type { TransactionReceipt } from 'ethers';
import type { Page } from 'playwright';
import { prepareMetaMask } from '../../../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { openReact, reconnect, signButton, signIn, timeout, type Wallet } from '../../../metamask-browser';
import type { observeRpc } from '../../../rpc-observer';
import { selectSepoliaRpc } from '../../metamask-network';
import { measureReopen, openTimedReopen } from './reopen';
import { assertPausedDeposit, heights, readStatus, type ReactAudit, type Stand, type Status } from './status';

export async function recoverClosedDeposit(wallet: Wallet, stand: Stand, deposit: TransactionReceipt) {
  let observed: Status | undefined;
  await expect
    .poll(
      async () => {
        observed = await readStatus(wallet, stand);
        const [source] = observed.prefixes;
        return observed.r2c.deposit?.hash === deposit.hash && source.scannedThroughHeight > deposit.blockNumber;
      },
      { timeout },
    )
    .toBe(true);
  assert(observed);
  assert.equal(observed.runId, stand.runId);
  assert.equal(observed.runtimeId, stand.evidence.runtimeId);
  const [source] = observed.prefixes;
  assert(source.certifiedThroughHeight < deposit.blockNumber && !observed.r2c.depositCertified);
  assert(source.pending || source.pendingJEvent, 'The paused deposit must still require user certification');
  console.log(
    'JOURNEY_E2R_CLOSED_SCAN',
    JSON.stringify({
      runId: stand.runId,
      hash: deposit.hash,
      depositBlock: deposit.blockNumber,
      runtimeHeight: observed.runtimeHeight,
      heights: heights(observed),
    }),
  );

  const resumed = await openReact(wallet, stand);
  await expect(resumed.page.getByTestId('run-id')).toHaveText(stand.runId, { timeout });
  const signing = signButton(resumed.page, 'Sign J-prefix').or(signButton(resumed.page, 'Sign J-event')).first();
  await signing.waitFor({ timeout: 1500 }).catch(async error => {
    if (error.name !== 'TimeoutError') throw error;
    await reconnect(wallet, resumed.page);
  });
  return resumed;
}

type RecoveryInput = {
  wallet: Wallet;
  page: Page;
  stand: Stand;
  ingress: ReturnType<typeof observeRpc>;
  extension: string;
  depositHash: string;
};

async function measureFreshProfile(input: RecoveryInput, paused: Status) {
  const { stand, ingress, extension, depositHash } = input;
  const setupStarted = performance.now();
  const profile = await mkdtemp(join(tmpdir(), 'xln-cross-j-fresh-'));
  let wallet: Wallet | undefined;
  try {
    wallet = await prepareMetaMask(extension, profile, stand.wallet.phrase);
    const reopened = await openTimedReopen(wallet, stand, paused, { fresh: true });
    await selectSepoliaRpc(wallet, reopened.page, ingress.rpc);
    const setupMs = performance.now() - setupStarted;
    const loginStarted = performance.now();
    const session = await signIn(wallet, reopened.page, stand, true);
    const loginMs = performance.now() - loginStarted;
    assert.equal(session.runtimeId, stand.evidence.runtimeId);
    const measurement = await measureReopen(reopened, paused, stand);
    assertPausedDeposit(await readStatus(wallet, stand), stand, depositHash);
    console.log(
      'JOURNEY_FRESH_SIWE',
      JSON.stringify({
        runId: stand.runId,
        runtimeId: session.runtimeId,
        prompts: wallet.prompts,
        setupMs,
        loginMs,
        ...measurement,
      }),
    );
    return reopened.audit;
  } finally {
    try {
      await wallet?.context.close();
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  }
}

function delayWarmReads(stand: Stand) {
  const configured = process.env['XLN_JOURNEY_WARM_RPC_DELAY_MS'];
  if (configured === undefined) return undefined;
  const ms = Number(configured);
  assert(Number.isSafeInteger(ms) && ms > 0, 'Invalid XLN_JOURNEY_WARM_RPC_DELAY_MS');
  const startedAt = performance.now();
  const observed = [[stand.chainId, stand.upstream.delayReads(ms)],
    [stand.targetChainId, stand.targetUpstream.delayReads(ms)]] as const;
  return () => {
    const networks = observed.map(([chainId, stop]) => {
      const rounds = stop();
      const calls: Record<string, number> = {};
      for (const { methods } of rounds) for (const method of methods) calls[method] = (calls[method] ?? 0) + 1;
      const delays = rounds.flatMap(({ queuedAt, sentAt }) => sentAt === undefined ? [] : [sentAt - queuedAt]);
      return { chainId, calls, rounds: rounds.length, dispatched: delays.length, maxDelayMs: Math.max(0, ...delays) };
    });
    console.log('JOURNEY_RECOVERY_RPC_DELAY', JSON.stringify({
      runId: stand.runId, configuredMs: ms, elapsedMs: performance.now() - startedAt, networks,
    }));
  };
}

export async function verifyRecoveryReopens(input: RecoveryInput) {
  const { stand, wallet, ingress, depositHash } = input;
  const paused = await readStatus(wallet, stand);
  assertPausedDeposit(paused, stand, depositHash);
  assert.equal(ingress.rawTransactions.length, 2);
  const audits: ReactAudit[] = [];
  const samples: Array<Awaited<ReturnType<typeof measureReopen>>> = [];
  let page = input.page;
  await page.close();
  const clearDelay = delayWarmReads(stand);
  try {
    for (let index = 0; index < 5; index++) {
      const reopened = await openTimedReopen(wallet, stand, paused, { continuesJourney: index === 4, trace: !!clearDelay });
      page = reopened.page;
      const sample = await measureReopen(reopened, paused, stand);
      assert.equal(ingress.rawTransactions.length, 2);
      samples.push(sample);
      audits.push(reopened.audit);
      if (index !== 4) await page.close();
    }
  } finally {
    clearDelay?.();
  }
  console.log(
    'JOURNEY_WARM_REOPENS',
    JSON.stringify({
      runId: stand.runId,
      runtimeId: paused.runtimeId,
      depositHash,
      samples,
      rawSends: ingress.rawTransactions.length,
    }),
  );
  audits.push(await measureFreshProfile(input, paused));
  assert.equal(ingress.rawTransactions.length, 2);
  return { page, audits };
}
