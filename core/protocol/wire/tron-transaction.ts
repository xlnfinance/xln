import { ethers } from 'ethers';

export type NativeTronHeader = {
  blockNumber: number;
  blockHash: string;
  /** Native chain timestamp in milliseconds. */
  timestamp: number;
};
export type TronExpiryEvidence = NativeTronHeader & { oldTransactionHash: string };

export const tronTaposFromNativeHeader = (header: NativeTronHeader, expiration = header.timestamp + 60_000) => ({
  ref_block_bytes: ethers.toBeHex(header.blockNumber, 8).slice(-4),
  ref_block_hash: header.blockHash.slice(18, 34), timestamp: header.timestamp, expiration,
});

type Field = { wire: 0; value: bigint } | { wire: 2; value: Uint8Array };

const parseProtoFields = (input: Uint8Array, allowed: number[]): Map<number, Field> => {
  let offset = 0;
  const readVarint = (): bigint => {
    let value = 0n;
    for (let count = 0; count < 10 && offset < input.length; count += 1) {
      const byte = input[offset];
      if (byte === undefined) throw new Error('TRON_PROTOBUF_TRUNCATED');
      offset += 1;
      value |= BigInt(byte & 127) << BigInt(count * 7);
      if (byte < 128) {
        if (count > 0 && byte === 0) throw new Error('TRON_PROTOBUF_NON_CANONICAL');
        return value;
      }
    }
    throw new Error('TRON_PROTOBUF_VARINT_INVALID');
  };
  const result = new Map<number, Field>();
  let prior = 0;
  while (offset < input.length) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (!allowed.includes(field) || field <= prior) throw new Error('TRON_PROTOBUF_FIELD_INVALID');
    prior = field;
    if (wire === 0) result.set(field, { wire: 0, value: readVarint() });
    else if (wire === 2) {
      const size = Number(readVarint());
      if (!Number.isSafeInteger(size) || size < 0 || size > input.length - offset) {
        throw new Error('TRON_PROTOBUF_LENGTH_INVALID');
      }
      result.set(field, { wire: 2, value: input.slice(offset, offset + size) });
      offset += size;
    } else throw new Error('TRON_PROTOBUF_WIRE_INVALID');
  }
  return result;
};

const protoBytes = (input: Map<number, Field>, field: number, length?: number): Uint8Array => {
  const value = input.get(field);
  if (!value || value.wire !== 2 || (length !== undefined && value.value.length !== length)) {
    throw new Error(`TRON_PROTOBUF_BYTES_INVALID:${field}`);
  }
  return value.value;
};

const protoNumber = (input: Map<number, Field>, field: number): bigint => {
  const value = input.get(field);
  if (!value || value.wire !== 0 || value.value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`TRON_PROTOBUF_NUMBER_INVALID:${field}`);
  }
  return value.value;
};

const tronAddressToEvmHex = (value: Uint8Array): string => {
  if (value.length !== 21 || value[0] !== 0x41) throw new Error('TRON_TRANSACTION_ADDRESS_INVALID');
  return ethers.hexlify(value.slice(1)).toLowerCase();
};

/** Hard cap on a signed wire's fee limit; the signer can only lower it. */
export const TRON_MAX_FEE_LIMIT_SUN = 15_000_000_000;

/** The limit an operator sets for signer and deployment. Above the cap the decoder refuses every signed wire. */
export const tronFeeLimit = (configured: string | undefined): number => {
  const limit = Number(configured || TRON_MAX_FEE_LIMIT_SUN);
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > TRON_MAX_FEE_LIMIT_SUN) {
    throw new Error(`TRON_FEE_LIMIT_INVALID:${String(limit)}:max=${TRON_MAX_FEE_LIMIT_SUN}`);
  }
  return limit;
};
const TRIGGER_SMART_CONTRACT = 'type.googleapis.com/protocol.TriggerSmartContract';

type TronFieldSet = { raw: number[]; contract: number[]; call: number[] };
const SUBMITTED_FIELDS: TronFieldSet = { raw: [1, 4, 8, 11, 14, 18], contract: [1, 2], call: [1, 2, 3, 4] };

const triggerSmartContract = (data: Map<number, Field>, allowed: TronFieldSet): Map<number, Field> => {
  const contract = parseProtoFields(protoBytes(data, 11), allowed.contract);
  if (protoNumber(contract, 1) !== 31n) throw new Error('TRON_CONTRACT_TYPE_INVALID');
  const parameter = parseProtoFields(protoBytes(contract, 2), [1, 2]);
  if (ethers.toUtf8String(protoBytes(parameter, 1)) !== TRIGGER_SMART_CONTRACT) {
    throw new Error('TRON_CONTRACT_PARAMETER_INVALID');
  }
  return parseProtoFields(protoBytes(parameter, 2), allowed.call);
};

/** Validate the native signed wire without inventing an embedded EVM chain id. */
export const decodeSignedTronTransaction = (rawTransaction: string) => {
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(rawTransaction) || rawTransaction.length > 524_290) {
    throw new Error('TRON_SIGNED_TRANSACTION_INVALID');
  }
  const transaction = parseProtoFields(ethers.getBytes(rawTransaction), [1, 2]);
  const raw = protoBytes(transaction, 1);
  const signature = protoBytes(transaction, 2, 65);
  if (signature[64] !== 27 && signature[64] !== 28) throw new Error('TRON_SIGNATURE_RECOVERY_INVALID');
  const data = parseProtoFields(raw, SUBMITTED_FIELDS.raw);
  const refBlockBytes = ethers.hexlify(protoBytes(data, 1, 2));
  const refBlockHash = ethers.hexlify(protoBytes(data, 4, 8));
  const expiration = protoNumber(data, 8);
  const timestamp = protoNumber(data, 14);
  const feeLimit = protoNumber(data, 18);
  if (
    timestamp <= 0n ||
    expiration !== timestamp + 60_000n ||
    feeLimit <= 0n ||
    feeLimit > BigInt(TRON_MAX_FEE_LIMIT_SUN)
  ) {
    throw new Error('TRON_TRANSACTION_LIFETIME_OR_FEE_INVALID');
  }
  const call = triggerSmartContract(data, SUBMITTED_FIELDS);
  const from = tronAddressToEvmHex(protoBytes(call, 1, 21));
  const to = tronAddressToEvmHex(protoBytes(call, 2, 21));
  const hash = ethers.sha256(raw);
  if (ethers.recoverAddress(hash, ethers.hexlify(signature)).toLowerCase() !== from) {
    throw new Error('TRON_TRANSACTION_SIGNER_MISMATCH');
  }
  return {
    hash,
    from,
    to,
    data: ethers.hexlify(protoBytes(call, 4)),
    value: call.has(3) ? protoNumber(call, 3) : 0n,
    nonce: 0,
    refBlockBytes,
    refBlockHash,
    expiration,
    timestamp,
    feeLimit,
  };
};

/** RPC-attested expiry authorizes a new envelope for precisely the same signed call. */
export const validateTronReplacement = (
  oldRaw: string,
  raw: string,
  previousHash: string,
  evidence: TronExpiryEvidence,
): void => {
  if (raw !== raw.toLowerCase()) throw new Error('TRON_REPLACEMENT_WIRE_NON_CANONICAL');
  const next = decodeSignedTronTransaction(raw);
  if (
    !ethers.isHexString(previousHash, 32) ||
    previousHash !== previousHash.toLowerCase() ||
    evidence.oldTransactionHash !== previousHash ||
    next.hash === previousHash
  ) {
    throw new Error('TRON_REPLACEMENT_PREVIOUS_HASH_MISMATCH');
  }
  if (
    !Number.isSafeInteger(evidence.blockNumber) ||
    evidence.blockNumber <= 0 ||
    !Number.isSafeInteger(evidence.timestamp) ||
    evidence.timestamp <= 0 ||
    !ethers.isHexString(evidence.blockHash, 32) ||
    evidence.blockHash !== evidence.blockHash.toLowerCase() ||
    BigInt(`0x${evidence.blockHash.slice(2, 18)}`) !== BigInt(evidence.blockNumber) ||
    next.timestamp < BigInt(evidence.timestamp) ||
    next.expiration <= BigInt(evidence.timestamp)
  ) {
    throw new Error('TRON_REPLACEMENT_EXPIRY_EVIDENCE_INVALID');
  }
  if (oldRaw === raw) return;
  const old = decodeSignedTronTransaction(oldRaw);
  if (old.hash !== previousHash) throw new Error('TRON_REPLACEMENT_PREVIOUS_HASH_MISMATCH');
  if (BigInt(evidence.timestamp) <= old.expiration) throw new Error('TRON_REPLACEMENT_EXPIRY_EVIDENCE_INVALID');
  if (old.from !== next.from || old.to !== next.to || old.value !== next.value || old.data !== next.data) {
    throw new Error('TRON_REPLACEMENT_INTENT_MISMATCH');
  }
};

export type SignedEvmTransaction = ethers.Transaction & Readonly<{ hash: string; from: string }>;
export type SignedTransaction = SignedEvmTransaction | ReturnType<typeof decodeSignedTronTransaction>;

// ethers accepts unsigned signing payloads. Its isSigned() type guard narrows
// the signature and payer, but leaves hash nullable. Check all three together.
const hasSignedIdentity = (tx: ethers.Transaction): tx is SignedEvmTransaction =>
  tx.isSigned() && ethers.isHexString(tx.hash, 32) && ethers.isAddress(tx.from);

export const decodeSignedEvmTransaction = (raw: string): SignedEvmTransaction => {
  const tx = ethers.Transaction.from(raw);
  if (!hasSignedIdentity(tx)) throw new Error('DURABLE_TRANSACTION_SIGNATURE_INVALID');
  return tx;
};

export const decodeSignedTransaction = (raw: string, nativeTron: boolean): SignedTransaction =>
  nativeTron ? decodeSignedTronTransaction(raw) : decodeSignedEvmTransaction(raw);

type ExpectedTransaction = {
  nativeTron: boolean; from: string; to: string; data: string; value: bigint; nonce: number; chainId?: bigint;
};

/** Validate signed authority and exact call before accepting any durable wire. */
export const validatePreparedTransaction = (raw: string, expected: ExpectedTransaction): string =>
  validateDecodedTransaction(decodeSignedTransaction(raw, expected.nativeTron), expected);

export const validateDecodedTransaction = (transaction: SignedTransaction, expected: ExpectedTransaction): string => {
  if (transaction.from.toLowerCase() !== expected.from.toLowerCase()) {
    throw new Error('DURABLE_TRANSACTION_SIGNER_MISMATCH');
  }
  if (
    transaction.to?.toLowerCase() !== expected.to.toLowerCase() ||
    transaction.data.toLowerCase() !== expected.data.toLowerCase() ||
    transaction.value !== expected.value
  ) {
    throw new Error('DURABLE_TRANSACTION_CALL_MISMATCH');
  }
  if (transaction.nonce !== expected.nonce) throw new Error('DURABLE_TRANSACTION_NONCE_MISMATCH');
  if (
    !expected.nativeTron &&
    (!('chainId' in transaction) || expected.chainId === undefined || transaction.chainId !== expected.chainId)
  ) {
    throw new Error('DURABLE_TRANSACTION_CHAIN_MISMATCH');
  }
  return transaction.hash.toLowerCase();
};

export const canonicalJStackAddress = (label: string, value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!ethers.isAddress(raw) || raw === ethers.ZeroAddress) {
    throw new Error(`J_STACK_ADDRESS_INVALID:${label}:${raw || 'missing'}`);
  }
  return ethers.getAddress(raw);
};

export const assertJStackAddressMatch = (context: string, expected: unknown, actual: unknown): void => {
  const canonicalExpected = canonicalJStackAddress(`${context}:expected`, expected);
  const canonicalActual = canonicalJStackAddress(`${context}:actual`, actual);
  if (canonicalExpected !== canonicalActual) {
    throw new Error(
      `J_STACK_CONNECTED_ADDRESS_MISMATCH:${context}:expected=${canonicalExpected}:actual=${canonicalActual}`,
    );
  }
};
