import { ethers, Wallet } from 'ethers';

import { buildSingleSignerHanko } from '../../../core/hanko/batch';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { encodeInt512 } from '../../../core/protocol/crypto/abi-money';
import { PROOF_BODY_ABI, type ProofBodyStruct } from '../../../core/protocol/dispute/proof-body';
import {
  buildTowerAppointmentOwnerMessage,
  deriveRuntimeRecoveryActionLookupKey,
  encryptTowerPayloadForWatchSeed,
} from '../../../core/node/storage/recovery/bundle/crypto';
import type {
  TowerAppointmentV1,
  TowerCounterDisputeRemedy,
  TowerLastResortPayloadV1,
} from '../../../core/node/storage/recovery/bundle/types';
import { encodeTowerCounterDisputeRemedy } from '../../../core/node/watchtower/action';

// Synthetic, deterministic identities for the native TVM watchtower drill. They hold no value outside
// the disposable stand ledger and are never a user wallet. The watched party is always the Left entity.
export type DrillParty = Readonly<{ entityId: string; privateKey: string; address: string }>;
export type DrillParties = Readonly<{
  watched: DrillParty; counterparty: DrillParty; towerKey: string; towerAddress: string;
}>;

export const DISPUTE_PROOF = 1;
export const RESPONSE_SECONDS = 15;
export const LAST_RESORT_WINDOW_SECONDS = 16;
export const APPOINTMENT_SEQUENCE = 5;
export const FINAL_NONCE = 2;
export const DISPUTE_NONCE = 1;
export const WATCH_SEED = `0x${'e1'.repeat(32)}`;

const abiCoder = ethers.AbiCoder.defaultAbiCoder();
const proofBodyParam = ethers.ParamType.from(PROOF_BODY_ABI);

const syntheticKey = (label: string): string =>
  ethers.keccak256(ethers.toUtf8Bytes(`xln:native-tvm-watchtower-drill:${label}`));

const party = (label: string): DrillParty => {
  const privateKey = syntheticKey(label);
  const checksummed = new Wallet(privateKey).address;
  return {
    entityId: generateLazyEntityId([checksummed], 1n).toLowerCase(),
    privateKey,
    address: checksummed.toLowerCase(),
  };
};

export const deriveDrillParties = (): DrillParties => {
  const [watched, counterparty] = [party('party-a'), party('party-b')].sort((left, right) =>
    BigInt(left.entityId) < BigInt(right.entityId) ? -1 : 1,
  );
  if (!watched || !counterparty) throw new Error('NATIVE_WATCHTOWER_PARTIES_MISSING');
  const tower = new Wallet(syntheticKey('tower'));
  return {
    watched, counterparty, towerKey: tower.privateKey, towerAddress: tower.address.toLowerCase(),
  };
};

export type DrillProofBody = Readonly<{
  watchSeed: string;
  leftResponseSeconds: bigint;
  rightResponseSeconds: bigint;
  offdeltas: readonly bigint[];
  tokenIds: readonly bigint[];
  transformers: readonly never[];
}>;

export const drillProofBody = (offdeltas: readonly bigint[], tokenId: bigint): DrillProofBody => ({
  watchSeed: WATCH_SEED,
  leftResponseSeconds: BigInt(RESPONSE_SECONDS),
  rightResponseSeconds: BigInt(RESPONSE_SECONDS),
  offdeltas,
  tokenIds: [tokenId],
  transformers: [],
});

/** The ABI form the Depository decodes: Int512 offdeltas as `{ high, low }`. */
export const proofBodyStruct = (body: DrillProofBody): ProofBodyStruct =>
  ({ ...body, offdeltas: body.offdeltas.map(encodeInt512), tokenIds: [...body.tokenIds], transformers: [...body.transformers] });

export const proofBodyHash = (body: DrillProofBody): string =>
  ethers.keccak256(abiCoder.encode([proofBodyParam], [proofBodyStruct(body)]));

/** Hash a dispute proof signer commits to; binds chain, Depository, account, nonce, side and body. */
export const disputeProofHash = (input: Readonly<{
  chainId: number;
  depository: string;
  accountKey: string;
  nonce: number;
  proposerIsLeft: boolean;
  bodyHash: string;
}>): string =>
  ethers.keccak256(abiCoder.encode(
    ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
    [DISPUTE_PROOF, input.chainId, input.depository, input.accountKey, input.nonce, input.proposerIsLeft, input.bodyHash, WATCH_SEED],
  ));

export type AppointmentInput = Readonly<{
  chainId: number;
  rpcUrl: string;
  depository: string;
  parties: DrillParties;
  finalBody: DrillProofBody;
  finalSignature: string;
  ownerAuthorizationHanko: string;
  runtimeSeed: string;
}>;

const remedyOf = (input: AppointmentInput): TowerCounterDisputeRemedy => ({
  version: 1,
  type: 'counter_dispute_remedy',
  rpcUrl: input.rpcUrl,
  chainId: input.chainId,
  depositoryAddress: input.depository,
  watchedEntityId: input.parties.watched.entityId,
  towerAddress: input.parties.towerAddress,
  lastResortWindowSeconds: LAST_RESORT_WINDOW_SECONDS,
  appointmentSequence: APPOINTMENT_SEQUENCE,
  ownerAuthorizationHanko: input.ownerAuthorizationHanko,
  // The drill closes a balance-only proof with no conditional payments.
  paymentSecrets: [],
  latestProof: {
    counterentity: input.parties.counterparty.entityId,
    finalNonce: FINAL_NONCE,
    proposerIsLeft: false,
    finalProofbody: {
      watchSeed: input.finalBody.watchSeed,
      leftResponseSeconds: input.finalBody.leftResponseSeconds,
      rightResponseSeconds: input.finalBody.rightResponseSeconds,
      offdeltas: [...input.finalBody.offdeltas],
      tokenIds: [...input.finalBody.tokenIds],
      transformers: [],
    },
    leftArguments: '0x',
    rightArguments: '0x',
    sig: input.finalSignature,
  },
});

/** Owner-signed delayed last-resort appointment holding the newest counter-proof for the offline wallet. */
export const buildDrillAppointment = async (
  input: AppointmentInput,
): Promise<{ appointment: TowerAppointmentV1; lookupKey: string }> => {
  const { watched, counterparty } = input.parties;
  const runtimeId = watched.address;
  const lookupKey = deriveRuntimeRecoveryActionLookupKey(runtimeId, input.runtimeSeed, watched.entityId, counterparty.entityId);
  const payload: TowerLastResortPayloadV1 = {
    triggerHint: `${watched.entityId}:${counterparty.entityId}`,
    encryptedRemedy: await encryptTowerPayloadForWatchSeed(encodeTowerCounterDisputeRemedy(remedyOf(input)), WATCH_SEED),
    watch: {
      rpcUrl: input.rpcUrl,
      chainId: input.chainId,
      depositoryAddress: input.depository,
      watchedEntityId: watched.entityId,
      counterentity: counterparty.entityId,
    },
    actionKind: 'counter_dispute_only',
    appointmentSequence: APPOINTMENT_SEQUENCE,
    proofNonce: FINAL_NONCE,
    proofBodyHash: proofBodyHash(input.finalBody),
    responseMode: 'last_resort',
    lastResortWindowSeconds: LAST_RESORT_WINDOW_SECONDS,
  };
  const bundle = {
    version: 1 as const,
    runtimeId,
    lookupKey,
    height: 9,
    createdAt: Date.now(),
    bundleHash: ethers.keccak256(ethers.toUtf8Bytes('native-tvm-watchtower-drill-bundle')),
    iv: '0x1234',
    ciphertext: '0xabcd',
  };
  const signedAt = Date.now();
  const message = buildTowerAppointmentOwnerMessage(runtimeId, 'delayed_last_resort', lookupKey, 0, bundle, signedAt, payload);
  const signature = await new Wallet(watched.privateKey).signMessage(message);
  return {
    lookupKey,
    appointment: {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle,
      lastResortPayload: payload,
      ownerProof: { runtimeId, signedAt, signature },
    },
  };
};

export const ownerAuthorizationHanko = (parties: DrillParties, authorizationHash: string): string =>
  buildSingleSignerHanko(parties.watched.entityId, authorizationHash, parties.watched.privateKey);
