import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { ContractTransactionResponse, JsonRpcProvider, Overrides } from 'ethers';

import { revealPortDeadline, type RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../jurisdiction/adapter';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter/kernel/factory';
import { getJurisdictionStackId } from '../../../jurisdiction/machine/jurisdiction-stack';
import type { HashLadderReveal } from '../../../protocol/htlc/hash-ladder';
import { ladderHashForPull, revealWitness } from '../../../protocol/htlc/registry-slot';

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
export const startRevealChain = async (chainId: number, temporaryRoot: string): Promise<RevealChain> => {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawn('anvil', [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId), '--block-gas-limit', '60000000',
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

export const fund = ({ provider }: RevealChain, address: string, wei = 10n ** 18n): Promise<unknown> =>
  provider.send('anvil_setBalance', [address, `0x${wei.toString(16)}`]);

/** A second that none of these chains has passed, so a deadline counted from it is open on all of them. */
export const chainTime = async (...chains: RevealChain[]): Promise<number> => Math.max(
  Math.floor(Date.now() / 1_000),
  ...await Promise.all(chains.map(async ({ provider }) => (await provider.getBlock('latest'))!.timestamp)),
);

/** Whoever calls this is nobody special: the registry asks no signature on either chain. */
export const sendReveal = (
  { adapter, stackId }: RevealChain, order: RevealPortOrder, reveal: HashLadderReveal, overrides: Overrides = {},
): Promise<ContractTransactionResponse> => {
  const { fullHash, partialRoot } = order;
  const deadline = stackId === order.source ? order.sourceDeadline : revealPortDeadline(order);
  return adapter.depository.registerHashLadderReveal(
    { fullHash, partialRoot, deadline, witness: revealWitness(reveal) }, overrides,
  );
};

export const registerReveal = async (...reveal: Parameters<typeof sendReveal>): Promise<void> => {
  await (await sendReveal(...reveal)).wait();
};

/** The ratio that the Target Pull of this order is paid by. */
export const paidRatio = async ({ adapter }: RevealChain, order: RevealPortOrder): Promise<number> =>
  Number(await adapter.depository.hashLadderReveals(ladderHashForPull(order), revealPortDeadline(order)));
