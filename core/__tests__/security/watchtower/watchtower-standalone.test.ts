import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { enforceApiBodyLimit, WATCHTOWER_PROXY_BODY_MAX_BYTES } from '../../../node/api/server/http-body-limit';
import { handleWatchtowerProxy } from '../../../node/api/server/rpc/watchtower-proxy';
import { Wallet, ZeroHash, hexlify, keccak256, toUtf8Bytes } from 'ethers';

import { deriveSignerKeySync } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime, readPersistedFrameJournal } from '../../../runtime.ts';
import { buildRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle';
import {
  buildTowerAppointmentOwnerMessage,
  decryptRuntimeRecoveryBundle,
  encryptRuntimeRecoveryBundle,
  encryptTowerPayloadForWatchSeed,
} from '../../../node/storage/recovery/bundle/crypto';
import { serializeTaggedJson, safeStringify } from '../../../protocol/serialization';
import type { JurisdictionConfig, TowerAppointmentV1 } from '../../../node/api/public/runtime-module';
import { normalizeRecoveryTowerConfigs } from '../../../node/storage/recovery/discovery/types';
import { createWatchtowerStore } from '../../../node/watchtower/store';
import { decodeStoredLookupDoc } from '../../../node/watchtower/store/decode';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import { createTestJReplica } from '../../helpers/j-replica';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';

const addr = (byte: string): string => `0x${byte.repeat(20)}`;
const servers: StandaloneWatchtowerServer[] = [];

test('watchtower disk decoder rejects partial lookup records instead of defaulting fields', () => {
  const partial = serializeTaggedJson({
    lookupKey: `0x${'11'.repeat(32)}`,
    runtimeId: addr('22'),
    updatedAt: 0,
    receipts: [],
  });
  expect(() => decodeStoredLookupDoc(partial)).toThrow(
    'TOWER_STORED_LOOKUP_FIELDS_INVALID:missing=bundles:extra=none',
  );
});

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
});

const installJurisdiction = (env: ReturnType<typeof createEmptyEnv>): JurisdictionConfig => {
  const jurisdiction: JurisdictionConfig = {
    name: 'TowerHTTP',
    address: 'rpc://tower-http',
    chainId: 31337,
    depositoryAddress: addr('11'),
    entityRegistryAddress: addr('12'),
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name,
    rpcs: [jurisdiction.address],
    chainId: jurisdiction.chainId,
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: addr('13'),
      clauseEvaluator: addr('14'),
    },
  }));
  return jurisdiction;
};

const createRuntimeAppointment = async (runtimeSeed = 'watchtower-http-seed', label = 'Watchtower HTTP') => {
  const env = createEmptyEnv(runtimeSeed);
  const runtimeId = env.runtimeId!;
  const wallet = new Wallet(hexlify(deriveSignerKeySync(runtimeSeed, '1')));
  env.dbNamespace = `${runtimeId}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  env.quietRuntimeLogs = true;
  const jurisdiction = installJurisdiction(env);
  const entityId = generateLazyEntityId([runtimeId], 1n, env).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId: runtimeId,
      data: {
        config: {
          mode: 'proposer-based',
          threshold: 1n,
          validators: [runtimeId],
          shares: { [runtimeId]: 1n },
          jurisdiction,
        },
        isProposer: true,
        profileName: 'Watchtower HTTP',
      },
    })],
    entityInputs: [],
  });
  await processRuntime(env);
  const frame = env.state.height > 0 ? await readPersistedFrameJournal(env, env.state.height) : null;
  if (env.state.height > 0 && !frame) throw new Error('WATCHTOWER_HTTP_TIP_JOURNAL_MISSING');
  const bundle = buildRuntimeRecoveryBundle(env, {
    meta: { label },
    frames: frame ? [frame] : [],
    signers: [{
      index: 0,
      derivationIndex: 0,
      address: runtimeId,
      name: 'Signer 1',
      entityId,
      jurisdiction: jurisdiction.name,
    }],
  });
  const encrypted = await encryptRuntimeRecoveryBundle(bundle, runtimeSeed);
  const signedAt = Date.now();
  const signature = await wallet.signMessage(
    buildTowerAppointmentOwnerMessage(
      runtimeId,
      'blind_backup',
      encrypted.lookupKey,
      0,
      encrypted,
      signedAt,
      undefined,
      ZeroHash,
    ),
  );
  const appointment: TowerAppointmentV1 = {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'blind_backup',
    lookupKey: encrypted.lookupKey,
    slot: 0,
    bundle: encrypted,
    replaces: ZeroHash,
    ownerProof: {
      runtimeId,
      signedAt,
      signature,
    },
  };
  return { appointment, encrypted, wallet };
};

/** A self-signed delayed appointment: anyone can produce one, so ingress must refuse what the sweep refuses. */
const signedLastResortAppointment = async (
  overrides: Record<string, unknown>,
  watchOverrides: Record<string, unknown> = {},
) => {
  const runtimeWallet = Wallet.createRandom();
  const runtimeId = runtimeWallet.address.toLowerCase();
  const lookupKey = keccak256(toUtf8Bytes(`tower:ingress:${runtimeId}`));
  const lastResortPayload = {
    triggerHint: 'chain:31337:acct:ingress',
    encryptedRemedy: await encryptTowerPayloadForWatchSeed('{}', `0x${'ee'.repeat(32)}`),
    actionKind: 'counter_dispute_only' as const,
    watch: {
      rpcUrl: 'http://127.0.0.1:8545/',
      chainId: 31337,
      depositoryAddress: addr('11'),
      watchedEntityId: `0x${'aa'.repeat(32)}`,
      counterentity: `0x${'bb'.repeat(32)}`,
      ...watchOverrides,
    },
    appointmentSequence: 1,
    proofNonce: 1,
    proofBodyHash: keccak256(toUtf8Bytes('proof-body')),
    responseMode: 'last_resort' as const,
    lastResortWindowSeconds: 8,
    ...overrides,
  } as unknown as NonNullable<TowerAppointmentV1['lastResortPayload']>;
  const bundle = {
    version: 1 as const,
    runtimeId,
    lookupKey,
    height: 3,
    createdAt: 123_456,
    bundleHash: keccak256(toUtf8Bytes(`bundle:${runtimeId}`)),
    iv: '0x1234',
    ciphertext: '0xabcd',
  };
  const signedAt = Date.now();
  const signature = await runtimeWallet.signMessage(buildTowerAppointmentOwnerMessage(
    runtimeId, 'delayed_last_resort', lookupKey, 0, bundle, signedAt, lastResortPayload,
  ));
  return {
    type: 'tower_appointment', version: 1, towerMode: 'delayed_last_resort', lookupKey, slot: 0, bundle,
    lastResortPayload, ownerProof: { runtimeId, signedAt, signature },
  };
};

describe('standalone watchtower service', () => {
  test('a sweeping tower refuses at upload what every later sweep would refuse', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-ingress-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-ingress-test',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: Wallet.createRandom().privateKey,
      enableLastResortAgent: true,
      allowAnyDepositoryDev: true,
      sweepIntervalMs: 60_000,
      allowedRpcUrls: ['http://127.0.0.1:8545/'],
    });
    servers.push(server);
    const put = async (appointment: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: safeStringify(appointment),
      });
      return { status: response.status, body: await response.json() as { ok: boolean; error?: string } };
    };

    expect((await put(await signedLastResortAppointment({}))).status).toBe(200);
    const refused = [
      [await signedLastResortAppointment({}, { rpcUrl: 'https://evil.example/' }), 'WATCHTOWER_RPC_URL_NOT_ALLOWED'],
      [await signedLastResortAppointment({ appointmentSequence: '5' }), 'APPOINTMENT_SEQUENCE_INVALID'],
      [await signedLastResortAppointment({ proofNonce: 1.5 }), 'PROOF_NONCE_INVALID'],
      [await signedLastResortAppointment({ lastResortWindowSeconds: 1e300 }), 'LAST_RESORT_WINDOW_INVALID'],
      [await signedLastResortAppointment({}, { chainId: '31337' }), 'WATCH_CHAIN_ID_INVALID'],
    ] as const;
    for (const [appointment, code] of refused) {
      const response = await put(appointment);
      expect(response.status).toBe(400);
      expect(response.body.error).toContain(code);
    }
    expect((await server.store.listLatestLastResortAppointments()).length).toBe(1);
  });

  test('answers browser CORS preflight for recovery endpoints', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-cors-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-cors-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/recovery/discover`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:8081',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('content-type');
  });

  test('stores and restores bundles over HTTP', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-http-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-http-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.server.port}`;
    const { appointment, encrypted, wallet } = await createRuntimeAppointment();
    for (const healthPath of ['/', '/api/tower/healthz']) {
      const health = await fetch(`${base}${healthPath}`);
      expect(health.ok).toBe(true);
      const healthPayload = await health.json() as {
        ok: boolean;
        signerAddress?: string;
        sweep?: { enabled?: boolean };
      };
      expect(healthPayload.ok).toBe(true);
      expect(healthPayload.signerAddress).toBe(server.store.signerAddress);
      expect('actionPublicKey' in healthPayload).toBe(false);
      expect(healthPayload.sweep?.enabled).toBe(false);
    }

    const { replaces: _unnamed, ...silent } = appointment;
    const unnamedCopy = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeTaggedJson(silent),
    });
    await expect(unnamedCopy.text()).resolves.toContain('TOWER_BACKUP_REPLACES_INVALID');

    const put = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeTaggedJson(appointment),
    });
    expect(put.ok).toBe(true);

    const alteredBundle = {
      ...appointment.bundle,
      ciphertext: `${appointment.bundle.ciphertext}00`,
    };
    const unsignedMutation = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeTaggedJson({ ...appointment, bundle: alteredBundle }),
    });
    await expect(unsignedMutation.text()).resolves.toContain('TOWER_APPOINTMENT_SIGNATURE_INVALID');

    const alteredSignature = await wallet.signMessage(buildTowerAppointmentOwnerMessage(
      appointment.ownerProof.runtimeId,
      appointment.towerMode,
      appointment.lookupKey,
      appointment.slot,
      alteredBundle,
      appointment.ownerProof.signedAt,
      appointment.lastResortPayload,
      appointment.replaces,
    ));
    const ambiguousRetry = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeTaggedJson({
        ...appointment,
        bundle: alteredBundle,
        ownerProof: { ...appointment.ownerProof, signature: alteredSignature },
      }),
    });
    await expect(ambiguousRetry.text()).resolves.toContain(`TOWER_BACKUP_NOT_NEWEST:${encrypted.bundleHash}`);

    const unrelatedWallet = Wallet.createRandom();
    const unrelatedRuntimeId = unrelatedWallet.address.toLowerCase();
    const signedAt = Date.now();
    const conflictingBundle = { ...appointment.bundle, runtimeId: unrelatedRuntimeId };
    const signature = await unrelatedWallet.signMessage(
      buildTowerAppointmentOwnerMessage(
        unrelatedRuntimeId,
        'blind_backup',
        encrypted.lookupKey,
        0,
        conflictingBundle,
        signedAt,
        undefined,
        ZeroHash,
      ),
    );
    const conflictingPut = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...appointment,
        bundle: conflictingBundle,
        ownerProof: { runtimeId: unrelatedRuntimeId, signedAt, signature },
      }),
    });
    expect(conflictingPut.status).toBe(400);
    const conflictPayload = await conflictingPut.json() as { ok: boolean; error?: string };
    expect(conflictPayload.ok).toBe(false);
    expect(conflictPayload.error).toContain('TOWER_LOOKUP_RUNTIME_ID_MISMATCH');

    const restore = await fetch(`${base}/api/tower/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lookupKey: encrypted.lookupKey }),
    });
    expect(restore.ok).toBe(true);
    const payload = await restore.json() as {
      ok: boolean;
      bundles: Array<{ lookupKey: string; runtimeId: string }>;
      receipt?: { runtimeId: string; towerSignature?: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload).not.toHaveProperty('bundle');
    expect(payload.bundles[0]?.lookupKey).toBe(encrypted.lookupKey);
    expect(payload.bundles[0]?.runtimeId).toBe(appointment.bundle.runtimeId);
    expect(payload.receipt?.runtimeId).toBe(appointment.bundle.runtimeId);
    expect(typeof payload.receipt?.towerSignature).toBe('string');
  });

  test('accepts an appointment body larger than 1 MiB when it fits the configured quota', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-large-body-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-large-body-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 3 * 1024 * 1024,
    });
    servers.push(server);
    const { appointment, wallet } = await createRuntimeAppointment();
    appointment.bundle.ciphertext = `0x${'ab'.repeat(640 * 1024)}`;
    appointment.ownerProof.signature = await wallet.signMessage(buildTowerAppointmentOwnerMessage(
      appointment.ownerProof.runtimeId,
      appointment.towerMode,
      appointment.lookupKey,
      appointment.slot,
      appointment.bundle,
      appointment.ownerProof.signedAt,
      appointment.lastResortPayload,
      appointment.replaces,
    ));
    const body = JSON.stringify(appointment);
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(1024 * 1024);

    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (!response.ok) throw new Error(`TOWER_APPOINTMENT_UPLOAD_FAILED:${response.status}:${await response.text()}`);
    expect(response.status).toBe(200);
  });

  test('rejects oversize free-tier bundles with quota error', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-quota-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-quota-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 256,
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.server.port}`;
    const { appointment } = await createRuntimeAppointment();

    const put = await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(appointment),
    });
    expect(put.status).toBe(413);
    const payload = await put.json() as { ok: boolean; error?: string };
    expect(payload.ok).toBe(false);
    expect(String(payload.error || '')).toContain('TOWER_QUOTA_EXCEEDED');
  });

  test('rejects a new lookup key at the global quota without evicting the retained appointment', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-global-quota-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });
    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-global-quota-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
      maxLookupKeys: 1,
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.server.port}`;
    const first = await createRuntimeAppointment('watchtower-global-quota-first');
    const second = await createRuntimeAppointment('watchtower-global-quota-second');
    const put = (appointment: TowerAppointmentV1) => fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeTaggedJson(appointment),
    });
    const [firstResponse, secondResponse] = await Promise.all([
      put(first.appointment),
      put(second.appointment),
    ]);
    expect([firstResponse.status, secondResponse.status].sort()).toEqual([200, 413]);
    const rejected = firstResponse.status === 413 ? firstResponse : secondResponse;
    expect(await rejected.json()).toMatchObject({ ok: false });
    const retained = await Promise.all([
      server.store.getLatest(first.appointment.lookupKey),
      server.store.getLatest(second.appointment.lookupKey),
    ]);
    expect(retained.filter(Boolean)).toHaveLength(1);
  });

  test('an appointment not refreshed within its receipt lifetime is pruned and frees its quota slot', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-lookup-expiry-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });
    let now = 1_000_000;
    const ttl = 60_000;
    const store = createWatchtowerStore({
      dbPath: join(tempRoot, 'tower.level'),
      maxLookupKeys: 2,
      receiptTtlMs: ttl,
      now: () => now,
    });
    const backup = (label: string): TowerAppointmentV1 => {
      const runtimeId = Wallet.createRandom().address.toLowerCase();
      const lookupKey = keccak256(toUtf8Bytes(`tower:expiry:${label}`));
      return {
        type: 'tower_appointment', version: 1, towerMode: 'blind_backup', lookupKey, slot: 0, replaces: ZeroHash,
        bundle: {
          version: 1, runtimeId, lookupKey, height: 1, createdAt: now,
          bundleHash: keccak256(toUtf8Bytes(`bundle:${label}`)), iv: '0x1234', ciphertext: '0xabcd',
        },
        ownerProof: { runtimeId, signedAt: now, signature: '0xdead' },
      };
    };
    try {
      const abandoned = backup('abandoned');
      const refreshed = backup('refreshed');
      const receipt = await store.upsertAppointment(abandoned);
      expect(receipt.expiresAt).toBe(now + ttl);
      await store.upsertAppointment(refreshed);
      await expect(store.upsertAppointment(backup('newcomer'))).rejects.toThrow('TOWER_GLOBAL_QUOTA_EXCEEDED');

      now += ttl / 2;
      await store.upsertAppointment({
        ...refreshed,
        replaces: refreshed.bundle.bundleHash,
        bundle: { ...refreshed.bundle, height: 2 },
        ownerProof: { ...refreshed.ownerProof, signedAt: now },
      });
      now += ttl / 2 + 1;
      expect(await store.pruneExpired()).toEqual({ deleted: 1 });
      expect(await store.getLatest(abandoned.lookupKey)).toBeNull();
      expect((await store.getLatest(refreshed.lookupKey))?.bundle.height).toBe(2);
      // Junk or abandoned documents held the key quota forever.
      await expect(store.upsertAppointment(backup('newcomer'))).resolves.toMatchObject({ quotaOk: true });
    } finally {
      await store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('rejects plaintext last-resort remedies over HTTP', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-active-plaintext-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-last-resort-plaintext-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const runtimeWallet = Wallet.createRandom();
    const runtimeId = runtimeWallet.address.toLowerCase();
    const lookupKey = keccak256(toUtf8Bytes('tower:plaintext-active'));
    const lastResortPayload = {
      triggerHint: 'chain:31337:acct:plaintext',
      encryptedRemedy: JSON.stringify({ type: 'counter_dispute_remedy' }),
      actionKind: 'counter_dispute_only' as const,
      watch: {
        rpcUrl: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress: '0x1111111111111111111111111111111111111111',
        watchedEntityId: `0x${'aa'.repeat(32)}`,
        counterentity: `0x${'bb'.repeat(32)}`,
      },
      appointmentSequence: 1,
      proofNonce: 1,
      proofBodyHash: keccak256(toUtf8Bytes('proof-body')),
      responseMode: 'last_resort' as const,
      lastResortWindowSeconds: 8,
    };
    const bundle = {
      version: 1 as const,
      runtimeId,
      lookupKey,
      height: 3,
      createdAt: 123_456,
      bundleHash: keccak256(toUtf8Bytes('bundle:plaintext-active')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    };
    const signedAt = Date.now();
    const signature = await runtimeWallet.signMessage(
      buildTowerAppointmentOwnerMessage(
        runtimeId,
        'delayed_last_resort',
        lookupKey,
        0,
        bundle,
        signedAt,
        lastResortPayload,
      ),
    );

    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'tower_appointment',
        version: 1,
        towerMode: 'delayed_last_resort',
        lookupKey,
        slot: 0,
        bundle,
        lastResortPayload,
        ownerProof: {
          runtimeId,
          signedAt,
          signature,
        },
      }),
    });

    expect(response.status).toBe(400);
    const payload = await response.json() as { ok: boolean; error?: string };
    expect(payload.ok).toBe(false);
    expect(String(payload.error || '')).toContain('TOWER_LAST_RESORT_PAYLOAD_REMEDY_NOT_ENCRYPTED');
  });

  test('rejects unknown tower mode over HTTP', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-invalid-mode-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-invalid-mode-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const { appointment } = await createRuntimeAppointment();
    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...appointment,
        towerMode: 'invalid_mode',
      }),
    });
    expect(response.status).toBe(400);
    const payload = await response.json() as { ok: boolean; error?: string };
    expect(payload.ok).toBe(false);
    expect(String(payload.error || '')).toContain('TOWER_MODE_INVALID:invalid_mode');
  });

  test('rejects unknown tower mode in the store path', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-invalid-store-mode-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      dbPath: join(tempRoot, 'tower.level'),
      host: '127.0.0.1',
      port: 0,
    });
    servers.push(server);

    const { appointment } = await createRuntimeAppointment();
    await expect(server.store.upsertAppointment({
      ...appointment,
      towerMode: 'invalid_mode',
    } as TowerAppointmentV1)).rejects.toThrow('TOWER_MODE_INVALID:invalid_mode');
  });

  test('a tower mode is one of two exact words, or absent', () => {
    const modeOf = (towerMode: unknown) =>
      normalizeRecoveryTowerConfigs([{ url: 'https://tower.example', towerMode } as never])[0]?.towerMode;
    expect(modeOf(undefined)).toBe('blind_backup');
    expect(modeOf('delayed_last_resort')).toBe('delayed_last_resort');
    for (const wrong of [['delayed_last_resort'], '', ' blind_backup', false, null]) {
      expect(() => modeOf(wrong)).toThrow('TOWER_MODE_INVALID');
    }
  });

  test('rejects oversized JSON bodies before request handling', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-body-cap-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-body-cap-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(129 * 1024) }),
    });
    expect(response.status).toBe(413);
    // Bun rejects at the global transport boundary before allocating/parsing
    // route JSON. The route-level parser separately covers capped error bodies.
    expect(await response.text()).toBe('');
  });

  test('keeps the write-only recovery complaint sink disabled by default', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-complaint-disabled-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-complaint-disabled-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const response = await fetch(`http://127.0.0.1:${server.server.port}/api/recovery/complaint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'test' }),
    });
    expect(response.status).toBe(404);
    const payload = await response.json() as { ok: boolean; error?: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('TOWER_COMPLAINTS_DISABLED');
  });

  test('reports scheduler enabled when an action key is configured', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-scheduler-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-scheduler-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
      towerPrivateKey: Wallet.createRandom().privateKey,
      enableLastResortAgent: true,
      allowAnyDepositoryDev: true,
      sweepIntervalMs: 60_000,
    });
    servers.push(server);

    const health = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/healthz`);
    expect(health.ok).toBe(true);
    const payload = await health.json() as { sweep?: { enabled?: boolean; intervalMs?: number } };
    expect(payload.sweep?.enabled).toBe(true);
    expect(payload.sweep?.intervalMs).toBe(60_000);
  });

  test('keeps operator endpoints disabled by default', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-operator-disabled-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-operator-disabled-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
      towerPrivateKey: Wallet.createRandom().privateKey,
      enableLastResortAgent: true,
      allowAnyDepositoryDev: true,
    });
    servers.push(server);

    const base = `http://127.0.0.1:${server.server.port}`;
    const sweep = await fetch(`${base}/api/watchtower/sweep`, { method: 'POST' });
    expect(sweep.status).toBe(404);
    const actions = await fetch(`${base}/api/watchtower/actions/${keccak256(toUtf8Bytes('none'))}`);
    expect(actions.status).toBe(404);
  });

  test('requires operator token when operator API binds publicly', () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-public-operator-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    expect(() => startStandaloneWatchtowerServer({
      host: '0.0.0.0',
      port: 0,
      towerId: 'tower-public-operator-test',
      dbPath: join(tempRoot, 'tower.level'),
      maxStoredBytesPerLookupKey: 64 * 1024,
      towerPrivateKey: Wallet.createRandom().privateKey,
      enableOperatorApi: true,
    })).toThrow('WATCHTOWER_OPERATOR_TOKEN_REQUIRED_FOR_PUBLIC_BIND');
  });

  test('requires an explicit tower signing key when binding publicly', () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-public-key-${Date.now()}`);
    expect(() => startStandaloneWatchtowerServer({
      host: '0.0.0.0',
      port: 0,
      towerId: 'tower-public-key-test',
      dbPath: join(tempRoot, 'tower.level'),
    })).toThrow('WATCHTOWER_PRIVATE_KEY_REQUIRED_FOR_PUBLIC_BIND');
  });
});


test('encrypted recovery larger than 1 MiB uploads and decrypts through the production proxy', async () => {
  const root = join(process.cwd(), '.tmp-tests', `tower-proxy-large-${Date.now()}`);
  const tower = startStandaloneWatchtowerServer({ host: '127.0.0.1', port: 0, dbPath: root });
  servers.push(tower);
  const previousPorts = process.env['XLN_WATCHTOWER_PROXY_PORTS'];
  process.env['XLN_WATCHTOWER_PROXY_PORTS'] = String(tower.server.port);
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: WATCHTOWER_PROXY_BODY_MAX_BYTES,
    async fetch(request) { return await enforceApiBodyLimit(request) ?? await handleWatchtowerProxy(request); },
  });
  const url = (path: string) => {
    const target = new URL('/api/watchtower-proxy', proxy.url);
    target.searchParams.set('target', tower.server.url.origin);
    target.searchParams.set('path', path);
    return target;
  };
  try {
    // Incompressible metadata exercises actual encrypted bytes, signatures,
    // transport, disk admission and decryption; no HTTP or storage substitutes.
    const label = randomBytes(900_000).toString('base64');
    const { appointment } = await createRuntimeAppointment('large-recovery-proxy-seed', label);
    const body = safeStringify(appointment);
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024);
    const health = await (await fetch(url('/api/tower/healthz'))).json() as { maxAppointmentBytes: number };
    expect(health.maxAppointmentBytes).toBe(4 * 1024 * 1024 + 64 * 1024);
    const uploaded = await fetch(url('/api/tower/appointment'), { method: 'PUT', headers: { 'content-type': 'application/json' }, body });
    expect(uploaded.status).toBe(200);
    expect(await uploaded.json()).toMatchObject({ ok: true });
    const restored = await fetch(url('/api/tower/restore'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: safeStringify({ lookupKey: appointment.lookupKey }) });
    expect(restored.status).toBe(200);
    const result = await restored.json() as { bundles: typeof appointment.bundle[] };
    const bundle = result.bundles[0];
    if (!bundle) throw new Error('TEST_RESTORED_BUNDLE_MISSING');
    const decrypted = await decryptRuntimeRecoveryBundle(bundle, 'large-recovery-proxy-seed');
    expect(decrypted.meta?.label).toBe(label);
    expect(decrypted.runtimeHeight).toBe(appointment.bundle.height);
  } finally {
    proxy.stop(true);
    if (previousPorts === undefined) delete process.env['XLN_WATCHTOWER_PROXY_PORTS'];
    else process.env['XLN_WATCHTOWER_PROXY_PORTS'] = previousPorts;
  }
});

describe('watchtower client IP isolation, per-IP key quota, and Depository allowlist (node-4-1 & node-4-3)', () => {
  const makeSelfSignedBackup = async (
    label: string,
    height = 1,
    replaces = ZeroHash,
    wallet = Wallet.createRandom(),
  ): Promise<{ appointment: TowerAppointmentV1; wallet: Wallet }> => {
    const runtimeId = wallet.address.toLowerCase();
    const lookupKey = keccak256(toUtf8Bytes(`tower:ip:${label}`));
    const signedAt = Date.now();
    const bundle = {
      version: 1 as const,
      runtimeId,
      lookupKey,
      height,
      createdAt: signedAt,
      bundleHash: keccak256(toUtf8Bytes(`bundle:${label}:${height}`)),
      iv: '0x1234',
      ciphertext: '0xabcd',
    };
    const message = buildTowerAppointmentOwnerMessage(
      runtimeId,
      'blind_backup',
      lookupKey,
      0,
      bundle,
      signedAt,
      undefined,
      replaces,
    );
    return {
      wallet,
      appointment: {
        type: 'tower_appointment',
        version: 1,
        towerMode: 'blind_backup',
        lookupKey,
        slot: 0,
        replaces,
        bundle,
        ownerProof: { runtimeId, signedAt, signature: await wallet.signMessage(message) },
      },
    };
  };

  test('rate limits proxied X-Real-IP on loopback without affecting other clients or trusting non-loopback spoof', async () => {
    const root = join(process.cwd(), '.tmp-tests', `tower-xrealip-limit-${Date.now()}`);
    const tower = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: root,
      maxWritesPerMinute: 2,
    });
    servers.push(tower);
    const put = (ip: string, body: TowerAppointmentV1) =>
      fetch(`${tower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-real-ip': ip },
        body: safeStringify(body),
      });
    expect((await put('203.0.113.10', (await makeSelfSignedBackup('a1')).appointment)).status).toBe(200);
    expect((await put('203.0.113.10', (await makeSelfSignedBackup('a2')).appointment)).status).toBe(200);
    expect((await put('203.0.113.10', (await makeSelfSignedBackup('a3')).appointment)).status).toBe(429);
    expect((await put('203.0.113.11', (await makeSelfSignedBackup('b1')).appointment)).status).toBe(200);

    const mod = await import('../../../node/watchtower/standalone-server') as {
      resolveWatchtowerClientIp?: (socketIp: string, request: Request, trustedProxyIps?: ReadonlySet<string>) => string;
    };
    expect(typeof mod.resolveWatchtowerClientIp).toBe('function');
    const req = new Request('http://127.0.0.1/api/tower/appointment', {
      headers: { 'x-real-ip': '198.51.100.7' },
    });
    expect(mod.resolveWatchtowerClientIp!('127.0.0.1', req)).toBe('198.51.100.7');
    expect(mod.resolveWatchtowerClientIp!('203.0.113.99', req)).toBe('203.0.113.99');
    // Trusted Docker bridge proxy honors x-real-ip; untrusted socket IP cannot spoof it.
    expect(mod.resolveWatchtowerClientIp!('172.17.0.1', req, new Set(['172.17.0.1']))).toBe('198.51.100.7');
    // Malformed x-real-ip on loopback must never fall back to loopback exemption.
    const badReq = new Request('http://127.0.0.1/api/tower/appointment', {
      headers: { 'x-real-ip': 'direct' },
    });
    expect(mod.resolveWatchtowerClientIp!('127.0.0.1', badReq)).toBe('invalid-forwarded-ip');
  });

  test('enforces per-IP new lookup key quota while allowing refreshes and other IPs', async () => {
    const root = join(process.cwd(), '.tmp-tests', `tower-new-key-quota-${Date.now()}`);
    const tower = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: root,
      maxWritesPerMinute: 60,
      maxNewLookupKeysPerIp: 2,
    });
    servers.push(tower);
    const put = (ip: string, body: TowerAppointmentV1) =>
      fetch(`${tower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-real-ip': ip },
        body: safeStringify(body),
      });
    const first = await makeSelfSignedBackup('k1');
    expect((await put('203.0.113.20', first.appointment)).status).toBe(200);
    expect((await put('203.0.113.20', (await makeSelfSignedBackup('k2')).appointment)).status).toBe(200);
    // 3rd distinct lookup key gets 429, refreshing k1 still succeeds (200), and another IP still succeeds.
    const third = await put('203.0.113.20', (await makeSelfSignedBackup('k3')).appointment);
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ ok: false, error: 'TOWER_IP_NEW_KEY_QUOTA_EXCEEDED' });
    const refreshed = await makeSelfSignedBackup('k1', 2, first.appointment.bundle.bundleHash, first.wallet);
    expect((await put('203.0.113.20', refreshed.appointment)).status).toBe(200);
    // Archive pair [snapshot, tail] for a new lookup key must also obey the per-IP new-key quota.
    const pairWallet = Wallet.createRandom();
    const pairRuntimeId = pairWallet.address.toLowerCase();
    const pairKey = keccak256(toUtf8Bytes('tower:ip:pair-key'));
    const pairNow = Date.now();
    const snapBundle = {
      version: 1 as const, runtimeId: pairRuntimeId, lookupKey: pairKey, kind: 'snapshot' as const,
      height: 10, createdAt: pairNow, bundleHash: keccak256(toUtf8Bytes('bundle:pair:snap')), iv: '0x1234', ciphertext: '0xabcd',
    };
    const tailBundle = {
      version: 1 as const, runtimeId: pairRuntimeId, lookupKey: pairKey, kind: 'journal_tail' as const,
      baseRuntimeHeight: 10, height: 12, createdAt: pairNow, bundleHash: keccak256(toUtf8Bytes('bundle:pair:tail')), iv: '0x1234', ciphertext: '0xabcd',
    };
    const snapMsg = buildTowerAppointmentOwnerMessage(pairRuntimeId, 'blind_backup', pairKey, 0, snapBundle, pairNow, undefined, ZeroHash);
    const tailMsg = buildTowerAppointmentOwnerMessage(pairRuntimeId, 'blind_backup', pairKey, 0, tailBundle, pairNow, undefined, ZeroHash);
    const pairRes = await fetch(`${tower.server.url.origin}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.20' },
      body: safeStringify([
        { type: 'tower_appointment', version: 1, towerMode: 'blind_backup', lookupKey: pairKey, slot: 0, replaces: ZeroHash, bundle: snapBundle, ownerProof: { runtimeId: pairRuntimeId, signedAt: pairNow, signature: await pairWallet.signMessage(snapMsg) } },
        { type: 'tower_appointment', version: 1, towerMode: 'blind_backup', lookupKey: pairKey, slot: 0, replaces: ZeroHash, bundle: tailBundle, ownerProof: { runtimeId: pairRuntimeId, signedAt: pairNow, signature: await pairWallet.signMessage(tailMsg) } },
      ]),
    });
    expect(pairRes.status).toBe(429);
    expect(await pairRes.json()).toMatchObject({ ok: false, error: 'TOWER_IP_NEW_KEY_QUOTA_EXCEEDED' });
    expect((await put('203.0.113.21', (await makeSelfSignedBackup('k4')).appointment)).status).toBe(200);
  });

  test('refunds per-IP new lookup key quota when writeLookup fails', async () => {
    const root = join(process.cwd(), '.tmp-tests', `tower-new-key-refund-${Date.now()}`);
    const tower = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: root,
      maxLookupKeys: 1,
      maxTotalStoredBytes: 64 * 1024,
      maxWritesPerMinute: 60,
      maxNewLookupKeysPerIp: 1,
    });
    servers.push(tower);
    const put = (ip: string, body: TowerAppointmentV1) =>
      fetch(`${tower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-real-ip': ip },
        body: safeStringify(body),
      });
    // Fill global maxLookupKeys=1 with IP .30
    expect((await put('203.0.113.30', (await makeSelfSignedBackup('r0')).appointment)).status).toBe(200);
    // IP .31 hits global quota (413) — its own IP quota (1) must be refunded.
    const failed = await put('203.0.113.31', (await makeSelfSignedBackup('r1')).appointment);
    expect(failed.status).toBe(413);
    // Delete lookup limit in memory to simulate capacity freed, then IP .31 must NOT receive 429.
    // Re-verify directly via a store-level check with maxLookupKeys=0 -> refund keeps counter at 0.
    const { createWatchtowerStore } = await import('../../../node/watchtower/store');
    const refundStore = createWatchtowerStore({ dbPath: join(root, 'refund-store'), maxLookupKeys: 1 });
    let refunds = 0;
    try {
      await refundStore.upsertAppointment((await makeSelfSignedBackup('r2a')).appointment);
      await expect(refundStore.upsertAppointment((await makeSelfSignedBackup('r2b')).appointment, {
        onNewLookupKey: () => () => { refunds += 1; },
      })).rejects.toThrow();
      expect(refunds).toBe(1);
    } finally {
      await refundStore.close();
    }
  });

  test('enforces real jurisdictions.json Depository allowlist, malformed file rejection, operator sweep parity, and startup fee cap check (node-4-3)', async () => {
    const prevAllow = process.env['XLN_WATCHTOWER_ALLOWED_DEPOSITORIES'];
    const prevJurisdictions = process.env['XLN_JURISDICTIONS_PATH'];
    const prevDev = process.env['XLN_WATCHTOWER_ALLOW_ANY_DEPOSITORY_DEV'];
    const prevFeeCap = process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'];
    const root = join(process.cwd(), '.tmp-tests', `tower-allowlist-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    delete process.env['XLN_WATCHTOWER_ALLOWED_DEPOSITORIES'];
    delete process.env['XLN_JURISDICTIONS_PATH'];
    delete process.env['XLN_WATCHTOWER_ALLOW_ANY_DEPOSITORY_DEV'];
    delete process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'];
    try {
      expect(() => startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'no-allowlist'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      })).toThrow('WATCHTOWER_ALLOWED_DEPOSITORIES_REQUIRED');

      const realJurisdictionsPath = join(process.cwd(), 'jurisdictions', 'jurisdictions.json');
      const realJson = await Bun.file(realJurisdictionsPath).json() as {
        jurisdictions: Record<string, { chainId: number; contracts: { depository: string } }>;
      };
      const entry31337 = Object.values(realJson.jurisdictions).find(entry => entry.chainId === 31337);
      expect(entry31337).toBeDefined();
      const allowedDepository = entry31337!.contracts.depository.toLowerCase();
      const foreignDepository = addr('bb');

      // Malformed existing jurisdictions.json must fail loudly at startup (no silent catch).
      const badPath = join(root, 'bad-jurisdictions.json');
      await Bun.write(badPath, '{not json');
      process.env['XLN_JURISDICTIONS_PATH'] = badPath;
      expect(() => startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'bad-json'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      })).toThrow('WATCHTOWER_JURISDICTIONS_INVALID');

      // Invalid XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI must fail at startup, not mid-dispute.
      process.env['XLN_JURISDICTIONS_PATH'] = realJurisdictionsPath;
      process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'] = 'not-a-number';
      expect(() => startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'bad-fee-cap'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      })).toThrow('WATCHTOWER_MAX_FEE_PER_GAS_INVALID');
      delete process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'];

      // Missing jurisdictions.json may boot lazily (start-watchtower.sh) but must fail closed on requests.
      const missingPath = join(root, 'missing-jurisdictions.json');
      process.env['XLN_JURISDICTIONS_PATH'] = missingPath;
      const lazyTower = startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'lazy-jurisdictions'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      });
      servers.push(lazyTower);

      const signLastResort = async (keyLabel: string, depositoryAddress: string) => {
        const wallet = Wallet.createRandom();
        const lookupKey = keccak256(toUtf8Bytes(keyLabel));
        const signedAt = Date.now();
        const bundle = {
          version: 1 as const,
          runtimeId: wallet.address.toLowerCase(),
          lookupKey,
          height: 1,
          createdAt: signedAt,
          bundleHash: keccak256(toUtf8Bytes(`bundle:${keyLabel}`)),
          iv: '0x1234',
          ciphertext: '0xabcd',
        };
        const lastResortPayload = {
          triggerHint: `chain:31337:acct:${keyLabel}`,
          encryptedRemedy: await encryptTowerPayloadForWatchSeed({ ok: true }, `0x${'11'.repeat(32)}`),
          watch: {
            rpcUrl: 'http://127.0.0.1:8545',
            chainId: 31337,
            depositoryAddress,
            watchedEntityId: `0x${'22'.repeat(32)}`,
            counterentity: `0x${'33'.repeat(32)}`,
          },
          actionKind: 'counter_dispute_only' as const,
          appointmentSequence: 1,
          proofNonce: 1,
          proofBodyHash: `0x${'44'.repeat(32)}`,
          responseMode: 'last_resort' as const,
          lastResortWindowSeconds: 8,
        };
        const ownerMessage = buildTowerAppointmentOwnerMessage(
          wallet.address.toLowerCase(),
          'delayed_last_resort',
          lookupKey,
          0,
          bundle,
          signedAt,
          lastResortPayload,
          undefined,
        );
        return {
          lookupKey,
          appointment: {
            type: 'tower_appointment',
            version: 1,
            towerMode: 'delayed_last_resort',
            lookupKey,
            slot: 0,
            bundle,
            lastResortPayload,
            ownerProof: { runtimeId: wallet.address.toLowerCase(), signedAt, signature: await wallet.signMessage(ownerMessage) },
          },
        };
      };

      const lazyRes = await fetch(`${lazyTower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: safeStringify((await signLastResort('tower:missing', allowedDepository)).appointment),
      });
      expect(lazyRes.status).toBe(400);
      expect(await lazyRes.json()).toMatchObject({ ok: false, error: expect.stringContaining('WATCHTOWER_ALLOWED_DEPOSITORIES_REQUIRED') });

      // Real jurisdictions.json: own 31337 Depository accepted (200), foreign rejected (400).
      process.env['XLN_JURISDICTIONS_PATH'] = realJurisdictionsPath;
      const tower = startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'with-jurisdictions'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        enableOperatorApi: true,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      });
      servers.push(tower);
      const allowedRes = await fetch(`${tower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: safeStringify((await signLastResort('tower:allowed', allowedDepository)).appointment),
      });
      expect(allowedRes.status).toBe(200);
      const foreignRes = await fetch(`${tower.server.url.origin}/api/tower/appointment`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: safeStringify((await signLastResort('tower:foreign', foreignDepository)).appointment),
      });
      expect(foreignRes.status).toBe(400);
      expect(await foreignRes.json()).toMatchObject({ ok: false, error: expect.stringContaining('WATCHTOWER_DEPOSITORY_NOT_ALLOWED') });

      // Operator manual sweep must enforce requireDepositoryAllowlist identically to scheduled sweep.
      const foreignSeed = await signLastResort('tower:operator-foreign', foreignDepository);
      process.env['XLN_JURISDICTIONS_PATH'] = missingPath;
      const operatorTower = startStandaloneWatchtowerServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: join(root, 'operator-allowlist'),
        towerPrivateKey: Wallet.createRandom().privateKey,
        enableLastResortAgent: true,
        enableOperatorApi: true,
        sweepIntervalMs: 60_000,
        allowedRpcUrls: ['http://127.0.0.1:8545'],
      });
      servers.push(operatorTower);
      await operatorTower.store.upsertAppointment(foreignSeed.appointment as TowerAppointmentV1);
      const sweepRes = await fetch(`${operatorTower.server.url.origin}/api/watchtower/sweep`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify({ lookupKey: foreignSeed.lookupKey }),
      });
      expect(sweepRes.status).toBe(200);
      const actionsRes = await fetch(`${operatorTower.server.url.origin}/api/watchtower/actions/${foreignSeed.lookupKey}`);
      const actionsJson = await actionsRes.json() as { receipts: Array<{ status: string; error?: string }> };
      expect(actionsJson.receipts.some(entry => entry.status === 'error' && String(entry.error || '').includes('WATCHTOWER_ALLOWED_DEPOSITORIES_REQUIRED'))).toBe(true);
    } finally {
      if (prevAllow === undefined) delete process.env['XLN_WATCHTOWER_ALLOWED_DEPOSITORIES'];
      else process.env['XLN_WATCHTOWER_ALLOWED_DEPOSITORIES'] = prevAllow;
      if (prevJurisdictions === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
      else process.env['XLN_JURISDICTIONS_PATH'] = prevJurisdictions;
      if (prevDev === undefined) delete process.env['XLN_WATCHTOWER_ALLOW_ANY_DEPOSITORY_DEV'];
      else process.env['XLN_WATCHTOWER_ALLOW_ANY_DEPOSITORY_DEV'] = prevDev;
      if (prevFeeCap === undefined) delete process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'];
      else process.env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'] = prevFeeCap;
    }
  });
});
