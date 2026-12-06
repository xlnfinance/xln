// Local Anvil only. The native stock watcher is exercised in a sacrificial child.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { getBytes, hexlify, JsonRpcProvider, NonceManager, parseEther, Wallet } from 'ethers';
import { deriveSignerKeySync } from '../../../core/account/crypto';
import type { prepareHostedJPrefix } from '../../../core/api/server/hosted-wallet/j-prefix/prepare';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { createJAdapter, type JAdapter } from '../../../core/jurisdiction/adapter';
import { deserializeTaggedJson } from '../../../core/protocol/serialization';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { followupDepositRequest, readProbeDepositReceipt, type JEventPreparation, type SendFollowupDeposit } from './hosted';
import { readReplacementEvidence, reorgDepositRequest, replaceAnvilDeposit } from './reorg';
import { signRestoredEntityFrame, signRestoredJPrefix } from './typed-data';
import type { ProbeConfig } from './worker';
import { assertCreditReplay, payload, type CompletedProbeWorker } from './scan';
import { probeHostedStartup, waitForAnvil } from './startup';

const chainId = 31337;
const host = '127.0.0.1';
const amount = 1_000_000n;
const hostedObservation = process.argv[2] === '--hosted-observation';
const extension = hostedObservation ? process.argv[3] : undefined;
const pendingAfterCredit = process.argv.includes('--pending-after-credit');
const spendingFence = process.argv.includes('--spending-fence');
const hostedStartup = process.argv.includes('--hosted-startup');
const reorgBeforeCommit = process.argv.includes('--reorg-before-commit');
const commitJEvent = pendingAfterCredit || reorgBeforeCommit || process.argv.includes('--commit-j-event');
assert(!reorgBeforeCommit || (extension && !pendingAfterCredit));
const admitJEvent = commitJEvent || process.argv.includes('--admit-j-event');
assert(!hostedStartup || (extension && !spendingFence && !admitJEvent && !process.argv.includes('--admit-j-prefix')));
assert(!process.argv.includes('--hold-hosted-wallet') || hostedStartup);
const seed = Wallet.createRandom().mnemonic!.phrase;
const walletForMetaMask = extension ? Wallet.createRandom() : undefined;
const fixtureKey = walletForMetaMask ? getBytes(walletForMetaMask.privateKey) : deriveSignerKeySync(seed, hostedObservation ? '2' : '1');
const fixture = walletForMetaMask ?? new Wallet(hexlify(fixtureKey));
const runtimeId = new Wallet(hexlify(deriveSignerKeySync(seed, '1'))).address.toLowerCase();
const root = await mkdtemp(join(tmpdir(), 'xln-watcher-prototype-'));
const signer = fixture.address.toLowerCase();
const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
const portProbe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
const port = portProbe.port!;
portProbe.stop(true);
const rpc = `http://${host}:${port}`;
const site = `http://${host}:8080`;
const provider = new JsonRpcProvider(rpc, chainId, { batchMaxCount: 1, cacheTimeout: -1 });
const deployer = Wallet.fromPhrase('test test test test test test test test test test test junk');
const anvil = Bun.spawn(['anvil', '--host', host, '--port', String(port), '--chain-id', String(chainId),
  '--block-gas-limit', '60000000', '--silent'], { stdout: 'ignore' });

async function runWorker(mode: string, config: ProbeConfig, withControlKey = false, workers = 1,
  sendDeposit?: SendFollowupDeposit) {
  const replyToWorker = async (message: unknown) => {
    if (message === followupDepositRequest || message === reorgDepositRequest) {
      assert(sendDeposit);
      return sendDeposit();
    }
    assert(typeof message === 'string' && message.includes(`Request ID: ${config.hostedRunId}`));
    return fixture.signMessage(message);
  };
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'worker.ts'), mode], {
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, XLN_DB_PATH: join(root, 'db'), XLN_RDB_ROOT: root,
      XLN_WATCH_PROBE_CONFIG: JSON.stringify(config),
      XLN_TS_ACCOUNT_WORKERS: String(workers),
      ...(withControlKey && walletForMetaMask ? { XLN_WATCH_PROBE_CONTROL_KEY: walletForMetaMask.privateKey } : {}),
      ...(withControlKey ? { XLN_WATCH_PROBE_CONTROL_SEED: seed } : {}) }, stdout: 'pipe', stderr: 'pipe',
    ...(config.hostedRunId ? {
      ipc(message, worker) {
        void replyToWorker(message).then(value => worker.send(value)).catch(error => {
          console.error(error);
          worker.kill();
        });
      },
    } : {}),
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 25_000);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timeout);
  return { code, output: `${stdout}\n${stderr}` };
}

async function completedWorker(mode: string, config: ProbeConfig, withControlKey = false, workers = 1,
  sendDeposit?: SendFollowupDeposit): Promise<CompletedProbeWorker> {
  const worker = await runWorker(mode, config, withControlKey, workers, sendDeposit);
  assert.equal(worker.code, 0, worker.output);
  return { state: payload(worker.output, 'PROBE_RESULT'), output: worker.output };
}

async function openStatus(browser: Browser, runId: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const rpcRequests: string[] = [];
  page.on('request', request => { if (request.url() !== `${site}/run/${runId}`) rpcRequests.push(request.url()); });
  await page.goto(`${site}/run/${runId}`);
  const read = async () => JSON.parse((await page.locator('pre').textContent())!);
  assert.equal((await read()).runId, runId);
  return { page, context, read, rpcRequests };
}

let adapter: JAdapter | undefined;
let browser: Browser | undefined;
let statusServer: ReturnType<typeof Bun.serve> | undefined;
try {
  await waitForAnvil(rpc, anvil);
  adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: deployer.privateKey });
  await adapter.deployStack();
  const token = (await adapter.getTokenRegistry()).find(entry => entry.symbol === 'USDC' && entry.decimals === 6);
  assert(token);
  const funder = new NonceManager(deployer.connect(provider));
  const erc20 = ERC20Mock__factory.connect(token.address, funder);
  await (await erc20.transfer(signer, pendingAfterCredit || spendingFence || hostedStartup ? amount * 2n : amount)).wait();
  await (await funder.sendTransaction({ to: signer, value: parseEther('0.1') })).wait();
  await adapter.debugFundReserves(entityId, token.tokenId, 1n);
  const config: ProbeConfig = { runtimeId, signer, entityId, tokenId: token.tokenId,
    jurisdiction: { name: hostedStartup ? 'watcher-anvil' : 'XLN Watcher Anvil', chainId, ticker: 'USDC', rpcs: [rpc], blockTimeMs: 1000,
      contracts: adapter.addresses, entityProviderDeploymentBlock: adapter.entityProviderDeploymentBlock } };
  await provider.send('anvil_mine', [3]);
  const { state: baseline } = await completedWorker('boot', config, true);
  console.log(JSON.stringify({ phase: 'baseline', ...baseline }));
  if (!hostedObservation) {
    config.preCheckpointHeight = baseline.walHeight - 1;
    const replayBeforeCheckpoint = await runWorker('pre-checkpoint', config);
    assert.equal(replayBeforeCheckpoint.code, 1, replayBeforeCheckpoint.output);
    assert.match(replayBeforeCheckpoint.output, /RUNTIME_ENTITY_INPUT_APPLY_FAILED:.*MISSING_SIGNER_KEY/);
    console.log(JSON.stringify({ seedlessReplayOfNativeSignedFrame: 'MISSING_SIGNER_KEY' }));
  }
  const runId = crypto.randomUUID();
  let status = baseline;
  statusServer = Bun.serve({ hostname: host, port: 8080, routes: {
    [`/run/${runId}`]: () => new Response(`<pre>${JSON.stringify({ runId, ...status })}</pre>`,
      { headers: { 'content-type': 'text/html' } }),
  } });
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const original = await openStatus(browser, runId);
  const checkpointBeforeDeposit = reorgBeforeCommit ? await adapter.snapshot() : undefined;
  const events = await adapter.externalTokenToReserve(fixtureKey, entityId, token.address, amount);
  const deposit = events.find(event => event.name === 'ReserveUpdated');
  assert(deposit && deposit.blockHash && deposit.transactionHash);
  await original.context.close();
  assert(original.page.isClosed());
  assert.equal(await adapter.getReserves(entityId, token.tokenId), amount + 1n);
  config.depositBlock = deposit.blockNumber;
  config.depositBlockHash = deposit.blockHash.toLowerCase();
  config.depositTxHash = deposit.transactionHash.toLowerCase();
  if (hostedObservation) {
    config.hostedRunId = runId;
    config.scanHead = deposit.blockNumber + 3;
    config.captureCommitEvidence = commitJEvent && !reorgBeforeCommit;
    config.wantFollowupDeposit = pendingAfterCredit;
    config.checkSpendingFence = spendingFence;
    const sendFollowup: SendFollowupDeposit | undefined = pendingAfterCredit ? async () => {
      assert(!config.followupDeposit && adapter);
      const events = await adapter.externalTokenToReserve(fixtureKey, entityId, token.address, amount);
      config.followupDeposit = readProbeDepositReceipt(events);
      return config.followupDeposit;
    } : undefined;
    const { state: scanned, output } = await completedWorker('hosted-observation', config, false, 1, sendFollowup);
    assert.equal(Boolean(config.followupDeposit), pendingAfterCredit);
    if (pendingAfterCredit) assert.equal(await adapter.getReserves(entityId, token.tokenId), amount * 2n + 1n);
    assert.equal(scanned.certified, baseline.certified);
    assert.equal(scanned.reserve, baseline.reserve);
    assert.equal(scanned.scanned, config.scanHead);
    assert.equal(scanned.walletKeyPresent, false);
    const restored = await completedWorker('inspect', config);
    assert.deepEqual(restored.state, scanned);
    assert.deepEqual(payload(restored.output, 'PROBE_REPLAY'), { checkpoint: baseline.walHeight, head: scanned.walHeight });
    const pending = payload(output, 'PROBE_J_PREFIX_AFTER_SCAN');
    assert.deepEqual(payload(restored.output, 'PROBE_J_PREFIX_RESTORED'), pending);
    let walletProofs;
    let attestationCommit;
    let jEventPreparation;
    let jEventCommit;
    let jEventReorg;
    if (extension && walletForMetaMask) {
      statusServer.stop(true);
      statusServer = undefined;
      const draft = deserializeTaggedJson(JSON.stringify(pending)) as ReturnType<typeof prepareHostedJPrefix>;
      const phrase = walletForMetaMask.mnemonic?.phrase;
      assert(phrase && draft.pending);
      const walletFixture = { extension, profile: join(root, 'metamask'), phrase, address: fixture.address };
      walletProofs = hostedStartup
        ? await probeHostedStartup(config, draft, root, seed, walletFixture, provider,
          message => fixture.signMessage(message), () => completedWorker('hosted-startup-inspect', config))
        : await signRestoredJPrefix(walletFixture, provider, draft.pending, draft.depositoryAddress);
    }
    if (process.argv.includes('--admit-j-prefix') || admitJEvent || spendingFence) {
      const [prefix, range] = walletProofs?.signatures ?? [];
      assert(prefix && range);
      config.checkpointHeight = baseline.walHeight;
      config.attestationProof = {
        digest: prefix.digest, signature: prefix.signature, rangeDigest: range.digest, rangeSignature: range.signature,
      };
      const committed = await completedWorker('hosted-admit', config);
      const retried = await completedWorker('hosted-retry', config);
      const retriedWithFourWorkers = await completedWorker('hosted-retry', config, false, 4);
      assert.deepEqual(committed.state, { ...scanned, walHeight: scanned.walHeight + 1 });
      const receipt = payload(committed.output, 'PROBE_J_PREFIX_ACCEPTED');
      const frames = payload(committed.output, 'PROBE_J_PREFIX_FRAMES');
      for (const replay of [retried, retriedWithFourWorkers]) {
        assert.deepEqual(replay.state, committed.state);
        assert.deepEqual(payload(replay.output, 'PROBE_J_PREFIX_ACCEPTED'), receipt);
        assert.deepEqual(payload(replay.output, 'PROBE_J_PREFIX_FRAMES'), frames);
      }
      attestationCommit = { receipt, committed: committed.state, replayWorkers: [1, 4], frames };
      if (admitJEvent) {
        const prepared = await completedWorker('hosted-j-event', config);
        const preparedWithFourWorkers = await completedWorker('hosted-j-event', config, false, 4);
        jEventPreparation = payload<JEventPreparation>(prepared.output, 'PROBE_J_EVENT_PREPARED');
        assert.deepEqual(payload(preparedWithFourWorkers.output, 'PROBE_J_EVENT_PREPARED'), jEventPreparation);
        assert.deepEqual(prepared.state, committed.state);
        assert.deepEqual(preparedWithFourWorkers.state, committed.state);
      }
      if (commitJEvent) {
        const phrase = walletForMetaMask?.mnemonic?.phrase;
        assert(extension && phrase && jEventPreparation);
        const { frameHeight, frameHash, parentFrameHash, manifest } = jEventPreparation;
        const [request] = manifest;
        assert(request && manifest.length === 1);
        const proof = await signRestoredEntityFrame({
          extension, profile: join(root, 'metamask-entity'), phrase, address: fixture.address,
        }, provider, request, entityId, frameHeight, frameHash);
        config.frameProof = { frameHash, targetEntityHeight: frameHeight, parentFrameHash, signatures: [proof.signature] };
        if (reorgBeforeCommit) {
          assert(checkpointBeforeDeposit);
          const rejected = await completedWorker('hosted-j-event-reorg', config, false, 1, () =>
            replaceAnvilDeposit(provider, checkpointBeforeDeposit, config, fixtureKey, token.address, amount - 1n));
          const evidence = payload(rejected.output, 'PROBE_REORG_REJECTED');
          console.log(`PROBE_REORG_REJECTED ${JSON.stringify(evidence)}`);
          const { replacement, pending: nextPending, depositoryAddress } = readReplacementEvidence(evidence);
          const { signatures: [nextPrefix, nextRange] } = await signRestoredJPrefix({
            extension, profile: join(root, 'metamask-replacement'), phrase, address: fixture.address,
          }, provider, nextPending, depositoryAddress);
          assert(nextPrefix && nextRange);
          config.replacementDeposit = replacement;
          config.attestationProof = { digest: nextPrefix.digest, signature: nextPrefix.signature,
            rangeDigest: nextRange.digest, rangeSignature: nextRange.signature };
          const next = await completedWorker('hosted-replacement-vote', config);
          assert.deepEqual(next.state, { ...rejected.state, walHeight: rejected.state.walHeight + 1 });
          jEventReorg = { evidence, replacementVote: payload(next.output, 'PROBE_REORG_REPLACEMENT_VOTE'), state: next.state };
        } else {
          const committedFrame = await completedWorker('hosted-j-event-commit', config);
          const replay = await assertCreditReplay(baseline.walHeight, [output, committed.output], committedFrame,
            workers => completedWorker('hosted-j-event-retry', config, false, workers));
          jEventCommit = { ...replay, metaMaskVersion: proof.metaMaskVersion, certificateDigest: proof.digest,
            publishedTransactions: proof.publishedTransactions };
        }
      }
    }
    console.log(JSON.stringify({ runId, depositBlock: deposit.blockNumber, depositTxHash: deposit.transactionHash,
      closedBeforeScan: true, depositPage: payload(output, 'PROBE_DEPOSIT_PAGE'), scanned,
      restoredAfterRestart: restored.state, pending, walletProofs, attestationCommit, jEventPreparation, jEventCommit,
      followupDeposit: config.followupDeposit, jEventReorg,
      spendingFence: spendingFence ? payload(output, 'PROBE_SPENDING_FENCE') : undefined }));
  } else {
    await provider.send('anvil_mine', [3]);
    config.scanHead = await provider.getBlockNumber();
    const stock = await runWorker('stock', config);
    assert.equal(stock.code, 1, stock.output);
    assert.match(stock.output, /watcher\.fatal_exit.*MISSING_SIGNER_KEY/, stock.output);
    assert.equal(payload<ReturnType<typeof snapshot>>(stock.output, 'PROBE_RESTORED').walHeight, baseline.walHeight);
    console.log(stock.output.split('\n').find(line => line.includes('watcher.fatal_exit')));
    const { state: scanned } = await completedWorker('scan', config);
    assert.equal(scanned.walHeight, baseline.walHeight + 2);
    assert.equal(scanned.scanned, config.scanHead);
    assert.equal(scanned.walletKeyPresent, false);
    const restored = await completedWorker('inspect', config);
    assert.deepEqual(restored.state, scanned);
    assert.deepEqual(payload(restored.output, 'PROBE_REPLAY'), { checkpoint: baseline.walHeight, head: scanned.walHeight });
    status = restored.state;
    const reconnected = await openStatus(browser, runId);
    assert.equal((await reconnected.read()).reserve, '1');
    const { state: credited } = await completedWorker('credit', config, true);
    assert.equal(credited.reserve, '1000001');
    status = credited;
    await reconnected.page.reload();
    assert.equal((await reconnected.read()).runId, runId);
    assert.equal((await reconnected.read()).reserve, '1000001');
    assert.deepEqual(reconnected.rpcRequests, []);
    console.log(JSON.stringify({ runId, depositBlock: deposit.blockNumber, depositTxHash: deposit.transactionHash,
      depositAtomic: amount.toString(), closedBeforeScan: true, scanned, restoredAfterRestart: restored.state,
      creditedWithNativeControl: credited, browserExtraRequests: reconnected.rpcRequests.length }, null, 2));
  }
} finally {
  await browser?.close();
  statusServer?.stop(true);
  await adapter?.close();
  provider.destroy();
  anvil.kill();
  await anvil.exited;
  await rm(root, { recursive: true, force: true });
}
