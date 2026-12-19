import type { EntityState, PaybookEntry } from '../types';
import type { SecretAckPlan } from '../scheduler/wake/secret-ack-plan';

export type BookIntent = Readonly<{
  kind: 'paybookSet';
  hashlock: string;
  entry: PaybookEntry;
}> | Readonly<{
  kind: 'paybookDelete';
  hashlock: string;
}> | Readonly<{
  kind: 'paybookFeesSet';
  feesEarned: bigint;
}>;

export type BookIntentSlot = Readonly<{
  position: number;
  intents: readonly BookIntent[];
}>;

export type BookIntentSlotWriter = Readonly<{
  secretAcks?: Pick<SecretAckPlan, 'deferTimeout' | 'confirm'>;
  hasPaybookEntry(state: EntityState, hashlock: string): boolean;
  getPaybookEntry(state: EntityState, hashlock: string): PaybookEntry | undefined;
  getPaybookEntryForWrite(state: EntityState, hashlock: string): PaybookEntry | undefined;
  putPaybookEntry(state: EntityState, hashlock: string, entry: PaybookEntry): void;
  deletePaybookEntry(state: EntityState, hashlock: string): boolean;
  addPaybookFees(state: EntityState, amount: bigint): void;
  entriesOverlay(state: EntityState): Iterable<PaybookEntry>;
  reserveFrameOutboundDebit(accountId: string, tokenId: number, amount: bigint): void;
  getFrameOutboundDebit(accountId: string, tokenId: number): bigint;
}>;

type BookIntentCheckpoint = Readonly<{
  slotCount: number;
  slotIntentCounts: readonly number[];
  pendingPaybook: Map<string, PaybookEntry | null>;
  frameOutboundDebits: Map<string, bigint>;
  pendingFees: bigint | undefined;
}>;

export type BookIntentProgram = Readonly<{
  openSlot(): BookIntentSlotWriter;
  slots(): readonly BookIntentSlot[];
  checkpoint(): BookIntentCheckpoint;
  rollbackTo(cp: BookIntentCheckpoint): void;
}>;

export const PAYBOOK_PHYSICAL_SLOT_COUNT = 256;

export const paybookPhysicalSlot = (hashlock: string): number => {
  const normalized = hashlock.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`PAYBOOK_PHYSICAL_SLOT_HASHLOCK_INVALID:${hashlock}`);
  }
  return Number.parseInt(normalized.slice(2, 4), 16);
};

const frameDebitKey = (accountId: string, tokenId: number): string =>
  `${accountId.trim().toLowerCase()}:${tokenId}`;

const restoreMap = <K, V>(target: Map<K, V>, snapshot: ReadonlyMap<K, V>): void => {
  target.clear();
  for (const [key, value] of snapshot) {
    target.set(key, value);
  }
};

type BookFeesCell = { value: bigint | undefined };

const rollbackBookIntentState = (
  slots: Array<{ position: number; intents: BookIntent[] }>,
  pendingPaybook: Map<string, PaybookEntry | null>,
  frameOutboundDebits: Map<string, bigint>,
  fees: BookFeesCell,
  cp: BookIntentCheckpoint,
): void => {
  slots.length = cp.slotCount;
  for (let i = 0; i < cp.slotCount; i += 1) {
    const slot = slots[i];
    const targetLength = cp.slotIntentCounts[i];
    if (slot && targetLength !== undefined) {
      slot.intents.length = targetLength;
    }
  }
  restoreMap(pendingPaybook, cp.pendingPaybook);
  restoreMap(frameOutboundDebits, cp.frameOutboundDebits);
  fees.value = cp.pendingFees;
};

function* iterateEntriesOverlay(
  state: EntityState,
  pendingPaybook: ReadonlyMap<string, PaybookEntry | null>,
): Iterable<PaybookEntry> {
  if (pendingPaybook.size === 0) {
    yield* state.paybook.entries.values();
    return;
  }
  for (const [hashlock, entry] of state.paybook.entries.entries()) {
    if (pendingPaybook.has(hashlock)) continue;
    yield entry;
  }
  for (const entry of pendingPaybook.values()) {
    if (entry !== null) yield entry;
  }
}

const createBookSlotWriter = (
  slot: { position: number; intents: BookIntent[] },
  pendingPaybook: Map<string, PaybookEntry | null>,
  frameOutboundDebits: Map<string, bigint>,
  fees: BookFeesCell,
  secretAcks?: SecretAckPlan,
): BookIntentSlotWriter => {
  const read = (state: EntityState, hashlock: string): PaybookEntry | undefined => {
    const pending = pendingPaybook.get(hashlock);
    if (pending !== undefined) return pending ?? undefined;
    return state.paybook.entries.get(hashlock);
  };
  return Object.freeze({
    ...(secretAcks ? { secretAcks } : {}),
    hasPaybookEntry(state: EntityState, hashlock: string): boolean {
      return read(state, hashlock) !== undefined;
    },
    getPaybookEntry(state: EntityState, hashlock: string): PaybookEntry | undefined {
      return read(state, hashlock);
    },
    getPaybookEntryForWrite(state: EntityState, hashlock: string): PaybookEntry | undefined {
      const current = read(state, hashlock);
      if (!current) return undefined;
      // Migrated handlers mutate only top-level PaybookEntry fields. Keep
      // the candidate isolated without serializing immutable nested relay data.
      const entry = { ...current };
      pendingPaybook.set(hashlock, entry);
      slot.intents.push({ kind: 'paybookSet', hashlock, entry });
      return entry;
    },
    putPaybookEntry(state: EntityState, hashlock: string, entry: PaybookEntry): void {
      if (read(state, hashlock) !== undefined) {
        throw new Error(`BOOK_INTENT_PAYBOOK_PUT_DUPLICATE:${hashlock}`);
      }
      pendingPaybook.set(hashlock, entry);
      slot.intents.push({ kind: 'paybookSet', hashlock, entry });
    },
    deletePaybookEntry(state: EntityState, hashlock: string): boolean {
      if (read(state, hashlock) === undefined) return false;
      pendingPaybook.set(hashlock, null);
      slot.intents.push({ kind: 'paybookDelete', hashlock });
      return true;
    },
    addPaybookFees(state: EntityState, amount: bigint): void {
      fees.value = (fees.value ?? state.paybook.feesEarned) + amount;
      slot.intents.push({ kind: 'paybookFeesSet', feesEarned: fees.value });
    },
    entriesOverlay: (state: EntityState): Iterable<PaybookEntry> =>
      iterateEntriesOverlay(state, pendingPaybook),
    reserveFrameOutboundDebit(accountId: string, tokenId: number, amount: bigint): void {
      if (amount <= 0n) return;
      const key = frameDebitKey(accountId, tokenId);
      frameOutboundDebits.set(key, (frameOutboundDebits.get(key) ?? 0n) + amount);
    },
    getFrameOutboundDebit(accountId: string, tokenId: number): bigint {
      return frameOutboundDebits.get(frameDebitKey(accountId, tokenId)) ?? 0n;
    },
  });
};

/**
 * Frame-local Book program. Slots are allocated in Entity transaction order;
 * workers may execute independent physical shards in any order, but the fold
 * always consumes these dense positions and each slot's natural intent order.
 */
export const createBookIntentProgram = (secretAcks?: SecretAckPlan): BookIntentProgram => {
  const slots: Array<{ position: number; intents: BookIntent[] }> = [];
  const pendingPaybook = new Map<string, PaybookEntry | null>();
  const frameOutboundDebits = new Map<string, bigint>();
  const fees: BookFeesCell = { value: undefined };
  return Object.freeze({
    openSlot(): BookIntentSlotWriter {
      const slot = { position: slots.length, intents: [] as BookIntent[] };
      slots.push(slot);
      return createBookSlotWriter(slot, pendingPaybook, frameOutboundDebits, fees, secretAcks);
    },
    slots(): readonly BookIntentSlot[] {
      secretAcks?.assertConfirmed();
      return slots;
    },
    checkpoint(): BookIntentCheckpoint {
      return {
        slotCount: slots.length,
        slotIntentCounts: slots.map(slot => slot.intents.length),
        pendingPaybook: new Map(pendingPaybook),
        frameOutboundDebits: new Map(frameOutboundDebits),
        pendingFees: fees.value,
      };
    },
    rollbackTo(cp: BookIntentCheckpoint): void {
      rollbackBookIntentState(slots, pendingPaybook, frameOutboundDebits, fees, cp);
    },
  });
};

/** Apply one completed Books stage in canonical positional order. */
export const applyBookIntentProgram = (
  state: EntityState,
  program: BookIntentProgram,
): void => {
  let expectedPosition = 0;
  for (const slot of program.slots()) {
    if (slot.position !== expectedPosition) {
      throw new Error(`BOOK_INTENT_SLOT_POSITION:${slot.position}:${expectedPosition}`);
    }
    expectedPosition += 1;
    for (const intent of slot.intents) {
      if (intent.kind === 'paybookSet') {
        state.paybook.entries.set(intent.hashlock, intent.entry);
      } else if (intent.kind === 'paybookDelete') {
        state.paybook.entries.delete(intent.hashlock);
      } else if (intent.kind === 'paybookFeesSet') {
        state.paybook.feesEarned = intent.feesEarned;
      }
    }
  }
};
