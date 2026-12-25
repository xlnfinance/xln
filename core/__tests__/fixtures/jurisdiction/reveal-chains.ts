import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { MaxUint256, type ContractTransactionResponse, type JsonRpcProvider, type Overrides } from 'ethers';

import type { JurisdictionConfig } from '../../../entity/types';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../jurisdiction/adapter';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter/kernel/factory';
import { getJurisdictionStackId } from '../../../jurisdiction/machine/jurisdiction-stack';
import type { HashLadderReveal } from '../../../protocol/htlc/hash-ladder';
import { ladderHashForPull, revealWitness } from '../../../protocol/htlc/registry-slot';
import type { CrossJurisdictionPullLeg } from '../../../types/cross-jurisdiction';
import { spawnChain } from '../../../support/process/owned-chain';

/** What both legs of a swap share. */
type Ladder = Pick<CrossJurisdictionPullLeg, 'fullHash' | 'partialRoot'>;

/** A real local chain with the production contracts. Two of them make a cross-network swap. */
export type RevealChain = {
  process: ChildProcess; provider: JsonRpcProvider; adapter: JAdapter; rpcUrl: string; stackId: string;
};

export const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(error => {
      if (error || !address || typeof address === 'string') reject(error ?? new Error('FREE_PORT_UNAVAILABLE'));
      else resolve(address.port);
    });
  });
});

export const until = async (label: string, done: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!await done().catch(() => false)) {
    if (Date.now() > deadline) throw new Error(`TIMEOUT:${label}`);
    await Bun.sleep(100);
  }
};

/** `temporaryRoot` holds what the node writes, so the caller deletes it together with its own files. */
export const startRevealChain = async (
  chainId: number, temporaryRoot: string, nodeOptions: readonly string[] = [],
): Promise<RevealChain> => {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawnChain([
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId), '--block-gas-limit', '60000000',
    ...nodeOptions,
  ], { stdio: 'ignore', env: { ...process.env, TMPDIR: temporaryRoot } });
  const provider = createXlnJsonRpcProvider(rpcUrl, chainId);
  await until(`chain ${chainId}`, async () => Number(await provider.send('eth_chainId', [])) === chainId);
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl, privateKey: DEFAULT_PRIVATE_KEY });
  await adapter.deployStack();
  const stackId = getJurisdictionStackId({ chainId, depositoryAddress: adapter.addresses.depository });
  return { process: child, provider, adapter, rpcUrl, stackId };
};

export const closeRevealChain = async ({ process: child, provider, adapter }: RevealChain): Promise<void> => {
  await adapter.close();
  provider.destroy();
  child.kill('SIGKILL');
};

export const jurisdictionOf = ({ adapter: { chainId, addresses }, rpcUrl }: RevealChain): JurisdictionConfig => ({
  name: `Chain ${chainId}`, address: rpcUrl, chainId, blockTimeMs: 1_000,
  // An Account keeps this address in lower case, and a peer accepts no other spelling.
  depositoryAddress: addresses.depository.toLowerCase(), entityRegistryAddress: addresses.entityRegistry,
});

export const fund = ({ provider }: RevealChain, address: string, wei = 10n ** 18n): Promise<unknown> =>
  provider.send('anvil_setBalance', [address, `0x${wei.toString(16)}`]);

/** A second that none of these chains has passed, so a dispute can start at it on all of them. */
export const chainTime = async (...chains: RevealChain[]): Promise<number> => Math.max(
  Math.floor(Date.now() / 1_000),
  ...await Promise.all(chains.map(async ({ provider }) => (await provider.getBlock('latest'))!.timestamp)),
);

/** Whoever calls this is nobody special: the registry asks no signature on either chain. */
export const sendReveal = (
  { adapter }: RevealChain, { fullHash, partialRoot }: Ladder, reveal: HashLadderReveal, overrides: Overrides = {},
): Promise<ContractTransactionResponse> => {
  return adapter.depository.registerHashLadderReveal(
    { fullHash, partialRoot, witness: revealWitness(reveal) }, overrides,
  );
};

export const registerReveal = async (...reveal: Parameters<typeof sendReveal>): Promise<void> => {
  await (await sendReveal(...reveal)).wait();
};

/** The ratio that a Pull with this ladder is paid by on this chain. */
export const paidRatio = async ({ adapter }: RevealChain, ladder: Ladder): Promise<number> =>
  Number(await adapter.depository.hashLadderReveals(ladderHashForPull(ladder), MaxUint256));
