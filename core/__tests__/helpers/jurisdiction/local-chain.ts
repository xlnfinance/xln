import type { ChildProcess } from 'node:child_process';

import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import { spawnChain } from '../../../support/process/owned-chain';
import { reservePort } from '../process/free-port';

const READY_ATTEMPTS = 100;
const READY_POLL_MS = 50;

/** A silent local Anvil that already answers. The caller owns `process` and stops it with SIGKILL. */
export const startLocalChain = async (
  chainId: number,
  extraArgs: readonly string[] = [],
): Promise<{ process: ChildProcess; rpcUrl: string }> => {
  const port = await reservePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawnChain([
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId),
    '--block-gas-limit', '60000000', '--silent', ...extraArgs,
  ], { stdio: 'ignore' });
  const probe = createXlnJsonRpcProvider(rpcUrl);
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await probe.getBlockNumber();
        break;
      } catch (error) {
        if (attempt > READY_ATTEMPTS) throw error;
        await Bun.sleep(READY_POLL_MS);
      }
    }
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    await probe.destroy();
  }
  return { process: child, rpcUrl };
};
