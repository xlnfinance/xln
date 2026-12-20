#!/usr/bin/env bun
/**
 * bun --no-env-file tools/xlnc/releases/cli.ts prepare POLICY SEQUENCE VERSION COMMIT GENERATED_AT DIR
 * bun --no-env-file tools/xlnc/releases/cli.ts verify POLICY TRUSTED_FINALIZED_STATE DIR
 * bun --no-env-file tools/xlnc/releases/cli.ts stage POLICY DIR NEW_OUTPUT
 *
 * POLICY and TRUSTED_FINALIZED_STATE are independent local trust inputs. Keep both
 * outside DIR. DIR contains xlnc-{node,react}-VERSION.tar.gz. Prepare writes the
 * manifest and signing-input.bin for offline signers. Collect detached signatures
 * as release-signatures.json mapping SHA-256(SPKI DER) lowercase hex to Base64.
 * Only stage contacts a local full node at the pinned rpcPort. Its output is
 * inert. A failed attempt may leave a private directory without a receipt.
 * A receipt records the check at that head only. No installation or execution.
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safeStringify } from '../../../core/protocol/serialization';
import { requireFact } from '../sync/catch-up-proof';
import { buildManifest, copyArchive, metadata } from './manifest';
import { readFromNode } from './node';
import { checkSignatures, type Policy, readPolicy, readPublication, sha256, signingInput } from './policy';

const MANIFEST = 'release-manifest.json';

function requireIndependentPath(directory: string, path: string) {
  const location = relative(realpathSync(directory), realpathSync(path));
  requireFact(isAbsolute(location) || location === '..' || location.startsWith('..' + sep), 'RELEASE_TRUST_PATH');
}

export function prepare(
  policyPath: string,
  sequence: number,
  version: string,
  commit: string,
  generatedAt: string,
  directory: string,
) {
  requireIndependentPath(directory, policyPath);
  const policy = readPolicy(metadata(policyPath).value);
  const manifest = buildManifest(directory, { version, commit, generatedAt });
  const manifestSha256 = '0x' + sha256(manifest.bytes);
  const input = signingInput(policy, sequence, manifestSha256);
  writeFileSync(join(directory, MANIFEST), manifest.bytes, { flag: 'wx' });
  writeFileSync(join(directory, 'signing-input.bin'), input, { flag: 'wx' });
  return { status: 'prepared', manifestSha256, sequence, signerIds: [...policy.pins.keys()] } as const;
}

export function verifyRelease(policyPath: string, finalizedStatePath: string, directory: string) {
  const local = metadata(policyPath);
  const policy = readPolicy(local.value);
  if (policy.mode !== 'auto') return { status: policy.mode } as const;

  requireIndependentPath(directory, policyPath);
  requireIndependentPath(directory, finalizedStatePath);
  // Offline verification describes a single operator-supplied observation.
  // Staging still requires two live reads and checks freshness independently.
  const finalized = metadata(finalizedStatePath);
  const checkedAt = Math.floor(Date.now() / 1000);
  const anchor = readPublication(policy, finalized.value, checkedAt);
  const { expected } = verifyBundle(policy, anchor, directory);
  requireFact(metadata(finalizedStatePath).bytes.equals(finalized.bytes), 'RELEASE_CHANGED');
  requireFact(metadata(policyPath).bytes.equals(local.bytes), 'RELEASE_POLICY_CHANGED');
  return {
    status: anchor.ready ? 'eligible' : 'waiting',
    sequence: anchor.sequence,
    manifestSha256: anchor.manifestSha256,
    version: expected.version,
    commit: expected.commit,
    headHash: anchor.headHash,
  } as const;
}

type Publication = ReturnType<typeof readPublication>;

function verifyBundle(policy: Policy, anchor: Publication, directory: string) {
  const { sequence, manifestSha256 } = anchor;
  const manifest = metadata(join(directory, MANIFEST));
  requireFact('0x' + sha256(manifest.bytes) === manifestSha256, 'RELEASE_ANCHOR');
  const signed = signingInput(policy, sequence, manifestSha256);
  const signatures = metadata(join(directory, 'release-signatures.json'));
  checkSignatures(policy, signed, signatures.value);
  const expected = buildManifest(directory, manifest.value);
  requireFact(expected.bytes.equals(manifest.bytes), 'RELEASE_CONTENT');

  return { expected, signatures };
}

export function recheck(policyPath: string, original: Buffer, anchor: Publication, latest: Publication) {
  requireFact(metadata(policyPath).bytes.equals(original), 'RELEASE_POLICY_CHANGED');
  requireFact(
    latest.sequence === anchor.sequence &&
      latest.manifestSha256 === anchor.manifestSha256 &&
      latest.publishedAt === anchor.publishedAt &&
      latest.publishedHeight === anchor.publishedHeight &&
      ((latest.headHeight > anchor.headHeight &&
        latest.headTime > anchor.headTime &&
        latest.headHash !== anchor.headHash) ||
        (latest.headHeight === anchor.headHeight &&
          latest.headHash === anchor.headHash &&
          latest.headTime === anchor.headTime)),
    'RELEASE_CHANGED',
  );
}

// This copy is inert and deliberately has no receipt until a fresh local node read.
export function copyForReview(policy: Policy, anchor: Publication, directory: string, output: string) {
  requireFact(policy.mode === 'auto' && anchor.ready, 'RELEASE_NOT_READY');
  requireIndependentPath(directory, dirname(output));
  const destination = existsSync(output)
    ? realpathSync(output)
    : resolve(realpathSync(dirname(output)), basename(output));
  const source = relative(destination, realpathSync(directory));
  requireFact(isAbsolute(source) || source === '..' || source.startsWith('..' + sep), 'RELEASE_TRUST_PATH');
  requireFact(!existsSync(output), 'RELEASE_OUTPUT_EEXIST');
  const { expected, signatures } = verifyBundle(policy, anchor, directory);
  mkdirSync(output, { mode: 0o700 });
  for (const { name, bytes } of expected.assets) copyArchive(join(directory, name), join(output, name), bytes);
  writeFileSync(join(output, MANIFEST), expected.bytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(output, 'release-signatures.json'), signatures.bytes, { flag: 'wx', mode: 0o600 });
  return verifyBundle(policy, anchor, output).expected;
}

export async function stageRelease(policyPath: string, directory: string, output: string) {
  const local = metadata(policyPath);
  const policy = readPolicy(local.value);
  if (policy.mode !== 'auto') return { status: policy.mode } as const;
  requireIndependentPath(directory, policyPath);
  const anchor = await readFromNode(policy);
  if (!anchor.ready) return { status: 'waiting', sequence: anchor.sequence } as const;
  const staged = copyForReview(policy, anchor, directory, output);
  const latest = await readFromNode(policy, anchor);
  recheck(policyPath, local.bytes, anchor, latest);
  const receipt = {
    status: 'staged',
    sequence: latest.sequence,
    manifestSha256: latest.manifestSha256,
    headHash: latest.headHash,
    headHeight: latest.headHeight,
    headTime: latest.headTime,
    version: staged.version,
    commit: staged.commit,
    assets: staged.assets,
  } as const;
  writeFileSync(join(output, 'receipt.json'), safeStringify(receipt, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return receipt;
}

if (import.meta.main) {
  const [command, policy, first, second, commit, generatedAt, directory, ...extra] = process.argv.slice(2);
  requireFact(policy && first && second && extra.length === 0, 'RELEASE_ARGUMENTS');
  if (command === 'prepare') {
    requireFact(commit && generatedAt && directory && /^[1-9]\d*$/.test(first), 'RELEASE_PREPARE_ARGUMENTS');
    console.log(safeStringify(prepare(policy, Number(first), second, commit, generatedAt, directory)));
  } else if (command === 'stage') {
    requireFact(commit === undefined, 'RELEASE_STAGE_ARGUMENTS');
    const result = await stageRelease(policy, first, second);
    console.log(safeStringify(result));
    if (result.status !== 'staged') process.exitCode = 2;
  } else {
    requireFact(command === 'verify' && commit === undefined, 'RELEASE_VERIFY_ARGUMENTS');
    const result = verifyRelease(policy, first, second);
    console.log(safeStringify({ ...result, dryRun: true }));
    if (result.status !== 'eligible') process.exitCode = 2;
  }
}
