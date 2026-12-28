import { forgetEngineAccountLeaf } from './engine-leaf/leaf-registry';
import { ethers } from 'ethers';

import type { AccountReplica } from '../../types/account';
import {
  PersistentRadixValueMap,
  type PersistentRadixNodeRecord,
  type PersistentRadixNodeCommitment,
  type RadixFoldMutation,
} from '../../protocol/state/persistent-radix-value-map';
import { forkAccountReplicaShell } from '../../account/state/account-replica-shell';
import { sealCommittedAccountValue } from '../../account/state/commitment/value-seal';
import { observePerfCount } from '../../support/performance/profile';
import { CandidateMap, MapView } from '../../protocol/state/overlay-map';
import { countOp } from '../../support/performance/op-counters';
import {
  ACCOUNT_WORK_PENDING,
  ACCOUNT_WORK_QUEUED,
  ACCOUNT_WORK_REBALANCE,
  accountWorkMaskHas,
  classifyAccountWork,
  type AccountWorkFlag,
  type AccountWorkMask,
} from '../account/account-work-flags';

export type AccountValueHash = (account: AccountReplica) => string;
export type EntityAccountDirtyMutation = RadixFoldMutation<string, AccountReplica>;

const compareAccountKeys = (left: EntityAccountDirtyMutation, right: EntityAccountDirtyMutation): number =>
  left.key < right.key ? -1 : left.key > right.key ? 1 : 0;

const ACCOUNT_RADIX = 16 as const;

// Every Account lookup re-parses the 32-byte counterparty id from hex; the
// id set is small and stable, so memoize the parsed bytes. Callers that store
// key bytes copy them (makeRadixLeaf / fold), lookups only read.
const ACCOUNT_KEY_BYTES_MEMO_MAX = 8192;
const accountKeyBytesMemo = new Map<string, Uint8Array>();
const normalizeAccountKey = (entityId: string): string => entityId.trim().toLowerCase();
const accountKeyBytes = (entityId: string): Uint8Array => {
  const normalized = normalizeAccountKey(entityId);
  const cached = accountKeyBytesMemo.get(normalized);
  if (cached) return cached;
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`PERSISTENT_ENTITY_ACCOUNT_ID_INVALID:${entityId}`);
  }
  const bytes = ethers.getBytes(normalized);
  if (accountKeyBytesMemo.size >= ACCOUNT_KEY_BYTES_MEMO_MAX) accountKeyBytesMemo.clear();
  accountKeyBytesMemo.set(normalized, bytes);
  return bytes;
};

const accountMapOptions = (valueHash: AccountValueHash) => ({
  radix: ACCOUNT_RADIX,
  ownKey: normalizeAccountKey,
  keyBytes: accountKeyBytes,
  valueHash,
  ownValue: sealCommittedAccountValue,
});

/** Scheduler index: RAM only, so it carries no commitment. */
const WORK_MAP_OPTIONS = {
  radix: ACCOUNT_RADIX,
  ownKey: normalizeAccountKey,
  keyBytes: accountKeyBytes,
  valueHash: (): string => { throw new Error('ENTITY_ACCOUNT_WORK_HASH_FORBIDDEN'); },
  ownValue: (value: AccountWorkMask): AccountWorkMask => value,
  commitment: false,
};

type AccountWorkCounts = Readonly<Record<AccountWorkFlag, number>>;

const NO_WORK_MASK = 0 as AccountWorkMask;
const NO_WORK: AccountWorkCounts = {
  [ACCOUNT_WORK_QUEUED]: 0,
  [ACCOUNT_WORK_PENDING]: 0,
  [ACCOUNT_WORK_REBALANCE]: 0,
};

const moveWorkCounts = (
  counts: AccountWorkCounts,
  previous: AccountWorkMask | undefined,
  next: AccountWorkMask,
): AccountWorkCounts => {
  const moved = (flag: AccountWorkFlag): number =>
    counts[flag] - Number(accountWorkMaskHas(previous, flag)) + Number(accountWorkMaskHas(next, flag));
  return {
    [ACCOUNT_WORK_QUEUED]: moved(ACCOUNT_WORK_QUEUED),
    [ACCOUNT_WORK_PENDING]: moved(ACCOUNT_WORK_PENDING),
    [ACCOUNT_WORK_REBALANCE]: moved(ACCOUNT_WORK_REBALANCE),
  };
};

/** Typed committed view over the one Account value+Merkle radix. */
export class PersistentEntityAccountMap extends MapView<string, AccountReplica> {
  readonly #values: PersistentRadixValueMap<string, AccountReplica>;
  readonly #work: PersistentRadixValueMap<string, AccountWorkMask>;
  readonly #workCounts: AccountWorkCounts;
  readonly #ownerEntityId: string;
  readonly #valueHash: AccountValueHash;

  private constructor(
    values: PersistentRadixValueMap<string, AccountReplica>,
    work: PersistentRadixValueMap<string, AccountWorkMask>,
    workCounts: AccountWorkCounts,
    ownerEntityId: string,
    valueHash: AccountValueHash,
  ) {
    super();
    this.#values = values;
    this.#work = work;
    this.#workCounts = workCounts;
    this.#ownerEntityId = normalizeAccountKey(ownerEntityId);
    this.#valueHash = valueHash;
  }

  /** O(n) is permitted only at genesis/recovery/offline migration. */
  static fromMap(
    source: ReadonlyMap<string, AccountReplica>,
    ownerEntityId: string,
    valueHash: AccountValueHash,
  ): PersistentEntityAccountMap {
    return PersistentEntityAccountMap.fromEntries(source, ownerEntityId, valueHash);
  }

  /** Cold boundary builder; the resulting Patricia map is the live value store. */
  static fromEntries(
    source: Iterable<readonly [string, AccountReplica]>,
    ownerEntityId: string,
    valueHash: AccountValueHash,
  ): PersistentEntityAccountMap {
    const values = PersistentRadixValueMap.fromMap(source, accountMapOptions(valueHash));
    const work = new Map<string, AccountWorkMask>();
    let counts = NO_WORK;
    for (const [counterpartyId, account] of values) {
      const mask = classifyAccountWork(ownerEntityId, counterpartyId, account);
      if (mask === 0) continue;
      work.set(counterpartyId, mask);
      counts = moveWorkCounts(counts, undefined, mask);
    }
    return new PersistentEntityAccountMap(
      values,
      PersistentRadixValueMap.fromMap(work, WORK_MAP_OPTIONS),
      counts,
      ownerEntityId,
      valueHash,
    );
  }

  static empty(ownerEntityId: string, valueHash: AccountValueHash): PersistentEntityAccountMap {
    return PersistentEntityAccountMap.fromEntries([], ownerEntityId, valueHash);
  }

  /** Entity whose scheduler owns this Account index. */
  get ownerEntityId(): string {
    return this.#ownerEntityId;
  }

  updated(entityId: string, account: AccountReplica): PersistentEntityAccountMap {
    return this.foldDirty([{ kind: 'put', key: entityId, value: account }]);
  }

  removed(entityId: string): PersistentEntityAccountMap {
    return this.foldDirty([{ kind: 'delete', key: entityId }]);
  }

  /**
   * Publish one Entity-frame Account overlay with two Patricia folds: the
   * committed Account values and their RAM-only scheduler masks. Repeating
   * `updated()` per dirty Account would allocate the shared ancestor path for
   * every mutation; one fold groups all dirty children before path-copy.
   */
  foldDirty(mutations: Iterable<EntityAccountDirtyMutation>): PersistentEntityAccountMap {
    const last = new Map<string, EntityAccountDirtyMutation>();
    for (const mutation of mutations) {
      const key = normalizeAccountKey(mutation.key);
      last.set(key, { ...mutation, key });
    }
    const ordered = [...last.values()].sort(compareAccountKeys);
    countOp('entity.accounts.foldDirty', ordered.length);
    let counts = this.#workCounts;
    const workMutations: RadixFoldMutation<string, AccountWorkMask>[] = [];
    for (const mutation of ordered) {
      const { key } = mutation;
      const previous = this.#work.get(key);
      const next = mutation.kind === 'put'
        ? classifyAccountWork(this.#ownerEntityId, key, mutation.value)
        : NO_WORK_MASK;
      if ((previous ?? 0) === next) continue;
      workMutations.push(next === 0 ? { kind: 'delete', key } : { kind: 'put', key, value: next });
      counts = moveWorkCounts(counts, previous, next);
    }
    return new PersistentEntityAccountMap(
      this.#values.foldMutations(ordered),
      this.#work.foldMutations(workMutations),
      counts,
      this.#ownerEntityId,
      this.#valueHash,
    );
  }

  /**
   * Candidate keys are normalized and unique. Keep validation in commit order
   * even for discarded previews, without building a temporary scheduler index.
   */
  previewRoot(mutations: EntityAccountDirtyMutation[]): string {
    for (const mutation of mutations.sort(compareAccountKeys)) {
      accountKeyBytes(mutation.key);
      if (mutation.kind === 'put') classifyAccountWork(this.#ownerEntityId, mutation.key, mutation.value);
    }
    // Hanko witnesses still need writable shells after the root is signed.
    return this.#values.foldMutations(mutations, false, value => value).rootHash();
  }

  emptied(): PersistentEntityAccountMap {
    return PersistentEntityAccountMap.empty(this.#ownerEntityId, this.#valueHash);
  }

  workMask(entityId: string): AccountWorkMask | undefined { return this.#work.get(entityId); }

  workCount(flag: AccountWorkFlag): number { return this.#workCounts[flag]; }

  *workKeys(flag: AccountWorkFlag): IterableIterator<string> {
    for (const [entityId, mask] of this.#work) {
      if (accountWorkMaskHas(mask, flag)) yield entityId;
    }
  }

  rootHash(): string {
    return this.#values.rootHash();
  }

  nodeCommitmentAtPath(prefix: readonly number[]): PersistentRadixNodeCommitment | null {
    return this.#values.nodeCommitmentAtPath(prefix);
  }

  /** Canonical Entity Account-leaf value digest already sealed by this map. */
  valueHashAt(entityId: string): string | undefined {
    return this.#values.valueHashAt(entityId);
  }

  /**
   * Full Patricia traversal. The accounts tree is rebuilt from the per-account
   * documents at hydration rather than persisted node-by-node, so this exists
   * for offline inspection (tree dumps, shape audits), not the frame path.
   */
  nodeRecords(): Generator<PersistentRadixNodeRecord<string, AccountReplica>> {
    return this.#values.nodeRecords();
  }

  get hash(): string { return this.rootHash(); }
  get size(): number { return this.#values.size; }
  get(entityId: string): AccountReplica | undefined { return this.#values.get(entityId); }
  has(entityId: string): boolean { return this.#values.has(entityId); }
  entries(): MapIterator<[string, AccountReplica]> { return this.#values.entries(); }
}

/**
 * Entity-frame overlay. Owns a bounded writable AccountReplica shell per
 * written Account and shares committed PersistentAccountStateMap roots.
 */
export class EntityAccountCandidateMap extends CandidateMap<string, AccountReplica, PersistentEntityAccountMap> {
  protected get sealedCode(): string { return 'ENTITY_ACCOUNT_CANDIDATE_SEALED'; }
  // Every write boundary drops both the sealed snapshot and the live root.
  #previewRoot: string | undefined;
  // Operational conflict clock for speculative Account-machine jobs. It is
  // deliberately outside committed state: worker completion order must never
  // affect Entity bytes, while every claimed/replaced Account invalidates a
  // result prepared from an older shell.
  readonly #revisions = new Map<string, number>();

  constructor(base: PersistentEntityAccountMap) {
    super(base, forkAccountReplicaShell);
  }

  override get(entityId: string): AccountReplica | undefined { return super.get(normalizeAccountKey(entityId)); }
  override getForWrite(entityId: string): AccountReplica | undefined {
    return super.getForWrite(normalizeAccountKey(entityId));
  }
  override has(entityId: string): boolean {
    this.requireActive();
    return super.has(normalizeAccountKey(entityId));
  }
  override set(entityId: string, account: AccountReplica): this {
    return super.set(normalizeAccountKey(entityId), account);
  }
  override delete(entityId: string): boolean { return super.delete(normalizeAccountKey(entityId)); }
  override entries(): MapIterator<[string, AccountReplica]> {
    this.requireActive();
    return super.entries();
  }

  protected override beforeWrite(key: string): void {
    this.dropCachedProjection();
    // A leaf the engine computed certifies bytes this caller is about to
    // change. Drop it here, at the one boundary every write passes through.
    forgetEngineAccountLeaf(this.base.ownerEntityId, key);
    this.#revisions.set(key, this.revision(key) + 1);
  }

  /** Keep only the digest until the next write. */
  rootHash(): string {
    this.requireActive();
    return this.#previewRoot ??= this.base.previewRoot(this.#countedMutations('hash'));
  }

  /** Hash/seal after in-place envelope mutation must not reuse a stale fork. */
  override dropCachedProjection(): void {
    super.dropCachedProjection();
    this.#previewRoot = undefined;
  }

  getCertifiedBase(entityId: string): AccountReplica | undefined { return this.base.get(entityId); }

  /** Exact frame-local revision used only to reject stale worker results. */
  revision(entityId: string): number { return this.#revisions.get(normalizeAccountKey(entityId)) ?? 0; }

  workMask(entityId: string): AccountWorkMask | undefined {
    const key = normalizeAccountKey(entityId);
    if (this.deleted.has(key)) return undefined;
    const account = this.changes.get(key);
    if (account) return classifyAccountWork(this.base.ownerEntityId, key, account) || undefined;
    return this.base.workMask(key);
  }

  workCount(flag: AccountWorkFlag): number {
    let count = this.base.workCount(flag);
    for (const entityId of this.dirtyKeys()) {
      count -= Number(accountWorkMaskHas(this.base.workMask(entityId), flag));
      count += Number(accountWorkMaskHas(this.workMask(entityId), flag));
    }
    return count;
  }

  *workKeys(flag: AccountWorkFlag): IterableIterator<string> {
    const dirty = this.dirtyKeys();
    const keys = [...dirty].filter(entityId => accountWorkMaskHas(this.workMask(entityId), flag));
    for (const entityId of this.base.workKeys(flag)) if (!dirty.has(entityId)) keys.push(entityId);
    yield* keys.sort();
  }

  /** Fold dirty Account shells into the Patricia base. Hash stays lazy until the Entity state-root boundary. */
  protected fold(): PersistentEntityAccountMap {
    return this.base.foldDirty(this.#countedMutations('final'));
  }

  #countedMutations(mode: 'hash' | 'final'): EntityAccountDirtyMutation[] {
    const mutations = this.mutations();
    observePerfCount('entity.accountProjection.calls');
    observePerfCount('entity.accountProjection.mutations', mutations.length);
    observePerfCount(`entity.accountProjection.${mode}`);
    countOp(`entity.accountProjection.${mode}`, mutations.length);
    return mutations;
  }
}

export const ENTITY_ACCOUNT_VALUE_MAP_RADIX = ACCOUNT_RADIX;

export type EntityAccountMap = PersistentEntityAccountMap | EntityAccountCandidateMap;

/** Entity-frame-only publication; committed Account roots reject mutation. */
export const putEntityAccountCandidate = (
  accounts: EntityAccountMap,
  entityId: string,
  account: AccountReplica,
): void => {
  if (!(accounts instanceof EntityAccountCandidateMap)) {
    throw new Error('ENTITY_ACCOUNT_WRITE_OUTSIDE_CANDIDATE');
  }
  accounts.set(entityId, account);
};

/** Named write boundary. Committed get() never allocates a shell. */
export const getEntityAccountForWrite = (
  accounts: EntityAccountMap,
  entityId: string,
): AccountReplica | undefined => {
  if (!(accounts instanceof EntityAccountCandidateMap)) {
    throw new Error('ENTITY_ACCOUNT_WRITE_OUTSIDE_CANDIDATE');
  }
  return accounts.getForWrite(entityId);
};
