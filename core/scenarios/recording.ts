/**
 * A recording: what one or several Runtimes committed, frame by frame, ready to be watched.
 *
 * The file holds the public graph only: no journal, no keys, no messages. An Entity or an
 * Account that a frame left alone is not written again, so a Hub with a thousand Accounts costs
 * what moved and not a thousand Accounts per frame. Reading gives back the same objects, shared.
 */

import { deserializeTaggedJson, safeStringify, serializeTaggedJson } from '../protocol/serialization';
import type { NetworkTrailV1 } from './network-trail';

/** `story`: told step by step by its author; `scenario`: a check of the engine; `load`: a live run. */
const KINDS = ['story', 'scenario', 'load'] as const;
export type RecordingKind = (typeof KINDS)[number];
export const isRecordingKind = (value: unknown): value is RecordingKind => (KINDS as readonly unknown[]).includes(value);

export type RecordingCard = {
  /** Slug: also the name of the file. */
  id: string;
  title: string;
  /** One line: what a person will see. */
  see: string;
  kind: RecordingKind;
};

export type RecordedRuntime = { name: string; trail: NetworkTrailV1 };
export type Recording = RecordingCard & { runtimes: RecordedRuntime[] };

/** One row of the public list, enough to choose from without opening a file. */
export type RecordingEntry = RecordingCard & { runtimes: number; participants: number; frames: number; bytes: number };

export const RECORDING_EXTENSION = '.xln';
const SCHEMA = 'xln-recording';

type Frame = NetworkTrailV1['frames'][string];
type Entity = Frame['entities'][number];
type Account = Entity['accounts']['items'][number];
type PackedAccount = { same: string } | Account;
type PackedEntity = { same: string } | (Omit<Entity, 'accounts'> & { accounts: Omit<Entity['accounts'], 'items'> & { items: PackedAccount[] } });
type PackedFrame = Omit<Frame, 'entities'> & { entities: PackedEntity[] };

const isSame = (value: object): value is { same: string } => 'same' in value;
const accountKey = (account: Account): string => `${account.leftEntity}:${account.rightEntity}`;
const heightsOf = (frames: Record<string, unknown>): string[] => Object.keys(frames).sort((left, right) => Number(left) - Number(right));

/** The summary and the core carry the Runtime height of the frame; that alone is not a change. */
const entityText = ({ accounts: _accounts, summary, ...rest }: Entity): string => safeStringify({ ...rest, summary: { ...summary, height: 0 } });

const packFrames = (frames: NetworkTrailV1['frames']): Record<string, PackedFrame> => {
  const packed: Record<string, PackedFrame> = {};
  const entities = new Map<string, string>();
  const accounts = new Map<string, string>();
  for (const height of heightsOf(frames)) {
    const frame = frames[height]!;
    packed[height] = {
      ...frame,
      entities: frame.entities.map((entity): PackedEntity => {
        const id = entity.summary.entityId;
        let moved = false;
        const items = entity.accounts.items.map((account): PackedAccount => {
          const key = accountKey(account);
          const text = safeStringify(account);
          if (accounts.get(`${id}|${key}`) === text) return { same: key };
          accounts.set(`${id}|${key}`, text);
          moved = true;
          return account;
        });
        const text = `${entity.accounts.items.length}|${entityText(entity)}`;
        if (!moved && entities.get(id) === text) return { same: id };
        entities.set(id, text);
        return { ...entity, accounts: { ...entity.accounts, items } };
      }),
    };
  }
  return packed;
};

const unpackFrames = (packed: Record<string, PackedFrame>): NetworkTrailV1['frames'] => {
  const frames: NetworkTrailV1['frames'] = {};
  let entities = new Map<string, Entity>();
  const accounts = new Map<string, Account>();
  for (const height of heightsOf(packed)) {
    const { entities: written, ...frame } = packed[height]!;
    const now = written.map((entity): Entity => {
      if (isSame(entity)) {
        const before = entities.get(entity.same);
        if (!before) throw new Error(`RECORDING_ENTITY_MISSING:h${height}:${entity.same}`);
        return before;
      }
      const id = entity.summary.entityId;
      const items = entity.accounts.items.map((account): Account => {
        const key = isSame(account) ? account.same : accountKey(account);
        const value = isSame(account) ? accounts.get(`${id}|${key}`) : account;
        if (!value) throw new Error(`RECORDING_ACCOUNT_MISSING:h${height}:${id}:${key}`);
        accounts.set(`${id}|${key}`, value);
        return value;
      });
      return { ...entity, accounts: { ...entity.accounts, items } };
    });
    entities = new Map([...entities, ...now.map((entity): [string, Entity] => [entity.summary.entityId, entity])]);
    frames[height] = { ...frame, entities: now };
  }
  return frames;
};

const pipe = async (bytes: Uint8Array, through: CompressionStream | DecompressionStream): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes.slice()]).stream().pipeThrough(through)).arrayBuffer());

export const encodeRecording = async (recording: Recording): Promise<Uint8Array> => {
  const { runtimes, ...card } = recording;
  const text = serializeTaggedJson({
    schema: SCHEMA, ...card,
    runtimes: runtimes.map(({ name, trail }) => ({ name, trail: { ...trail, frames: packFrames(trail.frames) } })),
  });
  return pipe(new TextEncoder().encode(text), new CompressionStream('gzip'));
};

const record = (value: unknown, code: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(code);
  return value as Record<string, unknown>;
};

const text = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !value) throw new Error(code);
  return value;
};

/** `decodeTrail` is the viewer's own check of a trail; a file from anywhere passes the same gate as a shipped one. */
export const decodeRecording = async <Trail>(
  bytes: Uint8Array,
  decodeTrail: (value: unknown) => Trail,
): Promise<RecordingCard & { runtimes: Array<{ name: string; trail: Trail }> }> => {
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const file = record(deserializeTaggedJson(new TextDecoder().decode(gzipped ? await pipe(bytes, new DecompressionStream('gzip')) : bytes)), 'RECORDING_INVALID');
  if (file['schema'] !== SCHEMA) throw new Error('RECORDING_SCHEMA_INVALID');
  const kind = file['kind'];
  if (!isRecordingKind(kind)) throw new Error('RECORDING_KIND_INVALID');
  const runtimes = file['runtimes'];
  if (!Array.isArray(runtimes) || runtimes.length === 0) throw new Error('RECORDING_RUNTIMES_INVALID');
  return {
    id: text(file['id'], 'RECORDING_ID_INVALID'), title: text(file['title'], 'RECORDING_TITLE_INVALID'),
    see: text(file['see'], 'RECORDING_SEE_INVALID'), kind,
    runtimes: runtimes.map((entry) => {
      const { name, trail } = record(entry, 'RECORDING_RUNTIME_INVALID');
      const packed = record(trail, 'RECORDING_TRAIL_INVALID');
      return {
        name: text(name, 'RECORDING_RUNTIME_NAME_INVALID'),
        trail: decodeTrail({ ...packed, frames: unpackFrames(record(packed['frames'], 'RECORDING_FRAMES_INVALID') as Record<string, PackedFrame>) }),
      };
    }),
  };
};

export const recordingEntry = ({ runtimes, id, title, see, kind }: Recording, bytes: number): RecordingEntry => {
  const participants = new Set<string>();
  for (const { trail } of runtimes) {
    const last = trail.frames[heightsOf(trail.frames).at(-1) ?? ''];
    for (const entity of last?.entities ?? []) {
      participants.add(entity.summary.entityId);
      for (const account of entity.accounts.items) { participants.add(account.leftEntity); participants.add(account.rightEntity); }
    }
  }
  return { id, title, see, kind, runtimes: runtimes.length, participants: participants.size, frames: runtimes.reduce((sum, { trail }) => sum + trail.index.frames.length, 0), bytes };
};
