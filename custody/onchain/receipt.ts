import { provenance } from './provenance';
import { decodeRlp, getBytes, isHexString, toQuantity, ZeroHash } from 'ethers';
import type { EntityState } from '../../core/entity/types';
import { jurisdictionHeaderHash } from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { getCertifiedBoardStackKey } from '../../core/jurisdiction/machine/board-registry';
import { getJurisdictionStackId, requireJurisdictionChainId } from '../../core/jurisdiction/machine/jurisdiction-stack';
import { getEntityCertifiedJAnchor } from '../../core/jurisdiction/machine/local-history';
import {
  verifyCanonicalReceiptProof,
  type CanonicalReceiptMptProof,
} from '../../core/jurisdiction/machine/receipt-codec';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';

const topic = Depository__factory.createInterface().getEvent('HankoBatchProcessed').topicHash;
const verified = Symbol('custody.hanko-receipt');
export type VerifiedHankoBatch = Readonly<{
  [verified]: true;
  issuer: string;
  batchHash: string;
  nonce: bigint;
  chainId: number;
  depository: string;
  stackKey: string;
  height: number;
  blockHash: string;
  timestamp: number;
}>;

export type HankoReceiptEvidence = {
  header: Record<string, unknown>;
  proof: CanonicalReceiptMptProof;
  /** Ascending headers after the receipt block through the anchor, inclusive. */
  descendants?: readonly Record<string, unknown>[];
};

/** An older block that our own daemon has proven from the observer's finalized tip by parent hashes. */
export type ReceiptAnchor = Readonly<{ height: number; blockHash: string }>;

const sources = provenance<{ observer: EntityState; scope: string }>();

// The local committed entity owns finality. Neither the RPC header nor its MPT root can establish it.
export function localAnchor(observer: EntityState) {
  const anchor = getEntityCertifiedJAnchor(observer);
  const jurisdiction = observer.config.jurisdiction;
  const board = observer.certifiedBoardState;
  if (
    !anchor ||
    !jurisdiction ||
    !board ||
    anchor.jurisdictionRef !== getJurisdictionStackId(jurisdiction) ||
    board.stackKey !== getCertifiedBoardStackKey(jurisdiction) ||
    board.finalizedJHeight !== anchor.height ||
    board.finalizedJBlockHash !== anchor.hash ||
    board.eventHistoryRoot !== anchor.eventHistoryRoot
  ) {
    throw new Error('CUSTODY_RECEIPT_ANCHOR_MISMATCH');
  }
  return {
    height: anchor.height,
    blockHash: anchor.hash,
    stackKey: board.stackKey,
    chainId: requireJurisdictionChainId(jurisdiction.chainId),
    depository: jurisdiction.depositoryAddress.toLowerCase(),
    scope: [
      observer.entityId,
      board.stackKey,
      board.boardRegistryRoot,
      anchor.eventHistoryRoot,
      anchor.height,
      anchor.hash,
    ].join(':'),
  };
}

export function assertVerifiedHankoBatch(
  value: unknown,
  observerState: EntityState,
): asserts value is VerifiedHankoBatch {
  const source = sources.read(value);
  if (!source || source.observer !== observerState || localAnchor(source.observer).scope !== source.scope)
    throw new Error('CUSTODY_RECEIPT_NOT_VERIFIED');
}

function processedBatch(encoded: string, index: number, depository: string) {
  const bytes = getBytes(encoded);
  const receipt = decodeRlp(bytes[0] !== undefined && bytes[0] <= 0x7f ? bytes.subarray(1) : bytes);
  if (!Array.isArray(receipt) || receipt[0] !== '0x01' || !Array.isArray(receipt[3]))
    throw new Error('CUSTODY_RECEIPT_FAILED');
  const log = receipt[3][index];
  if (!Array.isArray(log) || log.length !== 3 || log[0] !== depository || !Array.isArray(log[1]))
    throw new Error('CUSTODY_RECEIPT_LOG_MISMATCH');
  const [event, issuer, batchHash] = log[1];
  const data = log[2];
  if (
    event !== topic ||
    log[1].length !== 3 ||
    !isHexString(issuer, 32) ||
    issuer === ZeroHash ||
    !isHexString(batchHash, 32) ||
    batchHash === ZeroHash ||
    !isHexString(data, 32) ||
    data === ZeroHash
  )
    throw new Error('CUSTODY_RECEIPT_BATCH_INVALID');
  return { issuer, batchHash, nonce: BigInt(data) };
}

// A finalized poll can cover several blocks. Hash each child back to its authenticated
// parent while keeping the timestamp and height of the actual deposit.
function receiptBlock(anchor: ReceiptAnchor & { chainId: number }, { header, descendants = [] }: HankoReceiptEvidence) {
  if (!Array.isArray(descendants) || descendants.length > 256 || descendants.length >= anchor.height)
    throw new Error('CUSTODY_RECEIPT_RANGE');
  const origin = { ...header };
  const height = anchor.height - descendants.length;
  let blockHash = anchor.blockHash;
  let timestamp = Number.MAX_SAFE_INTEGER;
  for (let i = descendants.length; i >= 0; i--) {
    const block = i === 0 ? origin : { ...descendants[i - 1] };
    if (
      block['number'] !== toQuantity(height + i) ||
      block['hash'] !== blockHash ||
      jurisdictionHeaderHash(block, anchor.chainId) !== blockHash
    )
      throw new Error('CUSTODY_RECEIPT_HEADER_MISMATCH');
    const seconds = Number(block['timestamp']);
    if (
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      seconds > timestamp ||
      block['timestamp'] !== toQuantity(seconds)
    )
      throw new Error('CUSTODY_RECEIPT_TIMESTAMP');
    timestamp = seconds;
    if (i > 0) {
      const parent = block['parentHash'];
      if (!isHexString(parent, 32)) throw new Error('CUSTODY_RECEIPT_PARENT');
      blockHash = parent;
    }
  }
  return { height, blockHash, timestamp, root: origin['receiptsRoot'] };
}

/** Untrusted RLP hint extracted only to fetch the payer's certified-board proof in one snapshot. */
export function peekReceiptBatchIssuer(encodedReceipt: string, receiptLogIndex: number): string {
  const bytes = getBytes(encodedReceipt);
  const receipt = decodeRlp(bytes[0] !== undefined && bytes[0] <= 0x7f ? bytes.subarray(1) : bytes);
  if (!Array.isArray(receipt) || receipt[0] !== '0x01' || !Array.isArray(receipt[3])) {
    throw new Error('CUSTODY_RECEIPT_FAILED');
  }
  const log = receipt[3][receiptLogIndex];
  if (!Array.isArray(log) || log.length !== 3 || !Array.isArray(log[1])) {
    throw new Error('CUSTODY_RECEIPT_LOG_MISMATCH');
  }
  const [event, issuer] = log[1];
  if (event !== topic || !isHexString(issuer, 32) || issuer === ZeroHash) {
    throw new Error('CUSTODY_RECEIPT_BATCH_INVALID');
  }
  return issuer.toLowerCase();
}

export async function verifyHankoBatchReceipt(
  observer: EntityState,
  evidence: HankoReceiptEvidence,
  older?: ReceiptAnchor,
): Promise<VerifiedHankoBatch> {
  const anchor = localAnchor(observer);
  if (older && (older.height > anchor.height || (older.height === anchor.height && older.blockHash !== anchor.blockHash)))
    throw new Error('CUSTODY_RECEIPT_ANCHOR_MISMATCH');
  const { chainId, depository, stackKey, scope } = anchor;
  const { root, ...block } = receiptBlock({ ...anchor, ...older }, evidence);
  const { transactionIndex, receiptLogIndex, encodedReceipt, receiptsRoot, proofNodes } = evidence.proof;
  if (
    !isHexString(receiptsRoot, 32) ||
    root !== receiptsRoot ||
    typeof encodedReceipt !== 'string' ||
    !Array.isArray(proofNodes) ||
    !proofNodes.every(node => typeof node === 'string') ||
    !Number.isSafeInteger(receiptLogIndex) ||
    receiptLogIndex < 0
  )
    throw new Error('CUSTODY_RECEIPT_PROOF');
  await verifyCanonicalReceiptProof({ transactionIndex, encodedReceipt, receiptsRoot, proofNodes: [...proofNodes] });
  const fields = processedBatch(encodedReceipt, receiptLogIndex, depository);
  const result = sources.seal(
    { [verified]: true as const, chainId, depository, stackKey, ...block, ...fields },
    { observer, scope },
  );
  assertVerifiedHankoBatch(result, observer);
  return result;
}
