import { ethers } from 'ethers';
import { isXlncKindChainId, XLNC_CHAIN_ID, XLNC_GAS_LIMIT } from '../../chain-ids';
import { UnfitRpcAnswerError } from '../../../../protocol/errors/j-adapter-failure';
import { raisePrefixedError } from '../../../../support/boundary-guards';

// Binds an Ethereum header's stateRoot to an already authenticated block hash
// by recomputing keccak256(RLP(header)). An RPC that reports a wrong stateRoot
// under the right hash, consistently in every pass, fails here. Fork fields are
// appended in protocol order and must form a contiguous prefix; an unknown
// header field changes the hash and is rejected, never ignored.

type RpcSend = (method: string, params: unknown[]) => Promise<unknown>;

const hash32 = (value: unknown, field: string): string => {
  const text = String(value ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(text)) raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_INVALID', field);
  return text;
};

const bytes = (value: unknown, field: string, length?: number): string => {
  const text = String(value ?? '').toLowerCase();
  if (!/^0x(?:[0-9a-f]{2})*$/.test(text)) raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_INVALID', field);
  if (length !== undefined && text.length !== 2 + length * 2) raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_LENGTH', field);
  return text;
};

const quantity = (value: unknown, field: string): string => {
  const text = String(value ?? '').toLowerCase();
  if (!/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(text)) raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_INVALID', field);
  return text === '0x0' ? '0x' : ethers.toBeHex(BigInt(text));
};

const FORK_FIELDS = [
  ['baseFeePerGas', quantity],
  ['withdrawalsRoot', hash32],
  ['blobGasUsed', quantity],
  ['excessBlobGas', quantity],
  ['parentBeaconBlockRoot', hash32],
  ['requestsHash', hash32],
  ['blockAccessListHash', hash32],
  ['slotNumber', quantity],
] as const;

/** keccak256(RLP(header)) of an RPC block object; throws on any malformed field. */
export const ethereumHeaderHash = (header: Record<string, unknown>): string => {
  const fields = [
    hash32(header['parentHash'], 'parentHash'),
    hash32(header['sha3Uncles'], 'sha3Uncles'),
    bytes(header['miner'], 'miner', 20),
    hash32(header['stateRoot'], 'stateRoot'),
    hash32(header['transactionsRoot'], 'transactionsRoot'),
    hash32(header['receiptsRoot'], 'receiptsRoot'),
    bytes(header['logsBloom'], 'logsBloom', 256),
    quantity(header['difficulty'], 'difficulty'),
    quantity(header['number'], 'number'),
    quantity(header['gasLimit'], 'gasLimit'),
    quantity(header['gasUsed'], 'gasUsed'),
    quantity(header['timestamp'], 'timestamp'),
    bytes(header['extraData'], 'extraData'),
    hash32(header['mixHash'], 'mixHash'),
    bytes(header['nonce'], 'nonce', 8),
  ];
  let ended = false;
  for (const [name, encode] of FORK_FIELDS) {
    const value = header[name];
    if (value === undefined || value === null) {
      ended = true;
    } else {
      if (ended) raisePrefixedError('STATE_ANCHOR_HEADER', 'FORK_FIELDS_NOT_CONTIGUOUS', name);
      fields.push(encode(value, name));
    }
  }
  return ethers.keccak256(ethers.encodeRlp(fields)).toLowerCase();
};

type JurisdictionHeaderHashOptions = Readonly<{
  contractMode?: boolean;
  validators?: readonly string[];
}>;

const normalizeContractValidators = (validators: readonly string[] | undefined): Set<string> => {
  if (!Array.isArray(validators) || validators.length === 0 || validators.length > MAX_VALIDATORS) {
    throw new Error('XLNC_HEADER_QBFT');
  }
  const normalized = new Set<string>();
  for (const candidate of validators) {
    const addr = String(candidate ?? '').toLowerCase();
    if (!ethers.isHexString(addr, 20) || normalized.has(addr)) throw new Error('XLNC_HEADER_QBFT');
    normalized.add(addr);
  }
  return normalized;
};

const xlncGasLimitValid = (raw: unknown, contractMode: boolean): boolean => {
  if (typeof raw !== 'string') return false;
  if (!contractMode) return raw.toLowerCase() === ethers.toQuantity(XLNC_GAS_LIMIT);
  if (!/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(raw)) return false;
  const gasLimit = BigInt(raw);
  return gasLimit >= BigInt(XLNC_GAS_LIMIT) && gasLimit % 2n === 0n;
};

const MAX_VALIDATORS = 31;

/** A proposer's vote to add (0xff) or drop (0x00) one authority. */
const isMembershipVote = (vote: readonly unknown[]): boolean =>
  vote.length === 2 && ethers.isHexString(vote[0], 20) && (vote[1] === '0xff' || vote[1] === '0x00');

// The trusted jurisdiction selects the codec. A node's header cannot opt another chain into QBFT.
// Besu BftBlockHashing commits the real round in the signed digest but zeroes it in the block ID.
// The certified parent/anchor or pinned FULL node still owns validator membership and finality.
export function jurisdictionHeaderHash(
  header: Record<string, unknown>,
  chainId?: number,
  options?: JurisdictionHeaderHashOptions,
): string {
  if (chainId === undefined || !isXlncKindChainId(chainId)) return ethereumHeaderHash(header);
  // XLNC pins its four authorities. A network of its kind has its own number of them and changes it by vote.
  const ownNetwork = chainId !== XLNC_CHAIN_ID;
  const contractMode = options?.contractMode === true;
  const extra = bytes(header['extraData'], 'extraData');
  // 31 addresses, 31 commit signatures, one vote and the list prefixes fit 3,000 bytes.
  const maxExtraLen = contractMode ? 2 + 2300 * 2 : ownNetwork ? 2 + 3000 * 2 : 1026;
  if (
    String(header['mixHash'] ?? '').toLowerCase() !== '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365' ||
    !xlncGasLimitValid(header['gasLimit'], contractMode) ||
    extra.length > maxExtraLen
  ) {
    throw new Error('XLNC_HEADER_PROFILE');
  }
  const data = ethers.decodeRlp(extra);
  if (!Array.isArray(data) || data.length !== 5 || ethers.encodeRlp(data) !== extra) {
    throw new Error('XLNC_HEADER_ENCODING');
  }
  const [vanity, headerValidators, vote, round, seals] = data;
  if (
    !ethers.isHexString(vanity, 32) ||
    !Array.isArray(headerValidators) ||
    !Array.isArray(vote) ||
    (vote.length !== 0 && !(ownNetwork && isMembershipVote(vote))) ||
    typeof round !== 'string' ||
    !/^0x(?:[0-9a-f]{2}){0,4}$/.test(round) ||
    round.startsWith('0x00') ||
    !Array.isArray(seals)
  ) {
    throw new Error('XLNC_HEADER_QBFT');
  }
  let expectedValidators: Set<string>;
  if (contractMode) {
    if (headerValidators.length !== 0) throw new Error('XLNC_HEADER_QBFT');
    expectedValidators = normalizeContractValidators(options?.validators);
  } else {
    if (
      (ownNetwork
        ? headerValidators.length < 1 || headerValidators.length > MAX_VALIDATORS
        : headerValidators.length !== 4) ||
      !headerValidators.every(v => ethers.isHexString(v, 20)) ||
      new Set(headerValidators.map(v => String(v).toLowerCase())).size !== headerValidators.length
    ) {
      throw new Error('XLNC_HEADER_QBFT');
    }
    expectedValidators = new Set(headerValidators.map(v => String(v).toLowerCase()));
  }
  if (header['number'] === '0x0' && round === '0x' && seals.length === 0) return ethereumHeaderHash(header);
  const quorum = Math.ceil((2 * expectedValidators.size) / 3);
  if (seals.length < quorum || seals.length > expectedValidators.size) throw new Error('XLNC_HEADER_QUORUM');
  const digest = (r: string) => ethereumHeaderHash({
    ...header, extraData: ethers.encodeRlp([vanity, headerValidators, vote, r, []]),
  });
  const signed = digest(round);
  const signers = new Set<string>();
  for (const seal of seals) {
    if (!ethers.isHexString(seal, 65)) throw new Error('XLNC_HEADER_SEAL');
    const signer = ethers.recoverAddress(signed, seal).toLowerCase();
    if (signers.has(signer) || !expectedValidators.has(signer)) throw new Error('XLNC_HEADER_SIGNER');
    signers.add(signer);
  }
  return round === '0x' ? signed : digest('0x');
}

export type HashBoundHeaderRoots = {
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
};

export type VerifiedLatestHeaderAnchor = {
  blockNumber: number;
  blockHash: string;
  stateRoot: string;
};

/** Verifies an already-fetched RPC header object hashes to blockHash and returns its trie roots. */
export const verifyHashBoundHeaderRoots = (
  raw: unknown,
  blockNumber: number,
  blockHash: string,
  chainId?: number,
  options?: JurisdictionHeaderHashOptions,
): HashBoundHeaderRoots => {
  if (!raw || typeof raw !== 'object') throw new UnfitRpcAnswerError('STATE_ANCHOR_HEADER_BLOCK_MISSING', String(blockNumber));
  const header = raw as Record<string, unknown>;
  if (quantity(header['number'], 'number') !== quantity(ethers.toQuantity(blockNumber), 'number')) {
    raisePrefixedError('STATE_ANCHOR_HEADER', 'NUMBER_MISMATCH', `${blockNumber}:${String(header['number'])}`);
  }
  const claimed = hash32(header['hash'], 'hash');
  // Its own bytes first: only a whole block of another fork is worth another question.
  const computed = jurisdictionHeaderHash(header, chainId, options);
  if (computed !== claimed) raisePrefixedError('STATE_ANCHOR_HEADER', 'HASH_MISMATCH', `${blockNumber}:${claimed}:${computed}`);
  if (claimed !== hash32(blockHash, 'blockHash')) throw new UnfitRpcAnswerError('STATE_ANCHOR_HEADER_CLAIMED_HASH_MISMATCH', `${blockNumber}:${blockHash}:${claimed}`);
  return {
    stateRoot: hash32(header['stateRoot'], 'stateRoot'),
    transactionsRoot: hash32(header['transactionsRoot'], 'transactionsRoot'),
    receiptsRoot: hash32(header['receiptsRoot'], 'receiptsRoot'),
  };
};

/** Verifies a fetched latest header self-hash and extracts its block anchor and stateRoot in one pass. */
export const verifyLatestHeaderAnchor = (
  raw: unknown,
  chainId?: number,
  options?: JurisdictionHeaderHashOptions,
): VerifiedLatestHeaderAnchor => {
  if (!raw || typeof raw !== 'object') throw new UnfitRpcAnswerError('STATE_ANCHOR_HEADER_BLOCK_MISSING', 'latest');
  const header = raw as Record<string, unknown>;
  const rawNumber = String(header['number'] ?? '').toLowerCase();
  if (!/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(rawNumber)) {
    raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_INVALID', 'number');
  }
  const blockNumber = Number(BigInt(rawNumber));
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    raisePrefixedError('STATE_ANCHOR_HEADER', 'FIELD_INVALID', 'number');
  }
  const blockHash = hash32(header['hash'], 'hash');
  const roots = verifyHashBoundHeaderRoots(header, blockNumber, blockHash, chainId, options);
  return { blockNumber, blockHash, stateRoot: roots.stateRoot };
};

/** Reads one header and returns its trie roots only if it hashes to blockHash. */
export const readHashBoundHeaderRoots = async (
  send: RpcSend,
  blockNumber: number,
  blockHash: string,
  chainId?: number,
  options?: JurisdictionHeaderHashOptions,
): Promise<HashBoundHeaderRoots> => {
  const raw = await send('eth_getBlockByNumber', [ethers.toQuantity(blockNumber), false]);
  return verifyHashBoundHeaderRoots(raw, blockNumber, blockHash, chainId, options);
};

/** Reads one header and returns its stateRoot only if it hashes to blockHash. */
export const readHashBoundStateRoot = async (
  send: RpcSend,
  blockNumber: number,
  blockHash: string,
  chainId?: number,
  options?: JurisdictionHeaderHashOptions,
): Promise<string> => (await readHashBoundHeaderRoots(send, blockNumber, blockHash, chainId, options)).stateRoot;
