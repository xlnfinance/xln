import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverAddress } from 'ethers';
import { buildLocalMarketMakerSignerLabels, ensureMarketMakerProfiles } from '../../../node/orchestrator/market-maker/node/mm-node-core';
import { buildMarketMakerConsensusConfig, deriveMarketMakerEntityId } from '../../../node/orchestrator/mesh/mesh-common';
import { resetMeshJurisdictionsCache } from '../../../node/orchestrator/mesh/mesh-jurisdictions';
import { clearSignerKeys, deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signDigest } from '../../../account/crypto';
import {
  closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, main, processRuntime,
  startP2P, startRuntimeLoop, stopP2PAndWait, stopRuntimeLoopAndWait,
} from '../../../runtime';
import { safeStringify } from '../../../protocol/serialization';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createTestJReplica } from '../../helpers/j-replica';
import { setRuntimeDeliveryReady } from '../../../runtime/envelope/p2p-lifecycle';

test('MM certifies empty bios once before delivery and keeps operator profiles intact', async () => {
  const seed = 'managed-mm-profile';
  const env = createEmptyEnv(seed, 1);
  env.runtimeConfig = { minFrameDelayMs: 0, storage: { enabled: false } };
  const jurisdiction = {
    name: 'Testnet', address: 'rpc://testnet', chainId: 31337, blockTimeMs: 1_000,
    depositoryAddress: `0x${'11'.repeat(20)}`, entityRegistryAddress: `0x${'22'.repeat(20)}`,
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId, rpcs: [jurisdiction.address],
    contracts: {
      depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
      account: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}`,
    },
  }));
  const makers = ['mm-1', 'mm-1:pair:2', 'mm-1:pair:3'].map(label => {
    const signerId = deriveSignerAddressSync(seed, label).toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, label));
    return { entityId: deriveMarketMakerEntityId(signerId, jurisdiction), signerId };
  });
  enqueueRuntimeInput(env, {
    runtimeTxs: makers.map(({ entityId, signerId }) => createTestEntityImportRuntimeTx(env, {
      entityId, signerId,
      data: { config: buildMarketMakerConsensusConfig(signerId, jurisdiction), isProposer: true, profileName: 'Maker' },
    })),
    entityInputs: [],
  });
  await processRuntime(env);
  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: makers.slice(0, 2).map(({ entityId, signerId }, index) => ({
      entityId, signerId,
      entityTxs: [{ type: 'profile-update', data: { profile: {
        entityId, website: 'https://example.org', bio: index === 0 ? 'Operator bio' : '',
      } } }],
    })),
  });
  await processRuntime(env);
  setRuntimeDeliveryReady(env, false);
  startRuntimeLoop(env);
  try {
    const p2p = startP2P(env, { relayUrls: [], signerId: '1' });
    if (!p2p) throw new Error('TEST_P2P_MISSING');
    const before = env.state.height;
    await ensureMarketMakerProfiles(env, makers);
    expect(env.state.height).toBe(before + 1);
    await ensureMarketMakerProfiles(env, makers);
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    expect(env.state.height).toBe(before + 1);
    for (const maker of makers) expect(env.gossip.getProfile(maker.entityId)?.metadata.profileHanko).toBeTruthy();
    const profiles = await p2p.getLocalProfilesForEntities();
    expect(profiles).toHaveLength(3);
    for (const [index, maker] of makers.entries()) {
      const profile = profiles.find(row => row.entityId === maker.entityId);
      expect(profile?.bio).toBe(index === 0 ? 'Operator bio' : 'Automated market maker');
      expect(profile?.name).toBe('Maker');
      if (index < 2) expect(profile?.website).toBe('https://example.org');
    }
    const operator = makers[0];
    if (!operator) throw new Error('TEST_OPERATOR_MISSING');
    const replica = env.state.eReplicas.get(`${operator.entityId}:${operator.signerId}`);
    if (!replica?.hankoWitness) throw new Error('TEST_WITNESS_MISSING');
    replica.hankoWitness.clear();
    await expect(ensureMarketMakerProfiles(env, makers)).rejects.toThrow('MM_PROFILE_CERTIFICATION_NOT_READY');
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    expect(replica.state.profile.bio).toBe('Operator bio');
  } finally {
    await stopRuntimeLoopAndWait(env);
    await stopP2PAndWait(env);
    await closeInfraDb(env);
    clearSignerKeys(seed);
  }
});

test('MM startup registers primary and secondary pair-shard EOAs before recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-mm-startup-signers-'));
  const previousPath = process.env['XLN_JURISDICTIONS_PATH'];
  const previousPrimaryOnly = process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'];
  const seed = 'mm-startup-pair-shard-signer-regression';
  const stack = (name: string, chainId: number, rpc: string) => ({
    name, chainId, rpc, blockTimeMs: 1000, entityRegistryDeploymentBlock: 1,
    explorer: '', currency: 'TEST', status: 'active',
    contracts: {
      entityRegistry: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}`,
      account: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}`,
    },
  });
  await Bun.write(join(directory, 'jurisdictions.json'), safeStringify({
    version: '1', lastUpdated: '2026-09-05T00:00:00.000Z',
    jurisdictions: {
      primary: stack('Primary', 31337, '/rpc'),
      tron: stack('Secondary', 31338, '/rpc2'),
    },
    defaults: { timeout: 60, retryAttempts: 3, gasLimit: 10000000 },
  }));
  process.env['XLN_JURISDICTIONS_PATH'] = join(directory, 'jurisdictions.json');
  process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] = '0';
  resetMeshJurisdictionsCache();
  clearSignerKeys(seed);
  try {
    const labels = buildLocalMarketMakerSignerLabels();
    expect(labels).toEqual([
      'mm-1', 'mm-1:pair:2', 'mm-1:pair:3',
      'mm-1:Secondary', 'mm-1:Secondary:pair:2', 'mm-1:Secondary:pair:3',
    ]);
    const env = await main(seed, { localSigners: labels.map(label => ({ label })) });
    try {
      const digest = `0x${'55'.repeat(32)}`;
      for (const label of labels) {
        const signer = deriveSignerAddressSync(seed, label).toLowerCase();
        expect(recoverAddress(digest, signDigest(seed, signer, digest)).toLowerCase()).toBe(signer);
      }
    } finally {
      await closeRuntimeDb(env);
      await closeInfraDb(env);
    }
  } finally {
    clearSignerKeys(seed);
    if (previousPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = previousPath;
    if (previousPrimaryOnly === undefined) delete process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'];
    else process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] = previousPrimaryOnly;
    resetMeshJurisdictionsCache();
    rmSync(directory, { recursive: true, force: true });
  }
});
