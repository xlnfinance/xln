import { spawn, type ChildProcess } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { signalProcessGroup, stopProcessGroup } from '../../../core/scripts/e2e/runners/process-group';
import { fullNodeArgs, rpcPort, type Network } from '../network';

/** False until the node answers. A node of another chain on this port is an error, not a reason to wait. */
export async function rpcReady(network: Network, index: number): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${rpcPort(network, index)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  }).catch(error => {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ECONNREFUSED' || error.code === 'ConnectionRefused')
    )
      return null;
    throw error;
  });
  if (!response) return false;
  if (!response.ok) throw new Error(`XLNC_RPC_HTTP:${response.status}`);
  const payload: unknown = await response.json();
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('result' in payload) ||
    payload.result !== toQuantity(network.chainId)
  )
    throw new Error('XLNC_RPC_CHAIN_MISMATCH');
  return true;
}

/** Own the validator processes of one disposable local network. */
export function localNodes(root: string, besu: string, network: Network) {
  const children: ChildProcess[] = [];
  let startError: Error | undefined;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      for (const child of children) if (child?.pid) signalProcessGroup(child.pid, 'SIGKILL');
      console.error(`XLNC_INTERRUPTED:${signal}`);
      process.exit(signal === 'SIGTERM' ? 143 : 130);
    });
  }

  // `replace` swaps arguments by option name: a test can start one validator with a deviating setting.
  const start = async (index: number, replace: string[] = []): Promise<void> => {
    const log = await open(join(root, `validator-${index + 1}.log`), 'a');
    try {
      const names = replace.map(arg => arg.split('=')[0]);
      const args = [...fullNodeArgs(network, root, index).filter(arg => !names.includes(arg.split('=')[0])), ...replace];
      const child = spawn(besu, args, { detached: true, stdio: ['ignore', log.fd, log.fd] });
      child.on('error', error => {
        startError = error;
      });
      children[index] = child;
    } finally {
      await log.close();
    }
  };

  const waitFor = async (predicate: () => Promise<boolean>, label: string, timeoutMs = 12000): Promise<void> => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (startError) throw startError;
      const dead = children.find(child => child && (child.exitCode !== null || child.signalCode !== null));
      if (dead) throw new Error(`XLNC_NODE_EXIT:${dead.exitCode}:${dead.signalCode}:${label}`);
      if (await predicate()) return;
      await Bun.sleep(100);
    }
    throw new Error(`XLNC_TIMEOUT:${label}:logs=${root}`);
  };

  const waitForRpc = (index: number, timeoutMs?: number): Promise<void> =>
    waitFor(() => rpcReady(network, index), `rpc-${index}`, timeoutMs);

  const stop = async (index: number): Promise<void> => {
    const child = children[index];
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await stopProcessGroup({
        pid: child.pid,
        signal: 'SIGTERM',
        termTimeoutMs: 3000,
        killTimeoutMs: 3000,
        timeoutError: 'XLNC_NODE_STOP_TIMEOUT',
      });
    }
    delete children[index];
  };

  const shutdown = async (): Promise<void> => {
    const results = await Promise.allSettled(children.map((_, index) => stop(index)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  };

  return { start, stop, waitFor, waitForRpc, shutdown, pid: (index: number) => children[index]?.pid };
}
