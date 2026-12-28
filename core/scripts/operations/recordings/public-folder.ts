/** The folder of recordings that every visitor may open, and the list a person chooses from. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { compareStableText, safeStringify } from '../../../protocol/serialization';
import { encodeRecording, RECORDING_EXTENSION, recordingEntry, type Recording, type RecordingEntry } from '../../../scenarios/recording';

export const PUBLIC_RECORDINGS = resolve(import.meta.dir, '../../../../frontend/static/recordings');
const LIST = join(PUBLIC_RECORDINGS, 'index.json');
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const publishRecording = async (recording: Recording): Promise<RecordingEntry> => {
  if (!ID.test(recording.id)) throw new Error(`RECORDING_ID_INVALID:${recording.id}`);
  if (recording.runtimes.some(({ trail }) => trail.index.frames.length === 0)) throw new Error(`RECORDING_EMPTY:${recording.id}`);
  const bytes = await encodeRecording(recording);
  mkdirSync(PUBLIC_RECORDINGS, { recursive: true });
  writeFileSync(join(PUBLIC_RECORDINGS, `${recording.id}${RECORDING_EXTENSION}`), bytes);
  const entry = recordingEntry(recording, bytes.length);
  const others = existsSync(LIST) ? (JSON.parse(readFileSync(LIST, 'utf8')) as RecordingEntry[]).filter(({ id }) => id !== entry.id) : [];
  writeFileSync(LIST, `${JSON.stringify([...others, entry].sort((left, right) => compareStableText(left.id, right.id)), null, 2)}\n`);
  console.log(`RECORDING ${safeStringify(entry)}`);
  return entry;
};
