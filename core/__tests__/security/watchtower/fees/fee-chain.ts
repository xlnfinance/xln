import { afterEach } from 'bun:test';
import { ZeroAddress, ZeroHash } from 'ethers';

import { DISPUTE_GAS_CEILING } from '../../../../jurisdiction/adapter/chain-ids';
import { deserializeTaggedJson, safeStringify } from '../../../../protocol/serialization';

export const EVM = 31337;
export const TRON = 728126428;

type FeeChain = { balance: bigint; baseFee: bigint; gasPrice: bigint; down?: boolean };
// The tower offers twice the base fee plus the tip. Native TRON has one energy price and no base fee.
export const EVM_ANSWER = DISPUTE_GAS_CEILING * (2n * 100n + 5n);
export const TRON_ANSWER = DISPUTE_GAS_CEILING * 420n;
export const evmChain = (balance: bigint): FeeChain => ({ balance, baseFee: 100n, gasPrice: 105n });
export const tronChain = (balance: bigint): FeeChain => ({ balance, baseFee: 0n, gasPrice: 420n });

const servers: Array<{ stop(closeActiveConnections: boolean): unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A JSON-RPC node that answers what one fee reading asks. The test changes `chain` while it runs. */
export const startFeeChain = (chain: FeeChain): string => {
  const hex = (value: bigint): string => `0x${value.toString(16)}`;
  const answers: Record<string, () => unknown> = {
    eth_getBalance: () => hex(chain.balance),
    eth_gasPrice: () => hex(chain.gasPrice),
    eth_maxPriorityFeePerGas: () => hex(chain.gasPrice - chain.baseFee),
    eth_getBlockByNumber: () => ({
      number: '0x10', hash: ZeroHash, parentHash: ZeroHash, timestamp: '0x10', nonce: '0x0000000000000000',
      difficulty: '0x0', gasLimit: hex(30_000_000n), gasUsed: '0x0', miner: ZeroAddress, extraData: '0x',
      stateRoot: '0x', baseFeePerGas: hex(chain.baseFee), transactions: [],
    }),
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      if (chain.down) return new Response('no capacity', { status: 500 });
      const { id, method } = deserializeTaggedJson(await request.text()) as { id: number; method: string };
      const answer = answers[method];
      if (!answer) throw new Error(`UNEXPECTED_FEE_RPC:${method}`);
      return new Response(safeStringify({ jsonrpc: '2.0', id, result: answer() }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/`;
};

export const eventually = async <T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`STATE_NOT_REACHED:${safeStringify(value)}`);
    await Bun.sleep(10);
  }
};
