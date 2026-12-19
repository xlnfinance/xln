import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getBytes, hexlify, JsonRpcProvider, NonceManager, parseEther, Wallet } from 'ethers';
import { deriveSignerKeySync } from '../../core/account/crypto';
import { generateLazyEntityId } from '../../core/entity/factory';
import { createJAdapter } from '../../core/jurisdiction/adapter';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types';
import { inheritedStandLock } from '../../tools/stand-lock';
import { payload, type CompletedProbeWorker } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/scan';
import { waitForAnvil } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/startup';
import type { ProbeConfig } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/worker';
import { isolatedEnv, launchHosted, origin, spawnBun } from './hosted-daemon';
import type { DepositReceipt, DepositWalEvidence } from './deposit-wal';

const host = '127.0.0.1';
const chainId = 31337;
const amount = 1_000_000n;
const name = 'watcher-anvil';

function startAnvil() {
  const lease = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  const { port } = lease;
  lease.stop(true);
  const rpc = `http://${host}:${port}`;
  const anvil = Bun.spawn(
    [
      'anvil',
      '--host',
      host,
      '--port',
      String(port),
      '--chain-id',
      String(chainId),
      '--block-gas-limit',
      '60000000',
      '--silent',
    ],
    { stdout: 'ignore' },
  );
  return { rpc, anvil, provider: new JsonRpcProvider(rpc, chainId, { batchMaxCount: 1, cacheTimeout: -1 }) };
}

async function captureChild(child: ReturnType<typeof spawnBun>, name: string) {
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, `${name}\n${out}\n${error}`);
  return out;
}

async function runBootstrap(directory: string, config: ProbeConfig, seed: string, fixtureKey: string) {
  const script = '.scratch/usdc-poc-metamask-only/watcher-prototype/worker.ts';
  const env = {
    ...isolatedEnv(directory),
    XLN_WATCH_PROBE_CONFIG: JSON.stringify(config),
  };
  const worker = spawnBun([script, 'boot'], {
    ...env,
    XLN_WATCH_PROBE_CONTROL_SEED: seed,
    XLN_WATCH_PROBE_CONTROL_KEY: fixtureKey,
  });
  const booted = payload<CompletedProbeWorker['state']>(await captureChild(worker, 'Entity bootstrap'), 'PROBE_RESULT');
  const inspector = spawnBun([script, 'inspect'], env);
  const keyless = payload<CompletedProbeWorker['state']>(
    await captureChild(inspector, 'Keyless baseline replay'),
    'PROBE_RESULT',
  );
  assert.deepEqual(keyless, { ...booted, walletKeyPresent: false });
  return keyless;
}

async function prepareChain(
  rpc: string,
  provider: JsonRpcProvider,
  directory: string,
  fixture: ReturnType<typeof Wallet.createRandom>,
  hostedRpc: string,
  withPendingDeposit: boolean,
) {
  const seed = Wallet.createRandom().mnemonic!.phrase;
  const signer = fixture.address.toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const runtimeId = new Wallet(hexlify(deriveSignerKeySync(seed, '1'))).address.toLowerCase();
  const deployer = Wallet.fromPhrase('test test test test test test test test test test test junk');
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: deployer.privateKey });
  try {
    await adapter.deployStack();
    const token = (await adapter.getTokenRegistry()).find(entry => entry.symbol === 'USDC' && entry.decimals === 6);
    assert(token, 'Anvil stack USDC is missing');
    const funder = new NonceManager(deployer.connect(provider));
    await (await ERC20Mock__factory.connect(token.address, funder).transfer(signer, amount * 2n)).wait();
    await (await funder.sendTransaction({ to: signer, value: parseEther('0.1') })).wait();
    await adapter.debugFundReserves(entityId, token.tokenId, 1n);
    const config: ProbeConfig = {
      runtimeId,
      signer,
      entityId,
      tokenId: token.tokenId,
      jurisdiction: {
        name,
        chainId,
        ticker: 'USDC',
        rpcs: [hostedRpc],
        blockTimeMs: 1000,
        contracts: adapter.addresses,
        entityProviderDeploymentBlock: adapter.entityProviderDeploymentBlock,
      },
    };
    await provider.send('anvil_mine', [3]);
    const baseline = await runBootstrap(directory, config, seed, fixture.privateKey);
    const deposit = withPendingDeposit
      ? await prepareDeposit(adapter, config, baseline, fixture, token.address)
      : undefined;
    return { seed, config, baseline, deposit, tokenAddress: token.address };
  } finally {
    await adapter.close();
  }
}

async function verifyWal(
  directory: string,
  config: ProbeConfig,
  baseline: CompletedProbeWorker['state'],
  receipt: DepositReceipt,
): Promise<DepositWalEvidence> {
  const worker = spawnBun([join(import.meta.dir, 'deposit-wal.ts')], {
    ...isolatedEnv(directory),
    XLN_DEPOSIT_WAL_CONFIG: JSON.stringify({ config, baseline, receipt }),
  });
  return payload<DepositWalEvidence>(await captureChild(worker, 'Deposit WAL verification'), 'DEPOSIT_WAL');
}

async function prepareDeposit(
  adapter: Awaited<ReturnType<typeof createJAdapter>>,
  config: ProbeConfig,
  baseline: CompletedProbeWorker['state'],
  fixture: ReturnType<typeof Wallet.createRandom>,
  tokenAddress: string,
) {
  const events = await adapter.externalTokenToReserve(
    getBytes(fixture.privateKey),
    config.entityId,
    tokenAddress,
    amount,
  );
  const update = events.find(event => event.name === 'ReserveUpdated');
  assert(update?.blockHash && update.transactionHash);
  assert.equal(await adapter.getReserves(config.entityId, config.tokenId), BigInt(baseline.reserve) + amount);
  return {
    blockNumber: update.blockNumber,
    blockHash: update.blockHash.toLowerCase(),
    transactionHash: update.transactionHash.toLowerCase(),
  };
}

type Upstream = { rpc: string; close(): void };

async function startBrowserStand(staticDir: string, withPendingDeposit: boolean, track?: (rpc: string) => Upstream) {
  assert(inheritedStandLock(), 'Run the browser acceptance under bun run stand:run');
  assert(await Bun.file(resolve(staticDir, 'index.html')).exists(), 'Build usdc-poc-web before starting the stand');
  const { rpc, anvil, provider } = startAnvil();
  const directory = await mkdtemp(join(tmpdir(), 'xln-deposit-browser-')).catch(async error => {
    provider.destroy();
    anvil.kill();
    await anvil.exited;
    throw error;
  });
  const fixture = Wallet.createRandom();
  const upstream = track?.(rpc);
  let daemon: Awaited<ReturnType<typeof launchHosted>> | undefined;
  const close = async () => {
    try {
      await daemon?.stop();
    } finally {
      upstream?.close();
      provider.destroy();
      if (anvil.exitCode === null) anvil.kill();
      await anvil.exited;
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await waitForAnvil(rpc, anvil);
    const hostedRpc = upstream?.rpc ?? rpc;
    const { config, baseline, deposit, seed, tokenAddress } = await prepareChain(
      rpc,
      provider,
      directory,
      fixture,
      hostedRpc,
      withPendingDeposit,
    );
    const depositoryAddress = config.jurisdiction.contracts?.depository;
    assert(depositoryAddress, 'Anvil stack Depository is missing');
    const runId = crypto.randomUUID();
    config.hostedRunId = runId;
    const setDeposit = (receipt: NonNullable<typeof deposit>) => {
      config.depositBlock = receipt.blockNumber;
      config.depositBlockHash = receipt.blockHash;
      config.depositTxHash = receipt.transactionHash;
    };
    if (deposit) setDeposit(deposit);
    const launch = async () => {
      assert(!daemon, 'Stop the original hosted process before opening the same WAL');
      daemon = await launchHosted(directory, staticDir, config, seed, hostedRpc, Boolean(upstream));
      await daemon.waitUntilReady();
    };
    await launch();
    const stop = async (crash = false) => {
      await daemon?.stop(crash);
      daemon = undefined;
    };
    const mineLater = async () => {
      await provider.send('anvil_mine', [3]);
      config.scanHead = await provider.getBlockNumber();
      return config.scanHead;
    };
    const verifyCredit = async (receipt: DepositReceipt) => {
      await stop();
      return verifyWal(directory, config, baseline, receipt);
    };
    return {
      origin,
      rpc,
      chainId,
      runId,
      deposit,
      baseline,
      config,
      directory,
      provider,
      wallet: { phrase: fixture.mnemonic!.phrase, address: fixture.address },
      entityId: config.entityId,
      tokenId: config.tokenId,
      tokenAddress,
      depositoryAddress,
      launch,
      stop,
      setDeposit,
      mineLater,
      verifyCredit,
      close,
      commitHeights: () => daemon?.commitHeights() ?? [],
    };
  } catch (error) {
    await close().catch(cleanupError => {
      throw new AggregateError([error, cleanupError], 'Deposit stand startup and cleanup failed');
    });
    throw error;
  }
}

export async function startDepositStand(staticDir: string) {
  const stand = await startBrowserStand(staticDir, true);
  assert(stand.deposit);
  return { ...stand, deposit: stand.deposit };
}

export const startApprovalStand = (staticDir: string, track: (rpc: string) => Upstream) =>
  startBrowserStand(staticDir, false, track);
