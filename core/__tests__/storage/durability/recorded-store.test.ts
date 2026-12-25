import { expect, test } from 'bun:test';

import { STORAGE_SCHEMA_VERSION } from '../../../node/storage/keys';
import { openStore, readRecording, WHAT_TO_DO, writeStore, type StoreRow } from '../../fixtures/storage/recorded/recorded-store';

/** Only stores of one number can be compared, so every test asks for the recording of the current one. */
const currentRecording = (): StoreRow[] => {
  const { storageSchemaVersion, rows } = readRecording();
  if (storageSchemaVersion !== STORAGE_SCHEMA_VERSION) {
    throw new Error(`The recorded store has format ${storageSchemaVersion}, this code has ${STORAGE_SCHEMA_VERSION}. `
      + 'Record the new format:\n  bun core/__tests__/fixtures/storage/recorded/recorded-store.ts record');
  }
  return rows;
};

const byKey = (rows: readonly StoreRow[]) => new Map(rows.map(([database, key, value]) => [`${database}/${key}`, value]));

test('the same frames leave the same bytes and state roots', async () => {
  const recorded = byKey(currentRecording());
  const written = byKey(await writeStore());
  const changed = [...new Set([...recorded.keys(), ...written.keys()])].filter(key => recorded.get(key) !== written.get(key));
  if (changed.length > 0) {
    throw new Error(`${changed.length} of ${recorded.size} rows differ, first: ${changed.slice(0, 5).join(', ')}\n${WHAT_TO_DO}`);
  }
}, 60_000);

test('a store of this format still opens and repeats its last frames', async () => {
  await openStore(currentRecording()).catch(error => {
    throw new Error(`${WHAT_TO_DO}\n${error instanceof Error ? error.message.slice(0, 2_000) : String(error)}`);
  });
}, 60_000);
