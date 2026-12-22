import { assertWatchtowerSubmissionSupported, createWatchtowerSigner, isWatchtowerTronChain } from './submission-support';
import { JsonRpcProvider, Wallet, ethers } from 'ethers';
import { disputeArgumentCommitment, encodeDisputeHash } from '../../protocol/dispute/dispute-hash';
import { Depository__factory, EntityRegistry__factory } from '../../../jurisdictions/typechain-types/index.ts';
import {
  hashWatchtowerStartDisputeHankoPayload,
  type WatchtowerStartDisputeAuthorization,
} from '../../hanko/onchain-domain';
import {
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../protocol/serialization';
import { createXlnJsonRpcProvider } from '../../jurisdiction/adapter';
import { DISPUTE_GAS_CEILING, GAS_HEADROOM_BPS, gasLimitWithinCap, transactionGasCap } from '../../jurisdiction/adapter/chain-ids';
import { computeAccountKey } from '../../jurisdiction/adapter/events/contract-codec';
import { readJurisdictionsText, resolveJurisdictionsJsonPath } from '../../jurisdiction/adapter/jurisdictions-path';
import { decodeJurisdictionsData } from '../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { proofBodyPayments, proofBodyRevealDeadline } from '../../entity/tx/handlers/dispute/start-admission';
import { decodeDisputeStarterInitialSecrets } from '../../entity/tx/j-events-htlc';
import { generateLazyEntityId } from '../../entity/factory';
import { getPerfMs } from '../../support/time';
import { createStructuredLogger } from '../../support/logger';
import { isRecord } from '../../support/boundary-guards';
import { prepareSignedBatch } from '../../hanko/batch';
import { createEmptyBatch, type HashLadderRegistration } from '../../jurisdiction/machine/batch';
import { getJurisdictionStackId, parseJurisdictionStackIdentity, type JurisdictionStackIdentity } from '../../jurisdiction/machine/jurisdiction-stack';
import { suggestReplacementFees } from '../../runtime/j-submit/evm/evm-fees';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { PROOF_BODY_ABI } from '../../protocol/dispute/proof-body';
import { assertInt512, encodeInt512 } from '../../protocol/crypto/abi-money';
import type {
  TowerCounterDisputeRemedy,
  TowerFinalDisputeProof,
  TowerLastResortWatchV1,
} from '../storage/recovery/bundle/types';
import {
  computeTowerLastResortPayloadDigest,
  decryptTowerPayloadWithWatchSeed,
} from '../storage/recovery/bundle/crypto';
import { planRevealPort, revealPortOrderKey, type RevealPortOrder, type RevealRegistry } from '../../extensions/cross-j/reveal-port';
import { revealWalletOf } from './reveal-wallet';
import type { LastResortTowerAppointment, StoredRevealPort, WatchtowerStore, StoredTowerActionReceipt } from './store';
import { MAX_BOARD_EXPIRY_WINDOW_SECONDS } from './store/decode';

const DEPOSITORY_INTERFACE = Depository__factory.createInterface();
const ENTITY_REGISTRY_INTERFACE = EntityRegistry__factory.createInterface();
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();
const PROOF_BODY_PARAM = ethers.ParamType.from(PROOF_BODY_ABI);
const INITIAL_DISPUTE_PROOF_PARAM = ethers.ParamType.from({
  type: 'tuple',
  name: 'initialDisputeProof',
  components: [
    { name: 'counterentity', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'proposerIsLeft', type: 'bool' },
    { name: 'proofbodyHash', type: 'bytes32' },
    { ...PROOF_BODY_ABI, name: 'initialProofbody' },
    { name: 'watchSeed', type: 'bytes32' },
    { name: 'sig', type: 'bytes' },
    { name: 'starterInitialArguments', type: 'bytes' },
    { name: 'starterCounterArguments', type: 'bytes' },
    { name: 'starterCounterProofCommitment', type: 'bytes32' },
  ],
});
const ZERO_HASH = ethers.ZeroHash.toLowerCase();
const MAX_BLOCK_ANCHORS_PER_TARGET = 64;

type BlockTimestampAnchor = { blockNumber: number; timestamp: bigint };
export type BlockAnchorCache = Map<string, BlockTimestampAnchor[]>;

const recordBlockTimestampAnchor = (
  anchorCache: BlockAnchorCache | undefined,
  anchorCacheKey: string | undefined,
  blockNumber: number,
  timestamp: bigint,
): void => {
  if (!anchorCache || !anchorCacheKey || !Number.isSafeInteger(blockNumber) || blockNumber < 0) return;
  const entries = anchorCache.get(anchorCacheKey) ?? [];
  const existingIndex = entries.findIndex((entry) => entry.blockNumber === blockNumber);
  if (existingIndex >= 0) {
    entries[existingIndex] = { blockNumber, timestamp };
  } else {
    entries.push({ blockNumber, timestamp });
    entries.sort((left, right) => left.blockNumber - right.blockNumber);
    if (entries.length > MAX_BLOCK_ANCHORS_PER_TARGET) {
      entries.splice(0, entries.length - MAX_BLOCK_ANCHORS_PER_TARGET);
    }
  }
  anchorCache.set(anchorCacheKey, entries);
};

const resolveCachedBlockSearchBounds = (
  anchorCache: BlockAnchorCache | undefined,
  anchorCacheKey: string | undefined,
  latestBlock: number,
  targetTimestamp: bigint,
  minBlockHint = 0,
): { low: number; high: number } => {
  let low = Math.max(0, Math.min(latestBlock, Math.floor(minBlockHint)));
  let high = latestBlock;
  if (!anchorCache || !anchorCacheKey) return { low, high };
  const anchors = anchorCache.get(anchorCacheKey);
  if (!anchors || anchors.length === 0) return { low, high };
  for (const anchor of anchors) {
    if (anchor.blockNumber > latestBlock) continue;
    if (anchor.timestamp < targetTimestamp) {
      low = Math.max(low, Math.min(latestBlock, anchor.blockNumber + 1));
    } else {
      high = Math.min(high, anchor.blockNumber);
    }
  }
  if (low > high) low = high;
  return { low, high };
};

type WatchtowerLog = { topics: readonly string[]; data: string };
type WatchtowerSweepProvider = {
  getBlockNumber: () => Promise<number>;
  getBlock?: (blockTag: string | number) => Promise<{ timestamp: number | bigint } | null>;
  getLogs?: (filter: Record<string, unknown>) => Promise<WatchtowerLog[]>;
};

const LOG_CHUNK_BLOCKS = 20_000;
const WATCHTOWER_RPC_READ_TIMEOUT_MS = 10_000;
const WATCHTOWER_TX_SEND_TIMEOUT_MS = 35_000;

/**
 * The sweep is serial: one RPC that never answers stalled it for every other
 * appointment, so every chain call of a sweep is bounded.
 */
const withWatchtowerRpcTimeout = async <T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT:${timeoutMs}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const isRpcLogRangeLimitError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /block range|range.{0,32}(too large|limit|exceed)|query returned more than|too many results|response size|please limit|-32005/i.test(message);
};

const readAdaptiveWatchtowerLogs = async (
  provider: Pick<WatchtowerSweepProvider, 'getLogs'>,
  filter: Record<string, unknown> & { fromBlock: number; toBlock: number },
  timeoutMs: number,
): Promise<WatchtowerLog[]> => {
  if (typeof provider.getLogs !== 'function') {
    throw new Error('WATCHTOWER_PROVIDER_GET_LOGS_UNAVAILABLE');
  }
  try {
    return await withWatchtowerRpcTimeout(
      provider.getLogs(filter),
      `WATCHTOWER_LOGS:${filter.fromBlock}:${filter.toBlock}`,
      timeoutMs,
    );
  } catch (error) {
    if (!isRpcLogRangeLimitError(error) || filter.fromBlock >= filter.toBlock) throw error;
    const middle = filter.fromBlock + Math.floor((filter.toBlock - filter.fromBlock) / 2);
    const [left, right] = await Promise.all([
      readAdaptiveWatchtowerLogs(provider, { ...filter, toBlock: middle }, timeoutMs),
      readAdaptiveWatchtowerLogs(provider, { ...filter, fromBlock: middle + 1 }, timeoutMs),
    ]);
    return [...left, ...right];
  }
};

const isHexLike = (value: unknown, length?: number): value is string => {
  if (typeof value !== 'string' || !ethers.isHexString(value)) return false;
  return length === undefined || value.length === length;
};

const normalizeHex32 = (value: unknown, label: string): string => {
  if (!isHexLike(value, 66)) throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  return value.toLowerCase();
};

const normalizeAddress = (value: unknown, label: string): string => {
  if (!isHexLike(value, 42)) throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  return value.toLowerCase();
};

const toInt = (value: unknown, label: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  }
  return Number(value);
};

const requireBool = (value: unknown, label: string): boolean => {
  if (typeof value !== 'boolean') throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  return value;
};

const uint256ToSafeNumber = (value: unknown, label: string): number => {
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  }
  return Number(value);
};

const requireHex = (value: unknown, label: string): string => {
  if (!isHexLike(value)) throw new Error(`WATCHTOWER_REMEDY_${label}_INVALID`);
  return value;
};

const normalizeFinalProofbody = (
  value: unknown,
): TowerFinalDisputeProof['finalProofbody'] => {
  const proof = requireBoundaryRecord(value, 'WATCHTOWER_REMEDY_FINAL_PROOFBODY_INVALID');
  requireExactBoundaryKeys(
    proof,
    ['watchSeed', 'leftResponseSeconds', 'rightResponseSeconds', 'offdeltas', 'tokenIds', 'transformers'],
    [],
    'WATCHTOWER_REMEDY_FINAL_PROOFBODY_FIELDS_INVALID',
  );
  const offdeltas = proof['offdeltas'];
  const tokenIds = proof['tokenIds'];
  const transformers = proof['transformers'];
  const leftResponseSeconds = proof['leftResponseSeconds'];
  const rightResponseSeconds = proof['rightResponseSeconds'];
  if (
    typeof leftResponseSeconds !== 'bigint'
    || typeof rightResponseSeconds !== 'bigint'
    || leftResponseSeconds < 0n
    || rightResponseSeconds < 0n
    || leftResponseSeconds > 0xffff_ffffn
    || rightResponseSeconds > 0xffff_ffffn
    || leftResponseSeconds + rightResponseSeconds > 365n * 24n * 60n * 60n
  ) {
    throw new Error('WATCHTOWER_REMEDY_FINAL_PROOFBODY_RESPONSE_SECONDS_INVALID');
  }
  if (!Array.isArray(offdeltas) || offdeltas.some(delta => typeof delta !== 'bigint')) {
    throw new Error('WATCHTOWER_REMEDY_FINAL_PROOFBODY_OFFDELTAS_INVALID');
  }
  for (const delta of offdeltas) assertInt512(delta, 'WATCHTOWER_REMEDY_OFFDELTA');
  if (
    !Array.isArray(tokenIds)
    || tokenIds.some(tokenId => typeof tokenId !== 'bigint' || tokenId < 0n)
  ) {
    throw new Error('WATCHTOWER_REMEDY_FINAL_PROOFBODY_TOKEN_IDS_INVALID');
  }
  if (offdeltas.length !== tokenIds.length || !Array.isArray(transformers)) {
    throw new Error('WATCHTOWER_REMEDY_FINAL_PROOFBODY_SHAPE_INVALID');
  }
  const decodedTransformers = transformers.map((rawTransformer, transformerIndex) => {
    const code = `WATCHTOWER_REMEDY_FINAL_PROOFBODY_TRANSFORMER_${transformerIndex}`;
    const transformer = requireBoundaryRecord(rawTransformer, `${code}_INVALID`);
    requireExactBoundaryKeys(
      transformer,
      ['transformerAddress', 'encodedBatch', 'allowances'],
      [],
      `${code}_FIELDS_INVALID`,
    );
    if (!Array.isArray(transformer['allowances'])) throw new Error(`${code}_ALLOWANCES_INVALID`);
    const allowances = transformer['allowances'].map((rawAllowance, allowanceIndex) => {
      const allowanceCode = `${code}_ALLOWANCE_${allowanceIndex}`;
      const allowance = requireBoundaryRecord(rawAllowance, `${allowanceCode}_INVALID`);
      requireExactBoundaryKeys(
        allowance,
        ['deltaIndex', 'rightAllowance', 'leftAllowance'],
        [],
        `${allowanceCode}_FIELDS_INVALID`,
      );
      const deltaIndex = allowance['deltaIndex'];
      const rightAllowance = allowance['rightAllowance'];
      const leftAllowance = allowance['leftAllowance'];
      if (typeof deltaIndex !== 'bigint' || deltaIndex < 0n) {
        throw new Error(`${allowanceCode}_DELTA_INDEX_INVALID`);
      }
      if (typeof rightAllowance !== 'bigint' || rightAllowance < 0n) {
        throw new Error(`${allowanceCode}_RIGHT_ALLOWANCE_INVALID`);
      }
      if (typeof leftAllowance !== 'bigint' || leftAllowance < 0n) {
        throw new Error(`${allowanceCode}_LEFT_ALLOWANCE_INVALID`);
      }
      return { deltaIndex, rightAllowance, leftAllowance };
    });
    return {
      transformerAddress: normalizeAddress(transformer['transformerAddress'], 'TRANSFORMER'),
      encodedBatch: requireHex(transformer['encodedBatch'], 'TRANSFORMER_BATCH'),
      allowances,
    };
  });
  return {
    watchSeed: normalizeHex32(proof['watchSeed'], 'FINAL_PROOFBODY_WATCH_SEED'),
    leftResponseSeconds,
    rightResponseSeconds,
    offdeltas: [...offdeltas],
    tokenIds: [...tokenIds],
    transformers: decodedTransformers,
  };
};

const normalizeFinalDisputeProof = (value: unknown): TowerFinalDisputeProof => {
  const candidate = requireBoundaryRecord(value, 'WATCHTOWER_REMEDY_FINALIZATION_INVALID');
  requireExactBoundaryKeys(
    candidate,
    ['counterentity', 'finalNonce', 'proposerIsLeft', 'finalProofbody', 'leftArguments', 'rightArguments', 'sig'],
    [],
    'WATCHTOWER_REMEDY_FINALIZATION_FIELDS_INVALID',
  );
  return {
    counterentity: normalizeHex32(candidate['counterentity'], 'COUNTERENTITY'),
    finalNonce: toInt(candidate['finalNonce'], 'FINAL_NONCE'),
    proposerIsLeft: requireBool(candidate['proposerIsLeft'], 'PROPOSER_IS_LEFT'),
    finalProofbody: normalizeFinalProofbody(candidate['finalProofbody']),
    // Arguments are optional adversarial evidence and may be empty. The signed
    // proof and Hanko below are authority, so they never receive defaults.
    leftArguments: requireHex(candidate['leftArguments'], 'LEFT_ARGUMENTS'),
    rightArguments: requireHex(candidate['rightArguments'], 'RIGHT_ARGUMENTS'),
    sig: requireHex(candidate['sig'], 'SIGNATURE'),
  };
};

const towerProofBodyForAbi = (proofBody: TowerFinalDisputeProof['finalProofbody']) => ({
  ...proofBody,
  offdeltas: proofBody.offdeltas.map(encodeInt512),
});

const computeProofBodyHash = (
  proofBody: TowerFinalDisputeProof['finalProofbody'],
): string =>
  ethers.keccak256(ABI_CODER.encode([PROOF_BODY_PARAM], [towerProofBodyForAbi(proofBody)])).toLowerCase();

export const encodeTowerCounterDisputeRemedy = (remedy: TowerCounterDisputeRemedy): string =>
  serializeTaggedJson(remedy);

export const decodeTowerCounterDisputeRemedy = async (
  payload: string,
  watchSeed?: string,
): Promise<TowerCounterDisputeRemedy> => {
  const raw = watchSeed
    ? await decryptTowerPayloadWithWatchSeed(payload, watchSeed)
    : String(payload || '').trim();
  if (!raw) throw new Error('WATCHTOWER_REMEDY_EMPTY');
  const parsed = requireBoundaryRecord(deserializeTaggedJson(raw), 'WATCHTOWER_REMEDY_INVALID');
  requireExactBoundaryKeys(
    parsed,
    [
      'version', 'type', 'rpcUrl', 'chainId', 'depositoryAddress',
      'watchedEntityId', 'towerAddress', 'lastResortWindowSeconds',
      'appointmentSequence', 'ownerAuthorizationHanko', 'latestProof',
    ],
    [],
    'WATCHTOWER_REMEDY_FIELDS_INVALID',
  );
  if (parsed['type'] !== 'counter_dispute_remedy' || parsed['version'] !== 1) {
    throw new Error('WATCHTOWER_REMEDY_TYPE_INVALID');
  }
  return {
    version: 1,
    type: 'counter_dispute_remedy',
    rpcUrl: String(parsed['rpcUrl'] || '').trim(),
    chainId: toInt(parsed['chainId'], 'CHAIN_ID'),
    depositoryAddress: normalizeAddress(parsed['depositoryAddress'], 'DEPOSITORY'),
    watchedEntityId: normalizeHex32(parsed['watchedEntityId'], 'WATCHED_ENTITY'),
    towerAddress: normalizeAddress(parsed['towerAddress'], 'TOWER'),
    lastResortWindowSeconds: toInt(parsed['lastResortWindowSeconds'], 'LAST_RESORT_WINDOW_SECONDS'),
    appointmentSequence: toInt(parsed['appointmentSequence'], 'APPOINTMENT_SEQUENCE'),
    ownerAuthorizationHanko: requireHex(
      parsed['ownerAuthorizationHanko'],
      'OWNER_AUTHORIZATION_HANKO',
    ),
    latestProof: normalizeFinalDisputeProof(parsed['latestProof']),
  };
};

const normalizeWatch = (watch: unknown): TowerLastResortWatchV1 => {
  const candidate = watch as Record<string, unknown>;
  if (!candidate || typeof candidate !== 'object') {
    throw new Error('WATCHTOWER_WATCH_MISSING');
  }
  const chainId = toInt(candidate['chainId'], 'WATCH_CHAIN_ID');
  if (chainId <= 0) throw new Error('WATCHTOWER_REMEDY_WATCH_CHAIN_ID_INVALID');
  assertWatchtowerSubmissionSupported(chainId);
  return {
    rpcUrl: normalizeRpcUrl(String(candidate['rpcUrl'] || '')),
    chainId,
    depositoryAddress: normalizeAddress(candidate['depositoryAddress'], 'WATCH_DEPOSITORY'),
    watchedEntityId: normalizeHex32(candidate['watchedEntityId'], 'WATCH_ENTITY'),
    counterentity: normalizeHex32(candidate['counterentity'], 'WATCH_COUNTERENTITY'),
  };
};

const assertLastResortPayloadBasics = (appointment: LastResortTowerAppointment): void => {
  const payload = appointment.lastResortPayload;
  if (payload.actionKind !== 'counter_dispute_only') {
    throw new Error('WATCHTOWER_ACTION_KIND_UNSUPPORTED');
  }
  if (payload.responseMode !== 'last_resort') {
    throw new Error('WATCHTOWER_RESPONSE_MODE_UNSUPPORTED');
  }
  if (!Number.isSafeInteger(payload.appointmentSequence) || payload.appointmentSequence <= 0) {
    throw new Error('WATCHTOWER_APPOINTMENT_SEQUENCE_INVALID');
  }
  if (!Number.isSafeInteger(payload.proofNonce) || payload.proofNonce <= 0) {
    throw new Error('WATCHTOWER_PROOF_NONCE_INVALID');
  }
  normalizeHex32(payload.proofBodyHash, 'PROOF_BODY_HASH');
  if (
    !Number.isSafeInteger(payload.lastResortWindowSeconds)
    || payload.lastResortWindowSeconds <= 0
  ) {
    throw new Error('WATCHTOWER_LAST_RESORT_WINDOW_INVALID');
  }
};

type BoardExpiryDisputeStartRequest = {
  lookupKey?: string;
  runtimeId?: string;
  rpcUrl: string;
  chainId: number;
  depositoryAddress: string;
  watchedEntityId: string;
  counterentity: string;
  retiredEntityId?: string;
  retiredBoardHash: string;
  expiryWindowSeconds: number;
  appointmentSequence: number;
  ownerAuthorizationHanko: string;
  initialProof: {
    counterentity: string;
    nonce: number;
    proposerIsLeft: boolean;
    proofbodyHash: string;
    initialProofbody: TowerFinalDisputeProof['finalProofbody'] | Record<string, unknown>;
    watchSeed: string;
    sig: string;
    starterInitialArguments: string;
    starterCounterArguments: string;
    starterCounterProofCommitment: string;
  };
};

type WatchtowerSweepOptions = {
  lookupKey?: string;
  towerPrivateKey?: string;
  allowedRpcUrls?: string[];
  allowedDepositories?: Readonly<Record<number, string>>;
  tronChainIds?: readonly number[];
  tronFullHost?: string;
  tronSolidityHost?: string;
  tronApiKey?: string;
  now?: () => number;
  txWaitTimeoutMs?: number;
  rpcTimeoutMs?: number;
  boardExpiryStarts?: readonly BoardExpiryDisputeStartRequest[];
  providerFactory?: (rpcUrl: string, chainId: number) => {
    getBlockNumber: () => Promise<number>;
    getBlock?: (blockTag: string | number) => Promise<{ timestamp: number | bigint } | null>;
    getLogs?: (filter: Record<string, unknown>) => Promise<WatchtowerLog[]>;
    send?: (method: string, params: unknown[]) => Promise<unknown>;
  } | JsonRpcProvider;
  contractFactory?: (
    target: Pick<TowerLastResortWatchV1, 'rpcUrl' | 'chainId' | 'depositoryAddress'>,
    towerWallet: Wallet,
    provider: WatchtowerSweepProvider | JsonRpcProvider,
  ) => Promise<WatchtowerDepositoryContract> | WatchtowerDepositoryContract;
};

type WatchtowerTx = { hash?: string; wait?: () => Promise<{ blockNumber?: number } | null> };

type WatchtowerFinalizationArg = {
  counterentity: string;
  initialNonce: number;
  finalNonce: number;
  proposerIsLeft: boolean;
  initialProofbodyHash: string;
  finalProofbody: ReturnType<typeof towerProofBodyForAbi>;
  starterArguments: string;
  otherArguments: string;
  sig: string;
  startedByLeft: boolean;
  cooperative: false;
};

type CounterArgs = [
  entityId: string, finalization: WatchtowerFinalizationArg, lastResortWindowSeconds: number,
  appointmentSequence: number, ownerAuthorizationHanko: string,
];
type StartArgs = [
  entityId: string, encodedInitialProof: string, retiredBoardHash: string, expiryWindowSeconds: number,
  appointmentSequence: number, ownerAuthorizationHanko: string,
];
interface DisputeMethod<Args extends unknown[]> {
  (...args: Args): Promise<WatchtowerTx>;
  staticCall?: (...args: Args) => Promise<boolean>;
}

type WatchtowerDepositoryContract = {
  clauseEvaluator?: () => Promise<string>;
  secretReveals?: (hashlock: string) => Promise<bigint>;
  revealSecret?: (secret: string) => Promise<WatchtowerTx>;
  entityNonces?: (entityId: string) => Promise<bigint>;
  processBatch?: (entityId: string, encodedBatch: string, hankoData: string, nonce: bigint) => Promise<WatchtowerTx>;
  _accounts: (acctKey: string) => Promise<{
    nonce: bigint;
    disputeHash: string;
    disputeTimeout: bigint;
    disputeStartTimestamp: bigint;
    leftResponseSeconds: bigint;
    rightResponseSeconds: bigint;
    disputeInitialProofbodyHash: string;
    disputeInitialProposerIsLeft: boolean;
    disputeCounterNonce: bigint;
    disputeCounterProofbodyHash: string;
    disputeCounterProposerIsLeft: boolean;
    starterInitialArgumentsCommitment: string;
    starterCounterArgumentsCommitment: string;
    starterCounterProofCommitment: string;
    disputeStartedByLeft: boolean;
  }>;
  watchtowerCounterDispute: DisputeMethod<CounterArgs | [...CounterArgs, { gasLimit: bigint }]> & {
    estimateGas?: (...args: CounterArgs) => Promise<bigint>;
  };
  watchtowerStartDispute?: DisputeMethod<StartArgs>;
  hashLadderReveals: (ladderHash: string, deadline: number) => Promise<bigint>;
  hashLadderRevealBlock: (ladderHash: string, deadline: number) => Promise<bigint>;
  registerHashLadderReveal: (registration: HashLadderRegistration, overrides: ethers.Overrides) => Promise<WatchtowerTx>;
};

const DEFAULT_ALLOWED_RPC_URLS = [
  'http://127.0.0.1:8545/',
  'http://127.0.0.1:8546/',
  'http://localhost:8545/',
  'http://localhost:8546/',
  'https://xln.finance/rpc',
  'https://xln.finance/rpc2',
  'https://xln.finance/rpc3',
  'https://xln.finance/rpc4',
  'https://xln.finance/rpc5',
  'https://xln.finance/rpc6',
  'https://xln.finance/rpc7',
  'https://xln.finance/rpc8',
];

const normalizeRpcUrl = (value: string): string => {
  const parsed = new URL(String(value || '').trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`WATCHTOWER_RPC_URL_SCHEME_NOT_ALLOWED:${parsed.protocol}`);
  }
  parsed.hash = '';
  return parsed.toString();
};

const resolveAllowedRpcUrls = (override?: string[]): Set<string> => {
  const configured = override && override.length > 0
    ? override
    : String(process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'] || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
  const source = configured.length > 0 ? configured : DEFAULT_ALLOWED_RPC_URLS;
  return new Set(source.map(normalizeRpcUrl));
};

export const assertWatchtowerRpcUrlAllowed = (rpcUrl: string, allowedRpcUrls?: string[]): string => {
  const normalized = normalizeRpcUrl(rpcUrl);
  const allowed = resolveAllowedRpcUrls(allowedRpcUrls);
  if (!allowed.has(normalized)) {
    throw new Error(`WATCHTOWER_RPC_URL_NOT_ALLOWED:${normalized}`);
  }
  return normalized;
};

const parseAllowedDepositoriesEnv = (): Readonly<Record<number, string>> => {
  const raw = String(process.env['XLN_WATCHTOWER_ALLOWED_DEPOSITORIES'] || '').trim();
  if (!raw) return {};
  const map: Record<number, string> = {};
  for (const entry of raw.split(',').map(v => v.trim()).filter(Boolean)) {
    const sep = entry.indexOf(':');
    if (sep <= 0) throw new Error(`WATCHTOWER_ALLOWED_DEPOSITORIES_INVALID:${entry}`);
    const chainId = Number(entry.slice(0, sep).trim());
    const addr = entry.slice(sep + 1).trim().toLowerCase();
    if (!Number.isSafeInteger(chainId) || chainId < 1 || !ethers.isAddress(addr)) {
      throw new Error(`WATCHTOWER_ALLOWED_DEPOSITORIES_INVALID:${entry}`);
    }
    map[chainId] = addr;
  }
  return map;
};

export const assertWatchtowerDepositoryAllowed = (
  chainId: number,
  depositoryAddress: string,
  allowedDepositories?: Readonly<Record<number, string>>,
): string => {
  const normalized = normalizeAddress(depositoryAddress, 'DEPOSITORY');
  const configured = allowedDepositories ?? parseAllowedDepositoriesEnv();
  const entries = Object.entries(configured);
  if (entries.length === 0) return normalized;
  const expected = configured[chainId]?.toLowerCase();
  if (!expected || expected !== normalized) {
    throw new Error(`WATCHTOWER_DEPOSITORY_NOT_ALLOWED:${chainId}:${normalized}`);
  }
  return normalized;
};

type WatchtowerRpcSender = {
  send?: (method: string, params: unknown[]) => Promise<unknown>;
};

const readProviderBlockNumber = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  timeoutMs: number,
): Promise<number> => {
  const sender = provider as WatchtowerRpcSender;
  if (typeof sender.send === 'function') {
    const hex = await withWatchtowerRpcTimeout(sender.send('eth_blockNumber', []), 'WATCHTOWER_BLOCK_NUMBER', timeoutMs);
    if (typeof hex === 'string' && hex.startsWith('0x')) {
      return uint256ToSafeNumber(BigInt(hex), 'CURRENT_BLOCK');
    }
  }
  const blockNumber = await withWatchtowerRpcTimeout(provider.getBlockNumber(), 'WATCHTOWER_BLOCK_NUMBER', timeoutMs);
  return uint256ToSafeNumber(BigInt(blockNumber), 'CURRENT_BLOCK');
};

const readProviderBlockTimestamp = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  blockNumber: number,
  timeoutMs: number,
  label = 'WATCHTOWER_BLOCK_TIMESTAMP',
  anchorCache?: BlockAnchorCache,
  anchorCacheKey?: string,
): Promise<bigint> => {
  // Prefer raw eth_getBlockByNumber so reused JsonRpcProvider clients cannot
  // serve a cached getBlock('latest') after anvil time jumps / mines.
  const sender = provider as WatchtowerRpcSender;
  if (typeof sender.send === 'function') {
    const raw = await withWatchtowerRpcTimeout(sender.send('eth_getBlockByNumber', [
      `0x${BigInt(blockNumber).toString(16)}`,
      false,
    ]), label, timeoutMs) as { timestamp?: string } | null;
    const hex = raw?.timestamp;
    if (typeof hex === 'string' && hex.startsWith('0x')) {
      const ts = BigInt(hex);
      recordBlockTimestampAnchor(anchorCache, anchorCacheKey, blockNumber, ts);
      return ts;
    }
  }
  if (typeof provider.getBlock === 'function') {
    const block = await withWatchtowerRpcTimeout(provider.getBlock(blockNumber), label, timeoutMs);
    const rawTimestamp = block?.timestamp;
    if (typeof rawTimestamp === 'bigint' && rawTimestamp >= 0n) {
      recordBlockTimestampAnchor(anchorCache, anchorCacheKey, blockNumber, rawTimestamp);
      return rawTimestamp;
    }
    if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp) && rawTimestamp >= 0) {
      const ts = BigInt(Math.trunc(rawTimestamp));
      recordBlockTimestampAnchor(anchorCache, anchorCacheKey, blockNumber, ts);
      return ts;
    }
  }
  throw new Error('WATCHTOWER_PROVIDER_BLOCK_TIMESTAMP_INVALID');
};

/**
 * The gas limit of the block a transaction must fit, read from the chain the
 * tower is connected to. A provider that cannot report it is refused: sending
 * without it could ask for more gas than any block of that chain holds.
 */
const readLatestBlockGasLimit = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  timeoutMs: number,
): Promise<bigint> => {
  const sender = provider as WatchtowerRpcSender;
  const reading: Promise<unknown> = typeof sender.send === 'function'
    ? sender.send('eth_getBlockByNumber', ['latest', false])
    : Promise.resolve(provider.getBlock?.('latest'));
  const block = await withWatchtowerRpcTimeout(reading, 'WATCHTOWER_BLOCK_GAS_LIMIT', timeoutMs);
  const gasLimit = (block as { gasLimit?: unknown } | null)?.gasLimit;
  if (typeof gasLimit !== 'bigint' && !(typeof gasLimit === 'string' && /^0x[0-9a-f]+$/i.test(gasLimit))) {
    throw new Error('WATCHTOWER_PROVIDER_BLOCK_GAS_LIMIT_INVALID');
  }
  return BigInt(gasLimit);
};

const counterDisputeGasLimit = async ({ context, provider, remedy }: OpenAppointment): Promise<bigint> => {
  if (context.signsForTron(remedy.chainId)) return DISPUTE_GAS_CEILING;
  const cap = transactionGasCap(remedy.chainId, await readLatestBlockGasLimit(provider, context.rpcTimeoutMs));
  return cap < DISPUTE_GAS_CEILING ? cap : DISPUTE_GAS_CEILING;
};

/** A broadcast tx stays 'pending' until mined with a non-zero block and non-revert status. */
const waitForReceiptWithTimeout = async (
  tx: WatchtowerTx,
  timeoutMs: number,
): Promise<{ blockNumber?: number; status?: number | null } | null> => {
  if (typeof tx.wait !== 'function') return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      tx.wait().catch((error: unknown) => {
        // Ethers rejects wait() for status zero. Never settle a different replacement transaction.
        const failed = (error as { receipt?: { hash?: string; blockNumber?: number; status?: number } } | null)?.receipt;
        if (failed?.status === 0 && tx.hash && failed.hash?.toLowerCase() === tx.hash.toLowerCase()
          && Number.isSafeInteger(failed.blockNumber) && Number(failed.blockNumber) > 0) return failed;
        throw error;
      }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

type ActiveDisputeContext = {
  initialNonce: number;
  initialProofbodyHash: string;
  watchSeed: string;
  starterInitialArguments: string;
  starterCounterArguments: string;
  starterCounterProofCommitment: string;
  startedByLeft: boolean;
  initialProposerIsLeft: boolean;
};

type OnchainDisputeAccount = {
  nonce: bigint;
  disputeHash: string;
  disputeTimeout: bigint;
  disputeStartTimestamp: bigint;
  leftResponseSeconds: bigint;
  rightResponseSeconds: bigint;
  disputeInitialProofbodyHash: string;
  disputeInitialProposerIsLeft: boolean;
  disputeCounterNonce: bigint;
  disputeCounterProofbodyHash: string;
  disputeCounterProposerIsLeft: boolean;
  starterInitialArgumentsCommitment: string;
  starterCounterArgumentsCommitment: string;
  starterCounterProofCommitment: string;
  disputeStartedByLeft: boolean;
};

export const findFirstBlockAtOrAfterTimestamp = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  latestBlock: number,
  timestamp: bigint,
  timeoutMs: number,
  minBlockHint = 0,
  anchorCache?: BlockAnchorCache,
  anchorCacheKey?: string,
): Promise<number> => {
  // Use raw eth_getBlockByNumber via readProviderBlockTimestamp so native TRON
  // nodes (which emit stateRoot="0x") never trip ethers full-block formatting.
  let { low, high } = resolveCachedBlockSearchBounds(anchorCache, anchorCacheKey, latestBlock, timestamp, minBlockHint);
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const blockTimestamp = await readProviderBlockTimestamp(
      provider,
      middle,
      timeoutMs,
      `WATCHTOWER_BLOCK_SEARCH:${middle}`,
      anchorCache,
      anchorCacheKey,
    );
    if (blockTimestamp < timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
};

const findActiveDisputeContext = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  watch: TowerLastResortWatchV1,
  account: OnchainDisputeAccount,
  currentBlock: bigint,
  timeoutMs: number,
  anchorCache?: BlockAnchorCache,
  anchorCacheKey?: string,
): Promise<ActiveDisputeContext> => {
  if (typeof provider.getLogs !== 'function') {
    throw new Error('WATCHTOWER_PROVIDER_GET_LOGS_UNAVAILABLE');
  }
  // disputeTimeout / disputeStartTimestamp are absolute unix seconds, not block
  // numbers. Log scans stay block-ranged; AccountInfo already carries the start
  // timestamp used for argument commitments and disputeHash checks below.
  if (account.disputeStartTimestamp <= 0n) {
    throw new Error('WATCHTOWER_DISPUTE_START_TIMESTAMP_MISSING');
  }
  const latestBlock = uint256ToSafeNumber(currentBlock, 'CURRENT_BLOCK');
  // A bilateral response clock may be as long as 365 days. A fixed recent-log
  // window therefore loses the only authenticated argument bytes while the
  // dispute is still live. Locate the first possible block by the signed
  // start timestamp, then query bounded chunks so public RPC range limits and
  // old-but-valid disputes are both handled deterministically.
  const firstPossibleBlock = await findFirstBlockAtOrAfterTimestamp(
    provider,
    latestBlock,
    account.disputeStartTimestamp,
    timeoutMs,
    0,
    anchorCache,
    anchorCacheKey,
  );
  const disputeStartedEvent = DEPOSITORY_INTERFACE.getEvent('DisputeStarted');
  if (!disputeStartedEvent) throw new Error('WATCHTOWER_DISPUTE_STARTED_EVENT_MISSING');
  const topic0 = disputeStartedEvent.topicHash;
  const watchedTopic = ethers.zeroPadValue(watch.watchedEntityId, 32).toLowerCase();
  const counterpartyTopic = ethers.zeroPadValue(watch.counterentity, 32).toLowerCase();
  const matching: ActiveDisputeContext[] = [];
  for (
    let fromBlock = firstPossibleBlock;
    fromBlock <= latestBlock && matching.length === 0;
    fromBlock += LOG_CHUNK_BLOCKS
  ) {
    const toBlock = Math.min(latestBlock, fromBlock + LOG_CHUNK_BLOCKS - 1);
    const topicPairs = [
      [watchedTopic, counterpartyTopic],
      [counterpartyTopic, watchedTopic],
    ] as const;
    for (const [senderTopic, counterentityTopic] of topicPairs) {
      const logs = await readAdaptiveWatchtowerLogs(provider, {
        fromBlock,
        toBlock,
        address: watch.depositoryAddress,
        topics: [topic0, senderTopic, counterentityTopic],
      }, timeoutMs);
      for (const entry of logs) {
        const parsed = DEPOSITORY_INTERFACE.parseLog({
          topics: (entry['topics'] || []) as string[],
          data: String(entry['data'] || '0x'),
        });
        if (!parsed || parsed.name !== 'DisputeStarted') continue;
        const sender = String(parsed.args[0]).toLowerCase();
        const counterentity = String(parsed.args[1]).toLowerCase();
        if (!(
          (sender === watch.watchedEntityId.toLowerCase() && counterentity === watch.counterentity.toLowerCase())
          || (sender === watch.counterentity.toLowerCase() && counterentity === watch.watchedEntityId.toLowerCase())
        )) {
          continue;
        }
        const initialNonce = uint256ToSafeNumber(parsed.args[2], 'EVENT_NONCE');
        const initialProposerIsLeft = Boolean(parsed.args[3]);
        const initialProofbodyHash = String(parsed.args[4]).toLowerCase();
        const watchSeed = normalizeHex32(parsed.args[5], 'EVENT_WATCH_SEED');
        const starterInitialArguments = String(parsed.args[6] || '0x');
        const starterCounterArguments = String(parsed.args[7] || '0x');
        const starterCounterProofCommitment = String(parsed.args[8]).toLowerCase();
        const eventDisputeTimeout = BigInt(parsed.args[9]);
        const eventDisputeStartTimestamp = BigInt(parsed.args[10]);
        const eventLeftResponseSeconds = BigInt(parsed.args[11]);
        const eventRightResponseSeconds = BigInt(parsed.args[12]);
        const startedByLeft = sender < counterentity;
        const disputeStartTimestamp = account.disputeStartTimestamp;
        if (
          initialNonce !== uint256ToSafeNumber(account.nonce, 'ACCOUNT_NONCE') ||
          initialProofbodyHash !== account.disputeInitialProofbodyHash.toLowerCase() ||
          initialProposerIsLeft !== account.disputeInitialProposerIsLeft ||
          eventDisputeTimeout !== account.disputeTimeout ||
          eventDisputeStartTimestamp !== disputeStartTimestamp ||
          eventLeftResponseSeconds !== account.leftResponseSeconds ||
          eventRightResponseSeconds !== account.rightResponseSeconds ||
          startedByLeft !== account.disputeStartedByLeft
        ) continue;
        const initialCommitment = disputeArgumentCommitment(
          starterInitialArguments,
          startedByLeft,
          disputeStartTimestamp,
        );
        const counterCommitment = disputeArgumentCommitment(
          starterCounterArguments,
          startedByLeft,
          disputeStartTimestamp,
        );
        if (
          initialCommitment.toLowerCase() !== account.starterInitialArgumentsCommitment.toLowerCase() ||
          counterCommitment.toLowerCase() !== account.starterCounterArgumentsCommitment.toLowerCase()
          || starterCounterProofCommitment !== account.starterCounterProofCommitment.toLowerCase()
        ) continue;
        if (encodeDisputeHash(
          initialNonce,
          startedByLeft,
          initialProposerIsLeft,
          account.disputeTimeout,
          account.leftResponseSeconds,
          account.rightResponseSeconds,
          initialProofbodyHash,
          disputeStartTimestamp,
          initialCommitment,
          counterCommitment,
          account.starterCounterProofCommitment,
          account.disputeCounterNonce,
          account.disputeCounterProofbodyHash,
          account.disputeCounterProposerIsLeft,
        ) !== account.disputeHash.toLowerCase()) {
          continue;
        }
        matching.push({
          initialNonce,
          initialProofbodyHash,
          watchSeed,
          starterInitialArguments,
          starterCounterArguments,
          starterCounterProofCommitment,
          startedByLeft,
          initialProposerIsLeft,
        });
      }
    }
  }
  const latest = matching.sort((left, right) => right.initialNonce - left.initialNonce)[0];
  if (!latest) {
    throw new Error('WATCHTOWER_ACTIVE_DISPUTE_CONTEXT_NOT_FOUND');
  }
  return latest;
};

const assertAppointmentMatchesRemedy = (
  appointment: LastResortTowerAppointment,
  watch: TowerLastResortWatchV1,
  remedy: TowerCounterDisputeRemedy,
): void => {
  assertLastResortPayloadBasics(appointment);
  if (appointment.lastResortPayload.appointmentSequence !== remedy.appointmentSequence) {
    throw new Error(
      `WATCHTOWER_APPOINTMENT_SEQUENCE_MISMATCH:${appointment.lastResortPayload.appointmentSequence}:${remedy.appointmentSequence}`,
    );
  }
  if (appointment.lastResortPayload.proofNonce !== remedy.latestProof.finalNonce) {
    throw new Error(
      `WATCHTOWER_PROOF_NONCE_MISMATCH:${appointment.lastResortPayload.proofNonce}:${remedy.latestProof.finalNonce}`,
    );
  }
  if (appointment.lastResortPayload.lastResortWindowSeconds !== remedy.lastResortWindowSeconds) {
    throw new Error(
      `WATCHTOWER_LAST_RESORT_WINDOW_MISMATCH:${appointment.lastResortPayload.lastResortWindowSeconds}:${remedy.lastResortWindowSeconds}`,
    );
  }
  if (normalizeRpcUrl(remedy.rpcUrl) !== watch.rpcUrl) {
    throw new Error(`WATCHTOWER_REMEDY_RPC_MISMATCH:${remedy.rpcUrl}:${watch.rpcUrl}`);
  }
  if (remedy.chainId !== watch.chainId) {
    throw new Error(`WATCHTOWER_REMEDY_CHAIN_ID_MISMATCH:${remedy.chainId}:${watch.chainId}`);
  }
  if (remedy.depositoryAddress.toLowerCase() !== watch.depositoryAddress) {
    throw new Error(`WATCHTOWER_REMEDY_DEPOSITORY_MISMATCH:${remedy.depositoryAddress}:${watch.depositoryAddress}`);
  }
  if (remedy.watchedEntityId.toLowerCase() !== watch.watchedEntityId) {
    throw new Error(`WATCHTOWER_REMEDY_ENTITY_MISMATCH:${remedy.watchedEntityId}:${watch.watchedEntityId}`);
  }
  if (remedy.latestProof.counterentity.toLowerCase() !== watch.counterentity) {
    throw new Error(`WATCHTOWER_REMEDY_COUNTERENTITY_MISMATCH:${remedy.latestProof.counterentity}:${watch.counterentity}`);
  }
  const finalProofBodyHash = computeProofBodyHash(remedy.latestProof.finalProofbody);
  if (appointment.lastResortPayload.proofBodyHash.toLowerCase() !== finalProofBodyHash) {
    throw new Error(`WATCHTOWER_PROOF_BODY_HASH_MISMATCH:${appointment.lastResortPayload.proofBodyHash}:${finalProofBodyHash}`);
  }
};

const assertDisputeContextMatchesRemedy = (
  disputeContext: ActiveDisputeContext,
  remedy: TowerCounterDisputeRemedy,
): void => {
  const finalWatchSeed = normalizeHex32(remedy.latestProof.finalProofbody['watchSeed'], 'FINAL_PROOFBODY_WATCH_SEED');
  if (finalWatchSeed !== disputeContext.watchSeed) {
    throw new Error(`WATCHTOWER_WATCH_SEED_MISMATCH:${disputeContext.watchSeed}:${finalWatchSeed}`);
  }
};

const buildActionReceipt = (
  lookupKey: string,
  runtimeId: string,
  triggerHint: string,
  appointmentSequence: number,
  status: StoredTowerActionReceipt['status'],
  now: number,
  error?: string,
  txHash?: string,
  blockNumber?: number,
  actionKind: StoredTowerActionReceipt['actionKind'] = 'counter_dispute_only',
  payloadDigest?: string,
): StoredTowerActionReceipt => ({
  id: `${lookupKey}:${appointmentSequence}:${now}:${actionKind}:${status}`,
  lookupKey,
  runtimeId,
  towerMode: 'delayed_last_resort',
  actionKind,
  triggerHint,
  appointmentSequence,
  ...(payloadDigest ? { payloadDigest } : {}),
  ...(txHash ? { txHash } : {}),
  ...(blockNumber !== undefined ? { blockNumber } : {}),
  ...(error ? { error } : {}),
  status,
  createdAt: now,
});

type SweepProviderFactory = NonNullable<WatchtowerSweepOptions['providerFactory']>;
type SweepContractFactory = NonNullable<WatchtowerSweepOptions['contractFactory']>;

type WatchtowerSweepContext = {
  store: WatchtowerStore;
  revealAppointments: readonly LastResortTowerAppointment[];
  towerWallet: Wallet;
  txWaitTimeoutMs: number;
  rpcTimeoutMs: number;
  txSendTimeoutMs: number;
  customProviderFactory: boolean;
  customContractFactory: boolean;
  allowedRpcUrls?: string[];
  allowedDepositories?: Readonly<Record<number, string>>;
  providerFactory: SweepProviderFactory;
  contractFactory: SweepContractFactory;
  signsForTron: (chainId: number) => boolean;
  blockAnchorCache: BlockAnchorCache;
  clauseEvaluatorCache: Map<string, string>;
};

const appendAppointmentReceipt = (
  context: WatchtowerSweepContext,
  appointment: LastResortTowerAppointment,
  createdAt: number,
  status: StoredTowerActionReceipt['status'],
  error?: string,
  txHash?: string,
  blockNumber?: number,
  actionKind: StoredTowerActionReceipt['actionKind'] = 'counter_dispute_only',
  customPayloadDigest?: string,
): Promise<void> => context.store.appendActionReceipt(buildActionReceipt(
  appointment.lookupKey,
  appointment.runtimeId,
  appointment.lastResortPayload.triggerHint,
  appointment.lastResortPayload.appointmentSequence,
  status,
  createdAt,
  error,
  txHash,
  blockNumber,
  actionKind,
  customPayloadDigest ?? computeTowerLastResortPayloadDigest(appointment.lastResortPayload),
));

/**
 * Before T a counter-dispute only registers (locks) a counter: re-sending one
 * the chain already holds is a no-op the tower paid gas for every sweep, and a
 * lower or conflicting one reverts (Account._registerCounterDispute). At/after
 * T the same call executes, and only the exact selected counter can.
 */
const counterSubmissionIsMoot = (
  account: { disputeCounterNonce?: bigint; disputeCounterProofbodyHash?: string; disputeCounterProposerIsLeft?: boolean },
  counter: Readonly<{ nonce: bigint; proposerIsLeft: boolean; bodyHash: string }>,
  atOrAfterDeadline: boolean,
  hasRevealDeadline: boolean,
): boolean => {
  const selectedNonce = BigInt(account.disputeCounterNonce || 0n);
  // Once T has passed with no registered counter-dispute, the contract clears
  // the signature path only when a reveal deadline is still relevant; reveal-free
  // proofs can still be rescued post-T.
  if (selectedNonce === 0n) return atOrAfterDeadline && hasRevealDeadline;
  const selectedIsLeft = Boolean(account.disputeCounterProposerIsLeft);
  if (atOrAfterDeadline) {
    return counter.nonce !== selectedNonce
      || counter.proposerIsLeft !== selectedIsLeft
      || counter.bodyHash.toLowerCase() !== String(account.disputeCounterProofbodyHash || '').toLowerCase();
  }
  if (counter.nonce !== selectedNonce) return counter.nonce < selectedNonce;
  // Equal nonce: only a LEFT proof replaces a selected RIGHT one.
  return counter.proposerIsLeft === selectedIsLeft || !counter.proposerIsLeft;
};

const hasPendingSubmission = async (
  context: WatchtowerSweepContext,
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  appointment: LastResortTowerAppointment,
  actionKind: StoredTowerActionReceipt['actionKind'],
  now: number,
): Promise<boolean> => {
  const receipts = await context.store.listActionReceipts(appointment.lookupKey);
  const digest = computeTowerLastResortPayloadDigest(appointment.lastResortPayload);
  // A mined failure costs gas. Back off only this payload, never its independent secret reveals.
  const failures = receipts.filter(row => row.actionKind === actionKind && row.status === 'error'
    && row.appointmentSequence === appointment.lastResortPayload.appointmentSequence
    && row.payloadDigest === digest && row.error === 'WATCHTOWER_TX_REVERTED' && row.blockNumber);
  const newest = failures.reduce((time, row) => Math.max(time, row.createdAt), 0);
  if (failures.length && now - newest < Math.min(300_000, 30_000 * 2 ** Math.min(failures.length - 1, 4))) return true;
  const sender = provider as WatchtowerRpcSender;
  if (typeof sender.send !== 'function') return false;
  // Check every matching unconfirmed submission (pending or unmined submitted):
  // an older dropped tx must not hide a newer retry still sitting in mempool,
  // while a mined tx (e.g. pre-T registration) never blocks post-T finalization.
  for (const entry of receipts) {
    if (
      (entry.status !== 'pending' && entry.status !== 'submitted') ||
      entry.blockNumber ||
      entry.actionKind !== actionKind ||
      entry.appointmentSequence !== appointment.lastResortPayload.appointmentSequence ||
      entry.triggerHint !== appointment.lastResortPayload.triggerHint ||
      typeof entry.txHash !== 'string' ||
      !entry.txHash.startsWith('0x')
    ) continue;
    const receipt = await withWatchtowerRpcTimeout(
      sender.send('eth_getTransactionReceipt', [entry.txHash]),
      'WATCHTOWER_TX_RECEIPT_READ',
      context.rpcTimeoutMs,
    ) as { blockNumber?: string; status?: string } | null;
    if (receipt?.blockNumber) {
      const block = Number(receipt.blockNumber);
      const status = Number(receipt.status);
      if (!Number.isSafeInteger(block) || block <= 0 || (status !== 0 && status !== 1)) {
        throw new Error('WATCHTOWER_RECEIPT_INVALID');
      }
      await appendAppointmentReceipt(context, appointment, now, status === 0 ? 'error' : 'submitted',
        status === 0 ? 'WATCHTOWER_TX_REVERTED' : undefined, entry.txHash, block, actionKind, entry.payloadDigest);
      if (status === 0) return true;
      continue;
    }
    const pending = await withWatchtowerRpcTimeout(
      sender.send('eth_getTransactionByHash', [entry.txHash]),
      'WATCHTOWER_TX_PENDING_READ',
      context.rpcTimeoutMs,
    );
    if (pending !== null && pending !== undefined) return true;
  }
  return false;
};

type RevealReceiptCandidate = {
  entry: StoredTowerActionReceipt;
  txHash: string;
  isCurrentAppointment: boolean;
};

type PendingBatches = Map<bigint, Set<string>>;

type InFlightPaymentReveals = {
  directPendingHashlocks: Set<string>;
  batchesByEntity: Map<string, PendingBatches>;
  batchNonceUncertain: boolean;
};

const IN_FLIGHT_PROBE_CHUNK_SIZE = 16;
const revealLog = createStructuredLogger('watchtower.reveal');

const parseReceiptHashlocks = (payloadDigest: string | undefined): string[] =>
  (payloadDigest?.toLowerCase().split(',') ?? [])
    .map(part => part.trim())
    .filter(part => /^0x[0-9a-f]{64}$/.test(part));

const collectInFlightRevealCandidates = async (
  context: WatchtowerSweepContext,
  appointment: LastResortTowerAppointment,
  chainId: number,
  depositoryAddress: string,
  needed: ReadonlySet<string>,
  includeUnrelated: boolean,
  probeUntil: number,
): Promise<{ candidates: RevealReceiptCandidate[]; incomplete: boolean }> => {
  const matchingAppointments = new Map<string, LastResortTowerAppointment>([
    [appointment.lookupKey, appointment],
  ]);
  const normalizedDepository = depositoryAddress.toLowerCase();
  for (const candidate of context.revealAppointments) {
    const watch = candidate.lastResortPayload.watch;
    if (watch?.chainId === chainId && watch.depositoryAddress?.toLowerCase() === normalizedDepository) {
      matchingAppointments.set(candidate.lookupKey, candidate);
    }
  }
  const seenTxHashes = new Set<string>();
  const candidates: RevealReceiptCandidate[] = [];
  const unrelated: RevealReceiptCandidate[] = [];
  let incomplete = false;
  for (const candidate of matchingAppointments.values()) {
    if (getPerfMs() >= probeUntil) {
      incomplete = true;
      break;
    }
    const receipts = await context.store.listActionReceipts(candidate.lookupKey);
    const isCurrentAppointment = candidate.lookupKey === appointment.lookupKey;
    for (const entry of receipts) {
      if (
        (entry.status !== 'pending' && entry.status !== 'submitted')
        || entry.blockNumber
        || entry.actionKind !== 'payment_reveal'
        || typeof entry.txHash !== 'string'
        || !entry.txHash.startsWith('0x')
      ) continue;
      // Direct sends only need peers with the same hashlock. Batches also
      // need unrelated transactions that may reserve the next Entity nonce.
      const relevant = parseReceiptHashlocks(entry.payloadDigest).some(hash => needed.has(hash));
      if (!relevant && !includeUnrelated && !isCurrentAppointment) continue;
      const txKey = entry.txHash.toLowerCase();
      if (seenTxHashes.has(txKey)) continue;
      seenTxHashes.add(txKey);
      (relevant ? candidates : unrelated).push({ entry, txHash: entry.txHash, isCurrentAppointment });
    }
  }
  return { candidates: candidates.concat(unrelated), incomplete };
};

const probeInFlightRevealTx = async (
  context: WatchtowerSweepContext,
  sender: Required<WatchtowerRpcSender>,
  candidate: RevealReceiptCandidate,
  probeUntil: number,
): Promise<{ candidate: RevealReceiptCandidate; pending: unknown } | null> => {
  const read = (method: string, label: string) => {
    const remaining = Math.ceil(probeUntil - getPerfMs());
    if (remaining <= 0) throw new Error('WATCHTOWER_REVEAL_PROBE_TIMEOUT');
    return withWatchtowerRpcTimeout(sender.send(method, [candidate.txHash]), label, remaining);
  };
  const receipt = await read('eth_getTransactionReceipt', 'WATCHTOWER_TX_RECEIPT_READ');
  if (receipt && typeof receipt === 'object') {
    const mined = receipt as { blockNumber?: unknown; status?: unknown };
    const block = Number(mined.blockNumber);
    const status = Number(mined.status);
    if (!Number.isSafeInteger(block) || block <= 0 || mined.status === null || (status !== 0 && status !== 1)) {
      throw new Error('WATCHTOWER_REVEAL_RECEIPT_INVALID');
    }
    const { entry } = candidate;
    await context.store.appendActionReceipt(buildActionReceipt(
      entry.lookupKey, entry.runtimeId, entry.triggerHint, entry.appointmentSequence,
      status === 1 ? 'submitted' : 'error', entry.createdAt,
      status === 0 ? 'WATCHTOWER_TX_REVERTED' : undefined,
      candidate.txHash, block, 'payment_reveal', entry.payloadDigest,
    ));
    return null;
  }
  const pending = await read('eth_getTransactionByHash', 'WATCHTOWER_TX_READ');
  if (pending === null || pending === undefined) return null;
  return { candidate, pending };
};

const recordInFlightRevealTx = (
  result: InFlightPaymentReveals,
  appointment: LastResortTowerAppointment,
  hasDirectSecretReveal: boolean,
  candidate: RevealReceiptCandidate,
  pending: unknown,
): void => {
  const { entry, isCurrentAppointment } = candidate;
  const hashlocks = parseReceiptHashlocks(entry.payloadDigest);
  const rawData = typeof pending === 'object'
    ? (pending as { input?: unknown; data?: unknown }).input ?? (pending as { input?: unknown; data?: unknown }).data
    : undefined;
  let parsedName: string | undefined;
  let parsedBatchEntity: string | undefined;
  let parsedBatchNonce: bigint | undefined;
  if (typeof rawData === 'string' && rawData.startsWith('0x')) {
    try {
      const parsed = DEPOSITORY_INTERFACE.parseTransaction({ data: rawData });
      parsedName = parsed?.name;
      if (parsed?.name === 'processBatch') {
        parsedBatchEntity = String(parsed.args[0]).toLowerCase();
        parsedBatchNonce = BigInt(parsed.args[3]);
      }
    } catch {
      parsedName = undefined;
    }
  }
  if (parsedName === 'processBatch' && parsedBatchEntity !== undefined && parsedBatchNonce !== undefined) {
    const batches = result.batchesByEntity.get(parsedBatchEntity) ?? new Map<bigint, Set<string>>();
    const nonceSet = batches.get(parsedBatchNonce) ?? new Set<string>();
    for (const hashlock of hashlocks) nonceSet.add(hashlock);
    batches.set(parsedBatchNonce, nonceSet);
    result.batchesByEntity.set(parsedBatchEntity, batches);
    return;
  }
  const matchesCurrent =
    isCurrentAppointment
    && entry.appointmentSequence === appointment.lastResortPayload.appointmentSequence
    && entry.triggerHint === appointment.lastResortPayload.triggerHint;
  if (parsedName === 'revealSecret') {
    // The Depository records one timestamp per hashlock across all Accounts.
    for (const hashlock of hashlocks) result.directPendingHashlocks.add(hashlock);
    return;
  }
  if (parsedName !== undefined) return;
  if (!entry.payloadDigest?.includes(',') && hasDirectSecretReveal) {
    for (const hashlock of hashlocks) result.directPendingHashlocks.add(hashlock);
  } else if (entry.payloadDigest?.includes(',') || !hasDirectSecretReveal) {
    // A receipt without calldata cannot reserve a nonce on any particular Entity.
    result.batchNonceUncertain = true;
    if (matchesCurrent) {
      for (const hashlock of hashlocks) result.directPendingHashlocks.add(hashlock);
    }
  }
};

const getInFlightPaymentReveals = async (
  context: WatchtowerSweepContext,
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  appointment: LastResortTowerAppointment,
  chainId: number,
  depositoryAddress: string,
  hasDirectSecretReveal: boolean,
  needed: ReadonlySet<string>,
  needsBatchNonce: boolean,
  probeUntil: number,
): Promise<InFlightPaymentReveals> => {
  const result: InFlightPaymentReveals = {
    directPendingHashlocks: new Set<string>(),
    batchesByEntity: new Map(),
    batchNonceUncertain: false,
  };
  const sender = provider as WatchtowerRpcSender;
  if (typeof sender.send !== 'function') return result;
  const requiredSender = sender as Required<WatchtowerRpcSender>;
  const { candidates, incomplete } = await collectInFlightRevealCandidates(
    context,
    appointment,
    chainId,
    depositoryAddress,
    needed,
    needsBatchNonce,
    probeUntil,
  );
  result.batchNonceUncertain = incomplete;
  for (let i = 0; i < candidates.length; i += IN_FLIGHT_PROBE_CHUNK_SIZE) {
    // Do not start another chunk with less than one timer tick remaining.
    if (probeUntil - getPerfMs() < 1) {
      result.batchNonceUncertain = true;
      break;
    }
    const chunk = candidates.slice(i, i + IN_FLIGHT_PROBE_CHUNK_SIZE);
    const probed = await Promise.all(chunk.map(async candidate => {
      try {
        return await probeInFlightRevealTx(context, requiredSender, candidate, probeUntil);
      } catch (error) {
        if (!hasDirectSecretReveal || (candidate.isCurrentAppointment && getPerfMs() < probeUntil)) throw error;
        // Keep the other successful probes, but never guess the batch nonce.
        result.batchNonceUncertain = true;
        revealLog.warn('peer_probe_failed', { chainId, txHash: candidate.txHash });
        return null;
      }
    }));
    for (const item of probed) {
      if (!item) continue;
      recordInFlightRevealTx(
        result,
        appointment,
        hasDirectSecretReveal,
        item.candidate,
        item.pending,
      );
    }
  }
  return result;
};

const resolveClauseEvaluatorAddress = async (
  context: WatchtowerSweepContext,
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  depository: WatchtowerDepositoryContract,
  chainId: number,
  depositoryAddress: string,
): Promise<string> => {
  const cacheKey = `${chainId}:${depositoryAddress.toLowerCase()}`;
  const cached = context.clauseEvaluatorCache.get(cacheKey);
  if (cached) return cached;
  const sender = provider as WatchtowerRpcSender & {
    call?: (tx: { to: string; data: string }) => Promise<string>;
  };
  let resolved = '';
  if (typeof depository.clauseEvaluator === 'function') {
    const rawAddr = await withWatchtowerRpcTimeout(
      depository.clauseEvaluator(),
      'WATCHTOWER_CLAUSE_EVALUATOR_READ',
      context.rpcTimeoutMs,
    );
    if (isHexLike(rawAddr, 42)) resolved = rawAddr.toLowerCase();
  } else if (typeof sender.call === 'function') {
    const raw = await withWatchtowerRpcTimeout(
      sender.call({ to: depositoryAddress, data: DEPOSITORY_INTERFACE.encodeFunctionData('clauseEvaluator') }),
      'WATCHTOWER_CLAUSE_EVALUATOR_READ',
      context.rpcTimeoutMs,
    );
    if (isHexLike(raw) && raw !== '0x') {
      resolved = String(DEPOSITORY_INTERFACE.decodeFunctionResult('clauseEvaluator', raw)[0]).toLowerCase();
    }
  } else if (typeof sender.send === 'function') {
    const raw = await withWatchtowerRpcTimeout(
      sender.send('eth_call', [{ to: depositoryAddress, data: DEPOSITORY_INTERFACE.encodeFunctionData('clauseEvaluator') }, 'latest']),
      'WATCHTOWER_CLAUSE_EVALUATOR_READ',
      context.rpcTimeoutMs,
    );
    if (typeof raw === 'string' && isHexLike(raw) && raw !== '0x') {
      resolved = String(DEPOSITORY_INTERFACE.decodeFunctionResult('clauseEvaluator', raw)[0]).toLowerCase();
    }
  }
  if (!resolved || resolved === ethers.ZeroAddress.toLowerCase()) {
    throw new Error('WATCHTOWER_CLAUSE_EVALUATOR_UNREADABLE');
  }
  context.clauseEvaluatorCache.set(cacheKey, resolved);
  return resolved;
};

const resolveWatchtowerEntityRegistry = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  depository: unknown,
  depositoryAddress: string,
  rpcTimeoutMs: number,
): Promise<string | null> => {
  const sender = provider as WatchtowerRpcSender & {
    call?: (tx: { to: string; data: string }) => Promise<string>;
  };
  let entityRegistryAddress = '';
  const maybeDepository = depository as { entityRegistry?: () => Promise<string> };
  if (typeof maybeDepository.entityRegistry === 'function') {
    const rawAddr = await withWatchtowerRpcTimeout(
      maybeDepository.entityRegistry(),
      'WATCHTOWER_ENTITY_REGISTRY_READ',
      rpcTimeoutMs,
    );
    if (isHexLike(rawAddr, 42)) entityRegistryAddress = rawAddr.toLowerCase();
  } else if (typeof sender.call === 'function') {
    const raw = await withWatchtowerRpcTimeout(
      sender.call({ to: depositoryAddress, data: DEPOSITORY_INTERFACE.encodeFunctionData('entityRegistry') }),
      'WATCHTOWER_ENTITY_REGISTRY_READ',
      rpcTimeoutMs,
    );
    if (isHexLike(raw) && raw !== '0x') {
      entityRegistryAddress = String(DEPOSITORY_INTERFACE.decodeFunctionResult('entityRegistry', raw)[0]).toLowerCase();
    }
  }
  if (!entityRegistryAddress || entityRegistryAddress === ethers.ZeroAddress.toLowerCase()) return null;
  return entityRegistryAddress;
};

const callEntityRegistryRead = async (
  sender: WatchtowerRpcSender & { call?: (tx: { to: string; data: string }) => Promise<string> },
  entityRegistryAddress: string,
  callData: string,
  label: string,
  rpcTimeoutMs: number,
): Promise<string | null> => {
  if (typeof sender.call === 'function') {
    const raw = await withWatchtowerRpcTimeout(
      sender.call({ to: entityRegistryAddress, data: callData }),
      label,
      rpcTimeoutMs,
    );
    return isHexLike(raw) && raw !== '0x' ? raw : null;
  }
  if (typeof sender.send === 'function') {
    const raw = await withWatchtowerRpcTimeout(
      sender.send('eth_call', [{ to: entityRegistryAddress, data: callData }, 'latest']),
      label,
      rpcTimeoutMs,
    );
    return typeof raw === 'string' && raw.startsWith('0x') && raw !== '0x' ? raw : null;
  }
  return null;
};

const readWatchtowerMinSequence = async (
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  depository: unknown,
  watch: TowerLastResortWatchV1,
  rpcTimeoutMs: number,
): Promise<bigint> => {
  const entityRegistryAddress = await resolveWatchtowerEntityRegistry(
    provider,
    depository,
    watch.depositoryAddress,
    rpcTimeoutMs,
  );
  // Any answer but a number stops this sweep of the appointment: taken for "not revoked" it would publish the
  // client's secrets after a revocation.
  const unreadable = () => new Error('WATCHTOWER_REVOCATION_UNREADABLE');
  if (!entityRegistryAddress) throw unreadable();
  const sender = provider as WatchtowerRpcSender & {
    call?: (tx: { to: string; data: string }) => Promise<string>;
  };
  const rawGlobal = await callEntityRegistryRead(
    sender,
    entityRegistryAddress,
    ENTITY_REGISTRY_INTERFACE.encodeFunctionData('watchtowerMinSequence', [watch.watchedEntityId]),
    'WATCHTOWER_MIN_SEQUENCE_READ',
    rpcTimeoutMs,
  );
  if (rawGlobal === null) throw unreadable();
  const globalMin = BigInt(ENTITY_REGISTRY_INTERFACE.decodeFunctionResult('watchtowerMinSequence', rawGlobal)[0]);
  const rawPair = await callEntityRegistryRead(
    sender,
    entityRegistryAddress,
    ENTITY_REGISTRY_INTERFACE.encodeFunctionData('watchtowerPairMinSequence', [watch.watchedEntityId, watch.counterentity]),
    'WATCHTOWER_PAIR_MIN_SEQUENCE_READ',
    rpcTimeoutMs,
  );
  if (rawPair === null) throw unreadable();
  const pairMin = BigInt(ENTITY_REGISTRY_INTERFACE.decodeFunctionResult('watchtowerPairMinSequence', rawPair)[0]);
  return globalMin > pairMin ? globalMin : pairMin;
};

const encodeInitialDisputeProofAbi = (proof: BoardExpiryDisputeStartRequest['initialProof']): string =>
  ABI_CODER.encode([INITIAL_DISPUTE_PROOF_PARAM], [{
    counterentity: normalizeHex32(proof.counterentity, 'START_COUNTERENTITY'),
    nonce: BigInt(proof.nonce),
    proposerIsLeft: Boolean(proof.proposerIsLeft),
    proofbodyHash: normalizeHex32(proof.proofbodyHash, 'START_PROOFBODY_HASH'),
    initialProofbody: towerProofBodyForAbi(normalizeFinalProofbody(proof.initialProofbody)),
    watchSeed: normalizeHex32(proof.watchSeed, 'START_WATCH_SEED'),
    sig: proof.sig,
    starterInitialArguments: proof.starterInitialArguments,
    starterCounterArguments: proof.starterCounterArguments,
    starterCounterProofCommitment: normalizeHex32(
      proof.starterCounterProofCommitment,
      'START_COUNTER_COMMITMENT',
    ),
  }]);

const resolveBoardExpiryMeta = (request: BoardExpiryDisputeStartRequest) => {
  const watchedEntityId = normalizeHex32(request.watchedEntityId, 'WATCH_ENTITY');
  const counterentity = normalizeHex32(request.counterentity, 'WATCH_COUNTERENTITY');
  const retiredEntityId = request.retiredEntityId
    ? normalizeHex32(request.retiredEntityId, 'RETIRED_ENTITY_ID')
    : counterentity;
  const retiredBoardHash = normalizeHex32(request.retiredBoardHash, 'RETIRED_BOARD_HASH');
  const lookupKey = request.lookupKey && isHexLike(request.lookupKey, 66)
    ? request.lookupKey.toLowerCase()
    : ethers.keccak256(ethers.toUtf8Bytes(`board_expiry:${watchedEntityId}:${counterentity}`));
  const runtimeId = request.runtimeId && isHexLike(request.runtimeId, 42)
    ? request.runtimeId.toLowerCase()
    : ethers.ZeroAddress;
  return {
    lookupKey,
    runtimeId,
    watchedEntityId,
    counterentity,
    retiredEntityId,
    retiredBoardHash,
    triggerHint: `board_expiry:${retiredBoardHash}`,
    payloadDigest: ethers.keccak256(ethers.toUtf8Bytes(serializeTaggedJson(request))),
  };
};

const safeBoardExpiryMeta = (request: BoardExpiryDisputeStartRequest) => {
  try {
    return resolveBoardExpiryMeta(request);
  } catch {
    const rawLookup = typeof request?.lookupKey === 'string' && isHexLike(request.lookupKey, 66)
      ? request.lookupKey.toLowerCase()
      : ethers.ZeroHash;
    const rawRuntime = typeof request?.runtimeId === 'string' && isHexLike(request.runtimeId, 42)
      ? request.runtimeId.toLowerCase()
      : ethers.ZeroAddress;
    return {
      lookupKey: rawLookup,
      runtimeId: rawRuntime,
      triggerHint: 'board_expiry:invalid',
      payloadDigest: ethers.ZeroHash,
    };
  }
};

const hasActiveBoardExpirySubmission = async (
  context: WatchtowerSweepContext,
  provider: WatchtowerSweepProvider | JsonRpcProvider,
  lookupKey: string,
  triggerHint: string,
  appointmentSequence: number,
  payloadDigest: string,
): Promise<boolean> => {
  const receipts = await context.store.listActionReceipts(lookupKey);
  const sender = provider as WatchtowerRpcSender;
  for (const entry of receipts) {
    if (
      entry.actionKind !== 'board_expiry_start'
      || entry.triggerHint !== triggerHint
      || entry.appointmentSequence !== appointmentSequence
    ) continue;
    if (
      entry.status === 'skipped'
      && entry.error === 'WATCHTOWER_BOARD_EXPIRY_WINDOW_PASSED'
      && entry.payloadDigest === payloadDigest
    ) return true;
    if (entry.status === 'submitted' && (!entry.txHash || typeof sender.send !== 'function')) return true;
    if ((entry.status !== 'pending' && entry.status !== 'submitted') || !entry.txHash || typeof sender.send !== 'function') continue;
    const mined = await withWatchtowerRpcTimeout(
      sender.send('eth_getTransactionReceipt', [entry.txHash]),
      'WATCHTOWER_TX_RECEIPT_READ',
      context.rpcTimeoutMs,
    ) as { blockNumber?: string } | null;
    if (mined?.blockNumber) return true;
    const pending = await withWatchtowerRpcTimeout(
      sender.send('eth_getTransactionByHash', [entry.txHash]),
      'WATCHTOWER_TX_PENDING_READ',
      context.rpcTimeoutMs,
    );
    if (pending !== null && pending !== undefined) return true;
  }
  return false;
};

const buildWatchtowerStartDisputeAuthorization = (
  request: BoardExpiryDisputeStartRequest,
  towerAddress: string,
): { authorization: WatchtowerStartDisputeAuthorization; ownerHash: string } => {
  const authorization: WatchtowerStartDisputeAuthorization = {
    towerAddress: towerAddress.toLowerCase(),
    entityId: normalizeHex32(request.watchedEntityId, 'WATCH_ENTITY'),
    counterentity: normalizeHex32(request.counterentity, 'WATCH_COUNTERENTITY'),
    nonce: request.initialProof.nonce,
    proofbodyHash: normalizeHex32(request.initialProof.proofbodyHash, 'START_PROOFBODY_HASH'),
    starterInitialArgumentsHash: ethers.keccak256(request.initialProof.starterInitialArguments),
    expiryWindowSeconds: request.expiryWindowSeconds,
    appointmentSequence: request.appointmentSequence,
  };
  const ownerHash = hashWatchtowerStartDisputeHankoPayload(
    { chainId: request.chainId, depositoryAddress: request.depositoryAddress },
    authorization,
  );
  return { authorization, ownerHash };
};

// Simulate with the same signer, calldata and gas cap as the paid transaction.
// Never treat a simulation error as a permanent revocation. The dispute may advance.
const preflightDispute = async <Args extends unknown[]>(
  context: WatchtowerSweepContext, method: DisputeMethod<Args>, args: Args,
): Promise<void> => {
  if (!method.staticCall) {
    if (context.customContractFactory) return;
    throw new Error('WATCHTOWER_DISPUTE_SIMULATION_UNAVAILABLE');
  }
  if (!await withWatchtowerRpcTimeout(method.staticCall(...args), 'WATCHTOWER_DISPUTE_SIMULATE', context.rpcTimeoutMs)) {
    throw new Error('WATCHTOWER_DISPUTE_SIMULATION_REFUSED');
  }
};

const processBoardExpiryDisputeStart = async (
  context: WatchtowerSweepContext,
  request: BoardExpiryDisputeStartRequest,
  createdAt: number,
): Promise<'submitted' | 'skipped'> => {
  const rpcUrl = context.customProviderFactory
    ? normalizeRpcUrl(request.rpcUrl)
    : assertWatchtowerRpcUrlAllowed(request.rpcUrl, context.allowedRpcUrls);
  const depositoryAddress = assertWatchtowerDepositoryAllowed(
    request.chainId,
    request.depositoryAddress,
    context.allowedDepositories,
  );
  const meta = resolveBoardExpiryMeta(request);
  const {
    lookupKey,
    runtimeId,
    watchedEntityId,
    counterentity,
    retiredEntityId,
    retiredBoardHash,
    triggerHint,
    payloadDigest,
  } = meta;
  if (normalizeHex32(request.initialProof.counterentity, 'START_COUNTERENTITY') !== counterentity) {
    throw new Error('WATCHTOWER_START_DISPUTE_COUNTERENTITY_MISMATCH');
  }
  if (
    !Number.isSafeInteger(request.expiryWindowSeconds)
    || request.expiryWindowSeconds <= 0
    || request.expiryWindowSeconds > MAX_BOARD_EXPIRY_WINDOW_SECONDS
  ) {
    throw new Error('WATCHTOWER_START_DISPUTE_WINDOW_INVALID');
  }
  const watch: TowerLastResortWatchV1 = {
    rpcUrl,
    chainId: request.chainId,
    depositoryAddress,
    watchedEntityId,
    counterentity,
  };
  const provider = context.providerFactory(rpcUrl, request.chainId);
  const depository = await context.contractFactory(watch, context.towerWallet, provider);
  if (typeof depository.watchtowerStartDispute !== 'function') {
    throw new Error('WATCHTOWER_START_DISPUTE_CONTRACT_METHOD_MISSING');
  }
  if (await hasActiveBoardExpirySubmission(context, provider, lookupKey, triggerHint, request.appointmentSequence, payloadDigest)) {
    return 'skipped';
  }
  const minSeq = await readWatchtowerMinSequence(provider, depository, watch, context.rpcTimeoutMs);
  if (BigInt(request.appointmentSequence) < minSeq) {
    await context.store.appendActionReceipt(buildActionReceipt(
      lookupKey, runtimeId, triggerHint, request.appointmentSequence,
      'skipped', createdAt, 'WATCHTOWER_APPOINTMENT_REVOKED', undefined, undefined, 'board_expiry_start', payloadDigest,
    ));
    return 'skipped';
  }

  const entityRegistryAddress = await resolveWatchtowerEntityRegistry(
    provider,
    depository,
    depositoryAddress,
    context.rpcTimeoutMs,
  );
  if (!entityRegistryAddress) return 'skipped';
  const sender = provider as WatchtowerRpcSender & {
    call?: (tx: { to: string; data: string }) => Promise<string>;
  };
  const validUntilRaw = await callEntityRegistryRead(
    sender,
    entityRegistryAddress,
    ENTITY_REGISTRY_INTERFACE.encodeFunctionData('retiredBoardValidUntil', [retiredEntityId, retiredBoardHash]),
    'WATCHTOWER_RETIRED_BOARD_VALID_UNTIL',
    context.rpcTimeoutMs,
  );
  if (validUntilRaw === null) return 'skipped';
  const validUntil = BigInt(ENTITY_REGISTRY_INTERFACE.decodeFunctionResult('retiredBoardValidUntil', validUntilRaw)[0]);
  const currentBlockNumber = await readProviderBlockNumber(provider, context.rpcTimeoutMs);
  const currentTimestamp = await readProviderBlockTimestamp(provider, currentBlockNumber, context.rpcTimeoutMs);
  if (validUntil === 0n) return 'skipped';
  if (currentTimestamp >= validUntil) {
    await context.store.appendActionReceipt(buildActionReceipt(
      lookupKey, runtimeId, triggerHint, request.appointmentSequence,
      'skipped', createdAt, 'WATCHTOWER_BOARD_EXPIRY_WINDOW_PASSED', undefined, undefined, 'board_expiry_start', payloadDigest,
    ));
    return 'skipped';
  }
  if (currentTimestamp + BigInt(request.expiryWindowSeconds) < validUntil) {
    return 'skipped';
  }
  const account = await withWatchtowerRpcTimeout(
    depository._accounts(computeAccountKey(watchedEntityId, counterentity)),
    'WATCHTOWER_ACCOUNT_READ',
    context.rpcTimeoutMs,
  );
  if (
    String(account.disputeHash || '').toLowerCase() !== ZERO_HASH
    || BigInt(account.nonce || 0n) >= BigInt(request.initialProof.nonce)
  ) {
    await context.store.appendActionReceipt(buildActionReceipt(
      lookupKey, runtimeId, triggerHint, request.appointmentSequence,
      'skipped', createdAt, 'WATCHTOWER_BOARD_EXPIRY_DISPUTE_ALREADY_ACTIVE', undefined, undefined, 'board_expiry_start', payloadDigest,
    ));
    return 'skipped';
  }
  if (!isHexLike(request.ownerAuthorizationHanko) || request.ownerAuthorizationHanko === '0x') {
    throw new Error('WATCHTOWER_START_DISPUTE_AUTH_EMPTY');
  }
  const { ownerHash } = buildWatchtowerStartDisputeAuthorization(request, context.towerWallet.address);
  if (!isHexLike(ownerHash, 66)) throw new Error('WATCHTOWER_START_DISPUTE_HASH_INVALID');
  const args: StartArgs = [
    watchedEntityId, encodeInitialDisputeProofAbi(request.initialProof), retiredBoardHash,
    request.expiryWindowSeconds, request.appointmentSequence, request.ownerAuthorizationHanko,
  ];
  await preflightDispute(context, depository.watchtowerStartDispute, args);
  const tx = await withWatchtowerRpcTimeout(
    depository.watchtowerStartDispute(...args),
    'WATCHTOWER_START_DISPUTE_SEND',
    context.txSendTimeoutMs,
  );
  const txHash = String(tx.hash || '');
  if (txHash) {
    await context.store.appendActionReceipt(buildActionReceipt(
      lookupKey, runtimeId, triggerHint, request.appointmentSequence,
      'pending', createdAt, undefined, txHash, 0, 'board_expiry_start', payloadDigest,
    ));
  }
  const receipt = await waitForReceiptWithTimeout(tx, context.txWaitTimeoutMs);
  if (receipt?.blockNumber) {
    await context.store.appendActionReceipt(buildActionReceipt(
      lookupKey, runtimeId, triggerHint, request.appointmentSequence,
      receipt.status === 0 ? 'error' : 'submitted',
      createdAt,
      receipt.status === 0 ? 'WATCHTOWER_TX_REVERTED' : undefined,
      txHash || undefined,
      Number(receipt.blockNumber),
      'board_expiry_start',
      payloadDigest,
    ));
  }
  return 'submitted';
};

const formatSweepError = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** An appointment whose dispute is live on chain, with the remedy that the dispute's own watch seed decrypted. */
type OpenAppointment = Readonly<{
  context: WatchtowerSweepContext;
  provider: ReturnType<SweepProviderFactory>;
  depository: Awaited<ReturnType<SweepContractFactory>>;
  appointment: LastResortTowerAppointment;
  createdAt: number;
  account: OnchainDisputeAccount;
  disputeContext: ActiveDisputeContext;
  remedy: TowerCounterDisputeRemedy;
  currentTimestamp: bigint;
  blockReadAtMs: number;
}>;

const sendAndRecord = async (
  { context, appointment, createdAt }: OpenAppointment,
  actionKind: StoredTowerActionReceipt['actionKind'],
  sending: Promise<WatchtowerTx>,
  label: string,
  customPayloadDigest?: string,
): Promise<void> => {
  const tx = await withWatchtowerRpcTimeout(sending, label, context.txSendTimeoutMs);
  const txHash = String(tx.hash || '');
  // Persist the broadcast txHash as 'pending' BEFORE waiting for inclusion so a
  // crash during wait() cannot trigger a duplicate paid submission on restart,
  // then upgrade that exact record in-place to 'submitted' once mined.
  await appendAppointmentReceipt(context, appointment, createdAt, 'pending', undefined, txHash, 0, actionKind, customPayloadDigest);
  const receipt = await waitForReceiptWithTimeout(tx, context.txWaitTimeoutMs);
  if (!receipt?.blockNumber) return;
  await appendAppointmentReceipt(
    context,
    appointment,
    createdAt,
    receipt.status === 0 ? 'error' : 'submitted',
    receipt.status === 0 ? 'WATCHTOWER_TX_REVERTED' : undefined,
    txHash,
    Number(receipt.blockNumber),
    actionKind,
    customPayloadDigest,
  );
};

const broadcastDirectReveals = async (
  opened: OpenAppointment,
  revealSecret: (secret: string) => Promise<WatchtowerTx>,
  toReveal: ReadonlyArray<{ hashlock: string; secret: string }>,
): Promise<boolean> => {
  const { context, appointment } = opened;
  const broadcast: Array<{ tx: WatchtowerTx; txHash: string; hashlock: string }> = [];
  for (const { hashlock, secret } of toReveal) {
    const tx = await withWatchtowerRpcTimeout(revealSecret(secret), 'WATCHTOWER_REVEAL_SEND', context.txSendTimeoutMs);
    const txHash = String(tx.hash || '');
    await appendAppointmentReceipt(context, appointment, opened.createdAt, 'pending', undefined, txHash, 0, 'payment_reveal', hashlock);
    broadcast.push({ tx, txHash, hashlock });
  }
  await Promise.all(broadcast.map(async ({ tx, txHash, hashlock }) => {
    const receipt = await waitForReceiptWithTimeout(tx, context.txWaitTimeoutMs);
    if (!receipt?.blockNumber) return;
    await appendAppointmentReceipt(
      context, appointment, opened.createdAt,
      receipt.status === 0 ? 'error' : 'submitted',
      receipt.status === 0 ? 'WATCHTOWER_TX_REVERTED' : undefined,
      txHash, Number(receipt.blockNumber), 'payment_reveal', hashlock,
    );
  }));
  return true;
};

/**
 * A payment counts only if its secret is on chain before its deadline, and nobody finalizes before that deadline: a
 * secret that travels inside the counter-proof always arrives too late. So the tower publishes what its client knew as
 * soon as a dispute opens the appointment. It signs as an Entity of its own key, so no client authority is involved.
 */
const publishPaymentSecrets = async (opened: OpenAppointment): Promise<boolean> => {
  const { context, provider, depository, remedy, appointment, currentTimestamp } = opened;
  const { finalProofbody, leftArguments, rightArguments, counterentity } = remedy.latestProof;
  if (finalProofbody.transformers.length === 0) return false;
  const evaluator = await resolveClauseEvaluatorAddress(
    context, provider, depository, remedy.chainId, remedy.depositoryAddress,
  );
  const watchedIsLeft = remedy.watchedEntityId.toLowerCase() < counterentity.toLowerCase();
  const secrets = new Map(decodeDisputeStarterInitialSecrets(watchedIsLeft ? leftArguments : rightArguments, {
    transformers: finalProofbody.transformers, canonicalClauseEvaluatorAddress: evaluator,
  }).map(secret => [hashHtlcSecret(secret), secret]));
  const owed = proofBodyPayments(towerProofBodyForAbi(finalProofbody), evaluator).flatMap(payment => {
    if (payment.paysLeft !== watchedIsLeft || BigInt(payment.deadline) <= currentTimestamp) return [];
    const secret = secrets.get(payment.hashlock);
    return secret === undefined ? [] : [{ hashlock: payment.hashlock, secret, deadline: payment.deadline }];
  });
  if (owed.length === 0) return false;
  const { secretReveals, revealSecret, entityNonces, processBatch } = depository;
  if (!secretReveals || (!revealSecret && (!entityNonces || !processBatch))) {
    throw new Error('WATCHTOWER_REVEAL_UNAVAILABLE');
  }
  const unrevealed: Array<{ hashlock: string; secret: string }> = [];
  let earliest = Infinity;
  for (const { hashlock, secret, deadline } of owed) {
    const revealedAt = await withWatchtowerRpcTimeout(secretReveals(hashlock), 'WATCHTOWER_REVEAL_READ', context.rpcTimeoutMs);
    if (revealedAt !== 0n) continue;
    earliest = Math.min(earliest, deadline);
    unrevealed.push({ hashlock: hashlock.toLowerCase(), secret });
  }
  if (unrevealed.length === 0) return false;
  const towerEntity = generateLazyEntityId([context.towerWallet.address], 1n);
  const needsBatchNonce = Boolean(entityNonces && processBatch) && (unrevealed.length > 1 || !revealSecret);
  // Share one RPC budget across all receipt probes. Reserve at least three
  // quarters of the estimated remaining chain time for broadcast and inclusion.
  const now = getPerfMs();
  const remainingMs = (earliest - Number(currentTimestamp)) * 1_000 - (now - opened.blockReadAtMs);
  const probeUntil = now + Math.min(context.rpcTimeoutMs, Math.max(0, remainingMs / 4));
  const inFlight = await getInFlightPaymentReveals(
    context, provider, appointment, remedy.chainId, remedy.depositoryAddress,
    Boolean(revealSecret), new Set(unrevealed.map(item => item.hashlock)), needsBatchNonce, probeUntil,
  );
  const coveredInFlightHashlocks = new Set<string>(inFlight.directPendingHashlocks);
  let nextNonce: bigint | undefined;
  if (entityNonces) {
    // A pending reveal covers the same hashlock across Accounts, but a batch
    // after a gap cannot execute. Check continuity on its own Entity only.
    const coverContiguous = async (entity: string, batches?: PendingBatches): Promise<bigint> => {
      const remaining = Math.ceil(probeUntil - getPerfMs());
      if (remaining <= 0) throw new Error('WATCHTOWER_REVEAL_PROBE_TIMEOUT');
      const nonce = await withWatchtowerRpcTimeout(entityNonces(entity), 'WATCHTOWER_NONCE_READ', remaining);
      let next = BigInt(nonce) + 1n;
      while (batches?.has(next)) {
        for (const hash of batches.get(next) ?? []) coveredInFlightHashlocks.add(hash);
        next += 1n;
      }
      return next;
    };
    const active = towerEntity.toLowerCase();
    const own = inFlight.batchesByEntity.get(active);
    if ((needsBatchNonce && !inFlight.batchNonceUncertain) || own) {
      try {
        nextNonce = await coverContiguous(towerEntity, own);
      } catch (error) {
        if (!revealSecret) throw error;
        inFlight.batchNonceUncertain = true;
      }
    }
    const foreign = [...inFlight.batchesByEntity].filter(([entity, batches]) =>
      entity !== active && [...batches.values()].some(hashes => unrevealed.some(item =>
        !coveredInFlightHashlocks.has(item.hashlock) && hashes.has(item.hashlock)
      ))
    );
    for (let i = 0; i < foreign.length; i += IN_FLIGHT_PROBE_CHUNK_SIZE) {
      if (getPerfMs() >= probeUntil) break;
      await Promise.all(foreign.slice(i, i + IN_FLIGHT_PROBE_CHUNK_SIZE).map(async ([entity, batches]) => {
        try {
          await coverContiguous(entity, batches);
        } catch {
          // An unverifiable peer batch must not suppress this tower's reveal.
          revealLog.warn('peer_nonce_read_failed', { chainId: remedy.chainId, entity });
        }
      }));
    }
  }
  const pendingUnrevealed = unrevealed.filter(item => !coveredInFlightHashlocks.has(item.hashlock));
  if (pendingUnrevealed.length === 0) return false;
  const useProcessBatch = needsBatchNonce && !inFlight.batchNonceUncertain && (pendingUnrevealed.length > 1 || !revealSecret);
  if (revealSecret && !useProcessBatch) return broadcastDirectReveals(opened, revealSecret, pendingUnrevealed);
  if (!entityNonces || !processBatch) throw new Error('WATCHTOWER_REVEAL_UNAVAILABLE');
  if (inFlight.batchNonceUncertain || nextNonce === undefined) throw new Error('WATCHTOWER_REVEAL_NONCE_UNCERTAIN');
  const batch = createEmptyBatch();
  for (const { secret } of pendingUnrevealed) batch.revealSecrets.push({ transformer: evaluator, secret });
  const signed = prepareSignedBatch(
    batch, towerEntity, context.towerWallet.privateKey, BigInt(remedy.chainId), remedy.depositoryAddress,
    nextNonce - 1n,
  );
  const revealDigest = pendingUnrevealed.map(item => item.hashlock).sort().join(',');
  await sendAndRecord(opened, 'payment_reveal',
    processBatch(towerEntity, signed.encodedBatch, signed.hankoData, signed.nextNonce), 'WATCHTOWER_REVEAL_SEND', revealDigest);
  return true;
};

const configuredWatchtowerGasHeadroomBps = (): number => {
  const raw = process.env['JADAPTER_GAS_HEADROOM_BPS'];
  if (!raw) return GAS_HEADROOM_BPS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 10_000) {
    throw new Error(`J_GAS_HEADROOM_INVALID:${raw}`);
  }
  return parsed;
};

const plainCounterDisputeOverrides = async (
  opened: OpenAppointment,
  finalizationArg: WatchtowerFinalizationArg,
): Promise<{ gasLimit: bigint } | null> => {
  const { context, provider, depository, remedy } = opened;
  if (context.signsForTron(remedy.chainId)) return null;
  const estimateGas = depository.watchtowerCounterDispute.estimateGas;
  if (typeof estimateGas !== 'function') return null;
  const cap = transactionGasCap(remedy.chainId, await readLatestBlockGasLimit(provider, context.rpcTimeoutMs));
  const estimate = await withWatchtowerRpcTimeout(
    estimateGas(
      remedy.watchedEntityId,
      finalizationArg,
      remedy.lastResortWindowSeconds,
      remedy.appointmentSequence,
      remedy.ownerAuthorizationHanko,
    ),
    'WATCHTOWER_COUNTER_DISPUTE_ESTIMATE',
    context.rpcTimeoutMs,
  );
  return { gasLimit: gasLimitWithinCap({ estimate, cap, headroomBps: configuredWatchtowerGasHeadroomBps() }) };
};

const submitCounterDisputeTx = async (opened: OpenAppointment): Promise<void> => {
  const { depository, disputeContext, remedy } = opened;
  // Solidity binds the counter-dispute to the side recorded in
  // DisputeStarted. The appointment stores the watched/finalizer side only,
  // so the event—not a locally guessed left/right role—selects peer arguments.
  const otherArguments = disputeContext.startedByLeft
    ? remedy.latestProof.rightArguments
    : remedy.latestProof.leftArguments;
  const remedyProofCommitment = ethers.keccak256(ABI_CODER.encode(
    ['uint256', 'bool', 'bytes32'],
    [
      remedy.latestProof.finalNonce,
      remedy.latestProof.proposerIsLeft,
      computeProofBodyHash(remedy.latestProof.finalProofbody),
    ],
  ));
  const starterArguments = remedyProofCommitment.toLowerCase() ===
    disputeContext.starterCounterProofCommitment.toLowerCase()
    ? disputeContext.starterCounterArguments
    : '0x';
  const finalizationArg = {
    counterentity: remedy.latestProof.counterentity,
    initialNonce: disputeContext.initialNonce,
    finalNonce: remedy.latestProof.finalNonce,
    proposerIsLeft: remedy.latestProof.proposerIsLeft,
    initialProofbodyHash: disputeContext.initialProofbodyHash,
    finalProofbody: towerProofBodyForAbi(remedy.latestProof.finalProofbody),
    starterArguments,
    otherArguments,
    sig: remedy.latestProof.sig,
    startedByLeft: disputeContext.startedByLeft,
    cooperative: false as const,
  };
  const hasTransformers = remedy.latestProof.finalProofbody.transformers.length > 0;
  const overrides = hasTransformers
    ? { gasLimit: await counterDisputeGasLimit(opened) }
    : await plainCounterDisputeOverrides(opened, finalizationArg);
  // For transformer disputes, the opponent chooses up to 64 KiB of evidence and the estimator can take
  // a cheap path, so the tower asks for the whole dispute budget, never more than the connected chain's cap.
  const base: CounterArgs = [
    remedy.watchedEntityId, finalizationArg, remedy.lastResortWindowSeconds,
    remedy.appointmentSequence, remedy.ownerAuthorizationHanko,
  ];
  const args: CounterArgs | [...CounterArgs, { gasLimit: bigint }] = overrides ? [...base, overrides] : base;
  await preflightDispute(opened.context, depository.watchtowerCounterDispute, args);
  const sendCounterDispute = depository.watchtowerCounterDispute(...args);
  await sendAndRecord(opened, 'counter_dispute_only', sendCounterDispute, 'WATCHTOWER_COUNTER_DISPUTE_SEND');
};

/**
 * Mirror Court's registration and execution windows. Each starts with owner-only
 * time. An odd second belongs to the owner, and a narrower delegation still wins.
 */
export const watchtowerCounterWindowOpen = (
  account: Pick<OnchainDisputeAccount, 'disputeTimeout' | 'disputeStartTimestamp' | 'disputeStartedByLeft'
    | 'leftResponseSeconds' | 'rightResponseSeconds'>,
  now: bigint,
  delegated: bigint,
  revealDeadline = 0n,
): boolean => {
  const timeout = account.disputeTimeout;
  const duration = timeout - account.disputeStartTimestamp;
  if (delegated <= 0n || delegated > duration) return false;
  if (now < timeout) return now + delegated >= timeout && now >= timeout - duration / 2n;

  const response = account.disputeStartedByLeft ? account.rightResponseSeconds : account.leftResponseSeconds;
  const firstExecutable = revealDeadline > 0n
    ? (timeout > revealDeadline ? timeout : revealDeadline) + 1n
    : timeout;
  const starterFloor = firstExecutable + response;
  return now + delegated >= starterFloor && now >= starterFloor - response / 2n;
};

/** Registers the newest proof before T or executes it during the subsequent delegated window. */
const answerStaleProof = async (opened: OpenAppointment): Promise<boolean> => {
  const { context, provider, appointment, account, remedy, currentTimestamp } = opened;
  const delegated = BigInt(appointment.lastResortPayload.lastResortWindowSeconds);
  // Skip the evaluator lookup when even a reveal-free proof must wait.
  if (!watchtowerCounterWindowOpen(account, currentTimestamp, delegated)) return false;
  const finalNonce = BigInt(appointment.lastResortPayload.proofNonce);
  const accountNonce = BigInt(account.nonce || 0n);
  const equalNonceLeftOverride =
    finalNonce === accountNonce
    && remedy.latestProof.proposerIsLeft
    && !account.disputeInitialProposerIsLeft;
  // Mirror Account._registerCounterDispute exactly: a higher nonce wins, and
  // at equal nonce the signed LEFT branch beats an active RIGHT branch. The
  // old >= shortcut silently skipped the one equal-nonce remedy that matters.
  if (finalNonce < accountNonce || (finalNonce === accountNonce && !equalNonceLeftOverride)) return false;
  const { finalProofbody } = remedy.latestProof;
  const revealDeadline = finalProofbody.transformers.length === 0
    ? undefined
    : proofBodyRevealDeadline(
      towerProofBodyForAbi(finalProofbody),
      await resolveClauseEvaluatorAddress(
        context,
        provider,
        opened.depository,
        remedy.chainId,
        remedy.depositoryAddress,
      ),
    );
  const atOrAfterDeadline = currentTimestamp >= account.disputeTimeout;
  const hasRevealDeadline = revealDeadline !== undefined && revealDeadline > 0;
  if (counterSubmissionIsMoot(account, {
    nonce: finalNonce,
    proposerIsLeft: remedy.latestProof.proposerIsLeft,
    bodyHash: computeProofBodyHash(remedy.latestProof.finalProofbody),
  }, atOrAfterDeadline, hasRevealDeadline)) return false;
  if (atOrAfterDeadline && hasRevealDeadline &&
    !watchtowerCounterWindowOpen(account, currentTimestamp, delegated, BigInt(revealDeadline))) return false;
  if (await hasPendingSubmission(context, provider, appointment, 'counter_dispute_only', opened.createdAt)) return false;
  await submitCounterDisputeTx(opened);
  return true;
};

const processLastResortAppointment = async (
  context: WatchtowerSweepContext,
  appointment: LastResortTowerAppointment,
  createdAt: number,
): Promise<'submitted' | 'skipped'> => {
  assertLastResortPayloadBasics(appointment);
  const watch = normalizeWatch(appointment.lastResortPayload.watch);
  const rpcUrl = context.customProviderFactory
    ? watch.rpcUrl
    : assertWatchtowerRpcUrlAllowed(watch.rpcUrl, context.allowedRpcUrls);
  assertWatchtowerDepositoryAllowed(watch.chainId, watch.depositoryAddress, context.allowedDepositories);
  const provider = context.providerFactory(rpcUrl, watch.chainId);
  const depository = await context.contractFactory(watch, context.towerWallet, provider);
  const acctKey = computeAccountKey(watch.watchedEntityId, watch.counterentity);
  const { rpcTimeoutMs } = context;
  const anchorCacheKey = `${watch.chainId}:${rpcUrl}:${watch.depositoryAddress.toLowerCase()}`;
  const account = await withWatchtowerRpcTimeout(depository._accounts(acctKey), 'WATCHTOWER_ACCOUNT_READ', rpcTimeoutMs);
  if (String(account.disputeHash || '').toLowerCase() === ZERO_HASH) {
    await appendAppointmentReceipt(context, appointment, createdAt, 'skipped');
    return 'skipped';
  }
  const currentBlockNumber = await readProviderBlockNumber(provider, rpcTimeoutMs);
  const currentBlock = BigInt(currentBlockNumber);
  // Resolve timestamp by concrete block number. JsonRpcProvider can cache
  // getBlock('latest') across mines/time jumps on a reused provider instance.
  const blockReadAtMs = getPerfMs();
  const currentTimestamp = await readProviderBlockTimestamp(
    provider,
    currentBlockNumber,
    rpcTimeoutMs,
    'WATCHTOWER_BLOCK_TIMESTAMP',
    context.blockAnchorCache,
    anchorCacheKey,
  );

  const disputeContext = await findActiveDisputeContext(
    provider,
    watch,
    account,
    currentBlock,
    rpcTimeoutMs,
    context.blockAnchorCache,
    anchorCacheKey,
  );
  const remedy = await decodeTowerCounterDisputeRemedy(
    appointment.lastResortPayload.encryptedRemedy,
    disputeContext.watchSeed,
  );
  if (remedy.towerAddress.toLowerCase() !== context.towerWallet.address.toLowerCase()) {
    throw new Error(
      `WATCHTOWER_ADDRESS_MISMATCH:${remedy.towerAddress}:${context.towerWallet.address.toLowerCase()}`,
    );
  }
  assertAppointmentMatchesRemedy(appointment, watch, remedy);
  assertDisputeContextMatchesRemedy(disputeContext, remedy);
  const minSeq = await readWatchtowerMinSequence(provider, depository, watch, rpcTimeoutMs);
  if (BigInt(remedy.appointmentSequence) < minSeq) {
    await appendAppointmentReceipt(context, appointment, createdAt, 'skipped', 'WATCHTOWER_APPOINTMENT_REVOKED');
    return 'skipped';
  }
  const opened: OpenAppointment = {
    context, provider, depository, appointment, createdAt, account, disputeContext, remedy, currentTimestamp, blockReadAtMs,
  };
  // Neither action may stop the other: an unregistered answer is lost at T, a secret at its payment's deadline.
  const [answer] = await Promise.allSettled([answerStaleProof(opened)]);
  const [reveal] = await Promise.allSettled([publishPaymentSecrets(opened)]);
  const failures = [answer, reveal].flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
  if (failures.length > 0) throw new Error(failures.map(formatSweepError).join('; '));
  if ([answer, reveal].some(result => result.status === 'fulfilled' && result.value)) return 'submitted';
  await appendAppointmentReceipt(context, appointment, createdAt, 'skipped');
  return 'skipped';
};

/**
 * A stranger's order makes the tower pay, so it may name only the stacks in this tower's own jurisdictions.json. Any
 * other contract could forget the reveal and be paid for again and again. The file is read again every time, because a
 * deployment writes it while its tower already runs.
 */
const requireOwnStack = (
  stackId: string,
  allowedDepositories?: Readonly<Record<number, string>>,
): JurisdictionStackIdentity => {
  const { jurisdictions } = decodeJurisdictionsData(JSON.parse(readJurisdictionsText(resolveJurisdictionsJsonPath())));
  const isOwn = Object.values(jurisdictions).some(({ chainId, contracts: { depository } }) =>
    getJurisdictionStackId({ chainId, depositoryAddress: depository }) === stackId);
  const stack = isOwn ? parseJurisdictionStackIdentity(stackId) : null;
  if (!stack) throw new Error(`WATCHTOWER_STACK_NOT_SERVED:${stackId}`);
  assertWatchtowerDepositoryAllowed(stack.chainId, stack.depositoryAddress, allowedDepositories);
  return stack;
};

/** An order names a chain and never an address to call. The tower asks its own endpoints, and the first one on that chain serves. */
const reachStack = async (
  { allowedDepositories, allowedRpcUrls, providerFactory, rpcTimeoutMs }: Pick<
    WatchtowerSweepContext, 'allowedDepositories' | 'allowedRpcUrls' | 'providerFactory' | 'rpcTimeoutMs'
  >,
  stackId: string,
) => {
  const stack = requireOwnStack(stackId, allowedDepositories);
  const asked = [...resolveAllowedRpcUrls(allowedRpcUrls)].map(async rpcUrl => {
    const provider = providerFactory(rpcUrl, stack.chainId);
    const { send } = provider as WatchtowerRpcSender;
    const chainId = send && await withWatchtowerRpcTimeout(send.call(provider, 'eth_chainId', []), 'WATCHTOWER_CHAIN_ID', rpcTimeoutMs);
    if (Number(chainId) !== stack.chainId) throw new Error(`${rpcUrl}:chain=${String(chainId)}`);
    return { ...stack, rpcUrl, provider };
  });
  try {
    return await Promise.any(asked);
  } catch (error) {
    throw new Error(`WATCHTOWER_CHAIN_UNREACHABLE:${stack.chainId}`, { cause: error });
  }
};

type ReachedStack = Awaited<ReturnType<typeof reachStack>>;

const readQuantity = async (
  { chainId, provider }: ReachedStack, rpcTimeoutMs: number, method: string, params: unknown[] = [],
): Promise<bigint> => BigInt(await withWatchtowerRpcTimeout(
  (provider as Required<WatchtowerRpcSender>).send(method, params), `WATCHTOWER_WALLET_READ:${chainId}`, rpcTimeoutMs,
) as string);

/**
 * What one order sets aside. The dearest reveal (four chains of fifteen hashes, a new slot, one event) uses less than
 * half of it, because a node wants to see twice the present base fee in the wallet.
 */
const REVEAL_PORT_GAS = 200_000n;

/** How many orders the reveal wallet can pay for on the Target network now. Refuses an order this tower cannot reach. */
export const countPayableReveals = async (
  { source, target }: RevealPortOrder, revealWalletAddress: string, allowedRpcUrls?: string[],
): Promise<number> => {
  const rpcTimeoutMs = WATCHTOWER_RPC_READ_TIMEOUT_MS;
  const access = { ...(allowedRpcUrls ? { allowedRpcUrls } : {}), providerFactory: createXlnJsonRpcProvider, rpcTimeoutMs };
  const [, reached] = await Promise.all([reachStack(access, source), reachStack(access, target)]);
  const [balance, gasPrice] = await Promise.all([
    readQuantity(reached, rpcTimeoutMs, 'eth_getBalance', [revealWalletAddress, 'latest']),
    readQuantity(reached, rpcTimeoutMs, 'eth_gasPrice'),
  ]);
  return Number(balance / ((gasPrice || 1n) * REVEAL_PORT_GAS));
};

const openStack = async (context: WatchtowerSweepContext, stackId: string) => {
  const { contractFactory, rpcTimeoutMs, towerWallet } = context;
  const reached = await reachStack(context, stackId);
  const { provider, depositoryAddress } = reached;
  const depository = await contractFactory(reached, revealWalletOf(towerWallet), provider);
  const read = <T>(reading: Promise<T>): Promise<T> => withWatchtowerRpcTimeout(reading, 'WATCHTOWER_REVEAL_READ', rpcTimeoutMs);
  const registry: RevealRegistry = {
    fillRatio: (ladderHash, deadline) => read(depository.hashLadderReveals(ladderHash, deadline)),
    raisedInBlock: (ladderHash, deadline) => read(depository.hashLadderRevealBlock(ladderHash, deadline)),
    logs: filter => readAdaptiveWatchtowerLogs(provider, { address: depositoryAddress, ...filter }, rpcTimeoutMs),
  };
  const gasPrice = await readQuantity(reached, rpcTimeoutMs, 'eth_gasPrice');
  return { ...reached, depository, registry, gasPrice, lastPayment: Promise.resolve() as Promise<unknown> };
};

type OpenStack = Awaited<ReturnType<typeof openStack>>;

const readPendingTransaction = async (
  provider: OpenStack['provider'], txHash: string, rpcTimeoutMs: number,
): Promise<Record<string, unknown> | null> => {
  const { send } = provider as WatchtowerRpcSender;
  const transaction = send && await withWatchtowerRpcTimeout(
    send.call(provider, 'eth_getTransactionByHash', [txHash]), 'WATCHTOWER_TX_PENDING_READ', rpcTimeoutMs,
  );
  // Native TRON reports the block of a pending transaction as "0x".
  return isRecord(transaction) && !(Number(transaction['blockNumber']) > 0) ? transaction : null;
};

/**
 * What outbids a transaction that the present price has left behind, or null while a block can still take it. Everything
 * this wallet sent later waits for the same nonce, and the nonce lets the network charge for only one of the two. TRON
 * has no such fees: a transaction is mined there within a minute or never.
 */
const outbid = ({ nonce, maxFeePerGas, maxPriorityFeePerGas }: Record<string, unknown>, gasPrice: bigint) => {
  if (typeof maxFeePerGas !== 'string' || typeof maxPriorityFeePerGas !== 'string') return null;
  const old = { type: 2, maxFeePerGas: BigInt(maxFeePerGas), maxPriorityFeePerGas: BigInt(maxPriorityFeePerGas) };
  if (old.maxFeePerGas >= gasPrice) return null;
  return { nonce: Number(nonce), ...suggestReplacementFees(old, { maxFeePerGas: 2n * gasPrice }) };
};

/** Sends what one order needs now and says whether that was anything. */
const portReveal = async (
  context: WatchtowerSweepContext,
  open: (stackId: string) => Promise<OpenStack>,
  { order, txHash }: StoredRevealPort,
  nowSeconds: number,
  isOver: () => boolean,
): Promise<boolean> => {
  let overrides: ReturnType<typeof outbid> = null;
  if (txHash) {
    const { provider, gasPrice } = await open(order.target);
    const pending = await readPendingTransaction(provider, txHash, context.rpcTimeoutMs);
    overrides = pending && outbid(pending, gasPrice);
    if (pending && !overrides) return false;
  }
  const registration = await planRevealPort(order, async stackId => (await open(stackId)).registry, nowSeconds);
  if (!registration) return false;
  const target = await open(order.target);
  // One wallet pays on this network, so its transactions go one after another.
  const payment = target.lastPayment.then(async () => {
    if (isOver()) return false;
    const { hash } = await withWatchtowerRpcTimeout(
      target.depository.registerHashLadderReveal(registration, overrides ?? {}), 'WATCHTOWER_REVEAL_PORT_SEND', context.txSendTimeoutMs,
    );
    if (!hash) throw new Error('WATCHTOWER_REVEAL_PORT_HASH_MISSING');
    await context.store.recordRevealPortTx(order, hash);
    const { fillRatio } = registration.witness;
    revealLog.info('port.sent', { order: revealPortOrderKey(order), target: order.target, fillRatio, txHash: hash });
    return true;
  });
  target.lastPayment = payment.catch(() => undefined);
  return payment;
};

const REVEAL_PORT_SWEEP_BUDGET_MS = 30_000;
const REVEAL_PORTS_IN_FLIGHT = 4;

/**
 * Carries reveals from Source to Target for absent users. An order is due for the hour between its two deadlines: before
 * that the Source slot may still rise, and the user or the hub may still carry the reveal at their own expense.
 *
 * Orders are free to send, so they may not hold up the disputes of the next sweep. What does not fit the budget waits,
 * and every sweep starts at another order, so that the same ones are not left out each time. Each pair of networks has
 * its own workers, so a network that answers slowly holds up only its own orders.
 */
const sweepRevealPorts = async (context: WatchtowerSweepContext, now: number): Promise<WatchtowerSweepResult> => {
  const nowSeconds = Math.floor(now / 1_000);
  const due = await context.store.listDueRevealPorts(nowSeconds);
  const start = Math.floor(Math.random() * due.length);
  const routes = Map.groupBy([...due.slice(start), ...due.slice(0, start)], ({ order }) => `${order.source}|${order.target}`);
  const opened = new Map<string, Promise<OpenStack>>();
  const open = (stackId: string): Promise<OpenStack> => {
    const stack = opened.get(stackId) ?? openStack(context, stackId);
    opened.set(stackId, stack);
    return stack;
  };
  let submitted = 0;
  let errors = 0;
  const stopAt = getPerfMs() + REVEAL_PORT_SWEEP_BUDGET_MS;
  const isOver = (): boolean => getPerfMs() >= stopAt;
  const work = async (queue: StoredRevealPort[]): Promise<void> => {
    while (!isOver()) {
      const port = queue.shift();
      if (!port) return;
      try {
        if (await portReveal(context, open, port, nowSeconds, isOver)) submitted += 1;
      } catch (error) {
        errors += 1;
        revealLog.error('port.failed', { order: revealPortOrderKey(port.order), error: formatSweepError(error) });
      }
    }
  };
  await Promise.all([...routes.values()].flatMap(queue => Array.from({ length: REVEAL_PORTS_IN_FLIGHT }, () => work(queue))));
  if (isOver()) revealLog.warn('port.budget_spent', { due: due.length, submitted, errors });
  return { scanned: due.length, submitted, skipped: due.length - submitted - errors, errors };
};

export type WatchtowerSweepResult = { scanned: number; submitted: number; skipped: number; errors: number };

const groupAppointmentsByChain = (
  appointments: readonly LastResortTowerAppointment[],
): LastResortTowerAppointment[][] => {
  const byChain = new Map<string, LastResortTowerAppointment[]>();
  for (const appointment of appointments) {
    const rawChain = appointment?.lastResortPayload?.watch?.chainId;
    const key = Number.isSafeInteger(rawChain) ? String(rawChain) : 'invalid';
    const bucket = byChain.get(key) ?? [];
    bucket.push(appointment);
    byChain.set(key, bucket);
  }
  return [...byChain.values()];
};

export const runWatchtowerSweep = async (
  store: WatchtowerStore,
  options?: WatchtowerSweepOptions,
): Promise<WatchtowerSweepResult> => {
  const towerPrivateKey = String(
    options?.towerPrivateKey
    || process.env['XLN_WATCHTOWER_PRIVATE_KEY']
    || '',
  ).trim();
  if (!towerPrivateKey) {
    throw new Error('WATCHTOWER_PRIVATE_KEY_REQUIRED');
  }
  const towerWallet = new Wallet(towerPrivateKey);
  const now = options?.now || (() => Date.now());
  const txWaitTimeoutMs = Math.max(1, Math.floor(Number(options?.txWaitTimeoutMs ?? 15_000)));
  const rpcTimeoutMs = Math.max(1, Math.floor(Number(options?.rpcTimeoutMs ?? WATCHTOWER_RPC_READ_TIMEOUT_MS)));
  const txSendTimeoutMs = options?.rpcTimeoutMs !== undefined
    ? rpcTimeoutMs
    : WATCHTOWER_TX_SEND_TIMEOUT_MS;
  const revealAppointments = (await store.listLatestLastResortAppointments())
    .filter((appointment) => appointment.towerMode === 'delayed_last_resort');
  const lastResortAppointments = revealAppointments
    .filter((appointment) => !options?.lookupKey || appointment.lookupKey === options.lookupKey);

  let submitted = 0;
  let skipped = 0;
  let errors = 0;
  const customProviderFactory = options?.providerFactory;
  const providerFactory: SweepProviderFactory = customProviderFactory
    || ((rpcUrl: string, chainId: number) => createXlnJsonRpcProvider(rpcUrl, chainId));
  const defaultContractFactory: SweepContractFactory = async (target, wallet, provider) => {
    if (!(provider instanceof JsonRpcProvider)) {
      throw new Error('WATCHTOWER_JSON_RPC_PROVIDER_REQUIRED');
    }
    const signer = await createWatchtowerSigner({
      chainId: target.chainId,
      rpcUrl: target.rpcUrl,
      provider,
      towerWallet: wallet,
      ...(options?.tronChainIds ? { tronChainIds: options.tronChainIds } : {}),
      ...(options?.tronFullHost ? { tronFullHost: options.tronFullHost } : {}),
      ...(options?.tronSolidityHost ? { tronSolidityHost: options.tronSolidityHost } : {}),
      ...(options?.tronApiKey ? { tronApiKey: options.tronApiKey } : {}),
    });
    return Depository__factory.connect(target.depositoryAddress, signer);
  };
  const contractFactory = options?.contractFactory ?? defaultContractFactory;
  const context: WatchtowerSweepContext = {
    store,
    revealAppointments,
    towerWallet,
    txWaitTimeoutMs,
    rpcTimeoutMs,
    txSendTimeoutMs,
    customProviderFactory: Boolean(customProviderFactory),
    ...(options?.allowedRpcUrls ? { allowedRpcUrls: options.allowedRpcUrls } : {}),
    ...(options?.allowedDepositories ? { allowedDepositories: options.allowedDepositories } : {}),
    providerFactory,
    contractFactory,
    customContractFactory: options?.contractFactory !== undefined,
    signsForTron: chainId => isWatchtowerTronChain(chainId, options?.tronChainIds),
    blockAnchorCache: new Map(),
    clauseEvaluatorCache: new Map(),
  };

  await Promise.all(groupAppointmentsByChain(lastResortAppointments).map(async (chainGroup) => {
    for (const appointment of chainGroup) {
      const createdAt = now();
      try {
        const result = await processLastResortAppointment(context, appointment, createdAt);
        if (result === 'submitted') submitted += 1;
        else skipped += 1;
      } catch (error) {
        await appendAppointmentReceipt(
          context,
          appointment,
          createdAt,
          'error',
          formatSweepError(error),
        );
        errors += 1;
      }
    }
  }));

  const persistedBoardExpiryStarts = await store.listBoardExpiryStarts(options?.lookupKey);
  const boardExpiryByKey = new Map<string, BoardExpiryDisputeStartRequest>();
  for (const persisted of persistedBoardExpiryStarts) {
    boardExpiryByKey.set(persisted.lookupKey, persisted);
  }
  for (const request of options?.boardExpiryStarts ?? []) {
    boardExpiryByKey.set(safeBoardExpiryMeta(request).lookupKey, request);
  }
  const boardExpiryStarts = [...boardExpiryByKey.values()];

  for (const request of boardExpiryStarts) {
    const createdAt = now();
    try {
      const result = await processBoardExpiryDisputeStart(context, request, createdAt);
      if (result === 'submitted') submitted += 1;
      else skipped += 1;
    } catch (error) {
      const meta = safeBoardExpiryMeta(request);
      await context.store.appendActionReceipt(buildActionReceipt(
        meta.lookupKey,
        meta.runtimeId,
        meta.triggerHint,
        Number.isSafeInteger(request?.appointmentSequence) && request.appointmentSequence > 0 ? request.appointmentSequence : 0,
        'error',
        createdAt,
        formatSweepError(error),
        undefined,
        undefined,
        'board_expiry_start',
        meta.payloadDigest,
      ));
      errors += 1;
    }
  }

  const ports = await sweepRevealPorts(context, now());
  return {
    scanned: lastResortAppointments.length + boardExpiryStarts.length + ports.scanned,
    submitted: submitted + ports.submitted,
    skipped: skipped + ports.skipped,
    errors: errors + ports.errors,
  };
};
