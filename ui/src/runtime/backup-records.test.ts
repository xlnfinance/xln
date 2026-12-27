import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HDNodeWallet, Wallet } from 'ethers';
import * as core from '@xln/core/runtime';
import type { XLNModule } from '@xln/core/node/api/public/runtime-module';
import { clearSignerKeys, prewarmNumericSigners } from '@xln/core/account/crypto';
import { generateLazyEntityId } from '@xln/core/entity/factory';
import type { EntityTx } from '@xln/core/types/entity-tx';
import { deriveJurisdictionSignerIndex } from '@xln/core/jurisdiction/machine/config/signer-derivation';
import { startStandaloneWatchtowerServer } from '@xln/core/node/watchtower/standalone-server';
import { createTestEntityImportRuntimeTx } from '@xln/core/qa/entity-creation-fixture';
import { createTestJReplica } from '@xln/core/__tests__/helpers/j-replica';

const stored = new Map<string, string>();
const previous = { storage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), window: Object.getOwnPropertyDescriptor(globalThis, 'window') };
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
});
// A page served by the tower asks it directly, as xln.finance does.
const page = Object.assign(new EventTarget(), { location: { href: '' } });
Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
afterAll(() => {
  for (const [key, descriptor] of [['localStorage', previous.storage], ['window', previous.window]] as const) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
beforeEach(() => stored.clear());

const TOWER = 'https://tower.example';
const HASH = `0x${'ab'.repeat(32)}`;
const load = async () => ({ ...(await import('./backup-records')), ...(await import('./recovery')) });

test('a configured tower is no backup until its receipt, and a verified file counts immediately', async () => {
  const { latestBackup, recordFileBackup, recordTowerBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  expect(latestBackup('vault')).toBeNull();
  recordTowerBackup('vault', TOWER, 7, HASH);
  expect(latestBackup('vault')).toEqual({ at: expect.any(Number), height: 7, source: 'tower' });
  expect(latestBackup('other')).toBeNull();
  recordFileBackup('other', 3);
  expect(latestBackup('other')).toEqual({ at: expect.any(Number), height: 3, source: 'file' });
});

test('a tower this wallet stopped using, and a forgotten wallet, no longer count as backed up', async () => {
  const { forgetBackups, latestBackup, recordFileBackup, recordTowerBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  recordTowerBackup('vault', TOWER, 7, HASH);
  saveRecovery('vault', { mode: 'local', towers: [TOWER] });
  expect(latestBackup('vault')).toBeNull();
  recordFileBackup('vault', 5);
  expect(latestBackup('vault')?.height).toBe(5);
  forgetBackups('vault');
  expect(latestBackup('vault')).toBeNull();
});

test('forgetBackups announces RECOVERY_CHANGED after clearing records', async () => {
  const { forgetBackups, latestBackup, RECOVERY_CHANGED, recordFileBackup } = await load();
  recordFileBackup('vault', 4);
  expect(latestBackup('vault')?.height).toBe(4);
  let events = 0;
  const onChanged = () => { events += 1; };
  page.addEventListener(RECOVERY_CHANGED, onChanged);
  try {
    forgetBackups('vault');
    expect(events).toBe(1);
    expect(latestBackup('vault')).toBeNull();
  } finally {
    page.removeEventListener(RECOVERY_CHANGED, onChanged);
  }
});

test('a download request is not a copy, and confirming an older file cannot hide a newer receipt', async () => {
  const { latestBackup, recordFileBackup, saveRecovery } = await load();
  stored.set('xln-ui-backups', JSON.stringify({ vault: { file: { height: 12, at: 1 }, towers: { [TOWER]: { height: 10, at: 2, hash: HASH } } } }));
  expect(latestBackup('vault')).toBeNull();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  recordFileBackup('vault', 7);
  expect(latestBackup('vault')).toEqual({ at: 2, height: 10, source: 'tower' });
  saveRecovery('vault', { mode: 'local', towers: [TOWER] });
  expect(latestBackup('vault')).toEqual({ at: expect.any(Number), height: 7, source: 'file' });
});

test('a right file gets its answer, also when the newer copy at the tower leaves the notice as it was', async () => {
  const { acceptBackupFile } = await import('./backup-file');
  const { useApp } = await import('./store');
  const { recordTowerBackup, saveRecovery } = await load();
  const answer = (): string | undefined => useApp.getState().toasts.at(-1)?.text;
  acceptBackupFile('vault', 7);
  expect(answer()).toBe('This backup file is good.');
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  recordTowerBackup('vault', TOWER, 9, HASH);
  acceptBackupFile('vault', 7);
  expect(answer()).toBe('This backup file is good. The tower keeps a newer copy.');
  useApp.getState().clearToasts();
});

test('at the same height the last confirmation determines the source, without exposing the tower address', async () => {
  const { latestBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  for (const at of [1, 3]) {
    const vault = { verifiedFile: { height: 9, at }, towers: { [TOWER]: { height: 9, at: 2, hash: HASH } } };
    stored.set('xln-ui-backups', JSON.stringify({ vault }));
    expect(latestBackup('vault')).toEqual({ height: 9, at: Math.max(at, 2), source: at > 2 ? 'file' : 'tower' });
  }
});

const xln = core as unknown as XLNModule;
const CHAIN = {
  name: 'Backup',
  address: 'browservm://Backup',
  chainId: 31337,
  depositoryAddress: '0x000000000000000000000000000000000000dEaD',
  entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
  accountDisputeFloorSeconds: 10,
};

/** One device with these keys. With an Account, the two Entities of the wallet sign every state of it. */
async function openDevice(seed: string, name: string, withAccount: boolean) {
  const env = core.createEmptyEnv(seed, 1);
  env.dbNamespace = `${env.runtimeId}-${name}-${process.pid}`;
  env.quietRuntimeLogs = true;
  env.state.jReplicas.set(CHAIN.name, createTestJReplica({
    name: CHAIN.name,
    chainId: CHAIN.chainId,
    contracts: {
      depository: CHAIN.depositoryAddress,
      entityRegistry: CHAIN.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  }));
  const labels = ['1', String(deriveJurisdictionSignerIndex(CHAIN.name) + 1)];
  const [owner, partner] = prewarmNumericSigners(seed, labels)
    .map(signerId => ({ signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() }));
  if (!owner || !partner) throw new Error('SIGNER_FIXTURE_MISSING');
  core.enqueueRuntimeInput(env, {
    runtimeTxs: (withAccount ? [owner, partner] : [owner]).map(({ entityId, signerId }) => createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId,
      data: {
        isProposer: true,
        config: { mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction: CHAIN },
      },
    })),
    entityInputs: [],
  });
  await core.processRuntime(env, []);
  const accountHeight = (): number => {
    const account = env.state.eReplicas.get(`${owner.entityId}:${owner.signerId}`)?.state.accounts.get(partner.entityId);
    return account && !account.pendingFrame ? account.currentHeight : 0;
  };
  const send = async (...entityTxs: EntityTx[]): Promise<void> => {
    core.enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ ...owner, entityTxs }] });
    await core.processRuntime(env, []);
  };
  /** Both sides sign the next state of the Account. */
  const sign = async (...entityTxs: EntityTx[]): Promise<void> => {
    const before = accountHeight();
    await send(...entityTxs);
    for (let step = 0; step < 24 && accountHeight() <= before; step += 1) await core.processRuntime(env, []);
    expect(accountHeight()).toBeGreaterThan(before);
  };
  if (withAccount) await sign({
    type: 'openAccount',
    data: {
      targetEntityId: partner.entityId, creditAmount: 1_000n, tokenId: 1,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    },
  });
  return {
    env,
    pay: (amount: bigint) => sign({ type: 'extendCredit', data: { counterpartyEntityId: partner.entityId, tokenId: 1, amount } }),
    idle: (label: string) => send({ type: 'profile-update', data: { profile: { entityId: owner.entityId, name: label } } }),
    close: async () => {
      await core.closeRuntimeDb(env);
      await core.closeInfraDb(env);
    },
  };
}

test('no wallet replaces a copy at a tower that is ahead of it, and the wallet that is ahead always gets through', async () => {
  const { backUpToTowers, firstBackupPending, forgetBackups, latestBackup, RECOVERY_CHANGED, recordTowerBackup, recoveryLookupKey, saveRecovery, towerFindings } = await load();
  const seed = HDNodeWallet.createRandom().mnemonic!.phrase;
  const root = mkdtempSync(join(tmpdir(), 'xln-wallet-tower-'));
  const towerPrivateKey = Wallet.createRandom().privateKey;
  const startTower = (name: string, port = 0) =>
    startStandaloneWatchtowerServer({ host: '127.0.0.1', port, towerId: name, towerPrivateKey, dbPath: join(root, `${name}.level`) });
  let tower = startTower('first');
  const { port } = tower.server;
  const url = `http://127.0.0.1:${port}`;
  page.location.href = `${url}/`;
  saveRecovery('vault', { mode: 'tower', towers: [url] });
  const backUp = async (device: Awaited<ReturnType<typeof openDevice>>) => {
    const [result] = await backUpToTowers('vault', xln, device.env, seed, [url]);
    if (!result) throw new Error('Nothing was sent to the tower.');
    return result;
  };
  const devices: Awaited<ReturnType<typeof openDevice>>[] = [];
  const open = async (name: string, withAccount: boolean) => {
    const device = await openDevice(seed, name, withAccount);
    devices.push(device);
    return device;
  };
  try {
    const used = await open('used', true);
    expect(firstBackupPending('vault')).toBe(true);
    const first = await backUp(used);
    expect(firstBackupPending('vault')).toBe(false);
    expect(first).toMatchObject({ error: null, finding: null, receipt: { height: used.env.state.height } });
    const heldHash = async () => (await tower.store.getLatest(recoveryLookupKey(xln, used.env.runtimeId!, seed)))?.bundle.bundleHash;

    // A state below its own last copy, as after a crash, does not name that copy.
    const empty = await open('empty', false);
    expect(empty.env.state.height).toBeLessThan(used.env.state.height);
    expect(await backUp(empty)).toMatchObject({ error: null, receipt: null, finding: { state: 'newer' } });

    // A device that opened the same keys as a new wallet knows no copy, and its own height grows past the used one.
    forgetBackups('vault');
    while (empty.env.state.height <= used.env.state.height) await empty.idle(`Empty ${empty.env.state.height}`);
    expect(await backUp(empty)).toMatchObject({ error: null, receipt: null, finding: { state: 'newer' } });
    expect(towerFindings('vault')).toEqual([{ state: 'newer', createdAt: expect.any(Number), url }]);
    expect(latestBackup('vault')).toBeNull();
    expect(firstBackupPending('vault')).toBe(false);
    expect(await heldHash()).toBe(first.receipt!.bundleHash);

    // The used device names a copy that the tower does not hold: an answer was lost, or the tower lost its last hour.
    recordTowerBackup('vault', url, first.receipt!.height, HASH);
    await used.pay(2_000n);
    const second = await backUp(used);
    expect(second).toMatchObject({ error: null, finding: null, receipt: { height: used.env.state.height } });
    expect(towerFindings('vault')).toEqual([]);
    expect(await heldHash()).toBe(second.receipt!.bundleHash);

    // The tower lost everything. The next backup is a first one there.
    await tower.close();
    tower = startTower('second', port);
    await used.pay(3_000n);
    expect(await backUp(used)).toMatchObject({ error: null, finding: null, receipt: { height: used.env.state.height } });

    // A silent tower changes nothing but this error.
    await tower.close();
    expect(await backUp(used)).toMatchObject({ error: expect.any(String), finding: null, receipt: null });
    expect(latestBackup('vault')).toMatchObject({ height: used.env.state.height, source: 'tower' });
    // A wallet without any copy says so then, whether the tower is silent or the copy cannot be made at all.
    const { backupStateOf } = await import('./backup-state');
    const heard = { count: 0 };
    page.addEventListener(RECOVERY_CHANGED, () => void (heard.count += 1));
    for (const [vaultId, words] of [['silent', seed], ['unreadable', 'the words of another wallet']] as const) {
      saveRecovery(vaultId, { mode: 'tower', towers: [url] });
      expect(backupStateOf(vaultId, 1).state).toBe('first');
      heard.count = 0;
      const attempt = () => backUpToTowers(vaultId, xln, used.env, words, [url]).catch(() => 'no copy');
      expect(await attempt()).toEqual(vaultId === 'silent' ? [expect.objectContaining({ error: expect.any(String) })] : 'no copy');
      await attempt();
      expect(heard.count).toBe(1);
      expect(backupStateOf(vaultId, 1).state).toBe('none');
      forgetBackups(vaultId);
      expect(backupStateOf(vaultId, 1).state).toBe('first');
    }
  } finally {
    await tower.close();
    for (const device of devices) await device.close();
    clearSignerKeys(seed);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test('a copy from before the reset at the tower is named and gives its place to the next backup', async () => {
  const { backUpToTowers, copyAtTower, recoveryLookupKey, saveRecovery } = await load();
  // Public test words: the file was written by the app of the version before.
  const seed = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  const [old] = JSON.parse(readFileSync(join(import.meta.dir, '../../../core/__tests__/fixtures/recovery/backup-before-reset.json'), 'utf8')).bundles;
  const root = mkdtempSync(join(tmpdir(), 'xln-wallet-tower-'));
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1', port: 0, towerId: 'old', towerPrivateKey: Wallet.createRandom().privateKey, dbPath: join(root, 'old.level'),
  });
  const url = `http://127.0.0.1:${tower.server.port}`;
  page.location.href = `${url}/`;
  saveRecovery('vault', { mode: 'tower', towers: [url] });
  const device = await openDevice(seed, 'after-reset', false);
  try {
    expect(device.env.runtimeId).toBe(old.runtimeId);
    const oldApp = { ...xln, encryptRuntimeRecoveryBundle: async () => old } as XLNModule;
    expect(await backUpToTowers('vault', oldApp, device.env, seed, [url])).toMatchObject([{ error: null, receipt: { bundleHash: old.bundleHash } }]);
    expect(await copyAtTower(xln, seed, url)).toMatchObject({
      state: 'before-reset', bundleHash: old.bundleHash, reason: expect.stringContaining('made before the reset'),
    });
    stored.delete('xln-ui-backups');
    expect(await backUpToTowers('vault', xln, device.env, seed, [url])).toMatchObject([{ error: null, finding: null, receipt: { height: device.env.state.height } }]);
    expect((await tower.store.getLatest(recoveryLookupKey(xln, device.env.runtimeId!, seed)))?.bundle.bundleHash).not.toBe(old.bundleHash);
    expect(await copyAtTower(xln, seed, url)).toMatchObject({ state: 'copy' });
  } finally {
    await tower.close();
    await device.close();
    clearSignerKeys(seed);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test('snapshotTip omits duplicate runtimeMachine from frames[0] while preserving outputs and restore', async () => {
  const { snapshotTip } = await load();
  const seed = HDNodeWallet.createRandom().mnemonic!.phrase;
  const device = await openDevice(seed, 'dedup-tip', true);
  let restored: Awaited<ReturnType<typeof xln.importRuntimeRecoveryRecording>> | null = null;
  try {
    device.env.runtimeConfig = {
      ...device.env.runtimeConfig,
      storage: { ...device.env.runtimeConfig?.storage, materializePeriodFrames: 1 },
    };
    await device.pay(2_000n);
    const rawTip = await xln.readPersistedFrameJournal(device.env, device.env.state.height);
    expect(rawTip?.runtimeMachine).toBeDefined();
    const bundle = await snapshotTip(xln, device.env, seed);
    expect(bundle).not.toBeNull();
    expect(bundle!.frames).toHaveLength(1);
    const tipFrame = bundle!.frames![0]!;
    expect(tipFrame.runtimeMachine).toBeUndefined();
    expect(tipFrame.height).toBe(device.env.state.height);
    expect(tipFrame.runtimeOutputsDigest).toMatch(/^0x[0-9a-f]{64}$/i);
    expect(tipFrame.runtimeOutputCount).toBe((tipFrame.runtimeOutputs ?? []).length);
    const encrypted = await xln.encryptRuntimeRecoveryBundle(bundle!, seed);
    const decrypted = await xln.decryptRuntimeRecoveryBundle(encrypted, seed);
    expect(decrypted.frames![0]!.runtimeMachine).toBeUndefined();
    expect(decrypted.frames![0]!.runtimeOutputs).toEqual(tipFrame.runtimeOutputs);
    await device.close();
    const recording = xln.buildRuntimeRecording([decrypted]);
    restored = await xln.importRuntimeRecoveryRecording(recording, seed);
    expect(restored.state.height).toBe(device.env.state.height);
    expect(restored.state.eReplicas.size).toBe(device.env.state.eReplicas.size);
    expect(restored.pendingNetworkOutputs).toEqual(tipFrame.runtimeOutputs ?? []);
    const liveAccounts = [...device.env.state.eReplicas.values()][0]!.state.accounts;
    const restoredAccounts = [...restored.state.eReplicas.values()][0]!.state.accounts;
    expect(restoredAccounts.size).toBe(liveAccounts.size);
    expect([...restoredAccounts.values()][0]!.currentHeight).toBe([...liveAccounts.values()][0]!.currentHeight);
  } finally {
    if (restored) {
      await core.closeRuntimeDb(restored);
      await core.closeInfraDb(restored);
    }
    await device.close();
    clearSignerKeys(seed);
  }
}, 60_000);
