import { keySnapshotManifest } from '../keys';
import { validateStorageSnapshotManifestValue } from '../schema/authoritative-schema';
import type { RuntimeDbLike, StorageSnapshotManifest } from '../types';
import { readValidatedOrNull } from './level';

/** The manifest row of one snapshot. A row that names another height is damage for every reader. */
export const readSnapshotManifest = async (db: RuntimeDbLike, height: number): Promise<StorageSnapshotManifest | null> => {
  const manifest = await readValidatedOrNull(db, keySnapshotManifest(height), validateStorageSnapshotManifestValue);
  if (manifest && manifest.height !== height) {
    throw new Error(`STORAGE_VERIFY_SNAPSHOT_MANIFEST_HEIGHT_MISMATCH: key=${height} manifest=${manifest.height}`);
  }
  return manifest;
};
