import * as xln from '../../../runtime';
import { clearSignerKeys, prewarmNumericSigners } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { deliveryAccepted } from '../../../protocol/payments/delivery-result';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { createTestJReplica } from '../j-replica';
import type { RoutedEntityInput, RuntimeReplica } from '../../../runtime/types';

export const boardNetwork = {
  name: 'Shared',
  address: 'browservm://Shared',
  chainId: 31_337,
  depositoryAddress: `0x${'d0'.repeat(20)}`,
  entityRegistryAddress: `0x${'e0'.repeat(20)}`,
};
export const boardContracts = { account: `0x${'ac'.repeat(20)}`, clauseEvaluator: `0x${'de'.repeat(20)}` };

export type Device = { env: RuntimeReplica; seed: string; signer: string; personal: string; online: boolean; lost: number;
  /** What a relay loses on its way to this device. */
  misses: (input: RoutedEntityInput) => boolean };
const opened: Device[] = [];

export const createDeviceOn = (label: string, network: typeof boardNetwork, contracts: typeof boardContracts): Device => {
  // Test files run in parallel processes and share one database directory, so a clock is not unique enough.
  const seed = `two devices ${label} ${crypto.randomUUID()}`;
  const signer = prewarmNumericSigners(seed, ['1'])[0]!.toLowerCase();
  const env = xln.createEmptyEnv(seed, 1);
  env.quietRuntimeLogs = true;
  env.state.jReplicas.set(network.name, createTestJReplica({
    name: network.name,
    chainId: network.chainId,
    contracts: { depository: network.depositoryAddress, entityRegistry: network.entityRegistryAddress, ...contracts },
  }));
  const device = { env, seed, signer, personal: generateLazyEntityId([signer], 1n).toLowerCase(), online: true, lost: 0, misses: () => false };
  opened.push(device);
  return device;
};

/** One argument only: tests hand this to `map`. */
export const createDevice = (label: string): Device => createDeviceOn(label, boardNetwork, boardContracts);

/** A relay accepts a message for an absent device and loses it, exactly like the live one. */
export const connect = (devices: readonly Device[]): void => {
  for (const device of devices) {
    const infrastructure = device.env.infrastructure!;
    infrastructure.verifiedProfileRoutes = new Map(devices.filter(peer => peer !== device).map(peer => [peer.personal, {
      runtimeId: peer.env.runtimeId!, runtimeSignerId: peer.signer, runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(peer.seed).publicKey), lastUpdated: 1,
    }]));
    infrastructure.canDeliverEntityInputs = () => device.online;
    infrastructure.directEntityInputsDispatch = (runtimeId, envelope, timestamp) => {
      const peer = devices.find(candidate => candidate.env.runtimeId === runtimeId)!;
      const entityInputs = envelope.entityInputs.filter(input => peer.online && !peer.misses(input));
      device.lost += envelope.entityInputs.length - entityInputs.length;
      if (entityInputs.length > 0) {
        xln.handleInboundP2PEntityInputs(peer.env, device.env.runtimeId!, structuredClone({ ...envelope, entityInputs }), timestamp, { envelopeSourceVerified: true });
      }
      return deliveryAccepted('P2P_DIRECT_DELIVERED');
    };
  }
};

export const closeDevices = async (): Promise<void> => {
  for (const device of opened.splice(0)) {
    await xln.closeRuntimeDb(device.env);
    await xln.closeInfraDb(device.env);
    clearSignerKeys(device.seed);
  }
};
