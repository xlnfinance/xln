import { expect, test } from 'bun:test';
import { Wallet, getBytes } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import type { Profile } from '../../../entity/profile';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../entity/profile/profile-signing';
import { resolveHankoBoardDelays } from '../../../hanko/claims';
import { asHankoBytes32, encodeSignedHanko } from '../../../hanko/codec';
import {
  buildRuntimeRecoveryBundle,
  RECOVERY_BUNDLE_VERSION,
} from '../../../node/storage/recovery/bundle';
import {
  decryptRuntimeRecoveryBundle,
  encryptRuntimeRecoveryBundle,
} from '../../../node/storage/recovery/bundle/crypto';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { encodeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
  readPersistedFrameJournal,
} from '../../../runtime';

const buildSignedGossipProfile = async (
  index: number,
  jurisdiction: { name: string; chainId: number; entityRegistryAddress: string; depositoryAddress: string },
): Promise<Profile> => {
  const wallet = new Wallet(`0x${(index + 1).toString(16).padStart(64, '0')}`);
  const peerRuntimeId = wallet.address.toLowerCase();
  const peerEntityId = generateLazyEntityId([peerRuntimeId], 1n).toLowerCase();
  const encryptionPublicKey = pubKeyToHex(
    deriveEncryptionKeyPair(`${wallet.privateKey}:${peerEntityId}:htlc-v1`).publicKey,
  );
  const profile: Profile = {
    entityId: peerEntityId,
    entityEncryptionPublicKey: encryptionPublicKey,
    name: `Peer-${index}-${'X'.repeat(64)}`,
    avatar: '',
    bio: 'ephemeral gossip bio '.repeat(12),
    website: '',
    lastUpdated: 2,
    runtimeId: peerRuntimeId,
    runtimeEncPubKey: `0x${(index + 1).toString(16).padStart(64, 'a')}`,
    publicAccounts: [],
    wsUrl: null,
    relays: [],
    metadata: {
      isHub: index % 5 === 0,
      routingFeePPM: 1,
      baseFee: 0n,
      jurisdiction: {
        name: jurisdiction.name,
        chainId: jurisdiction.chainId,
        entityRegistryAddress: jurisdiction.entityRegistryAddress,
        depositoryAddress: jurisdiction.depositoryAddress,
      },
    },
    accounts: [],
  };
  const certified: Profile = {
    ...profile,
    metadata: {
      ...profile.metadata,
      profileHanko: encodeSignedHanko({
        digest: computeProfileHash(profile),
        privateKeys: [getBytes(wallet.privateKey)],
        placeholders: [],
        claims: [
          {
            entityId: asHankoBytes32(peerEntityId, 'TEST_BACKUP_BUDGET_ENTITY'),
            entityIndexes: [0n],
            weights: [1n],
            threshold: 1n,
            ...resolveHankoBoardDelays(),
          },
        ],
        memberSignatures: [],
      }),
    },
  };
  const signingEnv = createEmptyEnv(`backup-budget-peer-${index}`);
  registerSignerKey(signingEnv, peerRuntimeId, getBytes(wallet.privateKey));
  return signProfileRuntimeRoute(signingEnv, certified, peerRuntimeId);
};

test('watchtower backup strips 50 gossip profiles, uses binary msgpack v3, and stays under 100 KB', async () => {
  const seed = 'backup size budget torture suite alpha beta gamma';
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const env = createEmptyEnv(seed);
  env.runtimeId = signer;
  env.dbNamespace = `backup-size-budget-${process.pid}-${crypto.randomUUID()}`;
  env.quietRuntimeLogs = true;
  env.scenarioMode = true;
  registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));

  const jurisdiction = {
    name: 'backup-budget-j',
    address: 'browservm://backup-budget-j',
    chainId: 31_337,
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, {
    ...jurisdiction,
    blockNumber: 0n,
    stateRoot: new Uint8Array(32),
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  } as never);

  try {
    enqueueRuntimeInput(env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(env, {
        entityId,
        signerId: signer,
        data: {
          isProposer: true,
          profileName: 'User',
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [signer],
            shares: { [signer]: 1n },
            jurisdiction,
          },
        },
      })],
      entityInputs: [],
    });
    await processRuntime(env, []);

    for (let i = 0; i < 50; i += 1) {
      env.gossip!.announce(await buildSignedGossipProfile(i, jurisdiction));
    }
    expect(env.gossip!.getProfiles().length).toBeGreaterThanOrEqual(50);

    const frame = await readPersistedFrameJournal(env, env.state.height);
    const bundle = buildRuntimeRecoveryBundle(env, {
      frames: frame ? [frame] : [],
      signers: [{ index: 0, derivationIndex: 0, address: signer, name: 'Signer 1', entityId, jurisdiction: jurisdiction.name }],
      createdAt: 1_700_000_000_000,
    });
    expect(bundle.version).toBe(RECOVERY_BUNDLE_VERSION);
    expect(bundle.checkpoint?.['gossip']).toBeUndefined();

    const rawMsgpackBytes = encodeBinaryPayload(bundle).byteLength;
    const encrypted = await encryptRuntimeRecoveryBundle(bundle, seed);
    const encryptedCiphertextBytes = (encrypted.ciphertext.length - 2) / 2;
    console.log('[BACKUP_SIZE_BUDGET]', {
      gossipProfiles: env.gossip!.getProfiles().length,
      rawMsgpackBytes,
      encryptedCiphertextBytes,
      compression: encrypted.compression ?? 'none',
    });
    expect(encryptedCiphertextBytes).toBeLessThan(100 * 1024);

    const restored = await decryptRuntimeRecoveryBundle(encrypted, seed);
    expect(restored.version).toBe(RECOVERY_BUNDLE_VERSION);
    expect(restored.checkpoint?.['gossip']).toBeUndefined();
    expect(restored.runtimeHeight).toBe(env.state.height);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
  }
}, 30_000);
