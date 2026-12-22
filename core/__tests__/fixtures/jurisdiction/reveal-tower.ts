import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, type Overrides } from 'ethers';

import type { RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { runWatchtowerSweep } from '../../../node/watchtower/action';
import { revealWalletOf } from '../../../node/watchtower/reveal-port/wallet';
import {
  startStandaloneWatchtowerServer, type StandaloneWatchtowerOptions, type StandaloneWatchtowerServer,
} from '../../../node/watchtower/standalone-server';
import { buildHashLadderProof, revealHashLadder } from '../../../protocol/htlc/hash-ladder';
import { ladderHashForPull } from '../../../protocol/htlc/registry-slot';
import { safeStringify } from '../../../protocol/serialization';
import {
  chainTime, closeRevealChain, fund, paidRatio, registerReveal, sendReveal, startRevealChain, type RevealChain,
} from './reveal-chains';

export const towerUrl = (tower: StandaloneWatchtowerServer): string => `http://127.0.0.1:${tower.server.port}`;

/** What a user's wallet does: hands an order to a tower and reads the answer. */
export const accept = async (tower: StandaloneWatchtowerServer, order: unknown): Promise<Record<string, unknown>> => {
  const response = await fetch(`${towerUrl(tower)}/api/tower/reveal-port`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: safeStringify(order),
  });
  return await response.json() as Record<string, unknown>;
};

/** Another node of the same chain. It may wait, do something first, or lose what the chain answered. */
export const nodeOf = (
  { rpcUrl }: RevealChain, relay: (request: string, ask: () => Promise<Response>) => Promise<Response>,
) => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    const body = await request.text();
    return relay(body, () => fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body }));
  } });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
};

/** Real contracts on real chains and the tower service that runs in production. The tests sweep by hand, at the hour they choose. */
export const openRevealStand = async (chainIds: readonly number[]) => {
  const root = mkdtempSync(join(tmpdir(), 'xln-reveal-port-'));
  const recordPath = join(root, 'jurisdictions.json');
  const previousRecordPath = process.env['XLN_JURISDICTIONS_PATH'];
  const towerWallet = Wallet.createRandom();
  const revealWallet = revealWalletOf(towerWallet).address;
  const towers: StandaloneWatchtowerServer[] = [];
  const chains = await Promise.all(chainIds.map(chainId => startRevealChain(chainId, root)));
  const rpcUrls = chains.map(({ rpcUrl }) => rpcUrl);
  const chainOf = (stackId: string): RevealChain => chains.find(chain => chain.stackId === stackId)!;
  process.env['XLN_JURISDICTIONS_PATH'] = recordPath;

  type ServedStack = Pick<RevealChain, 'rpcUrl'> & { adapter: Pick<RevealChain['adapter'], 'addresses' | 'chainId'> };
  /** The stacks that this tower serves. */
  const writeRecord = (served: readonly ServedStack[]): void => writeFileSync(recordPath, safeStringify({
    version: '1',
    lastUpdated: '2026-12-22T00:00:00.000Z',
    jurisdictions: Object.fromEntries(served.map(({ adapter, rpcUrl }) => [`chain-${adapter.chainId}`, {
      name: `Chain ${adapter.chainId}`, chainId: adapter.chainId, blockTimeMs: 1_000, rpc: rpcUrl, explorer: '',
      currency: 'ETH', status: 'active',
      contracts: { depository: adapter.addresses.depository, entityRegistry: adapter.addresses.entityRegistry },
    }])),
    defaults: { timeout: 30_000, retryAttempts: 3, gasLimit: 1_000_000 },
  }));

  return {
    root, chains, towerWallet, revealWallet, writeRecord,
    /** Every test begins with one ETH in the reveal wallet and all stacks served. */
    reset: async (): Promise<void> => {
      writeRecord(chains);
      await Promise.all(chains.map(chain => fund(chain, revealWallet)));
    },
    startTower: (options: Partial<StandaloneWatchtowerOptions> = {}): StandaloneWatchtowerServer => {
      const tower = startStandaloneWatchtowerServer({
        host: '127.0.0.1', port: 0, towerId: 'reveal-port', dbPath: join(root, `tower-${towers.length}`),
        towerPrivateKey: towerWallet.privateKey, enableLastResortAgent: true, sweepIntervalMs: 3_600_000,
        allowedRpcUrls: rpcUrls, ...options,
      });
      towers.push(tower);
      return tower;
    },
    sweepAt: (tower: StandaloneWatchtowerServer, seconds: number, allowedRpcUrls = rpcUrls, rpcTimeoutMs = 10_000) =>
      runWatchtowerSweep(tower.store, {
        towerPrivateKey: towerWallet.privateKey, allowedRpcUrls, rpcTimeoutMs, now: () => seconds * 1_000,
      }),
    /** One cross-network swap: the ladder that its hub knows and the order that its user sends. */
    makeSwap: async (seed: string, { closesIn = 600, from = chains[0]!, to = chains[1]! } = {}) => {
      const ladder = buildHashLadderProof(`reveal-port:${seed}`);
      const order: RevealPortOrder = {
        fullHash: ladder.fullHash, partialRoot: ladder.partialRoot,
        sourceDeadline: await chainTime(...chains) + closesIn, source: from.stackId, target: to.stackId,
      };
      return {
        order,
        reveal: (chain: RevealChain, fillRatio: number, overrides: Overrides = {}) =>
          registerReveal(chain, order, revealHashLadder(ladder, fillRatio), overrides),
        /** The same without waiting for a block. */
        send: (chain: RevealChain, fillRatio: number, overrides: Overrides = {}) =>
          sendReveal(chain, order, revealHashLadder(ladder, fillRatio), overrides),
        paidRatio: () => paidRatio(to, order),
        /** What the hub took on Source. */
        takenRatio: async () => Number(await chainOf(order.source).adapter.depository.hashLadderReveals(
          ladderHashForPull(order), order.sourceDeadline,
        )),
      };
    },
    close: async (): Promise<void> => {
      if (previousRecordPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
      else process.env['XLN_JURISDICTIONS_PATH'] = previousRecordPath;
      await Promise.all(towers.map(tower => tower.close()));
      await Promise.all(chains.map(closeRevealChain));
      rmSync(root, { recursive: true, force: true });
    },
  };
};

export type RevealStand = Awaited<ReturnType<typeof openRevealStand>>;
