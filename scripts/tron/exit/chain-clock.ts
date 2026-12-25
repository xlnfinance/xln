import { strict as assert } from 'node:assert';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JsonRpcProvider } from 'ethers';

/**
 * One time for a whole private stand: the TRON node, the EVM node and the Runtimes in the calling process.
 *
 * A dispute lasts days, so a run moves the time instead of waiting. The shift is stored beside the ledger, because a
 * node that starts again with an earlier time than its last block produces nothing. Every later phase on the same stand
 * therefore keeps it.
 */
const SHIFT_BYTES = 8;
const clockFile = (stand: string): string => `${stand}/chain-clock`;
const realNow = Date.now.bind(Date);

const secondsBytes = (seconds: number): Buffer => {
  const bytes = Buffer.alloc(SHIFT_BYTES);
  bytes.writeBigInt64LE(BigInt(seconds));
  return bytes;
};

export const readClockShiftSeconds = (stand: string): number =>
  existsSync(clockFile(stand)) ? Number(readFileSync(clockFile(stand)).readBigInt64LE()) : 0;

/** Builds the clock library and returns what the TRON node needs in its environment to read the shifted time. */
export const prepareNodeClock = async (stand: string): Promise<Record<string, string>> => {
  if (!existsSync(clockFile(stand))) writeFileSync(clockFile(stand), secondsBytes(0));
  const library = `${stand}/chain-clock.${process.platform === 'darwin' ? 'dylib' : 'so'}`;
  const compiler = Bun.spawn(
    ['cc', '-O2', '-shared', '-fPIC', '-o', library, resolve(import.meta.dir, 'chain-clock.c')],
    { stdout: 'inherit', stderr: 'inherit' },
  );
  if ((await compiler.exited) !== 0) throw new Error('NATIVE_TRON_CLOCK_BUILD_FAILED');
  return {
    XLN_CHAIN_CLOCK: clockFile(stand),
    [process.platform === 'darwin' ? 'DYLD_INSERT_LIBRARIES' : 'LD_PRELOAD']: library,
  };
};

const tronHeadSeconds = async (solidityHost: string): Promise<number> => {
  const block = await fetch(`${solidityHost}/walletsolidity/getnowblock`, {
    method: 'POST',
    signal: AbortSignal.timeout(5_000),
  }).then(response => response.json());
  return Math.floor(Number(block.block_header.raw_data.timestamp) / 1_000);
};

const moveEvmChain = async (provider: JsonRpcProvider): Promise<void> => {
  // A node that was just started mines first: only a new block shows its own time.
  await provider.send('evm_mine', []);
  const head = await provider.send('eth_getBlockByNumber', ['latest', false]);
  const missing = Math.floor(Date.now() / 1_000) - Number(head.timestamp);
  if (missing <= 0) return;
  await provider.send('evm_increaseTime', [missing]);
  await provider.send('evm_mine', []);
};

type ChainClock = Readonly<{
  /** Moves every clock of the stand to that second, and returns when its chains have a block after it. */
  advanceTo: (unixSeconds: number) => Promise<void>;
  close: () => void;
}>;

/** Puts this process and the EVM nodes on the time of the stand. */
export const openChainClock = async (
  stand: string,
  solidityHost: string | null,
  evmNodes: readonly JsonRpcProvider[] = [],
): Promise<ChainClock> => {
  let shift = readClockShiftSeconds(stand);
  const file = openSync(clockFile(stand), 'r+');
  Date.now = () => realNow() + shift * 1_000;
  for (const node of evmNodes) await moveEvmChain(node);
  return {
    advanceTo: async unixSeconds => {
      const step = unixSeconds - Math.floor(Date.now() / 1_000);
      assert(Number.isSafeInteger(step) && step > 0, `CHAIN_CLOCK_ONLY_MOVES_FORWARD:${step}`);
      // The node maps this file, so it is changed in place and never replaced.
      assert.equal(writeSync(file, secondsBytes(shift + step), 0, SHIFT_BYTES, 0), SHIFT_BYTES);
      shift += step;
      for (const node of evmNodes) await moveEvmChain(node);
      const deadline = realNow() + 60_000;
      while (solidityHost && (await tronHeadSeconds(solidityHost)) < unixSeconds) {
        if (realNow() > deadline) throw new Error(`CHAIN_CLOCK_TRON_STOPPED:${unixSeconds}`);
        await Bun.sleep(500);
      }
      console.log('CHAIN_CLOCK_MOVED', step);
    },
    close: () => {
      closeSync(file);
      Date.now = realNow;
    },
  };
};
