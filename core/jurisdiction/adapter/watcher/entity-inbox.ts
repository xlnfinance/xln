import type { JEvent } from '../types';
import { isCanonicalEvent, isEventRelevantToEntity } from '../events/event-relevance';

export type EntityInboxEntry = {
  chainId: number;
  depository: string;
  entityId: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  logIndex: number;
  type: string;
  data: Record<string, unknown>;
  kind: 'protocol' | 'telemetry';
};

export type EntityInbox = {
  drain(): { entries: EntityInboxEntry[]; dropped: number };
  close(): void;
};

const matches = (event: JEvent, id: string): boolean => {
  if (isCanonicalEvent(event)) return isEventRelevantToEntity(event, id);
  // Telemetry with no Entity field belongs to the public stack channel.
  const recipients = ['entityId', 'sender', 'counterentity', 'beneficiaryEntity']
    .map(key => event.args[key]).filter(value => value !== undefined);
  return recipients.length === 0 || recipients.some(value => String(value).toLowerCase() === id);
};

// ABI tuple results are array proxies. Materialize fresh values for each
// reader so a UI cannot change another inbox or a pending Runtime input.
const copyValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return Array.from(value, copyValue);
  if (value && typeof value === 'object') return copyArgs(value as Record<string, unknown>);
  return value;
};
const copyArgs = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).map(([name, value]) => [name, copyValue(value)]));

/** Live, read-only, at-least-once observations. A subscriber owns no signer,
 * durable cursor, dispute cache or vote. Replays replace the overlapping suffix. */
export const createEntityInboxes = (chainId: number) => {
  const readers = new Set<{ id: string; entries: EntityInboxEntry[]; dropped: number }>();
  const follow = (entityId: string): EntityInbox => {
    const id = entityId.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error('J_INBOX_ENTITY_INVALID');
    const reader = { id, entries: [] as EntityInboxEntry[], dropped: 0 };
    readers.add(reader);
    return {
      drain() {
        const result = { entries: reader.entries, dropped: reader.dropped };
        reader.entries = [];
        reader.dropped = 0;
        return result;
      },
      close() {
        readers.delete(reader);
        reader.entries = [];
      },
    };
  };
  const publish = (depository: string, from: number, to: number, events: readonly JEvent[]) => {
    for (const reader of readers) {
      reader.entries = reader.entries.filter(entry => entry.blockNumber < from || entry.blockNumber > to);
      for (const event of events) {
        try {
          if (!matches(event, reader.id) || event.logIndex === undefined) continue;
          reader.entries.push({
            chainId, depository, entityId: reader.id,
            blockNumber: event.blockNumber, blockHash: event.blockHash,
            transactionHash: event.transactionHash, logIndex: event.logIndex,
            type: event.name, data: copyArgs(event.args),
            kind: isCanonicalEvent(event) ? 'protocol' : 'telemetry',
          });
        } catch {
          // A display-only conversion must never fail an already queued page.
          reader.dropped++;
        }
      }
      if (reader.entries.length > 1024) reader.dropped += reader.entries.splice(0, reader.entries.length - 1024).length;
    }
  };
  return {
    follow, publish,
    active: () => readers.size > 0,
    clear: () => { readers.clear(); },
  };
};
