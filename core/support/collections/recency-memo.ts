/**
 * The most that one generation of a memo with a byte limit takes. The two generations of a memo, in the main thread and
 * in 8 Account workers, then stay within 256 MiB.
 */
export const MEMO_GENERATION_BYTES = 14 * 1024 * 1024;

/** Memory of a plain value: text and bytes by their length, everything else by a flat estimate. */
const heapBytes = (value: unknown): number => {
  if (typeof value === 'string') return 32 + value.length * 2;
  if (value === null || typeof value !== 'object') return 16;
  if (value instanceof ArrayBuffer) return 64 + value.byteLength;
  if (ArrayBuffer.isView(value)) return 64 + value.byteLength;
  if (value instanceof Map) {
    let bytes = 64;
    for (const [k, v] of value) bytes += 32 + heapBytes(k) + heapBytes(v);
    return bytes;
  }
  if (value instanceof Set) {
    let bytes = 64;
    for (const v of value) bytes += 24 + heapBytes(v);
    return bytes;
  }
  let bytes = 64;
  for (const part of Object.values(value)) bytes += 32 + heapBytes(part);
  return bytes;
};

/**
 * Identity memo with recency-bounded retention.
 *
 * Weak collections are prohibited (docs/wal.md §14), and a flat `Map`
 * keyed by object identity pins every historical graph it ever saw. This memo
 * keeps two generations: a hit in the stale generation is promoted, a miss
 * is inserted into the fresh one, and when the fresh generation fills up the
 * stale one is dropped wholesale. An entry therefore survives only while it
 * is touched at least once per `generationSize` insertions, so objects that
 * left the live state are released within two generations.
 *
 * A peer chooses how large a transaction or a Hanko is, so a memo of those also limits the bytes of a generation. Its
 * entries must be plain data without cycles.
 */
export class RecencyMemo<K, V> {
  #fresh = new Map<K, V>();
  #freshEntryBytes = new Map<K, number>();
  #stale = new Map<K, V>();
  #freshBytes = 0;
  readonly #generationSize: number;
  readonly #generationBytes: number;

  constructor(generationSize: number, generationBytes = Infinity) {
    if (!Number.isSafeInteger(generationSize) || generationSize <= 0) {
      throw new Error(`RECENCY_MEMO_GENERATION_INVALID:${String(generationSize)}`);
    }
    this.#generationSize = generationSize;
    this.#generationBytes = generationBytes;
  }

  get(key: K): V | undefined {
    const hit = this.#fresh.get(key);
    if (hit !== undefined) return hit;
    const promoted = this.#stale.get(key);
    if (promoted === undefined) return undefined;
    this.#stale.delete(key);
    this.set(key, promoted);
    return promoted;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V): V {
    const trackBytes = this.#generationBytes !== Infinity;
    const bytes = trackBytes ? heapBytes(key) + heapBytes(value) : 0;
    const hadKey = this.#fresh.has(key);
    const oldBytes = hadKey && trackBytes ? (this.#freshEntryBytes.get(key) ?? 0) : 0;
    const projectedBytes = this.#freshBytes - oldBytes + bytes;
    const full = !hadKey && (this.#fresh.size >= this.#generationSize || projectedBytes > this.#generationBytes);
    if (full) {
      this.#stale = this.#fresh;
      this.#fresh = new Map();
      this.#freshEntryBytes = new Map();
      this.#freshBytes = 0;
    }
    this.#freshBytes = (full ? 0 : this.#freshBytes - oldBytes) + bytes;
    if (trackBytes) this.#freshEntryBytes.set(key, bytes);
    this.#fresh.set(key, value);
    return value;
  }

  delete(key: K): void {
    if (this.#fresh.delete(key)) {
      const oldBytes = this.#freshEntryBytes.get(key) ?? 0;
      this.#freshEntryBytes.delete(key);
      this.#freshBytes = Math.max(0, this.#freshBytes - oldBytes);
    }
    this.#stale.delete(key);
  }

  deleteWhere(predicate: (value: V, key: K) => boolean): void {
    for (const [key, value] of this.#fresh) {
      if (predicate(value, key)) this.delete(key);
    }
    for (const [key, value] of this.#stale) {
      if (predicate(value, key)) this.#stale.delete(key);
    }
  }

  values(): IterableIterator<V> {
    const combined = [...this.#fresh.values(), ...this.#stale.values()];
    return combined.values();
  }

  clear(): void {
    this.#fresh.clear();
    this.#freshEntryBytes.clear();
    this.#stale.clear();
    this.#freshBytes = 0;
  }

  get size(): number {
    return this.#fresh.size + this.#stale.size;
  }
}

/** Set flavour: membership only. */
export class RecencySet<K> {
  readonly #memo: RecencyMemo<K, true>;

  constructor(generationSize: number) {
    this.#memo = new RecencyMemo(generationSize);
  }

  has(key: K): boolean {
    return this.#memo.has(key);
  }

  add(key: K): void {
    this.#memo.set(key, true);
  }

  get size(): number {
    return this.#memo.size;
  }
}
