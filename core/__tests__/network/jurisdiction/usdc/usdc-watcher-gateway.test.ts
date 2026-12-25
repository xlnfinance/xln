import { expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet, ZeroHash } from 'ethers';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ERC20Mock__factory } from '../../../../../jurisdictions/typechain-types';
import { receiptSession } from '../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/access';
import { sessionWatcherEnv } from '../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/session/config';
import { createJAdapter, createXlnJsonRpcProvider } from '../../../../jurisdiction/adapter';
import { readJHistoryAnchorStartFromStorage } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-proven-values-root';
import {
  createRpcReceiptBatch,
  RPC_RECEIPT_BATCH_METHOD,
} from '../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { readRpcWatcherProfile } from '../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-read-scope';
import { readAuthenticatedReceiptRange } from '../../../../jurisdiction/adapter/receipt-root';
import { RpcTransportUnavailableError } from '../../../../jurisdiction/adapter/kernel/failure';
import { buildJAnchorTx, applyJAnchor } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import { commitEntityFrameCandidateState } from '../../../../entity/state-clone';
import { createJurisdictionConfig } from '../../../../scenarios/harness/boot';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { ensureRuntimeInfrastructure } from '../../../../runtime/envelope/replica-envelope';
import { createTestJReplica } from '../../../helpers/j-replica';
import { entity, makeAccount, openWritableEntityAccounts } from '../../../helpers/cross-j';
import { createUsdcFixture, stopFixtureChildren, until } from '../../../market/startup/usdc-session/fixture';
import { traceRpc } from './cache/upstreams';

type Fixture = Awaited<ReturnType<typeof createUsdcFixture>>;
type Chain = Fixture['chains'][number];

const recipient = '0x000000000000000000000000000000000000dead';

const recovery = async (chain: Chain, provider: JsonRpcProvider, height: number, blockHash: string) => {
  const { env, replica } = createEntityProposalFixture('gateway-recovery', 1n, ['1']).createValidator('1');
  const { contracts, chainId, name, entityProviderDeploymentBlock } = chain;
  env.scenarioMode = true;
  const watcher = createTestJReplica({ name, chainId, contracts, entityProviderDeploymentBlock });
  watcher.blockNumber = BigInt(height - 1);
  env.state.jReplicas.set(name, watcher);
  const jurisdiction = createJurisdictionConfig(
    name,
    contracts.depository,
    contracts.entityProvider,
    chain.rpc,
    chainId,
  );
  replica.state.config.jurisdiction = jurisdiction;
  const start = await readJHistoryAnchorStartFromStorage({
    send: (method, params) => provider.send(method, params),
    jurisdiction,
    entityId: replica.entityId,
    blockNumber: height,
    authenticatedBlockHash: blockHash,
  });
  if (start.kind !== 'anchor') throw new Error('GATEWAY_RECOVERY_ANCHOR_MISSING');
  const tx = buildJAnchorTx(env, replica.state, replica.signerId, start.header, start.values);
  replica.state = applyJAnchor(replica.state, tx.data, env);
  const other = entity('41');
  const account = makeAccount(replica.entityId, other, { chainId, depositoryAddress: contracts.depository });
  account.activeDispute = {
    observedBlockNumber: height,
    startedByLeft: true,
    disputeTimeout: 1_700_000_123,
    disputeStartTimestamp: 1_700_000_000,
    initialProofbodyHash: ZeroHash,
    initialNonce: 5,
    finalizeQueued: true,
    initialProposerIsLeft: true,
    jNonce: 5,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofCommitment: ZeroHash,
  };
  openWritableEntityAccounts(replica.state).set(other, account);
  commitEntityFrameCandidateState(replica.state);
  env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);
  // Indexed polling requests token receipts only for watched owners. Include
  // the recipient in the normal poll and in the throttled/reorg retry.
  ensureRuntimeInfrastructure(env).externalWalletWatchOwners = new Map([
    [replica.entityId, new Map([[recipient, height]])],
  ]);
  return { env, watcher };
};

const retryRange = async (chain: Chain, provider: JsonRpcProvider, upstream: ReturnType<typeof traceRpc>) => {
  const tip = await provider.getBlock('latest');
  if (!tip?.hash) throw new Error('TIP_MISSING');
  const { env, watcher } = await recovery(chain, provider, tip.number, tip.hash);
  watcher.blockNumber = BigInt(tip.number);
  const snapshot = await provider.send('evm_snapshot', []);
  const signer = Wallet.fromPhrase('test test test test test test test test test test test junk').connect(provider);
  const token = ERC20Mock__factory.connect(chain.tokens.USDC.address, signer);
  await (await token.transfer(recipient, 1n)).wait();
  await provider.send('anvil_mine', ['0x7']);
  const adapter = await createJAdapter({
    mode: 'rpc',
    rpcUrl: chain.rpc,
    chainId: chain.chainId,
    watchOnly: true,
    fromReplica: watcher,
  });
  try {
    adapter.startWatching(env);
    const head = await provider.getBlockNumber();
    if (chain.chainId === 421614) upstream.throttle.next = true;
    else
      upstream.throttle.replace = async () => {
        expect(await provider.send('evm_revert', [snapshot])).toBe(true);
        await provider.send('anvil_mine', ['0x8']);
      };
    await adapter.pollNow!();
    expect(adapter.isWatching()).toBe(true);
    expect(adapter.getWatcherScanProgress!().scannedThroughHeight).toBe(0);
    expect(watcher.blockNumber).toBe(BigInt(tip.number));
    expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    const start = performance.now();
    await adapter.pollNow!();
    expect(performance.now() - start).toBeGreaterThanOrEqual(990);
    expect(adapter.getWatcherScanProgress!().scannedThroughHeight).toBe(
      tip.number + Math.floor((head - tip.number) / 2),
    );
  } finally {
    await adapter.close();
  }
};

const transferBlocks = async (provider: JsonRpcProvider, address: string) => {
  const signer = Wallet.fromPhrase('test test test test test test test test test test test junk').connect(provider);
  const token = ERC20Mock__factory.connect(address, signer);
  const transfers = [];
  for (let i = 0; i < 5; i++) {
    await provider.send('evm_mine', []);
    const receipt = await (await token.transfer(recipient, 1n)).wait();
    if (!receipt) throw new Error('GATEWAY_TRANSFER_MISSING');
    transfers.push({ height: receipt.blockNumber, blockHash: receipt.blockHash });
  }
  return transfers;
};

const exercise = async (
  chain: Chain,
  provider: JsonRpcProvider,
  upstream: ReturnType<typeof traceRpc>,
  front: ReturnType<typeof traceRpc>,
  previous?: Awaited<ReturnType<typeof transferBlocks>>,
  warm = false,
) => {
  const { chainId, contracts } = chain;
  const logs = await provider.getLogs({ address: contracts.depository, fromBlock: 1 });
  const deposit = logs.at(-1)!;
  const { env, watcher } = await recovery(chain, provider, deposit.blockNumber, deposit.blockHash);
  const transfers = previous ?? (await transferBlocks(provider, chain.tokens.USDC.address));
  const config = { mode: 'rpc' as const, chainId, rpcUrl: front.url, watchOnly: true, fromReplica: watcher };
  const adapter = await createJAdapter(config);
  try {
    expect(front.calls.filter(c => c.method === 'eth_getBlockReceipts')).toHaveLength(1);
    front.calls.length = upstream.calls.length = 0;
    adapter.startWatching(env);
    await adapter.pollNow!();
    const pairs = front.calls.filter(c => c.method === RPC_RECEIPT_BATCH_METHOD).map(c => c.params[0]);
    expect(pairs[0]).toEqual([{ height: deposit.blockNumber, blockHash: deposit.blockHash }]);
    // Independent HTTP connections may reach the Gateway in any order.
    expect(pairs).toHaveLength(6);
    for (const transfer of transfers) expect(pairs.slice(1)).toContainEqual([transfer]);
    expect(front.calls.some(c => c.method === 'eth_getBlockReceipts')).toBe(false);
    expect(upstream.calls.filter(c => c.method === 'eth_getBlockReceipts')).toHaveLength(warm ? 0 : 6);
    expect(upstream.peak()).toBe(4);
    expect(env.runtimeMempool?.runtimeTxs.find(tx => tx.type === 'advanceJWatcherCursor')?.data.blockNumber).toBe(
      deposit.blockNumber,
    );
    expect(adapter.getWatcherScanProgress!().scannedThroughHeight).toBeGreaterThanOrEqual(transfers.at(-1)!.height);
    await adapter.stopWatchingAndWait();
    return { from: transfers[0]!.height, to: transfers.at(-1)!.height, transfers };
  } finally {
    await adapter.close();
  }
};

const compareRanges = async (
  chain: Chain,
  provider: JsonRpcProvider,
  upstream: ReturnType<typeof traceRpc>,
  url: string,
  from: number,
  to: number,
) => {
  const address = chain.tokens.USDC.address;
  expect(to - from).toBe(8);
  const scalar = (method: string, params: unknown[]) => provider.send(method, params);
  const reference = await readAuthenticatedReceiptRange(scalar, from, to, [address]);
  expect(reference.logs).toHaveLength(5);
  upstream.calls.length = 0;
  const gateway = new JsonRpcProvider(url, chain.chainId, { staticNetwork: true, batchMaxCount: 1 });
  const read = (watch: string) =>
    readAuthenticatedReceiptRange((method, params) => gateway.send(method, params), from, to, [watch], {
      receiptBatch: createRpcReceiptBatch(url, 'individual'),
    });
  try {
    expect(await read(address)).toEqual(reference);
    const pass = Array.from({ length: to - from + 2 }, (_, index) => from - 1 + index);
    const headers = upstream.calls.filter(c => c.method === 'eth_getBlockByNumber').map(c => Number(c.params[0]));
    expect(headers).toHaveLength(pass.length * 2);
    expect(new Set(headers.slice(0, pass.length))).toEqual(new Set(pass));
    expect(new Set(headers.slice(pass.length))).toEqual(new Set(pass));
    expect(upstream.calls.filter(c => c.method === 'eth_getBlockReceipts')).toHaveLength(5);
    upstream.calls.length = 0;
    upstream.throttle.next = true;
    await expect(read(address)).rejects.toBeInstanceOf(RpcTransportUnavailableError);
    expect(upstream.active()).toBe(0);
    expect(upstream.calls.filter(c => c.method === 'eth_getBlockReceipts')).toHaveLength(4);
    upstream.calls.length = 0;
    expect((await read(chain.contracts.depository)).logs).toEqual([]);
    expect(upstream.calls.map(c => c.method)).toEqual(Array(pass.length * 2).fill('eth_getBlockByNumber'));
    upstream.throttle.tamper = true;
    await expect(read(address)).rejects.toThrow('J_RECEIPT_ROOT_MISMATCH');
    upstream.throttle.tamper = false;
  } finally {
    gateway.destroy();
  }
};

test('both archive routes carry verified hashes through dispute recovery and ordinary polling', async () => {
  const fixture = await createUsdcFixture({ operators: 'defer' });
  fixture.closeGateway();
  const providers = [...fixture.rpcUpstreams.values()].map(url => createXlnJsonRpcProvider(url));
  const upstreams = [...fixture.rpcUpstreams.values()].map(traceRpc);
  const saved = new Map<string, string | undefined>();
  try {
    const sessions = receiptSession(fixture.root);
    const start = async (name: string, cached: boolean) => {
      const gateway = fixture.launch(
        name,
        'jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts',
        ['--api-base', fixture.apiBase],
        {
          ...(cached ? sessions.gateway : {}),
          PATH: process.env['PATH'],
          ETH_SEPOLIA_RPC: upstreams[0]!.url,
          ARB_SEPOLIA_RPC: upstreams[1]!.url,
        },
      );
      await until('gateway', async () => {
        if (gateway.exitCode !== null) throw new Error('GATEWAY_EXIT');
        return readFileSync(join(fixture.root, name + '.log'), 'utf8').includes('service.listen');
      });
      return gateway;
    };
    let gateway = await start('gateway', false);
    const ranges = [];
    for (const [name, value] of Object.entries({ ...sessionWatcherEnv(), XLN_J_WATCHER_RECEIPT_TOKEN: undefined })) {
      saved.set(name, process.env[name]);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    expect(readRpcWatcherProfile({ mode: 'tron', chainId: 421614 })).toEqual({});
    expect(readRpcWatcherProfile({ mode: 'rpc', chainId: 1 }).gatewayReceipts).toBeUndefined();
    for (const [i, chain] of fixture.chains.entries()) {
      const provider = providers[i]!;
      await provider.send('evm_setIntervalMining', [0]);
      await provider.send('evm_setAutomine', [true]);
      const front = traceRpc(chain.rpc);
      try {
        const { from, to, transfers } = await exercise(chain, provider, upstreams[i]!, front);
        await compareRanges(chain, provider, upstreams[i]!, front.url, from, to);
        ranges.push(transfers);
      } finally {
        front.close();
      }
    }
    await stopFixtureChildren([gateway]);
    gateway = await start('cold', true);
    for (const role of ['user', 'hub', 'mm'] as const) {
      if (role === 'mm') {
        await stopFixtureChildren([gateway]);
        gateway = await start('warm', true);
      }
      process.env['XLN_J_WATCHER_RECEIPT_TOKEN'] = sessions.watcher(role).XLN_J_WATCHER_RECEIPT_TOKEN!;
      for (const [i, chain] of fixture.chains.entries()) {
        const front = traceRpc(chain.rpc);
        try {
          await exercise(chain, providers[i]!, upstreams[i]!, front, ranges[i]!, role !== 'user');
          const actions = front.calls.filter(c => c.method === 'xln_settleReceipts');
          expect(actions.map(c => c.params[0])).toEqual(role === 'user' ? ['confirm', 'confirm'] : []);
          if (role === 'mm') await retryRange(chain, providers[i]!, upstreams[i]!);
        } finally {
          front.close();
        }
      }
    }
    await stopFixtureChildren([gateway]);
    console.log('POLL_REUSE', fixture.root);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const upstream of upstreams) upstream.close();
    for (const provider of providers) provider.destroy();
    await fixture.close();
  }
}, 90_000);
