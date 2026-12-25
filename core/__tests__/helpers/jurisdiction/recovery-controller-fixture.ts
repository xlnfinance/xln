import { ethers } from 'ethers';
import { computeCanonicalReceiptsRoot } from '../../../jurisdiction/adapter/receipt-root';
import { sealedHeader } from './sealed-header';
import { Depository__factory, EntityProvider__factory } from '../../../../jurisdictions/typechain-types';
import { createRpcWatcherController } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-controller';
import type { RpcWatcherServices } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-types';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import { createEntityProposalFixture } from '../entity-proposal-fixture';
import { createTestJReplica } from '../j-replica';
import { createJurisdictionConfig } from '../../../scenarios/harness/boot';

const hash = (n: number) => ethers.zeroPadValue(ethers.toBeHex(n), 32);
const depositoryAddress = `0x${'aa'.repeat(20)}`;
const entityProviderAddress = `0x${'bb'.repeat(20)}`;
const block41 = sealedHeader({ number: 41, parentHash: hash(40), stateRoot: hash(0) });
export const block42 = sealedHeader({ number: 42, parentHash: block41.hash, stateRoot: hash(0) });
export const fork42 = sealedHeader({ number: 42, parentHash: block41.hash, stateRoot: hash(0), extraData: '0xbb' });
const localHash = (height: number) => height === 41 ? block41.hash : height === 42 ? block42.hash : hash(height);

export const reserveEventBlock = async (entity: string) => {
  const carrier = Depository__factory.createInterface();
  const log = carrier.encodeEventLog('ReserveUpdated', [entity, 1n, 1000000n]);
  const position = { transactionHash: hash(431), transactionIndex: '0x0', blockNumber: '0x2b' };
  const receipt = {
    ...position, type: '0x2', status: '0x1', cumulativeGasUsed: '0x5208',
    logsBloom: '0x' + 'ff'.repeat(256),
    logs: [{ ...log, ...position, address: depositoryAddress, logIndex: '0x0' }],
  };
  const header = sealedHeader({
    number: 43, parentHash: block42.hash, stateRoot: hash(0),
    receiptsRoot: await computeCanonicalReceiptsRoot([receipt]), logsBloom: receipt.logsBloom,
  });
  header['transactions'] = [position.transactionHash];
  return { header, receipts: [{ ...receipt, blockHash: header.hash,
    logs: receipt.logs.map(row => ({ ...row, blockHash: header.hash })) }] };
};

export const setup = (certified: number, durable = 41) => {
  const { env, replica } = createEntityProposalFixture('recovery-controller', 1n, ['1']).createValidator('1');
  env.scenarioMode = true;
  const watcher = createTestJReplica({ name: 'recovery', chainId: 31337,
    entityProviderDeploymentBlock: 1, contracts: { depository: depositoryAddress, entityProvider: entityProviderAddress } });
  watcher.blockNumber = BigInt(durable);
  env.state.jReplicas.set(watcher.name, watcher);
  replica.state.config.jurisdiction = createJurisdictionConfig(watcher.name, depositoryAddress,
    entityProviderAddress, 'http://127.0.0.1:1', 31337);
  const jurisdictionRef = `stack:31337:${depositoryAddress}`;
  replica.state.lastFinalizedJHeight = certified;
  replica.state.jHistoryFinality = { jurisdictionRef, baseHeight: 0, finalizedThroughHeight: certified,
    tipBlockHash: localHash(certified), eventHistoryRoot: hash(0),
    proposerSignerId: replica.signerId, proposerSignature: '0x', entityHeight: 1 };
  replica.jHistory = { jurisdictionRef, scannedThroughHeight: 42, contiguousThroughHeight: 42,
    tipBlockHash: localHash(42), eventBlocks: new Map(), blockHashes: new Map([[41, localHash(41)], [42, localHash(42)]]) };
  const key = `${replica.entityId}:${replica.signerId}`;
  env.state.eReplicas.set(key, replica);
  const reads: string[] = [];
  const heights: number[] = [];
  const chain = {
    head: 42, replacement: fork42.hash, listed: false, changeFence: false,
    next: null as Awaited<ReturnType<typeof reserveEventBlock>> | null,
  };
  class FixtureProvider extends ethers.JsonRpcProvider {
    override async send(method: string, params: unknown[]): Promise<unknown> {
      reads.push(method);
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getLogs') {
        const { fromBlock, toBlock, address } = params[0] as { fromBlock: string; toBlock: string; address: string[] };
        return chain.next && address.includes(depositoryAddress) && Number(fromBlock) <= 43 && Number(toBlock) >= 43
          ? chain.next.receipts.flatMap(receipt => receipt.logs) : [];
      }
      if (method === 'eth_call') {
        if (!chain.listed) return hash(1);
        const data = (params[0] as { data: string }).data;
        const registry = depository.interface;
        return data === registry.encodeFunctionData('getTokensLength') ? hash(2)
          : registry.encodeFunctionResult('_tokens', ['0x' + '66'.repeat(20), 0n, 0n]);
      }
      if (method === 'eth_getBlockByNumber') {
        const height = Number(params[0]);
        heights.push(height);
        if (height === 43 && chain.changeFence && heights.filter(n => n === 43).length === 3)
          return sealedHeader({ number: 43, parentHash: block42.hash, stateRoot: hash(1) });
        if (height === 43 && chain.next) return chain.next.header;
        if (height === 41) return block41;
        if (height === 42) return chain.replacement === block42.hash ? block42 : fork42;
      }
      if (method === 'eth_getBlockReceipts' && chain.next && Number(params[0]) === 43) return chain.next.receipts;
      throw new Error(`UNEXPECTED_RECOVERY_READ:${method}`);
    }
  }
  const provider = new FixtureProvider(undefined, 31337, { staticNetwork: true });
  const depository = Depository__factory.connect(depositoryAddress, provider);
  const entityProvider = EntityProvider__factory.connect(entityProviderAddress, provider);
  const services: RpcWatcherServices = {
    provider, mode: 'browservm', chainId: 31337, depositoryAddress, entityProviderAddress,
    getDepository: () => depository, getEntityProvider: () => entityProvider,
    getLiveDepositoryAddress: async () => depositoryAddress,
    getLiveEntityProviderAddress: async () => entityProviderAddress,
    assertStackBindingVerified() {}, readCurrentBlockNumber: async () => chain.head,
    readSafeBlockNumber: async () => chain.head,
    readBlockHeaders: async heights => {
      reads.push('canonical');
      return heights.map(jHeight => ({
        jHeight,
        jBlockHash: jHeight === 42 ? chain.replacement :
          jHeight === 43 && chain.next ? chain.next.header.hash : localHash(jHeight),
      }));
    },
    sendAuthenticatedBatch: calls => Promise.all(calls.map(call => provider.send(call.method, call.params))),
    resolveFinalityDepth: () => 0, isTransientRpcUnavailable: isTransientRpcUnavailableError,
  };
  const controller = createRpcWatcherController(() => ({ services, close() {} }));
  return { env, replica, watcher, key, reads, heights, chain, services, controller, provider };
};
