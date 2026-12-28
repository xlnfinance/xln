/**
 * Computes the bilateral Account state root and its deterministic nested Merkle maps.
 * Key projections: money, locks, disputes, Hankos, and lifecycle evidence exactly once.
 * Human-audit importance: 100/100 — both peers and on-chain recovery trust this commitment.
 */
import { ethers } from 'ethers';
import { readRuntimeEnv } from '../../support/process/runtime-process';
import { toLowerAddressOrNull } from '../../protocol/crypto/address-cache';
import type { AccountState, AccountStateDomain } from '../../types/account';
import type { JurisdictionConfig } from '../../protocol/config/jurisdiction-config';
import { computeRadixMerkleLeafHash } from '../../protocol/state/radix-merkle';
import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';
import { hexToBytes } from '../../support/bytes/hex-bytes';
import { createStructuredLogger } from '../../support/logger';
import { RecencyMemo } from '../../support/collections/recency-memo';
import { getPerfMs } from '../../support/time';
import { observePerfCount } from '../../support/performance/profile';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { settlementWorkspaceWithoutHankos } from '../settlement/witness-projection';
import { encodeAccountStateValue } from './account-state-value';
import {
  requirePersistentAccountStateMap,
  type AccountStateCollection,
  type AccountStateMapKey,
  type AccountStateMapNamespace,
} from '../state/persistent-state-map';

const accountRootLog = createStructuredLogger('account.state-root');

export type { AccountStateDomain } from '../../types/account';
export { encodeAccountStateValue } from './account-state-value';

export const EMPTY_ACCOUNT_STATE_ROOT = `0x${'00'.repeat(32)}`;

type AccountMapTiming = {
  mapMs: Record<string, number>;
  mapStatus: Record<string, { mode: 'persistent'; entries: number; dirtyKeys: 0 }>;
};

export type AccountStateRootTiming = Partial<AccountMapTiming> & {
  totalMs?: number;
  phases?: { mapsAndProjection: number; merkle: number };
};

export const accountStateDomainFromJurisdiction = (
  jurisdiction: JurisdictionConfig,
): AccountStateDomain => normalizeAccountStateDomain({
  chainId: Number(jurisdiction.chainId),
  depositoryAddress: String(jurisdiction.depositoryAddress || ''),
}, 'ACCOUNT_STATE_DOMAIN');

export const normalizeAccountStateDomain = (
  domain: unknown,
  code = 'ACCOUNT_STATE_DOMAIN',
): AccountStateDomain => {
  const value: { readonly chainId?: unknown; readonly depositoryAddress?: unknown } =
    typeof domain === 'object' && domain !== null && !Array.isArray(domain)
      ? domain
      : {};
  const chainId = Number(value.chainId);
  const depositoryAddress = String(value.depositoryAddress || '');
  const lowerDepository = toLowerAddressOrNull(depositoryAddress);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || lowerDepository === null) {
    throw new Error(`${code}_INVALID: chainId=${String(value.chainId)} depository=${depositoryAddress || 'missing'}`);
  }
  return { chainId, depositoryAddress: lowerDepository };
};

export const sameAccountStateDomain = (
  left: AccountStateDomain,
  right: AccountStateDomain,
): boolean => {
  const canonicalLeft = normalizeAccountStateDomain(left);
  const canonicalRight = normalizeAccountStateDomain(right);
  return canonicalLeft.chainId === canonicalRight.chainId &&
    canonicalLeft.depositoryAddress === canonicalRight.depositoryAddress;
};

const integrityMerkleKey = (namespace: string, path: string): string =>
  computeIntegrityDigest(new TextEncoder().encode(`xln.${namespace}.${path}`));

const FLAT_DIGEST_DOMAIN = new TextEncoder().encode('xln.flat-digest.v1');

/**
 * Integrity commitments over a handful of labelled sections (Account frame,
 * Account state, mempool) are one digest over the key-sorted
 * (labelKey ‖ sha256(section)) pairs. Nothing proves one section against the
 * root, so the radix tree those roots used to be built from was only cost.
 */
export const computeCanonicalMerkleRoot = (
  namespace: string,
  entries: ReadonlyArray<readonly [path: string, value: unknown]>,
): string => {
  const leaves = entries
    .map(([path, value]) => ({
      key: integrityMerkleKey(namespace, path),
      digest: computeIntegrityDigest(encodeAccountStateValue(value)),
    }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const preimage = new Uint8Array(FLAT_DIGEST_DOMAIN.length + leaves.length * 64);
  preimage.set(FLAT_DIGEST_DOMAIN, 0);
  let offset = FLAT_DIGEST_DOMAIN.length;
  for (const leaf of leaves) {
    preimage.set(hexToBytes(leaf.key), offset);
    preimage.set(hexToBytes(leaf.digest), offset + 32);
    offset += 64;
  }
  return computeIntegrityDigest(preimage);
};

/**
 * The one keccak commitment (the settlement workspace) is a single labelled
 * leaf, and a one-leaf radix root is that leaf's hash. Rust settlement.rs
 * hashes the same preimage.
 */
export const computeCanonicalKeccakLeafRoot = (
  namespace: string,
  path: string,
  value: unknown,
): string => computeRadixMerkleLeafHash(
  hexToBytes(ethers.keccak256(ethers.toUtf8Bytes(`xln.${namespace}.${path}`))),
  encodeAccountStateValue(value),
  ethers.keccak256,
);

/** What the bilateral root commits: one digest per section. `cold` rebuilds every map instead of reading its hash. */
const accountStateSections = (account: AccountState, cold: boolean, timing?: AccountMapTiming) => {
  const mapRoot = <K extends AccountStateMapKey, V>(
    namespace: AccountStateMapNamespace,
    map: AccountStateCollection<K, V> | undefined,
  ): string => {
    const startedAt = timing ? getPerfMs() : 0;
    const persistent = map && requirePersistentAccountStateMap(map, namespace);
    const root = !persistent ? EMPTY_ACCOUNT_STATE_ROOT : cold ? persistent.coldRootHash() : persistent.rootHash();
    if (timing) {
      timing.mapMs[namespace] = Number((getPerfMs() - startedAt).toFixed(3));
      timing.mapStatus[namespace] = { mode: 'persistent', entries: map?.size ?? 0, dirtyKeys: 0 };
    }
    return root;
  };
  return {
    identity: {
      ...normalizeAccountStateDomain(account.domain),
      leftEntity: account.leftEntity.toLowerCase(),
      rightEntity: account.rightEntity.toLowerCase(),
      watchSeed: account.watchSeed.toLowerCase(),
    },
    financial: {
      deltasRoot: mapRoot('deltas', account.deltas),
      jNonce: account.jNonce,
      disputeConfig: account.disputeConfig,
    },
    commitments: {
      locksRoot: mapRoot('locks', account.locks),
      pullsRoot: mapRoot('pulls', account.pulls),
      swapOffersRoot: mapRoot('swapOffers', account.swapOffers),
      subcontractsRoot: mapRoot('subcontracts', account.subcontracts),
      lendingIntentsRoot: mapRoot('lendingIntents', account.lendingIntents),
      // Bind every settlement decision, amount, nonce and signed target. Exact
      // Hanko bytes are excluded because different valid threshold subsets can
      // authorize the same target; each witness is verified before application.
      settlementWorkspace: settlementWorkspaceWithoutHankos(account.settlementWorkspace),
    },
    jurisdiction: {
      lastFinalizedJHeight: account.lastFinalizedJHeight,
      pendingJClaimsRoot: mapRoot('pendingJClaims', account.pendingJClaims),
    },
    rebalance: {
      requestedRebalanceRoot: mapRoot('requestedRebalance', account.requestedRebalance),
      requestedRebalanceFeeStateRoot: mapRoot('requestedRebalanceFeeState', account.requestedRebalanceFeeState),
      rebalanceFeePoliciesRoot: mapRoot('rebalanceFeePolicies', account.rebalanceFeePolicies),
    },
  };
};

const valueDigest = (value: unknown): string => computeIntegrityDigest(encodeAccountStateValue(value));

/** Digest of every section. The cold oracle serves fail-fast diagnostics and cache audits only. */
export const computeAccountStateSectionHashes = (account: AccountState, cold = false): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(accountStateSections(account, cold)).map(([path, value]) => [path, valueDigest(value)]));

/** Exact per-map breakdown emitted only after a commitment-section mismatch. */
export const computeAccountCommitmentSectionDetail = (account: AccountState, cold = false) => {
  const { settlementWorkspace, ...roots } = accountStateSections(account, cold).commitments;
  return {
    ...roots,
    settlementWorkspaceHash: settlementWorkspace === undefined ? null : valueDigest(settlementWorkspace),
  };
};

/**
 * Repeat Account-root queries on one live state (transition key, exact-base,
 * proposal, commit, Entity leaf) must not rebuild the 5-section Merkle while
 * collections and scalars are unchanged. The memo is a non-enumerable field on
 * the AccountState value, never a GC-by-identity collection: those caches are
 * non-deterministic. Collection and scalar *replacement* miss via object
 * identity. Overlay handlers replace `settlementWorkspace`;
 * they must not mutate that object in place on a memoized state.
 */
const ACCOUNT_ROOT_FIELDS = [
  'domain',
  'disputeConfig',
  'settlementWorkspace',
  'leftEntity',
  'rightEntity',
  'watchSeed',
  'jNonce',
  'lastFinalizedJHeight',
  'deltas',
  'locks',
  'pulls',
  'swapOffers',
  'subcontracts',
  'lendingIntents',
  'requestedRebalance',
  'requestedRebalanceFeeState',
  'pendingJClaims',
  'rebalanceFeePolicies',
] as const satisfies readonly (keyof AccountState)[];

const accountStateRootMemos = new RecencyMemo<AccountState, { fields: readonly unknown[]; root: string }>(2_048);

const rememberAccountStateRoot = (account: AccountState, root: string): void => {
  accountStateRootMemos.set(account, { fields: ACCOUNT_ROOT_FIELDS.map(field => account[field]), root });
};

/** Memoized root only: undefined when the state has changed since it was last hashed. */
export const peekAccountStateRoot = (account: AccountState): string | undefined => {
  const memo = accountStateRootMemos.get(account);
  return memo && ACCOUNT_ROOT_FIELDS.every((field, index) => memo.fields[index] === account[field])
    ? memo.root
    : undefined;
};

/**
 * Carry one already-verified derived root across an exact AccountState shell
 * fork. The fork owns fresh bounded records, so the memo is rebound to the
 * target identities.
 *
 * This is safe only for a value-preserving fork. Any later collection/scalar
 * replacement misses through the identities above; Account transitions then
 * compute and install the new root before Entity commits the child leaf.
 */
export const transferAccountStateRootMemo = (source: AccountState, target: AccountState): void => {
  const root = peekAccountStateRoot(source);
  if (root !== undefined) rememberAccountStateRoot(target, root);
};

export const computeAccountStateRoot = (
  account: AccountState,
  timing?: AccountStateRootTiming,
  source = 'unspecified',
): string => {
  if (timing === undefined) {
    const memoized = peekAccountStateRoot(account);
    if (memoized !== undefined) {
      observePerfCount('account.stateRoot.cacheHit');
      observePerfCount(`account.stateRoot.cacheHit.${source}`);
      countOp(`account.stateRoot.cacheHit.${source}`);
      return memoized;
    }
    observePerfCount('account.stateRoot.cacheMiss');
    observePerfCount(`account.stateRoot.cacheMiss.${source}`);
    const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const root = computeAccountStateRootUncached(account);
    countOp(
      `account.stateRoot.cacheMiss.${source}`,
      0,
      OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0,
    );
    rememberAccountStateRoot(account, root);
    return root;
  }
  observePerfCount(`account.stateRoot.uncached.${source}`);
  return computeAccountStateRootUncached(account, timing);
};

const computeAccountStateRootUncached = (
  account: AccountState,
  timing?: AccountStateRootTiming,
): string => {
  // Explicit opt-in only: one log line per Account root would otherwise ride
  // along with every frame-level process profile.
  const explicitProfile = readRuntimeEnv('XLN_ACCOUNT_STATE_ROOT_PROFILE') === '1';
  const profile = Boolean(timing) || explicitProfile;
  const startedAt = profile ? getPerfMs() : 0;
  const maps: AccountMapTiming | undefined = profile ? { mapMs: {}, mapStatus: {} } : undefined;
  const sections = Object.entries(accountStateSections(account, false, maps));
  const sectionsAt = profile ? getPerfMs() : 0;
  const root = computeCanonicalMerkleRoot('account.state', sections);
  if (profile) {
    const endedAt = getPerfMs();
    const profileRecord: AccountStateRootTiming = {
      totalMs: Number((endedAt - startedAt).toFixed(3)),
      phases: {
        mapsAndProjection: Number((sectionsAt - startedAt).toFixed(3)),
        merkle: Number((endedAt - sectionsAt).toFixed(3)),
      },
      ...maps,
    };
    if (timing) Object.assign(timing, profileRecord);
    if (explicitProfile) {
      accountRootLog.info('profile', {
        account: `${account.leftEntity.slice(-8)}:${account.rightEntity.slice(-8)}`,
        ...profileRecord,
      });
    }
  }
  return root;
};

/** Cold oracle used by tests/restore audits to detect every missed cache invalidation. */
export const computeAccountStateRootCold = (account: AccountState): string =>
  computeCanonicalMerkleRoot('account.state', Object.entries(accountStateSections(account, true)));
