import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TronWeb } from 'tronweb';

import { safeStringify } from '../../../protocol/serialization';
import { deriveDrillParties } from '../../../../scripts/tron/flows/watchtower-appointment';
import {
  assertSyntheticRecipient,
  LOCAL_STAND,
  loadVerifiedStand,
  type StandDeps,
} from '../../../../scripts/tron/flows/watchtower-stand-guard';

const STAND_SIGNER = TronWeb.address.fromPrivateKey('1'.padStart(64, '0')) as string;
const CHAIN_ID = 2414086651;
const CONTRACTS = {
  account: `0x${'a1'.repeat(20)}`,
  depository: `0x${'b2'.repeat(20)}`,
  entityRegistry: `0x${'c3'.repeat(20)}`,
  clauseEvaluator: `0x${'d4'.repeat(20)}`,
};
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

type GraphOverrides = Readonly<{ chain?: Record<string, unknown>; chainId?: number; bootChainId?: string; signer?: string }>;
const writeStand = async (overrides: GraphOverrides = {}): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'xln-stand-guard-'));
  roots.push(dir);
  const chainId = overrides.chainId ?? CHAIN_ID;
  await writeFile(join(dir, 'graph.json'), safeStringify({
    chainId,
    entityRegistryDeploymentBlock: 3,
    contracts: CONTRACTS,
    chain: {
      defaultRpc: LOCAL_STAND.rpc,
      defaultFullHost: LOCAL_STAND.fullHost,
      defaultSolidityHost: LOCAL_STAND.solidityHost,
      ...overrides.chain,
    },
  }));
  await writeFile(join(dir, 'token.json'), safeStringify({ evm: `0x${'e5'.repeat(20)}` }));
  await writeFile(join(dir, 'boot.json'), safeStringify({
    kind: 'NATIVE_TRON_BOOT',
    chainId: overrides.bootChainId ?? `0x${chainId.toString(16)}`,
    signer: overrides.signer ?? STAND_SIGNER,
  }));
  return dir;
};

const spies = (live: string = `0x${CHAIN_ID.toString(16)}`) => {
  const calls = { chainId: 0, stack: 0 };
  const deps: StandDeps = {
    readChainId: async () => { calls.chainId += 1; return live; },
    verifyStack: async () => { calls.stack += 1; },
  };
  return { calls, deps };
};

test('the exact local private stand is accepted and the result carries only the pinned loopback endpoints', async () => {
  const { calls, deps } = spies();
  const stand = await loadVerifiedStand(await writeStand(), deps);
  expect(stand).toMatchObject({ chainId: CHAIN_ID, rpc: LOCAL_STAND.rpc, fullHost: LOCAL_STAND.fullHost, solidityHost: LOCAL_STAND.solidityHost });
  expect(calls).toEqual({ chainId: 1, stack: 1 });
});

test('a foreign Nile graph is refused before any network call, funding or signing', async () => {
  const { calls, deps } = spies('0xcd8f2a5c');
  const nile = await writeStand({
    chainId: 3448148188,
    chain: {
      defaultRpc: 'https://nile.trongrid.io/jsonrpc',
      defaultFullHost: 'https://nile.trongrid.io',
      defaultSolidityHost: 'https://nile.trongrid.io',
    },
  });
  await expect(loadVerifiedStand(nile, deps)).rejects.toThrow('NATIVE_WATCHTOWER_GRAPH_ENDPOINT_FORBIDDEN:defaultRpc');
  expect(calls).toEqual({ chainId: 0, stack: 0 });
});

test('only the exact three loopback strings pass; look-alike hosts, ports, schemes and credentials never do', async () => {
  const wrong: Array<[string, string]> = [
    ['defaultRpc', 'http://localhost:18545/jsonrpc'],
    ['defaultRpc', 'http://127.0.0.1:18545/jsonrpc/'],
    ['defaultRpc', 'http://127.0.0.1:8545'],
    ['defaultRpc', 'http://127.0.0.1:18545@evil.example/jsonrpc'],
    ['defaultRpc', 'https://127.0.0.1:18545/jsonrpc'],
    ['defaultFullHost', 'http://127.0.0.1:19090/'],
    ['defaultFullHost', 'https://api.trongrid.io'],
    ['defaultSolidityHost', 'http://0.0.0.0:19091'],
    ['defaultSolidityHost', 'http://127.0.0.1:19091.evil.example'],
  ];
  for (const [field, value] of wrong) {
    const { calls, deps } = spies();
    await expect(loadVerifiedStand(await writeStand({ chain: { [field]: value } }), deps)).rejects.toThrow(
      `NATIVE_WATCHTOWER_GRAPH_ENDPOINT_FORBIDDEN:${field}`,
    );
    expect(calls).toEqual({ chainId: 0, stack: 0 });
  }
});

test('a graph naming any public, valueless or simulated chain is refused even with loopback endpoints', async () => {
  for (const chainId of [1, 728126428, 3448148188, 11155111, 84532, 31337, 31338]) {
    const { calls, deps } = spies(`0x${chainId.toString(16)}`);
    await expect(loadVerifiedStand(await writeStand({ chainId }), deps)).rejects.toThrow(`NATIVE_WATCHTOWER_GRAPH_CHAIN_FORBIDDEN:${chainId}`);
    expect(calls).toEqual({ chainId: 0, stack: 0 });
  }
});

test('the live node, graph and stand boot record must agree on one chain id and the public stand signer', async () => {
  const live = spies('0x1');
  await expect(loadVerifiedStand(await writeStand(), live.deps)).rejects.toThrow('NATIVE_WATCHTOWER_STAND_CHAIN_MISMATCH:live');
  expect(live.calls.stack).toBe(0);
  await expect(loadVerifiedStand(await writeStand({ bootChainId: '0x1234' }), spies().deps)).rejects.toThrow('NATIVE_WATCHTOWER_STAND_CHAIN_MISMATCH:boot');
  await expect(loadVerifiedStand(await writeStand({ signer: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf' }), spies().deps)).rejects.toThrow('NATIVE_WATCHTOWER_STAND_SIGNER_MISMATCH');
});

test('contracts must be canonical on the live chain and well formed in the graph', async () => {
  const rejecting: StandDeps = {
    readChainId: async () => `0x${CHAIN_ID.toString(16)}`,
    verifyStack: async () => { throw new Error('NATIVE_WATCHTOWER_CODE_MISMATCH:depository'); },
  };
  await expect(loadVerifiedStand(await writeStand(), rejecting)).rejects.toThrow('NATIVE_WATCHTOWER_CODE_MISMATCH:depository');
  const dir = await writeStand();
  await writeFile(join(dir, 'graph.json'), safeStringify({
    chainId: CHAIN_ID, entityRegistryDeploymentBlock: 1, contracts: { ...CONTRACTS, depository: '0x12' },
    chain: { defaultRpc: LOCAL_STAND.rpc, defaultFullHost: LOCAL_STAND.fullHost, defaultSolidityHost: LOCAL_STAND.solidityHost },
  }));
  await expect(loadVerifiedStand(dir, spies().deps)).rejects.toThrow('NATIVE_WATCHTOWER_STAND_INPUT_INVALID:contract:depository');
});

test('funds can only reach an address this drill derived', () => {
  const { towerAddress, watched } = deriveDrillParties();
  expect(() => assertSyntheticRecipient('tower', towerAddress.toUpperCase().replace('0X', '0x'), [towerAddress])).not.toThrow();
  for (const real of [watched.address, `0x${'11'.repeat(20)}`, '0x0000000000000000000000000000000000000000']) {
    expect(() => assertSyntheticRecipient('tower', real, [towerAddress])).toThrow('NATIVE_WATCHTOWER_RECIPIENT_FORBIDDEN:tower');
  }
});

test('the real flow exits on a false target before it touches the target, funds anything or creates state', async () => {
  const hits: string[] = [];
  const canary = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => { hits.push(request.url); return Response.json({ result: `0x${CHAIN_ID.toString(16)}` }); } });
  try {
    const url = `http://127.0.0.1:${canary.port}`;
    const dir = await writeStand({ chain: { defaultRpc: `${url}/jsonrpc`, defaultFullHost: url, defaultSolidityHost: url } });
    const run = Bun.spawn(['bun', 'scripts/tron/flows/watchtower.ts'], {
      cwd: join(import.meta.dir, '../../../..'),
      env: { ...process.env, XLN_TRON_STAND_PATH: dir },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [text, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
    expect(code).not.toBe(0);
    expect(text).toContain('NATIVE_WATCHTOWER_GRAPH_ENDPOINT_FORBIDDEN:defaultRpc');
    expect(hits).toEqual([]);
    expect(existsSync(join(dir, 'watchtower'))).toBe(false);
  } finally {
    await canary.stop(true);
  }
}, 60_000);

test('in the flow the stand proof precedes every adapter, funding, signing and filesystem action', async () => {
  const flow = await readFile(join(import.meta.dir, '../../../../scripts/tron/flows/watchtower.ts'), 'utf8');
  const proof = flow.indexOf('await loadVerifiedStand(data)');
  expect(proof).toBeGreaterThan(0);
  for (const later of ['await mkdir(', 'await openAdapter()', 'new TronWeb(', 'sendTransaction(', 'startTower()']) {
    expect(flow.indexOf(later), later).toBeGreaterThan(proof);
  }
  expect(flow.indexOf("assertSyntheticRecipient('tower-funding'")).toBeLessThan(flow.indexOf('sendTransaction('));
  expect(flow).not.toContain('graph.chain');
  expect(flow).not.toContain('defaultRpc');
  expect(flow).not.toMatch(/trongrid|nile|api\.trongrid/i);
});
