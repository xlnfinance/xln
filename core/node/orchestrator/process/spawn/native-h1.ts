import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveSignerAddressSync } from '../../../../account/crypto';
import { readPositiveIntegerEnv } from '../../../../config/environment';
import { safeStringify } from '../../../../protocol/serialization';
import { canonicalEntitySeed } from '../../../../runtime/registration/entity-creation';
import { deriveEntityEncryptionPrivateKey } from '../../../../runtime/registration/entity-creation/crypto';
import { childSecretFdEnv } from '../../../../support/process/child-secrets';
import { CUSTODY_SIGNER_LABEL } from '../../../../../custody/identity/pin';
import { deriveManagedEntityIdentity } from '../../daemon-control';
import type { HubChild } from '../../orchestrator-types';
import { assertRustHubBinaryFresh, buildRustHubProcessPlan } from '../hub-engine-plan';
import { resolveHubRuntimeFrameDelayMs } from '../hub-runtime-env';
import { buildRustHubGenesisConfig } from '../rust-hub-genesis';
import type { HubSpawnerDeps } from './hub';

export const nativeH1PeerRoutes = (
  hubs: readonly Pick<HubChild, 'name' | 'seed' | 'signerLabel' | 'publicPort'>[],
  custodySeed?: string,
) => {
  const routes = hubs.filter(hub => hub.name !== 'H1').map(hub => {
    const identity = deriveManagedEntityIdentity(hub);
    return {
      targetEntityId: identity.entityId, targetSignerId: identity.signerId,
      targetRuntimeId: deriveSignerAddressSync(hub.seed, '1').toLowerCase(),
      websocketUrl: `ws://127.0.0.1:${hub.publicPort}/ws`,
    };
  });
  if (!custodySeed) return routes;
  const identity = deriveManagedEntityIdentity({ name: 'Custody', seed: custodySeed, signerLabel: CUSTODY_SIGNER_LABEL });
  return [...routes, {
    targetEntityId: identity.entityId, targetSignerId: identity.signerId,
    targetRuntimeId: deriveSignerAddressSync(`${custodySeed}:runtime`, '1').toLowerCase(),
    websocketUrl: null,
  }];
};

/** One isolated HLT Hub from native genesis. Only public data belongs in these two files. */
export const prepareNativeH1 = (
  child: Pick<HubChild, 'name' | 'seed' | 'signerLabel' | 'dbPath' | 'apiPort' | 'publicPort'>,
  deps: Pick<HubSpawnerDeps, 'args' | 'attached' | 'shardJurisdictionsPath' | 'getNativePeerRoutes' |
    'getMarketMakerRuntimeId' | 'getMarketMakerIdentities'>,
) => {
  const isLocalRpc = (url: string) => {
    const rpc = new URL(url);
    return rpc.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(rpc.hostname) &&
      !rpc.username && !rpc.password;
  };
  if (deps.attached || deps.args.host !== '127.0.0.1' || child.name !== 'H1' ||
      !isLocalRpc(deps.args.rpcUrl) || !Object.values(deps.args.rpcUrls).every(url => !url || isLocalRpc(url))) throw new Error('NATIVE_H1_LOCAL_ONLY');
  const identity = deriveManagedEntityIdentity(child);
  const runtimeId = deriveSignerAddressSync(child.seed, '1').toLowerCase();
  const genesis = buildRustHubGenesisConfig({
    name: child.name, runtimeId, seed: child.seed, signerLabel: child.signerLabel,
    jurisdictionsJson: readFileSync(deps.shardJurisdictionsPath, 'utf8'),
    rpcUrls: deps.args.rpcUrls, primaryJurisdictionOnly: true,
    minFrameDelayMs: resolveHubRuntimeFrameDelayMs(process.env),
  });
  const routesFile = join(child.dbPath, 'entity-routes.json');
  const genesisFile = join(child.dbPath, 'rscore-genesis.json');
  const plan = buildRustHubProcessPlan({
    name: child.name, dbPath: child.dbPath,
    apiHost: deps.args.host, apiPort: child.apiPort,
    directHost: deps.args.host, directPort: child.publicPort,
    managedStdin: true, runtimeSignerLabel: '1', entitySignerLabel: child.signerLabel,
    primaryEntityId: identity.entityId, genesisFile, routesFile,
    jurisdictionsPath: deps.shardJurisdictionsPath,
    binary: assertRustHubBinaryFresh(process.cwd(), process.env['XLN_RSCORE_BINARY']),
    workers: readPositiveIntegerEnv('XLN_RSCORE_AUTHORITY_WORKERS', 8),
    // Sample short diagnostics often enough to see the first settlement wave.
    // The 20 s authority keeps its standard interval and all drain checks.
    ...(process.env['XLN_HLT_BOUNDED_SAME'] === 'probe' ? { metricsMs: 100 } : {}),
  });
  const targetRuntimeId = deps.getMarketMakerRuntimeId();
  const routes = deps.getMarketMakerIdentities().map(peer => ({
    targetEntityId: peer.entityId, targetSignerId: peer.signerId, targetRuntimeId, websocketUrl: null,
  }));
  writeFileSync(routesFile, safeStringify([...deps.getNativePeerRoutes(), ...routes]), { mode: 0o600 });
  writeFileSync(genesisFile, safeStringify(genesis), { mode: 0o600 });
  const seed = Buffer.from(canonicalEntitySeed(child.seed).slice(2), 'hex');
  try {
    return {
      executable: plan.executable, processArgs: plan.args,
      env: {
        ...childSecretFdEnv(),
        XLN_RUNTIME_APPLY_PROFILE: process.env['XLN_RSCORE_PROFILE_ENTITY'] ?? '0',
        XLN_RSCORE_PROFILE_ENTITY: process.env['XLN_RSCORE_PROFILE_ENTITY'] ?? '0',
        XLN_RSCORE_PROFILE_PROJECTION: process.env['XLN_RSCORE_PROFILE_PROJECTION'] ?? '0',
      },
      entityEncryptionPrivateKey: deriveEntityEncryptionPrivateKey(seed, identity.entityId),
    };
  } finally {
    seed.fill(0);
  }
};
