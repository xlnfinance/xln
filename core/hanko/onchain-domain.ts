import { encodeSignedAmount, SIGNED_AMOUNT_ABI_COMPONENTS } from '../protocol/crypto/abi-money';
import { ethers } from 'ethers';
import { keccakHexHash } from '../protocol/crypto/keccak-text';
import { abiSchemaFromType, encodeAbiParams, type AbiSchema } from '../protocol/crypto/abi-encode';

export type DepositoryHankoDomain = Readonly<{
  chainId: number | bigint;
  depositoryAddress: string;
}>;

export type EntityRegistryHankoDomain = Readonly<{
  chainId: number | bigint;
  entityRegistryAddress: string;
  boardEpoch: number | bigint;
}>;

export type CooperativeUpdateDiff = Readonly<{
  tokenId: number | bigint;
  leftDiff: bigint;
  rightDiff: bigint;
  collateralDiff: bigint;
  ondeltaDiff: bigint;
}>;

export type WatchtowerCounterDisputeAuthorization = Readonly<{
  towerAddress: string;
  entityId: string;
  counterentity: string;
  finalNonce: number | bigint;
  finalProofbodyHash: string;
  lastResortWindowSeconds: number | bigint;
  appointmentSequence: number | bigint;
}>;

export type EntityTransferAuthorization = Readonly<{
  entityNumber: number | bigint;
  to: string;
  tokenId: number | bigint;
  amount: number | bigint;
  actionNonce: number | bigint;
}>;

export type ReleaseControlSharesAuthorization = Readonly<{
  entityNumber: number | bigint;
  recipientAddress: string;
  controlAmount: number | bigint;
  dividendAmount: number | bigint;
  purpose: string;
  actionNonce: number | bigint;
}>;

export type CancelEntityRegistryActionAuthorization = Readonly<{
  entityNumber: number | bigint;
  actionNonce: number | bigint;
  cancelledActionHash: string;
  cancelledActionKind: number | bigint;
}>;

export type BoardProposalAuthorization = Readonly<{
  entityId: string;
  newBoardHash: string;
  authority: number | bigint;
  actionNonce: number | bigint;
}>;

export type BoardProposalCancelAuthorization = Readonly<{
  entityId: string;
  proposedBoardHash: string;
  proposedBy: number | bigint;
  cancelledBy: number | bigint;
  actionNonce: number | bigint;
}>;

export const DEPOSITORY_BATCH_HANKO_DOMAIN = ethers.keccak256(ethers.toUtf8Bytes('XLN_DEPOSITORY_HANKO_V1'));
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();
const WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN = ethers.keccak256(
  ethers.toUtf8Bytes('XLN_WATCHTOWER_COUNTER_DISPUTE_V1'),
);
const ENTITY_TRANSFER_HANKO_LABEL = 'ENTITY_TRANSFER';
const RELEASE_CONTROL_SHARES_HANKO_LABEL = 'RELEASE_CONTROL_SHARES';
const CANCEL_ENTITY_PROVIDER_ACTION_HANKO_LABEL = 'CANCEL_ENTITY_PROVIDER_ACTION';
const BOARD_PROPOSAL_HANKO_DOMAIN = ethers.keccak256(ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1'));
const BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN = ethers.keccak256(
  ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1'),
);
// EntityRegistry.EntityRegistryActionKind. All four share one entity action nonce lane.
export const ENTITY_REGISTRY_ACTION_KIND = Object.freeze({
  entityTransfer: 0,
  releaseControlShares: 1,
  watchtowerMinSequence: 2,
  watchtowerPairMinSequence: 3,
} as const);
const MAX_ENTITY_REGISTRY_ACTION_KIND = BigInt(ENTITY_REGISTRY_ACTION_KIND.watchtowerPairMinSequence);

export const encodeSingleSignerFoundationBoardPayload = (recipientAddress: string): string =>
  ABI_CODER.encode(
    ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'],
    [[1, [ethers.zeroPadValue(requireAddress(recipientAddress, 'FOUNDATION_RECIPIENT'), 32)], [1], 0, 0, 0]],
  );

// Flat parameter lists go through the direct encoder (byte-identical to
// AbiCoder, differential-tested); inline tuple arrays stay on ethers.
const FAST_ABI_SCHEMAS = new Map<string, AbiSchema[]>();
const encodeParams = (types: readonly string[], values: readonly unknown[]): string => {
  const key = types.join(',');
  let schemas = FAST_ABI_SCHEMAS.get(key);
  if (!schemas) {
    schemas = types.map(abiSchemaFromType);
    FAST_ABI_SCHEMAS.set(key, schemas);
  }
  return encodeAbiParams(schemas, values);
};
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const requireUint = (value: number | bigint, label: string): bigint => {
  const normalized = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : -1n;
  if (normalized < 0n) throw new Error(`INVALID_HANKO_${label}:${String(value)}`);
  return normalized;
};

const requireAddress = (value: string, label: string): string => {
  if (!ethers.isAddress(value) || value === ZERO_ADDRESS) {
    throw new Error(`INVALID_HANKO_${label}:${value || 'missing'}`);
  }
  return value;
};

const requireBytes32 = (value: string, label: string): string => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || value === ethers.ZeroHash) {
    throw new Error(`INVALID_HANKO_${label}:${value || 'missing'}`);
  }
  return value;
};

const requireUintUpTo = (value: number | bigint, max: bigint, label: string): bigint => {
  const normalized = requireUint(value, label);
  if (normalized > max) throw new Error(`INVALID_HANKO_${label}:${normalized}`);
  return normalized;
};
const requireBoardAuthority = (value: number | bigint, label: string): bigint => requireUintUpTo(value, 3n, label);

const requireChainId = (value: number | bigint): bigint => {
  const chainId = requireUint(value, 'DOMAIN_CHAIN_ID');
  if (chainId === 0n) throw new Error('INVALID_HANKO_DOMAIN_CHAIN_ID:0');
  return chainId;
};

const requireDepositoryDomain = (
  domain: DepositoryHankoDomain,
): readonly [chainId: bigint, depositoryAddress: string] =>
  [requireChainId(domain.chainId), requireAddress(domain.depositoryAddress, 'DEPOSITORY_ADDRESS')];

const requireEntityRegistryDomain = (
  domain: EntityRegistryHankoDomain,
): readonly [chainId: bigint, entityRegistryAddress: string, boardEpoch: bigint] => [
  requireChainId(domain.chainId),
  requireAddress(domain.entityRegistryAddress, 'ENTITY_REGISTRY_ADDRESS'),
  requireUint(domain.boardEpoch, 'BOARD_EPOCH'),
];

export type CooperativeUpdateForgiveness = Readonly<{
  leftIsDebtor: boolean;
  tokenId: number | bigint;
  debtIndex: number | bigint;
  createdSeq: number | bigint;
}>;

const COOPERATIVE_UPDATE_DIFF_PARAM = ethers.ParamType.from({
  type: 'tuple[]',
  components: [
    { name: 'tokenId', type: 'uint256' },
    ...['leftDiff', 'rightDiff', 'collateralDiff', 'ondeltaDiff'].map(name => ({
      name,
      type: 'tuple',
      components: SIGNED_AMOUNT_ABI_COMPONENTS,
    })),
  ],
});

const COOPERATIVE_UPDATE_FORGIVENESS_PARAM = ethers.ParamType.from({
  type: 'tuple[]',
  components: [
    { name: 'leftIsDebtor', type: 'bool' },
    { name: 'tokenId', type: 'uint256' },
    { name: 'debtIndex', type: 'uint256' },
    { name: 'createdSeq', type: 'uint192' },
  ],
});

export const encodeCooperativeUpdateDiff = (diff: CooperativeUpdateDiff) => ({
  tokenId: diff.tokenId,
  leftDiff: encodeSignedAmount(diff.leftDiff),
  rightDiff: encodeSignedAmount(diff.rightDiff),
  collateralDiff: encodeSignedAmount(diff.collateralDiff),
  ondeltaDiff: encodeSignedAmount(diff.ondeltaDiff),
});

export const encodeCooperativeUpdateForgiveness = (forgive: CooperativeUpdateForgiveness) => ({
  leftIsDebtor: forgive.leftIsDebtor,
  tokenId: requireUint(forgive.tokenId, 'FORGIVE_TOKEN_ID'),
  debtIndex: requireUint(forgive.debtIndex, 'FORGIVE_DEBT_INDEX'),
  createdSeq: requireUint(forgive.createdSeq, 'FORGIVE_CREATED_SEQ'),
});

export const encodeCooperativeUpdateHankoPayload = (
  domain: DepositoryHankoDomain,
  accountKey: string,
  nonce: number | bigint,
  diffs: readonly CooperativeUpdateDiff[],
  forgiveDebts: readonly CooperativeUpdateForgiveness[],
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return ABI_CODER.encode(
    ['uint256', 'uint256', 'address', 'bytes', 'uint256', COOPERATIVE_UPDATE_DIFF_PARAM, COOPERATIVE_UPDATE_FORGIVENESS_PARAM],
    [
      0,
      chainId,
      depositoryAddress,
      accountKey,
      requireUint(nonce, 'NONCE'),
      diffs.map(encodeCooperativeUpdateDiff),
      forgiveDebts.map(encodeCooperativeUpdateForgiveness),
    ],
  );
};

export const encodeDisputeProofHankoPayload = (
  domain: DepositoryHankoDomain,
  accountKey: string,
  nonce: number | bigint,
  proposerIsLeft: boolean,
  proofbodyHash: string,
  watchSeed: string,
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return encodeParams(
    ['uint256', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
    [1, chainId, depositoryAddress, accountKey, requireUint(nonce, 'NONCE'), proposerIsLeft, proofbodyHash, watchSeed],
  );
};

export const encodeFinalDisputeProofHankoPayload = (
  domain: DepositoryHankoDomain,
  accountKey: string,
  finalNonce: number | bigint,
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return encodeParams(
    ['uint256', 'uint256', 'address', 'bytes', 'uint256'],
    [2, chainId, depositoryAddress, accountKey, requireUint(finalNonce, 'FINAL_NONCE')],
  );
};

export const encodeCooperativeDisputeProofHankoPayload = (
  domain: DepositoryHankoDomain,
  accountKey: string,
  nonce: number | bigint,
  proofbodyHash: string,
  starterInitialArgumentsHash: string,
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return encodeParams(
    ['uint256', 'uint256', 'address', 'bytes', 'uint256', 'bytes32', 'bytes32'],
    [
      3,
      chainId,
      depositoryAddress,
      accountKey,
      requireUint(nonce, 'NONCE'),
      proofbodyHash,
      starterInitialArgumentsHash,
    ],
  );
};

export const encodeDepositoryBatchHankoPayload = (
  domain: DepositoryHankoDomain,
  entityId: string,
  encodedBatch: string,
  nonce: number | bigint,
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return ethers.solidityPacked(
    ['bytes32', 'uint256', 'address', 'bytes32', 'bytes', 'uint256'],
    [DEPOSITORY_BATCH_HANKO_DOMAIN, chainId, depositoryAddress, requireBytes32(entityId, 'ENTITY_ID'), encodedBatch, requireUint(nonce, 'NONCE')],
  );
};

export const encodeWatchtowerCounterDisputeHankoPayload = (
  domain: DepositoryHankoDomain,
  authorization: WatchtowerCounterDisputeAuthorization,
): string => {
  const [chainId, depositoryAddress] = requireDepositoryDomain(domain);
  return encodeParams(
    ['bytes32', 'uint256', 'address', 'address', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'uint256', 'uint256'],
    [
      WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN,
      chainId,
      depositoryAddress,
      requireAddress(authorization.towerAddress, 'TOWER_ADDRESS'),
      authorization.entityId,
      authorization.counterentity,
      requireUint(authorization.finalNonce, 'FINAL_NONCE'),
      authorization.finalProofbodyHash,
      requireUint(authorization.lastResortWindowSeconds, 'LAST_RESORT_WINDOW'),
      requireUint(authorization.appointmentSequence, 'APPOINTMENT_SEQUENCE'),
    ],
  );
};

export const encodeEntityTransferHankoPayload = (
  domain: EntityRegistryHankoDomain,
  authorization: EntityTransferAuthorization,
): string => {
  const [chainId, entityRegistryAddress, boardEpoch] = requireEntityRegistryDomain(domain);
  return ethers.solidityPacked(
    ['string', 'uint256', 'address', 'uint256', 'uint256', 'address', 'uint256', 'uint256', 'uint256'],
    [
      ENTITY_TRANSFER_HANKO_LABEL,
      chainId,
      entityRegistryAddress,
      requireUint(authorization.entityNumber, 'ENTITY_NUMBER'),
      boardEpoch,
      requireAddress(authorization.to, 'TRANSFER_RECIPIENT'),
      requireUint(authorization.tokenId, 'TOKEN_ID'),
      requireUint(authorization.amount, 'AMOUNT'),
      requireUint(authorization.actionNonce, 'ACTION_NONCE'),
    ],
  );
};

export const encodeReleaseControlSharesHankoPayload = (
  domain: EntityRegistryHankoDomain,
  authorization: ReleaseControlSharesAuthorization,
): string => {
  const [chainId, entityRegistryAddress, boardEpoch] = requireEntityRegistryDomain(domain);
  return ethers.solidityPacked(
    ['string', 'uint256', 'address', 'uint256', 'uint256', 'address', 'uint256', 'uint256', 'bytes32', 'uint256'],
    [
      RELEASE_CONTROL_SHARES_HANKO_LABEL,
      chainId,
      entityRegistryAddress,
      requireUint(authorization.entityNumber, 'ENTITY_NUMBER'),
      boardEpoch,
      requireAddress(authorization.recipientAddress, 'RELEASE_RECIPIENT_ADDRESS'),
      requireUint(authorization.controlAmount, 'CONTROL_AMOUNT'),
      requireUint(authorization.dividendAmount, 'DIVIDEND_AMOUNT'),
      ethers.keccak256(ethers.toUtf8Bytes(authorization.purpose)),
      requireUint(authorization.actionNonce, 'ACTION_NONCE'),
    ],
  );
};

export const encodeCancelEntityRegistryActionHankoPayload = (
  domain: EntityRegistryHankoDomain,
  authorization: CancelEntityRegistryActionAuthorization,
): string => {
  const [chainId, entityRegistryAddress, boardEpoch] = requireEntityRegistryDomain(domain);
  const cancelledActionKind = requireUintUpTo(
    authorization.cancelledActionKind, MAX_ENTITY_REGISTRY_ACTION_KIND, 'CANCELLED_ACTION_KIND',
  );
  const cancelledActionHash = requireBytes32(authorization.cancelledActionHash, 'CANCELLED_ACTION_HASH');
  return ethers.solidityPacked(
    ['string', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint8'],
    [
      CANCEL_ENTITY_PROVIDER_ACTION_HANKO_LABEL,
      chainId,
      entityRegistryAddress,
      requireUint(authorization.entityNumber, 'ENTITY_NUMBER'),
      boardEpoch,
      requireUint(authorization.actionNonce, 'ACTION_NONCE'),
      cancelledActionHash,
      cancelledActionKind,
    ],
  );
};

export const encodeBoardProposalHankoPayload = (
  domain: EntityRegistryHankoDomain,
  authorization: BoardProposalAuthorization,
): string => {
  const [chainId, entityRegistryAddress, boardEpoch] = requireEntityRegistryDomain(domain);
  return encodeParams(
    ['bytes32', 'uint256', 'address', 'bytes32', 'uint256', 'bytes32', 'uint8', 'uint256'],
    [
      BOARD_PROPOSAL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      authorization.entityId,
      boardEpoch,
      authorization.newBoardHash,
      requireBoardAuthority(authorization.authority, 'BOARD_AUTHORITY'),
      requireUint(authorization.actionNonce, 'ACTION_NONCE'),
    ],
  );
};

export const encodeBoardProposalCancelHankoPayload = (
  domain: EntityRegistryHankoDomain,
  authorization: BoardProposalCancelAuthorization,
): string => {
  const [chainId, entityRegistryAddress, boardEpoch] = requireEntityRegistryDomain(domain);
  return encodeParams(
    ['bytes32', 'uint256', 'address', 'bytes32', 'uint256', 'bytes32', 'uint8', 'uint8', 'uint256'],
    [
      BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      authorization.entityId,
      boardEpoch,
      authorization.proposedBoardHash,
      requireBoardAuthority(authorization.proposedBy, 'PROPOSED_BY'),
      requireBoardAuthority(authorization.cancelledBy, 'CANCELLED_BY'),
      requireUint(authorization.actionNonce, 'ACTION_NONCE'),
    ],
  );
};

/** The digest a Hanko signs for each payload above. */
const digestOf = <Args extends unknown[]>(encode: (...args: Args) => string) =>
  (...args: Args): string => keccakHexHash(encode(...args));

export const hashCooperativeUpdateHankoPayload = digestOf(encodeCooperativeUpdateHankoPayload);
export const hashDisputeProofHankoPayload = digestOf(encodeDisputeProofHankoPayload);
export const hashFinalDisputeProofHankoPayload = digestOf(encodeFinalDisputeProofHankoPayload);
export const hashCooperativeDisputeProofHankoPayload = digestOf(encodeCooperativeDisputeProofHankoPayload);
export const hashDepositoryBatchHankoPayload = digestOf(encodeDepositoryBatchHankoPayload);
export const hashWatchtowerCounterDisputeHankoPayload = digestOf(encodeWatchtowerCounterDisputeHankoPayload);
export const hashEntityTransferHankoPayload = digestOf(encodeEntityTransferHankoPayload);
export const hashReleaseControlSharesHankoPayload = digestOf(encodeReleaseControlSharesHankoPayload);
export const hashCancelEntityRegistryActionHankoPayload = digestOf(encodeCancelEntityRegistryActionHankoPayload);
export const hashBoardProposalHankoPayload = digestOf(encodeBoardProposalHankoPayload);
export const hashBoardProposalCancelHankoPayload = digestOf(encodeBoardProposalCancelHankoPayload);
