import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';

import { registerStructuredLogSink } from '../../../../support/logger';
import { parseFeeRpcs, startFeeWatch, type ChainFees } from '../../../../node/watchtower/fee-balance';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../../../node/watchtower/standalone-server';
import { EVM, EVM_ANSWER, eventually, evmChain, startFeeChain, TRON, TRON_ANSWER, tronChain } from './fee-chain';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const startTower = (feeRpcs: ReadonlyMap<number, string>): StandaloneWatchtowerServer => {
  const root = mkdtempSync(join(tmpdir(), 'xln-watchtower-fees-'));
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1', port: 0, dbPath: join(root, 'tower.level'), towerPrivateKey: Wallet.createRandom().privateKey, feeRpcs,
  });
  cleanups.push(async () => {
    await tower.close();
    rmSync(root, { recursive: true, force: true });
  });
  return tower;
};

type Health = { status: number; ok: boolean; fees: ChainFees[] };
const readHealth = async (tower: StandaloneWatchtowerServer): Promise<Health> => {
  const response = await fetch(`http://127.0.0.1:${tower.server.port}/api/tower/healthz`);
  return { ...await response.json() as Omit<Health, 'status'>, status: response.status };
};

test('a tower that cannot pay for one answer on every chain is red', async () => {
  const evm = evmChain(EVM_ANSWER - 1n);
  const feeRpcs = new Map([[EVM, startFeeChain(evm)], [TRON, startFeeChain(tronChain(TRON_ANSWER))]]);
  const everyChainWasRead = ({ fees }: Health): boolean => fees.every(chain => chain.answers !== null);

  const poorTower = startTower(feeRpcs);
  expect(await eventually(() => readHealth(poorTower), everyChainWasRead)).toMatchObject({
    status: 503,
    ok: false,
    fees: [
      { chainId: EVM, ok: false, answers: 0, failedReads: 0 },
      { chainId: TRON, ok: true, answers: 1, failedReads: 0 },
    ],
  });

  evm.balance = EVM_ANSWER;
  const fundedTower = startTower(feeRpcs);
  expect(await eventually(() => readHealth(fundedTower), everyChainWasRead)).toMatchObject({
    status: 200,
    ok: true,
    fees: [{ chainId: EVM, ok: true, answers: 1 }, { chainId: TRON, ok: true, answers: 1 }],
  });
});

test('three failed readings in a row turn a funded chain red, and one good reading turns it green', async () => {
  const chain = evmChain(2n * EVM_ANSWER);
  const watch = startFeeWatch(Wallet.createRandom().address, new Map([[EVM, startFeeChain(chain)]]), 1);
  cleanups.push(watch.close);
  // Nothing is known before the first reading, and unknown is not healthy.
  expect(watch.chains()).toEqual([{ chainId: EVM, ok: false, answers: null, failedReads: 0 }]);
  const green = { chainId: EVM, ok: true, answers: 2, failedReads: 0 };
  // Exactly these fields: the endpoint of an RPC can hold a key, and this state is public.
  expect(await eventually(watch.chains, ([fees]) => fees?.ok === true)).toEqual([green]);

  const failures: unknown[] = [];
  cleanups.push(registerStructuredLogSink(({ scope, message }) => {
    if (scope === 'watchtower.fees' && message === 'fees.read_failed') failures.push(message);
  }));
  chain.down = true;
  await eventually(() => {
    const [fees] = watch.chains();
    expect(fees?.ok).toBe((fees?.failedReads ?? 0) < 3);
    return fees?.failedReads ?? 0;
  }, failedReads => failedReads >= 3);
  expect(failures).toHaveLength(1);

  chain.down = false;
  expect(await eventually(watch.chains, ([fees]) => fees?.ok === true)).toEqual([green]);
});

test('fee endpoints are named by chain, and a malformed list stops the tower without repeating a key', () => {
  expect(parseFeeRpcs(undefined)).toEqual(new Map());
  expect(parseFeeRpcs('1=https://evm.example/rpc/?key=a, 728126428=https://tron.example/jsonrpc')).toEqual(
    new Map([[1, 'https://evm.example/rpc/?key=a'], [TRON, 'https://tron.example/jsonrpc']]),
  );
  for (const raw of ['https://evm.example/?key=secret', '0=https://evm.example', '1=ftp://evm.example', '1=']) {
    expect(() => parseFeeRpcs(raw)).toThrow(/^WATCHTOWER_FEE_RPCS_INVALID$/);
  }
});
