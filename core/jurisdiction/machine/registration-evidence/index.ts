import {
  canonicalConsensusValuesEqual,
  encodeCanonicalConsensusBytes,
} from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { ethers } from 'ethers';

import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { EntityRegistry__factory } from '../../../../jurisdictions/typechain-types';
import { verifyCanonicalReceiptProof, type AuthenticatedRpcLog } from '../receipt-codec';

import type { CertifiedRegistrationEvidence, JReplica } from '../../../types/jurisdiction-runtime';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { getCertifiedBoardStackKey, resolveStackCertifiedRegisteredBoardRecord } from '../board-registry';

const FOUNDATION_ENTITY_ID = ethers.toBeHex(1n, 32).toLowerCase();
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const LOCAL_J_AUTHORITY_RUNTIME_TX = Symbol('xln.runtime.j-authority.local');
const entityRegistryInterface = EntityRegistry__factory.createInterface();
const MAX_RECEIPT_BYTES = 1_048_576;
const MAX_RECEIPT_DATA_BYTES = 65_536;
const MAX_PROOF_NODES = 128;
const MAX_PROOF_NODE_BYTES = 1_048_576;
const MAX_TOTAL_PROOF_BYTES = 2_097_152;

const bytes32 = (value: unknown, label: string): string => {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`J_AUTHORITY_${label}_INVALID:${normalized || 'missing'}`);
  }
  return normalized;
};

const address = (value: unknown, label: string): string => {
  try {
    return ethers.getAddress(String(value ?? '')).toLowerCase();
  } catch {
    throw new Error(`J_AUTHORITY_${label}_INVALID:${String(value ?? '')}`);
  }
};

const safeInt = (value: unknown, label: string): number => {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new Error(`J_AUTHORITY_${label}_INVALID:${String(value)}`);
  }
  return result;
};

const canonicalHex = (value: unknown, label: string, maxBytes: number): string => {
  const candidate = String(value ?? '');
  if (!/^0x(?:[0-9a-f]{2})*$/.test(candidate)) {
    throw new Error(`J_AUTHORITY_${label}_INVALID`);
  }
  const byteLength = (candidate.length - 2) / 2;
  if (byteLength > maxBytes) {
    throw new Error(`J_AUTHORITY_${label}_OVERSIZED:${byteLength}:${maxBytes}`);
  }
  return candidate;
};

const evidenceBody = (
  evidence: CertifiedRegistrationEvidence,
): Omit<CertifiedRegistrationEvidence, 'witnessSignature'> => {
  const { witnessSignature: _witnessSignature, ...body } = evidence;
  return body;
};

export const registrationEvidenceKey = (stackKey: string, entityId: string): string =>
  `${bytes32(stackKey, 'STACK_KEY')}:${bytes32(entityId, 'ENTITY_ID')}`;

/** Hashes of the active board of a registered Entity and of the board before it, as this Runtime saw them on the chain. */
export const getChainBoardHashes = (
  env: RuntimeReplica,
  entityId: string,
  evidence: Pick<CertifiedRegistrationEvidence, 'boardHash'>,
  jurisdiction: Parameters<typeof resolveStackCertifiedRegisteredBoardRecord>[2],
): string[] => {
  const record = resolveStackCertifiedRegisteredBoardRecord(env, entityId, jurisdiction);
  if (!record) return [evidence.boardHash.toLowerCase()];
  const active = record.boardHash.toLowerCase();
  if (active === ZERO_BYTES32) return [evidence.boardHash.toLowerCase()];
  const previous = record.previousBoardHash.toLowerCase();
  return previous !== ZERO_BYTES32 && previous !== active ? [active, previous] : [active];
};

const buildRegistrationEvidenceRawLogDigest = (
  value: Pick<
    CertifiedRegistrationEvidence,
    | 'emitter'
    | 'topics'
    | 'data'
    | 'activationHeight'
    | 'blockHash'
    | 'transactionHash'
    | 'transactionIndex'
    | 'logIndex'
  >,
): string =>
  keccakBytesHash(
      encodeCanonicalConsensusBytes({
        domain: 'xln.j-authority.raw-log.v1',
        emitter: address(value.emitter, 'EMITTER'),
        topics: value.topics.map((topic, index) => bytes32(topic, `TOPIC_${index}`)),
        data: ethers.hexlify(ethers.getBytes(value.data)).toLowerCase(),
        activationHeight: safeInt(value.activationHeight, 'ACTIVATION_HEIGHT'),
        blockHash: bytes32(value.blockHash, 'BLOCK_HASH'),
        transactionHash: bytes32(value.transactionHash, 'TRANSACTION_HASH'),
        transactionIndex: safeInt(value.transactionIndex, 'TRANSACTION_INDEX'),
        logIndex: safeInt(value.logIndex, 'LOG_INDEX'),
      }),
  );

export const buildRegistrationEvidenceDigest = (evidence: CertifiedRegistrationEvidence): string =>
  keccakBytesHash(
      encodeCanonicalConsensusBytes({
        domain: 'xln.j-authority.witness.v1',
        evidence: evidenceBody(evidence),
      }),
  );

export const computeRegistrationEvidenceHash = (evidence: CertifiedRegistrationEvidence): string =>
  keccakBytesHash(
      encodeCanonicalConsensusBytes({
        domain: 'xln.j-authority.evidence.v1',
        evidence,
      }),
  );

export const computeRegistrationEvidenceClaimHash = (evidence: CertifiedRegistrationEvidence): string =>
  keccakBytesHash(
      encodeCanonicalConsensusBytes({
        domain: 'xln.j-authority.receipt-claim.v1',
        version: evidence.version,
        source: evidence.source,
        stackKey: evidence.stackKey,
        entityId: evidence.entityId,
        boardHash: evidence.boardHash,
        activationHeight: evidence.activationHeight,
        blockHash: evidence.blockHash,
        transactionHash: evidence.transactionHash,
        transactionIndex: evidence.transactionIndex,
        logIndex: evidence.logIndex,
        emitter: evidence.emitter,
        topics: evidence.topics,
        data: evidence.data,
        rawLogDigest: evidence.rawLogDigest,
        ...(evidence.receiptKind === 'tron-rpc-attested' ? {
          receiptKind: evidence.receiptKind,
          chainId: evidence.chainId,
          finality: evidence.finality,
        } : {
          receiptsRoot: evidence.receiptsRoot,
          encodedReceipt: evidence.encodedReceipt,
          receiptProofNodes: evidence.receiptProofNodes,
        }),
        receiptLogIndex: evidence.receiptLogIndex,
      }),
  );

const jReplicaStackKey = (replica: JReplica): string | null => {
  const chainId = replica.chainId;
  const depositoryAddress = replica.contracts?.depository;
  const entityRegistryAddress = replica.contracts?.entityRegistry;
  if (!chainId || !depositoryAddress || !entityRegistryAddress) return null;
  return getCertifiedBoardStackKey({ chainId, depositoryAddress, entityRegistryAddress });
};

const registrationReceiptFields = (replica: JReplica, source: string, log: AuthenticatedRpcLog) => {
  const native = log.nativeRpcAttestation;
  if (replica.watcherReceiptCommitment === 'tron-rpc-attested') {
    if (!native || log.receiptProof) {
      throw new Error(`J_AUTHORITY_NATIVE_RPC_ATTESTATION_MISSING:${source}:${log.blockNumber}:${log.index}`);
    }
    return { receiptKind: 'tron-rpc-attested' as const, chainId: native.chainId,
      rpcEndpointHash: native.rpcEndpointHash, finality: native.finality,
      transactionIndex: native.transactionIndex, receiptLogIndex: native.receiptLogIndex };
  }
  if (native) throw new Error('J_AUTHORITY_RECEIPT_COMMITMENT_MISMATCH');
  const proof = log.receiptProof;
  if (!proof) throw new Error(`J_AUTHORITY_RECEIPT_MPT_PROOF_MISSING:${source}:${log.blockNumber}:${log.index}`);
  return { transactionIndex: proof.transactionIndex, receiptsRoot: proof.receiptsRoot.toLowerCase(),
    encodedReceipt: proof.encodedReceipt.toLowerCase(),
    receiptProofNodes: proof.proofNodes.map(node => node.toLowerCase()), receiptLogIndex: proof.receiptLogIndex };
};

export const buildCertifiedRegistrationEvidence = (
  env: RuntimeReplica,
  replica: JReplica,
  source: CertifiedRegistrationEvidence['source'],
  log: AuthenticatedRpcLog,
  finality: {
    observedThroughHeight: number;
    observedTipBlockHash: string;
    observedHeadHeight: number;
    confirmationDepth: number;
  },
): CertifiedRegistrationEvidence => {
  const stackKey = jReplicaStackKey(replica);
  if (!stackKey) throw new Error('J_AUTHORITY_LOCAL_STACK_INCOMPLETE');
  const receipt = registrationReceiptFields(replica, source, log);
  if (!env.runtimeId) throw new Error('J_AUTHORITY_WITNESS_RUNTIME_MISSING');
  const parsed = entityRegistryInterface.parseLog({ topics: log.topics, data: log.data });
  if (!parsed || parsed.name !== source) {
    throw new Error(`J_AUTHORITY_EVENT_TYPE_MISMATCH:${source}:${parsed?.name ?? 'unknown'}`);
  }
  const entityId = source === 'EntityRegistered' ? bytes32(parsed.args[0], 'EVENT_ENTITY_ID') : FOUNDATION_ENTITY_ID;
  const boardHash =
    source === 'EntityRegistered'
      ? bytes32(parsed.args[2], 'EVENT_BOARD_HASH')
      : bytes32(parsed.args[1], 'EVENT_BOARD_HASH');
  const unsigned: CertifiedRegistrationEvidence = {
    version: 1,
    source,
    stackKey,
    entityId,
    boardHash,
    activationHeight: log.blockNumber,
    blockHash: log.blockHash.toLowerCase(),
    transactionHash: log.transactionHash.toLowerCase(),
    logIndex: log.index,
    emitter: log.address.toLowerCase(),
    topics: log.topics.map(topic => topic.toLowerCase()),
    data: log.data.toLowerCase(),
    rawLogDigest: ZERO_BYTES32,
    ...receipt,
    observedThroughHeight: finality.observedThroughHeight,
    observedTipBlockHash: finality.observedTipBlockHash.toLowerCase(),
    observedHeadHeight: finality.observedHeadHeight,
    confirmationDepth: finality.confirmationDepth,
    witnessRuntimeId: address(env.runtimeId, 'WITNESS'),
    witnessSignature: '0x',
  };
  unsigned.rawLogDigest = buildRegistrationEvidenceRawLogDigest(unsigned);
  unsigned.witnessSignature = signAccountFrame(
    env,
    unsigned.witnessRuntimeId,
    buildRegistrationEvidenceDigest(unsigned),
  ).toLowerCase();
  assertRegistrationEvidenceEnvelope(env, unsigned);
  return unsigned;
};

const assertExactLocalStack = (env: RuntimeReplica, evidence: CertifiedRegistrationEvidence): JReplica => {
  const matches = Array.from(env.state.jReplicas.values()).filter(replica => jReplicaStackKey(replica) === evidence.stackKey);
  const [replica] = matches;
  if (matches.length !== 1 || !replica) {
    throw new Error(`J_AUTHORITY_STACK_LOCAL_MATCH_INVALID:${evidence.stackKey}:${matches.length}`);
  }
  const entityRegistry = replica.contracts?.entityRegistry;
  if (address(entityRegistry, 'LOCAL_ENTITY_REGISTRY') !== evidence.emitter) {
    throw new Error(`J_AUTHORITY_EMITTER_STACK_MISMATCH:${evidence.emitter}:${String(entityRegistry)}`);
  }
  return replica;
};

const assertDecodedRegistrationLog = (evidence: CertifiedRegistrationEvidence): void => {
  const parsed = entityRegistryInterface.parseLog({ topics: evidence.topics, data: evidence.data });
  if (!parsed || parsed.name !== evidence.source) {
    throw new Error(`J_AUTHORITY_EVENT_TYPE_MISMATCH:${evidence.source}:${parsed?.name ?? 'unknown'}`);
  }
  const entityId =
    evidence.source === 'EntityRegistered' ? bytes32(parsed.args[0], 'EVENT_ENTITY_ID') : FOUNDATION_ENTITY_ID;
  const boardHash =
    evidence.source === 'EntityRegistered'
      ? bytes32(parsed.args[2], 'EVENT_BOARD_HASH')
      : bytes32(parsed.args[1], 'EVENT_BOARD_HASH');
  if (evidence.source === 'EntityRegistered') {
    const entityNumber = BigInt(parsed.args[1]);
    if (entityNumber <= 0n || entityNumber !== BigInt(entityId)) {
      throw new Error(`J_AUTHORITY_ENTITY_NUMBER_MISMATCH:${entityId}:${entityNumber}`);
    }
  }
  if (entityId !== evidence.entityId || boardHash !== evidence.boardHash) {
    throw new Error(
      `J_AUTHORITY_EVENT_BODY_MISMATCH:entity=${entityId}:${evidence.entityId}:` +
        `board=${boardHash}:${evidence.boardHash}`,
    );
  }
};

const assertRegistrationEvidenceEnvelope = (
  env: RuntimeReplica,
  evidence: CertifiedRegistrationEvidence,
): void => {
  if (evidence.version !== 1) throw new Error(`J_AUTHORITY_VERSION_INVALID:${String(evidence.version)}`);
  if (evidence.source !== 'EntityRegistered' && evidence.source !== 'FoundationBootstrapped') {
    throw new Error(`J_AUTHORITY_SOURCE_INVALID:${String(evidence.source)}`);
  }
  if (!Array.isArray(evidence.topics)) {
    throw new Error('J_AUTHORITY_RECEIPT_PROOF_SHAPE_INVALID');
  }
  if (evidence.topics.length === 0 || evidence.topics.length > 4) {
    throw new Error(`J_AUTHORITY_TOPIC_COUNT_INVALID:${evidence.topics.length}`);
  }
  const data = canonicalHex(evidence.data, 'EVENT_DATA', MAX_RECEIPT_DATA_BYTES);
  const receipt = canonicalRegistrationReceipt(evidence);
  const witnessSignature = canonicalHex(evidence.witnessSignature, 'WITNESS_SIGNATURE', 65);
  const canonical = {
    stackKey: bytes32(evidence.stackKey, 'STACK_KEY'),
    entityId: bytes32(evidence.entityId, 'ENTITY_ID'),
    boardHash: bytes32(evidence.boardHash, 'BOARD_HASH'),
    blockHash: bytes32(evidence.blockHash, 'BLOCK_HASH'),
    transactionHash: bytes32(evidence.transactionHash, 'TRANSACTION_HASH'),
    observedTipBlockHash: bytes32(evidence.observedTipBlockHash, 'OBSERVED_TIP_HASH'),
    rawLogDigest: bytes32(evidence.rawLogDigest, 'RAW_LOG_DIGEST'),
    emitter: address(evidence.emitter, 'EMITTER'),
    witnessRuntimeId: address(evidence.witnessRuntimeId, 'WITNESS'),
    activationHeight: safeInt(evidence.activationHeight, 'ACTIVATION_HEIGHT'),
    transactionIndex: safeInt(evidence.transactionIndex, 'TRANSACTION_INDEX'),
    logIndex: safeInt(evidence.logIndex, 'LOG_INDEX'),
    receiptLogIndex: safeInt(evidence.receiptLogIndex, 'RECEIPT_LOG_INDEX'),
    observedThroughHeight: safeInt(evidence.observedThroughHeight, 'OBSERVED_THROUGH_HEIGHT'),
    observedHeadHeight: safeInt(evidence.observedHeadHeight, 'OBSERVED_HEAD_HEIGHT'),
    confirmationDepth: safeInt(evidence.confirmationDepth, 'CONFIRMATION_DEPTH'),
    topics: evidence.topics.map((topic, index) => bytes32(topic, `TOPIC_${index}`)),
    data,
    ...receipt,
    witnessSignature,
  };
  for (const [field, value] of Object.entries(canonical)) {
    const actual = evidence[field as keyof CertifiedRegistrationEvidence];
    if (!canonicalConsensusValuesEqual(actual, value)) {
      throw new Error(`J_AUTHORITY_NON_CANONICAL_FIELD:${field}`);
    }
  }
  if (canonical.witnessSignature.length !== 132) {
    throw new Error(`J_AUTHORITY_WITNESS_SIGNATURE_LENGTH_INVALID:${canonical.witnessSignature.length}`);
  }
  if (canonical.activationHeight < 1 || evidence.receiptsRoot === ZERO_BYTES32) {
    throw new Error(`J_AUTHORITY_UNCOMMITTED_RECEIPT:${canonical.activationHeight}:${evidence.receiptsRoot}`);
  }
  if (
    canonical.observedThroughHeight < canonical.activationHeight ||
    canonical.observedHeadHeight - canonical.activationHeight < canonical.confirmationDepth ||
    canonical.observedThroughHeight > canonical.observedHeadHeight - canonical.confirmationDepth
  ) {
    throw new Error(
      `J_AUTHORITY_FINALITY_INSUFFICIENT:${canonical.activationHeight}:` +
        `${canonical.observedThroughHeight}:${canonical.observedHeadHeight}:${canonical.confirmationDepth}`,
    );
  }
  if (!env.runtimeId || canonical.witnessRuntimeId !== address(env.runtimeId, 'RUNTIME_ID')) {
    throw new Error(`J_AUTHORITY_WITNESS_RUNTIME_MISMATCH:${canonical.witnessRuntimeId}:${env.runtimeId ?? 'missing'}`);
  }
  const localReplica = assertExactLocalStack(env, evidence);
  assertReceiptPolicy(localReplica, evidence);
  const trustedConfirmationDepth = safeInt(localReplica.watcherConfirmationDepth, 'LOCAL_CONFIRMATION_DEPTH');
  if (canonical.confirmationDepth !== trustedConfirmationDepth) {
    throw new Error(`J_AUTHORITY_FINALITY_POLICY_MISMATCH:${canonical.confirmationDepth}:${trustedConfirmationDepth}`);
  }
  if (buildRegistrationEvidenceRawLogDigest(evidence) !== evidence.rawLogDigest) {
    throw new Error(`J_AUTHORITY_RAW_LOG_DIGEST_MISMATCH:${evidence.entityId}`);
  }
  assertDecodedRegistrationLog(evidence);
  if (
    !verifyAccountSignature(
      env,
      evidence.witnessRuntimeId,
      buildRegistrationEvidenceDigest(evidence),
      evidence.witnessSignature,
    )
  ) {
    throw new Error(`J_AUTHORITY_WITNESS_SIGNATURE_INVALID:${evidence.witnessRuntimeId}`);
  }
};

const canonicalRegistrationReceipt = (evidence: CertifiedRegistrationEvidence) => {
  if (evidence.receiptKind === 'tron-rpc-attested') {
    if (evidence.finality !== 'tron-solidified') throw new Error('J_AUTHORITY_NATIVE_FINALITY_INVALID');
    if (['receiptsRoot', 'encodedReceipt', 'receiptProofNodes'].some(field => Object.hasOwn(evidence, field))) {
      throw new Error('J_AUTHORITY_NATIVE_MPT_FIELDS_FORBIDDEN');
    }
    return { receiptKind: evidence.receiptKind, finality: evidence.finality,
      chainId: safeInt(evidence.chainId, 'CHAIN_ID'), rpcEndpointHash: bytes32(evidence.rpcEndpointHash, 'RPC_ENDPOINT_HASH') };
  }
  if (evidence.receiptKind !== undefined || !Array.isArray(evidence.receiptProofNodes)) {
    throw new Error('J_AUTHORITY_RECEIPT_PROOF_SHAPE_INVALID');
  }
  if (evidence.receiptProofNodes.length === 0 || evidence.receiptProofNodes.length > MAX_PROOF_NODES) {
    throw new Error(`J_AUTHORITY_PROOF_NODE_COUNT_INVALID:${evidence.receiptProofNodes.length}`);
  }
  const receiptProofNodes = evidence.receiptProofNodes.map((node, index) =>
    canonicalHex(node, `PROOF_NODE_${index}`, MAX_PROOF_NODE_BYTES));
  const total = receiptProofNodes.reduce((sum, node) => sum + (node.length - 2) / 2, 0);
  if (total > MAX_TOTAL_PROOF_BYTES) throw new Error(`J_AUTHORITY_PROOF_OVERSIZED:${total}:${MAX_TOTAL_PROOF_BYTES}`);
  return { receiptsRoot: bytes32(evidence.receiptsRoot, 'RECEIPTS_ROOT'),
    encodedReceipt: canonicalHex(evidence.encodedReceipt, 'ENCODED_RECEIPT', MAX_RECEIPT_BYTES), receiptProofNodes };
};

const assertReceiptPolicy = (replica: JReplica, evidence: CertifiedRegistrationEvidence): void => {
  // This policy is JReplica-owned and committed. A witness signature cannot
  // downgrade an EVM stack to RPC trust, including after WAL restoration.
  if ((replica.watcherReceiptCommitment === 'tron-rpc-attested') !== (evidence.receiptKind === 'tron-rpc-attested')) {
    throw new Error('J_AUTHORITY_RECEIPT_COMMITMENT_MISMATCH');
  }
  if (evidence.receiptKind !== 'tron-rpc-attested') return;
  // The server is a live choice of the owner and never committed (replaceJurisdictionRpc), so the evidence names the one
  // that was read, and only the signature of this Runtime vouches for it.
  if (evidence.chainId !== replica.chainId) throw new Error('J_AUTHORITY_NATIVE_CHAIN_MISMATCH');
  if (evidence.confirmationDepth !== 0) throw new Error('J_AUTHORITY_NATIVE_FINALITY_DEPTH_INVALID');
};

const assertReceiptContainsRawLog = async (
  evidence: Extract<CertifiedRegistrationEvidence, { receiptsRoot: string }>,
): Promise<void> => {
  const { RLP } = await import('@ethereumjs/rlp');
  const encoded = ethers.getBytes(evidence.encodedReceipt);
  const payload = encoded[0] !== undefined && encoded[0] <= 0x7f ? encoded.slice(1) : encoded;
  const decoded = RLP.decode(payload) as unknown;
  if (!Array.isArray(decoded) || !Array.isArray(decoded[3])) {
    throw new Error('J_AUTHORITY_RECEIPT_LOGS_INVALID');
  }
  const rawLog = decoded[3][evidence.receiptLogIndex] as unknown;
  if (!Array.isArray(rawLog) || rawLog.length !== 3 || !Array.isArray(rawLog[1])) {
    throw new Error(`J_AUTHORITY_RECEIPT_LOG_MISSING:${evidence.receiptLogIndex}`);
  }
  const receiptAddress = address(ethers.hexlify(rawLog[0] as Uint8Array), 'RECEIPT_LOG_EMITTER');
  const receiptTopics = (rawLog[1] as Uint8Array[]).map((topic, index) =>
    bytes32(ethers.hexlify(topic), `RECEIPT_TOPIC_${index}`),
  );
  const receiptData = ethers.hexlify(rawLog[2] as Uint8Array).toLowerCase();
  if (
    receiptAddress !== evidence.emitter ||
    !canonicalConsensusValuesEqual(receiptTopics, evidence.topics) ||
    receiptData !== evidence.data.toLowerCase()
  ) {
    throw new Error(`J_AUTHORITY_RECEIPT_LOG_MISMATCH:${evidence.transactionHash}:${evidence.logIndex}`);
  }
};

export const assertCertifiedRegistrationEvidence = async (
  env: RuntimeReplica,
  evidence: CertifiedRegistrationEvidence,
): Promise<void> => {
  assertRegistrationEvidenceEnvelope(env, evidence);
  if (evidence.receiptKind === 'tron-rpc-attested') return;
  await verifyCanonicalReceiptProof({
    receiptsRoot: evidence.receiptsRoot,
    transactionIndex: evidence.transactionIndex,
    encodedReceipt: evidence.encodedReceipt,
    proofNodes: evidence.receiptProofNodes,
  });
  await assertReceiptContainsRawLog(evidence);
};

export const freezeCertifiedRegistrationEvidence = (
  evidence: CertifiedRegistrationEvidence,
): CertifiedRegistrationEvidence => {
  Object.freeze(evidence.topics);
  if (evidence.receiptKind !== 'tron-rpc-attested') Object.freeze(evidence.receiptProofNodes);
  return Object.freeze(evidence);
};

export const assertCertifiedRegistrationEvidenceStore = async (env: RuntimeReplica): Promise<void> => {
  const store = env.infrastructure?.certifiedRegistrationEvidence;
  if (store !== undefined && !(store instanceof Map)) {
    throw new Error('J_AUTHORITY_STORE_TYPE_INVALID');
  }
  for (const [key, evidence] of store ?? []) {
    const expectedKey = registrationEvidenceKey(evidence.stackKey, evidence.entityId);
    if (key !== expectedKey) throw new Error(`J_AUTHORITY_STORE_KEY_MISMATCH:${key}:${expectedKey}`);
    await assertCertifiedRegistrationEvidence(env, evidence);
    freezeCertifiedRegistrationEvidence(evidence);
  }
};

type LocalJAuthorityRuntimeTx = Extract<
  RuntimeTx,
  {
    type: 'recordAuthenticatedJAuthority' | 'observeJRange' | 'advanceJWatcherCursor' | 'rewindJHistory';
  }
>;

export const markLocalJAuthorityRuntimeTx = <T extends LocalJAuthorityRuntimeTx>(tx: T): T => {
  Object.defineProperty(tx, LOCAL_J_AUTHORITY_RUNTIME_TX, { value: true, enumerable: false });
  return tx;
};

export const assertJAuthorityRuntimeTxAuthorized = (runtimeTx: RuntimeTx, replay: boolean): void => {
  if (
    runtimeTx.type !== 'recordAuthenticatedJAuthority' &&
    runtimeTx.type !== 'observeJRange' &&
    runtimeTx.type !== 'advanceJWatcherCursor' &&
    runtimeTx.type !== 'rewindJHistory'
  )
    return;
  if (replay || (runtimeTx as RuntimeTx & { [LOCAL_J_AUTHORITY_RUNTIME_TX]?: boolean })[LOCAL_J_AUTHORITY_RUNTIME_TX])
    return;
  throw new Error(`J_AUTHORITY_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED:${runtimeTx.type}`);
};
