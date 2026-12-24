import { safeStringify } from '../../../../protocol/serialization';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { deriveSignerAddressSync } from '../../../../account/crypto';
import { createEmptyEnv } from '../../../../runtime';
import { buildRuntimeRecoveryBundle } from '../../../../node/storage/recovery/bundle';
import { encryptRuntimeRecoveryBundle } from '../../../../node/storage/recovery/bundle/crypto';
import { parseRuntimeRecoveryCandidateFile } from '../../../../node/storage/recovery/discovery';
import { buildRuntimeRecoveryCandidate } from '../../../../node/storage/recovery/discovery/candidates';

/** Public test words. The file was written by the app of the version before. */
const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const oldFile = readFileSync(join(import.meta.dir, '../../../fixtures/recovery/backup-before-reset.json'), 'utf8');

test('a file from before the reset names its reason and its copy, and belongs to the same keys', async () => {
  const [{ bundleHash, runtimeId }] = JSON.parse(oldFile).bundles;
  await expect(parseRuntimeRecoveryCandidateFile(WORDS, oldFile)).rejects.toThrow(new RegExp(`^RECOVERY_BUNDLE_BEFORE_RESET:${bundleHash}$`));
  expect(deriveSignerAddressSync(WORDS, '1').toLowerCase()).toBe(runtimeId);
});

test('only the owner of the keys learns that a file is old', async () => {
  await expect(parseRuntimeRecoveryCandidateFile(OTHER_WORDS, oldFile)).rejects.toThrow('RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH');
});

test('of copies that do not open, the newest one gives the reason: the next backup has to name it', async () => {
  const [old] = JSON.parse(oldFile).bundles;
  const damaged = { ...old, ciphertext: `${old.ciphertext.slice(0, -2)}${old.ciphertext.endsWith('00') ? '11' : '00'}` };
  const candidate = (encryptedBundles: typeof old[]) => buildRuntimeRecoveryCandidate({
    source: 'tower', sourceLabel: 'tower', seed: WORDS, expectedRuntimeId: old.runtimeId, encryptedBundles, onInvalid: () => {},
  });
  await expect(candidate([damaged, old])).rejects.toThrow(`RECOVERY_BUNDLE_BEFORE_RESET:${old.bundleHash}`);
  await expect(candidate([old, damaged])).rejects.toThrow('RECOVERY_BUNDLE_DAMAGED');
});

test('a file of this version opens', async () => {
  const env = createEmptyEnv(WORDS);
  const address = deriveSignerAddressSync(WORDS, '1').toLowerCase();
  const bundle = buildRuntimeRecoveryBundle(env, { signers: [{ index: 0, derivationIndex: 0, address, name: 'owner' }] });
  const file = safeStringify({ bundles: [await encryptRuntimeRecoveryBundle(bundle, WORDS)] });
  expect((await parseRuntimeRecoveryCandidateFile(WORDS, file)).runtimeId).toBe(address);
});
