import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { deriveRuntimeAdapterCapabilityToken } from '../../../core/api/runtime-adapter/security/auth';
import { safeStringify } from '../../../core/protocol/serialization';
import { copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { JsonRpcProvider, NonceManager, parseEther, Wallet } from 'ethers';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { inheritedStandLock } from '../../../tools/stand-lock';
import type { ProbeConfig } from '../../../.scratch/usdc-poc-metamask-only/watcher-prototype/worker';
import { payload } from '../../../.scratch/usdc-poc-metamask-only/watcher-prototype/scan';
import { isolatedEnv, launchHosted, origin, spawnBun } from '../hosted-daemon';
import type { BootstrapEvidence, BootstrapRequest } from './bootstrap';
import { startJourneyOperators } from './operators';
import { observeRpc } from '../rpc-observer';
import { monitorOperators } from './publication/continuity';
import { checkLocalFees } from './publication/fee-history';
import { localListener } from './publication/listener';
import type { Scope } from '../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { localPublication } from './publication/guard';

type StandOperators = Awaited<ReturnType<typeof startJourneyOperators>>;
type Chain = StandOperators['chains'][number];
const recoveryOutageMs = 60_000;
export function importRequest(chain: Chain, rpc: string): ProbeConfig['jurisdiction'] {
  return {
    name: chain.name,
    chainId: chain.chainId,
    ticker: 'USDC',
    rpcs: [rpc],
    blockTimeMs: chain.blockTimeMs,
    contracts: chain.contracts,
    entityProviderDeploymentBlock: chain.entityProviderDeploymentBlock,
  };
}

export async function bootstrap(directory: string, request: BootstrapRequest) {
  const child = spawnBun([join(import.meta.dir, 'bootstrap.ts')], {
    ...isolatedEnv(directory),
    XLN_JOURNEY_BOOTSTRAP: safeStringify(request),
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, `Hosted 1/1 + 2/2 Runtime bootstrap\n${out}\n${error}`);
  const evidence = payload<BootstrapEvidence>(out, 'JOURNEY_BOOTSTRAP');
  const inspect = spawnBun([join(import.meta.dir, 'bootstrap.ts'), 'inspect'], {
    ...isolatedEnv(directory),
    XLN_JOURNEY_INSPECT: safeStringify({ ...evidence, signer: request.signer }),
  });
  const [verified, verifyError, verifyCode] = await Promise.all([
    new Response(inspect.stdout).text(),
    new Response(inspect.stderr).text(),
    inspect.exited,
  ]);
  assert.equal(verifyCode, 0, `Original unanchored WAL replay\n${verified}\n${verifyError}`);
  console.log(verified.trim().split('\n').at(-1));
  return evidence;
}

async function fundWallet(provider: JsonRpcProvider, chain: Chain, wallet: string, sepoliaLimits: boolean) {
  const genesis = Wallet.fromPhrase('test test test test test test test test test test test junk');
  const funder = new NonceManager(genesis.connect(provider));
  const fees = sepoliaLimits
    ? { maxFeePerGas: chain.primary ? 23_000_000n : 50_000_000n, maxPriorityFeePerGas: chain.primary ? 100n : 0n }
    : {};
  assert.equal(
    (
      await (
        await funder.sendTransaction({ to: wallet, value: parseEther(sepoliaLimits ? '0.0001' : '0.1'), ...fees })
      ).wait()
    )?.status,
    1,
  );
  if (chain.primary) {
    const token = ERC20Mock__factory.connect(chain.tokens.USDC.address, funder);
    assert.equal((await (await token.transfer(wallet, 1_000_000n, fees)).wait())?.status, 1);
  }
}

export async function startJourneyStand(staticDir: string, sepoliaLimits = false) {
  assert(inheritedStandLock(), 'Run the browser journey under bun run stand:run');
  assert(await Bun.file(resolve(staticDir, 'index.html')).exists(), 'Build usdc-poc-web before starting');
  const operators = await startJourneyOperators(sepoliaLimits);
  const fixture = Wallet.createRandom();
  const wallet = { phrase: fixture.mnemonic!.phrase, address: fixture.address };
  const signer = wallet.address.toLowerCase();
  const [source, target] = operators.chains;
  const sourceRpc = operators.rpcUpstreams.get('/rpc');
  const { targetRpc, targetUpstream } = operators;
  assert(source && target && sourceRpc && targetRpc);
  const provider = new JsonRpcProvider(sourceRpc, source.chainId, { batchMaxCount: 1, cacheTimeout: -1 });
  const targetProvider = new JsonRpcProvider(targetRpc, target.chainId, { batchMaxCount: 1, cacheTimeout: -1 });
  const upstream = observeRpc(sourceRpc);
  const continuity = monitorOperators(operators);
  const directory = join(operators.root, 'metamask');
  let daemon: Awaited<ReturnType<typeof launchHosted>> | undefined;
  let listener: Awaited<ReturnType<typeof localListener>> | undefined;
  let closed = false;
  const stop = async () => {
    await daemon?.stop();
    daemon = undefined;
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await stop();
    } finally {
      provider.destroy();
      targetProvider.destroy();
      try {
        await listener?.close();
      } finally {
        // The operator gateway still forwards source RPCs until its readers drain.
        await operators.close().finally(upstream.close);
      }
    }
  };
  try {
    await mkdir(directory, { mode: 0o700 });
    await Promise.all([
      fundWallet(provider, source, signer, sepoliaLimits),
      fundWallet(targetProvider, target, signer, sepoliaLimits),
    ]);
    const seed = Wallet.createRandom().mnemonic!.phrase;
    const jurisdictions: BootstrapRequest['jurisdictions'] = [
      importRequest(source, upstream.rpc),
      importRequest(target, targetUpstream.rpc),
    ];
    const evidence = await bootstrap(directory, { signer, seed, jurisdictions });
    const runId = crypto.randomUUID();
    const config: ProbeConfig = {
      runtimeId: evidence.runtimeId,
      signer,
      entityId: evidence.sourceEntityId,
      tokenId: source.tokens.USDC.tokenId,
      jurisdiction: jurisdictions[0],
      hostedRunId: runId,
    };
    const sourceHub = operators.identities.find(i => i.role === 'hub')?.chains[0];
    assert(sourceHub);
    let inspect = '';
    const scope: Scope = {
      runId,
      runtimeId: evidence.runtimeId,
      owner: signer,
      source: {
        chainId: source.chainId,
        provider,
        entity: evidence.sourceEntityId,
        hub: sourceHub.entityId,
        depository: source.contracts.depository,
        verifier: source.contracts.entityProvider,
        token: source.tokens.USDC.address,
      },
      target: {
        chainId: target.chainId,
        provider: targetProvider,
        entity: evidence.targetEntityId,
        hub: operators.targetHub.entityId,
        depository: target.contracts.depository,
        verifier: target.contracts.entityProvider,
        token: target.tokens.USDC.address,
      },
      hubPayer: operators.targetHub.signerId,
      hub: { port: operators.hubPort, inspect: () => operators.operatorEnv.XLN_HOSTED_WALLET_HUB_INSPECT_KEY },
      hosted: { port: 8080, inspect: () => inspect },
    };
    listener = await localListener(scope);
    const publication = await localPublication(scope, sepoliaLimits, () => daemon?.commitHeights().at(-1), listener);
    upstream.beforeForward(publication.onChain(source.chainId));
    targetUpstream.beforeForward(publication.onChain(target.chainId));
    operators.rpcUpstreams.set('/rpc', upstream.rpc);
    if (sepoliaLimits) {
      await checkLocalFees(provider, upstream.rpc, source.chainId, signer, 100n);
      await checkLocalFees(targetProvider, targetUpstream.rpc, target.chainId, signer, 0n);
      assert.equal(await targetProvider.getBalance(operators.targetHub.signerId), parseEther('0.0001'));
    }
    const launch = () => {
      const authSeed = randomBytes(32).toString('hex');
      inspect = deriveRuntimeAdapterCapabilityToken(authSeed, 'inspect', Date.now() + 600_000, {
        audience: evidence.runtimeId,
      });
      return launchHosted(directory, staticDir, config, seed, upstream.rpc, true, {
        catalogPath: operators.catalogPath,
        relayUrl: operators.relayUrl,
        operatorEnv: { ...operators.operatorEnv, XLN_RADAPTER_AUTH_SEED: authSeed },
        targetRpc: targetUpstream.rpc,
      });
    };
    daemon = await launch();
    await daemon.waitUntilReady();
    const crashSource = async (release?: () => void) => {
      const previous = daemon;
      assert(previous && sepoliaLimits);
      await previous.stop(true);
      release?.();
      await copyFile(join(directory, 'hosted.log'), join(directory, 'hosted-before-restart.log'));
      const replacement = (daemon = await launch());
      assert.notEqual(previous.pid, replacement.pid);
      await replacement.waitUntilReady();
      return replacement.recoveryLogs;
    };
    const chainHeads = () =>
      Promise.all([
        provider.getBlockNumber().then(height => ({ chainId: source.chainId, height })),
        targetProvider.getBlockNumber().then(height => ({ chainId: target.chainId, height })),
      ]);
    const restart = async () => {
      const previous = daemon;
      assert(previous, 'Hosted Runtime is not running');
      publication.interrupt();
      await continuity.sample('before');
      await stop();
      const stoppedAt = performance.now();
      await continuity.sample('stopped');
      const walHeightAtStop = previous.commitHeights().at(-1);
      assert(walHeightAtStop, 'Hosted Runtime must have a committed WAL before recovery');
      const headsAtStop = await chainHeads();
      await copyFile(join(directory, 'hosted.log'), join(directory, 'hosted-before-restart.log'));
      await Bun.sleep(Math.max(0, Math.ceil(stoppedAt + recoveryOutageMs / 2 - performance.now())));
      await continuity.sample('midpoint');
      await Bun.sleep(Math.max(0, Math.ceil(stoppedAt + recoveryOutageMs - performance.now())));
      await continuity.sample('restarting');
      const headsBeforeRestart = await chainHeads();
      for (const [index, head] of headsBeforeRestart.entries()) {
        assert(
          head.height > headsAtStop[index]!.height,
          `Anvil ${head.chainId} did not advance while the host was stopped`,
        );
      }
      const started = performance.now();
      const startedAt = Date.now();
      const elapsedMs = () => Math.round(performance.now() - started);
      const outageMs = Math.floor(started - stoppedAt);
      assert(outageMs >= recoveryOutageMs);
      const replacement = (daemon = await launch());
      await replacement.waitUntilReady();
      const apiReadyMs = elapsedMs();
      assert.notEqual(previous.pid, replacement.pid);
      await continuity.sample('resumed');
      const report = { previous: previous.pid, replacement: replacement.pid, outageMs, apiReadyMs };
      console.log('HOSTED_ONLY_RESTART', safeStringify(report));
      return {
        outageMs,
        apiReadyMs,
        walHeightAtStop,
        headsAtStop,
        headsBeforeRestart,
        elapsedMs,
        startedAt,
        logs: replacement.recoveryLogs,
      };
    };
    return {
      directory,
      publication,
      sepoliaLimits,
      hubRuntimeId: sourceHub.signerId,
      origin,
      wallet,
      runId,
      config,
      provider,
      targetProvider,
      upstream,
      targetUpstream,
      stop,
      crashSource,
      restart,
      close,
      evidence,
      entityId: config.entityId,
      chainId: source.chainId,
      targetChainId: target.chainId,
      tokenAddress: source.tokens.USDC.address,
      depositoryAddress: source.contracts.depository,
      targetTokenAddress: target.tokens.USDC.address,
      targetDepositoryAddress: target.contracts.depository,
      targetHub: operators.targetHub,
      rpc: `${origin}/api/hosted-wallet/e2r/rpc/${source.chainId}`,
      targetGateway: `${origin}/api/hosted-wallet/e2r/rpc/${target.chainId}`,
      commitHeights: () => daemon?.commitHeights() ?? [],
      changeTargetBacking: operators.changeTargetBacking,
    };
  } catch (error) {
    await close().catch(cleanupError => {
      throw new AggregateError(
        [error, cleanupError],
        `Browser journey startup and cleanup failed in ${operators.root}`,
      );
    });
    throw new Error(`Browser journey stand ${operators.root}\n${error}`, { cause: error });
  }
}
