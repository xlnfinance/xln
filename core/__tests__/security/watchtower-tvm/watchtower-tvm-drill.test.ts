import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet, ZeroHash } from 'ethers';

import { buildSingleSignerHanko } from '../../../hanko/batch';
import { TronSigner } from '../../../jurisdiction/adapter/operations/tron-signer';
import { startStandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import { createWatchtowerSigner } from '../../../node/watchtower/submission-support';
import { safeStringify } from '../../../protocol/serialization';
import {
  buildDrillAppointment,
  deriveDrillParties,
  disputeProofHash,
  drillProofBody,
  FINAL_NONCE,
  LAST_RESORT_WINDOW_SECONDS,
  ownerAuthorizationHanko,
  proofBodyHash,
} from '../../../../scripts/tron/flows/watchtower-appointment';
import {
  assertAccountNeverActivated,
  chainSeconds,
  normalizeTronTxid,
  readSolidifiedTransaction,
  verifyTronTransactionInfo,
} from '../../../../scripts/tron/flows/watchtower-evidence';

const NATIVE_CHAIN_ID = 2414086651; // genesis block hash 0x8fe409fb of the local java-tron stand
const RPC = 'http://127.0.0.1:18545/jsonrpc';
const DEPOSITORY = `0x${'75'.repeat(20)}`;
const TXID = 'ab'.repeat(32);
const success = { id: TXID, blockNumber: 42, receipt: { result: 'SUCCESS', energy_usage_total: 910_000 } };

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

test('drill identities are deterministic, synthetic, and the watched wallet is always the Left entity', () => {
  const first = deriveDrillParties();
  expect(safeStringify(deriveDrillParties())).toBe(safeStringify(first));
  expect(BigInt(first.watched.entityId) < BigInt(first.counterparty.entityId)).toBe(true);
  expect(new Set([first.watched.address, first.counterparty.address, first.towerAddress]).size).toBe(3);
});

test('the production tower accepts the drill appointment for the self-hosted TVM chain', async () => {
  const parties = deriveDrillParties();
  const finalBody = drillProofBody([0n], 1n);
  const finalHash = disputeProofHash({
    chainId: NATIVE_CHAIN_ID, depository: DEPOSITORY, accountKey: '0x1234', nonce: FINAL_NONCE, proposerIsLeft: false,
    bodyHash: proofBodyHash(finalBody),
  });
  const { appointment, lookupKey } = await buildDrillAppointment({
    chainId: NATIVE_CHAIN_ID,
    rpcUrl: RPC,
    depository: DEPOSITORY,
    parties,
    finalBody,
    finalSignature: buildSingleSignerHanko(parties.counterparty.entityId, finalHash, parties.counterparty.privateKey),
    ownerAuthorizationHanko: ownerAuthorizationHanko(parties, ZeroHash),
    runtimeSeed: 'fixture',
  });
  const dir = await mkdtemp(join(tmpdir(), 'xln-tvm-drill-'));
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1', port: 0, towerId: 'fixture', dbPath: join(dir, 'tower.level'),
    towerPrivateKey: parties.towerKey, maxStoredBytesPerLookupKey: 64 * 1024,
    enableOperatorApi: true, enableLastResortAgent: false, allowedRpcUrls: [RPC],
  });
  try {
    const upload = await fetch(`http://127.0.0.1:${tower.server.port}/api/tower/appointment`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: safeStringify(appointment),
    });
    expect(upload.ok, await upload.clone().text()).toBe(true);
    const stored = (await tower.store.listLatestLastResortAppointments()).find(row => row.lookupKey === lookupKey);
    expect(stored?.lastResortPayload.watch.chainId).toBe(NATIVE_CHAIN_ID);
    expect(stored?.lastResortPayload.lastResortWindowSeconds).toBe(LAST_RESORT_WINDOW_SECONDS);
  } finally {
    await tower.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('operator environment alone selects TronSigner for the native chain, exactly as the standalone tower runs it', async () => {
  const wallet = new Wallet(deriveDrillParties().towerKey);
  const provider = new JsonRpcProvider(RPC, NATIVE_CHAIN_ID, { staticNetwork: true });
  const params = { chainId: NATIVE_CHAIN_ID, rpcUrl: RPC, provider, towerWallet: wallet };
  const previous = process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'];
  try {
    delete process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'];
    expect(await createWatchtowerSigner(params)).toBeInstanceOf(Wallet);
    process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'] = String(NATIVE_CHAIN_ID);
    expect(await createWatchtowerSigner(params)).toBeInstanceOf(TronSigner);
  } finally {
    if (previous === undefined) delete process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'];
    else process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'] = previous;
    provider.destroy();
  }
});

test('only an exact SUCCESS receipt in a block is accepted as chain evidence', () => {
  expect(verifyTronTransactionInfo(success, `0x${TXID}`)).toEqual({ txid: TXID, blockNumber: 42, result: 'SUCCESS', energyUsageTotal: 910_000 });
  expect(() => verifyTronTransactionInfo({}, TXID)).toThrow('NATIVE_WATCHTOWER_RECEIPT_MISSING');
  expect(() => verifyTronTransactionInfo({ ...success, id: 'cd'.repeat(32) }, TXID)).toThrow('NATIVE_WATCHTOWER_RECEIPT_MISSING');
  expect(() => verifyTronTransactionInfo({ ...success, result: 'FAILED', resMessage: '52455645525420' }, TXID)).toThrow('RECEIPT_FAILED');
  expect(() => verifyTronTransactionInfo({ ...success, receipt: { result: 'REVERT' } }, TXID)).toThrow('RECEIPT_NOT_SUCCESS:' + TXID + ':REVERT');
  expect(() => verifyTronTransactionInfo({ id: TXID, receipt: { result: 'SUCCESS' } }, TXID)).toThrow('RECEIPT_BLOCK_MISSING');
  expect(() => normalizeTronTxid('0x1234')).toThrow('NATIVE_WATCHTOWER_TXID_INVALID');
});

test('solidified reads use the solidity node and an offline owner must have no TVM account', async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    return jsonResponse(url.endsWith('gettransactioninfobyid') ? success : {});
  };
  await expect(readSolidifiedTransaction('http://solid', TXID, fetchImpl)).resolves.toMatchObject({ blockNumber: 42 });
  await expect(assertAccountNeverActivated('http://solid', `41${'12'.repeat(20)}`, fetchImpl)).resolves.toBeUndefined();
  expect(calls).toEqual(['http://solid/walletsolidity/gettransactioninfobyid', 'http://solid/walletsolidity/getaccount']);
  await expect(
    assertAccountNeverActivated('http://solid', `41${'12'.repeat(20)}`, async () => jsonResponse({ balance: 1 })),
  ).rejects.toThrow('NATIVE_WATCHTOWER_OFFLINE_OWNER_ACTIVATED');
  await expect(assertAccountNeverActivated('http://solid', '0x12', fetchImpl)).rejects.toThrow('NATIVE_WATCHTOWER_ADDRESS_INVALID');
});

test('block time is normalized to EVM seconds from either node API', () => {
  expect(chainSeconds('0x6571c5d8')).toBe(1_701_955_032n);
  expect(chainSeconds(1_796_889_303_000)).toBe(1_796_889_303n);
});

test('native-stand exposes the drill as official phases on a fresh path with a restore re-check', async () => {
  const stand = await readFile(join(import.meta.dir, '../../../../scripts/tron/native-stand.ts'), 'utf8');
  expect(stand).toContain("standArguments.includes('--watchtower')");
  expect(stand).toContain("'--restore'");
  expect(stand).toContain('NATIVE_WATCHTOWER_FAILED');
  const flow = await readFile(join(import.meta.dir, '../../../../scripts/tron/flows/watchtower.ts'), 'utf8');
  expect(flow).toContain('NATIVE_WATCHTOWER_ALREADY_RAN:use_a_fresh_stand_path');
  expect(flow).toContain("process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'] = String(stand.chainId)");
  expect(flow).toContain('assertAccountNeverActivated');
});
