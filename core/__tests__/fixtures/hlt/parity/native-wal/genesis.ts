import { readFileSync } from 'node:fs';
import {
  requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys, requireString,
} from '../../../../../protocol/boundary-validation';
import { safeParse } from '../../../../../protocol/serialization';
import { createEmptyEnv } from '../../../../../runtime';
import { deriveMeshChildSeed } from '../../../../../node/orchestrator/mesh/mesh-seeds';
import { deriveManagedEntityIdentity } from '../../../../../node/orchestrator/daemon-control';
import { assertRustEngineSingleSignerBoard } from '../../../../../node/orchestrator/process/hub-engine-plan';
import { prewarmSignerLabels } from '../../../../../account/crypto';
import { canonicalEntitySeed } from '../../../../../runtime/registration/entity-creation';
import { deriveEntityEncryptionPrivateKey } from '../../../../../runtime/registration/entity-creation/crypto';
import { provisionEntityEncryptionKey } from '../../../../../entity/auth/crypto';
import { initCrontab } from '../../../../../entity/scheduler';
import { engineAccountValueHash } from '../../../../../entity/state/engine-leaf/leaf-cache';
import { PersistentEntityAccountMap } from '../../../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../../../entity/state/persistent-collection-map';
import { validateEntityReplica } from '../../../../../entity/replica/replica-validation';
import { validateDurableRuntimeMachineSnapshot } from '../../../../../node/storage/wal/runtime-machine-schema';
import { restoreDurableRuntimeSnapshot } from '../../../../../node/storage/wal/snapshot';

function readSyntheticSeed(): string {
  const bytes = readFileSync(0);
  try {
    const root = bytes.toString('utf8').trim();
    if (!root || /[\r\n\0]/.test(root)) throw new Error('SYNTHETIC_MESH_SEED_REQUIRED');
    return deriveMeshChildSeed(root, 'runtime:h1');
  } finally {
    bytes.fill(0);
  }
}

export function nativeGenesis(genesisPath: string, hubEntityId: string) {
  const genesis = requireBoundaryRecord(safeParse(readFileSync(genesisPath, 'utf8')), 'GENESIS');
  requireExactBoundaryKeys(genesis, ['timestamp', 'machine', 'entities'], [], 'GENESIS_FIELDS');
  const machine = validateDurableRuntimeMachineSnapshot(genesis['machine'], 'GENESIS_MACHINE');
  const owners = genesis['entities'];
  if (genesis['timestamp'] !== 0 || !Array.isArray(owners) || owners.length !== 1) throw new Error('GENESIS_SHAPE');
  const owner = requireBoundaryRecord(owners[0], 'GENESIS_ENTITY');
  requireExactBoundaryKeys(owner, [
    'signerLabel', 'entityAuthorityJurisdiction', 'entityProfile', 'entityEncryptionPublicKey',
    'htlcRoutingFeePpm', 'htlcRoutingBaseFee',
  ], [], 'GENESIS_ENTITY_FIELDS');
  if (owner['htlcRoutingFeePpm'] !== 1 || owner['htlcRoutingBaseFee'] !== '0') throw new Error('GENESIS_FEE_POLICY');
  const label = requireString(owner['signerLabel'], 'GENESIS_SIGNER');
  const profile = requireBoundaryRecord(owner['entityProfile'], 'GENESIS_PROFILE');
  if (profile['name'] !== 'H1' || profile['isHub'] !== true || profile['entityKind'] !== 'protocol') {
    throw new Error('GENESIS_NOT_H1');
  }

  const runtimeSeed = readSyntheticSeed();
  const env = createEmptyEnv(runtimeSeed, 1);
  if (!env.runtimeId || machine['runtimeId'] !== env.runtimeId) throw new Error('GENESIS_RUNTIME_ID');
  env.quietRuntimeLogs = true;
  restoreDurableRuntimeSnapshot(env, machine);
  const jurisdiction = requireBoundaryRecord(owner['entityAuthorityJurisdiction'], 'GENESIS_AUTHORITY');
  requireExactBoundaryKeys(jurisdiction, [
    'name', 'address', 'chainId', 'depositoryAddress', 'entityRegistryAddress', 'blockTimeMs',
  ], [], 'GENESIS_AUTHORITY_FIELDS');
  const name = requireString(jurisdiction['name'], 'GENESIS_AUTHORITY_NAME');
  const primary = env.state.jReplicas.get(name);
  if (name !== env.activeJurisdiction || env.state.jReplicas.size !== 1 || !primary ||
      primary.name !== name || primary.blockNumber !== 0n || primary.mempool.length !== 0 ||
      primary.chainId !== requireBoundaryInteger(jurisdiction['chainId'], 'GENESIS_CHAIN', 1) ||
      primary.blockTimeMs !== requireBoundaryInteger(jurisdiction['blockTimeMs'], 'GENESIS_BLOCK_TIME', 1) ||
      primary.rpcs?.length !== 1 || primary.rpcs[0] !== jurisdiction['address'] ||
      primary.contracts?.depository !== jurisdiction['depositoryAddress'] ||
      primary.contracts?.entityRegistry !== jurisdiction['entityRegistryAddress']) {
    throw new Error('GENESIS_JURISDICTION');
  }
  const rpc = new URL(requireString(jurisdiction['address'], 'GENESIS_RPC'));
  if (rpc.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(rpc.hostname) || rpc.username || rpc.password) {
    throw new Error('GENESIS_LOCAL_H1_REQUIRED');
  }
  const identity = deriveManagedEntityIdentity({ name: 'H1', seed: runtimeSeed, signerLabel: label });
  const { entityId, signerId, consensusConfig } = identity;
  assertRustEngineSingleSignerBoard(consensusConfig, 'H1');
  if (entityId !== hubEntityId) throw new Error('GENESIS_HUB_ID');
  prewarmSignerLabels(runtimeSeed, [label]);
  const seed = Buffer.from(canonicalEntitySeed(runtimeSeed).slice(2), 'hex');
  let publicKey: string;
  try {
    publicKey = provisionEntityEncryptionKey(env, entityId, deriveEntityEncryptionPrivateKey(seed, entityId));
  } finally {
    seed.fill(0);
  }
  if (publicKey !== owner['entityEncryptionPublicKey']) throw new Error('GENESIS_PUBLIC_KEY');

  // native_genesis.rs:create_genesis_entity constructs EntityStateSlice::empty
  // before h1. Executing an importReplica transaction here would add a new
  // transition to this WAL. The first checkpoint authenticates these h0 inputs.
  const replica = validateEntityReplica({
    entityId, signerId, mempool: [], isProposer: true,
    state: {
      entityId, height: 0, timestamp: 0, nonces: new Map(), proposals: new Map(),
      config: { ...consensusConfig, jurisdiction },
      entityEncryptionPublicKey: publicKey, reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(entityId, engineAccountValueHash(entityId)),
      lastFinalizedJHeight: 0, profile,
      paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
      crontabState: initCrontab(),
    },
  });
  env.state.eReplicas.set(entityId + ':' + signerId, replica);
  return { env, key: entityId + ':' + signerId };
}
